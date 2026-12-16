// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, fireEvent, cleanup } from "@testing-library/react";
import { TOOLBAR_CUSTOMIZE_LABEL } from "../toolbarMenuStrings";

const dispatchMock = vi.fn();
const toggleButtonVisibilityMock = vi.fn();

vi.mock("@/services/ActionService", () => ({
  actionService: {
    dispatch: (...args: unknown[]) => {
      dispatchMock(...args);
      return Promise.resolve({ ok: true });
    },
  },
}));

vi.mock("@/store/toolbarPreferencesStore", () => ({
  useToolbarPreferencesStore: (
    selector: (s: { toggleButtonVisibility: typeof toggleButtonVisibilityMock }) => unknown
  ) => selector({ toggleButtonVisibility: toggleButtonVisibilityMock }),
}));

vi.mock("@/components/ui/context-menu", () => ({
  ContextMenuActionItem: ({
    actionId,
    args,
    children,
    onSelect,
  }: {
    actionId: string;
    args?: unknown;
    children: React.ReactNode;
    onSelect?: (e: { defaultPrevented: boolean; preventDefault: () => void }) => void;
  }) => (
    <button
      data-testid="context-menu-action-item"
      data-action-id={actionId}
      data-args={JSON.stringify(args)}
      onClick={() => {
        const fakeEvent = {
          defaultPrevented: false,
          preventDefault: () => {
            (fakeEvent as { defaultPrevented: boolean }).defaultPrevented = true;
          },
        };
        onSelect?.(fakeEvent);
        if (!fakeEvent.defaultPrevented) {
          void dispatchMock(actionId, args, { source: "user" });
        }
      }}
    >
      {children}
    </button>
  ),
  ContextMenuItem: ({
    children,
    onSelect,
  }: {
    children: React.ReactNode;
    onSelect?: (e: Event) => void;
  }) => (
    <button data-testid="context-menu-item" onClick={(e) => onSelect?.(e as unknown as Event)}>
      {children}
    </button>
  ),
  ContextMenuSeparator: () => <hr data-testid="context-menu-separator" />,
}));

vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenuActionItem: ({
    actionId,
    args,
    children,
    onSelect,
  }: {
    actionId: string;
    args?: unknown;
    children: React.ReactNode;
    onSelect?: (e: { defaultPrevented: boolean; preventDefault: () => void }) => void;
  }) => (
    <button
      data-testid="dropdown-menu-action-item"
      data-action-id={actionId}
      data-args={JSON.stringify(args)}
      onClick={() => {
        const fakeEvent = {
          defaultPrevented: false,
          preventDefault: () => {
            (fakeEvent as { defaultPrevented: boolean }).defaultPrevented = true;
          },
        };
        onSelect?.(fakeEvent);
        if (!fakeEvent.defaultPrevented) {
          void dispatchMock(actionId, args, { source: "user" });
        }
      }}
    >
      {children}
    </button>
  ),
  DropdownMenuItem: ({
    children,
    onSelect,
  }: {
    children: React.ReactNode;
    onSelect?: (e: Event) => void;
  }) => (
    <button data-testid="dropdown-menu-item" onClick={(e) => onSelect?.(e as unknown as Event)}>
      {children}
    </button>
  ),
  DropdownMenuSeparator: () => <hr data-testid="dropdown-menu-separator" />,
}));

import { ToolbarContextMenuItems } from "../ToolbarContextMenuItems";
import { TOOLBAR_HIDE_IN_PROJECT_LABEL } from "../toolbarMenuStrings";
import { useProjectStore } from "@/store/projectStore";
import {
  _resetProjectPresentationStoreForTest,
  useProjectPresentationStore,
} from "@/store/projectPresentationStore";
import type { Project } from "@shared/types/project";

beforeEach(() => {
  dispatchMock.mockClear();
  toggleButtonVisibilityMock.mockClear();
});

describe("ToolbarContextMenuItems", () => {
  it("uses the U+2026 ellipsis on Customize (not ASCII '...') — issue #9825", () => {
    // Drift guard: the ellipsis on Customize matches the confirm-tier
    // pattern in `src/components/ActionPalette/ActionPaletteItem.tsx:126`
    // and signals "opens a dialog" — the only allowed ellipsis use per
    // CLAUDE.md microcopy rules. A future rename to ASCII '...' would
    // silently break the affordance.
    expect(TOOLBAR_CUSTOMIZE_LABEL).toBe("Customize toolbar…");
    expect(TOOLBAR_CUSTOMIZE_LABEL).not.toContain("...");
  });

  it("uses ContextMenu primitives for the default variant", () => {
    const { queryAllByTestId, queryByTestId } = render(
      <ToolbarContextMenuItems buttonId="terminal" side="left" />
    );
    expect(queryAllByTestId("context-menu-action-item").length).toBe(1);
    expect(queryAllByTestId("context-menu-item").length).toBe(1);
    expect(queryByTestId("dropdown-menu-action-item")).toBeNull();
    expect(queryByTestId("dropdown-menu-item")).toBeNull();
  });

  it("uses DropdownMenu primitives for the dropdown variant", () => {
    const { queryAllByTestId, queryByTestId } = render(
      <ToolbarContextMenuItems buttonId="launcher" side="left" variant="dropdown" />
    );
    expect(queryAllByTestId("dropdown-menu-action-item").length).toBe(1);
    expect(queryAllByTestId("dropdown-menu-item").length).toBe(1);
    expect(queryByTestId("context-menu-action-item")).toBeNull();
    expect(queryByTestId("context-menu-item")).toBeNull();
  });

  it("dispatches app.settings.openTab with the toolbar tab when the customize entry is clicked (context variant)", () => {
    const { getByTestId } = render(<ToolbarContextMenuItems buttonId="dev-server" side="left" />);
    const customize = getByTestId("context-menu-action-item");
    fireEvent.click(customize);
    // The ContextMenuActionItem wrapper passes the dispatchOptions to
    // `actionService.dispatch`; in the test mock the source is the default
    // "user" because there's no wrapping Radix context. We only assert the
    // action id and args here — source assertion is exercised in
    // DockLaunchButton.test.tsx.
    expect(dispatchMock).toHaveBeenCalledWith(
      "app.settings.openTab",
      { tab: "toolbar" },
      expect.objectContaining({})
    );
  });

  it("calls toggleButtonVisibility(buttonId, side) when the unpin entry is clicked (context variant)", () => {
    const { getByTestId } = render(
      <ToolbarContextMenuItems buttonId="resume-sessions" side="right" />
    );
    const unpin = getByTestId("context-menu-item");
    fireEvent.click(unpin);
    expect(toggleButtonVisibilityMock).toHaveBeenCalledWith("resume-sessions", "right");
  });

  it("propagates buttonId and side to the dropdown variant's unpin handler", () => {
    const { getByTestId } = render(
      <ToolbarContextMenuItems buttonId="launcher" side="left" variant="dropdown" />
    );
    const unpin = getByTestId("dropdown-menu-item");
    fireEvent.click(unpin);
    expect(toggleButtonVisibilityMock).toHaveBeenCalledWith("launcher", "left");
  });

  it("uses the onUnpin override when provided (agent IDs route to setAgentPinned)", () => {
    // Regression guard for issue #9825 Critical 1: per-agent toolbar
    // buttons read pin state from agentSettingsStore (tri-state — see
    // isAgentToolbarVisible / #7673), so the wrapper's default
    // toggleButtonVisibility writes to the wrong store. AgentButton
    // passes `onUnpin` to redirect to setAgentPinned.
    const onUnpinMock = vi.fn();
    const { getByTestId } = render(
      <ToolbarContextMenuItems buttonId="claude" side="left" onUnpin={onUnpinMock} />
    );
    const unpin = getByTestId("context-menu-item");
    fireEvent.click(unpin);
    expect(onUnpinMock).toHaveBeenCalledTimes(1);
    expect(toggleButtonVisibilityMock).not.toHaveBeenCalled();
  });
});

describe("ToolbarContextMenuItems — the dev preview (#14069)", () => {
  const PROJECT = "a".repeat(64);
  const setLevelMock = vi.fn(() => Promise.resolve(true));
  const initialSetLevel = useProjectPresentationStore.getState().setLevel;

  function profileLoaded(levels = {}) {
    const project: Project = {
      id: PROJECT,
      name: "Repo",
      path: "/repo",
      emoji: "",
      lastOpened: 0,
      gitBacked: true,
    };
    useProjectStore.setState({ currentProject: project, projects: [project] });
    useProjectPresentationStore.setState({
      loaded: true,
      projectId: PROJECT,
      levels,
      setLevel: setLevelMock,
    });
  }

  function itemLabelled(label: string, testId = "context-menu-item") {
    return Array.from(document.querySelectorAll(`[data-testid="${testId}"]`)).find(
      (el) => (el.textContent ?? "").trim() === label
    );
  }

  beforeEach(() => {
    _resetProjectPresentationStoreForTest();
    setLevelMock.mockClear();
  });

  afterEach(() => {
    cleanup();
    useProjectPresentationStore.setState({ setLevel: initialSetLevel });
    _resetProjectPresentationStoreForTest();
    useProjectStore.setState({ currentProject: null, projects: [] });
  });

  it("hides it in this project alone", () => {
    profileLoaded();
    render(<ToolbarContextMenuItems buttonId="dev-server" side="left" />);
    const hide = itemLabelled(TOOLBAR_HIDE_IN_PROJECT_LABEL);
    expect(hide).toBeDefined();
    fireEvent.click(hide!);
    expect(setLevelMock).toHaveBeenCalledWith("devServer", "hidden");
    expect(toggleButtonVisibilityMock).not.toHaveBeenCalled();
  });

  it("offers it in the dropdown variant too", () => {
    profileLoaded();
    render(<ToolbarContextMenuItems buttonId="dev-server" side="left" variant="dropdown" />);
    expect(itemLabelled(TOOLBAR_HIDE_IN_PROJECT_LABEL, "dropdown-menu-item")).toBeDefined();
  });

  it("isn't offered before main has answered for the project, or on another button", () => {
    render(<ToolbarContextMenuItems buttonId="dev-server" side="left" />);
    expect(itemLabelled(TOOLBAR_HIDE_IN_PROJECT_LABEL)).toBeUndefined();
    cleanup();
    profileLoaded();
    render(<ToolbarContextMenuItems buttonId="browser" side="left" />);
    expect(itemLabelled(TOOLBAR_HIDE_IN_PROJECT_LABEL)).toBeUndefined();
  });

  it("unpins a button this project placed itself from this project only", () => {
    profileLoaded({ devServer: "shown" });
    render(<ToolbarContextMenuItems buttonId="dev-server" side="left" />);
    fireEvent.click(itemLabelled("Unpin from toolbar")!);
    expect(setLevelMock).toHaveBeenCalledWith("devServer", "demoted");
    expect(toggleButtonVisibilityMock).not.toHaveBeenCalled();
  });

  it("still unpins app-wide where the project set nothing", () => {
    profileLoaded();
    render(<ToolbarContextMenuItems buttonId="dev-server" side="left" />);
    fireEvent.click(itemLabelled("Unpin from toolbar")!);
    expect(toggleButtonVisibilityMock).toHaveBeenCalledWith("dev-server", "left");
    expect(setLevelMock).not.toHaveBeenCalled();
  });
});
