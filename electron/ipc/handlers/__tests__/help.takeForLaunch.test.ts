import { afterEach, describe, expect, it, vi } from "vitest";
import type { IpcContext } from "../../types.js";

const service = vi.hoisted(() => ({
  takePendingHibernation: vi.fn(async (..._args: unknown[]) => null as unknown),
  endLaunchesThatLostControl: vi.fn((_projectId: string) => {}),
}));
vi.mock("../../../services/HelpSessionService.js", () => ({ helpSessionService: service }));

const lease = vi.hoisted(() => {
  const listeners = new Set<(state: { projectId: string; holder: unknown }) => void>();
  return {
    listeners,
    service: {
      isDriving: vi.fn((_projectId: string, _endpoint: unknown) => true),
      onChange: vi.fn((listener: (state: { projectId: string; holder: unknown }) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }),
    },
  };
});
vi.mock("../../../services/DriveLeaseService.js", () => ({
  peekDriveLeaseService: () => lease.service,
}));

const { handleTakePendingHibernation } = await import("../help.js");

const endpoint = { kind: "local-view", handle: 7, projectId: "p1" };
const view = { projectId: "p1", webContentsId: 7, endpoint } as unknown as IpcContext;

describe("a take for a provisioned launch (#14981)", () => {
  afterEach(() => {
    service.takePendingHibernation.mockClear();
    service.endLaunchesThatLostControl.mockClear();
    lease.service.isDriving.mockClear();
  });

  it("passes the launch's token, and a check of whether this view still drives the project", async () => {
    await handleTakePendingHibernation(view, "p1", 0, "tok-1");

    expect(service.takePendingHibernation).toHaveBeenCalledWith(
      "p1",
      0,
      7,
      "tok-1",
      expect.any(Function)
    );
    const stillDriving = service.takePendingHibernation.mock.calls[0]![4] as () => boolean;
    lease.service.isDriving.mockReturnValueOnce(false);
    expect(stillDriving()).toBe(false);
    expect(lease.service.isDriving).toHaveBeenCalledWith("p1", endpoint);
  });

  it("follows control of the project once, ending the launches that lost it as it moves", async () => {
    await handleTakePendingHibernation(view, "p1", 0, "tok-1");
    await handleTakePendingHibernation(view, "p1", 0, "tok-2");
    expect(lease.listeners.size).toBe(1);

    for (const listener of lease.listeners) listener({ projectId: "p1", holder: null });

    await vi.waitFor(() => {
      expect(service.endLaunchesThatLostControl).toHaveBeenCalledWith("p1");
    });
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
