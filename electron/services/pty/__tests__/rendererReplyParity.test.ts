// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Terminal } from "@xterm/xterm";
import { ImageAddon } from "@xterm/addon-image";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { BASE_TERMINAL_OPTIONS } from "../../../../src/config/xtermConfig";
import { applyXtermReflowFastpath } from "../../../../shared/utils/xtermReflowFastpath.js";
import { TERMINAL_IMAGE_ADDON_OPTIONS } from "../../../../shared/config/terminalImageAddon.js";
import { FAKE_AGENT_QUERY } from "../../../../e2e/helpers/fakeAgent.js";
import { AnalysisWorkerRuntime } from "../analysis/AnalysisWorkerRuntime.js";
import { InThreadAnalysisBackend } from "../analysis/InThreadAnalysisBackend.js";
import { handleOscColorQueries } from "../OscResponder.js";
import type { TerminalInfo } from "../types.js";
import agentStartupProbes from "./fixtures/agentStartupProbes.json" with { type: "json" };

// The renderer pane the host mirror speaks for (#18364): an opened agent pane,
// so the image addon is loaded and the cursor blink is off.
type Step = string | { resize: [cols: number, rows: number] };

interface Side {
  readonly replies: string[];
  feed(data: string): void;
  resize(cols: number, rows: number): void;
  drain(): Promise<void>;
  dispose(): void;
}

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
    // An agent's view gets its output with OSC 10/11 queries already answered
    // and stripped by the pty-host (PtyDataPipeline).
    feed: (data) => terminal.write(handleOscColorQueries(data, () => {})),
    resize: (c, r) => terminal.resize(c, r),
    drain: () => new Promise((resolve) => terminal.write("", resolve)),
    dispose: () => terminal.dispose(),
  };
}

function createWorkerHost(cols: number, rows: number): Side {
  const replies: string[] = [];
  const answered = new Map<number, () => void>();
  let nextRequest = 0;
  const runtime = new AnalysisWorkerRuntime((msg) => {
    if (msg.type === "reply-candidate") replies.push(msg.data);
    if (msg.type === "response") answered.get(msg.requestId)?.();
  });
  runtime.handleMessage({
    type: "create",
    terminalId: "t",
    cols,
    rows,
    scrollback: 1000,
    restore: false,
    spawnedAt: 1,
    epoch: 0,
  });
  return {
    replies,
    feed: (data) =>
      runtime.handleMessage({
        type: "data",
        terminalId: "t",
        data,
        flags: { agentLive: true, agentState: "working" },
        epoch: 0,
      }),
    resize: (c, r) => runtime.handleMessage({ type: "resize", terminalId: "t", cols: c, rows: r }),
    drain: () =>
      new Promise((resolve) => {
        const requestId = ++nextRequest;
        answered.set(requestId, resolve);
        runtime.handleMessage({
          type: "request",
          requestId,
          terminalId: "t",
          op: "serialize-screen",
          generation: 0,
        });
      }),
    dispose: () => runtime.handleMessage({ type: "free", terminalId: "t" }),
  };
}

let inThreadIds = 0;

function createInThreadHost(cols: number, rows: number, terminalId?: string): Side {
  const replies: string[] = [];
  const terminalInfo = { contentEpoch: 0, wasKilled: false } as unknown as TerminalInfo;
  const backend = new InThreadAnalysisBackend({
    terminalId: terminalId ?? `in-thread-${++inThreadIds}`,
    terminalInfo,
    cols,
    rows,
    scrollback: 1000,
    restore: terminalId !== undefined,
    processTreeCache: null,
    isAgentLive: () => true,
    onActivityState: () => {},
    onWaitingTimeout: () => {},
    onBootComplete: () => {},
    onPtyResponse: () => {},
    onReplyCandidate: (data) => replies.push(data),
    onViewport: () => {},
    onOutputPromotion: () => {},
  });
  return {
    replies,
    feed: (data) => backend.feedChunk(data, { agentLive: true, agentState: "working" }),
    resize: (c, r) => backend.resize(c, r),
    drain: async () => {
      await backend.serializeScreen();
    },
    dispose: () => backend.release(),
  };
}

const HOSTS = [
  ["worker", createWorkerHost],
  ["in-thread", createInThreadHost],
] as const;

async function run(side: Side, steps: readonly Step[]): Promise<string[]> {
  for (const step of steps) {
    if (typeof step === "string") {
      side.feed(step);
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

async function repliesOf(
  create: (cols: number, rows: number) => Side,
  steps: readonly Step[],
  cols = 80,
  rows = 24
): Promise<string[]> {
  const side = create(cols, rows);
  sides.push(side);
  return run(side, steps);
}

async function expectParity(
  steps: readonly Step[],
  cols = 80,
  rows = 24
): Promise<{ renderer: string[] }> {
  const renderer = await repliesOf(createRenderer, steps, cols, rows);
  for (const [name, create] of HOSTS) {
    expect({ host: name, replies: await repliesOf(create, steps, cols, rows) }).toEqual({
      host: name,
      replies: renderer,
    });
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
};

// The renderer answers these from its display (pixel metrics, theme colours,
// focus) or its image store; the host mirror stays silent rather than guess.
const RENDERER_ONLY_QUERIES: Record<string, string> = {
  "window size in pixels": `${ESC}[14t`,
  "cell size in pixels": `${ESC}[16t`,
  "color scheme": `${ESC}[?996n`,
  "palette colour": `${ESC}]4;1;?\x07`,
  "cursor colour": `${ESC}]12;?\x07`,
  "SIXEL canvas geometry": `${ESC}[?2;1;0S`,
  "cell size via iTerm2": `${ESC}]1337;ReportCellSize\x07`,
  "kitty graphics placement": `${ESC}_Gi=5,a=p${ST}`,
  "kitty graphics transmit and display": `${ESC}_Gi=5,a=T,s=1,v=1,f=24;AAAA${ST}`,
};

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
      for (let at = 1; at < query.length; at++) {
        await expectParity([query.slice(0, at), query.slice(at)]);
      }
    }
  );

  it.each(Object.entries(SILENT_QUERIES))(
    "stays silent on %s, as the renderer does",
    async (_name, query) => {
      const { renderer } = await expectParity([query, `${ESC}[5n`]);
      expect(renderer).toEqual([`${ESC}[0n`]);
    }
  );

  it("answers a query in the mirror's very first chunk", async () => {
    // The old responder was installed lazily, by a chunk holding a whole CPR or
    // DSR, so a first-chunk DA1 had no reply.
    const { renderer } = await expectParity([`${ESC}[c${ESC}[>q`]);
    expect(renderer).toHaveLength(2);
  });

  it.each(Object.entries(RENDERER_ONLY_QUERIES))(
    "leaves %s to the renderer",
    async (_name, query) => {
      for (const [, create] of HOSTS) {
        expect(await repliesOf(create, [query, `${ESC}[5n`])).toEqual([`${ESC}[0n`]);
      }
    }
  );

  it("answers the fake agent's queries like the renderer, OSC 11 aside", async () => {
    const { renderer } = await expectParity([FAKE_AGENT_QUERY]);
    expect(renderer).toEqual([`${ESC}[1;1R`, `${ESC}[?62;4;9;22c`]);
  });

  it.each(agentStartupProbes.agents.map((a) => [a.name, a] as const))(
    "answers %s's recorded startup probes like the renderer",
    async (_name, recording) => {
      const { renderer } = await expectParity(recording.chunks, recording.cols, recording.rows);
      expect(renderer.length).toBeGreaterThan(0);
    }
  );

  it("answers recorded startup probes fed byte by byte like the renderer", async () => {
    for (const recording of agentStartupProbes.agents) {
      await expectParity([...recording.chunks.join("")], recording.cols, recording.rows);
    }
  });

  it("reports modes, margins and the cursor after the stream has set them", async () => {
    await expectParity([
      `${ESC}[?1h${ESC}[?6h${ESC}[?7l${ESC}[?25l${ESC}[?45h${ESC}[?66h${ESC}[?1000h${ESC}[?1006h`,
      `${ESC}[?2004h${ESC}[?2026h${ESC}[4h${ESC}[?1049h${ESC}[3;20r${ESC}[5;7H`,
      [1, 3, 6, 7, 8, 9, 12, 25, 45, 66, 67, 1000, 1002, 1003, 1004, 1005, 1006, 1015, 1016]
        .concat([1047, 1048, 1049, 47, 2004, 2026, 2031, 9001, 4242])
        .map((mode) => `${ESC}[?${mode}$p`)
        .join(""),
      `${ESC}[4$p${ESC}P$qr${ST}${ESC}[6n${ESC}[?6n`,
      `${ESC}[?1049l${ESC}[r${ESC}[?6l${ESC}[6n${ESC}[?1049$p`,
    ]);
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
      60,
      12
    );
  });

  it("resets the graphics palette limit on RIS and DECSTR", async () => {
    await expectParity([
      `${ESC}[?1;3;16S${ESC}[?1;1;0S`,
      `${ESC}c${ESC}[?1;1;0S`,
      `${ESC}[?1;3;32S${ESC}[!p${ESC}[?1;1;0S`,
    ]);
  });

  // The renderer answers a chunked kitty upload at its last chunk; the host
  // leaves that one reply to it and answers everything around it alike.
  const CHUNKED_UPLOADS: Array<[name: string, steps: string[], rendererOnly: string[]]> = [
    [
      "a chunked query, then a whole one",
      [`${ESC}_Gi=5,a=q,m=1,f=24,s=1,v=1;AA${ST}`, `${ESC}_Gm=0;AA${ST}`, `${ESC}_Gi=6,a=q${ST}`],
      [`${ESC}_Gi=5;OK${ST}`],
    ],
    [
      "a whole query inside a chunked upload",
      [
        `${ESC}_Gi=5,a=t,m=1,f=24,s=1,v=1;AA${ST}`,
        `${ESC}_Gi=6,a=q,f=24,s=1,v=1;AAAA${ST}`,
        `${ESC}_Gi=6,a=t;AAAA${ST}`,
        `${ESC}_Gm=0;AA${ST}`,
        `${ESC}_Gi=7,a=q${ST}`,
      ],
      [`${ESC}_Gi=5;OK${ST}`],
    ],
    [
      "an empty first chunk",
      [`${ESC}_Gi=5,a=q,m=1;${ST}`, `${ESC}_Gi=5,a=q,f=24,s=1,v=1;AAAA${ST}`],
      [],
    ],
    [
      "an upload cut short by a reset",
      [
        `${ESC}_Gi=5,a=q,m=1,f=24,s=1,v=1;AA${ST}`,
        `${ESC}c`,
        `${ESC}_Gi=5,a=q,f=24,s=1,v=1;AAAA${ST}`,
      ],
      [],
    ],
    [
      "an upload without an id",
      [`${ESC}_Ga=t,m=1;AAAA${ST}`, `${ESC}_Gm=0;AAAA${ST}`, `${ESC}_Gi=7,a=t;AAAA${ST}`],
      [],
    ],
  ];

  it.each(CHUNKED_UPLOADS)(
    "leaves only the reply to a chunked kitty upload to the renderer: %s",
    async (_name, steps, rendererOnly) => {
      const renderer = await repliesOf(createRenderer, steps);
      expect(renderer.length).toBeGreaterThan(0);
      const expected = [...renderer];
      for (const reply of rendererOnly) {
        expect(expected).toContain(reply);
        expected.splice(expected.indexOf(reply), 1);
      }
      for (const [name, create] of HOSTS) {
        expect({ host: name, replies: await repliesOf(create, steps) }).toEqual({
          host: name,
          replies: expected,
        });
      }
    }
  );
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

  const REPLAYED_SCREEN = `DAINTREE_SESSION_v2\n80x24\n${ESC}[6n${ESC}[c${ESC}[?1004h${ESC}[18trestored`;

  it("answers live output only, not the queries a replayed screen holds (in-thread)", async () => {
    await fsp.writeFile(
      path.join(userDataDir, "terminal-sessions", "restored.restore"),
      REPLAYED_SCREEN,
      "utf8"
    );
    const host = createInThreadHost(80, 24, "restored");
    sides.push(host);

    expect(await run(host, [`${ESC}[5n`])).toEqual([`${ESC}[0n`]);
  });

  it("answers live output only, not the queries a replayed screen holds (worker)", async () => {
    await fsp.writeFile(
      path.join(userDataDir, "terminal-sessions", "restored.restore"),
      REPLAYED_SCREEN,
      "utf8"
    );
    const replies: string[] = [];
    let answered: (() => void) | undefined;
    const runtime = new AnalysisWorkerRuntime((msg) => {
      if (msg.type === "reply-candidate") replies.push(msg.data);
      if (msg.type === "response") answered?.();
    });
    runtime.handleMessage({
      type: "create",
      terminalId: "restored",
      cols: 80,
      rows: 24,
      scrollback: 1000,
      restore: true,
      spawnedAt: 1,
      epoch: 0,
    });
    runtime.handleMessage({
      type: "data",
      terminalId: "restored",
      data: `${ESC}[5n`,
      flags: { agentLive: true },
      epoch: 0,
    });
    await new Promise<void>((resolve) => {
      answered = resolve;
      runtime.handleMessage({
        type: "request",
        requestId: 1,
        terminalId: "restored",
        op: "serialize-screen",
        generation: 0,
      });
    });
    runtime.handleMessage({ type: "free", terminalId: "restored" });

    expect(replies).toEqual([`${ESC}[0n`]);
  });
});
