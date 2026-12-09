import { afterEach, describe, expect, it, vi } from "vitest";
import type { IPty } from "node-pty";
import { TerminalProcess } from "../TerminalProcess.js";
import type { SpawnContext } from "../terminalSpawn.js";
import { getEffectiveAgentConfig } from "../../../../shared/config/agentRegistry.js";

vi.mock("node-pty", () => ({ spawn: vi.fn() }));

let feedPty: ((data: string) => void) | null = null;
const terminals: TerminalProcess[] = [];

function createMockPty(): IPty {
  const pty: Partial<IPty> = {
    pid: 123,
    cols: 80,
    rows: 24,
    write: () => {},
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

function createTerminal(launchAgentId?: string) {
  const ctx: SpawnContext = { shell: "/bin/zsh", args: ["-l"], env: {} };
  const onObservedTitle = vi.fn<(id: string, title: string) => void>();
  const transitionState = vi.fn();
  const proc = new TerminalProcess(
    "t1",
    { cwd: process.cwd(), cols: 80, rows: 24, kind: "terminal", projectId: "p1", launchAgentId },
    { emitData: () => {}, onExit: () => {}, onObservedTitle },
    {
      agentStateService: { handleActivityState: () => {}, transitionState } as never,
      ptyPool: null,
      processTreeCache: null,
    },
    ctx,
    createMockPty()
  );
  terminals.push(proc);
  return { proc, onObservedTitle, transitionState };
}

describe("TerminalProcess agent titles (#18369)", () => {
  afterEach(() => {
    vi.spyOn(process, "kill").mockImplementation(() => true);
    for (const proc of terminals.splice(0)) proc.dispose();
    vi.restoreAllMocks();
    feedPty = null;
  });

  it("labels the run and reports title state from the output, with no view parsing it", async () => {
    const working = getEffectiveAgentConfig("gemini")!.detection!.titleStatePatterns!.working[0];
    const { proc, onObservedTitle, transitionState } = createTerminal("gemini");

    feedPty!(`\x1b]0;${working} Reading`);
    feedPty!(" files\x07");

    await vi.waitFor(() =>
      expect(onObservedTitle).toHaveBeenCalledWith("t1", `${working} Reading files`)
    );
    expect(proc.getInfo().lastObservedTitle).toBe(`${working} Reading files`);
    expect(transitionState).toHaveBeenCalledWith(proc.getInfo(), { type: "busy" }, "title", 0.98);
  });

  it("observes nothing for a plain shell", async () => {
    const { proc, onObservedTitle, transitionState } = createTerminal();

    feedPty!("\x1b]2;~/repo — zsh\x07");
    await proc.getSerializedStateAsync();
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(onObservedTitle).not.toHaveBeenCalled();
    expect(transitionState).not.toHaveBeenCalled();
    expect(proc.getInfo().lastObservedTitle).toBeUndefined();
  });
});
