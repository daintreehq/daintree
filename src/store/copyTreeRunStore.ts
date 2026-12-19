import { create } from "zustand";

/**
 * Clipboard-bound copy-tree runs currently in flight, whatever started them —
 * File tree options' Copy context, Cmd+Shift+C, the palette, a recents replay,
 * a context menu, or an MCP/assistant dispatch. That submenu (#18514) holds its
 * copy entries back while this count is above zero, so an agent-driven copy
 * blocks a second one exactly like a clicked one.
 *
 * A count rather than a boolean: runs can overlap (an MCP copy landing while a
 * manual one is generating), and a boolean would let the first completion
 * release the entries under the run still going.
 */
interface CopyTreeRunState {
  activeRunCount: number;
  beginRun: () => void;
  endRun: () => void;
}

export const useCopyTreeRunStore = create<CopyTreeRunState>((set) => ({
  activeRunCount: 0,
  beginRun: () => set((s) => ({ activeRunCount: s.activeRunCount + 1 })),
  // Clamped so a double-settled promise can never wedge the count negative and
  // leave the next run unguarded.
  endRun: () => set((s) => ({ activeRunCount: Math.max(0, s.activeRunCount - 1) })),
}));
