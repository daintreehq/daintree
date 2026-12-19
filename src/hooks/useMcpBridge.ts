import { useEffect } from "react";
import { actionService } from "@/services/ActionService";
import { logError } from "@/utils/logger";
import {
  MAIN_DISPATCH_DEADLINE_MS,
  requestMcpConfirmation,
  useMcpConfirmStore,
  type McpConfirmPreviewPatch,
  type McpConfirmResolution,
  type McpConfirmSelectableTarget,
} from "@/store/mcpConfirmStore";
import { usePanelStore } from "@/store/panelStore";
import { terminalHasRunningAgentSession } from "@/utils/destructiveSessionConfirm";
import { deriveTerminalChrome } from "@/utils/terminalChrome";
import { runWithMcpSpawnFocusSuppressed } from "@/store/mcpSpawnFocusGuard";
import {
  formatSubmodulePreviewLines,
  formatTeardownPreviewLines,
  formatWorktreeDeletePreviewLines,
  settleWorktreeDeleteOutcome,
  worktreeDeleteBlockedBy,
  worktreeDeleteContentRisk,
  worktreeDeleteRefusedBy,
  type WorktreeDeletePreviewOutcome,
  type WorktreeSubmoduleDeleteBlock,
} from "@shared/utils/worktreeDeletePreview";
import { deriveEffectiveTier } from "@/services/actions/deriveEffectiveTier";
import { isProtectedBranch as isProtectedBranchName } from "@shared/utils/gitConstants";
import type {
  ForgeCreateIssuePreview,
  ForgeIssueCommentPreview,
} from "@/components/Forge/forgeWritePreview";
import {
  readDispatchRecipeId,
  readDispatchTerminalCommand,
  readDispatchTerminalCwd,
  TERMINAL_LAUNCH_ACTION_ID,
} from "@/services/actions/effectiveDanger";
import type { TerminalLaunchPreview } from "@/lib/mcpTerminalLaunchPreview";
import type { StartHeldChoice, StartHeldPaneSnapshot } from "@/lib/mcpStartHeldPreview";
import {
  agentPresetPreviewSubject,
  boundStartHeldTitle,
  MAX_START_HELD_SUBJECT_CHARS,
} from "@/lib/mcpConfirmSubjects";
import { useRecipeStore } from "@/store/recipeStore";
import { recipeApprovalDigest } from "@/utils/recipeApprovalDigest";
import {
  resolveWorktreeLocation,
  type WorktreeLocationArgs,
} from "@/services/actions/definitions/locationArgs";
import type {
  ActionContext,
  ActionDispatchResult,
  ActionId,
  HostApprovedPush,
  HostApprovedRecipeRun,
  HostApprovedTarget,
  HostCallerOrigin,
} from "@shared/types/actions";
import type {
  McpApprovalScope,
  McpConfirmationDecision,
  McpDispatchHoldPhase,
  McpSessionOrigin,
} from "@shared/types/ipc/mcpServer";
import { isPtyPanel, type TerminalSpawnSource } from "@shared/types/panel";
import { TerminalKillBatchIdsSchema } from "@shared/types/terminalKillBatch";
import { TerminalCloseManyArgsSchema } from "@shared/types/mcpBatch";
import { TRASH_TTL_MS } from "@shared/config/trash";
import { formatErrorMessage } from "@shared/utils/errorMessage";
import { formatNoPanelMessage } from "@shared/utils/terminalInOtherProject";
import { arePanelsRestored } from "@/utils/stateHydration/panelRestoreGate";
import { summarizeMcpArgs } from "@shared/utils/mcpArgsSummary";
import { isGenericNativeGrantEligible } from "@shared/config/nativeGrantUsePolicies";
import { getCurrentViewStore } from "@/store/createWorktreeStore";
import { MCP_PREVIEW_CAUTION_PREFIX } from "@shared/utils/mcpPreviewLines";
import { resolveMcpConfirmRequester } from "@/lib/mcpConfirmRequester";
import { waitForWorktreeSnapshot } from "@/store/worktreeSnapshotSync";
import { withReplayedWorktreeDetails } from "@/services/actions/replayedContextWorktree";
import {
  isAgentPresetMutationAction,
  type AgentPresetMutationActionId,
} from "@/services/actions/definitions/agentPresetMutationIds";
import type { AgentPresetMutation } from "@/services/actions/definitions/agentPresetMutation";
import {
  accountRowLines,
  accountRowTarget,
  planAgentAccountAdd,
  type PlannedAccountRow,
} from "@/services/actions/definitions/agentAccountAdd";
import { pluralize } from "@/lib/pluralize";
import { useAgentSettingsStore } from "@/store/agentSettingsStore";
import { ASSISTANT_PRESET_MOVE_DELEGATE } from "@shared/config/assistantConfirmationDelegation";
import { OwnFallbackStepFailedError } from "@/services/actions/ownFallbackStep";

/**
 * What the approver reads when a preview could not be built at all, such as a
 * preview module that failed to load. Empty lines would read as "nothing to
 * show"; this says the content is unknown.
 */
const PREVIEW_UNAVAILABLE_LINE = `${MCP_PREVIEW_CAUTION_PREFIX}The preview could not be loaded, so what this will change could not be verified.`;

const REJECTION_RESULT: ActionDispatchResult = {
  ok: false,
  error: {
    code: "USER_REJECTED",
    message: "User rejected the confirmation request.",
  },
};

/**
 * The approval arrived, but main had already given up on the request (#14989).
 *
 * Distinct from {@link TIMEOUT_RESULT}, which means nobody answered: here a
 * human DID approve, and the point is that we must not act on it. Main dropped
 * the pending dispatch at its deadline and told the agent the call timed out,
 * so running the action now would do it on the strength of a result the caller
 * was told never happened. The response itself is very likely discarded;
 * refusing is about not doing the work.
 */
const LATE_APPROVAL_RESULT: ActionDispatchResult = {
  ok: false,
  error: {
    code: "CONFIRMATION_TIMEOUT",
    message: "The approval arrived after the request had timed out, so nothing ran.",
  },
};

/**
 * The same refusal for a force delete whose live re-check outlasted the run it
 * was granted: an approval is still not permission to delete after main's
 * deadline.
 */
const EXPIRED_APPROVAL_RESULT: ActionDispatchResult = {
  ok: false,
  error: {
    code: "CONFIRMATION_TIMEOUT",
    message:
      "Force delete refused: the request passed its dispatch deadline before the approval could be re-checked, so nothing was deleted.",
  },
};

const TIMEOUT_RESULT: ActionDispatchResult = {
  ok: false,
  error: {
    code: "CONFIRMATION_TIMEOUT",
    message: "Confirmation request timed out before the user responded.",
  },
};

/**
 * An approved push whose confirm measured nothing (#15646): the read failed,
 * found no branch or destination, or never ran because the worktree didn't
 * resolve when the modal opened. The approval then names no branch, commit or
 * destination, and a push is only ever allowed to publish what one did — so it
 * is refused rather than run against whatever the worktree holds now. The
 * modal still allowed the click, with its "couldn't verify" warning, because a
 * permanently disabled approve button would strand the request until timeout.
 */
const UNREVIEWED_PUSH_RESULT: ActionDispatchResult = {
  ok: false,
  error: {
    code: "CONFIRMATION_REQUIRED",
    message:
      "Push refused: the confirmation couldn't read what this push would publish, so the approval covers no branch, commit or destination. Nothing was pushed. Call again to raise a fresh confirmation with the push's preview.",
  },
};

/**
 * The same timeout, for a request that never reached the screen: its view was
 * reported hidden throughout, or other requests were ahead of it until its
 * time ran out (#14989). An observation, not a refusal. A view of a host's
 * project is always on the machine the person works at, never the host, so
 * the agent there is told where it was rather than left to guess its own
 * screen.
 */
export function unseenTimeoutResult(hostId: string | undefined): ActionDispatchResult {
  const where = hostId
    ? "It was raised on the machine the person works at, in the window showing this host's project, and never reached the screen there"
    : "It never reached the screen";
  return {
    ok: false,
    error: {
      code: "CONFIRMATION_TIMEOUT",
      message: `Confirmation timed out without a response. ${where}: the view was hidden, or other requests were ahead of it. Nobody saw it to answer, and nothing was declined.`,
    },
  };
}

/**
 * How long a dispatch waits for an in-flight worktree snapshot (#13348): the
 * worktree port's own request deadline, well inside main's 30s dispatch clock,
 * so a stuck fetch costs the action its fresh map but never its run.
 */
const MCP_SNAPSHOT_WAIT_MS = 10_000;

/**
 * Of the gated actions that carry a `recipeId`, the ones that actually START
 * the recipe's terminals. `recipe.delete` and `recipe.saveToRepo` are gated too
 * and preview the same content, but telling the approver those terminals are
 * about to run would be false.
 *
 * No longer only a wording concern: membership is also what issues the run
 * approval (#12263), so an action dropped from this list previews its recipe
 * honestly and then silently falls back to the three-terminal unapproved cap.
 * Still cannot skip a gate in either direction — `resolveEffectiveActionDanger`
 * owns that from the args alone — and a wrongly-added action would issue an
 * approval nothing reads, since only the three launch paths forward it.
 */
const RECIPE_SPAWNING_ACTIONS = new Set([
  "recipe.run",
  "worktree.createWithRecipe",
  "workflow.startWorkOnIssue",
]);

const MCP_SPAWN_TAGGED_ACTIONS = new Set([
  "recipe.run",
  "terminal.duplicate",
  "terminal.new",
  "workflow.startWorkOnIssue",
  "worktree.createWithRecipe",
  "worktree.resource.connect",
]);

function shouldTagMcpSpawn(actionId: string): boolean {
  // The preset writes launch nothing, and their strict schemas would refuse the
  // spawn fields as unknown (#16047). The account actions launch nothing either
  // (#17079), and the add's rows are planned from these very arguments.
  if (isAgentPresetMutationAction(actionId)) return false;
  if (actionId === "agent.addAccount" || actionId === "agent.listAccounts") return false;
  return actionId.startsWith("agent.") || MCP_SPAWN_TAGGED_ACTIONS.has(actionId);
}

/**
 * What a confirm modal should preview, resolved once per dispatch. Raw args
 * ({worktreeId, force} / {cwd, setUpstream}) tell an approver nothing about
 * what the dispatch would actually affect, so each kind names a live fetch to
 * run instead. Actions with no meaningful preview resolve to `undefined` and
 * the modal just shows args as before.
 */
export type McpConfirmPreviewTarget =
  /**
   * `force` is read here, once, from the dispatch args, and carried so the
   * preview fetch, the typed-name gate and the pre-dispatch re-check all read
   * the same flag (#12115). It decides whether a gate is possible at all — a
   * non-force delete cannot destroy anything the host does not first refuse —
   * and that is the ONLY influence a caller's arguments have over the gate.
   */
  | { kind: "worktreeDelete"; worktreeId: string; force: boolean }
  | { kind: "gitPush"; cwd: string }
  | { kind: "gitPullRebase"; cwd: string }
  /**
   * `recipeId` is the id the CALLER named; the preview resolves it through
   * `getRecipeById` and `resolvedRecipeId` records the winner that resolution
   * picked, so the approved dispatch can be pinned to the recipe actually shown
   * (#11860). `spawns` says whether this dispatch will actually START those
   * terminals — `recipe.delete` and `recipe.saveToRepo` are gated and preview
   * the same content, but describing it as "starts" would be a lie.
   */
  | { kind: "recipe"; recipeId: string; resolvedRecipeId: string; spawns: boolean }
  /**
   * A batch kill's explicit target list (#12123). Unlike every kind above, this
   * one previews no async fetch: the rows come straight out of the renderer's
   * own panel store, synchronously, at request time. That is the requirement,
   * not a shortcut — the list must be complete and frozen before the dialog is
   * interactive, and a late-arriving row is a row that appears under a cursor
   * already moving toward the confirm button.
   */
  | { kind: "terminalKillBatch"; terminalIds: readonly string[] }
  /**
   * The panels Daintree's own assistant asked to close (#12881), put to the
   * user because it did not open them or their agent is mid-task. The same
   * frozen, synchronous checklist as a batch kill, for the same reason; the
   * user's selection travels back to main, which closes only those.
   */
  | { kind: "terminalClose"; terminalIds: readonly string[] }
  /**
   * The two forge writes that publish something nobody can retract (#12118).
   *
   * Unlike every other kind here, the content is already IN the dispatch
   * arguments — so no fetch, on the `recipe` model. The preview exists anyway
   * because the arguments an approver actually sees are redacted: any body over
   * `MCP_ARGS_INLINE_STRING_LIMIT` reaches `ArgumentsDisclosure` as
   * `<string: N chars>`, which is the "count instead of content" the D2 rule
   * exists to forbid. `worktreePath` is resolved the same way a push target is,
   * because neither action takes a repository — it is derived from the worktree,
   * and filing into the wrong one is the mistake nothing used to catch.
   */
  | ({ kind: "forgeCreateIssue" } & ForgeCreateIssuePreview)
  | ({ kind: "forgeAddIssueComment" } & ForgeIssueCommentPreview)
  /**
   * The launch target a `terminal.new` dispatch named (#12216). Synchronous and
   * argument-derived like the forge kinds, and for the same reason: the
   * elevation these arguments earn makes the modal the only gate on an
   * agent-initiated shell, and `ArgumentsDisclosure` redacts every command long
   * enough to be worth reading.
   */
  | ({ kind: "terminalLaunch" } & TerminalLaunchPreview)
  /**
   * The held pane a `terminal.startHeld` dispatch names and how it starts
   * (#15270): which conversation it continues is the choice the hold left to
   * the user, and the argument summary never shows the conversation.
   */
  | { kind: "terminalStartHeld"; terminalId: string; start: StartHeldChoice }
  /**
   * A user-preset write (#16047), planned from the dispatch arguments and the
   * stored presets. Synchronous like the forge kinds: the arguments are the
   * change, and the env inside them reaches the argument summary only as
   * `<object>`. Planned again at `run()`, which writes what that plan says.
   */
  | { kind: "agentPreset"; mutation: AgentPresetMutation }
  /**
   * The accounts an `agent.addAccount` dispatch asks for (#17079), a row each
   * naming the folder it makes or uses. The same frozen, synchronous checklist
   * as a batch kill: the rows come from the arguments, and the run plans the
   * same arguments again and adds only the rows left ticked.
   */
  | { kind: "agentAccountAdd"; rows: readonly PlannedAccountRow[] };

/** Section heading rendered above each kind's preview lines. */
const PREVIEW_TITLES: Record<McpConfirmPreviewTarget["kind"], string> = {
  worktreeDelete: "What this delete affects",
  gitPush: "Branch and local commits",
  gitPullRebase: "Branch and local commits",
  recipe: "Recipe contents",
  // Unused: this kind renders a selectable checklist with its own heading
  // rather than the preview card. Present so the map stays exhaustive.
  terminalKillBatch: "Panels",
  terminalClose: "Panels",
  forgeCreateIssue: "Issue to be filed",
  forgeAddIssueComment: "Comment to be posted",
  terminalLaunch: "Terminal to be opened",
  terminalStartHeld: "Held panel to be started",
  // Replaced per operation below. Present so the map stays exhaustive.
  agentPreset: "Launch preset",
  // Shown only when a pane asks to reach the add above its tier; otherwise the
  // checklist carries its own heading, like the panel ones above.
  agentAccountAdd: "Accounts to be added",
};

const AGENT_PRESET_PREVIEW_TITLES: Record<AgentPresetMutation["operation"], string> = {
  create: "Preset to be created",
  update: "Changes to this preset",
  delete: "Preset to be removed",
};

export function mcpConfirmPreviewTitle(target: McpConfirmPreviewTarget): string {
  if (target.kind === "agentPreset") return AGENT_PRESET_PREVIEW_TITLES[target.mutation.operation];
  return PREVIEW_TITLES[target.kind];
}

/**
 * Stands in for a create's id while it is only being previewed or checked; the
 * run mints the one that is stored. Fresh each time, so it can't match a real
 * preset a fallback names and refuse that as the preset naming itself.
 */
function previewPresetId(): string {
  return `user-${crypto.randomUUID()}`;
}

/**
 * The preset or its defaults changed between the preview and the approval
 * (#16047). Main reads `CONFIRMATION_REQUIRED` as "ask again", which is what
 * the caller should do: a fresh call previews the preset as it now stands.
 */
const PRESET_CHANGED_RESULT: ActionDispatchResult = {
  ok: false,
  error: {
    code: "CONFIRMATION_REQUIRED",
    message:
      "Preset write refused: the preset or its defaults changed while the confirmation was open, so the approval doesn't cover what would be written. Nothing was written. Call again to raise a fresh confirmation.",
  },
};

/**
 * Plan a preset write against this view's stores, for its preview or its refusal.
 *
 * The planner and its zod schemas load on the first preset write, never at
 * boot. The sources are read after the load, so a plan always reflects the
 * stores at the moment it is made.
 */
async function planPresetWriteHere(
  actionId: AgentPresetMutationActionId,
  args: unknown,
  context: ActionContext | undefined
) {
  const [{ planAgentPresetMutation }, { readPresetWriteSources }] = await Promise.all([
    import("@/services/actions/definitions/agentPresetMutation"),
    import("@/services/actions/definitions/agentPresetSources"),
  ]);
  // Whole-object precedence, as `ActionService` applies a pinned context.
  const projectId = (context ?? actionService.getContext()).projectId;
  return planAgentPresetMutation(
    actionId,
    args,
    readPresetWriteSources(projectId),
    previewPresetId()
  );
}

/**
 * A preset write the run would refuse, refused before anyone is asked (#16047):
 * a value the launch-time sanitiser would drop, a field the schema doesn't
 * know, or a preset that isn't the user's own. Approving one would hand the
 * user a dialog that could only end in an error, and the caller learns what to
 * fix sooner. Undefined when the write can be put to the user.
 */
async function presetWriteRefusal(
  actionId: AgentPresetMutationActionId,
  args: unknown,
  context: ActionContext | undefined
): Promise<ActionDispatchResult | undefined> {
  // A load failure leaves the store empty, and the plan refuses that itself.
  await useAgentSettingsStore
    .getState()
    .initialize()
    .catch(() => {});
  const plan = await planPresetWriteHere(actionId, args, context);
  return plan.ok
    ? undefined
    : { ok: false, error: { code: "VALIDATION_ERROR", message: plan.message } };
}

/**
 * The worktree id a `worktree.delete` targets, or undefined when it carries no
 * usable id (#11343).
 */
function worktreeIdArg(args: unknown): string | undefined {
  if (args === null || typeof args !== "object" || !("worktreeId" in args)) return undefined;
  // `in` narrows the property to `unknown` — no cast needed (and no
  // no-unsafe-type-assertion warning).
  const worktreeId = args.worktreeId;
  return typeof worktreeId === "string" && worktreeId.length > 0 ? worktreeId : undefined;
}

/**
 * Whether a `worktree.delete` dispatch asked to force past the host's refusal.
 *
 * Strict identity, never truthiness: `argsSchema` types this as an optional
 * boolean, and coercing `"false"` or `0` here would let a caller reach the
 * destructive path through a value the schema would have rejected — or, worse,
 * duck the gate with one the schema accepts as true. Anything that is not
 * literally `true` is a non-force delete, which is what `run()` passes through
 * to `worktreeClient.delete` anyway.
 */
function forceArg(args: unknown): boolean {
  if (args === null || typeof args !== "object" || !("force" in args)) return false;
  return args.force === true;
}

/**
 * How a git dispatch NAMED its target worktree, which is NOT the same question
 * as "which worktree is it".
 *
 * `"omitted"` means the caller named no selector at all and deferred to context
 * — the action itself falls back to `ctx.activeWorktreePath`, so previewing and
 * pinning that path is faithful. `"named"` means the caller did name one.
 * `"invalid"` means it named one but not a usable one (`""`, `null`, a number).
 * Those must never be silently replaced with the active worktree: the dispatch
 * would stop failing validation and start pushing a repository the caller never
 * asked for — precisely the #7880 no-silent-fallback rule for destructive
 * submissions.
 *
 * All three spellings are read, not just `cwd`: since #11543 the git actions
 * accept `worktreeId` and `worktreePath` as well, and previewing the active
 * worktree while `run()` resolved a `worktreeId` to a different one would attest
 * to a repository the approver never saw.
 */
type GitLocationArg =
  | { state: "omitted" }
  | { state: "invalid" }
  | { state: "named"; location: WorktreeLocationArgs };

const GIT_LOCATION_KEYS = ["worktreeId", "worktreePath", "cwd"] as const;

/**
 * Every spelling that identifies a worktree, including the two legacy aliases
 * `readGitLocationArg` does not read. The pin strips all of them so the
 * approved dispatch carries exactly the one selector that was previewed.
 */
const WORKTREE_SELECTOR_KEYS = new Set(["worktreeId", "worktreePath", "cwd", "rootPath", "path"]);

function readGitLocationArg(args: unknown): GitLocationArg {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return { state: "omitted" };
  const record = args as Record<string, unknown>;
  const named = GIT_LOCATION_KEYS.filter((key) => record[key] !== undefined);
  if (named.length === 0) return { state: "omitted" };
  if (named.some((key) => typeof record[key] !== "string" || record[key] === "")) {
    return { state: "invalid" };
  }
  return {
    state: "named",
    location: Object.fromEntries(named.map((key) => [key, record[key]])) as WorktreeLocationArgs,
  };
}

/**
 * Whether a git dispatch's location selector can never be valid: a spelling
 * that is empty or not a string, or two path spellings that contradict each
 * other. Such a call gets no preview, and must reach the action's own
 * validation to be rejected for what it is — unlike a well-formed selector
 * that simply didn't resolve yet, which is the approval-covers-nothing case.
 */
function isMalformedGitLocation(args: unknown, context: ActionContext | undefined): boolean {
  const named = readGitLocationArg(args);
  if (named.state === "invalid") return true;
  if (named.state !== "named") return false;
  try {
    resolveWorktreeLocation(named.location, context ?? actionService.getContext());
    return false;
  } catch {
    return true;
  }
}

/**
 * The terminal ids a `terminal.killBatch` names, or undefined when the args
 * carry no usable list (#12123).
 *
 * Validated against the SAME schema the action's `argsSchema` uses, not a
 * looser hand-rolled shape. A list this accepted but the action would not is a
 * dialog raised for a dispatch that then fails validation — and for duplicate
 * ids specifically, two rows sharing a key and a checkbox identity, where
 * unchecking one silently unchecks its twin.
 *
 * Deliberately silent on failure: a malformed list gets no checklist and falls
 * through to `argsSchema` validation, which rejects it. Repairing it here into
 * something dispatchable would put a target list in front of an approver that
 * the action would never have accepted.
 */
function terminalIdsArg(args: unknown): readonly string[] | undefined {
  if (args === null || typeof args !== "object" || !("terminalIds" in args)) return undefined;
  const parsed = TerminalKillBatchIdsSchema.safeParse(args.terminalIds);
  return parsed.success ? parsed.data : undefined;
}

/** The pane and start a `terminal.startHeld` dispatch names, or undefined when malformed. */
function startHeldArgs(args: unknown): { terminalId: string; start: StartHeldChoice } | undefined {
  if (args === null || typeof args !== "object") return undefined;
  const { terminalId, start } = args as { terminalId?: unknown; start?: unknown };
  if (typeof terminalId !== "string" || terminalId.length === 0) return undefined;
  return start === "resume" || start === "fresh" ? { terminalId, start } : undefined;
}

/** The held pane as it stands now, or undefined when it isn't held. */
function readStartHeldPane(terminalId: string): StartHeldPaneSnapshot | undefined {
  const panel = usePanelStore.getState().panelsById[terminalId];
  if (!panel || !isPtyPanel(panel) || !panel.restoreRecovery) return undefined;
  return {
    title: panel.title,
    reason: panel.restoreRecovery.reason,
    sessionId: panel.restoreRecovery.sessionId,
  };
}

/** Why the assistant's close is being put to the user (#12881). */
export const PROTECTED_CLOSE_RATIONALE = `The assistant didn't open some of these panels, or their agent was last seen working or waiting. Most closed panels stay in the trash for ${TRASH_TTL_MS / 1000} seconds, and some are discarded at once; after that their processes are gone.`;

/**
 * The checklist for an assistant close main has put to the user (#12881), or
 * undefined when the ids are unusable. Main builds these args itself, so a
 * malformed list is a wiring fault: no checklist means no selection, and main
 * reads no selection as nothing approved.
 */
function closeApprovalPreviewTarget(args: unknown): McpConfirmPreviewTarget | undefined {
  if (args === null || typeof args !== "object" || !("terminalIds" in args)) return undefined;
  const parsed = TerminalCloseManyArgsSchema.shape.terminalIds.safeParse(args.terminalIds);
  return parsed.success ? { kind: "terminalClose", terminalIds: parsed.data } : undefined;
}

/**
 * The panel a protected single close names that this view doesn't have
 * (#18176), or undefined. Read exactly as `terminal.close` reads it, so the
 * question is never put about a panel the close would then report missing.
 * Until this view's panels are back, nothing reads as missing: a window that
 * just took over an assistant is up before its panels are, and the question
 * waits for them as it always has.
 */
function missingProtectedCloseTarget(args: unknown): string | undefined {
  if (!arePanelsRestored()) return undefined;
  const target = closeApprovalPreviewTarget(args);
  if (target?.kind !== "terminalClose" || target.terminalIds.length !== 1) return undefined;
  const terminalId = target.terminalIds[0]!;
  return Object.hasOwn(usePanelStore.getState().panelsById, terminalId) ? undefined : terminalId;
}

/**
 * The checklist rows for a batch kill, read synchronously from the renderer's
 * own stores (#12123).
 *
 * Every requested id gets a row, including one that names no live panel: the
 * approver decides about the list the caller actually sent, and silently
 * dropping an unknown id would show a shorter batch than the one requested.
 *
 * `agentRunning` is the state this row is frozen at. `run()` re-reads it live
 * immediately before it destroys anything and skips a target that has escalated
 * past what the row said, so this value is what binds the approval to what was
 * on screen.
 *
 * Exported for unit tests; the bridge is the only production caller.
 */
export function buildTerminalKillBatchTargets(
  terminalIds: readonly string[]
): McpConfirmSelectableTarget[] {
  const { panelsById } = usePanelStore.getState();
  // Fails soft: `getCurrentViewStore()` throws when no worktree view store is
  // mounted, and a missing worktree name costs a row a subtitle, never the
  // dialog. Same trade `resolveMcpConfirmSubject` makes.
  let worktrees: ReadonlyMap<string, { branch?: string; name?: string }> | undefined;
  try {
    worktrees = getCurrentViewStore().getState().worktrees;
  } catch {
    worktrees = undefined;
  }

  return terminalIds.map((id) => {
    // `Object.hasOwn`: `panelsById` is a plain object, so an id like
    // "constructor" would otherwise resolve off the prototype and describe a
    // function as if it were a panel.
    const panel = Object.hasOwn(panelsById, id) ? panelsById[id] : undefined;
    if (panel === undefined) {
      return { id, name: id, kindLabel: "No longer open", agentRunning: false };
    }
    const chrome = deriveTerminalChrome(panel);
    const worktree = panel.worktreeId === undefined ? undefined : worktrees?.get(panel.worktreeId);
    const worktreeName = worktree?.branch || worktree?.name;
    return {
      id,
      // The panel's own title, matching what the grid and sidebar show — the
      // derived chrome label is the panel's kind, not its name.
      name: panel.title !== undefined && panel.title.length > 0 ? panel.title : id,
      ...(worktreeName ? { worktree: worktreeName } : {}),
      kindLabel: chrome.label,
      agentRunning: terminalHasRunningAgentSession(panel),
    };
  });
}

/**
 * How a forge write named the content its preview would show.
 *
 * Three states rather than `T | undefined`, for the reason
 * {@link GitLocationArg} has three: the two non-supplied states are different
 * facts and NEITHER may be repaired with a default. `"omitted"` is a caller
 * that named no content; `"invalid"` is a caller that named content of the
 * wrong shape. `argsSchema` rejects both, and both give up the preview and fall
 * through to that rejection — exactly as an unusable location does for
 * `git.push`. Substituting a placeholder for either would put text in front of
 * an approver that nobody is about to publish.
 */
type ForgeContentArg<T> =
  | { state: "omitted" }
  | { state: "invalid" }
  | { state: "supplied"; value: T };

type ForgeCreateIssueContent = Omit<ForgeCreateIssuePreview, "worktreePath">;
type ForgeIssueCommentContent = Omit<ForgeIssueCommentPreview, "worktreePath">;

/**
 * Read `forge.createIssue`'s authored content from the dispatch arguments.
 *
 * Mirrors `argsSchema` rather than approximating it — non-empty title, optional
 * string body, optional array of string labels — so a preview can only ever
 * describe a dispatch that would also pass validation. Strings are carried
 * through untouched: normalizing them here would show an approver something
 * other than what the dispatch carries. (The forge provider trims the title of
 * its own accord, so the published title can be this one minus surrounding
 * whitespace; nothing else is rewritten downstream.)
 */
function readForgeCreateIssueContent(args: unknown): ForgeContentArg<ForgeCreateIssueContent> {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return { state: "omitted" };
  // `in` rather than a cast to `Record<string, unknown>`: it narrows each
  // property to `unknown` on its own, which is what the guards below want, and
  // keeps the reader free of the type assertion the lint ratchet counts.
  if (!("title" in args)) return { state: "omitted" };
  const title = args.title;
  const body = "body" in args ? args.body : undefined;
  const labels = "labels" in args ? args.labels : undefined;
  if (title === undefined) return { state: "omitted" };
  if (typeof title !== "string" || title.length === 0) return { state: "invalid" };
  if (body !== undefined && typeof body !== "string") return { state: "invalid" };
  let labelList: readonly string[] | undefined;
  if (labels !== undefined) {
    if (!Array.isArray(labels)) return { state: "invalid" };
    const collected: string[] = [];
    for (const label of labels) {
      if (typeof label !== "string") return { state: "invalid" };
      collected.push(label);
    }
    labelList = collected;
  }
  return { state: "supplied", value: { title, body, labels: labelList } };
}

/** The same contract as {@link readForgeCreateIssueContent}, for a comment. */
function readForgeIssueCommentContent(args: unknown): ForgeContentArg<ForgeIssueCommentContent> {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return { state: "omitted" };
  const issueNumber = "issueNumber" in args ? args.issueNumber : undefined;
  const body = "body" in args ? args.body : undefined;
  if (issueNumber === undefined && body === undefined) return { state: "omitted" };
  // `Number.isSafeInteger`, not `isInteger`: zod's `.int()` accepts only safe
  // integers, so `isInteger` would render a preview for an issue number
  // `argsSchema` then rejects.
  if (typeof issueNumber !== "number" || !Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
    return { state: "invalid" };
  }
  if (typeof body !== "string" || body.length === 0) return { state: "invalid" };
  return { state: "supplied", value: { issueNumber, body } };
}

/**
 * A worktree in this view's store, or undefined when there is none or no store
 * is mounted — the same "nothing to describe" answer either way.
 */
function lookupViewWorktree(worktreeId: string) {
  try {
    return getCurrentViewStore().getState().worktrees.get(worktreeId);
  } catch {
    return undefined;
  }
}

/**
 * The worktree a dispatch would act on, resolved exactly as `run()` will.
 *
 * Shared by the git remote previews and the forge writes so the two can never
 * drift: both pin the result back into the dispatch arguments, and a preview
 * measured against one worktree while `run()` resolved another would attest to
 * a repository the approver never saw.
 *
 * `undefined` means the worktree could not be established — a named but
 * unusable selector, contradictory path spellings, or no active worktree — and
 * NEVER that the active worktree should be substituted (#7880). What the two
 * callers do with it differs by what their preview is FOR: a git remote preview
 * has nothing left to show without a repository, so it gives up the card
 * entirely; a forge write's content stands on its own, so it previews that and
 * says the target is unknown. Neither pins anything.
 */
function resolvePreviewWorktreePath(
  args: unknown,
  context: ActionContext | undefined
): string | undefined {
  const named = readGitLocationArg(args);
  // A named-but-unusable selector gets no preview and no pinning — it falls
  // through to schema/`run()` validation and fails, as it did before #11538.
  if (named.state === "invalid") return undefined;
  // Run the action's OWN resolver (`worktreeId` wins, then a path spelling,
  // then the active worktree) so the previewed repository is byte-for-byte the
  // one `run()` will act on. And mirror ActionService's WHOLE-OBJECT
  // `contextOverride ?? live` precedence (ActionService.ts:349): a per-field
  // fallback would diverge, because a pinned context that carries no worktree
  // path must NOT borrow the live one.
  const effectiveContext = context ?? actionService.getContext();
  let cwd: string | undefined;
  try {
    cwd = resolveWorktreeLocation(
      named.state === "named" ? named.location : undefined,
      effectiveContext
    ).worktreePath;
  } catch {
    // Contradictory path spellings, which `argsSchema` rejects anyway.
    // Previewing either one would attest to a dispatch that never runs.
    return undefined;
  }
  return cwd === undefined || cwd.length === 0 ? undefined : cwd;
}

/**
 * The preview target for a preset write. Async because planning loads the
 * planner, which stays off the boot path; every other kind resolves through
 * {@link resolveMcpConfirmPreviewTarget}, which returns undefined for a preset
 * write.
 *
 * Exported for unit tests; the bridge is the only production caller.
 */
export async function resolveMcpPresetConfirmPreviewTarget(
  actionId: string,
  args: unknown,
  context: ActionContext | undefined
): Promise<McpConfirmPreviewTarget | undefined> {
  if (!isAgentPresetMutationAction(actionId)) return undefined;
  const plan = await planPresetWriteHere(actionId, args, context);
  return plan.ok ? { kind: "agentPreset", mutation: plan.mutation } : undefined;
}

/**
 * Resolve what this dispatch should preview, or `undefined` when it has no
 * preview. A preset write is the exception: it resolves through
 * {@link resolveMcpPresetConfirmPreviewTarget}. Called ONCE per dispatch: the result drives `previewPending`, the
 * fetch, the modal heading, and — for git — the cwd the approved dispatch is
 * pinned to, so all four can never disagree.
 *
 * Exported for unit tests; the bridge is the only production caller.
 */
export function resolveMcpConfirmPreviewTarget(
  actionId: string,
  args: unknown,
  context: ActionContext | undefined
): McpConfirmPreviewTarget | undefined {
  if (actionId === "agent.addAccount") {
    const plan = planAgentAccountAdd(args);
    return plan.ok ? { kind: "agentAccountAdd", rows: plan.rows } : undefined;
  }
  if (actionId === "terminal.killBatch") {
    const terminalIds = terminalIdsArg(args);
    return terminalIds === undefined ? undefined : { kind: "terminalKillBatch", terminalIds };
  }
  if (actionId === "terminal.startHeld") {
    const target = startHeldArgs(args);
    return target === undefined ? undefined : { kind: "terminalStartHeld", ...target };
  }
  if (actionId === "worktree.delete") {
    const worktreeId = worktreeIdArg(args);
    return worktreeId === undefined
      ? undefined
      : { kind: "worktreeDelete", worktreeId, force: forceArg(args) };
  }
  if (actionId === "git.push" || actionId === "git.pullRebase") {
    const cwd = resolvePreviewWorktreePath(args, context);
    if (cwd === undefined) return undefined;
    return actionId === "git.push" ? { kind: "gitPush", cwd } : { kind: "gitPullRebase", cwd };
  }
  // The forge writes resolve their worktree the same way — neither takes a
  // repository argument, so the worktree IS the repository selection — and then
  // read the authored content straight out of the arguments.
  //
  // The CONTENT decides whether there is a preview at all; an unresolvable
  // worktree does not suppress it. Withholding the card because the repository
  // could not be identified would drop the approver back to the redacted
  // argument summary for the one action whose content is the whole point, and
  // an id absent from the index at modal-open can be present by the time
  // `run()` re-resolves it — publishing on an approval that was never shown the
  // text. The unresolved target is stated as a caution in the card instead, and
  // nothing gets pinned, so `run()` resolves it live exactly as it would have.
  if (actionId === "forge.createIssue") {
    const content = readForgeCreateIssueContent(args);
    return content.state === "supplied"
      ? {
          kind: "forgeCreateIssue",
          worktreePath: resolvePreviewWorktreePath(args, context),
          ...content.value,
        }
      : undefined;
  }
  if (actionId === "forge.addIssueComment") {
    const content = readForgeIssueCommentContent(args);
    return content.state === "supplied"
      ? {
          kind: "forgeAddIssueComment",
          worktreePath: resolvePreviewWorktreePath(args, context),
          ...content.value,
        }
      : undefined;
  }
  // `terminal.new`'s launch arguments (#12216). Scoped by action id, exactly as
  // `resolveEffectiveActionDanger` scopes the elevation that opens this modal:
  // `command` is an ordinary field name other safe actions take without running
  // anything. A dispatch naming neither is not elevated and gets no card.
  if (actionId === TERMINAL_LAUNCH_ACTION_ID) {
    const command = readDispatchTerminalCommand(args);
    const cwd = readDispatchTerminalCwd(args);
    return command === undefined && cwd === undefined
      ? undefined
      : { kind: "terminalLaunch", command, cwd };
  }
  // Any dispatch carrying a recipe id — `recipe.run` and the two composites that
  // reach the same effect — previews the terminals it would start. Keyed on the
  // argument rather than an action allowlist so it can't drift out of step with
  // `resolveEffectiveActionDanger`, which decides whether the modal opens at all.
  const recipeId = readDispatchRecipeId(args);
  if (recipeId !== undefined) {
    // Resolve now, at request time: `getRecipeById` follows shadowing to the
    // winner, and that winner is what `runRecipeWithResults` will run (#8725).
    const resolved = useRecipeStore.getState().getRecipeById(recipeId);
    return {
      kind: "recipe",
      recipeId,
      resolvedRecipeId: resolved?.id ?? recipeId,
      spawns: RECIPE_SPAWNING_ACTIONS.has(actionId),
    };
  }
  return undefined;
}

/**
 * A display-safe name for what a confirm target acts on, for the dialog title.
 *
 * Read from the renderer's own stores, never from the dispatch arguments: the
 * `argsSummary` the modal shows is already redacted, and deriving a title by
 * reparsing it would widen what main chose to expose.
 *
 * Deliberately synchronous and deliberately partial. `git.push` /
 * `git.pullRebase` resolve their branch and destination only on the async
 * preview, so they get no subject and keep a stable generic title — the preview
 * card names the branch and destination as its first two lines anyway, and
 * approval is gated until those land. A title that mutated after open would be
 * worse than a generic one: the dialog's accessible name would change without
 * being re-announced.
 */
export function resolveMcpConfirmSubject(
  target: McpConfirmPreviewTarget | undefined
): string | undefined {
  if (target === undefined) return undefined;
  // Fails soft, and that is load-bearing. This only sharpens a title;
  // `getCurrentViewStore()` throws when no worktree view store is mounted, and
  // letting that escape would turn a destructive confirmation into an
  // EXECUTION_ERROR — the dispatch would fail instead of asking the user. A
  // missing subject costs the generic title and nothing else.
  try {
    if (target.kind === "worktreeDelete") {
      const worktree = getCurrentViewStore().getState().worktrees.get(target.worktreeId);
      const name = worktree?.branch ?? worktree?.name;
      return name !== undefined && name.length > 0 ? name : undefined;
    }
    if (target.kind === "recipe") {
      const recipe = useRecipeStore.getState().getRecipeById(target.resolvedRecipeId);
      return recipe?.name !== undefined && recipe.name.length > 0 ? recipe.name : undefined;
    }
    if (target.kind === "agentPreset") return agentPresetPreviewSubject(target.mutation);
    if (target.kind === "agentAccountAdd") {
      return pluralize(target.rows.length, "account");
    }
    if (target.kind === "terminalStartHeld") {
      const title = readStartHeldPane(target.terminalId)?.title;
      return title !== undefined && title.length > 0
        ? boundStartHeldTitle(title, MAX_START_HELD_SUBJECT_CHARS)
        : undefined;
    }
    // The worktree the chosen directory IS, named from the store rather than
    // from the path itself — the title must not become a place to render
    // caller-supplied text. A cwd that is no worktree root, or none at all,
    // resolves to nothing and keeps the generic title; the card names the
    // directory and command in full either way.
    if (target.kind === "terminalLaunch") {
      if (target.cwd === undefined) return undefined;
      for (const worktree of getCurrentViewStore().getState().worktrees.values()) {
        if (worktree.path !== target.cwd) continue;
        // `||`, not `??`: a detached worktree carries `branch: ""` as readily
        // as `undefined`, and `??` would keep the empty string over the name.
        const name = worktree.branch || worktree.name;
        return name.length > 0 ? name : undefined;
      }
      return undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** A `worktree.delete` target, narrowed. */
type WorktreeDeleteTarget = Extract<McpConfirmPreviewTarget, { kind: "worktreeDelete" }>;

/**
 * Whether this dispatch needs the D3 typed-name gate, and what the human must
 * type (#12115).
 *
 * `"unresolvable"` is a third state on purpose. A force delete whose worktree
 * this view cannot see has an UNKNOWABLE tier — the protected-branch and
 * main-worktree inputs live on that record — so it is neither "no gate needed"
 * nor a gate we can put up, and collapsing it into either direction is
 * fail-open. The bridge refuses those rather than approving them on a D2 gate.
 */
export type McpWorktreeDeleteGate =
  | { state: "none" }
  | { state: "required"; typedNameTarget: string }
  | { state: "unresolvable" };

/**
 * Derive the typed-name gate for a force worktree delete from a fresh fetch.
 *
 * The tier inputs come from two places and neither is the caller's arguments:
 * the content half from `outcome` (the same fetch whose lines the approver is
 * reading), the identity half from the renderer's own worktree record. That is
 * the whole point — the typed string is a human attestation about a specific
 * worktree, so an MCP caller must not be able to name it, and `force` is the
 * only argument that reaches this decision at all.
 *
 * Exported for unit tests; the bridge is the only production caller.
 */
export function resolveWorktreeDeleteGate(
  target: WorktreeDeleteTarget,
  outcome: WorktreeDeletePreviewOutcome
): McpWorktreeDeleteGate {
  // A plain delete cannot destroy anything the host does not first refuse, so
  // there is nothing for the most emphatic consent in the app to be about.
  if (!target.force) return { state: "none" };
  // Never gate a delete that cannot proceed: the host throws on these before it
  // reads `force`, so a typed-name gate here asks for everything and then hands
  // back a toast. Same rule, same predicates as `WorktreeDeleteDialog`.
  if (worktreeDeleteBlockedBy(outcome) !== null) return { state: "none" };
  let worktree;
  try {
    worktree = getCurrentViewStore().getState().worktrees.get(target.worktreeId);
  } catch {
    // No worktree view store mounted — same unknowable tier as a missing row.
    worktree = undefined;
  }
  if (worktree === undefined) return { state: "unresolvable" };
  // No seed to fall back on the way the local dialog has one: a `"gone"`
  // outcome means the worktree is already removed, so `false` is the honest
  // tracked-changes answer rather than a stale guess.
  const risk = worktreeDeleteContentRisk(outcome, { hasTrackedChanges: false });
  const tier = deriveEffectiveTier("worktree.delete", {
    force: true,
    isProtectedBranch: isProtectedBranchName(worktree.branch?.toLowerCase()),
    isMainWorktree: worktree.isMainWorktree === true,
    hasTrackedChanges: risk.hasTrackedChanges,
    submoduleFilesAtRisk: risk.submoduleFilesAtRisk,
  });
  if (tier !== "D3") return { state: "none" };
  // `||`, not `??`. A detached worktree carries `branch: ""` as readily as
  // `undefined`, and `??` keeps the empty string — which `ConfirmDialog` reads
  // as "no gate" and silently approves. That exact substitution is #7493.
  const typedNameTarget = worktree.branch || worktree.name;
  // Nothing to attest to. Refuse rather than substituting some other identity:
  // asking the human to type a string the local dialog would never ask for is a
  // silent swap of the thing being consented to.
  return typedNameTarget ? { state: "required", typedNameTarget } : { state: "unresolvable" };
}

/** Fresh lines for the modal, plus the gate the same fetch decided. */
export interface McpConfirmPreviewResult {
  lines: string[];
  /** Present only when the fetch put a D3 typed-name gate up (#12115). */
  typedNameTarget?: string;
  /**
   * Why the host will refuse this worktree delete outright (#16436), from the
   * same fetch as the lines. Never present beside {@link typedNameTarget}.
   */
  worktreeDeleteBlock?: WorktreeSubmoduleDeleteBlock;
  /**
   * What a spawning recipe dispatch's preview offered, for the approval to
   * carry into the run (#12263). Built from the same resolved recipe the lines
   * describe, so the count travelling with the approval is by construction the
   * count the approver read.
   */
  approvedRecipeRun?: HostApprovedRecipeRun;
  /**
   * The branch, commit and destination a push preview showed, for the approval
   * to pin the push to (#15646). Built from the same read the lines describe,
   * and only when that read measured a push range.
   */
  approvedPush?: HostApprovedPush;
}

/**
 * Build fresh preview lines for a resolved target (#11343, #11538), and the
 * typed-name gate a force worktree delete earns from the same fetch (#12115).
 *
 * One fetch answers both: the tier and the lines describe the same snapshot, so
 * a gate can never be decided from content the approver was not shown.
 *
 * Never rejects: a fetch failure yields the kind's "couldn't verify" note
 * rather than an empty preview that would imply a clean tree / nothing to push.
 * That keeps approval available with the human explicitly warned — blocking it
 * on an unknown would strand the dispatch until the modal times out. The one
 * thing that does block it is a refusal the fetch actually observed
 * (`worktreeDeleteBlock`, #16436), which the host would throw on anyway.
 *
 * Exported for unit tests; the bridge is the only production caller.
 */
export async function buildMcpConfirmPreview(
  target: McpConfirmPreviewTarget
): Promise<McpConfirmPreviewResult> {
  // The checklist IS this kind's preview, and it is already on the item before
  // the modal opens. There is nothing to fetch and nothing to patch in later.
  if (target.kind === "terminalKillBatch" || target.kind === "terminalClose") return { lines: [] };
  // Built only for an above-tier ask, which lists the rows without ticks.
  if (target.kind === "agentAccountAdd") return { lines: accountRowLines(target.rows) };
  if (target.kind === "recipe") {
    const { formatRecipePreviewLines } =
      await import("@/components/TerminalRecipe/recipeConfirmPreview");
    // Renderer state, so no fetch — but re-read here rather than closing over
    // the resolve-time recipe so the lines reflect the store at modal-open.
    const recipe = useRecipeStore.getState().getRecipeById(target.resolvedRecipeId) ?? null;
    return {
      lines: formatRecipePreviewLines(recipe, { spawns: target.spawns }),
      // Only for a dispatch that will actually start them, and only from the
      // recipe the lines came from. A gated dispatch that merely names the
      // recipe (delete, save, open the editor) starts nothing, so there is no
      // spawn for an approval to authorize (#12263).
      ...(target.spawns && recipe
        ? {
            approvedRecipeRun: {
              recipeId: recipe.id,
              terminalCount: recipe.terminals.length,
              terminalsDigest: recipeApprovalDigest(recipe.terminals),
            },
          }
        : {}),
    };
  }
  if (target.kind === "worktreeDelete") {
    // The teardown read rides alongside: the delete runs the project's
    // teardown before removing the tree, and an agent-initiated delete owes
    // the approver the same disclosure the local dialog makes.
    const { buildWorktreeDeletePreview, fetchWorktreeTeardownPreview } =
      await import("@/components/Worktree/worktreeDeletePreview");
    const [outcome, teardown] = await Promise.all([
      settleWorktreeDeleteOutcome(buildWorktreeDeletePreview(target.worktreeId)),
      fetchWorktreeTeardownPreview(target.worktreeId),
    ]);
    // A delete the host refuses whatever the approver says is unapprovable,
    // not a tier: no gate goes up for it, plain or forced (#16436).
    const worktreeDeleteBlock = worktreeDeleteRefusedBy(outcome);
    // What survived a failed parent read is shown when it is a completed
    // answer or the evidence behind a refusal. An unfinished inventory that
    // refuses nothing stays out: its "cannot be deleted until that check
    // completes" line would contradict a delete this surface still offers.
    const surviving = outcome.state === "failed" ? outcome.submodules : null;
    const survivingLines =
      surviving !== null && (surviving.status === "verified" || worktreeDeleteBlock !== null)
        ? formatSubmodulePreviewLines(surviving)
        : [];
    // Deliberately the SAME formatter the local dialog's data comes from,
    // submodule half included: this surface is the one an agent-driven force
    // delete gates on, and a preview that listed only what the parent's status
    // can see would leave the approver consenting to nested files and
    // unrecoverable submodule commits they were never shown.
    const lines =
      outcome.state === "verified"
        ? [
            ...formatWorktreeDeletePreviewLines(outcome.preview),
            ...formatTeardownPreviewLines(teardown),
          ]
        : outcome.state === "failed"
          ? [
              ...formatWorktreeDeletePreviewLines(null),
              ...survivingLines,
              ...formatTeardownPreviewLines(teardown),
            ]
          : // Monitor gone / already removed → nothing meaningful to preview.
            [];
    if (worktreeDeleteBlock !== null) return { lines, worktreeDeleteBlock };
    const gate = resolveWorktreeDeleteGate(target, outcome);
    return gate.state === "required" ? { lines, typedNameTarget: gate.typedNameTarget } : { lines };
  }
  // Synchronous, like `recipe`: the content is already in hand, so there is
  // nothing to fetch and nothing that could fail mid-modal.
  if (target.kind === "forgeCreateIssue") {
    const { formatForgeCreateIssuePreviewLines } =
      await import("@/components/Forge/forgeWritePreview");
    return { lines: formatForgeCreateIssuePreviewLines(target) };
  }
  if (target.kind === "forgeAddIssueComment") {
    const { formatForgeIssueCommentPreviewLines } =
      await import("@/components/Forge/forgeWritePreview");
    return { lines: formatForgeIssueCommentPreviewLines(target) };
  }
  if (target.kind === "terminalLaunch") {
    const { formatTerminalLaunchPreviewLines } = await import("@/lib/mcpTerminalLaunchPreview");
    return { lines: formatTerminalLaunchPreviewLines(target) };
  }
  if (target.kind === "terminalStartHeld") {
    const { formatStartHeldPreviewLines } = await import("@/lib/mcpStartHeldPreview");
    return {
      lines: formatStartHeldPreviewLines(target.start, readStartHeldPane(target.terminalId)),
    };
  }
  if (target.kind === "agentPreset") {
    const { formatAgentPresetPreviewLines } = await import("@/lib/mcpAgentPresetPreview");
    return { lines: formatAgentPresetPreviewLines(target.mutation) };
  }
  const operation = target.kind === "gitPush" ? "push" : "pull-rebase";
  const { buildGitRemoteOperationPreview, formatGitRemoteOperationPreviewLines } =
    await import("@/components/Git/gitRemoteOperationPreview");
  try {
    const preview = await buildGitRemoteOperationPreview(target.cwd, operation);
    return {
      lines: formatGitRemoteOperationPreviewLines(
        preview,
        target.kind === "gitPush"
          ? "Nothing to publish — the destination already has everything on this branch."
          : "No local commits to replay.",
        operation
      ),
      ...(target.kind === "gitPush" && preview.pushReview
        ? { approvedPush: { cwd: target.cwd, review: preview.pushReview } }
        : {}),
    };
  } catch {
    return { lines: formatGitRemoteOperationPreviewLines(null, "", operation) };
  }
}

/**
 * How long the pre-dispatch re-check may spend re-reading the worktree.
 *
 * Deliberately far below main's 30s dispatch deadline. The re-check runs AFTER
 * the human has clicked, so every millisecond it takes is spent against a
 * budget the approval already consumed most of — and the port client's own
 * deadline is generous enough that an unbounded wait could return after main
 * had already failed the call, starting a delete on the strength of an
 * approval the caller was told never landed. An expired re-check is treated as
 * an unread status, which fails closed exactly like a fetch that errored.
 */
const GATE_RECHECK_BUDGET_MS = 5_000;

/**
 * Ask main to hold this dispatch open for a confirmation phase (#14989): the
 * time main granted, from when it answered, or null once main no longer holds
 * the call. For `approved` that null is final: past main's deadline it has
 * told the agent the call failed, so nothing may run on the approval.
 */
async function holdDispatch(
  requestId: string,
  phase: McpDispatchHoldPhase
): Promise<number | null> {
  const answer = await window.electron.mcpServer.holdDispatch({ requestId, phase });
  return answer.held ? answer.remainingMs : null;
}

/**
 * The pre-dispatch re-check, bounded. Resolves to an unverified outcome rather
 * than rejecting or hanging, so the gate below fails closed on a slow read the
 * same way it does on a failed one.
 *
 * Exported for unit tests; the bridge is the only production caller.
 */
export function recheckWorktreeDeleteOutcome(
  worktreeId: string,
  budgetMs: number = GATE_RECHECK_BUDGET_MS
): Promise<WorktreeDeletePreviewOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<WorktreeDeletePreviewOutcome>((resolve) => {
    timer = setTimeout(() => resolve({ state: "failed", submodules: null }), budgetMs);
  });
  // Clear on the winner either way: the loser of a race stays pending, and a
  // live timer holding the renderer awake for the rest of the budget after the
  // fetch already answered is a handle nobody asked for.
  // The module load is inside the race, so a slow or failed load spends this
  // budget and settles as an unread status rather than outliving it.
  const read = import("@/components/Worktree/worktreeDeletePreview").then(
    ({ buildWorktreeDeletePreview }) =>
      settleWorktreeDeleteOutcome(buildWorktreeDeletePreview(worktreeId))
  );
  return Promise.race([
    read.catch((): WorktreeDeletePreviewOutcome => ({ state: "failed", submodules: null })),
    expired,
  ]).finally(() => clearTimeout(timer));
}

/**
 * Re-derive the gate immediately before an approved force delete executes, and
 * refuse the dispatch when the approval no longer covers it (#12115).
 *
 * The approval a human gave is bound to a snapshot: the tier the fetch found,
 * and the worktree identity they typed. Both can move while the modal is open —
 * an agent writing tracked files turns a D2 delete into a D3 one, and a branch
 * rename moves the attestation target — and `ActionService.dispatch` would
 * otherwise run against whatever is true afterwards. So the gate is re-derived
 * here and compared against what was actually shown and typed.
 *
 * Refusing, rather than re-arming the modal: the confirmation promise has
 * already resolved and its resolver is keyed by `requestId`, so re-prompting
 * means either a second modal for a settled request or a second gate stacked on
 * the bridge's own — the hang that #11909 avoided. A refused call is
 * self-healing instead: the caller re-issues, a fresh modal opens, and this
 * time the fetch puts the typed-name gate up before anyone can approve.
 *
 * Returns `undefined` when the dispatch may proceed. A downgrade never refuses:
 * an approval gated on MORE than the current tier requires is still consent.
 *
 * Exported for unit tests; the bridge is the only production caller.
 */
export function worktreeDeleteGateRefusal(
  gate: McpWorktreeDeleteGate,
  approvedTypedNameTarget: string | undefined
): ActionDispatchResult | undefined {
  if (gate.state === "unresolvable") {
    return {
      ok: false,
      error: {
        code: "CONFIRMATION_REQUIRED",
        message:
          "Force delete refused: this window cannot resolve the worktree named, so the tier this delete would run at is unknowable and no approval can cover it. Nothing was deleted.",
      },
    };
  }
  if (gate.state === "none") return undefined;
  if (approvedTypedNameTarget === gate.typedNameTarget) return undefined;
  return {
    ok: false,
    error: {
      code: "CONFIRMATION_REQUIRED",
      message: `Force delete refused: the worktree changed while the request was awaiting approval, and deleting it now requires the approver to type '${gate.typedNameTarget}'. Nothing was deleted. The change of state is itself the changed context a fresh call would be retried against, and that call raises the confirmation with the gate.`,
    },
  };
}

/**
 * Pin an approved dispatch to the worktree the human actually previewed.
 *
 * The preview resolves the path when the modal opens; `ActionService.dispatch`
 * would otherwise re-resolve live context AFTER the wait, so switching
 * worktrees mid-modal could push — or, since #12118, file an issue against — a
 * different repository than the one just approved (#8725).
 *
 * The path is what that action's own resolver returned, so writing it back can
 * never point the dispatch somewhere the approver did not see — and it is
 * written as the ONLY selector, every other spelling stripped, because
 * `resolveWorktreeLocation` lets `worktreeId` win outright and a pin sitting
 * beside one would never be read. A forge target whose repository could not be
 * resolved carries no path and pins nothing; malformed args produce no target
 * and pass through untouched, for validation to reject rather than being
 * repaired into a valid dispatch.
 */
function withPreviewedWorktreeCwd(
  args: unknown,
  target: McpConfirmPreviewTarget | undefined
): unknown {
  if (target === undefined || target.kind === "worktreeDelete") return args;
  // The batch kill pins its approval through the dispatch options rather than
  // through args, so there is nothing to rewrite here — and rewriting the id
  // list would hide the excluded targets the action has to report on.
  if (target.kind === "terminalKillBatch" || target.kind === "terminalClose") return args;
  if (target.kind === "recipe") {
    // Same rationale as the git cwd pin: the dispatch must act on the recipe the
    // human saw. `getRecipeById` resolves a shadowed id to a different winner,
    // and re-resolving after the modal could land on a different one.
    if (args === null || typeof args !== "object" || Array.isArray(args)) return args;
    return { ...args, recipeId: target.resolvedRecipeId };
  }
  // `terminal.new`'s `cwd` is the directory the CALLER named, not a worktree
  // selector the host resolved — there is nothing to re-resolve and so nothing
  // to pin, and rewriting the args around it would strip selectors the action
  // resolves for itself.
  if (target.kind === "terminalLaunch") return args;
  // Names a pane by id and carries no directory to pin.
  if (target.kind === "terminalStartHeld") return args;
  // Names a preset by id; settings aren't worktree-scoped.
  if (target.kind === "agentPreset") return args;
  // The run plans its rows from these arguments, so they go as they came.
  if (target.kind === "agentAccountAdd") return args;
  // Named per kind rather than left to a fall-through: every remaining kind
  // happens to carry a path today, and a future one that does not would
  // otherwise silently pin `cwd: undefined` onto a dispatch.
  const cwd =
    target.kind === "forgeCreateIssue" || target.kind === "forgeAddIssueComment"
      ? target.worktreePath
      : target.cwd;
  // A forge target can carry no path (the repository was unresolvable). There
  // is nothing to pin then, and writing `cwd: undefined` would replace a
  // selector the caller did supply with a field that fails `.min(1)`.
  if (cwd === undefined) return args;
  if (args === undefined) return { cwd };
  if (args === null || typeof args !== "object" || Array.isArray(args)) return args;
  // Drop every other spelling and leave exactly one canonical selector.
  //
  // Keeping them alongside the pin was both weaker and more brittle than it
  // looked. Weaker: `resolveWorktreeLocation` lets `worktreeId` win outright,
  // so a pinned `cwd` was never consulted for an id-named dispatch and the
  // "acts on the previewed worktree" guarantee did not hold if that id's path
  // changed behind the modal. More brittle: a caller naming `worktreeId` plus a
  // DIFFERENT `worktreePath` used to dispatch fine (the id won, the path was
  // ignored), but with a third spelling added it trips the resolver's
  // contradictory-spellings guard — turning an approved dispatch into a failure
  // it would not have had. One selector, the one that was previewed, is both
  // the honest attestation and the only shape neither hazard applies to.
  const pinned: Record<string, unknown> = { cwd };
  for (const [key, value] of Object.entries(args)) {
    if (!WORKTREE_SELECTOR_KEYS.has(key)) pinned[key] = value;
  }
  return pinned;
}

/**
 * Which spawn source a dispatch from this session should be stamped with
 * (#11808).
 *
 * `help` is Daintree's own assistant panel, so it reads as `"assistant"`. The
 * user question this answers is "did I ask for this run, or did the assistant
 * start it on its own?".
 *
 * Anything else, including an absent origin, is `"mcp"`. That mirrors
 * `SessionStore.getOrigin`'s own fail-closed default: an unknown or torn-down
 * session must never be promoted into one of Daintree's own surfaces, and the
 * safe direction here is to under-claim assistant provenance rather than label
 * an external client's spawn as ours.
 */
function spawnSourceForOrigin(sessionOrigin: McpSessionOrigin | undefined): TerminalSpawnSource {
  return sessionOrigin === "help" ? "assistant" : "mcp";
}

/**
 * Stamp the dispatching session's spawn source and `focusPolicy: "preserve"`
 * onto actions that can create panels. `spawnedBy` records provenance — which
 * surface asked for this spawn; `focusPolicy` declares the caller's intent to
 * keep focus where it is (#6959). We override any caller-supplied values
 * because the dispatch source is authoritative — an MCP client cannot claim a
 * different origin or focus policy, and in particular cannot claim to be the
 * assistant.
 *
 * Exported for unit tests; importing modules should not call this directly —
 * the bridge is the only authoritative caller.
 */
export function tagMcpSpawnSource(
  actionId: string,
  args: unknown,
  sessionOrigin?: McpSessionOrigin
): unknown {
  if (!shouldTagMcpSpawn(actionId)) return args;
  const spawnedBy = spawnSourceForOrigin(sessionOrigin);
  if (args && typeof args === "object" && !Array.isArray(args)) {
    return { ...(args as Record<string, unknown>), spawnedBy, focusPolicy: "preserve" };
  }
  if (args === undefined || args === null) {
    return { spawnedBy, focusPolicy: "preserve" };
  }
  return args;
}

/**
 * Sets up the renderer-side MCP bridge.
 *
 * Listens for requests from the main process MCP server and responds
 * with the action manifest or action dispatch results. For actions
 * declared `danger: "confirm"`, intercepts the dispatch to surface a
 * native confirmation modal — only forwards to `actionService.dispatch`
 * after explicit user approval. Rejection or timeout returns a structured
 * error to main without ever invoking the action.
 */
export function useMcpBridge(): void {
  useEffect(() => {
    if (!window.electron?.mcpBridge) return;

    let disposed = false;
    const inFlightConfirms = new Set<string>();

    const cleanupManifest = window.electron.mcpBridge.onGetManifestRequest((requestId) => {
      try {
        const manifest = actionService.listForTransfer();
        window.electron.mcpBridge.sendGetManifestResponse(requestId, manifest);
      } catch (err) {
        logError("[MCP Bridge] Failed to build manifest", err);
        window.electron.mcpBridge.sendGetManifestResponse(requestId, []);
      }
    });

    const cleanupDispatch = window.electron.mcpBridge.onDispatchActionRequest(
      async ({
        requestId,
        actionId,
        args,
        confirmed,
        context: replayedContext,
        callerInfo,
        sessionOrigin,
        offerSessionApproval,
        approvalOnly,
        approvalReason,
        hostPreview,
        authorization,
        requester,
        delegationOffer,
        dispatchDeadlineAt: sentDeadlineAt,
        actionsListWalk,
        confirmationCondition,
        callerOrigin,
        inputPrincipal,
      }) => {
        // Who asked, for a plugin action's handler (#16751, #18153): the
        // project's Assistant by its session, or this machine's global
        // Assistant by main's own say on its `host.call`.
        const hostCallerOrigin: HostCallerOrigin | undefined =
          sessionOrigin === "help"
            ? "assistant"
            : callerOrigin === "global-assistant"
              ? "global-assistant"
              : undefined;
        // Main started its clock when it sent this; ours starts a beat later.
        // Only a confirmation's first deadline reads it, until main grants a
        // hold, and an approval runs on main's own say-so, never on this.
        // Taken before the snapshot wait below, which spends that same clock.
        const receivedAt = Date.now();
        // Main's own deadline when it says, which also counts the thaw before
        // the send and any shorter cap the caller set (#15648). The receipt
        // estimate is for a main that doesn't.
        const dispatchDeadlineAt =
          typeof sentDeadlineAt === "number" && Number.isFinite(sentDeadlineAt)
            ? sentDeadlineAt
            : receivedAt + MAIN_DISPATCH_DEADLINE_MS;
        // A background view's worktree port is restored just before main sends
        // this, so the snapshot it fetched may still be on its way. Everything
        // below reads the worktree store, which has to hold it first (#13348).
        const snapshot = waitForWorktreeSnapshot(MCP_SNAPSHOT_WAIT_MS);
        if (snapshot) {
          await snapshot;
          if (disposed) return;
        }
        // An agent pane's replayed snapshot names its worktree by id only, so
        // describe it from this view's store once, up front (#12486): the
        // confirm preview and the dispatch must read the same context, or the
        // card could attest to a worktree the action then does not act on.
        // Only an `external` session can be a pane replaying one — a bound
        // api-key session sends no context at all — so a help or assistant
        // snapshot replays exactly as it was captured (#8317).
        const context =
          replayedContext !== undefined && sessionOrigin === "external"
            ? withReplayedWorktreeDetails(replayedContext, lookupViewWorktree)
            : replayedContext;
        let confirmationDecision: McpConfirmationDecision | undefined;
        // Set only when the user ticked "Allow for this session" (#12692) or
        // "Don't ask again for this kind of action" (#16752) on a dialog main
        // said may offer it; main mints the grant or writes the hand-over.
        let approvalScope: McpApprovalScope | undefined;
        // When the run main granted an approval ends (#14989). Undefined for a
        // dispatch nobody was asked about, which main times as it always did.
        let runDeadlineAt: number | undefined;
        // Declared outside the confirm block so the approved dispatch can pin
        // itself to the previewed cwd. Stays undefined for pre-granted
        // dispatches, which show no modal and so previewed nothing to pin to.
        let previewTarget: McpConfirmPreviewTarget | undefined;
        // What the approver was actually asked to type, if anything (#12115).
        // Set by the same patch that renders the gate, so it is necessarily
        // settled before approval is possible — the modal keeps its confirm
        // button disabled until `setPreview` lands. Compared against a freshly
        // re-derived gate below, which is what binds the approval to the target
        // and the content the human saw rather than to whatever is true after.
        let approvedTypedNameTarget: string | undefined;
        // The per-target half of the same attestation, for a confirmation that
        // offered per-row deselection (#12123). Stays undefined for every other
        // dispatch — including a pre-granted one, which shows no modal and so
        // selected nothing — and an action that needs it refuses on its absence
        // rather than reading "approved" as "approved all of these".
        let hostApprovedTargets: HostApprovedTarget[] | undefined;
        // The recipe half of the same attestation (#12263). Captured from the
        // preview build, exactly like `approvedTypedNameTarget` above and for
        // the same reason: the modal keeps approval disabled until `setPreview`
        // lands, so a click can only ever land after this is set from the lines
        // the approver is looking at. Stays undefined for a pre-granted
        // dispatch, which builds no preview — so a standing automation grant
        // keeps the smaller unapproved terminal cap rather than silently
        // inheriting a ten-pane authority nobody was shown.
        let approvedRecipeRun: HostApprovedRecipeRun | undefined;
        // The push half of the same attestation (#15646), captured the same
        // way: set from the preview build before approval can be clicked, and
        // undefined for a pre-granted dispatch, which previews nothing and so
        // keeps pushing the worktree as it stands.
        let approvedPush: HostApprovedPush | undefined;
        // The preset half (#16047): the fingerprint of the change the dialog
        // showed, so the write can refuse a plan that moved after this check.
        let approvedPresetWrite: string | undefined;
        try {
          let effectiveConfirmed = confirmed;

          // A native automation grant pre-authorises the `danger: "confirm"`
          // modal — which is the D2 gate, and only that. It cannot stand in for
          // a D3 one: the grant names a TOOL, issued in Settings ahead of time,
          // with no target, no arguments and no preview in front of the person
          // who issued it. The typed-name gate exists precisely because that
          // class of consent is not enough to discard tracked work or delete a
          // protected worktree irreversibly. So a granted force delete whose
          // LIVE tier comes back D3 gives up its pre-authorisation and asks for
          // the attestation on its own account (#12115).
          //
          // The skip preference is the exception (#12874): it is the user's
          // standing "don't ask" for the assistant, typed name included, so a
          // force delete it covers runs and any failure surfaces from the action.
          if (
            effectiveConfirmed === true &&
            authorization !== "skip-preference" &&
            actionId === "worktree.delete" &&
            forceArg(args)
          ) {
            const grantedTarget = resolveMcpConfirmPreviewTarget(actionId, args, context);
            if (grantedTarget?.kind === "worktreeDelete") {
              const gate = resolveWorktreeDeleteGate(
                grantedTarget,
                await recheckWorktreeDeleteOutcome(grantedTarget.worktreeId)
              );
              if (disposed) return;
              if (gate.state === "required") {
                // Fall through to the modal, which re-derives the same gate
                // from its own fresh fetch and raises the typed-name input.
                effectiveConfirmed = false;
              } else if (gate.state === "unresolvable") {
                // Demoting would only strand the approver: the modal would
                // reach the same unresolvable answer and refuse after the
                // click. Refuse now, while nothing has been asked of anyone.
                const refusal = worktreeDeleteGateRefusal(gate, undefined);
                window.electron.mcpBridge.sendDispatchActionResponse({
                  requestId,
                  result: refusal ?? REJECTION_RESULT,
                  confirmationDecision,
                });
                return;
              }
            }
          }

          // An account add runs only on the rows a person ticks (#17079). Main
          // never preconfirms it, but one that arrives confirmed anyway gets
          // the checklist rather than a run with no rows to add.
          if (effectiveConfirmed === true && actionId === "agent.addAccount") {
            effectiveConfirmed = false;
          }

          // The assistant's next-fallback tick (#17917): main offers it on an
          // unconfirmed preset move, and only the pane's own run, here, settles
          // it. A hop that ran, or failed once admitted, is the answer; a move
          // it doesn't cover changed nothing and asks below like any other.
          if (
            confirmationCondition === "next-own-fallback" &&
            effectiveConfirmed !== true &&
            approvalOnly !== true &&
            actionId === ASSISTANT_PRESET_MOVE_DELEGATE &&
            Date.now() < dispatchDeadlineAt
          ) {
            const attempt = await actionService.dispatch(actionId as ActionId, args, {
              source: "agent",
              ownFallbackStep: true,
              contextOverride: context,
              ...(hostCallerOrigin !== undefined ? { hostCallerOrigin } : {}),
              dispatchDeadlineAt,
            });
            if (disposed) return;
            if (attempt.ok || attempt.error.code !== "CONFIRMATION_REQUIRED") {
              // Ran, or failed once admitted: either way the tick authorized
              // it. A refusal before admission ran on nobody's say-so.
              const admitted =
                attempt.ok || attempt.error.details instanceof OwnFallbackStepFailedError;
              window.electron.mcpBridge.sendDispatchActionResponse({
                requestId,
                result: attempt,
                ...(admitted ? { authorization: "skip-preference" as const } : {}),
              });
              return;
            }
          }

          if (effectiveConfirmed !== true) {
            // Args-aware: a statically-safe composite carrying a recipeId has
            // an EFFECTIVE confirm tier that `ActionService.dispatch` will
            // enforce. Reading the static danger here would skip the modal,
            // dispatch unconfirmed, and hand the agent a CONFIRMATION_REQUIRED
            // it has no way to satisfy (#11860).
            const definition = actionService.getDispatchMeta(actionId as ActionId, {
              source: "agent",
              args,
            });
            // An approval-only request (#12692) asks about a call main will
            // run itself once approved — an agent pane reaching above its
            // tier — so it raises the dialog whatever the action's danger, and
            // never dispatches. Unknown here means there is nothing honest to
            // show the approver, so it is refused rather than asked about.
            if (approvalOnly === true && !definition) {
              window.electron.mcpBridge.sendDispatchActionResponse({
                requestId,
                result: {
                  ok: false,
                  error: {
                    code: "NOT_FOUND",
                    message: `Action '${actionId}' is not available in this view, so it was not put to the user.`,
                  },
                },
              });
              return;
            }
            // A single close of a panel this view doesn't have answers what the
            // close itself would (#18176), with no question put to anyone. A
            // panel in another project reads as the same miss, as a pinned
            // session's close does once main masks it. A batch keeps its one
            // checklist over every id it named.
            if (
              approvalOnly === true &&
              approvalReason === "protected-close" &&
              actionId === "terminal.close"
            ) {
              const missingId = missingProtectedCloseTarget(args);
              if (missingId !== undefined) {
                window.electron.mcpBridge.sendDispatchActionResponse({
                  requestId,
                  result: {
                    ok: false,
                    error: {
                      code: "EXECUTION_ERROR",
                      message: formatNoPanelMessage(actionId, missingId),
                    },
                  },
                });
                return;
              }
            }
            if (
              definition &&
              definition.danger === "confirm" &&
              approvalOnly !== true &&
              isAgentPresetMutationAction(actionId)
            ) {
              const refusal = await presetWriteRefusal(actionId, args, context);
              if (disposed) return;
              if (refusal) {
                window.electron.mcpBridge.sendDispatchActionResponse({
                  requestId,
                  result: refusal,
                });
                return;
              }
            }
            // Rows that can't be planned would raise a dialog with nothing to
            // tick, so the call is refused before anyone is asked (#17079).
            if (definition?.danger === "confirm" && actionId === "agent.addAccount") {
              const plan = planAgentAccountAdd(args);
              if (!plan.ok) {
                window.electron.mcpBridge.sendDispatchActionResponse({
                  requestId,
                  result: { ok: false, error: { code: "VALIDATION_ERROR", message: plan.message } },
                });
                return;
              }
            }
            // Planned before the request is tracked, so a view torn down while
            // the planner loads leaves nothing behind.
            let presetTarget: McpConfirmPreviewTarget | undefined;
            if (
              definition &&
              (definition.danger === "confirm" || approvalOnly === true) &&
              isAgentPresetMutationAction(actionId)
            ) {
              presetTarget = await resolveMcpPresetConfirmPreviewTarget(actionId, args, context);
              if (disposed) return;
            }
            if (definition && (definition.danger === "confirm" || approvalOnly === true)) {
              inFlightConfirms.add(requestId);
              // Fetch the fresh preview OFF the critical path so the modal
              // appears immediately (never blocked on a git read) and the
              // confirm queue isn't reordered by fetch latency (#11343). While
              // it's in flight the modal keeps approval disabled
              // (previewPending) so the approver can't confirm a destructive
              // dispatch before seeing what it affects. `setPreview` patches the
              // item and re-enables approval when the fetch lands (empty lines
              // when there's nothing to show); a no-op if already resolved.
              const closeApproval = approvalOnly === true && approvalReason === "protected-close";
              previewTarget = closeApproval
                ? closeApprovalPreviewTarget(args)
                : isAgentPresetMutationAction(actionId)
                  ? presetTarget
                  : resolveMcpConfirmPreviewTarget(actionId, args, context);
              // A call another machine runs itself with no view of its own
              // open (#13501) arrives with that machine's preview, read where
              // the call acts. Shown as given: this view's stores know nothing
              // of that machine, so a preview built here would describe the
              // wrong thing or nothing.
              const hostLines =
                approvalOnly === true && Array.isArray(hostPreview?.lines)
                  ? hostPreview.lines.filter((line): line is string => typeof line === "string")
                  : undefined;
              const hostSubject =
                hostLines !== undefined && typeof hostPreview?.subject === "string"
                  ? hostPreview.subject
                  : undefined;
              // The checklist kind resolves synchronously below and has no
              // lines to fetch, so it must not arm the pending-preview gate —
              // that would leave its approve button disabled with nothing in
              // flight to ever re-enable it.
              // An account add asked about above its tier lists its rows
              // without ticks (#17079): main runs it unconfirmed once allowed,
              // so its own checklist follows and is the one selection.
              const accountChecklist =
                previewTarget?.kind === "agentAccountAdd" && approvalOnly !== true;
              const hasAsyncPreview =
                hostLines === undefined &&
                previewTarget !== undefined &&
                previewTarget.kind !== "terminalKillBatch" &&
                previewTarget.kind !== "terminalClose" &&
                !accountChecklist;
              const previewPending = hasAsyncPreview;
              // One runner for the open-time fetch and every Retry (#16436).
              // Only the latest fetch may land, and nothing lands once the
              // confirmation has settled: the evidence an approval is checked
              // against must be the answer the approver was last shown.
              let previewGeneration = 0;
              // Whether any fetch landed. A preset write is approved only on a
              // preview its approver actually read: its argument summary
              // collapses `env` to `<object>`, so a preview that never loaded
              // leaves nothing to have consented to.
              let previewDelivered = false;
              let lastPreview: McpConfirmPreviewPatch | undefined;
              const runPreview = (target: McpConfirmPreviewTarget) => {
                const generation = ++previewGeneration;
                void buildMcpConfirmPreview(target)
                  .then(
                    ({
                      lines,
                      typedNameTarget,
                      worktreeDeleteBlock,
                      approvedRecipeRun: offered,
                      approvedPush: shown,
                    }) => {
                      if (disposed || generation !== previewGeneration) return;
                      previewDelivered = true;
                      approvedTypedNameTarget = typedNameTarget;
                      approvedRecipeRun = offered;
                      approvedPush = shown;
                      lastPreview = { lines, typedNameTarget, worktreeDeleteBlock };
                      useMcpConfirmStore.getState().setPreview(requestId, lastPreview);
                    }
                  )
                  // The builder already fails soft, but a rejection escaping it
                  // would leave previewPending stuck true and the modal
                  // unapprovable — the exact stall class #11538 removes. Clear
                  // it unconditionally. A failed Retry keeps the answer it was
                  // retrying: falling back to "nothing to show" there would
                  // lift a refusal the last fetch actually observed.
                  .catch(() => {
                    if (disposed || generation !== previewGeneration) return;
                    approvedTypedNameTarget = lastPreview?.typedNameTarget;
                    approvedRecipeRun = undefined;
                    approvedPush = undefined;
                    useMcpConfirmStore
                      .getState()
                      .setPreview(requestId, lastPreview ?? { lines: [PREVIEW_UNAVAILABLE_LINE] });
                  });
              };
              if (hasAsyncPreview && previewTarget !== undefined) runPreview(previewTarget);
              // Retry is for a refusal the host would throw on, and those come
              // only from a worktree delete's preview, built here.
              const retryTarget =
                hasAsyncPreview && previewTarget?.kind === "worktreeDelete"
                  ? previewTarget
                  : undefined;
              // Frozen HERE, once, before the modal exists — not rebuilt on
              // render and never appended to. The list the approver reads is
              // the list their approval covers.
              const selectableTargets =
                previewTarget?.kind === "terminalKillBatch" ||
                previewTarget?.kind === "terminalClose"
                  ? buildTerminalKillBatchTargets(previewTarget.terminalIds)
                  : accountChecklist && previewTarget?.kind === "agentAccountAdd"
                    ? previewTarget.rows.map(accountRowTarget)
                    : undefined;
              let resolution: McpConfirmResolution;
              try {
                resolution = await requestMcpConfirmation(
                  {
                    requestId,
                    actionId,
                    actionTitle: definition.title,
                    actionDescription: definition.description,
                    // Carry the "why this is gated" rationale into the host
                    // confirm dialog so the human sees the same justification the
                    // model does — parity with the removed elicitation prompt,
                    // which used to be the only surface that showed it (#11342).
                    ...(closeApproval
                      ? { dangerRationale: PROTECTED_CLOSE_RATIONALE }
                      : definition.dangerRationale
                        ? { dangerRationale: definition.dangerRationale }
                        : {}),
                    argsSummary: summarizeMcpArgs(args),
                    // Names WHICH worktree/recipe in the title. Resolved from the
                    // renderer's stores, not from the redacted args summary, or
                    // for another machine's call from that machine's preview.
                    ...(hostLines !== undefined
                      ? hostSubject
                        ? { subject: hostSubject }
                        : {}
                      : previewTarget
                        ? (() => {
                            const subject = resolveMcpConfirmSubject(previewTarget);
                            return subject ? { subject } : {};
                          })()
                        : {}),
                    // A protected close is confirm-tier in effect even though
                    // `terminal.close` declares safe: it is what made main ask.
                    danger: closeApproval ? "confirm" : definition.danger,
                    // Display-only requesting-bearer identity (#9157). Present
                    // only for unpinned external dispatch; the dialog renders a
                    // "Requested by" row when set, stays provenance-free when not.
                    callerInfo,
                    // Origin travels with the identity so the dialog can name the
                    // requester positively instead of inferring one from an
                    // absence that has two very different causes.
                    sessionOrigin,
                    // Which pane or Assistant tab asked (#14992), named from
                    // this view's stores. Never for another machine's call,
                    // whose panes and tabs aren't here to name.
                    ...(requester !== undefined && hostLines === undefined
                      ? { requester: resolveMcpConfirmRequester(requester) }
                      : {}),
                    // Only where "Allow for this session" can deliver what it says.
                    // A target-picking tool's dialog is raised again on every
                    // call, so offering to stop asking would be untrue (#12692).
                    ...(offerSessionApproval === true && isGenericNativeGrantEligible(actionId)
                      ? { offerSessionApproval: true }
                      : {}),
                    // Main's own assistant's call, whatever the dialog's shape:
                    // main settled the action on the id the assistant called.
                    ...(delegationOffer !== undefined ? { delegationOffer } : {}),
                    // Another machine's call is not above any tier of this
                    // view's: it is that machine's question, asked here.
                    ...(approvalOnly === true && hostLines === undefined
                      ? { approvalReason: approvalReason ?? ("above-tier" as const) }
                      : {}),
                    previewPending,
                    ...(hostLines !== undefined ? { preview: hostLines } : {}),
                    ...(hostLines === undefined && previewTarget?.kind === "worktreeDelete"
                      ? { worktreeDeleteNotesTargetId: previewTarget.worktreeId }
                      : {}),
                    ...((hasAsyncPreview || hostLines !== undefined) && previewTarget
                      ? { previewTitle: mcpConfirmPreviewTitle(previewTarget) }
                      : {}),
                    ...(selectableTargets
                      ? {
                          selectableTargets,
                          selectionConfirmLabel:
                            previewTarget?.kind === "terminalClose"
                              ? { verb: "Close", one: "panel", many: "panels" }
                              : previewTarget?.kind === "agentAccountAdd"
                                ? { verb: "Add", one: "account", many: "accounts" }
                                : { verb: "Remove", one: "panel", many: "panels" },
                        }
                      : {}),
                  },
                  // Main holds the call open while it waits and while it is on
                  // screen (#14989); until it grants that, the plain deadline it
                  // started when it sent this is all the dialog can count on.
                  {
                    deadlineAt: dispatchDeadlineAt,
                    hold: (phase) => holdDispatch(requestId, phase),
                  },
                  retryTarget ? { retryPreview: () => runPreview(retryTarget) } : undefined
                );
              } finally {
                inFlightConfirms.delete(requestId);
                previewGeneration += 1;
              }
              if (disposed) return;
              const decision = resolution.decision;
              if (decision === "rejected") {
                window.electron.mcpBridge.sendDispatchActionResponse({
                  requestId,
                  result: REJECTION_RESULT,
                  confirmationDecision: "rejected",
                });
                return;
              }
              if (decision === "timeout") {
                window.electron.mcpBridge.sendDispatchActionResponse({
                  requestId,
                  result: resolution.unseen
                    ? unseenTimeoutResult(window.__DAINTREE_HOST_ID__?.id)
                    : TIMEOUT_RESULT,
                  confirmationDecision: "timeout",
                });
                return;
              }
              confirmationDecision = "approved";
              effectiveConfirmed = true;
              if (resolution.scope === "session" || resolution.scope === "delegate") {
                approvalScope = resolution.scope;
              }
              if (approvalOnly === true) {
                // Main runs the call itself, preconfirmed — which is also
                // where a force delete's live D3 re-check happens, on the
                // dispatch that actually deletes.
                // A checklist's answer is the rows left checked, which main
                // needs to close exactly those and no others (#12881).
                window.electron.mcpBridge.sendDispatchActionResponse({
                  requestId,
                  result: {
                    ok: true,
                    result:
                      selectableTargets !== undefined
                        ? { selectedTargetIds: [...(resolution.selectedTargetIds ?? [])] }
                        : null,
                  },
                  confirmationDecision,
                  ...(approvalScope ? { approvalScope } : {}),
                });
                return;
              }
              // Main has the last word on whether the call is still live: an
              // approval it refuses came after it told the agent the call
              // timed out, and must not run (#14989). Accepting it also starts
              // the run's own budget, so a long read never comes out of it.
              const claimedAt = Date.now();
              const runMs = await holdDispatch(requestId, "approved").catch(() => null);
              if (disposed) return;
              if (runMs === null) {
                window.electron.mcpBridge.sendDispatchActionResponse({
                  requestId,
                  result: LATE_APPROVAL_RESULT,
                  confirmationDecision: "timeout",
                });
                return;
              }
              runDeadlineAt = claimedAt + runMs;
              if (selectableTargets !== undefined) {
                // Only the rows still checked, each carrying the agent state its
                // row was SHOWING. `run()` re-reads that state live before it
                // destroys anything, so an approval can only ever cover the
                // consequence the approver was actually shown (#12123).
                const approved = new Set(resolution.selectedTargetIds ?? []);
                hostApprovedTargets = selectableTargets
                  .filter((target) => approved.has(target.id))
                  .map((target) => ({ id: target.id, observedAgentRunning: target.agentRunning }));
              }

              // Re-check the gate against LIVE state, immediately before the
              // dispatch runs. The modal's fetch is minutes old by human
              // standards and an agent can write tracked files into the
              // worktree the whole time it is open; without this, a delete that
              // looked D2 when it was previewed executes on the D2 approval it
              // was given. Deliberately a separate step from resolving the
              // modal — the promise is already settled, and folding a live
              // re-fetch into its resolution would make the decision depend on
              // the order two async paths happen to land in.
              if (previewTarget?.kind === "worktreeDelete" && previewTarget.force) {
                const outcome = await recheckWorktreeDeleteOutcome(previewTarget.worktreeId);
                if (disposed) return;
                // A slow re-read can spend the run main granted, and deleting
                // past its deadline destroys the worktree behind a reported
                // failure, so the deadline wins over the approval. The re-check
                // budget is held back for the send latency nobody here can see.
                const refusal =
                  Date.now() >= claimedAt + runMs - GATE_RECHECK_BUDGET_MS
                    ? EXPIRED_APPROVAL_RESULT
                    : worktreeDeleteGateRefusal(
                        resolveWorktreeDeleteGate(previewTarget, outcome),
                        approvedTypedNameTarget
                      );
                if (refusal !== undefined) {
                  window.electron.mcpBridge.sendDispatchActionResponse({
                    requestId,
                    result: refusal,
                    confirmationDecision,
                  });
                  return;
                }
              }

              // An approved push runs only on the review it was shown. With
              // none, the approval covers no particular push, and `git.push`
              // would otherwise run on whatever the worktree holds now.
              //
              // Keyed on the action, not on whether a preview target resolved:
              // a worktree id this view didn't know yet when the modal opened,
              // or no active worktree then, gets no preview at all, and either
              // can resolve by the time the dispatch runs. Only a malformed
              // selector is let through, to fail the action's own validation.
              if (
                actionId === "git.push" &&
                approvedPush === undefined &&
                !isMalformedGitLocation(args, context)
              ) {
                window.electron.mcpBridge.sendDispatchActionResponse({
                  requestId,
                  result: UNREVIEWED_PUSH_RESULT,
                  confirmationDecision,
                });
                return;
              }

              // A preset write runs only on the change it was shown (#16047).
              // `run()` plans again against the store it writes, so a preset
              // edited, removed or made a default in another view while the
              // dialog was open would otherwise be written on an approval that
              // described something else. Keyed on the action, like the push
              // check: with no preview, the approval covers no change.
              if (isAgentPresetMutationAction(actionId)) {
                const shown =
                  previewTarget?.kind === "agentPreset" && (previewDelivered || !hasAsyncPreview)
                    ? previewTarget.mutation
                    : undefined;
                const [{ agentPresetMutationFingerprint }, now] = await Promise.all([
                  import("@/services/actions/definitions/agentPresetMutation"),
                  planPresetWriteHere(actionId, args, context),
                ]);
                if (disposed) return;
                const refusal: ActionDispatchResult | undefined = !now.ok
                  ? { ok: false, error: { code: "VALIDATION_ERROR", message: now.message } }
                  : shown === undefined ||
                      agentPresetMutationFingerprint(now.mutation) !==
                        agentPresetMutationFingerprint(shown)
                    ? PRESET_CHANGED_RESULT
                    : undefined;
                if (refusal !== undefined) {
                  window.electron.mcpBridge.sendDispatchActionResponse({
                    requestId,
                    result: refusal,
                    confirmationDecision,
                  });
                  return;
                }
                // The run still loads its chunk and the settings before it
                // writes, so it compares its own final plan with this too.
                if (shown !== undefined)
                  approvedPresetWrite = agentPresetMutationFingerprint(shown);
              }
            }
          }

          // The skip preference (#12989) is the user's standing answer for
          // every target the call names, so the attestation `killBatch` runs
          // on is built here rather than from a checklist. Each row carries the
          // state it is read at now, and `run()` still skips a target whose
          // agent has started working since.
          if (
            hostApprovedTargets === undefined &&
            effectiveConfirmed === true &&
            authorization === "skip-preference" &&
            actionId === "terminal.killBatch"
          ) {
            const terminalIds = terminalIdsArg(args);
            if (terminalIds !== undefined) {
              hostApprovedTargets = buildTerminalKillBatchTargets(terminalIds).map((target) => ({
                id: target.id,
                observedAgentRunning: target.agentRunning,
              }));
            }
          }

          // An approval main accepted is still not permission to start once
          // that grant has run out: a view stalled past it would act after the
          // agent was told the call timed out.
          if (runDeadlineAt !== undefined && Date.now() >= runDeadlineAt) {
            window.electron.mcpBridge.sendDispatchActionResponse({
              requestId,
              result: LATE_APPROVAL_RESULT,
              confirmationDecision: "timeout",
            });
            return;
          }

          const dispatchArgs = tagMcpSpawnSource(
            actionId,
            withPreviewedWorktreeCwd(args, previewTarget),
            sessionOrigin
          );
          const result = await runWithMcpSpawnFocusSuppressed(
            () =>
              actionService.dispatch(actionId as ActionId, dispatchArgs, {
                source: "agent",
                confirmed: effectiveConfirmed,
                // Pinned help-session dispatch carries the provision-time
                // context snapshot; replay it so the action targets the
                // worktree/terminal focused at launch, not wherever focus
                // drifted during the model's turn (#8317). Undefined for
                // unpinned external dispatch — ActionService then falls back
                // to live renderer context, unchanged behaviour.
                contextOverride: context,
                ...(hostApprovedTargets ? { hostApprovedTargets } : {}),
                ...(approvedRecipeRun ? { hostApprovedRecipeRun: approvedRecipeRun } : {}),
                ...(approvedPush ? { hostApprovedPush: approvedPush } : {}),
                ...(approvedPresetWrite ? { hostApprovedPresetWrite: approvedPresetWrite } : {}),
                // Who asked and whether a person answered, for a plugin action's
                // handler (#16751). Only this callback's own approved dialog
                // counts: a grant or Never ask arrives confirmed and shows no one
                // anything.
                ...(hostCallerOrigin !== undefined ? { hostCallerOrigin } : {}),
                ...(inputPrincipal !== undefined ? { inputPrincipal } : {}),
                ...(confirmationDecision === "approved" ? { hostPersonApproved: true } : {}),
                // An approval's run budget replaces the deadline main first
                // sent; a dispatch nobody was asked about keeps that one. An
                // action that waits on a person gives up at it (#15648).
                dispatchDeadlineAt: runDeadlineAt ?? dispatchDeadlineAt,
                // Main's own `actions.list` walk asks for one large page (#17036).
                ...(actionsListWalk === true ? { actionsListWalk: true } : {}),
              }),
            actionId
          );
          if (disposed) return;
          window.electron.mcpBridge.sendDispatchActionResponse({
            requestId,
            result,
            confirmationDecision,
            ...(approvalScope ? { approvalScope } : {}),
          });
        } catch (err) {
          if (disposed) return;
          window.electron.mcpBridge.sendDispatchActionResponse({
            requestId,
            result: {
              ok: false,
              error: {
                code: "EXECUTION_ERROR",
                message: formatErrorMessage(err, "Action dispatch failed"),
              },
            },
            confirmationDecision,
          });
        }
      }
    );

    return () => {
      disposed = true;
      // Drop any modals queued by this bridge so the singleton store doesn't
      // surface dialogs that no listener is left to respond to. Main's 30s
      // dispatch timer still rejects with a generic error — acceptable since
      // unmount only happens at app teardown or HMR.
      const dropFromStore = useMcpConfirmStore.getState().drop;
      for (const requestId of inFlightConfirms) {
        dropFromStore(requestId);
      }
      inFlightConfirms.clear();
      cleanupManifest();
      cleanupDispatch();
    };
  }, []);
}
