// @vitest-environment jsdom
import { useEffect, useImperativeHandle, type ReactNode, type Ref } from "react";
import { render, act, cleanup, screen, waitFor, fireEvent, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContextMenuItem } from "@/components/ui/context-menu";
import type { GitStatus } from "@shared/types/git";
// Type-only: erased before the vi.mock factory runs, so it cannot pull the real
// module in ahead of its own mock.
import type { MarkdownViewerProps } from "@/components/Markdown/MarkdownViewer";
import {
  GridGroupAttentionContext,
  useGridGroupAttention,
  type GridGroupAttention,
} from "@/components/Panel/gridGroupAttention";
import {
  GridGroupTabReorderContext,
  useGridGroupTabReorder,
  type GridGroupTabReorder,
} from "@/components/Panel/gridGroupTabReorder";
import type { TabInfo } from "@/components/Panel/TabButton";
import { deriveTerminalChrome } from "@/utils/terminalChrome";
import { diffFontStyle } from "@/components/Worktree/diffFontSize";
import type { DiffFontSize } from "@/store/preferencesStore";

// FilePane forwards a fixed prop list to ContentPanel; #10991 was a dropped
// `showRestoreControl`, which hid the inline "Move to grid" button on a docked
// single file panel. Stub ContentPanel to capture what FilePane forwards, and
// mock the heavy store/client/viewer surface so we render only FilePane's own
// wiring — the seam that shipped the bug. The stub also renders `toolbar`, so
// the toolbar-owned open-in-editor error banner (#11114) is observable.
const contentPanelProps: Array<Record<string, unknown>> = [];
// The tab group edge and reorder each render's ContentPanel took, read the way the real one reads them.
const groupEdges: Array<GridGroupAttention | null> = [];
const groupReorders: Array<GridGroupTabReorder | null> = [];

vi.mock("@/components/Panel/ContentPanel", () => ({
  ContentPanel: (
    props: Record<string, unknown> & {
      id: string;
      location?: "grid" | "dock" | "dialog";
      toolbar?: ReactNode;
      children?: ReactNode;
    }
  ) => {
    contentPanelProps.push(props);
    groupEdges.push(useGridGroupAttention(props.id, props.location ?? "grid"));
    groupReorders.push(useGridGroupTabReorder(props.id, props.location ?? "grid"));
    // Render children too so the Source/Rendered branch is observable, not just
    // the toolbar (#11191 HTML preview branch).
    return (
      <>
        {props.headerContent as ReactNode}
        {props.toolbar}
        {props.children}
      </>
    );
  },
}));

// Mutable so a test can seed a real file panel (giving FilePane a filePath, and
// therefore a toolbar) without disturbing the prop-forwarding tests.
const panelsById: Record<string, unknown> = {};

// Stable across selector calls so a test can assert which mode a toggle asked
// for — a fresh vi.fn() per call records nothing observable.
const { setFileViewModeMock, setFilePanelPathMock, setFileEditorChoiceMock } = vi.hoisted(() => ({
  setFileViewModeMock: vi.fn(),
  setFilePanelPathMock: vi.fn(),
  setFileEditorChoiceMock: vi.fn(),
}));
// Mutable so a dock test can make this panel the active dock panel (or not) —
// the pane defers its reveal refresh while parked offscreen (#11588).
const dockState = { activeDockTerminalId: null as string | null };
vi.mock("@/store/panelStore", () => ({
  usePanelStore: (selector: (state: unknown) => unknown) =>
    selector({
      panelsById,
      setFileViewMode: setFileViewModeMock,
      setFilePanelPath: setFilePanelPathMock,
      setFileEditorChoice: setFileEditorChoiceMock,
      activeDockTerminalId: dockState.activeDockTerminalId,
    }),
}));
// #11588: returning to a cached project view is the pane's only signal that the
// file may have moved while nothing was watching. Mocked with a real listener
// registry so unsubscribe-on-unmount is observable rather than assumed.
//
// `vi.hoisted`, not a plain const: a module-scope subscriber anywhere in the
// import graph would call the factory's `subscribeProjectViewLifecycle` while a
// plain const was still in its TDZ, throwing during collection — which vitest
// reports as a green exit code with the file's tests silently never run.
type LifecyclePhase = "cached" | "active" | "revealed";
const lifecycleListeners = vi.hoisted(() => new Set<(phase: LifecyclePhase) => void>());
// Every runtime export, not just the one this pane imports: a factory is a
// strict surface, and a module elsewhere in the graph reaching for a missing
// name fails the whole file at collection rather than at the call.
vi.mock("@/lib/viewCacheState", () => ({
  subscribeProjectViewLifecycle: (listener: (phase: LifecyclePhase) => void) => {
    lifecycleListeners.add(listener);
    return () => {
      lifecycleListeners.delete(listener);
    };
  },
  // The real module's own safe default — the un-demoted answer.
  isProjectViewCached: () => false,
  // Never cached here, so observability is visibility alone — which also means
  // a lifecycle emit can never flip it, exactly as with the real module.
  isProjectViewObservable: () => !document.hidden,
  subscribeProjectViewObservability: (listener: (observable: boolean) => void) => {
    let last = !document.hidden;
    const check = () => {
      const next = !document.hidden;
      if (next === last) return;
      last = next;
      listener(next);
    };
    lifecycleListeners.add(check);
    document.addEventListener("visibilitychange", check);
    return () => {
      lifecycleListeners.delete(check);
      document.removeEventListener("visibilitychange", check);
    };
  },
  __resetProjectViewCacheStateForTests: () => {
    lifecycleListeners.clear();
  },
}));
vi.mock("@/store/projectStore", () => ({
  useProjectStore: (selector: (state: unknown) => unknown) =>
    selector({ currentProject: null, projects: [] }),
}));
const { setMarkdownFontSizeMock, setDiffWrapLinesMock, setMarkdownWrapLinesMock } = vi.hoisted(
  () => ({
    setMarkdownFontSizeMock: vi.fn(),
    setDiffWrapLinesMock: vi.fn(),
    setMarkdownWrapLinesMock: vi.fn(),
  })
);
// Mutable so a test can seed an explicit wrap override; `null` is auto (#12170).
const preferences = { diffWrapLines: null as boolean | null, diffFontSize: "m" as DiffFontSize };
vi.mock("@/store/preferencesStore", () => ({
  usePreferencesStore: (selector: (state: unknown) => unknown) =>
    selector({
      markdownWrapLines: false,
      setMarkdownWrapLines: setMarkdownWrapLinesMock,
      markdownFontSize: "lg",
      setMarkdownFontSize: setMarkdownFontSizeMock,
      diffViewType: "unified",
      diffWrapLines: preferences.diffWrapLines,
      setDiffWrapLines: setDiffWrapLinesMock,
      diffFontSize: preferences.diffFontSize,
      diffIgnoreWhitespace: false,
    }),
}));
// Mutable so a test can seed a worktree whose change list makes the file
// locally changed — the Diff option's only trigger (#11274).
// Field names mirror WorktreeSnapshot / WorktreeViewState exactly: the live
// change tick (#11451) reads `id` off the snapshot to index the side map, so a
// seeded worktree missing one silently resolves no tick at all.
interface WorktreeLike {
  id: string;
  path: string;
  worktreeChanges?: {
    changes: Array<{ path: string; status: GitStatus }>;
    lastUpdated?: number;
  } | null;
}
const worktreeState = vi.hoisted(() => ({
  // Typed rather than `unknown`: the mocked hook hands the state to the pane's
  // selectors as `unknown`, so nothing else would catch a seed whose shape has
  // drifted from the real snapshot — and vitest never typechecks.
  worktrees: new Map<string, WorktreeLike>(),
  // The raw filesystem-write tick, keyed by worktree id and stored beside the
  // snapshots rather than on them (#11330). Absent here, the pane's change-tick
  // selector would throw on `.get`.
  workingTreeChangedAtById: new Map<string, number>(),
  workingTreeChangedDirsById: new Map<string, unknown>(),
}));
vi.mock("@/hooks/useWorktreeStore", () => ({
  useWorktreeStore: (selector: (state: unknown) => unknown) => selector(worktreeState),
}));
vi.mock("@/store/accessibilityAnnouncerStore", () => ({
  useAnnouncerStore: { getState: () => ({ announce: vi.fn() }) },
}));
// The live signal for a file no worktree contains (#11590). Mocked so a test can
// drive the tick directly, and so the real hook's IPC poll never runs here —
// without this the pane would depend on a `window.electron` jsdom doesn't have.
const { externalChangeTickMock } = vi.hoisted(() => ({
  externalChangeTickMock: vi.fn<(root: string, paths: readonly string[]) => number | undefined>(
    () => undefined
  ),
}));
vi.mock("@/hooks/useExternalChangeTick", () => ({
  NO_WATCHED_PATHS: Object.freeze([]),
  useExternalChangeTick: (root: string, paths: readonly string[], enabled: boolean) =>
    enabled ? externalChangeTickMock(root, paths) : undefined,
}));
// The shared file menu's real hook subscribes to the plugin, terminal-input and
// fleet stores this suite never seeds; a stand-in renderer is enough to prove
// what the pane hands it (#13423). The rest of the module stays real — the
// content shell takes its propagation helper from it.
const { fileMenuRenderMock } = vi.hoisted(() => ({ fileMenuRenderMock: vi.fn() }));
vi.mock("@/hooks/useFileRowMenuItems", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useFileRowMenuItems")>()),
  useFileRowMenuItems: (surface: unknown) => ({
    renderItems: (target: unknown, options: unknown) =>
      fileMenuRenderMock(surface, target, options),
    canInsertFileReference: false,
    insertFileReference: () => false,
  }),
}));
const { readMock, searchMock } = vi.hoisted(() => ({
  readMock: vi.fn(),
  searchMock: vi.fn(),
}));
vi.mock("@/clients/filesClient", () => ({
  filesClient: { read: readMock, search: searchMock },
}));
// dispatch() resolves an ActionDispatchResult union and never rejects; callers
// branch on `.ok`, so the mock must honour that shape rather than resolve void.
const { dispatchMock, notifyMock } = vi.hoisted(() => ({
  dispatchMock: vi.fn(),
  notifyMock: vi.fn(),
}));
vi.mock("@/services/ActionService", () => ({
  actionService: { dispatch: dispatchMock },
}));
vi.mock("@/lib/notify", () => ({ notify: notifyMock }));
// The toolbar's save-a-copy hand-off in a remote window; the save itself is
// hostFileSave's own business.
const saveHostFileMock = vi.hoisted(() => vi.fn());
vi.mock("@/services/hostFileSave", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/hostFileSave")>()),
  saveHostFile: saveHostFileMock,
}));
// Captures the props FilePane hands the rendered viewer so the #11255 release
// chain (FilePane → MarkdownViewer.onRendered → the height pin) is observable;
// without this the wiring could be deleted with every test still green.
// cacheBust rides along for #11587: without it a rewritten embedded image keeps
// a byte-identical daintree-file:// src and never refetches. Picked off the real
// prop type rather than hand-written, so renaming either prop fails here instead
// of silently capturing undefined forever.
type CapturedMarkdownProps = Pick<
  MarkdownViewerProps,
  "onRendered" | "cacheBust" | "fontSize" | "content" | "rootPath"
>;
const markdownViewerProps = vi.hoisted(() => ({
  current: null as {
    onRendered?: () => void;
    cacheBust?: string;
    fontSize?: string;
    content?: string;
    rootPath?: string;
  } | null,
}));
vi.mock("@/components/Markdown/MarkdownViewer", () => ({
  MarkdownViewer: (props: CapturedMarkdownProps) => {
    markdownViewerProps.current = props;
    return <div data-testid="markdown-viewer-mock" />;
  },
}));
// The real control is a Popover, whose open/close choreography jsdom does not
// drive; what this suite owns is which modes it appears in and the value it is
// handed. Its own behaviour is covered in MarkdownTextSizeControl.test.tsx.
vi.mock("@/components/Markdown/MarkdownTextSizeControl", () => ({
  MarkdownTextSizeControl: (props: { value: string; onValueChange: (next: string) => void }) => (
    <button
      type="button"
      data-testid="markdown-text-size-mock"
      data-value={props.value}
      onClick={() => props.onValueChange("2xl")}
    />
  ),
  MarkdownTextSizeMenuItems: () => null,
}));
const codeOpenSearchMock = vi.hoisted(() => vi.fn());
vi.mock("@/components/FileViewer/CodeViewer", () => ({
  // Surfaces `content` so a re-read's result is observable — the only way to
  // tell a stale settle apart from a fresh one (#11451).
  CodeViewer: (props: { content?: string; ref?: Ref<{ openSearch: () => void }> }) => {
    useImperativeHandle(props.ref, () => ({ openSearch: codeOpenSearchMock }));
    return <div data-testid="code-viewer-mock" data-content={props.content ?? ""} />;
  },
}));
// Typed rather than bare vi.fn() so reading .mock.calls needs no `as` cast
// (which would regress the no-unsafe-type-assertion ratchet).
interface DiffSubjectLike {
  source: string;
  worktreePath: string;
  filePath: string;
  status: string;
}
const { useDiffContentMock } = vi.hoisted(() => ({
  useDiffContentMock: vi.fn<
    (subject: DiffSubjectLike | null) => {
      content: string | undefined;
      stale: boolean;
      retry: () => void;
    }
  >(),
}));
vi.mock("@/panels/diff/useDiffContent", () => ({ useDiffContent: useDiffContentMock }));
// FilePane lazy-loads the viewer, so assertions on it must await the chunk.
vi.mock("@/components/Worktree/DiffViewer", () => ({
  DiffViewer: (props: { diff: string; rootPath?: string; wrapLines?: boolean }) => (
    <div
      data-testid="diff-viewer-mock"
      data-diff={props.diff}
      data-root={props.rootPath ?? ""}
      data-wrap-lines={String(props.wrapLines)}
    />
  ),
}));
vi.mock("@/components/Html/HtmlViewer", () => ({
  HtmlViewer: (props: { previewUrl: string | null; reloadNonce: number }) => (
    <div
      data-testid="html-viewer-mock"
      data-preview-url={props.previewUrl ?? ""}
      data-reload-nonce={props.reloadNonce}
    />
  ),
}));

// #12323: the plugin-contributed Edit mode. Resolution is mocked at the
// registry seam — which plugin claims the file and whether it is enabled is the
// registry's business — while the document projection store is the real one,
// so the dirty chrome and the draft-aware preview are exercised end to end.
const fileEditorState = vi.hoisted(() => ({
  resolved: null as null | { maxBytes: number },
  renderedProps: [] as Array<Record<string, unknown>>,
  mounts: 0,
  // View-backed plugin editors on offer, by mode (#13809).
  plugin: { edit: [], view: [] } as Record<"edit" | "view", unknown[]>,
  pluginHostProps: [] as Array<Record<string, unknown>>,
}));
// #13811: which project default covers the file is the resolver's business,
// so the pane is handed one directly.
const fileDefaultState = vi.hoisted(() => ({ value: null as unknown }));
vi.mock("@/registry/fileEditorDefaults", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/registry/fileEditorDefaults")>()),
  useFileEditorDefault: () => fileDefaultState.value,
}));
vi.mock("../PluginFileEditorHost", () => ({
  default: (props: Record<string, unknown>) => {
    fileEditorState.pluginHostProps.push(props);
    return <div data-testid="plugin-file-editor-mock" />;
  },
}));
vi.mock("@/registry/fileEditorRegistry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/registry/fileEditorRegistry")>()),
  usePluginFileEditorCandidates: (
    _filePath: string | undefined,
    _rootPath: string,
    mode: "edit" | "view",
    enabled = true
  ) => (enabled ? fileEditorState.plugin[mode] : []),
  resolveFileEditor: () => null,
  useResolvedFileEditor: () => null,
  useFileEditor: () =>
    fileEditorState.resolved === null
      ? null
      : {
          registration: {
            id: "markdown",
            pluginId: "daintree.markdown-editor",
            slot: "markdown.editor",
            extensions: ["md"],
            maxBytes: fileEditorState.resolved.maxBytes,
          },
          Component: FileEditorMock,
        },
}));

// One component for every render, as a real registration's is: a fresh one per
// render would remount the editor each time the pane re-renders.
function FileEditorMock(props: Record<string, unknown>) {
  fileEditorState.renderedProps.push(props);
  useEffect(() => {
    fileEditorState.mounts += 1;
  }, []);
  return <div data-testid="file-editor-mock" />;
}

import { FilePane } from "../FilePane";
import { useFileDocumentStore } from "@/store/fileDocumentStore";
import { useFileEditorChoicesStore } from "@/store/fileEditorChoicesStore";
import {
  _resetPluginProjectSurfacesStoreForTest,
  usePluginProjectSurfacesStore,
} from "@/store/pluginProjectSurfacesStore";
import { fileEditorSlotKey } from "@shared/types/plugin";
import { TooltipProvider } from "@/components/ui/tooltip";
import { FILE_READ_ERROR_MESSAGES } from "@/components/FileViewer/fileReadErrors";
import { revealCopy } from "@/components/FileViewer/revealCopy";
import { _resetHostPlatformForTests, setHostPlatformInfo } from "@/hooks/useHostPlatform";
import { _resetCopyFlashForTests, getCopyFlash } from "@/lib/copyFlash";
import { ClientAppError } from "@/utils/clientAppError";
import type { DriveLeaseView } from "@shared/types/ipc/driveLease";
import {
  _resetTerminalInputGateForTesting,
  setDriveLeaseSnapshot,
} from "@/services/terminal/inputGate";
import { seedDriveLeaseView } from "@/components/Recovery/driveLeaseState";

/**
 * An element of the SVG FileImagePreview shows, read back from the data URL of
 * its `<img>` (the SVG is never inserted into the document), or null.
 */
function shownSvgPart(container: HTMLElement, selector: string): Element | null {
  const prefix = "data:image/svg+xml,";
  const src = container.querySelector(`img[src^="${prefix}"]`)?.getAttribute("src");
  if (!src) return null;
  const markup = decodeURIComponent(src.slice(prefix.length));
  return new DOMParser().parseFromString(markup, "image/svg+xml").querySelector(selector);
}

function lastContentPanelProps(): Record<string, unknown> {
  const props = contentPanelProps.at(-1);
  if (!props) throw new Error("ContentPanel was not rendered");
  return props;
}

beforeEach(() => {
  dispatchMock.mockReset();
  dispatchMock.mockResolvedValue({ ok: true, result: undefined });
  useDiffContentMock.mockReset();
  useDiffContentMock.mockReturnValue({ content: undefined, stale: false, retry: vi.fn() });
  worktreeState.worktrees.clear();
  worktreeState.workingTreeChangedAtById.clear();
  worktreeState.workingTreeChangedDirsById.clear();
  externalChangeTickMock.mockReset();
  externalChangeTickMock.mockReturnValue(undefined);
  // Reset per test so a prior test's read call can't satisfy a later
  // toHaveBeenCalledWith assertion (cross-test contamination).
  readMock.mockReset();
  readMock.mockResolvedValue({ content: "" });
  searchMock.mockReset();
  searchMock.mockResolvedValue({ files: [] });
  // InlineStatusBanner reads window.matchMedia at render time; jsdom does not
  // implement it, so provide a no-op stub.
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
});

afterEach(() => {
  contentPanelProps.length = 0;
  groupEdges.length = 0;
  groupReorders.length = 0;
  for (const key of Object.keys(panelsById)) delete panelsById[key];
  setFileViewModeMock.mockReset();
  setFilePanelPathMock.mockReset();
  setDiffWrapLinesMock.mockReset();
  setMarkdownWrapLinesMock.mockReset();
  preferences.diffWrapLines = null;
  preferences.diffFontSize = "m";
  markdownViewerProps.current = null;
  lifecycleListeners.clear();
  dockState.activeDockTerminalId = null;
});

describe("FilePane restore-control wiring", () => {
  it("forwards showRestoreControl so a single docked file panel shows the inline restore button", () => {
    render(
      <FilePane
        id="file-1"
        title="spec.md"
        isFocused={false}
        location="dock"
        onFocus={() => {}}
        onClose={() => {}}
        onRestore={() => {}}
        showRestoreControl={true}
      />
    );

    const props = lastContentPanelProps();
    expect(props.showRestoreControl).toBe(true);
    expect(props.onRestore).toBeTypeOf("function");
  });
});

describe("FilePane tab group edges (#16151)", () => {
  function inGroup(panelId: string) {
    return (
      <GridGroupAttentionContext.Provider
        value={{ panelId, ambientAgentState: "waiting", hiddenTabFailed: true }}
      >
        <FilePane
          id="file-1"
          title="spec.md"
          isFocused={false}
          location="grid"
          onFocus={() => {}}
          onClose={() => {}}
        />
      </GridGroupAttentionContext.Provider>
    );
  }

  it("draws its tab group's edge for a hidden tab's ask and failure", () => {
    render(inGroup("file-1"));
    expect(groupEdges.at(-1)).toMatchObject({
      ambientAgentState: "waiting",
      hiddenTabFailed: true,
    });
  });

  it("takes no edge meant for another tab", () => {
    render(inGroup("other"));
    expect(groupEdges.at(-1)).toBeNull();
  });
});

describe("FilePane tab reorder (#16160)", () => {
  const tabs: TabInfo[] = [
    {
      id: "file-1",
      title: "spec.md",
      chrome: deriveTerminalChrome(),
      kind: "file",
      isActive: true,
    },
    {
      id: "t-2",
      title: "Shell",
      chrome: deriveTerminalChrome(),
      kind: "terminal",
      isActive: false,
    },
  ];
  const onTabReorder = vi.fn();

  function inGroup(panelId: string) {
    panelsById["file-1"] = { id: "file-1", kind: "file", filePath: "/repo/spec.md" };
    return (
      <TooltipProvider>
        <GridGroupTabReorderContext.Provider value={{ panelId, groupId: "g-1", onTabReorder }}>
          <FilePane
            id="file-1"
            title="spec.md"
            isFocused={false}
            location="grid"
            onFocus={() => {}}
            onClose={() => {}}
            tabs={tabs}
          />
        </GridGroupTabReorderContext.Provider>
      </TooltipProvider>
    );
  }

  it("hands its strip its tab group's reorder", () => {
    render(inGroup("file-1"));
    expect(lastContentPanelProps().tabs).toBe(tabs);
    expect(groupReorders.at(-1)).toMatchObject({ groupId: "g-1", onTabReorder });
  });

  it("takes no reorder meant for another tab", () => {
    render(inGroup("other"));
    expect(lastContentPanelProps().tabs).toBe(tabs);
    expect(groupReorders.at(-1)).toBeNull();
  });
});

// #11114: dispatch() resolves {ok:false} rather than rejecting, so the old
// `.catch(logError)` was dead code and a failed open produced no feedback at all.
describe("FilePane open-in-editor failure feedback (#11114)", () => {
  function renderFilePane() {
    panelsById["file-1"] = { id: "file-1", kind: "file", filePath: "/repo/src/index.ts" };
    // The toolbar's path pill is a Radix Tooltip, which needs a provider once
    // the ContentPanel stub actually renders the toolbar.
    return render(
      <TooltipProvider>
        <FilePane
          id="file-1"
          title="index.ts"
          isFocused={false}
          location="grid"
          onFocus={() => {}}
          onClose={() => {}}
        />
      </TooltipProvider>
    );
  }

  function clickOpenInEditor(container: HTMLElement) {
    const button = Array.from(container.querySelectorAll("button")).find(
      (b) => b.getAttribute("aria-label") === "Open in editor"
    );
    if (!button) throw new Error("Open in editor button not rendered");
    return act(async () => {
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
  }

  it("stays silent when the open succeeds", async () => {
    const { container } = renderFilePane();
    await clickOpenInEditor(container);

    expect(dispatchMock).toHaveBeenCalledWith(
      "file.openInEditor",
      { path: "/repo/src/index.ts" },
      { source: "user" }
    );
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("surfaces the dispatch error inline when the open fails", async () => {
    const message = "No editor configured for .ts files";
    dispatchMock.mockResolvedValue({ ok: false, error: { code: "EXECUTION_ERROR", message } });

    const { container } = renderFilePane();
    await clickOpenInEditor(container);

    const alert = container.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert!.textContent).toContain(message);
    // Tier 3 is pane-local — the failure must not also fire a global toast.
    expect(notifyMock).not.toHaveBeenCalled();
  });

  it("collapses a double-click into a single editor launch", async () => {
    let resolveDispatch: (value: unknown) => void = () => {};
    dispatchMock.mockReturnValue(
      new Promise((resolve) => {
        resolveDispatch = resolve;
      })
    );

    const { container } = renderFilePane();
    const button = Array.from(container.querySelectorAll("button")).find(
      (b) => b.getAttribute("aria-label") === "Open in editor"
    )!;

    act(() => {
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    // Without a synchronous guard the second click starts a second OS launch,
    // whose late failure could then paper over the first launch's success.
    expect(dispatchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveDispatch({ ok: true, result: undefined });
    });

    // The guard released — the button is usable again, not latched.
    await clickOpenInEditor(container);
    expect(dispatchMock).toHaveBeenCalledTimes(2);
  });

  it("drops a stale failure when the pane switched files mid-flight", async () => {
    let resolveDispatch: (value: unknown) => void = () => {};
    dispatchMock.mockReturnValue(
      new Promise((resolve) => {
        resolveDispatch = resolve;
      })
    );

    const { container, rerender } = renderFilePane();
    await clickOpenInEditor(container);

    // The pane is repointed at another file while the open is still in flight.
    panelsById["file-1"] = { id: "file-1", kind: "file", filePath: "/repo/src/other.ts" };
    rerender(
      <TooltipProvider>
        <FilePane
          id="file-1"
          title="other.ts"
          isFocused={false}
          location="grid"
          onFocus={() => {}}
          onClose={() => {}}
        />
      </TooltipProvider>
    );

    await act(async () => {
      resolveDispatch({
        ok: false,
        error: { code: "EXECUTION_ERROR", message: "Stale failure for index.ts" },
      });
    });

    // The old file's failure must not be reported against the new one.
    expect(container.querySelector('[role="alert"]')).toBeNull();

    // ...and the switch must have released the in-flight guard, or the button
    // would be permanently dead on the new file.
    dispatchMock.mockResolvedValue({ ok: true, result: undefined });
    await clickOpenInEditor(container);
    expect(dispatchMock).toHaveBeenLastCalledWith(
      "file.openInEditor",
      { path: "/repo/src/other.ts" },
      { source: "user" }
    );
  });

  it("clears the error once a retry succeeds", async () => {
    dispatchMock.mockResolvedValue({
      ok: false,
      error: { code: "EXECUTION_ERROR", message: "Editor launch failed" },
    });
    const { container } = renderFilePane();
    await clickOpenInEditor(container);
    expect(container.querySelector('[role="alert"]')).not.toBeNull();

    dispatchMock.mockResolvedValue({ ok: true, result: undefined });
    const retry = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Retry")
    );
    await act(async () => {
      retry!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    // Retry must re-run the action against the same file, not merely dismiss.
    expect(dispatchMock).toHaveBeenCalledTimes(2);
    expect(dispatchMock).toHaveBeenLastCalledWith(
      "file.openInEditor",
      { path: "/repo/src/index.ts" },
      { source: "user" }
    );
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});

// #11386: the read-only viewer gains a "Reveal in file manager" button so the
// file can be opened in Finder/Explorer even when the viewer can't render it
// (oversized, unsupported video). Reveal and the browser/editor open button are
// concurrently clickable, so external-open state is tracked per target.
describe("FilePane reveal in file manager (#11386)", () => {
  const PATH = "/repo/src/index.ts";

  // Platform-derived, so resolve it the same way the component does rather than
  // hardcoding a per-OS string that would fail on the other platform's CI.
  const revealLabel = revealCopy().label;

  function paneElement(filePath: string) {
    return (
      <TooltipProvider>
        <FilePane
          id="file-1"
          title={filePath.split("/").pop() ?? filePath}
          isFocused={false}
          location="grid"
          onFocus={() => {}}
          onClose={() => {}}
        />
      </TooltipProvider>
    );
  }

  function renderFilePane(filePath = PATH) {
    panelsById["file-1"] = { id: "file-1", kind: "file", filePath };
    return render(paneElement(filePath));
  }

  function findButton(container: HTMLElement, label: string): HTMLButtonElement {
    const button = Array.from(container.querySelectorAll("button")).find(
      (b) => b.getAttribute("aria-label") === label
    );
    if (!button) throw new Error(`${label} button not rendered`);
    return button;
  }

  function click(button: HTMLElement) {
    return act(async () => {
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
  }

  function deferred() {
    let resolve: (value: unknown) => void = () => {};
    const promise = new Promise((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  it("dispatches file.showItemInFolder with the file's absolute path", async () => {
    const { container } = renderFilePane();
    await click(findButton(container, revealLabel));

    expect(dispatchMock).toHaveBeenCalledWith(
      "file.showItemInFolder",
      { path: PATH, allowOutsideRoots: true },
      { source: "user" }
    );
  });

  it("still offers reveal for a file the viewer can't render", async () => {
    // An unsupported video never reaches a playable/text surface — revealing it
    // in the OS file manager is the whole point of the button.
    const { container } = renderFilePane("/repo/media/demo.mov");
    await act(async () => {});
    expect(container.querySelector("video")).toBeNull();

    await click(findButton(container, revealLabel));
    expect(dispatchMock).toHaveBeenCalledWith(
      "file.showItemInFolder",
      { path: "/repo/media/demo.mov", allowOutsideRoots: true },
      { source: "user" }
    );
  });

  it("surfaces a reveal failure inline and retries reveal, without a global toast", async () => {
    dispatchMock.mockResolvedValue({
      ok: false,
      error: { code: "EXECUTION_ERROR", message: "File no longer exists" },
    });
    const { container } = renderFilePane();
    await click(findButton(container, revealLabel));

    const alert = container.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert!.textContent).toContain("File no longer exists");
    // Tier 3 is pane-local — the failure must not also fire a global toast.
    expect(notifyMock).not.toHaveBeenCalled();

    dispatchMock.mockResolvedValue({ ok: true, result: undefined });
    // Cleared so the assertion can't be satisfied by the original failed
    // dispatch — a Retry that merely cleared the banner would then fail here.
    dispatchMock.mockClear();
    await click(findButton(container, revealCopy().retryAriaLabel));

    expect(dispatchMock).toHaveBeenCalledTimes(1);
    expect(dispatchMock).toHaveBeenCalledWith(
      "file.showItemInFolder",
      { path: PATH, allowOutsideRoots: true },
      { source: "user" }
    );
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("runs reveal and editor concurrently without one invalidating the other", async () => {
    const revealGate = deferred();
    // Reveal is held open; the editor click that follows resolves immediately.
    dispatchMock.mockReturnValueOnce(revealGate.promise).mockResolvedValue({
      ok: true,
      result: undefined,
    });
    const { container } = renderFilePane();

    act(() => {
      findButton(container, revealLabel).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    // A slow reveal must not swallow the click on the editor button.
    await click(findButton(container, "Open in editor"));
    expect(dispatchMock.mock.calls.map(([actionId]) => actionId)).toEqual([
      "file.showItemInFolder",
      "file.openInEditor",
    ]);

    // The editor completing must not mark the still-pending reveal stale: its
    // late failure has to surface, not be silently dropped by a shared counter.
    await act(async () => {
      revealGate.resolve({
        ok: false,
        error: { code: "EXECUTION_ERROR", message: "reveal came back after the editor" },
      });
      await revealGate.promise;
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "reveal came back after the editor"
    );
  });

  it("keeps a failed target's banner when a sibling action succeeds", async () => {
    dispatchMock.mockResolvedValue({
      ok: false,
      error: { code: "EXECUTION_ERROR", message: "No editor configured" },
    });
    const { container } = renderFilePane();
    await click(findButton(container, "Open in editor"));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "No editor configured"
    );

    // Revealing the file did nothing to configure an editor, so the editor's
    // failure is still true and its banner must stand.
    dispatchMock.mockResolvedValue({ ok: true, result: undefined });
    dispatchMock.mockClear();
    await click(findButton(container, revealLabel));

    // The reveal really ran (not swallowed by the editor's error state) yet the
    // editor's own banner is untouched.
    expect(dispatchMock).toHaveBeenCalledWith(
      "file.showItemInFolder",
      { path: PATH, allowOutsideRoots: true },
      { source: "user" }
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "No editor configured"
    );
  });

  it("leaves a target's Retry usable while only a sibling target is pending", async () => {
    dispatchMock.mockResolvedValue({
      ok: false,
      error: { code: "EXECUTION_ERROR", message: "No editor configured" },
    });
    const { container } = renderFilePane();
    await click(findButton(container, "Open in editor"));

    // A reveal held in flight must not disable the editor's Retry — pending is
    // per target, so a slow sibling says nothing about the editor's own state.
    const revealGate = deferred();
    dispatchMock.mockReturnValue(revealGate.promise);
    act(() => {
      findButton(container, revealLabel).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(
      findButton(container, "Retry opening in editor").getAttribute("aria-disabled")
    ).toBeNull();

    await act(async () => {
      revealGate.resolve({ ok: true, result: undefined });
      await revealGate.promise;
    });
  });

  it("won't let a superseded reveal unlock the attempt that replaced it", async () => {
    const staleReveal = deferred();
    const liveReveal = deferred();
    dispatchMock.mockReturnValueOnce(staleReveal.promise).mockReturnValueOnce(liveReveal.promise);
    const { container, rerender } = renderFilePane();

    act(() => {
      findButton(container, revealLabel).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    // Switch files: the reset bumps the generation so the first reveal's later
    // completion belongs to a file the pane no longer shows.
    panelsById["file-1"] = { id: "file-1", kind: "file", filePath: "/repo/src/other.ts" };
    rerender(paneElement("/repo/src/other.ts"));
    act(() => {
      findButton(container, revealLabel).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(dispatchMock).toHaveBeenCalledTimes(2);

    // The stale reveal lands last. Releasing the in-flight guard on its way out
    // would hand the live reveal's slot away and permit a duplicate OS launch.
    await act(async () => {
      staleReveal.resolve({ ok: true, result: undefined });
      await staleReveal.promise;
    });
    act(() => {
      findButton(container, revealLabel).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(dispatchMock).toHaveBeenCalledTimes(2);

    await act(async () => {
      liveReveal.resolve({ ok: true, result: undefined });
      await liveReveal.promise;
    });
  });

  describe("in a remote window, where reveal copies the host path (#15722)", () => {
    const glyph = (button: HTMLElement, name: string) =>
      button.querySelector("svg")?.classList.contains(`lucide-${name}`) ?? false;

    beforeEach(() => {
      window.__DAINTREE_HOST_ID__ = { id: "studio-01" };
      setHostPlatformInfo({
        platform: "linux",
        connection: { kind: "ssh", target: "greg@studio-01" },
      });
    });

    afterEach(() => {
      cleanup();
      delete (window as { __DAINTREE_HOST_ID__?: unknown }).__DAINTREE_HOST_ID__;
      _resetHostPlatformForTests();
    });

    it("wears the copy glyph and swaps to a check once main copied the path", async () => {
      const copy = deferred();
      dispatchMock.mockReturnValueOnce(copy.promise);
      const { container } = renderFilePane();
      expect(glyph(findButton(container, "Copy host path"), "copy")).toBe(true);

      await click(findButton(container, "Copy host path"));
      expect(dispatchMock).toHaveBeenCalledWith(
        "file.showItemInFolder",
        { path: PATH, allowOutsideRoots: true },
        { source: "user" }
      );
      // Nothing is confirmed while the copy is still in flight.
      expect(glyph(findButton(container, "Copy host path"), "check")).toBe(false);

      await act(async () => {
        copy.resolve({ ok: true, result: undefined });
        await copy.promise;
      });

      expect(glyph(findButton(container, "Copy host path"), "check")).toBe(true);
    });

    it("leaves a failed copy to the reveal banner, unconfirmed", async () => {
      dispatchMock.mockResolvedValueOnce({
        ok: false,
        error: { code: "EXECUTION_ERROR", message: "Host unreachable" },
      });
      const { container } = renderFilePane();

      await click(findButton(container, "Copy host path"));

      const alert = container.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain("Couldn't copy host path");
      expect(alert?.textContent).toContain("Host unreachable");
      expect(glyph(findButton(container, "Copy host path"), "check")).toBe(false);
      expect(glyph(findButton(container, "Copy host path"), "copy")).toBe(true);
    });

    it("confirms a Retry that succeeds where it was pressed, since the banner goes", async () => {
      _resetCopyFlashForTests();
      dispatchMock.mockResolvedValueOnce({
        ok: false,
        error: { code: "EXECUTION_ERROR", message: "Host unreachable" },
      });
      const { container } = renderFilePane();
      await click(findButton(container, "Copy host path"));
      expect(getCopyFlash()).toBeNull();

      dispatchMock.mockResolvedValueOnce({ ok: true, result: undefined });
      await click(findButton(container, "Retry copying host path"));

      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(getCopyFlash()).not.toBeNull();
      _resetCopyFlashForTests();
    });

    it("offers the copy in the unavailable body of a file outside the project", async () => {
      readMock.mockRejectedValueOnce(new ClientAppError("OUTSIDE_ROOT", "outside"));
      renderFilePane("/srv/elsewhere/notes.ts");
      const body = await screen.findByTestId("file-pane-unavailable");
      const copy = () => within(body).getByRole("button", { name: "Copy host path" });
      expect(glyph(copy(), "copy")).toBe(true);

      await click(copy());

      expect(dispatchMock).toHaveBeenCalledWith(
        "file.showItemInFolder",
        { path: "/srv/elsewhere/notes.ts", allowOutsideRoots: true },
        { source: "user" }
      );
      expect(glyph(copy(), "check")).toBe(true);
    });
  });
});

// #11483: the file viewer's route back to the tree it was opened from. The
// button is worktree-scoped, so its whole contract is "which worktree is this
// file actually in" — resolved from the live list, never panel.worktreeId.
describe("FilePane show in file browser (#11483)", () => {
  const LABEL = "Show in file browser";

  function paneElement(filePath: string) {
    return (
      <TooltipProvider>
        <FilePane
          id="file-1"
          title={filePath.split("/").pop() ?? filePath}
          isFocused={false}
          location="grid"
          onFocus={() => {}}
          onClose={() => {}}
        />
      </TooltipProvider>
    );
  }

  function renderPane(filePath: string, panelWorktreeId?: string) {
    panelsById["file-1"] = {
      id: "file-1",
      kind: "file",
      filePath,
      ...(panelWorktreeId ? { worktreeId: panelWorktreeId } : {}),
    };
    return render(paneElement(filePath));
  }

  function button(container: HTMLElement, label: string): HTMLButtonElement | undefined {
    return Array.from(container.querySelectorAll("button")).find(
      (b) => b.getAttribute("aria-label") === label
    );
  }

  function click(el: HTMLElement) {
    return act(async () => {
      el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
  }

  function deferred() {
    let resolve: (value: unknown) => void = () => {};
    const promise = new Promise((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  it("dispatches the containing worktree, relative path and a file reveal kind", async () => {
    worktreeState.worktrees.set("wt-1", { id: "wt-1", path: "/repo" });
    const { container } = renderPane("/repo/src/index.ts");

    await click(button(container, LABEL)!);

    expect(dispatchMock).toHaveBeenCalledWith(
      "worktree.openFileBrowser",
      { worktreeId: "wt-1", revealPath: "src/index.ts", revealKind: "file" },
      { source: "user" }
    );
  });

  // `file.openPanel` resolves an explicit rootPath but still stamps the *active*
  // worktree id, so the panel can name a worktree the file isn't in (#11276).
  it("ignores a stale panel worktreeId in favor of the containing worktree", async () => {
    worktreeState.worktrees.set("wt-active", { id: "wt-active", path: "/other" });
    worktreeState.worktrees.set("wt-real", { id: "wt-real", path: "/repo" });
    const { container } = renderPane("/repo/src/index.ts", "wt-active");

    await click(button(container, LABEL)!);

    expect(dispatchMock).toHaveBeenCalledWith(
      "worktree.openFileBrowser",
      expect.objectContaining({ worktreeId: "wt-real" }),
      { source: "user" }
    );
  });

  it("opens the deepest worktree when one is nested inside another", async () => {
    worktreeState.worktrees.set("wt-outer", { id: "wt-outer", path: "/repo" });
    worktreeState.worktrees.set("wt-inner", { id: "wt-inner", path: "/repo/nested" });
    const { container } = renderPane("/repo/nested/src/a.ts");

    await click(button(container, LABEL)!);

    expect(dispatchMock).toHaveBeenCalledWith(
      "worktree.openFileBrowser",
      { worktreeId: "wt-inner", revealPath: "src/a.ts", revealKind: "file" },
      { source: "user" }
    );
  });

  it("offers no button for a file outside every known worktree", async () => {
    worktreeState.worktrees.set("wt-1", { id: "wt-1", path: "/repo" });
    const { container } = renderPane("/elsewhere/a.ts");
    await act(async () => {});

    expect(button(container, LABEL)).toBeUndefined();
    // The OS reveal still works for it — that's the whole point of that button.
    expect(button(container, revealCopy().label)).toBeDefined();
  });

  // A sibling root that merely extends the worktree name is not inside it; a
  // raw startsWith would open the wrong tree at the mangled path "-other/a.ts".
  it("offers no button for a sibling directory sharing the root prefix", async () => {
    worktreeState.worktrees.set("wt-1", { id: "wt-1", path: "/repo" });
    const { container } = renderPane("/repo-other/src/a.ts");
    await act(async () => {});

    expect(button(container, LABEL)).toBeUndefined();
  });

  it("surfaces a failure inline and retries with the same structured args", async () => {
    worktreeState.worktrees.set("wt-1", { id: "wt-1", path: "/repo" });
    dispatchMock.mockResolvedValue({
      ok: false,
      error: { code: "EXECUTION_ERROR", message: "Worktree is gone" },
    });
    const { container } = renderPane("/repo/src/index.ts");
    await click(button(container, LABEL)!);

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Worktree is gone");
    // Tier 3 is pane-local — no global toast for a failure the pane already owns.
    expect(notifyMock).not.toHaveBeenCalled();

    dispatchMock.mockResolvedValue({ ok: true, result: undefined });
    dispatchMock.mockClear();
    await click(button(container, "Retry opening file browser")!);

    expect(dispatchMock).toHaveBeenCalledTimes(1);
    expect(dispatchMock).toHaveBeenCalledWith(
      "worktree.openFileBrowser",
      { worktreeId: "wt-1", revealPath: "src/index.ts", revealKind: "file" },
      { source: "user" }
    );
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  // toWorktreeRelative hands back its input unchanged for the root itself, so
  // a naive pass-through would ship revealPath "/repo" — which the action trims
  // to a bogus "repo" child instead of opening the root.
  it("omits revealPath when the file resolves to the worktree root", async () => {
    worktreeState.worktrees.set("wt-1", { id: "wt-1", path: "/repo" });
    const { container } = renderPane("/repo");

    await click(button(container, LABEL)!);

    expect(dispatchMock).toHaveBeenCalledWith(
      "worktree.openFileBrowser",
      { worktreeId: "wt-1", revealPath: undefined, revealKind: "file" },
      { source: "user" }
    );
  });

  // Per-target isolation: a worktree appearing or vanishing must not reset the
  // shared external-action state and free a pending sibling for a second launch.
  it("leaves a pending sibling target alone when the worktree list changes", async () => {
    worktreeState.worktrees.set("wt-1", { id: "wt-1", path: "/repo" });
    const gate = deferred();
    dispatchMock.mockReturnValue(gate.promise);
    const { container, rerender } = renderPane("/repo/src/index.ts");

    act(() => {
      button(container, "Open in editor")!.dispatchEvent(
        new MouseEvent("click", { bubbles: true })
      );
    });
    expect(dispatchMock).toHaveBeenCalledTimes(1);

    // A nested worktree appears, re-aiming the file-browser target only.
    worktreeState.worktrees.set("wt-nested", { id: "wt-nested", path: "/repo/src" });
    rerender(paneElement("/repo/src/index.ts"));

    // The editor is still in flight, so a second click must not launch again.
    act(() => {
      button(container, "Open in editor")!.dispatchEvent(
        new MouseEvent("click", { bubbles: true })
      );
    });
    expect(dispatchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      gate.resolve({ ok: true, result: undefined });
      await gate.promise;
    });
  });
});

// #11191: HTML files get the same Source/Rendered toggle as Markdown; rendered
// HTML routes to the sandboxed-iframe HtmlViewer.
describe("FilePane HTML Source/Rendered (#11191)", () => {
  // Hoisted, so its call history would otherwise carry across tests and let a
  // later assertion pass on an earlier test's click.
  beforeEach(() => {
    setMarkdownFontSizeMock.mockReset();
  });

  function renderPane(filePath: string, fileViewMode?: "source" | "rendered") {
    panelsById["file-1"] = { id: "file-1", kind: "file", filePath, fileViewMode };
    return render(
      <TooltipProvider>
        <FilePane
          id="file-1"
          title={filePath.split("/").pop() ?? filePath}
          isFocused={false}
          location="grid"
          onFocus={() => {}}
          onClose={() => {}}
        />
      </TooltipProvider>
    );
  }

  it("shows the Source/Rendered toggle for an .html file", async () => {
    renderPane("/repo/dist/report.html");
    // Segment labels are literal text; both appear only for renderable files.
    expect(await screen.findByText("Rendered")).toBeTruthy();
    expect(screen.getByText("Source")).toBeTruthy();
  });

  it("shows the toggle for a .htm file", async () => {
    renderPane("/repo/dist/page.htm");
    expect(await screen.findByText("Rendered")).toBeTruthy();
  });

  it("does not show the toggle for a non-renderable file (.css)", async () => {
    renderPane("/repo/src/index.css");
    // Wait for load to settle so we're not asserting on a pre-render frame.
    await screen.findByTestId("code-viewer-mock");
    expect(screen.queryByText("Rendered")).toBeNull();
  });

  it("routes rendered HTML to the sandboxed HtmlViewer with the minted preview URL", async () => {
    readMock.mockResolvedValue({
      content: "<h1>x</h1>",
      htmlPreviewUrl: "daintree-html://tok/report.html",
    });
    renderPane("/repo/dist/report.html", "rendered");
    const viewer = await screen.findByTestId("html-viewer-mock");
    // The URL from files:read must reach HtmlViewer's previewUrl prop.
    expect(viewer.getAttribute("data-preview-url")).toBe("daintree-html://tok/report.html");
    expect(screen.queryByTestId("code-viewer-mock")).toBeNull();
  });

  it("routes source HTML to the CodeViewer, not the HtmlViewer", async () => {
    renderPane("/repo/dist/report.html", "source");
    expect(await screen.findByTestId("code-viewer-mock")).toBeTruthy();
    expect(screen.queryByTestId("html-viewer-mock")).toBeNull();
  });

  it("passes htmlPreview:true to files:read for HTML files", async () => {
    renderPane("/repo/dist/report.html", "rendered");
    await waitFor(() =>
      expect(readMock).toHaveBeenCalledWith(
        expect.objectContaining({ path: "/repo/dist/report.html", htmlPreview: true })
      )
    );
  });

  it("passes htmlPreview:false to files:read for non-HTML files", async () => {
    renderPane("/repo/src/index.css");
    await waitFor(() =>
      expect(readMock).toHaveBeenCalledWith(
        expect.objectContaining({ path: "/repo/src/index.css", htmlPreview: false })
      )
    );
  });

  // #12134: the reading control is the mirror of Wrap — each owns the toolbar
  // slot in the mode it applies to, so neither surfaces where it does nothing.
  it("offers the text-size control for rendered Markdown only, carrying the global size", async () => {
    renderPane("/repo/docs/spec.md", "rendered");
    const control = await screen.findByTestId("markdown-text-size-mock");
    expect(control.getAttribute("data-value")).toBe("lg");
    expect(screen.queryByRole("button", { name: "Wrap long lines" })).toBeNull();

    await waitFor(() => expect(markdownViewerProps.current?.fontSize).toBe("lg"));

    // And the control's choice reaches the preference rather than a local
    // no-op: without this the host could hand it any type-correct callback.
    await act(async () => {
      control.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(setMarkdownFontSizeMock).toHaveBeenCalledWith("2xl");
  });

  it("hides it in Markdown Source, where the scale reaches nothing", async () => {
    renderPane("/repo/docs/spec.md", "source");
    await screen.findByTestId("markdown-viewer-mock");

    expect(screen.queryByTestId("markdown-text-size-mock")).toBeNull();
    expect(screen.queryByRole("button", { name: "Wrap long lines" })).not.toBeNull();
    // The rung must not reach CodeMirror through the shared viewer either.
    expect(markdownViewerProps.current?.fontSize).toBeUndefined();
  });

  it("hides it for rendered HTML and for a plain file, which have no prose to tune", async () => {
    renderPane("/repo/docs/page.html", "rendered");
    await screen.findByTestId("html-viewer-mock");
    expect(screen.queryByTestId("markdown-text-size-mock")).toBeNull();

    cleanup();
    renderPane("/repo/src/index.css", "source");
    await screen.findByTestId("code-viewer-mock");
    expect(screen.queryByTestId("markdown-text-size-mock")).toBeNull();
  });

  // #11587: images embedded in the document resolve to daintree-file:// URLs
  // built from path + root alone, so a rewritten image stays invisible unless the
  // pane advances a token. Refresh is the explicit path that has to move it.
  it("advances the rendered document's cache token on an explicit Refresh", async () => {
    renderPane("/repo/docs/spec.md", "rendered");
    await screen.findByTestId("markdown-viewer-mock");
    const before = markdownViewerProps.current?.cacheBust;
    // Both sides must be real values: an unthreaded prop would leave them
    // undefined, and a bare inequality would never notice.
    expect(before).toBeDefined();

    await act(async () => {
      screen
        .getByRole("button", { name: "Refresh" })
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    await waitFor(() => expect(markdownViewerProps.current?.cacheBust).not.toBe(before));
    expect(markdownViewerProps.current?.cacheBust).toBeDefined();
  });

  // The failure #11587 actually reports: an agent rewrites ./img/arch.png while
  // spec.md itself is untouched. Worktree ticks reach each image on their own
  // (#15678), but window focus regain covers a write no watcher saw, and the
  // re-read it triggers sees identical markdown — so the token has to move on
  // the focus itself, not on whether the bytes did.
  it("advances the token on window focus even when the markdown bytes are unchanged", async () => {
    renderPane("/repo/docs/spec.md", "rendered");
    await screen.findByTestId("markdown-viewer-mock");
    const before = markdownViewerProps.current?.cacheBust;
    expect(before).toBeDefined();
    const readsBefore = readMock.mock.calls.length;

    // A loaded file reloads silently, so window focus regain re-reads it. The
    // mocked read returns the same content both times — exactly the asset-only
    // rewrite this has to survive.
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });

    await waitFor(() => expect(readMock.mock.calls.length).toBeGreaterThan(readsBefore));
    await waitFor(() => expect(markdownViewerProps.current?.cacheBust).not.toBe(before));
    expect(markdownViewerProps.current?.cacheBust).toBeDefined();
  });

  // The toolbar's open button follows the file's type, as in the file
  // browser's viewer: HTML opens in the browser whichever view is showing.
  async function clickOpen(label: string) {
    const button = await screen.findByLabelText(label);
    await act(async () => {
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
  }

  it("opens rendered HTML in the browser, not the editor", async () => {
    renderPane("/repo/dist/report.html", "rendered");
    await clickOpen("Open in browser");
    expect(dispatchMock).toHaveBeenCalledWith(
      "file.openInBrowser",
      { path: "/repo/dist/report.html" },
      { source: "user" }
    );
  });

  it("opens source HTML in the browser too, as the file browser does (#16917)", async () => {
    renderPane("/repo/dist/report.html", "source");
    await clickOpen("Open in browser");
    expect(dispatchMock).toHaveBeenCalledWith(
      "file.openInBrowser",
      { path: "/repo/dist/report.html" },
      { source: "user" }
    );
    expect(screen.queryByLabelText("Open in editor")).toBeNull();
  });

  it("keeps a failed browser open, and its retry, on the browser after the view switches to source", async () => {
    dispatchMock.mockResolvedValue({
      ok: false,
      error: { code: "EXECUTION_ERROR", message: "Launch failed" },
    });
    const { container, rerender } = renderPane("/repo/dist/report.html", "rendered");
    await clickOpen("Open in browser");

    // Flip the live view to source. Same file, so the failure banner survives,
    // and its Retry still fires the browser open it owns.
    panelsById["file-1"] = {
      id: "file-1",
      kind: "file",
      filePath: "/repo/dist/report.html",
      fileViewMode: "source",
    };
    await act(async () => {
      rerender(
        <TooltipProvider>
          <FilePane
            id="file-1"
            title="report.html"
            isFocused={false}
            location="grid"
            onFocus={() => {}}
            onClose={() => {}}
          />
        </TooltipProvider>
      );
    });
    // The open target follows the file, not the view.
    expect(await screen.findByLabelText("Open in browser")).toBeTruthy();
    expect(screen.queryByLabelText("Open in editor")).toBeNull();

    // Cleared so the assertion can't be satisfied by the original failed open.
    dispatchMock.mockClear();
    const retry = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Retry")
    );
    await act(async () => {
      retry!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(dispatchMock).toHaveBeenCalledTimes(1);
    expect(dispatchMock).toHaveBeenCalledWith(
      "file.openInBrowser",
      { path: "/repo/dist/report.html" },
      { source: "user" }
    );
  });
});

// #16917: the file panel and the file browser's viewer answer the same file the
// same way — which app it opens in, and which mode it opens in when picked.
describe("FilePane parity with the file browser's viewer (#16917)", () => {
  function renderFile(filePath: string) {
    panelsById["file-1"] = { id: "file-1", kind: "file", filePath };
    return render(
      <TooltipProvider>
        <FilePane
          id="file-1"
          title={filePath.split("/").pop() ?? filePath}
          isFocused={false}
          location="grid"
          onFocus={() => {}}
          onClose={() => {}}
        />
      </TooltipProvider>
    );
  }

  it("opens a raster image in the default app rather than the editor", async () => {
    renderFile("/repo/assets/logo.png");
    const toolbar = await screen.findByRole("toolbar", { name: "File viewer controls" });
    expect(within(toolbar).queryByRole("button", { name: "Open in editor" })).toBeNull();

    await act(async () => {
      within(toolbar)
        .getByRole("button", { name: "Open in default app" })
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(dispatchMock).toHaveBeenCalledWith(
      "file.openInBrowser",
      { path: "/repo/assets/logo.png" },
      { source: "user" }
    );
  });

  it("keeps code on the editor", async () => {
    renderFile("/repo/src/index.ts");
    const toolbar = await screen.findByRole("toolbar", { name: "File viewer controls" });

    await act(async () => {
      within(toolbar)
        .getByRole("button", { name: "Open in editor" })
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(dispatchMock).toHaveBeenCalledWith(
      "file.openInEditor",
      { path: "/repo/src/index.ts" },
      { source: "user" }
    );
  });

  describe("picking a file", () => {
    function renderEmpty() {
      worktreeState.worktrees.set("wt-1", { id: "wt-1", path: "/repo", worktreeChanges: null });
      panelsById["file-1"] = { id: "file-1", kind: "file", worktreeId: "wt-1" };
      render(
        <TooltipProvider>
          <FilePane
            id="file-1"
            title="File"
            isFocused={false}
            location="grid"
            onFocus={() => {}}
            onClose={() => {}}
          />
        </TooltipProvider>
      );
    }

    // Source is left unset rather than written, so a built-in viewer can still
    // claim the file once it has loaded (#17336).
    it.each([
      ["docs/spec.md", "rendered"],
      ["dist/report.html", null],
      ["src/index.ts", null],
    ])(
      "opens %s in its type's own mode (%s, unset for Source), in the same write as the path",
      async (path, mode) => {
        searchMock.mockResolvedValue({ files: [path] });
        renderEmpty();
        const row = await screen.findByRole("option", { name: path });

        await act(async () => {
          row.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        });

        expect(setFilePanelPathMock).toHaveBeenCalledWith("file-1", `/repo/${path}`, mode);
        expect(setFileViewModeMock).not.toHaveBeenCalled();
      }
    );
  });
});

// #11255: a dialog host sizes to its content every frame, so swapping markdown
// source for the rendered chunk's skeleton collapsed the dialog and expanded it
// again once the document landed. FilePane pins the body's height across the
// swap and the rendered document releases it. The pin's own lifecycle is
// covered in useHeightHold.test.tsx; these cover FilePane's wiring — which
// toggles arm a pin, and that the release signal actually reaches it.
describe("FilePane rendered-swap height hold (#11255)", () => {
  const SOURCE_HEIGHT = 640;

  function stubHeight(node: HTMLElement) {
    // jsdom lays nothing out; give the pane the height a real source view would
    // have so the pin has something to measure.
    node.getBoundingClientRect = vi.fn<() => DOMRect>(() => ({
      height: SOURCE_HEIGHT,
      width: 0,
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }));
  }

  function seedPanel(filePath: string, fileViewMode: "source" | "rendered") {
    panelsById["file-1"] = { id: "file-1", kind: "file", filePath, fileViewMode };
  }

  function paneElement(location: "dialog" | "grid") {
    return (
      <TooltipProvider>
        <FilePane
          id="file-1"
          title="spec.md"
          isFocused={true}
          location={location}
          onFocus={() => {}}
          onClose={() => {}}
        />
      </TooltipProvider>
    );
  }

  async function renderPane(
    filePath: string,
    location: "dialog" | "grid",
    fileViewMode: "source" | "rendered" = "source"
  ) {
    seedPanel(filePath, fileViewMode);
    const view = render(paneElement(location));
    // Let files:read settle so the viewer branch is actually mounted.
    await waitFor(() => expect(readMock).toHaveBeenCalled());
    const body = await screen.findByTestId("file-pane-body");
    stubHeight(body);
    return { ...view, body };
  }

  async function clickToggle(label: string) {
    const button = screen.getByRole("radio", { name: label });
    await act(async () => {
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
  }

  it("pins the source height when a dialog switches markdown to rendered", async () => {
    const { body } = await renderPane("/repo/docs/spec.md", "dialog");

    await clickToggle("Rendered");

    expect(body.style.minHeight).toBe(`${SOURCE_HEIGHT}px`);
  });

  it("releases the pin once the rendered document reports its first commit", async () => {
    const { body, rerender } = await renderPane("/repo/docs/spec.md", "dialog");
    await clickToggle("Rendered");
    expect(body.style.minHeight).toBe(`${SOURCE_HEIGHT}px`);

    // The store mock is inert, so drive the mode change the way the real store
    // would and re-render through the same FilePane instance.
    seedPanel("/repo/docs/spec.md", "rendered");
    rerender(paneElement("dialog"));
    // The pin has to survive the swap itself — that is the whole point.
    expect(body.style.minHeight).toBe(`${SOURCE_HEIGHT}px`);

    const onRendered = markdownViewerProps.current?.onRendered;
    expect(onRendered).toBeTypeOf("function");

    vi.useFakeTimers();
    try {
      act(() => onRendered!());
      expect(body.style.minHeight).toBe(`${SOURCE_HEIGHT}px`);
      act(() => void vi.advanceTimersToNextFrame());
      act(() => void vi.advanceTimersToNextFrame());
    } finally {
      vi.useRealTimers();
    }

    expect(body.style.minHeight).toBe("");
  });

  it("drops the pin when the pane reverts to source before the document lands", async () => {
    const { body, rerender } = await renderPane("/repo/docs/spec.md", "dialog");
    await clickToggle("Rendered");
    expect(body.style.minHeight).toBe(`${SOURCE_HEIGHT}px`);

    seedPanel("/repo/docs/spec.md", "rendered");
    rerender(paneElement("dialog"));
    await clickToggle("Source");

    expect(setFileViewModeMock).toHaveBeenLastCalledWith("file-1", "source");
    expect(body.style.minHeight).toBe("");
  });

  it("drops the pin when the pane leaves the dialog for a layout-sized host", async () => {
    const { body, rerender } = await renderPane("/repo/docs/spec.md", "dialog");
    await clickToggle("Rendered");
    expect(body.style.minHeight).toBe(`${SOURCE_HEIGHT}px`);

    rerender(paneElement("grid"));

    expect(body.style.minHeight).toBe("");
  });

  it("leaves a grid panel unpinned — its cell height is layout-owned, not content-driven", async () => {
    const { body } = await renderPane("/repo/docs/spec.md", "grid");

    await clickToggle("Rendered");

    // The toggle still did its job; only the pin is scoped away.
    expect(setFileViewModeMock).toHaveBeenLastCalledWith("file-1", "rendered");
    expect(body.style.minHeight).toBe("");
  });

  it("leaves HTML alone — its preview frame owns its own height", async () => {
    const { body } = await renderPane("/repo/dist/report.html", "dialog");

    await clickToggle("Rendered");

    expect(setFileViewModeMock).toHaveBeenLastCalledWith("file-1", "rendered");
    expect(body.style.minHeight).toBe("");
  });
});

// #16877: a viewer dialog's pane and the grid pane under it are both focused,
// so only the one inside the modal that holds the keys may open its find bar.
describe("FilePane Cmd+F under a modal (#16877)", () => {
  it("keeps a covered pane's find bar shut and opens the one inside the modal", async () => {
    codeOpenSearchMock.mockClear();
    panelsById["file-1"] = { id: "file-1", kind: "file", filePath: "/repo/src/a.ts" };
    const { container } = render(
      <TooltipProvider>
        <FilePane
          id="file-1"
          title="a.ts"
          isFocused={true}
          location="grid"
          onFocus={() => {}}
          onClose={() => {}}
        />
      </TooltipProvider>
    );
    await screen.findByTestId("code-viewer-mock");

    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    const button = document.createElement("button");
    modal.appendChild(button);
    document.body.appendChild(modal);
    try {
      button.focus();
      window.dispatchEvent(new Event("daintree:find-in-panel"));
      expect(codeOpenSearchMock).not.toHaveBeenCalled();

      modal.appendChild(container);
      button.focus();
      window.dispatchEvent(new Event("daintree:find-in-panel"));
      expect(codeOpenSearchMock).toHaveBeenCalledTimes(1);
    } finally {
      document.body.appendChild(container);
      modal.remove();
    }
  });
});

// #11274: a file with local worktree changes gets a third "Diff" option, so the
// user can see what changed without leaving the viewer. Availability is derived
// per file — Rendered and Diff are independent capabilities.
describe("FilePane diff mode (#11274)", () => {
  const WORKTREE_ID = "wt-1";
  const WORKTREE_PATH = "/repo";

  function seedWorktree(changes: Array<{ path: string; status: GitStatus }> | null) {
    const worktree: WorktreeLike = {
      id: WORKTREE_ID,
      path: WORKTREE_PATH,
      worktreeChanges: changes === null ? null : { changes },
    };
    worktreeState.worktrees.set(WORKTREE_ID, worktree);
  }

  function paneElement(isFocused = false) {
    return (
      <TooltipProvider>
        <FilePane
          id="file-1"
          title="index.ts"
          isFocused={isFocused}
          location="grid"
          onFocus={() => {}}
          onClose={() => {}}
        />
      </TooltipProvider>
    );
  }

  async function renderPane(options: {
    filePath?: string;
    worktreeId?: string | undefined;
    fileViewMode?: string;
    isFocused?: boolean;
  }) {
    const filePath = options.filePath ?? "/repo/src/index.ts";
    panelsById["file-1"] = {
      id: "file-1",
      kind: "file",
      filePath,
      worktreeId: "worktreeId" in options ? options.worktreeId : WORKTREE_ID,
      fileViewMode: options.fileViewMode,
    };
    const view = render(paneElement(options.isFocused));
    // Flush the file read and the lazy diff chunk so no state update lands
    // outside act(). Can't wait on readMock — an image short-circuits before it.
    await act(async () => {});
    return view;
  }

  function toggleLabels(): string[] {
    return screen
      .queryAllByRole("radio")
      .map((b) => b.textContent ?? "")
      .filter((label) => label === "Source" || label === "Rendered" || label === "Diff");
  }

  function lastSubject(): DiffSubjectLike | null {
    const call = useDiffContentMock.mock.calls.at(-1);
    if (!call) throw new Error("useDiffContent was never called");
    return call[0];
  }

  describe("capability matrix", () => {
    it("offers no toggle for a plain unchanged file", async () => {
      await renderPane({ filePath: "/repo/src/index.ts" });
      expect(toggleLabels()).toEqual([]);
    });

    it("offers Source and Diff for a changed non-renderable file", async () => {
      seedWorktree([{ path: "/repo/src/index.ts", status: "modified" }]);
      await renderPane({ filePath: "/repo/src/index.ts" });
      expect(toggleLabels()).toEqual(["Source", "Diff"]);
    });

    it("offers Source and Rendered for an unchanged markdown file", async () => {
      await renderPane({ filePath: "/repo/docs/spec.md" });
      expect(toggleLabels()).toEqual(["Source", "Rendered"]);
    });

    it("offers all three, Diff last, for a changed markdown file", async () => {
      seedWorktree([{ path: "/repo/docs/spec.md", status: "modified" }]);
      await renderPane({ filePath: "/repo/docs/spec.md" });
      expect(toggleLabels()).toEqual(["Source", "Rendered", "Diff"]);
    });
  });

  describe("video preview (#11382)", () => {
    // FileVideoPreview fetch()es the bytes and plays a blob object URL —
    // Chromium's custom-scheme media loader can't do follow-up range requests
    // (electron#51442) — so the suite stubs the fetch/object-URL boundary.
    const videoFetchMock = vi.fn();
    const realFetch = globalThis.fetch;
    beforeEach(() => {
      videoFetchMock.mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers(),
        blob: () => Promise.resolve(new Blob(["x"])),
      });
      vi.stubGlobal("fetch", videoFetchMock);
      URL.createObjectURL = vi.fn(() => "blob:app://daintree/video-preview");
      URL.revokeObjectURL = vi.fn();
    });
    afterEach(() => {
      vi.stubGlobal("fetch", realFetch);
      videoFetchMock.mockReset();
    });

    it("renders a <video> for a playable container without reading the file as text", async () => {
      const { container } = await renderPane({ filePath: "/repo/media/demo.mp4" });

      await waitFor(() => expect(container.querySelector("video")).not.toBeNull());
      // The size probe goes to daintree-file://, the bytes stream from
      // daintree-media://; the text-read IPC path (whose 500 KB cap produced
      // the misleading error) must never run.
      expect(String(videoFetchMock.mock.calls[0]?.[0])).toContain("daintree-file://");
      expect(container.querySelector("video")?.getAttribute("src")).toMatch(/^daintree-media:\/\//);
      expect(readMock).not.toHaveBeenCalled();
    });

    it("shows a format message for a container Chromium can't demux, not the size cap", async () => {
      const { container } = await renderPane({ filePath: "/repo/media/demo.mov" });

      expect(container.querySelector("video")).toBeNull();
      expect(readMock).not.toHaveBeenCalled();
      expect(screen.getByText(/Can't play this video format/)).toBeTruthy();
    });
  });

  describe("audio preview (#11425)", () => {
    // Same fetch-to-blob boundary as video above: audio rides the identical
    // protocol path because electron#51442 covers <audio> too.
    const audioFetchMock = vi.fn();
    // Captured while the describe body runs, before any beforeEach has swapped
    // them — vi.spyOn would hand back the video suite's own unrestored mock,
    // and unstubAllGlobals never restores a directly assigned URL method.
    const realCreateObjectURL = URL.createObjectURL;
    const realRevokeObjectURL = URL.revokeObjectURL;
    const realFetch = globalThis.fetch;
    beforeEach(() => {
      audioFetchMock.mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers(),
        blob: () => Promise.resolve(new Blob(["x"])),
      });
      vi.stubGlobal("fetch", audioFetchMock);
      URL.createObjectURL = vi.fn(() => "blob:app://daintree/audio-preview");
      URL.revokeObjectURL = vi.fn();
    });
    afterEach(() => {
      vi.stubGlobal("fetch", realFetch);
      URL.createObjectURL = realCreateObjectURL;
      URL.revokeObjectURL = realRevokeObjectURL;
      audioFetchMock.mockReset();
    });

    it("renders an <audio> for a playable format without reading the file as text", async () => {
      const { container } = await renderPane({ filePath: "/repo/media/track.mp3" });

      await waitFor(() => expect(container.querySelector("audio")).not.toBeNull());
      // The text-read IPC path is what produced "Binary file — cannot display".
      expect(String(audioFetchMock.mock.calls[0]?.[0])).toContain("daintree-file://");
      expect(container.querySelector("audio")?.getAttribute("src")).toMatch(/^daintree-media:\/\//);
      expect(readMock).not.toHaveBeenCalled();
    });

    it("shows a format message for audio Chromium can't decode, not the binary error", async () => {
      const { container } = await renderPane({ filePath: "/repo/media/track.wma" });

      expect(container.querySelector("audio")).toBeNull();
      expect(readMock).not.toHaveBeenCalled();
      expect(screen.getByText(/Can't play this audio format/)).toBeTruthy();
    });

    it("hides Retry for an unsupported audio format, since it can never succeed", async () => {
      await renderPane({ filePath: "/repo/media/track.aiff" });

      expect(screen.getByText(/Can't play this audio format/)).toBeTruthy();
      expect(screen.queryByText("Retry")).toBeNull();
    });

    it("names a decode failure and offers Retry, which reloads the player", async () => {
      const { container } = await renderPane({ filePath: "/repo/media/track.mp3" });
      await waitFor(() => expect(container.querySelector("audio")).not.toBeNull());

      // A playable extension can still hold a codec Chromium lacks; that's a
      // real failure the pane must name rather than leaving a dead control.
      fireEvent.error(container.querySelector("audio")!);

      expect(container.querySelector("audio")).toBeNull();
      expect(screen.getByText(/audio file couldn't be played/i)).toBeTruthy();

      // Unlike an unsupported extension, this one CAN succeed on a retry.
      fireEvent.click(screen.getByText("Retry"));
      await waitFor(() => expect(container.querySelector("audio")).not.toBeNull());
      expect(audioFetchMock.mock.calls.length).toBeGreaterThan(1);
    });
  });

  describe("PDF preview (#11427)", () => {
    // The frame mounts only once a HEAD on its URL answers 200 (#12598). Only
    // `fetch` is restored: `vi.unstubAllGlobals()` would also strip what
    // vitest.setup.ts installs for every later test.
    const pdfProbeMock = vi.fn();
    const realFetch = globalThis.fetch;
    beforeEach(() => {
      pdfProbeMock.mockResolvedValue({ ok: true, status: 200 });
      vi.stubGlobal("fetch", pdfProbeMock);
    });
    afterEach(() => {
      pdfProbeMock.mockReset();
      vi.stubGlobal("fetch", realFetch);
    });

    function buttonByText(container: HTMLElement, text: string): HTMLButtonElement | undefined {
      return Array.from(container.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === text
      );
    }

    async function clickButton(el: HTMLElement) {
      await act(async () => {
        el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
    }

    it("frames the PDF scheme instead of reading the file as text", async () => {
      const { container } = await renderPane({ filePath: "/repo/docs/spec.pdf" });

      const frame = await waitFor(() => {
        const found = container.querySelector("iframe");
        if (!found) throw new Error("no iframe yet");
        return found;
      });
      // The text-read IPC path is what produced "Binary file — cannot display";
      // a PDF must short-circuit before it ever runs.
      expect(readMock).not.toHaveBeenCalled();
      const src = new URL(frame.getAttribute("src") ?? "");
      expect(src.protocol).toBe("daintree-pdf:");
      expect(src.searchParams.get("path")).toBe("/repo/docs/spec.pdf");
    });

    it("mounts the frame credentialless and unsandboxed", async () => {
      const { container } = await renderPane({ filePath: "/repo/docs/spec.pdf" });

      const frame = await waitFor(() => {
        const found = container.querySelector("iframe");
        if (!found) throw new Error("no iframe yet");
        return found;
      });
      expect(frame.hasAttribute("credentialless")).toBe(true);
      expect(frame.hasAttribute("sandbox")).toBe(false);
    });

    describe("when the document can't be framed (#12598)", () => {
      it("lands in the error state with the preview's reason instead of a blank frame", async () => {
        seedWorktree([]);
        pdfProbeMock.mockResolvedValue({ ok: false, status: 413 });
        const { container } = await renderPane({ filePath: "/repo/docs/huge.pdf" });

        await waitFor(() => expect(buttonByText(container, "Retry")).toBeDefined());
        expect(container.querySelector("iframe")).toBeNull();
        const message = container.querySelector(
          '[data-testid="file-pane-unavailable"]'
        )?.textContent;
        expect(message).toBeTruthy();
        // The code is shared with the text path, whose message names its own
        // 500 KB ceiling — a PDF refused under a different cap must not borrow it.
        expect(message).not.toContain(FILE_READ_ERROR_MESSAGES.FILE_TOO_LARGE);
      });

      it("always offers the guarded reveal beside the open, which a link out of the root defeats", async () => {
        // Containment here is lexical; the OS open checks the canonical path,
        // so `/repo/report.pdf` linking outside every root passes one and fails
        // the other. Reveal is the route that still reaches such a file.
        seedWorktree([]);
        pdfProbeMock.mockResolvedValue({ ok: false, status: 404 });
        const { container } = await renderPane({ filePath: "/repo/docs/report.pdf" });

        await waitFor(() => expect(buttonByText(container, "Retry")).toBeDefined());
        expect(buttonByText(container, "Open in default app")).toBeDefined();
        const reveal = buttonByText(container, revealCopy().label);
        if (!reveal) throw new Error("no reveal action in the error state");
        await clickButton(reveal);

        expect(dispatchMock).toHaveBeenCalledWith(
          "file.showItemInFolder",
          { path: "/repo/docs/report.pdf", allowOutsideRoots: true },
          { source: "user" }
        );
      });

      it("offers to open a PDF inside a governed root in the default app", async () => {
        seedWorktree([]);
        pdfProbeMock.mockResolvedValue({ ok: false, status: 413 });
        const { container } = await renderPane({ filePath: "/repo/docs/huge.pdf" });

        const open = await waitFor(() => {
          const found = buttonByText(container, "Open in default app");
          if (!found) throw new Error("no default-app action yet");
          return found;
        });
        await clickButton(open);

        expect(dispatchMock).toHaveBeenCalledWith(
          "file.openInBrowser",
          { path: "/repo/docs/huge.pdf" },
          { source: "user" }
        );
      });

      it("offers the guarded reveal instead for a PDF no project owns", async () => {
        // The OS open is root-contained and would refuse this file outright;
        // reveal carries the out-of-root fallback, so it is the way out here.
        pdfProbeMock.mockResolvedValue({ ok: false, status: 413 });
        const { container } = await renderPane({
          filePath: "/elsewhere/huge.pdf",
          worktreeId: undefined,
        });

        await waitFor(() => expect(buttonByText(container, "Retry")).toBeDefined());
        expect(buttonByText(container, "Open in default app")).toBeUndefined();
        const reveal = buttonByText(container, revealCopy().label);
        if (!reveal) throw new Error("no reveal action in the error state");
        await clickButton(reveal);

        expect(dispatchMock).toHaveBeenCalledWith(
          "file.showItemInFolder",
          { path: "/elsewhere/huge.pdf", allowOutsideRoots: true },
          { source: "user" }
        );
      });

      it("names a failed default-app open for what it tried, not for a browser", async () => {
        seedWorktree([]);
        pdfProbeMock.mockResolvedValue({ ok: false, status: 404 });
        dispatchMock.mockResolvedValue({
          ok: false,
          error: { code: "EXECUTION_ERROR", message: "No application" },
        });
        const { container } = await renderPane({ filePath: "/repo/docs/gone.pdf" });

        const open = await waitFor(() => {
          const found = buttonByText(container, "Open in default app");
          if (!found) throw new Error("no default-app action yet");
          return found;
        });
        await clickButton(open);

        await waitFor(() => expect(screen.queryByText("No application")).not.toBeNull());
        expect(screen.queryByText(/open in browser/i)).toBeNull();
      });

      it("retries by probing the document again, and frames it once it is admitted", async () => {
        seedWorktree([]);
        pdfProbeMock.mockResolvedValueOnce({ ok: false, status: 404 });
        const { container } = await renderPane({ filePath: "/repo/docs/spec.pdf" });

        const retry = await waitFor(() => {
          const found = buttonByText(container, "Retry");
          if (!found) throw new Error("no retry yet");
          return found;
        });
        await clickButton(retry);

        await waitFor(() => expect(container.querySelector("iframe")).not.toBeNull());
        expect(pdfProbeMock).toHaveBeenCalledTimes(2);
      });

      it("never hands a binary to the OS default app, which may execute it", async () => {
        seedWorktree([]);
        readMock.mockRejectedValueOnce(new ClientAppError("BINARY_FILE", "binary"));
        const { container } = await renderPane({ filePath: "/repo/bin/blob.bin" });

        // Reveal is its way out; a Retry could never turn a binary into text.
        await waitFor(() => expect(buttonByText(container, revealCopy().label)).toBeDefined());
        expect(buttonByText(container, "Open in default app")).toBeUndefined();
        expect(buttonByText(container, "Retry")).toBeUndefined();
      });
    });
  });

  describe("change lookup", () => {
    it("does not match a different file in the same worktree", async () => {
      seedWorktree([{ path: "/repo/src/other.ts", status: "modified" }]);
      await renderPane({ filePath: "/repo/src/index.ts" });
      expect(toggleLabels()).toEqual([]);
    });

    // Whether a file has local changes is a fact about where it lives, not
    // about the panel's binding — which file.openPanel stamps with the *active*
    // worktree even when it resolved the path against a different root.
    it("finds the change through containment when the panel carries no worktree id", async () => {
      seedWorktree([{ path: "/repo/src/index.ts", status: "modified" }]);
      await renderPane({ filePath: "/repo/src/index.ts", worktreeId: undefined });
      expect(toggleLabels()).toContain("Diff");
    });

    it("finds the change when the panel is bound to a different worktree", async () => {
      seedWorktree([{ path: "/repo/src/index.ts", status: "modified" }]);
      worktreeState.worktrees.set("wt-other", {
        id: "wt-other",
        path: "/other",
        worktreeChanges: { changes: [] },
      });
      await renderPane({ filePath: "/repo/src/index.ts", worktreeId: "wt-other" });
      expect(toggleLabels()).toContain("Diff");
    });

    it("offers no Diff for a file inside no known worktree", async () => {
      seedWorktree([{ path: "/repo/src/index.ts", status: "modified" }]);
      await renderPane({ filePath: "/elsewhere/src/index.ts" });
      expect(toggleLabels()).toEqual([]);
    });

    // Deepest root wins, so a file in a nested worktree diffs against that
    // worktree rather than its parent — which may not list it as changed.
    it("prefers the deepest containing worktree", async () => {
      worktreeState.worktrees.set("wt-outer", {
        id: "wt-outer",
        path: "/repo",
        worktreeChanges: { changes: [] },
      });
      worktreeState.worktrees.set("wt-inner", {
        id: "wt-inner",
        path: "/repo/nested",
        worktreeChanges: { changes: [{ path: "src/index.ts", status: "added" }] },
      });
      await renderPane({ filePath: "/repo/nested/src/index.ts", fileViewMode: "diff" });

      expect(lastSubject()).toEqual({
        source: "working-tree",
        worktreePath: "/repo/nested",
        filePath: "src/index.ts",
        status: "added",
      });
    });

    // A sibling root that merely extends the worktree name must not read as
    // "inside" it — the trap `isPathInside` exists to close.
    it("offers no Diff for a file in a sibling directory sharing the root prefix", async () => {
      seedWorktree([{ path: "/repo-other/src/index.ts", status: "modified" }]);
      await renderPane({ filePath: "/repo-other/src/index.ts" });
      expect(toggleLabels()).toEqual([]);
    });

    it("offers no Diff when the worktree reports a null change list", async () => {
      seedWorktree(null);
      await renderPane({ filePath: "/repo/src/index.ts" });
      expect(toggleLabels()).toEqual([]);
    });
  });

  describe("mode clamping", () => {
    it("falls back to source when a persisted diff mode has no local change", async () => {
      await renderPane({ filePath: "/repo/src/index.ts", fileViewMode: "diff" });
      expect(await screen.findByTestId("code-viewer-mock")).toBeTruthy();
      expect(screen.queryByTestId("diff-viewer-mock")).toBeNull();
    });

    it("falls back to source when a persisted rendered mode has no renderable file", async () => {
      await renderPane({ filePath: "/repo/src/index.ts", fileViewMode: "rendered" });
      expect(await screen.findByTestId("code-viewer-mock")).toBeTruthy();
    });

    // The two capabilities must not authorize each other: a renderable file is
    // not thereby diffable, and a changed file is not thereby renderable.
    it("falls back to source for a persisted diff mode on an unchanged markdown file", async () => {
      await renderPane({ filePath: "/repo/docs/spec.md", fileViewMode: "diff" });
      expect(screen.queryByTestId("diff-viewer-mock")).toBeNull();
      expect(lastSubject()).toBeNull();
    });

    it("falls back to source for a persisted rendered mode on a changed non-renderable file", async () => {
      seedWorktree([{ path: "/repo/src/index.ts", status: "modified" }]);
      await renderPane({ filePath: "/repo/src/index.ts", fileViewMode: "rendered" });
      expect(await screen.findByTestId("code-viewer-mock")).toBeTruthy();
      expect(screen.queryByTestId("markdown-viewer-mock")).toBeNull();
    });

    // The clamp is derived, not written back: a poll that transiently drops the
    // change must not erase the mode the user picked.
    it("never writes the fallback back to panel state", async () => {
      await renderPane({ filePath: "/repo/src/index.ts", fileViewMode: "diff" });
      expect(setFileViewModeMock).not.toHaveBeenCalled();
    });

    it("honours a persisted diff mode once the file is locally changed", async () => {
      seedWorktree([{ path: "/repo/src/index.ts", status: "modified" }]);
      useDiffContentMock.mockReturnValue({
        content: "@@ -1 +1 @@",
        stale: false,
        retry: vi.fn(),
      });
      await renderPane({ filePath: "/repo/src/index.ts", fileViewMode: "diff" });
      expect(await screen.findByTestId("diff-viewer-mock")).toBeTruthy();
    });
  });

  // Every other diff test seeds the mode directly, so a toggle that never
  // dispatched "diff" would leave them all green.
  describe("selecting the option", () => {
    it("asks the store for diff mode when the Diff segment is clicked", async () => {
      seedWorktree([{ path: "/repo/src/index.ts", status: "modified" }]);
      await renderPane({ filePath: "/repo/src/index.ts" });

      await act(async () => {
        screen
          .getByRole("radio", { name: "Diff" })
          .dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });

      expect(setFileViewModeMock).toHaveBeenLastCalledWith("file-1", "diff");
    });
  });

  // Leaving diff lands on source cached before the edit that prompted it.
  describe("returning to source", () => {
    it("re-reads the file when the mode leaves diff", async () => {
      seedWorktree([{ path: "/repo/src/index.ts", status: "modified" }]);
      useDiffContentMock.mockReturnValue({ content: "@@ -1 +1 @@", stale: false, retry: vi.fn() });
      const { rerender } = await renderPane({
        filePath: "/repo/src/index.ts",
        fileViewMode: "diff",
      });
      const readCallsBefore = readMock.mock.calls.length;

      panelsById["file-1"] = {
        id: "file-1",
        kind: "file",
        filePath: "/repo/src/index.ts",
        worktreeId: WORKTREE_ID,
        fileViewMode: "source",
      };
      await act(async () => {
        rerender(paneElement());
      });

      expect(readMock.mock.calls.length).toBeGreaterThan(readCallsBefore);
    });
  });

  describe("diff subject", () => {
    it("passes the worktree-relative path and the exact stored status", async () => {
      seedWorktree([{ path: "/repo/src/index.ts", status: "added" }]);
      await renderPane({ filePath: "/repo/src/index.ts", fileViewMode: "diff" });

      expect(lastSubject()).toEqual({
        source: "working-tree",
        worktreePath: WORKTREE_PATH,
        filePath: "src/index.ts",
        status: "added",
      });
    });

    it("passes no subject while Source is the live mode", async () => {
      seedWorktree([{ path: "/repo/src/index.ts", status: "modified" }]);
      await renderPane({ filePath: "/repo/src/index.ts", fileViewMode: "source" });
      expect(lastSubject()).toBeNull();
    });
  });

  // The viewer joins its rootPath with the diff's worktree-relative paths to
  // build the open-in-editor target, so the root has to be the very worktree the
  // diff was fetched against — never the one the panel happens to be stamped
  // with, which containment resolution exists precisely to override.
  describe("diff viewer root", () => {
    function viewerRoot(): string | null {
      return screen.getByTestId("diff-viewer-mock").getAttribute("data-root");
    }

    async function renderDiff(options: { filePath: string; worktreeId?: string | undefined }) {
      useDiffContentMock.mockReturnValue({ content: "@@ -1 +1 @@", stale: false, retry: vi.fn() });
      await renderPane({ ...options, fileViewMode: "diff" });
      expect(await screen.findByTestId("diff-viewer-mock")).toBeTruthy();
    }

    it("roots the viewer at the resolved worktree, not the panel's stamped one", async () => {
      // Panel is stamped with the outer worktree; the file lives in the nested
      // one, so the relative paths in the diff are relative to the nested root.
      worktreeState.worktrees.set(WORKTREE_ID, {
        id: WORKTREE_ID,
        path: WORKTREE_PATH,
        worktreeChanges: { changes: [] },
      });
      worktreeState.worktrees.set("wt-inner", {
        id: "wt-inner",
        path: "/repo/nested",
        worktreeChanges: { changes: [{ path: "src/index.ts", status: "modified" }] },
      });

      await renderDiff({ filePath: "/repo/nested/src/index.ts" });

      expect(viewerRoot()).toBe(lastSubject()?.worktreePath);
      expect(viewerRoot()).not.toBe(WORKTREE_PATH);
    });

    it("roots the viewer by containment when the panel carries no worktree id", async () => {
      seedWorktree([{ path: "/repo/src/index.ts", status: "modified" }]);

      await renderDiff({ filePath: "/repo/src/index.ts", worktreeId: undefined });

      // Without containment this would be the empty string, leaving the viewer
      // to join a bare relative path.
      expect(viewerRoot()).toBe(lastSubject()?.worktreePath);
      expect(viewerRoot()).toBeTruthy();
    });
  });

  // The diff branch deliberately precedes every load-state branch: these files
  // can never satisfy the source reader, yet their diff is the whole point.
  describe("rendering ahead of the source read", () => {
    it("renders the diff for a deleted file whose source read fails", async () => {
      readMock.mockRejectedValue(
        Object.assign(new Error("gone"), { code: "NOT_FOUND", isClientAppError: true })
      );
      seedWorktree([{ path: "/repo/src/index.ts", status: "deleted" }]);
      useDiffContentMock.mockReturnValue({
        content: "@@ -1 +0,0 @@",
        stale: false,
        retry: vi.fn(),
      });
      await renderPane({ filePath: "/repo/src/index.ts", fileViewMode: "diff" });

      expect(await screen.findByTestId("diff-viewer-mock")).toBeTruthy();
      // Exclusivity, not just presence: the read error must not render beside it.
      expect(screen.queryByText(FILE_READ_ERROR_MESSAGES.NOT_FOUND)).toBeNull();
    });

    it("renders the diff for an image rather than its preview", async () => {
      seedWorktree([{ path: "/repo/assets/logo.png", status: "modified" }]);
      useDiffContentMock.mockReturnValue({
        content: "Binary files differ",
        stale: false,
        retry: vi.fn(),
      });
      const { container } = await renderPane({
        filePath: "/repo/assets/logo.png",
        fileViewMode: "diff",
      });

      expect(await screen.findByTestId("diff-viewer-mock")).toBeTruthy();
      expect(container.querySelector("img")).toBeNull();
    });
  });

  // Diff mode had no wrap control at all before #12170: the only wrap button in
  // this toolbar was gated to `isMarkdown && viewMode === "source"`, so a
  // markdown file's diff — the case that needs wrapping most — had no reachable
  // toggle.
  describe("diff-mode wrap toggle (#12170)", () => {
    function wrapButton(): HTMLElement {
      return screen.getByRole("button", { name: "Wrap long lines" });
    }

    function viewerWrap(): string | null {
      return screen.getByTestId("diff-viewer-mock").getAttribute("data-wrap-lines");
    }

    async function renderDiff(filePath: string) {
      seedWorktree([{ path: filePath, status: "modified" }]);
      useDiffContentMock.mockReturnValue({ content: "@@ -1 +1 @@", stale: false, retry: vi.fn() });
      await renderPane({ filePath, fileViewMode: "diff" });
      expect(await screen.findByTestId("diff-viewer-mock")).toBeTruthy();
    }

    it("wraps a markdown diff on first render with nothing stored", async () => {
      await renderDiff("/repo/docs/spec.md");

      expect(viewerWrap()).toBe("true");
      expect(wrapButton().getAttribute("aria-pressed")).toBe("true");
    });

    it("offers the toggle for a non-markdown file too, unwrapped by default", async () => {
      await renderDiff("/repo/src/index.ts");

      expect(wrapButton()).toBeTruthy();
      expect(viewerWrap()).toBe("false");
      expect(wrapButton().getAttribute("aria-pressed")).toBe("false");
    });

    it("writes the opposite of the effective value, not of the stored one", async () => {
      await renderDiff("/repo/docs/spec.md");

      fireEvent.click(wrapButton());

      expect(setDiffWrapLinesMock).toHaveBeenCalledWith(false);
    });

    it("honours an explicit override over the file type", async () => {
      preferences.diffWrapLines = false;
      await renderDiff("/repo/docs/spec.md");

      expect(viewerWrap()).toBe("false");
    });

    it("stays out of the other view modes, which keep their own controls", async () => {
      // Source view's wrap button is the markdown one, on a different
      // preference; diff's must not appear beside it or double up on the slot.
      seedWorktree([{ path: "/repo/docs/spec.md", status: "modified" }]);
      await renderPane({ filePath: "/repo/docs/spec.md", fileViewMode: "source" });

      fireEvent.click(wrapButton());
      expect(setMarkdownWrapLinesMock).toHaveBeenCalledWith(true);
      expect(setDiffWrapLinesMock).not.toHaveBeenCalled();
      expect(screen.getAllByRole("button", { name: "Wrap long lines" }).length).toBe(1);
    });

    it("offers the toggle for an image diff, which renders as text like any other", async () => {
      // The button is deliberately ungated by file type here, unlike the diff
      // panel's: this pane's diff branch precedes every load-state branch, so a
      // PNG shows a text diff rather than a preview. Gating it the way DiffPane
      // does would silently strip the control from those diffs.
      seedWorktree([{ path: "/repo/assets/logo.png", status: "modified" }]);
      useDiffContentMock.mockReturnValue({
        content: "Binary files differ",
        stale: false,
        retry: vi.fn(),
      });
      await renderPane({ filePath: "/repo/assets/logo.png", fileViewMode: "diff" });
      expect(await screen.findByTestId("diff-viewer-mock")).toBeTruthy();

      expect(wrapButton().getAttribute("aria-pressed")).toBe("false");
      expect(viewerWrap()).toBe("false");

      fireEvent.click(wrapButton());
      expect(setDiffWrapLinesMock).toHaveBeenCalledWith(true);
    });

    it("honours an explicit `true` on a code file", async () => {
      preferences.diffWrapLines = true;
      await renderDiff("/repo/src/index.ts");

      expect(viewerWrap()).toBe("true");
      expect(wrapButton().getAttribute("aria-pressed")).toBe("true");
    });
  });

  // The diff panel's size preference reaches this surface's diff too (#16917).
  describe("diff font size", () => {
    function bodyFontSize(): string {
      return screen.getByTestId("file-pane-body").style.getPropertyValue("--diff-font-size");
    }

    it.each<DiffFontSize>(["s", "l"])(
      "sizes the diff by the shared diffFontSize preference (%s)",
      async (size) => {
        preferences.diffFontSize = size;
        seedWorktree([{ path: "/repo/src/index.ts", status: "modified" }]);
        useDiffContentMock.mockReturnValue({
          content: "@@ -1 +1 @@",
          stale: false,
          retry: vi.fn(),
        });
        await renderPane({ filePath: "/repo/src/index.ts", fileViewMode: "diff" });
        expect(await screen.findByTestId("diff-viewer-mock")).toBeTruthy();

        expect(bodyFontSize()).toBe(diffFontStyle(size)["--diff-font-size"]);
      }
    );

    it("leaves Source untouched by the diff's size", async () => {
      preferences.diffFontSize = "l";
      seedWorktree([{ path: "/repo/src/index.ts", status: "modified" }]);
      await renderPane({ filePath: "/repo/src/index.ts", fileViewMode: "source" });
      expect(await screen.findByTestId("code-viewer-mock")).toBeTruthy();

      expect(bodyFontSize()).toBe("");
    });
  });

  // A commit or revert leaves the file clean and takes Diff, and its segment,
  // out from under whoever was holding it; focus must not fall to <body> (#16917).
  describe("focus when Diff vanishes", () => {
    async function renderDiff(filePath: string, isFocused: boolean) {
      seedWorktree([{ path: filePath, status: "modified" }]);
      useDiffContentMock.mockReturnValue({ content: "@@ -1 +1 @@", stale: false, retry: vi.fn() });
      return renderPane({ filePath, fileViewMode: "diff", isFocused });
    }

    async function renderFocusedDiff(filePath: string, isFocused: boolean) {
      const view = await renderDiff(filePath, isFocused);
      const diffSegment = screen.getByRole("radio", { name: "Diff" });
      act(() => diffSegment.focus());
      expect(document.activeElement).toBe(diffSegment);
      return view;
    }

    function expectDiffGone() {
      expect(screen.queryByRole("radio", { name: "Diff" })).toBeNull();
      expect(screen.getByRole("radio", { name: "Source" }).getAttribute("aria-checked")).toBe(
        "true"
      );
    }

    async function goClean(rerender: (ui: ReactNode) => void, isFocused: boolean) {
      seedWorktree([]);
      await act(async () => {
        rerender(paneElement(isFocused));
      });
    }

    it("lands on the selected segment when the toggle survives", async () => {
      const { rerender } = await renderFocusedDiff("/repo/docs/spec.md", true);

      await goClean(rerender, true);

      expect(screen.queryByRole("radio", { name: "Diff" })).toBeNull();
      expect(document.activeElement).toBe(screen.getByRole("radio", { name: "Source" }));
      // The clamp is still derived: the persisted Diff choice is not rewritten.
      expect(setFileViewModeMock).not.toHaveBeenCalled();
    });

    it("lands on the path pill when the whole toggle goes with Diff", async () => {
      const { rerender } = await renderFocusedDiff("/repo/src/index.ts", true);

      await goClean(rerender, true);

      expect(screen.queryAllByRole("radio")).toEqual([]);
      expect(document.activeElement?.hasAttribute("data-toolbar-path")).toBe(true);
    });

    // The panel store selects a pane on click, so a keyboard user can tab into
    // one without selecting it; the focus they brought is what counts.
    it("follows keyboard focus into a pane that was never selected", async () => {
      const { rerender } = await renderFocusedDiff("/repo/docs/spec.md", false);

      await goClean(rerender, false);

      expectDiffGone();
      expect(document.activeElement).toBe(screen.getByRole("radio", { name: "Source" }));
    });

    // Below the segments' width the mode control is a menu in a portal, outside
    // the pane's DOM; focus in it is still this pane's.
    it("hands focus back when it sat in the toolbar's portalled mode menu", async () => {
      const narrow = vi
        .spyOn(HTMLElement.prototype, "getBoundingClientRect")
        .mockReturnValue(new DOMRect(0, 0, 340, 30));
      try {
        const { rerender } = await renderDiff("/repo/src/index.ts", false);
        const trigger = await screen.findByRole("button", { name: /^View mode: Diff$/ });
        await act(async () => {
          fireEvent.keyDown(trigger, { key: "Enter" });
        });
        const menu = await screen.findByRole("menu");
        expect(menu.contains(document.activeElement)).toBe(true);

        await goClean(rerender, false);

        expect(screen.queryByRole("menu")).toBeNull();
        expect(screen.queryByRole("button", { name: /^View mode/ })).toBeNull();
        expect(document.activeElement?.hasAttribute("data-toolbar-path")).toBe(true);
      } finally {
        narrow.mockRestore();
      }
    });

    it("leaves focus alone in a pane it never entered", async () => {
      const { rerender } = await renderDiff("/repo/docs/spec.md", true);
      expect(document.activeElement).toBe(document.body);

      await goClean(rerender, true);

      expectDiffGone();
      expect(document.activeElement).toBe(document.body);
    });

    it("leaves focus alone once a press elsewhere has moved the user on", async () => {
      const { rerender } = await renderFocusedDiff("/repo/docs/spec.md", true);
      const elsewhere = document.createElement("div");
      document.body.appendChild(elsewhere);
      try {
        // A press on something unfocusable leaves focus on <body>, exactly
        // where a removed segment drops it.
        fireEvent.pointerDown(elsewhere);
        act(() => screen.getByRole("radio", { name: "Diff" }).blur());
        expect(document.activeElement).toBe(document.body);

        await goClean(rerender, true);

        expectDiffGone();
        expect(document.activeElement).toBe(document.body);
      } finally {
        elsewhere.remove();
      }
    });

    it("leaves focus alone when it already sits elsewhere", async () => {
      const { rerender } = await renderFocusedDiff("/repo/docs/spec.md", true);
      const outside = document.createElement("button");
      document.body.appendChild(outside);
      try {
        act(() => outside.focus());

        await goClean(rerender, true);

        expect(document.activeElement).toBe(outside);
      } finally {
        outside.remove();
      }
    });
  });

  describe("toolbar wiring", () => {
    it("routes Refresh to the diff retry while Diff is live", async () => {
      const retry = vi.fn();
      seedWorktree([{ path: "/repo/src/index.ts", status: "modified" }]);
      useDiffContentMock.mockReturnValue({ content: "@@ -1 +1 @@", stale: false, retry });
      await renderPane({ filePath: "/repo/src/index.ts", fileViewMode: "diff" });
      const readCallsBefore = readMock.mock.calls.length;

      await act(async () => {
        screen
          .getByRole("button", { name: "Refresh" })
          .dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });

      expect(retry).toHaveBeenCalled();
      // Re-reading the file would not refetch the diff.
      expect(readMock.mock.calls.length).toBe(readCallsBefore);
    });

    it("routes Refresh to the file read while Source is live", async () => {
      const retry = vi.fn();
      seedWorktree([{ path: "/repo/src/index.ts", status: "modified" }]);
      useDiffContentMock.mockReturnValue({ content: undefined, stale: false, retry });
      await renderPane({ filePath: "/repo/src/index.ts", fileViewMode: "source" });
      const readCallsBefore = readMock.mock.calls.length;

      await act(async () => {
        screen
          .getByRole("button", { name: "Refresh" })
          .dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });

      expect(retry).not.toHaveBeenCalled();
      expect(readMock.mock.calls.length).toBeGreaterThan(readCallsBefore);
    });

    it("surfaces a staleness banner with a refresh action once the file moves under the diff", async () => {
      const retry = vi.fn();
      seedWorktree([{ path: "/repo/src/index.ts", status: "modified" }]);
      useDiffContentMock.mockReturnValue({ content: "@@ -1 +1 @@", stale: true, retry });
      await renderPane({ filePath: "/repo/src/index.ts", fileViewMode: "diff" });

      // By text, not role="status" — the loading skeleton carries that role too.
      expect(await screen.findByText("File changed since this diff loaded")).toBeTruthy();

      // The banner is only useful if its recovery actually refetches.
      await act(async () => {
        screen
          .getAllByRole("button", { name: "Refresh" })
          .at(-1)
          ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      expect(retry).toHaveBeenCalled();
    });

    it("shows no staleness banner while the diff is still loading", async () => {
      seedWorktree([{ path: "/repo/src/index.ts", status: "modified" }]);
      useDiffContentMock.mockReturnValue({ content: undefined, stale: true, retry: vi.fn() });
      await renderPane({ filePath: "/repo/src/index.ts", fileViewMode: "diff" });

      expect(screen.queryByText("File changed since this diff loaded")).toBeNull();
    });
  });
});

describe("FilePane toolbar refresh spin (#11323)", () => {
  function deferredValue<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

  function paneForRefresh() {
    return (
      <TooltipProvider>
        <FilePane
          id="file-1"
          title="index.ts"
          isFocused={false}
          location="grid"
          onFocus={() => {}}
          onClose={() => {}}
        />
      </TooltipProvider>
    );
  }

  function renderFilePane() {
    panelsById["file-1"] = { id: "file-1", kind: "file", filePath: "/repo/src/index.ts" };
    return render(paneForRefresh());
  }

  // SpinningIcon rotates an HTML wrapper around the svg, not the svg itself.
  function refreshSpinner(container: HTMLElement): HTMLElement {
    const button = Array.from(container.querySelectorAll("button")).find(
      (b) => b.getAttribute("aria-label") === "Refresh"
    );
    if (!button) throw new Error("Refresh button not rendered");
    const spinner = button.querySelector("svg")?.parentElement;
    if (!spinner) throw new Error("Refresh icon not rendered");
    return spinner;
  }

  it("spins while a source refresh is in flight, then finishes the rotation once it settles", async () => {
    readMock.mockReset();
    readMock.mockResolvedValueOnce({ content: "v1" });
    const { container } = renderFilePane();

    // Initial load settles with no refresh in progress — the icon is still.
    await waitFor(() =>
      expect(refreshSpinner(container).classList.contains("animate-spin")).toBe(false)
    );

    // The refresh read is held open so the operation is observably "running".
    const pending = deferredValue<{ content: string }>();
    readMock.mockReturnValueOnce(pending.promise);
    await act(async () => {
      Array.from(container.querySelectorAll("button"))
        .find((b) => b.getAttribute("aria-label") === "Refresh")
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(refreshSpinner(container).classList.contains("animate-spin")).toBe(true);

    // The read settles: the spin request is released, but the class must remain
    // until the rotation boundary rather than snapping back mid-turn.
    await act(async () => {
      pending.resolve({ content: "v2" });
    });
    expect(refreshSpinner(container).classList.contains("animate-spin")).toBe(true);

    // The rotation completes → the icon stops at 0°.
    act(() => {
      refreshSpinner(container).dispatchEvent(new Event("animationiteration", { bubbles: true }));
    });
    expect(refreshSpinner(container).classList.contains("animate-spin")).toBe(false);
  });

  it("does not strand the spin when a diff refresh is abandoned before it resolves (#11323)", async () => {
    // A modified file so Diff mode is available; the diff never resolves
    // (content stays undefined), the exact shape that stranded the old predicate.
    worktreeState.worktrees.set("wt-1", {
      id: "wt-1",
      path: "/repo",
      worktreeChanges: { changes: [{ path: "/repo/src/index.ts", status: "modified" }] },
    });
    useDiffContentMock.mockReturnValue({ content: undefined, stale: false, retry: vi.fn() });
    readMock.mockReset();
    readMock.mockResolvedValue({ content: "v1" });
    panelsById["file-1"] = {
      id: "file-1",
      kind: "file",
      filePath: "/repo/src/index.ts",
      worktreeId: "wt-1",
      fileViewMode: "diff",
    };
    const { container, rerender } = render(paneForRefresh());
    await act(async () => {});

    // Refresh while the diff is still loading → the icon spins.
    await act(async () => {
      Array.from(container.querySelectorAll("button"))
        .find((b) => b.getAttribute("aria-label") === "Refresh")
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(refreshSpinner(container).classList.contains("animate-spin")).toBe(true);

    // Abandon the diff by switching to Source before it ever resolves. The old
    // `diffContent !== undefined` predicate would wait forever; the spin must
    // release instead of being stranded.
    panelsById["file-1"] = {
      id: "file-1",
      kind: "file",
      filePath: "/repo/src/index.ts",
      worktreeId: "wt-1",
      fileViewMode: "source",
    };
    rerender(paneForRefresh());
    await act(async () => {});

    act(() => {
      refreshSpinner(container).dispatchEvent(new Event("animationiteration", { bubbles: true }));
    });
    expect(refreshSpinner(container).classList.contains("animate-spin")).toBe(false);
  });
});

// #11451: the pane had no live signal at all. Text only re-read on focus
// regain — never while the pane stayed focused, which is exactly when an agent
// is rewriting the file — and images, whose URL is a pure function of path and
// root, never re-read even on an explicit Refresh.
describe("FilePane live disk refresh (#11451)", () => {
  const OUTER_ID = "wt-outer";
  const INNER_ID = "wt-inner";

  function seedWorktree(id: string, path: string, ticks: { git?: number; fs?: number } = {}): void {
    const seeded: WorktreeLike = {
      id,
      path,
      worktreeChanges: ticks.git === undefined ? null : { changes: [], lastUpdated: ticks.git },
    };
    worktreeState.worktrees.set(id, seeded);
    if (ticks.fs !== undefined) worktreeState.workingTreeChangedAtById.set(id, ticks.fs);
  }

  function paneElement(isFocused = false) {
    return (
      <TooltipProvider>
        <FilePane
          id="file-1"
          title="index.ts"
          isFocused={isFocused}
          location="grid"
          onFocus={() => {}}
          onClose={() => {}}
        />
      </TooltipProvider>
    );
  }

  async function renderPane(options: {
    filePath?: string;
    worktreeId?: string;
    fileViewMode?: string;
    isFocused?: boolean;
  }) {
    panelsById["file-1"] = {
      id: "file-1",
      kind: "file",
      filePath: options.filePath ?? "/repo/src/index.ts",
      worktreeId: options.worktreeId ?? OUTER_ID,
      fileViewMode: options.fileViewMode,
    };
    const view = render(paneElement(options.isFocused));
    // Can't wait on readMock — image and media paths short-circuit before it.
    await act(async () => {});
    return view;
  }

  /** The mocked store is a plain object, so a tick only lands on re-render. */
  async function commitTick(rerender: (ui: ReactNode) => void, isFocused = false) {
    await act(async () => {
      rerender(paneElement(isFocused));
    });
  }

  function imageSrc(container: HTMLElement): string {
    const src = container.querySelector("img")?.getAttribute("src");
    if (!src) throw new Error("image preview not rendered");
    return src;
  }

  function loadingSkeleton(container: HTMLElement): Element | null {
    return container.querySelector('[role="status"][aria-label="Loading file"]');
  }

  function viewerContent(container: HTMLElement): string | null {
    return (
      container.querySelector('[data-testid="code-viewer-mock"]')?.getAttribute("data-content") ??
      null
    );
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

  it("re-reads the file when the containing worktree's git-status tick moves", async () => {
    seedWorktree(OUTER_ID, "/repo", { git: 100 });
    readMock.mockResolvedValue({ content: "v1" });
    const { rerender } = await renderPane({});
    const initialReads = readMock.mock.calls.length;

    seedWorktree(OUTER_ID, "/repo", { git: 200 });
    await commitTick(rerender);

    expect(readMock.mock.calls.length).toBe(initialReads + 1);
  });

  it("re-reads the file when only the raw filesystem-write tick moves", async () => {
    // A write into a gitignored folder never moves git status, so the git tick
    // alone would leave the pane stale — the reason both signals are combined.
    seedWorktree(OUTER_ID, "/repo", { fs: 100 });
    readMock.mockResolvedValue({ content: "v1" });
    const { rerender } = await renderPane({});
    const initialReads = readMock.mock.calls.length;

    seedWorktree(OUTER_ID, "/repo", { fs: 200 });
    await commitTick(rerender);

    expect(readMock.mock.calls.length).toBe(initialReads + 1);
  });

  it("takes its tick from the deepest worktree containing the file, not the panel's", async () => {
    // `file.openPanel` stamps the *active* worktree id even when the file lives
    // in another one, so trusting `panel.worktreeId` would watch the wrong tree.
    seedWorktree(OUTER_ID, "/repo", { git: 100 });
    seedWorktree(INNER_ID, "/repo/packages/app", { git: 100 });
    readMock.mockResolvedValue({ content: "v1" });
    const { rerender } = await renderPane({
      filePath: "/repo/packages/app/src/index.ts",
      worktreeId: OUTER_ID,
    });
    const initialReads = readMock.mock.calls.length;

    // The panel's own worktree moving is not this file's business.
    seedWorktree(OUTER_ID, "/repo", { git: 200 });
    await commitTick(rerender);
    expect(readMock.mock.calls.length).toBe(initialReads);

    seedWorktree(INNER_ID, "/repo/packages/app", { git: 200 });
    await commitTick(rerender);
    expect(readMock.mock.calls.length).toBe(initialReads + 1);
  });

  it("ignores unrelated worktree ticks for a file outside every known worktree", async () => {
    // A worktree that doesn't contain the file says nothing about it, so its
    // ticks must not reach this pane — the external signal below is what does.
    seedWorktree(OUTER_ID, "/repo", { git: 100 });
    readMock.mockResolvedValue({ content: "v1" });
    const { rerender } = await renderPane({ filePath: "/elsewhere/notes.txt" });
    // The pane does read it once — the baseline is a real read, so the
    // assertion below can't pass merely because nothing ever happened.
    expect(readMock).toHaveBeenCalled();
    readMock.mockClear();

    seedWorktree(OUTER_ID, "/repo", { git: 200, fs: 300 });
    await commitTick(rerender);

    expect(readMock).not.toHaveBeenCalled();
  });

  it("re-reads a file outside every known worktree on its external tick (#11590)", async () => {
    seedWorktree(OUTER_ID, "/repo", { git: 100 });
    readMock.mockResolvedValue({ content: "v1" });
    const { rerender } = await renderPane({ filePath: "/elsewhere/notes.txt" });
    expect(readMock).toHaveBeenCalled();
    // The file itself is what gets watched — its parent has no worktree, so
    // nothing else could report a rewrite of it.
    expect(externalChangeTickMock.mock.calls[0]?.[1]).toEqual(["/elsewhere/notes.txt"]);
    readMock.mockClear();

    externalChangeTickMock.mockReturnValue(500);
    await commitTick(rerender);

    expect(readMock).toHaveBeenCalledTimes(1);
  });

  it("leaves a file inside a worktree on the worktree's own signal", async () => {
    // The host's recursive watcher already covers it, so polling would be
    // duplicate work — the hook must not even be enabled here.
    seedWorktree(OUTER_ID, "/repo", { git: 100 });
    readMock.mockResolvedValue({ content: "v1" });
    await renderPane({ filePath: "/repo/src/index.ts" });

    expect(externalChangeTickMock).not.toHaveBeenCalled();
  });

  it("re-reads once, not twice, when a tick lands together with leaving Diff", async () => {
    // The tick effect and the leave-Diff effect both fire on that commit; the
    // tick side defers so the file is read once rather than twice.
    worktreeState.worktrees.set(OUTER_ID, {
      id: OUTER_ID,
      path: "/repo",
      worktreeChanges: {
        changes: [{ path: "/repo/src/index.ts", status: "modified" }],
        lastUpdated: 100,
      },
    });
    useDiffContentMock.mockReturnValue({ content: "diff", stale: false, retry: vi.fn() });
    readMock.mockResolvedValue({ content: "v1" });
    const { rerender } = await renderPane({ fileViewMode: "diff" });
    readMock.mockClear();

    // Tick and mode change land in the same commit.
    worktreeState.worktrees.set(OUTER_ID, {
      id: OUTER_ID,
      path: "/repo",
      worktreeChanges: {
        changes: [{ path: "/repo/src/index.ts", status: "modified" }],
        lastUpdated: 200,
      },
    });
    panelsById["file-1"] = {
      id: "file-1",
      kind: "file",
      filePath: "/repo/src/index.ts",
      worktreeId: OUTER_ID,
      fileViewMode: "source",
    };
    await commitTick(rerender);

    expect(readMock.mock.calls.length).toBe(1);
  });

  it("re-reads when a nearer worktree takes over watching an already-open file", async () => {
    // Both ticks are 100 throughout, so only the change of *which* worktree is
    // watched can trigger this. Nothing was watching /repo/packages/app before,
    // making whatever happened there invisible — and because the pane still
    // reads against /repo, its read identity never moves and no explicit load
    // covers the handover.
    seedWorktree(OUTER_ID, "/repo", { git: 100 });
    readMock.mockResolvedValue({ content: "v1" });
    const { rerender } = await renderPane({
      filePath: "/repo/packages/app/src/index.ts",
      worktreeId: OUTER_ID,
    });
    readMock.mockClear();

    seedWorktree(INNER_ID, "/repo/packages/app", { git: 100 });
    await commitTick(rerender);

    expect(readMock).toHaveBeenCalled();
  });

  it("keeps the current viewer on screen while a tick's re-read is in flight", async () => {
    // The whole point of a background re-read: no skeleton swap, so the reader
    // keeps their content and scroll position while the new bytes land.
    seedWorktree(OUTER_ID, "/repo", { git: 100 });
    readMock.mockResolvedValue({ content: "v1" });
    const { container, rerender } = await renderPane({});
    const viewerBefore = container.querySelector('[data-testid="code-viewer-mock"]');
    expect(viewerBefore).not.toBeNull();

    let resolveRead!: (value: { content: string }) => void;
    readMock.mockReturnValueOnce(
      new Promise<{ content: string }>((resolve) => {
        resolveRead = resolve;
      })
    );
    seedWorktree(OUTER_ID, "/repo", { git: 200 });
    await commitTick(rerender);

    expect(loadingSkeleton(container)).toBeNull();
    // Same node, not merely an equivalent one — a remount would reset scroll.
    expect(container.querySelector('[data-testid="code-viewer-mock"]')).toBe(viewerBefore);

    await act(async () => {
      resolveRead({ content: "v2" });
    });
  });

  it("re-requests a raster image on a worktree tick", async () => {
    seedWorktree(OUTER_ID, "/repo", { git: 100 });
    const { container, rerender } = await renderPane({ filePath: "/repo/assets/logo.png" });
    const before = imageSrc(container);

    seedWorktree(OUTER_ID, "/repo", { git: 200 });
    await commitTick(rerender);

    // The URL must actually change: identical `src` lets Chromium skip the
    // fetch entirely, which is why `Cache-Control: no-store` alone never helped.
    expect(imageSrc(container)).not.toBe(before);
    expect(readMock).not.toHaveBeenCalled();
  });

  it("re-requests a raster image on toolbar Refresh", async () => {
    // The headline symptom: the icon spun and the image never reloaded.
    seedWorktree(OUTER_ID, "/repo", { git: 100 });
    const { container } = await renderPane({ filePath: "/repo/assets/logo.png" });
    const before = imageSrc(container);

    await act(async () => {
      Array.from(container.querySelectorAll("button"))
        .find((b) => b.getAttribute("aria-label") === "Refresh")
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(imageSrc(container)).not.toBe(before);
  });

  it("re-requests a raster image when the pane regains focus", async () => {
    // Both focus effects gated on "loaded", which no image ever reaches.
    seedWorktree(OUTER_ID, "/repo", { git: 100 });
    const { container, rerender } = await renderPane({
      filePath: "/repo/assets/logo.png",
      isFocused: false,
    });
    const before = imageSrc(container);

    await commitTick(rerender, true);

    expect(imageSrc(container)).not.toBe(before);
  });

  it("retries an image that failed a background refetch when the pane regains focus", async () => {
    // A refetch racing a half-written PNG fires <img> onError, and the tick that
    // reported the last write of a burst is the one that lost the race — nothing
    // else follows it, so without a focus retry the pane sits on "File not
    // found" for a file that is right there.
    seedWorktree(OUTER_ID, "/repo", { git: 100 });
    const { container, rerender } = await renderPane({
      filePath: "/repo/assets/logo.png",
      isFocused: false,
    });

    const img = container.querySelector("img");
    if (!img) throw new Error("image preview not rendered");
    fireEvent.error(img);
    // Named as a decode failure, not "File no longer exists" — the file is
    // right there; it just didn't decode on that pass.
    expect(screen.getByText("Couldn't load this image")).toBeTruthy();

    await commitTick(rerender, true);

    expect(screen.queryByText("Couldn't load this image")).toBeNull();
    expect(container.querySelector("img")).not.toBeNull();
  });

  it("re-reads and re-sanitizes an SVG on a worktree tick", async () => {
    seedWorktree(OUTER_ID, "/repo", { git: 100 });
    readMock.mockResolvedValue({
      content: '<svg xmlns="http://www.w3.org/2000/svg"><rect /></svg>',
    });
    const { container, rerender } = await renderPane({ filePath: "/repo/assets/icon.svg" });
    await waitFor(() => expect(shownSvgPart(container, "rect")).not.toBeNull());

    readMock.mockResolvedValue({
      content: '<svg xmlns="http://www.w3.org/2000/svg"><circle /></svg>',
    });
    seedWorktree(OUTER_ID, "/repo", { git: 200 });
    await commitTick(rerender);

    // The markup rides React state into a data URL, not a protocol URL.
    await waitFor(() => expect(shownSvgPart(container, "circle")).not.toBeNull());
    expect(shownSvgPart(container, "rect")).toBeNull();
  });

  it("keeps the last good SVG when a background re-read catches it half-written", async () => {
    // A tick can land mid-save, and truncated markup reads as a sanitizer
    // rejection. Replacing a good drawing with an error over that would be the
    // same mistake the text path's transient-failure guard already avoids.
    seedWorktree(OUTER_ID, "/repo", { git: 100 });
    readMock.mockResolvedValue({
      content: '<svg xmlns="http://www.w3.org/2000/svg"><rect /></svg>',
    });
    const { container, rerender } = await renderPane({ filePath: "/repo/assets/icon.svg" });
    await waitFor(() => expect(shownSvgPart(container, "rect")).not.toBeNull());

    readMock.mockResolvedValue({ content: "<svg" });
    seedWorktree(OUTER_ID, "/repo", { git: 200 });
    await commitTick(rerender);

    expect(shownSvgPart(container, "rect")).not.toBeNull();
  });

  it("settles the pane when a failing tick read supersedes an explicit refresh", async () => {
    // Refresh shows the skeleton, then a tick's silent read supersedes it and
    // fails transiently. Swallowing that failure outright would leave nothing
    // to settle the pane: the explicit read is already stale, so the skeleton
    // and the toolbar spin would stay up forever.
    seedWorktree(OUTER_ID, "/repo", { git: 100 });
    readMock.mockResolvedValue({ content: "v1" });
    const { container, rerender } = await renderPane({});

    const explicit = deferred<{ content: string }>();
    readMock.mockReturnValueOnce(explicit.promise);
    await act(async () => {
      Array.from(container.querySelectorAll("button"))
        .find((b) => b.getAttribute("aria-label") === "Refresh")
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(loadingSkeleton(container)).not.toBeNull();

    // The tick's read supersedes the explicit one, then fails transiently.
    readMock.mockRejectedValueOnce(new Error("EBUSY"));
    seedWorktree(OUTER_ID, "/repo", { git: 200 });
    await commitTick(rerender);
    await act(async () => {
      explicit.resolve({ content: "v1" });
    });

    expect(loadingSkeleton(container)).toBeNull();
    expect(viewerContent(container)).toBe("v1");
  });

  it("surfaces unusable SVG markup on the first read rather than hanging", async () => {
    // Nothing good is on screen yet, so there is nothing to preserve — the
    // failure has to settle the pane instead of leaving it mid-load.
    readMock.mockResolvedValue({ content: "<svg" });
    const { container } = await renderPane({ filePath: "/repo/assets/icon.svg" });

    // Settled into the error surface — not still sitting on the skeleton.
    await waitFor(() => expect(screen.getByText("Retry")).toBeTruthy());
    expect(loadingSkeleton(container)).toBeNull();
  });

  it("says an SVG that passes the sanitizer but doesn't parse couldn't be parsed (#15030)", async () => {
    // Truncated mid-write: still has its `<svg`, so the sanitizer passes it.
    readMock.mockResolvedValue({
      content: '<svg xmlns="http://www.w3.org/2000/svg"><rect></svg>',
    });
    await renderPane({ filePath: "/repo/assets/icon.svg" });

    const body = await screen.findByTestId("file-pane-unavailable");
    expect(body.textContent).toContain("Can't preview this SVG");
    expect(body.textContent).toContain("couldn't be parsed");
    expect(within(body).getByRole("button", { name: "Open in editor" })).toBeTruthy();
    expect(within(body).getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("keeps the last good SVG when a background re-read catches it unparseable", async () => {
    seedWorktree(OUTER_ID, "/repo", { git: 100 });
    readMock.mockResolvedValue({
      content: '<svg xmlns="http://www.w3.org/2000/svg"><rect /></svg>',
    });
    const { container, rerender } = await renderPane({ filePath: "/repo/assets/icon.svg" });
    await waitFor(() => expect(shownSvgPart(container, "rect")).not.toBeNull());

    readMock.mockResolvedValue({ content: '<svg xmlns="http://www.w3.org/2000/svg"><circle>' });
    seedWorktree(OUTER_ID, "/repo", { git: 200 });
    await commitTick(rerender);

    expect(shownSvgPart(container, "rect")).not.toBeNull();
    expect(screen.queryByTestId("file-pane-unavailable")).toBeNull();
  });

  it("names an SVG the image decoder couldn't draw as the markup's failure, not a lost file", async () => {
    readMock.mockResolvedValue({
      content: '<svg xmlns="http://www.w3.org/2000/svg"><rect /></svg>',
    });
    const { container } = await renderPane({ filePath: "/repo/assets/icon.svg" });
    await waitFor(() => expect(shownSvgPart(container, "rect")).not.toBeNull());

    fireEvent.error(container.querySelector('img[src^="data:image/svg+xml,"]')!);

    const body = await screen.findByTestId("file-pane-unavailable");
    expect(body.textContent).toContain("Can't preview this SVG");
    expect(body.textContent).toContain("couldn't be drawn");
    expect(within(body).getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("re-reads an SVG when the app window regains the foreground", async () => {
    // A separate listener from the pane-focus one, and the only automatic
    // signal a file outside every worktree ever gets — no tick can reach it.
    readMock.mockResolvedValue({
      content: '<svg xmlns="http://www.w3.org/2000/svg"><rect /></svg>',
    });
    const { container } = await renderPane({ filePath: "/elsewhere/icon.svg" });
    await waitFor(() => expect(shownSvgPart(container, "rect")).not.toBeNull());

    readMock.mockResolvedValue({
      content: '<svg xmlns="http://www.w3.org/2000/svg"><circle /></svg>',
    });
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });

    await waitFor(() => expect(shownSvgPart(container, "circle")).not.toBeNull());
  });

  it("keeps the newest bytes when two overlapping re-reads settle out of order", async () => {
    // Ticks can now start a read while another is still in flight, so the
    // latest-request-wins guard is reachable for the first time: a slow earlier
    // read must not overwrite a newer one that already landed.
    seedWorktree(OUTER_ID, "/repo", { git: 100 });
    readMock.mockResolvedValue({ content: "v1" });
    const { container, rerender } = await renderPane({});

    const first = deferred<{ content: string }>();
    const second = deferred<{ content: string }>();
    readMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    seedWorktree(OUTER_ID, "/repo", { git: 200 });
    await commitTick(rerender);
    seedWorktree(OUTER_ID, "/repo", { git: 300 });
    await commitTick(rerender);

    // Newer read lands first, then the stale one tries to overwrite it.
    await act(async () => {
      second.resolve({ content: "newest" });
    });
    await act(async () => {
      first.resolve({ content: "stale" });
    });

    expect(viewerContent(container)).toBe("newest");
  });

  it("leaves the hidden source alone while Diff owns the surface", async () => {
    // useDiffContent subscribes to the same store and raises its own stale
    // banner; re-reading source nobody can see would just duplicate the work.
    worktreeState.worktrees.set(OUTER_ID, {
      id: OUTER_ID,
      path: "/repo",
      worktreeChanges: {
        changes: [{ path: "/repo/src/index.ts", status: "modified" }],
        lastUpdated: 100,
      },
    } satisfies WorktreeLike);
    useDiffContentMock.mockReturnValue({ content: "diff", stale: false, retry: vi.fn() });
    readMock.mockResolvedValue({ content: "v1" });
    const { rerender } = await renderPane({ fileViewMode: "diff" });
    const initialReads = readMock.mock.calls.length;

    worktreeState.worktrees.set(OUTER_ID, {
      id: OUTER_ID,
      path: "/repo",
      worktreeChanges: {
        changes: [{ path: "/repo/src/index.ts", status: "modified" }],
        lastUpdated: 200,
      },
    } satisfies WorktreeLike);
    await commitTick(rerender);

    expect(readMock.mock.calls.length).toBe(initialReads);
  });

  describe("raster image zoom and pan (#15024)", () => {
    const readout = () => screen.getByTestId("zoomable-image-status").textContent ?? "";
    const atFit = () => /^Fit/.test(readout());

    async function renderAt(location: "grid" | "dock" | "dialog") {
      panelsById["file-1"] = { id: "file-1", kind: "file", filePath: "/repo/assets/logo.png" };
      const view = render(
        <TooltipProvider>
          <FilePane
            id="file-1"
            title="logo.png"
            isFocused={false}
            location={location}
            onFocus={() => {}}
            onClose={() => {}}
          />
        </TooltipProvider>
      );
      await act(async () => {});
      return view;
    }

    it("zooms and pans a raster image the way the File Browser viewer does", async () => {
      const { container } = await renderPane({ filePath: "/repo/assets/logo.png" });

      expect(screen.getByRole("button", { name: "Zoom in" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Zoom out" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Fit to screen" })).toBeTruthy();
      expect(atFit()).toBe(true);

      const stage = screen.getByRole("group", { name: /^logo\.png/ });
      fireEvent.keyDown(stage, { key: "+" });
      expect(atFit()).toBe(false);
      fireEvent.keyDown(stage, { key: "ArrowLeft" });
      const panned = container.querySelector("img")?.style.transform;
      expect(panned).not.toMatch(/^translate\(0px, 0px\)/);
      fireEvent.keyDown(stage, { key: "0" });
      expect(atFit()).toBe(true);
      expect(container.querySelector("img")?.style.transform).toMatch(/^translate\(0px, 0px\)/);
      expect(readMock).not.toHaveBeenCalled();
    });

    it("zooms in the dock too, not only the grid", async () => {
      await renderAt("dock");

      fireEvent.keyDown(screen.getByRole("group", { name: /^logo\.png/ }), { key: "+" });

      expect(atFit()).toBe(false);
    });

    it("keeps the zoom when a rewritten image reloads its bytes", async () => {
      seedWorktree(OUTER_ID, "/repo", { git: 100 });
      const { container, rerender } = await renderPane({ filePath: "/repo/assets/logo.png" });
      fireEvent.keyDown(screen.getByRole("group", { name: /^logo\.png/ }), { key: "+" });
      expect(atFit()).toBe(false);
      const zoomed = readout();
      const before = imageSrc(container);

      seedWorktree(OUTER_ID, "/repo", { git: 200 });
      await commitTick(rerender);

      expect(imageSrc(container)).not.toBe(before);
      expect(readout()).toBe(zoomed);
    });

    it("starts a different file at fit", async () => {
      const { rerender } = await renderPane({ filePath: "/repo/assets/logo.png" });
      fireEvent.keyDown(screen.getByRole("group", { name: /^logo\.png/ }), { key: "+" });
      expect(atFit()).toBe(false);

      panelsById["file-1"] = { id: "file-1", kind: "file", filePath: "/repo/assets/other.png" };
      await commitTick(rerender);

      expect(screen.getByRole("group", { name: /^other\.png/ })).toBeTruthy();
      expect(atFit()).toBe(true);
    });

    it("zooms and pans in the temporary viewer dialog too (#18311)", async () => {
      const { container } = await renderAt("dialog");
      const transform = () => container.querySelector("img")?.style.transform;

      expect(imageSrc(container)).toContain("daintree-file://");
      const stage = screen.getByRole("group", { name: /^logo\.png/ });
      // The stage fills what it is given; the dialog host pins its height
      // while it holds a surface marked to fill.
      expect(stage.closest("[data-dialog-fill]")).not.toBeNull();
      expect(atFit()).toBe(true);
      fireEvent.keyDown(stage, { key: "+" });
      expect(atFit()).toBe(false);
      fireEvent.keyDown(stage, { key: "ArrowLeft" });
      expect(transform()).not.toMatch(/^translate\(0px, 0px\)/);
      fireEvent.keyDown(stage, { key: "0" });
      expect(atFit()).toBe(true);
      expect(transform()).toMatch(/^translate\(0px, 0px\)/);
    });

    it("marks only a raster image to fill the dialog", async () => {
      readMock.mockResolvedValue({
        content: '<svg xmlns="http://www.w3.org/2000/svg"><rect /></svg>',
      });
      const { container } = await renderPane({ filePath: "/repo/assets/icon.svg" });

      await waitFor(() =>
        expect(container.querySelector('img[src^="data:image/svg+xml,"]')).not.toBeNull()
      );
      expect(container.querySelector("[data-dialog-fill]")).toBeNull();
    });

    it("leaves an SVG fit-only", async () => {
      readMock.mockResolvedValue({
        content: '<svg xmlns="http://www.w3.org/2000/svg"><rect /></svg>',
      });
      const { container } = await renderPane({ filePath: "/repo/assets/icon.svg" });

      await waitFor(() =>
        expect(container.querySelector('img[src^="data:image/svg+xml,"]')).not.toBeNull()
      );
      expect(screen.queryByRole("button", { name: "Zoom in" })).toBeNull();
      expect(screen.queryByTestId("zoomable-image-status")).toBeNull();
    });
  });

  describe("rendered HTML across a tick", () => {
    const PREVIEW_URL = "daintree-html://tok/report.html";

    function htmlNonce(container: HTMLElement): string {
      const nonce = container
        .querySelector('[data-testid="html-viewer-mock"]')
        ?.getAttribute("data-reload-nonce");
      if (nonce === null || nonce === undefined) throw new Error("html viewer not rendered");
      return nonce;
    }

    async function renderRendered() {
      seedWorktree(OUTER_ID, "/repo", { git: 100 });
      readMock.mockResolvedValue({ content: "<h1>v1</h1>", htmlPreviewUrl: PREVIEW_URL });
      const view = await renderPane({
        filePath: "/repo/dist/report.html",
        fileViewMode: "rendered",
      });
      await waitFor(() => expect(htmlNonce(view.container)).toBeTruthy());
      return view;
    }

    it("holds the frame steady when a tick returns identical bytes", async () => {
      // The nonce is the sandboxed frame's only src input, so bumping it on a
      // no-op tick re-navigates the page — losing scroll and every bit of
      // in-page JS state — each time an agent writes an unrelated file.
      const { container, rerender } = await renderRendered();
      const before = htmlNonce(container);
      const readsBefore = readMock.mock.calls.length;

      seedWorktree(OUTER_ID, "/repo", { git: 200 });
      await commitTick(rerender);
      await act(async () => {});

      // The re-read really happened; it just had nothing to show for it.
      expect(readMock.mock.calls.length).toBe(readsBefore + 1);
      expect(htmlNonce(container)).toBe(before);
    });

    it("re-navigates the frame when a tick brings new bytes", async () => {
      const { container, rerender } = await renderRendered();
      const before = htmlNonce(container);

      readMock.mockResolvedValue({ content: "<h1>v2</h1>", htmlPreviewUrl: PREVIEW_URL });
      seedWorktree(OUTER_ID, "/repo", { git: 200 });
      await commitTick(rerender);

      await waitFor(() => expect(htmlNonce(container)).not.toBe(before));
    });

    it("re-navigates the frame on toolbar Refresh even when the bytes are identical", async () => {
      // An entry file can be unchanged while a relative asset it pulls in is
      // not, so the explicit path stays unconditional — it is the only way to
      // ask for those bytes again.
      const { container } = await renderRendered();
      const before = htmlNonce(container);

      await act(async () => {
        Array.from(container.querySelectorAll("button"))
          .find((b) => b.getAttribute("aria-label") === "Refresh")
          ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });

      await waitFor(() => expect(htmlNonce(container)).not.toBe(before));
    });
  });

  describe("media keeps playing across a tick", () => {
    // Same fetch-to-blob boundary the video/audio suites above stub: Chromium's
    // custom-scheme media loader can't do follow-up range requests. Typed so
    // reading .mock.calls needs no cast (which would regress the lint ratchet).
    const mediaFetchMock =
      vi.fn<
        (
          input: string | URL | Request
        ) => Promise<Pick<Response, "ok" | "status" | "headers" | "blob">>
      >();
    const realCreateObjectURL = URL.createObjectURL;
    const realRevokeObjectURL = URL.revokeObjectURL;
    const realFetch = globalThis.fetch;
    beforeEach(() => {
      mediaFetchMock.mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers(),
        blob: () => Promise.resolve(new Blob(["x"])),
      });
      vi.stubGlobal("fetch", mediaFetchMock);
      URL.createObjectURL = vi.fn(() => "blob:app://daintree/media-preview");
      URL.revokeObjectURL = vi.fn();
    });
    afterEach(() => {
      vi.stubGlobal("fetch", realFetch);
      mediaFetchMock.mockReset();
      URL.createObjectURL = realCreateObjectURL;
      URL.revokeObjectURL = realRevokeObjectURL;
    });

    it("keeps the same <video> element rather than refetching", async () => {
      // A worktree-wide tick fires on any write; remounting here would restart
      // playback every time an agent touched an unrelated file.
      seedWorktree(OUTER_ID, "/repo", { git: 100 });
      const { container, rerender } = await renderPane({ filePath: "/repo/media/demo.mp4" });
      await waitFor(() => expect(container.querySelector("video")).not.toBeNull());
      const playerBefore = container.querySelector("video");
      const fetchesBefore = mediaFetchMock.mock.calls.length;

      seedWorktree(OUTER_ID, "/repo", { git: 200, fs: 300 });
      await commitTick(rerender);

      expect(container.querySelector("video")).toBe(playerBefore);
      expect(mediaFetchMock.mock.calls.length).toBe(fetchesBefore);
    });

    it("keeps the same <audio> element rather than refetching", async () => {
      // Its own nonce condition, separate from video's — a regression in one
      // leaves the other's test green while restarting the track being played.
      seedWorktree(OUTER_ID, "/repo", { git: 100 });
      const { container, rerender } = await renderPane({ filePath: "/repo/media/track.mp3" });
      await waitFor(() => expect(container.querySelector("audio")).not.toBeNull());
      const playerBefore = container.querySelector("audio");
      const fetchesBefore = mediaFetchMock.mock.calls.length;

      seedWorktree(OUTER_ID, "/repo", { git: 200, fs: 300 });
      await commitTick(rerender);

      expect(container.querySelector("audio")).toBe(playerBefore);
      expect(mediaFetchMock.mock.calls.length).toBe(fetchesBefore);
    });

    it("keeps the same PDF frame and URL rather than re-navigating", async () => {
      // Reloading the frame would throw away the reader's page and zoom.
      seedWorktree(OUTER_ID, "/repo", { git: 100 });
      const { container, rerender } = await renderPane({ filePath: "/repo/docs/spec.pdf" });
      await waitFor(() => expect(container.querySelector("iframe")).not.toBeNull());
      const frameBefore = container.querySelector("iframe");
      const srcBefore = frameBefore?.getAttribute("src");

      seedWorktree(OUTER_ID, "/repo", { git: 200, fs: 300 });
      await commitTick(rerender);

      expect(container.querySelector("iframe")).toBe(frameBefore);
      expect(container.querySelector("iframe")?.getAttribute("src")).toBe(srcBefore);
    });
  });
});

// #11588: a project switch is not a page load. Caching a view is
// `removeChildView` + `setVisible(false)`, so `document.visibilityState` never
// moves and no `window` focus event fires; the worktree tick keeps running but
// deliberately cannot reach video, audio or PDF. Coming back is the only moment
// this pane can learn what happened while it was away.
describe("FilePane re-reads when the project view is revealed (#11588)", () => {
  const WORKTREE_ID = "wt-1";

  function seedWorktree(): void {
    worktreeState.worktrees.set(WORKTREE_ID, {
      id: WORKTREE_ID,
      path: "/repo",
      worktreeChanges: { changes: [], lastUpdated: 100 },
    });
  }

  function paneElement(options: { location?: "grid" | "dock"; fileViewMode?: string } = {}) {
    return (
      <TooltipProvider>
        <FilePane
          id="file-1"
          title="index.ts"
          isFocused={false}
          location={options.location ?? "grid"}
          onFocus={() => {}}
          onClose={() => {}}
        />
      </TooltipProvider>
    );
  }

  async function renderPane(
    options: {
      filePath?: string;
      fileViewMode?: string;
      location?: "grid" | "dock";
    } = {}
  ) {
    seedWorktree();
    panelsById["file-1"] = {
      id: "file-1",
      kind: "file",
      filePath: options.filePath ?? "/repo/src/index.ts",
      worktreeId: WORKTREE_ID,
      fileViewMode: options.fileViewMode,
    };
    const view = render(paneElement(options));
    // Can't wait on readMock — image, media and PDF short-circuit before it.
    await act(async () => {});
    return view;
  }

  async function emit(phase: LifecyclePhase) {
    await act(async () => {
      for (const listener of Array.from(lifecycleListeners)) listener(phase);
    });
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

  it("re-reads the open file on reveal", async () => {
    readMock.mockResolvedValue({ content: "v1" });
    await renderPane({});
    const readsBefore = readMock.mock.calls.length;

    await emit("revealed");

    expect(readMock.mock.calls.length).toBe(readsBefore + 1);
  });

  it("stays put on cached and active", async () => {
    // `cached` is the way out, and a switch superseded mid-flight only ever
    // reaches `active` — neither means this pane is on screen again.
    readMock.mockResolvedValue({ content: "v1" });
    await renderPane({});
    const readsBefore = readMock.mock.calls.length;

    await emit("cached");
    await emit("active");

    expect(readMock.mock.calls.length).toBe(readsBefore);
  });

  it("keeps the current content on screen instead of flashing the skeleton", async () => {
    // Nobody asked for this read, so it must not look like a load in progress.
    readMock.mockResolvedValue({ content: "v1" });
    const { container } = await renderPane({});
    await waitFor(() =>
      expect(
        container.querySelector('[data-testid="code-viewer-mock"]')?.getAttribute("data-content")
      ).toBe("v1")
    );

    const pending = deferred<{ content: string }>();
    readMock.mockReturnValueOnce(pending.promise);
    await emit("revealed");

    expect(container.querySelector('[role="status"][aria-label="Loading file"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="code-viewer-mock"]')?.getAttribute("data-content")
    ).toBe("v1");

    await act(async () => {
      pending.resolve({ content: "v2" });
    });
    expect(
      container.querySelector('[data-testid="code-viewer-mock"]')?.getAttribute("data-content")
    ).toBe("v2");
  });

  it("re-navigates rendered HTML on reveal even when the bytes are identical", async () => {
    // The case the bytes-changed gate cannot see: the entry file is unchanged
    // while a relative asset it pulls in was rewritten in the background.
    const PREVIEW_URL = "daintree-html://tok/report.html";
    readMock.mockResolvedValue({ content: "<h1>v1</h1>", htmlPreviewUrl: PREVIEW_URL });
    const { container } = await renderPane({
      filePath: "/repo/dist/report.html",
      fileViewMode: "rendered",
    });
    const nonce = () =>
      container
        .querySelector('[data-testid="html-viewer-mock"]')
        ?.getAttribute("data-reload-nonce");
    await waitFor(() => expect(nonce()).toBeTruthy());
    const before = nonce();

    await emit("revealed");

    await waitFor(() => expect(nonce()).not.toBe(before));
  });

  it("skips the re-read in diff mode", async () => {
    // Diff owns its own freshness (it raises a stale banner) and leaving it
    // already re-reads source, so pulling here would only move review content
    // nobody asked to move.
    worktreeState.worktrees.set(WORKTREE_ID, {
      id: WORKTREE_ID,
      path: "/repo",
      worktreeChanges: { changes: [{ path: "/repo/src/index.ts", status: "modified" }] },
    });
    const retry = vi.fn();
    useDiffContentMock.mockReturnValue({ content: "@@ diff", stale: false, retry });
    panelsById["file-1"] = {
      id: "file-1",
      kind: "file",
      filePath: "/repo/src/index.ts",
      worktreeId: WORKTREE_ID,
      fileViewMode: "diff",
    };
    render(paneElement());
    await act(async () => {});
    const readsBefore = readMock.mock.calls.length;

    await emit("revealed");

    expect(readMock.mock.calls.length).toBe(readsBefore);
    expect(retry).not.toHaveBeenCalled();
  });

  it("stops listening once the pane unmounts", async () => {
    readMock.mockResolvedValue({ content: "v1" });
    const { unmount } = await renderPane({});

    unmount();

    expect(lifecycleListeners.size).toBe(0);
  });

  describe("dock parking", () => {
    it("defers the re-read while parked offscreen, then runs it once on activation", async () => {
      // A dock panel stays mounted in the offscreen parking container whether
      // or not its popover is open, so an ungated reveal would re-read — and
      // restart any media — for something nobody can see.
      readMock.mockResolvedValue({ content: "v1" });
      dockState.activeDockTerminalId = "other-panel";
      const { rerender } = await renderPane({ location: "dock" });
      const readsBefore = readMock.mock.calls.length;

      await emit("revealed");
      await emit("revealed");
      expect(readMock.mock.calls.length).toBe(readsBefore);

      dockState.activeDockTerminalId = "file-1";
      await act(async () => {
        rerender(paneElement({ location: "dock" }));
      });

      // Two missed reveals owe one catch-up: the work is "read what is on disk
      // now", not "replay every switch".
      expect(readMock.mock.calls.length).toBe(readsBefore + 1);
    });

    it("re-reads immediately when the dock panel is the active one", async () => {
      readMock.mockResolvedValue({ content: "v1" });
      dockState.activeDockTerminalId = "file-1";
      await renderPane({ location: "dock" });
      const readsBefore = readMock.mock.calls.length;

      await emit("revealed");

      expect(readMock.mock.calls.length).toBe(readsBefore + 1);
    });
  });

  describe("media and PDF", () => {
    // The surfaces with no other safety net: their reload key deliberately does
    // not move on a worktree tick, so before this the only way to see new bytes
    // was pressing Refresh.
    const mediaFetchMock =
      vi.fn<
        (
          input: string | URL | Request
        ) => Promise<Pick<Response, "ok" | "status" | "headers" | "blob">>
      >();
    const realCreateObjectURL = URL.createObjectURL;
    const realRevokeObjectURL = URL.revokeObjectURL;
    const realFetch = globalThis.fetch;
    beforeEach(() => {
      mediaFetchMock.mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers(),
        blob: () => Promise.resolve(new Blob(["x"])),
      });
      vi.stubGlobal("fetch", mediaFetchMock);
      // Unique per call: a constant would let a remount pass as continuity, and
      // hide a stale response arriving after a newer one.
      let objectUrlSequence = 0;
      URL.createObjectURL = vi.fn(() => `blob:app://daintree/media-${objectUrlSequence++}`);
      URL.revokeObjectURL = vi.fn();
    });
    afterEach(() => {
      vi.stubGlobal("fetch", realFetch);
      mediaFetchMock.mockReset();
      URL.createObjectURL = realCreateObjectURL;
      URL.revokeObjectURL = realRevokeObjectURL;
    });

    it("re-fetches the video on reveal", async () => {
      const { container } = await renderPane({ filePath: "/repo/media/demo.mp4" });
      await waitFor(() => expect(container.querySelector("video")).not.toBeNull());
      const fetchesBefore = mediaFetchMock.mock.calls.length;

      await emit("revealed");

      await waitFor(() => expect(mediaFetchMock.mock.calls.length).toBe(fetchesBefore + 1));
    });

    it("re-fetches the audio on reveal", async () => {
      // Its own nonce condition, separate from video's — a regression in one
      // would leave the other's test green.
      const { container } = await renderPane({ filePath: "/repo/media/track.mp3" });
      await waitFor(() => expect(container.querySelector("audio")).not.toBeNull());
      const fetchesBefore = mediaFetchMock.mock.calls.length;

      await emit("revealed");

      await waitFor(() => expect(mediaFetchMock.mock.calls.length).toBe(fetchesBefore + 1));
    });

    // jsdom neither decodes media nor tracks playback: `fireEvent.play` fires
    // the event but leaves `paused` true, so the preview's own paused/ended
    // read would see the opposite of what the test just said happened.
    function setPlaybackState(
      element: HTMLMediaElement,
      state: { paused: boolean; ended?: boolean }
    ): void {
      Object.defineProperty(element, "paused", { configurable: true, value: state.paused });
      Object.defineProperty(element, "ended", { configurable: true, value: state.ended ?? false });
    }

    it("leaves a playing video alone on reveal (#12165)", async () => {
      // Coming back to a project is this pane catching up, not a request for
      // fresh bytes — and a re-fetch mints a new object URL, which remounts the
      // player and drops the viewer back to zero.
      const { container } = await renderPane({ filePath: "/repo/media/demo.mp4" });
      await waitFor(() => expect(container.querySelector("video")).not.toBeNull());
      const video = container.querySelector("video")!;
      setPlaybackState(video, { paused: false });
      fireEvent.play(video);
      const fetchesBefore = mediaFetchMock.mock.calls.length;
      const srcBefore = video.getAttribute("src");

      await emit("revealed");

      expect(mediaFetchMock.mock.calls.length).toBe(fetchesBefore);
      // The same element on the same blob. Fetch count alone would stay green
      // for a regression that remounted the player without re-requesting it.
      expect(container.querySelector("video")).toBe(video);
      expect(video.getAttribute("src")).toBe(srcBefore);
    });

    it("leaves playing audio alone on reveal, then re-fetches once it ends (#12165)", async () => {
      // Its own nonce condition, separate from video's — and the second half
      // proves the suppression is scoped to playback rather than permanent.
      const { container } = await renderPane({ filePath: "/repo/media/track.mp3" });
      await waitFor(() => expect(container.querySelector("audio")).not.toBeNull());
      const audio = container.querySelector("audio")!;
      setPlaybackState(audio, { paused: false });
      fireEvent.play(audio);
      const fetchesBefore = mediaFetchMock.mock.calls.length;
      const srcBefore = audio.getAttribute("src");

      await emit("revealed");
      expect(mediaFetchMock.mock.calls.length).toBe(fetchesBefore);
      expect(container.querySelector("audio")).toBe(audio);
      expect(audio.getAttribute("src")).toBe(srcBefore);

      // The spec leaves `paused` false at the end of a track, so `ended` is the
      // only thing that says this one stopped.
      setPlaybackState(audio, { paused: false, ended: true });
      fireEvent.ended(audio);
      await emit("revealed");

      await waitFor(() => expect(mediaFetchMock.mock.calls.length).toBe(fetchesBefore + 1));
    });

    it("still re-fetches playing media when Refresh is pressed (#12165)", async () => {
      // A gesture outranks playback: someone pressing Refresh mid-track is
      // asking for the rewritten bytes and accepts losing their place.
      const { container } = await renderPane({ filePath: "/repo/media/track.mp3" });
      await waitFor(() => expect(container.querySelector("audio")).not.toBeNull());
      const audio = container.querySelector("audio")!;
      setPlaybackState(audio, { paused: false });
      fireEvent.play(audio);
      const fetchesBefore = mediaFetchMock.mock.calls.length;

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      });

      await waitFor(() => expect(mediaFetchMock.mock.calls.length).toBe(fetchesBefore + 1));
    });

    it("does not carry playing state to the next media file (#12165)", async () => {
      // The stale-flag failure this would otherwise invite: a track left
      // playing, then a different file opened, and every later reveal silently
      // refusing to refresh a player that was never running.
      const { container, rerender } = await renderPane({ filePath: "/repo/media/track.mp3" });
      await waitFor(() => expect(container.querySelector("audio")).not.toBeNull());
      const audio = container.querySelector("audio")!;
      setPlaybackState(audio, { paused: false });
      fireEvent.play(audio);

      panelsById["file-1"] = {
        id: "file-1",
        kind: "file",
        filePath: "/repo/media/other.mp3",
        worktreeId: WORKTREE_ID,
      };
      await act(async () => {
        rerender(paneElement());
      });
      await waitFor(() => expect(container.querySelector("audio")).not.toBeNull());
      const fetchesBefore = mediaFetchMock.mock.calls.length;

      await emit("revealed");

      await waitFor(() => expect(mediaFetchMock.mock.calls.length).toBe(fetchesBefore + 1));
    });

    it("re-navigates the PDF frame on reveal", async () => {
      const { container } = await renderPane({ filePath: "/repo/docs/spec.pdf" });
      await waitFor(() => expect(container.querySelector("iframe")).not.toBeNull());
      const srcBefore = container.querySelector("iframe")?.getAttribute("src");

      await emit("revealed");

      await waitFor(() =>
        expect(container.querySelector("iframe")?.getAttribute("src")).not.toBe(srcBefore)
      );
    });

    it("leaves the PDF frame alone on active", async () => {
      const { container } = await renderPane({ filePath: "/repo/docs/spec.pdf" });
      await waitFor(() => expect(container.querySelector("iframe")).not.toBeNull());
      const srcBefore = container.querySelector("iframe")?.getAttribute("src");

      await emit("active");

      expect(container.querySelector("iframe")?.getAttribute("src")).toBe(srcBefore);
    });
  });
});

// #12136: one shared toolbar control puts the file's raw text on the clipboard.
// What this suite owns is the data FilePane selects for it and where it sits;
// the flash timing and cleanup belong to FileViewerToolbar's own suite.
describe("FilePane copy file contents (#12136)", () => {
  const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
  const copyButton = () => screen.queryByRole("button", { name: "Copy file contents" });

  beforeEach(() => {
    writeText.mockReset();
    writeText.mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  });

  async function renderPane(filePath: string, fileViewMode?: string, worktreeId?: string) {
    panelsById["file-1"] = { id: "file-1", kind: "file", filePath, fileViewMode, worktreeId };
    const view = render(
      <TooltipProvider>
        <FilePane
          id="file-1"
          title={filePath.split("/").pop() ?? filePath}
          isFocused={false}
          location="grid"
          onFocus={() => {}}
          onClose={() => {}}
        />
      </TooltipProvider>
    );
    // Can't wait on readMock — the media branches short-circuit before it.
    await act(async () => {});
    return view;
  }

  async function copy() {
    fireEvent.click(await screen.findByRole("button", { name: "Copy file contents" }));
  }

  it("copies the text of a loaded file", async () => {
    readMock.mockResolvedValue({ content: "const a = 1;\n" });
    await renderPane("/repo/src/index.ts");

    await copy();

    await waitFor(() => expect(writeText).toHaveBeenCalledWith("const a = 1;\n"));
  });

  it("copies markdown source while the rendered view is showing", async () => {
    readMock.mockResolvedValue({ content: "# title\n\nbody\n" });
    await renderPane("/repo/docs/spec.md", "rendered");
    // Anchor the claim: a fall back to source would copy the same string and
    // leave this green without ever exercising the rendered branch.
    expect(await screen.findByTestId("markdown-viewer-mock")).toBeTruthy();

    await copy();

    await waitFor(() => expect(writeText).toHaveBeenCalledWith("# title\n\nbody\n"));
  });

  it("copies HTML source while the sandboxed preview is showing", async () => {
    readMock.mockResolvedValue({
      content: "<h1>hi</h1>\n",
      htmlPreviewUrl: "daintree-html://tok/report.html",
    });
    await renderPane("/repo/dist/report.html", "rendered");
    expect(await screen.findByTestId("html-viewer-mock")).toBeTruthy();

    await copy();

    await waitFor(() => expect(writeText).toHaveBeenCalledWith("<h1>hi</h1>\n"));
  });

  it("offers the control for an empty file and copies the empty string", async () => {
    readMock.mockResolvedValue({ content: "" });
    await renderPane("/repo/src/empty.ts");

    await copy();

    // A `content || null` gate would hide the button here while the toolbar's
    // own unit test stayed green.
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(""));
  });

  it("copies the file, not the diff, while the diff view is showing", async () => {
    // Deliberately different strings: the pane holds both at once, and a gate on
    // the wrong one would still look right in every other mode.
    readMock.mockResolvedValue({ content: "the whole file\n" });
    useDiffContentMock.mockReturnValue({
      content: "@@ -1 +1 @@\n-old\n+new\n",
      stale: false,
      retry: vi.fn(),
    });
    worktreeState.worktrees.set("wt-1", {
      id: "wt-1",
      path: "/repo",
      worktreeChanges: { changes: [{ path: "/repo/src/index.ts", status: "modified" }] },
    });
    await renderPane("/repo/src/index.ts", "diff", "wt-1");
    expect(await screen.findByTestId("diff-viewer-mock")).toBeTruthy();

    await copy();

    await waitFor(() => expect(writeText).toHaveBeenCalledWith("the whole file\n"));
  });

  it("keeps an SVG's own read-error cause rather than calling it an image decode", async () => {
    readMock.mockRejectedValue(new ClientAppError("PERMISSION", "PERMISSION"));
    await renderPane("/repo/assets/icon.svg");

    const body = await screen.findByTestId("file-pane-unavailable");
    expect(body.textContent).toContain("No permission to read this file");
    expect(body.textContent).not.toContain("Couldn't load this image");
  });

  it("folds its actions into one menu when the toolbar is narrow, keeping the path", async () => {
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 0, 320, 30));
    try {
      readMock.mockResolvedValue({ content: "x" });
      await renderPane("/repo/src/index.ts");

      expect(await screen.findByRole("button", { name: "More actions" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Open in editor" })).toBeNull();
      expect(screen.getByRole("button", { name: /^Copy file path/ })).toBeTruthy();
    } finally {
      rect.mockRestore();
    }
  });

  it("withholds the control until the read settles", async () => {
    readMock.mockReturnValue(new Promise(() => {}));
    await renderPane("/repo/src/index.ts");

    expect(copyButton()).toBeNull();
  });

  it.each(["BINARY_FILE", "FILE_TOO_LARGE", "LFS_POINTER"] as const)(
    "withholds the control when the read failed with %s",
    async (code) => {
      // A real ClientAppError, not `Object.assign(new Error(), { code })`:
      // `isClientAppError` keys off `name === "AppError"`, so the plain Error
      // lands in the INVALID_PATH branch and never exercises this code at all.
      readMock.mockRejectedValue(new ClientAppError(code, code));
      await renderPane("/repo/src/blob.bin");

      // Prove the pane actually settled into the matching error, or the absence
      // below could just be a frame that never rendered.
      expect(await screen.findByTestId("file-pane-unavailable")).toBeTruthy();
      // The extension says nothing here; the read is what knows, and its failure
      // is what has to keep the button away.
      expect(copyButton()).toBeNull();
    }
  );

  it.each([
    ["NOT_A_FILE", false],
    ["PERMISSION", true],
  ] as const)("offers Retry for %s: %s", async (code, expected) => {
    // A directory never becomes a readable file, so its Retry would be dead
    // (#12309) — while a permission failure can genuinely clear.
    readMock.mockRejectedValue(new ClientAppError(code, code));
    await renderPane("/repo/vendor/sub");

    expect(await screen.findByTestId("file-pane-unavailable")).toBeTruthy();
    const hasRetry = [...document.querySelectorAll("button")].some(
      (button) => button.textContent === "Retry"
    );
    expect(hasRetry).toBe(expected);
  });

  // Video and audio fetch their bytes into a blob URL; without the stub the
  // element never mounts and the absence assertions below would pass for the
  // wrong reason. Restored one global at a time rather than through
  // `vi.unstubAllGlobals()`: vitest.setup.ts installs ResizeObserver and rAF
  // once at module load, so a blanket unstub here would strip them from every
  // test that runs after this block.
  describe("non-text previews", () => {
    const realFetch = globalThis.fetch;
    const realCreateObjectURL = URL.createObjectURL;
    const realRevokeObjectURL = URL.revokeObjectURL;

    beforeEach(() => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          headers: new Headers(),
          blob: () => Promise.resolve(new Blob(["x"])),
        })
      );
      URL.createObjectURL = vi.fn(() => "blob:app://daintree/media-preview");
      URL.revokeObjectURL = vi.fn();
    });

    afterEach(() => {
      vi.stubGlobal("fetch", realFetch);
      URL.createObjectURL = realCreateObjectURL;
      URL.revokeObjectURL = realRevokeObjectURL;
    });

    it.each([
      ["an image", "/repo/logo.png", "img"],
      ["a video", "/repo/media/demo.webm", "video"],
      ["audio", "/repo/media/track.mp3", "audio"],
      ["a PDF", "/repo/docs/spec.pdf", "iframe"],
    ])("withholds the control for %s", async (_case, filePath, selector) => {
      const { container } = await renderPane(filePath);

      // Anchored to the preview element: asserting absence on a pane that never
      // reached its terminal state would pass for the wrong reason.
      await waitFor(() => expect(container.querySelector(selector)).not.toBeNull());
      expect(copyButton()).toBeNull();
    });

    it("withholds the control for an SVG, whose raw source the pane discards", async () => {
      // Valid SVG on purpose: the shared default read is not, so the sanitizer
      // would reject it and this would assert absence from the error state
      // instead of from the svg state it is meant to cover.
      readMock.mockResolvedValue({
        content: '<svg xmlns="http://www.w3.org/2000/svg"><rect /></svg>',
      });
      const { container } = await renderPane("/repo/icon.svg");

      // An SVG data-URL `<img>` and not `"svg"`: every lucide icon in the
      // toolbar is an <svg>, so the loose selector would match one of those and
      // pass without the SVG branch ever rendering. FileImagePreview shows that
      // `<img>` only when it has sanitized markup, the state under test.
      await waitFor(() =>
        expect(container.querySelector('img[src^="data:image/svg+xml,"]')).not.toBeNull()
      );
      expect(copyButton()).toBeNull();
    });
  });

  it("retires the control when the file it was offered for turns into media", async () => {
    readMock.mockResolvedValue({ content: "x" });
    const { rerender } = await renderPane("/repo/src/index.ts");
    await screen.findByRole("button", { name: "Copy file contents" });

    panelsById["file-1"] = { id: "file-1", kind: "file", filePath: "/repo/logo.png" };
    rerender(
      <TooltipProvider>
        <FilePane
          id="file-1"
          title="logo.png"
          isFocused={false}
          location="grid"
          onFocus={() => {}}
          onClose={() => {}}
        />
      </TooltipProvider>
    );
    await act(async () => {});

    expect(copyButton()).toBeNull();
  });

  it("sits ahead of Reveal and Open in editor", async () => {
    readMock.mockResolvedValue({ content: "x" });
    await renderPane("/repo/src/index.ts");
    await screen.findByRole("button", { name: "Copy file contents" });

    const buttons = Array.from(screen.getByRole("toolbar").querySelectorAll("button")).map((b) =>
      b.getAttribute("aria-label")
    );
    // The exact tail, not index arithmetic: a difference of 2 also holds with an
    // unrelated control wedged between them. The reveal label is platform-worded,
    // so take it from the same helper the component uses. FileBrowserViewer's
    // suite asserts the identical suffix — that parity is what #12136 asked for.
    expect(buttons.slice(-3)).toEqual(["Copy file contents", revealCopy().label, "Open in editor"]);
  });
});

// #12323: a Markdown file inside a governed root gets a fourth "Edit" option
// when a built-in editor plugin claims its extension and is enabled. Edit is
// the only writable mode; the draft it produces is document state the panel
// chrome and the Rendered preview both read.
describe("FilePane edit mode (#12323)", () => {
  const WORKTREE_ID = "wt-1";
  const WORKTREE_PATH = "/repo";

  function seedWorktree() {
    worktreeState.worktrees.set(WORKTREE_ID, { id: WORKTREE_ID, path: WORKTREE_PATH });
  }

  function paneElement(location: "grid" | "dialog" = "grid") {
    return (
      <TooltipProvider>
        <FilePane
          id="file-1"
          title="spec.md"
          isFocused={true}
          location={location}
          onFocus={() => {}}
          onClose={() => {}}
        />
      </TooltipProvider>
    );
  }

  async function renderPane(options: {
    filePath?: string;
    worktreeId?: string | undefined;
    fileViewMode?: string;
    content?: string;
    byteLength?: number;
    location?: "grid" | "dialog";
  }) {
    readMock.mockResolvedValue({
      content: options.content ?? "# Plan\n",
      ...(options.byteLength === undefined ? {} : { byteLength: options.byteLength }),
    });
    panelsById["file-1"] = {
      id: "file-1",
      kind: "file",
      filePath: options.filePath ?? "/repo/docs/spec.md",
      worktreeId: "worktreeId" in options ? options.worktreeId : WORKTREE_ID,
      fileViewMode: options.fileViewMode,
    };
    const view = render(paneElement(options.location));
    await act(async () => {});
    return view;
  }

  function toggleLabels(): string[] {
    return screen
      .queryAllByRole("radio")
      .map((b) => b.textContent ?? "")
      .filter((label) => ["Source", "Rendered", "Diff", "Edit"].includes(label));
  }

  beforeEach(() => {
    fileEditorState.resolved = { maxBytes: 2 * 1024 * 1024 };
    fileEditorState.renderedProps = [];
    useFileDocumentStore.setState({ byPanelId: {} });
  });

  afterEach(() => {
    fileEditorState.resolved = null;
    useFileDocumentStore.setState({ byPanelId: {} });
  });

  it("offers Edit last for a claimed Markdown file inside its worktree", async () => {
    seedWorktree();
    await renderPane({});
    expect(toggleLabels()).toEqual(["Source", "Rendered", "Edit"]);
  });

  it("hides Edit when no enabled plugin claims the file, and clamps a persisted edit mode to Source without rewriting it", async () => {
    seedWorktree();
    fileEditorState.resolved = null;
    await renderPane({ fileViewMode: "edit" });
    expect(toggleLabels()).toEqual(["Source", "Rendered"]);
    expect(screen.queryByTestId("file-editor-mock")).toBeNull();
    // Markdown source is the MarkdownViewer in source mode.
    expect(screen.getByTestId("markdown-viewer-mock")).toBeTruthy();
    expect(setFileViewModeMock).not.toHaveBeenCalled();
  });

  it("hides Edit for a file outside every governed root", async () => {
    // No worktree and no project: the read root falls back to the parent
    // directory, which the host does not govern.
    await renderPane({ filePath: "/elsewhere/notes.md", worktreeId: undefined });
    expect(toggleLabels()).toEqual(["Source", "Rendered"]);
  });

  it("hides Edit above the editor's byte ceiling", async () => {
    seedWorktree();
    fileEditorState.resolved = { maxBytes: 4 };
    await renderPane({ content: "# a long enough file\n" });
    expect(toggleLabels()).toEqual(["Source", "Rendered"]);
  });

  it("judges the byte ceiling by the bytes the read reported, not the decoded text", async () => {
    seedWorktree();
    fileEditorState.resolved = { maxBytes: 4 };
    // Three characters, but the read counted more bytes on disk than the
    // editor takes (a BOM, invalid sequences): the read is the authority.
    const over = await renderPane({ content: "abc", byteLength: 5 });
    expect(toggleLabels()).toEqual(["Source", "Rendered"]);
    over.unmount();

    await renderPane({ content: "# long decoded text\n", byteLength: 4 });
    expect(toggleLabels()).toEqual(["Source", "Rendered", "Edit"]);
  });

  it("counts the text's UTF-8 bytes when the read reports none", async () => {
    seedWorktree();
    fileEditorState.resolved = { maxBytes: 4 };
    // Two characters, six bytes.
    await renderPane({ content: "€€" });
    expect(toggleLabels()).toEqual(["Source", "Rendered"]);
  });

  it("keeps Edit reachable when it was asked for and the preview read failed", async () => {
    seedWorktree();
    readMock.mockRejectedValue(new ClientAppError("NOT_FOUND", "gone"));
    panelsById["file-1"] = {
      id: "file-1",
      kind: "file",
      filePath: "/repo/docs/spec.md",
      worktreeId: WORKTREE_ID,
      fileViewMode: "edit",
    };
    render(paneElement());
    await act(async () => {});
    expect(toggleLabels()).toEqual(["Source", "Rendered", "Edit"]);
    expect(await screen.findByTestId("file-editor-mock")).toBeTruthy();
    expect(screen.queryByText(FILE_READ_ERROR_MESSAGES.NOT_FOUND)).toBeNull();
  });

  it("does not offer Edit for an unreadable file nobody asked to edit", async () => {
    seedWorktree();
    readMock.mockRejectedValue(new ClientAppError("NOT_FOUND", "gone"));
    panelsById["file-1"] = {
      id: "file-1",
      kind: "file",
      filePath: "/repo/docs/spec.md",
      worktreeId: WORKTREE_ID,
    };
    render(paneElement());
    await act(async () => {});
    expect(toggleLabels()).toEqual(["Source", "Rendered"]);
    expect(screen.queryByTestId("file-editor-mock")).toBeNull();
  });

  it("keeps the dialog read-only", async () => {
    seedWorktree();
    await renderPane({ location: "dialog" });
    expect(toggleLabels()).toEqual(["Source", "Rendered"]);
  });

  it("mounts the editor slot with the panel's fixed identity in edit mode", async () => {
    seedWorktree();
    await renderPane({ fileViewMode: "edit" });
    expect(await screen.findByTestId("file-editor-mock")).toBeTruthy();
    const props = fileEditorState.renderedProps.at(-1);
    expect(props).toMatchObject({
      panelId: "file-1",
      filePath: "/repo/docs/spec.md",
      fileName: "spec.md",
      rootPath: WORKTREE_PATH,
      worktreePath: WORKTREE_PATH,
      wrapLines: false,
    });
    // Source and Rendered stay out of the tree while Edit owns the body.
    expect(screen.queryByTestId("code-viewer-mock")).toBeNull();
    expect(screen.queryByTestId("markdown-viewer-mock")).toBeNull();
  });

  it("remounts the built-in editor when the pane navigates to another file", async () => {
    seedWorktree();
    const view = await renderPane({ fileViewMode: "edit" });
    expect(await screen.findByTestId("file-editor-mock")).toBeTruthy();
    const before = fileEditorState.mounts;
    panelsById["file-1"] = {
      id: "file-1",
      kind: "file",
      filePath: "/repo/docs/other.md",
      worktreeId: WORKTREE_ID,
      fileViewMode: "edit",
    };
    view.rerender(paneElement());
    await act(async () => {});
    expect(fileEditorState.mounts).toBe(before + 1);
  });

  it("hands focus to the Rendered segment, not the first one, when leaving Edit for Rendered", async () => {
    seedWorktree();
    const view = await renderPane({ fileViewMode: "edit" });
    expect(await screen.findByTestId("file-editor-mock")).toBeTruthy();
    expect(document.activeElement).toBe(document.body);
    panelsById["file-1"] = {
      id: "file-1",
      kind: "file",
      filePath: "/repo/docs/spec.md",
      worktreeId: WORKTREE_ID,
      fileViewMode: "rendered",
    };
    view.rerender(paneElement());
    await act(async () => {});
    const rendered = screen.getByRole("radio", { name: "Rendered" });
    expect(rendered.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(rendered);
  });

  it("offers the wrap toggle in edit mode, shared with Source", async () => {
    seedWorktree();
    await renderPane({ fileViewMode: "edit" });
    const wrap = screen.getByRole("button", { name: "Wrap long lines" });
    await act(async () => {
      wrap.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(setMarkdownWrapLinesMock).toHaveBeenCalledWith(true);
  });

  it("shows the dirty mark in every mode while a draft exists, and previews the draft in Rendered", async () => {
    seedWorktree();
    await renderPane({ fileViewMode: "rendered" });
    expect(screen.queryByTestId("file-pane-dirty")).toBeNull();
    expect(markdownViewerProps.current?.content).toBe("# Plan\n");

    await act(async () => {
      useFileDocumentStore.getState().setFileDocument("file-1", {
        identityKey: "doc",
        draftText: "# Plan (edited)\n",
        dirty: true,
        conflict: false,
        save: async () => ({ status: "saved" as const }),
        discard: async () => {},
      });
    });
    expect(screen.getByTestId("file-pane-dirty").getAttribute("aria-label")).toBe(
      "Unsaved changes"
    );
    expect(markdownViewerProps.current?.content).toBe("# Plan (edited)\n");

    await act(async () => {
      useFileDocumentStore.getState().setFileDocument("file-1", {
        identityKey: "doc",
        draftText: "# Plan (edited)\n",
        dirty: true,
        conflict: true,
        save: async () => ({ status: "saved" as const }),
        discard: async () => {},
      });
    });
    expect(screen.getByTestId("file-pane-dirty").getAttribute("aria-label")).toBe(
      "Unsaved changes — file changed on disk"
    );
  });

  // A file Source refuses only for its size still opens in an editor with room.
  it("keeps Edit on offer for a file refused only for its size", async () => {
    seedWorktree();
    readMock.mockRejectedValue(
      new ClientAppError("FILE_TOO_LARGE", "too big", undefined, {
        code: "FILE_TOO_LARGE",
        sizeBytes: 600 * 1024,
      })
    );
    panelsById["file-1"] = {
      id: "file-1",
      kind: "file",
      filePath: "/repo/docs/spec.md",
      worktreeId: WORKTREE_ID,
      fileViewMode: "source",
    };
    render(paneElement());
    await act(async () => {});
    expect(screen.getByRole("radio", { name: "Edit" })).toBeTruthy();
  });

  // A file that grows past Source's cap now surfaces the refusal (#17336), but
  // a standing draft is document state and Rendered keeps previewing it.
  it("keeps previewing a draft in Rendered when the file grows too large to read", async () => {
    seedWorktree();
    useFileDocumentStore.getState().setFileDocument("file-1", {
      identityKey: "doc",
      draftText: "# Plan (edited)\n",
      dirty: true,
      conflict: false,
      save: async () => ({ status: "saved" as const }),
      discard: async () => {},
    });
    readMock.mockRejectedValue(
      new ClientAppError("FILE_TOO_LARGE", "too big", undefined, {
        code: "FILE_TOO_LARGE",
        sizeBytes: 600 * 1024,
      })
    );
    panelsById["file-1"] = {
      id: "file-1",
      kind: "file",
      filePath: "/repo/docs/spec.md",
      worktreeId: WORKTREE_ID,
      fileViewMode: "rendered",
    };
    render(paneElement());
    await act(async () => {});
    expect(markdownViewerProps.current?.content).toBe("# Plan (edited)\n");
    expect(screen.queryByTestId("file-pane-unavailable")).toBeNull();
  });

  // #13920: the host refuses a save from a view another screen drives.
  describe("while another screen drives the project", () => {
    const drivenElsewhere = {
      projectId: "proj-1",
      holder: {
        leaseId: 1,
        endpointId: "remote:-9",
        clientId: "client-c",
        clientName: "greg-mbp",
        isHostLocal: false,
        acquiredAt: 0,
      },
      drivingHere: false,
      isHolderEndpoint: false,
      viewerIsHostLocal: true,
    };

    afterEach(() => {
      seedDriveLeaseView(null);
    });

    it("withholds Edit, and keeps a persisted edit mode for when control comes back", async () => {
      seedWorktree();
      seedDriveLeaseView(drivenElsewhere);
      await renderPane({ fileViewMode: "edit" });
      expect(toggleLabels()).toEqual(["Source", "Rendered"]);
      expect(screen.queryByTestId("file-editor-mock")).toBeNull();
      expect(setFileViewModeMock).not.toHaveBeenCalled();

      await act(async () => {
        seedDriveLeaseView({ ...drivenElsewhere, holder: null, drivingHere: true });
      });
      expect(toggleLabels()).toEqual(["Source", "Rendered", "Edit"]);
      expect(await screen.findByTestId("file-editor-mock")).toBeTruthy();
    });

    it("keeps an open editor with nothing published yet until the pane leaves Edit", async () => {
      seedWorktree();
      const view = await renderPane({ fileViewMode: "edit" });
      const editor = await screen.findByTestId("file-editor-mock");
      await act(async () => {
        seedDriveLeaseView(drivenElsewhere);
      });
      // Same node: a composition or an unpublished keystroke in it survives.
      expect(screen.getByTestId("file-editor-mock")).toBe(editor);
      expect(toggleLabels()).toEqual(["Source", "Rendered", "Edit"]);

      panelsById["file-1"] = {
        id: "file-1",
        kind: "file",
        filePath: "/repo/docs/spec.md",
        worktreeId: WORKTREE_ID,
        fileViewMode: "source",
      };
      view.rerender(paneElement());
      await act(async () => {});
      expect(toggleLabels()).toEqual(["Source", "Rendered"]);
    });

    it("keeps the editor and its draft when control is taken mid-edit", async () => {
      seedWorktree();
      await renderPane({ fileViewMode: "edit" });
      await act(async () => {
        useFileDocumentStore.getState().setFileDocument("file-1", {
          identityKey: "doc",
          draftText: "# Plan (edited)\n",
          dirty: true,
          conflict: false,
          save: async () => ({ status: "conflict" as const, reason: "The file changed on disk" }),
          discard: async () => {},
        });
      });
      await act(async () => {
        seedDriveLeaseView(drivenElsewhere);
      });
      expect(toggleLabels()).toEqual(["Source", "Rendered", "Edit"]);
      expect(screen.getByTestId("file-editor-mock")).toBeTruthy();
    });
  });

  describe("installed and project plugin editors (#13809)", () => {
    function candidate(pluginId: string, pluginName: string, mode: "edit" | "view") {
      return {
        choiceId: `${pluginId}/main`,
        pluginId,
        pluginName,
        editor: { id: "main", mode, extensions: ["md", "csv"], paths: [], maxBytes: 1024 },
        view: {
          id: `plugin-view:${pluginId}/editor`,
          pluginId,
          viewId: "editor",
          location: "fileEditor",
          name: `${pluginName} fileEditor`,
          componentPath: `plugin://${pluginId}/editor.js`,
        },
      };
    }

    function radioLabels(): string[] {
      return screen.queryAllByRole("radio").map((b) => b.textContent ?? "");
    }

    beforeEach(() => {
      fileEditorState.pluginHostProps = [];
      useFileEditorChoicesStore.setState({ choices: {}, loaded: true });
    });

    afterEach(() => {
      fileEditorState.plugin = { edit: [], view: [] };
      useFileEditorChoicesStore.setState({ choices: {}, loaded: false });
    });

    it("keeps the built-in editor by default and offers the plugin through Edit with…", async () => {
      seedWorktree();
      fileEditorState.plugin.edit = [candidate("acme.records", "Acme records", "edit")];
      await renderPane({ fileViewMode: "edit" });
      expect(radioLabels()).toEqual(["Source", "Rendered", "Edit"]);
      expect(await screen.findByTestId("file-editor-mock")).toBeTruthy();
      expect(screen.queryByTestId("plugin-file-editor-mock")).toBeNull();
      expect(screen.getByTestId("file-editor-picker").textContent).toContain("Edit with…");
    });

    it("opens the remembered plugin editor, labelled with the plugin's name", async () => {
      seedWorktree();
      fileEditorState.plugin.edit = [candidate("acme.records", "Acme records", "edit")];
      useFileEditorChoicesStore.setState({
        choices: { "edit:md": "acme.records/main" },
        loaded: true,
      });
      await renderPane({ fileViewMode: "edit" });
      expect(radioLabels()).toEqual(["Source", "Rendered", "Edit · Acme records"]);
      expect(await screen.findByTestId("plugin-file-editor-mock")).toBeTruthy();
      expect(screen.queryByTestId("file-editor-mock")).toBeNull();
      expect(fileEditorState.pluginHostProps.at(-1)).toMatchObject({
        panelId: "file-1",
        filePath: "/repo/docs/spec.md",
        rootPath: WORKTREE_PATH,
      });
    });

    it("lets a plugin viewer fill Rendered for a type the host can't render", async () => {
      seedWorktree();
      fileEditorState.resolved = null;
      fileEditorState.plugin.view = [candidate("acme.csv", "Acme CSV", "view")];
      await renderPane({
        filePath: "/repo/data/table.csv",
        fileViewMode: "rendered",
        content: "a,b\n",
      });
      expect(radioLabels()).toEqual(["Source", "Rendered · Acme CSV"]);
      expect(await screen.findByTestId("plugin-file-editor-mock")).toBeTruthy();
      expect(screen.queryByTestId("file-editor-picker")).toBeNull();
    });

    it("skips a remembered editor too small for the file and offers one that fits", async () => {
      seedWorktree();
      fileEditorState.resolved = { maxBytes: 4 };
      const roomy = candidate("acme.records", "Acme records", "edit");
      roomy.editor.maxBytes = 1024;
      fileEditorState.plugin.edit = [roomy];
      useFileEditorChoicesStore.setState({ choices: { "edit:md": "host" }, loaded: true });
      await renderPane({ fileViewMode: "edit", content: "# a long enough file\n" });
      expect(radioLabels()).toEqual(["Source", "Rendered", "Edit · Acme records"]);
      expect(await screen.findByTestId("plugin-file-editor-mock")).toBeTruthy();
    });

    it("keeps the built-in editor while it holds a draft, whatever was picked", async () => {
      seedWorktree();
      fileEditorState.plugin.edit = [candidate("acme.records", "Acme records", "edit")];
      useFileEditorChoicesStore.setState({
        choices: { "edit:md": "acme.records/main" },
        loaded: true,
      });
      useFileDocumentStore.getState().setFileDocument("file-1", {
        identityKey: "builtin-doc",
        draftText: "# Plan (edited)\n",
        dirty: true,
        conflict: false,
        save: async () => ({ status: "saved" as const }),
        discard: async () => {},
      });
      await renderPane({ fileViewMode: "edit" });
      expect(radioLabels()).toEqual(["Source", "Rendered", "Edit"]);
      expect(await screen.findByTestId("file-editor-mock")).toBeTruthy();
      expect(screen.queryByTestId("plugin-file-editor-mock")).toBeNull();
      expect(screen.queryByTestId("file-editor-picker")).toBeNull();
    });

    function refusedFor(sizeBytes: number | null) {
      readMock.mockRejectedValue(
        new ClientAppError(
          "FILE_TOO_LARGE",
          "too big",
          undefined,
          sizeBytes === null ? undefined : { code: "FILE_TOO_LARGE", sizeBytes }
        )
      );
    }

    function seedRefusedCsv(sizeBytes: number | null, fileViewMode?: string) {
      seedWorktree();
      fileEditorState.resolved = null;
      const viewer = candidate("acme.csv", "Acme CSV", "view");
      viewer.editor.maxBytes = 2 * 1024 * 1024;
      fileEditorState.plugin.view = [viewer];
      refusedFor(sizeBytes);
      panelsById["file-1"] = {
        id: "file-1",
        kind: "file",
        filePath: "/repo/data/table.csv",
        worktreeId: WORKTREE_ID,
        fileViewMode,
      };
    }

    it("draws only the plugin viewer when the host's own reader refused a file it fits", async () => {
      // Exactly the viewer's ceiling still fits.
      seedRefusedCsv(2 * 1024 * 1024, "rendered");
      render(paneElement());
      await act(async () => {});
      expect(await screen.findByTestId("plugin-file-editor-mock")).toBeTruthy();
      expect(screen.queryByTestId("file-pane-unavailable")).toBeNull();
    });

    it("never offers a viewer a refused file is too large for", async () => {
      seedRefusedCsv(3 * 1024 * 1024, "rendered");
      render(paneElement());
      await act(async () => {});
      expect(await screen.findByTestId("file-pane-unavailable")).toBeTruthy();
      expect(screen.queryByTestId("plugin-file-editor-mock")).toBeNull();
      expect(fileEditorState.pluginHostProps).toHaveLength(0);
    });

    it("offers no viewer on a refusal that doesn't say how large the file is", async () => {
      seedRefusedCsv(null, "rendered");
      render(paneElement());
      await act(async () => {});
      expect(await screen.findByTestId("file-pane-unavailable")).toBeTruthy();
      expect(fileEditorState.pluginHostProps).toHaveLength(0);
    });

    it("points a Source too large to show at the viewer that fits it", async () => {
      seedRefusedCsv(1024 * 1024, "source");
      render(paneElement());
      await act(async () => {});
      const unavailable = await screen.findByTestId("file-pane-unavailable");
      expect(unavailable.textContent).toContain("Too large for Source");
      expect(unavailable.textContent).toContain("Acme CSV");
      await act(async () => {
        screen.getByRole("button", { name: "Show in Rendered" }).click();
      });
      expect(setFileViewModeMock).toHaveBeenCalledWith("file-1", "rendered");
    });

    it("opens an unset mode in a built-in viewer, and in Source for an installed one", async () => {
      seedWorktree();
      fileEditorState.resolved = null;
      fileEditorState.plugin.view = [
        { ...candidate("daintree.csv-viewer", "CSV viewer", "view"), builtin: true },
      ];
      await renderPane({ filePath: "/repo/data/table.csv", content: "a,b\n" });
      expect(await screen.findByTestId("plugin-file-editor-mock")).toBeTruthy();
      expect(fileEditorState.pluginHostProps.at(-1)).toMatchObject({
        candidate: expect.objectContaining({ choiceId: "daintree.csv-viewer/main" }),
      });
      cleanup();

      fileEditorState.pluginHostProps = [];
      fileEditorState.plugin.view = [candidate("acme.csv", "Acme CSV", "view")];
      await renderPane({ filePath: "/repo/data/table.csv", content: "a,b\n" });
      expect(radioLabels()).toEqual(["Source", "Rendered · Acme CSV"]);
      expect(screen.queryByTestId("plugin-file-editor-mock")).toBeNull();
    });

    it("keeps Source once it is picked over a built-in viewer", async () => {
      seedWorktree();
      fileEditorState.resolved = null;
      fileEditorState.plugin.view = [
        { ...candidate("daintree.csv-viewer", "CSV viewer", "view"), builtin: true },
      ];
      const view = await renderPane({ filePath: "/repo/data/table.csv", content: "a,b\n" });
      expect(await screen.findByTestId("plugin-file-editor-mock")).toBeTruthy();
      await act(async () => {
        screen.getByRole("radio", { name: "Source" }).click();
      });
      expect(setFileViewModeMock).toHaveBeenCalledWith("file-1", "source");

      panelsById["file-1"] = { ...panelsById["file-1"]!, fileViewMode: "source" };
      view.rerender(paneElement());
      await act(async () => {});
      expect(screen.queryByTestId("plugin-file-editor-mock")).toBeNull();
      expect(screen.getByRole("radio", { name: "Source" }).getAttribute("aria-checked")).toBe(
        "true"
      );
    });

    it("keeps a file the read found isn't UTF-8 out of the viewer, through a refresh", async () => {
      seedWorktree();
      fileEditorState.resolved = null;
      fileEditorState.plugin.view = [
        { ...candidate("daintree.csv-viewer", "CSV viewer", "view"), builtin: true },
      ];
      readMock.mockResolvedValue({ content: "caf\ufffd\n", byteLength: 5, encoding: "invalid" });
      panelsById["file-1"] = {
        id: "file-1",
        kind: "file",
        filePath: "/repo/data/legacy.csv",
        worktreeId: WORKTREE_ID,
      };
      render(paneElement());
      await act(async () => {});
      expect(fileEditorState.pluginHostProps).toHaveLength(0);

      let finish: (value: unknown) => void = () => {};
      readMock.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
      await act(async () => {
        screen.getByRole("button", { name: "Refresh" }).click();
      });
      expect(fileEditorState.pluginHostProps).toHaveLength(0);
      await act(async () => finish({ content: "caf\ufffd\n", byteLength: 5, encoding: "invalid" }));
      expect(fileEditorState.pluginHostProps).toHaveLength(0);
    });

    describe("which viewer an unset mode opens", () => {
      const builtin = () => ({
        ...candidate("daintree.csv-viewer", "CSV viewer", "view"),
        builtin: true,
      });
      const installed = () => candidate("acme.csv", "Acme CSV", "view");

      async function openUnset() {
        seedWorktree();
        fileEditorState.resolved = null;
        // Installed first, the order the candidates sort in by id.
        fileEditorState.plugin.view = [installed(), builtin()];
        await renderPane({ filePath: "/repo/data/table.csv", content: "a,b\n" });
        await act(async () => {});
      }

      const mounted = () =>
        (fileEditorState.pluginHostProps.at(-1)?.candidate as { choiceId?: string } | undefined)
          ?.choiceId;

      it("is the built-in while the answers are still loading", async () => {
        useFileEditorChoicesStore.setState({ choices: {}, loaded: false });
        await openUnset();
        expect(mounted()).toBe("daintree.csv-viewer/main");
      });

      it("is the built-in when nothing is remembered", async () => {
        await openUnset();
        expect(mounted()).toBe("daintree.csv-viewer/main");
      });

      it("is the remembered viewer when the user picked an installed one", async () => {
        useFileEditorChoicesStore.setState({
          choices: { "view:csv": "acme.csv/main" },
          loaded: true,
        });
        await openUnset();
        expect(mounted()).toBe("acme.csv/main");
      });
    });

    it("never offers plugin editors in the read-only dialog", async () => {
      seedWorktree();
      fileEditorState.resolved = null;
      fileEditorState.plugin.edit = [candidate("acme.records", "Acme records", "edit")];
      await renderPane({ location: "dialog" });
      expect(radioLabels()).toEqual(["Source", "Rendered"]);
    });

    describe("a project plugin's default editor (#13811)", () => {
      const SLOT = fileEditorSlotKey("docs/*.md");

      function pinnedPanel(fileViewMode: string) {
        panelsById["file-1"] = {
          id: "file-1",
          kind: "file",
          filePath: "/repo/docs/spec.md",
          worktreeId: WORKTREE_ID,
          fileViewMode,
          fileEditorChoice: "acme.records/main",
        };
      }

      afterEach(() => {
        fileDefaultState.value = null;
        _resetPluginProjectSurfacesStoreForTest();
      });

      it("opens the editor pinned to the panel ahead of the built-in", async () => {
        seedWorktree();
        fileEditorState.plugin.edit = [candidate("acme.records", "Acme records", "edit")];
        pinnedPanel("edit");
        render(paneElement());
        await act(async () => {});
        expect(radioLabels()).toEqual(["Source", "Rendered", "Edit · Acme records"]);
        expect(await screen.findByTestId("plugin-file-editor-mock")).toBeTruthy();
        expect(screen.queryByTestId("file-editor-mock")).toBeNull();
      });

      it("falls back to the usual pick when the pinned editor isn't on offer", async () => {
        seedWorktree();
        pinnedPanel("edit");
        render(paneElement());
        await act(async () => {});
        expect(radioLabels()).toEqual(["Source", "Rendered", "Edit"]);
        expect(await screen.findByTestId("file-editor-mock")).toBeTruthy();
      });

      const owned = {
        mode: "exclusive" as const,
        options: [
          {
            pluginId: "acme.records",
            scope: "project" as const,
            value: { kind: "data" as const, data: { editorId: "main" } },
          },
        ],
        defaultOptionId: "acme.records",
        refused: [],
      };

      /** An unanswered default on `docs/*.md`, with main's save answered by `save`. */
      async function renderAsked(save: (updates: unknown) => Promise<unknown>) {
        seedWorktree();
        fileEditorState.resolved = null;
        fileEditorState.plugin.edit = [candidate("acme.records", "Acme records", "edit")];
        fileDefaultState.value = {
          slot: SLOT,
          pluginId: "acme.records",
          choiceId: "acme.records/main",
          choice: null,
        };
        Object.defineProperty(window, "electron", {
          configurable: true,
          value: { plugin: { setProjectSurfaceChoices: vi.fn(save) } },
        });
        usePluginProjectSurfacesStore.setState({
          slots: { [SLOT]: owned },
          choices: {},
          choicesLoaded: true,
        });
        pinnedPanel("edit");
        render(paneElement());
        await act(async () => {});
      }

      afterEach(() => {
        Reflect.deleteProperty(window, "electron");
      });

      it("asks about an unanswered default in the pane, and Use Daintree's leaves it for Source", async () => {
        await renderAsked(async () => ({
          projectId: "p1",
          revision: 1,
          slots: { [SLOT]: owned },
          choices: { [SLOT]: { pluginId: "acme.records", choice: "stock", decidedAt: 1 } },
        }));

        // No display name seeded: the notice never falls back to the manifest
        // id (#15236).
        expect(
          screen.getByText("A project plugin set up this project: Editor for docs/*.md")
        ).toBeTruthy();
        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: "Use Daintree's" }));
        });
        expect(setFileViewModeMock).toHaveBeenCalledWith("file-1", "source");
      });

      it("keeps the editor and says so when the answer couldn't be saved", async () => {
        await renderAsked(() => Promise.reject(new Error("ENOSPC")));

        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: "Use Daintree's" }));
        });
        expect(setFileViewModeMock).not.toHaveBeenCalled();
        expect(screen.getByRole("alert").textContent).toContain("Couldn't save the editor choice");
      });

      it("leaves the pane alone when main ends up holding a different answer", async () => {
        // Another view kept the plugin's editor while this answer was in flight.
        await renderAsked(async () => ({
          projectId: "p1",
          revision: 1,
          slots: { [SLOT]: owned },
          choices: { [SLOT]: { pluginId: "acme.records", choice: "surface", decidedAt: 2 } },
        }));

        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: "Use Daintree's" }));
        });
        expect(setFileViewModeMock).not.toHaveBeenCalled();
      });

      it("doesn't ask in a pane where the default's editor isn't on offer", async () => {
        seedWorktree();
        fileEditorState.resolved = null;
        const small = candidate("acme.records", "Acme records", "edit");
        small.editor.maxBytes = 2;
        fileEditorState.plugin.edit = [small];
        fileDefaultState.value = {
          slot: SLOT,
          pluginId: "acme.records",
          choiceId: "acme.records/main",
          choice: null,
        };
        usePluginProjectSurfacesStore.setState({
          slots: { [SLOT]: owned },
          choices: {},
          choicesLoaded: true,
        });
        await renderPane({ content: "# a file larger than two bytes\n" });
        expect(screen.queryByText(/set up this project/)).toBeNull();
      });

      it("doesn't ask once the default is answered", async () => {
        seedWorktree();
        fileEditorState.plugin.edit = [candidate("acme.records", "Acme records", "edit")];
        fileDefaultState.value = {
          slot: SLOT,
          pluginId: "acme.records",
          choiceId: "acme.records/main",
          choice: "surface",
        };
        pinnedPanel("edit");
        render(paneElement());
        await act(async () => {});
        expect(screen.queryByText(/set up this project/)).toBeNull();
      });
    });

    it("does not open a plugin editor before the remembered answers have loaded", async () => {
      seedWorktree();
      fileEditorState.resolved = null;
      fileEditorState.plugin.edit = [candidate("acme.records", "Acme records", "edit")];
      useFileEditorChoicesStore.setState({ choices: {}, loaded: false });
      // Keep init from flipping `loaded` during the render under test.
      const init = useFileEditorChoicesStore.getState().init;
      useFileEditorChoicesStore.setState({ init: () => {} });
      try {
        await renderPane({ fileViewMode: "edit" });
        expect(radioLabels()).toEqual(["Source", "Rendered"]);
        expect(screen.queryByTestId("plugin-file-editor-mock")).toBeNull();
      } finally {
        useFileEditorChoicesStore.setState({ init });
      }
    });
  });
});

// A link from untrusted Markdown pins its document's root. Without that, a file
// no project owns is contained by its own directory, and a link through a
// directory symlink (`escape -> /etc`) is contained by the symlink's target.
describe("FilePane pinned containment root", () => {
  function renderPane(filePath: string, fileContainmentRoot?: string) {
    panelsById["file-1"] = {
      id: "file-1",
      kind: "file",
      filePath,
      fileViewMode: "rendered",
      ...(fileContainmentRoot && { fileContainmentRoot }),
    };
    return render(
      <TooltipProvider>
        <FilePane
          id="file-1"
          title={filePath.split("/").pop() ?? filePath}
          isFocused={false}
          location="grid"
          onFocus={() => {}}
          onClose={() => {}}
        />
      </TooltipProvider>
    );
  }

  it("reads the file against the pinned root, not the file's own directory", async () => {
    renderPane("/tmp/plugin/escape/notes.md", "/tmp/plugin");
    await waitFor(() =>
      expect(readMock).toHaveBeenCalledWith(
        expect.objectContaining({ path: "/tmp/plugin/escape/notes.md", rootPath: "/tmp/plugin" })
      )
    );
    expect(readMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ rootPath: "/tmp/plugin/escape" })
    );
    // Links inside the opened document stay under the same root.
    await waitFor(() => expect(markdownViewerProps.current?.rootPath).toBe("/tmp/plugin"));
  });

  it("keeps inferring the root when nothing was pinned", async () => {
    renderPane("/tmp/plugin/escape/notes.md");
    await waitFor(() =>
      expect(readMock).toHaveBeenCalledWith(
        expect.objectContaining({ rootPath: "/tmp/plugin/escape" })
      )
    );
  });
});

describe("FilePane file menu on its content (#13423)", () => {
  function renderPane(filePath: string, panelWorktreeId?: string) {
    panelsById["file-1"] = {
      id: "file-1",
      kind: "file",
      filePath,
      ...(panelWorktreeId ? { worktreeId: panelWorktreeId } : {}),
    };
    return render(
      <TooltipProvider>
        <FilePane
          id="file-1"
          title={filePath.split("/").pop() ?? filePath}
          isFocused={false}
          location="grid"
          onFocus={() => {}}
          onClose={() => {}}
        />
      </TooltipProvider>
    );
  }

  beforeEach(() => {
    // An earlier block blanket-unstubs globals, which strips the ResizeObserver
    // vitest.setup.ts installs; the menu's scroll shadows need it.
    if (typeof globalThis.ResizeObserver !== "function") {
      vi.stubGlobal(
        "ResizeObserver",
        class {
          observe() {}
          unobserve() {}
          disconnect() {}
        }
      );
    }
    fileMenuRenderMock.mockReset();
    fileMenuRenderMock.mockImplementation(
      (
        _surface: unknown,
        target: { relativePath: string },
        options?: { onOpenDiff?: () => void }
      ) => (
        <>
          <ContextMenuItem>{`Menu for ${target.relativePath}`}</ContextMenuItem>
          {options?.onOpenDiff && (
            <ContextMenuItem onSelect={options.onOpenDiff}>Open diff</ContextMenuItem>
          )}
        </>
      )
    );
  });

  it("opens the shared file menu on a right-click in the file's content", async () => {
    // The panel is stamped with a worktree the file isn't in (#11276); the menu
    // must follow containment, like the toolbar.
    worktreeState.worktrees.set("wt-stamped", { id: "wt-stamped", path: "/other" });
    worktreeState.worktrees.set("wt-1", {
      id: "wt-1",
      path: "/repo",
      worktreeChanges: { changes: [{ path: "/repo/src/index.ts", status: "modified" }] },
    });
    readMock.mockResolvedValue({ content: "const a = 1;" });
    renderPane("/repo/src/index.ts", "wt-stamped");

    fireEvent.contextMenu(await screen.findByTestId("file-pane-body"));

    expect(await screen.findByText("Menu for src/index.ts")).toBeTruthy();
    // Scoped by containment, with the file's own status and a diff to open.
    expect(fileMenuRenderMock).toHaveBeenLastCalledWith(
      { worktreePath: "/repo", worktreeId: "wt-1" },
      {
        absolutePath: "/repo/src/index.ts",
        relativePath: "src/index.ts",
        name: "index.ts",
        isDirectory: false,
        status: "modified",
      },
      // `Open file` would open a dialog onto the file this pane is showing.
      expect.objectContaining({ hasChanges: true, showOpenFile: false })
    );
    // The pane's own prefix rides above the shared items.
    expect(screen.getByRole("menuitem", { name: "Show in file browser" })).toBeTruthy();
  });

  it("lands the menu's Open diff on the pane's own Diff mode", async () => {
    worktreeState.worktrees.set("wt-1", {
      id: "wt-1",
      path: "/repo",
      worktreeChanges: { changes: [{ path: "/repo/src/index.ts", status: "modified" }] },
    });
    readMock.mockResolvedValue({ content: "const a = 1;" });
    renderPane("/repo/src/index.ts");

    fireEvent.contextMenu(await screen.findByTestId("file-pane-body"));
    fireEvent.click(await screen.findByText("Open diff"));

    expect(setFileViewModeMock).toHaveBeenCalledWith("file-1", "diff");
  });

  it("offers no worktree-scoped items for a file outside every worktree", async () => {
    worktreeState.worktrees.set("wt-stamped", { id: "wt-stamped", path: "/other" });
    readMock.mockResolvedValue({ content: "const a = 1;" });
    renderPane("/elsewhere/notes.ts", "wt-stamped");

    fireEvent.contextMenu(await screen.findByTestId("file-pane-body"));

    await screen.findByText(/^Menu for /);
    expect(fileMenuRenderMock).toHaveBeenLastCalledWith(
      { worktreePath: "", worktreeId: null },
      expect.objectContaining({ absolutePath: "/elsewhere/notes.ts", status: null }),
      expect.objectContaining({ hasChanges: false })
    );
    expect(screen.queryByRole("menuitem", { name: "Show in file browser" })).toBeNull();
  });

  it("copies the loaded text itself, so a file outside every root still copies", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    fileMenuRenderMock.mockImplementation(
      (_surface: unknown, _target: unknown, options?: { onCopyFileContents?: () => void }) =>
        options?.onCopyFileContents && (
          <ContextMenuItem onSelect={options.onCopyFileContents}>Copy contents</ContextMenuItem>
        )
    );
    readMock.mockResolvedValue({ content: "outside text" });
    renderPane("/elsewhere/notes.ts");

    // Settled read: the pane only offers its own text once it holds some.
    await waitFor(() =>
      expect(screen.getByTestId("code-viewer-mock").getAttribute("data-content")).toBe(
        "outside text"
      )
    );
    fireEvent.contextMenu(screen.getByTestId("file-pane-body"));
    fireEvent.click(await screen.findByText("Copy contents"));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith("outside text"));
  });

  it("reveals through the pane's own out-of-root reveal", async () => {
    fileMenuRenderMock.mockImplementation(
      (_surface: unknown, _target: unknown, options?: { onReveal?: () => void }) =>
        options?.onReveal && <ContextMenuItem onSelect={options.onReveal}>Reveal</ContextMenuItem>
    );
    readMock.mockResolvedValue({ content: "const a = 1;" });
    renderPane("/elsewhere/notes.ts");

    fireEvent.contextMenu(await screen.findByTestId("file-pane-body"));
    fireEvent.click(await screen.findByText("Reveal"));

    await waitFor(() =>
      expect(dispatchMock).toHaveBeenCalledWith(
        "file.showItemInFolder",
        { path: "/elsewhere/notes.ts", allowOutsideRoots: true },
        expect.anything()
      )
    );
  });
});

describe("FilePane in a remote window (#13925)", () => {
  const fetchMock = vi.fn();
  const realFetch = globalThis.fetch;
  const lease = (drivingHere: boolean): DriveLeaseView => ({
    projectId: "proj-1",
    holder: {
      leaseId: 3,
      endpointId: "view-9",
      clientId: "shell-b",
      clientName: "greg-mbp",
      isHostLocal: false,
      acquiredAt: 1,
    },
    drivingHere,
    isHolderEndpoint: drivingHere,
    viewerIsHostLocal: false,
  });

  beforeEach(() => {
    window.__DAINTREE_HOST_ID__ = { id: "studio-01" };
    (window as { __DAINTREE_INITIAL_PROJECT__?: { id: string } }).__DAINTREE_INITIAL_PROJECT__ = {
      id: "proj-1",
    };
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.stubGlobal("fetch", realFetch);
    fetchMock.mockReset();
    _resetTerminalInputGateForTesting();
    delete (window as { __DAINTREE_HOST_ID__?: unknown }).__DAINTREE_HOST_ID__;
    delete (window as { __DAINTREE_INITIAL_PROJECT__?: unknown }).__DAINTREE_INITIAL_PROJECT__;
  });

  function renderRemote(filePath: string) {
    panelsById["file-1"] = { id: "file-1", kind: "file", filePath };
    return render(
      <TooltipProvider>
        <FilePane
          id="file-1"
          title={filePath.split("/").pop() ?? filePath}
          isFocused={false}
          location="grid"
          onFocus={() => {}}
          onClose={() => {}}
        />
      </TooltipProvider>
    );
  }

  it("says a refused image waits for control, names who has it, and loads it once this view drives", async () => {
    setDriveLeaseSnapshot(lease(false));
    fetchMock.mockResolvedValue({
      ok: false,
      status: 403,
      headers: new Headers({ "x-daintree-refusal": "driven-elsewhere" }),
    });
    const { container } = renderRemote("/srv/app/assets/logo.png");
    const image = await waitFor(() => {
      const found = container.querySelector("img");
      if (!found) throw new Error("image not rendered");
      return found;
    });
    act(() => {
      image.dispatchEvent(new Event("error"));
    });

    await screen.findByText("Waiting for control");
    expect(container.textContent).toContain("greg-mbp has control of");
    expect(container.textContent).toContain("read-only on greg-mbp");
    expect(container.textContent).not.toMatch(/damaged/);
    expect(screen.getByRole("button", { name: "Take control" })).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();

    act(() => setDriveLeaseSnapshot(lease(true)));
    await waitFor(() => expect(container.querySelector("img")).not.toBeNull());
  });

  it("offers a copy saved here instead of the default app for a file it can't play", async () => {
    const { container } = renderRemote("/srv/app/media/demo.mov");
    await act(async () => {});
    const body = screen.getByTestId("file-pane-unavailable");
    expect(within(body).getByRole("button", { name: /^Save to this/ })).toBeTruthy();
    expect(container.textContent).not.toMatch(/default app/);

    // The toolbar's own open action makes the same substitution (#16917).
    const toolbar = screen.getByRole("toolbar", { name: "File viewer controls" });
    await act(async () => {
      within(toolbar)
        .getByRole("button", { name: /^Save to this/ })
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(saveHostFileMock).toHaveBeenCalledWith("/srv/app/media/demo.mov");
    expect(dispatchMock).not.toHaveBeenCalledWith(
      "file.openInBrowser",
      expect.anything(),
      expect.anything()
    );
  });
});
