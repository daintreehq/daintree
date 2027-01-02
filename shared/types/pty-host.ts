/**
 * Message protocol types for Pty Host IPC communication.
 *
 * This module defines the message format for communication between
 * the Main process (PtyClient) and the Pty Host (UtilityProcess).
 *
 * All types are serializable (no functions, no circular refs) for IPC transport.
 */

import type { PromptInputProvenance } from "../utils/terminalInputProvenance.js";
import type { HostLogEvent } from "./host-log.js";
import type { AgentState, AgentId, ApprovalKind, WaitingReason } from "./agent.js";
import type {
  PanelKind,
  TerminalFlowStatus,
  PanelTitleMode,
  TerminalFirstPrompt,
  ScheduledRunRef,
} from "./panel.js";
import type { ResourceProfile } from "./resourceProfile.js";
import type { PowerPolicyLevel } from "./powerPolicy.js";
import type { AgentConfig } from "../config/agentRegistry.js";
import type { AgentSessionRecord } from "./ipc/agentSessionHistory.js";
import type {
  AgentEndObservation,
  AgentFallbackTriggeredPayload,
  UpdateInstalledObservation,
} from "./ipc/agent.js";
import type { RequiredPluginToolStatus } from "./ipc/pluginAgentMcp.js";
import type { SemanticSearchMatch, TerminalInfoPayload } from "./ipc/terminal.js";
import type { WorkerResourceSnapshot } from "./workerGovernance.js";
import type { MemorySource } from "./memoryAccounting.js";
import type { SerializedTerminalSnapshot } from "./terminal.js";
import type { TerminalSubmissionRecord } from "./terminalSubmission.js";
import type { CodexLimitAnswer, CodexLimitQuery } from "./codexLimitReset.js";
import type { TerminalHandback } from "./handback.js";
import type { TerminalInputWriter, TerminalInputWritten } from "./terminalInputWriter.js";
import type {
  ClosedProcessKillResult,
  ClosedProcessKillTarget,
  HostProcessInventory,
} from "./processes.js";

export type { TerminalFlowStatus };

/**
 * Discriminator for the wire-level `agent-state-transition-dropped` event.
 * Lives in this file (rather than the schema) because it crosses the pty-host
 * wire protocol — every reason must be representable as a serializable
 * string. Mirrors `AgentStateTransitionDropReasonSchema` in
 * `electron/schemas/agent.ts`; keep the two in lockstep.
 *
 * Note: the bus event (`agent:state-transition-dropped` after the bridge)
 * is the source of truth for diagnostics — the `transition-result` wire
 * does NOT carry this discriminator; it only carries `success: boolean`.
 */
export type AgentStateTransitionDropReason =
  | "no-op"
  | "hysteresis"
  | "stale-session"
  | "schema-invalid";

/** Options for spawning a new PTY process (matches PtyManager interface) */
export interface PtyHostSpawnOptions {
  cwd: string;
  shell?: string;
  args?: string[];
  env?: Record<string, string>;
  /**
   * A plugin agent's manifest `env`, resolved in Main (#18449). The bottom of
   * the launch's own env: merged over the inherited environment and under
   * `env`, so every layer the user or Daintree set wins. Kept apart from `env`
   * so it never feeds a launch carrier built from `env` (a Windows launch
   * script, the MCP wiring) or the PTY pool's key and warm shells.
   */
  pluginLaunchEnv?: Record<string, string>;
  cols: number;
  rows: number;
  /**
   * Optional command submitted immediately after spawn. Used as detector seed
   * so toolbar-launched agents and command-launched processes enter the same
   * runtime identity path as typed shell commands.
   */
  command?: string;
  kind?: PanelKind;
  /**
   * Launch hint — the agent this terminal is being launched to run. NOT an
   * identity. Used only to key agent-specific settings (model, flags, session
   * resume) and to pick the right auto-inject command. See
   * `docs/architecture/terminal-identity.md`.
   */
  launchAgentId?: AgentId;
  /**
   * The plugin kind a PTY-backed plugin panel was opened as (#13213). Rides the
   * spawn cache so Main's lifecycle observer can tell a plugin's terminal from a
   * plain shell (#13814); the pty-host ignores it.
   */
  pluginPanelKindId?: string;
  title?: string;
  /** Title ownership rung at spawn — lets the backend skip its own default-title rewrites for pinned titles. */
  titleMode?: PanelTitleMode;
  projectId?: string;
  /**
   * Placed in no project on purpose, by a window that shows none (#17926), so
   * its cwd never makes it a project's as an unstamped record's can. Set by
   * PtyClient from a spawn whose projectId is null.
   */
  unplaced?: true;
  /** Whether to restore previous session content (default: true). Set to false on restart. */
  restore?: boolean;
  /** Whether to kill the PTY when the frontend disconnects (no terminal registry entry) */
  isEphemeral?: boolean;
  /**
   * This PTY backs the Daintree Assistant overlay rather than a grid pane.
   * Stamped by Main from a validated help token, or from the live help-session
   * binding when a restart respawns without one — never from a renderer field,
   * which would let any pane opt itself out of journaling.
   */
  isAssistantTerminal?: boolean;
  /** Process-level flags captured at launch time (e.g. --dangerously-skip-permissions) */
  agentLaunchFlags?: string[];
  /** Model ID selected at launch time for per-panel model selection */
  agentModelId?: string;
  /**
   * The scheduled run this terminal was launched for (#15977), named on the
   * session record captured when its agent ends.
   */
  scheduledRun?: ScheduledRunRef;
  /**
   * Session id already known at launch (#11782) — either minted by Daintree and
   * assigned via `resume.assignSessionIdArgs`, or the id this launch resumes.
   * Recorded on the terminal record as the PTY is created, so the conversation
   * stays addressable through teardowns that never get to run a capture: a
   * force quit, a crash, a SIGKILL, or a pty-host death.
   *
   * Absent for agents that still hand out their own id, whose only capture path
   * remains the `sessionIdPattern` scrape in `gracefulShutdown()`.
   */
  agentSessionId?: string;
  /** Worktree the terminal was spawned in; used when persisting agent session history */
  worktreeId?: string;
  /** Preset ID the agent was launched with (needed for fallback chain lookup on exit). */
  agentPresetId?: string;
  /** Preset brand color captured by the renderer for reconnect/orphan chrome recovery. */
  agentPresetColor?: string;
  /** Original user-selected preset ID; unchanged across fallback hops for revert UX. */
  originalAgentPresetId?: string;
  /** The account the launch runs on (#16040), named by a session the run captures (#18191). */
  agentAccountId?: string;
  /** The user's own preset whose launcher the agent runs through (#18595); the launch is refused once that is gone. */
  agentLauncherPresetId?: string;
  /**
   * That launcher as this spawn resolved it. `command` stays the agent's own,
   * so a replay that rebuilds its carrier puts the launcher back in front.
   */
  agentLauncher?: { executable: string; args: string[]; agentCommand: string };
  /** Fallback hops the pane has taken from its original preset (#17909: main reads the next one). */
  fallbackChainIndex?: number;
  /**
   * The run already has its first-prompt record, or launches with the prompt
   * that becomes it (#15521). Main reads it to stop offering the run's sends as
   * that record, and sets it on its tracked copy once one is recorded; the
   * pty-host ignores it.
   */
  hasFirstPrompt?: boolean;
  /**
   * Launch generation minted by Main's lifecycle ledger (see
   * `shared/utils/agentLifecycleLedger.ts`). Monotonic per terminal id;
   * a respawn after a pty-host crash mints a fresh generation. The pty-host
   * adopts it and echoes it on `agent-session-captured` so Main can dedupe
   * session journaling exactly-once per terminal incarnation.
   */
  launchGeneration?: number;
  /**
   * Command to type into the PTY immediately after spawn, for command launches
   * on shells that can't host a startup wrapper (`buildCommandLaunchShell`
   * returned null — fish, nushell, an unrecognized Windows shell). The wrapper
   * shells (zsh/bash/sh/pwsh/cmd) embed the launch command in `args`, but these
   * shells launch bare and the command is written in afterwards.
   *
   * Cached here so it rides `pendingSpawns` and is re-injected on every replay —
   * a pty-host crash respawn, a crash-budget migration, and the pre-ready
   * initial replay — so a resumed (or any) launch survives a crash on these
   * shells instead of coming back as an empty prompt (#11339). The pty-host
   * spawn handler injects it, and only after a successful spawn, so a rejected
   * spawn (e.g. TERMINAL_ALREADY_LIVE) can't type it into a pre-existing live
   * PTY (#11341).
   */
  postSpawnInput?: string;
  /**
   * Handback code minted for this launch's initial prompt (#12488), already
   * appended to the prompt the command carries. Registered on the terminal as
   * delivered at spawn — the prompt is an argument, so there is no submission
   * to wait on. Absent for every launch that did not ask.
   */
  handbackCode?: string;
  /**
   * `run` when `handbackCode` is a scheduled run's launch code (#15982): its
   * instruction offers a `needs-you` marker beside `done`, and a marker for it
   * is reported to Main as the run's. Set by Main's spawn handler only for the
   * spawn that registered the run, never taken from a caller.
   */
  handbackInstruction?: import("./handback.js").HandbackInstruction;
}

/** Per-project terminal-workload memory, deduplicated by PID. */
export interface MemoryRollupProject {
  /** Resolved project id, or null for terminals not attributable to a project. */
  projectId: string | null;
  terminalCount: number;
  processCount: number;
  /** Summed memory (KB) across this project's terminal process trees. */
  memoryKb: number;
  /** Highest-memory processes in this project's trees (basename only, no command line). */
  topProcesses: TerminalResourceProcess[];
}

/**
 * On-demand rollup of memory across every live terminal's process subtree
 * (shell + descendants: dev servers, agents, language servers), grouped by
 * project. Sourced from the warm ProcessTreeCache; sums per-process figures
 * (physical footprint on macOS, RSS elsewhere), so it counts shared pages — a
 * pressure heuristic, not unique footprint.
 */
export interface MemoryRollup {
  byProject: MemoryRollupProject[];
  totalMemoryKb: number;
  memorySource: MemorySource;
  totalProcessCount: number;
  terminalCount: number;
  /** False when the OS process table couldn't be read (ps/PowerShell failed). */
  available: boolean;
  sampledAt: number;
}

/**
 * Spawn config for a raw plugin PTY (#11300). Deliberately NOT
 * {@link PtyHostSpawnOptions}: a plugin's interactive process is not a terminal
 * panel, so it carries no agent hint, project id, title, session restore, or
 * launch generation, and the host must never route it through `PtyManager` /
 * `TerminalProcess` (no pooling, agent detection, resource governance, or
 * session persistence). `env` arrives already reduced to the shared safe-key
 * allowlist by Main; the host applies it verbatim.
 */
export interface PluginPtyHostSpawnOptions {
  command: string;
  args: string[];
  cwd?: string;
  env: Record<string, string>;
  cols: number;
  rows: number;
}

/**
 * Main → Host messages for the raw plugin-PTY lane (#11300). `generation`
 * distinguishes incarnations of the same handle id across `restart()`, so a
 * late message from (or about) a replaced PTY is dropped instead of hitting its
 * successor. The host is a dumb executor here: every capability check, consent
 * prompt, plugin-liveness gate, and env reduction has already run in Main.
 */
export type PluginPtyHostRequest =
  | {
      type: "plugin-pty-spawn";
      id: string;
      generation: number;
      options: PluginPtyHostSpawnOptions;
    }
  | { type: "plugin-pty-write"; id: string; generation: number; data: string }
  | { type: "plugin-pty-resize"; id: string; generation: number; cols: number; rows: number }
  | {
      type: "plugin-pty-kill";
      id: string;
      generation: number;
      signal: "SIGTERM" | "SIGKILL";
    };

/** Outcome of a `plugin-pty-spawn`. */
export type PluginPtySpawnResult =
  | { success: true; pid: number | null }
  | { success: false; error: string };

/** Host → Main events for the raw plugin-PTY lane (#11300). */
export type PluginPtyHostEvent =
  | {
      type: "plugin-pty-spawn-result";
      id: string;
      generation: number;
      result: PluginPtySpawnResult;
    }
  | { type: "plugin-pty-data"; id: string; generation: number; data: string }
  | {
      type: "plugin-pty-exit";
      id: string;
      generation: number;
      exitCode: number | null;
      /** Raw OS signal number from node-pty, or `null` when it exited normally. */
      signal: number | null;
    };

/**
 * Requests sent from Main → Host.
 * Each request is a discriminated union type for compile-time safety.
 */
/**
 * One project's drive lease as the pty-host enforces it. `holderConnection` is
 * the port connection id of the remote endpoint that drives, or null when this
 * machine's own windows do (they arbitrate among themselves exactly as before).
 * `leaseId` rises with every grant, so a message stamped with an older one is
 * stale work from a driver that has since been replaced.
 */
export interface PtyHostDriveLease {
  projectId: string;
  leaseId: number;
  holderConnection: number | null;
}

export type PtyHostRequest =
  | PluginPtyHostRequest
  | { type: "spawn"; id: string; options: PtyHostSpawnOptions }
  | { type: "resize"; id: string; cols: number; rows: number }
  /**
   * `inputOwner` names the assistant these bytes were written for (#16094);
   * only main's own channel carries it, so a renderer's keys are never owned.
   */
  | {
      type: "write";
      id: string;
      data: string;
      traceId?: string;
      inputOwner?: string;
      /** Who sent it (#18528); absent, nobody is named. Never read for steering. */
      writer?: TerminalInputWriter;
    }
  | {
      type: "broadcast-write";
      ids: string[];
      data: string;
      /**
       * The sender has a failed fleet chip showing, so successful targets must
       * be reported for it to clear. Without it the host reports failures only.
       */
      reportSuccess?: boolean;
      writer?: TerminalInputWriter;
    }
  | {
      type: "submit";
      id: string;
      text: string;
      submissionToken?: string;
      /** Handback code minted for this submission (#12488); its instruction is already in `text`. */
      handbackCode?: string;
      /**
       * `run` when `text` carries the instruction that offers `needs-you` too:
       * a terminal armed with a When done choice (#16171). Absent, the code is
       * looked for in its `done` form alone.
       */
      handbackInstruction?: "run";
      /** Admission check run when the submission reaches the lane (#12491). */
      guard?: TerminalSubmitGuard;
      /** Absolute paths of images attached in the composer, in order (#12792). */
      imagePaths?: string[];
      /**
       * The run's first-prompt record if this submission is the first one
       * written (#15521), already capped. Present only while the run has none.
       */
      firstPrompt?: FirstPromptCandidate;
      /**
       * The assistant whose prompt this guarded line carries (#16187), filed
       * as its prompt-capable input once the Enter is written. Absent, a
       * guarded line is nobody's prompt.
       */
      promptOwner?: string;
      writer?: TerminalInputWriter;
    }
  | { type: "stage"; id: string; text: string; writer?: TerminalInputWriter }
  /** Take back a guarded submission before its Enter (#12491). Ordinary ones are unaffected. */
  | { type: "withdraw-submission"; id: string; submissionToken: string }
  /** Drop input queued for the PTY but not yet written; input stays open. */
  | { type: "cancel-pending-input"; id: string }
  /**
   * Arm or disarm reporting this pane's settled Codex stop (#17909).
   * `restoreIdentity` names the stop saved before a cold restart that this
   * restored process may redraw (#18193); null forgets it.
   */
  | {
      type: "set-codex-limit-continue";
      id: string;
      armed: boolean;
      restoreIdentity?: string | null;
    }
  /** Check the pane is still at `stop` and type the line that continues it (#17909). */
  | {
      type: "continue-codex-limit";
      id: string;
      requestId: string;
      stop: import("./codexLimitContinuation.js").CodexLimitStopRef;
    }
  | {
      type: "batch-double-escape";
      ids: string[];
      inputOwner?: string;
      writer?: TerminalInputWriter;
    }
  /**
   * Whether anyone observes who writes input (#18528). Off, and never sent,
   * while no plugin asks: the host then reports nothing.
   */
  | { type: "set-input-observed"; observed: boolean }
  | { type: "kill"; id: string; reason?: string; escalationDelayMs?: number }
  | { type: "trash"; id: string }
  | { type: "restore"; id: string }
  | { type: "end-trash-grace"; id: string; requestId: string; expectedGeneration: number }
  | {
      type: "set-activity-tier";
      id: string;
      tier: PtyHostActivityTier;
      /**
       * Optional renderer-side cadence hint. Lets the PTY-host scheduler use a
       * polling interval other than the binary tier default (active=50ms,
       * background=500ms) without widening the {@link PtyHostActivityTier}
       * union. Issue #8596 introduces 200ms for VISIBLE-unfocused panes; the
       * PTY host falls back to the tier default when this field is omitted.
       */
      pollingIntervalMs?: number;
    }
  | {
      type: "set-active-project";
      windowId: number;
      projectId: string | null;
      /** Filesystem path of the project; used to warm the PTY pool at the project root. */
      projectPath?: string;
      /**
       * Per-panel working directories from restored session state, in
       * warm-priority order (active worktree first, then most-recently-active).
       * On session restore each panel spawns at its own worktree cwd rather
       * than the project root, so warming only `projectPath` always misses the
       * first terminal. The pty-host warms these extra cwds after the root
       * drain/refill so the first restored panel hits the pool (#9774).
       */
      panelCwds?: string[];
      /**
       * Merged project env (global + project settings) computed at the Main
       * process, sent so the pty-host can warm non-empty envHash slots for
       * plain PTY panels (#9810). `null` when neither global nor project env
       * is present — the pty-host falls back to the env-empty warm path. The
       * pty-host is the single owner of hash computation, which guarantees
       * the warmed key matches the `acquireByKey` lookup at spawn time.
       */
      projectEnv?: Record<string, string> | null;
    }
  | {
      type: "project-switch";
      windowId: number;
      projectId: string;
      /** Filesystem path of the project; used to warm the PTY pool at the project root. */
      projectPath?: string;
    }
  | { type: "set-focused-terminal"; windowId: number; id: string | null }
  // Projects with at least one view that holds no MessagePort (#12557) — a
  // cached duplicate, or one mid-transport-handoff. A window's single
  // connection belongs to whichever view is active, so the IPC fallback is the
  // only path that can reach the others. The host cannot infer this:
  // `windowProjectMap` holds one active project per window and says nothing
  // about the views behind it. Main owns the answer and pushes it on change.
  | { type: "set-fallback-eligible-projects"; projectIds: string[] }
  // Projects whose every view may be CDP-frozen (#17038). Such a renderer
  // drains no IPC until it thaws, so output copied to it while no window shows
  // the project only piles up for the warm paint gate. Main owns the freeze
  // and pushes the whole set on change.
  | { type: "set-frozen-view-projects"; projectIds: string[] }
  // Projects with a local view, every one of which is cached (#18365). While
  // no window shows such a project its plain terminals' output is skipped for
  // those views. Main clears a project the moment one of its views is
  // reactivated, ahead of the project switch, and pushes the whole set on
  // change.
  | { type: "set-cached-view-projects"; projectIds: string[] }
  // The drive leases a remote client is party to. Input and resizes from any
  // port other than the holder's are dropped for their terminals. Main owns
  // the lease and replaces the whole table on change.
  | { type: "set-drive-leases"; leases: PtyHostDriveLease[] }
  | { type: "disconnect-port"; windowId: number }
  // A view's renderer died (#18367): if it held this window's port, nothing
  // posted to it will be parsed, so the host answers the queries it held.
  | { type: "renderer-gone"; windowId: number; webContentsId: number }
  | { type: "kill-by-project"; projectId: string; requestId: string }
  | { type: "get-project-stats"; projectId: string; requestId: string }
  | { type: "get-snapshot"; id: string; requestId: string }
  | { type: "get-all-snapshots"; requestId: string }
  | { type: "mark-checked"; id: string }
  | { type: "note-live-agent-session-id"; id: string; sessionId: string; launchGeneration: number }
  | { type: "update-title"; id: string; title: string; titleMode: PanelTitleMode }
  // `null` is an explicit clear, not "unchanged". A panel really can leave a
  // worktree for none — undoing a dock->grid move deletes the adopted id
  // (`layoutUndoStore`) — and an optional field could not tell that apart from
  // a caller that simply forgot to send one (#12060).
  | {
      type: "update-worktree-id";
      id: string;
      worktreeId: string | null;
      // The sender's own project, resolved in main. The host checks it against
      // the record before writing: the fleet snapshot hands every view every
      // run's id, so without this any project's renderer could re-file another
      // project's terminal. Null is an identity, not a wildcard (#11100).
      expectedProjectId: string | null;
    }
  | {
      type: "transition-state";
      id: string;
      requestId: string;
      event: { type: string; [key: string]: unknown };
      trigger: string;
      confidence: number;
      spawnedAt?: number;
    }
  | { type: "health-check" }
  | { type: "pause-all" }
  | { type: "resume-all" }
  | { type: "dispose" }
  | { type: "set-log-level-overrides"; overrides: Record<string, string> }
  | { type: "get-terminals-for-project"; projectId: string; requestId: string }
  // The project's full terminal records in one round trip, for restore
  // (#17776); `get-terminals-for-project` stays for callers that need ids only.
  | { type: "get-project-terminals"; projectId: string; requestId: string }
  | {
      type: "get-terminal";
      id: string;
      requestId: string;
      submissionToken?: string;
      /** Asks when the pane's spent Codex window resets (#17906). */
      codexLimit?: CodexLimitQuery;
    }
  /**
   * The few fields a status read needs, for many terminals in one round trip
   * (#17809), instead of a full `get-terminal` record per id. An id the shard
   * holds no record for is left out of the answer.
   */
  | {
      type: "get-terminal-status-fields";
      ids: string[];
      requestId: string;
      submissionToken?: string;
    }
  | { type: "replay-history"; id: string; maxLines: number; requestId: string }
  | { type: "reset-terminal-modes"; id: string; requestId: string }
  /** Whether the pane still shows the limit stop it reported, read off a fresh screen (#18510). Types nothing. */
  | {
      type: "check-limit-stop";
      id: string;
      requestId: string;
      stop: import("./codexLimitContinuation.js").CodexLimitStopRef;
    }
  | {
      type: "get-serialized-state";
      id: string;
      requestId: string;
      tailRows?: number;
      /** Present when a view restores from the snapshot; see `SerializeReadOptions`. */
      forView?: true;
      markHistory?: true;
      historyMark?: number;
    }
  | {
      type: "init-buffers";
      visualBuffers: SharedArrayBuffer[];
      analysisBuffer: SharedArrayBuffer;
      visualSignalBuffer: SharedArrayBuffer;
    }
  // `holderWebContentsId` is the view Main delivered the renderer end to. The
  // host stores it opaquely and echoes it on every chunk that port accepts
  // (#12557), so Main can exclude the exact recipient instead of re-deriving
  // one from a window mapping that may have moved on since. Absent for
  // synthetic connections (SurfacePortBroker) that own no project view.
  | { type: "connect-port"; windowId: number; holderWebContentsId?: number }
  // Dedicated per-terminal worker-ingest ports (issue #10960): the port rides
  // the postMessage transfer list, exactly like connect-port.
  | { type: "connect-terminal-port"; windowId: number; id: string }
  | { type: "disconnect-terminal-port"; windowId: number; id: string }
  | { type: "get-terminal-info"; id: string; requestId: string }
  | { type: "force-resume"; id: string }
  | { type: "acknowledge-data"; id: string; byteCount: number }
  | { type: "set-analysis-enabled"; id: string; enabled: boolean }
  | { type: "get-available-terminals"; requestId: string }
  | { type: "get-terminals-by-state"; state: AgentState; requestId: string }
  | { type: "get-all-terminals"; requestId: string }
  | { type: "get-memory-rollup"; requestId: string }
  | { type: "get-process-inventory"; requestId: string; pids: number[] }
  | {
      type: "kill-closed-terminal-processes";
      requestId: string;
      targets: ClosedProcessKillTarget[];
    }
  | {
      type: "search-semantic-buffers";
      query: string;
      isRegex: boolean;
      requestId: string;
      /** Scan only these terminals; absent scans every terminal on the shard. */
      terminalIds?: string[];
    }
  | { type: "set-ipc-data-mirror"; id: string; enabled: boolean }
  | { type: "graceful-kill"; id: string; requestId: string }
  | {
      type: "graceful-kill-by-project";
      projectId: string;
      requestId: string;
      preserveSession?: boolean;
    }
  | { type: "trim-state"; targetLines: number; requestId: string; scope: TrimStateScope }
  /**
   * Quit-time producer barrier for `agent-session-captured` (#12433): deliver
   * every capture the host has already observed, skipping the best-effort
   * branch stamp, then reply. Permanent for the host — nothing after it waits
   * on enrichment again.
   */
  | { type: "finish-session-captures"; requestId: string; budgetMs: number }
  | { type: "set-resource-monitoring"; enabled: boolean }
  | { type: "set-session-persist-suppressed"; suppressed: boolean }
  | { type: "set-resource-profile"; profile: ResourceProfile }
  | { type: "set-process-tree-poll-interval"; ms: number }
  /**
   * Main's power-policy level (#12515). Independent of the resource profile:
   * the profile answers memory pressure, this answers "is anyone watching,
   * and is the machine on battery". Stretches the host's optional cadences —
   * ActivityMonitor quiet polling and watchdog, governor FD sweeps, analysis
   * worker memory samples — never the output-triggered paths.
   */
  | {
      type: "set-power-policy";
      level: PowerPolicyLevel;
      observationLevel: PowerPolicyLevel;
    }
  /**
   * Mirror the main-process plugin-agent registry into the pty-host (#10587).
   * The pty-host runs the activity monitor and resolves `getEffectiveAgentConfig`
   * for detection patterns, but never registers plugin agents itself — main is
   * authoritative. Carries the flattened, command-resolved snapshot; the host
   * applies it via `setPluginAgentRegistry`. Replayed on every host-ready so a
   * restarted host re-syncs before any spawn replay.
   */
  | { type: "set-plugin-agent-registry"; registry: Record<string, AgentConfig> }
  /**
   * Mirror the main-process plugin process-tool registry into the pty-host
   * (#11613). `ProcessDetector` runs in this process and resolves a command
   * name to a terminal-tab icon, but never registers plugin contributions
   * itself — main is authoritative. Carries the flattened command → icon-id
   * snapshot; the host applies it via `setPluginProcessToolRegistry`. Replayed
   * on every host-ready so a restarted host re-syncs before any spawn replay.
   */
  | { type: "set-plugin-process-tool-registry"; registry: Record<string, string> }
  | { type: "get-flow-control-snapshot"; requestId: string }
  | { type: "get-worker-governance-snapshot"; requestId: string };

/** Per-terminal flow-control state in a {@link FlowControlSnapshot}. */
export interface FlowControlTerminalSnapshot {
  terminalId: string;
  /** Current flow status, or null when the terminal has no recorded status. */
  flowStatus: TerminalFlowStatus | null;
  /**
   * Pause-coordinator hold tokens currently keeping this terminal paused
   * (sorted, possibly empty). Stringified `PauseToken`s — kept as plain
   * strings here so the shared protocol stays free of pty-host-only types.
   */
  heldTokens: string[];
  /** Whether the visual stream is suspended (FUTURE_SAB stall path). */
  isSuspended: boolean;
  /** Activity tier (streaming policy). */
  activityTier: PtyHostActivityTier;
  /** Wall-clock ms the terminal has been paused, or null when not paused. */
  pausedDurationMs: number | null;
  /**
   * Cumulative bytes intentionally dropped for this terminal (saturated-window
   * port drops, IPC-cap drops, batched bytes discarded with a closing port)
   * since spawn. 0 when nothing was ever dropped.
   */
  droppedBytes: number;
  /** Number of distinct drop events behind {@link droppedBytes}. */
  dropCount: number;
  /** Timestamp of the most recent drop, or null when nothing was dropped. */
  lastDropAt: number | null;
}

/** Per-transport queue-depth entry in a {@link FlowControlSnapshot}. */
export interface FlowControlQueueEntry {
  terminalId: string;
  layer: "ipc" | "port";
  pendingBytes: number;
}

/**
 * Backpressure lifecycle counters captured in a {@link FlowControlSnapshot}.
 * Mirrors the pty-host's `BackpressureStats` (serializable subset).
 */
export interface BackpressureStatsSnapshot {
  pauseCount: number;
  resumeCount: number;
  suspendCount: number;
  forceResumeCount: number;
}

/** Resource-governor runtime state in a {@link FlowControlSnapshot}. */
export interface ResourceGovernorSnapshot {
  isThrottling: boolean;
  isWarning: boolean;
  activeProfile: ResourceProfile;
  /**
   * EMA-smoothed heap utilization percent, or null during warmup (the first
   * ~5 ticks, before the smoothed signal has stabilized). Null is distinct
   * from 0% so consumers can tell "not yet warmed up" from "0% heap used".
   */
  smoothedUtilizationPercent: number | null;
  /** Ms since throttle engaged, or 0 when not throttling. */
  throttleDurationMs: number;
}

/**
 * On-demand structured flow-control snapshot from the pty-host. Assembled from
 * live backpressure / pause-coordinator / resource-governor state at request
 * time and NOT gated by the streaming-metrics flag (that gate governs the
 * periodic reliability-metric push, not this diagnostic pull). Captured by
 * `DiagnosticsCollector` for support bundles.
 */
export interface FlowControlSnapshot {
  timestamp: number;
  terminals: FlowControlTerminalSnapshot[];
  /** Live IPC + per-window MessagePort queue depths (FUTURE_SAB path excluded). */
  queueDepth: FlowControlQueueEntry[];
  /** Sum of pending bytes across the live IPC + port paths. */
  totalPendingBytes: number;
  stats: BackpressureStatsSnapshot;
  resourceGovernor: ResourceGovernorSnapshot;
  /** Pty-host loop health since the previous pull; null if unmonitored. */
  eventLoop: PtyHostEventLoopStats | null;
  /**
   * Per-shard breakdown when the PTY fabric is running more than one host
   * shard. In that mode the top-level `resourceGovernor`/`eventLoop` fields
   * carry the worst-shard view (so "PTY host lag p99" stays meaningful as a
   * single number) and this array carries the per-shard detail. Absent on the
   * single-host path.
   */
  shards?: FlowControlShardSnapshot[];
}

/** One PTY fabric shard's slice of a merged {@link FlowControlSnapshot}. */
export interface FlowControlShardSnapshot {
  /** Shard key: "main" for the default shard, the owning projectId otherwise. */
  shardKey: string;
  terminalCount: number;
  totalPendingBytes: number;
  resourceGovernor: ResourceGovernorSnapshot;
  eventLoop: PtyHostEventLoopStats | null;
}

/**
 * On-demand worker-governance snapshot from the pty-host: per-slot analysis
 * worker pool state plus the host process's own memory usage (worker_threads
 * share the host process, so per-thread RSS does not exist — the host-level
 * numbers are the memory story for the whole pool).
 */
export interface PtyHostWorkerGovernanceSnapshot {
  timestamp: number;
  workers: WorkerResourceSnapshot[];
  hostMemory: {
    rssBytes: number;
    heapUsedBytes: number;
    externalBytes: number;
  };
}

/**
 * Event-loop health of the pty-host UtilityProcess over the window since the
 * previous snapshot pull. High p99/max with zero paused terminals is the
 * CPU-saturation signature (parse load), distinct from queue backpressure.
 */
export interface PtyHostEventLoopStats {
  p99Ms: number;
  maxMs: number;
  /** Fraction of the window the loop was busy (perf_hooks ELU), 0-1. */
  utilization: number;
}

/**
 * Terminal snapshot data sent from Host → Main for state queries.
 */
export interface PtyHostTerminalSnapshot {
  id: string;
  lines: string[];
  lastInputTime: number;
  lastOutputTime: number;
  lastCheckTime: number;
  kind?: PanelKind;
  /** Launch hint — agent this terminal was launched to run. Not identity. */
  launchAgentId?: AgentId;
  agentState?: AgentState;
  lastStateChange?: number;
  spawnedAt: number;
}

/**
 * Events sent from Host → Main.
 * Forward processed events back to Main process.
 */
export type PtyHostEvent =
  | PluginPtyHostEvent
  // A structured logger entry the host already wrote to the shared log file.
  // Main mirrors it into its buffer/renderer without writing it again.
  | HostLogEvent
  // `portDeliveredWebContentsIds` names the VIEWS whose MessagePort batcher
  // already accepted this chunk, echoed from the `connect-port` that brokered
  // each connection. Non-empty only when the fallback fired anyway to reach a
  // view holding no port (#12557); Main drops exactly these WebContents from
  // the fan-out so a view that read the chunk off its port never parses it a
  // second time. Carrying the identity — rather than a windowId Main would
  // have to re-resolve — is what makes this correct across a project switch,
  // where the window's holder can change between the host sending the chunk
  // and Main routing it. Absent/empty = nobody got it on a port, i.e. the
  // original unrestricted project-scoped fallback.
  //
  // `portRecoveryWebContentsId` inverts the routing: this chunk was already
  // delivered everywhere EXCEPT this view, whose port threw mid-flush, so Main
  // sends it to that view alone. A plain re-broadcast would re-deliver to every
  // sibling that took it on its own port and to every port-less view the
  // supplementary fallback already fed.
  | {
      type: "data";
      id: string;
      data: string;
      portDeliveredWebContentsIds?: number[];
      portRecoveryWebContentsId?: number;
      /** End offset in the renderer-bound stream (see SnapshotContinuation). */
      streamEnd?: number;
      /**
       * The host answers the queries in this chunk (#18367): an IPC copy
       * carries no grant a view could settle, so its views answer only the
       * reports the host can't make.
       */
      hostAnswers?: true;
    }
  // A window's renderer connection is gone (#12557). Main clears its record of
  // that window's port holder so the view stops being treated as reachable by
  // MessagePort and becomes eligible for the IPC fallback again. Widening
  // eligibility is always safe here: chunk routing excludes recipients by the
  // identity the host echoes, never by this record, so a late or redundant
  // notice costs one extra fallback event and can never double-deliver.
  | {
      type: "port-disconnected";
      windowId: number;
      reason: string;
      // The view that held the departing port, echoed back from its
      // `connect-port`. A "port-replace" teardown is processed by the host
      // AFTER Main has already registered the replacement holder, so Main
      // matches on this before clearing — otherwise the replacement's record
      // is wiped and the window is left with no holder for the rest of its
      // life.
      holderWebContentsId?: number;
    }
  // Main-process-only copy of a chunk the renderer already received on its
  // visual path (MessagePort) or that the background gate suppressed. Consumed
  // by Main-side monitors (DevPreviewSessionService/UrlDetector) and NEVER
  // re-broadcast to renderers — broadcasting it would double-deliver into the
  // same xterm (terminalClient.onData subscribes to both the port and IPC
  // paths on the strength of the one-visual-path invariant).
  | {
      type: "data-mirror";
      id: string;
      data: string;
      /** The chunk's end offset in the terminal's output stream, when the host has one. */
      streamEnd?: number;
    }
  // `launchGeneration` attributes the exit to one terminal incarnation so a
  // stale exit arriving after a same-id respawn can't close the successor.
  // `spawnedAt` names that incarnation as session records do (#15976).
  // `preserveSession` marks an exit a session-preserving project teardown
  // caused, so the renderer keeps the pane in the layout (#13841).
  // `preserved` marks an exit the host kept the terminal's entry past, for its
  // final screen and scrollback (#16811); `terminal-removed` reports its end.
  | {
      type: "exit";
      id: string;
      exitCode: number;
      signal?: number;
      launchGeneration?: number;
      spawnedAt?: number;
      preserveSession?: boolean;
      preserved?: boolean;
    }
  // The exit of an incarnation a same-id respawn already replaced in the host
  // (#15976). The host keeps nothing for it any more, so this is the facts
  // alone, for main's record of that incarnation, and never a terminal's exit.
  | {
      type: "superseded-exit";
      id: string;
      exitCode: number;
      signal?: number;
      launchGeneration?: number;
      spawnedAt: number;
    }
  // The host dropped its entry for the terminal: after an unpreserved exit, or
  // a preserved one's kill, replacement or eviction (#16811).
  | { type: "terminal-removed"; id: string }
  | { type: "error"; id: string; error: string }
  // Typed submit-lane status (#11875). Deliberately NOT folded into the `error`
  // carrier above: "this prompt is taking a while" is not an error, and the
  // renderer needs a closed state union it can drive a pill/banner from rather
  // than a free-form string it would have to pattern-match.
  | { type: "submit-status"; id: string; state: TerminalSubmitStatusState }
  // The agent's run took a new title, observed by the host from its output
  // (#18369) and already on its record. Normalized and length-capped.
  | { type: "observed-title"; id: string; title: string }
  // A submission carrying a first-prompt candidate had its Enter written to an
  // agent (#15521). Carries prompt text, so it never reaches a log or the
  // event bus.
  | {
      type: "first-prompt-written";
      id: string;
      launchGeneration?: number;
      firstPrompt: TerminalFirstPrompt;
    }
  // One write the pty took (#18528), reported only while input is observed.
  // Metadata alone: never the bytes, nor how many. `projectId` is the project of
  // the run that took it, since the id may be another project's by the time it lands.
  | { type: "input-written"; id: string; projectId: string | null; input: TerminalInputWritten }
  | { type: "spawn-result"; id: string; result: SpawnResult }
  | { type: "resize-result"; id: string; result: TerminalResizeResult }
  | { type: "kill-by-project-result"; requestId: string; killed: number }
  | {
      type: "project-stats";
      requestId: string;
      stats: {
        terminalCount: number;
        processIds: number[];
        detectedAgents: Record<string, number>;
      };
    }
  | {
      type: "agent-state";
      id: string;
      agentId?: AgentId;
      state: AgentState;
      previousState: AgentState;
      timestamp: number;
      /**
       * Observed new-agent-in-this-PTY count (#12535). Absent from an older
       * producer, where absent means unobserved rather than zero.
       */
      agentIncarnation?: number;
      traceId?: string;
      trigger: string;
      confidence: number;
      /** The transition happened while Daintree was ending the terminal (#17193). */
      terminalClosing?: true;
      /** Terminal cwd (the worktree root in the typical case). */
      cwd?: string;
      waitingReason?: WaitingReason;
      /** Which selector an `approval` wait shows, when the screen named it (#18170). */
      approvalKind?: ApprovalKind;
      sessionCost?: number;
      sessionTokens?: number;
      /** Process exit code on completed/exited transitions; null on a signal kill with no numeric code. */
      exitCode?: number | null;
      /** Raw OS signal number on completed/exited transitions, when applicable. */
      exitSignal?: number;
      /**
       * Live activity-temperature reading at the moment the transition was
       * committed. Present only for transitions that flow through the activity
       * detector. The resize `suppressed` flag is intentionally NOT carried —
       * it is a different signal and would conflate transition-level decisions
       * with resize-quiet observation in the diagnostics view.
       */
      temperature?: number;
      /** Heat impulse that drove the live temperature sample. */
      heatAdded?: number;
      /** Number of changed characters in the most recent sample. */
      changedChars?: number;
      /** Handback marker first seen at this settle (#12488). */
      lastHandback?: TerminalHandback;
    }
  | {
      type: "agent-state-transition-dropped";
      id: string;
      agentId?: AgentId;
      worktreeId?: string;
      outcome: AgentStateTransitionDropReason;
      currentState: AgentState;
      attemptedState?: AgentState;
      trigger?: string;
      confidence?: number;
      cwd?: string;
      spawnedAt?: number;
      terminalSpawnedAt?: number;
      reason?: string;
      validationErrors?: string[];
      traceId?: string;
      timestamp: number;
    }
  | {
      /** A handback marker a submission asked for is complete in this pane (#12488). */
      type: "agent-handback-observed";
      terminalId: string;
      handback: TerminalHandback;
      code?: string;
      /** The pane's `lastStateChange` when the marker was seen. */
      lastStateChange?: number;
      timestamp: number;
    }
  | {
      /**
       * A scheduled run's launch marker is complete in this pane (#15982),
       * from whichever check saw it first: the output as it arrived or the
       * agent's settle. Main-only; `message` is the agent's own text.
       */
      type: "agent-run-handback-observed";
      terminalId: string;
      /** The incarnation that printed it. */
      spawnedAt: number;
      code: string;
      report: import("./handback.js").HandbackReport;
      message: string | null;
      truncated: boolean;
      observedAt: number;
      timestamp: number;
    }
  | {
      /** A rate-limit banner appeared in this pane (#12797). Never carries its text. */
      type: "agent-rate-limit-observed";
      terminalId: string;
      observedAt: number;
      timestamp: number;
    }
  | {
      /** This pane's update-installed observation was set or cleared (#17905). */
      type: "agent-update-installed-changed";
      terminalId: string;
      updateInstalled: UpdateInstalledObservation | null;
      timestamp: number;
    }
  | {
      /** A Claude Code usage message in this pane (#15727), as parsed fields only. */
      type: "agent-claude-usage-observed";
      terminalId: string;
      window: import("./ipc/agentQuota.js").ClaudeUsageWindow;
      statement: import("./ipc/agentQuota.js").ClaudeUsageStatement;
      usedPercent: number | null;
      resetsAt: number | null;
      observedAt: number;
      /**
       * The Claude Code config folder the pane launched on, as its
       * `claudeConfigDir`: which account the reading is for (#16370). Null
       * when the launch env named one that can't be resolved.
       */
      configDir: string | null;
      /** The shell the pane started, whose startup files may have changed that folder. */
      shell: string | null;
      timestamp: number;
    }
  | {
      /** This pane may move to its next fallback preset (#14370). */
      type: "agent-fallback-triggered";
      payload: AgentFallbackTriggeredPayload;
    }
  | {
      /**
       * A Codex pane armed to continue at its limit's reset settled at a stop
       * banner (#17909): its process and the banner's sighting, no text.
       */
      type: "codex-limit-stopped";
      terminalId: string;
      run: string;
      seq: number;
      timestamp: number;
    }
  | {
      type: "agent-detected";
      terminalId: string;
      /** Detected agent identity (lowercase built-in agent id) if a known agent is running. */
      agentType?: string;
      /** Non-agent process icon id (npm, yarn, etc.) if a recognised plain process is running. */
      processIconId?: string;
      processName: string;
      /** Default title derived from detection — written into panel.title when titleMode === "default". */
      defaultTitle?: string;
      timestamp: number;
      /**
       * Observed new-agent-in-this-PTY count (#12535). Absent from an older
       * producer, where absent means unobserved rather than zero.
       */
      agentIncarnation?: number;
    }
  | {
      type: "agent-exited";
      terminalId: string;
      agentType?: string;
      /** Default title derived from the demoted/launched identity — written into panel.title when titleMode === "default". */
      defaultTitle?: string;
      timestamp: number;
      exitKind?: "subcommand" | "terminal";
      agentEnd?: AgentEndObservation;
    }
  | { type: "agent-spawned"; payload: AgentSpawnedPayload }
  | { type: "agent-output"; payload: AgentOutputPayload }
  | { type: "agent-completed"; payload: AgentCompletedPayload }
  | { type: "agent-killed"; payload: AgentKilledPayload }
  | { type: "terminal-trashed"; id: string; expiresAt: number }
  | { type: "terminal-restored"; id: string }
  /** The trash let a terminal go without a restore: removed for good, or expired. */
  | { type: "terminal-trash-cleared"; id: string; expiresAt: number }
  | {
      /**
       * The pty-host captured a resumable session — trash expiry, a natural
       * agent exit, or a `/quit`-style demotion. The record is shipped to Main
       * for persistence — Main is the journal's single writer, so cross-process
       * read-modify-write races on the file can't drop records, and the real
       * retention setting applies. `terminalId` + `launchGeneration` key the
       * capture to one terminal incarnation so Main's lifecycle ledger can
       * journal it exactly once. `null` opts out of that gate for a capture
       * that is NOT a terminal close: a demoted pane survives and can host
       * several agent runs in one generation, so gating would drop all but the
       * first.
       */
      type: "agent-session-captured";
      terminalId: string;
      launchGeneration?: number | null;
      boundary: AgentSessionCaptureBoundary;
      record: Omit<AgentSessionRecord, "savedAt">;
      /** The agent run that ended, for an exit or demotion capture. */
      run?: AgentRunToken;
    }
  | {
      /**
       * A run's own argv named the conversation it resumes (#15994), read once
       * per observed run. Not a capture: nothing closed, so Main writes the
       * saved pane and journals nothing.
       */
      type: "agent-session-observed";
      terminalId: string;
      agentId: string;
      projectId: string;
      sessionId: string;
      run: AgentRunToken;
    }
  // `launchGeneration` binds the PID to the incarnation that owns it, so Main
  // never attributes a predecessor's PID to a same-id respawn.
  | { type: "terminal-pid"; id: string; pid: number; launchGeneration?: number }
  // Windows: a terminal shell's creation time (UTC µs), once a census has seen
  // it, so Main's cleanup after a host crash can refuse a reused PID.
  | { type: "terminal-identity"; id: string; pid: number; startTime: number }
  // Windows: tree kills the host's exit teardown could not confirm, handed to
  // Main to finish by identity. The host's own helper dies when it exits.
  | { type: "tree-kill-handoff"; roots: Array<{ pid: number; startTime: number }> }
  // Windows: PowerShell could not run a tree kill at all (missing or blocked).
  | { type: "tree-kill-unavailable"; reason: string }
  // Input from a renderer's MessagePort, which bypasses Main, that answered
  // the terminal's screen: Return, or a key that answers an approval menu.
  | { type: "terminal-input"; id: string; answer: "submit" | "key" }
  | { type: "snapshot"; id: string; requestId: string; snapshot: PtyHostTerminalSnapshot | null }
  | { type: "all-snapshots"; requestId: string; snapshots: PtyHostTerminalSnapshot[] }
  | { type: "transition-result"; id: string; requestId: string; success: boolean }
  | { type: "pong" }
  | { type: "ready" }
  | { type: "terminals-for-project"; requestId: string; terminalIds: string[] }
  | { type: "project-terminals"; requestId: string; terminals: PtyHostTerminalInfo[] }
  | { type: "terminal-info"; requestId: string; terminal: PtyHostTerminalInfo | null }
  | {
      type: "terminal-status-fields";
      requestId: string;
      terminals: PtyHostTerminalStatusFields[];
    }
  | { type: "replay-history-result"; requestId: string; replayed: number }
  | { type: "reset-terminal-modes-result"; requestId: string; reset: boolean }
  /** Null: the screen couldn't be read just now. */
  | { type: "check-limit-stop-result"; requestId: string; shown: boolean | null }
  | {
      type: "continue-codex-limit-result";
      requestId: string;
      result: import("./codexLimitContinuation.js").CodexLimitContinueResult;
    }
  | {
      type: "serialized-state";
      requestId: string;
      id: string;
      state: SerializedTerminalSnapshot | null;
    }
  | { type: "terminal-diagnostic-info"; requestId: string; info: TerminalInfoPayload | null }
  | { type: "available-terminals"; requestId: string; terminals: PtyHostTerminalInfo[] }
  | { type: "terminals-by-state"; requestId: string; terminals: PtyHostTerminalInfo[] }
  | { type: "all-terminals"; requestId: string; terminals: PtyHostTerminalInfo[] }
  | { type: "memory-rollup"; requestId: string; rollup: MemoryRollup }
  | { type: "process-inventory"; requestId: string; inventory: HostProcessInventory }
  | {
      type: "closed-terminal-processes-killed";
      requestId: string;
      result: ClosedProcessKillResult;
    }
  | { type: "trim-state-result"; requestId: string; result: TrimStateResult }
  | {
      type: "session-captures-finished";
      requestId: string;
      result: AgentSessionCaptureFinishResult;
    }
  | {
      type: "semantic-search-result";
      requestId: string;
      matches: SemanticSearchMatch[];
      error?: "invalid-regex";
    }
  | {
      type: "terminal-status";
      id: string;
      status: TerminalFlowStatus;
      bufferUtilization?: number;
      pauseDuration?: number;
      reason?: string;
      /** Byte count discarded — only set when status is "data-loss". */
      droppedBytes?: number;
      timestamp: number;
    }
  | {
      type: "host-memory-warning";
      isWarning: boolean;
      /**
       * Utilization of the binding memory budget — the max of V8 heap against
       * its --max-old-space-size cap, combined heap + external (host isolate
       * plus fresh analysis-worker isolate samples) against the total pty-host
       * process budget, and the heaviest worker isolate's heap against the
       * per-isolate cap.
       */
      utilizationPercent: number;
      /** Host-isolate V8 heap used, MB. */
      heapMb?: number;
      /** Host-isolate off-heap external memory (all ArrayBuffer backing stores), MB. */
      externalMb?: number;
      /** Σ analysis-worker-isolate V8 heap (fresh samples only), MB. */
      workerHeapMb?: number;
      /** Σ analysis-worker-isolate external memory (fresh samples only), MB. */
      workerExternalMb?: number;
      timestamp: number;
    }
  | {
      type: "host-throttled";
      isThrottled: boolean;
      reason?: string;
      duration?: number;
      forced?: boolean;
      timestamp: number;
    }
  | {
      type: "terminal-reliability-metric";
      payload: TerminalReliabilityMetricPayload;
    }
  | {
      type: "graceful-kill-result";
      requestId: string;
      id: string;
      agentSessionId: string | null;
    }
  | {
      type: "end-trash-grace-result";
      requestId: string;
      status: EndTrashGraceStatus;
    }
  | {
      type: "graceful-kill-by-project-result";
      requestId: string;
      results: Array<{ id: string; agentSessionId: string | null }>;
    }
  | {
      // One terminal's capture, streamed the moment it lands. The aggregate
      // result above only arrives once every terminal in the project has
      // settled, so a main-process caller that stops waiting for it reads these
      // instead of discarding the project's finished captures too (#12180).
      type: "graceful-kill-by-project-progress";
      requestId: string;
      projectId: string;
      result: { id: string; agentSessionId: string | null };
    }
  | ({ type: "fd-growth" } & FdGrowthPayload)
  | {
      type: "resource-metrics";
      metrics: TerminalResourceBatchPayload;
      timestamp: number;
    }
  | {
      type: "broadcast-write-result";
      results: BroadcastWriteTargetResult[];
    }
  | {
      type: "flow-control-snapshot";
      requestId: string;
      snapshot: FlowControlSnapshot;
    }
  | {
      type: "worker-governance-snapshot";
      requestId: string;
      snapshot: PtyHostWorkerGovernanceSnapshot;
    };

/** Open descriptors in the pty-host grouped by what `fstat` reports for each. */
export interface FdTypeCounts {
  charDevice: number;
  socket: number;
  fifo: number;
  file: number;
  directory: number;
  other: number;
  /** Closed between listing and inspection, or not inspectable. */
  unavailable: number;
}

/** Processes and threads in the pty-host that hold descriptors by design. */
export interface FdOwnerCounts {
  /** Terminals whose PTY is still open (exited, preserved terminals excluded). */
  terminals: number;
  pooledPtys: number;
  pluginPtys: number;
  analysisWorkers: number;
}

/**
 * One pty-host's descriptor count moving away from, or back to, its
 * post-restore baseline. Emitted once per transition, never per sample, and
 * it records what was observed — whether the growth is a leak is left to the
 * reader.
 */
export interface FdGrowthPayload extends FdOwnerCounts {
  state: "elevated" | "recovered";
  hostPid: number;
  fdCount: number;
  /** Descriptors the owners above account for. */
  expectedFds: number;
  /** `fdCount - expectedFds` once the host settled after restore. */
  baselineFds: number;
  /** `fdCount - expectedFds - baselineFds` on this sample. */
  growth: number;
  /** Consecutive samples on this side of the threshold. */
  sustainedSamples: number;
  sampleIntervalMs: number;
  episodeStartedAt: number;
  /** Only on `elevated`: the type breakdown when the episode began. */
  descriptorTypes?: FdTypeCounts;
  timestamp: number;
}

/**
 * Sub-union of host-to-main events that carry a `requestId` field — i.e. broker
 * responses correlated with a `register()` call on the main side. Use this with
 * `isPtyHostResponseEvent()` to safely call `broker.resolve(event.requestId, …)`
 * without `as any` casts: the discriminant union of `PtyHostEvent` already types
 * `requestId` on every response member, but a switch case can't reach it without
 * narrowing first.
 *
 * A `requestId` is a correlation token, not a response marker: progress events
 * carry one to say which call they belong to while that call is still open.
 * Resolving the broker off one would settle the request on its FIRST terminal
 * and drop every sibling's id — #12180 with a wider blast radius — so they are
 * excluded here rather than left to a future caller to notice.
 */
export type PtyHostResponseEvent = Exclude<
  Extract<PtyHostEvent, { requestId: string }>,
  { type: "graceful-kill-by-project-progress" }
>;

/**
 * Result of a graceful kill: the captured resume `sessionId` (null when there is
 * no resumable session).
 */
export interface GracefulKillResult {
  sessionId: string | null;
}

/**
 * What ending a trashed terminal's grace early did (#15728): `started` ran the
 * trash expiry (graceful shutdown, then kill), which says nothing yet about
 * the exit; `not-trashed` and `generation-mismatch` left it alone, because it
 * was restored, already let go, or the id now names another incarnation.
 */
export type EndTrashGraceStatus = "started" | "not-trashed" | "generation-mismatch";

/**
 * Which lifecycle boundary produced an `agent-session-captured` record. Only
 * `exit` — the PTY incarnation ending for good — identifies a session the
 * saved pane can own; a demotion leaves a live shell that may host another
 * conversation, and trash expiry belongs to a pane the user already closed.
 * `kill` is Main closing the terminal itself, for a scheduled run's done
 * policy (#15982): the pane goes with it.
 */
export type AgentSessionCaptureBoundary = "exit" | "demotion" | "trash-expiry" | "kill";

/**
 * One observed agent run: the PTY launch, then which agent run inside that
 * shell. A hand-started agent after a demotion is a new run in the same
 * generation. Counts observed boundaries only, so two runs detection never
 * told apart share a token.
 */
export interface AgentRunToken {
  launchGeneration: number;
  agentIncarnation: number;
}

/** Reply to `finish-session-captures`: whether every observed capture was delivered. */
export interface AgentSessionCaptureFinishResult {
  complete: boolean;
  /** Captures still undelivered when the budget ran out. */
  pending: number;
}

/**
 * Who a `trim-state` pass is allowed to touch.
 *
 * `idle-only` applies the governance policy — a terminal with a live agent
 * keeps its scrollback (which is also its serialize/restore source). This is
 * for graduated pressure levers like ProcessMemoryMonitor tier 1, which are
 * redundant with the host's own governor and must not cost more than they
 * reclaim (#11674).
 *
 * `all` exempts nothing. Reserved for the post-pause emergency: once the
 * governor has already paused every PTY, active agents are the dominant
 * consumer, and sparing them leaves nothing to reclaim — the self-defeating
 * shape that got the equivalent exemption reverted from `performPrePauseTrim`
 * (#10948).
 */
export type TrimStateScope = "idle-only" | "all";

/**
 * Outcome of one shard's `trim-state` pass. Trimming scrollback only drops JS
 * references, so the caller's footprint re-sample cannot attribute a delta to it
 * within any practical settle window (#11674). These counts are what the pass
 * decided to do, and they separate "every terminal was deliberately protected"
 * from "there was nothing left to trim".
 *
 * They are a record of intent, not of completion: on the worker-backed analysis
 * path the host lowers its own cap and posts the resize to the worker without
 * waiting for it, so `trimmed` means the shrink was applied and dispatched, not
 * that the worker's buffer has already released the lines.
 */
export interface TrimStateResult {
  /** Terminals whose scrollback cap moved down. */
  trimmed: number;
  /** Terminals the per-session policy protected, or that were already at the floor. */
  skipped: number;
}

/** {@link TrimStateResult} summed across shards, with fan-out completeness. */
export interface TrimStateSummary extends TrimStateResult {
  shardsTotal: number;
  /**
   * Shards that failed or timed out. Non-zero means `trimmed`/`skipped` are a
   * floor, not a census — an incomplete fan-out must never be read as
   * "nothing was eligible".
   */
  shardsFailed: number;
}

export function isPtyHostResponseEvent(event: PtyHostEvent): event is PtyHostResponseEvent {
  return (
    "requestId" in event &&
    typeof (event as { requestId?: unknown }).requestId === "string" &&
    event.type !== "graceful-kill-by-project-progress"
  );
}

/** Typed input Daintree wrote on an assistant's behalf (#16094): when, and for whom. */
export interface OwnedTypedInput {
  /** The assistant's ownership principal, opaque to the pty host. */
  owner: string;
  at: number;
}

/**
 * What a `get-terminal-status-fields` query answers per terminal. `submission`
 * is present only when the query named a token, and then absent means the
 * terminal holds no record for it.
 */
export type PtyHostTerminalStatusFields = Pick<
  PtyHostTerminalInfo,
  | "id"
  | "projectId"
  | "lastOutputChangeAt"
  | "lastTypedInputAt"
  | "usageLimitObservedAt"
  | "submission"
>;

/** Terminal info sent from Host → Main for getTerminal queries */
export interface PtyHostTerminalInfo {
  id: string;
  /**
   * The record for the `submissionToken` this query named, when it named one
   * (#12337). Only ever populated on a targeted `get-terminal` — every other
   * query family omits it, so bulk inventory reads are unchanged.
   */
  submission?: TerminalSubmissionRecord;
  /**
   * When the pane's spent Codex window resets, or the banner to resolve
   * against a reading (#17906). Only on a targeted `get-terminal` that asked.
   */
  codexLimit?: CodexLimitAnswer;
  projectId?: string;
  /** Placed in no project on purpose (#17926), as its spawn said. */
  unplaced?: true;
  kind?: PanelKind;
  /** This PTY backs the Daintree Assistant overlay, not a grid pane. */
  isAssistantTerminal?: boolean;
  /** Launch hint — agent this terminal was launched to run. Not identity. */
  launchAgentId?: AgentId;
  title?: string;
  titleMode?: PanelTitleMode;
  /** Last non-useless OSC title observed from the agent — preferred over `title` for resume-record labels. */
  lastObservedTitle?: string;
  cwd: string;
  agentState?: AgentState;
  waitingReason?: WaitingReason;
  /** Which selector an `approval` wait shows, when the screen named it (#18170). */
  approvalKind?: ApprovalKind;
  lastStateChange?: number;
  /**
   * When the pane last showed an agent's usage-limit banner, held until its
   * agent works again (#16136). Printed text, not an account fact (#18511).
   */
  usageLimitObservedAt?: number;
  /** Its agent run hasn't been observed waiting at its prompt or a question yet (#18014). */
  promptUnseen?: true;
  /** Working, with a menu over its turn that would take a typed line (#18167). */
  workingDialogVisible?: true;
  /**
   * When the visible content last changed, ignoring recognised spinner and
   * timer redraws (#12428). Absent until a change has been observed.
   */
  lastOutputChangeAt?: number;
  /** Activity timestamps idle detection runs on; absent means "unknown activity", not "idle". */
  lastInputTime?: number;
  /** Last input that could have put text in the composer, ignoring xterm's own reports (#12491). */
  lastTypedInputAt?: number;
  /** The last of that input written for an assistant, and whose (#16094). */
  lastOwnedInput?: OwnedTypedInput;
  /** The last of that input anyone but `lastOwnedInput`'s owner wrote: all of it while none is owned. */
  lastForeignInputAt?: number;
  /** The last input the agent could have taken as a prompt written for an assistant, and whose (#16187). */
  lastOwnedPromptInput?: OwnedTypedInput;
  /** The last of that input anyone but `lastOwnedPromptInput`'s owner wrote. */
  lastForeignPromptInputAt?: number;
  /** The same two, leaving out prompts an assistant had held for the agent (#18554). */
  unheldPromptInput?: PromptInputProvenance;
  lastOutputTime?: number;
  /** A submission is queued or still being written; absent from older hosts. */
  hasPendingSubmission?: boolean;
  /**
   * Since when a mirror has read every byte of this terminal's output, so its
   * agent state and visible-change stamp cover that span. Absent while nothing
   * reads it (no analysis worker left, reads paused) and from older hosts.
   */
  outputObservedSince?: number;
  spawnedAt: number;
  isTrashed?: boolean;
  /** A graceful shutdown is quitting its agent: the PTY runs, but the run is ending. Absent from older hosts. */
  isClosing?: boolean;
  trashExpiresAt?: number;
  /** Current activity tier: "active" (foreground) or "background" (project switched away) */
  activityTier?: "active" | "background";
  /** Whether this terminal has an active PTY process (false for orphaned terminals that exited) */
  hasPty?: boolean;
  /**
   * The process has exited. Narrower than `!hasPty`, which also folds in a kill
   * still waiting on its exit — the host's project stats count those.
   */
  isExited?: boolean;
  /**
   * Grid the live PTY holds, read off the node-pty handle when the query was
   * served (#11718). Absent when the handle is gone or unreadable — restore
   * builds a reconnected pane's xterm on this, so an unknown must never be
   * reported as a known.
   */
  ptyCols?: number;
  ptyRows?: number;
  /** Captured agent session ID from graceful shutdown */
  agentSessionId?: string;
  /**
   * The Claude Code config folder this terminal's launch env names: its
   * `CLAUDE_CONFIG_DIR` (an account's folder, #16269), or `~/.claude` when it
   * sets none. Absent when the env names one that can't be resolved.
   */
  claudeConfigDir?: string;
  /**
   * The Codex home this terminal's launch env names: its `CODEX_HOME` (an
   * account's folder), or `~/.codex` when it sets none (#17318). Absent when
   * the env names one that can't be resolved. Main's alone, like the folder above.
   */
  codexHome?: string;
  /** Process-level flags captured at launch time (e.g. --dangerously-skip-permissions) */
  agentLaunchFlags?: string[];
  /** Model ID selected at launch time for per-panel model selection */
  agentModelId?: string;
  /**
   * The scheduled run this terminal was launched for (#15977), named on the
   * session record captured when its agent ends.
   */
  scheduledRun?: ScheduledRunRef;
  /** Worktree the terminal was spawned in; used when persisting agent session history */
  worktreeId?: string;
  /** Preset ID the agent was launched with. */
  agentPresetId?: string;
  /** Preset brand color captured at launch time. */
  agentPresetColor?: string;
  /** Original user-selected preset ID; unchanged across fallback hops. */
  originalAgentPresetId?: string;
  /** The account the launch runs on (#16040), named by a session the run captures (#18191). */
  agentAccountId?: string;
  /** The folder that account's launch env named, set only beside `agentAccountId` (#18598). */
  agentAccountDir?: string;
  /** The user's own preset whose launcher the agent runs through (#18595); the launch is refused once that is gone. */
  agentLauncherPresetId?: string;
  /** Fallback hops taken from the original preset, as the launch said (#17909). */
  fallbackChainIndex?: number;
  /** Set once on first runtime agent detection; never cleared. Sticky across agent exit/re-enter within session. */
  everDetectedAgent?: boolean;
  /**
   * Observed count of new agent sessions taking over this PTY after a prior
   * one exited (#12535). Absent means the surface could not observe it; zero
   * means none was observed. Reset with the record when the PTY is replaced.
   */
  agentIncarnation?: number;
  /**
   * Claude Code's "Update installed" footer as this pane's run showed it
   * (#17905). Absent when not seen, or once that run ended.
   */
  updateInstalled?: UpdateInstalledObservation;
  /** Lifecycle-ledger generation this record belongs to, so a reader can tell it from a relaunch's. */
  launchGeneration?: number;
  /** Runtime-detected agent identity (cleared when the agent exits). */
  detectedAgentId?: AgentId;
  /** Runtime-detected non-agent process icon id (npm, yarn, etc.). Cleared when the process exits. */
  detectedProcessId?: string;
  /**
   * The most recent handback marker observed for a request this terminal held
   * (#12488). Read off the record so main can report it without a renderer.
   */
  lastHandback?: TerminalHandback;
}

/** Payload for agent:spawned event */
export interface AgentSpawnedPayload {
  agentId: string;
  terminalId: string;
  timestamp: number;
}

/** Payload for agent:output event */
export interface AgentOutputPayload {
  agentId: string;
  data: string;
  timestamp: number;
  traceId?: string;
  terminalId?: string;
}

/** Payload for agent:completed event */
export interface AgentCompletedPayload {
  agentId: string;
  exitCode: number;
  duration: number;
  timestamp: number;
  traceId?: string;
  terminalId?: string;
}

/** Payload for agent:killed event */
export interface AgentKilledPayload {
  agentId: string;
  reason?: string;
  timestamp: number;
  traceId?: string;
  terminalId?: string;
}

/**
 * Terminal activity tier (streaming policy).
 *
 * Controls backend streaming behavior and resource allocation:
 * - `active`: Full visual streaming to SAB/IPC (50ms ActivityMonitor polling)
 * - `background`: Live visual streaming continues (hibernation teardown); only
 *                 the ActivityMonitor poll cadence drops to 500ms. Analysis
 *                 buffer writes continue for agent state detection.
 *
 * Maps from renderer TerminalRefreshTier:
 * - BURST/FOCUSED → active
 * - VISIBLE → active (for now, may become background in future)
 * - BACKGROUND → background
 */
export type PtyHostActivityTier = "active" | "background";

/** Error codes for spawn failures */
export type SpawnErrorCode =
  | "ENOENT" // Shell or command not found
  | "EACCES" // Permission denied
  | "ENOTDIR" // Working directory does not exist (or path component is not a directory)
  | "EIO" // I/O error (e.g., PTY allocation failure)
  | "EMFILE" // Per-process file descriptor limit reached
  | "EAGAIN" // Process limit reached (fork failed)
  | "ENOMEM" // Out of memory at spawn time
  | "ENXIO" // PTY pool exhausted on macOS
  | "EBUSY" // Terminal device busy
  | "DISCONNECTED" // Terminal process no longer exists in backend (e.g., after project switch)
  | "PENDING_SPAWNS_CAPPED" // PtyClient.pendingSpawns admission cap hit (restart-storm guard)
  | "TERMINAL_ALREADY_LIVE" // Spawn rejected: the id already has a live owner (#11341)
  | "SPAWN_TIMEOUT" // No spawn result from the pty-host within the confirmation window (#12754)
  | "REQUIRED_PLUGIN_TOOLS" // Agent launch refused: plugin tools it requires weren't ready (#14096)
  | "PROJECT_NOT_READY" // Spawn refused: the project's repository is still being cloned (#16352)
  | "AGENT_UPDATING" // Spawn refused: the agent's CLI is being updated (#18599)
  | "UNKNOWN"; // Unknown error

/** Result of a spawn operation */
export interface SpawnResult {
  success: boolean;
  id: string;
  /**
   * Launch generation echoed from the spawn options so a stale result
   * arriving after a same-id respawn can't clear the successor's pending
   * spawn entry or mis-record its ledger resolution.
   */
  launchGeneration?: number;
  /**
   * A successful spawn's start time, `TerminalInfo.spawnedAt`: with the id it
   * names the incarnation, as session records and exits do.
   */
  spawnedAt?: number;
  error?: SpawnError;
}

/** Details of a spawn error */
export interface SpawnError {
  code: SpawnErrorCode;
  message: string;
  errno?: number;
  syscall?: string;
  path?: string;
  /** `REQUIRED_PLUGIN_TOOLS` only: where each required plugin's tools stood. */
  pluginTools?: RequiredPluginToolStatus[];
}

/** Crash type classification based on exit codes */
export type CrashType =
  | "OUT_OF_MEMORY"
  | "ASSERTION_FAILURE"
  | "SIGNAL_TERMINATED"
  | "UNKNOWN_CRASH"
  | "CLEAN_EXIT";

/**
 * `reason` on a `data-loss` status when the only views that missed the bytes
 * were cached: the host skipped live output for a project no window shows.
 * The pane repaints from the host snapshot once its view is back, so it gets
 * no discontinuity marker.
 */
export const HIDDEN_VIEW_SKIP_REASON = "hidden-view-skip";

/** Payload for terminal status events (flow control) */
export interface TerminalStatusPayload {
  id: string;
  status: TerminalFlowStatus;
  bufferUtilization?: number;
  pauseDuration?: number;
  reason?: string;
  /** Byte count discarded — only set when status is "data-loss". */
  droppedBytes?: number;
  timestamp: number;
}

/**
 * Lifecycle of one submit operation's ownership of an agent's composer (#11875).
 *
 * A submit owns the composer from its first body byte until it writes its
 * trailing Enter; the submit queue serialises that ownership so two prompts
 * can never merge into one. These states report on a submit that is taking
 * too long WITHOUT breaking that serialisation — the slow submit keeps the
 * lane, because the alternative (starting the next one) is what corrupted the
 * composer in the first place, and bytes already handed to the PTY cannot be
 * withdrawn.
 *
 * Only reported for submits that cross a threshold: a normal fast submit emits
 * nothing at all.
 *
 * - `slow`     — still in flight at SUBMIT_SLOW_THRESHOLD_MS. Ambient signal only.
 * - `stalled`  — still in flight at SUBMIT_STALLED_THRESHOLD_MS. Needs recovery.
 * - `settled`  — finished after having been reported slow or stalled. Clears the UI.
 * - `failed`   — `performSubmit` rejected. The submit is over, so the lane drains
 *                normally; the composer may hold a partial body, which is why this
 *                surfaces rather than being logged silently.
 */
export type TerminalSubmitStatusState = "slow" | "stalled" | "settled" | "failed";

/** Payload for submit-status events. One in-flight submit per terminal, so the
 *  terminal id is a sufficient correlator — no submission id is needed. */
/**
 * A condition a submission must still meet when it reaches the terminal's
 * submit lane (#12491), checked before any byte is written.
 *
 * `settled-prompt` admits only an agent waiting at a prompt with nothing typed
 * since it settled there (`evaluateWakeGate`), and abandons the trailing Enter
 * if input arrives between the body and the Enter. A refusal finalises the
 * submission `cancelled` with nothing written.
 *
 * `settled-prompt-strict` is the same check without mid-turn queueing, even
 * for a CLI that queues input while it works: a brief one assistant sends
 * another (#13496) is refused rather than taken in the middle of a turn. A
 * question the agent asked in prose still counts as its prompt (#14475).
 *
 * {@link ExactPromptGuard} is the strict check without that allowance, for
 * the run the line was meant for.
 *
 * `settled-prompt-notice` (#18300) is `settled-prompt` for a notice line: an
 * Enter a screen check held is still written once a quiet screen shows the
 * body alone in the composer, with nothing written to the pty since it.
 *
 * `no-choice-dialog` (#16209) is a caller's own prompt, sent as an unguarded
 * line is, refused only while the terminal's agent is observed waiting on a
 * choice dialog (`isAtChoiceDialog`), when it reaches the lane as well as when
 * it is handed over. A shell, a working agent, or one at its prompt takes it
 * as before.
 */
export type TerminalSubmitGuard =
  | "settled-prompt"
  | "settled-prompt-notice"
  | "settled-prompt-strict"
  | "no-choice-dialog"
  | ExactPromptGuard;

/**
 * `settled-prompt-exact` (#16015): only an agent waiting at its own prompt,
 * settled since the lane last wrote to it, never mid-turn and never at a
 * question, and only the run main checked the line against. A held prompt
 * waits for exactly that; a Decisions answer relaxes it (#16282).
 */
export interface ExactPromptGuard {
  kind: "settled-prompt-exact";
  /** The agent incarnation main read; another one holding the PTY refuses the line. */
  agentIncarnation?: number;
  /** The agent session main read, when known. One learned since is still that run. */
  agentSessionId?: string;
  /**
   * The agent main read as detected in the PTY (#18116): another one detected
   * there since, or none, is another run, though nothing respawned it.
   */
  agentId?: string;
  /**
   * Mid-turn too, when the host's own record says the agent's CLI queues
   * input (`capabilities.queuesInputWhileWorking`), never on input typed
   * since the turn began.
   */
  acceptWorking?: true;
  /** At a question the agent asked in prose as well as at its prompt. */
  acceptQuestion?: true;
  /**
   * The line carries a prompt an assistant had held for this one (#18554), so
   * writing it leaves out {@link TerminalInfoPayload.unheldPromptInput}.
   */
  heldPrompt?: true;
  /**
   * Only while the terminal still reports the Claude Code update observation
   * main read (#17908), by its `observedAt`, and it still names `/restart`: a
   * footer seen anew or cleared since is not what the person approved.
   */
  updateObservedAt?: number;
}

/** A submission's text as a run's first-prompt record, before it was written (#15521). */
export type FirstPromptCandidate = Omit<TerminalFirstPrompt, "via" | "at">;

export interface TerminalSubmitStatusPayload {
  id: string;
  state: TerminalSubmitStatusState;
}

/** The first send written to an agent run that had no first prompt (#15521). */
export interface TerminalFirstPromptPayload {
  id: string;
  firstPrompt: TerminalFirstPrompt;
}

/** An agent run's new title, as the host observed it from the output (#18369). */
export interface TerminalObservedTitlePayload {
  id: string;
  title: string;
}

/**
 * Per-target outcome from a fleet `broadcast-write`. `ok: true` means the
 * pty-host successfully called `pty.write()` for that target. `ok: false`
 * means the synchronous write threw — typically a dead pipe (EPIPE/EIO/EBADF/
 * ECONNRESET) — and the renderer should treat the target as gone.
 */
export interface BroadcastWriteTargetResult {
  id: string;
  ok: boolean;
  error?: { code?: string; message: string };
}

/**
 * Payload delivered to the renderer after a fleet broadcast write that had a
 * failure, or whose successes the renderer needs to clear a failed chip. An
 * all-ok write the renderer asked no successes for sends nothing.
 */
export interface BroadcastWriteResultPayload {
  results: BroadcastWriteTargetResult[];
}

/** Payload for host crash events */
export interface HostCrashPayload {
  code: number | null;
  signal: string | null;
  crashType: CrashType;
  timestamp: number;
}

/** Payload for host throttle events (memory pressure) */
export interface HostThrottlePayload {
  isThrottled: boolean;
  reason?: string;
  duration?: number;
  forced?: boolean;
  timestamp: number;
}

/**
 * The terminal hosts' memory pause as one app-wide reading for the UI (#12375),
 * ORed across every host shard by `HostMemoryPauseTracker`.
 */
export interface HostMemoryPauseSnapshot {
  /**
   * A pressure episode is open on at least one host: it paused output and its
   * pressure hasn't cleared since. A forced resume keeps the episode open while
   * that host still reports high memory.
   */
  active: boolean;
  /** At least one host has output paused right now. */
  paused: boolean;
  /** An episode has stayed open long enough to count as a stalled recovery. */
  stalled: boolean;
}

/** Payload for terminal reliability metrics (backpressure/suspend) */
/**
 * How the pty-host disposed of one resize request.
 *
 * `unchanged` is deliberately reported rather than swallowed: `TerminalProcess`
 * skips `IPty.resize()` when node-pty already holds the requested dimensions,
 * and that shortcut emits no SIGWINCH. A PTY sitting at the wrong geometry
 * while the renderer keeps re-asserting that same wrong geometry is exactly the
 * split this echo exists to expose (#11447, #11641), so the no-op path must
 * still report the dimensions the PTY actually holds.
 *
 * `deferred` means the call was accepted but the backend has not adopted it
 * yet, so the applied geometry is genuinely unknown. node-pty's Windows backend
 * queues resizes until ConPTY signals ready and updates its cached dimensions
 * only inside that deferred callback — reporting the pre-resize grid as
 * `applied` there would manufacture false agreement with xterm and hide the
 * very split this echo exists to catch.
 */
export type TerminalResizeOutcome =
  | "applied"
  | "unchanged"
  | "deferred"
  | "failed"
  | "rejected"
  | "exited";

/**
 * What the pty-host did with a resize request, and the geometry node-pty holds
 * afterwards.
 *
 * The applied dimensions are node-pty's own cached view of the request it
 * accepted — NOT a kernel read-back. `IPty.cols`/`rows` never round-trip a query
 * to the tty or ConPTY, so this cannot detect silent OS-level clamping. What it
 * does detect is application-level divergence: geometry a layer of ours dropped,
 * clamped, or failed to apply while xterm moved on without it.
 */
export interface TerminalResizeResult {
  /** Incarnation the host actually touched; `null` when the id was never launched. */
  launchGeneration: number | null;
  requestedCols: number;
  requestedRows: number;
  /** Geometry node-pty holds after the attempt; `null` when no live PTY was resized. */
  appliedCols: number | null;
  appliedRows: number | null;
  outcome: TerminalResizeOutcome;
  /** Present only for `failed` — the message `IPty.resize()` threw. */
  error?: string;
}

export interface TerminalReliabilityMetricPayload {
  terminalId: string;
  metricType:
    | "pause-start"
    | "pause-end"
    | "suspend"
    | "pending-byte-cap-hit"
    | "pending-bytes-gauge"
    | "throughput-rate"
    | "tier-transition"
    | "pause-duration-gauge"
    | "queue-depth-gauge"
    | "data-loss-count"
    | "buffer-memory-gauge"
    | "ipc-cap-drop";
  timestamp: number;
  durationMs?: number;
  bufferUtilization?: number;
  shardIndex?: number;
  totalPendingBytes?: number;
  perTerminal?: Array<{ terminalId: string; pendingBytes: number }>;
  totalBytesPerSecond?: number;
  pauseCountDelta?: number;
  perTerminalThroughput?: Array<{
    terminalId: string;
    bytesPerSecond: number;
    avgPacketSizeBytes: number;
  }>;
  /** Previous activity tier — only set when metricType is "tier-transition". */
  tierTransitionFrom?: PtyHostActivityTier;
  /** New activity tier — only set when metricType is "tier-transition". */
  tierTransitionTo?: PtyHostActivityTier;
  /** Call-site label identifying which path drove the transition. */
  tierTransitionReason?: string;
  /** Snapshot of pause-coordinator holds at transition time (sorted, possibly empty). */
  tierTransitionHeldTokens?: string[];
  /**
   * Used by `pause-duration-gauge`: per-paused-terminal held duration sampled
   * at the metric tick. Field name `heldDurationMs` distinguishes the gauge
   * (a point-in-time state) from `durationMs` on `pause-end` (a span resolved
   * at resume).
   */
  perTerminalHeld?: Array<{ terminalId: string; heldDurationMs: number }>;
  /**
   * Used by `pause-duration-gauge`: terminals the host's previous gauge
   * reported held that are no longer paused, named once. Absence from
   * `perTerminalHeld` means nothing on its own: each PTY shard reports only
   * its own terminals, and Main hands each project view only its own entries.
   */
  clearedTerminalIds?: string[];
  /**
   * Used by `queue-depth-gauge`: per-terminal queue depth for the live IPC
   * and per-window MessagePort paths. Excludes the FUTURE_SAB path
   * (dead in production) so the dead-code and live paths stay independently
   * observable. The `layer` discriminator lets consumers split per-path
   * attribution in one pass.
   */
  perTerminalQueueDepth?: Array<{
    terminalId: string;
    layer: "ipc" | "port";
    pendingBytes: number;
  }>;
  /**
   * Used by `data-loss-count`: number of bytes dropped since the last tick.
   * Always paired with `dataLossCountDelta` (one or more chunks may be
   * dropped per drop event).
   */
  droppedBytesDelta?: number;
  /** Used by `data-loss-count`: number of drop events since the last tick. */
  dataLossCountDelta?: number;
  /**
   * Used by `buffer-memory-gauge`: aggregate estimated scrollback-buffer memory
   * across all terminals, in bytes (`Σ scrollbackLines × cols × 12`). This is the
   * raw typed-array baseline (3 uint32s per cell) — a comparator for attribution,
   * not a precise heap measure. Excludes pending/queue bytes (those are reported
   * by `pending-bytes-gauge` / `queue-depth-gauge`) so the two never double-count.
   */
  estimatedBufferMemoryBytes?: number;
  /**
   * Used by `buffer-memory-gauge`: per-terminal scrollback-buffer estimate, sorted
   * descending by `scrollbackEstimateBytes` so the heaviest contributor is first.
   * This is the attribution signal that lets the governor (and operators) see which
   * terminals drive buffer memory under sustained warning-band pressure.
   */
  perTerminalBufferMemory?: Array<{
    terminalId: string;
    scrollbackEstimateBytes: number;
    scrollbackLines: number;
    /**
     * Lines the mirror buffer actually holds (from the analysis worker's
     * isolate self-report), when a fresh sample exists — the estimate is then
     * `actualBufferLines × cols × 12` instead of assuming a full cap. Null
     * when unreported (in-thread mode, worker just respawned).
     */
    actualBufferLines?: number | null;
    cols: number;
  }>;
}

/**
 * Messages sent from Renderer → Pty Host via MessagePort (direct channel).
 * These bypass the Main process for low-latency terminal input.
 */
export type RendererToPtyHostMessage =
  | {
      type: "write";
      id: string;
      data: string;
      traceId?: string;
      /** Who sent it (#18528); absent when nothing named the sender. */
      writer?: TerminalInputWriter;
    }
  | { type: "resize"; id: string; cols: number; rows: number }
  | {
      type: "ack";
      id: string;
      bytes: number;
      /**
       * Flat `[start, end, ...]` stream ranges of output the host granted this
       * view (`answered` on `data`) that it has now parsed or dropped, and of
       * those, the ones whose queries it hands back to the host (#18367).
       */
      settled?: number[];
      returned?: number[];
    }
  // Worker-ingest routing control (issue #10960). `engage` flips the host's
  // routing for this terminal from the window port to its dedicated worker
  // port; the host answers with `worker-ingest-engaged` on the window port,
  // FIFO behind the final window-routed chunk. `release` flips routing back
  // and posts the `ingest-detached` sentinel (carrying `drainId`) on the
  // dedicated port, FIFO behind the final worker-routed chunk.
  | { type: "worker-ingest-engage"; id: string }
  | { type: "worker-ingest-release"; id: string; drainId: number }
  // Snapshot fence (Remote Hosts: a remote endpoint's stream bridge in main,
  // never a renderer). The host flushes what the port batcher holds for the
  // terminal, posts `serialize-fence` back FIFO behind it, and only then takes
  // the snapshot it answers with in `serialized-state`: every byte before the
  // fence is in the snapshot, every byte after it is not.
  | { type: "serialize-fence"; id: string; requestId: number }
  // Whether a remote endpoint's client is reading the stream (its bridge,
  // never a renderer). While it is, its xterm.js answers the terminals'
  // queries and the host's headless mirror stays silent (#18185).
  | { type: "client-presence"; present: boolean };

/**
 * Messages sent from Pty Host → Renderer via MessagePort (direct channel).
 * These bypass the Main process for low-latency terminal output.
 *
 * `tier-changed` reconciles the renderer's dedupe baseline when the host
 * rewrites a terminal's activity tier on its own (window connect/disconnect/
 * project switch via `recomputeActivityTiers`). It rides the same per-window
 * MessagePort as `data`, so it is FIFO-ordered ahead of any subsequently
 * suppressed/emitted chunk — routing it through the Main process instead would
 * race the direct data path and lose that ordering guarantee.
 *
 * `terminal-status` carries a per-window `data-loss` pulse for the multi-window
 * fan-out case: when one window's batcher accepts a chunk but another window's
 * is saturated, the loss is local to the saturated window. The Main-process
 * `terminal-status` event is a broadcast to every window, so it can't signal a
 * single window without falsely alerting the ones that received the data. This
 * variant rides the saturated window's own MessagePort instead, FIFO-ordered
 * with its data so the discontinuity marker lands in the right place.
 */
export type PtyHostToRendererMessage =
  | {
      type: "data";
      id: string;
      data: Uint8Array;
      bytes: number;
      /** End offset in the renderer-bound stream (see SnapshotContinuation). */
      streamEnd?: number;
      /**
       * Only on a local window's port, with `streamEnd`: flat `[start, end,
       * ...]` stream ranges of this batch whose queries the view answers
       * (#18367). The host answers the rest. Absent everywhere else, where
       * the view answers what it parses.
       */
      answered?: number[];
    }
  | {
      type: "tier-changed";
      id: string;
      tier: "active" | "background";
    }
  // Engage-barrier marker (issue #10960): the host switched this terminal's
  // routing to its dedicated worker port. Rides the window port FIFO behind
  // the final window-routed chunk (window batcher flushed first), so on
  // receipt the renderer knows every pre-switch byte has been relayed to the
  // worker and can activate direct port ingest.
  | {
      type: "worker-ingest-engaged";
      id: string;
    }
  | {
      type: "terminal-status";
      id: string;
      status: TerminalFlowStatus;
      bufferUtilization?: number;
      /** Byte count discarded — only set when status is "data-loss". */
      droppedBytes?: number;
      timestamp: number;
    }
  // Only from a remote host's relayed port: output the view is missing cannot
  // be replayed (the host's replay ring moved past it, or the PTY restarted),
  // so discard what the terminal shows and repaint from `snapshot` — or leave
  // it cleared when null. Output after the reset follows on the same port.
  | {
      type: "reset";
      id: string;
      snapshot: SerializedTerminalSnapshot | null;
    }
  // Answers to a `serialize-fence` (see RendererToPtyHostMessage); main only.
  | { type: "serialize-fence"; id: string; requestId: number }
  | {
      type: "serialized-state";
      id: string;
      requestId: number;
      state: SerializedTerminalSnapshot | null;
    };

/** Per-process resource breakdown entry */
export interface TerminalResourceProcess {
  pid: number;
  comm: string;
  cpuPercent: number;
  memoryKb: number;
}

/** Aggregated resource sample for a single terminal */
export interface TerminalResourceSample {
  cpuPercent: number;
  memoryKb: number;
  breakdown: TerminalResourceProcess[];
  /** Processes in the tree; `breakdown` holds at most ten of them. */
  processCount?: number;
}

/** Batched resource metrics for all monitored terminals */
export type TerminalResourceBatchPayload = Record<string, TerminalResourceSample>;
