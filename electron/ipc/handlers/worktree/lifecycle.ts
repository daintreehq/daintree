// eager-import-allow: reads worktree settings via store.get synchronously in the IPC handler
import { isAbsolute, resolve as resolvePath } from "path";
import type { z } from "zod";
import { CHANNELS } from "../../channels.js";
import { store } from "../../../store.js";
import { projectStore } from "../../../services/ProjectStore.js";
import { formatErrorMessage } from "../../../../shared/utils/errorMessage.js";
import type { HandlerDependencies, IpcContext } from "../../types.js";
import type { WorktreeDeletePayload } from "../../../types/index.js";
import type {
  WorktreeState,
  WorktreeListResult,
  WorktreeCreateResult,
} from "../../../../shared/types/worktree.js";
import { fileSearchService } from "../../../services/FileSearchService.js";
import { gitServiceCache } from "../../../services/GitServiceCache.js";
import { getSoundService } from "../../../services/getSoundService.js";
import type * as SoundServiceModule from "../../../services/SoundService.js";
import { defineIpcNamespace, op, opValidated } from "../../define.js";
import {
  WorktreeCreatePayloadSchema,
  WorktreeSetActivePayloadSchema,
} from "../../../schemas/ipc.js";
import { checkRateLimit, waitForBurstRateLimitSlot } from "../../utils.js";
import { validateBranchName } from "../../../../shared/utils/pathPattern.js";
import {
  WORKTREE_RATE_LIMIT_KEY,
  WORKTREE_RATE_LIMIT_INTERVAL_MS,
  WORKTREE_RATE_LIMIT_BURST,
} from "./constants.js";
import { shouldPlayUiFeedbackSound } from "../../../utils/uiFeedbackSound.js";
import { WORKTREE_PORT_REDELIVER_METHOD, type ClientEndpoint } from "../../endpoint.js";
import { AppError } from "../../../utils/errorTypes.js";
import {
  getOperationRegistry,
  normalizeOperationId,
  untrackedOperationHandle,
  type OperationHandle,
} from "../../../services/operations/index.js";

type SoundId = keyof typeof SoundServiceModule.SOUND_FILES;

// How long Retry waits for the renderer to confirm it attached the fresh port.
// The renderer invoked Retry, so its preload listener is live and the receipt
// normally lands within milliseconds; this only bounds a lost one.
const RETRY_PORT_CONFIRM_TIMEOUT_MS = 10_000;

const inFlightWorktreeCreateRequests = new Map<string, Promise<WorktreeCreateResult>>();

function playSoundFireAndForget(id: SoundId): void {
  if (!shouldPlayUiFeedbackSound(store.get("notificationSettings"))) return;
  void getSoundService()
    .then((svc) => svc.play(id))
    .catch((err) => console.error("[worktree.lifecycle] sound play failed:", err));
}

function getWorktreeCreateRequestKey(
  payload: z.output<typeof WorktreeCreatePayloadSchema>
): string {
  const absoluteRootPath = resolvePath(payload.rootPath);
  const absoluteCreatePath = isAbsolute(payload.options.path)
    ? resolvePath(payload.options.path)
    : resolvePath(payload.rootPath, payload.options.path);
  return JSON.stringify({
    rootPath: absoluteRootPath,
    path: absoluteCreatePath,
    baseBranch: payload.options.baseBranch,
    newBranch: payload.options.newBranch.trim(),
    fromRemote: payload.options.fromRemote ?? false,
    useExistingBranch: payload.options.useExistingBranch ?? false,
    // Part of the key because they change what a create DOES, not just how it
    // is described. Coalescing a `collisionPolicy: "error"` request onto a
    // concurrent `"suffix"` one would return the suffixed success the strict
    // caller asked to be refused, and differing submodule policies would become
    // first-request-wins.
    collisionPolicy: payload.options.collisionPolicy ?? "suffix",
    // A fresh-base create must not be answered by one that skipped the fetch.
    fetchBase: payload.options.fetchBase ?? false,
    submoduleInit: payload.options.submoduleInit ?? "inherit",
    // These change what gets provisioned and what the worktree's card shows, so
    // two requests differing only here are still different requests.
    provisionResource: payload.options.provisionResource ?? false,
    worktreeMode: payload.options.worktreeMode ?? "local",
    sourcePrNumber: payload.options.sourcePrNumber ?? null,
    sourcePrLinkedIssueNumber: payload.options.sourcePrLinkedIssueNumber ?? null,
  });
}

/**
 * The view on another machine a call came from, or null for a call from a
 * window here. A local window's context never reaches for its endpoint, so the
 * local paths below run exactly as they always have.
 */
function remoteViewEndpoint(ctx: IpcContext): ClientEndpoint | null {
  if (ctx.senderWindow !== null) return null;
  return ctx.endpoint?.kind === "remote-view" ? ctx.endpoint : null;
}

/**
 * Retry for a view on a remote Shell: reload the endpoint's project here (the
 * same host activation its residency ran, so the view holds the project
 * resident), connect the endpoint to the reloaded workspace host, then ask the
 * view's Shell to post it a fresh relayed port and wait for the renderer's
 * receipt, as the local path does. Any shortfall throws so the banner stays.
 */
async function retryProjectLoadForRemoteView(
  deps: HandlerDependencies,
  endpoint: ClientEndpoint
): Promise<void> {
  const worktreeService = deps.worktreeService!;
  const project = endpoint.projectId ? projectStore.getProjectById(endpoint.projectId) : null;
  if (!project) {
    throw new Error("No active project to reload");
  }
  try {
    // Loaded here: only a view on another machine takes this path.
    const { activateProjectOnHost } = await import("../../../services/ProjectSwitchService.js");
    await activateProjectOnHost(worktreeService, project, endpoint.handle);
    const host = worktreeService.getHostForProject(project.path);
    const broker = deps.worktreePortBroker;
    const connected =
      host !== undefined &&
      broker !== undefined &&
      broker.connectEndpointPort(host, endpoint.handle) &&
      (await endpoint.request(WORKTREE_PORT_REDELIVER_METHOD, null, {
        timeoutMs: RETRY_PORT_CONFIRM_TIMEOUT_MS,
      })) === true;
    if (!connected) {
      throw new Error("Reloaded the project but couldn't connect to the worktree service");
    }
  } catch (error) {
    throw new Error(formatErrorMessage(error, "Failed to load worktrees"), { cause: error });
  }
}

export function registerWorktreeLifecycleHandlers(deps: HandlerDependencies): () => void {
  const handleWorktreeGetAll = async (ctx: IpcContext): Promise<WorktreeState[]> => {
    if (!deps.worktreeService) {
      return [];
    }
    // Resolve by the sender view's immutable project id (main-owned
    // `viewToProject`, captured synchronously at dispatch) rather than the
    // window id: `windowToProject` is repointed the instant a project switch
    // starts, so a window-scoped read of the hydration prefetch can be answered
    // by a *different* project's host and return a full list of foreign
    // worktree ids that restore then trusts as authoritative (#11387; same
    // class as #11366, fixed for the file browser via getAllStatesForProjectAsync).
    // An unresolved project — a null id during the startup window before view
    // registration completes, or an unknown id — returns [], the established
    // "unknown, keep saved state" sentinel (#11234); never a throw, which would
    // only spam hydration's warn-and-fallback path.
    const senderProjectId = ctx.projectId;
    if (senderProjectId === null) {
      return [];
    }
    const project = projectStore.getProjectById(senderProjectId);
    if (!project) {
      return [];
    }
    return (await deps.worktreeService.getAllStatesForProjectAsync(
      project.path,
      senderProjectId
    )) as WorktreeState[];
  };

  /**
   * `get-all` plus the host's own "is there a repository here" verdict (#11650).
   *
   * Hydration needs both in one round trip: the list alone cannot say whether
   * an empty answer means "folder with no repository" or "host still
   * registering", and the project row's `gitBacked` column cannot either
   * (NULL there means both "real repository" and "never classified"). Every
   * unresolved case below answers `gitBacked: null` — the same "unknown, keep
   * saved state" sentinel `[]` carries — because a `false` would tell the
   * renderer to discard a real repository's worktree state during the very
   * boot race these guards exist for.
   */
  const handleWorktreeGetAllWithStatus = async (ctx: IpcContext): Promise<WorktreeListResult> => {
    const unknown: WorktreeListResult = { worktrees: [], gitBacked: null };
    if (!deps.worktreeService) {
      return unknown;
    }
    const senderProjectId = ctx.projectId;
    if (senderProjectId === null) {
      return unknown;
    }
    const project = projectStore.getProjectById(senderProjectId);
    if (!project) {
      return unknown;
    }
    const { states, gitBacked } =
      await deps.worktreeService.getAllStatesWithGitBackedForProjectAsync(
        project.path,
        senderProjectId
      );
    return { worktrees: states as WorktreeState[], gitBacked };
  };

  const handleWorktreeRefresh = async (worktreeId?: string): Promise<void> => {
    if (!deps.worktreeService) {
      return;
    }
    await deps.worktreeService.refresh(worktreeId);
  };

  const handleWorktreeSetActive = async (
    ctx: IpcContext,
    payload: z.output<typeof WorktreeSetActivePayloadSchema>
  ): Promise<void> => {
    if (!deps.worktreeService) {
      return;
    }
    await deps.worktreeService.setActiveWorktree(payload.worktreeId, ctx.senderWindow?.id, {
      silent: true,
    });
  };

  const handleWorktreeCreate = async (
    ctx: IpcContext,
    payload: z.output<typeof WorktreeCreatePayloadSchema>
  ): Promise<WorktreeCreateResult> => {
    // Semantic guard: rootPath flows into createHardenedGit at the service
    // layer and must be an absolute path. The schema enforces structure
    // (non-empty, no null bytes); absoluteness is checked here. #3742.
    if (!isAbsolute(payload.rootPath)) {
      throw new Error("rootPath must be an absolute path");
    }
    // Defense-in-depth: WorkspaceService.createWorktree also validates, but
    // throwing here surfaces a clean Error to the renderer without consuming
    // a rate-limit slot or spinning up the workspace-host round-trip for
    // obviously-invalid input. #7033.
    const branchValidation = validateBranchName(payload.options.newBranch);
    if (!branchValidation.valid) {
      throw new Error(branchValidation.error ?? "Invalid branch name");
    }
    const createKey = getWorktreeCreateRequestKey(payload);
    if (payload.opId === undefined) {
      return createCoalesced(payload, createKey, untrackedOperationHandle());
    }
    const opId = normalizeOperationId(payload.opId);
    if (opId === null) {
      throw new AppError({ code: "VALIDATION", message: "Invalid operation id" });
    }
    // Only a caller that names its operation (a remote view) is recorded: a
    // retry after a lost answer lands on the same record, and a status query
    // by id answers what became of it. An unnamed create runs as it always has.
    return getOperationRegistry().run(
      {
        opId,
        kind: "worktree-create",
        projectId: ctx.projectId,
        dedupKey: `worktree-create:${createKey}`,
        fingerprint: createKey,
      },
      (op) => createCoalesced(payload, createKey, op)
    );
  };

  const createCoalesced = (
    payload: z.output<typeof WorktreeCreatePayloadSchema>,
    createKey: string,
    op: OperationHandle
  ): Promise<WorktreeCreateResult> => {
    const existingCreate = inFlightWorktreeCreateRequests.get(createKey);
    if (existingCreate) {
      return existingCreate;
    }

    const createPromise = (async (): Promise<WorktreeCreateResult> => {
      op.progress({ fraction: null, stage: "queued", message: "Waiting to start" });
      await waitForBurstRateLimitSlot(
        WORKTREE_RATE_LIMIT_KEY,
        WORKTREE_RATE_LIMIT_INTERVAL_MS,
        WORKTREE_RATE_LIMIT_BURST
      );
      if (!deps.worktreeService) {
        throw new Error("Workspace client not initialized");
      }
      op.progress({ fraction: null, stage: "creating", message: "Creating the worktree" });
      const created = await deps.worktreeService.createWorktree(payload.rootPath, payload.options);
      const { worktreeId } = created;
      try {
        fileSearchService.invalidate(payload.options.path);
      } catch (error) {
        console.warn("[worktree.create] Failed to invalidate file search cache:", error);
      }
      try {
        deps.worktreeService?.invalidatePulseCache(worktreeId);
      } catch (error) {
        console.warn("[worktree.create] Failed to invalidate pulse cache:", error);
      }
      if (store.get("notificationSettings").uiFeedbackSoundEnabled) {
        playSoundFireAndForget("worktree-create");
      }
      return created;
    })();

    inFlightWorktreeCreateRequests.set(createKey, createPromise);
    void createPromise
      .finally(() => {
        if (inFlightWorktreeCreateRequests.get(createKey) === createPromise) {
          inFlightWorktreeCreateRequests.delete(createKey);
        }
      })
      .catch(() => {});
    return createPromise;
  };

  const handleWorktreeRestartService = async (ctx: IpcContext): Promise<void> => {
    if (!deps.worktreeService) return;
    const remote = remoteViewEndpoint(ctx);
    if (remote) {
      // A view on another machine has no window here: the workspace host to
      // restart is its own project's, which the endpoint names.
      const project = remote.projectId ? projectStore.getProjectById(remote.projectId) : null;
      const host = project ? deps.worktreeService.getHostForProject(project.path) : undefined;
      if (!host) {
        // A host that failed while first loading the project leaves none to
        // restart: start one as Retry does, so the view's one recovery works.
        await retryProjectLoadForRemoteView(deps, remote);
        return;
      }
      host.manualRestart();
      return;
    }
    const windowId = ctx.senderWindow?.id;
    if (windowId === undefined) {
      console.warn(
        "[worktree.restart-service] No sender window; cannot route manual restart to a host"
      );
      return;
    }
    deps.worktreeService.manualRestartForWindow(windowId);
  };

  // Recovery path for a project switch whose worktree load threw (#8400).
  // The switch forward-fails to the new project, so the current project is
  // already the one whose load failed — re-run loadProject for it rather than
  // re-issuing a no-op same-project switch.
  const handleWorktreeRetryProjectLoad = async (ctx: IpcContext): Promise<void> => {
    if (!deps.worktreeService) {
      throw new Error("Workspace service is not available");
    }
    const remote = remoteViewEndpoint(ctx);
    if (remote) {
      await retryProjectLoadForRemoteView(deps, remote);
      return;
    }
    const windowId = ctx.senderWindow?.id;
    if (windowId === undefined) {
      throw new Error("Couldn't identify the window to reload");
    }
    // The sender view's own project: the global current project names the
    // last-focused window's, and reloading that here would broker another
    // project's worktree port into this view.
    const project =
      ctx.projectId !== null
        ? projectStore.getProjectById(ctx.projectId)
        : projectStore.getCurrentProject();
    if (!project) {
      throw new Error("No active project to reload");
    }
    try {
      await deps.worktreeService.loadProject(project.path, windowId);

      // Re-establish the worktree MessagePort after a successful reload.
      // `loadProject()` alone reloads the host but does not re-broker the
      // port, so the renderer's worktree store never re-runs
      // `fetchInitialState()` and the sidebar stays stuck on the loading
      // skeleton even after a successful retry (#8796). Mirrors switch.ts.
      //
      // Forced, because the renderer needs its ready callbacks to run again
      // whether or not main still holds a confirmed channel, and awaited to the
      // renderer's receipt, because a posted port is not a delivered one. Any
      // shortfall throws so the error banner stays and Retry remains available,
      // rather than clearing the banner over a sidebar with no port (#12576).
      const sender = ctx.event?.sender;
      if (sender && !sender.isDestroyed()) {
        deps.worktreeService.attachDirectPort(windowId, sender);
        const host = deps.worktreeService.getHostForProject(project.path);
        const broker = deps.worktreePortBroker;
        const connected =
          host !== undefined &&
          broker !== undefined &&
          broker.brokerPort(host, sender, { force: true }) &&
          (await broker.waitForConfirmation(sender.id, RETRY_PORT_CONFIRM_TIMEOUT_MS));
        if (!connected) {
          throw new Error("Reloaded the project but couldn't connect to the worktree service");
        }
      }
    } catch (error) {
      throw new Error(formatErrorMessage(error, "Failed to load worktrees"), { cause: error });
    }
  };

  // User-triggered retry of auth-suspended fetches (#9736). Auth failures
  // suspend a repo's fetch cache indefinitely; clicking the auth-failed sync
  // badge clears the suspension and re-fetches. Silent no-op when the service
  // is absent — matches handleWorktreeRefresh (not a hard error).
  const handleWorktreeRetryAuthFetch = async (): Promise<void> => {
    deps.worktreeService?.retryAuthFetch();
  };

  const handleWorktreeDelete = async (
    ctx: IpcContext,
    payload: WorktreeDeletePayload
  ): Promise<void> => {
    checkRateLimit(CHANNELS.WORKTREE_DELETE, 10, 10_000);
    if (!deps.worktreeService) {
      throw new Error("Workspace client not initialized");
    }
    if (!payload || typeof payload !== "object") {
      throw new Error("Invalid payload");
    }
    if (typeof payload.worktreeId !== "string" || !payload.worktreeId) {
      throw new Error("Invalid worktree ID");
    }
    if (payload.force !== undefined && typeof payload.force !== "boolean") {
      throw new Error("Invalid force parameter");
    }
    if (payload.deleteBranch !== undefined && typeof payload.deleteBranch !== "boolean") {
      throw new Error("Invalid deleteBranch parameter");
    }
    const states = await deps.worktreeService.getAllStatesAsync(ctx.senderWindow?.id);
    const worktree = states.find((wt) => wt.id === payload.worktreeId);
    await deps.worktreeService.deleteWorktree(
      payload.worktreeId,
      payload.force,
      payload.deleteBranch
    );
    try {
      deps.worktreeService?.invalidatePulseCache(payload.worktreeId);
    } catch (error) {
      console.warn("[worktree.delete] Failed to invalidate pulse cache:", error);
    }
    if (worktree) {
      try {
        fileSearchService.invalidate(worktree.path);
      } catch (error) {
        console.warn("[worktree.delete] Failed to invalidate file search cache:", error);
      }
      try {
        gitServiceCache.delete(worktree.path);
      } catch (error) {
        console.warn("[worktree.delete] Failed to evict git service cache entry:", error);
      }
    }
    if (store.get("notificationSettings").uiFeedbackSoundEnabled) {
      playSoundFireAndForget("worktree-delete");
    }
    // Clean up persisted issue association
    const issueMap = store.get("worktreeIssueMap", {});
    if (issueMap[payload.worktreeId]) {
      const { [payload.worktreeId]: _, ...rest } = issueMap;
      store.set("worktreeIssueMap", rest);
    }
  };

  const namespace = defineIpcNamespace({
    name: "worktreeLifecycle",
    ops: {
      getAll: op(CHANNELS.WORKTREE_GET_ALL, handleWorktreeGetAll, { withContext: true }),
      getAllWithStatus: op(CHANNELS.WORKTREE_GET_ALL_WITH_STATUS, handleWorktreeGetAllWithStatus, {
        withContext: true,
      }),
      refresh: op(CHANNELS.WORKTREE_REFRESH, handleWorktreeRefresh),
      setActive: opValidated(
        CHANNELS.WORKTREE_SET_ACTIVE,
        WorktreeSetActivePayloadSchema,
        handleWorktreeSetActive,
        { withContext: true }
      ),
      create: opValidated(
        CHANNELS.WORKTREE_CREATE,
        WorktreeCreatePayloadSchema,
        handleWorktreeCreate,
        { withContext: true }
      ),
      restartService: op(CHANNELS.WORKTREE_RESTART_SERVICE, handleWorktreeRestartService, {
        withContext: true,
      }),
      retryProjectLoad: op(CHANNELS.WORKTREE_RETRY_PROJECT_LOAD, handleWorktreeRetryProjectLoad, {
        withContext: true,
      }),
      retryAuthFetch: op(CHANNELS.WORKTREE_RETRY_AUTH_FETCH, handleWorktreeRetryAuthFetch),
      delete: op(CHANNELS.WORKTREE_DELETE, handleWorktreeDelete, { withContext: true }),
    },
  });

  return namespace.register();
}
