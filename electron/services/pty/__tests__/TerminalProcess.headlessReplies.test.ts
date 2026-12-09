import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IPty } from "node-pty";
import { Terminal as HeadlessTerminal } from "@xterm/headless";
import { TerminalProcess } from "../TerminalProcess.js";
import type { SpawnContext } from "../terminalSpawn.js";

vi.mock("node-pty", () => ({ spawn: vi.fn() }));

const DSR_QUERY = "\x1b[5n";
const DSR_REPLY = "\x1b[0n";

/** A cursor report from its own cell, so each query's reply says which it was. */
function cpr(n: number): { query: string; reply: string } {
  const row = (n % 24) + 1;
  const col = Math.floor(n / 24) + 1;
  return { query: `\x1b[${row};${col}H\x1b[6n`, reply: `\x1b[${row};${col}R` };
}

type Owner = "view" | "host";
type Range = [number, number];

const VIEW_OWNER = 1;

let ptyWrite: ReturnType<typeof vi.fn<(data: string) => void>>;
let feedPty: ((data: string) => void) | null;
// Whether the router grants the next chunk to a view that answers queries,
// and the range of the last chunk it granted.
let viewAnswers: boolean;
let lastGrant: Range | null;
let terminals: TerminalProcess[];
let views: HeadlessTerminal[];
let nextId = 0;

function createMockPty(): IPty {
  const pty: Partial<IPty> = {
    pid: 123,
    cols: 80,
    rows: 24,
    write: (data: string) => ptyWrite(data),
    resize: () => {},
    kill: () => {},
    pause: () => {},
    resume: () => {},
    onData: (cb: (data: string) => void) => {
      feedPty = cb;
      return { dispose: () => {} };
    },
    onExit: () => ({ dispose: () => {} }),
  };
  return pty as IPty;
}

function createTerminal(launchAgentId?: string): TerminalProcess {
  const ctx: SpawnContext = { shell: "/bin/zsh", args: ["-l"], env: {} };
  const ref: { proc?: TerminalProcess } = {};
  // Routing decides, as the pty-host does, while the chunk is emitted: before
  // the mirror parses it and long before its replies come back.
  const emitData = (
    _id: string,
    data: string | Uint8Array,
    streamEnd: number | undefined,
    encoded?: Uint8Array
  ) => {
    if (!viewAnswers || streamEnd === undefined) return;
    const bytes =
      encoded?.byteLength ?? (typeof data === "string" ? Buffer.byteLength(data) : data.length);
    lastGrant = [streamEnd - bytes, streamEnd];
    ref.proc!.grantReplies(streamEnd - bytes, streamEnd, VIEW_OWNER);
  };
  const proc = new TerminalProcess(
    `t${++nextId}`,
    { cwd: process.cwd(), cols: 80, rows: 24, kind: "terminal", projectId: "p1", launchAgentId },
    { emitData, onExit: () => {} },
    {
      agentStateService: { handleActivityState: () => {} } as never,
      ptyPool: null,
      processTreeCache: null,
    },
    ctx,
    createMockPty()
  );
  ref.proc = proc;
  terminals.push(proc);
  return proc;
}

/** A view's xterm.js, answering the queries it parses into the same PTY. */
function createView(): (chunk: string) => Promise<void> {
  const view = new HeadlessTerminal({ cols: 80, rows: 24, allowProposedApi: true });
  view.onData((data) => ptyWrite(data));
  views.push(view);
  return (chunk) => new Promise<void>((resolve) => view.write(chunk, resolve));
}

function ptyWrites(): string[] {
  return ptyWrite.mock.calls.map(([data]) => data);
}

/**
 * Feeds each chunk to the terminal, routed by `owners[i]`; a view granted a
 * chunk parses it too, and settles it in its ack once parsed. Waits until the
 * mirror and the view parsed them all. Returns the granted ranges.
 */
async function feedChunks(
  proc: TerminalProcess,
  chunks: readonly string[],
  owners: readonly Owner[],
  view?: (chunk: string) => Promise<void>
): Promise<Range[]> {
  const parsed: Promise<void>[] = [];
  const grants: Range[] = [];
  chunks.forEach((chunk, i) => {
    viewAnswers = owners[i] === "view";
    lastGrant = null;
    feedPty!(chunk);
    const grant = lastGrant as Range | null;
    if (!grant) return;
    grants.push(grant);
    if (view) parsed.push(view(chunk).then(() => proc.settleReplies(VIEW_OWNER, grant)));
  });
  await Promise.all(parsed);
  await settle(proc);
  return grants;
}

// The serialize drains the mirror, so every reply to what was fed is out.
async function settle(proc: TerminalProcess): Promise<void> {
  await proc.getSerializedStateAsync();
}

describe("TerminalProcess query ownership (#18367)", () => {
  beforeEach(() => {
    ptyWrite = vi.fn<(data: string) => void>();
    feedPty = null;
    viewAnswers = false;
    lastGrant = null;
    terminals = [];
    views = [];
  });

  afterEach(() => {
    // The mock PTY's pid is no process of ours; teardown only signals it.
    vi.spyOn(process, "kill").mockImplementation(() => true);
    for (const proc of terminals) proc.dispose();
    for (const view of views) view.dispose();
    vi.restoreAllMocks();
  });

  it("answers the queries in a chunk no view was handed", async () => {
    const proc = createTerminal();

    await feedChunks(proc, [cpr(2).query + DSR_QUERY], ["host"]);

    expect(ptyWrites()).toEqual([cpr(2).reply, DSR_REPLY]);
  });

  it("leaves to the view every query in a chunk it was handed, like gh auth login's prompt (#18185)", async () => {
    const proc = createTerminal();
    const view = createView();

    await feedChunks(
      proc,
      [cpr(2).query + DSR_QUERY, "? Where do you use GitHub?"],
      ["view", "view"],
      view
    );

    // One reply each, and both the view's.
    expect(ptyWrites()).toEqual([cpr(2).reply, DSR_REPLY]);
  });

  it("decides by who was handed the chunk, not by who parses when the reply is ready", async () => {
    const proc = createTerminal();
    const view = createView();
    // All four are routed before the mirror parses any of them.
    const queries = [cpr(2), cpr(3), cpr(4), cpr(5)];

    await feedChunks(
      proc,
      queries.map((q) => q.query),
      ["host", "view", "view", "host"],
      view
    );

    expect(ptyWrites().sort()).toEqual(queries.map((q) => q.reply).sort());
  });

  it("gives a query immediately before, at and after a view starts parsing exactly one reply", async () => {
    const proc = createTerminal();
    const view = createView();
    // The last chunk before the view, the first it is handed, and the next.
    const queries = [cpr(2), cpr(3), cpr(4)];

    await feedChunks(
      proc,
      [`a${queries[0]!.query}`, `${queries[1]!.query}b`, queries[2]!.query],
      ["host", "view", "view"],
      view
    );

    expect(ptyWrites().sort()).toEqual(queries.map((q) => q.reply).sort());
  });

  it("gives a query immediately before, at and after a view stops parsing exactly one reply", async () => {
    const proc = createTerminal();
    const view = createView();
    const queries = [cpr(2), cpr(3), cpr(4)];

    await feedChunks(
      proc,
      [`a${queries[0]!.query}`, `${queries[1]!.query}b`, queries[2]!.query],
      ["view", "host", "host"],
      view
    );

    expect(ptyWrites().sort()).toEqual(queries.map((q) => q.reply).sort());
  });

  it("gives a query split as a view stops to the host, which saw its end", async () => {
    const proc = createTerminal();
    const view = createView();
    const query = cpr(2);

    await feedChunks(
      proc,
      [query.query.slice(0, -2), query.query.slice(-2)],
      ["view", "host"],
      view
    );

    expect(ptyWrites()).toEqual([query.reply]);
  });

  it("gives a query split as a view starts to the view, which restores holding its start", async () => {
    const proc = createTerminal();
    const view = createView();
    const query = cpr(3);
    // A view starts from a snapshot whose continuation carries the escape
    // sequence the mirror was inside, so it parses the whole query.
    feedPty!(query.query.slice(0, -1));
    await view(query.query.slice(0, -1));

    await feedChunks(proc, [query.query.slice(-1)], ["view"], view);

    expect(ptyWrites()).toEqual([query.reply]);
  });

  it("answers each query exactly once through rapid flapping", async () => {
    const proc = createTerminal();
    const view = createView();
    const queries = Array.from({ length: 120 }, (_, i) => cpr(i));
    const owners = queries.map((_, i): Owner => (i % 3 === 1 || i % 2 === 1 ? "host" : "view"));

    await feedChunks(
      proc,
      queries.map((q) => q.query),
      owners,
      view
    );

    expect(owners.filter((owner) => owner === "host").length).toBeGreaterThan(30);
    expect(owners.filter((owner) => owner === "view").length).toBeGreaterThan(30);
    expect(ptyWrites().sort()).toEqual(queries.map((q) => q.reply).sort());
  });

  it("answers an agent terminal's queries the same way", async () => {
    const proc = createTerminal("claude");
    const view = createView();
    expect(proc.getInfo().launchAgentId).toBe("claude");

    await feedChunks(proc, [cpr(2).query, cpr(3).query], ["view", "host"], view);

    expect(ptyWrites().sort()).toEqual([cpr(2).reply, cpr(3).reply].sort());
  });

  it("holds a granted query's reply until the view settles it, then answers what it hands back", async () => {
    const proc = createTerminal();
    const grants = await feedChunks(proc, [cpr(2).query, cpr(3).query], ["view", "view"]);
    // The mirror has parsed both; neither is the host's yet.
    expect(ptyWrites()).toEqual([]);

    // The view parsed the first and handed back the second.
    proc.settleReplies(VIEW_OWNER, [...grants[0]!, ...grants[1]!], grants[1]!);
    proc.settleReplies(VIEW_OWNER, [...grants[0]!, ...grants[1]!], grants[1]!);

    expect(ptyWrites()).toEqual([cpr(3).reply]);
  });

  it("answers for a view that a restore made skip what it was sent, and only once", async () => {
    const proc = createTerminal();
    const view = createView();
    await feedChunks(proc, [cpr(2).query], ["view"], view);
    const dropped = await feedChunks(proc, [cpr(3).query, cpr(4).query], ["view", "view"]);

    // The fence drops the rest unparsed; its acks hand them back.
    const range = [dropped[0]![0], dropped[1]![1]];
    proc.settleReplies(VIEW_OWNER, range, range);
    proc.settleReplies(VIEW_OWNER, range, range);

    expect(ptyWrites()).toEqual([cpr(2).reply, cpr(3).reply, cpr(4).reply]);
  });

  it("answers the queries in chunks that died unsent with a view's port", async () => {
    const proc = createTerminal();
    const [, unsent] = await feedChunks(proc, [cpr(2).query, cpr(3).query], ["view", "view"]);

    // As the port's disconnect does: what was never posted goes back, and
    // what was posted stays the view's.
    proc.settleReplies(VIEW_OWNER, [], unsent!);
    proc.settleReplyOwner(VIEW_OWNER);

    expect(ptyWrites()).toEqual([cpr(3).reply]);
  });

  it("answers a handed-back chunk's query even when the mirror parses it after", async () => {
    const proc = createTerminal();
    viewAnswers = true;
    feedPty!(cpr(2).query);
    const end = Buffer.byteLength(cpr(2).query);
    proc.settleReplies(VIEW_OWNER, [0, end], [0, end]);
    expect(ptyWrites()).toEqual([]);

    await settle(proc);

    expect(ptyWrites()).toEqual([cpr(2).reply]);
  });

  it("leaves a view that acks before the mirror parses its chunk to answer it alone", async () => {
    const proc = createTerminal();
    const view = createView();
    viewAnswers = true;
    feedPty!(cpr(2).query);
    await view(cpr(2).query);
    proc.settleReplies(VIEW_OWNER, [0, Buffer.byteLength(cpr(2).query)]);

    await settle(proc);

    expect(ptyWrites()).toEqual([cpr(2).reply]);
  });

  it("survives a PTY that throws on its reply", async () => {
    const proc = createTerminal();
    ptyWrite.mockImplementation(() => {
      throw new Error("EIO");
    });

    await expect(feedChunks(proc, [cpr(2).query], ["host"])).resolves.toEqual([]);
    expect(ptyWrite).toHaveBeenCalledWith(cpr(2).reply);
  });

  it("never counts its own reply as input", async () => {
    const proc = createTerminal();
    const before = proc.getInfo().lastInputTime;

    await feedChunks(proc, [cpr(2).query], ["host"]);

    expect(ptyWrites()).toEqual([cpr(2).reply]);
    expect(proc.getInfo().lastInputTime).toBe(before);
  });
});
