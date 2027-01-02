// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentUpdateRow } from "@shared/types/ipc/agentUpdates";

const dispatch = vi.hoisted(() => vi.fn());
vi.mock("@/services/ActionService", () => ({ actionService: { dispatch } }));

import { SidebarAgentUpdates } from "@/components/Layout/SidebarAgentUpdates";
import { useAgentUpdatesStore } from "@/store/agentUpdatesStore";
import { AgentUpdatesSection } from "../AgentUpdatesSection";

const agents = ["claude", "codex"].map((id) => ({
  id,
  name: id === "claude" ? "Claude" : "Codex",
  color: "#fff",
  Icon: () => null,
}));

const row = (agentId: string, over: Partial<AgentUpdateRow> = {}): AgentUpdateRow =>
  ({
    agentId,
    path: `/bin/${agentId}`,
    installedVersion: "1.0.0",
    latestVersion: "2.0.0",
    updateAvailable: true,
    method: "npm",
    command: `npm install -g ${agentId}`,
    runnable: true,
    target: `target-${agentId}`,
    runningPanes: 0,
    updating: false,
    ...over,
  }) as AgentUpdateRow;

const api = {
  list: vi.fn(),
  check: vi.fn(),
  run: vi.fn(),
  onChanged: vi.fn(() => () => {}),
};
const getSettings = vi.fn();
const setSettings = vi.fn();

function show(...rows: AgentUpdateRow[]) {
  const snapshot = { rows, checkedAt: Date.now(), checking: false };
  api.list.mockResolvedValue(snapshot);
  useAgentUpdatesStore.setState({ snapshot, unavailable: false, results: {} });
  return render(<AgentUpdatesSection agents={agents} />);
}
const button = (name: string | RegExp) =>
  screen.queryByRole("button", { name }) as HTMLButtonElement | null;

describe("AgentUpdatesSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getSettings.mockResolvedValue({
      autoCheck: true,
      checkFrequencyHours: 24,
      lastAutoCheck: 7,
    });
    setSettings.mockResolvedValue(undefined);
    Object.defineProperty(window, "electron", {
      configurable: true,
      value: {
        agentUpdates: api,
        system: {
          getAgentUpdateSettings: getSettings,
          setAgentUpdateSettings: setSettings,
        },
      },
    });
  });
  afterEach(cleanup);

  it("updates the copy a row describes and shows what came of it", async () => {
    api.run.mockResolvedValue({ status: "updated", installedVersion: "1.9.0" });
    const { container } = show(row("claude"));
    api.list.mockResolvedValue({
      rows: [row("claude", { installedVersion: "1.9.0" })],
      checkedAt: 1,
      checking: false,
    });
    expect(container.textContent).toContain("1.0.0 → 2.0.0");
    fireEvent.click(button("Update Claude")!);
    await waitFor(() => expect(container.textContent).toContain("Updated to 1.9.0"));
    expect(api.run).toHaveBeenCalledWith("claude", "target-claude");
  });

  it("offers the update again once no panel runs the agent", () => {
    const { container } = show(row("claude", { runningPanes: 2 }));
    expect(button("Update Claude")!.disabled).toBe(true);
    expect(container.textContent).toContain("Running in 2 panels");
    act(() =>
      useAgentUpdatesStore.setState({
        snapshot: { rows: [row("claude")], checkedAt: 1, checking: false },
      })
    );
    expect(button("Update Claude")!.disabled).toBe(false);
  });

  it("offers a command to copy, not an Update, for one it won't run", () => {
    const { container } = show(
      row("claude", { runnable: false, needsAdmin: true, runningPanes: 1 })
    );
    expect(container.textContent).toContain("administrator rights");
    expect(container.textContent).toContain("Close it in 1 panel first");
    expect(button("Update Claude")).toBeNull();
    expect(button("Copy command to update Claude")).not.toBeNull();
  });

  it("offers neither when it can't tell how the copy was installed", () => {
    show(
      row("claude", {
        runnable: false,
        method: null,
        command: null,
        target: null,
      })
    );
    expect(button("Update Claude")).toBeNull();
    expect(button("Copy command to update Claude")).toBeNull();
    expect(button("Open install docs for Claude")).not.toBeNull();
  });

  it("says which agents it couldn't compare rather than calling them current", () => {
    const { container } = show(row("claude", { updateAvailable: false, latestVersion: null }));
    expect(container.textContent).toContain("1 agent couldn't be compared");
  });

  it("offers Retry when the list can't be read", async () => {
    const { container } = show();
    act(() => useAgentUpdatesStore.setState({ snapshot: null, unavailable: true }));
    expect(container.textContent).toContain("Couldn't read CLI versions");
    fireEvent.click(button("Retry")!);
    await waitFor(() => expect(button("Retry")).toBeNull());
  });

  it("updates each from Update all", async () => {
    api.run.mockResolvedValue({ status: "unchanged", installedVersion: "1.0.0" });
    show(row("claude"), row("codex"));
    fireEvent.click(button("Update all (2)")!);
    await waitFor(() => expect(api.run).toHaveBeenCalledTimes(2));
  });

  it("counts only what it can update now in Update all", () => {
    show(row("claude"), row("codex"));
    expect(button("Update all (2)")).not.toBeNull();
    cleanup();
    show(row("claude"), row("codex", { runningPanes: 1 }));
    expect(button(/Update all/)).toBeNull();
  });

  it("keeps the rest of the settings when automatic checks are turned off", async () => {
    getSettings.mockResolvedValue({ autoCheck: true, checkFrequencyHours: 6, lastAutoCheck: 7 });
    show();
    const toggle = screen.getByRole("switch") as HTMLButtonElement;
    expect(toggle.disabled).toBe(true);
    await waitFor(() => expect(toggle.disabled).toBe(false));
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(setSettings).toHaveBeenCalledWith({
        autoCheck: false,
        checkFrequencyHours: 6,
        lastAutoCheck: 7,
      })
    );
  });
});

describe("SidebarAgentUpdates", () => {
  afterEach(cleanup);

  it("appears only for agents that are behind, and opens the list", () => {
    useAgentUpdatesStore.setState({
      snapshot: {
        rows: [row("codex", { updateAvailable: false })],
        checkedAt: 1,
        checking: false,
      },
    });
    const { container } = render(<SidebarAgentUpdates />);
    expect(container.innerHTML).toBe("");
    act(() =>
      useAgentUpdatesStore.setState({
        snapshot: {
          rows: [row("claude"), row("codex"), row("gemini", { updateAvailable: false })],
          checkedAt: 1,
          checking: false,
        },
      })
    );
    fireEvent.click(screen.getByRole("button", { name: "2 agent CLI updates" }));
    expect(dispatch).toHaveBeenCalledWith(
      "app.settings.openTab",
      { tab: "agents", subtab: "general", sectionId: "agents-updates" },
      { source: "user" }
    );
  });
});
