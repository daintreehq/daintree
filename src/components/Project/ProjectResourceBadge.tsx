import { useEffect, useState, useCallback, useRef, useMemo, type ReactNode } from "react";
import { formatElapsedDuration } from "@/utils/formatElapsedDuration";
import { TruncatedTooltip } from "@/components/ui/TruncatedTooltip";
import { ChevronRight, Coffee, List, TriangleAlert } from "lucide-react";
import { cn } from "@/lib/utils";
import { projectClient, systemClient } from "@/clients";
import { useProjectStatsStore } from "@/store/projectStatsStore";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import { Skeleton, SkeletonBone } from "@/components/ui/Skeleton";
import { SidebarFooterGlyph } from "@/components/Layout/SidebarFooterGlyph";
import { logError } from "@/utils/logger";
import { isClientAppError } from "@/utils/clientAppError";
import { isProjectViewCached, subscribeProjectViewLifecycle } from "@/lib/viewCacheState";
import { actionService } from "@/services/ActionService";
import type { ProcessMetricEntry, HeapStats, DiagnosticsInfo } from "@shared/types/ipc/system";
import type {
  CompositeMemorySnapshot,
  RendererTerminalBufferSlice,
  TerminalWorkloadSlice,
} from "@shared/types/memoryAccounting";
import type { Project } from "@shared/types";
import { parseHostScopedKey } from "@shared/types/remoteHosts";
import { currentHostId, hostScopedKey } from "@/hooks/useHostPlatform";
import {
  type TrendDirection,
  type MemoryThresholds,
  FALLBACK_THRESHOLDS,
  computeThresholds,
  getMemoryState,
  getTrendDirection,
  formatMemory,
  formatProcessLabel,
} from "./ProjectResourceBadge.utils";
import { pluralize, pluralNoun } from "@/lib/pluralize";
import { formatAgo, formatBufferEstimate } from "./processesView";
import { useClosedTerminalProcessNotice } from "@/hooks/app/useClosedTerminalProcessNotice";
import { useProcessesDialogStore } from "@/store/processesDialogStore";
import { topmostOpenModal } from "@/lib/openModalFocus";
import { isLivePluginTask, usePluginTaskStore } from "@/store/pluginTaskStore";
import { PluginTaskList } from "@/components/Plugin/PluginTaskList";

const MAX_SAMPLES = 12;
const BADGE_POLL_MS = 10_000;
const POPOVER_POLL_MS = 4_000;
const SAMPLES_PER_MIN = 60_000 / BADGE_POLL_MS;
// Cadence for advancing the "updated Ns ago" freshness label while the popover is open.
const FRESHNESS_TICK_MS = 1_000;
/** Popover data older than this gets an age line; below it the reading is simply current. */
const STALE_AFTER_SEC = 10;
/** Three badge polls: past this, the fallback app-memory reading has stalled. */
const APP_MEMORY_FRESH_MS = BADGE_POLL_MS * 3;

/**
 * The footer mark, in the app's existing activity vocabulary: filled means work
 * in flight, a hollow ring means idle. `ActivityLight` established that pairing
 * so state survives WCAG 1.4.1 on shape alone, and reusing it here means the two
 * activity marks in the product agree instead of each inventing a language.
 *
 * `text-text-secondary` rather than a percentage of the body colour: the old
 * `bg-daintree-text/25` measured 2.02:1 against the footer in Daintree and
 * 1.66:1 in Bondi, under the 3:1 floor a graphical state indicator owes. This
 * token is the theme's own answer to "muted but readable" and is defined in all
 * fifteen.
 */
const WORKING_DOT_CLASS = "bg-text-secondary";
const IDLE_DOT_CLASS = "border border-text-secondary bg-transparent";

interface AggregateStats {
  runningProjects: number;
  /** Last measured app memory, or null before the first successful read. */
  totalMemoryMB: number | null;
  /**
   * The figure the warning thresholds compare, read alongside `totalMemoryMB`:
   * the GPU process at its resident size rather than its graphics footprint.
   */
  pressureMemoryMB: number | null;
  /**
   * Whether `totalMemoryMB` is recent enough to act on. A failed read keeps the
   * last figure but, once it is older than a few polls, the figure stops
   * counting: no warning, and "Unavailable" in the popover.
   */
  memoryFresh: boolean;
  memorySampledAt: number | null;
  projects: Array<{ id: string; name: string }>;
}

/**
 * Each read settles on its own: a field is absent until its collector's first
 * read settles, and null when the latest read failed — never the popover.
 */
interface PopoverData {
  processMetrics?: ProcessMetricEntry[] | null;
  heapStats?: HeapStats | null;
  diagnosticsInfo?: DiagnosticsInfo | null;
  /** When the `diagnosticsInfo` on show was asked for. */
  diagnosticsInfoAt?: number;
}

type PopoverCollector = "processMetrics" | "heapStats" | "diagnosticsInfo" | "memorySnapshot";

/** The earliest of the given times, or null when none is known. */
function earliest(...times: Array<number | null>): number | null {
  let result: number | null = null;
  for (const time of times) {
    if (time !== null && (result === null || time < result)) result = time;
  }
  return result;
}

function settled<T>(result: PromiseSettledResult<T>, what: string): T | null {
  if (result.status === "fulfilled") return result.value;
  logError(`[ProjectResourceBadge] Failed to fetch ${what}`, result.reason);
  return null;
}

/**
 * One label/value line. Values are tabular so a column of them lines up. A
 * `hint` explains what the label counts; without one, a clipped label reveals
 * itself.
 */
function MemoryRow({ label, value, hint }: { label: string; value: string; hint?: string }) {
  const text = <span className="truncate text-text-secondary">{label}</span>;
  return (
    <div className="flex items-baseline justify-between gap-3 text-xs">
      {hint ? (
        // Forced on, so the hint is a tab stop as well as a hover: it carries
        // readings (a cached view's age, what a figure counts) that must reach
        // a keyboard user too.
        <TruncatedTooltip content={hint} isTruncated side="left">
          {text}
        </TruncatedTooltip>
      ) : (
        <TruncatedTooltip content={label}>{text}</TruncatedTooltip>
      )}
      <span className="shrink-0 tabular-nums text-text-primary">{value}</span>
    </div>
  );
}

/**
 * A block's heading, in the primary ink its rows' values use so it anchors the
 * labels under it rather than reading as one more of them. A `value` is the
 * block's total, on the heading's own line so it never reads as one more row.
 */
function SectionLabel({
  children,
  id,
  value,
}: {
  children: ReactNode;
  id?: string;
  value?: string;
}) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-xs font-medium text-text-primary">
      <span id={id} className="min-w-0 truncate">
        {children}
      </span>
      {value !== undefined && <span className="shrink-0 tabular-nums">{value}</span>}
    </div>
  );
}

/**
 * Which terminal slice to show: the live reading, then the values the pty-host
 * retained from its last successful sweep (present even on the first open after
 * a ps failure), then the last slice this renderer saw measured. Never a fake 0,
 * never a silently-dropped row.
 */
function pickWorkloads(
  workloads: TerminalWorkloadSlice | null,
  lastGood: TerminalWorkloadSlice | null
): { shown: TerminalWorkloadSlice | null; note: string | null } {
  const measured = workloads?.available ? workloads : null;
  const retained =
    measured === null &&
    workloads !== null &&
    workloads.sampledAt > 0 &&
    (workloads.totalMemoryMb > 0 || workloads.processCount > 0)
      ? workloads
      : null;
  const shown = measured ?? retained ?? lastGood;
  const note = measured?.stale
    ? `Last sampled ${Math.max(1, Math.round((measured.ageMs ?? 0) / 1000))}s ago`
    : measured === null && shown !== null
      ? "Process table unavailable — showing last reading"
      : workloads !== null && !workloads.available
        ? "Process table unavailable"
        : null;
  return { shown, note };
}

function MemorySummary({
  appMemoryMB,
  workloads,
  workloadNote,
  systemAvailableMB,
}: {
  appMemoryMB: number | null;
  workloads: TerminalWorkloadSlice | null;
  workloadNote: string | null;
  systemAvailableMB: number | null;
}) {
  return (
    <div className="space-y-1">
      <MemoryRow
        label="Daintree app"
        value={appMemoryMB !== null ? formatMemory(appMemoryMB) : "Unavailable"}
      />
      {/* Always a row once the first read settles: a snapshot that fails from
          the start reads "Unavailable" here rather than dropping the line. */}
      <MemoryRow
        label="Terminal programs"
        hint="Dev servers, agents and tools your terminals started"
        value={workloads !== null ? formatMemory(workloads.totalMemoryMb) : "Unavailable"}
      />
      {workloadNote !== null && (
        <div className="flex items-center gap-1 text-2xs text-text-secondary">
          <TriangleAlert
            className="h-3 w-3 shrink-0 text-status-warning"
            data-resource-glyph=""
            aria-hidden="true"
          />
          {workloadNote}
        </div>
      )}
      {systemAvailableMB !== null && (
        <MemoryRow label="Available on this machine" value={formatMemory(systemAvailableMB)} />
      )}
    </div>
  );
}

const BUFFER_ESTIMATE_HINT =
  "Estimated from each terminal's buffer lines × columns × 12 bytes per cell, not measured. Already part of the Daintree app figure above";

/**
 * Renderer terminal buffers per project view, cached views included (#14213).
 * A cached view shows the counts it reported on its way into the cache; one
 * that never reported says so instead of reading as empty.
 */
function TerminalBufferBreakdown({
  slice,
  projectNames,
}: {
  slice: RendererTerminalBufferSlice;
  projectNames: ReadonlyMap<string, string>;
}) {
  if (slice.views.length === 0) return null;

  // Views are keyed host-scoped (`host:project` for a remote project) and
  // span every window, while the project list is this window's host's, by
  // bare id. Matching on the full key keeps a bare-id collision on another
  // host from borrowing a name here.
  const scopedNames = new Map<string, string>();
  for (const [id, name] of projectNames) scopedNames.set(hostScopedKey(id), name);

  const rows = slice.views
    .map((view) => {
      const { hostId } = parseHostScopedKey(view.projectId);
      const name =
        scopedNames.get(view.projectId) ??
        (hostId !== currentHostId() ? `Project on ${hostId}` : "Unknown project");
      const cached = view.state === "cached" ? "cached" : null;
      // Last-known counts carry their age whether the view is cached or an
      // active one stopped answering; a fresh reading needs none.
      const age =
        view.status === "last-known" && view.ageMs !== null
          ? cached
            ? `cached ${formatAgo(view.ageMs)}`
            : `from ${formatAgo(view.ageMs)}`
          : cached;
      return {
        key: String(view.webContentsId),
        label: name,
        // The age is detail about the reading, not part of the name: appended,
        // it truncated both together.
        hint: age ? `${name} · ${age}` : undefined,
        bytes: view.estimatedBytes,
      };
    })
    .sort(
      (a, b) =>
        Number(a.bytes === null) - Number(b.bytes === null) ||
        (b.bytes ?? 0) - (a.bytes ?? 0) ||
        a.label.localeCompare(b.label)
    );

  return (
    <div className="space-y-1" data-testid="terminal-buffer-breakdown">
      <TruncatedTooltip content={BUFFER_ESTIMATE_HINT} isTruncated side="left">
        <div className="rounded-[var(--radius-sm)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent-primary">
          <SectionLabel
            value={
              slice.estimatedBytes !== null
                ? formatBufferEstimate(slice.estimatedBytes)
                : "Unavailable"
            }
          >
            {slice.complete ? "Terminal buffers, est." : "Terminal buffers, est. (partial)"}
          </SectionLabel>
        </div>
      </TruncatedTooltip>
      {rows.map((row) => (
        <MemoryRow
          key={row.key}
          label={row.label}
          hint={row.hint}
          value={row.bytes !== null ? formatBufferEstimate(row.bytes) : "Unavailable"}
        />
      ))}
    </div>
  );
}

/** Rows shown before the list folds; the heaviest consumers are what a glance is for. */
const PROJECT_ROWS_FOLDED = 5;

/**
 * Terminal memory per project, heaviest first, from the same snapshot as the
 * "Terminal programs" total so the two can never disagree about what they
 * measured or when.
 *
 * It used to list every registered project from a second, separate read —
 * thirteen "0 terms ~0MB" rows in a real twenty-project session — and suffix
 * each with its top process, which on macOS is a full executable path because
 * `ps -o comm` reports one. Idle projects now have no row, and the process
 * detail lives nowhere in the summary.
 */
function ProjectBreakdown({
  workloads,
  projectNames,
}: {
  workloads: TerminalWorkloadSlice;
  projectNames: ReadonlyMap<string, string>;
}) {
  const [showAll, setShowAll] = useState(false);

  const rows = workloads.byProject
    .filter((entry) => entry.terminalCount > 0 || entry.memoryMb > 0)
    .map((entry) => ({
      key: entry.projectId ?? "__unassigned__",
      name:
        entry.projectId === null
          ? "Other terminals"
          : (projectNames.get(entry.projectId) ?? "Unknown project"),
      memoryMb: entry.memoryMb,
      // Unassigned terminals sort last whatever their size: they are the
      // remainder, not a project competing for the top of the list.
      unassigned: entry.projectId === null,
    }))
    .sort(
      (a, b) =>
        Number(a.unassigned) - Number(b.unassigned) ||
        b.memoryMb - a.memoryMb ||
        a.name.localeCompare(b.name)
    );

  if (rows.length === 0) return null;

  const folded = rows.length > PROJECT_ROWS_FOLDED + 1;
  const visible = folded && !showAll ? rows.slice(0, PROJECT_ROWS_FOLDED) : rows;

  return (
    <div className="space-y-1">
      <SectionLabel>Terminal memory by project</SectionLabel>
      <div id="resource-project-rows" className="space-y-1">
        {visible.map((row) => (
          <MemoryRow key={row.key} label={row.name} value={formatMemory(row.memoryMb)} />
        ))}
      </div>
      {folded && (
        <Button
          variant="ghost"
          size="xs"
          onClick={() => setShowAll((prev) => !prev)}
          aria-expanded={showAll}
          aria-controls="resource-project-rows"
          className="-mx-1 px-1 min-h-6 h-auto text-2xs justify-start"
        >
          <ChevronRight
            data-animated-chevron
            className={cn(
              "h-3 w-3 shrink-0 transition-transform duration-150 ease-out",
              showAll && "rotate-90"
            )}
            aria-hidden="true"
          />
          {/* Stable, as toggle labels are: the chevron and aria-expanded carry
              the state. No count, because the list can hold an unassigned-
              terminals row that the footer's "N projects active" never counts. */}
          Show all
        </Button>
      )}
    </div>
  );
}

function ProcessTable({ metrics }: { metrics: ProcessMetricEntry[] }) {
  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-xs font-medium text-text-primary">Daintree processes</span>
        <span className="flex shrink-0 gap-2 text-2xs text-text-secondary">
          <span className="w-14 text-right">Memory</span>
          <span className="w-10 text-right">CPU</span>
        </span>
      </div>
      <div className="space-y-px">
        {metrics.map((proc) => {
          const label = formatProcessLabel(proc);
          return (
            <div
              key={proc.pid}
              className="flex items-baseline justify-between gap-2 text-2xs tabular-nums"
            >
              {/* Always on offer, not only when clipped: the PID is what
                  matches the row to the OS's own process list. */}
              <TruncatedTooltip content={`${label} (${proc.pid})`} isTruncated side="left">
                <span className="min-w-0 truncate text-text-secondary">{label}</span>
              </TruncatedTooltip>
              <span className="flex shrink-0 gap-2 text-text-primary">
                <span className="w-14 text-right">{formatMemory(proc.memoryMB)}</span>
                <span className="w-10 text-right">{proc.cpuPercent}%</span>
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Everything a developer chasing a leak wants and nobody glancing at the
 * footer does: per-process memory and CPU, the main process's JS heap, uptime,
 * the memory trend and event-loop lag. Folded by default.
 */
function DiagnosticsSection({
  diagnosticsInfo,
  processMetrics,
  heapStats,
  trend,
  trendSamples,
  bufferSlice,
  projectNames,
}: {
  diagnosticsInfo: DiagnosticsInfo | null | undefined;
  processMetrics: ProcessMetricEntry[] | null | undefined;
  heapStats: HeapStats | null | undefined;
  trend: TrendDirection;
  trendSamples: number[];
  bufferSlice: RendererTerminalBufferSlice | null;
  projectNames: ReadonlyMap<string, string>;
}) {
  const [expanded, setExpanded] = useState(false);

  const trendDeltaMB =
    trendSamples.length >= 2 ? trendSamples[trendSamples.length - 1]! - trendSamples[0]! : 0;
  // The window is the span the samples actually cover — one poll interval
  // between each — not a fixed two minutes: a freshly opened popover has
  // seconds of history, not minutes.
  const windowSec = Math.max(0, trendSamples.length - 1) * (BADGE_POLL_MS / 1000);
  const windowLabel = windowSec < 90 ? `${windowSec}s` : `${Math.round(windowSec / 60)} min`;
  const trendText =
    trend === "up"
      ? `Grew ${formatMemory(Math.abs(trendDeltaMB))} in ${windowLabel}`
      : trend === "down"
        ? `Fell ${formatMemory(Math.abs(trendDeltaMB))} in ${windowLabel}`
        : "Stable";

  return (
    <div className="space-y-2">
      <Button
        variant="ghost"
        size="xs"
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
        aria-controls="resource-diagnostics"
        className="-mx-1 px-1 min-h-6 h-auto text-2xs justify-start"
      >
        <ChevronRight
          data-animated-chevron
          className={cn(
            "h-3 w-3 shrink-0 transition-transform duration-150 ease-out",
            expanded && "rotate-90"
          )}
          aria-hidden="true"
        />
        Diagnostics
      </Button>
      {expanded && (
        <div id="resource-diagnostics" className="space-y-3">
          {/* A row whose first read is still out is left off rather than
              called Unavailable: the reads land one by one now, and waiting
              is not failing. */}
          <div className="space-y-1">
            <MemoryRow label="App memory trend" value={trendText} />
            {heapStats !== undefined && (
              <MemoryRow
                label="Main process JS heap"
                value={
                  heapStats
                    ? `${formatMemory(heapStats.usedMB)} of ${formatMemory(heapStats.limitMB)}`
                    : "Unavailable"
                }
              />
            )}
            {diagnosticsInfo !== undefined && (
              <MemoryRow
                label="Uptime"
                value={
                  diagnosticsInfo
                    ? formatElapsedDuration(diagnosticsInfo.uptimeSeconds * 1000)
                    : "Unavailable"
                }
              />
            )}
            {diagnosticsInfo && diagnosticsInfo.eventLoopP99Ms > 50 && (
              <MemoryRow
                label="Event loop delay (p99)"
                value={`${diagnosticsInfo.eventLoopP99Ms} ms`}
              />
            )}
          </div>
          {bufferSlice && (
            <TerminalBufferBreakdown slice={bufferSlice} projectNames={projectNames} />
          )}
          {processMetrics ? (
            <ProcessTable metrics={processMetrics} />
          ) : processMetrics === null ? (
            <div className="text-2xs text-text-secondary">Process list unavailable</div>
          ) : null}
        </div>
      )}
    </div>
  );
}

interface ProjectResourceBadgeProps {
  /**
   * Whether Daintree is currently holding the machine awake. Drives the
   * popover's explanation only — never the mark.
   *
   * It looked like the right source for "is Daintree working", since main
   * raises the blocker while agents work. It is not: `isAllowedByPolicy` is
   * `enabled && (!onBatteryPower || config.onBattery)`, and `onBattery`
   * defaults to false — so on an unplugged laptop the hold is released while
   * agents keep working, and the mark would have read idle through an entire
   * session. The hold is the FSM's verdict *plus* a power policy; the mark
   * wants the verdict alone.
   */
  holdingWakeLock?: boolean;
  /** Pinned to the right of the row — the footer puts Run command here. */
  trailing?: ReactNode;
}

export function ProjectResourceBadge({
  holdingWakeLock = false,
  trailing,
}: ProjectResourceBadgeProps = {}) {
  const [stats, setStats] = useState<AggregateStats>({
    runningProjects: 0,
    totalMemoryMB: null,
    pressureMemoryMB: null,
    memoryFresh: false,
    memorySampledAt: null,
    projects: [],
  });
  const [isLoading, setIsLoading] = useState(true);
  const [open, setOpen] = useState(false);
  const [popoverData, setPopoverData] = useState<PopoverData>({});
  // Undefined until the first snapshot read settles, null when the latest failed.
  const [memorySnapshot, setMemorySnapshot] = useState<CompositeMemorySnapshot | null>();
  // Last workload slice that was actually measured — survives unavailable
  // reads so the popover degrades to "showing last reading" instead of
  // dropping to a fake 0 or hiding a previously-shown row.
  const [lastGoodWorkloads, setLastGoodWorkloads] = useState<TerminalWorkloadSlice | null>(null);
  // When the popover asked for the readings above: the snapshot on show (set
  // only by a read that succeeded) and the last good workload slice.
  const [popoverSampledAt, setPopoverSampledAt] = useState<number | null>(null);
  const [lastGoodWorkloadsAt, setLastGoodWorkloadsAt] = useState<number | null>(null);
  const [nowTs, setNowTs] = useState(() => Date.now());
  const [thresholds, setThresholds] = useState<MemoryThresholds>(FALLBACK_THRESHOLDS);
  const samplesRef = useRef<number[]>([]);
  // The popover's reads still out, one slot per collector. Held for the
  // badge's lifetime rather than one opening, so closing and reopening around
  // a stalled read can't stack a second call on the same collector.
  const popoverReadsInFlightRef = useRef<Set<PopoverCollector> | null>(null);
  const popoverContentRef = useRef<HTMLDivElement>(null);
  const readoutRef = useRef<HTMLButtonElement>(null);
  // The dialog is the view's (`ProcessesDialogHost`), so the palette can open
  // it too. However it opened, a close whose opener has gone comes back here,
  // unless a modal is still open underneath: the dialog falls back into it.
  useEffect(() => {
    const fallback = () =>
      readoutRef.current?.isConnected && !topmostOpenModal(null) ? readoutRef.current : null;
    const store = useProcessesDialogStore.getState();
    store.setFallbackFocus(fallback);
    return () => {
      if (useProcessesDialogStore.getState().fallbackFocus === fallback) {
        useProcessesDialogStore.getState().setFallbackFocus(null);
      }
    };
  }, []);
  useClosedTerminalProcessNotice(() => {
    if (!useProcessesDialogStore.getState().open()) return false;
    setOpen(false);
    return true;
  });
  // Set while the popover closes into the processes dialog: the popover's own
  // close-time restore would otherwise pull focus back to the readout from
  // under the modal that just took it.
  const handingOffRef = useRef(false);
  // A handoff whose close never reached close-autofocus (reopened mid-exit)
  // must not swallow the next ordinary close's focus restore.
  useEffect(() => {
    if (open) handingOffRef.current = false;
  }, [open]);
  // Mirror into state so JSX doesn't read the ref during render (React Compiler).
  const [samples, setSamples] = useState<number[]>([]);

  /**
   * How many agents the FSM currently calls working, across every project.
   *
   * Read straight off the store rather than through `fetchStats`: the stats
   * push arrives on its own channel, so the mark turns over as soon as an agent
   * starts or settles instead of trailing the badge's 10s poll. It costs no
   * extra IPC — `ProjectStatusMap` already carries this for every project.
   *
   * This is the same passive PTY heuristic the keep-awake service runs on, so
   * it is no less trustworthy than the hold it replaced, and it has neither the
   * battery policy nor the enabled flag sitting in front of it.
   */
  const activeAgents = useProjectStatsStore((state) => {
    let total = 0;
    for (const entry of Object.values(state.stats)) total += entry.activeAgentCount ?? 0;
    return total;
  });

  /**
   * Tasks plugins run through `host.tasks` (#13819). A running one is work in
   * flight like an agent's, so it turns the mark over too, and the popover
   * lists every one with its Cancel. An interrupted task stays listed until
   * dismissed, but it isn't work.
   */
  const pluginTasks = usePluginTaskStore((state) => state.tasks);
  useEffect(() => {
    usePluginTaskStore.getState().init();
  }, []);
  const livePluginTasks = pluginTasks.filter(isLivePluginTask).length;

  // The warning reads the same fresh-or-nothing figure the popover shows, so a
  // stalled read can neither raise it nor hold it up.
  const memoryState =
    stats.memoryFresh && stats.pressureMemoryMB !== null
      ? getMemoryState(stats.pressureMemoryMB, thresholds)
      : "normal";
  const trend = getTrendDirection(samples, SAMPLES_PER_MIN);
  const projectNames = useMemo(
    () => new Map(stats.projects.map((p) => [p.id, p.name])),
    [stats.projects]
  );

  const systemAvailableMB = popoverData.diagnosticsInfo?.systemAvailableMB ?? null;

  const fetchStats = useCallback(async () => {
    try {
      const [projectsResult, metricsResult] = await Promise.allSettled([
        projectClient.getAll(),
        systemClient.getAppMetrics(),
      ]);
      // Without the project list there is nothing to count against.
      if (projectsResult.status === "rejected") throw projectsResult.reason;
      const projects = projectsResult.value;

      // A failed metrics read — rejected or reported unavailable — withholds
      // the memory figure, never a fake 0, but not the project count, which
      // comes from the stats store and has nothing to do with whether main
      // could read its own processes.
      const appMetrics = settled(metricsResult, "app metrics");
      const memoryMB = appMetrics && !appMetrics.unavailable ? appMetrics.totalMemoryMB : null;
      const pressureMB =
        appMetrics && !appMetrics.unavailable
          ? (appMetrics.pressureMemoryMB ?? appMetrics.totalMemoryMB)
          : null;

      const currentStats = useProjectStatsStore.getState().stats;
      let running = 0;
      for (const p of projects) {
        if ((currentStats[p.id]?.processCount ?? 0) > 0) running++;
      }

      const nextSamples =
        memoryMB === null
          ? samplesRef.current
          : [...samplesRef.current.slice(-(MAX_SAMPLES - 1)), memoryMB];

      return {
        nextSamples,
        runningProjects: running,
        totalMemoryMB: memoryMB,
        pressureMemoryMB: pressureMB,
        projects: projects.map((p: Project) => ({ id: p.id, name: p.name })),
      };
    } catch (error) {
      // A host window's link is down, or dropped mid-read: the connection
      // banner says so, and the next poll after it reconnects reads again.
      const linkDown =
        isClientAppError(error) &&
        (error.code === "HOST_DISCONNECTED" || error.code === "OUTCOME_UNKNOWN");
      if (!linkDown) {
        logError("[ProjectResourceBadge] Failed to fetch stats", error);
      }
      return null;
    }
  }, []);

  // Read total RAM once to scale the severity thresholds to the machine.
  useEffect(() => {
    let cancelled = false;
    void systemClient
      .getHardwareInfo()
      .then((info) => {
        if (!cancelled) setThresholds(computeThresholds(info.totalMemoryBytes));
      })
      .catch((error) => {
        logError("[ProjectResourceBadge] Failed to fetch hardware info", error);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let interval: ReturnType<typeof setInterval> | null = null;
    // Suppression starts a new epoch. A request in flight across one is stale by
    // an unbounded amount, so it must neither be applied on the other side nor
    // coalesce against the resume refresh.
    let generation = 0;
    let inFlightGen: number | null = null;

    // Two independent suppressions, AND'd. `document.hidden` catches a
    // minimized/occluded window; it cannot catch a cached project view, which
    // keeps reporting "visible" because caching is `removeChildView` +
    // `setVisible(false)` and Chromium tracks occlusion per BrowserWindow
    // (#11212). Polling a cached view charges main a full process-table walk
    // per interval for a readout nobody can see.
    const shouldPoll = () => !document.hidden && !isProjectViewCached();

    const runFetch = async () => {
      // Re-checked here, not just where the interval is cleared: this runs from
      // the resume paths too, and clearing an interval can't retract a callback
      // the event loop has already picked up.
      if (cancelled || !shouldPoll()) return;
      // Skip if a poll from this epoch is still in flight so a slow IPC
      // round-trip can't stack overlapping calls or write results out of order.
      // Scoped to the epoch: a request stranded by a pause must not hold the
      // resume's immediate refresh hostage for a whole interval.
      if (inFlightGen === generation) return;
      const gen = generation;
      inFlightGen = gen;
      try {
        const result = await fetchStats();
        // A result that lands after its epoch closed carries a pre-pause
        // reading, and the resume already cleared the trend window it would
        // seed — dropping it is the other half of that discard.
        if (cancelled || gen !== generation || !result) return;
        samplesRef.current = result.nextSamples;
        setSamples(result.nextSamples);
        const now = Date.now();
        setStats((prev) => {
          const sampledAt = result.totalMemoryMB !== null ? now : prev.memorySampledAt;
          return {
            runningProjects: result.runningProjects,
            totalMemoryMB: result.totalMemoryMB ?? prev.totalMemoryMB,
            pressureMemoryMB: result.pressureMemoryMB ?? prev.pressureMemoryMB,
            memorySampledAt: sampledAt,
            memoryFresh: sampledAt !== null && now - sampledAt <= APP_MEMORY_FRESH_MS,
            projects: result.projects,
          };
        });
        setIsLoading(false);
      } finally {
        if (inFlightGen === gen) inFlightGen = null;
      }
    };

    const stopInterval = () => {
      if (interval === null) return;
      clearInterval(interval);
      interval = null;
      generation++;
    };

    // Single entry point for both gates so a repeated signal — visible while
    // already visible, `revealed` right after `active` — can't stack intervals
    // or double-fetch. The interval handle is the polling-state sentinel.
    const syncPolling = () => {
      if (!shouldPoll()) {
        stopInterval();
        return;
      }
      if (interval !== null) return;

      // The poll pauses while suppressed, so pre-pause samples are arbitrarily
      // old relative to the resumed cadence — drop them so the trend slope
      // isn't computed across the gap.
      if (samplesRef.current.length > 0) {
        samplesRef.current = [];
        setSamples([]);
      }
      // Arm the sentinel before the immediate fetch so a signal arriving during
      // that round-trip sees polling as already started.
      interval = setInterval(() => void runFetch(), BADGE_POLL_MS);
      void runFetch();
    };

    const handleVisibility = () => syncPolling();
    // Resume on any non-cached phase, not just `revealed`: a switch superseded
    // mid-flight only ever reaches `active`, and keying resume on `revealed`
    // would leave a reactivated view demoted forever.
    const offViewLifecycle = subscribeProjectViewLifecycle(() => syncPolling());

    document.addEventListener("visibilitychange", handleVisibility);
    // Not an early return when already cached — that would skip the
    // subscription above and strand the badge. `syncPolling` declines instead.
    syncPolling();

    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", handleVisibility);
      offViewLifecycle();
      stopInterval();
    };
  }, [fetchStats]);

  // The popover's own 4s poll and 1s freshness tick are gated on `open` alone,
  // and caching a view is `removeChildView` + `setVisible(false)` — no
  // interaction inside this document, so Radix never sees a dismiss. Left open,
  // it would out-poll the badge loop gated above in a view nobody can see.
  // Closing is also what the switch implies: the user left this project.
  useEffect(
    () =>
      subscribeProjectViewLifecycle((phase) => {
        if (phase === "cached") setOpen(false);
      }),
    []
  );

  // Stale-while-revalidate: keep the last snapshot across closes so reopening
  // shows data instantly; the poll below refreshes it silently.
  //
  // Each collector reads and lands on its own. A tick starts only the
  // collectors with no read still out, so however long one stalls the poll
  // holds at most one call per collector, the stalled one holds up nothing
  // else, and no read can land after a newer one of its kind. Batched, a late
  // tick overwrote the newer one and took a fresh timestamp with it.
  useEffect(() => {
    if (!open) return;

    if (popoverReadsInFlightRef.current === null) popoverReadsInFlightRef.current = new Set();
    const inFlight = popoverReadsInFlightRef.current;

    // A read still out when the popover closes lands anyway: it is still the
    // newest of its kind, and its slot is what kept a reopen from asking again.
    const read = async <T,>(
      collector: PopoverCollector,
      request: () => Promise<T>,
      land: (value: T | null, requestedAt: number) => void,
      what?: string
    ) => {
      if (inFlight.has(collector)) return;
      inFlight.add(collector);
      const requestedAt = Date.now();
      let value: T | null = null;
      let failed = false;
      let failure: unknown;
      try {
        value = await request();
      } catch (error) {
        failed = true;
        failure = error;
      }
      // Released and landed before anything else can throw.
      inFlight.delete(collector);
      land(value, requestedAt);
      if (failed && what) logError(`[ProjectResourceBadge] Failed to fetch ${what}`, failure);
    };

    const fetchPopoverData = () => {
      // Guarded in the body, not only by the `open` teardown: closing on the
      // cached phase costs a render pass, so a tick already queued when the
      // view cached would still fire, and a hidden window suppresses nothing
      // here at all — Radix keeps the popover open across both.
      if (document.hidden || isProjectViewCached()) return;
      void read(
        "processMetrics",
        () => systemClient.getProcessMetrics(),
        (processMetrics) => setPopoverData((prev) => ({ ...prev, processMetrics })),
        "process metrics"
      );
      void read(
        "heapStats",
        () => systemClient.getHeapStats(),
        (heapStats) => setPopoverData((prev) => ({ ...prev, heapStats })),
        "heap stats"
      );
      void read(
        "diagnosticsInfo",
        () => systemClient.getDiagnosticsInfo(),
        (diagnosticsInfo, requestedAt) =>
          setPopoverData((prev) => ({ ...prev, diagnosticsInfo, diagnosticsInfoAt: requestedAt })),
        "diagnostics info"
      );
      void read(
        "memorySnapshot",
        () => systemClient.getMemorySnapshot(),
        (snapshot, requestedAt) => {
          // A failed snapshot read clears the live slice so old readings can't
          // masquerade as current; last-good values still render via
          // lastGoodWorkloads with their "showing last reading" note.
          setMemorySnapshot(snapshot);
          if (snapshot === null) return;
          if (snapshot.terminalWorkloads.available) {
            setLastGoodWorkloads(snapshot.terminalWorkloads);
            setLastGoodWorkloadsAt(requestedAt);
          }
          setPopoverSampledAt(requestedAt);
        }
      );
    };

    fetchPopoverData();
    const interval = setInterval(fetchPopoverData, POPOVER_POLL_MS);

    return () => clearInterval(interval);
  }, [open]);

  // Tick a 1s clock while the popover is open so the "updated Ns ago" label
  // advances and a stalled metric path reveals itself instead of looking fresh.
  useEffect(() => {
    if (!open) return;
    setNowTs(Date.now());
    const tick = setInterval(() => setNowTs(Date.now()), FRESHNESS_TICK_MS);
    return () => clearInterval(tick);
  }, [open]);

  const isWorking = activeAgents > 0 || livePluginTasks > 0;

  // The row used to vanish whenever nothing was running, which made "idle" and
  // "this strip isn't here" the same picture — and idle is half of the question
  // the footer exists to answer. It now stays put once the first read lands and
  // says so.
  //
  // `|| isWorking` because the two halves arrive on different channels: the
  // count comes from the memory poll, agent activity from the stats push. A
  // machine whose metrics read is failing would otherwise hide known activity
  // behind an unrelated outage.
  const showReadout = !isLoading || isWorking;

  // The Popover root outlives its trigger, and Radix's anchor ref never clears
  // on unmount — so an open popover would stay anchored to a detached node with
  // nowhere to return focus. Close it ourselves when the readout goes away.
  useEffect(() => {
    if (!showReadout) setOpen(false);
  }, [showReadout]);

  if (!showReadout) {
    // The readout waits for its first read, but whatever the footer pinned
    // beside it must not: Run command has nothing to do with whether the
    // metrics read has landed or failed.
    return (
      <>
        {trailing != null && (
          <div
            data-sidebar-status-bar=""
            className="flex items-center justify-end shrink-0 w-full min-h-11 px-2"
          >
            {trailing}
          </div>
        )}
      </>
    );
  }

  // The count is a separate fact from the activity state and stays in words;
  // the mark carries working versus idle.
  //
  // The empty-count branch reads from `isWorking`, not from the count alone.
  // The mark turns over on the stats push while the count waits on the 10s
  // memory poll, so the first agent started after an idle spell put a filled
  // mark beside the word "Idle" for up to ten seconds — the label contradicting
  // the mark right beside it. Both now come from the same verdict.
  const readoutLabel =
    stats.runningProjects > 0
      ? `${pluralize(stats.runningProjects, "project")} active`
      : isWorking
        ? "Working"
        : "Idle";

  // What assistive technology gets. The mark is the only thing that shows the
  // working state visually, so without spelling it out here a session that goes
  // from working to idle with its project count unchanged announces nothing.
  const announcement =
    stats.runningProjects > 0 ? `${isWorking ? "Working" : "Idle"}, ${readoutLabel}` : readoutLabel;

  // The snapshot's own measurement when it has one. Otherwise the badge's
  // 10s read of the same `getAppMetrics` source, but only while that read is
  // itself recent: a metrics path that has stalled shows "Unavailable" rather
  // than a number that silently stopped moving.
  const appMemoryMB = memorySnapshot?.electron.available
    ? memorySnapshot.electron.totalWorkingSetMb
    : stats.memoryFresh
      ? stats.totalMemoryMB
      : null;
  // The total above counts the GPU process's graphics footprint, which the
  // thresholds were never tuned for (#13637), so the warning follows the
  // badge's own pressure reading rather than that total.
  const popoverMemoryState = memoryState;

  const { shown: shownWorkloads, note: workloadNote } = pickWorkloads(
    memorySnapshot?.terminalWorkloads ?? null,
    lastGoodWorkloads
  );

  // The Memory heading dates the oldest figure shown under it, each by when the
  // popover asked for it: a read that stalls ages instead of arriving looking
  // fresh, a failed read freshens nothing, and a retained figure keeps its own
  // date. The workload sweep's age stays with its note, since the pty-host
  // backs off when idle and dating the heading by it would call a healthy
  // reading old; the badge's fallback app figure has its own freshness gate.
  const memoryReadAt =
    memorySnapshot === undefined
      ? null
      : earliest(
          memorySnapshot?.electron.available ? popoverSampledAt : null,
          shownWorkloads === null
            ? null
            : shownWorkloads === memorySnapshot?.terminalWorkloads
              ? popoverSampledAt
              : lastGoodWorkloadsAt,
          systemAvailableMB !== null ? (popoverData.diagnosticsInfoAt ?? null) : null
        );
  const ageSec =
    memoryReadAt !== null ? Math.max(0, Math.round((nowTs - memoryReadAt) / 1000)) : null;
  // Silent while fresh. The popover polls every 4s, so "Updated just now" on
  // every open said nothing; an age only earns its line once the reads stall.
  const ageLabel = ageSec !== null && ageSec >= STALE_AFTER_SEC ? `Updated ${ageSec}s ago` : null;

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        {/* The footer owns the surface and the top divider; this row is its
          bottom line, with the readout on the left and whatever the footer
          pins to the right. 44px, the dock's height beside it, so the two
          bottom rails share one centre line; the controls are inset 28px
          boxes whose text lands on the column's 16px edge. */}
        <div
          data-sidebar-status-bar=""
          className="flex items-center gap-1 shrink-0 w-full min-h-11 px-2"
        >
          <PopoverTrigger asChild>
            <button
              ref={readoutRef}
              type="button"
              data-status-readout=""
              aria-label={`${announcement}${
                memoryState === "critical" ? ", high app memory" : ""
              } — open resource usage`}
              className="group/readout h-7 px-2 rounded-[var(--radius-md)] flex items-center flex-1 min-w-0 hover:bg-overlay-soft data-[state=open]:bg-overlay-soft transition-colors cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-primary"
            >
              <div className="flex items-center gap-2 min-w-0">
                {/* Decorative: the working/idle state it encodes is carried in
                  words by the label and the live region, so announcing the mark
                  as well would say everything twice. */}
                <SidebarFooterGlyph>
                  <span
                    key={`${isWorking}-${memoryState}`}
                    aria-hidden="true"
                    data-working={isWorking ? "true" : "false"}
                    className={`status-mark inline-flex h-2 w-2 rounded-full shrink-0 ${
                      isWorking ? WORKING_DOT_CLASS : IDLE_DOT_CLASS
                    } animate-diagnostics-flash`}
                  />
                </SidebarFooterGlyph>
                <span className="text-2xs tabular-nums text-text-secondary font-medium truncate group-hover/readout:text-text-primary group-data-[state=open]/readout:text-text-primary">
                  {/* The row shares its width with Run command, so below 280px
                    the count drops "active" ("7 projects") rather than
                    truncating mid-word. It keeps its noun: "7 active" sat under
                    the cards' own terminal counts and read as one more of them.
                    One string either way, so the text never exists twice. */}
                  {stats.runningProjects > 0 ? (
                    <>
                      {`${stats.runningProjects} ${pluralNoun(stats.runningProjects, "project")}`}
                      <span className="@max-[280px]/footer:hidden">{" active"}</span>
                    </>
                  ) : (
                    readoutLabel
                  )}
                </span>
                {memoryState === "critical" && (
                  // The glyph alone on the row, inside the control it explains:
                  // a worded chip left 320px with "4 a…", and a glyph outside the
                  // button was a warning nothing happened on clicking.
                  <TriangleAlert
                    data-testid="sidebar-status-items"
                    className="h-3 w-3 shrink-0 text-status-warning"
                    data-resource-glyph=""
                    aria-hidden="true"
                  />
                )}
              </div>
            </button>
          </PopoverTrigger>
          {/* The live region is a sibling of the trigger, not its child and not
            its ancestor. Wrapping the button would re-announce the whole strip
            on every press; nesting the region inside it puts a live region in a
            control's own subtree. Visually redundant with the label above, so
            it is screen-reader only. */}
          <span role="status" className="sr-only">
            {announcement}
          </span>
          {trailing}
        </div>
        <PopoverContent
          side="top"
          align="start"
          aria-labelledby={
            pluginTasks.length > 0
              ? "plugin-tasks-title resource-usage-title"
              : "resource-usage-title"
          }
          // Focus the popover itself, not its first control. Radix's default
          // landed on the keep-awake row and painted a ring on a settings link
          // nobody had reached for; leaving focus on the readout instead strands
          // keyboard users, because the content is portalled to the end of the
          // document and Tab from the readout never reaches it.
          ref={popoverContentRef}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            popoverContentRef.current?.focus({ preventScroll: true, focusVisible: false });
          }}
          onCloseAutoFocus={(event) => {
            if (!handingOffRef.current) return;
            handingOffRef.current = false;
            event.preventDefault();
          }}
          className="w-72 max-h-[var(--radix-popover-content-available-height)] overflow-y-auto p-3"
        >
          <div className="space-y-3">
            {/* First, and independent of the memory read: work that can be
              cancelled is the most actionable thing here. */}
            {pluginTasks.length > 0 && (
              <div className="space-y-1.5 border-b border-divider pb-2">
                <SectionLabel id="plugin-tasks-title">Plugin tasks</SectionLabel>
                {/* Up to 16 tasks a plugin, several plugins: the list scrolls
                  rather than pushing the popover past the window. */}
                <div className="max-h-60 overflow-y-auto">
                  <PluginTaskList tasks={pluginTasks} />
                </div>
              </div>
            )}
            <div className="space-y-1.5">
              {popoverMemoryState === "critical" && (
                <div className="mb-1.5 flex items-start gap-1.5 text-2xs text-text-primary">
                  <TriangleAlert
                    className="mt-px h-3 w-3 shrink-0 text-status-warning"
                    data-resource-glyph=""
                    aria-hidden="true"
                  />
                  Daintree's own memory use is high for this machine
                </div>
              )}
              {/* Mounted before the data lands: it names the popover, and the
                popover takes focus on open, so a heading that waited for the
                first read left focus on an unnamed dialog. */}
              <div className="flex items-baseline justify-between gap-2">
                <SectionLabel id="resource-usage-title">Memory</SectionLabel>
                {ageLabel && <span className="text-2xs text-text-secondary">{ageLabel}</span>}
              </div>
              {/* Waits on the snapshot alone: the figures here are its, and the
                  machine-available row joins them whenever its own read lands. */}
              {memorySnapshot !== undefined ? (
                <MemorySummary
                  appMemoryMB={appMemoryMB}
                  workloads={shownWorkloads}
                  workloadNote={workloadNote}
                  systemAvailableMB={systemAvailableMB}
                />
              ) : (
                <Skeleton label="Loading resource details" className="space-y-1.5">
                  <SkeletonBone className="h-3 w-full" />
                  <SkeletonBone className="h-3 w-5/6" />
                  <SkeletonBone className="h-3 w-3/4" />
                </Skeleton>
              )}
            </div>
            {memorySnapshot !== undefined && (
              <>
                {shownWorkloads !== null && (
                  <ProjectBreakdown workloads={shownWorkloads} projectNames={projectNames} />
                )}
                {/* One line, not a paragraph: the caveat has to stay visible beside
                    the figures it qualifies, but it reads the same on every open. */}
                <p className="-mt-2 text-2xs leading-snug text-text-secondary">
                  Shared memory is counted in each process
                </p>
              </>
            )}
            {/* Mounted unconditionally: the list is its own read, so a failed
              memory read above must not hide the way to it. The two ways out sit
              together under their own rule, straight after the figures. */}
            <div className="-mt-1 space-y-0.5 border-t border-divider pt-2">
              <button
                type="button"
                onClick={() => {
                  // A refused open leaves the popover up rather than closing it
                  // into a dialog that never takes focus.
                  if (!useProcessesDialogStore.getState().open()) return;
                  handingOffRef.current = true;
                  setOpen(false);
                }}
                data-testid="open-processes-dialog"
                className="-mx-1 flex min-h-6 w-[calc(100%+0.5rem)] cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] px-1 text-left text-2xs text-text-secondary hover:bg-overlay-subtle hover:text-text-primary transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-primary"
              >
                <List className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">Running processes</span>
                <ChevronRight className="h-3 w-3 shrink-0" aria-hidden="true" />
              </button>
              {/* The keep-awake hold used to be a coffee cup pinned to the strip.
              Its state and settings route survive here as one line.

              Mounted unconditionally, with only its wording changing: the hold
              ends on main's schedule, so a row that appeared only while holding
              could vanish under a keyboard user mid-popover. */}
              <button
                type="button"
                onClick={() =>
                  void actionService.dispatch(
                    "app.settings.openTab",
                    { tab: "general", subtab: "overview", sectionId: "general-keep-awake" },
                    { source: "user" }
                  )
                }
                aria-label={`${
                  holdingWakeLock ? "Keeping this machine awake" : "Not keeping this machine awake"
                } — keep-awake settings`}
                className="-mx-1 flex min-h-6 w-[calc(100%+0.5rem)] cursor-pointer items-center gap-2 rounded-[var(--radius-sm)] px-1 text-left text-2xs text-text-secondary hover:bg-overlay-subtle hover:text-text-primary transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-primary"
              >
                <Coffee className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">
                  {holdingWakeLock
                    ? "Keeping this machine awake"
                    : "Not keeping this machine awake"}
                </span>
                <ChevronRight className="h-3 w-3 shrink-0" aria-hidden="true" />
              </button>
            </div>
            {/* Mounted from the start: each row inside waits on its own read,
                so a stalled collector can't hold back the ones that answered. */}
            <div className="border-t border-divider pt-2">
              <DiagnosticsSection
                diagnosticsInfo={popoverData.diagnosticsInfo}
                processMetrics={popoverData.processMetrics}
                heapStats={popoverData.heapStats}
                trend={trend}
                trendSamples={samples}
                bufferSlice={memorySnapshot?.rendererTerminalBuffers ?? null}
                projectNames={projectNames}
              />
            </div>
          </div>
        </PopoverContent>
      </Popover>
    </>
  );
}
