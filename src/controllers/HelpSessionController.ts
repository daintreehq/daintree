// Encapsulates the renderer-side session lifecycle that previously lived
// inline in HelpPanel.tsx: auto-launch, version probe, MCP provisioning,
// resume-or-fresh, idle hibernate with busy-recheck, gracefulKill, revoke,
// and tier-mismatch handling. The panel subscribes via `useSyncExternalStore`
// and delegates store writes back through the existing `helpPanelStore`
// actions — this controller never shadows persisted state.

import { getAgentConfig } from "@/config/agents";
import { actionService } from "@/services/ActionService";
import { useHelpPanelStore, selectSlot, selectOpenSlots } from "@/store/helpPanelStore";
import { DEFAULT_ASSISTANT_SLOT, assistantSlotKey } from "@shared/config/assistantSlots";
import { usePanelStore } from "@/store";
import { logError } from "@/utils/logger";
import { safeFireAndForget } from "@/utils/safeFireAndForget";
import type { ActionContext } from "@shared/types/actions";
import type { HelpAssistantTier } from "@shared/types";
import { coerceAgentState, coerceWaitingReason } from "@shared/types/agent";
import type { HelpAdoptResult } from "@shared/types/ipc/help";
import {
  buildResumeCommand,
  reconcileDecorationFlags,
  reconcileInlineModeFlag,
  resolveKeepDecorations,
} from "@shared/types/agentSettings";
import { getAgentSettingsEntrySnapshot } from "@/store/storeAccessors";
import { loadCustomLaunchFlags } from "@/lib/assistantLaunchFlags";
import type {
  AssistantPresetRefusal,
  ConversationLaunchPreset,
} from "@shared/types/assistantPreset";
import { presetLauncherId } from "@shared/utils/agentPresetLauncher";
import { askLaunchPreset } from "./assistantLaunchPreset";
import { resolveCurrentAgentLaunchBaseCommand } from "@/utils/agentLaunchCommand";
import {
  type HelpSessionRef,
  provisionHelpSession,
  provisionFailureKind,
  buildHelpEnv,
  revokeHelpSession,
} from "./HelpSessionProvisioner";
import { HelpVersionGate, checkAssistantVersion } from "./HelpVersionGate";
import {
  LaunchNotifications,
  notifyLaunchFailed,
  LAUNCH_BLOCKED_LOADING,
  LAUNCH_BLOCKED_NO_WORKSPACE,
} from "./LaunchNotifications";
import { McpActivityTracker } from "./McpActivityTracker";
import { HibernationManager } from "./HibernationManager";
import { isHelpControlHeld, quietDrivenElsewhere } from "./helpDriveLease";
import { load as loadTerminalService } from "@/services/terminal/terminalInstanceServiceAccessor";
import { terminalClient } from "@/clients/terminalClient";

export type HelpSessionPhase =
  | "idle"
  | "version-checking"
  | "provisioning"
  | "launching"
  | "live"
  | "hibernating";

export interface VersionTooOld {
  agentId: string;
  agentName: string;
  installedVersion: string;
  requiredVersion: string;
}

/**
 * Bounds the wait on a resumed spawn. Main unanswered past it counts as not
 * taken, so the launch fails with Retry and gives its claim back rather than
 * going live on a spawn main may still refuse.
 */
const RESUME_SPAWN_WATCH_MS = 60_000;

/** Bounds the deadline's question to the PTY host, which a broken link may never answer. */
const RESUME_SPAWN_PROBE_MS = 5_000;

/**
 * Whether the PTY host runs `panelId`'s process, asked of the host itself.
 * An error or no answer in time counts as not.
 */
async function hostRunsPane(panelId: string): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const info = await Promise.race([
      terminalClient.getInfo(panelId),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), RESUME_SPAWN_PROBE_MS);
      }),
    ]);
    // The CLI runs inside a shell that outlives it: a shell whose agent has
    // exited is not the conversation resumed.
    return info?.hasPty === true && info.agentState !== "exited";
  } catch {
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * The PTY host's first answer to each spawn, heard from before the spawn is
 * queued: the host can answer before `addPanel` returns the pane's id.
 * Main's own answer (`spawnStatus`) only says the spawn was dispatched.
 */
interface HostSpawnAnswers {
  /** Whether the host started `panelId`'s process, once it has said. */
  answerFor(panelId: string): boolean | undefined;
  onAnswer(listener: () => void): void;
  dispose(): void;
}

function listenForHostSpawnAnswers(): HostSpawnAnswers {
  const answers = new Map<string, boolean>();
  let listener: (() => void) | null = null;
  let unsubscribe: (() => void) | null = terminalClient.onSpawnResult((id, result) => {
    answers.set(id, result.success);
    listener?.();
  });
  return {
    answerFor: (panelId) => answers.get(panelId),
    onAnswer: (next) => {
      listener = next;
    },
    dispose: () => {
      unsubscribe?.();
      unsubscribe = null;
      listener = null;
    },
  };
}

/**
 * Whether the spawn queued for `panelId` didn't take, once both main and the
 * PTY host have answered: refused by either, the pane gone before they did,
 * or no answer in time (unless the host, asked directly then, runs it). Main's
 * "host hasn't confirmed it yet" report counts as refused: the pane is handed
 * back with Retry rather than shown blank. `onCancel` hands the caller a way to end the wait
 * early, which also counts as not taken.
 */
function spawnRefused(
  panelId: string,
  host: HostSpawnAnswers,
  onCancel: (cancel: () => void) => void
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const watch: { unsubscribe?: () => void; timer?: ReturnType<typeof setTimeout> } = {};
    const settle = (refused: boolean): void => {
      if (settled) return;
      settled = true;
      watch.unsubscribe?.();
      host.onAnswer(() => {});
      if (watch.timer !== undefined) clearTimeout(watch.timer);
      resolve(refused);
    };
    const check = (state: ReturnType<typeof usePanelStore.getState>): void => {
      const panel = state.panelsById[panelId];
      const status = panel && "spawnStatus" in panel ? panel.spawnStatus : undefined;
      const started = host.answerFor(panelId);
      if (!panel || status === "failed" || started === false) settle(true);
      else if (status !== "spawning" && started === true) settle(false);
    };
    onCancel(() => settle(true));
    check(usePanelStore.getState());
    if (settled) return;
    watch.unsubscribe = usePanelStore.subscribe(check);
    host.onAnswer(() => check(usePanelStore.getState()));
    watch.timer = setTimeout(() => {
      // The host's answer can be lost on its way while main's got through (a
      // remote link drops pushes while it resyncs): ask the host itself before
      // calling a spawn main took refused.
      const panel = usePanelStore.getState().panelsById[panelId];
      const status = panel && "spawnStatus" in panel ? panel.spawnStatus : undefined;
      if (!panel || status === "spawning" || status === "failed") {
        settle(true);
        return;
      }
      void hostRunsPane(panelId).then((runs) => settle(!runs));
    }, RESUME_SPAWN_WATCH_MS);
  });
}

/** Outcome of `_spawnResumed`: the panel the exact-id resume spawned into. */
export interface ResumeSpawnResult {
  panelId: string;
}

export interface TierMismatchState {
  sessionId: string;
  toolId: string;
  tier: string;
  targetTier: HelpAssistantTier | null;
  /**
   * Captured at event time so "Always allow" persists to the project the
   * banner originated from, not whichever project is current at click time —
   * matters during rapid project switches.
   */
  projectId: string | null;
}

/**
 * Why a launch attempt failed, surfaced in the Help Panel as an inline banner
 * (the lower-restriction recovery surface) when the panel is open, instead of
 * a generic action-free toast. `kind` drives the banner's recovery copy — the
 * same discriminant pattern as `TierMismatchState.targetTier`. No raw error
 * text rides along: user-facing copy is keyed off `kind` so it stays free of
 * "MCP" / "token" / "bearer" jargon.
 */
export type LaunchErrorKind =
  | "mcp-server-not-started"
  | "mcp-probe-failed"
  | "skills-sync-failed"
  | "spawn-failed"
  | "mixed-agent-lanes"
  | "folder-unavailable"
  /** The preset chosen for the assistant is gone (#18600). */
  | "preset-missing"
  /** The preset or account the conversation being reopened ran on is gone. */
  | "conversation-preset-missing";

export interface LaunchErrorState {
  agentId: string;
  kind: LaunchErrorKind;
}

/**
 * A help-session the abuse policy revoked after the denial threshold was
 * exceeded (#10017). Surfaced as an inline error banner so the user learns
 * why the session stopped responding and can start a fresh one — without this
 * the session dies silently. `denialKind` records what tripped the policy
 * (`"auth401"`, `"tierMismatch"`, …) for diagnostics; the banner copy stays
 * jargon-free.
 */
export interface SessionRevokedState {
  sessionId: string;
  denialKind: string;
}

/**
 * Live MCP tool-call activity for the Assistant panel's ambient activity strip
 * (#9759). One row at a time: an in-flight call (tool id + args + elapsed) that
 * settles to a dimmed glyph + duration. Bursts within the same turn coalesce to
 * `callCount` ("N calls · latest tool"). `null` when no call has happened yet
 * (the strip is absent). An errored settle persists until the next call starts.
 */
export interface McpToolActivityState {
  /** "in-flight" while the call runs; "settled" once it resolves. */
  status: "in-flight" | "settled";
  /** The latest tool in the (possibly coalesced) burst. */
  toolId: string;
  /** Redacted single-line args summary for the latest call. */
  argsSummary: string;
  /** Epoch ms the latest call started — drives the elapsed timer. */
  startedAt: number;
  /** True when the latest in-flight call is a `danger: "confirm"` dispatch awaiting the user. */
  danger: boolean;
  /** Number of calls coalesced within the current turn (1 for a single call). */
  callCount: number;
  /**
   * Calls in the coalesced burst that have started but not yet settled. The
   * row only transitions to "settled" when this reaches zero — an early
   * settle from call A must not mark the row settled while call B still runs.
   */
  pendingCalls: number;
  /** Turn the burst is coalesced under; absent for calls outside a turn boundary. */
  turnId?: string;
  /** Settled wall-clock duration in ms. Absent while in-flight. */
  durationMs?: number;
  /** Audit-aligned result class. Absent while in-flight. */
  result?: import("@shared/types/ipc/mcpServer").McpAuditResult;
  /** Audit-aligned severity. Absent while in-flight. */
  severity?: import("@shared/types/ipc/mcpServer").McpAuditSeverity;
  /** True when the settled outcome is an error/critical severity (red tint, persists). */
  isError: boolean;
}

/**
 * One live grant the session holds (#10042): a per-`(sessionId, toolId)` grant
 * minted by "Approve once", or a native automation grant. Drives the ambient
 * countdown banner in the Help Panel. `expiresAt` is the absolute epoch-ms the
 * grant would lapse without further use — the renderer counts down against it
 * without polling (the `grant.issued` lifecycle event carries it). A session
 * can hold several at once, so the snapshot keeps every one (#14975).
 */
export interface ActiveGrantState {
  /** Identity within the list: the tool for a per-tool grant, the id for a native one. */
  key: string;
  sessionId: string;
  toolId: string;
  expiresAt: number;
  /** The hard ceiling no use can extend past; the grant ends at the earlier. */
  maxExpiresAt?: number;
  ttlMs: number;
  /** Set for a native automation grant, whose `toolId` is always `"*"`. */
  grantId?: string;
  /** The tools a native automation grant covers. */
  allowedTools?: string[];
}

/**
 * How a watched grant ended, for the brief "approval ended" notice (#10042).
 * Only the two reasons the user can act on are surfaced:
 * - `expired`: the sliding TTL lapsed with no recent use.
 * - `grant-ceiling`: the 30-minute hard ceiling tripped mid-use.
 * A user-initiated revoke and session teardown/idle clear the banner silently
 * — there's nothing for the user to do, and the session is already gone.
 */
export type GrantEndReason = "expired" | "grant-ceiling";

export interface GrantEndedState {
  toolId: string;
  reason: GrantEndReason;
}

export interface HelpSessionSnapshot {
  phase: HelpSessionPhase;
  showResumeBanner: boolean;
  assistantVersionTooOld: VersionTooOld | null;
  tierMismatch: TierMismatchState | null;
  isApprovingTier: boolean;
  /**
   * True while a manual "Check again" version re-probe is in flight or its
   * 5s cooldown is still running. Disables the gate's secondary button to
   * prevent probe hammering.
   */
  isCheckingVersion: boolean;
  launchError: LaunchErrorState | null;
  /** Live MCP tool-call activity for the ambient strip (#9759); null when idle. */
  mcpActivity: McpToolActivityState | null;
  /** Set when the abuse policy revoked the active session (#10017); null otherwise. */
  sessionRevoked: SessionRevokedState | null;
  /** Every live grant being counted down (#10042, #14975), oldest first. */
  activeGrants: readonly ActiveGrantState[];
  /** Brief notice that a watched grant lapsed (#10042); null when none. */
  grantEnded: GrantEndedState | null;
  /** Keys of the grants whose user-initiated revoke is in flight (#10042). */
  revokingGrantKeys: readonly string[];
  /**
   * Most recent alertable turn outcome (`agent-stuck` / `reasoning-loop`) for
   * the bound help session (#10018); null when none is pending. Drives the
   * footer's ambient outcome pip. Cleared on dismiss, on a fresh turn, or on
   * session teardown/replacement.
   */
  outcomeAlert: import("@shared/types/ipc/mcpServer").TurnOutcomeAlertClass | null;
}

/**
 * The workspace the assistant launches into — an opaque `{ id, path }` pair,
 * NOT necessarily a `Project` (#11068). A scratch workspace is a valid
 * assistant workspace: `ProjectViewManager` keys its WebContents map on the
 * scratch id exactly as it does a project id, so main's `ctx.projectId` is the
 * scratch id while a scratch is active, and provisioning/hibernation validate
 * the id as an opaque string rather than a projects-table key. Nothing
 * downstream of acquisition branches on which kind it is, so the flattened
 * shape is deliberate — the legacy `currentProject` field name is kept to avoid
 * a rename with no behavior change.
 */
export interface HelpProjectRef {
  id: string;
  path: string;
}

export interface HelpSessionInputs {
  isOpen: boolean;
  isReadyToLaunch: boolean;
  /** Active workspace (project OR scratch) — see `HelpProjectRef`. */
  currentProject: HelpProjectRef | null;
  terminalId: string | null;
  preferredAgentId: string | null;
  supportedInstalledAgentIds: readonly string[];
  /**
   * User consent to auto-launch a billed session when the panel opens (#10699).
   * False until the user turns on "Start when the panel opens" (#14976);
   * auto-launch is fully suppressed while false, so revealing the panel never
   * bills a session.
   */
  autoLaunchEnabled: boolean;
  /** Bumped each time the panel becomes visible — re-evaluates auto-launch. */
  visibilityEpoch: number;
  /**
   * This window can't change the workspace's sessions: another device has
   * control, or a remote view doesn't know yet who has (#18396). The controller
   * reads the lease itself when it acts; this re-evaluates auto-launch, left
   * unspent while held, once control arrives here.
   */
  controlHeld?: boolean;
}

export interface HelpLaunchOptions {
  agentId: string;
  /** Optional prompt to seed the agent — when set, the resume path is skipped. */
  seedPrompt?: string;
  /**
   * Pre-reserved terminal id. When provided, the controller writes
   * `setTerminal(requestedId, agentId, null)` synchronously before the first
   * await so the dock filter (`#6951`) sees the reservation immediately.
   * Pass for "+ New session" and "Run anyway" paths.
   */
  requestedId?: string;
  /**
   * Run the version gate even though `requestedId` is set. A reserved launch
   * normally skips it because the terminal it replaces already passed it; a
   * paused lane has no such terminal, and may have been captured before an
   * app update raised the minimum (#14981).
   */
  checkVersion?: boolean;
  /** For run-anyway: bypass missing-CLI guard. */
  force?: boolean;
  /**
   * Provision only while nothing holds the lane (#16495): a new session started
   * over a conversation main keeps for a slot with no tab, where another view's
   * assistant or a scheduled run may have started since. With `requestedId` the
   * lane's pointer isn't discarded up front: main replaces it once the new session
   * spawns, so a refusal or a failed launch leaves that conversation in place.
   */
  vacantOnly?: boolean;
  /**
   * With `vacantOnly`: the stopped conversation this start replaces. Main refuses
   * if the lane's pointer has moved to another since the caller looked.
   */
  expectKept?: { agentId: string; agentSessionId: string };
  /** For new-session / run-anyway: ask the dispatcher to activate the dock. */
  activateDock?: boolean;
  /** Remove the existing terminal+session before launching the new one. */
  replaceExisting?: boolean;
  /** True when called from the controller's auto-launch decision path. */
  isAutoLaunch?: boolean;
  /**
   * True when this auto-launch was initiated for the user's explicitly
   * preferred agent (not the sole-installed-agent fallback). Enables the
   * stale-agent guards that silently abandon — and re-evaluate — the launch
   * if `preferredAgentId` changes out from under it mid-flight (version probe
   * or dispatch). The single-installed-agent path leaves this false so a
   * preference set mid-launch never aborts it.
   */
  preferredAgentLaunch?: boolean;
  /**
   * Resume-only intent (cold switch-back / cross-window auto-resume, #10815).
   * The launch must restore a captured session or do nothing — it must NEVER
   * fall through to a fresh `agent.launch`. If the resume block finds no pending
   * entry (already taken, agentId mismatch, or another window won the atomic
   * take), the flow aborts cleanly without spawning a blank session that would
   * displace a backend another window just resumed. Silent on the
   * nothing-to-resume case — no user-facing launch error.
   */
  resumeOnly?: boolean;
  /**
   * A specific past conversation to resume into this lane (#13206), picked by
   * the user from the agent's own transcript store. Takes precedence over any
   * captured hibernation entry, which is neither read nor consumed. Exact-id
   * only: a target the agent can't resume by id fails visibly rather than
   * degrading to "latest in this cwd", which in a shared session directory can
   * be a sibling lane's conversation (#11052) — and it never falls through to
   * a fresh launch.
   */
  resumeTarget?: { sessionId: string };
  /**
   * The user picked this agent for this one launch (#13442), over the default.
   * Until it goes live the lane belongs to that pick: auto-launch stands down,
   * so a failed launch waits on Retry for this agent instead of being replaced
   * by a launch of the default.
   */
  pinAgent?: boolean;
  /**
   * Auto-launch woke the lane on the agent its captured conversation belongs
   * to (#13442), not on the default. Only resuming that conversation justifies
   * it: when seeding shows the capture is gone or another agent's, the launch
   * stands down rather than start this agent fresh over it.
   */
  wakeCaptured?: boolean;
}

// Help sessions keep their own bypass and model settings, but a CLI's
// decorative effects are the same pane-repaint cost whoever launched it, so
// the per-agent "keep decorations" choice applies here too. A resumed
// conversation also launches inline, keeping its scrollback in the terminal
// buffer exactly like a fresh launch (#14186, #16356). Bypass is deliberately
// not reconciled. A backend that declares neither capability is a no-op.
export function withResumeDisplayChoices(flags: string[], agentId: string): string[] {
  const entry = getAgentSettingsEntrySnapshot(agentId) ?? {};
  return reconcileDecorationFlags(
    reconcileInlineModeFlag(flags, agentId),
    agentId,
    resolveKeepDecorations(entry)
  );
}

const INITIAL_SNAPSHOT: HelpSessionSnapshot = Object.freeze({
  phase: "idle",
  showResumeBanner: false,
  assistantVersionTooOld: null,
  tierMismatch: null,
  isApprovingTier: false,
  isCheckingVersion: false,
  launchError: null,
  mcpActivity: null,
  sessionRevoked: null,
  activeGrants: [],
  grantEnded: null,
  revokingGrantKeys: [],
  outcomeAlert: null,
});

/**
 * Owns the imperative help-session lifecycle. One instance per HelpPanel
 * mount, created via `useRef` null-guard. The panel reads `getSnapshot()`
 * via `useSyncExternalStore` and calls action methods from event handlers
 * and synchronizing effects.
 *
 * Idempotency contract:
 * - Constructor is pure (no IPC, no timers, no async).
 * - `start()` arms IPC subscriptions; `stop()` clears all timers and
 *   unsubscribes. `start()` is idempotent so StrictMode's double-mount cycle
 *   doesn't double-arm.
 * - `_launchGen` is a monotonic counter — every async checkpoint compares
 *   the captured `gen` against `_launchGen` and bails if superseded.
 * - `_pendingNewTerminalId` is written synchronously before any `await` so
 *   the dock filter race (#6951) closes immediately when the reservation
 *   is committed to the store.
 */
export class HelpSessionController {
  /**
   * The assistant lane this controller drives (#12108). One controller per
   * lane: each owns its own IPC subscriptions, launch state machine and
   * hibernation timer, and reads/writes only its own slice of the store.
   *
   * Defaults to slot 0 so pre-lane callers and fixtures keep working.
   */
  readonly slot: number;

  constructor(slot: number = DEFAULT_ASSISTANT_SLOT) {
    this.slot = slot;
  }

  /** This lane's live state — never the panel's, never a sibling's. */
  private _slotState() {
    return selectSlot(useHelpPanelStore.getState(), this.slot);
  }

  private _snapshot: HelpSessionSnapshot = INITIAL_SNAPSHOT;
  private _listeners = new Set<() => void>();
  private _started = false;
  private _launchGen = 0;
  private _isLaunching = false;
  // Generation of the launch() that currently owns `_isLaunching`. The flow
  // releases the guard only when it still owns this token, so a stale unwind
  // can't drop a newer launch's guard, and a non-launch() supersession (the
  // auto-launch path bumping the gen) still lets the owner release.
  private _isLaunchingGen = -1;
  private _hasAutoLaunched = false;
  // Consent turned on while this lane was already open. The setting is about
  // opening the panel, so it waits for the next open instead of starting a
  // session the moment it's ticked (#14976). Separate from `_hasAutoLaunched`,
  // which also marks a launch as automatic for reveal recovery.
  private _autoLaunchDeferredToNextOpen = false;
  // Host terminal id → launches still committing a pane for it (#13360).
  private readonly _adoptingTerminals = new Map<string, number>();
  private _pendingSessionId: string | null = null;
  private _pendingNewTerminalId: string | null = null;
  /**
   * Dead-man timer for an in-flight launch. The launch FSM resets its loading
   * phase in a `finally` that only runs once the awaited IPCs settle — so a
   * never-settling bridge call (e.g. a hung CLI version probe) would otherwise
   * strand the panel on "Checking version…"/"Provisioning…" indefinitely. If a
   * launch hasn't reached a terminal state within `LAUNCH_WATCHDOG_MS`, this
   * supersedes it and surfaces a retryable error instead of an infinite
   * skeleton. The ceiling is generous (provision+launch legitimately runs
   * 6–45s) so it only fires on a genuine stall.
   */
  private _launchWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly LAUNCH_WATCHDOG_MS = 90_000;
  private _lastInputs: HelpSessionInputs | null = null;
  /** A launch waiting for this lane's first ready inputs — see `launchWhenReady`. */
  private _queuedLaunch: HelpLaunchOptions | null = null;
  /**
   * The picked conversation the latest launch was for, so Retry reopens that
   * one. Cleared once it goes live; while set, the lane belongs to that pick —
   * auto-launch stands down and view-reveal recovery leaves the launch alone.
   */
  private _lastResumeTarget: HelpLaunchOptions["resumeTarget"] = undefined;
  /** The agent the latest launch was pinned to (`pinAgent`), until it goes live. */
  private _lastPinnedAgentId: string | null = null;
  /**
   * The pinned launch's hand-off (#18140), which Retry and a passed version
   * recheck carry again: relaunching without it would start a blank session.
   */
  private _lastPinnedSeedPrompt: string | undefined = undefined;
  /**
   * The agent of the latest launch when it was a vacant-only fresh start
   * (#16495), which Retry and a passed version recheck repeat as one: a plain
   * relaunch would resume the conversation it was meant to leave alone, or take
   * the lane from whoever holds it now.
   */
  private _lastVacantFresh: string | null = null;
  // The guards the last launch carried, so a Retry or a released version gate
  // starts it the same way: never over a lane someone took, or one that moved on.
  private _lastVacantOnly = false;
  private _lastVacantAgentId: string | null = null;
  private _lastExpectKept: HelpLaunchOptions["expectKept"] = undefined;
  // Ends a named Resume's wait on its spawn, so a cancel, stop or stalled
  // launch hands back its session and claim now rather than once main answers.
  private _cancelResumeSpawnWait: (() => void) | null = null;

  private readonly _versionGate = new HelpVersionGate({
    getSnapshot: () => this._snapshot,
    patch: (partial) => this._patch(partial),
    getLastInputs: () => this._lastInputs,
    setHasAutoLaunched: (value) => {
      this._hasAutoLaunched = value;
    },
    // A launch pinned to an agent the gate held back is the user's pick rather
    // than an auto-launch, so once that agent is current it goes ahead.
    maybeAutoLaunch: (inputs) => {
      const pinned = this._lastPinnedAgentId;
      const fresh = this._lastVacantFresh;
      const vacant = this._lastVacantOnly ? this._lastVacantAgentId : null;
      if (fresh) this._relaunchVacantFresh(fresh);
      else if (vacant && !pinned) {
        // A held vacant-only Resume goes ahead as it was asked, guards and all,
        // never as an unguarded auto-launch.
        this.launch({
          agentId: vacant,
          replaceExisting: true,
          vacantOnly: true,
          ...(this._lastExpectKept ? { expectKept: this._lastExpectKept } : {}),
        });
      } else if (pinned) {
        this.launch({
          agentId: pinned,
          replaceExisting: true,
          pinAgent: true,
          ...this._pinnedSeed(pinned),
        });
      } else this._maybeAutoLaunch(inputs);
    },
  });

  private readonly _launchNotifications = new LaunchNotifications({
    patch: (partial) => this._patch(partial),
    isPanelOpen: () => this._lastInputs?.isOpen === true,
  });

  private readonly _mcpTracker = new McpActivityTracker({
    getSnapshot: () => this._snapshot,
    patch: (partial) => this._patch(partial),
    // This lane's session, so every MCP push is matched against the
    // conversation this controller owns rather than the focused one.
    getSessionId: () => this._slotState().sessionId,
    getSlot: () => this.slot,
  });

  private readonly _hibernationManager = new HibernationManager({
    getSnapshot: () => this._snapshot,
    patch: (partial) => this._patch(partial),
    resetPhase: () => this._resetPhase(),
    isLaunchCurrent: (gen) => gen === this._launchGen,
    getSlot: () => this.slot,
    getSlotState: () => this._slotState(),
  });

  // Bound for stable references across StrictMode re-subscribe.
  subscribe = (listener: () => void): (() => void) => {
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  };

  getSnapshot = (): HelpSessionSnapshot => this._snapshot;

  /**
   * Arm IPC subscriptions. Idempotent across StrictMode double-mount: a
   * second start while `_started` is true is a no-op so we don't stack
   * tier-mismatch listeners.
   */
  start(): void {
    if (this._started) return;
    this._started = true;

    this._mcpTracker.start();
    this._hibernationManager.start();
  }

  stop(): void {
    if (!this._started) return;
    this._started = false;
    this._mcpTracker.dispose();
    this._hibernationManager.dispose();
    this._launchNotifications.dispose();
    this._versionGate.clearCooldownTimer();
    this._clearLaunchWatchdog();
    // Release the re-entrancy guard on teardown so a same-instance start() after
    // a never-settled launch (StrictMode remount) isn't permanently blocked.
    this._isLaunching = false;
    // Bumping the gen invalidates any in-flight launch so its post-await
    // checkpoints bail. Live store state is left intact so a StrictMode
    // synthetic unmount doesn't tear down the user's session; explicit
    // teardown happens through user-driven paths (`newSession`,
    // `replaceExisting`) or main-side eviction.
    this._launchGen++;
    this._cancelResumeSpawnWait?.();
    this._lastInputs = null;
  }

  /**
   * Called from a single React effect whose deps cover every input the
   * controller needs. Each call may trigger:
   *  - clearing the version block when `preferredAgentId` changes;
   *  - arming or clearing the idle-hibernate timer;
   *  - the auto-launch decision (preferred or single-supported).
   */
  syncInputs(inputs: HelpSessionInputs): void {
    const prev = this._lastInputs;
    this._lastInputs = inputs;

    // A session bound here by another launch (#18140) supersedes the one this
    // lane last failed to start: its Retry, and the pin, hand-off and vacant
    // start it would repeat, are dropped, so nothing can later be retried over
    // that session or over the conversation it leaves when it hibernates.
    if (
      inputs.terminalId &&
      inputs.terminalId !== prev?.terminalId &&
      inputs.terminalId !== this._pendingNewTerminalId &&
      !this._isLaunching
    ) {
      this._dropSupersededLaunch();
    }

    // Clear the version block when the preferred agent changes — the stale
    // block belongs to the previous agent and would otherwise paint over
    // the new agent's empty state. The launch-error banner is cleared for the
    // same reason: its `agentId` (and Retry target) belongs to the old agent.
    // The in-flight launch's stale-agent post-dispatch check handles its own
    // cleanup, so we don't bump `_launchGen` here.
    if (prev && prev.preferredAgentId !== inputs.preferredAgentId) {
      // Drop any in-flight "Check again" cooldown too — it belongs to the
      // previous agent's gate; leaving it would disable the new gate's
      // button until the stale probe settles.
      this._versionGate.clearCooldownTimer();
      this._patch({
        assistantVersionTooOld: null,
        isCheckingVersion: false,
        launchError: null,
      });
    }

    // Reset auto-launch guard when the panel closes so the next open can
    // try again from scratch.
    if (!inputs.isOpen) {
      this._hasAutoLaunched = false;
      this._autoLaunchDeferredToNextOpen = false;
    } else if (prev?.isOpen && !prev.autoLaunchEnabled && inputs.autoLaunchEnabled) {
      this._autoLaunchDeferredToNextOpen = true;
    }

    this._hibernationManager.maybeArm(inputs);
    if (this._queuedLaunch && inputs.isReadyToLaunch && inputs.currentProject) {
      const queued = this._queuedLaunch;
      this._queuedLaunch = null;
      // Taking this sync instead of `_maybeAutoLaunch` is what keeps an empty
      // lane from auto-launching a blank session ahead of the one asked for;
      // later syncs find this launch in flight and the re-entrancy guard.
      this.launch(queued);
      return;
    }
    this._maybeAutoLaunch(inputs);
  }

  /**
   * Launch as soon as this lane can (#13206) — now, when its inputs already say
   * so. A lane opened from outside the panel (the past-session picker) has had
   * no inputs synced yet, so a plain `launch()` would be refused as "still
   * loading"; and an empty active lane auto-launches on its first sync, which
   * would start a blank session ahead of the one asked for. The queued launch
   * takes that first sync instead. Like `selectAgent`, it is a manual launch:
   * it does not mark the lane auto-launched, so view-reveal recovery never
   * mistakes it for a stranded auto-launch and swaps it for a plain one.
   */
  launchWhenReady(options: HelpLaunchOptions): void {
    const inputs = this._lastInputs;
    if (inputs?.isReadyToLaunch && inputs.currentProject) {
      this._queuedLaunch = null;
      this.launch(options);
      return;
    }
    this._queuedLaunch = options;
  }

  /**
   * The launch-error banner's Retry. A failed picked resume retries that
   * conversation; anything else relaunches the agent as before.
   */
  retryLaunch(agentId: string): void {
    const resumeTarget = this._lastResumeTarget;
    const pinAgent = this._lastPinnedAgentId === agentId;
    if (this._lastVacantFresh) {
      this._relaunchVacantFresh(agentId);
      return;
    }
    const guard = this._lastVacantOnly
      ? {
          vacantOnly: true,
          ...(this._lastExpectKept ? { expectKept: this._lastExpectKept } : {}),
        }
      : {};
    this.launch(
      resumeTarget
        ? { agentId, replaceExisting: true, resumeTarget, ...guard }
        : {
            agentId,
            ...(this._lastVacantOnly ? { replaceExisting: true, ...guard } : {}),
            ...(pinAgent ? { pinAgent, ...this._pinnedSeed(agentId) } : {}),
          }
    );
  }

  private _relaunchVacantFresh(agentId: string): void {
    this.launch({
      agentId,
      replaceExisting: true,
      requestedId: `terminal-${crypto.randomUUID()}`,
      checkVersion: true,
      vacantOnly: true,
      ...(this._lastExpectKept ? { expectKept: this._lastExpectKept } : {}),
      ...(this._lastPinnedAgentId === agentId
        ? { pinAgent: true, ...this._pinnedSeed(agentId) }
        : {}),
    });
  }

  /**
   * Another launch's session holds the lane now: what this lane last failed to
   * start — its Retry, its version gate and pending recheck, and the pin,
   * hand-off and vacant start they would repeat — no longer applies.
   */
  private _dropSupersededLaunch(): void {
    this._lastPinnedAgentId = null;
    this._lastPinnedSeedPrompt = undefined;
    this._lastVacantFresh = null;
    this._lastVacantOnly = false;
    this._lastVacantAgentId = null;
    this._lastExpectKept = undefined;
    this._lastResumeTarget = undefined;
    if (this._snapshot.launchError || this._snapshot.assistantVersionTooOld) {
      this._versionGate.clearCooldownTimer();
      this._patch({ launchError: null, assistantVersionTooOld: null, isCheckingVersion: false });
    }
  }

  private _pinnedSeed(agentId: string): { seedPrompt?: string } {
    const seedPrompt = this._lastPinnedSeedPrompt;
    return this._lastPinnedAgentId === agentId && seedPrompt ? { seedPrompt } : {};
  }

  /**
   * Revoke the bound help session if the underlying PTY panel disappears
   * from the panel store. addPanel puts the placeholder in panelsById
   * before setTerminal records the id here, so a missing entry usually
   * means the process exited — except during the brief window where the
   * +New session / Run-anyway flows have reserved the id but addPanel has
   * not yet committed it (guarded by `_pendingNewTerminalId`).
   */
  handleTerminalPanelMissing(args: { terminalId: string; terminalExists: boolean }): void {
    const { terminalId, terminalExists } = args;
    if (!terminalId || terminalExists) return;
    if (terminalId === this._pendingNewTerminalId) return;
    if (this._slotState().terminalId !== terminalId) return;

    // A controlled hibernate (`_fireHibernate`) can tear this same terminal
    // down while its `gracefulKill` is in flight — the PTY `onExit` removes the
    // `removeOnExit` panel out from under it. That flow owns the hibernate slot
    // and phase reset, so keep the legacy minimal cleanup and let it finish:
    // never clear hibernate, close the panel, or suppress relaunch here.
    const hibernating = this._snapshot.phase === "hibernating";

    revokeHelpSession(this._slotState().sessionId);
    useHelpPanelStore.getState().clearTerminal(this.slot);
    // The bound session is gone — drop any lingering activity row so the strip
    // doesn't show stale tool calls for a dead session (#9759), clear the
    // grant countdown/notice so they don't outlive the session (#10042), and
    // clear any pending outcome pip (#10018) so it can't bleed into the next
    // session.
    this._mcpTracker.clearActivity();
    this._mcpTracker.clearGrantState();
    this._mcpTracker.clearOutcomeAlert();

    if (hibernating) {
      this._hasAutoLaunched = false;
      return;
    }

    // The bound assistant PTY exited on its own — the user typed `/exit`, the
    // agent quit, or it crashed. Treat that as a real stop (like the Stop
    // button): make it stick so a consented auto-launch can't respawn it, then
    // slide the sidebar out. The user ended the session from inside the
    // terminal, so hide the panel rather than lingering on the empty state —
    // unless another lane is still open behind the tab strip.
    this._applyStopSuppression();
    this._closePanelUnlessSiblingLane();
  }

  /**
   * Recover a launch stranded by a project switch-back (#10739). Each project
   * runs in its own `WebContentsView`; switching away parks it in the LRU cache,
   * where Chromium throttles/freezes timers and microtasks. A launch caught
   * mid-flight leaves the FSM in a loading phase, but the dead-man watchdog
   * (`_armLaunchWatchdog`) is a `setTimeout` that doesn't fire while parked, so
   * it can't reap the stall — and auto-launch is short-circuited while hidden,
   * so switching *back* never re-drives it. The loading skeleton then sticks
   * forever. We key off the same explicit `app:view-revealed` main-process
   * signal `useClearSwitchBusyStateOnReveal` uses (a bare DOM `visibilitychange`
   * is unreliable for a cached-view reveal).
   *
   * On reveal, silently reap a stuck loading-phase launch exactly as the
   * watchdog would — minus `_surfaceLaunchError`, since we re-drive immediately
   * and the user should see recovery, not a failure — then re-evaluate
   * auto-launch. The empty-state launch resumes the hibernated session via the
   * resume command, so this reconnects and re-drives the existing session
   * rather than starting a fresh one.
   *
   * `hibernating` is excluded: that phase owns a live terminal with a graceful
   * shutdown in flight, not a stuck loader. A non-null bound `terminalId` is
   * also excluded — a live terminal (or a synchronously-reserved `newSession`/
   * `runAnyway` slot) is not a stranded auto-launch and must not be reaped.
   */
  handleViewRevealed(): void {
    const phase = this._snapshot.phase;
    const isStuckLaunch = phase !== "idle" && phase !== "live" && phase !== "hibernating";
    // Only reap the AUTO-launch path. A manual `selectAgent()` launch doesn't set
    // `_hasAutoLaunched`, and the re-drive below can't restart it (`_maybeAutoLaunch`
    // short-circuits on `!autoLaunchEnabled`), so reaping it would silently discard
    // the user's explicit pick. Leaving it alone lets its own watchdog reap it (with
    // a retryable error) once the view un-parks, or the thawed IPC complete it.
    if (
      isStuckLaunch &&
      this._hasAutoLaunched &&
      // A picked or named conversation is the user's ask, not a stranded
      // auto-launch: re-driving it would start one without its guards.
      !this._lastResumeTarget &&
      !this._lastExpectKept &&
      (this._lastInputs?.terminalId ?? null) === null
    ) {
      // Supersede the stranded flow so its in-flight awaits bail at their next
      // gen-check (`_abandonInFlightLaunch`); clear the re-entrancy guard so the
      // re-drive below isn't dropped; revoke the minted-but-orphaned bearer; and
      // drop the phase to idle so the loading skeleton clears.
      this._launchGen++;
      this._isLaunching = false;
      this._hasAutoLaunched = false;
      this._clearLaunchWatchdog();
      this._revokePendingSession();
      this._resetPhase();
    }
    // Re-drive: auto-launch short-circuits while hidden, so a launch interrupted
    // by the switch is never restarted on return. Now that the view is the
    // foreground again, re-evaluate from the last synced inputs. `_maybeAutoLaunch`
    // guards on `document.hidden`/`isOpen`/`terminalId`/`_hasAutoLaunched`, so a
    // live or already-bound session is a no-op.
    const inputs = this._lastInputs;
    if (inputs) this._maybeAutoLaunch({ ...inputs });
  }

  /**
   * User-initiated launch from the empty-state agent picker or other
   * caller. Mirrors the original `handleSelectAgent` semantics: removes the
   * existing terminal if present, runs the version gate, provisions, then
   * either resumes or starts fresh.
   */
  selectAgent(agentId: string, seedPrompt?: string): void {
    this.launch({ agentId, seedPrompt, replaceExisting: true });
  }

  /**
   * "+ New session" — destructive reset: stop the current agent, drop the
   * conversation, revoke the bound + pending sessions, then relaunch the
   * same agent. The reserved id is pre-recorded in the store synchronously
   * so the dock filter sees the new reservation the instant `addPanel`
   * commits (#6951).
   *
   * A paused lane has no terminal, so it names the agent its captured
   * conversation belongs to (#14981). The same discard runs, and the reserved
   * launch never adopts or resumes: provisioning displaces an assistant still
   * running on the host for this lane.
   */
  newSession(capturedAgentId?: string): void {
    const { terminalId, agentId } = this._slotState();
    const launchAgentId = terminalId ? agentId : capturedAgentId;
    if (!launchAgentId) return;
    const reservedId = `terminal-${crypto.randomUUID()}`;
    this.launch({
      agentId: launchAgentId,
      requestedId: reservedId,
      replaceExisting: true,
      activateDock: true,
      // Only a committed terminal vouches for the version: a reservation left by
      // a cancelled launch may never have reached the gate.
      checkVersion: !terminalId || terminalId === this._pendingNewTerminalId,
    });
  }

  /**
   * User-facing "Stop assistant" — actually end the running assistant terminal
   * rather than merely hiding the panel (`handleClose` only flips `isOpen`,
   * leaving the agent running). Unlike `newSession()` this does NOT relaunch:
   * it tears the bound session down and slides the sidebar out (#11833) rather
   * than lingering on the empty state, matching the agent self-exit and PTY-exit
   * paths once their identity/hibernation guards pass. (The replacing flows —
   * `newSession`, `runAnyway`, agent switch — also tear down, but keep the panel
   * open because they immediately launch again.) Stop discards the conversation
   * instead of pausing it, which is why the UI gates it behind a confirm
   * whenever there is live work or an engaged conversation to lose; reopening
   * starts fresh through the normal launch / auto-launch flow. Safe to call
   * repeatedly: with nothing bound it skips the teardown but still invalidates
   * any in-flight launch and closes, converging on the same stopped state.
   *
   * The slide-out only ever happens when this is the LAST open lane (#12108).
   * That guard lives in `_closePanelUnlessSiblingLane` rather than at each
   * caller, because every stop path used to make its own call and most of them
   * made it wrong: Stop, the agent's own `/exit`, and a PTY exit all slid the
   * whole sidebar out while a second session was still running behind the tab
   * strip, taking a live conversation off screen with it. Only the tab's own
   * close control had the check. For the last lane the close is load-bearing,
   * not cosmetic: `closeSlot` recreates an empty slot 0 whose fresh controller
   * has never auto-launched, and `_maybeAutoLaunch` hard-gates on `isOpen`.
   *
   * `closePanel: false` opts out of the slide-out entirely, for callers that
   * know they are about to launch again into the same panel.
   */
  endSession(options: { closePanel?: boolean } = {}): void {
    // The host refuses the revoke, kill and discard from a window without
    // control (#18396): the session and its conversation stay as they are, and
    // the panel offers Take control.
    if (isHelpControlHeld(this._lastInputs?.currentProject?.id)) return;
    this._stopBoundSession(options.closePanel ?? true, { discard: true });
  }

  /**
   * The bound assistant's agent CLI exited from inside its own terminal — the
   * user typed `/exit`, or the agent quit — surfaced as `agentState: "exited"`.
   * Most assistant agents run inside a shell, so the agent exiting does NOT
   * exit the PTY (`handleTerminalPanelMissing` never fires and the sidebar
   * would otherwise linger on a dead shell). Once the hibernation and
   * current-terminal guards below pass, reuse the Stop button's teardown and
   * slide-out. No confirmation — the exit already happened.
   *
   * Guards keep a stale or racing signal from tearing down the wrong session:
   * skip while a hibernate owns the teardown, and only act when `terminalId`
   * is still the currently-bound one (a `+New session`/replace may have already
   * moved on). The caller debounces on a settled "exited" so a transient
   * mis-detection flap (#10911) that bounces back via `respawn` can't kill a
   * live session.
   */
  handleAgentExited(terminalId: string): void {
    if (this._snapshot.phase === "hibernating") return;
    if (this._slotState().terminalId !== terminalId) return;
    // The agent leaving is not the user discarding the conversation: main keeps
    // the lane's pointer so the empty state offers to resume it (#13205).
    this._stopBoundSession(true, { discard: false });
  }

  /**
   * Shared stop core for the Stop button (`endSession`) and the terminal
   * self-exit (`handleAgentExited`). Aborts any in-flight launch first (mirrors
   * `cancelLaunch`) so a late-settling provision can't bind a fresh terminal
   * after the stop, tears the bound session down (revoke-before-kill), makes
   * the stop stick, then slides the sidebar out. Both callers end the session
   * outright, so neither leaves the panel behind on its empty state — except
   * when `closePanel` is false because another lane is still live (#12108).
   */
  private _stopBoundSession(closePanel: boolean, options: { discard: boolean }): void {
    this._launchGen++;
    this._isLaunching = false;
    this._clearLaunchWatchdog();

    const { terminalId: existingTerminalId, sessionId: previousSessionId } = this._slotState();
    if (existingTerminalId) {
      this._teardownBoundSession(existingTerminalId, previousSessionId, {
        revokePending: true,
      });
    } else {
      // No committed terminal, but a reserved-but-uncommitted session may still
      // hold a live bearer — drop it so it can't outlive the stop.
      this._revokePendingSession();
    }

    this._applyStopSuppression();
    if (options.discard) this._discardConversation(this._lastInputs?.currentProject?.id ?? null);

    if (closePanel) this._closePanelUnlessSiblingLane();
  }

  /**
   * Tell main the user explicitly discarded this lane's conversation, so its
   * durable resume pointer goes with it (#13205). Only Stop, Restart
   * conversation and closing the tab land here — an agent exit, a PTY crash or
   * an app quit leave the pointer for the lane to resume from.
   */
  private _discardConversation(
    workspaceId: string | null,
    options?: { keepRunningChoice: true }
  ): void {
    if (!workspaceId) return;
    // Optional-chained like the hibernation peeks: a missing binding degrades
    // to the old behaviour rather than throwing out of a stop path.
    const discarded = options
      ? window.electron.help.discardConversation?.(workspaceId, this.slot, options)
      : window.electron.help.discardConversation?.(workspaceId, this.slot);
    if (discarded) {
      safeFireAndForget(quietDrivenElsewhere(discarded, "Discard conversation"), {
        context: "Help: discard conversation",
      });
    }
  }

  /**
   * Slide the sidebar out — but only if no OTHER lane is open.
   *
   * "Open" is a slot that exists in the store, not one with a live terminal: a
   * tab the user has opened and not yet launched into is still a tab they are
   * looking at, and hiding the panel would take it away. This is the same
   * predicate the tab strip's own close uses (`selectOpenSlots(state).length`),
   * kept here so every stop path shares one answer. The lane being stopped is
   * still in the store at this point — `closeSlot` runs after the stop — which
   * is why it is excluded by slot rather than by counting.
   */
  private _closePanelUnlessSiblingLane(): void {
    const store = useHelpPanelStore.getState();
    const siblingOpen = selectOpenSlots(store).some((slot) => slot !== this.slot);
    if (!siblingOpen) store.setOpen(false);
  }

  /**
   * Shared "make the stop stick" tail, run once the bound session's PTY +
   * bearer are already gone. Stop is destructive (not pause): drop the
   * persisted hibernate entry for this project so the just-ended conversation
   * can't resume on next open, disarm any pending hibernate timer, consume this
   * open cycle's auto-launch budget so a consented auto-launch
   * (`_maybeAutoLaunch`) can't immediately respawn the assistant that was just
   * stopped, then clear session-scoped banners and drop the phase to idle so
   * the panel lands on a clean empty / start state. Shared by
   * `_stopBoundSession` (Stop button + agent self-exit) and the PTY-exit path
   * (`handleTerminalPanelMissing`).
   *
   * Closing the panel is what actually prevents the relaunch — every caller
   * closes, and `_maybeAutoLaunch` hard-gates on `isOpen`. The budget write is
   * a cheap belt on this shared tail, not the load-bearing guard: a pre-close
   * render snapshot can reach `syncInputs` late, but it carries that render's
   * still-bound `terminalId`, so the terminal gate already turns it away.
   * `syncInputs` clears the flag once the close is observed, leaving the next
   * open free to auto-launch.
   */
  private _applyStopSuppression(): void {
    // Read the workspace from the synced inputs, not the project store: in a
    // scratch workspace `currentProject` is null by design, and a live-store
    // read would leave the scratch's hibernate entry behind (#11068).
    const workspaceId = this._lastInputs?.currentProject?.id ?? null;
    this._hibernationManager.clearAndSuppress(workspaceId);
    this._hasAutoLaunched = true;
    this._patch({
      phase: "idle",
      showResumeBanner: false,
      tierMismatch: null,
      sessionRevoked: null,
    });
  }

  /**
   * "Run anyway" from the missing-CLI gate — same as `newSession` plus
   * `force: true` so the dispatcher bypasses the missing-CLI guard.
   */
  runAnyway(): void {
    const { terminalId, agentId } = this._slotState();
    if (!terminalId || !agentId) return;
    const reservedId = `terminal-${crypto.randomUUID()}`;
    this.launch({
      agentId,
      requestedId: reservedId,
      replaceExisting: true,
      activateDock: true,
      force: true,
    });
  }

  /**
   * Unified launch handler. The three legacy entry points (handleSelectAgent,
   * doNewSession, handleRunAnyway) collapse into this one method — options
   * model their differences.
   *
   * Synchronous write order before the first `await` (preserving #6951):
   *   1. Capture live state + bump _launchGen.
   *   2. If `replaceExisting`, revoke prior sessions then remove the panel.
   *   3. If `requestedId`, set `_pendingNewTerminalId` synchronously, then
   *      write the reservation via `setTerminal(reservedId, agentId, null)`.
   *   4. Only then enter the async provision/dispatch sequence.
   */
  launch(options: HelpLaunchOptions): void {
    const inputs = this._lastInputs;
    const launchAgentId = options.agentId;
    if (!inputs?.isReadyToLaunch || !inputs.currentProject) {
      // A resume-only auto-resume is silent best-effort recovery — the renderer
      // re-fires once state is ready (#10815), so dropping it here must not raise
      // a scary "still loading" error. Every other caller surfaces it.
      if (!options.resumeOnly) {
        // Only say "loading" when state really is still hydrating. Ready-but-no-
        // workspace is a different condition and used to lie about it (#11068).
        notifyLaunchFailed(
          launchAgentId,
          inputs?.isReadyToLaunch ? LAUNCH_BLOCKED_NO_WORKSPACE : LAUNCH_BLOCKED_LOADING
        );
      }
      return;
    }
    // Block only while a launch() that is STILL the current generation owns the
    // guard. If the owning launch was superseded (its generation is stale) but
    // never unwound — e.g. a hung IPC, or the preferred-agent auto-launch path
    // bumping the gen without owning `_isLaunching` — its orphaned guard must
    // not block every future launch. The watchdog reaps the phase; this keeps
    // the re-entrancy guard from outliving the flow that set it.
    if (this._isLaunching && this._isLaunchingGen === this._launchGen) return;

    // Every launch step is a write the host refuses from a window without
    // control (#18396). Turned away here, before a replacing launch tears the
    // bound session down or discards its conversation; the panel says who has
    // control and offers to take it, after which the same click works.
    if (isHelpControlHeld(inputs.currentProject.id)) {
      if (options.isAutoLaunch) this._hasAutoLaunched = false;
      return;
    }

    // A vacant-only start never displaces a session (#16495, #18140). One bound
    // here since it was asked for — a Retry pressed after another launch took
    // the tab — is left running, and the banner that offered it goes.
    if (options.vacantOnly && options.replaceExisting) {
      const bound = this._slotState().terminalId;
      if (bound && bound !== this._pendingNewTerminalId) {
        this._patch({ launchError: null });
        return;
      }
    }

    const launchProject = inputs.currentProject;
    this._isLaunching = true;
    this._lastResumeTarget = options.resumeTarget;
    this._lastPinnedAgentId = options.pinAgent ? launchAgentId : null;
    this._lastPinnedSeedPrompt = options.pinAgent ? options.seedPrompt : undefined;
    this._lastVacantFresh =
      options.vacantOnly === true && options.requestedId !== undefined ? launchAgentId : null;
    this._lastVacantOnly = options.vacantOnly === true;
    this._lastVacantAgentId = options.vacantOnly === true ? launchAgentId : null;
    this._lastExpectKept = options.vacantOnly === true ? options.expectKept : undefined;

    // A launch supersedes any revoked-session banner — the user is starting a
    // fresh session, so the prior session's revocation no longer applies (#10017).
    if (this._snapshot.sessionRevoked) this._patch({ sessionRevoked: null });

    // Snapshot the focused worktree/terminal synchronously before any await
    // so the session is pinned to what the user had focused at launch — the
    // HelpPanel footer chip surfaces this binding (#8772), and pinned tool
    // dispatch relies on the same snapshot (#8317).
    const launchContext = actionService.getContext();

    const gen = ++this._launchGen;
    // Tie the re-entrancy guard to this generation so only the launch() that
    // set it releases it (see `_executeLaunch`'s finally) — a flow superseded
    // by a newer launch() must not drop the newer guard.
    this._isLaunchingGen = gen;
    const replaceExisting = options.replaceExisting === true;
    const reservedId = options.requestedId ?? null;

    if (replaceExisting) {
      const { terminalId: existingTerminalId, sessionId: previousSessionId } = this._slotState();
      if (existingTerminalId) {
        this._teardownBoundSession(existingTerminalId, previousSessionId, {
          revokePending: reservedId != null,
        });
      }
      // Discarding the current conversation invalidates any persisted
      // hibernate entry for this workspace — leaving it would resume the
      // just-discarded chat on next open. Use the workspace already captured
      // for this launch: in a scratch the project store is null by design, and
      // a live read would strand the scratch's entry (#11068).
      if (reservedId) {
        useHelpPanelStore.getState().clearHibernateSession(launchProject.id, this.slot);
        // The lane starts over, still kept running across restarts if it was (#18177).
        if (!options.vacantOnly) {
          this._discardConversation(launchProject.id, { keepRunningChoice: true });
        }
        this._patch({ showResumeBanner: false });
      }
    }

    if (reservedId) {
      // Synchronous reservation — must complete before any `await` so the
      // dock filter (#6951) sees `helpPanelStore.terminalId === reservedId`
      // the instant `addPanel` commits.
      this._pendingNewTerminalId = reservedId;
      useHelpPanelStore.getState().setTerminal(this.slot, reservedId, launchAgentId, null);
    }

    safeFireAndForget(this._executeLaunch(gen, options, launchProject, launchContext), {
      context: reservedId
        ? options.force
          ? "Help: run-anyway re-launch"
          : "Help: + New session relaunch"
        : "Help: select agent launch",
    });
  }

  dismissResumeBanner(): void {
    this._launchNotifications.dismissResumeBanner();
  }

  dismissTierMismatch(): void {
    this._mcpTracker.dismissTierMismatch();
  }

  dismissLaunchError(): void {
    this._patch({ launchError: null });
  }

  dismissSessionRevoked(): void {
    this._mcpTracker.dismissSessionRevoked();
  }

  dismissGrantEnded(): void {
    this._mcpTracker.dismissGrantEnded();
  }

  revokeGrant(key: string): void {
    this._mcpTracker.revokeGrant(key);
  }

  approveTierOnce(): void {
    this._mcpTracker.approveTierOnce();
  }

  alwaysAllowTier(): void {
    this._mcpTracker.alwaysAllowTier();
  }

  /**
   * Abort an in-flight launch from the loading-state Cancel affordance.
   * Bumps the launch generation so the in-flight async checkpoints bail at
   * their next gen-check (cleaning up via `_abandonInFlightLaunch`), clears
   * the reentrancy guard synchronously so a subsequent user-initiated launch
   * isn't silently dropped, and drops the phase back to idle so the panel
   * returns to its empty state immediately.
   */
  cancelLaunch(): void {
    this._launchGen++;
    this._cancelResumeSpawnWait?.();
    this._isLaunching = false;
    this._clearLaunchWatchdog();
    this._resetPhase();
  }

  /**
   * Manual "Check again" from the version gate. Re-probes the installed CLI
   * version with `refresh=true` so a user who updated the CLI while the gate
   * was visible recovers without reopening the panel (the version probe is
   * otherwise cached for 12h). On a passing probe the gate clears and the
   * normal auto-launch flow resumes; on a still-too-old result the gate
   * refreshes with the latest versions. A 5s minimum cooldown keeps the
   * button disabled to prevent probe hammering.
   */
  checkVersionAgain(): void {
    this._versionGate.checkAgain();
  }

  // --- internal ---

  private _resetPhase(): void {
    this._patch({ phase: "idle" });
  }

  /**
   * Tear down the currently-bound help session's renderer state in the order
   * the auth race requires: revoke the session bearer BEFORE removing the PTY
   * so any in-flight MCP call 401s before teardown reaches the host (#7522);
   * drop the reserved-but-uncommitted bearer when asked; then clear the
   * store-side session UI (terminal slot, figures #9828, MCP activity #9759,
   * grant state #10042, outcome pip #10018). Shared by `launch({
   * replaceExisting })` and the user-facing `endSession()`. Callers own
   * hibernate cleanup.
   */
  private _teardownBoundSession(
    existingTerminalId: string,
    previousSessionId: string | null,
    options: { revokePending: boolean }
  ): void {
    // Revoke the bearer(s) BEFORE removing the panel: removePanel fires the PTY
    // kill IPC, so revoking first ensures any in-flight MCP call 401s before the
    // teardown reaches the host (#7522), rather than racing the kill.
    revokeHelpSession(previousSessionId);
    if (options.revokePending) this._revokePendingSession();
    usePanelStore.getState().removePanel(existingTerminalId);
    useHelpPanelStore.getState().clearTerminal(this.slot);
    useHelpPanelStore.getState().clearFigures(this.slot);
    this._mcpTracker.clearActivity();
    this._mcpTracker.clearGrantState();
    this._mcpTracker.clearOutcomeAlert();
  }

  /**
   * Arm the launch dead-man timer for generation `gen`. If the launch is still
   * in a loading phase when it fires, a bridge call has hung past the ceiling:
   * bump `_launchGen` so the stalled flow's later gen-checks bail, clear the
   * re-entrancy guards, reset the phase, and surface a retryable launch error.
   * A superseded or already-settled launch is a no-op.
   */
  private _armLaunchWatchdog(gen: number, agentId: string): void {
    this._clearLaunchWatchdog();
    this._launchWatchdogTimer = setTimeout(() => {
      this._launchWatchdogTimer = null;
      if (gen !== this._launchGen) return;
      const phase = this._snapshot.phase;
      if (phase === "idle" || phase === "live") return;
      // Supersede the stranded flow so its in-flight await resolves into a
      // gen-mismatch bail instead of patching stale state back in.
      this._launchGen++;
      this._cancelResumeSpawnWait?.();
      this._hasAutoLaunched = false;
      this._isLaunching = false;
      // The gen-check above proves we still own `_pendingSessionId`, so a
      // post-provision hang doesn't strand the minted bearer. Revoke it
      // before resetting — otherwise the token outlives the launch forever.
      this._revokePendingSession();
      this._resetPhase();
      this._surfaceLaunchError(agentId, "spawn-failed");
    }, this.LAUNCH_WATCHDOG_MS);
  }

  private _clearLaunchWatchdog(): void {
    if (this._launchWatchdogTimer) {
      clearTimeout(this._launchWatchdogTimer);
      this._launchWatchdogTimer = null;
    }
  }

  /**
   * Route a launch failure to the least-restricted surface that conveys it.
   * When the panel is open, the failure becomes an inline banner the user can
   * retry from in place; when it's closed, we fall back to a toast so the
   * failure isn't lost. The MCP failure kinds keep the settings-routing toast
   * (a real recovery action); everything else uses the plain launch-failed
   * toast.
   */
  private _surfaceLaunchError(agentId: string, kind: LaunchErrorKind): void {
    this._launchNotifications.surfaceLaunchError(agentId, kind);
  }

  /** Dismiss the ambient outcome pip (#10018). User-driven click-to-clear. */
  dismissOutcomeAlert(): void {
    this._mcpTracker.dismissOutcomeAlert();
  }

  /** Clear the live activity strip (e.g. on session teardown). */
  clearMcpActivity(): void {
    this._mcpTracker.clearActivity();
  }

  private _patch(partial: Partial<HelpSessionSnapshot>): void {
    // Spread-merge first, then structurally compare per-field. Reusing the
    // same snapshot reference when nothing changed keeps Object.is stable
    // for useSyncExternalStore.
    const next: HelpSessionSnapshot = { ...this._snapshot, ...partial };
    if (
      next.phase === this._snapshot.phase &&
      next.showResumeBanner === this._snapshot.showResumeBanner &&
      next.assistantVersionTooOld === this._snapshot.assistantVersionTooOld &&
      next.tierMismatch === this._snapshot.tierMismatch &&
      next.isApprovingTier === this._snapshot.isApprovingTier &&
      next.isCheckingVersion === this._snapshot.isCheckingVersion &&
      next.launchError === this._snapshot.launchError &&
      next.mcpActivity === this._snapshot.mcpActivity &&
      next.sessionRevoked === this._snapshot.sessionRevoked &&
      next.activeGrants === this._snapshot.activeGrants &&
      next.grantEnded === this._snapshot.grantEnded &&
      next.revokingGrantKeys === this._snapshot.revokingGrantKeys &&
      next.outcomeAlert === this._snapshot.outcomeAlert
    ) {
      return;
    }
    this._snapshot = Object.freeze(next);
    for (const listener of this._listeners) {
      try {
        listener();
      } catch (err) {
        logError("HelpSessionController: listener threw", err);
      }
    }
  }

  private _revokePendingSession(): void {
    const pending = this._pendingSessionId;
    if (pending) {
      this._pendingSessionId = null;
      revokeHelpSession(pending);
    }
  }

  /**
   * Called from every stale-gen early return inside the async launch flow.
   * Cleans up the local synchronous reservation (reservedId paths) and
   * revokes the provisioned session token (provision-succeeded paths)
   * before the method exits, so neither a phantom `terminalId` nor a
   * minted-but-orphaned session token survives the abort. Removing a
   * spawned panel after a stale dispatch is the caller's responsibility
   * — it has the result in scope.
   */
  private _abandonInFlightLaunch(
    reservedId: string | null,
    session: HelpSessionRef | null,
    options: { resetAutoLaunch: boolean }
  ): void {
    if (reservedId) {
      // Clear the reservation only if the store still points at our slot.
      // Another launch may have already taken over and overwritten it.
      if (this._pendingNewTerminalId === reservedId) {
        this._pendingNewTerminalId = null;
        if (this._slotState().terminalId === reservedId) {
          useHelpPanelStore.getState().clearTerminal(this.slot);
        }
      }
    }
    if (session) {
      revokeHelpSession(session.sessionId);
      if (this._pendingSessionId === session.sessionId) {
        this._pendingSessionId = null;
      }
    }
    if (options.resetAutoLaunch) {
      this._hasAutoLaunched = false;
    }
  }

  private _maybeAutoLaunch(inputs: HelpSessionInputs): void {
    // Consent gate first (#10699): with no explicit opt-in, opening the panel
    // must never start a billed session. Placed ahead of the visibility check
    // so a visibilityEpoch re-arm can't bypass consent on a restore.
    if (!inputs.autoLaunchEnabled || this._autoLaunchDeferredToNextOpen) return;
    // A picked conversation or agent owns this lane — queued, in flight, or
    // failed and waiting on Retry. A blank session must not take its place.
    if (this._queuedLaunch || this._lastResumeTarget || this._lastPinnedAgentId) return;
    // Nor a named Resume whose Retry or version gate is still on screen; once
    // that's dismissed, answered or gone, the lane auto-starts as usual.
    if (
      this._lastVacantOnly &&
      !this._lastVacantFresh &&
      this._lastExpectKept &&
      (this._snapshot.launchError || this._snapshot.assistantVersionTooOld)
    ) {
      return;
    }
    if (typeof document !== "undefined" && document.hidden) return;
    if (!inputs.isOpen) return;
    if (!inputs.isReadyToLaunch) return;
    if (!inputs.currentProject) return;
    if (inputs.terminalId) return;
    if (this._hasAutoLaunched) return;

    // A lane holding a captured conversation wakes on the agent that had it
    // (#13442): a tab started on another agent and then hibernated is still
    // that agent's tab, and launching the default there would miss the resume
    // and start a stranger's conversation in its place. An agent the user just
    // picked in Settings for this lane still wins.
    const helpState = useHelpPanelStore.getState();
    const captured =
      helpState.hibernateSessions[assistantSlotKey(inputs.currentProject.id, this.slot)]?.agentId;
    if (
      captured &&
      captured !== inputs.preferredAgentId &&
      !helpState.agentSwitchRequest &&
      inputs.supportedInstalledAgentIds.includes(captured)
    ) {
      this._hasAutoLaunched = true;
      this.launch({
        agentId: captured,
        isAutoLaunch: true,
        replaceExisting: true,
        wakeCaptured: true,
      });
      return;
    }

    if (inputs.preferredAgentId) {
      this._hasAutoLaunched = true;
      // Route through launch() like the sole-installed-agent path below, so the
      // re-entrancy guard (_isLaunching/_isLaunchingGen) and FSM live in one
      // place. `preferredAgentLaunch` arms the stale-agent guards that abandon
      // and re-evaluate if the preference changes mid-flight (#10703).
      this.launch({
        agentId: inputs.preferredAgentId,
        isAutoLaunch: true,
        preferredAgentLaunch: true,
        replaceExisting: true,
      });
      return;
    }

    if (inputs.supportedInstalledAgentIds.length === 1) {
      const onlyAgentId = inputs.supportedInstalledAgentIds[0];
      if (!onlyAgentId) return;
      this._hasAutoLaunched = true;
      this.launch({
        agentId: onlyAgentId,
        isAutoLaunch: true,
        replaceExisting: true,
      });
    }
  }

  /** End a launch whose preset can't be had, with nothing started in its place (#18600). */
  private _refuseForPreset(
    agentId: string,
    reservedId: string | null,
    session: HelpSessionRef | null,
    refusal: { reason: AssistantPresetRefusal; recorded: boolean }
  ): void {
    this._abandonInFlightLaunch(reservedId, session, {
      resetAutoLaunch: false,
    });
    this._surfaceLaunchError(
      agentId,
      refusal.reason === "unread"
        ? "spawn-failed"
        : refusal.recorded
          ? "conversation-preset-missing"
          : "preset-missing"
    );
  }

  private async _spawnResumed(
    launchAgentId: string,
    hibernated: { sessionId: string; cwd: string },
    session: HelpSessionRef | null,
    folderPath: string,
    launchProject: HelpProjectRef,
    gen: number,
    exact = false,
    /** What the conversation ran on (#18600); absent for one from before that was kept. */
    ranOn?: Partial<ConversationLaunchPreset>
  ): Promise<ResumeSpawnResult | "preset-unavailable" | null> {
    // Recovery is by exact id only (#13205). Every lane of a project shares
    // one session directory, so "the latest conversation in this cwd" can be a
    // sibling lane's — or one a lane before a restart left behind — and
    // resuming someone else's transcript into this tab is worse than starting
    // fresh. An entry without an id (a Codex lane never captured) starts fresh.
    if (hibernated.sessionId.length === 0) return null;

    // Bind the resumed session's project identity to the project captured at
    // launch, not live store state — otherwise a project switch mid-resume
    // could make cwd (the captured project) and DAINTREE_PROJECT_ID disagree.
    // Mirrors the fresh-launch path, which passes `launchProject.id`.
    const helpEnv = buildHelpEnv(session, launchProject.id, launchAgentId);
    const customLaunchFlags = await loadCustomLaunchFlags(launchAgentId);
    const onBackend = Boolean(ranOn?.presetId || ranOn?.accountId);
    // A conversation with a backend to go back to is never traded for a fresh one.
    const notResumed = onBackend ? "preset-unavailable" : null;
    // Loaded for a resume that has a preset to go back to, never with the panel.
    const plan = ranOn
      ? await (
          await import("./recordedResumePlan")
        ).planRecordedResume(launchAgentId, ranOn, helpEnv, customLaunchFlags, launchProject.id)
      : undefined;
    if (plan === null) return "preset-unavailable";
    const launchFlags = withResumeDisplayChoices(
      plan?.launchFlags ?? customLaunchFlags,
      launchAgentId
    );
    const flags = launchFlags.length > 0 ? launchFlags : undefined;
    const env = plan ? plan.env : helpEnv;

    // Resume in the session dir that owns the agent's config files.
    const cwd = session?.sessionPath ?? hibernated.cwd ?? folderPath;

    const command = buildResumeCommand(
      launchAgentId,
      hibernated.sessionId,
      flags,
      await resolveCurrentAgentLaunchBaseCommand(launchAgentId)
    );
    if (!command) return notResumed;
    // Superseded while the plan was made: nothing may reach the host.
    if (gen !== this._launchGen) return null;
    // One with a backend to go back to isn't resumed until the host has it on
    // that backend: the host refuses any other, with the conversation kept.
    const host = exact || onBackend ? listenForHostSpawnAnswers() : null;
    try {
      const newId = await usePanelStore.getState().addPanel({
        kind: "terminal",
        launchAgentId,
        command,
        cwd,
        location: "overlay",
        excludeFromPersistence: true,
        removeOnExit: true,
        // Carried to the spawn so main re-records it as the lane's pointer, and a
        // lane resumed once stays recoverable the next time (#13205).
        agentSessionId: hibernated.sessionId,
        // The screen promised this conversation: main refuses one it can't find
        // rather than starting a blank one under its id.
        ...(exact && { exactResume: true as const }),
        ...(env && { env }),
        ...(flags && { agentLaunchFlags: flags }),
        ...(plan?.preset && {
          agentPresetId: plan.preset.id,
          agentPresetColor: plan.preset.color,
          agentPresetSource: plan.presetSource,
          agentLauncherPresetId: presetLauncherId(plan.preset),
        }),
        ...(plan?.account && { agentAccountId: plan.account.id }),
      });
      if (!newId) return notResumed;
      // `addPanel` answers once the spawn is queued. A named pause isn't resumed
      // until main has taken it and the PTY host has started it: a refusal (its
      // transcript is gone, or the host couldn't start it) would otherwise read
      // as the agent exiting, closing the panel without a word, or leave a blank
      // pane under the resumed banner, with this window holding the lane's claim.
      if (host) {
        let cancel: (() => void) | null = null;
        const refused = await spawnRefused(newId, host, (fn) => {
          cancel = fn;
          // A launch superseded while it got here ends at once, and never takes
          // the cancel from the launch that replaced it.
          if (gen === this._launchGen) this._cancelResumeSpawnWait = fn;
          else fn();
        });
        if (this._cancelResumeSpawnWait === cancel) this._cancelResumeSpawnWait = null;
        if (refused) {
          usePanelStore.getState().removePanel(newId);
          return notResumed;
        }
      }
      return { panelId: newId };
    } finally {
      host?.dispose();
    }
  }

  /**
   * Take over this lane's assistant if it is still running on the host with
   * no view of its own (#13360), and bind it to the lane as a pane on the
   * existing PTY: nothing is spawned or provisioned, and the conversation
   * never stopped, so there is no resume to announce.
   *
   * - `bound`: the lane now shows the running assistant.
   * - `occupied`: another view has it, or whether it does couldn't be told.
   * - `absent`: nothing runs in the lane; launch as usual.
   * - `stale`: this launch was superseded meanwhile. The assistant keeps
   *   running, pinned to this view, and the next launch here takes it again.
   */
  private async _adoptRunningLane(
    gen: number,
    launchProject: HelpProjectRef
  ): Promise<"bound" | "occupied" | "absent" | "stale"> {
    const adopt = window.electron.help.adoptDetachedSession;
    if (!adopt) return "absent";
    let result: HelpAdoptResult | null;
    try {
      result = await adopt(launchProject.id, this.slot);
    } catch (err) {
      logError("HelpPanel: couldn't ask the host for a running assistant", err);
      return "occupied";
    }
    if (gen !== this._launchGen) return "stale";
    if (!result || result.status === "absent") return "absent";
    if (result.status === "occupied") return "occupied";

    const lane = result.lane;
    const agentState = coerceAgentState(lane.agentState);
    const geometry =
      lane.cols !== null && lane.rows !== null ? { cols: lane.cols, rows: lane.rows } : undefined;
    // Every launch taking this PTY over commits the same pane. A superseded
    // one may only remove it once no other is still committing it.
    const terminalId = lane.terminalId;
    this._adoptingTerminals.set(terminalId, (this._adoptingTerminals.get(terminalId) ?? 0) + 1);
    let panelId: string | null;
    try {
      panelId = await usePanelStore.getState().addPanel({
        kind: "terminal",
        existingId: lane.terminalId,
        launchAgentId: lane.agentId,
        cwd: lane.cwd ?? launchProject.path,
        ...(lane.title ? { title: lane.title } : {}),
        location: "overlay",
        excludeFromPersistence: true,
        removeOnExit: true,
        // Already running on the host, so the cap that gates new spawns doesn't apply.
        bypassLimits: true,
        agentState,
        waitingReason:
          agentState === "waiting" ? coerceWaitingReason(lane.waitingReason) : undefined,
        lastStateChange: lane.lastStateChange ?? undefined,
        ...(lane.agentPresetId ? { agentPresetId: lane.agentPresetId } : {}),
        ...(geometry ? { initialTerminalGeometry: geometry } : {}),
      });
    } finally {
      const pending = (this._adoptingTerminals.get(terminalId) ?? 1) - 1;
      if (pending > 0) this._adoptingTerminals.set(terminalId, pending);
      else this._adoptingTerminals.delete(terminalId);
    }
    if (gen !== this._launchGen) {
      // Only this view's pane goes, and only once no launch is still committing
      // it or has bound it: the process is the host's, and still the lane's.
      const boundNow = useHelpPanelStore.getState().sessions[this.slot]?.terminalId;
      if (panelId && !this._adoptingTerminals.has(terminalId) && boundNow !== panelId) {
        usePanelStore.getState().removePanel(panelId, { backendAlreadyClosed: true });
      }
      return "stale";
    }
    if (!panelId || !usePanelStore.getState().panelsById[panelId]) return "stale";

    const store = useHelpPanelStore.getState();
    store.clearHibernateSession(launchProject.id, this.slot);
    store.setTerminal(this.slot, panelId, lane.agentId, lane.sessionId);
    // A running conversation has history to lose: marked as such, a preferred
    // agent that differs from the one taken over asks before replacing it
    // rather than switching on its own.
    store.markConversationStarted(this.slot);
    this._patch({ phase: "live" });
    window.electron.help.markTerminal(panelId).catch((err) => {
      logError("Failed to mark help terminal", err);
    });
    // A pane on a running PTY starts with only what it prints next; the screen
    // it already drew comes from the host's snapshot, as for any restored pane.
    void loadTerminalService()
      .then((service) => service.fetchAndRestore(panelId))
      .catch((err: unknown) => logError("Failed to restore the taken-over assistant", err));
    return "bound";
  }

  private async _executeLaunch(
    gen: number,
    options: HelpLaunchOptions,
    launchProject: HelpProjectRef,
    launchContext?: ActionContext
  ): Promise<void> {
    const launchAgentId = options.agentId;
    const reservedId = options.requestedId ?? null;
    const resetAutoLaunch = options.isAutoLaunch === true;
    // A Resume of the stopped conversation the screen named: vacant-only, naming
    // it, and not a reserved fresh start.
    const namedPause = !reservedId && options.vacantOnly === true ? options.expectKept : undefined;
    let session: HelpSessionRef | null = null;
    // The finally drops the phase back to idle on a non-success exit that's
    // still the current generation, so the loading skeleton never sticks.
    let reached = false;
    // Set by the preferred-agent stale guard when the preference changed
    // mid-flight: the re-launch for the now-current agent must run AFTER the
    // finally releases `_isLaunching`, or launch()'s re-entrancy guard would
    // see this generation still holding it and silently drop the relaunch
    // (#10703) — leaving `_hasAutoLaunched` stuck and blocking all auto-launch.
    let pendingReEval: HelpSessionInputs | null = null;
    // The lane claim this launch has taken on main but not yet used, with the
    // claim id that authorizes releasing it. A held claim stops every other
    // view resuming the lane, so every abort downstream of a successful take —
    // five separate early returns plus any provisioning failure or throw —
    // must release it (#11477). One variable released from the `finally`
    // covers them all, including early returns added later. Cleared only where
    // the claim is genuinely spent: a resumed session that survived its
    // post-spawn checks, whose spawn main records as the lane's pointer.
    // `mirrored` records whether this take also reached the renderer's durable
    // `hibernateSessions` slot, so the release only drops that mirror when it
    // is genuinely ours — the bails below fire before it is ever written.
    let unreleasedHibernation: {
      projectId: string;
      claimId: string;
      mirrored: boolean;
    } | null = null;
    // Whether this launch took the lane's pointer from main, rather than only
    // finding a local copy of it.
    let claimedFromMain = false;
    // Clear any prior failure banner up front so a retry immediately drops the
    // stale error while the new attempt is in flight.
    this._patch({ launchError: null });
    this._armLaunchWatchdog(gen, launchAgentId);
    try {
      // reservedId paths (newSession/runAnyway) skip the version gate, so they
      // open straight at "provisioning"; the empty-state flow, and a paused
      // lane's restart, start at the version probe.
      const checksVersion = !reservedId || options.checkVersion === true;
      this._patch({ phase: checksVersion ? "version-checking" : "provisioning" });
      const folderPathRequest = Promise.resolve(window.electron.help.getFolderPath());
      // Settled below unless the take-over binds first; never left unhandled.
      folderPathRequest.catch(() => undefined);

      // #13360: a host assistant outlives the view that launched it. Before
      // anything here can displace it — the version probe, a resume claim,
      // provisioning — ask whether this lane's assistant is still running, and
      // show it instead of launching. Replacing launches (new session, run
      // anyway, a starter prompt, a picked conversation) don't ask: displacing
      // it is what they are for.
      // A named pause doesn't either: the screen saw that conversation stopped,
      // so a run there now is someone else's, and vacant-only provisioning
      // refuses it rather than this launch taking it over.
      const asksAdoption =
        !reservedId && !options.seedPrompt && !options.resumeTarget && !namedPause;
      if (asksAdoption) {
        const adoption = await this._adoptRunningLane(gen, launchProject);
        if (adoption === "bound") {
          reached = true;
          return;
        }
        if (adoption === "stale") {
          this._abandonInFlightLaunch(reservedId, session, { resetAutoLaunch });
          return;
        }
        // Provisioning over an occupied lane displaces the running assistant
        // (#7509). Only a launch the user asked for may do that; one that only
        // restores (#10819), or starts itself (#10699), stands down. A spent
        // auto-launch stays spent, or every input sync would ask again.
        if (adoption === "occupied" && (options.resumeOnly || options.isAutoLaunch)) {
          this._abandonInFlightLaunch(reservedId, session, { resetAutoLaunch: false });
          return;
        }
      }

      const folderPath = await folderPathRequest;
      if (gen !== this._launchGen) {
        this._abandonInFlightLaunch(reservedId, session, { resetAutoLaunch });
        return;
      }

      // Empty-state launch (no reservedId) treats a null folder as a
      // hard fail. New-session and run-anyway already have a live
      // terminal context so the folder path isn't strictly required.
      if (!reservedId && !folderPath) {
        if (options.isAutoLaunch) this._hasAutoLaunched = false;
        this._surfaceLaunchError(launchAgentId, "folder-unavailable");
        return;
      }

      // Version gate runs BEFORE provisionHelpSession so we don't mint a
      // session token we'd immediately discard. Skipped for the
      // "requestedId" paths (newSession/runAnyway) because those are
      // triggered from a live terminal where the version was already
      // accepted on the initial launch — unless a paused lane asked for it.
      if (checksVersion) {
        const launchAgentName = getAgentConfig(launchAgentId)?.name ?? launchAgentId;
        const versionBlock = await checkAssistantVersion(
          launchAgentId,
          launchAgentName,
          this._versionGate.hasBlockedThisSession
        );
        if (gen !== this._launchGen) {
          this._abandonInFlightLaunch(reservedId, session, { resetAutoLaunch });
          return;
        }
        if (versionBlock) {
          // Stale-agent guard (preferred-agent auto-launch only): skip the
          // block if the user changed preferredAgentId while the probe was in
          // flight — the new agent's empty state shouldn't be covered by an
          // "Update X" message that no longer applies.
          if (
            options.preferredAgentLaunch === true &&
            useHelpPanelStore.getState().preferredAgentId !== launchAgentId
          ) {
            this._hasAutoLaunched = false;
            return;
          }
          this._hasAutoLaunched = false;
          this._versionGate.setHasBlockedThisSession(true);
          // A reserved launch already holds the lane's terminal slot; the gate
          // only shows over a lane that has none.
          this._abandonInFlightLaunch(reservedId, session, { resetAutoLaunch: false });
          this._patch({ assistantVersionTooOld: versionBlock });
          return;
        }
        this._versionGate.setHasBlockedThisSession(false);
        this._patch({ assistantVersionTooOld: null, phase: "provisioning" });
      }

      // The lane can start running while the version probe is out: a schedule's
      // run, or a lane an update restart brings back (#16753). A launch that only
      // restores or starts itself asks again rather than displace it.
      if (asksAdoption && (options.resumeOnly || options.isAutoLaunch)) {
        const adoption = await this._adoptRunningLane(gen, launchProject);
        if (adoption === "bound") {
          reached = true;
          return;
        }
        if (adoption === "stale") {
          this._abandonInFlightLaunch(reservedId, session, { resetAutoLaunch });
          return;
        }
        if (adoption === "occupied") {
          this._abandonInFlightLaunch(reservedId, session, { resetAutoLaunch: false });
          return;
        }
      }

      // #10819: resume-only intent must claim the pending-hibernation entry
      // BEFORE provisioning. `provisionHelpSession` calls `displacePriorSessions`
      // in main, which revokes/kills the project's existing assistant backend. In
      // a multi-window cold-restore race, both windows would provision (and so
      // displace each other) before reaching the `resumeOnly` abort below, leaving
      // both with no live backend. The atomic `takePendingHibernation` is the
      // single-winner gate: a null take (lost the race, or nothing captured) or an
      // agentId mismatch aborts before any displacement. The seeded local-store
      // entry then drives the normal resume block; `_seedHibernateFromMain` is
      // skipped for this path since the take already happened.
      if (options.resumeOnly && !reservedId && !options.seedPrompt) {
        let earlyPending: {
          agentId: string;
          agentSessionId: string;
          cwd: string;
          claimId: string;
        } | null = null;
        try {
          earlyPending = await window.electron.help.takePendingHibernation(
            launchProject.id,
            this.slot
          );
        } catch (err) {
          logError("HelpPanel: resumeOnly early hibernation take failed", err);
        }
        // From here on this launch holds the lane's claim, and the `finally` is
        // what releases it (#11477).
        if (earlyPending) {
          unreleasedHibernation = {
            projectId: launchProject.id,
            claimId: earlyPending.claimId,
            // Not seeded yet — the two bails below return before the store
            // write, and a release from there must not touch the slot.
            mirrored: false,
          };
        }
        if (gen !== this._launchGen) {
          this._abandonInFlightLaunch(reservedId, session, { resetAutoLaunch });
          return;
        }
        if (!earlyPending || earlyPending.agentId !== launchAgentId) {
          this._abandonInFlightLaunch(reservedId, session, { resetAutoLaunch });
          return;
        }
        useHelpPanelStore.getState().setHibernateSession(launchProject.id, this.slot, {
          sessionId: earlyPending.agentSessionId,
          cwd: earlyPending.cwd,
          agentId: earlyPending.agentId,
        });
        if (unreleasedHibernation) unreleasedHibernation.mirrored = true;
      }

      const outcome = await provisionHelpSession(
        launchProject,
        launchAgentId,
        launchContext,
        this.slot,
        options.vacantOnly === true,
        options.vacantOnly === true ? options.expectKept : undefined
      );
      if (gen !== this._launchGen) {
        if (outcome.ok) session = outcome.session;
        this._abandonInFlightLaunch(reservedId, session, { resetAutoLaunch });
        return;
      }
      if (!outcome.ok) {
        if (reservedId) {
          this._pendingNewTerminalId = null;
          // Another launch bound its session here while this one waited, which
          // is why main refused it (#18140): that session stays, and this
          // launch offers no Retry over it.
          if (this._slotState().terminalId !== reservedId) {
            this._dropSupersededLaunch();
            return;
          }
          useHelpPanelStore.getState().clearTerminal(this.slot);
        } else {
          this._hasAutoLaunched = false;
        }
        this._surfaceLaunchError(launchAgentId, provisionFailureKind(outcome.code));
        return;
      }
      session = outcome.session;
      if (!reservedId) {
        this._pendingSessionId = session.sessionId;
      }
      this._patch({ phase: "launching" });
      // The session dir owns the agent's .mcp.json / settings.
      const cwd = session.sessionPath;
      const env = buildHelpEnv(session, launchProject.id, launchAgentId);

      // Resume path applies only to the empty-state select-agent flow.
      // newSession/runAnyway explicitly discard prior sessions.
      if (!reservedId && !options.seedPrompt) {
        // Seed hibernate from main's pending-hibernation store so an
        // eviction-captured entry is available to the lookup below. The
        // helper checks `gen` after its IPC await so a superseded launch
        // doesn't write a stale entry back into helpPanelStore.
        //
        // #10819: the `resumeOnly` path already performed the atomic
        // `takePendingHibernation` before provisioning and seeded the local
        // store from it, so re-seeding here is skipped — a second take would
        // only re-claim what this launch already holds. A picked conversation
        // (`resumeTarget`) replaces the lane's pointer instead of resuming it.
        if (!options.resumeOnly && !options.resumeTarget) {
          const seeded = await this._hibernationManager.seedFromMain(
            launchProject.id,
            gen,
            session.token
          );
          claimedFromMain = seeded.status === "seeded";
          // "released" already handed it back inside seedFromMain (it saw the
          // stale gen first); only a live seed leaves this launch owning it.
          if (seeded.status === "seeded") {
            // The mirror is ours only when the seed wrote it; a kept local
            // capture predates this launch and must survive its abort.
            unreleasedHibernation = {
              projectId: launchProject.id,
              claimId: seeded.claimId,
              mirrored: seeded.mirrored,
            };
          }
          if (gen !== this._launchGen) {
            this._abandonInFlightLaunch(reservedId, session, { resetAutoLaunch });
            return;
          }
        }
        const resumeTarget = options.resumeTarget;
        const hibernated = resumeTarget
          ? // No cwd: an exact id isn't bound to one, and the resume runs in the
            // session directory provisioning just returned.
            { sessionId: resumeTarget.sessionId, cwd: "", agentId: launchAgentId }
          : useHelpPanelStore.getState().hibernateSessions[
              assistantSlotKey(launchProject.id, this.slot)
            ];
        // Main may have held a newer capture for another agent, which seeding
        // just mirrored here. Starting the woken agent fresh would bury it, so
        // stand down: the lane's empty state offers to resume what main kept.
        if (options.wakeCaptured && hibernated?.agentId !== launchAgentId) {
          this._abandonInFlightLaunch(reservedId, session, { resetAutoLaunch: false });
          return;
        }
        // A named pause resumes only the conversation it names, and only from
        // main's claim: a local copy left after another window took or dropped
        // the pointer isn't the lane's any more.
        const resumable =
          !namedPause ||
          (claimedFromMain &&
            hibernated?.agentId === namedPause.agentId &&
            hibernated.sessionId === namedPause.agentSessionId);
        if (hibernated && hibernated.agentId === launchAgentId && folderPath && resumable) {
          const ranOn =
            hibernated.sessionId.length > 0
              ? await askLaunchPreset(launchProject.id, session.token, hibernated.sessionId)
              : null;
          if (gen !== this._launchGen) {
            this._abandonInFlightLaunch(reservedId, session, {
              resetAutoLaunch,
            });
            return;
          }
          // Never a fresh start in its place, and never another backend: the
          // conversation stays kept for when what it ran on is back (#18600).
          if (ranOn?.status === "refused") {
            this._refuseForPreset(launchAgentId, reservedId, session, ranOn);
            return;
          }
          const resumed = await this._spawnResumed(
            launchAgentId,
            hibernated,
            session,
            folderPath,
            launchProject,
            gen,
            namedPause !== undefined,
            ranOn?.recorded ? ranOn : undefined
          );
          if (gen !== this._launchGen) {
            if (resumed && resumed !== "preset-unavailable") {
              usePanelStore.getState().removePanel(resumed.panelId);
            }
            this._abandonInFlightLaunch(reservedId, session, { resetAutoLaunch });
            return;
          }
          if (resumed === "preset-unavailable") {
            this._refuseForPreset(launchAgentId, reservedId, session, {
              reason: "unread",
              recorded: true,
            });
            return;
          }
          if (resumed) {
            const expectedSessionId = session.sessionId;
            if (this._pendingSessionId !== expectedSessionId) {
              usePanelStore.getState().removePanel(resumed.panelId);
              return;
            }
            // The claim is now genuinely spent: the resumed session survived
            // both post-spawn checks and is about to go live. Every other exit
            // from here leaves the marker set so the `finally` releases it.
            unreleasedHibernation = null;
            this._lastResumeTarget = undefined;
            this._lastExpectKept = undefined;
            this._lastPinnedAgentId = null;
            this._lastPinnedSeedPrompt = undefined;
            useHelpPanelStore.getState().clearHibernateSession(launchProject.id, this.slot);
            // A picked conversation needs no cleanup on main: its spawn carries
            // `agentSessionId`, which main records as the lane's pointer in
            // place of whatever the lane held (#13205).
            useHelpPanelStore
              .getState()
              .setTerminal(this.slot, resumed.panelId, launchAgentId, session.sessionId);
            // A resumed conversation has history from its first frame. Left to
            // the on-screen activity latch, a lane resumed in the background
            // that settles idle would read as never used, and closing it would
            // offer no way back.
            useHelpPanelStore.getState().markConversationStarted(this.slot);
            this._pendingSessionId = null;
            window.electron.help.markTerminal(resumed.panelId).catch((err) => {
              logError("Failed to mark help terminal", err);
            });
            reached = true;
            this._patch({ phase: "live" });
            this._patch({ showResumeBanner: true });
            this._launchNotifications.armResumeBannerAutoDismiss();
            return;
          }
          // A picked conversation that couldn't be resumed leaves the lane's
          // own captured entry alone — the pick never consumed it.
          if (!resumeTarget) {
            useHelpPanelStore.getState().clearHibernateSession(launchProject.id, this.slot);
          }
        }
      }

      // A picked conversation is resumed or nothing: starting a blank session
      // in its place would answer "open this conversation" with a different one.
      // A Resume of the named pause means that conversation or nothing: with it
      // gone (forgotten in another window, or claimed there) it never becomes a
      // blank session, from the click, a Retry or a released gate.
      if (options.resumeTarget || namedPause) {
        this._abandonInFlightLaunch(reservedId, session, { resetAutoLaunch });
        this._surfaceLaunchError(launchAgentId, "spawn-failed");
        return;
      }

      // #10815: resume-only intent (cold switch-back / cross-window auto-resume).
      // The resume block above returns on a successful resume; reaching here means
      // there was nothing to resume — no captured entry, an agentId mismatch, a
      // missing folder, or another window won the atomic `takePendingHibernation`.
      // NEVER fall through to a fresh `agent.launch`: that would displace a backend
      // another window just resumed (single-backend invariant + HelpSessionService
      // revoke) or replace the user's conversation with a blank session. Release
      // the provisioned session and bail silently — the finally resets the phase,
      // and no `_surfaceLaunchError` fires (this is an expected no-op, not a
      // failure the user should see).
      if (options.resumeOnly) {
        this._abandonInFlightLaunch(reservedId, session, { resetAutoLaunch });
        return;
      }

      // Fresh launches dispatch through the agent launcher, whose flag
      // generation already applies the decorations choice — adding it here
      // too would double the pair. Only the resume path (which builds its own
      // command) needs `withResumeDisplayChoices`.
      const customLaunchFlags = await loadCustomLaunchFlags(launchAgentId);
      if (gen !== this._launchGen) {
        this._abandonInFlightLaunch(reservedId, session, { resetAutoLaunch });
        return;
      }

      const runsOn = await askLaunchPreset(launchProject.id, session.token);
      if (gen !== this._launchGen) {
        this._abandonInFlightLaunch(reservedId, session, { resetAutoLaunch });
        return;
      }
      if (runsOn.status === "refused") {
        this._refuseForPreset(launchAgentId, reservedId, session, runsOn);
        return;
      }

      // The launcher falls back for a preset it can't find, and clears it as the
      // workers' default too, so a view trailing the host never gets that far.
      if (runsOn.presetId) {
        const { viewHoldsPreset } = await import("./recordedResumePlan");
        const held = await viewHoldsPreset(launchAgentId, runsOn, launchProject.id);
        if (gen !== this._launchGen) {
          this._abandonInFlightLaunch(reservedId, session, { resetAutoLaunch });
          return;
        }
        if (!held) {
          this._refuseForPreset(launchAgentId, reservedId, session, {
            reason: "unread",
            recorded: false,
          });
          return;
        }
      }

      const dispatchArgs: Record<string, unknown> = {
        agentId: launchAgentId,
        location: "overlay",
        cwd,
        excludeFromPersistence: true,
        removeOnExit: true,
      };
      if (env) dispatchArgs.env = env;
      // `null` is no preset; absent, the launcher settles the agent's default.
      if (runsOn.presetId !== undefined) dispatchArgs.presetId = runsOn.presetId;
      if (runsOn.accountId !== undefined) dispatchArgs.accountId = runsOn.accountId;
      if (customLaunchFlags.length > 0) dispatchArgs.agentLaunchFlags = customLaunchFlags;
      if (options.seedPrompt) dispatchArgs.prompt = options.seedPrompt;
      if (reservedId) dispatchArgs.requestedId = reservedId;
      if (options.activateDock) dispatchArgs.activateDockOnCreate = true;
      if (options.force) dispatchArgs.force = true;

      const result = await actionService.dispatch<{ terminalId: string | null }>(
        "agent.launch",
        dispatchArgs,
        { source: "user" }
      );
      if (gen !== this._launchGen) {
        if (result.ok && result.result?.terminalId) {
          usePanelStore.getState().removePanel(result.result.terminalId);
        }
        this._abandonInFlightLaunch(reservedId, session, { resetAutoLaunch });
        return;
      }

      // Stale-launch guard (preferred-agent auto-launch only): if the user
      // changed preferredAgentId while the IPC was in flight, drop the result
      // and clean up the spawned panel rather than reviving a stale terminal,
      // then re-evaluate against the now-current preference. Read it straight
      // from the store (not the possibly-stale `_lastInputs`) so the re-eval
      // launches the agent that actually superseded this one, never looping on
      // the old agent.
      if (options.preferredAgentLaunch === true) {
        const currentPreferred = useHelpPanelStore.getState().preferredAgentId;
        if (currentPreferred !== launchAgentId) {
          if (result.ok && result.result?.terminalId) {
            usePanelStore.getState().removePanel(result.result.terminalId);
          }
          revokeHelpSession(session?.sessionId ?? null);
          if (this._pendingSessionId === session?.sessionId) {
            this._pendingSessionId = null;
          }
          this._hasAutoLaunched = false;
          // Defer the relaunch to the finally so it runs after `_isLaunching`
          // is released (see `pendingReEval`). Read preferredAgentId straight
          // from the store so the re-eval targets the agent that superseded
          // this one, never looping on the old agent.
          if (this._lastInputs) {
            pendingReEval = { ...this._lastInputs, preferredAgentId: currentPreferred };
          }
          return;
        }
      }

      if (!result.ok || !result.result?.terminalId) {
        if (reservedId) {
          this._pendingNewTerminalId = null;
          useHelpPanelStore.getState().clearTerminal(this.slot);
          revokeHelpSession(session?.sessionId ?? null);
          logError(
            options.force
              ? "Help run-anyway returned no terminal id"
              : "Help new-session returned no terminal id",
            { agentId: launchAgentId }
          );
        } else {
          this._hasAutoLaunched = false;
          revokeHelpSession(session?.sessionId ?? null);
          this._pendingSessionId = null;
          logError("Help launch failed", { agentId: launchAgentId, result });
        }
        this._surfaceLaunchError(launchAgentId, "spawn-failed");
        return;
      }

      const finalTerminalId = result.result.terminalId;
      if (reservedId) {
        this._pendingNewTerminalId = null;
        useHelpPanelStore
          .getState()
          .setTerminal(this.slot, finalTerminalId, launchAgentId, session?.sessionId ?? null);
      } else {
        // Stale-launch guard: handleClose may have revoked the pending
        // session while dispatch was in-flight. Drop the orphan terminal
        // rather than binding a panel to a revoked token.
        const expectedSessionId = session?.sessionId ?? null;
        if (expectedSessionId && this._pendingSessionId !== expectedSessionId) {
          usePanelStore.getState().removePanel(finalTerminalId);
          return;
        }
        useHelpPanelStore
          .getState()
          .setTerminal(this.slot, finalTerminalId, launchAgentId, session?.sessionId ?? null);
        this._pendingSessionId = null;
      }
      reached = true;
      this._lastPinnedAgentId = null;
      this._lastPinnedSeedPrompt = undefined;
      this._patch({ phase: "live" });
      window.electron.help.markTerminal(finalTerminalId).catch((err) => {
        logError("Failed to mark help terminal", err);
      });
    } catch (error) {
      // Revoking the orphaned session token is always safe — it's this flow's
      // own session regardless of supersession. Everything else mutates shared
      // launch state and must only run when THIS launch still owns the
      // generation: a stale rejection (the original hung IPC failing *after* a
      // reveal-reap, watchdog, or newer launch bumped the gen) would otherwise
      // clobber the successfully re-driven launch — a false error banner over a
      // recovered session, or `_hasAutoLaunched` cleared into a duplicate launch.
      const ownsGen = gen === this._launchGen;
      revokeHelpSession(session?.sessionId ?? null);
      if (reservedId) {
        if (ownsGen) {
          this._pendingNewTerminalId = null;
          useHelpPanelStore.getState().clearTerminal(this.slot);
        }
        logError(options.force ? "Help run-anyway failed" : "Help new-session failed", error);
      } else {
        if (ownsGen) {
          this._hasAutoLaunched = false;
          if (this._pendingSessionId === session?.sessionId) {
            this._pendingSessionId = null;
          }
        }
        logError("Help select-agent launch failed", error);
      }
      if (ownsGen) this._surfaceLaunchError(launchAgentId, "spawn-failed");
    } finally {
      // Hand back a resume token this launch took but never spent (#11477).
      // Unconditional on generation: the paths that abandon a launch are
      // dominated by stall reapers and StrictMode remounts, not by a user
      // discarding the conversation — and the discard-intent launches
      // (`newSession` / run-anyway) carry a `reservedId` or `seedPrompt` and so
      // never take at all. Main refuses the put-back if a newer capture landed
      // meanwhile, and a restored entry can only be resumed explicitly.
      // Fire-and-forget: the launch is already unwinding and must not block on
      // an IPC round-trip.
      if (unreleasedHibernation) {
        void this._hibernationManager.releaseToMain(
          unreleasedHibernation.projectId,
          unreleasedHibernation.claimId,
          reached ? "fresh-launch-unused" : "launch-abandoned",
          { clearMirror: unreleasedHibernation.mirrored }
        );
      }
      // Release the re-entrancy guard only if THIS launch() still owns it —
      // clearing it unconditionally let a stale unwind drop a newer launch's
      // guard and admit a concurrent third launch (#10693 review). A
      // non-launch() supersession (auto-launch bumping the gen) leaves the token
      // intact, so this owner still releases.
      if (this._isLaunchingGen === gen) this._isLaunching = false;
      // Watchdog + phase are owned by the current launch generation — a
      // superseding launch has already armed/reset its own.
      if (gen === this._launchGen) {
        this._clearLaunchWatchdog();
        if (!reached) this._resetPhase();
      }
      // Preference changed mid-flight: re-evaluate now that the guard is
      // released so the now-current preferred agent can auto-launch instead of
      // waiting on an incidental render to re-fire the effect.
      if (pendingReEval) this._maybeAutoLaunch(pendingReEval);
    }
  }
}
