import os from "node:os";
import { randomUUID } from "node:crypto";
import {
  LOCAL_HOST_ID,
  isLocalHostId,
  parseHostScopedKey,
  sameHostConnection,
  toHostScopedKey,
  type HostConnection,
  type HostConnectionState,
  type HostDescriptor,
  type HostId,
  type HostListEntry,
  type HostRecentUse,
} from "../../../shared/types/remoteHosts.js";
import type {
  AddHostPayload,
  CancelPendingSwitchPayload,
  PendingHostSwitch,
  HostProjectSummary,
  HostSshHostKeys,
  HostSshReadOutcome,
  RemoteHostsEvent,
  SwitchWindowHostPayload,
  SwitchWindowHostResult,
  UpdateHostPayload,
  WindowHostInfo,
} from "../../../shared/types/ipc/remoteHosts.js";
import type { ProjectFocusOnActivateIntent } from "../../../shared/types/ipc/project.js";
import type { HostProjectPresence } from "../../../shared/types/ipc/hostSwitch.js";
import { isScratchWorkspaceId } from "../../../shared/utils/workspaceIds.js";
import { AgentDirectorySubjectSchema } from "../../../shared/types/agentDirectory.js";
import type { IpcContext } from "../../ipc/types.js";
import type { RemoteRouter } from "../../ipc/endpoint.js";
import { AppError } from "../../utils/errorTypes.js";
import { withTimeout } from "../../utils/withTimeout.js";
import { needsReconnect, parkedLinkError, reconnectFailedError } from "./parkedLinkError.js";
import { hostModeOff, hostRestarting } from "./hostModeOffError.js";
import { HostModeOffRedial } from "./hostModeOffRedial.js";
import {
  rememberRemoteWorkspaceTitle,
  rememberedRemoteProjectName,
} from "../../window/windowTitle.js";
import { discardFromAllProjectHistories } from "../../services/ProjectHistoryService.js";
import { getRemoteService } from "../runtime.js";
import type { HostRegistry } from "./HostRegistry.js";
import { parseHostConnection } from "./connection.js";
import { applyReading, readOutcome } from "./sshHostKeyReadings.js";
import type { HostReadiness, RemoteHostManager } from "./RemoteHostManager.js";
import type { SenderLookup } from "./RemoteRouter.js";
import type { WindowHostBinding } from "./WindowHostBinding.js";
import { DetachedViewRegistry } from "./reconnect/DetachedViewRegistry.js";
import type { SwitchRequestOptions } from "../../window/ProjectViewManagerTypes.js";
import { createLogger } from "../../utils/logger.js";

const logger = createLogger("main:RemoteHostsClient");

/** What the client needs from the window layer, kept narrow so it can be faked in tests. */
export interface WindowControl {
  /** Open an empty window and resolve to its id. */
  openWindow(): Promise<number>;
  /**
   * Show `(hostId, projectId)` in the window's project view manager; the view
   * consumes `focusIntent` once it is showing.
   */
  openRemoteProject(
    windowId: number,
    hostId: HostId,
    projectId: string,
    projectPath: string,
    focusIntent?: ProjectFocusOnActivateIntent,
    request?: SwitchRequestOptions
  ): Promise<void>;
  openLocalProject(
    windowId: number,
    projectId: string,
    focusIntent?: ProjectFocusOnActivateIntent,
    request?: SwitchRequestOptions
  ): Promise<void>;
  /**
   * The local project to return a window to when it switches back to this
   * machine without naming one: the last this window showed, else the one
   * most recently opened here. Null when there is none.
   */
  lastLocalProjectId(windowId: number | null): string | null;
  /**
   * This window's own projects on a host, most recent first, which a plain
   * switch there returns to: the first the host still has. Empty for a window
   * with no history there, and for a new one.
   */
  recentProjectsOnHost?(windowId: number | null, hostId: HostId): string[];
  /**
   * A window other than `exceptWindowId` with a view of a project, a host's or
   * this machine's: `showing` when it is on screen there or being switched to,
   * otherwise held in that window's cache.
   */
  projectOwner?(
    hostId: HostId,
    projectId: string,
    exceptWindowId: number | null
  ): { windowId: number; showing: boolean } | null;
  /**
   * Mark a project as being opened in `windowId`, so a request for it from
   * another window finds this one, until the returned release runs. Taken in
   * the same tick as the {@link projectOwner} check, so two requests can't
   * both find the project free.
   */
  claimProject?(hostId: HostId, projectId: string, windowId: number): () => void;
  /**
   * Hand a request for one of this machine's projects to the window showing
   * it, as a local open does: brought forward with the project focused.
   * Answers that window, or null when no other window is showing it. One
   * holding it only in its cache is never switched to it.
   */
  redirectToLocalOwner?(projectId: string, exceptWindowId: number | null): number | null;
  /**
   * Make way for a project to open in `windowId`: a window other than it
   * holding the project only in its cache lets that view go, and nothing it
   * shows changes (#13291). Synchronous, so it runs in the same tick as
   * {@link claimProject}. Answers a window that keeps the project because it is
   * on its way to showing it, else null. Throws when the cached view can't be
   * let go yet; `projectName` names the project in that error.
   */
  releaseCachedProject?(
    hostId: HostId,
    projectId: string,
    windowId: number,
    projectName: string | null
  ): number | null;
  /**
   * The host's path for `(hostId, projectId)` as the view `windowId` holds of
   * it says, where an activation would reuse that view as it is; null when
   * the window holds none.
   */
  reusableRemoteViewPath?(windowId: number, hostId: HostId, projectId: string): string | null;
  /** The key of the project a window is showing, or null for none. */
  shownProjectKey?(windowId: number): string | null;
  /**
   * Let go of a window's cached view of `(hostId, projectId)`. One on screen
   * there, or still leaving it, is left alone.
   */
  discardCachedView?(windowId: number, hostId: HostId, projectId: string): void;
  /** Bring a window forward with its project view focused. */
  revealWindow?(windowId: number): void;
  /**
   * Hand `focusIntent` to the window showing `(hostId, projectId)`: straight to
   * its view when that view is on screen, else parked for the switch that is
   * bringing it there.
   */
  focusInWindow?(
    windowId: number,
    hostId: HostId,
    projectId: string,
    focusIntent: ProjectFocusOnActivateIntent
  ): void;
  /** Call `onClosed` once when the window closes. */
  watchWindow(windowId: number, onClosed: () => void): void;
  /**
   * Load `(hostId, projectId)` into the window's cache as a view that is
   * never shown, as a relaunch brings back a window's background projects.
   * Nothing the window shows changes, and a project another window has by
   * then is left to it. `stillWanted` is asked again just before the view is
   * made.
   */
  restoreRemoteProjectInBackground?(
    windowId: number,
    hostId: HostId,
    projectId: string,
    projectPath: string,
    options: { lastUsed: number; stillWanted: () => boolean }
  ): Promise<HostBackgroundRestoreOutcome>;
  /**
   * Whether a switch the user asked for may start a renderer at critical
   * memory pressure (#13638): asked before a new window opens (`windowId`
   * null), or before `windowId` loads a project it has no reusable view of.
   * False when the user declined; the switch then changes nothing.
   */
  admitProjectOpen?(request: {
    windowId: number | null;
    askingWindowId: number | null;
    hostId: HostId;
    projectId: string;
    projectName: string | null;
    /** Aborted once the switch is abandoned, which answers it as a Cancel. */
    signal?: AbortSignal;
  }): Promise<boolean>;
  /**
   * Put a fresh window on this machine (its project picker) where `windowId`
   * is, and close that one: for a window whose host is going away with no
   * project of this machine's to return to, since a view's host is fixed.
   * Resolves to the new window's id, or null when none took its place.
   */
  replaceWithLocalWindow?(windowId: number): Promise<number | null>;
  /** Whether the view on screen in a window (or still leaving it) is one of this host's. */
  showsHost?(windowId: number, hostId: HostId): boolean;
  /** Whether a view is on screen in a window (or still leaving it), not parked in its cache. */
  showsView?(windowId: number, webContentsId: number): boolean;
  /** The view a window is showing, its project's or its welcome view, or null. */
  appViewId?(windowId: number): number | null;
  /**
   * Tell a window's view, if it is up, that it has a host's project list to
   * offer ({@link RemoteHostsClient.takeProjectOffer}). A view still loading
   * asks once it can show the list.
   */
  offerHostProjects?(windowId: number): void;
  /** Send an event to the views a window is showing, and only to them. */
  notifyWindow?(windowId: number, event: RemoteHostsEvent): void;
}

export interface RemoteHostsClientOptions {
  registry: HostRegistry;
  manager: RemoteHostManager;
  bindings: WindowHostBinding;
  router: RemoteRouter;
  senders: SenderLookup;
  windows: WindowControl;
  /** Route remote-bound views through the dispatcher; installed on first use. */
  installRouter: (router: RemoteRouter | null) => void;
  /** Push to every local renderer. */
  emit: (event: RemoteHostsEvent) => void;
  /**
   * Every local app view's WebContents id. A disconnect remembers each one on
   * the host, not just those with an endpoint there: one that hadn't called
   * through yet is cut off as well, and resyncs only when told to.
   */
  listViews?: () => readonly number[];
  /**
   * Runs once, the first time a host is actually used (connect or switch), so
   * the per-view stream wiring costs nothing for a user who never adds one.
   */
  onFirstUse?: () => void;
  /** How long opening a host's project waits for its link before giving up. */
  readyTimeoutMs?: number;
  /** How long a switch naming no project waits to hear whether the host has a copy of the window's. */
  copyLookupTimeoutMs?: number;
  /**
   * Whether this machine is starting Daintree on the host right now (a
   * reboot or power cut left it stopped): a switch waiting on it says so. A
   * wait for the link goes on while it is, up to {@link STARTING_TIMEOUT_MS}.
   */
  isStarting?: (hostId: HostId) => boolean;
  /**
   * Whether this machine is checking on the host to start Daintree there, or
   * starting it. A wait for the link goes on through the check too, since it
   * can end in a start; only the start itself is said as starting.
   */
  isAttemptingStart?: (hostId: HostId) => boolean;
  /** A person asked to try the host again: what was last found there no longer stands. */
  onRetry?: (hostId: HostId) => void;
  /**
   * The host is being disconnected by a person, removed or re-pointed, told
   * before anything else happens to it: work that would dial it again stops.
   */
  onLetGo?: (hostId: HostId) => void;
  /** How long forgetting a host waits for each of its windows to come back here. */
  forgetSwitchWaitMs?: number;
  /**
   * Removing a host, once its windows are home and its link is down but
   * before its record (and with it a cloud machine's access) goes: stop what
   * nothing else would ever stop there. Best effort; a failure never keeps
   * the host in the list.
   */
  onRemoving?: (descriptor: HostDescriptor) => Promise<void>;
  /** After a host is forgotten: drop what this machine kept for it (SSH master, cached bundles). */
  onForget?: (descriptor: HostDescriptor) => Promise<void>;
  /**
   * Before a host is re-pointed at another SSH target: drop what this machine
   * kept for the machine it named until now (its permissions, views, history,
   * storage and SSH master), as a removal does, keeping the record itself.
   */
  onRetarget?: (before: HostDescriptor) => Promise<void>;
  /**
   * Whether an install or update is running on that connection. It reconnects
   * to the host when done, so the host's target can't change and the host
   * can't be removed until it settles.
   */
  isInstalling?: (connection: HostConnection) => boolean;
}

/**
 * How bringing back a window's background project on a host ended. Thrown
 * instead when the host can't be reached, as a switch is.
 */
export type HostBackgroundRestoreOutcome =
  | "restored"
  | "already-live"
  /** Another window has a view of it: that window keeps it. */
  | "owned-elsewhere"
  /** The host says it has no such project. */
  | "project-gone"
  /** The host was removed from this device. */
  | "host-removed"
  /** The window is at its warm-view ceiling, or memory pressure pulled it down. */
  | "deferred"
  /** No longer wanted, or the host was re-pointed or the window closed meanwhile. */
  | "cancelled"
  /** The view didn't load or hydrate. */
  | "failed";

const DEFAULT_READY_TIMEOUT_MS = 20_000;
/**
 * Asking for a copy is a git read of every project registered on the host: on
 * a first connect that can be slow, but the switch is on its way all the same.
 * A host that hasn't said by then has the window return where it otherwise would.
 */
const DEFAULT_COPY_LOOKUP_TIMEOUT_MS = 3_000;
/**
 * How long a host's listing of its projects names their paths well enough for
 * a switch to open one without asking the host again: long enough to pick
 * from a list, and checked once the view is up (#15894).
 */
const LISTED_PROJECT_FRESH_MS = 30_000;
/**
 * The longest a wait for the link goes on while the host's Daintree is being
 * checked on to start it, or started: the check is given 30 s, the launch
 * 30 s and the listener a minute.
 */
const STARTING_TIMEOUT_MS = 120_000;

/**
 * Forgetting a host waits this long for a window's local project to activate:
 * a workspace host that never reports ready must not hold the host's removal
 * (the switch carries on, and the window lands when it does).
 */
const DEFAULT_FORGET_SWITCH_WAIT_MS = 5_000;

const MAX_PROJECT_ID_LENGTH = 256;
/** A worktree's id is its path. */
const MAX_WORKTREE_ID_LENGTH = 4096;
/** As long as the link lets a host's note on what it opened be. */
const MAX_PLACEMENT_NOTE_LENGTH = 16_384;

/** A readiness probe's answer when the host hasn't settled yet. */
const NOT_SETTLED = Symbol("not-settled");

/** What a wait resolves to once its switch was abandoned for a newer navigation or Cancel. */
const ABANDONED = Symbol("abandoned");

/** A project as a view shows it: on its host, by its id there. */
interface ShownProject {
  hostId: HostId;
  projectId: string;
}

type ProjectCopy = NonNullable<HostProjectPresence["projects"]>[number];

/** A project as the host named it to this Shell: where it is there, and what it is called. */
interface KnownProject {
  path: string;
  name: string;
}

interface SwitchTicket {
  /** Names this request to the window's views, and to the Cancel that answers it. */
  id: string;
  isCurrent(): boolean;
  /** Resolves when a newer request (or Cancel) takes the window. */
  abandoned: Promise<typeof ABANDONED>;
}

function invalid(message: string): AppError {
  return new AppError({ code: "VALIDATION", message });
}

function focusIntentOf(payload: SwitchWindowHostPayload): ProjectFocusOnActivateIntent | undefined {
  const intent: unknown = payload.focusIntent;
  if (intent === undefined) return undefined;
  if (typeof intent === "object" && intent !== null) {
    const {
      intent: kind,
      panelId,
      worktreeId,
      subject: rawSubject,
      runId,
      spawnedAt,
      expiresAt,
      note,
    } = intent as {
      intent?: unknown;
      panelId?: unknown;
      worktreeId?: unknown;
      subject?: unknown;
      runId?: unknown;
      spawnedAt?: unknown;
      expiresAt?: unknown;
      note?: unknown;
    };
    if (kind === "focus-next-waiting") return { intent: kind };
    if (kind === "open-assistant") {
      // A remote person's "Open in Assistant" (#14163): only a project lane, and
      // only on the host and in the project the switch itself goes to.
      const parsed = AgentDirectorySubjectSchema.safeParse(rawSubject);
      const subject = parsed.success ? parsed.data : null;
      if (
        subject &&
        subject.scope.kind === "project" &&
        subject.lane !== undefined &&
        subject.scope.projectId === payload.projectId &&
        (isLocalHostId(subject.hostId) ? LOCAL_HOST_ID : subject.hostId) ===
          (isLocalHostId(payload.hostId) ? LOCAL_HOST_ID : payload.hostId)
      ) {
        return { intent: kind, subject };
      }
      throw invalid("focusIntent names an assistant elsewhere");
    }
    if (
      kind === "focus-panel" &&
      typeof panelId === "string" &&
      panelId.length > 0 &&
      panelId.length <= MAX_PROJECT_ID_LENGTH
    ) {
      return { intent: kind, panelId };
    }
    if (
      kind === "focus-worktree" &&
      typeof worktreeId === "string" &&
      worktreeId.length > 0 &&
      worktreeId.length <= MAX_WORKTREE_ID_LENGTH
    ) {
      return { intent: kind, worktreeId };
    }
    if (
      kind === "restore-trashed" &&
      typeof runId === "string" &&
      runId.length > 0 &&
      runId.length <= MAX_PROJECT_ID_LENGTH &&
      Number.isSafeInteger(spawnedAt) &&
      Number.isSafeInteger(expiresAt)
    ) {
      return {
        intent: kind,
        runId,
        spawnedAt: spawnedAt as number,
        expiresAt: expiresAt as number,
      };
    }
    if (
      kind === "placement-note" &&
      typeof note === "string" &&
      note.length > 0 &&
      note.length <= MAX_PLACEMENT_NOTE_LENGTH
    ) {
      return { intent: kind, note };
    }
  }
  throw invalid("focusIntent is not a focus intent");
}

function hostIdOf(payload: unknown): HostId {
  const hostId = (payload as { hostId?: unknown } | null)?.hostId;
  if (typeof hostId !== "string" || hostId.length === 0) throw invalid("hostId is required");
  return hostId;
}

/**
 * The Shell side of Remote Hosts behind the `remoteHosts` IPC namespace: the
 * host list, one connection per host, which host each window is attached to,
 * and opening a host's project in a window.
 */
export class RemoteHostsClient {
  private routerInstalled = false;
  private readonly watchedWindows = new Set<number>();
  /** Windows with a host's project list to offer, as nothing there to return to left them. */
  private readonly projectOffers = new Map<number, HostId>();
  /** Each window's newest switch request; abandoning it settles the wait it is in. */
  private readonly switchTickets = new Map<number, { seq: number; abandon: () => void }>();
  /** A window's switch to a host that hasn't landed yet, as its views are told. */
  private readonly pendingSwitches = new Map<number, PendingHostSwitch>();
  /**
   * A window's committed switch whose view isn't showing yet. A newer request
   * can take over what the views are told; if that one gives up first, they
   * are told about this one again, since it is still moving the window.
   */
  private readonly committedSwitches = new Map<number, PendingHostSwitch>();
  private readonly switchChains = new Map<number, Promise<void>>();
  /**
   * Hosts being removed or re-pointed, with the target they had: from the
   * first moment until that settles, no window switches onto one and no
   * install or Host mode setup starts on its connection.
   */
  private readonly retiring = new Map<HostId, HostConnection>();
  /**
   * One SSH host-key read per host and link, its commit included: two windows
   * reading at once share it, so their replies can't commit in the wrong order.
   */
  private readonly sshHostKeyReads = new Map<
    HostId,
    { link: unknown; connection: HostConnection; read: Promise<HostSshHostKeys> }
  >();
  /**
   * Bumped each time a host starts being removed or re-pointed: a switch that
   * began before then is about the old machine even once the change is done.
   */
  private readonly epochs = new Map<HostId, number>();
  /** Hosts the person disconnected, until something dials them again. */
  private readonly disconnectedByPerson = new Set<HostId>();
  /** Each host's latest listing of its projects, under the epoch it was made in. */
  private readonly listings = new Map<
    HostId,
    { epoch: number; at: number; projects: Map<string, KnownProject> }
  >();
  private readonly unsubscribe: Array<() => void> = [];
  private readonly detached: DetachedViewRegistry;

  constructor(private readonly options: RemoteHostsClientOptions) {
    this.detached = new DetachedViewRegistry({
      isBoundTo: (webContentsId, hostId) => this.viewHost(webContentsId) === hostId,
      whenReady: async (hostId) => {
        const connection = this.options.manager.get(hostId);
        if (!connection) return false;
        return (await this.whenReady(connection, hostId)) === "ready";
      },
      // Every view of the host hears it; the renderer ignores other hosts' resyncs.
      resync: (hostId) =>
        this.options.emit({ type: "resync-required", hostId, reason: "reconnected" }),
    });
    const shown = (hostId: HostId) => options.bindings.windowsOn(hostId).length > 0;
    const redial = new HostModeOffRedial({
      isShown: shown,
      // Being removed or re-pointed: a link dialled now would be to the old machine.
      redial: (hostId) => {
        if (!this.retiring.has(hostId)) this.options.manager.get(hostId)?.retryNow();
      },
    });
    this.unsubscribe.push(
      // A window on the host is using it, whether or not its view has called through yet.
      options.manager.addUseCheck(shown),
      options.registry.onChange(() =>
        this.options.emit({ type: "hosts-changed", hosts: this.list() })
      ),
      options.manager.onStateChange((hostId, connection) => {
        // The connection was discarded, by a person or by the Shell letting an
        // unused one go: the next starts knowing none of the views still on the
        // host. A host being removed or re-pointed takes its views with it.
        if (connection.status === "disconnected" && !this.retiring.has(hostId)) {
          this.detached.remember(hostId, this.viewsOn(hostId));
        }
        this.options.emit({ type: "connection-changed", hostId, connection });
        this.detached.onConnectionState(hostId, connection);
        redial.onConnection(hostId, connection);
      }),
      options.bindings.onChange(() => redial.onWindowsChanged()),
      () => redial.dispose()
    );
  }

  /** When windows here last landed on each host, most recent first. */
  listRecent(): HostRecentUse[] {
    return this.options.registry.recentUses();
  }

  list(): HostListEntry[] {
    const metrics = getRemoteService("hostMetrics");
    return this.options.registry.list().map((descriptor) => {
      // The last summary frame, so a refreshed list isn't blank until the next one;
      // never one from an earlier link, which would pass for the host now beside
      // a link that has come back (#17921). The assistant reads those from metrics.
      const latest = metrics?.latest(descriptor.id) ?? null;
      const session = this.options.manager.get(descriptor.id)?.currentSession ?? null;
      const earlier = latest !== null && metrics?.cameOn(latest, session) === false;
      return {
        descriptor,
        connection: this.options.manager.connectionState(descriptor.id),
        summary: earlier ? null : latest,
      };
    });
  }

  add(payload: AddHostPayload): HostDescriptor {
    return this.options.registry.add(payload);
  }

  async update(payload: UpdateHostPayload): Promise<HostDescriptor> {
    const before = this.options.registry.require(hostIdOf(payload));
    const next = payload.connection !== undefined ? parseHostConnection(payload.connection) : null;
    if (!next || sameHostConnection(next, before.connection)) {
      return this.options.registry.update(payload);
    }
    // Another target may be another machine. Nothing of the old one's carries
    // over: its windows come back here first, then its link, views and
    // permissions go, and only then is the host rebound. Nothing dials the new
    // target until someone connects.
    this.refuseWhileInstalling(before, "Its SSH target can change");
    this.refuseWhileRetiring(before);
    this.options.registry.validateUpdate(payload);
    this.retire(before);
    try {
      // The id stays, so a window still showing the old machine is replaced
      // rather than waited on: its view must not outlive the cleanup and be
      // reused against the new target.
      await this.returnWindowsHome(before.id, { replaceOnTimeout: true });
      await this.options.manager.disconnect(before.id);
      this.detached.forget(before.id);
      this.dropProjectOffers(before.id);
      await this.options.onRetarget?.(before);
      const after = this.options.registry.update(payload);
      // A link dialled meanwhile by something that doesn't ask (a notification,
      // an update's reconnect) was built for the old target.
      await this.options.manager.disconnect(before.id);
      return after;
    } finally {
      this.retiring.delete(before.id);
    }
  }

  async forget(payload: { hostId: string }): Promise<void> {
    const hostId = hostIdOf(payload);
    const descriptor = this.options.registry.require(hostId);
    this.refuseWhileInstalling(descriptor, "It can be removed");
    this.refuseWhileRetiring(descriptor);
    // Taken before the first await: an install, Host mode setup or window
    // switch asked for meanwhile is refused rather than racing the cleanup.
    this.retire(descriptor);
    try {
      await this.returnWindowsHome(hostId);
      await this.options.manager.disconnect(hostId);
      this.detached.forget(hostId);
      this.dropProjectOffers(hostId);
      await this.options.onRemoving?.(descriptor).catch((error: unknown) => {
        logger.warn("Stopping a removed host failed", { error });
      });
      this.options.registry.forget(hostId);
      // Anything dialled it meanwhile without asking: the link goes with the record.
      await this.options.manager.disconnect(hostId);
      await this.options.onForget?.(descriptor).catch((error: unknown) => {
        logger.warn("Cleanup after forgetting a host failed", { error });
      });
    } finally {
      this.retiring.delete(hostId);
    }
  }

  /**
   * Whether the host is being removed or re-pointed: until that settles, a
   * link still up reaches the machine it named before, so nothing is to be
   * forwarded, claimed or proven to it.
   */
  isHostRetiring(hostId: HostId): boolean {
    return this.retiring.has(hostId);
  }

  /**
   * Whether a host on this connection is being removed or re-pointed: an
   * install or Host mode setup there would race the cleanup that closes its
   * SSH master, so none starts until that settles.
   */
  isRetiring(connection: HostConnection): boolean {
    for (const retiring of this.retiring.values()) {
      if (sameHostConnection(retiring, connection)) return true;
    }
    return false;
  }

  /**
   * Setup on this machine turned Host mode on at this connection and read it
   * back (#18182). A link there that stopped because no Daintree listened is
   * dialled again, window or not; one up, dialling, let go, or stopped for
   * another reason (ssh refused the login) is left as it is.
   */
  hostModeStarted(connection: HostConnection): void {
    const { manager, registry } = this.options;
    for (const host of registry.list()) {
      // Being removed or re-pointed: a link dialled now would be to the old machine.
      if (!sameHostConnection(host.connection, connection) || this.retiring.has(host.id)) continue;
      const state = manager.connectionState(host.id);
      if (state.status !== "unreachable" || !state.stoppedRetrying || !state.hostModeOff) continue;
      const link = manager.get(host.id);
      if (!link) continue;
      // Parked a while with nothing using it: the dial gets the whole idle window.
      manager.touch(host.id);
      link.retryNow();
    }
  }

  /**
   * Windows on the host come back to this machine, binding and view together,
   * as removing or re-pointing it promises: only rebinding left the host's view
   * on screen with nothing behind it and no host chip to leave by. A window
   * the person moved elsewhere meanwhile is left where they put it.
   */
  private retire(descriptor: HostDescriptor): void {
    this.options.onLetGo?.(descriptor.id);
    this.retiring.set(descriptor.id, descriptor.connection);
    this.epochs.set(descriptor.id, (this.epochs.get(descriptor.id) ?? 0) + 1);
    this.listings.delete(descriptor.id);
    // A failed switch's Retry would ask the old machine, or a host now gone.
    for (const [windowId, pending] of [...this.pendingSwitches]) {
      if (pending.hostId === descriptor.id) this.clearFailedSwitch(windowId);
    }
  }

  private async returnWindowsHome(
    hostId: HostId,
    { replaceOnTimeout = false }: { replaceOnTimeout?: boolean } = {}
  ): Promise<void> {
    const waitMs = this.options.forgetSwitchWaitMs ?? DEFAULT_FORGET_SWITCH_WAIT_MS;
    // Windows whose binding was moved here before their switch home landed.
    // Their switch is still wanted: the view it replaces is still the host's,
    // and one ahead of it in the window's queue may yet activate it.
    const forced = new Set<number>();
    const stillOnHost = (windowId: number) =>
      forced.has(windowId) || this.options.bindings.get(windowId) === hostId;
    await Promise.all(
      [...this.options.bindings.windowsOn(hostId)].map(async (windowId) => {
        const projectId = this.options.windows.lastLocalProjectId(windowId);
        // Nothing here to show: a fresh window on this machine's picker takes its place.
        const replace = () =>
          (this.options.windows.replaceWithLocalWindow?.(windowId) ?? Promise.resolve()).catch(
            (error: unknown) => {
              logger.warn("Couldn't replace a host's window", { error });
            }
          );
        const moved =
          projectId === null
            ? replace()
            : this.switchWindow(
                windowId,
                { hostId: LOCAL_HOST_ID, newWindow: false, projectId },
                () => stillOnHost(windowId),
                { exempt: true }
              ).then(
                // That project went to another window meanwhile: still nothing here to show.
                (result) =>
                  result.outcome === "focused-elsewhere" && stillOnHost(windowId)
                    ? replace()
                    : undefined,
                (error: unknown) => {
                  logger.warn("Couldn't bring a window back from a host", { error });
                  // The switch home itself failed, so the host's view may be back on
                  // screen whatever the binding says: a local window replaces it,
                  // unless the person has since sent the window to another host.
                  const bound = this.options.bindings.get(windowId);
                  return isLocalHostId(bound) || bound === hostId ? replace() : undefined;
                }
              );
        let landed = false;
        void moved.then(() => {
          landed = true;
        });
        let timer: ReturnType<typeof setTimeout> | undefined;
        const waited = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, waitMs);
          timer.unref?.();
        });
        await Promise.race([moved, waited]);
        clearTimeout(timer);
        // Only while the old machine's view is still what it shows: a local
        // project still finishing its activation is already this machine's.
        if (
          !landed &&
          replaceOnTimeout &&
          (this.options.windows.showsHost?.(windowId, hostId) ?? true)
        ) {
          await replace();
        }
      })
    );
    for (const windowId of this.options.bindings.windowsOn(hostId)) {
      forced.add(windowId);
      this.options.bindings.set(windowId, LOCAL_HOST_ID);
    }
  }

  private dropProjectOffers(hostId: HostId): void {
    for (const [windowId, offered] of [...this.projectOffers]) {
      if (offered === hostId) this.projectOffers.delete(windowId);
    }
  }

  private refuseWhileRetiring(descriptor: HostDescriptor): void {
    if (!this.retiring.has(descriptor.id)) return;
    const message = `${descriptor.name} is already being changed. Try again once that finishes.`;
    throw new AppError({ code: "VALIDATION", message, userMessage: message });
  }

  private refuseWhileInstalling(descriptor: HostDescriptor, then: string): void {
    if (!this.options.isInstalling?.(descriptor.connection)) return;
    const message = `Daintree is being installed on ${descriptor.name}. ${then} once that finishes.`;
    throw new AppError({ code: "VALIDATION", message, userMessage: message });
  }

  /**
   * `restart` abandons an attempt already under way and dials afresh.
   * `reconnect` is a person's own Retry or Reconnect: it asks a host that
   * disconnected this machine to let it back in, which no automatic dial,
   * bring-back or assistant does.
   */
  connect(payload: {
    hostId: string;
    restart?: boolean;
    reconnect?: boolean;
  }): HostConnectionState {
    const hostId = hostIdOf(payload);
    // Being removed or re-pointed: a link dialled now would be to the old machine.
    if (this.retiring.has(hostId)) return this.options.manager.connectionState(hostId);
    this.ensureRouter();
    this.disconnectedByPerson.delete(hostId);
    if (payload.restart === true) this.options.onRetry?.(hostId);
    return this.options.manager
      .connect(hostId, { restart: payload.restart === true, reconnect: payload.reconnect === true })
      .state();
  }

  /** Told whenever a host's connection state changes; returns the unsubscribe. */
  onConnectionChange(listener: (hostId: HostId, state: HostConnectionState) => void): () => void {
    return this.options.manager.onStateChange(listener);
  }

  /** Dial (or re-dial) a host and settle once it is usable, runs another build, or times out. */
  connectAndWait(hostId: HostId, timeoutMs: number): Promise<HostReadiness> {
    this.ensureRouter();
    this.disconnectedByPerson.delete(hostId);
    return this.options.manager.connect(hostId).whenReady(timeoutMs);
  }

  async disconnect(payload: { hostId: string }): Promise<void> {
    const hostId = hostIdOf(payload);
    this.options.onLetGo?.(hostId);
    this.rememberBoundViews(hostId);
    this.disconnectedByPerson.add(hostId);
    await this.options.manager.disconnect(hostId);
  }

  /**
   * Whether the host is disconnected because the person disconnected it, and
   * nothing has dialled it since: a listing leaves it alone, while a call made
   * to it still dials it.
   */
  isDisconnectedByPerson(hostId: HostId): boolean {
    return (
      this.disconnectedByPerson.has(hostId) &&
      this.options.manager.connectionState(hostId).status === "disconnected"
    );
  }

  /**
   * A connected host's projects, for the other-hosts listings. Listing never
   * dials: a host that isn't connected is reported as such.
   */
  async listHostProjects(payload: { hostId: string }): Promise<HostProjectSummary[]> {
    const hostId = hostIdOf(payload);
    this.options.manager.touch(hostId);
    if (isLocalHostId(hostId)) throw invalid("The local host is listed by the Shell");
    this.options.registry.require(hostId);
    const connection = this.options.manager.get(hostId);
    if (!connection) {
      throw new AppError({
        code: "HOST_DISCONNECTED",
        message: `Host ${hostId} is not connected`,
        userMessage: "Couldn't reach this host. Check that it is on and try again.",
      });
    }
    const epoch = this.epochs.get(hostId) ?? 0;
    const projects = await connection.listProjects();
    // A switch to one of these soon after opens it at the path just named.
    this.listings.set(hostId, {
      epoch,
      at: Date.now(),
      projects: new Map(
        projects
          .filter((project) => project.path !== "")
          .map((project) => [project.id, { path: project.path, name: project.name }])
      ),
    });
    return projects;
  }

  /**
   * The host's SSH host keys, read now when it is connected (never dialled),
   * beside the last complete reading this device keeps per listener. A
   * complete reading becomes the baseline; nothing here touches a pin.
   */
  async readSshHostKeys(payload: { hostId: string }): Promise<HostSshHostKeys> {
    const hostId = hostIdOf(payload);
    if (isLocalHostId(hostId)) throw invalid("Only another host's SSH keys are read here");
    const registry = this.options.registry;
    const before = registry.require(hostId);
    const link = this.options.manager.get(hostId);
    const notConnected = (): HostSshHostKeys => ({
      outcome: { status: "not-connected" },
      baselines: registry.sshHostKeyBaselines(hostId),
    });
    if (
      !link ||
      this.retiring.has(hostId) ||
      this.options.manager.connectionState(hostId).status !== "connected"
    ) {
      return notConnected();
    }
    const shared = this.sshHostKeyReads.get(hostId);
    if (
      shared &&
      shared.link === link &&
      sameHostConnection(shared.connection, before.connection)
    ) {
      return shared.read;
    }
    const read = this.readSshHostKeysOver(hostId, link, before.connection).finally(() => {
      if (this.sshHostKeyReads.get(hostId)?.read === read) this.sshHostKeyReads.delete(hostId);
    });
    this.sshHostKeyReads.set(hostId, { link, connection: before.connection, read });
    return read;
  }

  private async readSshHostKeysOver(
    hostId: HostId,
    link: NonNullable<ReturnType<RemoteHostManager["get"]>>,
    connection: HostConnection
  ): Promise<HostSshHostKeys> {
    const registry = this.options.registry;
    let outcome: HostSshReadOutcome;
    try {
      const answer = await link.readSshHostKeys();
      outcome = answer === null ? { status: "host-outdated" } : readOutcome(answer);
    } catch (error) {
      const message =
        error instanceof AppError && error.userMessage
          ? error.userMessage
          : "Couldn't read this host's SSH keys. Try again.";
      outcome = { status: "failed", message };
    }
    // A host removed, being removed, or pointed at another machine meanwhile
    // keeps nothing of this answer, and nobody is shown the old machine's keys.
    const now = registry.get(hostId);
    if (
      !now ||
      this.retiring.has(hostId) ||
      !sameHostConnection(now.connection, connection) ||
      // A link that dropped as the reply landed says nothing the next one confirms.
      this.options.manager.get(hostId) !== link ||
      this.options.manager.connectionState(hostId).status !== "connected"
    ) {
      return {
        outcome: { status: "not-connected" },
        baselines: registry.sshHostKeyBaselines(hostId),
      };
    }
    const baselines = applyReading(registry.sshHostKeyBaselines(hostId), outcome, Date.now());
    if (outcome.status === "reading")
      registry.recordSshHostKeyBaselines(hostId, connection, baselines);
    return { outcome, baselines: registry.sshHostKeyBaselines(hostId) };
  }

  /** A project in the host's listing of moments ago, in the host's current epoch; else null. */
  private listedProject(hostId: HostId, projectId: string): KnownProject | null {
    const listing = this.listings.get(hostId);
    if (
      !listing ||
      listing.epoch !== (this.epochs.get(hostId) ?? 0) ||
      Date.now() - listing.at > LISTED_PROJECT_FRESH_MS
    ) {
      return null;
    }
    return listing.projects.get(projectId) ?? null;
  }

  /**
   * The host whose project list the sender's window was left to offer, handed
   * out once: a send before the view listened would be lost, so the view asks.
   * Null when there is none, or the host has since been removed.
   */
  takeProjectOffer(ctx: IpcContext): HostId | null {
    const windowId = this.windowOf(ctx);
    if (windowId === null) return null;
    const hostId = this.projectOffers.get(windowId) ?? null;
    this.projectOffers.delete(windowId);
    return hostId !== null && this.options.registry.get(hostId) ? hostId : null;
  }

  getWindowHost(ctx: IpcContext): WindowHostInfo {
    const hostId = this.hostOfSender(ctx);
    if (isLocalHostId(hostId)) return localWindowHost();
    const descriptor = this.options.registry.get(hostId);
    const connection = this.options.manager.get(hostId);
    const handshake =
      connection?.linkState.status === "connected" ? connection.linkState.handshake : null;
    const info = connection?.hostInfo ?? null;
    return {
      hostId,
      descriptor,
      connection: this.options.manager.connectionState(hostId),
      // Hosts are macOS or Linux; POSIX paths are right for either until one reports in.
      hostPlatform:
        info?.platform ??
        handshake?.platform ??
        descriptor?.platform ??
        descriptor?.lastHandshake?.platform ??
        "linux",
      hostHomeDir: info?.homeDir ?? null,
      hostTmpDir: info?.tmpDir ?? null,
    };
  }

  /** The host a window is attached to: this machine unless a switch put it on a host. */
  windowHost(windowId: number): HostId {
    return this.options.bindings.get(windowId);
  }

  /**
   * Bring a window that is on a host back to this machine, showing one of its
   * projects: how main opens a folder of this machine in such a window, so the
   * window's binding and its view move together.
   */
  switchWindowToLocal(windowId: number, projectId: string): Promise<SwitchWindowHostResult> {
    return this.switchWindow(windowId, { hostId: LOCAL_HOST_ID, newWindow: false, projectId });
  }

  /**
   * Put an existing window back on a host's project: how main restores a
   * window that was showing it when the app last quit. `stillWanted` is asked
   * before the window moves, so a project the person opened there while the
   * host was connecting is never replaced.
   */
  switchWindowToHostProject(
    windowId: number,
    hostId: HostId,
    projectId: string,
    stillWanted?: () => boolean
  ): Promise<SwitchWindowHostResult> {
    return this.switchWindow(windowId, { hostId, newWindow: false, projectId }, stillWanted, {
      exempt: true,
    });
  }

  /**
   * Bring one of a host's projects back into `windowId`'s cache, never shown:
   * how main restores what a window had in the background on a host when the
   * app last quit (#13932). Dials only this host, and only for a project no
   * other window has; the window keeps showing what it shows, on the host it
   * is on. Throws as a switch does when the host can't be reached.
   */
  async restoreHostProjectInBackground(
    windowId: number,
    hostId: HostId,
    projectId: string,
    { lastUsed, stillWanted }: { lastUsed: number; stillWanted?: () => boolean }
  ): Promise<HostBackgroundRestoreOutcome> {
    const restore = this.options.windows.restoreRemoteProjectInBackground;
    if (!restore || isLocalHostId(hostId)) return "cancelled";
    if (this.options.registry.get(hostId) === null) return "host-removed";
    if (this.retiring.has(hostId)) return "cancelled";
    const epoch = this.epochs.get(hostId) ?? 0;
    // Asked after every wait: the host may be removed or re-pointed meanwhile,
    // and a lookup begun before then is about the old machine.
    const stale = (): HostBackgroundRestoreOutcome | null => {
      if (this.options.registry.get(hostId) === null) return "host-removed";
      if (this.retiring.has(hostId) || (this.epochs.get(hostId) ?? 0) !== epoch) return "cancelled";
      return stillWanted?.() === false ? "cancelled" : null;
    };
    // A project has one view in the app: one another window has stays there.
    const ownedElsewhere = () =>
      (this.options.windows.projectOwner?.(hostId, projectId, windowId) ?? null) !== null;
    if (ownedElsewhere()) return "owned-elsewhere";

    this.ensureRouter();
    const connection = this.options.manager.connect(hostId);
    if (connection.linkState.status === "version-mismatch") throw versionMismatch(hostId);
    const readiness = await this.whenReady(connection, hostId);
    const staleReady = stale();
    if (staleReady) return staleReady;
    if (readiness !== "ready") throw this.notReady(hostId, connection, readiness);

    let description: Awaited<ReturnType<typeof connection.describeProject>>;
    try {
      // Nothing waits on a background restore, and one that fails on a link
      // that stays up isn't tried again until it reconnects: the link's own deadline.
      description = await connection.describeProject(projectId, null);
    } catch (error) {
      const staleFailure = stale();
      if (staleFailure) return staleFailure;
      throw unreachableLookup(hostId, error);
    }
    const staleLookup = stale();
    if (staleLookup) return staleLookup;
    if (!description?.path) return "project-gone";
    if (ownedElsewhere()) return "owned-elsewhere";
    // Named as a switch names it, for whenever the view is shown.
    rememberRemoteWorkspaceTitle(
      toHostScopedKey(hostId, projectId),
      description.name || projectId,
      hostId
    );
    return restore(windowId, hostId, projectId, description.path, {
      lastUsed,
      stillWanted: () => stale() === null,
    });
  }

  /**
   * Open a host's project in a new window on that host, the project named by
   * its path there: what a remote view's "open in new window" hands main.
   */
  async openHostProjectInNewWindow(
    hostId: HostId,
    projectPath: string
  ): Promise<SwitchWindowHostResult> {
    const projects = await this.listHostProjects({ hostId });
    const project = projects.find((candidate) => candidate.path === projectPath);
    if (!project) {
      throw new AppError({
        code: "NOT_FOUND",
        message: `Host ${hostId} has no project at ${projectPath}`,
        userMessage: "This project isn't on that host.",
      });
    }
    // Just listed: the host has said where it is.
    return this.switchWindow(null, { hostId, newWindow: true, projectId: project.id }, undefined, {
      known: { path: project.path, name: project.name },
    });
  }

  /**
   * Open a host for a click on a banner about one of its agents, in the
   * window last in use or, with none open, a new one: the notice's project
   * with that agent's pane focused, or for a notice that named none, the
   * project this machine last had open there, else the host's project list.
   * The window comes forward first, so the switch's screen is in sight, and
   * since a person clicked, a failure stays there with its Retry. The view on
   * screen there stands in for the one that asks on an in-app switch, so a
   * rollback to it is reported once, on that screen.
   */
  async openHostForNotice(
    windowId: number | null,
    notice: { hostId: HostId; projectId: string | null; terminalId: string }
  ): Promise<SwitchWindowHostResult> {
    const { hostId, projectId, terminalId } = notice;
    const target = windowId ?? (await this.options.windows.openWindow());
    // A click that found this window while it was opening is newer, and has it.
    if (windowId === null && this.switchTickets.has(target))
      return { outcome: "superseded", hostId };
    this.options.windows.revealWindow?.(target);
    const requesterWebContentsId = this.options.windows.appViewId?.(target) ?? null;
    const result = await this.switchWindow(
      target,
      projectId === null
        ? { hostId, newWindow: false }
        : {
            hostId,
            newWindow: false,
            projectId,
            focusIntent: { intent: "focus-panel", panelId: terminalId },
          },
      undefined,
      {
        failureOnScreen: true,
        ...(requesterWebContentsId === null ? {} : { requesterWebContentsId }),
      }
    );
    if (result.outcome === "choose-project") {
      this.holdProjectOffer(target, hostId);
      this.options.windows.notifyWindow?.(target, { type: "project-offer" });
    }
    return result;
  }

  /**
   * Put a window (or a new one) on a host. With a project named, that project
   * opens there. Without one, a window showing a project lands on that
   * project's copy there (#14564); otherwise it returns to the project it last
   * showed on that host, as the host remembers it for this machine (or, for
   * this machine, as its own history does); when there is none, nothing moves
   * and the caller is told to offer that host's project list instead. A window
   * is only ever rebound together with the view it shows, so its binding and
   * its view never name different hosts.
   */
  switchWindowHost(
    ctx: IpcContext,
    payload: SwitchWindowHostPayload,
    {
      requesterReports = true,
      failureOnScreen = true,
      known,
    }: {
      requesterReports?: boolean;
      /**
       * Whether a failure stays on the window's switch screen. A view's own
       * switch to another of its host's projects or scratches words its
       * failure itself, as a local one does.
       */
      failureOnScreen?: boolean;
      /**
       * The named project as the host has just described it, as its own
       * project switch answers: opened there without asking it again.
       */
      known?: KnownProject;
    } = {}
  ): Promise<SwitchWindowHostResult> {
    // The asking renderer shows a failure's own words, so main can stay quiet
    // about a cancelled switch that rolled back to it.
    return this.switchWindow(this.windowOf(ctx), payload, undefined, {
      requesterWebContentsId: requesterReports ? ctx.webContentsId : undefined,
      failureOnScreen,
      shown: this.shownProjectOf(ctx),
      known,
    });
  }

  private async switchWindow(
    askingWindowId: number | null,
    payload: SwitchWindowHostPayload,
    stillWanted?: () => boolean,
    /**
     * A switch main makes on its own, restoring a window or bringing one home
     * from a host going away, is never held at memory pressure: there is no
     * request to decline, and the window has to land somewhere.
     */
    {
      exempt = false,
      requesterWebContentsId,
      failureOnScreen = false,
      shown = null,
      known,
    }: {
      exempt?: boolean;
      requesterWebContentsId?: number;
      failureOnScreen?: boolean;
      /** The project the asking view shows, as it was when the switch was asked for. */
      shown?: ShownProject | null;
      /** The named project as the host has just described it. */
      known?: KnownProject;
    } = {}
  ): Promise<SwitchWindowHostResult> {
    const hostId = hostIdOf(payload);
    const newWindow = payload.newWindow === true;
    const projectId = payload.projectId;
    if (
      projectId !== undefined &&
      (typeof projectId !== "string" ||
        projectId.length === 0 ||
        projectId.length > MAX_PROJECT_ID_LENGTH)
    ) {
      throw invalid("projectId must be a non-empty string");
    }
    // Something to focus only in a project the switch names.
    const focusIntent = projectId === undefined ? undefined : focusIntentOf(payload);
    // A window moving off its project, naming none, looks first for that
    // project's copy on the host (#14564). A new window leaves this one as it is.
    const copyOf =
      projectId === undefined && !newWindow && shown !== null && shown.hostId !== hostId
        ? shown
        : null;

    const remote = !isLocalHostId(hostId);
    const epoch = this.epochs.get(hostId) ?? 0;
    if (remote) {
      this.options.registry.require(hostId);
      // Not even dialled: its removal or new target would close the link again.
      if (this.retiring.has(hostId)) return { outcome: "superseded", hostId };
    }
    const sourceWindowId = newWindow ? null : askingWindowId;
    // The latest request for a window wins: one still waiting on its host when
    // a newer one arrives resolves as superseded and never moves the window.
    const ticket = sourceWindowId === null ? null : this.takeSwitchTicket(sourceWindowId);
    // A host being removed or re-pointed, or gone already, takes no window:
    // checked at every await, so an open that was waiting on the host, on a
    // project lookup or on `openWindow()` never binds to it afterwards.
    const superseded = (): SwitchWindowHostResult | null =>
      (ticket !== null && !ticket.isCurrent()) ||
      (stillWanted !== undefined && !stillWanted()) ||
      (remote &&
        (this.retiring.has(hostId) ||
          (this.epochs.get(hostId) ?? 0) !== epoch ||
          this.options.registry.get(hostId) === null))
        ? { outcome: "superseded", hostId }
        : null;
    // What the window being switched hears while the host is on its way: only
    // one moving to a host waits on anything worth saying, and a new window
    // has no view yet to say it in.
    const pendingWindowId = remote && ticket !== null ? sourceWindowId : null;
    // A failed switch's screen is gone the moment the window navigates again;
    // a switch to a host replaces it with its own instead.
    if (pendingWindowId === null && sourceWindowId !== null) this.clearFailedSwitch(sourceWindowId);
    const request: PendingHostSwitch["request"] = {
      ...(projectId === undefined ? {} : { projectId }),
      ...(focusIntent === undefined ? {} : { focusIntent }),
    };
    let pendingProjectName: string | null = null;
    /** Set once a failure is kept on the window's screen: nothing clears it but the person. */
    let keptFailure = false;
    const announce = (phase: PendingHostSwitch["phase"]): void => {
      if (pendingWindowId === null || ticket === null || !ticket.isCurrent()) return;
      const current = this.pendingSwitches.get(pendingWindowId);
      if (current?.switchId === ticket.id && current.committed) return;
      if (
        current?.switchId === ticket.id &&
        (pendingPhaseRank(phase) < pendingPhaseRank(current.phase) ||
          (current.phase === phase && current.projectName === pendingProjectName))
      ) {
        return;
      }
      this.publishPendingSwitch(pendingWindowId, {
        switchId: ticket.id,
        hostId,
        hostName: this.options.registry.get(hostId)?.name ?? hostId,
        projectName: pendingProjectName,
        phase,
        request,
      });
    };
    const settlePending = (): void => {
      if (pendingWindowId === null || ticket === null) return;
      if (this.committedSwitches.get(pendingWindowId)?.switchId === ticket.id) {
        this.committedSwitches.delete(pendingWindowId);
      }
      if (keptFailure) return;
      const current = this.pendingSwitches.get(pendingWindowId);
      // An earlier failure's screen this switch never got as far as replacing.
      if (current?.phase === "failed" && current.switchId !== ticket.id && ticket.isCurrent()) {
        this.clearFailedSwitch(pendingWindowId);
        return;
      }
      if (current?.switchId === ticket.id) {
        // An earlier switch still opening keeps typing held until it lands.
        this.publishPendingSwitch(
          pendingWindowId,
          this.committedSwitches.get(pendingWindowId) ?? null
        );
      }
    };
    // The window went to this switch's screen when it started, so that is where
    // it says the switch failed, with a Retry: never a toast over a window that
    // didn't move. Only the window's newest switch, and only one a person made.
    const keepFailureOnScreen = (error: unknown): unknown => {
      if (
        !failureOnScreen ||
        pendingWindowId === null ||
        ticket === null ||
        !ticket.isCurrent() ||
        !(error instanceof AppError) ||
        error.details !== undefined
      ) {
        // Said where it shows instead, so its toast can offer the reconnect too.
        return error instanceof AppError && error.details === undefined && needsReconnect(error)
          ? new AppError({
              code: error.code,
              message: error.message,
              userMessage: error.userMessage,
              details: { code: "HOST_RECONNECT_NEEDED" },
              cause: error,
            })
          : error;
      }
      keptFailure = true;
      if (this.committedSwitches.get(pendingWindowId)?.switchId === ticket.id) {
        this.committedSwitches.delete(pendingWindowId);
      }
      const reached = this.pendingSwitches.get(pendingWindowId);
      const stoppedIn =
        reached?.switchId === ticket.id && reached.phase !== "failed"
          ? reached.phase
          : "connecting";
      this.publishPendingSwitch(pendingWindowId, {
        switchId: ticket.id,
        hostId,
        hostName: this.options.registry.get(hostId)?.name ?? hostId,
        projectName: pendingProjectName,
        phase: "failed",
        request,
        failure: {
          code: error.code,
          message:
            error.userMessage ?? "Couldn't reach this host. Check that it is on and try again.",
          phase: stoppedIn,
          ...(needsReconnect(error) ? { reconnect: true as const } : {}),
        },
      });
      return new AppError({
        code: error.code,
        message: error.message,
        userMessage: error.userMessage,
        details: { code: "HOST_SWITCH_ON_SCREEN", switchId: ticket.id },
        cause: error,
      });
    };
    // No longer on offer to cancel, but still pending until the window's new
    // view is showing: until then the old one is on screen, and what is typed
    // there must not reach it.
    const commitPending = (): void => {
      if (pendingWindowId === null || ticket === null) return;
      const current = this.pendingSwitches.get(pendingWindowId);
      if (current?.switchId !== ticket.id || current.committed) return;
      const committed: PendingHostSwitch = { ...current, committed: true };
      this.committedSwitches.set(pendingWindowId, committed);
      this.publishPendingSwitch(pendingWindowId, committed);
    };
    try {
      const result = await this.runSwitch(
        askingWindowId,
        hostId,
        newWindow,
        projectId,
        // Only for the project the host described, and only a remote one.
        projectId !== undefined && remote && known?.path ? known : null,
        copyOf,
        ticket,
        superseded,
        announce,
        commitPending,
        (name) => void (pendingProjectName = name),
        exempt,
        focusIntent,
        requesterWebContentsId,
        payload.reconnect === true
      );
      // A window is showing that host now: it's the one the switcher offers first.
      // Not `window-opened`: that window stays on this machine offering the
      // host's projects, and picking one comes back through here.
      if (result.outcome === "switched" || result.outcome === "focused-elsewhere") {
        try {
          this.options.registry.recordUse(hostId);
        } catch (error) {
          // The window moved either way; only the switcher's order misses it.
          console.error("[RemoteHostsClient] Couldn't record host use:", error);
        }
      }
      return result;
    } catch (error) {
      throw keepFailureOnScreen(error);
    } finally {
      settlePending();
    }
  }

  private async runSwitch(
    askingWindowId: number | null,
    hostId: HostId,
    newWindow: boolean,
    requestedProjectId: string | undefined,
    known: KnownProject | null,
    copyOf: ShownProject | null,
    ticket: SwitchTicket | null,
    superseded: () => SwitchWindowHostResult | null,
    announce: (phase: PendingHostSwitch["phase"]) => void,
    /** Called once the switch commits: past here it can't be cancelled. */
    commit: () => void,
    nameProject: (name: string | null) => void,
    exempt: boolean,
    focusIntent?: ProjectFocusOnActivateIntent,
    requesterWebContentsId?: number,
    /** A person's Reconnect: the dial asks a host that disconnected this machine to let it back in. */
    reconnect = false
  ): Promise<SwitchWindowHostResult> {
    let projectId = requestedProjectId;
    const remote = !isLocalHostId(hostId);
    // The host as this switch found it: a later check of what it opened is about this machine.
    const epoch = this.epochs.get(hostId) ?? 0;
    const sourceWindowId = newWindow ? null : askingWindowId;
    // Whatever the switch is waiting on, it stops waiting the moment a newer
    // navigation in the window (or Cancel) abandons it.
    const untilAbandoned = <T>(work: Promise<T>): Promise<T | typeof ABANDONED> =>
      ticket ? Promise.race([work, ticket.abandoned]) : work;
    let projectPath: string | null = null;
    let projectName: string | null = null;
    /** Opening at a path the host hasn't confirmed on this switch: it is asked once the view is up. */
    let unconfirmed = false;
    let connection: ReturnType<RemoteHostManager["connect"]> | null = null;
    if (remote) {
      this.ensureRouter();
      // A person asking to be let back in, as Connect does.
      if (reconnect) this.disconnectedByPerson.delete(hostId);
      connection = reconnect
        ? this.options.manager.connect(hostId, { reconnect: true })
        : this.options.manager.connect(hostId);
      if (connection.linkState.status === "version-mismatch") throw versionMismatch(hostId);
      // A cold switch dials the host now. The view is created only once the
      // link is up and the host has named the project's path: a view made
      // before that would open with no path and its first calls would fail.
      const hostConnection = connection;
      // What the host answered while a reconnect waited, kept past the retry
      // that may be dialling again when the wait runs out.
      let refusal: string | null = null;
      const stopHearing = reconnect
        ? this.options.manager.onStateChange((changed, state) => {
            if (changed !== hostId || state.status !== "unreachable") return;
            if (state.answered === true && state.detail) refusal = state.detail;
          })
        : null;
      let readiness: HostReadiness | typeof ABANDONED;
      try {
        readiness = await untilAbandoned(
          this.whenReady(hostConnection, hostId, () =>
            announce(this.options.isStarting?.(hostId) ? "starting" : "connecting")
          )
        );
      } finally {
        stopHearing?.();
      }
      const stale = superseded();
      if (stale || readiness === ABANDONED) return stale ?? { outcome: "superseded", hostId };
      if (readiness !== "ready") {
        // A new window can show the host's project list while it connects;
        // anything that has to find a project there needs the host's answer.
        // What waiting won't change fails either way.
        const error = this.notReady(
          hostId,
          hostConnection,
          readiness,
          reconnect ? { refusal } : undefined
        );
        if (projectId !== undefined || !newWindow || !isWaitable(readiness)) throw error;
      } else if (projectId === undefined) {
        // The project this window is showing, where the host has a copy of it;
        // else where this window last was on the host, newest first and past
        // any the host no longer has; the host's memory of this machine is the
        // fallback, then its project picker. Never a project another window is
        // showing: the host's memory is shared by every window (#13291).
        announce("opening");
        const recent = this.options.windows.recentProjectsOnHost?.(sourceWindowId, hostId) ?? [];
        // Every lookup is asked at once and their answers read in that order, so
        // the switch waits on the slowest one it needs rather than on them all
        // in turn (#15894). Each settles on its own: one never read still ends.
        const copiesAsked = this.copiesToLand(copyOf, hostId, recent, untilAbandoned);
        const recentAsked = recent.map((candidate) =>
          hostConnection.describeProject(candidate).then(
            (description) => description ?? ("gone" as const),
            () => null
          )
        );
        const lastAsked = hostConnection.lastActiveProject().catch(() => null);
        const copies = await copiesAsked;
        if (copies === ABANDONED) return { outcome: "superseded", hostId };
        const staleCopy = superseded();
        if (staleCopy) return staleCopy;
        const copy = this.firstFree(copies, hostId, sourceWindowId);
        let remembered: { projectId: string; path: string; name: string } | null = copy;
        // With its copy found there, nothing of this window's past there is read.
        for (const [index, candidate] of (copy ? [] : recent).entries()) {
          // Asked per candidate, after every wait: another window may have
          // started showing one while the host was answering about another.
          if (this.shownElsewhere(hostId, candidate, sourceWindowId)) continue;
          // Best effort: a host that can't say where to return offers its
          // project list instead.
          const answer = await untilAbandoned(recentAsked[index]!);
          if (answer === ABANDONED) return { outcome: "superseded", hostId };
          const staleAnswer = superseded();
          if (staleAnswer) return staleAnswer;
          if (answer === null) break;
          if (answer === "gone") {
            this.forgetGoneProject(hostId, candidate);
          } else if (answer.path && !this.shownElsewhere(hostId, candidate, sourceWindowId)) {
            remembered = { projectId: candidate, path: answer.path, name: answer.name };
            break;
          }
        }
        const hostLast = remembered ?? (await untilAbandoned(lastAsked));
        if (hostLast === ABANDONED) return { outcome: "superseded", hostId };
        const last =
          hostLast && !this.shownElsewhere(hostId, hostLast.projectId, sourceWindowId)
            ? hostLast
            : null;
        const staleLast = superseded();
        if (staleLast) return staleLast;
        if (last?.path) {
          projectId = last.projectId;
          projectPath = last.path;
          projectName = last.name;
          nameProject(projectName);
          announce("opening");
        }
      } else if (known) {
        // The host has just said where it is.
        projectPath = known.path;
        projectName = known.name;
        nameProject(projectName);
        announce("opening");
      } else {
        announce("opening");
        // A path this Shell already has from the host opens without asking it
        // again: the view this window still holds of the project, or the
        // host's listing of moments ago. The host is asked once the view is
        // up, and a project it no longer has backs out then (#15894).
        const key = toHostScopedKey(hostId, projectId);
        const cachedPath =
          sourceWindowId === null
            ? null
            : (this.options.windows.reusableRemoteViewPath?.(sourceWindowId, hostId, projectId) ??
              null);
        const listed = this.listedProject(hostId, projectId);
        const path = cachedPath || listed?.path;
        if (path) {
          projectPath = path;
          projectName = listed?.name ?? rememberedRemoteProjectName(key);
          unconfirmed = true;
          nameProject(projectName);
          announce("opening");
        } else {
          // Only the host saying it has no such project means it's gone: a link
          // that dropped or timed out mid-lookup is the host being unreachable,
          // and Retry is what helps there.
          let description: Awaited<ReturnType<typeof hostConnection.describeProject>>;
          try {
            const answer = await untilAbandoned(hostConnection.describeProject(projectId));
            if (answer === ABANDONED) return { outcome: "superseded", hostId };
            description = answer;
          } catch (error) {
            const staleFailure = superseded();
            if (staleFailure) return staleFailure;
            throw unreachableLookup(hostId, error);
          }
          const staleLookup = superseded();
          if (staleLookup) return staleLookup;
          if (!description?.path) {
            this.forgetGoneProject(hostId, projectId);
            throw new AppError({
              code: "NOT_FOUND",
              message: `Host ${hostId} has no project ${projectId}`,
              userMessage: "This project isn't on that host.",
            });
          }
          projectPath = description.path;
          projectName = description.name;
          nameProject(projectName);
          announce("opening");
        }
      }
    } else if (projectId === undefined) {
      const recent = this.options.windows.recentProjectsOnHost?.(sourceWindowId, hostId) ?? [];
      const copies = await this.copiesToLand(copyOf, hostId, recent, untilAbandoned);
      if (copies === ABANDONED) return { outcome: "superseded", hostId };
      projectId =
        this.firstFree(copies, hostId, sourceWindowId)?.projectId ??
        this.options.windows.lastLocalProjectId(sourceWindowId) ??
        undefined;
    }

    const stale = superseded();
    if (stale) return stale;
    // Nothing to return to, and no new window to show the host's project list
    // in: leave this window as it is and let the caller offer the list.
    if (projectId === undefined && !newWindow) return { outcome: "choose-project", hostId };

    // A project has one view in this app, a host's as much as this machine's:
    // a second would be a second view on the same terminals (for a host's, a
    // second endpoint, the two claiming the lease from each other). A window
    // showing it comes forward instead; one only holding it in its cache lets
    // it go once this switch has its turn, and is otherwise left as it is.
    if (projectId !== undefined) {
      const redirected = this.redirectToOwner(hostId, projectId, sourceWindowId);
      if (redirected) return this.focusedElsewhere(redirected, focusIntent);
    }

    // A new window opening on a project is asked about before it opens; one
    // already open is asked in its turn below. A new window offering only a
    // host's project list loads none, as a plain New Window doesn't.
    if (
      newWindow &&
      projectId !== undefined &&
      !(await this.admitColdOpen(
        exempt,
        ticket,
        null,
        askingWindowId,
        hostId,
        projectId,
        projectName
      ))
    ) {
      return superseded() ?? { outcome: "superseded", hostId };
    }
    const staleAdmit = superseded();
    if (staleAdmit) return staleAdmit;
    const windowId = newWindow ? await this.options.windows.openWindow() : sourceWindowId;
    if (windowId === null) {
      throw new AppError({ code: "INTERNAL", message: "No window to attach to the host" });
    }
    const targetProjectId = projectId;
    const targetPath = projectPath;
    // Passed only when there is one, so a plain switch opens as it always has.
    // A new window is not the one that asked, so it never reports for the requester.
    const openArgs: [focusIntent?: ProjectFocusOnActivateIntent, request?: SwitchRequestOptions] =
      requesterWebContentsId !== undefined && !newWindow
        ? [focusIntent, { requesterWebContentsId }]
        : focusIntent
          ? [focusIntent]
          : [];
    let releaseClaim: () => void = () => {};
    const switching = this.inSwitchTurn(windowId, async (): Promise<SwitchWindowHostResult> => {
      // Checked again in turn: a newer request may have arrived while this
      // one waited behind the window's previous switch.
      const late = superseded();
      if (late) return late;
      // Before anything moves, so a Cancel leaves the window exactly as it was.
      if (
        !newWindow &&
        targetProjectId !== undefined &&
        !(await this.admitColdOpen(
          exempt,
          ticket,
          windowId,
          askingWindowId,
          hostId,
          targetProjectId,
          projectName
        ))
      ) {
        return superseded() ?? { outcome: "superseded", hostId };
      }
      const admittedLate = superseded();
      if (admittedLate) return admittedLate;
      // From here the window moves: nothing checks for a newer request again,
      // so it is no longer on offer to cancel.
      commit();
      // Only a new window reaches here without a project. It stays on this
      // machine and offers the host's project list: binding it with no view of
      // the host's behind it made a window whose calls went to the host while
      // its chip, copy and pickers all said This Mac.
      const offerProjects = (): SwitchWindowHostResult => {
        this.holdProjectOffer(windowId, hostId);
        this.options.windows.offerHostProjects?.(windowId);
        return { outcome: "window-opened", hostId };
      };
      if (targetProjectId === undefined) return offerProjects();
      // Asked again here, and the project claimed for this window in the same
      // tick: another request may have taken it while this one waited, and
      // one arriving now finds this window instead of building a second view.
      // Claimed only now, past the last cancellation check, since a window's
      // own claim reads as an open of the person's in flight there. A window
      // holding the project only in its cache lets its view go in that tick
      // too (#13291): what it shows, and the host it is on, never change.
      const holder =
        this.options.windows.releaseCachedProject?.(
          hostId,
          targetProjectId,
          windowId,
          projectName
        ) ?? null;
      // A project this switch picked itself, which another window started
      // showing while it waited for its turn: nothing was asked of that window,
      // so it isn't brought forward. This one offers the host's list instead.
      if (
        requestedProjectId === undefined &&
        (holder !== null || this.shownElsewhere(hostId, targetProjectId, windowId))
      ) {
        return newWindow ? offerProjects() : { outcome: "choose-project", hostId };
      }
      const shower = isLocalHostId(hostId)
        ? (this.options.windows.redirectToLocalOwner?.(targetProjectId, windowId) ?? null)
        : (this.options.windows.projectOwner?.(hostId, targetProjectId, windowId)?.windowId ??
          null);
      const owner = shower ?? holder;
      if (owner !== null) {
        if (remote || shower === null) this.options.windows.revealWindow?.(owner);
        return this.focusedElsewhere(
          {
            outcome: "focused-elsewhere",
            hostId,
            projectId: targetProjectId,
            targetWindowId: owner,
          },
          focusIntent
        );
      }
      releaseClaim =
        this.options.windows.claimProject?.(hostId, targetProjectId, windowId) ?? releaseClaim;
      const previousHost = this.options.bindings.get(windowId);
      // Where a switch to a project the host turns out not to have goes back to,
      // for as long as nothing newer has moved the window. A new window has no
      // ticket of its own: it takes one, so any navigation there after this one
      // (a local one too) shows as newer. One some request already took there
      // is newer than this switch, which then never moves the window back.
      const previousKey = newWindow
        ? null
        : (this.options.windows.shownProjectKey?.(windowId) ?? null);
      const landedTicket =
        ticket ??
        (unconfirmed && !this.switchTickets.has(windowId) ? this.takeSwitchTicket(windowId) : null);
      const nextHost = remote ? hostId : LOCAL_HOST_ID;
      this.options.bindings.set(windowId, nextHost);
      this.watchClosing(windowId);

      try {
        if (!remote) {
          await this.options.windows.openLocalProject(windowId, targetProjectId, ...openArgs);
          return { outcome: "switched", hostId: LOCAL_HOST_ID, projectId: targetProjectId };
        }
        // Set above for every remote switch that names a project; never open a pathless view.
        if (targetPath === null) {
          throw new AppError({ code: "INTERNAL", message: "No host path" });
        }
        // The window's title names the place too: "<project> — <host>".
        rememberRemoteWorkspaceTitle(
          toHostScopedKey(hostId, targetProjectId),
          projectName || targetProjectId,
          hostId
        );
        await this.options.windows.openRemoteProject(
          windowId,
          hostId,
          targetProjectId,
          targetPath,
          ...openArgs
        );
      } catch (error) {
        // The view didn't move, so neither does the binding: they never name
        // different hosts.
        // Only while the window is still open, and never back onto a host
        // that was forgotten meanwhile.
        if (
          this.options.bindings.get(windowId) === nextHost &&
          this.watchedWindows.has(windowId) &&
          (isLocalHostId(previousHost) || this.options.registry.get(previousHost) !== null)
        ) {
          this.options.bindings.set(windowId, previousHost);
        }
        throw error;
      }
      connection?.noteActiveProject(targetProjectId);
      if (unconfirmed && connection) {
        this.confirmLanded(connection, {
          windowId,
          hostId,
          projectId: targetProjectId,
          previousKey,
          ticket: landedTicket,
          epoch,
        });
      }
      return { outcome: "switched", hostId, projectId: targetProjectId };
    });
    // Held until the window's views have the project (or the switch gave up).
    return switching.finally(() => releaseClaim());
  }

  /** The host says it has no such project: it won't come back on a later press, so nothing offers it. */
  private forgetGoneProject(hostId: HostId, projectId: string): void {
    const key = toHostScopedKey(hostId, projectId);
    discardFromAllProjectHistories((workspaceId) => workspaceId === key);
    this.listings.get(hostId)?.projects.delete(projectId);
  }

  /**
   * Ask the host about a project a switch opened at a path this Shell already
   * had, once its view is up (#15894). The host saying it has no such project
   * takes the window back off it, unless something has moved the window since;
   * a host that can't say leaves the view as it is.
   */
  private confirmLanded(
    connection: ReturnType<RemoteHostManager["connect"]>,
    landed: {
      windowId: number;
      hostId: HostId;
      projectId: string;
      /** What the window showed before the switch; null for nothing, or a new window. */
      previousKey: string | null;
      /** Current until anything newer is asked of the window; null when something already was. */
      ticket: SwitchTicket | null;
      epoch: number;
    }
  ): void {
    const { windowId, hostId, projectId, previousKey, ticket, epoch } = landed;
    const key = toHostScopedKey(hostId, projectId);
    const sameHost = (): boolean =>
      !this.retiring.has(hostId) &&
      (this.epochs.get(hostId) ?? 0) === epoch &&
      this.options.registry.get(hostId) !== null;
    void connection
      .describeProject(projectId)
      .then(
        async (description) => {
          // An answer from a host re-pointed meanwhile is about another machine.
          if (description?.path || !sameHost()) return;
          this.forgetGoneProject(hostId, projectId);
          // A window that was already showing it moved nowhere, so it stays.
          if (
            previousKey === key ||
            ticket?.isCurrent() !== true ||
            !this.watchedWindows.has(windowId) ||
            this.options.bindings.get(windowId) !== hostId ||
            this.options.windows.shownProjectKey?.(windowId) !== key
          ) {
            return;
          }
          await this.backOut(windowId, hostId, projectId, previousKey);
        },
        () => {}
      )
      .catch((error: unknown) => {
        logger.warn("Couldn't take a window off a host project that is gone", { error });
      });
  }

  /**
   * Take a window off a project its host turned out not to have: back to what
   * it showed before, else a fresh window on this machine in its place, with
   * that host's project list on offer there, as a switch with nothing to
   * return to offers it.
   */
  private async backOut(
    windowId: number,
    hostId: HostId,
    projectId: string,
    previousKey: string | null
  ): Promise<void> {
    const key = toHostScopedKey(hostId, projectId);
    let returned = false;
    if (previousKey !== null) {
      const previous = parseHostScopedKey(previousKey);
      const switching = this.switchWindow(
        windowId,
        { hostId: previous.hostId, newWindow: false, projectId: previous.projectId },
        undefined,
        { exempt: true }
      );
      // The switch back's own request, taken as it was asked for.
      const backSeq = this.switchTickets.get(windowId)?.seq;
      const result = await switching.catch((error: unknown) => {
        logger.warn("Couldn't take a window back off a host project that is gone", { error });
        return null;
      });
      // Leaving it recorded it as the window's previous project.
      discardFromAllProjectHistories((workspaceId) => workspaceId === key);
      // A newer navigation in the window won, or is on its way: the window is the person's.
      if (result?.outcome === "superseded" || this.switchTickets.get(windowId)?.seq !== backSeq) {
        return;
      }
      returned = result?.outcome === "switched";
    }
    let offerIn: number | null = windowId;
    if (returned) {
      this.options.windows.discardCachedView?.(windowId, hostId, projectId);
    } else if (
      this.watchedWindows.has(windowId) &&
      this.options.windows.shownProjectKey?.(windowId) === key
    ) {
      // Nothing to go back to, or no way back: as a host going away leaves it.
      offerIn = await (
        this.options.windows.replaceWithLocalWindow?.(windowId) ?? Promise.resolve(null)
      ).catch((error: unknown) => {
        logger.warn("Couldn't replace a window showing a host project that is gone", { error });
        return null;
      });
    }
    if (offerIn === null || this.options.registry.get(hostId) === null) return;
    this.holdProjectOffer(offerIn, hostId);
    this.options.windows.notifyWindow?.(offerIn, { type: "project-offer" });
  }

  /**
   * Whether a cold open may go ahead at critical memory pressure (#13638).
   * A switch abandoned while the question is up (a newer navigation in the
   * window, or Cancel) answers it as a Cancel and closes it, so the window's
   * next switch never waits behind a question nobody needs answered.
   */
  private async admitColdOpen(
    exempt: boolean,
    ticket: SwitchTicket | null,
    windowId: number | null,
    askingWindowId: number | null,
    hostId: HostId,
    projectId: string,
    projectName: string | null
  ): Promise<boolean> {
    const admitProjectOpen = this.options.windows.admitProjectOpen;
    if (exempt || !admitProjectOpen) return true;
    const abort = new AbortController();
    const asked = admitProjectOpen({
      windowId,
      askingWindowId,
      hostId,
      projectId,
      projectName,
      signal: abort.signal,
    });
    if (!ticket) return asked;
    const answer = await Promise.race([asked, ticket.abandoned]);
    if (answer !== ABANDONED) return answer;
    abort.abort();
    return false;
  }

  /** The window that already had the project takes the focus the switch was asked for. */
  private focusedElsewhere(
    result: SwitchWindowHostResult,
    focusIntent: ProjectFocusOnActivateIntent | undefined
  ): SwitchWindowHostResult {
    if (focusIntent && result.outcome === "focused-elsewhere") {
      this.options.windows.focusInWindow?.(
        result.targetWindowId,
        result.hostId,
        result.projectId,
        focusIntent
      );
    }
    return result;
  }

  /**
   * The project the asking view shows, read as the switch is asked for. A view
   * parked in its window's cache (a pinned MCP call) isn't what the window
   * shows, and a scratch has no copy anywhere else.
   */
  private shownProjectOf(ctx: IpcContext): ShownProject | null {
    const key = this.options.senders.projectKeyFor(ctx.webContentsId);
    if (key === null) return null;
    const windowId = this.windowOf(ctx);
    if (
      windowId !== null &&
      this.options.windows.showsView?.(windowId, ctx.webContentsId) === false
    ) {
      return null;
    }
    const shown = parseHostScopedKey(key);
    return isScratchWorkspaceId(shown.projectId) ? null : shown;
  }

  /**
   * The shown project's copies on the host for a switch naming no project to
   * land on (#14564), in the order it tries them: one this window last had
   * open there first, then by path, as the sidebar's host row opens. Empty
   * when there are none, or the host couldn't say in time.
   */
  private async copiesToLand(
    from: ShownProject | null,
    hostId: HostId,
    recent: readonly string[],
    untilAbandoned: <T>(work: Promise<T>) => Promise<T | typeof ABANDONED>
  ): Promise<ProjectCopy[] | typeof ABANDONED> {
    const lookup = from && getRemoteService("hostSwitchService")?.copiesOn(from, hostId);
    if (!lookup) return [];
    // Abandonment inside the deadline, so a Cancel clears its timer at once.
    const copies = await withTimeout(
      untilAbandoned(lookup),
      this.options.copyLookupTimeoutMs ?? DEFAULT_COPY_LOOKUP_TIMEOUT_MS,
      `Host ${hostId} didn't say in time whether it has the project`
    ).catch(() => null);
    if (copies === ABANDONED) return ABANDONED;
    const rank = (copy: ProjectCopy): number => {
      const at = recent.indexOf(copy.projectId);
      return at === -1 ? recent.length : at;
    };
    return (copies ?? [])
      .filter((copy) => copy.path !== "")
      .sort(
        (a, b) =>
          rank(a) - rank(b) ||
          a.path.localeCompare(b.path) ||
          a.projectId.localeCompare(b.projectId)
      );
  }

  /**
   * The first copy no other window is showing. Asked by the switch itself in
   * the tick it acts on the answer: another window may take one while any
   * wait before it settles.
   */
  private firstFree(
    copies: readonly ProjectCopy[],
    hostId: HostId,
    windowId: number | null
  ): ProjectCopy | null {
    return copies.find((copy) => !this.shownElsewhere(hostId, copy.projectId, windowId)) ?? null;
  }

  /** Whether a window other than `windowId` is showing the project, or on its way to it. */
  private shownElsewhere(hostId: HostId, projectId: string, windowId: number | null): boolean {
    return this.options.windows.projectOwner?.(hostId, projectId, windowId)?.showing === true;
  }

  /**
   * Another window is showing the project: it comes forward instead of this
   * one opening a second view. One holding it only in its cache is no owner
   * here: the switch takes the project from it in turn, and never switches
   * that window to it (#13291). Null when no other window is showing it.
   */
  private redirectToOwner(
    hostId: HostId,
    projectId: string,
    sourceWindowId: number | null
  ): SwitchWindowHostResult | null {
    const owner = this.options.windows.projectOwner?.(hostId, projectId, sourceWindowId);
    if (!owner?.showing) return null;
    if (isLocalHostId(hostId)) {
      const target = this.options.windows.redirectToLocalOwner?.(projectId, sourceWindowId) ?? null;
      return target === null
        ? null
        : { outcome: "focused-elsewhere", hostId, projectId, targetWindowId: target };
    }
    this.options.windows.revealWindow?.(owner.windowId);
    return { outcome: "focused-elsewhere", hostId, projectId, targetWindowId: owner.windowId };
  }

  /**
   * A navigation in the window that didn't come through here (a local project
   * or scratch picked, File › Open Recent): a host switch still waiting there
   * gives way to it rather than pulling the window to the host when it answers.
   */
  supersedePendingSwitch(windowId: number): void {
    if (this.switchTickets.has(windowId)) this.takeSwitchTicket(windowId);
    this.clearFailedSwitch(windowId);
  }

  /**
   * The window has left a failed switch's screen: nothing is left of that
   * switch. An earlier one still opening keeps typing held until it lands.
   */
  private clearFailedSwitch(windowId: number): void {
    if (this.pendingSwitches.get(windowId)?.phase === "failed") {
      this.publishPendingSwitch(windowId, this.committedSwitches.get(windowId) ?? null);
    }
  }

  /**
   * Daintree started or stopped being started on a host: a switch still
   * waiting for that host's link says it is starting as soon as it is. It
   * never steps back to connecting when the start attempt ends.
   */
  refreshPendingSwitches(hostId: HostId): void {
    const phase = this.options.isStarting?.(hostId) ? "starting" : "connecting";
    for (const [windowId, pending] of this.pendingSwitches) {
      if (
        pending.hostId !== hostId ||
        pending.committed ||
        pendingPhaseRank(phase) <= pendingPhaseRank(pending.phase)
      ) {
        continue;
      }
      this.publishPendingSwitch(windowId, { ...pending, phase });
    }
  }

  /** Whether a switch of `windowId` to a host is on its way. */
  hasPendingSwitch(windowId: number): boolean {
    return this.pendingSwitches.has(windowId);
  }

  /** The asking window's switch to a host that is still on its way, or null. */
  getPendingSwitch(ctx: IpcContext): PendingHostSwitch | null {
    const windowId = this.windowOf(ctx);
    if (windowId === null) return null;
    // Only the views on screen hear the switch settle. One loading in the
    // background (a restore) would keep an answer it is never told is over;
    // it asks again when it is shown.
    if (this.options.windows.showsView?.(windowId, ctx.webContentsId) === false) return null;
    return this.pendingSwitches.get(windowId) ?? null;
  }

  /**
   * Give up the asking window's switch to a host while it is still on its way,
   * or leave the screen of one that failed. It resolves as superseded straight
   * away, wherever it was waiting, and the window is back where it was. False
   * when there is none left to cancel: it has already committed, or another
   * one replaced it.
   */
  cancelPendingSwitch(ctx: IpcContext, payload: CancelPendingSwitchPayload): boolean {
    const windowId = this.windowOf(ctx);
    if (windowId === null) return false;
    const pending = this.pendingSwitches.get(windowId);
    if (!pending || pending.switchId !== payload?.switchId || pending.committed) return false;
    this.supersedePendingSwitch(windowId);
    return true;
  }

  /**
   * A window's newest switch request; any earlier one still in flight is
   * superseded, and whatever it was waiting on stops being waited for.
   */
  private takeSwitchTicket(windowId: number): SwitchTicket {
    // From its first request, so one that closes mid-switch drops its ticket
    // (and whatever was waiting on it) even if it never got as far as binding.
    this.watchClosing(windowId);
    const previous = this.switchTickets.get(windowId);
    previous?.abandon();
    const seq = (previous?.seq ?? 0) + 1;
    let abandon!: () => void;
    const abandoned = new Promise<typeof ABANDONED>((resolve) => {
      abandon = () => resolve(ABANDONED);
    });
    this.switchTickets.set(windowId, { seq, abandon });
    return {
      id: `${windowId}:${seq}:${randomUUID()}`,
      isCurrent: () => this.switchTickets.get(windowId)?.seq === seq,
      abandoned,
    };
  }

  /** Forget a window's binding, switch tickets, pending switch and project offer when it closes. */
  private watchClosing(windowId: number): void {
    if (this.watchedWindows.has(windowId)) return;
    this.watchedWindows.add(windowId);
    this.options.windows.watchWindow(windowId, () => {
      this.watchedWindows.delete(windowId);
      this.switchTickets.get(windowId)?.abandon();
      this.switchTickets.delete(windowId);
      this.pendingSwitches.delete(windowId);
      this.committedSwitches.delete(windowId);
      this.projectOffers.delete(windowId);
      this.options.bindings.release(windowId);
    });
  }

  /** Hold a host's project list for `windowId`'s view to take ({@link takeProjectOffer}). */
  private holdProjectOffer(windowId: number, hostId: HostId): void {
    this.projectOffers.set(windowId, hostId);
    this.watchClosing(windowId);
  }

  /** Tell a window's views where its switch is, and remember it for one that asks. */
  private publishPendingSwitch(windowId: number, pending: PendingHostSwitch | null): void {
    if (pending) this.pendingSwitches.set(windowId, pending);
    else this.pendingSwitches.delete(windowId);
    // Telling the views is a courtesy: it must never be what fails the switch.
    try {
      this.options.windows.notifyWindow?.(windowId, { type: "switch-pending", pending });
    } catch (error) {
      logger.warn("Couldn't tell a window about its pending switch", { error });
    }
  }

  /** A window's binding and view change one switch at a time, in the order requests were made. */
  private inSwitchTurn<T>(windowId: number, task: () => Promise<T>): Promise<T> {
    const run = (this.switchChains.get(windowId) ?? Promise.resolve()).then(task, task);
    const settled = run.then(
      () => undefined,
      () => undefined
    );
    this.switchChains.set(windowId, settled);
    void settled.then(() => {
      if (this.switchChains.get(windowId) === settled) this.switchChains.delete(windowId);
    });
    return run;
  }

  async dispose(): Promise<void> {
    for (const off of this.unsubscribe.splice(0)) off();
    // The router stays installed. This runs at quit while windows are still
    // open, and with no router a host view's last flushes (layout, drafts)
    // would run on this machine; with every connection gone they fail with
    // HOST_DISCONNECTED instead, and local views are untouched.
    await this.options.manager.disposeAll();
  }

  /** Kept across the connection's discard, so a later connection can resync them. */
  private rememberBoundViews(hostId: HostId): void {
    const withEndpoints = this.options.manager.get(hostId)?.boundViews() ?? [];
    this.detached.remember(hostId, [...withEndpoints, ...this.viewsOn(hostId)]);
  }

  /** Every local view on the host now, whether or not it has an endpoint there. */
  private viewsOn(hostId: HostId): number[] {
    return (this.options.listViews?.() ?? []).filter((id) => this.viewHost(id) === hostId);
  }

  hostName(hostId: HostId): string | null {
    return this.options.registry.get(hostId)?.name ?? null;
  }

  /** Whether the view's host says a live Daintree Assistant is pinned to it there. */
  viewHasLiveAssistant(webContentsId: number): boolean {
    const hostId = this.viewHost(webContentsId);
    if (isLocalHostId(hostId)) return false;
    return this.options.manager.get(hostId)?.hasLiveAssistant(webContentsId) === true;
  }

  /** Whether the view's host says an agent in its project is active there. */
  viewHasActiveAgent(webContentsId: number): boolean {
    const hostId = this.viewHost(webContentsId);
    if (isLocalHostId(hostId)) return false;
    return this.options.manager.get(hostId)?.hasActiveAgent(webContentsId) === true;
  }

  /** Whether the view's host says the user granted its project residency there. */
  viewKeepsResident(webContentsId: number): boolean {
    const hostId = this.viewHost(webContentsId);
    if (isLocalHostId(hostId)) return false;
    return this.options.manager.get(hostId)?.hasKeepResident(webContentsId) === true;
  }

  /** Whether the view's host says an MCP session there is bound to its project, live. */
  viewHasLiveMcpBinding(webContentsId: number): boolean {
    const hostId = this.viewHost(webContentsId);
    if (isLocalHostId(hostId)) return false;
    return this.options.manager.get(hostId)?.hasLiveMcpBinding(webContentsId) === true;
  }

  /** A view's host: a project view's is in its key, and a view with no project follows its window. */
  viewHost(webContentsId: number): HostId {
    const key = this.options.senders.projectKeyFor(webContentsId);
    if (key !== null) return parseHostScopedKey(key).hostId;
    const windowId = this.options.senders.windowIdFor(webContentsId);
    return windowId === null ? LOCAL_HOST_ID : this.options.bindings.get(windowId);
  }

  /** Why a host that didn't come up can't be used yet. */
  private notReady(
    hostId: HostId,
    connection: Pick<ReturnType<RemoteHostManager["connect"]>, "linkState" | "restarting">,
    readiness: Exclude<HostReadiness, "ready">,
    /** A person's reconnect was asked for, and what the host answered while it waited. */
    reconnect?: { refusal: string | null }
  ): AppError {
    const descriptor = this.options.registry.get(hostId);
    const name = descriptor?.name ?? hostId;
    if (readiness === "version-mismatch") return versionMismatch(hostId);
    if (readiness === "host-mode-off") {
      return hostModeOff(name, (descriptor?.lastSeenAt ?? null) !== null);
    }
    if (readiness === "stopped-retrying") {
      // Host mode off is ruled out above. What stopped it won't change by
      // waiting, and a new window could never show the host either.
      const link = connection.linkState;
      return link.status === "unreachable"
        ? parkedLinkError(name, link.blocker, link.detail)
        : parkedLinkError(name, undefined, null);
    }
    if (connection.restarting) return hostRestarting(hostId, name);
    // Only a wait that ran out: a link stopped here (a local Disconnect) is no answer from the host.
    if (reconnect && readiness === "timeout") {
      return reconnectFailedError(name, reconnect.refusal);
    }
    return new AppError({
      code: "HOST_DISCONNECTED",
      message: `Host ${hostId} did not connect (${readiness})`,
      userMessage: "Couldn't reach this host. Check that it is on and try again.",
    });
  }

  private ensureRouter(): void {
    if (this.routerInstalled) return;
    this.routerInstalled = true;
    this.options.installRouter(this.options.router);
    this.options.onFirstUse?.();
  }

  private windowOf(ctx: IpcContext): number | null {
    const window = ctx.senderWindow;
    if (window && !window.isDestroyed()) return window.id;
    return this.options.senders.windowIdFor(ctx.webContentsId);
  }

  /**
   * Wait for calls to reach the host, and keep waiting past the usual bound
   * while its Daintree is being checked on to start it, or started: giving up
   * there reported a host that was coming up as unreachable, and the switch
   * needed another click.
   */
  private async whenReady(
    connection: { whenReady(timeoutMs: number): Promise<HostReadiness> },
    hostId: HostId,
    /** Told before each wait, so a caller can say whether Daintree is being started there. */
    onWait?: () => void
  ): Promise<HostReadiness> {
    const timeoutMs = this.options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    const deadline = Date.now() + STARTING_TIMEOUT_MS;
    const first = connection.whenReady(timeoutMs);
    // A host that is up already answers at once: there is nothing to wait on,
    // so nothing to announce, and a warm switch never flashes its screen.
    const settled = await Promise.race([first, Promise.resolve(NOT_SETTLED)]);
    if (settled === NOT_SETTLED) onWait?.();
    let readiness = settled === NOT_SETTLED ? await first : settled;
    const attempting = () =>
      this.options.isAttemptingStart?.(hostId) === true ||
      this.options.isStarting?.(hostId) === true;
    while (readiness === "timeout" && attempting()) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      onWait?.();
      readiness = await connection.whenReady(Math.min(timeoutMs, left));
    }
    return readiness;
  }

  /** A project view's host is in its key; a view with no project follows its window. */
  private hostOfSender(ctx: IpcContext): HostId {
    const key = this.options.senders.projectKeyFor(ctx.webContentsId);
    if (key !== null) return parseHostScopedKey(key).hostId;
    const windowId = this.windowOf(ctx);
    return windowId === null ? LOCAL_HOST_ID : this.options.bindings.get(windowId);
  }
}

/**
 * How far a switch has got. A switch's phase only moves forward: a host that
 * is being started comes and goes with each attempt, and showing every
 * turn of that would have the screen change its words back and forth.
 */
function pendingPhaseRank(phase: PendingHostSwitch["phase"]): number {
  switch (phase) {
    case "connecting":
      return 0;
    case "starting":
      return 1;
    case "opening":
      return 2;
    case "failed":
      return 3;
  }
}

/** A host that didn't come up in time, which a later wait may still find. */
function isWaitable(readiness: HostReadiness): boolean {
  return (
    readiness !== "version-mismatch" &&
    readiness !== "host-mode-off" &&
    readiness !== "stopped-retrying"
  );
}

/** A lookup on the host that couldn't get an answer: the host being unreachable, not the project gone. */
function unreachableLookup(hostId: HostId, error: unknown): AppError {
  return new AppError({
    code: "HOST_DISCONNECTED",
    message: `Host ${hostId} could not answer a project lookup`,
    userMessage: "Couldn't reach this host. Check that it is on and try again.",
    cause: error instanceof Error ? error : undefined,
  });
}

function versionMismatch(hostId: HostId): AppError {
  return new AppError({
    code: "HOST_VERSION_MISMATCH",
    message: `Host ${hostId} runs a different build`,
    userMessage: "This host and this machine run different Daintree builds.",
  });
}

export function localWindowHost(): WindowHostInfo {
  return {
    hostId: LOCAL_HOST_ID,
    descriptor: null,
    connection: { status: "local" },
    hostPlatform: process.platform as WindowHostInfo["hostPlatform"],
    hostHomeDir: os.homedir(),
    hostTmpDir: os.tmpdir(),
  };
}
