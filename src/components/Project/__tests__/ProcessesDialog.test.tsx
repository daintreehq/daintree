// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type {
  ProcessInventoryClosedProcess,
  ProcessInventorySnapshot,
  ProcessInventoryTerminal,
} from "@shared/types/processes";

vi.mock("@/clients/processesClient", () => ({
  processesClient: { getSnapshot: vi.fn(), killClosedTerminalProcesses: vi.fn() },
}));

vi.mock("@/clients/terminalClient", () => ({
  terminalClient: { kill: vi.fn() },
}));

vi.mock("@/clients/systemClient", () => ({
  systemClient: { getMemorySnapshot: vi.fn() },
}));

import { processesClient } from "@/clients/processesClient";
import { terminalClient } from "@/clients/terminalClient";
import { systemClient } from "@/clients/systemClient";
import { primeRadix } from "@/components/ui/radix-loader";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ProcessesDialog } from "../ProcessesDialog";
import type { ProcessesReading, ProcessesSource } from "../processesSource";

const mockGetSnapshot = vi.mocked(processesClient.getSnapshot);
const mockKillClosed = vi.mocked(processesClient.killClosedTerminalProcesses);
const mockKill = vi.mocked(terminalClient.kill);
const mockGetMemorySnapshot = vi.mocked(systemClient.getMemorySnapshot);
const mockStop = vi.fn();
const mockGetAllSessions = vi.fn();
const mockGetInfo = vi.fn();

beforeAll(async () => {
  await primeRadix();
});

function terminal(
  id: string,
  extra: Partial<ProcessInventoryTerminal> = {}
): ProcessInventoryTerminal {
  return {
    id,
    projectId: "p1",
    projectName: "Cedar",
    cwd: "/",
    isAssistantTerminal: false,
    spawnedAt: 1,
    isTrashed: false,
    rootPid: 100,
    sample: {
      cpuPercent: 4,
      memoryKb: 300 * 1024,
      processCount: 3,
      members: [{ pid: 100, comm: "node", cpuPercent: 4, memoryKb: 300 * 1024 }],
    },
    ...extra,
  };
}

function snapshot(extra: Partial<ProcessInventorySnapshot> = {}): ProcessInventorySnapshot {
  return {
    terminals: [],
    closedTerminalProcesses: [],
    cleanup: null,
    plugins: [],
    complete: true,
    samplesAvailable: true,
    sampledAt: Date.now(),
    ...extra,
  };
}

/** One fixed close time, so every fixture process belongs to the same incarnation. */
const CLOSED_AT = Date.now() - 120_000;

function closed(
  pid: number,
  extra: Partial<ProcessInventoryClosedProcess> = {}
): ProcessInventoryClosedProcess {
  return {
    pid,
    startTime: `start-${pid}`,
    comm: "node",
    memoryKb: 512 * 1024,
    cpuPercent: 0,
    origin: { kind: "terminal", id: "t-old", projectId: "p1", title: "npm run dev", spawnedAt: 5 },
    closedAt: CLOSED_AT,
    projectName: "Cedar",
    ...extra,
  };
}

/** Opens a trigger's tooltip by pointing at and focusing it, and returns what it says. */
async function tooltipTextOf(trigger: HTMLElement): Promise<string | null> {
  await act(async () => {
    // Opening the dialog holds focus-driven tooltips back for a moment; a
    // pointer on the trigger is what ends that early.
    fireEvent.pointerEnter(trigger);
    fireEvent.focus(trigger);
  });
  // `hidden: true`: jsdom has no layout, so the popper wrapper stays hidden; the
  // open tooltip's content is still what's read.
  const text = screen.queryByRole("tooltip", { hidden: true })?.textContent ?? null;
  await act(async () => {
    fireEvent.blur(trigger);
  });
  return text;
}

/** The full description a row's name cell offers by hover or focus, or null when it offers none. */
async function rowDetail(row: HTMLElement): Promise<string | null> {
  const trigger = row.querySelector<HTMLElement>('td:first-child [tabindex="0"]');
  return trigger ? tooltipTextOf(trigger) : null;
}

async function renderOpen() {
  await act(async () => {
    render(
      <TooltipProvider>
        <ProcessesDialog isOpen onClose={() => {}} />
      </TooltipProvider>
    );
  });
  await act(async () => {});
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAllSessions.mockResolvedValue([]);
  mockGetMemorySnapshot.mockResolvedValue({ timestamp: 0 } as never);
  mockStop.mockResolvedValue(undefined);
  mockKill.mockResolvedValue(undefined);
  mockGetInfo.mockResolvedValue({ id: "a", spawnedAt: 1, hasPty: true });
  Object.defineProperty(window, "electron", {
    configurable: true,
    value: {
      devPreview: { getAllSessions: mockGetAllSessions, stop: mockStop },
      terminal: { getInfo: mockGetInfo },
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ProcessesDialog (#13175)", () => {
  it("groups terminals by project and reads memory as approximate", async () => {
    mockGetSnapshot.mockResolvedValue(
      snapshot({
        terminals: [
          terminal("a", { title: "npm run dev" }),
          terminal("b", { projectId: "p2", projectName: "Birch", title: "claude" }),
        ],
        plugins: [
          {
            source: "plugin-process",
            id: "x",
            pluginId: "acme",
            label: "node",
            pid: 700,
            spawnedAt: 1,
            sample: null,
          },
        ],
      })
    );

    await renderOpen();

    // Each group is a row group named by its heading; the header row's group is unnamed.
    const groups = screen
      .getAllByRole("rowgroup")
      .filter((group) => group.hasAttribute("aria-labelledby"))
      .map((group) => {
        const heading = document.getElementById(group.getAttribute("aria-labelledby")!);
        expect(heading?.getAttribute("scope")).toBe("rowgroup");
        return heading?.textContent;
      });
    expect(groups).toEqual(["Birch1 terminal", "Cedar1 terminal", "Plugins1 process"]);
    // A sampled column: the figure alone, no "~".
    expect(screen.getAllByText("300 MB")).toHaveLength(2);
    expect(screen.queryByText("~300 MB")).toBeNull();
    // Plugin rows are list-only, and an unsampled one says so rather than show a zero.
    const pluginRow = screen.getByTestId("plugin-process-row");
    expect(within(pluginRow).getAllByText("not sampled")).toHaveLength(2);
    expect(pluginRow.querySelector("button")).toBeNull();
  });

  it("shows each terminal's renderer buffer estimate from this device's views (#14213)", async () => {
    mockGetSnapshot.mockResolvedValue(
      snapshot({
        terminals: [
          terminal("agent", { title: "claude" }),
          terminal("vim", { title: "vim" }),
          terminal("unseen", { title: "shell" }),
        ],
      })
    );
    mockGetMemorySnapshot.mockResolvedValue({
      timestamp: 0,
      rendererTerminalBuffers: {
        complete: true,
        estimatedBytes: 0,
        views: [
          {
            webContentsId: 1,
            windowId: 1,
            projectId: "p1",
            state: "active",
            status: "fresh",
            sampledAt: Date.now(),
            ageMs: 0,
            estimatedBytes: 0,
            terminals: [
              {
                terminalId: "agent",
                normalLines: 10_000,
                alternateLines: 0,
                cols: 182,
                estimatedBytes: 10_000 * 182 * 12,
              },
            ],
          },
          {
            webContentsId: 2,
            windowId: 1,
            projectId: "p1",
            state: "cached",
            status: "last-known",
            sampledAt: Date.now() - 180_000,
            ageMs: 180_000,
            estimatedBytes: 0,
            terminals: [
              {
                terminalId: "vim",
                normalLines: 24,
                alternateLines: 24,
                cols: 80,
                estimatedBytes: 48 * 80 * 12,
              },
            ],
          },
        ],
      },
    } as never);

    await renderOpen();

    const row = (id: string) =>
      screen.getAllByTestId("process-row").find((el) => el.dataset.terminalId === id)!;
    const bufferCell = (id: string) =>
      Array.from(row(id).querySelectorAll("td")).find((td) => td.textContent?.startsWith("Buffer"))
        ?.textContent;
    // The cell shows the figure; the whole reading is in the name's detail.
    expect(bufferCell("agent")).toBe("Buffer 21 MB");
    expect(await rowDetail(row("agent"))).toContain("Buffer ~21 MB est. · 10,000 lines × 182 cols");
    expect(bufferCell("vim")).toBe("Buffer <1 MB");
    expect(await rowDetail(row("vim"))).toContain(
      "Buffer <1 MB est. · 24 lines + 24 alternate × 80 cols · from 3m ago"
    );
    // A terminal no view reported on gets no reading rather than a zero.
    expect(bufferCell("unseen")).toBe("Buffer —not sampled");
    expect(await rowDetail(row("unseen"))).not.toContain("Buffer");
  });

  it("kills a terminal only after the confirm, and drops its row", async () => {
    mockGetSnapshot.mockResolvedValue(snapshot({ terminals: [terminal("a", { title: "shell" })] }));
    await renderOpen();

    fireEvent.click(
      screen.getByRole("button", { name: "Kill terminal 'shell' (PID 100) in Cedar" })
    );
    expect(mockKill).not.toHaveBeenCalled();

    const confirm = await screen.findByRole("alertdialog");
    expect(confirm.textContent).toContain("Kill 'shell'?");
    expect(confirm.textContent).toContain(
      "Ends this terminal (PID 100) in Cedar and the 2 processes running in it"
    );

    mockGetSnapshot.mockResolvedValue(snapshot({ terminals: [terminal("a", { title: "shell" })] }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Kill terminal" }));
    });

    expect(mockKill).toHaveBeenCalledWith("a");
    // Still listed by the census, but hidden until it stops being listed.
    expect(screen.queryByTestId("process-row")).toBeNull();
  });

  it("shows a pane that restarted on exit again, as the new process", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockGetSnapshot.mockResolvedValue(snapshot({ terminals: [terminal("a", { title: "shell" })] }));
    await renderOpen();

    fireEvent.click(
      screen.getByRole("button", { name: "Kill terminal 'shell' (PID 100) in Cedar" })
    );
    await screen.findByRole("alertdialog");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Kill terminal" }));
    });
    expect(screen.queryByTestId("process-row")).toBeNull();

    mockGetSnapshot.mockResolvedValue(
      snapshot({ terminals: [terminal("a", { title: "shell", spawnedAt: 99 })] })
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });

    expect(screen.getAllByTestId("process-row")).toHaveLength(1);
  });

  it("refuses to kill a pane that restarted while the confirm was open", async () => {
    mockGetSnapshot.mockResolvedValue(snapshot({ terminals: [terminal("a", { title: "shell" })] }));
    await renderOpen();

    fireEvent.click(
      screen.getByRole("button", { name: "Kill terminal 'shell' (PID 100) in Cedar" })
    );
    await screen.findByRole("alertdialog");
    mockGetInfo.mockResolvedValue({ id: "a", spawnedAt: 50, hasPty: true });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Kill terminal" }));
    });

    expect(mockKill).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain("restarted after you chose it");
  });

  it("stops a dev preview whose PTY already left, so its recovery is cancelled", async () => {
    mockGetSnapshot.mockResolvedValue(
      snapshot({ terminals: [terminal("dev-term", { kind: "dev-preview", title: "web" })] })
    );
    mockGetAllSessions.mockResolvedValue([
      { terminalId: "dev-term", projectId: "p1", panelId: "panel-7" },
    ]);
    mockGetInfo.mockRejectedValue(new Error("Terminal dev-term not found"));
    await renderOpen();

    fireEvent.click(
      screen.getByRole("button", { name: "Stop dev server 'web' (PID 100) in Cedar" })
    );
    await screen.findByRole("alertdialog");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Stop dev server" }));
    });

    expect(mockStop).toHaveBeenCalledWith({ projectId: "p1", panelId: "panel-7" });
  });

  it("opens the confirm for the latest Kill press, not a slower earlier one", async () => {
    mockGetSnapshot.mockResolvedValue(
      snapshot({
        terminals: [terminal("a", { title: "first" }), terminal("b", { title: "second" })],
      })
    );
    await renderOpen();
    let releaseFirst!: (value: unknown[]) => void;
    mockGetAllSessions.mockImplementationOnce(
      () => new Promise((resolve) => (releaseFirst = resolve))
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Kill terminal 'first' (PID 100) in Cedar" })
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Kill terminal 'second' (PID 100) in Cedar" })
    );
    const confirm = await screen.findByRole("alertdialog");
    await act(async () => {
      releaseFirst([]);
    });

    expect(confirm.textContent).toContain("Kill 'second'?");
    expect(screen.getByRole("alertdialog").textContent).toContain("Kill 'second'?");
  });

  it("offers no kill when the dev preview sessions can't be read", async () => {
    mockGetSnapshot.mockResolvedValue(snapshot({ terminals: [terminal("a", { title: "web" })] }));
    await renderOpen();
    mockGetAllSessions.mockRejectedValue(new Error("ipc down"));

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Kill terminal 'web' (PID 100) in Cedar" })
      );
    });

    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("nothing was killed");
  });

  it("says a trashed terminal's pane goes for good", async () => {
    mockGetSnapshot.mockResolvedValue(
      snapshot({ terminals: [terminal("a", { title: "shell", isTrashed: true })] })
    );
    await renderOpen();

    fireEvent.click(
      screen.getByRole("button", { name: "Kill terminal 'shell' (PID 100) in Cedar" })
    );
    const confirm = await screen.findByRole("alertdialog");

    expect(confirm.textContent).toContain("can't be restored");
  });

  it("drops a pending confirm when the dialog closes", async () => {
    mockGetSnapshot.mockResolvedValue(snapshot({ terminals: [terminal("a", { title: "shell" })] }));
    let rerender!: (ui: React.ReactElement) => void;
    await act(async () => {
      ({ rerender } = render(
        <TooltipProvider>
          <ProcessesDialog isOpen onClose={() => {}} />
        </TooltipProvider>
      ));
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Kill terminal 'shell' (PID 100) in Cedar" })
    );
    await screen.findByRole("alertdialog");

    await act(async () => {
      rerender(
        <TooltipProvider>
          <ProcessesDialog isOpen={false} onClose={() => {}} />
        </TooltipProvider>
      );
    });
    await act(async () => {
      rerender(
        <TooltipProvider>
          <ProcessesDialog isOpen onClose={() => {}} />
        </TooltipProvider>
      );
    });

    // The closed confirm finishes its exit animation, then stays closed.
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(screen.getAllByTestId("process-row")).toHaveLength(1);
    expect(mockKill).not.toHaveBeenCalled();
  });

  it("cancelling the confirm kills nothing", async () => {
    mockGetSnapshot.mockResolvedValue(snapshot({ terminals: [terminal("a", { title: "shell" })] }));
    await renderOpen();

    fireEvent.click(
      screen.getByRole("button", { name: "Kill terminal 'shell' (PID 100) in Cedar" })
    );
    await screen.findByRole("alertdialog");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    });

    expect(mockKill).not.toHaveBeenCalled();
    expect(screen.getAllByTestId("process-row")).toHaveLength(1);
  });

  it("stops a dev preview through its session instead of killing the PTY", async () => {
    mockGetSnapshot.mockResolvedValue(
      snapshot({ terminals: [terminal("dev-term", { kind: "dev-preview", title: "web" })] })
    );
    mockGetAllSessions.mockResolvedValue([
      { terminalId: "dev-term", projectId: "p1", panelId: "panel-7" },
    ]);
    await renderOpen();

    fireEvent.click(
      screen.getByRole("button", { name: "Stop dev server 'web' (PID 100) in Cedar" })
    );
    await screen.findByRole("alertdialog");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Stop dev server" }));
    });

    expect(mockStop).toHaveBeenCalledWith({ projectId: "p1", panelId: "panel-7" });
    expect(mockKill).not.toHaveBeenCalled();
  });

  it("shows a failed kill inline and keeps the row", async () => {
    mockGetSnapshot.mockResolvedValue(snapshot({ terminals: [terminal("a", { title: "shell" })] }));
    mockKill.mockRejectedValue(new Error("no such terminal"));
    await renderOpen();

    fireEvent.click(
      screen.getByRole("button", { name: "Kill terminal 'shell' (PID 100) in Cedar" })
    );
    await screen.findByRole("alertdialog");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Kill terminal" }));
    });

    expect(screen.getByRole("alert").textContent).toContain("Couldn't kill 'shell'");
    expect(screen.getAllByTestId("process-row")).toHaveLength(1);
  });

  it("says when a host didn't answer instead of showing a short list as complete", async () => {
    mockGetSnapshot.mockResolvedValue(snapshot({ complete: false }));
    await renderOpen();

    expect(screen.getByText(/some terminals may be missing/)).toBeTruthy();
  });

  it("keeps the last reading when a refresh fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockGetSnapshot.mockResolvedValueOnce(
      snapshot({ terminals: [terminal("a", { title: "shell" })] })
    );
    await renderOpen();

    mockGetSnapshot.mockRejectedValue(new Error("ipc down"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });

    expect(screen.getByText(/Showing the last reading/)).toBeTruthy();
    expect(screen.getAllByTestId("process-row")).toHaveLength(1);
  });

  it("stops polling once closed", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockGetSnapshot.mockResolvedValue(snapshot());
    let rerender!: (ui: React.ReactElement) => void;
    await act(async () => {
      ({ rerender } = render(
        <TooltipProvider>
          <ProcessesDialog isOpen onClose={() => {}} />
        </TooltipProvider>
      ));
    });
    const calls = mockGetSnapshot.mock.calls.length;

    await act(async () => {
      rerender(
        <TooltipProvider>
          <ProcessesDialog isOpen={false} onClose={() => {}} />
        </TooltipProvider>
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });

    expect(mockGetSnapshot.mock.calls.length).toBe(calls);
  });

  describe("processes from closed terminals (#13174)", () => {
    it("lists them by the terminal that started them, with count and approximate memory", async () => {
      mockGetSnapshot.mockResolvedValue(
        snapshot({
          closedTerminalProcesses: [closed(201), closed(202, { comm: "esbuild" })],
        })
      );
      await renderOpen();

      const row = screen.getByTestId("closed-process-row");
      expect(row.textContent).toContain("npm run dev");
      const group = row.closest("tbody");
      expect(
        document.getElementById(group?.getAttribute("aria-labelledby") ?? "")?.textContent
      ).toContain("Cedar");
      expect(row.textContent).toContain("Closed 2m ago");
      expect(row.textContent).toContain("node, esbuild");
      expect(row.textContent).toContain("2 processes");
      expect(row.textContent).toContain("1.0 GB");
      expect(row.textContent).not.toContain("~1.0 GB");
      expect(screen.queryByText("No terminals or plugin processes are running.")).toBeNull();
      // Observations only — never a verdict about the process.
      const dialog = screen.getByTestId("processes-dialog");
      expect(dialog.textContent).not.toMatch(/leak|orphan|unused/i);
    });

    it("kills only after the confirm, naming the recorded identities", async () => {
      mockGetSnapshot.mockResolvedValue(
        snapshot({ closedTerminalProcesses: [closed(201), closed(202)] })
      );
      mockKillClosed.mockResolvedValue({
        ended: 2,
        stillRunning: 0,
        exiting: 0,
        unchecked: 0,
        notTracked: 0,
      });
      await renderOpen();

      fireEvent.click(screen.getByRole("button", { name: "Kill 2 processes from 'npm run dev'" }));
      expect(mockKillClosed).not.toHaveBeenCalled();

      const confirm = await screen.findByRole("alertdialog");
      expect(confirm.textContent).toContain("Kill 2 processes from 'npm run dev'?");
      expect(confirm.textContent).toContain("in Cedar");

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Kill 2 processes" }));
      });

      expect(mockKillClosed).toHaveBeenCalledWith([
        { pid: 201, startTime: "start-201" },
        { pid: 202, startTime: "start-202" },
      ]);
      await waitFor(() => expect(screen.queryByTestId("closed-process-row")).toBeNull());
    });

    it("says what is still running or couldn't be checked after a kill, and keeps the row", async () => {
      mockGetSnapshot.mockResolvedValue(
        snapshot({ closedTerminalProcesses: [closed(201), closed(202), closed(203)] })
      );
      mockKillClosed.mockResolvedValue({
        ended: 1,
        stillRunning: 1,
        exiting: 0,
        unchecked: 1,
        notTracked: 0,
      });
      await renderOpen();

      fireEvent.click(screen.getByRole("button", { name: "Kill 3 processes from 'npm run dev'" }));
      await screen.findByRole("alertdialog");
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Kill 3 processes" }));
      });

      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toContain("Ended 1 of 3 processes.");
      expect(alert.textContent).toContain("1 process is still running.");
      expect(alert.textContent).toContain("Couldn't check 1 process");
      expect(screen.getByTestId("closed-process-row")).toBeTruthy();
    });

    it("shows processes stuck exiting as stopped, with their memory and no kill (#18383)", async () => {
      mockGetSnapshot.mockResolvedValue(
        snapshot({
          closedTerminalProcesses: [
            closed(14246, { exiting: true, memoryKb: 4_500 * 1024 }),
            closed(46726, { exiting: true, memoryKb: 4_500 * 1024 }),
          ],
        })
      );
      await renderOpen();

      expect(screen.queryByTestId("closed-process-row")).toBeNull();
      const row = screen.getByTestId("exiting-process-row");
      expect(row.textContent).toContain("npm run dev");
      expect(row.textContent).toContain("Stopped, waiting on the system");
      expect(row.textContent).not.toMatch(/still running/i);
      expect(row.textContent).toContain("8.8 GB");
      expect(row.querySelector("[data-process-kill]")).toBeNull();
      expect(screen.queryByRole("button", { name: /^Kill/ })).toBeNull();
      const group = row.closest("tbody");
      const heading = document.getElementById(group?.getAttribute("aria-labelledby") ?? "");
      expect(heading?.textContent).toContain("2 processes exiting");
      expect(heading?.textContent).not.toContain("left running");
    });

    it("offers a kill for a terminal's running processes only, beside its exiting ones", async () => {
      mockGetSnapshot.mockResolvedValue(
        snapshot({
          closedTerminalProcesses: [closed(201), closed(14246, { exiting: true })],
        })
      );
      mockKillClosed.mockResolvedValue({
        ended: 1,
        stillRunning: 0,
        exiting: 0,
        unchecked: 0,
        notTracked: 0,
      });
      await renderOpen();

      expect(screen.getByTestId("closed-process-row")).toBeTruthy();
      const row = screen.getByTestId("exiting-process-row");
      expect(row.querySelector("[data-process-kill]")).toBeNull();
      const heading = document.getElementById(
        row.closest("tbody")?.getAttribute("aria-labelledby") ?? ""
      );
      expect(heading?.textContent).toContain("1 process left running · 1 process exiting");
      fireEvent.click(screen.getByRole("button", { name: "Kill 1 process from 'npm run dev'" }));
      await screen.findByRole("alertdialog");
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Kill process" }));
      });

      expect(mockKillClosed).toHaveBeenCalledWith([{ pid: 201, startTime: "start-201" }]);
    });

    it("reports a process a kill found exiting as exiting, not as surviving it", async () => {
      mockGetSnapshot.mockResolvedValue(
        snapshot({ closedTerminalProcesses: [closed(201), closed(202)] })
      );
      mockKillClosed.mockResolvedValue({
        ended: 1,
        stillRunning: 0,
        exiting: 1,
        unchecked: 0,
        notTracked: 0,
      });
      await renderOpen();

      fireEvent.click(screen.getByRole("button", { name: "Kill 2 processes from 'npm run dev'" }));
      await screen.findByRole("alertdialog");
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Kill 2 processes" }));
      });

      const status = await screen.findByRole("status");
      expect(status.textContent).toContain("From 'npm run dev': 1 process is still exiting.");
      expect(status.textContent).toContain("releases its memory when the exit finishes");
      expect(screen.queryByRole("alert")).toBeNull();
      // The counts don't say which row is exiting, so none is hidden ahead of the read.
      expect(screen.getByTestId("closed-process-row")).toBeTruthy();
    });

    it("a slow terminal Kill lookup can't open a second confirm over a closed-terminal one", async () => {
      mockGetSnapshot.mockResolvedValue(
        snapshot({
          terminals: [terminal("a", { title: "shell" })],
          closedTerminalProcesses: [closed(201)],
        })
      );
      await renderOpen();
      // Only the Kill's own lookup hangs; the list read has already landed.
      let resolveSessions: (value: unknown[]) => void = () => {};
      mockGetAllSessions.mockImplementationOnce(
        () => new Promise((resolve) => (resolveSessions = resolve))
      );

      fireEvent.click(
        screen.getByRole("button", { name: "Kill terminal 'shell' (PID 100) in Cedar" })
      );
      fireEvent.click(screen.getByRole("button", { name: "Kill 1 process from 'npm run dev'" }));
      await act(async () => {
        resolveSessions([]);
      });

      const confirms = screen.getAllByRole("alertdialog");
      expect(confirms).toHaveLength(1);
      expect(confirms[0]?.textContent).toContain("Kill 1 process from 'npm run dev'?");
    });

    it("cancelling the confirm kills nothing", async () => {
      mockGetSnapshot.mockResolvedValue(snapshot({ closedTerminalProcesses: [closed(201)] }));
      await renderOpen();

      fireEvent.click(screen.getByRole("button", { name: "Kill 1 process from 'npm run dev'" }));
      await screen.findByRole("alertdialog");
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      });

      expect(mockKillClosed).not.toHaveBeenCalled();
    });

    it("says the census failed rather than presenting the list as current", async () => {
      mockGetSnapshot.mockResolvedValue(
        snapshot({ samplesAvailable: false, closedTerminalProcesses: [closed(201)] })
      );
      await renderOpen();

      expect(screen.getByText(/can't currently check what's still running/)).toBeTruthy();
    });

    it("reports what launch cleanup did and couldn't check", async () => {
      mockGetSnapshot.mockResolvedValue(
        snapshot({
          cleanup: { found: 3, ended: 3, stillRunning: 0, unchecked: 2, lastAt: Date.now() },
        })
      );
      await renderOpen();

      const dialog = screen.getByTestId("processes-dialog");
      expect(dialog.textContent).toContain("Ended 3 processes left running by an earlier session.");
      expect(dialog.textContent).toContain(
        "Couldn't check 2 processes recorded by an earlier session."
      );
    });
  });
});

describe("ProcessesDialog for another host (#14089)", () => {
  function sourceOf(
    reading: ProcessesReading
  ): ProcessesSource & { read: ReturnType<typeof vi.fn> } {
    return { read: vi.fn().mockResolvedValue(reading) };
  }

  async function renderHost(
    source: ProcessesSource,
    props: Partial<React.ComponentProps<typeof ProcessesDialog>> = {}
  ) {
    await act(async () => {
      render(
        <TooltipProvider>
          <ProcessesDialog
            isOpen
            onClose={() => {}}
            source={source}
            canKill={false}
            hostName="studio-01"
            {...props}
          />
        </TooltipProvider>
      );
    });
    await act(async () => {});
  }

  it("lists the host's processes under its name and offers no kill, reading no dev sessions", async () => {
    const source = sourceOf({
      supported: true,
      truncated: false,
      snapshot: snapshot({
        terminals: [terminal("a", { title: "shell" })],
        closedTerminalProcesses: [closed(9)],
      }),
    });
    await renderHost(source);

    expect(screen.getByText("Running processes on studio-01")).toBeTruthy();
    expect(screen.getAllByTestId("process-row")).toHaveLength(1);
    expect(screen.getAllByTestId("closed-process-row")).toHaveLength(1);
    expect(document.querySelector("[data-process-kill]")).toBeNull();
    expect(mockGetSnapshot).not.toHaveBeenCalled();
    expect(mockGetAllSessions).not.toHaveBeenCalled();
    // This device's renderer buffers say nothing about another host's terminals.
    expect(mockGetMemorySnapshot).not.toHaveBeenCalled();
  });

  it("sorts by CPU or memory from the column headers", async () => {
    const heavyMemory = terminal("mem", {
      title: "memory hog",
      sample: { cpuPercent: 5, memoryKb: 900 * 1024, processCount: 1, members: [] },
    });
    const heavyCpu = terminal("cpu", {
      title: "cpu hog",
      sample: { cpuPercent: 250, memoryKb: 10 * 1024, processCount: 1, members: [] },
    });
    await renderHost(
      sourceOf({
        supported: true,
        truncated: false,
        snapshot: snapshot({ terminals: [heavyMemory, heavyCpu] }),
      })
    );
    const order = () => screen.getAllByTestId("process-row").map((row) => row.dataset.terminalId);
    expect(order()).toEqual(["mem", "cpu"]);

    const byCpu = screen.getByRole("button", { name: "CPU (cores)" });
    const byMemory = screen.getByRole("button", { name: "Memory" });
    // The sort is stated on the header cell, where assistive technology looks for it.
    const sortOf = (button: HTMLElement) => button.closest("th")?.getAttribute("aria-sort");
    expect(sortOf(byMemory)).toBe("descending");
    expect(sortOf(byCpu)).toBe("none");
    fireEvent.click(byCpu);
    expect(order()).toEqual(["cpu", "mem"]);
    fireEvent.click(byMemory);
    expect(order()).toEqual(["mem", "cpu"]);
    fireEvent.click(byCpu);
    expect(sortOf(byCpu)).toBe("descending");
    expect(sortOf(byMemory)).toBe("none");
  });

  it("says an older host can't list its processes, rather than that nothing runs", async () => {
    await renderHost(sourceOf({ supported: false }));
    expect(document.body.textContent).toContain("runs an older version that can't list");
    expect(document.body.textContent).not.toContain("No terminals or plugin processes");
  });

  it("flags a truncated inventory and withholds the unaccounted CPU", async () => {
    await renderHost(
      sourceOf({
        supported: true,
        truncated: true,
        snapshot: snapshot({ terminals: [terminal("a")] }),
      }),
      { hostBusyCores: 6 }
    );
    expect(document.body.textContent).toContain("listed only part of its processes");
    expect(screen.queryByTestId("cpu-unaccounted")).toBeNull();
  });

  it("states the busy CPU the listed trees leave unaccounted for, as an estimate", async () => {
    await renderHost(
      sourceOf({
        supported: true,
        truncated: false,
        snapshot: snapshot({
          terminals: [
            terminal("a", {
              sample: { cpuPercent: 200, memoryKb: 1024, processCount: 1, members: [] },
            }),
          ],
        }),
      }),
      { hostBusyCores: 5, hostPlatform: "linux" }
    );
    const note = screen.getByTestId("cpu-unaccounted");
    expect(note.textContent).toContain("About 3 cores of the host's busy CPU");
    expect(note.textContent).toContain("estimate");
    expect(document.body.textContent).toContain("average since it started");
  });

  it("keeps Kill for the attached host", async () => {
    await renderHost(
      sourceOf({
        supported: true,
        truncated: false,
        snapshot: snapshot({ terminals: [terminal("a", { title: "shell" })] }),
      }),
      { canKill: true }
    );
    expect(mockGetAllSessions).toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: "Kill terminal 'shell' (PID 100) in Cedar" })
    ).toBeTruthy();
  });

  it("doesn't say nothing is running when the answer was cut short", async () => {
    await renderHost(sourceOf({ supported: true, truncated: true, snapshot: snapshot() }));
    expect(document.body.textContent).toContain("may be incomplete");
    expect(document.body.textContent).not.toContain("No terminals or plugin processes");
  });

  it("drops an open confirm when kills stop being allowed", async () => {
    const source = sourceOf({
      supported: true,
      truncated: false,
      snapshot: snapshot({ terminals: [terminal("a", { title: "shell" })] }),
    });
    const view = (canKill: boolean) => (
      <TooltipProvider>
        <ProcessesDialog isOpen onClose={() => {}} source={source} canKill={canKill} />
      </TooltipProvider>
    );
    let rerender!: (ui: React.ReactElement) => void;
    await act(async () => {
      rerender = render(view(true)).rerender;
    });
    await act(async () => {});
    fireEvent.click(
      screen.getByRole("button", { name: "Kill terminal 'shell' (PID 100) in Cedar" })
    );
    await screen.findByRole("alertdialog");
    await act(async () => {
      rerender(view(false));
    });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(mockKill).not.toHaveBeenCalled();
  });

  it("doesn't leave the next confirm loading after a kill outlived its opening", async () => {
    const source = sourceOf({
      supported: true,
      truncated: false,
      snapshot: snapshot({ terminals: [terminal("a", { title: "shell" })] }),
    });
    let finishKill!: () => void;
    mockKill.mockReturnValue(new Promise<void>((resolve) => (finishKill = resolve)));
    const view = (isOpen: boolean) => (
      <TooltipProvider>
        <ProcessesDialog isOpen={isOpen} onClose={() => {}} source={source} canKill />
      </TooltipProvider>
    );
    let rerender!: (ui: React.ReactElement) => void;
    await act(async () => {
      rerender = render(view(true)).rerender;
    });
    await act(async () => {});
    fireEvent.click(
      screen.getByRole("button", { name: "Kill terminal 'shell' (PID 100) in Cedar" })
    );
    await screen.findByRole("alertdialog");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Kill terminal" }));
    });
    await act(async () => {
      rerender(view(false));
    });
    await act(async () => {
      rerender(view(true));
    });
    await act(async () => {
      finishKill();
    });
    await act(async () => {});
    fireEvent.click(
      screen.getByRole("button", { name: "Kill terminal 'shell' (PID 100) in Cedar" })
    );
    const confirm = await screen.findByRole("alertdialog");
    const button = within(confirm).getByRole("button", { name: "Kill terminal" });
    expect(button.hasAttribute("disabled")).toBe(false);
  });
});
