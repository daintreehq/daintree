import { create, type StateCreator } from "zustand";
import type { TerminalRecipe, RecipeTerminal, RecipeTerminalType } from "@/types";
import { presetLauncherId } from "@shared/utils/agentPresetLauncher";
import { isAgentRecipeType, isPluginRecipe, promptCarriesWhenDone } from "@shared/types/project";
import { pluginManifestIdFromInstanceKey } from "@shared/types/plugin";
import type { PluginRecipeMetadataPatch } from "@shared/types/project";
import { usePanelStore } from "./panelStore";
import { exitProjectHome, getCurrentProjectId } from "./storeAccessors";
import { useToolbarPreferencesStore } from "./toolbarPreferencesStore";
import { launcherItemToolbarButtonId } from "@shared/types/toolbar";
import { recipeToolbarSourceId } from "@/utils/recipeScope";
import { preflightSpawnBatchLimit } from "./panelLimitStore";
import {
  PANEL_LIMIT_CONFIRM_EXPIRED_REASON,
  PANEL_LIMIT_DECLINED_REASON,
} from "@/services/actions/definitions/panelLimitError";
import { countPanelLimitUsage } from "./slices/panelRegistry/panelCount";
import { RecipeChangedSinceShownError, recipeApprovalDigest } from "@/utils/recipeApprovalDigest";
import { isMcpSpawnFocusSuppressed } from "./mcpSpawnFocusGuard";
import { isAssistantFocused } from "./macroFocusStore";
import {
  isDevPreviewPanel,
  isGridPanelLocation,
  isPtyPanel,
  type DevPreviewPanelData,
  type PtyPanelData,
} from "@shared/types/panel";
import {
  projectClient,
  agentSettingsClient,
  systemClient,
  globalRecipesClient,
  pluginRecipesClient,
} from "@/clients";
import { getAgentConfig, getMergedPreset } from "@/config/agents";
import { getPluginAgentRegistry, setPluginAgentRegistry } from "@shared/config/pluginAgentRegistry";
import { isBuiltInAgentId, isRetiredAgentId } from "@shared/config/agentIds";
import {
  declaredPromptModeRefusal,
  promptModeDeclinedMessage,
  type AgentConfig,
} from "@shared/config/agentRegistry";
import {
  generateAgentCommand,
  mintAssignedSessionId,
  stripConversationSelectorFlags,
  buildAgentLaunchFlags,
  resolveEffectivePresetId,
} from "@shared/types";
import {
  applyPresetBehaviorOverrides,
  mergeAgentRuntimeEnv,
  resolveAgentRuntimeSettings,
} from "@/utils/agentRuntimeSettings";
import { useCcrPresetsStore } from "@/store/ccrPresetsStore";
import { useProjectPresetsStore } from "@/store/projectPresetsStore";
import type { RecipeContext } from "@/utils/recipeVariables";
import { sanitizeTerminalName } from "@/utils/agentLaunchValidation";
import { extractSystemPromptArgs } from "@shared/utils/agentSystemPrompt";
import { buildFirstPrompt } from "@shared/utils/firstPrompt";
import { appendHandbackInstruction, mintHandbackCode } from "@shared/utils/handback";
import { resolveRecipeAgentStep } from "@/utils/recipeAgentStep";
import { getPanelKindConfig, panelKindIsProjectScoped } from "@shared/config/panelKindRegistry";
import { pluginAgentToolsProblem, recipeRunNeedsAgentTools } from "@/utils/pluginRecipeAgentTools";
import {
  pluginOnlyCopyRefusal,
  recipeTerminalsUsePluginOnlyFeatures,
  recipeUsesPluginOnlyFeatures,
} from "@/utils/pluginRecipeCopy";
import { nextDuplicateName } from "@/utils/recipeDuplicate";
import { MAX_TERMINALS_PER_RECIPE } from "@shared/utils/recipeSanitizer";
import {
  prepareRecipeImport,
  RecipeImportInvalidError,
  type RecipeFileRead,
} from "@/utils/recipeImport";
import type { ActionSource, HostApprovedRecipeRun } from "@shared/types/actions";
import type { AgentCliDetail } from "@shared/types/ipc";
import type { TerminalSpawnSource, AddPanelFocusPolicy } from "@shared/types/panel";
import { isInRepoRecipeId, safeRecipeFilename } from "@shared/utils/recipeFilename";
import { formatErrorMessage } from "@shared/utils/errorMessage";
import { envHasSettingReference } from "@shared/utils/pluginSettingReference";
import {
  hydrateInRepoRecipeUsage,
  mergeRecipes,
  stripSessionOverridesFromRecipe,
} from "@shared/utils/recipeListing";
import { deepEqualIgnoringUndefined } from "@shared/utils/layoutMerge";
import { notify } from "@/lib/notify";
import { logError } from "@/utils/logger";
import { safeFireAndForget } from "@/utils/safeFireAndForget";
import { isClientAppError } from "@/utils/clientAppError";
import { useRecipeConflictStore } from "@/store/recipeConflictStore";
import {
  getCurrentLaunchCliDetail,
  resolveAgentLaunchBaseCommand,
} from "@/utils/agentLaunchCommand";
import { isRemoteWindow, resolveHostTmpDir } from "@/hooks/useHostPlatform";
import { agentClipboardDirectory } from "@shared/types/agentSettings";

/**
 * How an `updateRecipe` call settled. `"cancelled"` is a refused in-repo write
 * the user backed out of at the conflict dialog: nothing was written and the
 * store is rolled back, but the caller's draft is still theirs to keep (#15035).
 * `"reloaded"` means they dropped it for the file's newer version instead.
 */
export type RecipeUpdateResult = "saved" | "reloaded" | "cancelled";

export interface RecipeSpawnResult {
  index: number;
  terminalId: string;
}

export interface RecipeSpawnFailure {
  index: number;
  error: string;
}

export interface RecipeSpawnResults {
  spawned: RecipeSpawnResult[];
  failed: RecipeSpawnFailure[];
}

/**
 * What a layout capture left out of the draft, so the editor can say so before
 * the person saves (#14968). `panelKinds` counts panels a recipe can't hold, by
 * kind, in the order they first appear; `cappedTerminalCount` counts the
 * capturable panels past {@link MAX_TERMINALS_PER_RECIPE}.
 */
export interface RecipeLayoutOmissions {
  panelKinds: Record<string, number>;
  cappedTerminalCount: number;
}

export interface RecipeLayoutCapture {
  terminals: RecipeTerminal[];
  omitted: RecipeLayoutOmissions;
}

export interface RecipeRunOptions {
  spawnedBy?: TerminalSpawnSource;
  focusPolicy?: AddPanelFocusPolicy;
  terminalIndices?: number[];
  /** Shared admission batch for one user-confirmed recipe operation spanning worktrees. */
  spawnBatch?: { id: string; size: number };
  /**
   * The action dispatch source that triggered this run. When `"agent"`, a
   * per-run terminal cap is applied to bound the blast radius of MCP-driven
   * recipe runs — {@link MAX_AGENT_RECIPE_TERMINALS}, unless
   * {@link hostApprovedRecipeRun} raises it to what an approver was shown.
   * Forwarded from `recipe.run`'s `ActionContext.dispatchSource`.
   */
  dispatchSource?: ActionSource;
  /**
   * The recipe run a human approved in the host confirm dialog, forwarded from
   * `ActionContext.hostApprovedRecipeRun` (#12263). When it names the recipe
   * actually resolved here, the agent cap becomes the terminal count the
   * approver was shown instead of {@link MAX_AGENT_RECIPE_TERMINALS}.
   *
   * Host-set and unspoofable at the source — `ActionService` stamps it from the
   * dispatch options, so it cannot arrive from an action's args or from a
   * `contextOverride`. Absent falls back to {@link MAX_AGENT_RECIPE_TERMINALS};
   * present but no longer covering this recipe authorizes nothing at all.
   */
  hostApprovedRecipeRun?: HostApprovedRecipeRun;
  /**
   * The recipe a host dialog showed, by id and terminal digest (#13797). When
   * set, the run refuses unless the id resolves to exactly that recipe — not a
   * shadowing winner, and not content a plugin reload swapped in since.
   */
  expectedRecipe?: { id: string; terminalsDigest: string };
  /**
   * When main gives up on the agent dispatch behind this run, forwarded from
   * `ActionContext.dispatchDeadlineAt` (#15648). Past it the caller has been
   * told the call failed, so the run starts nothing more, and a panel-limit
   * confirm it raises closes in time to say so. Absent for runs a person
   * started, which wait on the person as long as they take.
   */
  dispatchDeadlineAt?: number;
}

/**
 * The failure reason for a step an agent's run never started because the
 * dispatch behind it had already timed out (#15648).
 */
/** How long a recipe step waits on main's plugin-agent catalog before giving up on it. */
const PLUGIN_AGENT_CATALOG_WAIT_MS = 5_000;

async function readPluginAgentCatalogWithin(
  ms: number
): Promise<Record<string, AgentConfig> | null> {
  const read = window.electron?.plugin?.getAgents();
  if (!read) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export const RECIPE_DISPATCH_EXPIRED_REASON =
  "The request timed out before this terminal could start";

/** How long a panel step waits for a worktree created moments ago to reach this view. */
const WORKTREE_ARRIVAL_WAIT_MS = 5_000;

/**
 * A worktree created just before its recipe runs reaches this view over its
 * own port, after creation has already resolved. `panel.openPluginPanel` checks
 * the view's worktree list, so wait (bounded) for it to arrive rather than
 * refuse the panel while the terminals beside it start.
 */
async function waitForWorktreeInView(worktreeId: string): Promise<void> {
  const { getCurrentViewStoreOrNull } = await import("@/store/createWorktreeStore");
  const store = getCurrentViewStoreOrNull();
  if (store === null || store.getState().worktrees.has(worktreeId)) return;
  await new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      unsubscribe();
      resolve();
    };
    const timer = setTimeout(finish, WORKTREE_ARRIVAL_WAIT_MS);
    const unsubscribe = store.subscribe((state) => {
      if (state.worktrees.has(worktreeId)) finish();
    });
  });
}

/**
 * Open a recipe's `plugin-panel` step through `panel.openPluginPanel`, so it
 * gets that action's worktree, dock and reuse rules (#13797). The kind must
 * still be registered to the plugin that contributed the recipe: a stale
 * recipe never opens another plugin's panel.
 */
async function openRecipePluginPanel(
  recipe: TerminalRecipe,
  terminal: RecipeTerminal,
  worktreeId: string | undefined,
  dispatchExpired: () => boolean
): Promise<string> {
  const kind = terminal.panelKindId;
  const config = kind !== undefined ? getPanelKindConfig(kind) : undefined;
  if (
    kind === undefined ||
    config === undefined ||
    !isPluginRecipe(recipe) ||
    config.extensionId !== recipe.origin.pluginId
  ) {
    throw new Error("This plugin's panel isn't available");
  }
  const targetWorktreeId =
    worktreeId !== undefined && !panelKindIsProjectScoped(kind) ? worktreeId : undefined;
  if (targetWorktreeId !== undefined) await waitForWorktreeInView(targetWorktreeId);
  // Loaded on demand: the action layer imports half the renderer, and only a
  // plugin recipe with a panel step needs it.
  const { actionService } = await import("@/services/ActionService");
  // Both waits above can outlast the dispatch an agent is waiting on.
  if (dispatchExpired()) throw new Error(RECIPE_DISPATCH_EXPIRED_REASON);
  const result = await actionService.dispatch<{ panelId: string }>(
    "panel.openPluginPanel",
    {
      kind,
      ...(terminal.panelArgs !== undefined ? { initialArgs: terminal.panelArgs } : {}),
      ...(targetWorktreeId !== undefined ? { worktreeId: targetWorktreeId } : {}),
    },
    { source: "user" }
  );
  if (!result.ok) throw new Error(result.error.message);
  return result.result.panelId;
}

function sanitizeRecipeTerminal(terminal: RecipeTerminal): RecipeTerminal {
  const isAgent = isAgentRecipeType(terminal.type);
  const command = terminal.command?.trim() || undefined;
  const devCommand = terminal.devCommand?.trim() || undefined;
  const initialPrompt =
    typeof terminal.initialPrompt === "string"
      ? terminal.initialPrompt.replace(/\r\n/g, "\n").trimEnd() || undefined
      : undefined;
  const args = isAgent ? terminal.args?.trim() || undefined : undefined;

  return {
    ...terminal,
    command: isAgent ? undefined : command,
    initialPrompt: isAgent ? initialPrompt : undefined,
    devCommand: terminal.type === "dev-preview" ? devCommand : undefined,
    args,
    // Keep is the default and never stored; only an agent step can be armed.
    whenDone:
      isAgent && (terminal.whenDone === "background" || terminal.whenDone === "close")
        ? terminal.whenDone
        : undefined,
    // Session-scoped overrides must never leak into disk-saved recipes.
    agentModelId: undefined,
    agentLaunchFlags: undefined,
    location: undefined,
  };
}

function terminalToRecipeTerminal(terminal: PtyPanelData | DevPreviewPanelData): RecipeTerminal {
  // Map kind to RecipeTerminalType.
  // Launch-intent only: recipes encode what the terminal was launched as, not
  // what runtime detection observed. Persisting `detectedAgentId` would corrupt
  // a recipe by baking ephemeral session state into a reusable template.
  if (isDevPreviewPanel(terminal)) {
    return {
      type: "dev-preview",
      title: terminal.title || undefined,
      command: undefined,
      devCommand: terminal.devCommand,
      env: {},
      exitBehavior: terminal.exitBehavior,
      agentModelId: undefined,
      agentLaunchFlags: undefined,
      location: terminal.location === "dock" ? "dock" : undefined,
    };
  }

  const type: RecipeTerminalType = terminal.launchAgentId ?? "terminal";
  const isAgent = isAgentRecipeType(type);

  return {
    type,
    // Derived titles are runtime identity, not a name the author chose — capturing
    // one would pin it on spawn and freeze the pane out of promotion (#11872).
    title:
      (terminal.titleMode ?? "default") === "default" ? undefined : terminal.title || undefined,
    command: terminal.command || undefined,
    devCommand: undefined,
    env: {},
    exitBehavior: terminal.exitBehavior,
    agentModelId: isAgent ? terminal.agentModelId : undefined,
    agentLaunchFlags: isAgent ? terminal.agentLaunchFlags : undefined,
    location: terminal.location === "dock" ? "dock" : undefined,
  };
}

interface RecipeState {
  recipes: TerminalRecipe[];
  globalRecipes: TerminalRecipe[];
  projectRecipes: TerminalRecipe[];
  inRepoRecipes: TerminalRecipe[];
  /**
   * Plugin-contributed recipes (#11860). Owned entirely by `usePluginRecipes`
   * (pull-on-mount plus an authoritative push), NOT by {@link loadRecipes}:
   * they are project-independent, so folding them into the per-project load
   * would race a broadcast for no benefit and clear them on every switch.
   */
  pluginRecipes: TerminalRecipe[];
  isLoading: boolean;
  currentProjectId: string | null;

  /**
   * `background` marks a silent refresh of an already-loaded project (window
   * focus): it leaves `isLoading` alone and skips re-raising an unchanged
   * collision notice.
   */
  loadRecipes: (projectId: string, options?: { background?: boolean }) => Promise<void>;
  /** Replace the plugin tier wholesale from main's authoritative snapshot. */
  setPluginRecipes: (recipes: TerminalRecipe[]) => void;
  /** `true` once written, `false` when the user cancelled the picker; throws when the row is gone or the write fails. */
  exportRecipeToFile: (id: string) => Promise<boolean>;
  /**
   * Opens the file picker and checks the file the way an import would, without
   * saving anything: where it goes is still the user's choice.
   */
  readRecipeFile: () => Promise<RecipeFileRead>;
  createRecipe: (
    projectId: string | undefined,
    name: string,
    worktreeId: string | undefined,
    terminals: RecipeTerminal[],
    showInEmptyState?: boolean,
    autoAssign?: "always" | "never" | "prompt"
  ) => Promise<void>;
  /**
   * Copies the exact row with this id into a new unpinned recipe in the same
   * tier. A team recipe has no `projectId` of its own, so its copy goes to the
   * open project's repo and never to Global; with no project open it throws.
   */
  duplicateRecipe: (id: string) => Promise<void>;
  updateRecipe: (
    id: string,
    updates: Partial<Omit<TerminalRecipe, "id" | "projectId" | "createdAt">>
  ) => Promise<RecipeUpdateResult>;
  deleteRecipe: (id: string) => Promise<void>;

  getRecipesForWorktree: (worktreeId: string | undefined) => TerminalRecipe[];
  getRecipeById: (id: string) => TerminalRecipe | undefined;

  runRecipe: (
    recipeId: string,
    worktreePath: string,
    worktreeId?: string,
    context?: RecipeContext,
    options?: RecipeRunOptions
  ) => Promise<void>;

  runRecipeWithResults: (
    recipeId: string,
    worktreePath: string,
    worktreeId?: string,
    context?: RecipeContext,
    options?: RecipeRunOptions
  ) => Promise<RecipeSpawnResults>;

  saveToRepo: (recipeId: string, deleteOriginal?: boolean) => Promise<void>;

  exportRecipe: (id: string) => string | null;
  /**
   * Throws `RecipeImportInvalidError` when the JSON can't be a recipe, and
   * `RecipeImportDropsTerminalsError` when any terminal fails validation,
   * unless `allowDroppedTerminals` says the user has seen which ones and chose to
   * import the rest (#15044). Resolves to the recipe it saved.
   */
  importRecipe: (
    projectId: string | undefined,
    json: string,
    options?: { allowDroppedTerminals?: boolean }
  ) => Promise<TerminalRecipe>;

  captureRecipeFromLayout: (worktreeId: string) => RecipeLayoutCapture;
  generateRecipeFromActiveTerminals: (worktreeId: string) => RecipeTerminal[];

  reset: () => void;
}

// Re-exported from the shared module so existing renderer imports
// (`import { MAX_TERMINALS_PER_RECIPE } from "@/store/recipeStore"`) keep working
// while the in-repo load path (Electron main) shares the same constant.
export { MAX_TERMINALS_PER_RECIPE };

/**
 * Per-run terminal cap for an agent-dispatched recipe run that NO human was
 * shown (#12263).
 *
 * Every agent `recipe.run` is confirmation-gated, so the cap was never what
 * stood between an agent and a spawn — the dialog was. What the cap did was
 * shrink the offer: a five-pane recipe was previewed as "starts 3 of 5", so a
 * human clicking Approve authorized three, and the recipe meant something
 * different depending on who ran it. An approver reading every terminal the
 * dialog lists can authorize all of them, and
 * `RecipeRunOptions.hostApprovedRecipeRun` is how that approval reaches here.
 *
 * This number is what remains for a run with no such approval behind it: one
 * pre-authorized by a standing automation grant, which names a tool in Settings
 * with no arguments and no preview in front of the person who issued it. That
 * caller has shown nobody anything, so it keeps the conservative ceiling.
 */
export const MAX_AGENT_RECIPE_TERMINALS = 3;

/**
 * Whether a host approval still describes the recipe about to run (#12263).
 *
 * All three parts must hold, and the numeric one is checked rather than
 * trusted: `validIndices.length > cap` is silently false for `NaN`, so a
 * malformed count would wave the whole recipe through, and `splice(-1)` would
 * drop one terminal instead of all of them. No producer sends those today —
 * the bridge reads `recipe.terminals.length` — but this is the consumer of an
 * authority token, and #8331's rule for those is that a malformed field fails
 * safe rather than fails open.
 */
function approvalCoversRecipe(
  approval: HostApprovedRecipeRun,
  recipe: Pick<TerminalRecipe, "id" | "terminals">
): boolean {
  return (
    approval.recipeId === recipe.id &&
    Number.isSafeInteger(approval.terminalCount) &&
    approval.terminalCount >= 0 &&
    approval.terminalsDigest === recipeApprovalDigest(recipe.terminals)
  );
}

/**
 * Drop a permanently-deleted recipe's toolbar pin (#12217).
 *
 * Guarded on the pin actually existing, because the setter writes through
 * Zustand `persist` and every write ships this view's whole layout — including
 * its side arrays, which reconcile last-writer-wins. An unconditional call on
 * each delete would let a stale view overwrite a sibling's toolbar arrangement
 * while "cleaning up" a pin that was never there.
 */
function clearRecipeToolbarPin(recipe: TerminalRecipe, currentProjectId: string | null): void {
  const buttonId = launcherItemToolbarButtonId(
    "recipe",
    recipeToolbarSourceId(recipe, currentProjectId)
  );
  const toolbar = useToolbarPreferencesStore.getState();
  const { pinnedButtons, leftButtons, rightButtons } = toolbar.layout;
  const hasPin = buttonId in pinnedButtons;
  const isPositioned = leftButtons.includes(buttonId) || rightButtons.includes(buttonId);
  if (!hasPin && !isPositioned) return;
  toolbar.setLauncherItemOnToolbar(buttonId, false);
}

let loadRecipesRequestId = 0;
const lastCollisionSignatureByProject = new Map<string, string>();

function reuseIfEqual<T>(previous: T, next: T): T {
  return deepEqualIgnoringUndefined(previous, next) ? previous : next;
}

const createRecipeStore: StateCreator<RecipeState> = (set, get) => ({
  recipes: [],
  globalRecipes: [],
  projectRecipes: [],
  inRepoRecipes: [],
  pluginRecipes: [],
  isLoading: false,
  currentProjectId: null,

  setPluginRecipes: (pluginRecipes) => {
    set((state) => ({
      pluginRecipes,
      recipes: mergeRecipes(
        state.globalRecipes,
        state.projectRecipes,
        state.inRepoRecipes,
        pluginRecipes
      ),
    }));
  },

  loadRecipes: async (projectId: string, options?: { background?: boolean }) => {
    const requestId = ++loadRecipesRequestId;
    const previousProjectId = get().currentProjectId;
    const clearRecipes = previousProjectId && previousProjectId !== projectId;
    const background = options?.background === true && previousProjectId === projectId;
    if (!background) {
      set({
        isLoading: true,
        currentProjectId: projectId,
        // The plugin tier is intentionally absent from this reset: it is global,
        // owned by the plugin hook, and re-fetching it per project switch would
        // make every switch flash plugin recipes out of the list (#11860).
        ...(clearRecipes
          ? {
              recipes: mergeRecipes([], [], [], get().pluginRecipes),
              globalRecipes: [],
              projectRecipes: [],
              inRepoRecipes: [],
            }
          : {}),
      });
    }
    try {
      const [globalRecipesRaw, projectRecipesResult, inRepoRecipesRaw] = await Promise.all([
        // Degrade each source independently: a transient read failure in one
        // store (e.g. GlobalFileStore.getRecipes now rethrows non-ENOENT read
        // errors) must not clear the other two. The global read previously
        // swallowed errors itself; keep loadRecipes resilient now that it does
        // not.
        globalRecipesClient.getRecipes().catch(() => [] as TerminalRecipe[]),
        projectClient
          .getRecipes(projectId)
          .catch(() => ({ recipes: [] as TerminalRecipe[], collisions: [] })),
        projectClient.getInRepoRecipes(projectId).catch(() => [] as TerminalRecipe[]),
      ]);
      if (requestId !== loadRecipesRequestId || get().currentProjectId !== projectId) {
        return;
      }
      const globalRecipes = globalRecipesRaw.map(stripSessionOverridesFromRecipe);
      const projectRecipes = projectRecipesResult.recipes.map(stripSessionOverridesFromRecipe);
      // The canonical .daintree/recipes/*.json files intentionally omit
      // machine-local frecency (lastUsedAt/usageHistory) — it lives only in the
      // ProjectFileStore mirror (#11354). RecipeManager renders inRepoRecipes
      // directly, so hydrate those fields from the mirror; otherwise team
      // recipes read "Never used" after every reload despite being persisted.
      const inRepoRecipes = hydrateInRepoRecipeUsage(
        inRepoRecipesRaw.map(stripSessionOverridesFromRecipe),
        projectRecipes
      );
      // Focus reloads usually read back exactly what is already in memory.
      // Keep the existing array identities when the content is unchanged so
      // every `recipes` subscriber doesn't re-render for a no-op refresh.
      const prev = get();
      const nextGlobal = reuseIfEqual(prev.globalRecipes, globalRecipes);
      const nextProject = reuseIfEqual(prev.projectRecipes, projectRecipes);
      const nextInRepo = reuseIfEqual(prev.inRepoRecipes, inRepoRecipes);
      const nextRecipes = reuseIfEqual(
        prev.recipes,
        mergeRecipes(nextGlobal, nextProject, nextInRepo, prev.pluginRecipes)
      );
      if (
        nextGlobal !== prev.globalRecipes ||
        nextProject !== prev.projectRecipes ||
        nextInRepo !== prev.inRepoRecipes ||
        nextRecipes !== prev.recipes ||
        prev.isLoading
      ) {
        set({
          globalRecipes: nextGlobal,
          projectRecipes: nextProject,
          inRepoRecipes: nextInRepo,
          recipes: nextRecipes,
          isLoading: false,
        });
      }
      // A recipe couldn't be promoted to the shared repo because a different
      // recipe already owns its filename slug. Route to the inbox (low
      // priority, project-scoped supersede) instead of a console-only log:
      // it's a non-urgent, ignorable conflict whose fix (rename) lives in the
      // recipe manager, so the least-restricted surface is correct.
      const collisions = projectRecipesResult.collisions;
      const collisionSignature = JSON.stringify(collisions);
      const collisionsUnchanged =
        lastCollisionSignatureByProject.get(projectId) === collisionSignature;
      if (collisions.length > 0) {
        lastCollisionSignatureByProject.set(projectId, collisionSignature);
      } else {
        lastCollisionSignatureByProject.delete(projectId);
      }
      if (collisions.length > 0 && !(background && collisionsUnchanged)) {
        const first = collisions[0]!;
        notify({
          type: "warning",
          priority: "low",
          supersedeKey: `recipe-name-collision:${projectId}`,
          title: "Recipe name conflict",
          message:
            collisions.length > 1
              ? `${collisions.length} recipes share a filename with another recipe and couldn't be saved to the repo. Rename them to keep each one.`
              : `"${first.droppedName}" shares the filename "${first.filename}" with another recipe and couldn't be saved to the repo. Rename one to keep both.`,
          context: { eventKind: "settings" },
        });
      }
    } catch (error) {
      if (requestId !== loadRecipesRequestId || get().currentProjectId !== projectId) {
        return;
      }
      logError("Failed to load recipes", error);
      set({
        recipes: mergeRecipes([], [], [], get().pluginRecipes),
        globalRecipes: [],
        projectRecipes: [],
        inRepoRecipes: [],
        isLoading: false,
      });
    }
  },

  createRecipe: async (
    projectId,
    name,
    worktreeId,
    terminals,
    showInEmptyState = false,
    autoAssign
  ) => {
    if (terminals.length === 0) {
      throw new Error("Recipe must contain at least one terminal");
    }
    if (terminals.length > MAX_TERMINALS_PER_RECIPE) {
      throw new Error(`Recipe cannot exceed ${MAX_TERMINALS_PER_RECIPE} terminals`);
    }
    // A user-owned recipe has no plugin to own a panel step or a system
    // prompt (#13797); a copy carrying one would launch less than it shows.
    if (recipeTerminalsUsePluginOnlyFeatures(terminals)) {
      throw new Error(
        "This recipe opens a plugin's panels, sets a system prompt or names a plugin's settings, which only work in the plugin's own recipe."
      );
    }

    const isGlobal = projectId === undefined;
    const newRecipe: TerminalRecipe = {
      id: `recipe-${crypto.randomUUID()}`,
      name,
      projectId: isGlobal ? undefined : projectId,
      worktreeId: isGlobal ? undefined : worktreeId,
      terminals: terminals.map(sanitizeRecipeTerminal),
      createdAt: Date.now(),
      showInEmptyState,
      autoAssign,
      ...(isGlobal ? {} : { scope: "inrepo" as const }),
    };

    const prevGlobal = get().globalRecipes;
    const prevProject = get().projectRecipes;
    const prevInRepo = get().inRepoRecipes;
    const nextGlobal = isGlobal ? [...prevGlobal, newRecipe] : prevGlobal;
    const nextInRepo = isGlobal ? prevInRepo : [...prevInRepo, newRecipe];
    set({
      globalRecipes: nextGlobal,
      projectRecipes: prevProject,
      inRepoRecipes: nextInRepo,
      recipes: mergeRecipes(nextGlobal, prevProject, nextInRepo, get().pluginRecipes),
    });

    try {
      if (isGlobal) {
        await globalRecipesClient.addRecipe(newRecipe);
      } else {
        await projectClient.updateInRepoRecipe(projectId, newRecipe);
      }
    } catch (error) {
      logError("Failed to persist recipe", error);
      set({
        globalRecipes: prevGlobal,
        projectRecipes: prevProject,
        inRepoRecipes: prevInRepo,
        recipes: mergeRecipes(prevGlobal, prevProject, prevInRepo, get().pluginRecipes),
      });
      throw error;
    }
  },

  duplicateRecipe: async (id) => {
    // The exact row, not `getRecipeById`: copying a row badged as overridden
    // has to copy that row, not the team recipe that shadows it (#17200).
    const source = get().recipes.find((r) => r.id === id);
    if (!source) {
      throw new Error(`Recipe ${id} not found`);
    }
    // Team identity comes first: a team recipe also carries no `projectId`, so
    // passing that straight through would file its copy under Global.
    let projectId = source.projectId;
    if (isInRepoRecipeId(source)) {
      // This store keeps the id it loaded for after the view drops to no
      // project (slept from another window), so the live project has to agree.
      const loadedFor = get().currentProjectId;
      if (loadedFor === null || getCurrentProjectId() !== loadedFor) {
        throw new Error("Open a project to save a copy of a team recipe");
      }
      projectId = loadedFor;
    }
    const existingNames = new Set(get().recipes.map((r) => r.name));
    await get().createRecipe(
      projectId,
      nextDuplicateName(source.name, existingNames),
      source.worktreeId,
      source.terminals,
      false,
      source.autoAssign
    );
  },

  updateRecipe: async (id, updates) => {
    const recipes = get().recipes;
    const index = recipes.findIndex((r) => r.id === id);
    if (index === -1) {
      throw new Error(`Recipe ${id} not found`);
    }

    if (updates.terminals) {
      if (updates.terminals.length === 0) {
        throw new Error("Recipe must contain at least one terminal");
      }
      if (updates.terminals.length > MAX_TERMINALS_PER_RECIPE) {
        throw new Error(`Recipe cannot exceed ${MAX_TERMINALS_PER_RECIPE} terminals`);
      }
    }

    const recipe = recipes[index]!;

    // Provenance is resolved BEFORE the `projectId === undefined` inference
    // below. A plugin recipe also carries no projectId, so without this it
    // would read as global and its writes would land in GlobalFileStore's
    // recipes.json — creating a user-owned ghost of a recipe the plugin still
    // owns (#11860).
    if (isPluginRecipe(recipe)) {
      const patch: PluginRecipeMetadataPatch = {};
      for (const key of Object.keys(updates)) {
        // Frecency has its own atomic main-process path (`recordUse`), which
        // appends against the freshest on-disk history rather than accepting a
        // whole array a second window may already have superseded. Drop it here
        // rather than rejecting: `runRecipeWithResults` routes it directly.
        if (key === "lastUsedAt" || key === "usageHistory") continue;
        // A key present with an `undefined` value means "clear the override" —
        // `in`-style key presence, not value truthiness, is what separates that
        // from "not part of this patch".
        if (key === "showInEmptyState") {
          patch.showInEmptyState = updates.showInEmptyState ?? null;
          continue;
        }
        if (key === "autoAssign") {
          patch.autoAssign = updates.autoAssign ?? null;
          continue;
        }
        throw new Error(
          `"${recipe.name}" is provided by the ${pluginManifestIdFromInstanceKey(recipe.origin.pluginId)} plugin and can't be edited. Save it to the repo to make an editable copy.`
        );
      }
      if (Object.keys(patch).length === 0) return "saved";

      const applyPatch = (target: TerminalRecipe): TerminalRecipe => {
        const next = { ...target };
        if (patch.showInEmptyState !== undefined) {
          if (patch.showInEmptyState === null) delete next.showInEmptyState;
          else next.showInEmptyState = patch.showInEmptyState;
        }
        if (patch.autoAssign !== undefined) {
          if (patch.autoAssign === null) delete next.autoAssign;
          else next.autoAssign = patch.autoAssign;
        }
        return next;
      };

      // A preference edit is an explicit user action, so a failed one rolls back
      // and surfaces — unlike a frecency stamp, which fails silently. Only the
      // fields this edit touched, on whatever the row is by then: a push that
      // landed meanwhile (the plugin disabled, hidden, untrusted or reloaded) is
      // newer than anything captured here and must not be undone (#13796).
      const previous = get().pluginRecipes.find((r) => r.id === id);
      const revertPatch = (target: TerminalRecipe): TerminalRecipe => {
        const next = { ...target };
        if (patch.showInEmptyState !== undefined) {
          if (previous?.showInEmptyState === undefined) delete next.showInEmptyState;
          else next.showInEmptyState = previous.showInEmptyState;
        }
        if (patch.autoAssign !== undefined) {
          if (previous?.autoAssign === undefined) delete next.autoAssign;
          else next.autoAssign = previous.autoAssign;
        }
        return next;
      };

      get().setPluginRecipes(get().pluginRecipes.map((r) => (r.id === id ? applyPatch(r) : r)));
      try {
        const persisted = await pluginRecipesClient.updateMetadata(id, patch);
        get().setPluginRecipes(get().pluginRecipes.map((r) => (r.id === id ? persisted : r)));
      } catch (error) {
        get().setPluginRecipes(get().pluginRecipes.map((r) => (r.id === id ? revertPatch(r) : r)));
        logError("Failed to persist plugin recipe preference", error);
        throw error;
      }
      return "saved";
    }

    const isInRepo = isInRepoRecipeId(recipe);
    const isGlobal = !isInRepo && recipe.projectId === undefined;
    const sanitizedTerminals = updates.terminals?.map(sanitizeRecipeTerminal);
    const sanitizedUpdates = sanitizedTerminals
      ? { ...updates, terminals: sanitizedTerminals }
      : updates;

    // The id is opaque and stable — a rename no longer recomputes it, so usage
    // history and the on-disk file association survive renames (#9195).
    const updatedRecipe: TerminalRecipe = {
      ...recipe,
      shadowedBy: undefined,
      ...sanitizedUpdates,
      id,
      name: sanitizedUpdates.name ?? recipe.name,
      terminals: sanitizedTerminals ?? recipe.terminals,
    };

    const prevGlobal = get().globalRecipes;
    const prevProject = get().projectRecipes;
    const prevInRepo = get().inRepoRecipes;
    const applyUpdate = (list: TerminalRecipe[]) => {
      const idx = list.findIndex((r) => r.id === id);
      if (idx === -1) return list;
      const next = [...list];
      next[idx] = updatedRecipe;
      return next;
    };
    const nextGlobal = isGlobal ? applyUpdate(prevGlobal) : prevGlobal;
    // For in-repo recipes, the file store carries a reconciled mirror that we
    // must keep in sync — otherwise a name change leaves the old id behind in
    // projectRecipes, and `mergeRecipes` surfaces it as a duplicate row.
    const nextProject =
      isInRepo || (!isGlobal && !isInRepo) ? applyUpdate(prevProject) : prevProject;
    const nextInRepo = isInRepo ? applyUpdate(prevInRepo) : prevInRepo;
    set({
      globalRecipes: nextGlobal,
      projectRecipes: nextProject,
      inRepoRecipes: nextInRepo,
      recipes: mergeRecipes(nextGlobal, nextProject, nextInRepo, get().pluginRecipes),
    });

    try {
      if (isInRepo) {
        const metadataOnlyKeys = new Set(["lastUsedAt", "usageHistory"]);
        const updateKeys = Object.keys(updates);
        const isMetadataOnly = updateKeys.every((k) => metadataOnlyKeys.has(k));
        const projectId = get().currentProjectId;
        if (isMetadataOnly) {
          // Frecency-only edit (lastUsedAt / usageHistory). Persist it to the
          // ProjectFileStore mirror — never the canonical git-tracked
          // .daintree/recipes/*.json file (that's exactly what metadataOnlyKeys
          // keeps out) — so in-repo usage metadata survives a reload the same
          // way project and global recipes already do (#11354). Best-effort:
          // the mirror entry only exists once reconcileProjectRecipes has
          // backfilled it (after the first load), so a not-yet-reconciled
          // "recipe not found" degrades to losing this one stamp rather than
          // rolling back the optimistic update or surfacing a toast for a
          // low-stakes write. An empty patch stays a true no-op (updateKeys is
          // empty, so `every` is vacuously true — don't issue a mirror write).
          if (projectId && updateKeys.length > 0) {
            await projectClient.updateRecipe(projectId, id, sanitizedUpdates).catch((error) => {
              logError("Failed to persist in-repo recipe usage metadata", error);
            });
          }
        } else {
          if (!projectId) throw new Error("No current project");
          const previousName =
            updates.name && updates.name !== recipe.name ? recipe.name : undefined;
          await projectClient.updateInRepoRecipe(projectId, updatedRecipe, previousName);
        }
      } else if (isGlobal) {
        await globalRecipesClient.updateRecipe(id, sanitizedUpdates);
      } else {
        await projectClient.updateRecipe(recipe.projectId!, id, sanitizedUpdates);
      }
    } catch (error) {
      // Always roll back the optimistic state first so the in-memory recipes
      // match the rejected write. The conflict path then surfaces a dialog;
      // all other errors propagate so callers can show a toast.
      set({
        globalRecipes: prevGlobal,
        projectRecipes: prevProject,
        inRepoRecipes: prevInRepo,
        recipes: mergeRecipes(prevGlobal, prevProject, prevInRepo, get().pluginRecipes),
      });
      // Both refusals resolve the same way — reload from disk, or overwrite with
      // `force: true` — so they share this gate and differ only in the dialog's
      // copy. `force` is the explicit resolution the guards hold out for; it is
      // reachable only from the dialog's Overwrite button (#9186, #12261).
      const conflictReason =
        isInRepo && isClientAppError(error)
          ? error.code === "RECIPE_STALE_CONFLICT"
            ? "stale"
            : error.code === "RECIPE_FORWARD_COMPAT_CONFLICT"
              ? "forward-compat"
              : undefined
          : undefined;
      if (conflictReason) {
        const projectId = get().currentProjectId;
        const previousName = updates.name && updates.name !== recipe.name ? recipe.name : undefined;
        const resolution = await useRecipeConflictStore.getState().requestConflict({
          recipeId: id,
          recipeName: updatedRecipe.name,
          updates: sanitizedUpdates,
          previousName,
          reason: conflictReason,
          detail:
            conflictReason === "forward-compat" && isClientAppError(error)
              ? error.userMessage
              : undefined,
        });
        if (resolution === "reload" && projectId) {
          void get().loadRecipes(projectId);
          return "reloaded";
        }
        if (resolution === "overwrite" && projectId) {
          try {
            await projectClient.updateInRepoRecipe(projectId, updatedRecipe, previousName, {
              force: true,
            });
            // Re-apply the optimistic state since the rollback above wiped it
            // and the forced write succeeded.
            const refreshedInRepo = applyUpdate(get().inRepoRecipes);
            const refreshedProject = isInRepo
              ? applyUpdate(get().projectRecipes)
              : get().projectRecipes;
            set({
              inRepoRecipes: refreshedInRepo,
              projectRecipes: refreshedProject,
              recipes: mergeRecipes(
                get().globalRecipes,
                refreshedProject,
                refreshedInRepo,
                get().pluginRecipes
              ),
            });
            return "saved";
          } catch (retryError) {
            logError("Failed to overwrite recipe after conflict", retryError);
            throw retryError;
          }
        }
        // Cancel / dismissed: leave the rolled-back state in place and say so,
        // so the editor keeps the draft open for another try instead of closing
        // as if it had saved (#15035).
        return "cancelled";
      }
      logError("Failed to persist recipe update", error);
      throw error;
    }
    return "saved";
  },

  deleteRecipe: async (id) => {
    // Search merged list first, then source lists as fallback (handles shadowed recipes)
    const recipe =
      get().recipes.find((r) => r.id === id) ??
      get().projectRecipes.find((r) => r.id === id) ??
      get().globalRecipes.find((r) => r.id === id);
    if (!recipe) {
      throw new Error(`Recipe ${id} not found`);
    }
    if (isPluginRecipe(recipe)) {
      throw new Error(
        `"${recipe.name}" is provided by the ${pluginManifestIdFromInstanceKey(recipe.origin.pluginId)} plugin. Disable or uninstall the plugin to remove it.`
      );
    }

    const isInRepo = isInRepoRecipeId(recipe);
    const isGlobal = !isInRepo && recipe.projectId === undefined;
    const prevGlobal = get().globalRecipes;
    const prevProject = get().projectRecipes;
    const prevInRepo = get().inRepoRecipes;
    const nextGlobal = isGlobal ? prevGlobal.filter((r) => r.id !== id) : prevGlobal;
    // In-repo recipes also have a same-id ProjectFileStore mirror holding their
    // machine-local frecency; leaving it behind makes `mergeRecipes` render it as
    // a project-local ghost once the canonical row is gone (#11993).
    const nextProject = !isGlobal ? prevProject.filter((r) => r.id !== id) : prevProject;
    const nextInRepo = isInRepo ? prevInRepo.filter((r) => r.id !== id) : prevInRepo;
    set({
      globalRecipes: nextGlobal,
      projectRecipes: nextProject,
      inRepoRecipes: nextInRepo,
      recipes: mergeRecipes(nextGlobal, nextProject, nextInRepo, get().pluginRecipes),
    });

    try {
      if (isInRepo) {
        const projectId = get().currentProjectId;
        if (!projectId) throw new Error("No current project");
        await projectClient.deleteInRepoRecipe(projectId, recipe.name);
      } else if (isGlobal) {
        await globalRecipesClient.deleteRecipe(id);
      } else {
        await projectClient.deleteRecipe(recipe.projectId!, id);
      }
      // Only after the backend confirms, and only for a genuine delete. The
      // key and its toolbar slot would otherwise outlive the recipe forever,
      // and unlike a plugin unload (which also fires for an update) this is
      // permanent (#12217). Rolled-back deletions fall through to the catch and
      // keep the pin, which is why this sits after the await rather than beside
      // the optimistic `set` above.
      clearRecipeToolbarPin(recipe, get().currentProjectId);
    } catch (error) {
      logError("Failed to persist recipe deletion", error);
      set({
        globalRecipes: prevGlobal,
        projectRecipes: prevProject,
        inRepoRecipes: prevInRepo,
        recipes: mergeRecipes(prevGlobal, prevProject, prevInRepo, get().pluginRecipes),
      });
      throw error;
    }
  },

  saveToRepo: async (recipeId, requestedDeleteOriginal = false) => {
    const recipe = get().recipes.find((r) => r.id === recipeId);
    if (!recipe) throw new Error(`Recipe ${recipeId} not found`);
    if (isInRepoRecipeId(recipe)) throw new Error("Recipe is already in-repo");

    const currentProjectId = get().currentProjectId;
    if (!currentProjectId) throw new Error("No current project");

    // Promoting a plugin recipe is the sanctioned way to customise one: it
    // duplicates the content into a user-owned tier. `origin` is dropped so the
    // copy is genuinely user-owned, and the original is never deleted — the
    // plugin still owns it (#11860).
    const fromPlugin = isPluginRecipe(recipe);
    // A panel step, a plugin variable, a system prompt or the agent-tools
    // requirement only works inside the plugin's own recipe (#13797), and a
    // team recipe would drop them on its next read. Copying one would make a
    // recipe that quietly does less.
    if (fromPlugin && recipeUsesPluginOnlyFeatures(recipe)) {
      throw new Error(pluginOnlyCopyRefusal(recipe));
    }
    const isGlobal = !fromPlugin && recipe.projectId === undefined;
    const {
      projectId: _,
      worktreeId: _w,
      shadowedBy: _s,
      origin: _o,
      pluginVariables: _pv,
      requiresAgentTools: _rt,
      lastUsedAt: priorLastUsedAt,
      usageHistory: priorUsageHistory,
      ...rest
    } = recipe;
    // Reuse the id of an existing in-repo recipe that maps to the same on-disk
    // filename so a repeat promotion is an idempotent update rather than a
    // duplicate or an on-disk stale conflict. Compare by filename slug, not the
    // raw name, since "My Recipe"/"my recipe" share my-recipe.json. Otherwise
    // mint a fresh opaque id.
    const targetFilename = safeRecipeFilename(recipe.name);
    const existingInRepoId = get().inRepoRecipes.find(
      (r) => safeRecipeFilename(r.name) === targetFilename
    )?.id;
    const promoted: TerminalRecipe = {
      ...rest,
      // Frecency carries over for a user recipe (same recipe, new home) but not
      // for a plugin one: the copy is a NEW recipe whose usage history belongs
      // to the plugin-owned original, which keeps its own in the sidecar.
      ...(fromPlugin ? {} : { lastUsedAt: priorLastUsedAt, usageHistory: priorUsageHistory }),
      id: existingInRepoId ?? `recipe-${crypto.randomUUID()}`,
      scope: "inrepo",
    };

    // A plugin recipe's "original" lives in the plugin's manifest — there is
    // nothing here to delete, and honouring the flag would throw from
    // deleteRecipe after the in-repo write already succeeded.
    const deleteOriginal = requestedDeleteOriginal && !fromPlugin;

    const prevGlobal = get().globalRecipes;
    const prevProject = get().projectRecipes;
    const prevInRepo = get().inRepoRecipes;

    // Replacing an existing team recipe replaces its file, so its ProjectFileStore
    // mirror must follow: the merged list and the manager's Team row read the
    // mirror, and would show the old content until the next reload.
    const withPromotedMirror = (list: TerminalRecipe[]) =>
      list.map((r) =>
        r.id === promoted.id && isInRepoRecipeId(r)
          ? {
              ...promoted,
              // What reconciliation keeps from the mirror it rewrites.
              projectId: r.projectId,
              worktreeId: r.worktreeId,
              lastUsedAt: r.lastUsedAt,
              usageHistory: r.usageHistory,
            }
          : r
      );
    const nextInRepo = [...prevInRepo.filter((r) => r.id !== promoted.id), promoted];
    const nextGlobal =
      deleteOriginal && isGlobal ? prevGlobal.filter((r) => r.id !== recipeId) : prevGlobal;
    const nextProject = withPromotedMirror(
      deleteOriginal && !isGlobal ? prevProject.filter((r) => r.id !== recipeId) : prevProject
    );

    set({
      globalRecipes: nextGlobal,
      projectRecipes: nextProject,
      inRepoRecipes: nextInRepo,
      recipes: mergeRecipes(nextGlobal, nextProject, nextInRepo, get().pluginRecipes),
    });

    try {
      await projectClient.updateInRepoRecipe(currentProjectId, promoted);
    } catch (error) {
      logError("Failed to save recipe to repo", error);
      set({
        globalRecipes: prevGlobal,
        projectRecipes: prevProject,
        inRepoRecipes: prevInRepo,
        recipes: mergeRecipes(prevGlobal, prevProject, prevInRepo, get().pluginRecipes),
      });
      throw error;
    }

    if (deleteOriginal) {
      try {
        if (isGlobal) {
          await globalRecipesClient.deleteRecipe(recipeId);
        } else {
          await projectClient.deleteRecipe(recipe.projectId!, recipeId);
        }
        // The original is gone for good, so its pin goes with it — otherwise a
        // recipe the user "moved into the repo" leaves a dead key and slot
        // behind while the promoted copy, which has a different id, carries no
        // pin (#12217). Deliberately clearing rather than transferring: the
        // promoted recipe is project-scoped where the original may not have
        // been, so the two are not the same toolbar identity and silently
        // moving a pin across that boundary would be a guess.
        clearRecipeToolbarPin(recipe, get().currentProjectId);
      } catch (error) {
        // In-repo write succeeded; roll back only the delete portion
        logError("Failed to delete original recipe", error);
        set({
          globalRecipes: prevGlobal,
          projectRecipes: withPromotedMirror(prevProject),
          inRepoRecipes: nextInRepo,
          recipes: mergeRecipes(
            prevGlobal,
            withPromotedMirror(prevProject),
            nextInRepo,
            get().pluginRecipes
          ),
        });
        throw error;
      }
    }
  },

  getRecipesForWorktree: (worktreeId) => {
    const recipes = get().recipes;
    // Only return recipes for the specific worktree or project-wide recipes (undefined worktreeId)
    // No longer falling back to global recipes - all recipes now belong to a project
    return recipes.filter((r) => r.worktreeId === worktreeId || r.worktreeId === undefined);
  },

  getRecipeById: (id) => {
    const recipe = get().recipes.find((r) => r.id === id);
    if (recipe?.shadowedBy) {
      // Resolve through the merged list, not `inRepoRecipes` directly: the
      // merged entry is the ProjectFileStore mirror, which keeps the local env
      // values the git-tracked canonical copy redacts. Going straight to
      // `inRepoRecipes` would launch a shadowed row with blank env while the
      // Team row it defers to runs hydrated.
      const winner = get().inRepoRecipes.find((r) => r.name === recipe.name);
      if (!winner) return recipe;
      return get().recipes.find((r) => r.id === winner.id) ?? winner;
    }
    return recipe;
  },

  runRecipe: async (recipeId, worktreePath, worktreeId, context, options) => {
    await get().runRecipeWithResults(recipeId, worktreePath, worktreeId, context, options);
  },

  runRecipeWithResults: async (recipeId, worktreePath, worktreeId, context, options) => {
    const recipe = get().getRecipeById(recipeId);
    const expected = options?.expectedRecipe;
    // A recipe deleted under the dialog changed too: the approval covered
    // something that no longer exists.
    if (
      expected !== undefined &&
      (recipe?.id !== expected.id ||
        recipeApprovalDigest(recipe.terminals) !== expected.terminalsDigest)
    ) {
      throw new RecipeChangedSinceShownError();
    }
    if (!recipe) {
      throw new Error(`Recipe ${recipeId} not found`);
    }

    // A recipe that needs its plugin's agent tools says so rather than starting
    // agents without them (#13797). Before anything is stamped or spawned: a
    // refused run is not a use.
    const requestedIndices = options?.terminalIndices ?? recipe.terminals.map((_, i) => i);
    if (recipeRunNeedsAgentTools(recipe, requestedIndices) && isPluginRecipe(recipe)) {
      const problem = await pluginAgentToolsProblem(recipe.origin.pluginId);
      if (problem !== null) {
        return {
          spawned: [],
          failed: [...requestedIndices]
            .sort((a, b) => a - b)
            .map((index) => ({ index, error: problem.message })),
        };
      }
    }

    // getRecipeById resolves shadowed recipes to the winner, so use the resolved id
    const resolvedId = recipe.id;

    const now = Date.now();
    // Atomic in-memory append — folding the read+write into a `set` callback
    // closes over the freshest state, so two near-simultaneous runs don't both
    // read the same pre-update snapshot and drop one timestamp.
    set((state) => {
      const apply = (list: TerminalRecipe[]) =>
        list.map((r) => {
          if (r.id !== resolvedId) return r;
          return {
            ...r,
            lastUsedAt: now,
            usageHistory: [...(r.usageHistory ?? []), now].slice(-20),
          };
        });
      return {
        globalRecipes: apply(state.globalRecipes),
        projectRecipes: apply(state.projectRecipes),
        inRepoRecipes: apply(state.inRepoRecipes),
        pluginRecipes: apply(state.pluginRecipes),
        recipes: apply(state.recipes),
      };
    });
    // Persist against the RESOLVED winner — `getRecipeById` can hand back a
    // different recipe than the id asked for — and route on its provenance.
    const persistSnapshot = get().recipes.find((r) => r.id === resolvedId);
    if (persistSnapshot && isPluginRecipe(persistSnapshot)) {
      // A plugin recipe has no writable user-tier file. Send only the timestamp
      // and let main append it atomically, so two windows running the same
      // recipe can't overwrite each other with their own stale history array.
      // Best-effort: a lost frecency stamp must never fail a spawn (#11860).
      void pluginRecipesClient.recordUse(resolvedId, now).catch((error: unknown) => {
        logError("Failed to record plugin recipe usage", error);
      });
    } else if (persistSnapshot) {
      get()
        .updateRecipe(resolvedId, {
          lastUsedAt: persistSnapshot.lastUsedAt,
          usageHistory: persistSnapshot.usageHistory,
        })
        .catch((error) => {
          logError("Failed to update lastUsedAt for recipe", error);
        });
    }

    const terminalStore = usePanelStore.getState();

    const indicesToSpawn = requestedIndices;
    const spawnedBy = options?.spawnedBy;
    // Pass focusPolicy through as-is (potentially undefined). panelStore.addPanel
    // resolves undefined to "auto" — which suppresses focus only when the assistant
    // owns input — or to "preserve" when an MCP dispatch is on the stack
    // (isMcpSpawnFocusSuppressed). Defaulting to "preserve" here would silently
    // strip focus from user-initiated recipe runs (dock menu, NewWorktreeDialog,
    // WorktreeCard); MCP-initiated runs already get "preserve" via panelStore.
    const focusPolicy = options?.focusPolicy;
    // Checked before anything starts: past it, main has told the agent the
    // call failed, so a panel opened now is one nobody will ever claim (#15648).
    const dispatchDeadlineAt = options?.dispatchDeadlineAt;
    const dispatchExpired = () =>
      dispatchDeadlineAt !== undefined && Date.now() >= dispatchDeadlineAt;

    const results: RecipeSpawnResults = { spawned: [], failed: [] };

    // Split out-of-bounds indices before anything else so they're reported
    // regardless of how the limit gate or batch resolves. Must run before
    // building `terminalsToSpawn`: `recipe.terminals[i]!` would otherwise
    // pass `undefined` into the `hasAgent` check for any bad index and throw
    // on `.type`, masking the structured failure path entirely.
    const validIndices: number[] = [];
    for (const index of indicesToSpawn) {
      if (recipe.terminals[index]) {
        validIndices.push(index);
      } else {
        results.failed.push({ index, error: `Terminal index ${index} out of bounds` });
      }
    }

    // Blast-radius cap for agent-dispatched runs, sized by what a human was
    // actually shown. recipe.run's danger:"confirm" gate already requires an
    // approval for agent sources; when that approval still covers the recipe
    // resolved here, it authorizes the number of terminals it listed.
    //
    // Three outcomes, not two. No approval at all is the conservative default:
    // nobody was shown anything, so MAX_AGENT_RECIPE_TERMINALS. An approval
    // that covers this recipe grants its count. An approval that does NOT
    // grants zero — the tempting fallback to the smaller cap would be wrong,
    // because a one-terminal offer whose recipe has since been shadowed by a
    // ten-terminal winner would start three terminals nobody previewed. A
    // failed approval is evidence about THIS run, not the absence of one.
    //
    // Ordered before preflightSpawnBatchLimit so the cap bounds the batch the
    // limit gate sizes, not the other way round. That is ALL it does. This used
    // to claim a capped agent run "can never reach the confirmation-dialog
    // path", which is false: preflightSpawnBatchLimit prompts on
    // `currentCount + allowed > DEFAULT_CONFIRMATION_LIMIT`, and `currentCount`
    // is the workspace's ambient panel count, which no per-recipe cap bounds.
    // 18 panels already open plus a capped 3 is 21, and that prompts. The
    // prompt is bounded by the dispatch's own deadline instead (#15648).
    const approval = options?.hostApprovedRecipeRun;
    const approvalCovers = approval !== undefined && approvalCoversRecipe(approval, recipe);
    const agentTerminalCap = approval
      ? approvalCovers
        ? approval.terminalCount
        : 0
      : MAX_AGENT_RECIPE_TERMINALS;
    if (options?.dispatchSource === "agent" && validIndices.length > agentTerminalCap) {
      const dropped = validIndices.splice(agentTerminalCap);
      const error =
        approval && !approvalCovers
          ? "Recipe changed since it was approved"
          : "Agent recipe terminal cap reached";
      for (const index of dropped) {
        results.failed.push({ index, error });
      }
    }

    // Pre-fetch agent settings once for all agent terminals
    let agentSettings: Awaited<ReturnType<typeof agentSettingsClient.get>> | null = null;
    let clipboardDirectory: string | undefined;
    // A plugin's panel steps open first, one at a time and outside the spawn
    // batch: `panel.openPluginPanel` reuses and limit-checks against the live
    // panel list, which a batch's deferred append would leave stale (#13797).
    const panelIndices = validIndices.filter((i) => recipe.terminals[i]!.type === "plugin-panel");
    for (const index of panelIndices) {
      if (dispatchExpired()) {
        results.failed.push({ index, error: RECIPE_DISPATCH_EXPIRED_REASON });
        continue;
      }
      try {
        const panelId = await openRecipePluginPanel(
          recipe,
          recipe.terminals[index]!,
          worktreeId,
          dispatchExpired
        );
        results.spawned.push({ index, terminalId: panelId });
      } catch (error) {
        results.failed.push({ index, error: formatErrorMessage(error, "Failed to open panel") });
      }
    }
    if (panelIndices.length > 0) {
      const opened = new Set(panelIndices);
      validIndices.splice(0, validIndices.length, ...validIndices.filter((i) => !opened.has(i)));
    }

    const terminalsToSpawn = validIndices.map((i) => recipe.terminals[i]!);
    const hasAgent = terminalsToSpawn.some((t) => isAgentRecipeType(t.type));
    if (hasAgent) {
      try {
        const [settings, tmpDir] = await Promise.all([
          agentSettingsClient.get(),
          resolveHostTmpDir(() => systemClient.getTmpDir()).catch(() => ""),
        ]);
        agentSettings = settings;
        clipboardDirectory = tmpDir ? agentClipboardDirectory(tmpDir, isRemoteWindow()) : undefined;
      } catch (error) {
        logError("Failed to fetch agent settings for recipe", error);
      }
    }

    // Aggregate panel-limit gate BEFORE opening the batch. The batched path
    // defers the `panelIds` append, so per-call limit checks would all read the
    // same stale count and under-enforce the ceiling; gate the whole burst once
    // here and pass `bypassLimits` on each individual call. (#9165)
    // Read fresh: the plugin panels opened above already count toward the limit,
    // and the snapshot taken before them would let the batch overshoot it. The
    // live count also covers overlapping runs and adds still in flight, and the
    // granted slots stay reserved until this run's panels are visible (#15607).
    // The waits above spend the agent dispatch's budget too, so a run already
    // past it asks nobody anything; slots granted to one that lapsed anyway go
    // back with the release below.
    const gate = dispatchExpired()
      ? null
      : await preflightSpawnBatchLimit(
          () => countPanelLimitUsage(usePanelStore.getState()),
          validIndices.length,
          {
            source: { kind: "recipe", name: recipe.name },
            worktreeId,
            deadlineAt: dispatchDeadlineAt,
          }
        );
    const grant = gate?.grant ?? null;
    const lapsed = gate === null || (gate.allowed > 0 && dispatchExpired());
    const allowed = lapsed ? 0 : (gate?.allowed ?? 0);
    const refusal = lapsed
      ? RECIPE_DISPATCH_EXPIRED_REASON
      : gate?.expired
        ? PANEL_LIMIT_CONFIRM_EXPIRED_REASON
        : gate?.declined
          ? PANEL_LIMIT_DECLINED_REASON
          : "Panel limit reached";
    const spawnIndices = validIndices.slice(0, allowed);
    for (const index of validIndices.slice(allowed)) {
      results.failed.push({ index, error: refusal });
    }

    // Capture focus intent synchronously before the batch. The batched
    // `addPanel` path suppresses the per-panel focus mutation (it would defeat
    // the single commit), so focus is restored once after flush. Mirror
    // panelStore.addPanel's gates so a recipe run can't steal focus from the
    // assistant or an in-flight MCP dispatch.
    const suppressFocus =
      focusPolicy === "preserve" || isMcpSpawnFocusSuppressed() || isAssistantFocused();

    // Open one batch for the whole burst: each `addPanel` commits its
    // `panelsById` entry immediately but defers the `panelIds` append, so N
    // panels trigger a single grid reflow at flush instead of N. Skip opening
    // the batch when nothing will spawn (hard limit hit or all indices invalid)
    // so `isHydrationBatchActive()` never briefly flips for unrelated work. (#9165)
    const batchToken = spawnIndices.length > 0 ? terminalStore.beginSpawnBatch() : null;
    const ptySpawnCount = spawnIndices.filter(
      (index) => recipe.terminals[index]?.type !== "dev-preview"
    ).length;
    // Where main resolves a plugin step's references to its plugin's settings
    // (#18546). Only a recipe out of the plugin registry names one: in any
    // other, a reference is text its file wrote.
    const settingsRecipe = ({ env }: RecipeTerminal) =>
      isPluginRecipe(recipe) && env !== undefined && envHasSettingReference(env)
        ? {
            settingsRecipe: { recipeId: recipe.id, envNames: Object.keys(env) },
          }
        : {};
    const requestedSpawnBatch = options?.spawnBatch;
    const launchCliDetails = new Map<string, Promise<AgentCliDetail | undefined>>();
    // Read once per run, by prompted steps for agents this view hasn't
    // mirrored. `null` when the read failed or outlasted its budget: main
    // waits for its catalog with no deadline of its own.
    let pluginAgentCatalog: Promise<Record<string, AgentConfig> | null> | undefined;
    let mirrorBeforeCatalog: ReturnType<typeof getPluginAgentRegistry> | undefined;
    const readPluginAgentCatalog = () => {
      mirrorBeforeCatalog ??= getPluginAgentRegistry();
      return (pluginAgentCatalog ??= readPluginAgentCatalogWithin(PLUGIN_AGENT_CATALOG_WAIT_MS));
    };
    const spawnBatch =
      requestedSpawnBatch &&
      requestedSpawnBatch.size >= ptySpawnCount &&
      requestedSpawnBatch.size > 1
        ? {
            spawnBatchId: requestedSpawnBatch.id,
            spawnBatchSize: requestedSpawnBatch.size,
          }
        : ptySpawnCount > 1
          ? { spawnBatchId: crypto.randomUUID(), spawnBatchSize: ptySpawnCount }
          : {};
    // Claimed right before each `addPanel`, after any await the step makes, so
    // the slot is counted under the panel's own id from the moment it can land.
    const claimPanelId = (kind: "terminal" | "dev-preview"): string => {
      const id = `${kind}-${crypto.randomUUID()}`;
      grant?.claim(id);
      return id;
    };
    try {
      const settled = await Promise.allSettled(
        spawnIndices.map(async (index) => {
          const terminal = recipe.terminals[index]!;

          if (terminal.type === "dev-preview") {
            return terminalStore.addPanel({
              kind: "dev-preview",
              requestedId: claimPanelId("dev-preview"),
              title: terminal.title || "Dev server",
              cwd: worktreePath,
              worktreeId: worktreeId,
              devCommand: terminal.devCommand?.trim() || undefined,
              env: terminal.env,
              exitBehavior: terminal.exitBehavior,
              spawnedBy,
              focusPolicy,
              bypassLimits: true,
            });
          }

          // A recipe that names its panes owns those names: pin them as
          // "custom" so agent detection can't rewrite them on promotion or
          // demote them on exit. Recipes are how a fleet gets launched and
          // role titles (TEAMLEAD, DEV1...) are how its panes are told apart,
          // so losing them defeats the point of naming (#11872). Mirrors the
          // caller-name pin `agent.launch` has had since #10439.
          //
          // Sanitizing drives the predicate only — `title:` still passes the
          // raw string so the pane matches what the recipe editor shows. The
          // recipe sanitizer keeps titles verbatim (unlike command/args), so
          // a whitespace- or C0/DEL-only title would pass plain truthiness;
          // `sanitizeTerminalName` returns "" for those, leaving them
          // unpinned and eligible for the derived title as before. Derived
          // per terminal, never hoisted above the map: one pane's title must
          // not decide another's pin (#10794).
          const titlePin = sanitizeTerminalName(terminal.title ?? "")
            ? { titleMode: "custom" as const }
            : {};

          if (isAgentRecipeType(terminal.type)) {
            const agentId = terminal.type as string;
            // A hand-edited recipe can still name a retired built-in. Fail this
            // terminal alone rather than spawn a command for an agent that's
            // gone. An unregistered plugin agent carries on: the renderer's
            // registry may simply not have hydrated yet.
            if (isRetiredAgentId(agentId)) {
              throw new Error(
                `'${agentId}' isn't an agent any more, so this terminal can't launch.`
              );
            }
            let launchCliDetail = launchCliDetails.get(agentId);
            if (!launchCliDetail) {
              launchCliDetail = getCurrentLaunchCliDetail(agentId, true);
              launchCliDetails.set(agentId, launchCliDetail);
            }
            const cliDetail = await launchCliDetail;
            // That wait can outlast the dispatch an agent is waiting on.
            if (dispatchExpired()) throw new Error(RECIPE_DISPATCH_EXPIRED_REASON);
            const entry = agentSettings?.agents?.[agentId] ?? {};
            const resolvedPresetId = resolveEffectivePresetId(entry, worktreeId);
            // The picked preset may be one its plugin ships, which an agent this
            // view hasn't mirrored yet can't say. Main's answer becomes the
            // mirror, unless a broadcast heard meanwhile is newer, so the launch
            // is built from the whole declaration (#18545).
            let shippedPresetsUnread = false;
            if (resolvedPresetId && !getAgentConfig(agentId)) {
              const catalog = await readPluginAgentCatalog();
              if (dispatchExpired()) throw new Error(RECIPE_DISPATCH_EXPIRED_REASON);
              if (catalog && getPluginAgentRegistry() === mirrorBeforeCatalog) {
                setPluginAgentRegistry(catalog);
              }
              shippedPresetsUnread =
                !getAgentConfig(agentId) && (catalog === null || Object.hasOwn(catalog, agentId));
            }
            // Read after those waits, so the command and a preset its plugin
            // ships come from one registration.
            const agentConfig = getAgentConfig(agentId);
            const baseCommand = resolveAgentLaunchBaseCommand(
              agentConfig?.command ?? "",
              cliDetail
            );
            const resolvedContext: RecipeContext = { ...context, worktreePath };
            const step = resolveRecipeAgentStep(recipe, terminal, agentId, resolvedContext);
            if (!step.ok) throw new Error(step.reason);
            const { initialPrompt } = step;
            // A recipe launches interactively (#18536). An agent this view has
            // mirrored is checked as the builder will read it. One it hasn't
            // yet would reach the builder as positional, so main says how it
            // takes a prompt; a read that never answers can't vouch for any.
            if (initialPrompt?.trim()) {
              let declined: string | undefined;
              if (agentConfig || isBuiltInAgentId(agentId)) {
                declined = promptModeDeclinedMessage(agentId, { prompt: initialPrompt });
              } else {
                const catalog = await readPluginAgentCatalog();
                if (dispatchExpired()) throw new Error(RECIPE_DISPATCH_EXPIRED_REASON);
                if (catalog === null) {
                  throw new Error(
                    `Couldn't read how agent '${agentId}' takes a first prompt, so this step wasn't launched. Run the recipe again, or remove the step's prompt.`
                  );
                }
                declined = declaredPromptModeRefusal(
                  agentId,
                  { prompt: initialPrompt },
                  catalog[agentId]?.initialPromptForm
                );
              }
              if (declined) throw new Error(declined);
            }
            const systemPromptArgs =
              step.systemPromptArgs.length > 0
                ? step.systemPromptArgs
                : extractSystemPromptArgs(terminal.agentLaunchFlags, agentId);
            const globalSkipPermissions = agentSettings?.globalSkipPermissions ?? false;

            // Resolve the selected preset to parity with manual launches
            // (useAgentLauncher): the worktree-scoped pick wins over the
            // agent-level default, and the preset's args/env/behavioral
            // overrides must fold into the spawn. Without this, recipe
            // launches silently ignored the chosen preset (#10722).
            const ccrPresets = useCcrPresetsStore.getState().ccrPresetsByAgent[agentId];
            const projectPresets = useProjectPresetsStore.getState().presetsByAgent[agentId];
            const resolution = resolveAgentRuntimeSettings({
              agentId,
              presetId: resolvedPresetId,
              entry,
              ccrPresets,
              projectPresets,
            });
            if (!resolution.preset && shippedPresetsUnread) {
              throw new Error(
                `Couldn't read the presets agent '${agentId}' comes with, so this step wasn't launched without the one you picked. Run the recipe again.`
              );
            }
            let preset = resolution.preset;
            let effectiveEntry = resolution.effectiveEntry;
            // Stale worktree-scoped preset: fall back to the agent-level
            // default if it still resolves. Unlike useAgentLauncher we never
            // clear the vanished slot here — recipe launches must not mutate
            // persisted agent settings (the recipe path deliberately avoids
            // useAgentSettingsStore).
            const scopedId =
              worktreeId && entry.worktreePresets ? entry.worktreePresets[worktreeId] : undefined;
            if (
              !resolution.preset &&
              scopedId &&
              scopedId === resolvedPresetId &&
              entry.presetId &&
              entry.presetId !== scopedId
            ) {
              const fallbackPreset = getMergedPreset(
                agentId,
                entry.presetId,
                entry.customPresets,
                ccrPresets,
                projectPresets
              );
              if (fallbackPreset) {
                preset = fallbackPreset;
                effectiveEntry = applyPresetBehaviorOverrides(entry, fallbackPreset);
              }
            }

            // Layer env: global env (base) < preset env < recipe-defined env.
            // The recipe's own `terminal.env` is caller-supplied and must win.
            const baseEnv = mergeAgentRuntimeEnv(entry, preset);
            const finalEnv =
              baseEnv || terminal.env ? { ...baseEnv, ...terminal.env } : terminal.env;

            // A step's When done (#16172) is armed on this launch alone, its
            // prompt the request a fresh code answers. A step that launches
            // with no prompt, or a slash command, has no request to answer;
            // its pane is armed from the menu like any other.
            const whenDone =
              promptCarriesWhenDone(initialPrompt) &&
              (terminal.whenDone === "background" || terminal.whenDone === "close")
                ? terminal.whenDone
                : undefined;
            const handbackCode = whenDone !== undefined ? mintHandbackCode() : undefined;
            // What this launch's command will carry. The builder tokenises the
            // recipe args exactly as the launch command does (#15637).
            const launchFlags = buildAgentLaunchFlags(effectiveEntry, agentId, {
              modelId: terminal.agentModelId,
              presetArgs: preset?.args,
              recipeArgs: terminal.args,
              globalSkipPermissions,
            });
            // Persist the process-level launch flags so restart/resume/continue
            // reproduce the same configuration. Without this the panel arrives
            // with `agentLaunchFlags: undefined` and the restart slice silently
            // regenerates the command from current settings, dropping
            // `--dangerously-skip-permissions` and the recipe's args (#9650).
            // Preserve flags an in-memory recipe already carries; for disk
            // recipes the field is stripped (undefined), so compute from live
            // settings (mirroring useAgentLauncher).
            const agentLaunchFlags = terminal.agentLaunchFlags ?? [
              ...launchFlags,
              // Last, where the launch command puts it, so restart replays it.
              ...step.systemPromptArgs,
            ];
            // One id per pane (#16470): a recipe often runs the same agent twice
            // in one worktree, where "latest in this directory" can't tell them
            // apart after an abrupt end. Not for a launch whose own args pick the
            // conversation: Claude refuses `--session-id` beside `--continue`.
            const assignedSessionId =
              stripConversationSelectorFlags(launchFlags, agentId).length === launchFlags.length
                ? mintAssignedSessionId(agentId)
                : undefined;
            const command = generateAgentCommand(baseCommand, effectiveEntry, agentId, {
              initialPrompt:
                handbackCode !== undefined && initialPrompt
                  ? appendHandbackInstruction(initialPrompt, handbackCode, "run")
                  : initialPrompt,
              clipboardDirectory,
              modelId: terminal.agentModelId,
              // An in-memory recipe's captured flags can carry a standing
              // instruction; apply it to this launch as well (#12431).
              systemPromptArgs,
              recipeArgs: terminal.args?.trim() || undefined,
              presetArgs: preset?.args,
              globalSkipPermissions,
              sessionId: assignedSessionId,
            });
            // Only a first turn the command actually sends is recorded (#14592).
            const firstPrompt = initialPrompt
              ? buildFirstPrompt(step.promptAsWritten, "launch", Date.now())
              : undefined;
            return terminalStore.addPanel({
              kind: "terminal",
              requestedId: claimPanelId("terminal"),
              launchAgentId: agentId,
              command,
              title: terminal.title,
              ...titlePin,
              cwd: worktreePath,
              worktreeId: worktreeId,
              agentLaunchFlags,
              agentModelId: terminal.agentModelId,
              agentPresetId: preset?.id,
              agentPresetColor: preset?.color,
              agentLauncherPresetId: presetLauncherId(preset),
              ...(assignedSessionId && { agentSessionId: assignedSessionId }),
              env: finalEnv,
              ...settingsRecipe(terminal),
              exitBehavior: terminal.exitBehavior,
              ...(firstPrompt && { launchPrompt: firstPrompt }),
              ...(handbackCode !== undefined &&
                whenDone !== undefined && { handbackCode, whenDone }),
              spawnedBy,
              focusPolicy,
              bypassLimits: true,
              // Main holds the launch to the plugin's tools too: the check
              // above reads access, not whether the tools reach the agent
              // (#14096).
              ...(recipe.requiresAgentTools === true && isPluginRecipe(recipe)
                ? { requiredPluginTools: [recipe.origin.pluginId] }
                : {}),
              ...spawnBatch,
            });
          }

          return terminalStore.addPanel({
            kind: "terminal",
            requestedId: claimPanelId("terminal"),
            title: terminal.title,
            ...titlePin,
            cwd: worktreePath,
            command: terminal.command?.trim() || "",
            worktreeId: worktreeId,
            env: terminal.env,
            ...settingsRecipe(terminal),
            exitBehavior: terminal.exitBehavior,
            spawnedBy,
            focusPolicy,
            bypassLimits: true,
            ...spawnBatch,
          });
        })
      );

      settled.forEach((outcome, i) => {
        const index = spawnIndices[i]!;
        if (outcome.status === "fulfilled") {
          if (outcome.value) {
            results.spawned.push({ index, terminalId: outcome.value });
          } else {
            results.failed.push({ index, error: "Panel limit reached" });
          }
        } else {
          const message = formatErrorMessage(outcome.reason, "Failed to spawn terminal");
          logError(`Failed to spawn terminal for recipe ${recipeId}`, outcome.reason);
          results.failed.push({ index, error: message });
        }
      });
    } finally {
      // Always flush so the batch can never be left open (a no-op for a `null`
      // token when a concurrent run already owns the active batch). Release
      // after it: this run's panels count from `panelIds`, or from the batch
      // that still holds them, and slots never claimed go back to the pool.
      try {
        terminalStore.flushSpawnBatch(batchToken);
      } finally {
        grant?.release();
      }
    }

    // Keep the index-ordered contract callers rely on; parallel settle order
    // and the limit/out-of-bounds prepends would otherwise scramble it.
    results.spawned.sort((a, b) => a.index - b.index);
    results.failed.sort((a, b) => a.index - b.index);

    // Restore the per-panel focus the batch suppressed: focus the last spawned
    // grid panel, matching the prior serial behaviour (last `addPanel` won).
    if (!suppressFocus && results.spawned.length > 0) {
      const focusId = results.spawned[results.spawned.length - 1]!.terminalId;
      // The batch suppressed addPanel's maximize exit along with its focus set,
      // so apply it here too — the agents the user just launched have to be
      // visible, not stranded behind a fullscreen cell (#11060). Read the panel
      // back fresh (`terminalStore` is a pre-spawn snapshot) and require it to
      // still be a live grid panel: it can be removed during addPanel's async
      // tail, and a missing panel must not drop the user out of fullscreen.
      const committed = usePanelStore.getState().panelsById[focusId];
      if (committed !== undefined && committed.location !== "dock") {
        terminalStore.exitMaximize();
        if (isGridPanelLocation(committed.location)) exitProjectHome();
      }
      terminalStore.setFocused(focusId);
    }

    // Record this run in the durable history (#9949). Fire-and-forget AFTER the
    // spawn batch has flushed (above) so the IPC write can't interleave with the
    // deferred `panelIds` commit (#9345); a thrown IPC error must never fail the
    // run, so we `void` + `.catch`. Pane titles are snapshotted from the live
    // registry so the record stays legible after a terminal closes.
    const panelsForTitles = usePanelStore.getState().panelsById;
    safeFireAndForget(
      window.electron.runHistory.append({
        kind: "recipe",
        recipeId: resolvedId,
        recipeName: recipe.name,
        worktreeId,
        worktreeName: context?.branchName,
        totalTerminals: recipe.terminals.length,
        durationMs: Date.now() - now,
        spawned: results.spawned.map((s) => ({
          index: s.index,
          terminalId: s.terminalId,
          title: panelsForTitles[s.terminalId]?.title,
        })),
        failed: results.failed,
      }),
      { context: "Failed to record recipe run history" }
    );

    return results;
  },

  // The exact row, never `getRecipeById`: that follows a shadowed local recipe to
  // the team recipe so a run launches the winner, but an export of the row the
  // user picked has to be that row (#17200).
  exportRecipe: (id) => {
    const recipe = get().recipes.find((r) => r.id === id);
    if (!recipe) {
      return null;
    }
    // Export without projectId, shadowedBy, or origin — the first two are
    // assigned/derived on import, and re-importing a plugin recipe must produce
    // a plain user-owned copy rather than a forged plugin recipe (#11860).
    const {
      projectId: _projectId,
      shadowedBy: _shadowedBy,
      origin: _origin,
      ...exportableRecipe
    } = recipe;
    return JSON.stringify(exportableRecipe, null, 2);
  },

  exportRecipeToFile: async (id) => {
    const recipe = get().recipes.find((r) => r.id === id);
    if (!recipe) throw new Error(`Recipe ${id} not found`);
    const { projectId: _p, shadowedBy: _s, origin: _o, ...exportable } = recipe;
    const json = JSON.stringify(exportable, null, 2);
    return projectClient.exportRecipeToFile(recipe.name, json);
  },

  readRecipeFile: async () => {
    const file = await projectClient.importRecipeFromFile();
    if (file === null) return { status: "cancelled" };
    const { fileName, json } = file;
    if (!json.trim()) {
      return {
        status: "refused",
        fileName,
        json,
        error: new RecipeImportInvalidError(
          "This file is empty",
          "There's no recipe in it to import."
        ),
      };
    }
    try {
      return { status: "ready", fileName, json, recipe: prepareRecipeImport(json).preview };
    } catch (error) {
      return { status: "refused", fileName, json, error };
    }
  },

  importRecipe: async (projectId, json, options) => {
    const { recipe, preview } = prepareRecipeImport(json, options);

    const isGlobal = projectId === undefined;
    const recipeName = preview.name;
    const importedRecipe: TerminalRecipe = {
      id: `recipe-${crypto.randomUUID()}`,
      name: recipeName,
      projectId: isGlobal ? undefined : projectId,
      worktreeId: isGlobal
        ? undefined
        : typeof recipe.worktreeId === "string"
          ? recipe.worktreeId
          : undefined,
      terminals: preview.terminals,
      createdAt: Date.now(),
      showInEmptyState:
        typeof recipe.showInEmptyState === "boolean" ? recipe.showInEmptyState : false,
      ...(isGlobal ? {} : { scope: "inrepo" as const }),
    };

    const prevGlobal = get().globalRecipes;
    const prevProject = get().projectRecipes;
    const prevInRepo = get().inRepoRecipes;
    const nextGlobal = isGlobal ? [...prevGlobal, importedRecipe] : prevGlobal;
    const nextInRepo = isGlobal ? prevInRepo : [...prevInRepo, importedRecipe];
    set({
      globalRecipes: nextGlobal,
      projectRecipes: prevProject,
      inRepoRecipes: nextInRepo,
      recipes: mergeRecipes(nextGlobal, prevProject, nextInRepo, get().pluginRecipes),
    });

    try {
      if (isGlobal) {
        await globalRecipesClient.addRecipe(importedRecipe);
      } else {
        await projectClient.updateInRepoRecipe(projectId, importedRecipe);
      }
    } catch (_error) {
      logError("Failed to persist imported recipe", _error);
      set({
        globalRecipes: prevGlobal,
        projectRecipes: prevProject,
        inRepoRecipes: prevInRepo,
        recipes: mergeRecipes(prevGlobal, prevProject, prevInRepo, get().pluginRecipes),
      });
      throw _error;
    }
    return importedRecipe;
  },

  captureRecipeFromLayout: (worktreeId) => {
    const terminalStore = usePanelStore.getState();
    const terminals: RecipeTerminal[] = [];
    // A Map, so a kind named like an Object.prototype key counts like any other.
    const panelKinds = new Map<string, number>();
    let cappedTerminalCount = 0;

    // Only panels a recipe can hold count toward the cap: a browser ahead of a
    // terminal must not spend the terminal's slot (#14968).
    for (const id of terminalStore.panelIds) {
      const panel = terminalStore.panelsById[id];
      if (!panel || panel.location === "trash" || panel.worktreeId !== worktreeId) continue;
      if (!isPtyPanel(panel) && !isDevPreviewPanel(panel)) {
        const kind = panel.kind ?? "terminal";
        panelKinds.set(kind, (panelKinds.get(kind) ?? 0) + 1);
        continue;
      }
      if (terminals.length >= MAX_TERMINALS_PER_RECIPE) {
        cappedTerminalCount++;
        continue;
      }
      terminals.push(terminalToRecipeTerminal(panel));
    }

    return {
      terminals,
      omitted: { panelKinds: Object.fromEntries(panelKinds), cappedTerminalCount },
    };
  },

  generateRecipeFromActiveTerminals: (worktreeId) =>
    get().captureRecipeFromLayout(worktreeId).terminals,

  reset: () => {
    lastCollisionSignatureByProject.clear();
    set({
      recipes: [],
      globalRecipes: [],
      projectRecipes: [],
      inRepoRecipes: [],
      pluginRecipes: [],
      isLoading: false,
      currentProjectId: null,
    });
  },
});

export const useRecipeStore = create<RecipeState>()(createRecipeStore);
