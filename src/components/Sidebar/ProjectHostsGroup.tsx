import {
  useCallback,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { ChevronRight } from "lucide-react";
import type { HostId } from "@shared/types/remoteHosts";
import type { FleetBand } from "@shared/utils/fleetBands";
import { PilotRunState } from "@/components/Pilot/PilotRunState";
import { pluralize, pluralNoun } from "@/lib/pluralize";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { LIST_DETAIL_ROW_CLASS } from "@/components/ui/paletteRowStyles";
import { Server } from "@/components/icons";
import { HostNameText } from "@/components/Hosts/HostNameText";
import { PlatformGlyph } from "@/components/Hosts/PlatformGlyph";
import { LinkMark } from "@/components/Hosts/LinkMark";
import { hostLinkTone, isHostNotAnswering } from "@/components/Hosts/hostModel";
import { openProjectOnHost } from "@/components/Hosts/openProjectOnHost";
import { isNewWindowClick, switchToHost } from "@/components/Hosts/hostSwitching";
import { isProjectThere, useProjectHosts, type ProjectHost } from "@/components/Hosts/projectHosts";
import {
  ROW_BANDS,
  summarizeHostProject,
  type HostProjectSummary,
  type RowBand,
} from "@/components/Hosts/projectHostSummary";
import {
  hostRowLabel,
  hostRowStatus,
  hostRowTooltip,
  type HostTooltip,
} from "@/components/Hosts/projectHostLines";
import {
  handOffOrder,
  isOrderSettled,
  priorityOrder,
  useOrderPatience,
  useSteadyOrder,
} from "@/components/Hosts/projectHostOrder";
import { useDeferredLoading } from "@/hooks/useDeferredLoading";
import { UI_INLINE_LOADING_GATE_MS } from "@/lib/animationUtils";
import { useProjectStore } from "@/store/projectStore";
import { isMac } from "@/lib/platform";
import { cn } from "@/lib/utils";
import {
  setProjectHostsAllShown,
  setProjectHostsExpanded,
  useProjectHostsAllShown,
  useProjectHostsExpanded,
} from "./projectHostsExpanded";

/**
 * Rows shown before the rest fold into one: this machine and four more. The
 * section shares the sidebar with the worktree list, and on a small screen
 * five rows is already a fair share of it.
 */
export const VISIBLE_HOSTS = 5;

const LIST_ID = "project-hosts-list";
const TOTALS_ID = "project-hosts-totals";
const FOLDED_ID = "project-hosts-folded";
const ROWS_ID = "project-hosts-rows";

interface HeldMembers {
  projectId: string | null;
  hostIds: readonly HostId[];
}

/**
 * The hosts with a row: the ones the project is on, and while the section is
 * in use, every one that had a row too.
 */
function holdMembers(
  held: readonly HostId[] | null,
  there: readonly HostId[],
  free: boolean
): HostId[] {
  if (free || held === null) return [...there];
  return [...new Set([...held, ...there])];
}

interface ProjectHostsGroupProps {
  /** The project this view shows; its agents on every host are summarised. */
  projectId: string | null;
}

/**
 * Every row of the section sits on the sidebar footer's grid, at every width:
 * the footer's 16px inset, its 12px glyph column, then the text, and 16px on
 * the right. So the header's chevron, each host's platform mark and the
 * footer's status dot share one column, the header, the host names and "N
 * projects active" start on one edge, and the counts end on the edge the
 * filter button, the scroll pill and the cards' sessions rows end on rather
 * than 4px past it.
 */
const GRID_CLASS = "flex w-full min-w-0 items-center gap-2 px-4 text-left";

const FOCUS_CLASS =
  "outline-hidden focus-visible:outline-solid focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-selection-outline";

/**
 * A host row, and the fold row with it: the list-detail row, so the window's
 * own host takes the one highlighted-row fill the app uses for "the row you
 * are on" and the pointer a lighter step that never paints over it.
 */
const ROW_CLASS = cn(
  GRID_CLASS,
  LIST_DETAIL_ROW_CLASS,
  // Without the palette row's 1px transparent border, which would set every
  // name 1px right of the header and the footer.
  "border-0 py-1 text-xs",
  FOCUS_CLASS
);

/**
 * One fixed-width cell per counted column, the same columns on every row, so
 * a count sits in the same place whichever host it belongs to. Each holds a
 * glyph and as many digits as the column's widest count, plus the room before
 * the next column that a single digit leaves, so a two-digit count never runs
 * into the number beside it. Cells grow to the left, so the counts still end
 * on the row's right edge.
 */
const CELL_BASE_CLASS = "flex shrink-0 items-center justify-end gap-0.5 tabular-nums";

/** Widths by digit count: the glyph, its gap, the digits, and a gutter of about 5px (7px past 15rem). */
const CELL_WIDTH_CLASS: Record<number, string> = {
  1: "w-7 @[15rem]/hosts:w-7.5",
  2: "w-9 @[15rem]/hosts:w-9.5",
  3: "w-11 @[15rem]/hosts:w-11.5",
};
const MAX_CELL_DIGITS = 3;

/** Rows the section's own arrow keys move between, header included. */
const NAV_SELECTOR = "[data-project-hosts-nav]";

function newWindowKey(): string {
  return isMac() ? "Cmd" : "Ctrl";
}

/** The footer's glyph column, so a row's mark sits over its status dot. */
function GlyphSlot({ children }: { children?: ReactNode }) {
  return (
    <span aria-hidden="true" className="flex w-3 shrink-0 items-center justify-center">
      {children}
    </span>
  );
}

/**
 * A row's tooltip, read top to bottom: the full name, what is going on there,
 * then what a click does. It keeps the primitive's display window: a click
 * here swaps the project view, and coming back to that view hands focus back
 * to the row, which must not pin its tooltip open.
 */
function RowTooltip({ tooltip, children }: { tooltip: HostTooltip; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="right">
        <span className="flex flex-col gap-0.5">
          <span className="flex items-baseline gap-1.5">
            <span className="font-medium [overflow-wrap:anywhere]">{tooltip.title}</span>
            {tooltip.note && (
              <span className="shrink-0 text-2xs text-text-secondary">{tooltip.note}</span>
            )}
          </span>
          {tooltip.lines.map((line) => (
            <span key={line} className="text-text-secondary">
              {line}
            </span>
          ))}
          {tooltip.hint && (
            <span className="mt-1 text-2xs text-text-secondary">{tooltip.hint}</span>
          )}
        </span>
      </TooltipContent>
    </Tooltip>
  );
}

type Counts = Readonly<Record<RowBand, number>>;

/** The most digits any row draws in each band's column. */
type ColumnDigits = Readonly<Record<RowBand, number>>;

const NO_COUNTS: Counts = { asking: 0, quiet: 0, review: 0, running: 0 };

function columnDigits(rows: Iterable<Counts>): ColumnDigits {
  const digits: Record<RowBand, number> = { asking: 1, quiet: 1, review: 1, running: 1 };
  for (const counts of rows) {
    for (const band of ROW_BANDS) {
      digits[band] = Math.max(digits[band], String(counts[band]).length);
    }
  }
  return digits;
}

function addCounts(a: Counts, b: Counts): Counts {
  return {
    asking: a.asking + b.asking,
    quiet: a.quiet + b.quiet,
    review: a.review + b.review,
    running: a.running + b.running,
  };
}

/**
 * A row's counts in the section's columns, right-aligned so each column lines
 * up across rows. A zero leaves its cell empty; the empty cells before a
 * row's first count are left out, so its name runs across them, and below
 * 15rem the empty cells between two counts go too, so names keep their tails.
 * The empty cells after a row's last count stay: they are what keep that
 * count in its column. A column is as wide as its widest count on any row,
 * the fold included. A summary of other rows (the fold) draws its numbers
 * in secondary ink, so it never reads as one more host.
 */
function CountCells({
  counts,
  askingBand,
  columns,
  digits,
  summary = false,
}: {
  counts: Counts;
  askingBand: "blocked" | "needs-you";
  columns: readonly RowBand[];
  digits: ColumnDigits;
  summary?: boolean;
}) {
  const first = columns.findIndex((band) => counts[band] > 0);
  let last = -1;
  columns.forEach((band, i) => {
    if (counts[band] > 0) last = i;
  });
  return (
    <span
      aria-hidden="true"
      className={cn("ml-auto flex shrink-0", summary ? "text-text-secondary" : "text-text-primary")}
    >
      {columns.slice(Math.max(first, 0)).map((band, i) => {
        const n = counts[band];
        const gap = n === 0 && Math.max(first, 0) + i < last;
        const width = Math.min(digits[band], MAX_CELL_DIGITS);
        return (
          <span
            key={band}
            data-count-cell={band}
            data-digits={width}
            data-band={n > 0 ? band : undefined}
            className={cn(
              CELL_BASE_CLASS,
              CELL_WIDTH_CLASS[width],
              gap && "@max-[15rem]/hosts:hidden"
            )}
          >
            {n > 0 && (
              <>
                <PilotRunState
                  band={band === "asking" ? askingBand : band}
                  agentState={undefined}
                />
                {n}
              </>
            )}
          </span>
        );
      })}
    </span>
  );
}

interface Totals {
  counts: Counts;
  /** How many of the asking agents are blocked. */
  blocked: number;
}

const BAND_WORDS: Record<RowBand, string> = {
  asking: "asking",
  quiet: "quiet",
  review: "unread",
  running: "working",
};

/** "1 asking, 3 working (observed)": a row's counts for whoever can't see the cells. */
function describeCounts(counts: Counts): string {
  const parts = ROW_BANDS.filter((band) => counts[band] > 0).map(
    (band) => `${counts[band]} ${BAND_WORDS[band]}`
  );
  return `${parts.join(", ")} (observed)`;
}

function describeTotals(totals: Totals): string {
  const { counts, blocked } = totals;
  const parts: string[] = [];
  if (blocked > 0) parts.push(`${blocked} blocked`);
  if (counts.asking - blocked > 0) parts.push(`${counts.asking - blocked} asking`);
  for (const band of ROW_BANDS) {
    if (band !== "asking" && counts[band] > 0) parts.push(`${counts[band]} ${BAND_WORDS[band]}`);
  }
  return `${parts.join(", ")} on other hosts (observed)`;
}

function hasCounts(counts: Counts): boolean {
  return ROW_BANDS.some((band) => counts[band] > 0);
}

/**
 * The collapsed header's totals, in the footer readout's type so the two rows
 * read as a pair. Every band a row counts, so collapsing the section never
 * hides a hand-back nobody has read or a run gone quiet that a row would show.
 * Blocked agents get a count of their own: a row's asking count may wear the
 * blocked mark for one blocked agent among several, but summed over every
 * host that mark beside the total would claim them all.
 */
function CollapsedTotals({ totals }: { totals: Totals }) {
  if (!hasCounts(totals.counts)) return null;
  const cells: { key: string; band: FleetBand; n: number }[] = [
    { key: "blocked", band: "blocked", n: totals.blocked },
    { key: "asking", band: "needs-you", n: totals.counts.asking - totals.blocked },
    { key: "quiet", band: "quiet", n: totals.counts.quiet },
    { key: "unread", band: "review", n: totals.counts.review },
    { key: "working", band: "running", n: totals.counts.running },
  ];
  return (
    <span
      data-testid="project-hosts-totals"
      className="flex shrink-0 items-center gap-2 text-2xs font-medium tabular-nums text-text-primary"
    >
      {/* The toggle's name never changes with its state; the totals describe it instead. */}
      <span id={TOTALS_ID} className="sr-only">
        {describeTotals(totals)}
      </span>
      {cells
        .filter((cell) => cell.n > 0)
        .map((cell) => (
          <span
            key={cell.key}
            aria-hidden="true"
            data-total={cell.key}
            className="flex items-center gap-0.5"
          >
            <PilotRunState band={cell.band} agentState={undefined} />
            {cell.n}
          </span>
        ))}
    </span>
  );
}

/** Up and Down between the section's rows, Home and End to its ends; Tab is left alone. */
function moveFocus(event: KeyboardEvent<HTMLElement>): void {
  const keys = ["ArrowDown", "ArrowUp", "Home", "End"];
  if (!keys.includes(event.key) || event.altKey || event.metaKey || event.ctrlKey) return;
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>(NAV_SELECTOR)];
  const at = rows.findIndex((row) => row === document.activeElement);
  if (at === -1) return;
  const next =
    event.key === "Home"
      ? 0
      : event.key === "End"
        ? rows.length - 1
        : Math.min(rows.length - 1, Math.max(0, at + (event.key === "ArrowDown" ? 1 : -1)));
  event.preventDefault();
  rows[next]?.focus();
}

interface HostRowProps {
  host: ProjectHost;
  summary: HostProjectSummary | null;
  columns: readonly RowBand[];
  digits: ColumnDigits;
  newWindowKey: string;
  onOpen: (host: ProjectHost, event: MouseEvent) => void;
}

/** One host: its mark, its name, and its counts or the phrase standing in for them. */
function HostRow({ host, summary, columns, digits, newWindowKey: key, onOpen }: HostRowProps) {
  const status = hostRowStatus(host, summary);
  // A lookup or a read still out says so only once it is slow enough to notice.
  const showChecking = useDeferredLoading(status.kind === "checking", UI_INLINE_LOADING_GATE_MS);
  return (
    <li data-host-id={host.hostId}>
      <RowTooltip tooltip={hostRowTooltip(host, summary, key)}>
        <button
          type="button"
          data-testid="project-hosts-host-row"
          data-project-hosts-row="host"
          data-project-hosts-nav=""
          data-status={status.kind}
          data-selected={host.isCurrent ? "true" : undefined}
          aria-current={host.isCurrent ? "true" : undefined}
          aria-label={hostRowLabel(host, summary)}
          onClick={(event) => onOpen(host, event)}
          className={ROW_CLASS}
        >
          <GlyphSlot>
            {host.platform ? (
              <PlatformGlyph platform={host.platform} className="text-text-secondary" />
            ) : (
              <Server className="size-3 text-text-secondary" />
            )}
          </GlyphSlot>
          <span className="min-w-0 flex-1 overflow-hidden">
            <HostNameText
              name={host.hostName}
              title={false}
              // At the sidebar's minimum the tail, which tells hosts apart, outranks the head.
              headFloor="min-w-[2ch] @[15rem]/hosts:min-w-[4ch]"
              // Regular weight, so six names don't outweigh the worktree list above;
              // the window's own host is marked by its fill alone. A host whose link
              // is down steps to secondary ink, still above the contrast floor and
              // still a row you can click, so the live machines are the ones the
              // eye lands on.
              // A connected host with nothing to count dims the same way: its
              // reason is in the tooltip and the spoken name, and a dimmed name
              // is still one click to switch. The window's own host keeps
              // primary ink, as its fill already marks it.
              className={cn(
                "font-normal",
                host.away || (status.kind === "quiet" && !host.isCurrent)
                  ? "text-text-secondary"
                  : "text-text-primary"
              )}
            />
          </span>
          {status.kind === "counts" && summary ? (
            <>
              {status.note && (
                <span
                  aria-hidden="true"
                  className="min-w-0 shrink truncate whitespace-nowrap text-2xs text-text-secondary"
                >
                  {status.note}
                </span>
              )}
              <CountCells
                counts={summary.counts}
                askingBand={summary.askingBand}
                columns={columns}
                digits={digits}
              />
            </>
          ) : status.kind === "away" ? (
            // No words: "Not connected" on every offline row was a wall of noise
            // beside the hosts that are live. A plainly offline host is its
            // dimmed name and an empty right edge, which no connected row has
            // (they always show counts or a note); only a link that is dialling
            // or needs a look keeps its mark. The words, with when it was last
            // seen, stay in the row's accessible name and its tooltip.
            hostLinkTone(host.row) === "offline" ? null : (
              <span
                aria-hidden="true"
                className="ml-auto flex w-7 shrink-0 justify-end @[15rem]/hosts:w-7.5"
              >
                <LinkMark tone={hostLinkTone(host.row)} className="h-auto" />
              </span>
            )
          ) : status.kind === "note" ? (
            <span
              aria-hidden="true"
              className="min-w-0 shrink truncate whitespace-nowrap text-2xs text-text-secondary"
            >
              {status.text}
            </span>
          ) : showChecking ? (
            <span
              aria-hidden="true"
              className="shrink-0 whitespace-nowrap text-2xs text-text-secondary"
            >
              Checking…
            </span>
          ) : null}
        </button>
      </RowTooltip>
    </li>
  );
}

/**
 * This project on every host it is on, the window's own included, one row per
 * host: a quick way to get to any of them. A host that says it has no copy,
 * or was never matched before its link dropped, has no row, and with no host
 * but this one the section isn't drawn. Each row shows how many of this
 * project's agents there it observed asking, quiet, unread and working, or
 * the one phrase that stands in for them (the link's words while it is
 * down). Observation only:
 * every count is the band that host's own fleet placed, never one decided
 * here. A row opens that host's project in this window, or a new one on
 * Cmd/Ctrl-click.
 *
 * Hosts come in priority order (this machine, then the ones asking, working,
 * and so on), held still while the section is in use and carried across a
 * switch, so a row never moves under a click. The first few show; the rest
 * fold into one row. The header names the project and collapses the section,
 * once for every window on every host; collapsed, it keeps the totals for the
 * other machines. It sits directly on the sidebar footer and is built on the
 * footer's grid, so the two read as one stack of 28px rows.
 */
export function ProjectHostsGroup({ projectId }: ProjectHostsGroupProps) {
  const hosts = useProjectHosts(projectId);
  const projectName = useProjectStore((state) => state.currentProject?.name ?? null);
  const expanded = useProjectHostsExpanded();
  // Unknown until the section is there to ask: a view opened by a click on
  // this section opens under a pointer that hasn't moved, and must not
  // reorder before it knows.
  const [pointerIn, setPointerIn] = useState<boolean | null>(null);
  const [focusIn, setFocusIn] = useState(false);
  const patient = useOrderPatience();
  const allShownPreference = useProjectHostsAllShown();

  // A host that can't be reached has nothing to show here, and one that comes
  // and goes would only flicker: it leaves the section until it answers again,
  // and its match is remembered for when it does.
  const there = hosts.filter((host) => isProjectThere(host) && !isHostNotAnswering(host.row));
  const free = (isOrderSettled(there) || !patient) && pointerIn === false && !focusIn;
  // Who has a row is held like the order: a host that gains the project joins
  // at once, but one that loses it keeps its row, saying so, until the
  // section is out of use, so a row never vanishes under the pointer.
  const [members, setMembers] = useState<HeldMembers | null>(null);
  const memberIds = holdMembers(
    members?.projectId === projectId ? members.hostIds : null,
    there.map((host) => host.hostId),
    free
  );
  if (members?.projectId !== projectId || members.hostIds.join("\n") !== memberIds.join("\n")) {
    setMembers({ projectId, hostIds: memberIds });
  }
  const listed = hosts.filter((host) => memberIds.includes(host.hostId));

  const summaries = new Map<HostId, HostProjectSummary>();
  for (const host of hosts) {
    if (host.entries) summaries.set(host.hostId, summarizeHostProject(host.entries, host.unread));
  }
  // Ordered over every host, so a handed-off order keeps a host whose lookup
  // is still out, then cut to the ones with a row.
  const order = useSteadyOrder(priorityOrder(hosts, summaries), free).filter((hostId) =>
    memberIds.includes(hostId)
  );

  // The fold is held like the order: a host joining, or another window
  // opening or closing the fold, waits until the section is out of use, so a
  // row never turns into "N more" under the pointer. This view's own click
  // applies at once.
  const foldsNow = order.length > VISIBLE_HOSTS + 1;
  const [heldFolds, setHeldFolds] = useState<boolean | null>(null);
  if (order.length > 0 && (heldFolds === null || (free && heldFolds !== foldsNow))) {
    setHeldFolds(foldsNow);
  }
  const [allShown, setAllShown] = useState(allShownPreference);
  if (free && allShown !== allShownPreference) setAllShown(allShownPreference);

  // The section comes and goes with its hosts, and leaving the tree fires no
  // leave or blur: each time it is drawn, it reads pointer and focus afresh.
  const bindSection = useCallback((node: HTMLElement | null) => {
    setPointerIn(node ? node.matches(":hover") : null);
    setFocusIn(node?.contains(document.activeElement) ?? false);
  }, []);

  // One row under "across hosts" says nothing.
  if (listed.length <= 1) return null;

  const byId = new Map(listed.map((host) => [host.hostId, host]));
  const ordered = order.flatMap((hostId) => byId.get(hostId) ?? []);
  // Folding one host would spend a row to save a row.
  const folds = (heldFolds ?? foldsNow) && ordered.length > VISIBLE_HOSTS;
  const shown = folds ? ordered.slice(0, VISIBLE_HOSTS) : ordered;
  const folded = folds ? ordered.slice(VISIBLE_HOSTS) : [];

  // The same columns on every row: every band any host is counting right now.
  const columns = ROW_BANDS.filter((band) =>
    [...summaries.values()].some((summary) => summary.counts[band] > 0)
  );
  let otherTotals: Totals = { counts: NO_COUNTS, blocked: 0 };
  let foldedCounts = NO_COUNTS;
  let foldedBlocked = false;
  for (const host of ordered) {
    const summary = summaries.get(host.hostId);
    if (!summary) continue;
    // Other than this window's host, which a window switched to a remote
    // host makes This Mac one of.
    if (!host.isCurrent) {
      otherTotals = {
        counts: addCounts(otherTotals.counts, summary.counts),
        blocked: otherTotals.blocked + (summary.observed.get("blocked") ?? 0),
      };
    }
    if (folded.includes(host)) {
      foldedCounts = addCounts(foldedCounts, summary.counts);
      if (summary.askingBand === "blocked") foldedBlocked = true;
    }
  }
  const foldedCounted = ROW_BANDS.some((band) => foldedCounts[band] > 0);
  // The fold sums its hosts, so it can need a digit that none of them does.
  const digits = columnDigits([
    ...[...summaries.values()].map((s) => s.counts),
    ...(foldedCounted && !allShown ? [foldedCounts] : []),
  ]);
  const key = newWindowKey();

  const openHost = (host: ProjectHost, e: MouseEvent) => {
    if (host.isCurrent) return;
    const newWindow = isNewWindowClick(e);
    // The window this opens starts from the order the click was made in.
    handOffOrder(order);
    // Nothing there to switch to: the switch dialog finds the copy, or offers to set one up.
    if (!host.away && (host.presence === "none" || host.presence === "unknown")) {
      if (projectId !== null) void openProjectOnHost(host.hostId, projectId, newWindow, "user");
      return;
    }
    void switchToHost(host.hostId, newWindow, host.projectIds[0]);
  };
  const onBlur = (e: FocusEvent<HTMLElement>) => {
    if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) {
      setFocusIn(false);
    }
  };

  const title = projectName ?? "This project";
  const hostRow = (host: ProjectHost) => (
    <HostRow
      key={host.hostId}
      host={host}
      summary={summaries.get(host.hostId) ?? null}
      columns={columns}
      digits={digits}
      newWindowKey={key}
      onOpen={openHost}
    />
  );

  return (
    <section
      ref={bindSection}
      aria-label={`${title} across hosts`}
      // At most half the sidebar, so the local worktrees always keep the rest.
      // The footer's divider, so the stack under the worktree list reads as one family.
      className="@container/hosts flex max-h-[50%] shrink-0 flex-col border-t border-divider"
      data-testid="project-hosts-group"
      onKeyDown={moveFocus}
      onPointerEnter={() => setPointerIn(true)}
      onPointerLeave={() => setPointerIn(false)}
      onFocus={() => setFocusIn(true)}
      onBlur={onBlur}
    >
      {/* The footer's row: its height, its type, its glyph column and its hover. */}
      <button
        type="button"
        data-project-hosts-nav=""
        data-testid="project-hosts-toggle"
        aria-expanded={expanded}
        aria-controls={LIST_ID}
        aria-label={`${title} across hosts`}
        aria-describedby={!expanded && hasCounts(otherTotals.counts) ? TOTALS_ID : undefined}
        onClick={() => setProjectHostsExpanded(!expanded)}
        className={cn(
          GRID_CLASS,
          "group/toggle min-h-7 shrink-0 transition-colors hover:bg-overlay-subtle",
          FOCUS_CLASS
        )}
      >
        <GlyphSlot>
          <ChevronRight
            data-animated-chevron
            className={cn(
              "size-3 text-text-secondary transition-transform duration-150 ease-out",
              expanded && "rotate-90"
            )}
          />
        </GlyphSlot>
        <span className="flex min-w-0 flex-1 text-2xs font-medium text-text-secondary select-none group-hover/toggle:text-text-primary">
          {/* At narrow widths the header is the project's name alone (the
              button's name keeps the whole phrase), so it never shows " across
              hosts" with no project in front of it, and never two ellipses in
              one label. Collapsed with totals beside it, that starts at 20rem:
              five count cells leave the name no room before then. */}
          <span className="min-w-0 truncate">{title}</span>
          <span
            className={cn(
              "shrink-0 whitespace-pre",
              !expanded && hasCounts(otherTotals.counts)
                ? "@max-[20rem]/hosts:hidden"
                : "@max-[15rem]/hosts:hidden"
            )}
          >
            {" across hosts"}
          </span>
        </span>
        {!expanded && <CollapsedTotals totals={otherTotals} />}
      </button>
      {/* Always in the tree, so the header's aria-controls names it open or closed. */}
      <div id={LIST_ID} hidden={!expanded} className="flex min-h-0 flex-col">
        {expanded && (
          <ul id={ROWS_ID} className="min-h-0 overflow-y-auto py-1">
            {shown.map(hostRow)}
            {folds && (
              <li>
                <button
                  type="button"
                  data-testid="project-hosts-more-row"
                  data-project-hosts-row="more"
                  data-project-hosts-nav=""
                  aria-expanded={allShown}
                  aria-controls={ROWS_ID}
                  aria-label={pluralize(folded.length, "more host", "more hosts")}
                  aria-describedby={!allShown && foldedCounted ? FOLDED_ID : undefined}
                  onClick={() => {
                    setAllShown(!allShown);
                    setProjectHostsAllShown(!allShown);
                  }}
                  className={ROW_CLASS}
                >
                  <GlyphSlot>
                    <ChevronRight
                      data-animated-chevron
                      className={cn(
                        "size-3 text-text-secondary transition-transform duration-150 ease-out",
                        allShown && "rotate-90"
                      )}
                    />
                  </GlyphSlot>
                  {/* "5 more" at the sidebar's narrowest, so the label never clips before its counts. */}
                  <span aria-hidden="true" className="min-w-0 flex-1 truncate text-text-secondary">
                    {folded.length} more
                    <span className="@max-[15rem]/hosts:hidden">
                      {` ${pluralNoun(folded.length, "host")}`}
                    </span>
                  </span>
                  {!allShown && foldedCounted && (
                    <>
                      <span id={FOLDED_ID} className="sr-only">
                        {describeCounts(foldedCounts)}
                      </span>
                      <CountCells
                        counts={foldedCounts}
                        askingBand={foldedBlocked ? "blocked" : "needs-you"}
                        columns={columns}
                        digits={digits}
                        summary
                      />
                    </>
                  )}
                </button>
              </li>
            )}
            {allShown && folded.map(hostRow)}
          </ul>
        )}
      </div>
    </section>
  );
}
