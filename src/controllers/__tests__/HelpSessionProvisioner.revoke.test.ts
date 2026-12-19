import { beforeEach, describe, expect, it, vi } from "vitest";
import { ClientAppError } from "@/utils/clientAppError";

const { linkBack, mockRevokeSession } = vi.hoisted(() => ({
  linkBack: { resolve: () => {} },
  mockRevokeSession: vi.fn<(sessionId: string) => Promise<void>>(),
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

  it("never sends a refused revoke again", async () => {
    mockRevokeSession.mockRejectedValue(new ClientAppError("DRIVEN_ELSEWHERE", "not driving"));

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
