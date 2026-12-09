import type { IDisposable, Terminal as HeadlessTerminalType } from "@xterm/headless";
import xtermPackage from "@xterm/xterm/package.json" with { type: "json" };
import { TERMINAL_IMAGE_ADDON_OPTIONS } from "../../../../shared/config/terminalImageAddon.js";

/**
 * Makes a headless mirror produce the replies the renderer's xterm gives the
 * same stream (#18364), for agent and plain terminals alike, from the mirror's
 * first byte. The renderer it speaks for is an opened pane: `@xterm/xterm` with
 * Unicode 11, `@xterm/addon-image` on Daintree's options, and the cursor blink
 * off, as it is for every agent terminal.
 *
 * Most replies already come out of the headless parser byte for byte; this
 * rewrites the two it words differently (DA1, XTVERSION) and adds the ones the
 * image addon contributes: CSI 18t, XTSMGRAPHICS, the kitty graphics query and
 * transmit acknowledgement, and the focus report an unfocused pane sends when
 * focus reporting is turned on.
 *
 * It answers nothing that needs the renderer's display or image store: pixel
 * sizes (CSI 14t/16t, the SIXEL canvas geometry, OSC 1337 ReportCellSize),
 * theme colours (OSC 4/12, CSI ?996n; OSC 10/11 belong to OscResponder),
 * focus-in, kitty placement and the display acknowledgement of
 * transmit-and-display, a kitty command sent whole with over 10 MB of data,
 * and, from the first chunk of a chunked kitty upload until RIS, DECSTR, a
 * palette reset or a delete-all without data, every kitty command with data.
 * While a restore parks the mirror on the saved grid it gives no reply that
 * reads the grid; output parsed in that window is laid out on the saved grid,
 * so a later CPR can differ. Images also move the renderer's cursor where the
 * mirror's stays put, so a CPR after one can differ.
 *
 * Who writes these replies to the PTY is not decided here; the caller gets
 * every one through `onReply`.
 */
export function installRendererReplyParity(
  terminal: HeadlessTerminalType,
  onReply: (data: string) => void,
  options: { isOffGrid?: () => boolean } = {}
): RendererReplyParity {
  let withheld = 0;
  // A restore parks the mirror on the grid its snapshot was saved at until the
  // replay lands, where the renderer is already on the live one; a reply that
  // reads the grid would describe the wrong one meanwhile.
  const emit = (data: string, readsGrid = false): void => {
    if (withheld > 0) return;
    if (readsGrid && options.isOffGrid?.()) return;
    onReply(data);
  };
  const kitty = new KittyGraphicsQuery(emit);
  const graphics = new GraphicsAttributes(() => kitty.reset());

  // The image addon turns this on in the renderer. xterm only calls a CSI t
  // handler for a window operation the options allow.
  const windowOptions = terminal.options.windowOptions;
  terminal.options.windowOptions = { ...windowOptions, getWinSizeChars: true };

  const disposables: IDisposable[] = [
    terminal.onData((data) => emit(rewriteHeadlessReply(data), readsGrid(data))),
    terminal.parser.registerCsiHandler({ final: "t" }, (params) => {
      if (firstParam(params) !== 18) return false;
      // Consumed, so the headless parser never sends it anywhere else.
      emit(`\x1b[8;${terminal.rows};${terminal.cols}t`, true);
      return true;
    }),
    terminal.parser.registerCsiHandler({ prefix: "?", final: "S" }, (params) => {
      const reply = graphics.handle(params);
      if (reply !== null) emit(reply);
      return true;
    }),
    terminal.parser.registerCsiHandler({ prefix: "?", final: "h" }, (params) => {
      // Each top-level 1004 reports; a subparameter is no mode of its own.
      for (const param of params) {
        if (param === 1004) emit(FOCUS_OUT_REPORT);
      }
      return false;
    }),
    terminal.parser.registerEscHandler({ final: "c" }, () => {
      graphics.reset();
      kitty.reset();
      return false;
    }),
    terminal.parser.registerCsiHandler({ intermediates: "!", final: "p" }, () => {
      graphics.reset();
      kitty.reset();
      return false;
    }),
  ];
  // The image addon reads APC G through xterm's own parser, in parts, so it
  // reads a sequence the public handler would drop at 10 MB; the host reads it
  // the same way.
  const kittyHandler = (
    terminal as unknown as TerminalParserCore
  )._core?._inputHandler?._parser?.registerApcHandler?.({ final: "G" }, kitty);
  if (kittyHandler) disposables.push(kittyHandler);

  return {
    withholdDuring: (replay) => {
      withheld++;
      try {
        return replay();
      } finally {
        // Parsed right after the replay's own writes and before anything
        // written later, which xterm parses in order.
        terminal.write("", () => {
          withheld--;
        });
      }
    },
    dispose: () => {
      for (const disposable of disposables.splice(0)) {
        try {
          disposable.dispose();
        } catch {
          // The mirror may already be gone.
        }
      }
      try {
        terminal.options.windowOptions = windowOptions;
      } catch {
        // The mirror may already be gone.
      }
    },
  };
}

export interface RendererReplyParity extends IDisposable {
  /**
   * Runs `replay`, withholding the replies to what it writes: a restored
   * screen is history, not a program asking anything now.
   */
  withholdDuring<T>(replay: () => T): T;
}

/** The XTVERSION reply the renderer's bundled xterm gives. */
export const RENDERER_XTVERSION_REPLY = `\x1bP>|xterm.js(${xtermPackage.version})\x1b\\`;

// The headless parser answers DA1 as a plain xterm; the image addon overrides it
// to advertise SIXEL (VT220, SIXEL, charsets, ANSI colours).
const HEADLESS_DA1_REPLY = "\x1b[?1;2c";
const RENDERER_DA1_REPLY = "\x1b[?62;4;9;22c";
// eslint-disable-next-line no-control-regex
const HEADLESS_XTVERSION_REPLY = /^\x1bP>\|xterm\.js\([^)]*\)\x1b\\$/;
const FOCUS_OUT_REPORT = "\x1b[O";
// CPR and DEC CPR give the cursor's place, DECRQSS for DECSTBM the margins.
// eslint-disable-next-line no-control-regex
const GRID_REPLY = /^\x1b\[\??\d+;\d+R$|^\x1bP1\$r\d+;\d+r\x1b\\$/;

function readsGrid(reply: string): boolean {
  return GRID_REPLY.test(reply);
}

function rewriteHeadlessReply(data: string): string {
  if (data === HEADLESS_DA1_REPLY) return RENDERER_DA1_REPLY;
  if (HEADLESS_XTVERSION_REPLY.test(data)) return RENDERER_XTVERSION_REPLY;
  return data;
}

function firstParam(params: (number | number[])[]): number | undefined {
  const first = params[0];
  return Array.isArray(first) ? first[0] : first;
}

// Mirrors @xterm/addon-image's defaults and its XTSMGRAPHICS handler.
const MAX_SIXEL_PALETTE_SIZE = 4096;
const SIXEL_PALETTE_LIMIT_DEFAULT = 4096;
const GA_ITEM_COLORS = 1;
const GA_ITEM_SIXEL_GEO = 2;
const GA_READ = 1;
const GA_SET_DEFAULT = 2;
const GA_SET = 3;
const GA_READ_MAX = 4;
const GA_SUCCESS = 0;
const GA_ITEM_ERROR = 1;
const GA_ACTION_ERROR = 2;

class GraphicsAttributes {
  private paletteLimit = SIXEL_PALETTE_LIMIT_DEFAULT;

  // The addon resets its image protocol handlers along with the palette limit.
  constructor(private readonly resetProtocolHandlers: () => void) {}

  reset(): void {
    this.paletteLimit = SIXEL_PALETTE_LIMIT_DEFAULT;
  }

  /** The renderer's reply, or null when it sends none or only it can say. */
  handle(params: (number | number[])[]): string | null {
    if (params.length < 2) return null;
    const item = params[0];
    const action = params[1];
    const report = (body: string): string => `\x1b[?${String(item)};${body}S`;
    if (item === GA_ITEM_COLORS) {
      switch (action) {
        case GA_READ:
          return report(`${GA_SUCCESS};${this.paletteLimit}`);
        case GA_SET_DEFAULT:
          this.paletteLimit = SIXEL_PALETTE_LIMIT_DEFAULT;
          this.resetProtocolHandlers();
          return report(`${GA_SUCCESS};${this.paletteLimit}`);
        case GA_SET: {
          const value = params[2];
          if (params.length > 2 && !Array.isArray(value) && value <= MAX_SIXEL_PALETTE_SIZE) {
            this.paletteLimit = value;
            return report(`${GA_SUCCESS};${this.paletteLimit}`);
          }
          return report(`${GA_ACTION_ERROR}`);
        }
        case GA_READ_MAX:
          return report(`${GA_SUCCESS};${MAX_SIXEL_PALETTE_SIZE}`);
        default:
          return report(`${GA_ACTION_ERROR}`);
      }
    }
    if (item === GA_ITEM_SIXEL_GEO) {
      switch (action) {
        case GA_READ:
          // The renderer's canvas size in CSS pixels, which only it knows.
          return null;
        case GA_READ_MAX: {
          const side = Math.floor(Math.sqrt(TERMINAL_IMAGE_ADDON_OPTIONS.pixelLimit));
          return report(`${GA_SUCCESS};${side};${side}`);
        }
        default:
          return report(`${GA_ACTION_ERROR}`);
      }
    }
    return report(`${GA_ITEM_ERROR}`);
  }
}

// Mirrors @xterm/addon-image's kitty graphics handler for the replies that need
// no image storage or rendering: the capability query (a=q), a transmit's
// acknowledgement (a=t), the errors transmit-and-display (a=T) gives before it
// displays anything, each whole in one APC, an i/I conflict, and an
// unsupported action.
const KITTY_MAX_CONTROL_DATA = 512;
// Data held to check a command sent whole; with more, its reply is the renderer's.
const KITTY_MAX_HELD_DATA = 10_000_000;
const KITTY_SEMICOLON = 0x3b;
const KITTY_BYTES_PER_PIXEL_RGB = 3;
const KITTY_BYTES_PER_PIXEL_RGBA = 4;
const KITTY_FORMAT_RGBA = 32;
const KITTY_FORMAT_PNG = 100;
// Placement answers from the image store; delete never answers.
const KITTY_PLACEMENT = "p";
const KITTY_DELETE = "d";

interface KittyCommand {
  action?: string;
  deleteSelector?: string;
  transmission?: string;
  format?: number;
  id?: number;
  imageNumber?: number;
  width?: number;
  height?: number;
  more?: number;
  quiet?: number;
}

/** xterm's own APC handler shape: the sequence in parts, as code points. */
interface StreamingApcHandler {
  start(): void;
  put(codes: Uint32Array, start: number, end: number): void;
  end(success: boolean): boolean;
}

/** The parser behind a terminal's public API, where the image addon registers. */
interface TerminalParserCore {
  _core?: {
    _inputHandler?: {
      _parser?: {
        registerApcHandler?(id: { final: string }, handler: StreamingApcHandler): IDisposable;
      };
    };
  };
}

class KittyGraphicsQuery implements StreamingApcHandler {
  // Set by the first chunk of an upload. The renderer keeps an upload until its
  // last chunk and drops one on paths the host cannot see (data it fails to
  // decode, its size limit, where a write happens to split), so from then on a
  // command with data may be a chunk of an upload there, and its reply is left
  // to the renderer until a reset drops every upload on both sides.
  private uploadMayBePending = false;
  private control = "";
  private controlLength = 0;
  private inControl = true;
  private aborted = false;
  private data = "";
  private dataLength = 0;

  constructor(private readonly emit: (data: string) => void) {}

  start(): void {
    this.control = "";
    this.controlLength = 0;
    this.inControl = true;
    this.aborted = false;
    this.data = "";
    this.dataLength = 0;
  }

  put(codes: Uint32Array, start: number, end: number): void {
    if (this.aborted) return;
    let from = start;
    if (this.inControl) {
      let stop = end;
      for (let i = start; i < end; i++) {
        if (codes[i] === KITTY_SEMICOLON) {
          stop = i;
          this.inControl = false;
          break;
        }
      }
      this.controlLength += stop - start;
      // The addon drops a command whose control data runs past its limit.
      if (this.controlLength > KITTY_MAX_CONTROL_DATA) {
        this.aborted = true;
        return;
      }
      this.control += String.fromCodePoint(...codes.subarray(start, stop));
      if (this.inControl) return;
      // The addon checks the header the moment it ends and answers a bad one
      // there, in the chunk that holds the semicolon (#18367).
      const cmd = parseKittyCommand(this.control);
      if (cmd.id !== undefined && cmd.imageNumber !== undefined) {
        this.respond(cmd.id, "EINVAL:cannot specify both i and I keys", cmd.quiet ?? 0);
        this.aborted = true;
        return;
      }
      from = stop + 1;
    }
    this.dataLength += end - from;
    if (this.dataLength > KITTY_MAX_HELD_DATA) {
      this.data = "";
      return;
    }
    // The addon's decoder reads each character as the byte it ends in.
    for (let i = from; i < end; i += 8192) {
      const bytes = new Uint8Array(codes.subarray(i, Math.min(end, i + 8192)));
      this.data += String.fromCharCode(...bytes);
    }
  }

  end(success: boolean): boolean {
    if (success && !this.aborted) this.handle();
    this.control = "";
    this.data = "";
    return true;
  }

  reset(): void {
    this.uploadMayBePending = false;
  }

  private handle(): void {
    const cmd = parseKittyCommand(this.control);
    if (cmd.id !== undefined && cmd.imageNumber !== undefined) {
      this.respond(cmd.id, "EINVAL:cannot specify both i and I keys", cmd.quiet ?? 0);
      return;
    }
    const action = cmd.action ?? "t";
    if (this.inControl) {
      if (action === KITTY_DELETE) {
        // Without data a delete-all always runs, and drops every upload.
        const selector = cmd.deleteSelector ?? "a";
        if (selector === "a" || selector === "A") this.reset();
      } else if (action === "q") {
        this.respond(cmd.id ?? 0, "OK", cmd.quiet ?? 0);
      } else if (action !== KITTY_PLACEMENT && cmd.id !== undefined) {
        // Without a payload even a transmit is an unsupported action.
        this.respond(cmd.id, "EINVAL:unsupported action", cmd.quiet ?? 0);
      }
      return;
    }
    // A delete never answers, and with data it may not even run.
    if (action === KITTY_DELETE) return;
    if (cmd.more === 1) {
      this.uploadMayBePending = true;
      return;
    }
    if (this.uploadMayBePending || this.dataLength > KITTY_MAX_HELD_DATA) return;
    if (action === "q") {
      this.query(cmd, this.data);
    } else if (action === "t") {
      this.transmit(cmd, this.data);
    } else if (action === "T") {
      this.transmitAndDisplay(cmd, this.data);
    } else if (action !== KITTY_PLACEMENT && cmd.id !== undefined) {
      this.respond(cmd.id, "EINVAL:unsupported action", cmd.quiet ?? 0);
    }
  }

  private transmit(cmd: KittyCommand, payload: string): void {
    if (cmd.id === undefined) return;
    const quiet = cmd.quiet ?? 0;
    if ((cmd.transmission ?? "d") !== "d") {
      this.respond(cmd.id, "EINVAL:unsupported transmission medium", quiet);
      return;
    }
    const length = decodedBase64Length(payload);
    if (length === null) {
      this.respond(cmd.id, "EINVAL:invalid base64 data", quiet);
    } else if (length > 0) {
      this.respond(cmd.id, "OK", quiet);
    }
  }

  // The display's own acknowledgement comes from the renderer, after these.
  private transmitAndDisplay(cmd: KittyCommand, payload: string): void {
    if (cmd.id === undefined) return;
    const quiet = cmd.quiet ?? 0;
    if (decodedBase64Length(payload) === null) {
      this.respond(cmd.id, "EINVAL:invalid base64 data", quiet);
    } else if ((cmd.transmission ?? "d") !== "d") {
      this.respond(cmd.id, "EINVAL:unsupported transmission medium", quiet);
    }
  }

  private query(cmd: KittyCommand, payload: string): void {
    const id = cmd.id ?? 0;
    const quiet = cmd.quiet ?? 0;
    if ((cmd.transmission ?? "d") !== "d") {
      this.respond(id, "EINVAL:unsupported transmission medium", quiet);
      return;
    }
    const length = decodedBase64Length(payload);
    if (length === null) {
      this.respond(id, "EINVAL:invalid base64 data", quiet);
      return;
    }
    if (length === 0) {
      this.respond(id, "OK", quiet);
      return;
    }
    const format = cmd.format ?? KITTY_FORMAT_RGBA;
    if (format === KITTY_FORMAT_PNG) {
      this.respond(id, "OK", quiet);
      return;
    }
    const width = cmd.width ?? 0;
    const height = cmd.height ?? 0;
    if (!width || !height) {
      this.respond(id, "EINVAL:width and height required for raw pixel data", quiet);
      return;
    }
    const bytesPerPixel =
      format === KITTY_FORMAT_RGBA ? KITTY_BYTES_PER_PIXEL_RGBA : KITTY_BYTES_PER_PIXEL_RGB;
    if (length < width * height * bytesPerPixel) {
      this.respond(id, "EINVAL:insufficient pixel data", quiet);
      return;
    }
    this.respond(id, "OK", quiet);
  }

  private respond(id: number, message: string, quiet: number): void {
    const isOk = message === "OK";
    if (isOk && quiet >= 1) return;
    if (!isOk && quiet >= 2) return;
    this.emit(`\x1b_Gi=${id};${message}\x1b\\`);
  }
}

function parseKittyCommand(control: string): KittyCommand {
  const cmd: KittyCommand = {};
  for (const part of control.split(",")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const key = part.slice(0, eq);
    const value = part.slice(eq + 1);
    switch (key) {
      case "a":
        cmd.action = value;
        break;
      case "t":
        cmd.transmission = value;
        break;
      case "d":
        cmd.deleteSelector = value;
        break;
      case "f":
        cmd.format = parseInt(value, 10);
        break;
      case "i":
        cmd.id = parseInt(value, 10);
        break;
      case "I":
        cmd.imageNumber = parseInt(value, 10);
        break;
      case "s":
        cmd.width = parseInt(value, 10);
        break;
      case "v":
        cmd.height = parseInt(value, 10);
        break;
      case "m":
        cmd.more = parseInt(value, 10);
        break;
      case "q":
        cmd.quiet = parseInt(value, 10);
        break;
    }
  }
  return cmd;
}

const BASE64_ALPHABET = /^[A-Za-z0-9+/]*$/;

/** Decoded byte count of strict RFC 4648 base64 (padding optional), or null when invalid. */
function decodedBase64Length(payload: string): number | null {
  let body = payload;
  if (body.endsWith("==")) body = body.slice(0, -2);
  else if (body.endsWith("=")) body = body.slice(0, -1);
  if (body.length !== payload.length && payload.length % 4 !== 0) return null;
  if (!BASE64_ALPHABET.test(body)) return null;
  const tail = body.length % 4;
  if (tail === 1) return null;
  return Math.floor(body.length / 4) * 3 + (tail === 0 ? 0 : tail - 1);
}
