import { useEffect, useId, useMemo } from "react";
import type { ReactNode } from "react";
import { FileCode, Folders, RefreshCw } from "lucide-react";
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuMeta,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton, SkeletonBone } from "@/components/ui/Skeleton";
import { TruncatedTooltip } from "@/components/ui/TruncatedTooltip";
import {
  useDeferredLoading,
  useDohertyGate,
  useSkeletonDisplayFloor,
} from "@/hooks/useDeferredLoading";
import { UI_STILL_WORKING_MS } from "@/lib/animationUtils";
import { useTruncationDetection } from "@/hooks/useTruncationDetection";
import { useCopyTreeHistoryStore } from "@/store/copyTreeHistoryStore";
import { DEFAULT_COPYTREE_FORMAT } from "@/lib/copyTreeFormat";
import { formatBytes } from "@/lib/formatBytes";
import { formatTimeAgo } from "@/utils/timeAgo";
import type { CopyTreeHistoryRecord } from "@shared/types";
import { pluralize } from "@/lib/pluralize";
import { cn } from "@/lib/utils";

/**
 * How many recent runs the menu shows. Main keeps twenty per project so the
 * long tail survives a burst of one-off copies; the menu is a shortcut list,
 * not a browser, so it takes the newest handful.
 */
const RECENTS_LIMIT = 5;

/**
 * Options that change the run even when empty. `mergeCopyTreeOptions` backfills
 * `exclude` and `always` from project settings only when they are undefined —
 * an explicit `[]` or `""` switches that backfill off, so a record carrying one
 * is a different run from the menu's own full copy and must stay listed.
 */
const EXPLICIT_EVEN_WHEN_EMPTY: ReadonlySet<string> = new Set(["exclude", "always"]);

/**
 * Whether a stored run is the pinned action wearing a different hat.
 *
 * Records hold the caller's runtime options *before* project settings are
 * merged in, so a full-context copy is recorded with no options at all — which
 * is exactly what the menu's own "Copy full context" entry dispatches. Left in
 * the list it renders as a second copy of the entry directly above it, and the
 * user has to stop and work out whether the two differ. The dominant action is
 * not repeated inside the menu it anchors.
 *
 * Keyed on the options rather than the name: a record *named* "Full context"
 * that carries a format or an exclude is a genuinely different run and stays.
 * Three shapes normalise to "default": an absent value, a `false` flag (which
 * the generator treats the same as an absent one), and an explicit `format`
 * equal to the default — the palette and MCP routes pass it where the menu
 * omits it, and the two mean the same run. An empty selection array is default
 * too, except for the two overrides above.
 *
 * In a re-rooted file browser the pinned entry copies that one folder, so the
 * run it repeats is the folder-scoped one, and the full copy is a different
 * run that stays listed.
 */
function isPinnedRun(record: CopyTreeHistoryRecord, pinnedScopePath?: string): boolean {
  return (
    Object.entries(record.options).every(([key, value]) => {
      if (value === undefined || value === false) return true;
      // A re-rooted file browser's pinned entry is the scoped copy of its root
      // folder, the same run a right-click on that folder records (#18514).
      if (key === "scopePaths" && pinnedScopePath !== undefined) {
        return Array.isArray(value) && value.length === 1 && value[0] === pinnedScopePath;
      }
      if (key === "format") return value === DEFAULT_COPYTREE_FORMAT;
      if (EXPLICIT_EVEN_WHEN_EMPTY.has(key)) return false;
      if (Array.isArray(value)) return value.length === 0;
      return value === "";
    }) &&
    (pinnedScopePath === undefined || record.options.scopePaths !== undefined)
  );
}

/**
 * The full description of a recent: how big the run was and when it last ran.
 * This is the entry's accessible name; the visible trailing slot shows the
 * shorter `formatRecentTrailing` because a menu row is one line wide.
 *
 * Deliberately not `formatCopyResultMessage` — that composes a completion
 * sentence for the toast that announces a copy just happened, which is the
 * wrong tense for a list of copies the user might repeat.
 *
 * `totalSize` rides on the run result's optional stats, so a run that reported
 * no size is described without one rather than padded with a zero. A
 * non-default format is named because it changes what lands on the clipboard
 * and nothing else in the row says so; the default is left unsaid.
 *
 * `formatTimeAgo` rather than `formatRelativeTime`: "11d ago" carries the same
 * information as "11 days ago" in a third of the width, and the verbose
 * formatter stays with the settings tables that have room for it.
 */
export function formatRecentMeta(record: CopyTreeHistoryRecord, now?: number): string {
  const { fileCount, totalSize } = record.stats;
  const parts = [pluralize(fileCount, "file")];
  if (totalSize) parts.push(formatBytes(totalSize));
  if (record.options.format && record.options.format !== DEFAULT_COPYTREE_FORMAT) {
    parts.push(record.options.format);
  }
  parts.push(formatTimeAgo(record.lastUsedAt, now));
  return parts.join(" · ");
}

/**
 * What fits beside a name on one menu line: the size, because it is the one
 * fact that changes what the user does next, and the age, because it is how
 * they recognise the run. The file count and a non-default format live in the
 * accessible name only — a third token here was what truncated the names.
 */
export function formatRecentTrailing(record: CopyTreeHistoryRecord, now?: number): string {
  const parts: string[] = [];
  if (record.stats.totalSize) parts.push(formatBytes(record.stats.totalSize));
  parts.push(formatTimeAgo(record.lastUsedAt, now));
  return parts.join(" · ");
}

export interface CopyTreeMenuItemsProps {
  /**
   * The first entry's words: what the host's copy covers. The file browser says
   * "Copy full context" at the worktree root and "Copy folder context" once the
   * tree is re-rooted, since then it copies only that folder.
   */
  copyLabel: string;
  /** The first entry's copy. Absent while there is nothing to copy, which disables it. */
  onCopy?: () => void;
  /**
   * The folder the first entry copies, when it is scoped to one, so the recent
   * that is the same run is not listed again beneath it. Absent for a full copy.
   */
  pinnedScopePath?: string;
  /** Re-run a stored option set. Absent while there is nothing to copy. */
  onRunRecent?: (record: CopyTreeHistoryRecord) => void;
  /** A copy is in flight: the entries that start one decline until it lands. */
  busy?: boolean;
  /**
   * Open Project settings on the Context tab, where excludes and budgets live.
   * Absent in a scratch, which has no project settings to open (#13210).
   */
  onOpenContextSettings?: () => void;
}

interface CopyTreeSubmenuProps extends CopyTreeMenuItemsProps {
  "data-testid"?: string;
}

/**
 * The Copy context submenu (#11733, moved from the toolbar in #18514).
 *
 * Six output formats, filters, scoped copies and MCP-named copy trees had all
 * collapsed behind one button that silently generated the full tree. This
 * menu keeps that copy one row away and lists the project's recent runs
 * beneath it. It lives in the file browser's File tree options now: a copy of
 * a whole worktree is more than most web chats take, and the scoped copies are
 * the ones that earn their place, so it sits beside the tree they come from.
 *
 * A submenu of the host's `DropdownMenu`, not a panel: it is a utility menu —
 * open, pick, gone — and the primitive brings the density, arrow-key
 * navigation, typeahead, and close-time focus handling with it; nothing here
 * restates any of that.
 *
 * The store hooks live in `CopyTreeMenuItems` below, under Radix's presence
 * boundary, so the history snapshot pull still lands on first open.
 */
export function CopyTreeSubmenu({ "data-testid": testId, ...items }: CopyTreeSubmenuProps) {
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger data-testid={testId}>
        <Folders data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
        Copy context
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent
        aria-label="Copy context"
        data-copy-tree-panel=""
        // Wide enough for a path and a trailing size on one line; the names
        // truncate past that rather than the menu growing to fit them.
        className="w-[280px]"
      >
        <CopyTreeMenuItems {...items} />
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/**
 * The store-owning half, deliberately a CHILD of `DropdownMenuSubContent`:
 * Radix's presence boundary unmounts the content's descendants while the
 * submenu is closed. Holding the history hooks here — rather than in
 * `CopyTreeSubmenu`, which the host menu mounts whenever it is open — is what
 * keeps the store's snapshot pull on first open of the submenu instead of on
 * every open of File tree options.
 */
function CopyTreeMenuItems({
  copyLabel,
  onCopy,
  pinnedScopePath,
  onRunRecent,
  busy = false,
  onOpenContextSettings,
}: CopyTreeMenuItemsProps) {
  const records = useCopyTreeHistoryStore((s) => s.records);
  const loading = useCopyTreeHistoryStore((s) => s.loading);
  const error = useCopyTreeHistoryStore((s) => s.error);
  const init = useCopyTreeHistoryStore((s) => s.init);
  const retry = useCopyTreeHistoryStore((s) => s.retry);
  const recentLabelId = useId();

  // Idempotent at the store: later opens re-run this and return immediately.
  // The subscription deliberately outlives the menu — an MCP or context-menu
  // copy taken while it is closed still lands before the next open.
  useEffect(() => {
    init();
  }, [init]);

  // Records arrive newest-first and project-scoped from Main. The default-run
  // filter comes before the cap, so dropping the duplicate frees a slot for a
  // real run rather than leaving a gap.
  const recents = useMemo(
    () => records.filter((record) => !isPinnedRun(record, pinnedScopePath)).slice(0, RECENTS_LIMIT),
    [records, pinnedScopePath]
  );

  // The pinned entry is usable immediately; only the recents wait, and under
  // the Doherty gate they wait silently. A local history read should never
  // take long enough to show this. Once shown, the floor keeps the bones from
  // flashing for a single frame when the read lands just past the gate.
  // `gated ||` covers the commit where the gate has just opened and the floor
  // has not caught up yet; without it that frame renders the empty or list
  // body and then swaps the skeleton in over it.
  const gated = useDohertyGate(loading);
  const floored = useSkeletonDisplayFloor(gated);
  const showLoading = gated || floored;
  const stillWorking = useDeferredLoading(loading, UI_STILL_WORKING_MS);

  let recentBody: ReactNode;
  if (showLoading) {
    recentBody = (
      <Skeleton label={stillWorking ? "Still working…" : "Loading recent copies"}>
        <RecentSkeletonRow nameWidth="w-32" />
        <RecentSkeletonRow nameWidth="w-20" />
        {stillWorking ? (
          <div aria-hidden="true" className="px-2.5 py-1.5 pl-8 text-xs text-text-secondary">
            Still working…
          </div>
        ) : null}
      </Skeleton>
    );
  } else if (loading) {
    recentBody = null;
  } else if (error && recents.length === 0) {
    recentBody = (
      <>
        <MenuStatusRow>Couldn't load recent copies</MenuStatusRow>
        <DropdownMenuItem
          // Stay open: the answer to a retry is the list, and it lands here.
          // This row unmounts the moment the pull starts, so focus moves to
          // the menu itself first — from there the arrow keys reach whatever
          // the retry brings back, where a removed row would strand them.
          onSelect={(event) => {
            event.preventDefault();
            const { target } = event;
            if (target instanceof HTMLElement) {
              target.closest<HTMLElement>('[role="menu"]')?.focus();
            }
            retry();
          }}
        >
          <RefreshCw data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
          Retry
        </DropdownMenuItem>
      </>
    );
  } else if (recents.length === 0) {
    // Names an action that can actually populate this list. "Copy context"
    // could not: the entry above records a run with no options, which is the
    // pinned action itself and is filtered back out, so following that
    // invitation leaves the list empty and the message standing. Copying a
    // folder (the file browser's row menu) stores a scope, and a scoped run
    // does appear here.
    recentBody = <MenuStatusRow>Copy a folder to reuse it here</MenuStatusRow>;
  } else {
    recentBody = recents.map((record) => (
      <RecentRow
        key={record.id}
        record={record}
        onRunRecent={onRunRecent}
        disabled={busy || !onRunRecent}
      />
    ));
  }

  return (
    <>
      {/* No shortcut beside it: the global one copies the active worktree,
          which need not be the tree this menu belongs to. */}
      <DropdownMenuItem onSelect={onCopy} disabled={busy || !onCopy} data-copy-tree-root="">
        <Folders data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
        {copyLabel}
      </DropdownMenuItem>

      <DropdownMenuSeparator />
      <DropdownMenuGroup aria-labelledby={recentLabelId}>
        <DropdownMenuLabel id={recentLabelId}>Recent</DropdownMenuLabel>
        {recentBody}
      </DropdownMenuGroup>

      {/* Where the excludes, always-include lists and size budgets that shape
          every copy actually live. Without this the menu is a dead end for
          someone who opened it wanting to change what a copy contains. */}
      {onOpenContextSettings ? (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={onOpenContextSettings}>
            <FileCode data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
            Context settings
          </DropdownMenuItem>
        </>
      ) : null}
    </>
  );
}

/**
 * Where a scope name breaks: before its last path segment, so the leaf
 * survives a narrow menu. Two recents under the same parent differ only in
 * that leaf — `src/components/Layout` and `src/components/Settings` — and
 * end-truncation cut exactly that part off both. The leaf keeps its slash so
 * the two halves still read as one path across the ellipsis.
 *
 * Only a bare segment is a leaf. A name that ends in prose — an MCP caller's
 * "… shared/types/ipc as markdown" — has no leaf worth pinning, and pinning one
 * truncates both halves at once.
 */
export function splitRecentName(name: string): { head: string; leaf: string } {
  const slash = name.lastIndexOf("/", name.length - 2);
  if (slash <= 0) return { head: name, leaf: "" };
  const leaf = name.slice(slash);
  if (/\s/.test(leaf)) return { head: name, leaf: "" };
  return { head: name.slice(0, slash), leaf };
}

/**
 * One stored run. The name truncates in the middle: the head gives way first
 * (its shrink weight dwarfs the leaf's), so the row reads `src/compo…/Layout`
 * rather than `src/components/Lay…`. The full name is the tooltip, the
 * accessible name, and the typeahead key — the trailing size and age are not
 * something anyone types to find a row.
 */
function RecentRow({
  record,
  onRunRecent,
  disabled,
}: {
  record: CopyTreeHistoryRecord;
  onRunRecent: ((record: CopyTreeHistoryRecord) => void) | undefined;
  disabled: boolean;
}) {
  const { head, leaf } = splitRecentName(record.name);
  const { ref: headRef, isTruncated } = useTruncationDetection();
  return (
    <DropdownMenuItem
      data-copy-tree-recent=""
      textValue={record.name}
      disabled={disabled}
      onSelect={() => onRunRecent?.(record)}
      // The trailing slot is aria-hidden by design; the full description,
      // file count included, goes into the name instead.
      aria-label={`${record.name}, ${formatRecentMeta(record)}`}
    >
      <TruncatedTooltip
        content={record.name}
        isTruncated={isTruncated}
        focusable={false}
        side="left"
        // A path has no spaces to break on, so at the standard width it would
        // clip the tail this tooltip exists to reveal.
        contentClassName="[overflow-wrap:anywhere]"
      >
        <span className="flex min-w-0">
          <span ref={headRef} className="min-w-0 shrink-[1000] truncate">
            {head}
          </span>
          {leaf ? <span className="min-w-0 truncate">{leaf}</span> : null}
        </span>
      </TruncatedTooltip>
      {/* Native title, as `TimeAgo` does: the exact time one hover away, without
          a second tooltip trigger nested in the row. */}
      <DropdownMenuMeta className="shrink-0" title={new Date(record.lastUsedAt).toLocaleString()}>
        {formatRecentTrailing(record)}
      </DropdownMenuMeta>
    </DropdownMenuItem>
  );
}

/**
 * A sentence inside the menu that is not a command: the empty and failure
 * notes. Not a disabled item — a disabled row reads as an action that is
 * switched off, at half contrast, when it is an instruction the user needs to
 * read. `pl-8` is the label column the icon gutter rule gives text-only items;
 * that rule only matches `menuitem`s, so this row states it itself.
 */
function MenuStatusRow({ children }: { children: ReactNode }) {
  return <div className="px-2.5 py-1.5 pl-8 text-xs text-text-secondary">{children}</div>;
}

/** Bones on the same 28px pitch and columns as a recent row, so the list lands without a jump. */
function RecentSkeletonRow({ nameWidth }: { nameWidth: string }) {
  return (
    <div className="flex h-7 items-center justify-between px-2.5 pl-8">
      <SkeletonBone immediate className={cn("h-2.5", nameWidth)} />
      <SkeletonBone immediate className="h-2 w-20" />
    </div>
  );
}
