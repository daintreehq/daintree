import { create } from "zustand";
import type {
  AgentUpdateOutcome,
  AgentUpdateRow,
  AgentUpdatesSnapshot,
} from "@shared/types/ipc/agentUpdates";
import { formatErrorMessage } from "@shared/utils/errorMessage";
import { agentUpdatesClient } from "@/clients/agentUpdatesClient";
import { onHostResync } from "@/store/hostResyncSignal";
import { logWarn } from "@/utils/logger";

/** What came of an update, or `lost` when the answer never arrived. */
export type AgentUpdateResult = AgentUpdateOutcome | { status: "lost"; message: string };

interface AgentUpdateEntry {
  result: AgentUpdateResult;
  /** The copy it was about, and that copy's version once it was over. */
  path: string;
  version: string | null;
}

interface AgentUpdatesState {
  /** Null until the machine answers, and while it can't (an older remote host). */
  snapshot: AgentUpdatesSnapshot | null;
  /** The last read failed, so there is nothing current to show. */
  unavailable: boolean;
  checkFailed: boolean;
  isUpdatingAll: boolean;
  /** By agent, until the next check or update of it. */
  results: Record<string, AgentUpdateEntry>;
}

interface AgentUpdatesActions {
  refresh: () => Promise<void>;
  check: () => Promise<void>;
  update: (row: AgentUpdateRow) => Promise<AgentUpdateResult | null>;
  /** One after the other, over the rows that could update when it was pressed. */
  updateAll: () => Promise<void>;
}

export type AgentUpdatesStore = AgentUpdatesState & AgentUpdatesActions;

/** An update Daintree can run for this row right now. */
export function canUpdateNow(row: AgentUpdateRow): boolean {
  return (
    row.updateAvailable &&
    row.runnable &&
    row.target !== null &&
    row.runningPanes === 0 &&
    !row.updating
  );
}

/**
 * What came of this row's last update, while the row is still what it was about:
 * another copy may launch since, or another window may have updated it.
 */
export function resultFor(
  row: AgentUpdateRow,
  results: AgentUpdatesState["results"]
): AgentUpdateResult | undefined {
  const entry = results[row.agentId];
  if (!entry || entry.path !== row.path || entry.version !== row.installedVersion) {
    return undefined;
  }
  const { result } = entry;
  switch (result.status) {
    // The row says what's running now, which is what matters once a pane closes.
    case "in-use":
    case "in-use-unknown":
      return undefined;
    case "updated":
    case "unverified":
      return result;
    default:
      return row.updateAvailable ? result : undefined;
  }
}

/** Whether main ran the update, and so read the copy's version after it. */
function reportsVersion(result: AgentUpdateResult): result is AgentUpdateOutcome {
  return ["updated", "unchanged", "unverified", "failed"].includes(result.status);
}

/** The read under way, and the one that follows it for whatever changed since. */
let reading: Promise<void> | null = null;
let following: Promise<void> | null = null;
/** Moves on when the machine is reattached, so a read of before is dropped. */
let readEpoch = 0;

function abandonReads(): void {
  readEpoch++;
  reading = null;
  following = null;
}

export const useAgentUpdatesStore = create<AgentUpdatesStore>()((set, get) => ({
  snapshot: null,
  unavailable: false,
  checkFailed: false,
  isUpdatingAll: false,
  results: {},

  // One read at a time and one more after it, however many changes arrive. Each
  // is shown, and a caller waits only for the first to begin after it asked.
  refresh: () => {
    const epoch = readEpoch;
    const read = async () => {
      try {
        const snapshot = await agentUpdatesClient.list();
        if (epoch !== readEpoch) return;
        set({ snapshot, unavailable: false });
      } catch (error) {
        if (epoch !== readEpoch) return;
        logWarn("Couldn't read agent CLI updates", { error: String(error) });
        set({ snapshot: null, unavailable: true });
      }
      reading = null;
    };
    if (!reading) return (reading = read());
    following ??= reading.then(() => {
      if (epoch !== readEpoch) return;
      following = null;
      return (reading = read());
    });
    return following;
  },

  check: async () => {
    set({ checkFailed: false, results: {} });
    try {
      await agentUpdatesClient.check();
    } catch (error) {
      logWarn("Couldn't check for agent CLI updates", { error: String(error) });
      set({ checkFailed: true });
    }
    await get().refresh();
  },

  update: async (row) => {
    if (row.target === null) return null;
    const { [row.agentId]: _previous, ...others } = get().results;
    set({ results: others });
    let result: AgentUpdateResult;
    try {
      result = await agentUpdatesClient.run(row.agentId, row.target);
    } catch (error) {
      result = {
        status: "lost",
        message: formatErrorMessage(error, "No answer"),
      };
    }
    await get().refresh();
    const now = get().snapshot?.rows.find((candidate) => candidate.agentId === row.agentId);
    const entry = {
      result,
      // "Changed" is about what launches now; the rest about what was updated.
      path: result.status === "changed" ? (now?.path ?? row.path) : row.path,
      // As main read it straight after: another window may have moved it on since.
      version: reportsVersion(result) ? result.installedVersion : (now?.installedVersion ?? null),
    };
    set((state) => ({ results: { ...state.results, [row.agentId]: entry } }));
    return result;
  },

  updateAll: async () => {
    if (get().isUpdatingAll) return;
    const rows = get().snapshot?.rows.filter(canUpdateNow) ?? [];
    set({ isUpdatingAll: true });
    try {
      for (const { agentId, target } of rows) {
        // As it is at its turn: a pane may have opened, or another window updated it.
        const row = get().snapshot?.rows.find((candidate) => candidate.agentId === agentId);
        if (!row || row.target !== target || !canUpdateNow(row)) continue;
        const result = await get().update(row);
        // The machine stopped answering: the rest would only fail the same way.
        if (result?.status === "lost") break;
      }
    } finally {
      set({ isUpdatingAll: false });
    }
  },
}));

/** Keeps this view's rows current with the machine its agents run on. */
export function initAgentUpdatesSync(): () => void {
  if (typeof window === "undefined" || !window.electron?.agentUpdates?.onChanged) return () => {};
  const refresh = () => void useAgentUpdatesStore.getState().refresh();
  const reattached = () => {
    abandonReads();
    refresh();
  };
  const offs = [agentUpdatesClient.onChanged(refresh), onHostResync(reattached)];
  refresh();
  return () => {
    abandonReads();
    for (const off of offs) off();
  };
}
