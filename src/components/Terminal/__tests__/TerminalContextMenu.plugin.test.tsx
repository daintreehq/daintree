// @vitest-environment jsdom
/**
 * Plugin panels get the generic panel menu, not the terminal one (#11228).
 *
 * A plugin-contributed kind matches none of the built-in panel type guards, so
 * before this it fell through to the terminal-flavored default branch and was
 * offered "Duplicate", "Kill terminal…" and friends — none of which mean
 * anything for a plugin view. `hasPty` gated only some of those items, so the
 * mislabeled ones survived.
 */
import { registerPanelFocusHandler } from "@/components/Panel/panelFocusRegistry";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, render, screen, cleanup } from "@testing-library/react";

const menuCloseHook = vi.hoisted(() => ({
  current: undefined as ((event: Event) => void) | undefined,
}));

// Render menu content synchronously. Radix only mounts it behind a real
// right-click into a portal, which tells us nothing about which branch ran —
// the branch choice is the whole contract under test here.
vi.mock("@/components/ui/context-menu", () => {
  const Passthrough = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
  const Item = ({
    children,
    onSelect,
    disabled,
    destructive,
    keybinding,
  }: {
    children?: React.ReactNode;
    onSelect?: () => void;
    disabled?: boolean;
    destructive?: boolean;
    keybinding?: string;
  }) => (
    <button
      disabled={disabled}
      data-destructive={destructive || undefined}
      onClick={() => onSelect?.()}
    >
      {children}
      {/* The real primitive draws the action's live binding; the mock draws
          the combo the test resolves for it. */}
      {keybinding && keybindingDisplays.current[keybinding] && (
        <kbd>{keybindingDisplays.current[keybinding]}</kbd>
      )}
    </button>
  );
  return {
    ContextMenu: Passthrough,
    ContextMenuTrigger: Passthrough,
    ContextMenuContent: ({
      children,
      onCloseAutoFocus,
    }: {
      children?: React.ReactNode;
      onCloseAutoFocus?: (event: Event) => void;
    }) => {
      // Captured so a test can play the close Radix runs once the menu is gone.
      menuCloseHook.current = onCloseAutoFocus;
      return <div data-testid="context-menu-content">{children}</div>;
    },
    ContextMenuItem: Item,
    ContextMenuActionItem: Item,
    ContextMenuCheckboxItem: Item,
    ContextMenuRadioGroup: Passthrough,
    ContextMenuRadioItem: Item,
    ContextMenuSeparator: () => <hr />,
    ContextMenuLabel: Passthrough,
    ContextMenuShortcut: ({ children }: { children?: React.ReactNode }) => <kbd>{children}</kbd>,
    ContextMenuMeta: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
    ContextMenuGroup: Passthrough,
    ContextMenuPortal: Passthrough,
    ContextMenuSub: Passthrough,
    // The worktree rows are the submenu's business, not the panel commands'.
    ContextMenuSubContent: () => null,
    ContextMenuSubTrigger: ({ children }: { children?: React.ReactNode }) => (
      <div data-subtrigger>{children}</div>
    ),
  };
});

const dispatch = vi.hoisted(() => vi.fn());

vi.mock("@/services/ActionService", () => ({
  actionService: {
    dispatch,
    get: () => undefined,
    list: () => [],
  },
}));

vi.mock("@/services/TerminalInstanceService", () => {
  const terminalInstanceService = {
    get: () => undefined,
    getTerminal: () => undefined,
    getSelection: () => "",
  };
  return {
    createTerminalPaintPlane: () => terminalInstanceService,
  };
});

const worktreeList = vi.hoisted(() => ({
  current: [] as Array<{ id: string; path: string; name: string }>,
}));

vi.mock("@/hooks/useSidebarWorktreeOrder", () => ({
  useSidebarWorktreeOrder: () => worktreeList.current,
}));

const contributedItems = vi.hoisted(() => ({
  current: [] as Array<{ pluginId: string; item: { actionId: string; label: string } }>,
}));

vi.mock("@/hooks/usePluginContextMenuItems", () => ({
  usePluginContextMenuItems: () => contributedItems.current,
}));

vi.mock("@/store/voiceRecordingStore", () => ({
  useVoiceRecordingStore: (selector: (s: unknown) => unknown) =>
    selector({ lockedTarget: null, recentTargets: [] }),
}));

vi.mock("@/store/fleetArmingStore", () => ({
  useFleetArmingStore: Object.assign(
    (selector: (s: { armedIds: Set<string>; crossHostTargets: unknown[] }) => unknown) =>
      selector({ armedIds: new Set<string>(), crossHostTargets: [] }),
    { getState: () => ({ armedIds: new Set<string>(), crossHostTargets: [] }) }
  ),
  isFleetArmEligible: () => false,
  selectFleetMemberCount: (s: { armedIds: Set<string>; crossHostTargets: unknown[] }) =>
    s.armedIds.size + s.crossHostTargets.length,
}));

const panelsById = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const layoutState = vi.hoisted(() => ({
  current: {
    maximizeTarget: null as { type: "panel" | "group"; id: string } | null,
    group: undefined as { id: string; panelIds: string[] } | undefined,
  },
}));

vi.mock("@/store", () => ({
  usePanelStore: (
    selector: (s: {
      panelsById: Record<string, unknown>;
      maximizeTarget: { type: "panel" | "group"; id: string } | null;
      getPanelGroup: () => { id: string; panelIds: string[] } | undefined;
      watchedPanels: Set<string>;
    }) => unknown
  ) =>
    selector({
      panelsById: panelsById.current,
      maximizeTarget: layoutState.current.maximizeTarget,
      getPanelGroup: () => layoutState.current.group,
      watchedPanels: new Set<string>(),
    }),
}));

const keybindingDisplays = vi.hoisted(() => ({ current: {} as Record<string, string> }));

vi.mock("@/hooks/useKeybinding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useKeybinding")>()),
  useKeybindingDisplay: (actionId: string) => keybindingDisplays.current[actionId] ?? "",
}));

import {
  getPanelKindConfig,
  panelKindIsDockable,
  registerPanelKind,
  unregisterPanelKind,
} from "@shared/config/panelKindRegistry";
import { registerTour } from "@/components/Tour/tourRegistry";
import { publishRegisteredPluginActions } from "@/services/plugin/registeredPluginActions";
import { usePluginPanelMenuStore } from "@/store/pluginPanelMenuStore";
import type { PanelLocation } from "@/types";
import { TerminalContextMenu } from "../TerminalContextMenu";
import {
  canReloadPanelKind,
  getGenericPanelMenuGroups,
  type GenericPanelMenuInput,
} from "@/components/Panel/genericPanelMenu";
import {
  __resetPanelCloseGuardsForTests,
  registerPanelCloseGuard,
} from "@/services/panelCloseGuard";
import { load as loadTerminalService } from "@/services/terminal/terminalInstanceServiceAccessor";

// A PTY-backed plugin kind. Registered so the real `panelKindHasPty` reports
// `hasPty: true` for it, which is what keeps such a panel on the terminal menu
// despite carrying a `pluginId`.
const PTY_PLUGIN_KIND = "acme.shell";
const VIEW_PLUGIN_KIND = "acme.dashboard";

// Terminal-only labels that must never reach a plugin panel. Rename and Trash
// read the same on both menus, so the branch shows in the rows only one of them
// draws: the terminal's Kill and info rows against the generic Remove.
const TERMINAL_ONLY_LABELS = ["Duplicate", "Kill terminal…", "View terminal info"];
const GENERIC_ONLY_LABEL = "Remove panel";

type Row = "---" | { label: string; disabled: boolean; destructive: boolean };

/** A row's label: all of its text but the shortcut hint. */
function rowLabel(node: Element): string {
  return Array.from(node.childNodes)
    .filter((child) => !(child instanceof Element && child.tagName === "KBD"))
    .map((child) => child.textContent ?? "")
    .join("")
    .trim();
}

/** The menu's rows in order, submenu triggers and separators included. */
function menuRows(): Row[] {
  return Array.from(
    screen.getByTestId("context-menu-content").querySelectorAll("button, [data-subtrigger], hr")
  ).map((node) =>
    node.tagName === "HR"
      ? "---"
      : {
          label: rowLabel(node),
          disabled: node.hasAttribute("disabled"),
          destructive: node.hasAttribute("data-destructive"),
        }
  );
}

/** The shared list, drawn the way the menu should draw it. */
function sharedRows(input: Partial<GenericPanelMenuInput> = {}): Row[] {
  return getGenericPanelMenuGroups({
    location: "grid",
    isMaximized: false,
    isDockable: true,
    canMoveToWorktree: false,
    canReload: true,
    ...input,
  }).flatMap((group, index) => [
    ...(index > 0 ? ["---" as const] : []),
    ...group.map((command) => ({
      label: command.label,
      disabled: command.disabled ?? false,
      destructive: command.destructive ?? false,
    })),
  ]);
}

function commandLabel(input: Partial<GenericPanelMenuInput>, id: string): string {
  const command = getGenericPanelMenuGroups({
    location: "grid",
    isMaximized: false,
    isDockable: true,
    canMoveToWorktree: false,
    canReload: true,
    ...input,
  })
    .flat()
    .find((entry) => entry.id === id);
  if (!command) throw new Error(`no ${id} command`);
  return command.label;
}

function findRow(label: string): HTMLButtonElement | undefined {
  return Array.from(screen.getByTestId("context-menu-content").querySelectorAll("button")).find(
    (button) => rowLabel(button) === label
  );
}

function renderMenuFor(panel: Record<string, unknown>, forceLocation?: PanelLocation) {
  panelsById.current = { "panel-1": panel };
  return render(
    <TerminalContextMenu terminalId="panel-1" forceLocation={forceLocation}>
      <div>Panel body</div>
    </TerminalContextMenu>
  );
}

function registerPluginKind(
  id: string,
  options: {
    hasPty?: boolean;
    dockable?: boolean;
    name?: string;
    tourId?: string;
    hasPluginSettings?: boolean;
    hasPluginDatabases?: boolean;
    pluginMenu?: Array<{ actionId: string; label?: string }>;
  } = {}
) {
  registerPanelKind({
    ...(options.hasPluginSettings ? { hasPluginSettings: true } : {}),
    ...(options.hasPluginDatabases ? { hasPluginDatabases: true } : {}),
    ...(options.pluginMenu ? { pluginMenu: options.pluginMenu } : {}),
    id,
    name: options.name ?? id,
    iconId: "terminal",
    color: "#abcdef",
    hasPty: options.hasPty ?? false,
    canRestart: options.hasPty ?? false,
    canConvert: false,
    extensionId: "acme",
    ...(options.dockable !== undefined ? { dockable: options.dockable } : {}),
    ...(options.tourId !== undefined ? { tourId: options.tourId } : {}),
  });
}

const tourCleanups: Array<() => void> = [];

/** Registers a tour under `id` so a kind declaring it has something to play. */
function registerPlayableTour(id: string) {
  tourCleanups.push(
    registerTour({
      summary: { id, title: "Acme Tour", minutes: 1, chapterTitles: ["One"] },
      load: () => Promise.reject(new Error("not under test")),
    })
  );
}

const pluginPanel = {
  id: "panel-1",
  title: "Dashboard",
  kind: VIEW_PLUGIN_KIND,
  pluginId: "acme",
  worktreeId: "wt-1",
};

// The service mock never evaluates the real module, so nothing registers it;
// loading caches the mock for the synchronous peek() call sites.
beforeAll(async () => {
  await loadTerminalService();
});

describe("TerminalContextMenu — plugin panels (#11228)", () => {
  afterEach(() => {
    // Unmounted first: dropping a kind while the menu still listens would
    // notify it outside act().
    cleanup();
    for (const cleanupTour of tourCleanups.splice(0)) cleanupTour();
    dispatch.mockReset();
    worktreeList.current = [];
    layoutState.current = { maximizeTarget: null, group: undefined };
    keybindingDisplays.current = {};
    unregisterPanelKind(PTY_PLUGIN_KIND);
    unregisterPanelKind(VIEW_PLUGIN_KIND);
    publishRegisteredPluginActions([]);
    usePluginPanelMenuStore.setState({ workerMenusByPanelId: {}, viewMenusByPanelId: {} });
    __resetPanelCloseGuardsForTests();
  });

  it.each(TERMINAL_ONLY_LABELS)("never offers %s on a plugin panel", (label) => {
    renderMenuFor(pluginPanel);

    expect(screen.getByText(GENERIC_ONLY_LABEL)).toBeTruthy();
    expect(screen.queryByText(label)).toBeNull();
  });

  it("draws the shared list row for row, the worktree move first (#12606)", () => {
    // The header's overflow menu is held to this same list; asserting both
    // against it is what keeps the two menus from drifting apart again.
    registerPluginKind(VIEW_PLUGIN_KIND);
    worktreeList.current = [
      { id: "wt-1", path: "/repo", name: "main" },
      { id: "wt-2", path: "/repo-feature", name: "feature" },
    ];
    renderMenuFor(pluginPanel);

    expect(menuRows()).toEqual(
      sharedRows({ canMoveToWorktree: true, isDockable: panelKindIsDockable(VIEW_PLUGIN_KIND) })
    );
    expect(findRow("Remove panel")).toBeDefined();
  });

  it.each([
    ["an unregistered plugin", { kind: VIEW_PLUGIN_KIND, pluginId: "acme" }],
    ["file", { kind: "file", filePath: "/repo/README.md" }],
    ["file-browser", { kind: "file-browser" }],
    ["diff", { kind: "diff" }],
  ] as const)("draws the shared list for %s panels", (_label, fields) => {
    renderMenuFor({ ...pluginPanel, pluginId: undefined, ...fields });

    expect(menuRows()).toEqual(
      sharedRows({
        isDockable: panelKindIsDockable(fields.kind),
        canReload: canReloadPanelKind(fields.kind),
      })
    );
  });

  it("offers the worktree move to a panel whose worktree has gone", () => {
    worktreeList.current = [{ id: "wt-2", path: "/repo-feature", name: "feature" }];
    renderMenuFor({ ...pluginPanel, worktreeId: "wt-gone" });

    const moveLabel = commandLabel({ canMoveToWorktree: true }, "move-to-worktree");
    expect(menuRows()[0]).toEqual({ label: moveLabel, disabled: false, destructive: false });
  });

  it("offers no worktree move when the panel's own worktree is the only one", () => {
    worktreeList.current = [{ id: "wt-1", path: "/repo", name: "main" }];
    renderMenuFor(pluginPanel);

    const moveLabel = commandLabel({ canMoveToWorktree: true }, "move-to-worktree");
    expect(document.querySelector("[data-subtrigger]")).toBeNull();
    expect(menuRows()).not.toContainEqual(expect.objectContaining({ label: moveLabel }));
  });

  it("follows a forced dock location over the stored one", () => {
    renderMenuFor({ ...pluginPanel, location: "grid" }, "dock");

    expect(menuRows()).toEqual(sharedRows({ location: "dock" }));
    findRow(commandLabel({ location: "dock" }, "move-to-grid"))!.click();
    expect(dispatch).toHaveBeenCalledWith(
      "terminal.moveToGrid",
      { terminalId: "panel-1" },
      expect.anything()
    );
  });

  it("offers Restore when the panel's tab group is the one maximized", () => {
    layoutState.current = {
      maximizeTarget: { type: "group", id: "group-1" },
      group: { id: "group-1", panelIds: ["panel-2", "panel-1"] },
    };
    registerPluginKind(VIEW_PLUGIN_KIND);
    renderMenuFor(pluginPanel);

    expect(menuRows()).toEqual(sharedRows({ isMaximized: true }));
  });

  it("shows the maximize keybinding on the maximize row alone", () => {
    keybindingDisplays.current = { "terminal.maximize": "Ctrl+Shift+F" };
    registerPluginKind(VIEW_PLUGIN_KIND);
    renderMenuFor(pluginPanel);

    const hints = Array.from(
      screen.getByTestId("context-menu-content").querySelectorAll("button kbd")
    ).map((kbd) => [rowLabel(kbd.closest("button")!), kbd.textContent]);
    expect(hints).toEqual([[commandLabel({}, "toggle-maximize"), "Ctrl+Shift+F"]]);
  });

  it.each([
    ["move-to-dock", "terminal.moveToDock"],
    ["toggle-maximize", "terminal.toggleMaximize"],
    ["rename", "terminal.rename"],
    ["background", "terminal.background"],
    ["trash", "terminal.trash"],
    ["kill", "terminal.kill"],
  ])("routes %s to %s for this panel", (commandId, actionId) => {
    registerPluginKind(VIEW_PLUGIN_KIND);
    renderMenuFor(pluginPanel);

    findRow(commandLabel({}, commandId))!.click();

    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(actionId, { terminalId: "panel-1" }, expect.anything());
  });

  it("reloads this panel by id, never the focused one (#12611)", () => {
    registerPluginKind(VIEW_PLUGIN_KIND);
    renderMenuFor(pluginPanel);

    findRow(commandLabel({}, "reload"))!.click();

    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(
      "plugin.reloadPanel",
      { panelId: "panel-1" },
      expect.anything()
    );
  });

  it("offers a kind's declared tour in the shared list and plays it by id (#12774)", () => {
    registerPluginKind(VIEW_PLUGIN_KIND, { name: "Dashboard", tourId: "acme.dashboard-intro" });
    registerPlayableTour("acme.dashboard-intro");
    renderMenuFor(pluginPanel);

    expect(menuRows()).toEqual(sharedRows({ tourLabel: "Dashboard welcome tour" }));
    findRow("Dashboard welcome tour")!.click();

    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(
      "help.tour.show",
      { tourId: "acme.dashboard-intro" },
      expect.anything()
    );
  });

  it("offers a declared tour only once it is registered (#12774)", () => {
    registerPluginKind(VIEW_PLUGIN_KIND, { name: "Dashboard", tourId: "acme.dashboard-intro" });
    renderMenuFor(pluginPanel);
    expect(menuRows()).toEqual(sharedRows());
    cleanup();

    registerPlayableTour("acme.dashboard-intro");
    renderMenuFor(pluginPanel);
    expect(menuRows()).toEqual(sharedRows({ tourLabel: "Dashboard welcome tour" }));
  });

  it("asks a panel holding unsaved work before removing it", async () => {
    let verdict: "proceed" | "cancel" = "cancel";
    const guard = vi.fn(async () => verdict);
    registerPanelCloseGuard("panel-1", guard);
    renderMenuFor(pluginPanel);
    const remove = findRow(commandLabel({}, "kill"))!;

    remove.click();
    await act(async () => {});
    expect(guard).toHaveBeenCalledTimes(1);
    expect(dispatch).not.toHaveBeenCalled();

    verdict = "proceed";
    remove.click();
    await act(async () => {});
    expect(dispatch).toHaveBeenCalledWith(
      "terminal.kill",
      { terminalId: "panel-1" },
      expect.anything()
    );
  });

  it("removes once when Remove is picked again while the prompt is up", async () => {
    let answer: (verdict: "proceed" | "cancel") => void = () => {};
    const guard = vi.fn(() => new Promise<"proceed" | "cancel">((resolve) => (answer = resolve)));
    registerPanelCloseGuard("panel-1", guard);
    renderMenuFor(pluginPanel);
    const remove = findRow(commandLabel({}, "kill"))!;

    remove.click();
    await act(async () => {});
    remove.click();
    await act(async () => answer("proceed"));

    expect(guard).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("still gives a built-in terminal the terminal menu", () => {
    // Guards the discriminator: keying off `pluginId` must not drag an ordinary
    // terminal into the generic branch.
    renderMenuFor({
      id: "panel-1",
      title: "Agent",
      kind: "terminal",
      worktreeId: "wt-1",
    });

    expect(screen.queryByText(GENERIC_ONLY_LABEL)).toBeNull();
    // Every label the plugin-panel cases refuse is one this menu draws.
    for (const label of TERMINAL_ONLY_LABELS) expect(screen.getByText(label)).toBeTruthy();
  });

  it("moves to the terminal menu when the plugin registers a PTY kind after mount", () => {
    renderMenuFor({
      id: "panel-1",
      title: "Acme Shell",
      kind: PTY_PLUGIN_KIND,
      pluginId: "acme",
      worktreeId: "wt-1",
    });
    expect(screen.getByText(GENERIC_ONLY_LABEL)).toBeTruthy();
    expect(screen.queryByText("Kill terminal…")).toBeNull();

    act(() => registerPluginKind(PTY_PLUGIN_KIND, { hasPty: true }));

    expect(screen.queryByText(GENERIC_ONLY_LABEL)).toBeNull();
    expect(screen.getByText("Kill terminal…")).toBeTruthy();
  });

  it("keeps other plugins' rows above Trash and Kill, so destruction still ends the menu (#15236)", () => {
    contributedItems.current = [
      { pluginId: "acme", item: { actionId: "acme.explain", label: "Explain output" } },
    ];
    try {
      renderMenuFor({
        id: "panel-1",
        title: "Agent",
        kind: "terminal",
        worktreeId: "wt-1",
      });

      const rows = menuRows();
      const labels = rows.map((row) => (row === "---" ? row : row.label));
      const contributed = labels.indexOf("Explain output");
      expect(contributed).toBeGreaterThan(-1);
      expect(contributed).toBeLessThan(labels.indexOf("Rename"));
      expect(labels.at(-1)).toBe("Kill terminal…");
      // Its own group: a separator on either side.
      expect(labels[contributed - 1]).toBe("---");
      expect(labels[contributed + 1]).toBe("---");
    } finally {
      contributedItems.current = [];
    }
  });

  it("gives a PTY-backed plugin panel the terminal menu, not the generic one", () => {
    // The load-bearing case behind `&& !hasPty`: a plugin can contribute a
    // PTY-backed kind that renders through TerminalPane and is stamped with
    // pluginId. It's a genuine terminal, so keying off pluginId alone would
    // strip its copy/paste/redraw/restart — the regression this guards.
    registerPluginKind(PTY_PLUGIN_KIND, { hasPty: true });
    renderMenuFor({
      id: "panel-1",
      title: "Acme Shell",
      kind: PTY_PLUGIN_KIND,
      pluginId: "acme",
      worktreeId: "wt-1",
    });

    expect(screen.queryByText(GENERIC_ONLY_LABEL)).toBeNull();
    expect(screen.getByText("Kill terminal…")).toBeTruthy();
    // Its kind has no duplicate recipe, so a Duplicate here would throw.
    expect(screen.queryByText("Duplicate")).toBeNull();
    expect(screen.queryByText(/welcome tour$/i)).toBeNull();
  });

  it("offers a tour a built-in kind declares, with no menu changes (#12774)", () => {
    const browser = getPanelKindConfig("browser")!;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    registerPanelKind({ ...browser, tourId: "browser-intro" });
    registerPlayableTour("browser-intro");
    try {
      renderMenuFor({
        id: "panel-1",
        title: "Docs",
        kind: "browser",
        browserUrl: "https://example.com",
        worktreeId: "wt-1",
      });

      findRow(`${browser.name} welcome tour`)!.click();

      expect(dispatch).toHaveBeenCalledWith(
        "help.tour.show",
        { tourId: "browser-intro" },
        expect.anything()
      );
    } finally {
      cleanup();
      registerPanelKind(browser);
      warnSpy.mockRestore();
    }
  });

  it("offers a PTY-backed plugin kind's tour on the terminal menu (#12774)", () => {
    registerPluginKind(PTY_PLUGIN_KIND, {
      hasPty: true,
      name: "Shell",
      tourId: "acme.shell-intro",
    });
    registerPlayableTour("acme.shell-intro");
    renderMenuFor({
      id: "panel-1",
      title: "Acme Shell",
      kind: PTY_PLUGIN_KIND,
      pluginId: "acme",
      worktreeId: "wt-1",
    });

    findRow("Shell welcome tour")!.click();

    expect(dispatch).toHaveBeenCalledWith(
      "help.tour.show",
      { tourId: "acme.shell-intro" },
      expect.anything()
    );
  });

  /** Plays the close Radix runs once the menu is gone, then the next task turn. */
  async function closeMenu(): Promise<Event> {
    const event = new Event("closeAutoFocus", { cancelable: true });
    act(() => menuCloseHook.current?.(event));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    return event;
  }

  it.each([
    ["a view panel's generic menu", VIEW_PLUGIN_KIND, false],
    ["a PTY-backed panel's terminal menu", PTY_PLUGIN_KIND, true],
  ] as const)(
    "opens the plugin's settings from %s after focus is back on the pane",
    async (_label, kind, hasPty) => {
      registerPluginKind(kind, { hasPty, hasPluginSettings: true });
      renderMenuFor({
        id: "panel-1",
        title: "Acme",
        kind,
        pluginId: "acme",
        worktreeId: "wt-1",
      });

      findRow("Plugin settings…")!.click();
      expect(dispatch).not.toHaveBeenCalledWith(
        "plugin.openSettings",
        expect.anything(),
        expect.anything()
      );
      const event = await closeMenu();

      // Restoration was left to the primitive, and the settings home opened after.
      expect(event.defaultPrevented).toBe(false);
      expect(dispatch).toHaveBeenCalledWith(
        "plugin.openSettings",
        { pluginId: "acme" },
        expect.anything()
      );
    }
  );

  it("starts a deferred action in its own panel when focus was restored to another one", async () => {
    registerPluginKind(VIEW_PLUGIN_KIND, { hasPluginDatabases: true });
    renderMenuFor(pluginPanel);
    const own = document.createElement("div");
    own.dataset.panelId = pluginPanel.id;
    own.tabIndex = -1;
    const other = document.createElement("input");
    document.body.append(own, other);
    const unregister = registerPanelFocusHandler(pluginPanel.id, () => {
      own.focus();
      return true;
    });
    try {
      findRow("Back up data…")!.click();
      // The primitive hands focus back to what had it before the right-click.
      other.focus();
      let focusedAtDispatch: Element | null = null;
      dispatch.mockImplementation(async () => {
        focusedAtDispatch = document.activeElement;
        return { ok: true };
      });

      await closeMenu();

      expect(dispatch).toHaveBeenCalledWith(
        "plugin.backupDatabases",
        expect.anything(),
        expect.anything()
      );
      expect(focusedAtDispatch).toBe(own);
    } finally {
      unregister();
      own.remove();
      other.remove();
    }
  });

  it("renders Back up data… and the plugin's own items as the shared list does", () => {
    registerPluginKind(VIEW_PLUGIN_KIND, {
      hasPluginDatabases: true,
      hasPluginSettings: true,
      pluginMenu: [{ actionId: "acme.refresh" }, { actionId: "acme.missing" }],
    });
    act(() => publishRegisteredPluginActions([["acme.refresh", "Refresh data"]]));
    renderMenuFor(pluginPanel);

    expect(menuRows()).toEqual(
      sharedRows({
        canMoveToWorktree: false,
        isDockable: panelKindIsDockable(VIEW_PLUGIN_KIND),
        hasPluginDatabases: true,
        hasPluginSettings: true,
        pluginMenuItems: [{ actionId: "acme.refresh", label: "Refresh data" }],
      })
    );
    expect(findRow("Back up data…")).toBeDefined();
  });

  it("dispatches a plugin's own item with the panel it was opened on, after focus is back", async () => {
    registerPluginKind(VIEW_PLUGIN_KIND, { pluginMenu: [{ actionId: "acme.refresh" }] });
    act(() => publishRegisteredPluginActions([["acme.refresh", "Refresh data"]]));
    renderMenuFor(pluginPanel);

    findRow("Refresh data")!.click();
    expect(dispatch).not.toHaveBeenCalledWith("acme.refresh", expect.anything(), expect.anything());
    await closeMenu();

    expect(dispatch).toHaveBeenCalledWith(
      "acme.refresh",
      { panelId: "panel-1" },
      expect.anything()
    );
  });

  it.each([
    ["a view panel's generic menu", VIEW_PLUGIN_KIND, false],
    ["a PTY-backed panel's terminal menu", PTY_PLUGIN_KIND, true],
  ] as const)("backs up the plugin's data from %s", async (_label, kind, hasPty) => {
    registerPluginKind(kind, { hasPty, hasPluginDatabases: true });
    renderMenuFor({ id: "panel-1", title: "Acme", kind, pluginId: "acme", worktreeId: "wt-1" });

    findRow("Back up data…")!.click();
    await closeMenu();

    expect(dispatch).toHaveBeenCalledWith(
      "plugin.backupDatabases",
      { pluginId: "acme" },
      expect.anything()
    );
  });

  it("offers no settings entry for a kind whose plugin has none", () => {
    registerPluginKind(VIEW_PLUGIN_KIND);
    renderMenuFor({ id: "panel-1", title: "Acme", kind: VIEW_PLUGIN_KIND, worktreeId: "wt-1" });
    expect(findRow("Plugin settings…")).toBeUndefined();
  });

  describe("published menu entries (#13213)", () => {
    it("adds the view's and the backend's lists after the manifest's", () => {
      registerPluginKind(VIEW_PLUGIN_KIND, { pluginMenu: [{ actionId: "acme.refresh" }] });
      act(() =>
        publishRegisteredPluginActions([
          ["acme.refresh", "Refresh data"],
          ["acme.open-row", "Open row"],
          ["acme.export", "Export"],
        ])
      );
      usePluginPanelMenuStore.setState({
        viewMenusByPanelId: { "panel-1": [{ actionId: "acme.open-row", label: "Open Acme" }] },
        workerMenusByPanelId: { "panel-1": { acme: [{ actionId: "acme.export" }] } },
      });
      renderMenuFor(pluginPanel);

      expect(menuRows()).toEqual(
        sharedRows({
          canMoveToWorktree: false,
          isDockable: panelKindIsDockable(VIEW_PLUGIN_KIND),
          pluginMenuItems: [
            { actionId: "acme.refresh", label: "Refresh data" },
            { actionId: "acme.open-row", label: "Open Acme" },
            { actionId: "acme.export", label: "Export" },
          ],
        })
      );
    });

    it("follows a republish while the menu is live", () => {
      registerPluginKind(VIEW_PLUGIN_KIND);
      act(() => publishRegisteredPluginActions([["acme.open-row", "Open row"]]));
      renderMenuFor(pluginPanel);
      expect(findRow("Open row")).toBeUndefined();

      act(() =>
        usePluginPanelMenuStore.getState().setViewItems("panel-1", [{ actionId: "acme.open-row" }])
      );
      expect(findRow("Open row")).toBeDefined();

      act(() => usePluginPanelMenuStore.getState().setViewItems("panel-1", []));
      expect(findRow("Open row")).toBeUndefined();
    });

    it("never shows another plugin's backend list on the panel", () => {
      registerPluginKind(VIEW_PLUGIN_KIND);
      act(() => publishRegisteredPluginActions([["other.run", "Run other"]]));
      usePluginPanelMenuStore.setState({
        workerMenusByPanelId: { "panel-1": { other: [{ actionId: "other.run" }] } },
      });
      renderMenuFor(pluginPanel);
      expect(findRow("Run other")).toBeUndefined();
    });

    it("gives a PTY-backed plugin panel its plugin's entries, dispatched with the panel", async () => {
      registerPluginKind(PTY_PLUGIN_KIND, {
        hasPty: true,
        pluginMenu: [{ actionId: "acme.restart-server" }],
      });
      act(() =>
        publishRegisteredPluginActions([
          ["acme.restart-server", "Restart server"],
          ["acme.tail-logs", "Tail logs"],
        ])
      );
      usePluginPanelMenuStore.setState({
        workerMenusByPanelId: { "panel-1": { acme: [{ actionId: "acme.tail-logs" }] } },
      });
      // What addPanel records for a PTY-backed plugin kind: a terminal, with
      // the kind it was opened as kept beside it.
      renderMenuFor({
        id: "panel-1",
        title: "Acme Shell",
        kind: "terminal",
        pluginPanelKindId: PTY_PLUGIN_KIND,
        worktreeId: "wt-1",
      });

      const labels = menuRows().map((row) => (row === "---" ? row : row.label));
      expect(labels).toContain("Kill terminal…");
      const info = labels.indexOf("View terminal info");
      expect(info).toBeGreaterThan(-1);
      expect(labels.slice(info + 1, info + 4)).toEqual([
        "Copy terminal ID…anel-1",
        "Restart server",
        "Tail logs",
      ]);

      findRow("Tail logs")!.click();
      await closeMenu();
      expect(dispatch).toHaveBeenCalledWith(
        "acme.tail-logs",
        { panelId: "panel-1" },
        expect.anything()
      );
    });

    it("keeps a PTY plugin panel a full terminal while its plugin kind is unregistered", () => {
      act(() => publishRegisteredPluginActions([["acme.tail-logs", "Tail logs"]]));
      usePluginPanelMenuStore.setState({
        workerMenusByPanelId: { "panel-1": { acme: [{ actionId: "acme.tail-logs" }] } },
      });
      renderMenuFor({
        id: "panel-1",
        title: "Acme Shell",
        kind: "terminal",
        pluginPanelKindId: PTY_PLUGIN_KIND,
        worktreeId: "wt-1",
      });

      expect(screen.getByText("Kill terminal…")).toBeTruthy();
      expect(screen.queryByText(GENERIC_ONLY_LABEL)).toBeNull();
      expect(findRow("Tail logs")).toBeUndefined();
    });

    it("keeps a live PTY plugin panel a terminal when its kind re-registers without a PTY", () => {
      registerPluginKind(PTY_PLUGIN_KIND, { hasPty: false });
      act(() => publishRegisteredPluginActions([["acme.tail-logs", "Tail logs"]]));
      usePluginPanelMenuStore.setState({
        workerMenusByPanelId: { "panel-1": { acme: [{ actionId: "acme.tail-logs" }] } },
      });
      renderMenuFor({
        id: "panel-1",
        title: "Acme Shell",
        kind: "terminal",
        pluginPanelKindId: PTY_PLUGIN_KIND,
        worktreeId: "wt-1",
      });

      expect(screen.getByText("Kill terminal…")).toBeTruthy();
      expect(screen.queryByText(GENERIC_ONLY_LABEL)).toBeNull();
      expect(findRow("Tail logs")).toBeDefined();
    });

    it("adds nothing to a plain terminal's menu", () => {
      act(() => publishRegisteredPluginActions([["acme.tail-logs", "Tail logs"]]));
      usePluginPanelMenuStore.setState({
        workerMenusByPanelId: { "panel-1": { acme: [{ actionId: "acme.tail-logs" }] } },
      });
      renderMenuFor({ id: "panel-1", title: "Shell", kind: "terminal", worktreeId: "wt-1" });
      expect(findRow("Tail logs")).toBeUndefined();
    });
  });
});
