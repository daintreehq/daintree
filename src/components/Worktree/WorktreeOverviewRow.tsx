import { useMemo, useState } from "react";
import { DiffStat } from "@/components/ui/DiffStat";
import {
  ArrowDownWideNarrow,
  ChevronRight,
  CircleDot,
  ExternalLink,
  FolderOpen,
  Folders,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  SquareTerminal,
  Sprout,
} from "lucide-react";
import type { AgentState, WorktreeState } from "@/types";
import type { PtyPanelData } from "@shared/types/panel";
import { cn } from "@/lib/utils";
import { CheckboxGlyph } from "@/components/ui/checkbox";
import {
  LIST_ROW_HOVER_CLASS,
  PALETTE_ROW_FOCUS_CLASS,
  PALETTE_SECTION_LABEL_CLASS,
  ROW_MENU_TARGET_CLASS,
} from "@/components/ui/paletteRowStyles";
import { branchTitle, getWorktreeBranchLabel, getWorktreeHeadline } from "@/lib/worktreeHeadline";
import { useViewProjectName } from "@/hooks/useViewProjectIdentity";
import { useWorktreeFilterStore } from "@/store/worktreeFilterStore";
import { getPrStateColor, getPrStateGlyph } from "@/lib/prStateGlyph";
import { getCIStatusVisual } from "@/lib/worktreeCIStatus";
import { deriveTerminalChrome } from "@/utils/terminalChrome";
import { composeTitledPanel } from "@/utils/terminalTitleDisplay";
import { TerminalIcon } from "@/components/Terminal/TerminalIcon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { TruncatedTooltip } from "@/components/ui/TruncatedTooltip";
import { hostFileManagerRevealLabel, revealCopiesHostPath } from "@/hooks/useHostPlatform";
import { copyWithToast } from "@/lib/copyWithToast";
import { suppressShiftClickTextSelection } from "@/utils/shiftClickSelection";
import {
  ContextMenu,
  ContextMenuActionItem,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { useWorktreeTerminals } from "@/hooks/useWorktreeTerminals";
import { actionService } from "@/services/ActionService";
import {
  deferPaletteFocusRestore,
  suppressPaletteFocusRestore,
} from "@/components/ui/paletteFocusRestore";
import { copyContextWithFeedback } from "@/hooks/useWorktreeActions";
import { FocusHandoffGuard } from "./FocusHandoffGuard";
import {
  WorktreePluginStatusChips,
  useWorktreePluginStatuses,
} from "./WorktreeCard/WorktreePluginStatusChips";
import { getAgentConfig } from "@/config/agents";
import type { ChipState } from "./utils/computeChipState";
import { BranchLabel, splitBranchType } from "./BranchLabel";
import { LiveTimeAgo } from "./LiveTimeAgo";
import { SECTION_ROW } from "./WorktreeCard/sectionChrome";
import { CHIP_LABELS, WorktreeStatusTick } from "./WorktreeCard/WorktreeStatusTick";
import {
  SESSION_COLORS,
  SESSION_ICONS,
  SESSION_LABELS,
  summarizeSessionStates,
} from "./terminalStateConfig";
import {
  resolvePaneSessionPresentation,
  type SessionPresentationState,
} from "@/lib/paneSessionPresentation";
import { useRunFleetBands } from "@/hooks/useRunSessionPresentation";
import { getTerminalAgentDisplayState } from "@/utils/terminalAgentDisplayState";
import { ActivityLight } from "./ActivityLight";
import { CollapsedSessionIndicators } from "./WorktreeCard/CollapsedSessionIndicators";
import { PaletteCurrentLabel } from "@/components/ui/PaletteCurrentLabel";
import { SEVERITY_GLYPH } from "@/lib/statusSeverity";
import { pluralize } from "@/lib/pluralize";
import { useReviewChangeHint } from "@/hooks/useReviewChangeHint";
import type { WorktreeDiskUsage } from "@/hooks/useWorktreeDiskUsage";
import { formatBytes } from "@/lib/formatBytes";
import { SkeletonBone } from "@/components/ui/Skeleton";

/**
 * Column tracks shared by the header and every row, so each section sits on
 * one vertical axis down the list. The worktree section takes what the fixed
 * ones leave — at the workspace tier a little wider than the sidebar card
 * itself, which is what keeps a row's left half reading as that card.
 */
export const OVERVIEW_ROW_COLUMNS = "grid-cols-[minmax(0,1fr)_216px_104px_72px_48px]";
const OVERVIEW_ROW_GAP = "gap-x-5";
const OVERVIEW_ROW_INSET = "px-4";

const APPROXIMATE_SIZE_NOTE =
  "Sizes are approximate. Hard links or copy-on-write clones shared with other folders, and compressed files, can mean deleting a worktree frees less. Nested worktrees and symlinked folders aren't counted.";

/**
 * Names the sections once, above the list, in the palette's section-label
 * type — so the columns read as labelled zones rather than a spreadsheet, and
 * nobody has to decode a column from its contents.
 *
 * The labels are decorative (each row says what it holds); the Size heading is
 * the one control, ordering the list largest first while pressed. Its tooltip
 * carries the approximation caveat, where a keyboard reaches it — the rows'
 * own size tooltips are hover-only, like the rest of a row's detail.
 */
export function WorktreeOverviewColumnHeaders({
  sortBySize,
  onSortBySizeChange,
}: {
  sortBySize: boolean;
  onSortBySizeChange: (sortBySize: boolean) => void;
}) {
  return (
    <div
      className={cn(
        "grid shrink-0 items-end py-1.5 border-b border-divider",
        OVERVIEW_ROW_COLUMNS,
        OVERVIEW_ROW_GAP,
        OVERVIEW_ROW_INSET,
        PALETTE_SECTION_LABEL_CLASS
      )}
    >
      <span aria-hidden="true" className="pl-6">
        Worktree
      </span>
      <span aria-hidden="true">Terminals</span>
      <span aria-hidden="true" className="text-right">
        Changes
      </span>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            aria-pressed={sortBySize}
            aria-label="Order by size, largest first"
            data-testid="worktree-overview-sort-size"
            onClick={() => onSortBySizeChange(!sortBySize)}
            className={cn(
              "-my-0.5 inline-flex items-center justify-self-end gap-1 rounded-[var(--radius-sm)] px-1 py-0.5",
              "uppercase tracking-wider transition-colors duration-150 ease-out",
              "hover:text-text-primary aria-pressed:text-text-primary",
              PALETTE_ROW_FOCUS_CLASS
            )}
          >
            {sortBySize && <ArrowDownWideNarrow className="h-3 w-3" aria-hidden="true" />}
            Size
          </button>
        </TooltipTrigger>
        <TooltipContent side="top" className="text-xs">
          <span className="flex flex-col gap-1">
            <span>Order by size, largest first</span>
            <span className="text-text-secondary">{APPROXIMATE_SIZE_NOTE}</span>
          </span>
        </TooltipContent>
      </Tooltip>
      <span aria-hidden="true" className="text-right">
        Active
      </span>
    </div>
  );
}

/**
 * The worktree's size on disk. Every figure is marked approximate: no cheap
 * scan can tell a hard link or clone shared outside the worktree from space
 * only it holds. Pending and unknown are distinct, and neither reads as zero.
 */
function WorktreeSizeCell({ usage }: { usage: WorktreeDiskUsage | undefined }) {
  if (!usage || usage.status === "pending") {
    return (
      <div className="flex h-5 items-center justify-end">
        <span className="sr-only">Measuring size</span>
        <SkeletonBone heightPx={12} className="w-10 rounded-[var(--radius-sm)]" />
      </div>
    );
  }
  if (usage.status === "unknown") {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <div className="text-right text-xs leading-5 text-text-secondary">
            <span aria-hidden="true">Unknown</span>
            <span className="sr-only">Size unknown</span>
          </div>
        </TooltipTrigger>
        <TooltipContent side="top" className="text-xs">
          Couldn&apos;t measure this worktree&apos;s size
        </TooltipContent>
      </Tooltip>
    );
  }
  const size = formatBytes(usage.bytes);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <div className="text-right text-xs leading-5 tabular-nums text-text-secondary">
          <span aria-hidden="true">≈ {size}</span>
          <span className="sr-only">About {size} on disk</span>
        </div>
      </TooltipTrigger>
      <TooltipContent side="top" className="text-xs">
        {APPROXIMATE_SIZE_NOTE}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * Sessions listed in full before the row collapses them to the sidebar's
 * "N active" trigger. Three keeps a busy row to the height of three session
 * lines, which is the tallest a row gets without a click.
 */
const MAX_INLINE_SESSIONS = 3;

/**
 * Which session speaks for the row on its second line. The one that needs the
 * user comes first, then live work; an idle agent only when nothing else is
 * going on.
 */
const LEAD_PRIORITY: Record<SessionPresentationState, number> = {
  waiting: 0,
  blocked: 1,
  directing: 2,
  unread: 3,
  working: 4,
  completed: 5,
  idle: 6,
  exited: 7,
};

interface SessionMark {
  terminal: PtyPanelData;
  chrome: ReturnType<typeof deriveTerminalChrome>;
  state: SessionPresentationState | undefined;
}

function useSessionMarks(worktreeId: string): SessionMark[] {
  const { terminals } = useWorktreeTerminals(worktreeId);
  const terminalIds = useMemo(() => terminals.map((t) => t.id), [terminals]);
  const bands = useRunFleetBands(terminalIds);
  return useMemo(() => {
    const marks = terminals
      .map((terminal, i) => ({ terminal, band: bands[i] }))
      .filter(({ terminal }) => terminal.location !== "trash")
      .map(({ terminal, band }) => {
        const chrome = deriveTerminalChrome(terminal);
        // The pane's own glyph: its display state through the run's fleet
        // band, so a live agent at a prompt that asks nothing draws no amber
        // here either, and the Attention count beside the rows agrees.
        const state = resolvePaneSessionPresentation(
          getTerminalAgentDisplayState(chrome, terminal.agentState),
          band,
          terminal
        );
        return { terminal, chrome, state };
      });
    // Agents before plain terminals, then by how much each one needs the user.
    return marks.sort((a, b) => {
      if (a.chrome.isAgent !== b.chrome.isAgent) return a.chrome.isAgent ? -1 : 1;
      const pa = a.state ? LEAD_PRIORITY[a.state] : 9;
      const pb = b.state ? LEAD_PRIORITY[b.state] : 9;
      return pa - pb;
    });
  }, [terminals, bands]);
}

function leadLine(mark: SessionMark | undefined): { text: string; mono: boolean } | null {
  if (!mark) return null;
  const { terminal, chrome } = mark;
  if (chrome.isAgent) {
    // Through the title pipeline every other surface uses, which strips the
    // agent's own status glyph and identity echoes from the raw OSC title. A
    // launched agent the detector hasn't confirmed yet still has a task to show.
    const panel = terminal.detectedAgentId
      ? terminal
      : { ...terminal, detectedAgentId: chrome.agentId ?? undefined };
    return { text: composeTitledPanel(panel, "compact"), mono: false };
  }
  const command = terminal.lastCommand?.trim();
  return command ? { text: command, mono: true } : { text: terminal.title, mono: false };
}

/**
 * Go straight to a session, then get the overview out of the way. Closes only
 * once the focus landed, so a session that has gone leaves the overview up, and
 * tells the palette not to hand focus back to whatever opened it — that
 * restore would take the keyboard away from the terminal just focused.
 */
async function openSession(panelId: string, onOpened: () => void): Promise<void> {
  const result = await actionService.dispatch("panel.focus", { panelId }, { source: "user" });
  if (!result.ok) return;
  suppressPaletteFocusRestore();
  onOpened();
}

/**
 * One session, as the sidebar's session row draws it: its icon, what it is on,
 * and its state. A button — clicking a session goes straight to it, not to the
 * worktree — and F2 reaches it from the list. Idle and exited agents name their
 * state in words; they have no glyph in the shared vocabulary.
 */
function SessionLine({ mark, onBeforeOpen }: { mark: SessionMark; onBeforeOpen: () => void }) {
  const line = leadLine(mark);
  const text = line?.text ?? mark.chrome.label;
  const Glyph =
    mark.state && mark.state !== "idle" && mark.state !== "exited"
      ? SESSION_ICONS[mark.state]
      : null;
  const quietState = mark.chrome.hasExited
    ? "exited"
    : mark.chrome.isAgent && (mark.state === "idle" || mark.state === undefined)
      ? "idle"
      : null;
  return (
    <TruncatedTooltip content={text}>
      <button
        type="button"
        // Out of the tab order: the list is one tab stop, and F2 enters a row.
        tabIndex={-1}
        onClick={(e) => {
          e.stopPropagation();
          void openSession(mark.terminal.id, onBeforeOpen);
        }}
        aria-label={`${mark.chrome.label}${mark.state ? `, ${SESSION_LABELS[mark.state]}` : ""}: ${text}`}
        className={cn(
          // 24px, the sidebar session row's own floor (WCAG 2.5.8).
          "flex min-h-6 w-full min-w-0 items-center gap-1.5 rounded-[var(--radius-sm)] px-1 text-left",
          "text-text-secondary hover:bg-overlay-soft hover:text-text-primary transition-colors",
          "focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-primary"
        )}
      >
        <TerminalIcon kind={mark.terminal.kind} chrome={mark.chrome} className="h-3 w-3 shrink-0" />
        <span className={cn("min-w-0 flex-1 truncate text-xs", line?.mono && "font-mono text-2xs")}>
          {text}
        </span>
        {Glyph && mark.state && (
          <Glyph
            className={cn(
              "h-3 w-3 shrink-0",
              SESSION_COLORS[mark.state],
              mark.state === "working" && "animate-spin-slow motion-reduce:animate-none"
            )}
            aria-hidden="true"
          />
        )}
        {quietState && (
          <span className="shrink-0 text-3xs text-text-secondary" aria-hidden="true">
            {quietState}
          </span>
        )}
      </button>
    </TruncatedTooltip>
  );
}

export interface WorktreeOverviewRowProps {
  worktree: WorktreeState;
  cellId: string;
  chipState: ChipState;
  isCurrent: boolean;
  isSelected: boolean;
  isCursor: boolean;
  /** True while any row is selected: every row shows its checkbox, not its type glyph. */
  isSelecting: boolean;
  isLast: boolean;
  /** Size on disk while the overview is measuring; absent reads as pending. */
  diskUsage?: WorktreeDiskUsage;
  onActivate: (worktreeId: string) => void;
  onToggleSelect: (worktreeId: string, event: React.MouseEvent) => void;
  /** Called as a context-menu action starts, so the overview gets out of its way. */
  onBeforeMenuAction: () => void;
  /** Where focus goes when a focused session control is replaced under it. */
  onFocusLost: () => void;
}

export function WorktreeOverviewRow({
  worktree,
  cellId,
  chipState,
  isCurrent,
  isSelected,
  isCursor,
  isSelecting,
  isLast,
  diskUsage,
  onActivate,
  onToggleSelect,
  onBeforeMenuAction,
  onFocusLost,
}: WorktreeOverviewRowProps) {
  const marks = useSessionMarks(worktree.id);
  const pluginStatuses = useWorktreePluginStatuses(worktree.id);
  const customTitle = useWorktreeFilterStore((state) => state.worktreeCustomTitles[worktree.id]);
  // Main is named for the view's project, as on its sidebar card (#18533).
  const mainProjectName = useViewProjectName(!!worktree.isMainWorktree);
  const headline = getWorktreeHeadline(worktree, customTitle, mainProjectName);
  const branchLabel = getWorktreeBranchLabel(worktree);
  // A custom title (#13409) names the row; the glyph below still follows the
  // computed kind, so it keeps saying where the worktree came from.
  const title = headline.customTitle
    ? headline.customTitle
    : headline.kind === "issue" || headline.kind === "pr"
      ? (headline.title ?? branchLabel)
      : worktree.isMainWorktree
        ? (mainProjectName ?? worktree.name)
        : branchTitle(branchLabel);
  // The sidebar card's headline glyph: the sprout for main, the issue mark for
  // an issue's worktree, the PR glyph for one made from a PR, and the branch
  // for a bare branch — whose name then IS the title, set in mono as the
  // sidebar sets it. The branch's own type mark rides with the branch line.
  const isBranchTitled =
    !headline.customTitle &&
    !worktree.isMainWorktree &&
    headline.kind !== "issue" &&
    headline.kind !== "pr";
  const headlinePr = headline.kind === "pr" ? worktree.linked?.pr : undefined;
  const TypeIcon = worktree.isMainWorktree
    ? Sprout
    : headline.kind === "issue"
      ? CircleDot
      : headline.kind === "pr"
        ? getPrStateGlyph(headlinePr?.state)
        : // The branch's type mark, as the sidebar card draws it, so a row
          // carries the same glyph in both lists.
          ((isBranchTitled ? splitBranchType(branchLabel).Icon : undefined) ?? GitBranch);
  const typeIconColor =
    headline.kind === "issue"
      ? "text-pr-open"
      : headline.kind === "pr"
        ? getPrStateColor(headlinePr?.state)
        : "text-text-secondary";

  const pr = worktree.linked?.pr;
  const showPr = !!pr && pr.state !== "closed" && pr.state !== "declined";
  const PrIcon = showPr ? getPrStateGlyph(pr.state) : null;
  const ci = showPr ? getCIStatusVisual(pr.ciStatus) : null;

  const reviewChangeLine = useReviewChangeHint(worktree);
  const changes = worktree.worktreeChanges;
  const fileCount = changes?.changedFileCount ?? 0;
  const insertions = changes?.insertions ?? changes?.totalInsertions ?? 0;
  const deletions = changes?.deletions ?? changes?.totalDeletions ?? 0;
  const conflictCount = changes?.changes.filter((c) => c.status === "conflicted").length ?? 0;
  const ahead = worktree.aheadCount ?? 0;
  const behind = worktree.behindCount ?? 0;

  const [sessionsExpanded, setSessionsExpanded] = useState(false);
  // Counted from the same states the listed rows draw, so the trigger's
  // pips and the rows it expands to can never disagree.
  const sessionSummary = useMemo(() => {
    const byState: Record<AgentState, number> = {
      working: 0,
      waiting: 0,
      directing: 0,
      idle: 0,
      completed: 0,
      exited: 0,
    };
    let unread = 0;
    let blocked = 0;
    for (const mark of marks) {
      if (mark.state === "unread") unread += 1;
      else if (mark.state === "blocked") blocked += 1;
      else if (mark.state) byState[mark.state] += 1;
    }
    return summarizeSessionStates(byState, marks.length, unread, blocked);
  }, [marks]);

  // The strip's glyph is the sidebar's: the agent's own mark when every
  // session is the same agent, a terminal otherwise.
  const SummaryIcon = useMemo(() => {
    let commonId: string | null = null;
    for (const mark of marks) {
      const id = mark.chrome.agentId;
      if (!id) return SquareTerminal;
      if (commonId === null) commonId = id;
      else if (id !== commonId) return SquareTerminal;
    }
    return (commonId && getAgentConfig(commonId)?.icon) || SquareTerminal;
  }, [marks]);

  // The one exception the row leads with, beside the title: the things that
  // need a human, which a 12px mark inside another section let slide past.
  const ciFailed = showPr && pr.ciStatus?.state === "failure";
  const lifecycleState = worktree.lifecycleStatus?.state;
  const setupFailed = lifecycleState === "failed" || lifecycleState === "timed-out";
  const exception =
    conflictCount > 0
      ? `${pluralize(conflictCount, "conflict")}`
      : setupFailed
        ? worktree.lifecycleStatus?.phase === "setup"
          ? "Setup failed"
          : "Command failed"
        : ciFailed
          ? "CI failed"
          : null;

  const sessionLines = marks.map((m) => ({
    id: m.terminal.id,
    kind: m.terminal.kind,
    chrome: m.chrome,
    name: `${m.chrome.label}${m.state ? `, ${SESSION_LABELS[m.state]}` : ""}`,
    detail: leadLine(m)?.text,
  }));
  const sessionsLabel = sessionLines
    .map((l) => (l.detail && l.detail !== l.name ? `${l.name}: ${l.detail}` : l.name))
    .join("; ");

  const menuArgs = { worktreeId: worktree.id };

  return (
    <div role="row" className="contents">
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            id={cellId}
            role="gridcell"
            aria-selected={isSelected}
            data-worktree-overview-cell={worktree.id}
            data-overview-cursor={isCursor ? "true" : undefined}
            aria-current={isCurrent ? "true" : undefined}
            onMouseDown={suppressShiftClickTextSelection}
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey) {
                onToggleSelect(worktree.id, e);
                return;
              }
              onActivate(worktree.id);
            }}
            className={cn(
              // Top-aligned: every section is a headline over a detail line, so
              // the headlines share one baseline across the row.
              "group/row relative grid items-start py-3 cursor-pointer select-none",
              OVERVIEW_ROW_COLUMNS,
              OVERVIEW_ROW_GAP,
              OVERVIEW_ROW_INSET,
              !isLast && "border-b border-divider",
              "transition-colors duration-150 ease-out",
              // The highlight step and the lighter list hover, keyed on the
              // cell's own `aria-selected`. Not `PALETTE_ROW_CLASS` itself: its
              // transparent border would fight the row divider above.
              "aria-selected:bg-overlay-highlight",
              LIST_ROW_HOVER_CLASS,
              ROW_MENU_TARGET_CLASS,
              // Cursor only while the grid holds focus — see the modal for why.
              isCursor &&
                "group-focus/overview-grid:outline group-focus/overview-grid:outline-2 group-focus/overview-grid:-outline-offset-2 group-focus/overview-grid:outline-accent-primary"
            )}
          >
            {chipState !== null && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <WorktreeStatusTick state={chipState} variant="sidebar" />
                </TooltipTrigger>
                <TooltipContent side="right" align="start" className="text-xs">
                  {CHIP_LABELS[chipState]}
                </TooltipContent>
              </Tooltip>
            )}

            {/* Worktree: the sidebar card's identity, in the sidebar's words. */}
            <div className="min-w-0">
              <div className="flex h-5 items-center gap-2 min-w-0">
                <span className="relative flex h-4 w-4 shrink-0 items-center justify-center">
                  {TypeIcon && (
                    <TypeIcon
                      className={cn(
                        "h-3.5 w-3.5",
                        typeIconColor,
                        isSelecting || isSelected
                          ? "hidden"
                          : cn(
                              "group-hover/row:hidden",
                              isCursor && "group-focus/overview-grid:hidden"
                            )
                      )}
                      strokeWidth={2}
                      aria-hidden="true"
                    />
                  )}
                  <span
                    aria-hidden="true"
                    data-overview-checkbox=""
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleSelect(worktree.id, e);
                    }}
                    className={cn(
                      // The shared checkbox glyph in the icon's slot, with a 24px
                      // pointer target around it (WCAG 2.5.8).
                      "absolute inset-0 items-center justify-center cursor-pointer",
                      "before:absolute before:-inset-1 before:content-['']",
                      isSelecting || isSelected || !TypeIcon
                        ? "flex"
                        : cn(
                            "hidden group-hover/row:flex",
                            isCursor && "group-focus/overview-grid:flex"
                          )
                    )}
                  >
                    <CheckboxGlyph checked={isSelected} />
                  </span>
                </span>
                <TruncatedTooltip
                  // Shown whether or not the title is cut while a custom title
                  // hides the computed headline.
                  isTruncated={headline.computedLabel ? true : undefined}
                  content={
                    headline.computedLabel ? (
                      // What a custom title replaced, so a search that matched it
                      // can be seen to have (#13409).
                      <span className="flex flex-col gap-0.5">
                        <span>{title}</span>
                        <span className="text-2xs text-text-secondary">
                          {headline.computedLabel}
                        </span>
                      </span>
                    ) : isBranchTitled ? (
                      branchLabel
                    ) : (
                      title
                    )
                  }
                >
                  <span
                    className={cn(
                      "truncate text-text-primary",
                      isBranchTitled ? "font-mono text-xs" : "text-sm"
                    )}
                  >
                    {title}
                  </span>
                </TruncatedTooltip>
                {isCurrent && <PaletteCurrentLabel />}
                {exception && (
                  // The glyph carries the severity hue; the 11px words stay in
                  // primary ink, which holds 4.5:1 on light themes.
                  <span className="flex shrink-0 items-center gap-1 text-2xs font-medium text-text-primary">
                    <SEVERITY_GLYPH.error
                      className="h-3.5 w-3.5 text-status-error"
                      aria-hidden="true"
                    />
                    {exception}
                  </span>
                )}
              </div>
              <div className="mt-1 flex items-center gap-2 min-w-0 pl-6 text-2xs text-text-secondary">
                {!isBranchTitled && (
                  <BranchLabel label={branchLabel} isActive={isCurrent} className="min-w-0" />
                )}
                {showPr && PrIcon && (
                  <span
                    className="flex shrink-0 items-center gap-1"
                    aria-label={`Pull request ${pr.ref.number}, ${pr.state}${ci ? `, ${ci.ariaLabel}` : ""}`}
                  >
                    <PrIcon
                      className={cn("h-3 w-3", getPrStateColor(pr.state))}
                      aria-hidden="true"
                    />
                    <span className={cn("font-mono tabular-nums", getPrStateColor(pr.state))}>
                      #{pr.ref.number}
                    </span>
                    {ci?.kind === "icon" && (
                      <ci.Icon className={cn("h-3 w-3", ci.colorClass)} aria-hidden="true" />
                    )}
                    {ci?.kind === "dot" && (
                      <span
                        className={cn("status-mark h-1.5 w-1.5 rounded-full", ci.colorClass)}
                        aria-hidden="true"
                      />
                    )}
                  </span>
                )}
              </div>
              {/* Plugin statuses, the card's own chips (#13776). Aligned with
                  the line above's text, past the chip's own padding. A chip
                  that runs its command gets the overview out of the way as
                  it starts, as the row's context-menu actions do. */}
              {pluginStatuses.length > 0 && (
                <div className="mt-1 flex min-w-0 flex-wrap items-center gap-1 pl-5">
                  <WorktreePluginStatusChips
                    worktreeId={worktree.id}
                    statuses={pluginStatuses}
                    tabIndex={-1}
                    onBeforeRun={() => {
                      // The palette refocuses its opener after its exit
                      // animation, which would pull the keyboard off a view
                      // the command just opened; restore only if nothing took it.
                      deferPaletteFocusRestore((restore) => restore());
                      onBeforeMenuAction();
                    }}
                    onFocusLost={onFocusLost}
                  />
                </div>
              )}
            </div>

            {/* Sessions, as the sidebar draws them. Up to three are listed in
                full — icon, what it is on, state — like the sidebar's session
                rows; past that the row collapses to the sidebar's own
                "N active" strip with its state counts, and expands in place. */}
            <div className="min-w-0" role="group" aria-label={sessionsLabel || "No terminals"}>
              {marks.length === 0 ? (
                <span className="text-xs leading-5 text-text-secondary" aria-hidden="true">
                  —
                </span>
              ) : marks.length <= MAX_INLINE_SESSIONS ? (
                // A session arriving or leaving swaps these lines for the strip
                // (or back); the guard keeps a focused line's keyboard alive.
                <FocusHandoffGuard key="inline" onFocusLeaving={onFocusLost}>
                  {/* A 24px line against the 20px headline line beside it; lifting
                      the list by half the difference keeps the first session's
                      text on the title's centre line. */}
                  <div className="-mt-0.5">
                    {marks.map((mark) => (
                      <SessionLine
                        key={mark.terminal.id}
                        mark={mark}
                        onBeforeOpen={onBeforeMenuAction}
                      />
                    ))}
                  </div>
                </FocusHandoffGuard>
              ) : (
                <FocusHandoffGuard key="strip" onFocusLeaving={onFocusLost}>
                  {/* The strip is 28px against the 20px headline line every other
                      section starts with; lifting it by half the difference puts
                      "N active" on the same centre line as the title beside it. */}
                  <div className="-mt-1 rounded-[var(--radius-lg)] border border-border-default bg-overlay-soft">
                    <button
                      type="button"
                      tabIndex={-1}
                      aria-expanded={sessionsExpanded}
                      aria-label={`${pluralize(marks.length, "active terminal")}${sessionSummary.breakdown ? `: ${sessionSummary.breakdown}` : ""}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setSessionsExpanded((v) => !v);
                      }}
                      className={cn(
                        "justify-between gap-2 transition-colors",
                        "focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-primary",
                        SECTION_ROW
                      )}
                    >
                      <span className="flex items-center gap-1.5 text-2xs text-text-secondary">
                        <ChevronRight
                          data-animated-chevron
                          className={cn(
                            "h-3 w-3 shrink-0 transition-transform duration-150 ease-out",
                            sessionsExpanded && "rotate-90"
                          )}
                          aria-hidden="true"
                        />
                        <SummaryIcon className="h-3 w-3 shrink-0" aria-hidden="true" />
                        <span className="inline-flex items-center gap-1">
                          <span className="font-mono tabular-nums">{marks.length}</span>
                          <span>active</span>
                        </span>
                      </span>
                      {sessionSummary.visibleStates.length > 0 && (
                        <CollapsedSessionIndicators
                          visibleStates={sessionSummary.visibleStates}
                          sessionAriaLabel={sessionSummary.label}
                        />
                      )}
                    </button>
                    {sessionsExpanded && (
                      // Children indent under the strip's own icon, as the
                      // sidebar's expanded rows sit under its trigger.
                      <div className="pb-1 pl-[22px] pr-2.5">
                        {marks.map((mark) => (
                          <SessionLine
                            key={mark.terminal.id}
                            mark={mark}
                            onBeforeOpen={onBeforeMenuAction}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                </FocusHandoffGuard>
              )}
            </div>

            {/* Changes, in the sidebar's own words and colours: "+added -removed"
                in the success and error inks, then the file count and drift. */}
            <div className="min-w-0 text-right tabular-nums">
              <div className="text-xs leading-5 text-text-secondary">
                {changes === null ? (
                  "—"
                ) : fileCount > 0 && (insertions > 0 || deletions > 0) ? (
                  <DiffStat insertions={insertions} deletions={deletions} />
                ) : fileCount > 0 ? (
                  `${pluralize(fileCount, "file")}`
                ) : (
                  "Clean"
                )}
              </div>
              {reviewChangeLine && (
                <div className="mt-1 truncate text-2xs text-text-secondary">{reviewChangeLine}</div>
              )}
              {((fileCount > 0 && (insertions > 0 || deletions > 0)) ||
                ahead > 0 ||
                behind > 0) && (
                <div className="mt-1 flex items-center justify-end gap-1.5 text-2xs text-text-secondary">
                  {fileCount > 0 && (insertions > 0 || deletions > 0) && (
                    <span>{pluralize(fileCount, "file")}</span>
                  )}
                  {(ahead > 0 || behind > 0) && (
                    // Numbers and the behind arrow stay neutral, as in
                    // UpstreamSyncBadge: routine drift is not an alarm.
                    <span className="font-mono text-text-secondary">
                      {ahead > 0 && (
                        <span aria-label={`${ahead} ahead`}>
                          <span className="text-status-success">↑</span>
                          {ahead}
                        </span>
                      )}
                      {ahead > 0 && behind > 0 && " "}
                      {behind > 0 && <span aria-label={`${behind} behind`}>↓{behind}</span>}
                    </span>
                  )}
                </div>
              )}
            </div>

            <WorktreeSizeCell usage={diskUsage} />

            {/* Age of the last activity, with the sidebar's recency light. */}
            <div className="flex h-5 items-center justify-end gap-1.5 text-xs tabular-nums text-text-secondary">
              {worktree.lastActivityTimestamp ? (
                <>
                  <ActivityLight
                    lastActivityTimestamp={worktree.lastActivityTimestamp}
                    className="h-1.5 w-1.5 shrink-0"
                  />
                  <LiveTimeAgo timestamp={worktree.lastActivityTimestamp} />
                </>
              ) : null}
            </div>
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent className="max-w-[360px]">
          {/* The sessions, in full, each a way straight into its terminal. This is
              also where a keyboard user reads what the row's tooltip shows on
              hover: Shift+F10 on the cursor row opens this menu. */}
          {sessionLines.length > 0 && (
            <>
              <ContextMenuLabel>Terminals</ContextMenuLabel>
              {sessionLines.map((line) => (
                <ContextMenuItem
                  key={line.id}
                  onSelect={() => void openSession(line.id, onBeforeMenuAction)}
                >
                  {/* Marked, so the icon gutter rule sees this slot as taken. */}
                  <span
                    data-menu-icon
                    aria-hidden="true"
                    className="mr-2 mt-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center self-start"
                  >
                    <TerminalIcon kind={line.kind} chrome={line.chrome} className="h-3.5 w-3.5" />
                  </span>
                  <span className="flex min-w-0 flex-col">
                    <span className="whitespace-normal break-words">{line.name}</span>
                    {line.detail && line.detail !== line.name && (
                      <span className="whitespace-normal break-words text-2xs text-text-secondary">
                        {line.detail}
                      </span>
                    )}
                  </span>
                </ContextMenuItem>
              ))}
              <ContextMenuSeparator />
            </>
          )}
          <ContextMenuActionItem
            actionId="worktree.openEditor"
            args={menuArgs}
            onSelect={onBeforeMenuAction}
          >
            <ExternalLink data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
            Open in editor
          </ContextMenuActionItem>
          {/* A file manager on a remote host's screen is no use here, so the
              reveal becomes a copy of the host path there. */}
          {revealCopiesHostPath() ? (
            <ContextMenuItem onSelect={() => copyWithToast("Path", worktree.path)}>
              <FolderOpen data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
              {hostFileManagerRevealLabel()}
            </ContextMenuItem>
          ) : (
            <ContextMenuActionItem
              actionId="worktree.reveal"
              args={menuArgs}
              onSelect={onBeforeMenuAction}
            >
              <FolderOpen data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
              {hostFileManagerRevealLabel()}
            </ContextMenuActionItem>
          )}
          <ContextMenuActionItem
            actionId="worktree.openReviewHub"
            args={menuArgs}
            onSelect={onBeforeMenuAction}
          >
            <GitCommitHorizontal data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
            Open Review Hub
          </ContextMenuActionItem>
          {(showPr || worktree.issueNumber) && <ContextMenuSeparator />}
          {showPr && (
            <ContextMenuActionItem
              actionId="worktree.openPR"
              args={menuArgs}
              onSelect={onBeforeMenuAction}
            >
              <GitPullRequest data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
              Open pull request
            </ContextMenuActionItem>
          )}
          {worktree.issueNumber && (
            <ContextMenuActionItem
              actionId="worktree.openIssue"
              args={menuArgs}
              onSelect={onBeforeMenuAction}
            >
              <CircleDot data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
              Open issue
            </ContextMenuActionItem>
          )}
          <ContextMenuSeparator />
          {/* Through the card's own helper, not a bare dispatch: it shows the
              progress, the result and a failure, which the action alone does not. */}
          <ContextMenuItem
            onSelect={() =>
              void copyContextWithFeedback(worktree.id, "context-menu", undefined, "worktree-card")
            }
          >
            <Folders data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
            Copy context
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    </div>
  );
}
