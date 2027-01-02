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

interface AgentUpdatesState {
  /** Null until the machine answers, and while it can't (an older remote host). */
  snapshot: AgentUpdatesSnapshot | null;
  /** The last read failed, so there is nothing current to show. */
  unavailable: boolean;
  checkFailed: boolean;
  isUpdatingAll: boolean;
  /** By agent, until the next check or update of it. */
  results: Record<string, AgentUpdateResult>;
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

/** Counts reads, so one that answers after a newer one started is dropped. */
let latestRead = 0;

export const useAgentUpdatesStore = create<AgentUpdatesStore>()((set, get) => ({
  snapshot: null,
  unavailable: false,
  checkFailed: false,
  isUpdatingAll: false,
  results: {},

  refresh: async () => {
    const read = ++latestRead;
    try {
      const snapshot = await agentUpdatesClient.list();
      if (read === latestRead) set({ snapshot, unavailable: false });
    } catch (error) {
      if (read !== latestRead) return;
      logWarn("Couldn't read agent CLI updates", { error: String(error) });
      set({ snapshot: null, unavailable: true });
    }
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
    set((state) => ({ results: { ...state.results, [row.agentId]: result } }));
    await get().refresh();
    return result;
  },

  updateAll: async () => {
    if (get().isUpdatingAll) return;
    const rows = get().snapshot?.rows.filter(canUpdateNow) ?? [];
    set({ isUpdatingAll: true });
    try {
      for (const row of rows) {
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
  const offs = [agentUpdatesClient.onChanged(refresh), onHostResync(refresh)];
  refresh();
  return () => {
    latestRead++;
    for (const off of offs) off();
  };
}
