import { afterEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";

const { hostModeNamespace } = await import("../hostMode.js");
const { registerRemoteService, _resetRemoteServicesForTest } =
  await import("../../../remote/runtime.js");

type Handler = (...args: unknown[]) => Promise<unknown>;
const ops = hostModeNamespace.ops as unknown as Record<
  string,
  { handler: Handler; schema?: z.ZodTypeAny }
>;

afterEach(() => {
  _resetRemoteServicesForTest();
});

describe("hostMode handlers", () => {
  it("reports nothing listening before the remote runtime starts", async () => {
    await expect(ops.getStatus!.handler()).resolves.toEqual({
      supported: false,
      enabled: false,
      startAtLogin: false,
      socketPath: null,
      listening: false,
      attachedClients: [],
      rows: [],
    });
    await expect(ops.setEnabled!.handler({ enabled: true })).rejects.toMatchObject({
      code: "UNSUPPORTED",
    });
    await expect(ops.runKeychainPreflight!.handler()).rejects.toMatchObject({
      code: "UNSUPPORTED",
    });
  });

  it("delegates to the running service", async () => {
    const service = {
      getStatus: vi.fn(async () => ({ supported: true })),
      setEnabled: vi.fn(async () => ({ enabled: true })),
      runKeychainPreflight: vi.fn(async () => ({ rows: [] })),
    };
    registerRemoteService("hostMode", service as never);
    await expect(ops.getStatus!.handler()).resolves.toEqual({ supported: true });
    await ops.setEnabled!.handler({ enabled: true, startAtLogin: true });
    expect(service.setEnabled).toHaveBeenCalledWith({ enabled: true, startAtLogin: true });
    await ops.runKeychainPreflight!.handler();
    expect(service.runKeychainPreflight).toHaveBeenCalled();
  });

  it("accepts start at login only as an explicit boolean", () => {
    const schema = ops.setEnabled!.schema!;
    expect(schema.safeParse({ enabled: true }).success).toBe(true);
    expect(schema.safeParse({ enabled: false, startAtLogin: false }).success).toBe(true);
    expect(schema.safeParse({ enabled: true, startAtLogin: "yes" }).success).toBe(false);
    expect(schema.safeParse({ enabled: "true" }).success).toBe(false);
    expect(schema.safeParse({ enabled: true, extra: 1 }).success).toBe(false);
  });

  it("disconnects one machine through the running service, and nothing before it runs", async () => {
    await expect(ops.disconnectClient!.handler({ clientId: "c1" })).resolves.toBe(false);
    const service = { disconnectClient: vi.fn(() => true) };
    registerRemoteService("hostMode", service as never);
    await expect(ops.disconnectClient!.handler({ clientId: "c1" })).resolves.toBe(true);
    expect(service.disconnectClient).toHaveBeenCalledWith("c1");
    // Already gone: the service's own answer, not a constant.
    service.disconnectClient.mockReturnValueOnce(false);
    await expect(ops.disconnectClient!.handler({ clientId: "c2" })).resolves.toBe(false);
  });

  it("takes only a Shell's client id, never this machine's own windows", () => {
    const schema = ops.disconnectClient!.schema!;
    expect(schema.safeParse({ clientId: "c1" }).success).toBe(true);
    expect(schema.safeParse({ clientId: "local" }).success).toBe(false);
    expect(schema.safeParse({ clientId: "" }).success).toBe(false);
    expect(schema.safeParse({ clientId: "x".repeat(257) }).success).toBe(false);
    expect(schema.safeParse({ clientId: "c1", extra: 1 }).success).toBe(false);
  });
});
