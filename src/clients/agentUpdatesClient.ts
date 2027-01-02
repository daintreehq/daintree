import type { AgentUpdateOutcome, AgentUpdatesSnapshot } from "@shared/types/ipc/agentUpdates";
import type { AgentUpdateSettings } from "@shared/types/ipc/system";

/** Installed agent CLIs against their latest releases, on the machine the agents run on. */
export const agentUpdatesClient = {
  /** The last check's versions with what is running now. Asks no CLI and no network. */
  list: (): Promise<AgentUpdatesSnapshot> => window.electron.agentUpdates.list(),

  /** Asks every installed CLI its version and every release source for the latest. */
  check: (): Promise<AgentUpdatesSnapshot> => window.electron.agentUpdates.check(),

  /** Resolves once the update has finished. `target` is the row's own. */
  run: (agentId: string, target: string): Promise<AgentUpdateOutcome> =>
    window.electron.agentUpdates.run(agentId, target),

  onChanged: (callback: () => void): (() => void) =>
    window.electron.agentUpdates.onChanged(callback),

  getSettings: (): Promise<AgentUpdateSettings> => window.electron.system.getAgentUpdateSettings(),

  setSettings: (settings: AgentUpdateSettings): Promise<void> =>
    window.electron.system.setAgentUpdateSettings(settings),
} as const;
