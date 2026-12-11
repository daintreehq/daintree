/**
 * Which views' current documents have their toast listener mounted (#18440).
 *
 * A view registers for host events before its document loads, and the App
 * chunk that mounts the listener is imported after `did-finish-load`, so a
 * live WebContents that accepts a send is no proof anyone heard it. A document
 * is ready from its `app:first-interactive` until the view navigates to a new
 * document, boots one, or its renderer dies (a reload keeps the WebContents id).
 */
const readyWebContents = new Set<number>();
const readyListeners = new Set<(webContentsId: number) => void>();

interface ViewLike {
  readonly id: number;
  isDestroyed(): boolean;
  isLoadingMainFrame(): boolean;
  isCrashed(): boolean;
}

/**
 * A new document on this view started booting, or its renderer died (a crash
 * can be followed by the recovery page, which never boots the App): no
 * listener is mounted until the next first-interactive.
 */
export function noteRendererBooting(webContentsId: number): void {
  readyWebContents.delete(webContentsId);
}

/** The view's current document reported first-interactive. */
export function noteRendererFirstInteractive(webContentsId: number): void {
  readyWebContents.add(webContentsId);
  for (const listener of readyListeners) {
    try {
      listener(webContentsId);
    } catch (error) {
      console.warn("[rendererReadiness] ready listener failed:", error);
    }
  }
}

/** Called each time a view's document reports first-interactive. */
export function onRendererFirstInteractive(listener: (webContentsId: number) => void): () => void {
  readyListeners.add(listener);
  return () => readyListeners.delete(listener);
}

/** Whether a toast sent to this view now reaches a mounted listener. */
export function isRendererListening(wc: ViewLike): boolean {
  if (wc.isDestroyed()) {
    readyWebContents.delete(wc.id);
    return false;
  }
  return readyWebContents.has(wc.id) && !wc.isLoadingMainFrame() && !wc.isCrashed();
}

/** Test-only: no view is ready. Listeners stay with the owners that dispose them. */
export function resetRendererReadinessForTest(): void {
  readyWebContents.clear();
}
