import { randomUUID } from "node:crypto";
import { CHANNELS } from "../../ipc/channels.js";
import { presetLauncherId } from "../../../shared/utils/agentPresetLauncher.js";
import type { ActionDispatchResult } from "../../../shared/types/actions.js";
import type { PanelSnapshot, Project } from "../../../shared/types/project.js";
import type { AssistantLaunchPreset } from "../assistants/assistantPreset.js";
import type { ScheduledRunRef } from "../../../shared/types/panel.js";
import type { ResolvedModelCatalog } from "../../../shared/types/ipc/agentCapabilities.js";
import { LAUNCH_CONTEXT_AGENT_IDS } from "../../../shared/config/agentLaunchContext.js";
import {
  getAgentConfigFolderAccount,
  getAgentDisplayTitle,
  getEffectiveAgentConfig,
  getEffectiveRegistry,
  type AgentPreset,
  getUserRegistry,
  isEffectivelyRegisteredAgent,
} from "../../../shared/config/agentRegistry.js";
import {
  agentClipboardDirectory,
  buildResumeCommand,
  type AgentSettings,
} from "../../../shared/types/agentSettings.js";
import { isAgentLaunchable } from "../../../shared/utils/agentAvailability.js";
import { resolveAgentLaunchBaseCommandFor } from "../../../shared/utils/agentLaunchCommand.js";
import {
  buildAgentLaunchPlan,
  buildLaunchIdentity,
  findUnloadedLaunchPreset,
} from "../../../shared/utils/agentLaunchPlan.js";
import {
  describeLaunchAccount,
  launchAnswer,
  listAgentAccountIdentities,
} from "../../../shared/utils/agentAccounts.js";
import {
  launchConversationSelectorRefusal,
  launchModelRefusal,
  launchPromptFormRefusal,
  launchPromptModeRefusal,
  resolveAgentLaunchKind,
  unknownAgentIdMessage,
} from "../../../shared/utils/agentLaunchValidation.js";
import {
  buildAvailableAgentListing,
  listedAgentIds,
  runAvailabilityRecheck,
} from "../../../shared/utils/agentListing.js";
import {
  getMergedPresetIdentities,
  settleLaunchPreset,
  type PresetInventoryState,
} from "../../../shared/utils/agentPresets.js";
import {
  hasSystemPromptOverride,
  resolveSystemPromptArgs,
} from "../../../shared/utils/agentSystemPrompt.js";
import { formatErrorMessage } from "../../../shared/utils/errorMessage.js";
import { appendHandbackInstruction, mintHandbackCode } from "../../../shared/utils/handback.js";
import { buildFirstPrompt } from "../../../shared/utils/firstPrompt.js";
import {
  buildPanelLimitSnapshot,
  computeHardwareDefaults,
} from "../../../shared/utils/panelLimit.js";
import {
  serializePtyPanel,
  type PtySnapshotSource,
} from "../../../shared/utils/ptyPanelSnapshot.js";
import {
  mergeTerminalLaunchEnv,
  spawnSourceForMcpOrigin,
} from "../../../shared/utils/terminalLaunchOptions.js";
import { launchSpawnProvenance } from "../../../shared/utils/scheduledRunProvenance.js";
import type { ViewlessActionRequest, ViewlessDeps } from "./ViewlessActionExecutor.js";
import { recordViewlessTerminal } from "./projectStateAuthoring.js";
import { countProjectPanels } from "./viewlessTerminals.js";
import { readProjectWorktrees } from "./viewlessWorktrees.js";
import { isClaudeForkFlag } from "../assistants/forkedConversation.js";
import { usesOwnCodexHome } from "../codex/codexLaunchHome.js";
import {
  AgentLaunchArgsSchema,
  AgentListAccountsArgsSchema,
  AgentListAvailableArgsSchema,
  AgentListModelsArgsSchema,
  AgentListPresetsArgsSchema,
} from "./viewlessArgsSchemas.js";
import {
  viewlessFailure as failure,
  viewlessSuccess as success,
  viewlessValidationFailure as validationFailure,
} from "./viewlessResult.js";

/** Launch ids the launcher always turns into a panel, never an agent. */
const PANEL_LAUNCH_IDS: ReadonlySet<string> = new Set(["browser", "dev-preview"]);

/**
 * The launch-time context an agent pane's MCP session replays (#12486),
 * pointed at the pane itself, as a view captures it. None for an agent whose
 * MCP session replays no context.
 */
export function paneLaunchContext(
  agentId: string,
  projectId: string,
  worktreeId: string | null,
  terminalId: string,
  title: string
) {
  if (!LAUNCH_CONTEXT_AGENT_IDS.has(agentId)) return undefined;
  return {
    projectId,
    ...(worktreeId !== null ? { activeWorktreeId: worktreeId, focusedWorktreeId: worktreeId } : {}),
    focusedTerminalId: terminalId,
    focusedTerminalKind: "terminal" as const,
    focusedTerminalTitle: title,
  };
}

/** A launch that started nothing, in the shape the action's output schema requires. */
function declined(
  spawnStatus: "missing-cli" | "panel-limit" | "spawn-failed" | "presets-loading",
  panelLimit: ReturnType<typeof buildPanelLimitSnapshot> | null = null,
  identity?: ReturnType<typeof buildLaunchIdentity>
): ActionDispatchResult {
  return success({
    launched: false,
    terminalId: null,
    location: null,
    spawnStatus,
    worktreeId: identity?.worktreeId ?? null,
    worktreePath: identity?.worktreePath ?? null,
    branch: identity?.branch ?? null,
    cwd: identity?.cwd ?? null,
    cwdOutsideWorktree: identity?.cwdOutsideWorktree ?? null,
    panelLimit,
    reply: null,
  });
}

/** One agent's bucket of a by-agent preset map, own keys only, so `__proto__` is no agent. */
function ownBucket(
  byAgent: Record<string, AgentPreset[]>,
  agentId: string
): AgentPreset[] | undefined {
  if (!Object.hasOwn(byAgent, agentId)) return undefined;
  const bucket = byAgent[agentId];
  return Array.isArray(bucket) ? bucket : undefined;
}

/**
 * The preset sources a launch with no view resolves a preset id against, read
 * once for the launch and the listing alike, so `agent.listPresets` names
 * exactly the presets `agent.launch` accepts (#14139). A source that fails to
 * read makes the read incomplete, and `presetInventory` says which, so a
 * launch never takes an unread preset for a deleted one (#15025).
 *
 * `strict` also takes a repository read that skipped one of this agent's
 * files as incomplete: a resume must not take a lower source's preset for the
 * same id an unreadable repository file might hold (#18191). A launch keeps
 * reading past a malformed file, as a view's does.
 */
export async function readPresetSources(
  agentId: string,
  projectPath: string | undefined,
  deps: Pick<ViewlessDeps, "agents">,
  options: { strict?: boolean } = {}
): Promise<{
  settings: AgentSettings | null;
  /** False when the settings read failed, as against settings that hold nothing yet. */
  settingsRead: boolean;
  ccrPresets: AgentPreset[] | undefined;
  projectPresets: AgentPreset[] | undefined;
  presetInventory: PresetInventoryState;
  complete: boolean;
}> {
  const presetInventory: PresetInventoryState = { ccr: true, project: true };
  let settingsRead = true;
  const [settings, ccrPresets, projectPresets] = await Promise.all([
    deps.agents.getSettings().catch(() => {
      settingsRead = false;
      return null;
    }),
    deps.agents.getCcrPresets(agentId).catch(() => {
      presetInventory.ccr = false;
      return undefined;
    }),
    projectPath === undefined
      ? Promise.resolve(undefined)
      : deps.agents
          .getProjectPresets(
            projectPath,
            options.strict
              ? {
                  onUnreadable: (unread) => {
                    if (unread === agentId) presetInventory.project = false;
                  },
                }
              : undefined
          )
          .then((byAgent) => ownBucket(byAgent, agentId))
          .catch(() => {
            presetInventory.project = false;
            return undefined;
          }),
  ]);
  return {
    settings,
    settingsRead,
    ccrPresets,
    projectPresets,
    presetInventory,
    complete: settingsRead && presetInventory.ccr && presetInventory.project,
  };
}

/**
 * What main's own caller of {@link runAgentLaunch} adds to a launch, beside the
 * request: never read from `request.args`, so the generic viewless executor,
 * which serves MCP, can't set any of it.
 */
export interface ViewlessLaunchContext {
  /**
   * The scheduled run this launch is for (#15977): the terminal is spawned
   * `spawnedBy: "schedule"` with the run's ids, on the PTY and in the saved
   * layout, in place of the source the session's origin would give it.
   */
  scheduledRun?: ScheduledRunRef;
}

/**
 * Start an agent, or a plain shell, in a project with no frontend attached
 * (#13495): the same validation the view's action applies, the same launch
 * plan its launcher builds, spawned through the same handler, and recorded in
 * the saved layout exactly as the view's persistence would record it, so the
 * next frontend to attach hydrates the panel rather than adopting a stranger.
 *
 * What only a view can draw is refused rather than reinterpreted: a browser or
 * dev-preview panel, an overlay, and the two panel lifetimes (`removeOnExit`,
 * `excludeFromPersistence`) that a view's panel record enforces.
 */
export async function runAgentLaunch(
  request: ViewlessActionRequest,
  project: Project,
  deps: ViewlessDeps,
  launch: ViewlessLaunchContext = {}
): Promise<ActionDispatchResult> {
  const parsed = AgentLaunchArgsSchema.safeParse(request.args);
  if (!parsed.success) return validationFailure(request.actionId, parsed.error);
  const args = parsed.data;
  const { agentId } = args;

  if (PANEL_LAUNCH_IDS.has(agentId)) {
    return failure(
      "VALIDATION_ERROR",
      `'${agentId}' opens a panel only a Daintree frontend can draw, and none is attached to this project.`
    );
  }
  if (args.location === "overlay") {
    return failure(
      "VALIDATION_ERROR",
      "An overlay is drawn by a Daintree frontend, and none is attached to this project. Launch to the grid or dock."
    );
  }
  if (args.excludeFromPersistence === true || args.removeOnExit === true) {
    return failure(
      "VALIDATION_ERROR",
      "excludeFromPersistence and removeOnExit are kept by a frontend's panel, and none is attached to this project. Launch without them."
    );
  }

  const pty = deps.getPtyReader();
  const state = await deps.getProjectState(project.id).catch(() => null);
  if (args.requestedId !== undefined) {
    const taken =
      (state?.terminals ?? []).some((terminal) => terminal.id === args.requestedId) ||
      (pty !== null && pty.getTerminalProjectId(args.requestedId) !== null);
    if (taken) {
      return failure(
        "EXECUTION_ERROR",
        `A panel with id '${args.requestedId}' already exists. Omit the requested id, or choose one no panel is using.`
      );
    }
  }

  // The view's refusals, in its order and words, before anything launches.
  const systemPromptArgs = resolveSystemPromptArgs(
    agentId,
    args.systemPrompt,
    deps.hostPlatform.shellDialect
  );
  if (!systemPromptArgs.ok) return failure("VALIDATION_ERROR", systemPromptArgs.reason);
  if (systemPromptArgs.args.length > 0 && hasSystemPromptOverride(args.agentLaunchFlags, agentId)) {
    return failure(
      "VALIDATION_ERROR",
      "agentLaunchFlags already sets this agent's system-prompt instruction. Pass it in systemPrompt or agentLaunchFlags, not both."
    );
  }
  const modelRefusal = launchModelRefusal(agentId, {
    model: args.model,
    interactive: args.interactive,
    prompt: args.prompt,
    agentLaunchFlags: args.agentLaunchFlags,
  });
  if (modelRefusal) return failure("VALIDATION_ERROR", modelRefusal);
  const promptModeRefusal = launchPromptModeRefusal(agentId, {
    interactive: args.interactive,
    prompt: args.prompt,
  });
  if (promptModeRefusal) return failure("VALIDATION_ERROR", promptModeRefusal);
  const promptFormRefusal = launchPromptFormRefusal(agentId, {
    interactive: args.interactive,
    prompt: args.prompt,
    agentLaunchFlags: args.agentLaunchFlags,
  });
  if (promptFormRefusal) return failure("VALIDATION_ERROR", promptFormRefusal);
  const selectorRefusal = launchConversationSelectorRefusal(agentId, {
    agentLaunchFlags: args.agentLaunchFlags,
  });
  if (selectorRefusal) return failure("VALIDATION_ERROR", selectorRefusal);
  if (args.handback === true && (args.prompt === undefined || args.prompt.trim() === "")) {
    return failure(
      "VALIDATION_ERROR",
      "handback asks the agent to mark the end of its reply to `prompt`, so it needs a non-empty `prompt`. Pass one, or launch without handback."
    );
  }
  const registered = isEffectivelyRegisteredAgent(agentId);
  if (
    (args.handback === true || args.notify === true || args.holdOnRestart === true) &&
    agentId !== "terminal" &&
    !registered
  ) {
    return failure("VALIDATION_ERROR", unknownAgentIdMessage(agentId));
  }
  if (args.handback === true && !registered) {
    return failure(
      "VALIDATION_ERROR",
      "handback needs an agent to answer it, and this id is not a registered agent: a plain shell or panel never prints the marker. Launch a registered agent, or launch without handback."
    );
  }
  if (args.notify === true && !registered) {
    return failure(
      "VALIDATION_ERROR",
      "notify waits for an agent to stop working, and this id is not a registered agent: a plain shell or panel never reports working or idle. Launch a registered agent, or launch without notify."
    );
  }
  if (args.holdOnRestart === true && !registered) {
    return failure(
      "VALIDATION_ERROR",
      "holdOnRestart keeps an agent from resuming on restart, and this id is not a registered agent: a plain shell or panel has nothing to resume. Launch a registered agent, or launch without holdOnRestart."
    );
  }

  let isAgent: boolean;
  try {
    isAgent = resolveAgentLaunchKind(agentId, registered) === "agent";
  } catch (err) {
    return failure("EXECUTION_ERROR", formatErrorMessage(err, "Unknown agent"));
  }

  // The worktree the launch files under: the one named, else the one this
  // call's own context names, else the layout's last active worktree.
  let worktrees: Awaited<ReturnType<typeof readProjectWorktrees>>;
  try {
    worktrees = await readProjectWorktrees(project, deps);
  } catch (err) {
    return failure("EXECUTION_ERROR", formatErrorMessage(err, "Failed to read worktrees"));
  }
  const contextWorktreeId =
    request.context?.projectId === undefined || request.context.projectId === project.id
      ? request.context?.activeWorktreeId
      : undefined;
  let worktreeId: string | null;
  let worktree: { path?: string; branch?: string; gitDir?: string } | null;
  if (args.worktreeId !== undefined) {
    const match = worktrees?.find((candidate) => candidate.id === args.worktreeId) ?? null;
    if (args.worktreeId && worktrees !== null && !match) {
      const available = worktrees.map((candidate) => candidate.id);
      return failure(
        "EXECUTION_ERROR",
        `Worktree '${args.worktreeId}' not found. Available worktree IDs: ${available.length > 0 ? available.join(", ") : "none"}`
      );
    }
    worktreeId = args.worktreeId || null;
    worktree = match;
  } else {
    const inherited = contextWorktreeId ?? state?.activeWorktreeId ?? null;
    const match = inherited
      ? (worktrees?.find((candidate) => candidate.id === inherited) ?? null)
      : null;
    // A stale inherited id is dropped rather than filed against, as a view drops it.
    worktreeId = match ? inherited : null;
    worktree = match;
  }
  const cwd = args.cwd ?? worktree?.path ?? project.path;
  const identity = buildLaunchIdentity(worktreeId, worktree, cwd, {
    caseInsensitive: process.platform === "darwin" || process.platform === "win32",
  });

  // The hard limit a fresh view would hold the launch to, counted over what a
  // view would hydrate: the saved layout and the live terminals, by the same
  // rule the listing counts with.
  const defaults = computeHardwareDefaults(deps.hostPlatform.totalMemoryBytes);
  const panelLimit = buildPanelLimitSnapshot(await countProjectPanels(project, deps), {
    softWarningLimit: defaults.soft,
    confirmationLimit: defaults.confirm,
    hardLimit: defaults.hard,
  });
  if (panelLimit.tier === "hard") return declined("panel-limit", panelLimit);

  const handbackCode = args.handback === true ? mintHandbackCode() : undefined;
  const { settings, ccrPresets, projectPresets, presetInventory } = await readPresetSources(
    agentId,
    project.path,
    deps
  );
  // Read after that wait, so the command and a preset its plugin ships come
  // from one registration (#18545).
  const agentConfig = getEffectiveAgentConfig(agentId);
  const plan = await buildAgentLaunchPlan({
    agentId,
    agentConfig,
    isAgent,
    worktreeId,
    settings,
    ccrPresets,
    projectPresets,
    presetInventory,
    options: {
      presetId: args.presetId,
      accountId: args.accountId,
      env: args.env,
      prompt:
        handbackCode !== undefined && args.prompt !== undefined
          ? appendHandbackInstruction(args.prompt, handbackCode, "run")
          : args.prompt,
      interactive: args.interactive,
      modelId: args.model,
      systemPromptArgs: systemPromptArgs.args.length > 0 ? systemPromptArgs.args : undefined,
      agentLaunchFlags: args.agentLaunchFlags,
      name: args.name,
    },
    shellDialect: deps.hostPlatform.shellDialect,
    // This is the host's own launch, as a local window's is: a leading `~` is
    // left for the host's shell to expand.
    resolveBaseCommand: (registryCommand, detail) =>
      resolveAgentLaunchBaseCommandFor(
        registryCommand,
        detail,
        deps.hostPlatform.shellDialect,
        undefined
      ),
    getCliDetail: (id) => deps.agents.getCliDetail(id),
    getClipboardDirectory: async () => agentClipboardDirectory(deps.hostPlatform.tmpDir, false),
    getModelCatalog: (id) =>
      deps.invoke<ResolvedModelCatalog | null>(
        project.id,
        CHANNELS.AGENT_CAPABILITIES_GET_RESOLVED_MODEL_LIST,
        [id]
      ),
    // No `onStalePreset`: a saved preset that no longer exists is still fallen
    // back from here, and clearing it is left to the next launch from a view,
    // whose settings store owns that write and tells every window about it.
  });
  // The disk reads already finished, so an unread source here failed: nothing
  // will arrive to wait for.
  if (plan.unloadedPresetId !== undefined) return declined("presets-loading", null, identity);
  // Never on another account than the one chosen (#16040): that bills someone else.
  if (plan.missingAccountId !== undefined) return declined("spawn-failed", null, identity);
  if (isAgent && !plan.command) return declined("spawn-failed", null, identity);
  // A CLI that cannot launch would only start and fail. A view opens its setup
  // diagnostic panel instead; with no view, the result says why nothing ran.
  if (
    isAgent &&
    args.force !== true &&
    plan.cliDetail &&
    !isAgentLaunchable(plan.cliDetail.state)
  ) {
    return declined("missing-cli", null, identity);
  }

  const id = args.requestedId || `terminal-${randomUUID()}`;
  const location =
    args.location === "dock" ? "dock" : args.location === "background" ? "background" : "grid";
  const provenance = launchSpawnProvenance(
    spawnSourceForMcpOrigin(request.sessionOrigin),
    launch.scheduledRun
  );
  const layers = await deps.getLaunchEnvLayers(project.id).catch((err: unknown) => {
    console.warn("[Viewless] Could not read environment variables for a launch:", err);
    return null;
  });
  const env = mergeTerminalLaunchEnv(layers?.global, layers?.project, plan.env);
  const launchAgentId = isAgent ? agentId : undefined;
  const actionContext =
    launchAgentId !== undefined
      ? paneLaunchContext(launchAgentId, project.id, worktreeId, id, plan.title)
      : undefined;

  // Only an agent is handed the prompt as its launch argument, recorded as the
  // caller wrote it (#14592), and a run that has it never offers a send as its
  // first prompt (#15521).
  const firstPrompt =
    launchAgentId !== undefined ? buildFirstPrompt(args.prompt, "launch", Date.now()) : undefined;

  try {
    await deps.invoke<string>(project.id, CHANNELS.TERMINAL_SPAWN, [
      {
        id,
        kind: "terminal",
        projectId: project.id,
        cwd,
        cols: 80,
        rows: 24,
        title: plan.title,
        ...(plan.titleMode !== undefined ? { titleMode: plan.titleMode } : {}),
        ...(plan.command !== undefined ? { command: plan.command } : {}),
        ...(env !== undefined ? { env } : {}),
        ...(worktreeId !== null ? { worktreeId } : {}),
        ...(launchAgentId !== undefined
          ? {
              launchAgentId,
              agentLaunchFlags: plan.launchFlags,
              agentModelId: plan.modelId,
              agentSessionId: plan.assignedSessionId,
              agentPresetId: plan.preset?.id,
              agentPresetColor: plan.preset?.color,
              originalAgentPresetId: plan.preset?.id,
              agentAccountId: plan.account?.id,
              agentLauncherPresetId: presetLauncherId(plan.preset),
            }
          : {}),
        ...(handbackCode !== undefined ? { handbackCode } : {}),
        ...(firstPrompt !== undefined ? { hasFirstPrompt: true } : {}),
        ...(actionContext !== undefined ? { actionContext } : {}),
        ...(provenance.scheduledRun !== undefined ? { scheduledRun: provenance.scheduledRun } : {}),
      },
    ]);
  } catch (err) {
    console.warn("[Viewless] Agent launch failed:", formatErrorMessage(err, "unknown"));
    return declined("spawn-failed", null, identity);
  }

  // What a view's persistence would write for this panel the moment it was
  // added: the shared base fields, then the PTY fragment through the same
  // serializer. Never fatal — the agent is running either way, and hydration
  // still finds it through the pty-host.
  const panel: PtySnapshotSource = {
    cwd,
    launchAgentId,
    command: plan.command,
    agentSessionId: plan.assignedSessionId,
    agentLaunchFlags: plan.launchFlags,
    callerLaunchFlags: plan.callerLaunchFlags,
    agentModelId: plan.modelId,
    agentPresetId: plan.preset?.id,
    agentPresetColor: plan.preset?.color,
    originalPresetId: plan.preset?.id,
    env: plan.env,
    agentAccountId: plan.account?.id,
    agentLauncherPresetId: presetLauncherId(plan.preset),
    ...provenance,
    ...(firstPrompt && { firstPrompt }),
    ...(args.holdOnRestart === true && { holdOnRestart: true as const }),
  };
  const snapshot: PanelSnapshot = {
    id,
    kind: "terminal",
    title: plan.title,
    ...(plan.titleMode !== undefined ? { titleMode: plan.titleMode } : {}),
    ...(worktreeId !== null ? { worktreeId } : {}),
    // The stable handle restore follows a `git worktree move` by, as a view's
    // persistence records it (#11388).
    ...(worktree?.gitDir ? { worktreeGitDir: worktree.gitDir } : {}),
    location,
    // Recorded as a view's persistence records a parked panel, so the view
    // that later opens this project rebuilds its restore entry.
    ...(location === "background" ? { backgroundRestoreLocation: "grid" as const } : {}),
    ...serializePtyPanel(panel),
  };
  try {
    await recordViewlessTerminal(deps.stateWriter, project.id, snapshot);
  } catch (err) {
    console.warn(`[Viewless] Could not record agent ${id.slice(0, 8)} in project state:`, err);
  }

  return success({
    launched: true,
    terminalId: id,
    location,
    spawnStatus: null,
    ...identity,
    panelLimit: null,
    reply: null,
  });
}

/**
 * Spawn the host's own assistant with no view (#13511): the agent's launch
 * plan as a view's launcher builds it, in the assistant's session folder,
 * through the same spawn handler, which binds the PTY to its help session by
 * the bearer in `env`. Never recorded in the saved layout: an assistant is no
 * project panel, and the view that takes it over shows it in its own tab.
 * False when nothing was started.
 */
export async function spawnHostAssistant(
  project: Pick<Project, "id" | "path">,
  spec: {
    terminalId: string;
    agentId: string;
    cwd: string;
    env: Record<string, string>;
    prompt: string;
    agentLaunchFlags: string[];
    /** Reopen this exact conversation instead of starting one (#14159); never "the latest". */
    resumeAgentSessionId?: string;
    /**
     * Refuse rather than open an empty conversation under that id when it was
     * never written (#16019, #16753).
     */
    exactResume?: true;
    /**
     * Reopen that conversation itself, as listed from the agent's default
     * store (#18169): a fork the person's flags or preset ask for would run
     * another one, so it is dropped for this launch, and a Codex launch on
     * another account's home is refused.
     */
    exactConversation?: true;
    /**
     * A schedule's run (#16169): the prompt gets the run's handback
     * instruction, and the spawn handler registers the run from this spawn.
     */
    scheduledRun?: ScheduledRunRef;
    /**
     * The preset and account it must run on (#18600), as
     * `resolveAssistantLaunchPreset` settled them; a field left out follows the
     * agent's own default.
     */
    preset?: AssistantLaunchPreset;
  },
  deps: ViewlessDeps
): Promise<boolean> {
  const { agentId } = spec;
  const handbackCode = spec.scheduledRun !== undefined ? mintHandbackCode() : undefined;
  const { settings, ccrPresets, projectPresets, presetInventory } = await readPresetSources(
    agentId,
    project.path,
    deps
  );
  const plan = await buildAgentLaunchPlan({
    agentId,
    agentConfig: getEffectiveAgentConfig(agentId),
    isAgent: true,
    worktreeId: null,
    settings,
    ccrPresets,
    projectPresets,
    presetInventory,
    options: {
      ...(spec.preset?.presetId !== undefined && { presetId: spec.preset.presetId }),
      ...(spec.preset?.accountId !== undefined && { accountId: spec.preset.accountId }),
      env: spec.env,
      prompt:
        handbackCode !== undefined
          ? appendHandbackInstruction(spec.prompt, handbackCode, "run")
          : spec.prompt,
      ...(spec.agentLaunchFlags.length > 0 ? { agentLaunchFlags: spec.agentLaunchFlags } : {}),
    },
    shellDialect: deps.hostPlatform.shellDialect,
    resolveBaseCommand: (registryCommand, detail) =>
      resolveAgentLaunchBaseCommandFor(
        registryCommand,
        detail,
        deps.hostPlatform.shellDialect,
        undefined
      ),
    getCliDetail: (id) => deps.agents.getCliDetail(id),
    getClipboardDirectory: async () => agentClipboardDirectory(deps.hostPlatform.tmpDir, false),
  });
  if (!plan.command) return false;
  // Deleted since it was settled, so the plan fell back to the plain CLI, or
  // another source's now stands under its id.
  const required = spec.preset;
  const source = getMergedPresetIdentities(
    agentId,
    settings?.agents?.[agentId]?.customPresets,
    ccrPresets,
    projectPresets
  ).find((preset) => preset.id === plan.preset?.id)?.source;
  if (typeof required?.presetId === "string") {
    if (plan.preset?.id !== required.presetId) return false;
    if (required.source !== undefined && source !== required.source) return false;
  }
  if (plan.cliDetail && !isAgentLaunchable(plan.cliDetail.state)) return false;
  // The executable a fresh launch found, so a CLI outside the shell's PATH resumes too.
  const registryCommand = getEffectiveAgentConfig(agentId)?.command;
  const launchFlags =
    spec.resumeAgentSessionId && spec.exactConversation && agentId === "claude"
      ? plan.launchFlags?.filter((flag) => !isClaudeForkFlag(flag))
      : plan.launchFlags;
  const resumed = spec.resumeAgentSessionId
    ? buildResumeCommand(
        agentId,
        spec.resumeAgentSessionId,
        launchFlags,
        registryCommand !== undefined
          ? resolveAgentLaunchBaseCommandFor(
              registryCommand,
              plan.cliDetail,
              deps.hostPlatform.shellDialect,
              undefined
            )
          : undefined
      )
    : undefined;
  if (spec.resumeAgentSessionId && !resumed) return false;
  const layers = await deps.getLaunchEnvLayers(project.id).catch((err: unknown) => {
    console.warn("[Viewless] Could not read environment variables for an assistant:", err);
    return null;
  });
  const env = mergeTerminalLaunchEnv(layers?.global, layers?.project, plan.env);
  // That conversation was listed from Codex's default home (#18169): a launch
  // whose home is another account's holds no such thread, and its failed
  // resume would leave a shell running in the conversation's place.
  if (
    spec.resumeAgentSessionId &&
    spec.exactConversation &&
    agentId === "codex" &&
    !usesOwnCodexHome(env)
  ) {
    return false;
  }
  const token = spec.env.DAINTREE_MCP_TOKEN;
  if (token) {
    deps.holdAssistantLaunch?.(token, {
      presetId: plan.preset?.id ?? null,
      accountId: plan.account?.id ?? null,
      sources: new Map(plan.preset && source ? [[plan.preset.id, source]] : []),
    });
  }
  try {
    await deps.invoke<string>(project.id, CHANNELS.TERMINAL_SPAWN, [
      {
        id: spec.terminalId,
        kind: "terminal",
        projectId: project.id,
        cwd: spec.cwd,
        cols: 80,
        rows: 24,
        title: plan.title,
        ...(plan.titleMode !== undefined ? { titleMode: plan.titleMode } : {}),
        command: resumed ?? plan.command,
        ...(env !== undefined ? { env } : {}),
        launchAgentId: agentId,
        agentLaunchFlags: launchFlags,
        agentSessionId: spec.resumeAgentSessionId ?? plan.assignedSessionId,
        ...(spec.resumeAgentSessionId && spec.exactResume ? { exactResume: true } : {}),
        agentPresetId: plan.preset?.id,
        agentPresetColor: plan.preset?.color,
        originalAgentPresetId: plan.preset?.id,
        agentAccountId: plan.account?.id,
        agentLauncherPresetId: presetLauncherId(plan.preset),
        ...(handbackCode !== undefined ? { handbackCode } : {}),
        ...(spec.scheduledRun !== undefined ? { scheduledRun: spec.scheduledRun } : {}),
      },
    ]);
    return true;
  } catch (err) {
    console.warn("[Viewless] Assistant launch failed:", formatErrorMessage(err, "unknown"));
    // The caller named one conversation, so it's told that one is gone (#18552)
    // rather than handed a start that failed for some reason.
    if (
      spec.exactResume &&
      (err as { code?: unknown } | null)?.code === "CLAUDE_CONVERSATION_NOT_FOUND"
    ) {
      throw err;
    }
    return false;
  }
}

export async function runAgentListAvailable(
  request: ViewlessActionRequest,
  _project: Project,
  deps: ViewlessDeps
): Promise<ActionDispatchResult> {
  const parsed = AgentListAvailableArgsSchema.safeParse(request.args ?? {});
  if (!parsed.success) return validationFailure(request.actionId, parsed.error);
  try {
    const recheck =
      parsed.data?.recheck === true
        ? await runAvailabilityRecheck(() => deps.agents.recheckAvailability())
        : undefined;
    // After a failed recheck a first check would be the one it gave up on.
    const [pins, { availability, details, checkedAt }] = await Promise.all([
      deps.agents.getToolbarPins(),
      deps.agents.getAvailability({ wait: recheck?.status !== "failed" }),
    ]);
    return success(
      buildAvailableAgentListing({
        registry: getEffectiveRegistry(),
        userRegistry: getUserRegistry(),
        pins,
        availability,
        checkedAt,
        details,
        recheck,
      })
    );
  } catch (err) {
    return failure("EXECUTION_ERROR", formatErrorMessage(err, "Failed to list agents"));
  }
}

/**
 * One agent's launchable presets with no view (#14139), from the sources a
 * launch here resolves against, and none for an agent it would refuse. Another project's repository presets are
 * left out and the listing marked incomplete, as a view's listing does.
 */
export async function runAgentListPresets(
  request: ViewlessActionRequest,
  project: Project,
  deps: ViewlessDeps
): Promise<ActionDispatchResult> {
  const parsed = AgentListPresetsArgsSchema.safeParse(request.args ?? {});
  if (!parsed.success) return validationFailure(request.actionId, parsed.error);
  const { agentId, projectId } = parsed.data;
  // A launch here refuses an id the registry doesn't have, so none of the
  // presets saved under it would launch.
  if (!isEffectivelyRegisteredAgent(agentId)) {
    return success({ presetsComplete: true, presets: [] });
  }
  const ownProject = projectId === undefined || projectId === project.id;
  const sources = await readPresetSources(agentId, ownProject ? project.path : undefined, deps);
  const entry =
    sources.settings?.agents && Object.hasOwn(sources.settings.agents, agentId)
      ? sources.settings.agents[agentId]
      : undefined;
  return success({
    presetsComplete: sources.complete && ownProject,
    presets: getMergedPresetIdentities(
      agentId,
      entry?.customPresets,
      sources.ccrPresets,
      sources.projectPresets
    ),
  });
}

/**
 * One agent's accounts with no view (#17079), read from the settings and
 * preset sources a launch here resolves against, so the account it says a
 * launch in a worktree uses is the one `agent.launch` would sign in as.
 */
export async function runAgentListAccounts(
  request: ViewlessActionRequest,
  project: Project,
  deps: ViewlessDeps
): Promise<ActionDispatchResult> {
  const parsed = AgentListAccountsArgsSchema.safeParse(request.args ?? {});
  if (!parsed.success) return validationFailure(request.actionId, parsed.error);
  const { agentId, worktreeId } = parsed.data;
  if (!isEffectivelyRegisteredAgent(agentId)) {
    return failure("VALIDATION_ERROR", unknownAgentIdMessage(agentId));
  }
  if (!getAgentConfigFolderAccount(agentId)) {
    return failure(
      "VALIDATION_ERROR",
      `${getAgentDisplayTitle(agentId)} has no accounts: it signs in one way only.`
    );
  }
  const unread = failure(
    "EXECUTION_ERROR",
    "Couldn't read the agent settings, so no accounts were listed."
  );
  const entryOf = (settings: AgentSettings) =>
    settings.agents && Object.hasOwn(settings.agents, agentId)
      ? settings.agents[agentId]
      : undefined;
  // The identities need only the settings; presets matter only to a worktree's answer.
  if (worktreeId === undefined) {
    const settings = await deps.agents.getSettings().catch(() => null);
    // An unread settings file is a failure, never an agent with no accounts.
    if (!settings) return unread;
    return success({ accounts: listAgentAccountIdentities(entryOf(settings)) });
  }
  const sources = await readPresetSources(agentId, project.path, deps);
  if (!sources.settings) return unread;
  const { settings } = sources;
  const entry = entryOf(settings);
  const accounts = listAgentAccountIdentities(entry);

  let worktrees: Awaited<ReturnType<typeof readProjectWorktrees>>;
  try {
    worktrees = await readProjectWorktrees(project, deps);
  } catch (err) {
    return failure("EXECUTION_ERROR", formatErrorMessage(err, "Failed to read worktrees"));
  }
  // Refused as a launch here refuses it, without echoing the id, which can be a path.
  if (worktrees !== null && !worktrees.some((candidate) => candidate.id === worktreeId)) {
    return failure(
      "VALIDATION_ERROR",
      "No worktree in this project has that id. Use an id from the worktree listing."
    );
  }
  const settled = settleLaunchPreset(
    agentId,
    entry ?? {},
    worktreeId,
    undefined,
    sources.ccrPresets,
    sources.projectPresets
  );
  const presetsComplete =
    findUnloadedLaunchPreset({
      agentId,
      isAgent: true,
      worktreeId,
      settings,
      ccrPresets: sources.ccrPresets,
      projectPresets: sources.projectPresets,
      presetInventory: sources.presetInventory,
      options: undefined,
    }) === undefined;
  return success({
    accounts,
    worktreeLaunch: launchAnswer(
      describeLaunchAccount(entry, worktreeId, settled.preset),
      presetsComplete
    ),
  });
}

/** Each listed agent's model ids and names with no view (#14139), from the host's model catalog. */
export async function runAgentListModels(
  request: ViewlessActionRequest,
  project: Project,
  deps: ViewlessDeps
): Promise<ActionDispatchResult> {
  const parsed = AgentListModelsArgsSchema.safeParse(request.args);
  if (!parsed.success) return validationFailure(request.actionId, parsed.error);
  const agentId = parsed.data?.agentId;
  const registry = getEffectiveRegistry();
  if (agentId !== undefined && !Object.hasOwn(registry, agentId)) {
    return failure("VALIDATION_ERROR", unknownAgentIdMessage(agentId));
  }
  const ids = agentId !== undefined ? [agentId] : listedAgentIds(registry);
  try {
    const agents = await Promise.all(
      ids.map(async (id) => {
        const catalog = await deps.invoke<ResolvedModelCatalog | null>(
          project.id,
          CHANNELS.AGENT_CAPABILITIES_GET_RESOLVED_MODEL_LIST,
          [id]
        );
        // Projected by hand, as a view projects it: the catalog also carries
        // context windows and upgrade pointers.
        return {
          agentId: id,
          models: (catalog?.models ?? []).map((m) => ({ id: m.id, name: m.name })),
        };
      })
    );
    return success({ agents });
  } catch (err) {
    return failure("EXECUTION_ERROR", formatErrorMessage(err, "Failed to list models"));
  }
}
