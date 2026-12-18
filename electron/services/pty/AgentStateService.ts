import { z } from "zod/mini";
import { events } from "../events.js";
import { nextAgentState, getStateChangeTimestamp, type AgentEvent } from "../AgentStateMachine.js";
import { formatErrorMessage } from "../../../shared/utils/errorMessage.js";
// AgentState type used implicitly via TerminalInfo.agentState
import {
  AgentStateChangedSchema,
  AgentStateTransitionDroppedSchema,
  AgentCompletedSchema,
  AgentKilledSchema,
  type AgentStateChangeTrigger,
  type AgentStateTransitionDropReason,
} from "../../schemas/agent.js";

import type { AgentActivityObservationResult } from "./AgentActivityTemperature.js";
import type { TerminalInfo } from "./types.js";
import { ActivityHeadlineGenerator } from "../ActivityHeadlineGenerator.js";
import { checkResultsEqual, detectCheckResult } from "./CheckResultDetector.js";
import {
  findHandback,
  keepFirstObservation,
  rawHandbackText,
  type HandbackHit,
} from "./HandbackDetector.js";
import { reportRunHandback } from "./runHandback.js";
import { clearUpdateInstalled } from "./claudeUpdateObservation.js";
import { markPromptUnseen, notePromptSeen, seesPromptFirst } from "./promptUnseen.js";
import type { AgentState, ApprovalKind, WaitingReason } from "../../../shared/types/agent.js";
import type { TerminalCheckResult } from "../../../shared/types/checkResult.js";

// States where the agent has just settled out of "working" — the moment a
// just-finished check's summary lines sit at the tail of the semantic buffer.
const CHECK_SETTLE_STATES: ReadonlySet<AgentState> = new Set([
  "idle",
  "waiting",
  "completed",
  "exited",
]);

// Settles a handback marker is looked for at (#12488). Narrower than the check
// set: only a transition OUT of `working` counts, because a marker is only the
// agent's answer once it has worked on the prompt, and an agent that mentions
// the marker mid-task is still working. `idle` is left out — from `working` it
// is only reachable by a kill.
const HANDBACK_SETTLE_STATES: ReadonlySet<AgentState> = new Set(["waiting", "completed", "exited"]);

// Hysteresis tunables. Window is conservative — long enough to absorb
// sub-second flip races (timeout/heuristic firing right after input/output)
// without masking real direction changes (LLM output gaps run 1–5s).
const HIGH_CONFIDENCE_THRESHOLD = 0.85;
const HYSTERESIS_WINDOW_MS = 500;

// Direction grouping for hysteresis. "active" = agent is producing work;
// "passive" = agent is paused/done. A low-confidence cross between groups
// inside the window is what we suppress. Note this is intentionally distinct
// from `ACTIVE_AGENT_STATES` in shared/types/agent.ts, which classifies
// states by "agent still present" (used for close-confirmation/eviction).
function getStateGroup(state: AgentState): "active" | "passive" {
  switch (state) {
    case "working":
    case "directing":
      return "active";
    case "idle":
    case "waiting":
    case "completed":
    case "exited":
      return "passive";
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

function isOppositeDirectionTransition(from: AgentState, to: AgentState): boolean {
  return getStateGroup(from) !== getStateGroup(to);
}

// Lifecycle events bypass hysteresis entirely — exit/kill/respawn are
// authoritative signals, not confidence estimates. Suppressing one could
// strand the UI on "working" after the agent has already terminated.
function isLifecycleEvent(event: AgentEvent): boolean {
  return event.type === "exit" || event.type === "kill" || event.type === "respawn";
}

/**
 * How long the screen must have kept changing after a usage-limit banner, in
 * the turn that settles, before the pane counts as working again (#16136).
 * Canopy's turn hold, for the same reason: a local command such as `/usage`
 * on a spent account draws once and stops, however long the monitor takes to
 * call the turn over, and is no sign the account took a turn.
 */
export const USAGE_LIMIT_WORK_HOLD_MS = 3_000;

/**
 * Whether a pane that showed a usage-limit banner has worked since (#16136),
 * read at each settle out of `working`. A settle on an error is how the
 * classifier reads a limit banner in the transcript: the user's "continue" on
 * a spent account hits it again, often with the old banner still in view. Any
 * other settle clears the memory once the visible content (spinners and
 * tickers aside, `lastOutputChangeAt`) went on changing past the hold after
 * both the turn's start and the banner, so a limit retried and lifted within
 * one turn counts too. An exit, or a new session in the pane, runs on the
 * same account and keeps it.
 */
function noteUsageLimitProgress(
  terminal: TerminalInfo,
  previousState: AgentState,
  workingSince: number | undefined,
  newState: AgentState
): void {
  const observedAt = terminal.usageLimitObservedAt;
  if (observedAt === undefined || previousState !== "working") return;
  if (newState === "working" || newState === "exited") return;
  if (newState === "waiting" && terminal.waitingReason === "error") return;
  const workedFrom = Math.max(workingSince ?? observedAt, observedAt);
  const changedAt = terminal.lastOutputChangeAt;
  if (changedAt === undefined || changedAt - workedFrom < USAGE_LIMIT_WORK_HOLD_MS) return;
  terminal.usageLimitObservedAt = undefined;
}

// Backend-side identity used when routing agent-state events (who is this
// event about?). Detection wins; during the boot window the launch hint is
// used so a cold-launched agent's first state transitions carry a stable
// agentType.
function getLiveAgentId(terminal: TerminalInfo): string | undefined {
  return terminal.detectedAgentId ?? terminal.launchAgentId;
}

/**
 * Service responsible for agent state machine logic and event emission.
 * Handles state transitions, trigger inference, and emits validated agent events.
 */
export class AgentStateService {
  private headlineGenerator = new ActivityHeadlineGenerator();

  /**
   * Best-effort diagnostic emit. Wraps `events.emit` in try/catch — diagnostics
   * must never break detection (lesson #1317). Failures are logged but do not
   * propagate. Returns true on a successful, schema-valid emit.
   */
  private emitTransitionDropped(
    terminal: TerminalInfo,
    payload: {
      outcome: AgentStateTransitionDropReason;
      currentState: AgentState;
      attemptedState?: AgentState;
      trigger?: AgentStateChangeTrigger;
      confidence?: number;
      cwd?: string;
      spawnedAt?: number;
      terminalSpawnedAt?: number;
      reason?: string;
      validationErrors?: string[];
    }
  ): void {
    const effectiveAgentId = terminal.detectedAgentId ?? terminal.launchAgentId;
    const dropPayload = {
      terminalId: terminal.id,
      ...(effectiveAgentId ? { agentId: effectiveAgentId } : {}),
      ...(terminal.worktreeId ? { worktreeId: terminal.worktreeId } : {}),
      ...(terminal.traceId ? { traceId: terminal.traceId } : {}),
      timestamp: Date.now(),
      ...payload,
    };
    const validated = AgentStateTransitionDroppedSchema.safeParse(dropPayload);
    if (!validated.success) {
      console.error(
        "[AgentStateService] Invalid agent:state-transition-dropped payload:",
        z.prettifyError(validated.error)
      );
      return;
    }
    try {
      events.emit("agent:state-transition-dropped", validated.data);
    } catch (err) {
      console.error(
        "[AgentStateService] Failed to emit agent:state-transition-dropped:",
        formatErrorMessage(err, "unknown emit failure")
      );
    }
  }

  private normalizeConfidence(confidence: number): number {
    if (!Number.isFinite(confidence)) {
      return 0.5;
    }
    if (confidence < 0) return 0;
    if (confidence > 1) return 1;
    return confidence;
  }

  inferTrigger(event: AgentEvent): AgentStateChangeTrigger {
    switch (event.type) {
      case "input":
        return "input";
      case "output":
        return "output";
      case "busy":
        return "activity";
      case "prompt":
        return "activity";
      case "exit":
        return "exit";
      case "kill":
        return "exit";
      case "start":
        return "activity";
      case "error":
        return "activity";
      case "completion":
        return "activity";
      case "respawn":
        return "activity";
      case "watchdog-timeout":
        return "timeout";
      default: {
        const _exhaustive: never = event;
        return _exhaustive;
      }
    }
  }

  /**
   * Infer confidence level based on event type and trigger.
   */
  inferConfidence(event: AgentEvent, trigger: AgentStateChangeTrigger): number {
    if (trigger === "input" || trigger === "exit") {
      return 1.0;
    }

    if (trigger === "output") {
      return 1.0;
    }

    if (trigger === "activity") {
      return 1.0;
    }

    if (trigger === "heuristic") {
      if (event.type === "busy") {
        return 0.9;
      }
      if (event.type === "prompt") {
        return 0.75;
      }
      if (event.type === "start") {
        return 0.7;
      }
      if (event.type === "error") {
        return 0.65;
      }
    }

    if (trigger === "ai-classification") {
      return 0.85;
    }

    if (trigger === "timeout") {
      return 0.6;
    }

    return 0.5;
  }

  /**
   * Update agent state based on an event.
   * Emits state change events and specific completion/failure events.
   * Returns true if state changed, false otherwise.
   *
   * The optional `temperature` argument carries the live `AgentActivityTemperature`
   * observation that drove this transition (only the activity-detector path
   * has one — `transitionState` callers pass `undefined`). When present, the
   * `temperature`/`heatAdded`/`changedChars` fields are attached to the emitted
   * `agent:state-changed` event for diagnostics; the `suppressed` flag is
   * intentionally NOT carried (resize-quiet signal, separate semantics).
   */
  updateAgentState(
    terminal: TerminalInfo,
    event: AgentEvent,
    trigger?: AgentStateChangeTrigger,
    confidence?: number,
    waitingReason?: WaitingReason,
    sessionCost?: number,
    sessionTokens?: number,
    temperature?: AgentActivityObservationResult,
    promptDrawnAt?: number,
    approvalKind?: ApprovalKind
  ): boolean {
    // Detection wins; fall back to the launch hint during the boot window.
    // May be undefined for runtime-detected-only flows; consumers fall back to
    // terminalId for routing.
    const effectiveAgentId = terminal.detectedAgentId ?? terminal.launchAgentId;

    const previousState = terminal.agentState || "idle";
    const previousStateChange = terminal.lastStateChange;
    const newState = nextAgentState(previousState, event);

    if (newState === previousState) {
      this.emitTransitionDropped(terminal, {
        outcome: "no-op",
        currentState: previousState,
        attemptedState: newState,
        ...(trigger ? { trigger } : {}),
        ...(confidence !== undefined ? { confidence: this.normalizeConfidence(confidence) } : {}),
      });
      return false;
    }

    const inferredTrigger = trigger ?? this.inferTrigger(event);
    const inferredConfidence = this.normalizeConfidence(
      confidence ?? this.inferConfidence(event, inferredTrigger)
    );

    // Hysteresis guard: drop opposite-direction low-confidence transitions
    // that arrive shortly after a high-confidence transition settled the
    // state. Lifecycle events (exit/kill/respawn) and high-confidence events
    // always pass through.
    if (
      terminal.hysteresisLockedUntil !== undefined &&
      performance.now() < terminal.hysteresisLockedUntil &&
      !isLifecycleEvent(event) &&
      inferredConfidence < HIGH_CONFIDENCE_THRESHOLD &&
      isOppositeDirectionTransition(previousState, newState)
    ) {
      if (process.env.DAINTREE_VERBOSE) {
        console.log(
          `[AgentStateService] Suppressed low-confidence ${inferredTrigger} ` +
            `(${inferredConfidence}) ${previousState} → ${newState} for ${terminal.id} ` +
            `within hysteresis window`
        );
      }
      this.emitTransitionDropped(terminal, {
        outcome: "hysteresis",
        currentState: previousState,
        attemptedState: newState,
        trigger: inferredTrigger,
        confidence: inferredConfidence,
        cwd: terminal.cwd,
        reason: "Opposite-direction low-confidence transition within hysteresis window",
      });
      return false;
    }

    // Build and validate state change payload BEFORE mutating terminal state.
    const timestamp = getStateChangeTimestamp();

    // Parse a structured check result from recent output as the agent settles
    // out of "working". Only a NEW (changed) result is attached to the event,
    // so working↔waiting flapping doesn't spam identical updates (issue #10682).
    // Stored on the terminal AFTER validation succeeds (see the commit block).
    const newCheckResult = this.detectCheckResultOnSettle(terminal, newState, event, timestamp);
    // Same moment, for a handback marker a submission asked for (#12488).
    // Stored, and its request retired, only once validation succeeds.
    const handbackHit = this.detectHandbackOnSettle(
      terminal,
      previousState,
      newState,
      event,
      timestamp
    );

    // A respawn is the detector seeing a new agent take over a PTY whose last
    // one exited, and it is the only boundary `spawnedAt` cannot express — the
    // PTY never restarted (#12535). Computed here so the event carries the
    // value the commit block is about to store; every other event carries the
    // count unchanged, so a subscriber reading it never has to guess whether a
    // transition was a new session.
    // `?? 0` guards a record built before the field existed: NaN here would
    // fail the payload schema and drop every transition this terminal makes,
    // which is a far worse failure than counting its first session as zero.
    const nextIncarnation = (terminal.agentIncarnation ?? 0) + (event.type === "respawn" ? 1 : 0);

    const stateChangePayload = {
      agentId: effectiveAgentId,
      state: newState,
      previousState,
      timestamp,
      agentIncarnation: nextIncarnation,
      traceId: terminal.traceId,
      terminalId: terminal.id,
      cwd: terminal.cwd,
      trigger: inferredTrigger,
      confidence: inferredConfidence,
      // Read here rather than by the subscriber: by the time the event reaches
      // Main the terminal may be gone, and a kill's edge is otherwise
      // indistinguishable from the agent settling on its own.
      ...(terminal.wasKilled || terminal.gracefullyClosing
        ? { terminalClosing: true as const }
        : {}),
      ...(newState === "waiting" && waitingReason ? { waitingReason } : {}),
      ...(newState === "waiting" && waitingReason === "approval" && approvalKind
        ? { approvalKind }
        : {}),
      ...((newState === "completed" || newState === "exited") && sessionCost != null
        ? { sessionCost }
        : {}),
      ...((newState === "completed" || newState === "exited") && sessionTokens != null
        ? { sessionTokens }
        : {}),
      // Carry exit metadata on the settling event itself so subscribers learn
      // pass/fail synchronously with the state transition. The exit event is
      // the only AgentEvent that holds an exit code; pattern/timeout-driven
      // completions have none. Signal is the raw node-pty value (no 128+signum
      // POSIX decode — wrong on Windows, lesson #7028).
      ...((newState === "completed" || newState === "exited") && event.type === "exit"
        ? {
            exitCode: event.code,
            ...(event.signal !== undefined ? { exitSignal: event.signal } : {}),
          }
        : {}),
      ...(temperature
        ? {
            temperature: temperature.temperature,
            heatAdded: temperature.heatAdded,
            changedChars: temperature.changedChars,
          }
        : {}),
      ...(newCheckResult ? { lastCheckResult: newCheckResult } : {}),
      // An early observation made outside `working` retired its code, so the
      // settle finds nothing to detect; it still owes the renderer the marker
      // it saw. One made while working left the code open for this check.
      ...(handbackHit
        ? { lastHandback: handbackHit.handback }
        : terminal.lastHandbackUnpublished && newState !== "working" && terminal.lastHandback
          ? { lastHandback: terminal.lastHandback }
          : {}),
    };

    const validatedStateChange = AgentStateChangedSchema.safeParse(stateChangePayload);
    if (!validatedStateChange.success) {
      const validationErrors = z.prettifyError(validatedStateChange.error).split("\n");
      console.error(
        "[AgentStateService] Invalid agent:state-changed payload:",
        z.prettifyError(validatedStateChange.error)
      );
      this.emitTransitionDropped(terminal, {
        outcome: "schema-invalid",
        currentState: previousState,
        attemptedState: newState,
        trigger: inferredTrigger,
        confidence: inferredConfidence,
        cwd: terminal.cwd,
        reason: "agent:state-changed payload failed Zod validation",
        validationErrors,
      });
      return false;
    }

    // Commit all mutations atomically.
    terminal.agentState = newState;
    terminal.lastStateChange = timestamp;
    // Moves only on an accepted respawn, and only once the transition has
    // passed every gate above — a dropped or schema-invalid transition must not
    // advance the session count it never published (#12535).
    terminal.agentIncarnation = nextIncarnation;

    // Persist the parsed check result post-validation (#10682). A respawn
    // starts a new session, so any prior run's result is dropped — even though
    // the old summary may still sit in the semantic buffer.
    if (event.type === "respawn") {
      terminal.lastCheckResult = undefined;
    } else if (newCheckResult) {
      terminal.lastCheckResult = newCheckResult;
    }

    // A respawn is a new session: its predecessor's handback and any request
    // still outstanding belong to a conversation that no longer exists (#12488).
    // A hit fires its code once. An exit or kill ends the session too, after the
    // exit settle has had its look.
    if (event.type === "respawn") {
      terminal.lastHandback = undefined;
      terminal.lastHandbackUnpublished = false;
      terminal.handbackTracker?.clear();
    } else {
      if (handbackHit) {
        terminal.lastHandback = handbackHit.handback;
        terminal.handbackTracker?.retire(handbackHit.code);
        // The settle retires the code, so its capture is a scheduled run's
        // report (#15982), whether or not the output check saw it first.
        reportRunHandback(terminal, handbackHit, timestamp);
      }
      if (newState !== "working") terminal.lastHandbackUnpublished = false;
      if (event.type === "exit" || event.type === "kill") {
        terminal.handbackTracker?.clear();
      }
    }

    // A respawn starts a run and an exit or kill ends one: an update footer
    // belongs to the run that showed it (#17905).
    if (
      event.type === "respawn" ||
      event.type === "exit" ||
      event.type === "kill" ||
      newState === "exited"
    ) {
      clearUpdateInstalled(terminal, timestamp);
    }

    // Refresh the hysteresis lock only when a high-confidence transition
    // actually crosses the active/passive boundary. Lifecycle events clear
    // the lock to prevent cross-session leakage.
    if (isLifecycleEvent(event)) {
      terminal.hysteresisLockedUntil = undefined;
    } else if (
      inferredConfidence >= HIGH_CONFIDENCE_THRESHOLD &&
      isOppositeDirectionTransition(previousState, newState)
    ) {
      terminal.hysteresisLockedUntil = performance.now() + HYSTERESIS_WINDOW_MS;
    }

    delete terminal.approvalHeldSince;
    if (newState === "waiting") {
      terminal.waitingReason = waitingReason;
      terminal.approvalKind = waitingReason === "approval" ? approvalKind : undefined;
    } else {
      terminal.waitingReason = undefined;
      terminal.approvalKind = undefined;
    }
    if (newState !== "working") delete terminal.workingDialogVisible;
    // A respawn starts a run that has shown no prompt yet (#18014).
    if (event.type === "respawn") markPromptUnseen(terminal, timestamp);
    else notePromptSeen(terminal, promptDrawnAt);

    noteUsageLimitProgress(terminal, previousState, previousStateChange, newState);

    events.emit("agent:state-changed", validatedStateChange.data);
    this.emitTerminalActivity(terminal);

    return true;
  }

  /**
   * A waiting agent's reason re-read off its settled screen while it stayed
   * idle (#16093). The FSM drops a same-state event before it looks at the
   * reason, so this is its own path: no transition, published as a
   * `waiting → waiting` change carrying the new reason. The monitor sends one
   * only for a screen showing the agent's input row empty, so `observedAt` is
   * a settle at the prompt like any other, and the send gate measures typing
   * from it; input that landed after it still holds a send. The exception is
   * an `approval`, sent with a dialog in that row's place (#16209), at which
   * no send is admitted. Refused unless the
   * agent is waiting, the reason differs, and nothing has settled it since.
   * The one same-reason update is a run's first sight of its own empty input
   * row (#18018), read at `promptDrawnAt`: the settle before it gave its
   * reason off a screen the CLI hadn't drawn yet. One read before a later
   * settle that agreed with it, or carried no reason, landed is still that
   * sight, unless anything was typed since it was read, and leaves that
   * settle where it is. A selector swapped for another at the same reason is
   * news too (#18170): `approvalKind` names which one, read off the same
   * screen, which shows a selector, so no draft. `acceptTie` takes a reading
   * made in the same millisecond as the last settle.
   */
  updateWaitingReason(
    terminal: TerminalInfo,
    waitingReason: WaitingReason,
    observedAt: number,
    promptDrawnAt?: number,
    approvalKind?: ApprovalKind,
    acceptTie = false
  ): boolean {
    if (terminal.agentState !== "waiting") return false;
    // A dialog read after the hold, even one dropped below as no news, is a
    // dialog (#18538): a monitor rebuilt since the hold never knew of it. One
    // read before it, queued from a slot since replaced, is not.
    if (
      waitingReason === "approval" &&
      terminal.approvalHeldSince !== undefined &&
      observedAt > terminal.approvalHeldSince
    ) {
      delete terminal.approvalHeldSince;
    }
    const kind = waitingReason === "approval" ? approvalKind : undefined;
    const firstSight = seesPromptFirst(terminal, waitingReason, promptDrawnAt);
    if (terminal.waitingReason === waitingReason && terminal.approvalKind === kind && !firstSight) {
      return false;
    }
    if (
      terminal.lastStateChange !== undefined &&
      (acceptTie ? observedAt < terminal.lastStateChange : observedAt <= terminal.lastStateChange)
    ) {
      const agreed =
        terminal.waitingReason === undefined || terminal.waitingReason === waitingReason;
      const typedSince =
        terminal.lastTypedInputAt !== undefined &&
        promptDrawnAt !== undefined &&
        terminal.lastTypedInputAt >= promptDrawnAt;
      if (!firstSight || !agreed || typedSince) return false;
      // Never ahead of the clock: a keystroke in the same millisecond still holds.
      observedAt = terminal.lastStateChange;
    }

    const confidence = this.normalizeConfidence(0.9);
    const payload = {
      agentId: terminal.detectedAgentId ?? terminal.launchAgentId,
      state: "waiting" as const,
      previousState: "waiting" as const,
      timestamp: observedAt,
      agentIncarnation: terminal.agentIncarnation ?? 0,
      traceId: terminal.traceId,
      terminalId: terminal.id,
      cwd: terminal.cwd,
      trigger: "heuristic" as const,
      confidence,
      waitingReason,
      ...(kind !== undefined ? { approvalKind: kind } : {}),
    };
    const validated = AgentStateChangedSchema.safeParse(payload);
    if (!validated.success) {
      this.emitTransitionDropped(terminal, {
        outcome: "schema-invalid",
        currentState: "waiting",
        attemptedState: "waiting",
        trigger: "heuristic",
        confidence,
        cwd: terminal.cwd,
        reason: "waiting-reason update failed Zod validation",
        validationErrors: z.prettifyError(validated.error).split("\n"),
      });
      return false;
    }

    terminal.waitingReason = waitingReason;
    terminal.approvalKind = kind;
    if (waitingReason !== "approval") delete terminal.approvalHeldSince;
    terminal.lastStateChange = observedAt;
    notePromptSeen(terminal, promptDrawnAt);
    events.emit("agent:state-changed", validated.data);
    this.emitTerminalActivity(terminal);
    return true;
  }

  /**
   * Parse the recent semantic buffer for a test/lint/build summary as the agent
   * settles out of "working" (issue #10682). Pure read — the caller stores the
   * result post-validation. Returns it ONLY when it differs from the stored
   * result, so the event carries it just once and the original `ranAt` is
   * preserved across repeat detections of the same run. Skips respawns, whose
   * buffer still holds the prior session's (now irrelevant) summary.
   */
  private detectCheckResultOnSettle(
    terminal: TerminalInfo,
    newState: AgentState,
    event: AgentEvent,
    timestamp: number
  ): TerminalCheckResult | undefined {
    if (event.type === "respawn") return undefined;
    if (!CHECK_SETTLE_STATES.has(newState)) return undefined;

    const detected = detectCheckResult(terminal.semanticBuffer.join("\n"), timestamp);
    if (!detected) return undefined;

    if (checkResultsEqual(terminal.lastCheckResult, detected)) {
      // Same check as last time — keep the original timestamp, emit nothing new.
      return undefined;
    }

    return detected;
  }

  /**
   * Look for a handback marker as the agent settles out of "working" (#12488).
   * Pure read — the caller stores the result and retires the request after
   * validation. Returns immediately for a terminal holding no request, so the
   * detector never runs for terminals nobody asked about. Only requests whose
   * submission reached the pty are looked for, and only at a settle out of
   * `working` — never mid-task. The screen still holds the echoed instruction,
   * which the detector rejects by its placeholder. Skips respawns and kills,
   * whose buffer belongs to a session that is gone or was cut short.
   */
  private detectHandbackOnSettle(
    terminal: TerminalInfo,
    previousState: AgentState,
    newState: AgentState,
    event: AgentEvent,
    timestamp: number
  ): HandbackHit | undefined {
    const tracker = terminal.handbackTracker;
    if (tracker === undefined) return undefined;
    if (event.type === "respawn" || event.type === "kill") return undefined;
    if (previousState !== "working" || !HANDBACK_SETTLE_STATES.has(newState)) return undefined;

    const delivered = tracker.deliveredRequests();
    if (delivered.length === 0) return undefined;
    const hit = findHandback(
      [
        { read: () => tracker.screenText(), rendered: true },
        { read: () => rawHandbackText(terminal.semanticBuffer), rendered: false },
      ],
      delivered,
      timestamp
    );
    if (hit === undefined) return undefined;
    return { ...hit, handback: keepFirstObservation(terminal.lastHandback, hit.handback) };
  }

  /**
   * Transition agent state from an external observer.
   * Validates session token to prevent stale observations.
   *
   * Returns `boolean` (load-bearing for `electron/ipc/handlers/terminal/io.ts:225`
   * and the main-side `PtyClient.transitionState` `Promise<boolean>` resolver).
   * The richer `reason` discriminator lives on the bus event emitted by this
   * service, not the return value — see `PtyManager.transitionState` for the
   * `transition-result` wire `reason` derivation.
   */
  transitionState(
    terminal: TerminalInfo,
    event: AgentEvent,
    trigger: AgentStateChangeTrigger,
    confidence: number,
    spawnedAt?: number
  ): boolean {
    // Validate session token if provided
    if (spawnedAt !== undefined && terminal.spawnedAt !== spawnedAt) {
      if (process.env.DAINTREE_VERBOSE) {
        console.log(
          `[AgentStateService] Rejected stale state transition for ${terminal.id} ` +
            `(session ${spawnedAt} vs current ${terminal.spawnedAt})`
        );
      }
      this.emitTransitionDropped(terminal, {
        outcome: "stale-session",
        currentState: terminal.agentState || "idle",
        trigger,
        confidence: this.normalizeConfidence(confidence),
        cwd: terminal.cwd,
        spawnedAt,
        terminalSpawnedAt: terminal.spawnedAt,
        reason: "External observer's spawnedAt token did not match the live session",
      });
      return false;
    }

    return this.updateAgentState(terminal, event, trigger, confidence);
  }

  emitAgentCompleted(terminal: TerminalInfo, exitCode: number): void {
    const liveAgentId = getLiveAgentId(terminal);
    if (!liveAgentId) {
      return;
    }

    const completedAt = Date.now();
    const duration = Math.max(0, completedAt - terminal.spawnedAt);

    const completedPayload = {
      agentId: liveAgentId,
      exitCode,
      duration,
      timestamp: completedAt,
      traceId: terminal.traceId,
      terminalId: terminal.id,
    };

    const validatedCompleted = AgentCompletedSchema.safeParse(completedPayload);
    if (validatedCompleted.success) {
      events.emit("agent:completed", validatedCompleted.data);
    } else {
      console.error(
        "[AgentStateService] Invalid agent:completed payload:",
        z.prettifyError(validatedCompleted.error)
      );
    }
  }

  emitAgentKilled(terminal: TerminalInfo, reason?: string): void {
    const liveAgentId = getLiveAgentId(terminal);
    if (!liveAgentId) {
      return;
    }

    const killedPayload = {
      agentId: liveAgentId,
      reason,
      timestamp: Date.now(),
      traceId: terminal.traceId,
      terminalId: terminal.id,
    };

    const validatedKilled = AgentKilledSchema.safeParse(killedPayload);
    if (validatedKilled.success) {
      events.emit("agent:killed", validatedKilled.data);
    } else {
      console.error(
        "[AgentStateService] Invalid agent:killed payload:",
        z.prettifyError(validatedKilled.error)
      );
    }
  }

  /**
   * Convert activity state to agent event and trigger state update.
   *
   * The optional `metadata.temperature` is the live `AgentActivityObservationResult`
   * computed by the activity detector for the sample that drove this transition.
   * When present, it is forwarded to `updateAgentState` and attached to the
   * emitted `agent:state-changed` event for diagnostics. Absent for transitions
   * driven by other paths (input, output, lifecycle).
   */
  handleActivityState(
    terminal: TerminalInfo,
    activity: "busy" | "idle" | "completed",
    metadata?: {
      trigger: "input" | "output" | "pattern" | "timeout" | "dispose";
      patternConfidence?: number;
      waitingReason?: WaitingReason;
      approvalKind?: ApprovalKind;
      sessionCost?: number;
      sessionTokens?: number;
      temperature?: AgentActivityObservationResult;
      rereadAt?: number;
      promptDrawnAt?: number;
      inputRowEmpty?: true;
      workingDialog?: boolean;
      readAt?: number;
      approvalHeld?: boolean;
    }
  ): void {
    // The ActivityMonitor emits a synthetic `idle` observation with
    // `trigger: "dispose"` during teardown when it was still in the busy
    // state. Without this branch the observation falls through to the
    // generic `activity` path below, which publishes a high-confidence
    // `working → waiting` transition on `agent:state-changed` — a false
    // positive that fires an "Agent waiting for input" OS notification
    // (#9867) and burns the one-shot `useAgentWaitingNudge`. Suppress the
    // publication and emit a diagnostic drop so the event-log inspector
    // keeps the trace without the bad transition crossing the bus. The
    // `ActivityMonitor.dispose()` emit itself is preserved so terminals
    // that lose their ActivityMonitor without an authoritative exit/kill
    // event are not stranded in `working` — the renderer's direct idle
    // observation covers that path.
    if (metadata?.trigger === "dispose") {
      delete terminal.workingDialogVisible;
      this.emitTransitionDropped(terminal, {
        outcome: "no-op",
        currentState: terminal.agentState || "idle",
        reason: "dispose observation suppressed at teardown",
      });
      return;
    }

    // Only input provenance reads it (#18538): the approval itself stands.
    if (metadata?.approvalHeld !== undefined) {
      if (
        metadata.approvalHeld &&
        terminal.agentState === "waiting" &&
        terminal.waitingReason === "approval"
      ) {
        terminal.approvalHeldSince ??= metadata.readAt ?? Date.now();
      } else if (
        terminal.approvalHeldSince !== undefined &&
        (metadata.readAt ?? Number.POSITIVE_INFINITY) > terminal.approvalHeldSince
      ) {
        // Only a read after the hold ends it, as for an approval reread.
        delete terminal.approvalHeldSince;
      }
      return;
    }

    if (metadata?.rereadAt !== undefined) {
      if (activity === "idle" && metadata.waitingReason !== undefined) {
        this.updateWaitingReason(
          terminal,
          metadata.waitingReason,
          metadata.rereadAt,
          metadata.promptDrawnAt,
          metadata.approvalKind
        );
      }
      return;
    }

    // A menu over a running turn closed (#18167): sends may go again, and the
    // agent works on as it was.
    if (metadata?.workingDialog === false) {
      delete terminal.workingDialogVisible;
      return;
    }

    const event: AgentEvent =
      activity === "busy"
        ? metadata?.trigger === "input"
          ? { type: "input" }
          : { type: "busy" }
        : activity === "completed"
          ? { type: "completion" }
          : { type: "prompt" };
    const temperature = metadata?.temperature;
    const promptDrawnAt = metadata?.promptDrawnAt;

    let changed: boolean;
    if (metadata?.trigger === "timeout") {
      changed = this.updateAgentState(
        terminal,
        event,
        "timeout",
        0.6,
        metadata?.waitingReason,
        undefined,
        undefined,
        temperature,
        promptDrawnAt,
        metadata?.approvalKind
      );
    } else if (metadata?.trigger === "pattern") {
      const confidence = metadata.patternConfidence ?? 0.9;
      changed = this.updateAgentState(
        terminal,
        event,
        "heuristic",
        confidence,
        metadata?.waitingReason,
        metadata?.sessionCost,
        metadata?.sessionTokens,
        temperature,
        promptDrawnAt,
        metadata?.approvalKind
      );
    } else if (metadata?.trigger === "output") {
      changed = this.updateAgentState(
        terminal,
        event,
        "output",
        1.0,
        metadata?.waitingReason,
        undefined,
        undefined,
        temperature,
        promptDrawnAt,
        metadata?.approvalKind
      );
    } else if (metadata?.trigger === "input") {
      changed = this.updateAgentState(
        terminal,
        event,
        "input",
        1.0,
        metadata?.waitingReason,
        undefined,
        undefined,
        temperature,
        promptDrawnAt,
        metadata?.approvalKind
      );
    } else {
      changed = this.updateAgentState(
        terminal,
        event,
        "activity",
        1.0,
        metadata?.waitingReason,
        undefined,
        undefined,
        temperature,
        promptDrawnAt,
        metadata?.approvalKind
      );
    }

    if (metadata?.workingDialog === true && terminal.agentState === "working") {
      terminal.workingDialogVisible = true;
    }

    // A record already waiting drops the settle as a no-op (a title report can
    // get there first), so a run's first sight of its own empty input row goes
    // the reason-update way instead, or it would wait for a settle that may
    // never come (#18018). Only an empty one: the update moves the settle the
    // send gate measures typing from.
    if (
      !changed &&
      activity === "idle" &&
      metadata?.waitingReason !== undefined &&
      metadata.inputRowEmpty === true &&
      promptDrawnAt !== undefined &&
      terminal.promptUnseen === true
    ) {
      this.updateWaitingReason(
        terminal,
        metadata.waitingReason,
        promptDrawnAt,
        promptDrawnAt,
        metadata.approvalKind
      );
    } else if (
      // The same drop loses a selector the settle read (#18170), a trust
      // prompt above all: the record would read as no dialog, and a guarded
      // send would pass it. Dated when the screen was read, so typing after
      // that still holds a send, and only when nothing has settled since: a
      // newer wait, or a new run, outranks it.
      !changed &&
      activity === "idle" &&
      metadata?.waitingReason === "approval" &&
      metadata.readAt !== undefined &&
      terminal.agentState === "waiting" &&
      (terminal.waitingReason !== "approval" || terminal.approvalKind !== metadata.approvalKind)
    ) {
      this.updateWaitingReason(
        terminal,
        "approval",
        metadata.readAt,
        undefined,
        metadata.approvalKind,
        true
      );
    }
  }

  emitTerminalActivity(terminal: TerminalInfo): void {
    const { headline, status, type } = this.headlineGenerator.generate({
      terminalId: terminal.id,
      agentId: terminal.detectedAgentId ?? terminal.launchAgentId,
      agentState: terminal.agentState,
      waitingReason: terminal.waitingReason,
    });

    events.emit("terminal:activity", {
      terminalId: terminal.id,
      headline,
      status,
      type,
      confidence: 1.0,
      timestamp: Date.now(),
      // lastCommand is only populated for shell terminals currently
      lastCommand: undefined,
    });
  }
}
