import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockWebContents = vi.hoisted(() => ({
  toggleDevTools: vi.fn(),
  isDevToolsOpened: vi.fn(() => false),
  openDevTools: vi.fn(),
  closeDevTools: vi.fn(),
  reload: vi.fn(),
  reloadIgnoringCache: vi.fn(),
  setZoomLevel: vi.fn(),
  getZoomLevel: vi.fn(() => 1.0),
  isDestroyed: vi.fn(() => false),
  send: vi.fn(),
  isLoadingMainFrame: vi.fn(() => false),
  once: vi.fn(),
  undo: vi.fn(),
  redo: vi.fn(),
  cut: vi.fn(),
  copy: vi.fn(),
  paste: vi.fn(),
  selectAll: vi.fn(),
}));

const mockFocusedWebContents = vi.hoisted(() => ({
  undo: vi.fn(),
  redo: vi.fn(),
  cut: vi.fn(),
  copy: vi.fn(),
  paste: vi.fn(),
  selectAll: vi.fn(),
  isDestroyed: vi.fn(() => false),
}));

const mockBrowserWindow = vi.hoisted(() => ({
  isDestroyed: vi.fn(() => false),
  getTitle: vi.fn(() => "Daintree"),
  id: 1,
}));

// setAboutPanelOptions runs once at menu.ts import time (module scope), before
// any beforeEach vi.clearAllMocks() can wipe the mock's call history — so
// capture the argument in a hoisted holder that survives the reset.
const aboutPanelCapture = vi.hoisted(() => ({
  options: undefined as Electron.AboutPanelOptionsOptions | undefined,
}));

let capturedTemplate: Electron.MenuItemConstructorOptions[] = [];

const menuItemRegistry = vi.hoisted(() => new Map<string, { label: string; enabled: boolean }>());
// Each build is a menu of its own and the application menu is whichever one
// setApplicationMenu last installed, as in Electron: menu.ts skips a build only
// while the menu it installed is still the application menu.
const applicationMenu = vi.hoisted(() => ({
  installed: null as { getMenuItemById: (id: string) => unknown } | null,
  // Its own items: a later build's never show through a menu built before it.
  create: () => {
    const items = new Map(menuItemRegistry);
    return { getMenuItemById: (id: string) => items.get(id) ?? null };
  },
}));

const pasteClipboard = vi.hoisted(() => vi.fn());
vi.mock("../services/clipboardPreflight.js", () => ({ pasteClipboard }));

vi.mock("electron", () => ({
  Menu: {
    buildFromTemplate: vi.fn((template: Electron.MenuItemConstructorOptions[]) => {
      capturedTemplate = template;
      menuItemRegistry.clear();
      const collect = (items: Electron.MenuItemConstructorOptions[]): void => {
        for (const item of items) {
          if (item.id && typeof item.label === "string") {
            menuItemRegistry.set(item.id, {
              label: item.label,
              enabled: item.enabled ?? true,
            });
          }
          if (Array.isArray(item.submenu)) {
            collect(item.submenu as Electron.MenuItemConstructorOptions[]);
          }
        }
      };
      collect(template);
      return applicationMenu.create();
    }),
    setApplicationMenu: vi.fn((menu: { getMenuItemById: (id: string) => unknown } | null) => {
      applicationMenu.installed = menu;
    }),
    getApplicationMenu: vi.fn(() => applicationMenu.installed),
    sendActionToFirstResponder: vi.fn(),
  },
  dialog: {
    showOpenDialog: vi.fn(),
    // Default to the Cancel index. A failed open now offers a recovery action
    // at index 0, so defaulting to 0 would silently fire removals and reopens
    // inside tests that only mean to assert the dialog appeared.
    showMessageBox: vi.fn(() => Promise.resolve({ response: 1, checkboxChecked: false })),
  },
  BrowserWindow: vi.fn(),
  shell: { openExternal: vi.fn() },
  app: {
    isPackaged: false,
    getVersion: vi.fn(() => "1.0.0"),
    setAboutPanelOptions: vi.fn((options: Electron.AboutPanelOptionsOptions) => {
      aboutPanelCapture.options = options;
    }),
    setPath: vi.fn(),
    getPath: vi.fn(() => "/mock/path"),
    on: vi.fn(),
    removeListener: vi.fn(),
    commandLine: {
      appendSwitch: vi.fn(),
      appendArgument: vi.fn(),
    },
  },
  webContents: {
    getFocusedWebContents: vi.fn(() => mockFocusedWebContents),
  },
}));

const projectStoreMock = vi.hoisted(() => ({
  getAllProjects: vi.fn<
    () => Array<{ id: string; name: string; path: string; emoji: string; lastOpened: number }>
  >(() => []),
  getCurrentProjectId: vi.fn<() => string | null>(() => null),
  addProject: vi.fn<(path: string) => Promise<{ id: string; path: string }>>(),
  setCurrentProject: vi.fn<(id: string) => Promise<void>>(async () => {}),
  getProjectById: vi.fn<(id: string) => { id: string; path: string; status?: string } | null>(
    () => null
  ),
  getProjectByPath: vi.fn<(path: string) => Promise<{ id: string; path: string } | null>>(
    async () => null
  ),
}));

vi.mock("../services/ProjectStore.js", () => ({
  projectStore: projectStoreMock,
}));

const removeProjectWithCleanupMock = vi.hoisted(() =>
  vi.fn<(projectId: string, deps: unknown) => Promise<void>>(async () => {})
);

vi.mock("../ipc/handlers/projectCrud/crud.js", () => ({
  removeProjectWithCleanup: removeProjectWithCleanupMock,
}));

vi.mock("../ipc/projectSwitchBroadcast.js", () => ({
  broadcastProjectSwitchUpdates: vi.fn(),
}));

vi.mock("../window/portDistribution.js", () => ({
  distributePortsToView: vi.fn(),
}));

vi.mock("../ipc/channels.js", () => ({
  CHANNELS: {
    MENU_ACTION: "menu-action",
    PROJECT_OPEN_GIT_INIT_DIALOG: "project:open-git-init-dialog",
    NOTIFICATION_SHOW_TOAST: "notification:show-toast",
    PROJECT_ON_SWITCH: "project:on-switch",
  },
}));

const statusTimingMock = vi.hoisted(() => ({
  begin: vi.fn((_switchId: string, _projectId: string, _windowId: number, requestedAt: number) => {
    return requestedAt + 15_000;
  }),
  hostReady: vi.fn(),
  fail: vi.fn(),
  complete: vi.fn(),
}));

vi.mock("../services/ProjectSwitchStatusTiming.js", () => ({
  STATUS_TIMING_DEADLINE_MS: 15_000,
  STATUS_TIMING_REPORT_GRACE_MS: 5_000,
  projectSwitchStatusTiming: statusTimingMock,
}));

vi.mock("../../shared/config/agentRegistry.js", () => ({
  AGENT_REGISTRY: {},
  getEffectiveRegistry: vi.fn(() => ({})),
}));

const keybindingOverrides = vi.hoisted(() => ({ current: {} as Record<string, string[]> }));
vi.mock("../services/keybindingOverridesStore.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/keybindingOverridesStore.js")>()),
  getValidatedOverrides: () => ({ ...keybindingOverrides.current }),
}));

vi.mock("../services/CliAvailabilityService.js", () => ({}));
vi.mock("../services/CliInstallService.js", () => ({}));
const finderQuickActionInstallMock = vi.hoisted(() => vi.fn<() => Promise<string>>());
const finderQuickActionRemoveMock = vi.hoisted(() =>
  vi.fn<() => Promise<{ removed: boolean; path: string }>>()
);
vi.mock("../services/FinderQuickActionService.js", () => ({
  install: finderQuickActionInstallMock,
  remove: finderQuickActionRemoveMock,
}));
vi.mock("../window/windowServices.js", () => ({
  getPtyClient: vi.fn(),
  getWorkspaceClientRef: vi.fn(),
  getWorktreePortBrokerRef: vi.fn(),
}));

const openFolderInNewWindowMock = vi.hoisted(() =>
  vi.fn<(dirPath: string, initiatingWindowId: number | null) => Promise<unknown>>(async () => ({
    kind: "created",
    windowId: 2,
  }))
);
vi.mock("../window/newWindowOpen.js", () => ({
  openFolderInNewWindow: openFolderInNewWindowMock,
}));

const windowRefMock = vi.hoisted(() => ({
  getWindowRegistry: vi.fn<() => unknown>(() => null),
  getProjectViewManager: vi.fn<() => unknown>(() => null),
}));

vi.mock("../window/windowRef.js", () => windowRefMock);

const toggleWindowFullscreenMock = vi.hoisted(() => vi.fn<(win: unknown) => boolean>(() => true));
vi.mock("../window/fullscreen.js", () => ({
  toggleWindowFullscreen: toggleWindowFullscreenMock,
}));

const linuxIconPathMock = vi.hoisted(() => vi.fn<() => string | undefined>(() => undefined));
vi.mock("../window/linuxWindowIcon.js", () => ({ getLinuxAppIconPath: linuxIconPathMock }));

const autoUpdaterServiceMock = vi.hoisted(() => {
  let menuState: "idle" | "checking" | "ready" | "waiting" = "idle";
  return {
    checkForUpdatesManually: vi.fn(),
    confirmAndQuitAndInstall: vi.fn(),
    getMenuState: vi.fn(() => menuState),
    onMenuStateChange: vi.fn(() => vi.fn()),
    __setMenuState: (state: "idle" | "checking" | "ready" | "waiting") => {
      menuState = state;
    },
  };
});

vi.mock("../services/AutoUpdaterService.js", () => ({
  autoUpdaterService: autoUpdaterServiceMock,
}));

// menu.ts wires update-menu state through the deferred-loaded serviceRef, not
// a static AutoUpdaterService import. Return the mock so wiring stays
// synchronous in tests (mirrors the post-deferred-task state at runtime).
vi.mock("../window/serviceRefs.js", () => ({
  getAutoUpdaterServiceRef: vi.fn(() => autoUpdaterServiceMock),
}));

vi.mock("../services/pluginMenuRegistry.js", () => ({
  getPluginMenuItems: vi.fn(() => []),
}));

vi.mock("../services/plugin/PluginTourRegistry.js", () => ({
  getPluginTours: vi.fn(() => []),
}));

// The real selector narrows by project ownership; the menu tests drive that
// through `getPluginToursForProjectMock` and default to the visibility filter.
const getPluginToursForProjectMock = vi.hoisted(() => vi.fn());
vi.mock("../services/plugin/PluginContributionBroadcaster.js", () => ({
  getPluginToursForProject: getPluginToursForProjectMock,
}));

const getAppWebContentsMock = vi.hoisted(() =>
  vi.fn((_win: { id: number }): unknown => mockWebContents)
);

const getProjectForWebContentsMock = vi.hoisted(() => vi.fn((_id: number): string | null => null));

vi.mock("../window/webContentsRegistry.js", () => ({
  getAppWebContents: getAppWebContentsMock,
  getProjectForWebContents: getProjectForWebContentsMock,
}));

// The cold-open gate's live kernel probe (#13530), mocked so a run on a Mac
// never spawns sysctl or depends on how loaded the machine is.
const checkKernelPressureCriticalMock = vi.hoisted(() => vi.fn(async () => false));
vi.mock("../services/SystemMemoryPressureMonitor.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/SystemMemoryPressureMonitor.js")>()),
  checkKernelPressureCritical: checkKernelPressureCriticalMock,
}));

const isPluginVisibleInProjectMock = vi.hoisted(() =>
  vi.fn((_pluginId: string, _projectId: string | null) => true)
);
vi.mock("../services/plugin/projectPluginVisibility.js", () => ({
  isPluginVisibleInProject: isPluginVisibleInProjectMock,
}));

const isWindowsStoreBuildMock = vi.hoisted(() => vi.fn(() => true));
// Keep the real build-channel helpers (getBuildChannel/getBuildChannelLabel)
// so the module-load About-panel wiring is exercised for real; only override
// the Windows Store detection the update-menu tests need to drive.
vi.mock("../../shared/config/distribution.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../shared/config/distribution.js")>()),
  isWindowsStoreBuild: isWindowsStoreBuildMock,
}));

import {
  createApplicationMenu,
  handleDirectoryOpen,
  buildAboutPanelOptions,
  rebuildApplicationMenuIfStale,
} from "../menu.js";
import {
  getProjectHistory,
  disposeProjectHistory,
  resetProjectHistory,
} from "../services/ProjectHistoryService.js";
import { getBuildChannelLabel } from "../../shared/config/distribution.js";
import { getPluginMenuItems } from "../services/pluginMenuRegistry.js";
import { getPluginTours } from "../services/plugin/PluginTourRegistry.js";
import { getEffectiveRegistry } from "../../shared/config/agentRegistry.js";
import { isPluginVisibleInProject } from "../services/plugin/projectPluginVisibility.js";
import { BrowserWindow, webContents, app, Menu, dialog } from "electron";
import { markProjectlessView } from "../window/projectlessViews.js";
import { CHANNELS } from "../ipc/channels.js";
import { getWorkspaceClientRef } from "../window/windowServices.js";
import { AppError } from "../utils/errorTypes.js";
import { cachedViewBusy } from "../window/cachedViewBusy.js";
import { registerRemoteService } from "../remote/runtime.js";
import { resetUndoMenuStateForTests, setUndoCloseState } from "../undoMenuState.js";

beforeEach(() => {
  // Every test starts in an app with no menu installed yet.
  applicationMenu.installed = null;
  getPluginToursForProjectMock.mockImplementation((projectId: string | null) =>
    getPluginTours().filter((t) => isPluginVisibleInProject(t.pluginId, projectId))
  );
});

function findMenuItem(
  template: Electron.MenuItemConstructorOptions[],
  menuLabel: string,
  itemLabel: string
): Electron.MenuItemConstructorOptions | undefined {
  const menu = template.find((m) => m.label === menuLabel);
  if (!menu || !Array.isArray(menu.submenu)) return undefined;
  return (menu.submenu as Electron.MenuItemConstructorOptions[]).find((i) => i.label === itemLabel);
}

/** Every item in the template, submenus included, so a chord can be searched for. */
function flattenMenuItems(
  template: readonly Electron.MenuItemConstructorOptions[]
): Electron.MenuItemConstructorOptions[] {
  return template.flatMap((item) => [
    item,
    ...(Array.isArray(item.submenu)
      ? flattenMenuItems(item.submenu as Electron.MenuItemConstructorOptions[])
      : []),
  ]);
}

describe("About panel build channel (#11121)", () => {
  it("wires setAboutPanelOptions at import with the real running version", () => {
    // Captured at module import: app.getVersion() is mocked to "1.0.0", proving
    // the About options are actually applied (not dead code) and the raw
    // version flows through as applicationVersion.
    expect(aboutPanelCapture.options).toBeDefined();
    expect(aboutPanelCapture.options?.applicationVersion).toBe("1.0.0");
    expect(aboutPanelCapture.options?.version).toBe("");
  });

  describe("buildAboutPanelOptions", () => {
    it("passes the raw version through and leaves the build-version slot blank for stable builds", () => {
      const options = buildAboutPanelOptions("1.0.0");
      expect(options.applicationVersion).toBe("1.0.0");
      // Stable → no channel label → empty slot (no more hardcoded "Beta").
      expect(options.version).toBe("");
    });

    it("surfaces the channel label in the build-version slot for prerelease builds", () => {
      // Compare against the shared helper rather than duplicating label strings.
      for (const version of [
        "0.25.0-nightly.20260713120000.abc1234",
        "1.0.0-beta.1",
        "1.0.0-rc.2",
      ]) {
        const options = buildAboutPanelOptions(version);
        expect(options.applicationVersion).toBe(version);
        expect(options.version).toBe(getBuildChannelLabel(version));
        expect(options.version).toBeTruthy();
      }
    });

    it("gives the dialog the app icon where one is shipped as a file (Linux)", () => {
      linuxIconPathMock.mockReturnValueOnce("/opt/Daintree/resources/icon.png");
      expect(buildAboutPanelOptions("1.0.0").iconPath).toBe("/opt/Daintree/resources/icon.png");

      linuxIconPathMock.mockReturnValueOnce(undefined);
      expect(buildAboutPanelOptions("1.0.0")).not.toHaveProperty("iconPath");
    });
  });
});

describe("createApplicationMenu", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedTemplate = [];
    mockWebContents.getZoomLevel.mockReturnValue(1.0);
    mockWebContents.isDevToolsOpened.mockReturnValue(false);
    createApplicationMenu(mockBrowserWindow as unknown as Electron.BrowserWindow);
  });

  describe("zoom items target getAppWebContents", () => {
    it("Actual Size resets zoom to 0", () => {
      const item = findMenuItem(capturedTemplate, "View", "Actual Size");
      expect(item).toBeDefined();
      expect(item!.accelerator).toBe("CommandOrControl+0");
      item!.click!(
        {} as Electron.MenuItem,
        mockBrowserWindow as unknown as Electron.BaseWindow,
        {} as Electron.KeyboardEvent
      );
      expect(mockWebContents.setZoomLevel).toHaveBeenCalledWith(0);
    });

    it("Zoom In increments zoom by 0.5", () => {
      const item = findMenuItem(capturedTemplate, "View", "Zoom In");
      expect(item).toBeDefined();
      expect(item!.accelerator).toBe("CommandOrControl+=");
      item!.click!(
        {} as Electron.MenuItem,
        mockBrowserWindow as unknown as Electron.BaseWindow,
        {} as Electron.KeyboardEvent
      );
      expect(mockWebContents.setZoomLevel).toHaveBeenCalledWith(1.5);
    });

    it("Zoom Out decrements zoom by 0.5", () => {
      const item = findMenuItem(capturedTemplate, "View", "Zoom Out");
      expect(item).toBeDefined();
      expect(item!.accelerator).toBe("CommandOrControl+-");
      item!.click!(
        {} as Electron.MenuItem,
        mockBrowserWindow as unknown as Electron.BaseWindow,
        {} as Electron.KeyboardEvent
      );
      expect(mockWebContents.setZoomLevel).toHaveBeenCalledWith(0.5);
    });
  });

  describe("toggleDevTools targets getAppWebContents", () => {
    it("opens devtools in detach mode when closed", () => {
      mockWebContents.isDevToolsOpened.mockReturnValue(false);
      const item = findMenuItem(capturedTemplate, "View", "Toggle Developer Tools");
      expect(item).toBeDefined();
      // No accelerator: `Alt+CommandOrControl+I` belongs to the renderer's
      // `pilot.openProject` binding now, and a native menu accelerator eats the
      // keydown before the renderer ever sees it — a dev-only one here would
      // leave that shortcut working in the shipped app and dead on every
      // machine that develops or tests it (#11950).
      expect(item!.accelerator).toBeUndefined();
      // The invariant, not just this item's property: no menu item anywhere may
      // claim the chord, or the same collision comes back under another label.
      const flattened = flattenMenuItems(capturedTemplate);
      // Proof the walk actually reached into the submenus — an empty result
      // below would otherwise be true of a recursion that found nothing.
      expect(flattened).toContain(item);
      expect(flattened.filter((entry) => entry.accelerator === "Alt+CommandOrControl+I")).toEqual(
        []
      );
      item!.click!(
        {} as Electron.MenuItem,
        mockBrowserWindow as unknown as Electron.BaseWindow,
        {} as Electron.KeyboardEvent
      );
      expect(mockWebContents.openDevTools).toHaveBeenCalledWith({ mode: "detach" });
      expect(mockWebContents.closeDevTools).not.toHaveBeenCalled();
    });

    it("closes devtools when already open", () => {
      mockWebContents.isDevToolsOpened.mockReturnValue(true);
      const item = findMenuItem(capturedTemplate, "View", "Toggle Developer Tools");
      item!.click!(
        {} as Electron.MenuItem,
        mockBrowserWindow as unknown as Electron.BaseWindow,
        {} as Electron.KeyboardEvent
      );
      expect(mockWebContents.closeDevTools).toHaveBeenCalled();
      expect(mockWebContents.openDevTools).not.toHaveBeenCalled();
    });
  });

  describe("edit commands route to focused webContents", () => {
    const editItems = [
      { label: "Undo", method: "undo", accelerator: "CommandOrControl+Z" },
      { label: "Redo", method: "redo", accelerator: "CommandOrControl+Shift+Z" },
      { label: "Cut", method: "cut", accelerator: "CommandOrControl+X" },
      { label: "Copy", method: "copy", accelerator: "CommandOrControl+C" },
      { label: "Paste", method: "paste", accelerator: "CommandOrControl+V" },
      { label: "Select All", method: "selectAll", accelerator: "CommandOrControl+A" },
    ] as const;

    for (const { label, method, accelerator } of editItems) {
      it(`${label} calls ${method} on focused webContents`, () => {
        const item = findMenuItem(capturedTemplate, "Edit", label);
        expect(item).toBeDefined();
        expect(item!.accelerator).toBe(accelerator);
        item!.click!(
          {} as Electron.MenuItem,
          mockBrowserWindow as unknown as Electron.BaseWindow,
          {} as Electron.KeyboardEvent
        );
        if (method === "paste") {
          // Never straight to Chromium, which would wait on another device (#18590).
          expect(pasteClipboard).toHaveBeenCalledExactlyOnceWith(mockFocusedWebContents);
          expect(mockFocusedWebContents.paste).not.toHaveBeenCalled();
        } else {
          expect(mockFocusedWebContents[method]).toHaveBeenCalled();
        }
      });
    }

    it("no-ops when getFocusedWebContents returns null", () => {
      vi.mocked(webContents.getFocusedWebContents).mockReturnValueOnce(null as never);
      const item = findMenuItem(capturedTemplate, "Edit", "Copy");
      expect(() => {
        item!.click!(
          {} as Electron.MenuItem,
          mockBrowserWindow as unknown as Electron.BaseWindow,
          {} as Electron.KeyboardEvent
        );
      }).not.toThrow();
      expect(mockFocusedWebContents.copy).not.toHaveBeenCalled();
    });
  });

  describe("File menu Clone Repository item", () => {
    it("has a Clone Repository... item that sends clone-repo action", () => {
      const item = findMenuItem(capturedTemplate, "File", "Clone Repository…");
      expect(item).toBeDefined();
      item!.click!(
        {} as Electron.MenuItem,
        mockBrowserWindow as unknown as Electron.BaseWindow,
        {} as Electron.KeyboardEvent
      );
      expect(mockWebContents.send).toHaveBeenCalledWith("menu-action", {
        actionId: "project.cloneRepo",
        args: undefined,
      });
    });
  });

  describe("File menu project-gated items", () => {
    afterEach(() => {
      // mockReturnValue survives vi.clearAllMocks(), so restore the defaults or an
      // active project leaks into every later test in this file.
      projectStoreMock.getCurrentProjectId.mockReturnValue(null);
      projectStoreMock.getProjectById.mockReturnValue(null);
    });

    // No window registry in this suite, so the menu resolver falls back to the
    // global pointer — but it still validates the row, so the project must exist.
    function rebuildWithProject(projectId: string | null): void {
      projectStoreMock.getCurrentProjectId.mockReturnValue(projectId);
      projectStoreMock.getProjectById.mockImplementation((id) =>
        projectId !== null && id === projectId
          ? { id: projectId, path: `/tmp/${projectId}`, status: "active" }
          : null
      );
      // A fresh build each time, so there is a template to read even when the
      // menu would not have changed.
      applicationMenu.installed = null;
      createApplicationMenu(mockBrowserWindow as unknown as Electron.BrowserWindow);
    }

    function fileItem(label: string): Electron.MenuItemConstructorOptions {
      const item = findMenuItem(capturedTemplate, "File", label);
      expect(item).toBeDefined();
      return item!;
    }

    it("sends the project-settings action, not the app-settings one", () => {
      rebuildWithProject("project-1");
      fileItem("Project Settings…").click!(
        {} as Electron.MenuItem,
        mockBrowserWindow as unknown as Electron.BaseWindow,
        {} as Electron.KeyboardEvent
      );
      expect(mockWebContents.send).toHaveBeenCalledWith("menu-action", {
        actionId: "project.settings.open",
        args: undefined,
      });
    });

    it("enables both project items only while a project is open", () => {
      rebuildWithProject("project-1");
      expect(fileItem("Project Settings…").enabled).toBe(true);
      expect(fileItem("Close Project").enabled).toBe(true);

      rebuildWithProject(null);
      expect(fileItem("Project Settings…").enabled).toBe(false);
      expect(fileItem("Close Project").enabled).toBe(false);
    });

    it("disables both items when the pointed-at project row is closed", () => {
      // The pointer can outlive the open project: the row's status is what
      // decides, not the id's presence.
      projectStoreMock.getCurrentProjectId.mockReturnValue("project-1");
      projectStoreMock.getProjectById.mockReturnValue({
        id: "project-1",
        path: "/tmp/project-1",
        status: "closed",
      });
      createApplicationMenu(mockBrowserWindow as unknown as Electron.BrowserWindow);

      expect(fileItem("Project Settings…").enabled).toBe(false);
      expect(fileItem("Close Project").enabled).toBe(false);
    });

    it("gives both items stable ids so the live refresh can address them", () => {
      rebuildWithProject("project-1");
      expect(fileItem("Project Settings…").id).toBe("file-project-settings");
      expect(fileItem("Close Project").id).toBe("file-close-project");
    });

    it("resolves the gate from repaired project rows, not a pre-repair snapshot", () => {
      vi.clearAllMocks();
      rebuildWithProject("project-1");

      // Building Open Recent calls getAllProjects(), which repairs stale status
      // rows as a side effect (a "closed" row that is still the current pointer
      // is promoted back to "active"). Resolving the gate first would snapshot
      // pre-repair rows and install a template the repair contradicts.
      expect(projectStoreMock.getAllProjects.mock.invocationCallOrder[0]).toBeLessThan(
        projectStoreMock.getCurrentProjectId.mock.invocationCallOrder[0]
      );
    });
  });

  describe("View menu Toggle Full Screen item", () => {
    it("delegates to the shared platform-aware fullscreen helper", () => {
      const item = findMenuItem(capturedTemplate, "View", "Toggle Full Screen");
      expect(item).toBeDefined();
      item!.click!(
        {} as Electron.MenuItem,
        mockBrowserWindow as unknown as Electron.BaseWindow,
        {} as Electron.KeyboardEvent
      );
      expect(toggleWindowFullscreenMock).toHaveBeenCalledWith(mockBrowserWindow);
    });
  });

  describe("zoom items fallback to mainWindow when browserWindow is undefined", () => {
    it("Zoom In still works via mainWindow fallback", () => {
      mockWebContents.setZoomLevel.mockClear();
      const item = findMenuItem(capturedTemplate, "View", "Zoom In");
      item!.click!({} as Electron.MenuItem, undefined, {} as Electron.KeyboardEvent);
      expect(mockWebContents.setZoomLevel).toHaveBeenCalledWith(1.5);
    });
  });
});

describe("a menu command with a window that holds no project focused", () => {
  const canopyView = { id: 701, once: vi.fn() };
  const canopyWindow = Object.assign(Object.create(BrowserWindow.prototype), {
    id: 70,
    isDestroyed: () => false,
  }) as Electron.BrowserWindow;

  beforeEach(() => {
    vi.clearAllMocks();
    capturedTemplate = [];
    markProjectlessView(canopyView as never, canopyWindow);
  });

  afterEach(() => {
    windowRefMock.getWindowRegistry.mockReturnValue(null);
    canopyView.once.mock.calls.find(([event]) => event === "destroyed")?.[1]();
  });

  function closeProject(): void {
    createApplicationMenu(mockBrowserWindow as unknown as Electron.BrowserWindow);
    getAppWebContentsMock.mockClear();
    const item = findMenuItem(capturedTemplate, "File", "Close Project");
    item!.click!({} as Electron.MenuItem, canopyWindow, {} as Electron.KeyboardEvent);
  }

  it("goes to the project window last used, which comes forward", () => {
    const projectWindow = { id: 2, isDestroyed: () => false, show: vi.fn() };
    windowRefMock.getWindowRegistry.mockReturnValue({
      getPrimary: () => ({ browserWindow: projectWindow, services: {} }),
      getByWindowId: () => undefined,
      all: () => [],
    });

    closeProject();

    expect(getAppWebContentsMock).toHaveBeenCalledWith(projectWindow);
    expect(getAppWebContentsMock).not.toHaveBeenCalledWith(canopyWindow);
    expect(projectWindow.show).toHaveBeenCalledTimes(1);
  });

  it("goes nowhere once no project window is left", () => {
    const destroyed = { id: 3, isDestroyed: () => true, show: vi.fn() };
    windowRefMock.getWindowRegistry.mockReturnValue({
      getPrimary: () => ({ browserWindow: destroyed, services: {} }),
      getByWindowId: () => undefined,
      all: () => [],
    });

    closeProject();

    expect(getAppWebContentsMock).not.toHaveBeenCalled();
    expect(destroyed.show).not.toHaveBeenCalled();
  });
});

describe("File menu layout (#12473)", () => {
  const originalPlatform = process.platform;

  beforeEach(() => {
    vi.clearAllMocks();
    capturedTemplate = [];
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    // mockReturnValue survives vi.clearAllMocks(), so restore the defaults.
    vi.mocked(getPluginMenuItems).mockReturnValue([]);
    windowRefMock.getWindowRegistry.mockReturnValue(null);
    projectStoreMock.getAllProjects.mockReturnValue([]);
  });

  function buildFileMenu(platform: NodeJS.Platform): Electron.MenuItemConstructorOptions[] {
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
    // A fresh build each time, so there is a template to read even when the
    // menu would not have changed.
    applicationMenu.installed = null;
    createApplicationMenu(mockBrowserWindow as unknown as Electron.BrowserWindow);
    const fileMenu = capturedTemplate.find((m) => m.label === "File");
    expect(fileMenu).toBeDefined();
    return fileMenu!.submenu as Electron.MenuItemConstructorOptions[];
  }

  /** Labels in order with each separator as "---", so the grouping is part of the assertion. */
  function layout(items: Electron.MenuItemConstructorOptions[]): string[] {
    return items.map((i) => (i.type === "separator" ? "---" : String(i.label)));
  }

  function item(items: Electron.MenuItemConstructorOptions[], label: string) {
    const found = items.find((i) => i.label === label);
    expect(found).toBeDefined();
    return found!;
  }

  it("on macOS groups getting a project open, the open project, the window, then closing", () => {
    expect(layout(buildFileMenu("darwin"))).toEqual([
      "Open Project…",
      "Open Project in New Window…",
      "Open Recent",
      "Clone Repository…",
      "---",
      "New Worktree…",
      "Project Settings…",
      "---",
      "New Window",
      "---",
      "Close Project",
      "Close Window",
    ]);
  });

  it.each(["win32", "linux"] as const)(
    "on %s puts app Settings in its own group and keeps Exit last",
    (platform) => {
      expect(layout(buildFileMenu(platform))).toEqual([
        "Open Project…",
        "Open Project in New Window…",
        "Open Recent",
        "Clone Repository…",
        "---",
        "New Worktree…",
        "Project Settings…",
        "---",
        "New Window",
        "---",
        "Settings…",
        "Plugin Manager…",
        "---",
        "Close Project",
        "Close Window",
        "---",
        "Exit",
      ]);
    }
  );

  const NON_MAC_WITH_PLUGIN = [
    "Open Project…",
    "Open Project in New Window…",
    "Open Recent",
    "Clone Repository…",
    "---",
    "New Worktree…",
    "Project Settings…",
    "---",
    "New Window",
    "---",
    "Settings…",
    "Plugin Manager…",
    "---",
    "Acme Export…",
    "---",
    "Close Project",
    "Close Window",
    "---",
    "Exit",
  ];

  it.each([
    [
      "darwin",
      [
        "Open Project…",
        "Open Project in New Window…",
        "Open Recent",
        "Clone Repository…",
        "---",
        "New Worktree…",
        "Project Settings…",
        "---",
        "New Window",
        "---",
        "Acme Export…",
        "---",
        "Close Project",
        "Close Window",
      ],
    ],
    ["win32", NON_MAC_WITH_PLUGIN],
    ["linux", NON_MAC_WITH_PLUGIN],
  ] as const)(
    "on %s gives plugin File items their own group ahead of the close group",
    (platform, expected) => {
      vi.mocked(getPluginMenuItems).mockReturnValue([
        {
          pluginId: "acme",
          item: { label: "Acme Export…", actionId: "app.settings", location: "file" },
        },
        {
          pluginId: "acme",
          item: { label: "Acme Panel", actionId: "app.settings", location: "view" },
        },
      ]);

      expect(layout(buildFileMenu(platform))).toEqual(expected);
    }
  );

  it("keeps Cmd+O on the item that opens the folder picker", async () => {
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: true, filePaths: [] });
    const cmdO = buildFileMenu("darwin").filter((i) => i.accelerator === "CommandOrControl+O");
    expect(cmdO.map((i) => i.label)).toEqual(["Open Project…"]);

    await cmdO[0].click!({} as Electron.MenuItem, undefined, {} as Electron.KeyboardEvent);

    expect(dialog.showOpenDialog).toHaveBeenCalledWith(
      mockBrowserWindow,
      expect.objectContaining({ title: "Open Folder" })
    );
  });

  it("opens the folder picked from Open Project in New Window… in a new window (#12594)", async () => {
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({
      canceled: false,
      filePaths: ["/work/picked"],
    });
    const newWindowItem = item(buildFileMenu("darwin"), "Open Project in New Window…");
    expect(newWindowItem.accelerator).toBeUndefined();

    await newWindowItem.click!({} as Electron.MenuItem, undefined, {} as Electron.KeyboardEvent);

    expect(dialog.showOpenDialog).toHaveBeenCalledWith(
      mockBrowserWindow,
      expect.objectContaining({ title: "Open Folder" })
    );
    expect(openFolderInNewWindowMock).toHaveBeenCalledExactlyOnceWith(
      "/work/picked",
      mockBrowserWindow.id
    );
    // The window it was chosen from is never switched.
    expect(projectStoreMock.addProject).not.toHaveBeenCalled();
  });

  it("does nothing when the new-window picker is cancelled", async () => {
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: true, filePaths: [] });

    await item(buildFileMenu("darwin"), "Open Project in New Window…").click!(
      {} as Electron.MenuItem,
      undefined,
      {} as Electron.KeyboardEvent
    );

    expect(openFolderInNewWindowMock).not.toHaveBeenCalled();
    expect(projectStoreMock.addProject).not.toHaveBeenCalled();
  });

  describe("Open Recent (#12594)", () => {
    const RECENT = {
      id: "recent-a",
      name: "Recent A",
      path: "/work/recent-a",
      emoji: "🌲",
      lastOpened: 1,
    };

    function recentEntry(platform: NodeJS.Platform) {
      projectStoreMock.getAllProjects.mockReturnValue([RECENT]);
      const recent = item(buildFileMenu(platform), "Open Recent");
      const entries = recent.submenu as Electron.MenuItemConstructorOptions[];
      expect(entries).toHaveLength(1);
      return entries[0];
    }

    function click(
      entry: Electron.MenuItemConstructorOptions,
      event: Partial<Electron.KeyboardEvent>
    ) {
      return entry.click!(
        {} as Electron.MenuItem,
        mockBrowserWindow as unknown as Electron.BaseWindow,
        event as Electron.KeyboardEvent
      );
    }

    it("opens a Cmd-clicked entry in a new window on macOS", async () => {
      await click(recentEntry("darwin"), { metaKey: true });

      expect(openFolderInNewWindowMock).toHaveBeenCalledExactlyOnceWith(
        RECENT.path,
        mockBrowserWindow.id
      );
      expect(projectStoreMock.addProject).not.toHaveBeenCalled();
    });

    it("treats Option as a plain click on macOS, as the switcher does", async () => {
      projectStoreMock.addProject.mockRejectedValueOnce(new Error("stop here"));

      await click(recentEntry("darwin"), { altKey: true, ctrlKey: true });

      expect(openFolderInNewWindowMock).not.toHaveBeenCalled();
      expect(projectStoreMock.addProject).toHaveBeenCalledWith(RECENT.path);
    });

    it.each(["win32", "linux"] as const)(
      "opens a Ctrl-clicked entry in a new window on %s",
      async (platform) => {
        await click(recentEntry(platform), { ctrlKey: true });

        expect(openFolderInNewWindowMock).toHaveBeenCalledExactlyOnceWith(
          RECENT.path,
          mockBrowserWindow.id
        );
        expect(projectStoreMock.addProject).not.toHaveBeenCalled();
      }
    );

    it("keeps a plain click in the current window", async () => {
      projectStoreMock.addProject.mockRejectedValueOnce(new Error("stop here"));

      await click(recentEntry("darwin"), {});

      expect(openFolderInNewWindowMock).not.toHaveBeenCalled();
      expect(projectStoreMock.addProject).toHaveBeenCalledWith(RECENT.path);
    });

    it("says so when the new window can't be opened, and never falls back to this window", async () => {
      openFolderInNewWindowMock.mockRejectedValueOnce(new Error("boom"));
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      await expect(click(recentEntry("darwin"), { metaKey: true })).resolves.toBeUndefined();

      expect(dialog.showMessageBox).toHaveBeenCalledExactlyOnceWith(
        mockBrowserWindow,
        expect.objectContaining({
          type: "error",
          message: "Couldn't open a new window",
          buttons: ["Try again", "Cancel"],
          cancelId: 1,
        })
      );
      expect(openFolderInNewWindowMock).toHaveBeenCalledTimes(1);
      expect(projectStoreMock.addProject).not.toHaveBeenCalled();
      errSpy.mockRestore();
    });

    it("retries a project another window holds for a moment as a new window still (#16724)", async () => {
      openFolderInNewWindowMock.mockRejectedValueOnce(cachedViewBusy("Recent A", "flush"));
      vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({
        response: 0,
        checkboxChecked: false,
      });
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      await click(recentEntry("darwin"), { metaKey: true });

      expect(dialog.showMessageBox).toHaveBeenCalledWith(
        mockBrowserWindow,
        expect.objectContaining({
          message: "Couldn't open project",
          detail: expect.stringContaining('"Recent A" is open in another window'),
          buttons: ["Try again", "Cancel"],
        })
      );
      expect(openFolderInNewWindowMock).toHaveBeenCalledTimes(2);
      expect(openFolderInNewWindowMock).toHaveBeenLastCalledWith(RECENT.path, mockBrowserWindow.id);
      expect(projectStoreMock.addProject).not.toHaveBeenCalled();
      errSpy.mockRestore();
    });

    it("offers the window holding it for good, not another new window (#16724)", async () => {
      openFolderInNewWindowMock.mockRejectedValueOnce(cachedViewBusy("Recent A", "assistant"));
      vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({
        response: 0,
        checkboxChecked: false,
      });
      projectStoreMock.addProject.mockRejectedValueOnce(new Error("stop here"));
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      await click(recentEntry("darwin"), { metaKey: true });

      expect(dialog.showMessageBox).toHaveBeenNthCalledWith(
        1,
        mockBrowserWindow,
        expect.objectContaining({ buttons: ["Show in other window", "Cancel"] })
      );
      // Showing it goes through the ordinary open, which finds that window.
      expect(openFolderInNewWindowMock).toHaveBeenCalledTimes(1);
      expect(projectStoreMock.addProject).toHaveBeenCalledWith(RECENT.path);
      errSpy.mockRestore();
    });

    it("tries the new window again, not this one, when asked to", async () => {
      openFolderInNewWindowMock.mockRejectedValueOnce(new Error("boom"));
      vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({
        response: 0,
        checkboxChecked: false,
      });
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      await click(recentEntry("darwin"), { metaKey: true });

      expect(openFolderInNewWindowMock).toHaveBeenCalledTimes(2);
      expect(openFolderInNewWindowMock).toHaveBeenLastCalledWith(RECENT.path, mockBrowserWindow.id);
      expect(projectStoreMock.addProject).not.toHaveBeenCalled();
      errSpy.mockRestore();
    });
  });

  it("keeps New Window's accelerator and leaves New Worktree… on its chord, with no Cmd+N", () => {
    const items = buildFileMenu("darwin");
    expect(item(items, "New Window").accelerator).toBe("CommandOrControl+Shift+Alt+N");
    expect(item(items, "New Worktree…").accelerator).toBeUndefined();
  });

  describe("Close Window", () => {
    it("on macOS is not role close, so it carries no automatic icon, but still closes the key window", () => {
      const closeWindow = item(buildFileMenu("darwin"), "Close Window");
      expect(closeWindow.role).toBeUndefined();
      expect(closeWindow.id).toBe("file-close-window");
      expect(closeWindow.accelerator).toBe("Command+W");

      closeWindow.click!({} as Electron.MenuItem, undefined, {} as Electron.KeyboardEvent);
      expect(Menu.sendActionToFirstResponder).toHaveBeenCalledWith("performClose:");
    });

    it.each(["win32", "linux"] as const)("on %s keeps role close", (platform) => {
      const closeWindow = item(buildFileMenu(platform), "Close Window");
      expect(closeWindow.role).toBe("close");
      expect(closeWindow.registerAccelerator).toBe(false);
      expect(closeWindow.id).toBe("file-close-window");
    });

    it("is enabled while a window is open and disabled once the app is windowless", () => {
      windowRefMock.getWindowRegistry.mockReturnValue({ getPrimary: () => ({ services: {} }) });
      expect(item(buildFileMenu("darwin"), "Close Window").enabled).toBe(true);

      windowRefMock.getWindowRegistry.mockReturnValue({ getPrimary: () => undefined });
      expect(item(buildFileMenu("darwin"), "Close Window").enabled).toBe(false);
    });
  });
});

describe("update menu lifecycle", () => {
  const originalPlatform = process.platform;

  beforeEach(() => {
    vi.clearAllMocks();
    capturedTemplate = [];
    autoUpdaterServiceMock.__setMenuState("idle");
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    Object.defineProperty(app, "isPackaged", { value: false, configurable: true });
  });

  function findUpdateItem(
    template: Electron.MenuItemConstructorOptions[],
    id: string
  ): Electron.MenuItemConstructorOptions | undefined {
    for (const top of template) {
      if (Array.isArray(top.submenu)) {
        for (const item of top.submenu as Electron.MenuItemConstructorOptions[]) {
          if (item.id === id) return item;
        }
      }
    }
    return undefined;
  }

  describe("on macOS (packaged)", () => {
    beforeEach(() => {
      Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
      Object.defineProperty(app, "isPackaged", { value: true, configurable: true });
      isWindowsStoreBuildMock.mockReturnValue(false);
      createApplicationMenu(mockBrowserWindow as unknown as Electron.BrowserWindow);
    });

    it("emits a Daintree-menu Check for Updates item with the canonical id", () => {
      const item = findUpdateItem(capturedTemplate, "check-for-updates-mac");
      expect(item).toBeDefined();
      expect(item!.label).toBe("Check for Updates…");
    });

    it("does NOT emit a Help-menu Check for Updates item on darwin", () => {
      const item = findUpdateItem(capturedTemplate, "check-for-updates-help");
      expect(item).toBeUndefined();
    });

    it("applies the current state immediately after rebuild (sticky Ready)", () => {
      autoUpdaterServiceMock.__setMenuState("ready");
      capturedTemplate = [];
      menuItemRegistry.clear();
      // Nothing installed, so this is a real rebuild with fresh items.
      applicationMenu.installed = null;

      createApplicationMenu(mockBrowserWindow as unknown as Electron.BrowserWindow);

      expect(Menu.buildFromTemplate).toHaveBeenCalledTimes(2);
      const item = menuItemRegistry.get("check-for-updates-mac");
      expect(item).toBeDefined();
      expect(item!.label).toBe("Restart to Install Update");
      expect(item!.enabled).toBe(true);
    });

    it("applies the current state to the installed items when a build changes nothing", () => {
      autoUpdaterServiceMock.__setMenuState("ready");

      createApplicationMenu(mockBrowserWindow as unknown as Electron.BrowserWindow);

      expect(Menu.buildFromTemplate).toHaveBeenCalledTimes(1);
      const item = menuItemRegistry.get("check-for-updates-mac");
      expect(item!.label).toBe("Restart to Install Update");
      expect(item!.enabled).toBe(true);
    });

    it("disposes the previous listener when createApplicationMenu is called again", () => {
      const firstUnsubscribe = vi.fn();
      const secondUnsubscribe = vi.fn();
      autoUpdaterServiceMock.onMenuStateChange.mockReturnValueOnce(firstUnsubscribe);
      autoUpdaterServiceMock.onMenuStateChange.mockReturnValueOnce(secondUnsubscribe);

      createApplicationMenu(mockBrowserWindow as unknown as Electron.BrowserWindow);
      createApplicationMenu(mockBrowserWindow as unknown as Electron.BrowserWindow);

      expect(firstUnsubscribe).toHaveBeenCalledTimes(1);
      expect(secondUnsubscribe).not.toHaveBeenCalled();
    });
  });

  describe("on linux (packaged)", () => {
    beforeEach(() => {
      Object.defineProperty(process, "platform", { value: "linux", configurable: true });
      Object.defineProperty(app, "isPackaged", { value: true, configurable: true });
      isWindowsStoreBuildMock.mockReturnValue(false);
      createApplicationMenu(mockBrowserWindow as unknown as Electron.BrowserWindow);
    });

    it("emits a Help-menu Check for Updates item with the canonical id", () => {
      const item = findUpdateItem(capturedTemplate, "check-for-updates-help");
      expect(item).toBeDefined();
      expect(item!.label).toBe("Check for Updates…");
    });

    it("does NOT emit a Daintree-menu Check for Updates item on non-darwin", () => {
      const item = findUpdateItem(capturedTemplate, "check-for-updates-mac");
      expect(item).toBeUndefined();
    });
  });

  describe("on Windows Store builds (packaged)", () => {
    beforeEach(() => {
      Object.defineProperty(process, "platform", { value: "win32", configurable: true });
      // isWindowsStoreBuild() now reads process.windowsStore — only MSIX/AppX
      // containers set this. Simulate the Store path here so the in-app
      // updater menu items are suppressed.
      Object.defineProperty(process, "windowsStore", { value: true, configurable: true });
      Object.defineProperty(app, "isPackaged", { value: true, configurable: true });
      isWindowsStoreBuildMock.mockReturnValue(true);
      createApplicationMenu(mockBrowserWindow as unknown as Electron.BrowserWindow);
    });

    afterEach(() => {
      // Reset between describe blocks so the NSIS/non-Store path tests start
      // with windowsStore undefined.
      Reflect.deleteProperty(process, "windowsStore");
    });

    it("does NOT emit a Help-menu Check for Updates item", () => {
      const item = findUpdateItem(capturedTemplate, "check-for-updates-help");
      expect(item).toBeUndefined();
    });

    it("does NOT emit a Daintree-menu Check for Updates item", () => {
      const item = findUpdateItem(capturedTemplate, "check-for-updates-mac");
      expect(item).toBeUndefined();
    });
  });

  describe("click handler branching", () => {
    beforeEach(() => {
      Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
      Object.defineProperty(app, "isPackaged", { value: true, configurable: true });
      isWindowsStoreBuildMock.mockReturnValue(false);
      createApplicationMenu(mockBrowserWindow as unknown as Electron.BrowserWindow);
    });

    // The click handler dynamic-imports AutoUpdaterService (keeping
    // electron-updater off the boot path), so the branch runs a microtask
    // after the click — flush before asserting.
    const flushClick = () => new Promise((resolve) => setImmediate(resolve));

    it("calls checkForUpdatesManually when state is idle", async () => {
      autoUpdaterServiceMock.__setMenuState("idle");
      const item = findUpdateItem(capturedTemplate, "check-for-updates-mac");

      item!.click!(
        {} as Electron.MenuItem,
        mockBrowserWindow as unknown as Electron.BaseWindow,
        {} as Electron.KeyboardEvent
      );
      await flushClick();

      expect(autoUpdaterServiceMock.checkForUpdatesManually).toHaveBeenCalledTimes(1);
      expect(autoUpdaterServiceMock.confirmAndQuitAndInstall).not.toHaveBeenCalled();
    });

    it("calls confirmAndQuitAndInstall when state is ready", async () => {
      autoUpdaterServiceMock.__setMenuState("ready");
      const item = findUpdateItem(capturedTemplate, "check-for-updates-mac");

      item!.click!(
        {} as Electron.MenuItem,
        mockBrowserWindow as unknown as Electron.BaseWindow,
        {} as Electron.KeyboardEvent
      );
      await flushClick();

      expect(autoUpdaterServiceMock.confirmAndQuitAndInstall).toHaveBeenCalledTimes(1);
      expect(autoUpdaterServiceMock.checkForUpdatesManually).not.toHaveBeenCalled();
    });

    it("asks again rather than checking when an update waits for the agents", async () => {
      autoUpdaterServiceMock.__setMenuState("waiting");
      const item = findUpdateItem(capturedTemplate, "check-for-updates-mac");

      item!.click!(
        {} as Electron.MenuItem,
        mockBrowserWindow as unknown as Electron.BaseWindow,
        {} as Electron.KeyboardEvent
      );
      await flushClick();

      expect(autoUpdaterServiceMock.confirmAndQuitAndInstall).toHaveBeenCalledTimes(1);
      expect(autoUpdaterServiceMock.checkForUpdatesManually).not.toHaveBeenCalled();
    });
  });

  describe("Window submenu platform conditioning (#7939)", () => {
    function findSubmenu(
      template: Electron.MenuItemConstructorOptions[],
      label: string
    ): Electron.MenuItemConstructorOptions[] {
      const top = template.find((m) => m.label === label);
      if (!top || !Array.isArray(top.submenu)) {
        throw new Error(`Expected submenu for "${label}"`);
      }
      return top.submenu as Electron.MenuItemConstructorOptions[];
    }

    it("on darwin keeps the original [minimize, zoom, separator, front] submenu", () => {
      Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
      createApplicationMenu(mockBrowserWindow as unknown as Electron.BrowserWindow);

      const items = findSubmenu(capturedTemplate, "Window");
      expect(items.map((i) => i.role ?? i.type)).toEqual([
        "minimize",
        "zoom",
        "separator",
        "front",
      ]);
    });

    it("on win32 replaces the macOS-only roles with [minimize, close] and no orphan separator", () => {
      Object.defineProperty(process, "platform", { value: "win32", configurable: true });
      createApplicationMenu(mockBrowserWindow as unknown as Electron.BrowserWindow);

      const items = findSubmenu(capturedTemplate, "Window");
      expect(items.map((i) => i.role ?? i.type)).toEqual(["minimize", "close"]);
      expect(items.some((i) => i.role === "zoom")).toBe(false);
      expect(items.some((i) => i.role === "front")).toBe(false);
      expect(items.some((i) => i.type === "separator")).toBe(false);
    });

    it.each(["win32", "linux"] as const)(
      "on %s never lets Minimize take Ctrl+M from the focused page",
      (platform) => {
        Object.defineProperty(process, "platform", { value: platform, configurable: true });
        createApplicationMenu(mockBrowserWindow as unknown as Electron.BrowserWindow);

        const minimize = findSubmenu(capturedTemplate, "Window").find((i) => i.role === "minimize");
        expect(minimize?.registerAccelerator).toBe(false);
      }
    );

    it("on darwin gives the menu the window role, so AppKit lists the open windows (#15232)", () => {
      Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
      createApplicationMenu(mockBrowserWindow as unknown as Electron.BrowserWindow);

      const top = capturedTemplate.find((m) => m.label === "Window");
      expect(top?.role).toBe("window");
      // The role keeps the custom submenu rather than Electron's default one.
      expect(findSubmenu(capturedTemplate, "Window").map((i) => i.role ?? i.type)).toContain(
        "front"
      );
    });

    it.each(["win32", "linux"] as const)(
      "on %s leaves the Window menu without a role",
      (platform) => {
        Object.defineProperty(process, "platform", { value: platform, configurable: true });
        createApplicationMenu(mockBrowserWindow as unknown as Electron.BrowserWindow);

        expect(capturedTemplate.find((m) => m.label === "Window")?.role).toBeUndefined();
      }
    );

    it("on darwin keeps Cmd+M minimizing the window", () => {
      Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
      createApplicationMenu(mockBrowserWindow as unknown as Electron.BrowserWindow);

      const minimize = findSubmenu(capturedTemplate, "Window").find((i) => i.role === "minimize");
      expect(minimize?.registerAccelerator).not.toBe(false);
    });

    describe("open windows (#15536)", () => {
      function fakeWindow(id: number, title: string, minimized = false) {
        const win = {
          id,
          title,
          isDestroyed: () => false,
          getTitle: () => win.title,
          isMinimized: vi.fn(() => minimized),
          restore: vi.fn(),
          show: vi.fn(),
          focus: vi.fn(),
        };
        return win;
      }

      type FakeWindow = ReturnType<typeof fakeWindow>;

      function useWindows(windows: FakeWindow[], primary: FakeWindow = windows[0]!) {
        const state = { primary };
        const ctxFor = (win: FakeWindow) => ({
          windowId: win.id,
          browserWindow: win,
          services: {},
        });
        windowRefMock.getWindowRegistry.mockReturnValue({
          all: () => windows.map(ctxFor),
          getPrimary: () => ctxFor(state.primary),
          getByWindowId: (id: number) => {
            const win = windows.find((w) => w.id === id);
            return win ? ctxFor(win) : undefined;
          },
        });
        return state;
      }

      function windowLabels(): unknown[] {
        return findSubmenu(capturedTemplate, "Window")
          .filter((i) => i.type === "checkbox")
          .map((i) => i.label);
      }

      afterEach(() => {
        windowRefMock.getWindowRegistry.mockReturnValue(null);
      });

      it.each(["win32", "linux"] as const)(
        "on %s lists each open window by its title after Minimize and Close",
        (platform) => {
          Object.defineProperty(process, "platform", { value: platform, configurable: true });
          const picker = fakeWindow(3, "Daintree");
          const project = fakeWindow(5, "(1) daintree — studio-01");
          useWindows([picker, project], project);

          createApplicationMenu(mockBrowserWindow as unknown as Electron.BrowserWindow);

          const items = findSubmenu(capturedTemplate, "Window");
          expect(items.map((i) => i.role ?? i.type)).toEqual([
            "minimize",
            "close",
            "separator",
            "checkbox",
            "checkbox",
          ]);
          expect(items.slice(3).map((i) => [i.label, i.checked])).toEqual([
            ["Daintree", false],
            ["(1) daintree — studio-01", true],
          ]);
          expect(items[0]?.registerAccelerator).toBe(false);
        }
      );

      it("restores a minimized window and focuses it when it is chosen", () => {
        Object.defineProperty(process, "platform", { value: "win32", configurable: true });
        const current = fakeWindow(1, "daintree");
        const minimized = fakeWindow(3, "website", true);
        useWindows([current, minimized], current);
        createApplicationMenu(mockBrowserWindow as unknown as Electron.BrowserWindow);

        const item = findSubmenu(capturedTemplate, "Window").find((i) => i.label === "website");
        item!.click!(
          {} as Electron.MenuItem,
          mockBrowserWindow as unknown as Electron.BaseWindow,
          {} as Electron.KeyboardEvent
        );

        expect(minimized.restore).toHaveBeenCalledTimes(1);
        expect(minimized.focus).toHaveBeenCalledTimes(1);
        expect(current.focus).not.toHaveBeenCalled();
      });

      it("on darwin leaves the list to AppKit and adds no items of its own", () => {
        Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
        useWindows([fakeWindow(1, "daintree"), fakeWindow(2, "website")]);

        createApplicationMenu(mockBrowserWindow as unknown as Electron.BrowserWindow);

        expect(findSubmenu(capturedTemplate, "Window").map((i) => i.role ?? i.type)).toEqual([
          "minimize",
          "zoom",
          "separator",
          "front",
        ]);
      });

      it("rebuilds when a window opens or closes, never for a title change", () => {
        Object.defineProperty(process, "platform", { value: "linux", configurable: true });
        const first = fakeWindow(1, "daintree");
        const windows = [first];
        const registry = useWindows(windows);
        const win = mockBrowserWindow as unknown as Electron.BrowserWindow;
        createApplicationMenu(win);
        const builds = vi.mocked(Menu.setApplicationMenu);
        builds.mockClear();

        // A waiting count or a project switch retitles the item in place.
        first.title = "(2) daintree";
        rebuildApplicationMenuIfStale(win);
        expect(builds).not.toHaveBeenCalled();

        windows.push(fakeWindow(2, "website"));
        rebuildApplicationMenuIfStale(win);
        expect(builds).toHaveBeenCalledTimes(1);
        expect(windowLabels()).toEqual(["(2) daintree", "website"]);

        // Closing the focused window promotes the survivor, which takes the mark.
        windows.shift();
        registry.primary = windows[0]!;
        rebuildApplicationMenuIfStale(win);
        expect(builds).toHaveBeenCalledTimes(2);
        expect(
          findSubmenu(capturedTemplate, "Window")
            .filter((i) => i.type === "checkbox")
            .map((i) => [i.label, i.checked])
        ).toEqual([["website", true]]);
      });

      it("retitles and re-marks the list in place when nothing else changed", () => {
        Object.defineProperty(process, "platform", { value: "linux", configurable: true });
        const first = fakeWindow(1, "daintree");
        const second = fakeWindow(2, "website");
        const registry = useWindows([first, second]);
        const win = mockBrowserWindow as unknown as Electron.BrowserWindow;
        createApplicationMenu(win);
        vi.mocked(Menu.buildFromTemplate).mockClear();

        first.title = "(2) daintree";
        registry.primary = second;
        createApplicationMenu(win);

        expect(Menu.buildFromTemplate).not.toHaveBeenCalled();
        const installed = (id: number) =>
          menuItemRegistry.get(`window-list-${id}`) as { label: string; checked?: boolean };
        expect([installed(1).label, installed(1).checked]).toEqual(["(2) daintree", false]);
        expect([installed(2).label, installed(2).checked]).toEqual(["website", true]);
      });

      it("tries again after a rebuild that failed to install", () => {
        Object.defineProperty(process, "platform", { value: "linux", configurable: true });
        const windows = [fakeWindow(1, "daintree")];
        useWindows(windows);
        const win = mockBrowserWindow as unknown as Electron.BrowserWindow;
        createApplicationMenu(win);
        const builds = vi.mocked(Menu.setApplicationMenu);
        builds.mockClear();

        windows.push(fakeWindow(2, "website"));
        vi.mocked(Menu.buildFromTemplate).mockImplementationOnce(() => {
          throw new Error("native menu build failed");
        });
        expect(() => rebuildApplicationMenuIfStale(win)).toThrow("native menu build failed");
        expect(builds).not.toHaveBeenCalled();

        // The installed menu still lists only "daintree", so the next check rebuilds.
        rebuildApplicationMenuIfStale(win);
        expect(builds).toHaveBeenCalledTimes(1);
        expect(windowLabels()).toEqual(["daintree", "website"]);
      });
    });
  });

  describe("File menu Exit and Settings accelerator on non-darwin (#7939)", () => {
    it("on win32: File menu ends with separator + Exit (role: quit) and exposes Settings... with CommandOrControl+,", () => {
      Object.defineProperty(process, "platform", { value: "win32", configurable: true });
      createApplicationMenu(mockBrowserWindow as unknown as Electron.BrowserWindow);

      const fileMenu = capturedTemplate.find((m) => m.label === "File");
      const items = fileMenu!.submenu as Electron.MenuItemConstructorOptions[];

      const last = items[items.length - 1];
      const penultimate = items[items.length - 2];
      expect(last.label).toBe("Exit");
      expect(last.role).toBe("quit");
      expect(penultimate.type).toBe("separator");

      const settings = items.find((i) => i.label === "Settings…");
      expect(settings).toBeDefined();
      expect(settings!.accelerator).toBe("CommandOrControl+,");
    });

    it("Settings... on non-darwin dispatches open-settings", () => {
      Object.defineProperty(process, "platform", { value: "win32", configurable: true });
      createApplicationMenu(mockBrowserWindow as unknown as Electron.BrowserWindow);

      const fileMenu = capturedTemplate.find((m) => m.label === "File");
      const items = fileMenu!.submenu as Electron.MenuItemConstructorOptions[];
      const settings = items.find((i) => i.label === "Settings…");
      expect(settings).toBeDefined();

      settings!.click!(
        {} as Electron.MenuItem,
        mockBrowserWindow as unknown as Electron.BaseWindow,
        {} as Electron.KeyboardEvent
      );
      expect(mockWebContents.send).toHaveBeenCalledWith("menu-action", {
        actionId: "app.settings",
        args: undefined,
      });
    });
  });

  describe("Help menu About item on non-darwin (#7939)", () => {
    function findHelpSubmenu(
      template: Electron.MenuItemConstructorOptions[]
    ): Electron.MenuItemConstructorOptions[] {
      const top = template.find((m) => m.role === "help");
      if (!top || !Array.isArray(top.submenu)) {
        throw new Error("Expected Help submenu");
      }
      return top.submenu as Electron.MenuItemConstructorOptions[];
    }

    it("on darwin: no About item in Help (About lives in the Daintree app menu)", () => {
      Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
      createApplicationMenu(mockBrowserWindow as unknown as Electron.BrowserWindow);

      const items = findHelpSubmenu(capturedTemplate);
      expect(items.some((i) => i.role === "about")).toBe(false);
    });

    it("on win32: About is the last item in Help, preceded by a separator", () => {
      Object.defineProperty(process, "platform", { value: "win32", configurable: true });
      createApplicationMenu(mockBrowserWindow as unknown as Electron.BrowserWindow);

      const items = findHelpSubmenu(capturedTemplate);
      const last = items[items.length - 1];
      const penultimate = items[items.length - 2];
      expect(last.role).toBe("about");
      expect(penultimate.type).toBe("separator");
    });
  });

  describe("applyUpdateMenuState (via the registered listener)", () => {
    let dispatchUpdate: (state: "idle" | "checking" | "ready") => void;

    beforeEach(() => {
      Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
      Object.defineProperty(app, "isPackaged", { value: true, configurable: true });
      isWindowsStoreBuildMock.mockReturnValue(false);
      createApplicationMenu(mockBrowserWindow as unknown as Electron.BrowserWindow);

      // The most-recent createApplicationMenu call registers the listener via
      // onMenuStateChange; pull it back out of the mock's call history.
      const calls = autoUpdaterServiceMock.onMenuStateChange.mock.calls;
      if (calls.length === 0) throw new Error("expected onMenuStateChange to be called");
      const lastCall = calls[calls.length - 1] as unknown[] | undefined;
      if (!lastCall || !lastCall[0]) throw new Error("expected callback argument");
      dispatchUpdate = lastCall[0] as (state: "idle" | "checking" | "ready") => void;
    });

    it("checking state sets disabled label", () => {
      dispatchUpdate("checking");
      const item = menuItemRegistry.get("check-for-updates-mac");
      expect(item!.label).toBe("Checking…");
      expect(item!.enabled).toBe(false);
    });

    it("ready state sets restart label", () => {
      dispatchUpdate("ready");
      const item = menuItemRegistry.get("check-for-updates-mac");
      expect(item!.label).toBe("Restart to Install Update");
      expect(item!.enabled).toBe(true);
    });

    it("idle state restores default label", () => {
      dispatchUpdate("checking");
      dispatchUpdate("idle");
      const item = menuItemRegistry.get("check-for-updates-mac");
      expect(item!.label).toBe("Check for Updates…");
      expect(item!.enabled).toBe(true);
    });

    it("does not throw when getApplicationMenu returns null", () => {
      vi.mocked(Menu.getApplicationMenu).mockReturnValueOnce(null as never);

      expect(() => dispatchUpdate("checking")).not.toThrow();
    });
  });
});

// #11100: handleDirectoryOpen reached for the process-global ProjectViewManager,
// which every new window overwrites. Opening a directory from an older window's
// menu therefore switched the newest window's view instead of the one the user
// clicked in.
describe("handleDirectoryOpen window targeting", () => {
  const PROJECT = { id: "project-a", path: "/repos/alpha" };

  function createManager() {
    return {
      switchTo: vi.fn(async () => ({
        view: { webContents: { isDestroyed: () => false, send: vi.fn() } },
        isNew: true,
      })),
      getActiveProjectId: vi.fn<() => string | null>(() => null),
      getOutgoingBridgeProjectId: vi.fn<() => string | null>(() => null),
      getAllViews: vi.fn<() => unknown[]>(() => []),
      getActiveView: vi.fn<() => unknown>(() => null),
      setPendingFocusIntent: vi.fn(),
      releaseCachedView: vi.fn<(projectId: string) => boolean>(() => true),
    };
  }

  function windowContext(
    windowId: number,
    projectViewManager: unknown,
    browserWindow: unknown = { id: windowId, isDestroyed: () => false, getTitle: () => "Daintree" }
  ) {
    return { windowId, browserWindow, services: { projectViewManager } };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    projectStoreMock.addProject.mockResolvedValue(PROJECT);
    projectStoreMock.getProjectById.mockReturnValue(PROJECT);
    projectStoreMock.getCurrentProjectId.mockReturnValue(null);
    // Revive window 7's history per test, and retire it afterwards even when a
    // test fails: a leftover tombstone silently makes the next test's switch
    // record nothing, which passes for the wrong reason.
    resetProjectHistory(7);
  });

  afterEach(() => {
    disposeProjectHistory(7);
  });

  it("records the scratch it is leaving behind the project it opens", async () => {
    // File → Open Recent stays reachable from a scratch, where the project
    // pointer this path used to read is null — so the scratch left no entry and
    // `Cmd+Alt+=` could not get back to it (#11936).
    const SCRATCH_ID = "11111111-1111-4111-8111-111111111111";
    const targetManager = createManager();
    targetManager.getActiveProjectId.mockReturnValue(SCRATCH_ID);
    windowRefMock.getWindowRegistry.mockReturnValue({
      getByWindowId: (id: number) =>
        id === 7 ? { services: { projectViewManager: targetManager } } : undefined,
      getPrimary: () => ({ services: { projectViewManager: targetManager } }),
      all: () => [windowContext(7, targetManager)],
    });

    const targetWindow = { id: 7, isDestroyed: () => false } as unknown as Electron.BrowserWindow;
    await handleDirectoryOpen(PROJECT.path, targetWindow);

    expect(getProjectHistory(7).snapshot().entries).toEqual([PROJECT.id, SCRATCH_ID]);
    // Read before the swap: both warm activation and cold creation set
    // `activeProjectId` to the incoming project before `switchTo` resolves, so
    // capturing afterwards would record the destination as its own origin.
    expect(targetManager.getActiveProjectId.mock.invocationCallOrder[0]).toBeLessThan(
      targetManager.switchTo.mock.invocationCallOrder[0]!
    );
  });

  it("switches the view of the window the menu action came from, not the newest window", async () => {
    const targetManager = createManager();
    const newestManager = createManager();

    // The user clicked in window 7; window 9 was created most recently, so it
    // owns the global slot.
    windowRefMock.getWindowRegistry.mockReturnValue({
      getByWindowId: (id: number) =>
        id === 7 ? { services: { projectViewManager: targetManager } } : undefined,
      // handleDirectoryOpen rebuilds the menu, and the rebuild resolves the
      // project gates against the focused window.
      getPrimary: () => ({ services: { projectViewManager: targetManager } }),
      all: () => [windowContext(7, targetManager), windowContext(9, newestManager)],
    });
    windowRefMock.getProjectViewManager.mockReturnValue(newestManager);

    const targetWindow = { id: 7, isDestroyed: () => false } as unknown as Electron.BrowserWindow;
    await handleDirectoryOpen(PROJECT.path, targetWindow);

    expect(targetManager.switchTo).toHaveBeenCalledWith(PROJECT.id, PROJECT.path, {
      switchId: expect.any(String),
      entryPoint: "menu",
    });
    expect(newestManager.switchTo).not.toHaveBeenCalled();
  });

  // #12596: Open Recent, Cmd+O and folder drops all land here, and a folder that
  // another window already has open goes to that window instead of opening a
  // second view of it in this one.
  it("brings forward the window already showing the project instead of opening it again", async () => {
    const targetManager = createManager();
    const ownerManager = createManager();
    const ownerViewWebContents = { isDestroyed: () => false, focus: vi.fn(), send: vi.fn() };
    ownerManager.getActiveProjectId.mockReturnValue(PROJECT.id);
    ownerManager.getAllViews.mockReturnValue([
      { projectId: PROJECT.id, view: { webContents: ownerViewWebContents } },
    ]);
    ownerManager.getActiveView.mockReturnValue({ webContents: ownerViewWebContents });
    const ownerWindow = {
      id: 9,
      isDestroyed: () => false,
      getTitle: () => "Daintree",
      isMinimized: () => false,
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
    };
    windowRefMock.getWindowRegistry.mockReturnValue({
      getByWindowId: (id: number) =>
        id === 7 ? { services: { projectViewManager: targetManager } } : undefined,
      getPrimary: () => ({ services: { projectViewManager: targetManager } }),
      all: () => [windowContext(7, targetManager), windowContext(9, ownerManager, ownerWindow)],
    });

    const targetWindow = { id: 7, isDestroyed: () => false } as unknown as Electron.BrowserWindow;
    await handleDirectoryOpen(PROJECT.path, targetWindow);

    expect(ownerWindow.focus).toHaveBeenCalled();
    expect(ownerViewWebContents.focus).toHaveBeenCalled();
    expect(targetManager.switchTo).not.toHaveBeenCalled();
    expect(ownerManager.switchTo).not.toHaveBeenCalled();
    expect(projectStoreMock.setCurrentProject).not.toHaveBeenCalled();
  });

  it("opens a project another window only holds cached here, leaving that window alone (#13291)", async () => {
    const targetManager = createManager();
    const ownerManager = createManager();
    ownerManager.getActiveProjectId.mockReturnValue("project-other");
    ownerManager.getAllViews.mockReturnValue([
      { projectId: "project-other", view: { webContents: { isDestroyed: () => false } } },
      { projectId: PROJECT.id, view: { webContents: { isDestroyed: () => false } } },
    ]);
    const ownerWindow = {
      id: 9,
      isDestroyed: () => false,
      getTitle: () => "Daintree",
      isMinimized: () => false,
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
    };
    const ownerAppWebContents = {
      isDestroyed: () => false,
      isLoadingMainFrame: () => false,
      send: vi.fn(),
    };
    getAppWebContentsMock.mockImplementation((win: unknown) =>
      win === ownerWindow ? ownerAppWebContents : { isDestroyed: () => false, send: vi.fn() }
    );
    windowRefMock.getWindowRegistry.mockReturnValue({
      getByWindowId: (id: number) =>
        id === 7 ? { services: { projectViewManager: targetManager } } : undefined,
      getPrimary: () => ({ services: { projectViewManager: targetManager } }),
      all: () => [windowContext(7, targetManager), windowContext(9, ownerManager, ownerWindow)],
    });

    const targetWindow = { id: 7, isDestroyed: () => false } as unknown as Electron.BrowserWindow;
    await handleDirectoryOpen(PROJECT.path, targetWindow);

    expect(ownerManager.releaseCachedView).toHaveBeenCalledWith(PROJECT.id);
    expect(ownerAppWebContents.send).not.toHaveBeenCalled();
    expect(ownerWindow.focus).not.toHaveBeenCalled();
    expect(ownerManager.switchTo).not.toHaveBeenCalled();
    expect(targetManager.switchTo).toHaveBeenCalled();
  });
});

describe("handleDirectoryOpen at critical memory pressure (#13530)", () => {
  const PROJECT = { id: "project-a", name: "Alpha", path: "/repos/alpha" };
  const targetWindow = {
    id: 7,
    isDestroyed: () => false,
    getTitle: () => "alpha",
  } as unknown as Electron.BrowserWindow;

  function createManager(views: unknown[] = []) {
    return {
      switchTo: vi.fn(async () => ({
        view: { webContents: { isDestroyed: () => false, send: vi.fn() } },
        isNew: true,
      })),
      getActiveProjectId: vi.fn<() => string | null>(() => null),
      getOutgoingBridgeProjectId: vi.fn<() => string | null>(() => null),
      getAllViews: vi.fn<() => unknown[]>(() => views),
      getActiveView: vi.fn<() => unknown>(() => null),
      setPendingFocusIntent: vi.fn(),
      releaseCachedView: vi.fn<(projectId: string) => boolean>(() => true),
    };
  }

  function useManager(manager: ReturnType<typeof createManager>) {
    windowRefMock.getWindowRegistry.mockReturnValue({
      getByWindowId: (id: number) =>
        id === 7 ? { services: { projectViewManager: manager } } : undefined,
      getPrimary: () => ({ services: { projectViewManager: manager } }),
      all: () => [
        {
          windowId: 7,
          browserWindow: targetWindow,
          services: { projectViewManager: manager },
        },
      ],
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    projectStoreMock.addProject.mockResolvedValue(PROJECT);
    projectStoreMock.getProjectById.mockReturnValue(PROJECT);
    projectStoreMock.getCurrentProjectId.mockReturnValue(null);
    checkKernelPressureCriticalMock.mockResolvedValue(true);
  });

  afterEach(() => {
    checkKernelPressureCriticalMock.mockResolvedValue(false);
  });

  it("hands a cold open to the view's own switch, which holds it", async () => {
    const send = vi.fn();
    getAppWebContentsMock.mockImplementation(() => ({
      isDestroyed: () => false,
      isLoadingMainFrame: () => false,
      send,
    }));
    const manager = createManager();
    useManager(manager);

    await handleDirectoryOpen(PROJECT.path, targetWindow);

    expect(manager.switchTo).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(CHANNELS.MENU_ACTION, {
      actionId: "project.switch",
      args: { projectId: PROJECT.id },
    });
  });

  it("waits for a view still loading before handing it the open", async () => {
    // A send before did-finish-load is dropped, which would lose the open.
    const send = vi.fn();
    let finishLoad: () => void = () => {};
    getAppWebContentsMock.mockImplementation(() => ({
      isDestroyed: () => false,
      isLoadingMainFrame: () => true,
      once: (event: string, listener: () => void) => {
        if (event === "did-finish-load") finishLoad = listener;
      },
      send,
    }));
    const manager = createManager();
    useManager(manager);

    await handleDirectoryOpen(PROJECT.path, targetWindow);
    expect(send).not.toHaveBeenCalled();

    finishLoad();
    expect(send).toHaveBeenCalledWith(CHANNELS.MENU_ACTION, {
      actionId: "project.switch",
      args: { projectId: PROJECT.id },
    });
    expect(manager.switchTo).not.toHaveBeenCalled();
  });

  it("opens straight away once the user chose to open it anyway (#13638)", async () => {
    const send = vi.fn();
    getAppWebContentsMock.mockImplementation(() => ({
      isDestroyed: () => false,
      isLoadingMainFrame: () => false,
      send,
    }));
    const manager = createManager();
    useManager(manager);

    await handleDirectoryOpen(PROJECT.path, targetWindow, undefined, {
      ignoreMemoryPressure: true,
    });

    expect(manager.switchTo).toHaveBeenCalled();
    expect(send).not.toHaveBeenCalledWith(CHANNELS.MENU_ACTION, expect.anything());
  });

  it("opens a project this window already has a view of without asking", async () => {
    const manager = createManager([
      {
        projectId: PROJECT.id,
        state: "cached",
        view: { webContents: { isDestroyed: () => false } },
      },
    ]);
    useManager(manager);

    await handleDirectoryOpen(PROJECT.path, targetWindow);

    expect(checkKernelPressureCriticalMock).not.toHaveBeenCalled();
    expect(manager.switchTo).toHaveBeenCalled();
  });
});

describe("handleDirectoryOpen status timing (#12461)", () => {
  const PROJECT = { id: "project-a", path: "/repos/alpha" };
  const targetWindow = {
    id: 7,
    isDestroyed: () => false,
    getTitle: () => "alpha",
  } as unknown as Electron.BrowserWindow;

  function setup(workspace: { loadProject: () => Promise<unknown> } | null) {
    const send = vi.fn();
    const manager = {
      switchTo: vi.fn(async (..._args: unknown[]) => ({
        view: { webContents: { isDestroyed: () => false, send } },
        isNew: true,
      })),
      getActiveProjectId: vi.fn<() => string | null>(() => null),
      getOutgoingBridgeProjectId: vi.fn<() => string | null>(() => null),
    };
    windowRefMock.getWindowRegistry.mockReturnValue({
      getByWindowId: (id: number) =>
        id === 7 ? { services: { projectViewManager: manager } } : undefined,
      getPrimary: () => ({ services: { projectViewManager: manager } }),
      all: () => [
        { windowId: 7, browserWindow: targetWindow, services: { projectViewManager: manager } },
      ],
    });
    vi.mocked(getWorkspaceClientRef).mockReturnValue(
      (workspace
        ? {
            loadProject: vi.fn(workspace.loadProject),
            attachDirectPort: vi.fn(),
            getHostForProject: vi.fn(() => undefined),
          }
        : null) as never
    );
    return { manager, send };
  }

  function onSwitchPayload(send: ReturnType<typeof vi.fn>) {
    return send.mock.calls.find((c) => c[0] === CHANNELS.PROJECT_ON_SWITCH)![1] as {
      switchId: string;
      statusTimingDeadlineAt?: number;
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    projectStoreMock.addProject.mockResolvedValue(PROJECT);
    projectStoreMock.getProjectById.mockReturnValue(PROJECT);
    projectStoreMock.getCurrentProjectId.mockReturnValue(null);
    resetProjectHistory(7);
  });

  afterEach(() => {
    disposeProjectHistory(7);
    vi.mocked(getWorkspaceClientRef).mockReturnValue(undefined as never);
  });

  it("times the switch under the id the view is told about", async () => {
    const { manager, send } = setup({ loadProject: async () => "cold" });
    await handleDirectoryOpen(PROJECT.path, targetWindow);

    const { switchId } = manager.switchTo.mock.calls[0]![2] as { switchId: string };
    expect(statusTimingMock.begin).toHaveBeenCalledWith(
      switchId,
      PROJECT.id,
      7,
      expect.any(Number)
    );
    expect(onSwitchPayload(send)).toMatchObject({
      switchId,
      statusTimingDeadlineAt: statusTimingMock.begin.mock.results[0]!.value,
    });
    expect(statusTimingMock.hostReady).toHaveBeenCalledWith(switchId, "cold");
  });

  it("finishes the timing when the worktree load fails", async () => {
    const { manager } = setup({
      loadProject: async () => {
        throw new Error("host failed");
      },
    });
    await handleDirectoryOpen(PROJECT.path, targetWindow);

    const { switchId } = manager.switchTo.mock.calls[0]![2] as { switchId: string };
    expect(statusTimingMock.fail).toHaveBeenCalledWith(switchId, "load-failed");
  });

  it("finishes the timing when the swap fails and still reports the failure", async () => {
    const { manager } = setup({ loadProject: async () => "cold" });
    const swapError = new Error("view load timed out");
    manager.switchTo.mockRejectedValueOnce(swapError);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    await handleDirectoryOpen(PROJECT.path, targetWindow);

    const { switchId } = manager.switchTo.mock.calls[0]![2] as { switchId: string };
    expect(statusTimingMock.fail).toHaveBeenCalledWith(switchId, "swap-failed");
    expect(statusTimingMock.hostReady).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledWith("Failed to open project:", swapError);
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1);
    consoleError.mockRestore();
  });

  it("does not time a switch with no worktree load to follow", async () => {
    const { send } = setup(null);
    await handleDirectoryOpen(PROJECT.path, targetWindow);

    expect(statusTimingMock.begin).not.toHaveBeenCalled();
    expect(onSwitchPayload(send)).not.toHaveProperty("statusTimingDeadlineAt");
  });
});

// #11281: a folder that isn't a repository yet must route to the renderer's
// guided GitInitDialog instead of the dead-end native error box, for every entry
// point that funnels through handleDirectoryOpen (Dock drop, Cmd+O, Recent).
describe("handleDirectoryOpen non-repository folders", () => {
  const FOLDER = "/repos/not-a-repo";

  function targetWindowStub(): Electron.BrowserWindow {
    return { id: 3, isDestroyed: () => false } as unknown as Electron.BrowserWindow;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    // `clearAllMocks` drops call history but keeps implementations, so restore
    // the defaults the per-test overrides below replace.
    mockWebContents.isDestroyed.mockReturnValue(false);
    mockWebContents.isLoadingMainFrame.mockReturnValue(false);
    getAppWebContentsMock.mockImplementation(() => mockWebContents);
    windowRefMock.getWindowRegistry.mockReturnValue(undefined);
  });

  it("opens the guided dialog instead of the native error box", async () => {
    projectStoreMock.addProject.mockRejectedValue(
      new AppError({ code: "NOT_A_GIT_REPO", message: `Not a git repository: ${FOLDER}` })
    );

    await handleDirectoryOpen(FOLDER, targetWindowStub());

    expect(mockWebContents.send).toHaveBeenCalledTimes(1);
    expect(mockWebContents.send).toHaveBeenCalledWith(CHANNELS.PROJECT_OPEN_GIT_INIT_DIALOG, {
      directoryPath: FOLDER,
    });
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
  });

  it("defers the send until the renderer finishes loading", async () => {
    mockWebContents.isLoadingMainFrame.mockReturnValue(true);
    projectStoreMock.addProject.mockRejectedValue(
      new AppError({ code: "NOT_A_GIT_REPO", message: "Not a git repository" })
    );

    await handleDirectoryOpen(FOLDER, targetWindowStub());

    // A cold-launch Dock drop opens the folder while the window is still
    // loading; Electron drops sends made before `did-finish-load` with no queue.
    expect(mockWebContents.send).not.toHaveBeenCalled();
    expect(mockWebContents.once).toHaveBeenCalledTimes(1);

    const [event, deferredSend] = mockWebContents.once.mock.calls[0] as [string, () => void];
    expect(event).toBe("did-finish-load");

    deferredSend();
    expect(mockWebContents.send).toHaveBeenCalledWith(CHANNELS.PROJECT_OPEN_GIT_INIT_DIALOG, {
      directoryPath: FOLDER,
    });
  });

  it("drops the deferred send if the renderer is destroyed before it fires", async () => {
    mockWebContents.isLoadingMainFrame.mockReturnValue(true);
    projectStoreMock.addProject.mockRejectedValue(
      new AppError({ code: "NOT_A_GIT_REPO", message: "Not a git repository" })
    );

    await handleDirectoryOpen(FOLDER, targetWindowStub());

    const [, deferredSend] = mockWebContents.once.mock.calls[0] as [string, () => void];
    mockWebContents.isDestroyed.mockReturnValue(true);
    deferredSend();

    expect(mockWebContents.send).not.toHaveBeenCalled();
  });

  it("does not hijack unrelated structured errors", async () => {
    // Guards the `error.code` half of the condition: matching on `isAppError`
    // alone would route a genuine failure into git-init setup and swallow it.
    projectStoreMock.addProject.mockRejectedValue(
      new AppError({ code: "INTERNAL", message: "Something else broke" })
    );

    await handleDirectoryOpen(FOLDER, targetWindowStub());

    expect(mockWebContents.send).not.toHaveBeenCalled();
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1);
  });

  it("sends to the window the open came from, not a global one", async () => {
    const otherWindowContents = {
      isDestroyed: () => false,
      isLoadingMainFrame: () => false,
      send: vi.fn(),
    };
    getAppWebContentsMock.mockImplementation((win: { id: number }) =>
      win.id === 3 ? mockWebContents : otherWindowContents
    );
    projectStoreMock.addProject.mockRejectedValue(
      new AppError({ code: "NOT_A_GIT_REPO", message: "Not a git repository" })
    );

    await handleDirectoryOpen(FOLDER, targetWindowStub());

    expect(mockWebContents.send).toHaveBeenCalledTimes(1);
    expect(otherWindowContents.send).not.toHaveBeenCalled();
  });

  it("gives up if the window closes while the folder is being resolved", async () => {
    // `addProject` is async, so the user can close the window mid-flight; the
    // renderer lookup must not run against a dead window.
    let destroyed = false;
    projectStoreMock.addProject.mockImplementation(() => {
      destroyed = true;
      return Promise.reject(
        new AppError({ code: "NOT_A_GIT_REPO", message: "Not a git repository" })
      );
    });
    const closingWindow = {
      id: 3,
      isDestroyed: () => destroyed,
    } as unknown as Electron.BrowserWindow;

    await handleDirectoryOpen(FOLDER, closingWindow);

    expect(getAppWebContentsMock).not.toHaveBeenCalled();
    expect(mockWebContents.send).not.toHaveBeenCalled();
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
  });

  it("keys the guided path to the error code, not the message text", async () => {
    // An untyped error that merely mentions the phrase (e.g. surfaced by some
    // other git call) must keep the old native-dialog behavior — only the
    // structured NOT_A_GIT_REPO code means "this folder can be initialized".
    projectStoreMock.addProject.mockRejectedValue(new Error("Not a git repository: elsewhere"));

    await handleDirectoryOpen(FOLDER, targetWindowStub());

    expect(mockWebContents.send).not.toHaveBeenCalled();
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1);
  });
});

describe("Finder Quick Action menu item (#11406)", () => {
  const ITEM_LABEL = 'Install "Open in Daintree" Quick Action';
  const originalPlatform = process.platform;

  function setPlatform(platform: string): void {
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
  }

  const REMOVE_ITEM_LABEL = 'Remove "Open in Daintree" Quick Action';

  function buildAndFind(
    label: string = ITEM_LABEL
  ): Electron.MenuItemConstructorOptions | undefined {
    capturedTemplate = [];
    createApplicationMenu(mockBrowserWindow as unknown as Electron.BrowserWindow);
    return findMenuItem(capturedTemplate, "Terminal", label);
  }

  async function clickItem(label: string): Promise<void> {
    const item = buildAndFind(label);
    await item!.click!(
      {} as Electron.MenuItem,
      mockBrowserWindow as unknown as Electron.BaseWindow,
      {} as Electron.KeyboardEvent
    );
  }

  function lastToast(): { type: string; title: string; message: string } | undefined {
    const call = mockWebContents.send.mock.calls.find(
      ([channel]) => channel === "notification:show-toast"
    );
    return call?.[1] as { type: string; title: string; message: string } | undefined;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    finderQuickActionInstallMock.mockReset();
    finderQuickActionRemoveMock.mockReset();
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
  });

  it("is enabled only on macOS", () => {
    setPlatform("darwin");
    expect(buildAndFind()?.enabled).toBe(true);

    // The Quick Action is a Finder feature; Windows and Linux reach the same
    // folder-open flow through their own installer/desktop-entry wiring.
    for (const platform of ["win32", "linux"]) {
      setPlatform(platform);
      expect(buildAndFind()?.enabled).toBe(false);
    }
  });

  it("installs the Quick Action and reports where it landed", async () => {
    setPlatform("darwin");
    const installPath = "/home/test/Library/Services/Open in Daintree.workflow";
    finderQuickActionInstallMock.mockResolvedValue(installPath);

    const item = buildAndFind();
    await item!.click!(
      {} as Electron.MenuItem,
      mockBrowserWindow as unknown as Electron.BaseWindow,
      {} as Electron.KeyboardEvent
    );

    expect(finderQuickActionInstallMock).toHaveBeenCalledOnce();
    const toast = mockWebContents.send.mock.calls.find(
      ([channel]) => channel === "notification:show-toast"
    );
    expect(toast?.[1]).toMatchObject({ type: "success", title: "Quick Action installed" });
    // The path is the only way a user can find or remove the installed bundle.
    expect((toast?.[1] as { message: string }).message).toContain(installPath);
  });

  it("surfaces an install failure instead of reporting success", async () => {
    setPlatform("darwin");
    finderQuickActionInstallMock.mockRejectedValue(new Error("Services directory is read-only"));

    const item = buildAndFind();
    await item!.click!(
      {} as Electron.MenuItem,
      mockBrowserWindow as unknown as Electron.BaseWindow,
      {} as Electron.KeyboardEvent
    );

    const toast = mockWebContents.send.mock.calls.find(
      ([channel]) => channel === "notification:show-toast"
    );
    expect(toast?.[1]).toMatchObject({ type: "error" });
    // The underlying reason must reach the user, not just a generic failure.
    expect((toast?.[1] as { message: string }).message).toContain("read-only");
  });

  it("offers removal alongside the install, on macOS only", () => {
    // Nothing else uninstalls the bundle: it lives in ~/Library/Services, which
    // the app installer never owns, so this menu item is the only inverse.
    setPlatform("darwin");
    expect(buildAndFind(REMOVE_ITEM_LABEL)?.enabled).toBe(true);

    for (const platform of ["win32", "linux"]) {
      setPlatform(platform);
      expect(buildAndFind(REMOVE_ITEM_LABEL)?.enabled).toBe(false);
    }
  });

  it("reports where the Quick Action was removed from", async () => {
    setPlatform("darwin");
    const quickActionPath = "/home/test/Library/Services/Open in Daintree.workflow";
    finderQuickActionRemoveMock.mockResolvedValue({ removed: true, path: quickActionPath });

    await clickItem(REMOVE_ITEM_LABEL);

    expect(finderQuickActionRemoveMock).toHaveBeenCalledOnce();
    expect(lastToast()).toMatchObject({ type: "success", title: "Quick Action removed" });
    expect(lastToast()?.message).toContain(quickActionPath);
  });

  it("does not claim a removal when nothing was installed", async () => {
    setPlatform("darwin");
    const quickActionPath = "/home/test/Library/Services/Open in Daintree.workflow";
    finderQuickActionRemoveMock.mockResolvedValue({ removed: false, path: quickActionPath });

    await clickItem(REMOVE_ITEM_LABEL);

    // Same happy path, different truth — the title must not say something was
    // removed when the service found nothing there.
    expect(lastToast()?.title).not.toBe("Quick Action removed");
    expect(lastToast()?.message).toContain(quickActionPath);
  });

  it("surfaces a removal failure instead of reporting success", async () => {
    setPlatform("darwin");
    finderQuickActionRemoveMock.mockRejectedValue(new Error("Operation not permitted"));

    await clickItem(REMOVE_ITEM_LABEL);

    expect(lastToast()).toMatchObject({ type: "error" });
    expect(lastToast()?.message).toContain("not permitted");
  });
});

// #11409: a failed open must explain itself in plain language, name the folder,
// and offer a way out — never hand the user simple-git's or GitService's
// internal wording in a dead-end OK box.
describe("Install Daintree Command Line Tool menu item (#17931)", () => {
  const originalPlatform = process.platform;

  function itemOn(platform: string): Electron.MenuItemConstructorOptions | undefined {
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
    capturedTemplate = [];
    applicationMenu.installed = null;
    createApplicationMenu(mockBrowserWindow as unknown as Electron.BrowserWindow);
    return findMenuItem(capturedTemplate, "Terminal", "Install Daintree Command Line Tool");
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
  });

  it("is shown and actionable where it installs the command", () => {
    for (const platform of ["darwin", "linux"]) {
      const item = itemOn(platform);
      expect(item, platform).toBeDefined();
      expect(item!.visible, platform).not.toBe(false);
      expect(item!.enabled, platform).not.toBe(false);
    }
  });

  it("isn't shown on Windows, whose installer puts the command on PATH", () => {
    expect(itemOn("win32")?.visible).toBe(false);
  });
});

describe("handleDirectoryOpen failure dialogs", () => {
  const FOLDER = "/Volumes/Archive/repos/alpha";

  function targetWindowStub(): Electron.BrowserWindow {
    return { id: 3, isDestroyed: () => false } as unknown as Electron.BrowserWindow;
  }

  /**
   * Read the options of the single dialog shown. Fields are pulled reflectively
   * because the mocked `showMessageBox` resolves to the one-argument overload,
   * so the window-plus-options call this code makes isn't indexable as a tuple.
   */
  function shownDialog(): {
    title: string;
    message: string;
    detail: string;
    buttons: string[];
    defaultId: number;
    cancelId: number;
  } {
    const calls: unknown[][] = vi.mocked(dialog.showMessageBox).mock.calls;
    expect(calls).toHaveLength(1);
    const options = calls[0]?.[1];
    if (typeof options !== "object" || options === null) {
      throw new Error("expected showMessageBox to receive options");
    }
    const buttons: unknown = Reflect.get(options, "buttons");
    return {
      title: String(Reflect.get(options, "title")),
      message: String(Reflect.get(options, "message")),
      detail: String(Reflect.get(options, "detail")),
      buttons: Array.isArray(buttons) ? buttons.map(String) : [],
      defaultId: Number(Reflect.get(options, "defaultId")),
      cancelId: Number(Reflect.get(options, "cancelId")),
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockWebContents.isDestroyed.mockReturnValue(false);
    mockWebContents.isLoadingMainFrame.mockReturnValue(false);
    getAppWebContentsMock.mockImplementation(() => mockWebContents);
    windowRefMock.getWindowRegistry.mockReturnValue(undefined);
    projectStoreMock.getProjectByPath.mockResolvedValue(null);
    vi.mocked(dialog.showMessageBox).mockResolvedValue({
      response: 1,
      checkboxChecked: false,
    });
  });

  it.each([
    ["NOT_FOUND"],
    ["NOT_A_DIRECTORY"],
    ["PERMISSION"],
    ["GIT_NOT_INSTALLED"],
    ["PROJECT_OPEN_FAILED"],
    ["INVALID_PATH"],
  ] as const)("never leaks internals when the open fails with %s", async (code) => {
    projectStoreMock.addProject.mockRejectedValue(
      new AppError({
        code,
        // Whatever internal wording rides along on the error must not reach the
        // dialog — this string is exactly what #11409 reported seeing.
        message: "Git operation failed: getRepositoryRoot\nCannot use simple-git on a directory",
      })
    );

    await handleDirectoryOpen(FOLDER, targetWindowStub());

    const opts = shownDialog();
    const shown = `${opts.title} ${opts.message} ${opts.detail}`;
    for (const banned of ["simple-git", "getRepositoryRoot", "Git operation failed"]) {
      expect(shown).not.toContain(banned);
    }
  });

  it("names the folder that failed", async () => {
    projectStoreMock.addProject.mockRejectedValue(
      new AppError({ code: "NOT_FOUND", message: "gone" })
    );

    await handleDirectoryOpen(FOLDER, targetWindowStub());

    expect(shownDialog().detail).toContain(FOLDER);
  });

  it("offers one recovery action and a way out, defaulting to the way out", async () => {
    projectStoreMock.addProject.mockRejectedValue(
      new AppError({ code: "PERMISSION", message: "denied" })
    );

    await handleDirectoryOpen(FOLDER, targetWindowStub());

    const opts = shownDialog();
    expect(opts.buttons).toHaveLength(2);
    expect(opts.buttons[1]).toBe("Cancel");
    // Never a dead-end OK box, and never a destructive default.
    expect(opts.buttons[0]).not.toBe("OK");
    expect(opts.defaultId).toBe(1);
    expect(opts.cancelId).toBe(1);
  });

  describe("a project another window keeps cached and can't let go of (#16724)", () => {
    it("says where it is and what holds it there, never the folder copy", async () => {
      projectStoreMock.addProject.mockRejectedValue(cachedViewBusy("alpha", "assistant"));

      await handleDirectoryOpen(FOLDER, targetWindowStub());

      const opts = shownDialog();
      expect(opts.title).toBe("Couldn't open project");
      expect(opts.detail).toContain('"alpha" is open in another window');
      expect(opts.detail).toContain("Assistant");
      expect(opts.detail.toLowerCase()).not.toContain("drive");
      expect(opts.buttons).toEqual(["Show in other window", "Cancel"]);
      expect(opts.cancelId).toBe(1);
    });

    it("brings the window keeping it to the project only once the person chooses that", async () => {
      const PROJECT = { id: "project-alpha", name: "alpha", path: FOLDER };
      const ownerWindow = {
        id: 4,
        isDestroyed: () => false,
        isMinimized: () => false,
        show: vi.fn(),
        focus: vi.fn(),
      };
      const ownerAppWebContents = {
        isDestroyed: () => false,
        isLoadingMainFrame: () => false,
        send: vi.fn(),
        once: vi.fn(),
      };
      const liveView = { webContents: { isDestroyed: () => false } };
      const ownerManager = {
        getActiveProjectId: () => "elsewhere",
        getOutgoingBridgeProjectId: () => null,
        getAllViews: () => [
          { projectId: "elsewhere", view: liveView },
          { projectId: PROJECT.id, view: liveView },
        ],
        releaseCachedView: vi.fn(() => false),
        getCachedViewReleaseBlock: vi.fn(() => "assistant" as const),
      };
      windowRefMock.getWindowRegistry.mockReturnValue({
        getByWindowId: () => undefined,
        all: () => [
          {
            windowId: 4,
            browserWindow: ownerWindow,
            services: { projectViewManager: ownerManager },
          },
        ],
      });
      getAppWebContentsMock.mockImplementation((win) =>
        win.id === 4 ? ownerAppWebContents : mockWebContents
      );
      projectStoreMock.addProject.mockResolvedValue(PROJECT);
      vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({
        response: 0,
        checkboxChecked: false,
      });

      await handleDirectoryOpen(FOLDER, targetWindowStub());

      // The first open met the hold and said so, moving nothing.
      expect(shownDialog().buttons).toEqual(["Show in other window", "Cancel"]);
      expect(ownerManager.releaseCachedView).toHaveBeenCalledTimes(1);
      // The choice had that window's own renderer switch, its cached view kept.
      expect(ownerAppWebContents.send).toHaveBeenCalledExactlyOnceWith(CHANNELS.MENU_ACTION, {
        actionId: "project.switch",
        args: { projectId: PROJECT.id },
      });
      expect(ownerWindow.focus).toHaveBeenCalled();
      expect(projectStoreMock.addProject).toHaveBeenCalledTimes(2);
    });

    it("offers a retry only for a hold that clears on its own, and retries the same folder", async () => {
      projectStoreMock.addProject
        .mockRejectedValueOnce(cachedViewBusy("alpha", "mcp"))
        .mockRejectedValueOnce(new Error("stop here"));
      vi.mocked(dialog.showMessageBox)
        .mockResolvedValueOnce({ response: 0, checkboxChecked: false })
        .mockResolvedValueOnce({ response: 1, checkboxChecked: false });

      await handleDirectoryOpen(FOLDER, targetWindowStub());

      const calls: unknown[][] = vi.mocked(dialog.showMessageBox).mock.calls;
      expect(Reflect.get(calls[0]?.[1] as object, "buttons")).toEqual(["Try again", "Cancel"]);
      expect(projectStoreMock.addProject).toHaveBeenNthCalledWith(2, FOLDER);
    });

    it("offers nothing to press for a lasting hold it can't show from here", async () => {
      projectStoreMock.addProject.mockRejectedValueOnce(
        cachedViewBusy("alpha", "unsaved-work", { showable: false })
      );
      vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({
        response: 0,
        checkboxChecked: false,
      });

      await handleDirectoryOpen(FOLDER, targetWindowStub());

      expect(shownDialog().buttons).toEqual(["OK"]);
      expect(projectStoreMock.addProject).toHaveBeenCalledTimes(1);
    });
  });

  it("keeps a raw error from reaching the dialog even when it isn't classified", async () => {
    // The pre-#11409 fallback assigned `error.message` straight to the dialog,
    // so an unclassified failure was the leak. It must now render safe copy.
    projectStoreMock.addProject.mockRejectedValue(
      new Error("Git operation failed: getRepositoryRoot")
    );

    await handleDirectoryOpen(FOLDER, targetWindowStub());

    const opts = shownDialog();
    expect(`${opts.message} ${opts.detail}`).not.toContain("getRepositoryRoot");
    expect(opts.buttons[0]).toBe("Try again");
  });

  describe("a missing Recent Projects entry", () => {
    const PROJECT = { id: "project-a", path: FOLDER };

    beforeEach(() => {
      projectStoreMock.getProjectByPath.mockResolvedValue(PROJECT);
      projectStoreMock.addProject.mockRejectedValue(
        new AppError({ code: "NOT_FOUND", message: "gone" })
      );
      removeProjectWithCleanupMock.mockResolvedValue(undefined);
    });

    it("offers to remove the dead row instead of a folder picker", async () => {
      await handleDirectoryOpen(FOLDER, targetWindowStub());

      expect(shownDialog().buttons[0]).toBe("Remove from recent");
    });

    it("removes it through the full teardown when confirmed", async () => {
      vi.mocked(dialog.showMessageBox).mockResolvedValue({
        response: 0,
        checkboxChecked: false,
      });

      await handleDirectoryOpen(FOLDER, targetWindowStub());

      // Must go through the shared cleanup (PTY journal, window-state prune,
      // broadcast, menu refresh), not a bare row delete that orphans them.
      expect(removeProjectWithCleanupMock).toHaveBeenCalledTimes(1);
      expect(removeProjectWithCleanupMock.mock.calls[0][0]).toBe(PROJECT.id);
    });

    it("removes nothing when the user cancels", async () => {
      await handleDirectoryOpen(FOLDER, targetWindowStub());

      expect(removeProjectWithCleanupMock).not.toHaveBeenCalled();
    });

    it("does not offer removal for a folder that is only unreachable", async () => {
      // A timeout or an I/O error proves the path didn't respond, not that it's
      // gone — deleting the project row on that evidence would destroy state.
      projectStoreMock.addProject.mockRejectedValue(
        new AppError({ code: "PROJECT_OPEN_FAILED", message: "timed out" })
      );

      await handleDirectoryOpen(FOLDER, targetWindowStub());

      expect(shownDialog().buttons[0]).toBe("Try again");
    });

    it("does not offer removal for a path that isn't a known project", async () => {
      projectStoreMock.getProjectByPath.mockResolvedValue(null);

      await handleDirectoryOpen(FOLDER, targetWindowStub());

      expect(shownDialog().buttons[0]).toBe("Choose another folder");
    });

    it("says what removing the project actually discards", async () => {
      await handleDirectoryOpen(FOLDER, targetWindowStub());

      // Removal drops saved state, so the dialog must not present it as merely
      // tidying up a list.
      expect(shownDialog().detail).toContain("settings");
    });

    it("tells the user when the removal is refused", async () => {
      // Removal fails closed when the pty-host can't confirm the project's
      // terminals stopped; logging that alone leaves the row with no
      // explanation.
      vi.mocked(dialog.showMessageBox).mockResolvedValue({
        response: 0,
        checkboxChecked: false,
      });
      removeProjectWithCleanupMock.mockRejectedValue(
        new AppError({ code: "INTERNAL", message: "Couldn't confirm the terminals stopped" })
      );

      await handleDirectoryOpen(FOLDER, targetWindowStub());

      const calls: unknown[][] = vi.mocked(dialog.showMessageBox).mock.calls;
      expect(calls).toHaveLength(2);
      const followUp = calls[1]?.[1];
      if (typeof followUp !== "object" || followUp === null) {
        throw new Error("expected a follow-up dialog");
      }
      expect(String(Reflect.get(followUp, "detail"))).toContain(
        "Couldn't confirm the terminals stopped"
      );
    });

    it("still shows the failure when the project lookup itself fails", async () => {
      // The lookup only decides which recovery to offer; losing it must not
      // swallow the error the user needs to see.
      projectStoreMock.getProjectByPath.mockRejectedValue(new Error("db is down"));

      await handleDirectoryOpen(FOLDER, targetWindowStub());

      expect(shownDialog().buttons[0]).toBe("Choose another folder");
      expect(removeProjectWithCleanupMock).not.toHaveBeenCalled();
    });

    it("rebuilds the menu so the removed row leaves Recent Projects", async () => {
      vi.mocked(dialog.showMessageBox).mockResolvedValue({
        response: 0,
        checkboxChecked: false,
      });
      vi.mocked(Menu.setApplicationMenu).mockClear();

      await handleDirectoryOpen(FOLDER, targetWindowStub());

      // Recent Projects is a static submenu; without a rebuild the dead entry
      // stays clickable after the user removes it.
      expect(Menu.setApplicationMenu).toHaveBeenCalled();
    });
  });

  describe("choosing a different folder", () => {
    beforeEach(() => {
      projectStoreMock.addProject.mockRejectedValue(
        new AppError({ code: "NOT_A_DIRECTORY", message: "a file" })
      );
      vi.mocked(dialog.showMessageBox).mockResolvedValue({
        response: 0,
        checkboxChecked: false,
      });
    });

    it("opens the picker and opens what the user chooses", async () => {
      vi.mocked(dialog.showOpenDialog).mockResolvedValue({
        canceled: false,
        filePaths: ["/repos/elsewhere"],
      });
      projectStoreMock.addProject
        .mockRejectedValueOnce(new AppError({ code: "NOT_A_DIRECTORY", message: "a file" }))
        .mockResolvedValueOnce({ id: "project-b", path: "/repos/elsewhere" });

      await handleDirectoryOpen(FOLDER, targetWindowStub());

      expect(dialog.showOpenDialog).toHaveBeenCalledTimes(1);
      expect(projectStoreMock.addProject).toHaveBeenLastCalledWith("/repos/elsewhere");
    });

    it("does nothing further when the picker is cancelled", async () => {
      vi.mocked(dialog.showOpenDialog).mockResolvedValue({ canceled: true, filePaths: [] });

      await handleDirectoryOpen(FOLDER, targetWindowStub());

      expect(projectStoreMock.addProject).toHaveBeenCalledTimes(1);
    });
  });

  it("retries the same folder when the user asks to try again", async () => {
    vi.mocked(dialog.showMessageBox).mockResolvedValue({
      response: 0,
      checkboxChecked: false,
    });
    projectStoreMock.addProject
      .mockRejectedValueOnce(new AppError({ code: "PERMISSION", message: "denied" }))
      .mockResolvedValueOnce({ id: "project-a", path: FOLDER });

    await handleDirectoryOpen(FOLDER, targetWindowStub());

    expect(projectStoreMock.addProject).toHaveBeenCalledTimes(2);
    expect(projectStoreMock.addProject.mock.calls[1][0]).toBe(FOLDER);
  });

  it("shows nothing if the window closed while the failure was being classified", async () => {
    let destroyed = false;
    projectStoreMock.addProject.mockImplementation(() => {
      destroyed = true;
      return Promise.reject(new AppError({ code: "NOT_FOUND", message: "gone" }));
    });

    await handleDirectoryOpen(FOLDER, {
      id: 3,
      isDestroyed: () => destroyed,
    } as unknown as Electron.BrowserWindow);

    expect(dialog.showMessageBox).not.toHaveBeenCalled();
  });
});

describe("Help menu plugin tours (#12773)", () => {
  afterEach(() => {
    vi.mocked(getPluginTours).mockReturnValue([]);
    getProjectForWebContentsMock.mockReturnValue(null);
    isPluginVisibleInProjectMock.mockReturnValue(true);
  });

  function helpItems(): Electron.MenuItemConstructorOptions[] {
    capturedTemplate = [];
    // A fresh build each time, so there is a template to read even when the
    // menu would not have changed.
    applicationMenu.installed = null;
    createApplicationMenu(mockBrowserWindow as unknown as Electron.BrowserWindow);
    const help = capturedTemplate.find((m) => m.role === "help");
    return help!.submenu as Electron.MenuItemConstructorOptions[];
  }

  const tour = (id: string, title: string, panelKind?: string) => ({
    id,
    pluginId: "acme.site",
    pluginName: "Acme Site Builder",
    title,
    moduleUrl: "plugin://pi-1/__dtv-1/dist/tour.js",
    chapters: [],
    ...(panelKind ? { panelKind } : {}),
  });

  it("lists plugin tours after the Daintree Tour under the plugin's name, panel tours excepted", () => {
    vi.mocked(getPluginTours).mockReturnValue([
      tour("acme.site.welcome", "Welcome Tour"),
      tour("acme.site.panel", "Panel Tour", "site-builder"),
    ]);
    const labels = helpItems().map((item) => item.label);
    const at = labels.indexOf("Daintree Tour");
    expect(labels.slice(at, at + 3)).toEqual([
      "Daintree Tour",
      "Acme Site Builder: Welcome Tour",
      "Keyboard Shortcuts",
    ]);
  });

  it("opens the tour it names through help.tour.show", () => {
    vi.mocked(getPluginTours).mockReturnValue([tour("acme.site.welcome", "Welcome Tour")]);
    const item = helpItems().find((i) => i.label === "Acme Site Builder: Welcome Tour");
    item!.click!(
      {} as Electron.MenuItem,
      mockBrowserWindow as unknown as Electron.BaseWindow,
      {} as Electron.KeyboardEvent
    );
    expect(mockWebContents.send).toHaveBeenCalledWith("menu-action", {
      actionId: "help.tour.show",
      args: { tourId: "acme.site.welcome" },
    });
  });

  it("drops a tour whose plugin is hidden in this window's project", () => {
    vi.mocked(getPluginTours).mockReturnValue([tour("acme.site.welcome", "Welcome Tour")]);
    getProjectForWebContentsMock.mockReturnValue("project-a");
    isPluginVisibleInProjectMock.mockImplementation(
      (pluginId, projectId) => !(pluginId === "acme.site" && projectId === "project-a")
    );
    expect(helpItems().some((i) => i.label === "Acme Site Builder: Welcome Tour")).toBe(false);

    getProjectForWebContentsMock.mockReturnValue("project-b");
    expect(helpItems().some((i) => i.label === "Acme Site Builder: Welcome Tour")).toBe(true);
  });

  it("lists a project plugin's tour only in the project that owns it", () => {
    const projectTour = {
      ...tour("acme.proj.welcome", "Project Tour"),
      pluginId: "project__a__acme",
    };
    vi.mocked(getPluginTours).mockReturnValue([projectTour]);
    getPluginToursForProjectMock.mockImplementation((projectId: string | null) =>
      projectId === "a" ? [projectTour] : []
    );
    const label = "Acme Site Builder: Project Tour";

    getProjectForWebContentsMock.mockReturnValue("a");
    expect(helpItems().some((i) => i.label === label)).toBe(true);

    getProjectForWebContentsMock.mockReturnValue("b");
    expect(helpItems().some((i) => i.label === label)).toBe(false);

    getProjectForWebContentsMock.mockReturnValue(null);
    expect(helpItems().some((i) => i.label === label)).toBe(false);
  });
});

describe("plugin menu items in a project that hides the plugin (#13765)", () => {
  afterEach(() => {
    vi.mocked(getPluginMenuItems).mockReturnValue([]);
    vi.mocked(getPluginTours).mockReturnValue([]);
    getProjectForWebContentsMock.mockReturnValue(null);
    getAppWebContentsMock.mockImplementation(() => mockWebContents);
    isPluginVisibleInProjectMock.mockReturnValue(true);
    windowRefMock.getWindowRegistry.mockReturnValue(null);
  });

  function submenuLabels(role: string): unknown[] {
    capturedTemplate = [];
    createApplicationMenu(mockBrowserWindow as unknown as Electron.BrowserWindow);
    const menu = capturedTemplate.find((m) => m.role === role);
    return (menu!.submenu as Electron.MenuItemConstructorOptions[]).map((i) => i.label);
  }

  it("drops a hidden plugin's items from this window's menus and keeps them elsewhere", () => {
    vi.mocked(getPluginMenuItems).mockReturnValue([
      {
        pluginId: "acme.site",
        item: { label: "Acme Docs", actionId: "app.settings", location: "help" },
      },
      {
        pluginId: "acme.other",
        item: { label: "Other Docs", actionId: "app.settings", location: "help" },
      },
    ]);
    getProjectForWebContentsMock.mockReturnValue("project-a");
    isPluginVisibleInProjectMock.mockImplementation(
      (pluginId, projectId) => !(pluginId === "acme.site" && projectId === "project-a")
    );

    const hiddenHere = submenuLabels("help");
    expect(hiddenHere).not.toContain("Acme Docs");
    expect(hiddenHere).toContain("Other Docs");

    getProjectForWebContentsMock.mockReturnValue("project-b");
    expect(submenuLabels("help")).toContain("Acme Docs");
  });

  it("rebuilds for a project switch or focus change only when it changes which plugins show", () => {
    vi.mocked(getPluginMenuItems).mockReturnValue([
      {
        pluginId: "acme.site",
        item: { label: "Acme Docs", actionId: "app.settings", location: "help" },
      },
    ]);
    isPluginVisibleInProjectMock.mockImplementation(
      (pluginId, projectId) => !(pluginId === "acme.site" && projectId === "project-a")
    );
    const win = mockBrowserWindow as unknown as Electron.BrowserWindow;
    getProjectForWebContentsMock.mockReturnValue("project-b");
    createApplicationMenu(win);
    const builds = vi.mocked(Menu.setApplicationMenu);
    builds.mockClear();

    // Another project that hides nothing builds the same menu: leave it alone,
    // so a switch never dismisses a menu the user has open for no reason.
    getProjectForWebContentsMock.mockReturnValue("project-c");
    rebuildApplicationMenuIfStale(win);
    expect(builds).not.toHaveBeenCalled();

    getProjectForWebContentsMock.mockReturnValue("project-a");
    rebuildApplicationMenuIfStale(win);
    expect(builds).toHaveBeenCalledTimes(1);
    const help = capturedTemplate.find((m) => m.role === "help")!;
    expect(
      (help.submenu as Electron.MenuItemConstructorOptions[]).map((i) => i.label)
    ).not.toContain("Acme Docs");

    rebuildApplicationMenuIfStale(win);
    expect(builds).toHaveBeenCalledTimes(1);

    getProjectForWebContentsMock.mockReturnValue("project-b");
    rebuildApplicationMenuIfStale(win);
    expect(builds).toHaveBeenCalledTimes(2);
  });

  it("counts a hidden plugin's Help tour as a change even when other plugins' items still show", () => {
    vi.mocked(getPluginMenuItems).mockReturnValue([
      {
        pluginId: "acme.docs",
        item: { label: "Acme Docs", actionId: "app.settings", location: "help" },
      },
    ]);
    vi.mocked(getPluginTours).mockReturnValue([
      {
        id: "acme.site.welcome",
        pluginId: "acme.site",
        pluginName: "Acme Site Builder",
        title: "Welcome Tour",
        moduleUrl: "plugin://pi-1/__dtv-1/dist/tour.js",
        chapters: [],
      },
    ]);
    isPluginVisibleInProjectMock.mockImplementation(
      (pluginId, projectId) => !(pluginId === "acme.site" && projectId === "project-a")
    );
    const win = mockBrowserWindow as unknown as Electron.BrowserWindow;
    getProjectForWebContentsMock.mockReturnValue("project-b");
    createApplicationMenu(win);
    const builds = vi.mocked(Menu.setApplicationMenu);
    builds.mockClear();

    getProjectForWebContentsMock.mockReturnValue("project-a");
    rebuildApplicationMenuIfStale(win);
    rebuildApplicationMenuIfStale(win);

    expect(builds).toHaveBeenCalledTimes(1);
    const help = capturedTemplate.find((m) => m.role === "help")!;
    const labels = (help.submenu as Electron.MenuItemConstructorOptions[]).map((i) => i.label);
    expect(labels).toContain("Acme Docs");
    expect(labels).not.toContain("Acme Site Builder: Welcome Tour");
  });

  it("rebuilds when a switch of project changes which project plugin's tours show", () => {
    const projectTour = {
      id: "acme.proj.welcome",
      pluginId: "project__a__acme",
      pluginName: "Acme",
      title: "Project Tour",
      moduleUrl: "plugin://pi-1/__dtv-1/dist/tour.js",
      chapters: [],
    };
    vi.mocked(getPluginTours).mockReturnValue([projectTour]);
    getPluginToursForProjectMock.mockImplementation((projectId: string | null) =>
      projectId === "a" ? [projectTour] : []
    );
    const win = mockBrowserWindow as unknown as Electron.BrowserWindow;
    getProjectForWebContentsMock.mockReturnValue("b");
    createApplicationMenu(win);
    const builds = vi.mocked(Menu.setApplicationMenu);
    builds.mockClear();

    getProjectForWebContentsMock.mockReturnValue("a");
    rebuildApplicationMenuIfStale(win);
    expect(builds).toHaveBeenCalledTimes(1);

    rebuildApplicationMenuIfStale(win);
    expect(builds).toHaveBeenCalledTimes(1);
  });

  it("filters by the most recently focused window's project, whichever window the build names", () => {
    vi.mocked(getPluginMenuItems).mockReturnValue([
      {
        pluginId: "acme.site",
        item: { label: "Acme Docs", actionId: "app.settings", location: "help" },
      },
    ]);
    isPluginVisibleInProjectMock.mockImplementation(
      (pluginId, projectId) => !(pluginId === "acme.site" && projectId === "project-a")
    );
    // A keybinding override rebuilds through the window its handler was bound
    // to, which shows project-b; the window the user is in shows project-a.
    const focused = { id: 2, isDestroyed: () => false, getTitle: () => "alpha" };
    const focusedContext = { windowId: 2, browserWindow: focused, services: {} };
    windowRefMock.getWindowRegistry.mockReturnValue({
      getPrimary: () => focusedContext,
      all: () => [focusedContext],
    });
    getAppWebContentsMock.mockImplementation((win) =>
      win.id === 2 ? { id: 22 } : mockWebContents
    );
    getProjectForWebContentsMock.mockImplementation((id) =>
      id === 22 ? "project-a" : "project-b"
    );

    expect(submenuLabels("help")).not.toContain("Acme Docs");
  });
});

describe("a window on a remote host", () => {
  const originalPlatform = process.platform;
  const RECENT = {
    id: "recent-a",
    name: "Recent A",
    path: "/work/recent-a",
    emoji: "🌲",
    lastOpened: 1,
  };
  const windowHosts = {
    windowHost: vi.fn((windowId: number) =>
      windowId === mockBrowserWindow.id ? "studio-01" : "local"
    ),
    viewHost: vi.fn((_webContentsId: number) => "local"),
    switchWindowToLocal: vi.fn(async (_windowId: number, projectId: string) => ({
      outcome: "switched" as const,
      hostId: "local",
      projectId,
    })),
    openHostProjectInNewWindow: vi.fn(),
  };
  let unregister: () => void = () => {};
  const hostWindow = mockBrowserWindow as unknown as Electron.BrowserWindow;

  function fileMenuItem(label: string): Electron.MenuItemConstructorOptions {
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    createApplicationMenu(hostWindow);
    const found = findMenuItem(capturedTemplate, "File", label);
    expect(found).toBeDefined();
    return found!;
  }

  function click(
    entry: Electron.MenuItemConstructorOptions,
    event: Partial<Electron.KeyboardEvent> = {}
  ) {
    return entry.click!(
      {} as Electron.MenuItem,
      mockBrowserWindow as unknown as Electron.BaseWindow,
      event as Electron.KeyboardEvent
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    capturedTemplate = [];
    mockWebContents.isDestroyed.mockReturnValue(false);
    mockWebContents.isLoadingMainFrame.mockReturnValue(false);
    getAppWebContentsMock.mockImplementation(() => mockWebContents);
    windowRefMock.getWindowRegistry.mockReturnValue(null);
    projectStoreMock.getProjectByPath.mockResolvedValue(null);
    unregister = registerRemoteService("windowHosts", windowHosts);
  });

  afterEach(() => {
    unregister();
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    projectStoreMock.getAllProjects.mockReturnValue([]);
  });

  it("opens the host's picker in the window rather than this machine's folder dialog", async () => {
    await click(fileMenuItem("Open Project…"));

    expect(dialog.showOpenDialog).not.toHaveBeenCalled();
    expect(mockWebContents.send).toHaveBeenCalledExactlyOnceWith(CHANNELS.MENU_ACTION, {
      actionId: "project.add",
      args: undefined,
    });
    expect(projectStoreMock.addProject).not.toHaveBeenCalled();
  });

  it("hands Open Project in New Window… to the window's renderer as well", async () => {
    await click(fileMenuItem("Open Project in New Window…"));

    expect(dialog.showOpenDialog).not.toHaveBeenCalled();
    expect(mockWebContents.send).toHaveBeenCalledExactlyOnceWith(CHANNELS.MENU_ACTION, {
      actionId: "project.openInNewWindow",
      args: undefined,
    });
    expect(openFolderInNewWindowMock).not.toHaveBeenCalled();
  });

  it("brings the window back to this machine for an Open Recent entry", async () => {
    projectStoreMock.getAllProjects.mockReturnValue([RECENT]);
    projectStoreMock.addProject.mockResolvedValue({ id: RECENT.id, path: RECENT.path });
    const recent = fileMenuItem("Open Recent").submenu as Electron.MenuItemConstructorOptions[];

    await click(recent[0]!);

    expect(projectStoreMock.addProject).toHaveBeenCalledWith(RECENT.path);
    expect(windowHosts.switchWindowToLocal).toHaveBeenCalledExactlyOnceWith(
      mockBrowserWindow.id,
      RECENT.id
    );
    expect(projectStoreMock.setCurrentProject).not.toHaveBeenCalled();
  });

  it("leaves the window on its host when another window already shows the project", async () => {
    projectStoreMock.addProject.mockResolvedValue({ id: RECENT.id, path: RECENT.path });
    const ownerWindow = {
      id: 4,
      isDestroyed: () => false,
      getTitle: () => "Daintree",
      isMinimized: () => false,
      show: vi.fn(),
      focus: vi.fn(),
    };
    const ownerView = { webContents: { isDestroyed: () => false, focus: vi.fn(), send: vi.fn() } };
    const ownerManager = {
      getActiveProjectId: () => RECENT.id,
      getOutgoingBridgeProjectId: () => null,
      getAllViews: () => [{ projectId: RECENT.id, view: ownerView }],
      getActiveView: () => ownerView,
    };
    windowRefMock.getWindowRegistry.mockReturnValue({
      getByWindowId: () => undefined,
      all: () => [
        { windowId: 4, browserWindow: ownerWindow, services: { projectViewManager: ownerManager } },
      ],
    });

    await handleDirectoryOpen(RECENT.path, hostWindow);

    expect(windowHosts.switchWindowToLocal).not.toHaveBeenCalled();
    expect(ownerWindow.focus).toHaveBeenCalled();
  });

  it("shows a project another window keeps for good in that window, when asked from a new-window open (#16724)", async () => {
    projectStoreMock.getAllProjects.mockReturnValue([RECENT]);
    projectStoreMock.addProject.mockResolvedValue({ id: RECENT.id, path: RECENT.path });
    openFolderInNewWindowMock.mockRejectedValueOnce(cachedViewBusy(RECENT.name, "assistant"));
    vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response: 0, checkboxChecked: false });
    const ownerWindow = {
      id: 4,
      isDestroyed: () => false,
      getTitle: () => "Daintree",
      isMinimized: () => false,
      show: vi.fn(),
      focus: vi.fn(),
    };
    const ownerAppWebContents = {
      isDestroyed: () => false,
      isLoadingMainFrame: () => false,
      send: vi.fn(),
      once: vi.fn(),
    };
    const liveView = { webContents: { isDestroyed: () => false } };
    const ownerManager = {
      getActiveProjectId: () => "elsewhere",
      getOutgoingBridgeProjectId: () => null,
      getAllViews: () => [
        { projectId: "elsewhere", view: liveView },
        { projectId: RECENT.id, view: liveView },
      ],
      releaseCachedView: vi.fn(() => false),
    };
    windowRefMock.getWindowRegistry.mockReturnValue({
      getPrimary: () => undefined,
      getByWindowId: () => undefined,
      all: () => [
        { windowId: 4, browserWindow: ownerWindow, services: { projectViewManager: ownerManager } },
      ],
    });
    getAppWebContentsMock.mockImplementation((win) =>
      win === ownerWindow ? ownerAppWebContents : mockWebContents
    );
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const recent = fileMenuItem("Open Recent").submenu as Electron.MenuItemConstructorOptions[];

    await click(recent[0]!, { metaKey: true });

    expect(dialog.showMessageBox).toHaveBeenCalledExactlyOnceWith(
      mockBrowserWindow,
      expect.objectContaining({ buttons: ["Show in other window", "Cancel"] })
    );
    // That window's own renderer runs the switch; this one stays on its host.
    expect(ownerAppWebContents.send).toHaveBeenCalledExactlyOnceWith(CHANNELS.MENU_ACTION, {
      actionId: "project.switch",
      args: { projectId: RECENT.id },
    });
    expect(ownerWindow.focus).toHaveBeenCalled();
    expect(ownerManager.releaseCachedView).not.toHaveBeenCalled();
    expect(windowHosts.switchWindowToLocal).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it("keeps the person's choice when the window lands on a host while the folder is added (#16724)", async () => {
    let onHost = false;
    const hostOf = (windowId: number) =>
      windowId === mockBrowserWindow.id && onHost ? "studio-01" : "local";
    windowHosts.windowHost.mockImplementation(hostOf);
    projectStoreMock.addProject.mockImplementation(async () => {
      onHost = true;
      return { id: RECENT.id, path: RECENT.path };
    });
    const ownerWindow = {
      id: 4,
      isDestroyed: () => false,
      isMinimized: () => false,
      show: vi.fn(),
      focus: vi.fn(),
    };
    const ownerAppWebContents = {
      isDestroyed: () => false,
      isLoadingMainFrame: () => false,
      send: vi.fn(),
      once: vi.fn(),
    };
    const liveView = { webContents: { isDestroyed: () => false } };
    windowRefMock.getWindowRegistry.mockReturnValue({
      getPrimary: () => undefined,
      getByWindowId: () => undefined,
      all: () => [
        {
          windowId: 4,
          browserWindow: ownerWindow,
          services: {
            projectViewManager: {
              getActiveProjectId: () => "elsewhere",
              getOutgoingBridgeProjectId: () => null,
              getAllViews: () => [
                { projectId: "elsewhere", view: liveView },
                { projectId: RECENT.id, view: liveView },
              ],
            },
          },
        },
      ],
    });
    getAppWebContentsMock.mockImplementation((win) =>
      win.id === 4 ? ownerAppWebContents : mockWebContents
    );
    try {
      await handleDirectoryOpen(RECENT.path, hostWindow, undefined, { showInOtherWindow: true });

      expect(ownerAppWebContents.send).toHaveBeenCalledExactlyOnceWith(CHANNELS.MENU_ACTION, {
        actionId: "project.switch",
        args: { projectId: RECENT.id },
      });
      expect(windowHosts.switchWindowToLocal).not.toHaveBeenCalled();
    } finally {
      windowHosts.windowHost.mockImplementation((windowId: number) =>
        windowId === mockBrowserWindow.id ? "studio-01" : "local"
      );
      projectStoreMock.addProject.mockReset();
    }
  });

  it("opens a folder with no repository in a window on this machine, never the host window's git prompt", async () => {
    projectStoreMock.addProject.mockRejectedValue(
      new AppError({ code: "NOT_A_GIT_REPO", message: "Not a git repository: /work/plain" })
    );

    await handleDirectoryOpen("/work/plain", hostWindow);

    expect(openFolderInNewWindowMock).toHaveBeenCalledExactlyOnceWith(
      "/work/plain",
      mockBrowserWindow.id
    );
    expect(mockWebContents.send).not.toHaveBeenCalled();
    expect(windowHosts.switchWindowToLocal).not.toHaveBeenCalled();
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
  });

  it("shows the view the host window still holds for the project by bringing it back here", async () => {
    projectStoreMock.addProject.mockResolvedValue({ id: RECENT.id, path: RECENT.path });
    const hostManager = {
      getActiveProjectId: () => "studio-01:remote-a",
      getOutgoingBridgeProjectId: () => null,
      getAllViews: () => [
        { projectId: "studio-01:remote-a", view: { webContents: { isDestroyed: () => false } } },
        { projectId: RECENT.id, view: { webContents: { isDestroyed: () => false } } },
      ],
      getActiveView: () => null,
      switchTo: vi.fn(),
    };
    const hostContext = {
      windowId: mockBrowserWindow.id,
      browserWindow: mockBrowserWindow,
      services: { projectViewManager: hostManager },
    };
    windowRefMock.getWindowRegistry.mockReturnValue({
      getByWindowId: (id: number) => (id === mockBrowserWindow.id ? hostContext : undefined),
      getPrimary: () => hostContext,
      all: () => [hostContext],
    });

    await handleDirectoryOpen(RECENT.path, hostWindow);

    expect(windowHosts.switchWindowToLocal).toHaveBeenCalledExactlyOnceWith(
      mockBrowserWindow.id,
      RECENT.id
    );
    expect(hostManager.switchTo).not.toHaveBeenCalled();
    expect(mockWebContents.send).not.toHaveBeenCalled();
    // The menu rebuild after the switch ran to the end rather than into the catch.
    expect(Menu.setApplicationMenu).toHaveBeenCalled();
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
  });

  it("comes back to this machine when a host switch lands while the folder is being added", async () => {
    // On this machine at entry; on studio-01 by the time the folder is added.
    windowHosts.windowHost.mockReturnValueOnce("local");
    projectStoreMock.addProject.mockResolvedValue({ id: RECENT.id, path: RECENT.path });

    await handleDirectoryOpen(RECENT.path, hostWindow);

    expect(windowHosts.switchWindowToLocal).toHaveBeenCalledExactlyOnceWith(
      mockBrowserWindow.id,
      RECENT.id
    );
    expect(projectStoreMock.setCurrentProject).not.toHaveBeenCalled();
  });

  it("says so when the window for a folder with no repository can't open", async () => {
    projectStoreMock.addProject.mockRejectedValue(
      new AppError({ code: "NOT_A_GIT_REPO", message: "Not a git repository: /work/plain" })
    );
    openFolderInNewWindowMock.mockRejectedValueOnce(new Error("boom"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await handleDirectoryOpen("/work/plain", hostWindow);

    await vi.waitFor(() =>
      expect(dialog.showMessageBox).toHaveBeenCalledExactlyOnceWith(
        hostWindow,
        expect.objectContaining({ message: "Couldn't open a new window" })
      )
    );
    expect(mockWebContents.send).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it("says why a folder can't open in a native dialog, and keeps the window on its host", async () => {
    projectStoreMock.addProject.mockRejectedValue(
      new AppError({ code: "NOT_FOUND", message: "missing" })
    );
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await handleDirectoryOpen("/work/gone", hostWindow);

    expect(dialog.showMessageBox).toHaveBeenCalledExactlyOnceWith(
      hostWindow,
      expect.objectContaining({ type: "error", title: "Couldn't open folder" })
    );
    expect(windowHosts.switchWindowToLocal).not.toHaveBeenCalled();
    expect(mockWebContents.send).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });
});

describe("a build that would install the menu already there (#17040)", () => {
  const win = mockBrowserWindow as unknown as Electron.BrowserWindow;
  const builds = () => vi.mocked(Menu.buildFromTemplate).mock.calls.length;
  const cli = (availability: Record<string, string>) =>
    ({ getAvailability: () => availability }) as never;

  function clickViewItem(label: string): void {
    const item = findMenuItem(capturedTemplate, "View", label);
    item!.click!({} as Electron.MenuItem, win as never, {} as Electron.KeyboardEvent);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  });

  afterEach(() => {
    keybindingOverrides.current = {};
    windowRefMock.getWindowRegistry.mockReturnValue(null);
    vi.mocked(getEffectiveRegistry).mockReturnValue({});
    vi.mocked(getPluginMenuItems).mockReturnValue([]);
    vi.mocked(getPluginTours).mockReturnValue([]);
    projectStoreMock.getAllProjects.mockReturnValue([]);
    projectStoreMock.getCurrentProjectId.mockReturnValue(null);
    projectStoreMock.getProjectById.mockReturnValue(null);
  });

  it("builds once when asked three times with nothing changed, as a cold boot's builds are", () => {
    vi.mocked(getEffectiveRegistry).mockReturnValue({
      claude: { id: "claude", name: "Claude" },
    } as never);
    const service = cli({ claude: "ready" });

    createApplicationMenu(win, service); // the window's initial build
    createApplicationMenu(win, service); // CLI availability checked: the same
    createApplicationMenu(win, service); // plugin catalog settled: no contributions

    expect(Menu.buildFromTemplate).toHaveBeenCalledTimes(1);
    expect(Menu.setApplicationMenu).toHaveBeenCalledTimes(1);
  });

  it("rebuilds once the CLI check finds an agent installed", () => {
    vi.mocked(getEffectiveRegistry).mockReturnValue({
      claude: { id: "claude", name: "Claude" },
    } as never);
    const availability: Record<string, string> = { claude: "missing" };
    const service = cli(availability);
    createApplicationMenu(win, service);

    availability.claude = "ready";
    createApplicationMenu(win, service);

    expect(builds()).toBe(2);
    expect(findMenuItem(capturedTemplate, "Terminal", "New Claude")).toBeDefined();
  });

  it("opens and closes the project gates in place rather than rebuilding for them", () => {
    createApplicationMenu(win);
    expect(menuItemRegistry.get("file-project-settings")?.enabled).toBe(false);

    projectStoreMock.getCurrentProjectId.mockReturnValue("project-1");
    projectStoreMock.getProjectById.mockReturnValue({
      id: "project-1",
      path: "/tmp/project-1",
      status: "active",
    });
    createApplicationMenu(win);

    expect(builds()).toBe(1);
    expect(menuItemRegistry.get("file-project-settings")?.enabled).toBe(true);
    expect(menuItemRegistry.get("file-close-project")?.enabled).toBe(true);

    projectStoreMock.getCurrentProjectId.mockReturnValue(null);
    createApplicationMenu(win);

    expect(builds()).toBe(1);
    expect(menuItemRegistry.get("file-project-settings")?.enabled).toBe(false);
    expect(menuItemRegistry.get("file-close-project")?.enabled).toBe(false);
  });

  it("names a close in Edit > Undo in place rather than rebuilding for it (#17108)", async () => {
    const view = {
      id: 7108,
      isDestroyed: () => false,
      on: vi.fn(),
      once: vi.fn(),
      removeListener: vi.fn(),
      send: vi.fn(),
      undo: vi.fn(),
    };
    const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
    vi.mocked(webContents.getFocusedWebContents).mockImplementation(() => view as never);
    try {
      createApplicationMenu(win);
      expect(menuItemRegistry.get("edit-undo")?.label).toBe("Undo");

      setUndoCloseState(view as never, { count: 1, title: "Claude: fix tests" });
      await settle();
      expect(menuItemRegistry.get("edit-undo")?.label).toBe('Undo Close "Claude: fix tests"');

      createApplicationMenu(win);
      expect(builds()).toBe(1);

      // Chosen from the menu, the close comes back in the view that named it.
      findMenuItem(capturedTemplate, "Edit", "Undo")!.click!(
        {} as Electron.MenuItem,
        win as never,
        { triggeredByAccelerator: false } as Electron.KeyboardEvent
      );
      expect(view.send).toHaveBeenCalledWith(CHANNELS.MENU_ACTION, {
        actionId: "panel.undoClose",
      });
      expect(view.undo).not.toHaveBeenCalled();

      setUndoCloseState(view as never, null);
      await settle();
      expect(menuItemRegistry.get("edit-undo")?.label).toBe("Undo");
    } finally {
      resetUndoMenuStateForTests();
      vi.mocked(webContents.getFocusedWebContents).mockImplementation(
        () => mockFocusedWebContents as never
      );
    }
  });

  it("disables Close Window in place once the app is windowless", () => {
    windowRefMock.getWindowRegistry.mockReturnValue({ getPrimary: () => ({ services: {} }) });
    createApplicationMenu(win);
    expect(menuItemRegistry.get("file-close-window")?.enabled).toBe(true);

    windowRefMock.getWindowRegistry.mockReturnValue({ getPrimary: () => undefined });
    createApplicationMenu(win);

    expect(builds()).toBe(1);
    expect(menuItemRegistry.get("file-close-window")?.enabled).toBe(false);
  });

  it("rebuilds when a keybinding override moves a menu accelerator, and only then", () => {
    createApplicationMenu(win);
    const before = findMenuItem(capturedTemplate, "View", "Toggle Sidebar")?.accelerator;

    keybindingOverrides.current = { "nav.toggleSidebar": ["Cmd+Shift+Y"] };
    createApplicationMenu(win);
    expect(builds()).toBe(2);
    const after = findMenuItem(capturedTemplate, "View", "Toggle Sidebar")?.accelerator;
    expect(after).toBeDefined();
    expect(after).not.toBe(before);

    createApplicationMenu(win);
    expect(builds()).toBe(2);
  });

  it("rebuilds when Open Recent changes", () => {
    const project = (id: string, lastOpened: number) => ({
      id,
      name: id,
      path: `/work/${id}`,
      emoji: "📁",
      lastOpened,
    });
    projectStoreMock.getAllProjects.mockReturnValue([project("a", 2), project("b", 1)]);
    createApplicationMenu(win);
    // Reopening the most recent project moves its timestamp, not its place.
    projectStoreMock.getAllProjects.mockReturnValue([project("a", 5), project("b", 1)]);
    createApplicationMenu(win);
    expect(builds()).toBe(1);

    projectStoreMock.getAllProjects.mockReturnValue([project("a", 2), project("b", 3)]);
    createApplicationMenu(win);
    expect(builds()).toBe(2);
  });

  it("rebuilds when a recent project's path changes though its label reads the same", () => {
    const recent = (name: string, path: string) => [
      { id: "p", name, path, emoji: "📁", lastOpened: 1 },
    ];
    projectStoreMock.getAllProjects.mockReturnValue(recent("x - /y", "/z"));
    createApplicationMenu(win);

    projectStoreMock.getAllProjects.mockReturnValue(recent("x", "/y - /z"));
    createApplicationMenu(win);

    expect(builds()).toBe(2);
  });

  it("rebuilds for a plugin action that no label tells apart, and dispatches the new one", () => {
    const viewItem = (actionId: string) => [
      { pluginId: "acme", item: { label: "Acme Panel", actionId, location: "view" } },
    ];
    vi.mocked(getPluginMenuItems).mockReturnValue(viewItem("acme.one") as never);
    createApplicationMenu(win);

    vi.mocked(getPluginMenuItems).mockReturnValue(viewItem("acme.two") as never);
    createApplicationMenu(win);

    expect(builds()).toBe(2);
    clickViewItem("Acme Panel");
    expect(mockWebContents.send).toHaveBeenCalledWith("menu-action", {
      actionId: "acme.two",
      args: undefined,
    });
  });

  it("rebuilds for an agent or a tour that no label tells apart", () => {
    const service = cli({ one: "ready", two: "ready" });
    vi.mocked(getEffectiveRegistry).mockReturnValue({ one: { id: "one", name: "Agent" } } as never);
    createApplicationMenu(win, service);
    vi.mocked(getEffectiveRegistry).mockReturnValue({ two: { id: "two", name: "Agent" } } as never);
    createApplicationMenu(win, service);
    expect(builds()).toBe(2);

    const tour = (id: string) => [
      { id, pluginId: "acme", pluginName: "Acme", title: "Welcome", moduleUrl: "", chapters: [] },
    ];
    vi.mocked(getPluginTours).mockReturnValue(tour("acme.one") as never);
    createApplicationMenu(win, service);
    vi.mocked(getPluginTours).mockReturnValue(tour("acme.two") as never);
    createApplicationMenu(win, service);
    expect(builds()).toBe(4);
  });

  it("rebuilds for another window or CLI service, which its commands fall back to", () => {
    const service = cli({});
    createApplicationMenu(win, service);
    createApplicationMenu(
      { ...mockBrowserWindow, id: 2 } as unknown as Electron.BrowserWindow,
      service
    );
    expect(builds()).toBe(2);

    createApplicationMenu(win, service);
    createApplicationMenu(win, cli({}));
    expect(builds()).toBe(4);
  });

  it.each([
    ["cleared", () => null],
    ["replaced by another", () => applicationMenu.create()],
  ])("rebuilds once the menu it installed has been %s", (_case, displace) => {
    createApplicationMenu(win);
    const foreign = displace();
    applicationMenu.installed = foreign;

    createApplicationMenu(win);
    expect(builds()).toBe(2);
    expect(Menu.getApplicationMenu()).not.toBe(foreign);

    applicationMenu.installed = displace();
    rebuildApplicationMenuIfStale(win);
    expect(builds()).toBe(3);
    expect(Menu.getApplicationMenu()).toBe(
      vi.mocked(Menu.buildFromTemplate).mock.results.at(-1)?.value
    );
  });

  it("tries again after a build that failed to install", () => {
    createApplicationMenu(win);
    vi.mocked(getPluginMenuItems).mockReturnValue([
      { pluginId: "acme", item: { label: "Acme Panel", actionId: "acme.one", location: "view" } },
    ] as never);

    const installed = Menu.getApplicationMenu();
    const installedItem = installed?.getMenuItemById("file-close-window");
    expect(installedItem).toBeTruthy();

    vi.mocked(Menu.setApplicationMenu).mockImplementationOnce(() => {
      throw new Error("native menu install failed");
    });
    expect(() => createApplicationMenu(win)).toThrow("native menu install failed");
    expect(Menu.getApplicationMenu()).toBe(installed);
    expect(Menu.getApplicationMenu()?.getMenuItemById("file-close-window")).toBe(installedItem);

    createApplicationMenu(win);
    expect(builds()).toBe(3);
    expect(findMenuItem(capturedTemplate, "View", "Acme Panel")).toBeDefined();
    expect(Menu.getApplicationMenu()).toBe(
      vi.mocked(Menu.buildFromTemplate).mock.results.at(-1)?.value
    );
  });

  it("opens a project already first in Open Recent without rebuilding", async () => {
    const PROJECT = { id: "project-a", path: "/repos/alpha" };
    const manager = {
      switchTo: vi.fn(async () => ({
        view: { webContents: { isDestroyed: () => false, send: vi.fn() } },
        isNew: false,
      })),
      getActiveProjectId: vi.fn(() => PROJECT.id),
      getOutgoingBridgeProjectId: vi.fn(() => null),
      getAllViews: vi.fn(() => []),
      getActiveView: vi.fn(() => null),
      setPendingFocusIntent: vi.fn(),
      releaseCachedView: vi.fn(() => true),
    };
    const targetWindow = { id: 7, isDestroyed: () => false, getTitle: () => "alpha" };
    const context = {
      windowId: 7,
      browserWindow: targetWindow,
      services: { projectViewManager: manager },
    };
    windowRefMock.getWindowRegistry.mockReturnValue({
      getByWindowId: (id: number) => (id === 7 ? context : undefined),
      getPrimary: () => context,
      all: () => [context],
    });
    projectStoreMock.addProject.mockResolvedValue(PROJECT);
    projectStoreMock.getProjectById.mockReturnValue({ ...PROJECT, status: "active" });
    projectStoreMock.getAllProjects.mockReturnValue([
      { ...PROJECT, name: "alpha", emoji: "📁", lastOpened: 2 },
    ]);
    resetProjectHistory(7);
    try {
      const target = targetWindow as unknown as Electron.BrowserWindow;
      createApplicationMenu(target);
      await handleDirectoryOpen(PROJECT.path, target);
      await handleDirectoryOpen(PROJECT.path, target);

      expect(manager.switchTo).toHaveBeenCalledTimes(2);
      expect(dialog.showMessageBox).not.toHaveBeenCalled();
      expect(builds()).toBe(1);

      // The same open rebuilds once Open Recent has moved.
      projectStoreMock.getAllProjects.mockReturnValue([
        { ...PROJECT, name: "alpha", emoji: "📁", lastOpened: 2 },
        { id: "project-b", path: "/repos/beta", name: "beta", emoji: "📁", lastOpened: 3 },
      ]);
      await handleDirectoryOpen(PROJECT.path, target);
      expect(manager.switchTo).toHaveBeenCalledTimes(3);
      expect(builds()).toBe(2);
    } finally {
      disposeProjectHistory(7);
    }
  });
});
