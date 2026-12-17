import { formatForTerminalPaste } from "@shared/utils/terminalInputProtocol";
import type { TerminalInputWriter } from "@shared/types/terminalInputWriter";
import { writerOfEvent } from "./typedInputWriter";

export interface PrimarySelectionDeps {
  hostElement: HTMLElement;
  terminalId: string;
  getCachedSelection: () => string | undefined;
  getBracketedPasteMode: () => boolean;
  isDisposed: () => boolean;
  isInputLocked: () => boolean;
  writeToPty: (id: string, data: string, writer?: TerminalInputWriter) => void;
  notifyUserInput: (id: string) => void;
  writeSelection: (text: string) => Promise<void>;
  readSelection: () => Promise<{ text: string }>;
}

// Installs Linux PRIMARY selection listeners on the terminal host element:
// - mouseup writes the cached selection to PRIMARY (copy-on-select)
// - auxclick (button 1) reads PRIMARY and pastes into the PTY (middle-click paste)
//
// Write-on-mouseup avoids Chromium's per-mousemove selection spam during drag.
// auxclick uses capture phase because xterm.js 6.0 stopPropagation()s on bubble.
//
// Chromium pastes PRIMARY on a middle-button release by itself (Blink's
// PasteGlobalSelection, run after auxclick unless the mouseup was cancelled),
// into whatever editable element holds focus — xterm's helper textarea when
// the terminal is focused, which xterm then pastes too. Cancelling the
// middle-button mouseup leaves the auxclick read below as the only paste.
export function installLinuxPrimarySelectionListeners(deps: PrimarySelectionDeps): () => void {
  const {
    hostElement,
    terminalId,
    getCachedSelection,
    getBracketedPasteMode,
    isDisposed,
    isInputLocked,
    writeToPty,
    notifyUserInput,
    writeSelection,
    readSelection,
  } = deps;

  const onMouseUp = (event: MouseEvent) => {
    // Only respond to primary-button releases — middle/right-click releases
    // after an existing selection would otherwise re-issue a redundant write.
    if (event.button !== 0) return;
    const sel = getCachedSelection();
    if (!sel) return;
    void writeSelection(sel).catch(() => {
      // Silent — PRIMARY writes fail on minimal Wayland compositors without
      // zwp_primary_selection_v1. Copy-on-select is a convenience, not critical.
    });
  };

  const onMiddleMouseUp = (event: MouseEvent) => {
    if (event.button === 1) event.preventDefault();
  };

  const onAuxClick = async (event: MouseEvent) => {
    if (event.button !== 1) return;
    if (isInputLocked()) return;
    event.preventDefault();
    event.stopPropagation();
    const writer = writerOfEvent(event);
    try {
      const { text } = await readSelection();
      if (!text) return;
      if (isDisposed() || isInputLocked()) return;
      // A PRIMARY selection is whatever was on screen, escape sequences from a
      // program's own output included, so it cannot reach the parser as it
      // stands in either mode. `formatForTerminalPaste` owns both branches and
      // the line-ending encoding each one needs.
      const payload = formatForTerminalPaste(text, {
        bracketedPasteMode: getBracketedPasteMode(),
      });
      writeToPty(terminalId, payload, writer);
      notifyUserInput(terminalId);
    } catch {
      // UNSUPPORTED on non-Linux, IPC failure during shutdown, etc.
    }
  };

  hostElement.addEventListener("mouseup", onMouseUp);
  hostElement.addEventListener("mouseup", onMiddleMouseUp, { capture: true });
  hostElement.addEventListener("auxclick", onAuxClick, { capture: true });

  return () => {
    hostElement.removeEventListener("mouseup", onMouseUp);
    hostElement.removeEventListener("mouseup", onMiddleMouseUp, { capture: true });
    hostElement.removeEventListener("auxclick", onAuxClick, { capture: true });
  };
}
