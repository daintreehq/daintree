// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import type { CanopySnapshot } from "@shared/types/ipc/canopy";
import type { FleetRunRow } from "@shared/types/ipc/fleet";
import type { CanopyFrame } from "@/components/Canopy/canopyFrame";
import { derivePilotRunChrome } from "@/components/Pilot/pilotRows";
import { TerminalIcon } from "@/components/Terminal/TerminalIcon";
import { setPluginCustomIcons } from "@/components/icons/pluginCustomIconStore";
import { useCanopyStore } from "@/store/canopyStore";
import { useVoiceRecordingStore } from "@/store/voiceRecordingStore";

const stops = vi.hoisted(() => ({
  terminalConfig: vi.fn(),
  keybindings: vi.fn(),
  fleet: vi.fn(),
  hostProjects: vi.fn(),
  keys: vi.fn(),
}));
const shownFrames = vi.hoisted(() => [] as CanopyFrame[]);
/** Runs the stand-in inbox draws a row's icon for, as Canopy's rows do. */
const listedRuns = vi.hoisted(() => [] as FleetRunRow[]);
const notifyMock = vi.hoisted(() => vi.fn());
const loadProjects = vi.hoisted(() => vi.fn(async () => {}));
const loadScratches = vi.hoisted(() => vi.fn(async () => {}));
const loadOverrides = vi.hoisted(() => vi.fn(async () => {}));
const projectShell = vi.hoisted(() => vi.fn());
const hydrateNotifications = vi.hoisted(() => vi.fn(async () => {}));
const toasterProps = vi.hoisted(() => [] as Array<{ standalone: boolean | undefined }>);
const switchToHost = vi.hoisted(() => vi.fn(async () => {}));
const openAssistantFromCanopyWindow = vi.hoisted(() =>
  vi.fn(
    async (
      _subject: unknown
    ): Promise<
      | { ok: true }
      | { ok: false; reason: "ended" | "unsupported" | "not-attached" | "not-switched" }
    > => ({ ok: true })
  )
);

const inboxHosts = vi.hoisted(
  () =>
    [] as Array<{
      navigateToTerminal?: (terminal: { terminalId: string; projectId: string }) => void;
    }>
);
vi.mock("@/components/Decisions/DecisionsInboxHost", () => ({
  DecisionsInboxHost: (props: (typeof inboxHosts)[number]) => {
    inboxHosts.push(props);
    return null;
  },
}));
vi.mock("@/components/Canopy/CanopyView", () => ({
  CanopyView: ({ frame }: { frame: CanopyFrame }) => {
    shownFrames.push(frame);
    return (
      <div data-testid="inbox">
        {listedRuns.map((run) => (
          <span key={run.runId} data-testid={`row-${run.runId}`}>
            <TerminalIcon chrome={derivePilotRunChrome(run)} />
          </span>
        ))}
      </div>
    );
  },
}));
vi.mock("@/components/ui/toaster", () => ({
  Toaster: ({ standalone }: { standalone?: boolean }) => {
    toasterProps.push({ standalone });
    return null;
  },
}));
vi.mock("../CanopyPluginSupport", () => ({
  CanopyPluginSupport: () => <div data-testid="plugin-support" />,
}));
vi.mock("@/hooks/useAppThemeConfig", () => ({ useAppThemeConfig: vi.fn() }));
vi.mock("@/hooks/useTerminalConfig", () => ({ useTerminalConfig: vi.fn() }));
vi.mock("@/lib/notify", () => ({ notify: notifyMock }));
vi.mock("@/components/Hosts/hostSwitching", () => ({ switchToHost }));
vi.mock("@/services/assistantSubject", () => ({
  openAssistantFromCanopyWindow,
  openInAssistant: vi.fn(),
}));
vi.mock("@/services/terminalConfigSync", () => ({
  initTerminalConfigSync: () => stops.terminalConfig,
}));
vi.mock("@/services/keybindingOverridesSync", () => ({
  initKeybindingOverridesSync: () => stops.keybindings,
}));
vi.mock("@/services/KeybindingService", () => ({ keybindingService: { loadOverrides } }));
vi.mock("@/components/Hosts/installHostProjectsLoader", () => ({
  installHostProjectsLoader: () => stops.hostProjects,
}));
const returnToLastProjectWindow = vi.hoisted(() => vi.fn());
vi.mock("../canopyWindowKeys", () => ({
  startCanopyWindowKeys: () => stops.keys,
  returnToLastProjectWindow,
}));
const useCanopyDoubleShift = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/app/useCanopyDoubleShift", () => ({ useCanopyDoubleShift }));
vi.mock("@/store/fleetSnapshotStore", () => ({
  setupFleetSnapshotListeners: () => stops.fleet,
}));
vi.mock("@/store/projectStore", () => ({
  useProjectStore: { getState: () => ({ loadProjects }) },
}));
vi.mock("@/store/scratchStore", () => ({
  useScratchStore: { getState: () => ({ loadScratches }) },
}));
vi.mock("@/store/rendererStoreOrchestrator", () => ({ initStoreOrchestrator: projectShell }));
vi.mock("@/store/notificationSettingsStore", () => ({
  useNotificationSettingsStore: { getState: () => ({ hydrate: hydrateNotifications }) },
}));

import {
  _resetPluginHostedViewsStoreForTest,
  usePluginHostedViewsStore,
} from "@/store/pluginHostedViewsStore";
import type { CanopyAssistantItem } from "@/components/Canopy/canopyAssistants";
import { assistantOpenRefusal } from "@/components/Canopy/openAssistantItem";
import type { PluginCustomIconAsset } from "@shared/config/pluginCustomIcon";
import { CanopyWindowRoot } from "../CanopyWindowRoot";
import { CANOPY_WINDOW_FRAME } from "../canopyWindowFrame";

let pushSnapshot: (snapshot: CanopySnapshot) => void = () => {};
const offSnapshot = vi.fn();
const closeWindow = vi.fn(async () => {});
const goToRun = vi.fn(async (_target: { workspaceId: string; runId: string }) => {});

function snapshot(mode: CanopySnapshot["mode"]): CanopySnapshot {
  return {
    mode,
    activated: mode === "on",
    dispositions: [],
    seen: [],
    reads: [],
    scope: null,
    active: false,
    busy: false,
    refreshedAt: null,
    cards: [],
    lastError: null,
    failedRuns: [],
    glances: [],
  };
}

beforeEach(() => {
  shownFrames.length = 0;
  listedRuns.length = 0;
  inboxHosts.length = 0;
  toasterProps.length = 0;
  vi.clearAllMocks();
  useCanopyStore.setState({ snapshot: null, mode: "unset" });
  Object.defineProperty(window, "electron", {
    value: {
      canopy: {
        onSnapshotUpdated: (listener: (next: CanopySnapshot) => void) => {
          pushSnapshot = listener;
          return offSnapshot;
        },
        getSnapshot: vi.fn(async () => snapshot("on")),
      },
      window: { close: closeWindow },
      canopyWindow: { goToRun },
    },
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  cleanup();
  _resetPluginHostedViewsStoreForTest();
  setPluginCustomIcons([]);
});

describe("CanopyWindowRoot", () => {
  it("shows the inbox in the window's own frame, with no project shell", async () => {
    const view = render(<CanopyWindowRoot />);
    await act(async () => {});

    expect(view.getByTestId("inbox")).toBeTruthy();
    expect(shownFrames[0]).toBe(CANOPY_WINDOW_FRAME);
    expect(projectShell).not.toHaveBeenCalled();
  });

  it("holds the Decisions inbox, whose Go to terminal opens the project's window on it (#18048)", async () => {
    render(<CanopyWindowRoot />);
    await act(async () => {});

    const navigateToTerminal = inboxHosts.at(-1)?.navigateToTerminal;
    expect(navigateToTerminal).toBeTypeOf("function");
    navigateToTerminal!({ terminalId: "agent-1", projectId: "project-a" });
    expect(goToRun).toHaveBeenCalledExactlyOnceWith({ workspaceId: "project-a", runId: "agent-1" });
  });

  it("sends double-Shift back to the last project window, as Canopy's key goes (#16578)", async () => {
    render(<CanopyWindowRoot />);
    await act(async () => {});

    expect(useCanopyDoubleShift).toHaveBeenCalled();
    for (const [onDoubleShift] of useCanopyDoubleShift.mock.calls) {
      expect(onDoubleShift).toBe(returnToLastProjectWindow);
    }
  });

  it("takes Canopy's snapshots like any other view: the first read, then each push", async () => {
    render(<CanopyWindowRoot />);
    await act(async () => {});
    expect(useCanopyStore.getState().snapshot?.mode).toBe("on");

    const next = { ...snapshot("on"), busy: true };
    act(() => pushSnapshot(next));
    expect(useCanopyStore.getState().snapshot?.busy).toBe(true);
  });

  it("reads what labels the rows and the shortcuts it shows", async () => {
    render(<CanopyWindowRoot />);
    await act(async () => {});

    expect(loadProjects).toHaveBeenCalled();
    expect(loadScratches).toHaveBeenCalled();
    expect(loadOverrides).toHaveBeenCalled();
  });

  it("keeps the user's notification settings, and offers no toast control it can't run", async () => {
    render(<CanopyWindowRoot />);
    await act(async () => {});

    expect(hydrateNotifications).toHaveBeenCalled();
    expect(toasterProps.every((props) => props.standalone === true)).toBe(true);
    expect(toasterProps.length).toBeGreaterThan(0);
  });

  it("leans on plugin support only while some plugin offers Canopy a view (#16344)", async () => {
    const view = render(<CanopyWindowRoot />);
    await act(async () => {});
    expect(view.queryByTestId("plugin-support")).toBeNull();

    const base = {
      pluginId: "acme.beads",
      viewId: "triage",
      componentPath: "plugin://acme.beads/__dtv-1/triage.js",
    };
    act(() =>
      usePluginHostedViewsStore.setState({
        views: [
          { ...base, id: "plugin-view:acme.beads/prefs", location: "settings", name: "Beads" },
        ],
      })
    );
    expect(view.queryByTestId("plugin-support")).toBeNull();

    act(() =>
      usePluginHostedViewsStore.setState({
        views: [
          {
            ...base,
            id: "plugin-view:acme.beads/triage",
            location: "canopy",
            name: "Beads Triage",
            title: "Triage",
            pluginName: "Beads",
          },
        ],
      })
    );
    expect(view.queryByTestId("plugin-support")).not.toBeNull();

    act(() => usePluginHostedViewsStore.setState({ views: [] }));
    expect(view.queryByTestId("plugin-support")).toBeNull();
  });

  it("draws a plugin agent's own mark on its run, with no plugin view offered (#18433)", async () => {
    const key = "plugin-icon:digitalfrontier.pi:./icons/pi.svg";
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M4 4h16v16H4z"/></svg>';
    let pushIcons: (payload: { icons: PluginCustomIconAsset[] }) => void = () => {};
    let pushAgents: (payload: { agents: Record<string, unknown> }) => void = () => {};
    const offAgents = vi.fn();
    const offIcons = vi.fn();
    window.electron = {
      ...window.electron,
      plugin: {
        getAgents: vi.fn(async () => ({
          pi: {
            id: "pi",
            name: "Pi",
            command: "pi",
            color: "#3366ff",
            iconId: key,
            supportsContextInjection: false,
          },
        })),
        onAgentsChanged: vi.fn((listener: typeof pushAgents) => {
          pushAgents = listener;
          return offAgents;
        }),
        getIcons: vi.fn(async () => []),
        onIconsChanged: vi.fn((listener: typeof pushIcons) => {
          pushIcons = listener;
          return offIcons;
        }),
      },
    } as unknown as typeof window.electron;
    listedRuns.push({
      runId: "run-pi",
      workspaceId: "project-a",
      spawnedAt: 1,
      cwd: "/tmp/app",
      launchAgentId: "pi",
      agentState: "waiting",
      title: "Pi",
      since: 1,
    } as FleetRunRow);

    const view = render(<CanopyWindowRoot />);
    await act(async () => {});
    expect(view.queryByTestId("plugin-support")).toBeNull();
    const row = view.getByTestId("row-run-pi");
    // The agent is known, its SVG not yet: the neutral glyph holds its place.
    expect(row.querySelector("[data-plugin-icon]")).toBeNull();
    expect(
      row.querySelector("[data-terminal-icon-id]")?.getAttribute("data-terminal-icon-id")
    ).toBe(key);

    act(() =>
      pushIcons({ icons: [{ key, pluginId: "digitalfrontier.pi", pluginName: "Pi", svg }] })
    );
    expect(row.querySelector("svg")?.getAttribute("data-plugin-icon")).toBe(key);

    // The agent's registration goes, and its run falls back to the glyph.
    act(() => pushAgents({ agents: {} }));
    expect(row.querySelector("[data-plugin-icon]")).toBeNull();

    view.unmount();
    expect(offAgents).toHaveBeenCalledTimes(1);
    expect(offIcons).toHaveBeenCalledTimes(1);
  });

  it("says what the voice service announces, such as why the dictation key started nothing", async () => {
    const said = "Select an agent in Canopy to dictate a reply to it.";
    const frames: FrameRequestCallback[] = [];
    const request = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    const cancel = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    const view = render(<CanopyWindowRoot />);
    try {
      await act(async () => {});

      act(() => useVoiceRecordingStore.getState().announce(said));
      act(() => {
        for (const frame of frames.splice(0)) frame(performance.now());
      });

      const regions = Array.from(view.baseElement.querySelectorAll('[role="status"]'));
      expect(regions.map((region) => region.textContent)).toContain(said);
    } finally {
      view.unmount();
      request.mockRestore();
      cancel.mockRestore();
      useVoiceRecordingStore.setState({ announcement: null });
    }
  });

  it("stops everything it started when it goes", async () => {
    const view = render(<CanopyWindowRoot />);
    await act(async () => {});

    view.unmount();

    expect(offSnapshot).toHaveBeenCalledTimes(1);
    for (const stop of Object.values(stops)) expect(stop).toHaveBeenCalledTimes(1);
  });
});

describe("the Canopy window's frame", () => {
  describe("Go to pane (#16337)", () => {
    const go = (
      place: { hostId: string | null; runId: string; workspaceId: string },
      newWindow = false
    ) => CANOPY_WINDOW_FRAME.goToRun!({ place, newWindow });

    it.each([false, true])(
      "asks main for a run on this machine, and stays open on it (new window: %s)",
      async (newWindow) => {
        go({ hostId: null, runId: "agent-1", workspaceId: "project-a" }, newWindow);
        await act(async () => {});

        expect(goToRun).toHaveBeenCalledWith({ workspaceId: "project-a", runId: "agent-1" });
        expect(switchToHost).not.toHaveBeenCalled();
        expect(closeWindow).not.toHaveBeenCalled();
      }
    );

    it("sends another host's run to a window on that host, never this one", async () => {
      go({ hostId: "host-1", runId: "agent-2", workspaceId: "project-b" });
      await act(async () => {});

      expect(switchToHost).toHaveBeenCalledWith("host-1", true, "project-b", {
        focusIntent: { intent: "focus-panel", panelId: "agent-2" },
        standalone: true,
      });
      expect(goToRun).not.toHaveBeenCalled();
      expect(closeWindow).not.toHaveBeenCalled();
    });

    it("says why a run on this machine wasn't reached, and tries again from there", async () => {
      goToRun.mockRejectedValueOnce(new Error("The window for Alpha didn't come up in time."));

      go({ hostId: null, runId: "agent-1", workspaceId: "project-a" });
      await act(async () => {});

      expect(notifyMock).toHaveBeenCalledTimes(1);
      const toast = notifyMock.mock.calls[0]![0] as {
        type: string;
        title: string;
        message: string;
        actions: Array<{ label: string; onClick: () => void }>;
      };
      expect(toast).toMatchObject({
        type: "error",
        title: "Couldn't open agent",
        message: "The window for Alpha didn't come up in time.",
      });
      expect(toast.actions.map((action) => action.label)).toEqual(["Try again"]);

      toast.actions[0]!.onClick();
      await act(async () => {});
      expect(goToRun).toHaveBeenCalledTimes(2);
      expect(goToRun.mock.calls[1]![0]).toEqual({ workspaceId: "project-a", runId: "agent-1" });
    });

    it("offers no retry for a run whose workspace is gone, as main says it over IPC", async () => {
      // What reaches a renderer: the code and words survive only in the message prefix.
      goToRun.mockRejectedValueOnce(
        new Error(
          `[AppError|NOT_FOUND|${encodeURIComponent("Its project or scratch has been removed.")}] gone`
        )
      );

      go({ hostId: null, runId: "agent-1", workspaceId: "project-a" });
      await act(async () => {});

      const toast = notifyMock.mock.calls[0]![0] as { message: string; actions?: unknown };
      expect(toast.message).toBe("Its project or scratch has been removed.");
      expect(toast.actions).toBeUndefined();
    });
  });

  describe("Open in Assistant (#16758)", () => {
    const subject = {
      hostId: "local",
      scope: { kind: "project" as const, projectId: "project-a" },
      terminalId: "assistant-1",
      incarnation: 2,
      lane: 1,
    };
    const item = { id: "a1", subject, attached: true } as unknown as CanopyAssistantItem;
    const open = (target = item) => CANOPY_WINDOW_FRAME.openAssistant(target, () => true);

    it("opens the assistant where it runs, says nothing in the pane, and stays open", async () => {
      expect(await open()).toBeNull();
      expect(openAssistantFromCanopyWindow).toHaveBeenCalledWith(subject, true);
      expect(closeWindow).not.toHaveBeenCalled();
      expect(notifyMock).not.toHaveBeenCalled();
    });

    it("says whether the list saw a view holding it", async () => {
      await open({ ...item, attached: false });
      expect(openAssistantFromCanopyWindow).toHaveBeenCalledWith(subject, false);
    });

    it.each(["ended", "not-attached", "unsupported"] as const)(
      "says in the pane why it opened nothing, in the shared wording (%s)",
      async (reason) => {
        openAssistantFromCanopyWindow.mockResolvedValueOnce({ ok: false, reason });
        expect(await open()).toBe(assistantOpenRefusal(reason));
      }
    );

    it("never says this window couldn't move, since it never does", async () => {
      openAssistantFromCanopyWindow.mockResolvedValueOnce({ ok: false, reason: "not-switched" });
      const text = await open();
      expect(text).toMatch(/another host/);
      expect(text).toMatch(/didn't open/);
      expect(text).not.toBe(assistantOpenRefusal("not-switched"));
    });

    it("says in the pane, not a toast, why its window didn't come forward", async () => {
      openAssistantFromCanopyWindow.mockRejectedValueOnce(
        new Error(
          `[AppError|PROJECT_OPEN_FAILED|${encodeURIComponent("A window for its project didn't open.")}] no window`
        )
      );
      expect(await open()).toBe("A window for its project didn't open.");

      // Nothing in it to say: the pane still says the assistant didn't open.
      openAssistantFromCanopyWindow.mockRejectedValueOnce(undefined);
      expect(await open()).toMatch(/couldn't open this assistant/);
      expect(notifyMock).not.toHaveBeenCalled();
    });
  });
});
