/**
 * Who sent a piece of terminal input (#18528). Separate from the owned/foreign
 * record in `terminalInputProvenance.ts`, which only asks whether an assistant
 * would overwrite someone else's input and counts every ownerless write as
 * "not this assistant".
 *
 * - `person`: typed, pasted, dropped or sent by someone at a Daintree window.
 * - `assistant`: sent by an agent through Daintree's tools.
 * - `plugin`: sent by a plugin through its host API or an action.
 * - `daintree`: a line Daintree itself wrote, such as a notice or injected context.
 * - `unknown`: nothing named the sender. Never a guess at a person.
 */
export type TerminalInputSource = "person" | "assistant" | "plugin" | "daintree" | "unknown";

/** The sender named where the input entered Daintree, and carried beside it to the pty. */
export interface TerminalInputWriter {
  source: Exclude<TerminalInputSource, "unknown">;
  /** Which assistant or plugin; a person and Daintree itself carry none. */
  principal?: string;
  /** One of several terminals the same send went to. */
  broadcast?: true;
}

/**
 * What one write carried: `submit` an Enter outside a bracketed paste, `paste`
 * text written whole (a bracketed paste, a staged draft, a submission's body),
 * `keys` anything else typed or pressed.
 */
export type TerminalInputKind = "keys" | "paste" | "submit";

/** One write the pty accepted, as the pty host reports it while someone observes input. */
export interface TerminalInputWritten {
  kind: TerminalInputKind;
  /** Absent when nothing named the sender. */
  writer?: TerminalInputWriter;
  /**
   * On a `submit` only (#18538): the reading just before the write was an
   * approval dialog or a menu over the turn, where Enter would pick an option.
   * Absent means any other reading, or a host too old to say: never a prompt.
   */
  dialogBeforeWrite?: true;
  at: number;
}
