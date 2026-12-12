import { Terminal } from "@xterm/xterm";
import { loadUnicode11Addon } from "./TerminalAddonManager";

/**
 * Whether writing a host's screen to a cleared screen of the pane's grid keeps
 * every row on that screen (#18452). A row the serializer lays out wider than
 * the grid (a wide character overwritten at the last column with autowrap
 * off, or a width the host measured differently) wraps during the replay and
 * scrolls the pane's oldest history out at its cap. The screen is replayed
 * into a throwaway terminal with the pane's width table first. A pane whose
 * agent refuses the alternate screen never takes the host's alternate frame:
 * a repaint lands only on the screen the pane already shows.
 */
export async function screenReplayStaysOnScreen(
  data: string,
  pane: { cols: number; rows: number; unicode: { activeVersion: string } }
): Promise<boolean> {
  const probe = new Terminal({
    cols: pane.cols,
    rows: pane.rows,
    scrollback: pane.rows,
    allowProposedApi: true,
  });
  try {
    if (pane.unicode.activeVersion !== probe.unicode.activeVersion) {
      const Unicode11Addon = await loadUnicode11Addon();
      probe.loadAddon(new Unicode11Addon());
      probe.unicode.activeVersion = pane.unicode.activeVersion;
    }
    await new Promise<void>((resolve) => probe.write(data, resolve));
    return probe.buffer.normal.baseY === 0;
  } finally {
    probe.dispose();
  }
}
