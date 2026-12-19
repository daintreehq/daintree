import type {
  CanopyInputLineReading,
  CanopyInputMark,
  CanopyRunTarget,
} from "../../../shared/types/ipc/canopy.js";
import {
  inputSuggestionRuleFor,
  observeInputLine,
} from "../../../shared/utils/terminalInputLine.js";
import type { PtyClient } from "../PtyClient.js";

/** Screens read at once for one ask: a bulk trash names up to the trash's own limit. */
const READ_CONCURRENCY = 4;

export type InputLinePtyClient = Pick<PtyClient, "getTerminalAsync" | "getSerializedStateAsync">;

/** The input a terminal's record says it took (#18494), for a later record to be held against. */
export function inputMarkOf(record: {
  lastTypedInputAt?: number;
  lastOwnedPromptInput?: { at: number };
  lastForeignPromptInputAt?: number;
  lastStateChange?: number;
}): CanopyInputMark {
  const prompts = [record.lastOwnedPromptInput?.at, record.lastForeignPromptInputAt].filter(
    (at): at is number => at !== undefined
  );
  return {
    ...(record.lastTypedInputAt !== undefined ? { typedAt: record.lastTypedInputAt } : {}),
    ...(prompts.length > 0 ? { promptAt: Math.max(...prompts) } : {}),
    ...(record.lastStateChange !== undefined ? { stateAt: record.lastStateChange } : {}),
  };
}

/**
 * What one run's input box holds, read off its screen, with the input its
 * host recorded as of the read. A run that is gone, respawned, exited or
 * unreadable reads as `unknown`: nothing was seen.
 */
async function readInputLine(
  ptyClient: InputLinePtyClient,
  target: CanopyRunTarget
): Promise<CanopyInputLineReading> {
  const unknown: CanopyInputLineReading = { runId: target.runId, state: "unknown" };
  const record = await ptyClient.getTerminalAsync(target.runId).catch(() => null);
  if (!record || record.spawnedAt !== target.spawnedAt || record.isExited === true) {
    return unknown;
  }
  const snapshot = await ptyClient
    .getSerializedStateAsync(target.runId, { tailRows: 0 })
    .catch(() => null);
  // No screen, no mark: a draft already there couldn't be ruled out.
  if (!snapshot) return unknown;
  // The two RPCs resolve the id separately: a respawn between them would hand
  // back another terminal's screen.
  const after = await ptyClient.getTerminalAsync(target.runId).catch(() => null);
  if (!after || after.spawnedAt !== target.spawnedAt || after.isExited === true) return unknown;
  const rule = inputSuggestionRuleFor(after.detectedAgentId ?? after.launchAgentId);
  // As of the later record, so input that landed while the screen was read is in it.
  return {
    runId: target.runId,
    state: observeInputLine(snapshot.data, rule).inputLine.state,
    mark: inputMarkOf(after),
  };
}

/**
 * The state of each run's input box, read here on the machine its terminal
 * runs on, so a bulk trash can leave a typed draft unticked. A run named twice
 * is read once.
 */
export async function readInputLines(
  ptyClient: InputLinePtyClient,
  targets: readonly CanopyRunTarget[]
): Promise<CanopyInputLineReading[]> {
  const unique = new Map<string, CanopyRunTarget>();
  for (const target of targets) {
    const key = `${target.runId}\u0000${target.spawnedAt}`;
    if (!unique.has(key)) unique.set(key, target);
  }
  const queue = [...unique.values()];
  const readings: CanopyInputLineReading[] = [];
  const worker = async () => {
    for (let target = queue.shift(); target !== undefined; target = queue.shift()) {
      readings.push(await readInputLine(ptyClient, target));
    }
  };
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, queue.length) }, worker));
  return readings;
}
