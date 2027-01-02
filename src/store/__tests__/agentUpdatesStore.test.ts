import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentUpdateRow, AgentUpdatesSnapshot } from "@shared/types/ipc/agentUpdates";

const client = vi.hoisted(() => ({
  list: vi.fn(),
  check: vi.fn(),
  run: vi.fn(),
  onChanged: vi.fn(),
}));
const resync = vi.hoisted(() => ({ listener: undefined as (() => void) | undefined }));
vi.mock("@/store/hostResyncSignal", () => ({
  onHostResync: (listener: () => void) => {
    resync.listener = listener;
    return () => {};
  },
}));
vi.mock("@/clients/agentUpdatesClient", () => ({ agentUpdatesClient: client }));

import { initAgentUpdatesSync, resultFor, useAgentUpdatesStore } from "../agentUpdatesStore";

const row = (agentId: string, over: Partial<AgentUpdateRow> = {}): AgentUpdateRow =>
  ({
    agentId,
    path: `/bin/${agentId}`,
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

  it("shows each read while changes keep arriving, and reads once more after the last", async () => {
    const answers: Array<(value: AgentUpdatesSnapshot) => void> = [];
    client.list.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    const shown = () => useAgentUpdatesStore.getState().snapshot?.rows[0]?.agentId;
    const { refresh } = useAgentUpdatesStore.getState();
    const done = refresh();
    void refresh();
    void refresh();
    expect(answers).toHaveLength(1);
    answers[0]!(snapshot(row("claude")));
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    expect(shown()).toBe("claude");
    answers[1]!(snapshot(row("codex")));
    await vi.waitFor(() => expect(shown()).toBe("codex"));
    await done;
    expect(answers).toHaveLength(2);
  });

  it("lets a caller go once a read begun after it asked is in, though changes keep coming", async () => {
    const answers: Array<(value: AgentUpdatesSnapshot) => void> = [];
    client.list.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    const { refresh } = useAgentUpdatesStore.getState();
    void refresh();
    let released = false;
    const caller = refresh().then(() => (released = true));
    answers[0]!(snapshot());
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    expect(released).toBe(false);
    const last = refresh();
    answers[1]!(snapshot());
    await caller;
    await vi.waitFor(() => expect(answers).toHaveLength(3));
    answers[2]!(snapshot());
    await last;
  });

  it("drops a read from before the machine was reattached", async () => {
    let push!: () => void;
    client.onChanged.mockImplementation((listener: () => void) => {
      push = listener;
      return () => {};
    });
    vi.stubGlobal("window", { electron: { agentUpdates: { onChanged: client.onChanged } } });
    let answerOld!: (value: AgentUpdatesSnapshot) => void;
    client.list.mockImplementationOnce(() => new Promise((resolve) => (answerOld = resolve)));
    client.list.mockResolvedValue(snapshot(row("codex")));
    const stop = initAgentUpdatesSync();
    try {
      resync.listener!();
      await vi.waitFor(() =>
        expect(useAgentUpdatesStore.getState().snapshot?.rows[0]?.agentId).toBe("codex")
      );
      answerOld(snapshot(row("claude")));
      await Promise.resolve();
      expect(useAgentUpdatesStore.getState().snapshot?.rows[0]?.agentId).toBe("codex");
      const before = client.list.mock.calls.length;
      push();
      expect(client.list).toHaveBeenCalledTimes(before + 1);
    } finally {
      stop();
      vi.unstubAllGlobals();
    }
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

  it("leaves out of Update all what changed before its turn", async () => {
    const first = snapshot(row("claude"), row("codex"), row("gemini"), row("amp"));
    useAgentUpdatesStore.setState({ snapshot: first });
    client.list.mockResolvedValue(
      snapshot(row("codex", { target: "another" }), row("gemini", { runningPanes: 1 }), row("amp"))
    );
    let during: boolean | undefined;
    client.run.mockImplementation(async () => {
      during = useAgentUpdatesStore.getState().isUpdatingAll;
      return { status: "updated", installedVersion: "2.0.0" };
    });
    await useAgentUpdatesStore.getState().updateAll();
    expect(client.run.mock.calls.map(([id]) => id)).toEqual(["claude", "amp"]);
    expect(during).toBe(true);
  });

  it("doesn't credit an update with the version another window installed right after it", async () => {
    client.run.mockResolvedValue({ status: "updated", installedVersion: "2.0.0" });
    const shownWith = async (installedVersion: string) => {
      const now = row("claude", { installedVersion });
      client.list.mockResolvedValue(snapshot(now));
      await useAgentUpdatesStore.getState().update(row("claude"));
      return resultFor(now, useAgentUpdatesStore.getState().results)?.status;
    };
    expect(await shownWith("2.0.0")).toBe("updated");
    expect(await shownWith("3.0.0")).toBeUndefined();
  });

  it("drops an outcome once the row is about something else", () => {
    const entry = (status: string, version = "1.0.0") =>
      ({
        claude: { path: "/bin/claude", version, result: { status, installedVersion: version } },
      }) as never;
    const shown = (over: Partial<AgentUpdateRow>, results: never) =>
      resultFor(row("claude", over), results)?.status;
    expect(shown({}, entry("failed"))).toBe("failed");
    expect(shown({ path: "/other/claude" }, entry("failed"))).toBeUndefined();
    expect(shown({ installedVersion: "1.5.0" }, entry("failed"))).toBeUndefined();
    expect(shown({ updateAvailable: false }, entry("failed"))).toBeUndefined();
    const current = { installedVersion: "2.0.0", updateAvailable: false };
    expect(shown(current, entry("updated", "2.0.0"))).toBe("updated");
    expect(shown({ installedVersion: "3.0.0" }, entry("updated", "2.0.0"))).toBeUndefined();
    expect(shown({}, entry("in-use"))).toBeUndefined();
  });

  it("stops updating all once the machine stops answering", async () => {
    const rows = snapshot(row("claude"), row("codex"));
    useAgentUpdatesStore.setState({ snapshot: rows });
    client.list.mockResolvedValue(rows);
    client.run.mockRejectedValue(new Error("link dropped"));
    await useAgentUpdatesStore.getState().updateAll();
    expect(client.run).toHaveBeenCalledTimes(1);
    expect(useAgentUpdatesStore.getState().results.claude?.result.status).toBe("lost");
  });
});
