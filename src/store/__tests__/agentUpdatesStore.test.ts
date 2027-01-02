import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentUpdateRow, AgentUpdatesSnapshot } from "@shared/types/ipc/agentUpdates";

const client = vi.hoisted(() => ({
  list: vi.fn(),
  check: vi.fn(),
  run: vi.fn(),
  onChanged: vi.fn(),
}));
vi.mock("@/clients/agentUpdatesClient", () => ({ agentUpdatesClient: client }));

import { useAgentUpdatesStore } from "../agentUpdatesStore";

const row = (agentId: string, over: Partial<AgentUpdateRow> = {}): AgentUpdateRow =>
  ({
    agentId,
    installedVersion: "1.0.0",
    latestVersion: "2.0.0",
    updateAvailable: true,
    method: "npm",
    command: "npm …",
    runnable: true,
    target: `target-${agentId}`,
    runningPanes: 0,
    updating: false,
    ...over,
  }) as AgentUpdateRow;

const snapshot = (...rows: AgentUpdateRow[]): AgentUpdatesSnapshot => ({
  rows,
  checkedAt: 1,
  checking: false,
});

describe("agentUpdatesStore", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    useAgentUpdatesStore.setState({
      snapshot: null,
      unavailable: false,
      checkFailed: false,
      isUpdatingAll: false,
      results: {},
    });
  });

  it("keeps the newest read when an older one answers last", async () => {
    let answerOld!: (value: AgentUpdatesSnapshot) => void;
    client.list.mockImplementationOnce(() => new Promise((resolve) => (answerOld = resolve)));
    client.list.mockResolvedValueOnce(snapshot(row("codex")));
    const old = useAgentUpdatesStore.getState().refresh();
    await useAgentUpdatesStore.getState().refresh();
    answerOld(snapshot(row("claude")));
    await old;
    expect(useAgentUpdatesStore.getState().snapshot?.rows[0]?.agentId).toBe("codex");
  });

  it("shows nothing from a host that can't answer", async () => {
    client.list.mockRejectedValue(new Error("unknown channel"));
    useAgentUpdatesStore.setState({ snapshot: snapshot(row("claude")) });
    await useAgentUpdatesStore.getState().refresh();
    expect(useAgentUpdatesStore.getState()).toMatchObject({
      snapshot: null,
      unavailable: true,
    });
  });

  it("updates all in turn, past a failure, leaving out what can't run now", async () => {
    const rows = snapshot(
      row("claude"),
      row("codex"),
      row("gemini", { runningPanes: 2 }),
      row("amp", { runnable: false }),
      row("kimi", { updateAvailable: false }),
      row("qwen", { runningPanes: null })
    );
    useAgentUpdatesStore.setState({ snapshot: rows });
    client.list.mockResolvedValue(rows);
    client.run.mockResolvedValue({ status: "failed", installedVersion: null });
    await useAgentUpdatesStore.getState().updateAll();
    expect(client.run.mock.calls).toEqual([
      ["claude", "target-claude"],
      ["codex", "target-codex"],
    ]);
    expect(useAgentUpdatesStore.getState().isUpdatingAll).toBe(false);
  });

  it("stops updating all once the machine stops answering", async () => {
    const rows = snapshot(row("claude"), row("codex"));
    useAgentUpdatesStore.setState({ snapshot: rows });
    client.list.mockResolvedValue(rows);
    client.run.mockRejectedValue(new Error("link dropped"));
    await useAgentUpdatesStore.getState().updateAll();
    expect(client.run).toHaveBeenCalledTimes(1);
    expect(useAgentUpdatesStore.getState().results.claude?.status).toBe("lost");
  });
});
