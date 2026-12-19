// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserPaneProps } from "../BrowserPane";
import { BrowserPane } from "../BrowserPane";
import { GridGroupAttentionContext } from "@/components/Panel/gridGroupAttention";
import { GridGroupTabReorderContext } from "@/components/Panel/gridGroupTabReorder";
import { deriveTerminalChrome } from "@/utils/terminalChrome";
import { SKELETON_HINT_FIRST_THRESHOLD_MS } from "@/components/ui/Skeleton";
import { UI_DOHERTY_THRESHOLD } from "@/lib/animationUtils";
import { useProjectSettingsStore } from "@/store/projectSettingsStore";
import type { ProjectSettings } from "@shared/types";
import type { ReactNode } from "react";
import { ClientAppError } from "@/utils/clientAppError";
import { TOOL_NAME, ELEMENT_PICKER_TOOL_ID } from "@/panels/dev-preview/element-picker/toolId";
import { useDevPreviewToolStore } from "@/store/devPreviewToolStore";
import { __resetDevPreviewToolSessionsForTests } from "@/services/devPreviewTools/sessionManager";
import { usePanelStore as useRealPanelStore } from "@/store/panelStore";

// The app root supplies the TooltipProvider. Triggers render inline; the
// content is left out so a disclosed label is not counted twice.
vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipContent: () => null,
  TooltipProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

type MockWebviewElement = HTMLElement & {
  reload: ReturnType<typeof vi.fn>;
  loadURL: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  setZoomFactor: ReturnType<typeof vi.fn>;
  getURL: ReturnType<typeof vi.fn>;
  isLoading: ReturnType<typeof vi.fn>;
  getWebContentsId: ReturnType<typeof vi.fn>;
  capturePage: ReturnType<typeof vi.fn>;
  canGoBack: ReturnType<typeof vi.fn>;
  canGoForward: ReturnType<typeof vi.fn>;
  goBack: ReturnType<typeof vi.fn>;
  goForward: ReturnType<typeof vi.fn>;
  setMockLoading: (value: boolean) => void;
};

let webviewInitiallyLoading = false;

function decorateWebviewElement(element: HTMLElement): MockWebviewElement {
  let currentUrl = element.getAttribute("src") ?? "http://localhost:5173/";
  let loading = webviewInitiallyLoading;
  const webview = element as MockWebviewElement;

  const syncUrlFromAttribute = () => {
    const src = element.getAttribute("src");
    if (typeof src === "string" && src.length > 0) {
      currentUrl = src;
    }
  };

  webview.reload = vi.fn();
  webview.stop = vi.fn();
  webview.loadURL = vi.fn((url: string) => {
    currentUrl = url;
    element.setAttribute("src", url);
  });
  webview.setZoomFactor = vi.fn();
  webview.getURL = vi.fn(() => {
    syncUrlFromAttribute();
    return currentUrl;
  });
  webview.isLoading = vi.fn(() => loading);
  webview.getWebContentsId = vi.fn(() => 42);
  webview.capturePage = vi.fn(() =>
    Promise.resolve({ toPNG: () => new Uint8Array([0x89, 0x50, 0x4e, 0x47]) })
  );
  // Default to no navigable history; tests override via mockReturnValue.
  webview.canGoBack = vi.fn(() => false);
  webview.canGoForward = vi.fn(() => false);
  webview.goBack = vi.fn();
  webview.goForward = vi.fn();
  webview.setMockLoading = (value: boolean) => {
    loading = value;
  };

  return webview;
}

const {
  terminalStoreState,
  usePanelStoreMock,
  useProjectStoreMock,
  useIsDraggingMock,
  actionDispatchMock,
  useUrlHistoryStoreMock,
} = vi.hoisted(() => {
  const terminalStoreState = {
    getTerminal: vi.fn(),
    setBrowserUrl: vi.fn(),
    setBrowserHistory: vi.fn(),
    setBrowserZoom: vi.fn(),
    stampLastActive: vi.fn(),
    activeDockTerminalId: null as string | null,
  };
  const usePanelStoreMock = vi.fn((selector: (state: typeof terminalStoreState) => unknown) =>
    selector(terminalStoreState)
  );
  (usePanelStoreMock as unknown as { getState: () => typeof terminalStoreState }).getState = () =>
    terminalStoreState;
  const projectStoreState: { currentProject: { id: string } | null } = {
    currentProject: { id: "test-project" },
  };
  const useProjectStoreMock = vi.fn((selector: (state: typeof projectStoreState) => unknown) =>
    selector(projectStoreState)
  );
  const useIsDraggingMock = vi.fn(() => false);
  const actionDispatchMock = vi.fn();
  const urlHistoryStoreState = {
    recordVisit: vi.fn(),
    updateTitle: vi.fn(),
  };
  const useUrlHistoryStoreMock = vi.fn(
    (selector: (state: typeof urlHistoryStoreState) => unknown) => selector(urlHistoryStoreState)
  );
  (useUrlHistoryStoreMock as unknown as { getState: () => typeof urlHistoryStoreState }).getState =
    () => urlHistoryStoreState;
  return {
    terminalStoreState,
    usePanelStoreMock,
    useProjectStoreMock,
    useIsDraggingMock,
    actionDispatchMock,
    useUrlHistoryStoreMock,
  };
});

vi.mock("@/store", () => ({
  usePanelStore: usePanelStoreMock,
  useProjectStore: useProjectStoreMock,
}));

vi.mock("@/store/urlHistoryStore", () => ({
  useUrlHistoryStore: useUrlHistoryStoreMock,
}));

vi.mock("@/components/DragDrop", () => ({
  useIsDragging: useIsDraggingMock,
}));

vi.mock("@/services/ActionService", () => ({
  actionService: {
    dispatch: actionDispatchMock,
  },
}));

const { useWebviewDialogSpy } = vi.hoisted(() => ({ useWebviewDialogSpy: vi.fn() }));
vi.mock("@/hooks/useWebviewDialog", () => ({
  useWebviewDialog: (...args: unknown[]) => {
    useWebviewDialogSpy(...args);
    return { currentDialog: null, handleDialogRespond: vi.fn() };
  },
}));

vi.mock("@/hooks/useFindInPage", () => ({
  useFindInPage: () => ({
    isOpen: false,
    query: "",
    activeMatch: 0,
    matchCount: 0,
    isPending: false,
    inputRef: { current: null },
    isComposingRef: { current: false },
    open: vi.fn(),
    close: vi.fn(),
    setQuery: vi.fn(),
    goNext: vi.fn(),
    goPrev: vi.fn(),
  }),
}));

const { browserToolbarPropsSpy, contentPanelPropsSpy } = vi.hoisted(() => ({
  browserToolbarPropsSpy: vi.fn(),
  contentPanelPropsSpy: vi.fn(),
}));
vi.mock("@/components/Browser/BrowserToolbar", () => ({
  BrowserToolbar: (props: Record<string, unknown>) => {
    browserToolbarPropsSpy(props);
    return <div data-testid="browser-toolbar" />;
  },
}));

const { notifyMock } = vi.hoisted(() => ({
  notifyMock: vi.fn(),
}));
vi.mock("@/lib/notify", () => ({
  notify: notifyMock,
}));

vi.mock("@/components/Panel", async () => {
  // Reads its tab group's edge and reorder the way the real ContentPanel does.
  const { useGridGroupAttention } = await import("@/components/Panel/gridGroupAttention");
  const { useGridGroupTabReorder } = await import("@/components/Panel/gridGroupTabReorder");
  return {
    ContentPanel: (props: {
      id: string;
      location?: "grid" | "dock" | "dialog";
      tabs?: Array<{ id: string }>;
      children: React.ReactNode;
      toolbar?: React.ReactNode;
      [key: string]: unknown;
    }) => {
      contentPanelPropsSpy(props);
      const attention = useGridGroupAttention(props.id, props.location ?? "grid");
      const reorder = useGridGroupTabReorder(props.id, props.location ?? "grid");
      return (
        <div
          data-testid="content-panel"
          data-group-ambient={attention?.ambientAgentState}
          data-group-failed={attention?.hiddenTabFailed || undefined}
        >
          <span
            data-testid="group-reorder"
            data-group-id={reorder?.groupId}
            onClick={() =>
              reorder?.onTabReorder([...(props.tabs ?? [])].reverse().map((t) => t.id))
            }
          />
          {props.toolbar}
          {props.children}
        </div>
      );
    },
  };
});

function emitWebviewEvent(
  webview: MockWebviewElement,
  type: string,
  payload: Record<string, unknown> = {}
) {
  const event = new Event(type);
  Object.assign(event, payload);
  webview.dispatchEvent(event);
}

function getWebviewElement(container: HTMLElement): MockWebviewElement {
  const webview = container.querySelector("webview");
  if (!webview) {
    throw new Error("Expected webview element to be rendered");
  }
  return webview as unknown as MockWebviewElement;
}

describe("BrowserPane webview lifecycle regression", () => {
  let originalCreateElement: typeof document.createElement;

  const baseProps: BrowserPaneProps = {
    id: "browser-panel-1",
    title: "Browser",
    initialUrl: "http://localhost:5173/",
    initialHistory: {
      past: [],
      present: "http://localhost:5173/",
      future: [],
    },
    initialZoom: 1.35,
    isFocused: true,
    onFocus: vi.fn(),
    onClose: vi.fn(),
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    webviewInitiallyLoading = false;
    terminalStoreState.activeDockTerminalId = null;
    // dispatch() resolves an ActionDispatchResult union and never rejects;
    // callers branch on `.ok`, so the mock must honour that shape.
    actionDispatchMock.mockResolvedValue({ ok: true, result: undefined });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).window = globalThis.window ?? {};
    // InlineStatusBanner reads window.matchMedia at render time; jsdom does
    // not implement it, so provide a no-op stub.
    if (typeof window.matchMedia !== "function") {
      Object.defineProperty(window, "matchMedia", {
        writable: true,
        configurable: true,
        value: vi.fn().mockImplementation((query: string) => ({
          matches: false,
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        })),
      });
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (window as any).electron = {
      clipboard: {
        writeImage: vi.fn(() => Promise.resolve({ ok: true })),
      },
      webview: {
        setLifecycleState: vi.fn(() => Promise.resolve()),
        respondToDialog: vi.fn(() => Promise.resolve()),
        onDialogRequest: vi.fn(() => vi.fn()),
        onNavigationBlocked: vi.fn(() => vi.fn()),
        onUnresponsive: vi.fn(() => vi.fn()),
        onResponsive: vi.fn(() => vi.fn()),
        onCloseShortcut: vi.fn(() => vi.fn()),
        getNavigationHistory: vi.fn(() =>
          Promise.resolve({ entries: [], activeIndex: 0, canGoBack: false, canGoForward: false })
        ),
        goToHistoryIndex: vi.fn(() => Promise.resolve()),
      },
      window: {
        onDestroyHiddenWebviews: vi.fn(() => vi.fn()),
      },
    };

    originalCreateElement = document.createElement.bind(document);
    document.createElement = ((tagName: string, options?: ElementCreationOptions) => {
      const element = originalCreateElement(tagName, options);
      if (String(tagName).toLowerCase() === "webview") {
        return decorateWebviewElement(element as HTMLElement);
      }
      return element;
    }) as typeof document.createElement;
    terminalStoreState.getTerminal.mockImplementation(() => ({
      id: "browser-panel-1",
      browserHistory: {
        past: [],
        present: "http://localhost:5173/",
        future: [],
      },
      browserZoom: 1.35,
    }));
  });

  afterEach(() => {
    document.createElement = originalCreateElement;
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  it("draws its tab group's edge for a hidden tab's ask and failure (#16151)", () => {
    const { getByTestId, rerender } = render(
      <GridGroupAttentionContext.Provider
        value={{ panelId: baseProps.id, ambientAgentState: "waiting", hiddenTabFailed: true }}
      >
        <BrowserPane {...baseProps} />
      </GridGroupAttentionContext.Provider>
    );
    const panel = getByTestId("content-panel");
    expect(panel.getAttribute("data-group-ambient")).toBe("waiting");
    expect(panel.getAttribute("data-group-failed")).toBe("true");

    rerender(
      <GridGroupAttentionContext.Provider
        value={{ panelId: "other", ambientAgentState: "waiting", hiddenTabFailed: true }}
      >
        <BrowserPane {...baseProps} />
      </GridGroupAttentionContext.Provider>
    );
    expect(getByTestId("content-panel").hasAttribute("data-group-ambient")).toBe(false);
    expect(getByTestId("content-panel").hasAttribute("data-group-failed")).toBe(false);
  });

  it("reorders its tab group's tabs from its own strip (#16160)", () => {
    const tabs = [baseProps.id, "t-2"].map((id) => ({
      id,
      title: id,
      chrome: deriveTerminalChrome(),
      kind: id === baseProps.id ? "browser" : "terminal",
      isActive: id === baseProps.id,
    }));
    const onTabReorder = vi.fn();
    const inGroup = (panelId: string) => (
      <GridGroupTabReorderContext.Provider value={{ panelId, groupId: "g-1", onTabReorder }}>
        <BrowserPane {...baseProps} tabs={tabs} />
      </GridGroupTabReorderContext.Provider>
    );
    const { getByTestId, rerender } = render(inGroup(baseProps.id));
    expect(getByTestId("group-reorder").getAttribute("data-group-id")).toBe("g-1");
    act(() => getByTestId("group-reorder").click());
    expect(onTabReorder).toHaveBeenCalledWith(["t-2", baseProps.id]);

    onTabReorder.mockClear();
    rerender(inGroup("other"));
    expect(getByTestId("group-reorder").hasAttribute("data-group-id")).toBe(false);
    act(() => getByTestId("group-reorder").click());
    expect(onTabReorder).not.toHaveBeenCalled();
  });

  describe("the Element Picker", () => {
    function pickerToggle(): HTMLElement | null {
      const extra = browserToolbarPropsSpy.mock.lastCall?.[0]?.extraActions as ReactNode;
      const { queryByRole } = render(<>{extra}</>);
      return queryByRole("button", { name: TOOL_NAME });
    }

    function showing(url: string): BrowserPaneProps {
      terminalStoreState.getTerminal.mockImplementation(() => ({
        id: baseProps.id,
        browserHistory: { past: [], present: url, future: [] },
      }));
      return {
        ...baseProps,
        worktreeId: "wt-1",
        initialUrl: url,
        initialHistory: { past: [], present: url, future: [] },
      };
    }

    afterEach(() => {
      __resetDevPreviewToolSessionsForTests();
      useDevPreviewToolStore.setState({ activeByPanel: {} });
      useRealPanelStore.setState({ panelIds: [], panelsById: {} } as never);
    });

    it("registers its attached webview as a browser, which is what lets main bind the picker", () => {
      const { container } = render(<BrowserPane {...showing("http://localhost:5173/")} />);
      const webview = getWebviewElement(container);
      act(() => {
        emitWebviewEvent(webview, "dom-ready");
      });
      expect(useWebviewDialogSpy).toHaveBeenLastCalledWith(baseProps.id, webview, true, "browser");
    });

    it("offers the picker on a page at a local address, in a worktree's panel", () => {
      render(<BrowserPane {...showing("http://app.test:3000/")} />);
      expect(pickerToggle()?.getAttribute("aria-pressed")).toBe("false");
    });

    it("offers no picker on a site elsewhere, or in a panel of no worktree", () => {
      render(<BrowserPane {...showing("https://example.com/")} />);
      expect(pickerToggle()).toBeNull();
      cleanup();
      render(<BrowserPane {...showing("http://localhost:5173/")} worktreeId={undefined} />);
      expect(pickerToggle()).toBeNull();
    });

    it("follows the page the panel is on, not the one it opened at", () => {
      const { container } = render(<BrowserPane {...showing("https://example.com/")} />);
      expect(pickerToggle()).toBeNull();
      const webview = getWebviewElement(container);
      act(() => {
        emitWebviewEvent(webview, "dom-ready");
        emitWebviewEvent(webview, "did-navigate", { url: "https://localhost:5173/" });
      });
      expect(pickerToggle()).not.toBeNull();
    });

    it("keeps a picker that is on switchable off when the page leaves for a site elsewhere", () => {
      // The tool host keeps a tool on only for a panel the panel store holds.
      useRealPanelStore.setState({
        panelIds: [baseProps.id],
        panelsById: { [baseProps.id]: { id: baseProps.id, kind: "browser", location: "grid" } },
      } as never);
      useDevPreviewToolStore.setState({
        activeByPanel: { [baseProps.id]: ELEMENT_PICKER_TOOL_ID },
      });
      render(<BrowserPane {...showing("https://example.com/")} />);
      const toggle = pickerToggle();
      expect(toggle?.getAttribute("aria-pressed")).toBe("true");
      act(() => {
        toggle?.click();
      });
      expect(useDevPreviewToolStore.getState().activeByPanel).toEqual({});
    });
  });

  it("renders webview with allowpopups attribute for target=_blank support", () => {
    const { container } = render(<BrowserPane {...baseProps} />);
    const webview = getWebviewElement(container);
    expect(webview.hasAttribute("allowpopups")).toBe(true);
  });

  it("marks the pane used each time the keyboard enters its page, and only then (#14965)", () => {
    const { container, unmount } = render(<BrowserPane {...baseProps} id="browser-panel-7" />);
    const webview = getWebviewElement(container);
    emitWebviewEvent(webview, "did-stop-loading");
    expect(terminalStoreState.stampLastActive).not.toHaveBeenCalled();

    // What Electron dispatches on the <webview> when its guest takes focus.
    webview.dispatchEvent(new Event("focus"));
    webview.dispatchEvent(new Event("focus"));
    expect(terminalStoreState.stampLastActive.mock.calls).toEqual([
      ["browser-panel-7"],
      ["browser-panel-7"],
    ]);

    unmount();
    webview.dispatchEvent(new Event("focus"));
    expect(terminalStoreState.stampLastActive).toHaveBeenCalledTimes(2);
  });

  describe("a view on another machine", () => {
    const forwardTo = (localPort: number) =>
      vi.fn(async ({ hostId, remotePort }: { hostId: string; remotePort: number }) => ({
        forwardId: "f1",
        hostId,
        remotePort,
        localPort,
        origin: "manual",
        label: null,
        createdAt: 1,
      }));

    afterEach(() => {
      delete (window as { __DAINTREE_HOST_ID__?: unknown }).__DAINTREE_HOST_ID__;
    });

    it("forwards the host's localhost port before the webview attaches, at the same address", async () => {
      window.__DAINTREE_HOST_ID__ = { id: "studio-01" };
      const forward = forwardTo(5173);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (window as any).electron.portForwards = { forward };
      const { container } = render(<BrowserPane {...baseProps} />);
      // Main refuses a loopback src no forward holds, and a refused attach never loads.
      expect(container.querySelector("webview")).toBeNull();
      await act(async () => {});
      expect(forward).toHaveBeenCalledWith(
        expect.objectContaining({ hostId: "studio-01", remotePort: 5173 })
      );
      expect(getWebviewElement(container).getAttribute("src")).toBe("http://localhost:5173/");
    });

    it("holds the forward for this panel and lets it go when the panel closes", async () => {
      window.__DAINTREE_HOST_ID__ = { id: "studio-01" };
      const forward = forwardTo(5173);
      const release = vi.fn(() => Promise.resolve());
      Reflect.set(window.electron, "portForwards", { forward, release });
      const { unmount } = render(<BrowserPane {...baseProps} />);
      await act(async () => {});
      expect(forward).toHaveBeenCalledWith(
        expect.objectContaining({ panelId: "browser-panel-1", samePort: true })
      );
      expect(release).not.toHaveBeenCalled();

      unmount();
      expect(release).toHaveBeenCalledWith({ panelId: "browser-panel-1" });
    });

    it("forwards again on Retry once a failed forward is fixed, and only then attaches", async () => {
      window.__DAINTREE_HOST_ID__ = { id: "studio-01" };
      const forward = vi
        .fn()
        .mockRejectedValueOnce(new Error("host gone"))
        .mockImplementation(forwardTo(5173));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (window as any).electron.portForwards = { forward };
      const { container, getByRole } = render(<BrowserPane {...baseProps} />);
      await act(async () => {});
      expect(container.querySelector("webview")).toBeNull();
      await act(async () => {
        getByRole("button", { name: /retry/i }).click();
      });
      await act(async () => {});
      expect(forward).toHaveBeenCalledTimes(2);
      expect(getWebviewElement(container).getAttribute("src")).toBe("http://localhost:5173/");
    });

    it("attaches at the page asked for since, when Retry forwards it after both forwards failed", async () => {
      window.__DAINTREE_HOST_ID__ = { id: "studio-01" };
      const forward = vi.fn().mockRejectedValue(new Error("host gone"));
      Reflect.set(window.electron, "portForwards", { forward });
      const { container, getByRole } = render(<BrowserPane {...baseProps} />);
      await act(async () => {});
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent("daintree:browser-navigate", {
            detail: { id: "browser-panel-1", url: "http://localhost:4000/" },
          })
        );
      });
      expect(container.querySelector("webview")).toBeNull();
      expect(container.textContent).toContain("Port 4000 on the host couldn't be forwarded");

      forward.mockImplementation(forwardTo(4000));
      await act(async () => {
        getByRole("button", { name: /retry/i }).click();
      });
      await act(async () => {});
      const webview = getWebviewElement(container);
      expect(webview.getAttribute("src")).toBe("http://localhost:4000/");
      expect(terminalStoreState.setBrowserHistory.mock.calls.at(-1)![1]).toEqual({
        past: ["http://localhost:5173/"],
        present: "http://localhost:4000/",
        future: [],
      });
      // It attaches at the page, so nothing loads it a second time once ready.
      act(() => {
        emitWebviewEvent(webview, "dom-ready");
        emitWebviewEvent(webview, "did-navigate", { url: "http://localhost:4000/" });
      });
      expect(webview.loadURL).not.toHaveBeenCalled();
    });

    it("drops a page still being forwarded when stopped before anything attached, and Reload forwards the panel's page", async () => {
      window.__DAINTREE_HOST_ID__ = { id: "studio-01" };
      let release4000!: () => void;
      const gate = new Promise<void>((resolve) => {
        release4000 = resolve;
      });
      const forward = vi.fn(
        async ({ hostId, remotePort }: { hostId: string; remotePort: number }) => {
          if (remotePort === 4000) await gate;
          return {
            forwardId: `f${remotePort}`,
            hostId,
            remotePort,
            localPort: remotePort,
            origin: "browser-panel",
            label: null,
            createdAt: 1,
          };
        }
      );
      forward.mockRejectedValueOnce(new Error("host gone"));
      Reflect.set(window.electron, "portForwards", { forward });
      const { container, getByRole } = render(<BrowserPane {...baseProps} />);
      await act(async () => {});
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent("daintree:browser-navigate", {
            detail: { id: "browser-panel-1", url: "http://localhost:4000/" },
          })
        );
      });
      expect(forward).toHaveBeenLastCalledWith(expect.objectContaining({ remotePort: 4000 }));

      const toolbar: { onStop: () => void } = browserToolbarPropsSpy.mock.calls.at(-1)![0];
      act(() => toolbar.onStop());
      await act(async () => release4000());
      expect(container.querySelector("webview")).toBeNull();

      await act(async () => {
        getByRole("button", { name: /reload/i }).click();
      });
      await act(async () => {});
      expect(forward).toHaveBeenLastCalledWith(expect.objectContaining({ remotePort: 5173 }));
      expect(getWebviewElement(container).getAttribute("src")).toBe("http://localhost:5173/");
    });

    it("says the port is taken here instead of showing the page at another address", async () => {
      window.__DAINTREE_HOST_ID__ = { id: "studio-01" };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (window as any).electron.portForwards = { forward: forwardTo(15173) };
      const { container } = render(<BrowserPane {...baseProps} />);
      await act(async () => {});
      expect(container.querySelector("webview")).toBeNull();
      expect(container.textContent).toContain("Port 5173 is in use on this machine");
    });

    it("says why the page can't open instead of loading forever when the forward fails", async () => {
      window.__DAINTREE_HOST_ID__ = { id: "studio-01" };
      const forward = vi.fn(async () => {
        throw new Error("host gone");
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (window as any).electron.portForwards = { forward };
      const { container } = render(<BrowserPane {...baseProps} />);
      await act(async () => {});
      expect(container.querySelector("webview")).toBeNull();
      expect(container.textContent).toContain("Port 5173 on the host couldn't be forwarded");
    });

    describe("stepping through saved history (#17220)", () => {
      const lastToolbarProps = (): { onStop: () => void } =>
        browserToolbarPropsSpy.mock.calls.at(-1)![0];
      const lastHistory = () => terminalStoreState.setBrowserHistory.mock.calls.at(-1)![1];

      // Forwards each host port to the same port here; port 4000's forward is
      // made only once `gate` settles, so a test can watch the pane wait on it.
      function forwardWaitingOn4000(gate: Promise<unknown> = Promise.resolve()) {
        return vi.fn(async ({ hostId, remotePort }: { hostId: string; remotePort: number }) => {
          if (remotePort === 4000) await gate;
          return {
            forwardId: `f${remotePort}`,
            hostId,
            remotePort,
            localPort: remotePort,
            origin: "browser-panel",
            label: null,
            createdAt: 1,
          };
        });
      }

      function deferred() {
        let resolve!: () => void;
        let reject!: (error: unknown) => void;
        const promise = new Promise<void>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        return { promise, resolve, reject };
      }

      const pressBack = () =>
        window.dispatchEvent(
          new CustomEvent("daintree:browser-back", { detail: { id: "browser-panel-1" } })
        );
      const pressForward = () =>
        window.dispatchEvent(
          new CustomEvent("daintree:browser-forward", { detail: { id: "browser-panel-1" } })
        );

      // A restored session: the guest has no history of its own, so Back and
      // Forward step through the saved history instead.
      async function renderRestored(
        history: NonNullable<BrowserPaneProps["initialHistory"]>,
        forward: ReturnType<typeof forwardWaitingOn4000>,
        props: Partial<BrowserPaneProps> = {}
      ) {
        window.__DAINTREE_HOST_ID__ = { id: "studio-01" };
        Reflect.set(window.electron, "portForwards", { forward });
        const utils = render(
          <BrowserPane
            {...baseProps}
            {...props}
            initialUrl={history.present}
            initialHistory={history}
          />
        );
        await act(async () => {});
        const webview = getWebviewElement(utils.container);
        act(() => {
          emitWebviewEvent(webview, "dom-ready");
          webview.setMockLoading(false);
          emitWebviewEvent(webview, "did-stop-loading");
        });
        forward.mockClear();
        return { ...utils, webview };
      }

      it("forwards the host's port before going Back to a page on it, and only then steps", async () => {
        const gate = deferred();
        const forward = forwardWaitingOn4000(gate.promise);
        const restored = {
          past: ["http://localhost:4000/"],
          present: "http://localhost:5173/",
          future: ["http://localhost:5173/next"],
        };
        const { container, webview } = await renderRestored(restored, forward);

        await act(async () => pressBack());
        expect(forward).toHaveBeenCalledWith(
          expect.objectContaining({ hostId: "studio-01", remotePort: 4000, samePort: true })
        );
        expect(webview.loadURL).not.toHaveBeenCalled();
        expect(lastHistory()).toEqual(restored);
        expect(getWebviewElement(container)).toBe(webview);

        await act(async () => gate.resolve());
        expect(webview.loadURL).toHaveBeenCalledTimes(1);
        expect(webview.loadURL).toHaveBeenCalledWith("http://localhost:4000/");
        expect(lastHistory()).toEqual({
          past: [],
          present: "http://localhost:4000/",
          future: ["http://localhost:5173/", "http://localhost:5173/next"],
        });
      });

      it("forwards the host's port before going Forward to a page on it, keeping what's beyond", async () => {
        const forward = forwardWaitingOn4000();
        const { webview } = await renderRestored(
          {
            past: [],
            present: "http://localhost:5173/",
            future: ["http://localhost:4000/", "http://localhost:5173/last"],
          },
          forward
        );

        act(() => {
          pressForward();
        });
        expect(forward).toHaveBeenCalledWith(
          expect.objectContaining({ hostId: "studio-01", remotePort: 4000, samePort: true })
        );
        expect(webview.loadURL).not.toHaveBeenCalled();

        await act(async () => {});
        expect(webview.loadURL).toHaveBeenCalledTimes(1);
        expect(webview.loadURL).toHaveBeenCalledWith("http://localhost:4000/");
        expect(lastHistory()).toEqual({
          past: ["http://localhost:5173/"],
          present: "http://localhost:4000/",
          future: ["http://localhost:5173/last"],
        });
      });

      it("stays put and says why when the port Back needs is taken here, and Retry takes the same step", async () => {
        const forward = forwardWaitingOn4000();
        // The forward came back at another port: loading the URL anyway would
        // reach this machine's own server on 4000.
        forward.mockImplementation(async ({ hostId, remotePort }) => ({
          forwardId: "f",
          hostId,
          remotePort,
          localPort: remotePort === 4000 ? 14000 : remotePort,
          origin: "browser-panel",
          label: null,
          createdAt: 1,
        }));
        const restored = {
          past: ["http://localhost:4000/"],
          present: "http://localhost:5173/",
          future: [],
        };
        const { container, getByRole, webview } = await renderRestored(restored, forward);

        await act(async () => pressBack());
        expect(webview.loadURL).not.toHaveBeenCalled();
        expect(container.textContent).toContain("Port 4000 is in use on this machine");
        expect(lastHistory()).toEqual(restored);

        forward.mockImplementation(forwardWaitingOn4000());
        await act(async () => {
          getByRole("button", { name: /retry/i }).click();
        });
        await act(async () => {});
        expect(webview.loadURL).toHaveBeenCalledTimes(1);
        expect(webview.loadURL).toHaveBeenCalledWith("http://localhost:4000/");
        // A step back, not a new page: what Back left is still ahead.
        expect(lastHistory()).toEqual({
          past: [],
          present: "http://localhost:4000/",
          future: ["http://localhost:5173/"],
        });
      });

      it("stays put when the host refuses the port Forward needs, and Retry takes the same step", async () => {
        const forward = forwardWaitingOn4000();
        const restored = {
          past: [],
          present: "http://localhost:5173/",
          future: ["http://localhost:4000/", "http://localhost:5173/last"],
        };
        const { container, getByRole, webview } = await renderRestored(restored, forward);
        forward.mockRejectedValueOnce(
          new ClientAppError(
            "PORT_IN_USE",
            "port in use",
            "Port 4000 is already forwarded for another host."
          )
        );

        await act(async () => pressForward());
        expect(webview.loadURL).not.toHaveBeenCalled();
        expect(container.textContent).toContain("Port 4000 is already forwarded for another host.");
        expect(lastHistory()).toEqual(restored);

        await act(async () => {
          getByRole("button", { name: /retry/i }).click();
        });
        await act(async () => {});
        expect(webview.loadURL).toHaveBeenCalledTimes(1);
        expect(webview.loadURL).toHaveBeenCalledWith("http://localhost:4000/");
        expect(lastHistory()).toEqual({
          past: ["http://localhost:5173/"],
          present: "http://localhost:4000/",
          future: ["http://localhost:5173/last"],
        });
      });

      it("drops a Back still being forwarded once a newer navigation starts", async () => {
        const gate = deferred();
        const forward = forwardWaitingOn4000(gate.promise);
        const { webview } = await renderRestored(
          { past: ["http://localhost:4000/"], present: "http://localhost:5173/", future: [] },
          forward
        );

        await act(async () => pressBack());
        await act(async () => {
          window.dispatchEvent(
            new CustomEvent("daintree:browser-navigate", {
              detail: { id: "browser-panel-1", url: "http://localhost:5173/other" },
            })
          );
        });
        expect(webview.loadURL).toHaveBeenLastCalledWith("http://localhost:5173/other");

        await act(async () => gate.resolve());
        expect(webview.loadURL).not.toHaveBeenCalledWith("http://localhost:4000/");
        expect(lastHistory()).toEqual({
          past: ["http://localhost:4000/", "http://localhost:5173/"],
          present: "http://localhost:5173/other",
          future: [],
        });
      });

      it("drops a Back still being forwarded once the guest goes back on its own", async () => {
        const gate = deferred();
        const forward = forwardWaitingOn4000(gate.promise);
        const restored = {
          past: ["http://localhost:4000/"],
          present: "http://localhost:5173/",
          future: [],
        };
        const { webview } = await renderRestored(restored, forward);

        await act(async () => pressBack());
        webview.canGoBack.mockReturnValue(true);
        act(() => {
          pressBack();
        });
        expect(webview.goBack).toHaveBeenCalledTimes(1);

        await act(async () => gate.resolve());
        expect(webview.loadURL).not.toHaveBeenCalled();
        expect(lastHistory()).toEqual(restored);
      });

      it("drops a Back still being forwarded when the load is stopped", async () => {
        const gate = deferred();
        const forward = forwardWaitingOn4000(gate.promise);
        const restored = {
          past: ["http://localhost:4000/"],
          present: "http://localhost:5173/",
          future: [],
        };
        const { webview } = await renderRestored(restored, forward);

        await act(async () => pressBack());
        act(() => lastToolbarProps().onStop());

        await act(async () => gate.resolve());
        expect(webview.loadURL).not.toHaveBeenCalled();
        expect(lastHistory()).toEqual(restored);
      });

      it("adds the page as a new one when the page moved on while Back was being forwarded", async () => {
        const gate = deferred();
        const forward = forwardWaitingOn4000(gate.promise);
        const { webview } = await renderRestored(
          {
            past: ["http://localhost:4000/"],
            present: "http://localhost:5173/",
            future: ["http://localhost:5173/next"],
          },
          forward
        );

        await act(async () => pressBack());
        act(() => {
          emitWebviewEvent(webview, "did-navigate-in-page", {
            isMainFrame: true,
            url: "http://localhost:5173/moved",
          });
        });

        await act(async () => gate.resolve());
        expect(webview.loadURL).toHaveBeenCalledWith("http://localhost:4000/");
        // Applying the step taken before would lose /moved and bring back /next.
        expect(lastHistory()).toEqual({
          past: ["http://localhost:4000/", "http://localhost:5173/", "http://localhost:5173/moved"],
          present: "http://localhost:4000/",
          future: [],
        });
      });

      it("waits for a guest that replaced the one Back began with before loading into it", async () => {
        terminalStoreState.activeDockTerminalId = "browser-panel-1";
        const gate = deferred();
        const forward = forwardWaitingOn4000(gate.promise);
        const dockProps: Partial<BrowserPaneProps> = { location: "dock" };
        const restored = {
          past: ["http://localhost:4000/"],
          present: "http://localhost:5173/",
          future: [],
        };
        const { container, rerender, webview } = await renderRestored(restored, forward, dockProps);
        // A fresh element each time: the mocked store doesn't subscribe, so a
        // rerender with the same element would never read the dock change.
        const ui = () => (
          <BrowserPane
            {...baseProps}
            {...dockProps}
            initialUrl={restored.present}
            initialHistory={restored}
          />
        );

        await act(async () => pressBack());
        // Hidden behind another dock panel, evicted, then opened again.
        terminalStoreState.activeDockTerminalId = "another-panel";
        rerender(ui());
        const onDestroy = vi
          .mocked(window.electron.window.onDestroyHiddenWebviews)
          .mock.calls.at(-1)![0];
        act(() => onDestroy({ tier: 1 }));
        // The replacement starts on its first load, as a fresh guest does.
        webviewInitiallyLoading = true;
        terminalStoreState.activeDockTerminalId = "browser-panel-1";
        rerender(ui());
        const replacement = getWebviewElement(container);
        expect(replacement).not.toBe(webview);

        await act(async () => gate.resolve());
        // Not yet attached: a loadURL now would throw.
        expect(replacement.loadURL).not.toHaveBeenCalled();
        // Its own first page still commits first, and is the page it was given.
        act(() => {
          emitWebviewEvent(replacement, "did-navigate", { url: "http://localhost:5173/" });
          emitWebviewEvent(replacement, "dom-ready");
        });
        expect(replacement.loadURL).toHaveBeenCalledTimes(1);
        expect(replacement.loadURL).toHaveBeenCalledWith("http://localhost:4000/");
        act(() => {
          emitWebviewEvent(replacement, "did-navigate", { url: "http://localhost:4000/" });
        });
        expect(terminalStoreState.setBrowserHistory.mock.calls.at(-1)![1]).toEqual({
          past: [],
          present: "http://localhost:4000/",
          future: ["http://localhost:5173/"],
        });
      });
    });
  });

  describe("per-project session partition (#9965)", () => {
    const restoreProjectMock = () =>
      useProjectStoreMock.mockImplementation((selector) =>
        selector({ currentProject: { id: "test-project" } })
      );

    afterEach(() => {
      restoreProjectMock();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      delete (window as any).__DAINTREE_INITIAL_PROJECT__;
    });

    it("scopes the webview partition to the current project", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);
      expect(webview.getAttribute("partition")).toBe("persist:browser-test-project");
    });

    it("falls back to the synchronously-seeded project id when the store has not resolved", () => {
      useProjectStoreMock.mockImplementation((selector) => selector({ currentProject: null }));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (window as any).__DAINTREE_INITIAL_PROJECT__ = { id: "seeded-project" };

      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);
      // Must NOT attach with the shared default partition — that would leak the
      // session across projects, which is the bug this fix closes.
      expect(webview.getAttribute("partition")).toBe("persist:browser-seeded-project");
    });

    it("uses the default partition only when no project id is available at all", () => {
      useProjectStoreMock.mockImplementation((selector) => selector({ currentProject: null }));

      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);
      expect(webview.getAttribute("partition")).toBe("persist:browser-default");
    });

    it("moves the used-pane stamp to the webview a partition change remounts (#14965)", () => {
      const { container, rerender } = render(<BrowserPane {...baseProps} />);
      const original = getWebviewElement(container);

      useProjectStoreMock.mockImplementation((selector) =>
        selector({ currentProject: { id: "other-project" } })
      );
      act(() => {
        rerender(<BrowserPane {...baseProps} />);
      });
      const remounted = getWebviewElement(container);
      expect(remounted).not.toBe(original);

      original.dispatchEvent(new Event("focus"));
      expect(terminalStoreState.stampLastActive).not.toHaveBeenCalled();
      remounted.dispatchEvent(new Event("focus"));
      expect(terminalStoreState.stampLastActive).toHaveBeenCalledExactlyOnceWith("browser-panel-1");
    });
  });

  it("does not pass console-toggle props to BrowserToolbar (regression #7495)", () => {
    // The plain Browser panel must not surface the console button via the
    // shared toolbar — that wiring belongs to DevPreviewPane only.
    render(<BrowserPane {...baseProps} />);
    expect(browserToolbarPropsSpy).toHaveBeenCalled();
    const props = browserToolbarPropsSpy.mock.calls.at(-1)![0] as Record<string, unknown>;
    expect(props.onToggleConsole).toBeUndefined();
    expect(props.isConsoleOpen).toBeUndefined();
  });

  it("offers Open in browser only when the pane has a valid URL (#12395)", () => {
    const { unmount } = render(<BrowserPane {...baseProps} />);
    expect(browserToolbarPropsSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ canOpenExternal: true })
    );
    unmount();

    const { unmount: unmountEmpty } = render(
      <BrowserPane {...baseProps} initialUrl="" initialHistory={undefined} />
    );
    expect(browserToolbarPropsSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ canOpenExternal: false })
    );
    unmountEmpty();

    // Present but unopenable: the handler guards on validity, not on truthiness.
    render(
      <BrowserPane {...baseProps} initialUrl="ftp://example.com/" initialHistory={undefined} />
    );
    expect(browserToolbarPropsSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ url: "ftp://example.com/", canOpenExternal: false })
    );
  });

  it("ignores window-dispatched console events without throwing (regression #7495)", () => {
    // The optional `onToggleConsole`/`onClearConsole` callbacks are guarded with
    // optional chaining in the action listener. Dispatching the events on a
    // plain BrowserPane must be a safe no-op.
    render(<BrowserPane {...baseProps} />);

    expect(() => {
      window.dispatchEvent(
        new CustomEvent("daintree:browser-toggle-console", {
          detail: { id: "browser-panel-1" },
        })
      );
      window.dispatchEvent(
        new CustomEvent("daintree:browser-clear-console", {
          detail: { id: "browser-panel-1" },
        })
      );
    }).not.toThrow();
  });

  it("recovers ready/loading state from an already-loaded webview", async () => {
    const { container } = render(<BrowserPane {...baseProps} />);
    const webview = getWebviewElement(container);

    await act(async () => {
      await Promise.resolve();
    });

    expect(webview.setZoomFactor).toHaveBeenCalledWith(1.35);
  });

  it("stops webview and shows timeout error after 30s when loading is stuck", () => {
    const { container } = render(<BrowserPane {...baseProps} />);
    const webview = getWebviewElement(container);

    act(() => {
      webview.setMockLoading(true);
      emitWebviewEvent(webview, "did-start-loading");
    });

    act(() => {
      vi.advanceTimersByTime(30000);
    });

    expect(webview.stop).toHaveBeenCalledTimes(1);
    expect(webview.reload).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Page load timed out");
  });

  it("clears stuck-load timeout on did-stop-loading", () => {
    const { container } = render(<BrowserPane {...baseProps} />);
    const webview = getWebviewElement(container);

    act(() => {
      webview.setMockLoading(true);
      emitWebviewEvent(webview, "did-start-loading");
      webview.setMockLoading(false);
      emitWebviewEvent(webview, "did-stop-loading");
    });

    act(() => {
      vi.advanceTimersByTime(30000);
    });

    expect(webview.reload).not.toHaveBeenCalled();
    expect(webview.stop).not.toHaveBeenCalled();
  });

  it("clears stuck-load timeout on did-fail-load", () => {
    const { container } = render(<BrowserPane {...baseProps} />);
    const webview = getWebviewElement(container);

    act(() => {
      webview.setMockLoading(true);
      emitWebviewEvent(webview, "did-start-loading");
      emitWebviewEvent(webview, "did-fail-load", {
        errorCode: -105,
        errorDescription: "Name not resolved",
        isMainFrame: true,
        validatedURL: "http://badsite.test/",
      });
    });

    act(() => {
      vi.advanceTimersByTime(30000);
    });

    expect(webview.reload).not.toHaveBeenCalled();
    expect(webview.stop).not.toHaveBeenCalled();
  });

  it("cleans pending timeout on unmount", () => {
    const { container, unmount } = render(<BrowserPane {...baseProps} />);
    const webview = getWebviewElement(container);

    act(() => {
      webview.setMockLoading(true);
      emitWebviewEvent(webview, "did-start-loading");
    });

    unmount();

    act(() => {
      vi.advanceTimersByTime(30000);
    });

    expect(webview.reload).not.toHaveBeenCalled();
    expect(webview.stop).not.toHaveBeenCalled();
  });

  it("exposes the loading overlay to screen readers via role=status (#9964)", () => {
    const { container, getByRole } = render(<BrowserPane {...baseProps} />);
    const webview = getWebviewElement(container);

    act(() => {
      webview.setMockLoading(true);
      emitWebviewEvent(webview, "did-start-loading");
    });

    // The overlay is Doherty-gated — it only mounts after the 400ms threshold.
    act(() => {
      vi.advanceTimersByTime(401);
    });

    const status = getByRole("status");
    // Never busy: on a live region that would hold back its own message.
    expect(status.closest('[aria-busy="true"]')).toBeNull();
    expect(status.getAttribute("aria-label")).toBe("Loading page");
    expect(status.textContent).toContain("Loading page");
  });

  it("announces the slow-load escalation via a polite live region (#9964)", () => {
    // aria-busy on the status wrapper suppresses inner live regions, so the
    // escalation must flow through the sibling aria-live span.
    const { container } = render(<BrowserPane {...baseProps} />);
    const webview = getWebviewElement(container);

    act(() => {
      webview.setMockLoading(true);
      emitWebviewEvent(webview, "did-start-loading");
    });

    act(() => {
      vi.advanceTimersByTime(401);
    });

    const liveRegion = container.querySelector('[aria-live="polite"][aria-atomic="true"]');
    expect(liveRegion).not.toBeNull();
    expect(liveRegion?.textContent).toBe("");

    // The same escalation ladder as every other pane load (SkeletonHint).
    act(() => {
      vi.advanceTimersByTime(SKELETON_HINT_FIRST_THRESHOLD_MS);
    });

    // The phase is the caption's to say; the hint says how the wait is going.
    expect(liveRegion?.textContent).toContain("Still working");
    expect(liveRegion?.textContent).not.toContain("Loading page");
    expect(liveRegion?.textContent).toContain("Cancel option available");
  });

  it("removes the loading status region after did-stop-loading (#9964)", () => {
    const { container, queryByRole } = render(<BrowserPane {...baseProps} />);
    const webview = getWebviewElement(container);

    act(() => {
      webview.setMockLoading(true);
      emitWebviewEvent(webview, "did-start-loading");
    });
    act(() => {
      vi.advanceTimersByTime(401);
    });
    expect(queryByRole("status")).not.toBeNull();

    act(() => {
      webview.setMockLoading(false);
      emitWebviewEvent(webview, "did-stop-loading");
    });
    act(() => {
      vi.advanceTimersByTime(401);
    });

    expect(queryByRole("status")).toBeNull();
  });

  describe("back/forward navigation guard (#9942)", () => {
    function getLoadingOverlay(container: HTMLElement): Element | null {
      return container.querySelector(".bg-surface-canvas.z-10");
    }

    function settleLoaded(webview: MockWebviewElement) {
      // dom-ready arms isWebviewReady; did-stop-loading clears the initial
      // isLoading so the Doherty overlay isn't already showing.
      act(() => {
        emitWebviewEvent(webview, "dom-ready");
        webview.setMockLoading(false);
        emitWebviewEvent(webview, "did-stop-loading");
      });
    }

    it("does not enter a stuck loading state when back is pressed with no history", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);
      settleLoaded(webview);
      webview.canGoBack.mockReturnValue(false);

      act(() => {
        window.dispatchEvent(
          new CustomEvent("daintree:browser-back", { detail: { id: "browser-panel-1" } })
        );
      });
      act(() => {
        vi.advanceTimersByTime(500);
      });

      expect(webview.goBack).not.toHaveBeenCalled();
      // No navigation fired, so no load event would ever clear the spinner —
      // the overlay must never appear in the first place.
      expect(getLoadingOverlay(container)).toBeNull();
    });

    it("does not enter a stuck loading state when forward is pressed with no history", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);
      settleLoaded(webview);
      webview.canGoForward.mockReturnValue(false);

      act(() => {
        window.dispatchEvent(
          new CustomEvent("daintree:browser-forward", { detail: { id: "browser-panel-1" } })
        );
      });
      act(() => {
        vi.advanceTimersByTime(500);
      });

      expect(webview.goForward).not.toHaveBeenCalled();
      expect(getLoadingOverlay(container)).toBeNull();
    });

    it("navigates and shows the loading overlay when back is possible", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);
      settleLoaded(webview);
      webview.canGoBack.mockReturnValue(true);

      act(() => {
        window.dispatchEvent(
          new CustomEvent("daintree:browser-back", { detail: { id: "browser-panel-1" } })
        );
      });
      act(() => {
        vi.advanceTimersByTime(500);
      });

      expect(webview.goBack).toHaveBeenCalledTimes(1);
      expect(getLoadingOverlay(container)).not.toBeNull();
    });

    it("falls back to app history when native back history is unavailable after address navigation", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);
      settleLoaded(webview);
      webview.canGoBack.mockReturnValue(false);

      act(() => {
        window.dispatchEvent(
          new CustomEvent("daintree:browser-navigate", {
            detail: { id: "browser-panel-1", url: "http://localhost:5173/page-a" },
          })
        );
      });

      let toolbarProps = browserToolbarPropsSpy.mock.calls.at(-1)![0] as Record<string, unknown>;
      expect(toolbarProps.canGoBack).toBe(true);

      act(() => {
        window.dispatchEvent(
          new CustomEvent("daintree:browser-back", { detail: { id: "browser-panel-1" } })
        );
      });

      expect(webview.goBack).not.toHaveBeenCalled();
      expect(webview.loadURL).toHaveBeenLastCalledWith("http://localhost:5173/");
      toolbarProps = browserToolbarPropsSpy.mock.calls.at(-1)![0] as Record<string, unknown>;
      expect(toolbarProps.canGoForward).toBe(true);
    });

    it("navigates and shows the loading overlay when forward is possible", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);
      settleLoaded(webview);
      webview.canGoForward.mockReturnValue(true);

      act(() => {
        window.dispatchEvent(
          new CustomEvent("daintree:browser-forward", { detail: { id: "browser-panel-1" } })
        );
      });
      act(() => {
        vi.advanceTimersByTime(500);
      });

      expect(webview.goForward).toHaveBeenCalledTimes(1);
      expect(getLoadingOverlay(container)).not.toBeNull();
    });

    it("does not dismiss the blocked-navigation banner when back is a no-op", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);
      settleLoaded(webview);
      webview.canGoBack.mockReturnValue(false);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const onBlocked = (window as any).electron.webview.onNavigationBlocked.mock.calls.at(-1)![0];
      act(() => {
        onBlocked({
          panelId: "browser-panel-1",
          url: "https://oauth.example.com/authorize",
          canOpenExternal: true,
        });
        vi.advanceTimersByTime(150);
      });
      expect(container.textContent).toContain("oauth.example.com");

      act(() => {
        window.dispatchEvent(
          new CustomEvent("daintree:browser-back", { detail: { id: "browser-panel-1" } })
        );
      });

      // A no-op Back must not clear the banner — setBlockedNav(null) is gated.
      expect(webview.goBack).not.toHaveBeenCalled();
      expect(container.textContent).toContain("oauth.example.com");
    });
  });

  describe("memory-pressure eviction (#17220)", () => {
    const dockProps: BrowserPaneProps = { ...baseProps, location: "dock" };

    function settle(webview: MockWebviewElement) {
      act(() => {
        emitWebviewEvent(webview, "dom-ready");
        webview.setMockLoading(false);
        emitWebviewEvent(webview, "did-stop-loading");
      });
    }

    // Another dock panel opens, then memory pressure destroys this hidden one.
    function evict(rerender: (ui: React.ReactElement) => void, props: BrowserPaneProps) {
      terminalStoreState.activeDockTerminalId = "another-panel";
      rerender(<BrowserPane {...props} />);
      const onDestroy = vi
        .mocked(window.electron.window.onDestroyHiddenWebviews)
        .mock.calls.at(-1)![0];
      act(() => onDestroy({ tier: 1 }));
    }

    function reopen(rerender: (ui: React.ReactElement) => void, props: BrowserPaneProps) {
      terminalStoreState.activeDockTerminalId = "browser-panel-1";
      rerender(<BrowserPane {...props} />);
    }

    const lastHistory = () => terminalStoreState.setBrowserHistory.mock.calls.at(-1)![1];

    it("reopens at the page it was on, not the one it first opened, keeping its history", () => {
      terminalStoreState.activeDockTerminalId = "browser-panel-1";
      const { container, rerender } = render(<BrowserPane {...dockProps} />);
      const webview = getWebviewElement(container);
      settle(webview);
      act(() => {
        emitWebviewEvent(webview, "did-navigate-in-page", {
          isMainFrame: true,
          url: "http://localhost:5173/dashboard",
        });
      });

      evict(rerender, dockProps);
      expect(container.querySelector("webview")).toBeNull();
      reopen(rerender, dockProps);

      const remounted = getWebviewElement(container);
      expect(remounted).not.toBe(webview);
      expect(remounted.getAttribute("src")).toBe("http://localhost:5173/dashboard");
      act(() => {
        emitWebviewEvent(remounted, "did-navigate", { url: "http://localhost:5173/dashboard" });
      });
      expect(lastHistory()).toEqual({
        past: ["http://localhost:5173/"],
        present: "http://localhost:5173/dashboard",
        future: [],
      });

      // Once attached, the reopened guest's seed stays put as it navigates (#9940).
      act(() => {
        emitWebviewEvent(remounted, "dom-ready");
        emitWebviewEvent(remounted, "did-navigate-in-page", {
          isMainFrame: true,
          url: "http://localhost:5173/dashboard/users",
        });
      });
      expect(remounted.getAttribute("src")).toBe("http://localhost:5173/dashboard");
      expect(remounted.loadURL).not.toHaveBeenCalled();
    });

    it("keeps the pages ahead when it reopens after stepping back through saved history", () => {
      terminalStoreState.activeDockTerminalId = "browser-panel-1";
      const props: BrowserPaneProps = {
        ...dockProps,
        initialUrl: "http://localhost:5173/a",
        initialHistory: {
          past: ["http://localhost:5173/"],
          present: "http://localhost:5173/a",
          future: ["http://localhost:5173/b"],
        },
      };
      const { container, rerender } = render(<BrowserPane {...props} />);
      const webview = getWebviewElement(container);
      settle(webview);
      act(() => {
        window.dispatchEvent(
          new CustomEvent("daintree:browser-back", { detail: { id: "browser-panel-1" } })
        );
      });
      expect(webview.loadURL).toHaveBeenLastCalledWith("http://localhost:5173/");
      act(() => {
        emitWebviewEvent(webview, "did-navigate", { url: "http://localhost:5173/" });
      });

      evict(rerender, props);
      reopen(rerender, props);

      const remounted = getWebviewElement(container);
      expect(remounted.getAttribute("src")).toBe("http://localhost:5173/");
      act(() => {
        emitWebviewEvent(remounted, "did-navigate", { url: "http://localhost:5173/" });
      });
      expect(lastHistory()).toEqual({
        past: [],
        present: "http://localhost:5173/",
        future: ["http://localhost:5173/a", "http://localhost:5173/b"],
      });
    });

    it("opens a page asked for while evicted once, when it reopens", () => {
      terminalStoreState.activeDockTerminalId = "browser-panel-1";
      const { container, rerender } = render(<BrowserPane {...dockProps} />);
      settle(getWebviewElement(container));

      evict(rerender, dockProps);
      act(() => {
        window.dispatchEvent(
          new CustomEvent("daintree:browser-navigate", {
            detail: { id: "browser-panel-1", url: "http://localhost:5173/settings" },
          })
        );
      });
      reopen(rerender, dockProps);

      const remounted = getWebviewElement(container);
      expect(remounted.getAttribute("src")).toBe("http://localhost:5173/settings");
      settle(remounted);
      act(() => {
        emitWebviewEvent(remounted, "did-navigate", { url: "http://localhost:5173/settings" });
      });
      // Its first load already is the page: loading it again would be a second full load.
      expect(remounted.loadURL).not.toHaveBeenCalled();
      expect(lastHistory()).toEqual({
        past: ["http://localhost:5173/"],
        present: "http://localhost:5173/settings",
        future: [],
      });
    });
  });

  describe("history dropdown navigation (#9942)", () => {
    // The mock webview reports an already-loaded URL at mount, so BrowserPane
    // settles isWebviewReady/!isLoading immediately and fires its history-refresh
    // effect once. Stub getNavigationHistory BEFORE render so that mount-time
    // refresh captures the snapshot, then flush the async chain.
    async function renderWithSnapshot(snapshot: {
      entries: Array<{ index: number; url: string; title: string }>;
      activeIndex: number;
      canGoBack: boolean;
      canGoForward: boolean;
    }) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (window as any).electron.webview.getNavigationHistory.mockImplementation(() =>
        Promise.resolve(snapshot)
      );
      let result!: ReturnType<typeof render>;
      await act(async () => {
        result = render(<BrowserPane {...baseProps} />);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      return result;
    }

    function getOnGoToHistoryIndex(): (index: number) => Promise<void> {
      const props = browserToolbarPropsSpy.mock.calls.at(-1)![0] as Record<string, unknown>;
      return props.onGoToHistoryIndex as (index: number) => Promise<void>;
    }

    it("resolves the entry by its Chromium index field, not array position", async () => {
      // Sparse history: entries filtered upstream keep their original Chromium
      // .index (0,3,6). Positional lookup of index 3 would read entries[3]
      // (undefined) and no-op; find-by-field must resolve entries[1].
      await renderWithSnapshot({
        entries: [
          { index: 0, url: "http://localhost:5173/a", title: "A" },
          { index: 3, url: "http://localhost:5173/b", title: "B" },
          { index: 6, url: "http://localhost:5173/c", title: "C" },
        ],
        activeIndex: 6,
        canGoBack: true,
        canGoForward: false,
      });

      const goTo = getOnGoToHistoryIndex();
      await act(async () => {
        await goTo(3);
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const goToHistoryIndex = (window as any).electron.webview.goToHistoryIndex;
      expect(goToHistoryIndex).toHaveBeenCalledWith(42, 3);
    });

    it("does not navigate to a history entry whose URL fails normalization", async () => {
      const { container } = await renderWithSnapshot({
        entries: [
          { index: 0, url: "http://localhost:5173/a", title: "A" },
          { index: 1, url: "chrome://settings", title: "Settings" },
        ],
        activeIndex: 0,
        canGoBack: false,
        canGoForward: true,
      });

      const goTo = getOnGoToHistoryIndex();
      await act(async () => {
        await goTo(1);
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const goToHistoryIndex = (window as any).electron.webview.goToHistoryIndex;
      expect(goToHistoryIndex).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain("Allow");
    });

    it("requires host approval before navigating to an unapproved history entry", async () => {
      const { container } = await renderWithSnapshot({
        entries: [
          { index: 0, url: "http://localhost:5173/a", title: "A" },
          { index: 1, url: "https://example.com/page", title: "Example" },
        ],
        activeIndex: 0,
        canGoBack: false,
        canGoForward: true,
      });

      const goTo = getOnGoToHistoryIndex();
      await act(async () => {
        await goTo(1);
      });

      // Unapproved host: surface the approval prompt, do not navigate yet.
      expect(container.textContent).toContain("example.com");
      expect(container.textContent).toContain("Allow browser panel to load");
      expect(container.textContent).toContain("Applies to every Browser panel in this project");
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const goToHistoryIndex = (window as any).electron.webview.goToHistoryIndex;
      expect(goToHistoryIndex).not.toHaveBeenCalled();
    });
  });

  it("renders drag protection overlay and hides webview when isDragging is true", () => {
    useIsDraggingMock.mockReturnValue(true);
    const { container } = render(<BrowserPane {...baseProps} />);

    const overlay = container.querySelector(".z-10.bg-transparent");
    expect(overlay).not.toBeNull();

    const webview = container.querySelector("webview");
    expect(webview?.className).toContain("invisible");
    expect(webview?.className).toContain("pointer-events-none");
  });

  it("does not render drag protection overlay when isDragging is false", () => {
    useIsDraggingMock.mockReturnValue(false);
    const { container } = render(<BrowserPane {...baseProps} />);

    const overlay = container.querySelector(".z-10.bg-transparent");
    expect(overlay).toBeNull();

    const webview = container.querySelector("webview");
    expect(webview?.className).not.toContain("invisible");
    expect(webview?.className).not.toContain("pointer-events-none");
  });

  describe("blocked navigation banner", () => {
    function getNavigationBlockedCallback(): (payload: {
      panelId: string;
      url: string;
      canOpenExternal: boolean;
    }) => void {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const mock = (window as any).electron.webview.onNavigationBlocked;
      const lastCall = mock.mock.calls[mock.mock.calls.length - 1];
      return lastCall[0];
    }

    it("ignores events for different panelId", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const callback = getNavigationBlockedCallback();

      act(() => {
        callback({ panelId: "other-panel", url: "https://evil.com", canOpenExternal: true });
        vi.advanceTimersByTime(150);
      });

      expect(container.textContent).not.toContain("evil.com");
    });

    it("shows only the last URL when multiple events fire within 150ms", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const callback = getNavigationBlockedCallback();

      act(() => {
        callback({
          panelId: "browser-panel-1",
          url: "https://first.com/step1",
          canOpenExternal: true,
        });
        callback({
          panelId: "browser-panel-1",
          url: "https://second.com/step2",
          canOpenExternal: true,
        });
        callback({
          panelId: "browser-panel-1",
          url: "https://final.com/done",
          canOpenExternal: true,
        });
        vi.advanceTimersByTime(150);
      });

      expect(container.textContent).toContain("final.com");
      expect(container.textContent).not.toContain("first.com");
      expect(container.textContent).not.toContain("second.com");
    });

    it("dismiss button clears the banner", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const callback = getNavigationBlockedCallback();

      act(() => {
        callback({
          panelId: "browser-panel-1",
          url: "https://example.com",
          canOpenExternal: true,
        });
        vi.advanceTimersByTime(150);
      });

      const dismissButton = container.querySelector('[aria-label="Dismiss navigation notice"]');
      expect(dismissButton).not.toBeNull();

      act(() => {
        dismissButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });

      expect(container.textContent).not.toContain("example.com");
    });

    it("Open in external browser dispatches browser.openExternal with blocked URL", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const callback = getNavigationBlockedCallback();

      act(() => {
        callback({
          panelId: "browser-panel-1",
          url: "https://oauth.provider.com/auth",
          canOpenExternal: true,
        });
        vi.advanceTimersByTime(150);
      });

      const openButton = Array.from(container.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Open in external browser")
      );
      expect(openButton).toBeDefined();

      act(() => {
        openButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });

      expect(actionDispatchMock).toHaveBeenCalledWith(
        "browser.openExternal",
        { terminalId: "browser-panel-1", url: "https://oauth.provider.com/auth" },
        { source: "user" }
      );
    });

    // #11114: dispatch() resolves {ok:false} rather than rejecting, so the old
    // handler cleared the notice unconditionally — destroying the user's only
    // route to the blocked URL whenever the external open actually failed.
    describe("failed external open (#11114)", () => {
      const OPEN_FAILED = {
        ok: false,
        error: { code: "EXECUTION_ERROR", message: "xdg-open exited with code 3" },
      };

      function blockNavigation(container: HTMLElement, url: string) {
        const callback = getNavigationBlockedCallback();
        act(() => {
          callback({ panelId: "browser-panel-1", url, canOpenExternal: true });
          vi.advanceTimersByTime(150);
        });
        return container;
      }

      function findButton(container: HTMLElement, text: string) {
        return Array.from(container.querySelectorAll("button")).find((b) =>
          b.textContent?.includes(text)
        );
      }

      it("copies the blocked address, as the dev preview's notice does", async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (window as any).electron.clipboard.writeText = writeText;
        const { container } = render(<BrowserPane {...baseProps} />);
        blockNavigation(container, "https://docs.example.com/guide");

        await act(async () => {
          findButton(container, "Copy URL")!.dispatchEvent(
            new MouseEvent("click", { bubbles: true })
          );
        });

        expect(writeText).toHaveBeenCalledWith("https://docs.example.com/guide");
        expect(findButton(container, "Copied")).toBeDefined();
        act(() => {
          vi.advanceTimersByTime(2000);
        });
        expect(findButton(container, "Copy URL")).toBeDefined();
      });

      // Deferred on purpose: the old code cleared the notice synchronously, so a
      // test that only checks the end state would pass on the pre-fix build. The
      // load-bearing assertion is that the notice SURVIVES until the result lands.
      it("holds the notice open until the external open resolves, then clears it", async () => {
        let resolveOpen: (value: unknown) => void = () => {};
        actionDispatchMock.mockReturnValue(
          new Promise((resolve) => {
            resolveOpen = resolve;
          })
        );
        const { container } = render(<BrowserPane {...baseProps} />);
        blockNavigation(container, "https://oauth.provider.com/auth");

        act(() => {
          findButton(container, "Open in external browser")!.dispatchEvent(
            new MouseEvent("click", { bubbles: true })
          );
        });

        // Still pending: the notice must not be torn down before we know the outcome.
        expect(container.textContent).toContain("oauth.provider.com");
        expect(findButton(container, "Opening…")?.getAttribute("aria-disabled")).toBe("true");

        await act(async () => {
          resolveOpen({ ok: true, result: undefined });
        });

        expect(container.textContent).not.toContain("oauth.provider.com");
      });

      it("keeps the notice and surfaces the reason when the external open fails", async () => {
        actionDispatchMock.mockResolvedValue(OPEN_FAILED);
        const { container } = render(<BrowserPane {...baseProps} />);
        blockNavigation(container, "https://oauth.provider.com/auth");

        await act(async () => {
          findButton(container, "Open in external browser")!.dispatchEvent(
            new MouseEvent("click", { bubbles: true })
          );
        });

        // The failure reason reaches the user, the blocked host is still named,
        // and the recovery route survives.
        expect(container.textContent).toContain(OPEN_FAILED.error.message);
        expect(container.textContent).toContain("oauth.provider.com");
        expect(findButton(container, "Retry")).toBeDefined();
        // Tier 3 is pane-local: no redundant global toast.
        expect(notifyMock).not.toHaveBeenCalled();
      });

      it("does not auto-dismiss a failed notice after the 10s blocked-notice timeout", async () => {
        actionDispatchMock.mockResolvedValue(OPEN_FAILED);
        const { container } = render(<BrowserPane {...baseProps} />);
        blockNavigation(container, "https://oauth.provider.com/auth");

        await act(async () => {
          findButton(container, "Open in external browser")!.dispatchEvent(
            new MouseEvent("click", { bubbles: true })
          );
        });

        act(() => {
          vi.advanceTimersByTime(20_000);
        });

        // The auto-dismiss timer only owns the untouched notice — otherwise the
        // error banner would silently delete itself and take the recovery with it.
        expect(container.textContent).toContain(OPEN_FAILED.error.message);
        expect(findButton(container, "Retry")).toBeDefined();
      });

      // The auto-dismiss timer is armed while the notice is "blocked". Its callback
      // can still be picked up by the event loop after the user clicks — cleanup
      // can't cancel a callback already in flight — so the callback itself has to
      // re-check ownership. Otherwise it nulls the notice mid-attempt and the
      // failure below has nothing left to attach to.
      it("does not let a queued auto-dismiss timer destroy a notice that is mid-attempt", async () => {
        let resolveOpen: (value: unknown) => void = () => {};
        actionDispatchMock.mockReturnValue(
          new Promise((resolve) => {
            resolveOpen = resolve;
          })
        );
        const { container } = render(<BrowserPane {...baseProps} />);
        blockNavigation(container, "https://oauth.provider.com/auth");

        act(() => {
          findButton(container, "Open in external browser")!.dispatchEvent(
            new MouseEvent("click", { bubbles: true })
          );
          // Fires the timer armed by the "blocked" render, in the same batch.
          vi.advanceTimersByTime(10_000);
        });

        await act(async () => {
          resolveOpen(OPEN_FAILED);
        });

        expect(container.textContent).toContain(OPEN_FAILED.error.message);
        expect(findButton(container, "Retry")).toBeDefined();
      });

      it("retries the same URL from the error banner and clears the notice once it succeeds", async () => {
        actionDispatchMock.mockResolvedValue(OPEN_FAILED);
        const { container } = render(<BrowserPane {...baseProps} />);
        blockNavigation(container, "https://oauth.provider.com/auth");

        await act(async () => {
          findButton(container, "Open in external browser")!.dispatchEvent(
            new MouseEvent("click", { bubbles: true })
          );
        });

        actionDispatchMock.mockResolvedValue({ ok: true, result: undefined });
        await act(async () => {
          findButton(container, "Retry")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        expect(actionDispatchMock).toHaveBeenLastCalledWith(
          "browser.openExternal",
          { terminalId: "browser-panel-1", url: "https://oauth.provider.com/auth" },
          { source: "user" }
        );
        expect(container.textContent).not.toContain("oauth.provider.com");
      });

      it("does not let a superseded notice's failure overwrite a newer blocked navigation", async () => {
        let resolveOpen: (value: unknown) => void = () => {};
        actionDispatchMock.mockReturnValue(
          new Promise((resolve) => {
            resolveOpen = resolve;
          })
        );
        const { container } = render(<BrowserPane {...baseProps} />);
        blockNavigation(container, "https://first.com/auth");

        act(() => {
          findButton(container, "Open in external browser")!.dispatchEvent(
            new MouseEvent("click", { bubbles: true })
          );
        });

        // The first notice is still alive and mid-attempt (the old code had
        // already destroyed it here, which is what made its result harmless).
        expect(container.textContent).toContain("first.com");

        // A second navigation is blocked while the first open is still in flight.
        blockNavigation(container, "https://second.com/auth");

        await act(async () => {
          resolveOpen(OPEN_FAILED);
        });

        // The stale failure belongs to first.com's notice, which no longer exists.
        expect(container.textContent).toContain("second.com");
        expect(container.textContent).not.toContain(OPEN_FAILED.error.message);
      });
    });

    it("closes this panel when onCloseShortcut fires for it, and ignores other panels (#10859)", () => {
      render(<BrowserPane {...baseProps} />);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const mock = (window as any).electron.webview.onCloseShortcut;
      const closeCb = mock.mock.calls[mock.mock.calls.length - 1][0] as (payload: {
        panelId: string;
      }) => void;

      // A shortcut targeting a different panel must not close this one
      act(() => {
        closeCb({ panelId: "some-other-panel" });
      });
      expect(actionDispatchMock).not.toHaveBeenCalledWith(
        "terminal.close",
        expect.anything(),
        expect.anything()
      );

      // A shortcut targeting this panel closes exactly this panel by id
      act(() => {
        closeCb({ panelId: "browser-panel-1" });
      });
      expect(actionDispatchMock).toHaveBeenCalledWith(
        "terminal.close",
        { terminalId: "browser-panel-1" },
        { source: "keybinding" }
      );
    });

    it("clears banner on did-navigate", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);
      const callback = getNavigationBlockedCallback();

      act(() => {
        callback({
          panelId: "browser-panel-1",
          url: "https://blocked.com",
          canOpenExternal: true,
        });
        vi.advanceTimersByTime(150);
      });

      expect(container.textContent).toContain("blocked.com");

      act(() => {
        emitWebviewEvent(webview, "did-navigate", { url: "http://localhost:5173/new" });
      });

      expect(container.textContent).not.toContain("blocked.com");
    });
  });

  describe("screenshot capture via IPC", () => {
    it("calls clipboard.writeImage with Uint8Array after dom-ready", async () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      act(() => {
        emitWebviewEvent(webview, "dom-ready");
      });

      await act(async () => {
        window.dispatchEvent(
          new CustomEvent("daintree:browser-capture-screenshot", {
            detail: { id: "browser-panel-1" },
          })
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const mock = (window as any).electron.clipboard.writeImage;
      expect(mock).toHaveBeenCalledTimes(1);
      const arg = mock.mock.calls[0][0];
      expect(arg).toBeInstanceOf(Uint8Array);
    });

    it("does not call writeImage when webview is not ready", async () => {
      const { container } = render(<BrowserPane {...baseProps} initialUrl="about:blank" />);
      const webview = getWebviewElement(container);
      webview.getURL.mockReturnValue("about:blank");

      await act(async () => {
        window.dispatchEvent(
          new CustomEvent("daintree:browser-capture-screenshot", {
            detail: { id: "browser-panel-1" },
          })
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const mock = (window as any).electron.clipboard.writeImage;
      expect(mock).not.toHaveBeenCalled();
    });
  });

  describe("screenshot capture via toolbar prop", () => {
    const getToolbarCapture = () => {
      const props = browserToolbarPropsSpy.mock.calls.at(-1)?.[0] as {
        onCaptureScreenshot: () => Promise<boolean>;
      };
      return props.onCaptureScreenshot;
    };

    it("resolves true after a successful capture and clipboard write", async () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      act(() => {
        emitWebviewEvent(webview, "dom-ready");
      });

      let result: boolean | undefined;
      await act(async () => {
        result = await getToolbarCapture()();
      });

      expect(result).toBe(true);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((window as any).electron.clipboard.writeImage).toHaveBeenCalledTimes(1);
    });

    it("resolves false and notifies when the clipboard write fails", async () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      act(() => {
        emitWebviewEvent(webview, "dom-ready");
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (window as any).electron.clipboard.writeImage.mockRejectedValueOnce(
        new Error("clipboard unavailable")
      );

      let result: boolean | undefined;
      await act(async () => {
        result = await getToolbarCapture()();
      });

      expect(result).toBe(false);
      expect(notifyMock).toHaveBeenCalledWith(
        expect.objectContaining({ type: "error", title: "Screenshot failed" })
      );
    });

    it("resolves false without notifying when the URL is about:blank", async () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      act(() => {
        emitWebviewEvent(webview, "dom-ready");
      });

      webview.getURL.mockReturnValue("about:blank");

      let result: boolean | undefined;
      await act(async () => {
        result = await getToolbarCapture()();
      });

      expect(result).toBe(false);
      expect(notifyMock).not.toHaveBeenCalled();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((window as any).electron.clipboard.writeImage).not.toHaveBeenCalled();
    });

    it("resolves false and notifies when capturePage rejects", async () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      act(() => {
        emitWebviewEvent(webview, "dom-ready");
      });

      webview.capturePage.mockRejectedValueOnce(new Error("capture failed"));

      let result: boolean | undefined;
      await act(async () => {
        result = await getToolbarCapture()();
      });

      expect(result).toBe(false);
      expect(notifyMock).toHaveBeenCalledWith(
        expect.objectContaining({ type: "error", title: "Screenshot failed" })
      );
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((window as any).electron.clipboard.writeImage).not.toHaveBeenCalled();
    });

    it("resolves false for a second capture while the first is still in flight", async () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      act(() => {
        emitWebviewEvent(webview, "dom-ready");
      });

      let resolveCapture: (value: { toPNG: () => Uint8Array }) => void;
      webview.capturePage.mockReturnValueOnce(
        new Promise((resolve) => {
          resolveCapture = resolve;
        })
      );

      let first: Promise<boolean>;
      let second: boolean | undefined;
      await act(async () => {
        first = getToolbarCapture()();
        second = await getToolbarCapture()();
        resolveCapture!({ toPNG: () => new Uint8Array([0x89]) });
        await first;
      });

      expect(second).toBe(false);
      await expect(first!).resolves.toBe(true);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((window as any).electron.clipboard.writeImage).toHaveBeenCalledTimes(1);
    });
  });

  describe("stale URL detection on initial load", () => {
    it("shows stale URL message on ERR_CONNECTION_REFUSED during initial restored load", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      act(() => {
        emitWebviewEvent(webview, "did-fail-load", {
          errorCode: -102,
          errorDescription: "ERR_CONNECTION_REFUSED",
          isMainFrame: true,
          validatedURL: "http://localhost:5173/",
        });
      });

      expect(container.textContent).toContain("The saved URL is no longer reachable");
      expect(container.textContent).toContain("server may have moved to a different port");
    });

    it("shows generic error on ERR_CONNECTION_REFUSED after user navigates", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      // Simulate successful first load
      act(() => {
        emitWebviewEvent(webview, "dom-ready");
      });

      // Then a subsequent connection refused
      act(() => {
        emitWebviewEvent(webview, "did-fail-load", {
          errorCode: -102,
          errorDescription: "ERR_CONNECTION_REFUSED",
          isMainFrame: true,
          validatedURL: "http://localhost:5173/other",
        });
      });

      expect(container.textContent).not.toContain("The saved URL is no longer reachable");
      expect(container.textContent).toContain("ERR_CONNECTION_REFUSED");
    });

    it("shows generic error when user types a bad URL before first success", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      // User navigates before any dom-ready fires
      act(() => {
        window.dispatchEvent(
          new CustomEvent("daintree:browser-navigate", {
            detail: { id: "browser-panel-1", url: "http://localhost:9999" },
          })
        );
      });

      act(() => {
        emitWebviewEvent(webview, "did-fail-load", {
          errorCode: -102,
          errorDescription: "ERR_CONNECTION_REFUSED",
          isMainFrame: true,
          validatedURL: "http://localhost:9999/",
        });
      });

      // Should show generic error since the user actively navigated
      expect(container.textContent).not.toContain("The saved URL is no longer reachable");
      expect(container.textContent).toContain("ERR_CONNECTION_REFUSED");
    });
  });

  describe("slow-load and timeout escalation", () => {
    it("shows the slow-load hint and Cancel once the load outlasts the first hint threshold", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      act(() => {
        webview.setMockLoading(true);
        emitWebviewEvent(webview, "did-start-loading");
      });

      // The overlay mounts past the Doherty gate; its hint ladder starts then.
      act(() => {
        vi.advanceTimersByTime(UI_DOHERTY_THRESHOLD);
      });
      act(() => {
        vi.advanceTimersByTime(SKELETON_HINT_FIRST_THRESHOLD_MS - 1);
      });
      const cancel = () =>
        Array.from(container.querySelectorAll("button")).find((b) =>
          b.textContent?.includes("Cancel")
        );
      expect(cancel()).toBeUndefined();

      act(() => {
        vi.advanceTimersByTime(1);
      });

      expect(cancel()).toBeDefined();
    });

    it("starts the slow-load hint from zero when a new load replaces the stalled one", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);
      const cancel = () =>
        Array.from(container.querySelectorAll("button")).find((b) =>
          b.textContent?.includes("Cancel")
        );

      act(() => {
        webview.setMockLoading(true);
        emitWebviewEvent(webview, "did-start-loading");
      });
      act(() => {
        vi.advanceTimersByTime(UI_DOHERTY_THRESHOLD);
      });
      act(() => {
        vi.advanceTimersByTime(SKELETON_HINT_FIRST_THRESHOLD_MS);
      });
      expect(cancel()).toBeDefined();

      // An auto-reload lands its start in the same render the old load ended in.
      act(() => {
        emitWebviewEvent(webview, "did-stop-loading");
        emitWebviewEvent(webview, "did-start-loading");
      });
      expect(cancel()).toBeUndefined();
    });

    it("Cancel stops the webview and shows cancelled error", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      act(() => {
        webview.setMockLoading(true);
        emitWebviewEvent(webview, "did-start-loading");
      });

      act(() => {
        vi.advanceTimersByTime(UI_DOHERTY_THRESHOLD);
      });
      act(() => {
        vi.advanceTimersByTime(SKELETON_HINT_FIRST_THRESHOLD_MS);
      });

      const cancelButton = Array.from(container.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Cancel")
      );
      expect(cancelButton).toBeDefined();

      act(() => {
        cancelButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });

      expect(webview.stop).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain("Loading stopped");
      expect(container.textContent).toContain("Reload");
    });

    it("timeout error overlay shows Retry and Open External buttons", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      act(() => {
        webview.setMockLoading(true);
        emitWebviewEvent(webview, "did-start-loading");
      });

      act(() => {
        vi.advanceTimersByTime(30000);
      });

      expect(container.textContent).toContain("Retry");
      expect(container.textContent).toContain("Open in external browser");
    });

    it("Retry from timeout clears error and loads current URL", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      act(() => {
        webview.setMockLoading(true);
        emitWebviewEvent(webview, "did-start-loading");
      });

      act(() => {
        vi.advanceTimersByTime(30000);
      });

      webview.stop.mockClear();

      const retryButton = Array.from(container.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Retry")
      );
      expect(retryButton).toBeDefined();

      act(() => {
        retryButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });

      expect(webview.loadURL).toHaveBeenCalledWith("http://localhost:5173/");
    });

    it("shows DNS failure message with hostname for -105", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      act(() => {
        emitWebviewEvent(webview, "did-fail-load", {
          errorCode: -105,
          errorDescription: "ERR_NAME_NOT_RESOLVED",
          isMainFrame: true,
          validatedURL: "http://nonexistent.example.com/page",
        });
      });

      expect(container.textContent).toContain("Couldn't resolve");
      expect(container.textContent).toContain("nonexistent.example.com");
    });

    it("shows no-internet message for -106", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      act(() => {
        emitWebviewEvent(webview, "did-fail-load", {
          errorCode: -106,
          errorDescription: "ERR_INTERNET_DISCONNECTED",
          isMainFrame: true,
          validatedURL: "http://localhost:5173/",
        });
      });

      expect(container.textContent).toContain("No internet connection");
    });

    it("shows certificate error overlay for ERR_CERT_AUTHORITY_INVALID (-202)", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      act(() => {
        emitWebviewEvent(webview, "did-fail-load", {
          errorCode: -202,
          errorDescription: "ERR_CERT_AUTHORITY_INVALID",
          isMainFrame: true,
          validatedURL: "https://localhost:8443/",
        });
      });

      expect(container.textContent).toContain("Certificate error");
      expect(container.textContent).toContain("certificate couldn't be verified");
      expect(container.textContent).toContain("mkcert -install");
    });

    it("shows SSL/TLS handshake message for ERR_SSL_PROTOCOL_ERROR (-107)", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      act(() => {
        emitWebviewEvent(webview, "did-fail-load", {
          errorCode: -107,
          errorDescription: "ERR_SSL_PROTOCOL_ERROR",
          isMainFrame: true,
          validatedURL: "https://localhost:8443/",
        });
      });

      expect(container.textContent).toContain("Certificate error");
      expect(container.textContent).toContain("SSL/TLS handshake failed");
      // -107 is also raised on protocol mismatch — the mkcert hint is wrong here.
      expect(container.textContent).not.toContain("mkcert");
    });

    it("surfaces ERR_FILE_NOT_FOUND (-6) instead of silently swallowing it", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      act(() => {
        emitWebviewEvent(webview, "did-fail-load", {
          errorCode: -6,
          errorDescription: "ERR_FILE_NOT_FOUND",
          isMainFrame: true,
          validatedURL: "http://localhost:5173/missing",
        });
      });

      expect(container.textContent).toContain("Unable to display page");
      expect(container.textContent).toContain("ERR_FILE_NOT_FOUND");
    });

    it("ignores sub-frame failures", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      act(() => {
        emitWebviewEvent(webview, "did-fail-load", {
          errorCode: -105,
          errorDescription: "ERR_NAME_NOT_RESOLVED",
          isMainFrame: false,
          validatedURL: "http://tracker.example.test/pixel.gif",
        });
      });

      expect(container.textContent).not.toContain("Unable to display page");
      expect(container.textContent).not.toContain("Couldn't resolve");
    });

    it("does not disarm main-frame timeout when a sub-frame fails", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      act(() => {
        webview.setMockLoading(true);
        emitWebviewEvent(webview, "did-start-loading");
      });

      // Sub-frame (e.g. tracker pixel) fails mid-load — must not clear the main-frame timer.
      act(() => {
        emitWebviewEvent(webview, "did-fail-load", {
          errorCode: -105,
          errorDescription: "ERR_NAME_NOT_RESOLVED",
          isMainFrame: false,
          validatedURL: "http://tracker.example.test/pixel.gif",
        });
      });

      act(() => {
        vi.advanceTimersByTime(30000);
      });

      expect(webview.stop).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain("Page load timed out");
    });

    it("stale ERR_ABORTED from a superseded navigation does not disarm new timers", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      // First navigation starts and arms timers.
      act(() => {
        webview.setMockLoading(true);
        emitWebviewEvent(webview, "did-start-loading");
      });

      // Second navigation supersedes the first — fresh timers armed.
      act(() => {
        emitWebviewEvent(webview, "did-start-loading");
      });

      // The first navigation's superseded did-fail-load (ERR_ABORTED, -3) arrives late.
      act(() => {
        emitWebviewEvent(webview, "did-fail-load", {
          errorCode: -3,
          errorDescription: "ERR_ABORTED",
          isMainFrame: true,
          validatedURL: "http://localhost:5173/old",
        });
      });

      act(() => {
        vi.advanceTimersByTime(30000);
      });

      expect(webview.stop).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain("Page load timed out");
    });

    it("shows connection-timeout message when validatedURL is empty", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      act(() => {
        emitWebviewEvent(webview, "did-fail-load", {
          errorCode: -118,
          errorDescription: "ERR_CONNECTION_TIMED_OUT",
          isMainFrame: true,
          validatedURL: "",
        });
      });

      expect(container.textContent).toContain("Connection failed");
      expect(container.textContent).toContain("timed out");
      expect(container.textContent).not.toContain("Unable to display page");
    });
  });

  describe("accessibility markers", () => {
    function getNavigationBlockedCallback(): (payload: {
      panelId: string;
      url: string;
      canOpenExternal: boolean;
    }) => void {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const mock = (window as any).electron.webview.onNavigationBlocked;
      const lastCall = mock.mock.calls[mock.mock.calls.length - 1];
      return lastCall[0];
    }

    it("blocked-navigation banner has polite live region and distinct dismiss label", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const callback = getNavigationBlockedCallback();

      act(() => {
        callback({
          panelId: "browser-panel-1",
          url: "https://oauth.example.com/auth",
          canOpenExternal: true,
        });
        vi.advanceTimersByTime(150);
      });

      const banner = container.querySelector('[aria-live="polite"]');
      expect(banner).not.toBeNull();
      expect(banner?.getAttribute("aria-atomic")).toBe("true");
      expect(banner?.textContent).toContain("oauth.example.com");

      const dismiss = container.querySelector('[aria-label="Dismiss navigation notice"]');
      expect(dismiss).not.toBeNull();
      expect(container.querySelector('[aria-label="Dismiss"]')).toBeNull();
    });

    it("load-error overlay has role=alert", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      act(() => {
        emitWebviewEvent(webview, "did-fail-load", {
          errorCode: -105,
          errorDescription: "Name not resolved",
          isMainFrame: true,
          validatedURL: "http://nonexistent.example.com/",
        });
      });

      const alert = container.querySelector('[role="alert"]');
      expect(alert).not.toBeNull();
      expect(alert?.textContent).toContain("Couldn't resolve");
    });
  });

  describe("crash and unresponsive recovery (#9212)", () => {
    function emitRenderProcessGone(
      webview: MockWebviewElement,
      reason: string,
      exitCode = 1
    ): void {
      emitWebviewEvent(webview, "render-process-gone", {
        details: { reason, exitCode },
      });
    }

    function getUnresponsiveCallback(): (payload: { panelId: string }) => void {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const mock = (window as any).electron.webview.onUnresponsive;
      const lastCall = mock.mock.calls[mock.mock.calls.length - 1];
      return lastCall[0];
    }

    function getResponsiveCallback(): (payload: { panelId: string }) => void {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const mock = (window as any).electron.webview.onResponsive;
      const lastCall = mock.mock.calls[mock.mock.calls.length - 1];
      return lastCall[0];
    }

    it("auto-reloads silently on the first crash within 60s and surfaces the banner", () => {
      // The auto-reload runs in the background to recover from a one-off crash,
      // and the banner stays up so the user has explicit recovery if the reload
      // does not succeed. A second crash within the window stops auto-reloading
      // (see next test) to avoid a reload loop.
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      act(() => {
        emitRenderProcessGone(webview, "crashed");
      });

      expect(webview.reload).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain("Page process crashed");
    });

    it("does not auto-reload on a second crash within the 60s window", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      act(() => {
        emitRenderProcessGone(webview, "crashed");
      });
      act(() => {
        emitRenderProcessGone(webview, "oom", 9);
      });

      expect(webview.reload).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain("Page process crashed");
      expect(container.textContent).toContain("Reason: oom (exit code 9)");
    });

    it("emits a durable high-priority notification on the second crash within 60s (#9964)", () => {
      // A crash loop in a background pane is otherwise silent — the in-flow
      // banner is only visible when the pane is. Mirrors DevPreviewPane.
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      act(() => {
        emitRenderProcessGone(webview, "crashed");
      });
      act(() => {
        emitRenderProcessGone(webview, "oom", 9);
      });

      expect(notifyMock).toHaveBeenCalledTimes(1);
      expect(notifyMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "error",
          title: "Page crashed repeatedly",
          message: expect.stringContaining("oom"),
          priority: "high",
          duration: 0,
          supersedeKey: "browser-pane-crash-loop:browser-panel-1",
          correlationId: "browser-panel-1",
          context: expect.objectContaining({
            eventKind: "recovery",
            panelId: "browser-panel-1",
          }),
        })
      );
    });

    it("surfaces the banner on OS-pressure memory-eviction (no Daintree eviction in flight)", () => {
      // Chromium reports `memory-eviction` for two distinct paths:
      //   (1) Daintree's own about:blank src swap from useWebviewEviction
      //       (gated by evictingRef.current and handled by the eviction
      //       placeholder).
      //   (2) The OS killing the renderer under system memory pressure on a
      //       visible panel. In path (2) evictingRef stays false and the
      //       eviction placeholder never renders — the pane would go blank
      //       silently without a crash banner. #9212.
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      act(() => {
        emitRenderProcessGone(webview, "memory-eviction");
      });

      expect(webview.reload).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain("Page process crashed");
    });

    it("ignores clean-exit reason — intentional renderer shutdown", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      act(() => {
        emitRenderProcessGone(webview, "clean-exit", 0);
        emitRenderProcessGone(webview, "clean-exit", 0);
      });

      expect(webview.reload).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain("Page process crashed");
    });

    it("shows the unresponsive banner when WEBVIEW_UNRESPONSIVE fires for this panel", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const onUnresponsive = getUnresponsiveCallback();

      act(() => {
        onUnresponsive({ panelId: "browser-panel-1" });
      });

      expect(container.textContent).toContain("Page not responding");
    });

    it("ignores WEBVIEW_UNRESPONSIVE for a different panel", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const onUnresponsive = getUnresponsiveCallback();

      act(() => {
        onUnresponsive({ panelId: "some-other-panel" });
      });

      expect(container.textContent).not.toContain("Page not responding");
    });

    it("auto-clears the unresponsive banner when WEBVIEW_RESPONSIVE fires", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const onUnresponsive = getUnresponsiveCallback();
      const onResponsive = getResponsiveCallback();

      act(() => {
        onUnresponsive({ panelId: "browser-panel-1" });
      });
      expect(container.textContent).toContain("Page not responding");

      act(() => {
        onResponsive({ panelId: "browser-panel-1" });
      });
      expect(container.textContent).not.toContain("Page not responding");
    });

    it("does not downgrade a crashed banner when a stale responsive event fires", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);
      const onResponsive = getResponsiveCallback();

      act(() => {
        emitRenderProcessGone(webview, "crashed");
        emitRenderProcessGone(webview, "crashed");
      });
      expect(container.textContent).toContain("Page process crashed");

      act(() => {
        onResponsive({ panelId: "browser-panel-1" });
      });
      expect(container.textContent).toContain("Page process crashed");
    });

    it("does not let a stale unresponsive event replace a crashed banner", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);
      const onUnresponsive = getUnresponsiveCallback();

      act(() => {
        emitRenderProcessGone(webview, "crashed");
      });
      expect(container.textContent).toContain("Page process crashed");

      act(() => {
        onUnresponsive({ panelId: "browser-panel-1" });
      });
      expect(container.textContent).toContain("Page process crashed");
      expect(container.textContent).not.toContain("Page not responding");
    });

    it("clears stuck-load timer so a load timeout does not replace the crash banner", () => {
      // The load-error overlay is rendered as absolute z-30 over the entire
      // pane — without clearing the slow-load timer on crash, a pending 30s
      // timeout would fire after the crash and stack a "Page load timed out"
      // overlay on top of the in-flow crash banner, hiding it entirely.
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      act(() => {
        webview.setMockLoading(true);
        emitWebviewEvent(webview, "did-start-loading");
      });
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      act(() => {
        emitRenderProcessGone(webview, "crashed");
      });
      act(() => {
        vi.advanceTimersByTime(30_000);
      });

      expect(webview.stop).not.toHaveBeenCalled();
      expect(container.textContent).toContain("Page process crashed");
      expect(container.textContent).not.toContain("Page load timed out");
    });

    it("auto-reloads again on a crash that lands just outside the 60s window", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      act(() => {
        emitRenderProcessGone(webview, "crashed");
      });
      act(() => {
        vi.advanceTimersByTime(60_001);
      });
      act(() => {
        emitRenderProcessGone(webview, "crashed");
      });

      expect(webview.reload).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain("Page process crashed");
    });

    it("does not auto-reload on a crash just inside the 60s window", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      act(() => {
        emitRenderProcessGone(webview, "crashed");
      });
      act(() => {
        vi.advanceTimersByTime(59_999);
      });
      act(() => {
        emitRenderProcessGone(webview, "crashed");
      });

      expect(webview.reload).toHaveBeenCalledTimes(1);
      expect(container.textContent).toContain("Page process crashed");
    });
  });

  describe("src binding regression (#9940)", () => {
    it("loads the latest navigation requested before the guest is ready", () => {
      webviewInitiallyLoading = true;
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      act(() => {
        for (const url of ["http://localhost:5173/first", "http://localhost:5173/latest"]) {
          window.dispatchEvent(
            new CustomEvent("daintree:browser-navigate", {
              detail: { id: "browser-panel-1", url },
            })
          );
        }
      });
      expect(webview.loadURL).not.toHaveBeenCalled();

      act(() => {
        emitWebviewEvent(webview, "dom-ready");
      });
      expect(webview.loadURL).toHaveBeenCalledExactlyOnceWith("http://localhost:5173/latest");
    });

    it("does not re-bind src or re-load after an in-page guest navigation", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      // A guest SPA navigation (pushState) is reported via did-navigate-in-page.
      // The resulting history update must NOT feed back into the src attribute
      // (which Electron's SrcAttribute observer would turn into a full reload).
      webview.loadURL.mockClear();
      const setAttributeSpy = vi.spyOn(webview, "setAttribute");

      act(() => {
        emitWebviewEvent(webview, "did-navigate-in-page", {
          url: "http://localhost:5173/spa/route",
          isMainFrame: true,
        });
      });

      expect(webview.loadURL).not.toHaveBeenCalled();
      expect(setAttributeSpy.mock.calls.filter(([name]) => name === "src")).toHaveLength(0);
      expect(webview.getAttribute("src")).toBe("http://localhost:5173/");
    });

    it("does not re-bind src or re-load after a full guest navigation", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);

      webview.loadURL.mockClear();
      const setAttributeSpy = vi.spyOn(webview, "setAttribute");

      act(() => {
        emitWebviewEvent(webview, "did-navigate", {
          url: "http://localhost:5173/page-2",
        });
      });

      expect(webview.loadURL).not.toHaveBeenCalled();
      expect(setAttributeSpy.mock.calls.filter(([name]) => name === "src")).toHaveLength(0);
      expect(webview.getAttribute("src")).toBe("http://localhost:5173/");
    });

    it("re-seeds src to the current URL when a partition change remounts the webview", () => {
      const { container, rerender } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);
      expect(webview.getAttribute("src")).toBe("http://localhost:5173/");

      // Guest navigates to a new route.
      act(() => {
        emitWebviewEvent(webview, "did-navigate", { url: "http://localhost:5173/dashboard" });
      });

      // The project id resolves to a different value, changing webviewPartition,
      // which remounts the <webview> via its key. The fresh element must seed to
      // the URL the user is currently on — not the URL captured at mount (#9940).
      useProjectStoreMock.mockImplementation(
        (selector: (state: { currentProject: { id: string } | null }) => unknown) =>
          selector({ currentProject: { id: "other-project" } })
      );

      act(() => {
        rerender(<BrowserPane {...baseProps} />);
      });

      const remountedWebview = getWebviewElement(container);
      expect(remountedWebview.getAttribute("src")).toBe("http://localhost:5173/dashboard");
    });
  });

  // #9941: BrowserPane must wire `validateUrl` into the toolbar so the address bar
  // honors the extended host policy (allowedHosts defaults to [] here, i.e. LAN/
  // reserved-TLD hosts are implicitly allowed). Removing the prop regresses this —
  // the toolbar would fall back to strict localhost-only validation.
  describe("address bar host policy (#9941)", () => {
    it("passes an extended-policy validateUrl that accepts LAN hosts", () => {
      render(<BrowserPane {...baseProps} />);
      expect(browserToolbarPropsSpy).toHaveBeenCalled();
      const props = browserToolbarPropsSpy.mock.calls.at(-1)![0] as Record<string, unknown>;
      const validateUrl = props.validateUrl as
        | ((url: string) => { url?: string; error?: string })
        | undefined;

      expect(typeof validateUrl).toBe("function");
      // LAN host is implicitly allowed under the extended policy — no error.
      expect(validateUrl!("192.168.1.10:3000")).toMatchObject({
        url: "http://192.168.1.10:3000/",
      });
      // Reserved TLD likewise passes without error.
      expect(validateUrl!("printer.local").error).toBeUndefined();
    });
  });

  describe("host approval", () => {
    type Deferred<T> = {
      promise: Promise<T>;
      resolve: (value: T) => void;
      reject: (error: unknown) => void;
    };
    function deferred<T>(): Deferred<T> {
      let resolve!: (value: T) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    const savedOnDisk: ProjectSettings = {
      runCommands: [{ id: "dev", name: "dev", command: "npm run dev" }],
      devServerCommand: "npm run dev",
      environmentVariables: { API_URL: "http://localhost:4000" },
      browserAllowedHosts: ["internal.corp.test"],
    };
    const savedHosts = ["internal.corp.test", "example.com"];

    let getSettingsMock: ReturnType<typeof vi.fn>;
    let saveSettingsMock: ReturnType<typeof vi.fn>;
    let addHostMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      useProjectStoreMock.mockImplementation((selector) =>
        selector({ currentProject: { id: "test-project" } })
      );
      getSettingsMock = vi.fn(() => Promise.resolve(savedOnDisk));
      saveSettingsMock = vi.fn(() => Promise.resolve());
      addHostMock = vi.fn(() => Promise.resolve(savedHosts));
      Object.defineProperty(window.electron, "project", {
        configurable: true,
        writable: true,
        value: {
          getSettings: getSettingsMock,
          saveSettings: saveSettingsMock,
          addBrowserAllowedHost: addHostMock,
          detectRunners: vi.fn(() => Promise.resolve([])),
          onSwitch: vi.fn(() => vi.fn()),
        },
      });
      useProjectSettingsStore.setState({
        projectId: "test-project",
        settings: { runCommands: [] },
        isLoading: false,
        error: null,
      });
    });

    afterEach(() => {
      useProjectSettingsStore.getState().reset();
    });

    function settle(webview: MockWebviewElement) {
      act(() => {
        emitWebviewEvent(webview, "dom-ready");
        webview.setMockLoading(false);
        emitWebviewEvent(webview, "did-stop-loading");
      });
    }

    function navigate(url: string) {
      act(() => {
        window.dispatchEvent(
          new CustomEvent("daintree:browser-navigate", {
            detail: { id: "browser-panel-1", url },
          })
        );
      });
    }

    function findButton(container: HTMLElement, label: string): HTMLButtonElement {
      const button = Array.from(container.querySelectorAll("button")).find(
        (candidate) => candidate.textContent?.trim() === label
      );
      if (!button) throw new Error(`Expected a "${label}" button`);
      return button;
    }

    /** The nearest absolutely positioned ancestor carrying a z-index, and that index. */
    function stackingLayer(element: HTMLElement): { layer: HTMLElement; z: number } {
      for (let node: HTMLElement | null = element; node; node = node.parentElement) {
        const classes = node.className.split(/\s+/);
        const zClass = classes.find((name) => /^z-\d+$/.test(name));
        if (zClass && classes.includes("absolute")) {
          return { layer: node, z: Number(zClass.slice(2)) };
        }
      }
      throw new Error("Expected a positioned layer");
    }

    it("stacks the prompt above a load-error overlay so Allow can be clicked", () => {
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);
      settle(webview);
      act(() => {
        emitWebviewEvent(webview, "did-fail-load", {
          errorCode: -102,
          errorDescription: "ERR_CONNECTION_REFUSED",
          isMainFrame: true,
          validatedURL: "http://localhost:5173/",
        });
      });
      navigate("https://example.com");

      expect(container.textContent).toContain("Allow browser panel to load");
      const prompt = stackingLayer(findButton(container, "Allow"));
      const errorOverlay = stackingLayer(findButton(container, "Retry"));
      // Siblings in one positioned container: z-index alone decides which one
      // takes the click.
      expect(prompt.layer.parentElement).toBe(errorOverlay.layer.parentElement);
      expect(prompt.z).toBeGreaterThan(errorOverlay.z);
    });

    it("navigates as soon as Allow is clicked, before the host is saved", async () => {
      const pendingAdd = deferred<string[]>();
      addHostMock.mockReturnValueOnce(pendingAdd.promise);
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);
      settle(webview);
      navigate("https://example.com");
      expect(webview.loadURL).not.toHaveBeenCalled();

      act(() => {
        findButton(container, "Allow").click();
      });

      expect(webview.loadURL).toHaveBeenLastCalledWith("https://example.com/");
      expect(container.textContent).not.toContain("Allow browser panel to load");

      await act(async () => {
        pendingAdd.resolve(savedHosts);
        await vi.waitFor(() =>
          expect(useProjectSettingsStore.getState().settings?.browserAllowedHosts).toEqual(
            savedHosts
          )
        );
      });
      // The page already loaded; the save landing doesn't load it twice.
      expect(webview.loadURL).toHaveBeenCalledTimes(1);
    });

    it("has Main merge the host in and takes the saved list into the cache", async () => {
      useProjectSettingsStore.setState({
        settings: { runCommands: [], devServerCommand: "pnpm dev" },
      });
      const { container } = render(<BrowserPane {...baseProps} />);
      settle(getWebviewElement(container));
      navigate("https://example.com");

      await act(async () => {
        findButton(container, "Allow").click();
        await vi.waitFor(() => expect(addHostMock).toHaveBeenCalled());
      });

      expect(addHostMock).toHaveBeenCalledWith("test-project", "example.com");
      // Never a whole-settings save: that would put back whatever this view
      // last read over anything written since.
      expect(saveSettingsMock).not.toHaveBeenCalled();
      expect(useProjectSettingsStore.getState().settings).toEqual({
        runCommands: [],
        devServerCommand: "pnpm dev",
        browserAllowedHosts: savedHosts,
      });
    });

    it("keeps the approval when this view's settings are still loading", async () => {
      // The initial load read the settings before the host was added.
      const preWriteRead = deferred<ProjectSettings>();
      getSettingsMock.mockReturnValueOnce(preWriteRead.promise);
      useProjectSettingsStore.getState().reset();
      const initialLoad = useProjectSettingsStore.getState().loadSettings("test-project");
      expect(useProjectSettingsStore.getState().settings).toBeNull();

      const { container } = render(<BrowserPane {...baseProps} />);
      settle(getWebviewElement(container));
      navigate("https://example.com");
      await act(async () => {
        findButton(container, "Allow").click();
        await vi.waitFor(() => expect(addHostMock).toHaveBeenCalled());
      });

      await act(async () => {
        preWriteRead.resolve(savedOnDisk);
        await initialLoad;
      });

      expect(useProjectSettingsStore.getState().settings).toEqual({
        ...savedOnDisk,
        browserAllowedHosts: savedHosts,
      });
    });

    it("does not ask again in this pane when the save fails", async () => {
      addHostMock.mockRejectedValueOnce(new Error("disk full"));
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);
      settle(webview);
      navigate("https://example.com");

      await act(async () => {
        findButton(container, "Allow").click();
        await vi.waitFor(() => expect(addHostMock).toHaveBeenCalled());
      });
      navigate("https://example.com/docs");

      expect(container.textContent).not.toContain("Allow browser panel to load");
      expect(webview.loadURL).toHaveBeenLastCalledWith("https://example.com/docs");
    });

    it("still navigates when no project is known to save the host to", () => {
      useProjectStoreMock.mockImplementation((selector) => selector({ currentProject: null }));
      const { container } = render(<BrowserPane {...baseProps} />);
      const webview = getWebviewElement(container);
      settle(webview);
      navigate("https://example.com");

      act(() => {
        findButton(container, "Allow").click();
      });

      expect(webview.loadURL).toHaveBeenLastCalledWith("https://example.com/");
      expect(container.textContent).not.toContain("Allow browser panel to load");
      expect(addHostMock).not.toHaveBeenCalled();
    });

    it("goes to an approved history entry without waiting for the save", async () => {
      const pendingAdd = deferred<string[]>();
      addHostMock.mockReturnValueOnce(pendingAdd.promise);
      vi.mocked(window.electron.webview.getNavigationHistory).mockImplementation(() =>
        Promise.resolve({
          entries: [
            { index: 0, url: "http://localhost:5173/a", title: "A" },
            { index: 1, url: "https://example.com/page", title: "Example" },
          ],
          activeIndex: 0,
          canGoBack: false,
          canGoForward: true,
        })
      );
      let container!: HTMLElement;
      await act(async () => {
        ({ container } = render(<BrowserPane {...baseProps} />));
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      const { onGoToHistoryIndex } = browserToolbarPropsSpy.mock.lastCall![0];
      await act(async () => {
        await onGoToHistoryIndex(1);
      });
      expect(container.textContent).toContain("Allow browser panel to load");

      await act(async () => {
        findButton(container, "Allow").click();
        await Promise.resolve();
      });

      expect(window.electron.webview.goToHistoryIndex).toHaveBeenCalledWith(42, 1);
      expect(container.textContent).not.toContain("Allow browser panel to load");

      await act(async () => {
        pendingAdd.resolve(savedHosts);
        await pendingAdd.promise;
      });
    });
  });
});
