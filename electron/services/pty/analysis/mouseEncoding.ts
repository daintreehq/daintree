import type { Terminal as HeadlessTerminalType } from "@xterm/headless";

type MouseEncoding = "sgr" | "sgr-pixels";

const encodings = new WeakMap<HeadlessTerminalType, MouseEncoding>();

/**
 * Follows the mouse encoding the mirror's parser applies. The serializer writes
 * the tracking mode a program set but not its encoding, so a view repainted
 * from a snapshot would report clicks in the default encoding to a program that
 * asked for SGR. xterm keeps only SGR (1006) and SGR pixels (1016), and a full
 * reset clears it; a soft reset leaves it.
 */
export function trackMouseEncoding(terminal: HeadlessTerminalType): void {
  terminal.parser.registerCsiHandler({ prefix: "?", final: "h" }, (params) => {
    for (const param of params) {
      if (param === 1006) encodings.set(terminal, "sgr");
      else if (param === 1016) encodings.set(terminal, "sgr-pixels");
    }
    return false;
  });
  terminal.parser.registerCsiHandler({ prefix: "?", final: "l" }, (params) => {
    if (params.some((param) => param === 1006 || param === 1016)) encodings.delete(terminal);
    return false;
  });
  terminal.parser.registerEscHandler({ final: "c" }, () => {
    encodings.delete(terminal);
    return false;
  });
}

/** What restores the mirror's mouse encoding, for the end of its snapshot. */
export function mouseEncodingSuffix(terminal: HeadlessTerminalType): string {
  if (terminal.modes.mouseTrackingMode === "none") return "";
  const encoding = encodings.get(terminal);
  if (encoding === "sgr") return "\x1b[?1006h";
  if (encoding === "sgr-pixels") return "\x1b[?1016h";
  return "";
}
