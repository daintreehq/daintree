import { beforeEach, describe, expect, it, vi } from "vitest";
import { ClientAppError } from "@/utils/clientAppError";

const { linkBack, lease, mockRevokeSession } = vi.hoisted(() => ({
  linkBack: { resolve: () => {} },
  lease: {
    drivingHere: false,
    listeners: new Set<() => void>(),
  },
  mockRevokeSession: vi.fn<(sessionId: string) => Promise<void>>(),
}));

vi.mock("@/services/terminal/inputGate", () => ({
  getDriveLeaseSnapshot: () => ({ projectId: "proj-1", drivingHere: lease.drivingHere }),
  subscribeDriveLeaseSnapshot: (listener: () => void) => {
    lease.listeners.add(listener);
    return () => lease.listeners.delete(listener);
  },
}));

vi.mock("@/store/hostConnectionStore", () => ({
  waitForHostConnected: () =>
    new Promise<void>((resolve) => {
      linkBack.resolve = resolve;
    }),
}));

vi.mock("@/utils/logger", () => ({ logError: vi.fn(), logWarn: vi.fn() }));

import { revokeHelpSession } from "../HelpSessionProvisioner";

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe("revokeHelpSession", () => {
  beforeEach(() => {
    mockRevokeSession.mockReset();
    lease.drivingHere = false;
    lease.listeners.clear();
    Object.defineProperty(globalThis, "window", {
      value: { electron: { help: { revokeSession: mockRevokeSession } } },
      writable: true,
      configurable: true,
    });
  });

  it("sends a revoke the host link lost again once the link is back", async () => {
    mockRevokeSession
      .mockRejectedValueOnce(new ClientAppError("OUTCOME_UNKNOWN", "link dropped"))
      .mockResolvedValue(undefined);

    revokeHelpSession("sess-1");
    await flush();
    // Not before the link is back.
    expect(mockRevokeSession).toHaveBeenCalledTimes(1);

    linkBack.resolve();
    await flush();
    expect(mockRevokeSession).toHaveBeenCalledTimes(2);
    expect(mockRevokeSession).toHaveBeenLastCalledWith("sess-1");
  });

  it("sends a revoke refused for not driving again once this view drives the project", async () => {
    mockRevokeSession
      .mockRejectedValueOnce(new ClientAppError("DRIVEN_ELSEWHERE", "not driving"))
      .mockResolvedValue(undefined);

    revokeHelpSession("sess-4");
    await flush();
    // Another view's lease changing hands isn't this view getting it back.
    for (const listener of [...lease.listeners]) listener();
    await flush();
    expect(mockRevokeSession).toHaveBeenCalledTimes(1);

    lease.drivingHere = true;
    for (const listener of [...lease.listeners]) listener();
    await flush();
    expect(mockRevokeSession).toHaveBeenCalledTimes(2);
    expect(lease.listeners.size).toBe(0);
  });

  it("never sends any other refused revoke again", async () => {
    mockRevokeSession.mockRejectedValue(new ClientAppError("SESSION_NOT_FOUND", "gone"));

    revokeHelpSession("sess-2");
    await flush();
    linkBack.resolve();
    await flush();

    expect(mockRevokeSession).toHaveBeenCalledTimes(1);
  });

  it("stops resending after a few lost attempts", async () => {
    mockRevokeSession.mockRejectedValue(new ClientAppError("HOST_DISCONNECTED", "down"));

    revokeHelpSession("sess-3");
    for (let i = 0; i < 6; i++) {
      await flush();
      linkBack.resolve();
    }
    await flush();

    expect(mockRevokeSession).toHaveBeenCalledTimes(4);
  });
});
