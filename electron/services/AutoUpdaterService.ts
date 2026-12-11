// eager-import-allow: reads updater config via store.get and the staged installer via sync fs
import { existsSync, readFileSync } from "fs";
import path from "path";
import { app, BrowserWindow, dialog, ipcMain, autoUpdater as nativeAutoUpdater } from "electron";
import electronUpdater from "electron-updater";
import type { UpdateInfo, ProgressInfo } from "electron-updater";
import * as semver from "semver";
import { CHANNELS } from "../ipc/channels.js";
import { broadcastToRenderer } from "../ipc/utils.js";
import {
  getAttachedShells,
  isExitConfirmationPending,
  setExitConfirmationPending,
} from "../lifecycle/attachedShells.js";
import {
  getActiveAgents,
  showUpdateWarning,
  type QuitImpact,
  type UpdateDecision,
} from "../utils/quitWarning.js";
import { getAgentAvailabilityStore } from "./AgentAvailabilityStore.js";
import {
  getActiveShutdown,
  requestGracefulShutdownForUpdate,
} from "../lifecycle/shutdownCoordinator.js";
import { events } from "./events.js";
import { getSystemSleepService } from "./SystemSleepService.js";
import { trackEvent } from "./TelemetryService.js";
import { store } from "../store.js";
import { PENDING_UPDATE_INSTALL_STAGES } from "../utils/updateInstallStages.js";
import type { PendingUpdateInstallStage } from "../utils/updateInstallStages.js";
import { PRODUCT_NAME, PRODUCT_WEBSITE } from "../utils/productBranding.js";
import { isTrustedRendererUrl } from "../../shared/utils/trustedRenderer.js";
import { isWindowsStoreBuild } from "../../shared/config/distribution.js";
import { notifyAppImageRelocated } from "./appImageRelocation.js";
import { getStagedUpdate, setStagedUpdate } from "./stagedUpdateState.js";
import { armRelaunch } from "../lifecycle/armRelaunch.js";
import { getMainProcessWatchdogClientRef } from "../window/serviceRefs.js";
import { stripLaunchTargets } from "../lifecycle/launchIntent.js";
import { routeAppImageRelaunchThroughWaiter } from "./appImageUpdateRelaunch.js";
import {
  isLinuxPackageUpdater,
  runLinuxPackageInstall,
  type LinuxPackageInstallOutcome,
} from "./linuxPackageUpdateInstall.js";

const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000; // 4 hours
const DISMISS_COOLDOWN_MS = 24 * 60 * 60 * 1000; // 24 hours
// Issue #6401: bounded backoff for transient network failures. The 4-hour
// periodic tick is too coarse to recover from a brief CDN blip or DNS hiccup
// during launch. 30s/2m/8m with ±20% jitter spreads retries across a window
// that's still useful while not pummeling a degraded feed.
const RETRY_BASE_DELAYS_MS = [30_000, 120_000, 480_000] as const;
const MAX_RETRIES = RETRY_BASE_DELAYS_MS.length;
// Issue #6401: spread CDN load on the launch tick across a 60s window so a
// fleet of restarts (e.g. after an OS update) doesn't stampede the feed.
const STARTUP_JITTER_MAX_MS = 60_000;
// Cap dismiss-version length before any further validation. SemVer with
// pre-release/build identifiers stays well under 64 chars; anything longer is
// either malformed or a probe.
const DISMISS_VERSION_MAX_LEN = 64;
// SemVer always starts with a numeric major; requiring a leading digit kills
// the `v1.2.3` / `=1.2.3` tolerance that `semver.valid` permits, so the stored
// form is always canonical.
const DISMISS_VERSION_ALLOWLIST = /^[0-9][0-9a-zA-Z._+-]{0,63}$/;
const TRANSIENT_ERROR_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EPIPE",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTUNREACH",
  "EHOSTDOWN",
  "ECONNABORTED",
]);
const PERMANENT_CERT_ERROR_CODES = new Set([
  "CERT_HAS_EXPIRED",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "CERT_UNTRUSTED",
]);
// Issue #7592: Electron's net stack rejects with errors whose only signal is
// `err.message = "net::ERR_*"` — no Node-style `code`, no `cause`. These two
// allowlists cover the Chromium tokens we explicitly know how to classify.
// Anything outside both sets falls through to the permanent path (fail closed).
const TRANSIENT_NET_ERROR_TOKENS = new Set([
  "ERR_INTERNET_DISCONNECTED",
  "ERR_NETWORK_CHANGED",
  "ERR_CONNECTION_RESET",
  "ERR_CONNECTION_ABORTED",
  "ERR_CONNECTION_CLOSED",
  "ERR_CONNECTION_REFUSED",
  "ERR_CONNECTION_TIMED_OUT",
  "ERR_TIMED_OUT",
  "ERR_NAME_NOT_RESOLVED",
  "ERR_DNS_TIMED_OUT",
  "ERR_ADDRESS_UNREACHABLE",
]);
const PERMANENT_NET_ERROR_TOKENS = new Set([
  "ERR_CERT_DATE_INVALID",
  "ERR_CERT_AUTHORITY_INVALID",
  "ERR_CERT_COMMON_NAME_INVALID",
  "ERR_CERT_REVOKED",
  "ERR_SSL_PROTOCOL_ERROR",
  "ERR_BLOCKED_BY_CLIENT",
  "ERR_NETWORK_ACCESS_DENIED",
  "ERR_HSTS_POLICY_BYPASSED",
]);
const ELECTRON_NET_TOKEN_RE = /net::([A-Z0-9_]+)/g;
const STABLE_FEED_URL = "https://updates.daintree.org/releases/";
const NIGHTLY_FEED_URL = "https://updates.daintree.org/nightly/";
const { autoUpdater } = electronUpdater;

const RESUME_CHECK_DELAY_MS = 7_000;

// Watchdog after `autoUpdater.quitAndInstall()`: if the process is still alive
// after 5s, the install handoff failed to end it and nothing else will.
//
// On macOS that means Squirrel.Mac's ShipIt likely failed to acquire its staging
// lock (electron-builder #8997) and the in-flight `app.quit()` will never fire.
// On Windows/Linux, `BaseUpdater.quitAndInstall()` only schedules its `app.quit()`
// when `install()` SUCCEEDS — a failed install simply returns. That used to be
// survivable (the app stayed live and showed an "Update failed" toast), but the
// install is now preceded by the full graceful-shutdown chain: by this point the
// DB is closed and the PTYs and IPC handlers are torn down, so a non-quitting
// process is a zombie. Hence the watchdog arms on every platform (issue #11104).
//
// `app.exit(0)` force-terminates, which also gives ShipIt a clean shot on the
// next launch. 5s is the community-recommended floor — 3s is too tight under
// memory pressure or slow disk. It only ever fires if the install path failed to
// quit on its own, so a healthy install never reaches it.
const QUIT_AND_INSTALL_WATCHDOG_MS = 5_000;

// An update the user asked to install once the agents finish is looked at once
// a second, and installs only after five quiet looks in a row: an agent that
// settles for a moment between steps and starts again must not be caught at
// the first quiet sample, because once the install claims the shutdown its
// terminals go, whatever the agent reports next.
const INSTALL_WAIT_POLL_MS = 1_000;
const INSTALL_WAIT_QUIET_POLLS = 5;

// 400ms Doherty threshold gates the "Checking…" menu label so a fast CDN
// round-trip (sub-threshold) never flickers a transient label change.
const CHECKING_MENU_DELAY_MS = 400;

// Where the boot-time recovery prompt sends a user whose install handoff failed.
// Squirrel.Mac validates the staged bundle against a code requirement derived
// from the RUNNING app, so an installation that has been replaced by an ad-hoc
// or unsigned local build can never accept a Developer ID update no matter how
// many times it retries — a fresh download is the only way out (issue #11481).
const MANUAL_DOWNLOAD_URL = `${PRODUCT_WEBSITE}/download`;

// electron-updater picks DebUpdater, RpmUpdater or PacmanUpdater from the
// package-type file a Linux package ships, and all three install through
// pkexec or sudo (LinuxUpdater.runCommandWithSudoIfNeeded).
function linuxPackageInstallNeedsPassword(): boolean {
  if (process.platform !== "linux") return false;
  try {
    const type = readFileSync(path.join(process.resourcesPath, "package-type"), "utf-8").trim();
    return type === "deb" || type === "rpm" || type === "pacman";
  } catch {
    return false;
  }
}

// Those packages never install on a plain quit. electron-updater's quit
// handler would run pkexec synchronously, so quitting — or logging out, or
// shutting down — would stop on an administrator password prompt with the main
// thread blocked, and a process killed while the prompt is up leaves pkexec
// holding Daintree's descriptors, which keeps its GPU and network processes
// alive. They install from "Restart to update" alone, where the user asked
// for it; a staged update is offered again on the next launch.
function installsOnQuit(): boolean {
  return !linuxPackageInstallNeedsPassword() && !isLinuxPackageUpdater(autoUpdater);
}

/** "waiting": ready, and set to install once the agents finish. */
export type UpdateMenuState = "idle" | "checking" | "ready" | "waiting";

// Renderer-facing snapshot of the update the user should currently be told
// about. Distinct from `updateDownloaded`, which is the install-authorization
// guard: this one carries dismissal semantics and exists purely so a renderer
// that mounts after the one-shot broadcast (new project view, new window, a
// view restored from LRU eviction) can still pull the current stage.
export type LatestUpdateState = { version: string; downloaded: boolean };

// Why an `update-available` event was not broadcast. The two reasons need
// different cache handling: an event deduped within the session is one an
// as-yet-unopened renderer has still never seen (keep it pullable), whereas a
// dismissed one was explicitly waved off by the user (a fresh window must not
// re-nag them with it).
type UpdateAvailableSuppressionReason = "session-dedup" | "dismiss-cooldown";

class AutoUpdaterService {
  // Outlives dispose(), unlike every other listener here: see initialize().
  private appImageRelocationListenerAttached = false;
  private downloadedVersion: string | null = null;
  private checkInterval: NodeJS.Timeout | null = null;
  private startupJitterTimeout: NodeJS.Timeout | null = null;
  private retryTimeout: NodeJS.Timeout | null = null;
  private resumeTimeout: NodeJS.Timeout | null = null;
  private watchdogTimeout: NodeJS.Timeout | null = null;
  private removeSuspendListener: (() => void) | null = null;
  private removeWakeListener: (() => void) | null = null;
  private retryCount = 0;
  private initialized = false;
  private channelHandlersRegistered = false;
  private updateDownloaded = false;
  // Spans the whole install window — from the moment the shutdown coordinator
  // accepts, through the multi-second cleanup chain, to the updater handoff.
  // Guards re-entry, and tells dispose() (which the cleanup chain itself invokes)
  // not to tear down the state the pending handoff still depends on.
  private installInFlight = false;
  private isManualCheck = false;
  private lastBroadcastVersion: string | null = null;
  // Replayable form of the UPDATE_AVAILABLE / UPDATE_DOWNLOADED broadcasts.
  // Those are one-shot, so a renderer created after they fired never learned an
  // update was pending; this is what UPDATE_GET_LATEST hands such a renderer.
  private latestUpdate: LatestUpdateState | null = null;
  private menuState: UpdateMenuState = "idle";
  private checkingMenuTimeout: NodeJS.Timeout | null = null;
  private menuStateListeners: Set<(state: UpdateMenuState) => void> = new Set();
  private channelGeneration = 0;
  /** The channel generation when the check now running began. */
  private checkGeneration = 0;
  private downloadGeneration = 0;
  // Names the staged download an answer or a wait was given for. A channel
  // switch or a newer download stages another one, which nobody has said yes to.
  private downloadId = 0;
  // The version `downloadId` names: the updater announces a cached download
  // again on a later check, and that replay is the same download, not a new one.
  private stagedVersion: string | null = null;
  private installWait: {
    downloadId: number;
    timer: NodeJS.Timeout;
    quietPolls: number;
    unsubscribe: () => void;
  } | null = null;
  private checkingHandler: (() => void) | null = null;
  private availableHandler: ((info: UpdateInfo) => void) | null = null;
  private notAvailableHandler: ((info: UpdateInfo) => void) | null = null;
  private errorHandler: ((err: Error) => void) | null = null;
  private progressHandler: ((progress: ProgressInfo) => void) | null = null;
  private nativeDownloadedHandler: (() => void) | null = null;
  private nativeErrorHandler: (() => void) | null = null;
  // Downloads handed to macOS's own updater that it hasn't said it has yet. A
  // staged update is ready only once none is outstanding, so an earlier
  // handoff finishing late never vouches for a later download.
  private nativeHandoffsPending = 0;
  private downloadedHandler: ((info: UpdateInfo) => void) | null = null;

  // Persist how far an install attempt got, for the next boot to act on.
  //
  // Writers only ever UPGRADE: the stages are ranked by specificity, so
  // whichever code path learns the most about this attempt wins regardless of
  // the order they fire in. Without that the watchdog — which runs after every
  // failed handoff — would flatten a precise reason back to a bare timeout, and
  // a late updater error could equally clobber a synchronous throw.
  //
  // Best-effort and total: this runs from an EventEmitter "error" listener and
  // from inside the force-exit watchdog, so a throw here would either become a
  // second updater error event or delay the exit. Neither is acceptable — the
  // watchdog must fire whether or not the marker landed.
  private recordInstallStage(stage: PendingUpdateInstallStage): void {
    try {
      const existing = store.get("pendingUpdateInstallStage");
      const existingRank =
        typeof existing === "string"
          ? PENDING_UPDATE_INSTALL_STAGES.indexOf(existing as PendingUpdateInstallStage)
          : -1;
      if (existingRank >= PENDING_UPDATE_INSTALL_STAGES.indexOf(stage)) return;
      store.set("pendingUpdateInstallStage", stage);
    } catch (err) {
      console.error("[MAIN] Failed to persist pendingUpdateInstallStage:", err);
    }
  }

  // Drop the attempt marker. Callers that also clear `pendingUpdateVersion` must
  // do so in a SEPARATE try block — a single one would let a throw on the first
  // delete strand the second key, and a stale attempt marker paired with a fresh
  // version marker is exactly the false positive the boot check must not make.
  private forgetInstallStage(): void {
    try {
      store.delete("pendingUpdateInstallStage");
    } catch (err) {
      console.error("[MAIN] Failed to clear pendingUpdateInstallStage:", err);
    }
  }

  private recordSuccessfulUpdateCheck(): void {
    try {
      store.set("lastUpdateCheck", Date.now());
    } catch (err) {
      console.error("[MAIN] Failed to write lastUpdateCheck to store:", err);
    }
  }

  private clearRetryTimeout(): void {
    if (this.retryTimeout) {
      clearTimeout(this.retryTimeout);
      this.retryTimeout = null;
    }
  }

  private resetRetryState(): void {
    this.clearRetryTimeout();
    this.retryCount = 0;
  }

  private clearCheckingMenuTimeout(): void {
    if (this.checkingMenuTimeout) {
      clearTimeout(this.checkingMenuTimeout);
      this.checkingMenuTimeout = null;
    }
  }

  private setMenuState(state: UpdateMenuState): void {
    if (this.menuState === state) return;
    this.menuState = state;
    this.notifyMenuState();
  }

  private notifyMenuState(): void {
    const state = this.getMenuState();
    for (const listener of this.menuStateListeners) {
      try {
        listener(state);
      } catch (err) {
        console.error("[MAIN] Update menu state listener threw:", err);
      }
    }
  }

  // Derived rather than stored, so a check or an error that leaves a ready
  // update alone can't overwrite the wait the menu is showing.
  getMenuState(): UpdateMenuState {
    return this.menuState === "ready" && this.installWait ? "waiting" : this.menuState;
  }

  private armInstallWait(): void {
    if (this.installWait) {
      this.installWait.quietPolls = 0;
      return;
    }
    const timer = setInterval(() => this.pollInstallWait(), INSTALL_WAIT_POLL_MS);
    // A poll only samples. An agent that changed state between two samples
    // was active in that second, so the quiet count starts over either way:
    // but only for an agent the poll counts, or a help terminal working on
    // would hold the update forever.
    const restart = ({ terminalId }: { terminalId?: string }) => {
      const wait = this.installWait;
      if (!wait) return;
      if (
        terminalId &&
        !getAgentAvailabilityStore()
          .getAgentsByAvailability()
          .some((agent) => agent.terminalId === terminalId)
      ) {
        return;
      }
      wait.quietPolls = 0;
    };
    const unsubscribers = [
      events.on("agent:state-changed", restart),
      events.on("agent:spawned", restart),
    ];
    this.installWait = {
      downloadId: this.downloadId,
      timer,
      quietPolls: 0,
      unsubscribe: () => unsubscribers.forEach((off) => off()),
    };
    this.notifyMenuState();
  }

  private disarmInstallWait(): void {
    if (!this.installWait) return;
    clearInterval(this.installWait.timer);
    this.installWait.unsubscribe();
    this.installWait = null;
    this.notifyMenuState();
  }

  private pollInstallWait(): void {
    const wait = this.installWait;
    if (!wait) return;
    if (
      !this.updateDownloaded ||
      this.menuState !== "ready" ||
      wait.downloadId !== this.downloadId ||
      getActiveShutdown()
    ) {
      this.disarmInstallWait();
      return;
    }
    // An open confirmation (the quit warning, or this one asked again) is the
    // user deciding, and what runs while it is open isn't seen as quiet.
    if (this.installInFlight || isExitConfirmationPending() || this.restartImpact()) {
      wait.quietPolls = 0;
      return;
    }
    wait.quietPolls += 1;
    if (wait.quietPolls < INSTALL_WAIT_QUIET_POLLS) return;
    console.log("[MAIN] Agents finished; installing the update the user set to wait for them");
    this.startQuitAndInstall();
  }

  // Backs UPDATE_GET_LATEST. Returns a copy so a renderer round-trip can never
  // alias the service's own state.
  //
  // Answers null for the whole install window. The shutdown chain runs for
  // multiple seconds before the updater takes the process, and the updater keeps
  // emitting during it — a download that lands in there would otherwise
  // repopulate the snapshot and offer a view created mid-shutdown a "Restart to
  // update" for a payload that is already being installed.
  getLatestUpdate(): LatestUpdateState | null {
    if (this.installInFlight) return null;
    return this.latestUpdate ? { ...this.latestUpdate } : null;
  }

  onMenuStateChange(cb: (state: UpdateMenuState) => void): () => void {
    this.menuStateListeners.add(cb);
    return () => {
      this.menuStateListeners.delete(cb);
    };
  }

  // The install handoff. Runs ONLY once the graceful-shutdown chain has settled
  // (see `startQuitAndInstall`), so everything the chain owns — agent session
  // journaling, the DB checkpoint, audit flushes, subprocess teardown — is
  // already durable before the updater takes the process.
  //
  // Deliberately synchronous. The old `setImmediate` wrapper (which existed to
  // clear the menu-close frame) would now reopen the very gap this fix closes:
  // the shutdown coordinator is in its `handoff` phase the moment this is called,
  // so a `before-quit` arriving in a deferred tick would be let through and quit
  // the app WITHOUT installing. The multi-tick cleanup chain already provides far
  // more deferral than a `setImmediate` ever did, and `BaseUpdater.quitAndInstall()`
  // keeps its own internal `setImmediate` before `app.quit()` on Windows/Linux.
  //
  // `quitAndInstall()` is wrapped so a throw still arms the watchdog — force-exit
  // remains the right move, and it's the only thing standing between a failed
  // install and a torn-down zombie process. The `app.exit(0)` inside the watchdog
  // is wrapped so a shutdown-time throw doesn't become an unhandled rejection.
  //
  // From an AppImage, the new image is started by the relaunch waiter once this
  // process has exited, not by the updater from inside it.
  private executeQuitAndInstall(): void {
    let packageInstall: LinuxPackageInstallOutcome | null = null;
    try {
      packageInstall = runLinuxPackageInstall(autoUpdater, () =>
        routeAppImageRelaunchThroughWaiter(autoUpdater, () => autoUpdater.quitAndInstall())
      );
    } catch (err) {
      console.error("[MAIN] autoUpdater.quitAndInstall() threw:", err);
      this.recordInstallStage("handoff-threw");
      if (isLinuxPackageUpdater(autoUpdater)) packageInstall = "failed";
    }
    // A Linux package that didn't go in (most often a cancelled password
    // prompt) leaves this process torn down. Start this version again rather
    // than leave the user with no Daintree; the next boot says what happened.
    // Without the launch targets, so it restores every window, not the one
    // project this session was opened on.
    if (packageInstall === "failed") {
      try {
        armRelaunch({ args: stripLaunchTargets(process.argv.slice(1)) });
        app.exit(0);
      } catch (err) {
        console.error("[MAIN] Relaunch after a failed package install failed:", err);
      }
      return;
    }
    this.watchdogTimeout = setTimeout(() => {
      this.watchdogTimeout = null;
      // Reaching the watchdog IS the failure signal, and on macOS it is the only
      // one left: the shutdown chain disposes this service before the handoff
      // runs, detaching the `error` listener that would otherwise have caught
      // Squirrel's rejection. A successful install never gets here — the process
      // is already gone (issue #11481).
      this.recordInstallStage("handoff-timeout");
      try {
        app.exit(0);
      } catch (err) {
        console.error("[MAIN] Quit-and-install watchdog app.exit(0) failed:", err);
      }
    }, QUIT_AND_INSTALL_WATCHDOG_MS);
  }

  // Shared entry point for `quitAndInstallIfReady()` (native menu) and the
  // UPDATE_QUIT_AND_INSTALL IPC handler (renderer toast).
  //
  // Before #11104 both call sites hand-copied three clean-exit markers and then
  // installed immediately, because on macOS `quitAndInstall()` reaches native
  // Squirrel.Mac — which closes every window before Electron emits `before-quit`,
  // so the graceful-shutdown chain never ran. Everything else it does (session
  // journaling, DB checkpoint, audit flushes) was simply lost on an update.
  //
  // Now the install waits for that chain. The markers are gone from here: the
  // chain writes them itself, and only once it has actually settled clean.
  private startQuitAndInstall(): boolean {
    if (this.installInFlight) return false;
    // Installing now answers the wait, and a quit that declines it below owns
    // the process, so the wait ends either way.
    this.disarmInstallWait();

    const previousAutoInstall = autoUpdater.autoInstallOnAppQuit;
    this.installInFlight = true;
    // Disarm the auto-install-on-quit path for the WHOLE cleanup window, not just
    // the instant before installing. Cleanup is now multi-second, and a Cmd+Q
    // landing inside it would otherwise be a second, concurrent install trigger
    // racing the installer subprocess.
    autoUpdater.autoInstallOnAppQuit = false;

    const status = requestGracefulShutdownForUpdate(() => this.executeQuitAndInstall());
    if (status !== "started") {
      // Either a quit already owns the shutdown (its terminal action will end the
      // process — attaching ours too would race `app.exit()` against the installer)
      // or the coordinator has no chain registered. Roll back so the staged update
      // stays installable rather than being silently consumed.
      console.warn(`[MAIN] Quit-and-install declined by the shutdown coordinator: ${status}`);
      this.installInFlight = false;
      autoUpdater.autoInstallOnAppQuit = previousAutoInstall;
      return false;
    }

    // The install is now going to be tried, so the next boot is entitled to
    // conclude something went wrong if the version hasn't moved. Recorded only
    // after the coordinator accepts — a declined request attempts nothing.
    this.recordInstallStage("attempted");

    // Consume the staged update only once the coordinator has accepted, so a
    // declined request leaves the menu item and toast still actionable. Flipping
    // both guards here also means a rapid double-click reads idle and bails.
    this.updateDownloaded = false;
    // Drop it from the pull cache on the same terms: the update is being
    // installed, so a view created during the (multi-second) shutdown chain must
    // not be handed a "Restart to update" for it.
    this.latestUpdate = null;
    this.setMenuState("idle");
    return true;
  }

  private checkPendingUpdateInstallVersion(): void {
    // Read+delete synchronously before any await so a crash between the two
    // doesn't re-fire on every subsequent boot. Mirrors the crash-counter
    // clear-on-read pattern in CrashRecoveryService.
    // A delete rewrites and fsyncs the whole config file even for an absent key,
    // so each one runs only when its key is actually stored.
    const raw = store.get("pendingUpdateVersion");
    const rawStage = store.get("pendingUpdateInstallStage");
    if (raw !== undefined) {
      try {
        store.delete("pendingUpdateVersion");
      } catch (err) {
        console.error("[MAIN] Failed to clear pendingUpdateVersion:", err);
      }
    }
    // Separate try: a throw on the delete above must not strand the attempt
    // marker, or the next boot would pair it with a fresh version marker.
    if (rawStage !== undefined) this.forgetInstallStage();

    if (typeof raw !== "string") return;
    const expected = raw.trim();
    if (expected.length === 0 || !semver.valid(expected)) return;
    const actual = app.getVersion();
    if (expected === actual) return;

    const stage =
      typeof rawStage === "string" &&
      PENDING_UPDATE_INSTALL_STAGES.includes(rawStage as PendingUpdateInstallStage)
        ? (rawStage as PendingUpdateInstallStage)
        : null;

    try {
      trackEvent("auto_update_install_version_mismatch", {
        expectedVersion: expected,
        actualVersion: actual,
        platform: process.platform,
        installStage: stage ?? "none",
      });
    } catch (err) {
      console.error("[MAIN] Failed to track auto_update_install_version_mismatch:", err);
    }

    // Telemetry fires on any mismatch; the user is only prompted when an install
    // was actually attempted. A mismatch on its own is ambiguous — an app killed
    // before `autoInstallOnAppQuit` could run leaves the version marker behind
    // without anything having gone wrong, and the staged installer is still
    // perfectly good.
    if (!stage) return;
    // Running something at or past the target means the update landed by some
    // route (a manual reinstall, a newer release), so there is nothing to
    // recover from. Only telemetry cares about the exact-version mismatch. An
    // unparsable running version can't prove the update landed, so it falls
    // through to the prompt rather than throwing out of `initialize()`.
    if (semver.valid(actual) && semver.gte(actual, expected)) return;
    // The Store owns installs on that channel, so a daintree.org download is the
    // wrong recovery. Markers are still consumed above, unconditionally.
    if (isWindowsStoreBuild()) return;

    // Deliberately does not name a cause. The updater surfaces no way to tell a
    // Squirrel requirement mismatch from a permissions failure or a package
    // manager refusing the install, and every platform reaches this line. A
    // Linux package install states what it always needs instead: the
    // administrator password its pkexec/sudo prompt asks for, which a cancel,
    // a missing polkit agent or a sudo with no terminal all fail on.
    const message = linuxPackageInstallNeedsPassword()
      ? `${PRODUCT_NAME} ${expected} was downloaded but not installed, so you're still on ${actual}. Package updates need your administrator password; if the prompt was cancelled or didn't open, install the update from the download page.`
      : `${PRODUCT_NAME} ${expected} was downloaded but couldn't be installed, so you're still on ${actual}. Reinstalling from a fresh download will get you onto the latest version.`;
    broadcastToRenderer(CHANNELS.NOTIFICATION_SHOW_TOAST, {
      type: "error",
      title: "Update didn't install",
      message,
      action: {
        label: "Download manually",
        ipcChannel: CHANNELS.SYSTEM_OPEN_EXTERNAL,
        data: MANUAL_DOWNLOAD_URL,
      },
    });
  }

  /**
   * The user-facing "Restart to update" asks first when agents are working or
   * other machines are attached to this host, the same question Quit asks. The
   * dialog must come before the install — on macOS Squirrel closes every window
   * ahead of `before-quit`. Cancelling leaves the update staged.
   */
  private restartImpact(): QuitImpact | null {
    const impact = {
      ...getActiveAgents(getAgentAvailabilityStore()),
      attachedShells: getAttachedShells(),
    };
    return impact.activeAgents > 0 || impact.attachedShells.length > 0 ? impact : null;
  }

  /**
   * What a click has to ask about. While a wait is set it always asks, even
   * once nothing is working: the click may be meant to stop the wait, and a
   * restart nobody chose must not be its answer.
   */
  private clickImpact(): QuitImpact | null {
    const impact = this.restartImpact();
    if (impact || !this.installWait) return impact;
    return { activeAgents: 0, awaitingApproval: 0, attachedShells: [] };
  }

  /** Null when the question couldn't be shown, which decides nothing. */
  private async confirmRestartImpact(impact: QuitImpact): Promise<UpdateDecision | null> {
    setExitConfirmationPending(true);
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null;
    // With no window (agents kept running after their windows closed), macOS
    // shows the alert with runModal, which holds Main's event loop until it is
    // answered; the watchdog would read that as a hang and kill every agent.
    const stalledWatchdog =
      win === null && process.platform === "darwin" ? getMainProcessWatchdogClientRef() : null;
    stalledWatchdog?.pause();
    try {
      return await showUpdateWarning(impact, dialog.showMessageBox, win, {
        offerWait: installsOnQuit(),
        waiting: this.installWait !== null,
      });
    } catch (error) {
      console.error("[MAIN] Error showing update warning:", error);
      return null;
    } finally {
      stalledWatchdog?.resume();
      setExitConfirmationPending(false);
    }
  }

  /** Asks about what a restart would end, and acts on the answer for the download it was asked about. */
  private async confirmRestart(impact: QuitImpact): Promise<boolean> {
    const downloadId = this.downloadId;
    const decision = await this.confirmRestartImpact(impact);
    if (decision === null || getActiveShutdown()) return false;
    if (!this.updateDownloaded || this.downloadId !== downloadId) return false;
    if (decision === "wait") {
      this.armInstallWait();
      return false;
    }
    if (decision === "cancel") {
      this.disarmInstallWait();
      return false;
    }
    return this.startQuitAndInstall();
  }

  async confirmAndQuitAndInstall(): Promise<boolean> {
    if (isWindowsStoreBuild()) return false;
    if (this.menuState !== "ready" || !this.updateDownloaded) return false;
    // Checked before the impact, so a second click can't slip past an open
    // dialog because the agents stopped or the Shells left meanwhile.
    if (this.installInFlight || isExitConfirmationPending()) return false;
    // A quit that already owns the process is ending it; nothing is left to ask.
    if (getActiveShutdown()) return false;
    const impact = this.clickImpact();
    if (impact) return this.confirmRestart(impact);
    return this.quitAndInstallIfReady();
  }

  quitAndInstallIfReady(): boolean {
    if (isWindowsStoreBuild()) return false;
    if (this.menuState !== "ready" || !this.updateDownloaded) return false;
    return this.startQuitAndInstall();
  }

  // electron-updater 6.3.x doesn't surface a categorized error type, so classify
  // by Node `err.code` (network/DNS), `err.statusCode` (HTTP), and `err.message`
  // (Electron net errors, which carry a `net::ERR_*` token in the message and
  // no `code`). Walk the `cause` chain so signals nested by builder-util-runtime
  // or future Node error-chaining aren't hidden from the classifier. Cert errors
  // at any depth return false immediately (permanent wins); transient signals
  // are deferred until the full chain is walked so a deeper cert error can
  // override. Anything we can't positively prove is transient is treated as
  // permanent — fail closed so we don't loop on a misconfigured feed.
  private isTransientUpdateError(err: unknown): boolean {
    let current: unknown = err;
    let foundTransient = false;
    for (let depth = 0; depth < 5 && current && typeof current === "object"; depth++) {
      const code = (current as { code?: unknown }).code;
      if (typeof code === "string") {
        if (PERMANENT_CERT_ERROR_CODES.has(code)) return false;
        if (TRANSIENT_ERROR_CODES.has(code)) foundTransient = true;
      }
      const statusCode = (current as { statusCode?: unknown }).statusCode;
      if (typeof statusCode === "number") {
        if (statusCode === 404 || statusCode === 401 || statusCode === 403) return false;
        if (statusCode >= 500 && statusCode < 600) foundTransient = true;
        if (statusCode === 408 || statusCode === 429) foundTransient = true;
      }
      const message = (current as { message?: unknown }).message;
      if (typeof message === "string") {
        // Walk every `net::ERR_*` token in the message — a permanent token
        // anywhere in the string must short-circuit even if a transient token
        // appears first (preserves permanent-wins inside a single message).
        for (const match of message.matchAll(ELECTRON_NET_TOKEN_RE)) {
          const token = match[1];
          if (PERMANENT_NET_ERROR_TOKENS.has(token)) return false;
          if (TRANSIENT_NET_ERROR_TOKENS.has(token)) foundTransient = true;
        }
      }
      current = (current as { cause?: unknown }).cause;
    }
    return foundTransient;
  }

  private scheduleRetry(): void {
    if (this.retryCount >= MAX_RETRIES) return;
    const base = RETRY_BASE_DELAYS_MS[this.retryCount];
    // ±20% full jitter centered on the base — multiplier in [0.8, 1.2).
    const jitterFactor = 0.8 + 0.4 * Math.random();
    const delay = Math.floor(base * jitterFactor);
    this.retryCount += 1;
    this.clearRetryTimeout();
    this.retryTimeout = setTimeout(() => {
      this.retryTimeout = null;
      this.runUpdateCheck("Retry");
    }, delay);
  }

  private async clearStagedInstaller(): Promise<void> {
    // `downloadedUpdateHelper` is `protected` on AppUpdater (not part of the
    // public TS surface), so we reach through with a structural cast. It's
    // initialized lazily on first download, so the null guard is mandatory.
    // `clear()` internally swallows fs errors, but wrap defensively in case the
    // internals change in a future patch.
    const helper = (
      autoUpdater as unknown as {
        downloadedUpdateHelper?: { clear?: () => Promise<void> } | null;
      }
    ).downloadedUpdateHelper;
    if (!helper || typeof helper.clear !== "function") return;
    try {
      await helper.clear();
    } catch (err) {
      console.warn("[MAIN] Failed to clear staged installer cache:", err);
    }
  }

  // Returns null when the event should be broadcast, otherwise WHY it was
  // withheld. The reason matters: `availableHandler` keeps a deduped version
  // pullable via UPDATE_GET_LATEST but drops a dismissed one, so a window the
  // user opens later is told about an update it never saw yet is not re-nagged
  // about one they already waved off.
  //
  // Dismissal is evaluated BEFORE session dedup. Checking dedup first (as this
  // did when it returned a bare boolean) misclassifies the common
  // broadcast → user dismisses → next poll refires sequence as "dedup", which
  // would repopulate the cache with a version the user just dismissed. Both
  // reasons suppress the broadcast either way, so the reorder changes only the
  // cache decision, never what the user is shown live.
  private getUpdateAvailableSuppressionReason(
    version: string
  ): UpdateAvailableSuppressionReason | null {
    // Manual checks always bypass suppression so users see a result.
    if (this.isManualCheck) return null;

    if (this.isDismissedWithinCooldown(version)) return "dismiss-cooldown";

    // In-session dedup: electron-updater refires `update-available` on every
    // poll for the same pending version. Swallow repeats within this session.
    if (this.lastBroadcastVersion === version) return "session-dedup";

    return null;
  }

  // Pruning is best-effort and must never throw. This runs inside
  // `update-available`, an EventEmitter listener: a throw there is turned into an
  // updater `error` event, which this service classifies as permanent and
  // therefore does NOT retry — an unwritable store would abort the update check
  // outright. Fail open instead; a record we couldn't delete is re-evaluated on
  // the next poll anyway.
  private forgetDismissRecord(): void {
    try {
      store.delete("dismissedUpdateVersion");
      store.delete("dismissedUpdateAt");
    } catch (err) {
      console.error("[MAIN] Failed to clear the dismissed-update record:", err);
    }
  }

  // True only while the user's dismissal of THIS version is still in force.
  // Prunes corrupt and expired records as it goes, so a bad write can't
  // permanently mute updates.
  private isDismissedWithinCooldown(version: string): boolean {
    const dismissedVersion = store.get("dismissedUpdateVersion");
    const dismissedAt = store.get("dismissedUpdateAt");
    if (
      typeof dismissedVersion !== "string" ||
      typeof dismissedAt !== "number" ||
      !Number.isFinite(dismissedAt)
    ) {
      // Corrupt record (e.g., NaN/Infinity from a future writer or hand-edited
      // config) — clear it and fall through so the user still sees updates.
      if (typeof dismissedVersion === "string" || typeof dismissedAt === "number") {
        this.forgetDismissRecord();
      }
      return false;
    }

    // Newer version bypasses the cooldown. If either side fails to coerce,
    // fall back to not-newer (fail closed — keep suppressing) to match the
    // AgentVersionService pattern.
    const incoming = semver.coerce(version);
    const dismissed = semver.coerce(dismissedVersion);
    if (incoming && dismissed) {
      try {
        if (semver.gt(incoming, dismissed)) return false;
      } catch {
        // fall through
      }
    }

    const elapsed = Date.now() - dismissedAt;
    if (elapsed < 0 || elapsed >= DISMISS_COOLDOWN_MS) {
      // Cooldown expired (or clock skew) — clear stale record and broadcast.
      this.forgetDismissRecord();
      return false;
    }

    // Same version is still within the 24h cooldown.
    return dismissedVersion === version;
  }

  // Records the Available stage for a late-mounting renderer to pull.
  //
  // Never downgrades a completed download: electron-updater refires
  // `update-available` on every poll for the version it has ALREADY staged, so
  // a plain assignment here would silently roll the cached stage back from
  // "ready to install" to "downloading…" on the next 4-hour tick, and any window
  // opened afterwards would render the wrong (and un-actionable) toast.
  private cacheAvailableUpdate(version: string): void {
    if (this.latestUpdate?.downloaded && this.latestUpdate.version === version) return;
    this.latestUpdate = { version, downloaded: false };
  }

  private configureFeedForChannel(channel: "stable" | "nightly"): void {
    // URL separation (not channel-name separation) routes stable vs. nightly.
    // Both feeds serve `latest*.yml` under their respective URL prefixes —
    // electron-builder 26.x restricts the publish `channel` field to a fixed
    // enum, so we can't emit a `nightly.yml`. Omitting channel here makes
    // electron-updater fall back to `latest*.yml` at whichever URL is active.
    autoUpdater.setFeedURL({
      provider: "generic",
      url: channel === "nightly" ? NIGHTLY_FEED_URL : STABLE_FEED_URL,
    });
    // Only nightly permits downgrades: a user who opts into the nightly channel
    // from e.g. 0.6.0 stable needs to be able to receive 0.6.0-nightly.X, which
    // is semver-lower than the stable they're on. Stable feeds must never
    // downgrade — a regressed or overwritten latest.yml would otherwise walk
    // every installed user backwards on the next check.
    autoUpdater.allowDowngrade = channel === "nightly";
  }

  // `checkForUpdates()`, NOT `checkForUpdatesAndNotify()`. The latter is just
  // this call plus an un-awaited `.then()` on the download promise that fires
  // electron-updater's OWN native OS notification on `update-downloaded` — which
  // lands on top of the in-app "Update ready" toast this app already renders
  // from the same event (`useUpdateListener`), so the user is told twice. There
  // is no option to suppress just the native half (`formatDownloadNotification`
  // only rewrites its text), so the automatic contexts use the plain call, which
  // is what the manual path (`checkForUpdatesManually`) has always done.
  //
  // Nothing else differs — autoDownload gating, error emission, and the returned
  // UpdateCheckResult are identical, and the wrapper below already treats the
  // return value opaquely.
  //
  // Worth knowing when verifying: the duplicate is invisible on an unsigned dev
  // build, where Electron 42 silently fails the native notification. It only
  // surfaces on signed/notarized release builds.
  private runUpdateCheck(context: "Initial" | "Periodic" | "Retry" | "Resume"): void {
    try {
      const result = autoUpdater.checkForUpdates();
      Promise.resolve(result).catch((err) => {
        console.error(`[MAIN] ${context} update check failed:`, err);
      });
    } catch (err) {
      console.error(`[MAIN] ${context} update check failed:`, err);
    }
  }

  checkForUpdatesManually(): void {
    if (isWindowsStoreBuild()) {
      console.log("[MAIN] Auto-updater disabled for Windows Store builds");
      return;
    }
    if (!this.initialized) {
      console.log("[MAIN] Auto-updater not active, skipping manual check");
      return;
    }
    this.isManualCheck = true;
    // Doherty gate: only flip the menu to "Checking…" when the round-trip
    // exceeds 400ms. Re-arming on a second click cancels the pending flip
    // and restarts the window — the menu only transitions after the latest
    // call passes the threshold.
    this.clearCheckingMenuTimeout();
    if (this.menuState !== "ready") {
      this.checkingMenuTimeout = setTimeout(() => {
        this.checkingMenuTimeout = null;
        if (this.isManualCheck && this.menuState !== "ready") {
          this.setMenuState("checking");
        }
      }, CHECKING_MENU_DELAY_MS);
    }
    try {
      const result = autoUpdater.checkForUpdates();
      Promise.resolve(result).catch((err) => {
        console.error("[MAIN] Manual update check failed:", err);
        this.isManualCheck = false;
        this.clearCheckingMenuTimeout();
        // The check rejected without an `error` event — restore Idle so the
        // menu doesn't get stuck on "Checking…". Ready persists.
        if (this.menuState !== "ready") this.setMenuState("idle");
      });
    } catch (err) {
      console.error("[MAIN] Manual update check failed:", err);
      this.isManualCheck = false;
      this.clearCheckingMenuTimeout();
      if (this.menuState !== "ready") this.setMenuState("idle");
    }
  }

  /**
   * Follow `channel` from now on, as the Settings switch does: a staged update
   * from the channel being left is dropped. Host setup uses it too, to give a
   * host it just installed the channel of the Shell that installed it.
   */
  async setChannel(channel: unknown): Promise<"stable" | "nightly"> {
    const validated: "stable" | "nightly" = channel === "nightly" ? "nightly" : "stable";
    // Mirror the `?? "stable"` fallback that initialize() applies. Without
    // it, a fresh install (no stored key) reads previousChannel as
    // undefined and the same-channel guard never fires — saving "stable"
    // would discard a validly-staged installer.
    const previousChannel = store.get("updateChannel") ?? "stable";
    store.set("updateChannel", validated);

    // Same-channel re-save (e.g. user opens settings and clicks Save
    // without changing the channel) must not blow away a validly-staged
    // installer for the active channel.
    if (validated === previousChannel) return validated;

    // Reset all install guards synchronously BEFORE the async clear so
    // quitAndInstallIfReady() and the IPC handler can't race through
    // during the await window and install the old channel's payload.
    autoUpdater.autoInstallOnAppQuit = false;
    this.updateDownloaded = false;
    this.disarmInstallWait();
    // macOS's own updater keeps whatever it was handed and installs it on
    // quit; nothing here takes that back, so a Shell restarting this host must
    // still be told. Elsewhere the cleared download installs nothing.
    if (process.platform !== "darwin") setStagedUpdate(null);
    this.lastBroadcastVersion = null;
    // The staged payload belongs to the channel being left; a renderer that
    // mounts before the new channel's first check must not be handed it.
    this.latestUpdate = null;
    this.resetRetryState();
    this.clearCheckingMenuTimeout();
    this.setMenuState("idle");
    // Drop the pending-install marker for the prior channel so the next
    // boot doesn't fire a false-positive mismatch (issue #9261). The new
    // channel's download will re-arm it via update-downloaded.
    try {
      store.delete("pendingUpdateVersion");
    } catch (err) {
      console.error("[MAIN] Failed to clear pendingUpdateVersion on channel switch:", err);
    }
    // Separate try so a throw above still drops the attempt marker — the
    // two keys are only meaningful as a pair.
    this.forgetInstallStage();
    // Transition to Idle done; now discard the staged installer on disk
    // and reconfigure the feed. Re-arm happens in the update-downloaded
    // handler when the new channel's download completes.
    this.channelGeneration += 1;
    await this.clearStagedInstaller();

    if (this.initialized) {
      this.configureFeedForChannel(validated);
    }
    return validated;
  }

  initialize(): void {
    if (this.initialized) {
      console.log("[MAIN] Auto-updater already initialized, skipping");
      return;
    }

    // Register channel-preference handlers unconditionally — they only
    // read/write electron-store and don't depend on electron-updater.
    if (!this.channelHandlersRegistered) {
      ipcMain.handle(CHANNELS.UPDATE_GET_CHANNEL, () => {
        return store.get("updateChannel") ?? "stable";
      });

      ipcMain.handle(CHANNELS.UPDATE_SET_CHANNEL, (_event, channel: unknown) =>
        this.setChannel(channel)
      );

      ipcMain.handle(CHANNELS.UPDATE_GET_LAST_CHECK, () => {
        return store.get("lastUpdateCheck") ?? null;
      });

      // Persist dismiss of the "Update Available" toast — the renderer sends
      // this when the user closes the toast so the same version is suppressed
      // across app restarts for the 24h cooldown window. Validate the sender
      // origin synchronously (matches recovery.ts and plugin.ts pattern), cap
      // length, allowlist characters, and require strict semver — defense in
      // depth on top of contextIsolation + asar integrity.
      ipcMain.handle(CHANNELS.UPDATE_DISMISS_TOAST, (event, version: unknown) => {
        const senderUrl = event.senderFrame?.url;
        if (!senderUrl || !isTrustedRendererUrl(senderUrl)) return;
        if (typeof version !== "string") return;
        const trimmed = version.trim();
        if (trimmed.length === 0 || trimmed.length > DISMISS_VERSION_MAX_LEN) return;
        if (!DISMISS_VERSION_ALLOWLIST.test(trimmed)) return;
        if (!semver.valid(trimmed)) return;
        store.set("dismissedUpdateVersion", trimmed);
        store.set("dismissedUpdateAt", Date.now());
        // Withdraw the version from the pull cache the moment it's dismissed,
        // not just on the next `update-available`. Otherwise a window opened
        // between the dismissal and the next 4-hour poll would still hydrate the
        // toast the user just closed. A downloaded update survives: it stays
        // separately actionable (see the dismiss-cooldown branch in
        // `availableHandler`).
        if (this.latestUpdate?.version === trimmed && !this.latestUpdate.downloaded) {
          this.latestUpdate = null;
        }
      });

      // NB: UPDATE_GET_LATEST is deliberately NOT registered here. Every handler
      // in this method runs from a deferred init task, and that queue drains on
      // the renderer's own first-interactive signal — so `useUpdateListener` has
      // already mounted and pulled by the time we get here. It is registered
      // eagerly in `globalServicesInit`, which reads `getLatestUpdate()` through
      // the service ref.

      this.channelHandlersRegistered = true;
    }

    if (!app.isPackaged) {
      console.log("[MAIN] Auto-updater disabled in non-packaged mode");
      return;
    }

    // Boot-time install verification (issue #9261). Runs on every packaged
    // platform — the Windows-Store / Linux guards below cause early returns
    // before electron-updater is wired up, but a prior install could still
    // have left `pendingUpdateVersion` on disk (e.g. user switched packaging
    // mode between launches). Run before those guards so the marker is always
    // consumed exactly once. Cross-platform because NSIS empty-directory
    // races (electron-builder #9181) produce the same observable symptom.
    this.checkPendingUpdateInstallVersion();

    if (isWindowsStoreBuild()) {
      console.log("[MAIN] Auto-updater disabled for Windows Store builds");
      return;
    }

    if (process.platform === "linux" && process.env.FLATPAK_ID) {
      console.log("[MAIN] Auto-updater disabled: Linux Flatpak sandbox detected");
      return;
    }

    if (process.platform === "linux" && process.env.SNAP) {
      console.log("[MAIN] Auto-updater disabled: Linux Snap sandbox detected");
      return;
    }

    if (process.platform === "linux" && !process.env.APPIMAGE) {
      let hasPackageType = false;
      try {
        const packageTypePath = path.join(process.resourcesPath, "package-type");
        hasPackageType =
          existsSync(packageTypePath) && readFileSync(packageTypePath, "utf-8").trim().length > 0;
      } catch {
        // Filesystem error reading package-type marker
      }
      if (!hasPackageType) {
        console.log(
          "[MAIN] Auto-updater disabled: Linux build without APPIMAGE or package-type marker"
        );
        return;
      }
    }

    // Local packages (electron-builder `--dir` target, e.g. `npm run
    // install:local`) ship without app-update.yml — electron-updater's config
    // file, generated only for distributable targets. Wiring the updater
    // anyway makes the first check reject with ENOENT, and electron-updater's
    // shared config promise leaks that rejection past runUpdateCheck's .catch
    // as an [UNHANDLED_REJECTION]. The updater is correctly inert in these
    // builds, so bail before wiring.
    if (!existsSync(path.join(process.resourcesPath, "app-update.yml"))) {
      console.log("[MAIN] Auto-updater disabled: app-update.yml not found (local package)");
      return;
    }

    try {
      autoUpdater.autoDownload = true;
      autoUpdater.autoInstallOnAppQuit = installsOnQuit();
      autoUpdater.disableWebInstaller = true;

      const initialChannel = store.get("updateChannel") ?? "stable";
      this.configureFeedForChannel(initialChannel);

      this.checkingHandler = () => {
        console.log("[MAIN] Checking for update...");
        this.checkGeneration = this.channelGeneration;
      };
      autoUpdater.on("checking-for-update", this.checkingHandler);

      this.availableHandler = (info: UpdateInfo) => {
        console.log("[MAIN] Update available:", info.version);
        // The generation the check began under: a check of the old feed that
        // answers after a channel switch must not stage its download as current.
        this.downloadGeneration = this.checkGeneration;
        // Read the reason before `isManualCheck` is cleared — it feeds the check.
        const suppressionReason = this.getUpdateAvailableSuppressionReason(info.version);
        this.isManualCheck = false;
        this.recordSuccessfulUpdateCheck();
        // A successful check ends the retry cycle regardless of whether we
        // broadcast — the network round-tripped, so the transient condition
        // has cleared.
        this.resetRetryState();
        // Update available, but the install isn't ready until download
        // completes — let the downloaded handler flip to "ready".
        this.clearCheckingMenuTimeout();
        if (this.menuState !== "ready") this.setMenuState("idle");

        if (suppressionReason === "dismiss-cooldown") {
          // The user waved this version off. Drop it from the pull cache so a
          // window opened during the cooldown isn't handed it — but only at the
          // Available stage. A finished download is a separate, still-actionable
          // signal that outranks an Available-stage dismissal (the renderer
          // deliberately raises a fresh "Update ready" toast for it either way).
          if (this.latestUpdate?.version === info.version && !this.latestUpdate.downloaded) {
            this.latestUpdate = null;
          }
          return;
        }

        // Cached for BOTH remaining paths, including "session-dedup": a repeat
        // event carries no news for renderers that are already listening, but a
        // window opened after the first broadcast never saw it at all, and this
        // cache is the only way it can find out.
        this.cacheAvailableUpdate(info.version);
        if (suppressionReason === "session-dedup") return;

        this.lastBroadcastVersion = info.version;
        broadcastToRenderer(CHANNELS.UPDATE_AVAILABLE, { version: info.version });
      };
      autoUpdater.on("update-available", this.availableHandler);

      this.notAvailableHandler = (_info: UpdateInfo) => {
        console.log("[MAIN] Update not available");
        this.recordSuccessfulUpdateCheck();
        this.resetRetryState();
        this.clearCheckingMenuTimeout();
        if (this.menuState !== "ready") this.setMenuState("idle");
        // The feed no longer offers the version we were mid-download on (a
        // withdrawn or replaced release). Drop it, or every window opened from
        // here on would be told it's "downloading" an update that is never
        // coming. A finished download survives: that installer is on disk and
        // still installable regardless of what the feed now says.
        if (this.latestUpdate && !this.latestUpdate.downloaded) {
          this.latestUpdate = null;
        }
        if (this.isManualCheck) {
          this.isManualCheck = false;
          broadcastToRenderer(CHANNELS.NOTIFICATION_SHOW_TOAST, {
            type: "info",
            title: "No updates available",
            message: `${PRODUCT_NAME} ${app.getVersion()} is the latest version.`,
          });
        }
      };
      autoUpdater.on("update-not-available", this.notAvailableHandler);

      this.errorHandler = (err: Error) => {
        console.error("[MAIN] Auto-updater error:", err);
        // Once the install is underway the service is being torn down around us:
        // scheduling a retry would arm a timer against a disposed service, and a
        // toast would target a renderer that is going away. Record why, so the
        // next boot can offer recovery, then stop.
        //
        // This branch is the narrow one: it only catches an error that lands
        // between the coordinator accepting and the shutdown chain disposing
        // this service. Squirrel's own rejection arrives after that, with no
        // listener left — the watchdog records that case (issue #11481).
        if (this.installInFlight) {
          this.recordInstallStage("updater-error");
          return;
        }
        const wasManual = this.isManualCheck;
        this.isManualCheck = false;
        this.clearCheckingMenuTimeout();
        if (this.menuState !== "ready") this.setMenuState("idle");
        if (wasManual) {
          // Manual checks surface to the user immediately and offer a Retry
          // action — don't shadow that with background backoff, the user is
          // already deciding when to retry.
          this.resetRetryState();
          broadcastToRenderer(CHANNELS.NOTIFICATION_SHOW_TOAST, {
            type: "error",
            title: "Update failed",
            // The raw error can run to a URL, headers or a stack: the row keeps it.
            message: `You're still on ${PRODUCT_NAME} ${app.getVersion()}. Retry, or read the error in the Notification Center.`,
            inboxMessage: err.message || "The updater didn't say why.",
            // Its own bucket, so unrelated errors can't turn this failure into a
            // count-only overflow row; a repeat failure replaces the last one.
            rateLimitKey: "update-check-failed",
            replaceKey: "update-check-failed",
            action: {
              label: "Retry",
              ipcChannel: CHANNELS.UPDATE_CHECK_FOR_UPDATES,
            },
          });
          return;
        }
        if (!this.isTransientUpdateError(err)) {
          // Permanent: 404 (missing latest.yml), cert errors, or any error we
          // can't classify. Don't retry — wait for the next 4-hour tick or a
          // manual re-check.
          this.resetRetryState();
          return;
        }
        if (this.retryCount >= MAX_RETRIES) {
          this.resetRetryState();
          return;
        }
        this.scheduleRetry();
      };
      autoUpdater.on("error", this.errorHandler);

      this.progressHandler = (progress: ProgressInfo) => {
        console.log(`[MAIN] Download progress: ${Math.round(progress.percent)}%`);
        broadcastToRenderer(CHANNELS.UPDATE_DOWNLOAD_PROGRESS, { percent: progress.percent });
      };
      autoUpdater.on("download-progress", this.progressHandler);

      this.downloadedHandler = (info: UpdateInfo) => {
        console.log("[MAIN] Update downloaded:", info.version);
        this.recordSuccessfulUpdateCheck();
        this.resetRetryState();
        this.clearCheckingMenuTimeout();
        // A download that lands inside the install window belongs to a service
        // that is being torn down around it. Re-arming here would flip
        // `autoInstallOnAppQuit` back on mid-teardown and, worse, wipe the
        // attempt marker the pending handoff just wrote — leaving a failed
        // install with no record of having been tried (issue #11481).
        if (this.installInFlight) return;
        // Stale-download guard: downloadGeneration is the generation its check
        // began under, channelGeneration is incremented on channel switch. If
        // they diverged, this download belongs to the prior channel and must
        // not re-arm install.
        if (this.channelGeneration !== this.downloadGeneration) return;
        // A newer download replaces the one a wait was set for: it asks again.
        // The same one announced again by a later check is still what was answered.
        if (!this.updateDownloaded || this.stagedVersion !== info.version) {
          this.downloadId += 1;
          this.stagedVersion = info.version;
          this.disarmInstallWait();
        }
        this.updateDownloaded = true;
        // After the guard, never before: a stale download from the previous
        // channel is refused install authorization above, so caching it would
        // hand a late-mounting renderer an actionable "Restart to update" for a
        // payload this service will not install.
        this.latestUpdate = { version: info.version, downloaded: true };
        autoUpdater.autoInstallOnAppQuit = installsOnQuit();
        // Persist the staged version so the next boot can detect a silent
        // install failure (issue #9261). Write before broadcasting so a crash
        // between event delivery and the IPC frame still leaves the marker on
        // disk. `semver.valid` defends against a malformed payload from a
        // future electron-updater revision.
        // Persist the canonical semver form (no leading `v`, no `=` prefix) so
        // the boot comparison round-trips cleanly against `app.getVersion()`,
        // which already emits canonical form.
        const canonical =
          typeof info.version === "string" && info.version.trim().length > 0
            ? semver.valid(info.version.trim())
            : null;
        if (canonical) {
          try {
            store.set("pendingUpdateVersion", canonical);
          } catch (err) {
            console.error("[MAIN] Failed to persist pendingUpdateVersion:", err);
          }
        } else {
          // The handler still authorizes this payload and flips the menu to
          // "ready", so leaving the PREVIOUS version marker in place would pair
          // it with an attempt at a different update. Drop it instead. Covers a
          // non-string version from a future electron-updater revision as well
          // as a malformed string.
          try {
            store.delete("pendingUpdateVersion");
          } catch (err) {
            console.error("[MAIN] Failed to clear stale pendingUpdateVersion:", err);
          }
        }
        // Outside the string guard as well as the canonical one: a newly staged
        // payload supersedes whatever the last attempt was, whatever shape its
        // version arrived in. A stage left over from an earlier update would
        // otherwise be read back on the next boot and blamed on this one.
        this.forgetInstallStage();
        // A Mac hands the download to its native updater after this event;
        // quitting installs it only once that says it has it (below).
        if (process.platform === "darwin") this.nativeHandoffsPending += 1;
        setStagedUpdate({
          version: info.version,
          installsOnQuit: installsOnQuit(),
          ready: process.platform !== "darwin",
        });
        this.setMenuState("ready");
        broadcastToRenderer(CHANNELS.UPDATE_DOWNLOADED, { version: info.version });
      };
      autoUpdater.on("update-downloaded", this.downloadedHandler);

      if (process.platform === "darwin") {
        this.nativeDownloadedHandler = () => {
          this.nativeHandoffsPending = Math.max(0, this.nativeHandoffsPending - 1);
          const staged = getStagedUpdate();
          if (staged && !staged.ready && this.nativeHandoffsPending === 0) {
            setStagedUpdate({ ...staged, ready: true });
          }
        };
        nativeAutoUpdater.on("update-downloaded", this.nativeDownloadedHandler);
        // A handoff that failed will never say it landed: it stops counting,
        // and the staged update waits for one that does.
        this.nativeErrorHandler = () => {
          this.nativeHandoffsPending = 0;
        };
        nativeAutoUpdater.on("error", this.nativeErrorHandler);
      }

      // AppImageUpdater installs a versioned image under the new version's
      // name and deletes the old one, then emits this from inside the install —
      // after the shutdown chain has disposed this service, which is why it is
      // attached once and never detached. Whatever names the old path follows.
      if (process.platform === "linux" && !this.appImageRelocationListenerAttached) {
        this.appImageRelocationListenerAttached = true;
        // Also never detached: a download that lands during shutdown replaces the
        // staged installer, and the rename below must carry that version.
        autoUpdater.on("update-downloaded", (info: { version: string }) => {
          this.downloadedVersion = info.version;
        });
        autoUpdater.on("appimage-filename-updated", (next: string) => {
          const previous = process.env.APPIMAGE;
          if (!previous || previous === next) return;
          // The image now at `next` is the downloaded update, not this process.
          notifyAppImageRelocated({ previous, next, version: this.downloadedVersion ?? undefined });
        });
      }

      // Handle quit-and-install request from renderer. Validates the sender origin
      // synchronously (matches the UPDATE_DISMISS_TOAST pattern), then delegates to
      // the same coordinated install path the native menu uses.
      ipcMain.handle(CHANNELS.UPDATE_QUIT_AND_INSTALL, (event) => {
        const senderUrl = event.senderFrame?.url;
        if (!senderUrl || !isTrustedRendererUrl(senderUrl)) return;
        if (!this.updateDownloaded) {
          console.warn("[MAIN] Quit-and-install called before download completed");
          return;
        }
        if (this.installInFlight || isExitConfirmationPending()) return;
        if (getActiveShutdown()) return;
        const impact = this.clickImpact();
        if (!impact) {
          this.startQuitAndInstall();
          return;
        }
        void this.confirmRestart(impact);
      });

      // Handle manual check-for-updates request from renderer
      ipcMain.handle(CHANNELS.UPDATE_CHECK_FOR_UPDATES, () => {
        this.checkForUpdatesManually();
      });

      // Spread the launch-time check across a 60s window so a fleet of
      // simultaneous restarts (e.g. after an OS update) doesn't stampede the
      // CDN. Main-process setTimeout is not subject to renderer background
      // throttling.
      const startupJitterMs = Math.floor(Math.random() * STARTUP_JITTER_MAX_MS);
      this.startupJitterTimeout = setTimeout(() => {
        this.startupJitterTimeout = null;
        this.runUpdateCheck("Initial");
      }, startupJitterMs);

      this.checkInterval = setInterval(() => {
        this.runUpdateCheck("Periodic");
      }, CHECK_INTERVAL_MS);

      try {
        this.removeSuspendListener = getSystemSleepService().onSuspend(() => {
          if (this.checkInterval) {
            clearInterval(this.checkInterval);
            this.checkInterval = null;
          }
          if (this.startupJitterTimeout) {
            clearTimeout(this.startupJitterTimeout);
            this.startupJitterTimeout = null;
          }
          if (this.resumeTimeout) {
            clearTimeout(this.resumeTimeout);
            this.resumeTimeout = null;
          }
          this.clearRetryTimeout();
          this.resetRetryState();
          // Quiet seen before a sleep says nothing about the agents after it.
          if (this.installWait) this.installWait.quietPolls = 0;
        });
        this.removeWakeListener = getSystemSleepService().onWake(() => {
          if (this.resumeTimeout || this.checkInterval) return;
          this.resumeTimeout = setTimeout(() => {
            this.resumeTimeout = null;
            this.runUpdateCheck("Resume");
            if (!this.checkInterval) {
              this.checkInterval = setInterval(() => {
                this.runUpdateCheck("Periodic");
              }, CHECK_INTERVAL_MS);
            }
          }, RESUME_CHECK_DELAY_MS);
        });
      } catch {
        // SystemSleepService may not be initialized yet at early startup.
        // The suspend hook is best-effort — periodic timer covers the gap.
      }

      this.initialized = true;
      console.log("[MAIN] Auto-updater initialized");
    } catch (err) {
      console.error("[MAIN] Auto-updater initialization failed:", err);
      this.dispose();
    }
  }

  dispose(): void {
    // A plain quit with a staged update still installs it — electron-updater
    // runs its own `autoInstallOnAppQuit` path, which never reaches
    // executeQuitAndInstall() and so never arms the watchdog. The shutdown chain
    // disposes this service on the way out, making this the last code of ours
    // that runs before that install is tried, and the only place the attempt can
    // be recorded. Skipped during an in-flight install: startQuitAndInstall()
    // already recorded that one and cleared `updateDownloaded` (issue #11481).
    if (this.updateDownloaded && !this.installInFlight && autoUpdater.autoInstallOnAppQuit) {
      this.recordInstallStage("attempted");
    }

    this.disarmInstallWait();
    if (this.checkInterval) {
      clearInterval(this.checkInterval);
      this.checkInterval = null;
    }
    if (this.startupJitterTimeout) {
      clearTimeout(this.startupJitterTimeout);
      this.startupJitterTimeout = null;
    }
    this.clearRetryTimeout();
    if (this.resumeTimeout) {
      clearTimeout(this.resumeTimeout);
      this.resumeTimeout = null;
    }
    // The graceful-shutdown chain disposes this service as part of its normal
    // teardown — which, on the update path, happens WHILE an install is pending.
    // Never clear the force-exit watchdog in that case: a cleanup chain that hit
    // its hard timeout keeps running in the background and can reach this line
    // AFTER the handoff already armed it, disarming the one thing that guarantees
    // a failed install can't leave a torn-down zombie process (issue #11104).
    if (this.watchdogTimeout && !this.installInFlight) {
      clearTimeout(this.watchdogTimeout);
      this.watchdogTimeout = null;
    }
    this.retryCount = 0;

    if (this.removeSuspendListener) {
      this.removeSuspendListener();
      this.removeSuspendListener = null;
    }
    if (this.removeWakeListener) {
      this.removeWakeListener();
      this.removeWakeListener = null;
    }

    if (this.checkingHandler) {
      autoUpdater.off("checking-for-update", this.checkingHandler);
      this.checkingHandler = null;
    }
    if (this.availableHandler) {
      autoUpdater.off("update-available", this.availableHandler);
      this.availableHandler = null;
    }
    if (this.notAvailableHandler) {
      autoUpdater.off("update-not-available", this.notAvailableHandler);
      this.notAvailableHandler = null;
    }
    // Detach unconditionally, including during an in-flight install. It's safe:
    // AppUpdater's own constructor attaches a permanent "error" listener of its
    // own (it logs), so the emitter is never left listener-less and
    // `emit("error")` cannot throw for want of a handler. Detaching ours is in
    // fact the stronger guarantee — it makes it impossible for a late install
    // error to schedule a retry timer against this now-disposed service.
    if (this.errorHandler) {
      autoUpdater.off("error", this.errorHandler);
      this.errorHandler = null;
    }
    if (this.progressHandler) {
      autoUpdater.off("download-progress", this.progressHandler);
      this.progressHandler = null;
    }
    if (this.downloadedHandler) {
      autoUpdater.off("update-downloaded", this.downloadedHandler);
      this.downloadedHandler = null;
    }
    if (this.nativeDownloadedHandler) {
      nativeAutoUpdater.off("update-downloaded", this.nativeDownloadedHandler);
      this.nativeDownloadedHandler = null;
    }
    if (this.nativeErrorHandler) {
      nativeAutoUpdater.off("error", this.nativeErrorHandler);
      this.nativeErrorHandler = null;
    }
    this.nativeHandoffsPending = 0;
    setStagedUpdate(null);

    try {
      ipcMain.removeHandler(CHANNELS.UPDATE_QUIT_AND_INSTALL);
    } catch {
      // Handler may not have been registered
    }

    try {
      ipcMain.removeHandler(CHANNELS.UPDATE_CHECK_FOR_UPDATES);
    } catch {
      // Handler may not have been registered
    }

    try {
      ipcMain.removeHandler(CHANNELS.UPDATE_GET_CHANNEL);
    } catch {
      // Handler may not have been registered
    }

    try {
      ipcMain.removeHandler(CHANNELS.UPDATE_SET_CHANNEL);
    } catch {
      // Handler may not have been registered
    }

    try {
      ipcMain.removeHandler(CHANNELS.UPDATE_GET_LAST_CHECK);
    } catch {
      // Handler may not have been registered
    }

    try {
      ipcMain.removeHandler(CHANNELS.UPDATE_DISMISS_TOAST);
    } catch {
      // Handler may not have been registered
    }

    this.updateDownloaded = false;
    // The UPDATE_GET_LATEST handler outlives this service (it's registered
    // eagerly and reads through the ref, which shutdown nulls out), so there is
    // no handler to remove — only the state it reports.
    this.latestUpdate = null;
    // Reset last: every guard above reads it to decide what an in-flight install
    // still needs. By this point those decisions are made, and the flag must not
    // survive a full teardown.
    this.installInFlight = false;
    this.isManualCheck = false;
    this.lastBroadcastVersion = null;
    this.channelHandlersRegistered = false;
    this.channelGeneration = 0;
    this.checkGeneration = 0;
    this.downloadGeneration = 0;
    this.initialized = false;
    this.clearCheckingMenuTimeout();
    // Reset menu state to idle BEFORE clearing listeners so any registered
    // menu callback gets the final transition. After listener clearance any
    // future setMenuState is a silent no-op.
    if (this.menuState !== "idle") this.setMenuState("idle");
    this.menuStateListeners.clear();
  }
}

export const autoUpdaterService = new AutoUpdaterService();
