// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const notifyMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/notify", () => ({ notify: notifyMock }));

import { handGlobalCoordinationAsOffered } from "../handGlobalCoordination";

const setCoordinator = vi.fn<(slot: number, from?: number) => Promise<unknown[]>>();

describe("handGlobalCoordinationAsOffered (#18510)", () => {
  beforeEach(() => {
    notifyMock.mockReset();
    setCoordinator.mockReset().mockResolvedValue([]);
    (window as unknown as { electron: unknown }).electron = {
      help: { setGlobalAssistantCoordinator: setCoordinator },
    };
  });

  const offer = { from: 1, to: 2, fromSession: "s-a", toSession: "s-b" } as const;

  it("hands over between the runs the offer names, saying nothing when it moved", async () => {
    await handGlobalCoordinationAsOffered(offer);
    expect(setCoordinator).toHaveBeenCalledWith(2, 1, { from: "s-a", to: "s-b" });
    expect(notifyMock).not.toHaveBeenCalled();
  });

  it("tells the person main's own reason when it refused the move", async () => {
    // As the preload delivers it across the contextBridge: the fields in the message.
    const userMessage = "Session 1 no longer coordinates, so nothing was handed over.";
    setCoordinator.mockRejectedValueOnce(
      new Error(`[AppError|VALIDATION|${encodeURIComponent(userMessage)}] moved`)
    );
    await handGlobalCoordinationAsOffered(offer);
    expect(notifyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Coordination not handed over",
        message: "Session 1 no longer coordinates, so nothing was handed over.",
      })
    );
  });

  it("falls back to its own words for a failure that carries none", async () => {
    setCoordinator.mockRejectedValueOnce(new Error("Host unreachable"));
    await handGlobalCoordinationAsOffered(offer);
    expect(notifyMock.mock.calls[0]![0].message).toBe(
      "Daintree couldn't hand coordination over. Try again from the assistant panel."
    );
  });
});
