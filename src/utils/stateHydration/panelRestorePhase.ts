import { with as withTerminalService } from "@/services/terminal/terminalInstanceServiceAccessor";
import { getPanelKindConfig, panelKindHasPty } from "@shared/config/panelKindRegistry";
import { isSmokeTestTerminalId } from "@shared/utils/smokeTestTerminals";
import { logWarn } from "@/utils/logger";
import type {
  TerminalState,
  BackendTerminalInfo,
  TerminalReconnectResult,
} from "@shared/types/ipc/terminal";
import type { AgentSettings } from "@shared/types/agentSettings";
import type { WorktreeState } from "@shared/types";
import type { AgentPreset } from "@/config/agents";
import type { PanelKind } from "@shared/types/panel";
import type { ResourceProfile } from "@shared/types/resourceProfile";
import { type TerminalRestoreTask, getRestoreBatchParams, delay } from "./batchScheduler";
import { reconnectWithTimeout } from "./reconnectManager";
import {
  buildWorktreeMoveContext,
  resolveWorktreeMovePatch,
  type WorktreeMoveContext,
} from "./worktreeMoveRemap";
import { rebaseAbsolutePath } from "@shared/utils/projectPathRelocation";
import {
  inferKind,
  resolveAgentId,
  buildArgsForBackendTerminal,
  buildArgsForReconnectedFallback,
  buildArgsForRespawn,
  buildArgsForNonPtyRecreation,
  buildArgsForOrphanedTerminal,
  inferWorktreeIdFromCwd,
  resolveRespawnAgentId,
  type BuildArgsForRespawnOptions,
} from "./statePatcher";
import { parkIfSavedInBackground } from "./backgroundParking";
import {
  buildResumeLatestCommand,
  resolveResumeOnRestart,
  supportsCrossDirectoryResume,
} from "@shared/types/agentSettings";
import { launchPromptMatchText } from "@shared/utils/launchPromptArg";
import {
  findLaunchRoot,
  isFilingUnavailable,
  isSameDirectory,
  resolveColdLaunchTarget,
  type ColdLaunchTarget,
} from "./coldLaunchTarget";
import { sanitizeConversationCwd, sanitizeRestoreRecovery } from "@/utils/restoreRecovery";
import { normalize as normalizePath } from "@shared/utils/path";
import type { HydrationOptions } from "./";
import { getAgentConfig } from "@/config/agents";
import { loadSavedPanesPluginAgents } from "./savedPluginAgents";
import {
  getCurrentLaunchCliDetail,
  resolveAgentLaunchBaseCommand,
} from "@/utils/agentLaunchCommand";
import { codexClient } from "@/clients/codexClient";
import type {
  CodexRestoreMatchPane,
  CodexRestoreMatchScope,
} from "@shared/types/ipc/agentSubagents";
import { sanitizeFirstPrompt } from "@shared/utils/firstPrompt";
import { readStopObservation } from "@shared/utils/restoreProvenance";
import { isUsableTerminalGeometry } from "@shared/types/terminal";
import type { TerminalGeometry } from "@shared/types/terminal";
import type { WakeCandidate } from "@/services/wakeContinue/wakeCandidate";

type AddPanelFn = HydrationOptions["addPanel"];

/**
 * The persisted grid for a saved pane, keyed by the id it was persisted under —
 * resolvable BEFORE `addPanel`, which is the whole point.
 *
 * A pane restored into a non-selected worktree never attaches: it sits prewarmed
 * at xterm's 80×24 default parsing everything its surviving PTY streams
 * (#11718). Feeding this into the xterm constructor closes the window entirely —
 * there is no moment at which the pane exists on the wrong grid.
 *
 * Rejects anything not a plausible grid rather than partially defaulting: a
 * half-valid entry would boot the pane on a geometry the PTY is not on, which
 * is the failure being fixed.
 */
function resolvePersistedGeometry(
  terminalSizes: Record<string, { cols: number; rows: number }> | undefined,
  terminalId: string
): TerminalGeometry | undefined {
  if (!terminalSizes || typeof terminalSizes !== "object") return undefined;
  const saved = terminalSizes[terminalId];
  return isUsableTerminalGeometry(saved) ? saved : undefined;
}

/**
 * The grid a reconnecting pane must be BORN on, live PTY first.
 *
 * `ptyCols`/`ptyRows` come off the node-pty handle at query time, so for a
 * surviving PTY they are the truth by definition and no persisted value can
 * beat them. The persisted map is the fallback for the paths that have no live
 * PTY to ask (respawn after a cold restart) and for a host too old to report
 * the field.
 *
 * That ordering is deliberate belt-and-braces: the persisted map is written by
 * exactly one renderer code path, and when that path was dropped in `30ed7877f`
 * the map silently emptied and #11718's construction-geometry fix became a
 * no-op for four months. The PTY answer cannot rot the same way — nothing has
 * to remember to write it.
 *
 * Both resolvers feed the xterm CONSTRUCTOR and stop there. Restore must not
 * also park the result with `setTargetSize`, as these paths once did: on a cold
 * attach a parked target is not a hint but a REPLACEMENT — the attach rAF runs
 * `applyResize(targetCols, targetRows)` *instead of* `fit(id)`. A pane whose PTY
 * is 240×60, first revealed in a dock that fits 90×30, would be dragged back to
 * 240×60 with no SIGWINCH to follow it (the PTY is already there, so
 * `TerminalProcess.resize` takes its "unchanged" path) — stuck wide in a narrow
 * box, worse than the 80×24 default this replaces. It stayed latent only because
 * the map was empty, so `setTargetSize` was a no-op on every restore; feeding
 * geometry back in is exactly what would have armed it. The seed does the whole
 * job alone — it makes the pane correct while UNATTACHED, which is the bug — and
 * the first attach must stay free to measure the real container. Parking belongs
 * to the warm detach/reattach path that owns it.
 */
function resolveRestoreGeometry(
  live: { ptyCols?: number; ptyRows?: number } | null | undefined,
  terminalSizes: Record<string, { cols: number; rows: number }> | undefined,
  terminalId: string
): TerminalGeometry | undefined {
  // A surviving PTY at 2x1 is not a truth to inherit — it is the corruption in
  // #12442, and seeding xterm to match it is what made the collapse survive a
  // restart. Refusing both sources leaves the pane at the construction default,
  // where the first real fit measures the container and resizes the PTY with it.
  //
  // Only a COLLAPSED grid is refused. A surviving PTY's geometry is the most
  // authoritative number in this whole file, so a stricter floor here would
  // discard the true size of a small pane and boot xterm split from its own
  // PTY — the divergence this path exists to prevent.
  const livePtyGrid = { cols: live?.ptyCols, rows: live?.ptyRows };
  if (isUsableTerminalGeometry(livePtyGrid)) return livePtyGrid;
  return resolvePersistedGeometry(terminalSizes, terminalId);
}
type RestoreTerminalOrderFn = NonNullable<HydrationOptions["restoreTerminalOrder"]>;

/**
 * Scope key component for the resume-latest election: the directory a pane will
 * launch in, normalized lexically so two spellings of one directory share a slot.
 * Deliberately not realpath'd — the election must stay synchronous and the path
 * may no longer exist, so symlink aliases remain separate scopes.
 */
function resumeLatestScopeCwd(cwd: string): string {
  const normalized = normalizePath(cwd).normalize("NFC");
  // Windows paths are case-insensitive; fold so `C:/Repo` and `c:/repo` collide.
  return /^([A-Za-z]:\/|\/\/)/.test(normalized) ? normalized.toLowerCase() : normalized;
}

/**
 * Compound key for the resume election. NUL-joined: neither an agent id, a path
 * nor a session id can contain it, so a key can never be forged by an unusual
 * path or a future custom agent id.
 */
function resumeKey(agentId: string, part: string): string {
  return `${agentId}\u0000${part}`;
}

/** Key for one (agent, directory) resume-latest scope. */
function resumeScopeKey(agentId: string, cwd: string): string {
  return resumeKey(agentId, resumeLatestScopeCwd(cwd));
}

/**
 * The folder a saved pane's conversation is filed under. For an agent that
 * resumes across directories a moved pane runs somewhere else, and both its
 * resume-latest scope and its session lookup belong to where it began (#12434):
 * keying them off the destination would give five panes moved out of one
 * checkout five separate scopes, and defeat the election entirely.
 */
function conversationScopeCwd(saved: TerminalState, agentId: string): string | undefined {
  if (supportsCrossDirectoryResume(agentId)) {
    const origin = sanitizeConversationCwd(saved.conversationCwd);
    if (origin) return origin;
  }
  return saved.cwd || undefined;
}

/**
 * A pane an earlier restore held for recovery is held again as-is (#12434), so
 * it never launches and takes no part in who resumes what. Any agent can carry
 * one: the resume setting holds whichever agent it finds (#13509).
 */
function isHeldFromSnapshot(saved: TerminalState, agentId: string | undefined): boolean {
  return agentId !== undefined && sanitizeRestoreRecovery(saved.restoreRecovery) !== undefined;
}

/**
 * Which panes must be denied which resume on restore, so no two restored panes
 * end up writing into one agent conversation (#11461).
 */
interface ResumeSuppression {
  /** Panes denied their agent's resume-latest fallback. */
  resumeLatest: Set<string>;
  /** Panes denied the exact `agentSessionId` they carry, because a sibling owns it. */
  sessionId: Set<string>;
  /**
   * Every (agent, session id) a restored pane already holds — live, or carried
   * into a respawn. A session a lookup resolves for another pane is only usable
   * when it is absent from here (#12434).
   */
  heldSessionKeys: Set<string>;
}

/**
 * Decide, before any restore task dispatches, which panes may resume what.
 *
 * Two collisions are possible and they need different answers.
 *
 * **The fallback resolves by recency, not identity.** `claude --continue` and
 * `codex resume --last` reopen whichever session in the directory was touched
 * last, and nothing about the command says which one that is. So a pane may use
 * it only when nothing else in its (agent, cwd) scope is already attached to a
 * session there. Two kinds of pane claim a scope: one carrying its own
 * `agentSessionId`, which replays into that exact transcript, and one whose PTY
 * survived, which reconnects to a conversation running right now. `lastActiveAt`
 * cannot rank around a claim — whether the fallback reaches the directory before
 * or after the claimant depends on launch order, not on which pane the user last
 * focused — so every candidate in a claimed scope is suppressed. Among candidates
 * in an UNCLAIMED scope the highest valid `lastActiveAt` takes the scope's single
 * slot, ties keeping the earlier saved entry, so the outcome is deterministic and
 * independent of restore order. A lone candidate in an unclaimed scope is never
 * recorded, so the common single-pane case keeps its behavior by construction.
 *
 * **Two panes can carry the SAME `agentSessionId`.** That is exactly what the bug
 * this guards against produces: two panes reopen one conversation, and the next
 * quit captures that one session id into both snapshots. Replaying both would put
 * two writers on one transcript, so one owner is elected per (agent, session id)
 * by the same ranking, and the losers resume nothing at all. A live PTY attached
 * to that session owns it outright rather than by ranking — it is writing now —
 * so every cold holder of its id loses, alone or not.
 *
 * A suppressed pane launches fresh with `sessionLostOnRestore`, which raises the
 * existing banner and leaves the conversation reachable from session history.
 * That is the trade throughout: one pane missing a resume beats two panes writing
 * into one conversation.
 *
 * Liveness is only as good as what is known synchronously. When the bulk probe
 * timed out there is no prefetched result, and a per-panel reconnect can still
 * find a live PTY after the election has run — that scope is then judged unclaimed
 * and its winner resumes latest into the live session. Deliberately accepted: the
 * election has to complete before any task dispatches (a claim taken after an
 * await races, the hazard #11052 fixed for restart), and treating unknown liveness
 * as a claim would cost every multi-pane scope its resume on a transient probe
 * failure. A failed prefetch degrades to the behavior that shipped with the
 * election rather than to something worse.
 */
function electResumeSuppression(
  panels: readonly (TerminalState | undefined)[],
  context: {
    projectRoot: string;
    projectId: string | null;
    backendTerminalMap: Map<string, BackendTerminalInfo>;
    prefetchedReconnectResults?: Record<string, TerminalReconnectResult>;
  }
): ResumeSuppression {
  const winnerByScope = new Map<string, { id: string; lastActiveAt: number }>();
  const candidateIdsByScope = new Map<string, string[]>();
  const claimedScopes = new Set<string>();
  const ownerBySession = new Map<string, { id: string; lastActiveAt: number }>();
  const holderIdsBySession = new Map<string, string[]>();
  const liveOwnedSessions = new Set<string>();

  // A corrupt or missing stamp ranks lowest rather than winning anything, and a
  // tie keeps the entry seen first — the saved array's order, not restore order.
  const recordBest = (
    best: Map<string, { id: string; lastActiveAt: number }>,
    key: string,
    saved: TerminalState
  ): void => {
    const stamp = saved.lastActiveAt ?? 0;
    const lastActiveAt = Number.isFinite(stamp) && stamp > 0 ? stamp : 0;
    const current = best.get(key);
    if (current === undefined || lastActiveAt > current.lastActiveAt) {
      best.set(key, { id: saved.id, lastActiveAt });
    }
  };
  const pushId = (into: Map<string, string[]>, key: string, id: string): void => {
    const existing = into.get(key);
    if (existing === undefined) {
      into.set(key, [id]);
    } else {
      existing.push(id);
    }
  };

  for (const saved of panels) {
    if (saved === undefined) continue;
    if (isSmokeTestTerminalId(saved.id)) continue;

    // A pane with a backend record reconnects rather than respawns; the prefetched
    // probe stands in for the same thing when it reports a live PTY. Either way
    // the live record — not the snapshot — describes what is actually running, and
    // can supply an identity a legacy snapshot lacks.
    const backendTerminal = context.backendTerminalMap.get(saved.id);
    const prefetched = context.prefetchedReconnectResults?.[saved.id];
    const livePrefetch =
      backendTerminal === undefined && prefetched?.exists === true && prefetched.hasPty === true
        ? prefetched
        : undefined;
    const record = backendTerminal ?? livePrefetch;
    const reconnects = record !== undefined;
    // Holds an open conversation only with a live PTY. A `hasPty === false`
    // backend record is either dropped outright by the restore branch below (a
    // dead agent would be a phantom idle panel) or recreated with no session —
    // neither is something the fallback can collide with.
    const holdsLiveSession = reconnects && record.hasPty !== false;

    const kind = record?.kind ?? inferKind(saved, context.projectId);
    if (kind === "assistant" || !panelKindHasPty(kind)) continue;
    const savedAgentId = resolveRespawnAgentId(saved, inferKind(saved, context.projectId));

    if (reconnects) {
      if (!holdsLiveSession) continue;
      // Identity live-first, mirroring `buildArgsForBackendTerminal` — a stale
      // snapshot agent id would otherwise claim a scope this pane is not in, and
      // leave the one it IS in open to a colliding fallback. `saved.cwd` still
      // leads for the directory, because it is already rebased across a worktree
      // move (#11388) while the live record reports the pre-move path, and it is
      // the key every candidate uses; the live cwd fills in for a snapshot that
      // never recorded one.
      const liveAgentId = resolveAgentId(record.launchAgentId, savedAgentId);
      if (liveAgentId === undefined) continue;
      claimedScopes.add(
        resumeScopeKey(
          liveAgentId,
          conversationScopeCwd(saved, liveAgentId) || record.cwd || context.projectRoot
        )
      );
      // A live PTY owns its session outright: it is attached NOW, so a cold pane
      // holding the same id has nothing to rank against and must not replay it.
      const liveSessionId = record.agentSessionId ?? saved.agentSessionId;
      if (liveSessionId) {
        liveOwnedSessions.add(resumeKey(liveAgentId, liveSessionId));
      }
      continue;
    }

    // Respawning: identity is whatever the respawn itself will resolve.
    const agentId = savedAgentId;
    if (agentId === undefined) continue;
    if (isHeldFromSnapshot(saved, agentId)) continue;
    const scope = resumeScopeKey(
      agentId,
      conversationScopeCwd(saved, agentId) || context.projectRoot
    );

    if (saved.agentSessionId) {
      // Respawning with an exact id: claims the scope, and contends for sole
      // ownership of the session id itself.
      claimedScopes.add(scope);
      const sessionKey = resumeKey(agentId, saved.agentSessionId);
      pushId(holderIdsBySession, sessionKey, saved.id);
      recordBest(ownerBySession, sessionKey, saved);
      continue;
    }

    // Probe capability through the very builder the respawn branch calls, so
    // eligibility can't drift from behavior (covers custom/plugin agents too).
    if (buildResumeLatestCommand(agentId) === undefined) continue;

    pushId(candidateIdsByScope, scope, saved.id);
    recordBest(winnerByScope, scope, saved);
  }

  const resumeLatest = new Set<string>();
  const sessionId = new Set<string>();
  for (const [scope, ids] of candidateIdsByScope) {
    if (claimedScopes.has(scope)) {
      for (const id of ids) {
        resumeLatest.add(id);
      }
      continue;
    }
    if (ids.length < 2) continue;
    const winnerId = winnerByScope.get(scope)?.id;
    for (const id of ids) {
      if (id !== winnerId) resumeLatest.add(id);
    }
  }
  for (const [sessionKey, ids] of holderIdsBySession) {
    // A live PTY already owns the session, so every cold holder loses — including
    // a lone one, which has no rival among the snapshots but a very real one on
    // the other end of that transcript.
    const liveOwned = liveOwnedSessions.has(sessionKey);
    if (!liveOwned && ids.length < 2) continue;
    const ownerId = liveOwned ? undefined : ownerBySession.get(sessionKey)?.id;
    for (const id of ids) {
      if (id === ownerId) continue;
      // Denied the id it carries — and the fallback with it, since resume-latest
      // in that directory resolves to the very session the owner is replaying.
      sessionId.add(id);
      resumeLatest.add(id);
    }
  }
  const heldSessionKeys = new Set<string>([...holderIdsBySession.keys(), ...liveOwnedSessions]);
  return { resumeLatest, sessionId, heldSessionKeys };
}

/**
 * The only agent whose resume-latest fallback can be resolved to a name before
 * launch. Claude's `--continue` and Gemini's `-r latest` have no equivalent
 * read-only index to ask, so they keep the anonymous fallback.
 */
const CODEX_AGENT_ID = "codex";

/**
 * Name the conversation a pane's resume-latest fallback is about to open, so it
 * launches as `codex resume <id>` rather than `codex resume --last` (#12178).
 *
 * `--last` leaves the pane running a session Daintree never learns the id of,
 * which is how the id was lost to begin with: the next teardown scrape becomes
 * the only capture path all over again. Asking Codex's own index which session
 * `--last` resolves to freezes that choice — the same conversation, on the
 * record from the moment the PTY exists.
 *
 * Deliberately narrow. Only a pane that is actually going to run the fallback
 * asks: one already carrying an exact id resumes that instead, and one the
 * election suppressed must not learn what the winner is holding, since the
 * whole point of suppressing it was to keep a second writer off that transcript.
 * Every failure is answered with `undefined`, which is today's behaviour.
 *
 * Which is also why a pane with its own `CODEX_HOME` is skipped outright. The
 * app-server answers from MAIN's profile while the pane spawns against its own
 * (the captured launch env is replayed on respawn, #10922), so a hit there
 * names a session the pane cannot open — and unlike `--last`, which resolves to
 * nothing and falls through, that id would be recorded and replayed on every
 * later restore. It is the one case where naming the session could be worse
 * than leaving it anonymous, so it does not run at all.
 */
async function resolveNamedResumeLatestSession(
  saved: TerminalState,
  kind: PanelKind,
  searchCwd: string,
  allowResumeLatest: boolean
): Promise<string | undefined> {
  if (!allowResumeLatest || saved.agentSessionId) return undefined;
  const agentId = resolveRespawnAgentId(saved, kind);
  if (agentId !== CODEX_AGENT_ID) return undefined;
  // The same capability probe the election and the respawn builder use, so a
  // Codex build whose config drops the fallback can't be queried for one.
  if (buildResumeLatestCommand(agentId) === undefined) return undefined;
  // The launch env is captured and persisted (#10922), so a pane that ever ran
  // under a redirected profile still carries it here — preset envs included.
  if (Object.keys(saved.env ?? {}).some((key) => key.toUpperCase() === "CODEX_HOME")) {
    return undefined;
  }
  // The folder the conversation began in, not where a moved pane will run:
  // Codex's index files it under the former (#12434).
  const cwd = searchCwd;
  if (!cwd) return undefined;

  try {
    return (await codexClient.resolveResumeLatestSession({ cwd })) ?? undefined;
  } catch {
    // A restore that can't reach main still has a pane to bring back.
    return undefined;
  }
}

/**
 * Which held panes restore can name a conversation for from their launch
 * prompts (#15269), and the answer once main has it.
 */
interface CodexRestoreMatchPlan {
  /** Saved panes whose respawn waits on {@link matches}. */
  paneIds: ReadonlySet<string>;
  /**
   * Saved pane id → the conversation its launch prompt names, already claimed.
   * Asked of main once, by the first pane that can use the answer.
   */
  matches: () => Promise<ReadonlyMap<string, string>>;
}

const NO_CODEX_RESTORE_MATCHES: CodexRestoreMatchPlan = {
  paneIds: new Set(),
  matches: () => Promise.resolve(new Map()),
};

// What the IPC op accepts, so a request that would be refused is never sent.
const MATCH_KEY_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MATCH_MAX_SCOPES = 64;
const MATCH_MAX_PANES_PER_SCOPE = 256;
const MATCH_MAX_EXCLUDED = 1024;

/**
 * The pane's own Codex profile: `undefined` for main's default, `null` for a
 * redirect that can't be named to main safely, which takes the pane out.
 */
function codexHomeOf(env: TerminalState["env"]): string | null | undefined {
  if (!env) return undefined;
  const key = Object.keys(env).find((name) => name.toUpperCase() === "CODEX_HOME");
  if (key === undefined) return undefined;
  const value = env[key];
  if (typeof value !== "string" || value.length > 4096 || value.includes("\0")) return null;
  const absolute =
    value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");
  return absolute ? value : null;
}

async function launchPromptHash(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(launchPromptMatchText(text))
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Name the conversation of each Codex pane restore would hold because several
 * began in one folder without a saved id (#15269), when its launch prompt
 * points at exactly one thread there.
 *
 * Planned right after the election, before any task dispatches, and asked of
 * main once for the whole restore: a pane's answer depends on every other
 * claimant in its folder, so the panes can't be matched one at a time. Two kinds of pane ask:
 * one the election just denied the folder's resume-latest slot, and one an
 * earlier restore held for the same reason with nothing in hand — the case of
 * anyone who came back to a row of them before this existed. Every other Codex
 * pane with a prompt on record goes along as a claimant only, so a thread it
 * might own is never handed to someone else. A folder is left out entirely
 * where a rival can't be counted: a live PTY with no id, a pane the bulk probe
 * didn't report or found alive in another workspace, a pane under a profile
 * that can't be named to main, or one whose prompt record was cut at its cap,
 * which no digest can stand in for.
 *
 * Only a launch prompt kept whole is evidence. A sent one may follow whatever
 * was typed by hand, and one starting with `-` reached the CLI as an option.
 * A sibling with no prompt on record is the one rival left uncounted, because
 * holding a folder for it would hold every folder an agent was started in by
 * hand. Taking its thread needs two things at once: it was handed this pane's
 * exact launch prompt some other way (typed, or broadcast after a bare
 * launch) within minutes of this launch, and this pane's own thread is
 * missing, since otherwise both match and the pane is held as ambiguous.
 * Each prompt crosses as a digest of the form the CLI received, so no
 * conversation text leaves the renderer.
 *
 * Matches are claimed in `claimedSessionKeys` the moment they arrive, all at
 * once, so the order panes reach their respawn can't decide who keeps what. A
 * failed lookup answers nothing, which leaves every pane held as it would have
 * been.
 */
function planCodexRestoreMatches(
  panels: readonly (TerminalState | undefined)[],
  context: {
    projectRoot: string;
    projectId: string | null;
    backendTerminalMap: Map<string, BackendTerminalInfo>;
    prefetchedReconnectResults?: Record<string, TerminalReconnectResult>;
  },
  resumeSuppression: ResumeSuppression,
  claimedSessionKeys: Set<string>
): CodexRestoreMatchPlan {
  if (buildResumeLatestCommand(CODEX_AGENT_ID) === undefined) return NO_CODEX_RESTORE_MATCHES;

  interface Entry {
    scope: string;
    cwd: string;
    codexHome?: string;
    key: string;
    at: number;
    text: string;
    resolve: boolean;
  }
  const entries: Entry[] = [];
  const savedIds = new Set<string>();
  // Folders where a live Codex PTY runs a conversation nobody knows the id of.
  const blockedScopes = new Set<string>();
  // Folders where a sibling will launch `--last`.
  const latestScopes = new Set<string>();
  const exclude = new Set<string>();

  for (const saved of panels) {
    if (saved === undefined || isSmokeTestTerminalId(saved.id)) continue;
    savedIds.add(saved.id);
    const backendTerminal = context.backendTerminalMap.get(saved.id);
    const prefetched = context.prefetchedReconnectResults?.[saved.id];
    const livePrefetch =
      backendTerminal === undefined && prefetched?.exists === true && prefetched.hasPty === true
        ? prefetched
        : undefined;
    const record = backendTerminal ?? livePrefetch;
    const kind = record?.kind ?? inferKind(saved, context.projectId);
    if (kind === "assistant" || !panelKindHasPty(kind)) continue;
    const savedAgentId = resolveRespawnAgentId(saved, inferKind(saved, context.projectId));

    if (record !== undefined) {
      if (record.hasPty === false) continue;
      const liveAgentId = resolveAgentId(record.launchAgentId, savedAgentId);
      if (liveAgentId !== CODEX_AGENT_ID) continue;
      const liveSessionId = record.agentSessionId ?? saved.agentSessionId;
      if (liveSessionId) {
        exclude.add(liveSessionId);
      } else {
        blockedScopes.add(
          resumeScopeKey(
            liveAgentId,
            conversationScopeCwd(saved, liveAgentId) || record.cwd || context.projectRoot
          )
        );
      }
      continue;
    }

    if (savedAgentId !== CODEX_AGENT_ID) continue;
    const cwd = conversationScopeCwd(saved, savedAgentId) || context.projectRoot;
    const scope = resumeScopeKey(savedAgentId, cwd);
    // Unprobed, its own reconnect may yet find it running something other than
    // what the snapshot says; alive in another workspace, it is running now.
    if (prefetched === undefined || prefetched.conflict === true) {
      blockedScopes.add(scope);
      continue;
    }
    if (saved.agentSessionId) {
      exclude.add(saved.agentSessionId);
      continue;
    }
    const recovery = sanitizeRestoreRecovery(saved.restoreRecovery);
    if (recovery?.sessionId) exclude.add(recovery.sessionId);
    if (recovery === undefined && !resumeSuppression.resumeLatest.has(saved.id)) {
      latestScopes.add(scope);
    }

    const prompt = sanitizeFirstPrompt("firstPrompt" in saved ? saved.firstPrompt : undefined);
    if (!prompt || prompt.at <= 0) continue;
    const codexHome = codexHomeOf(saved.env);
    if (prompt.truncated || codexHome === null || !MATCH_KEY_PATTERN.test(saved.id)) {
      blockedScopes.add(scope);
      continue;
    }
    const held =
      recovery === undefined
        ? resumeSuppression.resumeLatest.has(saved.id)
        : recovery.reason === "sibling-owns-resume-latest-slot" &&
          recovery.sessionId === undefined &&
          !recovery.awaitingDestination;
    entries.push({
      scope,
      cwd,
      ...(codexHome !== undefined && { codexHome }),
      key: saved.id,
      at: prompt.at,
      text: prompt.text,
      resolve:
        held && prompt.via === "launch" && !launchPromptMatchText(prompt.text).startsWith("-"),
    });
  }

  // A live PTY the snapshot doesn't know about is a claimant all the same.
  for (const [id, record] of context.backendTerminalMap) {
    if (savedIds.has(id) || record.hasPty === false) continue;
    if (resolveAgentId(record.launchAgentId) !== CODEX_AGENT_ID) continue;
    if (record.agentSessionId) {
      exclude.add(record.agentSessionId);
    } else {
      blockedScopes.add(resumeScopeKey(CODEX_AGENT_ID, record.cwd || context.projectRoot));
    }
  }

  const groups = new Map<string, Entry[]>();
  for (const entry of entries) {
    if (blockedScopes.has(entry.scope)) continue;
    const groupKey = resumeKey(entry.scope, entry.codexHome ?? "");
    const group = groups.get(groupKey);
    if (group) group.push(entry);
    else groups.set(groupKey, [entry]);
  }
  // Every group goes, not only the asking ones: a claimant under another
  // spelling of the same profile or folder still has to be counted.
  const sending = [...groups.values()];
  const excluded = [...exclude].filter((id) => MATCH_KEY_PATTERN.test(id));
  const paneIds = new Set(
    sending
      .flat()
      .filter((entry) => entry.resolve)
      .map((entry) => entry.key)
  );
  if (
    paneIds.size === 0 ||
    sending.length > MATCH_MAX_SCOPES ||
    sending.some((group) => group.length > MATCH_MAX_PANES_PER_SCOPE) ||
    excluded.length > MATCH_MAX_EXCLUDED
  ) {
    return NO_CODEX_RESTORE_MATCHES;
  }

  const lookUp = async (): Promise<ReadonlyMap<string, string>> => {
    const scopes = await Promise.all(
      sending.map(async (group): Promise<CodexRestoreMatchScope> => {
        const first = group[0]!;
        const panes = await Promise.all(
          group.map(async (entry): Promise<CodexRestoreMatchPane> => ({
            key: entry.key,
            promptHash: await launchPromptHash(entry.text),
            at: entry.at,
            resolve: entry.resolve,
          }))
        );
        return {
          cwd: first.cwd,
          ...(first.codexHome !== undefined && { codexHome: first.codexHome }),
          ...(latestScopes.has(first.scope) && { reserveLatest: true }),
          panes,
        };
      })
    );
    const result = await codexClient.matchRestoreSessions({ scopes, exclude: excluded });
    const claimed = new Map<string, string>();
    for (const { key, sessionId } of result.matches) {
      if (!paneIds.has(key) || claimed.has(key)) continue;
      const sessionKey = resumeKey(CODEX_AGENT_ID, sessionId);
      // Something reached this conversation first: the pane stays held.
      if (claimedSessionKeys.has(sessionKey)) continue;
      claimedSessionKeys.add(sessionKey);
      claimed.set(key, sessionId);
    }
    return claimed;
  };
  let pending: Promise<ReadonlyMap<string, string>> | undefined;
  return {
    paneIds,
    matches: () => (pending ??= lookUp().catch((): ReadonlyMap<string, string> => new Map())),
  };
}

/**
 * Rebase a restore arg's `cwd` from a moved worktree's old root to its new one.
 * No-op when the panel's worktree didn't move or the arg carries no cwd. Used on
 * the surviving-PTY paths, whose cwd comes from the live backend record (the old
 * path) rather than the already-rebased `saved.cwd` (#11388).
 */
function rebaseMovedArgsCwd(
  args: { cwd?: string },
  move: { oldRoot: string; newRoot: string } | undefined
): void {
  if (move === undefined || typeof args.cwd !== "string") return;
  args.cwd = rebaseAbsolutePath(args.cwd, move.oldRoot, move.newRoot);
}

export interface PanelRestoreContext {
  addPanel: AddPanelFn;
  withHydrationBatch: (run: () => Promise<void>) => Promise<void>;
  backendTerminalMap: Map<string, BackendTerminalInfo>;
  /**
   * Bulk-prefetched `terminal:reconnect` probe results keyed by saved panel id
   * (#10390). When a saved id is present here, `reconnectWithTimeout` consumes
   * the prefetched result instead of firing a per-panel IPC inside the
   * serialized spawn queue. Absent ids fall back to the individual probe.
   */
  prefetchedReconnectResults?: Record<string, TerminalReconnectResult>;
  terminalSizes: Record<string, { cols: number; rows: number }>;
  /**
   * The saved selection exactly as persisted — one app-global field shared by
   * every workspace, so in a worktree-less view it names another project's
   * worktree. Read `effectiveActiveWorktreeId` inside the phase, never this:
   * that local folds in {@link workspaceHasWorktreesPromise} once, so no
   * consumer can forget the gate.
   */
  activeWorktreeId: string | null;
  /**
   * Whether the workspace being restored can have git worktrees at all. `false`
   * for a scratch and for a folder opened without git (#11405): no panel there
   * may carry a `worktreeId`, so every restore path normalizes it away rather
   * than re-homing onto — or preserving — an id that belongs to some other
   * workspace. Without this the app-global saved `activeWorktreeId` (and any
   * id a previous run persisted onto a panel) restores panels into a worktree
   * bucket the grid never renders: a live PTY with no visible panel.
   *
   * A promise because only the workspace host can distinguish a folder with no
   * repository from one whose host has not reported yet, and the project row's
   * `gitBacked` column answers NULL for both a real repository and one never
   * classified (#11650). Awaiting costs nothing: every consumer below already
   * sits behind an await of `worktreesPromise`, which resolves from the same
   * fetch. Resolves `true` whenever the answer is unknown, so the boot race
   * keeps its saved state (#11234).
   */
  workspaceHasWorktreesPromise: Promise<boolean>;
  projectRoot: string;
  /**
   * Identity of the project being restored INTO, as distinct from
   * {@link projectRoot}, which is its path. A plugin-contributed panel kind is
   * persisted portably and re-qualified against this (#12280), so a layout
   * written under one project identity resolves under whichever one opens it.
   * `null` for a restore with no project in scope: `requalifyPersistedKind`
   * then qualifies a project-local kind against an unresolvable sentinel
   * project rather than leaving it portable, where it would alias onto an
   * installed global plugin's kind. The panel reaches the missing-plugin
   * placeholder with its state intact, as an uninstalled plugin's would.
   */
  projectId: string | null;
  agentSettings: AgentSettings | undefined;
  clipboardDirectory: string | undefined;
  projectPresetsByAgent: Record<string, AgentPreset[]>;
  worktreesPromise: Promise<WorktreeState[] | null>;
  /**
   * A fresh read of the worktree list, for a pane only a list can place when
   * {@link worktreesPromise} came back unready (#18009). Asked once per pass,
   * shared by every pane that needs it, and `null` when no list came in time.
   * Absent, those panes are held rather than started in a folder they may
   * have been moved out of.
   */
  rereadWorktrees?: () => Promise<WorktreeState[] | null>;
  restoreTerminalOrder?: RestoreTerminalOrderFn;
  safeMode: boolean;
  /**
   * Saved id of the panel the user last had on screen (the head of the
   * per-project MRU list, see #10527). A matching PTY panel jumps to the front
   * of the restore queue ahead of the active-worktree priority tier, so the
   * terminal the user was actually looking at reconnects first instead of
   * waiting behind background batches. `undefined` (no MRU, or a non-terminal
   * MRU head) degrades cleanly to the existing worktree/recency ordering.
   */
  visiblePanelId?: string;
  /**
   * Active resource profile, read once by the caller (#10528). Scales the
   * staggered PTY restore batch size and inter-batch delay via
   * `getRestoreBatchParams` so capable machines restore faster. Defaults to
   * `balanced` when omitted.
   */
  resourceProfile?: ResourceProfile;
  logHydrationInfo: (message: string, context?: Record<string, unknown>) => void;
}

interface PanelRestoreTaskEntry {
  priority: number;
  isPty: boolean;
  execute: () => Promise<void>;
}

export interface PanelRestorePhaseResult {
  restoreTasks: TerminalRestoreTask[];
  /**
   * Sparse map of saved panel id → restored panel id, populated only for
   * panels whose restored id differs from their saved id (e.g. a PTY panel
   * whose reconnect timed out and was respawned with a freshly generated id,
   * see #10440). Consumers that reference saved ids — notably tab-group
   * hydration — must remap through this before validating against live ids,
   * or the membership is silently filtered out and the group destroyed.
   * Empty when every panel restored under its original saved id.
   */
  savedIdToRestoredId: Map<string, string>;
  /**
   * Worktree ids that are confirmed gone but still hold a restored panel whose
   * PTY survived, so each needs a deleted-worktree row to live on (#11911).
   *
   * Only surviving PTYs qualify. A cold respawn boots a NEW process and can
   * pick any live worktree, so it re-homes as before — recording a row for one
   * would resurrect a dead worktree in the sidebar for a session that never
   * ran there. Empty when nothing was stranded, which is the common case.
   */
  ghostedWorktreeIds: Set<string>;
  /**
   * Every agent pane this pass started again from its snapshot (#17883), in
   * saved order, with what its launch did with its conversation. Panes that
   * reattached to a surviving PTY are not here: nothing stopped them.
   */
  wakeCandidates: WakeCandidate[];
}

/**
 * Restore saved panels (3-phase executor: non-PTY concurrent, priority PTY
 * sequential, background PTY staggered) and append orphan backend terminals.
 *
 * Load-bearing constraints (see #4911, #4945, #5087):
 *  - `backendTerminalMap` is mutated by reference; orphan detection depends
 *    on the surviving entries after the saved-panels loop.
 */
const MRU_TERMINAL_PREFIX = "terminal:";

/**
 * The saved panel id the per-project MRU names as last on screen, for the
 * `visiblePanelId` tier (#10527). Non-PTY panels share the `terminal:` key
 * (#13763) but can never take that PTY-only tier, so they are skipped — the
 * result is the head the list had before they were recorded. A `worktree:`
 * entry ahead of every PTY panel still yields `undefined`.
 */
export function resolveVisiblePanelId(
  mruList: readonly unknown[] | undefined,
  isNonPtyPanel: (savedId: string) => boolean
): string | undefined {
  for (const entry of mruList ?? []) {
    if (typeof entry !== "string" || !entry.startsWith(MRU_TERMINAL_PREFIX)) return undefined;
    const savedId = entry.slice(MRU_TERMINAL_PREFIX.length);
    if (!isNonPtyPanel(savedId)) return savedId;
  }
  return undefined;
}

export async function restorePanelsPhase(
  savedPanels: TerminalState[] | undefined,
  ctx: PanelRestoreContext
): Promise<PanelRestorePhaseResult> {
  const {
    addPanel,
    withHydrationBatch,
    backendTerminalMap,
    prefetchedReconnectResults,
    terminalSizes,
    activeWorktreeId,
    workspaceHasWorktreesPromise,
    projectRoot,
    projectId,
    agentSettings,
    clipboardDirectory,
    projectPresetsByAgent,
    worktreesPromise,
    rereadWorktrees,
    restoreTerminalOrder,
    safeMode,
    visiblePanelId,
    resourceProfile,
    logHydrationInfo,
  } = ctx;

  // Resolved once, up front, and folded straight into the active id every
  // consumer below reads. Per-consumer gating was the alternative and it is a
  // trap: the raw app-global id also feeds the restore-ordering comparison at
  // `isActiveWorktree`, where forgetting the gate silently changes which panels
  // restore first rather than failing loudly. One derived value cannot be
  // read past.
  //
  // Near-free rather than free: the PTY paths (through
  // `resolveRestoredWorktreeId`) and the orphan phase already await
  // `worktreesPromise`, which settles from the same fetch, so the usual restore
  // already carried this wait. What it does add is a wait for a workspace whose
  // panels are ALL non-PTY, which previously recreated without touching the
  // list. Accepted: those panels are cheap to recreate, hydration awaits the
  // same fetch before it finishes regardless, and the alternative is attributing
  // them to another project's worktree.
  const workspaceHasWorktrees = await workspaceHasWorktreesPromise;
  const effectiveActiveWorktreeId = workspaceHasWorktrees ? activeWorktreeId : null;

  await loadSavedPanesPluginAgents(savedPanels, projectId);

  const restoreTasks: TerminalRestoreTask[] = [];
  const savedIdToRestoredId = new Map<string, string>();
  // Adaptive staggered-restore params scaled to the machine's resource
  // profile (#10528). One source of truth for both the background and orphan
  // PTY phases below.
  const { batchSize: restoreBatchSize, delayMs: restoreBatchDelayMs } =
    getRestoreBatchParams(resourceProfile);

  // A panel can outlive its worktree (#11232): deleting a worktree leaves its
  // terminals running, and the sidebar row that holds them is in-memory only.
  // So a saved panel may point at a worktree that no longer exists, and both
  // the grid and the dock filter by the active worktree — restoring it as-is
  // would leave a live PTY on screen nowhere, unreachable even to close.
  // Re-home those to the active worktree instead.
  //
  // The id set is derived once and awaited at each use. `worktreesPromise` is
  // already in flight (the orphan phase below awaits the same one), so this
  // costs a microtask per panel once resolved — and unlike sampling a variable
  // the loader may not have filled yet, it cannot silently skip the re-home.
  //
  // An empty list counts as unknown, not as "every worktree is gone" (#11234).
  // Hydration races backend init by design, and `worktree.getAll()` answers []
  // while the window's workspace host is still registering. A successful git
  // enumeration never yields zero — `git worktree list` always reports the main
  // worktree — so [] only ever means "not ready", never a real count. Treating
  // it as authoritative re-homed every panel to the active worktree, and the
  // save loop then persisted that, compounding across restarts.
  // A single memoized correlation context off the in-flight worktree list,
  // shared by the known-id guard and the worktree-move remap below (#11388).
  let worktreeMoveContextPromise: Promise<WorktreeMoveContext | null> | null = null;
  const getWorktreeMoveContext = (): Promise<WorktreeMoveContext | null> => {
    worktreeMoveContextPromise ??= worktreesPromise.then((list) => buildWorktreeMoveContext(list));
    return worktreeMoveContextPromise;
  };
  const getKnownWorktreeIds = async (): Promise<Set<string> | null> => {
    const ctx = await getWorktreeMoveContext();
    return ctx?.knownIds ?? null;
  };
  // Only re-home onto the active worktree when it is itself live. With a
  // complete, authoritative list (#11387) an activeWorktreeId absent from
  // `known` is a deleted/stale selection, so re-homing onto it would strand
  // the panel on a dead worktree — worse than keeping the saved id, which the
  // boot's own active-selection fallback (index.ts) repairs on this and the
  // next boot.
  //
  // An unknown list (null) can't vouch for it either: the id is app-global, so
  // it may be another project's, and a panel filed there is out of reach once
  // this one's worktrees arrive. Left unassigned, it is filed under main then
  // (`adoptUnassignedGridPanels`, #18591).
  const getRehomeTarget = async (): Promise<string | undefined> => {
    if (effectiveActiveWorktreeId === null) return undefined;
    const known = await getKnownWorktreeIds();
    return known?.has(effectiveActiveWorktreeId) ? effectiveActiveWorktreeId : undefined;
  };
  const resolveRestoredWorktreeId = async (
    worktreeId: string | undefined
  ): Promise<string | undefined> => {
    // A workspace with no worktrees has no valid id to hold, so both halves of
    // the resolution below are wrong there: the re-home target would be another
    // workspace's worktree, and a saved id could only be one a buggy earlier run
    // stamped on. Normalize to none — the worktree-less bucket the grid renders
    // when nothing is selected.
    if (!workspaceHasWorktrees) return undefined;
    const known = await getKnownWorktreeIds();
    const rehomeTarget = await getRehomeTarget();
    // No saved worktree (undefined, or a corrupt empty string): fall to the
    // validated active worktree, or leave it unset rather than guess onto a
    // dead id — never echo back the falsy saved value.
    if (!worktreeId) return rehomeTarget;
    // With no worktree list there is nothing to check the id against, so
    // re-homing would be a guess — keep what was saved.
    if (known === null || known.has(worktreeId)) return worktreeId;
    return rehomeTarget ?? worktreeId;
  };

  // Worktrees proven gone that still hold a surviving PTY (#11911). Reported
  // out of the phase so hydration can give each one a deleted-worktree row.
  const ghostedWorktreeIds = new Set<string>();
  const wakeCandidates: Array<{ index: number; candidate: WakeCandidate }> = [];

  /**
   * Where a panel goes when its PTY outlived the worktree it was launched in.
   *
   * Re-homing is wrong for these: the process is still running in the deleted
   * directory, so moving the panel under a live worktree hides that fact and
   * throws away the only record of where the run came from. Worse, it erases
   * the row `deletedWorktreeCleanup` needs in order to ever retire the
   * survivors — which is how five finished agents can sit in a project for
   * hours, counted as needing input and reachable from nowhere.
   *
   * Keeping the dead id is only safe because a row is recorded for it: without
   * one, `cleanupOrphanedTerminals` treats the panel as orphaned and removes
   * it. The two changes are a pair.
   *
   * Everything else defers to {@link resolveRestoredWorktreeId}, including the
   * unknown-list case — a `null` list is "not ready", never proof of absence
   * (#11235), and ghosting off it would bury every live worktree in the
   * project behind a deleted row.
   */
  const resolveSurvivingPtyWorktreeId = async (
    worktreeId: string | undefined
  ): Promise<string | undefined> => {
    if (!workspaceHasWorktrees || !worktreeId) {
      return resolveRestoredWorktreeId(worktreeId);
    }
    const known = await getKnownWorktreeIds();
    if (known === null || known.has(worktreeId)) {
      return resolveRestoredWorktreeId(worktreeId);
    }
    ghostedWorktreeIds.add(worktreeId);
    return worktreeId;
  };

  if (savedPanels && savedPanels.length > 0) {
    // #11388: a worktree move (`git worktree move` or an external relocation)
    // changes its path-derived id while its stable `.git/worktrees/<name>`
    // handle is preserved. Remap panels whose worktree moved — matched via the
    // gitDir persisted with each panel — to the worktree's new id (rebasing
    // cwd/filePath) BEFORE anything keys off saved.worktreeId, so a moved
    // worktree's panels stay put instead of being treated as deleted. Legacy
    // snapshots without a stored gitDir, and genuinely-deleted worktrees, are
    // left untouched here and handled by resolveRestoredWorktreeId's re-home
    // below. The context is null when the list isn't ready (#11234), so this is
    // a no-op in that race — identical to the pre-#11388 behavior.
    // Skip the correlation — and its worktree-list await — entirely when no
    // saved panel even carries a gitDir handle. Legacy snapshots and
    // browser-only sessions then restore without waiting on worktree
    // enumeration, preserving the pre-#11388 time-to-first-panel.
    const anyMoveCandidate = savedPanels.some(
      (saved) =>
        saved !== undefined && saved.worktreeId !== undefined && saved.worktreeGitDir !== undefined
    );
    const moveContext = anyMoveCandidate ? await getWorktreeMoveContext() : null;
    // old→new root per remapped panel, so the surviving-PTY paths below (which
    // take cwd from the live backend record, not saved.cwd) can rebase it too.
    const movedRootsById = new Map<string, { oldRoot: string; newRoot: string }>();
    const panels = moveContext
      ? savedPanels.map((saved) => {
          if (saved === undefined) return saved;
          const patch = resolveWorktreeMovePatch(saved, moveContext);
          if (!patch) return saved;
          if (saved.worktreeId !== undefined) {
            movedRootsById.set(saved.id, { oldRoot: saved.worktreeId, newRoot: patch.worktreeId });
          }
          return {
            ...saved,
            ...patch,
            // A pending dock restore names the worktree the panel was docked
            // with, so it follows the same move.
            ...(saved.worktreeId !== undefined &&
              saved.pendingDockWorktreeId === saved.worktreeId && {
                pendingDockWorktreeId: patch.worktreeId,
              }),
          };
        })
      : savedPanels;

    // Build a single-pass map of worktreeId → highest lastActiveAt across saved
    // panels. The restore predicate uses this to promote each non-active
    // worktree's most-recently-focused panel to the priority sequential tier,
    // matching browser tab-restore behavior. Panels without a worktreeId are
    // excluded — they never participate in per-worktree promotion. Old
    // snapshots (no lastActiveAt stamp) leave a worktree with no entry in the
    // map, which short-circuits promotion below via `!== undefined`.
    // `Number.isFinite` rejects NaN and ±Infinity so corrupted persisted
    // values never seed the map with values that would silently mis-promote.
    const maxLastActiveAtByWorktree = new Map<string, number>();
    for (const saved of panels) {
      if (saved === undefined) continue;
      if (saved.worktreeId === undefined) continue;
      if (!Number.isFinite(saved.lastActiveAt) || (saved.lastActiveAt ?? 0) <= 0) continue;
      const ts = saved.lastActiveAt as number;
      const current = maxLastActiveAtByWorktree.get(saved.worktreeId);
      if (current === undefined || ts > current) {
        maxLastActiveAtByWorktree.set(saved.worktreeId, ts);
      }
    }

    const resumeOnRestart = resolveResumeOnRestart(agentSettings);
    // One time for every pane this pass rebuilds (#14017).
    const restoredAt = Date.now();

    // Decide which panes may resume what, before any restore task runs. At most
    // one pane per (agent, cwd) may use the agent's resume-latest fallback, none
    // may where a sibling already holds a session in that directory, and only one
    // pane may replay a given session id. That fallback resolves to the most
    // recent session in scope (`codex resume --last`, `claude --continue`), so
    // panes sharing a directory would otherwise all reopen the SAME conversation
    // (#11461). Computed synchronously over static saved fields: same-tier tasks
    // run concurrently via Promise.allSettled, so a check-and-claim inside the
    // closures would race (the hazard already fixed once for restart, #11052).
    // Only suppressions are recorded, so a lone candidate in an unclaimed scope —
    // the common single-pane case — is never touched.
    const resumeSuppression = electResumeSuppression(panels, {
      projectRoot: projectRoot || "",
      projectId,
      backendTerminalMap,
      prefetchedReconnectResults,
    });
    // Sessions a lookup resolves are claimed here as they arrive. Restore tasks
    // run concurrently, so two panes whose folders are spelled differently can
    // be told the same conversation; the check and the claim sit between two
    // awaits, so the first one to arrive keeps it and the other stays off it.
    const claimedSessionKeys = new Set(resumeSuppression.heldSessionKeys);
    const codexRestoreMatches = planCodexRestoreMatches(
      panels,
      {
        projectRoot: projectRoot || "",
        projectId,
        backendTerminalMap,
        prefetchedReconnectResults,
      },
      resumeSuppression,
      claimedSessionKeys
    );

    /**
     * Where a respawning pane of an agent that resumes across directories
     * starts, and where its conversation lives (#12434). Only the respawn path
     * asks: a surviving PTY is already running wherever it is running.
     */
    // The list a second look found when the first wasn't ready (#18009), so
    // the panes it places are seen where it says, not kept under filings only
    // the empty first answer couldn't disprove.
    let rereadList: WorktreeState[] | null = null;
    const resolveColdLaunch = async (
      saved: TerminalState
    ): Promise<NonNullable<BuildArgsForRespawnOptions["coldLaunch"]>> => {
      const conversationCwd = sanitizeConversationCwd(saved.conversationCwd);
      const launchCwd = saved.cwd || projectRoot || "";
      const origin = conversationCwd || saved.cwd;
      const savedRecovery = sanitizeRestoreRecovery(saved.restoreRecovery);
      if (savedRecovery !== undefined) {
        // A held pane keeps the directory it was held with. Its filing may be a
        // re-home onto whatever worktree was active, and that is placement,
        // not a choice of where to run — unless the worktree it was filed
        // under has gone since, which puts the choice back to the user.
        const filingGone =
          workspaceHasWorktrees && isFilingUnavailable(saved.worktreeId, await worktreesPromise);
        if (savedRecovery.awaitingDestination || filingGone) {
          return {
            cwd: (filingGone ? origin : saved.cwd) || launchCwd,
            ...(!filingGone && { conversationCwd }),
            awaitingDestination: true,
          };
        }
        return { cwd: launchCwd, conversationCwd };
      }
      let target: ColdLaunchTarget = workspaceHasWorktrees
        ? resolveColdLaunchTarget({ ...saved, conversationCwd }, await worktreesPromise)
        : { kind: "unchanged" };
      if (target.kind === "unconfirmed") {
        // The list wasn't ready and only it can say where this pane belongs
        // (#18009). Ask again; a list that still doesn't come holds a pane
        // running outside its filing, and starts one inside it where it was.
        const reread = (await rereadWorktrees?.()) ?? null;
        if (reread !== null && reread.length > 0) rereadList = reread;
        const confirmed = resolveColdLaunchTarget({ ...saved, conversationCwd }, reread);
        target =
          confirmed.kind === "unconfirmed" && !confirmed.holdIfUnknown
            ? { kind: "unchanged" }
            : confirmed;
      }
      if (target.kind === "destination-unavailable" || target.kind === "unconfirmed") {
        // Nothing runs until the user picks, and the folder the conversation
        // began in is the one choice that is always theirs to keep — not a
        // directory an earlier move landed in, which may be the one that's gone.
        return { cwd: origin || launchCwd, awaitingDestination: true };
      }
      const cwd = target.kind === "moved" ? target.cwd : launchCwd;
      return {
        cwd,
        conversationCwd: origin && cwd && !isSameDirectory(origin, cwd) ? origin : undefined,
        ...(target.worktreeId !== undefined && { worktreeId: target.worktreeId }),
      };
    };

    const panelTasks: PanelRestoreTaskEntry[] = [];
    const restoredIdsByIndex = new Map<number, string>();

    for (let savedIndex = 0; savedIndex < panels.length; savedIndex++) {
      const saved = panels[savedIndex];
      if (saved === undefined) continue;
      if (isSmokeTestTerminalId(saved.id)) {
        logHydrationInfo(`Skipping smoke test terminal snapshot: ${saved.id}`);
        continue;
      }

      const savedWorktreeId = saved.worktreeId ?? null;
      const isActiveWorktree = savedWorktreeId === effectiveActiveWorktreeId;
      // A non-active worktree's last-focused panel earns priority restore so
      // each worktree's last active panel reactivates quickly on return.
      const isMostRecentInOtherWorktree =
        !isActiveWorktree &&
        saved.worktreeId !== undefined &&
        Number.isFinite(saved.lastActiveAt) &&
        (saved.lastActiveAt ?? 0) > 0 &&
        saved.lastActiveAt === maxLastActiveAtByWorktree.get(saved.worktreeId);

      // Determine isPty at task-build time so we can partition tasks
      // for concurrent (non-PTY) vs staggered (PTY) execution.
      const backendTerminal = backendTerminalMap.get(saved.id);
      let taskIsPty: boolean;
      if (backendTerminal) {
        taskIsPty = true;
      } else {
        const inferredKind = inferKind(saved, projectId);
        taskIsPty = inferredKind === "assistant" ? false : panelKindHasPty(inferredKind);
      }

      // The panel the user last had on screen (per-project MRU head, #10527)
      // jumps to a dedicated priority `-1` tier ahead of the active-worktree
      // queue, so the terminal they were actually looking at reconnects first.
      // Gated on `taskIsPty`: the `-1` tier only reorders PTY spawning, so a
      // visible non-PTY panel stays on the concurrent non-PTY path.
      const isVisible = taskIsPty && visiblePanelId !== undefined && saved.id === visiblePanelId;
      // A parked panel is never on screen, so it waits for the last tier
      // whatever worktree it belongs to.
      const isParked = saved.location === "background";
      const priority = isParked
        ? 1
        : isVisible
          ? -1
          : isActiveWorktree || isMostRecentInOtherWorktree
            ? 0
            : 1;

      const capturedIndex = savedIndex;
      panelTasks.push({
        priority,
        isPty: taskIsPty,
        execute: async () => {
          if (backendTerminal) {
            // Skip dead agent backend terminals — they create phantom idle panels.
            const isDeadAgentBackend =
              backendTerminal.hasPty === false &&
              resolveAgentId(backendTerminal.launchAgentId) !== undefined;
            if (isDeadAgentBackend) {
              logHydrationInfo(`Skipping dead agent backend terminal: ${backendTerminal.id}`);
              backendTerminalMap.delete(saved.id);
              return;
            }

            logHydrationInfo(`Reconnecting to terminal: ${saved.id}`);

            const args = buildArgsForBackendTerminal(backendTerminal, saved, projectRoot || "");
            // Assign to the active worktree when the terminal has no worktree.
            // A named-but-deleted worktree keeps its id instead: the PTY is
            // still alive in it, and it earns a deleted-worktree row (#11911).
            args.worktreeId = await resolveSurvivingPtyWorktreeId(args.worktreeId);
            // A surviving backend PTY reports its live (old-path) cwd; rebase it
            // onto the moved worktree's new root so persisted state and a later
            // respawn don't reference the vanished path (#11388).
            rebaseMovedArgsCwd(args, movedRootsById.get(saved.id));
            // Born on the PTY's own grid, not 80×24 — the reconnected PTY is
            // already there and a hidden-worktree pane never gets fitted
            // (#11718).
            args.initialTerminalGeometry = resolveRestoreGeometry(
              backendTerminal,
              terminalSizes,
              saved.id
            );
            const location = args.location as "grid" | "dock";
            parkIfSavedInBackground(args, saved);

            logHydrationInfo(`[HYDRATION] Adding terminal from backend:`, {
              id: backendTerminal.id,
              kind: args.kind,
              launchAgentId: args.launchAgentId,
              location,
              worktreeId: args.worktreeId,
              title: backendTerminal.title,
            });

            const restoredTerminalId = await addPanel(args);
            restoredIdsByIndex.set(capturedIndex, restoredTerminalId);

            if (backendTerminal.activityTier) {
              const tier = backendTerminal.activityTier;
              withTerminalService(
                (service) => service.initializeBackendTier(restoredTerminalId, tier),
                restoredTerminalId
              );
            }

            restoreTasks.push({
              terminalId: restoredTerminalId,
              label: saved.id,
              worktreeId: args.worktreeId,
              location,
            });

            backendTerminalMap.delete(saved.id);
          } else {
            const kind = inferKind(saved, projectId);

            if (kind === "assistant") {
              logHydrationInfo(`Skipping legacy assistant panel: ${saved.id}`);
              return;
            }

            const location = (saved.location === "dock" ? "dock" : "grid") as "grid" | "dock";

            if (panelKindHasPty(kind)) {
              const reconnectOutcome = await reconnectWithTimeout(
                saved.id,
                logHydrationInfo,
                prefetchedReconnectResults?.[saved.id]
              );
              // Both statuses mean "do not respawn under the saved id". A timeout
              // may have left the original alive; a conflict definitely did, and
              // it belongs to another workspace (#11652) — reusing the id would
              // re-place that terminal's PTY under this project.
              const mintFreshTerminalId =
                reconnectOutcome.status === "timeout" || reconnectOutcome.status === "conflict";
              const reconnectedTerminal =
                reconnectOutcome.status === "found" ? reconnectOutcome.terminal : null;

              if (reconnectedTerminal) {
                const reconnectArgs = buildArgsForReconnectedFallback(
                  reconnectedTerminal,
                  saved,
                  projectRoot || ""
                );
                // Mirrors the matched-backend path: a legacy saved panel with
                // no worktreeId takes the active worktree, while one naming a
                // deleted worktree keeps that id and earns a row (#11911) —
                // the reconnect just proved this PTY outlived it.
                reconnectArgs.worktreeId = await resolveSurvivingPtyWorktreeId(
                  reconnectArgs.worktreeId
                );
                // Rebase the reconnected PTY's live (old-path) cwd onto the
                // moved worktree's new root, like the matched-backend path.
                rebaseMovedArgsCwd(reconnectArgs, movedRootsById.get(saved.id));
                reconnectArgs.initialTerminalGeometry = resolveRestoreGeometry(
                  reconnectedTerminal,
                  terminalSizes,
                  saved.id
                );
                parkIfSavedInBackground(reconnectArgs, saved);
                const restoredTerminalId = await addPanel(reconnectArgs);
                restoredIdsByIndex.set(capturedIndex, restoredTerminalId);

                if (reconnectedTerminal.activityTier) {
                  const tier = reconnectedTerminal.activityTier;
                  withTerminalService(
                    (service) => service.initializeBackendTier(restoredTerminalId, tier),
                    restoredTerminalId
                  );
                }

                restoreTasks.push({
                  terminalId: restoredTerminalId,
                  label: saved.id,
                  worktreeId: reconnectArgs.worktreeId,
                  location,
                });
              } else {
                // not_found on cold app restart means the PTY process was killed
                // on quit and needs to be respawned.
                const savedAgentId = resolveAgentId(saved.launchAgentId);
                const respawnAgentId = resolveRespawnAgentId(saved, kind);
                let allowResumeLatest = !resumeSuppression.resumeLatest.has(saved.id);
                // Both are lookups this respawn needs and neither depends on the
                // other, so they overlap rather than queue. The election already
                // ran synchronously over the saved array — nothing awaited here
                // can change who won a resume slot (#11052).
                const baseCommandPromise = savedAgentId
                  ? getCurrentLaunchCliDetail(savedAgentId).then((detail) =>
                      resolveAgentLaunchBaseCommand(
                        getAgentConfig(savedAgentId)?.command ?? savedAgentId,
                        detail
                      )
                    )
                  : Promise.resolve(undefined);
                const coldLaunchPromise =
                  respawnAgentId !== undefined && supportsCrossDirectoryResume(respawnAgentId)
                    ? resolveColdLaunch(saved)
                    : Promise.resolve(undefined);
                const namedSessionPromise = coldLaunchPromise.then((coldLaunch) =>
                  // A held pane launches nothing, so it has nothing to look up.
                  coldLaunch?.awaitingDestination || isHeldFromSnapshot(saved, respawnAgentId)
                    ? undefined
                    : resolveNamedResumeLatestSession(
                        saved,
                        kind,
                        (respawnAgentId !== undefined &&
                          conversationScopeCwd(saved, respawnAgentId)) ||
                          projectRoot ||
                          "",
                        allowResumeLatest
                      )
                );
                // One still waiting on a destination stays held for that
                // choice, so it doesn't wait on an answer it can't use.
                const matchedSessionPromise = codexRestoreMatches.paneIds.has(saved.id)
                  ? coldLaunchPromise.then((coldLaunch) =>
                      coldLaunch?.awaitingDestination
                        ? undefined
                        : codexRestoreMatches.matches().then((matches) => matches.get(saved.id))
                    )
                  : Promise.resolve(undefined);
                const [resolvedAgentBaseCommand, coldLaunch, namedSessionId, matchedSessionId] =
                  await Promise.all([
                    baseCommandPromise,
                    coldLaunchPromise,
                    namedSessionPromise,
                    matchedSessionPromise,
                  ]);
                let resolvedResumeLatestSessionId = namedSessionId;
                if (resolvedResumeLatestSessionId !== undefined && respawnAgentId !== undefined) {
                  const sessionKey = resumeKey(respawnAgentId, resolvedResumeLatestSessionId);
                  if (claimedSessionKeys.has(sessionKey)) {
                    // Someone else is already on the conversation this pane's
                    // folder resolves to — and so would the anonymous fallback
                    // be, so it loses that too.
                    resolvedResumeLatestSessionId = undefined;
                    allowResumeLatest = false;
                  } else {
                    claimedSessionKeys.add(sessionKey);
                  }
                }
                // Held for want of a conversation, now named by its launch
                // prompt (#15269): it resumes like a pane that kept its id,
                // and an earlier hold it carried is answered by that.
                const respawnSaved =
                  matchedSessionId !== undefined
                    ? { ...saved, agentSessionId: matchedSessionId, restoreRecovery: undefined }
                    : saved;
                if (respawnSaved !== saved) {
                  logHydrationInfo(
                    `Resuming ${saved.id} on the conversation its launch prompt names`
                  );
                }
                const respawnArgs = buildArgsForRespawn(
                  respawnSaved,
                  kind,
                  projectRoot || "",
                  agentSettings,
                  mintFreshTerminalId,
                  clipboardDirectory,
                  projectPresetsByAgent,
                  {
                    resolvedAgentBaseCommand,
                    allowResumeLatest,
                    allowSessionIdResume: !resumeSuppression.sessionId.has(saved.id),
                    resolvedResumeLatestSessionId,
                    coldLaunch,
                    resumeOnRestart,
                    restoredAt,
                  }
                );

                // Assign to the active worktree when the saved terminal has no
                // worktreeId, or names a deleted one — which also keeps the
                // respawn's cwd pointing at a directory that still exists.
                respawnArgs.worktreeId = await resolveRestoredWorktreeId(respawnArgs.worktreeId);
                if (respawnArgs.restoreRecovery?.awaitingDestination) {
                  // A pane waiting to be told where to run still has to be seen
                  // to be told. With no live selection to re-home onto, the
                  // filing would keep naming a worktree the grid never shows —
                  // or be swept up as an orphan — so place it under the worktree
                  // its folder is in, or the main one. Placement only: where it
                  // runs is still the user's call.
                  const placementList = rereadList ?? (await worktreesPromise);
                  const known = buildWorktreeMoveContext(placementList)?.knownIds ?? null;
                  const filing = respawnArgs.worktreeId;
                  if (known !== null && (filing === undefined || !known.has(filing))) {
                    const list = placementList ?? [];
                    const visible =
                      findLaunchRoot(respawnArgs.cwd, list) ??
                      list.find((worktree) => worktree.isMainWorktree)?.id ??
                      list[0]?.id;
                    if (visible !== undefined) respawnArgs.worktreeId = visible;
                  }
                }

                // A respawn boots a NEW PTY, so this also pairs the spawn: the
                // renderer and the PTY start on one grid instead of the pane
                // being seeded wide while the agent paints for 80 columns.
                // Persisted-only by construction — the reconnect probe just
                // told us there is no live PTY left to ask.
                respawnArgs.initialTerminalGeometry = resolvePersistedGeometry(
                  terminalSizes,
                  saved.id
                );

                logHydrationInfo(
                  `Respawning PTY panel: ${saved.id} (${respawnArgs.launchAgentId ? "agent" : "terminal"})`
                );

                logHydrationInfo(`[HYDRATION-RESPAWN] Adding terminal:`, {
                  id: saved.id,
                  kind: respawnArgs.kind,
                  launchAgentId: respawnArgs.launchAgentId,
                  location: respawnArgs.location,
                  savedLocation: saved.location,
                  worktreeId: saved.worktreeId,
                  title: saved.title,
                  restoreRecovery: respawnArgs.restoreRecovery?.reason,
                  restoredExitCode: respawnArgs.restoredExitCode,
                });

                // A held pane is waiting on the user's choice, so it comes back
                // where it can be seen rather than parked out of sight.
                if (!respawnArgs.restoreRecovery) parkIfSavedInBackground(respawnArgs, saved);
                const restoredTerminalId = await addPanel(respawnArgs);
                restoredIdsByIndex.set(capturedIndex, restoredTerminalId);
                if (respawnArgs.launchAgentId && kind !== "assistant") {
                  wakeCandidates.push({
                    index: capturedIndex,
                    candidate: {
                      terminalId: restoredTerminalId,
                      title: respawnArgs.title || saved.title || respawnArgs.launchAgentId,
                      agentId: respawnArgs.launchAgentId,
                      worktreeId: respawnArgs.worktreeId ?? null,
                      outcome: respawnArgs.restoreRecovery
                        ? "held"
                        : respawnArgs.restoreProvenance?.disposition === "resume"
                          ? "resumed"
                          : "fresh",
                      ...(respawnArgs.restoreRecovery && {
                        holdReason: respawnArgs.restoreRecovery.reason,
                        ...(respawnArgs.restoreRecovery.sessionId !== undefined && {
                          heldSessionId: respawnArgs.restoreRecovery.sessionId,
                        }),
                      }),
                      restoredAt,
                      lastSeen: readStopObservation(saved),
                    },
                  });
                }

                // The host replays the saved id's session file into a plain
                // shell's mirror as it spawns (agents relaunch instead), but the
                // pane only shows that mirror once it is fetched. A fresh id has
                // no file, and a held or exited pane spawns nothing.
                if (
                  restoredTerminalId === saved.id &&
                  !respawnArgs.launchAgentId &&
                  !respawnArgs.restoreRecovery &&
                  respawnArgs.restoredExitCode === undefined
                ) {
                  restoreTasks.push({
                    terminalId: restoredTerminalId,
                    label: saved.id,
                    worktreeId: respawnArgs.worktreeId,
                    location,
                    awaitSpawn: true,
                  });
                }
              }
            } else {
              // Unregistered kind. Restore when the panel carries a
              // pluginId (current-format plugin panel) OR the kind string
              // contains a dot (legacy pre-#5580 plugin panel whose kind
              // was persisted as "${manifest.name}.${panel.id}" without a
              // pluginId field). Both cases let the renderer surface a
              // PluginMissingPanel placeholder (#5580) instead of silently
              // dropping the panel. Non-dotted unregistered kinds (e.g.
              // the "notes" built-in removed in #5616) are still skipped
              // to avoid "Unknown Panel Type" ghosts.
              if (!getPanelKindConfig(kind) && !saved.pluginId && !kind.includes(".")) {
                logHydrationInfo(
                  `Skipping persisted panel with unregistered kind: ${saved.id} (${kind})`
                );
                return;
              }
              logHydrationInfo(`Recreating ${kind} panel: ${saved.id}`);
              const nonPtyArgs = buildArgsForNonPtyRecreation(
                saved,
                kind,
                projectRoot || "",
                // The builder falls back to this when rescuing a non-dockable
                // dock panel that saved no worktree of its own, so it is held to
                // the same check as every other fallback.
                await getRehomeTarget()
              );
              // Same normalization the PTY paths get from
              // `resolveRestoredWorktreeId`: this builder keeps `saved.worktreeId`
              // untouched, so a worktree-less workspace needs it cleared here too.
              if (!workspaceHasWorktrees) {
                nonPtyArgs.worktreeId = undefined;
                if (nonPtyArgs.pendingDockWorktreeId !== undefined) {
                  nonPtyArgs.pendingDockWorktreeId = null;
                }
              }
              // Not re-parked: there is no process to keep alive, so it returns
              // to the grid/dock target the builder resolved.
              const nonPtyId = await addPanel(nonPtyArgs);
              restoredIdsByIndex.set(capturedIndex, nonPtyId);
            }
          }
        },
      });
    }

    // Execute panel restore tasks: non-PTY panels run concurrently (they only
    // do synchronous Zustand mutations with no IPC), then PTY panels restore
    // with priority ordering and staggered batching to throttle process spawning.
    const nonPtyTasks = panelTasks.filter((t) => !t.isPty);
    const ptyVisibleTasks = panelTasks.filter((t) => t.isPty && t.priority === -1);
    const ptyPriorityTasks = panelTasks.filter((t) => t.isPty && t.priority === 0);
    const ptyBackgroundTasks = panelTasks.filter((t) => t.isPty && t.priority === 1);

    // Restore all non-PTY panels concurrently (browser, dev-preview).
    // These only perform synchronous store mutations, so no throttling is needed.
    // The begin/flush wrapper collapses the N addPanel mutations into one store
    // commit, reducing this phase from N re-renders to 1.
    if (nonPtyTasks.length > 0) {
      logHydrationInfo(`Restoring ${nonPtyTasks.length} non-PTY panel(s) concurrently`);
      await withHydrationBatch(async () => {
        await Promise.allSettled(
          nonPtyTasks.map(async (task) => {
            try {
              await task.execute();
            } catch (error) {
              logWarn("Failed to restore non-PTY panel", { error });
            }
          })
        );
      });
    }

    // Restore the visible panel first (#10527). The terminal the user last had
    // on screen reconnects ahead of the active-worktree tier so it is
    // interactive the instant the grid paints, instead of waiting behind
    // background batches. At most one task here (a single MRU head), but
    // filtered like the others to stay robust; batched to match the rest.
    if (ptyVisibleTasks.length > 0) {
      await withHydrationBatch(async () => {
        for (const task of ptyVisibleTasks) {
          try {
            await task.execute();
          } catch (error) {
            logWarn("Failed to restore visible panel", { error });
          }
        }
      });
    }

    // Restore priority PTY panels in parallel (active worktree + each other
    // worktree's last-focused panel, for instant interactivity). The main
    // process serializes the spawn IPC anyway, so firing them concurrently
    // only removes the renderer-side sequential `await` latency ((N-1)×RTT)
    // without adding OS-level spawn pressure (#10528). The single
    // `withHydrationBatch` wrapper collapses all N addPanel mutations into one
    // store commit; a rejection in one task never blocks the others.
    if (ptyPriorityTasks.length > 0) {
      await withHydrationBatch(async () => {
        await Promise.allSettled(
          ptyPriorityTasks.map(async (task) => {
            try {
              await task.execute();
            } catch (error) {
              logWarn("Failed to restore priority panel", { error });
            }
          })
        );
      });
    }

    // Restore background PTY panels in staggered batches. Each batch is its own
    // hydration batch: we still want staggered spawning to throttle PTY pressure,
    // but within a batch the N panels commit in one render rather than N.
    // N background panels -> ceil(N / restoreBatchSize) renders instead of N.
    if (ptyBackgroundTasks.length > 0) {
      logHydrationInfo(
        `Staggering ${ptyBackgroundTasks.length} background PTY panel(s) in batches of ${restoreBatchSize}`
      );
      for (let i = 0; i < ptyBackgroundTasks.length; i += restoreBatchSize) {
        const batch = ptyBackgroundTasks.slice(i, i + restoreBatchSize);
        await withHydrationBatch(async () => {
          await Promise.allSettled(
            batch.map(async (task) => {
              try {
                await task.execute();
              } catch (error) {
                logWarn("Failed to restore background panel", { error });
              }
            })
          );
        });
        if (i + restoreBatchSize < ptyBackgroundTasks.length) {
          await delay(restoreBatchDelayMs);
        }
      }
    }

    // Restore saved panel order. The three-phase restore (non-PTY first, then
    // priority PTY, then background PTY) means panels end up in execution order
    // rather than saved order. Sort them back to match the saved state.
    if (restoreTerminalOrder && restoredIdsByIndex.size > 0) {
      const orderedIds = Array.from(restoredIdsByIndex.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([, id]) => id);
      restoreTerminalOrder(orderedIds);
    }

    // Build the saved→restored id remap (#10440). Only panels whose restored
    // id diverged from the saved id need an entry; identity mappings (the
    // common clean-reconnect case) are skipped so downstream consumers can
    // fast-path on an empty map.
    for (const [index, restoredId] of restoredIdsByIndex.entries()) {
      const savedId = savedPanels[index]?.id;
      if (savedId !== undefined && savedId !== restoredId) {
        savedIdToRestoredId.set(savedId, restoredId);
      }
    }
  }

  // Restore any orphaned backend terminals not in saved state (append at end).
  // When no panels were saved (brand-new project), skip the startup "default"
  // terminal — it belongs to the previous project's bootstrap sequence, not this one.
  // In safe mode, skip orphan reconnection entirely to ensure a clean slate.
  const hasSavedPanels = Boolean(savedPanels && savedPanels.length > 0);
  const orphanedTerminals = safeMode
    ? []
    : Array.from(backendTerminalMap.values()).filter(
        (t) => !(t.id.startsWith("default-") && !hasSavedPanels) && t.hasPty !== false
      );
  if (orphanedTerminals.length > 0) {
    logHydrationInfo(
      `${orphanedTerminals.length} orphaned terminal(s) not in saved order, appending at end`
    );

    // Resolve worktreeId for orphaned terminals by matching the terminal's
    // cwd against known worktree paths (longest-prefix wins). worktreesPromise
    // is awaited once; an orphan it can't place goes to the active worktree if
    // that is a known one, so it still appears in the grid.
    const worktreesForInfer = await worktreesPromise;

    const restoreOrphan = async (terminal: (typeof orphanedTerminals)[number]): Promise<void> => {
      try {
        logHydrationInfo(`Reconnecting to orphaned terminal: ${terminal.id}`);

        const orphanArgs = buildArgsForOrphanedTerminal(terminal, projectRoot || "");
        // Orphaned backend terminals no longer carry worktreeId — infer it
        // from cwd against the loaded worktrees, then fall back to the
        // active worktree so the panel still appears in the grid filter.
        // Both are inferred attribution: the lifecycle ledger records the
        // provenance so cwd inference can never overwrite a worktree the
        // user explicitly chose later in this panel's life.
        // Neither attribution applies in a worktree-less workspace: there is no
        // worktree for the cwd to match, and the active id would belong to
        // another workspace (see `workspaceHasWorktrees`).
        const inferred = workspaceHasWorktrees
          ? inferWorktreeIdFromCwd(terminal.cwd, worktreesForInfer ?? undefined)
          : undefined;
        if (inferred) {
          orphanArgs.worktreeId = inferred;
          orphanArgs.worktreeIdSource = "inferred";
        } else {
          const rehomeTarget = await getRehomeTarget();
          if (rehomeTarget) {
            orphanArgs.worktreeId = rehomeTarget;
            orphanArgs.worktreeIdSource = "inferred";
          }
        }
        // Same prewarm-before-target ordering as the saved-panel paths, and an
        // orphan can land in a worktree that is not the selected one. An orphan
        // is by definition a LIVE backend terminal, so its PTY grid is available
        // and authoritative.
        orphanArgs.initialTerminalGeometry = resolveRestoreGeometry(
          terminal,
          terminalSizes,
          terminal.id
        );
        const restoredTerminalId = await addPanel(orphanArgs);

        if (terminal.activityTier) {
          const tier = terminal.activityTier;
          withTerminalService(
            (service) => service.initializeBackendTier(restoredTerminalId, tier),
            restoredTerminalId
          );
        }

        restoreTasks.push({
          terminalId: restoredTerminalId,
          label: terminal.id,
          worktreeId: orphanArgs.worktreeId,
          location: "grid",
        });
      } catch (error) {
        logWarn(`Failed to reconnect to orphaned terminal ${terminal.id}`, { error });
      }
    };

    // Same staggered-batch pattern as the background PTY phase: one hydration
    // batch per spawn batch so orphan restores commit once per batch rather
    // than once per terminal.
    for (let i = 0; i < orphanedTerminals.length; i += restoreBatchSize) {
      const batch = orphanedTerminals.slice(i, i + restoreBatchSize);
      await withHydrationBatch(async () => {
        await Promise.allSettled(batch.map(restoreOrphan));
      });
      if (i + restoreBatchSize < orphanedTerminals.length) {
        await delay(restoreBatchDelayMs);
      }
    }
  }

  wakeCandidates.sort((a, b) => a.index - b.index);
  return {
    restoreTasks,
    savedIdToRestoredId,
    ghostedWorktreeIds,
    wakeCandidates: wakeCandidates.map(({ candidate }) => candidate),
  };
}
