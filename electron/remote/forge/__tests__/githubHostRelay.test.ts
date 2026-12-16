import { describe, expect, it, vi } from "vitest";
import type {
  AnyForgeProviderImpl,
  RepoRef,
} from "../../../../shared/types/forge.js";
import { BUILTIN_GITHUB_PROVIDER_ID } from "../../../../shared/utils/forgeProviderIds.js";
import type { ClientEndpoint } from "../../../ipc/endpoint.js";
import { createGitHubHostRouter } from "../githubHostRelay.js";
import { GITHUB_RELAY_METHOD } from "../githubRelay.js";

const REPO: RepoRef = {
  host: "github.com",
  owner: "acme",
  repo: "widgets",
  rawData: { local: true },
  projectPath: "/srv/acme/widgets",
};

function fakeImpl() {
  return {
    getCredentials: vi.fn(async () => null),
    getPR: vi.fn(async () => ({ number: 7, source: "host" })),
    buildPRUrl: vi.fn(() => "https://github.com/acme/widgets/pull/7"),
    mergePR: vi.fn(async () => ({ merged: true, source: "host" })),
    batchLookups: {
      getCIStatuses: vi.fn(async () => new Map([[7, null]])),
    },
    avatars: {
      resolveAuthorAvatar: vi.fn(async () => "host-avatar"),
      getCacheGeneration: vi.fn(() => 3),
    },
  };
}

function driver(
  answer: (method: string, payload: unknown) => Promise<unknown>,
) {
  const request = vi.fn(answer);
  return {
    endpoint: { kind: "remote-view", request } as unknown as ClientEndpoint,
    request,
  };
}

function route(
  impl: ReturnType<typeof fakeImpl>,
  remote: ClientEndpoint | null,
) {
  const remoteDriverFor = vi.fn(async () => remote);
  const router = createGitHubHostRouter({ remoteDriverFor });
  const routed = router.route(
    BUILTIN_GITHUB_PROVIDER_ID,
    impl as unknown as AnyForgeProviderImpl,
  ) as unknown as ReturnType<typeof fakeImpl>;
  return { router, routed, remoteDriverFor };
}

describe("GitHub host router", () => {
  it("runs on the host when nobody on another machine drives the project", async () => {
    const impl = fakeImpl();
    const { routed, remoteDriverFor } = route(impl, null);
    await expect(routed.getPR(REPO, 7)).resolves.toEqual({
      number: 7,
      source: "host",
    });
    expect(remoteDriverFor).toHaveBeenCalledWith("/srv/acme/widgets");
    expect(impl.getPR).toHaveBeenCalledWith(REPO, 7);
  });

  it("asks the driving Shell, sending the repository without the host's checkout path", async () => {
    const impl = fakeImpl();
    const { endpoint, request } = driver(async () => ({
      ok: true,
      value: { number: 7, source: "shell" },
    }));
    const { routed } = route(impl, endpoint);
    await expect(routed.getPR(REPO, 7, { fresh: true })).resolves.toEqual({
      number: 7,
      source: "shell",
    });
    expect(impl.getPR).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledWith(
      GITHUB_RELAY_METHOD,
      {
        path: "getPR",
        args: [
          { host: "github.com", owner: "acme", repo: "widgets", rawData: null },
          7,
          { fresh: true },
        ],
      },
      expect.objectContaining({ timeoutMs: expect.any(Number) }),
    );
  });

  it("relays capability operations by their path, and writes too", async () => {
    const impl = fakeImpl();
    const { endpoint, request } = driver(async (_method, payload) => ({
      ok: true,
      value: (payload as { path: string }).path,
    }));
    const { routed } = route(impl, endpoint);
    await expect(routed.batchLookups.getCIStatuses(REPO, [7])).resolves.toBe(
      "batchLookups.getCIStatuses",
    );
    await expect(routed.mergePR(REPO, 7)).resolves.toBe("mergePR");
    // The avatar lookup names its repository second.
    await expect(
      routed.avatars.resolveAuthorAvatar("a@example.com", REPO),
    ).resolves.toBe("avatars.resolveAuthorAvatar");
    expect(request.mock.calls[2]![1]).toEqual({
      path: "avatars.resolveAuthorAvatar",
      args: [
        "a@example.com",
        { host: "github.com", owner: "acme", repo: "widgets", rawData: null },
      ],
    });
  });

  it("keeps URL builders, credentials and cache generations on the host", async () => {
    const impl = fakeImpl();
    const { endpoint, request } = driver(async () => ({
      ok: true,
      value: null,
    }));
    const { routed } = route(impl, endpoint);
    expect(routed.buildPRUrl(REPO, 7)).toBe(
      "https://github.com/acme/widgets/pull/7",
    );
    await routed.getCredentials();
    expect(routed.avatars.getCacheGeneration()).toBe(3);
    expect(request).not.toHaveBeenCalled();
  });

  it("falls back to the host's own credential when the Shell has none", async () => {
    const impl = fakeImpl();
    const { endpoint } = driver(async () => ({
      ok: false,
      reason: "no-credential",
    }));
    const { routed } = route(impl, endpoint);
    await expect(routed.getPR(REPO, 7)).resolves.toEqual({
      number: 7,
      source: "host",
    });
  });

  it("falls back for a Shell from before the relay, and surfaces any other failure", async () => {
    const impl = fakeImpl();
    const unsupported = driver(async () => {
      throw Object.assign(new Error("No handler"), { code: "UNSUPPORTED" });
    });
    await expect(
      route(impl, unsupported.endpoint).routed.getPR(REPO, 7),
    ).resolves.toEqual({
      number: 7,
      source: "host",
    });

    const failing = driver(async () => {
      throw new Error("Bad credentials");
    });
    await expect(
      route(impl, failing.endpoint).routed.getPR(REPO, 7),
    ).rejects.toThrow("Bad credentials");
    expect(impl.getPR).toHaveBeenCalledTimes(1);
  });

  it("runs on the host for a repository with no project path", async () => {
    const impl = fakeImpl();
    const { endpoint, request } = driver(async () => ({
      ok: true,
      value: null,
    }));
    const { routed } = route(impl, endpoint);
    const { projectPath: _projectPath, ...synthetic } = REPO;
    await routed.getPR(synthetic, 7);
    expect(request).not.toHaveBeenCalled();
    expect(impl.getPR).toHaveBeenCalled();
  });

  it("leaves other providers alone and returns one routed impl per impl", async () => {
    const impl = fakeImpl();
    const { router } = route(impl, null);
    const asImpl = impl as unknown as AnyForgeProviderImpl;
    expect(router.route("acme.gitlab.gitlab", asImpl)).toBe(asImpl);
    expect(router.route(BUILTIN_GITHUB_PROVIDER_ID, asImpl)).toBe(
      router.route(BUILTIN_GITHUB_PROVIDER_ID, asImpl),
    );
  });

  it("says whether a repository's GitHub work runs on another machine", async () => {
    const { endpoint } = driver(async () => null);
    const remote = route(fakeImpl(), endpoint).router;
    const local = route(fakeImpl(), null).router;
    await expect(
      remote.runsElsewhere(BUILTIN_GITHUB_PROVIDER_ID, REPO),
    ).resolves.toBe(true);
    await expect(
      remote.runsElsewhere("acme.gitlab.gitlab", REPO),
    ).resolves.toBe(false);
    await expect(
      local.runsElsewhere(BUILTIN_GITHUB_PROVIDER_ID, REPO),
    ).resolves.toBe(false);
  });
});
