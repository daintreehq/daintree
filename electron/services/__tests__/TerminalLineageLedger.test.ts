import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Hoisted: vi.mock factories run before module-scope code. `promisify(execFile)`
// resolves as `{stdout, stderr}` only because Node's real execFile carries a
// hidden `customPromisifyArgs` symbol, so the mock has to install a
// `promisify.custom` implementation rather than a plain callback stub.
const { mockExecFileAsync, mockSpawnSync, mockTreeKill, atomicWriteTap } = vi.hoisted(() => ({
  mockExecFileAsync: vi.fn(),
  mockSpawnSync: vi.fn(),
  mockTreeKill: vi.fn(),
  atomicWriteTap: vi.fn(),
}));

// Records how each ledger write was asked for, then writes for real so the
// file assertions below still read what landed on disk.
vi.mock("../../utils/fs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../utils/fs.js")>();
  return {
    ...actual,
    resilientAtomicWriteFileSync: (
      ...args: Parameters<typeof actual.resilientAtomicWriteFileSync>
    ) => {
      atomicWriteTap(...args);
      return actual.resilientAtomicWriteFileSync(...args);
    },
  };
});

// The Windows tree kill reaps a crashed host's verified entries; it runs its
// own census, so it is stubbed whole rather than through child_process.
vi.mock("../../utils/windowsTreeKill.js", () => ({
  killWindowsProcessTrees: (...args: unknown[]) => mockTreeKill(...args) as unknown,
}));

vi.mock("node:child_process", async () => {
  const util = await import("node:util");
  const wrapperExecFile = (() => {
    throw new Error("callback-style execFile is not exercised in these tests");
  }) as unknown as ((...a: unknown[]) => void) & Record<symbol, unknown>;
  wrapperExecFile[util.promisify.custom] = (...args: unknown[]) =>
    (mockExecFileAsync as unknown as (...a: unknown[]) => Promise<unknown>)(...args);
  return {
    execFile: wrapperExecFile,
    spawnSync: mockSpawnSync,
  };
});

import {
  TerminalLineageLedger,
  beginTeardownProbeWindow,
  claimShardLineageFile,
  currentBootEpochSec,
  endTeardownProbeWindow,
  getLineageReapReport,
  lineageFilePath,
  parseKillCensus,
  probeStartTimes,
  probeStartTimesSync,
  reapClaimedLineageFile,
  reapLineageEntries,
  reapPersistedLineages,
  resetLineageReapReportForTests,
  takeKillCensusSync,
  type LineageCensus,
} from "../TerminalLineageLedger.js";

const isWindows = process.platform === "win32";

/**
 * Stand-in PID for an orphan the reaper should signal. Resolved at runtime
 * because `isForbiddenTarget` refuses this process and its parent: a literal
 * that happened to equal the worker's own pid or ppid silently emptied the
 * candidate set, so every "kills the entry" assertion saw zero calls and every
 * "retains the survivor" assertion saw no file. That is a PID lottery, and it
 * only ever loses on CI, where fork workers land in the low thousands.
 */
const ORPHAN_PID = (() => {
  let pid = 4242;
  while (pid === process.pid || pid === process.ppid) pid += 1;
  return pid;
})();

function startTimeFor(pid: number): string {
  return isWindows
    ? `2026-01-01T00:00:0${pid % 10}.0000000+00:00`
    : `Thu Jan  1 00:00:0${pid % 10} 2026`;
}

/** Build a `ps -o pid=,lstart=` style payload for the given PIDs. */
function psOutput(pids: number[]): string {
  return pids.map((pid) => `  ${pid} ${startTimeFor(pid)}`).join("\n") + "\n";
}

/** The async identity probe's `ps -o pid=,lstart=,stat=` payload, STAT per PID. */
function psOutputWithStat(pids: number[], stats: Record<number, string>): string {
  return pids.map((pid) => `  ${pid} ${startTimeFor(pid)} ${stats[pid] ?? "S"}`).join("\n") + "\n";
}

interface FakeProc {
  pid: number;
  ppid: number;
  startTime?: string;
}

/**
 * Minimal stand-in for ProcessTreeCache. `getDescendantPids` reproduces the
 * real post-order (leaves first) walk so ordering assertions are meaningful.
 */
class FakeCensus implements LineageCensus {
  private procs = new Map<number, FakeProc>();

  constructor(procs: FakeProc[] = []) {
    this.set(procs);
  }

  set(procs: FakeProc[]): void {
    this.procs = new Map(procs.map((p) => [p.pid, p]));
  }

  getProcess(pid: number): FakeProc | undefined {
    return this.procs.get(pid);
  }

  getDescendantPids(rootPid: number): number[] {
    const result: number[] = [];
    const visited = new Set<number>();
    const visit = (pid: number): void => {
      if (visited.has(pid)) return;
      visited.add(pid);
      for (const proc of this.procs.values()) {
        if (proc.ppid === pid) visit(proc.pid);
      }
      if (pid !== rootPid) result.push(pid);
    };
    visit(rootPid);
    return result;
  }
}

/** Let the ledger's fire-and-forget identity probe settle. */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe("TerminalLineageLedger", () => {
  let tmpDir: string;
  let filePath: string;

  beforeEach(() => {
    vi.clearAllMocks();
    mockExecFileAsync.mockImplementation(async (_file: string, args: string[]) => {
      const pids = readRequestedPids(args);
      return { stdout: psOutput(pids), stderr: "" };
    });
    mockSpawnSync.mockImplementation(() => ({ status: 0, stdout: "" }));
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lineage-ledger-test-"));
    filePath = path.join(tmpDir, "pty-lineage.json");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    endTeardownProbeWindow();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function readPersisted(): { entries: Array<{ pid: number; startTime: string }> } | null {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  }

  function readRequestedPids(args: string[]): number[] {
    if (isWindows) {
      const script = args[args.length - 1];
      return [...script.matchAll(/ProcessId=(\d+)/g)].map((m) => parseInt(m[1], 10));
    }
    const idx = args.indexOf("-p");
    if (idx === -1) return [];
    return args[idx + 1]
      .split(",")
      .map((p) => parseInt(p, 10))
      .filter((p) => Number.isInteger(p));
  }

  describe("tracking", () => {
    it("reports registered roots as roots until they are forgotten", () => {
      const ledger = new TerminalLineageLedger(null);
      ledger.registerRoot(100);
      ledger.markRootClosing(100);

      // A closing root is still one the census must treat as terminal workload.
      expect(ledger.isRoot(100)).toBe(true);
      expect(ledger.isRoot(200)).toBe(false);

      ledger.unregisterRoot(100);
      expect(ledger.isRoot(100)).toBe(false);
    });

    it("records a descendant observed under a root", async () => {
      const ledger = new TerminalLineageLedger(null);
      const census = new FakeCensus([
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 100 },
      ]);
      ledger.registerRoot(100);

      ledger.reconcile(census);
      await flush();
      ledger.reconcile(census);

      expect(ledger.getTrackedPids(100)).toEqual([{ pid: 200, startTime: startTimeFor(200) }]);
    });

    it("keeps a descendant after it reparents to PID 1", async () => {
      const ledger = new TerminalLineageLedger(null);
      const census = new FakeCensus([
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 100 },
      ]);
      ledger.registerRoot(100);
      ledger.reconcile(census);
      await flush();

      // The wrapper exits and the OS reparents its backgrounded child to init.
      census.set([
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 1 },
      ]);
      ledger.reconcile(census);

      expect(ledger.getTrackedPids(100).map((t) => t.pid)).toEqual([200]);
    });

    it("prunes a descendant the census no longer reports", async () => {
      const ledger = new TerminalLineageLedger(null);
      const census = new FakeCensus([
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 100 },
      ]);
      ledger.registerRoot(100);
      ledger.reconcile(census);
      await flush();

      census.set([{ pid: 100, ppid: 10 }]);
      ledger.reconcile(census);

      expect(ledger.getTrackedPids(100)).toEqual([]);
    });

    it("discovers children a detached member spawned after leaving the tree", async () => {
      const ledger = new TerminalLineageLedger(null);
      const census = new FakeCensus([
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 100 },
      ]);
      ledger.registerRoot(100);
      ledger.reconcile(census);
      await flush();

      // 200 detaches, then forks 300 while orphaned. Adoption waits for 200 to
      // be re-verified as still itself, so this takes an extra sweep.
      census.set([
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 1 },
        { pid: 300, ppid: 200 },
      ]);
      for (let i = 0; i < 3; i++) {
        ledger.reconcile(census);
        await flush();
      }

      expect(
        ledger
          .getTrackedPids(100)
          .map((t) => t.pid)
          .sort()
      ).toEqual([200, 300]);
    });

    it("never reports a PID whose start time could not be established", async () => {
      mockExecFileAsync.mockRejectedValue(
        Object.assign(new Error("spawn ps ENOENT"), { code: "ENOENT" })
      );
      const ledger = new TerminalLineageLedger(null);
      const census = new FakeCensus([
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 100 },
      ]);
      ledger.registerRoot(100);
      ledger.reconcile(census);
      await flush();
      ledger.reconcile(census);

      expect(ledger.getTrackedPids(100)).toEqual([]);
    });

    it("drops an entry whose census start time changed (PID reuse)", async () => {
      // The Windows census carries CreationDate, so a recycled PID is caught
      // during the sweep rather than waiting for a probe. The fixture uses the
      // same value the probe reports, as production does — both sides render
      // CreationDate.ToString("o").
      const ledger = new TerminalLineageLedger(null);
      const census = new FakeCensus([
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 100, startTime: startTimeFor(200) },
      ]);
      ledger.registerRoot(100);
      ledger.reconcile(census);
      await flush();
      ledger.reconcile(census);
      expect(ledger.getTrackedPids(100).map((t) => t.pid)).toEqual([200]);

      census.set([
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 999, startTime: `${startTimeFor(200)}-recycled` },
      ]);
      ledger.reconcile(census);

      expect(ledger.getTrackedPids(100)).toEqual([]);
    });

    it("stops discovering once a root is closing but keeps known descendants", async () => {
      const ledger = new TerminalLineageLedger(null);
      const census = new FakeCensus([
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 100 },
      ]);
      ledger.registerRoot(100);
      ledger.reconcile(census);
      await flush();

      ledger.markRootClosing(100);
      census.set([
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 1 },
        { pid: 400, ppid: 100 },
      ]);
      ledger.reconcile(census);
      await flush();
      ledger.reconcile(census);

      const pids = ledger.getTrackedPids(100).map((t) => t.pid);
      expect(pids).toContain(200);
      expect(pids).not.toContain(400);
    });

    it("does not let a recycled root PID inherit the previous lineage", async () => {
      const ledger = new TerminalLineageLedger(null);
      const census = new FakeCensus([
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 100 },
      ]);
      ledger.registerRoot(100);
      ledger.reconcile(census);
      await flush();
      expect(ledger.getTrackedPids(100).map((t) => t.pid)).toEqual([200]);

      ledger.registerRoot(100);

      expect(ledger.getTrackedPids(100)).toEqual([]);
    });

    it("ignores roots that are not real PIDs", () => {
      const ledger = new TerminalLineageLedger(null);
      ledger.registerRoot(0);
      ledger.registerRoot(1);
      ledger.registerRoot(-5);
      expect(ledger.hasRoots()).toBe(false);
    });
  });

  describe("bounded tracking", () => {
    it("keeps trackedCount accurate across admit, prune and root drop", async () => {
      const ledger = new TerminalLineageLedger(null);
      const census = new FakeCensus([
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 100 },
        { pid: 201, ppid: 100 },
      ]);
      ledger.registerRoot(100);
      ledger.reconcile(census);
      await flush();
      expect(ledger.getTrackedCount()).toBe(2);

      census.set([
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 100 },
      ]);
      ledger.reconcile(census);
      expect(ledger.getTrackedCount()).toBe(1);

      ledger.unregisterRoot(100);
      expect(ledger.getTrackedCount()).toBe(0);
      expect(ledger.hasRoots()).toBe(false);
    });

    it("returns capacity when a closing root drains automatically", async () => {
      const ledger = new TerminalLineageLedger(null);
      const census = new FakeCensus([
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 100 },
      ]);
      ledger.registerRoot(100);
      ledger.reconcile(census);
      await flush();
      expect(ledger.getTrackedCount()).toBe(1);

      ledger.markRootClosing(100);
      census.set([]);
      ledger.reconcile(census);

      expect(ledger.getTrackedCount()).toBe(0);
      expect(ledger.hasRoots()).toBe(false);
    });

    it("re-registering a recycled root PID releases the old lineage's capacity", async () => {
      const ledger = new TerminalLineageLedger(null);
      const census = new FakeCensus([
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 100 },
      ]);
      ledger.registerRoot(100);
      ledger.reconcile(census);
      await flush();
      expect(ledger.getTrackedCount()).toBe(1);

      ledger.registerRoot(100);

      expect(ledger.getTrackedCount()).toBe(0);
    });

    it("stops admitting at the cap instead of evicting known descendants", async () => {
      const ledger = new TerminalLineageLedger(null);
      const procs: FakeProc[] = [{ pid: 100, ppid: 10 }];
      // One more child than the 4096 cap allows.
      for (let i = 0; i < 4097; i++) procs.push({ pid: 1000 + i, ppid: 100 });
      const census = new FakeCensus(procs);
      ledger.registerRoot(100);

      ledger.reconcile(census);

      expect(ledger.getTrackedCount()).toBe(4096);
    });

    it("dispose clears every root and the count", async () => {
      const ledger = new TerminalLineageLedger(null);
      const census = new FakeCensus([
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 100 },
      ]);
      ledger.registerRoot(100);
      ledger.reconcile(census);
      await flush();

      ledger.dispose();

      expect(ledger.getTrackedCount()).toBe(0);
      expect(ledger.hasRoots()).toBe(false);
    });
  });

  describe("root identity", () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
    // Registered at 08:00:01Z; the shell was created just before.
    const REGISTERED_AT = new Date("2026-10-12T08:00:01.000Z");
    const ORIGIN = { kind: "terminal" as const, id: "t1" };

    function registeredLedger() {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(REGISTERED_AT);
      const ledger = new TerminalLineageLedger(null);
      const listener = vi.fn();
      ledger.setRootIdentityListener(listener);
      ledger.registerRoot(100, ORIGIN);
      return { ledger, listener };
    }

    beforeEach(() => {
      Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    });

    afterEach(() => {
      Object.defineProperty(process, "platform", originalPlatform);
      vi.useRealTimers();
    });

    it("keeps the root's creation time from the first census that lists it, and reports it once", () => {
      const { ledger, listener } = registeredLedger();
      const start = "2026-10-12T10:00:00.5000000+02:00";
      const census = new FakeCensus([{ pid: 100, ppid: 10, startTime: start }]);

      ledger.reconcile(census);
      ledger.reconcile(census);

      expect(ledger.getRootStartTime(100)).toBe(start);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith(100, start, ORIGIN);
    });

    it.each([
      ["created after the root registered: the PID changed hands", "2026-10-12T08:00:05.0000000Z"],
      ["created long before: the PID's previous holder", "2026-10-12T07:59:00.0000000Z"],
    ])("refuses a process %s", (_label, start) => {
      const { ledger, listener } = registeredLedger();

      ledger.reconcile(new FakeCensus([{ pid: 100, ppid: 10, startTime: start }]));

      expect(ledger.getRootStartTime(100)).toBeUndefined();
      expect(listener).not.toHaveBeenCalled();
    });

    it("takes the creation time from a later sighting when the first carried none", () => {
      const { ledger, listener } = registeredLedger();
      const start = "2026-10-12T10:00:00.5000000+02:00";

      ledger.reconcile(new FakeCensus([{ pid: 100, ppid: 10 }]));
      expect(ledger.getRootStartTime(100)).toBeUndefined();
      ledger.reconcile(new FakeCensus([{ pid: 100, ppid: 10, startTime: start }]));

      expect(ledger.getRootStartTime(100)).toBe(start);
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it("records none off Windows", () => {
      Object.defineProperty(process, "platform", { value: "linux", configurable: true });
      const { ledger, listener } = registeredLedger();

      ledger.reconcile(
        new FakeCensus([{ pid: 100, ppid: 10, startTime: "2026-10-12T08:00:00.5000000Z" }])
      );

      expect(ledger.getRootStartTime(100)).toBeUndefined();
      expect(listener).not.toHaveBeenCalled();
    });
  });

  describe("root lifecycle", () => {
    it("closes an active root whose PID was handed to another process", async () => {
      // A root is only keyed by PID. If that number is recycled, an unrelated
      // process tree would be adopted wholesale unless the root notices.
      const ledger = new TerminalLineageLedger(null);
      const census = new FakeCensus([
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 100 },
      ]);
      ledger.registerRoot(100);
      ledger.reconcile(census);
      await flush();

      // The root is gone, but an unrelated process now holds its PID and has
      // children of its own.
      census.set([
        { pid: 200, ppid: 1 },
        { pid: 100, ppid: 55 },
        { pid: 900, ppid: 100 },
      ]);
      ledger.reconcile(census);
      await flush();
      ledger.reconcile(census);

      const pids = ledger.getTrackedPids(100).map((t) => t.pid);
      expect(pids).toContain(200);
      expect(pids).not.toContain(900);
    });

    it("closes an active root that vanished without a teardown", async () => {
      // A terminal whose construction failed after the killer registered
      // reaches no teardown path, so nothing would ever close its root.
      const ledger = new TerminalLineageLedger(null);
      const census = new FakeCensus([
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 100 },
      ]);
      ledger.registerRoot(100);
      ledger.reconcile(census);
      await flush();

      census.set([{ pid: 200, ppid: 1 }]);
      ledger.reconcile(census);
      await flush();
      // The PID is free again and a stranger takes it, with children.
      census.set([
        { pid: 200, ppid: 1 },
        { pid: 100, ppid: 77 },
        { pid: 900, ppid: 100 },
      ]);
      ledger.reconcile(census);
      await flush();
      ledger.reconcile(census);

      expect(ledger.getTrackedPids(100).map((t) => t.pid)).not.toContain(900);
    });

    it("does not let an unidentified orphan adopt a subtree", async () => {
      // 200 never resolves, so it has no proof it is still ours. 300 resolves
      // fine — if the guard were removed, 200 would launder 300 into the ledger
      // and getTrackedPids would report it.
      mockExecFileAsync.mockImplementation(async (_file: string, args: string[]) => {
        const pids = readRequestedPids(args).filter((pid) => pid !== 200);
        return { stdout: psOutput(pids), stderr: "" };
      });
      const ledger = new TerminalLineageLedger(null);
      const census = new FakeCensus([
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 100 },
      ]);
      ledger.registerRoot(100);
      ledger.reconcile(census);
      await flush();

      census.set([
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 1 },
        { pid: 300, ppid: 200 },
      ]);
      ledger.reconcile(census);
      await flush();
      ledger.reconcile(census);
      await flush();
      ledger.reconcile(census);

      expect(ledger.getTrackedPids(100).map((t) => t.pid)).not.toContain(300);
    });

    it("drops a tracked orphan whose PID was recycled, so it cannot adopt", async () => {
      // POSIX prune cannot see this: the census has no start time, so PID 200
      // still "exists". Only re-verification catches that it is someone else
      // now — and an orphan that is not ours must not pull in its children.
      const ledger = new TerminalLineageLedger(null);
      const census = new FakeCensus([
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 100 },
      ]);
      ledger.registerRoot(100);
      ledger.reconcile(census);
      await flush();
      census.set([
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 1 },
      ]);
      ledger.reconcile(census);
      await flush();
      expect(ledger.getTrackedPids(100).map((t) => t.pid)).toEqual([200]);

      // PID 200 now belongs to an unrelated process with a child of its own.
      mockExecFileAsync.mockImplementation(async (_file: string, args: string[]) => {
        const pids = readRequestedPids(args);
        const lines = pids.map((pid) =>
          pid === 200 ? `  200 ${startTimeFor(7)}` : `  ${pid} ${startTimeFor(pid)}`
        );
        return { stdout: lines.join("\n") + "\n", stderr: "" };
      });
      census.set([
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 1 },
        { pid: 300, ppid: 200 },
      ]);
      ledger.reconcile(census);
      await flush();
      ledger.reconcile(census);
      await flush();

      const pids = ledger.getTrackedPids(100).map((t) => t.pid);
      expect(pids).not.toContain(200);
      expect(pids).not.toContain(300);
    });

    it("requeues identification after a transient probe failure", async () => {
      mockExecFileAsync.mockRejectedValueOnce(
        Object.assign(new Error("spawn ps ENOENT"), { code: "ENOENT" })
      );
      const ledger = new TerminalLineageLedger(null);
      const census = new FakeCensus([
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 100 },
      ]);
      ledger.registerRoot(100);
      ledger.reconcile(census);
      await flush();
      // First probe failed — nothing signallable yet.
      expect(ledger.getTrackedPids(100)).toEqual([]);

      // The next sweep must retry rather than abandon the PID forever.
      ledger.reconcile(census);
      await flush();
      ledger.reconcile(census);

      expect(ledger.getTrackedPids(100).map((t) => t.pid)).toEqual([200]);
    });
  });

  describe("getVerifiedOrphanPids", () => {
    it("never returns init, this process, or its parent", async () => {
      // The persisted reaper refuses these; the in-memory kill path is the
      // other surface that signals, so it has to refuse them too.
      mockSpawnSync.mockImplementation((_file: string, args: string[]) => ({
        status: 0,
        stdout: psOutput(readRequestedPids(args)),
      }));
      const ledger = new TerminalLineageLedger(null);
      const census = new FakeCensus([
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 100 },
        { pid: process.pid, ppid: 100 },
        { pid: process.ppid, ppid: 100 },
      ]);
      ledger.registerRoot(100);
      ledger.reconcile(census);
      await flush();
      ledger.reconcile(census);

      expect(ledger.getVerifiedOrphanPids(100, [])).toEqual([200]);
    });
  });

  describe("persistence", () => {
    it("persists attached descendants alongside orphans", async () => {
      const ledger = new TerminalLineageLedger(filePath);
      const census = new FakeCensus([
        { pid: 100, ppid: 10 },
        { pid: 10, ppid: 1 },
        { pid: 200, ppid: 100 },
        { pid: 300, ppid: 1 },
      ]);
      ledger.registerRoot(100);
      // 300 becomes part of the lineage by being a descendant while attached...
      census.set([
        { pid: 10, ppid: 1 },
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 100 },
        { pid: 300, ppid: 200 },
      ]);
      ledger.reconcile(census);
      await flush();

      // ...then detaches. 200 stays attached to the live shell, and is still
      // recorded: a `cmd &` job sits in its own process group, so the crash
      // path's group kill of the shell never reaches it (#13166).
      census.set([
        { pid: 10, ppid: 1 },
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 100 },
        { pid: 300, ppid: 1 },
      ]);
      ledger.reconcile(census);

      const persisted = readPersisted();
      expect(persisted?.entries.map((e) => e.pid)).toEqual([200, 300]);
    });

    it("records an attached job before anything detaches", async () => {
      const ledger = new TerminalLineageLedger(filePath);
      const census = new FakeCensus([
        { pid: 10, ppid: 1 },
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 100 },
        { pid: 300, ppid: 200 },
      ]);
      ledger.registerRoot(100);
      ledger.reconcile(census);
      // Unidentified PIDs are never written: nothing could verify them later.
      expect(readPersisted()).toBeNull();

      await flush();

      expect(readPersisted()?.entries).toEqual([
        { pid: 200, startTime: startTimeFor(200), rootPid: 100 },
        { pid: 300, startTime: startTimeFor(300), rootPid: 100 },
      ]);
    });

    it("writes without the durability syncs, since a reboot discards the file anyway", async () => {
      const ledger = new TerminalLineageLedger(filePath);
      const census = new FakeCensus([
        { pid: 10, ppid: 1 },
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 100 },
      ]);
      ledger.registerRoot(100);
      ledger.reconcile(census);
      await flush();

      expect(atomicWriteTap).toHaveBeenCalledTimes(1);
      expect(atomicWriteTap).toHaveBeenCalledWith(filePath, expect.any(String), "utf-8", {
        durable: false,
      });
      expect(readPersisted()?.entries.map((e) => e.pid)).toEqual([200]);
    });

    it("records a job identified right after a write without waiting", async () => {
      const ledger = new TerminalLineageLedger(filePath);
      const census = new FakeCensus([
        { pid: 10, ppid: 1 },
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 100 },
      ]);
      ledger.registerRoot(100);
      ledger.reconcile(census);
      await flush();
      expect(readPersisted()?.entries.map((e) => e.pid)).toEqual([200]);

      census.set([
        { pid: 10, ppid: 1 },
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 100 },
        { pid: 400, ppid: 100 },
      ]);
      ledger.reconcile(census);
      await flush();

      expect(readPersisted()?.entries.map((e) => e.pid)).toEqual([200, 400]);
      expect(atomicWriteTap).toHaveBeenCalledTimes(2);
    });

    it("does not rewrite the file for an unchanged tree", async () => {
      const ledger = new TerminalLineageLedger(filePath);
      const census = new FakeCensus([
        { pid: 10, ppid: 1 },
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 100 },
      ]);
      ledger.registerRoot(100);
      ledger.reconcile(census);
      await flush();
      const first = fs.statSync(filePath).mtimeMs;
      fs.utimesSync(filePath, new Date(0), new Date(0));

      ledger.reconcile(census);
      await flush();

      expect(first).toBeGreaterThan(0);
      expect(fs.statSync(filePath).mtimeMs).toBe(0);
    });

    it("removes the file when no identified descendant remains", async () => {
      const ledger = new TerminalLineageLedger(filePath);
      const census = new FakeCensus([
        { pid: 10, ppid: 1 },
        { pid: 100, ppid: 10 },
        { pid: 300, ppid: 100 },
      ]);
      ledger.registerRoot(100);
      ledger.reconcile(census);
      await flush();
      census.set([
        { pid: 10, ppid: 1 },
        { pid: 100, ppid: 10 },
        { pid: 300, ppid: 1 },
      ]);
      ledger.reconcile(census);
      expect(readPersisted()).not.toBeNull();

      census.set([
        { pid: 10, ppid: 1 },
        { pid: 100, ppid: 10 },
      ]);
      ledger.reconcile(census);

      expect(readPersisted()).toBeNull();
    });

    it("persists a detached member's own children too", async () => {
      // 300's parent 200 is alive, so a "parent is missing" test would leave
      // 300 unpersisted — and the restart that reaps 200 would let 300
      // reparent to init and survive, recreating the bug one level down.
      const ledger = new TerminalLineageLedger(filePath);
      const census = new FakeCensus([
        { pid: 10, ppid: 1 },
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 100 },
        { pid: 300, ppid: 200 },
      ]);
      ledger.registerRoot(100);
      ledger.reconcile(census);
      await flush();

      census.set([
        { pid: 10, ppid: 1 },
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 1 },
        { pid: 300, ppid: 200 },
      ]);
      ledger.reconcile(census);
      await flush();
      ledger.reconcile(census);

      expect(readPersisted()?.entries.map((e) => e.pid)).toEqual([200, 300]);
    });

    it("retries the write after a transient failure on an unchanged set", async () => {
      // The parent directory does not exist yet, so the atomic write throws.
      const nestedDir = path.join(tmpDir, "nested");
      const nestedPath = path.join(nestedDir, "pty-lineage.json");
      const readNested = (): { entries: Array<{ pid: number }> } | null =>
        fs.existsSync(nestedPath) ? JSON.parse(fs.readFileSync(nestedPath, "utf8")) : null;

      const ledger = new TerminalLineageLedger(nestedPath);
      const census = new FakeCensus([
        { pid: 10, ppid: 1 },
        { pid: 100, ppid: 10 },
        { pid: 300, ppid: 100 },
      ]);
      ledger.registerRoot(100);
      ledger.reconcile(census);
      await flush();
      census.set([
        { pid: 10, ppid: 1 },
        { pid: 100, ppid: 10 },
        { pid: 300, ppid: 1 },
      ]);

      ledger.reconcile(census);
      expect(readNested()).toBeNull();

      // The set is identical on the retry, so a signature recorded
      // before the failed write would suppress it forever, leaving no
      // crash-recovery record at all.
      fs.mkdirSync(nestedDir);
      ledger.reconcile(census);

      expect(readNested()?.entries.map((e) => e.pid)).toEqual([300]);
    });

    it("stamps the current boot epoch", async () => {
      const ledger = new TerminalLineageLedger(filePath);
      const census = new FakeCensus([
        { pid: 10, ppid: 1 },
        { pid: 100, ppid: 10 },
        { pid: 300, ppid: 100 },
      ]);
      ledger.registerRoot(100);
      ledger.reconcile(census);
      await flush();
      census.set([
        { pid: 10, ppid: 1 },
        { pid: 100, ppid: 10 },
        { pid: 300, ppid: 1 },
      ]);
      ledger.reconcile(census);

      const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
      expect(Math.abs(raw.bootEpochSec - currentBootEpochSec())).toBeLessThanOrEqual(5);
      expect(raw.version).toBe(1);
    });
  });

  describe("lineageFilePath", () => {
    it("keeps the default shard on the unsuffixed name", () => {
      expect(lineageFilePath("/data")).toBe(path.join("/data", "pty-lineage.json"));
      expect(lineageFilePath("/data", "daintree-pty-host")).toBe(
        path.join("/data", "pty-lineage.json")
      );
    });

    it("gives each named shard its own file", () => {
      expect(lineageFilePath("/data", "daintree-pty-host:proj-abc123")).toBe(
        path.join("/data", "pty-lineage-proj-abc123.json")
      );
    });
  });

  describe("claimShardLineageFile", () => {
    it("renames the live file out of the way", () => {
      fs.writeFileSync(filePath, "{}");
      const claimed = claimShardLineageFile(tmpDir);
      expect(claimed).toMatch(/pty-lineage\.json\.reaping-/);
      expect(fs.existsSync(filePath)).toBe(false);
      expect(fs.existsSync(claimed as string)).toBe(true);
    });

    it("never destroys an earlier interrupted claim", () => {
      // An existing claim is another host's unreaped survivor list. Overwriting
      // it would discard the only record of those processes.
      // Exactly the destination the old fixed-name implementation deleted.
      fs.writeFileSync(`${filePath}.reaping`, '{"earlier":true}');
      fs.writeFileSync(filePath, "{}");

      const claimed = claimShardLineageFile(tmpDir);

      expect(fs.existsSync(`${filePath}.reaping`)).toBe(true);
      expect(claimed).not.toBe(`${filePath}.reaping`);
    });

    it("returns null when there is nothing to claim", () => {
      expect(claimShardLineageFile(tmpDir)).toBeNull();
    });
  });

  describe("closed survivors", () => {
    const origin = {
      kind: "terminal" as const,
      id: "term-1",
      projectId: "proj-1",
      title: "npm run dev",
      spawnedAt: 1234,
    };

    async function trackedUnder(ledger: TerminalLineageLedger, census: FakeCensus) {
      ledger.registerRoot(100, origin);
      ledger.reconcile(census);
      await flush();
    }

    it("reports a descendant still running after its root closed, with the root's origin", async () => {
      const ledger = new TerminalLineageLedger(null);
      const census = new FakeCensus([
        { pid: 100, ppid: 10 },
        { pid: ORPHAN_PID, ppid: 100 },
      ]);
      await trackedUnder(ledger, census);

      const closedAt = Date.now();
      ledger.markRootClosing(100);
      census.set([{ pid: ORPHAN_PID, ppid: 1 }]);
      ledger.reconcile(census);
      await flush();

      const survivors = ledger.getClosedSurvivors(10_000, closedAt + 10_000 + 1_000);
      expect(survivors).toEqual([
        expect.objectContaining({
          pid: ORPHAN_PID,
          startTime: startTimeFor(ORPHAN_PID),
          rootPid: 100,
          origin,
        }),
      ]);
      expect(survivors[0].closedAtMs).toBeGreaterThanOrEqual(closedAt);
    });

    it("holds back survivors while teardown is still inside its grace window", async () => {
      const ledger = new TerminalLineageLedger(null);
      const census = new FakeCensus([
        { pid: 100, ppid: 10 },
        { pid: ORPHAN_PID, ppid: 100 },
      ]);
      await trackedUnder(ledger, census);

      ledger.markRootClosing(100);
      expect(ledger.getClosedSurvivors(10_000, Date.now())).toEqual([]);
    });

    it("never reports descendants of a root that is still active", async () => {
      const ledger = new TerminalLineageLedger(null);
      const census = new FakeCensus([
        { pid: 100, ppid: 10 },
        { pid: ORPHAN_PID, ppid: 100 },
      ]);
      await trackedUnder(ledger, census);

      expect(ledger.getClosedSurvivors(0, Date.now() + 60_000)).toEqual([]);
    });

    it("dates a root the census saw vanish without a teardown", async () => {
      const ledger = new TerminalLineageLedger(null);
      const census = new FakeCensus([
        { pid: 100, ppid: 10 },
        { pid: ORPHAN_PID, ppid: 100 },
      ]);
      await trackedUnder(ledger, census);

      census.set([{ pid: ORPHAN_PID, ppid: 1 }]);
      ledger.reconcile(census);
      await flush();

      const survivors = ledger.getClosedSurvivors(0);
      expect(survivors.map((s) => s.pid)).toEqual([ORPHAN_PID]);
      expect(survivors[0].origin).toEqual(origin);
    });

    it("stops reporting a survivor once the census no longer lists it", async () => {
      const ledger = new TerminalLineageLedger(null);
      const census = new FakeCensus([
        { pid: 100, ppid: 10 },
        { pid: ORPHAN_PID, ppid: 100 },
      ]);
      await trackedUnder(ledger, census);

      ledger.markRootClosing(100);
      census.set([]);
      ledger.reconcile(census);

      expect(ledger.getClosedSurvivors(0)).toEqual([]);
    });

    it.skipIf(isWindows)(
      "marks a closed descendant the probe sees exiting, and stops listing a zombie",
      async () => {
        const stats: Record<number, string> = {};
        mockExecFileAsync.mockImplementation(async (_file: string, args: string[]) => ({
          stdout: psOutputWithStat(readRequestedPids(args), stats),
          stderr: "",
        }));
        const ledger = new TerminalLineageLedger(null);
        const census = new FakeCensus([
          { pid: 100, ppid: 10 },
          { pid: ORPHAN_PID, ppid: 100 },
        ]);
        await trackedUnder(ledger, census);
        expect(ledger.getClosedSurvivors(0)).toEqual([]);

        ledger.markRootClosing(100);
        census.set([{ pid: ORPHAN_PID, ppid: 1 }]);
        ledger.reconcile(census);
        await flush();
        expect(ledger.getClosedSurvivors(0)[0]?.exiting).toBe(false);

        stats[ORPHAN_PID] = "UE";
        ledger.reconcile(census);
        await flush();
        expect(ledger.getClosedSurvivors(0)).toEqual([
          expect.objectContaining({ pid: ORPHAN_PID, exiting: true }),
        ]);

        stats[ORPHAN_PID] = "Z";
        ledger.reconcile(census);
        await flush();
        expect(ledger.getClosedSurvivors(0)).toEqual([]);
      }
    );

    it.skipIf(isWindows)(
      "re-checks a closed root's still-attached descendants for their exit state",
      async () => {
        const stats: Record<number, string> = {};
        mockExecFileAsync.mockImplementation(async (_file: string, args: string[]) => ({
          stdout: psOutputWithStat(readRequestedPids(args), stats),
          stderr: "",
        }));
        const ledger = new TerminalLineageLedger(null);
        // The shell is stuck too, so the descendant is never orphaned.
        const census = new FakeCensus([
          { pid: 100, ppid: 10 },
          { pid: ORPHAN_PID, ppid: 100 },
        ]);
        ledger.registerRoot(100, origin);
        ledger.reconcile(census);
        await flush();
        stats[ORPHAN_PID] = "UE";
        // Still active: an attached descendant is not re-asked.
        ledger.reconcile(census);
        await flush();
        ledger.markRootClosing(100);
        expect(ledger.getClosedSurvivors(0)[0]?.exiting).toBe(false);

        ledger.reconcile(census);
        await flush();

        expect(ledger.getClosedSurvivors(0)[0]?.exiting).toBe(true);
      }
    );

    it.skipIf(isWindows)(
      "reads Linux's traced-stop and macOS's unknown states without touching the start time",
      async () => {
        const stats: Record<number, string> = { [ORPHAN_PID]: "t" };
        mockExecFileAsync.mockImplementation(async (_file: string, args: string[]) => ({
          stdout: psOutputWithStat(readRequestedPids(args), stats),
          stderr: "",
        }));
        const ledger = new TerminalLineageLedger(null);
        const census = new FakeCensus([
          { pid: 100, ppid: 10 },
          { pid: ORPHAN_PID, ppid: 100 },
        ]);
        await trackedUnder(ledger, census);
        ledger.markRootClosing(100);
        stats[ORPHAN_PID] = "?E";
        ledger.reconcile(census);
        await flush();

        expect(ledger.getClosedSurvivors(0)).toEqual([
          expect.objectContaining({ startTime: startTimeFor(ORPHAN_PID), exiting: true }),
        ]);
      }
    );

    it.skipIf(isWindows)(
      "reads exit state in a probe of its own that never adopts, and drops an answer for an entry that changed",
      async () => {
        const CHILD_PID = ORPHAN_PID + 7;
        let release: () => void = () => {};
        let call = 0;
        mockExecFileAsync.mockImplementation(async (_file: string, args: string[]) => {
          const pids = readRequestedPids(args);
          call++;
          if (call === 1) {
            // The closed root's attached recheck: held while the tree changes.
            await new Promise<void>((resolve) => (release = resolve));
            return { stdout: psOutputWithStat(pids, { [ORPHAN_PID]: "UE" }), stderr: "" };
          }
          // The identification pass finds the detached PID gone, so it
          // authorizes nothing.
          throw Object.assign(new Error("exit 1"), { code: 1, stdout: "" });
        });
        const ledger = new TerminalLineageLedger(null);
        const census = new FakeCensus([
          { pid: 100, ppid: 10 },
          { pid: ORPHAN_PID, ppid: 100 },
        ]);
        ledger.registerRoot(100, origin);
        mockExecFileAsync.mockImplementationOnce(async (_file: string, args: string[]) => ({
          stdout: psOutputWithStat(readRequestedPids(args), {}),
          stderr: "",
        }));
        ledger.reconcile(census);
        await flush();
        ledger.markRootClosing(100);

        ledger.reconcile(census);
        census.set([
          { pid: ORPHAN_PID, ppid: 1 },
          { pid: CHILD_PID, ppid: ORPHAN_PID },
        ]);
        ledger.reconcile(census);
        await flush();
        const before = ledger.getTrackedCount();
        release();
        await flush();

        expect(ledger.getTrackedCount()).toBe(before);
        // It detached while the recheck was out: the identification pass owns
        // it now, and the older answer isn't applied over that.
        expect(ledger.getClosedSurvivors(0)[0]?.exiting).toBe(false);
      }
    );

    it("never brings a zombie back from an older exiting observation", async () => {
      const ledger = new TerminalLineageLedger(null);
      const census = new FakeCensus([
        { pid: 100, ppid: 10 },
        { pid: ORPHAN_PID, ppid: 100 },
      ]);
      await trackedUnder(ledger, census);
      ledger.markRootClosing(100);
      const identity = { pid: ORPHAN_PID, startTime: startTimeFor(ORPHAN_PID) };

      ledger.noteExitStates([{ ...identity, exitState: "zombie" }]);
      ledger.noteExitStates([{ ...identity, exitState: "exiting" }]);

      expect(ledger.getClosedSurvivors(0)).toEqual([]);
    });

    it("records an exit state a reap observed only for the identity it verified", async () => {
      const ledger = new TerminalLineageLedger(null);
      const census = new FakeCensus([
        { pid: 100, ppid: 10 },
        { pid: ORPHAN_PID, ppid: 100 },
      ]);
      await trackedUnder(ledger, census);
      ledger.markRootClosing(100);

      ledger.noteExitStates([{ pid: ORPHAN_PID, startTime: "someone else", exitState: "exiting" }]);
      expect(ledger.getClosedSurvivors(0)[0]?.exiting).toBe(false);

      ledger.noteExitStates([
        { pid: ORPHAN_PID, startTime: startTimeFor(ORPHAN_PID), exitState: "exiting" },
      ]);
      expect(ledger.getClosedSurvivors(0)[0]?.exiting).toBe(true);
    });

    it("reports a root registered without an origin as having none", async () => {
      const ledger = new TerminalLineageLedger(null);
      const census = new FakeCensus([
        { pid: 100, ppid: 10 },
        { pid: ORPHAN_PID, ppid: 100 },
      ]);
      ledger.registerRoot(100);
      ledger.reconcile(census);
      await flush();
      ledger.markRootClosing(100);

      expect(ledger.getClosedSurvivors(0)[0]?.origin).toBeNull();
    });
  });

  describe("reapLineageEntries", () => {
    let killSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    });

    const entry = () => ({ pid: ORPHAN_PID, startTime: startTimeFor(ORPHAN_PID), rootPid: 100 });

    it.skipIf(isWindows)(
      "counts a process the post-SIGTERM check no longer lists as ended",
      async () => {
        mockExecFileAsync
          .mockImplementationOnce(async () => ({ stdout: psOutput([ORPHAN_PID]), stderr: "" }))
          .mockImplementationOnce(async () => {
            // `ps` exits 1 when none of the requested PIDs exist: a real answer.
            throw Object.assign(new Error("exit 1"), { code: 1, stdout: "" });
          });

        const outcome = await reapLineageEntries([entry()]);

        expect(outcome).toEqual({
          survivors: [],
          found: 1,
          ended: 1,
          stillRunning: 0,
          exiting: 0,
          unchecked: 0,
          exitingEntries: [],
        });
        expect(killSpy).toHaveBeenCalledWith(ORPHAN_PID, "SIGTERM");
        expect(killSpy).not.toHaveBeenCalledWith(ORPHAN_PID, "SIGKILL");
      }
    );

    it.skipIf(isWindows)(
      "reports what the OS shows after SIGKILL, not that it was sent",
      async () => {
        // Every probe still lists the process under its recorded identity.
        const outcome = await reapLineageEntries([entry()]);

        expect(killSpy).toHaveBeenCalledWith(ORPHAN_PID, "SIGKILL");
        expect(outcome.found).toBe(1);
        expect(outcome.stillRunning).toBe(1);
        expect(outcome.ended).toBe(0);
        // Still there, so it stays recorded for the next attempt.
        expect(outcome.survivors).toEqual([entry()]);
      }
    );

    it("never signals and reports unchecked when the probe itself cannot run", async () => {
      mockExecFileAsync.mockImplementation(async () => {
        throw Object.assign(new Error("spawn ps ENOENT"), { code: "ENOENT" });
      });

      const outcome = await reapLineageEntries([entry()]);

      expect(outcome).toEqual({
        survivors: [entry()],
        found: 0,
        ended: 0,
        stillRunning: 0,
        exiting: 0,
        unchecked: 1,
        exitingEntries: [],
      });
      expect(killSpy).not.toHaveBeenCalled();
      expect(mockExecFileAsync).not.toHaveBeenCalledWith(
        "taskkill",
        expect.anything(),
        expect.anything()
      );
      expect(mockTreeKill).not.toHaveBeenCalled();
    });

    it("never signals a recorded PID now held under another start time", async () => {
      const outcome = await reapLineageEntries([
        { pid: ORPHAN_PID, startTime: "some other process", rootPid: 100 },
      ]);

      expect(outcome).toEqual({
        survivors: [],
        found: 0,
        ended: 0,
        stillRunning: 0,
        exiting: 0,
        unchecked: 0,
        exitingEntries: [],
      });
      expect(killSpy).not.toHaveBeenCalled();
      expect(mockExecFileAsync).not.toHaveBeenCalledWith(
        "taskkill",
        expect.anything(),
        expect.anything()
      );
      expect(mockTreeKill).not.toHaveBeenCalled();
    });
  });

  describe("reapLineageEntries with exit states", () => {
    let killSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    });

    const entry = () => ({ pid: ORPHAN_PID, startTime: startTimeFor(ORPHAN_PID), rootPid: 100 });

    it.skipIf(isWindows)(
      "never signals a process already exiting, and counts it as exiting",
      async () => {
        mockExecFileAsync.mockImplementation(async (_file: string, args: string[]) => ({
          stdout: psOutputWithStat(readRequestedPids(args), { [ORPHAN_PID]: "UE" }),
          stderr: "",
        }));

        const outcome = await reapLineageEntries([entry()]);

        expect(outcome).toEqual({
          survivors: [entry()],
          found: 1,
          ended: 0,
          stillRunning: 0,
          exiting: 1,
          unchecked: 0,
          exitingEntries: [entry()],
        });
        expect(killSpy).not.toHaveBeenCalled();
      }
    );

    it.skipIf(isWindows)(
      "counts a process stuck exiting after SIGKILL as exiting, not still running",
      async () => {
        let probes = 0;
        mockExecFileAsync.mockImplementation(async (_file: string, args: string[]) => {
          probes++;
          return {
            stdout: psOutputWithStat(readRequestedPids(args), {
              [ORPHAN_PID]: probes >= 3 ? "UE" : "S",
            }),
            stderr: "",
          };
        });

        const outcome = await reapLineageEntries([entry()]);

        expect(killSpy).toHaveBeenCalledWith(ORPHAN_PID, "SIGKILL");
        expect(outcome).toMatchObject({ found: 1, ended: 0, stillRunning: 0, exiting: 1 });
        expect(outcome.exitingEntries).toEqual([entry()]);
      }
    );

    it.skipIf(isWindows)("counts a zombie as ended without signalling it", async () => {
      mockExecFileAsync.mockImplementation(async (_file: string, args: string[]) => ({
        stdout: psOutputWithStat(readRequestedPids(args), { [ORPHAN_PID]: "Z" }),
        stderr: "",
      }));

      const outcome = await reapLineageEntries([entry()]);

      expect(outcome).toMatchObject({ found: 1, ended: 1, stillRunning: 0, exiting: 0 });
      expect(outcome.survivors).toEqual([]);
      expect(killSpy).not.toHaveBeenCalled();
    });

    it.skipIf(isWindows)("never lends a reused PID's exiting state to the record", async () => {
      mockExecFileAsync.mockImplementation(async (_file: string, args: string[]) => ({
        stdout: psOutputWithStat(readRequestedPids(args), { [ORPHAN_PID]: "UE" }),
        stderr: "",
      }));

      const outcome = await reapLineageEntries([
        { pid: ORPHAN_PID, startTime: "some other process", rootPid: 100 },
      ]);

      expect(outcome).toMatchObject({ found: 0, exiting: 0, exitingEntries: [] });
    });
  });

  describe("reapLineageEntries on Windows", () => {
    const original = Object.getOwnPropertyDescriptor(process, "platform")!;
    const OTHER_PID = (() => {
      let pid = ORPHAN_PID + 1;
      while (pid === process.pid || pid === process.ppid) pid += 1;
      return pid;
    })();
    const created = (pid: number) => `2026-01-01T00:00:0${pid % 10}.0000000+00:00`;
    let killSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      Object.defineProperty(process, "platform", { value: "win32", configurable: true });
      killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    });

    afterEach(() => {
      Object.defineProperty(process, "platform", original);
    });

    it("ends every confirmed entry in one verified run, identity attached, never by taskkill", async () => {
      const live = new Set([ORPHAN_PID, OTHER_PID]);
      mockExecFileAsync.mockImplementation(async (_file: string, args: string[]) => {
        const script = args[args.length - 1];
        const listed = [...script.matchAll(/ProcessId=(\d+)/g)]
          .map((m) => Number(m[1]))
          .filter((pid) => live.has(pid));
        return { stdout: listed.map((pid) => `${pid} ${created(pid)}`).join("\r\n"), stderr: "" };
      });
      mockTreeKill.mockImplementation(async (targets: Array<{ pid: number }>) => {
        for (const target of targets) live.delete(target.pid);
        return [];
      });
      const entries = [ORPHAN_PID, OTHER_PID].map((pid) => ({
        pid,
        startTime: created(pid),
        rootPid: 100,
      }));

      const outcome = await reapLineageEntries(entries, { windowsTree: false });

      expect(mockTreeKill).toHaveBeenCalledTimes(1);
      expect(mockTreeKill).toHaveBeenCalledWith(
        entries.map(({ pid, startTime }) => ({ pid, startTime, tree: false })),
        { timeoutMs: 3000 }
      );
      expect(mockExecFileAsync).not.toHaveBeenCalledWith(
        "taskkill",
        expect.anything(),
        expect.anything()
      );
      expect(killSpy).not.toHaveBeenCalled();
      expect(outcome).toMatchObject({ found: 2, ended: 2, stillRunning: 0, survivors: [] });
    });
  });

  describe("lineage reap report", () => {
    beforeEach(() => {
      resetLineageReapReportForTests();
      vi.spyOn(process, "kill").mockImplementation(() => true);
    });

    afterEach(() => {
      resetLineageReapReportForTests();
    });

    function writeLedgerFile(entries: Array<{ pid: number; startTime: string; rootPid: number }>) {
      fs.writeFileSync(
        filePath,
        JSON.stringify({
          version: 1,
          bootEpochSec: currentBootEpochSec(),
          owner: "daintree-pty-host",
          updatedAt: Date.now(),
          entries,
        })
      );
    }

    it("stays empty when a launch finds nothing to clean up", async () => {
      writeLedgerFile([{ pid: ORPHAN_PID, startTime: "a recycled pid", rootPid: 100 }]);

      await reapPersistedLineages(tmpDir);

      expect(getLineageReapReport()).toBeNull();
    });

    it("records what the launch cleanup found and could not check", async () => {
      mockExecFileAsync.mockImplementation(async () => {
        throw Object.assign(new Error("blocked"), { code: "EPERM" });
      });
      writeLedgerFile([{ pid: ORPHAN_PID, startTime: startTimeFor(ORPHAN_PID), rootPid: 100 }]);

      await reapPersistedLineages(tmpDir);

      expect(getLineageReapReport()).toEqual(
        expect.objectContaining({ found: 0, ended: 0, stillRunning: 0, unchecked: 1 })
      );
    });
  });

  describe("reapPersistedLineages", () => {
    let killSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      // A SIGKILLed (or taskkilled) process stops being listed, so the
      // post-kill check observes it gone — as the OS would show it.
      const killed = new Set<number>();
      killSpy = vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: string) => {
        if (signal === "SIGKILL") killed.add(pid);
        return true;
      }) as typeof process.kill);
      mockTreeKill.mockImplementation(async (targets: Array<{ pid: number }>) => {
        for (const target of targets) killed.add(target.pid);
        return [];
      });
      mockExecFileAsync.mockImplementation(async (file: string, args: string[]) => {
        if (file === "taskkill") {
          killed.add(Number(args[args.length - 1]));
          return { stdout: "", stderr: "" };
        }
        const pids = readRequestedPids(args).filter((pid) => !killed.has(pid));
        if (pids.length === 0) throw Object.assign(new Error("exit 1"), { code: 1, stdout: "" });
        return { stdout: psOutput(pids), stderr: "" };
      });
    });

    /** The single lineage file the sweep left behind, whatever its name. */
    function readRetained(): {
      path: string;
      attempts?: number;
      entries: Array<{ pid: number }>;
    } | null {
      const names = fs.readdirSync(tmpDir).filter((n) => n.startsWith("pty-lineage"));
      if (names.length !== 1) return null;
      const retainedPath = path.join(tmpDir, names[0]);
      return { path: retainedPath, ...JSON.parse(fs.readFileSync(retainedPath, "utf8")) };
    }

    function writeLedger(
      entries: Array<{ pid: number; startTime: string; rootPid: number }>,
      overrides: Record<string, unknown> = {}
    ): void {
      fs.writeFileSync(
        filePath,
        JSON.stringify({
          version: 1,
          bootEpochSec: currentBootEpochSec(),
          owner: "daintree-pty-host",
          updatedAt: Date.now(),
          entries,
          ...overrides,
        })
      );
    }

    it("kills entries whose start time still matches", async () => {
      writeLedger([{ pid: ORPHAN_PID, startTime: startTimeFor(ORPHAN_PID), rootPid: 100 }]);

      await reapPersistedLineages(tmpDir);

      if (isWindows) {
        expect(mockTreeKill).toHaveBeenCalledWith(
          [{ pid: ORPHAN_PID, startTime: startTimeFor(ORPHAN_PID), tree: true }],
          { timeoutMs: 3000 }
        );
      } else {
        expect(killSpy).toHaveBeenCalledWith(ORPHAN_PID, "SIGTERM");
        expect(killSpy).toHaveBeenCalledWith(ORPHAN_PID, "SIGKILL");
      }
      expect(fs.existsSync(filePath)).toBe(false);
    });

    it("reaps a crashed host's still-attached background job", async () => {
      // A `cmd &` job is never orphaned while its shell lives, and the crash
      // path's group kill of the shell misses its separate group, so the
      // ledger has to have recorded it before the host died (#13166).
      const ledger = new TerminalLineageLedger(filePath);
      ledger.registerRoot(100);
      ledger.reconcile(
        new FakeCensus([
          { pid: 10, ppid: 1 },
          { pid: 100, ppid: 10 },
          { pid: ORPHAN_PID, ppid: 100 },
        ])
      );
      await flush();
      ledger.dispose();

      const claimed = claimShardLineageFile(tmpDir);
      expect(claimed).not.toBeNull();
      await reapClaimedLineageFile(claimed!);

      if (isWindows) {
        expect(mockTreeKill).toHaveBeenCalledWith(
          [{ pid: ORPHAN_PID, startTime: startTimeFor(ORPHAN_PID), tree: true }],
          { timeoutMs: 3000 }
        );
      } else {
        expect(killSpy).toHaveBeenCalledWith(ORPHAN_PID, "SIGTERM");
        expect(killSpy).toHaveBeenCalledWith(ORPHAN_PID, "SIGKILL");
      }
      expect(fs.readdirSync(tmpDir).filter((n) => n.startsWith("pty-lineage"))).toEqual([]);
    });

    it("never signals a PID whose start time no longer matches", async () => {
      writeLedger([{ pid: ORPHAN_PID, startTime: "a-different-boot-of-this-pid", rootPid: 100 }]);

      await reapPersistedLineages(tmpDir);

      expect(killSpy).not.toHaveBeenCalled();
      expect(mockExecFileAsync).not.toHaveBeenCalledWith(
        "taskkill",
        expect.anything(),
        expect.anything()
      );
      expect(mockTreeKill).not.toHaveBeenCalled();
      expect(fs.existsSync(filePath)).toBe(false);
    });

    it("discards the whole ledger when the boot epoch does not match", async () => {
      writeLedger([{ pid: ORPHAN_PID, startTime: startTimeFor(ORPHAN_PID), rootPid: 100 }], {
        bootEpochSec: currentBootEpochSec() - 100_000,
      });

      await reapPersistedLineages(tmpDir);

      expect(killSpy).not.toHaveBeenCalled();
      expect(mockExecFileAsync).not.toHaveBeenCalledWith(
        "taskkill",
        expect.anything(),
        expect.anything()
      );
      expect(mockTreeKill).not.toHaveBeenCalled();
      expect(fs.existsSync(filePath)).toBe(false);
    });

    it("refuses to signal init, itself, or its parent", async () => {
      writeLedger([
        { pid: 1, startTime: startTimeFor(1), rootPid: 100 },
        { pid: process.pid, startTime: startTimeFor(process.pid), rootPid: 100 },
        { pid: process.ppid, startTime: startTimeFor(process.ppid), rootPid: 100 },
      ]);

      await reapPersistedLineages(tmpDir);

      expect(killSpy).not.toHaveBeenCalled();
      expect(mockExecFileAsync).not.toHaveBeenCalledWith(
        "taskkill",
        expect.anything(),
        expect.anything()
      );
      expect(mockTreeKill).not.toHaveBeenCalled();
    });

    it("ignores a ledger written by a future schema version", async () => {
      writeLedger([{ pid: ORPHAN_PID, startTime: startTimeFor(ORPHAN_PID), rootPid: 100 }], {
        version: 99,
      });

      await reapPersistedLineages(tmpDir);

      expect(killSpy).not.toHaveBeenCalled();
      expect(fs.existsSync(filePath)).toBe(false);
    });

    it("ignores a corrupt ledger without throwing", async () => {
      fs.writeFileSync(filePath, "{ not json");

      await expect(reapPersistedLineages(tmpDir)).resolves.toBeUndefined();

      expect(killSpy).not.toHaveBeenCalled();
      expect(fs.existsSync(filePath)).toBe(false);
    });

    it("picks up an interrupted reap claim", async () => {
      writeLedger([{ pid: ORPHAN_PID, startTime: startTimeFor(ORPHAN_PID), rootPid: 100 }]);
      fs.renameSync(filePath, `${filePath}.reaping`);

      await reapPersistedLineages(tmpDir);

      if (!isWindows) {
        expect(killSpy).toHaveBeenCalledWith(ORPHAN_PID, "SIGTERM");
      }
      expect(fs.existsSync(`${filePath}.reaping`)).toBe(false);
    });

    it("keeps the ledger when the probe could not run at all", async () => {
      // A blocked `ps` makes "already gone" and "cannot tell" look identical.
      // Deleting here would discard the only record of a live survivor.
      mockExecFileAsync.mockRejectedValue(
        Object.assign(new Error("spawn ps EPERM"), { code: "EPERM" })
      );
      writeLedger([{ pid: ORPHAN_PID, startTime: startTimeFor(ORPHAN_PID), rootPid: 100 }]);

      await reapPersistedLineages(tmpDir);

      expect(killSpy).not.toHaveBeenCalled();
      const retained = readRetained();
      expect(retained?.attempts).toBe(1);
      expect(retained?.entries.map((e) => e.pid)).toEqual([ORPHAN_PID]);
    });

    it("keeps the retained survivor list durable", async () => {
      // Unlike the live ledger, this rewrite runs once per launch in Main and
      // is the only record of processes a reap could not settle.
      mockExecFileAsync.mockRejectedValue(
        Object.assign(new Error("spawn ps EPERM"), { code: "EPERM" })
      );
      writeLedger([{ pid: ORPHAN_PID, startTime: startTimeFor(ORPHAN_PID), rootPid: 100 }]);

      await reapPersistedLineages(tmpDir);

      expect(readRetained()?.attempts).toBe(1);
      expect(atomicWriteTap).toHaveBeenCalledTimes(1);
      expect(atomicWriteTap.mock.calls[0]?.[3]?.durable).not.toBe(false);
    });

    it("keeps a retained survivor list off the path a new host will write", async () => {
      // The retry file used to be rewritten in place. The pty-host forked
      // moments later builds its own ledger at that same path, and its first
      // reconcile with no orphans unlinks it — so the bounded-attempt path
      // never survived a single terminal spawn.
      mockExecFileAsync.mockRejectedValue(
        Object.assign(new Error("spawn ps EPERM"), { code: "EPERM" })
      );
      writeLedger([{ pid: ORPHAN_PID, startTime: startTimeFor(ORPHAN_PID), rootPid: 100 }]);

      await reapPersistedLineages(tmpDir);
      expect(fs.existsSync(filePath)).toBe(false);

      const ledger = new TerminalLineageLedger(filePath);
      ledger.registerRoot(100);
      ledger.reconcile(new FakeCensus([{ pid: 10, ppid: 1 }]));
      await flush();

      expect(readRetained()?.entries.map((e) => e.pid)).toEqual([ORPHAN_PID]);
    });

    it("gives up on an unresolvable ledger after a bounded number of launches", async () => {
      mockExecFileAsync.mockRejectedValue(
        Object.assign(new Error("spawn ps EPERM"), { code: "EPERM" })
      );
      writeLedger([{ pid: ORPHAN_PID, startTime: startTimeFor(ORPHAN_PID), rootPid: 100 }], {
        attempts: 2,
      });

      await reapPersistedLineages(tmpDir);

      // Retrying forever would leak the file just as surely as deleting early.
      expect(fs.existsSync(filePath)).toBe(false);
      expect(fs.readdirSync(tmpDir).filter((n) => n.startsWith("pty-lineage"))).toEqual([]);
    });

    it("deletes the ledger when the probe genuinely reports the PID gone", async () => {
      // Real `ps -p` rejects with exit status 1 and empty stdout when none of
      // the requested PIDs exist. The probe ran and gave an answer, so this is
      // evidence of absence, not ambiguity.
      mockExecFileAsync.mockImplementation(async () => {
        throw Object.assign(new Error("Command failed: ps"), { code: 1, stdout: "" });
      });
      writeLedger([{ pid: ORPHAN_PID, startTime: startTimeFor(ORPHAN_PID), rootPid: 100 }]);

      await reapPersistedLineages(tmpDir);

      expect(killSpy).not.toHaveBeenCalled();
      expect(fs.existsSync(filePath)).toBe(false);
    });

    it("is a no-op when the directory holds no ledgers", async () => {
      await expect(reapPersistedLineages(tmpDir)).resolves.toBeUndefined();
      expect(killSpy).not.toHaveBeenCalled();
    });
  });

  describe("teardown probe window", () => {
    it("shares one budget across every sync probe until it is released", () => {
      // Host teardown disposes N terminals on one thread inside an ~1s window,
      // and each disposal can run two verification passes. A per-invocation
      // budget would let the first few claim the whole window.
      beginTeardownProbeWindow(0);
      expect(probeStartTimesSync([111]).size).toBe(0);
      expect(probeStartTimesSync([222]).size).toBe(0);
      expect(mockSpawnSync).not.toHaveBeenCalled();

      endTeardownProbeWindow();
      mockSpawnSync.mockImplementation((_file: string, args: string[]) => ({
        status: 0,
        stdout: psOutput(readRequestedPids(args)),
      }));

      expect(probeStartTimesSync([111]).get(111)).toBe(startTimeFor(111));
    });
  });

  describe("probeStartTimes", () => {
    it("parses one entry per requested PID", async () => {
      const result = await probeStartTimes([111, 222]);
      expect(result.get(111)).toBe(startTimeFor(111));
      expect(result.get(222)).toBe(startTimeFor(222));
    });

    it("returns an empty map for no PIDs without spawning anything", async () => {
      const result = await probeStartTimes([]);
      expect(result.size).toBe(0);
      expect(mockExecFileAsync).not.toHaveBeenCalled();
    });

    it("still harvests stdout when ps exits non-zero (all PIDs gone)", async () => {
      const err = Object.assign(new Error("Command failed"), { stdout: psOutput([333]) });
      mockExecFileAsync.mockRejectedValue(err);

      const result = await probeStartTimes([333, 444]);

      expect(result.get(333)).toBe(startTimeFor(333));
      expect(result.has(444)).toBe(false);
    });
  });
  describe.skipIf(isWindows)("kill census", () => {
    function censusOutput(rows: Array<[number, number]>): string {
      return (
        rows.map(([pid, ppid]) => `  ${pid}  ${ppid} ${startTimeFor(pid)}`).join("\n") +
        `\n  ${process.pid}     1 ${startTimeFor(process.pid)}\n`
      );
    }

    it("parses ancestry and identity from one table", () => {
      const census = parseKillCensus(
        censusOutput([
          [100, 1],
          [200, 100],
          [300, 100],
          [400, 200],
        ])
      );

      expect(census).not.toBeNull();
      expect(census!.childrenOf(100)).toEqual([200, 300]);
      expect(census!.childrenOf(200)).toEqual([400]);
      expect(census!.childrenOf(400)).toEqual([]);
      // Same string the per-PID probe records, so ledger identities compare equal.
      expect(census!.startTimeOf(400)).toBe(startTimeFor(400));
      expect(census!.startTimeOf(999)).toBeUndefined();
    });

    it("rejects a table that is missing our own row as truncated", () => {
      expect(parseKillCensus(`  100     1 ${startTimeFor(100)}\n`)).toBeNull();
      expect(parseKillCensus("")).toBeNull();
    });

    it("ignores malformed lines and duplicate rows", () => {
      const census = parseKillCensus(
        `garbage\n  100 1\n  200   1 ${startTimeFor(200)}\n  200   5 Mon Feb  2 00:00:00 2026\n` +
          `  ${process.pid} 1 ${startTimeFor(process.pid)}\n`
      );

      expect(census!.startTimeOf(100)).toBeUndefined();
      expect(census!.startTimeOf(200)).toBe(startTimeFor(200));
      expect(census!.childrenOf(5)).toEqual([]);
    });

    it("reads pid, ppid and lstart only, bounded and pinned to UTC", () => {
      mockSpawnSync.mockImplementation(() => ({ status: 0, stdout: censusOutput([[100, 1]]) }));

      expect(takeKillCensusSync()?.startTimeOf(100)).toBe(startTimeFor(100));
      const [file, args, opts] = mockSpawnSync.mock.calls[0] as [
        string,
        string[],
        { timeout: number; env: Record<string, string>; killSignal: string },
      ];
      expect(file).toBe("ps");
      expect(args).toEqual(["-A", "-o", "pid=,ppid=,lstart="]);
      expect(opts.timeout).toBeLessThanOrEqual(1000);
      expect(opts.env.TZ).toBe("UTC");
      expect(opts.killSignal).toBe("SIGKILL");
    });

    it("returns null when ps fails, times out, or exits non-zero", () => {
      mockSpawnSync.mockImplementation(() => ({ status: null, error: new Error("ETIMEDOUT") }));
      expect(takeKillCensusSync()).toBeNull();
      mockSpawnSync.mockImplementation(() => ({ status: 1, stdout: censusOutput([[100, 1]]) }));
      expect(takeKillCensusSync()).toBeNull();
      mockSpawnSync.mockImplementation(() => {
        throw new Error("spawn failed");
      });
      expect(takeKillCensusSync()).toBeNull();
    });

    it("spends nothing once the teardown budget is exhausted", () => {
      beginTeardownProbeWindow(0);
      expect(takeKillCensusSync()).toBeNull();
      expect(mockSpawnSync).not.toHaveBeenCalled();
    });

    it("verifies ledger orphans against the census without a second probe", async () => {
      mockSpawnSync.mockImplementation((_file: string, args: string[]) => ({
        status: 0,
        stdout: psOutput(readRequestedPids(args)),
      }));
      const ledger = new TerminalLineageLedger(null);
      const tree = new FakeCensus([
        { pid: 100, ppid: 10 },
        { pid: 200, ppid: 100 },
        { pid: 300, ppid: 100 },
      ]);
      ledger.registerRoot(100);
      ledger.reconcile(tree);
      await flush();
      ledger.reconcile(tree);
      mockSpawnSync.mockClear();

      // 200 is alive with its recorded identity; 300's PID now belongs to a
      // different process; nothing else is listed.
      const census = parseKillCensus(
        `  200   1 ${startTimeFor(200)}\n  300   1 Mon Feb  2 00:00:00 2026\n` +
          `  ${process.pid} 1 ${startTimeFor(process.pid)}\n`
      );

      expect(ledger.getVerifiedOrphanPids(100, [], census)).toEqual([200]);
      expect(mockSpawnSync).not.toHaveBeenCalled();
    });
  });
});
