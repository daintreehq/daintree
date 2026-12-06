import type { ITerminalOptions } from "@xterm/xterm";

/**
 * Base terminal options that apply to all terminals.
 * These are the common options shared across all xterm instances.
 */
export const BASE_TERMINAL_OPTIONS = {
  cursorBlink: true,
  cursorStyle: "block" as const,
  // Hollow in a pane that does not hold the keyboard, the convention terminals
  // share: a solid block in every pane said they all took typing.
  cursorInactiveStyle: "outline" as const,
  // Any colour a theme or a user's scheme paints under 4.5:1 against its cell
  // is lifted at render, so terminal text owes AA whatever the palette (VS
  // Code's default). xterm halves the target for SGR 2, so dim still recedes.
  minimumContrastRatio: 4.5,
  // Exactly 1.0 — a fractional line height makes xterm's DOM renderer leave
  // vertical sub-pixel gaps between stacked box-drawing characters, breaking
  // the box borders that agent TUIs draw. (The WebGL renderer hid this by
  // custom-drawing those glyphs to the cell; the DOM renderer cannot.)
  lineHeight: 1.0,
  letterSpacing: 0,
  fontWeight: "normal" as const,
  fontWeightBold: "700" as const,
  allowProposedApi: true,
  macOptionIsMeta: true,
  macOptionClickForcesSelection: true,
  scrollOnUserInput: false,
  fastScrollSensitivity: 5,
  scrollSensitivity: 1.5,
} satisfies Partial<ITerminalOptions>;
