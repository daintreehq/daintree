import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { ChevronRight, Eraser, Gauge } from "lucide-react";
import type { AgentUsageReadout } from "@shared/types/ipc/agentUsage";
import type { HostId } from "@shared/types/remoteHosts";
import {
  agentUsageNextChange,
  isAgentUsagePastAttention,
  tightestAgentUsage,
} from "@shared/utils/agentUsage";
import {
  setAgentUsageExpanded,
  useAgentUsageExpanded,
} from "@/components/Layout/agentUsageExpanded";
import { SidebarFooterGlyph } from "@/components/Layout/SidebarFooterGlyph";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { ROW_MENU_TARGET_CLASS } from "@/components/ui/paletteRowStyles";
import { TruncatedTooltip } from "@/components/ui/TruncatedTooltip";
import { getAgentConfig } from "@/config/agents";
import { useAgentUsageReadouts } from "@/hooks/useAgentUsageReadouts";
import { useGlobalMinuteClock } from "@/hooks/useGlobalMinuteTicker";
import { isRowMenuKey, openRowMenuFromKeyboard } from "@/lib/rowContextMenu";
import { SEVERITY_GLYPH } from "@/lib/statusSeverity";
import { cn } from "@/lib/utils";
import { actionService } from "@/services/ActionService";
import {
  describeAgentUsage,
  describeAntigravityUsage,
  type AgentUsageLine,
} from "@/utils/agentUsageFormat";

const WarningGlyph = SEVERITY_GLYPH.warning;

const RESET_WAKE_HORIZON_MS = 60_000;

const OPEN_QUOTA = "Open account quota";

const MENU_ICON_CLASS = "mr-2 h-3.5 w-3.5 shrink-0 text-text-secondary";

const ROW_CLASS = cn(
  "flex min-h-7 w-full min-w-0 items-center gap-2 py-1 pl-4 pr-3 text-left",
  "transition-colors hover:bg-overlay-soft",
  "focus-visible:bg-overlay-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent-primary focus-visible:-outline-offset-2",
  ROW_MENU_TARGET_CLASS
);

// The hosts group's header, so the two disclosures in the footer read as one family.
const HEADER_CLASS = cn(
  "group/toggle flex min-h-7 w-full min-w-0 shrink-0 items-center gap-2 px-4 text-left",
  "transition-colors hover:bg-overlay-subtle",
  "outline-hidden focus-visible:outline-solid focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-selection-outline"
);

/**
 * The tightest usage window of each agent's accounts with an agent running
 * now on the machine this window shows (#17318): one dense row per agent that
 * has a reading there under a "Usage" header that folds them away, nothing
 * when none does. Another machine's reading never stands in or competes,
 * whatever its login is called, since each host may run its agents on a
 * different account (#17979). A row turns to the warning tone past the fixed
 * threshold, or when Claude Code itself said the limit is near or reached,
 * and opens that machine's account quota section. Antigravity gets a row per
 * model group, each a quota of its own (#18414); folded, the header takes
 * the same tone for any of them, without the figures. Open or folded is the
 * machine's, shared by every window and kept across restarts. A row's menu
 * also clears what its agent was seen to use on that machine so far (#18425),
 * for the sidebar alone: Settings and the account picker keep it.
 */
export function SidebarAgentUsage() {
  const readouts = useAgentUsageReadouts(true, "sidebar");
  const headerRef = useRef<HTMLButtonElement>(null);
  const now = useResetAwareClock(readouts, useGlobalMinuteClock());
  const expanded = useAgentUsageExpanded();
  const listId = useId();
  const warningId = useId();
  const shown = tightestAgentUsage(readouts, (readout) => readout.reading, now);
  if (shown.length === 0) return null;
  const lines = shown.flatMap((readout) => usageLines(readout, now));
  if (lines.length === 0) return null;
  const warning =
    !expanded && shown.some((readout) => isAgentUsagePastAttention(readout.reading, now));
  return (
    <div data-sidebar-agent-usage="" className="flex w-full shrink-0 flex-col">
      <button
        ref={headerRef}
        type="button"
        data-sidebar-agent-usage-toggle=""
        data-attention={warning ? "" : undefined}
        aria-label="Usage"
        aria-expanded={expanded}
        aria-controls={listId}
        aria-describedby={warning ? warningId : undefined}
        onClick={() => setAgentUsageExpanded(!expanded)}
        className={HEADER_CLASS}
      >
        <SidebarFooterGlyph>
          <ChevronRight
            data-animated-chevron
            className={cn(
              "size-3 text-text-secondary transition-transform duration-150 ease-out",
              expanded && "rotate-90"
            )}
            aria-hidden="true"
          />
        </SidebarFooterGlyph>
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-2xs font-medium select-none",
            warning
              ? "text-text-primary"
              : "text-text-secondary group-hover/toggle:text-text-primary"
          )}
        >
          Usage
        </span>
        {warning && (
          <>
            {/* The toggle's name stays "Usage" folded or open (the label pins it); the warning describes it. */}
            <span id={warningId} className="sr-only">
              An agent is near or at its usage limit
            </span>
            <WarningGlyph className="size-3 shrink-0 text-status-warning" aria-hidden="true" />
          </>
        )}
      </button>
      {/* Always in the tree, so the header's aria-controls names it open or folded. */}
      <div id={listId} hidden={!expanded} className="flex flex-col">
        {expanded &&
          lines.map(({ key, ...line }) => (
            // By agent (and Antigravity's group) alone, so a line that moves to another login keeps its focus.
            <AgentUsageRow key={key} {...line} headerRef={headerRef} />
          ))}
      </div>
    </div>
  );
}

/**
 * The minute clock, moved on as a reading resets or ages out as well: the next
 * reading takes over then, not up to a minute later. An end further off than
 * the next minute is that minute's to catch.
 */
function useResetAwareClock(readouts: readonly AgentUsageReadout[], minute: number): number {
  const [atReset, setAtReset] = useState(0);
  const now = Math.max(minute, atReset);
  const next = Math.min(...readouts.map(({ reading }) => agentUsageNextChange(reading, now)));
  useEffect(() => {
    // From the wall clock, not `now`: the minute sample can be most of a minute old.
    const wait = next - Date.now();
    if (!Number.isFinite(wait) || wait > RESET_WAKE_HORIZON_MS) return;
    const timer = setTimeout(() => setAtReset(next), Math.max(0, wait) + 1);
    return () => clearTimeout(timer);
  }, [next, now]);
  return now;
}

interface UsageRowLine {
  key: string;
  hostId: HostId;
  agentId: AgentUsageReadout["reading"]["agentId"];
  agentName: string;
  line: AgentUsageLine;
}

function usageLines(readout: AgentUsageReadout, now: number): UsageRowLine[] {
  const { reading, hostId } = readout;
  const agentId = reading.agentId;
  const agentName = getAgentConfig(agentId)?.name ?? agentId;
  if (reading.agentId === "antigravity") {
    return describeAntigravityUsage({ ...readout, reading }, agentName, now).map(
      ({ key, ...line }) => ({ key: `${agentId}:${key}`, hostId, agentId, agentName, line })
    );
  }
  return [
    {
      key: agentId,
      hostId,
      agentId,
      agentName,
      line: describeAgentUsage({ ...readout, reading }, agentName, now),
    },
  ];
}

function openAccountQuota(agentId: string): void {
  void actionService.dispatch(
    "app.settings.openTab",
    { tab: "agents", subtab: agentId, sectionId: "agents-account-quota" },
    { source: "user" }
  );
}

function AgentUsageRow({
  hostId,
  agentId,
  agentName,
  line,
  headerRef,
}: Omit<UsageRowLine, "key"> & { headerRef: RefObject<HTMLButtonElement | null> }) {
  const AgentIcon = getAgentConfig(agentId)?.icon ?? Gauge;
  const label = [line.text, ...line.detail, OPEN_QUOTA].filter(Boolean).join(". ");
  const rowRef = useRef<HTMLButtonElement>(null);
  // Antigravity's groups are rows of one read, so a clear takes them all, and says so.
  const clearLabel =
    agentId === "antigravity" ? `Clear all ${agentName} readings` : "Clear reading";

  // A cleared row goes with focus on it: the header keeps the keyboard in the section.
  useLayoutEffect(() => {
    const row = rowRef.current;
    // The header lives as long as the section, which outlives each of its rows.
    const header = headerRef.current;
    return () => {
      if (row === null || row !== document.activeElement) return;
      // Ringed only if the row was: a pointer pick hands the header no ring it never asked for.
      let ringed = true;
      try {
        ringed = row.matches(":focus-visible");
      } catch {
        // An engine without the selector rings it, as a keyboard user needs.
      }
      header?.focus({ preventScroll: true, focusVisible: ringed });
    };
  }, [headerRef]);

  return (
    <ContextMenu>
      {/* Forced on: the detail carries the login, machine and age the row leaves
          out, which a keyboard user needs as much as a pointer does. */}
      <TruncatedTooltip
        content={
          <span className="flex flex-col gap-0.5">
            {[agentName, ...line.detail, OPEN_QUOTA].map((text) => (
              <span key={text}>{text}</span>
            ))}
          </span>
        }
        isTruncated
        focusable={false}
        side="top"
        contentClassName="max-w-xs"
      >
        <ContextMenuTrigger asChild>
          <button
            ref={rowRef}
            type="button"
            data-sidebar-agent-usage-row={agentId}
            data-attention={line.attention ? "" : undefined}
            // Stands the global Shift+F10 / Menu-key handler down, which would
            // open the focused panel's menu instead of this row's.
            data-row-menu=""
            aria-label={label}
            className={ROW_CLASS}
            onClick={() => openAccountQuota(agentId)}
            onKeyDown={(event) => {
              if (!isRowMenuKey(event)) return;
              // Also keeps the browser's own contextmenu for the key from opening it twice.
              event.preventDefault();
              event.stopPropagation();
              openRowMenuFromKeyboard(event.currentTarget);
            }}
          >
            <SidebarFooterGlyph>
              <AgentIcon
                size={12}
                className={line.attention ? "text-status-warning" : "text-text-secondary"}
                aria-hidden="true"
              />
            </SidebarFooterGlyph>
            {line.label === undefined ? (
              <span
                className={cn(
                  "min-w-0 flex-1 truncate text-2xs font-medium tabular-nums",
                  line.attention ? "text-text-primary" : "text-text-secondary"
                )}
              >
                {line.row}
              </span>
            ) : (
              <span
                className={cn(
                  "flex min-w-0 flex-1 items-baseline gap-1.5 text-2xs font-medium tabular-nums",
                  line.attention ? "text-text-primary" : "text-text-secondary"
                )}
              >
                <span data-sidebar-agent-usage-label="" className="min-w-0 truncate">
                  {line.label}
                </span>
                <span data-sidebar-agent-usage-figure="" className="ml-auto shrink-0">
                  {line.row}
                </span>
              </span>
            )}
          </button>
        </ContextMenuTrigger>
      </TruncatedTooltip>
      <ContextMenuContent>
        <ContextMenuItem onSelect={() => openAccountQuota(agentId)}>
          <Gauge className={MENU_ICON_CLASS} aria-hidden="true" />
          {OPEN_QUOTA}
        </ContextMenuItem>
        <ContextMenuItem
          onSelect={() =>
            void window.electron?.agentUsage
              ?.clearSidebarReading({ hostId, agentId })
              .catch(() => {})
          }
        >
          <Eraser className={MENU_ICON_CLASS} aria-hidden="true" />
          {clearLabel}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
