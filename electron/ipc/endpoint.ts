import type { IpcEnvelope } from "../../shared/types/ipc/errors.js";
import type { HostId, HostPlatform } from "../../shared/types/remoteHosts.js";

/**
 * The attached Shell a request or event belongs to. A local window's Shell is
 * the process itself; a remote Shell is one authenticated link session.
 */
export interface ClientRef {
  clientId: string;
  /** Machine name shown to people, e.g. "greg-mbp". */
  clientName: string;
  platform: HostPlatform | "win32";
  kind: "local" | "remote";
  /** A remote Shell's install, stable across its launches; absent from older Shells. */
  deviceId?: string;
}

/** The local Shell of this process. */
export const LOCAL_CLIENT_ID = "local";

/**
 * The endpoint id of a Canopy panel reading this machine from a view bound
 * elsewhere: a remote Shell's panel, or one of this Shell's remote-bound views
 * reading This Mac. Ordinary remote endpoints are namespaced by their session,
 * so none can take this form.
 */
export const CANOPY_VIEWER_ENDPOINT_PREFIX = "canopy-viewer:";

export function isCanopyViewerEndpointId(endpointId: string): boolean {
  return endpointId.startsWith(CANOPY_VIEWER_ENDPOINT_PREFIX);
}

/**
 * The lease standing of a device paired with a remote Shell, answering one of
 * this machine's agents through that Shell. Never registered or pushed to: it
 * is only ever asked whether it drives.
 */
export const DEVICE_ANSWER_ENDPOINT_PREFIX = "device-answer:";

export function isDeviceAnswerEndpointId(endpointId: string): boolean {
  return endpointId.startsWith(DEVICE_ANSWER_ENDPOINT_PREFIX);
}

/**
 * The caller a viewless action's host calls run as: this machine acting for
 * one project with no renderer behind it. Never registered.
 */
export const VIEWLESS_ENDPOINT_PREFIX = "viewless:";

export function isViewlessEndpointId(endpointId: string): boolean {
  return endpointId.startsWith(VIEWLESS_ENDPOINT_PREFIX);
}

/**
 * Whether `endpointId` is one of a link session's views. SessionHost names a
 * remote endpoint `remote:<sessionId>:<clientEndpointId>`; the session id is
 * the host's own, unlike the client id a HELLO merely claims.
 */
export function isSessionEndpoint(sessionId: string, endpointId: string): boolean {
  return endpointId.startsWith(`remote:${sessionId}:`);
}

/**
 * What a Host pushes to one endpoint. Terminal bytes do not travel as frames;
 * they ride the terminal stream bridge on the interactive lane. Requests that
 * need an answer go through {@link ClientEndpoint.request}.
 */
export type HostFrame = { type: "event"; channel: string; args: unknown[] };

/**
 * Endpoints that reach their renderers the same way (one remote Shell's link
 * session), so a push meant for every one of them is sent once and fanned out
 * on the far side rather than sent once per endpoint.
 */
export interface EndpointGroup {
  /** Push `frame` to every endpoint of the group, as if each had been sent it. */
  sendToAll(frame: HostFrame): void;
}

export interface EndpointRequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface Disposable {
  dispose(): void;
}

/** Why a host gave up a remote Shell's session for good, taking its endpoints with it. */
export type RemoteSessionExpiryCause =
  | "goodbye"
  | "protocol-error"
  | "grace-expired"
  | "session-cap"
  | "session-replaced"
  | "host-shutdown"
  | "host-disconnected";

/** Why a remote view's endpoint closed: the Shell closed it, or its session expired. */
export type RemoteEndpointCloseCause = "client-closed" | RemoteSessionExpiryCause;

/**
 * One renderer attached to this Host: a local project view (wrapping its real
 * `WebContents`) or a remote view (wrapping a link session). Registry,
 * broadcast helpers, port distribution, the worktree broker, MCP targeting and
 * plugin targeting address endpoints, never `WebContents`, so a remote view is
 * reachable wherever a local one is. Real Electron objects exist only inside
 * the local-view adapter.
 */
export interface ClientEndpoint {
  endpointId: string;
  clientId: string;
  projectId: string | null;
  kind: "local-view" | "remote-view";
  /**
   * Stable numeric handle for code that keys state per sender. A local view's
   * handle is its `WebContents` id (positive); a remote view's is negative and
   * never resolves through `webContents.fromId`.
   */
  handle: number;
  send(frame: HostFrame): void;
  /**
   * Server → client request answered by this endpoint's renderer (MCP action
   * dispatch, plugin prompts, consent). The endpoint owns correlation: it
   * validates that the answer came from this endpoint, rejects on timeout or
   * abort, and settles every pending request with a HOST_DISCONNECTED error
   * when it closes. Resolves to the renderer's unwrapped answer. A local view
   * answers through its existing request/response IPC channels; `method`
   * names the request kind (e.g. "mcp:dispatch-action").
   */
  request(method: string, payload: unknown, options?: EndpointRequestOptions): Promise<unknown>;
  onClose(cb: () => void): Disposable;
  isClosed(): boolean;
  /** A remote view's link session id, which the Shell logs too; absent for a local view. */
  readonly linkSessionId?: string;
  /** Why a remote view's endpoint closed, once it has; absent for a local view. */
  readonly closeCause?: RemoteEndpointCloseCause | null;
  /** Shared by every endpoint of a remote view's link session; absent for a local view. */
  readonly group?: EndpointGroup;
}

/**
 * What a host asks a remote view's Shell after reloading the view's project
 * (worktree Retry): post the view a fresh relayed worktree port, so its ready
 * handling refetches, and answer whether the renderer confirmed it.
 */
export const WORKTREE_PORT_REDELIVER_METHOD = "worktree:redeliver-port";

export function isRemoteEndpointHandle(handle: number): boolean {
  return handle < 0;
}

/**
 * The pin of a host's own assistant with no view (#13511): started from main,
 * or left behind by the view it ran through. No WebContents has this id, and
 * no endpoint registers it, so it never routes to a renderer.
 */
export const NO_VIEW_HANDLE = 0;

/** Host-side index of every attached endpoint, local and remote. */
export interface EndpointRegistry {
  add(endpoint: ClientEndpoint): void;
  remove(endpointId: string): void;
  get(endpointId: string): ClientEndpoint | undefined;
  getByHandle(handle: number): ClientEndpoint | undefined;
  /** Endpoints bound to a project, for project-scoped broadcasts. */
  getForProject(projectId: string): ClientEndpoint[];
  /** Remote endpoints only; local views are already reached through `WebContents`. */
  getRemote(): ClientEndpoint[];
  rebind(endpointId: string, projectId: string | null): void;
  onChange(cb: () => void): () => void;
}

/**
 * The per-request context a remote invocation is built with. A local
 * invocation still has the real `event`/`senderWindow`; a remote one has
 * neither, and Host code must use `endpoint` to reply or push.
 */
export interface EndpointInvocation {
  endpoint: ClientEndpoint;
  client: ClientRef;
}

export type InvokeListener<Ctx> = (ctx: Ctx, ...args: unknown[]) => unknown;
export type SendListener<Ctx> = (ctx: Ctx, ...args: unknown[]) => void;

/**
 * Client-side routing for a window attached to a remote host. Installed by the
 * remote-hosts module at startup (never imported by core IPC code, so Windows
 * builds carry none of it). The dispatcher consults it for every call from a
 * sender and, when the sender is remote-bound, forwards host channels, keeps
 * shell channels local, and hands hybrid channels to their split.
 */
export interface RemoteRouter {
  /** The host a sender's view is bound to, or null for local senders. */
  hostForSender(webContentsId: number): HostId | null;
  forwardInvoke(
    hostId: HostId,
    webContentsId: number,
    channel: string,
    args: unknown[]
  ): Promise<IpcEnvelope>;
  forwardSend(hostId: HostId, webContentsId: number, channel: string, args: unknown[]): void;
}

/**
 * A hybrid channel's split for a remote-bound sender. `local` runs the
 * channel's own handler in this process and `remote` forwards to the host,
 * each with the original args unless the split passes replacements (a setter
 * splits its payload: device fields stay local, host fields go remote). Both
 * resolve to unwrapped handler values and reject with the reconstructed error;
 * the split returns the merged unwrapped value and the dispatcher wraps it in
 * the envelope once.
 */
export type HybridSplit = (call: {
  hostId: HostId;
  webContentsId: number;
  args: unknown[];
  local: (args?: unknown[]) => Promise<unknown>;
  remote: (channel?: string, args?: unknown[]) => Promise<unknown>;
}) => Promise<unknown>;

/**
 * Transport-independent registry in front of every IPC handler. `ipcMain`
 * feeds it for local views and the link server feeds it for remote ones, so
 * a handler is written once and cannot tell which transport called it apart
 * from the endpoint on its context.
 */
export interface IpcDispatcher<Ctx> {
  registerInvoke(channel: string, listener: InvokeListener<Ctx>): () => void;
  registerSend(channel: string, listener: SendListener<Ctx>): () => void;
  hasInvoke(channel: string): boolean;
  /** Run a handler for a call that arrived over a link. Resolves to the IPC envelope. */
  invokeForEndpoint(
    invocation: EndpointInvocation,
    channel: string,
    args: unknown[]
  ): Promise<IpcEnvelope>;
  sendForEndpoint(invocation: EndpointInvocation, channel: string, args: unknown[]): void;
  setRemoteRouter(router: RemoteRouter | null): void;
  registerHybridSplit(channel: string, split: HybridSplit): () => void;
  /** Admit a hybrid channel for link calls (the host-side leg of a split); refused otherwise. */
  allowHybridOverLink(channel: string): () => void;
}
