import { z } from "zod";
import { Lane } from "../link/frames.js";
import { InteractiveKind } from "../link/messages.js";
import type { LinkSession } from "../link/session.js";
import { safePost, type PortLike } from "../terminal/ports.js";
import { checkRemoteWorktreePortRequest, requiresDriving } from "./requestSchema.js";

/**
 * The worktree RPC port over the link. The renderer's preload client posts
 * `{id, action, payload}` and gets `{id, result}` / `{id, error}` back, plus
 * `{type: "event", event}` pushes; both ends of the link carry those messages
 * unchanged as WORKTREE_PORT frames, so the preload client and the workspace
 * host speak the same protocol they do locally.
 *
 * There is no replay here. A dropped link closes the renderer's port, which
 * fails its pending requests and runs its disconnect handling; the port
 * posted after the next connect runs its ready handling, which refetches.
 *
 * While the view holds no port (a cached view, a reload), the Shell tells the
 * host with a {@link ViewPortStateSchema} message and the host stops sending
 * it events; the view refetches when its next port arrives. An older host
 * fails the message's request check without an id and ignores it.
 *
 * The host tells the Shell when the project's workspace host goes down or
 * comes back with a {@link HostStateSchema} message, which the Shell turns into
 * what a local view gets: a lost port, the fatal signal, a fresh port. An older
 * Shell finds neither an id nor an event in it and drops it.
 */

const requestId = z.union([z.string().min(1).max(256), z.number().int().min(0)]);

const WorktreePortRequestSchema = z.object({
  id: requestId,
  action: z.string().min(1).max(128),
  payload: z.unknown().optional(),
});

const WorktreePortReplySchema = z.union([
  z.looseObject({ id: requestId }),
  z.looseObject({ type: z.literal("event"), event: z.looseObject({ type: z.string().max(256) }) }),
]);

/** Shell → host: whether the view holds a worktree port. Never reaches the workspace host. */
const ViewPortStateSchema = z.strictObject({
  type: z.literal("view-port"),
  open: z.boolean(),
});

/** Host → Shell: the project's workspace host went down, gave up, or came back. Never reaches the view. */
const HostStateSchema = z.strictObject({
  type: z.literal("host-state"),
  state: z.enum(["recovering", "fatal", "ready"]),
});

export type WorktreeHostState = z.infer<typeof HostStateSchema>["state"];

const HOST_UNAVAILABLE = "Worktree host is not connected";

function postWorktree(session: LinkSession | null, endpointId: string, message: unknown): boolean {
  if (!session?.isOpen) return false;
  try {
    return (
      session.post({
        lane: Lane.INTERACTIVE,
        kind: InteractiveKind.WORKTREE_PORT,
        body: { endpointId, message },
      }) !== "refused"
    );
  } catch {
    return false;
  }
}

export interface WorktreePortHostBridgeOptions {
  endpointId: string;
  /**
   * Connect the endpoint to the project's workspace host; the port arrives
   * through {@link WorktreePortHostBridge.setPort}, now or after a host restart.
   */
  open(projectId: string): void;
  /** Close the endpoint's workspace-host port for good. */
  release(): void;
  /**
   * The root of the endpoint's project, read per request so a project moved
   * or forgotten since the port opened is judged by where it is now.
   */
  resolveProjectRoot(projectId: string): string | null;
  /**
   * Whether this endpoint may change its project now: it holds the lease, or
   * nobody does. Asked per request for those {@link requiresDriving} names.
   * Absent means always.
   */
  mayDrive?(): boolean;
}

const DRIVEN_ELSEWHERE =
  "Another screen has control of this project. Take control to change its worktrees.";

/** Host side: one remote endpoint's port to its project's workspace host. */
export class WorktreePortHostBridge {
  readonly endpointId: string;
  private readonly opts: WorktreePortHostBridgeOptions;
  private port: PortLike | null = null;
  private projectId: string | null = null;
  private session: LinkSession | null = null;
  private sessionCleanup: (() => void)[] = [];
  private opened = false;
  private disposed = false;
  /** Starts true on every session, so a Shell that never reports gets every event. */
  private viewHasPort = true;
  private hostState: WorktreeHostState = "ready";
  /** What this session's Shell was last told; it assumes a live host at the start. */
  private shellSees: WorktreeHostState = "ready";
  /** A down state the link refused, still owed to the Shell even if the host is back by now. */
  private downOwed = false;
  private offWritable: (() => void) | null = null;

  constructor(options: WorktreePortHostBridgeOptions) {
    this.opts = options;
    this.endpointId = options.endpointId;
  }

  get hasPort(): boolean {
    return this.port !== null;
  }

  /** A Shell is attached and the endpoint has asked for its project's workspace host. */
  get isOpen(): boolean {
    return this.opened;
  }

  /** Adopt the workspace host's port (a fresh one after each host restart). */
  setPort(port: PortLike): void {
    if (this.disposed || !this.session) {
      port.close();
      return;
    }
    const previous = this.port;
    this.port = port;
    port.onMessage((message) => {
      if (this.port !== port) return;
      if (!WorktreePortReplySchema.safeParse(message).success) return;
      if (!this.viewHasPort && (message as { type?: unknown }).type === "event") return;
      postWorktree(this.session, this.endpointId, message);
    });
    port.onClose(() => {
      if (this.port === port) this.port = null;
    });
    previous?.close();
  }

  setProject(projectId: string | null): void {
    if (this.disposed || projectId === this.projectId) return;
    this.projectId = projectId;
    // Another project's host says nothing about this one's: settle on what the
    // Shell was told, and let the open that follows report this one's, down or
    // connected.
    this.hostState = this.session ? this.shellSees : "ready";
    this.downOwed = false;
    this.stopHostStateRetry();
    if (this.session) this.reopen();
  }

  /** The endpoint's workspace host went down, gave up, or came back. */
  setHostState(state: WorktreeHostState): void {
    if (this.disposed) return;
    this.hostState = state;
    this.reportHostState();
  }

  attach(session: LinkSession): void {
    if (this.disposed || this.session === session) return;
    this.detach();
    this.session = session;
    this.viewHasPort = true;
    this.shellSees = "ready";
    this.downOwed = false;
    this.sessionCleanup = [
      session.on(Lane.INTERACTIVE, InteractiveKind.WORKTREE_PORT, (body) => {
        if (body.endpointId === this.endpointId) this.onClientMessage(body.message);
      }),
      session.onClose(() => {
        if (this.session === session) this.detach();
      }),
    ];
    this.reopen();
    this.reportHostState();
  }

  /** Nobody is listening: let the workspace host drop this endpoint's port. */
  detach(): void {
    if (!this.session) return;
    this.session = null;
    for (const cleanup of this.sessionCleanup.splice(0)) cleanup();
    this.stopHostStateRetry();
    this.closePort();
  }

  /** Tell the Shell the workspace host's state, when it differs from what it was last told. */
  private reportHostState(): void {
    for (;;) {
      const session = this.session;
      // A refused down state still goes ahead of the recovery when the Shell
      // never heard the host go down: without it the Shell keeps the view's
      // port to the dead host and never refreshes it.
      const state =
        this.hostState === "ready" && this.downOwed && this.shellSees === "ready"
          ? "recovering"
          : this.hostState;
      if (!session || this.shellSees === state) {
        this.stopHostStateRetry();
        return;
      }
      if (!postWorktree(session, this.endpointId, { type: "host-state", state })) {
        if (state !== "ready") this.downOwed = true;
        // A full lane refused it: a lost fatal leaves the view reconnecting for
        // good, and a lost recovery leaves it showing the failure.
        if (!this.offWritable && session.isOpen) {
          this.offWritable = session.onWritable(() => this.reportHostState());
        }
        return;
      }
      this.shellSees = state;
      this.downOwed = false;
    }
  }

  private stopHostStateRetry(): void {
    this.offWritable?.();
    this.offWritable = null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.detach();
    this.disposed = true;
  }

  private reopen(): void {
    this.closePort();
    if (this.projectId !== null) {
      this.opened = true;
      this.opts.open(this.projectId);
    }
  }

  private closePort(): void {
    const port = this.port;
    this.port = null;
    port?.close();
    if (this.opened) {
      this.opened = false;
      this.opts.release();
    }
  }

  private onClientMessage(raw: unknown): void {
    const viewPort = ViewPortStateSchema.safeParse(raw);
    if (viewPort.success) {
      this.viewHasPort = viewPort.data.open;
      return;
    }
    // Only a port the view holds sends requests, so one also undoes a pause
    // whose resume the Shell's queue refused.
    this.viewHasPort = true;
    // The far end is another machine: nothing reaches the trusted workspace
    // port unless it is a protocol request aimed at this endpoint's project.
    const projectRoot =
      this.projectId === null ? null : this.opts.resolveProjectRoot(this.projectId);
    const checked = checkRemoteWorktreePortRequest(raw, projectRoot);
    if (!checked.ok) {
      if (checked.id !== null) {
        postWorktree(this.session, this.endpointId, { id: checked.id, error: checked.error });
      }
      return;
    }
    if (requiresDriving(checked.request) && this.opts.mayDrive?.() === false) {
      postWorktree(this.session, this.endpointId, {
        id: checked.request.id,
        error: DRIVEN_ELSEWHERE,
      });
      return;
    }
    if (!safePost(this.port, checked.request)) {
      postWorktree(this.session, this.endpointId, {
        id: checked.request.id,
        error: HOST_UNAVAILABLE,
      });
    }
  }
}

export interface WorktreePortClientRelayOptions {
  endpointId: string;
  /**
   * Post the view a fresh worktree port through the usual `worktree-port`
   * delivery and receipt; its far end arrives through
   * {@link WorktreePortClientRelay.setRendererPort}.
   */
  deliver(): void;
  /** Close the view's worktree port, failing its pending requests. */
  close(): void;
  /**
   * The project's workspace host gave up: tell the view, as a local one is
   * told, so it shows the failure and offers the restart.
   */
  fatal(): void;
  /** The view is cached: it takes a fresh port when it is shown again, not before. */
  isCached?(): boolean;
}

/** Client side: one remote view's worktree port, relayed to its host. */
export class WorktreePortClientRelay {
  readonly endpointId: string;
  private readonly opts: WorktreePortClientRelayOptions;
  private port: PortLike | null = null;
  private session: LinkSession | null = null;
  private sessionCleanup: (() => void)[] = [];
  private disposed = false;
  /** What the host was last told, as the host bridge assumes at each session's start. */
  private hostSeesPort = true;
  private offWritable: (() => void) | null = null;
  private hostState: WorktreeHostState = "ready";
  /** The view lost or was refused a port while its workspace host was down, so it gets one when it is back. */
  private owesPort = false;

  constructor(options: WorktreePortClientRelayOptions) {
    this.opts = options;
    this.endpointId = options.endpointId;
  }

  get isAttached(): boolean {
    return this.session !== null;
  }

  /**
   * The host says the view's project is loaded for it again (a Retry, a host
   * re-spawned under it) and is about to ask for a fresh port: take it.
   */
  hostRecovered(): void {
    this.hostState = "ready";
    this.owesPort = false;
  }

  /**
   * The main-held end of the port the view was just given. False refuses it:
   * while the workspace host is down there is nothing behind a port, so a
   * reloaded or reactivated view waits for the one the recovery posts, and a
   * reloaded document is told of a give-up it never heard.
   */
  setRendererPort(port: PortLike): boolean {
    if (this.disposed) {
      port.close();
      return false;
    }
    if (this.hostState !== "ready") {
      this.owesPort = true;
      if (this.hostState === "fatal") this.opts.fatal();
      return false;
    }
    const previous = this.port;
    this.port = port;
    port.onMessage((message) => {
      if (this.port === port) this.onRendererMessage(message);
    });
    port.onClose(() => {
      if (this.port !== port) return;
      this.port = null;
      this.reportPort();
    });
    previous?.close();
    // Before the view holds its end, so the host resumes ahead of its first request.
    this.reportPort();
    return true;
  }

  attach(session: LinkSession): void {
    if (this.disposed || this.session === session) return;
    this.detach();
    this.session = session;
    this.sessionCleanup = [
      session.on(Lane.INTERACTIVE, InteractiveKind.WORKTREE_PORT, (body) => {
        if (body.endpointId !== this.endpointId) return;
        const hostState = HostStateSchema.safeParse(body.message);
        if (hostState.success) {
          this.onHostState(hostState.data.state);
          return;
        }
        if (!WorktreePortReplySchema.safeParse(body.message).success) return;
        safePost(this.port, body.message);
      }),
      session.onClose(() => {
        if (this.session === session) this.detach();
      }),
    ];
    this.hostSeesPort = true;
    // The host reports a down workspace host afresh on every session, and the
    // port delivered here is the fresh one a recovery would have owed.
    this.hostState = "ready";
    this.owesPort = false;
    this.opts.deliver();
    this.reportPort();
  }

  detach(): void {
    if (!this.session) return;
    this.session = null;
    for (const cleanup of this.sessionCleanup.splice(0)) cleanup();
    this.stopReportRetry();
    this.opts.close();
    // The view's port went with it; a late close event must not stand in for
    // the next session's delivery.
    const port = this.port;
    this.port = null;
    port?.close();
  }

  dispose(): void {
    if (this.disposed) return;
    this.detach();
    this.disposed = true;
    const port = this.port;
    this.port = null;
    port?.close();
  }

  private onHostState(state: WorktreeHostState): void {
    if (state === "ready") {
      // The host sends this only after telling this Shell the host went down,
      // so even a port the view holds (one a stale redeliver posted while the
      // host was failing) is refreshed: its ready handling is what refetches
      // the view's worktrees. A view cached meanwhile gets its port when it is
      // shown again.
      this.hostState = "ready";
      const owed = this.owesPort || this.port !== null;
      this.owesPort = false;
      if (owed && !this.opts.isCached?.()) this.opts.deliver();
      return;
    }
    this.hostState = state;
    // What a local view sees when its workspace host dies: its port closes,
    // failing pending requests and showing it reconnecting.
    const port = this.port;
    if (port) {
      this.owesPort = true;
      this.port = null;
      port.close();
      this.opts.close();
      this.reportPort();
    }
    if (state === "fatal") this.opts.fatal();
  }

  /** Tell the host whether the view holds a port, when that differs from what it was last told. */
  private reportPort(): void {
    const session = this.session;
    const open = this.port !== null;
    if (!session || this.hostSeesPort === open) {
      this.stopReportRetry();
      return;
    }
    if (postWorktree(session, this.endpointId, { type: "view-port", open })) {
      this.hostSeesPort = open;
      this.stopReportRetry();
    } else if (!this.offWritable && session.isOpen) {
      // A full lane refused it: a stranded resume would leave a live view
      // without events, so try again as the link drains.
      this.offWritable = session.onWritable(() => this.reportPort());
    }
  }

  private stopReportRetry(): void {
    this.offWritable?.();
    this.offWritable = null;
  }

  private onRendererMessage(raw: unknown): void {
    const parsed = WorktreePortRequestSchema.safeParse(raw);
    if (!parsed.success) return;
    if (postWorktree(this.session, this.endpointId, parsed.data)) {
      this.hostSeesPort = true;
    } else {
      safePost(this.port, { id: parsed.data.id, error: HOST_UNAVAILABLE });
    }
  }
}
