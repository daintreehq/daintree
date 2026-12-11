/**
 * Which views' current documents have their toast listener mounted (#18440).
 *
 * A view registers for host events before its document loads, and the App
 * chunk that mounts the listener is imported after `did-finish-load`, so a
 * live WebContents that accepts a send is no proof anyone heard it. A document
 * is ready from its `app:first-interactive` until the next document on the
 * same view sends `app:boot` (a reload keeps the WebContents id).
 */
const readyWebContents = new Set<number>();

interface ViewLike {
  readonly id: number;
  isDestroyed(): boolean;
  isLoadingMainFrame(): boolean;
  isCrashed(): boolean;
}

/** A new document on this view started booting; its listener isn't mounted yet. */
export function noteRendererBooting(webContentsId: number): void {
  readyWebContents.delete(webContentsId);
}

/** The view's current document reported first-interactive. */
export function noteRendererFirstInteractive(webContentsId: number): void {
  readyWebContents.add(webContentsId);
}

/** Whether a toast sent to this view now reaches a mounted listener. */
export function isRendererListening(wc: ViewLike): boolean {
  if (wc.isDestroyed()) {
    readyWebContents.delete(wc.id);
    return false;
  }
  return readyWebContents.has(wc.id) && !wc.isLoadingMainFrame() && !wc.isCrashed();
}

/** Test-only: a fresh session. */
export function resetRendererReadinessForTest(): void {
  readyWebContents.clear();
}
