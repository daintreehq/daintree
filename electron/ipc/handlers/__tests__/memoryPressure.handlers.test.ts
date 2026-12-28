import { describe, it, expect, vi, beforeEach } from "vitest";

const ipcMainMock = vi.hoisted(() => ({
  handle: vi.fn(),
  removeHandler: vi.fn(),
}));

vi.mock("electron", () => ({ ipcMain: ipcMainMock }));

const utilsMock = vi.hoisted(() => ({
  typedHandle: (channel: string, handler: unknown) => {
    ipcMainMock.handle(channel, (_e: unknown, ...args: unknown[]) =>
      (handler as (...a: unknown[]) => unknown)(...args)
    );
    return () => ipcMainMock.removeHandler(channel);
  },
  typedHandleValidated: (
    channel: string,
    schema: { parse: (v: unknown) => unknown },
    handler: unknown
  ) => {
    ipcMainMock.handle(channel, (_e: unknown, payload: unknown) =>
      (handler as (p: unknown) => unknown)(schema.parse(payload))
    );
    return () => ipcMainMock.removeHandler(channel);
  },
  typedHandleWithContext: vi.fn(),
  typedHandleWithContextValidated: vi.fn(),
}));

vi.mock("../../utils.js", () => utilsMock);

const checkKernelPressureCriticalMock = vi.hoisted(() => vi.fn<() => Promise<boolean>>());
vi.mock("../../../services/SystemMemoryPressureMonitor.js", () => ({
  checkKernelPressureCritical: checkKernelPressureCriticalMock,
}));

const claimMock = vi.hoisted(() => vi.fn(() => true));
const releaseMock = vi.hoisted(() => vi.fn());
const setSilencedMock = vi.hoisted(() => vi.fn());
vi.mock("../../../window/systemMemoryPressureDelivery.js", () => ({
  claimSystemMemoryNotice: claimMock,
  releaseSystemMemoryNotice: releaseMock,
  setSystemMemoryNoticesSilenced: setSilencedMock,
}));

const settings = vi.hoisted((): { systemMemoryEnabled?: boolean } => ({}));
vi.mock("../../../store.js", () => ({ store: { get: () => settings } }));

import { registerMemoryPressureHandlers } from "../memoryPressure.js";
import { notificationSettingsWritten } from "../../../utils/notificationSettingsPatch.js";

function getHandler(channel: string): (...args: unknown[]) => unknown {
  const entry = ipcMainMock.handle.mock.calls.find(([ch]) => ch === channel);
  if (!entry) throw new Error(`no handler registered for ${channel}`);
  return (...args: unknown[]) => entry[1](null, ...args);
}

describe("registerMemoryPressureHandlers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete settings.systemMemoryEnabled;
  });

  it("follows the memory notice setting until disposed, absent meaning on (#18584)", () => {
    const dispose = registerMemoryPressureHandlers({} as never);
    expect(setSilencedMock).toHaveBeenLastCalledWith(false);

    settings.systemMemoryEnabled = false;
    notificationSettingsWritten();
    expect(setSilencedMock).toHaveBeenLastCalledWith(true);

    settings.systemMemoryEnabled = true;
    notificationSettingsWritten();
    expect(setSilencedMock).toHaveBeenLastCalledWith(false);

    dispose();
    const calls = setSilencedMock.mock.calls.length;
    settings.systemMemoryEnabled = false;
    notificationSettingsWritten();
    expect(setSilencedMock).toHaveBeenCalledTimes(calls);
  });

  it("starts silenced when the setting was left off", () => {
    settings.systemMemoryEnabled = false;
    registerMemoryPressureHandlers({} as never)();
    expect(setSilencedMock).toHaveBeenLastCalledWith(true);
  });

  it.each([true, false])("answers with the live kernel verdict (%s)", async (critical) => {
    checkKernelPressureCriticalMock.mockResolvedValue(critical);

    registerMemoryPressureHandlers({} as never);

    await expect(getHandler("system:is-memory-pressure-critical")()).resolves.toBe(critical);
    expect(checkKernelPressureCriticalMock).toHaveBeenCalledTimes(1);
  });

  it("answers a claim with the delivery's verdict and passes a release through (#18274)", () => {
    registerMemoryPressureHandlers({} as never);

    claimMock.mockReturnValueOnce(false);
    expect(
      getHandler("system:claim-memory-notice")({ episodeId: "episode-1", surface: "launch-bar" })
    ).toBe(false);
    expect(claimMock).toHaveBeenCalledWith("episode-1", "launch-bar");

    getHandler("system:release-memory-notice")({
      episodeId: "episode-1",
      surface: "critical-toast",
    });
    expect(releaseMock).toHaveBeenCalledWith("episode-1", "critical-toast");
  });

  it("refuses a surface it doesn't know", () => {
    registerMemoryPressureHandlers({} as never);

    expect(() =>
      getHandler("system:claim-memory-notice")({ episodeId: "episode-1", surface: "toast" })
    ).toThrow();
    expect(claimMock).not.toHaveBeenCalled();
  });

  it("unregisters its channels on dispose", () => {
    const dispose = registerMemoryPressureHandlers({} as never);
    dispose();
    expect(ipcMainMock.removeHandler).toHaveBeenCalledWith("system:is-memory-pressure-critical");
    expect(ipcMainMock.removeHandler).toHaveBeenCalledWith("system:claim-memory-notice");
    expect(ipcMainMock.removeHandler).toHaveBeenCalledWith("system:release-memory-notice");
  });
});
