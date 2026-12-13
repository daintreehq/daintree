import type { AgentInputSuggestionConfig } from "./agentRegistry.js";

/**
 * Host-owned readers for a plugin-contributed agent's input box (#18476). A
 * manifest names one (`contributes.agents[].inputLine.reader`) and Daintree
 * supplies the rule, so what reads as `empty` is decided by captures Daintree
 * ships and tests, never by patterns a plugin writes.
 *
 * - `pi-editor`: Pi's editor, the rows between two rules drawn in a theme
 *   colour, with no prompt glyph. Checked against Pi 1.10.0 at its default
 *   `editorPaddingX` 0 and drawn cursor; a blank editor at any other padding,
 *   and any editor under `showHardwareCursor`, reads `unknown`.
 */
export const INPUT_LINE_READERS = ["pi-editor"] as const;

export type InputLineReader = (typeof INPUT_LINE_READERS)[number];

/** The rule a reader stands for, its marks naming the agent as `label`. */
export function buildInputLineReader(
  reader: InputLineReader,
  label: string
): AgentInputSuggestionConfig {
  switch (reader) {
    case "pi-editor":
      return { label, frame: "editor", borderPattern: "^─{3,}\\s*$" };
  }
}
