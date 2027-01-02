import type { AgentId } from "../../../shared/types/agent.js";
import type { PtyHostTerminalStatusFields } from "../../../shared/types/pty-host.js";
import { isDetectableAgentId } from "../../services/ProcessDetector/registries.js";
import { readPtyDimension } from "../../services/pty/TerminalProcess.js";
import type { HostContext } from "./types.js";
import type { CodexLimitQuery } from "../../../shared/types/codexLimitReset.js";

type TerminalInfoLike = ReturnType<HostContext["ptyManager"]["getTerminal"]>;

/**
 * Narrow a backend detection field for IPC to an agent the host still
 * recognises: a built-in, or a plugin agent holding an executable name
 * (#16469). Anything else is stale or malformed and reads as no agent.
 */
export function narrowDetectedAgentId(value: unknown): AgentId | undefined {
  return typeof value === "string" && isDetectableAgentId(value) ? value : undefined;
}

/**
 * Single source of truth for the IPC terminal-info payload shape sent in
 * response to query-family messages (`get-terminal`, `get-available-terminals`,
 * `get-terminals-by-state`, `get-all-terminals`).
 *
 * `isTrashed` reads from the registry (`ptyManager.isInTrash(t.id)`) rather
 * than the raw `TerminalInfo.isTrashed` field — that field is not maintained
 * on the in-memory record, so reading it directly always returned undefined
 * (lesson #4753). `trashExpiresAt` likewise: only `get-terminal` hands in a
 * record augmented with it, so the bulk families read it off the registry.
 *
 * `ptyCols`/`ptyRows` report the grid the PTY is ACTUALLY on, straight off the
 * node-pty handle. A reconnecting renderer has no other way to learn it — its
 * own xterm is built fresh at 80×24 — and guessing wrong means the pane parses
 * a live wide agent into a narrow grid until something refits it (#11718). Read
 * at request time rather than cached, so it can never go stale.
 *
 * `submission` is the one field that is NOT unconditional: it is projected only
 * when the caller named a `submissionToken`, because it is a lookup keyed on
 * that argument rather than a property of the record. Every bulk query family
 * omits the argument and so keeps the payload it always had.
 *
 * Read through `readPtyDimension` and only for a LIVE handle, the same contract
 * `TerminalProcess.readPtyGeometry` uses: the getter is native and can throw
 * once the pty is torn down, and an uncaught throw here would take out the whole
 * query — `get-terminal` degrades to `null` (the record vanishes from restore),
 * and the batch families lose an entire shard's response. A dead record's last
 * grid is not a live grid either, so it reports unknown and restore falls back.
 */
export function mapTerminalInfo(
  t: NonNullable<TerminalInfoLike>,
  ctx: HostContext,
  submissionToken?: string,
  codexLimit?: CodexLimitQuery
) {
  const hasPty = !t.wasKilled && !t.isExited;
  // Nothing reads a PTY whose reads are paused, so the span ends there too.
  const outputObservedSince = ctx.getPauseCoordinator(t.id)?.isReadPaused
    ? undefined
    : (ctx.ptyManager.analysisObservedSince(t.id) ?? undefined);
  const isTrashed = ctx.ptyManager.isInTrash(t.id);
  const ptyCols = hasPty ? readPtyDimension(() => t.ptyProcess.cols, null) : null;
  const ptyRows = hasPty ? readPtyDimension(() => t.ptyProcess.rows, null) : null;
  return {
    id: t.id,
    projectId: t.projectId,
    unplaced: t.unplaced,
    kind: t.kind,
    // Null (unknown) is normalised to absent so the field means "the host did
    // not report a grid" on both the old-host and dead-handle paths.
    ptyCols: ptyCols ?? undefined,
    ptyRows: ptyRows ?? undefined,

    launchAgentId: t.launchAgentId,
    isAssistantTerminal: t.isAssistantTerminal,
    title: t.title,
    titleMode: t.titleMode,
    // Preferred over `title` for resume-record labels on the kill/shutdown
    // close paths — without it those records regress to the bare agent name.
    lastObservedTitle: t.lastObservedTitle,
    cwd: t.cwd,
    agentState: t.agentState,
    waitingReason: t.waitingReason,
    approvalKind: t.approvalKind,
    lastStateChange: t.lastStateChange,
    usageLimitObservedAt: t.usageLimitObservedAt,
    promptUnseen: t.promptUnseen,
    workingDialogVisible: t.workingDialogVisible,
    lastOutputChangeAt: t.lastOutputChangeAt,
    lastInputTime: t.lastInputTime,
    lastTypedInputAt: t.lastTypedInputAt,
    lastOwnedInput: t.lastOwnedInput,
    lastForeignInputAt: t.lastForeignInputAt,
    lastOwnedPromptInput: t.lastOwnedPromptInput,
    lastForeignPromptInputAt: t.lastForeignPromptInputAt,
    unheldPromptInput: t.unheldPromptInput,
    lastOutputTime: t.lastOutputTime,
    hasPendingSubmission: ctx.ptyManager.hasPendingSubmission(t.id),
    outputObservedSince,
    spawnedAt: t.spawnedAt,
    isTrashed,
    trashExpiresAt:
      t.trashExpiresAt ?? (isTrashed ? ctx.ptyManager.getTrashExpiresAt(t.id) : undefined),
    activityTier: ctx.ptyManager.getActivityTier(t.id),
    hasPty,
    // Still has a PTY, but its agent is being quit: nothing new should land in it.
    isClosing: ctx.ptyManager.isClosing(t.id),
    // The raw flag is only written by the exit handler, so a terminal that is
    // killed but still on its way down reads `undefined`. Report a boolean so
    // callers can tell "not exited yet" from a host that never said.
    isExited: t.isExited === true,
    agentSessionId: t.agentSessionId,
    claudeConfigDir: t.claudeConfigDir,
    codexHome: t.codexHome,
    agentLaunchFlags: t.agentLaunchFlags,
    agentModelId: t.agentModelId,
    scheduledRun: t.scheduledRun,
    worktreeId: t.worktreeId,
    agentPresetId: t.agentPresetId,
    agentPresetColor: t.agentPresetColor,
    originalAgentPresetId: t.originalAgentPresetId,
    agentAccountId: t.agentAccountId,
    agentAccountDir: t.agentAccountDir,
    agentLauncherPresetId: t.agentLauncherPresetId,
    fallbackChainIndex: t.fallbackChainIndex,
    everDetectedAgent: t.everDetectedAgent,
    agentIncarnation: t.agentIncarnation,
    updateInstalled: t.updateInstalled,
    launchGeneration: t.launchGeneration,
    detectedAgentId: narrowDetectedAgentId(t.detectedAgentId),
    detectedProcessId: t.detectedProcessIconId,
    // Read here so a status or wait answered from main reports it without a
    // renderer view (#12488). Only ever set on terminals someone asked about.
    lastHandback: t.lastHandback,
    // Only when the query asked for a specific token (#12337). Undefined here
    // means either "not asked" or "no record", and the two are told apart by
    // the caller, which knows whether it passed a token.
    submission:
      submissionToken === undefined
        ? undefined
        : ctx.ptyManager.getSubmission(t.id, submissionToken),
    // Likewise only when asked (#17906): the banner itself never leaves here.
    codexLimit:
      codexLimit === undefined
        ? undefined
        : ctx.ptyManager.answerCodexLimit(t.id, codexLimit, outputObservedSince ?? null),
  };
}

/**
 * The projection a `get-terminal-status-fields` query answers with (#17809):
 * plain fields off the record and nothing else. Unlike {@link mapTerminalInfo}
 * it never touches the pty handle, so a status read of many live terminals
 * costs no native grid reads.
 */
export function mapTerminalStatusFields(
  t: NonNullable<TerminalInfoLike>,
  ctx: HostContext,
  submissionToken?: string
): PtyHostTerminalStatusFields {
  const fields: PtyHostTerminalStatusFields = {
    id: t.id,
    projectId: t.projectId,
    lastOutputChangeAt: t.lastOutputChangeAt,
    lastTypedInputAt: t.lastTypedInputAt,
  };
  if (t.usageLimitObservedAt !== undefined) fields.usageLimitObservedAt = t.usageLimitObservedAt;
  if (submissionToken !== undefined) {
    fields.submission = ctx.ptyManager.getSubmission(t.id, submissionToken);
  }
  return fields;
}
