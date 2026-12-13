import type { CliAvailability, AgentCliDetails, CliAvailabilitySnapshot } from "@shared/types";
import type { AgentCliCopy, CliAvailabilitySnapshotMode } from "@shared/types/ipc/system";
import { clientErrorCode } from "@/utils/clientAppError";

/** What a host on an older build answers: it has no snapshot, so nothing orders it. */
export interface UnversionedCliCheck {
  availability: CliAvailability;
  /** `null` when the details couldn't be read; the view keeps what it had. */
  details: AgentCliDetails | null;
  /** Now, for a check that just ran; `null` for a read, whose check time is unknown. */
  checkedAt: number | null;
  revision: null;
}

/**
 * @example
 * ```typescript
 * import { cliAvailabilityClient } from "@/clients";
 *
 * // Get cached CLI availability (fast, uses cache)
 * const availability = await cliAvailabilityClient.get();
 * if (availability.claude) {
 *   // Claude CLI is available
 * }
 *
 * // Force refresh (re-checks all CLIs)
 * const updated = await cliAvailabilityClient.refresh();
 * ```
 */
export const cliAvailabilityClient = {
  get: (): Promise<CliAvailability> => {
    return window.electron.system.getCliAvailability();
  },

  /**
   * Use sparingly - typically only on user action or settings change.
   */
  refresh: (): Promise<CliAvailability> => {
    return window.electron.system.refreshCliAvailability();
  },

  /**
   * Availability and details from one published check, with the revision that
   * orders it against {@link onChanged}. `refresh` waits for a check that starts
   * after the call.
   */
  snapshot: async (
    mode: CliAvailabilitySnapshotMode
  ): Promise<CliAvailabilitySnapshot | UnversionedCliCheck> => {
    try {
      return await window.electron.cliAvailability.snapshot(mode);
    } catch (error) {
      // A remote host whose Daintree predates the snapshot refuses it as a
      // channel it doesn't know; read it the way that build answers.
      const code = clientErrorCode(error);
      if (code !== "CHANNEL_NOT_REMOTABLE" && code !== "HOST_BUILD_SKEW") throw error;
      const availability =
        mode === "refresh"
          ? await window.electron.system.refreshCliAvailability()
          : await window.electron.system.getCliAvailability();
      const details = await window.electron.system.getAgentCliDetails().catch(() => null);
      return {
        availability,
        details,
        checkedAt: mode === "refresh" ? Date.now() : null,
        revision: null,
      };
    }
  },

  /**
   * Every check the machine the agents run on publishes with a different result,
   * whichever view asked for it.
   */
  onChanged: (callback: (snapshot: CliAvailabilitySnapshot) => void): (() => void) => {
    return window.electron.cliAvailability.onChanged(callback);
  },

  /**
   * Fetch the detailed per-agent detection info (resolved path, probe source,
   * block reason, WSL distro). Populated alongside the availability map by
   * `checkAvailability()`/`refresh()` — this call returns the cached details
   * and only triggers a probe if nothing has been cached yet.
   */
  getDetails: (): Promise<AgentCliDetails> => {
    return window.electron.system.getAgentCliDetails();
  },

  /**
   * Every copy of one agent's CLI with the version each reports, the launching
   * copy first. Runs each copy on the machine the agent runs on, so call it only
   * while someone is looking at the answer.
   */
  getCopies: (agentId: string): Promise<AgentCliCopy[]> => {
    return window.electron.agentCliCopies.list(agentId);
  },

  /**
   * Launch `path` for this agent from now on. It has to be one of the copies
   * {@link getCopies} returned; the machine the agent runs on checks again.
   */
  chooseCopy: (agentId: string, path: string): Promise<void> => {
    return window.electron.agentCliCopies.choose(agentId, path);
  },

  /** Back to launching whichever copy detection finds first. */
  resetCopy: (agentId: string): Promise<void> => {
    return window.electron.agentCliCopies.reset(agentId);
  },

  /**
   * After the copy an agent launches changed, from any view, once the machine
   * it runs on has checked again: {@link getDetails} already describes it.
   */
  onCopiesChanged: (callback: (change: { agentId: string }) => void): (() => void) => {
    return window.electron.agentCliCopies.onChanged(callback);
  },
} as const;
