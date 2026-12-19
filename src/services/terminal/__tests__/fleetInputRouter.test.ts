// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  registerFleetInputBroadcastHandler,
  resetFleetInputBroadcastHandlerForTests,
  writeTerminalInputOrFleet,
} from "../fleetInputRouter";
import { _resetTerminalInputGateForTesting, setSwitchInputBlock } from "../inputGate";

const writeMock = vi.hoisted(() => vi.fn<(id: string, data: string) => void>());

vi.mock("@/clients", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/clients")>();
  return {
    ...actual,
    terminalClient: {
      ...actual.terminalClient,
      write: writeMock,
    },
  };
});

const PERSON = { source: "person" } as const;

describe("writeTerminalInputOrFleet", () => {
  beforeEach(() => {
    writeMock.mockReset();
    resetFleetInputBroadcastHandlerForTests();
    _resetTerminalInputGateForTesting();
  });

  it("hands nothing to the fleet or the terminal while the window switches hosts", () => {
    const handler = vi.fn(() => true);
    registerFleetInputBroadcastHandler(handler);
    setSwitchInputBlock({ kind: "switching", hostName: "studio-02" });

    writeTerminalInputOrFleet("t1", "y\r");

    expect(handler).not.toHaveBeenCalled();
    expect(writeMock).not.toHaveBeenCalled();
  });

  it("writes to the origin terminal when no fleet handler is registered", () => {
    writeTerminalInputOrFleet("t1", "hello");

    expect(writeMock).toHaveBeenCalledWith("t1", "hello", undefined);
  });

  it("does not single-write when the registered fleet handler accepts the input", () => {
    const handler = vi.fn(() => true);
    registerFleetInputBroadcastHandler(handler);

    writeTerminalInputOrFleet("t1", "npm test\r", PERSON);

    expect(handler).toHaveBeenCalledWith("t1", "npm test\r", PERSON);
    expect(writeMock).not.toHaveBeenCalled();
  });

  it("falls back to a single write when the fleet handler rejects the input", () => {
    const handler = vi.fn(() => false);
    registerFleetInputBroadcastHandler(handler);

    writeTerminalInputOrFleet("t1", "local-only", PERSON);

    expect(handler).toHaveBeenCalledWith("t1", "local-only", PERSON);
    expect(writeMock).toHaveBeenCalledWith("t1", "local-only", PERSON);
  });

  it("unregisters only the active handler", () => {
    const first = vi.fn(() => true);
    const second = vi.fn(() => true);
    const unregisterFirst = registerFleetInputBroadcastHandler(first);
    registerFleetInputBroadcastHandler(second);

    unregisterFirst();
    writeTerminalInputOrFleet("t1", "still-fleet");

    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith("t1", "still-fleet", undefined);
    expect(writeMock).not.toHaveBeenCalled();
  });

  it("ignores empty raw input", () => {
    const handler = vi.fn(() => true);
    registerFleetInputBroadcastHandler(handler);

    writeTerminalInputOrFleet("t1", "");

    expect(handler).not.toHaveBeenCalled();
    expect(writeMock).not.toHaveBeenCalled();
  });
});
