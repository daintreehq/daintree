import path from "path";
import { events } from "../events.js";
import { CHANNELS } from "../../ipc/channels.js";
import { broadcastToRenderer } from "../../ipc/utils.js";
import { notifyError } from "../../ipc/errorHandlers.js";
import { clearWslGitEntry } from "../../store.js";
import { gitServiceCache } from "../GitServiceCache.js";
import { fileSearchCacheInvalidator } from "./fileSearchCacheInvalidation.js";
import { projectSwitchStatusTiming } from "../ProjectSwitchStatusTiming.js";
import {
  type ProcessEntry,
  type CopyTreeProgressCallback,
  sendToEntryWindows,
  sendToastToEntryWindows,
} from "./types.js";
import type {
  WorkspaceHostEvent,
  WorktreePruneRetainedEntry,
  WorktreeSnapshot,
} from "../../../shared/types/workspace-host.js";
import {
  applyWorktreeTick,
  worktreeTickMatches,
} from "../../../shared/utils/worktreeSnapshotTick.js";
import { spanEnd, spanStart } from "../../utils/stallAttribution.js";
import { buildPruneRetainedToast } from "./pruneRetainedToast.js";

export type EmitFn = (event: string | symbol, ...args: unknown[]) => boolean;

export interface WorkspaceHostEventRouterDeps {
  emit: EmitFn;
  worktreePathToProject: Map<string, string>;
  copyTreeProgressCallbacks: Map<string, CopyTreeProgressCallback>;
  /**
   * The project's id as the registry has it now. A warm host keeps the id it
   * was spawned with, which a remove and re-add of the same folder replaces;
   * a path with no row gets a generated hash.
   */
  currentProjectId?: (projectPath: string) => string | null;
  /** A folder opened without git has a repository now (#18591). */
  onRepositoryDetected?: (entry: ProcessEntry, loaded: boolean) => void;
}

export class WorkspaceHostEventRouter {
  private static readonly RATE_LIMIT_TOKEN_CHANGE_GUARD_MS = 5_000;

  // Coalesce the in-process `sys:worktree:update` bus (#10769). Under
  // multi-agent load the host streams worktree-update snapshots at 10–50/s;
  // each synchronously drives `PullRequestService.handleWorktreeUpdate` (branch
  // diffing, PR-state clears, more log writes) and the MCP session listener,
  // stalling the main thread and lagging keystroke echo. A 50ms coalescing
  // window keyed per worktree collapses bursts (rapid same-worktree snapshots →
  // one emit with the latest state) while staying imperceptible for these
  // consumers. The window is bounded from the first pending update (fixed, not
  // re-armed per update) so an update is delayed at most 50ms and sustained
  // churn can never starve the flush. The direct per-view MessagePort fan-out
  // (DIRECT_RENDERER_EVENTS) and the `worktree-update` plugin-bus emit are
  // intentionally NOT debounced — they drive UI store updates and the
  // PluginService contract.
  private static readonly SYS_WORKTREE_UPDATE_DEBOUNCE_MS = 50;

  private emit: EmitFn;
  private worktreePathToProject: Map<string, string>;
  private copyTreeProgressCallbacks: Map<string, CopyTreeProgressCallback>;

  private forgeCredentialChangeAt = new Map<string, number>();
  private readonly inotifyLimitToastsSent = new Set<"watches" | "instances">();
  private emfileLimitToastSent = false;
  private cloudTeardownFailureToastKeys = new Set<string>();
  /** Resource teardowns already announced, by worktree and start: a settled status repeats on every update. */
  private resourceTeardownSuccessKeys = new Set<string>();
  private readonly currentProjectId?: (projectPath: string) => string | null;
  private readonly onRepositoryDetected?: (entry: ProcessEntry, loaded: boolean) => void;
  private pruneRetainedToastKeys = new Set<string>();
  /**
   * A project's latest kept entries no view was attached to hear, retried
   * through {@link retryPruneRetained} when one attaches rather than left for the next
   * sweep: a phantom whose pointer is gone drops out of `worktree list`, so no
   * ordinary refresh may sweep again (#18440). Weak, so an evicted host's
   * payload goes with it.
   */
  private pendingPruneRetained = new WeakMap<ProcessEntry, WorktreePruneRetainedEntry[]>();

  private pendingSysWorktreeUpdates = new Map<string, WorktreeSnapshot>();
  // Last full snapshot per worktree for each host run, so a `worktree-tick`
  // can be expanded back into the `worktree-update` every consumer below
  // expects. Held by reference, like the sys-bus queue above.
  private lastWorktreeSnapshots = new WeakMap<
    ProcessEntry,
    { epoch: string; byId: Map<string, WorktreeSnapshot> }
  >();
  private sysWorktreeUpdateTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(deps: WorkspaceHostEventRouterDeps) {
    this.emit = deps.emit;
    this.worktreePathToProject = deps.worktreePathToProject;
    this.copyTreeProgressCallbacks = deps.copyTreeProgressCallbacks;
    this.currentProjectId = deps.currentProjectId;
    this.onRepositoryDetected = deps.onRepositoryDetected;
  }

  updateForgeCredentials(
    providerId: string,
    _credentials: import("../../../shared/types/forge.js").Credentials | null
  ): void {
    this.forgeCredentialChangeAt.set(providerId, Date.now());
  }

  private lastWorktreeSnapshotsFor(
    entry: ProcessEntry,
    epoch: string
  ): Map<string, WorktreeSnapshot> {
    let record = this.lastWorktreeSnapshots.get(entry);
    // A new epoch is a new host run whose monitors start from full snapshots.
    if (!record || record.epoch !== epoch) {
      record = { epoch, byId: new Map() };
      this.lastWorktreeSnapshots.set(entry, record);
    }
    return record.byId;
  }

  routeHostEvent(entry: ProcessEntry, event: WorkspaceHostEvent): void {
    switch (event.type) {
      case "worktree-tick": {
        const base = this.lastWorktreeSnapshotsFor(entry, event.epoch).get(event.tick.worktreeId);
        if (!base || !worktreeTickMatches(base, event.tick)) break;
        this.routeHostEvent(entry, {
          type: "worktree-update",
          worktree: applyWorktreeTick(base, event.tick),
          epoch: event.epoch,
          seq: event.seq,
        });
        break;
      }

      case "worktree-update": {
        const worktree = event.worktree;
        const bases = this.lastWorktreeSnapshotsFor(entry, event.epoch);
        const base = bases.get(worktree.id);
        // A retired monitor can still land a late snapshot after its
        // replacement's; it must not become the base the replacement's ticks
        // are checked against.
        if (
          !base ||
          base.generation === undefined ||
          worktree.generation === undefined ||
          worktree.generation >= base.generation
        ) {
          bases.set(worktree.id, worktree);
        }
        if (worktree.path) {
          this.worktreePathToProject.set(path.resolve(worktree.path), entry.projectPath);
        }
        // Watcher-driven file-search invalidation (#12240). Runs here, on the
        // raw event, rather than off `queueSysWorktreeUpdate`'s 50ms window:
        // the whole point is that a keystroke arriving in the same tick sees
        // the dropped index instead of the stale one, and the invalidator's own
        // timestamp check is what keeps unrelated snapshots from costing a
        // rebuild.
        // Guarded because this is the hot path: `worktree-update` streams at
        // 10-50/s under multi-agent load and everything below it — the plugin
        // bus emit, the sys-bus queue, the cloud-teardown notification — would
        // be lost with it if a cache drop ever threw.
        try {
          fileSearchCacheInvalidator.handleWorktreeUpdate(worktree, {
            projectPath: entry.projectPath,
            // `epoch` is reminted on every workspace-host start, so a change of
            // it is the only evidence main gets that the host was down and may
            // have missed filesystem writes entirely.
            hostEpoch: event.epoch,
          });
        } catch (error) {
          console.warn("[workspace-host] file search cache invalidation failed:", error);
        }
        // No renderer relay: the host already fans every worktree-update
        // directly to each per-view worktree MessagePort
        // (DIRECT_RENDERER_EVENTS in electron/workspace-host.ts), and the
        // full snapshot (incl. the per-file changes array) is the heaviest
        // worktree stream — relaying it again via EVENTS_PUSH doubled the
        // renderer-bound serialization for a copy only ReviewHubContent
        // consumed (now migrated to the port). Same shape as the
        // worktree-activated migration below. The main-side emits stay for
        // PluginService and sys-bus consumers.
        this.emit("worktree-update", {
          worktree,
          projectPath: entry.projectPath,
        });
        this.queueSysWorktreeUpdate(worktree);

        // Cloud-side teardown failure: when `phase: "resource-teardown"` ends in
        // `failed` or `timed-out`, the user's cloud resource may still be running
        // and billing — the worktree row is about to disappear, so the inbox is
        // the only durable surface. Fired in transit (before the next phase's
        // `running` snapshot overwrites the status) and debounced per
        // `(worktreeId, startedAt)` so repeated snapshots of the same failure
        // don't spam.
        //
        // Asymmetric: we deliberately do NOT mirror this for `phase: "teardown"`
        // (local cleanup) failures. The directory is about to be removed and the
        // user cannot act differently than by ignoring the signal — notify()'s
        // four-question checklist demotes it. Do not "fix" this asymmetry.
        //
        // A resource teardown skipped because its commands were never approved
        // leaves the resource running exactly as a failed one does, so it takes
        // the same route with its own reason.
        const status = worktree.lifecycleStatus;
        // Announced from the raw stream: the sys-bus queue keeps only the
        // latest snapshot per 50ms, and the next phase or a status check can
        // replace the success before it drains.
        if (status?.phase === "resource-teardown" && status.state === "success") {
          const key = `${worktree.worktreeId}:${status.startedAt}`;
          if (!this.resourceTeardownSuccessKeys.has(key)) {
            this.resourceTeardownSuccessKeys.add(key);
            events.emit("sys:worktree:resource-teardown", {
              worktreeId: worktree.worktreeId,
              timestamp: Date.now(),
            });
          }
        }
        if (
          status?.phase === "resource-teardown" &&
          (status.state === "failed" ||
            status.state === "timed-out" ||
            status.state === "needs-approval")
        ) {
          const key = `${worktree.worktreeId}:${status.startedAt}`;
          if (!this.cloudTeardownFailureToastKeys.has(key)) {
            this.cloudTeardownFailureToastKeys.add(key);
            broadcastToRenderer(CHANNELS.NOTIFICATION_SHOW_TOAST, {
              type: "error",
              title: "Cloud resource may still be running",
              message:
                status.state === "needs-approval"
                  ? "The teardown commands were skipped because they come from the repository and weren't approved — your cloud resource may still be active and billing"
                  : "The teardown script didn't complete — your cloud resource may still be active and billing",
              // Dedicated bucket so an unrelated error burst can't absorb this
              // billing-critical notification into a generic overflow row.
              rateLimitKey: "cloud-teardown-failure",
            });
          }
        }
        break;
      }

      case "worktree-removed":
        this.lastWorktreeSnapshots.get(entry)?.byId.delete(event.worktreeId);
        sendToEntryWindows(entry, CHANNELS.WORKTREE_REMOVE, {
          worktreeId: event.worktreeId,
        });
        this.emit("worktree-removed", {
          worktreeId: event.worktreeId,
          projectPath: entry.projectPath,
          projectId: entry.projectId,
        });
        // Fallback signal for external removals (CLI `git worktree remove`,
        // IDE-driven cleanup). The UI-initiated delete path stops the dev
        // preview BEFORE removal via `window.electron.devPreview.stopByWorktree`
        // (#9084); this emit lets subscribers reconcile in the external case.
        events.emit("sys:worktree:remove", {
          worktreeId: event.worktreeId,
          timestamp: Date.now(),
        });
        // Drop any debounced `sys:worktree:update` still queued for this
        // worktree so a delayed update can't fire after the removal (#10769).
        // The update key is `worktreeId || path.resolve(path)`; delete both
        // possible forms to cover the path-fallback key.
        this.pendingSysWorktreeUpdates.delete(event.worktreeId);
        this.pendingSysWorktreeUpdates.delete(path.resolve(event.worktreeId));
        // The resolved worktree path is the map key (set on `worktree-update`).
        // Prune it here so removed paths don't accumulate until `dispose()`.
        this.worktreePathToProject.delete(path.resolve(event.worktreeId));
        // Evict the GitService for the removed path — this event covers both
        // UI-driven (worktree-port) and external removals, which the legacy
        // WORKTREE_DELETE IPC handler's eviction does not.
        gitServiceCache.delete(event.worktreeId);
        gitServiceCache.delete(path.resolve(event.worktreeId));
        // Same reasoning as the GitService eviction above: this event covers
        // external removals too, which the WORKTREE_DELETE handler's own
        // `fileSearchService.invalidate` never sees. Guarded like the update
        // path — an exception here would skip the toast-key pruning below it.
        try {
          fileSearchCacheInvalidator.handleWorktreeRemoved(event.worktreeId);
        } catch (error) {
          console.warn("[workspace-host] file search cache invalidation failed:", error);
        }
        // Prune cloud-teardown failure-toast dedup keys for the removed
        // worktree. Keys are `${worktreeId}:${startedAt}`, so a prefix scan
        // covers every teardown attempt; otherwise the Set only grows until
        // `dispose()` (#10842). Deleting during `for...of` over a Set is safe.
        for (const key of this.cloudTeardownFailureToastKeys) {
          if (key.startsWith(`${event.worktreeId}:`)) {
            this.cloudTeardownFailureToastKeys.delete(key);
          }
        }
        break;

      case "clear-wsl-git-opt-in": {
        // Host detected that a WSL git opt-in entry no longer maps to a
        // live worktree — either via the per-removal `removeMonitor`
        // chokepoint or the bulk self-heal pass at the end of `loadProject`
        // (#9926). Fire-and-forget: `clearWslGitEntry` is a batched
        // read-mutate-set (electron-store v11 forbids `set(undefined)` and
        // re-serializes on every set) and is a no-op if the key is missing,
        // so a duplicate delivery or a host crash mid-clear can't corrupt
        // the persisted map. The host's `worktreeId` is already normalized
        // via `normalizeWslKeyPath` (lowercase on win32, `path.resolve`
        // elsewhere) so it matches the persisted key shape.
        if (typeof event.worktreeId === "string" && event.worktreeId) {
          clearWslGitEntry(event.worktreeId);
        }
        break;
      }

      case "worktree-activated":
        // Host-originated active-worktree change (#9945). The per-view
        // renderer consumes this via the MessagePort path (see
        // `DIRECT_RENDERER_EVENTS` in `electron/workspace-host.ts`) so no
        // `sendToEntryWindows` hop is needed — the new `WorktreeStoreContext`
        // does not subscribe to the legacy `window.electron.worktree.onActivated`
        // IPC channel after the #9327276d7 per-view migration. Mirror to the
        // plugin bus so `PluginService.subscribeWorktreeEvent(pluginId,
        // "worktree-activated", ...)` still receives host-originated
        // activations on the same payload shape.
        //
        // Respect the `silent` flag propagated from the originating
        // `set-active` IPC request. PR #3603's silent contract suppresses
        // the legacy `CHANNELS.WORKTREE_ACTIVATED` echo and the
        // `WorkspaceClient`-level plugin-bus emit; this router case must
        // mirror that suppression or plugin subscribers to
        // `onDidChangeActiveWorktree` would receive notifications for
        // activations the caller explicitly marked silent.
        if (event.silent) break;
        this.emit("worktree-activated", {
          worktreeId: event.worktreeId,
          projectPath: entry.projectPath,
        });
        break;

      case "pr-detected": {
        // `linked` is the source of truth (#8452) — derive the canonical
        // provider/owner/repo from it rather than reintroducing empty
        // strings on this second hop (workspace-host → router → bus).
        const linkedRef = event.linked?.pr?.ref ?? event.linked?.issue?.ref;
        const providerId = event.linked?.providerId ?? event.providerId ?? "";
        const owner = linkedRef?.owner ?? "";
        const repo = linkedRef?.repo ?? "";
        // Renderer payload MUST carry `linked` + `branchName` + `providerId`
        // (#8870 regression from #8452). After #8452 the renderer's pr-detected
        // handler reads `event.linked ?? existing.linked` and `branchesMatch`
        // uses `event.branchName`. Dropping these fields here meant the
        // renderer's `event.linked` was always undefined, so `linked.pr` never
        // landed in the store and the PR sub-row never rendered.
        const prPayload = {
          worktreeId: event.worktreeId,
          prNumber: event.prNumber,
          prUrl: event.prUrl,
          prState: event.prState,
          prCiStatus: event.prCiStatus,
          prTitle: event.prTitle,
          issueNumber: event.issueNumber,
          issueTitle: event.issueTitle,
          prLastUpdatedAt: event.prLastUpdatedAt,
          issueLastUpdatedAt: event.issueLastUpdatedAt,
          branchName: event.branchName,
          providerId: event.providerId,
          linked: event.linked,
          timestamp: Date.now(),
        };
        events.emit("sys:pr:detected", { ...prPayload, providerId, owner, repo });
        sendToEntryWindows(entry, CHANNELS.PR_DETECTED, prPayload);
        break;
      }

      case "pr-cleared": {
        const clearPayload = {
          worktreeId: event.worktreeId,
          timestamp: Date.now(),
        };
        events.emit("sys:pr:cleared", clearPayload);
        sendToEntryWindows(entry, CHANNELS.PR_CLEARED, clearPayload);
        break;
      }

      case "issue-detected": {
        // `linked` is the source of truth (#8452) — derive the canonical
        // provider/owner/repo from it rather than reintroducing empty
        // strings on this second hop (workspace-host → router → bus).
        const linkedRef = event.linked?.issue?.ref ?? event.linked?.pr?.ref;
        const providerId = event.linked?.providerId ?? event.providerId ?? "";
        const owner = linkedRef?.owner ?? "";
        const repo = linkedRef?.repo ?? "";
        // Renderer payload MUST carry `linked` + `branchName` + `providerId`
        // (#8870 regression — see pr-detected case above for the full rationale).
        const issuePayload = {
          worktreeId: event.worktreeId,
          issueNumber: event.issueNumber,
          issueTitle: event.issueTitle,
          issueLastUpdatedAt: event.issueLastUpdatedAt,
          branchName: event.branchName,
          providerId: event.providerId,
          linked: event.linked,
          ...(event.issueProvenance ? { issueProvenance: event.issueProvenance } : {}),
        };
        events.emit("sys:issue:detected", {
          ...issuePayload,
          providerId,
          owner,
          repo,
          timestamp: Date.now(),
        });
        sendToEntryWindows(entry, CHANNELS.ISSUE_DETECTED, issuePayload);
        break;
      }

      case "issue-not-found": {
        const notFoundPayload = {
          worktreeId: event.worktreeId,
          issueNumber: event.issueNumber,
          timestamp: Date.now(),
        };
        events.emit("sys:issue:not-found", notFoundPayload);
        sendToEntryWindows(entry, CHANNELS.ISSUE_NOT_FOUND, notFoundPayload);
        break;
      }

      case "forge-rate-limit-changed": {
        // Provider-agnostic routing: every forge provider (GitHub included)
        // flows through the same `forge:rate-limit-changed` broadcast keyed by
        // its canonical providerId. The renderer keys state per provider so
        // GitHub and any additional provider never cross-contaminate. There is
        // no GitHub fast-path and no per-provider dead-end cache anymore.
        const changeAt = this.forgeCredentialChangeAt.get(event.providerId) ?? 0;
        if (
          event.state.remaining === 0 &&
          changeAt > 0 &&
          Date.now() - changeAt < WorkspaceHostEventRouter.RATE_LIMIT_TOKEN_CHANGE_GUARD_MS
        ) {
          // Suppress a stale exhausted-quota response surfacing immediately
          // after a credential rotation — the old token's 403 is not the new
          // token's state. Applies to any provider, not just GitHub.
          break;
        }
        broadcastToRenderer(CHANNELS.FORGE_RATE_LIMIT_CHANGED, {
          providerId: event.providerId,
          state: event.state,
        });
        break;
      }

      case "forge-token-health-changed": {
        broadcastToRenderer(CHANNELS.FORGE_TOKEN_HEALTH_CHANGED, {
          providerId: event.providerId,
          isUnhealthy: event.isUnhealthy,
        });
        break;
      }

      case "forge-remote-changed": {
        // The repo gained/changed/lost a remote (#11155). Signal-only: the
        // renderer drops its cached provider resolution for this project and
        // re-resolves through main's precedence chain (per-project override →
        // global default → hostname match), which is the only place that
        // answer is authoritative. Project-scoped so views on other projects
        // ignore it. No cache to drop on main's side: `GitService.getRemoteUrl`
        // re-runs `getRemotes` on every call, and `GitServiceCache` only pools
        // the client instance, never the URL.
        broadcastToRenderer(CHANNELS.EVENTS_PUSH, {
          name: "forge:remote-changed",
          payload: { projectId: entry.projectId },
        });
        break;
      }

      case "repository-detected": {
        this.onRepositoryDetected?.(entry, event.loaded);
        break;
      }

      case "copytree:progress": {
        const callback = this.copyTreeProgressCallbacks.get(event.operationId);
        callback?.(event.progress);
        break;
      }

      case "inotify-limit-reached": {
        // Hosts from before the limit was named only ever reported watches.
        const limit = event.limit ?? "watches";
        if (this.inotifyLimitToastsSent.has(limit)) break;
        this.inotifyLimitToastsSent.add(limit);
        const setting =
          limit === "instances"
            ? { noun: "instance", command: "sudo sysctl fs.inotify.max_user_instances=1024" }
            : { noun: "watch", command: "sudo sysctl fs.inotify.max_user_watches=524288" };
        broadcastToRenderer(CHANNELS.NOTIFICATION_SHOW_TOAST, {
          type: "warning",
          title: "File watching degraded",
          message: `Linux inotify ${setting.noun} limit reached. Some files may not auto-refresh until you raise it.`,
          action: {
            label: "Copy fix command",
            ipcChannel: CHANNELS.CLIPBOARD_WRITE_TEXT,
            data: setting.command,
          },
        });
        break;
      }

      case "lifecycle-setup-error": {
        const err = new Error(event.message);
        if (event.details !== undefined) {
          err.stack = event.details;
        }
        notifyError(err, {
          source: "worktree-lifecycle",
          context: { worktreeId: event.worktreeId },
          retryability: "user-gated",
        });
        break;
      }

      case "worktree-prune-retained": {
        // A toast rather than `notifyError`: the error path renders a generic
        // title and body and keeps the message for "Copy details", and this
        // one is only useful if the user reads where the commits are.
        this.routePruneRetained(entry, this.mergeHeldPruneRetained(entry, event));
        break;
      }

      case "emfile-limit-reached": {
        if (this.emfileLimitToastSent) break;
        this.emfileLimitToastSent = true;
        broadcastToRenderer(CHANNELS.NOTIFICATION_SHOW_TOAST, {
          type: "warning",
          title: "File watching degraded",
          message:
            "macOS file descriptor ceiling reached. Some files may not auto-refresh until you raise it.",
          action: {
            label: "Copy fix command",
            ipcChannel: CHANNELS.CLIPBOARD_WRITE_TEXT,
            data: "sudo sysctl -w kern.maxfilesperproc=64000",
          },
        });
        break;
      }

      case "watcher-recovered": {
        // Recursive coverage restored. Reset the one-shot toast guards so a
        // subsequent relapse re-notifies. No toast — recovery is conveyed by
        // the persistent indicator disappearing (Tier-1 ambient signal).
        this.inotifyLimitToastsSent.clear();
        this.emfileLimitToastSent = false;
        break;
      }

      case "switch-status-timing": {
        projectSwitchStatusTiming.complete(event);
        break;
      }
    }
  }

  /**
   * Buffer a `sys:worktree:update` for the coalescing window. Keyed per worktree
   * so rapid snapshots of the same worktree collapse to a single emit carrying
   * the latest state. Arms a single shared timer if none is pending (#7469: a
   * pending entry without an armed drain timer would strand until the next
   * event).
   */
  private queueSysWorktreeUpdate(worktree: WorktreeSnapshot): void {
    if (this.disposed) return;
    const key = worktree.worktreeId || path.resolve(worktree.path ?? "");
    this.pendingSysWorktreeUpdates.set(key, worktree);
    if (this.sysWorktreeUpdateTimer === null) {
      this.sysWorktreeUpdateTimer = setTimeout(
        () => this.flushSysWorktreeUpdates(),
        WorkspaceHostEventRouter.SYS_WORKTREE_UPDATE_DEBOUNCE_MS
      );
    }
  }

  private flushSysWorktreeUpdates(): void {
    this.sysWorktreeUpdateTimer = null;
    if (this.pendingSysWorktreeUpdates.size === 0) return;
    const updates = Array.from(this.pendingSysWorktreeUpdates.values());
    this.pendingSysWorktreeUpdates.clear();
    const startedAt = spanStart();
    try {
      // Emit synchronously per worktree so listener ordering (PullRequestService
      // relies on synchronous reentrancy handling) is preserved.
      for (const worktree of updates) {
        events.emit("sys:worktree:update", worktree);
      }
    } finally {
      spanEnd(startedAt, "timer", "worktree-update-flush");
    }
  }

  /**
   * One toast per sweep, naming only the entries not yet shown (#18440). The
   * host re-reports on every sweep; an entry counts as shown once a live view
   * of this project took the toast. Until then the sweep is held for
   * {@link retryPruneRetained} or the next sweep, whichever comes first.
   */
  private routePruneRetained(entry: ProcessEntry, kept: WorktreePruneRetainedEntry[]): void {
    const keyOf = (item: WorktreePruneRetainedEntry) =>
      `${entry.projectPath}\0${item.adminDir}\0${item.worktreePath ?? ""}\0${item.loss}`;
    const fresh = kept.filter((item) => !this.pruneRetainedToastKeys.has(keyOf(item)));
    if (fresh.length === 0) {
      this.pendingPruneRetained.delete(entry);
      return;
    }
    const delivered = sendToastToEntryWindows(
      entry,
      buildPruneRetainedToast(fresh),
      this.entryProjectIds(entry)
    );
    if (delivered === 0) {
      this.pendingPruneRetained.set(entry, kept);
      return;
    }
    this.pendingPruneRetained.delete(entry);
    for (const item of fresh) this.pruneRetainedToastKeys.add(keyOf(item));
  }

  /**
   * The ids a view of this entry's project may carry: the one its host was
   * spawned with, and the registry's now, which a remove and re-add of the
   * same folder replaces. Either alone misses a case: the registry's lookup
   * answers a removed project with a path hash no view carries.
   */
  private entryProjectIds(entry: ProcessEntry): string[] {
    const current = this.currentProjectId?.(entry.projectPath);
    return [entry.projectId, current].filter((id): id is string => Boolean(id));
  }

  /**
   * This sweep's kept entries, plus any held one whose verdict it couldn't
   * settle: a probe that timed out says nothing about whether the commits are
   * still there. A held entry a complete sweep settled and didn't keep was
   * cleaned up, so its warning goes.
   */
  private mergeHeldPruneRetained(
    entry: ProcessEntry,
    event: Extract<WorkspaceHostEvent, { type: "worktree-prune-retained" }>
  ): WorktreePruneRetainedEntry[] {
    const held = this.pendingPruneRetained.get(entry) ?? [];
    const unsettled = new Set(event.unsettled ?? []);
    const reported = new Set(event.entries.map((item) => item.adminDir));
    const carried = held.filter(
      (item) =>
        !reported.has(item.adminDir) && (event.complete === false || unsettled.has(item.adminDir))
    );
    return [...event.entries, ...carried];
  }

  /** A view of this project attached, so a held warning can reach it now. */
  retryPruneRetained(entry: ProcessEntry): void {
    if (this.disposed) return;
    const kept = this.pendingPruneRetained.get(entry);
    if (kept) this.routePruneRetained(entry, kept);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.pendingPruneRetained = new WeakMap();
    if (this.sysWorktreeUpdateTimer !== null) {
      clearTimeout(this.sysWorktreeUpdateTimer);
      this.sysWorktreeUpdateTimer = null;
    }
    this.pendingSysWorktreeUpdates.clear();
    this.pruneRetainedToastKeys.clear();
  }
}
