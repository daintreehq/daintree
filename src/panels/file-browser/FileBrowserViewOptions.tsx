import { ChevronsDownUp, RefreshCw, SlidersHorizontal } from "lucide-react";
import { TOOLBAR_ICON_CLASS } from "@/components/FileViewer/FileViewerToolbar";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuMeta,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { SpinningIcon } from "@/components/ui/SpinningIcon";
import type { FileBrowserSortKey } from "@shared/types/panel";
import type { FileBrowserSortOrder, HiddenRowCounts } from "./fileBrowserTree";
import { PANE_TOOLBAR_ICON_BUTTON_CLASS } from "@/components/ui/paneToolbarStyles";
import {
  CopyTreeSubmenu,
  type CopyTreeMenuItemsProps,
} from "@/components/CopyTree/CopyTreeRecentsPanel";

const SORT_OPTIONS: ReadonlyArray<{ value: FileBrowserSortKey; label: string }> = [
  { value: "name", label: "Name" },
  { value: "modified", label: "Modified" },
  { value: "size", label: "Size" },
  { value: "type", label: "Type" },
];

// What each direction does to the tree, worded for the key it applies to.
// `asc` is A→Z for names and extensions, oldest first for dates, smallest
// first for sizes (`compareByKey` in the SDK's fileTree).
const DIRECTION_LABELS: Record<FileBrowserSortKey, { asc: string; desc: string }> = {
  name: { asc: "A to Z", desc: "Z to A" },
  modified: { asc: "Oldest first", desc: "Newest first" },
  size: { asc: "Smallest first", desc: "Largest first" },
  type: { asc: "A to Z", desc: "Z to A" },
};

function toSortKey(value: string, fallback: FileBrowserSortKey): FileBrowserSortKey {
  // Narrowed by lookup rather than asserted: the option list is already the
  // authority on which keys exist, so reading the key back off the matched
  // option proves the type instead of claiming it.
  return SORT_OPTIONS.find((option) => option.value === value)?.value ?? fallback;
}

export interface FileBrowserViewOptionsProps {
  sort: FileBrowserSortOrder;
  onSortChange: (next: FileBrowserSortOrder) => void;
  /** True while the dotfile filter is removing rows. */
  hideDotfiles: boolean;
  onHideDotfilesChange: (hide: boolean) => void;
  /** What the two filters are removing from the branches currently on screen. */
  hiddenCounts: HiddenRowCounts;
  /**
   * The manual re-read. A fallback rather than a primary: the browser already
   * ticks off the worktree watcher, or a 2s poll where no watcher covers the
   * root, so this exists for the cases that slip through — notably writes into
   * a gitignored folder, which `git status` never reports (#11334).
   */
  onRefresh: () => void;
  isRefreshing: boolean;
  /**
   * Collapses every expanded branch. Standard in comparable trees (VS Code,
   * JetBrains, Xcode) and previously absent here entirely — the only way back
   * from a deep tree was collapsing each branch by hand.
   */
  onCollapseAll: () => void;
  /** False when nothing is expanded, so the item cannot promise a no-op. */
  canCollapseAll: boolean;
  /**
   * The Copy context submenu for the tree's root, its recent copies and the
   * project's Context settings (#18514). Absent where the host has no tree to
   * copy.
   */
  copyContext?: CopyTreeMenuItemsProps;
  "data-testid"?: string;
}

/**
 * Everything that changes what the tree SHOWS, in one menu (#11938 follow-up).
 *
 * Both settings govern the tree — `flattenTree` sorts every level and drops
 * filtered entries — so they belong to whichever column is currently rendering
 * the tree's chrome, together. Previously they were split by column: the
 * dotfile filter held a dedicated button in the tree header while sort lived in
 * the viewer's toolbar behind a `!filePath` gate, which meant collapsing the
 * viewer or opening any file removed the only control for a setting that was
 * still reordering the rows on screen.
 *
 * Rendered by the tree header, and by the viewer's toolbar only while the tree
 * column is collapsed away — the same conditional ownership Refresh already
 * uses, so there is exactly one of these in every layout.
 *
 * Deliberately NOT badged with a count, unlike `FileSection`'s otherwise
 * identical trigger. A number inside a fixed-width icon button reads fine at
 * "3" and falls apart at "25", where it squeezes the glyph beside it; and a
 * trigger sized to its content drags the whole button cluster sideways every
 * time a folder is expanded. The count belongs where there is room for words
 * and a recovery — see `FileBrowserHiddenStrip`, which appears under the tree
 * only while rows are actually being hidden.
 */
export function FileBrowserViewOptions({
  sort,
  onSortChange,
  hideDotfiles,
  onHideDotfilesChange,
  hiddenCounts,
  onRefresh,
  isRefreshing,
  onCollapseAll,
  canCollapseAll,
  copyContext,
  "data-testid": testId,
}: FileBrowserViewOptionsProps) {
  // Just the name. What the filters are doing is announced by the strip under
  // the tree, which is a live region, so repeating it here would say it twice
  // to a screen reader and wrap the tooltip onto two lines for everyone else.
  // It also kept a permanent "1 hidden by Settings" on the control in every git
  // repo, since `.git` is always on the junk list.
  const label = "File tree options";
  const directionLabels = DIRECTION_LABELS[sort.key];

  // The tooltip that used to hang open here, and the accent ring the trigger
  // used to keep after a pointer dismissal, are both handled by the dropdown
  // primitive now — see `src/components/ui/overlay-focus-restore.ts`. Nothing
  // for this menu to wire.

  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              // Same footprint as its neighbours in the row. The armed chip
              // `toolbar-icon-button` paints on `data-state="open"` is the only
              // state this control needs to carry; what the filters are actually
              // doing is said in words under the tree, not crammed in here.
              className={PANE_TOOLBAR_ICON_BUTTON_CLASS}
              aria-label={label}
              data-testid={testId}
            >
              <SlidersHorizontal className={TOOLBAR_ICON_CLASS} aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom">{label}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end">
        {/* Key and direction are two labelled radio groups rather than one
            group that reverses when its active item is re-picked: the compact
            version hides the direction behind a gesture nothing announces —
            the checked item stays checked, so a screen reader reports no
            change — and leaves no way to set a direction outright. Each group
            carries its own `aria-label` because Radix renders these as
            `role="group"` and the visible label above is a sibling, not an
            association. */}
        <DropdownMenuLabel>Sort by</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          aria-label="Sort by"
          value={sort.key}
          onValueChange={(value) => {
            onSortChange({ ...sort, key: toSortKey(value, sort.key) });
          }}
        >
          {SORT_OPTIONS.map((option) => (
            <DropdownMenuRadioItem key={option.value} value={option.value}>
              {option.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        {/* No visible heading: the rows name the result for the current key,
            which says more than "Order" did. Ascending stays the first row for
            every key, so switching key never moves the check between rows. */}
        <DropdownMenuRadioGroup
          aria-label="Sort direction"
          value={sort.direction}
          onValueChange={(value) => {
            onSortChange({ ...sort, direction: value === "desc" ? "desc" : "asc" });
          }}
        >
          <DropdownMenuRadioItem value="asc">{directionLabels.asc}</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="desc">{directionLabels.desc}</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        {/* A static label carrying the positive sense, per the toggle-label
            rule: the checkbox state says whether they are shown, so the words
            never have to change. The trailing count says what the filter is
            doing right now, which a lit icon never did. */}
        <DropdownMenuCheckboxItem
          checked={!hideDotfiles}
          onCheckedChange={(checked) => {
            onHideDotfilesChange(!checked);
          }}
          data-testid="file-browser-show-dotfiles"
          aria-label={
            hiddenCounts.dotfiles > 0 ? `Show dotfiles, ${hiddenCounts.dotfiles} hidden` : undefined
          }
        >
          Show dotfiles
          {hiddenCounts.dotfiles > 0 && (
            <DropdownMenuMeta>{hiddenCounts.dotfiles} hidden</DropdownMenuMeta>
          )}
        </DropdownMenuCheckboxItem>
        {/* Refresh is demoted from a dedicated header button on purpose. The
            tree already refreshes itself — the worktree watcher ticks it, and
            a 2s poll covers roots no watcher owns — so a permanently visible
            Refresh claimed a slot in a sub-300px header for something the user
            rarely has to reach for. Still exactly one Refresh in every layout:
            this menu is rendered by the tree header, or by the viewer's toolbar
            while the tree is collapsed away, never both (#11496, #11938). */}
        <DropdownMenuItem
          disabled={!canCollapseAll}
          onSelect={onCollapseAll}
          data-testid="file-browser-collapse-all"
        >
          <ChevronsDownUp className="mr-2 h-3.5 w-3.5" aria-hidden="true" data-menu-icon />
          Collapse all
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onRefresh} data-testid="file-browser-refresh">
          <SpinningIcon
            icon={RefreshCw}
            active={isRefreshing}
            wrapperClassName="mr-2"
            className="h-3.5 w-3.5"
            aria-hidden="true"
            data-menu-icon
          />
          Refresh
        </DropdownMenuItem>
        {/* Copy context lived on the main toolbar, where it copied the whole
            active worktree — more than most web chats take. Here it copies
            the root this tree shows, beside the folder rows whose own Copy
            context is the scoped copy people reach for (#18514). */}
        {copyContext ? (
          <>
            <DropdownMenuSeparator />
            <CopyTreeSubmenu {...copyContext} data-testid="file-browser-copy-context" />
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
