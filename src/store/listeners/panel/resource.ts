import { useResourceMonitoringStore } from "@/store/resourceMonitoringStore";
import { flushPanelPersistence } from "@/store/slices";
import { draftInputPersistence } from "@/store/persistence/draftInputPersistence";
import { DisposableStore, toDisposable } from "@/utils/disposable";
import { isProjectViewCached, subscribeProjectViewCachedFlush } from "@/lib/viewCacheState";
import { composerSendsInFlight, subscribeComposerSendsSettled } from "@/lib/composerSendsInFlight";
import { useTerminalInputStore } from "@/store/terminalInputStore";

/**
 * How long a hide edge waits for sends still on their way, within main's own
 * hold on a cached view's flush (`CACHED_VIEW_FLUSH_TIMEOUT_MS`).
 */
export const HIDE_FLUSH_SEND_WAIT_MS = 2_500;

function voiceSendsPending(): boolean {
  return useTerminalInputStore.getState().voiceSubmittingPanels.size > 0;
}

/**
 * Null when no send is waiting on dictation or on its terminal; otherwise
 * settles once none is, or the wait runs out. A dictated send hands its text
 * to the composer before its wait ends, so the composer's send is under way by
 * the time the first wait is over.
 */
function whenPendingSendsSettle(timeoutMs: number): Promise<void> | null {
  if (!voiceSendsPending() && !composerSendsInFlight()) return null;
  return new Promise((resolve) => {
    const check = () => {
      if (!voiceSendsPending() && !composerSendsInFlight()) finish();
    };
    const offVoice = useTerminalInputStore.subscribe(check);
    const offComposer = subscribeComposerSendsSettled(check);
    const timer = setTimeout(() => finish(), timeoutMs);
    function finish() {
      clearTimeout(timer);
      offVoice();
      offComposer();
      resolve();
    }
  });
}

export function setupResourceListeners(): DisposableStore {
  const d = new DisposableStore();

  // Resource metrics listener
  d.add(
    toDisposable(
      window.electron.terminal.onResourceMetrics((data) => {
        const rmStore = useResourceMonitoringStore.getState();
        if (rmStore.enabled) {
          rmStore.updateMetrics(data.metrics, data.timestamp);
        }
      })
    )
  );

  // Flush pending terminal persistence — panel/tab-group layout and draft
  // inputs (#11352) — once nobody can see this view, so a change made inside
  // the debounce window isn't lost. A project switch caches the view, which
  // fires no `beforeunload` and no `visibilitychange` (a cached view reports
  // "visible" forever, see `viewCacheState`), so main's cached edge is the cue
  // there; main keeps the view unfrozen and resident until the returned promise
  // settles, within a bounded wait (#15651). Hiding or minimizing the window
  // still flips `document.hidden`. Matches `useFlushOnHide`. (Full app quit
  // ends in `app.exit()`, which may surface neither — that gap is pre-existing
  // and out of scope here.)
  // A driver's drafts also go up as they're typed, so watchers can follow them.
  d.add(toDisposable(draftInputPersistence.startLiveSync()));

  const flushOnHide = (): Promise<unknown> => {
    const panels = flushPanelPersistence();
    draftInputPersistence.flushAll();
    // `flushAll` queues each project's write synchronously, so this sees them.
    const drafts = draftInputPersistence.whenIdle();
    // A send pressed just before the switch clears its draft after the flush
    // above saved it, and an evicted view would never send that removal: the
    // view is held until the clear has queued it and it has landed (#18161).
    const sends = whenPendingSendsSettle(HIDE_FLUSH_SEND_WAIT_MS)?.then(() =>
      draftInputPersistence.whenIdle()
    );
    return Promise.all([panels, drafts, sends]);
  };
  const flushOnCached = (): Promise<unknown> => {
    // Queued first, so the drafts the switch carried go up again behind main's
    // save of them before anything else does.
    draftInputPersistence.resendOutgoingSaves();
    return flushOnHide();
  };
  const handleVisibilityChange = () => {
    if (!document.hidden) return;
    void flushOnHide();
  };
  document.addEventListener("visibilitychange", handleVisibilityChange);
  d.add(
    toDisposable(() => document.removeEventListener("visibilitychange", handleVisibilityChange))
  );
  d.add(toDisposable(subscribeProjectViewCachedFlush(flushOnCached)));
  // Both signals are edges: cover a view already hidden or cached when the
  // listeners register (e.g. a fast project switch between render and this).
  if (document.hidden || isProjectViewCached()) void flushOnHide();

  return d;
}
