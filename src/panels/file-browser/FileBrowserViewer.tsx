import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Copy,
  Download,
  FileDiff,
  FileText,
  FileX,
  Folder,
  FolderTree,
  PanelLeftClose,
  PanelLeftOpen,
  PanelTop,
  RefreshCw,
  WrapText,
  X,
  XCircle,
  type LucideIcon,
} from "lucide-react";
import { CircleCheck } from "@/components/icons";
import {
  DropdownMenuCheckboxItem,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { actionService } from "@/services/ActionService";
import { CodeViewer, type CodeViewerHandle } from "@/components/FileViewer/CodeViewer";
import { FileEditorBanner } from "@/components/FileViewer/FileEditorBanner";
import { useFileEditLock } from "@/hooks/useFileEditLock";
import {
  FileViewerToolbar,
  TOOLBAR_ICON_CLASS,
  useFileViewerToolbarCompact,
} from "@/components/FileViewer/FileViewerToolbar";
import { useRevealCopy, type RevealCopy } from "@/components/FileViewer/revealCopy";
import { RevealActionButton, runTransientReveal } from "@/components/FileViewer/revealFeedback";
import { InlineStatusBanner } from "@/components/Terminal/InlineStatusBanner";
import { FileImagePreview } from "@/components/FileViewer/FileImagePreview";
import { ZoomableImage } from "@/components/FileViewer/ZoomableImage";
import { FileVideoPreview } from "@/components/FileViewer/FileVideoPreview";
import { FileAudioPreview } from "@/components/FileViewer/FileAudioPreview";
import { FilePdfPreview } from "@/components/FileViewer/FilePdfPreview";
import {
  isImageFilePath,
  isPdfFilePath,
  isSvgFilePath,
  isAudioFilePath,
  isUnsupportedAudioFilePath,
  isUnsupportedVideoFilePath,
  isVideoFilePath,
  UNSUPPORTED_AUDIO_MESSAGE,
  UNSUPPORTED_VIDEO_MESSAGE,
} from "@/components/FileViewer/filePreviewKinds";
import {
  defaultFileViewMode,
  FILE_OPEN_ACTION_COPY,
  fileOpenTarget,
} from "@/components/FileViewer/fileViewPolicy";
import { diffFontStyle } from "@/components/Worktree/diffFontSize";
import { MarkdownViewer, type MarkdownViewerHandle } from "@/components/Markdown/MarkdownViewer";
import { isMarkdownFilePath } from "@/components/Markdown/isMarkdownFile";
import {
  MarkdownTextSizeControl,
  MarkdownTextSizeMenuItems,
} from "@/components/Markdown/MarkdownTextSizeControl";
import { HtmlViewer } from "@/components/Html/HtmlViewer";
import { isHtmlFilePath } from "@/components/Html/isHtmlFile";
import {
  refusedFileSize,
  refusedPathIsCanonical,
  toFileReadErrorCode,
} from "@/components/FileViewer/fileReadErrors";
import { useFileViewerChoice } from "@/panels/file/useFileEditorChoice";
import { useFileChangeCount, type FileChangeSignal } from "@/hooks/useFileChangeCount";
import {
  FileUnavailableState as UnavailableState,
  refusalReason,
  unavailableCopy,
  type UnavailableReason,
} from "@/components/FileViewer/FileUnavailableState";
import {
  SaveHostFileButton,
  ControlRefusedState,
  useRemoteFileContext,
  useRetryOnControl,
} from "@/components/FileViewer/hostFileActions";
import { saveHostFile, saveHostFileLabel } from "@/services/hostFileSave";
import { EmptyState } from "@/components/ui/EmptyState";
import { copyWithToast } from "@/lib/copyWithToast";
import { canPanelTakeFind } from "@/lib/findInPanel";
import { SVG_DRAW_ERROR, sanitizeSvgForPreview } from "@/lib/svg";
import { Skeleton, SkeletonBone, SkeletonHint, SkeletonText } from "@/components/ui/Skeleton";
import { isProseFilePath } from "@/components/FileViewer/isProseFile";
import { useDiffContent } from "@/panels/diff/useDiffContent";
import type { DiffSubject } from "@/panels/diff/diffContentCache";
import { useDohertyGate } from "@/hooks/useDeferredLoading";
import { usePreferencesStore } from "@/store/preferencesStore";
import { FolderListingView } from "./FolderListingView";
import { FileBrowserViewOptions } from "./FileBrowserViewOptions";
import type { CopyTreeMenuItemsProps } from "@/components/CopyTree/CopyTreeRecentsPanel";
import { FileBrowserHiddenStrip } from "./FileBrowserHiddenStrip";
import type {
  FileBrowserSortOrder,
  FileEntryLike,
  FolderListingRow,
  HiddenRowCounts,
} from "./fileBrowserTree";
import type { FolderListingStatus } from "./useFileBrowserTree";
import { filesClient } from "@/clients/filesClient";
import { isClientAppError } from "@/utils/clientAppError";
import { useFileEditor } from "@/registry/fileEditorRegistry";
import { useFileDocumentDraftText } from "@/store/fileDocumentStore";
import { useFileBrowserDraftReviewStore } from "@/store/fileBrowserDraftReviewStore";
import { usePluginRuntimeStore } from "@/store/pluginRuntimeStore";
import type { FileViewMode } from "@shared/types/panel";
import { logError } from "@/utils/logger";
import type { WorkingTreeFileChange } from "@/lib/workingTreeDiff";
import { FileBrowserChangeSummary } from "./FileBrowserChangeSummary";
import { FileContentContextMenu } from "@/components/FileViewer/FileContentContextMenu";
import type { FileRowMenuController } from "@/hooks/useFileRowMenuItems";
import { getFileTypeIcon } from "./fileTypeIcons";
import { basename, join } from "@shared/utils/path";
import { utf8ByteLength } from "@shared/utils/folderUpload";
import type { MarkdownFontSize } from "@/store/preferencesStore";

export interface FileBrowserViewerProps {
  /** A governed project/worktree identity for plugin-contributed editor views. */
  editorContext?: { projectId: string; worktreePath: string | null; isFocused: boolean };
  /** Owning panel's id, so a mode chosen in one panel stays in that panel. */
  panelId: string;
  /** Whether the owning panel has focus, so Cmd+F searches this viewer. */
  isFocused?: boolean;
  /** Absolute path of the selected file; null when nothing is selected. */
  filePath: string | null;
  /** Absolute worktree root — the containment root for reads and asset loads. */
  rootPath: string;
  /** File name, used for accessible labels. */
  fileName: string;
  /** Worktree-relative path shown in the toolbar's path pill. */
  relativePath: string | null;
  /**
   * Changes once per refresh cycle — a live worktree change tick or an explicit
   * Refresh. Re-reads the open file, so an agent rewriting it in place is
   * reflected instead of leaving stale bytes on screen.
   */
  revision: string;
  /**
   * What moved behind `revision`'s change-tick half, so a tick whose changed
   * directories cannot contain the open file skips the re-read. Absent (a
   * workspace root, a test) means every revision re-reads.
   */
  changeSignal?: FileChangeSignal;
  /**
   * Changes on a foreground refresh — pressing Refresh, or returning to this
   * project after it sat cached — never on an ambient worktree tick. The half
   * of `revision` the PDF frame can safely honour; media takes the narrower
   * `mediaReloadNonce` below. Typed `number` rather than `string | number` so
   * handing it the merged `revision` (which also carries the change tick) is a
   * compile error, not a silent regression to re-navigating the frame on every
   * background write.
   */
  surfaceRefreshNonce: number;
  /**
   * The media half of `surfaceRefreshNonce`, held back when the player on
   * screen is mid-playback (#12165). Split from it rather than gated inside it
   * so a stale playback flag can at worst skip a media re-fetch — never stall
   * the text re-read, the PDF re-navigation, or the reclassification that
   * brings a failed preview back.
   */
  mediaReloadNonce: number;
  /** Reports the media preview's play state up to the pane that owns the nonce above. */
  onMediaPlayingChange: (playing: boolean) => void;
  /** Runs the pane's manual refresh — re-reads the tree and the open file. */
  onRefresh: () => void;
  /** Whether that refresh is still draining; spins the Refresh icon. */
  isRefreshing: boolean;
  /** Collapses every expanded tree branch; disabled when none are open. */
  onCollapseAll: () => void;
  canCollapseAll: boolean;
  /** The tree root's Copy context submenu, shown in the options menu this toolbar hosts. */
  copyContext?: CopyTreeMenuItemsProps;
  /** Whether the tree sidebar is collapsed; drives the disclosure toggle's icon and state. */
  sidebarCollapsed: boolean;
  /** Opens/closes the tree sidebar. Owned by the pane, which persists the state. */
  onToggleSidebar: () => void;
  /**
   * id of the tree column the toggle discloses. Referenced by `aria-controls`
   * only while the column is mounted (open); the pane unmounts it when collapsed.
   */
  treeSidebarId: string;
  /**
   * The worktree's changed files, churn-sorted, with worktree-relative paths.
   * Drives what fills the pane when nothing is selected.
   *
   * Three states, and the empty array is not the same as null: `null` means no
   * git status is available (a workspace root has no worktree behind it, and a
   * snapshot may not have arrived yet), while `[]` is a positive statement that
   * the worktree is clean. Collapsing them would report an unknown worktree as
   * clean, which is the one thing this pane must not do.
   */
  changedFiles: readonly WorkingTreeFileChange[] | null;
  /** Untracked files git reported that `changedFiles` leaves out. */
  unlistedChangeCount?: number | undefined;
  /** Opens a file picked from the changed-files summary in this viewer. */
  onSelectChangedFile: (relativePath: string) => void;
  /**
   * Worktree-relative path of the selected *folder*, or null when the selection
   * is a file or nothing (#11620). Mutually exclusive with `filePath` — the
   * pane resolves the selection's kind once and hands over exactly one.
   */
  folderPath: string | null;
  /** Rows for `folderPath`'s contents; null when no folder is selected. */
  folderRows: FolderListingRow[] | null;
  /** Raw fetch state for `folderPath` — never anti-flicker gated (#10083). */
  folderStatus: FolderListingStatus;
  /** Whether the dotfile toggle is what's hiding this folder's entries. */
  folderHasHiddenDotfiles: boolean;
  /**
   * The selected folder's own hidden tally. Separate from `hiddenCounts`, which
   * describes the TREE: a folder can be listed here without being expanded in
   * the tree, and the tree's walk only descends through expanded branches, so
   * the two answer different questions about different row sets.
   */
  folderHiddenCounts: HiddenRowCounts;
  /** Turns the dotfile filter off; offered from the filtered-empty state. */
  onShowDotfiles: () => void;
  /**
   * Selecting an entry in the listing — a folder steps in, a file opens. The
   * listing's only click gesture; re-rooting and opening in a panel live in the
   * row's context menu and in the tree, which is why no activate/root callback
   * is threaded through here (see `FolderListingView`).
   */
  onSelectEntry: (path: string) => void;
  /** Menu items for a listing row's right-click menu — the tree's own callback. */
  rowContextMenu?: (row: FileEntryLike) => React.ReactNode;
  /** Menu items for a changed-files summary row (#13423). */
  changeContextMenu?: ((change: WorkingTreeFileChange) => React.ReactNode) | undefined;
  /**
   * The pane's shared file menu, for a right-click on the open file's content
   * (#13423). The renderer rather than a ready-made row callback: the content's
   * Open diff has to land on this viewer's own Diff mode, which only the viewer
   * can switch to.
   */
  renderFileMenuItems?: FileRowMenuController["renderItems"] | undefined;
  /** Absolute base the listing's relative paths hang off, for drags (#11576). */
  basePath: string;
  /** Current order for the tree and the listing; driven by the toolbar menu. */
  sort: FileBrowserSortOrder;
  onSortChange: (sort: FileBrowserSortOrder) => void;
  /**
   * The dotfile filter, handed down so the view-options menu this toolbar
   * renders while the tree is collapsed drives the same setting the tree
   * header's copy does. `onShowDotfiles` below stays separate: it is the
   * unconditional recovery an empty state offers, not a toggle.
   */
  hideDotfiles: boolean;
  onHideDotfilesChange: (hide: boolean) => void;
  hiddenCounts: HiddenRowCounts;
  /**
   * Worktree-relative path of a selected file that has since vanished from
   * disk — its parent was re-listed without it — or null. Mutually exclusive
   * with `filePath`, which resolves null for a path that no longer exists.
   */
  missingFilePath: string | null;
  /** Points the viewer at a folder's listing; the missing state's way out. */
  onShowFolder: (path: string) => void;
  /**
   * Closes whatever the viewer is showing — back to the listing the file was
   * opened from, or to the idle body (#13194). The pane decides which.
   */
  onCloseSelection: () => void;
  /**
   * Opens the file on show as its own persistent grid panel — the viewer's
   * route to what a tree row's Enter or double-click does, which the folder
   * listing's single-click contract can't offer. Absent (a workspace with no
   * resolvable root, a test) hides the control.
   */
  onOpenAsPanel?: (absolutePath: string) => void;
}

/** Toolbar sort menu entries, in menu order. */
/** Narrow a menu value back to a known key, falling back to the current one. */
/** Which external surface a toolbar action aims the current file at. */
// `default-app` is the PDF error state's way out (#12598): the OS default
// handler for the file's type, which is what `file.openInBrowser` opens.
type ExternalTarget = "reveal" | "editor" | "default-app";

const EXTERNAL_ACTIONS = {
  reveal: "file.showItemInFolder",
  editor: "file.openInEditor",
  "default-app": "file.openInBrowser",
} as const;

type ViewerState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "text"; content: string; byteLength: number | undefined }
  | { status: "html"; content: string; previewUrl: string | null }
  | { status: "svg"; markup: string | null }
  | { status: "image" }
  | { status: "video" }
  | { status: "audio" }
  | { status: "pdf" }
  | { status: "error"; reason: UnavailableReason; message: string };

/**
 * What the latest settled read of a file said about its size, for the viewers
 * that may show it (#17336): the bytes it loaded, or the size a too-large
 * refusal reported; null when it said nothing, or the text isn't UTF-8 (the
 * document read is strict). Kept with the file it describes, because `state`
 * still holds the previous file's read for the render that selects the next.
 */
interface SizeEvidence {
  filePath: string;
  rootPath: string;
  bytes: number | null;
}

// The toggle's segments, in toggle order. Rendered is offered for markdown and
// HTML, Diff for a file the worktree reports as changed, Edit for a file a
// plugin editor claims. Typed as `FileViewMode` locally — never widen
// `FileRenderMode`, which the document viewers read as "anything but source
// is rendered".
const MODE_LABELS: Record<FileViewMode, string> = {
  source: "Source",
  rendered: "Rendered",
  diff: "Diff",
  edit: "Edit",
};

// Kept out of the browser's chunk: it pulls react-diff-view, the tokenizer and
// the diff stylesheet, none of which reading a file needs. Same split as
// FilePane's.
const LazyDiffViewer = lazy(() =>
  import("@/components/Worktree/DiffViewer").then((m) => ({ default: m.DiffViewer }))
);

// A built-in viewer's host (#17336): the plugin view loader and the document
// controller stay out of the browser's chunk until a table is shown.
const LazyPluginFileEditorHost = lazy(() => import("@/panels/file/PluginFileEditorHost"));

// Shared by the fetch wait and the lazy-chunk wait so the two are
// indistinguishable on screen. `Skeleton` carries the 400ms anti-flicker gate.
function DiffLoadingSkeleton() {
  return (
    <div className="p-4 space-y-3">
      <Skeleton label="Loading diff">
        <SkeletonBone className="h-7 w-3/4" />
        <SkeletonText lines={8} />
      </Skeleton>
      {/* Sibling, never nested: the wrapper's aria-busy silences mutations
          inside its own subtree. */}
      <SkeletonHint />
    </div>
  );
}

/**
 * File viewer beside the tree, with optional plugin-contributed editing.
 *
 * Deliberately not a reuse of `FilePane`: that component renders its own
 * `ContentPanel` — header, controls, tabs — and nesting it inside the browser
 * panel would draw that chrome twice. What is shared is everything below the
 * chrome: the same leaf viewers, the same `files:read` path, the same error
 * copy, so a file looks identical in either surface.
 */
export function FileBrowserViewer({
  editorContext,
  panelId,
  isFocused = false,
  filePath,
  rootPath,
  fileName,
  relativePath,
  revision,
  changeSignal,
  surfaceRefreshNonce,
  mediaReloadNonce,
  onMediaPlayingChange,
  onRefresh,
  isRefreshing,
  onCollapseAll,
  canCollapseAll,
  copyContext,
  sidebarCollapsed,
  onToggleSidebar,
  treeSidebarId,
  changedFiles,
  unlistedChangeCount = 0,
  onSelectChangedFile,
  folderPath,
  folderRows,
  folderStatus,
  folderHasHiddenDotfiles,
  folderHiddenCounts,
  onShowDotfiles,
  onSelectEntry,
  rowContextMenu,
  changeContextMenu,
  renderFileMenuItems,
  basePath,
  sort,
  onSortChange,
  hideDotfiles,
  onHideDotfilesChange,
  hiddenCounts,
  missingFilePath,
  onShowFolder,
  onCloseSelection,
  onOpenAsPanel,
}: FileBrowserViewerProps) {
  const [state, setState] = useState<ViewerState>({ status: "idle" });
  const [sizeEvidence, setSizeEvidence] = useState<SizeEvidence | null>(null);
  // The reader's explicit Source/Rendered choice, `null` until they touch the
  // toggle. Untouched, each type opens on its own default, the one FilePane's
  // picker uses too (`defaultFileViewMode`, #12205). Once chosen the mode is
  // sticky and shared across both types, deliberately not reset on file change:
  // a reader paging through docs in source keeps source, mirroring FilePane
  // (whose per-panel mode also survives a file swap). A mode the open file can't honour falls back to
  // Source without being written back, so paging from a changed file in Diff to
  // a clean one and on to another changed file lands back in Diff.
  const [explicitRenderMode, setExplicitRenderMode] = useState<FileViewMode | null>(null);
  // "Review draft" (#17197): a request for this panel's open file reads as an
  // Edit choice from the first render it is seen in, so the draft's recovery
  // banner is what appears rather than a frame of the default mode, and the
  // effect below makes it the reader's own choice from then on. It waits for
  // the file to actually be on screen: a filter can hide the selection while
  // the pane still names it.
  const draftReview = useFileBrowserDraftReviewStore((store) => store.byPanelId[panelId]);
  const draftReviewSeq =
    draftReview !== undefined &&
    filePath !== null &&
    relativePath !== null &&
    draftReview.path === relativePath
      ? draftReview.seq
      : null;
  const chosenMode: FileViewMode | null = draftReviewSeq !== null ? "edit" : explicitRenderMode;
  useEffect(() => {
    if (draftReviewSeq === null) return;
    setExplicitRenderMode("edit");
    useFileBrowserDraftReviewStore.getState().settleReview(panelId, draftReviewSeq);
  }, [panelId, draftReviewSeq]);
  const isMarkdown = filePath !== null && isMarkdownFilePath(filePath);
  const isHtml = filePath !== null && isHtmlFilePath(filePath);
  const isRenderable = isMarkdown || isHtml;
  const editor = useFileEditor(filePath ?? undefined);
  const pluginKnown = usePluginRuntimeStore((state) =>
    editor ? state.pluginMetaById.has(editor.registration.pluginId) : false
  );
  const draftText = useFileDocumentDraftText(panelId);
  const wrapLines = usePreferencesStore((state) => state.markdownWrapLines);
  const setWrapLines = usePreferencesStore((state) => state.setMarkdownWrapLines);
  // The read's own byte count, not a re-encoding of the whole text: see FilePane.
  const contentBytes = useMemo(
    () => (state.status === "text" ? (state.byteLength ?? utf8ByteLength(state.content)) : null),
    [state]
  );
  // A viewer that ships with Daintree fills Rendered for a type the host can't
  // render itself (a CSV's table, #17336), on the file's size as the last read
  // saw it: the text it loaded, or the size a too-large refusal reported. The
  // browser offers built-in viewers only, inside a governed root, as it does
  // editors.
  const { pluginViewer, hasBuiltinViewer } = useFileViewerChoice({
    filePath: filePath ?? undefined,
    rootPath,
    enabled: !!editorContext && !isRenderable,
    fileBytes:
      sizeEvidence !== null &&
      sizeEvidence.filePath === filePath &&
      sizeEvidence.rootPath === rootPath
        ? sizeEvidence.bytes
        : null,
    builtinOnly: true,
  });
  const editable =
    !!editorContext &&
    !!editor &&
    pluginKnown &&
    (chosenMode === "edit" ||
      draftText !== null ||
      (contentBytes !== null && contentBytes <= editor.registration.maxBytes));
  // While another screen drives the project, only what is already open keeps
  // Edit (see useFileEditLock).
  const { lockedBy: editLockedBy, mayEdit } = useFileEditLock(
    editable && chosenMode === "edit",
    draftText !== null
  );
  const canEdit = editable && mayEdit;
  // The open file's git status, read off the same worktree-relative list the
  // summary renders — never `change.path`, which is absolute at runtime. The
  // first row wins when a path is listed twice (staged and unstaged), matching
  // FilePane's lookup. Undefined for a clean file, with no git status at all, or
  // once the file is no longer shown (a filter can hide it while the pane keeps
  // its relative path).
  const changeStatus =
    filePath !== null && relativePath !== null
      ? changedFiles?.find((change) => change.relativePath === relativePath)?.status
      : undefined;
  // The open file's own menu. Only for a file: the summary and the folder
  // listing that share this body give each row a menu of their own.
  const fileMenuItems =
    filePath !== null && relativePath !== null && renderFileMenuItems
      ? renderFileMenuItems(
          {
            absolutePath: filePath,
            relativePath,
            name: fileName,
            isDirectory: false,
            status: changeStatus ?? null,
          },
          {
            hasChanges: changeStatus !== undefined,
            onOpenDiff: () => setExplicitRenderMode("diff"),
            // This menu is on the file the viewer is already showing.
            showOpenFile: false,
          }
        )
      : null;
  // Reading controls only for content that can be read: a Markdown file that
  // failed as oversized has no rendered view to switch to.
  const readable = state.status !== "error";
  const availableModes: FileViewMode[] = [
    "source",
    ...((isRenderable && readable) || pluginViewer !== null ? (["rendered"] as const) : []),
    ...(changeStatus !== undefined ? (["diff"] as const) : []),
    ...(canEdit ? (["edit"] as const) : []),
  ];
  const requestedMode =
    chosenMode ??
    (filePath === null ? "source" : hasBuiltinViewer ? "rendered" : defaultFileViewMode(filePath));
  const renderMode: FileViewMode = availableModes.includes(requestedMode)
    ? requestedMode
    : "source";
  // A mode a plugin fills carries the plugin's name, as in the file panel.
  const renderOptions = availableModes.map((mode) => ({
    value: mode,
    label:
      mode === "rendered" && pluginViewer !== null
        ? `${MODE_LABELS[mode]} · ${pluginViewer.pluginName}`
        : MODE_LABELS[mode],
  }));
  // Only fetch while Diff is the live mode; a null subject also drops any
  // response still in flight from a mode the reader has since left.
  const diffSubject = useMemo<DiffSubject | null>(
    () =>
      renderMode === "diff" && relativePath !== null && changeStatus !== undefined
        ? {
            source: "working-tree",
            worktreePath: rootPath,
            filePath: relativePath,
            status: changeStatus,
          }
        : null,
    [renderMode, rootPath, relativePath, changeStatus]
  );
  const { content: diffContent, stale: diffStale, retry: retryDiff } = useDiffContent(diffSubject);
  // The browser's Refresh (toolbar, tree header, or returning to the project)
  // refetches the diff on screen, as it re-reads a file on screen. Only an
  // advance while the same diff stays up: entering Diff already fetches.
  const diffRefreshRef = useRef({ nonce: surfaceRefreshNonce, subject: diffSubject });
  useEffect(() => {
    const previous = diffRefreshRef.current;
    diffRefreshRef.current = { nonce: surfaceRefreshNonce, subject: diffSubject };
    if (
      diffSubject !== null &&
      previous.subject === diffSubject &&
      previous.nonce !== surfaceRefreshNonce
    ) {
      retryDiff();
    }
  }, [surfaceRefreshNonce, diffSubject, retryDiff]);
  // Shared with the diff panel and FilePane, so split/unified and wrap carry
  // across every surface that shows a diff. `null` wrap means auto: prose
  // wraps, code doesn't.
  const diffViewType = usePreferencesStore((state) => state.diffViewType);
  const diffWrapLines = usePreferencesStore((state) => state.diffWrapLines);
  const setDiffWrapLines = usePreferencesStore((state) => state.setDiffWrapLines);
  const diffFontSize = usePreferencesStore((state) => state.diffFontSize);
  const effectiveDiffWrapLines = diffWrapLines ?? (filePath !== null && isProseFilePath(filePath));
  const modeToggleRef = useRef<HTMLDivElement>(null);
  const previousMode = useRef(renderMode);
  // Set by the HTML fallback's View source button, which unmounts with the
  // view it leaves; ringed only when it was keyboard-activated.
  const sourceFocusRef = useRef<{ focusVisible: boolean } | null>(null);
  useEffect(() => {
    const sourceFocus = sourceFocusRef.current;
    sourceFocusRef.current = null;
    // Leaving Edit unmounts the editor, and Diff can vanish under the reader
    // when the file goes clean — either way focus can fall to the body, so
    // hand it back to the toggle.
    if (
      (previousMode.current === "edit" || previousMode.current === "diff" || sourceFocus) &&
      renderMode !== previousMode.current &&
      document.activeElement === document.body
    ) {
      // The toggle itself is gone when the file went clean and Diff was the
      // only mode beyond Source; the path pill names the file instead.
      const toggle = modeToggleRef.current;
      (
        toggle?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]') ??
        toggle?.querySelector<HTMLElement>("button") ??
        bodyRef.current?.parentElement?.querySelector<HTMLElement>("[data-toolbar-path]")
      )?.focus({ preventScroll: true, focusVisible: sourceFocus?.focusVisible });
    }
    previousMode.current = renderMode;
  }, [renderMode]);
  // Set when the folder listing was driven from the keyboard, so the row that
  // was just activated — and unmounted by its own activation — hands focus to
  // what replaced it instead of dropping it on the document body.
  const focusAfterNavigationRef = useRef(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const codeViewerRef = useRef<CodeViewerHandle>(null);
  const markdownViewerRef = useRef<MarkdownViewerHandle>(null);
  // Cmd+F opens the open file's find bar while this panel has focus, as it does
  // in the file panel: CodeMirror's in Source, the document's own in rendered
  // Markdown. Media, rendered HTML and Diff mount neither, so it does nothing
  // there. A modal over the panel keeps it out.
  useEffect(() => {
    if (!isFocused) return;
    const handleFindInPanel = () => {
      if (!canPanelTakeFind(bodyRef.current)) return;
      markdownViewerRef.current?.openSearch();
      codeViewerRef.current?.openSearch();
    };
    window.addEventListener("daintree:find-in-panel", handleFindInPanel);
    return () => window.removeEventListener("daintree:find-in-panel", handleFindInPanel);
  }, [isFocused]);
  const handleListingSelect = useCallback(
    (path: string, _isDirectory: boolean, viaKeyboard?: boolean) => {
      if (viaKeyboard) focusAfterNavigationRef.current = true;
      onSelectEntry(path);
    },
    [onSelectEntry]
  );
  useEffect(() => {
    if (!focusAfterNavigationRef.current) return;
    const body = bodyRef.current;
    if (!body) return;
    // A folder waits for its rows: the skeleton has nothing to focus, and
    // focusing the body first would strand the reader above the list.
    // A read that failed settles with no rows too; that one hands focus to the
    // path pill below rather than waiting for rows that will never come.
    if (folderPath !== null && folderRows == null && folderStatus !== "error") return;
    focusAfterNavigationRef.current = false;
    // The next listing's first row, or — for a file, or a state with no rows —
    // the toolbar's path pill, which names what just opened.
    const target =
      body.querySelector<HTMLElement>("[data-listing-row]") ??
      body.parentElement?.querySelector<HTMLElement>("[data-toolbar-path]");
    target?.focus({ preventScroll: true });
  }, [filePath, folderPath, folderRows, folderStatus, state.status]);
  const [changeTick, setChangeTick] = useState(0);
  useEffect(() => setChangeTick((value) => value + 1), [revision]);
  // The panel id rides a sentinel because this component is not remounted per
  // panel: a tab group renders one unkeyed GridPanel for whichever tab is
  // active, so switching between two file browsers reuses this instance —
  // `FileBrowserPane` guards its cursor the same way, and for the same reason.
  // Adjusting state during render is React's documented alternative to an
  // effect here: it re-renders before paint, so the new panel's first file is
  // never briefly shown in the old panel's mode. Without it a Rendered choice
  // made in one panel would decide how the next panel's first file opens, and
  // an HTML file there would land on the very preview it is meant not to.
  const [modeOwnerPanelId, setModeOwnerPanelId] = useState(panelId);
  if (modeOwnerPanelId !== panelId) {
    setModeOwnerPanelId(panelId);
    setExplicitRenderMode(null);
  }
  // The same app-level reading size the file panel shows, so a document is the
  // size the reader last chose in whichever surface they opened it (#12134).
  const markdownFontSize = usePreferencesStore((state) => state.markdownFontSize);
  const setMarkdownFontSize = usePreferencesStore((state) => state.setMarkdownFontSize);
  // Bumped so `HtmlViewer` re-navigates its sandboxed frame when an agent
  // rewrites the file underneath it — but only then, or on a foreground
  // refresh. The nonce is the frame's only src input, and most ticks are writes
  // to other files: bumping on every read would throw away the page's scroll
  // and in-page JS state for nothing. Same bargain as `FilePane`'s ambient
  // reads, including its cost: an unchanged entry file whose relative asset
  // was rewritten waits for Refresh.
  const [reloadNonce, setReloadNonce] = useState(0);
  // Which file the state on screen belongs to. A re-read triggered by a listing
  // change is for the same file, so it must not clear what is already rendered.
  const shownPathRef = useRef<string | null>(null);
  const shownRootRef = useRef<string | null>(null);
  const lastContentRef = useRef<string | null>(null);
  const lastSurfaceRefreshNonceRef = useRef(surfaceRefreshNonce);
  // Survives a read the next one cancelled, so a Refresh pressed mid-read
  // still re-navigates once the read that replaced it lands.
  const forceSurfaceReloadRef = useRef(false);
  // The file whose last read came back through its own realpath. Only such a
  // path can be matched against the directories the watcher names, so only it
  // may skip a tick. A failed read re-reads on every tick, which is what lets a
  // read that raced a half-written file recover without a Refresh.
  const [canonicalFilePath, setCanonicalFilePath] = useState<string | null>(null);
  const fileChangeCount = useFileChangeCount(
    revision,
    changeSignal,
    relativePath,
    canonicalFilePath !== null &&
      canonicalFilePath === filePath &&
      (state.status !== "error" || state.reason === "FILE_TOO_LARGE")
  );

  useEffect(() => {
    if (!filePath || !rootPath) {
      shownPathRef.current = null;
      setState({ status: "idle" });
      setSizeEvidence(null);
      return;
    }

    let cancelled = false;
    const isImage = isImageFilePath(filePath);
    const isSvg = isSvgFilePath(filePath);
    const isSameFile = shownPathRef.current === filePath;
    shownPathRef.current = filePath;
    // A size seen for an earlier selection says nothing about this read, even
    // for the same file met again after another, or through another root: it
    // may have grown since.
    if (!isSameFile) lastContentRef.current = null;
    if (!isSameFile || shownRootRef.current !== rootPath) setSizeEvidence(null);
    shownRootRef.current = rootPath;
    if (lastSurfaceRefreshNonceRef.current !== surfaceRefreshNonce) {
      forceSurfaceReloadRef.current = true;
      lastSurfaceRefreshNonceRef.current = surfaceRefreshNonce;
    }

    // Raster images never round-trip their bytes through IPC — the
    // `daintree-file://` protocol serves them straight to the <img>.
    if (isImage && !isSvg) {
      setState({ status: "image" });
      return;
    }

    // Videos stream from the same protocol into a <video> element; the text
    // path would reject them with a misleading size/binary error.
    if (isVideoFilePath(filePath)) {
      setState({ status: "video" });
      return;
    }

    // Audio takes the same protocol-to-blob route as video.
    if (isAudioFilePath(filePath)) {
      setState({ status: "audio" });
      return;
    }

    // PDFs are framed from `daintree-pdf://` into Chromium's built-in viewer;
    // the text path would reject them as a binary file.
    if (isPdfFilePath(filePath)) {
      setState({ status: "pdf" });
      return;
    }

    // Formats Chromium can't decode get a truthful "can't play" message
    // instead of falling through to the text path's size cap.
    if (isUnsupportedVideoFilePath(filePath)) {
      setState({
        status: "error",
        reason: "UNSUPPORTED_MEDIA",
        message: UNSUPPORTED_VIDEO_MESSAGE,
      });
      return;
    }

    if (isUnsupportedAudioFilePath(filePath)) {
      setState({
        status: "error",
        reason: "UNSUPPORTED_MEDIA",
        message: UNSUPPORTED_AUDIO_MESSAGE,
      });
      return;
    }

    // Only the initial read of a file shows a skeleton. A background re-read
    // after a worktree change keeps the current content on screen until the new
    // bytes arrive — on a busy worktree the tick fires often, and blanking the
    // pane (losing scroll position with it) every time would make the viewer
    // unusable.
    if (!isSameFile) setState({ status: "loading" });
    const wantsHtmlPreview = isHtmlFilePath(filePath);

    // A read being repeated can't vouch for the path it is about to re-answer.
    setCanonicalFilePath(null);
    void filesClient
      .read({ path: filePath, rootPath, ...(wantsHtmlPreview && { htmlPreview: true }) })
      .then((result) => {
        if (cancelled) return;
        const bytesChanged = lastContentRef.current !== result.content;
        lastContentRef.current = result.content;
        if (bytesChanged || forceSurfaceReloadRef.current) setReloadNonce((nonce) => nonce + 1);
        forceSurfaceReloadRef.current = false;
        setCanonicalFilePath(result.pathIsCanonical === true ? filePath : null);
        if (isSvg) {
          // Sanitized here, never handed to the viewer raw: `FileImagePreview`
          // documents that its input must already be safe. A rejected or
          // unparseable SVG shows why rather than a blank pane.
          const outcome = sanitizeSvgForPreview(result.content);
          if (!outcome.ok) {
            setState({ status: "error", reason: "SVG_REJECTED", message: outcome.error });
            return;
          }
          setState({ status: "svg", markup: outcome.svg });
          return;
        }
        if (wantsHtmlPreview) {
          setState({
            status: "html",
            content: result.content,
            previewUrl: result.htmlPreviewUrl ?? null,
          });
          return;
        }
        setSizeEvidence({
          filePath,
          rootPath,
          bytes:
            result.encoding === "invalid"
              ? null
              : (result.byteLength ?? utf8ByteLength(result.content)),
        });
        setState({ status: "text", content: result.content, byteLength: result.byteLength });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setSizeEvidence({ filePath, rootPath, bytes: refusedFileSize(error) });
        // Refused only for its size through its own canonical path: the
        // watcher's directories still scope its re-reads and the viewer's.
        if (refusedPathIsCanonical(error)) setCanonicalFilePath(filePath);
        if (isClientAppError(error)) {
          setState({ status: "error", reason: toFileReadErrorCode(error.code), message: "" });
          return;
        }
        logError("[fileBrowser] failed to read file", error);
        setState({ status: "error", reason: "READ_FAILED", message: "" });
      });

    return () => {
      cancelled = true;
    };
    // `fileChangeCount` is a dependency, not a value this effect reads: a
    // change tick that could have touched this file means it may have been
    // rewritten under the same path, which no other dependency would notice.
  }, [filePath, rootPath, fileChangeCount, surfaceRefreshNonce]);

  // Toolbar state — the external actions' pending/error tracking. Reset when the file changes: a failure banner for
  // a file no longer on screen would aim its Retry at the wrong path.
  const [externalError, setExternalError] = useState<{
    message: string;
    target: ExternalTarget;
  } | null>(null);
  // Tracked per target, not as one flag: revealing successfully says nothing
  // about a missing editor, so the two must not clear or spin for each other.
  const [pendingTargets, setPendingTargets] = useState<readonly ExternalTarget[]>([]);
  const externalGenerationRef = useRef(0);
  // Synchronous re-entry guard: state can't stop a double-click in one tick.
  const externalInFlightRef = useRef<Set<ExternalTarget>>(new Set());

  useEffect(() => {
    externalGenerationRef.current += 1;
    externalInFlightRef.current.clear();
    setExternalError(null);
    setPendingTargets([]);
  }, [filePath, folderPath]);

  // What the path pill names, absolute: the open file, else the listed folder,
  // else the file that vanished — the three things the pill can identify.
  const identityRelativePath = filePath
    ? (relativePath ?? fileName)
    : folderPath !== null
      ? folderPath
      : missingFilePath;
  const identityAbsolutePath =
    filePath ??
    (folderPath !== null
      ? join(basePath, folderPath)
      : missingFilePath !== null
        ? join(basePath, missingFilePath)
        : null);

  // Closing into the idle body unmounts the close button under the user's
  // focus; hand it to the tree toggle, the one control every layout keeps.
  // Closing back to a listing keeps the button mounted, so focus stays put.
  // Armed by the click and spent on the next subject change. A close the
  // dirty-document guard cancels leaves it armed, so it only acts when focus
  // was actually dropped to the body — never pulling focus off whatever an
  // unrelated later change handed it to.
  const sidebarToggleRef = useRef<HTMLDivElement>(null);
  const closeFocusPending = useRef(false);
  useEffect(() => {
    if (!closeFocusPending.current) return;
    closeFocusPending.current = false;
    const active = document.activeElement;
    if (identityAbsolutePath !== null || (active !== null && active !== document.body)) return;
    sidebarToggleRef.current?.querySelector("button")?.focus();
  }, [identityAbsolutePath]);
  const handleCloseSelection = () => {
    closeFocusPending.current = true;
    onCloseSelection();
  };

  const handleExternalAction = useCallback(
    // Resolves true once the action succeeded, so a remote window's reveal —
    // a host-path copy that changes nothing on screen — can confirm itself.
    async (target: ExternalTarget): Promise<boolean> => {
      if (!filePath) return false;
      if (externalInFlightRef.current.has(target)) return false;
      externalInFlightRef.current.add(target);
      const generation = externalGenerationRef.current;
      setPendingTargets((current) => (current.includes(target) ? current : [...current, target]));
      try {
        const result = await actionService.dispatch(
          EXTERNAL_ACTIONS[target],
          { path: filePath },
          { source: "user" }
        );
        // A stale result touches no banner, but a copy it made is still real.
        if (externalGenerationRef.current !== generation) return result.ok;
        if (result.ok) {
          setExternalError((current) => (current?.target === target ? null : current));
          return true;
        }
        logError(`[FileBrowserViewer] ${EXTERNAL_ACTIONS[target]} failed`, result.error);
        setExternalError({ message: result.error.message, target });
        return false;
      } finally {
        // Releasing in `finally` keeps a rejection from wedging the button for
        // good; the generation check leaves a reset's clean slate alone.
        if (externalGenerationRef.current === generation) {
          externalInFlightRef.current.delete(target);
          setPendingTargets((current) => current.filter((t) => t !== target));
        }
      }
    },
    [filePath]
  );

  const isErrorTargetPending =
    externalError !== null && pendingTargets.includes(externalError.target);
  // Below the Doherty threshold a spinner is just a flash; `disabled` still
  // blocks a double submit from the first millisecond.
  const showRetrySpinner = useDohertyGate(isErrorTargetPending);

  const reveal = useRevealCopy();
  const externalErrorCopy =
    externalError === null
      ? null
      : externalError.target === "reveal"
        ? {
            title: reveal.errorTitle,
            retry: reveal.retryAriaLabel,
            dismiss: "Dismiss file manager error",
          }
        : externalError.target === "default-app"
          ? {
              title: "Couldn't open in default app",
              retry: "Retry opening in default app",
              dismiss: "Dismiss default app error",
            }
          : {
              title: "Couldn't open in editor",
              retry: "Retry opening in editor",
              dismiss: "Dismiss editor error",
            };

  // Which external surface the toolbar's second action aims at, by type and
  // shared with FilePane.
  const openTarget = filePath === null ? "editor" : fileOpenTarget(filePath);
  const remoteFile = useRemoteFileContext();
  // A default app or browser here can't open a file on an ssh host, so a copy
  // saved here stands in for it (a WSL distro's files open from this PC as they are).
  const savesInstead = openTarget !== "editor" && remoteFile?.saveTarget != null;
  const openAction = savesInstead
    ? { label: saveHostFileLabel(), icon: Download }
    : FILE_OPEN_ACTION_COPY[openTarget];
  const runOpen = () => {
    if (savesInstead) {
      if (filePath) void saveHostFile(filePath);
      return;
    }
    void handleExternalAction(openTarget === "browser" ? "default-app" : openTarget);
  };
  // A preview the host refused to a watching window loads once this one has control.
  useRetryOnControl(state.status === "error" && state.reason === "DRIVEN_ELSEWHERE", onRefresh);

  const identityIcon: LucideIcon = filePath
    ? getFileTypeIcon(fileName).Icon
    : folderPath !== null
      ? Folder
      : FileX;
  // The worktree root lists under "" — name it by its folder, not as a blank pill.
  const identityLabel =
    identityRelativePath === "" ? basename(basePath) : (identityRelativePath ?? undefined);

  // One persistent toolbar with the tree toggle as its first control, rendered
  // whether or not a file is selected: the toggle is the sidebar's only home
  // once collapsed, and the empty state has no toolbar of its own. Keeping a
  // single Root (rather than one per branch) preserves the toggle's DOM node
  // and keyboard focus across selection changes. `aria-controls` names the tree
  // region only while it's mounted — omitted when collapsed to avoid a dangling
  // reference. A static "Toggle file tree" label per the toggle-label rule; the
  // icon swap and `aria-expanded` carry the open/closed state.
  //
  // `compactBelow` is where the secondary actions fold into "More actions" so
  // the path pill keeps room for a file name. A row carrying the mode toggle
  // folds earlier, because that control alone takes ~120px.
  // Reading controls only for content that can be read: a Markdown file that
  // failed as oversized has no source or rendered view for them to change.
  // A plugin's Edit mode stays, since it may open what the reader could not,
  // and so does Diff: the diff is fetched from git, not from the failed read,
  // and so does a viewer's Rendered, which reads the file itself.
  const showModeToggle = filePath !== null && availableModes.length > 1;
  return (
    <>
      <FileViewerToolbar.Root
        label="File viewer controls"
        compactBelow={showModeToggle ? COMPACT_BELOW_WITH_MODES : COMPACT_BELOW}
      >
        <div ref={sidebarToggleRef} className="contents">
          <FileViewerToolbar.IconButton
            label="Toggle file tree"
            expanded={!sidebarCollapsed}
            controls={sidebarCollapsed ? undefined : treeSidebarId}
            sidebarToggle
            onClick={onToggleSidebar}
            data-testid="file-browser-sidebar-toggle"
          >
            {sidebarCollapsed ? (
              <PanelLeftOpen className={TOOLBAR_ICON_CLASS} />
            ) : (
              <PanelLeftClose className={TOOLBAR_ICON_CLASS} />
            )}
          </FileViewerToolbar.IconButton>
        </div>
        {showModeToggle && (
          <div ref={modeToggleRef} className="contents">
            <FileViewerToolbar.ModeControl<FileViewMode>
              options={renderOptions}
              value={renderMode}
              onChange={setExplicitRenderMode}
            />
          </div>
        )}
        {/* Identity for every subject the viewer can have — a file, a listed
            folder, or a file that has just been deleted — so the row always
            says what the body below it is about. */}
        {identityAbsolutePath !== null && (
          <FileViewerToolbar.Path
            path={identityLabel}
            icon={identityIcon}
            copyLabel={filePath || missingFilePath !== null ? "Copy file path" : "Copy folder path"}
            copyText={identityAbsolutePath}
          />
        )}
        {/* The right-aligned group, following whatever the viewer is showing:
            a list is sorted, a file gets its own actions, and Refresh appears
            only while the tree header that normally owns it is collapsed away.
            Sort and Refresh both sit outside the `filePath` gate that wraps the
            block above — each has a job in the no-selection layouts too. */}
        <FileViewerToolbar.Actions>
          {/* Everything that changes what the tree shows lives in one menu now
              (sort AND the dotfile filter), and it is owned by whichever column
              is rendering the tree's chrome. This copy appears only while the
              tree column is collapsed away, exactly like the Refresh below it,
              so there is precisely one view-options control in every layout.

              The old gate here was `!filePath`, which was wrong in a way the
              pixels made obvious: sort governs the TREE — `flattenTree` sorts
              every level — so opening a file, or collapsing the viewer, removed
              the only control for a setting that was still reordering the rows
              on screen. It also sat above "Changed files", a churn-sorted list
              it never governed at all, so the menu's own checkmarks contradicted
              the order underneath it. */}
          {sidebarCollapsed && (
            <FileBrowserViewOptions
              sort={sort}
              onSortChange={onSortChange}
              hideDotfiles={hideDotfiles}
              onHideDotfilesChange={onHideDotfilesChange}
              hiddenCounts={hiddenCounts}
              onRefresh={onRefresh}
              isRefreshing={isRefreshing}
              onCollapseAll={onCollapseAll}
              canCollapseAll={canCollapseAll}
              copyContext={copyContext}
              data-testid="file-browser-view-options"
            />
          )}
          {filePath && (
            <FileActions
              filePath={filePath}
              contents={state.status === "text" || state.status === "html" ? state.content : null}
              textSize={
                readable && isMarkdown && renderMode === "rendered"
                  ? { value: markdownFontSize, onValueChange: setMarkdownFontSize }
                  : null
              }
              wrap={
                // Diff mode's own wrap, on the shared `diffWrapLines` — not the
                // markdown one, which only ever applied to Source view.
                renderMode === "diff"
                  ? { value: effectiveDiffWrapLines, onValueChange: setDiffWrapLines }
                  : // Edit honours the same preference (the editor is handed
                    // `wrapLines` below), so it carries the same toggle.
                    renderMode === "edit" || (readable && isMarkdown && renderMode === "source")
                    ? { value: wrapLines, onValueChange: setWrapLines }
                    : null
              }
              reveal={reveal}
              onReveal={() => handleExternalAction("reveal")}
              openLabel={openAction.label}
              openIcon={openAction.icon}
              onOpen={runOpen}
              onOpenAsPanel={onOpenAsPanel ? () => onOpenAsPanel(filePath) : undefined}
            />
          )}
          {/* Outside `FileActions` so it never folds into "More actions": it
              is the only way back to the changed-files summary (#13194). */}
          {identityAbsolutePath !== null && (
            <FileViewerToolbar.IconButton
              label={folderPath !== null ? "Close folder" : "Close file"}
              onClick={handleCloseSelection}
              data-testid="file-browser-close-file"
            >
              <X className={TOOLBAR_ICON_CLASS} />
            </FileViewerToolbar.IconButton>
          )}
        </FileViewerToolbar.Actions>
      </FileViewerToolbar.Root>
      {filePath &&
        editorContext &&
        editLockedBy === null &&
        renderMode !== "edit" &&
        state.status === "text" && (
          <FileEditorBanner
            key={`${panelId}:${filePath}`}
            filePath={filePath}
            contentBytes={contentBytes ?? 0}
            onEdit={() => setExplicitRenderMode("edit")}
          />
        )}
      {filePath && renderMode === "diff" && diffStale && diffContent !== undefined && (
        <InlineStatusBanner
          severity="info"
          icon={FileDiff}
          title="File changed since this diff loaded"
          role="status"
          ariaLive="polite"
          action={{ id: "refresh-diff", label: "Refresh", icon: RefreshCw, onClick: retryDiff }}
        />
      )}
      {filePath && externalError && externalErrorCopy && (
        <InlineStatusBanner
          icon={XCircle}
          severity="error"
          title={externalErrorCopy.title}
          description={externalError.message}
          action={{
            id: "retry-external-action",
            label: "Retry",
            icon: RefreshCw,
            variant: "dangerFilled",
            loading: showRetrySpinner,
            disabled: isErrorTargetPending,
            // A retried copy confirms like the first attempt would have; the
            // banner it came from unmounts on success.
            onClick: () =>
              externalError.target === "reveal"
                ? runTransientReveal(reveal, () => handleExternalAction("reveal"))
                : void handleExternalAction(externalError.target),
            ariaLabel: externalErrorCopy.retry,
          }}
          onClose={() => setExternalError(null)}
          closeAriaLabel={externalErrorCopy.dismiss}
        />
      )}
      <FileContentContextMenu items={fileMenuItems}>
        <div ref={bodyRef} className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {/* A selected folder outranks the idle body: the changed-files summary
            answers "nothing is selected", and a folder selection is a
            selection (#11620). */}
          {filePath
            ? renderBody()
            : missingFilePath !== null
              ? renderMissingBody(missingFilePath)
              : folderPath !== null
                ? renderFolderBody()
                : renderIdleBody()}
        </div>
      </FileContentContextMenu>
    </>
  );

  /**
   * What fills the pane with nothing selected. The browser is opened to answer
   * "what did the agent just change in here", so on a dirty worktree that answer
   * is the body — not a placeholder apologising for the absence of one.
   */
  function renderIdleBody() {
    if (changedFiles !== null && changedFiles.length > 0) {
      return (
        <FileBrowserChangeSummary
          // Another worktree is another list: its scroll, cursor and held rows
          // must not carry over.
          key={basePath}
          changes={changedFiles}
          unlistedCount={unlistedChangeCount}
          onSelect={onSelectChangedFile}
          changeContextMenu={changeContextMenu}
        />
      );
    }

    // flex-1 + min-h-0, not h-full: below the now-persistent toolbar a
    // 100%-height body would overflow the viewer column.
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        {changedFiles === null ? (
          <EmptyState
            variant="zero-data"
            scale="canvas"
            icon={<FileText className="h-6 w-6" />}
            title="Pick a file to read"
            description="Choose one in the tree and it opens here."
            className="w-full"
          />
        ) : (
          // A clean worktree is a finished state, not an empty one: the
          // `user-cleared` variant stays quiet and takes no action, since there
          // is nothing here the user failed to do.
          <EmptyState
            variant="user-cleared"
            scale="canvas"
            icon={<CircleCheck className="h-6 w-6" />}
            title="Worktree is clean"
            className="w-full"
          />
        )}
      </div>
    );
  }

  /**
   * The open file was deleted. Said plainly, in place, under the file's own
   * name in the toolbar — the alternative this replaced was the viewer quietly
   * swapping to the changed-files summary, which reads as the file never having
   * been open. The way out is the folder it lived in; a file at the root, which
   * has no folder row to show, gets Refresh in case it comes back.
   */
  function renderMissingBody(path: string) {
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    return (
      <UnavailableState
        data-testid="file-browser-unavailable"
        icon={FileX}
        title="This file was deleted"
        description={`${basename(path)} is no longer on disk.`}
        action={
          parent !== "" ? (
            <Button variant="subtle" size="sm" onClick={() => onShowFolder(parent)}>
              <Folder />
              Show folder
            </Button>
          ) : (
            <Button variant="subtle" size="sm" onClick={onRefresh}>
              <RefreshCw />
              Refresh
            </Button>
          )
        }
      />
    );
  }

  /**
   * The folder-selected state (#11620) — what a selected folder shows instead
   * of the same "Pick a file to read" a bare panel shows.
   *
   * Branches on `folderStatus`, the raw fetch state, never on a Doherty-gated
   * flag: a gated boolean is false both before the gate opens and after the
   * data arrives, so branching on it renders "this folder is empty" for the
   * first 400ms of every load. The gate below decides only whether the skeleton
   * paints during a pending window — under 400ms this renders nothing at all,
   * which is the point.
   */
  function renderFolderBody() {
    if (folderPath === null) return null;
    const folderName = folderPath.split("/").pop() ?? folderPath;

    if (folderStatus === "error") {
      return (
        <UnavailableState
          data-testid="file-browser-unavailable"
          icon={FolderTree}
          title="Can't show this folder"
          description="It couldn't be read. It may have been moved or deleted."
          action={
            <Button variant="outline" size="sm" onClick={onRefresh}>
              <RefreshCw />
              Retry
            </Button>
          }
        />
      );
    }

    // `== null`, so an absent value is treated the same as an explicit null:
    // "no rows yet" is the honest reading either way, and reaching `.length`
    // on it below would throw rather than degrade.
    if (folderStatus === "pending" || folderRows == null) {
      return (
        // Predictable shape (a column of rows), so a skeleton rather than a
        // spinner — and `Skeleton` carries the 400ms gate itself, so a listing
        // already in the cache shows nothing before the rows appear.
        <div className="p-3">
          <Skeleton label="Loading folder">
            <SkeletonText lines={10} />
          </Skeleton>
        </div>
      );
    }

    if (folderRows.length === 0) {
      // "Filtered" only when turning the dotfile toggle off would actually
      // reveal something here — otherwise the folder is genuinely empty, and
      // offering a control that changes nothing would be a dead end.
      const canRevealDotfiles = folderHasHiddenDotfiles;
      return (
        <div className="flex min-h-0 flex-1 items-center justify-center p-6">
          <EmptyState
            variant={canRevealDotfiles ? "filtered-empty" : "zero-data"}
            scale="canvas"
            className="w-full"
            {...(canRevealDotfiles ? {} : { icon: <FolderTree className="h-6 w-6" /> })}
            title={
              canRevealDotfiles
                ? "Dotfiles are hidden here"
                : folderHiddenCounts.alwaysHidden > 0
                  ? "Everything here is on the always-hidden list"
                  : "Add a file to this folder"
            }
            {...(canRevealDotfiles || folderHiddenCounts.alwaysHidden > 0
              ? {}
              : { description: "It'll show up here." })}
            action={
              canRevealDotfiles ? (
                <Button variant="subtle" size="sm" onClick={onShowDotfiles}>
                  Show dotfiles
                </Button>
              ) : undefined
            }
          />
        </div>
      );
    }

    return (
      <>
        <FolderListingView
          rows={folderRows}
          onSelect={handleListingSelect}
          {...(rowContextMenu ? { rowContextMenu } : {})}
          basePath={basePath}
          label={`Contents of ${folderName}`}
        />
        {/* The same disclosure the tree gets, for the same reason. A listing
            showing `visible.ts` while silently dropping `.env` reads as a
            complete folder, and this surface is reachable with the tree column
            collapsed entirely — so the tree's own strip is not on screen to
            cover it. Keyed on this folder's tally rather than the tree's: a
            folder can be listed here without being expanded in the tree, and
            the tree's walk only descends through expanded branches. */}
        <FileBrowserHiddenStrip counts={folderHiddenCounts} onShowDotfiles={onShowDotfiles} />
      </>
    );
  }

  function renderBody() {
    // Narrows `filePath` for this closure — the caller only reaches here through
    // the truthy `filePath` branch above, but that narrowing doesn't flow into a
    // nested function.
    if (!filePath) return null;
    // Ahead of every load-state branch: the diff comes from git, so a file
    // whose read failed or never loads as text still has one to show.
    if (renderMode === "diff") {
      return (
        <div
          data-testid="file-browser-diff"
          className="h-full min-h-0 overflow-auto diff-scroll-root"
          style={diffFontStyle(diffFontSize)}
        >
          <Suspense fallback={<DiffLoadingSkeleton />}>
            {diffContent === undefined ? (
              <DiffLoadingSkeleton />
            ) : (
              <LazyDiffViewer
                diff={diffContent}
                viewType={diffViewType}
                rootPath={rootPath}
                wrapLines={effectiveDiffWrapLines}
                onRetry={retryDiff}
              />
            )}
          </Suspense>
        </div>
      );
    }
    if (renderMode === "rendered" && pluginViewer !== null && editorContext) {
      return (
        <div className="flex h-full min-h-0 flex-col">
          <Suspense
            fallback={
              <div className="p-4">
                <Skeleton label="Loading viewer">
                  <SkeletonText lines={10} />
                </Skeleton>
              </div>
            }
          >
            <LazyPluginFileEditorHost
              // Every input the host captures at mount: a tab group reuses this
              // viewer for another panel, which must not keep this one's document.
              key={`${panelId}\u0000${editorContext.projectId}\u0000${pluginViewer.choiceId}\u0000${rootPath}\u0000${filePath}`}
              panelId={panelId}
              projectId={editorContext.projectId}
              filePath={filePath}
              fileName={fileName}
              rootPath={rootPath}
              candidate={pluginViewer}
              // Only a write that could have touched the file, or a foreground
              // refresh, re-checks it: a viewer has no draft to protect. The
              // refresh rides on its own signal, since a scoped count can
              // skip the revision a Refresh shares with an unrelated tick.
              changeTick={fileChangeCount}
              refreshEpoch={surfaceRefreshNonce}
            />
          </Suspense>
        </div>
      );
    }
    if (renderMode === "edit") {
      if (!canEdit || !editor || !editorContext) return null;
      return (
        <div className="h-full min-h-0 overflow-auto">
          <Suspense
            fallback={
              <div className="p-4">
                <Skeleton label="Loading editor">
                  <SkeletonText lines={10} />
                </Skeleton>
              </div>
            }
          >
            <editor.Component
              key={`${panelId}:${filePath}`}
              panelId={panelId}
              filePath={filePath}
              fileName={fileName}
              rootPath={rootPath}
              worktreePath={editorContext.worktreePath}
              projectId={editorContext.projectId}
              wrapLines={wrapLines}
              isFocused={editorContext.isFocused}
              changeTick={changeTick}
              onOpenExternalEditor={() => void handleExternalAction("editor")}
            />
          </Suspense>
        </div>
      );
    }
    switch (state.status) {
      case "idle":
      case "loading":
        return (
          // Predictable shape, so a skeleton rather than a spinner. `Skeleton`
          // carries the 400ms anti-flicker gate, so a fast local read shows
          // nothing at all.
          <div className="p-4">
            <Skeleton label="Loading file">
              <SkeletonBone className="h-6 w-1/2" />
              <SkeletonText lines={10} />
            </Skeleton>
          </div>
        );

      case "error": {
        if (state.reason === "DRIVEN_ELSEWHERE") {
          return (
            <ControlRefusedState
              icon={getFileTypeIcon(fileName).Icon}
              what="The file"
              data-testid="file-browser-unavailable"
            />
          );
        }
        const copy = unavailableCopy(
          state.reason,
          state.message,
          remoteFile,
          availableModes.includes("rendered") ? (pluginViewer?.pluginName ?? null) : null
        );
        const wayOut =
          copy.action === "rendered" ? (
            <Button
              variant="subtle"
              size="sm"
              onClick={(event) => {
                // The button unmounts with the state it leaves; hand focus to
                // the toggle, as HTML's View source does.
                sourceFocusRef.current = { focusVisible: event.detail === 0 };
                setExplicitRenderMode("rendered");
              }}
            >
              Show in Rendered
            </Button>
          ) : copy.action === "save" ? (
            <SaveHostFileButton hostPath={filePath} />
          ) : copy.action === "open" ? (
            <Button variant="subtle" size="sm" onClick={runOpen}>
              <openAction.icon />
              {openAction.label}
            </Button>
          ) : copy.action === "reveal" ? (
            <RevealActionButton
              reveal={reveal}
              path={filePath}
              onReveal={() => handleExternalAction("reveal")}
              variant="subtle"
            />
          ) : copy.action === "retry" ? (
            <Button variant="outline" size="sm" onClick={onRefresh}>
              <RefreshCw />
              Retry
            </Button>
          ) : undefined;
        // A rejected SVG is often one caught mid-write by an agent, which a
        // second read fixes once the write lands.
        const action =
          state.reason === "SVG_REJECTED" && wayOut !== undefined ? (
            <div className="flex flex-wrap items-center justify-center gap-2">
              {wayOut}
              <Button variant="outline" size="sm" onClick={onRefresh}>
                <RefreshCw />
                Retry
              </Button>
            </div>
          ) : (
            wayOut
          );
        return (
          <UnavailableState
            data-testid="file-browser-unavailable"
            icon={getFileTypeIcon(fileName).Icon}
            title={copy.title}
            description={copy.description}
            action={action}
          />
        );
      }

      case "image":
        return (
          // `cacheBust` rather than a new `key`: the protocol URL is otherwise
          // stable, so Chromium has no reason to refetch a rewritten image — but
          // remounting to force it would throw away the user's zoom and pan
          // mid-inspection. Changing the src reloads the bytes in place.
          <ZoomableImage
            filePath={filePath}
            rootPath={rootPath}
            alt={fileName}
            cacheBust={revision}
            onError={(error) =>
              setState({
                status: "error",
                reason: refusalReason(error) ?? "IMAGE_FAILED",
                message: "",
              })
            }
          />
        );

      case "svg":
        return (
          <div className={MEDIA_STAGE_CLASS}>
            <FileImagePreview
              filePath={filePath}
              rootPath={rootPath}
              alt={fileName}
              sanitizedSvg={state.markup}
              onError={(error) =>
                setState({
                  status: "error",
                  reason: "SVG_REJECTED",
                  message: error?.title ?? SVG_DRAW_ERROR,
                })
              }
              maxHeightClassName="max-h-full"
            />
          </div>
        );

      case "video":
        return (
          <div className={MEDIA_STAGE_CLASS}>
            {/* Reloaded on `mediaReloadNonce`, never on `revision`: that ticks
                on every worktree write, and re-fetching would reset playback
                whenever an agent touches any file. Only a foreground refresh
                outranks continuity — pressing Refresh (#11586), or coming back
                to this project while nothing is playing (#11588, #12165) — so
                only those pull the rewritten bytes. */}
            <FileVideoPreview
              filePath={filePath}
              rootPath={rootPath}
              label={fileName}
              reloadKey={mediaReloadNonce}
              onPlayingChange={onMediaPlayingChange}
              onError={(error) =>
                setState({
                  status: "error",
                  reason:
                    refusalReason(error) ??
                    (error?.code === "FILE_TOO_LARGE" ? "FILE_TOO_LARGE" : "MEDIA_FAILED"),
                  message: error?.title ?? "This video couldn't be played",
                })
              }
              maxHeightClassName="max-h-full"
            />
          </div>
        );

      case "audio":
        return (
          <div className={MEDIA_STAGE_CLASS}>
            {/* Same split as video above: a worktree write elsewhere must not
                restart the track someone is listening to, while Refresh
                still re-fetches it on demand. */}
            <FileAudioPreview
              filePath={filePath}
              rootPath={rootPath}
              label={fileName}
              reloadKey={mediaReloadNonce}
              onPlayingChange={onMediaPlayingChange}
              onError={(error) =>
                setState({
                  status: "error",
                  reason:
                    refusalReason(error) ??
                    (error?.code === "FILE_TOO_LARGE" ? "FILE_TOO_LARGE" : "MEDIA_FAILED"),
                  message: error?.title ?? "This audio file couldn't be played",
                })
              }
            />
          </div>
        );

      case "pdf":
        return (
          // Same split as the video case: re-navigating the frame on every
          // worktree write would throw away the reader's page and zoom, so only
          // an explicit Refresh moves the key.
          <FilePdfPreview
            filePath={filePath}
            rootPath={rootPath}
            label={fileName}
            reloadKey={surfaceRefreshNonce}
            onError={(error) =>
              setState({
                status: "error",
                reason:
                  refusalReason(error) ??
                  (error.code === "FILE_TOO_LARGE" ? "FILE_TOO_LARGE" : "PDF_FAILED"),
                message: error.title,
              })
            }
          />
        );

      case "html":
        // Source is the same CodeViewer the non-markdown text branch uses, off
        // content the preview read already returned — switching modes never
        // costs a second read. A null previewUrl still renders HtmlViewer in
        // rendered mode rather than silently showing source: its empty state
        // says why and offers Source itself.
        if (renderMode === "source") {
          return (
            <CodeViewer
              ref={codeViewerRef}
              content={state.content}
              filePath={filePath}
              className="h-full"
            />
          );
        }
        return (
          <HtmlViewer
            previewUrl={state.previewUrl}
            reloadNonce={reloadNonce}
            title={fileName}
            onShowSource={(event) => {
              sourceFocusRef.current = { focusVisible: event.detail === 0 };
              setExplicitRenderMode("source");
            }}
          />
        );

      case "text":
        if (!isMarkdown) {
          return (
            <CodeViewer
              ref={codeViewerRef}
              content={state.content}
              filePath={filePath}
              className="h-full"
            />
          );
        }
        // Source mode was never part of #11441: CodeViewer's root is already a
        // scrollport, and at pane height it owns BOTH axes, so its horizontal
        // scrollbar stays pinned to the bottom of the visible pane. Letting it
        // grow to content height instead would hand the vertical axis to an
        // outer wrapper and strand the horizontal scrollbar below the fold —
        // lines here don't wrap (CodeViewer defaults `wrapLines` to false).
        // `min-h-0` only replaces MarkdownViewer's min-h-[300px] floor, which
        // used to overflow a preview shorter than 300px.
        if (renderMode === "source") {
          return (
            <MarkdownViewer
              ref={markdownViewerRef}
              content={state.content}
              filePath={filePath}
              rootPath={rootPath}
              viewMode={renderMode}
              wrapLines={wrapLines}
              className="h-full min-h-0"
            />
          );
        }
        return (
          // Rendered markdown is the bug: MarkdownDocument's root carries no
          // overflow class by design, and the viewer column above only clips,
          // so anything past the first screenful was unreachable (#11441).
          // Same local-wrapper idiom as the svg/video/audio branches.
          <div data-testid="file-browser-markdown-scroll" className="h-full w-full overflow-auto">
            {/* min-h-full, never h-full: a floor lets a tall document grow past
                the wrapper and scroll it, while a short one still fills the
                preview. h-full would clamp it and silently restore the bug. */}
            {/* `cacheBust` rather than a new `key`, for the same reason as the
                image branch above: remounting would throw away the reader's
                scroll position, while changing the image srcs reloads the
                bytes in place. Unlike video/audio/pdf there is no playback to
                interrupt (#11587). */}
            <MarkdownViewer
              ref={markdownViewerRef}
              content={draftText ?? state.content}
              filePath={filePath}
              rootPath={rootPath}
              viewMode={renderMode}
              fontSize={markdownFontSize}
              cacheBust={revision}
              className="min-h-full"
            />
          </div>
        );
    }
  }
}

/**
 * One stage for every preview kind the viewer centres: the preview sits in the
 * middle of the space the column gives it, the way the raster image and every
 * unavailable state already do. Top-anchored media left a video or an audio bar
 * pinned under the toolbar with the rest of the column empty, and the subject
 * moved every time the file type changed.
 */
const MEDIA_STAGE_CLASS = "flex h-full w-full items-center justify-center overflow-auto";

/** Row widths under which the secondary actions fold into "More actions". */
const COMPACT_BELOW = 360;
const COMPACT_BELOW_WITH_MODES = 560;

/**
 * The file's own actions, laid out as buttons at width and folded into one
 * "More actions" menu once the row is compact — so at a narrow width the path
 * pill keeps its file name instead of giving it up to a row of icons. A
 * component rather than inline JSX because the compact flag comes from the
 * toolbar's context, which is only readable inside `Root`.
 */
function FileActions({
  filePath,
  contents,
  textSize,
  wrap,
  reveal,
  onReveal,
  openLabel,
  openIcon: OpenIcon,
  onOpen,
  onOpenAsPanel,
}: {
  filePath: string;
  contents: string | null;
  textSize: { value: MarkdownFontSize; onValueChange: (value: MarkdownFontSize) => void } | null;
  wrap: { value: boolean; onValueChange: (value: boolean) => void } | null;
  reveal: RevealCopy;
  /** Resolves true once the reveal succeeded; the viewer reports a failure. */
  onReveal: () => Promise<boolean>;
  openLabel: string;
  openIcon: LucideIcon;
  onOpen: () => void;
  onOpenAsPanel: (() => void) | undefined;
}) {
  const compact = useFileViewerToolbarCompact();

  if (compact) {
    return (
      <FileViewerToolbar.MoreActions data-testid="file-browser-more-actions">
        {textSize && (
          <>
            <MarkdownTextSizeMenuItems
              value={textSize.value}
              onValueChange={textSize.onValueChange}
            />
            <DropdownMenuSeparator />
          </>
        )}
        {wrap && (
          <>
            <DropdownMenuCheckboxItem
              checked={wrap.value}
              onCheckedChange={(checked) => wrap.onValueChange(checked)}
            >
              Wrap long lines
            </DropdownMenuCheckboxItem>
            <DropdownMenuSeparator />
          </>
        )}
        {onOpenAsPanel && (
          <DropdownMenuItem onSelect={onOpenAsPanel}>
            <PanelTop className="mr-2 h-3.5 w-3.5" aria-hidden="true" data-menu-icon />
            Open as panel
          </DropdownMenuItem>
        )}
        {contents !== null && (
          <DropdownMenuItem onSelect={() => copyWithToast("File contents", contents)}>
            <Copy className="mr-2 h-3.5 w-3.5" aria-hidden="true" data-menu-icon />
            Copy file contents
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={() => runTransientReveal(reveal, onReveal)}>
          <reveal.icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" data-menu-icon />
          {reveal.label}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onOpen}>
          <OpenIcon className="mr-2 h-3.5 w-3.5" aria-hidden="true" data-menu-icon />
          {openLabel}
        </DropdownMenuItem>
      </FileViewerToolbar.MoreActions>
    );
  }

  return (
    <>
      {/* Rendered markdown only: source is CodeMirror, which this scale does
          not reach, and every other preview kind has no prose to tune. Sits
          ahead of the file actions so the controls that change what you are
          looking at stay left of the ones that leave. */}
      {textSize && (
        <MarkdownTextSizeControl
          value={textSize.value}
          onValueChange={textSize.onValueChange}
          data-testid="file-browser-text-size"
        />
      )}
      {/* Source markdown's own reading control, the mirror of text size above —
          the same toggle, on the same preference, as the file panel's. */}
      {wrap && (
        <FileViewerToolbar.IconButton
          label="Wrap long lines"
          pressed={wrap.value}
          onClick={() => wrap.onValueChange(!wrap.value)}
        >
          <WrapText className={TOOLBAR_ICON_CLASS} />
        </FileViewerToolbar.IconButton>
      )}
      {/* Ahead of the copy/reveal/open suffix, which stays identical to FilePane's;
          this is the one control here that has no FilePane counterpart, because
          a panel is already what FilePane is. */}
      {onOpenAsPanel && (
        <FileViewerToolbar.IconButton label="Open as panel" onClick={onOpenAsPanel}>
          <PanelTop className={TOOLBAR_ICON_CLASS} />
        </FileViewerToolbar.IconButton>
      )}
      {/* Same control, same order as FilePane's action group. Raw text only:
          `svg` keeps sanitized markup rather than the source it was built
          from, and every media/error state carries none at all. */}
      <FileViewerToolbar.CopyContentsButton key={filePath} contents={contents} />
      <FileViewerToolbar.RevealButton reveal={reveal} path={filePath} onReveal={onReveal} />
      <FileViewerToolbar.IconButton label={openLabel} onClick={onOpen}>
        <OpenIcon className={TOOLBAR_ICON_CLASS} />
      </FileViewerToolbar.IconButton>
    </>
  );
}
