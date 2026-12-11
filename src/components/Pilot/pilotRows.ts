import type { FleetRunRow } from "@shared/types/ipc/fleet";
import { AGENT_BUCKET_LABEL } from "@/lib/agentStateVocabulary";
import type { FleetBand, FleetBandCounts } from "@/lib/fleetAttention";
import {
  bandForRun,
  canopyPlacingRun,
  isAgentReportedNeed,
  isDecisionsNeed,
  bandLabel,
  bandTimestamp,
  compareWithinBand,
  ATTENTION_FILTER_BANDS,
  emptyBandCounts,
  FINISHED_FILTER_BANDS,
  FLEET_BANDS,
  isAttentionBand,
  isDemandBand,
  WORKING_FILTER_BANDS,
} from "@/lib/fleetAttention";
import { agoPhrase, formatWaitAge, formatWakeTime } from "@/lib/projectRowStatus";
import { isFilterMatch } from "@/lib/projectSwitcherSearch";
import { composeTitledPanel } from "@/utils/terminalTitleDisplay";
import { deriveTerminalChrome, type TerminalChromeDescriptor } from "@/utils/terminalChrome";
import { worktreeLabels } from "@/lib/worktreeLabels";
import { canopyEvidenceParts, type CanopyEvidenceParts } from "@/lib/canopyRefinementPresentation";
import type { PluginAttentionRow } from "@/lib/pluginPanelAttention";

export interface PilotAgentRow {
  run: FleetRunRow;
  plugin?: undefined;
  band: FleetBand;
  /**
   * The title the panel header and tab strip show for this run, composed by
   * the app's one title pipeline rather than re-derived here.
   */
  title: string;
  /** Icon/colour identity, so the row renders the panel's own brand mark. */
  chrome: TerminalChromeDescriptor;
  /** Preset colour when the user picked one; the mark wears it like any other brand hex. */
  presetColor: string | undefined;
  /**
   * What the run is doing, in the same words the switcher uses for the same
   * state. Not drawn — the glyph says this now — but it carries the state into
   * the row's accessible name, which is where it may never stop being text.
   */
  statusLabel: string;
  /**
   * Worktree label, or null when it would only repeat the project name.
   *
   * Not drawn either: a scratch project's directory is a UUID, and the title
   * was truncating to make room for a string nobody can read. It stays on the
   * row because {@link filterPilotGroups} matches on it — typing a branch name
   * to find a run is useful whether or not the label is on screen.
   */
  worktreeLabel: string | null;
  /**
   * The row's ONE clock, compact, for the right-hand column.
   *
   * Which duration it measures depends on the band, because the useful
   * question does: a parked row is dated from the park, a quiet row from the
   * silence, everything else from its last transition. Null when the run
   * recorded nothing to measure.
   *
   * A quiet row used to draw two clocks — a mid-row `quiet 12m` chip and a
   * right-hand `47m` — with only the chip labelled, so the reader had to work
   * out which of the two the surface wanted them to act on. One column, one
   * number, and {@link ageLabel} names it where naming is what disambiguates.
   */
  age: string | null;
  /**
   * The word the age column wears in front of the number, or null when the
   * number needs no qualifier. Only `quiet` takes one: it is the one band
   * whose clock measures something other than "how long has it been like
   * this", and an unlabelled 12m beside a working glyph is the ambiguity the
   * chip was invented to solve in the first place.
   */
  ageLabel: string | null;
  /**
   * The age as a sentence, for the row's accessible name.
   *
   * Spelled out per band rather than left as a bare "2m ago": "waiting for 38
   * minutes" and "finished 38 minutes ago" are different facts, and a screen
   * reader given only the second half has to infer which one it just heard.
   */
  agePhrase: string | null;
  /**
   * The park's note, drawn on the row: a parked run's one line of intent is
   * the whole reason to look at it. Null for everything unparked, and also on
   * the row's search surface — "after the migration" is a plausible thing to
   * type when hunting for the run you shelved behind it.
   */
  parkNote: string | null;
  /**
   * What Canopy read that placed this row, quoted and attributed; null when
   * the free rules alone placed it. A reading is a suggestion, so a row it
   * moved has to say so and show the words it moved on.
   */
  canopyEvidence: CanopyEvidenceParts | null;
  /**
   * The attribution for a row the agent's own needs-you marker or Daintree
   * Decisions placed, in the same slot: what moved it is the agent's claim or
   * what Decisions recorded, not a reading, and the row says which. Fixed
   * words, since the fleet row carries the report and counts, never the
   * agent's summary or the question. Null for every other row.
   */
  agentReport: string | null;
  /**
   * How long the run has been WORKING, on a row whose clock is measuring
   * something else. Only a quiet row has one, and it exists purely for the
   * accessible name: the column can hold one number, and the silence is the
   * one worth drawing, but "quiet for 12 minutes, working for 47" is the whole
   * fact and a screen reader has room for it.
   */
  secondaryPhrase: string | null;
}

/**
 * A plugin panel the user let into the attention views (#13821). Never a fleet
 * run: it carries the plugin's report instead, its clock fields stay empty
 * because a report has a revision and no time, and it is filed in its own
 * trailing group so it can never rank above an agent.
 */
export interface PilotPluginRow extends Omit<PilotAgentRow, "run" | "plugin"> {
  run?: undefined;
  plugin: PluginAttentionRow;
}

export type PilotRow = PilotAgentRow | PilotPluginRow;

/** The row's selection and DOM identity; a plugin panel's is namespaced off any run's. */
export function pilotRowId(row: PilotRow): string {
  return row.run !== undefined ? row.run.runId : `plugin-panel-${row.plugin.panelId}`;
}

export function isPilotAgentRow(row: PilotRow): row is PilotAgentRow {
  return row.run !== undefined;
}

export type PilotWorkspaceKind = "project" | "scratch" | "unknown";

/**
 * What every group has, whichever axis it was cut on.
 *
 * The narrowing pipeline — query, band filter, counts, summary — works on this
 * and nothing else, so both axes inherit one set of invariants rather than
 * growing a second, drifting copy. `axis` discriminates the two only where a
 * header is drawn.
 */
export interface PilotGroupCore {
  /**
   * Identity within one tree: DOM ids, React keys, and the pointer order-hold
   * all key on it.
   *
   * Deliberately NOT a workspace id. A worktree group's id names a worktree, so
   * anything that needs the workspace a run belongs to has to read it off the
   * RUN — which is where it has always been true.
   */
  groupId: string;
  axis: "workspace" | "worktree" | "plugin";
  name: string;
  /**
   * A second name a query may match to admit the whole group.
   *
   * The worktree axis needs one. Drilling in replaces the project heading with
   * worktree labels, so a query matching the PROJECT — which is how the user
   * found the project to drill into in the first place — would suddenly match
   * nothing and empty the very list the drill just opened.
   */
  parentName?: string;
  rows: PilotRow[];
  /** Runs in this group that constitute a demand on the user. */
  demandCount: number;
  /**
   * Per-band counts for the bands worth pointing at, worst first and empty
   * bands omitted.
   *
   * The header used to draw the WORST band's glyph beside the TOTAL demand
   * count, which reads as a claim about every run it counts: a project holding
   * one blocked run and one waiting one rendered as a red prohibition sign
   * beside "2", and the only honest reading of that is "2 blocked". Counting
   * each band separately is the only version of this chip that cannot lie.
   */
  attention: readonly { band: FleetBand; count: number }[];
  /**
   * Worst band among the rows below, recomputed rather than inherited whenever
   * the group is narrowed. A derived summary of the group's contents only —
   * group ORDER is never severity, and the header draws identity, not severity.
   */
  topBand: FleetBand;
}

export interface PilotProjectGroup extends PilotGroupCore {
  axis: "workspace";
  rows: PilotAgentRow[];
  workspaceId: string;
  kind: PilotWorkspaceKind;
  /** The host the project lives on, set only where several hosts share one list. */
  host?: string;
  emoji: string | null;
  /** Project tile colour, so the header carries the same identity as the switcher's rows. */
  color: string | null;
  /** True for the workspace this view already owns — opening its runs costs no switch. */
  isCurrent: boolean;
}

export interface PilotWorktreeGroup extends PilotGroupCore {
  axis: "worktree";
  rows: PilotAgentRow[];
  /**
   * The run's normalized worktree path, or null for the bucket holding runs the
   * snapshot files under no worktree at all.
   *
   * Opaque to everything that derives display from it: a grouping key and a
   * source of basename, never resolved through a worktree store for a label, a
   * path or a branch. The id has two mint sites that can spell the same
   * worktree differently, and the store that would answer only exists for the
   * one project a renderer view owns.
   *
   * {@link buildPilotWorktreeGroups} is the single exception, and only for
   * ORDER: it may be matched against a `mainWorktreeId` the caller took from
   * that view's own store, where a mismatch costs nothing but the lead position.
   * See its docblock for the three conditions that keep that safe.
   */
  worktreeId: string | null;
}

/**
 * This view's plugin panels, after every agent group on either axis (#13821).
 * Only the view's own project has them: plugin reports reach the renderer that
 * holds the panel and no other.
 */
export interface PilotPluginGroup extends PilotGroupCore {
  axis: "plugin";
  rows: PilotPluginRow[];
}

export type PilotDisplayGroup = PilotProjectGroup | PilotWorktreeGroup | PilotPluginGroup;

export function directoryLabel(cwd: string): string | null {
  const cleaned = cwd.replace(/[/\\]+$/, "");
  if (!cleaned) return null;
  const segments = cleaned.split(/[/\\]/);
  return segments[segments.length - 1] || null;
}

/**
 * Drop a label that only repeats something already on the row.
 *
 * Two ways a row earns a redundant line. A run in the project's own root
 * worktree has a cwd whose last segment IS the project folder, so it would read
 * "Daintree · daintree". An untitled run falls back to its agent's name for the
 * title, so the agent label under it would read "Claude / Claude". Both are a
 * separator promising a second fact and then not delivering one.
 */
function disambiguatingLabel(label: string | null, against: string): string | null {
  if (label === null) return null;
  return label.toLowerCase() === against.toLowerCase() ? null : label;
}

export interface PilotWorkspaceMeta {
  kind: PilotWorkspaceKind;
  name: string;
  /** The host the workspace lives on, set only where several hosts share one list. */
  host?: string;
  emoji?: string;
  color?: string;
  /**
   * When the workspace was last switched to, which is what orders the groups.
   * A project-to-project switch also stamps the project being LEFT, a
   * millisecond behind, so that pair stays adjacent at the top; switches
   * involving a scratch stamp only the one being entered. Anything but a
   * finite positive number sorts as undateable.
   */
  lastOpened?: number;
}

export interface PilotRowContext {
  workspaces: ReadonlyMap<string, PilotWorkspaceMeta>;
  /** Workspace this renderer view owns, so its group can be marked as already here. */
  currentWorkspaceId: string | null;
  nowMs: number;
}

const BAND_RANK = new Map<FleetBand, number>(FLEET_BANDS.map((band, i) => [band, i]));

function rank(band: FleetBand): number {
  return BAND_RANK.get(band) ?? FLEET_BANDS.length;
}

/** The chrome the panel header and dock would derive for this run. */
export function derivePilotRunChrome(run: FleetRunRow): TerminalChromeDescriptor {
  return deriveTerminalChrome({
    kind: "terminal",
    ...(run.agentId !== undefined ? { detectedAgentId: run.agentId } : {}),
    ...(run.launchAgentId !== undefined ? { launchAgentId: run.launchAgentId } : {}),
    ...(run.everDetectedAgent !== undefined ? { everDetectedAgent: run.everDetectedAgent } : {}),
    ...(run.agentState !== undefined ? { agentState: run.agentState } : {}),
    ...(run.agentPresetColor !== undefined ? { agentPresetColor: run.agentPresetColor } : {}),
  });
}

/**
 * A run's display title, composed through the app's one title pipeline rather
 * than assembled ad hoc. Reading `lastObservedTitle` directly is what made
 * rows read "Claude Code" — the agent naming itself, which the pipeline
 * recognises as an identity echo and suppresses. `compact` because every
 * caller here pairs the string with the brand icon, so a prefix would only
 * push the task out of the truncation window. Shared by the row build and the
 * park surfaces (editor, release notification), which must all name a run the
 * same way.
 */
export function composePilotRunTitle(run: FleetRunRow, chrome?: TerminalChromeDescriptor): string {
  const resolved = chrome ?? derivePilotRunChrome(run);
  return (
    composeTitledPanel(
      {
        title: run.title ?? resolved.label,
        ...(run.titleMode !== undefined ? { titleMode: run.titleMode } : {}),
        ...(run.lastObservedTitle !== undefined
          ? { lastObservedTitle: run.lastObservedTitle }
          : {}),
        ...(run.agentId !== undefined ? { detectedAgentId: run.agentId } : {}),
        ...(run.agentState !== undefined ? { agentState: run.agentState } : {}),
        cwd: run.cwd,
      },
      "compact"
    ).trim() || resolved.label
  );
}

/**
 * A group restricted to a subset of its own rows, with both derived fields
 * recomputed rather than inherited.
 *
 * `topBand` is found by RANK across the survivors rather than read off
 * `rows[0]`. Rows reaching a filter may have been re-sorted into an order the
 * fleet overview is holding still under a pointer, so the first row is not
 * guaranteed to be the worst one present. Inheriting either field would put a
 * group's derived facts at odds with the rows directly underneath it.
 */
function summarizeRows(
  rows: readonly PilotRow[]
): Pick<PilotGroupCore, "demandCount" | "topBand" | "attention"> {
  let topBand: FleetBand = "idle";
  // Annotated: `FLEET_BANDS` is a const tuple, so its `length` narrows to a
  // literal and the accumulator would refuse every rank assigned below it.
  let best: number = FLEET_BANDS.length;
  let demandCount = 0;
  const perBand = new Map<FleetBand, number>();
  for (const row of rows) {
    const rowRank = rank(row.band);
    if (rowRank < best) {
      best = rowRank;
      topBand = row.band;
    }
    if (isDemandBand(row.band)) demandCount++;
    if (isAttentionBand(row.band)) perBand.set(row.band, (perBand.get(row.band) ?? 0) + 1);
  }
  // Worst first, which is the order the rows themselves are in, so the chip
  // reads left-to-right as the same ranking the list below it uses.
  const attention = FLEET_BANDS.filter((band) => perBand.has(band)).map((band) => ({
    band,
    count: perBand.get(band) ?? 0,
  }));
  return { demandCount, topBand, attention };
}

function narrowGroup<T extends PilotGroupCore>(group: T, rows: PilotRow[]): T {
  // `Object.assign` rather than a spread: spreading a generic widens it to an
  // intersection the return type will not accept, and the alternative is a cast
  // that would stop the compiler from checking this at all.
  return Object.assign({}, group, { rows }, summarizeRows(rows));
}

/**
 * An opening time reduced to something the comparator can total-order on.
 *
 * Anything that is not a finite positive number — absent metadata, a corrupt
 * row, an infinity that would subtract to `NaN` — collapses to 0 and ranks as
 * undateable. A `NaN` reaching the comparator is the reason this exists: it
 * compares equal to every timestamp it meets, so the sort would silently stop
 * being transitive and the same fleet could open two different ways.
 */
function openedAt(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Group every run under the project that owns it.
 *
 * Project is the primary axis because that is the unit the user thinks in, and
 * groups read in workspace MRU order: newest `lastOpened` first, then name and
 * id to settle the rest. Severity never lifts one project above another — a
 * blocked agent in a project left an hour ago does not outrank the one being
 * worked in now (#11678).
 *
 * This is not the recency #11626 rejected. That ordering read `latestActivity`,
 * which moves while the palette is open, so groups reshuffled between openings
 * the user had not caused and spatial memory never formed. `lastOpened` moves
 * only when the user switches workspace, so the order holds still across
 * openings and changes only where they changed it themselves.
 *
 * A workspace this view cannot date sorts LAST, not first. Ranking an anomaly
 * above everything is the worse failure here: the two name stores hydrate on
 * separate promises, so a half-loaded palette would open with its unresolved
 * groups on top and watch them drop as the names land — the unstable order
 * again, through the back door. An undateable group still renders and still
 * filters; it just does not outrank a workspace with a real history.
 *
 * Severity and anti-starvation stay the ROW rule inside each group: worst band
 * first, then oldest `since`. A project's demands still surface at the top of
 * its own rows — they just no longer move the project itself.
 */
/**
 * The row's clock, in every form the row needs it: the number, the word in
 * front of it, and the sentence a screen reader gets.
 *
 * One function because the three must agree. They were three expressions in
 * three places, which is how the drawn row came to say `47m` while the
 * accessible name said "quiet for 12m" about the same run.
 *
 * A parked row is dated from the PARK, not from `since`. Dating it from the
 * state read "Parked · 3h" the moment a three-hour-old waiting run was parked,
 * which answers "how long has it waited" when the row is now about "how long
 * ago did I shelve this". A quiet row is dated from the silence for the same
 * reason: the silence is the thing that might need a hand.
 */
function ageOf(
  run: FleetRunRow,
  band: FleetBand,
  nowMs: number
): Pick<PilotRow, "age" | "ageLabel" | "agePhrase" | "secondaryPhrase"> {
  const at = bandTimestamp(run, band);
  if (at === undefined) {
    return { age: null, ageLabel: null, agePhrase: null, secondaryPhrase: null };
  }
  const age = formatWaitAge(at, nowMs);

  // The one band whose column needs a word: its clock is measuring something
  // other than "how long has it been like this", and an unlabelled 12m beside
  // a run that is nominally working is exactly the ambiguity this exists to
  // remove. The working duration goes to the accessible name, which has room.
  if (band === "quiet") {
    return {
      age,
      ageLabel: "quiet",
      agePhrase: `quiet for ${age}`,
      secondaryPhrase:
        run.since === undefined ? null : `working for ${formatWaitAge(run.since, nowMs)}`,
    };
  }

  // A snooze answers "when does it come back", not "how long ago": the wake
  // time is what Canopy's snoozed row says, and an open-ended snooze has none.
  if (band === "snoozed") {
    const until = run.snooze?.snoozedUntil;
    if (until === undefined) {
      return { age: "", ageLabel: "Snoozed", agePhrase: "Snoozed", secondaryPhrase: null };
    }
    const wake = formatWakeTime(until);
    return {
      age: wake,
      ageLabel: "Snoozed until",
      agePhrase: `Snoozed until ${wake}`,
      secondaryPhrase: null,
    };
  }

  // Decisions places an agent at work in needs-you too, and its clock is the
  // working stint, so the row says so rather than calling it a wait.
  const verb =
    band === "needs-you" && (run.agentState === "working" || run.agentState === "directing")
      ? AGE_VERB.running
      : AGE_VERB[band];
  return { age, ageLabel: null, agePhrase: verb(age), secondaryPhrase: null };
}

/**
 * The attribution for a row Canopy placed. A park or snooze outranks the
 * reading, and so does the agent's own report, so a row either of them placed
 * must not claim a reading moved it.
 */
function canopyEvidenceFor(
  run: FleetRunRow,
  band: FleetBand,
  nowMs: number
): CanopyEvidenceParts | null {
  const placement = canopyPlacingRun(run, band);
  return placement === undefined ? null : canopyEvidenceParts(placement, nowMs);
}

/** What a row the agent's needs-you marker placed says of it. */
export const AGENT_REPORT_EVIDENCE = "Says it needs you";
/** What a row an open Decisions question placed says of it. */
export const DECISIONS_QUESTION_EVIDENCE = "Question open in Decisions";
/** What a row an answer whose delivery stopped placed says of it. */
export const DECISIONS_ANSWER_EVIDENCE = "Answer needs attention";

function agentReportFor(run: FleetRunRow, band: FleetBand): string | null {
  if (band !== "needs-you") return null;
  if (isAgentReportedNeed(run)) return AGENT_REPORT_EVIDENCE;
  if (!isDecisionsNeed(run)) return null;
  // A stopped answer is the more pressing of the two: it was given, and goes nowhere until decided.
  return (run.answerAttention ?? 0) > 0 ? DECISIONS_ANSWER_EVIDENCE : DECISIONS_QUESTION_EVIDENCE;
}

/**
 * How each band says its own age.
 *
 * The verb is what makes the duration mean something: a demand's age is how
 * long it has been left, a completion's is how long ago it landed, and a
 * running agent's is how long it has been at it. `agoPhrase` keeps "just now"
 * from becoming "just now ago".
 */
const AGE_VERB: Record<FleetBand, (age: string) => string> = {
  blocked: (age) => `blocked for ${age}`,
  "needs-you": (age) => `waiting for ${age}`,
  quiet: (age) => `quiet for ${age}`,
  review: (age) => `finished ${agoPhrase(age)}`,
  running: (age) => `working for ${age}`,
  done: (age) => `finished ${agoPhrase(age)}`,
  parked: (age) => `parked ${agoPhrase(age)}`,
  snoozed: (age) => `snoozed ${agoPhrase(age)}`,
  idle: (age) => agoPhrase(age),
};

export function buildPilotGroups(
  runs: readonly FleetRunRow[],
  ctx: PilotRowContext
): PilotProjectGroup[] {
  const byWorkspace = new Map<string, FleetRunRow[]>();
  for (const run of runs) {
    const bucket = byWorkspace.get(run.workspaceId);
    if (bucket) bucket.push(run);
    else byWorkspace.set(run.workspaceId, [run]);
  }

  const groups: Array<PilotProjectGroup & { lastOpened: number }> = [];
  for (const [workspaceId, workspaceRuns] of byWorkspace) {
    const meta = ctx.workspaces.get(workspaceId);
    // A run whose workspace has been removed from the store still has to render
    // — dropping it would hide a live agent because a lookup missed.
    const name = meta?.name ?? "Unknown workspace";

    const sorted = [...workspaceRuns].sort((a, b) => {
      const bandA = bandForRun(a);
      const byBand = rank(bandA) - rank(bandForRun(b));
      if (byBand !== 0) return byBand;
      // Same band, so one clock governs the pair — and which clock that is
      // belongs to the band, not to this call site. `bandTimestamp` is what the
      // row's own age reads too, so a list ordered oldest-first can't put a
      // smaller number above a larger one.
      return compareWithinBand(a, b, bandA);
    });

    const rows: PilotAgentRow[] = sorted.map((run) => {
      const band = bandForRun(run);
      const chrome = derivePilotRunChrome(run);
      const title = composePilotRunTitle(run, chrome);

      return {
        run,
        band,
        title,
        chrome,
        presetColor: run.agentPresetColor,
        statusLabel: bandLabel(band, run),
        worktreeLabel: disambiguatingLabel(directoryLabel(run.cwd), name),
        ...ageOf(run, band, ctx.nowMs),
        parkNote: run.park?.note ?? null,
        canopyEvidence: canopyEvidenceFor(run, band, ctx.nowMs),
        agentReport: agentReportFor(run, band),
      };
    });

    groups.push({
      // The project's own id doubles as the group id on this axis, which is
      // what keeps every existing group DOM id unchanged.
      groupId: workspaceId,
      axis: "workspace",
      workspaceId,
      kind: meta?.kind ?? "unknown",
      name,
      emoji: meta?.emoji ?? null,
      color: meta?.color ?? null,
      isCurrent: workspaceId === ctx.currentWorkspaceId,
      ...(meta?.host ? { host: meta.host } : {}),
      rows,
      ...summarizeRows(rows),
      lastOpened: openedAt(meta?.lastOpened),
    });
  }

  groups.sort((a, b) => {
    const byRecency = b.lastOpened - a.lastOpened;
    if (byRecency !== 0) return byRecency;

    // Equal recency means MRU has nothing left to say, so what settles the pair
    // is stable identity rather than agent state — a group must not change
    // place because a run inside it started or blocked.
    const byName = a.name.localeCompare(b.name);
    if (byName !== 0) return byName;
    // Workspace id last, so the comparator is a TRUE total order. Two projects
    // sharing a name is ordinary (a scratch and a project, or two checkouts),
    // and leaving them to `sort`'s arbitrary decision would make "the same
    // fleet opens in the same order" false exactly where it is hardest to see.
    if (a.workspaceId === b.workspaceId) return 0;
    return a.workspaceId < b.workspaceId ? -1 : 1;
  });

  return groups.map(({ lastOpened: _lastOpened, ...group }) => group);
}

/**
 * The bucket for runs the snapshot files under no worktree at all.
 *
 * Not "project root", which would be a claim the data cannot support: a run
 * loses its `worktreeId` both when it was launched with no worktree target
 * (a project-root launch, and every scratch run) and when the pty-host
 * positively proves the worktree belongs to another project. The two are
 * indistinguishable here, so the label states only what is known.
 */
const NO_WORKTREE_GROUP_ID = "wt:none";
const NO_WORKTREE_LABEL = "No worktree";

/**
 * A worktree's group id.
 *
 * Encoded rather than raw: the id is an absolute path, so it can carry spaces
 * and separators, and this string becomes a DOM id. `encodeURIComponent` is
 * reversible, which keeps two different worktrees from ever colliding into one
 * group the way a lossy sanitiser would.
 *
 * Namespaced under `path:` so a real id can never spell the sentinel above. The
 * wire type is a bare `string` — nothing on the way in enforces the
 * absolute-path convention — and a worktree literally called `none` sharing an
 * id with the absent bucket would collide their DOM ids, React keys and
 * order-hold entries into one.
 */
function worktreeGroupId(worktreeId: string): string {
  return `wt:path:${escapeForId(worktreeId)}`;
}

/**
 * A string reduced to characters a DOM id can hold, injectively.
 *
 * Not `encodeURIComponent`, which THROWS a `URIError` on an unpaired surrogate:
 * one malformed row would take the whole palette down on the way into a scope,
 * and this is a display path with no business rejecting data. Escaping per code
 * unit cannot throw on any string, and the marker escapes itself.
 *
 * The width is FIXED at four hex digits, which is what actually makes this
 * injective. Variable-width does not: `~` + `2f` is `/`, but it is equally
 * `U+0002` followed by a literal `f`, so two different paths encode to one id
 * and their sections collapse into each other. Four digits is every code unit.
 */
function escapeForId(value: string): string {
  return value.replace(
    /[^A-Za-z0-9._-]/g,
    (ch) => `~${ch.charCodeAt(0).toString(16).padStart(4, "0")}`
  );
}

/**
 * The bucket a run belongs to on the worktree axis.
 *
 * An empty id folds in with the absent one. It identifies no worktree, and the
 * wire type does not stop one arriving — bucketing it on its own would draw a
 * section under a blank heading, which is worse than filing it with the runs
 * whose worktree is equally unknown.
 */
function worktreeKey(run: Pick<FleetRunRow, "worktreeId">): string | null {
  const id = run.worktreeId;
  return id !== undefined && id.trim() !== "" ? id : null;
}

/**
 * How many worktrees one project's runs are spread across, counting the runs
 * that have no worktree as a bucket of their own.
 */
function countWorktreeBuckets(runs: readonly Pick<FleetRunRow, "worktreeId">[]): number {
  const seen = new Set<string | null>();
  // Through the same key function the grouping uses, or the gate would promise
  // an axis the regrouping then declines to cut.
  for (const run of runs) seen.add(worktreeKey(run));
  return seen.size;
}

/**
 * Whether regrouping this project's runs by worktree would say anything new.
 *
 * The one rule behind both ways in: the header only offers the drill when this
 * is true, and the scoped shortcut falls back to the whole fleet when it is
 * false — so the affordance and the chord can never disagree about whether a
 * project has a worktree axis.
 *
 * Two is the floor on either count, because one worktree regroups a project
 * into a single section holding the rows it already had.
 *
 * `knownWorktreeCount` is how many worktrees the project ACTUALLY has, which
 * the runs cannot answer (#11957). A fleet row exists only for a terminal
 * `classifyRun` calls an agent, so a plain shell, a dev-preview pane, a trashed
 * panel and the help terminal all contribute no bucket — and a worktree nobody
 * has opened a terminal in contributes none either. Deriving the axis from runs
 * alone therefore tracked where agents happened to be sitting rather than
 * whether the project has an axis at all: a project with three worktrees whose
 * agents share one of them failed, and closing an agent could take the chord
 * away. Callers pass it ONLY for the workspace their own view owns, because the
 * store that answers exists for that project and for no other.
 *
 * The two counts are OR'd and never joined. Comparing individual ids — a run's
 * `worktreeId` against a worktree store key, or against the project's own path
 * — puts two independently minted spellings of one directory beside each other
 * (`realpath` at creation, `pathResolve` over porcelain at enumeration), and
 * the app has been bitten by that before. Aggregates cannot diverge that way.
 *
 * Omitting the count leaves the pre-#11957 behavior exactly: a scratch
 * workspace, a project with no runs, and a project the store cannot describe
 * all fall back rather than opening a list that tells the user nothing.
 */
export function hasWorktreeAxis(
  runs: readonly Pick<FleetRunRow, "worktreeId">[],
  knownWorktreeCount?: number
): boolean {
  return countWorktreeBuckets(runs) >= 2 || (knownWorktreeCount ?? 0) >= 2;
}

/**
 * One project's runs, re-cut along the worktree axis.
 *
 * Takes the built project group rather than the raw rows, so every derivation
 * the rows already carry — the acknowledgement-aware band, the composed title,
 * the chrome, the park-aware age — is reused rather than repeated. Bucketing
 * preserves array order, so each worktree's rows keep the ranking the project
 * gave them: worst band first, then oldest `since`, parked rows on their park.
 *
 * Group ORDER is severity-independent, exactly as it is across projects
 * (#11678). A worktree whose agent blocks does not climb over the others; it
 * turns its own header's chip on and stays where it was. Position is the main
 * worktree first, then the no-worktree bucket, then the disambiguated label,
 * then the full id so the comparator is a true total order.
 *
 * `mainWorktreeId` is the project's root checkout, and it leads because root
 * work is the most likely to be what is being worked right now — burying it
 * under thirty alphabetically-sorted branch checkouts hides it. The no-worktree
 * bucket used to carry that job on the premise that a root run has no worktree
 * id; it does (#11957 measured one whose id is the project root path), so that
 * bucket is now what it says it is — runs the snapshot files under no worktree
 * at all — and it stays high because a live agent with no worktree is an
 * anomaly worth seeing, not because it holds the root.
 *
 * This is the one place a `worktreeId` is matched against a worktree store, and
 * it is safe for exactly three reasons, all of which have to hold: the caller
 * passes an id only for the project its OWN view owns (the store answers for no
 * other), the id it passes is one the store positively tagged `isMainWorktree`
 * rather than a path matched against the project root (#2251), and a miss just
 * means no group leads. So when the two mint sites spell one directory
 * differently — `realpath` at creation against `pathResolve` over porcelain at
 * enumeration — the order falls back to the label/id total order below rather
 * than promoting the wrong worktree.
 */
export function buildPilotWorktreeGroups(
  project: PilotProjectGroup,
  mainWorktreeId?: string | null
): PilotWorktreeGroup[] {
  const byWorktree = new Map<string | null, PilotAgentRow[]>();
  for (const row of project.rows) {
    const key = worktreeKey(row.run);
    const bucket = byWorktree.get(key);
    if (bucket) bucket.push(row);
    else byWorktree.set(key, [row]);
  }

  const labels = worktreeLabels(
    [...byWorktree.keys()].filter((key): key is string => key !== null)
  );

  const groups: PilotWorktreeGroup[] = [];
  for (const [worktreeId, rows] of byWorktree) {
    groups.push(
      // Through `narrowGroup` rather than counting inline, so a worktree
      // header's demand chip is computed by the one function that already
      // recomputes rather than inherits — the discipline every narrowing pass
      // downstream relies on.
      narrowGroup<PilotWorktreeGroup>(
        {
          groupId: worktreeId === null ? NO_WORKTREE_GROUP_ID : worktreeGroupId(worktreeId),
          axis: "worktree",
          name: worktreeId === null ? NO_WORKTREE_LABEL : (labels.get(worktreeId) ?? worktreeId),
          // The project this was cut out of, so a query naming it still admits
          // these rows once its own heading is gone from the list.
          parentName: project.name,
          worktreeId,
          rows,
          demandCount: 0,
          topBand: "idle",
          attention: [],
        },
        rows
      )
    );
  }

  // A null id would match every bucket that has no worktree, so the leader is
  // only ever a real id the caller vouched for.
  const leadId = mainWorktreeId != null && mainWorktreeId !== "" ? mainWorktreeId : null;

  groups.sort((a, b) => {
    const aLeads = leadId !== null && a.worktreeId === leadId;
    const bLeads = leadId !== null && b.worktreeId === leadId;
    if (aLeads !== bLeads) return aLeads ? -1 : 1;
    if ((a.worktreeId === null) !== (b.worktreeId === null)) return a.worktreeId === null ? -1 : 1;
    const byName = a.name.localeCompare(b.name);
    if (byName !== 0) return byName;
    // Two worktrees can share a display label only when the disambiguator ran
    // out of path to distinguish them, so the id settles it — and settles it
    // the same way every time, which is what "the same fleet opens in the same
    // order" needs.
    const idA = a.worktreeId ?? "";
    const idB = b.worktreeId ?? "";
    return idA < idB ? -1 : idA > idB ? 1 : 0;
  });

  return groups;
}

/** The plugin group's id: one per view, and no workspace or worktree id can spell it. */
export const PILOT_PLUGIN_GROUP_ID = "plugin-panels";

/**
 * This view's plugin panel rows as one trailing group, or null when there are
 * none (#13821). `parentName` is the view's own project, so a query naming it
 * admits these rows the same way it admits that project's agents.
 *
 * The rows arrive ranked worst band first. They are never merged into an agent
 * group: workspace order is recency, and a plugin filed under the current
 * project would sit above an agent asking in the next one.
 */
export function buildPilotPluginGroup(
  rows: readonly PluginAttentionRow[],
  parentName: string | null
): PilotPluginGroup | null {
  if (rows.length === 0) return null;
  const pilotRows: PilotPluginRow[] = rows.map((plugin) => ({
    plugin,
    band: plugin.band,
    title: plugin.title,
    chrome: deriveTerminalChrome({ kind: plugin.kind }),
    presetColor: undefined,
    statusLabel: plugin.description,
    worktreeLabel: null,
    age: null,
    ageLabel: null,
    agePhrase: null,
    parkNote: null,
    canopyEvidence: null,
    agentReport: null,
    secondaryPhrase: null,
  }));
  return narrowGroup<PilotPluginGroup>(
    {
      groupId: PILOT_PLUGIN_GROUP_ID,
      axis: "plugin",
      name: "Plugin panels",
      ...(parentName !== null ? { parentName } : {}),
      rows: pilotRows,
      demandCount: 0,
      topBand: "idle",
      attention: [],
    },
    pilotRows
  );
}

/**
 * Filter groups to rows matching a query, dropping groups left with nothing.
 *
 * Matching stays grouped rather than flattening to a ranked list: a run's
 * project is load-bearing context, and "fix the auth bug" means something
 * different in two different repos. An emptied group disappears entirely —
 * a header with no rows under it is pure scroll friction.
 *
 * Matches the panel title first because that is what the user is searching by,
 * but also the worktree, agent and project name, since any of those is a
 * plausible thing to type. Order is left alone: the switcher re-ranks by match
 * quality because one of its rows is the destination, whereas here the ranking
 * IS the answer — demoting a blocked agent because a fresher one matched the
 * query better would defeat the surface.
 *
 * A hit on the group's own name — or on the project a worktree group was cut
 * out of — admits every row under it. The second half is what stops a query
 * that named the PROJECT from emptying the list the moment the user drills into
 * it, which is how they found that project to begin with.
 *
 * That is exactly why the fields are gated on {@link isFilterMatch} rather than
 * a bare subsequence test. Keeping band order means a weak match is not sorted
 * away from a strong one, it is interleaved with it, so match quality has to be
 * settled here or not at all — and a loose hit on `group.name` is worse still,
 * since it admits every row in the project (#11625).
 */
export function filterPilotGroups<T extends PilotGroupCore>(
  groups: readonly T[],
  query: string
): T[] {
  const needle = query.trim();
  if (!needle) return [...groups];

  const out: T[] = [];
  for (const group of groups) {
    const groupMatches =
      isFilterMatch(needle, group.name) ||
      (group.parentName !== undefined && isFilterMatch(needle, group.parentName));
    const rows = group.rows.filter(
      (row) =>
        groupMatches ||
        isFilterMatch(needle, row.title) ||
        (row.worktreeLabel !== null && isFilterMatch(needle, row.worktreeLabel)) ||
        // The agent's name is on the row as an icon rather than as text, but
        // "codex" is still a plausible thing to type when looking for one.
        isFilterMatch(needle, row.chrome.label) ||
        // A park note is the user's own words about the run — the string they
        // are most likely to remember it by.
        (row.parkNote !== null && isFilterMatch(needle, row.parkNote)) ||
        // A plugin row is found by whose report it is and what it says.
        (row.plugin !== undefined &&
          (isFilterMatch(needle, row.plugin.pluginName) ||
            (row.plugin.reason !== null && isFilterMatch(needle, row.plugin.reason))))
    );
    if (rows.length === 0) continue;
    // Recomputed, never inherited: a query that filters the blocked run out of
    // a project leaves a group whose header would otherwise still announce
    // "0 agents blocked" over a row that is merely running.
    out.push(narrowGroup(group, rows));
  }
  return out;
}

/**
 * The state filter's vocabulary, declared beside the bands so a segment and the
 * count under it can never drift apart.
 */
export type PilotBandFilter =
  | "all"
  | "needs-you"
  | "quiet"
  | "working"
  | "finished"
  | "parked"
  | "other";

/**
 * Which bands each segment admits.
 *
 * The narrowing segments PARTITION the fleet: every band is in exactly one, so
 * their counts sum to All. That is not decoration — a bar reading "All 12"
 * over segments totalling ten invites the reader to work out which two runs
 * the surface is not telling them about, and there is no answer they can reach
 * from the bar.
 *
 * "Attention" is `blocked` + `needs-you` and NOT `review`, even though
 * `isDemandBand` counts review as a demand. Review is a hand-back, not a
 * block — folding it in would make the footer's demand count promise more
 * agents than applying the filter actually reveals.
 *
 * "Parked" gets a segment of its own because it is the one band the user
 * authored: "show me everything I shelved, with my notes" is a real question,
 * and a run parked while waiting must be findable somewhere other than the
 * bottom of All.
 */
const BAND_FILTER_SETS: Record<Exclude<PilotBandFilter, "all">, ReadonlySet<FleetBand>> = {
  "needs-you": ATTENTION_FILTER_BANDS,
  // Its own segment rather than a corner of Working, and the segments stay
  // disjoint so the four counts still add up under All. "Which of my agents
  // has gone silent" is the second question this surface answers, and before
  // this it had no control, no count and no summary — only an annotation on
  // whichever row you happened to scroll past.
  quiet: new Set<FleetBand>(["quiet"]),
  working: WORKING_FILTER_BANDS,
  finished: FINISHED_FILTER_BANDS,
  parked: new Set<FleetBand>(["parked"]),
  // The remainder, and the only reason it exists: `snoozed` and `idle` are the
  // two bands that belong to none of the questions above. An exited shell is
  // not working, not finished and not asking; a snooze is the user's own
  // silence and must not read as a demand. Named for what it is rather than
  // given a state's name it would then misapply to the other member, and given
  // no glyph and no hue, because nothing in it is news.
  other: new Set<FleetBand>(["snoozed", "idle"]),
};

/** The narrowing segments, in the order the bar renders them after All. */
export const PILOT_BAND_FILTERS: readonly Exclude<PilotBandFilter, "all">[] = [
  "needs-you",
  "quiet",
  "working",
  "finished",
  "parked",
  "other",
];

/**
 * A segment's name, declared here rather than in the bar because two surfaces
 * say it: the segment itself, and the empty state that has to name which filter
 * produced no rows.
 *
 * "Attention", not "Waiting". This bucket holds `blocked` as well as `needs-you`,
 * and calling the pair by the name of one of its members made the segment
 * contradict itself the moment it drew the blocked glyph: a red prohibition
 * sign beside the word "Waiting" is two different claims about the same two
 * runs. The sidebar's `QuickStateFilterBar` bucket is the same union — both
 * read `ATTENTION_FILTER_BANDS` — so it carries the same word rather than being
 * left to drift. The ROW
 * still says "Blocked" or "Waiting"; only the bucket that holds both takes a
 * name wide enough to cover them.
 *
 * One word, and a calm one. "Stuck" was tried first and reads as a fault: an
 * agent holding for your approval is not broken, and a bucket that says it is
 * teaches the reader to flinch at the ordinary case. "Attention" says what the
 * bucket wants — a look — without claiming anything about why, which is the
 * only thing true of both an errored run and a polite question.
 */
export const PILOT_BAND_FILTER_LABEL: Record<PilotBandFilter, string> = {
  all: "All",
  "needs-you": AGENT_BUCKET_LABEL.attention,
  // Observed, not inferred. The fleet knows the agent has said nothing for
  // twelve minutes; it does not know the agent is stuck, and a segment called
  // "Stalled" would be the surface guessing on the user's behalf.
  quiet: "Quiet",
  working: AGENT_BUCKET_LABEL.working,
  finished: AGENT_BUCKET_LABEL.finished,
  parked: "Parked",
  other: "Other",
};

export type PilotBandFilterCounts = Record<PilotBandFilter, number>;

/**
 * Rows per segment.
 *
 * Counted BEFORE the band filter runs, which is the whole reason this is a
 * separate pass: each segment has to report the query-intersected population.
 * Counting afterwards would give every segment its own filtered total, which is
 * always the length of the list already on screen and therefore tells the user
 * nothing they can't see.
 */
export function countPilotBands(groups: readonly PilotGroupCore[]): PilotBandFilterCounts {
  const counts: PilotBandFilterCounts = {
    all: 0,
    "needs-you": 0,
    quiet: 0,
    working: 0,
    finished: 0,
    parked: 0,
    other: 0,
  };
  for (const group of groups) {
    for (const row of group.rows) {
      counts.all++;
      for (const filter of PILOT_BAND_FILTERS) {
        if (BAND_FILTER_SETS[filter].has(row.band)) counts[filter]++;
      }
    }
  }
  return counts;
}

/**
 * Whether a segment currently holds anything that is a demand on the user.
 *
 * "Finished" is the reason this exists: it admits `review`, which is a demand,
 * alongside `done`, which is not. Colouring the segment on membership alone
 * would paint a project whose every completion has been acknowledged in the
 * hue reserved for work still waiting to be looked at — putting back one of the
 * false signals this surface exists to remove. "Attention" holds only demands,
 * so it is hued whenever it holds anything at all, which this returns for free.
 */
export function bandFilterHasDemand(
  bands: Readonly<FleetBandCounts>,
  filter: PilotBandFilter
): boolean {
  if (filter === "all") return false;
  for (const band of BAND_FILTER_SETS[filter]) {
    if (isDemandBand(band) && bands[band] > 0) return true;
  }
  return false;
}

/**
 * Filter groups to the rows one segment admits, dropping groups left empty.
 *
 * Composes with {@link filterPilotGroups} rather than replacing it — the query
 * and the segment intersect with AND, so "show me the blocked agents in this
 * repo" is one question rather than two mutually exclusive ones. Input order is
 * preserved: ordering is decided once, upstream, and a filter that re-sorted
 * would move rows under the cursor.
 */
export function filterPilotBands<T extends PilotGroupCore>(
  groups: readonly T[],
  filter: PilotBandFilter
): T[] {
  if (filter === "all") return [...groups];

  const bands = BAND_FILTER_SETS[filter];
  const out: T[] = [];
  for (const group of groups) {
    const rows = group.rows.filter((row) => bands.has(row.band));
    if (rows.length === 0) continue;
    out.push(narrowGroup(group, rows));
  }
  return out;
}

export interface PilotSummary {
  total: number;
  demand: number;
  bands: FleetBandCounts;
}

/**
 * Fleet totals for the footer.
 *
 * Counted over whatever population the caller hands it. The fleet overview
 * passes the QUERY-filtered groups — before the band filter — so the footer
 * describes, and its demand control acts on, the same set the segment counts
 * report. Passing the band-filtered groups instead would make the footer
 * describe only what the current segment already shows.
 */
export function summarizePilotGroups(groups: readonly PilotGroupCore[]): PilotSummary {
  const bands = emptyBandCounts();
  let total = 0;
  let demand = 0;
  for (const group of groups) {
    for (const row of group.rows) {
      total++;
      bands[row.band]++;
      if (isDemandBand(row.band)) demand++;
    }
  }
  return { total, demand, bands };
}
