import { writeClipboardImage } from "../../utils/clipboardAccess.js";
vi.mock("../../utils/clipboardAccess.js", () => ({ writeClipboardImage: vi.fn() }));
// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const prepareClipboardRead = vi.hoisted(() => vi.fn(async () => true));
vi.mock("../clipboardPreflight.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  prepareClipboardRead,
}));

vi.mock("electron", () => ({
  app: {
    getPath: vi.fn((key: string) => `/mock/electron/${key}`),
    getVersion: vi.fn(() => "0.15.0"),
  },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  // unloadPlugin broadcasts plugin-agent changes to all renderers; without a
  // BrowserWindow stub that path throws asynchronously after the test ends.
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
  webContents: { getAllWebContents: vi.fn(() => []) },
  clipboard: {
    writeText: vi.fn(),
    writeImage: vi.fn(),
    readText: vi.fn(async () => ""),
  },
  // Mirrors Electron's real contract: createFromBuffer never throws on
  // malformed input, it returns an image whose isEmpty() is true. Bytes
  // starting with the PNG magic number stand in for a decodable image.
  nativeImage: {
    createFromBuffer: vi.fn((buf: Buffer) => ({
      isEmpty: () => !(buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50),
    })),
  },
}));

vi.mock("../ProjectStore.js", () => ({
  projectStore: {
    getAllProjects: vi.fn(() => []),
    getCurrentProjectId: vi.fn(() => null),
  },
}));

const appendSpy = vi.fn();
vi.mock("../PluginActionAuditService.js", () => ({
  getPluginActionAuditService: () => ({ append: appendSpy }),
}));

import { clipboard } from "electron";
import { PluginService } from "../PluginService.js";
import type { PluginManifest, PluginHostApi } from "../../../shared/types/plugin.js";

const mockClipboard = vi.mocked(clipboard);

let svc: PluginService;
let baseDir: string;

interface FakeLoadedPlugin {
  manifest: PluginManifest;
  dir: string;
  loadedAt: number;
  isBuiltin: boolean;
}

function makeManifest(capabilities: string[]): PluginManifest {
  return {
    name: "acme.clip",
    version: "1.0.0",
    capabilities,
    scopes: { fs: { allowedPaths: [] } },
    contributes: { fileDecorationProviders: [], forgeProviders: [] },
  } as unknown as PluginManifest;
}

function registerPlugin(capabilities: string[]): PluginHostApi {
  const seam = svc as unknown as {
    _registerFakePluginForTests(p: FakeLoadedPlugin): void;
    _createHostForTests(id: string): PluginHostApi;
  };
  seam._registerFakePluginForTests({
    manifest: makeManifest(capabilities),
    dir: baseDir,
    loadedAt: 0,
    isBuiltin: false,
  });
  return seam._createHostForTests("acme.clip");
}

/** Bytes that the nativeImage mock decodes to a non-empty image. */
function pngBytes(length = 8): Uint8Array {
  const bytes = new Uint8Array(length);
  bytes.set([0x89, 0x50, 0x4e, 0x47], 0);
  return bytes;
}

beforeEach(() => {
  appendSpy.mockClear();
  vi.mocked(writeClipboardImage).mockClear();
  mockClipboard.writeText.mockClear();
  mockClipboard.readText.mockClear();
  mockClipboard.readText.mockResolvedValue("");
  baseDir = mkdtempSync(join(tmpdir(), "plugin-clip-"));
  const pluginsRoot = join(baseDir, "plugins");
  mkdirSync(pluginsRoot, { recursive: true });
  svc = new PluginService(pluginsRoot);
});

afterEach(() => {
  rmSync(baseDir, { recursive: true, force: true });
});

describe("host.clipboard capability gating", () => {
  it("writes text when clipboard:write is declared", async () => {
    const host = registerPlugin(["clipboard:write"]);
    await host.clipboard.writeText("hello");
    expect(mockClipboard.writeText).toHaveBeenCalledWith("hello");
  });

  it("rejects writeText without clipboard:write", async () => {
    const host = registerPlugin([]);
    await expect(host.clipboard.writeText("nope")).rejects.toThrow(/PERMISSION_REQUIRED/);
    expect(mockClipboard.writeText).not.toHaveBeenCalled();
  });

  it("reads text when clipboard:read is declared", async () => {
    mockClipboard.readText.mockResolvedValue("from-os");
    const host = registerPlugin(["clipboard:read"]);
    expect(await host.clipboard.readText()).toBe("from-os");
  });

  it("fails readText rather than touch a clipboard whose data never arrived", async () => {
    prepareClipboardRead.mockResolvedValueOnce(false);
    const host = registerPlugin(["clipboard:read"]);
    await expect(host.clipboard.readText()).rejects.toThrow(/TIMEOUT/);
    expect(mockClipboard.readText).not.toHaveBeenCalled();
  });

  it("reads nothing for a plugin unloaded while the data was on its way", async () => {
    prepareClipboardRead.mockImplementationOnce(async () => {
      svc.unloadPlugin("acme.clip");
      return true;
    });
    const host = registerPlugin(["clipboard:read"]);
    await expect(host.clipboard.readText()).rejects.toThrow(/PLUGIN_UNLOADED/);
    expect(mockClipboard.readText).not.toHaveBeenCalled();
  });

  it("reads nothing for a plugin replaced under its own id meanwhile", async () => {
    prepareClipboardRead.mockImplementationOnce(async () => {
      svc.unloadPlugin("acme.clip");
      registerPlugin(["clipboard:read"]);
      return true;
    });
    const host = registerPlugin(["clipboard:read"]);
    await expect(host.clipboard.readText()).rejects.toThrow(/PLUGIN_UNLOADED/);
    expect(mockClipboard.readText).not.toHaveBeenCalled();
  });

  it("rejects readText without clipboard:read", async () => {
    const host = registerPlugin([]);
    await expect(host.clipboard.readText()).rejects.toThrow(/PERMISSION_REQUIRED/);
    expect(mockClipboard.readText).not.toHaveBeenCalled();
  });

  it("write and read are independently gated", async () => {
    // A plugin declaring only write cannot read, and vice versa.
    const writeOnly = registerPlugin(["clipboard:write"]);
    await expect(writeOnly.clipboard.readText()).rejects.toThrow(/PERMISSION_REQUIRED/);

    svc.unloadPlugin("acme.clip");
    mockClipboard.writeText.mockClear();

    const readOnly = registerPlugin(["clipboard:read"]);
    await expect(readOnly.clipboard.writeText("x")).rejects.toThrow(/PERMISSION_REQUIRED/);
    expect(mockClipboard.writeText).not.toHaveBeenCalled();
  });
});

describe("host.clipboard liveness guard", () => {
  it("rejects with PLUGIN_UNLOADED before the capability check after unload", async () => {
    const host = registerPlugin(["clipboard:read", "clipboard:write"]);
    svc.unloadPlugin("acme.clip");

    // Liveness fires first: an unloaded plugin reports PLUGIN_UNLOADED, never
    // PERMISSION_REQUIRED — declaredCapabilities() returns [] post-unload, so a
    // capability check first would mis-report a permission error.
    await expect(host.clipboard.writeText("x")).rejects.toThrow(/PLUGIN_UNLOADED/);
    await expect(host.clipboard.readText()).rejects.toThrow(/PLUGIN_UNLOADED/);
    expect(mockClipboard.writeText).not.toHaveBeenCalled();
    expect(mockClipboard.readText).not.toHaveBeenCalled();
  });
});

describe("host.clipboard write size guard", () => {
  const LIMIT = 8 * 1024 * 1024;

  it("accepts text exactly at the 8 MiB byte limit", async () => {
    const host = registerPlugin(["clipboard:write"]);
    const atLimit = "a".repeat(LIMIT);
    await expect(host.clipboard.writeText(atLimit)).resolves.toBeUndefined();
    expect(mockClipboard.writeText).toHaveBeenCalledWith(atLimit);
  });

  it("rejects text one byte over the limit", async () => {
    const host = registerPlugin(["clipboard:write"]);
    const overLimit = "a".repeat(LIMIT + 1);
    await expect(host.clipboard.writeText(overLimit)).rejects.toThrow(/PAYLOAD_TOO_LARGE/);
    expect(mockClipboard.writeText).not.toHaveBeenCalled();
  });

  it("measures by UTF-8 byte length, not JS string length (multi-byte chars)", async () => {
    const host = registerPlugin(["clipboard:write"]);
    // "😀" is 2 UTF-16 code units (.length === 2) but 4 UTF-8 bytes. A string
    // whose .length is under the limit can still exceed it by byte count.
    const emojiCount = Math.floor(LIMIT / 4) + 1; // > 8 MiB by bytes
    const payload = "😀".repeat(emojiCount);
    expect(payload.length).toBeLessThan(LIMIT); // under the limit by .length
    await expect(host.clipboard.writeText(payload)).rejects.toThrow(/PAYLOAD_TOO_LARGE/);
    expect(mockClipboard.writeText).not.toHaveBeenCalled();
  });
});

describe("host.clipboard.writeImage", () => {
  const LIMIT = 20 * 1024 * 1024;

  it("hands the decoded image to the OS clipboard", async () => {
    const { nativeImage } = await import("electron");
    const sentinel = { isEmpty: () => false };
    vi.mocked(nativeImage.createFromBuffer).mockReturnValueOnce(
      sentinel as unknown as ReturnType<typeof nativeImage.createFromBuffer>
    );
    const host = registerPlugin(["clipboard:write"]);

    await expect(host.clipboard.writeImage(pngBytes())).resolves.toBeUndefined();
    // Assert the decoded object, not just a call count — passing the raw
    // buffer or a re-decoded image would still satisfy a count check.
    expect(vi.mocked(writeClipboardImage)).toHaveBeenCalledWith(sentinel);
  });

  it("rejects without clipboard:write", async () => {
    const host = registerPlugin(["clipboard:read"]);
    await expect(host.clipboard.writeImage(pngBytes())).rejects.toThrow(/PERMISSION_REQUIRED/);
    expect(vi.mocked(writeClipboardImage)).not.toHaveBeenCalled();
  });

  it("rejects a non-Uint8Array payload", async () => {
    const host = registerPlugin(["clipboard:write"]);
    await expect(host.clipboard.writeImage("not-bytes" as unknown as Uint8Array)).rejects.toThrow(
      /VALIDATION/
    );
    expect(vi.mocked(writeClipboardImage)).not.toHaveBeenCalled();
  });

  it("rejects bytes that do not decode to an image", async () => {
    // nativeImage.createFromBuffer returns an empty image rather than
    // throwing, so without the isEmpty() check this would silently put a
    // blank image on the clipboard and report success.
    const host = registerPlugin(["clipboard:write"]);
    await expect(host.clipboard.writeImage(new Uint8Array([1, 2, 3, 4]))).rejects.toThrow(
      /VALIDATION/
    );
    expect(vi.mocked(writeClipboardImage)).not.toHaveBeenCalled();
  });

  it("rejects a payload one byte over the 20 MiB limit without decoding it", async () => {
    const { nativeImage } = await import("electron");
    vi.mocked(nativeImage.createFromBuffer).mockClear();
    const host = registerPlugin(["clipboard:write"]);

    await expect(host.clipboard.writeImage(pngBytes(LIMIT + 1))).rejects.toThrow(
      /PAYLOAD_TOO_LARGE/
    );
    // The cap exists to bound memory: decoding allocates a bitmap several
    // times the compressed size, so admitting the bytes to the decoder first
    // would defeat it.
    expect(vi.mocked(nativeImage.createFromBuffer)).not.toHaveBeenCalled();
    expect(vi.mocked(writeClipboardImage)).not.toHaveBeenCalled();
  });

  it("accepts a payload exactly at the limit", async () => {
    const host = registerPlugin(["clipboard:write"]);
    await expect(host.clipboard.writeImage(pngBytes(LIMIT))).resolves.toBeUndefined();
    expect(vi.mocked(writeClipboardImage)).toHaveBeenCalledTimes(1);
  });

  it("decodes a subarray view's own bytes, not its whole backing buffer", async () => {
    // Buffer.from(view.buffer) without the byteOffset/byteLength triple would
    // hand over the wrong bytes for any caller whose data is a view — and
    // would do so silently, since the leading bytes still look like a PNG.
    const backing = new Uint8Array(64);
    backing.set([0x89, 0x50, 0x4e, 0x47], 16);
    const view = backing.subarray(16, 32);
    const host = registerPlugin(["clipboard:write"]);
    await expect(host.clipboard.writeImage(view)).resolves.toBeUndefined();

    const { nativeImage } = await import("electron");
    const passed = vi.mocked(nativeImage.createFromBuffer).mock.calls.at(-1)?.[0];
    expect(passed?.length).toBe(16);
    expect(passed?.[0]).toBe(0x89);
  });

  it("audits a successful image write by byte count only", async () => {
    const host = registerPlugin(["clipboard:write"]);
    await host.clipboard.writeImage(pngBytes(64));

    const audits = appendSpy.mock.calls.filter(
      (c) => (c[0] as { channel: string }).channel === "plugin:clipboard-write-image"
    );
    expect(audits).toHaveLength(1);
  });

  it("rejects with PLUGIN_UNLOADED after unload, before the capability check", async () => {
    const host = registerPlugin(["clipboard:write"]);
    svc.unloadPlugin("acme.clip");
    await expect(host.clipboard.writeImage(pngBytes())).rejects.toThrow(/PLUGIN_UNLOADED/);
    expect(vi.mocked(writeClipboardImage)).not.toHaveBeenCalled();
  });
});

// ── Host mode: the clipboard is the driving person's ──

import {
  _resetPluginFrontendRoutingForTesting,
  runInPluginInvocation,
  setPluginFrontendRouter,
  type PluginFrontend,
} from "../plugin/pluginFrontendRouting.js";
import {
  PluginFrontendMethod,
  REMOTE_CLIPBOARD_TIMEOUT_MS,
} from "../plugin/pluginFrontendRequests.js";
import {
  PLUGIN_CAPABILITY_CONSENT_DELIVERY_TIMEOUT_MS,
  PLUGIN_CAPABILITY_CONSENT_TIMEOUT_MS,
} from "../../../shared/types/pluginCapabilityConsent.js";
import type { ClientEndpoint } from "../../ipc/endpoint.js";

describe("host.clipboard with a driver on another machine", () => {
  let frontend: PluginFrontend = { kind: "local" };
  const request = vi.fn(async (_method: string, payload: { op: string }) =>
    payload.op === "readText" ? "from the driver" : null
  );

  beforeEach(() => {
    request.mockClear();
    _resetPluginFrontendRoutingForTesting();
    setPluginFrontendRouter({ resolve: () => frontend, onChange: () => () => {} });
    frontend = {
      kind: "remote",
      endpoint: { request, isClosed: () => false } as unknown as ClientEndpoint,
    };
  });

  afterEach(() => {
    _resetPluginFrontendRoutingForTesting();
  });

  it("writes and reads the driving machine's clipboard, never this one's", async () => {
    const host = registerPlugin(["clipboard:write", "clipboard:read"]);
    await host.clipboard.writeText("hello");
    await host.clipboard.writeImage(pngBytes());
    expect(await host.clipboard.readText()).toBe("from the driver");

    expect(request.mock.calls.map(([method, payload]) => [method, payload.op])).toEqual([
      [PluginFrontendMethod.CLIPBOARD, "writeText"],
      [PluginFrontendMethod.CLIPBOARD, "writeImage"],
      [PluginFrontendMethod.CLIPBOARD, "readText"],
    ]);
    expect(mockClipboard.writeText).not.toHaveBeenCalled();
    expect(vi.mocked(writeClipboardImage)).not.toHaveBeenCalled();
    expect(mockClipboard.readText).not.toHaveBeenCalled();
  });

  it("uses nobody's clipboard for a caller on another machine who has gone", async () => {
    const host = registerPlugin(["clipboard:write", "clipboard:read"]);
    frontend = { kind: "none", reason: "reserved" };
    await expect(host.clipboard.writeText("x")).rejects.toMatchObject({
      code: "NO_FRONTEND_ATTACHED",
    });
    frontend = { kind: "none", reason: "vacant" };
    const gone = { kind: "remote-view", projectId: null, isClosed: () => true };
    await expect(
      runInPluginInvocation("acme.clip", gone as unknown as ClientEndpoint, () =>
        host.clipboard.readText()
      )
    ).rejects.toMatchObject({ code: "NO_FRONTEND_ATTACHED" });
    expect(mockClipboard.writeText).not.toHaveBeenCalled();
    expect(mockClipboard.readText).not.toHaveBeenCalled();
  });

  it("waits long enough for the driver's first-use consent dialog", async () => {
    const host = registerPlugin(["clipboard:write"]);
    await host.clipboard.writeText("hello");
    const call = request.mock.calls[0] as unknown as [string, unknown, { timeoutMs: number }];
    const timeoutMs = call[2].timeoutMs;
    expect(timeoutMs).toBe(REMOTE_CLIPBOARD_TIMEOUT_MS);
    expect(timeoutMs).toBeGreaterThan(
      PLUGIN_CAPABILITY_CONSENT_DELIVERY_TIMEOUT_MS + PLUGIN_CAPABILITY_CONSENT_TIMEOUT_MS
    );
  });

  it("keeps the capability gate in front of the remote clipboard", async () => {
    const host = registerPlugin([]);
    await expect(host.clipboard.writeText("nope")).rejects.toThrow(/PERMISSION_REQUIRED/);
    expect(request).not.toHaveBeenCalled();
  });

  it("uses this machine's clipboard when the driver is here or nobody is attached", async () => {
    const host = registerPlugin(["clipboard:write"]);
    frontend = { kind: "none", reason: "vacant" };
    await host.clipboard.writeText("x");
    expect(mockClipboard.writeText).toHaveBeenCalledWith("x");
    expect(request).not.toHaveBeenCalled();
  });
});
