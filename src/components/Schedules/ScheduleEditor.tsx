import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { AppDialog } from "@/components/ui/AppDialog";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/Callout";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { InlineError } from "@/components/ui/field";
import { SettingsSection } from "@/components/Settings/SettingsSection";
import { SettingsDependents, SettingsGroup } from "@/components/Settings/SettingsGroup";
import { SettingsInput } from "@/components/Settings/SettingsInput";
import { SettingsTextarea } from "@/components/Settings/SettingsTextarea";
import { SettingsSelect, type SettingsSelectOption } from "@/components/Settings/SettingsSelect";
import { SettingsPresetGroup } from "@/components/Settings/SettingsPresetGroup";
import { SettingsCheckbox } from "@/components/Settings/SettingsCheckbox";
import { resolveAgentIcon } from "@/config/agentIcons";
import { DaintreeIcon } from "@/components/icons";
import { pluralize } from "@/lib/pluralize";
import { schedulesClient } from "@/clients/schedulesClient";
import { getEffectiveAgentConfig } from "@shared/config/agentRegistry";
import { getPermissionAutoArgs, isAgentTerminalBypassSupported } from "@shared/types/agentSettings";
import {
  isScheduleAssistantAgentId,
  SCHEDULE_ASSISTANT_AGENT_ID,
  SCHEDULE_ASSISTANT_NAME,
} from "@shared/utils/scheduledRuns";
import { machineTimeZone, nextCronOccurrences } from "@shared/utils/cron";
import { describeParsedCron } from "@shared/utils/cronDescription";
import { createSchedule, validateCadence } from "@shared/utils/scheduledRuns";
import { formatErrorMessage } from "@shared/utils/errorMessage";
import type {
  ProjectScheduleSwitches,
  Schedule,
  ScheduleDonePolicy,
  ScheduleMissedRunPolicy,
  ScheduleOverlapPolicy,
} from "@shared/types/scheduledRuns";
import type { ScheduleIssue } from "@shared/utils/scheduleValidation";
import {
  RUN_WHEN_CLOSED_PATH,
  projectStartsDaintree,
  runWhenClosedIssue,
  type ScheduleOsJobContext,
  type ScheduleOsJobKind,
} from "@shared/utils/scheduleOsJob";
import type { SchedulesSnapshot } from "@shared/types/ipc/schedules";
import { logError } from "@/utils/logger";
import { useFirstAgentOptions } from "@/components/Worktree/hooks/useFirstAgentOptions";
import { useScheduleLaunchOptions } from "./useScheduleLaunchOptions";
import { CadencePicker } from "./CadencePicker";
import { ScheduleBaseBranch } from "./ScheduleBaseBranch";
import { scheduleOsJobKindHere } from "./scheduleOsJobKind";
import { SCHEDULES_ON_LABEL, START_WHEN_CLOSED_LABEL } from "./ScheduleSwitches";
import type { ScheduleStarter } from "./scheduleStarters";
import { choiceFromCron, choiceIssue, type CadenceChoice } from "./cadenceChoice";
import {
  DONE_CONSEQUENCE,
  DONE_OPTIONS,
  MISSED_RUN_CONSEQUENCE,
  MISSED_RUN_OPTIONS,
  OVERLAP_CONSEQUENCE,
  OVERLAP_OPTIONS,
  unlistedWorktreeLabel,
} from "./scheduleWords";
import { formatNextRunRelative, formatRunInstant } from "./runTime";

export interface WorktreeChoice {
  /** Null is the project's main checkout. */
  id: string | null;
  label: string;
}

/** What leaving the page would cost, read by the dialog before it lets the page go. */
export interface EditorLeaveState {
  dirty: boolean;
  saving: boolean;
  isNew: boolean;
  name: string;
}

interface Draft {
  name: string;
  agentId: string;
  presetId: string | null;
  prompt: string;
  worktreeId: string | null;
  /** Each run starts in a new worktree; the base is kept while the choice moves away and back. */
  newWorktree: boolean;
  baseBranch: string;
  fromRemote: boolean;
  cadence: CadenceChoice;
  missedRuns: ScheduleMissedRunPolicy;
  overlap: ScheduleOverlapPolicy;
  checkFirst: boolean;
  checkCommand: string;
  onDone: ScheduleDonePolicy;
  runWhenClosed: boolean;
}

function draftFrom(schedule: Schedule): Draft {
  return {
    name: schedule.name,
    agentId: schedule.launch.agentId,
    presetId: schedule.launch.presetId,
    prompt: schedule.launch.prompt,
    worktreeId: schedule.launch.worktreeId,
    newWorktree: schedule.launch.newWorktree !== null,
    baseBranch: schedule.launch.newWorktree?.baseBranch ?? "",
    fromRemote: schedule.launch.newWorktree?.fromRemote ?? false,
    cadence: choiceFromCron(schedule.cadence.cron),
    missedRuns: schedule.policies.missedRuns,
    overlap: schedule.policies.overlap,
    checkFirst: schedule.policies.precondition !== null,
    checkCommand: schedule.policies.precondition?.command ?? "",
    onDone: schedule.policies.onDone,
    runWhenClosed: schedule.policies.runWhenClosed,
  };
}

/** A new schedule's draft carries #15974's defaults, read from the one place they live. */
function blankDraft(agentId: string, starter: ScheduleStarter | null): Draft {
  const blank = draftFrom(
    createSchedule({ id: "", projectId: "", name: "", launch: { agentId, prompt: "" } })
  );
  if (!starter) return blank;
  // The agent stays the user's to pick; everything else a starter names is filled in.
  return {
    ...blank,
    name: starter.name,
    prompt: starter.prompt,
    cadence: choiceFromCron(starter.cron),
  };
}

const DRAFT_KEYS: readonly (keyof Draft)[] = [
  "name",
  "agentId",
  "presetId",
  "prompt",
  "worktreeId",
  "newWorktree",
  "baseBranch",
  "fromRemote",
  "cadence",
  "missedRuns",
  "overlap",
  "checkFirst",
  "checkCommand",
  "onDone",
  "runWhenClosed",
];

/** The cadence counts by the expression it saves, not by which picker state wrote it. */
function sameDraft(a: Draft, b: Draft): boolean {
  return DRAFT_KEYS.every((key) =>
    key === "cadence" ? a.cadence.cron === b.cadence.cron : a[key] === b[key]
  );
}

type FieldKey =
  | "name"
  | "agentId"
  | "baseBranch"
  | "prompt"
  | "cron"
  | "runWhenClosed"
  | "checkCommand";

/** Form order, so a failed save lands on the first problem a reader would reach. */
const FIELD_ORDER: readonly FieldKey[] = [
  "name",
  "agentId",
  "baseBranch",
  "prompt",
  "cron",
  "runWhenClosed",
  "checkCommand",
];

const FIELD_ROW: Record<FieldKey, string> = {
  name: "schedule-field-name",
  agentId: "schedule-field-agent",
  baseBranch: "schedule-field-base-branch",
  prompt: "schedule-field-prompt",
  cron: "schedule-field-cadence",
  runWhenClosed: "schedule-field-run-when-closed",
  checkCommand: "schedule-field-check-command",
};

const ISSUE_FIELD: Record<string, FieldKey> = {
  name: "name",
  "launch.prompt": "prompt",
  "launch.agentId": "agentId",
  "launch.newWorktree": "baseBranch",
  "launch.newWorktree.baseBranch": "baseBranch",
  "cadence.cron": "cron",
  "policies.precondition.command": "checkCommand",
  [RUN_WHEN_CLOSED_PATH]: "runWhenClosed",
};

/**
 * Why this machine's OS job can't start Daintree for the draft's cadence, or
 * null when it can or the cadence isn't valid yet (its own field says so).
 * Without main's context yet, nothing is judged here; main still refuses.
 */
function runWhenClosedReason(
  draft: Draft,
  timeZone: string,
  context: ScheduleOsJobContext | null
): string | null {
  if (!context) return null;
  const cadence = { cron: draft.cadence.cron, timeZone };
  // Whether this machine or build can have the job at all doesn't wait for a valid cadence.
  if (context.kind === null || context.unavailable !== null) {
    return runWhenClosedIssue(cadence, context);
  }
  if (choiceIssue(draft.cadence) !== null || !validateCadence(cadence).ok) return null;
  return runWhenClosedIssue(cadence, context);
}

/** Which of the project's switches keep "Run when Daintree isn't running" from counting. */
function runWhenClosedGateReason(switches: ProjectScheduleSwitches | null): string | null {
  if (!switches) return null;
  const { schedulesOn, startWhenClosed } = switches;
  const off = [
    ...(schedulesOn ? [] : [SCHEDULES_ON_LABEL]),
    ...(startWhenClosed ? [] : [START_WHEN_CLOSED_LABEL]),
  ].map((label) => `"${label}"`);
  if (off.length === 0) return null;
  return `Turn on the ${off.join(" and ")} ${off.length > 1 ? "switches" : "switch"} in the Schedules tab for this project to use this`;
}

/** The same reasons main gives, checked here so a field says what's wrong before Save. */
function localIssues(
  draft: Draft,
  runWhenClosed: string | null
): Partial<Record<FieldKey, string>> {
  const issues: Partial<Record<FieldKey, string>> = {};
  if (draft.name.trim() === "") issues.name = "Name the schedule";
  if (draft.agentId === "") issues.agentId = "Choose an agent";
  if (draft.newWorktree && draft.baseBranch.trim() === "") {
    issues.baseBranch = "Choose a base branch";
  }
  if (draft.prompt.trim() === "") issues.prompt = "Enter a prompt for the agent";
  const incomplete = choiceIssue(draft.cadence);
  const cron = validateCadence({ cron: draft.cadence.cron, timeZone: "UTC" });
  if (incomplete) issues.cron = incomplete;
  else if (!cron.ok) issues.cron = cron.error.message;
  if (draft.runWhenClosed && runWhenClosed !== null) issues.runWhenClosed = runWhenClosed;
  if (draft.checkFirst && draft.checkCommand.trim() === "") {
    issues.checkCommand = "Enter a command, or turn the check off";
  }
  return issues;
}

const CONTROL_SELECTOR = "input, textarea, button";

function focusField(key: FieldKey): void {
  // A checkbox's id is on the control itself; every other field's is on its row.
  const row = document.getElementById(FIELD_ROW[key]);
  const control = row?.matches(CONTROL_SELECTOR)
    ? row
    : row?.querySelector<HTMLElement>(CONTROL_SELECTOR);
  control?.focus();
}

interface ScheduleEditorProps {
  /** Null for a new schedule. */
  schedule: Schedule | null;
  defaultAgentId: string;
  /** A new schedule opened from a starter: its name, cadence and prompt fill the draft. */
  starter?: ScheduleStarter | null;
  worktrees: readonly WorktreeChoice[];
  /** The project's worktree ids once known, null until then: a target missing from `worktrees` is only called missing against a known list. */
  worktreeIds: ReadonlySet<string> | null;
  now: number;
  /** What main judges "Run when Daintree isn't running" by; null until it has answered. */
  osJobContext: ScheduleOsJobContext | null;
  /** The project's switches (#16166), kept current while editing; null until read. */
  projectSwitches: ProjectScheduleSwitches | null;
  /** Why the project's switches couldn't be read, or null. */
  projectSwitchesError?: string | null;
  /** Kept current every render, so the dialog can guard Cancel and dismissal. */
  leaveStateRef: RefObject<EditorLeaveState | null>;
  onSaved: (snapshot: SchedulesSnapshot, scheduleId: string) => void;
  /** A confirmed delete is about to go to main; the schedule's row is still on screen. */
  onDeleting?: (scheduleId: string) => void;
  onDeleted: (snapshot: SchedulesSnapshot, deletedId: string) => void;
  onCancel: () => void;
  /** Leaves the editor for Agent settings, which takes over the settings it sits on. */
  onOpenAgentSettings: () => void;
}

const MAIN_CHECKOUT_VALUE = "__main__";
const NEW_WORKTREE_VALUE = "__new_worktree__";
const RUN_WHEN_CLOSED_DESCRIPTION: Record<ScheduleOsJobKind, string> = {
  "launch-agent":
    "macOS starts Daintree without a window when a run is due. One due while the Mac sleeps follows Missed runs when it wakes",
  "systemd-timer":
    "systemd starts Daintree without a window when a run is due. One due while the computer sleeps or is off follows Missed runs when it wakes or you next log in",
  "task-scheduler":
    "Windows starts Daintree without a window when a run is due and you're signed in, waking the PC where wake timers are allowed. One it missed follows Missed runs when Windows catches up",
};
const RUN_WHEN_CLOSED_FALLBACK_DESCRIPTION = "Daintree starts without a window when a run is due";
const PREVIEW_RUNS = 3;
/** How long the cadence must sit still before its words or error are read out. */
const CADENCE_ANNOUNCE_SETTLE_MS = 600;
const NO_PRESET_VALUE = "__none__";
const ASSISTANT_AGENT_DESCRIPTION =
  "Starts a new Assistant session with its own settings. It can launch agents in this project, other projects and your hosts";
/** The Assistant runs in a tab of its own, so there's no background to move it to. */
const ASSISTANT_DONE_OPTIONS = DONE_OPTIONS.filter((option) => option.value !== "background");
const ASSISTANT_DONE_CONSEQUENCE: Record<ScheduleDonePolicy, string> = {
  keep: "The Assistant session stays open. Agents it launched keep running",
  background: "The Assistant session stays open. Agents it launched keep running",
  close:
    "The Assistant session closes; its conversation can still be resumed. Agents it launched keep running",
};

export function ScheduleEditor({
  schedule,
  defaultAgentId,
  starter = null,
  worktrees,
  worktreeIds,
  now,
  osJobContext,
  projectSwitches,
  projectSwitchesError = null,
  leaveStateRef,
  onSaved,
  onDeleting,
  onDeleted,
  onCancel,
  onOpenAgentSettings,
}: ScheduleEditorProps) {
  const [base, setBase] = useState<Schedule | null>(schedule);
  const initial = useMemo(
    () => (base ? draftFrom(base) : blankDraft(defaultAgentId, starter)),
    [base, defaultAgentId, starter]
  );
  const [draft, setDraft] = useState<Draft>(initial);
  const [attempted, setAttempted] = useState(false);
  const [touched, setTouched] = useState<Partial<Record<FieldKey, boolean>>>({});
  const [serverIssues, setServerIssues] = useState<ScheduleIssue[]>([]);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<Schedule | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [submitSummary, setSubmitSummary] = useState("");
  const loadLatestRef = useRef<HTMLButtonElement>(null);

  const agents = useFirstAgentOptions();
  const { presets, shipped, preset, presetStatus, stopsAtPrompts, ownModeOverridesAuto } =
    useScheduleLaunchOptions(draft.agentId, draft.presetId);

  const isNew = base === null;
  const dirty = !sameDraft(draft, initial);
  const timeZone = base?.cadence.timeZone ?? machineTimeZone();
  const runWhenClosedRefusal = runWhenClosedReason(draft, timeZone, osJobContext);
  // The option counts only while the project lets Daintree start for its
  // schedules, so it reads as on only then (#16168). The draft keeps what's
  // stored, so turning the project's switches back on brings it back.
  const projectStarts = projectSwitches !== null && projectStartsDaintree(projectSwitches);
  const projectGateReason = projectSwitchesError
    ? `${projectSwitchesError}, so this option keeps its saved setting`
    : runWhenClosedGateReason(projectSwitches);
  const issues = localIssues(draft, projectStarts ? runWhenClosedRefusal : null);

  useEffect(() => {
    leaveStateRef.current = { dirty, saving, isNew, name: base?.name ?? draft.name };
  });
  useEffect(() => () => void (leaveStateRef.current = null), [leaveStateRef]);

  useEffect(() => {
    if (conflict) loadLatestRef.current?.focus();
  }, [conflict]);

  const serverError = (key: FieldKey) =>
    serverIssues.find((issue) => ISSUE_FIELD[issue.path] === key)?.message;
  const errorFor = (key: FieldKey): string | undefined =>
    serverError(key) ?? (attempted || touched[key] ? issues[key] : undefined);
  const markTouched = (key: FieldKey) => setTouched((prev) => ({ ...prev, [key]: true }));
  const update = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
    // The option is judged by the cadence too, so a new cadence clears its refusal.
    const fields: readonly string[] = key === "cadence" ? ["cron", "runWhenClosed"] : [key];
    setServerIssues((prev) =>
      prev.filter((issue) => !fields.includes(ISSUE_FIELD[issue.path] ?? ""))
    );
    setSaveError(null);
    setSubmitSummary("");
  };

  const cadence =
    choiceIssue(draft.cadence) === null
      ? validateCadence({ cron: draft.cadence.cron, timeZone })
      : null;
  const cadenceWordsNow = cadence?.ok ? describeParsedCron(cadence.cron) : null;
  const nextRuns = (() => {
    if (!cadence?.ok) return [];
    try {
      return nextCronOccurrences(cadence.cron, cadence.timeZone, now, PREVIEW_RUNS);
    } catch {
      return [];
    }
  })();
  const nextRun = nextRuns[0] ?? null;

  // Read out once editing settles: the cadence in words and its next run while it's
  // valid, and what's wrong while it isn't, so a change between two bad values is heard.
  const cronError = errorFor("cron");
  const cadenceLive =
    cadence?.ok && nextRun !== null
      ? `${cadenceWordsNow ?? "Custom schedule"}, next run ${formatRunInstant(nextRun, timeZone, now)}`
      : cronError
        ? `Cadence: ${cronError}`
        : "";
  const [settledCadenceLive, setSettledCadenceLive] = useState(cadenceLive);
  useEffect(() => {
    const timer = setTimeout(() => setSettledCadenceLive(cadenceLive), CADENCE_ANNOUNCE_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [cadenceLive]);

  const agentOptions: SettingsSelectOption[] = agents.map((agent) => ({
    value: agent.id,
    label: agent.name,
    icon: resolveAgentIcon(agent.iconId),
  }));
  agentOptions.push({
    value: SCHEDULE_ASSISTANT_AGENT_ID,
    label: SCHEDULE_ASSISTANT_NAME,
    icon: DaintreeIcon,
  });
  const assistant = isScheduleAssistantAgentId(draft.agentId);
  if (draft.agentId && !assistant && !agents.some((agent) => agent.id === draft.agentId)) {
    const config = getEffectiveAgentConfig(draft.agentId);
    agentOptions.push({
      value: draft.agentId,
      label: `${config?.name ?? draft.agentId} (not installed)`,
      icon: resolveAgentIcon(config?.iconId ?? draft.agentId),
    });
  }

  // Radix Select can't hold an empty value, so "no preset" travels as a sentinel.
  const presetOptions: SettingsSelectOption[] = [
    { value: NO_PRESET_VALUE, label: "No preset" },
    ...presets.map((p) => ({
      value: p.id,
      label: p.name,
      ...(shipped?.pluginName !== undefined &&
        shipped.presets.some((own) => own.id === p.id) && { description: shipped.label }),
    })),
  ];
  // A preset its stores haven't read yet is shown as loading, never as missing.
  const presetMissing = presetStatus === "missing";
  if (draft.presetId !== null && (presetMissing || presetStatus === "loading")) {
    presetOptions.push({
      value: draft.presetId,
      label: presetMissing ? "Missing preset" : "Loading preset…",
    });
  }

  const worktreeOptions: SettingsSelectOption[] = [
    ...worktrees.map((choice) => ({
      value: choice.id ?? MAIN_CHECKOUT_VALUE,
      label: choice.label,
    })),
    { value: NEW_WORKTREE_VALUE, label: "New worktree for each run" },
  ];
  if (draft.worktreeId !== null && !worktrees.some((choice) => choice.id === draft.worktreeId)) {
    worktreeOptions.push({
      value: draft.worktreeId,
      label: unlistedWorktreeLabel(draft.worktreeId, worktreeIds),
    });
  }

  const agentName = getEffectiveAgentConfig(draft.agentId)?.name ?? "This agent";
  // Before main's context arrives, judged by the platform the view runs on.
  const osJobKind: ScheduleOsJobKind | null = scheduleOsJobKindHere(osJobContext);
  // Shown where an OS job exists, and wherever the option is already on so it can be turned off.
  const showRunWhenClosed = draft.runWhenClosed || osJobKind !== null;

  const save = async () => {
    setAttempted(true);
    const invalid = FIELD_ORDER.filter((key) => issues[key] !== undefined);
    if (invalid.length > 0) {
      setSubmitSummary(
        `Fix ${pluralize(invalid.length, "field")} to ${isNew ? "create this schedule" : "save your changes"}`
      );
      focusField(invalid[0]!);
      return;
    }
    setSaving(true);
    setSaveError(null);
    setSubmitSummary("");
    const policies = {
      missedRuns: draft.missedRuns,
      overlap: draft.overlap,
      precondition: draft.checkFirst ? { command: draft.checkCommand } : null,
      onDone: draft.onDone,
      // A stored opt-in main would refuse, or just did, is dropped while the
      // project hides the option: it reads as off, and there'd be no way left to
      // turn it off.
      runWhenClosed:
        draft.runWhenClosed &&
        (projectStarts ||
          (runWhenClosedRefusal === null && serverError("runWhenClosed") === undefined)),
    };
    const launch = {
      agentId: draft.agentId,
      presetId: draft.presetId,
      prompt: draft.prompt,
      worktreeId: draft.newWorktree ? null : draft.worktreeId,
      newWorktree: draft.newWorktree
        ? { baseBranch: draft.baseBranch, fromRemote: draft.fromRemote }
        : null,
    };
    const refused = (found: ScheduleIssue[]) => {
      setServerIssues(found);
      const first = FIELD_ORDER.find((key) =>
        found.some((issue) => ISSUE_FIELD[issue.path] === key)
      );
      setSubmitSummary(`Fix ${pluralize(found.length, "field")} to save this schedule`);
      if (first) requestAnimationFrame(() => focusField(first));
    };
    try {
      if (base === null) {
        const outcome = await schedulesClient.create({
          name: draft.name,
          launch,
          cron: draft.cadence.cron,
          // The zone the preview and the option's check used, so the schedule is stored in it.
          timeZone,
          policies,
        });
        if (outcome.status === "invalid") refused(outcome.issues);
        else onSaved(outcome.snapshot, outcome.schedule.id);
      } else {
        const outcome = await schedulesClient.update(base.id, base.updatedAt, {
          name: draft.name,
          cadence: { cron: draft.cadence.cron, timeZone: base.cadence.timeZone },
          launch,
          policies,
        });
        switch (outcome.status) {
          case "saved":
            onSaved(outcome.snapshot, outcome.schedule.id);
            break;
          case "invalid":
            refused(outcome.issues);
            break;
          case "conflict":
            setConflict(outcome.schedule);
            break;
          case "not-found":
            setSaveError("This schedule was deleted in another window, so there's nothing to save");
            break;
        }
      }
    } catch (error) {
      logError("Failed to save schedule", error);
      setSaveError(formatErrorMessage(error, "Couldn't save the schedule"));
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!base) return;
    onDeleting?.(base.id);
    setDeleting(true);
    setDeleteError(null);
    try {
      const outcome = await schedulesClient.remove(base.id);
      setConfirmingDelete(false);
      onDeleted(outcome.snapshot, base.id);
    } catch (error) {
      logError("Failed to delete schedule", error);
      setDeleteError(formatErrorMessage(error, "Couldn't delete the schedule"));
    } finally {
      setDeleting(false);
    }
  };

  const takeConflict = () => {
    if (!conflict) return;
    setBase(conflict);
    setDraft(draftFrom(conflict));
    setConflict(null);
    setServerIssues([]);
    setSubmitSummary("");
  };

  const formIssue = serverIssues.find((issue) => !(issue.path in ISSUE_FIELD));
  // What Create commits, said where the button is: the default cadence sits
  // below the fold of a new form, and a schedule starts on.
  const newSummary =
    isNew && cadence?.ok
      ? `${cadenceWordsNow ?? draft.cadence.cron} · first run ${
          nextRun === null ? "never" : formatNextRunRelative(nextRun, now, timeZone)
        }`
      : undefined;
  const hint =
    saveError ??
    (conflict ? "Changed in another window. Load the latest version first" : undefined) ??
    formIssue?.message ??
    (submitSummary || undefined) ??
    newSummary ??
    (!isNew && !dirty ? "No changes to save" : undefined);

  return (
    <>
      <AppDialog.Body>
        {/* A save in flight holds the form, so nothing typed now is lost or half-sent. */}
        <fieldset disabled={saving} className="min-w-0 space-y-8">
          {/* Validation and save failures both land here, so a failed save is heard, not only seen. */}
          <p role="status" className="sr-only">
            {saveError ?? submitSummary}
          </p>
          <p aria-live="polite" className="sr-only">
            {settledCadenceLive}
          </p>
          {conflict && (
            <Callout
              severity="warning"
              title="This schedule changed in another window"
              action={
                <Button ref={loadLatestRef} variant="outline" size="sm" onClick={takeConflict}>
                  Load latest
                </Button>
              }
            >
              Saving now would overwrite those changes. Load the latest version, then make your
              edits again.
            </Callout>
          )}

          <SettingsSection title="What runs">
            <SettingsGroup>
              <SettingsInput
                rowId={FIELD_ROW.name}
                label="Name"
                layout="inline"
                controlWidth="wide"
                value={draft.name}
                maxLength={200}
                data-schedule-focus="name"
                onChange={(event) => update("name", event.target.value)}
                onBlur={() => markTouched("name")}
                error={errorFor("name")}
              />
              <SettingsSelect
                id={FIELD_ROW.agentId}
                label="Agent"
                controlWidth="wide"
                value={draft.agentId}
                onValueChange={(value) => {
                  update("agentId", value);
                  update("presetId", null);
                  // The Assistant has no worktree and no background to move to.
                  if (isScheduleAssistantAgentId(value)) {
                    update("worktreeId", null);
                    update("newWorktree", false);
                    if (draft.onDone === "background") update("onDone", "keep");
                  }
                }}
                options={agentOptions}
                placeholder="Choose an agent"
                description={assistant ? ASSISTANT_AGENT_DESCRIPTION : undefined}
                error={errorFor("agentId")}
              />
              {!assistant && (
                <SettingsSelect
                  label="Preset"
                  description="The agent's saved launch settings: model, flags and permissions"
                  controlWidth="wide"
                  value={draft.presetId ?? NO_PRESET_VALUE}
                  onValueChange={(value) =>
                    update("presetId", value === NO_PRESET_VALUE ? null : value)
                  }
                  options={presetOptions}
                  error={presetMissing ? "This preset no longer exists for this agent" : undefined}
                />
              )}
              {!assistant && stopsAtPrompts && (
                <div className="px-4 py-3">
                  <Callout
                    severity="warning"
                    title="This run may stop at permission prompts"
                    action={
                      <Button variant="outline" size="sm" onClick={onOpenAgentSettings}>
                        Agent settings
                      </Button>
                    }
                  >
                    {ownModeOverridesAuto ? (
                      <>
                        The arguments {agentName} launches with choose a permission mode, which
                        replaces Auto, and nobody will be there to answer a prompt. Remove that mode
                        from the arguments so Auto applies; otherwise the run waits until you open
                        it.
                      </>
                    ) : getPermissionAutoArgs(draft.agentId).length > 0 ? (
                      <>
                        {agentName} launches on its own permission defaults with{" "}
                        {preset ? `the ${preset.name} preset` : "no preset"}, and nobody will be
                        there to answer a prompt. Choose a preset set to Auto, so {agentName}{" "}
                        approves actions under its own rules, or to Skip all, which approves
                        everything; otherwise the run waits until you open it.
                      </>
                    ) : isAgentTerminalBypassSupported(draft.agentId) ? (
                      <>
                        {agentName} asks before it runs commands or edits files with{" "}
                        {preset ? `the ${preset.name} preset` : "no preset"}, and nobody will be
                        there to answer. Choose a preset that skips permission prompts, or the run
                        waits until you open it.
                      </>
                    ) : (
                      <>
                        {agentName} launches on its own permission defaults with{" "}
                        {preset ? `the ${preset.name} preset` : "no preset"}, and Daintree has no
                        flag to skip its prompts, so the run waits at any prompt until you open it.
                      </>
                    )}
                  </Callout>
                </div>
              )}
              {!assistant && (
                <SettingsSelect
                  label="Worktree"
                  description={
                    draft.newWorktree
                      ? "Each run gets its own worktree and branch, and they stay until you delete them"
                      : "Where the agent works. The main checkout is the project folder itself"
                  }
                  controlWidth="wide"
                  value={
                    draft.newWorktree
                      ? NEW_WORKTREE_VALUE
                      : (draft.worktreeId ?? MAIN_CHECKOUT_VALUE)
                  }
                  onValueChange={(value) => {
                    update("newWorktree", value === NEW_WORKTREE_VALUE);
                    update(
                      "worktreeId",
                      value === MAIN_CHECKOUT_VALUE || value === NEW_WORKTREE_VALUE ? null : value
                    );
                  }}
                  options={worktreeOptions}
                />
              )}
              {!assistant && draft.newWorktree && (
                <SettingsDependents>
                  <ScheduleBaseBranch
                    id={FIELD_ROW.baseBranch}
                    baseBranch={draft.baseBranch}
                    error={errorFor("baseBranch")}
                    onChange={(base) => {
                      update("baseBranch", base.baseBranch);
                      update("fromRemote", base.fromRemote);
                    }}
                  />
                </SettingsDependents>
              )}
              <SettingsTextarea
                rowId={FIELD_ROW.prompt}
                label="Prompt"
                description={
                  assistant
                    ? "Sent to the Assistant as written when each run starts. Say where the work should run"
                    : "Sent to the agent as written when each run starts"
                }
                rows={5}
                value={draft.prompt}
                placeholder="Check for outdated dependencies, update the safe ones, and open a pull request"
                onChange={(event) => update("prompt", event.target.value)}
                onBlur={() => markTouched("prompt")}
                error={errorFor("prompt")}
              />
            </SettingsGroup>
          </SettingsSection>

          <SettingsSection title="When it runs">
            <SettingsGroup>
              <CadencePicker
                choice={draft.cadence}
                onChange={(next) => {
                  update("cadence", next);
                  // A typed expression is judged when the field is left; a picked one at once.
                  if (next.kind !== "custom") markTouched("cron");
                }}
                errorRowId={FIELD_ROW.cron}
                error={cronError}
                onCustomBlur={() => markTouched("cron")}
                words={cadenceWordsNow}
                runs={nextRuns}
                timeZone={timeZone}
                now={now}
              />
            </SettingsGroup>
            <SettingsGroup>
              <SettingsPresetGroup
                label="Missed runs"
                description={MISSED_RUN_CONSEQUENCE[draft.missedRuns]}
                options={MISSED_RUN_OPTIONS}
                value={draft.missedRuns}
                onChange={(value) => update("missedRuns", value)}
              />
              <SettingsPresetGroup
                label="If the last run is still going"
                description={OVERLAP_CONSEQUENCE[draft.overlap]}
                options={OVERLAP_OPTIONS}
                value={draft.overlap}
                onChange={(value) => update("overlap", value)}
              />
            </SettingsGroup>
            {showRunWhenClosed && (
              <SettingsGroup>
                <SettingsCheckbox
                  id={FIELD_ROW.runWhenClosed}
                  label="Run when Daintree isn't running"
                  description={
                    projectGateReason ??
                    (!draft.runWhenClosed && runWhenClosedRefusal !== null
                      ? runWhenClosedRefusal
                      : osJobKind
                        ? RUN_WHEN_CLOSED_DESCRIPTION[osJobKind]
                        : RUN_WHEN_CLOSED_FALLBACK_DESCRIPTION)
                  }
                  checked={projectStarts && draft.runWhenClosed}
                  onChange={(value) => update("runWhenClosed", value)}
                  // Never locked on: an option main would refuse can always be turned off.
                  disabled={
                    !projectStarts || (!draft.runWhenClosed && runWhenClosedRefusal !== null)
                  }
                  // Said at once: the box was just ticked, or the cadence just moved under it.
                  error={
                    draft.runWhenClosed
                      ? (serverError("runWhenClosed") ??
                        (projectStarts ? issues.runWhenClosed : undefined))
                      : undefined
                  }
                />
              </SettingsGroup>
            )}
          </SettingsSection>

          <SettingsSection title="Before and after each run">
            <SettingsGroup>
              <SettingsCheckbox
                label="Check a command first"
                description="The run goes ahead only when the command exits with 0"
                checked={draft.checkFirst}
                onChange={(value) => update("checkFirst", value)}
              />
              {/* The command is the check's whole configuration, so it shows only while the check is on. */}
              {draft.checkFirst && (
                <SettingsDependents>
                  <SettingsInput
                    rowId={FIELD_ROW.checkCommand}
                    label="Command"
                    description={
                      assistant
                        ? "Runs in a shell in the project folder"
                        : draft.newWorktree
                          ? "Runs in a shell in the project folder, before a worktree is made, so a skipped run leaves none behind"
                          : "Runs in a shell in the schedule's worktree"
                    }
                    className="font-mono"
                    spellCheck={false}
                    autoComplete="off"
                    value={draft.checkCommand}
                    placeholder="git fetch -q && ! git diff --quiet HEAD @{u}"
                    onChange={(event) => update("checkCommand", event.target.value)}
                    onBlur={() => markTouched("checkCommand")}
                    error={errorFor("checkCommand")}
                  />
                </SettingsDependents>
              )}
              <SettingsPresetGroup
                label={
                  assistant ? "When the Assistant reports done" : "When the agent reports done"
                }
                description={
                  assistant
                    ? ASSISTANT_DONE_CONSEQUENCE[draft.onDone]
                    : DONE_CONSEQUENCE[draft.onDone]
                }
                options={assistant ? ASSISTANT_DONE_OPTIONS : DONE_OPTIONS}
                value={draft.onDone}
                onChange={(value) => update("onDone", value)}
              />
            </SettingsGroup>
          </SettingsSection>
        </fieldset>
      </AppDialog.Body>

      <AppDialog.Footer
        leadingAction={
          isNew
            ? undefined
            : {
                label: "Delete schedule…",
                intent: "destructive",
                onClick: () => setConfirmingDelete(true),
                disabled: saving,
              }
        }
        hint={hint}
        secondaryAction={{ label: "Cancel", onClick: onCancel, disabled: saving }}
        primaryAction={{
          label: isNew ? "Create schedule" : "Save changes",
          onClick: () => void save(),
          loading: saving,
          disabled: !isNew && !dirty,
        }}
      />

      {base && (
        <ConfirmDialog
          isOpen={confirmingDelete}
          variant="destructive"
          zIndex="nested"
          title={`Delete '${base.name}'?`}
          description="It stops running, and its settings and prompt are gone from this machine. Terminals its past runs opened stay open."
          confirmLabel={deleteError ? "Retry delete" : "Delete schedule"}
          isBusy={deleting}
          onConfirm={() => void remove()}
          onClose={() => {
            setConfirmingDelete(false);
            setDeleteError(null);
          }}
        >
          {deleteError && <InlineError role="alert">{deleteError}</InlineError>}
        </ConfirmDialog>
      )}
    </>
  );
}
