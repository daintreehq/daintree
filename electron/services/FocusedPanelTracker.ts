import type { PluginFocusedPanel } from "../../shared/types/plugin.js";
import {
  NO_FOCUSED_PANEL,
  pluginFocusedPanelEquals,
  toPluginFocusedPanel,
} from "../../shared/utils/pluginFocusedPanel.js";

/** The focused panel, plus the project view it was reported from, when that is known. */
export interface FocusedPanelState {
  readonly panel: PluginFocusedPanel;
  readonly workspaceId: string | null;
}

export const NO_FOCUSED_PANEL_STATE: FocusedPanelState = Object.freeze({
  panel: NO_FOCUSED_PANEL,
  workspaceId: null,
});

interface SenderReport {
  windowId: number;
  workspaceId: string | null;
  panel: PluginFocusedPanel;
  seq: number;
}

/** A view on another machine, as its Shell resolved it: native focus is only observable there. */
interface RemoteReport {
  workspaceId: string | null;
  panel: PluginFocusedPanel;
  focused: boolean;
  seq: number;
}

export interface FocusedPanelSenderChecks {
  /** The reporting webContents holds native keyboard focus in its window. */
  isFocused: (webContentsId: number) => boolean;
  /**
   * The reporting webContents is its window's active project view. Consulted
   * only when no reporting view holds native focus, which is the case while
   * a `<webview>` guest inside the view has it.
   */
  isActive: (webContentsId: number) => boolean;
  /** The project a reporting view belongs to, read when composing so a view registered after its first report is still attributed. */
  workspaceOf: (webContentsId: number) => string | null;
}

/**
 * Which kind of panel has real focus, app-wide (#13221). Each fact comes from
 * the process that can actually observe it: the panel (kind, agent flag,
 * worktree) from the project view's renderer, and OS foreground from the
 * BrowserWindow, because a child view's webContents does not reliably blur
 * when its window does.
 */
export class FocusedPanelTracker {
  private readonly reports = new Map<number, SenderReport>();
  private readonly remoteReports = new Map<number, RemoteReport>();
  private focusedWindowId: number | null = null;
  private seq = 0;
  /** When this machine's own screen last gained focus or reported a panel, on the shared `seq` clock. */
  private localActivitySeq = 0;
  private current: FocusedPanelState = NO_FOCUSED_PANEL_STATE;
  private readonly listeners = new Set<(state: FocusedPanelState, changedAt: number) => void>();
  private checks: Partial<FocusedPanelSenderChecks>;
  private readonly pendingChanges: Array<{
    state: FocusedPanelState;
    changedAt: number;
    listeners: ReadonlyArray<(state: FocusedPanelState, changedAt: number) => void>;
  }> = [];
  private dispatching = false;

  constructor(checks: Partial<FocusedPanelSenderChecks> = {}) {
    this.checks = checks;
  }

  /** Installed by main, which owns the webContents registry this module stays free of. */
  setSenderChecks(checks: Partial<FocusedPanelSenderChecks>): void {
    this.checks = checks;
    this.recompute();
  }

  /** Re-derive after a fact the checks read changed (a view gained or lost native focus). */
  refresh(): void {
    this.recompute();
  }

  getCurrent(): FocusedPanelState {
    return this.current;
  }

  /**
   * `changedAt` is when the change was committed (`Date.now()`), read once
   * before any listener runs so a slow earlier listener can't move it.
   */
  subscribe(listener: (state: FocusedPanelState, changedAt: number) => void): () => void {
    const entry = (state: FocusedPanelState, changedAt: number) => listener(state, changedAt);
    this.listeners.add(entry);
    return () => {
      this.listeners.delete(entry);
    };
  }

  setFocusedWindow(windowId: number | null): void {
    this.focusedWindowId = windowId;
    if (windowId !== null) this.localActivitySeq = ++this.seq;
    this.recompute();
  }

  /** A window blurred: clears focus only if it was the focused one, so blur-after-focus can't race. */
  blurWindow(windowId: number): void {
    if (this.focusedWindowId !== windowId) return;
    this.focusedWindowId = null;
    this.recompute();
  }

  report(
    webContentsId: number,
    windowId: number,
    workspaceId: string | null,
    payload: unknown
  ): void {
    const seq = ++this.seq;
    this.reports.set(webContentsId, {
      windowId,
      workspaceId,
      panel: toPluginFocusedPanel(payload),
      seq,
    });
    if (windowId === this.focusedWindowId) this.localActivitySeq = seq;
    this.recompute();
  }

  /**
   * A view attached from another machine (Host mode), keyed by its endpoint
   * handle. Its Shell decides `focused` from that machine's own window and view
   * focus. Gaining focus, or a new panel while focused, counts as the latest
   * activity, so a person at the Shell and one at this machine's screen each
   * take over the answer by acting.
   */
  reportRemote(
    handle: number,
    workspaceId: string | null,
    payload: unknown,
    focused: boolean
  ): void {
    const panel = toPluginFocusedPanel(payload);
    const previous = this.remoteReports.get(handle);
    // Gaining focus, or any change of panel while focused (to none included),
    // is that screen's newest activity.
    const moved =
      focused &&
      (previous === undefined ||
        !previous.focused ||
        !pluginFocusedPanelEquals(previous.panel, panel));
    this.remoteReports.set(handle, {
      workspaceId,
      panel,
      focused,
      seq: moved ? ++this.seq : (previous?.seq ?? 0),
    });
    this.recompute();
  }

  removeRemote(handle: number): void {
    if (!this.remoteReports.delete(handle)) return;
    this.recompute();
  }

  removeSender(webContentsId: number): void {
    if (!this.reports.delete(webContentsId)) return;
    this.recompute();
  }

  removeWindow(windowId: number): void {
    for (const [id, report] of this.reports) {
      if (report.windowId === windowId) this.reports.delete(id);
    }
    if (this.focusedWindowId === windowId) this.focusedWindowId = null;
    this.recompute();
  }

  /**
   * The newest screen with focus decides, local or remote, and its answer
   * stands even when it is "no panel" (a sidebar, a dialog): a newer screen
   * focusing nothing in particular must not leave an older one's panel showing.
   */
  private resolve(): FocusedPanelState {
    let remote: RemoteReport | null = null;
    for (const report of this.remoteReports.values()) {
      if (!report.focused) continue;
      if (remote === null || report.seq > remote.seq) remote = report;
    }
    const localFocused = this.focusedWindowId !== null;
    if (remote === null || (localFocused && this.localActivitySeq > remote.seq)) {
      return this.resolveLocal();
    }
    if (remote.panel.kind === null) return NO_FOCUSED_PANEL_STATE;
    return { panel: remote.panel, workspaceId: remote.workspaceId };
  }

  private resolveLocal(): FocusedPanelState {
    const windowId = this.focusedWindowId;
    if (windowId === null) return NO_FOCUSED_PANEL_STATE;
    const { isFocused, isActive, workspaceOf } = this.checks;
    const inWindow: Array<[number, SenderReport]> = [];
    for (const entry of this.reports) {
      if (entry[1].windowId === windowId) inWindow.push(entry);
    }
    // Native focus first: during a project switch the outgoing view can keep
    // focus after the incoming one is already "active".
    let pool = isFocused ? inWindow.filter(([id]) => isFocused(id)) : inWindow;
    if (pool.length === 0 && isActive) pool = inWindow.filter(([id]) => isActive(id));
    let latest: [number, SenderReport] | null = null;
    for (const entry of pool) {
      if (latest === null || entry[1].seq > latest[1].seq) latest = entry;
    }
    if (latest === null || latest[1].panel.kind === null) return NO_FOCUSED_PANEL_STATE;
    const [id, report] = latest;
    return { panel: report.panel, workspaceId: workspaceOf?.(id) ?? report.workspaceId };
  }

  private recompute(): void {
    const next = this.resolve();
    if (
      next.workspaceId === this.current.workspaceId &&
      pluginFocusedPanelEquals(next.panel, this.current.panel)
    ) {
      return;
    }
    this.current = Object.freeze(next);
    // The listeners are the ones subscribed at commit, so one added while an
    // earlier change is still being dispatched doesn't hear this one late.
    this.pendingChanges.push({
      state: this.current,
      changedAt: Date.now(),
      listeners: [...this.listeners],
    });
    // A listener that moves focus itself queues the next change behind this
    // one, so every listener hears each commit, with its own time, in order.
    if (this.dispatching) return;
    this.dispatching = true;
    try {
      for (let change = this.pendingChanges.shift(); change; change = this.pendingChanges.shift()) {
        const { state, changedAt, listeners } = change;
        for (const listener of listeners) {
          if (!this.listeners.has(listener)) continue;
          try {
            listener(state, changedAt);
          } catch (err) {
            console.error("[FocusedPanelTracker] listener failed:", err);
          }
        }
      }
    } finally {
      this.dispatching = false;
    }
  }
}

let instance: FocusedPanelTracker | null = null;

/** The process-wide tracker. Created on first use so tests can construct their own. */
export function getFocusedPanelTracker(): FocusedPanelTracker {
  if (!instance) instance = new FocusedPanelTracker();
  return instance;
}

export function _setFocusedPanelTrackerForTests(tracker: FocusedPanelTracker | null): void {
  instance = tracker;
}
