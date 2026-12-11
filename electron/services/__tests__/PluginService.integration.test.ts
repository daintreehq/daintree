import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import path from "path";
import os from "os";
import { randomUUID } from "crypto";

/**
 * Integration test: plugin loading lifecycle end-to-end with the REAL
 * contribution registries.
 *
 * The unit test (`PluginService.test.ts`) mocks `panelKindRegistry`,
 * `toolbarButtonRegistry`, and `pluginMenuRegistry`, so it never verifies
 * that a plugin's contributions actually land in those registries. These
 * tests use the real registries and a real fixture plugin on disk to
 * cover that gap.
 *
 * Notes:
 * - `electron.app.getVersion` must be mocked because `PluginService.ts`
 *   exports a module-level `pluginService` singleton that is constructed at
 *   import time. Tests under test pass `appVersion` explicitly to their own
 *   `PluginService` instance, but the module evaluation path still touches
 *   `app.getVersion()` via the singleton.
 * - `broadcastToRenderer` is also mocked because it is imported at module
 *   scope by `PluginService` and called from the `engines.daintree` warning path.
 * - `vitest.integration.config.ts` uses `pool: forks` with `singleFork: true`,
 *   so the module-level registries persist across tests. `afterEach` clears
 *   them explicitly.
 * - Node's native ESM loader caches dynamic `import()` by URL string and
 *   `vi.resetModules()` does not affect that cache. Fixture `.mjs` files
 *   are written with `randomUUID()` in their filenames so every test
 *   produces a distinct URL and re-executes module-level side effects.
 */

const storeState = new Map<string, unknown>();
vi.mock("electron", () => ({
  // getPath is needed because importing PluginService transitively constructs
  // the eager ProjectStore singleton (which reads app.getPath("userData")).
  // The path is never written to disk in these tests — ProjectStore only does
  // I/O in initialize(), which they don't call.
  app: { getVersion: vi.fn(() => "0.0.0"), getPath: vi.fn(() => "/tmp/daintree-plugin-int") },
}));
vi.mock("../../ipc/utils.js", () => ({
  broadcastToRenderer: vi.fn(),
  broadcastToProjectRenderers: vi.fn(),
  isWithheldFromView: vi.fn(() => false),
}));
vi.mock("../../store.js", () => ({
  store: {
    get: (key: string) => storeState.get(key),
    set: (key: string, value: unknown) => storeState.set(key, value),
  },
}));

// Every plugin activates out-of-process via utilityProcess.fork (#10526), which
// vitest can't run. Mock the worker host/bridge so the bridge imports the
// fixture bundle and runs `activate(host)` IN-PROCESS against the real host —
// preserving this suite's end-to-end coverage of real contribution registries.
const devWorkerMock = vi.hoisted(() => {
  interface DevWorkerOpts {
    pluginId: string;
    pluginDir: string;
    bundlePath: string;
    mode?: "dev" | "prod";
  }
  class MockPluginDevWorkerHost {
    opts: DevWorkerOpts;
    start = vi.fn(async () => undefined);
    dispose = vi.fn();
    isReady = (): boolean => true;
    on = vi.fn();
    off = vi.fn();
    constructor(opts: DevWorkerOpts) {
      this.opts = opts;
    }
  }
  interface MockBridgeDeps {
    workerHost: { opts: DevWorkerOpts };
    host: unknown;
    onActivationResult?: (
      result: { ok: true } | { ok: false; error: string; stack?: string }
    ) => void;
  }
  class MockPluginDevWorkerMainBridge {
    deps: MockBridgeDeps;
    private cleanup: (() => void) | null = null;
    waitForActivation = vi.fn(async () => {
      const bundlePath = this.deps.workerHost?.opts?.bundlePath;
      const onResult = this.deps.onActivationResult;
      if (!bundlePath) {
        onResult?.({ ok: true });
        return;
      }
      const { pathToFileURL } = await import("node:url");
      const { formatErrorMessage } = await import("../../../shared/utils/errorMessage.js");
      try {
        const mod = (await import(pathToFileURL(bundlePath).href)) as { activate?: unknown };
        if (typeof mod.activate === "function") {
          const result = await (mod.activate as (h: unknown) => unknown)(this.deps.host);
          if (typeof result === "function") this.cleanup = result as () => void;
        }
        onResult?.({ ok: true });
      } catch (err) {
        onResult?.({
          ok: false,
          error: formatErrorMessage(err, "activate() threw"),
          stack: err instanceof Error ? err.stack : undefined,
        });
      }
    });
    dispose = vi.fn(() => {
      try {
        this.cleanup?.();
      } catch {
        // best-effort
      }
      this.cleanup = null;
    });
    constructor(deps: MockBridgeDeps) {
      this.deps = deps;
    }
  }
  return { MockPluginDevWorkerHost, MockPluginDevWorkerMainBridge };
});
vi.mock("../plugin/PluginDevWorkerHost.js", () => ({
  PluginDevWorkerHost: devWorkerMock.MockPluginDevWorkerHost,
  CRASH_WINDOW_MS: 30 * 60 * 1000,
}));
vi.mock("../plugin/PluginDevWorkerMainBridge.js", () => ({
  PluginDevWorkerMainBridge: devWorkerMock.MockPluginDevWorkerMainBridge,
}));

import { PluginService } from "../PluginService.js";
import type { PluginIpcContext } from "../../../shared/types/plugin.js";
import {
  clearPanelKindRegistry,
  getPanelKindConfig,
  onPanelKindRegistered,
} from "../../../shared/config/panelKindRegistry.js";
import {
  clearToolbarButtonRegistry,
  getToolbarButtonConfig,
} from "../../../shared/config/toolbarButtonRegistry.js";
import { clearPluginMenuRegistry, getPluginMenuItems } from "../pluginMenuRegistry.js";
import {
  clearForgeProviderRegistry,
  getRegisteredForgeProviders,
  listMatchingProviders,
} from "../forgeProviderRegistry.js";
import {
  clearFileDecorationImplRegistry,
  clearFileDecorationRegistry,
  getFileDecorationImpls,
  getRegisteredFileDecorationProviders,
} from "../fileDecorationRegistry.js";
import {
  clearPluginAgentRegistryForTests,
  getPluginAgentRegistry,
  getPluginIdForAgent,
} from "../../../shared/config/pluginAgentRegistry.js";
import {
  clearPluginProcessToolRegistryForTests,
  getPluginProcessToolRegistry,
} from "../../../shared/config/pluginProcessToolRegistry.js";
import {
  clearPluginCustomIconsForTests,
  getPluginCustomIcons,
} from "../../../shared/config/pluginCustomIconRegistry.js";
import { getEffectiveAgentConfig } from "../../../shared/config/agentRegistry.js";
import {
  searchPluginSkills,
  loadPluginSkill,
  clearPluginSkillRegistry,
} from "../plugin/PluginSkillRegistry.js";
import { broadcastToRenderer } from "../../ipc/utils.js";
import { flushPluginPushes } from "../plugin/pluginPushBatcher.js";

function makeCtx(pluginId: string, overrides: Partial<PluginIpcContext> = {}): PluginIpcContext {
  return {
    projectId: null,
    worktreeId: null,
    webContentsId: 0,
    pluginId,
    ...overrides,
  };
}

type PluginManifestShape = {
  name: string;
  version: string;
  displayName?: string;
  main?: string;
  capabilities?: string[];
  contributes?: {
    panels?: unknown[];
    toolbarButtons?: unknown[];
    menuItems?: unknown[];
    views?: unknown[];
    mcpServers?: unknown[];
    forgeProviders?: unknown[];
    fileDecorationProviders?: unknown[];
    agents?: unknown[];
    skills?: unknown[];
    processTools?: unknown[];
    recipes?: unknown[];
    tours?: unknown[];
  };
};

let tmpDir: string;
const globalMarkers = new Set<string>();

async function writePlugin(pluginDirName: string, manifest: PluginManifestShape): Promise<string> {
  const dir = path.join(tmpDir, pluginDirName);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "plugin.json"), JSON.stringify(manifest));
  return dir;
}

async function writeMainFixture(pluginDir: string, markerKey: string): Promise<string> {
  const fileName = `main-${randomUUID()}.mjs`;
  const filePath = path.join(pluginDir, fileName);
  await fs.writeFile(
    filePath,
    `globalThis[${JSON.stringify(markerKey)}] = (globalThis[${JSON.stringify(markerKey)}] ?? 0) + 1;\n`
  );
  return fileName;
}

function makeMarkerKey(): string {
  const key = `__test_plugin_main_loaded_${randomUUID().replace(/-/g, "")}`;
  globalMarkers.add(key);
  return key;
}

function readMarker(key: string): unknown {
  return (globalThis as Record<string, unknown>)[key];
}

async function initializeAndActivate(service: PluginService): Promise<void> {
  await service.initialize();
  await service.activateStartupFinishedPlugins();
  // Lazy by default (#10523): plugins without `activationEvents` no longer
  // activate via the startup fan-out. These integration fixtures exercise
  // activated-plugin behavior, so explicitly activate every loaded plugin.
  // `activatePlugin` is a no-op for disabled plugins (rejected at scan, never
  // in the registry) and idempotent for any already activated above.
  for (const plugin of service.listPlugins()) {
    await service.activatePlugin(plugin.manifest.name);
  }
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "daintree-plugin-int-"));
});

afterEach(async () => {
  try {
    await fs.rm(tmpDir, { recursive: true, force: true });
  } finally {
    clearPanelKindRegistry();
    clearToolbarButtonRegistry();
    clearPluginMenuRegistry();
    clearForgeProviderRegistry();
    clearPluginSkillRegistry();
    clearFileDecorationRegistry();
    clearFileDecorationImplRegistry();
    clearPluginAgentRegistryForTests();
    storeState.clear();
    for (const key of globalMarkers) {
      delete (globalThis as Record<string, unknown>)[key];
    }
    globalMarkers.clear();
    vi.clearAllMocks();
  }
});

describe("PluginService integration — panel contributions", () => {
  it("registers a panel contribution in the real panelKindRegistry", async () => {
    await writePlugin("acme.panel-plugin", {
      name: "acme.panel-plugin",
      version: "1.0.0",
      contributes: {
        panels: [
          {
            id: "viewer",
            name: "Viewer",
            iconId: "eye",
            color: "#ff0000",
          },
        ],
      },
    });

    const service = new PluginService(tmpDir, "0.0.0");
    await service.initialize();

    const config = getPanelKindConfig("acme.panel-plugin.viewer");
    expect(config).toBeDefined();
    expect(config).toMatchObject({
      id: "acme.panel-plugin.viewer",
      name: "Viewer",
      iconId: "eye",
      color: "#ff0000",
      hasPty: false,
      canRestart: false,
      canConvert: false,
      showInPalette: true,
      extensionId: "acme.panel-plugin",
    });
  });

  it("makes the plugin dir plugin://-resolvable before publishing an addressable panel (#11728)", async () => {
    // The invariant: at the instant a panel kind carrying a `componentPath` is
    // published, the authority in that URL — and the manifest-id alias beside
    // it — must already resolve. Publishing first handed the renderer a URL the
    // protocol could not resolve; it 404'd, and a rejected dynamic import is
    // permanent for that specifier, so the panel stayed broken until a full
    // window reload.
    //
    // A `skills` contribution is what made this reliably reproducible: its
    // `await` sat between the old publication point and the registry commit the
    // resolver reads. The fixture declares one so the await is real.
    const dir = await writePlugin("acme.gated-view", {
      name: "acme.gated-view",
      version: "1.0.0",
      contributes: {
        panels: [{ id: "viewer", name: "Viewer", iconId: "eye", color: "#0af" }],
        views: [{ id: "viewer", location: "panel", componentPath: "./dist/view.js" }],
        skills: [{ id: "s", name: "S", path: "./skills/s.md", triggers: ["s"] }],
      },
    });
    await fs.mkdir(path.join(dir, "skills"), { recursive: true });
    await fs.writeFile(
      path.join(dir, "skills", "s.md"),
      "---\ndescription: d\n---\n\nbody\n",
      "utf8"
    );

    // A second plugin so the scan's `Promise.allSettled` fan-out is real: the
    // skills-bearing plugin above suspends mid-load while this one runs to
    // completion, which is exactly the interleaving that made the bug show up on
    // real installs rather than as a rare flake.
    const plainDir = await writePlugin("acme.plain-view", {
      name: "acme.plain-view",
      version: "1.0.0",
      contributes: {
        panels: [{ id: "viewer", name: "Viewer", iconId: "eye", color: "#fa0" }],
        views: [{ id: "viewer", location: "panel", componentPath: "./dist/view.js" }],
      },
    });

    const service = new PluginService(tmpDir, "0.0.0");

    // Recorded synchronously inside the registration callback — the same turn the
    // broadcast is scheduled on, which is what the renderer ultimately reads.
    // Asserting after initialize() would prove nothing: by then everything is in
    // the map regardless of the order it got there.
    const observed: Array<{
      id: string;
      resolvedDir: string | undefined;
      aliasDir: string | undefined;
    }> = [];
    const unsubscribe = onPanelKindRegistered((config) => {
      if (!config.componentPath || !config.extensionId) return;
      observed.push({
        id: config.id,
        resolvedDir: service.getPluginRootByAuthority(new URL(config.componentPath).hostname),
        aliasDir: service.getPluginRootByAuthority(config.extensionId),
      });
    });

    try {
      await service.initialize();
    } finally {
      unsubscribe();
    }

    // Every addressable panel, not just the first: one plugin getting the order
    // right while a concurrently-loading sibling does not is the actual failure.
    expect(observed.map((o) => o.id).sort()).toEqual([
      "acme.gated-view.viewer",
      "acme.plain-view.viewer",
    ]);
    // Before the fix these were `undefined` — the panel was published while the
    // plugin was still absent from the map the resolver reads.
    const gated = observed.find((o) => o.id === "acme.gated-view.viewer")!;
    const plain = observed.find((o) => o.id === "acme.plain-view.viewer")!;
    expect(gated.resolvedDir).toBe(dir);
    expect(plain.resolvedDir).toBe(plainDir);
    // The manifest-id alias is seeded by the same commit, so hand-written
    // `plugin://{pluginId}/…` URLs are addressable at the same instant.
    expect(gated.aliasDir).toBe(dir);
    expect(plain.aliasDir).toBe(plainDir);
  });

  it("registers multiple panels from one plugin with full config per panel", async () => {
    await writePlugin("acme.multi-panel", {
      name: "acme.multi-panel",
      version: "1.0.0",
      contributes: {
        panels: [
          { id: "viewer", name: "Viewer", iconId: "eye", color: "#111" },
          { id: "editor", name: "Editor", iconId: "pen", color: "#222" },
        ],
      },
    });

    const service = new PluginService(tmpDir, "0.0.0");
    await service.initialize();

    expect(getPanelKindConfig("acme.multi-panel.viewer")).toMatchObject({
      id: "acme.multi-panel.viewer",
      name: "Viewer",
      iconId: "eye",
      color: "#111",
      extensionId: "acme.multi-panel",
    });
    expect(getPanelKindConfig("acme.multi-panel.editor")).toMatchObject({
      id: "acme.multi-panel.editor",
      name: "Editor",
      iconId: "pen",
      color: "#222",
      extensionId: "acme.multi-panel",
    });
  });

  it("propagates non-default panel flags through to the registry", async () => {
    await writePlugin("acme.flag-plugin", {
      name: "acme.flag-plugin",
      version: "1.0.0",
      contributes: {
        panels: [
          {
            id: "custom",
            name: "Custom",
            iconId: "box",
            color: "#0f0",
            hasPty: true,
            canRestart: true,
            canConvert: true,
            showInPalette: false,
          },
        ],
      },
    });

    const service = new PluginService(tmpDir, "0.0.0");
    await service.initialize();

    expect(getPanelKindConfig("acme.flag-plugin.custom")).toMatchObject({
      hasPty: true,
      canRestart: true,
      canConvert: true,
      showInPalette: false,
    });
  });

  it("preserves built-in panel kind configs intact after loading an extension", async () => {
    await writePlugin("acme.built-in-coexist", {
      name: "acme.built-in-coexist",
      version: "1.0.0",
      contributes: {
        panels: [{ id: "p", name: "P", iconId: "i", color: "#000" }],
      },
    });

    const service = new PluginService(tmpDir, "0.0.0");
    await service.initialize();

    expect(getPanelKindConfig("terminal")).toMatchObject({
      id: "terminal",
      hasPty: true,
      canRestart: true,
      showInPalette: false,
    });
    expect(getPanelKindConfig("browser")).toMatchObject({
      id: "browser",
      iconId: "globe",
      hasPty: false,
      showInPalette: true,
    });
    expect(getPanelKindConfig("dev-preview")).toMatchObject({
      id: "dev-preview",
      iconId: "monitor-play",
    });
  });

  it("uses manifest.name not directory name when registering contributions", async () => {
    await writePlugin("alias-dir", {
      name: "acme.real-plugin",
      version: "1.0.0",
      contributes: {
        panels: [{ id: "viewer", name: "Viewer", iconId: "eye", color: "#abc" }],
        toolbarButtons: [
          { id: "btn", label: "B", iconId: "i", actionId: "acme.real-plugin.act", priority: 2 },
        ],
        menuItems: [{ label: "M", actionId: "acme.real-plugin.act", location: "view" }],
      },
    });

    const service = new PluginService(tmpDir, "0.0.0");
    await service.initialize();

    expect(getPanelKindConfig("acme.real-plugin.viewer")?.extensionId).toBe("acme.real-plugin");
    expect(getPanelKindConfig("alias-dir.viewer")).toBeUndefined();

    expect(getToolbarButtonConfig("acme.real-plugin.btn")?.pluginId).toBe("acme.real-plugin");
    expect(getToolbarButtonConfig("alias-dir.btn")).toBeUndefined();

    const items = getPluginMenuItems();
    expect(items).toHaveLength(1);
    expect(items[0].pluginId).toBe("acme.real-plugin");
  });
});

describe("PluginService integration — toolbar button contributions", () => {
  it("registers a toolbar button in the real toolbarButtonRegistry", async () => {
    await writePlugin("acme.toolbar-plugin", {
      name: "acme.toolbar-plugin",
      version: "1.0.0",
      contributes: {
        toolbarButtons: [
          {
            id: "my-btn",
            label: "My Button",
            iconId: "puzzle",
            actionId: "acme.toolbar-plugin.doThing",
            priority: 4,
          },
        ],
      },
    });

    const service = new PluginService(tmpDir, "0.0.0");
    await service.initialize();

    const config = getToolbarButtonConfig("acme.toolbar-plugin.my-btn");
    expect(config).toBeDefined();
    expect(config).toMatchObject({
      id: "acme.toolbar-plugin.my-btn",
      label: "My Button",
      iconId: "puzzle",
      actionId: "acme.toolbar-plugin.doThing",
      priority: 4,
      pluginId: "acme.toolbar-plugin",
    });
  });

  it("registers a popover button against its view's panel kind, with no action", async () => {
    await writePlugin("acme.inbox", {
      name: "acme.inbox",
      version: "1.0.0",
      contributes: {
        panels: [{ id: "inbox", name: "Inbox", iconId: "list", color: "#abc" }],
        views: [{ id: "inbox", componentPath: "dist/inbox.js", location: "panel" }],
        toolbarButtons: [
          { id: "open", label: "Inbox", iconId: "list", popover: { viewId: "inbox" } },
        ],
      },
    });

    const service = new PluginService(tmpDir, "0.0.0");
    await service.initialize();

    const config = getToolbarButtonConfig("acme.inbox.open");
    expect(config?.popover?.viewId).toBe("inbox");
    // The kind the popover mounts is the one this plugin's own panel registered.
    const panelKindId = config?.popover?.panelKindId ?? "";
    expect(getPanelKindConfig(panelKindId)?.extensionId).toBe("acme.inbox");
    expect(config).not.toHaveProperty("actionId");
  });

  it("defaults priority to 3 when omitted", async () => {
    await writePlugin("acme.default-prio", {
      name: "acme.default-prio",
      version: "1.0.0",
      contributes: {
        toolbarButtons: [
          {
            id: "btn",
            label: "Btn",
            iconId: "icon",
            actionId: "acme.default-prio.action",
          },
        ],
      },
    });

    const service = new PluginService(tmpDir, "0.0.0");
    await service.initialize();

    expect(getToolbarButtonConfig("acme.default-prio.btn")?.priority).toBe(3);
  });
});

describe("PluginService integration — menu item contributions", () => {
  it("registers a menu item in the real pluginMenuRegistry", async () => {
    await writePlugin("acme.menu-plugin", {
      name: "acme.menu-plugin",
      version: "1.0.0",
      contributes: {
        menuItems: [
          {
            label: "Do Something",
            actionId: "acme.menu-plugin.doSomething",
            location: "terminal",
          },
        ],
      },
    });

    const service = new PluginService(tmpDir, "0.0.0");
    await service.initialize();

    const items = getPluginMenuItems();
    expect(items).toHaveLength(1);
    expect(items[0]).toEqual({
      pluginId: "acme.menu-plugin",
      item: {
        label: "Do Something",
        actionId: "acme.menu-plugin.doSomething",
        location: "terminal",
      },
    });
  });
});

describe("PluginService integration — forge provider contributions", () => {
  it("lists an installed forge provider as unavailable and unregisters it on unload", async () => {
    await writePlugin("acme.forge-plugin", {
      name: "acme.forge-plugin",
      version: "1.0.0",
      contributes: {
        forgeProviders: [
          {
            id: "github",
            name: "GitHub",
            matches: ["github.com"],
            capabilities: ["issues", "pulls"],
          },
        ],
      },
    });

    const service = new PluginService(tmpDir, "0.0.0");
    await service.initialize();

    const registered = getRegisteredForgeProviders();
    expect(registered).toHaveLength(1);
    expect(registered[0]).toEqual({
      pluginId: "acme.forge-plugin",
      unavailableReason: expect.stringContaining("built-in plugins"),
      contribution: {
        id: "github",
        name: "GitHub",
        matches: ["github.com"],
        capabilities: ["issues", "pulls"],
      },
    });

    const matches = listMatchingProviders("https://github.com/owner/repo.git");
    expect(matches).toHaveLength(1);
    expect(matches[0].pluginId).toBe("acme.forge-plugin");

    service.unloadPlugin("acme.forge-plugin");

    expect(getRegisteredForgeProviders()).toHaveLength(0);
    expect(listMatchingProviders("https://github.com/owner/repo.git")).toEqual([]);
  });

  it("registers multiple forgeProviders entries from one manifest", async () => {
    await writePlugin("acme.multi-forge", {
      name: "acme.multi-forge",
      version: "1.0.0",
      contributes: {
        forgeProviders: [
          { id: "primary", name: "Primary", matches: ["primary.example"] },
          { id: "secondary", name: "Secondary", matches: ["secondary.example"] },
        ],
      },
    });

    const service = new PluginService(tmpDir, "0.0.0");
    await service.initialize();

    expect(getRegisteredForgeProviders()).toHaveLength(2);
    expect(listMatchingProviders("https://primary.example/repo")).toHaveLength(1);
    expect(listMatchingProviders("https://secondary.example/repo")).toHaveLength(1);
  });
});

describe("PluginService integration — agent contributions (issue #9560)", () => {
  it("registers a manifest agents entry and unregisters it on unload", async () => {
    await writePlugin("acme.agent-plugin", {
      name: "acme.agent-plugin",
      version: "1.0.0",
      capabilities: ["agent:register"],
      contributes: {
        agents: [
          {
            id: "acme-agent",
            name: "Acme Agent",
            command: "acme",
            args: ["--flag"],
            color: "#3366ff",
            iconId: "terminal",
          },
        ],
      },
    });

    const service = new PluginService(tmpDir, "0.0.0");
    await service.initialize();
    // Flush the coalesced microtask broadcast scheduled on load.
    await Promise.resolve();

    expect(getPluginAgentRegistry()["acme-agent"]).toBeDefined();
    const config = getEffectiveAgentConfig("acme-agent");
    expect(config?.name).toBe("Acme Agent");
    expect(config?.command).toBe("acme");
    // Its bare command is the name it claims in a plain terminal (#16469).
    expect(config?.executableNames).toEqual(["acme"]);

    expect(vi.mocked(broadcastToRenderer)).toHaveBeenCalledWith("events:push", {
      name: "plugin:agents-changed",
      payload: {
        agents: expect.objectContaining({ "acme-agent": expect.anything() }),
        complete: false,
      },
    });

    vi.mocked(broadcastToRenderer).mockClear();
    service.unloadPlugin("acme.agent-plugin");
    await Promise.resolve();

    expect(getPluginAgentRegistry()["acme-agent"]).toBeUndefined();
    expect(getEffectiveAgentConfig("acme-agent")).toBeUndefined();
    expect(vi.mocked(broadcastToRenderer)).toHaveBeenCalledWith(
      "events:push",
      expect.objectContaining({
        name: "plugin:agents-changed",
        payload: expect.objectContaining({ complete: true }),
      })
    );
  });

  it("records the bypass args of an agent promoted when the plugin shadowing it unloads (#16374)", async () => {
    const agent = {
      id: "hermes",
      name: "Hermes",
      command: "hermes",
      color: "#3366ff",
      iconId: "claude",
    };
    const declared: Record<string, string[]> = {
      "acme.alpha": ["--yolo"],
      "acme.beta": ["--trust-all"],
    };
    for (const [name, permissionBypassArgs] of Object.entries(declared)) {
      await writePlugin(name, {
        name,
        version: "1.0.0",
        capabilities: ["agent:register"],
        contributes: { agents: [{ ...agent, permissionBypassArgs }] },
      });
    }

    const service = new PluginService(tmpDir, "0.0.0");
    await service.initialize();
    const winner = getPluginIdForAgent("hermes") as string;
    const shadowed = winner === "acme.alpha" ? "acme.beta" : "acme.alpha";
    const recorded = () =>
      (storeState.get("agentSettings.pluginBypassArgHistory") as Record<string, string[][]>)
        ?.hermes ?? [];
    expect(recorded()).toContainEqual(declared[winner]);
    expect(recorded()).not.toContainEqual(declared[shadowed]);

    service.unloadPlugin(winner);

    expect(getPluginIdForAgent("hermes")).toBe(shadowed);
    expect(recorded()).toContainEqual(declared[shadowed]);
  });

  it("registers no executable name for an agent that declares none (#16469)", async () => {
    await writePlugin("acme.quiet-agent", {
      name: "acme.quiet-agent",
      version: "1.0.0",
      capabilities: ["agent:register"],
      contributes: {
        agents: [
          {
            id: "quiet-agent",
            name: "Quiet",
            command: "quiet",
            color: "#3366ff",
            iconId: "terminal",
            executableNames: [],
          },
        ],
      },
    });

    const service = new PluginService(tmpDir, "0.0.0");
    await service.initialize();

    expect(getPluginAgentRegistry()["quiet-agent"]).toBeDefined();
    expect(getPluginAgentRegistry()["quiet-agent"]).not.toHaveProperty("executableNames");
  });

  it("does not register agents when the manifest omits the agent:register capability", async () => {
    await writePlugin("acme.no-cap", {
      name: "acme.no-cap",
      version: "1.0.0",
      contributes: {
        agents: [
          {
            id: "uncapped-agent",
            name: "Uncapped",
            command: "uncapped",
            color: "#3366ff",
            iconId: "terminal",
          },
        ],
      },
    });

    const service = new PluginService(tmpDir, "0.0.0");
    await service.initialize();

    // The manifest fails strict validation (capability gate), so the plugin
    // never loads its agent into the registry.
    expect(getPluginAgentRegistry()["uncapped-agent"]).toBeUndefined();
  });
});

describe("PluginService integration — process-tool contributions (#11613)", () => {
  beforeEach(() => {
    clearPluginProcessToolRegistryForTests();
  });

  afterEach(() => {
    clearPluginProcessToolRegistryForTests();
  });

  it("registers manifest process tools with no capability declared and drops them on unload", async () => {
    await writePlugin("acme.process-tool-plugin", {
      name: "acme.process-tool-plugin",
      version: "1.0.0",
      contributes: {
        processTools: [
          { command: "acme-cli", iconId: "sparkles" },
          { command: "acme-serve", iconId: "globe" },
        ],
      },
    });

    const service = new PluginService(tmpDir, "0.0.0");
    await service.initialize();

    // No `capabilities` block above — process detections are inert declarative
    // data, unlike `contributes.agents`, which is capability-gated.
    expect(getPluginProcessToolRegistry()).toEqual({
      "acme-cli": "sparkles",
      "acme-serve": "globe",
    });

    service.unloadPlugin("acme.process-tool-plugin");

    expect(getPluginProcessToolRegistry()).toEqual({});
  });

  it("does not load a plugin whose process tool collides with a built-in command", async () => {
    await writePlugin("acme.colliding-tool", {
      name: "acme.colliding-tool",
      version: "1.0.0",
      contributes: {
        processTools: [{ command: "vite", iconId: "sparkles" }],
      },
    });

    const service = new PluginService(tmpDir, "0.0.0");
    await service.initialize();

    // The manifest fails strict validation, so nothing reaches the registry.
    expect(getPluginProcessToolRegistry()).toEqual({});
  });
});

describe("PluginService integration — custom SVG icons (#13143)", () => {
  const SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M4 4h16v16H4z"/></svg>';

  beforeEach(() => {
    clearPluginProcessToolRegistryForTests();
    clearPluginCustomIconsForTests();
  });

  afterEach(() => {
    clearPluginProcessToolRegistryForTests();
    clearPluginCustomIconsForTests();
  });

  it("rewrites an agent's icon path to its runtime key, without a panel in the plugin", async () => {
    const dir = await writePlugin("acme.agent-icons", {
      name: "acme.agent-icons",
      version: "1.0.0",
      capabilities: ["agent:register"],
      contributes: {
        agents: [
          { id: "pi", name: "Pi", command: "pi", color: "#3366ff", iconId: "./icons/pi.svg" },
          {
            id: "broken",
            name: "Broken",
            command: "broken",
            color: "#3366ff",
            iconId: "./icons/missing.svg",
          },
          { id: "brand", name: "Brand", command: "brand", color: "#3366ff", iconId: "codex" },
        ],
      },
    });
    await fs.mkdir(path.join(dir, "icons"));
    await fs.writeFile(path.join(dir, "icons", "pi.svg"), SVG);

    const service = new PluginService(tmpDir, "0.0.0");
    await service.initialize();

    const key = "plugin-icon:acme.agent-icons:./icons/pi.svg";
    expect(getPluginCustomIcons().map((icon) => icon.key)).toEqual([key]);
    expect(getPluginAgentRegistry()["pi"]?.iconId).toBe(key);
    // A broken file keeps its authored value, which renders the neutral glyph.
    expect(getPluginAgentRegistry()["broken"]?.iconId).toBe("./icons/missing.svg");
    expect(getPluginAgentRegistry()["brand"]?.iconId).toBe("codex");

    service.unloadPlugin("acme.agent-icons");

    expect(getPluginCustomIcons()).toEqual([]);
    expect(getPluginAgentRegistry()["pi"]).toBeUndefined();
  });

  it("rewrites loaded icon paths to runtime keys everywhere and drops them on unload", async () => {
    const dir = await writePlugin("acme.icon-plugin", {
      name: "acme.icon-plugin",
      version: "1.0.0",
      displayName: "Acme Icons",
      contributes: {
        panels: [{ id: "dash", name: "Dash", iconId: "./icons/acme.svg", color: "#336699" }],
        toolbarButtons: [
          { id: "btn", label: "Go", iconId: "./icons/acme.svg", actionId: "acme.icon-plugin.go" },
          {
            id: "broken",
            label: "Nope",
            iconId: "./icons/missing.svg",
            actionId: "acme.icon-plugin.go",
          },
        ],
        processTools: [{ command: "acme-cli", iconId: "./icons/acme.svg" }],
      },
    });
    await fs.mkdir(path.join(dir, "icons"));
    await fs.writeFile(path.join(dir, "icons", "acme.svg"), SVG);

    const service = new PluginService(tmpDir, "0.0.0");
    await service.initialize();

    const key = "plugin-icon:acme.icon-plugin:./icons/acme.svg";
    expect(getPluginCustomIcons()).toEqual([
      { key, pluginId: "acme.icon-plugin", pluginName: "Acme Icons", svg: SVG },
    ]);
    expect(getPanelKindConfig("acme.icon-plugin.dash")?.iconId).toBe(key);
    expect(getToolbarButtonConfig("acme.icon-plugin.btn")?.iconId).toBe(key);
    // A broken file keeps its authored value, which renders the fallback glyph.
    expect(getToolbarButtonConfig("acme.icon-plugin.broken")?.iconId).toBe("./icons/missing.svg");
    expect(getPluginProcessToolRegistry()).toEqual({ "acme-cli": key });

    service.unloadPlugin("acme.icon-plugin");

    expect(getPluginCustomIcons()).toEqual([]);
    expect(getPluginProcessToolRegistry()).toEqual({});
  });
});

describe("PluginService integration — skill contributions (#10892)", () => {
  it("registers a manifest skill into the searchable registry and tears it down on unload", async () => {
    const dir = await writePlugin("acme.skill-plugin", {
      name: "acme.skill-plugin",
      version: "1.0.0",
      contributes: {
        skills: [
          {
            id: "tdd-workflow",
            name: "TDD Workflow",
            path: "./skills/tdd.md",
            triggers: ["tdd", "red-green-refactor"],
          },
        ],
      },
    });
    await fs.mkdir(path.join(dir, "skills"), { recursive: true });
    await fs.writeFile(
      path.join(dir, "skills", "tdd.md"),
      "---\ndescription: Test-driven development workflow.\n---\n\n# TDD\n\nWrite a failing test first.\n",
      "utf8"
    );

    const service = new PluginService(tmpDir, "0.0.0");
    await service.initialize();

    // Searchable and loadable through the main-process registry the MCP tools use.
    const found = searchPluginSkills({ query: "tdd" }, { projectId: null });
    expect(found.skills.map((s) => s.id)).toContain("acme.skill-plugin.tdd-workflow");
    const loaded = loadPluginSkill("acme.skill-plugin.tdd-workflow", { projectId: null });
    expect(loaded?.name).toBe("TDD Workflow");
    expect(loaded?.description).toBe("Test-driven development workflow.");
    expect(loaded?.body).toContain("Write a failing test first.");
    expect(loaded?.body).not.toContain("---");

    service.unloadPlugin("acme.skill-plugin");
    await Promise.resolve();

    expect(loadPluginSkill("acme.skill-plugin.tdd-workflow", { projectId: null })).toBeNull();
    expect(searchPluginSkills({ query: "tdd" }, { projectId: null }).skills).toEqual([]);
  });

  it("loads a project plugin's skills for its own project only (#13831)", async () => {
    const projectId = "d".repeat(64);
    const instanceKey = `project__${projectId}__acme.project-skills`;
    const projectRoot = path.join(tmpDir, "project-skills");
    const pluginsParent = path.join(projectRoot, ".daintree", "plugins");
    const dir = path.join(pluginsParent, "acme.project-skills");
    await fs.mkdir(path.join(dir, "skills"), { recursive: true });
    await fs.writeFile(
      path.join(dir, "plugin.json"),
      JSON.stringify({
        name: "acme.project-skills",
        version: "1.0.0",
        scope: "project",
        engines: { daintree: ">=0.0.0" },
        contributes: {
          skills: [{ id: "reconcile", name: "Reconcile", path: "./skills/reconcile.md" }],
        },
      })
    );
    await fs.writeFile(path.join(dir, "skills", "reconcile.md"), "# Reconcile\n", "utf8");

    const service = new PluginService(path.join(tmpDir, "installed"), "0.0.0");
    const seam = service as unknown as {
      loadPlugin(
        root: string,
        dirName: string,
        opts: {
          isBuiltin: boolean;
          disabled: Set<string>;
          origin: "project";
          instanceKey: string;
          binding: { projectId: string; projectRoot: string };
        }
      ): Promise<unknown>;
    };
    await seam.loadPlugin(pluginsParent, "acme.project-skills", {
      isBuiltin: false,
      disabled: new Set(),
      origin: "project",
      instanceKey,
      binding: { projectId, projectRoot },
    });

    const skillId = `${instanceKey}.reconcile`;
    expect(loadPluginSkill(skillId, { projectId })?.body).toBe("# Reconcile\n");
    expect(loadPluginSkill(skillId, { projectId: "e".repeat(64) })).toBeNull();
    expect(searchPluginSkills({}, { projectId: null }).skills).toEqual([]);

    service.unloadPlugin(instanceKey);
    await Promise.resolve();
    expect(loadPluginSkill(skillId, { projectId })).toBeNull();
  });
});

describe("PluginService integration — file decoration provider contributions", () => {
  it("registers a manifest fileDecorationProviders entry and unregisters it on unload", async () => {
    await writePlugin("acme.decor-plugin", {
      name: "acme.decor-plugin",
      version: "1.0.0",
      contributes: {
        fileDecorationProviders: [{ id: "badges", scopes: ["my-scope:*"] }],
      },
    });

    const service = new PluginService(tmpDir, "0.0.0");
    await service.initialize();

    const registered = getRegisteredFileDecorationProviders();
    expect(registered).toEqual([
      {
        pluginId: "acme.decor-plugin",
        contribution: { id: "badges", scopes: ["my-scope:*"] },
      },
    ]);

    service.unloadPlugin("acme.decor-plugin");
    expect(getRegisteredFileDecorationProviders()).toEqual([]);
  });

  it("serves a non-GitHub plugin's decorations opaquely and broadcasts invalidation", async () => {
    // This is the acceptance proof: the host wires through a fake plugin's
    // decorations with zero knowledge of what they represent (no review
    // threads, no GitHub) and rebroadcasts its invalidation signal.
    const pluginDir = await writePlugin("acme.decor-plugin", {
      name: "acme.decor-plugin",
      version: "1.0.0",
    });
    const mainFile = `decor-${randomUUID()}.mjs`;
    await fs.writeFile(
      path.join(pluginDir, mainFile),
      `export function activate(host) {
  const dispose = host.registerFileDecorationProvider({ id: "badges" }, {
    async provideDecorations(scope, paths) {
      const out = {};
      for (const p of paths) out[p] = { badge: "★", tooltip: "fake:" + scope };
      return out;
    },
  });
  host.invalidateFileDecorations("my-scope:/x", ["a.ts"]);
  return dispose;
}
`
    );
    await fs.writeFile(
      path.join(pluginDir, "plugin.json"),
      JSON.stringify({
        name: "acme.decor-plugin",
        version: "1.0.0",
        main: mainFile,
        contributes: {
          fileDecorationProviders: [{ id: "badges", scopes: ["my-scope:*"] }],
        },
      })
    );

    const service = new PluginService(tmpDir, "0.0.0");
    await initializeAndActivate(service);

    const impls = getFileDecorationImpls("my-scope:/x");
    expect(impls).toHaveLength(1);
    expect(impls[0]).toMatchObject({
      pluginId: "acme.decor-plugin",
      contributionId: "badges",
    });

    const decorations = await impls[0].impl.provideDecorations("my-scope:/x", ["a.ts", "b.ts"]);
    expect(decorations).toEqual({
      "a.ts": { badge: "★", tooltip: "fake:my-scope:/x" },
      "b.ts": { badge: "★", tooltip: "fake:my-scope:/x" },
    });

    expect(vi.mocked(broadcastToRenderer)).toHaveBeenCalledWith("events:push", {
      name: "plugin:decorations-changed",
      payload: { scope: "my-scope:/x", paths: ["a.ts"] },
    });

    service.unloadPlugin("acme.decor-plugin");
    expect(getFileDecorationImpls("my-scope:/x")).toEqual([]);
  });

  it("caps the paths broadcast by invalidateFileDecorations (#10477)", async () => {
    // A misbehaving plugin passing an unbounded paths array must not force an
    // arbitrarily large IPC payload to every renderer. Over the cap we fall back
    // to a scope-wide invalidation (no `paths`) rather than truncating, so no
    // visible file silently misses its refresh.
    const oversized = 1500;
    const pluginDir = await writePlugin("acme.flood-decor", {
      name: "acme.flood-decor",
      version: "1.0.0",
    });
    const mainFile = `decor-${randomUUID()}.mjs`;
    await fs.writeFile(
      path.join(pluginDir, mainFile),
      `export function activate(host) {
  const paths = Array.from({ length: ${oversized} }, (_, i) => "f" + i + ".ts");
  host.invalidateFileDecorations("my-scope:/x", paths);
}
`
    );
    await fs.writeFile(
      path.join(pluginDir, "plugin.json"),
      JSON.stringify({
        name: "acme.flood-decor",
        version: "1.0.0",
        main: mainFile,
        contributes: {
          fileDecorationProviders: [{ id: "badges", scopes: ["my-scope:*"] }],
        },
      })
    );

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const service = new PluginService(tmpDir, "0.0.0");
    await initializeAndActivate(service);

    // The last one: loading announced the declared scope before activation
    // invalidated its own.
    const call = vi
      .mocked(broadcastToRenderer)
      .mock.calls.filter(
        ([channel, evt]) =>
          channel === "events:push" &&
          (evt as { name?: string }).name === "plugin:decorations-changed"
      )
      .at(-1);
    expect(call).toBeDefined();
    const payload = (call![1] as { payload: { scope: string; paths?: string[] } }).payload;
    // Over-cap drops `paths` entirely — a scope-wide invalidation — so the
    // renderer does an unconditional re-pull instead of missing the tail.
    expect(payload.scope).toBe("my-scope:/x");
    expect(payload.paths).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("exceeds cap"));
    warnSpy.mockRestore();
  });

  it("rejects registering a provider id not declared in the manifest", async () => {
    const pluginDir = await writePlugin("acme.bad-decor", {
      name: "acme.bad-decor",
      version: "1.0.0",
    });
    const markerKey = makeMarkerKey();
    const mainFile = `decor-${randomUUID()}.mjs`;
    await fs.writeFile(
      path.join(pluginDir, mainFile),
      `export function activate(host) {
  try {
    host.registerFileDecorationProvider({ id: "undeclared" }, { async provideDecorations() { return {}; } });
  } catch (err) {
    globalThis[${JSON.stringify(markerKey)}] = String(err && err.message);
  }
}
`
    );
    await fs.writeFile(
      path.join(pluginDir, "plugin.json"),
      JSON.stringify({
        name: "acme.bad-decor",
        version: "1.0.0",
        main: mainFile,
        contributes: {
          fileDecorationProviders: [{ id: "declared", scopes: ["s:*"] }],
        },
      })
    );

    const service = new PluginService(tmpDir, "0.0.0");
    await initializeAndActivate(service);

    expect(String(readMarker(markerKey))).toContain("is not declared in contributes");
    expect(getFileDecorationImpls("s:/x")).toEqual([]);
  });

  it("rejects invalidating a scope not covered by declared scopes", async () => {
    const pluginDir = await writePlugin("acme.scope-guard", {
      name: "acme.scope-guard",
      version: "1.0.0",
    });
    const markerKey = makeMarkerKey();
    const mainFile = `decor-${randomUUID()}.mjs`;
    await fs.writeFile(
      path.join(pluginDir, mainFile),
      `export async function activate(host) {
  try {
    // invalidateFileDecorations now REJECTS (not sync-throws) a disallowed
    // scope, so the handler must await it to observe the error (#10617).
    await host.invalidateFileDecorations("other:/x");
  } catch (err) {
    globalThis[${JSON.stringify(markerKey)}] = String(err && err.message);
  }
}
`
    );
    await fs.writeFile(
      path.join(pluginDir, "plugin.json"),
      JSON.stringify({
        name: "acme.scope-guard",
        version: "1.0.0",
        main: mainFile,
        contributes: {
          fileDecorationProviders: [{ id: "d", scopes: ["allowed:*"] }],
        },
      })
    );

    const service = new PluginService(tmpDir, "0.0.0");
    await initializeAndActivate(service);

    expect(String(readMarker(markerKey))).toContain("is not covered by any declared");
  });

  it("broadcasts a decorations-changed event for each declared scope on unload", async () => {
    await writePlugin("acme.unload-decor", {
      name: "acme.unload-decor",
      version: "1.0.0",
      contributes: {
        fileDecorationProviders: [{ id: "d", scopes: ["scope-a:*", "scope-b:*"] }],
      },
    });

    const service = new PluginService(tmpDir, "0.0.0");
    await service.initialize();
    vi.mocked(broadcastToRenderer).mockClear();

    service.unloadPlugin("acme.unload-decor");

    const decorationBroadcasts = vi
      .mocked(broadcastToRenderer)
      .mock.calls.filter(
        (c) =>
          c[0] === "events:push" &&
          (c[1] as { name?: string }).name === "plugin:decorations-changed"
      )
      .map((c) => (c[1] as { payload: { scope: string } }).payload.scope);
    expect(new Set(decorationBroadcasts)).toEqual(new Set(["scope-a:*", "scope-b:*"]));
    expect(getFileDecorationImpls("scope-a:/x")).toEqual([]);
  });

  it("announces each declared scope as the plugin loads, before it ever activates", async () => {
    // A plugin that only decorates files has no actions or panels to announce
    // it, and path lists ask for decorations only once they know the scope.
    await writePlugin("acme.load-decor", {
      name: "acme.load-decor",
      version: "1.0.0",
      contributes: {
        fileDecorationProviders: [{ id: "d", scopes: ["scope-c:*", "scope-d:/x"] }],
      },
    });

    const service = new PluginService(tmpDir, "0.0.0");
    vi.mocked(broadcastToRenderer).mockClear();
    // The renderer answers an announcement with a `plugin.list()` pull, so the
    // plugin must already be listed when it goes out.
    const listedAtAnnouncement: boolean[] = [];
    vi.mocked(broadcastToRenderer).mockImplementation((_channel, event) => {
      if ((event as { name?: string }).name === "plugin:decorations-changed") {
        listedAtAnnouncement.push(
          service.listPlugins().some((p) => p.instanceId === "acme.load-decor")
        );
      }
    });
    try {
      await service.initialize();
    } finally {
      vi.mocked(broadcastToRenderer).mockImplementation(() => {});
    }
    expect(listedAtAnnouncement.length).toBeGreaterThan(0);
    expect(listedAtAnnouncement.every(Boolean)).toBe(true);

    const decorationBroadcasts = vi
      .mocked(broadcastToRenderer)
      .mock.calls.filter(
        (c) =>
          c[0] === "events:push" &&
          (c[1] as { name?: string }).name === "plugin:decorations-changed"
      )
      .map((c) => (c[1] as { payload: { scope: string } }).payload.scope);
    expect(decorationBroadcasts).toEqual(expect.arrayContaining(["scope-c:*", "scope-d:/x"]));
  });

  it("invalidateFileDecorations is a silent no-op after the plugin unloads", async () => {
    const pluginDir = await writePlugin("acme.post-unload", {
      name: "acme.post-unload",
      version: "1.0.0",
    });
    const mainFile = `decor-${randomUUID()}.mjs`;
    // Stash the host so the test can call invalidate AFTER unload — the true
    // post-activation path the no-op guard protects.
    await fs.writeFile(
      path.join(pluginDir, mainFile),
      `export function activate(host) {
  globalThis.__postUnloadHost = host;
}
`
    );
    await fs.writeFile(
      path.join(pluginDir, "plugin.json"),
      JSON.stringify({
        name: "acme.post-unload",
        version: "1.0.0",
        main: mainFile,
        contributes: {
          fileDecorationProviders: [{ id: "d", scopes: ["live:*"] }],
        },
      })
    );

    const service = new PluginService(tmpDir, "0.0.0");
    await initializeAndActivate(service);
    const host = (globalThis as Record<string, unknown>).__postUnloadHost as {
      invalidateFileDecorations: (scope: string) => void;
    };
    service.unloadPlugin("acme.post-unload");
    vi.mocked(broadcastToRenderer).mockClear();

    expect(() => host.invalidateFileDecorations("live:/x")).not.toThrow();
    const after = vi
      .mocked(broadcastToRenderer)
      .mock.calls.filter(
        (c) => (c[1] as { name?: string } | undefined)?.name === "plugin:decorations-changed"
      );
    expect(after).toEqual([]);
    delete (globalThis as Record<string, unknown>).__postUnloadHost;
  });
});

describe("PluginService integration — panel badges (#10585)", () => {
  interface BadgeHost {
    setPanelBadge: (
      panelId: string,
      badge: { kind: string; text?: string; color?: string } | null
    ) => Promise<void>;
  }

  async function loadBadgeHost(name: string): Promise<{ service: PluginService; host: BadgeHost }> {
    const pluginDir = await writePlugin(name, { name, version: "1.0.0" });
    const mainFile = `badge-${randomUUID()}.mjs`;
    await fs.writeFile(
      path.join(pluginDir, mainFile),
      `export function activate(host) { globalThis.__badgeHost = host; }\n`
    );
    await fs.writeFile(
      path.join(pluginDir, "plugin.json"),
      JSON.stringify({ name, version: "1.0.0", main: mainFile })
    );
    const service = new PluginService(tmpDir, "0.0.0");
    await initializeAndActivate(service);
    const host = (globalThis as Record<string, unknown>).__badgeHost as BadgeHost;
    return { service, host };
  }

  function badgeBroadcasts(eventName: string) {
    return vi
      .mocked(broadcastToRenderer)
      .mock.calls.filter(
        (c) => c[0] === "events:push" && (c[1] as { name?: string }).name === eventName
      )
      .map((c) => (c[1] as { payload: unknown }).payload);
  }

  afterEach(() => {
    delete (globalThis as Record<string, unknown>).__badgeHost;
  });

  it("broadcasts the plugin's complete badge map when a badge is set", async () => {
    const { host } = await loadBadgeHost("acme.badge");
    vi.mocked(broadcastToRenderer).mockClear();

    host.setPanelBadge("panel-1", { kind: "label", text: "CI", color: "success" });
    flushPluginPushes();

    const payloads = badgeBroadcasts("plugin:panel-badges-changed");
    expect(payloads).toContainEqual({
      pluginId: "acme.badge",
      badges: { "panel-1": { kind: "label", text: "CI", color: "success" } },
    });
  });

  it("accumulates badges across panels and clears one with null", async () => {
    const { host } = await loadBadgeHost("acme.badge2");
    host.setPanelBadge("p1", { kind: "dot" });
    host.setPanelBadge("p2", { kind: "dot", color: "error" });
    vi.mocked(broadcastToRenderer).mockClear();

    host.setPanelBadge("p1", null); // clear just p1
    flushPluginPushes();

    const last = badgeBroadcasts("plugin:panel-badges-changed").at(-1) as {
      badges: Record<string, unknown>;
    };
    expect(last.badges).toEqual({ p2: { kind: "dot", color: "error" } });
  });

  it("rejects an invalid badge shape (label over the length cap) and a bad panelId", async () => {
    const { host } = await loadBadgeHost("acme.badge3");
    // Validation errors now REJECT (not sync-throw) — the runtime-surface
    // Promise contract a plugin can `.catch()` (#10617).
    await expect(host.setPanelBadge("p1", { kind: "label", text: "TOOLONG" })).rejects.toThrow(
      /invalid badge/
    );
    await expect(host.setPanelBadge("", { kind: "dot" })).rejects.toThrow(/non-empty string/);
  });

  it("broadcasts panel-badges-cleared on unload only when the plugin had badges", async () => {
    const { service, host } = await loadBadgeHost("acme.badge4");
    host.setPanelBadge("p1", { kind: "dot" });
    vi.mocked(broadcastToRenderer).mockClear();

    service.unloadPlugin("acme.badge4");

    expect(badgeBroadcasts("plugin:panel-badges-cleared")).toContainEqual({
      pluginId: "acme.badge4",
    });
  });

  it("does not broadcast panel-badges-cleared when the plugin never set a badge", async () => {
    const { service } = await loadBadgeHost("acme.badge5");
    vi.mocked(broadcastToRenderer).mockClear();

    service.unloadPlugin("acme.badge5");

    expect(badgeBroadcasts("plugin:panel-badges-cleared")).toEqual([]);
  });

  it("setPanelBadge is a silent no-op after the plugin unloads", async () => {
    const { service, host } = await loadBadgeHost("acme.badge6");
    service.unloadPlugin("acme.badge6");
    vi.mocked(broadcastToRenderer).mockClear();

    expect(() => host.setPanelBadge("p1", { kind: "dot" })).not.toThrow();
    flushPluginPushes();
    expect(badgeBroadcasts("plugin:panel-badges-changed")).toEqual([]);
  });

  it("replays current badges to a cold-restored webContents via pushSnapshotTo", async () => {
    const { service, host } = await loadBadgeHost("acme.badge7");
    host.setPanelBadge("p1", { kind: "label", text: "2" });

    const sent: Array<{ name: string; payload: unknown }> = [];
    const fakeWc = {
      isDestroyed: () => false,
      send: (_channel: string, evt: { name: string; payload: unknown }) => sent.push(evt),
    } as unknown as Electron.WebContents;

    await service.pushSnapshotTo(fakeWc);

    expect(sent).toContainEqual({
      name: "plugin:panel-badges-changed",
      payload: { pluginId: "acme.badge7", badges: { p1: { kind: "label", text: "2" } } },
    });
  });
});

describe("PluginService integration — main entry execution", () => {
  it("executes a plugin's main entry via dynamic import", async () => {
    const markerKey = makeMarkerKey();
    const pluginDir = await writePlugin("acme.main-plugin", {
      name: "acme.main-plugin",
      version: "1.0.0",
    });
    const mainFile = await writeMainFixture(pluginDir, markerKey);

    await fs.writeFile(
      path.join(pluginDir, "plugin.json"),
      JSON.stringify({
        name: "acme.main-plugin",
        version: "1.0.0",
        main: mainFile,
      })
    );

    expect(readMarker(markerKey)).toBeUndefined();

    const service = new PluginService(tmpDir, "0.0.0");
    await initializeAndActivate(service);

    expect(readMarker(markerKey)).toBe(1);
  });

  it("registers contributions even when main entry import throws", async () => {
    const pluginDir = await writePlugin("acme.bad-main", {
      name: "acme.bad-main",
      version: "1.0.0",
    });
    const mainFile = `main-${randomUUID()}.mjs`;
    await fs.writeFile(
      path.join(pluginDir, mainFile),
      `throw new Error("intentional fixture failure");\n`
    );
    await fs.writeFile(
      path.join(pluginDir, "plugin.json"),
      JSON.stringify({
        name: "acme.bad-main",
        version: "1.0.0",
        main: mainFile,
        contributes: {
          panels: [{ id: "p", name: "P", iconId: "i", color: "#000" }],
          toolbarButtons: [{ id: "b", label: "B", iconId: "i", actionId: "acme.bad-main.a" }],
          menuItems: [{ label: "M", actionId: "acme.bad-main.a", location: "view" }],
        },
      })
    );

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const service = new PluginService(tmpDir, "0.0.0");
      await initializeAndActivate(service);

      expect(service.hasPlugin("acme.bad-main")).toBe(true);
      // The worker reports the import failure via onActivationResult, which
      // PluginService persists as the provenance loadError (#10526) — the
      // in-process console.error of the old loader is gone.
      expect(service.getPluginLoadError("acme.bad-main")?.message).toContain(
        "intentional fixture failure"
      );
      expect(getPanelKindConfig("acme.bad-main.p")).toBeDefined();
      expect(getToolbarButtonConfig("acme.bad-main.b")).toBeDefined();
      expect(getPluginMenuItems()).toHaveLength(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("does not import main when the path escapes the plugin directory", async () => {
    const markerKey = makeMarkerKey();
    const outsideFile = `outside-${randomUUID()}.mjs`;
    await fs.writeFile(
      path.join(tmpDir, outsideFile),
      `globalThis[${JSON.stringify(markerKey)}] = true;\n`
    );

    await writePlugin("acme.escape-main", {
      name: "acme.escape-main",
      version: "1.0.0",
      main: `../${outsideFile}`,
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const service = new PluginService(tmpDir, "0.0.0");
      await service.initialize();

      expect(service.hasPlugin("acme.escape-main")).toBe(true);
      expect(readMarker(markerKey)).toBeUndefined();
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("PluginService integration — handler dispatch", () => {
  it("registers and dispatches a handler end-to-end on a real loaded plugin", async () => {
    await writePlugin("acme.handler-plugin", {
      name: "acme.handler-plugin",
      version: "1.0.0",
    });

    const service = new PluginService(tmpDir, "0.0.0");
    await service.initialize();
    expect(service.hasPlugin("acme.handler-plugin")).toBe(true);

    service.registerHandler(
      "acme.handler-plugin",
      "ping",
      async (ctx: PluginIpcContext, ...args: unknown[]) => ({
        pong: args,
        seenPluginId: ctx.pluginId,
      })
    );

    const ctx = makeCtx("acme.handler-plugin", { webContentsId: 17 });
    const result = await service.dispatchHandler("acme.handler-plugin", "ping", ctx, ["hello", 42]);
    expect(result).toEqual({ pong: ["hello", 42], seenPluginId: "acme.handler-plugin" });
  });

  it("dispatchHandler rejects when plugin registered no handler for the channel", async () => {
    await writePlugin("acme.silent-plugin", {
      name: "acme.silent-plugin",
      version: "1.0.0",
    });

    const service = new PluginService(tmpDir, "0.0.0");
    await service.initialize();

    await expect(
      service.dispatchHandler("acme.silent-plugin", "nope", makeCtx("acme.silent-plugin"), [])
    ).rejects.toThrow("No plugin handler registered for acme.silent-plugin:nope");
  });
});

describe("PluginService integration — activate() lifecycle", () => {
  async function writeActivateFixture(pluginDir: string, markerKey: string): Promise<string> {
    const fileName = `activate-${randomUUID()}.mjs`;
    const filePath = path.join(pluginDir, fileName);
    await fs.writeFile(
      filePath,
      `export function activate(host) {
  globalThis[${JSON.stringify(markerKey)}] = { pluginId: host.pluginId, called: true };
  host.registerHandler("probe", (ctx, ...args) => ({ ctx, args }));
  return () => {
    globalThis[${JSON.stringify(markerKey)}].cleaned = true;
  };
}
`
    );
    return fileName;
  }

  it("calls exported activate(host) and registers handlers via host.registerHandler", async () => {
    const markerKey = makeMarkerKey();
    const pluginDir = await writePlugin("acme.activating-plugin", {
      name: "acme.activating-plugin",
      version: "1.0.0",
    });
    const mainFile = await writeActivateFixture(pluginDir, markerKey);
    await fs.writeFile(
      path.join(pluginDir, "plugin.json"),
      JSON.stringify({
        name: "acme.activating-plugin",
        version: "1.0.0",
        main: mainFile,
      })
    );

    const service = new PluginService(tmpDir, "0.0.0");
    await initializeAndActivate(service);

    const marker = readMarker(markerKey) as { pluginId: string; called: boolean } | undefined;
    expect(marker).toBeDefined();
    expect(marker?.pluginId).toBe("acme.activating-plugin");
    expect(marker?.called).toBe(true);

    const result = (await service.dispatchHandler(
      "acme.activating-plugin",
      "probe",
      makeCtx("acme.activating-plugin", { webContentsId: 99 }),
      ["hello"]
    )) as { ctx: PluginIpcContext; args: unknown[] };
    expect(result.ctx.pluginId).toBe("acme.activating-plugin");
    expect(result.ctx.webContentsId).toBe(99);
    expect(result.args).toEqual(["hello"]);
  });

  it("registers a main-side action via host.registerAction and dispatches it end-to-end", async () => {
    const pluginDir = await writePlugin("acme.action-plugin", {
      name: "acme.action-plugin",
      version: "1.0.0",
    });
    const mainFile = `action-${randomUUID()}.mjs`;
    await fs.writeFile(
      path.join(pluginDir, mainFile),
      `export function activate(host) {
  host.registerAction(
    {
      id: "do-thing",
      title: "Do thing",
      description: "Does the thing",
      category: "Actions",
      kind: "command",
      danger: "safe",
    },
    async (args) => ({ echoed: args })
  );
}
`
    );
    await fs.writeFile(
      path.join(pluginDir, "plugin.json"),
      JSON.stringify({
        name: "acme.action-plugin",
        version: "1.0.0",
        main: mainFile,
      })
    );

    const service = new PluginService(tmpDir, "0.0.0");
    await service.initialize();
    // Activation is deferred and lazy by default (#10523): registerAction runs
    // inside activate(), so the action only surfaces once activation has run.
    // A lazy plugin activates on first use — here, dispatch would trigger it,
    // but the pre-dispatch list assertion below needs it activated up front.
    await service.activatePlugin("acme.action-plugin");

    // The action surfaces in the renderer-facing list with the namespaced id.
    expect(service.listPluginActions().map((a) => a.id)).toContain("acme.action-plugin.do-thing");

    // Dispatch lands on the main-side handler with the args payload only.
    const result = await service.dispatchHandler(
      "acme.action-plugin",
      "acme.action-plugin.do-thing",
      makeCtx("acme.action-plugin"),
      [{ issue: 7 }]
    );
    expect(result).toEqual({ echoed: { issue: 7 } });

    // Unload tears the handler down — a later dispatch is short-circuited by
    // the #10462 ownership guard (the plugin left `this.plugins`).
    service.unloadPlugin("acme.action-plugin");
    expect(service.listPluginActions()).toEqual([]);
    await expect(
      service.dispatchHandler(
        "acme.action-plugin",
        "acme.action-plugin.do-thing",
        makeCtx("acme.action-plugin"),
        [{}]
      )
    ).rejects.toThrow(/plugin "acme\.action-plugin" is not loaded/);
  });

  it("invokes activate's returned cleanup before handlers are removed on unload", async () => {
    const markerKey = makeMarkerKey();
    const pluginDir = await writePlugin("acme.cleanup-plugin", {
      name: "acme.cleanup-plugin",
      version: "1.0.0",
    });
    const mainFile = await writeActivateFixture(pluginDir, markerKey);
    await fs.writeFile(
      path.join(pluginDir, "plugin.json"),
      JSON.stringify({
        name: "acme.cleanup-plugin",
        version: "1.0.0",
        main: mainFile,
      })
    );

    const service = new PluginService(tmpDir, "0.0.0");
    await initializeAndActivate(service);

    const marker = readMarker(markerKey) as
      | { pluginId: string; called: boolean; cleaned?: boolean }
      | undefined;
    expect(marker?.cleaned).toBeUndefined();

    service.unloadPlugin("acme.cleanup-plugin");

    const afterMarker = readMarker(markerKey) as
      | { pluginId: string; called: boolean; cleaned?: boolean }
      | undefined;
    expect(afterMarker?.cleaned).toBe(true);
    expect(service.hasPlugin("acme.cleanup-plugin")).toBe(false);
  });

  it("loads plugins that do not export activate without throwing", async () => {
    const markerKey = makeMarkerKey();
    const pluginDir = await writePlugin("acme.no-activate", {
      name: "acme.no-activate",
      version: "1.0.0",
    });
    const mainFile = `side-effect-${randomUUID()}.mjs`;
    await fs.writeFile(
      path.join(pluginDir, mainFile),
      `globalThis[${JSON.stringify(markerKey)}] = true;\n`
    );
    await fs.writeFile(
      path.join(pluginDir, "plugin.json"),
      JSON.stringify({
        name: "acme.no-activate",
        version: "1.0.0",
        main: mainFile,
      })
    );

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const service = new PluginService(tmpDir, "0.0.0");
      await initializeAndActivate(service);

      expect(service.hasPlugin("acme.no-activate")).toBe(true);
      expect(readMarker(markerKey)).toBe(true);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("records a load error and still registers the plugin when activate throws", async () => {
    const pluginDir = await writePlugin("acme.throwing-activate", {
      name: "acme.throwing-activate",
      version: "1.0.0",
    });
    const mainFile = `activate-throw-${randomUUID()}.mjs`;
    await fs.writeFile(
      path.join(pluginDir, mainFile),
      `export function activate() { throw new Error("boom"); }\n`
    );
    await fs.writeFile(
      path.join(pluginDir, "plugin.json"),
      JSON.stringify({
        name: "acme.throwing-activate",
        version: "1.0.0",
        main: mainFile,
      })
    );

    const service = new PluginService(tmpDir, "0.0.0");
    await initializeAndActivate(service);

    expect(service.hasPlugin("acme.throwing-activate")).toBe(true);
    // The worker's activate-error is persisted as the provenance loadError
    // (#10526) — the in-process console.error of the old loader is gone.
    expect(service.getPluginLoadError("acme.throwing-activate")?.message).toContain("boom");
  });

  it("host.registerHandler enforces the plugin's own namespace", async () => {
    const markerKey = makeMarkerKey();
    const pluginDir = await writePlugin("acme.namespace-plugin", {
      name: "acme.namespace-plugin",
      version: "1.0.0",
    });
    const mainFile = `namespace-${randomUUID()}.mjs`;
    await fs.writeFile(
      path.join(pluginDir, mainFile),
      `export function activate(host) {
  globalThis[${JSON.stringify(markerKey)}] = { pluginId: host.pluginId };
  host.registerHandler("ping", () => "pong");
}
`
    );
    await fs.writeFile(
      path.join(pluginDir, "plugin.json"),
      JSON.stringify({
        name: "acme.namespace-plugin",
        version: "1.0.0",
        main: mainFile,
      })
    );

    const service = new PluginService(tmpDir, "0.0.0");
    await initializeAndActivate(service);

    const marker = readMarker(markerKey) as { pluginId: string } | undefined;
    expect(marker?.pluginId).toBe("acme.namespace-plugin");

    const result = await service.dispatchHandler(
      "acme.namespace-plugin",
      "ping",
      makeCtx("acme.namespace-plugin"),
      []
    );
    expect(result).toBe("pong");
  });
});

describe("PluginService integration — full contribution fan-out", () => {
  it("loads a plugin with panel, toolbar, menu, and main entry in one initialize call", async () => {
    const markerKey = makeMarkerKey();
    const pluginDir = await writePlugin("acme.all-in-one", {
      name: "acme.all-in-one",
      version: "1.0.0",
    });
    const mainFile = await writeMainFixture(pluginDir, markerKey);

    await fs.writeFile(
      path.join(pluginDir, "plugin.json"),
      JSON.stringify({
        name: "acme.all-in-one",
        version: "1.0.0",
        main: mainFile,
        contributes: {
          panels: [{ id: "v", name: "V", iconId: "eye", color: "#abc" }],
          toolbarButtons: [
            { id: "b", label: "B", iconId: "i", actionId: "acme.all-in-one.act", priority: 2 },
          ],
          menuItems: [{ label: "M", actionId: "acme.all-in-one.act", location: "view" }],
        },
      })
    );

    const service = new PluginService(tmpDir, "0.0.0");
    await initializeAndActivate(service);

    expect(getPanelKindConfig("acme.all-in-one.v")?.extensionId).toBe("acme.all-in-one");
    expect(getToolbarButtonConfig("acme.all-in-one.b")?.priority).toBe(2);
    expect(getPluginMenuItems()).toEqual([
      {
        pluginId: "acme.all-in-one",
        item: { label: "M", actionId: "acme.all-in-one.act", location: "view" },
      },
    ]);
    expect(readMarker(markerKey)).toBe(1);
  });
});

describe("PluginService integration — built-in plugin loading", () => {
  let builtinDir: string;

  async function writeBuiltinPlugin(
    pluginDirName: string,
    manifest: PluginManifestShape
  ): Promise<string> {
    const dir = path.join(builtinDir, pluginDirName);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "plugin.json"), JSON.stringify(manifest));
    return dir;
  }

  beforeEach(async () => {
    builtinDir = await fs.mkdtemp(path.join(os.tmpdir(), "daintree-builtin-int-"));
  });

  afterEach(async () => {
    await fs.rm(builtinDir, { recursive: true, force: true });
  });

  it("loads contributions from both built-in and user directories into the real registries", async () => {
    await writeBuiltinPlugin("daintree.builtin-panels", {
      name: "daintree.builtin-panels",
      version: "1.0.0",
      contributes: {
        panels: [{ id: "main", name: "Main", iconId: "eye", color: "#abc" }],
      },
    });
    await writePlugin("acme.user-panels", {
      name: "acme.user-panels",
      version: "1.0.0",
      contributes: {
        panels: [{ id: "side", name: "Side", iconId: "box", color: "#def" }],
      },
    });

    const service = new PluginService(tmpDir, "0.0.0", { builtinPluginsRoot: builtinDir });
    await service.initialize();

    expect(getPanelKindConfig("daintree.builtin-panels.main")?.extensionId).toBe(
      "daintree.builtin-panels"
    );
    expect(getPanelKindConfig("acme.user-panels.side")?.extensionId).toBe("acme.user-panels");

    const plugins = service.listPlugins();
    expect(plugins.find((p) => p.manifest.name === "daintree.builtin-panels")?.isBuiltin).toBe(
      true
    );
    expect(plugins.find((p) => p.manifest.name === "acme.user-panels")?.isBuiltin).toBe(false);
  });

  it("does not register contributions for a disabled built-in", async () => {
    storeState.set("plugins", { disabled: ["daintree.disabled"] });
    await writeBuiltinPlugin("daintree.disabled", {
      name: "daintree.disabled",
      version: "1.0.0",
      contributes: {
        panels: [{ id: "x", name: "X", iconId: "eye", color: "#000" }],
        toolbarButtons: [{ id: "b", label: "B", iconId: "i", actionId: "daintree.disabled.act" }],
      },
    });

    const service = new PluginService(tmpDir, "0.0.0", { builtinPluginsRoot: builtinDir });
    await service.initialize();

    expect(getPanelKindConfig("daintree.disabled.x")).toBeUndefined();
    expect(getToolbarButtonConfig("plugin.daintree.disabled.b")).toBeUndefined();
    // The plugin is still listed (as disabled) so the Preferences toggle can
    // re-enable it — only its contributions are withheld.
    const listed = service.listPlugins();
    expect(listed).toHaveLength(1);
    expect(listed[0].manifest.name).toBe("daintree.disabled");
    expect(listed[0].disabled).toBe(true);
  });

  it("activates a built-in plugin's main entry through the standard lifecycle", async () => {
    const markerKey = makeMarkerKey();
    const pluginDir = await writeBuiltinPlugin("daintree.activate-test", {
      name: "daintree.activate-test",
      version: "1.0.0",
    });
    const mainFile = await writeMainFixture(pluginDir, markerKey);
    await fs.writeFile(
      path.join(pluginDir, "plugin.json"),
      JSON.stringify({
        name: "daintree.activate-test",
        version: "1.0.0",
        main: mainFile,
      })
    );

    const service = new PluginService(tmpDir, "0.0.0", { builtinPluginsRoot: builtinDir });
    await initializeAndActivate(service);

    expect(readMarker(markerKey)).toBe(1);
    expect(service.listPlugins()[0].isBuiltin).toBe(true);
  });

  it("rolls back imperative registrations when a built-in activate() throws (#10621)", async () => {
    const pluginDir = await writeBuiltinPlugin("daintree.rollback-test", {
      name: "daintree.rollback-test",
      version: "1.0.0",
    });
    const mainFile = `rollback-${randomUUID()}.mjs`;
    // activate() registers an imperative action AND a channel handler, then
    // throws. Without the rollback both would leak into the registries forever,
    // since a failed built-in never runs the full unloadPlugin cascade.
    await fs.writeFile(
      path.join(pluginDir, mainFile),
      `export function activate(host) {
  host.registerAction(
    {
      id: "ghost",
      title: "Ghost",
      description: "Should be rolled back",
      category: "Actions",
      kind: "command",
      danger: "safe",
    },
    async () => "x"
  );
  host.registerHandler("ghostChannel", async () => "y");
  throw new Error("activate boom after registration");
}
`
    );
    await fs.writeFile(
      path.join(pluginDir, "plugin.json"),
      JSON.stringify({
        name: "daintree.rollback-test",
        version: "1.0.0",
        main: mainFile,
      })
    );

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const service = new PluginService(tmpDir, "0.0.0", { builtinPluginsRoot: builtinDir });
      await initializeAndActivate(service);

      // The plugin's manifest stays loaded, but the action and handler registered
      // before the throw are rolled back — no ghost contribution survives.
      expect(service.hasPlugin("daintree.rollback-test")).toBe(true);
      expect(service.listPluginActions().map((a) => a.id)).not.toContain(
        "daintree.rollback-test.ghost"
      );
      expect(service.listPluginActions()).toEqual([]);
      // The channel handler registered before the throw was removed too, so a
      // dispatch finds nothing to run.
      await expect(
        service.dispatchHandler(
          "daintree.rollback-test",
          "ghostChannel",
          makeCtx("daintree.rollback-test"),
          []
        )
      ).rejects.toThrow();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("does not register contributions or run main for a disabled user plugin", async () => {
    const markerKey = makeMarkerKey();
    const pluginDir = await writePlugin("acme.disabled-user", {
      name: "acme.disabled-user",
      version: "1.0.0",
      contributes: {
        panels: [{ id: "p", name: "P", iconId: "eye", color: "#000" }],
        toolbarButtons: [{ id: "b", label: "B", iconId: "i", actionId: "acme.disabled-user.act" }],
      },
    });
    const mainFile = await writeMainFixture(pluginDir, markerKey);
    await fs.writeFile(
      path.join(pluginDir, "plugin.json"),
      JSON.stringify({
        name: "acme.disabled-user",
        version: "1.0.0",
        main: mainFile,
        contributes: {
          panels: [{ id: "p", name: "P", iconId: "eye", color: "#000" }],
          toolbarButtons: [
            { id: "b", label: "B", iconId: "i", actionId: "acme.disabled-user.act" },
          ],
        },
      })
    );
    storeState.set("plugins", { disabled: ["acme.disabled-user"] });

    const service = new PluginService(tmpDir, "0.0.0", { builtinPluginsRoot: builtinDir });
    await service.initialize();

    expect(readMarker(markerKey)).toBeUndefined();
    expect(getPanelKindConfig("acme.disabled-user.p")).toBeUndefined();
    expect(getToolbarButtonConfig("acme.disabled-user.b")).toBeUndefined();
    const listed = service.listPlugins();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ disabled: true, isBuiltin: false });
  });

  it("does not execute the main entry of a disabled built-in", async () => {
    const markerKey = makeMarkerKey();
    const pluginDir = await writeBuiltinPlugin("daintree.disabled-main", {
      name: "daintree.disabled-main",
      version: "1.0.0",
    });
    const mainFile = await writeMainFixture(pluginDir, markerKey);
    await fs.writeFile(
      path.join(pluginDir, "plugin.json"),
      JSON.stringify({
        name: "daintree.disabled-main",
        version: "1.0.0",
        main: mainFile,
      })
    );
    storeState.set("plugins", { disabled: ["daintree.disabled-main"] });

    const service = new PluginService(tmpDir, "0.0.0", { builtinPluginsRoot: builtinDir });
    await service.initialize();

    expect(readMarker(markerKey)).toBeUndefined();
    const listed = service.listPlugins();
    expect(listed).toHaveLength(1);
    expect(listed[0].manifest.name).toBe("daintree.disabled-main");
    expect(listed[0].disabled).toBe(true);
  });

  it("loads remaining built-ins and user plugins when one built-in has a malformed manifest", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const badDir = path.join(builtinDir, "broken");
      await fs.mkdir(badDir, { recursive: true });
      await fs.writeFile(path.join(badDir, "plugin.json"), "{not json");

      await writeBuiltinPlugin("daintree.good-builtin", {
        name: "daintree.good-builtin",
        version: "1.0.0",
        contributes: {
          panels: [{ id: "ok", name: "Ok", iconId: "i", color: "#abc" }],
        },
      });
      await writePlugin("acme.good-user", {
        name: "acme.good-user",
        version: "1.0.0",
      });

      const service = new PluginService(tmpDir, "0.0.0", { builtinPluginsRoot: builtinDir });
      await service.initialize();

      const names = service.listPlugins().map((p) => p.manifest.name);
      expect(names).toEqual(expect.arrayContaining(["daintree.good-builtin", "acme.good-user"]));
      expect(names).toHaveLength(2);
      expect(getPanelKindConfig("daintree.good-builtin.ok")).toBeDefined();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("PluginService integration — diagnostic logger", () => {
  async function loadWithLoggerActivate(
    pluginName: string,
    hostKey: string,
    activateBody: string
  ): Promise<PluginService> {
    globalMarkers.add(hostKey);
    const pluginDir = await writePlugin(pluginName, { name: pluginName, version: "1.2.3" });
    const mainFile = `logger-${randomUUID()}.mjs`;
    await fs.writeFile(
      path.join(pluginDir, mainFile),
      `export function activate(host) {\n  globalThis[${JSON.stringify(hostKey)}] = host;\n  ${activateBody}\n}\n`
    );
    await fs.writeFile(
      path.join(pluginDir, "plugin.json"),
      JSON.stringify({
        name: pluginName,
        version: "1.2.3",
        displayName: "Logger Plugin",
        main: mainFile,
      })
    );
    const service = new PluginService(tmpDir, "0.0.0");
    await service.initialize();
    // Activation is deferred and lazy by default (#10523) — the logger is wired
    // inside activate(), so trigger first-use activation explicitly here.
    await service.activatePlugin(pluginName);
    return service;
  }

  it("captures logger lines (level, message, folded fields) in the snapshot", async () => {
    const service = await loadWithLoggerActivate(
      "acme.logger",
      "__loggerHost1",
      `host.logger.info("hello");
       host.logger.warn("careful", { code: 42 });
       host.logger.error("boom");`
    );

    const entry = service
      .getDiagnosticsSnapshot()
      .plugins.find((p) => p.pluginId === "acme.logger");
    expect(entry).toBeDefined();
    expect(entry?.displayName).toBe("Logger Plugin");
    expect(entry?.version).toBe("1.2.3");
    expect(entry?.logLines.map((l) => ({ level: l.level, message: l.message }))).toEqual([
      { level: "info", message: "hello" },
      { level: "warn", message: 'careful {"code":42}' },
      { level: "error", message: "boom" },
    ]);
    expect(entry?.logLines.every((l) => typeof l.ts === "number")).toBe(true);
  });

  it("evicts oldest lines beyond the 500-entry cap (FIFO)", async () => {
    const service = await loadWithLoggerActivate(
      "acme.logger-cap",
      "__loggerHost2",
      `for (let i = 0; i < 600; i++) host.logger.info("line-" + i);`
    );

    const entry = service
      .getDiagnosticsSnapshot()
      .plugins.find((p) => p.pluginId === "acme.logger-cap");
    expect(entry?.logLines).toHaveLength(500);
    // Oldest 100 evicted: buffer holds line-100 .. line-599.
    expect(entry?.logLines[0]?.message).toBe("line-100");
    expect(entry?.logLines.at(-1)?.message).toBe("line-599");
  });

  it("truncates a single line longer than the per-line byte cap with an ellipsis", async () => {
    const service = await loadWithLoggerActivate(
      "acme.logger-long",
      "__loggerHost3",
      `host.logger.info("x".repeat(5000));`
    );

    const entry = service
      .getDiagnosticsSnapshot()
      .plugins.find((p) => p.pluginId === "acme.logger-long");
    const line = entry?.logLines[0]?.message ?? "";
    expect(line).toHaveLength(2048);
    expect(line.endsWith("…")).toBe(true);
  });

  it("truncates multi-byte glyph lines without producing a lone surrogate", async () => {
    const service = await loadWithLoggerActivate(
      "acme.logger-emoji",
      "__loggerHost5",
      `host.logger.info("😀".repeat(3000));`
    );

    const entry = service
      .getDiagnosticsSnapshot()
      .plugins.find((p) => p.pluginId === "acme.logger-emoji");
    const line = entry?.logLines[0]?.message ?? "";
    // A lone surrogate would make encodeURIComponent throw downstream.
    expect(() => encodeURIComponent(line)).not.toThrow();
    expect(line.endsWith("…")).toBe(true);
  });

  it("keeps per-plugin log buffers isolated", async () => {
    async function writeLoggerPlugin(pluginName: string, hostKey: string, activateBody: string) {
      globalMarkers.add(hostKey);
      const pluginDir = await writePlugin(pluginName, { name: pluginName, version: "1.2.3" });
      const mainFile = `logger-${randomUUID()}.mjs`;
      await fs.writeFile(
        path.join(pluginDir, mainFile),
        `export function activate(host) {\n  globalThis[${JSON.stringify(hostKey)}] = host;\n  ${activateBody}\n}\n`
      );
      await fs.writeFile(
        path.join(pluginDir, "plugin.json"),
        JSON.stringify({
          name: pluginName,
          version: "1.2.3",
          displayName: "Logger Plugin",
          main: mainFile,
        })
      );
    }

    await writeLoggerPlugin("acme.logger-a", "__loggerHost6a", `host.logger.info("from-a");`);
    await writeLoggerPlugin("acme.logger-b", "__loggerHost6b", `host.logger.info("from-b");`);

    const service = new PluginService(tmpDir, "0.0.0");
    await service.initialize();
    await service.activatePlugin("acme.logger-a");
    await service.activatePlugin("acme.logger-b");

    const snapshot = service.getDiagnosticsSnapshot();
    const a = snapshot.plugins.find((p) => p.pluginId === "acme.logger-a");
    const b = snapshot.plugins.find((p) => p.pluginId === "acme.logger-b");
    expect(a?.logLines.map((l) => l.message)).toEqual(["from-a"]);
    expect(b?.logLines.map((l) => l.message)).toEqual(["from-b"]);
  });

  it("logger writes are a silent no-op after the plugin unloads", async () => {
    const service = await loadWithLoggerActivate(
      "acme.logger-unload",
      "__loggerHost4",
      `host.logger.info("before-unload");`
    );
    const host = (globalThis as Record<string, unknown>).__loggerHost4 as {
      logger: { info: (m: string) => void };
    };

    service.unloadPlugin("acme.logger-unload");
    // The post-unload call must not throw and must not resurrect the buffer.
    expect(() => host.logger.info("after-unload")).not.toThrow();

    const entry = service
      .getDiagnosticsSnapshot()
      .plugins.find((p) => p.pluginId === "acme.logger-unload");
    expect(entry).toBeUndefined();
  });

  it("scrubs secrets from buffered lines and the console mirror (#10775)", async () => {
    // ghp_ + 36 sigil chars trips the github-pat pattern in secretScrubber.
    const token = `ghp_${"0123456789abcdefghijklmnopqrstuvwxyz"}`;
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const service = await loadWithLoggerActivate(
        "acme.logger-secret",
        "__loggerHost7",
        `host.logger.info("auth " + ${JSON.stringify(token)});`
      );

      const entry = service
        .getDiagnosticsSnapshot()
        .plugins.find((p) => p.pluginId === "acme.logger-secret");
      const message = entry?.logLines[0]?.message ?? "";
      // The buffer feeds shareable bug reports, so the raw token must be gone.
      expect(message).toContain("[REDACTED]");
      expect(message).not.toContain(token);

      // The console mirror consumes the same rendered string — also scrubbed.
      const mirrored = infoSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(mirrored).toContain("[REDACTED]");
      expect(mirrored).not.toContain(token);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("scrubs a secret straddling the truncation boundary (#10775)", async () => {
    // The token starts just before the codepoint cap. Scrub-before-truncate
    // redacts the whole token; truncate-first would leave a "ghp_…" fragment.
    const token = `ghp_${"0123456789abcdefghijklmnopqrstuvwxyz"}`;
    const service = await loadWithLoggerActivate(
      "acme.logger-straddle",
      "__loggerHost8",
      `host.logger.info("x".repeat(2040) + " " + ${JSON.stringify(token)});`
    );

    const entry = service
      .getDiagnosticsSnapshot()
      .plugins.find((p) => p.pluginId === "acme.logger-straddle");
    const message = entry?.logLines[0]?.message ?? "";
    expect(message).not.toContain(token);
    // No recognizable sigil fragment survives — not even the "ghp_" prefix.
    expect(message).not.toMatch(/ghp_[A-Za-z0-9_]/);
  });

  it("scrubs secrets folded in from structured fields (#10775)", async () => {
    const token = `ghp_${"0123456789abcdefghijklmnopqrstuvwxyz"}`;
    const service = await loadWithLoggerActivate(
      "acme.logger-fields",
      "__loggerHost9",
      `host.logger.info("request", { authorization: ${JSON.stringify(token)} });`
    );

    const entry = service
      .getDiagnosticsSnapshot()
      .plugins.find((p) => p.pluginId === "acme.logger-fields");
    const message = entry?.logLines[0]?.message ?? "";
    expect(message).toContain("[REDACTED]");
    expect(message).not.toContain(token);
  });

  it("scrubs the console mirror across all log levels (#10775)", async () => {
    const token = `ghp_${"0123456789abcdefghijklmnopqrstuvwxyz"}`;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const service = await loadWithLoggerActivate(
        "acme.logger-levels",
        "__loggerHost10",
        `host.logger.warn("w " + ${JSON.stringify(token)});
         host.logger.error("e " + ${JSON.stringify(token)});`
      );

      const entry = service
        .getDiagnosticsSnapshot()
        .plugins.find((p) => p.pluginId === "acme.logger-levels");
      expect(entry?.logLines.every((l) => !l.message.includes(token))).toBe(true);
      expect(entry?.logLines.every((l) => l.message.includes("[REDACTED]"))).toBe(true);

      for (const spy of [warnSpy, errorSpy]) {
        const mirrored = spy.mock.calls.map((c) => String(c[0])).join("\n");
        expect(mirrored).toContain("[REDACTED]");
        expect(mirrored).not.toContain(token);
      }
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});

describe("PluginService integration — stale temp dir sweep", () => {
  it("reaps crash-left staging dirs at initialize() but keeps real plugins", async () => {
    await fs.mkdir(path.join(tmpDir, ".install-tmp-x"), { recursive: true });
    await fs.writeFile(path.join(tmpDir, ".install-tmp-x", "leftover.txt"), "x");
    await fs.mkdir(path.join(tmpDir, ".update-check-y"), { recursive: true });
    await fs.mkdir(path.join(tmpDir, ".old-z"), { recursive: true });

    await writePlugin("acme.real-plugin", {
      name: "acme.real-plugin",
      version: "1.0.0",
      contributes: {
        panels: [{ id: "viewer", name: "Viewer", iconId: "eye", color: "#abc" }],
      },
    });

    const service = new PluginService(tmpDir, "0.0.0");
    await service.initialize();

    const remaining = await fs.readdir(tmpDir);
    expect(remaining).not.toContain(".install-tmp-x");
    expect(remaining).not.toContain(".update-check-y");
    expect(remaining).not.toContain(".old-z");
    expect(remaining).toContain("acme.real-plugin");

    expect(getPanelKindConfig("acme.real-plugin.viewer")).toMatchObject({
      id: "acme.real-plugin.viewer",
      extensionId: "acme.real-plugin",
    });
  });
});

describe("PluginService integration — recipe contributions (issue #11860)", () => {
  it("registers a manifest recipes entry, broadcasts it, and retracts it on unload", async () => {
    await writePlugin("acme.recipe-plugin", {
      name: "acme.recipe-plugin",
      version: "1.0.0",
      contributes: {
        recipes: [
          {
            id: "review",
            name: "Review loop",
            showInEmptyState: true,
            terminals: [
              { type: "terminal", command: "npm run test:watch" },
              { type: "dev-preview", devCommand: "npm run dev" },
            ],
          },
        ],
      },
    });

    const service = new PluginService(tmpDir, "0.0.0");
    await service.initialize();
    // Flush the coalesced microtask broadcast scheduled on load.
    await Promise.resolve();

    const registered = service.getPluginRecipes();
    expect(registered).toHaveLength(1);
    expect(registered[0]).toMatchObject({
      id: "acme.recipe-plugin.review",
      name: "Review loop",
      showInEmptyState: true,
      origin: { kind: "plugin", pluginId: "acme.recipe-plugin", contributionId: "review" },
    });
    expect(registered[0]?.terminals.map((t) => t.type)).toEqual(["terminal", "dev-preview"]);

    // The renderer only ever learns about plugin recipes through this channel,
    // so registering without broadcasting would leave the tier invisible.
    expect(vi.mocked(broadcastToRenderer)).toHaveBeenCalledWith("events:push", {
      name: "plugin:recipes-changed",
      payload: {
        recipes: [expect.objectContaining({ id: "acme.recipe-plugin.review" })],
        complete: false,
      },
    });

    vi.mocked(broadcastToRenderer).mockClear();
    service.unloadPlugin("acme.recipe-plugin");
    await Promise.resolve();

    expect(service.getPluginRecipes()).toEqual([]);
    // `complete: true` marks an authoritative post-unload snapshot the renderer
    // may replace wholesale against.
    expect(vi.mocked(broadcastToRenderer)).toHaveBeenCalledWith("events:push", {
      name: "plugin:recipes-changed",
      payload: { recipes: [], complete: true },
    });
  });

  it("admits a recipe terminal naming the same plugin's agent but not a foreign one", async () => {
    await writePlugin("acme.own-agent", {
      name: "acme.own-agent",
      version: "1.0.0",
      capabilities: ["agent:register"],
      contributes: {
        agents: [
          {
            id: "acme-runner",
            name: "Acme Runner",
            command: "acme-runner",
            iconId: "eye",
            color: "#00aaff",
          },
        ],
        recipes: [
          {
            id: "mixed",
            name: "Mixed",
            terminals: [
              { type: "acme-runner", initialPrompt: "go" },
              { type: "someone-elses-agent", initialPrompt: "go" },
            ],
          },
        ],
      },
    });

    const service = new PluginService(tmpDir, "0.0.0");
    await service.initialize();
    await Promise.resolve();

    const recipe = service.getPluginRecipes().find((r) => r.id === "acme.own-agent.mixed");
    expect(recipe?.terminals.map((t) => t.type)).toEqual(["acme-runner"]);
  });

  it("keeps a disabled plugin's recipe metadata across a restart", async () => {
    // Disable must never be destructive: the recipes retract, but the pins and
    // frecency the user built up have to be waiting when it comes back.
    const globalConfigDir = path.join(tmpDir, "global-config");
    await writePlugin("acme.keeps-meta", {
      name: "acme.keeps-meta",
      version: "1.0.0",
      contributes: {
        recipes: [
          { id: "pinned", name: "Pinned", terminals: [{ type: "terminal", command: "ls" }] },
        ],
      },
    });

    const first = new PluginService(tmpDir, "0.0.0", { globalConfigDir });
    await first.initialize();
    await first.recordPluginRecipeUse("acme.keeps-meta.pinned", 1234);
    await first.setEnabled("acme.keeps-meta", false);

    // Fresh service = a restart. The plugin is installed but disabled, so it
    // contributes no recipe set — reconciliation must read that as "unknown",
    // not "uninstalled".
    const second = new PluginService(tmpDir, "0.0.0", { globalConfigDir });
    await second.initialize();
    await second.setEnabled("acme.keeps-meta", true);
    await Promise.resolve();

    const restored = second.getPluginRecipes().find((r) => r.id === "acme.keeps-meta.pinned");
    expect(restored?.lastUsedAt).toBe(1234);
  });
});

describe("PluginService integration — tour contributions (#12773)", () => {
  it("registers a loaded plugin's tours under its authority, broadcasts them, and retracts them on unload", async () => {
    await writePlugin("acme.tour-plugin", {
      name: "acme.tour-plugin",
      version: "1.0.0",
      displayName: "Acme Tours",
      contributes: {
        tours: [
          {
            id: "welcome",
            title: "Welcome Tour",
            componentPath: "dist/tour.js",
            audioHosts: ["cdn.example.com"],
            chapters: [
              { id: "intro", duration: 4, audioUrl: "tours/intro.ogg", narrationHash: "3fa9c21e" },
              {
                id: "outro",
                duration: 3,
                audioUrl: "https://cdn.example.com/outro.ogg",
                narrationHash: "0b7d1c44",
              },
            ],
          },
        ],
      },
    });

    const service = new PluginService(tmpDir, "0.0.0");
    await service.initialize();
    await Promise.resolve();

    const [tour] = service.getPluginTours();
    expect(tour).toMatchObject({
      id: "acme.tour-plugin.welcome",
      pluginId: "acme.tour-plugin",
      pluginName: "Acme Tours",
    });
    // Every URL rides this load's opaque authority and view generation.
    const moduleUrl = new URL(tour!.moduleUrl);
    const authority = moduleUrl.hostname;
    expect(service.getPluginRootByAuthority(authority)).toBe(path.join(tmpDir, "acme.tour-plugin"));
    expect(moduleUrl.pathname).toMatch(/^\/__dtv-\d+\/dist\/tour\.js$/);
    expect(tour!.chapters[0]!.audioUrl).toMatch(/\/tours\/intro\.ogg$/);
    expect(tour!.chapters[1]!.audioUrl).toMatch(/\/__dta\/welcome\/outro$/);
    expect(service.getPluginTourRemoteAudio(authority, "welcome", "outro")?.url).toBe(
      "https://cdn.example.com/outro.ogg"
    );

    expect(vi.mocked(broadcastToRenderer)).toHaveBeenCalledWith("events:push", {
      name: "plugin:tours-changed",
      payload: { tours: [expect.objectContaining({ id: "acme.tour-plugin.welcome" })] },
    });

    vi.mocked(broadcastToRenderer).mockClear();
    service.unloadPlugin("acme.tour-plugin");
    await Promise.resolve();

    expect(service.getPluginTours()).toEqual([]);
    // The audio route dies with the authority.
    expect(service.getPluginTourRemoteAudio(authority, "welcome", "outro")).toBeUndefined();
    expect(vi.mocked(broadcastToRenderer)).toHaveBeenCalledWith("events:push", {
      name: "plugin:tours-changed",
      payload: { tours: [] },
    });
  });
});
