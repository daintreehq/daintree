import { afterEach, describe, expect, it, vi } from "vitest";
import type { IpcContext } from "../../types.js";

const service = vi.hoisted(() => ({
  takePendingHibernation: vi.fn(async (..._args: unknown[]) => null as unknown),
  provisionSession: vi.fn(async (..._args: unknown[]) => null as unknown),
}));
vi.mock("../../../services/HelpSessionService.js", () => ({ helpSessionService: service }));

const lease = vi.hoisted(() => ({
  current: null as null | { isDriving: (projectId: string, endpoint: unknown) => boolean },
}));
vi.mock("../../../services/DriveLeaseService.js", () => ({
  peekDriveLeaseService: () => lease.current,
}));

const { handleTakePendingHibernation, handleProvisionSession, viewDrivesCheck } =
  await import("../help.js");

const endpoint = { kind: "local-view", handle: 7, projectId: "p1" };
const view = { projectId: "p1", webContentsId: 7, endpoint } as unknown as IpcContext;

afterEach(() => {
  service.takePendingHibernation.mockClear();
  service.provisionSession.mockClear();
  lease.current = null;
});

describe("a take for a provisioned launch (#14981)", () => {
  it("passes the launch's token on, with whether this view still drives", async () => {
    await handleTakePendingHibernation(view, "p1", 0, "tok-1");

    expect(service.takePendingHibernation).toHaveBeenCalledWith(
      "p1",
      0,
      7,
      "tok-1",
      expect.any(Function)
    );
    const viewDrives = service.takePendingHibernation.mock.calls[0]![4] as () => boolean;
    lease.current = { isDriving: () => false };
    expect(viewDrives()).toBe(false);
  });

  it("ties a take that names no launch to nothing, but still says whether its view drives", async () => {
    await handleTakePendingHibernation(view, "p1", 0);

    expect(service.takePendingHibernation).toHaveBeenCalledWith(
      "p1",
      0,
      7,
      undefined,
      expect.any(Function)
    );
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
