import { stat } from "fs/promises";
import type { TerminalInfo } from "./types.js";
import type { ExactPromptGuard, TerminalSubmitGuard } from "../../../shared/types/pty-host.js";
import type { TerminalEnterHoldCause } from "../../../shared/types/terminalSubmission.js";
import {
  ASSISTANT_SEND_GATE,
  evaluateWakeGate,
  isAtChoiceDialog,
  wakeGateOptionsFor,
  type WakeGateOptions,
  type WakeGateSnapshot,
} from "../../../shared/utils/terminalWakeGate.js";
import type {
  TerminalInputWriter,
  TerminalInputWritten,
} from "../../../shared/types/terminalInputWriter.js";
import type { AnalysisBackend } from "./analysis/AnalysisBackend.js";
import { IdentityWatcher, normalizeShellCommandText } from "./IdentityWatcher.js";
import { WriteQueue, type SubmitExecutionContext } from "./WriteQueue.js";
import { logIdentityDebug } from "./identityDebug.js";
import {
  normalizeSubmitText,
  splitTrailingNewlines,
  supportsBracketedPaste,
  supportsImagePathInput,
  getSoftNewlineSequence,
  getSubmitEnterDelay,
  isBracketedPaste,
  isFocusReport,
  isTerminalReportOnly,
  delay,
  BRACKETED_PASTE_END,
  BRACKETED_PASTE_START,
  PASTE_THRESHOLD_CHARS,
  OUTPUT_SETTLE_DEBOUNCE_MS,
  OUTPUT_SETTLE_MAX_WAIT_MS,
  OUTPUT_SETTLE_POLL_INTERVAL_MS,
} from "./terminalInput.js";
import { formatWithBracketedPaste } from "../../../shared/utils/terminalInputProtocol.js";
import type { SerializedTerminalSnapshot } from "../../../shared/types/terminal.js";
import {
  composerHoldsExactly,
  composerShowsEmpty,
  showsSelectorAtEnter,
} from "./guardedEnterScreen.js";
import { markPromptUnseen, restartsRunInPlace } from "./promptUnseen.js";
import {
  keysReachPrompt,
  recordPromptInput,
  stampTypedInput,
} from "../../../shared/utils/terminalInputProvenance.js";
import {
  isImageAttachmentPath,
  splitImageInputSegments,
  type ImageInputSegment,
} from "../../../shared/utils/imageAttachmentInput.js";

const IMAGE_STAT_TIMEOUT_MS = 1000;
/**
 * How long a guarded line's screen read before its Enter may take (#17984).
 * Output arriving meanwhile holds the Enter however long the read took, so the
 * bound only decides when a slow read is given up on.
 */
const ENTER_SCREEN_READ_TIMEOUT_MS = 1000;

/**
 * How long after it was queued a notice line whose Enter a screen check held
 * may still have that Enter written (#18300). Main withdraws a line it hasn't
 * seen end 30 s after submitting it, so the wait ends early enough for its
 * last look to read the outcome.
 */
const HELD_ENTER_DEADLINE_MS = 25_000;
/** How often that wait looks at the output. */
const HELD_ENTER_POLL_MS = 250;
/** How long the output stays still before the screen is read for that proof. */
const HELD_ENTER_QUIET_MS = 1_000;
/**
 * The holds a later screen can lift: a read that couldn't be made or was
 * overtaken, or a selector that may close. Typing and withdrawal are the
 * person's or the requester's say, a mirror that lost output can't vouch for
 * any later read, and a line's own veto is its own.
 */
const LIFTABLE_HOLDS: ReadonlySet<TerminalEnterHoldCause> = new Set([
  "reads-paused",
  "screen-unreadable",
  "output-during-read",
  "selector",
]);

/**
 * The screen read just before a guarded Enter (#17984): the check that held
 * it, or a re-check, run again right before the Enter, naming what has
 * happened since the read if anything has.
 */
type EnterScreenCheck =
  | { held: TerminalEnterHoldCause }
  | { held?: undefined; changedSince: () => TerminalEnterHoldCause | undefined };

/**
 * A carriage return in `data` between `from` and `to` that isn't the second
 * half of an ESC-prefixed soft newline.
 */
function hasBareEnter(data: string, from: number, to: number): boolean {
  for (let i = data.indexOf("\r", from); i !== -1 && i < to; i = data.indexOf("\r", i + 1)) {
    if (i === 0 || data[i - 1] !== "\x1b") return true;
  }
  return false;
}

/**
 * Whether `filePath` is a regular file, answered `false` rather than awaited
 * forever: a stat on a dead network mount can hang, and this runs inside the
 * submit lane every terminal on the host shares a process with.
 */
async function isRegularFile(filePath: string): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), IMAGE_STAT_TIMEOUT_MS);
  });
  try {
    return await Promise.race([
      stat(filePath).then(
        (stats) => stats.isFile(),
        () => false
      ),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

interface AgentOwner {
  agentId: string | undefined;
  incarnation: number;
}

export interface TerminalInputControllerHost {
  readonly id: string;
  readonly terminalInfo: TerminalInfo;
  readonly analysis: AnalysisBackend;
  readonly identityWatcher: IdentityWatcher;
  readonly writeQueue: WriteQueue;
  logWriteError(error: unknown, context: { operation: string; traceId?: string }): void;
  /** The visible screen once all output fed so far has parsed; see `AnalysisBackend.serializeScreen`. */
  serializeScreen(): Promise<SerializedTerminalSnapshot | null>;
  /** A count that moves whenever output reaches this terminal or goes on to its views. */
  outputMark(): number;
  /**
   * Each write {@link TerminalInputController.inputSequence} counts, as it is
   * taken: `owner` names the assistant it was written for, absent for anyone
   * else's (#18192).
   */
  noteInput?(data: string, owner: string | undefined): void;
  /** Whether each write the pty takes is reported (#18528); asked first, so nothing is worked out otherwise. */
  isInputObserved?(): boolean;
  onInputWritten?(input: TerminalInputWritten): void;
}

function wakeGateSnapshot(terminal: TerminalInfo): WakeGateSnapshot {
  return {
    agentState: terminal.agentState,
    waitingReason: terminal.waitingReason,
    lastStateChange: terminal.lastStateChange,
    promptUnseen: terminal.promptUnseen,
    workingDialogVisible: terminal.workingDialogVisible,
    lastTypedInputAt: terminal.lastTypedInputAt,
    detectedAgentId: terminal.detectedAgentId,
    isExited: terminal.isExited,
    hasPty: !terminal.wasKilled && !!terminal.ptyProcess,
  };
}

export class TerminalInputController {
  private shutdownLockDepth = 0;
  private inputGeneration = 0;
  /**
   * The agent incarnation a bracketed paste opened in and hasn't closed yet,
   * so its CRs are text. A paste whose agent has since gone is closed: CopyTree
   * leaves the end marker off when the agent it was pasting into is lost.
   */
  private pasteOpenIn: number | null = null;
  /**
   * When the submit lane last wrote to the prompt (#13496). A strict
   * submission waits for the agent's state to change after it, so a brief
   * never follows another line into a turn the analysis hasn't reported yet.
   */
  private laneSubmittedAt: number | undefined;

  /**
   * Every write of input this terminal took, typed, staged or the lane's own
   * (#17909); terminal reports aren't input. Two writes in one millisecond
   * still count twice, where the input timestamps would tie.
   */
  private inputCount = 0;

  constructor(private readonly host: TerminalInputControllerHost) {}

  get inputSequence(): number {
    return this.inputCount;
  }

  /** True while a graceful shutdown owns the PTY's input stream. */
  get isInputLocked(): boolean {
    return this.shutdownLockDepth > 0;
  }

  /**
   * Take exclusive ownership of this terminal's input for the duration of a
   * graceful shutdown, and return the release (#11851).
   *
   * Teardown writes bypass this controller entirely and go straight to
   * `ptyProcess.write()`. A single quit write mostly got away with that, but a
   * gated Ctrl-C escalation spans a second or more, and anything landing
   * between two presses — a live keystroke, the trailing Enter of an in-flight
   * submit — either lands in the agent's composer or breaks the press
   * economics the gate depends on.
   *
   * Blocked input is DROPPED, not buffered. Replaying it after teardown would
   * deliver it to whatever occupies the pane next — a plain shell, or nothing
   * at all — which is worse than losing a keystroke aimed at a process that is
   * being killed.
   *
   * Bumping the generation is what stops work already past its entry guard:
   * `performSubmit` re-reads it after every await, so a submit awaiting its
   * pre-Enter delay when the lock engages abandons the Enter instead of
   * submitting whatever the shutdown signal left in the composer.
   */
  /**
   * Abandon everything Daintree has not yet written to the PTY — queued
   * submits and the pending Enter of one in flight — without locking input.
   * The global assistant's input moved to another window (#14454): what the
   * previous owner sent must not land in the new owner's line.
   */
  cancelPendingInput(): void {
    this.inputGeneration++;
    this.host.writeQueue.cancelPendingInput();
  }

  acquireShutdownInputLock(): () => void {
    this.shutdownLockDepth++;
    this.inputGeneration++;
    this.host.writeQueue.cancelPendingInput();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.shutdownLockDepth--;
    };
  }

  /**
   * Throwing variant of `write` for the small-keystroke fast path. Used by the
   * fleet broadcast loop in pty-host so a synchronous EPIPE/EIO/EBADF on one
   * target produces an actionable per-target failure result instead of being
   * swallowed by `logWriteError`. Returns `{ ok: true }` on success and
   * `{ ok: false, error: NodeJS.ErrnoException }` when `pty.write()` throws.
   *
   * Falls back to `write()` for payloads >512 bytes, which reports failures
   * through `logWriteError` rather than returning them; broadcast keystrokes
   * are always well under that, so the distinction never bites in practice.
   */
  tryWrite(
    data: string,
    traceId?: string,
    writer?: TerminalInputWriter
  ): { ok: boolean; error?: NodeJS.ErrnoException } {
    const terminal = this.host.terminalInfo;
    if (this.isInputLocked) {
      // EBUSY rather than EBADF: the PTY is fine, it is just not ours to write
      // to right now. Broadcast surfaces this per target instead of silently
      // dropping the keystroke into a terminal mid-teardown.
      return {
        ok: false,
        error: Object.assign(new Error("terminal is shutting down"), { code: "EBUSY" }),
      };
    }
    if (terminal.isExited) {
      return {
        ok: false,
        error: Object.assign(new Error("terminal exited"), { code: "EBADF" }),
      };
    }
    if (!terminal.ptyProcess) {
      return {
        ok: false,
        error: Object.assign(new Error("terminal has no pty process"), { code: "EBADF" }),
      };
    }

    if (data.length > 512) {
      // write() swallows the throw into logWriteError, so we lose precise
      // per-call failure visibility — but that path isn't used by broadcast.
      this.write(data, traceId, undefined, writer);
      return { ok: true };
    }

    terminal.lastInputTime = Date.now();
    if (!isTerminalReportOnly(data)) {
      this.inputCount++;
      this.host.noteInput?.(data, undefined);
      this.stampTyped(terminal.lastInputTime);
    }
    // Read before the analysis hears the keys: in-thread, it can move the
    // state on before the write returns.
    const reachesPrompt = keysReachPrompt(terminal);
    const onDialog = !reachesPrompt && terminal.approvalHeldSince === undefined;
    if (traceId !== undefined) {
      terminal.traceId = traceId || undefined;
    }
    if (this.host.analysis.hasMonitor()) {
      if (isFocusReport(data)) {
        this.handleFocusInput();
      } else {
        this.host.analysis.notifyInput(data);
      }
    }

    try {
      terminal.ptyProcess.write(data);
      const pastes = this.carriesPaste(data);
      const submits = this.noteTypedSubmit(data, reachesPrompt);
      this.reportWritten(data, submits, pastes, writer, onDialog);
      return { ok: true };
    } catch (error) {
      this.host.logWriteError(error, { operation: "tryWrite", traceId });
      return { ok: false, error: error as NodeJS.ErrnoException };
    }
  }

  /**
   * Typed input, filed under `inputOwner` (#16094), and as input the agent
   * could take as a prompt unless it waits on an approval dialog now (#16187):
   * keys there pick an option, and the record says so only if read when they
   * arrive.
   */
  private stampTyped(at: number, inputOwner?: string): void {
    const terminal = this.host.terminalInfo;
    stampTypedInput(terminal, at, inputOwner);
    if (keysReachPrompt(terminal)) recordPromptInput(terminal, at, inputOwner);
  }

  /**
   * `inputOwner` names the assistant the bytes were written for (#16094);
   * absent, they are filed as someone else's, whoever that was. `writer` says
   * who sent them, for anyone observing input (#18528), and moves nothing else.
   */
  write(data: string, traceId?: string, inputOwner?: string, writer?: TerminalInputWriter): void {
    this.writeInternal(data, traceId, false, inputOwner, writer);
  }

  /**
   * `write` for the submit path, which needs a synchronous pty failure to be a
   * failure rather than a log line (#12337).
   *
   * `write()` swallows a throwing `ptyProcess.write()` into `logWriteError`, so
   * a genuine EPIPE/EIO never reached `WriteQueue`'s `failed` branch and the
   * submission looked as though it had gone out. Raw typing keeps that
   * forgiving behaviour — a dropped keystroke is not worth tearing anything
   * down — while a tracked submission propagates.
   *
   * `tryWrite()` is not the substitute: it falls back to `write()` above 512
   * bytes, which is precisely the size a context injection lands in.
   *
   * Returns whether the data was handed to node-pty. `false` means an entry
   * guard declined (input locked, terminal exited, no handle) — nothing was
   * written and nothing threw.
   */
  private writeStrict(data: string, writer: TerminalInputWriter | undefined): boolean {
    return this.writeInternal(data, undefined, true, undefined, writer, true);
  }

  private writeInternal(
    data: string,
    traceId: string | undefined,
    rethrow: boolean,
    inputOwner?: string,
    writer?: TerminalInputWriter,
    /** Text Daintree writes whole rather than keys as they are pressed. */
    whole = false
  ): boolean {
    const terminal = this.host.terminalInfo;
    if (this.isInputLocked) {
      return false;
    }
    terminal.lastInputTime = Date.now();
    if (!isTerminalReportOnly(data)) {
      this.inputCount++;
      this.host.noteInput?.(data, inputOwner);
    }
    // Read before the analysis hears the keys: in-thread, it can move the
    // state on before the write returns.
    const reachesPrompt = keysReachPrompt(terminal);
    const onDialog = !reachesPrompt && terminal.approvalHeldSince === undefined;
    // `rethrow` is the submit lane's own body and Enter, which leave the
    // composer empty once the Enter lands; only raw input can leave a draft.
    if (!rethrow && !isTerminalReportOnly(data)) {
      this.stampTyped(terminal.lastInputTime, inputOwner);
    }

    if (terminal.isExited) {
      return false;
    }

    if (!terminal.ptyProcess) {
      return false;
    }

    if (traceId !== undefined) {
      terminal.traceId = traceId || undefined;
    }

    if (this.host.analysis.hasMonitor()) {
      if (isFocusReport(data)) {
        this.handleFocusInput();
      } else {
        this.host.analysis.notifyInput(data);
      }
    }

    const bracketedPaste = isBracketedPaste(data);
    const identityWatcher = this.host.identityWatcher;
    const seededCommandText = identityWatcher.seededCommandText;
    const isSeededLaunchCommandSubmit =
      !bracketedPaste &&
      seededCommandText !== undefined &&
      /[\r\n]/.test(data) &&
      normalizeShellCommandText(data) === seededCommandText;
    // Shell input capture is only meaningless when a live AGENT owns the PTY
    // (agents have their own input semantics). A plain process badge (npm,
    // pnpm, docker, etc.) does not change the shell semantics — the shell
    // is still the direct recipient of typed commands, and the next command
    // must still be visible to the fallback detector so a follow-up
    // `pnpm build` can re-identify the badge. #5813
    const agentOwnsInput = !isSeededLaunchCommandSubmit && identityWatcher.agentOwnsInput;
    const canCaptureShellInput =
      !bracketedPaste &&
      !agentOwnsInput &&
      (terminal.detectedAgentId === undefined || isSeededLaunchCommandSubmit);
    if (agentOwnsInput) identityWatcher.discardCapturedInput();
    const submittedCommandText = canCaptureShellInput
      ? identityWatcher.captureInput(data)
      : undefined;
    const pendingFallbackIdentity = identityWatcher.pendingFallbackIdentity;
    const isAgentUiPromptResponse =
      !bracketedPaste &&
      submittedCommandText === undefined &&
      pendingFallbackIdentity?.agentType !== undefined &&
      (!identityWatcher.isFallbackCommitted || identityWatcher.hasAgentUiPromptFalsePositive());

    if (!bracketedPaste && /[\r\n]/.test(data)) {
      if (identityWatcher.consumeSuppressSignal()) {
        // Suppression consumed — performSubmit() armed it for its body+enter sequence.
      } else if (agentOwnsInput) {
        logIdentityDebug(
          `[IdentityDebug] shell-submit-skip term=${this.host.id.slice(-8)} reason=agent-running`
        );
      } else if (isAgentUiPromptResponse) {
        logIdentityDebug(
          `[IdentityDebug] shell-submit-skip term=${this.host.id.slice(-8)} reason=agent-ui-prompt`
        );
      } else {
        identityWatcher.onShellSubmit(submittedCommandText, {
          allowWhenAgentDetected: isSeededLaunchCommandSubmit,
        });
      }
      if (isSeededLaunchCommandSubmit) {
        identityWatcher.clearSeededCommandText();
      }
    }

    if (bracketedPaste) {
      try {
        terminal.ptyProcess.write(data);
      } catch (error) {
        if (rethrow) throw error;
        this.host.logWriteError(error, { operation: "write(bracketed-paste)", traceId });
        return false;
      }
      const submits = rethrow ? this.trackPaste(data) : this.noteTypedSubmit(data, reachesPrompt);
      this.reportWritten(data, submits, true, writer, onDialog);
      return true;
    }

    // Everything goes straight to the PTY, large payloads included. Daintree
    // used to re-split anything over 512 bytes into 50-byte chunks on a 5ms
    // interval; node-pty owns that queueing now (microsoft/node-pty#831), so
    // the extra lane only added latency — roughly 10KB/s, which is what made
    // large context injections take tens of seconds (#11875).
    try {
      terminal.ptyProcess.write(data);
    } catch (error) {
      if (rethrow) throw error;
      this.host.logWriteError(error, { operation: "write(direct)", traceId });
      return false;
    }
    // The submit lane drops the handback once its own Enter lands; typed keys
    // are the other way a prompt reaches the agent.
    const pastes = this.carriesPaste(data, whole);
    const submits = rethrow ? this.trackPaste(data) : this.noteTypedSubmit(data, reachesPrompt);
    this.reportWritten(data, submits, pastes, writer, onDialog);
    return true;
  }

  /**
   * Whether `data` was written whole, or opens or lands inside a bracketed
   * paste. Asked before {@link trackPaste} moves on, and only worked out for
   * {@link reportWritten}, so not while nobody observes.
   */
  private carriesPaste(data: string, whole = false): boolean {
    if (this.host.isInputObserved?.() !== true) return false;
    return whole || this.pasteOpenIn !== null || data.includes(BRACKETED_PASTE_START);
  }

  /**
   * Tell whoever observes input that the pty took a write (#18528), and who
   * sent it: never what it said. A terminal's own reports aren't input. An
   * Enter on a dialog says so (#18538), from the reading `onDialog` took
   * before the analysis heard the keys: never an approval held over a screen
   * that no longer reads as one.
   */
  private reportWritten(
    data: string,
    submits: boolean,
    pastes: boolean,
    writer: TerminalInputWriter | undefined,
    onDialog: boolean
  ): void {
    if (this.host.isInputObserved?.() !== true || isTerminalReportOnly(data)) return;
    this.host.onInputWritten?.({
      kind: submits ? "submit" : pastes ? "paste" : "keys",
      ...(writer !== undefined ? { writer } : {}),
      ...(submits && onDialog ? { dialogBeforeWrite: true as const } : {}),
      at: Date.now(),
    });
  }

  /**
   * Typed keys that submit the agent's next prompt drop the last handback, as
   * a submission through the lane does (#16190): the marker answered the turn
   * before, and a needs-you report left standing would place the next stop in
   * Needs you though that turn never said so. Only a bare Enter outside a
   * paste submits: a soft newline is ESC followed by CR, a pasted CR is text,
   * and keys on an approval dialog pick an option rather than reach the
   * prompt. `reachesPrompt` is read before the analysis heard the keys.
   * Returns whether the data held that Enter.
   */
  private noteTypedSubmit(data: string, reachesPrompt: boolean): boolean {
    const submits = this.trackPaste(data);
    const terminal = this.host.terminalInfo;
    if (!submits || !reachesPrompt || terminal.lastHandback === undefined) return submits;
    terminal.lastHandback = undefined;
    terminal.lastHandbackUnpublished = false;
    return submits;
  }

  /**
   * Follow the paste markers `data` carries, and say whether it holds a bare
   * Enter outside any bracketed paste. A paste can arrive across writes
   * (CopyTree streams its body between the markers), so one left open is
   * carried to the next write, whichever lane wrote it.
   */
  private trackPaste(data: string): boolean {
    const incarnation = this.host.terminalInfo.agentIncarnation ?? 0;
    if (this.pasteOpenIn !== null && this.pasteOpenIn !== incarnation) this.pasteOpenIn = null;
    let submits = false;
    let at = 0;
    while (at < data.length) {
      if (this.pasteOpenIn !== null) {
        const end = data.indexOf(BRACKETED_PASTE_END, at);
        if (end === -1) return submits;
        this.pasteOpenIn = null;
        at = end + BRACKETED_PASTE_END.length;
        continue;
      }
      const start = data.indexOf(BRACKETED_PASTE_START, at);
      if (hasBareEnter(data, at, start === -1 ? data.length : start)) submits = true;
      if (start === -1) return submits;
      this.pasteOpenIn = incarnation;
      at = start + BRACKETED_PASTE_START.length;
    }
    return submits;
  }

  submit(
    text: string,
    token?: string,
    onPtyWritten?: () => void,
    guard?: TerminalSubmitGuard,
    imagePaths?: readonly string[],
    readsPaused?: () => boolean,
    writer?: TerminalInputWriter
  ): void {
    // A choice dialog on screen would take the line (#16209): refused before
    // the monitor is told of a submission, which would clear the very reading
    // the check stands on.
    const atChoice =
      guard === "no-choice-dialog"
        ? () => isAtChoiceDialog(wakeGateSnapshot(this.host.terminalInfo))
        : undefined;
    if (this.isInputLocked || this.host.terminalInfo.isExited || atChoice?.() === true) {
      // Refused before the lane sees it, so `WriteQueue` never mints a record.
      // Answer the token here instead of leaving the caller to read `unknown`.
      if (token !== undefined) this.host.writeQueue.noteRejectedSubmission(token);
      return;
    }
    // Someone's prompt like any unguarded line; the guard only refuses it.
    const ownPrompt = guard === undefined || guard === "no-choice-dialog";

    // Immediately notify activity monitor of the submission so the working
    // state transitions before the async write sequence in performSubmit().
    // Without this, the split between body write and Enter write causes the
    // character-by-character detection in onInput() to miss the submission.
    //
    // Not for a guarded submission (#12491): marking the agent working here
    // would fail its own admission check. performSubmit notifies at execution
    // time, which for a guarded line is only once it has been admitted.
    if (ownPrompt && this.host.analysis.hasMonitor() && text.trim().length > 0) {
      this.host.analysis.notifySubmission();
    }
    // Someone's prompt, by whoever submitted it (#16187). A guarded line is
    // Daintree's own, typed only at a settled prompt, and is nobody's.
    if (ownPrompt && text.trim().length > 0) {
      recordPromptInput(this.host.terminalInfo, Date.now());
    }

    const admit =
      guard === "settled-prompt-strict"
        ? () => this.admitStrict(ASSISTANT_SEND_GATE)
        : guard === "settled-prompt" || guard === "settled-prompt-notice"
          ? () =>
              !this.isInputLocked &&
              evaluateWakeGate(
                wakeGateSnapshot(this.host.terminalInfo),
                wakeGateOptionsFor(this.host.terminalInfo.detectedAgentId)
              ).kind === "ready"
          : typeof guard === "object"
            ? this.admitExact(guard)
            : undefined;
    // A Claude Code update's `/restart` (#17908) waits a submit delay between
    // its body and its Enter: an update observation recorded anew or a choice
    // dialog the terminal reports by then holds back the Enter the person
    // approved for an empty prompt. A dialog drawn in the delay itself isn't
    // reported yet; the screen read before every guarded Enter sees it (#17984).
    const holdsAtEnter =
      typeof guard === "object" && guard.updateObservedAt !== undefined
        ? () => this.stillOffersUpdate(guard.updateObservedAt!)
        : undefined;
    this.host.writeQueue.submit(
      text,
      token,
      onPtyWritten,
      admit,
      imagePaths,
      atChoice,
      holdsAtEnter,
      guard === "settled-prompt-notice"
        ? { ...(readsPaused !== undefined ? { readsPaused } : {}) }
        : undefined,
      writer
    );
  }

  /**
   * The strict check, for the run main checked the line against: an agent
   * that restarted in this PTY since, or another kind of agent now in it, is
   * another run, whatever its prompt shows. A session learned since main read the pane is still that run; a
   * known one that changed is not. Main may widen it for a Decisions answer
   * (#16282): mid-turn, for an agent this record says queues input, and at a
   * question asked in prose.
   */
  private admitExact(run: ExactPromptGuard): () => boolean {
    // Main always says which incarnation it read; a guard without one pins the run the host holds now.
    const incarnation = run.agentIncarnation ?? this.host.terminalInfo.agentIncarnation;
    return () => {
      const terminal = this.host.terminalInfo;
      if (terminal.agentIncarnation !== incarnation) return false;
      if (run.agentSessionId !== undefined && terminal.agentSessionId !== run.agentSessionId) {
        return false;
      }
      if (run.agentId !== undefined && terminal.detectedAgentId !== run.agentId) return false;
      if (run.updateObservedAt !== undefined && !this.stillOffersUpdate(run.updateObservedAt)) {
        return false;
      }
      return this.admitStrict({
        acceptWorking:
          run.acceptWorking === true &&
          wakeGateOptionsFor(terminal.detectedAgentId).acceptWorking === true,
        acceptQuestion: run.acceptQuestion === true,
      });
    };
  }

  /**
   * The terminal still reports the update observation main read, naming
   * `/restart`, and its published state shows no choice dialog. That state
   * trails the screen: a waiting reason is reread only after a quiet spell.
   */
  private stillOffersUpdate(observedAt: number): boolean {
    const terminal = this.host.terminalInfo;
    return (
      terminal.updateInstalled?.observedAt === observedAt &&
      terminal.updateInstalled.namesRestart === true &&
      !isAtChoiceDialog(wakeGateSnapshot(terminal))
    );
  }

  /**
   * Only at a prompt settled since the lane last wrote to it, and mid-turn
   * only when `gate` accepts it. `gate` says whether a prose question is
   * still that prompt (#14475): for an assistant's brief it is, for a held
   * prompt it isn't. A turn the agent queues lines into takes another line
   * whenever its composer is empty, as a notice line does.
   */
  private admitStrict(gate: WakeGateOptions): boolean {
    if (this.isInputLocked) return false;
    const terminal = this.host.terminalInfo;
    const queuedBehindTurn = gate.acceptWorking === true && terminal.agentState === "working";
    if (
      !queuedBehindTurn &&
      this.laneSubmittedAt !== undefined &&
      this.laneSubmittedAt >= (terminal.lastStateChange ?? 0)
    ) {
      return false;
    }
    return evaluateWakeGate(wakeGateSnapshot(terminal), gate).kind === "ready";
  }

  /**
   * Stage `text` into the terminal's input WITHOUT submitting it — the no-Enter
   * counterpart to {@link submit}. Reuses the same bracketed-paste / soft-newline
   * encoding `performSubmit` uses for the body, then stops: no Enter is written
   * and no output-settle bookkeeping runs. Multi-line text is always wrapped
   * (bracketed paste when supported, soft newlines otherwise) so a stray `\n`
   * can't trigger the shell-submit detection in {@link write} and auto-execute a
   * line. Trailing newlines in `text` are dropped — staging never submits. Used
   * by `host.sendToActiveAgent(text, { submit: false })` (#10558).
   *
   * The write takes its turn in the submit lane (#15554). Written while another
   * submission's body waited for its Enter, the draft became part of that line
   * and was submitted with it. Behind the lane it lands after every submission
   * already accepted, and once written it is typed text like any other: a
   * guarded submission queued after it sees the draft and stays out.
   */
  stage(text: string, writer?: TerminalInputWriter): void {
    const terminal = this.host.terminalInfo;
    if (this.isInputLocked || terminal.isExited || !terminal.ptyProcess) {
      return;
    }
    const normalized = normalizeSubmitText(text);
    const { body } = splitTrailingNewlines(normalized);
    if (body.length === 0) {
      return;
    }
    // Captured at enqueue so a draft that waited is dropped if a shutdown lock
    // or cancellation came in meanwhile, or if another agent (or a relaunch of
    // this one) owns the pty once the lane frees up.
    const generation = this.inputGeneration;
    const owner = this.captureOwner();
    const launchHint = terminal.launchAgentId;
    this.host.writeQueue.stage(() => {
      // A plugin can address an agent known only by its launch hint. Detection
      // of that agent landing while the draft waits is its arrival; any other
      // agent detected by then is a recipient the draft was never meant for.
      const detected = this.host.terminalInfo.detectedAgentId;
      const recipient =
        owner.agentId === undefined && detected === launchHint
          ? { ...owner, agentId: detected }
          : owner;
      if (this.isStillOwnedBy(generation, recipient)) this.writeStaged(body, writer);
    });
  }

  private writeStaged(body: string, writer: TerminalInputWriter | undefined): void {
    const terminal = this.host.terminalInfo;
    terminal.lastInputTime = Date.now();
    const useBracketedPaste = body.includes("\n") || body.length > PASTE_THRESHOLD_CHARS;
    const write = (data: string) =>
      this.writeInternal(data, undefined, false, undefined, writer, true);
    if (useBracketedPaste && supportsBracketedPaste(terminal)) {
      // The shared formatter, not a hand-built wrapper: it neutralises ESC in
      // the body, so text carrying its own `ESC[201~` cannot end the paste
      // early and hand the rest to the program as typed input.
      write(formatWithBracketedPaste(body.replace(/\n/g, "\r")));
    } else if (body.includes("\n")) {
      write(body.replace(/\n/g, getSoftNewlineSequence(terminal)));
    } else {
      write(body);
    }
  }

  /**
   * `ctx.markPtyWritten()` is the ONLY positive signal this method produces.
   * Every guard below returns normally, so a resolved promise is compatible
   * with nothing having been written at all — which is the silent loss #12337
   * is about.
   */
  async performSubmit(text: string, ctx?: SubmitExecutionContext): Promise<void> {
    const terminal = this.host.terminalInfo;
    // Re-checked after every await below: a shutdown lock taken mid-submit must
    // abandon the trailing Enter, or it submits whatever the teardown signal
    // left in the composer (#11851).
    const generation = this.inputGeneration;
    if (this.isInputLocked) {
      return;
    }
    terminal.lastInputTime = Date.now();
    const laneSubmittedBefore = this.laneSubmittedAt;
    this.laneSubmittedAt = terminal.lastInputTime;
    // Since when the mirror has read every byte, as the line takes the lane: a
    // loss after this is output the screen read before the Enter can't
    // account for (#17984). A gap before it is trusted as the guard trusts it.
    const observedAtAdmission = this.host.analysis.observedSince();

    if (terminal.isExited) {
      return;
    }

    if (!terminal.ptyProcess) {
      return;
    }

    // Notify activity monitor at execution time (not just enqueue time) to ensure
    // the working state transition happens even for queued submissions that execute
    // after a potential idle transition. Issue #2185.
    if (this.host.analysis.hasMonitor() && text.trim().length > 0) {
      this.host.analysis.notifySubmission();
    }

    const normalized = normalizeSubmitText(text);
    const { body, enterCount } = splitTrailingNewlines(normalized);
    const enterSuffix = "\r".repeat(enterCount);

    const identityWatcher = this.host.identityWatcher;

    if (body.length === 0) {
      // A bare Enter at a selector picks its highlighted option (#17984).
      if (ctx?.abandonEnterOnInput === true) {
        const owner = this.captureOwner();
        const typedBefore = terminal.lastTypedInputAt;
        const screen = await this.readScreenAtEnter(observedAtAdmission, ctx.holdsAtScreen);
        if (
          screen.held !== undefined ||
          !this.isStillOwnedBy(generation, owner) ||
          this.host.terminalInfo.lastTypedInputAt !== typedBefore ||
          ctx.isWithdrawn?.() === true ||
          screen.changedSince() !== undefined
        ) {
          // Nothing reached the prompt, so a strict line after this one still
          // finds it settled.
          this.laneSubmittedAt = laneSubmittedBefore;
          return;
        }
      }
      identityWatcher.armSuppressSignal();
      if (this.writeStrict(enterSuffix, ctx?.writer)) ctx?.markPtyWritten();
      return;
    }

    const useBracketedPaste = body.includes("\n") || body.length > PASTE_THRESHOLD_CHARS;
    const useOutputSettle = !supportsBracketedPaste(terminal);
    // Only a submission carrying images pays the await: every other body is
    // still written in the same tick it reached the lane. Both the typing
    // baseline and the recipient are taken before it, so input or an agent
    // exit during the stat or between pastes is seen rather than absorbed.
    const carriesImages = ctx?.imagePaths !== undefined && ctx.imagePaths.length > 0;
    const owner = this.captureOwner();
    const typedBeforeBody = terminal.lastTypedInputAt;
    const imageSegments = carriesImages
      ? await this.resolveImageSegments(body, ctx?.imagePaths ?? [])
      : null;
    if (carriesImages) {
      if (!this.isStillOwnedBy(generation, owner)) return;
      // A guarded line whose composer was typed into while the stat ran is
      // abandoned before any of it is written, as it would be before its Enter.
      if (ctx?.abandonEnterOnInput === true && terminal.lastTypedInputAt !== typedBeforeBody) {
        return;
      }
    }

    // A body left in the composer without its Enter is a draft from here on
    // (#16282): a line the gate admits mid-turn would otherwise be submitted
    // with it. Only while the run it was written to still holds the pty: a run
    // that replaced it starts with an empty composer, and a stamp would hold
    // that run until its next state change.
    const leaveDraft = () => {
      const t = this.host.terminalInfo;
      if (!t.ptyProcess || t.isExited) return;
      if (t.detectedAgentId !== owner.agentId || t.agentIncarnation !== owner.incarnation) return;
      stampTypedInput(t, Date.now());
    };

    let bodyWritten: boolean;
    if (imageSegments) {
      const outcome = await this.writeImageSegments(imageSegments, generation, owner, ctx?.writer);
      // Abandoned only after a paste went in.
      if (outcome === "abandoned") {
        leaveDraft();
        return;
      }
      bodyWritten = outcome === "written";
    } else if (useBracketedPaste && supportsBracketedPaste(terminal)) {
      // See `stage`: an unsanitised body could close the paste itself, and
      // whatever follows would reach the agent as keystrokes, submits included.
      // Page-derived text (DOM ids, labels) reaches here from the Element Picker.
      const payload = formatWithBracketedPaste(body.replace(/\n/g, "\r"));
      bodyWritten = this.writeStrict(payload, ctx?.writer);
    } else if (body.includes("\n") && !supportsBracketedPaste(terminal)) {
      const softNewline = getSoftNewlineSequence(terminal);
      bodyWritten = this.writeStrict(body.replace(/\n/g, softNewline), ctx?.writer);
    } else {
      bodyWritten = this.writeStrict(body, ctx?.writer);
    }

    // A declined body write means the pty went away between the entry guards
    // and here. Nothing is in the composer, so stop rather than sending a bare
    // Enter after it.
    if (!bodyWritten) {
      return;
    }
    // Every input write counts, the person's and any staged text alike, where
    // the draft stamp below moves nothing: a held Enter is written later only
    // if nothing at all was written after the body.
    const inputAtBodyWrite = this.inputCount;
    const typedAtBodyWrite = carriesImages ? typedBeforeBody : terminal.lastTypedInputAt;

    if (this.isInputLocked || this.inputGeneration !== generation) {
      leaveDraft();
      return;
    }

    if (useOutputSettle) {
      await this.host.writeQueue.waitForOutputSettle({
        debounceMs: OUTPUT_SETTLE_DEBOUNCE_MS,
        maxWaitMs: OUTPUT_SETTLE_MAX_WAIT_MS,
        pollMs: OUTPUT_SETTLE_POLL_INTERVAL_MS,
      });
    } else {
      await delay(getSubmitEnterDelay(terminal));
    }

    // Read before the checks below, so they run again on everything that
    // happened while it read, unless they already stop the Enter.
    const enterStopped = () =>
      this.host.terminalInfo.lastTypedInputAt !== typedAtBodyWrite ||
      ctx?.isWithdrawn?.() === true ||
      !this.isStillOwnedBy(generation, owner);
    const screen =
      ctx?.abandonEnterOnInput === true && !enterStopped()
        ? await this.readScreenAtEnter(
            observedAtAdmission,
            ctx.holdsAtScreen,
            ctx.completesHeldEnter?.readsPaused
          )
        : undefined;

    if (!this.host.terminalInfo.ptyProcess) {
      return;
    }

    if (this.isInputLocked || this.inputGeneration !== generation) {
      leaveDraft();
      return;
    }

    // The user typed into the composer while this body sat there waiting for
    // its Enter. Submitting now would send their keystrokes as part of a line
    // they did not write, so the Enter is dropped and the record says so.
    if (
      ctx?.abandonEnterOnInput === true &&
      this.host.terminalInfo.lastTypedInputAt !== typedAtBodyWrite
    ) {
      ctx.markEnterHeld?.("typed-input");
      return;
    }
    // Its requester took it back — the user stopped the pane's notices, or
    // turned the MCP server off — or its own hold at the Enter said no
    // (#17908), while the body waited for its Enter. The body stays in the
    // composer unsent, which is a draft from here on, as a staged line is.
    if (ctx?.isWithdrawn?.() === true) {
      ctx.noteEnterHold?.("withdrawn");
      // Another incarnation in the pty starts with an empty composer; short of
      // that the body still counts as a draft, even while detection blinks.
      if (this.host.terminalInfo.agentIncarnation === owner.incarnation) {
        stampTypedInput(this.host.terminalInfo, Date.now());
      }
      return;
    }

    // The pty and generation outlive an agent quitting into its shell or being
    // relaunched, so the checks above miss both; the Enter would then submit
    // to a recipient that never received the body (#15553).
    if (!this.isStillOwnedBy(generation, owner)) {
      return;
    }

    // A dialog the agent drew while the body waited (#17984) isn't in the
    // state the guard reads until a quiet spell later, and would take the
    // Enter as a pick. Held, the body stays in the composer as a draft.
    const heldBy = screen === undefined ? undefined : (screen.held ?? screen.changedSince());
    let afterHold = false;
    if (heldBy !== undefined) {
      leaveDraft();
      ctx?.markEnterHeld?.(heldBy);
      // A notice line is still written once a quiet screen shows its body
      // alone in the composer (#18300): an idle pane takes no turn that would
      // ever submit it, and nobody may be watching.
      const completion = ctx?.completesHeldEnter;
      if (completion === undefined || !LIFTABLE_HOLDS.has(heldBy)) return;
      let lastRead = "other" as "empty" | "other";
      const stillProven = await this.awaitHeldEnterProof(body, {
        generation,
        owner,
        inputSequence: inputAtBodyWrite,
        observedAtAdmission,
        isWithdrawn: () => ctx?.isWithdrawn?.() === true,
        readsPaused: completion.readsPaused ?? (() => false),
        deadline: completion.queuedAt + HELD_ENTER_DEADLINE_MS,
        onRead: (empty) => {
          lastRead = empty ? "empty" : "other";
        },
      });
      // Run in the same turn as the Enter below, so nothing lands between.
      if (stillProven === null || !stillProven()) {
        // Still a draft, whatever state changes were published while it
        // waited, unless the last look found the composer cleared.
        if (lastRead !== "empty") leaveDraft();
        return;
      }
      afterHold = true;
    }

    identityWatcher.armSuppressSignal();
    // Sent into a running agent, the body is the agent's input, not a new
    // shell command that would replace the agent's identity.
    if (identityWatcher.agentOwnsInput) identityWatcher.discardCapturedInput();
    else identityWatcher.onShellSubmit(body);
    let enterWritten = false;
    try {
      enterWritten = this.writeStrict(enterSuffix, ctx?.writer);
    } finally {
      // Settles may have been published while it waited: still a draft.
      if (afterHold && !enterWritten) leaveDraft();
    }
    if (enterWritten) {
      // The turn this starts came after any settle seen while the line waited,
      // so a strict line still waits for it.
      if (afterHold) this.laneSubmittedAt = Date.now();
      // Before the lane takes its next line, which must wait for the new
      // process's own prompt (#18018).
      if (restartsRunInPlace(owner.agentId, body)) {
        markPromptUnseen(this.host.terminalInfo, Date.now());
      }
      ctx?.markPtyWritten();
    }
  }

  /**
   * The screen just before a guarded line's Enter (#17984): the check that
   * held the Enter, or a re-check, run again right before the Enter, that
   * nothing has reached the terminal since. Held when the read shows a choice
   * selector, can't show it saw every byte that came in (a mirror that lost
   * output since the line took the lane, a read that failed, timed out or was
   * overtaken by output), or comes back empty. A pass says only what the
   * screen showed: output still in the pty, or a frame the agent hasn't
   * flushed, can't be seen from here.
   */
  private async readScreenAtEnter(
    observedAtAdmission: number | null,
    holdsAtScreen?: (serialized: string) => boolean,
    readsPaused?: () => boolean
  ): Promise<EnterScreenCheck> {
    if (observedAtAdmission === null) return { held: "mirror-gap" };
    const mark = this.host.outputMark();
    const changedSince = (): TerminalEnterHoldCause | undefined =>
      this.host.analysis.observedSince() !== observedAtAdmission
        ? "mirror-gap"
        : this.host.outputMark() !== mark
          ? "output-during-read"
          : readsPaused?.() === true
            ? "reads-paused"
            : undefined;
    try {
      const snapshot = await this.serializeScreenWithin();
      const changed = changedSince();
      if (changed !== undefined) return { held: changed };
      if (snapshot === null) return { held: "screen-unreadable" };
      if (showsSelectorAtEnter(snapshot.data, this.host.terminalInfo.detectedAgentId)) {
        return { held: "selector" };
      }
      if (holdsAtScreen !== undefined && !holdsAtScreen(snapshot.data)) {
        return { held: "screen-veto" };
      }
      return { changedSince };
    } catch {
      return { held: "screen-unreadable" };
    }
  }

  /** The visible screen, or null when the read failed or took too long. */
  private async serializeScreenWithin(): Promise<SerializedTerminalSnapshot | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ENTER_SCREEN_READ_TIMEOUT_MS);
      timer.unref?.();
    });
    try {
      return await Promise.race([
        Promise.resolve()
          .then(() => this.host.serializeScreen())
          .catch(() => null),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Wait for proof that a notice line's held Enter may be written after all
   * (#18300): output still for a while, then a screen read in that stillness
   * showing the body alone in the agent's input box, with no selector. The
   * proof is void once anything at all is written to the pty, the line is
   * withdrawn or locked out, its run is replaced, or the mirror loses output;
   * it waits while the pty's reads are paused or the turn ended on a question.
   * Returns a re-check to run right before the Enter, or null when the hold
   * stands. The line keeps the lane while it waits, so no other line can be
   * typed on top of its body; the wait ends {@link HELD_ENTER_DEADLINE_MS}
   * after the line was queued.
   */
  private async awaitHeldEnterProof(
    body: string,
    line: {
      generation: number;
      owner: AgentOwner;
      inputSequence: number;
      observedAtAdmission: number | null;
      isWithdrawn: () => boolean;
      readsPaused: () => boolean;
      deadline: number;
      /** Told after each proof read whether it found the composer empty. */
      onRead: (empty: boolean) => void;
    }
  ): Promise<(() => boolean) | null> {
    // Counted in polls as well as by the clock, so a clock stepped back
    // can't stretch the wait past main's last look.
    let polls = Math.ceil((line.deadline - Date.now()) / HELD_ENTER_POLL_MS);
    const stillHeld = () =>
      polls > 0 &&
      Date.now() < line.deadline &&
      this.inputCount === line.inputSequence &&
      !line.isWithdrawn() &&
      this.isStillOwnedBy(line.generation, line.owner) &&
      line.observedAtAdmission !== null &&
      this.host.analysis.observedSince() === line.observedAtAdmission;
    // A prose question the turn ended on would take the line as its answer,
    // which a notice line is never admitted as; a turn still published as
    // working may be one whose question isn't classified yet.
    const notAtPrompt = () =>
      this.host.terminalInfo.agentState === "working" ||
      this.host.terminalInfo.waitingReason === "question";
    let mark = this.host.outputMark();
    let quietSince = Date.now();
    // What a read already found wanting was read at: the same output and the
    // same published state read the same again.
    let readAt: string | undefined;
    const readKey = () =>
      `${mark}:${this.host.terminalInfo.agentState}:${this.host.terminalInfo.waitingReason}`;
    while (stillHeld()) {
      await delay(HELD_ENTER_POLL_MS);
      polls--;
      if (!stillHeld()) return null;
      const now = this.host.outputMark();
      // Unread bytes may change the screen without moving the mark.
      if (now !== mark || line.readsPaused()) {
        mark = now;
        quietSince = Date.now();
        readAt = undefined;
        continue;
      }
      if (Date.now() - quietSince < HELD_ENTER_QUIET_MS || readAt === readKey()) continue;
      const key = readKey();
      const snapshot = await this.serializeScreenWithin();
      if (!stillHeld()) return null;
      if (snapshot === null || this.host.outputMark() !== mark || line.readsPaused()) continue;
      readAt = key;
      const agentId = this.host.terminalInfo.detectedAgentId;
      // Read even away from the prompt, so a composer found cleared isn't left a draft.
      line.onRead(composerShowsEmpty(snapshot.data, agentId));
      if (notAtPrompt() || !composerHoldsExactly(snapshot.data, agentId, body)) continue;
      const proven = mark;
      return () =>
        stillHeld() && this.host.outputMark() === proven && !line.readsPaused() && !notAtPrompt();
    }
    return null;
  }

  /**
   * The body split into text and image segments when this submission carries
   * images the live agent can take as attachments (#12792), else `null` and
   * the body goes out through the ordinary single write.
   *
   * An image only becomes an attachment when its path is a local absolute
   * image path that exists as a regular file right now; anything else stays in
   * the text exactly as the composer wrote it, so a missing or remote file is
   * never announced as attached.
   */
  private async resolveImageSegments(
    body: string,
    imagePaths: readonly string[]
  ): Promise<ImageInputSegment[] | null> {
    if (!supportsImagePathInput(this.host.terminalInfo)) return null;
    const candidates = [...new Set(imagePaths.filter(isImageAttachmentPath))];
    if (candidates.length === 0) return null;
    const exists = await Promise.all(candidates.map(isRegularFile));
    const existing = new Set(candidates.filter((_, index) => exists[index]));
    // Filtered from the original list, not the deduplicated one: two chips for
    // the same image are two attachments.
    const deliverable = imagePaths.filter((imagePath) => existing.has(imagePath));
    if (deliverable.length === 0) return null;
    const segments = splitImageInputSegments(body, deliverable);
    return segments.some((segment) => segment.kind === "image") ? segments : null;
  }

  /**
   * Write the body as separate pastes, in order: each image as a bracketed
   * paste whose whole payload is its raw path — the only shape the CLIs turn
   * into an attachment — and the text between them as bracketed pastes of
   * their own. Text is wrapped even when short so a segment starting with `/`
   * or `@` cannot open the CLI's command or file picker.
   *
   * Consecutive writes are spaced by the agent's submit delay: an Ink CLI
   * drops input written in the same tick as the last, and a Ratatui CLI would
   * fold back-to-back pastes into one burst, burying the path in text again.
   */
  private async writeImageSegments(
    segments: readonly ImageInputSegment[],
    generation: number,
    owner: AgentOwner,
    writer: TerminalInputWriter | undefined
  ): Promise<"written" | "declined" | "abandoned"> {
    const gapMs = getSubmitEnterDelay(this.host.terminalInfo);
    let first = true;
    for (const segment of segments) {
      const payload = segment.kind === "image" ? segment.path : segment.text.replace(/\n/g, "\r");
      if (payload.length === 0) continue;
      if (!first) {
        await delay(gapMs);
        if (!this.isStillOwnedBy(generation, owner)) return "abandoned";
      }
      if (!this.writeStrict(formatWithBracketedPaste(payload), writer)) {
        return first ? "declined" : "abandoned";
      }
      first = false;
    }
    return first ? "declined" : "written";
  }

  /**
   * Whether a submission may keep writing: the pty is still there, no shutdown
   * or newer generation has taken the input, and the agent it was addressed to
   * still owns the terminal. An agent that exited into its shell mid-sequence
   * must not receive the rest of the pastes, let alone the Enter.
   */
  private isStillOwnedBy(generation: number, owner: AgentOwner): boolean {
    const terminal = this.host.terminalInfo;
    if (!terminal.ptyProcess || terminal.isExited) return false;
    if (this.isInputLocked || this.inputGeneration !== generation) return false;
    // The incarnation as well as the id: the same agent relaunched in this pty
    // is a new session that did not ask for the rest of these pastes.
    return (
      terminal.detectedAgentId === owner.agentId && terminal.agentIncarnation === owner.incarnation
    );
  }

  private captureOwner(): AgentOwner {
    const terminal = this.host.terminalInfo;
    return { agentId: terminal.detectedAgentId, incarnation: terminal.agentIncarnation };
  }

  // Side-effects shared by both PTY write paths when xterm forwards a CSI I/O
  // focus report. Mirrors the resize handler's pattern (notifyResize +
  // agentOutputTemperature.noteResize): open the ActivityMonitor suppression
  // window AND invalidate the agentOutputTemperature baseline so the redraw
  // that follows the focus event is treated as a fresh comparison point.
  private handleFocusInput(): void {
    this.host.analysis.notifyFocus();
  }
}
