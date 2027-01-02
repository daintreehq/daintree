import fs from "node:fs/promises";
import path from "node:path";
import { app } from "electron";
import { resilientAtomicWriteFile } from "../utils/fs.js";
import { rebaseAbsolutePath } from "../../shared/utils/projectPathRelocation.js";
import {
  DEFAULT_ASSISTANT_SLOT,
  assistantSlotKey,
  projectIdFromSlotKey,
  slotFromSlotKey,
} from "../../shared/config/assistantSlots.js";
import { isRetiredAgentId } from "../../shared/config/agentIds.js";
import { AGENT_PRESET_SOURCES } from "../../shared/utils/agentPresets.js";
import type {
  ConversationLaunchPreset,
  KeptConversationPreset,
} from "../../shared/types/assistantPreset.js";

const FILE_NAME = "help-pending-hibernation.json";
// v2 keys entries by `assistantSlotKey(projectId, slot)` instead of bare
// projectId (#12108). v1 files are migrated on read rather than dropped —
// `load()` discards anything whose version it doesn't recognize, so skipping
// the migration would silently destroy every existing user's resume tokens.
const FILE_VERSION = 2;
const LEGACY_UNSLOTTED_FILE_VERSION = 1;
// Anything older than this on read is treated as stale and dropped. The
// hibernation token is the agent's resume ID; stale tokens point at a
// transcript file the agent may have rotated or pruned, so resume would
// likely fail anyway. Two weeks is generous enough to cover real "I forgot
// about that project" gaps without indefinitely growing the file.
const STALE_AFTER_MS = 14 * 24 * 60 * 60 * 1000;

/** Most conversations whose preset is kept; recording one past it forgets the one longest unused. */
const CONVERSATION_PRESETS_MAX = 2000;

const conversationKey = (agentId: string, agentSessionId: string) => `${agentId}:${agentSessionId}`;

function readLaunchPreset(value: unknown): ConversationLaunchPreset | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { presetId, accountId, source, launcherPresetId } = value as Record<string, unknown>;
  const valid = (id: unknown): id is string | null =>
    id === null || (typeof id === "string" && id !== "");
  if (!valid(presetId) || !valid(accountId)) return undefined;
  // One naming a source or a launcher that means nothing here can't say what it ran on.
  const known = AGENT_PRESET_SOURCES.find((candidate) => candidate === source);
  if (source !== undefined && !known) return undefined;
  if (launcherPresetId !== undefined && !(typeof launcherPresetId === "string" && launcherPresetId))
    return undefined;
  return {
    presetId,
    accountId,
    ...(known && { source: known }),
    ...(launcherPresetId && { launcherPresetId }),
  };
}

export interface PendingHelpHibernation {
  agentId: string;
  agentSessionId: string;
  cwd: string;
  capturedAt: number;
  /**
   * The ownership id main gave this lane's conversation (#17919): what it
   * launched is held under it, so resuming the same conversation keeps it and
   * a fresh one gets another. Main's own, never handed to a view. Absent from
   * an entry written before it, whose next launch mints one.
   */
  conversationOwnershipId?: string;
  /** The preset whose launcher the conversation ran through (#18595), which a resume needs. */
  agentLauncherPresetId?: string;
  /** What the conversation runs on (#18600), copied to its own record as the entry is written. */
  launchPreset?: ConversationLaunchPreset;
  // In-memory only — whether the assistant panel was open when this token was
  // captured this session. Drives auto-reopen + auto-resume on cold
  // switch-back. Deliberately stripped before persisting (see `persist()`):
  // tokens reloaded from disk on app restart are prior-session entries and
  // must NOT auto-resume — only this-session eviction/crash captures do.
  panelWasOpen?: boolean;
}

// Persisted shape excludes `panelWasOpen` — it is an in-memory-only field.
type PersistedHelpHibernation = Omit<PendingHelpHibernation, "panelWasOpen">;

/**
 * The lanes a restart to install an update left running (#16753), each with
 * the conversation it ran, for the next launch to resume. The entries alone
 * can't say this: they also keep conversations that stopped long before the
 * quit, which a restart must not bring back (#10815).
 */
export interface LaunchResume {
  recordedAt: number;
  /** `assistantSlotKey(projectId, slot)` → the lane's `agentSessionId`. */
  lanes: Record<string, string>;
}

/**
 * What the previous run left for this launch to resume, handed out once: the
 * lanes an update restart stopped (#16753), and the lanes kept running across
 * restarts that were still running when it ended, by quit or crash (#18177),
 * each by the conversation its pointer names now.
 */
export interface LaunchResumeBatch {
  /** `assistantSlotKey(projectId, slot)` → the conversation to reopen. */
  lanes: Record<string, string>;
  /** The lanes in `lanes` back because they are kept running, not because of an update. */
  standing: ReadonlySet<string>;
}

/**
 * A lane the person chose to keep running across restarts (#18177). Being in
 * the map is the choice; `running` says a run of it was live when last
 * written, so the next launch knows it didn't stop on its own or by a Stop.
 */
interface KeptRunning {
  running?: true;
}

interface FileShape {
  version: number;
  entries: Record<string, PersistedHelpHibernation>;
  // Optional, so a build that predates it reads the file and drops it on its next write.
  resumeAtLaunch?: LaunchResume;
  /**
   * The lane chosen to coordinate, by project id (#18143): only the global
   * assistant's sessions choose one. In the same file as the lanes' pointers,
   * so a handover's pointers and its choice land in one write.
   */
  coordinators?: Record<string, number>;
  /** The lanes kept running across restarts (#18177), by slot key; optional like `resumeAtLaunch`. */
  keepRunning?: Record<string, KeptRunning>;
  /**
   * What each conversation ran on (#18600), by agent and conversation id, the
   * longest unused first. Apart from the lanes' pointers, since a past
   * conversation is reopened long after its lane has moved on.
   */
  conversationPresets?: Record<string, ConversationLaunchPreset>;
  /** Some of those were lost, so a conversation not listed may have been one of them. */
  conversationPresetsIncomplete?: true;
}

/**
 * Persists assistant resume tokens captured by main on LRU eviction / window
 * close, so the next time the user reopens the project the renderer can
 * resume the conversation. Owned by main because the renderer being evicted
 * has no reliable lifetime to capture and persist itself.
 *
 * Renderer-local `helpPanelStore.hibernateSessions` remains the primary
 * resume source for graceful close. This store is the fallback for the
 * eviction path the renderer can't cover.
 */
export class PendingHelpHibernationStore {
  private entries = new Map<string, PendingHelpHibernation>();
  // Shared, so a caller arriving mid-load waits for the entries instead of reading none.
  private loading: Promise<void> | null = null;
  // What the last update shutdown recorded, until it is persisted.
  private resumeAtLaunch: LaunchResume | null = null;
  // What this launch read back, handed out once by `takeResumeAtLaunch`.
  private loadedResumeAtLaunch: LaunchResume | null = null;
  // The kept lanes the previous run left running (#18177), with the conversation
  // each pointer named as it loaded, handed out with it.
  private loadedStanding = new Map<string, string>();
  /** The lanes kept running across restarts, and whether a run of each is live (#18177). */
  private readonly keepRunning = new Map<string, { running: boolean }>();
  // The conversations the entries read back could resume (#16845), as read: a
  // lane that moves on later in this run doesn't take one out.
  private readonly loadedConversationIds = new Set<string>();
  /** The lane chosen to coordinate each project's lanes (#18143). */
  private readonly coordinators = new Map<string, number>();
  /** What each conversation ran on (#18600), the longest unused first. */
  private readonly conversationPresets = new Map<string, ConversationLaunchPreset>();
  /** Whether any of those were lost: forgotten past the limit, or unreadable on disk. */
  private conversationPresetsIncomplete = false;
  private filePath: string;
  // Serialize writes so a rapid capture-then-clear can't race on disk.
  private writeChain: Promise<void> = Promise.resolve();
  // Whether what is held now failed to reach disk, so a later ask writes it again.
  private dirty = false;

  constructor(filePath?: string) {
    this.filePath = filePath ?? path.join(app.getPath("userData"), FILE_NAME);
  }

  load(): Promise<void> {
    this.loading ??= this.readFromDisk();
    return this.loading;
  }

  private async readFromDisk(): Promise<void> {
    try {
      const raw = await fs.readFile(this.filePath, "utf-8");
      // Until what it holds has been read, a conversation it doesn't name may be lost.
      this.conversationPresetsIncomplete = true;
      const parsed = JSON.parse(raw) as Partial<FileShape>;
      if (!parsed || typeof parsed !== "object") return;
      const legacyUnslotted = parsed.version === LEGACY_UNSLOTTED_FILE_VERSION;
      if (parsed.version !== FILE_VERSION && !legacyUnslotted) return;
      const entries = parsed.entries;
      if (!entries || typeof entries !== "object") return;
      this.conversationPresetsIncomplete = parsed.conversationPresetsIncomplete === true;
      const standing = legacyUnslotted ? [] : this.readKeepRunning(parsed.keepRunning);
      const cutoff = Date.now() - STALE_AFTER_MS;
      for (const [rawKey, entry] of Object.entries(entries)) {
        if (!rawKey) continue;
        // A v1 key is a bare project id, which by definition described the one
        // lane that existed then — slot 0.
        const key = legacyUnslotted ? assistantSlotKey(rawKey, DEFAULT_ASSISTANT_SLOT) : rawKey;
        if (!this.isValid(entry)) continue;
        // A lane kept running is current however long ago it started: a
        // coordinator up for weeks still names the conversation it runs.
        if (entry.capturedAt < cutoff && !standing.includes(key)) continue;
        // Defensively strip any `panelWasOpen` that reached disk (manual edit,
        // corruption, or a regression in `persist()`): the field is in-memory
        // only and a disk-loaded `true` would auto-resume a prior-session token
        // on app restart — the exact invariant this feature must never break.
        const {
          panelWasOpen: _panelWasOpen,
          conversationOwnershipId,
          launchPreset: rawLaunchPreset,
          ...rest
        } = entry as PendingHelpHibernation;
        const launchPreset = readLaunchPreset(rawLaunchPreset);
        if (rawLaunchPreset !== undefined && !launchPreset) {
          this.conversationPresetsIncomplete = true;
        }
        const safeEntry = launchPreset ? { ...rest, launchPreset } : rest;
        // A malformed ownership id costs only the ownership, never the conversation.
        const ownershipId =
          typeof conversationOwnershipId === "string" && conversationOwnershipId !== ""
            ? conversationOwnershipId
            : undefined;
        this.entries.set(
          key,
          ownershipId !== undefined
            ? { ...safeEntry, conversationOwnershipId: ownershipId }
            : safeEntry
        );
        // Only a lane that names its conversation can reopen it by that id.
        if (ownershipId !== undefined && safeEntry.agentSessionId !== "") {
          this.loadedConversationIds.add(ownershipId);
        }
      }
      if (!legacyUnslotted) {
        this.readCoordinators(parsed.coordinators);
        this.readConversationPresets(parsed.conversationPresets);
      }
      if (parsed.resumeAtLaunch !== undefined || standing.length > 0) {
        // Off disk before anything can resume from it: a crash during this
        // launch must bring back nothing on the next one (#10815). A launch that
        // can't take it off resumes nothing either. A kept lane is marked
        // running again only once this launch has it running.
        const resume = legacyUnslotted ? null : this.readResumeAtLaunch(parsed.resumeAtLaunch);
        if (await this.write()) {
          this.loadedResumeAtLaunch = resume;
          for (const slotKey of standing) {
            const agentSessionId = this.entries.get(slotKey)?.agentSessionId;
            if (agentSessionId) this.loadedStanding.set(slotKey, agentSessionId);
          }
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      this.conversationPresetsIncomplete = true;
      console.warn("[PendingHelpHibernationStore] Failed to load:", err);
    }
  }

  /**
   * The conversation ownership ids the entries this launch loaded could resume
   * (#16845): what an earlier run's kept creations may be given back under.
   * Read once `load()` settles; later lane changes leave it as loaded.
   */
  loadedConversationOwnershipIds(): ReadonlySet<string> {
    return this.loadedConversationIds;
  }

  /** The lane chosen to coordinate `projectId`'s lanes (#18143), or null when none was. */
  getCoordinator(projectId: string): number | null {
    return this.coordinators.get(projectId) ?? null;
  }

  /**
   * Change several lanes' entries and the lane that coordinates in one write
   * (#18143), so a crash keeps either all of a handover or none of it.
   */
  commit(change: {
    entries?: Record<string, PendingHelpHibernation>;
    coordinator?: { projectId: string; slot: number };
  }): Promise<void> {
    for (const [slotKey, entry] of Object.entries(change.entries ?? {})) {
      this.entries.set(slotKey, entry);
      this.noteConversationPreset(entry);
    }
    if (change.coordinator !== undefined) {
      this.coordinators.set(change.coordinator.projectId, change.coordinator.slot);
    }
    return this.persist();
  }

  /**
   * The lane whose pointer names the conversation `conversationOwnershipId`
   * and can resume it (#18407), or null. A pointer with no resume id reopens
   * nothing, as `loadedConversationOwnershipIds` reads it.
   */
  slotKeyOfConversation(conversationOwnershipId: string): string | null {
    for (const [slotKey, entry] of this.entries) {
      if (
        entry.conversationOwnershipId === conversationOwnershipId &&
        entry.agentSessionId !== ""
      ) {
        return slotKey;
      }
    }
    return null;
  }

  /** `slotKey` is `assistantSlotKey(projectId, slot)` — see #12108. */
  get(slotKey: string): PendingHelpHibernation | null {
    return this.entries.get(slotKey) ?? null;
  }

  /**
   * What a conversation ran on (#18600); undefined for one from before that was
   * kept, `forgotten` when it may have been kept and lost. A lane still naming
   * the conversation answers for it, however long ago its record was let go.
   */
  conversationPreset(agentId: string, agentSessionId: string): KeptConversationPreset {
    if (agentSessionId === "") return undefined;
    const kept = this.conversationPresets.get(conversationKey(agentId, agentSessionId));
    if (kept) return kept;
    for (const entry of this.entries.values()) {
      if (entry.agentId === agentId && entry.agentSessionId === agentSessionId) {
        if (entry.launchPreset) return entry.launchPreset;
      }
    }
    return this.conversationPresetsIncomplete ? "forgotten" : undefined;
  }

  /** In memory only: written with the entry that names it. */
  private noteConversationPreset(entry: PendingHelpHibernation): void {
    if (!entry.launchPreset || entry.agentSessionId === "") return;
    const key = conversationKey(entry.agentId, entry.agentSessionId);
    this.conversationPresets.delete(key);
    this.conversationPresets.set(key, entry.launchPreset);
    for (const oldest of this.conversationPresets.keys()) {
      if (this.conversationPresets.size <= CONVERSATION_PRESETS_MAX) break;
      this.conversationPresets.delete(oldest);
      this.conversationPresetsIncomplete = true;
    }
  }

  private readConversationPresets(raw: unknown): void {
    if (raw === undefined) return;
    if (!raw || typeof raw !== "object") {
      this.conversationPresetsIncomplete = true;
      return;
    }
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      const launchPreset = readLaunchPreset(value);
      if (launchPreset) this.conversationPresets.set(key, launchPreset);
      else this.conversationPresetsIncomplete = true;
    }
  }

  /** With `running`, a kept lane's run is marked live or over in the same write (#18177). */
  set(slotKey: string, entry: PendingHelpHibernation, running?: boolean): Promise<void> {
    this.entries.set(slotKey, entry);
    this.noteConversationPreset(entry);
    if (running !== undefined) this.markRunning({ [slotKey]: running });
    return this.persist();
  }

  /**
   * Records the lanes an update shutdown is leaving running (#16753), replacing
   * any earlier record. An empty record writes nothing new.
   */
  recordResumeAtLaunch(lanes: Record<string, string>, recordedAt = Date.now()): Promise<void> {
    if (Object.keys(lanes).length === 0) return Promise.resolve();
    this.resumeAtLaunch = { recordedAt, lanes: { ...lanes } };
    return this.persist();
  }

  /**
   * What the previous run left to resume, once per launch; null after, and
   * when nothing. A kept lane comes back by the conversation its pointer named
   * as it loaded, only while it still names it and the lane is still kept:
   * one started over since, or whose id never came back, stays down.
   */
  takeResumeAtLaunch(): LaunchResumeBatch | null {
    const lanes: Record<string, string> = { ...this.loadedResumeAtLaunch?.lanes };
    const standing = new Set<string>();
    for (const [slotKey, agentSessionId] of this.loadedStanding) {
      if (!this.keepRunning.has(slotKey) || lanes[slotKey] !== undefined) continue;
      if (this.entries.get(slotKey)?.agentSessionId !== agentSessionId) continue;
      lanes[slotKey] = agentSessionId;
      standing.add(slotKey);
    }
    this.loadedResumeAtLaunch = null;
    this.loadedStanding.clear();
    return Object.keys(lanes).length > 0 ? { lanes, standing } : null;
  }

  /** Whether the person chose to keep this lane running across restarts (#18177). */
  isKeptRunning(slotKey: string): boolean {
    return this.keepRunning.has(slotKey);
  }

  /**
   * Keep a lane running across restarts, or stop keeping it (#18177), with
   * whether a run of it is live now. Resolves whether the choice reached disk;
   * one that didn't is still held, and written again by the next write, an
   * ask for the same choice, or a flush.
   */
  async setKeepRunning(slotKey: string, keep: boolean, running = false): Promise<boolean> {
    const before = this.keepRunning.get(slotKey);
    if (keep ? before?.running === running : before === undefined) {
      // Saved once the write already carrying it lands.
      await this.writeChain.catch(() => undefined);
      return this.dirty ? this.write() : true;
    }
    if (keep) this.keepRunning.set(slotKey, { running });
    else this.keepRunning.delete(slotKey);
    return this.write();
  }

  /**
   * Stop keeping a removed project's lanes running across restarts (#18177):
   * the folder added back gets the same id, and nothing of it is kept for it.
   */
  async forgetKeepRunning(projectId: string): Promise<void> {
    await this.load();
    let changed = false;
    for (const slotKey of [...this.keepRunning.keys()]) {
      if (projectIdFromSlotKey(slotKey) !== projectId) continue;
      this.keepRunning.delete(slotKey);
      changed = true;
    }
    if (changed) await this.persist();
  }

  /**
   * Mark kept lanes' runs live or over (#18177), in one write; a lane that
   * isn't kept is left out, and nothing is written when nothing changed.
   */
  setRunning(running: Record<string, boolean>): Promise<void> {
    return this.markRunning(running) || this.dirty
      ? this.persist()
      : this.writeChain.catch(() => undefined);
  }

  /** Resolves once every queued write has landed, writing again what failed to. */
  async flush(): Promise<void> {
    await this.writeChain.catch(() => undefined);
    if (this.dirty) await this.persist();
  }

  /**
   * Forget a lane's conversation. Its run is no longer one to bring back, and
   * the choice to keep it running goes too unless `keepRunningChoice` (#18177).
   */
  clear(slotKey: string, options?: { keepRunningChoice?: boolean }): Promise<void> {
    const hadEntry = this.entries.delete(slotKey);
    const kept = this.keepRunning.get(slotKey);
    let keptChanged = false;
    if (kept && options?.keepRunningChoice !== true) {
      this.keepRunning.delete(slotKey);
      keptChanged = true;
    } else if (kept?.running) {
      kept.running = false;
      keptChanged = true;
    }
    return hadEntry || keptChanged ? this.persist() : Promise.resolve();
  }

  /**
   * Rebase a project's captured Assistant cwd after a folder move/rename
   * (#11282, phase 2), so the hibernated conversation resumes in the moved
   * folder rather than the vanished old one. No-op when the project has no
   * entry or its cwd is unaffected by the move.
   */
  async rewriteProjectPath(projectId: string, oldRoot: string, newRoot: string): Promise<void> {
    await this.load();
    // Every lane of the project, not one key (#12108): each lane captured its
    // own cwd under the old root, and leaving a sibling behind would resume it
    // in a folder that no longer exists.
    let changed = false;
    for (const [slotKey, entry] of this.entries) {
      if (projectIdFromSlotKey(slotKey) !== projectId) continue;
      const nextCwd = rebaseAbsolutePath(entry.cwd, oldRoot, newRoot);
      if (nextCwd === entry.cwd) continue;
      this.entries.set(slotKey, { ...entry, cwd: nextCwd });
      changed = true;
    }
    if (changed) await this.persist();
  }

  private isValid(value: unknown): value is PendingHelpHibernation {
    if (!value || typeof value !== "object") return false;
    const v = value as Record<string, unknown>;
    // An empty `agentSessionId` is valid: a lane whose conversation id is not
    // known yet (a fresh Codex launch, or a capture placeholder, #9639). It
    // keeps the lane's tab but resumes nothing — recovery is by exact id only
    // (#13205). Only the field's type is required, not non-emptiness. A
    // retired agent never launches again, so its token can never resume.
    return (
      typeof v.agentId === "string" &&
      v.agentId !== "" &&
      !isRetiredAgentId(v.agentId) &&
      typeof v.agentSessionId === "string" &&
      typeof v.cwd === "string" &&
      v.cwd !== "" &&
      (v.agentLauncherPresetId === undefined || typeof v.agentLauncherPresetId === "string") &&
      typeof v.capturedAt === "number" &&
      Number.isFinite(v.capturedAt) &&
      // Reject far-future timestamps (corruption / clock skew): the staleness
      // cutoff is `capturedAt < now - 14d`, so a future stamp would never age
      // out and would pin a dead resume entry permanently.
      v.capturedAt <= Date.now()
    );
  }

  private readResumeAtLaunch(value: unknown): LaunchResume | null {
    if (!value || typeof value !== "object") return null;
    const { recordedAt, lanes } = value as Record<string, unknown>;
    if (typeof recordedAt !== "number" || !Number.isFinite(recordedAt)) return null;
    if (recordedAt > Date.now()) return null;
    if (!lanes || typeof lanes !== "object") return null;
    const valid: Record<string, string> = {};
    for (const [slotKey, agentSessionId] of Object.entries(lanes)) {
      if (!projectIdFromSlotKey(slotKey) || slotFromSlotKey(slotKey) === null) continue;
      if (typeof agentSessionId !== "string" || agentSessionId === "") continue;
      valid[slotKey] = agentSessionId;
    }
    return Object.keys(valid).length > 0 ? { recordedAt, lanes: valid } : null;
  }

  /** Reads the kept lanes, and returns those the previous run left running. */
  private readKeepRunning(raw: unknown): string[] {
    if (!raw || typeof raw !== "object") return [];
    const running: string[] = [];
    for (const [slotKey, value] of Object.entries(raw as Record<string, unknown>)) {
      if (!projectIdFromSlotKey(slotKey) || slotFromSlotKey(slotKey) === null) continue;
      if (!value || typeof value !== "object") continue;
      this.keepRunning.set(slotKey, { running: false });
      if ((value as KeptRunning).running === true) running.push(slotKey);
    }
    return running;
  }

  /** In memory only; true when a kept lane's mark changed. */
  private markRunning(running: Record<string, boolean>): boolean {
    let changed = false;
    for (const [slotKey, live] of Object.entries(running)) {
      const kept = this.keepRunning.get(slotKey);
      if (!kept || kept.running === live) continue;
      kept.running = live;
      changed = true;
    }
    return changed;
  }

  private readCoordinators(raw: unknown): void {
    if (!raw || typeof raw !== "object") return;
    for (const [projectId, slot] of Object.entries(raw as Record<string, unknown>)) {
      if (projectId && typeof slot === "number" && Number.isSafeInteger(slot) && slot >= 0) {
        this.coordinators.set(projectId, slot);
      }
    }
  }

  private persist(): Promise<void> {
    return this.write().then(() => undefined);
  }

  /** Queues a write of everything held now; resolves whether it landed. */
  private write(): Promise<boolean> {
    // Strip `panelWasOpen` (in-memory only) so reloaded entries on app restart
    // are treated as prior-session tokens that never auto-resume.
    const persistedEntries: Record<string, PersistedHelpHibernation> = {};
    for (const [slotKey, entry] of this.entries.entries()) {
      const { panelWasOpen: _panelWasOpen, ...persisted } = entry;
      persistedEntries[slotKey] = persisted;
    }
    const snapshot: FileShape = {
      version: FILE_VERSION,
      entries: persistedEntries,
      ...(this.resumeAtLaunch ? { resumeAtLaunch: this.resumeAtLaunch } : {}),
      ...(this.coordinators.size > 0
        ? { coordinators: Object.fromEntries(this.coordinators) }
        : {}),
      ...(this.keepRunning.size > 0
        ? {
            keepRunning: Object.fromEntries(
              [...this.keepRunning].map(([slotKey, { running }]) => [
                slotKey,
                running ? { running: true as const } : {},
              ])
            ),
          }
        : {}),
      ...(this.conversationPresets.size > 0
        ? { conversationPresets: Object.fromEntries(this.conversationPresets) }
        : {}),
      ...(this.conversationPresetsIncomplete
        ? { conversationPresetsIncomplete: true as const }
        : {}),
    };
    const work = this.writeChain
      .catch(() => undefined)
      .then(() =>
        resilientAtomicWriteFile(this.filePath, JSON.stringify(snapshot, null, 2) + "\n", "utf-8", {
          mode: 0o600,
        }).then(
          () => {
            this.dirty = false;
            return true;
          },
          (err: unknown) => {
            this.dirty = true;
            console.warn("[PendingHelpHibernationStore] Failed to persist:", err);
            return false;
          }
        )
      );
    this.writeChain = work.then(() => undefined);
    return work;
  }
}

let instance: PendingHelpHibernationStore | null = null;

export function getPendingHelpHibernationStore(): PendingHelpHibernationStore {
  if (!instance) {
    instance = new PendingHelpHibernationStore();
  }
  return instance;
}

export function __resetPendingHelpHibernationStoreForTests(): void {
  instance = null;
}
