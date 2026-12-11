// A person's Redraw flashes its pane every time (#18452), so it reads as done
// even when nothing on screen changes. A window event keeps the cosmetic cue
// out of every store; each project view has its own window.
export const TERMINAL_REDRAW_FLASH_EVENT = "daintree:terminal-redraw-flash";

export interface TerminalRedrawFlashDetail {
  panelId: string;
}

export function emitTerminalRedrawFlash(panelId: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<TerminalRedrawFlashDetail>(TERMINAL_REDRAW_FLASH_EVENT, {
      detail: { panelId },
    })
  );
}
