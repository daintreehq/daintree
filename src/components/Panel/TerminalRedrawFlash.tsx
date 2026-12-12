import { useEffect, useState } from "react";
import { DURATION_300 } from "@/lib/animationUtils";
import {
  TERMINAL_REDRAW_FLASH_EVENT,
  type TerminalRedrawFlashDetail,
} from "@/services/terminal/redrawFlash";

// The overlay's --duration-300 animation, and how long the static ring stays
// up under reduced motion.
const REDRAW_FLASH_MS = DURATION_300;

/**
 * The flash a person's Redraw puts on its pane every time it runs (#18452).
 * Each flash gets a key never used before, so a second Redraw restarts the cue
 * instead of riding out the first. Render it inside the pane's positioned box.
 */
export function TerminalRedrawFlash({ panelId }: { panelId: string }) {
  const [flashKey, setFlashKey] = useState<number | null>(null);
  useEffect(() => {
    let flashTimer: number | null = null;
    let flashes = 0;
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<TerminalRedrawFlashDetail>).detail;
      if (!detail || detail.panelId !== panelId) return;
      flashes += 1;
      setFlashKey(flashes);
      if (flashTimer !== null) window.clearTimeout(flashTimer);
      flashTimer = window.setTimeout(() => {
        setFlashKey(null);
        flashTimer = null;
      }, REDRAW_FLASH_MS);
    };
    window.addEventListener(TERMINAL_REDRAW_FLASH_EVENT, handler);
    return () => {
      window.removeEventListener(TERMINAL_REDRAW_FLASH_EVENT, handler);
      if (flashTimer !== null) window.clearTimeout(flashTimer);
      setFlashKey(null);
    };
  }, [panelId]);

  if (flashKey === null) return null;
  return (
    <span
      key={flashKey}
      className="terminal-redraw-flash-overlay"
      data-testid="terminal-redraw-flash"
      aria-hidden="true"
    />
  );
}
