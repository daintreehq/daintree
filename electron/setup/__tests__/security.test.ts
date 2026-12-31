import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

type PermissionRequestHandler = (
  wc: Electron.WebContents,
  permission: string,
  callback: (granted: boolean) => void,
  details: { requestingUrl?: string }
) => void;

type PermissionCheckHandler = (
  wc: Electron.WebContents | null,
  permission: string,
  requestingOrigin: string,
  details: Record<string, unknown>
) => boolean;

function createMockSession() {
  return {
    setPermissionRequestHandler: vi.fn<(handler: PermissionRequestHandler | null) => void>(),
    setPermissionCheckHandler: vi.fn<(handler: PermissionCheckHandler | null) => void>(),
  };
}

const {
  defaultSession,
  browserSession,
  daintreeAppSession,
  sessionCreatedListeners,
  appMock,
  ipcMainMock,
} = vi.hoisted(() => {
  return {
    defaultSession: createMockSession(),
    browserSession: createMockSession(),
    daintreeAppSession: createMockSession(),
    sessionCreatedListeners: [] as Array<
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (ses: any) => void
    >,
    appMock: { isPackaged: false } as { isPackaged: boolean; on: ReturnType<typeof vi.fn> },
    ipcMainMock: {
      handle: vi.fn(),
      handleOnce: vi.fn(),
      on: vi.fn(),
      removeListener: vi.fn(),
      removeAllListeners: vi.fn(),
      off: vi.fn(),
    },
  };
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
appMock.on = vi.fn((event: string, listener: (ses: any) => void) => {
  if (event === "session-created") {
    sessionCreatedListeners.push(listener);
  }
});

const prepareClipboardRead = vi.hoisted(() => vi.fn<() => Promise<boolean>>());
vi.mock("../../services/clipboardPreflight.js", () => ({
  prepareClipboardRead,
}));

vi.mock("electron", () => ({
  app: appMock,
  ipcMain: ipcMainMock,
  session: {
    defaultSession,
    fromPartition: vi.fn((partition: string) => {
      if (partition === "persist:browser") return browserSession;
      if (partition === "persist:daintree") return daintreeAppSession;
      return createMockSession();
    }),
  },
}));

vi.mock("../../../shared/utils/trustedRenderer.js", () => ({
  isTrustedRendererUrl: vi.fn(() => true),
}));

vi.mock("../../services/TelemetryService.js", () => ({
  getCurrentCorrelationId: vi.fn(() => "test-correlation-id"),
}));

import {
  setupPermissionLockdown,
  enforceIpcSenderValidation,
  sanitizeErrorForRenderer,
  validateIpcInvokeEnvelope,
  isProvablyWithinPayloadBudget,
  MAX_IPC_ARG_COUNT,
  PAYLOAD_BUDGETS,
  DEFAULT_PAYLOAD_BUDGET,
  _resetPermissionLockdownForTesting,
} from "../security.js";
import { channelToCategory } from "../../ipc/utils.js";
import { assertIpcSecurityReady, _resetIpcGuardForTesting } from "../../ipc/ipcGuard.js";
import { AppError } from "../../utils/errorTypes.js";
import { PLUGIN_INVOKE_MAX_ARGS_BYTES } from "../../../shared/config/pluginBudgets.js";
import { deserializeError } from "../../../shared/utils/ipcErrorSerialization.js";
import { observeIpcEnvelopeRejections } from "../../ipc/envelopeRejections.js";
import {
  buildBrowserPartition,
  partitionProjectKey,
  remotePartitionKeyPrefix,
} from "../../../shared/utils/partitionUtils.js";
import { session } from "electron";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockWebContents = {} as any;

function getRequestHandler(mock: ReturnType<typeof createMockSession>): PermissionRequestHandler {
  const calls = mock.setPermissionRequestHandler.mock.calls;
  return calls[calls.length - 1][0] as PermissionRequestHandler;
}

function getCheckHandler(mock: ReturnType<typeof createMockSession>): PermissionCheckHandler {
  const calls = mock.setPermissionCheckHandler.mock.calls;
  return calls[calls.length - 1][0] as PermissionCheckHandler;
}

function testPermissionRequest(
  handler: PermissionRequestHandler,
  permission: string,
  url = "http://localhost:3000"
): boolean {
  const callback = vi.fn<(granted: boolean) => void>();
  handler(mockWebContents, permission, callback, { requestingUrl: url });
  expect(callback).toHaveBeenCalledTimes(1);
  return callback.mock.calls[0][0];
}

describe("setupPermissionLockdown", () => {
  const platform = process.platform;
  const setPlatform = (value: string) =>
    Object.defineProperty(process, "platform", { value, configurable: true });

  afterEach(() => setPlatform(platform));

  beforeEach(() => {
    vi.clearAllMocks();
    setPlatform("linux");
    sessionCreatedListeners.length = 0;
    _resetPermissionLockdownForTesting();
  });

  describe("clipboard-read on macOS", () => {
    function request(permission: string) {
      setPlatform("darwin");
      setupPermissionLockdown();
      const callback = vi.fn<(granted: boolean) => void>();
      getRequestHandler(defaultSession)(mockWebContents, permission, callback, {});
      return callback;
    }

    it.each([true, false])("holds the grant until the clipboard is ready: %s", async (ready) => {
      let answer!: (ready: boolean) => void;
      prepareClipboardRead.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      const callback = request("clipboard-read");
      await Promise.resolve();
      expect(callback).not.toHaveBeenCalled();
      answer(ready);
      await vi.waitFor(() => expect(callback).toHaveBeenCalledExactlyOnceWith(ready));
    });

    it("refuses the read when readiness can't be told", async () => {
      prepareClipboardRead.mockRejectedValue(new Error("no pasteboard"));
      const callback = request("clipboard-read");
      await vi.waitFor(() => expect(callback).toHaveBeenCalledExactlyOnceWith(false));
    });

    it("never prepares a clipboard for a session that may not read it", () => {
      setPlatform("darwin");
      setupPermissionLockdown();
      const ses = createMockSession();
      sessionCreatedListeners[0]!({ ...ses, partition: "persist:browser-x" });
      expect(testPermissionRequest(getRequestHandler(ses), "clipboard-read")).toBe(false);
      expect(prepareClipboardRead).not.toHaveBeenCalled();
    });

    it("answers clipboard writes at once", () => {
      expect(request("clipboard-sanitized-write")).toHaveBeenCalledExactlyOnceWith(true);
      expect(prepareClipboardRead).not.toHaveBeenCalled();
    });
  });

  it("configures handlers on default and daintree-app sessions eagerly", () => {
    setupPermissionLockdown();

    expect(defaultSession.setPermissionRequestHandler).toHaveBeenCalledTimes(1);
    expect(defaultSession.setPermissionCheckHandler).toHaveBeenCalledTimes(1);
    expect(daintreeAppSession.setPermissionRequestHandler).toHaveBeenCalledTimes(1);
    expect(daintreeAppSession.setPermissionCheckHandler).toHaveBeenCalledTimes(1);
  });

  it("does not eagerly configure the browser session — it is locked down lazily per project", () => {
    setupPermissionLockdown();

    // Browser sessions are now per-project (persist:browser-*) and created on
    // demand at will-attach-webview time, so they are locked down via the
    // session-created handler rather than eagerly here (#9965).
    expect(browserSession.setPermissionRequestHandler).not.toHaveBeenCalled();
    expect(browserSession.setPermissionCheckHandler).not.toHaveBeenCalled();
  });

  describe("default session (trusted)", () => {
    it("allows clipboard-read", () => {
      setupPermissionLockdown();
      const handler = getRequestHandler(defaultSession);
      expect(testPermissionRequest(handler, "clipboard-read")).toBe(true);
    });

    it("denies geolocation", () => {
      setupPermissionLockdown();
      const handler = getRequestHandler(defaultSession);
      expect(testPermissionRequest(handler, "geolocation")).toBe(false);
    });

    it("denies unknown permission types", () => {
      setupPermissionLockdown();
      const handler = getRequestHandler(defaultSession);
      expect(testPermissionRequest(handler, "unknown")).toBe(false);
    });

    it("check handler allows trusted permissions", () => {
      setupPermissionLockdown();
      const handler = getCheckHandler(defaultSession);
      expect(handler(mockWebContents, "clipboard-read", "app://daintree", {})).toBe(true);
      expect(handler(mockWebContents, "clipboard-sanitized-write", "app://daintree", {})).toBe(
        true
      );
      expect(handler(mockWebContents, "media", "app://daintree", {})).toBe(true);
    });

    it("check handler denies untrusted permissions", () => {
      setupPermissionLockdown();
      const handler = getCheckHandler(defaultSession);
      expect(handler(mockWebContents, "geolocation", "app://daintree", {})).toBe(false);
      expect(handler(mockWebContents, "midi", "app://daintree", {})).toBe(false);
      expect(handler(mockWebContents, "serial", "app://daintree", {})).toBe(false);
      expect(handler(mockWebContents, "hid", "app://daintree", {})).toBe(false);
    });
  });

  describe("browser session (untrusted)", () => {
    // Browser sessions are per-project (persist:browser-*) and locked down lazily
    // via the session-created handler, so drive a dynamic session through it.
    function lockdownDynamicBrowserSession(partition = "persist:browser-myproject") {
      setupPermissionLockdown();
      const dynamicBrowserSession = createMockSession();
      Object.defineProperty(dynamicBrowserSession, "partition", { value: partition });
      sessionCreatedListeners[0](dynamicBrowserSession);
      return dynamicBrowserSession;
    }

    it("denies all permissions via request handler", () => {
      const handler = getRequestHandler(lockdownDynamicBrowserSession());
      expect(testPermissionRequest(handler, "clipboard-read")).toBe(false);
      expect(testPermissionRequest(handler, "clipboard-sanitized-write")).toBe(false);
      expect(testPermissionRequest(handler, "media")).toBe(false);
      expect(testPermissionRequest(handler, "geolocation")).toBe(false);
      expect(testPermissionRequest(handler, "notifications")).toBe(false);
    });

    it("denies all permissions via check handler", () => {
      const handler = getCheckHandler(lockdownDynamicBrowserSession());
      expect(handler(mockWebContents, "clipboard-read", "http://localhost:3000", {})).toBe(false);
      expect(handler(mockWebContents, "media", "http://localhost:3000", {})).toBe(false);
    });
    it("grants a host's project panel nothing", () => {
      const panel = getRequestHandler(
        lockdownDynamicBrowserSession(
          buildBrowserPartition(partitionProjectKey("-portal", "studio"))
        )
      );
      expect(testPermissionRequest(panel, "clipboard-sanitized-write")).toBe(false);
    });
  });

  describe("retired Portal sessions", () => {
    it("never opens persist:portal", () => {
      setupPermissionLockdown();
      const opened = vi.mocked(session.fromPartition).mock.calls.map(([partition]) => partition);
      expect(opened).toContain("persist:daintree");
      expect(opened).not.toContain("persist:portal");
    });

    it.each([
      ["persist:portal"],
      [buildBrowserPartition(`${remotePartitionKeyPrefix("studio")}-portal`)],
    ])("default-locks %s like any other untrusted session", (partition) => {
      setupPermissionLockdown();
      const retired = createMockSession();
      Object.defineProperty(retired, "partition", { value: partition });

      sessionCreatedListeners[0](retired);

      expect(testPermissionRequest(getRequestHandler(retired), "clipboard-sanitized-write")).toBe(
        false
      );
      expect(getCheckHandler(retired)(mockWebContents, "clipboard-sanitized-write", "", {})).toBe(
        false
      );
    });
  });

  describe("daintree-app session (trusted)", () => {
    it("allows clipboard-read, clipboard-sanitized-write, and media", () => {
      setupPermissionLockdown();
      const handler = getRequestHandler(daintreeAppSession);
      expect(testPermissionRequest(handler, "clipboard-read")).toBe(true);
      expect(testPermissionRequest(handler, "clipboard-sanitized-write")).toBe(true);
      expect(testPermissionRequest(handler, "media")).toBe(true);
    });

    it("denies untrusted permissions", () => {
      setupPermissionLockdown();
      const handler = getRequestHandler(daintreeAppSession);
      expect(testPermissionRequest(handler, "geolocation")).toBe(false);
      expect(testPermissionRequest(handler, "notifications")).toBe(false);
      expect(testPermissionRequest(handler, "fileSystem")).toBe(false);
    });

    it("check handler grants trusted and denies untrusted", () => {
      setupPermissionLockdown();
      const handler = getCheckHandler(daintreeAppSession);
      expect(handler(mockWebContents, "clipboard-read", "app://daintree", {})).toBe(true);
      expect(handler(mockWebContents, "media", "app://daintree", {})).toBe(true);
      expect(handler(mockWebContents, "geolocation", "app://daintree", {})).toBe(false);
    });
  });

  describe("dynamic session-created handler", () => {
    it("locks down dev-preview partitions", () => {
      setupPermissionLockdown();
      const devPreviewSession = createMockSession();
      Object.defineProperty(devPreviewSession, "partition", {
        value: "persist:dev-preview-myproject",
      });

      sessionCreatedListeners[0](devPreviewSession);

      expect(devPreviewSession.setPermissionRequestHandler).toHaveBeenCalledTimes(1);
      expect(devPreviewSession.setPermissionCheckHandler).toHaveBeenCalledTimes(1);

      const handler = getRequestHandler(devPreviewSession);
      expect(testPermissionRequest(handler, "clipboard-read")).toBe(false);
      expect(testPermissionRequest(handler, "media")).toBe(false);
    });

    it("does not double-lock daintree-app partition via session-created (eagerly locked)", () => {
      setupPermissionLockdown();
      const dynamicDaintreeSession = createMockSession();
      Object.defineProperty(dynamicDaintreeSession, "partition", {
        value: "persist:daintree",
      });

      sessionCreatedListeners[0](dynamicDaintreeSession);

      expect(dynamicDaintreeSession.setPermissionRequestHandler).not.toHaveBeenCalled();
      expect(dynamicDaintreeSession.setPermissionCheckHandler).not.toHaveBeenCalled();
    });

    it("default-locks sessions with missing partition property", () => {
      setupPermissionLockdown();
      const noPartitionSession = createMockSession();

      sessionCreatedListeners[0](noPartitionSession);

      expect(noPartitionSession.setPermissionRequestHandler).toHaveBeenCalledTimes(1);
      expect(noPartitionSession.setPermissionCheckHandler).toHaveBeenCalledTimes(1);
    });

    it("default-locks unknown partitions", () => {
      setupPermissionLockdown();
      const unknownSession = createMockSession();
      Object.defineProperty(unknownSession, "partition", { value: "persist:custom" });

      sessionCreatedListeners[0](unknownSession);

      expect(unknownSession.setPermissionRequestHandler).toHaveBeenCalledTimes(1);
      expect(unknownSession.setPermissionCheckHandler).toHaveBeenCalledTimes(1);
    });

    it("skips a legacy per-project partition in session-created", () => {
      setupPermissionLockdown();
      const projectSession = createMockSession();
      Object.defineProperty(projectSession, "partition", {
        value: "persist:project-legacy",
      });

      sessionCreatedListeners[0](projectSession);

      expect(projectSession.setPermissionRequestHandler).not.toHaveBeenCalled();
      expect(projectSession.setPermissionCheckHandler).not.toHaveBeenCalled();
    });
  });

  describe("idempotency", () => {
    it("does not register duplicate session-created listeners on repeated calls", () => {
      setupPermissionLockdown();
      setupPermissionLockdown();

      expect(sessionCreatedListeners).toHaveLength(1);
    });
  });

  describe("denial logging", () => {
    it("logs denied permission requests with context", () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      setupPermissionLockdown();

      const handler = getRequestHandler(defaultSession);
      testPermissionRequest(handler, "geolocation", "http://localhost:3000");

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("[SECURITY] Permission denied: geolocation")
      );
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("session=default"));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("url=http://localhost:3000"));
      warnSpy.mockRestore();
    });

    it("logs denied permission checks with origin", () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      setupPermissionLockdown();

      const handler = getCheckHandler(defaultSession);
      handler(mockWebContents, "geolocation", "http://localhost:3000", {});

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("[SECURITY] Permission denied: geolocation")
      );
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("handler=check"));
      warnSpy.mockRestore();
    });

    it("does not log when request permission is granted", () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      setupPermissionLockdown();

      const handler = getRequestHandler(defaultSession);
      testPermissionRequest(handler, "clipboard-read", "app://daintree");

      expect(warnSpy).not.toHaveBeenCalled();
      warnSpy.mockRestore();
    });

    it("logs denials on untrusted sessions", () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      setupPermissionLockdown();

      const dynamicBrowserSession = createMockSession();
      Object.defineProperty(dynamicBrowserSession, "partition", {
        value: "persist:browser-myproject",
      });
      sessionCreatedListeners[0](dynamicBrowserSession);

      const handler = getRequestHandler(dynamicBrowserSession);
      testPermissionRequest(handler, "media", "http://example.com");

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("[SECURITY] Permission denied: media")
      );
      // The untrusted lockdown labels denials with the dynamic partition string.
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("session=persist:browser-"));
      warnSpy.mockRestore();
    });

    it("handles missing requestingUrl gracefully", () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      setupPermissionLockdown();

      const handler = getRequestHandler(defaultSession);
      handler(mockWebContents, "geolocation", (granted) => granted, {});

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("url=unknown"));
      warnSpy.mockRestore();
    });
  });
});

describe("enforceIpcSenderValidation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetIpcGuardForTesting();
    appMock.isPackaged = false;
    // Reset wrapped handles so each test starts with a fresh vi.fn()
    ipcMainMock.handle = vi.fn();
    ipcMainMock.handleOnce = vi.fn();
    ipcMainMock.on = vi.fn();
    ipcMainMock.removeListener = vi.fn();
    ipcMainMock.removeAllListeners = vi.fn();
    ipcMainMock.off = vi.fn();
  });

  it("marks the IPC guard ready so subsequent registrations pass", () => {
    expect(() => assertIpcSecurityReady("any:channel")).toThrow(/Fix bootstrap order/);

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    enforceIpcSenderValidation();
    logSpy.mockRestore();

    expect(() => assertIpcSecurityReady("any:channel")).not.toThrow();
  });

  it("scrubs secrets from serialized.message and serialized.userMessage in packaged builds", async () => {
    appMock.isPackaged = true;
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    // Capture the original vi.fn before enforceIpcSenderValidation reassigns the property
    const originalHandle = ipcMainMock.handle;
    enforceIpcSenderValidation();

    const githubPat = `ghp_${"A".repeat(40)}`;
    const anthropicKey = `sk-ant-${"a".repeat(95)}`;
    const failingHandler = () => {
      const err = new Error(`token leak: ${githubPat}`) as Error & { userMessage?: string };
      err.userMessage = `please rotate ${anthropicKey}`;
      throw err;
    };
    // The reassigned ipcMain.handle is the wrapper; calling it forwards to originalHandle (the vi.fn)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ipcMainMock.handle("test:channel", failingHandler as any);

    const lastCall = originalHandle.mock.calls[originalHandle.mock.calls.length - 1];
    expect(lastCall).toBeDefined();
    const wrappedListener = lastCall[1] as (event: unknown, ...args: unknown[]) => Promise<unknown>;
    const fakeEvent = { senderFrame: { url: "http://localhost:3000" } };
    const envelope = (await wrappedListener(fakeEvent)) as {
      ok: false;
      error: { message: string; userMessage?: string };
    };

    expect(envelope.ok).toBe(false);
    expect(envelope.error.message).toContain("[REDACTED]");
    expect(envelope.error.message).not.toContain(githubPat);
    expect(envelope.error.userMessage).toContain("[REDACTED]");
    expect(envelope.error.userMessage).not.toContain(anthropicKey);

    logSpy.mockRestore();
    errSpy.mockRestore();
  });

  it("omits correlationId when getCurrentCorrelationId returns undefined", async () => {
    appMock.isPackaged = true;
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    // Arrange: simulate dev / unconfigured — getCurrentCorrelationId returns undefined
    const { getCurrentCorrelationId } = await import("../../services/TelemetryService.js");
    (getCurrentCorrelationId as ReturnType<typeof vi.fn>).mockReturnValueOnce(undefined);

    const originalHandle = ipcMainMock.handle;
    enforceIpcSenderValidation();

    const failingHandler = () => {
      throw new Error("oops");
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ipcMainMock.handle("test:channel", failingHandler as any);

    const lastCall = originalHandle.mock.calls[originalHandle.mock.calls.length - 1];
    const wrappedListener = lastCall[1] as (event: unknown, ...args: unknown[]) => Promise<unknown>;
    const fakeEvent = { senderFrame: { url: "http://localhost:3000" } };
    const envelope = (await wrappedListener(fakeEvent)) as {
      ok: false;
      error: { message: string; correlationId?: string };
    };

    expect(envelope.ok).toBe(false);
    expect(envelope.error.correlationId).toBeUndefined();

    logSpy.mockRestore();
    errSpy.mockRestore();
  });

  it("strips sensitive fields while preserving correlationId in packaged builds", async () => {
    appMock.isPackaged = true;
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const originalHandle = ipcMainMock.handle;
    enforceIpcSenderValidation();

    const failingHandler = () => {
      const err = Object.assign(new Error("sensitive"), {
        path: "/Users/alice/secrets/keys.env",
        context: { secret: "value" },
        cause: new Error("nested secret"),
        stack: "Error: sensitive\n    at sensitive.ts:1:1",
        customProperty: "should be stripped",
      });
      throw err;
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ipcMainMock.handle("test:channel", failingHandler as any);

    const lastCall = originalHandle.mock.calls[originalHandle.mock.calls.length - 1];
    const wrappedListener = lastCall[1] as (event: unknown, ...args: unknown[]) => Promise<unknown>;
    const fakeEvent = { senderFrame: { url: "http://localhost:3000" } };
    const envelope = (await wrappedListener(fakeEvent)) as {
      ok: false;
      error: {
        message: string;
        correlationId?: string;
        stack?: string;
        path?: string;
        context?: Record<string, unknown>;
        cause?: unknown;
        properties?: Record<string, unknown>;
      };
    };

    expect(envelope.ok).toBe(false);
    // correlationId survives
    expect(envelope.error.correlationId).toBe("test-correlation-id");
    // sensitive fields stripped
    expect(envelope.error.stack).toBeUndefined();
    expect(envelope.error.path).toBeUndefined();
    expect(envelope.error.context).toBeUndefined();
    expect(envelope.error.cause).toBeUndefined();
    expect(envelope.error.properties).toBeUndefined();

    logSpy.mockRestore();
    errSpy.mockRestore();
  });

  it("preserves a clean serialized.userMessage in packaged builds", async () => {
    appMock.isPackaged = true;
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const originalHandle = ipcMainMock.handle;
    enforceIpcSenderValidation();

    const failingHandler = () => {
      const err = new Error("plain error") as Error & { userMessage?: string };
      err.userMessage = "Please try again later";
      throw err;
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ipcMainMock.handle("test:channel", failingHandler as any);

    const lastCall = originalHandle.mock.calls[originalHandle.mock.calls.length - 1];
    const wrappedListener = lastCall[1] as (event: unknown, ...args: unknown[]) => Promise<unknown>;
    const fakeEvent = { senderFrame: { url: "http://localhost:3000" } };
    const envelope = (await wrappedListener(fakeEvent)) as {
      error: { userMessage?: string };
    };

    expect(envelope.error.userMessage).toBe("Please try again later");

    logSpy.mockRestore();
    errSpy.mockRestore();
  });
});

describe("validateIpcInvokeEnvelope", () => {
  it("throws ARG_COUNT_EXCEEDED when args exceed MAX_IPC_ARG_COUNT", () => {
    const tooMany = Array.from({ length: MAX_IPC_ARG_COUNT + 1 }, (_, i) => i);
    let caught: unknown;
    try {
      validateIpcInvokeEnvelope("any:channel", tooMany);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).code).toBe("ARG_COUNT_EXCEEDED");
    expect((caught as AppError).context).toMatchObject({
      channel: "any:channel",
      argCount: MAX_IPC_ARG_COUNT + 1,
      maxArgCount: MAX_IPC_ARG_COUNT,
    });
  });

  it("accepts arg counts at the cap", () => {
    const atCap = Array.from({ length: MAX_IPC_ARG_COUNT }, (_, i) => i);
    expect(() => validateIpcInvokeEnvelope("any:channel", atCap)).not.toThrow();
  });

  it("throws PAYLOAD_TOO_LARGE on uncategorized channel above DEFAULT_PAYLOAD_BUDGET", () => {
    const oversize = "x".repeat(DEFAULT_PAYLOAD_BUDGET + 1024);
    let caught: unknown;
    try {
      validateIpcInvokeEnvelope("uncategorized:channel", [oversize]);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).code).toBe("PAYLOAD_TOO_LARGE");
    const ctx = (caught as AppError).context as { category: string | null; budget: number };
    expect(ctx.category).toBeNull();
    expect(ctx.budget).toBe(DEFAULT_PAYLOAD_BUDGET);
  });

  it("applies tighter budget on terminalSpawn category", () => {
    const oversize = "x".repeat(PAYLOAD_BUDGETS.terminalSpawn + 1024);
    let caught: unknown;
    try {
      validateIpcInvokeEnvelope("terminal:spawn", [oversize]);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).code).toBe("PAYLOAD_TOO_LARGE");
    const ctx = (caught as AppError).context as { category: string; budget: number };
    expect(ctx.category).toBe("terminalSpawn");
    expect(ctx.budget).toBe(PAYLOAD_BUDGETS.terminalSpawn);
  });

  it("allows large payloads on fileOps category up to the 4 MB budget", () => {
    const justUnderFileOpsBudget = "x".repeat(PAYLOAD_BUDGETS.fileOps - 1024);
    expect(() =>
      validateIpcInvokeEnvelope("copytree:get-file-tree", [justUnderFileOpsBudget])
    ).not.toThrow();
  });

  it("falls through silently when JSON.stringify cannot serialize args", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => validateIpcInvokeEnvelope("any:channel", [circular])).not.toThrow();
  });

  it("falls through silently when a typed array is nested inside a plain object", () => {
    const buf = new Uint8Array(DEFAULT_PAYLOAD_BUDGET + 1024);
    expect(() => validateIpcInvokeEnvelope("any:channel", [{ blob: buf }])).not.toThrow();
  });

  it("falls through silently when payload contains a Map or Set", () => {
    expect(() => validateIpcInvokeEnvelope("any:channel", [new Map()])).not.toThrow();
    expect(() => validateIpcInvokeEnvelope("any:channel", [new Set([1, 2, 3])])).not.toThrow();
  });

  it("does not let BigInt silently bypass the byte budget", () => {
    const oversize = "x".repeat(DEFAULT_PAYLOAD_BUDGET + 1024);
    let caught: unknown;
    try {
      validateIpcInvokeEnvelope("any:channel", [{ data: oversize, n: 1n }]);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).code).toBe("PAYLOAD_TOO_LARGE");
  });

  it("rejects oversize payloads on artifact:apply-patch above the artifactOps budget", () => {
    const oversize = "x".repeat(PAYLOAD_BUDGETS.artifactOps + 1024);
    let caught: unknown;
    try {
      validateIpcInvokeEnvelope("artifact:apply-patch", [oversize]);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).code).toBe("PAYLOAD_TOO_LARGE");
    expect((caught as AppError).context).toMatchObject({ category: "artifactOps" });
  });

  it("accepts artifact:apply-patch payloads under the artifactOps budget", () => {
    const justUnder = "x".repeat(PAYLOAD_BUDGETS.artifactOps - 4096);
    expect(() => validateIpcInvokeEnvelope("artifact:apply-patch", [justUnder])).not.toThrow();
  });
});

describe("enforceIpcSenderValidation envelope guards", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetIpcGuardForTesting();
    appMock.isPackaged = false;
    ipcMainMock.handle = vi.fn();
    ipcMainMock.handleOnce = vi.fn();
    ipcMainMock.on = vi.fn();
    ipcMainMock.removeListener = vi.fn();
    ipcMainMock.removeAllListeners = vi.fn();
    ipcMainMock.off = vi.fn();
  });

  async function invokeWrappedHandle(
    register: "handle" | "handleOnce",
    channel: string,
    listener: (...args: unknown[]) => unknown,
    invokeArgs: unknown[]
  ): Promise<{ ok: boolean; error?: { code?: string } }> {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const original = register === "handle" ? ipcMainMock.handle : ipcMainMock.handleOnce;
      enforceIpcSenderValidation();
      const wrapper = register === "handle" ? ipcMainMock.handle : ipcMainMock.handleOnce;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      wrapper(channel, listener as any);
      const lastCall = original.mock.calls[original.mock.calls.length - 1];
      const wrappedListener = lastCall[1] as (
        event: unknown,
        ...args: unknown[]
      ) => Promise<unknown>;
      const fakeEvent = { senderFrame: { url: "http://localhost:3000" } };
      return (await wrappedListener(fakeEvent, ...invokeArgs)) as {
        ok: boolean;
        error?: { code?: string };
      };
    } finally {
      logSpy.mockRestore();
    }
  }

  it("rejects ipcMain.handle calls that exceed the arg-count cap", async () => {
    const handler = vi.fn();
    const tooMany = Array.from({ length: MAX_IPC_ARG_COUNT + 1 }, (_, i) => i);
    const envelope = await invokeWrappedHandle("handle", "test:channel", handler, tooMany);
    expect(envelope.ok).toBe(false);
    expect(envelope.error?.code).toBe("ARG_COUNT_EXCEEDED");
    expect(handler).not.toHaveBeenCalled();
  });

  it("invokes the listener for valid envelopes", async () => {
    const handler = vi.fn().mockReturnValue("ok");
    const envelope = await invokeWrappedHandle("handle", "test:channel", handler, [{ a: 1 }]);
    expect(envelope.ok).toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("applies the same guards to ipcMain.handleOnce", async () => {
    const handler = vi.fn();
    const tooMany = Array.from({ length: MAX_IPC_ARG_COUNT + 1 }, (_, i) => i);
    const envelope = await invokeWrappedHandle("handleOnce", "once:channel", handler, tooMany);
    expect(envelope.ok).toBe(false);
    expect(envelope.error?.code).toBe("ARG_COUNT_EXCEEDED");
    expect(handler).not.toHaveBeenCalled();
  });

  it("preserves PAYLOAD_TOO_LARGE through the packaged-build prod-strip path", async () => {
    appMock.isPackaged = true;
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const handler = vi.fn();
    const oversize = "x".repeat(DEFAULT_PAYLOAD_BUDGET + 1024);
    const envelope = (await invokeWrappedHandle("handle", "test:channel", handler, [oversize])) as {
      ok: boolean;
      error?: { code?: string; context?: unknown };
    };
    expect(envelope.ok).toBe(false);
    expect(envelope.error?.code).toBe("PAYLOAD_TOO_LARGE");
    // context is stripped in packaged builds — must not leak budget/bytes
    expect(envelope.error?.context).toBeUndefined();
    errSpy.mockRestore();
  });

  it("lets plugin:invoke carry args up to the plugin args cap, past the default budget", async () => {
    const handler = vi.fn().mockReturnValue("ok");
    const args = "x".repeat(PLUGIN_INVOKE_MAX_ARGS_BYTES - 1024);
    expect(args.length).toBeGreaterThan(DEFAULT_PAYLOAD_BUDGET);
    const envelope = await invokeWrappedHandle("handle", "plugin:invoke", handler, [
      "acme.demo",
      "save",
      args,
    ]);
    expect(envelope.ok).toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "rejects a plugin:invoke envelope far past the cap with a readable plugin error (packaged: %s)",
    async (packaged) => {
      appMock.isPackaged = packaged;
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const handler = vi.fn();
        const oversize = "x".repeat(PAYLOAD_BUDGETS.pluginInvoke + 1024);
        const envelope = (await invokeWrappedHandle("handle", "plugin:invoke", handler, [
          "acme.demo",
          "save",
          oversize,
        ])) as { ok: boolean; error?: Parameters<typeof deserializeError>[0] };
        expect(envelope.ok).toBe(false);
        expect(handler).not.toHaveBeenCalled();
        // Not an AppError, so the preload rethrows it through deserializeError
        // rather than the encoded `[AppError|…]` prefix.
        expect(envelope.error?.name).toBe("PluginPayloadTooLargeError");
        const error = deserializeError(envelope.error!);
        expect(error.message).toMatch(
          new RegExp(
            `^PLUGIN_PAYLOAD_TOO_LARGE: plugin "acme\\.demo" arguments to "save" exceeds the ${PAYLOAD_BUDGETS.pluginInvoke}-byte limit \\(at least \\d+ bytes\\)$`
          )
        );
      } finally {
        errSpy.mockRestore();
      }
    }
  );

  it("tells the channel's observer about an envelope it refused, and only that", async () => {
    const observer = vi.fn();
    const stopObserving = observeIpcEnvelopeRejections("plugin:invoke", observer);
    try {
      const oversize = "x".repeat(PAYLOAD_BUDGETS.pluginInvoke + 1024);
      const refused = await invokeWrappedHandle("handle", "plugin:invoke", vi.fn(), [
        "acme.demo",
        "save",
        oversize,
      ]);
      expect(refused.ok).toBe(false);
      expect(observer).toHaveBeenCalledTimes(1);
      const [event, args, error] = observer.mock.calls[0]!;
      expect(event).toMatchObject({ senderFrame: { url: "http://localhost:3000" } });
      expect((args as unknown[]).slice(0, 2)).toEqual(["acme.demo", "save"]);
      expect((error as Error).name).toBe("PluginPayloadTooLargeError");
    } finally {
      stopObserving();
    }
  });

  it("leaves a failure inside the handler to the handler, not the envelope observer", async () => {
    const observer = vi.fn();
    const stopObserving = observeIpcEnvelopeRejections("plugin:invoke", observer);
    try {
      const failing = vi.fn(() => {
        throw new Error("handler failed");
      });
      await invokeWrappedHandle("handleOnce", "plugin:invoke", failing, ["acme.demo", "save"]);
      expect(failing).toHaveBeenCalledTimes(1);
      expect(observer).not.toHaveBeenCalled();
    } finally {
      stopObserving();
    }
  });

  it("never echoes an oversized plugin id or channel back in the rejection", async () => {
    const handler = vi.fn();
    const hugeName = "n".repeat(PAYLOAD_BUDGETS.pluginInvoke + 1024);
    const envelope = (await invokeWrappedHandle("handle", "plugin:invoke", handler, [
      hugeName,
      hugeName,
    ])) as { ok: boolean; error?: { message: string } };
    expect(envelope.ok).toBe(false);
    expect(envelope.error!.message.length).toBeLessThan(512);
    expect(envelope.error!.message).toContain('plugin "<unknown>" arguments to "<unknown>"');
  });
});

describe("sanitizeErrorForRenderer", () => {
  it("strips POSIX user paths", () => {
    const out = sanitizeErrorForRenderer("ENOENT: no file at /Users/alice/secret/code.ts");
    expect(out).toContain("<path>");
    expect(out).not.toContain("/Users/alice/secret/code.ts");
  });

  it("strips Windows paths", () => {
    const out = sanitizeErrorForRenderer("Cannot open C:\\Users\\bob\\file.ts");
    expect(out).toContain("<path>");
    expect(out).not.toContain("C:\\Users\\bob\\file.ts");
  });

  it("scrubs GitHub personal access tokens", () => {
    const pat = `ghp_${"A".repeat(40)}`;
    const out = sanitizeErrorForRenderer(`bad credential: ${pat}`);
    expect(out).toContain("[REDACTED]");
    expect(out).not.toContain(pat);
  });

  it("scrubs Anthropic API keys", () => {
    const key = `sk-ant-${"a".repeat(95)}`;
    const out = sanitizeErrorForRenderer(`unauthorized: ${key}`);
    expect(out).toContain("[REDACTED]");
    expect(out).not.toContain(key);
  });

  it("scrubs Bearer tokens", () => {
    const out = sanitizeErrorForRenderer(`Authorization: Bearer ${"x".repeat(60)}`);
    expect(out).toContain("Bearer [REDACTED]");
    expect(out).not.toMatch(/Bearer x{60}/);
  });

  it("strips paths and tokens in the same message", () => {
    const pat = `ghp_${"B".repeat(40)}`;
    const out = sanitizeErrorForRenderer(`failed at /Users/alice/x.ts using ${pat}`);
    expect(out).toContain("<path>");
    expect(out).toContain("[REDACTED]");
    expect(out).not.toContain("/Users/alice/x.ts");
    expect(out).not.toContain(pat);
  });

  it("strips any absolute path, not only home and temp folders, and leaves URLs alone", () => {
    for (const p of [
      "/Volumes/Data/repo/a.ts",
      "/opt/app/main.js",
      "/root/.ssh/id",
      "~/notes/a.md",
    ]) {
      expect(sanitizeErrorForRenderer(`failed at ${p}:3`)).toBe("failed at <path>:3");
    }
    const prose = "see https://github.com/a/b and/or port 3000/tcp";
    expect(sanitizeErrorForRenderer(prose)).toBe(prose);
  });
});

// Exact measurement exactly as the gate performed it before the fast path:
// null means the old gate failed open (stringify threw, or the payload held a
// binary/Map/Set value).
const UNRELIABLE = Symbol("unreliable");
function exactBytes(args: unknown[]): number | null {
  try {
    return Buffer.byteLength(
      JSON.stringify(args, (_key, value: unknown) => {
        if (
          value !== null &&
          typeof value === "object" &&
          (ArrayBuffer.isView(value) ||
            value instanceof ArrayBuffer ||
            value instanceof Map ||
            value instanceof Set)
        ) {
          throw UNRELIABLE;
        }
        return typeof value === "bigint" ? value.toString() : value;
      }),
      "utf8"
    );
  } catch {
    return null;
  }
}

function referenceOutcome(
  channel: string,
  args: unknown[],
  bytes: number | null = exactBytes(args)
): string {
  const category = channelToCategory[channel];
  const budget = category !== undefined ? PAYLOAD_BUDGETS[category] : DEFAULT_PAYLOAD_BUDGET;
  if (args.length > 8) return "ARG_COUNT_EXCEEDED";
  return bytes !== null && bytes > budget ? `PAYLOAD_TOO_LARGE:${bytes}` : "ok";
}

function actualOutcome(channel: string, args: unknown[]): string {
  try {
    validateIpcInvokeEnvelope(channel, args);
    return "ok";
  } catch (err) {
    expect(err).toBeInstanceOf(AppError);
    const e = err as AppError;
    return e.code === "PAYLOAD_TOO_LARGE"
      ? `${e.code}:${(e.context as { bytes: number }).bytes}`
      : String(e.code);
  }
}

// The soundness property: whenever the fast path claims "within budget", the
// exact measurement must agree (or the old gate failed open anyway).
function expectBoundSound(args: unknown[], budgets: number[]): void {
  const exact = exactBytes(args);
  for (const budget of budgets) {
    if (budget < 0) continue;
    if (isProvablyWithinPayloadBudget(args, budget) && exact !== null) {
      expect(exact, `budget ${budget}`).toBeLessThanOrEqual(budget);
    }
  }
}

function sweep(args: unknown[]): void {
  const exact = exactBytes(args);
  const budgets = [0, 1, 2, 4, 8, 16, 64, 1024, DEFAULT_PAYLOAD_BUDGET];
  if (exact !== null) {
    for (let d = -8; d <= 8; d++) budgets.push(exact + d);
  }
  expectBoundSound(args, budgets);
}

function xorshift(seed: number): () => number {
  return () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 0x1_0000_0000;
  };
}

const SPECIAL_UNITS = [
  ...Array.from({ length: 0x20 }, (_, i) => i),
  0x22, // "
  0x5c, // \
  0x7f,
  0x80,
  0x7ff,
  0x800,
  0x2028,
  0x2029,
  0xd800, // lone high surrogate
  0xdbff,
  0xdc00, // lone low surrogate
  0xdfff,
  0xfeff,
  0xffff,
];

describe("isProvablyWithinPayloadBudget soundness", () => {
  it("never under-counts escape-heavy and multi-byte strings", () => {
    for (const unit of SPECIAL_UNITS) {
      const ch = String.fromCharCode(unit);
      for (const n of [0, 1, 2, 7, 64, 1000]) {
        const str = ch.repeat(n);
        sweep([str]);
        sweep([{ [str]: str }]);
        sweep([[str, str], { k: str }]);
      }
    }
    // Surrogate pairs (4 bytes per 2 units) and mixed lone/paired surrogates.
    sweep(["\ud83d\ude00".repeat(500)]);
    sweep(["\ud83d".repeat(300) + "\ud83d\ude00" + "\ude00".repeat(300)]);
    sweep(["a\ud800b\udc00c".repeat(200)]);
  });

  it("tightest string case: every unit a \\u escape", () => {
    const str = "\u0001".repeat(1000);
    const exact = exactBytes([str])!;
    expect(exact).toBe(6 * 1000 + 4);
    expect(isProvablyWithinPayloadBudget([str], exact - 1)).toBe(false);
    // The bound overshoots by just the spare comma, so the fast path is live here.
    expect(isProvablyWithinPayloadBudget([str], exact + 1)).toBe(true);
    sweep([str]);
  });

  it("tightest object case: many entries whose keys and values are all \\u escapes", () => {
    const obj: Record<string, unknown> = {};
    for (let i = 0; i < 50; i++) obj["\u0001".repeat(i)] = "\u001f".repeat(i);
    const args = [obj, Object.keys(obj)];
    const exact = exactBytes(args)!;
    expect(isProvablyWithinPayloadBudget(args, exact - 1)).toBe(false);
    expect(isProvablyWithinPayloadBudget(args, exact + 64)).toBe(true);
    sweep(args);
  });

  it("stays conclusive and sound for omitted values and nested empty containers", () => {
    const args = [{ a: undefined, b: [], c: {}, d: [[], [{}]], e: [undefined] }, [], {}];
    const exact = exactBytes(args)!;
    expect(isProvablyWithinPayloadBudget(args, exact + 64)).toBe(true);
    sweep(args);
  });

  it("never under-counts large strings that reach the narrow (3-byte) tier", () => {
    const budget = 64 * 1024;
    // Lengths where 6x overshoots the budget but 3x fits.
    const len = Math.floor(budget / 4);
    for (const unit of SPECIAL_UNITS) {
      const ch = String.fromCharCode(unit);
      const worst = ch.repeat(len);
      const salted = "\u00e9".repeat(len - 1) + ch;
      const ascii = "x".repeat(len - 1) + ch;
      for (const str of [worst, salted, ascii]) {
        expectBoundSound([str], [budget, budget - 1, budget + 1]);
        const exact = exactBytes([str])!;
        expectBoundSound([str], [exact, exact - 1]);
      }
    }
    // Pure 3-byte BMP text is the tightest the narrow tier accepts.
    const bmp = "\u0800".repeat(len);
    const exact = exactBytes([bmp])!;
    expect(exact).toBe(3 * len + 4);
    expect(isProvablyWithinPayloadBudget([bmp], exact + 1)).toBe(true);
    expectBoundSound([bmp], [exact, exact - 1, exact - 2]);
    // Every `\u`-escaped control and every surrogate forces the exact path.
    for (const unit of SPECIAL_UNITS) {
      const str = String.fromCharCode(unit) + "x".repeat(len - 1);
      const shortEscape = [8, 9, 10, 12, 13].includes(unit);
      const wide = (unit < 0x20 && !shortEscape) || (unit >= 0xd800 && unit <= 0xdfff);
      expect(isProvablyWithinPayloadBudget([str], budget), `unit ${unit}`).toBe(!wide);
    }
    // Short escapes are 2 bytes per unit: `\n` and `"` and `\\`.
    sweep(['\n"\\'.repeat(len / 3)]);
  });

  it("never under-counts the longest numbers and non-finite values", () => {
    const numbers = [
      Number("-1.2345678901234567e-6"),
      Number("-1.2345678901234567e-7"),
      -1.7976931348623157e308,
      Number.MIN_VALUE,
      -Number.MIN_VALUE,
      -123456789012345680000,
      -1e21,
      Number.MAX_SAFE_INTEGER,
      -0,
      NaN,
      Infinity,
      -Infinity,
    ];
    for (const n of numbers) {
      expect(String(n).length).toBeLessThanOrEqual(25);
      sweep([n]);
      sweep([[n, n, n]]);
      sweep([{ n }]);
    }
    const rand = xorshift(0x2545f491);
    for (let i = 0; i < 5000; i++) {
      const n = -rand() * 10 ** Math.floor(rand() * 640 - 330);
      expect(String(n).length).toBeLessThanOrEqual(25);
      expectBoundSound([n], [exactBytes([n])!]);
    }
  });

  it("never under-counts sparse arrays, holes, undefined and omitted entries", () => {
    // eslint-disable-next-line no-sparse-arrays
    sweep([[1, , 3]]);
    sweep([new Array(50)]);
    sweep([[undefined, null, undefined]]);
    sweep([{ a: undefined, b: null, c: undefined }]);
    sweep([undefined, undefined]);
    // eslint-disable-next-line no-sparse-arrays
    expect(isProvablyWithinPayloadBudget([[1, , 3]], DEFAULT_PAYLOAD_BUDGET)).toBe(false);
    expect(isProvablyWithinPayloadBudget([[1, undefined, 3]], DEFAULT_PAYLOAD_BUDGET)).toBe(true);
    const huge = new Array(10_000_000);
    expect(isProvablyWithinPayloadBudget([huge], DEFAULT_PAYLOAD_BUDGET)).toBe(false);
  });

  it("defers every non-plain value to the exact path", () => {
    const bail: unknown[] = [
      1n,
      { n: 10n ** 400n },
      Symbol("s"),
      () => 1,
      new Date(0),
      new Map([["a", 1]]),
      new Set([1]),
      new Uint8Array(4),
      new ArrayBuffer(4),
      new DataView(new ArrayBuffer(4)),
      new (class Foo {
        x = 1;
      })(),
      { toJSON: () => "x".repeat(10) },
      Object.assign([1], { toJSON: () => "y" }),
      new String("abc"),
      new Number(1),
      new Boolean(true),
      Object.create({ inherited: 1 }),
      /re/,
      new Error("e"),
      Object.setPrototypeOf([1, 2], null),
      // Boxed primitives serialise as their primitive whatever their prototype.
      Object.setPrototypeOf(new Boolean(false), null),
      Object.setPrototypeOf(new Number(1), Object.prototype),
      Object.setPrototypeOf(new String("s"), Object.prototype),
      new Proxy({}, {}),
      new Proxy([], { get: (t, k) => (k === "length" ? -Infinity : Reflect.get(t, k)) }),
    ];
    for (const value of bail) {
      expect(isProvablyWithinPayloadBudget([value], DEFAULT_PAYLOAD_BUDGET)).toBe(false);
      expect(isProvablyWithinPayloadBudget([{ nested: [value] }], DEFAULT_PAYLOAD_BUDGET)).toBe(
        false
      );
      sweep([value]);
    }
  });

  it("treats null-prototype objects as plain and never under-counts them", () => {
    const o = Object.assign(Object.create(null), { a: "x\u0000", b: [1, 2] });
    expect(isProvablyWithinPayloadBudget([o], DEFAULT_PAYLOAD_BUDGET)).toBe(true);
    sweep([o]);
  });

  function withPrototypeProperty(
    target: object,
    key: PropertyKey,
    descriptor: PropertyDescriptor,
    body: () => void
  ): void {
    const previous = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, { configurable: true, ...descriptor });
    try {
      body();
    } finally {
      if (previous) Object.defineProperty(target, key, previous);
      else delete (target as Record<PropertyKey, unknown>)[key];
    }
  }

  it("bails on an inherited toJSON without invoking it", () => {
    let reads = 0;
    let conclusive: boolean | undefined;
    withPrototypeProperty(
      Object.prototype,
      "toJSON",
      { get: () => (reads++, () => "z".repeat(4096)) },
      () => {
        conclusive = isProvablyWithinPayloadBudget([{}], 1024);
      }
    );
    expect(conclusive).toBe(false);
    expect(reads).toBe(0);

    let outcomes: string[] = [];
    withPrototypeProperty(Object.prototype, "toJSON", { value: () => "z".repeat(4096) }, () => {
      outcomes = [actualOutcome("any:channel", [{}]), referenceOutcome("any:channel", [{}])];
    });
    expect(outcomes[0]).toBe(outcomes[1]);
  });

  it("measures the same value a deterministic getter returns to stringify", () => {
    const big = "g".repeat(5000);
    const obj = {};
    Object.defineProperty(obj, "lazy", { enumerable: true, get: () => big });
    expect(isProvablyWithinPayloadBudget([obj], 1000)).toBe(false);
    sweep([obj]);
    // Non-enumerable and symbol-keyed properties are skipped by both.
    const hidden = { visible: 1 };
    Object.defineProperty(hidden, "secret", { enumerable: false, value: big });
    (hidden as Record<symbol, string>)[Symbol("s")] = big;
    expect(isProvablyWithinPayloadBudget([hidden], 100)).toBe(true);
    sweep([hidden]);
  });

  it("keeps the old fail-open outcome when a getter throws", () => {
    const make = () => ({
      get x(): string {
        throw new Error("boom");
      },
    });
    expect(actualOutcome("any:channel", [make()])).toBe("ok");
    expect(referenceOutcome("any:channel", [make()])).toBe("ok");
  });

  it("bails on array holes, without reaching a prototype getter", () => {
    let reads = 0;
    let conclusive: boolean | undefined;
    withPrototypeProperty(Array.prototype, "1", { get: () => (reads++, "h".repeat(5000)) }, () => {
      // eslint-disable-next-line no-sparse-arrays
      conclusive = isProvablyWithinPayloadBudget([[0, , 2]], DEFAULT_PAYLOAD_BUDGET);
    });
    expect(conclusive).toBe(false);
    expect(reads).toBe(0);
  });

  it("bails on cycles and deep nesting, and stays bounded on exponential DAGs", () => {
    const cyc: Record<string, unknown> = { a: 1 };
    cyc.self = cyc;
    expect(isProvablyWithinPayloadBudget([cyc], DEFAULT_PAYLOAD_BUDGET)).toBe(false);
    const cycArr: unknown[] = [];
    cycArr.push(cycArr);
    expect(isProvablyWithinPayloadBudget([cycArr], DEFAULT_PAYLOAD_BUDGET)).toBe(false);

    let deep: unknown = "leaf";
    for (let i = 0; i < 200; i++) deep = { d: [deep] };
    expect(isProvablyWithinPayloadBudget([deep], DEFAULT_PAYLOAD_BUDGET)).toBe(false);
    sweep([deep]);

    let dag: unknown = "x".repeat(16);
    for (let i = 0; i < 40; i++) dag = [dag, dag];
    expect(isProvablyWithinPayloadBudget([dag], DEFAULT_PAYLOAD_BUDGET)).toBe(false);
  });

  it("never under-counts seeded random JSON-shaped payloads", () => {
    const rand = xorshift(0x9e3779b9);
    const randUnit = () =>
      rand() < 0.5
        ? SPECIAL_UNITS[Math.floor(rand() * SPECIAL_UNITS.length)]
        : Math.floor(rand() * 0x10000);
    const randString = () =>
      String.fromCharCode(...Array.from({ length: Math.floor(rand() * 40) }, randUnit));
    const randValue = (depth: number): unknown => {
      const r = rand();
      if (depth > 4 || r < 0.35) {
        const p = rand();
        if (p < 0.4) return randString();
        if (p < 0.7) return (rand() - 0.5) * 10 ** Math.floor(rand() * 60 - 30);
        if (p < 0.8) return rand() < 0.5;
        if (p < 0.9) return null;
        return undefined;
      }
      if (r < 0.65) {
        const arr = Array.from({ length: Math.floor(rand() * 6) }, () => randValue(depth + 1));
        if (rand() < 0.2) arr.length += 3;
        return arr;
      }
      const obj: Record<string, unknown> = {};
      const n = Math.floor(rand() * 6);
      for (let i = 0; i < n; i++) obj[randString()] = randValue(depth + 1);
      return obj;
    };
    for (let i = 0; i < 3000; i++) {
      const args = Array.from({ length: 1 + Math.floor(rand() * 3) }, () => randValue(0));
      sweep(args);
    }
  });
});

describe("validateIpcInvokeEnvelope parity with the exact-only gate", () => {
  // Each budget is paired with a channel that carries it, so the boundary
  // payloads (up to 4 MiB) are only measured where they sit on the boundary.
  const boundaries: Array<[channel: string, budget: number]> = [
    ["any:channel", DEFAULT_PAYLOAD_BUDGET],
    ["terminal:spawn", PAYLOAD_BUDGETS.terminalSpawn],
    ["git:get-file-diff", PAYLOAD_BUDGETS.gitOps],
    ["copytree:get-file-tree", PAYLOAD_BUDGETS.fileOps],
    ["artifact:save-to-file", PAYLOAD_BUDGETS.artifactOps],
  ];
  const channels = boundaries.map(([channel]) => channel);

  function payloadsAround(budget: number): unknown[][] {
    // Strings whose exact size lands on either side of the budget, for each
    // per-unit width, so the fast path and the exact path both get exercised
    // at the boundary.
    const out: unknown[][] = [];
    for (const [ch, width] of [
      ["x", 1],
      ["\u00e9", 2],
      ["\u0800", 3],
      ["\ud83d\ude00", 2],
      ["\n", 2],
      ["\u0001", 6],
      ["\ud800", 6],
    ] as const) {
      const n = Math.floor((budget - 4) / width / ch.length);
      for (const d of [-2, -1, 0, 1, 2]) {
        const count = Math.max(0, n + d);
        out.push([ch.repeat(count)]);
        out.push([{ path: "/p", content: ch.repeat(Math.max(0, count - 8)) }]);
      }
    }
    out.push([{ data: "x".repeat(budget), n: 1n }]);
    out.push([{ blob: new Uint8Array(budget + 10) }]);
    out.push([new Map([["k", "x".repeat(budget + 10)]])]);
    out.push([{ when: new Date(0), text: "x".repeat(budget) }]);
    out.push(Array.from({ length: 8 }, () => "y".repeat(Math.floor(budget / 8))));
    out.push(Array.from({ length: 9 }, () => 1));
    return out;
  }

  it.each(boundaries)(
    "rejects exactly what the exact-only gate rejected, with the same byte count (%s at %i bytes)",
    (channel, budget) => {
      for (const args of payloadsAround(budget)) {
        expect(actualOutcome(channel, args)).toBe(referenceOutcome(channel, args));
      }
    }
  );

  it("agrees with the exact-only gate on channels whose budget is not under test", () => {
    // The smallest budget's boundary payloads must be accepted identically by
    // every roomier channel, and a mid-size budget's boundary payloads must be
    // rejected by a tighter channel with the same byte count.
    for (const args of payloadsAround(PAYLOAD_BUDGETS.terminalSpawn)) {
      const bytes = exactBytes(args);
      for (const channel of channels) {
        expect(actualOutcome(channel, args)).toBe(referenceOutcome(channel, args, bytes));
      }
    }
    for (const args of payloadsAround(PAYLOAD_BUDGETS.gitOps)) {
      expect(actualOutcome("terminal:spawn", args)).toBe(referenceOutcome("terminal:spawn", args));
    }
  });
});

describe("validateIpcInvokeEnvelope on plugin:invoke", () => {
  const budget = PAYLOAD_BUDGETS.pluginInvoke;

  function outcome(args: unknown[]): string {
    try {
      validateIpcInvokeEnvelope("plugin:invoke", args);
      return "ok";
    } catch (err) {
      return (err as Error).message.split(":")[0]!;
    }
  }

  it("uses the plugin args cap plus bounded headroom, not the default budget", () => {
    expect(channelToCategory["plugin:invoke"]).toBe("pluginInvoke");
    expect(budget).toBeGreaterThan(PLUGIN_INVOKE_MAX_ARGS_BYTES);
    expect(budget - PLUGIN_INVOKE_MAX_ARGS_BYTES).toBeLessThanOrEqual(64 * 1024);
    expect(outcome(["p", "c", "x".repeat(PLUGIN_INVOKE_MAX_ARGS_BYTES)])).toBe("ok");
    expect(outcome(["p", "c", "x".repeat(budget)])).toBe("PLUGIN_PAYLOAD_TOO_LARGE");
  });

  it("counts binary and Map payloads instead of failing open on them", () => {
    expect(outcome(["p", "c", new Uint8Array(budget)])).toBe("PLUGIN_PAYLOAD_TOO_LARGE");
    expect(outcome(["p", "c", new Map([["k", "x".repeat(budget)]])])).toBe(
      "PLUGIN_PAYLOAD_TOO_LARGE"
    );
  });

  it("still enforces the arg-count cap first", () => {
    expect(() => validateIpcInvokeEnvelope("plugin:invoke", Array.from({ length: 9 }))).toThrow(
      AppError
    );
  });
});
