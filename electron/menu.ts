import { Menu, dialog, BrowserWindow, app, webContents } from "electron";
import { randomUUID } from "node:crypto";
import { projectStore } from "./services/ProjectStore.js";
import { notificationService } from "./services/NotificationService.js";
import { pasteClipboard } from "./services/clipboardPreflight.js";
import { openExternalUrl } from "./utils/openExternal.js";
import { CHANNELS } from "./ipc/channels.js";
import { getProjectHistory } from "./services/ProjectHistoryService.js";
import { projectSwitchStatusTiming } from "./services/ProjectSwitchStatusTiming.js";
import { getEffectiveRegistry } from "../shared/config/agentRegistry.js";
import type { CliAvailabilityService } from "./services/CliAvailabilityService.js";
import { isAgentInstalled } from "../shared/utils/agentAvailability.js";
import * as CliInstallService from "./services/CliInstallService.js";
import { getWindowRegistry } from "./window/windowRef.js";
import { toggleWindowFullscreen } from "./window/fullscreen.js";
import { getLinuxAppIconPath } from "./window/linuxWindowIcon.js";
import {
  getPtyClient,
  getWorkspaceClientRef,
  getWorktreePortBrokerRef,
} from "./window/windowServices.js";
import type { UpdateMenuState } from "./services/AutoUpdaterService.js";
import { getAutoUpdaterServiceRef } from "./window/serviceRefs.js";
import { getPluginMenuItems } from "./services/pluginMenuRegistry.js";
import { getPluginToursForProject } from "./services/plugin/PluginContributionBroadcaster.js";
import { isPluginVisibleInProject } from "./services/plugin/projectPluginVisibility.js";
import { evaluateWhen } from "./services/WhenClauseService.js";
import { getAppWebContents, getProjectForWebContents } from "./window/webContentsRegistry.js";
import { isProjectlessWindow } from "./window/projectlessViews.js";
import { openFolderInNewWindow } from "./window/newWindowOpen.js";
import {
  isWindowOnRemoteHost,
  supersedePendingHostSwitch,
  switchWindowToLocal,
} from "./window/windowHost.js";
import { completeLocalProjectActivation } from "./window/localProjectActivation.js";
import {
  claimProjectActivation,
  findOtherProjectOwner,
  hasLiveProjectView,
  hasReusableProjectView,
  redirectToProjectOwner,
  releaseCachedOwner,
} from "./window/projectOwnership.js";
import { checkKernelPressureCritical } from "./services/SystemMemoryPressureMonitor.js";
import {
  CLOSE_WINDOW_MENU_ITEM_ID,
  PROJECT_MENU_ITEM_IDS,
  hasOpenApplicationWindow,
  refreshProjectMenuState,
  resolveProjectIdForApplicationMenu,
} from "./projectMenuState.js";
import {
  buildOpenWindowMenuItems,
  isOpenWindowMenuItemId,
  isOpenWindowMenuStale,
  noteOpenWindowMenuInstalled,
  refreshOpenWindowMenu,
} from "./windowMenuState.js";
import {
  currentUndoMenuLabel,
  handleUndoMenuClick,
  refreshUndoMenuItem,
  UNDO_MENU_ITEM_ID,
} from "./undoMenuState.js";
import { PRODUCT_NAME, PRODUCT_WEBSITE, PRODUCT_COPYRIGHT_ORG } from "./utils/productBranding.js";
import { formatErrorMessage } from "../shared/utils/errorMessage.js";
import { getUserMessage, isAppError, type AppError } from "./utils/errorTypes.js";
import {
  getProjectHeldRecovery,
  getProjectOpenFailure,
  withRemoveFromRecent,
  PROJECT_OPEN_RECOVERY_LABELS,
  SHOW_IN_OTHER_WINDOW_LABEL,
} from "../shared/utils/projectOpenErrors.js";
import { removeProjectWithCleanup } from "./ipc/handlers/projectCrud/crud.js";
import { isWindowsStoreBuild, getBuildChannelLabel } from "../shared/config/distribution.js";
import {
  getMenuAccelerator,
  isAcceleratorClaimedByKeybinding,
  isKeybindingOwnedAction,
  rendererMenuAccelerator,
  resetRendererOwnedAccelerators,
} from "./services/menuAccelerators.js";

// The About panel's build-version slot shows the release channel for
// prerelease builds (Nightly/Beta/RC) and stays blank for stable releases —
// an empty string suppresses the secondary line rather than falling back to
// CFBundleVersion (which would duplicate the version on macOS). Linux's GTK
// About dialog has no app icon of its own to fall back on, so it gets the file.
export function buildAboutPanelOptions(version: string): Electron.AboutPanelOptionsOptions {
  const iconPath = getLinuxAppIconPath();
  return {
    applicationName: PRODUCT_NAME,
    applicationVersion: version,
    version: getBuildChannelLabel(version) ?? "",
    copyright: `© ${new Date().getFullYear()} ${PRODUCT_COPYRIGHT_ORG}`,
    website: PRODUCT_WEBSITE,
    ...(iconPath ? { iconPath } : {}),
  };
}

app.setAboutPanelOptions(buildAboutPanelOptions(app.getVersion()));

function convertShortcutToAccelerator(shortcut: string): string {
  return shortcut.replace("Cmd/Ctrl", "CommandOrControl");
}

// IDs are scoped to each platform branch — Electron's getMenuItemById walks
// the tree and returns the first match, so the macOS Daintree-menu copy and
// the Win/Linux Help-menu copy must be addressable independently.
const UPDATE_MENU_ITEM_IDS = ["check-for-updates-mac", "check-for-updates-help"] as const;

const UPDATE_MENU_STATE_LABELS: Record<UpdateMenuState, { label: string; enabled: boolean }> = {
  idle: { label: "Check for Updates…", enabled: true },
  checking: { label: "Checking…", enabled: false },
  ready: { label: "Restart to Install Update", enabled: true },
  // Still clickable: it asks again, so the wait can be cut short or dropped.
  waiting: { label: "Update Waiting for Agents…", enabled: true },
};

function applyUpdateMenuState(state: UpdateMenuState): void {
  const menu = Menu.getApplicationMenu();
  if (!menu) return;
  const { label, enabled } = UPDATE_MENU_STATE_LABELS[state];
  for (const id of UPDATE_MENU_ITEM_IDS) {
    const item = menu.getMenuItemById(id);
    if (!item) continue;
    item.label = label;
    item.enabled = enabled;
  }
}

// MenuItem.click is baked at build time and is NOT live-mutable. The static
// handler reads the current state at invocation time and branches: Ready and
// Waiting go to the restart question; everything else (Idle, Checking) initiates a
// manual check. Checking is also disabled, so the click only fires for the
// others anyway. AutoUpdaterService is dynamically imported so the
// electron-updater module graph stays off the boot path; clicks before the
// deferred initialize() remain no-ops via the service's !initialized guard.
function handleUpdateMenuClick(): void {
  void import("./services/AutoUpdaterService.js")
    .then(({ autoUpdaterService }) => {
      const state = autoUpdaterService.getMenuState();
      if (state === "ready" || state === "waiting") {
        void autoUpdaterService.confirmAndQuitAndInstall();
      } else {
        autoUpdaterService.checkForUpdatesManually();
      }
    })
    .catch((err) => console.error("[MAIN] Failed to load AutoUpdaterService for menu click:", err));
}

// Each createApplicationMenu rebuild allocates new MenuItem instances, so the
// listener must be re-registered after Menu.setApplicationMenu. We track the
// previous unsubscribe at module scope to avoid stacking listeners across
// rebuilds — a stale listener would mutate items that no longer exist.
let unsubscribeUpdateMenuState: (() => void) | null = null;

/**
 * What a menu built for `projectId` leaves out of its plugin items and shows of
 * its plugin tours, as a comparable key. Empty in an app where nobody has hidden
 * a plugin and no project plugin offers a tour, so the rebuild check below
 * costs nothing there.
 */
function hiddenMenuPluginsKey(projectId: string | null): string {
  const hidden = new Set<string>();
  for (const { pluginId } of getPluginMenuItems()) {
    if (!isPluginVisibleInProject(pluginId, projectId)) hidden.add(pluginId);
  }
  // Tours are keyed by what shows, not what hides: a project plugin's tour is
  // absent from every other project, and hiding alone can't express that.
  const tours = helpMenuTours(projectId).map((tour) => tour.id);
  return [[...hidden].sort().join("\n"), tours.sort().join("\n")].join("\n\n");
}

/** Plugin tours the Help menu lists for `projectId`; panel tours open from their panel. */
function helpMenuTours(projectId: string | null) {
  return getPluginToursForProject(projectId).filter((tour) => tour.panelKind === undefined);
}

/** {@link hiddenMenuPluginsKey} of the menu currently installed. */
let builtHiddenMenuPluginsKey = "";

/** The menu this module last installed, and the {@link menuSignature} of its build. */
let installedMenu: Electron.Menu | null = null;
let installedMenuSignature = "";

const objectTokens = new WeakMap<object, number>();
let nextObjectToken = 1;

/** A number standing for this object's identity, so a signature can tell two apart. */
function objectToken(value: object | undefined): number {
  if (!value) return 0;
  let token = objectTokens.get(value);
  if (token === undefined) {
    token = nextObjectToken++;
    objectTokens.set(value, token);
  }
  return token;
}

/** Whether the application menu is still the one this module last installed. */
function isInstalledMenuCurrent(): boolean {
  return installedMenu !== null && Menu.getApplicationMenu() === installedMenu;
}

/** Item fields kept current on the installed menu in place, so no rebuild is needed for them. */
function liveMenuItemFields(id: string): readonly string[] | undefined {
  if (
    id === CLOSE_WINDOW_MENU_ITEM_ID ||
    (PROJECT_MENU_ITEM_IDS as readonly string[]).includes(id)
  ) {
    return ["enabled"];
  }
  if (id === UNDO_MENU_ITEM_ID) return ["label"];
  if (isOpenWindowMenuItemId(id)) return ["label", "checked", "visible"];
  return undefined;
}

/**
 * A build as a comparable string: the template without its in-place fields,
 * plus what its click handlers act on that no item shows (the window and CLI
 * service they fall back to, and each agent, plugin action, tour and recent
 * project they open). Two builds with the same signature install the same menu.
 */
function menuSignature(
  template: readonly Electron.MenuItemConstructorOptions[],
  mainWindow: BrowserWindow,
  cliAvailabilityService: CliAvailabilityService | undefined,
  clickTargets: readonly string[]
): string {
  return JSON.stringify(
    [objectToken(mainWindow), objectToken(cliAvailabilityService), clickTargets, template],
    (_key, value: unknown) => {
      if (typeof value !== "object" || value === null || !("id" in value)) return value;
      const live = typeof value.id === "string" ? liveMenuItemFields(value.id) : undefined;
      if (!live) return value;
      const rest: Record<string, unknown> = { ...value };
      for (const field of live) delete rest[field];
      return rest;
    }
  );
}

/**
 * The project whose plugin choices the menu shows: the most recently focused
 * window's, not necessarily the window a caller rebuilt the menu for. Several
 * rebuilds (a keybinding override, an agent config reload, CLI or plugin init)
 * name a fixed window, and the menu bar is process-global.
 */
function menuProjectIdFor(win: BrowserWindow): string | null {
  const primary = getWindowRegistry()?.getPrimary()?.browserWindow;
  const shown = primary && !primary.isDestroyed() ? primary : win;
  return shown.isDestroyed() ? null : getProjectForWebContents(getAppWebContents(shown).id);
}

/**
 * Rebuild the menu for `win` only if its project would show a different set of
 * plugin items and tours than the installed menu does, or the Window menu would
 * list a different set of windows. The menu is process-global but filtered by
 * one window's project, so a project switch or a focus change can leave it
 * showing another project's choices — yet a rebuild dismisses an open menu, so
 * it must not happen on every switch.
 */
export function rebuildApplicationMenuIfStale(
  win: BrowserWindow,
  cliAvailabilityService?: CliAvailabilityService
): void {
  if (win.isDestroyed()) return;
  if (
    hiddenMenuPluginsKey(menuProjectIdFor(win)) === builtHiddenMenuPluginsKey &&
    !isOpenWindowMenuStale() &&
    isInstalledMenuCurrent()
  ) {
    return;
  }
  createApplicationMenu(win, cliAvailabilityService);
}

export function createApplicationMenu(
  mainWindow: BrowserWindow,
  cliAvailabilityService?: CliAvailabilityService
): void {
  // Accelerators for renderer-owned actions are derived from the effective
  // keybindings (defaults + user overrides) and collected into a suppression
  // set — see electron/services/menuAccelerators.ts. They stay natively
  // registered on every platform; before-input-event in app renderer contexts
  // suppresses their native dispatch per keystroke so the renderer's
  // KeybindingService owns keyboard execution there, while guest webviews and
  // DevTools (which app renderers never see keys from) fall back to native
  // execution instead of the shortcut going dead.
  resetRendererOwnedAccelerators();

  const getTargetBrowserWindow = (
    browserWindow: Electron.BaseWindow | undefined
  ): BrowserWindow | null => {
    if (browserWindow instanceof BrowserWindow && !browserWindow.isDestroyed()) {
      if (!isProjectlessWindow(browserWindow)) return browserWindow;
      // Every command here acts on a project, and this window holds none: it
      // goes to the project window last used, which comes forward to show it.
      const projectWindow = getWindowRegistry()?.getPrimary()?.browserWindow ?? mainWindow;
      if (projectWindow.isDestroyed()) return null;
      projectWindow.show();
      return projectWindow;
    }

    if (!mainWindow.isDestroyed()) {
      return mainWindow;
    }

    return null;
  };

  const sendAction = (actionId: string, target: BrowserWindow | null, args?: unknown) => {
    if (target && !target.isDestroyed()) {
      const wc = getAppWebContents(target);
      if (!wc.isDestroyed()) {
        try {
          wc.send(CHANNELS.MENU_ACTION, { actionId, args });
        } catch {
          // Silently ignore send failures during window disposal.
        }
      }
    }
  };

  const availability = cliAvailabilityService?.getAvailability();
  const clickTargets: string[] = [];

  const buildAgentMenuItems = (): Electron.MenuItemConstructorOptions[] => {
    const items: Electron.MenuItemConstructorOptions[] = [];

    Object.values(getEffectiveRegistry()).forEach((agent) => {
      if (isAgentInstalled(availability?.[agent.id])) {
        const agentId = agent.id;
        // Agents the keybinding system owns (a default row or user override
        // exists for agent.<id>) take their accelerator from the effective
        // bindings — including "none" when cleared or chord-bound; the
        // registry fallback would silently resurrect the old shortcut. Only
        // agents outside the keybinding system entirely use the registry's
        // shortcut field, natively registered and executing — unless another
        // binding already holds that key, which the native item would steal.
        const keybindingOwned = isKeybindingOwnedAction(`agent.${agent.id}`);
        const registryAccelerator =
          !keybindingOwned && agent.shortcut
            ? convertShortcutToAccelerator(agent.shortcut)
            : undefined;
        items.push({
          label: `New ${agent.name}`,
          accelerator: keybindingOwned
            ? rendererMenuAccelerator(`agent.${agent.id}`)
            : registryAccelerator && !isAcceleratorClaimedByKeybinding(registryAccelerator)
              ? registryAccelerator
              : undefined,
          click: (_item, browserWindow) =>
            sendAction("agent.launch", getTargetBrowserWindow(browserWindow), { agentId }),
        });
        clickTargets.push(`agent:${agentId}`);
      }
    });

    return items;
  };

  // A plugin hidden in this window's project has withdrawn its contributions
  // from the view, so its menu items and Help tours leave the menu too.
  const menuProjectId = menuProjectIdFor(mainWindow);
  const menuPluginsKey = hiddenMenuPluginsKey(menuProjectId);

  const buildPluginMenuItems = (location: string): Electron.MenuItemConstructorOptions[] => {
    const items: Electron.MenuItemConstructorOptions[] = [];
    for (const { pluginId, item } of getPluginMenuItems()) {
      if (item.location !== location) continue;
      if (!isPluginVisibleInProject(pluginId, menuProjectId)) continue;
      if (!evaluateWhen(item.when, {})) continue;
      const actionId = item.actionId;
      items.push({
        label: item.label,
        accelerator: item.accelerator ? convertShortcutToAccelerator(item.accelerator) : undefined,
        click: (_item, browserWindow) =>
          sendAction(actionId, getTargetBrowserWindow(browserWindow)),
      });
      clickTargets.push(`action:${actionId}`);
    }
    return items;
  };

  const agentMenuItems = buildAgentMenuItems();
  const filePluginItems = buildPluginMenuItems("file");
  const viewPluginItems = buildPluginMenuItems("view");
  const terminalPluginItems = buildPluginMenuItems("terminal");
  const helpPluginItems = buildPluginMenuItems("help");
  // Plugin tours sit beside the Daintree Tour, named "<plugin>: <tour>". Panel
  // tours are opened from their panel, not from Help.
  const pluginTourItems: Electron.MenuItemConstructorOptions[] = helpMenuTours(menuProjectId).map(
    (tour) => {
      const tourId = tour.id;
      clickTargets.push(`tour:${tourId}`);
      return {
        label: `${tour.pluginName}: ${tour.title}`,
        click: (_item, browserWindow) =>
          sendAction("help.tour.show", getTargetBrowserWindow(browserWindow), { tourId }),
      };
    }
  );

  // Built BEFORE the gate is resolved: this reads getAllProjects(), which
  // repairs stale status rows as a side effect (a "closed" row that is still the
  // current pointer gets promoted back to "active"). Resolving first would snapshot
  // the gate from pre-repair rows and install a template the repair contradicts.
  const recentProjectsMenu = buildRecentProjectsMenu(
    getTargetBrowserWindow,
    cliAvailabilityService,
    clickTargets
  );

  // Same resolver the live refresh uses, so the cold build and every later
  // refresh agree on what "a project is open" means.
  const projectMenuEnabled = resolveProjectIdForApplicationMenu() !== null;

  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: "File",
      // Grouped by what each item acts on: getting a project open, the open
      // project, the window, then closing — Open Recent stays directly under the
      // open command it belongs with.
      submenu: [
        {
          label: "Open Project…",
          accelerator: "CommandOrControl+O",
          click: async (_item, browserWindow) => {
            const win = getTargetBrowserWindow(browserWindow);
            if (!win) return;
            // A window on a remote host opens the host's folders, which only
            // its renderer's host picker can browse; this machine's dialog
            // would hand it a local path.
            if (isWindowOnRemoteHost(win.id)) {
              sendAction("project.add", win);
              return;
            }
            await promptForDirectoryOpen(win, cliAvailabilityService);
          },
        },
        {
          // Same picker, but the folder lands in an empty or new window and the
          // window this was chosen from is left exactly as it was (#12594).
          label: "Open Project in New Window…",
          accelerator: rendererMenuAccelerator("project.openInNewWindow"),
          click: async (_item, browserWindow) => {
            const win = getTargetBrowserWindow(browserWindow);
            if (!win) return;
            if (isWindowOnRemoteHost(win.id)) {
              sendAction("project.openInNewWindow", win);
              return;
            }
            await promptForDirectoryOpen(win, cliAvailabilityService, { newWindow: true });
          },
        },
        {
          label: "Open Recent",
          submenu: recentProjectsMenu,
        },
        {
          label: "Clone Repository…",
          click: (_item, browserWindow) =>
            sendAction("project.cloneRepo", getTargetBrowserWindow(browserWindow)),
        },
        { type: "separator" },
        {
          // No native accelerator: the default binding is the chord
          // Cmd+K Cmd+N, which Electron accelerators can't express. The old
          // hardcoded CommandOrControl+N silently swallowed the renderer's
          // Cmd+N (panel palette) on macOS while Linux/Windows resolved it in
          // the renderer — the same physical key did different things per OS.
          label: "New Worktree…",
          accelerator: rendererMenuAccelerator("worktree.createDialog.open"),
          click: (_item, browserWindow) =>
            sendAction("worktree.createDialog.open", getTargetBrowserWindow(browserWindow)),
        },
        {
          id: PROJECT_MENU_ITEM_IDS[0],
          label: "Project Settings…",
          enabled: projectMenuEnabled,
          click: (_item, browserWindow) =>
            sendAction("project.settings.open", getTargetBrowserWindow(browserWindow)),
        },
        { type: "separator" },
        {
          label: "New Window",
          accelerator: rendererMenuAccelerator("app.newWindow"),
          click: (_item, browserWindow) =>
            sendAction("app.newWindow", getTargetBrowserWindow(browserWindow)),
        },
        ...(process.platform !== "darwin"
          ? [
              { type: "separator" as const },
              {
                label: "Settings…",
                accelerator: rendererMenuAccelerator("app.settings"),
                click: (_item: Electron.MenuItem, browserWindow: Electron.BaseWindow | undefined) =>
                  sendAction("app.settings", getTargetBrowserWindow(browserWindow)),
              },
              {
                label: "Plugin Manager…",
                click: (_item: Electron.MenuItem, browserWindow: Electron.BaseWindow | undefined) =>
                  sendAction("app.pluginManager", getTargetBrowserWindow(browserWindow)),
              },
            ]
          : []),
        ...(filePluginItems.length > 0 ? [{ type: "separator" as const }, ...filePluginItems] : []),
        { type: "separator" },
        {
          id: PROJECT_MENU_ITEM_IDS[1],
          label: "Close Project",
          enabled: projectMenuEnabled,
          click: (_item, browserWindow) =>
            sendAction("project.closeActive", getTargetBrowserWindow(browserWindow)),
        },
        {
          id: CLOSE_WINDOW_MENU_ITEM_ID,
          label: "Close Window",
          enabled: hasOpenApplicationWindow(),
          ...(process.platform === "darwin"
            ? {
                // Not role "close": macOS 26 attaches its ✕ symbol to any item
                // whose action is performClose:, and that one icon indents the
                // whole section so Close Project reads as hanging off the group
                // above. Sending the same selector to the first responder keeps
                // the role's targeting (sheets, detached DevTools) without it.
                // Cmd+W still reaches the renderer first — app views ignore menu
                // shortcuts for it (see ProjectViewHandlers.ts).
                accelerator: "Command+W",
                click: () => Menu.sendActionToFirstResponder("performClose:"),
              }
            : { role: "close" as const, registerAccelerator: false }),
        },
        ...(process.platform !== "darwin"
          ? [{ type: "separator" as const }, { label: "Exit", role: "quit" as const }]
          : []),
      ],
    },
    {
      label: "Edit",
      // registerAccelerator: false (Linux/Windows-only property, no-op on
      // macOS): Ctrl+Z/X/C/V/A are terminal control keys (SIGINT, SIGTSTP,
      // readline editing) — a registered accelerator would fire the menu item
      // whenever xterm leaves the event uncanceled, stealing the key from the
      // PTY. Chromium's native editing handles these keys in inputs without
      // menu help; the items stay clickable and display the accelerator. On
      // macOS the Cmd-based accelerators stay registered — the terminal paste
      // path depends on the native Edit menu roles.
      submenu: [
        {
          // Names the panel close the next Cmd+Z would reopen, and reopens it
          // when chosen (#17108); the label follows focus in place.
          id: UNDO_MENU_ITEM_ID,
          label: currentUndoMenuLabel(),
          accelerator: "CommandOrControl+Z",
          registerAccelerator: false,
          click: (_item, _window, event) => handleUndoMenuClick(event),
        },
        {
          label: "Redo",
          accelerator: "CommandOrControl+Shift+Z",
          registerAccelerator: false,
          click: () => {
            const focused = webContents.getFocusedWebContents();
            if (focused && !focused.isDestroyed()) focused.redo();
          },
        },
        { type: "separator" },
        {
          label: "Cut",
          accelerator: "CommandOrControl+X",
          registerAccelerator: false,
          click: () => {
            const focused = webContents.getFocusedWebContents();
            if (focused && !focused.isDestroyed()) focused.cut();
          },
        },
        {
          label: "Copy",
          accelerator: "CommandOrControl+C",
          registerAccelerator: false,
          click: () => {
            const focused = webContents.getFocusedWebContents();
            if (focused && !focused.isDestroyed()) focused.copy();
          },
        },
        {
          label: "Paste",
          accelerator: "CommandOrControl+V",
          registerAccelerator: false,
          click: () => {
            const focused = webContents.getFocusedWebContents();
            if (focused && !focused.isDestroyed()) void pasteClipboard(focused);
          },
        },
        {
          label: "Select All",
          accelerator: "CommandOrControl+A",
          registerAccelerator: false,
          click: () => {
            const focused = webContents.getFocusedWebContents();
            if (focused && !focused.isDestroyed()) focused.selectAll();
          },
        },
      ],
    },
    {
      label: "View",
      submenu: [
        {
          label: "Toggle Sidebar",
          accelerator: rendererMenuAccelerator("nav.toggleSidebar"),
          click: (_item, browserWindow) =>
            sendAction("nav.toggleSidebar", getTargetBrowserWindow(browserWindow)),
        },
        {
          // Default binding is the chord Cmd+K Cmd+F → no native accelerator
          // unless the user rebinds to a single stroke.
          label: "Toggle Focus Mode",
          accelerator: rendererMenuAccelerator("nav.toggleFocusMode"),
          click: (_item, browserWindow) =>
            sendAction("nav.toggleFocusMode", getTargetBrowserWindow(browserWindow)),
        },
        { type: "separator" },
        {
          label: "Reload",
          click: (_item, browserWindow) => {
            const win = getTargetBrowserWindow(browserWindow);
            if (!win) return;
            getAppWebContents(win).reload();
          },
        },
        {
          label: "Force Reload",
          click: (_item, browserWindow) => {
            const win = getTargetBrowserWindow(browserWindow);
            if (!win) return;
            getAppWebContents(win).reloadIgnoringCache();
          },
        },
        ...(app.isPackaged
          ? []
          : [
              {
                label: "Toggle Developer Tools",
                // No accelerator. `Alt+CommandOrControl+I` now belongs to the
                // renderer's `pilot.openProject` binding, and a native menu
                // accelerator consumes the keydown before the renderer sees it
                // — so a dev-only accelerator here would leave that shortcut
                // working in the shipped app and dead on every development and
                // CI machine (#11950). The menu item and the `window.toggleDevTools`
                // action both still open the tools.
                click: (
                  _item: Electron.MenuItem,
                  browserWindow: Electron.BaseWindow | undefined
                ) => {
                  const win = getTargetBrowserWindow(browserWindow);
                  if (!win) return;
                  const wc = getAppWebContents(win);
                  if (wc.isDevToolsOpened()) {
                    wc.closeDevTools();
                  } else {
                    wc.openDevTools({ mode: "detach" });
                  }
                },
              },
            ]),
        { type: "separator" },
        // Zoom accelerators display the effective window.zoom* bindings but
        // stay natively registered (not renderer-owned): the menu clicks zoom
        // the app shell view while the renderer IPC zooms the sender view —
        // two deliberate implementations, so native registration preserves
        // today's macOS behavior exactly.
        {
          label: "Actual Size",
          accelerator: getMenuAccelerator("window.zoomReset"),
          click: (_item: Electron.MenuItem, browserWindow: Electron.BaseWindow | undefined) => {
            const win = getTargetBrowserWindow(browserWindow);
            if (!win) return;
            getAppWebContents(win).setZoomLevel(0);
          },
        },
        {
          label: "Zoom In",
          accelerator: getMenuAccelerator("window.zoomIn"),
          click: (_item: Electron.MenuItem, browserWindow: Electron.BaseWindow | undefined) => {
            const win = getTargetBrowserWindow(browserWindow);
            if (!win) return;
            const wc = getAppWebContents(win);
            wc.setZoomLevel(wc.getZoomLevel() + 0.5);
          },
        },
        {
          label: "Zoom Out",
          accelerator: getMenuAccelerator("window.zoomOut"),
          click: (_item: Electron.MenuItem, browserWindow: Electron.BaseWindow | undefined) => {
            const win = getTargetBrowserWindow(browserWindow);
            if (!win) return;
            const wc = getAppWebContents(win);
            wc.setZoomLevel(wc.getZoomLevel() - 0.5);
          },
        },
        { type: "separator" },
        {
          label: "Toggle Full Screen",
          accelerator: process.platform === "darwin" ? "Ctrl+Cmd+F" : "F11",
          click: (_item, browserWindow) => {
            const win = getTargetBrowserWindow(browserWindow);
            if (!win) return;
            toggleWindowFullscreen(win);
          },
        },
        ...(viewPluginItems.length > 0 ? [{ type: "separator" as const }, ...viewPluginItems] : []),
      ],
    },
    {
      label: "Terminal",
      submenu: [
        {
          // Renderer-owned so a scoped binding on the same key can win:
          // without per-event suppression the native accelerator would fire
          // terminal.duplicate whatever has focus.
          label: "Duplicate Panel",
          accelerator: rendererMenuAccelerator("terminal.duplicate"),
          click: (_item, browserWindow) =>
            sendAction("terminal.duplicate", getTargetBrowserWindow(browserWindow)),
        },
        {
          label: "New Terminal",
          accelerator: rendererMenuAccelerator("terminal.new"),
          click: (_item, browserWindow) =>
            sendAction("terminal.new", getTargetBrowserWindow(browserWindow)),
        },
        ...(agentMenuItems.length > 0
          ? [{ type: "separator" as const }, ...agentMenuItems, { type: "separator" as const }]
          : [{ type: "separator" as const }]),
        ...(terminalPluginItems.length > 0
          ? [...terminalPluginItems, { type: "separator" as const }]
          : []),
        {
          label: "Quick Switcher…",
          accelerator: rendererMenuAccelerator("nav.quickSwitcher"),
          click: (_item, browserWindow) =>
            sendAction("nav.quickSwitcher", getTargetBrowserWindow(browserWindow)),
        },
        {
          label: "Command Palette…",
          accelerator: rendererMenuAccelerator("action.palette.open"),
          click: (_item, browserWindow) =>
            sendAction("action.palette.open", getTargetBrowserWindow(browserWindow)),
        },
        { type: "separator" },
        {
          label: `Install ${PRODUCT_NAME} Command Line Tool`,
          // The Windows installer puts the command on PATH itself (#17931), so
          // there is nothing for this item to do there.
          visible: process.platform === "darwin" || process.platform === "linux",
          click: async (_item, browserWindow) => {
            const targetWin = getTargetBrowserWindow(browserWindow);
            try {
              const status = await CliInstallService.install();
              if (targetWin && !targetWin.isDestroyed()) {
                const wc = getAppWebContents(targetWin);
                if (!wc.isDestroyed()) {
                  wc.send(CHANNELS.NOTIFICATION_SHOW_TOAST, {
                    type: "success",
                    title: "CLI installed",
                    message: `The \`daintree\` command is now available at ${status.path}`,
                  });
                }
              }
              createApplicationMenu(mainWindow, cliAvailabilityService);
            } catch (err) {
              const message = formatErrorMessage(err, "Failed to install CLI");
              if (targetWin && !targetWin.isDestroyed()) {
                const wc = getAppWebContents(targetWin);
                if (!wc.isDestroyed()) {
                  wc.send(CHANNELS.NOTIFICATION_SHOW_TOAST, {
                    type: "error",
                    title: "CLI installation failed",
                    message,
                  });
                }
              }
            }
          },
        },
        {
          label: `Install "Open in ${PRODUCT_NAME}" Quick Action`,
          enabled: process.platform === "darwin",
          click: async (_item, browserWindow) => {
            const targetWin = getTargetBrowserWindow(browserWindow);
            try {
              const FinderQuickActionService =
                await import("./services/FinderQuickActionService.js");
              const installPath = await FinderQuickActionService.install();
              if (targetWin && !targetWin.isDestroyed()) {
                const wc = getAppWebContents(targetWin);
                if (!wc.isDestroyed()) {
                  wc.send(CHANNELS.NOTIFICATION_SHOW_TOAST, {
                    type: "success",
                    title: "Quick Action installed",
                    message: `Right-click a folder in Finder and choose "Open in ${PRODUCT_NAME}". Installed at ${installPath}`,
                  });
                }
              }
            } catch (err) {
              const message = formatErrorMessage(err, "Failed to install Quick Action");
              if (targetWin && !targetWin.isDestroyed()) {
                const wc = getAppWebContents(targetWin);
                if (!wc.isDestroyed()) {
                  wc.send(CHANNELS.NOTIFICATION_SHOW_TOAST, {
                    type: "error",
                    title: "Quick Action installation failed",
                    message,
                  });
                }
              }
            }
          },
        },
        {
          // The bundle lives in ~/Library/Services, which no app uninstaller
          // touches — without this the Quick Action outlives Daintree.
          label: `Remove "Open in ${PRODUCT_NAME}" Quick Action`,
          enabled: process.platform === "darwin",
          click: async (_item, browserWindow) => {
            const targetWin = getTargetBrowserWindow(browserWindow);
            try {
              const FinderQuickActionService =
                await import("./services/FinderQuickActionService.js");
              const { removed, path: quickActionPath } = await FinderQuickActionService.remove();
              if (targetWin && !targetWin.isDestroyed()) {
                const wc = getAppWebContents(targetWin);
                if (!wc.isDestroyed()) {
                  wc.send(CHANNELS.NOTIFICATION_SHOW_TOAST, {
                    type: "success",
                    title: removed ? "Quick Action removed" : "Quick Action wasn't installed",
                    message: removed
                      ? `"Open in ${PRODUCT_NAME}" is gone from Finder. Removed from ${quickActionPath}`
                      : `Nothing to remove at ${quickActionPath}`,
                  });
                }
              }
            } catch (err) {
              const message = formatErrorMessage(err, "Failed to remove Quick Action");
              if (targetWin && !targetWin.isDestroyed()) {
                const wc = getAppWebContents(targetWin);
                if (!wc.isDestroyed()) {
                  wc.send(CHANNELS.NOTIFICATION_SHOW_TOAST, {
                    type: "error",
                    title: "Quick Action removal failed",
                    message,
                  });
                }
              }
            }
          },
        },
      ],
    },
    {
      label: "Window",
      // The role is what makes AppKit list the open windows in this menu.
      ...(process.platform === "darwin" ? { role: "window" as const } : {}),
      // Off macOS the minimize role registers a hidden Ctrl+M accelerator that
      // fires whenever the focused page leaves the key unhandled (any text field).
      // Ctrl+M is Enter to a terminal and means nothing like minimize there.
      submenu:
        process.platform === "darwin"
          ? [{ role: "minimize" }, { role: "zoom" }, { type: "separator" }, { role: "front" }]
          : [
              { role: "minimize", registerAccelerator: false },
              { role: "close" },
              ...buildOpenWindowMenuItems(),
            ],
    },
    {
      role: "help",
      submenu: [
        {
          label: "Getting Started",
          click: (_item, browserWindow) =>
            sendAction("help.gettingStarted.show", getTargetBrowserWindow(browserWindow)),
        },
        {
          label: "Daintree Tour",
          click: (_item, browserWindow) =>
            sendAction("help.tour.show", getTargetBrowserWindow(browserWindow)),
        },
        ...pluginTourItems,
        {
          // The searchable shortcut reference was previously reachable only
          // via combos you'd already have to know (Cmd+/ or Cmd+K Cmd+S) or
          // the command palette — the Help menu is where new users look.
          label: "Keyboard Shortcuts",
          accelerator: rendererMenuAccelerator("help.shortcutsAlt"),
          click: (_item, browserWindow) =>
            sendAction("help.shortcutsAlt", getTargetBrowserWindow(browserWindow)),
        },
        { type: "separator" },
        {
          label: "Launch Daintree Assistant",
          accelerator: rendererMenuAccelerator("help.launchAgent"),
          click: (_item, browserWindow) =>
            sendAction("help.launchAgent", getTargetBrowserWindow(browserWindow)),
        },
        { type: "separator" },
        {
          label: "Reload Configuration",
          click: (_item, browserWindow) =>
            sendAction("app.reloadConfig", getTargetBrowserWindow(browserWindow)),
        },
        { type: "separator" },
        {
          label: "Learn More",
          click: async () => {
            await openExternalUrl("https://daintree.org");
          },
        },
        ...(process.platform !== "darwin" && app.isPackaged && !isWindowsStoreBuild()
          ? [
              { type: "separator" as const },
              {
                id: "check-for-updates-help",
                label: "Check for Updates…",
                click: handleUpdateMenuClick,
              },
            ]
          : []),
        ...(helpPluginItems.length > 0 ? [{ type: "separator" as const }, ...helpPluginItems] : []),
        ...(process.platform !== "darwin"
          ? [{ type: "separator" as const }, { role: "about" as const }]
          : []),
      ],
    },
  ];

  if (process.platform === "darwin") {
    template.unshift({
      label: "Daintree",
      submenu: [
        { role: "about" },
        ...(app.isPackaged
          ? [
              {
                id: "check-for-updates-mac",
                label: "Check for Updates…",
                click: handleUpdateMenuClick,
              },
            ]
          : []),
        { type: "separator" },
        {
          label: "Settings…",
          accelerator: rendererMenuAccelerator("app.settings"),
          click: (_item, browserWindow) =>
            sendAction("app.settings", getTargetBrowserWindow(browserWindow)),
        },
        {
          label: "Plugin Manager…",
          click: (_item, browserWindow) =>
            sendAction("app.pluginManager", getTargetBrowserWindow(browserWindow)),
        },
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    });
  }

  // Installing tears down and recreates every native item and dismisses an open
  // menu, so a build identical to the installed one (CLI availability or the
  // plugin catalog settling unchanged, a reload that changed nothing) stops here.
  const signature = menuSignature(template, mainWindow, cliAvailabilityService, clickTargets);
  const unchanged = signature === installedMenuSignature && isInstalledMenuCurrent();
  if (!unchanged) {
    const menu = Menu.buildFromTemplate(template);
    Menu.setApplicationMenu(menu);
    installedMenu = menu;
    installedMenuSignature = signature;
  }
  // Only once installed: a build that throws above leaves the old menu in
  // place, and the staleness checks must keep comparing against that one.
  builtHiddenMenuPluginsKey = menuPluginsKey;
  noteOpenWindowMenuInstalled();
  if (unchanged) {
    // The fields the signature leaves out, brought current as a rebuild would.
    refreshProjectMenuState();
    refreshOpenWindowMenu();
    refreshUndoMenuItem();
  }

  wireUpdateMenuState();
}

// Wire the update-state listener against the deferred-loaded singleton. A
// no-op until the auto-updater deferred task sets the serviceRef — that task
// calls this directly so the first wiring happens when the service loads,
// keeping electron-updater off the menu-build path. Rebuilds after that find
// the ref set and apply the current state synchronously, so a rebuild that
// completes mid-check (or with a downloaded update already staged) doesn't
// snap items back to the default "Check for Updates…" label.
export function wireUpdateMenuState(): void {
  const svc = getAutoUpdaterServiceRef();
  if (svc) {
    unsubscribeUpdateMenuState?.();
    unsubscribeUpdateMenuState = svc.onMenuStateChange(applyUpdateMenuState);
    applyUpdateMenuState(svc.getMenuState());
  }
}

function buildRecentProjectsMenu(
  getTarget: (browserWindow: Electron.BaseWindow | undefined) => BrowserWindow | null,
  cliAvailabilityService: CliAvailabilityService | undefined,
  clickTargets: string[]
): Electron.MenuItemConstructorOptions[] {
  const projects = projectStore.getAllProjects();

  if (projects.length === 0) {
    return [{ label: "No Recent Projects", enabled: false }];
  }

  const sortedProjects = [...projects].sort((a, b) => b.lastOpened - a.lastOpened);

  const menuItems: Electron.MenuItemConstructorOptions[] = sortedProjects.map((project) => {
    const projectPath = project.path;
    clickTargets.push(`recent:${projectPath}`);
    return {
      label: `${project.emoji || "📁"} ${project.name} - ${projectPath}`,
      click: async (
        _item: Electron.MenuItem,
        browserWindow: Electron.BaseWindow | undefined,
        event: Electron.KeyboardEvent | undefined
      ) => {
        const targetWindow = getTarget(browserWindow);
        if (!targetWindow) return;
        if (isNewWindowClick(event)) {
          await openInNewWindow(projectPath, targetWindow, cliAvailabilityService);
          return;
        }
        await handleDirectoryOpen(projectPath, targetWindow, cliAvailabilityService);
      },
    };
  });

  return menuItems;
}

/**
 * Cmd-click (Ctrl-click off macOS) on an Open Recent entry opens it in a new
 * window, as in VS Code and the project switcher. Option is deliberately not
 * the modifier: the switcher already treats Alt+Enter as a plain switch.
 */
function isNewWindowClick(event: Electron.KeyboardEvent | undefined): boolean {
  return process.platform === "darwin" ? event?.metaKey === true : event?.ctrlKey === true;
}

async function openInNewWindow(
  directoryPath: string,
  targetWindow: BrowserWindow,
  cliAvailabilityService?: CliAvailabilityService
): Promise<void> {
  try {
    await openFolderInNewWindow(directoryPath, targetWindow.id);
  } catch (error) {
    console.error("Failed to open project in a new window:", error);
    if (targetWindow.isDestroyed()) return;
    if (isAppError(error) && error.code === "PROJECT_HELD_ELSEWHERE") {
      await showProjectHeldElsewhere(
        error,
        directoryPath,
        targetWindow,
        () => openInNewWindow(directoryPath, targetWindow, cliAvailabilityService),
        cliAvailabilityService
      );
      return;
    }
    // Its own retry, never showProjectOpenFailure's: that one reopens the
    // folder in this window, which is exactly what the user asked not to do.
    const { response } = await dialog.showMessageBox(targetWindow, {
      type: "error",
      title: "Couldn't open a new window",
      message: "Couldn't open a new window",
      detail: `No window opened for "${directoryPath}". This window was left as it was.`,
      buttons: ["Try again", "Cancel"],
      defaultId: 1,
      cancelId: 1,
    });
    if (response === 0 && !targetWindow.isDestroyed()) {
      await openInNewWindow(directoryPath, targetWindow, cliAvailabilityService);
    }
  }
}

/**
 * Show the folder picker and open whatever the user chooses. Shared by the File
 * menu's Open Project… item and the "Choose another folder" recovery on a
 * failed open (#11409), so both configure the dialog identically.
 */
async function promptForDirectoryOpen(
  targetWindow: BrowserWindow,
  cliAvailabilityService?: CliAvailabilityService,
  options?: { newWindow?: boolean }
): Promise<void> {
  if (targetWindow.isDestroyed()) return;

  const result = await dialog.showOpenDialog(targetWindow, {
    properties: ["openDirectory", "createDirectory"],
    // Matches the IPC picker: a folder without a repository is openable too, so
    // the title mustn't imply a requirement it no longer has (#11405).
    title: "Open Folder",
  });

  if (result.canceled || result.filePaths.length === 0) return;
  if (options?.newWindow) {
    await openInNewWindow(result.filePaths[0], targetWindow, cliAvailabilityService);
    return;
  }
  await handleDirectoryOpen(result.filePaths[0], targetWindow, cliAvailabilityService);
}

/**
 * Render a classified open failure as a native dialog with a single recovery
 * action, and run that action if the user picks it.
 *
 * Copy comes from the shared presentation table keyed on the `AppError` code —
 * never from `error.message`, so an internal method or library name can't reach
 * the dialog the way "Git operation failed: getRepositoryRoot" once did.
 */
async function showProjectOpenFailure(
  error: unknown,
  directoryPath: string,
  targetWindow: BrowserWindow,
  cliAvailabilityService?: CliAvailabilityService
): Promise<void> {
  if (isAppError(error) && error.code === "PROJECT_HELD_ELSEWHERE") {
    await showProjectHeldElsewhere(
      error,
      directoryPath,
      targetWindow,
      () => handleDirectoryOpen(directoryPath, targetWindow, cliAvailabilityService),
      cliAvailabilityService
    );
    return;
  }
  let failure = (isAppError(error) && getProjectOpenFailure(error.code, directoryPath)) || {
    title: "Couldn't open folder",
    message: `Something went wrong opening "${directoryPath}".`,
    recovery: "retry" as const,
    removable: false,
  };

  // A dead Recent Projects entry is the case worth acting on: the row itself is
  // the problem, so offer to drop it rather than sending the user to a picker.
  // The id is captured now and reused on confirmation — re-resolving by path
  // afterwards could land on a different row if one took this path meanwhile.
  // A lookup failure must not swallow the dialog, so it degrades to the picker.
  const deadProjectId = failure.removable
    ? await projectStore
        .getProjectByPath(directoryPath)
        .then((project) => project?.id ?? null)
        .catch(() => null)
    : null;
  if (deadProjectId) failure = withRemoveFromRecent(failure);

  if (targetWindow.isDestroyed()) return;

  const { response } = await dialog.showMessageBox(targetWindow, {
    type: "error",
    title: failure.title,
    message: failure.title,
    // Removal deletes the project's saved state, so the dialog says so rather
    // than presenting it as a tidy-up of the list.
    detail:
      failure.recovery === "remove-from-recent"
        ? `${failure.message}\n\nRemoving it forgets this project's saved settings, recipes stored outside the repository, schedules and layout. The folder itself isn't touched.`
        : failure.message,
    buttons: [PROJECT_OPEN_RECOVERY_LABELS[failure.recovery], "Cancel"],
    defaultId: 1,
    cancelId: 1,
  });

  if (response !== 0 || targetWindow.isDestroyed()) return;

  switch (failure.recovery) {
    case "remove-from-recent":
      if (deadProjectId) {
        try {
          await removeProjectWithCleanup(deadProjectId, {
            ptyClient: getPtyClient() ?? undefined,
            worktreeService: getWorkspaceClientRef() ?? undefined,
          });
        } catch (removalError) {
          // Removal can refuse — it fails closed when the pty-host can't confirm
          // the project's terminals stopped. Silently logging that would leave
          // the row in place with no explanation.
          console.error("Failed to remove project from recent:", removalError);
          if (!targetWindow.isDestroyed()) {
            await dialog.showMessageBox(targetWindow, {
              type: "error",
              title: "Couldn't remove project",
              message: "Couldn't remove project",
              detail: getUserMessage(removalError),
              buttons: ["OK"],
              defaultId: 0,
              cancelId: 0,
            });
          }
          break;
        }
        // Recent Projects is a static submenu built at menu-construction time,
        // so the removed row lingers until the whole menu is rebuilt —
        // refreshProjectMenuState only toggles the project-gated item states.
        // Rebuilt in its own try so a menu failure can't look like the removal
        // failed; by here it has already committed.
        try {
          if (!targetWindow.isDestroyed()) {
            createApplicationMenu(targetWindow, cliAvailabilityService);
          }
        } catch (menuError) {
          console.error("Failed to rebuild menu after removing project:", menuError);
        }
      }
      break;
    case "choose-folder":
      await promptForDirectoryOpen(targetWindow, cliAvailabilityService);
      break;
    case "retry":
      await handleDirectoryOpen(directoryPath, targetWindow, cliAvailabilityService);
      break;
  }
}

/**
 * A project another window keeps cached and can't let go of (#16724). The
 * dialog says what holds it there, never the folder copy, which is about a
 * folder that didn't respond. A hold that lasts offers that window instead of
 * a retry that can't succeed, and the window comes to the project only now
 * the person chose it (#13291); one that clears on its own offers the request
 * again exactly as it was made, so a new-window open stays one.
 */
async function showProjectHeldElsewhere(
  error: AppError,
  directoryPath: string,
  targetWindow: BrowserWindow,
  retry: () => Promise<void>,
  cliAvailabilityService?: CliAvailabilityService
): Promise<void> {
  const details = error.details?.code === "PROJECT_HELD_ELSEWHERE" ? error.details : undefined;
  const recovery = getProjectHeldRecovery(details);
  const buttons =
    recovery === "none"
      ? ["OK"]
      : [
          recovery === "retry" ? PROJECT_OPEN_RECOVERY_LABELS.retry : SHOW_IN_OTHER_WINDOW_LABEL,
          "Cancel",
        ];
  const { response } = await dialog.showMessageBox(targetWindow, {
    type: "error",
    title: "Couldn't open project",
    message: "Couldn't open project",
    detail: getUserMessage(error),
    buttons,
    defaultId: buttons.length - 1,
    cancelId: buttons.length - 1,
  });
  if (recovery === "none" || response !== 0 || targetWindow.isDestroyed()) return;
  if (recovery === "retry") {
    await retry();
    return;
  }
  await handleDirectoryOpen(directoryPath, targetWindow, cliAvailabilityService, {
    showInOtherWindow: true,
  });
}

/**
 * A folder on this machine, opened in a window that is on a remote host: Open
 * Recent there, its failure recovery, or a folder whose view that window still
 * holds in its cache. The window comes back to this machine to show it, its
 * binding and view together as a host switch moves them. A failure is said in
 * a native dialog, never the renderer's git-init prompt: that renderer belongs
 * to the host, and the prompt would act there.
 */
async function openLocalFolderInHostWindow(
  directoryPath: string,
  targetWindow: BrowserWindow,
  cliAvailabilityService?: CliAvailabilityService,
  options?: { showInOtherWindow?: boolean }
): Promise<void> {
  try {
    const project = await projectStore.addProject(directoryPath);
    const registry = getWindowRegistry();
    const pvm = registry?.getByWindowId(targetWindow.id)?.services.projectViewManager;
    if (!hasLiveProjectView(pvm, project.id)) {
      const owner = findOtherProjectOwner(registry ?? undefined, project.id, {
        windowId: targetWindow.id,
        projectViewManager: pvm,
      });
      // One only keeping it cached lets it go once the switch home has its
      // turn, in the same tick as this window's claim (#13291), unless the
      // person chose to see it there (#16724).
      if (owner && (owner.state !== "cached" || options?.showInOtherWindow === true)) {
        redirectToProjectOwner(owner, project);
        return;
      }
    }
    await switchWindowToLocal(targetWindow.id, project.id);
    if (!targetWindow.isDestroyed()) createApplicationMenu(targetWindow, cliAvailabilityService);
  } catch (error) {
    // A folder with no repository gets its guided setup in a window on this
    // machine instead, which says so if no window opens. Not awaited: an open
    // routed from outside the app runs on the same serialized chain this one
    // joins, and waiting on it would hang.
    if (isAppError(error) && error.code === "NOT_A_GIT_REPO") {
      void openInNewWindow(directoryPath, targetWindow, cliAvailabilityService);
      return;
    }
    console.error("Failed to open project:", error);
    try {
      await showProjectOpenFailure(error, directoryPath, targetWindow, cliAvailabilityService);
    } catch (dialogError) {
      console.error("Failed to surface project open error:", dialogError);
    }
  }
}

export async function handleDirectoryOpen(
  directoryPath: string,
  targetWindow: BrowserWindow,
  cliAvailabilityService?: CliAvailabilityService,
  options?: {
    /** Set once the user chose to open anyway at critical memory pressure (#13638). */
    ignoreMemoryPressure?: boolean;
    /** Go to the project in the window keeping it cached, as the person chose (#16724). */
    showInOtherWindow?: boolean;
  }
): Promise<void> {
  if (targetWindow.isDestroyed()) return;
  supersedePendingHostSwitch(targetWindow.id);
  if (isWindowOnRemoteHost(targetWindow.id)) {
    await openLocalFolderInHostWindow(directoryPath, targetWindow, cliAvailabilityService, options);
    return;
  }
  const requestedAt = Date.now();

  try {
    const project = await projectStore.addProject(directoryPath);
    // A host switch that landed while the folder was being added put this
    // window on a host; it comes back the way any such open does.
    if (isWindowOnRemoteHost(targetWindow.id)) {
      await openLocalFolderInHostWindow(
        directoryPath,
        targetWindow,
        cliAvailabilityService,
        options
      );
      return;
    }

    // Use the target window's own ProjectViewManager for multi-view switching
    // when available. The process-global manager points at the last-created
    // window, so opening a directory from an older window's menu would switch
    // the wrong window's view (#11100).
    const registry = getWindowRegistry();
    const pvm = registry?.getByWindowId(targetWindow.id)?.services.projectViewManager;

    // Same one-live-view rule as the switch handler (#12596): a folder another
    // window already has open goes to that window, and this one stays put.
    if (!hasLiveProjectView(pvm, project.id)) {
      const owner = releaseCachedOwner(
        findOtherProjectOwner(registry ?? undefined, project.id, {
          windowId: targetWindow.id,
          projectViewManager: pvm,
        }),
        project.id,
        project.name,
        { showInOtherWindow: options?.showInOtherWindow === true }
      );
      if (owner) {
        redirectToProjectOwner(owner, project);
        return;
      }
    }

    // A cold open at critical kernel memory pressure goes through the view's
    // own switch instead (#13530): main refuses it there, and the view holds
    // it with an "Open anyway" rather than a renderer starting from here.
    if (
      options?.ignoreMemoryPressure !== true &&
      pvm &&
      !hasReusableProjectView(pvm, project.id) &&
      (await checkKernelPressureCritical())
    ) {
      const wc = getAppWebContents(targetWindow);
      const sendSwitch = (): void => {
        if (wc.isDestroyed()) return;
        wc.send(CHANNELS.MENU_ACTION, {
          actionId: "project.switch",
          args: { projectId: project.id },
        });
      };
      // A send before did-finish-load is dropped, as for the git-init dialog below.
      if (wc.isLoadingMainFrame()) wc.once("did-finish-load", sendSwitch);
      else sendSwitch();
      // The project is in Recent Projects now, whenever it opens.
      createApplicationMenu(targetWindow, cliAvailabilityService);
      return;
    }

    if (pvm) {
      // The workspace this window is leaving, read from its own view manager
      // before the swap flips `activeProjectId` to the incoming project. Unlike
      // the project pointer below it this survives a scratch, which has no
      // project row to be the current project of (#11936).
      const departingWorkspaceId = pvm.getActiveProjectId();

      // One id for the swap's trace and the view's switch notice, so the view's
      // status-timing report finds the record begun here. Timed only when a
      // worktree load follows, as on the IPC switch path.
      const switchId = randomUUID();
      const statusTimingDeadlineAt = getWorkspaceClientRef()
        ? projectSwitchStatusTiming.begin(switchId, project.id, targetWindow.id, requestedAt)
        : undefined;
      // Held until the manager's inventory has the view, so a switch arriving
      // from another window in the meantime is sent here rather than duplicating it.
      const releaseClaim = claimProjectActivation(project.id, targetWindow.id);
      const { view, isNew } = await pvm
        .switchTo(project.id, project.path, { switchId, entryPoint: "menu" })
        .catch((error: unknown) => {
          projectSwitchStatusTiming.fail(switchId, "swap-failed");
          throw error;
        })
        .finally(releaseClaim);
      // Third switch entry point, and the one that bypasses `activateProjectView`
      // entirely. Without this, opening a project from File → Recent Projects as
      // the very first switch of a session leaves the history holding only the
      // destination, so `Cmd+Alt+=` has nowhere to go back to.
      //
      // History takes the departing *workspace*, not the project pointer: this
      // menu stays reachable from a scratch, and the pointer is null there. The
      // pointer still names the project row that goes to the background and
      // whose bumped `lastOpened` every cached view hears (#8561).
      const menuHistory = getProjectHistory(targetWindow.id);
      if (departingWorkspaceId) menuHistory.record(departingWorkspaceId);
      menuHistory.record(project.id);

      await completeLocalProjectActivation({
        targetWindow,
        project,
        view,
        isNew,
        outgoingProjectId: projectStore.getCurrentProjectId(),
        switchId,
        statusTimingDeadlineAt,
        clients: {
          workspace: getWorkspaceClientRef(),
          broker: getWorktreePortBrokerRef(),
          pty: getPtyClient(),
        },
        logPrefix: "[menu]",
      });
    } else {
      // Fallback: legacy single-view switch
      const wCtx = registry?.getByWindowId(targetWindow.id);
      const switchService = wCtx?.services.projectSwitchService;
      if (!switchService) {
        console.error("[menu] ProjectSwitchService not available yet, cannot switch project");
        return;
      }
      await switchService.switchProject(project.id);
    }

    createApplicationMenu(targetWindow, cliAvailabilityService);
  } catch (error) {
    // A folder that isn't a repository yet is a guided-setup opportunity, not an
    // error: hand it to the renderer's existing GitInitDialog so the user can
    // confirm initializing it. Keyed to the structured AppError code rather than
    // message text — `addProject` is called in-process here, so the thrown
    // AppError instance survives intact (no structured-clone boundary). Covers
    // Dock drop, Cmd+O, and Recent Projects alike, since all three land here.
    if (isAppError(error) && error.code === "NOT_A_GIT_REPO") {
      if (targetWindow.isDestroyed()) return;

      const rendererTarget = getAppWebContents(targetWindow);
      const sendOpenGitInitDialog = (): void => {
        if (rendererTarget.isDestroyed()) return;
        rendererTarget.send(CHANNELS.PROJECT_OPEN_GIT_INIT_DIALOG, { directoryPath });
      };

      // A send before `did-finish-load` is dropped with no queue, which is the
      // cold-launch Dock-drop case (the folder opens while the window is still
      // loading). Gate on `isLoadingMainFrame()`, not `isLoading()`: the latter
      // is true while *any* frame is loading (an HTML preview iframe, say), but
      // `did-finish-load` only fires for the main frame — so a bare `isLoading()`
      // could park the send on an event that never arrives. Read it here rather
      // than before the await above, so a load that finished while `addProject`
      // was running isn't waited on forever.
      if (rendererTarget.isLoadingMainFrame()) {
        rendererTarget.once("did-finish-load", sendOpenGitInitDialog);
      } else {
        sendOpenGitInitDialog();
      }
      return;
    }

    // Logged only after the guided path declines the error — a folder that just
    // needs initializing is an expected user choice, not a failure.
    console.error("Failed to open project:", error);

    try {
      await showProjectOpenFailure(error, directoryPath, targetWindow, cliAvailabilityService);
    } catch (dialogError) {
      console.error("Failed to surface project open error:", dialogError);
    }
  } finally {
    // The third switch entry point, and the one that bypasses
    // `activateProjectView` — nothing else on this path writes the title, and
    // the next notification tick may be far off. In `finally` for the same
    // reason the IPC switch handler converges there: a swap that committed
    // visually before a later step threw still moved what this window shows.
    notificationService.refreshTitles();
  }
}
