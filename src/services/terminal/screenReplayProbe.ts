import { Terminal } from "@xterm/xterm";
import { loadUnicode11Addon } from "./TerminalAddonManager";

// How SerializeAddon switches to the alternate screen.
const ALT_SCREEN_ENTRY = "\x1b[?1049h";

/**
 * Whether writing a host's screen to a cleared screen of the pane's grid keeps
 * every row on that screen (#18452). A row the serializer lays out wider than
 * the grid (a wide character overwritten at the last column with autowrap
 * off, or a width the host measured differently) wraps during the replay and
 * scrolls the pane's oldest history out at its cap. The screen is replayed
 * into a throwaway terminal with the pane's width table first.
 *
 * A screen that switches to the alternate screen is replayed a second time
 * with the switch refused, as a pane whose agent blocks it parses it: the
 * policy is read when xterm parses the write, after this check, so both ways
 * must keep the history.
 */
export async function screenReplayStaysOnScreen(
  data: string,
  pane: { cols: number; rows: number; unicode: { activeVersion: string } }
): Promise<boolean> {
  if (!(await replayStaysOnScreen(data, pane, false))) return false;
  return !data.includes(ALT_SCREEN_ENTRY) || replayStaysOnScreen(data, pane, true);
}

async function replayStaysOnScreen(
  data: string,
  pane: { cols: number; rows: number; unicode: { activeVersion: string } },
  refuseAltScreen: boolean
): Promise<boolean> {
  const probe = new Terminal({
    cols: pane.cols,
    rows: pane.rows,
    scrollback: pane.rows,
    allowProposedApi: true,
  });
  try {
    if (refuseAltScreen) {
      probe.parser.registerCsiHandler({ prefix: "?", final: "h" }, (params) =>
        params.some((param) => param === 1049)
      );
    }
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
