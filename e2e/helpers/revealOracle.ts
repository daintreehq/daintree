/**
 * The reveal-correctness harness (#18361): proves that a terminal whose project
 * went unshown, had its output skipped by the pty-host and repainted from the
 * host snapshot on return, ends up indistinguishable from a terminal fed every
 * byte continuously.
 *
 * The oracle is that continuously fed terminal. It is an xterm built in the
 * subject's own renderer the way a real pane is built (same package, options,
 * reflow patch and Unicode widths; `__daintreeCreateOracleTerminalForE2E`),
 * never opened, and fed exactly the bytes the subject's PTY delivered, resized
 * at exactly the stream offsets the PTY was. Those bytes come from the fixture
 * itself: a deterministic local program that writes nothing it does not also
 * record, under `stty raw -echo` so no line discipline rewrites its output
 * (ONLCR is off). Its first output is RIS, which resets every buffer, mode and
 * the parser, so the shell output before it (prompt, command echo) has no
 * bearing on the comparison. ConPTY re-renders output rather than passing it
 * through, so the harness is POSIX-only.
 *
 * Commands reach the fixture through a control file, never the PTY: input on
 * the PTY is user input to Daintree. Typed input does go through the PTY, and
 * the fixture's echo of it is recorded like any other output.
 */

import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { expect, type ElectronApplication, type Page } from "@playwright/test";
import type { Terminal } from "@xterm/xterm";
import { dispatchAction } from "./actions";
import { runTerminalCommand } from "./terminal";
import { E2E_TEMP_PREFIX, recordTempDir } from "./tempDirs";
import { T_LONG, T_MEDIUM } from "./timeouts";

/** An OSC number nothing in Daintree or xterm handles, so the oracle ignores it. */
export const REVEAL_MARKER_OSC = 7791;

const CONTROL_FILE = "control.jsonl";
const EVENTS_FILE = "events.jsonl";
const OUTPUT_FILE = "out.bin";
const STDIN_FILE = "stdin.log";

export type FixtureEvent =
  | { t: "start"; cols: number; rows: number }
  | { t: "ack"; seq: number; offset: number }
  | { t: "resize"; cols: number; rows: number; offset: number };

type FixtureCommandBody =
  { op: "write"; data: string; marker: boolean } | { op: "echo"; on: boolean } | { op: "quit" };
type FixtureCommand = FixtureCommandBody & { seq: number };

interface RevealFixtureConfig {
  dir: string;
  markerOsc: number;
  files: { control: string; events: string; output: string; stdin: string };
}

/**
 * The fixture program, serialized into its own file the way `fakeAgent.ts`
 * builds its CLI. Runs under plain Node with no imports beyond its arguments.
 */
function revealFixtureProgram(
  config: RevealFixtureConfig,
  fs: typeof import("fs"),
  path: typeof import("path"),
  childProcess: typeof import("child_process")
): void {
  const file = (name: string): string => path.join(config.dir, name);
  const controlFile = file(config.files.control);
  const eventsFile = file(config.files.events);
  const outputFile = file(config.files.output);
  const stdinFile = file(config.files.stdin);
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  let offset = 0;
  let echo = false;
  let consumed = 0;
  let pending = Buffer.alloc(0);

  const stty = (args: string): void => {
    childProcess.execSync(`stty ${args}`, { stdio: ["inherit", "ignore", "ignore"] });
  };
  const record = (event: Record<string, unknown>): void => {
    fs.appendFileSync(eventsFile, JSON.stringify(event) + "\n");
  };
  // Recorded before it is written, and written synchronously, so the record
  // is always at least as far along as the PTY.
  const emit = (text: string): void => {
    const bytes = Buffer.from(text, "utf8");
    fs.appendFileSync(outputFile, bytes);
    offset += bytes.length;
    let written = 0;
    while (written < bytes.length) {
      try {
        written += fs.writeSync(1, bytes, written, bytes.length - written);
      } catch (error) {
        if ((error as { code?: string }).code !== "EAGAIN") throw error;
        Atomics.wait(sleeper, 0, 0, 2);
      }
    }
  };
  const marker = (seq: number): string => `\x1b]${config.markerOsc};${seq}\x07`;

  stty("raw -echo");
  const stdout = process.stdout;
  record({ t: "start", cols: stdout.columns, rows: stdout.rows });
  emit("\x1bc" + marker(0));
  record({ t: "ack", seq: 0, offset });
  stdout.on("resize", () => {
    record({ t: "resize", cols: stdout.columns, rows: stdout.rows, offset });
  });

  process.stdin.on("data", (chunk: Buffer) => {
    fs.appendFileSync(stdinFile, chunk);
    if (!echo) return;
    // Only what was typed: focus and mouse reports are dropped, not echoed.
    const text = chunk.toString("latin1");
    // eslint-disable-next-line no-control-regex -- stripping escape sequences is the point
    const printable = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[^ -~]/g, "");
    if (printable) emit(printable);
  });

  const run = (command: FixtureCommand): void => {
    if (command.op === "write") {
      emit(command.data + (command.marker ? marker(command.seq) : ""));
    } else if (command.op === "echo") {
      echo = command.on;
    } else {
      record({ t: "ack", seq: command.seq, offset });
      try {
        stty("sane");
      } finally {
        process.exit(0);
      }
    }
    record({ t: "ack", seq: command.seq, offset });
  };

  setInterval(() => {
    let size: number;
    try {
      size = fs.statSync(controlFile).size;
    } catch {
      return;
    }
    if (size <= consumed) return;
    const fd = fs.openSync(controlFile, "r");
    const chunk = Buffer.alloc(size - consumed);
    try {
      fs.readSync(fd, chunk, 0, chunk.length, consumed);
    } finally {
      fs.closeSync(fd);
    }
    consumed = size;
    pending = Buffer.concat([pending, chunk]);
    let newline = pending.indexOf(0x0a);
    while (newline !== -1) {
      const line = pending.subarray(0, newline).toString("utf8");
      pending = pending.subarray(newline + 1);
      if (line.trim()) run(JSON.parse(line) as FixtureCommand);
      newline = pending.indexOf(0x0a);
    }
  }, 5);
}

/** JSON with every non-ASCII character escaped, so a line is one byte per char. */
function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\u007f-￿]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`
  );
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Hooks the subject pane needs before the fixture starts: a handler that
 * records the fixture's sequence markers as xterm parses them, and a count of
 * the `hidden-view-skip` notices this view receives. Under Playwright a cached
 * view's renderer is never really frozen, so both keep running while it is
 * cached; the skip itself is decided by main's freeze bookkeeping, which is
 * real.
 */
async function instrumentSubject(page: Page, panelId: string, markerOsc: number): Promise<void> {
  const ok = await page.evaluate(
    ({ id, osc }) => {
      const w = window as unknown as {
        __daintreeGetTerminalForE2E?: (panelId: string) => Terminal | null;
        __daintreeReveal?: { seq: Record<string, number>; skips: Record<string, number> };
        electron?: {
          terminal?: {
            onStatus?: (
              cb: (data: { id: string; status: string; reason?: string }) => void
            ) => void;
          };
        };
      };
      const terminal = w.__daintreeGetTerminalForE2E?.(id);
      if (!terminal || typeof w.electron?.terminal?.onStatus !== "function") return false;
      if (!w.__daintreeReveal) {
        const state = { seq: {} as Record<string, number>, skips: {} as Record<string, number> };
        w.__daintreeReveal = state;
        w.electron.terminal.onStatus((data) => {
          if (data.status === "data-loss" && data.reason === "hidden-view-skip") {
            state.skips[data.id] = (state.skips[data.id] ?? 0) + 1;
          }
        });
      }
      const state = w.__daintreeReveal;
      state.seq[id] = -1;
      terminal.parser.registerOscHandler(osc, (data) => {
        state.seq[id] = Math.max(state.seq[id] ?? -1, Number(data));
        return true;
      });
      return true;
    },
    { id: panelId, osc: markerOsc }
  );
  expect(ok, "subject pane exposes its xterm and terminal status events").toBe(true);
}

export interface RevealCompareResult {
  /** Empty when the subject matches the oracle. */
  diffs: string[];
  /** Expected and actual rows around the first difference, escaped. */
  context: string;
  cols: number;
  rows: number;
}

/**
 * One deterministic fixture driving one subject pane, plus everything the
 * scenarios need to sequence it against the subject's reveals.
 */
export class RevealFixture {
  private seq = 0;

  private constructor(
    readonly page: Page,
    readonly panelId: string,
    readonly dir: string
  ) {}

  /**
   * Start the fixture in the subject pane, which must be showing its shell.
   * Resolves once the subject has parsed the fixture's first output.
   */
  static async launch(page: Page, panelId: string): Promise<RevealFixture> {
    const dir = mkdtempSync(path.join(tmpdir(), `${E2E_TEMP_PREFIX}reveal-`));
    recordTempDir(dir);
    const config: RevealFixtureConfig = {
      dir,
      markerOsc: REVEAL_MARKER_OSC,
      files: { control: CONTROL_FILE, events: EVENTS_FILE, output: OUTPUT_FILE, stdin: STDIN_FILE },
    };
    const program = path.join(dir, "reveal-fixture.cjs");
    writeFileSync(
      program,
      `(${revealFixtureProgram.toString()})(${JSON.stringify(config)}, require("fs"), require("path"), require("child_process"));\n`
    );
    writeFileSync(path.join(dir, CONTROL_FILE), "");

    await instrumentSubject(page, panelId, REVEAL_MARKER_OSC);
    const fixture = new RevealFixture(page, panelId, dir);
    const panel = page.locator(`[data-panel-id="${panelId}"]`);
    await runTerminalCommand(
      page,
      panel,
      `${shellQuote(process.execPath)} ${shellQuote(program)} ${shellQuote(dir)}`
    );
    try {
      await expect.poll(() => fixture.ackOffset(0), { timeout: T_LONG }).not.toBeNull();
    } catch {
      const shown = (await fixture.subjectBufferText()).trimEnd().split("\n").slice(-15).join("\n");
      throw new Error(`reveal fixture did not start; the pane shows:\n${shown}`);
    }
    await fixture.waitForSubjectSeq(0);
    return fixture;
  }

  get lastSeq(): number {
    return this.seq;
  }

  events(): FixtureEvent[] {
    if (!existsSync(path.join(this.dir, EVENTS_FILE))) return [];
    return readFileSync(path.join(this.dir, EVENTS_FILE), "utf8")
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as FixtureEvent);
  }

  output(): Buffer {
    return readFileSync(path.join(this.dir, OUTPUT_FILE));
  }

  stdin(): string {
    try {
      return readFileSync(path.join(this.dir, STDIN_FILE), "latin1");
    } catch {
      return "";
    }
  }

  /** Fixture-log offset at which command `seq` finished, or null before its ack. */
  ackOffset(seq: number): number | null {
    for (const event of this.events()) {
      if (event.t === "ack" && event.seq === seq) return event.offset;
    }
    return null;
  }

  resizes(): Array<Extract<FixtureEvent, { t: "resize" }>> {
    return this.events().filter(
      (event): event is Extract<FixtureEvent, { t: "resize" }> => event.t === "resize"
    );
  }

  private async command(command: FixtureCommandBody): Promise<number> {
    const seq = ++this.seq;
    appendFileSync(path.join(this.dir, CONTROL_FILE), asciiJson({ ...command, seq }) + "\n");
    await expect
      .poll(() => this.ackOffset(seq), { timeout: T_MEDIUM, message: `fixture ack ${seq}` })
      .not.toBeNull();
    return seq;
  }

  /**
   * Write `data`, followed by a sequence marker unless `marker` is false (the
   * marker is an OSC, so it would cancel an escape sequence left open on
   * purpose). Resolves once the fixture has written it, not once anyone read it.
   */
  write(data: string, options: { marker?: boolean } = {}): Promise<number> {
    return this.command({ op: "write", data, marker: options.marker ?? true });
  }

  setEcho(on: boolean): Promise<number> {
    return this.command({ op: "echo", on });
  }

  async quit(): Promise<void> {
    const seq = ++this.seq;
    appendFileSync(path.join(this.dir, CONTROL_FILE), asciiJson({ op: "quit", seq }) + "\n");
  }

  /** Wait until the subject's xterm has parsed the marker of command `seq`. */
  async waitForSubjectSeq(seq: number, timeout = T_LONG): Promise<void> {
    await expect
      .poll(
        () =>
          this.page.evaluate(
            (id) =>
              (window as unknown as { __daintreeReveal?: { seq: Record<string, number> } })
                .__daintreeReveal?.seq[id] ?? -1,
            this.panelId
          ),
        { timeout, message: `subject parsed fixture marker ${seq}` }
      )
      .toBeGreaterThanOrEqual(seq);
  }

  /** `hidden-view-skip` notices this pane's view has received so far. */
  skipNotices(): Promise<number> {
    return this.page.evaluate(
      (id) =>
        (window as unknown as { __daintreeReveal?: { skips: Record<string, number> } })
          .__daintreeReveal?.skips[id] ?? 0,
      this.panelId
    );
  }

  /** The subject xterm's parser state (0 is ground); private, but unmangled in the pinned build. */
  subjectParserState(): Promise<number> {
    return this.page.evaluate((id) => {
      const terminal = (
        window as unknown as {
          __daintreeGetTerminalForE2E?: (panelId: string) => {
            _core?: { _inputHandler?: { _parser?: { currentState?: number } } };
          } | null;
        }
      ).__daintreeGetTerminalForE2E?.(id);
      return terminal?._core?._inputHandler?._parser?.currentState ?? -1;
    }, this.panelId);
  }

  subjectBufferText(): Promise<string> {
    return this.page.evaluate(
      (id) =>
        (
          window as unknown as { __daintreeReadTerminalBuffer?: (panelId: string) => string }
        ).__daintreeReadTerminalBuffer?.(id) ?? "",
      this.panelId
    );
  }

  subjectGeometry(): Promise<{ cols: number; rows: number } | null> {
    return this.page.evaluate(
      (id) =>
        (
          window as unknown as {
            __daintreeGetTerminalDimensions?: (
              panelId: string
            ) => { cols: number; rows: number } | null;
          }
        ).__daintreeGetTerminalDimensions?.(id) ?? null,
      this.panelId
    );
  }

  /**
   * Write `data`, a sentinel on a line of its own, then `tail`, and resolve
   * once the host has read through the sentinel. The fixture's ack only means
   * the bytes reached the PTY; a reveal before the host reads them would
   * snapshot a prefix and leave the rest to arrive live. The sentinel is found
   * with the host's semantic-buffer search, which, unlike a snapshot request,
   * leaves the skip-notice latch under test alone. A `tail` that ends inside an
   * escape sequence needs `marker: false`.
   */
  async writeThroughHost(
    data: string,
    options: { tail?: string; marker?: boolean } = {}
  ): Promise<number> {
    const sentinel = `#h${this.seq + 1}#`;
    const seq = await this.write(`${data}\r${sentinel}\r${options.tail ?? ""}`, {
      marker: options.marker,
    });
    await expect
      .poll(() => this.hostHas(sentinel), {
        timeout: T_LONG,
        message: `host read fixture write ${seq}`,
      })
      .toBe(true);
    return seq;
  }

  private hostHas(text: string): Promise<boolean> {
    return this.page.evaluate(
      async ({ id, query }) => {
        const api = (
          window as unknown as {
            electron?: {
              terminal?: {
                searchSemanticBuffers?: (
                  query: string,
                  isRegex: boolean,
                  terminalIds?: string[]
                ) => Promise<{ matches: Array<{ terminalId: string }> }>;
              };
            };
          }
        ).electron?.terminal;
        const result = await api?.searchSemanticBuffers?.(query, false, [id]);
        return (result?.matches ?? []).some((match) => match.terminalId === id);
      },
      { id: this.panelId, query: text }
    );
  }

  /** Where this pane's hidden-view-skip repaint stands; see the renderer bridge. */
  repaintState(): Promise<{
    pending: boolean;
    running: boolean;
    restoreInProgress: boolean;
  } | null> {
    return this.page.evaluate(
      (id) =>
        (
          window as unknown as {
            __daintreeGetTerminalRepaintStateForE2E?: (panelId: string) => {
              pending: boolean;
              running: boolean;
              restoreInProgress: boolean;
            } | null;
          }
        ).__daintreeGetTerminalRepaintStateForE2E?.(id) ?? null,
      this.panelId
    );
  }

  /**
   * Wait until the reveal's hidden-view-skip repaint has run and nothing is
   * left queued for xterm. The pane is marked as owing a repaint when the skip
   * notice arrives, while it is still cached, so this cannot pass before the
   * repaint has consumed the mark.
   */
  async waitForRepaintIdle(): Promise<void> {
    await expect
      .poll(
        async () => {
          const state = await this.repaintState();
          if (!state) return "no-terminal";
          if (state.pending) return "pending";
          if (state.running) return "running";
          if (state.restoreInProgress) return "restoring";
          return "idle";
        },
        { timeout: T_LONG, message: "hidden-view-skip repaint finished" }
      )
      .toBe("idle");
    await this.flushSubject();
  }

  /** Resolve once xterm has parsed every write already handed to it. */
  async flushSubject(): Promise<void> {
    await this.page.evaluate(async (id) => {
      const terminal = (
        window as unknown as { __daintreeGetTerminalForE2E?: (panelId: string) => Terminal | null }
      ).__daintreeGetTerminalForE2E?.(id);
      if (terminal) await new Promise<void>((resolve) => terminal.write("", resolve));
    }, this.panelId);
  }

  /**
   * Compare the subject with an oracle fed every byte the fixture has written,
   * resized wherever the PTY was. The caller has already waited for the
   * subject to be caught up (a marker, or a finished repaint).
   */
  async compareWithOracle(): Promise<RevealCompareResult> {
    const bytes = this.output();
    const events = this.events();
    const start = events.find(
      (event): event is Extract<FixtureEvent, { t: "start" }> => event.t === "start"
    );
    if (!start) throw new Error("fixture never recorded its start geometry");
    const segments: Array<{ data: string; resize?: { cols: number; rows: number } }> = [];
    let from = 0;
    for (const event of events) {
      if (event.t !== "resize") continue;
      segments.push({ data: bytes.subarray(from, event.offset).toString("utf8") });
      segments.push({ data: "", resize: { cols: event.cols, rows: event.rows } });
      from = event.offset;
    }
    segments.push({ data: bytes.subarray(from).toString("utf8") });
    return this.page.evaluate(compareInPage, {
      panelId: this.panelId,
      start: { cols: start.cols, rows: start.rows },
      segments,
    });
  }

  /** Assert the subject matches the oracle, with a legible report when it does not. */
  async expectMatchesOracle(checkpoint: string): Promise<void> {
    const result = await this.compareWithOracle();
    expect(
      result.diffs,
      `${checkpoint}: subject differs from the continuously fed oracle at ${result.cols}x${result.rows}\n` +
        `${result.diffs.join("\n")}\n${result.context}`
    ).toEqual([]);
  }

  /**
   * Hold the callback of the next restore write (the one that starts with the
   * parser-ground CAN every snapshot replay leads with), so the restore window
   * stays open until {@link releaseHeldRestore}. The bytes are parsed as
   * usual; only the completion is withheld.
   */
  async holdNextRestore(): Promise<void> {
    await this.page.evaluate((id) => {
      const w = window as unknown as {
        __daintreeGetTerminalForE2E?: (panelId: string) => Terminal | null;
        __daintreeRevealHold?: { armed: boolean; held: (() => void) | null };
      };
      const terminal = w.__daintreeGetTerminalForE2E?.(id);
      if (!terminal) throw new Error(`no xterm for ${id}`);
      const hold = { armed: true, held: null as (() => void) | null };
      w.__daintreeRevealHold = hold;
      const original = terminal.write.bind(terminal);
      terminal.write = (data: string | Uint8Array, callback?: () => void): void => {
        if (hold.armed && typeof data === "string" && data.charCodeAt(0) === 0x18) {
          hold.armed = false;
          original(data, () => {
            hold.held = callback ?? (() => undefined);
          });
          return;
        }
        original(data, callback);
      };
    }, this.panelId);
  }

  /** True once a restore write is parsed and its callback is being held. */
  restoreHeld(): Promise<boolean> {
    return this.page.evaluate(
      () =>
        (window as unknown as { __daintreeRevealHold?: { held: unknown } }).__daintreeRevealHold
          ?.held != null
    );
  }

  async releaseHeldRestore(): Promise<void> {
    await this.page.evaluate((id) => {
      const w = window as unknown as {
        __daintreeGetTerminalForE2E?: (panelId: string) => Terminal | null;
        __daintreeRevealHold?: { armed: boolean; held: (() => void) | null };
      };
      const terminal = w.__daintreeGetTerminalForE2E?.(id);
      // The wrapper is an own property; deleting it restores the prototype's.
      if (terminal) Reflect.deleteProperty(terminal, "write");
      const hold = w.__daintreeRevealHold;
      w.__daintreeRevealHold = undefined;
      hold?.held?.();
    }, this.panelId);
  }
}

/**
 * Runs in the subject's renderer: build the oracle, feed it, read both
 * terminals the same way and diff them. Self-contained, because Playwright
 * serializes it.
 */
async function compareInPage(args: {
  panelId: string;
  start: { cols: number; rows: number };
  segments: Array<{ data: string; resize?: { cols: number; rows: number } }>;
}): Promise<RevealCompareResult> {
  type Cell = ReturnType<Terminal["buffer"]["active"]["getNullCell"]>;
  type Buffer = Terminal["buffer"]["active"];
  interface Core {
    buffer?: { scrollTop?: number; scrollBottom?: number };
    coreMouseService?: { activeEncoding?: string };
    _inputHandler?: { _parser?: { currentState?: number } };
  }
  const w = window as unknown as {
    __daintreeGetTerminalForE2E?: (panelId: string) => Terminal | null;
    __daintreeCreateOracleTerminalForE2E?: (panelId: string) => Promise<Terminal | null>;
  };
  const subject = w.__daintreeGetTerminalForE2E?.(args.panelId);
  const oracle = await w.__daintreeCreateOracleTerminalForE2E?.(args.panelId);
  if (!subject || !oracle) {
    return { diffs: ["subject or oracle terminal unavailable"], context: "", cols: 0, rows: 0 };
  }

  const escape = (text: string): string =>
    JSON.stringify(text)
      .slice(1, -1)
      .replace(/\\u001b/g, "\\e");

  const cellKey = (cell: Cell): string =>
    [
      cell.getChars() || " ",
      cell.getWidth(),
      `fg${cell.getFgColorMode()}:${cell.getFgColor()}`,
      `bg${cell.getBgColorMode()}:${cell.getBgColor()}`,
      `b${cell.isBold() ? 1 : 0}i${cell.isItalic() ? 1 : 0}d${cell.isDim() ? 1 : 0}` +
        `u${cell.isUnderline() ? 1 : 0}k${cell.isBlink() ? 1 : 0}v${cell.isInverse() ? 1 : 0}` +
        `h${cell.isInvisible() ? 1 : 0}s${cell.isStrikethrough() ? 1 : 0}o${cell.isOverline() ? 1 : 0}`,
      `ul${cell.getUnderlineStyle()}:${cell.getUnderlineColorMode()}:${cell.getUnderlineColor()}`,
    ].join(" ");

  const readLines = (
    buffer: Buffer,
    cols: number
  ): Array<{ wrapped: boolean; cells: string[]; text: string }> => {
    const lines: Array<{ wrapped: boolean; cells: string[]; text: string }> = [];
    const cell = buffer.getNullCell();
    for (let y = 0; y < buffer.length; y++) {
      const line = buffer.getLine(y);
      if (!line) continue;
      const cells: string[] = [];
      for (let x = 0; x < cols; x++) {
        cells.push(line.getCell(x, cell) ? cellKey(cell) : "<none>");
      }
      lines.push({ wrapped: line.isWrapped, cells, text: line.translateToString(false) });
    }
    return lines;
  };

  const readState = (terminal: Terminal) => {
    const core = (terminal as unknown as { _core?: Core })._core;
    const active = terminal.buffer.active;
    return {
      cols: terminal.cols,
      rows: terminal.rows,
      scalars: {
        activeBuffer: active.type,
        cursorX: active.cursorX,
        cursorY: active.cursorY,
        baseY: active.baseY,
        viewportY: active.viewportY,
        normalLength: terminal.buffer.normal.length,
        normalCursorX: terminal.buffer.normal.cursorX,
        normalCursorY: terminal.buffer.normal.cursorY,
        scrollTop: core?.buffer?.scrollTop,
        scrollBottom: core?.buffer?.scrollBottom,
        mouseEncoding: core?.coreMouseService?.activeEncoding,
        parserState: core?._inputHandler?._parser?.currentState,
        ...terminal.modes,
      } as Record<string, unknown>,
      normal: readLines(terminal.buffer.normal, terminal.cols),
      alternate:
        active.type === "alternate" ? readLines(terminal.buffer.alternate, terminal.cols) : [],
    };
  };

  try {
    oracle.resize(args.start.cols, args.start.rows);
    for (const segment of args.segments) {
      if (segment.resize) oracle.resize(segment.resize.cols, segment.resize.rows);
      if (segment.data) {
        await new Promise<void>((resolve) => oracle.write(segment.data, resolve));
      }
    }
    await new Promise<void>((resolve) => subject.write("", resolve));

    const expected = readState(oracle);
    const actual = readState(subject);
    const diffs: string[] = [];
    const MAX_DIFFS = 12;
    let context = "";

    if (expected.cols !== actual.cols || expected.rows !== actual.rows) {
      diffs.push(
        `geometry: expected ${expected.cols}x${expected.rows}, got ${actual.cols}x${actual.rows}`
      );
    }
    for (const key of Object.keys(expected.scalars)) {
      const a = JSON.stringify(expected.scalars[key]);
      const b = JSON.stringify(actual.scalars[key]);
      if (a !== b) diffs.push(`${key}: expected ${a}, got ${b}`);
    }
    for (const name of ["alternate", "normal"] as const) {
      const exp = expected[name];
      const act = actual[name];
      if (exp.length !== act.length) {
        diffs.push(`${name} buffer length: expected ${exp.length}, got ${act.length}`);
      }
      const lines = Math.min(exp.length, act.length);
      for (let y = 0; y < lines && diffs.length < MAX_DIFFS; y++) {
        if (exp[y].wrapped !== act[y].wrapped) {
          diffs.push(
            `${name} line ${y}: expected isWrapped=${exp[y].wrapped}, got ${act[y].wrapped}`
          );
        }
        const cells = Math.max(exp[y].cells.length, act[y].cells.length);
        for (let x = 0; x < cells; x++) {
          if (exp[y].cells[x] === act[y].cells[x]) continue;
          diffs.push(
            `${name} line ${y} col ${x}: expected [${exp[y].cells[x]}], got [${act[y].cells[x]}]`
          );
          if (!context) {
            const rows: string[] = [`${name} buffer around line ${y}:`];
            for (let r = Math.max(0, y - 2); r <= Math.min(lines - 1, y + 2); r++) {
              rows.push(`  expected ${String(r).padStart(4)} |${escape(exp[r].text)}|`);
              rows.push(`  actual   ${String(r).padStart(4)} |${escape(act[r].text)}|`);
            }
            context = rows.join("\n");
          }
          break;
        }
      }
    }
    return { diffs, context, cols: actual.cols, rows: actual.rows };
  } finally {
    oracle.dispose();
  }
}

/** Project id of the view a page belongs to. */
export async function currentProjectId(page: Page): Promise<string> {
  const id = await page.evaluate(async () => {
    const project = await (
      window as unknown as {
        electron?: { project?: { getCurrent?: () => Promise<{ id?: string } | null> } };
      }
    ).electron?.project?.getCurrent?.();
    return project?.id ?? null;
  });
  expect(id, "page belongs to a project").not.toBeNull();
  return id ?? "";
}

/** Projects the host was last told have every view frozen. */
export function frozenViewProjectIds(app: ElectronApplication): Promise<string[]> {
  return app.evaluate(
    () =>
      ((globalThis as Record<string, unknown>).__daintreeFrozenViewProjectIds as
        string[] | undefined) ?? []
  );
}

/**
 * Switch the window to `projectId` from the page currently on screen, and wait
 * until main reports it active.
 */
export async function switchToProject(
  app: ElectronApplication,
  fromPage: Page,
  projectId: string
): Promise<void> {
  const result = await dispatchAction(fromPage, "project.switch", { projectId });
  expect(result.ok, `project.switch to ${projectId}: ${JSON.stringify(result)}`).toBe(true);
  await expect
    .poll(
      () =>
        app.evaluate(() => {
          const pvm = (
            (globalThis as Record<string, unknown>).__daintreeGetPvm as
              (() => { getActiveProjectId?: () => string | null } | null) | undefined
          )?.();
          return pvm?.getActiveProjectId?.() ?? null;
        }),
      { timeout: T_LONG, message: `window shows project ${projectId}` }
    )
    .toBe(projectId);
}

/** Wait until the host is told every view of `projectId` is frozen, so its output is skipped. */
export async function waitForFrozen(app: ElectronApplication, projectId: string): Promise<void> {
  await expect
    .poll(() => frozenViewProjectIds(app), {
      timeout: T_LONG,
      message: `project ${projectId} frozen in every view`,
    })
    .toContain(projectId);
}
