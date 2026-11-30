import { ChevronRight } from "lucide-react";
import { FolderClosed } from "@/components/icons";
import { PALETTE_ROW_CLASS, PALETTE_SECTION_LABEL_CLASS } from "@/components/ui/paletteRowStyles";
import { pluralize } from "@/lib/pluralize";
import { cn } from "@/lib/utils";
import type { ProjectGroup } from "@shared/types/project";

/** The Hidden groups band's key in the persisted fold map, like Scratch's and Other hosts'. */
export const HIDDEN_GROUPS_BAND_KEY = "hidden-groups";
export const HIDDEN_GROUPS_LIST_ID = "project-switcher-hidden-groups-list";
export const HIDDEN_GROUPS_BAND_OPTION_ID = "band-option-hidden-groups";
const LABEL_ID = "project-switcher-hidden-groups";

export function hiddenGroupOptionId(groupId: string): string {
  return `hidden-group-option-${groupId}`;
}

/**
 * Folded until the user opens it: the groups were hidden to get them out of
 * the way, and drawing them open by default would undo that, as with Archived.
 */
export function isHiddenGroupsCollapsed(stored: boolean | undefined): boolean {
  return stored ?? true;
}

/**
 * Groups the user hid from the switcher, drawn last so they stay out of the
 * way, each one a row that shows the group again in the slot it was hidden from.
 * Its own listbox beside the project list, like Other hosts, so the search
 * box's single cursor walks into it the same way.
 */
export function HiddenGroupsSection({
  groups,
  collapsed,
  onToggleCollapsed,
  cursorOnBand,
  cursorGroupId,
  onHoverBand,
  onHoverGroup,
  onShowGroup,
}: {
  groups: readonly ProjectGroup[];
  collapsed: boolean;
  onToggleCollapsed: () => void;
  cursorOnBand: boolean;
  cursorGroupId: string | null;
  onHoverBand: () => void;
  onHoverGroup: (groupId: string) => void;
  onShowGroup: (groupId: string) => void;
}) {
  if (groups.length === 0) return null;
  const label = (
    <span id={LABEL_ID} className="uppercase tracking-wider">
      Hidden groups
    </span>
  );
  return (
    <section className="px-1 pt-2 pb-1" data-testid="project-switcher-hidden-groups">
      {!collapsed && (
        // Open, a pointer-only bar like every band header above it: hidden
        // from assistive technology, the listbox still named by its label.
        <div
          aria-hidden="true"
          className={cn(
            "flex min-h-6 items-center border border-transparent px-2",
            PALETTE_SECTION_LABEL_CLASS
          )}
        >
          <button
            type="button"
            tabIndex={-1}
            onMouseDown={(event) => event.preventDefault()}
            onClick={onToggleCollapsed}
            className="flex min-h-6 flex-1 items-center gap-1.5 text-left hover:text-text-primary transition-colors"
            data-testid="band-collapse-toggle-hidden-groups"
          >
            <ChevronRight
              data-animated-chevron
              className="w-3 h-3 shrink-0 rotate-90 transition-transform duration-150 ease-out"
              aria-hidden="true"
            />
            {label}
          </button>
        </div>
      )}
      <div id={HIDDEN_GROUPS_LIST_ID} role="listbox" aria-labelledby={LABEL_ID}>
        {collapsed ? (
          <div
            role="option"
            id={HIDDEN_GROUPS_BAND_OPTION_ID}
            aria-selected={cursorOnBand}
            onClick={onToggleCollapsed}
            onPointerMove={cursorOnBand ? undefined : onHoverBand}
            className={cn(
              PALETTE_SECTION_LABEL_CLASS,
              PALETTE_ROW_CLASS,
              "flex min-h-6 cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-sm)] px-2"
            )}
          >
            <span className="flex items-center gap-1.5">
              <ChevronRight data-animated-chevron className="w-3 h-3 shrink-0" aria-hidden="true" />
              {label}
              <span className="sr-only">, folded, {pluralize(groups.length, "group")}</span>
            </span>
            <span aria-hidden="true" className="shrink-0 text-3xs tabular-nums">
              {groups.length}
            </span>
          </div>
        ) : (
          groups.map((group) => {
            const isCursor = cursorGroupId === group.id;
            return (
              <div
                key={group.id}
                id={hiddenGroupOptionId(group.id)}
                role="option"
                aria-selected={isCursor}
                aria-label={`Show ${group.name}`}
                data-hidden-group={group.id}
                onClick={() => onShowGroup(group.id)}
                onPointerMove={isCursor ? undefined : () => onHoverGroup(group.id)}
                className={cn(
                  PALETTE_ROW_CLASS,
                  "group flex cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] px-2 py-1.5 text-text-secondary"
                )}
              >
                {/* The status slot's room, so the name sits on the column every row's name above does. */}
                <span className="w-2 shrink-0" aria-hidden="true" />
                <span className="flex w-8 shrink-0 justify-center" aria-hidden="true">
                  <FolderClosed className="w-3.5 h-3.5" />
                </span>
                <span className="min-w-0 flex-1 truncate text-sm">{group.name}</span>
                <span
                  aria-hidden="true"
                  className="shrink-0 text-xs text-text-secondary group-aria-selected:text-text-primary"
                >
                  Show
                </span>
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}
