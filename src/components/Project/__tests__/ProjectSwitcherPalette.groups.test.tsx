/**
 * @vitest-environment jsdom
 *
 * Project groups and archive in the switcher: group band headers, their menus,
 * the empty-group hint, the folded running rollup, and a row's filing actions.
 *
 * Uses the REAL dropdown and context-menu primitives, for the same reason the
 * Other band's sort-control suite does: a stub that rendered items as plain
 * buttons would pass even if a trigger were never wired to its menu.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";

const originalScrollIntoView = Element.prototype.scrollIntoView;
beforeAll(() => {
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    value: vi.fn(),
    configurable: true,
  });
});
afterAll(() => {
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    value: originalScrollIntoView,
    configurable: true,
  });
});

vi.mock("react-dom", async () => {
  const actual = await vi.importActual<typeof import("react-dom")>("react-dom");
  return { ...actual, createPortal: (children: React.ReactNode) => children };
});

vi.mock("@/lib/colorUtils", () => ({
  getProjectGradient: () => "linear-gradient(red, blue)",
}));

vi.mock("@/hooks/useKeybinding", () => ({
  useKeybindingDisplay: () => "⌘P",
  useEffectiveCombo: () => undefined,
}));

vi.mock("@/hooks", () => ({
  useOverlayState: () => {},
  useOverlayClaim: () => {},
}));
vi.mock("@/hooks/useOverlayState", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useOverlayState")>()),
  useOverlayState: () => {},
}));

vi.mock("@/store/paletteStore", () => ({
  usePaletteStore: { getState: () => ({ activePaletteId: null }) },
}));

vi.mock("@/store/uiStore", () => ({
  useUIStore: () => 0,
}));

vi.mock("@/components/ui/AppPaletteDialog", () => {
  const Header = ({ children }: { children: React.ReactNode }) => <div>{children}</div>;
  const Input = ({
    inputRef,
    ...props
  }: React.InputHTMLAttributes<HTMLInputElement> & {
    inputRef?: React.Ref<HTMLInputElement>;
  }) => <input ref={inputRef} data-testid="palette-input" {...props} />;
  const Body = ({ children }: { children: React.ReactNode }) => <div>{children}</div>;
  const Footer = ({ children }: { children: React.ReactNode }) => <div>{children}</div>;

  const Dialog = ({
    isOpen,
    children,
    ariaLabel,
  }: {
    isOpen: boolean;
    children: React.ReactNode;
    ariaLabel: string;
  }) =>
    isOpen ? (
      <div role="dialog" aria-modal="true" aria-label={ariaLabel}>
        {children}
      </div>
    ) : null;
  Dialog.Header = Header;
  Dialog.Input = Input;
  Dialog.Body = Body;
  Dialog.Footer = Footer;
  Dialog.Divider = (props: React.HTMLAttributes<HTMLDivElement>) => <div {...props} />;
  Dialog.Empty = ({
    query,
    emptyMessage,
    noMatchMessage,
    noMatchContent,
  }: {
    query: string;
    emptyMessage?: string;
    noMatchMessage?: string;
    noMatchContent?: React.ReactNode;
  }) =>
    query.trim() ? (
      <div>
        <p>{noMatchMessage}</p>
        {noMatchContent}
      </div>
    ) : (
      <p>{emptyMessage}</p>
    );

  return {
    AppPaletteDialog: Dialog,
    PaletteNoMatchHint: () => <p>Press Esc to clear the search</p>,
    KBD_CLASS: "kbd",
    PALETTE_SURFACE_WIDTHS: {
      // Sentinel values, not the production pixels: this mock only has to satisfy
      // the real AppPalettePopover's width lookup, and copying the shipped
      // classes here would couple every future resize to six mock factories.
      anchored: "mock-anchored-width",
      command: "mock-command-width",
    },
  };
});

vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipContent: () => null,
}));

vi.mock("@/components/ui/ConfirmDialog", () => ({
  ConfirmDialog: () => null,
}));

vi.mock("@/hooks/useModifierKeys", () => ({
  useModifierKeys: () => ({ meta: false, alt: false }),
}));

vi.mock("@/utils/timeAgo", () => ({
  formatTimeAgo: () => "1h ago",
}));

import type {
  ProjectSwitcherBrowseBand,
  ProjectSwitcherProjectRow,
  SearchableProject,
} from "@/hooks/useProjectSwitcherPalette";
import { usePreferencesStore } from "@/store/preferencesStore";
import { useProjectGroupsStore } from "@/store/projectGroupsStore";
import { useProjectStore } from "@/store/projectStore";
import type { Project } from "@shared/types";
import { DEFAULT_OTHER_PROJECTS_SORT_MODE } from "@/lib/projectSort";
import { primeRadix } from "@/components/ui/radix-loader";

const { ProjectSwitcherPalette } = await import("../ProjectSwitcherPalette");

beforeAll(async () => {
  // The menu primitives resolve through the lazy Radix loader; without priming
  // the trigger renders as an inert passthrough and never opens.
  await primeRadix();
});

beforeEach(() => {
  usePreferencesStore.getState().setProjectSwitcherOtherSortMode(DEFAULT_OTHER_PROJECTS_SORT_MODE);
  usePreferencesStore.setState({ projectSwitcherCollapsedBands: {} });
});

function makeProject(
  overrides: Partial<SearchableProject> & { id: string }
): ProjectSwitcherProjectRow {
  return {
    kind: "project",
    name: overrides.id,
    path: `/repo/${overrides.id}`,
    emoji: "🌲",
    lastOpened: 1_000,
    status: "closed",
    frecencyScore: 1,
    section: "other",
    isActive: false,
    isBackground: false,
    isMissing: false,
    isPinned: false,
    activeAgentCount: 0,
    waitingAgentCount: 0,
    blockedAgentCount: 0,
    completedAgentCount: 0,
    unacknowledgedCompletedAgentCount: 0,
    snoozedAgentCount: 0,
    processCount: 0,
    displayPath: `/repo/${overrides.id}`,
    ...overrides,
  };
}

const GROUP = {
  id: "crisp",
  name: "Crisp Vector",
  position: 0,
  sortMode: "alphabetical" as const,
  createdAt: 1,
};

function renderGroups({
  groupRows,
  groupCollapsed = false,
  activeAgentCount = 0,
  liftedCount = 0,
}: {
  groupRows: ProjectSwitcherProjectRow[];
  groupCollapsed?: boolean;
  activeAgentCount?: number;
  liftedCount?: number;
}) {
  const other = [makeProject({ id: "loose" })];
  return render(
    <ProjectSwitcherPalette
      isOpen
      mode="modal"
      query=""
      results={[...(groupCollapsed ? [] : groupRows), ...other]}
      browseBands={[
        {
          key: "group:crisp",
          label: GROUP.name,
          itemCount: groupRows.length,
          collapsed: groupCollapsed,
          group: GROUP,
          activeAgentCount,
          liftedCount,
        },
        { key: "other", label: "Other projects", itemCount: 1, collapsed: false },
      ]}
      selectedIndex={0}
      onQueryChange={vi.fn()}
      onSelectPrevious={vi.fn()}
      onSelectNext={vi.fn()}
      onSelect={vi.fn()}
      onClose={vi.fn()}
      onTogglePinProject={vi.fn()}
    />
  );
}

/** A registered project filed under Crisp Vector, so the group is not empty. */
function fileMember(overrides: Partial<Project> = {}) {
  useProjectStore.setState({
    projects: [
      {
        id: "web",
        name: "web",
        path: "/repo/web",
        emoji: "🌲",
        lastOpened: 0,
        groupId: GROUP.id,
        ...overrides,
      },
    ],
  });
}

describe("project group bands", () => {
  beforeEach(() => {
    useProjectGroupsStore.setState({ groups: [GROUP], dialog: null });
    fileMember();
  });

  it("names a group's band with the group and draws Other projects after it", () => {
    renderGroups({ groupRows: [makeProject({ id: "web", section: "group:crisp" })] });
    const group = document.getElementById("project-section-group-crisp")!;
    const other = document.getElementById("project-section-other")!;
    expect(group.textContent).toBe("Crisp Vector");
    expect(other.textContent).toBe("Other projects");
    // Document order, not just presence: Other projects is the residual band
    // and always renders after every group.
    expect(group.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("says why an open group is empty instead of drawing nothing", () => {
    renderGroups({ groupRows: [] });
    expect(screen.getByTestId("empty-group-hint").textContent).toBe(
      "Right-click a project and choose Move to group"
    );
  });

  it("says how many of an empty group's projects are shown above", () => {
    renderGroups({ groupRows: [], liftedCount: 2 });
    expect(screen.getByTestId("empty-group-hint").textContent).toBe("2 projects shown above");
  });

  it("reports running agents on a folded group's header, and only while folded", () => {
    const { unmount } = renderGroups({
      groupRows: [makeProject({ id: "web", section: "group:crisp", activeAgentCount: 1 })],
      groupCollapsed: true,
      activeAgentCount: 1,
    });
    expect(screen.getByTestId("band-running-rollup-group-crisp").textContent).toContain(
      "1 agent running"
    );
    unmount();
    renderGroups({
      groupRows: [makeProject({ id: "web", section: "group:crisp", activeAgentCount: 1 })],
      activeAgentCount: 1,
    });
    expect(screen.queryByTestId("band-running-rollup-group-crisp")).toBeNull();
  });

  it("offers the group's actions from its header menu", async () => {
    renderGroups({ groupRows: [makeProject({ id: "web", section: "group:crisp" })] });
    fireEvent.pointerDown(screen.getByTestId("band-group-menu-group-crisp"), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    await waitFor(() => {
      expect(screen.getAllByRole("menuitem").map((el) => el.textContent?.trim())).toEqual([
        "Rename group…",
        "Move up",
        "Move down",
        "Manage groups…",
        "Delete group…",
      ]);
    });
    // A lone group can't move either way.
    const items = screen.getAllByRole("menuitem");
    expect(items[1]!.getAttribute("aria-disabled")).toBe("true");
    expect(items[2]!.getAttribute("aria-disabled")).toBe("true");
  });

  it("opens the rename dialog from the header menu", async () => {
    renderGroups({ groupRows: [makeProject({ id: "web", section: "group:crisp" })] });
    fireEvent.pointerDown(screen.getByTestId("band-group-menu-group-crisp"), {
      button: 0,
      ctrlKey: false,
      pointerType: "mouse",
    });
    const rename = await screen.findByText("Rename group…");
    fireEvent.click(rename);
    expect(useProjectGroupsStore.getState().dialog).toEqual({ kind: "rename", groupId: "crisp" });
  });

  it("offers to hide a group with no projects at all, right on its empty band", () => {
    const setGroupHidden = vi.fn(() => Promise.resolve());
    useProjectGroupsStore.setState({ setGroupHidden });
    useProjectStore.setState({ projects: [] });
    renderGroups({ groupRows: [] });
    fireEvent.click(screen.getByTestId("empty-group-hide-crisp"));
    expect(setGroupHidden).toHaveBeenCalledWith("crisp", true);
  });

  it("doesn't offer to hide a group whose only project is archived", () => {
    fileMember({ archivedAt: 1 });
    renderGroups({ groupRows: [] });
    expect(screen.queryByTestId("empty-group-hide-crisp")).toBeNull();
  });

  it("puts Hide group first in an empty group's header menu, and only there", async () => {
    useProjectStore.setState({ projects: [] });
    const { unmount } = renderGroups({ groupRows: [] });
    fireEvent.contextMenu(document.getElementById("band-option-group-crisp")!);
    await waitFor(() =>
      expect(screen.getAllByRole("menuitem")[0]!.textContent?.trim()).toBe("Hide group")
    );
    unmount();

    fileMember();
    renderGroups({ groupRows: [] });
    fireEvent.contextMenu(document.getElementById("band-option-group-crisp")!);
    await screen.findByText("Rename group…");
    expect(screen.queryByText("Hide group")).toBeNull();
  });
});

describe("hidden groups", () => {
  const HIDDEN = {
    id: "old",
    name: "Old Client",
    position: 1,
    sortMode: "mostUsed" as const,
    createdAt: 2,
    hidden: true,
  };

  beforeEach(() => {
    useProjectGroupsStore.setState({ groups: [GROUP, HIDDEN], dialog: null });
    fileMember();
  });

  it("lists hidden groups last, folded, and shows one again from the keyboard", () => {
    const setGroupHidden = vi.fn(() => Promise.resolve());
    useProjectGroupsStore.setState({ setGroupHidden });
    renderGroups({
      groupRows: [makeProject({ id: "web", section: "group:crisp", groupId: "crisp" })],
    });

    const section = screen.getByTestId("project-switcher-hidden-groups");
    const other = document.getElementById("project-section-other")!;
    expect(other.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const header = document.getElementById("band-option-hidden-groups")!;
    expect(header.textContent).toContain("Hidden groups");
    expect(document.getElementById("hidden-group-option-old")).toBeNull();
    expect(document.getElementById("project-section-group-old")).toBeNull();

    const input = screen.getByTestId("palette-input");
    fireEvent.keyDown(input, { key: "End" });
    expect(input.getAttribute("aria-activedescendant")).toBe("band-option-hidden-groups");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.getAttribute("aria-activedescendant")).toBe("hidden-group-option-old");
    expect(document.getElementById("hidden-group-option-old")!.textContent).toContain("Old Client");
    expect(input.getAttribute("aria-controls")).toContain("project-switcher-hidden-groups-list");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(setGroupHidden).toHaveBeenCalledWith("old", false);
    // The band hasn't arrived (the mock never shows it): the cursor waits on the
    // group's own row, so a second Enter can't open whatever workspace is selected.
    expect(input.getAttribute("aria-activedescendant")).toBe("hidden-group-option-old");
  });

  it("stops holding the cursor on a shown group's row once the Show has settled", async () => {
    usePreferencesStore.setState({ projectSwitcherCollapsedBands: { "hidden-groups": false } });
    let settle!: () => void;
    useProjectGroupsStore.setState({
      setGroupHidden: vi.fn(() => new Promise<void>((resolve) => (settle = resolve))),
    });
    renderGroups({
      groupRows: [makeProject({ id: "web", section: "group:crisp", groupId: "crisp" })],
    });
    const input = screen.getByTestId("palette-input");
    fireEvent.keyDown(input, { key: "End" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.getAttribute("aria-activedescendant")).toBe("hidden-group-option-old");
    // Settled while the group is still listed here (as if hidden again from
    // another window): the row no longer holds the cursor.
    await act(async () => settle());
    expect(input.getAttribute("aria-activedescendant")).not.toBe("hidden-group-option-old");
  });

  it("shows a hidden group again from a click on its row", () => {
    const setGroupHidden = vi.fn(() => Promise.resolve());
    useProjectGroupsStore.setState({ setGroupHidden });
    usePreferencesStore.setState({ projectSwitcherCollapsedBands: { "hidden-groups": false } });
    renderGroups({ groupRows: [] });
    fireEvent.click(document.getElementById("hidden-group-option-old")!);
    expect(setGroupHidden).toHaveBeenCalledWith("old", false);
  });

  it("leaves out a hidden group that holds a project, even an archived one", () => {
    useProjectStore.setState({
      projects: [
        { id: "web", name: "web", path: "/repo/web", emoji: "🌲", lastOpened: 0, groupId: "crisp" },
        {
          id: "gone",
          name: "gone",
          path: "/repo/gone",
          emoji: "🌲",
          lastOpened: 0,
          groupId: "old",
          archivedAt: 1,
        },
      ],
    });
    useProjectGroupsStore.setState({
      groups: [GROUP, HIDDEN, { ...HIDDEN, id: "spare", name: "Spare", position: 2 }],
    });
    usePreferencesStore.setState({ projectSwitcherCollapsedBands: { "hidden-groups": false } });
    renderGroups({ groupRows: [] });
    expect(document.getElementById("hidden-group-option-old")).toBeNull();
    expect(document.getElementById("hidden-group-option-spare")).not.toBeNull();
  });

  it("leaves a hidden group out of the list once it draws a band of its own", () => {
    render(
      <ProjectSwitcherPalette
        isOpen
        mode="modal"
        query=""
        results={[makeProject({ id: "new", section: "group:old", groupId: "old" })]}
        browseBands={[
          { key: "group:old", label: HIDDEN.name, itemCount: 1, collapsed: false, group: HIDDEN },
        ]}
        selectedIndex={0}
        onQueryChange={vi.fn()}
        onSelectPrevious={vi.fn()}
        onSelectNext={vi.fn()}
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />
    );
    expect(screen.queryByTestId("project-switcher-hidden-groups")).toBeNull();
  });

  it("stays out of a search", () => {
    render(
      <ProjectSwitcherPalette
        isOpen
        mode="modal"
        query="web"
        results={[makeProject({ id: "web" })]}
        rankedSearch
        selectedIndex={0}
        onQueryChange={vi.fn()}
        onSelectPrevious={vi.fn()}
        onSelectNext={vi.fn()}
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />
    );
    expect(screen.queryByTestId("project-switcher-hidden-groups")).toBeNull();
  });
});

describe("project row filing menu", () => {
  beforeEach(() => {
    useProjectGroupsStore.setState({ groups: [GROUP], dialog: null });
  });

  it("offers Move to group and Archive project on a project's context menu", async () => {
    renderGroups({
      groupRows: [makeProject({ id: "web", section: "group:crisp", groupId: "crisp" })],
    });
    const row = document.getElementById("project-option-web")!;
    fireEvent.contextMenu(row);
    await screen.findByText("Move to group");
    expect(screen.getByText("Archive project")).toBeTruthy();
  });

  it("offers Unarchive project for an archived row", async () => {
    renderGroups({
      groupRows: [makeProject({ id: "web", section: "group:crisp", isArchived: true })],
    });
    fireEvent.contextMenu(document.getElementById("project-option-web")!);
    await screen.findByText("Unarchive project");
    expect(screen.queryByText("Archive project")).toBeNull();
  });
});

describe("search result filing labels", () => {
  it("names the group and says Archived on a ranked result", () => {
    render(
      <ProjectSwitcherPalette
        isOpen
        mode="modal"
        query="crisp"
        results={[
          makeProject({
            id: "api",
            name: "crisp-vector-backend",
            section: "archived",
            groupId: "crisp",
            groupName: "Crisp Vector",
            isArchived: true,
          }),
        ]}
        rankedSearch
        selectedIndex={0}
        onQueryChange={vi.fn()}
        onSelectPrevious={vi.fn()}
        onSelectNext={vi.fn()}
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />
    );
    const row = document.getElementById("project-option-api")!;
    expect(row.textContent).toContain("· Crisp Vector · Archived");
  });
});

describe("browse filing labels", () => {
  beforeEach(() => {
    useProjectGroupsStore.setState({ groups: [GROUP], dialog: null });
  });

  function renderBands(rows: ProjectSwitcherProjectRow[], bands: ProjectSwitcherBrowseBand[]) {
    return render(
      <ProjectSwitcherPalette
        isOpen
        mode="modal"
        query=""
        results={rows}
        browseBands={bands}
        selectedIndex={0}
        onQueryChange={vi.fn()}
        onSelectPrevious={vi.fn()}
        onSelectNext={vi.fn()}
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />
    );
  }

  it("names the group on a member drawn outside its own group's band", () => {
    renderBands(
      [
        makeProject({ id: "web", section: "running", groupId: "crisp", groupName: "Crisp Vector" }),
        makeProject({
          id: "api",
          section: "group:crisp",
          groupId: "crisp",
          groupName: "Crisp Vector",
        }),
      ],
      [
        { key: "running", label: "Running", itemCount: 1, collapsed: false },
        { key: "group:crisp", label: "Crisp Vector", itemCount: 1, collapsed: false, group: GROUP },
      ]
    );
    expect(document.getElementById("project-option-web")!.textContent).toContain("· Crisp Vector");
    // Under its own group's header, the header already says it.
    expect(document.getElementById("project-option-api")!.textContent).not.toContain(
      "Crisp Vector"
    );
  });

  it("doesn't repeat a group named like the project itself", () => {
    renderBands(
      [
        makeProject({
          id: "app",
          name: "Crisp Vector",
          section: "current",
          isActive: true,
          groupId: "crisp",
          groupName: "Crisp Vector",
        }),
      ],
      [{ key: "current", label: "Current project", itemCount: 1, collapsed: false }]
    );
    expect(document.getElementById("project-option-app")!.textContent).not.toContain("·");
  });

  it("names the group but not Archived again under the Archived header", () => {
    renderBands(
      [
        makeProject({
          id: "old",
          section: "archived",
          isArchived: true,
          groupId: "crisp",
          groupName: "Crisp Vector",
        }),
      ],
      [{ key: "archived", label: "Archived", itemCount: 1, collapsed: false }]
    );
    const text = document.getElementById("project-option-old")!.textContent ?? "";
    expect(text).toContain("· Crisp Vector");
    expect(text).not.toContain("Archived");
  });

  it("reports a working assistant on a folded group, alone and beside agents", () => {
    const folded = (activeAgentCount: number, workingAssistantCount: number) =>
      renderBands(
        [makeProject({ id: "loose" })],
        [
          {
            key: "group:crisp",
            label: "Crisp Vector",
            itemCount: 2,
            collapsed: true,
            group: GROUP,
            activeAgentCount,
            workingAssistantCount,
          },
          { key: "other", label: "Other projects", itemCount: 1, collapsed: false },
        ]
      );
    const rollup = () => screen.getByTestId("band-running-rollup-group-crisp").textContent;

    const alone = folded(0, 1);
    expect(rollup()).toBe("Assistant working");
    alone.unmount();

    const both = folded(2, 1);
    expect(rollup()).toBe("2 agents running · assistant working");
    both.unmount();

    folded(0, 3);
    expect(rollup()).toBe("3 assistants working");
  });
});
