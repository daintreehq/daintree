import type { ActionDispatchResult } from "../../../shared/types/actions.js";

/**
 * Who may launch an agent under a caller-named panel id. An id is not a
 * panel's identity: once its panel is gone another could open under it, and an
 * MCP launch's kept answer would then name a panel that call never opened
 * (#18577). So no launch, an MCP session's or a plugin's, takes an id another
 * is dispatching under or a kept answer still names. Two at once would also both
 * pass the in-use check before either pane is tracked, and the one whose spawn is
 * refused would be recorded as owning the other's pane, past a restart too (#18314).
 */

/** How many calls hold each id: a one-call launch and its own launch step both do. */
const held = new Map<string, number>();
const rememberedChecks = new Set<(terminalId: string) => boolean>();

/** Hold `terminalId` for a launch across every session; call the answer once to let it go. */
export function holdLaunchId(terminalId: string): () => void {
  held.set(terminalId, (held.get(terminalId) ?? 0) + 1);
  return () => {
    const left = (held.get(terminalId) ?? 1) - 1;
    if (left > 0) held.set(terminalId, left);
    else held.delete(terminalId);
  };
}

export function isLaunchIdHeld(terminalId: string): boolean {
  return held.has(terminalId);
}

/** Have plugin launches ask `check` whether a kept MCP answer names an id. */
export function addRememberedLaunchCheck(check: (terminalId: string) => boolean): () => void {
  rememberedChecks.add(check);
  return () => rememberedChecks.delete(check);
}

/** Run a plugin's dispatch, refusing an `agent.launch` under an id that is taken. */
export async function withPluginLaunchId(
  actionId: string,
  args: unknown,
  dispatch: () => Promise<ActionDispatchResult>
): Promise<ActionDispatchResult> {
  const requestedId =
    actionId === "agent.launch"
      ? (args as { requestedId?: unknown } | null | undefined)?.requestedId
      : undefined;
  if (typeof requestedId !== "string") return dispatch();
  if (isLaunchIdHeld(requestedId) || [...rememberedChecks].some((check) => check(requestedId))) {
    return {
      ok: false,
      error: {
        code: "VALIDATION_ERROR",
        message:
          `Another launch is using the id '${requestedId}', or used it within the last few ` +
          `minutes. Nothing was launched. Omit the requested id, or choose another.`,
      },
    };
  }
  const release = holdLaunchId(requestedId);
  try {
    return await dispatch();
  } finally {
    release();
  }
}
