// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, fireEvent } from "@testing-library/react";
import type { ReactNode } from "react";
import {
  getPanelKindIds,
  getPanelKindConfig,
  registerPanelKind,
  unregisterPanelKind,
  type PanelKindConfig,
} from "@shared/config/panelKindRegistry";

// #11593 split the `+` launcher onto its own palette renderer, leaving this
// component to the two right-click menus alone. These pin the contract those
// consumers depend on — the banded list, the recency shortcut, and activation
// through a caller-supplied menu primitive — so a later launcher-side change
// can't quietly take the context menus with it.

let mockRecipes: Array<{ id: string; name: string; worktreeId?: string }> = [];
let mockMruEntries: Array<{ id: string; score: number; lastAccessedAt: number }> = [];
const actionDispatchMock = vi.fn();
const recordActionMruMock = vi.fn();
const addPanelMock = vi.fn();

// See dockLaunchItems.test.ts — avoid the real registry's eager TerminalPane import.
vi.mock("@/registry", () => ({
  getSpawnablePanelKinds: (): PanelKindConfig[] =>
    getPanelKindIds()
      .filter((id) => id !== "agent")
      .map((id) => getPanelKindConfig(id))
      .filter((c): c is PanelKindConfig => c !== undefined && c.showInPalette !== false),
  subscribeToPanelKindDefinitions: () => () => {},
  getPanelKindDefinitionsSnapshot: () => 0,
}));

vi.mock("@/store/panelStore", () => ({
  usePanelStore: { getState: () => ({ addPanel: addPanelMock }) },
}));

vi.mock("@/store/recipeStore", () => ({
  useRecipeStore: Object.assign(
    (selector: (s: { recipes: typeof mockRecipes }) => unknown) =>
      selector({ recipes: mockRecipes }),
    { getState: () => ({ runRecipeWithResults: vi.fn() }) }
  ),
}));

const getSortedActionMruListMock = () => mockMruEntries;
vi.mock("@/store/actionMruStore", () => ({
  useActionMruStore: Object.assign(
    (
      selector: (s: {
        getSortedActionMruList: () => typeof mockMruEntries;
        actionUsageEntries: Map<string, unknown>;
      }) => unknown
    ) =>
      selector({
        getSortedActionMruList: getSortedActionMruListMock,
        // Subscribed by the model purely to invalidate the recency band, so it
        // must be non-empty or the getter is short-circuited away.
        actionUsageEntries: new Map([["seed", { uses: [1] }]]),
      }),
    { getState: () => ({ recordActionMru: recordActionMruMock }) }
  ),
}));

vi.mock("@/services/ActionService", () => ({
  actionService: { dispatch: (...args: unknown[]) => actionDispatchMock(...args) },
}));

vi.mock("@/utils/recipeNotify", () => ({ notifyRecipeSpawnFailures: vi.fn() }));

// The project's launcher arrangement (#13791), stock unless a test sets one.
let mockLauncherArrangement: LauncherArrangement = {
  projectId: null,
  demoted: { agents: false, panels: false },
  groupOrder: [],
  featuredEntry: null,
};
vi.mock("@/hooks/useResolvedPresentation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useResolvedPresentation")>()),
  useLauncherArrangement: () => mockLauncherArrangement,
}));

vi.mock("@/components/PanelPalette/PanelKindIcon", () => ({
  PanelKindIcon: ({ iconId }: { iconId: string }) => <span data-icon={iconId} />,
}));

const fileBrowserReason = vi.hoisted(() => ({ current: undefined as string | undefined }));
vi.mock("@/hooks/useFileBrowserTargetReason", () => ({
  useFileBrowserTargetReason: () => fileBrowserReason.current,
}));

import { DockLaunchMenuItems, type DockLaunchAgent } from "../DockLaunchMenuItems";
import type { LauncherArrangement } from "@shared/config/launcherArrangement";
import {
  resetPluginLaunchEntriesStoreForTests,
  usePluginLaunchEntriesStore,
} from "@/store/pluginLaunchEntriesStore";

// Stand-ins for the Radix ContextMenu primitives the real consumers pass. The
// point is that this component drives them through `onSelect`, not `onClick`.
const MENU_COMPONENTS = {
  Item: ({
    children,
    onSelect,
    title,
    className,
    disabled,
  }: {
    children: ReactNode;
    onSelect?: () => void;
    title?: string;
    className?: string;
    disabled?: boolean;
  }) => (
    <button
      type="button"
      onClick={() => onSelect?.()}
      title={title}
      className={className}
      disabled={disabled}
    >
      {children}
    </button>
  ),
  Label: ({ children }: { children: ReactNode }) => <div data-testid="label">{children}</div>,
  Meta: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  Separator: () => <hr data-testid="separator" />,
};

const AGENTS: DockLaunchAgent[] = [
  { id: "claude", name: "Claude", availability: "ready" },
  { id: "gemini", name: "Gemini", availability: "blocked" },
];

function renderItems(props: Partial<Parameters<typeof DockLaunchMenuItems>[0]> = {}) {
  return render(
    <DockLaunchMenuItems
      components={MENU_COMPONENTS}
      agents={AGENTS}
      activeWorktreeId={null}
      cwd="/tmp"
      onLaunchAgent={vi.fn()}
      surface="dock"
      {...props}
    />
  );
}

beforeEach(() => {
  fileBrowserReason.current = undefined;
  mockRecipes = [];
  mockMruEntries = [];
  actionDispatchMock.mockReset();
  recordActionMruMock.mockReset();
  addPanelMock.mockReset();
});

describe("DockLaunchMenuItems", () => {
  it("disables the file browser row with its reason on a deleted worktree (#18436)", () => {
    fileBrowserReason.current = "Worktree deleted";
    const { getAllByRole } = renderItems();
    const fileBrowserRows = getAllByRole("button").filter((el) =>
      el.querySelector('[data-icon="folder-tree"]')
    );
    expect(fileBrowserRows.length).toBeGreaterThan(0);
    for (const row of fileBrowserRows) {
      expect((row as HTMLButtonElement).disabled).toBe(true);
      expect(row.textContent).toContain("Worktree deleted");
    }
    const otherRows = getAllByRole("button").filter((el) => !fileBrowserRows.includes(el));
    expect(otherRows.some((row) => (row as HTMLButtonElement).disabled)).toBe(false);
  });

  it("renders the banded list for a dock surface", () => {
    mockRecipes = [{ id: "r-1", name: "My recipe" }];
    const { getAllByTestId } = renderItems();

    // The launcher's own headings, so the right-click menus and the `+`
    // palette describe one inventory the same way.
    expect(getAllByTestId("label").map((el) => el.textContent)).toEqual([
      "Agents",
      "Open in dock",
      "Open in grid",
      "Recipes",
    ]);
  });

  it("lists a plugin's entries under its name, ended by the item that hides the group (#13788)", () => {
    actionDispatchMock.mockResolvedValue({ ok: true, result: null });
    const setGroupHidden = vi.fn().mockResolvedValue(true);
    usePluginLaunchEntriesStore.setState({
      entries: [
        {
          id: "acme.records.publish",
          pluginId: "acme.records",
          pluginName: "Records",
          label: "Publish site",
          iconId: "upload",
          priority: 3,
          target: { type: "command", actionId: "acme.records.publish" },
        },
      ],
      setGroupHidden,
    });
    try {
      const { getAllByTestId, getByText } = renderItems({ source: "context-menu" });
      const labels = getAllByTestId("label").map((el) => el.textContent);
      expect(labels.indexOf("Records")).toBeGreaterThan(-1);
      expect(labels.indexOf("Records")).toBeLessThan(labels.indexOf("Recipes"));

      fireEvent.click(getByText("Publish site"));
      expect(actionDispatchMock).toHaveBeenCalledWith("acme.records.publish", undefined, {
        source: "context-menu",
      });

      fireEvent.click(getByText("Hide in this project"));
      expect(setGroupHidden).toHaveBeenCalledWith("acme.records", true);
    } finally {
      resetPluginLaunchEntriesStoreForTests();
    }
  });

  it("follows the project's arrangement, with demoted groups last and still listed (#13791)", () => {
    const NOTES = "project__proj-1__acme.notes";
    usePluginLaunchEntriesStore.setState({
      entries: [
        {
          id: `${NOTES}.board`,
          pluginId: NOTES,
          pluginName: "Notes",
          label: "Open board",
          iconId: "plus",
          priority: 3,
          target: { type: "command", actionId: `${NOTES}.board` },
        },
      ],
    });
    mockLauncherArrangement = {
      projectId: "proj-1",
      demoted: { agents: true, panels: false },
      groupOrder: [],
      featuredEntry: null,
    };
    try {
      const { getAllByTestId, getByText } = renderItems();
      expect(getAllByTestId("label").map((el) => el.textContent)).toEqual([
        "Notes",
        "Open in dock",
        "Open in grid",
        "Recipes",
        "Agents",
      ]);
      expect(getByText("Claude")).toBeTruthy();
    } finally {
      resetPluginLaunchEntriesStoreForTests();
      mockLauncherArrangement = {
        ...mockLauncherArrangement,
        projectId: null,
        demoted: { agents: false, panels: false },
      };
    }
  });

  it("names the one destination on the grid surface, where nothing docks", () => {
    const { getAllByTestId } = renderItems({ surface: "grid" });
    const labels = getAllByTestId("label").map((el) => el.textContent);
    expect(labels).toContain("Open in grid");
    expect(labels).not.toContain("Open in dock");
  });

  it("lists pinned and unpinned agents under one heading, in the host's order", () => {
    const { getAllByTestId, container } = renderItems({
      agents: [
        { id: "claude", name: "Claude", availability: "ready" },
        { id: "codex", name: "Codex", availability: "ready" },
      ],
      pinnedCount: 1,
    });

    const labels = getAllByTestId("label").map((el) => el.textContent);
    expect(labels.filter((label) => label === "Agents")).toHaveLength(1);
    expect(labels).not.toContain("Pinned");
    const text = container.textContent ?? "";
    expect(text.indexOf("Claude")).toBeLessThan(text.indexOf("Codex"));
  });

  it("lists a recently launched agent once, first, marked Recent", () => {
    mockMruEntries = [{ id: "agent.codex", score: 1, lastAccessedAt: 1000 }];
    const { getAllByText, container } = renderItems({
      agents: [
        { id: "claude", name: "Claude", availability: "ready" },
        { id: "codex", name: "Codex", availability: "ready" },
      ],
    });

    expect(getAllByText("Codex")).toHaveLength(1);
    expect(getAllByText("Recent")).toHaveLength(1);
    const text = container.textContent ?? "";
    expect(text.indexOf("Codex")).toBeLessThan(text.indexOf("Claude"));
  });

  it("launches an agent through onSelect and records MRU", () => {
    const onLaunchAgent = vi.fn();
    const { getByText } = renderItems({ onLaunchAgent });

    fireEvent.click(getByText("Claude"));
    expect(onLaunchAgent).toHaveBeenCalledWith("claude", undefined);
    expect(recordActionMruMock).toHaveBeenCalledWith("agent.claude");
  });

  it("opens a project-wide draft from the create-recipe cue when no worktree is active", () => {
    const { getByText } = renderItems();

    fireEvent.click(getByText("Create a recipe"));
    expect(actionDispatchMock.mock.calls).toEqual([["recipe.editor.open", {}, { source: "menu" }]]);
  });

  it("scopes the create-recipe cue to the active worktree when there is one", () => {
    const { getByText } = renderItems({ activeWorktreeId: "wt-1" });

    fireEvent.click(getByText("Create a recipe"));
    expect(actionDispatchMock).toHaveBeenCalledWith(
      "recipe.editor.open",
      { worktreeId: "wt-1" },
      { source: "menu" }
    );
  });

  it("creates a grid-only panel at the location its heading advertises", () => {
    const { getByText } = renderItems();

    fireEvent.click(getByText("Review"));
    expect(addPanelMock).toHaveBeenCalledWith(expect.objectContaining({ location: "grid" }));
  });
});

describe("DockLaunchMenuItems — panel origin", () => {
  const GLOBAL_KIND = "acme.dashboard.overview";
  const PROJECT_KIND = "project:proj-1/acme.notes/scratch";

  function registerKind(id: string, name: string, over: Partial<PanelKindConfig> = {}) {
    registerPanelKind({
      id,
      name,
      iconId: "package",
      color: "#fff",
      hasPty: false,
      canRestart: false,
      canConvert: false,
      dockable: false,
      extensionId: "acme.dashboard",
      ...over,
    });
  }

  afterEach(() => {
    unregisterPanelKind(GLOBAL_KIND);
    unregisterPanelKind(PROJECT_KIND);
  });

  /** The menu item carrying a name, by the text a reader gets from it. */
  function itemNamed(container: HTMLElement, name: string): HTMLElement {
    const node = Array.from(container.querySelectorAll<HTMLElement>("button")).find((el) =>
      Array.from(el.querySelectorAll("span")).some((s) => s.textContent === name)
    );
    if (!node) throw new Error(`no menu item named ${name}`);
    return node;
  }

  it("names both plugin tiers in the item's computed accessible name", () => {
    // The menu item has no label of its own — its name IS its content — so this
    // queries by role rather than reading textContent: an `aria-hidden` on the
    // marker would keep the text and lose the announcement.
    registerKind(GLOBAL_KIND, "Dashboard");
    registerKind(PROJECT_KIND, "Scratch", { projectId: "proj-1" });
    const { getByRole } = renderItems();

    // Whitespace-tolerant: adjacent spans concatenate without a separator, and
    // the assertion is about the marker reaching the name, not its spacing.
    expect(getByRole("button", { name: /^Dashboard\s*Plugin$/ })).toBeTruthy();
    expect(getByRole("button", { name: /^Scratch\s*Project plugin$/ })).toBeTruthy();
  });

  it("leaves a built-in item's name as just its name", () => {
    const { getByRole, container } = renderItems();

    expect(getByRole("button", { name: "Review" })).toBeTruthy();
    expect(itemNamed(container, "Review").textContent).toBe("Review");
  });

  it("still launches the kind the marked row names", () => {
    registerKind(PROJECT_KIND, "Scratch", { projectId: "proj-1" });
    const { container } = renderItems();

    fireEvent.click(itemNamed(container, "Scratch"));
    expect(addPanelMock).toHaveBeenCalledWith(
      expect.objectContaining({ kind: PROJECT_KIND, location: "grid" })
    );
  });
});
