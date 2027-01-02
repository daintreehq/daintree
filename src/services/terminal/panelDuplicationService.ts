import type { AddPanelOptions } from "@/store/slices/panelRegistry/types";
import { presetLauncherId } from "@shared/utils/agentPresetLauncher";
import {
  isPtyPanel,
  isBrowserPanel,
  isDevPreviewPanel,
  type PanelInstance,
  type PanelKind,
} from "@shared/types/panel";
import type { TabGroupLocation } from "@/types";
import {
  commandNamesSession,
  generateAgentCommand,
  mintAssignedSessionId,
  stripAssignedSessionIdArgs,
  stripConversationSelectorArgs,
} from "@shared/types";
import { getAgentConfig, isRegisteredAgent, sanitizeAgentEnv } from "@/config/agents";
import { agentSettingsClient, systemClient } from "@/clients";
import { useCcrPresetsStore } from "@/store/ccrPresetsStore";
import { useProjectPresetsStore } from "@/store/projectPresetsStore";
import { getWorktreePathIndex } from "@/store/storeAccessors";
import { classifyLaunchRootAlignment } from "@/utils/worktreeAlignment";
import { extractSystemPromptArgs } from "@shared/utils/agentSystemPrompt";
import { carriedPaneAccount, keepPaneAccount, paneAccountEnv } from "@shared/utils/agentAccounts";
import { carriedRecipeEnv } from "@shared/utils/pluginSettingReference";
import {
  appendCallerLaunchFlagsToCommand,
  splitCallerLaunchFlags,
} from "@shared/utils/callerLaunchFlags";
import {
  buildAgentLaunchFlagsForRuntimeSettings,
  resolveAgentRuntimeSettings,
} from "@/utils/agentRuntimeSettings";
import { isRemoteWindow, resolveHostTmpDir } from "@/hooks/useHostPlatform";
import { agentClipboardDirectory } from "@shared/types/agentSettings";
import {
  rebaseToCurrentAgentLaunch,
  resolveCurrentAgentLaunchBaseCommand,
} from "@/utils/agentLaunchCommand";

/**
 * Ownership rung for a duplicated panel's title. A duplicate keeps an
 * explicitly-named title pinned (otherwise agent detection immediately
 * rewrites "X (copy)" back to the registry name), but demotes `"user"` to
 * `"custom"` — the human named the source panel, not the copy, so automation
 * may still rename it and the task title still composes.
 */
function duplicateTitleMode(
  panel: import("@shared/types/panel").PtyPanelData
): import("@shared/types/panel").PanelTitleMode | undefined {
  const mode = panel.titleMode ?? "default";
  return mode === "default" ? undefined : "custom";
}

export interface ResolvedCommand {
  command: string | undefined;
  env: Record<string, string> | undefined;
  agentAccountId?: string;
  agentLaunchFlags: string[] | undefined;
  /** The caller's verbatim tail of `agentLaunchFlags` (#13046), when known. */
  callerLaunchFlags: string[] | undefined;
  /** Resolved preset, or undefined if the saved presetId is stale/deleted. */
  preset: import("@/config/agents").AgentPreset | undefined;
  /** True when the caller requested a preset but it no longer resolves. */
  presetWasStale: boolean;
  /**
   * Session id minted for the duplicate (#11782), when its agent accepts one at
   * launch. Always a NEW id — never the source pane's, which still belongs to
   * the conversation being copied from.
   */
  agentSessionId: string | undefined;
  /**
   * The source's stored command runs again, so its launch prompt is handed to
   * the copy too (#14592). False when the command was rebuilt from settings,
   * which never carries one.
   */
  replaysSourceCommand: boolean;
}

/**
 * The source's launch record for a pane that runs its stored command, which
 * carries the launch prompt; a prompt sent after launch never rides it (#14592).
 */
function replayedLaunchPrompt(
  panel: import("@shared/types/panel").PtyPanelData,
  at?: number
): import("@shared/types/panel").TerminalFirstPrompt | undefined {
  if (panel.firstPrompt?.via !== "launch") return undefined;
  return at === undefined ? panel.firstPrompt : { ...panel.firstPrompt, at };
}

/**
 * Generate the startup command for a panel being duplicated.
 * For agent panels, re-generates the command from current settings and
 * merges globalEnv + preset env the same way useAgentLauncher does (global
 * first, preset overrides). For all others, copies the existing command.
 */
async function resolveCommandForPanel(panel: PanelInstance): Promise<ResolvedCommand> {
  if (isPtyPanel(panel) && panel.launchAgentId && isRegisteredAgent(panel.launchAgentId)) {
    const agentConfig = getAgentConfig(panel.launchAgentId);
    if (agentConfig) {
      try {
        const [agentSettings, tmpDir] = await Promise.all([
          agentSettingsClient.get(),
          resolveHostTmpDir(() => systemClient.getTmpDir()).catch(() => ""),
        ]);
        const entry = agentSettings?.agents?.[panel.launchAgentId] ?? {};
        const ccrPresets = useCcrPresetsStore.getState().ccrPresetsByAgent[panel.launchAgentId];
        const projectPresets =
          useProjectPresetsStore.getState().presetsByAgent[panel.launchAgentId];
        const runtimeSettings = resolveAgentRuntimeSettings({
          agentId: panel.launchAgentId,
          presetId: panel.agentPresetId,
          entry,
          ccrPresets,
          projectPresets,
        });
        const { preset, effectiveEntry } = runtimeSettings;
        // The copy's command is built from what resolved, so it names no preset
        // it lacks, even one whose plugin unloaded during the read (#18545).
        const presetWasStale = !!panel.agentPresetId && !preset;
        const globalSkipPermissions = agentSettings?.globalSkipPermissions ?? false;
        const clipboardDirectory = tmpDir
          ? agentClipboardDirectory(tmpDir, isRemoteWindow())
          : undefined;
        // A duplicate is a NEW conversation, so it mints its own id (#11782).
        // Inheriting the source pane's would aim both panes at one conversation
        // and the CLI would reject the second launch outright.
        const agentSessionId = mintAssignedSessionId(panel.launchAgentId);
        // Settings rebuild everything else; the source pane's standing
        // instruction and verbatim flags came from its launch caller, so carry
        // them across (#12431, #13046).
        const { base, caller } = splitCallerLaunchFlags(
          panel.agentLaunchFlags,
          panel.callerLaunchFlags
        );
        const systemPromptArgs = extractSystemPromptArgs(base, panel.launchAgentId);
        const generatedCommand = generateAgentCommand(
          (await resolveCurrentAgentLaunchBaseCommand(panel.launchAgentId)) ?? agentConfig.command,
          effectiveEntry,
          panel.launchAgentId,
          {
            interactive: true,
            clipboardDirectory,
            modelId: panel.agentModelId,
            systemPromptArgs,
            presetArgs: preset?.args,
            globalSkipPermissions,
            sessionId: agentSessionId,
          }
        );
        const command = appendCallerLaunchFlagsToCommand(generatedCommand, caller);
        const baseLaunchFlags = buildAgentLaunchFlagsForRuntimeSettings(
          effectiveEntry,
          panel.launchAgentId,
          preset,
          {
            modelId: panel.agentModelId,
            systemPromptArgs,
            globalSkipPermissions,
          }
        );
        // The copy runs on the source pane's account, not whichever is the
        // default now (#16040).
        const accountEnv = paneAccountEnv(panel.launchAgentId, panel);
        return {
          command,
          env: keepPaneAccount(runtimeSettings.env, panel.launchAgentId, panel),
          agentAccountId: accountEnv ? panel.agentAccountId : undefined,
          agentLaunchFlags: [...baseLaunchFlags, ...caller],
          callerLaunchFlags: caller.length > 0 ? caller : undefined,
          preset,
          presetWasStale,
          agentSessionId,
          replaysSourceCommand: false,
        };
      } catch (error) {
        console.warn(
          `Failed to get agent settings for ${panel.launchAgentId}, using existing command:`,
          error
        );
        // Settings couldn't be read, but the source's account is on the pane
        // itself: the copy doesn't fall back to the default login (#16040).
        const accountEnv = paneAccountEnv(panel.launchAgentId, panel);
        // Reusing the source's command verbatim would open its conversation
        // too, through an assigned id (#11782) or the resume command a restore
        // stored (#16470), so strip that back off and let this copy launch as
        // the fresh conversation it is, with the copy a launch starts now
        // (#16399). One that can't be stripped is refused.
        const copied = stripConversationSelectorArgs(
          panel.command ?? agentConfig.command,
          panel.launchAgentId
        );
        return {
          agentAccountId: accountEnv ? panel.agentAccountId : undefined,
          command: commandNamesSession(copied, panel.agentSessionId)
            ? undefined
            : await rebaseToCurrentAgentLaunch(copied, panel.launchAgentId),
          env: accountEnv,
          agentLaunchFlags: panel.agentLaunchFlags,
          callerLaunchFlags: panel.callerLaunchFlags,
          preset: undefined,
          presetWasStale: false,
          agentSessionId: undefined,
          replaysSourceCommand: panel.command !== undefined,
        };
      }
    }
  }
  // Only an agent no longer registered gets here with one: its plugin has gone,
  // and the shape of its id flag with it, so the id can't be taken back off the
  // command. Leaving the command out refuses the copy, which would otherwise
  // open the same conversation as its source (#16470).
  const holdsSourceSession =
    isPtyPanel(panel) &&
    !!panel.launchAgentId &&
    !!panel.command &&
    commandNamesSession(panel.command, panel.agentSessionId);
  return {
    command: isPtyPanel(panel) && !holdsSourceSession ? panel.command : undefined,
    // The source's command is replayed, preset arguments and all, so its
    // environment goes with it (#18545).
    env: isPtyPanel(panel) && panel.agentPresetId ? sanitizeAgentEnv(panel.env) : undefined,
    agentLaunchFlags: isPtyPanel(panel) ? panel.agentLaunchFlags : undefined,
    callerLaunchFlags: isPtyPanel(panel) ? panel.callerLaunchFlags : undefined,
    preset: undefined,
    presetWasStale: false,
    agentSessionId: undefined,
    replaysSourceCommand: isPtyPanel(panel) && !holdsSourceSession && panel.command !== undefined,
  };
}

function buildBrowserOptions(panel: import("@shared/types/panel").BrowserPanelData) {
  return {
    browserUrl: panel.browserUrl,
    browserConsoleOpen: panel.browserConsoleOpen,
  };
}

function buildDevPreviewOptions(panel: import("@shared/types/panel").DevPreviewPanelData) {
  return {
    devCommand: panel.devCommand,
    browserUrl: panel.browserUrl,
    devPreviewConsoleOpen: panel.devPreviewConsoleOpen,
  };
}

/**
 * Kinds whose `cwd` is a real process launch directory. Browser panels carry a
 * placeholder empty string and review panels carry no `cwd` at all, so neither
 * has a launch root to resolve. Not `panelKindHasPty`: a dev preview spawns its
 * server through `DevPreviewSessionService` rather than the panel's own PTY, so
 * that flag is false for it while its `cwd` is still a real spawn directory.
 */
const LAUNCH_ROOT_KINDS: ReadonlySet<PanelKind> = new Set(["terminal", "dev-preview"]);

export function panelKindHasLaunchRoot(kind: PanelKind | undefined): boolean {
  return kind !== undefined && LAUNCH_ROOT_KINDS.has(kind);
}

/**
 * Working directory for a panel that inherits its worktree rather than choosing
 * one. A duplicate is a brand new process, so it belongs in the worktree it is
 * filed under — not the directory the source process kept after a cross-worktree
 * drag left `cwd` and `worktreeId` pointing at different worktrees (#11854). A
 * restart is a new process too, and follows the same rule (#14954).
 *
 * Only a launch root that provably belongs to a DIFFERENT worktree is rerooted,
 * because that is the one state a drag can produce. Everything else is kept:
 * a subdirectory of the filed worktree is a deliberate choice, and so is a path
 * under no worktree at all (a scratch directory from `UpdateCwdDialog`, another
 * drive on Windows) — a drag moves between worktrees, so it cannot have produced
 * that path. Only an empty launch root adopts the filed worktree by default,
 * having nothing to preserve. `classifyLaunchRootAlignment` decides this
 * segment-aware, surviving nested worktrees and separator differences that
 * `startsWith` would get wrong.
 *
 * The bias is deliberate: failing to reroot leaves today's behavior, while
 * rerooting a directory the user chose silently discards it.
 *
 * Takes the filing id and the inherited fallback together so no branch can
 * resolve one without the other. Soft-degrades to the inherited `cwd` when the
 * panel has no worktree, no view store is mounted, or the id no longer resolves:
 * the id is inherited rather than asserted by a caller, so a stale one must not
 * fail the launch (#11655).
 */
export function resolveInheritedPanelCwd(panel: { cwd?: string; worktreeId?: string }): string {
  const fallback = panel.cwd || "";
  if (!panel.worktreeId) return fallback;

  const index = getWorktreePathIndex();
  const filedPath = index?.get(panel.worktreeId);
  if (!index || !filedPath) return fallback;

  const worktrees = Array.from(index, ([id, path]) => ({ id, path }));
  const alignment = classifyLaunchRootAlignment(fallback, worktrees, panel.worktreeId);
  if (alignment === "launch-root-mismatch") return filedPath;
  return fallback || filedPath;
}

/**
 * Build a synchronous snapshot of a panel's config for last-closed fallback.
 * Copies the same fields as buildPanelDuplicateOptions but preserves the
 * existing command verbatim (no async agent command regeneration).
 * Does not include location — callers inject it at use time.
 *
 * Keeps `cwd` verbatim rather than resolving it against `worktreeId` the way
 * `buildPanelDuplicateOptions` does. This snapshot is stored and reopened much
 * later, so resolving here would freeze one answer and destroy the fallback the
 * late resolve needs: if the filed worktree is deleted between trash and reopen,
 * a baked-in path points at the deleted worktree while the untouched `cwd` still
 * points somewhere real. `terminal.duplicate` resolves at reopen instead (#11854).
 *
 * Called synchronously from `trashPanel` / `trashPanelGroup` — must not throw.
 * Returns `null` for broken agent-running terminals (missing `command` or
 * `agentId`). Callers should treat `null` as "don't overwrite lastClosedConfig" —
 * silently dropping agent identity (the #5211 bare-shell bug) is worse than no
 * snapshot.
 */
export function buildPanelSnapshotOptions(panel: PanelInstance): AddPanelOptions | null {
  const kind = panel.kind;

  if (isPtyPanel(panel) && panel.launchAgentId && kind === "terminal") {
    if (!panel.command) {
      return null;
    }
    // Reopening runs the stored command again, launch prompt included (#14592).
    const firstPrompt = replayedLaunchPrompt(panel);
    return {
      kind: "terminal",
      launchAgentId: panel.launchAgentId,
      // Reopening starts a new conversation, so the assigning flag must not
      // ride along — it is one-shot and the relaunch would be rejected
      // outright (#11782).
      command: stripAssignedSessionIdArgs(panel.command, panel.launchAgentId),
      title: panel.title,
      // Reopen-last restores the same terminal — the ownership rung carries
      // verbatim so a renamed title stays pinned across close/reopen.
      titleMode: panel.titleMode,
      ...(panel.displayEmoji && { displayEmoji: panel.displayEmoji }),
      cwd: panel.cwd || "",
      worktreeId: panel.worktreeId,
      exitBehavior: panel.exitBehavior,
      isInputLocked: panel.isInputLocked,
      agentModelId: panel.agentModelId,
      agentPresetId: panel.agentPresetId,
      agentPresetColor: panel.agentPresetColor,
      originalPresetId: panel.originalPresetId,
      agentLauncherPresetId: panel.agentLauncherPresetId,
      isUsingFallback: panel.isUsingFallback,
      fallbackChainIndex: panel.fallbackChainIndex,
      agentLaunchFlags: panel.agentLaunchFlags ? [...panel.agentLaunchFlags] : undefined,
      callerLaunchFlags: panel.callerLaunchFlags ? [...panel.callerLaunchFlags] : undefined,
      ...carriedRecipeEnv(panel),
      // Reopened on the account it ran on, not whichever is the default then (#18598).
      ...carriedPaneAccount(panel.launchAgentId, panel, carriedRecipeEnv(panel)?.env),
      // A reopened recipe agent is still held to its plugin's tools (#14096).
      requiredPluginTools: panel.requiredPluginTools ? [...panel.requiredPluginTools] : undefined,
      ...(firstPrompt && { launchPrompt: firstPrompt }),
    };
  }

  if (isBrowserPanel(panel)) {
    return {
      kind: "browser",
      cwd: "",
      worktreeId: panel.worktreeId,
      ...buildBrowserOptions(panel),
    };
  }

  if (isDevPreviewPanel(panel)) {
    return {
      kind: "dev-preview",
      cwd: panel.cwd || "",
      worktreeId: panel.worktreeId,
      exitBehavior: panel.exitBehavior,
      ...buildDevPreviewOptions(panel),
    };
  }

  if (kind === "review") {
    return {
      kind: "review",
      worktreeId: panel.worktreeId,
    };
  }

  if (isPtyPanel(panel)) {
    return {
      kind: "terminal",
      launchAgentId: panel.launchAgentId,
      title: panel.title,
      titleMode: panel.titleMode,
      ...(panel.displayEmoji && { displayEmoji: panel.displayEmoji }),
      cwd: panel.cwd || "",
      worktreeId: panel.worktreeId,
      exitBehavior: panel.exitBehavior,
      isInputLocked: panel.isInputLocked,
      agentModelId: panel.agentModelId,
      agentPresetId: panel.agentPresetId,
      agentPresetColor: panel.agentPresetColor,
      agentLauncherPresetId: panel.agentLauncherPresetId,
      agentLaunchFlags: panel.agentLaunchFlags ? [...panel.agentLaunchFlags] : undefined,
      callerLaunchFlags: panel.callerLaunchFlags ? [...panel.callerLaunchFlags] : undefined,
      ...carriedRecipeEnv(panel),
      requiredPluginTools: panel.requiredPluginTools ? [...panel.requiredPluginTools] : undefined,
      // Same one-shot rule as the agent branch above (#11782).
      command: panel.command
        ? stripAssignedSessionIdArgs(panel.command, panel.launchAgentId)
        : panel.command,
    };
  }

  return null;
}

/**
 * Kinds `buildPanelDuplicateOptions` can actually duplicate. Gates the
 * "Duplicate panel as new tab" affordance so kinds without a duplicate
 * recipe (file panels, plugin panels) never show a dead button.
 */
export function canDuplicatePanelKind(kind: PanelKind | undefined): boolean {
  switch (kind ?? "terminal") {
    case "terminal":
    case "browser":
    case "dev-preview":
    case "review":
      return true;
    default:
      return false;
  }
}

/**
 * Build the full AddPanelOptions needed to duplicate a panel.
 * Callers pass the target location since it may differ from the source.
 * Target location must be "grid" or "dock" (not "trash").
 *
 * Throws when an agent panel cannot be duplicated because its `command` or
 * `agentId` is unresolvable — callers already wrap this in try/catch.
 */
export async function buildPanelDuplicateOptions(
  sourcePanel: PanelInstance,
  targetLocation: TabGroupLocation
): Promise<AddPanelOptions> {
  const kind = sourcePanel.kind;
  const {
    command,
    env,
    agentAccountId,
    agentLaunchFlags,
    callerLaunchFlags,
    preset,
    presetWasStale,
    agentSessionId,
    replaysSourceCommand,
  } = await resolveCommandForPanel(sourcePanel);
  // The copy runs on the plugin recipe's env, not the preset's alone (#18546).
  const recipeEnv = isPtyPanel(sourcePanel) ? carriedRecipeEnv(sourcePanel) : undefined;

  if (isPtyPanel(sourcePanel) && sourcePanel.launchAgentId && kind === "terminal") {
    if (!command) {
      throw new Error(`Cannot duplicate agent terminal: command is missing`);
    }
    // When the saved preset no longer resolves (deleted custom preset, CCR
    // route removed from config), null out the preset-derived fields so the
    // duplicate doesn't lie about its identity — blue "Claude (Pro)" title
    // with default env is the split-brain the review flagged.
    const agentConfig = getAgentConfig(sourcePanel.launchAgentId);
    const fallbackTitle = agentConfig?.name ?? sourcePanel.title;
    const agentPresetId = presetWasStale ? undefined : sourcePanel.agentPresetId;
    const agentPresetColor = presetWasStale
      ? undefined
      : (preset?.color ?? sourcePanel.agentPresetColor);
    const title = presetWasStale ? fallbackTitle : sourcePanel.title;
    const launchPrompt = replayedLaunchPrompt(sourcePanel, Date.now());
    return {
      kind: "terminal",
      launchAgentId: sourcePanel.launchAgentId,
      command,
      title,
      // Keep explicit names pinned on the copy — without this, detection
      // rewrites "X (copy)" back to the registry name moments after spawn.
      titleMode: presetWasStale ? undefined : duplicateTitleMode(sourcePanel),
      ...(sourcePanel.displayEmoji && { displayEmoji: sourcePanel.displayEmoji }),
      cwd: resolveInheritedPanelCwd(sourcePanel),
      worktreeId: sourcePanel.worktreeId,
      location: targetLocation,
      exitBehavior: sourcePanel.exitBehavior,
      isInputLocked: sourcePanel.isInputLocked,
      agentModelId: sourcePanel.agentModelId,
      agentPresetId,
      agentPresetColor,
      // The source's, so a copy is refused rather than run plain once it's gone (#18595).
      agentLauncherPresetId: sourcePanel.agentLauncherPresetId ?? presetLauncherId(preset),
      agentLaunchFlags,
      callerLaunchFlags,
      agentSessionId,
      env,
      ...(recipeEnv && { ...recipeEnv, env: { ...env, ...recipeEnv.env } }),
      agentAccountId,
      requiredPluginTools: sourcePanel.requiredPluginTools
        ? [...sourcePanel.requiredPluginTools]
        : undefined,
      ...(replaysSourceCommand && launchPrompt && { launchPrompt }),
    };
  }

  if (isBrowserPanel(sourcePanel)) {
    return {
      kind: "browser",
      cwd: "",
      worktreeId: sourcePanel.worktreeId,
      location: targetLocation,
      ...buildBrowserOptions(sourcePanel),
    };
  }

  if (isDevPreviewPanel(sourcePanel)) {
    return {
      kind: "dev-preview",
      cwd: resolveInheritedPanelCwd(sourcePanel),
      worktreeId: sourcePanel.worktreeId,
      location: targetLocation,
      exitBehavior: sourcePanel.exitBehavior,
      ...buildDevPreviewOptions(sourcePanel),
    };
  }

  if (kind === "review") {
    return {
      kind: "review",
      worktreeId: sourcePanel.worktreeId,
      location: targetLocation,
    };
  }

  if (isPtyPanel(sourcePanel)) {
    // A pane saved with no kind gets here too, and a refused copy of an agent
    // must not come back as a bare shell wearing that agent's identity.
    if (sourcePanel.launchAgentId && !command) {
      throw new Error(`Cannot duplicate agent terminal: command is missing`);
    }
    return {
      kind: "terminal",
      launchAgentId: sourcePanel.launchAgentId,
      cwd: resolveInheritedPanelCwd(sourcePanel),
      title: sourcePanel.title,
      titleMode: duplicateTitleMode(sourcePanel),
      ...(sourcePanel.displayEmoji && { displayEmoji: sourcePanel.displayEmoji }),
      worktreeId: sourcePanel.worktreeId,
      location: targetLocation,
      exitBehavior: sourcePanel.exitBehavior,
      isInputLocked: sourcePanel.isInputLocked,
      agentModelId: sourcePanel.agentModelId,
      agentPresetId: sourcePanel.agentPresetId,
      agentPresetColor: sourcePanel.agentPresetColor,
      agentLauncherPresetId: sourcePanel.agentLauncherPresetId,
      agentLaunchFlags: sourcePanel.agentLaunchFlags,
      callerLaunchFlags: sourcePanel.callerLaunchFlags,
      requiredPluginTools: sourcePanel.requiredPluginTools
        ? [...sourcePanel.requiredPluginTools]
        : undefined,
      env,
      ...recipeEnv,
      command,
    };
  }

  throw new Error(`Cannot duplicate panel of kind "${kind}"`);
}
