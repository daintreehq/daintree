import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

import {
  GitHubAuth,
  GITHUB_FETCH_CONCURRENCY,
  getLastAuthMetadata,
  rateLimitAwareFetch,
} from "../GitHubAuth.js";
import { gitHubRateLimitService } from "../GitHubRateLimitService.js";
import { closePRImpl } from "../mutations.js";
import { _resetEnterpriseHostForTests, setEnterpriseHost } from "../GitHubHost.js";
import {
  gitHubTokenHealthService,
  HEALTH_CHECK_FOCUS_COOLDOWN_MS,
} from "../GitHubTokenHealthService.js";
import type { GitHubTokenHealthPayload } from "../../shared/types.js";

function createStorage() {
  let token: string | undefined;
  return {
    get: () => token,
    set: (nextToken: string) => {
      token = nextToken;
    },
    delete: () => {
      token = undefined;
    },
  };
}

function buildResponse(status: number, headers: Record<string, string> = {}): Response {
  return new Response("{}", { status, headers });
}

describe("GitHubTokenHealthService", () => {
  const listener = vi.fn<(state: GitHubTokenHealthPayload) => void>();
  let unsubscribe: (() => void) | null = null;
  let fetchMock: Mock;

  beforeEach(() => {
    GitHubAuth.initializeStorage(createStorage());
    GitHubAuth.clearToken();
    gitHubTokenHealthService._resetForTests();
    listener.mockClear();
    fetchMock = vi.fn();
    gitHubTokenHealthService._setFetchForTests(fetchMock as unknown as typeof globalThis.fetch);
    unsubscribe = gitHubTokenHealthService.onStateChange(listener);
  });

  afterEach(() => {
    unsubscribe?.();
    unsubscribe = null;
    gitHubTokenHealthService._resetForTests();
  });

  describe("refresh()", () => {
    it("does nothing when no token is configured", async () => {
      await gitHubTokenHealthService.refresh({ force: true });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(gitHubTokenHealthService.getState().status).toBe("unknown");
    });

    it("sends User-Agent, X-GitHub-Api-Version, and Bearer headers", async () => {
      GitHubAuth.setToken("ghp_testtoken0000000000000000000000000000000");
      fetchMock.mockResolvedValue(buildResponse(200));

      await gitHubTokenHealthService.refresh({ force: true });

      expect(fetchMock).toHaveBeenCalledWith(
        "https://api.github.com/rate_limit",
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: "Bearer ghp_testtoken0000000000000000000000000000000",
            "User-Agent": "Daintree-Electron",
            "X-GitHub-Api-Version": "2022-11-28",
          }),
        })
      );
    });

    it("marks state healthy on a 2xx probe response", async () => {
      GitHubAuth.setToken("ghp_testtoken0000000000000000000000000000000");
      fetchMock.mockResolvedValue(buildResponse(200));

      await gitHubTokenHealthService.refresh({ force: true });

      expect(fetchMock).toHaveBeenCalledWith(
        "https://api.github.com/rate_limit",
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: expect.stringContaining("Bearer "),
          }),
          signal: expect.any(AbortSignal),
        })
      );
      expect(gitHubTokenHealthService.getState().status).toBe("healthy");
      expect(listener).toHaveBeenCalledWith(expect.objectContaining({ status: "healthy" }));
    });

    it("marks state unhealthy on a 401 probe response", async () => {
      GitHubAuth.setToken("ghp_testtoken0000000000000000000000000000000");
      fetchMock.mockResolvedValue(buildResponse(401));

      await gitHubTokenHealthService.refresh({ force: true });

      expect(gitHubTokenHealthService.getState().status).toBe("unhealthy");
      expect(listener).toHaveBeenCalledWith(expect.objectContaining({ status: "unhealthy" }));
    });

    it("leaves state unchanged on network failures", async () => {
      GitHubAuth.setToken("ghp_testtoken0000000000000000000000000000000");
      fetchMock.mockRejectedValue(new Error("ENOTFOUND api.github.com"));

      await gitHubTokenHealthService.refresh({ force: true });

      expect(gitHubTokenHealthService.getState().status).toBe("unknown");
      expect(listener).not.toHaveBeenCalled();
    });

    it("leaves state unchanged on inconclusive 5xx responses", async () => {
      GitHubAuth.setToken("ghp_testtoken0000000000000000000000000000000");
      fetchMock.mockResolvedValue(buildResponse(503));

      await gitHubTokenHealthService.refresh({ force: true });

      expect(gitHubTokenHealthService.getState().status).toBe("unknown");
      expect(listener).not.toHaveBeenCalled();
    });

    it("coalesces concurrent probes into one in-flight request", async () => {
      GitHubAuth.setToken("ghp_testtoken0000000000000000000000000000000");
      let resolveFetch: ((value: Response) => void) | null = null;
      fetchMock.mockImplementation(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          })
      );

      const first = gitHubTokenHealthService.refresh({ force: true });
      const second = gitHubTokenHealthService.refresh({ force: true });

      expect(fetchMock).toHaveBeenCalledTimes(1);

      resolveFetch!(buildResponse(200));
      await Promise.all([first, second]);

      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("respects the 5-minute focus cooldown by default", async () => {
      GitHubAuth.setToken("ghp_testtoken0000000000000000000000000000000");
      let now = 1_000_000;
      gitHubTokenHealthService._setNowForTests(() => now);
      fetchMock.mockResolvedValue(buildResponse(200));

      await gitHubTokenHealthService.refresh({ force: true });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Within cooldown window — no additional probe.
      now += HEALTH_CHECK_FOCUS_COOLDOWN_MS - 1_000;
      await gitHubTokenHealthService.refresh();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Past cooldown window — probe runs again.
      now += 2_000;
      await gitHubTokenHealthService.refresh();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("force refresh bypasses the cooldown", async () => {
      GitHubAuth.setToken("ghp_testtoken0000000000000000000000000000000");
      const now = 1_000_000;
      gitHubTokenHealthService._setNowForTests(() => now);
      fetchMock.mockResolvedValue(buildResponse(200));

      await gitHubTokenHealthService.refresh({ force: true });
      await gitHubTokenHealthService.refresh({ force: true });

      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  describe("token version guard", () => {
    it("discards a probe result after the token changed mid-flight", async () => {
      GitHubAuth.setToken("ghp_stale00000000000000000000000000000000000");

      let resolveFetch: ((value: Response) => void) | null = null;
      fetchMock.mockImplementation(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          })
      );

      const probe = gitHubTokenHealthService.refresh({ force: true });

      // User updates their token while the probe is in flight.
      GitHubAuth.setToken("ghp_fresh00000000000000000000000000000000000");

      resolveFetch!(buildResponse(401));
      await probe;

      expect(gitHubTokenHealthService.getState().status).toBe("unknown");
      expect(listener).not.toHaveBeenCalledWith(expect.objectContaining({ status: "unhealthy" }));
    });

    it("does not repopulate stale auth metadata after mid-flight token rotation", async () => {
      GitHubAuth.setToken("ghp_stale00000000000000000000000000000000000");

      let resolveFetch: ((value: Response) => void) | null = null;
      fetchMock.mockImplementation(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          })
      );

      const probe = gitHubTokenHealthService.refresh({ force: true });

      // New token rotates in — this must clear `lastAuthMetadata` via
      // `clearAuthMetadata()`. A late-arriving response from the old token
      // carrying an `X-GitHub-SSO` header would otherwise repopulate the
      // metadata store with a URL that belongs to a session we no longer
      // care about.
      GitHubAuth.setToken("ghp_fresh00000000000000000000000000000000000");

      resolveFetch!(
        buildResponse(403, {
          "x-github-sso":
            "required; url=https://github.com/orgs/stale/sso?authorization_request=abc",
        })
      );
      await probe;

      expect(getLastAuthMetadata()).toBeNull();
    });
  });

  describe("credential change during an in-flight probe (#12325)", () => {
    const TOKEN_A = "ghp_stale00000000000000000000000000000000000";
    const TOKEN_B = "ghp_fresh00000000000000000000000000000000000";
    const TOKEN_C = "ghp_newest0000000000000000000000000000000000";

    /**
     * Drive the service to a settled verdict for `token`, then clear the call
     * records. Every case here starts from a real verdict — a service still at
     * `unknown` hides the banner already, so it cannot show that the fix
     * cleared one.
     */
    async function seed(token: string, probeStatus: number) {
      GitHubAuth.setToken(token);
      fetchMock.mockResolvedValue(buildResponse(probeStatus));
      await gitHubTokenHealthService.refresh({ force: true });
      fetchMock.mockClear();
      listener.mockClear();
    }

    /** A fetch stub whose every call stays pending until settled by index. */
    function deferredFetch() {
      const settlers: Array<{
        resolve: (r: Response) => void;
        reject: (e: unknown) => void;
      }> = [];
      fetchMock.mockImplementation(
        () =>
          new Promise<Response>((resolve, reject) => {
            settlers.push({ resolve, reject });
          })
      );
      return settlers;
    }

    it("re-probes with the new credential instead of folding into the stale probe", async () => {
      // The stuck state from the issue: the expired token's verdict is in.
      await seed(TOKEN_A, 401);
      expect(gitHubTokenHealthService.getState().status).toBe("unhealthy");
      const settlers = deferredFetch();

      const stale = gitHubTokenHealthService.refresh({ force: true });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // The credential-save path: deliver the new token, then ask for a probe.
      GitHubAuth.setToken(TOKEN_B);
      const reprobe = gitHubTokenHealthService.refresh({ force: true });

      // Nothing new goes on the wire while the stale probe is still out.
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // The stale probe answers 401 for the *old* token; the version guard
      // discards it, which is exactly why joining it would have lost the
      // re-probe and left the "token expired" banner up.
      settlers[0].resolve(buildResponse(401));
      await stale;
      // Still unhealthy: the stale 401 was discarded and nothing has confirmed
      // the new token yet. Saving a credential must not clear the banner on
      // its own — only a probe of the new token may.
      expect(gitHubTokenHealthService.getState().status).toBe("unhealthy");

      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      expect(fetchMock).toHaveBeenLastCalledWith(
        "https://api.github.com/rate_limit",
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: `Bearer ${TOKEN_B}`,
          }),
        })
      );

      settlers[1].resolve(buildResponse(200));
      await reprobe;

      expect(gitHubTokenHealthService.getState().status).toBe("healthy");
      expect(listener).toHaveBeenCalledWith(expect.objectContaining({ status: "healthy" }));
    });

    it("leaves the new credential unhealthy when its own probe returns 401", async () => {
      await seed(TOKEN_A, 200);
      expect(gitHubTokenHealthService.getState().status).toBe("healthy");
      const settlers = deferredFetch();

      const stale = gitHubTokenHealthService.refresh({ force: true });
      GitHubAuth.setToken(TOKEN_B);
      const reprobe = gitHubTokenHealthService.refresh({ force: true });

      settlers[0].resolve(buildResponse(200));
      await stale;
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

      // The replacement credential is the one that decides — a save alone
      // never establishes health.
      settlers[1].resolve(buildResponse(401));
      await reprobe;

      expect(gitHubTokenHealthService.getState().status).toBe("unhealthy");
    });

    it("folds piled-up refreshes into a single probe for the latest credential", async () => {
      GitHubAuth.setToken(TOKEN_A);
      const settlers = deferredFetch();

      const stale = gitHubTokenHealthService.refresh({ force: true });
      GitHubAuth.setToken(TOKEN_B);
      const first = gitHubTokenHealthService.refresh({ force: true });
      const second = gitHubTokenHealthService.refresh({ force: true });
      const third = gitHubTokenHealthService.refresh({ force: true });

      settlers[0].resolve(buildResponse(401));
      await stale;
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

      settlers[1].resolve(buildResponse(200));
      await Promise.all([first, second, third]);

      // One follow-up, not three — the queued re-probe is shared.
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(gitHubTokenHealthService.getState().status).toBe("healthy");
    });

    it("still re-probes when the stale probe fails in transport", async () => {
      GitHubAuth.setToken(TOKEN_A);
      const settlers = deferredFetch();

      const stale = gitHubTokenHealthService.refresh({ force: true });
      GitHubAuth.setToken(TOKEN_B);
      const reprobe = gitHubTokenHealthService.refresh({ force: true });

      // A network failure on the displaced probe must not cancel the re-probe
      // it displaced.
      settlers[0].reject(new Error("ENOTFOUND"));
      await stale;
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

      settlers[1].resolve(buildResponse(200));
      await reprobe;

      expect(gitHubTokenHealthService.getState().status).toBe("healthy");
    });

    it("drops a stale unhealthy verdict to unknown when the credential is cleared", async () => {
      await seed(TOKEN_A, 401);
      expect(gitHubTokenHealthService.getState().status).toBe("unhealthy");
      const settlers = deferredFetch();

      const stale = gitHubTokenHealthService.refresh({ force: true });
      // Clearing during an in-flight probe: the follow-up finds no token and
      // settles on `unknown` rather than leaving the expired verdict — and the
      // banner — standing.
      GitHubAuth.clearToken();
      const reprobe = gitHubTokenHealthService.refresh({ force: true });

      settlers[0].resolve(buildResponse(401));
      await stale;
      await reprobe;

      expect(gitHubTokenHealthService.getState().status).toBe("unknown");
      expect(listener).toHaveBeenCalledWith(expect.objectContaining({ status: "unknown" }));
      // No token means no request — the verdict is dropped, not re-probed.
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("probes the newest credential when two replacements land during one probe", async () => {
      await seed(TOKEN_A, 401);
      const settlers = deferredFetch();

      const stale = gitHubTokenHealthService.refresh({ force: true });
      GitHubAuth.setToken(TOKEN_B);
      const afterB = gitHubTokenHealthService.refresh({ force: true });
      GitHubAuth.setToken(TOKEN_C);
      const afterC = gitHubTokenHealthService.refresh({ force: true });

      settlers[0].resolve(buildResponse(401));
      await stale;
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

      // The queued probe re-reads the current credential rather than capturing
      // the one its caller saw, so it can never authenticate with a token that
      // was already superseded while it waited.
      expect(fetchMock).toHaveBeenLastCalledWith(
        "https://api.github.com/rate_limit",
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: `Bearer ${TOKEN_C}`,
          }),
        })
      );

      settlers[1].resolve(buildResponse(200));
      await Promise.all([afterB, afterC]);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(gitHubTokenHealthService.getState().status).toBe("healthy");
    });

    it("drops the queued re-probe when the plugin stops before it runs", async () => {
      GitHubAuth.setToken(TOKEN_A);
      const settlers = deferredFetch();

      const stale = gitHubTokenHealthService.refresh({ force: true });
      GitHubAuth.setToken(TOKEN_B);
      const reprobe = gitHubTokenHealthService.refresh({ force: true });

      // Plugin disabled while the stale probe is still on the wire — the
      // queued re-probe must go back through the lifecycle gate, not around it.
      gitHubTokenHealthService.stop();
      settlers[0].resolve(buildResponse(401));
      await stale;
      // Give the queued continuation its turn before asserting. A follow-up
      // that skipped the gate would issue a fetch nothing ever settles, so
      // `await reprobe` alone would hang to the suite timeout rather than
      // failing on the count.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await reprobe;
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("transitions", () => {
    it("does not re-emit when the probe result matches the current status", async () => {
      GitHubAuth.setToken("ghp_testtoken0000000000000000000000000000000");
      fetchMock.mockResolvedValue(buildResponse(401));

      await gitHubTokenHealthService.refresh({ force: true });
      expect(listener).toHaveBeenCalledTimes(1);

      await gitHubTokenHealthService.refresh({ force: true });
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it("emits when transitioning from unhealthy back to healthy", async () => {
      GitHubAuth.setToken("ghp_testtoken0000000000000000000000000000000");
      fetchMock.mockResolvedValueOnce(buildResponse(401));
      await gitHubTokenHealthService.refresh({ force: true });
      listener.mockClear();

      fetchMock.mockResolvedValueOnce(buildResponse(200));
      await gitHubTokenHealthService.refresh({ force: true });

      expect(listener).toHaveBeenCalledWith(expect.objectContaining({ status: "healthy" }));
    });
  });

  describe("resetState()", () => {
    it("returns the service to unknown and notifies listeners", async () => {
      GitHubAuth.setToken("ghp_testtoken0000000000000000000000000000000");
      fetchMock.mockResolvedValue(buildResponse(401));
      await gitHubTokenHealthService.refresh({ force: true });
      listener.mockClear();

      gitHubTokenHealthService.resetState();

      expect(gitHubTokenHealthService.getState().status).toBe("unknown");
      expect(listener).toHaveBeenCalledWith(expect.objectContaining({ status: "unknown" }));
    });

    it("is a no-op when the state is already unknown", () => {
      gitHubTokenHealthService.resetState();
      expect(listener).not.toHaveBeenCalled();
    });
  });

  describe("SSO URL capture", () => {
    it("surfaces the captured SSO URL in the state payload", async () => {
      GitHubAuth.setToken("ghp_testtoken0000000000000000000000000000000");
      fetchMock.mockResolvedValue(
        buildResponse(200, {
          "x-github-sso":
            "required; url=https://github.com/orgs/acme/sso?authorization_request=abc123",
        })
      );

      await gitHubTokenHealthService.refresh({ force: true });

      const state = gitHubTokenHealthService.getState();
      expect(state.ssoUrl).toBe("https://github.com/orgs/acme/sso?authorization_request=abc123");
    });
  });

  describe("plugin-owned lifecycle gate", () => {
    beforeEach(() => {
      GitHubAuth.setToken("ghp_testtoken0000000000000000000000000000000");
      fetchMock.mockResolvedValue(buildResponse(200));
    });

    it("skips probes while stopped — even forced focus/wake refreshes", async () => {
      gitHubTokenHealthService.stop();

      await gitHubTokenHealthService.refresh({ force: true });
      await gitHubTokenHealthService.refresh();

      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("stop() keeps host transport listeners wired for a later re-enable", async () => {
      gitHubTokenHealthService.stop();
      gitHubTokenHealthService.start();

      await gitHubTokenHealthService.refresh({ force: true });

      // The relay listener registered in beforeEach must still observe the
      // healthy transition — a disable/enable cycle must not orphan it.
      expect(listener).toHaveBeenCalledWith(expect.objectContaining({ status: "healthy" }));
    });

    it("discards a probe that completes after stop() — no late state publish", async () => {
      let resolveProbe: (r: Response) => void = () => {};
      fetchMock.mockImplementation(
        () =>
          new Promise<Response>((resolve) => {
            resolveProbe = resolve;
          })
      );

      const inFlight = gitHubTokenHealthService.refresh({ force: true });
      // Plugin disabled while the probe is on the wire.
      gitHubTokenHealthService.stop();
      resolveProbe(buildResponse(401));
      await inFlight;

      // A late 401 must not resurrect an unhealthy banner for an integration
      // the user just turned off.
      expect(gitHubTokenHealthService.getState().status).toBe("unknown");
      expect(listener).not.toHaveBeenCalledWith(expect.objectContaining({ status: "unhealthy" }));
    });
  });

  describe("verdicts from ordinary requests (#18504)", () => {
    const TOKEN = "ghp_testtoken0000000000000000000000000000000";
    const OTHER_TOKEN = "ghp_othertoken000000000000000000000000000000";
    const API_URL = "https://api.github.com/repos/acme/widgets/pulls";
    let requestFetch: Mock;

    beforeEach(() => {
      gitHubRateLimitService._resetForTests();
      requestFetch = vi.fn();
      vi.stubGlobal("fetch", requestFetch);
      GitHubAuth.setToken(TOKEN);
      // Offline probe: only the request path can produce a verdict here.
      fetchMock.mockRejectedValue(new Error("ENOTFOUND"));
      gitHubTokenHealthService.start();
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      _resetEnterpriseHostForTests();
      GitHubAuth._resetSessionsForTests();
    });

    const badCredentials = () =>
      new Response(JSON.stringify({ message: "Bad credentials", status: "401" }), { status: 401 });
    const notModified = () => new Response(null, { status: 304 });

    const send = (
      token: string = TOKEN,
      init: { daintreeDetached?: boolean } = {},
      url = API_URL
    ) =>
      rateLimitAwareFetch(url, {
        ...init,
        headers: { Authorization: `Bearer ${token}` },
      });

    const answer = async (response: Response) => {
      requestFetch.mockResolvedValueOnce(response);
      return send();
    };

    /** Start a request whose response arrives only when `settle` is called. */
    async function sendPending(token: string = TOKEN) {
      let settle!: (response: Response) => void;
      requestFetch.mockImplementationOnce(
        () => new Promise<Response>((resolve) => (settle = resolve))
      );
      const calls = requestFetch.mock.calls.length;
      const done = send(token);
      await vi.waitFor(() => expect(requestFetch.mock.calls.length).toBe(calls + 1));
      return (response: Response) => {
        settle(response);
        return done;
      };
    }

    it("turns unhealthy on a rejected request, then healthy once GitHub accepts the token", async () => {
      await answer(new Response("[]", { status: 200 }));
      expect(gitHubTokenHealthService.getState().status).toBe("healthy");
      listener.mockClear();
      fetchMock.mockClear();

      const rejected = await answer(badCredentials());
      expect(gitHubTokenHealthService.getState().status).toBe("unhealthy");
      // The caller still gets a readable body to classify.
      expect(await rejected.text()).toContain("Bad credentials");

      await answer(badCredentials());
      await answer(notModified());
      expect(gitHubTokenHealthService.getState().status).toBe("healthy");

      expect(listener.mock.calls.map(([state]) => state.status)).toEqual(["unhealthy", "healthy"]);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("sees a rejection and the recovery of a GraphQL query", async () => {
      requestFetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ message: "Bad credentials" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        })
      );
      await expect(GitHubAuth.createClient()!("{ viewer { login } }")).rejects.toThrow(
        "Bad credentials"
      );
      expect(gitHubTokenHealthService.getState().status).toBe("unhealthy");

      requestFetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ data: { viewer: { login: "octocat" } } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      );
      await GitHubAuth.createClient()!("{ viewer { login } }");
      expect(gitHubTokenHealthService.getState().status).toBe("healthy");
    });

    it("hears a REST write's answer, on a host that polls nothing", async () => {
      const repo = { host: "github.com", owner: "acme", repo: "widgets", rawData: null };
      requestFetch.mockResolvedValueOnce(badCredentials());
      await expect(closePRImpl(repo, 7)).rejects.toThrow("HTTP 401 — ");
      expect(gitHubTokenHealthService.getState().status).toBe("unhealthy");

      requestFetch.mockResolvedValueOnce(new Response("{}", { status: 200 }));
      await expect(closePRImpl(repo, 7)).rejects.toThrow("missing PR number");
      expect(gitHubTokenHealthService.getState().status).toBe("healthy");
    });

    it("frees request slots while rejected bodies are still arriving", async () => {
      const finish: Array<() => void> = [];
      const stalled = Array.from({ length: GITHUB_FETCH_CONCURRENCY }, () => {
        const body = new ReadableStream({ start: (c) => void finish.push(() => c.close()) });
        requestFetch.mockResolvedValueOnce(new Response(body, { status: 401 }));
        return send();
      });

      await answer(notModified());
      expect(gitHubTokenHealthService.getState().status).toBe("healthy");

      finish.forEach((close) => close());
      await Promise.all(stalled);
    });

    it("doesn't fail a request when a health subscriber throws", async () => {
      const hostile = new Error();
      Object.defineProperty(hostile, "message", {
        get() {
          throw new Error("unreadable");
        },
      });
      listener.mockImplementationOnce(() => {
        throw hostile;
      });
      expect((await answer(notModified())).status).toBe(304);
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it("recovers when the rejected token is replaced", async () => {
      await answer(badCredentials());
      expect(gitHubTokenHealthService.getState().status).toBe("unhealthy");
      GitHubAuth.setToken(OTHER_TOKEN);

      requestFetch.mockResolvedValueOnce(notModified());
      await send(OTHER_TOKEN);

      const state = gitHubTokenHealthService.getState();
      expect(state.status).toBe("healthy");
      expect(state.tokenVersion).toBe(GitHubAuth.getTokenVersion());
    });

    it.each([
      ["a 403", () => new Response("Bad credentials", { status: 403 })],
      ["a 404", () => new Response("Not Found", { status: 404 })],
      ["a 5xx", () => new Response("Bad credentials", { status: 502 })],
      ["a 401 that isn't about the token", () => new Response("<html></html>", { status: 401 })],
      [
        "a 401 whose body is cut off",
        () => {
          const body = new ReadableStream({ start: (c) => c.error(new Error("aborted")) });
          return new Response(body, { status: 401 });
        },
      ],
    ])("leaves either verdict untouched on %s", async (_label, response) => {
      for (const [settled, status] of [
        [notModified(), "healthy"],
        [badCredentials(), "unhealthy"],
      ] as const) {
        await answer(settled);
        await answer(response());
        expect(gitHubTokenHealthService.getState().status).toBe(status);
      }
    });

    it("leaves the verdict untouched when the request never reaches GitHub", async () => {
      await answer(notModified());
      requestFetch.mockRejectedValueOnce(new TypeError("fetch failed"));
      await expect(send()).rejects.toThrow("fetch failed");
      expect(gitHubTokenHealthService.getState().status).toBe("healthy");
    });

    it("ignores tokens that aren't the configured one", async () => {
      await answer(notModified());

      requestFetch.mockImplementation(() => Promise.resolve(badCredentials()));
      await send(OTHER_TOKEN);
      await send(TOKEN, { daintreeDetached: true });
      await rateLimitAwareFetch(API_URL);

      expect(gitHubTokenHealthService.getState().status).toBe("healthy");
    });

    it("ignores an Enterprise Server's answer", async () => {
      // Same token value and version on both hosts, so only the host tells them
      // apart. The server's session comes first, or the token is held to
      // github.com and the request is refused.
      GitHubAuth._resetSessionsForTests();
      setEnterpriseHost("ghe.acme.test");
      GitHubAuth.setMemoryToken(TOKEN, "ghe.acme.test");
      GitHubAuth.setMemoryToken(TOKEN);

      requestFetch.mockResolvedValueOnce(badCredentials());
      await send(TOKEN, {}, "https://ghe.acme.test/api/v3/user");

      expect(requestFetch).toHaveBeenCalledTimes(1);
      expect(gitHubTokenHealthService.getState().status).toBe("unknown");
    });

    it("ignores a response that outlived its token, even when the same value is saved again", async () => {
      const settle = await sendPending();
      GitHubAuth.setToken(TOKEN);
      await settle(badCredentials());
      expect(gitHubTokenHealthService.getState().status).toBe("unknown");
    });

    it("doesn't let a slow answer overturn one to a later request", async () => {
      const settleAccepted = await sendPending();
      await answer(badCredentials());
      await settleAccepted(notModified());
      expect(gitHubTokenHealthService.getState().status).toBe("unhealthy");

      const settleRejected = await sendPending();
      await answer(notModified());
      await settleRejected(badCredentials());
      expect(gitHubTokenHealthService.getState().status).toBe("healthy");

      // A newer answer that only repeats the verdict still outranks it.
      const settleRejectedLater = await sendPending();
      await answer(notModified());
      await settleRejectedLater(badCredentials());
      expect(gitHubTokenHealthService.getState().status).toBe("healthy");
    });

    it("doesn't let a slow probe overturn a later request's rejection", async () => {
      let settleProbe!: (response: Response) => void;
      fetchMock.mockImplementation(
        () => new Promise<Response>((resolve) => (settleProbe = resolve))
      );
      // Let the offline start() probe finish so this one isn't folded into it.
      await new Promise((resolve) => setTimeout(resolve, 0));
      const probe = gitHubTokenHealthService.refresh({ force: true });

      await answer(badCredentials());
      settleProbe(buildResponse(200));
      await probe;

      expect(gitHubTokenHealthService.getState().status).toBe("unhealthy");
    });

    it("keeps the focus probe on its own cooldown", async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await answer(badCredentials());
      expect(gitHubTokenHealthService.getState().status).toBe("unhealthy");

      fetchMock.mockClear();
      fetchMock.mockResolvedValue(buildResponse(200));
      await gitHubTokenHealthService.refresh();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(gitHubTokenHealthService.getState().status).toBe("healthy");
    });

    it("stays silent while stopped and resumes after a restart", async () => {
      const settleWhileStopped = await sendPending();
      const settleAfterRestart = await sendPending();
      gitHubTokenHealthService.stop();
      await settleWhileStopped(badCredentials());
      await answer(badCredentials());

      gitHubTokenHealthService.start();
      await settleAfterRestart(badCredentials());
      expect(gitHubTokenHealthService.getState().status).toBe("unknown");

      await answer(badCredentials());
      expect(gitHubTokenHealthService.getState().status).toBe("unhealthy");
      expect(listener).toHaveBeenCalledTimes(1);
    });
  });
});
