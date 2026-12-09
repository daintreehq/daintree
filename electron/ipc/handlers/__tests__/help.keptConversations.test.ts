import { afterEach, describe, expect, it, vi } from "vitest";
import type { IpcContext } from "../../types.js";
import { GLOBAL_ASSISTANT_ID as global } from "../../../../shared/config/globalAssistant.js";

const ROW = {
  slot: 2,
  agentId: "claude",
  agentSessionId: "conv-1",
  capturedAt: 1_700_000_000_000,
  revision: 3,
  busy: false,
};

const service = vi.hoisted(() => ({
  listStoppedKeptLanes: vi.fn((_projectId: string) => [] as unknown[]),
  forgetKeptLane: vi.fn(async (..._args: unknown[]) => ({ status: "forgotten" as const })),
}));
vi.mock("../../../services/HelpSessionService.js", () => ({ helpSessionService: service }));

const { handleListKeptConversations, handleForgetKeptConversation } = await import("../help.js");

const viewOf = (projectId: string | null): IpcContext => ({ projectId, webContentsId: 7 }) as never;
const expected = {
  agentId: ROW.agentId,
  agentSessionId: ROW.agentSessionId,
  capturedAt: ROW.capturedAt,
  revision: ROW.revision,
};

describe("kept conversations over IPC (#18358)", () => {
  afterEach(() => {
    service.listStoppedKeptLanes.mockReset().mockReturnValue([]);
    service.forgetKeptLane.mockReset().mockResolvedValue({ status: "forgotten" });
  });

  it("lists the sender's own project's stopped kept lanes", async () => {
    service.listStoppedKeptLanes.mockReturnValue([ROW]);
    await expect(handleListKeptConversations(viewOf("p1"), "p1")).resolves.toEqual([ROW]);
    expect(service.listStoppedKeptLanes).toHaveBeenCalledWith("p1");
  });

  it("lists nothing for another project, a view with no project, or a global session", async () => {
    service.listStoppedKeptLanes.mockReturnValue([ROW]);
    await expect(handleListKeptConversations(viewOf("p1"), "p2")).resolves.toEqual([]);
    await expect(handleListKeptConversations(viewOf(null), "p1")).resolves.toEqual([]);
    await expect(handleListKeptConversations(viewOf(global), global)).resolves.toEqual([]);
    expect(service.listStoppedKeptLanes).not.toHaveBeenCalled();
  });

  it("forgets only the conversation the dialog showed, passing its identity on", async () => {
    await expect(handleForgetKeptConversation(viewOf("p1"), "p1", 2, expected)).resolves.toEqual({
      status: "forgotten",
    });
    expect(service.forgetKeptLane).toHaveBeenCalledWith("p1", 2, expected);
  });

  it("answers main's refusal as it came", async () => {
    service.forgetKeptLane.mockResolvedValue({ status: "refused", reason: "changed" } as never);
    await expect(handleForgetKeptConversation(viewOf("p1"), "p1", 2, expected)).resolves.toEqual({
      status: "refused",
      reason: "changed",
    });
  });

  it("refuses another project, a global session, no lane, and an identity that isn't one", async () => {
    const refused = { status: "refused", reason: "none" };
    await expect(handleForgetKeptConversation(viewOf("p1"), "p2", 2, expected)).resolves.toEqual(
      refused
    );
    await expect(
      handleForgetKeptConversation(viewOf(global), global, 0, expected)
    ).resolves.toEqual(refused);
    await expect(handleForgetKeptConversation(viewOf("p1"), "p1", 99, expected)).resolves.toEqual(
      refused
    );
    await expect(
      handleForgetKeptConversation(viewOf("p1"), "p1", 2, null as never)
    ).resolves.toEqual(refused);
    await expect(
      handleForgetKeptConversation(viewOf("p1"), "p1", 2, { ...expected, revision: "3" } as never)
    ).resolves.toEqual(refused);
    expect(service.forgetKeptLane).not.toHaveBeenCalled();
  });

  it("never reads an omitted lane as lane 0", async () => {
    await expect(
      handleForgetKeptConversation(viewOf("p1"), "p1", undefined as never, {
        ...expected,
        revision: 0,
      })
    ).resolves.toEqual({ status: "refused", reason: "none" });
    expect(service.forgetKeptLane).not.toHaveBeenCalled();
  });
});
