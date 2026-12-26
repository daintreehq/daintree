// @vitest-environment jsdom
import { createContext, forwardRef, useContext, useImperativeHandle, type ReactNode } from "react";
import { cleanup, fireEvent, render, act, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// Type-only: erased before the vi.mock factory runs, so it cannot pull the real
// module in ahead of its own mock.
import type { MarkdownViewerProps } from "@/components/Markdown/MarkdownViewer";
import type { DiffFontSize } from "@/store/preferencesStore";
import { diffFontStyle } from "@/components/Worktree/diffFontSize";

// FileBrowserViewer is the read-only preview beside the tree. #11319 added a
// Source/Rendered toggle for markdown and #12205 extended it to HTML, mirroring
// FilePane. Mock the heavy leaf viewers so only FileBrowserViewer's own toolbar
// + mode wiring renders, and capture the viewMode handed to MarkdownViewer —
// the seam the toggle drives for markdown. HTML has no such prop (HtmlViewer is
// rendered-only), so there the mode shows up as which mock is on screen.
const { readMock, openSearchMock, markdownOpenSearchMock } = vi.hoisted(() => ({
  readMock: vi.fn(),
  openSearchMock: vi.fn(),
  markdownOpenSearchMock: vi.fn(),
}));
vi.mock("@/clients/filesClient", () => ({
  filesClient: { read: readMock },
}));

// dispatch() resolves an ActionDispatchResult union and never rejects; the
// toolbar's external-action handlers branch on `.ok`, so honour that shape.
const { dispatchMock } = vi.hoisted(() => ({ dispatchMock: vi.fn() }));
vi.mock("@/services/ActionService", () => ({
  actionService: { dispatch: dispatchMock },
}));

// A real MarkdownViewer lazy-loads its renderer, hiding the props under test.
// The mock surfaces viewMode as a data attribute so the toggle wiring is
// observable — without it the mode plumbing could be deleted and stay green.
// cacheBust rides along for the same reason (#11587).
vi.mock("@/components/Markdown/MarkdownViewer", () => ({
  MarkdownViewer: forwardRef<
    { openSearch: () => void },
    Pick<MarkdownViewerProps, "viewMode" | "cacheBust" | "fontSize">
  >(function MarkdownViewerMock(props, ref) {
    useImperativeHandle(ref, () => ({ openSearch: () => markdownOpenSearchMock(props.viewMode) }));
    return (
      <div
        data-testid="markdown-viewer-mock"
        data-view-mode={props.viewMode}
        data-cache-bust={props.cacheBust ?? ""}
        data-font-size={props.fontSize ?? ""}
      />
    );
  }),
}));
// The reading size is one app-level preference shared with the file panel; this
// suite owns the toolbar gate and the forwarding, not the store's persistence.
const { setMarkdownFontSizeMock, setDiffWrapLinesMock, setMarkdownWrapLinesMock } = vi.hoisted(
  () => ({
    setMarkdownFontSizeMock: vi.fn(),
    setDiffWrapLinesMock: vi.fn(),
    setMarkdownWrapLinesMock: vi.fn(),
  })
);
// Mutable so a test can seed the values it asserts are forwarded.
const viewerPreferences = vi.hoisted(() => ({
  markdownWrapLines: false,
  diffFontSize: "m" as DiffFontSize,
}));
vi.mock("@/store/preferencesStore", () => ({
  usePreferencesStore: (selector: (state: unknown) => unknown) =>
    selector({
      markdownFontSize: "xl",
      setMarkdownFontSize: setMarkdownFontSizeMock,
      diffViewType: "unified",
      diffWrapLines: null,
      setDiffWrapLines: setDiffWrapLinesMock,
      diffFontSize: viewerPreferences.diffFontSize,
      markdownWrapLines: viewerPreferences.markdownWrapLines,
      setMarkdownWrapLines: setMarkdownWrapLinesMock,
    }),
}));
// Diff mode (#13195). The hook is the seam: what this suite owns is the subject
// the viewer hands it — which worktree, which relative path, which status, and
// null whenever Diff isn't the live mode — not the fetch behind it.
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
// Lazy-loaded by the viewer, so assertions on it must await the chunk.
vi.mock("@/components/Worktree/DiffViewer", () => ({
  DiffViewer: (props: {
    diff: string;
    viewType?: string;
    rootPath?: string;
    wrapLines?: boolean;
  }) => (
    <div
      data-testid="diff-viewer-mock"
      data-diff={props.diff}
      data-view-type={props.viewType ?? ""}
      data-root={props.rootPath ?? ""}
      data-wrap-lines={String(props.wrapLines)}
    />
  ),
}));
// A Popover, whose open/close choreography jsdom does not drive. Its own
// behaviour is covered in MarkdownTextSizeControl.test.tsx.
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
// Both leaves surface the props the branch hands them: which mock renders only
// proves the routing, and an HTML source branch wired to empty content or the
// wrong path would satisfy that while showing the reader nothing (#12205).
vi.mock("@/components/FileViewer/CodeViewer", () => ({
  CodeViewer: forwardRef<{ openSearch: () => void }, { content: string; filePath: string }>(
    function CodeViewerMock(props, ref) {
      useImperativeHandle(ref, () => ({ openSearch: openSearchMock }));
      return (
        <div
          data-testid="code-viewer-mock"
          data-content={props.content}
          data-file-path={props.filePath}
        />
      );
    }
  ),
}));
// The built-in viewer's host (#17336): the props it is mounted with are the
// seam; the hosted view and the document behind it have tests of their own.
const { viewerHostProps } = vi.hoisted(() => ({
  viewerHostProps: [] as Array<Record<string, unknown>>,
}));
vi.mock("@/panels/file/PluginFileEditorHost", () => ({
  default: (props: Record<string, unknown>) => {
    viewerHostProps.push(props);
    return <div data-testid="plugin-viewer-host" />;
  },
}));
vi.mock("@/components/Html/HtmlViewer", () => ({
  HtmlViewer: (props: { previewUrl: string | null }) => (
    <div data-testid="html-viewer-mock" data-preview-url={props.previewUrl ?? ""} />
  ),
}));

// Surfaces the `active` prop instead of letting the real component apply its
// spin class. What this suite owns is the wiring — `isRefreshing` reaching the
// icon — while how a spin is rendered belongs to SpinningIcon's own suite; an
// assertion on its class name here would break on a harmless refactor there.
vi.mock("@/components/ui/SpinningIcon", () => ({
  SpinningIcon: ({ active }: { active: boolean }) => (
    <svg data-testid="spinning-icon-mock" data-active={String(active)} />
  ),
}));

// Radix's dropdown opens on a pointer sequence and portals its content, neither
// of which jsdom drives faithfully. Render the menu inline and let the radio
// items fire their own onValueChange — what this suite owns is the sort
// contract (which keys, and how re-picking flips direction), not Radix's
// open/close choreography. Mirrors the ReviewHub sort-menu suite.
vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => <>{children}</>,
  DropdownMenuTrigger: ({ children, asChild }: { children: ReactNode; asChild?: boolean }) =>
    asChild ? <>{children}</> : <button type="button">{children}</button>,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <div role="menu">{children}</div>,
  DropdownMenuLabel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuItem: ({
    children,
    onSelect,
    "data-testid": testId,
  }: {
    children: ReactNode;
    onSelect?: () => void;
    "data-testid"?: string;
  }) => (
    <button type="button" role="menuitem" data-testid={testId} onClick={onSelect}>
      {children}
    </button>
  ),
  DropdownMenuCheckboxItem: ({
    children,
    checked,
    onCheckedChange,
    "data-testid": testId,
  }: {
    children: ReactNode;
    checked: boolean;
    onCheckedChange: (checked: boolean) => void;
    "data-testid"?: string;
  }) => (
    <button
      type="button"
      role="menuitemcheckbox"
      aria-checked={checked}
      data-state={checked ? "checked" : "unchecked"}
      data-testid={testId}
      onClick={() => {
        onCheckedChange(!checked);
      }}
    >
      {children}
    </button>
  ),
  DropdownMenuRadioGroup: ({
    children,
    value,
    onValueChange,
  }: {
    children: ReactNode;
    value: string;
    onValueChange: (v: string) => void;
  }) => (
    <RadioGroupContext.Provider value={onValueChange}>
      <div data-value={value}>{children}</div>
    </RadioGroupContext.Provider>
  ),
  DropdownMenuRadioItem: ({ children, value }: { children: ReactNode; value: string }) => {
    const onValueChange = useContext(RadioGroupContext);
    return (
      <div role="menuitemradio" onClick={() => onValueChange?.(value)}>
        {children}
      </div>
    );
  },
}));

// Context, not a module-level stash: there are two radio groups now (key and
// direction), and a single shared handler would route every click to whichever
// group rendered last — passing the tests for the wrong reason.
const RadioGroupContext = createContext<((value: string) => void) | null>(null);

// The folder listing (#11620) virtualizes its rows, and a real Virtuoso renders
// none of them in jsdom, where every element measures zero. Render them all —
// what this suite owns is which body the viewer picks, not how it windows.
vi.mock("react-virtuoso", () => ({
  Virtuoso: forwardRef(function VirtuosoStub<Row>(
    props: {
      data: Row[];
      context: unknown;
      itemContent: (index: number, row: Row, context: unknown) => ReactNode;
    },
    _ref: unknown
  ) {
    return (
      <div>
        {props.data.map((row, index) => (
          <div key={index}>{props.itemContent(index, row, props.context)}</div>
        ))}
      </div>
    );
  }),
}));

import {
  registerFileEditor,
  __resetFileEditorRegistryForTests,
} from "@/registry/fileEditorRegistry";
import {
  registerBuiltinView,
  __resetBuiltinRendererRegistryForTests,
} from "@/registry/builtinRendererRegistry";
import { usePluginRuntimeStore, _resetPluginRuntimeStoreForTest } from "@/store/pluginRuntimeStore";
import {
  usePluginHostedViewsStore,
  _resetPluginHostedViewsStoreForTest,
} from "@/store/pluginHostedViewsStore";
import { useFileEditorChoicesStore } from "@/store/fileEditorChoicesStore";
import type { PluginHostedViewDescriptor } from "@shared/types/plugin";
import { useFileDocumentStore } from "@/store/fileDocumentStore";
import { useFileBrowserDraftReviewStore } from "@/store/fileBrowserDraftReviewStore";
import { FileBrowserViewer } from "../FileBrowserViewer";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ContextMenuItem } from "@/components/ui/context-menu";
import type { FileRowMenuController } from "@/hooks/useFileRowMenuItems";
import type { GitStatus } from "@shared/types/git";
import type { WorkingTreeFileChange } from "@/lib/workingTreeDiff";
import { NO_HIDDEN_ROWS } from "../fileBrowserTree";
import { ClientAppError } from "@/utils/clientAppError";
import { revealCopy } from "@/components/FileViewer/revealCopy";
import { _resetHostPlatformForTests, setHostPlatformInfo } from "@/hooks/useHostPlatform";
import { _resetCopyFlashForTests, getCopyFlash } from "@/lib/copyFlash";
import { useAnnouncerStore } from "@/store/accessibilityAnnouncerStore";
import { seedDriveLeaseView } from "@/components/Recovery/driveLeaseState";
import type {
  FileBrowserSortOrder,
  FileEntryLike,
  FolderListingRow,
  HiddenRowCounts,
} from "../fileBrowserTree";
import type { FolderListingStatus } from "../useFileBrowserTree";

interface ViewerOpts {
  isFocused?: boolean;
  rootPath?: string;
  editorContext?: { projectId: string; worktreePath: string | null; isFocused: boolean };
  panelId?: string;
  sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void;
  revision?: string;
  surfaceRefreshNonce?: number;
  /**
   * Defaulted independently of `surfaceRefreshNonce`, never derived from it: the
   * two are split precisely so a reveal can move one without the other (#12165),
   * and a test that could not tell them apart would go green on the merge.
   */
  mediaReloadNonce?: number;
  onMediaPlayingChange?: (playing: boolean) => void;
  onRefresh?: () => void;
  isRefreshing?: boolean;
  /**
   * Defaults to `null` — "no git status available" — because that is what a
   * workspace-rooted browser passes, and it keeps every pre-existing case in
   * this suite on the generic placeholder it was written against.
   */
  changedFiles?: readonly WorkingTreeFileChange[] | null;
  onSelectChangedFile?: (relativePath: string) => void;
  // Folder-selected state (#11620). Defaulted to "no folder" so every existing
  // file-preview case keeps exercising the file branch untouched.
  folderPath?: string | null;
  folderRows?: FolderListingRow[] | null;
  folderStatus?: FolderListingStatus;
  folderHasHiddenDotfiles?: boolean;
  folderHiddenCounts?: HiddenRowCounts;
  onShowDotfiles?: () => void;
  onSelectEntry?: (path: string) => void;
  rowContextMenu?: (row: FileEntryLike) => React.ReactNode;
  changeContextMenu?: (change: WorkingTreeFileChange) => React.ReactNode;
  renderFileMenuItems?: FileRowMenuController["renderItems"];
  sort?: FileBrowserSortOrder;
  onSortChange?: (sort: FileBrowserSortOrder) => void;
  hideDotfiles?: boolean;
  onHideDotfilesChange?: (hide: boolean) => void;
  hiddenCounts?: HiddenRowCounts;
  onCollapseAll?: () => void;
  canCollapseAll?: boolean;
  missingFilePath?: string | null;
  onShowFolder?: (path: string) => void;
  /** Worktree-relative path of the open file; defaults to its file name. */
  relativePath?: string | null;
  onCloseSelection?: () => void;
  onOpenAsPanel?: (absolutePath: string) => void;
}

function change(relativePath: string, status: GitStatus = "modified"): WorkingTreeFileChange {
  return {
    path: `/repo/${relativePath}`,
    relativePath,
    status,
    insertions: null,
    deletions: null,
  };
}

// Defaults live here, never on the component: the props are required there so a
// pane that forgets to wire one fails typecheck rather than silently losing
// media refresh (#11586).
function viewerJsx(filePath: string | null, opts: ViewerOpts = {}) {
  const fileName = filePath ? (filePath.split("/").pop() ?? filePath) : "";
  return (
    <TooltipProvider>
      <FileBrowserViewer
        editorContext={opts.editorContext}
        panelId={opts.panelId ?? "panel-1"}
        isFocused={opts.isFocused}
        filePath={filePath}
        rootPath={opts.rootPath ?? "/repo"}
        fileName={fileName}
        relativePath={
          opts.relativePath !== undefined ? opts.relativePath : filePath ? fileName : null
        }
        revision={opts.revision ?? "r1"}
        surfaceRefreshNonce={opts.surfaceRefreshNonce ?? 0}
        mediaReloadNonce={opts.mediaReloadNonce ?? 0}
        onMediaPlayingChange={opts.onMediaPlayingChange ?? vi.fn()}
        onRefresh={opts.onRefresh ?? vi.fn()}
        isRefreshing={opts.isRefreshing ?? false}
        sidebarCollapsed={opts.sidebarCollapsed ?? false}
        onToggleSidebar={opts.onToggleSidebar ?? vi.fn()}
        treeSidebarId="file-tree-column"
        changedFiles={opts.changedFiles ?? null}
        onSelectChangedFile={opts.onSelectChangedFile ?? vi.fn()}
        folderPath={opts.folderPath ?? null}
        folderRows={opts.folderRows ?? null}
        folderStatus={opts.folderStatus ?? "ready"}
        folderHasHiddenDotfiles={opts.folderHasHiddenDotfiles ?? false}
        folderHiddenCounts={opts.folderHiddenCounts ?? NO_HIDDEN_ROWS}
        onShowDotfiles={opts.onShowDotfiles ?? vi.fn()}
        onSelectEntry={opts.onSelectEntry ?? vi.fn()}
        {...(opts.rowContextMenu ? { rowContextMenu: opts.rowContextMenu } : {})}
        changeContextMenu={opts.changeContextMenu}
        renderFileMenuItems={opts.renderFileMenuItems}
        basePath="/repo"
        sort={opts.sort ?? { key: "name", direction: "asc" }}
        onSortChange={opts.onSortChange ?? vi.fn()}
        hideDotfiles={opts.hideDotfiles ?? false}
        onHideDotfilesChange={opts.onHideDotfilesChange ?? vi.fn()}
        hiddenCounts={opts.hiddenCounts ?? NO_HIDDEN_ROWS}
        onCollapseAll={opts.onCollapseAll ?? vi.fn()}
        canCollapseAll={opts.canCollapseAll ?? false}
        missingFilePath={opts.missingFilePath ?? null}
        onShowFolder={opts.onShowFolder ?? vi.fn()}
        onCloseSelection={opts.onCloseSelection ?? vi.fn()}
        onOpenAsPanel={opts.onOpenAsPanel}
      />
    </TooltipProvider>
  );
}

function renderViewer(filePath: string | null, opts: ViewerOpts = {}) {
  return render(viewerJsx(filePath, opts));
}

// Each segment is a radio whose accessible name is its visible label, so
// click by role + name.
async function clickMode(label: "Source" | "Rendered" | "Diff") {
  const button = await screen.findByRole("radio", { name: label });
  await act(async () => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

// An HTML read as the pane really gets it: raw markup plus the sandboxed
// preview URL main minted for it.
const HTML_READ = { content: "<h1>hi</h1>\n", htmlPreviewUrl: "daintree-html://preview/1" };

// Answers each path with its own bytes. Handing every read the same content
// would let a viewer that never re-read on a file change pass the navigation
// tests on the first file's stale state.
function readByPath() {
  readMock.mockImplementation(({ path }: { path: string }) =>
    Promise.resolve(isHtmlPath(path) ? HTML_READ : { content: `# ${path}` })
  );
}

function isHtmlPath(path: string): boolean {
  return path.endsWith(".html");
}

function currentViewMode(): string | null {
  return screen.getByTestId("markdown-viewer-mock").getAttribute("data-view-mode");
}

function currentCacheBust(): string | null {
  return screen.getByTestId("markdown-viewer-mock").getAttribute("data-cache-bust");
}

function currentFontSize(): string | null {
  return screen.getByTestId("markdown-viewer-mock").getAttribute("data-font-size");
}

beforeEach(() => {
  readMock.mockReset();
  readMock.mockResolvedValue({ content: "# hello" });
  setMarkdownFontSizeMock.mockReset();
  setDiffWrapLinesMock.mockReset();
  setMarkdownWrapLinesMock.mockReset();
  viewerPreferences.markdownWrapLines = false;
  viewerPreferences.diffFontSize = "m";
  useDiffContentMock.mockReset();
  useDiffContentMock.mockReturnValue({ content: undefined, stale: false, retry: vi.fn() });
  dispatchMock.mockReset();
  dispatchMock.mockResolvedValue({ ok: true, result: undefined });
  // SegmentedRadioGroup's motion hook (and InlineStatusBanner) read matchMedia at
  // render time; jsdom does not implement it, so provide a no-op stub.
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

describe("FileBrowserViewer Source/Rendered toggle (#11319, #12205)", () => {
  it("switches the markdown viewer between source and rendered", async () => {
    renderViewer("/repo/docs/spec.md");
    await waitFor(() => expect(currentViewMode()).toBe("rendered"));
    await clickMode("Source");
    await waitFor(() => expect(currentViewMode()).toBe("source"));
    // Round-trip so the "rendered" segment's mapping is exercised too, not just
    // the "source" one.
    await clickMode("Rendered");
    await waitFor(() => expect(currentViewMode()).toBe("rendered"));
  });

  it("keeps the chosen mode sticky across a different markdown file", async () => {
    const { rerender } = renderViewer("/repo/docs/a.md");
    await waitFor(() => expect(currentViewMode()).toBe("rendered"));
    await clickMode("Source");
    await waitFor(() => expect(currentViewMode()).toBe("source"));

    // Selecting another markdown file in the tree must not silently revert the
    // reader's choice back to rendered — the mode is sticky, mirroring FilePane.
    rerender(viewerJsx("/repo/docs/b.md"));
    await waitFor(() => expect(currentViewMode()).toBe("source"));
  });

  it("drops the toggle and its stale source choice when switching to a non-renderable file", async () => {
    // Start on markdown in Source, then navigate to a .txt in the same viewer —
    // the tree's real usage. Proves the toggle disappears for a file with no
    // rendered form, and the sticky "source" choice can't leak into the
    // CodeViewer (non-renderable) branch.
    const { rerender } = renderViewer("/repo/docs/a.md");
    await waitFor(() => expect(currentViewMode()).toBe("rendered"));
    await clickMode("Source");
    await waitFor(() => expect(currentViewMode()).toBe("source"));

    rerender(viewerJsx("/repo/src/notes.txt"));
    await screen.findByTestId("code-viewer-mock");
    expect(screen.queryByRole("radio", { name: "Source" })).toBeNull();
    expect(screen.queryByRole("radio", { name: "Rendered" })).toBeNull();
    expect(screen.queryByTestId("markdown-viewer-mock")).toBeNull();
  });

  it("opens the source view's find bar on Cmd+F only while the panel is focused", async () => {
    openSearchMock.mockClear();
    const { rerender } = renderViewer("/repo/src/notes.txt", { isFocused: false });
    await screen.findByTestId("code-viewer-mock");
    window.dispatchEvent(new Event("daintree:find-in-panel"));
    expect(openSearchMock).not.toHaveBeenCalled();

    rerender(viewerJsx("/repo/src/notes.txt", { isFocused: true }));
    window.dispatchEvent(new Event("daintree:find-in-panel"));
    expect(openSearchMock).toHaveBeenCalledTimes(1);
  });

  // #16877: a modal over the panel holds the keyboard, so the focused panel
  // under it keeps its find bar shut while the one in the modal opens.
  it("leaves the find bar shut while a modal that doesn't hold the panel has the keys", async () => {
    openSearchMock.mockClear();
    const { container } = renderViewer("/repo/src/notes.txt", { isFocused: true });
    await screen.findByTestId("code-viewer-mock");

    const outside = document.createElement("div");
    outside.setAttribute("role", "dialog");
    outside.setAttribute("aria-modal", "true");
    const button = document.createElement("button");
    outside.appendChild(button);
    document.body.appendChild(outside);
    try {
      button.focus();
      window.dispatchEvent(new Event("daintree:find-in-panel"));
      expect(openSearchMock).not.toHaveBeenCalled();

      // The same panel hosted inside the modal answers.
      outside.appendChild(container);
      button.focus();
      window.dispatchEvent(new Event("daintree:find-in-panel"));
      expect(openSearchMock).toHaveBeenCalledTimes(1);
    } finally {
      document.body.appendChild(container);
      outside.remove();
    }
  });

  // #16642: Markdown opens rendered, and Cmd+F there used to reach no viewer at
  // all, so the default view of the most-read document type had no find.
  it("hands Cmd+F to the rendered Markdown document, leaving the mode alone", async () => {
    markdownOpenSearchMock.mockClear();
    renderViewer("/repo/docs/a.md", { isFocused: true });
    await waitFor(() => expect(currentViewMode()).toBe("rendered"));

    window.dispatchEvent(new Event("daintree:find-in-panel"));

    expect(markdownOpenSearchMock).toHaveBeenCalledTimes(1);
    expect(markdownOpenSearchMock).toHaveBeenCalledWith("rendered");
    expect(currentViewMode()).toBe("rendered");
  });

  it("shows the toggle and defaults an HTML file to source (#12205)", async () => {
    readByPath();
    renderViewer("/repo/page.html");

    // The markup, not the sandboxed page: HTML in a repo is code you opened to
    // read, and a page that renders near-blank reads as a broken file. Assert
    // the bytes, not just the branch — a CodeViewer handed nothing would show
    // the reader an empty pane while still satisfying the routing.
    const source = await screen.findByTestId("code-viewer-mock");
    expect(source.getAttribute("data-content")).toBe(HTML_READ.content);
    expect(source.getAttribute("data-file-path")).toBe("/repo/page.html");
    expect(screen.queryByTestId("html-viewer-mock")).toBeNull();
    // The segment the reader sees selected has to agree with what is on screen.
    expect(screen.getByRole("radio", { name: "Source" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("radio", { name: "Rendered" }).getAttribute("aria-checked")).toBe(
      "false"
    );
  });

  it("switches HTML between source and rendered without a second read", async () => {
    readMock.mockResolvedValue(HTML_READ);
    renderViewer("/repo/page.html");
    await screen.findByTestId("code-viewer-mock");

    await clickMode("Rendered");
    const rendered = await screen.findByTestId("html-viewer-mock");
    // The preview URL main minted, not a null that would strand HtmlViewer on
    // its "can't render this file" fallback.
    expect(rendered.getAttribute("data-preview-url")).toBe(HTML_READ.htmlPreviewUrl);
    expect(screen.queryByTestId("code-viewer-mock")).toBeNull();

    await clickMode("Source");
    await screen.findByTestId("code-viewer-mock");

    // Both surfaces come off the one read — the preview call already returned
    // the raw markup, so toggling must never go back to the main process.
    expect(readMock).toHaveBeenCalledTimes(1);
  });

  it("applies each file type's own default until a mode is explicitly chosen", async () => {
    readByPath();
    const { rerender } = renderViewer("/repo/docs/spec.md");
    await waitFor(() => expect(currentViewMode()).toBe("rendered"));

    // Untouched, the toggle is not carrying a choice around: each type opens on
    // what suits it, so an HTML file lands on source even after rendered markdown.
    rerender(viewerJsx("/repo/page.html"));
    const source = await screen.findByTestId("code-viewer-mock");
    // The HTML file's own bytes: a viewer that never re-read would still be
    // holding the markdown text, and that renders through CodeViewer too.
    expect(source.getAttribute("data-content")).toBe(HTML_READ.content);
    expect(screen.queryByTestId("html-viewer-mock")).toBeNull();

    rerender(viewerJsx("/repo/docs/spec.md"));
    await waitFor(() => expect(currentViewMode()).toBe("rendered"));
  });

  it("shares the last explicit mode between markdown and HTML", async () => {
    readByPath();
    const { rerender } = renderViewer("/repo/docs/spec.md");
    await waitFor(() => expect(currentViewMode()).toBe("rendered"));
    await clickMode("Source");
    await waitFor(() => expect(currentViewMode()).toBe("source"));

    // The explicit choice overrides HTML's source default only in the sense
    // that it is the same value here; the load-bearing half is the return trip.
    rerender(viewerJsx("/repo/page.html"));
    await screen.findByTestId("code-viewer-mock");
    await clickMode("Rendered");
    await screen.findByTestId("html-viewer-mock");

    // One toggle position for the viewer, not one per file type: choosing
    // Rendered on the HTML file is what markdown shows on the way back.
    rerender(viewerJsx("/repo/docs/spec.md"));
    await waitFor(() => expect(currentViewMode()).toBe("rendered"));
  });

  it("keeps the explicit mode across a file with no rendered form", async () => {
    readByPath();
    const { rerender } = renderViewer("/repo/page.html");
    await screen.findByTestId("code-viewer-mock");
    await clickMode("Rendered");
    await screen.findByTestId("html-viewer-mock");

    // The toggle is hidden where it can't be honoured, but the choice behind it
    // is only suspended, not discarded — the reader picked it once.
    rerender(viewerJsx("/repo/src/notes.txt"));
    await screen.findByTestId("code-viewer-mock");
    expect(screen.queryByRole("radio", { name: "Rendered" })).toBeNull();

    rerender(viewerJsx(null));
    await waitFor(() => expect(screen.queryByRole("radio", { name: "Rendered" })).toBeNull());

    rerender(viewerJsx("/repo/page.html"));
    await screen.findByTestId("html-viewer-mock");
  });

  it("does not carry one panel's mode into the next panel's first file", async () => {
    // A tab group renders one unkeyed viewer for whichever file browser is
    // active, so a panel switch is a prop change, not a remount. Without the
    // panel-id guard the choice made here would decide how panel two's HTML
    // opens — landing it on the rendered page this issue is about.
    readByPath();
    const { rerender } = renderViewer("/repo/docs/spec.md", { panelId: "panel-1" });
    await waitFor(() => expect(currentViewMode()).toBe("rendered"));
    await clickMode("Rendered");

    rerender(viewerJsx("/repo/page.html", { panelId: "panel-2" }));
    await screen.findByTestId("code-viewer-mock");
    expect(screen.queryByTestId("html-viewer-mock")).toBeNull();
  });
});

describe("FileBrowserViewer rendered-markdown text size (#12134)", () => {
  it("offers the control and carries the shared size into the rendered document", async () => {
    renderViewer("/repo/docs/spec.md");
    await waitFor(() => expect(currentViewMode()).toBe("rendered"));

    const control = await screen.findByTestId("markdown-text-size-mock");
    // The same global value the file panel reads — a document is the size the
    // reader last chose, whichever surface they opened it in.
    expect(control.getAttribute("data-value")).toBe("xl");
    expect(currentFontSize()).toBe("xl");

    // And the choice reaches the shared preference, not a local no-op.
    await act(async () => {
      control.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(setMarkdownFontSizeMock).toHaveBeenCalledWith("2xl");
  });

  it("withdraws it in Source, where the scale reaches nothing", async () => {
    renderViewer("/repo/docs/spec.md");
    await waitFor(() => expect(currentViewMode()).toBe("rendered"));

    await clickMode("Source");
    await waitFor(() => expect(currentViewMode()).toBe("source"));
    expect(screen.queryByTestId("markdown-text-size-mock")).toBeNull();
    // The rung must not follow the mode switch into CodeMirror.
    expect(currentFontSize()).toBe("");
  });

  it("withdraws it for a non-markdown file, which has no prose to tune", async () => {
    const { rerender } = renderViewer("/repo/docs/spec.md");
    await screen.findByTestId("markdown-text-size-mock");

    rerender(viewerJsx("/repo/src/notes.txt"));
    await screen.findByTestId("code-viewer-mock");
    expect(screen.queryByTestId("markdown-text-size-mock")).toBeNull();
  });
});

describe("FileBrowserViewer rendered-markdown image freshness (#11587)", () => {
  it("hands the refresh revision to the rendered document as its cache token", async () => {
    // Embedded images resolve to daintree-file:// URLs built from path + root, so
    // a rewritten image is invisible unless something in the URL moves. This is
    // the same freshness choice the image branch already makes with ZoomableImage.
    const { rerender } = renderViewer("/repo/docs/spec.md", { revision: "r1" });
    await waitFor(() => expect(currentViewMode()).toBe("rendered"));
    expect(currentCacheBust()).toBe("r1");

    rerender(viewerJsx("/repo/docs/spec.md", { revision: "r2" }));
    await waitFor(() => expect(currentCacheBust()).toBe("r2"));
  });
});

describe("FileBrowserViewer tree-sidebar toggle (#11328)", () => {
  it("is the first control in the toolbar in both the empty and file-selected states", async () => {
    const { rerender } = renderViewer(null);
    // `?.` keeps the assertion honest under noUncheckedIndexedAccess: an empty
    // button list yields undefined, which still fails the toBe below.
    const firstEmpty = screen.getAllByRole("button")[0];
    expect(firstEmpty?.getAttribute("data-testid")).toBe("file-browser-sidebar-toggle");

    rerender(viewerJsx("/repo/src/notes.txt"));
    await screen.findByTestId("code-viewer-mock");
    // Still first, ahead of the reveal/open-in-editor actions — the toggle
    // stays flush at the far left of the header per the issue.
    const firstWithFile = screen.getAllByRole("button")[0];
    expect(firstWithFile?.getAttribute("data-testid")).toBe("file-browser-sidebar-toggle");
  });

  it("exposes an inverse aria-expanded and names the tree region only while expanded", () => {
    const { rerender } = renderViewer(null, { sidebarCollapsed: false });
    const expanded = screen.getByTestId("file-browser-sidebar-toggle");
    // Disclosure semantics (aria-expanded), not a pressed toggle.
    expect(expanded.getAttribute("aria-expanded")).toBe("true");
    expect(expanded.getAttribute("aria-pressed")).toBeNull();
    expect(expanded.getAttribute("aria-controls")).toBe("file-tree-column");

    rerender(viewerJsx(null, { sidebarCollapsed: true }));
    const collapsed = screen.getByTestId("file-browser-sidebar-toggle");
    expect(collapsed.getAttribute("aria-expanded")).toBe("false");
    // The tree column is unmounted while collapsed, so aria-controls must not
    // dangle at a missing id.
    expect(collapsed.getAttribute("aria-controls")).toBeNull();
  });

  it("invokes onToggleSidebar when clicked", async () => {
    const onToggleSidebar = vi.fn();
    renderViewer(null, { onToggleSidebar });
    const toggle = screen.getByTestId("file-browser-sidebar-toggle");
    await act(async () => {
      toggle.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onToggleSidebar).toHaveBeenCalledTimes(1);
  });
});

describe("FileBrowserViewer video preview (#11382)", () => {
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
    const { container } = renderViewer("/repo/media/demo.webm");

    await waitFor(() => expect(container.querySelector("video")).not.toBeNull());
    // The size probe goes to daintree-file://, the bytes stream from
    // daintree-media://; the text-read IPC path (whose 500 KB cap produced the
    // misleading error) must never run.
    expect(String(videoFetchMock.mock.calls[0]?.[0])).toContain("daintree-file://");
    expect(container.querySelector("video")?.getAttribute("src")).toMatch(/^daintree-media:\/\//);
    expect(readMock).not.toHaveBeenCalled();
  });

  it("shows a format message for a container Chromium can't demux, not the size cap", async () => {
    const { container } = renderViewer("/repo/media/demo.mkv");
    await act(async () => {});

    expect(container.querySelector("video")).toBeNull();
    expect(readMock).not.toHaveBeenCalled();
    expect(screen.getByText(/Can't play this video format/)).toBeTruthy();
  });
});

describe("FileBrowserViewer audio preview (#11425)", () => {
  // Same fetch/object-URL boundary as the video suite above.
  const audioFetchMock = vi.fn();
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
    audioFetchMock.mockReset();
  });

  it("renders an <audio> for a playable format without reading the file as text", async () => {
    const { container } = renderViewer("/repo/media/track.flac");

    await waitFor(() => expect(container.querySelector("audio")).not.toBeNull());
    expect(String(audioFetchMock.mock.calls[0]?.[0])).toContain("daintree-file://");
    expect(container.querySelector("audio")?.getAttribute("src")).toMatch(/^daintree-media:\/\//);
    expect(readMock).not.toHaveBeenCalled();
  });

  it("shows a format message for audio Chromium can't decode, not the binary error", async () => {
    const { container } = renderViewer("/repo/media/track.mid");
    await act(async () => {});

    expect(container.querySelector("audio")).toBeNull();
    expect(readMock).not.toHaveBeenCalled();
    expect(screen.getByText(/Can't play this audio format/)).toBeTruthy();
  });

  it("recovers a failed track on refresh, which takes both halves of the signal", async () => {
    // A failed fetch unmounts the preview entirely (`status: "error"`), so
    // `reloadKey` alone can't bring it back — nothing is mounted to receive it.
    // Recovery rides `revision`, whose re-run reclassifies the file and
    // remounts the player. That is why the nonce must stay folded into
    // `revision` as well as being passed separately.
    let objectUrlSequence = 0;
    URL.createObjectURL = vi.fn(() => `blob:app://daintree/audio-retry-${objectUrlSequence++}`);
    audioFetchMock.mockRejectedValueOnce(new Error("protocol unavailable"));

    const { container, rerender } = renderViewer("/repo/media/track.mp3", {
      revision: "0:0",
      surfaceRefreshNonce: 0,
      mediaReloadNonce: 0,
    });
    await screen.findByText("This audio file couldn't be played");
    expect(container.querySelector("audio")).toBeNull();

    // Exactly what the pane emits for one Refresh press: all three values move.
    rerender(
      viewerJsx("/repo/media/track.mp3", {
        revision: "0:1",
        surfaceRefreshNonce: 1,
        mediaReloadNonce: 1,
      })
    );

    await waitFor(() => expect(container.querySelector("audio")).not.toBeNull());
    expect(screen.queryByText("This audio file couldn't be played")).toBeNull();
    expect(audioFetchMock).toHaveBeenCalledTimes(2);
  });
});

// #12165: a reveal that finds a player running holds the media nonce still
// while `revision` and `surfaceRefreshNonce` move on for the text re-read and
// the PDF frame. Both branches, because they are wired separately — pointing
// either one back at `surfaceRefreshNonce` recreates the bug for that kind.
describe("FileBrowserViewer media rides its own nonce (#12165)", () => {
  const mediaFetchMock = vi.fn();
  // Restored one global at a time rather than through `vi.unstubAllGlobals()`:
  // vitest.setup.ts installs ResizeObserver and rAF once at module load, so a
  // blanket unstub here would strip them from every test that runs after this
  // block. `unstubAllGlobals` would not restore the two URL methods anyway —
  // they are assigned directly, not stubbed.
  const realFetch = globalThis.fetch;
  const realCreateObjectURL = URL.createObjectURL;
  const realRevokeObjectURL = URL.revokeObjectURL;
  beforeEach(() => {
    let objectUrlSequence = 0;
    mediaFetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      blob: () => Promise.resolve(new Blob(["x"])),
    });
    vi.stubGlobal("fetch", mediaFetchMock);
    // Unique per call: a constant would let a silent remount read as continuity.
    URL.createObjectURL = vi.fn(() => `blob:app://daintree/split-${objectUrlSequence++}`);
    URL.revokeObjectURL = vi.fn();
  });
  afterEach(() => {
    mediaFetchMock.mockReset();
    vi.stubGlobal("fetch", realFetch);
    URL.createObjectURL = realCreateObjectURL;
    URL.revokeObjectURL = realRevokeObjectURL;
  });

  for (const kind of [
    { tag: "video" as const, path: "/repo/media/demo.webm" },
    { tag: "audio" as const, path: "/repo/media/track.mp3" },
  ]) {
    it(`keeps the ${kind.tag} mounted when only the surface nonce advances`, async () => {
      const { container, rerender } = renderViewer(kind.path, {
        revision: "0:0",
        surfaceRefreshNonce: 0,
        mediaReloadNonce: 0,
      });
      await waitFor(() => expect(container.querySelector(kind.tag)).not.toBeNull());
      const firstNode = container.querySelector(kind.tag);
      const firstSrc = firstNode?.getAttribute("src");
      expect(mediaFetchMock).toHaveBeenCalledTimes(1);

      rerender(
        viewerJsx(kind.path, { revision: "0:1", surfaceRefreshNonce: 1, mediaReloadNonce: 0 })
      );
      await act(async () => {});

      expect(mediaFetchMock).toHaveBeenCalledTimes(1);
      expect(container.querySelector(kind.tag)).toBe(firstNode);
      expect(container.querySelector(kind.tag)?.getAttribute("src")).toBe(firstSrc);
    });

    it(`re-fetches the ${kind.tag} when the media nonce alone advances`, async () => {
      // The other direction, so "keeps it mounted" above can't be satisfied by a
      // branch that simply ignores both nonces.
      const { container, rerender } = renderViewer(kind.path, {
        revision: "0:0",
        surfaceRefreshNonce: 0,
        mediaReloadNonce: 0,
      });
      await waitFor(() => expect(container.querySelector(kind.tag)).not.toBeNull());
      const firstNode = container.querySelector(kind.tag);
      const firstSrc = firstNode?.getAttribute("src");
      expect(mediaFetchMock).toHaveBeenCalledTimes(1);

      rerender(
        viewerJsx(kind.path, { revision: "0:0", surfaceRefreshNonce: 0, mediaReloadNonce: 1 })
      );

      await waitFor(() => expect(mediaFetchMock).toHaveBeenCalledTimes(2));
      // Both halves in one waitFor: the hook nulls its object URL while
      // refetching, so a bare src comparison would pass on the empty gap.
      await waitFor(() => {
        const refreshed = container.querySelector(kind.tag);
        expect(refreshed).not.toBeNull();
        expect(refreshed?.getAttribute("src")).not.toBe(firstSrc);
        expect(refreshed).not.toBe(firstNode);
      });
    });
  }
});

describe("FileBrowserViewer PDF preview (#11427)", () => {
  // The frame mounts only once a HEAD on its URL answers 200 (#12598). One
  // global restored rather than `vi.unstubAllGlobals()`, which would strip what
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

  it("frames the PDF scheme without reading the file as text", async () => {
    const { container } = renderViewer("/repo/docs/spec.pdf");
    await act(async () => {});

    const src = new URL(container.querySelector("iframe")?.getAttribute("src") ?? "");
    expect(src.protocol).toBe("daintree-pdf:");
    expect(src.searchParams.get("path")).toBe("/repo/docs/spec.pdf");
    expect(src.searchParams.get("root")).toBe("/repo");
    // The text-read IPC path is what produced "Binary file — cannot display".
    expect(readMock).not.toHaveBeenCalled();
  });

  it("re-navigates only on an explicit refresh, never on a revision tick (#11586)", async () => {
    const { container, rerender } = renderViewer("/repo/docs/spec.pdf", {
      revision: "r1",
      surfaceRefreshNonce: 0,
    });
    await act(async () => {});
    const firstFrame = container.querySelector("iframe");
    const firstSrc = firstFrame?.getAttribute("src");

    // An ambient write must not throw away the reader's page and zoom. Both a
    // changed src AND a remounted frame would do that, so pin the node too —
    // a remount carrying an identical src resets the reader just the same.
    rerender(viewerJsx("/repo/docs/spec.pdf", { revision: "r2", surfaceRefreshNonce: 0 }));
    await act(async () => {});
    expect(container.querySelector("iframe")).toBe(firstFrame);
    expect(container.querySelector("iframe")?.getAttribute("src")).toBe(firstSrc);

    rerender(viewerJsx("/repo/docs/spec.pdf", { revision: "r2", surfaceRefreshNonce: 1 }));
    await act(async () => {});
    const refreshed = container.querySelector("iframe");
    // Re-navigated in place rather than remounted: the same element takes a new
    // src, which is what makes the reload deliberate instead of incidental.
    expect(refreshed).toBe(firstFrame);
    expect(refreshed?.getAttribute("src")).not.toBe(firstSrc);
    // The reload rides the same frame, so the COEP contract must survive it.
    expect(refreshed?.hasAttribute("credentialless")).toBe(true);
    expect(refreshed?.hasAttribute("sandbox")).toBe(false);
  });

  it("shows the preview's reason instead of a blank frame when the document is refused (#12598)", async () => {
    pdfProbeMock.mockResolvedValue({ ok: false, status: 413 });
    const { container } = renderViewer("/repo/docs/huge.pdf");

    // The reason reaches the viewer's error state rather than an empty box.
    expect(await screen.findByText("Too large to preview")).toBeTruthy();
    expect(pdfProbeMock).toHaveBeenCalledTimes(1);
    expect(container.querySelector("iframe")).toBeNull();
  });

  it("hands a refused PDF to the default app from its error state", async () => {
    pdfProbeMock.mockResolvedValue({ ok: false, status: 413 });
    renderViewer("/repo/docs/huge.pdf");

    const open = await screen.findByRole("button", { name: "Open in default app" });
    await act(async () => {
      open.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(dispatchMock).toHaveBeenCalledWith(
      "file.openInBrowser",
      { path: "/repo/docs/huge.pdf" },
      { source: "user" }
    );
  });

  it("names a failed default-app open for what it tried", async () => {
    pdfProbeMock.mockResolvedValue({ ok: false, status: 413 });
    dispatchMock.mockResolvedValue({
      ok: false,
      error: { code: "EXECUTION_ERROR", message: "No application" },
    });
    renderViewer("/repo/docs/huge.pdf");

    const open = await screen.findByRole("button", { name: "Open in default app" });
    await act(async () => {
      open.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(await screen.findByText("No application")).toBeTruthy();
    expect(screen.queryByText(/open in editor/i)).toBeNull();
    expect(screen.getByRole("button", { name: "Retry opening in default app" })).toBeTruthy();
  });

  it("recovers from a refusal once Refresh brings the document back", async () => {
    // The error branch unmounts the preview, so a nonce the dead leaf would
    // have read can't recover it on its own — the reload has to re-enter the
    // PDF state and mount a fresh probe.
    pdfProbeMock.mockResolvedValueOnce({ ok: false, status: 404 });
    const { container, rerender } = renderViewer("/repo/docs/spec.pdf", {
      revision: "0:0",
      surfaceRefreshNonce: 0,
    });
    await screen.findByTestId("file-browser-unavailable");

    rerender(viewerJsx("/repo/docs/spec.pdf", { revision: "0:1", surfaceRefreshNonce: 1 }));

    await waitFor(() => expect(container.querySelector("iframe")).not.toBeNull());
    expect(screen.queryByTestId("file-browser-unavailable")).toBeNull();
  });

  it("never offers the OS default app for a binary, which that handler may execute", async () => {
    readMock.mockRejectedValue(new ClientAppError("BINARY_FILE", "BINARY_FILE"));
    renderViewer("/repo/src/blob.bin");

    expect(await screen.findByText("Binary file")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open in default app" })).toBeNull();
    // Its way out is the file manager instead — still a way out, not a dead end.
    const unavailable = screen.getByTestId("file-browser-unavailable");
    expect(within(unavailable).getByRole("button", { name: revealCopy().label })).toBeTruthy();
  });
});

describe("FileBrowserViewer unparseable SVG (#15030)", () => {
  it("says an SVG that passes the sanitizer but doesn't parse couldn't be parsed", async () => {
    // Truncated mid-write: still has its `<svg`, so the sanitizer passes it.
    readMock.mockResolvedValue({
      content: '<svg xmlns="http://www.w3.org/2000/svg"><rect></svg>',
    });
    const { container } = renderViewer("/repo/icon.svg");

    const unavailable = await screen.findByTestId("file-browser-unavailable");
    expect(unavailable.textContent).toContain("Can't preview this SVG");
    expect(unavailable.textContent).toContain("couldn't be parsed");
    expect(within(unavailable).queryAllByRole("button").length).toBeGreaterThan(0);
    expect(container.querySelector('img[src^="data:image/svg+xml,"]')).toBeNull();
  });

  it("offers Retry beside the way to the source, reading the file again", async () => {
    readMock.mockResolvedValue({ content: '<svg xmlns="http://www.w3.org/2000/svg"><rect>' });
    const onRefresh = vi.fn();
    renderViewer("/repo/icon.svg", { onRefresh });

    const unavailable = await screen.findByTestId("file-browser-unavailable");
    const buttons = within(unavailable).getAllByRole("button");
    expect(buttons.length).toBe(2);
    fireEvent.click(within(unavailable).getByRole("button", { name: "Retry" }));

    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("recovers once Refresh brings back markup that parses", async () => {
    readMock.mockResolvedValue({ content: '<svg xmlns="http://www.w3.org/2000/svg"><rect>' });
    const { container, rerender } = renderViewer("/repo/icon.svg", { surfaceRefreshNonce: 0 });
    await screen.findByTestId("file-browser-unavailable");

    readMock.mockResolvedValue({
      content: '<svg xmlns="http://www.w3.org/2000/svg"><rect /></svg>',
    });
    rerender(viewerJsx("/repo/icon.svg", { surfaceRefreshNonce: 1 }));

    await waitFor(() =>
      expect(container.querySelector('img[src^="data:image/svg+xml,"]')).not.toBeNull()
    );
    expect(screen.queryByTestId("file-browser-unavailable")).toBeNull();
  });

  it("shows an error, not a blank stage, when the image decoder can't draw the SVG", async () => {
    readMock.mockResolvedValue({
      content: '<svg xmlns="http://www.w3.org/2000/svg"><rect /></svg>',
    });
    const { container } = renderViewer("/repo/icon.svg");
    const img = await waitFor(() => {
      const found = container.querySelector('img[src^="data:image/svg+xml,"]');
      if (!found) throw new Error("svg preview not rendered");
      return found;
    });

    fireEvent.error(img);

    const unavailable = await screen.findByTestId("file-browser-unavailable");
    expect(unavailable.textContent).toContain("Can't preview this SVG");
    expect(unavailable.textContent).toContain("couldn't be drawn");
  });
});

describe("FileBrowserViewer Refresh control (#11586, #11938)", () => {
  it("leaves Refresh to the tree header while the tree column is mounted and nothing is open", () => {
    renderViewer(null, { sidebarCollapsed: false });
    // Two identical Refresh buttons in one panel would read as two different
    // actions; with no file on screen the tree header owns the only one.
    expect(screen.queryByTestId("file-browser-refresh")).toBeNull();
  });

  it("leaves Refresh to the tree header while the tree column is mounted and a file is open", async () => {
    // Opening a file used to move Refresh into this toolbar. It doesn't any
    // more, and this is the only place that can be checked from the viewer's
    // own side: the case above would still pass if the `filePath` half of the
    // old gate came back, since it renders nothing at all.
    renderViewer("/repo/src/notes.txt", { sidebarCollapsed: false });
    await screen.findByTestId("code-viewer-mock");

    expect(screen.queryByTestId("file-browser-refresh")).toBeNull();
    // The group doesn't go empty in exchange — the file keeps its own actions.
    expect(screen.getByRole("button", { name: "Open in editor" })).toBeTruthy();
  });

  it("offers Refresh once the tree column is collapsed away, even with nothing selected", async () => {
    const onRefresh = vi.fn();
    renderViewer(null, { sidebarCollapsed: true, onRefresh });

    // Nothing selected still needs it: Refresh re-reads the tree too, and a
    // workspace root has only the polled reconcile to fall back on (#11590).
    expect(screen.getByText("Pick a file to read")).toBeTruthy();
    const button = screen.getByTestId("file-browser-refresh");
    await act(async () => {
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("offers Refresh over a folder listing once the tree is collapsed away", async () => {
    // The third selection state. Refresh re-reads the browser whatever the
    // viewer happens to be showing, so a listing must not be the one surface
    // that loses it — the sort menu beside it orders rows, it can't re-read.
    const onRefresh = vi.fn();
    renderViewer(null, {
      sidebarCollapsed: true,
      folderPath: "src",
      folderRows: [],
      folderStatus: "ready",
      onRefresh,
    });

    const button = screen.getByTestId("file-browser-refresh");
    await act(async () => {
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("hands the in-flight refresh state to the icon", () => {
    const { rerender } = renderViewer(null, { sidebarCollapsed: true, isRefreshing: false });
    expect(screen.getByTestId("spinning-icon-mock").getAttribute("data-active")).toBe("false");

    rerender(viewerJsx(null, { sidebarCollapsed: true, isRefreshing: true }));
    expect(screen.getByTestId("spinning-icon-mock").getAttribute("data-active")).toBe("true");
  });

  it("keeps re-reading text on an ambient revision tick", async () => {
    // The half that already worked: `revision` must keep its job, or fixing the
    // media path would quietly cost text its live updates.
    const { rerender } = renderViewer("/repo/src/notes.txt", { revision: "r1" });
    await screen.findByTestId("code-viewer-mock");
    expect(readMock).toHaveBeenCalledTimes(1);

    rerender(viewerJsx("/repo/src/notes.txt", { revision: "r2" }));
    await waitFor(() => expect(readMock).toHaveBeenCalledTimes(2));
  });

  it("re-reads text on an explicit refresh too, not just an ambient tick", async () => {
    // Guards the other direction of the pane's dual handoff: the nonce is fed
    // to the media previews directly AND folded into `revision`. Drop the
    // second and text, html and svg go stale on Refresh with nothing to catch
    // it — the media tests above would all still pass.
    const { rerender } = renderViewer("/repo/src/notes.txt", {
      revision: "0:0",
      surfaceRefreshNonce: 0,
    });
    await screen.findByTestId("code-viewer-mock");
    expect(readMock).toHaveBeenCalledTimes(1);

    // What the pane produces for a Refresh press on a worktree with no tick.
    rerender(viewerJsx("/repo/src/notes.txt", { revision: "0:1", surfaceRefreshNonce: 1 }));
    await waitFor(() => expect(readMock).toHaveBeenCalledTimes(2));
  });
});

// With nothing selected the pane answers "what did the agent just change in
// here" (#11614). The three states are distinct on purpose: no git status at
// all, a snapshot saying clean, and a snapshot with changes.
describe("FileBrowserViewer idle body", () => {
  it("summarises the changed files instead of a placeholder", () => {
    renderViewer(null, {
      changedFiles: [change("src/app.ts"), change("docs/notes.md", "added")],
    });

    expect(screen.getByRole("button", { name: /Read src\/app\.ts/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Read docs\/notes\.md/ })).toBeTruthy();
    expect(screen.queryByText("Pick a file to read")).toBeNull();
  });

  it("opens a summarised file through the pane's selection callback", () => {
    const onSelectChangedFile = vi.fn();
    renderViewer(null, { changedFiles: [change("src/app.ts")], onSelectChangedFile });

    screen.getByRole("button", { name: /Read src\/app\.ts/ }).click();

    expect(onSelectChangedFile).toHaveBeenCalledWith("src/app.ts");
  });

  it("says the worktree is clean when the snapshot reports no changes", () => {
    renderViewer(null, { changedFiles: [] });

    expect(screen.getByText("Worktree is clean")).toBeTruthy();
    expect(screen.queryByText("Pick a file to read")).toBeNull();
  });

  it("keeps the generic placeholder when no git status is available", () => {
    // A workspace-rooted browser has no worktree behind it, and a worktree whose
    // snapshot hasn't arrived is equally unknown. Neither may claim "clean".
    renderViewer(null, { changedFiles: null });

    expect(screen.getByText("Pick a file to read")).toBeTruthy();
    expect(screen.queryByText("Worktree is clean")).toBeNull();
  });

  it("shows the selected file rather than the summary once one is picked", async () => {
    readMock.mockResolvedValue({ content: "hello" });
    renderViewer("/repo/src/app.ts", { changedFiles: [change("src/app.ts")] });

    await screen.findByTestId("code-viewer-mock");

    expect(screen.queryByRole("button", { name: /Read src\/app\.ts/ })).toBeNull();
  });
});

describe("FileBrowserViewer Open in browser for an HTML file (#18578)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function expectOpensInBrowser(open: HTMLElement) {
    dispatchMock.mockClear();
    await act(async () => {
      fireEvent.click(open);
    });
    expect(dispatchMock).toHaveBeenCalledExactlyOnceWith(
      "file.openInBrowser",
      { path: "/repo/page.html" },
      { source: "user" }
    );
  }

  it.each([
    ["Source", "code-viewer-mock"],
    ["Rendered", "html-viewer-mock"],
    ["Diff", "diff-viewer-mock"],
  ] as const)("offers it in %s", async (mode, body) => {
    readMock.mockResolvedValue(HTML_READ);
    useDiffContentMock.mockReturnValue({ content: "@@ -1 +1 @@", stale: false, retry: vi.fn() });
    renderViewer("/repo/page.html", { changedFiles: [change("page.html")] });
    await screen.findByTestId("code-viewer-mock");

    await clickMode(mode);
    await screen.findByTestId(body);

    await expectOpensInBrowser(screen.getByRole("button", { name: "Open in browser" }));
  });

  it("keeps it under More actions when the toolbar is narrow", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 320, 30)
    );
    readMock.mockResolvedValue(HTML_READ);
    renderViewer("/repo/page.html");
    await screen.findByTestId("code-viewer-mock");

    expect(screen.getByRole("button", { name: "More actions" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open in browser" })).toBeNull();

    // The fold is the one menu holding Reveal; the tree's options menu isn't.
    const folded = screen
      .getByRole("menuitem", { name: revealCopy().label })
      .closest<HTMLElement>('[role="menu"]')!;
    await expectOpensInBrowser(within(folded).getByRole("menuitem", { name: "Open in browser" }));
  });
});

// A changed file's diff, inline beside Source (#13195). Files sit at the root
// because the harness hands `relativePath` the file name.
describe("FileBrowserViewer Diff mode (#13195)", () => {
  function lastDiffSubject(): DiffSubjectLike | null {
    const call = useDiffContentMock.mock.calls.at(-1);
    if (!call) throw new Error("useDiffContent was never called");
    return call[0];
  }

  it("offers Diff beside Source for a changed code file", async () => {
    readMock.mockResolvedValue({ content: "const a = 1;" });
    renderViewer("/repo/app.ts", { changedFiles: [change("app.ts")] });

    await screen.findByTestId("code-viewer-mock");
    expect(screen.getByRole("radio", { name: "Source" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("radio", { name: "Diff" })).toBeTruthy();
    // Source stays the default, so nothing is fetched until Diff is picked.
    expect(lastDiffSubject()).toBeNull();
  });

  it("hides the toggle for a clean code file, and for a browser with no git status", async () => {
    readMock.mockResolvedValue({ content: "const a = 1;" });
    const { rerender } = renderViewer("/repo/app.ts", { changedFiles: [change("other.ts")] });
    await screen.findByTestId("code-viewer-mock");
    expect(screen.queryByRole("radio", { name: "Diff" })).toBeNull();
    expect(screen.queryByRole("radio", { name: "Source" })).toBeNull();

    rerender(viewerJsx("/repo/app.ts", { changedFiles: null }));
    expect(screen.queryByRole("radio", { name: "Diff" })).toBeNull();
  });

  it("fetches the file's working-tree diff against the worktree root and renders it", async () => {
    readMock.mockResolvedValue({ content: "const a = 1;" });
    useDiffContentMock.mockReturnValue({ content: "@@ -1 +1 @@", stale: false, retry: vi.fn() });
    renderViewer("/repo/app.ts", { changedFiles: [change("app.ts", "added")] });

    await clickMode("Diff");

    expect(lastDiffSubject()).toEqual({
      source: "working-tree",
      worktreePath: "/repo",
      filePath: "app.ts",
      status: "added",
    });
    const viewer = await screen.findByTestId("diff-viewer-mock");
    expect(viewer.getAttribute("data-diff")).toBe("@@ -1 +1 @@");
    expect(viewer.getAttribute("data-root")).toBe("/repo");
    expect(viewer.getAttribute("data-view-type")).toBe("unified");
    expect(screen.queryByTestId("code-viewer-mock")).toBeNull();
  });

  it("holds a loading state in place of the source while the diff is fetched", async () => {
    readMock.mockResolvedValue({ content: "const a = 1;" });
    useDiffContentMock.mockReturnValue({ content: undefined, stale: true, retry: vi.fn() });
    renderViewer("/repo/app.ts", { changedFiles: [change("app.ts")] });
    await screen.findByTestId("code-viewer-mock");

    await clickMode("Diff");

    expect(screen.getByTestId("file-browser-diff")).toBeTruthy();
    expect(screen.queryByTestId("code-viewer-mock")).toBeNull();
    expect(screen.queryByTestId("diff-viewer-mock")).toBeNull();
    // Nothing on screen yet, so nothing can be stale.
    expect(screen.queryByText("File changed since this diff loaded")).toBeNull();
  });

  it("drops the rendered-markdown text size while a markdown diff is up", async () => {
    useDiffContentMock.mockReturnValue({ content: "@@ -1 +1 @@", stale: false, retry: vi.fn() });
    renderViewer("/repo/notes.md", { changedFiles: [change("notes.md")] });
    await screen.findByTestId("markdown-text-size-mock");

    await clickMode("Diff");

    await screen.findByTestId("diff-viewer-mock");
    expect(screen.queryByTestId("markdown-text-size-mock")).toBeNull();
  });

  it("does not carry Diff into another panel's viewer", async () => {
    readMock.mockResolvedValue({ content: "const a = 1;" });
    useDiffContentMock.mockReturnValue({ content: "@@ -1 +1 @@", stale: false, retry: vi.fn() });
    const changedFiles = [change("app.ts")];
    const { rerender } = renderViewer("/repo/app.ts", { changedFiles, panelId: "panel-a" });
    await clickMode("Diff");
    await screen.findByTestId("diff-viewer-mock");

    rerender(viewerJsx("/repo/app.ts", { changedFiles, panelId: "panel-b" }));

    await screen.findByTestId("code-viewer-mock");
    expect(lastDiffSubject()).toBeNull();
  });

  it("hands focus to the path pill when the file goes clean under a focused Diff segment", async () => {
    readMock.mockResolvedValue({ content: "const a = 1;" });
    useDiffContentMock.mockReturnValue({ content: "@@ -1 +1 @@", stale: false, retry: vi.fn() });
    const { rerender } = renderViewer("/repo/app.ts", { changedFiles: [change("app.ts")] });
    await clickMode("Diff");
    await screen.findByTestId("diff-viewer-mock");
    screen.getByRole("radio", { name: "Diff" }).focus();

    // The toggle unmounts with the only mode it offered beyond Source.
    rerender(viewerJsx("/repo/app.ts", { changedFiles: [] }));

    await screen.findByTestId("code-viewer-mock");
    expect(screen.queryByRole("radio", { name: "Diff" })).toBeNull();
    await waitFor(() =>
      expect(document.activeElement?.hasAttribute("data-toolbar-path")).toBe(true)
    );
  });

  it("stops asking for a diff once the file is no longer shown", async () => {
    readMock.mockResolvedValue({ content: "const a = 1;" });
    useDiffContentMock.mockReturnValue({ content: "@@ -1 +1 @@", stale: false, retry: vi.fn() });
    const changedFiles = [change(".env")];
    const { rerender } = renderViewer("/repo/.env", { changedFiles });
    await clickMode("Diff");
    expect(lastDiffSubject()?.filePath).toBe(".env");

    // A filter hiding the file clears `filePath` while the pane keeps the path.
    rerender(viewerJsx(null, { changedFiles, relativePath: ".env" }));

    expect(lastDiffSubject()).toBeNull();
  });

  it("returns to the file's source when Source is picked again", async () => {
    readMock.mockResolvedValue({ content: "const a = 1;" });
    useDiffContentMock.mockReturnValue({ content: "@@ -1 +1 @@", stale: false, retry: vi.fn() });
    renderViewer("/repo/app.ts", { changedFiles: [change("app.ts")] });

    await clickMode("Diff");
    await screen.findByTestId("diff-viewer-mock");
    await clickMode("Source");

    await screen.findByTestId("code-viewer-mock");
    expect(screen.queryByTestId("diff-viewer-mock")).toBeNull();
    expect(lastDiffSubject()).toBeNull();
  });

  it("offers Diff alongside Source and Rendered for a changed markdown file", async () => {
    renderViewer("/repo/notes.md", { changedFiles: [change("notes.md")] });

    await waitFor(() => expect(currentViewMode()).toBe("rendered"));
    expect(screen.getAllByRole("radio").map((radio) => radio.textContent)).toEqual([
      "Source",
      "Rendered",
      "Diff",
    ]);
  });

  it("falls back to Source for a clean file without forgetting Diff for the next changed one", async () => {
    readMock.mockResolvedValue({ content: "const a = 1;" });
    useDiffContentMock.mockReturnValue({ content: "@@ -1 +1 @@", stale: false, retry: vi.fn() });
    const changedFiles = [change("app.ts"), change("lib.ts")];
    const { rerender } = renderViewer("/repo/app.ts", { changedFiles });
    await clickMode("Diff");
    await screen.findByTestId("diff-viewer-mock");

    rerender(viewerJsx("/repo/clean.ts", { changedFiles }));
    await screen.findByTestId("code-viewer-mock");
    expect(lastDiffSubject()).toBeNull();

    rerender(viewerJsx("/repo/lib.ts", { changedFiles }));
    await screen.findByTestId("diff-viewer-mock");
    expect(lastDiffSubject()?.filePath).toBe("lib.ts");
  });

  it("shows the diff even when the file itself couldn't be read", async () => {
    readMock.mockRejectedValue(new Error("boom"));
    useDiffContentMock.mockReturnValue({ content: "@@ -1 +1 @@", stale: false, retry: vi.fn() });
    renderViewer("/repo/app.ts", { changedFiles: [change("app.ts")] });

    await screen.findByTestId("file-browser-unavailable");
    await clickMode("Diff");

    await screen.findByTestId("diff-viewer-mock");
    expect(screen.queryByTestId("file-browser-unavailable")).toBeNull();
  });

  it("diffs a nested file by its worktree-relative path, never its absolute one", async () => {
    readMock.mockResolvedValue({ content: "const a = 1;" });
    renderViewer("/repo/src/deep/app.ts", {
      relativePath: "src/deep/app.ts",
      changedFiles: [change("src/deep/app.ts")],
    });

    await clickMode("Diff");

    expect(lastDiffSubject()).toMatchObject({ worktreePath: "/repo", filePath: "src/deep/app.ts" });
  });

  it("offers Source and Diff, but not Rendered, for a changed markdown file that failed to read", async () => {
    readMock.mockRejectedValue(new Error("boom"));
    renderViewer("/repo/notes.md", { changedFiles: [change("notes.md")] });

    await screen.findByTestId("file-browser-unavailable");
    expect(screen.getAllByRole("radio").map((radio) => radio.textContent)).toEqual([
      "Source",
      "Diff",
    ]);
  });

  it("refetches the diff on screen when the browser is refreshed", async () => {
    readMock.mockResolvedValue({ content: "const a = 1;" });
    const retry = vi.fn();
    useDiffContentMock.mockReturnValue({ content: "@@ -1 +1 @@", stale: false, retry });
    const changedFiles = [change("app.ts")];
    const { rerender } = renderViewer("/repo/app.ts", { changedFiles });
    await clickMode("Diff");
    await screen.findByTestId("diff-viewer-mock");
    // Entering Diff fetches on its own; a refresh is what asks again.
    expect(retry).not.toHaveBeenCalled();

    rerender(viewerJsx("/repo/app.ts", { changedFiles, revision: "r2" }));
    expect(retry).not.toHaveBeenCalled();

    rerender(viewerJsx("/repo/app.ts", { changedFiles, revision: "r2", surfaceRefreshNonce: 1 }));
    await waitFor(() => expect(retry).toHaveBeenCalledTimes(1));
  });

  it("offers a refresh once the diff on screen goes stale", async () => {
    readMock.mockResolvedValue({ content: "const a = 1;" });
    const retry = vi.fn();
    useDiffContentMock.mockReturnValue({ content: "@@ -1 +1 @@", stale: true, retry });
    renderViewer("/repo/app.ts", { changedFiles: [change("app.ts")] });

    await clickMode("Diff");
    expect(screen.getByText("File changed since this diff loaded")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));

    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("wraps the diff on the shared diff preference, not the markdown one", async () => {
    readMock.mockResolvedValue({ content: "const a = 1;" });
    useDiffContentMock.mockReturnValue({ content: "@@ -1 +1 @@", stale: false, retry: vi.fn() });
    renderViewer("/repo/app.ts", { changedFiles: [change("app.ts")] });

    await clickMode("Diff");
    // Auto (null) resolves to no wrap for code.
    expect((await screen.findByTestId("diff-viewer-mock")).getAttribute("data-wrap-lines")).toBe(
      "false"
    );
    fireEvent.click(screen.getByRole("button", { name: "Wrap long lines" }));

    expect(setDiffWrapLinesMock).toHaveBeenCalledWith(true);
  });

  it.each<DiffFontSize>(["s", "l"])(
    "sizes the diff by the shared diffFontSize preference, as the diff panel does (%s, #16917)",
    async (size) => {
      viewerPreferences.diffFontSize = size;
      readMock.mockResolvedValue({ content: "const a = 1;" });
      useDiffContentMock.mockReturnValue({ content: "@@ -1 +1 @@", stale: false, retry: vi.fn() });
      renderViewer("/repo/app.ts", { changedFiles: [change("app.ts")] });

      await clickMode("Diff");

      expect(
        screen.getByTestId("file-browser-diff").style.getPropertyValue("--diff-font-size")
      ).toBe(diffFontStyle(size)["--diff-font-size"]);
    }
  );
});

describe("folder-selected state (#11620)", () => {
  const FOLDER_ROWS: FolderListingRow[] = [
    { path: "src/pkg", name: "pkg", isDirectory: true, itemCount: 2 },
    { path: "src/a.ts", name: "a.ts", isDirectory: false, size: 100, mtimeMs: 1_700_000_000_000 },
  ];

  it("lists a selected folder's contents instead of the nothing-selected state", () => {
    renderViewer(null, { folderPath: "src", folderRows: FOLDER_ROWS });
    expect(screen.queryByText("Pick a file to read")).toBeNull();
    expect(screen.getByLabelText("pkg")).toBeTruthy();
    expect(screen.getByLabelText("a.ts")).toBeTruthy();
  });

  it("prefers the file preview when a file is selected", () => {
    // The two are mutually exclusive by construction; if both ever arrived, the
    // file must win rather than the viewer rendering two bodies.
    renderViewer("/repo/a.ts", { folderPath: "src", folderRows: FOLDER_ROWS });
    expect(screen.queryByLabelText("pkg")).toBeNull();
  });

  it("does not render the empty state while the listing is still pending", () => {
    // The #10083 trap: branching on a Doherty-gated flag would paint "This
    // folder is empty" for the first 400ms of every folder load.
    renderViewer(null, { folderPath: "src", folderRows: null, folderStatus: "pending" });
    expect(screen.queryByText("Add a file to this folder")).toBeNull();
    expect(screen.queryByText("Pick a file to read")).toBeNull();
  });

  it("shows the empty state for a folder that really holds nothing", () => {
    renderViewer(null, { folderPath: "src", folderRows: [], folderStatus: "ready" });
    expect(screen.getByText("Add a file to this folder")).toBeTruthy();
  });

  it("offers Show dotfiles only when unhiding them would reveal something", () => {
    renderViewer(null, {
      folderPath: "src",
      folderRows: [],
      folderStatus: "ready",
      folderHasHiddenDotfiles: true,
    });
    expect(screen.getByText("Dotfiles are hidden here")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Show dotfiles" })).toBeTruthy();
  });

  it("does not offer Show dotfiles when the folder is genuinely empty", () => {
    renderViewer(null, {
      folderPath: "src",
      folderRows: [],
      folderStatus: "ready",
      folderHasHiddenDotfiles: false,
    });
    expect(screen.queryByRole("button", { name: "Show dotfiles" })).toBeNull();
  });

  it("runs the dotfile recovery from the filtered-empty state", async () => {
    const onShowDotfiles = vi.fn();
    renderViewer(null, {
      folderPath: "src",
      folderRows: [],
      folderStatus: "ready",
      folderHasHiddenDotfiles: true,
      onShowDotfiles,
    });
    fireEvent.click(screen.getByRole("button", { name: "Show dotfiles" }));
    expect(onShowDotfiles).toHaveBeenCalled();
  });

  it("surfaces a readable error with a retry when the folder can't be read", () => {
    renderViewer(null, { folderPath: "src", folderRows: null, folderStatus: "error" });
    expect(screen.getByText("Can't show this folder")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });
});

describe("view options ownership (#11620, consolidated)", () => {
  // The RULE, not the widget: exactly one view-options control exists in every
  // layout, and this column owns it only while the tree header — which owns it
  // the rest of the time — is collapsed away. Asserting "the menu is here"
  // unconditionally is what let sort go missing from the collapsed-viewer and
  // open-file layouts in the first place.
  it("does not render view options while the tree header is mounted to own them", () => {
    renderViewer(null, { sidebarCollapsed: false });
    expect(screen.queryByTestId("file-browser-view-options")).toBeNull();
  });

  it("takes ownership of view options once the tree column is collapsed away", () => {
    renderViewer(null, { sidebarCollapsed: true });
    expect(screen.getByTestId("file-browser-view-options")).toBeTruthy();
  });

  it("keeps view options while a file is open, because sort still orders the tree", async () => {
    // The old gate dropped the control the moment anything was selected. Sort
    // governs the tree at every level, so with the tree column collapsed there
    // would then be no control at all for a setting still reordering the rows
    // on screen.
    renderViewer("/repo/src/notes.txt", { sidebarCollapsed: true });
    await screen.findByTestId("code-viewer-mock");
    expect(screen.getByTestId("file-browser-view-options")).toBeTruthy();
  });
});

describe("FileBrowserViewer copy file contents (#12136)", () => {
  const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
  const copyButton = () => screen.queryByRole("button", { name: "Copy file contents" });

  beforeEach(() => {
    writeText.mockReset();
    writeText.mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  });

  it("copies the raw source of a text file", async () => {
    readMock.mockResolvedValue({ content: "const a = 1;\n" });
    renderViewer("/repo/src/notes.txt");

    const button = await screen.findByRole("button", { name: "Copy file contents" });
    fireEvent.click(button);

    await waitFor(() => expect(writeText).toHaveBeenCalledWith("const a = 1;\n"));
  });

  it("copies markdown source while the rendered view is showing", async () => {
    readMock.mockResolvedValue({ content: "# hello\n\nbody\n" });
    renderViewer("/repo/docs/spec.md");
    await waitFor(() => expect(currentViewMode()).toBe("rendered"));

    fireEvent.click(await screen.findByRole("button", { name: "Copy file contents" }));

    // The raw markdown, not the HTML the renderer produced from it — the whole
    // point of the control is that the view mode doesn't change what it yields.
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("# hello\n\nbody\n"));
  });

  it("copies HTML source rather than the sandboxed preview", async () => {
    readMock.mockResolvedValue({
      content: "<h1>hi</h1>\n",
      htmlPreviewUrl: "daintree-html://preview/1",
    });
    renderViewer("/repo/page.html");

    // HTML opens on source now (#12205), so switch to the preview first —
    // copying while the iframe is showing is what this case is here to prove.
    await screen.findByTestId("code-viewer-mock");
    await clickMode("Rendered");
    await screen.findByTestId("html-viewer-mock");

    fireEvent.click(await screen.findByRole("button", { name: "Copy file contents" }));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith("<h1>hi</h1>\n"));
  });

  it("withholds the control until the read settles", async () => {
    readMock.mockReturnValue(new Promise(() => {}));
    renderViewer("/repo/src/notes.txt");
    await act(async () => {});

    // `loading` carries no content; offering the button here would copy nothing.
    expect(copyButton()).toBeNull();
  });

  it("offers the control for an empty file and copies the empty string", async () => {
    readMock.mockResolvedValue({ content: "" });
    renderViewer("/repo/src/empty.ts");

    fireEvent.click(await screen.findByRole("button", { name: "Copy file contents" }));

    // A `content || null` gate would hide the button here while the toolbar's
    // own unit test stayed green.
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(""));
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
      const { container } = renderViewer(filePath);

      await waitFor(() => expect(container.querySelector(selector)).not.toBeNull());
      expect(copyButton()).toBeNull();
    });

    it("withholds the control for an SVG, whose raw source the viewer discards", async () => {
      // Valid SVG on purpose: this suite's shared default read is `# hello`,
      // which the sanitizer rejects — so without real markup this would assert
      // absence from the error state rather than the svg state it means to cover.
      readMock.mockResolvedValue({
        content: '<svg xmlns="http://www.w3.org/2000/svg"><rect /></svg>',
      });
      const { container } = renderViewer("/repo/icon.svg");

      // An SVG data-URL `<img>` and not `"svg"`: every lucide icon in the
      // toolbar is an <svg>, so the loose selector would match one of those and
      // pass without the SVG branch ever rendering. FileImagePreview shows that
      // `<img>` only when it has sanitized markup, the state under test.
      await waitFor(() =>
        expect(container.querySelector('img[src^="data:image/svg+xml,"]')).not.toBeNull()
      );
      // Read as text, but only the sanitized markup is kept — there is no raw
      // source left to hand back.
      expect(copyButton()).toBeNull();
    });
  });

  it.each(["BINARY_FILE", "FILE_TOO_LARGE", "LFS_POINTER"] as const)(
    "withholds the control when the read failed with %s",
    async (code) => {
      // A real ClientAppError, not `Object.assign(new Error(), { code })`:
      // `isClientAppError` keys off `name === "AppError"`, so a plain Error
      // falls into the generic branch and never exercises this mapping.
      readMock.mockRejectedValue(new ClientAppError(code, code));
      renderViewer("/repo/src/blob.bin");

      expect(await screen.findByTestId("file-browser-unavailable")).toBeTruthy();
      expect(copyButton()).toBeNull();
    }
  );

  it("sits ahead of Reveal and Open in editor, the same suffix FilePane renders", async () => {
    readMock.mockResolvedValue({ content: "x" });
    renderViewer("/repo/src/notes.txt");
    await screen.findByRole("button", { name: "Copy file contents" });

    const buttons = Array.from(screen.getByRole("toolbar").querySelectorAll("button")).map((b) =>
      b.getAttribute("aria-label")
    );
    // The exact tail, not index arithmetic: a difference of 2 also holds with an
    // unrelated control wedged between them. FilePane's suite asserts the
    // identical suffix — that parity is what #12136 asked for. Close trails it:
    // it closes the browser's subject, a control FilePane has no use for (#13194).
    expect(buttons.slice(-4)).toEqual([
      "Copy file contents",
      revealCopy().label,
      "Open in editor",
      "Close file",
    ]);
  });
});

describe("opening the shown file as a panel (#15015)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("hands the shown file's absolute path to the pane", async () => {
    readMock.mockResolvedValue({ content: "x" });
    const onOpenAsPanel = vi.fn();
    renderViewer("/repo/src/notes.txt", { onOpenAsPanel });
    await screen.findByTestId("code-viewer-mock");

    fireEvent.click(screen.getByRole("button", { name: "Open as panel" }));

    expect(onOpenAsPanel).toHaveBeenCalledExactlyOnceWith("/repo/src/notes.txt");
  });

  it("moves into the folded menu at compact widths, leaving no loose button", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 320, 30)
    );
    readMock.mockResolvedValue({ content: "x" });
    const onOpenAsPanel = vi.fn();
    renderViewer("/repo/src/notes.txt", { onOpenAsPanel });
    await screen.findByTestId("code-viewer-mock");

    expect(screen.queryByRole("button", { name: "Open as panel" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Open as panel" }));

    expect(onOpenAsPanel).toHaveBeenCalledExactlyOnceWith("/repo/src/notes.txt");
  });

  it("offers nothing when the pane supplies no route", async () => {
    readMock.mockResolvedValue({ content: "x" });
    renderViewer("/repo/src/notes.txt");
    await screen.findByTestId("code-viewer-mock");

    expect(screen.queryByRole("button", { name: "Open as panel" })).toBeNull();
  });

  it("offers nothing when no file is shown", () => {
    renderViewer(null, { folderPath: "src", folderRows: [], onOpenAsPanel: vi.fn() });

    expect(screen.queryByRole("button", { name: "Open as panel" })).toBeNull();
  });
});

describe("plugin-contributed editing in the file browser", () => {
  const pluginId = "daintree.markdown-editor";
  const context = { projectId: "project-1", worktreePath: "/repo", isFocused: true };
  let bridge: PropertyDescriptor | undefined;
  let enabled: boolean;
  let activationStatus: { pendingRestart?: boolean; loadError?: string };
  const enable = vi.fn();
  const editorProps: Array<Record<string, unknown>> = [];

  beforeEach(() => {
    bridge = Object.getOwnPropertyDescriptor(window, "electron");
    _resetPluginRuntimeStoreForTest();
    enabled = false;
    activationStatus = {};
    enable.mockReset();
    enable.mockImplementation(async () => {
      enabled = true;
    });
    Object.defineProperty(window, "electron", {
      configurable: true,
      value: {
        plugin: {
          list: async () => [
            {
              instanceId: pluginId,
              disabled: !enabled,
              ...activationStatus,
              devMode: false,
              manifest: { name: pluginId, displayName: "Markdown editor" },
            },
          ],
          onProvenanceChanged: () => () => {},
          setEnabled: enable,
        },
      },
    });
    registerFileEditor({
      id: "markdown",
      pluginId,
      slot: "test.editor",
      extensions: ["md", "markdown", "mkd"],
    });
    registerBuiltinView(
      "test.editor",
      (props: Record<string, unknown>) => {
        editorProps.push(props);
        return <div data-testid="plugin-editor">Plugin owns this editor</div>;
      },
      { pluginId }
    );
    editorProps.length = 0;
  });

  afterEach(() => {
    __resetFileEditorRegistryForTests();
    __resetBuiltinRendererRegistryForTests();
    _resetPluginRuntimeStoreForTest();
    useFileDocumentStore.setState({ byPanelId: {} });
    seedDriveLeaseView(null);
    if (bridge) Object.defineProperty(window, "electron", bridge);
    else Reflect.deleteProperty(window, "electron");
  });

  it("enables the plugin from GEMINI.md and mounts its Edit tab in the existing viewer", async () => {
    const viewer = renderViewer("/repo/GEMINI.md", { editorContext: context });
    const enableButton = await screen.findByRole("button", { name: "Enable and edit" });
    expect(screen.queryByRole("radio", { name: "Edit" })).toBeNull();
    fireEvent.click(enableButton);
    expect(await screen.findByTestId("plugin-editor")).toBeTruthy();
    expect(enable).toHaveBeenCalledWith(pluginId, true);
    expect(editorProps.at(-1)).toMatchObject({
      panelId: "panel-1",
      filePath: "/repo/GEMINI.md",
      rootPath: "/repo",
      ...context,
    });
    expect(screen.getByRole("radio", { name: "Edit" }).getAttribute("aria-checked")).toBe("true");
    expect(dispatchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("radio", { name: "Source" }));
    expect(screen.queryByTestId("plugin-editor")).toBeNull();
    expect(screen.queryByTestId("file-editor-hint")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "Rendered" }));
    expect(screen.queryByTestId("file-editor-hint")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "Edit" }));
    expect(await screen.findByTestId("plugin-editor")).toBeTruthy();
    viewer.unmount();
    renderViewer("/repo/another.md", { editorContext: context });
    expect(await screen.findByRole("radio", { name: "Edit" })).toBeTruthy();
    expect(screen.queryByTestId("file-editor-hint")).toBeNull();
  });

  describe("Review draft (#17197)", () => {
    afterEach(() => {
      useFileBrowserDraftReviewStore.setState({ byPanelId: {} });
    });

    function requestReview(panelId: string, path: string) {
      act(() => useFileBrowserDraftReviewStore.getState().requestReview(panelId, path));
    }

    function editChecked(): string | null {
      return screen.getByRole("radio", { name: "Edit" }).getAttribute("aria-checked");
    }

    it("opens the draft's file in Edit when the request is waiting at mount", async () => {
      enabled = true;
      requestReview("panel-1", "notes.md");

      renderViewer("/repo/notes.md", { editorContext: context });

      expect(await screen.findByTestId("plugin-editor")).toBeTruthy();
      expect(editChecked()).toBe("true");
      // Taken up once: it is the reader's own Edit choice from here on.
      await waitFor(() =>
        expect(useFileBrowserDraftReviewStore.getState().byPanelId["panel-1"]).toBeUndefined()
      );
      fireEvent.click(screen.getByRole("radio", { name: "Rendered" }));
      expect(screen.queryByTestId("plugin-editor")).toBeNull();
      expect(currentViewMode()).toBe("rendered");
    });

    it("opens Edit for the panel a reused viewer switches to, over the reset to defaults", async () => {
      // A tab group renders one unkeyed viewer for whichever tab is active, and
      // the switch resets the mode to the file's default.
      enabled = true;
      const viewer = renderViewer("/repo/notes.md", {
        editorContext: context,
        panelId: "panel-a",
      });
      await screen.findByTestId("markdown-viewer-mock");
      // A choice made in panel A that the switch must drop, not carry.
      await clickMode("Source");
      expect(currentViewMode()).toBe("source");

      requestReview("panel-b", "notes.md");
      viewer.rerender(viewerJsx("/repo/notes.md", { editorContext: context, panelId: "panel-b" }));

      expect(await screen.findByTestId("plugin-editor")).toBeTruthy();
      expect(editorProps.at(-1)).toMatchObject({ panelId: "panel-b" });
      // Still Edit once the request is settled into the viewer's own state.
      await waitFor(() =>
        expect(useFileBrowserDraftReviewStore.getState().byPanelId["panel-b"]).toBeUndefined()
      );
      expect(editChecked()).toBe("true");
    });

    it("leaves another panel's request alone", async () => {
      enabled = true;
      requestReview("panel-b", "notes.md");
      const waiting = useFileBrowserDraftReviewStore.getState().byPanelId["panel-b"];

      renderViewer("/repo/notes.md", { editorContext: context, panelId: "panel-a" });

      await screen.findByTestId("markdown-viewer-mock");
      expect(screen.queryByTestId("plugin-editor")).toBeNull();
      expect(useFileBrowserDraftReviewStore.getState().byPanelId["panel-b"]).toBe(waiting);
    });

    it("keeps the request while a filter holds the draft's file out of the viewer", async () => {
      // The pane still names the selection, but a hiding filter leaves the
      // viewer with nothing to show; taking the request up there would spend
      // it on a body with no editor.
      enabled = true;
      requestReview("panel-1", "notes.md");
      const waiting = useFileBrowserDraftReviewStore.getState().byPanelId["panel-1"];

      const viewer = renderViewer(null, { editorContext: context, relativePath: "notes.md" });

      await act(async () => {});
      expect(useFileBrowserDraftReviewStore.getState().byPanelId["panel-1"]).toBe(waiting);
      viewer.rerender(viewerJsx("/repo/notes.md", { editorContext: context }));
      expect(await screen.findByTestId("plugin-editor")).toBeTruthy();
    });

    it("waits while the viewer shows a different file than the draft's", async () => {
      enabled = true;
      requestReview("panel-1", "docs/notes.md");

      const viewer = renderViewer("/repo/other.md", { editorContext: context });

      await screen.findByTestId("markdown-viewer-mock");
      expect(screen.queryByTestId("plugin-editor")).toBeNull();
      viewer.rerender(
        viewerJsx("/repo/docs/notes.md", { editorContext: context, relativePath: "docs/notes.md" })
      );
      expect(await screen.findByTestId("plugin-editor")).toBeTruthy();
    });
  });

  it("hands focus to the Rendered segment, not the first one, when leaving Edit for Rendered", async () => {
    enabled = true;
    renderViewer("/repo/notes.md", { editorContext: context });
    fireEvent.click(await screen.findByRole("radio", { name: "Edit" }));
    expect(await screen.findByTestId("plugin-editor")).toBeTruthy();
    expect(document.activeElement).toBe(document.body);
    fireEvent.click(screen.getByRole("radio", { name: "Rendered" }));
    const rendered = screen.getByRole("radio", { name: "Rendered" });
    expect(rendered.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(rendered);
  });

  // The editor is handed the Source view's wrap preference, so Edit carries the
  // same toggle FilePane's Edit does (#16917).
  it.each([true, false])(
    "offers the wrap toggle in Edit, on the preference the editor is handed (wrap %s)",
    async (wrapLines) => {
      enabled = true;
      viewerPreferences.markdownWrapLines = wrapLines;
      renderViewer("/repo/notes.md", { editorContext: context });
      fireEvent.click(await screen.findByRole("radio", { name: "Edit" }));
      expect(await screen.findByTestId("plugin-editor")).toBeTruthy();
      expect(editorProps.at(-1)).toMatchObject({ wrapLines });

      const wrap = screen.getByRole("button", { name: "Wrap long lines" });
      expect(wrap.getAttribute("aria-pressed")).toBe(String(wrapLines));
      fireEvent.click(wrap);

      expect(setMarkdownWrapLinesMock).toHaveBeenCalledWith(!wrapLines);
    }
  );

  it("offers Edit without a hint when the plugin is already enabled", async () => {
    enabled = true;
    renderViewer("/repo/notes.md", { editorContext: context });
    expect(await screen.findByRole("radio", { name: "Edit" })).toBeTruthy();
    expect(screen.queryByTestId("file-editor-hint")).toBeNull();
    expect(enable).not.toHaveBeenCalled();
  });

  it("judges the editor's byte ceiling by the bytes the read reported", async () => {
    enabled = true;
    __resetFileEditorRegistryForTests();
    registerFileEditor({
      id: "markdown",
      pluginId,
      slot: "test.editor",
      extensions: ["md"],
      maxBytes: 4,
    });
    // Three characters, but more bytes on disk than the editor takes.
    readMock.mockResolvedValue({ content: "abc", byteLength: 5 });
    const over = renderViewer("/repo/notes.md", { editorContext: context });
    await waitFor(() =>
      expect(usePluginRuntimeStore.getState().pluginMetaById.has(pluginId)).toBe(true)
    );
    expect(await screen.findByRole("radio", { name: "Source" })).toBeTruthy();
    expect(screen.queryByRole("radio", { name: "Edit" })).toBeNull();
    over.unmount();

    readMock.mockResolvedValue({ content: "# long decoded text\n", byteLength: 4 });
    renderViewer("/repo/notes.md", { editorContext: context });
    expect(await screen.findByRole("radio", { name: "Edit" })).toBeTruthy();
  });

  it("removes the hint when the plugin is enabled from Preferences", async () => {
    renderViewer("/repo/notes.md", { editorContext: context });
    expect(await screen.findByTestId("file-editor-hint")).toBeTruthy();
    enabled = true;
    act(() => usePluginRuntimeStore.getState().refresh());
    expect(await screen.findByRole("radio", { name: "Edit" })).toBeTruthy();
    expect(screen.queryByTestId("file-editor-hint")).toBeNull();
    expect(enable).not.toHaveBeenCalled();
  });

  it.each([{ pendingRestart: true }, { loadError: "Activation failed" }])(
    "preserves Retry when the enabled preference is saved but activation fails: %j",
    async (status) => {
      activationStatus = status;
      renderViewer("/repo/notes.md", { editorContext: context });
      fireEvent.click(await screen.findByRole("button", { name: "Enable and edit" }));
      expect(await screen.findByRole("button", { name: "Retry" })).toBeTruthy();
      await waitFor(() =>
        expect(usePluginRuntimeStore.getState().disabledPluginIds.has(pluginId)).toBe(false)
      );
      expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
      expect(screen.queryByTestId("plugin-editor")).toBeNull();
      activationStatus = {};
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(await screen.findByTestId("plugin-editor")).toBeTruthy();
      fireEvent.click(screen.getByRole("radio", { name: "Source" }));
      expect(screen.queryByTestId("file-editor-hint")).toBeNull();
      expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    }
  );

  it("keeps the reader available and offers Retry when enabling fails", async () => {
    enable.mockRejectedValue(new Error("Activation failed"));
    renderViewer("/repo/notes.md", { editorContext: context });
    fireEvent.click(await screen.findByRole("button", { name: "Enable and edit" }));
    expect(await screen.findByText("Activation failed")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(screen.queryByTestId("plugin-editor")).toBeNull();
  });

  it.each(["/repo/file.txt", "/repo/component.mdx"])(
    "doesn't advertise an editor for %s",
    async (path) => {
      renderViewer(path, { editorContext: context });
      await waitFor(() => expect(readMock).toHaveBeenCalled());
      expect(screen.queryByRole("button", { name: "Enable and edit" })).toBeNull();
      expect(screen.queryByRole("radio", { name: "Edit" })).toBeNull();
    }
  );

  it("resolves another file type through the contribution registry", async () => {
    enabled = true;
    registerFileEditor({ id: "text", pluginId, slot: "test.editor", extensions: ["txt"] });
    renderViewer("/repo/note.txt", { editorContext: context });
    fireEvent.click(await screen.findByRole("radio", { name: "Edit" }));
    expect(await screen.findByTestId("plugin-editor")).toBeTruthy();
    expect(editorProps.at(-1)).toMatchObject({ filePath: "/repo/note.txt" });
    expect(screen.queryByRole("radio", { name: "Rendered" })).toBeNull();
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  // #13920: the host refuses a save from a view another screen drives.
  const drivenElsewhere = {
    projectId: "project-1",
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

  it("withdraws Edit once another screen drives the project", async () => {
    enabled = true;
    renderViewer("/repo/notes.md", { editorContext: context });
    expect(await screen.findByRole("radio", { name: "Edit" })).toBeTruthy();
    act(() => seedDriveLeaseView(drivenElsewhere));
    expect(screen.queryByRole("radio", { name: "Edit" })).toBeNull();
  });

  it("stops offering to enable the editor while another screen drives the project", async () => {
    renderViewer("/repo/notes.md", { editorContext: context });
    expect(await screen.findByRole("button", { name: "Enable and edit" })).toBeTruthy();
    act(() => seedDriveLeaseView(drivenElsewhere));
    expect(screen.queryByRole("button", { name: "Enable and edit" })).toBeNull();
  });

  it("removes Edit live when the plugin is disabled", async () => {
    enabled = true;
    renderViewer("/repo/notes.md", { editorContext: context });
    fireEvent.click(await screen.findByRole("radio", { name: "Edit" }));
    expect(await screen.findByTestId("plugin-editor")).toBeTruthy();
    act(() => usePluginRuntimeStore.setState({ disabledPluginIds: new Set([pluginId]) }));
    expect(screen.queryByTestId("plugin-editor")).toBeNull();
    expect(screen.getByRole("radio", { name: "Source" }).getAttribute("aria-checked")).toBe("true");
  });
});

describe("viewer identity and ways out", () => {
  it("names a listed folder in the toolbar, so the listing is never anonymous", () => {
    renderViewer(null, {
      folderPath: "assets/brand",
      folderRows: [{ path: "assets/brand/logo.svg", name: "logo.svg", isDirectory: false }],
    });
    const pill = screen.getByRole("button", { name: /^Copy folder path/ });
    expect(pill.textContent).toContain("brand");
  });

  it("says an open file was deleted, under its own name, instead of swapping views", () => {
    const onShowFolder = vi.fn();
    renderViewer(null, {
      missingFilePath: "docs/architecture/notes.md",
      changedFiles: [change("docs/architecture/notes.md", "deleted")],
      onShowFolder,
    });

    // Not the changed-files summary that used to replace it silently.
    expect(screen.queryByText("Changed files")).toBeNull();
    const unavailable = screen.getByTestId("file-browser-unavailable");
    expect(unavailable.textContent).toContain("notes.md");
    expect(screen.getByRole("button", { name: /^Copy file path/ }).textContent).toContain(
      "notes.md"
    );

    fireEvent.click(within(unavailable).getByRole("button", { name: /show folder/i }));
    expect(onShowFolder).toHaveBeenCalledWith("docs/architecture");
  });

  it("offers a way out from every unavailable read", async () => {
    for (const code of [
      "BINARY_FILE",
      "FILE_TOO_LARGE",
      "LFS_POINTER",
      "PERMISSION",
      "NOT_FOUND",
    ] as const) {
      readMock.mockRejectedValueOnce(new ClientAppError(code, code));
      const { unmount } = renderViewer(`/repo/src/${code.toLowerCase()}.dat`);
      const unavailable = await screen.findByTestId("file-browser-unavailable");
      expect(within(unavailable).queryAllByRole("button").length).toBeGreaterThan(0);
      unmount();
    }
  });

  it("folds the file's actions into one menu when the toolbar is compact", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 320, 30)
    );
    readMock.mockResolvedValue({ content: "x" });
    renderViewer("/repo/src/notes.txt");
    await screen.findByTestId("code-viewer-mock");

    expect(screen.getByRole("button", { name: "More actions" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open in editor" })).toBeNull();
    expect(screen.queryByRole("button", { name: revealCopy().label })).toBeNull();
    // The identity is what the fold protects, so it must still be there.
    expect(screen.getByRole("button", { name: /^Copy file path/ })).toBeTruthy();
  });
});

describe("closing the viewer's subject (#13194)", () => {
  // The compact-width case's layout spy would otherwise fold the mode toggle
  // away for every case after it.
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("offers Close for an open file and hands the gesture to the pane", async () => {
    readMock.mockResolvedValue({ content: "x" });
    const onCloseSelection = vi.fn();
    renderViewer("/repo/src/notes.txt", { onCloseSelection });
    await screen.findByTestId("code-viewer-mock");

    fireEvent.click(screen.getByRole("button", { name: "Close file" }));

    expect(onCloseSelection).toHaveBeenCalledTimes(1);
  });

  it("names the control for a listed folder and a deleted file", () => {
    const { unmount } = renderViewer(null, { folderPath: "src", folderRows: [] });
    expect(screen.getByRole("button", { name: "Close folder" })).toBeTruthy();
    unmount();

    renderViewer(null, { missingFilePath: "src/gone.ts" });
    expect(screen.getByRole("button", { name: "Close file" })).toBeTruthy();
  });

  it("has nothing to close in the idle body", () => {
    renderViewer(null, { changedFiles: [change("src/app.ts")] });

    expect(screen.queryByTestId("file-browser-close-file")).toBeNull();
  });

  it("keeps Close out of the folded menu at compact widths", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 320, 30)
    );
    readMock.mockResolvedValue({ content: "x" });
    renderViewer("/repo/src/notes.txt");
    await screen.findByTestId("code-viewer-mock");

    expect(screen.getByRole("button", { name: "More actions" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Close file" })).toBeTruthy();
  });

  it("moves focus to the tree toggle once the close lands on the idle body", async () => {
    readMock.mockResolvedValue({ content: "x" });
    const { rerender } = renderViewer("/repo/src/notes.txt");
    await screen.findByTestId("code-viewer-mock");
    const close = screen.getByRole("button", { name: "Close file" });
    close.focus();
    fireEvent.click(close);

    rerender(viewerJsx(null, { changedFiles: [change("src/app.ts")] }));

    expect(document.activeElement).toBe(screen.getByTestId("file-browser-sidebar-toggle"));
  });

  it("leaves focus alone when the close returns to a listing", async () => {
    readMock.mockResolvedValue({ content: "x" });
    const { rerender } = renderViewer("/repo/src/notes.txt");
    await screen.findByTestId("code-viewer-mock");
    fireEvent.click(screen.getByRole("button", { name: "Close file" }));

    rerender(viewerJsx(null, { folderPath: "src", folderRows: [] }));

    expect(document.activeElement).not.toBe(screen.getByTestId("file-browser-sidebar-toggle"));
  });

  // Leaving Diff has its own focus hand-off (#13195) that falls back to the path
  // pill; a close must still end on the tree toggle, not race it to the pill.
  it("moves focus to the tree toggle when a file is closed from Diff mode", async () => {
    readMock.mockResolvedValue({ content: "const a = 1;" });
    useDiffContentMock.mockReturnValue({ content: "@@ -1 +1 @@", stale: false, retry: vi.fn() });
    const changedFiles = [change("app.ts")];
    const { rerender } = renderViewer("/repo/app.ts", { changedFiles });
    await clickMode("Diff");
    await screen.findByTestId("diff-viewer-mock");
    const close = screen.getByRole("button", { name: "Close file" });
    close.focus();
    fireEvent.click(close);

    rerender(viewerJsx(null, { changedFiles }));

    expect(screen.queryByTestId("diff-viewer-mock")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("file-browser-sidebar-toggle"));
  });

  it("keeps focus on Close when a file closed from Diff mode returns to its listing", async () => {
    readMock.mockResolvedValue({ content: "const a = 1;" });
    useDiffContentMock.mockReturnValue({ content: "@@ -1 +1 @@", stale: false, retry: vi.fn() });
    const changedFiles = [change("src/app.ts")];
    const { rerender } = renderViewer("/repo/src/app.ts", {
      changedFiles,
      relativePath: "src/app.ts",
    });
    await clickMode("Diff");
    await screen.findByTestId("diff-viewer-mock");
    const close = screen.getByRole("button", { name: "Close file" });
    close.focus();
    fireEvent.click(close);

    rerender(viewerJsx(null, { changedFiles, folderPath: "src", folderRows: [] }));

    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close folder" }));
  });
});

describe("viewer at tight widths and keyboard continuity", () => {
  function atWidth(width: number) {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, width, 30)
    );
  }

  it("folds the mode choice into one menu naming the current mode at the tightest widths", async () => {
    atWidth(340);
    readMock.mockResolvedValue({ content: "# Title" });
    renderViewer("/repo/docs/readme.md");

    const trigger = await screen.findByRole("button", { name: /^View mode: Rendered$/ });
    expect(trigger).toBeTruthy();
    // No segmented pair beside it: one control, not both.
    expect(screen.queryByRole("radio", { name: "Source" })).toBeNull();
  });

  it("keeps the segmented control wherever it fits", async () => {
    atWidth(700);
    readMock.mockResolvedValue({ content: "# Title" });
    renderViewer("/repo/docs/readme.md");

    expect(await screen.findByRole("radio", { name: "Source" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^View mode/ })).toBeNull();
  });

  it("hands focus to the next listing after a keyboard drill-in", () => {
    const rows = (folder: string, names: string[]): FolderListingRow[] =>
      names.map((name) => ({ path: `${folder}/${name}`, name, isDirectory: true }));
    const onSelectEntry = vi.fn();
    const { rerender } = renderViewer(null, {
      folderPath: "src",
      folderRows: rows("src", ["lib"]),
      onSelectEntry,
    });

    const lib = screen.getByLabelText("lib");
    lib.focus();
    fireEvent.keyDown(lib, { key: "Enter" });
    expect(onSelectEntry).toHaveBeenCalledWith("src/lib");

    // The real pane passes through a pending listing first, which unmounts the
    // activated row — the moment focus would otherwise fall to the body.
    rerender(
      viewerJsx(null, {
        folderPath: "src/lib",
        folderRows: null,
        folderStatus: "pending",
        onSelectEntry,
      })
    );
    expect(document.activeElement).not.toBe(screen.queryByLabelText("util"));
    rerender(
      viewerJsx(null, {
        folderPath: "src/lib",
        folderRows: rows("src/lib", ["util"]),
        onSelectEntry,
      })
    );
    expect(document.activeElement).toBe(screen.getByLabelText("util"));
  });

  it("hands focus to the path pill when the folder it drilled into fails to read", () => {
    const onSelectEntry = vi.fn();
    const { rerender } = renderViewer(null, {
      folderPath: "src",
      folderRows: [{ path: "src/lib", name: "lib", isDirectory: true }],
      onSelectEntry,
    });
    const lib = screen.getByLabelText("lib");
    lib.focus();
    fireEvent.keyDown(lib, { key: "Enter" });

    rerender(
      viewerJsx(null, {
        folderPath: "src/lib",
        folderRows: null,
        folderStatus: "pending",
        onSelectEntry,
      })
    );
    rerender(
      viewerJsx(null, {
        folderPath: "src/lib",
        folderRows: null,
        folderStatus: "error",
        onSelectEntry,
      })
    );
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /^Copy folder path/ }));
  });

  it("drops reading controls for a Markdown file that failed to read", async () => {
    readMock.mockRejectedValue(new ClientAppError("FILE_TOO_LARGE", "FILE_TOO_LARGE"));
    renderViewer("/repo/docs/huge.md");
    await screen.findByTestId("file-browser-unavailable");
    expect(screen.queryByRole("radio", { name: "Source" })).toBeNull();
    expect(screen.queryByRole("radio", { name: "Rendered" })).toBeNull();
    expect(screen.queryByTestId("markdown-text-size-mock")).toBeNull();
    // Identity and the way out survive.
    expect(screen.getByRole("button", { name: /^Copy file path/ })).toBeTruthy();
  });

  it("announces a folder that couldn't be read, with Retry", () => {
    const onRefresh = vi.fn();
    renderViewer(null, { folderPath: "src", folderStatus: "error", onRefresh });
    const status = screen.getByTestId("file-browser-unavailable");
    expect(status.getAttribute("role")).toBe("status");
    fireEvent.click(within(status).getByRole("button", { name: /retry/i }));
    expect(onRefresh).toHaveBeenCalled();
  });
});

describe("file menu on the viewer's content (#13423)", () => {
  // Two media blocks above blanket-unstub every global, which strips the
  // ResizeObserver vitest.setup.ts installs; the menu's scroll shadows need it.
  beforeEach(() => {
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
  });

  function menuRenderer() {
    return vi.fn<FileRowMenuController["renderItems"]>((target, options) => (
      <>
        <ContextMenuItem>{`Menu for ${target.relativePath}`}</ContextMenuItem>
        {options?.onOpenDiff && (
          <ContextMenuItem onSelect={options.onOpenDiff}>Open diff</ContextMenuItem>
        )}
      </>
    ));
  }

  it("opens the open file's menu on a right-click in its content", async () => {
    readMock.mockResolvedValue({ content: "const a = 1;" });
    const renderFileMenuItems = menuRenderer();
    renderViewer("/repo/src/app.ts", {
      relativePath: "src/app.ts",
      changedFiles: [change("src/app.ts", "added")],
      renderFileMenuItems,
    });

    fireEvent.contextMenu(await screen.findByTestId("code-viewer-mock"));

    expect(await screen.findByText("Menu for src/app.ts")).toBeTruthy();
    expect(renderFileMenuItems).toHaveBeenLastCalledWith(
      {
        absolutePath: "/repo/src/app.ts",
        relativePath: "src/app.ts",
        name: "app.ts",
        isDirectory: false,
        status: "added",
      },
      // `Open file` would open a dialog onto the file this viewer is showing.
      expect.objectContaining({ hasChanges: true, showOpenFile: false })
    );
  });

  it("lands the menu's Open diff on this viewer's own Diff mode", async () => {
    readMock.mockResolvedValue({ content: "const a = 1;" });
    useDiffContentMock.mockReturnValue({ content: "@@ -1 +1 @@", stale: false, retry: vi.fn() });
    renderViewer("/repo/app.ts", {
      changedFiles: [change("app.ts")],
      renderFileMenuItems: menuRenderer(),
    });

    fireEvent.contextMenu(await screen.findByTestId("code-viewer-mock"));
    fireEvent.click(await screen.findByText("Open diff"));

    expect(await screen.findByTestId("diff-viewer-mock")).toBeTruthy();
  });

  it("marks a clean file as having nothing to diff", async () => {
    readMock.mockResolvedValue({ content: "const a = 1;" });
    const renderFileMenuItems = menuRenderer();
    renderViewer("/repo/app.ts", { changedFiles: [], renderFileMenuItems });

    await screen.findByTestId("code-viewer-mock");

    expect(renderFileMenuItems).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: null }),
      expect.objectContaining({ hasChanges: false })
    );
  });

  it("hands the changed-files summary its row menu", async () => {
    renderViewer(null, {
      changedFiles: [change("src/app.ts")],
      changeContextMenu: (c) => (
        <ContextMenuItem>{`Row menu for ${c.relativePath}`}</ContextMenuItem>
      ),
      renderFileMenuItems: menuRenderer(),
    });

    fireEvent.contextMenu(screen.getByRole("button", { name: /src\/app\.ts/ }));

    expect(await screen.findByText("Row menu for src/app.ts")).toBeTruthy();
  });
});

describe("Copy host path in a remote window (#15722)", () => {
  const glyph = (el: HTMLElement, name: string) =>
    el.querySelector("svg")?.classList.contains(`lucide-${name}`) ?? false;

  beforeEach(() => {
    // A measurement spy another suite left behind would fold the toolbar.
    vi.restoreAllMocks();
    window.__DAINTREE_HOST_ID__ = { id: "studio-01" };
    setHostPlatformInfo({
      platform: "linux",
      connection: { kind: "ssh", target: "greg@studio-01" },
    });
    _resetCopyFlashForTests();
    useAnnouncerStore.setState({ polite: null, assertive: null });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    _resetCopyFlashForTests();
    delete (window as { __DAINTREE_HOST_ID__?: unknown }).__DAINTREE_HOST_ID__;
    _resetHostPlatformForTests();
  });

  it("swaps the toolbar button to a check once main copied the path", async () => {
    readMock.mockResolvedValue({ content: "x" });
    renderViewer("/repo/src/notes.txt");
    const button = await screen.findByRole("button", { name: "Copy host path" });
    expect(glyph(button, "copy")).toBe(true);

    await act(async () => {
      fireEvent.click(button);
    });

    expect(dispatchMock).toHaveBeenCalledWith(
      "file.showItemInFolder",
      { path: "/repo/src/notes.txt" },
      { source: "user" }
    );
    expect(glyph(screen.getByRole("button", { name: "Copy host path" }), "check")).toBe(true);
    expect(useAnnouncerStore.getState().polite?.msg).toBe("Host path copied");
  });

  it("leaves a failed copy to the banner, and confirms a Retry that succeeds", async () => {
    dispatchMock.mockResolvedValueOnce({
      ok: false,
      error: { code: "EXECUTION_ERROR", message: "Host unreachable" },
    });
    readMock.mockResolvedValue({ content: "x" });
    renderViewer("/repo/src/notes.txt");
    const button = await screen.findByRole("button", { name: "Copy host path" });

    await act(async () => {
      fireEvent.click(button);
    });

    expect(screen.getByText("Couldn't copy host path")).toBeTruthy();
    expect(glyph(screen.getByRole("button", { name: "Copy host path" }), "check")).toBe(false);
    expect(useAnnouncerStore.getState().polite).toBeNull();
    expect(getCopyFlash()).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Retry copying host path" }));
    });

    expect(screen.queryByText("Couldn't copy host path")).toBeNull();
    expect(useAnnouncerStore.getState().polite?.msg).toBe("Host path copied");
    expect(getCopyFlash()).not.toBeNull();
  });

  it("confirms the folded menu's row with a flash, as a row that closes on select", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 320, 30)
    );
    readMock.mockResolvedValue({ content: "x" });
    renderViewer("/repo/src/notes.txt");
    await screen.findByTestId("code-viewer-mock");

    expect(screen.queryByRole("button", { name: "Copy host path" })).toBeNull();
    const row = screen.getByRole("menuitem", { name: "Copy host path" });
    expect(glyph(row, "copy")).toBe(true);
    fireEvent.click(row);

    await waitFor(() => expect(useAnnouncerStore.getState().polite?.msg).toBe("Host path copied"));
    expect(getCopyFlash()).not.toBeNull();
    expect(dispatchMock).toHaveBeenCalledWith(
      "file.showItemInFolder",
      { path: "/repo/src/notes.txt" },
      { source: "user" }
    );
  });
});

describe("a built-in viewer in the file browser (#17336)", () => {
  const context = { projectId: "project-1", worktreePath: "/repo", isFocused: true };
  let bridge: PropertyDescriptor | undefined;

  function viewerView(pluginId: string, builtin: boolean): PluginHostedViewDescriptor {
    return {
      ...(builtin && { builtin: true }),
      id: `plugin-view:${pluginId}/table`,
      pluginId,
      viewId: "table",
      name: `${pluginId} fileEditor`,
      componentPath: `plugin://${pluginId}/table.js`,
      location: "fileEditor",
      fileEditors: [
        { id: "table", mode: "view", extensions: ["csv"], paths: [], maxBytes: 2 * 1024 * 1024 },
      ],
    };
  }

  function seedPlugins(plugins: Array<{ id: string; name: string; builtin: boolean }>) {
    Object.defineProperty(window, "electron", {
      configurable: true,
      value: {
        plugin: {
          list: async () =>
            plugins.map((plugin) => ({
              instanceId: plugin.id,
              disabled: false,
              devMode: false,
              isBuiltin: plugin.builtin,
              manifest: { name: plugin.id, displayName: plugin.name },
            })),
          onProvenanceChanged: () => () => {},
        },
      },
    });
    usePluginHostedViewsStore.setState({
      views: plugins.map((plugin) => viewerView(plugin.id, plugin.builtin)),
    });
  }

  beforeEach(() => {
    bridge = Object.getOwnPropertyDescriptor(window, "electron");
    _resetPluginRuntimeStoreForTest();
    useFileEditorChoicesStore.setState({ choices: {}, loaded: true });
    viewerHostProps.length = 0;
    readMock.mockResolvedValue({ content: "id,name\n1,Ada\n", byteLength: 15 });
  });

  afterEach(() => {
    _resetPluginRuntimeStoreForTest();
    _resetPluginHostedViewsStoreForTest();
    useFileEditorChoicesStore.setState({ choices: {}, loaded: false });
    if (bridge) Object.defineProperty(window, "electron", bridge);
    else Reflect.deleteProperty(window, "electron");
  });

  it("opens a CSV in the built-in table, with Source one click away", async () => {
    seedPlugins([{ id: "daintree.csv-viewer", name: "CSV viewer", builtin: true }]);
    renderViewer("/repo/users.csv", { editorContext: context });

    expect(await screen.findByTestId("plugin-viewer-host")).toBeTruthy();
    expect(viewerHostProps.at(-1)).toMatchObject({
      panelId: "panel-1",
      projectId: "project-1",
      filePath: "/repo/users.csv",
      rootPath: "/repo",
    });
    expect(screen.getByRole("radio", { name: "Rendered · CSV viewer" })).toBeTruthy();

    await clickMode("Source");
    expect(screen.queryByTestId("plugin-viewer-host")).toBeNull();
    expect(screen.getByTestId("code-viewer-mock")).toBeTruthy();
  });

  it("offers no installed plugin's viewer", async () => {
    seedPlugins([{ id: "acme.csv", name: "Acme CSV", builtin: false }]);
    renderViewer("/repo/users.csv", { editorContext: context });
    expect(await screen.findByTestId("code-viewer-mock")).toBeTruthy();
    await act(async () => {});
    expect(screen.queryByRole("radio", { name: /Rendered/ })).toBeNull();
    expect(viewerHostProps).toHaveLength(0);
  });

  it("offers the built-in viewer only inside a governed root", async () => {
    seedPlugins([{ id: "daintree.csv-viewer", name: "CSV viewer", builtin: true }]);
    const viewer = renderViewer("/repo/users.csv", { editorContext: context });
    expect(await screen.findByTestId("plugin-viewer-host")).toBeTruthy();

    viewer.rerender(viewerJsx("/repo/users.csv"));
    expect(await screen.findByTestId("code-viewer-mock")).toBeTruthy();
    expect(screen.queryByTestId("plugin-viewer-host")).toBeNull();
    expect(screen.queryByRole("radio", { name: /Rendered/ })).toBeNull();
  });

  it("never hands the next file the last file's size", async () => {
    seedPlugins([{ id: "daintree.csv-viewer", name: "CSV viewer", builtin: true }]);
    const viewer = renderViewer("/repo/small.csv", { editorContext: context });
    expect(await screen.findByTestId("plugin-viewer-host")).toBeTruthy();

    let refuse: (error: unknown) => void = () => {};
    readMock.mockReturnValueOnce(new Promise((_resolve, reject) => (refuse = reject)));
    viewer.rerender(viewerJsx("/repo/big.csv", { editorContext: context }));
    await act(async () => {});
    expect(viewerHostProps.some((props) => props.filePath === "/repo/big.csv")).toBe(false);

    await act(async () =>
      refuse(
        new ClientAppError("FILE_TOO_LARGE", "too big", undefined, {
          code: "FILE_TOO_LARGE",
          sizeBytes: 3 * 1024 * 1024,
        })
      )
    );
    expect(await screen.findByTestId("file-browser-unavailable")).toBeTruthy();
    expect(viewerHostProps.some((props) => props.filePath === "/repo/big.csv")).toBe(false);
  });

  it("never reuses a file's size when the browser comes back to it", async () => {
    seedPlugins([{ id: "daintree.csv-viewer", name: "CSV viewer", builtin: true }]);
    const viewer = renderViewer("/repo/users.csv", { editorContext: context });
    expect(await screen.findByTestId("plugin-viewer-host")).toBeTruthy();
    viewer.rerender(viewerJsx("/repo/photo.png", { editorContext: context }));
    await act(async () => {});
    viewerHostProps.length = 0;

    readMock.mockReturnValueOnce(new Promise(() => {}));
    viewer.rerender(viewerJsx("/repo/users.csv", { editorContext: context }));
    await act(async () => {});
    expect(viewerHostProps).toHaveLength(0);
  });

  it("never reuses a file's size across a change of root and back", async () => {
    seedPlugins([{ id: "daintree.csv-viewer", name: "CSV viewer", builtin: true }]);
    const viewer = renderViewer("/repo/sub/users.csv", { editorContext: context });
    expect(await screen.findByTestId("plugin-viewer-host")).toBeTruthy();

    readMock.mockReturnValue(new Promise(() => {}));
    viewer.rerender(
      viewerJsx("/repo/sub/users.csv", { editorContext: context, rootPath: "/repo/sub" })
    );
    await act(async () => {});
    viewerHostProps.length = 0;
    viewer.rerender(viewerJsx("/repo/sub/users.csv", { editorContext: context }));
    await act(async () => {});
    expect(viewerHostProps).toHaveLength(0);
  });

  it("shows a CSV too large for Source in the table, and Source points at it", async () => {
    seedPlugins([{ id: "daintree.csv-viewer", name: "CSV viewer", builtin: true }]);
    readMock.mockRejectedValue(
      new ClientAppError("FILE_TOO_LARGE", "too big", undefined, {
        code: "FILE_TOO_LARGE",
        sizeBytes: 1024 * 1024,
      })
    );
    renderViewer("/repo/users.csv", { editorContext: context });
    expect(await screen.findByTestId("plugin-viewer-host")).toBeTruthy();

    await clickMode("Source");
    const unavailable = await screen.findByTestId("file-browser-unavailable");
    expect(unavailable.textContent).toContain("Too large for Source");
    fireEvent.click(screen.getByRole("button", { name: "Show in Rendered" }));
    expect(await screen.findByTestId("plugin-viewer-host")).toBeTruthy();
  });

  it("keeps Source for a CSV the read found isn't UTF-8", async () => {
    seedPlugins([{ id: "daintree.csv-viewer", name: "CSV viewer", builtin: true }]);
    readMock.mockResolvedValue({ content: "caf\ufffd\n", byteLength: 5, encoding: "invalid" });
    renderViewer("/repo/legacy.csv", { editorContext: context });
    expect(await screen.findByTestId("code-viewer-mock")).toBeTruthy();
    await act(async () => {});
    expect(viewerHostProps).toHaveLength(0);
  });
});
