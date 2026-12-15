import type { GitHubTokenHealthPayload, GitHubTokenHealthStatus } from "../shared/types.js";
import { logDebug, logInfo, logWarn } from "../../../../electron/utils/logger.js";
import {
  GitHubAuth,
  captureAuthMetadata,
  getLastAuthMetadata,
  nextRequestOrder,
  setCredentialVerdictListener,
} from "./GitHubAuth.js";
import { gitHubRateLimitService } from "./GitHubRateLimitService.js";
import { formatErrorMessage } from "../../../../shared/utils/errorMessage.js";

/** How often background probes run when the app is actively used. */
export const HEALTH_CHECK_INTERVAL_MS = 30 * 60 * 1000;

/** Minimum gap between probes triggered by focus/wake events. */
export const HEALTH_CHECK_FOCUS_COOLDOWN_MS = 5 * 60 * 1000;

/** Timeout on the probe's fetch call — GitHub's `/rate_limit` should respond quickly. */
export const HEALTH_CHECK_FETCH_TIMEOUT_MS = 10_000;

type StateChangeListener = (state: GitHubTokenHealthPayload) => void;

type FetchFn = typeof globalThis.fetch;

interface GitHubTokenHealthServiceOptions {
  /** Override for tests — inject a mock fetch. */
  fetchImpl?: FetchFn;
  /** Override for tests — inject a deterministic clock. */
  now?: () => number;
}

/**
 * Health of the configured GitHub personal access token.
 *
 * Verdicts come from two places: the answers ordinary requests get (reported by
 * `rateLimitAwareFetch` and `tokenVerdictFetch`), and a probe at start, focus, wake and credential
 * change. Only the first works on a host machine nobody sits at, where no
 * window is ever focused (#18504).
 *
 * For the probe, GitHub's `GET /rate_limit` endpoint is ideal:
 *   - Returns HTTP 200 and is exempt from primary quota accounting when the
 *     token is valid (zero-quota, safe to poll indefinitely).
 *   - Returns HTTP 401 "Bad credentials" when the token is expired, revoked,
 *     or malformed — authoritative and unambiguous.
 *
 * Network failures (`ENOTFOUND`, `ETIMEDOUT`, etc.) deliberately do NOT
 * flip the service into `unhealthy`; only an explicit 401 does. This avoids
 * surfacing a "Reconnect to GitHub" banner when the user is merely offline.
 *
 * A monotonically increasing `tokenVersion` (owned by {@link GitHubAuth})
 * guards against a stale in-flight probe clobbering a freshly-updated token.
 */
class GitHubTokenHealthServiceImpl {
  private status: GitHubTokenHealthStatus = "unknown";
  private lastCheckedAt = 0;
  /** Last conclusive probe. Separate from `lastCheckedAt` so request traffic can't hold off a focus probe. */
  private lastProbeAt = 0;
  /** Send order of the request behind the current verdict; an older request can't overturn it. */
  private verdictOrder = 0;
  private tokenVersionAtLastCheck = -1;
  private pendingCheck: Promise<void> | null = null;
  /** Token version the in-flight probe was started for; `-1` while idle. */
  private pendingVersion = -1;
  /** At most one queued re-probe for a credential that changed mid-flight. */
  private followUp: Promise<void> | null = null;
  private readonly listeners = new Set<StateChangeListener>();
  /**
   * Lifecycle gate owned by GitHub plugin activation (#9304 follow-up).
   * Probes only run between start() and stop(): powerMonitor focus/wake
   * refresh() calls arrive unconditionally from core, and without this gate
   * a disabled plugin would keep probing GitHub in the background.
   */
  private started = false;

  private fetchImpl: FetchFn;
  private now: () => number;

  constructor(options: GitHubTokenHealthServiceOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Register a subscriber that fires on every state transition. Transports
   * (main-process broadcast to renderer) hook in here.
   */
  onStateChange(listener: StateChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Snapshot of the current state — safe to call before any probe has run. */
  getState(): GitHubTokenHealthPayload {
    const metadata = getLastAuthMetadata();
    return {
      status: this.status,
      tokenVersion: this.tokenVersionAtLastCheck,
      checkedAt: this.lastCheckedAt,
      ssoUrl: metadata?.ssoUrl,
    };
  }

  /**
   * Begin polling. Safe to call multiple times — subsequent calls are no-ops.
   * Fires an immediate probe asynchronously so the first result is available
   * soon after startup without blocking the caller.
   *
   * The recurring interval timer previously installed here was removed (#9054):
   * cold-start, focus, and wake probes cover token-revocation detection, and
   * GitHub guidance is to use response headers rather than polling `/rate_limit`.
   * Between those probes the requests Daintree makes anyway supply the verdict.
   */
  start(): void {
    this.started = true;
    setCredentialVerdictListener(({ accepted, tokenVersion, requestOrder }) =>
      this.applyVerdict(accepted ? "healthy" : "unhealthy", tokenVersion, requestOrder, "request")
    );
    void this.runCheck({ reason: "start" });
  }

  /**
   * Stop probing. Safe to call multiple times. Listeners are kept — they
   * belong to host transports (renderer broadcast relays) that outlive a
   * plugin disable/enable cycle; only `dispose()` clears them at shutdown.
   */
  stop(): void {
    this.started = false;
    setCredentialVerdictListener(null);
  }

  /** Full teardown for app shutdown — also clears host transport listeners. */
  dispose(): void {
    this.stop();
    this.listeners.clear();
    this.resetState();
  }

  /**
   * Run a probe immediately, subject to a 5-minute cooldown unless `force`
   * is set. Intended for focus/wake handlers that want to recheck promptly
   * without hammering the API when the user is toggling windows rapidly.
   */
  refresh(options: { force?: boolean } = {}): Promise<void> {
    if (!this.started) {
      logDebug("GitHub token health: skipping refresh while stopped");
      return Promise.resolve();
    }
    const force = options.force === true;
    if (!force) {
      const elapsed = this.now() - this.lastProbeAt;
      if (this.lastProbeAt > 0 && elapsed < HEALTH_CHECK_FOCUS_COOLDOWN_MS) {
        logDebug("GitHub token health: skipping refresh within cooldown", { elapsed });
        return Promise.resolve();
      }
    }
    return this.runCheck({ reason: force ? "forced" : "refresh" });
  }

  /**
   * Drop state back to `unknown` — used on token change so a stale healthy
   * badge from the previous token doesn't bleed into the new token's
   * reality.
   */
  resetState(): void {
    if (this.status === "unknown" && this.lastCheckedAt === 0) return;
    this.status = "unknown";
    this.lastCheckedAt = 0;
    this.lastProbeAt = 0;
    this.tokenVersionAtLastCheck = -1;
    this.notifyListeners();
  }

  /** Test-only helper. */
  _resetForTests(): void {
    this.listeners.clear();
    this.status = "unknown";
    this.lastCheckedAt = 0;
    this.lastProbeAt = 0;
    this.tokenVersionAtLastCheck = -1;
    this.pendingCheck = null;
    this.pendingVersion = -1;
    this.followUp = null;
    // Reset into the operational (started) posture: probe-behavior tests
    // exercise a running service; the lifecycle gate has its own tests.
    this.started = true;
    setCredentialVerdictListener(null);
  }

  /** Test-only helper. */
  _setFetchForTests(fetchImpl: FetchFn): void {
    this.fetchImpl = fetchImpl;
  }

  /** Test-only helper. */
  _setNowForTests(now: () => number): void {
    this.now = now;
  }

  private async runCheck(context: { reason: string }): Promise<void> {
    if (this.pendingCheck) {
      // Coalesce concurrent probes — two wake/focus events firing back-to-back
      // shouldn't produce two in-flight requests.
      if (GitHubAuth.getTokenVersion() === this.pendingVersion) return this.pendingCheck;

      // The in-flight probe belongs to a superseded credential, so it will
      // discard its own result on the token-version guard below. Joining it
      // would silently swallow this request — which is exactly how a "token
      // expired" banner survived saving a valid token (#12325): the save bumps
      // the version, then the credential-change re-probe folds into the dead
      // probe and no check ever runs for the new token. Queue one follow-up
      // instead; concurrent requests share it, and it re-reads the current
      // credential rather than capturing this caller's.
      this.followUp ??= this.pendingCheck
        .catch(() => {
          // A failed predecessor must not cancel the re-probe it displaced.
        })
        .then(() => {
          this.followUp = null;
          // Back through refresh() so a stop() while we waited still gates it.
          return this.refresh({ force: true });
        });
      return this.followUp;
    }

    const token = GitHubAuth.getToken();
    if (!token) {
      // No token configured: clear any lingering state so a previously-unhealthy
      // banner doesn't hang around after the user clears the token.
      if (this.status !== "unknown") {
        this.status = "unknown";
        this.lastCheckedAt = this.now();
        this.notifyListeners();
      }
      return;
    }

    // Don't probe while a rate-limit block is active — the probe would just
    // count against the limit. The block clears itself on `resumeAt`, and
    // the next interval/refresh tick will pick up the check.
    const block = gitHubRateLimitService.shouldBlockRequest();
    if (block.blocked) {
      logDebug("GitHub token health: skipping probe — rate limit active", {
        reason: block.reason,
        resumeAt: block.resumeAt,
      });
      return;
    }

    const versionAtStart = GitHubAuth.getTokenVersion();
    const order = nextRequestOrder();
    this.pendingVersion = versionAtStart;

    this.pendingCheck = (async () => {
      try {
        const response = await this.fetchImpl("https://api.github.com/rate_limit", {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github.v3+json",
            "User-Agent": "Daintree-Electron",
            "X-GitHub-Api-Version": "2022-11-28",
          },
          signal: AbortSignal.timeout(HEALTH_CHECK_FETCH_TIMEOUT_MS),
        });

        // Probe completed after stop() (plugin disabled mid-flight): discard
        // so a late result can't re-publish healthy/unhealthy state over the
        // disabled reset and resurrect a banner for an off integration.
        if (!this.started) {
          logDebug("GitHub token health: probe result discarded after stop", {
            reason: context.reason,
          });
          return;
        }

        // Late-arriving probe from a previous token: discard so it can't
        // clobber state — including `lastAuthMetadata` — set by the
        // currently-configured token. Must be checked *before* passive
        // metadata capture so a stale `X-GitHub-SSO` header from token A
        // doesn't repopulate the metadata store after token B took over.
        if (GitHubAuth.getTokenVersion() !== versionAtStart) {
          logDebug("GitHub token health: stale probe discarded", {
            versionAtStart,
            currentVersion: GitHubAuth.getTokenVersion(),
          });
          return;
        }

        // Passive auth metadata capture (X-GitHub-SSO, token expiry header)
        // — this is the same capture the Octokit fetch wrapper does, but the
        // health probe uses raw `fetch()` so we mirror the behavior here.
        try {
          captureAuthMetadata(response.headers);
        } catch {
          // Metadata capture must never break the probe.
        }

        if (response.status === 401) {
          this.lastProbeAt = this.now();
          this.applyVerdict("unhealthy", versionAtStart, order, "/rate_limit");
          return;
        }

        if (response.status >= 200 && response.status < 300) {
          this.lastProbeAt = this.now();
          this.applyVerdict("healthy", versionAtStart, order, "/rate_limit");
          return;
        }

        // Non-401 errors (403 from org policy, 5xx from GitHub downtime, etc.)
        // aren't definitive signals about the token itself. Log and leave the
        // state untouched so a transient server error doesn't trigger a
        // spurious reconnect banner.
        logWarn("GitHub token health: inconclusive response status", {
          status: response.status,
          reason: context.reason,
        });
      } catch (err) {
        // Network failures (`ENOTFOUND`, `ETIMEDOUT`, `AbortError`, etc.) are
        // not authoritative token-dead signals — don't flip state.
        logDebug("GitHub token health: probe failed (network/transport)", {
          error: formatErrorMessage(err, "Token health probe failed"),
          reason: context.reason,
        });
      }
    })().finally(() => {
      this.pendingCheck = null;
      this.pendingVersion = -1;
    });

    return this.pendingCheck;
  }

  private applyVerdict(
    status: GitHubTokenHealthStatus,
    tokenVersion: number,
    requestOrder: number,
    source: "/rate_limit" | "request"
  ): void {
    if (requestOrder < this.verdictOrder) return;
    const previous = this.status;
    this.status = status;
    this.verdictOrder = requestOrder;
    this.lastCheckedAt = this.now();
    this.tokenVersionAtLastCheck = tokenVersion;
    if (previous === status) return;

    if (status === "unhealthy") {
      logInfo(`GitHub token health: unhealthy (401 from ${source})`);
    } else {
      logInfo("GitHub token health: healthy");
    }
    this.notifyListeners();
  }

  private notifyListeners(): void {
    const snapshot = this.getState();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch (err) {
        // A misbehaving transport must not break health-check bookkeeping.
        logWarn("GitHub token-health listener threw", {
          error: formatErrorMessage(err, "Token-health listener failed"),
        });
      }
    }
  }
}

export { GitHubTokenHealthServiceImpl };
export const gitHubTokenHealthService = new GitHubTokenHealthServiceImpl();
