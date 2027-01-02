/**
 * Terminal snapshot handlers - getSerializedState, getInfo.
 */

import { z } from "zod";
import { CHANNELS } from "../../channels.js";
import type { HandlerDependencies, IpcContext } from "../../types.js";
import { TerminalReplayHistoryPayloadSchema } from "../../../schemas/index.js";
import { logDebug, logInfo, logWarn } from "../../../utils/logger.js";
import { isAssistantTerminalRecord } from "../../../services/assistantTerminal.js";
import {
  buildTerminalInventory,
  consumeTerminalInventoryPrefetch,
} from "../../../services/terminalInventoryPrefetch.js";
import { locateTerminal } from "../../../services/terminalLocation.js";
import { markPerformance } from "../../../utils/performance.js";
import { PERF_MARKS } from "../../../../shared/perf/marks.js";
import { getProjectIdFromSenderUrl } from "../../senderIdentity.js";
import { defineIpcNamespace, op, opValidated } from "../../define.js";
import { formatErrorMessage } from "../../../../shared/utils/errorMessage.js";
import {
  isHostThrowawayTerminalId,
  isHostThrowawayWorkspaceId,
} from "../../../../shared/config/hostThrowaway.js";
import { isHostSignInTerminalId } from "../../../../shared/config/terminalScreenPersistence.js";
import type {
  SerializeReadOptions,
  SerializedTerminalSnapshot,
} from "../../../../shared/types/terminal.js";
import { SEMANTIC_SEARCH_TERMINAL_IDS_MAX } from "../../../../shared/types/ipc/terminal.js";

type ValidatedReplayHistoryPayload = z.output<typeof TerminalReplayHistoryPayloadSchema>;

/**
 * The workspace a reconnect request speaks for, resolved from the sender alone.
 *
 * `ctx.projectId` — the webContents→project registry, which spans every window
 * — is authoritative once the view is bound. But reconnect runs during cold-boot
 * hydration, and the startup-restore renderer issues it while `registerInitialView`
 * may not have bound the view yet: main dispatches `loadURL` without awaiting it,
 * then yields several times (PATH refresh, PTY readiness, store init) before
 * binding, and the renderer mounts and hydrates inside that gap. `?projectId=`
 * on that renderer's URL is the only sender-local identity there, and it is the
 * same fallback `app:boot` already resolves hydration's own workspace id through,
 * so the two agree by construction rather than by timing.
 *
 * Registry first: a bound view must never be overridden by a stale query string.
 *
 * Must be called before the first `await` — the context is a snapshot of the
 * sender at invoke time, and re-resolving after a PTY round-trip would race the
 * very binding this works around.
 */
function resolveSenderWorkspaceId(ctx: IpcContext): string | null {
  return ctx.projectId ?? (ctx.event && getProjectIdFromSenderUrl(ctx.event.sender));
}

/**
 * Mark a live snapshot answered to a remote view: this host forwards stream
 * offsets on its terminal stream, so the view's Shell may keep the snapshot's
 * continuation (#13916). The pty client's own object is never written to.
 */
function vouchForStreamOffsets(
  snapshot: SerializedTerminalSnapshot | null
): SerializedTerminalSnapshot | null {
  if (snapshot?.continuation?.streamOffset === undefined) return snapshot;
  return { ...snapshot, remoteStreamOffsets: true };
}

/**
 * Whether a host-wide terminal listing shows this terminal: never a dev
 * preview, never a host's throwaway run (#14445), which only the Shell
 * session that launched it reads, and never an agent CLI's sign-in (#18196),
 * which only its dialog reads.
 */
function isListedTerminal(terminal: { id: string; kind?: string; projectId?: string }): boolean {
  return (
    terminal.kind !== "dev-preview" &&
    !isHostThrowawayWorkspaceId(terminal.projectId) &&
    !isHostSignInTerminalId(terminal.id)
  );
}

export function registerTerminalSnapshotHandlers(deps: HandlerDependencies): () => void {
  const { ptyClient } = deps;
  if (!ptyClient) {
    return () => {};
  }

  const handleTerminalGetSerializedState = async (
    ctx: IpcContext,
    terminalId: string,
    options?: SerializeReadOptions
  ): Promise<SerializedTerminalSnapshot | null> => {
    try {
      if (typeof terminalId !== "string" || !terminalId) {
        throw new Error("Invalid terminal ID: must be a non-empty string");
      }
      // A sign-in's screen is read only by the dialog that started it (#18196).
      if (isHostSignInTerminalId(terminalId)) return null;

      const historyMark = options?.historyMark;
      const readOptions: SerializeReadOptions = {};
      if (historyMark !== undefined) {
        // History rows repaint no view, so they claim nothing either, and a
        // malformed token reads nothing rather than a whole snapshot.
        if (!Number.isSafeInteger(historyMark) || historyMark < 0) return null;
        readOptions.historyMark = historyMark;
      } else {
        const tailRows = options?.tailRows;
        if (typeof tailRows === "number" && Number.isFinite(tailRows) && tailRows >= 0) {
          readOptions.tailRows = Math.floor(tailRows);
          // Only a screen-only read leaves exactly the history a mark describes.
          if (readOptions.tailRows === 0 && options?.markHistory === true) {
            readOptions.markHistory = true;
          }
        }
        // A view on another machine reads this host's stream over its own link,
        // which the host's cached-view bookkeeping doesn't cover.
        if (ctx.endpoint?.kind !== "remote-view" && options?.forView === true) {
          readOptions.forView = true;
        }
      }
      const serializedState = await ptyClient.getSerializedStateAsync(
        terminalId,
        Object.keys(readOptions).length > 0 ? readOptions : undefined
      );

      if (process.env.DAINTREE_VERBOSE) {
        logDebug(
          `terminal:getSerializedState(${terminalId}): ${serializedState ? `${serializedState.data.length} bytes @ ${serializedState.cols}x${serializedState.rows}` : "null"}`
        );
      }
      return ctx.endpoint?.kind === "remote-view"
        ? vouchForStreamOffsets(serializedState)
        : serializedState;
    } catch (error) {
      const errorMessage = formatErrorMessage(error, "Failed to get serialized terminal state");
      throw new Error(`Failed to get serialized terminal state: ${errorMessage}`);
    }
  };

  const handleTerminalGetSerializedStates = async (
    ctx: IpcContext,
    terminalIds: string[]
  ): Promise<Record<string, SerializedTerminalSnapshot | null>> => {
    if (!Array.isArray(terminalIds)) {
      throw new Error("Invalid terminal IDs: must be an array");
    }

    if (terminalIds.length > 256) {
      throw new Error("Invalid terminal IDs: maximum 256 IDs allowed");
    }

    const normalizedIds = Array.from(
      new Set(
        terminalIds.map((id) => {
          if (typeof id !== "string" || !id.trim()) {
            throw new Error("Invalid terminal ID in batch payload");
          }
          return id;
        })
      )
    );

    const remote = ctx.endpoint?.kind === "remote-view";
    const results = await Promise.all(
      normalizedIds.map(async (terminalId) => {
        if (isHostSignInTerminalId(terminalId)) return [terminalId, null] as const;
        try {
          const serializedState = await ptyClient.getSerializedStateAsync(terminalId);
          return [
            terminalId,
            remote ? vouchForStreamOffsets(serializedState) : serializedState,
          ] as const;
        } catch (error) {
          logWarn(`terminal:getSerializedStates(${terminalId}) failed`, { error });
          return [terminalId, null] as const;
        }
      })
    );

    return Object.fromEntries(results);
  };

  const handleTerminalGetInfo = async (
    id: string
  ): Promise<import("../../../../shared/types/ipc.js").TerminalInfoPayload> => {
    try {
      if (typeof id !== "string" || !id) {
        throw new Error("Invalid terminal ID: must be a non-empty string");
      }

      const terminalInfo = await ptyClient.getTerminalInfo(id);

      if (!terminalInfo) {
        throw new Error(`Terminal ${id} not found`);
      }

      return terminalInfo;
    } catch (error) {
      const errorMessage = formatErrorMessage(error, "Failed to get terminal info");
      throw new Error(`Failed to get terminal info: ${errorMessage}`);
    }
  };

  const handleTerminalLocate = async (
    id: string
  ): Promise<import("../../../../shared/types/ipc.js").TerminalLocation> => {
    if (typeof id !== "string" || !id) {
      throw new Error("Invalid terminal ID: must be a non-empty string");
    }
    return locateTerminal(ptyClient, id);
  };

  const handleTerminalGetSharedBuffers = async (): Promise<{
    visualBuffers: SharedArrayBuffer[];
    signalBuffer: SharedArrayBuffer | null;
  }> => {
    try {
      return ptyClient.getSharedBuffers();
    } catch (error) {
      logWarn("Failed to get shared buffers", { error });
      return { visualBuffers: [], signalBuffer: null };
    }
  };

  const handleTerminalReplayHistory = async ({
    terminalId,
    maxLines,
  }: ValidatedReplayHistoryPayload) => {
    try {
      const replayed = await ptyClient.replayHistoryAsync(terminalId, maxLines);

      logInfo(`terminal:replayHistory(${terminalId}): replayed ${replayed} lines`);
      return { replayed };
    } catch (error) {
      const errorMessage = formatErrorMessage(error, "Failed to replay terminal history");
      throw new Error(`Failed to replay terminal history: ${errorMessage}`);
    }
  };

  const handleTerminalGetForProject = async (
    projectId: string
  ): Promise<import("../../../../shared/types/ipc.js").BackendTerminalInfo[]> => {
    try {
      if (typeof projectId !== "string" || !projectId) {
        throw new Error("Invalid project ID: must be a non-empty string");
      }

      // A cold switch starts this fetch the moment it reaches main; serving
      // the in-flight result here keeps the pty-host round trip off the
      // hydration critical path. A rejected prefetch falls back to a live one.
      const prefetched = consumeTerminalInventoryPrefetch(projectId);
      if (prefetched) {
        try {
          const terminals = await prefetched;
          markPerformance(PERF_MARKS.TERMINAL_INVENTORY_PREFETCH, { projectId, hit: true });
          return terminals;
        } catch {
          // fall through to a live fetch
        }
      }
      markPerformance(PERF_MARKS.TERMINAL_INVENTORY_PREFETCH, { projectId, hit: false });
      return await buildTerminalInventory(ptyClient, projectId);
    } catch (error) {
      const errorMessage = formatErrorMessage(error, "Failed to get terminals for project");
      throw new Error(`Failed to get terminals for project: ${errorMessage}`);
    }
  };

  const handleTerminalGetAvailable = async (): Promise<
    import("../../../../shared/types/ipc.js").BackendTerminalInfo[]
  > => {
    try {
      const terminals = await ptyClient.getAvailableTerminalsAsync();

      const sanitized = terminals
        .filter((t) => isListedTerminal(t))
        .map((t) => ({
          id: t.id,
          projectId: t.projectId,
          kind: t.kind,

          launchAgentId: t.launchAgentId,
          title: t.title,
          cwd: t.cwd,
          worktreeId: t.worktreeId,
          agentState: t.agentState,
          waitingReason: t.waitingReason,
          approvalKind: t.approvalKind,
          lastStateChange: t.lastStateChange,
          spawnedAt: t.spawnedAt,
          isTrashed: t.isTrashed,
          trashExpiresAt: t.trashExpiresAt,
          activityTier: t.activityTier,
          hasPty: t.hasPty,
          agentSessionId: t.agentSessionId,
          agentLaunchFlags: t.agentLaunchFlags,
          agentModelId: t.agentModelId,
          agentPresetId: t.agentPresetId,
          agentPresetColor: t.agentPresetColor,
          originalAgentPresetId: t.originalAgentPresetId,
          agentAccountId: t.agentAccountId,
          agentAccountDir: t.agentAccountDir,
          agentLauncherPresetId: t.agentLauncherPresetId,
          everDetectedAgent: t.everDetectedAgent,
          agentIncarnation: t.agentIncarnation,
          updateInstalled: t.updateInstalled,
          detectedAgentId: t.detectedAgentId,
          detectedProcessId: t.detectedProcessId,
        }));

      logInfo(`terminal:getAvailable: found ${sanitized.length} available terminals`);
      return sanitized;
    } catch (error) {
      const errorMessage = formatErrorMessage(error, "Failed to get available terminals");
      throw new Error(`Failed to get available terminals: ${errorMessage}`);
    }
  };

  const handleTerminalGetByState = async (
    state: string
  ): Promise<import("../../../../shared/types/ipc.js").BackendTerminalInfo[]> => {
    try {
      if (typeof state !== "string" || !state) {
        throw new Error("Invalid state: must be a non-empty string");
      }

      const validStates = ["idle", "working", "waiting", "directing", "completed", "exited"];
      if (!validStates.includes(state)) {
        throw new Error(`Invalid state: must be one of ${validStates.join(", ")}`);
      }

      const terminals = await ptyClient.getTerminalsByStateAsync(
        state as import("../../../../shared/types/agent.js").AgentState
      );

      const sanitized = terminals
        .filter((t) => isListedTerminal(t))
        .map((t) => ({
          id: t.id,
          projectId: t.projectId,
          kind: t.kind,

          launchAgentId: t.launchAgentId,
          title: t.title,
          cwd: t.cwd,
          worktreeId: t.worktreeId,
          agentState: t.agentState,
          waitingReason: t.waitingReason,
          approvalKind: t.approvalKind,
          lastStateChange: t.lastStateChange,
          spawnedAt: t.spawnedAt,
          isTrashed: t.isTrashed,
          trashExpiresAt: t.trashExpiresAt,
          activityTier: t.activityTier,
          hasPty: t.hasPty,
          agentSessionId: t.agentSessionId,
          agentLaunchFlags: t.agentLaunchFlags,
          agentModelId: t.agentModelId,
          agentPresetId: t.agentPresetId,
          agentPresetColor: t.agentPresetColor,
          originalAgentPresetId: t.originalAgentPresetId,
          agentAccountId: t.agentAccountId,
          agentAccountDir: t.agentAccountDir,
          agentLauncherPresetId: t.agentLauncherPresetId,
          everDetectedAgent: t.everDetectedAgent,
          agentIncarnation: t.agentIncarnation,
          updateInstalled: t.updateInstalled,
          detectedAgentId: t.detectedAgentId,
          detectedProcessId: t.detectedProcessId,
        }));

      logInfo(`terminal:getByState(${state}): found ${sanitized.length} terminals`);
      return sanitized;
    } catch (error) {
      const errorMessage = formatErrorMessage(error, "Failed to get terminals by state");
      throw new Error(`Failed to get terminals by state: ${errorMessage}`);
    }
  };

  const handleTerminalGetAll = async (): Promise<
    import("../../../../shared/types/ipc.js").BackendTerminalInfo[]
  > => {
    try {
      const terminals = await ptyClient.getAllTerminalsAsync();

      const sanitized = terminals
        .filter((t) => isListedTerminal(t))
        .map((t) => ({
          id: t.id,
          projectId: t.projectId,
          kind: t.kind,

          launchAgentId: t.launchAgentId,
          title: t.title,
          cwd: t.cwd,
          worktreeId: t.worktreeId,
          agentState: t.agentState,
          waitingReason: t.waitingReason,
          approvalKind: t.approvalKind,
          lastStateChange: t.lastStateChange,
          spawnedAt: t.spawnedAt,
          isTrashed: t.isTrashed,
          trashExpiresAt: t.trashExpiresAt,
          activityTier: t.activityTier,
          hasPty: t.hasPty,
          agentSessionId: t.agentSessionId,
          agentLaunchFlags: t.agentLaunchFlags,
          agentModelId: t.agentModelId,
          agentPresetId: t.agentPresetId,
          agentPresetColor: t.agentPresetColor,
          originalAgentPresetId: t.originalAgentPresetId,
          agentAccountId: t.agentAccountId,
          agentAccountDir: t.agentAccountDir,
          agentLauncherPresetId: t.agentLauncherPresetId,
          everDetectedAgent: t.everDetectedAgent,
          agentIncarnation: t.agentIncarnation,
          updateInstalled: t.updateInstalled,
          detectedAgentId: t.detectedAgentId,
          detectedProcessId: t.detectedProcessId,
        }));

      logInfo(`terminal:getAll: found ${sanitized.length} terminals`);
      return sanitized;
    } catch (error) {
      const errorMessage = formatErrorMessage(error, "Failed to get all terminals");
      throw new Error(`Failed to get all terminals: ${errorMessage}`);
    }
  };

  const handleTerminalSearchSemanticBuffers = async (
    ctx: IpcContext,
    query: string,
    isRegex: boolean,
    terminalIds?: string[]
  ): Promise<import("../../../../shared/types/ipc/terminal.js").SemanticSearchResult> => {
    if (typeof query !== "string") {
      throw new Error("Invalid query: must be a string");
    }
    if (typeof isRegex !== "boolean") {
      throw new Error("Invalid isRegex: must be a boolean");
    }
    if (terminalIds !== undefined) {
      if (!Array.isArray(terminalIds)) {
        throw new Error("Invalid terminal IDs: must be an array");
      }
      if (terminalIds.length > SEMANTIC_SEARCH_TERMINAL_IDS_MAX) {
        throw new Error(
          `Invalid terminal IDs: maximum ${SEMANTIC_SEARCH_TERMINAL_IDS_MAX} IDs allowed`
        );
      }
      // for…of, not every(): a sparse array's holes must fail too.
      for (const id of terminalIds) {
        if (typeof id !== "string" || id.length === 0) {
          throw new Error("Invalid terminal IDs: each must be a non-empty string");
        }
      }
    }
    // Cap query length so a pathological regex can't lock up the pty-host
    // event loop scanning every terminal's buffer. A refused query is a
    // policy answer, not an outage, so retrying it would never help.
    if (query.length === 0 || query.length > 500) {
      return { matches: [], complete: true };
    }
    // A window on another machine searches its own project's terminals only,
    // so one with no project has nothing to search and nothing left unsearched.
    // Its ids are narrowed before the scan, and an older peer that sends none
    // is scoped to the project's terminals rather than every shard's.
    const endpoint = ctx.endpoint;
    const remoteProjectId = endpoint?.kind === "remote-view" ? endpoint.projectId : undefined;
    if (remoteProjectId === null) return { matches: [], complete: true };
    const inScope = (id: string) =>
      !isHostThrowawayTerminalId(id) &&
      !isHostSignInTerminalId(id) &&
      (remoteProjectId === undefined || ptyClient.getTerminalProjectId(id) === remoteProjectId);
    let scope: Set<string> | undefined;
    if (terminalIds !== undefined || remoteProjectId !== undefined) {
      scope = new Set((terminalIds ?? ptyClient.getTrackedTerminalIds()).filter(inScope));
      if (scope.size === 0) return { matches: [], complete: true };
    }
    try {
      const result = await ptyClient.searchSemanticBuffersAsync(
        query,
        isRegex,
        scope && [...scope]
      );
      // The view may have rebound to another project, or closed, while the shards
      // scanned. Only the old project's terminals were asked, so the new one's
      // went unsearched.
      if (
        remoteProjectId !== undefined &&
        (endpoint?.projectId !== remoteProjectId || endpoint.isClosed())
      ) {
        return { matches: [], complete: false };
      }
      return {
        matches: result.matches.filter(
          (match) => inScope(match.terminalId) && (!scope || scope.has(match.terminalId))
        ),
        complete: result.complete,
      };
    } catch (error) {
      logWarn("terminal:searchSemanticBuffers failed", { error });
      return { matches: [], complete: false };
    }
  };

  /**
   * Probe one terminal on behalf of an already-resolved sender workspace.
   *
   * Split out so the bulk variant resolves the sender's identity once, up front,
   * instead of re-deriving it per id after an await has already elapsed.
   */
  const probeTerminalForWorkspace = async (
    senderWorkspaceId: string | null,
    terminalId: string
  ): Promise<import("../../../../shared/types/ipc.js").TerminalReconnectResult> => {
    try {
      if (typeof terminalId !== "string" || !terminalId) {
        throw new Error("Invalid terminal ID: must be a non-empty string");
      }

      const terminal = await ptyClient.getTerminalAsync(terminalId);

      if (!terminal) {
        logDebug("terminal:reconnect: terminal not found", { terminalId });
        return { exists: false };
      }

      // Ownership gate (#11652). Terminal ids are globally unique, so an id
      // alone resolved a terminal in ANY project — and the result carries the
      // live `projectId`/`cwd`, which the renderer trusts over its own saved
      // snapshot. A foreign id in a project's saved state (#11651) therefore
      // let that project adopt another's running terminal.
      //
      // Null is an identity here, not a wildcard: an unbound window (Cmd+N,
      // project picker) still reconnects its own projectless terminal, but it
      // cannot reach a project-owned one, and a project-bound sender cannot
      // reach an unowned one.
      //
      // `conflict` marks this as "live, but not yours" rather than plain "not
      // found". Both withhold every field, but restore reuses the saved id when
      // a terminal is merely gone — and that id is still live here, so reusing
      // it would re-place the owner's PTY in PtyClient.terminalOwners before the
      // host could reject the duplicate. The flag makes restore mint a fresh id
      // instead, exactly as it already does for a timed-out reconnect.
      const ownerWorkspaceId = terminal.projectId ?? null;
      if (ownerWorkspaceId !== senderWorkspaceId) {
        logWarn(`terminal:reconnect: refusing ${terminalId} — owned by another workspace`, {
          terminalId,
          ownerWorkspaceId,
          senderWorkspaceId,
        });
        return { exists: false, conflict: true };
      }

      if (isAssistantTerminalRecord(terminal)) {
        logInfo(`terminal:reconnect: Skipping assistant terminal ${terminalId}`);
        return { exists: false };
      }

      logInfo(`terminal:reconnect: Reconnecting to ${terminalId}`);

      return {
        exists: true,
        id: terminal.id,
        projectId: terminal.projectId,
        kind: terminal.kind,
        isTrashed: terminal.isTrashed,

        launchAgentId: terminal.launchAgentId,
        title: terminal.title,
        titleMode: terminal.titleMode,
        lastObservedTitle: terminal.lastObservedTitle,
        cwd: terminal.cwd,
        // Same contract as getForProject: the fallback restore path rebuilds
        // its xterm on the live PTY grid rather than the 80×24 default.
        ptyCols: terminal.ptyCols,
        ptyRows: terminal.ptyRows,
        agentState: terminal.agentState,
        waitingReason: terminal.waitingReason,
        approvalKind: terminal.approvalKind,
        lastStateChange: terminal.lastStateChange,
        spawnedAt: terminal.spawnedAt,
        activityTier: terminal.activityTier,
        hasPty: terminal.hasPty,
        agentSessionId: terminal.agentSessionId,
        agentLaunchFlags: terminal.agentLaunchFlags,
        agentModelId: terminal.agentModelId,
        agentPresetId: terminal.agentPresetId,
        agentPresetColor: terminal.agentPresetColor,
        originalAgentPresetId: terminal.originalAgentPresetId,
        agentAccountId: terminal.agentAccountId,
        agentAccountDir: terminal.agentAccountDir,
        agentLauncherPresetId: terminal.agentLauncherPresetId,
        everDetectedAgent: terminal.everDetectedAgent,
        agentIncarnation: terminal.agentIncarnation,
        updateInstalled: terminal.updateInstalled,
        detectedAgentId: terminal.detectedAgentId,
        detectedProcessId: terminal.detectedProcessId,
      };
    } catch (error) {
      const errorMessage = formatErrorMessage(error, "Failed to reconnect to terminal");
      throw new Error(`Failed to reconnect to terminal: ${errorMessage}`);
    }
  };

  const handleTerminalReconnect = async (
    ctx: IpcContext,
    terminalId: string
  ): Promise<import("../../../../shared/types/ipc.js").TerminalReconnectResult> =>
    probeTerminalForWorkspace(resolveSenderWorkspaceId(ctx), terminalId);

  // Bulk variant for the cold-boot panel-restore prefetch (#10390): one IPC
  // round-trip probes every saved panel id instead of N serialized probes
  // inside the spawn queue. Mirrors getSerializedStates' batch contract —
  // per-id failures degrade to { exists: false } rather than failing the batch.
  const handleTerminalReconnectBulk = async (
    ctx: IpcContext,
    terminalIds: string[]
  ): Promise<Record<string, import("../../../../shared/types/ipc.js").TerminalReconnectResult>> => {
    // Resolved once, before any await: every id in this batch is judged against
    // the sender as it was at invoke time.
    const senderWorkspaceId = resolveSenderWorkspaceId(ctx);

    if (!Array.isArray(terminalIds)) {
      throw new Error("Invalid terminal IDs: must be an array");
    }

    if (terminalIds.length > 256) {
      throw new Error("Invalid terminal IDs: maximum 256 IDs allowed");
    }

    const normalizedIds = Array.from(
      new Set(
        terminalIds.map((id) => {
          if (typeof id !== "string" || !id.trim()) {
            throw new Error("Invalid terminal ID in batch payload");
          }
          return id;
        })
      )
    );

    const results = await Promise.all(
      normalizedIds.map(async (terminalId) => {
        try {
          return [
            terminalId,
            await probeTerminalForWorkspace(senderWorkspaceId, terminalId),
          ] as const;
        } catch (error) {
          logWarn(`terminal:reconnect-bulk(${terminalId}) failed`, { error });
          return [terminalId, { exists: false as const }] as const;
        }
      })
    );

    return Object.fromEntries(results);
  };

  const namespace = defineIpcNamespace({
    name: "terminalSnapshots",
    ops: {
      getSerializedState: op(
        CHANNELS.TERMINAL_GET_SERIALIZED_STATE,
        handleTerminalGetSerializedState,
        { withContext: true }
      ),
      getSerializedStates: op(
        CHANNELS.TERMINAL_GET_SERIALIZED_STATES,
        handleTerminalGetSerializedStates,
        { withContext: true }
      ),
      getInfo: op(CHANNELS.TERMINAL_GET_INFO, handleTerminalGetInfo),
      locate: op(CHANNELS.TERMINAL_LOCATE, handleTerminalLocate),
      getSharedBuffers: op(CHANNELS.TERMINAL_GET_SHARED_BUFFERS, handleTerminalGetSharedBuffers),
      replayHistory: opValidated(
        CHANNELS.TERMINAL_REPLAY_HISTORY,
        TerminalReplayHistoryPayloadSchema,
        handleTerminalReplayHistory
      ),
      getForProject: op(CHANNELS.TERMINAL_GET_FOR_PROJECT, handleTerminalGetForProject),
      getAvailable: op(CHANNELS.TERMINAL_GET_AVAILABLE, handleTerminalGetAvailable),
      getByState: op(CHANNELS.TERMINAL_GET_BY_STATE, handleTerminalGetByState),
      getAll: op(CHANNELS.TERMINAL_GET_ALL, handleTerminalGetAll),
      searchSemanticBuffers: op(
        CHANNELS.TERMINAL_SEARCH_SEMANTIC_BUFFERS,
        handleTerminalSearchSemanticBuffers,
        { withContext: true }
      ),
      reconnect: op(CHANNELS.TERMINAL_RECONNECT, handleTerminalReconnect, { withContext: true }),
      reconnectBulk: op(CHANNELS.TERMINAL_RECONNECT_BULK, handleTerminalReconnectBulk, {
        withContext: true,
      }),
    },
  });

  return namespace.register();
}
