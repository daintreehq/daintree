import type { AgentState, ApprovalKind, WaitingReason } from "./agent.js";
import type { TerminalCheckResult } from "./checkResult.js";
import type { TerminalHandback } from "./handback.js";
import type { TerminalSubmissionRecord } from "./terminalSubmission.js";
import type { UpdateInstalledObservation } from "./ipc/agent.js";
import type { RestoredSummary } from "./restoreProvenance.js";

/**
 * Which surface answered a `terminal.getStatus` call (#12316).
 *
 * `renderer` answers from the panel store: where a terminal sits, whether it is
 * armed for fleet broadcast, and what its last parsed check result was. `pty`
 * is what main can give when the bound workspace has no live view — read
 * straight off the pty-host records, so it carries agent state and process
 * facts but nothing panel-shaped.
 *
 * Neither strictly contains the other, so a client must not prefer one wholesale
 * (#12336): `hasPty` is computed in the pty-host and only the `pty` answer
 * reports it for a pane that spawned; the `renderer` answer reports `false`
 * only for a pane restore held (#18171). Read `unavailableFields` on each
 * response rather than assuming a
 * ranking, and treat a field that drops out when a view opens as unknown, not as
 * a value that stayed true.
 */
export type TerminalStatusSource = "renderer" | "pty";

/**
 * Entry fields the answering surface could not observe at all, as opposed to
 * observed-and-absent. Without this a `pty` answer's missing `armed` reads as
 * "not armed", which is an interpretation main has no evidence for.
 *
 * It cuts both ways. `hasPty` and `lastOutputChangeAt` are read in the
 * pty-host, so the reduced `pty` answer reports them and the richer `renderer`
 * answer cannot — a surface listing nothing is not the same as a surface that
 * saw everything. A pane restore held is the one `hasPty` the renderer can
 * report (#18171), so it drops `hasPty` from this list when a held row is in
 * the answer. The renderer reads `lastOutputChangeAt` only when the call
 * asked for output (#12495), so it drops out of this list for those calls.
 * `lastTypedInputAt` rides the same read (#12718) and drops out with it.
 */
export type TerminalStatusUnavailableField =
  | "armed"
  | "lastCheckResult"
  | "exitCode"
  | "hasPty"
  | "lastOutputChangeAt"
  | "lastTypedInputAt";

/**
 * Model-facing description of `lastOutputChangeAt`, shared by the status and
 * wait output schemas so the three copies cannot drift apart.
 */
export const LAST_OUTPUT_CHANGE_AT_DESCRIPTION =
  "Epoch ms the screen last changed, ignoring spinner and timer redraws. Absent if unobserved. Not a hang verdict.";

/** Model-facing description of `lastTypedInputAt`. */
export const LAST_TYPED_INPUT_AT_DESCRIPTION =
  "Epoch ms of last PTY input (keys, paste, broadcast, withdrawn sends). Before `lastTransitionAt` means none since. Not proof of delivery or authorship.";

/**
 * What a terminal's input box held when its screen was read (#16189): nothing,
 * text drawn as typed, or the CLI's own suggested next prompt, which it styles
 * apart. Read off the screen's styling, so an observation and never a verdict
 * on who wrote it; `unknown` for an agent with no declared rule, a screen whose
 * box wasn't found, or a terminal running no agent.
 */
export type TerminalInputLineState = "empty" | "typed" | "suggestion" | "unknown";

export interface TerminalInputLine {
  state: TerminalInputLineState;
  /** The box's text after the prompt glyph; the suggested text for `suggestion`, `""` for `empty` and `unknown`. */
  text: string;
  /** `text` was cut to its first 200 characters (`INPUT_LINE_TEXT_MAX_CHARS`); never sent as `false`. */
  truncated?: true;
}

/** Model-facing description of `inputLine`, shared by the status and output schemas. */
export const INPUT_LINE_DESCRIPTION =
  "Input box, read off screen styling: empty, typed, or suggestion (the CLI's own next prompt; plain-text tails show it as `[suggested by …]`). Not authorship.";

/** Model-facing description of `inputLine.truncated`. */
export const INPUT_LINE_TRUNCATED_DESCRIPTION = "`text` was cut to its first 200 characters.";

/** Model-facing description of `updateInstalled` (#17905), on `terminal.getStatus` and `agent.getState`. */
export const UPDATE_INSTALLED_DESCRIPTION =
  'Claude Code showed "Update installed" this run: when, and if its text named /restart.';

/** Model-facing description of `usageLimitObservedAt` (#18511), wherever an agent's state is read. */
export const USAGE_LIMIT_OBSERVED_AT_DESCRIPTION =
  "Epoch ms its pane last showed a usage-limit banner; cleared once it works again.";

/** Model-facing description of `approvalKind` (#18170), wherever an approval wait is reported. */
export const APPROVAL_KIND_DESCRIPTION = "The CLI showed its own folder-trust prompt.";

/** Model-facing description of `inputLine.text`. */
export const INPUT_LINE_TEXT_DESCRIPTION =
  "Text after the prompt glyph; empty for `empty` and `unknown`.";

/** One terminal's status, in the shape `TerminalStatusEntrySchema` publishes. */
export interface TerminalStatusEntry {
  terminalId: string;
  agentId: string | null;
  agentState: AgentState | null;
  waitingReason?: WaitingReason;
  /**
   * Which selector an `approval` wait shows, when the screen named it
   * (#18170): `trust` for a CLI's own folder-trust prompt. Read on both
   * surfaces, from the panel and from the pty-host record.
   */
  approvalKind?: ApprovalKind;
  lastTransitionAt?: number;
  /**
   * When the terminal's visible content last changed, ignoring recognised
   * spinner and timer redraws (#12428). An observation for the caller to act
   * on, never a hang verdict: long reasoning leaves the screen just as still.
   * Read in the pty-host, so the `renderer` answer reports it only when the
   * call asked for output (#12495).
   */
  lastOutputChangeAt?: number;
  /**
   * When Daintree last recorded raw input for this PTY (#12718) — keystrokes
   * including control keys, pastes, staging, broadcast, and a send withdrawn
   * after its body was written but before its Enter — excluding the submit
   * lane's own completed writes and the reports xterm sends by itself. Stamped as the
   * write is attempted, so it proves neither delivery nor what the composer
   * holds. A CLI can pre-fill its own suggested prompt, which nothing here
   * records, so a caller can compare this against `lastTransitionAt` to see
   * whether any input came through since the terminal settled — never a
   * verdict on who authored what the screen shows. Read in the pty-host, so
   * the `renderer` answer reports it only when the call asked for output.
   */
  lastTypedInputAt?: number;
  exitCode?: number | null;
  spawnedAt?: number;
  /**
   * How many new agent sessions this terminal's PTY has been observed taking on
   * after a prior one exited (#12535).
   *
   * `spawnedAt` is the PTY generation and cannot move when an agent exits and
   * the user relaunches one in the shell it left behind — the PTY, its pid and
   * its restart count all hold. This is the field that moves for that, so a
   * caller holding an earlier reading can tell the session it saw from its
   * successor. An observation of boundaries the detector caught, never proof of
   * process identity: a relaunch it never classified leaves this unchanged.
   *
   * Zero is a real reading — none observed in this PTY generation. Absent means
   * the surface could not observe it, which is not zero — except on the
   * `renderer` answer, which reports zero for any pane it holds that spawned,
   * including one it adopted without ever being told the count; a pane restore
   * held has no PTY generation and leaves it out (#18171). One counter exists and the
   * pty-host owns it; the `renderer` answer is a cache of what the host has
   * told this view, so it can lag a `pty` answer for the same terminal and can
   * read zero before the first reading reaches it. Compare readings from one
   * source rather than across a `pty`/`renderer` switch.
   */
  agentIncarnation?: number;
  lastCheckResult?: TerminalCheckResult;
  /**
   * The handback marker the agent most recently printed for a submission that
   * asked for one (#12488). Read on both surfaces: the renderer from its panel
   * record, main from the pty-host record.
   */
  lastHandback?: TerminalHandback;
  /**
   * Claude Code's "Update installed" footer as this terminal's run showed it
   * (#17905). Beside `waitingReason`, never one: the agent may still be
   * working. Read on both surfaces, from the panel and from the pty-host record.
   */
  updateInstalled?: UpdateInstalledObservation;
  /**
   * When the pane last showed an agent's usage-limit banner, held until its
   * agent works again or a new session starts (#16136, #18511). An
   * observation of printed text, not an account fact, and never a reason to
   * act on its own. Read off the pty-host record on both surfaces.
   */
  usageLimitObservedAt?: number;
  recentOutput?: string | null;
  /**
   * The input box as `recentOutput`'s screen showed it (#16189). Read off the
   * whole screen, so present even when the tail is cut above the box; absent
   * whenever `recentOutput` is not a string.
   */
  inputLine?: TerminalInputLine;
  /**
   * `true` when older output was left out of `recentOutput`, by the requested
   * line count or by the shared response budget (#12450). Never sent as
   * `false`: absent beside a string `recentOutput` means the tail is complete.
   */
  recentOutputTruncated?: boolean;
  armed?: boolean;
  /**
   * Off the pty-host on the `pty` answer. The `renderer` answer sets it only
   * for a pane restore held (#18171), which never spawned, so `false` there is
   * the panel's own knowledge rather than a borrowed process fact.
   */
  hasPty?: boolean;
  /**
   * How restore rebuilt the pane, as `terminal.list` reports it (#18171). A
   * held pane has no process, so this is what tells it from an idle one while
   * `agentState` stays the detector's.
   */
  restored?: RestoredSummary;
  /**
   * The record for the `submissionToken` the query named (#12337). Present only
   * on entries the surface could read, and only when a token was asked for.
   */
  submission?: TerminalSubmissionRecord;
  /**
   * The Assistant that hears this worker's waits, its stops and its questions
   * to the person unasked (#18343), as main reads it now: the terminal id of
   * the project's lowest running lane, else {@link HEARD_BY_GLOBAL} for the
   * global coordinator; null when none runs. Absent where it isn't read, such
   * as an Assistant's own pane.
   */
  heardBy?: string | null;
  /** Whose Assistant conversation holds its creation record (#18407); main adds it for Assistant callers. */
  creationHeldBy?: TerminalCreationHolder;
  error?: string;
}

/**
 * Whose Assistant conversation holds a pane's creation record (#18407): a
 * project lane, a global lane, another machine's assistant, or none. Names
 * lanes, never a session or conversation id.
 */
export interface TerminalCreationHolder {
  kind: "assistant" | "global" | "remote" | "none";
  /** The project lane's project: `assistant` only. */
  projectId?: string;
  /** The lane: `assistant` and `global` only. */
  slot?: number;
  /** The record is held by that lane's earlier conversation, not the one it runs or would resume. */
  previous?: boolean;
}

/** `heardBy` naming the global coordinator, where a project lane is named by its terminal id. */
export const HEARD_BY_GLOBAL = "global";

/**
 * One terminal's `lastOutputChangeAt` as read for the renderer's
 * `terminal.getStatus` (#12495).
 *
 * `read` with no timestamp says the terminal was read and no content change has
 * been observed yet; `unreadable` says nothing was observed at all — gone, not
 * owned by the caller, or its backend query failed. Folding the second into the
 * first would present a failed read as a screen that was watched and never
 * changed.
 */
export type TerminalOutputActivityLookup =
  | {
      status: "read";
      lastOutputChangeAt?: number;
      lastTypedInputAt?: number;
      /** The pane's usage-limit sighting (#18511), read on every status call. */
      usageLimitObservedAt?: number;
    }
  | { status: "unreadable" };

export interface TerminalStatusResult {
  terminals: TerminalStatusEntry[];
  source: TerminalStatusSource;
  unavailableFields: TerminalStatusUnavailableField[];
}

/**
 * What a pty-sourced answer structurally cannot observe.
 *
 * `armed` is fleet-broadcast routing held in `useFleetArmingStore`, and
 * `lastCheckResult` is parsed out of agent stdout by `CheckResultDetector` —
 * both only ever reach the renderer's panel record, and main keeps no copy.
 *
 * `exitCode` is the one that looks reachable. Main caches exit metadata per
 * terminal in `AgentAvailabilityStore` (#12494), but everything else in this
 * answer comes from the pty-host record, and the store is a second copy fed
 * separately by events — the two can disagree mid-respawn, and splicing one
 * field in from it is a contract change of its own. The renderer path has the
 * code on the panel itself and reports it there.
 *
 * All three are reported as unavailable rather than defaulted or guessed:
 * `armed: false` and a borrowed exit code are both interpretations main has no
 * evidence for. `agentState` still distinguishes `completed` from `exited`, so
 * "the run finished, and how" survives without the numeric code.
 *
 * `hasPty` is deliberately *not* here. It is computed in the pty-host itself
 * (`mapTerminalInfo`), so this is the surface that can observe it — the
 * renderer's panel copy is the one that never gets written (#12336).
 */
export const VIEWLESS_STATUS_UNAVAILABLE_FIELDS: readonly TerminalStatusUnavailableField[] = [
  "armed",
  "lastCheckResult",
  "exitCode",
];
