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

const { setFocusMode, empty } = vi.hoisted(() => ({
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
vi.mock("../Toolbar", () => ({ Toolbar: empty }));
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

  it("leaves a sidebar hidden by choice hidden when focus mode is toggled", async () => {
    // Hydration restores the choice as a focus gesture that hid only the sidebar.
    useFocusStore.getState().setFocusMode(true);
    showProject({ ...READY, cloneState: "cloning" });
    await mountLayout();

    press("daintree:toggle-focus-mode");
    await settleSaves();

    expect(useFocusStore.getState().gestureSidebarHidden).toBe(true);
    expect(savedHidden()).not.toContain(false);
  });

  it("saves no hidden sidebar when focus mode hides only the assistant", async () => {
    useHelpPanelStore.setState({ isOpen: true });
    showProject({ ...READY, cloneState: "cloning" });
    await mountLayout();

    press("daintree:toggle-focus-mode");
    expect(useFocusStore.getState().gestureAssistantHidden).toBe(true);
    press("daintree:toggle-focus-mode");
    await settleSaves();

    expect(useFocusStore.getState().gestureAssistantHidden).toBe(false);
    expect(useHelpPanelStore.getState().isOpen).toBe(true);
    expect(savedHidden()).not.toContain(true);
  });
});
