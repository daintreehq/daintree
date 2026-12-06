import type { Terminal as HeadlessTerminalType } from "@xterm/headless";

type MouseEncoding = "sgr" | "sgr-pixels";

const encodings = new WeakMap<HeadlessTerminalType, MouseEncoding>();

// SerializeAddon writes a non-default scroll region last, and the restore
// controller reads the input modes from behind it (`leadingInputModes`).
// eslint-disable-next-line no-control-regex -- the escape SerializeAddon writes
const TRAILING_SCROLL_REGION = /\x1b\[\d+;\d+r$/;

/**
 * Follows the mouse encoding the mirror's parser applies. The serializer writes
 * the tracking mode a program set but not its encoding, so a view repainted
 * from a snapshot would report clicks in the default encoding to a program that
 * asked for SGR. xterm keeps only SGR (1006) and SGR pixels (1016), across
 * tracking toggles, and a full reset clears it; a soft reset leaves it.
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

/** A snapshot of the mirror with its mouse encoding restored among the modes it ends on. */
export function withMouseEncoding(data: string, terminal: HeadlessTerminalType): string {
  const encoding = encodings.get(terminal);
  if (encoding === undefined) return data;
  const sequence = encoding === "sgr" ? "\x1b[?1006h" : "\x1b[?1016h";
  const region = TRAILING_SCROLL_REGION.exec(data);
  return region ? data.slice(0, region.index) + sequence + region[0] : data + sequence;
}
