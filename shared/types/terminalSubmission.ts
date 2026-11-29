/**
 * Correlated tracking for one submission handed to a terminal (#12337).
 *
 * `terminal.sendCommand` returns once the text is queued, never once it has
 * been delivered — blocking on delivery would mean waiting on an agent, which
 * can take arbitrarily long. That left a client unable to tell "delivered and
 * ignored" from "never delivered", because both read as an unchanged
 * `agentState`. Agent state is not the fallback proxy either: the activity
 * monitor is notified at `TerminalInputController.submit()`, before anything is
 * queued, so it moves for a submission whose Enter is never written.
 *
 * A caller therefore mints a token, hands it to `sendCommand`, and asks for it
 * back later through `terminal.getStatus`. The submit path stays
 * fire-and-forget; only the read is new.
 *
 * What a phase can honestly claim stops at Daintree's own boundary.
 * `node-pty`'s `write()` returns void and queues asynchronously, so the
 * strongest positive observation available is that the body and the trailing
 * Enter were handed to it without a synchronous throw. That the agent read
 * them, took the turn, or acted on them is not observable from here and is not
 * claimed by any phase.
 */
export type TerminalSubmissionPhase =
  /** Accepted onto this terminal's submit lane. Nothing has been written yet. */
  | "queued"
  /**
   * Holding the composer: the body may be written and the trailing Enter is
   * still to come. A submit stays here for as long as it takes — the lane is
   * never released early, because starting the next submit is what merges two
   * prompts into one (#11875).
   */
  | "writing"
  /**
   * Every body write and the complete trailing Enter returned from
   * `node-pty.write()` without throwing. The strongest claim available, and it
   * is about the pty, not the agent: bytes accepted by node-pty's write queue
   * have not necessarily been read by the process on the other end, and an
   * agent that read them may still discard them.
   */
  | "pty_written"
  /**
   * A write threw, or the submit rejected. Part of the body may already be
   * sitting in the composer with no Enter behind it, so this is not a signal
   * that re-sending is safe.
   */
  | "failed"
  /**
   * Daintree abandoned the rest of the submission — a graceful-shutdown input
   * lock, a superseding generation, the terminal exiting, or the queue being
   * dropped. Body bytes written before the abandon are still in the composer,
   * so this is not a signal that re-sending is safe either.
   */
  | "cancelled"
  /**
   * The terminal was read successfully and holds no record for this token.
   * Synthesised on read, never stored: it means the token was never accepted
   * here, or its outcome has aged out of the retained window
   * ({@link MAX_RETAINED_SUBMISSIONS}), or the pty-host restarted under it.
   * Distinct from an entry `error`, which means the terminal itself could not
   * be read.
   */
  | "unknown";

/**
 * Where a `cancelled` guarded line stopped, when the host saw it (#18157).
 *
 * - `admission`: its guard refused it as it took the lane. Nothing of it was
 *   written.
 * - `enter`: its whole body was written and the host held its own Enter back,
 *   for a dialog drawn while the body waited, a screen it couldn't read, or
 *   input since the body. The body is in the composer unsent, as a draft that
 *   whoever is at the pane may still submit.
 */
export type TerminalSubmissionStop = "admission" | "enter";

/**
 * Which check held a guarded line's Enter back (#18300), so a spurious hold
 * can be told from a real one in the log.
 *
 * - `typed-input`: something was typed into the pane after the body.
 * - `withdrawn`: its requester took it back, or its own hold at the Enter said no.
 * - `mirror-gap`: the host's mirror lost output since the line took the lane,
 *   so no screen read can account for everything that came in.
 * - `reads-paused`: the pty's reads were paused, or had only just resumed, so
 *   bytes the screen doesn't show yet may be waiting (notice lines only).
 * - `screen-unreadable`: the screen read failed, timed out or came back empty.
 * - `output-during-read`: output arrived during the read or between it and the Enter.
 * - `selector`: the screen showed a choice selector, which would take the Enter as a pick.
 * - `screen-veto`: the line's own check of the screen said no.
 */
export type TerminalEnterHoldCause =
  | "typed-input"
  | "withdrawn"
  | "mirror-gap"
  | "reads-paused"
  | "screen-unreadable"
  | "output-during-read"
  | "selector"
  | "screen-veto";

/** One submission's correlation record, as `terminal.getStatus` publishes it. */
export interface TerminalSubmissionRecord {
  token: string;
  phase: TerminalSubmissionPhase;
  /** Epoch milliseconds the phase was entered. Absent for `unknown`. */
  at?: number;
  /**
   * `cancelled` only: where it stopped, when the host knows (#18157). Absent
   * says nothing either way. Main's own reading: `terminal.getStatus` leaves
   * it out.
   */
  cancelledAt?: TerminalSubmissionStop;
  /**
   * The check that held its Enter back, when one did (#18300): on a
   * `cancelled` record the reason it ended, on a `pty_written` one the hold
   * its Enter was written after. Host-internal, as `cancelledAt` is.
   */
  enterHeldBy?: TerminalEnterHoldCause;
  /**
   * `pty_written` only: epoch milliseconds of the terminal's latest viewport
   * change, when that change was stamped more than one progress sample after
   * the Enter was written (#12478). Derived when the record is read, not
   * stored.
   *
   * Absent means no qualifying change has been seen, which is what an agent
   * silently discarding the prompt looks like — but not only that: a change
   * stamped inside the margin is never counted, a resize can absorb real
   * output, and a long think leaves the screen just as still. Present is weak
   * evidence: it orders a change's stamp after the write and does not attribute
   * it, so a startup repaint, a later submission's output, or an echo stamped
   * late by a backlogged mirror satisfies it too. Neither value makes
   * re-sending safe on its own.
   */
  outputChangeAfterWriteAt?: number;
  /**
   * `pty_written` only: what the terminal rendered after the Enter (#16210),
   * so a caller can read the answer to its own send once it has scrolled off.
   * Daintree cannot tell an answer from whatever follows it, so this is the
   * output after the write, kept from its start and ended by the cap, the
   * next submission to this terminal, or its exit.
   */
  output?: TerminalSubmissionOutput;
}

/**
 * How a submission's output capture stands (#16210).
 *
 * - `capturing`: still collecting; a later read can hold more.
 * - `closed`: collection ended, at the cap, the next submission or the exit.
 * - `lost`: the terminal's history was rewritten under the capture (a
 *   scrollback purge it could not line back up with, or a mirror that missed
 *   output), so only the text read before that is kept.
 */
export type TerminalSubmissionOutputState = "capturing" | "closed" | "lost";

export interface TerminalSubmissionOutput {
  /** Rendered rows, secret-redacted, newest last. Never terminal escapes. */
  text: string;
  /** True when the cap cut it: later output was not kept. */
  truncated: boolean;
  state: TerminalSubmissionOutputState;
}

/** Logical lines one submission's output keeps (#16210). */
export const SUBMISSION_OUTPUT_MAX_LINES = 200;

/** UTF-8 bytes one submission's output keeps (#16210). */
export const SUBMISSION_OUTPUT_MAX_BYTES = 16 * 1024;

/**
 * How long a submission's output stays readable (#16210), measured from its
 * Enter and never refreshed by a read. Its record leaving the retained window
 * ends it sooner.
 */
export const SUBMISSION_OUTPUT_RETENTION_MS = 24 * 60 * 60 * 1000;

/**
 * One terminal's answer to a submission-token lookup.
 *
 * Three outcomes, not two, because "this terminal holds no record for your
 * token" and "this terminal could not be read at all" are different claims and
 * only the first is evidence. Collapsing them would let a timed-out RPC report
 * as an authoritative `unknown`, which is the same class of false certainty
 * #12337 exists to remove.
 */
export type TerminalSubmissionLookup =
  /** The terminal was read and holds this record. */
  | { status: "found"; record: TerminalSubmissionRecord }
  /** The terminal was read and holds nothing for this token. */
  | { status: "absent" }
  /**
   * The terminal could not be read — gone, not owned by the caller, or its
   * backend query failed. Nothing was observed, so nothing is claimed.
   */
  | { status: "unreadable" };

/**
 * Finalised outcomes retained per terminal incarnation, oldest evicted first.
 *
 * Only tokened submissions are retained at all — in-app typing and fleet
 * broadcast pass no token and cost nothing — so this bounds a client's own
 * traffic rather than the terminal's. Deep enough that a burst of sends stays
 * queryable after the fact, which is the whole reason last-submission-only was
 * rejected: submissions serialise on one lane, so a burst of three would leave
 * the first two unanswerable.
 */
export const MAX_RETAINED_SUBMISSIONS = 32;
