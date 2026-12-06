// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Terminal } from "@xterm/xterm";
import { ImageAddon } from "@xterm/addon-image";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { BASE_TERMINAL_OPTIONS } from "../../../../shared/config/xtermBaseOptions.js";
import { applyXtermReflowFastpath } from "../../../../shared/utils/xtermReflowFastpath.js";
import { TERMINAL_IMAGE_ADDON_OPTIONS } from "../../../../shared/config/terminalImageAddon.js";
import { FAKE_AGENT_QUERY } from "../../../../e2e/helpers/fakeAgentQuery.js";
import { AnalysisWorkerRuntime } from "../analysis/AnalysisWorkerRuntime.js";
import { InThreadAnalysisBackend } from "../analysis/InThreadAnalysisBackend.js";
import { handleOscColorQueries } from "../OscResponder.js";
import { singleReplySegment } from "../analysis/replyTags.js";
import type { TerminalInfo } from "../types.js";
import agentStartupProbes from "./fixtures/agentStartupProbes.json" with { type: "json" };

// The renderer pane the host mirror speaks for (#18364): an opened agent pane,
// so the image addon is loaded and the cursor blink is off.
type Step = string | { resize: [cols: number, rows: number] };

interface Side {
  /** The renderer's replies, or the host's reply candidates. */
  readonly replies: string[];
  /** The tag each host candidate carried: the chunk its query ended in (#18367). */
  readonly tags: Array<number | undefined>;
  feed(data: string, tag?: number): void;
  resize(cols: number, rows: number): void;
  /** Settles once everything fed so far is parsed. */
  drain(): Promise<void>;
  dispose(): void;
}

interface HostOptions {
  /** A live agent's terminal; a plain one otherwise. */
  agent?: boolean;
  /** Restores the session saved under this id. */
  restoreId?: string;
}

type CreateSide = (cols: number, rows: number, options?: HostOptions) => Side;

function createRenderer(cols: number, rows: number): Side {
  const terminal = new Terminal({
    ...BASE_TERMINAL_OPTIONS,
    cols,
    rows,
    scrollback: 1000,
    cursorBlink: false,
  });
  applyXtermReflowFastpath(terminal);
  terminal.loadAddon(new Unicode11Addon());
  terminal.unicode.activeVersion = "11";
  terminal.loadAddon(new ImageAddon(TERMINAL_IMAGE_ADDON_OPTIONS));
  const replies: string[] = [];
  terminal.onData((data) => replies.push(data));
  return {
    replies,
    tags: [],
    // An agent's view gets its output with OSC 10/11 queries already answered
    // and stripped by the pty-host (PtyDataPipeline).
    feed: (data) => terminal.write(handleOscColorQueries(data, () => {})),
    resize: (c, r) => terminal.resize(c, r),
    drain: () => new Promise((resolve) => terminal.write("", resolve)),
    dispose: () => terminal.dispose(),
  };
}

// A slot rebuilt before, so a candidate stamped with any other generation or
// registration shows.
const WORKER_EPOCH = 3;
const WORKER_SPAWNED_AT = 1234;

function createWorkerHost(cols: number, rows: number, options: HostOptions = {}): Side {
  const { agent = true, restoreId } = options;
  const terminalId = restoreId ?? "t";
  const replies: string[] = [];
  const tags: Array<number | undefined> = [];
  const answered = new Map<number, () => void>();
  let nextRequest = 0;
  const runtime = new AnalysisWorkerRuntime((msg) => {
    if (msg.type === "reply-candidate") {
      const stamped = msg.epoch === WORKER_EPOCH && msg.spawnedAt === WORKER_SPAWNED_AT;
      replies.push(stamped ? msg.data : `epoch ${msg.epoch} at ${msg.spawnedAt}: ${msg.data}`);
      tags.push(msg.replyTag);
    }
    if (msg.type === "response") answered.get(msg.requestId)?.();
  });
  runtime.handleMessage({
    type: "create",
    terminalId,
    cols,
    rows,
    scrollback: 1000,
    restore: restoreId !== undefined,
    spawnedAt: WORKER_SPAWNED_AT,
    epoch: WORKER_EPOCH,
  });
  return {
    replies,
    tags,
    feed: (data, tag) =>
      runtime.handleMessage({
        type: "data",
        terminalId,
        data,
        flags: agent ? { agentLive: true, agentState: "working" } : { agentLive: false },
        epoch: WORKER_EPOCH,
        ...(tag === undefined ? {} : { replyTags: singleReplySegment(data.length, tag) }),
      }),
    resize: (c, r) => runtime.handleMessage({ type: "resize", terminalId, cols: c, rows: r }),
    drain: () =>
      new Promise((resolve) => {
        const requestId = ++nextRequest;
        answered.set(requestId, resolve);
        runtime.handleMessage({
          type: "request",
          requestId,
          terminalId,
          op: "serialize-screen",
          generation: 0,
        });
      }),
    dispose: () => runtime.handleMessage({ type: "free", terminalId }),
  };
}

let inThreadIds = 0;

function createInThreadHost(cols: number, rows: number, options: HostOptions = {}): Side {
  const { agent = true, restoreId } = options;
  const replies: string[] = [];
  const tags: Array<number | undefined> = [];
  const terminalInfo = { contentEpoch: 0, wasKilled: false } as unknown as TerminalInfo;
  const backend = new InThreadAnalysisBackend({
    terminalId: restoreId ?? `in-thread-${++inThreadIds}`,
    terminalInfo,
    cols,
    rows,
    scrollback: 1000,
    restore: restoreId !== undefined,
    processTreeCache: null,
    isAgentLive: () => agent,
    onActivityState: () => {},
    onWaitingTimeout: () => {},
    onBootComplete: () => {},
    onReplyCandidate: (data, tag) => {
      replies.push(data);
      tags.push(tag);
    },
    onViewport: () => {},
    onOutputPromotion: () => {},
  });
  return {
    replies,
    tags,
    feed: (data, tag) =>
      backend.feedChunk(
        data,
        agent ? { agentLive: true, agentState: "working" } : { agentLive: false },
        tag
      ),
    resize: (c, r) => backend.resize(c, r),
    drain: async () => {
      await backend.serializeScreen();
    },
    dispose: () => backend.release(),
  };
}

const HOSTS: ReadonlyArray<readonly [name: string, create: CreateSide]> = [
  ["worker", createWorkerHost],
  ["in-thread", createInThreadHost],
];

async function run(side: Side, steps: readonly Step[]): Promise<string[]> {
  // Each chunk is tagged with where it ends in the stream, as the pty-host does.
  let streamEnd = 0;
  for (const step of steps) {
    if (typeof step === "string") {
      streamEnd += Buffer.byteLength(step);
      side.feed(step, streamEnd);
    } else {
      // Both sides resize between parses, as a PTY resize lands between chunks.
      await side.drain();
      side.resize(...step.resize);
    }
  }
  await side.drain();
  return side.replies;
}

const sides: Side[] = [];

function openSide(create: CreateSide, cols: number, rows: number, options?: HostOptions): Side {
  const side = create(cols, rows, options);
  sides.push(side);
  return side;
}

async function repliesOf(
  create: CreateSide,
  steps: readonly Step[],
  cols = 80,
  rows = 24
): Promise<string[]> {
  return run(openSide(create, cols, rows), steps);
}

/** Both hosts give the renderer's replies, less any it leaves to the renderer. */
async function expectParity(
  steps: readonly Step[],
  { cols = 80, rows = 24, rendererOnly = [] as readonly string[] } = {}
): Promise<{ renderer: string[] }> {
  const renderer = await repliesOf(createRenderer, steps, cols, rows);
  const expected = [...renderer];
  for (const reply of rendererOnly) {
    expect(expected).toContain(reply);
    expected.splice(expected.indexOf(reply), 1);
  }
  for (const [name, create] of HOSTS) {
    const host = openSide(create, cols, rows);
    await run(host, steps);
    expect({ host: name, replies: host.replies }).toEqual({ host: name, replies: expected });
  }
  return { renderer };
}

afterEach(() => {
  for (const side of sides.splice(0)) side.dispose();
});

const ESC = "\x1b";
const ST = `${ESC}\\`;

// Queries the renderer answers from the stream, the grid and Daintree's
// configuration. Each produces at least one reply in the renderer.
const ANSWERED_QUERIES: Record<string, string> = {
  "DSR status": `${ESC}[5n`,
  CPR: `${ESC}[6n`,
  "DEC CPR": `${ESC}[?6n`,
  DA1: `${ESC}[c`,
  "DA1 with zero": `${ESC}[0c`,
  DA2: `${ESC}[>c`,
  "DA2 with zero": `${ESC}[>0c`,
  XTVERSION: `${ESC}[>q`,
  "XTVERSION with zero": `${ESC}[>0q`,
  "DECRQM ANSI insert": `${ESC}[4$p`,
  "DECRQM ANSI keyboard action": `${ESC}[2$p`,
  "DECRQM ANSI send/receive": `${ESC}[12$p`,
  "DECRQM ANSI newline": `${ESC}[20$p`,
  "DECRQM ANSI unknown": `${ESC}[99$p`,
  "DECRQM cursor blink": `${ESC}[?12$p`,
  "DECRQM synchronized output": `${ESC}[?2026$p`,
  "DECRQM color scheme updates": `${ESC}[?2031$p`,
  "DECRQM SGR pixels": `${ESC}[?1016$p`,
  "DECRQM alternate scroll": `${ESC}[?1007$p`,
  "DECRQM win32 input": `${ESC}[?9001$p`,
  "DECRQSS SGR": `${ESC}P$qm${ST}`,
  "DECRQSS margins": `${ESC}P$qr${ST}`,
  "DECRQSS cursor style": `${ESC}P$q q${ST}`,
  "DECRQSS protection": `${ESC}P$q"q${ST}`,
  "DECRQSS conformance": `${ESC}P$q"p${ST}`,
  "DECRQSS unknown": `${ESC}P$qz${ST}`,
  "window size in cells": `${ESC}[18t`,
  "focus reporting on": `${ESC}[?1004h`,
  "XTSMGRAPHICS colors read": `${ESC}[?1;1;0S`,
  "XTSMGRAPHICS colors set": `${ESC}[?1;3;256S`,
  "XTSMGRAPHICS colors set too many": `${ESC}[?1;3;99999S`,
  "XTSMGRAPHICS colors default": `${ESC}[?1;2;0S`,
  "XTSMGRAPHICS colors max": `${ESC}[?1;4;0S`,
  "XTSMGRAPHICS colors bad action": `${ESC}[?1;9;0S`,
  "XTSMGRAPHICS geometry max": `${ESC}[?2;4;0S`,
  "XTSMGRAPHICS geometry bad action": `${ESC}[?2;3;0S`,
  "XTSMGRAPHICS ReGIS": `${ESC}[?3;1;0S`,
  "XTSMGRAPHICS unknown item": `${ESC}[?7;1;0S`,
  "kitty graphics query": `${ESC}_Gi=31,a=q${ST}`,
  "kitty graphics query without id": `${ESC}_Ga=q${ST}`,
  "kitty graphics query with pixels": `${ESC}_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA${ST}`,
  "kitty graphics query, padded pixels": `${ESC}_Gi=5,s=1,v=1,a=q,f=32;AAAAAA==${ST}`,
  "kitty graphics query, short pixels": `${ESC}_Gi=5,s=2,v=2,a=q,f=24;AAAA${ST}`,
  "kitty graphics query, no size": `${ESC}_Gi=5,a=q,f=24;AAAA${ST}`,
  "kitty graphics query, png": `${ESC}_Gi=5,a=q,f=100;iVBORw0K${ST}`,
  "kitty graphics query, bad base64": `${ESC}_Gi=5,s=1,v=1,a=q,f=24;A!AA${ST}`,
  "kitty graphics query, truncated base64": `${ESC}_Gi=5,s=1,v=1,a=q,f=24;AAAAA${ST}`,
  "kitty graphics query, empty payload": `${ESC}_Gi=5,a=q;${ST}`,
  "kitty graphics query, file medium": `${ESC}_Gi=5,a=q,t=f;L3RtcC94${ST}`,
  "kitty graphics query, errors only": `${ESC}_Gi=5,s=1,v=1,a=q,q=1,f=24;A!AA${ST}`,
  "kitty graphics i and I": `${ESC}_Gi=5,I=6,a=q${ST}`,
  "kitty graphics unsupported action": `${ESC}_Gi=5,a=f${ST}`,
  "kitty graphics unsupported action with payload": `${ESC}_Gi=5,a=a;AAAA${ST}`,
  "kitty graphics transmit": `${ESC}_Gi=7,a=t,f=24,s=1,v=1;AAAA${ST}`,
  "kitty graphics transmit by default": `${ESC}_Gi=7,f=24,s=1,v=1;AAAA${ST}`,
  "kitty graphics transmit, bad base64": `${ESC}_Gi=7,a=t;A!AA${ST}`,
  "kitty graphics transmit, file medium": `${ESC}_Gi=7,a=t,t=f;L3RtcC94${ST}`,
  "kitty graphics transmit without payload": `${ESC}_Gi=7,a=t${ST}`,
  "kitty graphics display without payload": `${ESC}_Gi=7,a=T${ST}`,
  "kitty graphics display, bad base64": `${ESC}_Gi=7,a=T;A!AA${ST}`,
  "kitty graphics display, file medium": `${ESC}_Gi=7,a=T,t=f;L3RtcC94${ST}`,
  "kitty graphics query, data beyond ASCII": `${ESC}_Gi=5,a=q,f=100;\u0141AAA${ST}`,
  "focus reporting with a subparameter": `${ESC}[?1004:1004h`,
};

// Queries neither side answers in Daintree's configuration.
const SILENT_QUERIES: Record<string, string> = {
  "kitty keyboard flags": `${ESC}[?u`,
  "DA1 with a parameter": `${ESC}[1c`,
  "DA2 with a parameter": `${ESC}[>1c`,
  "XTVERSION with a parameter": `${ESC}[>1q`,
  modifyOtherKeys: `${ESC}[>4;?m`,
  "Claude Code's OSC 7501": `${ESC}]7501;?\x07`,
  "XTSMGRAPHICS without an action": `${ESC}[?1S`,
  "window title": `${ESC}[21t`,
  "icon title": `${ESC}[20t`,
  "window state": `${ESC}[11t`,
  "screen size in cells": `${ESC}[19t`,
  "printer status": `${ESC}[?15n`,
  "kitty graphics delete": `${ESC}_Ga=d${ST}`,
  "kitty graphics transmit without id": `${ESC}_Ga=t,f=24,s=1,v=1;AAAA${ST}`,
  "kitty graphics quiet query": `${ESC}_Gi=5,a=q,q=1${ST}`,
  "kitty graphics query, no errors": `${ESC}_Gi=5,s=1,v=1,a=q,q=2,f=24;A!AA${ST}`,
  "kitty graphics display without id, bad base64": `${ESC}_Ga=T;A!AA${ST}`,
  "a subparameter of 1004": `${ESC}[?1:1004h`,
};

// The renderer answers these from its display (pixel metrics, theme colours)
// or its image store; the host mirror stays silent rather than guess. An
// unopened renderer answers the first group from fallbacks, and the second
// only once it is opened, which this reference never is.
const RENDERER_ONLY_QUERIES: Record<string, string> = {
  "SIXEL canvas geometry": `${ESC}[?2;1;0S`,
  "cell size via iTerm2": `${ESC}]1337;ReportCellSize\x07`,
  "kitty graphics placement": `${ESC}_Gi=5,a=p${ST}`,
  "kitty graphics transmit and display": `${ESC}_Gi=5,a=T,s=1,v=1,f=24;AAAA${ST}`,
};
const OPENED_RENDERER_ONLY_QUERIES: Record<string, string> = {
  "window size in pixels": `${ESC}[14t`,
  "cell size in pixels": `${ESC}[16t`,
  "color scheme": `${ESC}[?996n`,
  "palette colour": `${ESC}]4;1;?\x07`,
  "cursor colour": `${ESC}]12;?\x07`,
};

const DSR = `${ESC}[5n`;
const DSR_REPLY = `${ESC}[0n`;

describe("host mirror reply parity with the renderer (#18364)", () => {
  it.each(Object.entries(ANSWERED_QUERIES))(
    "answers %s like the renderer",
    async (_name, query) => {
      const { renderer } = await expectParity([query]);
      expect(renderer.length).toBeGreaterThan(0);
    }
  );

  it.each(Object.entries(ANSWERED_QUERIES))(
    "answers %s split at every byte like the renderer",
    async (_name, query) => {
      const { renderer: whole } = await expectParity([query]);
      for (let at = 1; at < query.length; at++) {
        const { renderer } = await expectParity([query.slice(0, at), query.slice(at)]);
        expect(renderer).toEqual(whole);
      }
    }
  );

  it.each(Object.entries(SILENT_QUERIES))(
    "stays silent on %s, as the renderer does",
    async (_name, query) => {
      const { renderer } = await expectParity([query, DSR]);
      expect(renderer).toEqual([DSR_REPLY]);
    }
  );

  it("counts kitty control data in code points, as the addon does", async () => {
    const { renderer } = await expectParity([`${ESC}_Gi=5,a=q,x=${"\u{1F600}".repeat(300)}${ST}`]);
    expect(renderer).toEqual([`${ESC}_Gi=5;OK${ST}`]);
  });

  it("answers a query in the mirror's very first chunk", async () => {
    // The old responder was installed lazily, by a chunk holding a whole CPR or
    // DSR, so a first-chunk DA1 had no reply.
    const { renderer } = await expectParity([`${ESC}[c${ESC}[>q`]);
    expect(renderer).toHaveLength(2);
  });

  it.each(Object.entries(RENDERER_ONLY_QUERIES))(
    "leaves %s to the renderer",
    async (_name, query) => {
      const renderer = await repliesOf(createRenderer, [query, DSR]);
      expect(renderer.length).toBeGreaterThan(1);
      await expectParity([query, DSR], { rendererOnly: renderer.slice(0, -1) });
    }
  );

  it.each(Object.entries(OPENED_RENDERER_ONLY_QUERIES))(
    "leaves %s to an opened renderer",
    async (_name, query) => {
      const { renderer } = await expectParity([query, DSR]);
      expect(renderer).toEqual([DSR_REPLY]);
    }
  );

  it("answers the fake agent's queries like the renderer, OSC 11 aside", async () => {
    const { renderer } = await expectParity([FAKE_AGENT_QUERY]);
    expect(renderer).toEqual([`${ESC}[1;1R`, `${ESC}[?62;4;9;22c`]);
  });

  it.each(agentStartupProbes.agents.map((a) => [a.name, a] as const))(
    "answers %s's recorded startup probes like the renderer, whole and byte by byte",
    async (_name, recording) => {
      const geometry = { cols: recording.cols, rows: recording.rows };
      const { renderer: whole } = await expectParity(recording.chunks, geometry);
      // Every DA, XTVERSION and kitty probe in the recording is answered, not
      // just one of them.
      const probes = recording.chunks.join("").match(new RegExp(`${ESC}\\[>?0?[cq]|${ESC}_G`, "g"));
      expect(probes?.length).toBeGreaterThan(0);
      expect(whole.length).toBeGreaterThanOrEqual(probes?.length ?? Infinity);
      const { renderer: byByte } = await expectParity([...recording.chunks.join("")], geometry);
      expect(byByte).toEqual(whole);
    }
  );

  it("reports modes, margins and the cursor after the stream has set them", async () => {
    const { renderer } = await expectParity([
      `${ESC}[?1;1004h`,
      `${ESC}[?1h${ESC}[?6h${ESC}[?7l${ESC}[?25l${ESC}[?45h${ESC}[?66h${ESC}[?1000h${ESC}[?1006h`,
      `${ESC}[?2004h${ESC}[?2026h${ESC}[4h${ESC}[?1049h${ESC}[3;20r${ESC}[5;7H`,
      [1, 3, 6, 7, 8, 9, 12, 25, 45, 66, 67, 1000, 1002, 1003, 1004, 1005, 1006, 1015, 1016]
        .concat([1047, 1048, 1049, 47, 2004, 2026, 2031, 9001, 4242])
        .map((mode) => `${ESC}[?${mode}$p`)
        .join(""),
      `${ESC}[4$p${ESC}P$qr${ST}${ESC}[6n${ESC}[?6n`,
      `${ESC}[?1049l${ESC}[r${ESC}[?6l${ESC}[6n${ESC}[?1049$p`,
    ]);
    expect(renderer).toContain(`${ESC}[?1004;1$y`);
  });

  it("reports the cursor after wide characters and a reflow", async () => {
    await expectParity(
      [
        "中文\u{1F600}\u{1F468}‍\u{1F469}‍\u{1F467}abc" + `${ESC}[6n`,
        "\r\n" + "x".repeat(70) + "中".repeat(8) + `${ESC}[6n${ESC}[18t`,
        { resize: [41, 10] },
        `${ESC}[6n${ESC}[18t`,
        { resize: [100, 30] },
        `${ESC}[6n${ESC}[18t`,
      ],
      { cols: 60, rows: 12 }
    );
  });

  it("reports the cursor where a reflow moved it", async () => {
    const { renderer } = await expectParity(
      ["x".repeat(86) + "\r\ny" + `${ESC}[6n`, { resize: [41, 12] }, `${ESC}[6n`],
      { cols: 60, rows: 12 }
    );
    expect(renderer[0]).not.toEqual(renderer[1]);
  });

  it("resets the graphics palette limit on RIS, DECSTR and a request for the default", async () => {
    await expectParity([
      `${ESC}[?1;3;16S${ESC}[?1;1;0S`,
      `${ESC}c${ESC}[?1;1;0S`,
      `${ESC}[?1;3;32S${ESC}[!p${ESC}[?1;1;0S`,
      `${ESC}[?1;3;64S${ESC}[?1;2;0S${ESC}[?1;1;0S`,
    ]);
  });

  // From an upload's first chunk until a reset, the renderer may count any
  // kitty command with data as part of an upload, so the host leaves those
  // replies to it and answers everything else alike.
  const startUpload = (id: number, action = "q"): string =>
    `${ESC}_Gi=${id},a=${action},m=1,f=24,s=1,v=1;AA${ST}`;
  const wholeQuery = (id: number): string => `${ESC}_Gi=${id},a=q,f=24,s=1,v=1;AAAA${ST}`;
  const ok = (id: number): string => `${ESC}_Gi=${id};OK${ST}`;
  const CHUNKED_UPLOADS: Array<[name: string, steps: string[], rendererOnly: string[]]> = [
    [
      "a chunked query, then a whole one",
      [startUpload(5), `${ESC}_Gm=0;AA${ST}`, `${ESC}_Gi=6,a=q${ST}`],
      [ok(5)],
    ],
    [
      "a whole query inside a chunked upload",
      [
        startUpload(5, "t"),
        wholeQuery(6),
        `${ESC}_Gi=6,a=t;AAAA${ST}`,
        `${ESC}_Gm=0;AA${ST}`,
        `${ESC}_Gi=7,a=q${ST}`,
      ],
      [ok(6), ok(6), ok(5)],
    ],
    [
      "two uploads at once",
      [
        startUpload(5, "t"),
        startUpload(6, "t"),
        `${ESC}_Gi=5,m=0;AA${ST}`,
        `${ESC}_Gi=6,m=0;AA${ST}`,
        `${ESC}_Gi=7,a=q${ST}`,
      ],
      [ok(5), ok(6)],
    ],
    [
      "a last chunk without an id, then the same id again",
      [startUpload(5, "t"), `${ESC}_Gm=0;AA${ST}`, wholeQuery(5), `${ESC}_Gi=7,a=q${ST}`],
      [ok(5), ok(5)],
    ],
    [
      "an empty first chunk",
      [`${ESC}_Gi=5,a=q,m=1;${ST}`, wholeQuery(5), `${ESC}_Gi=7,a=q${ST}`],
      [ok(5)],
    ],
    ["an upload cut short by RIS", [startUpload(5), `${ESC}c`, wholeQuery(5)], []],
    ["an upload cut short by DECSTR", [startUpload(5), `${ESC}[!p`, wholeQuery(5)], []],
    [
      "an upload cut short by a palette reset",
      [startUpload(5), `${ESC}[?1;2;0S`, wholeQuery(5)],
      [],
    ],
    [
      "an upload deleted part way, then one without an id",
      [
        startUpload(2, "t"),
        `${ESC}_Ga=d,i=2,d=i${ST}`,
        `${ESC}_Ga=t,m=1,q=1;AAAA${ST}`,
        `${ESC}_Ga=q,i=0,f=100;AAAA${ST}`,
        `${ESC}_Gi=7,a=q${ST}`,
      ],
      [],
    ],
    [
      "an upload cut short by deleting everything",
      [startUpload(5), `${ESC}_Ga=d${ST}`, wholeQuery(5)],
      [],
    ],
    [
      // With data a delete may count against the upload it names and drop
      // that one instead of running.
      "an upload followed by a delete-all with data",
      [startUpload(5), `${ESC}_Ga=d,d=a;AAAA${ST}`, wholeQuery(6), `${ESC}_Gi=7,a=q${ST}`],
      [ok(6)],
    ],
    [
      // The renderer's decoder may reject such an upload at a point the host
      // cannot see, so the host leaves commands with data alone until a reset.
      "an upload the decoder rejects",
      [
        `${ESC}_Gi=5,a=t,m=1,f=24,s=1,v=1;A!AA${ST}`,
        `${ESC}_Gm=0;AA${ST}`,
        wholeQuery(6),
        `${ESC}_Gi=7,a=q${ST}`,
        `${ESC}c`,
        wholeQuery(8),
      ],
      [`${ESC}_Gi=5;EINVAL:invalid base64 data${ST}`, ok(6)],
    ],
    [
      "an upload without an id",
      [
        `${ESC}_Ga=t,m=1;AAAA${ST}`,
        `${ESC}_Gm=0;AAAA${ST}`,
        `${ESC}_Gi=7,a=t;AAAA${ST}`,
        `${ESC}_Gi=8,a=q${ST}`,
      ],
      [ok(7)],
    ],
  ];

  it.each(CHUNKED_UPLOADS)(
    "leaves kitty commands with data after an upload begins to the renderer: %s",
    async (_name, steps, rendererOnly) => {
      const { renderer } = await expectParity(steps, { rendererOnly });
      expect(renderer.length).toBeGreaterThan(rendererOnly.length);
    }
  );

  it("follows an upload whose one chunk runs past xterm's 10 MB string limit", async () => {
    // The image addon reads such a chunk in parts and keeps the upload, so the
    // next command for that id is its last chunk and answers quietly.
    const { renderer } = await expectParity([
      `${ESC}_Gi=5,a=t,m=1,q=1;${"A".repeat(10_000_004)}${ST}`,
      `${ESC}_Gi=5,a=T,t=f;AAAA${ST}`,
      `${ESC}_Gi=7,a=q${ST}`,
    ]);
    expect(renderer).toEqual([ok(7)]);
  }, 60_000);
});

describe("reply tags (#18367)", () => {
  it("tags each reply with the chunk its query ended in, a split query with its last", async () => {
    for (const [name, create] of HOSTS) {
      const host = openSide(create, 80, 24, { agent: false });
      await run(host, [`${DSR}ab`, `${ESC}[`, `6n${ESC}[c`, "plain text"]);
      expect({ host: name, tags: host.tags }).toEqual({
        host: name,
        tags: [6, 13, 13],
      });
    }
  });

  it("parses a held payload's chunks as separate writes, each with its own tag", async () => {
    const tags: Array<number | undefined> = [];
    let drained: (() => void) | undefined;
    const runtime = new AnalysisWorkerRuntime((msg) => {
      if (msg.type === "reply-candidate") tags.push(msg.replyTag);
      if (msg.type === "response") drained?.();
    });
    runtime.handleMessage({
      type: "create",
      terminalId: "held",
      cols: 80,
      rows: 24,
      scrollback: 1000,
      restore: false,
      spawnedAt: WORKER_SPAWNED_AT,
      epoch: WORKER_EPOCH,
    });
    const first = `x${DSR}${ESC}[`;
    const second = `6ny${ESC}[c`;
    runtime.handleMessage({
      type: "data",
      terminalId: "held",
      data: first + second,
      flags: { agentLive: false },
      epoch: WORKER_EPOCH,
      replyTags: [first.length, 100, first.length + second.length, 200],
    });
    await new Promise<void>((resolve) => {
      drained = resolve;
      runtime.handleMessage({
        type: "request",
        requestId: 1,
        terminalId: "held",
        op: "serialize-screen",
        generation: 0,
      });
    });
    runtime.handleMessage({ type: "free", terminalId: "held" });

    expect(tags).toEqual([100, 200, 200]);
  });

  it("tags a Kitty header's conflict with the chunk that ends the header, where the renderer answers it", async () => {
    const header = `${ESC}_Gi=1,I=2;`;
    const renderer = openSide(createRenderer, 80, 24);
    // The renderer answers before the payload arrives.
    await run(renderer, [header]);
    expect(renderer.replies).toHaveLength(1);
    for (const [name, create] of HOSTS) {
      const host = openSide(create, 80, 24, { agent: false });
      await run(host, [header, `AAAA${ST}`]);
      expect({ host: name, replies: host.replies, tags: host.tags }).toEqual({
        host: name,
        replies: renderer.replies,
        tags: [header.length],
      });
    }
  });

  it("gives a plain terminal's mirror the same replies an agent's has", async () => {
    const steps = [`${DSR}${ESC}[6n${ESC}[18t`, `${ESC}[?1;1;0S`];
    const agent = await repliesOf(createWorkerHost, steps);
    for (const [name, create] of HOSTS) {
      const host = openSide(create, 80, 24, { agent: false });
      await run(host, steps);
      expect({ host: name, replies: host.replies }).toEqual({ host: name, replies: agent });
    }
  });
});

describe("host mirror replies across a restore (#18364)", () => {
  let userDataDir: string;
  const previousUserData = process.env.DAINTREE_USER_DATA;

  beforeEach(async () => {
    userDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "daintree-reply-parity-"));
    process.env.DAINTREE_USER_DATA = userDataDir;
    await fsp.mkdir(path.join(userDataDir, "terminal-sessions"), { recursive: true });
  });

  afterEach(async () => {
    process.env.DAINTREE_USER_DATA = previousUserData;
    await fsp.rm(userDataDir, { recursive: true, force: true });
  });

  // Queries a program asked before the session was saved, and a mode it set.
  const REPLAYED_SCREEN = `${ESC}[6n${ESC}[c${ESC}[?1004h${ESC}[18t${ESC}_Gi=5,a=q${ST}restored`;

  it.each(HOSTS)(
    "never reports the grid a restore parks the mirror on (%s)",
    async (_name, create) => {
      await fsp.writeFile(
        path.join(userDataDir, "terminal-sessions", "parked.restore"),
        `DAINTREE_SESSION_v2\n40x12\nrestored`,
        "utf8"
      );
      const host = openSide(create, 80, 24, { restoreId: "parked" });

      // Live output that may reach the mirror before the replay hands the grid
      // back: the parked grid is 40x12, the live one 80x24.
      const replies = await run(host, [`${ESC}[c${ESC}[18t${ESC}[c${ESC}[18t`]);
      expect(replies.filter((reply) => reply.endsWith("c"))).toHaveLength(2);
      // Once the replay has handed the grid back, the size is answered again.
      host.feed(`${ESC}[18t`);
      await host.drain();
      expect(replies.at(-1)).toBe(`${ESC}[8;24;80t`);
      expect(replies.filter((reply) => reply.endsWith("t") && reply !== `${ESC}[8;24;80t`)).toEqual(
        []
      );
    }
  );

  it.each(HOSTS)(
    "answers live output only, not the queries a replayed screen holds (%s)",
    async (_name, create) => {
      await fsp.writeFile(
        path.join(userDataDir, "terminal-sessions", "restored.restore"),
        `DAINTREE_SESSION_v2\n80x24\n${REPLAYED_SCREEN}`,
        "utf8"
      );
      const host = openSide(create, 80, 24, { restoreId: "restored" });

      // The mode report shows the replay was parsed before the live query.
      expect(await run(host, [`${ESC}[?1004$p${DSR}`])).toEqual([`${ESC}[?1004;1$y`, DSR_REPLY]);
    }
  );
});
