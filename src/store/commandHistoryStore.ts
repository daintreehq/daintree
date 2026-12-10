import { create } from "zustand";
import { persist } from "zustand/middleware";
import { hostScopedKey } from "@/hooks/useHostPlatform";
import type { StorageValue } from "zustand/middleware";
import { createSafeJSONStorage } from "./persistence/safeStorage";
import {
  mergeRecordByWriterDelta,
  type PersistWriteMergeContext,
} from "./persistence/persistWriteMerge";
import { registerPersistedStore } from "./persistence/persistedStoreRegistry";

const MAX_HISTORY_SIZE = 100;
const COMMAND_HISTORY_STORAGE_KEY = "daintree-command-history";

/** The entries this view recorded, which a sibling's write can't take from it. */
const recordedHere = new Set<string>();

/**
 * The bucket the global assistant's prompts are kept in: it belongs to no
 * project, so there is no "This project" list to offer it.
 */
export const GLOBAL_ASSISTANT_HISTORY_ID = "global-assistant";

export interface PromptHistoryEntry {
  id: string;
  prompt: string;
  agentId: string | null;
  addedAt: number;
  /** Armed terminal IDs at the time of fleet broadcast (fleet history only) */
  armedIds?: string[];
  /** Filter spec used when the broadcast was sent (fleet history only) */
  targetSpec?: { scope: "current" | "all"; stateFilter: string };
}

interface CommandHistoryState {
  history: Record<string, PromptHistoryEntry[]>;
  recordPrompt: (
    projectId: string,
    prompt: string,
    agentId?: string | null,
    fleetMeta?: { armedIds?: string[]; targetSpec?: PromptHistoryEntry["targetSpec"] },
    /** When the prompt went out, for one noted after a later send already was. */
    addedAt?: number
  ) => void;
  getProjectHistory: (projectId: string | undefined) => PromptHistoryEntry[];
  getGlobalHistory: () => PromptHistoryEntry[];
  removeProjectHistory: (projectId: string) => void;
}

type CommandHistoryPersistedState = Pick<CommandHistoryState, "history">;

function historyOf(
  value: StorageValue<CommandHistoryPersistedState> | null
): Record<string, PromptHistoryEntry[]> {
  const history = value?.state?.history;
  return history !== null && typeof history === "object" ? history : {};
}

function armedKey(entry: PromptHistoryEntry): string {
  return entry.armedIds?.join(",") ?? "";
}

/**
 * Whether `newer` replaces `older` as `recordPrompt` would have: the same
 * text, sent plainly or to the same armed set (a fleet send to another set is
 * another intent).
 */
function supersedes(newer: PromptHistoryEntry, older: PromptHistoryEntry): boolean {
  if (newer.prompt !== older.prompt) return false;
  const key = armedKey(newer);
  return key === "" || key === armedKey(older);
}

/** Newest first, one entry per prompt as recording keeps them, within the cap. */
function newestPerPrompt(entries: readonly PromptHistoryEntry[]): PromptHistoryEntry[] {
  const kept: PromptHistoryEntry[] = [];
  for (const entry of [...entries].sort((a, b) => b.addedAt - a.addedAt)) {
    if (kept.some((newer) => supersedes(newer, entry))) continue;
    kept.push(entry);
  }
  return kept.slice(0, MAX_HISTORY_SIZE);
}

/**
 * A bucket this writer recorded into, with the entries a sibling recorded into
 * it meanwhile: Canopy's window and the project's own view both keep a run's
 * prompts. Recording only ever adds, so an entry neither the writer's baseline
 * nor its snapshot knew is a sibling's, and stays; one the writer knew and
 * dropped (an older repeat, the cap) stays dropped.
 */
function withSiblingEntries(
  baseline: readonly PromptHistoryEntry[] | undefined,
  incoming: readonly PromptHistoryEntry[],
  onDisk: readonly PromptHistoryEntry[] | undefined
): PromptHistoryEntry[] {
  const known = new Set([...(baseline ?? []), ...incoming].map((entry) => entry.id));
  const added = (onDisk ?? []).filter((entry) => !known.has(entry.id));
  if (added.length === 0) return [...incoming];
  return newestPerPrompt([...incoming, ...added]);
}

/**
 * Baseline-aware three-way merge for command-history writes across project views
 * (issue #11351). Each project's history array is one record value: a stale view
 * writing its own project's bucket no longer drops another project's history a
 * sibling view recorded, and a `removeProjectHistory` isn't resurrected. A
 * bucket both recorded into keeps both's entries.
 */
function mergeCommandHistoryPersistedWrite({
  baseline,
  onDisk,
  incoming,
}: PersistWriteMergeContext<CommandHistoryPersistedState>): StorageValue<CommandHistoryPersistedState> {
  // No shared value on disk yet → nothing to reconcile against.
  if (!onDisk) return incoming;
  const known = historyOf(baseline);
  const disk = historyOf(onDisk);
  const merged = mergeRecordByWriterDelta(known, historyOf(incoming), disk);
  for (const [key, entries] of Object.entries(merged)) {
    if (entries !== disk[key]) merged[key] = withSiblingEntries(known[key], entries, disk[key]);
  }
  return { version: incoming.version, state: { history: merged } };
}

export const useCommandHistoryStore = create<CommandHistoryState>()(
  persist(
    (set, get) => ({
      history: {},

      recordPrompt: (projectId, prompt, agentId, fleetMeta, addedAt) =>
        set((state) => {
          const trimmed = prompt.trim();
          if (trimmed === "") return state;

          const projectEntries = [...(state.history[hostScopedKey(projectId)] ?? [])];
          // For fleet entries with armed IDs, only dedup against entries with
          // the same armed set — different targets are different intents.
          const armedKey = fleetMeta?.armedIds?.join(",") ?? "";
          const filtered = projectEntries.filter((e) => {
            if (e.prompt !== trimmed) return true;
            if (armedKey) {
              const existingKey = e.armedIds?.join(",") ?? "";
              return existingKey !== armedKey;
            }
            return false;
          });
          const entry: PromptHistoryEntry = {
            id: `cmdhist-${crypto.randomUUID()}`,
            prompt: trimmed,
            agentId: agentId ?? null,
            addedAt: addedAt ?? Date.now(),
            armedIds: fleetMeta?.armedIds,
            targetSpec: fleetMeta?.targetSpec,
          };
          recordedHere.add(entry.id);
          // Kept newest first: a fleet agent slow to take a send is noted after
          // a later one, and goes in below it.
          const at = filtered.findIndex((e) => e.addedAt <= entry.addedAt);
          const updated = (
            at === -1
              ? [...filtered, entry]
              : [...filtered.slice(0, at), entry, ...filtered.slice(at)]
          ).slice(0, MAX_HISTORY_SIZE);
          return { history: { ...state.history, [hostScopedKey(projectId)]: updated } };
        }),

      getProjectHistory: (projectId) => {
        if (!projectId) return [];
        return get().history[hostScopedKey(projectId)] ?? [];
      },

      getGlobalHistory: () => {
        const all = Object.values(get().history).flat();
        const seen = new Set<string>();
        const deduped: PromptHistoryEntry[] = [];
        for (const entry of all.sort((a, b) => b.addedAt - a.addedAt)) {
          if (!seen.has(entry.prompt)) {
            seen.add(entry.prompt);
            deduped.push(entry);
          }
        }
        return deduped;
      },

      removeProjectHistory: (projectId) =>
        set((state) => {
          const { [hostScopedKey(projectId)]: _, ...rest } = state.history;
          return { history: rest };
        }),
    }),
    {
      name: COMMAND_HISTORY_STORAGE_KEY,
      storage: createSafeJSONStorage<CommandHistoryPersistedState>({
        mergeOnWrite: mergeCommandHistoryPersistedWrite,
      }),
      version: 0,
      migrate: (persistedState) => persistedState as CommandHistoryState,
      partialize: (state): CommandHistoryPersistedState => ({ history: state.history }),
    }
  )
);

/**
 * Takes up what sibling views recorded: Canopy's window and every other
 * project view keep prompts in the same storage, and a persist store hydrates
 * once per view, so the palette here would otherwise keep showing the history
 * it loaded. What storage lacks of this view's own prompts goes back in and is
 * written again: a write that hit the quota, or a sibling's merged from a copy
 * of storage that predates this view's, never had them. One a newer repeat or
 * the cap dropped stays dropped.
 */
export function syncCommandHistoryFromStorage(): void {
  const own = Object.entries(useCommandHistoryStore.getState().history).flatMap(([key, entries]) =>
    entries.filter((entry) => recordedHere.has(entry.id)).map((entry) => ({ key, entry }))
  );
  recordedHere.clear();
  for (const { entry } of own) recordedHere.add(entry.id);

  // The storage is synchronous: the stored history is in place when this returns.
  void useCommandHistoryStore.persist.rehydrate();

  const stored = useCommandHistoryStore.getState().history;
  let history = stored;
  for (const key of new Set(own.map(({ key }) => key))) {
    const bucket = stored[key] ?? [];
    const ids = new Set(bucket.map((entry) => entry.id));
    const missing = own.filter((o) => o.key === key && !ids.has(o.entry.id));
    if (missing.length === 0) continue;
    const restored = newestPerPrompt([...bucket, ...missing.map(({ entry }) => entry)]);
    if (restored.every((entry) => ids.has(entry.id))) continue;
    history = { ...history, [key]: restored };
  }
  if (history !== stored) useCommandHistoryStore.setState({ history });
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("storage", (event) => {
    if (event.key !== COMMAND_HISTORY_STORAGE_KEY) return;
    syncCommandHistoryFromStorage();
  });
  window.electron?.app?.onViewWarmActivated?.(() => syncCommandHistoryFromStorage());
}

registerPersistedStore({
  storeId: "commandHistoryStore",
  store: useCommandHistoryStore,
  persistedStateType: "{ history: Record<string, PromptHistoryEntry[]> }",
});
