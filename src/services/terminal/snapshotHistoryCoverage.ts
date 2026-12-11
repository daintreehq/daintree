import type { SerializedTerminalSnapshot } from "@shared/types/terminal";

/**
 * Whether replacing a pane's buffer with a host snapshot keeps every history
 * row the pane has (#18452). Both are fed the same output, so a mirror that
 * never dropped a row holds all of the pane's history, and the rows a garbled
 * pane has beyond it are the corruption. A mirror that did drop rows (its
 * scrollback filled, or a trim cut an idle mirror the pane still shows) holds
 * only its newest `historyRows`, which must reach as far back as the pane's.
 * Rows are only comparable at one width, so a snapshot captured at another
 * width covers only a pane with no history.
 */
export function snapshotCoversPaneHistory(
  pane: { cols: number; scrolledOffRows: number },
  snapshot: Pick<SerializedTerminalSnapshot, "cols" | "historyRows" | "historyEvicted">
): boolean {
  if (!snapshot.historyEvicted) return true;
  if (snapshot.cols !== pane.cols) return pane.scrolledOffRows === 0;
  return (snapshot.historyRows ?? 0) >= pane.scrolledOffRows;
}
