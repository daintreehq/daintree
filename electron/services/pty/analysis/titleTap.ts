import type { Terminal as HeadlessTerminalType } from "@xterm/headless";

export interface TitleTap {
  /**
   * Runs a replay of saved output whose titles the program never set in this
   * run, so none of them is reported.
   */
  withholdDuring<T>(replay: () => T): T;
  dispose(): void;
}

/**
 * Reports every title the mirror's parser sets from the PTY's output (#18369):
 * OSC 0 and 2 with either terminator, split across chunks or not, and the
 * title stack's restores, exactly as a view's xterm would see them.
 */
export function installTitleTap(
  terminal: HeadlessTerminalType,
  onTitle: (title: string) => void
): TitleTap {
  let withheld = 0;
  const subscription = terminal.onTitleChange((title) => {
    if (withheld === 0) onTitle(title);
  });
  return {
    withholdDuring: (replay) => {
      withheld++;
      try {
        return replay();
      } finally {
        // Parsed right after the replay's own writes and before anything
        // written later, which xterm parses in order.
        terminal.write("", () => {
          withheld--;
        });
      }
    },
    dispose: () => {
      try {
        subscription.dispose();
      } catch {
        // The mirror may already be gone.
      }
    },
  };
}
