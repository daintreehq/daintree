// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { Terminal } from "@xterm/xterm";
import { ImageAddon } from "@xterm/addon-image";
import { BASE_TERMINAL_OPTIONS } from "@shared/config/xtermBaseOptions";
import { TERMINAL_IMAGE_ADDON_OPTIONS } from "@shared/config/terminalImageAddon";
import {
  isRendererOnlyReply,
  mayAnswerQuery,
  ParserReplySource,
  type ReplyTag,
} from "../parserReplies";

const GRANTED: ReplyTag = { grant: "granted", clean: true };
const DIRTY: ReplyTag = { grant: "granted", clean: false };
const WITHHELD: ReplyTag = { grant: "withheld", clean: true };
const LEGACY: ReplyTag = { grant: "legacy", clean: false };
const HOST: ReplyTag = { grant: "host", clean: true };

let terminals: Terminal[] = [];

/** A pane's xterm as Daintree builds it, recording what each report was tagged with. */
function pane() {
  const terminal = new Terminal({ ...BASE_TERMINAL_OPTIONS, cols: 80, rows: 24 });
  terminal.loadAddon(new ImageAddon(TERMINAL_IMAGE_ADDON_OPTIONS));
  terminals.push(terminal);
  const source = ParserReplySource.install(terminal);
  if (!source) throw new Error("xterm no longer exposes its write buffer and parser");
  const reports: Array<{ data: string; tag: ReplyTag | null | undefined }> = [];
  terminal.onData((data) => reports.push({ data, tag: source.current() }));
  const write = (data: string | Uint8Array, tag: ReplyTag) =>
    new Promise<void>((resolve) => source.write(terminal, data, tag, resolve));
  const writeRaw = (data: string) => new Promise<void>((resolve) => terminal.write(data, resolve));
  return { terminal, source, reports, write, writeRaw };
}

describe("ParserReplySource (#18367)", () => {
  afterEach(() => {
    for (const terminal of terminals) terminal.dispose();
    terminals = [];
  });

  it("names the write each report came from, through queued writes of mixed grants", async () => {
    const { reports, write } = pane();
    // Queued back to back, so xterm parses them in one drain.
    const parsed = [
      write("\x1b[5n", WITHHELD),
      write(new TextEncoder().encode("\x1b[6n"), GRANTED),
      write("\x1b[c", LEGACY),
    ];
    await Promise.all(parsed);

    expect(reports.map((report) => report.tag)).toEqual([WITHHELD, GRANTED, LEGACY]);
    expect(reports.map((report) => mayAnswerQuery(report.tag ?? null, report.data))).toEqual([
      false,
      true,
      true,
    ]);
  });

  it("drops the focus report a repainted snapshot's mode makes", async () => {
    const { reports, writeRaw } = pane();
    // A restore writes the snapshot straight to xterm; enabling focus
    // reporting makes xterm report focus at once.
    await writeRaw("\x1b[?1004h");

    expect(reports).toEqual([{ data: "\x1b[O", tag: null }]);
    expect(mayAnswerQuery(null, "\x1b[O")).toBe(false);
  });

  it("tells input from reports", async () => {
    const { terminal, reports, write } = pane();
    await write("ready", GRANTED);
    terminal.input("a");
    // A focus change after the mode is on is the user's, not a reply.
    await write("\x1b[?1004h", GRANTED);
    terminal.input("\x1b[I", false);

    expect(reports.map((report) => report.tag)).toEqual([undefined, GRANTED, undefined]);
  });

  it("holds back a dirty parser's reports, except those only a renderer makes", async () => {
    const { reports, write } = pane();
    await write("\x1b[6n", DIRTY);

    expect(reports).toEqual([{ data: "\x1b[1;1R", tag: DIRTY }]);
    expect(mayAnswerQuery(DIRTY, "\x1b[1;1R")).toBe(false);
    expect(mayAnswerQuery(DIRTY, "\x1b[4;480;640t")).toBe(true);
  });

  it("recognises only the reports the host mirror can't make", () => {
    expect(isRendererOnlyReply("\x1b[4;480;640t")).toBe(true);
    expect(isRendererOnlyReply("\x1b[6;16;8t")).toBe(true);
    expect(isRendererOnlyReply("\x1b]4;1;rgb:cd/00/00\x1b\\")).toBe(true);
    expect(isRendererOnlyReply("\x1b]12;rgb:ff/ff/ff\x1b\\")).toBe(true);
    expect(isRendererOnlyReply("\x1b[?997;1n")).toBe(true);
    expect(isRendererOnlyReply("\x1b]1337;ReportCellSize=16;8\x07")).toBe(true);
    expect(isRendererOnlyReply("\x1b[12;1R")).toBe(false);
    expect(isRendererOnlyReply("\x1b[0n")).toBe(false);
    expect(isRendererOnlyReply("\x1b[8;24;80t")).toBe(false);
    // The host strips the OSC 10/11 queries it answers, so a pane only sees the rest.
    expect(isRendererOnlyReply("\x1b]10;rgb:ff/ff/ff\x1b\\")).toBe(true);
    expect(isRendererOnlyReply("\x1b]11;rgb:00/00/00\x07")).toBe(true);
    expect(isRendererOnlyReply("\x1b]110;\x07")).toBe(false);
    // Only a report that starts with one.
    expect(isRendererOnlyReply("\x1b[3;1R\x1b[4;480;640t")).toBe(false);
  });

  it("answers granted output only from a clean parser, and withheld output never", () => {
    const cpr = "\x1b[3;1R";
    expect(mayAnswerQuery(GRANTED, cpr)).toBe(true);
    expect(mayAnswerQuery(DIRTY, cpr)).toBe(false);
    expect(mayAnswerQuery(WITHHELD, cpr)).toBe(false);
    expect(mayAnswerQuery(WITHHELD, "\x1b[4;480;640t")).toBe(false);
    expect(mayAnswerQuery(LEGACY, cpr)).toBe(true);
    expect(mayAnswerQuery({ grant: "legacy", clean: true }, cpr)).toBe(true);
    expect(mayAnswerQuery({ grant: "withheld", clean: false }, cpr)).toBe(false);
  });

  it("leaves output the host answers only the reports the host can't make", () => {
    expect(mayAnswerQuery(HOST, "\x1b[3;1R")).toBe(false);
    expect(mayAnswerQuery(HOST, "\x1b[4;480;640t")).toBe(true);
    expect(mayAnswerQuery(HOST, "\x1b]1337;ReportCellSize=16;8\x07")).toBe(true);
  });

  it("leaves a pane without the internals it needs answering everything", () => {
    expect(ParserReplySource.install({} as Terminal)).toBeNull();
  });
});
