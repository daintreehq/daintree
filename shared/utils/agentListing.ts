import { isBuiltInAgentId, BUILT_IN_AGENT_IDS } from "../config/agentIds.js";
import { agentToolbarPin, type AgentToolbarPins } from "../types/ipc/agentToolbarPins.js";
import type { AgentAvailabilityState } from "../types/ipc/system.js";
import { isAgentInstalled, isAgentLaunchable } from "./agentAvailability.js";
import { isAgentToolbarVisible } from "./agentPinned.js";
import { formatErrorMessage } from "./errorMessage.js";

/** The agents a listing reports, in the launcher's order. */
export function listedAgentIds(registry: Readonly<Record<string, unknown>>): string[] {
  return [
    ...BUILT_IN_AGENT_IDS.filter((id) => Object.hasOwn(registry, id)),
    ...Object.keys(registry)
      .filter((id) => !isBuiltInAgentId(id))
      .sort(),
  ];
}

export interface AvailableAgentListingSources {
  registry: Readonly<Record<string, { name?: string } | undefined>>;
  userRegistry: Readonly<Record<string, unknown>>;
  /** The toolbar pins of the machine the answer describes (#14702). */
  pins: Readonly<AgentToolbarPins> | null | undefined;
  availability: Readonly<Record<string, AgentAvailabilityState | undefined>>;
  /**
   * When the host published the check `availability` comes from, epoch ms on
   * the host's clock; `null` when none has this session and `availability` is
   * a hydrating cache.
   */
  checkedAt: number | null;
  /** The same check's per-agent detail: one it didn't observe reports no verdict. */
  details?: Readonly<Record<string, { unconfirmed?: "timeout" | "error" } | undefined>>;
  /** How a requested recheck went, when one was requested (#18466). */
  recheck?: AvailableAgentRecheck;
}

export type AvailableAgentRecheck = { status: "done" } | { status: "failed"; error: string };

/**
 * How long `agent.listAvailable`'s `recheck` waits: a PATH refresh and a probe,
 * 10s each, while the whole call still answers inside the 30s MCP dispatch
 * timeout and the view's 25s discovery deadline.
 */
export const AVAILABILITY_RECHECK_TIMEOUT_MS = 22_000;

/**
 * Wait for `recheck`, a check that starts after this call, under
 * {@link AVAILABILITY_RECHECK_TIMEOUT_MS}. Whatever it does, the caller keeps
 * what it held before when it fails; a late check still publishes as usual.
 */
export async function runAvailabilityRecheck(
  recheck: () => Promise<unknown>
): Promise<AvailableAgentRecheck> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<AvailableAgentRecheck>((resolve) => {
    timer = setTimeout(
      () =>
        resolve({
          status: "failed",
          error: `No check finished within ${AVAILABILITY_RECHECK_TIMEOUT_MS / 1000}s`,
        }),
      AVAILABILITY_RECHECK_TIMEOUT_MS
    );
  });
  try {
    return await Promise.race([
      Promise.resolve()
        .then(recheck)
        .then(
          (): AvailableAgentRecheck => ({ status: "done" }),
          (error: unknown): AvailableAgentRecheck => ({
            status: "failed",
            error: formatErrorMessage(error, "The CLI check failed"),
          })
        ),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export interface AvailableAgentListing {
  complete: true;
  availabilityComplete: boolean;
  checkedAt: number | null;
  /**
   * Why a requested recheck failed, or the agents it couldn't confirm. The
   * listing is then the newest check this side holds.
   */
  recheckError?: string;
  agents: Array<{
    id: string;
    displayName: string;
    source: "built-in" | "user" | "plugin";
    launchable?: boolean;
    availability?: AgentAvailabilityState;
    installed?: boolean;
    pinned?: boolean;
    toolbarVisible?: boolean;
  }>;
}

/**
 * The `agent.listAvailable` answer, from whichever side holds the sources: a
 * view's stores, or the host's own services when no view is open (#13495).
 */
export function buildAvailableAgentListing({
  registry,
  userRegistry,
  pins,
  availability,
  checkedAt,
  details,
  recheck,
}: AvailableAgentListingSources): AvailableAgentListing {
  const registryIds = listedAgentIds(registry);
  // Only certify completeness once a live probe has run: a hydrating cache
  // synthesizes "missing" for unprobed agents, which would otherwise pass
  // the own-key check and mislabel a never-checked agent as uninstalled.
  const availabilityLive = checkedAt !== null;
  // An agent the check didn't observe holds an earlier check's state, or none,
  // which `checkedAt` would otherwise vouch for.
  const observed = (id: string) =>
    availabilityLive && Object.hasOwn(availability, id) && details?.[id]?.unconfirmed === undefined;
  // A finished recheck didn't establish whatever the listing gives no verdict
  // for, which includes an agent registered after its check began.
  const unobserved = recheck?.status === "done" ? registryIds.filter((id) => !observed(id)) : [];
  const recheckError =
    recheck?.status === "failed"
      ? recheck.error
      : unobserved.length > 0
        ? `The check couldn't confirm ${unobserved.join(", ")}`
        : undefined;
  return {
    complete: true,
    availabilityComplete: availabilityLive && registryIds.every(observed),
    checkedAt,
    ...(recheckError === undefined ? {} : { recheckError }),
    agents: registryIds.map((id) => {
      // `rawState` mirrors what the toolbar renders (used for toolbarVisible);
      // `probedState` is the authoritative probe result we're willing to
      // report as availability/installed/launchable — undefined until observed.
      const rawState = availability[id];
      const probedState = observed(id) ? rawState : undefined;
      const builtIn = isBuiltInAgentId(id);
      const pin = builtIn ? agentToolbarPin(pins, id) : undefined;
      return {
        id,
        displayName: registry[id]?.name ?? id,
        source: builtIn
          ? ("built-in" as const)
          : Object.prototype.hasOwnProperty.call(userRegistry, id)
            ? ("user" as const)
            : ("plugin" as const),
        ...(probedState
          ? {
              availability: probedState,
              installed: isAgentInstalled(probedState),
              launchable: isAgentLaunchable(probedState),
            }
          : {}),
        ...(pin !== undefined ? { pinned: pin } : {}),
        ...(builtIn ? { toolbarVisible: isAgentToolbarVisible(pin, rawState) } : {}),
      };
    }),
  };
}
