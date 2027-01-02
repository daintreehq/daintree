import { usePanelStore, type PanelGridState } from "@/store/panelStore";
import { isPtyPanel, type PanelInstance, type PtyPanelData } from "@shared/types/panel";
import { buildResumeCommand, stripAssignedSessionIdArgs } from "@shared/types";
import { reconcileResumeLaunchFlags } from "@/services/agentResume";
import { readSpawnProvenance } from "@shared/utils/scheduledRunProvenance";
import { carriedRecipeEnv, type CarriedRecipeEnv } from "@shared/utils/pluginSettingReference";
import { carriedPaneAccount, type PaneAccount } from "@shared/utils/agentAccounts";
import { logWarn } from "@/utils/logger";
import {
  rebaseToCurrentAgentLaunch,
  resolveCurrentAgentLaunchBaseCommand,
} from "@/utils/agentLaunchCommand";

const WORKTREE_DELETE_TERMINAL_CLOSE_TIMEOUT_MS = 10_000;
const WORKTREE_DELETE_TERMINAL_CLOSE_POLL_MS = 100;

/**
 * Everything needed to relaunch a terminal that was closed as part of a
 * worktree delete, so it can be brought back if the delete never actually
 * happens. Captured BEFORE the hard kill (the live PTY is gone once we've
 * killed it), and replayed through {@link restoreClosedTerminals} on failure.
 *
 * We deliberately do NOT route the teardown through the trash/undo path
 * (`trashPanel`): trash keeps the PTY alive under a 20s TTL, but the worktree
 * delete must kill terminals BEFORE `git worktree remove` — on Windows a live
 * process rooted in the worktree directory holds a lock that makes the removal
 * fail outright. So the recoverability the trash path would give is provided
 * here instead: kill now (Windows-safe, still journaled for launch agents),
 * relaunch from this snapshot only if the delete is abandoned.
 *
 * Best-effort by nature: the pre-kill snapshot can't carry the session id Main
 * captures DURING the graceful kill, nor the rebuilt launch env, so a relaunched
 * agent resumes only when a session id was already known and otherwise starts a
 * fresh session. Restoring the panel (and its cwd) is the recovery; exact
 * conversation continuity is not guaranteed.
 */
export interface WorktreeTerminalRestoreSnapshot {
  id: string;
  title?: string;
  titleMode?: PtyPanelData["titleMode"];
  displayEmoji?: string;
  worktreeId?: string;
  cwd?: string;
  location: "grid" | "dock";
  command?: string;
  launchAgentId?: PtyPanelData["launchAgentId"];
  agentModelId?: string;
  agentLaunchFlags?: string[];
  agentPresetId?: string;
  agentPresetColor?: string;
  originalPresetId?: string;
  agentLauncherPresetId?: string;
  agentSessionId?: string;
  conversationCwd?: string;
  conversationStore?: PtyPanelData["conversationStore"];
  /** Held for recovery (#12434): comes back held, never launched by a rollback. */
  restoreRecovery?: PtyPanelData["restoreRecovery"];
  /**
   * How restore held it, kept only with the hold (#18406), so its listing
   * still reports it held and why. A pane the rollback launches has a new
   * process, which the old record doesn't describe.
   */
  restoreProvenance?: PtyPanelData["restoreProvenance"];
  /** The pane's own notes (#12835): a rollback brings the terminal back whole. */
  scratchpad?: PtyPanelData["scratchpad"];
  /** What the run was first asked (#14592), for the same reason. */
  firstPrompt?: PtyPanelData["firstPrompt"];
  /** Who started it, and the scheduled run it belongs to (#15977), for the same reason. */
  spawnedBy?: PtyPanelData["spawnedBy"];
  scheduledRun?: PtyPanelData["scheduledRun"];
  /** A plugin recipe's env that names its settings (#18546), or the relaunch loses its credential. */
  recipeEnv?: CarriedRecipeEnv;
  /** The account it ran on, with its folder (#18598), or the resume looks in the default login's. */
  account?: PaneAccount;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type PanelStoreSnapshot = Pick<PanelGridState, "panelIds" | "panelsById">;

function isLiveWorktreePanel(
  panel: PanelInstance | undefined,
  worktreeId: string
): panel is PanelInstance {
  return (
    panel?.worktreeId === worktreeId &&
    panel.location !== "trash" &&
    (!isPtyPanel(panel) || panel.excludeFromPersistence !== true)
  );
}

/**
 * Every panel a worktree delete closes: all of the worktree's live panels, not
 * only its terminals, less trash and ephemeral PTYs. Shared with the bulk
 * confirm so the count it states is the population the run closes.
 */
export function selectLivePanelsForWorktree(
  state: PanelStoreSnapshot,
  worktreeId: string
): PanelInstance[] {
  const panels: PanelInstance[] = [];
  for (const id of state.panelIds) {
    const panel = state.panelsById[id];
    if (isLiveWorktreePanel(panel, worktreeId)) panels.push(panel);
  }
  return panels;
}

export function getLiveTerminalIdsForWorktree(worktreeId: string): string[] {
  const state = usePanelStore.getState();
  return state.panelIds.filter((id) => isLiveWorktreePanel(state.panelsById[id], worktreeId));
}

/**
 * The live PTY terminals of a worktree, for the rollback snapshot. Only PTY
 * ("terminal") panels are captured: the restore relaunches terminals, and a dead
 * PTY is the only thing a relaunch can recover. Browser/review/file panels are
 * out of scope — restoring them is a separate concern from #11344.
 */
function getLivePtyPanelsForWorktree(worktreeId: string): PtyPanelData[] {
  const state = usePanelStore.getState();
  const panels: PtyPanelData[] = [];
  for (const id of state.panelIds) {
    const panel = state.panelsById[id];
    if (
      panel?.worktreeId === worktreeId &&
      panel.location !== "trash" &&
      isPtyPanel(panel) &&
      panel.excludeFromPersistence !== true
    ) {
      panels.push(panel);
    }
  }
  return panels;
}

/** Capture a relaunch snapshot for a single live PTY panel. */
function snapshotTerminal(panel: PtyPanelData): WorktreeTerminalRestoreSnapshot {
  const recipeEnv = carriedRecipeEnv(panel);
  const account = carriedPaneAccount(panel.launchAgentId, panel, recipeEnv?.env);
  return {
    id: panel.id,
    title: panel.title,
    titleMode: panel.titleMode,
    ...(panel.displayEmoji && { displayEmoji: panel.displayEmoji }),
    worktreeId: panel.worktreeId,
    cwd: panel.cwd,
    location: panel.location === "dock" ? "dock" : "grid",
    command: panel.command,
    launchAgentId: panel.launchAgentId,
    agentModelId: panel.agentModelId,
    agentLaunchFlags: panel.agentLaunchFlags,
    agentPresetId: panel.agentPresetId,
    agentPresetColor: panel.agentPresetColor,
    originalPresetId: panel.originalPresetId,
    agentLauncherPresetId: panel.agentLauncherPresetId,
    agentSessionId: panel.agentSessionId,
    conversationCwd: panel.conversationCwd,
    conversationStore: panel.conversationStore,
    restoreRecovery: panel.restoreRecovery,
    ...(panel.restoreRecovery &&
      panel.restoreProvenance && { restoreProvenance: panel.restoreProvenance }),
    ...(panel.scratchpad && { scratchpad: panel.scratchpad }),
    ...(panel.firstPrompt && { firstPrompt: panel.firstPrompt }),
    ...readSpawnProvenance(panel.spawnedBy, panel.scheduledRun),
    ...(recipeEnv && { recipeEnv }),
    ...(account && { account }),
  };
}

/**
 * Snapshot the worktree's live terminals for a potential rollback. Pure — it
 * mutates nothing, so callers can capture BEFORE the destructive
 * {@link closeTerminalsForWorktree}. That ordering matters: if the close then
 * times out (a terminal that won't die), the caller still holds the snapshot to
 * restore from, rather than losing it with the throw.
 */
export function captureWorktreeTerminalSnapshot(
  worktreeId: string
): WorktreeTerminalRestoreSnapshot[] {
  return getLivePtyPanelsForWorktree(worktreeId).map(snapshotTerminal);
}

export async function waitForTerminalsToClose(terminalIds: string[]): Promise<void> {
  if (terminalIds.length === 0) return;
  if (typeof window === "undefined" || !window.electron?.terminal?.getInfo) return;

  const remaining = new Set(terminalIds);
  const deadline = Date.now() + WORKTREE_DELETE_TERMINAL_CLOSE_TIMEOUT_MS;

  while (remaining.size > 0 && Date.now() < deadline) {
    await Promise.all(
      Array.from(remaining, async (terminalId) => {
        try {
          const info = await window.electron.terminal.getInfo(terminalId);
          // hasPty flips before the backend forgets the terminal, which can leave cwd locked on Windows.
          if (info.hasPty === false) return;
        } catch {
          remaining.delete(terminalId);
        }
      })
    );

    if (remaining.size > 0) {
      await sleep(WORKTREE_DELETE_TERMINAL_CLOSE_POLL_MS);
    }
  }

  if (remaining.size > 0) {
    throw new Error(
      `Timed out waiting for ${remaining.size} terminal(s) to close before deleting worktree`
    );
  }
}

/**
 * Hard-close every live panel in a worktree ahead of `git worktree remove`. The
 * kill is immediate (not the trash TTL) so the worktree directory is unlocked
 * before the removal — see {@link WorktreeTerminalRestoreSnapshot} for why
 * trash-routing isn't used. Only reachable when the user opts into closing
 * terminals; otherwise the worktree's panels survive the removal as a
 * deleted-worktree ghost row (#11232). Capture a rollback snapshot of the PTY
 * terminals with {@link captureWorktreeTerminalSnapshot} BEFORE calling this.
 */
export async function closeTerminalsForWorktree(worktreeId: string): Promise<void> {
  const terminalIds = getLiveTerminalIdsForWorktree(worktreeId);
  if (terminalIds.length === 0) return;

  const store = usePanelStore.getState();
  terminalIds.forEach((id) => store.removePanel(id));
  await waitForTerminalsToClose(terminalIds);
}

/**
 * Bring back terminals closed by {@link closeTerminalsForWorktree} when the
 * worktree delete was abandoned (a lock, a branch error, an exhausted retry).
 * The original PTYs are already dead, so this relaunches fresh panels with the
 * same ids into the still-present worktree, resuming the last known agent
 * session where the agent supports it. Best-effort: a single failed relaunch
 * never blocks the rest.
 */
export async function restoreClosedTerminals(
  snapshots: readonly WorktreeTerminalRestoreSnapshot[]
): Promise<void> {
  if (snapshots.length === 0) return;
  const store = usePanelStore.getState();

  for (const snap of snapshots) {
    // Resume the last known session for resume-capable agents; otherwise fall
    // back to the stored launch command (fresh session). The dead PTY can't be
    // resurrected, so a relaunch is the most recovery possible.
    // Reconciled against live settings, not replayed verbatim: the snapshot's
    // flags were captured at launch and can carry a stale bypass, screen-mode
    // or decorations token by now.
    const resumeCommand =
      snap.launchAgentId && snap.agentSessionId && !snap.restoreRecovery
        ? buildResumeCommand(
            snap.launchAgentId,
            snap.agentSessionId,
            reconcileResumeLaunchFlags({
              agentId: snap.launchAgentId,
              agentLaunchFlags: snap.agentLaunchFlags,
            }),
            await resolveCurrentAgentLaunchBaseCommand(snap.launchAgentId)
          )
        : undefined;
    // The snapshot's command can still carry the id this pane was launched
    // with, and re-offering a spent one gets the relaunch rejected outright
    // — so the fallback has to be the plain fresh launch it means (#11782),
    // started with the copy a launch starts now (#16399).
    const freshCommand = snap.command
      ? stripAssignedSessionIdArgs(snap.command, snap.launchAgentId)
      : snap.command;
    const command =
      resumeCommand ??
      (freshCommand && snap.launchAgentId
        ? await rebaseToCurrentAgentLaunch(freshCommand, snap.launchAgentId)
        : freshCommand);

    try {
      await store.addPanel({
        requestedId: snap.id,
        kind: "terminal",
        title: snap.title,
        titleMode: snap.titleMode,
        ...(snap.displayEmoji && { displayEmoji: snap.displayEmoji }),
        worktreeId: snap.worktreeId,
        worktreeIdSource: "explicit",
        cwd: snap.cwd,
        location: snap.location,
        command,
        launchAgentId: snap.launchAgentId,
        agentModelId: snap.agentModelId,
        agentLaunchFlags: snap.agentLaunchFlags,
        agentPresetId: snap.agentPresetId,
        agentPresetColor: snap.agentPresetColor,
        originalPresetId: snap.originalPresetId,
        agentLauncherPresetId: snap.agentLauncherPresetId,
        agentSessionId: snap.agentSessionId,
        conversationCwd: snap.conversationCwd,
        conversationStore: snap.conversationStore,
        restoreRecovery: snap.restoreRecovery,
        ...(snap.restoreRecovery &&
          snap.restoreProvenance && { restoreProvenance: snap.restoreProvenance }),
        ...(snap.scratchpad && { scratchpad: snap.scratchpad }),
        ...(snap.firstPrompt && { firstPrompt: snap.firstPrompt }),
        spawnedBy: snap.spawnedBy,
        scheduledRun: snap.scheduledRun,
        ...snap.recipeEnv,
        ...snap.account,
        bypassLimits: true,
        focusPolicy: "preserve",
      });
    } catch (error) {
      logWarn("[WorktreeDelete] Failed to restore terminal after aborted delete", {
        id: snap.id,
        error,
      });
    }
  }
}
