import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "crypto";
import fs from "fs/promises";
import path from "path";
import os from "os";

/**
 * Unit test for the atomic plugin installer (#9292).
 *
 * Exercises `PluginService.installPlugin` against real `.dntr` archives (packed
 * via the real `packPluginArchive`), a real temp plugins root, and the real
 * file lock — only the module-scope Electron/registry singletons are mocked, so
 * the actual filesystem extract/validate/swap/rollback logic runs unmocked.
 * Covers the happy path, every structured-error branch, the upgrade swap,
 * settings preservation, and that no half-written state is left behind.
 *
 * Mocks mirror `PluginService.test.ts`: `electron`, `windowRef`, `store`,
 * `ProjectStore`, the contribution registries, and `PluginMcpSupervisor` are
 * all imported at module scope by `PluginService`.
 */

const appMock = vi.hoisted(() => ({
  getVersion: vi.fn(() => "0.0.0"),
  getPath: vi.fn(() => "/tmp/daintree-install-test-userdata"),
}));
const storeMock = vi.hoisted(() => {
  const state = new Map<string, unknown>();
  return {
    get: vi.fn((key: string) => state.get(key)),
    set: vi.fn((key: string, value: unknown) => state.set(key, value)),
    _state: state,
  };
});
// Plugin-MCP consent + rate-limiter singletons are only reached by the
// installer's uninstall/upgrade purge; stub them so the upgrade-consent-reset
// test can assert the revoke without standing up the real persistence.
const consentMock = vi.hoisted(() => ({ revokeAllForPlugin: vi.fn(() => true) }));
const capConsentMock = vi.hoisted(() => ({
  revokeAllForPlugin: vi.fn(() => true),
  listGrantsForPlugin: vi.fn((): unknown[] => []),
  offerRestore: vi.fn(async () => false),
}));
const rateLimiterMock = vi.hoisted(() => ({ dropPlugin: vi.fn() }));

vi.mock("electron", () => ({ app: appMock, ipcMain: { on: vi.fn(), removeListener: vi.fn() } }));
vi.mock("../../window/windowRef.js", () => ({
  getWindowRegistry: vi.fn(() => null),
  getProjectViewManager: vi.fn(() => null),
  setWindowRegistry: vi.fn(),
  setMainWindow: vi.fn(),
  getMainWindow: vi.fn(() => null),
  setProjectViewManager: vi.fn(),
}));
vi.mock("../../ipc/utils.js", () => ({ broadcastToRenderer: vi.fn() }));
vi.mock("../../store.js", () => ({ store: storeMock }));
vi.mock("../ProjectStore.js", () => ({ projectStore: { getCurrentProject: vi.fn(() => null) } }));
vi.mock("../../../shared/config/panelKindRegistry.js", () => ({
  registerPanelKind: vi.fn(),
  unregisterPluginPanelKinds: vi.fn(),
  onPanelKindRegistered: vi.fn(() => () => {}),
  onPanelKindUnregistered: vi.fn(() => () => {}),
  getPluginPanelKinds: vi.fn(() => []),
}));
vi.mock("../../../shared/config/toolbarButtonRegistry.js", () => ({
  registerToolbarButton: vi.fn(),
  unregisterPluginToolbarButtons: vi.fn(),
  getAllPluginToolbarButtonConfigs: vi.fn(() => []),
}));
vi.mock("../pluginMenuRegistry.js", () => ({
  registerPluginMenuItem: vi.fn(),
  unregisterPluginMenuItems: vi.fn(),
  getPluginMenuItems: vi.fn(() => []),
}));
vi.mock("../forgeProviderRegistry.js", () => ({
  registerForgeProviders: vi.fn(),
  unregisterForgeProviders: vi.fn(),
  registerForgeProviderImpl: vi.fn(),
  unregisterForgeProviderImpl: vi.fn(),
  unregisterForgeProviderImpls: vi.fn(),
  getForgeProviderImpl: vi.fn(),
  clearForgeProviderImplRegistry: vi.fn(),
}));
vi.mock("../fileDecorationRegistry.js", () => ({
  registerFileDecorationProviders: vi.fn(),
  registerFileDecorationProviderImpl: vi.fn(),
  unregisterFileDecorationProviders: vi.fn(),
  unregisterFileDecorationProviderImpls: vi.fn(),
  unregisterFileDecorationProviderImpl: vi.fn(),
  scopeMatchesPattern: vi.fn((s: string, p: string) => s === p),
}));
vi.mock("../PluginMcpSupervisor.js", () => ({
  getPluginMcpSupervisor: () => ({
    start: vi.fn(async () => undefined),
    shutdown: vi.fn(async () => undefined),
    shutdownAll: vi.fn(async () => undefined),
    callTool: vi.fn(),
    restart: vi.fn(),
    removeState: vi.fn(),
    removeStatesWhere: vi.fn(),
    list: vi.fn(() => []),
    getStderr: vi.fn(() => ({ pluginId: "", serverId: "", lines: [], totalLines: 0 })),
  }),
}));
// resilientRename is spied (default = real impl) so the swap-rollback test can
// force the move-in rename to fail while leaving every other call real.
vi.mock("../../utils/fs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../utils/fs.js")>();
  return { ...actual, resilientRename: vi.fn(actual.resilientRename) };
});
vi.mock("../plugin-mcp/instances.js", () => ({
  getPluginMcpConsentService: () => consentMock,
  getPluginMcpRateLimiter: () => rateLimiterMock,
}));
vi.mock("../plugin-capability/instances.js", () => ({
  getPluginCapabilityConsentService: () => capConsentMock,
}));

import { PluginService } from "../PluginService.js";
import { packPluginArchive } from "../PluginArchive.js";
// Namespace import so the extraction-deadline path can be forced via a spy —
// reproducing a real 120s trickle in a unit test isn't practical.
import * as PluginArchive from "../PluginArchive.js";
import { pluginInstallJobs } from "../plugin/PluginInstallJobRegistry.js";
import { getPluginAgentRegistrySnapshot } from "../../../shared/config/pluginAgentRegistry.js";
import { resilientRename } from "../../utils/fs.js";
import { PluginBlocklistService } from "../plugin/PluginBlocklistService.js";
import { broadcastToRenderer } from "../../ipc/utils.js";
import { CHANNELS } from "../../ipc/channels.js";
import { pluginMcpGrantRegistry } from "../pluginAgentMcp/grantRegistry.js";
import { setPluginCloudConsentForgetter } from "../plugin/pluginCloudProviders.js";
import type { PluginInstallExpectation } from "../../../shared/types/plugin.js";

/** A PluginBlocklistService backed by an in-memory list (no network/disk). */
function fakeBlocklist(entries: Array<Record<string, unknown>>): PluginBlocklistService {
  return new PluginBlocklistService({
    cachePath: path.join(tmpDir, "no-such-blocklist-cache.json"),
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ entries }) }),
  });
}

const storeState = storeMock._state;

let tmpDir: string;
let pluginsRoot: string;

interface ManifestShape {
  name: string;
  version: string;
  [key: string]: unknown;
}

async function makeSourceDir(
  manifest: ManifestShape,
  extraFiles: Record<string, string> = {}
): Promise<string> {
  const src = await fs.mkdtemp(path.join(tmpDir, "src-"));
  await fs.writeFile(path.join(src, "plugin.json"), JSON.stringify(manifest));
  for (const [rel, content] of Object.entries(extraFiles)) {
    const full = path.join(src, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content);
  }
  return src;
}

async function makeArchive(
  manifest: ManifestShape,
  extraFiles: Record<string, string> = {}
): Promise<string> {
  const src = await makeSourceDir(manifest, extraFiles);
  const out = path.join(tmpDir, `${manifest.name}-${manifest.version}.dntr`);
  await packPluginArchive(src, out);
  return out;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/** Run `during` inside the service's next `loadPlugin` calls, before each real load. */
function duringLoad(service: PluginService, during: () => void) {
  const internals = service as unknown as {
    loadPlugin: (...args: unknown[]) => Promise<unknown>;
  };
  const realLoad = internals.loadPlugin.bind(service);
  return vi.spyOn(internals, "loadPlugin").mockImplementation(async (...args) => {
    during();
    return realLoad(...args);
  });
}

function disablePlugin(service: PluginService, pluginId: string): void {
  (
    service as unknown as { records: { setEnabled(id: string, enabled: boolean): void } }
  ).records.setEnabled(pluginId, false);
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "daintree-install-test-"));
  pluginsRoot = path.join(tmpDir, "plugins");
});

afterEach(async () => {
  try {
    await fs.rm(tmpDir, { recursive: true, force: true });
  } finally {
    storeState.clear();
    vi.clearAllMocks();
  }
});

describe("installPlugin — happy path", () => {
  it("installs a valid .dntr archive, records provenance, and lands the directory", async () => {
    const archive = await makeArchive(
      { name: "acme.installer-ok", version: "1.0.0", displayName: "OK" },
      { "dist/index.js": "module.exports = {};" }
    );
    const service = new PluginService(pluginsRoot, "0.0.0");

    const result = await service.installPlugin(archive, { source: "catalog" });

    expect(result).toEqual({ status: "installed", pluginId: "acme.installer-ok" });
    expect(await exists(path.join(pluginsRoot, "acme.installer-ok", "plugin.json"))).toBe(true);

    const installed = (storeState.get("plugins") as { installed: Record<string, unknown> })
      .installed["acme.installer-ok"] as { source: string; archiveHash: string | null };
    expect(installed.source).toBe("catalog");
    expect(installed.archiveHash).toMatch(/^[a-f0-9]{64}$/);

    service.dispose();
  });

  it("installs from a pre-extracted directory with a null archive hash", async () => {
    const src = await makeSourceDir({ name: "acme.dir-install", version: "1.0.0" });
    const service = new PluginService(pluginsRoot, "0.0.0");

    const result = await service.installPlugin(src);

    expect(result).toEqual({ status: "installed", pluginId: "acme.dir-install" });
    const installed = (storeState.get("plugins") as { installed: Record<string, unknown> })
      .installed["acme.dir-install"] as { archiveHash: string | null; source: string };
    expect(installed.archiveHash).toBeNull();
    expect(installed.source).toBe("sideload");

    service.dispose();
  });

  it("leaves no temp or parked directories behind after a successful install", async () => {
    const archive = await makeArchive({ name: "acme.clean", version: "1.0.0" });
    const service = new PluginService(pluginsRoot, "0.0.0");

    await service.installPlugin(archive);

    const entries = await fs.readdir(pluginsRoot);
    expect(entries.filter((e) => e.startsWith(".install-tmp-"))).toHaveLength(0);
    expect(entries.filter((e) => e.includes(".old-"))).toHaveLength(0);
    expect(entries).toContain("acme.clean");

    service.dispose();
  });
});

describe.skipIf(process.platform === "win32")("installPlugin — bundled launchers (#18474)", () => {
  const agent = { id: "bundled", name: "Bundled", color: "#3366ff", iconId: "claude" };

  function launcherManifest(name: string, contributes: Record<string, unknown>): ManifestShape {
    return { name, version: "1.0.0", capabilities: ["agent:register"], contributes };
  }

  async function isExecutable(file: string): Promise<boolean> {
    try {
      await fs.access(file, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }

  async function mode(file: string): Promise<number> {
    return (await fs.stat(file)).mode & 0o777;
  }

  async function packAndInstall(
    src: string,
    manifest: ManifestShape,
    whileInstalled?: () => Promise<void>
  ) {
    const out = path.join(tmpDir, `${manifest.name}-${manifest.version}.dntr`);
    await packPluginArchive(src, out);
    const service = new PluginService(pluginsRoot, "0.0.0");
    try {
      const result = await service.installPlugin(out);
      await whileInstalled?.();
      return result;
    } finally {
      service.dispose();
    }
  }

  it("registers a bundled agent launcher that discovery can execute", async () => {
    const manifest = launcherManifest("acme.bundled-agent", {
      agents: [{ ...agent, command: "./bin/example-agent" }],
    });
    const src = await makeSourceDir(manifest, {
      "bin/example-agent": "#!/bin/sh\necho hi\n",
      "bin/notes.txt": "not a launcher",
    });
    await fs.chmod(path.join(src, "bin/example-agent"), 0o755);
    const installed = path.join(pluginsRoot, "acme.bundled-agent", "bin", "example-agent");
    let registered: string | undefined;

    const result = await packAndInstall(src, manifest, async () => {
      registered = Object.values(getPluginAgentRegistrySnapshot()).find(
        (config) => config.name === agent.name
      )?.command;
    });

    expect(result.status).toBe("installed");
    expect([installed, await fs.realpath(installed)]).toContain(registered);
    expect(await isExecutable(registered!)).toBe(true);
    expect(await isExecutable(path.join(path.dirname(installed), "notes.txt"))).toBe(false);
  });

  it("makes a declared launcher executable even when the archive recorded no execute bit", async () => {
    const manifest = launcherManifest("acme.windows-packed", {
      agents: [
        { ...agent, command: "./bin/agent.mjs" },
        { ...agent, id: "literal", name: "Literal", command: "./bin/agent-${variant}" },
      ],
      mcpServers: [
        { id: "srv", name: "Server", command: "./bin/server" },
        { id: "spelled", name: "Spelled", command: "./bin/.//spelled-server" },
      ],
    });
    const src = await makeSourceDir(manifest, {
      "bin/agent.mjs": "#!/usr/bin/env node\n",
      "bin/agent-${variant}": "#!/bin/sh\n",
      "bin/server": "#!/bin/sh\n",
      "bin/spelled-server": "#!/bin/sh\n",
      "bin/helper": "#!/bin/sh\n",
      "dist/index.js": "module.exports = {};",
    });
    const launchers = ["agent.mjs", "agent-${variant}", "server", "spelled-server"];
    for (const rel of [...launchers.map((name) => `bin/${name}`), "bin/helper"]) {
      await fs.chmod(path.join(src, rel), 0o644);
    }

    expect((await packAndInstall(src, manifest)).status).toBe("installed");

    const root = path.join(pluginsRoot, "acme.windows-packed");
    const helperMode = await mode(path.join(root, "bin", "helper"));
    expect(helperMode & 0o111).toBe(0);
    for (const name of launchers) {
      expect(await mode(path.join(root, "bin", name))).toBe(helperMode | 0o111);
    }
    expect(await isExecutable(path.join(root, "dist", "index.js"))).toBe(false);
    expect(await isExecutable(path.join(root, "plugin.json"))).toBe(false);
  });

  it("leaves PATH commands and an absent launcher alone and still installs", async () => {
    const manifest = launcherManifest("acme.path-agent", {
      agents: [
        { ...agent, command: "node" },
        { ...agent, id: "absent", name: "Absent", command: "./bin/absent" },
      ],
    });
    const src = await makeSourceDir(manifest, { node: "x", "bin/other": "x" });

    expect((await packAndInstall(src, manifest)).status).toBe("installed");
    const root = path.join(pluginsRoot, "acme.path-agent");
    expect(await isExecutable(path.join(root, "node"))).toBe(false);
    expect(await isExecutable(path.join(root, "bin", "other"))).toBe(false);
  });

  it("makes a directory install's launcher executable but not a file it links to outside the plugin", async () => {
    const outside = path.join(tmpDir, "outside-target");
    await fs.writeFile(outside, "#!/bin/sh\n", { mode: 0o644 });
    const outsideMode = await mode(outside);
    const manifest = launcherManifest("acme.linked-launcher", {
      agents: [
        { ...agent, command: "./bin/agent" },
        { ...agent, id: "inside", name: "Inside", command: "./bin/inside" },
      ],
    });
    const src = await makeSourceDir(manifest, { "bin/inside": "#!/bin/sh\n" });
    await fs.chmod(path.join(src, "bin", "inside"), 0o644);
    await fs.symlink(outside, path.join(src, "bin", "agent"));
    const service = new PluginService(pluginsRoot, "0.0.0");

    try {
      expect((await service.installPlugin(src)).status).toBe("installed");
    } finally {
      service.dispose();
    }

    expect(await mode(outside)).toBe(outsideMode);
    expect(
      await isExecutable(path.join(pluginsRoot, "acme.linked-launcher", "bin", "inside"))
    ).toBe(true);
  });
});

// #11302: an install can now be given up on. The guarantee that matters is not
// just that it stops — it's that stopping leaves the plugins root exactly as it
// was and, critically, releases `install.lock` so the very next install works.
// A cancel that stranded the lock would be worse than the silent install it
// replaced. These run against the real lockfile and a real archive.
describe("installPlugin — cancellation (#11302)", () => {
  it("returns cancelled, writes nothing, and frees the lock for the next install", async () => {
    const archive = await makeArchive(
      { name: "acme.cancelled", version: "1.0.0" },
      { "dist/index.js": "module.exports = {};" }
    );
    const service = new PluginService(pluginsRoot, "0.0.0");
    const jobId = "cancel-me";

    pluginInstallJobs.begin(jobId, () => {});
    // Cancel before the installer reaches its first checkpoint, which is the
    // point right after the lock is acquired — proper-lockfile can't be
    // interrupted, so that checkpoint is the earliest a cancel can be honoured.
    pluginInstallJobs.cancel(jobId);
    const result = await service.installPlugin(archive, { jobId });
    pluginInstallJobs.end(jobId);

    expect(result).toEqual({ status: "cancelled" });
    expect(await exists(path.join(pluginsRoot, "acme.cancelled"))).toBe(false);
    const entries = await fs.readdir(pluginsRoot);
    expect(entries.filter((e) => e.startsWith(".install-tmp-"))).toHaveLength(0);

    // The real proof the lock was released: a second install through the same
    // root succeeds instead of timing out on a stranded `install.lock`.
    const followUp = await service.installPlugin(archive);
    expect(followUp).toEqual({ status: "installed", pluginId: "acme.cancelled" });

    service.dispose();
  });

  it("cancels mid-extraction and still leaves no staging directory behind", async () => {
    const archive = await makeArchive(
      { name: "acme.midcancel", version: "1.0.0" },
      { "dist/index.js": "module.exports = {};" }
    );
    const service = new PluginService(pluginsRoot, "0.0.0");
    const jobId = "cancel-mid";

    // Cancel on the first ENTRY report, not the phase transition. The
    // `extracting` phase is emitted BEFORE `extractPluginArchive` is called, so
    // cancelling there would be caught by the post-extraction checkpoint and the
    // test would pass even if the signal were never threaded into extraction at
    // all. An entry event only exists once extraction is genuinely under way.
    pluginInstallJobs.begin(jobId, (event) => {
      if (event.entry !== undefined) pluginInstallJobs.cancel(jobId);
    });
    const result = await service.installPlugin(archive, { jobId });
    pluginInstallJobs.end(jobId);

    expect(result).toEqual({ status: "cancelled" });
    expect(await exists(path.join(pluginsRoot, "acme.midcancel"))).toBe(false);
    const entries = await fs.readdir(pluginsRoot);
    expect(entries.filter((e) => e.startsWith(".install-tmp-"))).toHaveLength(0);

    service.dispose();
  });

  it("reports extraction_timeout, not archive_invalid, when the deadline trips", async () => {
    // A slow source is not a corrupt archive — the codes drive different advice.
    const archive = await makeArchive({ name: "acme.slowpoke", version: "1.0.0" });
    const service = new PluginService(pluginsRoot, "0.0.0");

    const extractSpy = vi
      .spyOn(PluginArchive, "extractPluginArchive")
      .mockRejectedValueOnce(new PluginArchive.PluginArchiveDeadlineError("too slow"));

    const result = await service.installPlugin(archive);
    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.errors[0]?.code).toBe("extraction_timeout");
    }
    expect(await exists(path.join(pluginsRoot, "acme.slowpoke"))).toBe(false);

    extractSpy.mockRestore();
    service.dispose();
  });

  it("installs normally when no job is registered for the supplied id", async () => {
    // A stale jobId (its registration already torn down) must not wedge the
    // install — the registry is advisory, never a gate.
    const archive = await makeArchive({ name: "acme.nojob", version: "1.0.0" });
    const service = new PluginService(pluginsRoot, "0.0.0");

    const result = await service.installPlugin(archive, { jobId: "never-registered" });
    expect(result).toEqual({ status: "installed", pluginId: "acme.nojob" });

    service.dispose();
  });
});

describe("installPlugin — validation failures (rollback)", () => {
  it("rejects an unknown top-level manifest key without writing a directory", async () => {
    const archive = await makeArchive({
      name: "acme.bad-key",
      version: "1.0.0",
      bogusUnknownKey: true,
    });
    const service = new PluginService(pluginsRoot, "0.0.0");

    const result = await service.installPlugin(archive);

    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.errors.some((e) => e.code === "manifest_invalid")).toBe(true);
    }
    expect(await exists(path.join(pluginsRoot, "acme.bad-key"))).toBe(false);

    service.dispose();
  });

  it("rejects a reserved daintree.* namespace with namespace_unauthorized", async () => {
    const archive = await makeArchive({ name: "daintree.evil", version: "1.0.0" });
    const service = new PluginService(pluginsRoot, "0.0.0");

    const result = await service.installPlugin(archive);

    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.errors.some((e) => e.code === "namespace_unauthorized")).toBe(true);
    }
    expect(await exists(path.join(pluginsRoot, "daintree.evil"))).toBe(false);

    service.dispose();
  });

  it("installs and loads a plugin outside its engines.daintree range, with a warning", async () => {
    const archive = await makeArchive({
      name: "acme.future",
      version: "1.0.0",
      engines: { daintree: ">=99.0.0" },
    });
    const service = new PluginService(pluginsRoot, "0.0.0");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const result = await service.installPlugin(archive);

      expect(result.status).toBe("installed");
      expect(await exists(path.join(pluginsRoot, "acme.future"))).toBe(true);
      expect(service.hasPlugin("acme.future")).toBe(true);
      expect(vi.mocked(broadcastToRenderer)).toHaveBeenCalledWith(
        CHANNELS.NOTIFICATION_SHOW_TOAST,
        expect.objectContaining({
          type: "warning",
          message: expect.stringContaining('"acme.future" targets Daintree >=99.0.0'),
        })
      );
    } finally {
      warnSpy.mockRestore();
      service.dispose();
    }
  });

  function tourManifest(name: string): ManifestShape {
    return {
      name,
      version: "1.0.0",
      contributes: {
        tours: [
          {
            id: "welcome",
            title: "Welcome Tour",
            componentPath: "dist/tour.js",
            chapters: [
              { id: "intro", duration: 6, audioUrl: "tours/intro.ogg", narrationHash: "3fa9c21e" },
            ],
          },
        ],
      },
    };
  }

  it("refuses an archive missing a declared tour scene module before swapping it in", async () => {
    const archive = await makeArchive(tourManifest("acme.no-scene"));
    const service = new PluginService(pluginsRoot, "0.0.0");

    const result = await service.installPlugin(archive);

    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.errors).toEqual([
        {
          code: "archive_invalid",
          message: 'tours[0].componentPath "dist/tour.js" is missing from the plugin',
        },
      ]);
    }
    expect(await exists(path.join(pluginsRoot, "acme.no-scene"))).toBe(false);

    service.dispose();
  });

  it("installs a tour whose local narration is missing, since it plays silently", async () => {
    const source = await makeSourceDir(tourManifest("acme.silent-tour"), {
      "dist/tour.js": "export default {};",
    });
    const service = new PluginService(pluginsRoot, "0.0.0");

    const result = await service.installPlugin(source);

    expect(result.status).toBe("installed");
    service.dispose();
  });

  it("installs a directory whose scene module is a relative link inside the plugin", async () => {
    const source = await makeSourceDir(tourManifest("acme.linked-scene"), {
      "dist/scenes.js": "export default {};",
    });
    await fs.symlink("scenes.js", path.join(source, "dist", "tour.js"));
    const service = new PluginService(pluginsRoot, "0.0.0");

    const result = await service.installPlugin(source);

    expect(result.status).toBe("installed");
    service.dispose();
  });

  it("returns archive_invalid for a missing source path", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");

    const result = await service.installPlugin(path.join(tmpDir, "does-not-exist.dntr"));

    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.errors[0].code).toBe("archive_invalid");
    }

    service.dispose();
  });
});

describe("installPlugin — upgrade swap", () => {
  it("swaps an existing plugin to the new version and removes the old directory", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");

    const v1 = await makeArchive({ name: "acme.upgrade", version: "1.0.0" }, { "v1.txt": "one" });
    const first = await service.installPlugin(v1);
    expect(first.status).toBe("installed");
    expect(await exists(path.join(pluginsRoot, "acme.upgrade", "v1.txt"))).toBe(true);

    const v2 = await makeArchive({ name: "acme.upgrade", version: "2.0.0" }, { "v2.txt": "two" });
    const second = await service.installPlugin(v2);
    expect(second.status).toBe("installed");

    // New version's file present, old version's file gone — a true swap, not a merge.
    expect(await exists(path.join(pluginsRoot, "acme.upgrade", "v2.txt"))).toBe(true);
    expect(await exists(path.join(pluginsRoot, "acme.upgrade", "v1.txt"))).toBe(false);

    const entries = await fs.readdir(pluginsRoot);
    expect(entries.filter((e) => e.includes(".old-"))).toHaveLength(0);

    service.dispose();
  });

  it.each([
    { from: {}, to: { instanceMode: "project" } },
    { from: { instanceMode: "project" }, to: {} },
  ])(
    "refuses an update that changes the instance mode from the folder's manifest alone (%o)",
    async ({ from, to }) => {
      const pluginDir = path.join(pluginsRoot, "acme.modeflip");
      await fs.mkdir(pluginDir, { recursive: true });
      const installed = JSON.stringify({ name: "acme.modeflip", version: "1.0.0", ...from });
      await fs.writeFile(path.join(pluginDir, "plugin.json"), installed);
      const service = new PluginService(pluginsRoot, "0.0.0");

      const archive = await makeArchive(
        { name: "acme.modeflip", version: "2.0.0", main: "dist/index.js", ...to },
        { "dist/index.js": "module.exports = {};" }
      );
      const result = await service.installPlugin(archive);

      expect(result.status === "failed" && result.errors[0]?.code).toBe("instance_mode_changed");
      expect(await fs.readFile(path.join(pluginDir, "plugin.json"), "utf-8")).toBe(installed);
      expect(await exists(path.join(pluginDir, "dist"))).toBe(false);
      const entries = await fs.readdir(pluginsRoot);
      expect(entries.filter((e) => e.startsWith(".install-tmp-") || e.includes(".old-"))).toEqual(
        []
      );
      service.dispose();
    }
  );

  it("preserves the plugin's separate settings file across an upgrade", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");

    const v1 = await makeArchive({ name: "acme.keep-settings", version: "1.0.0" });
    await service.installPlugin(v1);

    // Settings live under a sibling `plugin-settings/` root, never inside the
    // plugin dir, so the directory swap must not touch them.
    const settingsRoot = path.join(tmpDir, "plugin-settings");
    await fs.mkdir(settingsRoot, { recursive: true });
    const settingsFile = path.join(settingsRoot, "acme.keep-settings.json");
    await fs.writeFile(settingsFile, JSON.stringify({ apiKey: "secret-token" }));

    const v2 = await makeArchive({ name: "acme.keep-settings", version: "2.0.0" });
    await service.installPlugin(v2);

    expect(await exists(settingsFile)).toBe(true);
    expect(JSON.parse(await fs.readFile(settingsFile, "utf-8"))).toEqual({
      apiKey: "secret-token",
    });

    service.dispose();
  });

  it("preserves installedAt and records updatedAt on an upgrade", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");

    const v1 = await makeArchive({ name: "acme.stamp", version: "1.0.0" });
    expect((await service.installPlugin(v1)).status).toBe("installed");
    const firstInfo = service.listPlugins().find((p) => p.manifest.name === "acme.stamp");
    expect(firstInfo).toBeDefined();
    const originalInstalledAt = firstInfo!.installedAt;
    expect(originalInstalledAt).toBeGreaterThan(0);
    // First install records no upgrade timestamp.
    expect(firstInfo!.updatedAt).toBeUndefined();

    const before = Date.now();
    const v2 = await makeArchive({ name: "acme.stamp", version: "2.0.0" });
    expect((await service.installPlugin(v2)).status).toBe("installed");

    const secondInfo = service.listPlugins().find((p) => p.manifest.name === "acme.stamp");
    expect(secondInfo).toBeDefined();
    // installedAt is preserved from the first install; updatedAt is newly set.
    expect(secondInfo!.installedAt).toBe(originalInstalledAt);
    expect(secondInfo!.updatedAt).toBeGreaterThanOrEqual(before);

    service.dispose();
  });

  it("clears a prior updateAvailable flag on a successful upgrade", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");

    const v1 = await makeArchive({ name: "acme.clearflag", version: "1.0.0" });
    expect((await service.installPlugin(v1)).status).toBe("installed");

    // Simulate an update-check having flagged an available update.
    const records = storeMock.get("plugins") as { installed?: Record<string, unknown> } | undefined;
    const installed = (records?.installed ?? {}) as Record<string, Record<string, unknown>>;
    installed["acme.clearflag"] = {
      ...installed["acme.clearflag"],
      updateAvailable: { version: "2.0.0", channel: "manual" },
    };
    storeMock.set("plugins", { ...records, installed });

    const v2 = await makeArchive({ name: "acme.clearflag", version: "2.0.0" });
    expect((await service.installPlugin(v2)).status).toBe("installed");

    const info = service.listPlugins().find((p) => p.manifest.name === "acme.clearflag");
    expect(info?.updateAvailable).toBeNull();

    service.dispose();
  });

  it("restores the old plugin's runtime state when the swap rolls back", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");

    const v1 = await makeArchive({ name: "acme.rollback", version: "1.0.0" }, { "v1.txt": "one" });
    expect((await service.installPlugin(v1)).status).toBe("installed");
    expect(service.listPlugins().some((p) => p.manifest.name === "acme.rollback")).toBe(true);

    // Fail the move-in rename (2nd call) so the swap rolls back: 1=park-aside,
    // 2=move-new-in (throws), 3=restore-parked. Real impl for park + restore.
    const real = (await vi.importActual<typeof import("../../utils/fs.js")>("../../utils/fs.js"))
      .resilientRename;
    vi.mocked(resilientRename)
      .mockImplementationOnce((s, d) => real(s, d))
      .mockImplementationOnce(() =>
        Promise.reject(Object.assign(new Error("disk full"), { code: "ENOSPC" }))
      )
      .mockImplementationOnce((s, d) => real(s, d));

    const v2 = await makeArchive({ name: "acme.rollback", version: "2.0.0" }, { "v2.txt": "two" });
    const result = await service.installPlugin(v2);

    expect(result.status).toBe("failed");
    if (result.status === "failed") expect(result.errors[0].code).toBe("swap_failed");
    // On-disk rollback: the old version is restored, no parked dir leaks.
    expect(await exists(path.join(pluginsRoot, "acme.rollback", "v1.txt"))).toBe(true);
    expect(await exists(path.join(pluginsRoot, "acme.rollback", "v2.txt"))).toBe(false);
    expect((await fs.readdir(pluginsRoot)).filter((e) => e.includes(".old-"))).toHaveLength(0);
    // Runtime rollback: the old plugin is loaded again, not left torn down.
    expect(service.listPlugins().some((p) => p.manifest.name === "acme.rollback")).toBe(true);

    service.dispose();
  });
});

describe("installPlugin — load + provenance edge cases", () => {
  it("returns load_failed (not an unhandled rejection) when a manifest field throws downstream", async () => {
    // A malformed `when` expression passes the schema (any non-empty string)
    // but throws in the when-clause parser during loadPlugin.
    const archive = await makeArchive({
      name: "acme.bad-when",
      version: "1.0.0",
      contributes: {
        menuItems: [
          { label: "Run", location: "terminal", actionId: "acme.bad-when.run", when: "foo &&" },
        ],
      },
    });
    const service = new PluginService(pluginsRoot, "0.0.0");

    const result = await service.installPlugin(archive);

    expect(result.status).toBe("failed");
    if (result.status === "failed") expect(result.errors[0].code).toBe("load_failed");
    // The swap committed; the directory is deliberately left in place.
    expect(await exists(path.join(pluginsRoot, "acme.bad-when", "plugin.json"))).toBe(true);

    service.dispose();
  });

  it("restores the old version on disk and runtime when an upgrade's load fails post-swap", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");

    const v1 = await makeArchive(
      { name: "acme.up-loadfail", version: "1.0.0" },
      { "v1.txt": "one" }
    );
    expect((await service.installPlugin(v1)).status).toBe("installed");
    expect(service.listPlugins().some((p) => p.manifest.name === "acme.up-loadfail")).toBe(true);

    // v2's manifest passes the schema but throws in loadPlugin (malformed `when`).
    const v2 = await makeArchive(
      {
        name: "acme.up-loadfail",
        version: "2.0.0",
        contributes: {
          menuItems: [
            {
              label: "Run",
              location: "terminal",
              actionId: "acme.up-loadfail.run",
              when: "foo &&",
            },
          ],
        },
      },
      { "v2.txt": "two" }
    );
    const result = await service.installPlugin(v2);

    expect(result.status).toBe("failed");
    if (result.status === "failed") expect(result.errors[0].code).toBe("load_failed");

    // On-disk rollback: v1 restored, v2 gone, no parked dir leaks.
    expect(await exists(path.join(pluginsRoot, "acme.up-loadfail", "v1.txt"))).toBe(true);
    expect(await exists(path.join(pluginsRoot, "acme.up-loadfail", "v2.txt"))).toBe(false);
    expect((await fs.readdir(pluginsRoot)).filter((e) => e.includes(".old-"))).toHaveLength(0);

    // Runtime rollback: v1 is live again, not left torn down.
    expect(service.listPlugins().some((p) => p.manifest.name === "acme.up-loadfail")).toBe(true);

    service.dispose();
  });

  it("returns installed (not load_failed) when the plugin id is disabled", async () => {
    storeState.set("plugins", { disabled: ["acme.disabled-install"] });
    const archive = await makeArchive({ name: "acme.disabled-install", version: "1.0.0" });
    const service = new PluginService(pluginsRoot, "0.0.0");

    const result = await service.installPlugin(archive);

    expect(result).toEqual({ status: "installed", pluginId: "acme.disabled-install" });
    expect(await exists(path.join(pluginsRoot, "acme.disabled-install", "plugin.json"))).toBe(true);
    const installed = (storeState.get("plugins") as { installed: Record<string, unknown> })
      .installed["acme.disabled-install"] as { source: string };
    expect(installed.source).toBe("sideload");

    service.dispose();
  });

  it("installs a disabled out-of-range plugin without loading it or warning", async () => {
    storeState.set("plugins", { disabled: ["acme.disabled-future"] });
    const archive = await makeArchive({
      name: "acme.disabled-future",
      version: "1.0.0",
      engines: { daintree: ">=99.0.0" },
    });
    const service = new PluginService(pluginsRoot, "0.0.0");

    try {
      const result = await service.installPlugin(archive);

      expect(result).toEqual({ status: "installed", pluginId: "acme.disabled-future" });
      expect(service.hasPlugin("acme.disabled-future")).toBe(false);
      expect(
        vi
          .mocked(broadcastToRenderer)
          .mock.calls.filter(([channel]) => channel === CHANNELS.NOTIFICATION_SHOW_TOAST)
      ).toHaveLength(0);
    } finally {
      service.dispose();
    }
  });

  it("upgrades to an out-of-range version, loading it with a warning", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const v1 = await makeArchive({ name: "acme.future-up", version: "1.0.0" });
      expect((await service.installPlugin(v1)).status).toBe("installed");

      const v2 = await makeArchive(
        { name: "acme.future-up", version: "2.0.0", engines: { daintree: ">=99.0.0" } },
        { "v2.txt": "two" }
      );
      expect((await service.installPlugin(v2)).status).toBe("installed");

      expect(service.listPlugins().find((p) => p.manifest.name === "acme.future-up")).toMatchObject(
        { manifest: { version: "2.0.0" } }
      );
      expect(await exists(path.join(pluginsRoot, "acme.future-up", "v2.txt"))).toBe(true);
      expect((await fs.readdir(pluginsRoot)).filter((e) => e.includes(".old-"))).toHaveLength(0);
      expect(
        vi
          .mocked(broadcastToRenderer)
          .mock.calls.filter(
            ([channel, payload]) =>
              channel === CHANNELS.NOTIFICATION_SHOW_TOAST &&
              (payload as { message?: string }).message?.includes('"acme.future-up"')
          )
      ).toHaveLength(1);
    } finally {
      warnSpy.mockRestore();
      service.dispose();
    }
  });

  it("does not leak a parked old dir when a disabled plugin is upgraded", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");

    const v1 = await makeArchive(
      { name: "acme.disabled-up", version: "1.0.0" },
      { "v1.txt": "one" }
    );
    expect((await service.installPlugin(v1)).status).toBe("installed");

    // Disable the plugin so the upgrade returns early (disabled plugins aren't
    // reloaded) — the parked old dir must still be reaped before that return.
    storeState.set("plugins", {
      ...(storeState.get("plugins") as object),
      disabled: ["acme.disabled-up"],
    });

    const v2 = await makeArchive(
      { name: "acme.disabled-up", version: "2.0.0" },
      { "v2.txt": "two" }
    );
    expect((await service.installPlugin(v2)).status).toBe("installed");

    // New version on disk, and NO parked `<pluginId>.old-<uuid>` dir left behind.
    expect(await exists(path.join(pluginsRoot, "acme.disabled-up", "v2.txt"))).toBe(true);
    expect(await exists(path.join(pluginsRoot, "acme.disabled-up", "v1.txt"))).toBe(false);
    expect((await fs.readdir(pluginsRoot)).filter((e) => e.includes(".old-"))).toHaveLength(0);

    service.dispose();
  });

  it("lists the version a disabled install wrote, not the one it replaced (#15053)", async () => {
    storeState.set("plugins", { disabled: ["acme.disabled-list"] });
    const service = new PluginService(pluginsRoot, "0.0.0");
    const row = () => service.listPlugins().filter((p) => p.instanceId === "acme.disabled-list");

    try {
      const v1 = await makeArchive({ name: "acme.disabled-list", version: "1.0.0" });
      expect((await service.installPlugin(v1)).status).toBe("installed");
      // A fresh disabled install is listed straight away, as the next launch would.
      expect(row()).toMatchObject([{ manifest: { version: "1.0.0" }, disabled: true }]);

      const v3 = await makeArchive({ name: "acme.disabled-list", version: "3.0.0" });
      expect((await service.installPlugin(v3)).status).toBe("installed");
      expect(row()).toMatchObject([{ manifest: { version: "3.0.0" }, disabled: true }]);
      expect(service.hasPlugin("acme.disabled-list")).toBe(false);

      // Uninstalling releases what the disabled install recorded, so the id
      // can be installed again this session.
      await service.uninstallPlugin("acme.disabled-list");
      expect(row()).toEqual([]);
      const again = await makeArchive({ name: "acme.disabled-list", version: "2.0.0" });
      expect((await service.installPlugin(again)).status).toBe("installed");
    } finally {
      service.dispose();
    }
  });

  it("leaves the OLD installed record intact when an upgrade's load fails post-swap", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");

    const v1 = await makeArchive({ name: "acme.rec-rollback", version: "1.0.0" });
    expect((await service.installPlugin(v1)).status).toBe("installed");
    const before = (storeState.get("plugins") as { installed: Record<string, unknown> }).installed[
      "acme.rec-rollback"
    ] as { version?: string; archiveHash: string | null };
    const oldHash = before.archiveHash;
    expect(oldHash).toMatch(/^[a-f0-9]{64}$/);

    // v2's manifest passes the schema but throws in loadPlugin (malformed `when`),
    // so the post-swap rollback restores both the old dir AND its record.
    const v2 = await makeArchive({
      name: "acme.rec-rollback",
      version: "2.0.0",
      contributes: {
        menuItems: [
          {
            label: "Run",
            location: "terminal",
            actionId: "acme.rec-rollback.run",
            when: "foo &&",
          },
        ],
      },
    });
    const result = await service.installPlugin(v2);
    expect(result.status).toBe("failed");
    if (result.status === "failed") expect(result.errors[0].code).toBe("load_failed");

    // The store must hold the OLD record (old hash, no new updatedAt), not the
    // failed new version — Settings + checkForUpdate baseline against this.
    const after = (storeState.get("plugins") as { installed: Record<string, unknown> }).installed[
      "acme.rec-rollback"
    ] as { archiveHash: string | null; updatedAt?: number };
    expect(after.archiveHash).toBe(oldHash);
    expect(after.updatedAt).toBeUndefined();

    service.dispose();
  });

  it("sweeps a leaked `<pluginId>.old-<uuid>` parked dir on initialize", async () => {
    await fs.mkdir(pluginsRoot, { recursive: true });
    // A real plugin and a leaked parked dir from a prior crashed upgrade.
    const realDir = path.join(pluginsRoot, "acme.survivor");
    await fs.mkdir(realDir, { recursive: true });
    await fs.writeFile(
      path.join(realDir, "plugin.json"),
      JSON.stringify({ name: "acme.survivor", version: "1.0.0" })
    );
    const parked = path.join(pluginsRoot, "acme.survivor.old-12345678-1234-4123-8123-1234567890ab");
    await fs.mkdir(parked, { recursive: true });

    const service = new PluginService(pluginsRoot, "0.0.0");
    await service.initialize();

    // Parked dir reaped; the real plugin dir untouched.
    expect(await exists(parked)).toBe(false);
    expect(await exists(realDir)).toBe(true);

    service.dispose();
  });

  it("loads the live plugin, not a parked `<pluginId>.old-<uuid>` copy that carries plugin.json", async () => {
    await fs.mkdir(pluginsRoot, { recursive: true });
    // The parked copy carries a valid plugin.json with the SAME name as the
    // live install — exactly the crash-leftover that could win the duplicate
    // race and get the live dir reaped if the sweep ran after the scan and the
    // scan didn't defensively skip the parked name.
    const realDir = path.join(pluginsRoot, "acme.survivor");
    await fs.mkdir(realDir, { recursive: true });
    await fs.writeFile(
      path.join(realDir, "plugin.json"),
      JSON.stringify({ name: "acme.survivor", version: "2.0.0" })
    );
    const parked = path.join(pluginsRoot, "acme.survivor.old-12345678-1234-4123-8123-1234567890ab");
    await fs.mkdir(parked, { recursive: true });
    await fs.writeFile(
      path.join(parked, "plugin.json"),
      JSON.stringify({ name: "acme.survivor", version: "1.0.0" })
    );

    const service = new PluginService(pluginsRoot, "0.0.0");
    await service.initialize();

    // The live dir is loaded (and survives); the parked copy never wins the
    // duplicate-name race and is reaped.
    const loaded = service.listPlugins().find((p) => p.manifest.name === "acme.survivor");
    expect(loaded).toBeDefined();
    expect(loaded?.dir).toBe(realDir);
    expect(loaded?.manifest.version).toBe("2.0.0");
    expect(await exists(realDir)).toBe(true);
    expect(await exists(parked)).toBe(false);

    service.dispose();
  });

  it("clears archiveHash when an archive install is replaced by a directory install", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");

    const archive = await makeArchive({ name: "acme.rehash", version: "1.0.0" });
    await service.installPlugin(archive);
    const afterArchive = (storeState.get("plugins") as { installed: Record<string, unknown> })
      .installed["acme.rehash"] as { archiveHash: string | null };
    expect(afterArchive.archiveHash).toMatch(/^[a-f0-9]{64}$/);

    const dir = await makeSourceDir({ name: "acme.rehash", version: "2.0.0" });
    await service.installPlugin(dir);
    const afterDir = (storeState.get("plugins") as { installed: Record<string, unknown> })
      .installed["acme.rehash"] as { archiveHash: string | null };
    expect(afterDir.archiveHash).toBeNull();

    service.dispose();
  });
});

describe("installPlugin — name collision (#10518)", () => {
  // The installer's `existing` probe only sees the user plugins root. These tests
  // reach into the service's launch-time bookkeeping (the same `reservedNames` /
  // `disabledPlugins` the deps bag exposes) to simulate a built-in or reserved
  // name that has no user-root directory.
  type Internals = {
    reservedNames: Set<string>;
    disabledPlugins: Map<string, { manifest: unknown; dir: string; isBuiltin: boolean }>;
  };

  it("rejects installing over a built-in name with name_collision and writes no dir", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");
    (service as unknown as Internals).disabledPlugins.set("acme.builtin-clash", {
      manifest: { name: "acme.builtin-clash" },
      dir: "/builtin/acme.builtin-clash",
      isBuiltin: true,
    });

    const archive = await makeArchive({ name: "acme.builtin-clash", version: "1.0.0" });
    const result = await service.installPlugin(archive);

    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.errors[0].code).toBe("name_collision");
    }
    expect(await exists(path.join(pluginsRoot, "acme.builtin-clash"))).toBe(false);
    // No temp/parked debris either — the guard returns before the swap.
    const entries = await fs.readdir(pluginsRoot).catch(() => [] as string[]);
    expect(entries.filter((e) => e.startsWith(".install-tmp-"))).toHaveLength(0);

    service.dispose();
  });

  it("rejects a fresh install whose id is a launch-reserved name", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");
    (service as unknown as Internals).reservedNames.add("acme.reserved-clash");

    const archive = await makeArchive({ name: "acme.reserved-clash", version: "1.0.0" });
    const result = await service.installPlugin(archive);

    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.errors[0].code).toBe("name_collision");
    }
    expect(await exists(path.join(pluginsRoot, "acme.reserved-clash"))).toBe(false);

    service.dispose();
  });

  it("still allows upgrading a normal user plugin whose dir already exists", async () => {
    // A reserved name with an EXISTING dir is a legitimate upgrade, not a
    // collision — the guard only fires on `!existing`.
    const service = new PluginService(pluginsRoot, "0.0.0");

    const v1 = await makeArchive({ name: "acme.not-a-clash", version: "1.0.0" });
    expect((await service.installPlugin(v1)).status).toBe("installed");

    const v2 = await makeArchive({ name: "acme.not-a-clash", version: "2.0.0" });
    expect((await service.installPlugin(v2)).status).toBe("installed");

    service.dispose();
  });
});

describe("installPlugin — running agents' credentials across an upgrade", () => {
  const TERMINAL = "term-agent-upgrade";

  function issueGrant(pluginId: string): string {
    return pluginMcpGrantRegistry.issue({
      pluginInstanceId: pluginId,
      scope: { databases: false, pluginEndpointId: "data" },
      serverName: "daintree-ledger",
      projectId: "a".repeat(64),
      terminalId: TERMINAL,
    }).grant.credentialId;
  }

  afterEach(() => {
    pluginMcpGrantRegistry.revokeTerminal(TERMINAL);
  });

  it("keeps them when the new version declares the same agent surface", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");
    try {
      const v1 = await makeArchive({
        name: "acme.agent-keep",
        version: "1.0.0",
        mcpName: "ledger",
      });
      expect((await service.installPlugin(v1)).status).toBe("installed");
      const credentialId = issueGrant("acme.agent-keep");

      const v2 = await makeArchive({
        name: "acme.agent-keep",
        version: "2.0.0",
        mcpName: "ledger",
      });
      expect((await service.installPlugin(v2)).status).toBe("installed");

      expect(pluginMcpGrantRegistry.isLive(credentialId)).toBe(true);
      expect(pluginMcpGrantRegistry.isHeld(credentialId)).toBe(false);
    } finally {
      service.dispose();
    }
  });

  it("revokes them when the new version declares a different agent surface", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");
    try {
      const v1 = await makeArchive({
        name: "acme.agent-change",
        version: "1.0.0",
        mcpName: "ledger",
      });
      expect((await service.installPlugin(v1)).status).toBe("installed");
      const credentialId = issueGrant("acme.agent-change");
      let heldDuringLoad = false;
      const spy = duringLoad(service, () => {
        heldDuringLoad =
          pluginMcpGrantRegistry.isLive(credentialId) &&
          pluginMcpGrantRegistry.isHeld(credentialId);
      });

      const v2 = await makeArchive({
        name: "acme.agent-change",
        version: "2.0.0",
        mcpName: "books",
      });
      expect((await service.installPlugin(v2)).status).toBe("installed");
      spy.mockRestore();

      // Held while the next version loaded, revoked once it was judged.
      expect(heldDuringLoad).toBe(true);
      expect(pluginMcpGrantRegistry.isLive(credentialId)).toBe(false);
    } finally {
      service.dispose();
    }
  });

  it("keeps them when a failed upgrade restores the version they were issued against", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");
    try {
      const v1 = await makeArchive({ name: "acme.agent-rollback", version: "1.0.0" });
      expect((await service.installPlugin(v1)).status).toBe("installed");
      const credentialId = issueGrant("acme.agent-rollback");

      // Passes the schema, throws in loadPlugin: the upgrade rolls back to v1.
      const v2 = await makeArchive({
        name: "acme.agent-rollback",
        version: "2.0.0",
        contributes: {
          menuItems: [
            {
              label: "Run",
              location: "terminal",
              actionId: "acme.agent-rollback.run",
              when: "foo &&",
            },
          ],
        },
      });
      expect((await service.installPlugin(v2)).status).toBe("failed");

      expect(pluginMcpGrantRegistry.isLive(credentialId)).toBe(true);
      expect(pluginMcpGrantRegistry.isHeld(credentialId)).toBe(false);
    } finally {
      service.dispose();
    }
  });

  it("keeps them when the swap fails and the old version is reloaded", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");
    try {
      const v1 = await makeArchive({ name: "acme.agent-swap", version: "1.0.0" });
      expect((await service.installPlugin(v1)).status).toBe("installed");
      const credentialId = issueGrant("acme.agent-swap");

      // 1=park-aside, 2=move-new-in (throws), 3=restore-parked.
      const real = (await vi.importActual<typeof import("../../utils/fs.js")>("../../utils/fs.js"))
        .resilientRename;
      vi.mocked(resilientRename)
        .mockImplementationOnce((s, d) => real(s, d))
        .mockImplementationOnce(() =>
          Promise.reject(Object.assign(new Error("disk full"), { code: "ENOSPC" }))
        )
        .mockImplementationOnce((s, d) => real(s, d));

      const v2 = await makeArchive({ name: "acme.agent-swap", version: "2.0.0" });
      const result = await service.installPlugin(v2);
      expect(result.status === "failed" && result.errors[0].code).toBe("swap_failed");

      expect(service.hasPlugin("acme.agent-swap")).toBe(true);
      expect(pluginMcpGrantRegistry.isLive(credentialId)).toBe(true);
      expect(pluginMcpGrantRegistry.isHeld(credentialId)).toBe(false);
    } finally {
      service.dispose();
    }
  });

  it("revokes them when the plugin is disabled while the upgrade loads it", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");
    try {
      const v1 = await makeArchive({ name: "acme.agent-race", version: "1.0.0" });
      expect((await service.installPlugin(v1)).status).toBe("installed");
      const credentialId = issueGrant("acme.agent-race");

      // The disable lands after the load read the disabled set, while the
      // plugin is in neither map, so the toggle itself finds nothing to unload.
      const spy = duringLoad(service, () => disablePlugin(service, "acme.agent-race"));

      const v2 = await makeArchive({ name: "acme.agent-race", version: "2.0.0" });
      await service.installPlugin(v2);
      spy.mockRestore();

      expect(pluginMcpGrantRegistry.isLive(credentialId)).toBe(false);
      expect(pluginMcpGrantRegistry.isHeld(credentialId)).toBe(false);
    } finally {
      service.dispose();
    }
  });

  it("revokes them when the upgraded plugin is disabled and stays unloaded", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");
    try {
      const v1 = await makeArchive({ name: "acme.agent-disabled", version: "1.0.0" });
      expect((await service.installPlugin(v1)).status).toBe("installed");
      const credentialId = issueGrant("acme.agent-disabled");
      storeState.set("plugins", {
        ...(storeState.get("plugins") as Record<string, unknown>),
        disabled: ["acme.agent-disabled"],
      });

      const v2 = await makeArchive({ name: "acme.agent-disabled", version: "2.0.0" });
      expect((await service.installPlugin(v2)).status).toBe("installed");

      expect(service.hasPlugin("acme.agent-disabled")).toBe(false);
      expect(pluginMcpGrantRegistry.isLive(credentialId)).toBe(false);
    } finally {
      service.dispose();
    }
  });
});

describe("installPlugin — consent reset on upgrade (#10518)", () => {
  afterEach(() => {
    // clearAllMocks keeps a stubbed implementation; what a test seeds must not leak.
    capConsentMock.listGrantsForPlugin.mockReset();
    capConsentMock.offerRestore.mockReset();
  });

  /** The live plugin registry, to stand in for a reload swapping the running instance. */
  function registry(service: PluginService): Map<string, Record<string, unknown>> {
    return (service as unknown as { plugins: Map<string, Record<string, unknown>> }).plugins;
  }

  /** The single offer-back the installer made, as the consent service received it. */
  function onlyOffer() {
    expect(capConsentMock.offerRestore).toHaveBeenCalledTimes(1);
    return (capConsentMock.offerRestore.mock.calls[0] as unknown[])[0] as {
      pluginId: string;
      pluginDisplayName: string;
      grants: unknown[];
      declaredCapabilities: string[];
      isCurrent: () => boolean;
    };
  }

  it("revokes the plugin's consent pins on upgrade but not on a fresh install", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");

    const v1 = await makeArchive({ name: "acme.consent-reset", version: "1.0.0" });
    expect((await service.installPlugin(v1)).status).toBe("installed");
    // A fresh install has no prior pins to inherit — nothing to revoke.
    expect(consentMock.revokeAllForPlugin).not.toHaveBeenCalled();

    consentMock.revokeAllForPlugin.mockClear();
    capConsentMock.revokeAllForPlugin.mockClear();
    const v2 = await makeArchive({ name: "acme.consent-reset", version: "2.0.0" });
    expect((await service.installPlugin(v2)).status).toBe("installed");

    // Any code change forces a consent re-prompt: the upgrade purges BOTH the MCP
    // TOFU pins and the JIT host-capability grants.
    expect(consentMock.revokeAllForPlugin).toHaveBeenCalledWith("acme.consent-reset");
    expect(capConsentMock.revokeAllForPlugin).toHaveBeenCalledWith("acme.consent-reset");

    service.dispose();
  });

  it("keeps every consent pin when the same archive is installed over itself (#14019)", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");

    const v1 = await makeArchive({ name: "acme.same-archive", version: "1.0.0" });
    expect((await service.installPlugin(v1)).status).toBe("installed");

    consentMock.revokeAllForPlugin.mockClear();
    capConsentMock.revokeAllForPlugin.mockClear();
    expect((await service.installPlugin(v1)).status).toBe("installed");

    // Byte-identical archive: no code changed, so nothing the user approved is reset.
    expect(consentMock.revokeAllForPlugin).not.toHaveBeenCalled();
    expect(capConsentMock.revokeAllForPlugin).not.toHaveBeenCalled();

    service.dispose();
  });

  it("offers back, after the upgrade, only the grants the new version still asks for (#14019)", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");
    const ID = "acme.offer-back";

    const v1 = await makeArchive({
      name: ID,
      version: "1.0.0",
      capabilities: ["terminal:read", "project:dispatch", "shell:exec"],
    });
    expect((await service.installPlugin(v1)).status).toBe("installed");

    const held = [
      { pluginId: ID, capability: "terminal:read", scopeKey: "global" },
      { pluginId: ID, capability: "project:dispatch", scopeKey: "global" },
      { pluginId: ID, capability: "shell:exec", scopeKey: "global" },
      { pluginId: ID, capability: "panel-attention", scopeKey: "global" },
      { pluginId: ID, capability: "external-link", site: "example.com", scopeKey: "global" },
    ];
    // What the store holds must be read before the purge clears it.
    capConsentMock.listGrantsForPlugin.mockImplementation(() =>
      capConsentMock.revokeAllForPlugin.mock.calls.length === 0 ? held : []
    );
    capConsentMock.revokeAllForPlugin.mockClear();

    // v2 drops shell:exec and has no panel reporting activity.
    const v2 = await makeArchive({
      name: ID,
      version: "2.0.0",
      displayName: "Offer Back",
      capabilities: ["terminal:read", "project:dispatch"],
    });
    expect((await service.installPlugin(v2)).status).toBe("installed");

    expect(capConsentMock.revokeAllForPlugin).toHaveBeenCalledWith(ID);
    const offer = onlyOffer();
    expect(offer.pluginId).toBe(ID);
    expect(offer.pluginDisplayName).toBe("Offer Back");
    expect(offer.declaredCapabilities).toEqual(["terminal:read", "project:dispatch"]);
    // shell:exec is no longer declared, no panel reports activity, and a site is never offered.
    expect(offer.grants).toEqual([held[0], held[1]]);

    // The answer only counts while v2 is what is installed, and only while the
    // instance it was offered to is the one running: any reload voids it.
    expect(offer.isCurrent()).toBe(true);
    const running = registry(service).get(ID)!;
    registry(service).set(ID, { ...running });
    expect(offer.isCurrent()).toBe(false);
    registry(service).set(ID, running);
    expect(offer.isCurrent()).toBe(true);
    const v3 = await makeArchive({ name: ID, version: "3.0.0" });
    expect((await service.installPlugin(v3)).status).toBe("installed");
    expect(offer.isCurrent()).toBe(false);

    service.dispose();
  });

  it("offers Allow host targeting back with the other switches after an update (#16767)", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");
    const ID = "acme.host-offer";
    const hostTargeting = { pluginId: ID, capability: "host:dispatch", scopeKey: "global" };

    const v1 = await makeArchive({ name: ID, version: "1.0.0", capabilities: ["host:dispatch"] });
    expect((await service.installPlugin(v1)).status).toBe("installed");
    capConsentMock.listGrantsForPlugin.mockImplementation(() =>
      capConsentMock.revokeAllForPlugin.mock.calls.length === 0 ? [hostTargeting] : []
    );
    capConsentMock.revokeAllForPlugin.mockClear();

    const v2 = await makeArchive({ name: ID, version: "2.0.0", capabilities: ["host:dispatch"] });
    expect((await service.installPlugin(v2)).status).toBe("installed");

    expect(capConsentMock.revokeAllForPlugin).toHaveBeenCalledWith(ID);
    expect(onlyOffer().grants).toEqual([hostTargeting]);

    service.dispose();
  });

  it("offers nothing back on a fresh install or a byte-identical reinstall (#14019)", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");
    capConsentMock.listGrantsForPlugin.mockReturnValue([
      { pluginId: "acme.no-offer", capability: "terminal:read", scopeKey: "global" },
    ]);

    const v1 = await makeArchive({
      name: "acme.no-offer",
      version: "1.0.0",
      capabilities: ["terminal:read"],
    });
    expect((await service.installPlugin(v1)).status).toBe("installed");
    expect((await service.installPlugin(v1)).status).toBe("installed");

    expect(capConsentMock.offerRestore).not.toHaveBeenCalled();
    expect(capConsentMock.revokeAllForPlugin).not.toHaveBeenCalled();

    service.dispose();
  });

  it("offers the purged grants back to the old version when the upgrade rolls back (#14019)", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");
    const ID = "acme.rollback-grants";

    const v1 = await makeArchive({
      name: ID,
      version: "1.0.0",
      displayName: "Rollback",
      capabilities: ["terminal:read"],
    });
    expect((await service.installPlugin(v1)).status).toBe("installed");
    const installed = () =>
      (storeState.get("plugins") as { installed: Record<string, { archiveHash: string | null }> })
        .installed[ID];
    const v1Hash = installed().archiveHash;

    const held = [
      { pluginId: ID, capability: "terminal:read", scopeKey: "global" },
      { pluginId: ID, capability: "shell:exec", scopeKey: "global" },
    ];
    capConsentMock.listGrantsForPlugin.mockReturnValue(held);

    // Passes the schema but throws in loadPlugin, so the old version comes back.
    const v2 = await makeArchive({
      name: ID,
      version: "2.0.0",
      capabilities: ["terminal:read", "shell:exec"],
      contributes: {
        menuItems: [{ label: "Run", location: "terminal", actionId: `${ID}.run`, when: "foo &&" }],
      },
    });
    const result = await service.installPlugin(v2);
    expect(result.status).toBe("failed");
    expect(capConsentMock.revokeAllForPlugin).toHaveBeenCalledWith(ID);

    // Never restored silently: the old version is offered what it still declares,
    // and the offer is bound to the old archive's record.
    const offer = onlyOffer();
    expect(offer.pluginDisplayName).toBe("Rollback");
    expect(offer.grants).toEqual([held[0]]);
    expect(installed().archiveHash).toBe(v1Hash);
    expect(offer.isCurrent()).toBe(true);
    installed().archiveHash = "f".repeat(64);
    expect(offer.isCurrent()).toBe(false);

    service.dispose();
  });

  it("purges when different bytes carry the same version (#14019)", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");
    const first = await makeArchive({ name: "acme.same-version", version: "1.0.0" });
    expect((await service.installPlugin(first)).status).toBe("installed");

    capConsentMock.revokeAllForPlugin.mockClear();
    consentMock.revokeAllForPlugin.mockClear();
    const rebuilt = await makeArchive(
      { name: "acme.same-version", version: "1.0.0" },
      { "README.md": "changed" }
    );
    expect((await service.installPlugin(rebuilt)).status).toBe("installed");

    expect(consentMock.revokeAllForPlugin).toHaveBeenCalledWith("acme.same-version");
    expect(capConsentMock.revokeAllForPlugin).toHaveBeenCalledWith("acme.same-version");
    service.dispose();
  });

  it("purges on a directory reinstall, which has no digest to compare (#14019)", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");
    const src = await makeSourceDir({ name: "acme.dir-reinstall", version: "1.0.0" });
    expect((await service.installPlugin(src)).status).toBe("installed");

    capConsentMock.revokeAllForPlugin.mockClear();
    expect((await service.installPlugin(src)).status).toBe("installed");

    expect(capConsentMock.revokeAllForPlugin).toHaveBeenCalledWith("acme.dir-reinstall");
    service.dispose();
  });

  it("purges a same-archive reinstall over a dev instance, whose code isn't the archive (#14019)", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");
    const v1 = await makeArchive({ name: "acme.dev-over", version: "1.0.0" });
    expect((await service.installPlugin(v1)).status).toBe("installed");
    const plugins = storeState.get("plugins") as {
      installed: Record<string, { devMode?: boolean }>;
    };
    plugins.installed["acme.dev-over"].devMode = true;

    capConsentMock.revokeAllForPlugin.mockClear();
    expect((await service.installPlugin(v1)).status).toBe("installed");

    expect(capConsentMock.revokeAllForPlugin).toHaveBeenCalledWith("acme.dev-over");
    service.dispose();
  });

  it("purges a same-archive reinstall over a running dev instance with a clean record (#14019)", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");
    const v1 = await makeArchive({ name: "acme.dev-running", version: "1.0.0" });
    expect((await service.installPlugin(v1)).status).toBe("installed");
    // Only the running instance knows: the flag must be read before the reinstall unloads it.
    registry(service).get("acme.dev-running")!.devMode = true;

    capConsentMock.revokeAllForPlugin.mockClear();
    expect((await service.installPlugin(v1)).status).toBe("installed");

    expect(capConsentMock.revokeAllForPlugin).toHaveBeenCalledWith("acme.dev-running");
    service.dispose();
  });

  it("offers grants back when the replaced plugin is disabled and never loads (#14019)", async () => {
    const ID = "acme.disabled-offer";
    const service = new PluginService(pluginsRoot, "0.0.0");
    const v1 = await makeArchive({ name: ID, version: "1.0.0", capabilities: ["terminal:read"] });
    expect((await service.installPlugin(v1)).status).toBe("installed");
    await service.setEnabled(ID, false);
    expect(registry(service).has(ID)).toBe(false);
    capConsentMock.listGrantsForPlugin.mockReturnValue([
      { pluginId: ID, capability: "terminal:read", scopeKey: "global" },
    ]);
    const load = vi.spyOn(
      service as unknown as { loadPlugin: (...args: unknown[]) => Promise<unknown> },
      "loadPlugin"
    );

    const v2 = await makeArchive({ name: ID, version: "2.0.0", capabilities: ["terminal:read"] });
    expect(await service.installPlugin(v2)).toEqual({ status: "installed", pluginId: ID });

    expect(load).not.toHaveBeenCalled();
    const offer = onlyOffer();
    expect(offer.grants).toEqual([
      { pluginId: ID, capability: "terminal:read", scopeKey: "global" },
    ]);
    // Nothing loaded, so the offer is bound to the archive alone.
    expect(offer.isCurrent()).toBe(true);
    load.mockRestore();
    service.dispose();
  });

  it("installs regardless when reading or offering back the grants fails (#14019)", async () => {
    const ID = "acme.offer-fails";
    const service = new PluginService(pluginsRoot, "0.0.0");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const v1 = await makeArchive({ name: ID, version: "1.0.0", capabilities: ["terminal:read"] });
      expect((await service.installPlugin(v1)).status).toBe("installed");

      capConsentMock.listGrantsForPlugin.mockImplementation(() => {
        throw new Error("store unreadable");
      });
      const v2 = await makeArchive({ name: ID, version: "2.0.0", capabilities: ["terminal:read"] });
      expect((await service.installPlugin(v2)).status).toBe("installed");
      // The purge still runs: a failed read offers nothing back, it never keeps grants.
      expect(capConsentMock.revokeAllForPlugin).toHaveBeenCalledWith(ID);
      expect(capConsentMock.offerRestore).not.toHaveBeenCalled();

      capConsentMock.listGrantsForPlugin.mockReturnValue([
        { pluginId: ID, capability: "terminal:read", scopeKey: "global" },
      ]);
      capConsentMock.offerRestore.mockRejectedValue(new Error("bridge gone"));
      const v3 = await makeArchive({ name: ID, version: "3.0.0", capabilities: ["terminal:read"] });
      expect((await service.installPlugin(v3)).status).toBe("installed");

      // An offer nobody ever answers holds neither the install nor the next one.
      capConsentMock.offerRestore.mockImplementation(() => new Promise<boolean>(() => {}));
      const v4 = await makeArchive({ name: ID, version: "4.0.0", capabilities: ["terminal:read"] });
      expect((await service.installPlugin(v4)).status).toBe("installed");
      const v5 = await makeArchive({ name: ID, version: "5.0.0", capabilities: ["terminal:read"] });
      expect((await service.installPlugin(v5)).status).toBe("installed");
    } finally {
      error.mockRestore();
      service.dispose();
    }
  });

  it("revokes the plugin's consent pins on uninstall", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");

    const v1 = await makeArchive({ name: "acme.uninstall-consent", version: "1.0.0" });
    expect((await service.installPlugin(v1)).status).toBe("installed");

    consentMock.revokeAllForPlugin.mockClear();
    capConsentMock.revokeAllForPlugin.mockClear();
    await service.uninstallPlugin("acme.uninstall-consent");

    // Uninstall is the other half of the consent-reset guarantee — a same-name
    // reinstall must not inherit the removed plugin's MCP or capability approvals.
    expect(consentMock.revokeAllForPlugin).toHaveBeenCalledWith("acme.uninstall-consent");
    expect(capConsentMock.revokeAllForPlugin).toHaveBeenCalledWith("acme.uninstall-consent");

    service.dispose();
  });

  it("keeps the cloud provider consent across an update and forgets it on uninstall (#17352)", async () => {
    // Uninstalls by earlier tests, heard with no cloud side to forget them, are drained first.
    setPluginCloudConsentForgetter(() => {});
    const forgotten: string[] = [];
    setPluginCloudConsentForgetter((pluginId) => forgotten.push(pluginId));
    const service = new PluginService(pluginsRoot, "0.0.0");
    try {
      const v1 = await makeArchive({ name: "acme.cloud-consent", version: "1.0.0" });
      expect((await service.installPlugin(v1)).status).toBe("installed");
      const v2 = await makeArchive({ name: "acme.cloud-consent", version: "2.0.0" });
      expect((await service.installPlugin(v2)).status).toBe("installed");
      // An update leaves it to the declarations: unchanged ones ask nothing again.
      expect(forgotten).toEqual([]);

      await service.uninstallPlugin("acme.cloud-consent");
      expect(forgotten).toEqual(["acme.cloud-consent"]);
    } finally {
      setPluginCloudConsentForgetter(null);
      service.dispose();
    }
  });
});

describe("loadDevPlugin — trust gates (#10518)", () => {
  it.each(["../../etc/passwd", "..", "foo/../../bar", "/abs/path", "no-dot-name"])(
    "rejects a non-scoped / traversal dev plugin id %s before any fs access",
    async (badId) => {
      const service = new PluginService(pluginsRoot, "0.0.0");
      await expect(service.loadDevPlugin(badId)).rejects.toThrow(/Invalid dev plugin id|scoped/);
      service.dispose();
    }
  );

  it("honors the persisted disabled set instead of force-loading", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");
    // A dev plugin present on disk but disabled in Preferences must NOT load —
    // the old code passed an empty disabled set and would have force-loaded it.
    const devDir = path.join(pluginsRoot, "acme.dev-honor");
    await fs.mkdir(devDir, { recursive: true });
    await fs.writeFile(
      path.join(devDir, "plugin.json"),
      JSON.stringify({ name: "acme.dev-honor", version: "1.0.0" })
    );
    (
      service as unknown as { records: { setEnabled(id: string, enabled: boolean): void } }
    ).records.setEnabled("acme.dev-honor", false);

    await expect(service.loadDevPlugin("acme.dev-honor")).rejects.toThrow(/disabled|Couldn't load/);

    service.dispose();
  });
});

describe("dev sessions — full-artifact reconcile (#12277)", () => {
  const DEV_ID = "acme.dev-session";

  /** A dev plugin exactly as `daintree-plugin dev` leaves it: marker + built dist. */
  async function writeDevPlugin(version = "1.0.0", mcpName?: string): Promise<string> {
    const dir = path.join(pluginsRoot, DEV_ID);
    await fs.mkdir(path.join(dir, "dist"), { recursive: true });
    await fs.writeFile(
      path.join(dir, "plugin.json"),
      JSON.stringify({
        name: DEV_ID,
        version,
        main: "dist/index.js",
        ...(mcpName !== undefined ? { mcpName } : {}),
      })
    );
    await fs.writeFile(path.join(dir, "dist", "index.js"), "module.exports = {};");
    await fs.writeFile(path.join(dir, ".dev-marker"), "");
    return dir;
  }

  /** Reach the private reconcile the artifact watcher drives. */
  function reload(service: PluginService): Promise<boolean> {
    return (
      service as unknown as { reloadDevPlugin(id: string): Promise<boolean> }
    ).reloadDevPlugin(DEV_ID);
  }

  function devStatus(service: PluginService) {
    // The dev facets moved under `dev` when the channel broadened to carry
    // production worker health too (#12278); `viewGeneration` stayed at the root
    // because it describes the instance, not the session. Flattened here so the
    // assertions below keep reading the way they were written.
    const status = service.listPluginRuntimeStatuses().find((s) => s.pluginId === DEV_ID);
    if (!status || !status.dev) return undefined;
    return { ...status.dev, viewGeneration: status.viewGeneration };
  }

  it("opens a session on load and reports the live view generation", async () => {
    await writeDevPlugin();
    const service = new PluginService(pluginsRoot, "0.0.0");
    await service.loadDevPlugin(DEV_ID);

    const status = devStatus(service);
    expect(status).toBeDefined();
    // The generation is the load-bearing field — whether the native watcher has
    // finished arming by now is a race this assertion has no business on.
    expect(typeof status?.viewGeneration).toBe("number");
    expect(status?.reloadCount).toBe(0);

    service.dispose();
  });

  it("mints a fresh view generation on every rebuild — the drift this issue is about", async () => {
    await writeDevPlugin();
    const service = new PluginService(pluginsRoot, "0.0.0");
    await service.loadDevPlugin(DEV_ID);
    const before = devStatus(service)?.viewGeneration;

    await writeDevPlugin("1.0.1");
    expect(await reload(service)).toBe(true);

    const after = devStatus(service);
    expect(after?.viewGeneration).toBeGreaterThan(before as number);
    expect(after?.reloadCount).toBe(1);
    // The manifest was re-read, not carried over from the previous load.
    expect(service.listPlugins().find((p) => p.manifest.name === DEV_ID)?.manifest.version).toBe(
      "1.0.1"
    );

    service.dispose();
  });

  it("keeps the running plugin when plugin.json is mid-save, and says why", async () => {
    const dir = await writeDevPlugin();
    const service = new PluginService(pluginsRoot, "0.0.0");
    await service.loadDevPlugin(DEV_ID);
    const before = devStatus(service)?.viewGeneration;

    await fs.writeFile(path.join(dir, "plugin.json"), '{ "name": "acme.dev-sess');
    expect(await reload(service)).toBe(false);

    // Still loaded, still on the generation it was serving.
    expect(service.listPlugins().some((p) => p.manifest.name === DEV_ID)).toBe(true);
    const status = devStatus(service);
    expect(status?.viewGeneration).toBe(before);
    expect(status?.reloadCount).toBe(0);
    expect(status?.detail).toBeTruthy();

    service.dispose();
  });

  it("refuses to reconcile a plugin the user disabled while the session ran", async () => {
    await writeDevPlugin();
    const service = new PluginService(pluginsRoot, "0.0.0");
    await service.loadDevPlugin(DEV_ID);
    (
      service as unknown as { records: { setEnabled(id: string, enabled: boolean): void } }
    ).records.setEnabled(DEV_ID, false);

    expect(await reload(service)).toBe(false);

    // An unload-then-load would have quietly brought a disabled plugin back.
    expect(service.listPlugins().some((p) => p.manifest.name === DEV_ID)).toBe(true);
    expect(devStatus(service)?.reloadCount).toBe(0);

    service.dispose();
  });

  it("carries the author's log buffer across a rebuild", async () => {
    // An ordinary unload clears the ring buffer; a rebuild must not, or the
    // Logs tab is empty every time the author saves to fix what it was showing.
    await writeDevPlugin();
    const service = new PluginService(pluginsRoot, "0.0.0");
    await service.loadDevPlugin(DEV_ID);
    (service as unknown as { logBuffers: Map<string, unknown[]> }).logBuffers.set(DEV_ID, [
      { ts: 1, level: "error", message: "the error the author is fixing" },
    ]);

    await writeDevPlugin("1.0.2");
    expect(await reload(service)).toBe(true);

    const buffer = (service as unknown as { logBuffers: Map<string, unknown[]> }).logBuffers.get(
      DEV_ID
    );
    expect(buffer).toEqual([{ ts: 1, level: "error", message: "the error the author is fixing" }]);

    service.dispose();
  });

  it("keeps the running plugin when the manifest stops matching the schema", async () => {
    // Syntactically fine, so a JSON.parse-only preflight would have unloaded
    // the working plugin and then failed to load it back.
    const dir = await writeDevPlugin();
    const service = new PluginService(pluginsRoot, "0.0.0");
    await service.loadDevPlugin(DEV_ID);

    await fs.writeFile(path.join(dir, "plugin.json"), JSON.stringify({ name: DEV_ID }));
    expect(await reload(service)).toBe(false);

    expect(service.listPlugins().some((p) => p.manifest.name === DEV_ID)).toBe(true);
    expect(devStatus(service)?.detail).toContain("not a valid manifest");

    service.dispose();
  });

  it("refuses a rebuild that renames the plugin instead of losing track of it", async () => {
    // `loadPlugin` keys a global plugin by `manifest.name`, so adopting a
    // renamed manifest would register a different id while the session, the
    // unload and the status all still name the old one.
    const dir = await writeDevPlugin();
    const service = new PluginService(pluginsRoot, "0.0.0");
    await service.loadDevPlugin(DEV_ID);

    await fs.writeFile(
      path.join(dir, "plugin.json"),
      JSON.stringify({ name: "acme.renamed", version: "2.0.0", main: "dist/index.js" })
    );
    expect(await reload(service)).toBe(false);

    expect(service.listPlugins().some((p) => p.manifest.name === DEV_ID)).toBe(true);
    expect(service.listPlugins().some((p) => p.manifest.name === "acme.renamed")).toBe(false);
    expect(devStatus(service)?.detail).toContain("restart daintree-plugin dev");

    service.dispose();
  });

  it("leaves no watcher behind when a stop races a reconcile", async () => {
    // The reconcile re-enters `loadPlugin`, which re-arms the session — so a
    // stop that landed mid-reconcile must sweep that replacement too, or a
    // native subscription survives with no session owning it.
    await writeDevPlugin();
    const service = new PluginService(pluginsRoot, "0.0.0");
    await service.loadDevPlugin(DEV_ID);

    await writeDevPlugin("1.0.3");
    const reloading = reload(service);
    const stopping = service.stopDevSession(DEV_ID);
    await Promise.all([reloading, stopping]);

    const watcher = (
      service as unknown as {
        devArtifactWatcherRegistry: { stateOf(id: string): unknown } | null;
      }
    ).devArtifactWatcherRegistry;
    expect(watcher?.stateOf(DEV_ID) ?? null).toBeNull();
    expect(devStatus(service)).toBeUndefined();
    expect(service.listPlugins().some((p) => p.manifest.name === DEV_ID)).toBe(false);

    service.dispose();
  });

  it("stopDevSession unloads the plugin and ends the session", async () => {
    await writeDevPlugin();
    const service = new PluginService(pluginsRoot, "0.0.0");
    await service.loadDevPlugin(DEV_ID);

    await service.stopDevSession(DEV_ID);

    expect(devStatus(service)).toBeUndefined();
    expect(service.listPlugins().some((p) => p.manifest.name === DEV_ID)).toBe(false);

    // A rebuild that lands after the stop must not resurrect it.
    await reload(service);
    expect(service.listPlugins().some((p) => p.manifest.name === DEV_ID)).toBe(false);

    service.dispose();
  });

  describe("overlapping CLI sessions (#15616)", () => {
    function isLoaded(service: PluginService): boolean {
      return service.listPlugins().some((p) => p.manifest.name === DEV_ID);
    }

    /** The artifact watcher's live state for the dev plugin, if it has one. */
    function watcherOf(service: PluginService): { realDir: string } | undefined {
      return (
        service as unknown as {
          devArtifactWatcherRegistry: { states: Map<string, { realDir: string }> } | null;
        }
      ).devArtifactWatcherRegistry?.states.get(DEV_ID);
    }

    it("ignores a stop from a session another one has since started", async () => {
      await writeDevPlugin();
      const service = new PluginService(pluginsRoot, "0.0.0");
      await service.loadDevPlugin(DEV_ID, "older");
      await service.loadDevPlugin(DEV_ID, "newer");
      const newerWatcher = watcherOf(service);
      expect(newerWatcher).toBeDefined();

      await service.stopDevSession(DEV_ID, "older");
      expect(devStatus(service)).toBeDefined();
      expect(isLoaded(service)).toBe(true);
      // Still hot-reloading: the stale stop left the newer session's watcher be.
      expect(watcherOf(service)).toBe(newerWatcher);

      await service.stopDevSession(DEV_ID, "newer");
      expect(devStatus(service)).toBeUndefined();
      expect(isLoaded(service)).toBe(false);

      service.dispose();
    });

    it("holds the older session's stop until the newer start lands, then ignores it", async () => {
      await writeDevPlugin();
      const service = new PluginService(pluginsRoot, "0.0.0");
      await service.loadDevPlugin(DEV_ID, "older");

      // Pause the newer start mid-load, before it has claimed the session.
      let releaseLoad!: () => void;
      const loadGate = new Promise<void>((resolve) => (releaseLoad = resolve));
      const internals = service as unknown as {
        loadPlugin: (...args: unknown[]) => Promise<unknown>;
      };
      const realLoad = internals.loadPlugin.bind(service);
      const loadSpy = vi.spyOn(internals, "loadPlugin").mockImplementationOnce(async (...args) => {
        await loadGate;
        return realLoad(...args);
      });
      const starting = service.loadDevPlugin(DEV_ID, "newer");
      await vi.waitFor(() => expect(loadSpy).toHaveBeenCalled());

      let stopSettled = false;
      const stopping = service.stopDevSession(DEV_ID, "older").then(() => {
        stopSettled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      // Acting now, it would still find "older" as the owner and tear down.
      expect(stopSettled).toBe(false);

      releaseLoad();
      await Promise.all([starting, stopping]);

      expect(devStatus(service)).toBeDefined();
      expect(isLoaded(service)).toBe(true);
      expect(watcherOf(service)).toBeDefined();

      service.dispose();
    });

    it("treats an untagged restart as unowned, so any tagged stop ends it", async () => {
      await writeDevPlugin();
      const service = new PluginService(pluginsRoot, "0.0.0");
      await service.loadDevPlugin(DEV_ID, "newer");
      await service.loadDevPlugin(DEV_ID);

      await service.stopDevSession(DEV_ID, "someone-else");

      expect(devStatus(service)).toBeUndefined();
      expect(isLoaded(service)).toBe(false);

      service.dispose();
    });

    it("leaves no session behind when a takeover start fails to load", async () => {
      await writeDevPlugin();
      const service = new PluginService(pluginsRoot, "0.0.0");
      await service.loadDevPlugin(DEV_ID, "older");
      (
        service as unknown as { records: { setEnabled(id: string, enabled: boolean): void } }
      ).records.setEnabled(DEV_ID, false);

      await expect(service.loadDevPlugin(DEV_ID, "newer")).rejects.toThrow(/Couldn't load/);

      expect(devStatus(service)).toBeUndefined();
      expect(watcherOf(service)).toBeUndefined();

      service.dispose();
    });

    it("lets an untagged stop from an older CLI end any session, as before", async () => {
      await writeDevPlugin();
      const service = new PluginService(pluginsRoot, "0.0.0");
      await service.loadDevPlugin(DEV_ID, "newer");

      await service.stopDevSession(DEV_ID);

      expect(devStatus(service)).toBeUndefined();
      expect(isLoaded(service)).toBe(false);

      service.dispose();
    });

    it("lets a tagged stop end a session no CLI session has claimed", async () => {
      await writeDevPlugin();
      const service = new PluginService(pluginsRoot, "0.0.0");
      // An older CLI's start, or a session adopted from a marker at startup.
      await service.loadDevPlugin(DEV_ID);

      await service.stopDevSession(DEV_ID, "only-session");

      expect(devStatus(service)).toBeUndefined();
      expect(isLoaded(service)).toBe(false);

      service.dispose();
    });

    it("retires the session and its watcher when a start fails after arming it", async () => {
      await writeDevPlugin();
      const service = new PluginService(pluginsRoot, "0.0.0");
      await service.loadDevPlugin(DEV_ID, "older");
      const internals = service as unknown as {
        loadPlugin: (...args: unknown[]) => Promise<unknown>;
        emitRuntimeStatus: (pluginId: string) => void;
      };
      // A step past the marker check failing: the session is re-armed, then
      // the load throws.
      const realLoad = internals.loadPlugin.bind(service);
      vi.spyOn(internals, "loadPlugin").mockImplementationOnce(async (...args) => {
        await realLoad(...args);
        throw new Error("skills registration failed");
      });
      const sessionAtEmit: boolean[] = [];
      const realEmit = internals.emitRuntimeStatus.bind(service);
      vi.spyOn(internals, "emitRuntimeStatus").mockImplementation((pluginId) => {
        if (pluginId === DEV_ID) sessionAtEmit.push(devStatus(service) !== undefined);
        realEmit(pluginId);
      });

      await expect(service.loadDevPlugin(DEV_ID, "newer")).rejects.toThrow(/skills/);

      expect(watcherOf(service)).toBeUndefined();
      expect(devStatus(service)).toBeUndefined();
      // The last status published says the session is gone.
      expect(sessionAtEmit.at(-1)).toBe(false);

      service.dispose();
    });

    it("re-arms the artifact watcher on the directory a takeover links", async () => {
      async function writeWorktree(name: string): Promise<string> {
        const dir = path.join(tmpDir, name);
        await fs.mkdir(path.join(dir, "dist"), { recursive: true });
        await fs.writeFile(
          path.join(dir, "plugin.json"),
          JSON.stringify({ name: DEV_ID, version: "1.0.0", main: "dist/index.js" })
        );
        await fs.writeFile(path.join(dir, "dist", "index.js"), "module.exports = {};");
        await fs.writeFile(path.join(dir, ".dev-marker"), "");
        return fs.realpath(dir);
      }
      const older = await writeWorktree("worktree-a");
      const newer = await writeWorktree("worktree-b");
      const linkPath = path.join(pluginsRoot, DEV_ID);
      await fs.mkdir(pluginsRoot, { recursive: true });
      await fs.symlink(older, linkPath);

      const service = new PluginService(pluginsRoot, "0.0.0");
      const watchedDir = (): string | undefined => watcherOf(service)?.realDir;

      await service.loadDevPlugin(DEV_ID, "older");
      await vi.waitFor(() => expect(watchedDir()).toBe(older));

      await fs.unlink(linkPath);
      await fs.symlink(newer, linkPath);
      await service.loadDevPlugin(DEV_ID, "newer");

      // Still on the older directory, the newer session's rebuilds would never
      // reach Daintree once the older one's watcher stopped producing events.
      await vi.waitFor(() => expect(watchedDir()).toBe(newer));

      service.dispose();
    });
  });

  describe("running agents' credentials", () => {
    const TERMINAL = "term-dev-rebuild";

    function issueGrant(): string {
      return pluginMcpGrantRegistry.issue({
        pluginInstanceId: DEV_ID,
        scope: { databases: false, pluginEndpointId: "data" },
        serverName: "daintree-ledger",
        projectId: "a".repeat(64),
        terminalId: TERMINAL,
      }).grant.credentialId;
    }

    afterEach(() => {
      pluginMcpGrantRegistry.revokeTerminal(TERMINAL);
    });

    it("survive a rebuild that declares the same agent surface", async () => {
      await writeDevPlugin("1.0.0", "ledger");
      const service = new PluginService(pluginsRoot, "0.0.0");
      try {
        await service.loadDevPlugin(DEV_ID);
        const credentialId = issueGrant();

        await writeDevPlugin("1.0.1", "ledger");
        expect(await reload(service)).toBe(true);

        expect(pluginMcpGrantRegistry.isLive(credentialId)).toBe(true);
        expect(pluginMcpGrantRegistry.isHeld(credentialId)).toBe(false);
      } finally {
        service.dispose();
      }
    });

    it("are revoked by a rebuild that declares a different agent surface", async () => {
      await writeDevPlugin("1.0.0", "ledger");
      const service = new PluginService(pluginsRoot, "0.0.0");
      try {
        await service.loadDevPlugin(DEV_ID);
        const credentialId = issueGrant();
        let heldDuringLoad = false;
        const spy = duringLoad(service, () => {
          heldDuringLoad =
            pluginMcpGrantRegistry.isLive(credentialId) &&
            pluginMcpGrantRegistry.isHeld(credentialId);
        });

        await writeDevPlugin("1.0.1", "books");
        expect(await reload(service)).toBe(true);
        spy.mockRestore();

        expect(heldDuringLoad).toBe(true);
        expect(pluginMcpGrantRegistry.isLive(credentialId)).toBe(false);
      } finally {
        service.dispose();
      }
    });

    it("survive a session restarted over the running plugin", async () => {
      await writeDevPlugin("1.0.0", "ledger");
      const service = new PluginService(pluginsRoot, "0.0.0");
      try {
        await service.loadDevPlugin(DEV_ID);
        const credentialId = issueGrant();

        await service.loadDevPlugin(DEV_ID);

        expect(pluginMcpGrantRegistry.isLive(credentialId)).toBe(true);
        expect(pluginMcpGrantRegistry.isHeld(credentialId)).toBe(false);
      } finally {
        service.dispose();
      }
    });

    it("are revoked when the plugin is disabled while a rebuild loads it", async () => {
      await writeDevPlugin("1.0.0", "ledger");
      const service = new PluginService(pluginsRoot, "0.0.0");
      try {
        await service.loadDevPlugin(DEV_ID);
        const credentialId = issueGrant();
        const spy = duringLoad(service, () => disablePlugin(service, DEV_ID));

        await writeDevPlugin("1.0.1", "ledger");
        expect(await reload(service)).toBe(false);
        spy.mockRestore();

        expect(service.hasPlugin(DEV_ID)).toBe(false);
        expect(pluginMcpGrantRegistry.isLive(credentialId)).toBe(false);
        expect(pluginMcpGrantRegistry.isHeld(credentialId)).toBe(false);
      } finally {
        service.dispose();
      }
    });

    it("are revoked when the session stops behind a rebuild", async () => {
      await writeDevPlugin("1.0.0", "ledger");
      const service = new PluginService(pluginsRoot, "0.0.0");
      try {
        await service.loadDevPlugin(DEV_ID);
        const credentialId = issueGrant();

        await writeDevPlugin("1.0.1", "ledger");
        await Promise.all([reload(service), service.stopDevSession(DEV_ID)]);

        expect(service.hasPlugin(DEV_ID)).toBe(false);
        expect(pluginMcpGrantRegistry.isLive(credentialId)).toBe(false);
        expect(pluginMcpGrantRegistry.isHeld(credentialId)).toBe(false);
      } finally {
        service.dispose();
      }
    });

    it("are revoked when the session stops", async () => {
      await writeDevPlugin("1.0.0", "ledger");
      const service = new PluginService(pluginsRoot, "0.0.0");
      try {
        await service.loadDevPlugin(DEV_ID);
        const credentialId = issueGrant();

        await service.stopDevSession(DEV_ID);

        expect(pluginMcpGrantRegistry.isLive(credentialId)).toBe(false);
      } finally {
        service.dispose();
      }
    });
  });
});

describe("installPlugin — blocklist interaction (#10891)", () => {
  it("installs a fixed version over a plugin that was blocklisted at startup", async () => {
    // A blocked v1 is on disk at launch: reserves its name + records a blocked row.
    await fs.mkdir(path.join(pluginsRoot, "acme.bad"), { recursive: true });
    await fs.writeFile(
      path.join(pluginsRoot, "acme.bad", "plugin.json"),
      JSON.stringify({ name: "acme.bad", version: "1.0.0" })
    );
    const service = new PluginService(pluginsRoot, "0.0.0", {
      blocklistService: fakeBlocklist([{ name: "acme.bad", ranges: ["<2.0.0"], reason: "cve" }]),
    });
    await service.initialize();
    expect(service.listPlugins().find((p) => p.manifest.name === "acme.bad")?.blocklisted).toBe(
      true
    );

    // Installing a no-longer-blocklisted v2 must clear the stale reservation and load.
    const archive = await makeArchive({ name: "acme.bad", version: "2.0.0" });
    const result = await service.installPlugin(archive);

    expect(result).toEqual({ status: "installed", pluginId: "acme.bad" });
    const info = service.listPlugins().find((p) => p.manifest.name === "acme.bad");
    expect(info?.blocklisted).toBe(false);
    expect(info?.loadedAt).toBeGreaterThan(0);

    service.dispose();
  });

  it("restores the previous good version when an upgrade to a blocklisted version fails", async () => {
    // Good v1 installed and running.
    const v1 = await makeArchive({ name: "acme.up", version: "1.0.0" });
    const service = new PluginService(pluginsRoot, "0.0.0", {
      blocklistService: fakeBlocklist([
        { name: "acme.up", ranges: [">=2.0.0"], reason: "revoked" },
      ]),
    });
    await service.initialize();
    await service.installPlugin(v1);
    expect(
      service.listPlugins().find((p) => p.manifest.name === "acme.up")?.loadedAt
    ).toBeGreaterThan(0);

    // Upgrading to a blocklisted v2 fails to load; rollback must restore v1 live,
    // not strand it behind the stale reservation the blocked v2 left behind.
    const v2 = await makeArchive({ name: "acme.up", version: "2.0.0" });
    const result = await service.installPlugin(v2);

    expect(result.status).toBe("failed");
    const info = service.listPlugins().find((p) => p.manifest.name === "acme.up");
    expect(info?.blocklisted).toBe(false);
    expect(info?.manifest.version).toBe("1.0.0");
    expect(info?.loadedAt).toBeGreaterThan(0);

    service.dispose();
  });

  it("lists a blocklisted disabled install once when it's switched back on", async () => {
    storeState.set("plugins", { disabled: ["acme.off-bad"] });
    const service = new PluginService(pluginsRoot, "0.0.0", {
      blocklistService: fakeBlocklist([
        { name: "acme.off-bad", ranges: [">=2.0.0"], reason: "revoked" },
      ]),
    });
    try {
      await service.initialize();
      const archive = await makeArchive({ name: "acme.off-bad", version: "2.0.0" });
      expect((await service.installPlugin(archive)).status).toBe("installed");

      await service.setEnabled("acme.off-bad", true);

      const rows = service.listPlugins().filter((p) => p.instanceId === "acme.off-bad");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ blocklisted: true, manifest: { version: "2.0.0" } });
      expect(service.hasPlugin("acme.off-bad")).toBe(false);
    } finally {
      service.dispose();
    }
  });
});

// #12612: a confirmed update re-downloads its URL, so the installer is handed the
// reviewed archive's identity + digest and must refuse anything else — before
// extraction for the digest, before any destination is touched for the name.
describe("installPlugin — reviewed-update binding (#12612)", () => {
  async function sha256(file: string): Promise<string> {
    return createHash("sha256")
      .update(await fs.readFile(file))
      .digest("hex");
  }

  function recordedHash(pluginId: string): string | null {
    const plugins = storeState.get("plugins") as {
      installed: Record<string, { archiveHash: string | null }>;
    };
    return plugins.installed[pluginId]?.archiveHash ?? null;
  }

  async function stagingLeftovers(): Promise<string[]> {
    const entries = await fs.readdir(pluginsRoot);
    return entries.filter((e) => e.startsWith(".install-tmp-") || e.includes(".old-"));
  }

  it("updates to an archive whose digest and name match the expectation", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");
    const v1 = await makeArchive({ name: "acme.bound", version: "1.0.0" });
    expect((await service.installPlugin(v1)).status).toBe("installed");
    const v2 = await makeArchive({ name: "acme.bound", version: "2.0.0" });
    const archiveHash = await sha256(v2);

    const result = await service.installPlugin(v2, {
      source: "url",
      originalUrl: "https://example.com/bound.dntr",
      expected: { pluginId: "acme.bound", archiveHash },
    });

    expect(result).toEqual({ status: "installed", pluginId: "acme.bound" });
    expect(recordedHash("acme.bound")).toBe(archiveHash);

    service.dispose();
  });

  it("refuses a reviewed update for a plugin uninstalled since its preview", async () => {
    // An update replaces what is installed; it must not quietly resurrect a
    // plugin the user removed (e.g. from another window) while it was parked.
    const service = new PluginService(pluginsRoot, "0.0.0");
    const archive = await makeArchive({ name: "acme.gone", version: "2.0.0" });

    const result = await service.installPlugin(archive, {
      source: "url",
      expected: { pluginId: "acme.gone", archiveHash: await sha256(archive) },
    });

    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.errors[0]?.code).toBe("archive_mismatch");
      expect(result.errors[0]?.message).toContain("no longer installed");
    }
    expect(await exists(path.join(pluginsRoot, "acme.gone"))).toBe(false);
    expect(await stagingLeftovers()).toHaveLength(0);

    service.dispose();
  });

  it("reports a cancel during hashing as cancelled, not as a mismatch", async () => {
    const archive = await makeArchive({ name: "acme.hash-cancel", version: "1.0.0" });
    const service = new PluginService(pluginsRoot, "0.0.0");
    const jobId = "cancel-while-hashing";
    const hashSpy = vi
      .spyOn(PluginArchive, "computeArchiveHash")
      .mockImplementationOnce(async () => {
        pluginInstallJobs.cancel(jobId);
        return "0".repeat(64);
      });
    const extractSpy = vi.spyOn(PluginArchive, "extractPluginArchive");

    try {
      pluginInstallJobs.begin(jobId, () => {});
      const result = await service.installPlugin(archive, {
        jobId,
        expected: { pluginId: "acme.hash-cancel", archiveHash: "f".repeat(64) },
      });

      expect(result).toEqual({ status: "cancelled" });
      expect(extractSpy).not.toHaveBeenCalled();
      expect(await stagingLeftovers()).toHaveLength(0);
      // The lock was released: the next install goes through.
      expect(await service.installPlugin(archive)).toEqual({
        status: "installed",
        pluginId: "acme.hash-cancel",
      });
    } finally {
      pluginInstallJobs.end(jobId);
      hashSpy.mockRestore();
      extractSpy.mockRestore();
      service.dispose();
    }
  });

  it("refuses a digest mismatch before extracting a single entry", async () => {
    const archive = await makeArchive(
      { name: "acme.swapped", version: "2.0.0" },
      { "dist/index.js": "module.exports = {};" }
    );
    const service = new PluginService(pluginsRoot, "0.0.0");
    const extractSpy = vi.spyOn(PluginArchive, "extractPluginArchive");

    try {
      const result = await service.installPlugin(archive, {
        source: "url",
        expected: { pluginId: "acme.swapped", archiveHash: "0".repeat(64) },
      });

      expect(result.status).toBe("failed");
      if (result.status === "failed") expect(result.errors[0]?.code).toBe("archive_mismatch");
      expect(extractSpy).not.toHaveBeenCalled();
      expect(await exists(path.join(pluginsRoot, "acme.swapped"))).toBe(false);
      expect(await stagingLeftovers()).toHaveLength(0);
    } finally {
      extractSpy.mockRestore();
      service.dispose();
    }
  });

  it("refuses an archive naming another installed plugin even when its digest matches", async () => {
    // The digest check alone would pass here — the renderer's binding named the
    // wrong plugin — so the name check is what keeps `acme.victim` in place.
    const service = new PluginService(pluginsRoot, "0.0.0");
    const victim = await makeArchive({ name: "acme.victim", version: "1.0.0" }, { "v1.txt": "1" });
    expect((await service.installPlugin(victim)).status).toBe("installed");
    const victimHash = recordedHash("acme.victim");

    const hostile = await makeArchive({ name: "acme.victim", version: "6.6.6" }, { "v6.txt": "6" });
    const result = await service.installPlugin(hostile, {
      source: "url",
      expected: { pluginId: "acme.target", archiveHash: await sha256(hostile) },
    });

    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.errors[0]?.code).toBe("archive_mismatch");
      expect(result.errors[0]?.message).toContain("acme.victim");
    }
    expect(await exists(path.join(pluginsRoot, "acme.victim", "v1.txt"))).toBe(true);
    expect(await exists(path.join(pluginsRoot, "acme.victim", "v6.txt"))).toBe(false);
    expect(recordedHash("acme.victim")).toBe(victimHash);
    expect(await stagingLeftovers()).toHaveLength(0);

    service.dispose();
  });

  it("refuses a directory source, which has no digest to verify", async () => {
    const src = await makeSourceDir({ name: "acme.dir-bound", version: "1.0.0" });
    const service = new PluginService(pluginsRoot, "0.0.0");

    const result = await service.installPlugin(src, {
      expected: { pluginId: "acme.dir-bound", archiveHash: "0".repeat(64) },
    });

    expect(result.status).toBe("failed");
    if (result.status === "failed") expect(result.errors[0]?.code).toBe("archive_mismatch");
    expect(await exists(path.join(pluginsRoot, "acme.dir-bound"))).toBe(false);
    expect(await stagingLeftovers()).toHaveLength(0);

    service.dispose();
  });
});

describe("installPlugin — digest-bound fresh install (#16342)", () => {
  async function sha256(file: string): Promise<string> {
    return createHash("sha256")
      .update(await fs.readFile(file))
      .digest("hex");
  }

  function recordedHash(pluginId: string): string | null {
    const plugins = storeState.get("plugins") as {
      installed: Record<string, { archiveHash: string | null }>;
    };
    return plugins.installed[pluginId]?.archiveHash ?? null;
  }

  async function stagingLeftovers(): Promise<string[]> {
    const entries = await fs.readdir(pluginsRoot);
    return entries.filter((e) => e.startsWith(".install-tmp-") || e.includes(".old-"));
  }

  it.each([
    ["a digest alone", false],
    ["a digest and the plugin id", true],
  ])("installs a plugin that isn't installed yet when bound to %s", async (_label, withId) => {
    const service = new PluginService(pluginsRoot, "0.0.0");
    const archive = await makeArchive({ name: "acme.fresh", version: "1.0.0" });
    const archiveHash = await sha256(archive);

    const result = await service.installPlugin(archive, {
      source: "url",
      originalUrl: "https://example.com/fresh.dntr",
      expected: withId
        ? { kind: "install", pluginId: "acme.fresh", archiveHash }
        : { kind: "install", archiveHash },
    });

    expect(result).toEqual({ status: "installed", pluginId: "acme.fresh" });
    expect(recordedHash("acme.fresh")).toBe(archiveHash);

    service.dispose();
  });

  it("refuses a digest mismatch before extracting a single entry", async () => {
    const archive = await makeArchive({ name: "acme.fresh-swapped", version: "1.0.0" });
    const service = new PluginService(pluginsRoot, "0.0.0");
    const extractSpy = vi.spyOn(PluginArchive, "extractPluginArchive");

    try {
      const result = await service.installPlugin(archive, {
        expected: { kind: "install", archiveHash: "0".repeat(64) },
      });

      expect(result.status).toBe("failed");
      if (result.status === "failed") {
        expect(result.errors[0]?.code).toBe("archive_mismatch");
        expect(result.errors[0]?.message).toContain("SHA-256");
      }
      expect(extractSpy).not.toHaveBeenCalled();
      expect(await exists(path.join(pluginsRoot, "acme.fresh-swapped"))).toBe(false);
      expect(await stagingLeftovers()).toHaveLength(0);
    } finally {
      extractSpy.mockRestore();
      service.dispose();
    }
  });

  it("refuses an archive for another plugin than the one it names", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");
    const archive = await makeArchive({ name: "acme.impostor", version: "1.0.0" });

    const result = await service.installPlugin(archive, {
      expected: { kind: "install", pluginId: "acme.listed", archiveHash: await sha256(archive) },
    });

    expect(result.status).toBe("failed");
    if (result.status === "failed") expect(result.errors[0]?.code).toBe("archive_mismatch");
    expect(await exists(path.join(pluginsRoot, "acme.impostor"))).toBe(false);
    expect(await stagingLeftovers()).toHaveLength(0);

    service.dispose();
  });

  it("never replaces an installed plugin, even with matching bytes", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");
    const v1 = await makeArchive({ name: "acme.present", version: "1.0.0" }, { "v1.txt": "1" });
    expect((await service.installPlugin(v1)).status).toBe("installed");
    const v1Hash = recordedHash("acme.present");
    const v2 = await makeArchive({ name: "acme.present", version: "2.0.0" }, { "v2.txt": "2" });

    const result = await service.installPlugin(v2, {
      expected: { kind: "install", pluginId: "acme.present", archiveHash: await sha256(v2) },
    });

    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.errors[0]?.code).toBe("archive_mismatch");
      expect(result.errors[0]?.message).toContain("already installed");
    }
    expect(await exists(path.join(pluginsRoot, "acme.present", "v1.txt"))).toBe(true);
    expect(await exists(path.join(pluginsRoot, "acme.present", "v2.txt"))).toBe(false);
    expect(recordedHash("acme.present")).toBe(v1Hash);
    expect(await stagingLeftovers()).toHaveLength(0);

    service.dispose();
  });

  it("lets only one of two queued bound installs for the same plugin land", async () => {
    const service = new PluginService(pluginsRoot, "0.0.0");
    const archive = await makeArchive({ name: "acme.twice", version: "1.0.0" });
    const binding = { kind: "install" as const, archiveHash: await sha256(archive) };

    const results = await Promise.all([
      service.installPlugin(archive, { expected: binding }),
      service.installPlugin(archive, { expected: binding }),
    ]);

    expect(results.map((r) => r.status).sort()).toEqual(["failed", "installed"]);
    const refused = results.find((r) => r.status === "failed");
    if (refused?.status === "failed") {
      expect(refused.errors[0]?.code).toBe("archive_mismatch");
      expect(refused.errors[0]?.message).toContain("already installed");
    }

    service.dispose();
  });

  it("refuses a directory source, which has no digest to check", async () => {
    const src = await makeSourceDir({ name: "acme.fresh-dir", version: "1.0.0" });
    const service = new PluginService(pluginsRoot, "0.0.0");

    const result = await service.installPlugin(src, {
      expected: { kind: "install", archiveHash: "0".repeat(64) },
    });

    expect(result.status).toBe("failed");
    if (result.status === "failed") expect(result.errors[0]?.code).toBe("archive_mismatch");
    expect(await exists(path.join(pluginsRoot, "acme.fresh-dir"))).toBe(false);

    service.dispose();
  });

  it.each([
    ["an unknown kind", (hash: string) => ({ kind: "replace", archiveHash: hash })],
    ["an update with no plugin id", (hash: string) => ({ kind: "update", archiveHash: hash })],
    [
      "an unscoped plugin id",
      (hash: string) => ({ kind: "install", pluginId: "../x", archiveHash: hash }),
    ],
    [
      "an uppercase digest",
      (hash: string) => ({ kind: "install", archiveHash: hash.toUpperCase() }),
    ],
  ])("refuses %s before reading the archive", async (_label, bindingFor) => {
    const archive = await makeArchive({ name: "acme.malformed", version: "1.0.0" });
    // The real digest, so only the binding's shape can be what refuses it.
    const binding = bindingFor(await sha256(archive));
    const service = new PluginService(pluginsRoot, "0.0.0");
    const hashSpy = vi.spyOn(PluginArchive, "computeArchiveHash");
    const extractSpy = vi.spyOn(PluginArchive, "extractPluginArchive");

    try {
      // The renderer's plain `install` channel hands `opts` straight through, so
      // the installer can't rely on a caller having validated the binding.
      const result = await service.installPlugin(archive, {
        expected: binding as unknown as PluginInstallExpectation,
      });

      expect(result.status).toBe("failed");
      if (result.status === "failed") {
        expect(result.errors[0]?.code).toBe("archive_mismatch");
        expect(result.errors[0]?.message).toContain("malformed");
      }
      expect(hashSpy).not.toHaveBeenCalled();
      expect(extractSpy).not.toHaveBeenCalled();
      expect(await exists(path.join(pluginsRoot, "acme.malformed"))).toBe(false);
    } finally {
      hashSpy.mockRestore();
      extractSpy.mockRestore();
      service.dispose();
    }
  });
});

// A package sent from another machine may only replace what is installed when
// the person asked for exactly that — decided under the install lock, against
// what is installed at that moment, not before queueing (#11158).
describe("installPluginFromAnotherMachine — replacement decided under the lock", () => {
  type InstallerView = { installer: { installPlugin: (...args: unknown[]) => unknown } };

  function installedVersion(service: PluginService, pluginId: string): string | undefined {
    return service.listPlugins().find((p) => p.manifest.name === pluginId)?.manifest.version;
  }

  async function onDiskVersion(pluginId: string): Promise<string> {
    const raw = await fs.readFile(path.join(pluginsRoot, pluginId, "plugin.json"), "utf-8");
    return (JSON.parse(raw) as { version: string }).version;
  }

  /** Initialized with the startup activation gate open, as after boot. */
  async function started(service: PluginService): Promise<PluginService> {
    await service.initialize();
    (service as unknown as { resolveInit: (() => void) | null }).resolveInit?.();
    return service;
  }

  function spyInstaller(service: PluginService) {
    return vi.spyOn((service as unknown as InstallerView).installer, "installPlugin");
  }

  /** Holds the first install's swap until released, so a second request queues behind it. */
  async function holdFirstSwap(): Promise<() => void> {
    const real = (await vi.importActual<typeof import("../../utils/fs.js")>("../../utils/fs.js"))
      .resilientRename;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(resilientRename).mockImplementationOnce(async (s, d) => {
      await gate;
      return real(s, d);
    });
    return release;
  }

  it("never lets a queued older update replace a newer one that landed first", async () => {
    const service = await started(
      new PluginService(pluginsRoot, "0.0.0", { blocklistService: fakeBlocklist([]) })
    );
    await service.installPlugin(await makeArchive({ name: "acme.race", version: "1.0.0" }));
    const v3 = await makeArchive({ name: "acme.race", version: "3.0.0" });
    const v2 = await makeArchive({ name: "acme.race", version: "2.0.0" });

    const spy = spyInstaller(service);
    const release = await holdFirstSwap();
    const first = service.installPluginFromAnotherMachine(v3, {
      pluginId: "acme.race",
      update: true,
    });
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    // v1 is still what's installed when this one is asked for.
    const second = service.installPluginFromAnotherMachine(v2, {
      pluginId: "acme.race",
      update: true,
    });
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
    release();

    await expect(first).resolves.toEqual({ status: "installed", pluginId: "acme.race" });
    await expect(second).resolves.toMatchObject({
      status: "failed",
      errors: [{ code: "archive_mismatch" }],
    });
    expect(await onDiskVersion("acme.race")).toBe("3.0.0");
    expect(installedVersion(service, "acme.race")).toBe("3.0.0");

    service.dispose();
  });

  it("lets only the first of two concurrent installs of one plugin land", async () => {
    const service = await started(
      new PluginService(pluginsRoot, "0.0.0", { blocklistService: fakeBlocklist([]) })
    );
    const a = await makeArchive({ name: "acme.twice", version: "1.0.0" });
    const b = await makeArchive({ name: "acme.twice", version: "1.1.0" });

    const spy = spyInstaller(service);
    const release = await holdFirstSwap();
    const first = service.installPluginFromAnotherMachine(a, { pluginId: "acme.twice" });
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    const second = service.installPluginFromAnotherMachine(b, { pluginId: "acme.twice" });
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
    release();

    await expect(first).resolves.toEqual({ status: "installed", pluginId: "acme.twice" });
    await expect(second).resolves.toMatchObject({
      status: "failed",
      errors: [{ code: "archive_mismatch", message: expect.stringContaining("already installed") }],
    });
    expect(await onDiskVersion("acme.twice")).toBe("1.0.0");

    service.dispose();
  });

  it("updates a plugin the blocklist refused at launch to a version it doesn't name", async () => {
    await fs.mkdir(path.join(pluginsRoot, "acme.blocked"), { recursive: true });
    await fs.writeFile(
      path.join(pluginsRoot, "acme.blocked", "plugin.json"),
      JSON.stringify({ name: "acme.blocked", version: "1.0.0" })
    );
    const service = new PluginService(pluginsRoot, "0.0.0", {
      blocklistService: fakeBlocklist([
        { name: "acme.blocked", ranges: ["<2.0.0"], reason: "cve" },
      ]),
    });
    await started(service);
    expect(service.listPlugins().find((p) => p.manifest.name === "acme.blocked")?.blocklisted).toBe(
      true
    );

    // The incoming package is still checked against the blocklist first.
    const stillBlocked = await makeArchive({ name: "acme.blocked", version: "1.5.0" });
    await expect(
      service.installPluginFromAnotherMachine(stillBlocked, {
        pluginId: "acme.blocked",
        update: true,
      })
    ).rejects.toMatchObject({ code: "PLUGIN_INCOMPATIBLE" });

    const fixed = await makeArchive({ name: "acme.blocked", version: "2.0.0" });
    await expect(
      service.installPluginFromAnotherMachine(fixed, { pluginId: "acme.blocked", update: true })
    ).resolves.toEqual({ status: "installed", pluginId: "acme.blocked" });
    const info = service.listPlugins().find((p) => p.manifest.name === "acme.blocked");
    expect(info?.blocklisted).toBe(false);
    expect(info?.manifest.version).toBe("2.0.0");

    service.dispose();
  });
});
