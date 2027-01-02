import { afterEach, describe, expect, it, vi } from "vitest";
import type { IpcContext } from "../../types.js";

const service = vi.hoisted(() => ({
  takePendingHibernation: vi.fn(async (..._args: unknown[]) => null as unknown),
  provisionSession: vi.fn(async (..._args: unknown[]) => null as unknown),
  launchOfToken: vi.fn((token: string, projectId: string) =>
    token === "tok-1" && projectId === "p1" ? { agentId: "claude" } : null
  ),
  holdLaunchToPreset: vi.fn(),
}));
const resolvePreset = vi.hoisted(() => vi.fn());
vi.mock("../../../services/assistants/assistantPreset.js", () => ({
  resolveAssistantLaunchPresetLive: resolvePreset,
}));
vi.mock("../../../services/ProjectStore.js", () => ({
  projectStore: { getProjectById: () => ({ path: "/p1" }) },
}));
vi.mock("../../../services/HelpSessionService.js", () => ({ helpSessionService: service }));

const lease = vi.hoisted(() => ({
  current: null as null | { isDriving: (projectId: string, endpoint: unknown) => boolean },
}));
vi.mock("../../../services/DriveLeaseService.js", () => ({
  peekDriveLeaseService: () => lease.current,
}));

const {
  handleResolveLaunchPreset,
  handleTakePendingHibernation,
  handleProvisionSession,
  viewDrivesCheck,
} = await import("../help.js");

const endpoint = { kind: "local-view", handle: 7, projectId: "p1" };
const view = { projectId: "p1", webContentsId: 7, endpoint } as unknown as IpcContext;

afterEach(() => {
  service.takePendingHibernation.mockClear();
  service.provisionSession.mockClear();
  lease.current = null;
});

describe("a take for a provisioned launch (#14981)", () => {
  it("passes the launch's token on", async () => {
    await handleTakePendingHibernation(view, "p1", 0, "tok-1");

    expect(service.takePendingHibernation).toHaveBeenCalledWith("p1", 0, 7, "tok-1");
  });

  it("takes as before when no launch is named", async () => {
    await handleTakePendingHibernation(view, "p1", 0);

    expect(service.takePendingHibernation).toHaveBeenCalledWith("p1", 0, 7);
  });

  it("refuses a token that isn't one, rather than taking a claim nothing can tie", async () => {
    await expect(handleTakePendingHibernation(view, "p1", 0, "")).resolves.toBeNull();
    await expect(handleTakePendingHibernation(view, "p1", 0, 42 as never)).resolves.toBeNull();

    expect(service.takePendingHibernation).not.toHaveBeenCalled();
  });
});

describe("whether a launch's view still drives its project (#14981)", () => {
  it("is passed with every launch a view provisions", async () => {
    const local = { ...view, senderWindow: { id: 3 } } as unknown as IpcContext;
    await handleProvisionSession(local, { projectId: "p1", projectPath: "/p1", agentId: "claude" });

    const input = service.provisionSession.mock.calls[0]![0] as { viewDrives: () => boolean };
    lease.current = { isDriving: () => false };
    expect(input.viewDrives()).toBe(false);
  });

  it("reads the lease when asked, so one that started after the launch still counts", () => {
    const check = viewDrivesCheck("p1", endpoint as never);
    expect(check()).toBe(true);

    const isDriving = vi.fn(() => false);
    lease.current = { isDriving };
    expect(check()).toBe(false);
    expect(isDriving).toHaveBeenCalledWith("p1", endpoint);

    isDriving.mockReturnValue(true);
    expect(check()).toBe(true);
  });
});

describe("what a provisioned launch must run on (#18600)", () => {
  const sources = new Map([["sub", "custom"]]);

  it("answers for the view's own launch and holds its spawn to the answer", async () => {
    resolvePreset.mockResolvedValueOnce({
      status: "ok",
      launch: { presetId: "sub", accountId: "acct-1", source: "custom" },
      recorded: true,
      presetName: "Sub",
      sources,
    });
    await expect(handleResolveLaunchPreset(view, "p1", "tok-1", "conv-1")).resolves.toEqual({
      status: "ok",
      presetId: "sub",
      accountId: "acct-1",
      source: "custom",
      recorded: true,
    });
    expect(resolvePreset).toHaveBeenCalledWith({
      projectId: "p1",
      projectPath: "/p1",
      agentId: "claude",
      agentSessionId: "conv-1",
    });
    expect(service.holdLaunchToPreset).toHaveBeenLastCalledWith("tok-1", {
      presetId: "sub",
      accountId: "acct-1",
      sources,
    });
  });

  it("marks a conversation nothing was kept for, so its resume records nothing false", async () => {
    resolvePreset.mockResolvedValueOnce({
      status: "ok",
      launch: {},
      recorded: false,
      sources,
    });
    await handleResolveLaunchPreset(view, "p1", "tok-1", "conv-old");
    expect(service.holdLaunchToPreset).toHaveBeenLastCalledWith("tok-1", {
      unrecorded: "conv-old",
      sources,
    });
  });

  it("passes a refusal on, holding nothing", async () => {
    service.holdLaunchToPreset.mockClear();
    const refusal = { status: "refused", reason: "missing", recorded: true };
    resolvePreset.mockResolvedValueOnce(refusal);
    await expect(handleResolveLaunchPreset(view, "p1", "tok-1", "conv-1")).resolves.toEqual(
      refusal
    );
    expect(service.holdLaunchToPreset).not.toHaveBeenCalled();
  });

  it("refuses another project's launch, or a token that isn't the view's project's", async () => {
    resolvePreset.mockClear();
    await expect(handleResolveLaunchPreset(view, "p2", "tok-1")).resolves.toMatchObject({
      status: "refused",
    });
    await expect(handleResolveLaunchPreset(view, "p1", "tok-other")).resolves.toMatchObject({
      status: "refused",
    });
    expect(resolvePreset).not.toHaveBeenCalled();
  });
});
