import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type React from "react";
import { Virtuoso, type ItemProps, type ListProps, type VirtuosoHandle } from "react-virtuoso";
import { cn } from "@/lib/utils";
import { pluralize } from "@/lib/pluralize";
import { useRovingRows, type UseRovingRowsResult } from "@/hooks/useRovingRows";
import { DiffStat } from "@/components/ui/DiffStat";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { PathTail } from "@/components/ui/PathTail";
import { getGitStatusPresentation } from "@/lib/gitStatusPresentation";
import { getWorkingTreeChangeKey, type WorkingTreeFileChange } from "@/lib/workingTreeDiff";
import { PALETTE_ROW_FOCUS_CLASS, ROW_MENU_TARGET_CLASS } from "@/components/ui/paletteRowStyles";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/components/ui/context-menu";
import { isFocusStranded } from "@/components/ui/overlay-focus-restore";
import { armTooltipFocusSuppression } from "@/lib/tooltipFocusSuppression";
import {
  isFileRowMenuKey,
  openFileRowMenuFromKeyboard,
  stopFileRowMenuPropagation,
} from "@/hooks/useFileRowMenuItems";

export interface FileBrowserChangeSummaryProps {
  /**
   * The worktree's changed files, already churn-sorted, with paths relative to
   * the worktree root — the same strings the tree's rows and the pane's
   * selection use.
   */
  changes: readonly WorkingTreeFileChange[];
  /**
   * Opens the file in the viewer beside the tree, in whatever mode the reader
   * last chose there. A changed file's viewer offers a Diff segment beside
   * Source, so the file's own diff is one click away without leaving the pane.
   */
  onSelect: (relativePath: string) => void;
  /**
   * The file menu for one row — the shared `useFileRowMenuItems` core, built by
   * the pane that owns the hook so the summary never mints a subscription of
   * its own. Deleted rows get one too: their diff and path copies still apply.
   */
  changeContextMenu?: ((change: WorkingTreeFileChange) => React.ReactNode) | undefined;
  /**
   * Untracked files git reported that are not in `changes` (the snapshot's
   * enrichment cap), so the count and the end of the list state the whole set.
   */
  unlistedCount?: number;
}

/** What one git snapshot says changed: the listed files, and how many are not. */
interface ChangeSnapshot {
  changes: readonly WorkingTreeFileChange[];
  unlistedCount: number;
}

function splitPath(filePath: string): { dir: string; base: string } {
  const cut = filePath.lastIndexOf("/");
  return cut === -1
    ? { dir: "", base: filePath }
    : { dir: filePath.slice(0, cut), base: filePath.slice(cut + 1) };
}

const LIST_LABEL = "Changed files";

interface ChangeRowContext extends Pick<
  UseRovingRowsResult,
  "tabStopKey" | "onRowFocus" | "rowRef" | "reportTabStopMounted"
> {
  listedCount: number;
  unlistedCount: number;
  /** Keeps the list as it is while this row's menu is open. */
  holdList: (rowKey: string) => void;
  releaseList: (rowKey: string) => void;
  /** Takes the focus an open menu can't give back to a row that has gone. */
  recoverFocus: (ringless: boolean) => void;
  onSelect: FileBrowserChangeSummaryProps["onSelect"];
  changeContextMenu: FileBrowserChangeSummaryProps["changeContextMenu"];
}

function ChangeRow({ change, ctx }: { change: WorkingTreeFileChange; ctx: ChangeRowContext }) {
  const rowKey = getWorkingTreeChangeKey(change);
  const isTabStop = ctx.tabStopKey === rowKey;
  const { reportTabStopMounted, releaseList, recoverFocus } = ctx;
  const openMenuRef = useRef<"keyboard" | "pointer" | null>(null);
  // The list has to know when the row holding the tab stop has scrolled
  // out of the DOM, so the list itself can stand in for it.
  useEffect(() => {
    if (!isTabStop) return;
    reportTabStopMounted(true);
    return () => reportTabStopMounted(false);
  }, [isTabStop, reportTabStopMounted]);
  // A row can still go away with its menu open: its file changed status, or the
  // pane shrank past it. The menu then has no row to return focus to.
  useEffect(
    () => () => {
      releaseList(rowKey);
      const openedBy = openMenuRef.current;
      openMenuRef.current = null;
      if (openedBy !== null) recoverFocus(openedBy === "pointer");
    },
    [releaseList, recoverFocus, rowKey]
  );

  const presentation = getGitStatusPresentation(change.status);
  // A deleted file has nothing on disk to read. It stays listed — the
  // summary would be lying about the change set otherwise — but it does
  // not pretend to be openable: activating it would land the viewer on a
  // file-not-found error with no way back to what went wrong.
  const isReadable = change.status !== "deleted";
  const { dir, base } = splitPath(change.relativePath);
  const insertions = change.insertions ?? 0;
  const deletions = change.deletions ?? 0;
  const menuItems = ctx.changeContextMenu?.(change) ?? null;

  // `ContextMenuTrigger` wraps `TooltipTrigger`, not the other way round: both
  // write `data-state` onto the merged row and the outer one wins, which has to
  // be the menu's — the open-row ring reads it. Same order as `FileChangeList`.
  return (
    <ContextMenu
      onOpenChange={(open) => {
        if (!open) return;
        openMenuRef.current ??= "pointer";
        ctx.holdList(rowKey);
      }}
    >
      <Tooltip>
        <ContextMenuTrigger
          asChild
          disabled={!menuItems}
          onContextMenu={menuItems ? stopFileRowMenuPropagation : undefined}
        >
          <TooltipTrigger asChild>
            <button
              type="button"
              ref={ctx.rowRef(rowKey)}
              data-roving-row=""
              tabIndex={isTabStop ? 0 : -1}
              onFocus={() => ctx.onRowFocus(rowKey)}
              // aria-disabled rather than `disabled`: the arrow keys still land on
              // the row, so a keyboard user can reach the explanation instead of
              // the row silently not existing for them.
              aria-disabled={!isReadable}
              // Stands the global Shift+F10 / Menu-key handler down so the
              // row's own handler opens this file's menu, not the panel's.
              {...(menuItems ? { "data-row-menu": "" } : {})}
              onKeyDown={
                menuItems
                  ? (event) => {
                      if (!isFileRowMenuKey(event)) return;
                      event.preventDefault();
                      event.stopPropagation();
                      openMenuRef.current = "keyboard";
                      openFileRowMenuFromKeyboard(event.currentTarget);
                    }
                  : undefined
              }
              aria-label={
                isReadable
                  ? `Read ${change.relativePath}, ${presentation.name}`
                  : `${change.relativePath}, deleted file isn't available to read`
              }
              onClick={
                isReadable
                  ? () => {
                      ctx.onSelect(change.relativePath);
                    }
                  : undefined
              }
              className={cn(
                "flex w-full items-center gap-2 rounded-[var(--radius-md)] px-2 py-1 text-left text-xs",
                "transition-colors duration-150 ease-out",
                // Unconditional: a deleted file's row stays focusable
                // (aria-disabled, so the explanation can be read), and a
                // focusable row without a ring takes the browser's default.
                PALETTE_ROW_FOCUS_CLASS,
                ROW_MENU_TARGET_CLASS,
                isReadable
                  ? "cursor-pointer text-text-secondary hover:bg-overlay-subtle hover:text-text-primary"
                  : // Struck through rather than faded: the row stays readable
                    // at full strength while still saying there is nothing
                    // left to open — the convention source-control lists use
                    // for a deleted path.
                    "cursor-default text-text-secondary line-through decoration-text-secondary"
              )}
            >
              <span
                className={cn("w-3 shrink-0 text-center font-bold", presentation.colorClass)}
                aria-hidden="true"
              >
                {presentation.marker}
              </span>
              <span className="flex min-w-0 flex-1 items-center">
                {dir !== "" && <PathTail className="text-text-secondary">{`${dir}/`}</PathTail>}
                <span className={cn("truncate font-medium", isReadable && "text-text-primary")}>
                  {base}
                </span>
              </span>
              <DiffStat
                insertions={insertions}
                deletions={deletions}
                className="shrink-0 text-2xs"
                aria-hidden="true"
              />
            </button>
          </TooltipTrigger>
        </ContextMenuTrigger>
        <TooltipContent side="top">
          {isReadable ? change.relativePath : "Deleted file isn't available to read"}
        </TooltipContent>
      </Tooltip>
      {menuItems && (
        // Released here rather than on `onOpenChange(false)`: focus comes back to
        // the row after the exit animation, and the row has to still be there.
        <ContextMenuContent
          onCloseAutoFocus={() => {
            openMenuRef.current = null;
            releaseList(rowKey);
          }}
        >
          {menuItems}
        </ContextMenuContent>
      )}
    </ContextMenu>
  );
}

// The virtualizer's own elements carry the list semantics, and state the size
// and position that a windowed DOM can't show.
function SummaryList({ context: _context, ...props }: ListProps & { context: ChangeRowContext }) {
  return <div {...props} role="list" aria-label={LIST_LABEL} />;
}

function SummaryItem({
  context,
  item: _item,
  ...props
}: ItemProps<WorkingTreeFileChange> & { context: ChangeRowContext }) {
  return (
    <div
      {...props}
      role="listitem"
      aria-setsize={context.listedCount}
      aria-posinset={props["data-index"] + 1}
      className="px-2"
    />
  );
}

function SummaryFooter({ context }: { context: ChangeRowContext }) {
  return (
    <div className="px-4 pb-3 text-xs text-text-secondary">
      {context.unlistedCount > 0 && (
        <p className="pt-1">{`${pluralize(context.unlistedCount, "more untracked file")} not listed`}</p>
      )}
    </div>
  );
}

const SUMMARY_COMPONENTS = { List: SummaryList, Item: SummaryItem, Footer: SummaryFooter };

function computeRowKey(_index: number, change: WorkingTreeFileChange): string {
  return getWorkingTreeChangeKey(change);
}

function renderRow(_index: number, change: WorkingTreeFileChange, ctx: ChangeRowContext) {
  return <ChangeRow change={change} ctx={ctx} />;
}

/**
 * What the browser shows when nothing is selected: the answer to "what did the
 * agent just change in here". Fills the pane rather than centring a placeholder
 * in it, because on a dirty worktree this is the pane's primary content.
 *
 * Windowed at every size: each row carries its own context menu and tooltip, and
 * mounting one per file of a huge change set ran the project view out of memory
 * (#18570).
 */
export function FileBrowserChangeSummary({
  changes,
  onSelect,
  changeContextMenu,
  unlistedCount = 0,
}: FileBrowserChangeSummaryProps) {
  const virtuosoRef = useRef<VirtuosoHandle | null>(null);
  // A new snapshot can re-sort a row out of the window, which would unmount it
  // along with its open menu and the target focus returns to. So the list stays
  // as it was from a menu's opening until focus is back. Only while git still
  // reports that file with that status: past that, the row's menu would act on a
  // state the file has left.
  const [held, setHeld] = useState<{ rowKey: string; snapshot: ChangeSnapshot } | null>(null);
  const live: ChangeSnapshot = useMemo(
    () => ({ changes, unlistedCount }),
    [changes, unlistedCount]
  );
  const heldKey = held?.rowKey ?? null;
  const heldIsCurrent = useMemo(
    () => heldKey !== null && changes.some((change) => getWorkingTreeChangeKey(change) === heldKey),
    [changes, heldKey]
  );
  const shown = held !== null && heldIsCurrent ? held.snapshot : live;
  const holdList = useCallback((rowKey: string) => setHeld({ rowKey, snapshot: shown }), [shown]);
  const releaseList = useCallback(
    (rowKey: string) => setHeld((current) => (current?.rowKey === rowKey ? null : current)),
    []
  );
  const listRef = useRef<HTMLDivElement | null>(null);
  // Onto the first row in view rather than the list's own tab stop, which may be
  // far away: recovering focus must not scroll the reader somewhere else.
  const recoverFocus = useCallback((ringless: boolean) => {
    const recover = () => {
      const scroller = listRef.current?.querySelector("[data-virtuoso-scroller]");
      if (!scroller || !isFocusStranded()) return;
      const { top, bottom } = scroller.getBoundingClientRect();
      const inView = Array.from(scroller.querySelectorAll<HTMLElement>("[data-roving-row]")).find(
        (row) => {
          const rowTop = row.getBoundingClientRect().top;
          return rowTop >= top && rowTop < bottom;
        }
      );
      if (!inView) return;
      armTooltipFocusSuppression();
      inView.focus(
        ringless ? { preventScroll: true, focusVisible: false } : { preventScroll: true }
      );
    };
    // A task queued after the menu's own close task, so whatever it restores
    // wins, and the rows are the ones left once the held list was let go.
    queueMicrotask(() => setTimeout(recover, 0));
  }, []);
  const rowKeys = useMemo(() => shown.changes.map(getWorkingTreeChangeKey), [shown]);
  const revealRow = useCallback((position: number) => {
    virtuosoRef.current?.scrollIntoView({ index: position, behavior: "auto" });
  }, []);
  const roving = useRovingRows({ keys: rowKeys, reveal: revealRow, windowed: true });
  const { tabStopKey, onRowFocus, rowRef, reportTabStopMounted } = roving;
  const listedCount = shown.changes.length;
  const context: ChangeRowContext = useMemo(
    () => ({
      listedCount,
      unlistedCount: shown.unlistedCount,
      holdList,
      releaseList,
      recoverFocus,
      onSelect,
      changeContextMenu,
      tabStopKey,
      onRowFocus,
      rowRef,
      reportTabStopMounted,
    }),
    [
      listedCount,
      shown.unlistedCount,
      holdList,
      releaseList,
      recoverFocus,
      onSelect,
      changeContextMenu,
      tabStopKey,
      onRowFocus,
      rowRef,
      reportTabStopMounted,
    ]
  );

  return (
    <div ref={listRef} className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="shrink-0 px-4 pb-2 pt-4">
        <div className="flex items-baseline justify-between gap-2">
          <h2 className="text-sm font-medium text-text-primary">{LIST_LABEL}</h2>
          <span className="shrink-0 text-xs tabular-nums text-text-secondary">
            {pluralize(listedCount + shown.unlistedCount, "file")}
          </span>
        </div>
        <p className="mt-0.5 text-xs text-text-secondary">Pick a file to read it here</p>
      </div>
      <div
        className="flex min-h-0 flex-1 flex-col"
        onKeyDown={roving.onKeyDown}
        {...roving.containerProps}
      >
        <Virtuoso<WorkingTreeFileChange, ChangeRowContext>
          ref={virtuosoRef}
          data={shown.changes}
          context={context}
          components={SUMMARY_COMPONENTS}
          computeItemKey={computeRowKey}
          itemContent={renderRow}
          // The rows rove the list's one tab stop; a focusable scroller would
          // be a second one.
          tabIndex={-1}
          increaseViewportBy={200}
          skipAnimationFrameInResizeObserver
          className="min-h-0 flex-1"
        />
      </div>
    </div>
  );
}
