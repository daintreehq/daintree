import type { Terminal } from "@xterm/xterm";
import type { TerminalInputWriter } from "@shared/types/terminalInputWriter";
import { PERSON_WRITER } from "@shared/utils/terminalInputWriter";

interface XtermUserInputCore {
  coreService?: {
    onUserInput?: (listener: () => void) => { dispose(): void };
  };
}

/** Who pressed the key or button behind `event`: nobody, when script made it (#18528). */
export function writerOfEvent(event: Event): TerminalInputWriter | undefined {
  return event.isTrusted ? PERSON_WRITER : undefined;
}

/**
 * Tells what a person typed or pasted into an xterm from what it sends by
 * itself (#18528), which `onData` mixes together.
 *
 * xterm fires its internal `onUserInput` right before the `onData` of anything
 * that came from the keyboard, an IME or a paste, and never before a reply to
 * the program. It isn't public API, so a build without it names nobody. Nor is
 * input made by a scripted event taken for a person's: an IME commit arrives
 * from a timer, with no event under it, and is.
 */
export function trackTypedInput(terminal: Terminal): {
  /** Who sent the data `onData` is being called with. Read once per call. */
  take(): TerminalInputWriter | undefined;
  dispose(): void;
} {
  let typed = false;
  const core = (terminal as Terminal & { _core?: XtermUserInputCore })._core;
  const subscription = core?.coreService?.onUserInput?.(() => {
    const event = window.event;
    typed = event === undefined || event === null || event.isTrusted;
  });
  return {
    take() {
      const was = typed;
      typed = false;
      return was ? PERSON_WRITER : undefined;
    },
    dispose: () => subscription?.dispose(),
  };
}
