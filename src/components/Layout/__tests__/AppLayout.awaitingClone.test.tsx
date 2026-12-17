// @vitest-environment jsdom
/**
 * A project whose clone hasn't produced a checkout shows no sidebar, and nothing
 * the user presses meanwhile changes what the sidebar does once it lands
 * (#18532). Mounts the real AppLayout over the real stores, with its children
 * stubbed.
 */
import type { ReactNode } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import type { Project } from "@shared/types";

const { setFocusMode, toolbarProps, empty } = vi.hoisted(() => ({
  toolbarProps: vi.fn((_props: Record<string, unknown>) => {}),
  setFocusMode: vi.fn((_workspaceId: string, _focusMode: boolean) => Promise.resolve()),
  empty: () => null,
}));

vi.mock("@/clients", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/clients")>()),
  appClient: {
    getState: () => Promise.resolve({}),
    setState: () => Promise.resolve(),
  },
}));
vi.mock("@/store/persistence/hostOwnedWrites", () => ({
  sendHostOwnedWrite: (_key: string, send: () => Promise<unknown>) => send(),
}));
vi.mock("../Toolbar", () => ({
  Toolbar: (props: Record<string, unknown>) => {
    toolbarProps(props);
    return null;
  },
}));
vi.mock("../Sidebar", () => ({
  Sidebar: ({ children }: { children?: ReactNode }) => <aside>{children}</aside>,
}));
vi.mock("../TerminalDockRegion", () => ({ TerminalDockRegion: empty }));
vi.mock("../ChordIndicator", () => ({ ChordIndicator: empty }));
vi.mock("../ProjectDialogHost", () => ({ ProjectDialogHost: empty }));
vi.mock("../../AllClearOverlay", () => ({ AllClearOverlay: empty }));
vi.mock("../../HelpPanel", () => ({ HelpPanel: empty }));
vi.mock("../../Recovery/GlobalBannerCoordinator", () => ({
  GlobalBannerCoordinator: empty,
}));
vi.mock("@/components/Terminal/HybridInputBar", () => ({
  HybridInputBar: empty,
}));
vi.mock("@/components/Fleet/FleetArmingRibbonGate", () => ({
  FleetArmingRibbonGate: empty,
}));
vi.mock("@/components/Terminal/TerminalDestructiveActionConfirmDialog", () => ({
  TerminalDestructiveActionConfirmDialog: empty,
}));
vi.mock("@/components/Plugin/PluginPanelReloadConfirmDialog", () => ({
  PluginPanelReloadConfirmDialog: empty,
}));
vi.mock("@/components/Plugin/PluginPanelCloseGuardHost", () => ({
  PluginPanelCloseGuardHost: empty,
}));
vi.mock("@/panels/file/FileDocumentCloseGuardHost", () => ({
  FileDocumentCloseGuardHost: empty,
}));
vi.mock("@/components/Config/ImportConfigDialogGate", () => ({
  ImportConfigDialogGate: empty,
}));
vi.mock("@/components/WakeContinue/WakeContinueDialog", () => ({
  WakeContinueDialog: empty,
}));
vi.mock("@/components/Decisions/DecisionQuestionHost", () => ({
  DecisionQuestionHost: empty,
}));
vi.mock("@/components/Decisions/DecisionsAttentionHost", () => ({
  DecisionsAttentionHost: empty,
}));
vi.mock("@/components/Decisions/DecisionsInboxHost", () => ({
  DecisionsInboxHost: empty,
}));
vi.mock("@/components/Project/ProcessesDialogHost", () => ({
  ProcessesDialogHost: empty,
}));
vi.mock("@/hooks/useCcrPresetsSubscription", () => ({
  useCcrPresetsSubscription: () => {},
}));
vi.mock("@/hooks/useProjectPresetsSubscription", () => ({
  useProjectPresetsSubscription: () => {},
}));
vi.mock("@/hooks/useKeptConversationForgottenSync", () => ({
  useKeptConversationForgottenSync: () => {},
}));

import { useFocusStore, useHelpPanelStore } from "@/store";
import { useProjectStore } from "@/store/projectStore";
import { useMacroFocusStore } from "@/store/macroFocusStore";
import type { UseProjectSwitcherPaletteReturn } from "@/hooks";
import { AppLayout } from "../AppLayout";

const READY: Project = {
  id: "proj-18532",
  path: "/repos/big",
  name: "Big",
  emoji: "🌳",
  lastOpened: 0,
};

function showProject(project: Project): void {
  act(() => {
    useProjectStore.setState({ projects: [project], currentProject: project });
  });
}

async function mountLayout(): Promise<void> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only the stubbed Toolbar reads it
  const palette = {} as UseProjectSwitcherPaletteReturn;
  await act(async () => {
    render(<AppLayout sidebarContent={<p>Worktrees</p>} projectSwitcherPalette={palette} />);
  });
}

function press(event: "daintree:toggle-sidebar" | "daintree:toggle-focus-mode"): void {
  act(() => {
    window.dispatchEvent(new CustomEvent(event));
  });
}

/** Past the debounce the sidebar preference is saved behind. */
const SAVE_SETTLE_MS = 150;

async function settleSaves(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, SAVE_SETTLE_MS));
  });
}

const sidebar = () => screen.queryByText("Worktrees");
const savedHidden = () => setFocusMode.mock.calls.map(([, hidden]) => hidden);

// Restored by hand: `vi.unstubAllGlobals` would also drop the setup file's stubs.
const originalMatchMedia = window.matchMedia;
let originalBridge: PropertyDescriptor | undefined;

beforeEach(() => {
  originalBridge = Object.getOwnPropertyDescriptor(window, "electron");
  Object.defineProperty(window, "electron", {
    configurable: true,
    value: { project: { setFocusMode } },
  });
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  setFocusMode.mockClear();
  useFocusStore.getState().reset();
  useHelpPanelStore.setState({ isOpen: false });
});

afterEach(() => {
  cleanup();
  window.matchMedia = originalMatchMedia;
  useFocusStore.getState().reset();
  useHelpPanelStore.setState({ isOpen: false });
  useProjectStore.setState({ projects: [], currentProject: null });
  if (originalBridge) Object.defineProperty(window, "electron", originalBridge);
  else Reflect.deleteProperty(window, "electron");
});

describe("AppLayout for a project awaiting its clone (#18532)", () => {
  it.each(["cloning", "failed", "cancelled"] as const)(
    "shows no sidebar while the clone is %s, and shows it once the checkout lands",
    async (cloneState) => {
      showProject({ ...READY, cloneState });
      await mountLayout();

      expect(sidebar()).toBeNull();
      expect(useMacroFocusStore.getState().visibility.sidebar).toBe(false);

      showProject(READY);
      expect(sidebar()).not.toBeNull();
      expect(useMacroFocusStore.getState().visibility.sidebar).toBe(true);
    }
  );

  it.each([false, true])(
    "leaves the saved preference (hidden: %s) alone when the sidebar is toggled",
    async (hidden) => {
      useFocusStore.getState().setFocusMode(hidden);
      showProject({ ...READY, cloneState: "cloning" });
      await mountLayout();

      press("daintree:toggle-sidebar");
      await settleSaves();

      expect(useFocusStore.getState().gestureSidebarHidden).toBe(hidden);
      expect(savedHidden()).not.toContain(!hidden);
    }
  );

  it("still toggles the sidebar of a ready project", async () => {
    showProject(READY);
    await mountLayout();

    press("daintree:toggle-sidebar");
    await settleSaves();

    expect(useFocusStore.getState().gestureSidebarHidden).toBe(true);
    expect(savedHidden()).toContain(true);
  });

  it("keeps the toolbar's other controls on the workspace, not the sidebar", async () => {
    showProject({ ...READY, cloneState: "cloning" });
    await mountLayout();

    expect(toolbarProps.mock.lastCall?.[0]).toMatchObject({
      hasWorkspace: true,
      hasSidebar: false,
    });
  });

  describe("focus mode", () => {
    /** What the gesture itself saves, before the debounced save that follows it. */
    function savedByGesture(): boolean[] {
      setFocusMode.mockClear();
      press("daintree:toggle-focus-mode");
      return savedHidden();
    }

    it.each([false, true])(
      "hides and restores only the assistant, keeping the sidebar preference (hidden: %s)",
      async (hidden) => {
        // Hydration restores the choice as a focus gesture that hid only the sidebar.
        useFocusStore.getState().setFocusMode(hidden);
        useHelpPanelStore.setState({ isOpen: true });
        showProject({ ...READY, cloneState: "cloning" });
        await mountLayout();

        expect(savedByGesture()).toEqual([hidden]);
        expect(useFocusStore.getState().gestureAssistantHidden).toBe(true);
        expect(useFocusStore.getState().gestureSidebarHidden).toBe(hidden);

        expect(savedByGesture()).toEqual([hidden]);
        expect(useFocusStore.getState().gestureAssistantHidden).toBe(false);
        expect(useFocusStore.getState().gestureSidebarHidden).toBe(hidden);
        expect(useHelpPanelStore.getState().isOpen).toBe(true);

        await settleSaves();
        expect(savedHidden()).not.toContain(!hidden);
        showProject(READY);
        expect(useMacroFocusStore.getState().visibility.sidebar).toBe(!hidden);
      }
    );

    it("leaves a sidebar hidden by choice hidden with no assistant open either", async () => {
      useFocusStore.getState().setFocusMode(true);
      showProject({ ...READY, cloneState: "cloning" });
      await mountLayout();

      savedByGesture();
      savedByGesture();
      await settleSaves();

      expect(useFocusStore.getState().gestureSidebarHidden).toBe(true);
      expect(savedHidden()).not.toContain(false);
    });

    it("ends a hydrated sidebar gesture on the welcome screen, where no clone is pending", async () => {
      useFocusStore.getState().setFocusMode(true);
      await mountLayout();

      press("daintree:toggle-focus-mode");

      expect(useFocusStore.getState().isFocusMode).toBe(false);
    });

    it("hides and brings back the sidebar of a ready project", async () => {
      showProject(READY);
      await mountLayout();

      expect(savedByGesture()).toEqual([true]);
      expect(useFocusStore.getState().gestureSidebarHidden).toBe(true);
      expect(savedByGesture()).toEqual([false]);
      expect(useFocusStore.getState().gestureSidebarHidden).toBe(false);
    });

    it("brings back a ready project's sidebar hydrated as hidden", async () => {
      useFocusStore.getState().setFocusMode(true);
      showProject(READY);
      await mountLayout();

      expect(savedByGesture()).toEqual([false]);
      expect(useFocusStore.getState().gestureSidebarHidden).toBe(false);
    });

    it("keeps a ready project's sidebar saved as hidden when the toolbar hid it first", async () => {
      useHelpPanelStore.setState({ isOpen: true });
      showProject(READY);
      await mountLayout();
      press("daintree:toggle-sidebar");

      expect(savedByGesture()).toEqual([true]);
      expect(savedByGesture()).toEqual([true]);
      expect(useFocusStore.getState().gestureSidebarHidden).toBe(true);
    });
  });
});
