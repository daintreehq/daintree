// IPC protocol for the plugin dev-mode hot-reload worker (#9304).
//
// A dev-symlinked plugin (one carrying a `.dev-marker` file, written by
// `daintree-plugin dev`) runs its code inside a `utilityProcess.fork` child
// instead of the in-process `import()` loader. This avoids the Node ESM
// module-cache leak (Vite issue #14438) — cache-busting query params leave
// module-scope state behind, so the only robust reload is to kill the whole
// worker and fork a fresh one on every `dist/index.js` rebuild.
//
// The worker can't hold the real `PluginHostApi` (the host's closures, Zod
// schemas, and service references all live in the main process), so the worker
// constructs a *proxy* host whose every call is relayed over the MessagePort to
// `PluginDevWorkerMainBridge`, which forwards to the real host returned by
// `PluginService.createHost`. Handlers the plugin registers (action handlers,
// IPC handlers) stay in the worker; main invokes them back over the same port.
//
// Every message is structured-clone-safe: no functions, no Zod instances, no
// class instances. Requests that expect a reply carry a `requestId`.

import type {
  PluginAccountRef,
  PluginActionContext,
  PluginIdentity,
  PluginIpcContext,
  PluginSettingsScope,
  PluginStorageScope,
  PluginQuickPickItem,
  PluginQuickPickOptions,
  PluginInputBoxOptions,
  PluginConfirmOptions,
  PluginProcessSpawnOptions,
  PluginDuplexProcessSpawnOptions,
  PluginPtyProcessSpawnOptions,
  PluginProcessMode,
  PluginPanelBadge,
  PluginToolbarButtonRuntimeState,
  PluginContextValue,
  PluginWorktreeCardStatus,
  PluginWorktreeReviewCheck,
  PluginTerminalStatus,
  PluginPanelActivity,
  PluginTaskProgress,
  PluginTaskResult,
  PluginTaskAbortCause,
  PluginTaskStartOptions,
  PanelMenuItemContribution,
  BuiltInPluginCapability,
  PluginActionResultSchema,
  PluginFsWriteOptions,
  PluginMcpCaller,
  PluginMcpJsonSchema,
  PluginMcpToolAnnotations,
  PluginSendToAgentOptions,
  PluginRunRecipeOptions,
  PluginTerminalReadScreenOptions,
  PluginAgentInputOptions,
  PluginAgentKeysInput,
  PluginFsReadFilesEncoding,
  PluginFsWalkOptions,
  PluginWorktreeSnapshot,
  PluginWorktreesChange,
  PluginWorktreeSetupStepContext,
  PluginFocusedPanel,
  PluginFocusedPanelObservation,
} from "./plugin.js";
import type { PluginServiceCaller } from "./pluginServices.js";
import type { CloudProviderMethod } from "./pluginCloudProvider.js";

/** Async host methods the worker proxy relays to main and awaits a reply for. */
export type PluginHostCallMethod =
  | "getActiveWorktree"
  | "getWorktrees"
  | "getWorktreesResult"
  | "getWorktreeStatus"
  | "getAgentState"
  | "sendToActiveAgent"
  | "agents.list"
  | "agents.listAll"
  | "agents.snapshot"
  | "agents.interrupt"
  | "agents.sendKeys"
  | "agents.submit"
  | "remoteHosts.list"
  | "terminals.readScreen"
  | "sendToAgent"
  | "runRecipe"
  | "showToast"
  | "notify"
  | "dispatch"
  | "reloadPanel"
  | "restartWorker"
  // A call, not a notify like the badges: main owns the per-plugin key cap,
  // and its rejection has to reach the plugin's `await` (#13506).
  | "setContext"
  | "setToolbarButtonState"
  // A call for the same reason: whether the worktree is one this plugin may
  // reach is main's answer, and its refusal has to reach the caller (#13704).
  | "setWorktreeCardStatus"
  | "setWorktreeReviewChecks"
  // Likewise: main decides whether the terminal is one the plugin may reach (#13802).
  | "setTerminalStatus"
  // Likewise: main decides whether the panel is one of this plugin's (#13820).
  | "setPanelActivity"
  | "actions.list"
  | "actions.get"
  | "settings.get"
  | "settings.set"
  | "settings.unset"
  | "settings.open"
  | "settings.missingRequired"
  | "account.getState"
  | "account.getAccessToken"
  | "storage.get"
  | "storage.set"
  | "storage.delete"
  | "db.resolve"
  | "db.authorizeWrite"
  | "db.prepareBackup"
  | "fs.readFile"
  | "fs.readFileBytes"
  | "fs.readFileWithRevision"
  | "fs.readFiles"
  | "fs.writeFile"
  | "fs.mkdir"
  | "fs.appendFile"
  | "fs.readdir"
  | "fs.walk"
  | "fs.stat"
  | "fs.watch"
  | "git.status"
  | "git.diff"
  | "git.add"
  | "git.commit"
  | "clipboard.writeText"
  | "clipboard.writeImage"
  | "clipboard.readText"
  | "system.openPath"
  | "system.showItemInFolder"
  | "system.openExternal"
  | "documents.renderPdf"
  | "artifacts.import"
  | "artifacts.download"
  | "artifacts.upload"
  | "artifacts.stat"
  | "artifacts.list"
  | "artifacts.release"
  | "showQuickPick"
  | "showInputBox"
  | "showConfirm"
  | "process.spawn"
  | "process.restart"
  // Plugin tasks (#13819). Starting and finishing answer the caller; progress
  // is a coalesced `tasks.report` notify below.
  | "tasks.start"
  | "tasks.finish"
  // Services between plugins (#14105). Both answer with a typed outcome; the
  // call's own deadline is main's, so the worker waits past it (see
  // pluginHostCallDeadline).
  | "services.call"
  | "services.status";

/** Fire-and-forget host methods (no reply needed). */
export type PluginHostNotifyMethod =
  | "registerAction"
  | "registerHandler"
  | "broadcastToRenderer"
  | "postToPanel"
  | "invalidateFileDecorations"
  | "setPanelBadge"
  | "setToolbarButtonBadge"
  | "setPanelMenuItems"
  | "registerFileDecorationProvider"
  | "unregisterFileDecorationProvider"
  | "registerWorktreeSetupStep"
  | "unregisterWorktreeSetupStep"
  | "registerSearchProvider"
  | "unregisterSearchProvider"
  | "registerContextProvider"
  | "unregisterContextProvider"
  | "registerService"
  | "unregisterService"
  | "registerWorktreeDeleteNotesProvider"
  | "unregisterWorktreeDeleteNotesProvider"
  | "registerCloudProvider"
  | "unregisterCloudProvider"
  | "mcp.registerTools"
  | "mcp.unregisterTools"
  | "logger.info"
  | "logger.warn"
  | "logger.error"
  | "process.kill"
  // Interactive-process input (#11300). Fire-and-forget like `process.kill`:
  // `write`/`resize` are void in the public handle contract, so there is no
  // reply for the worker to await.
  | "process.write"
  | "process.resize"
  // Task progress, the latest report per task over one coalescing window
  // (#13819). Void in the public handle contract, like `process.write`.
  | "tasks.report"
  // A push the worker refused before it crossed the port (over the size cap,
  // or not clonable), reported so main's metrics count it. Carries no payload.
  | "pushRejected";

/**
 * Event subscriptions the worker proxy can open against the host. The
 * `process-exit` / `process-crash` / `process-data` kinds wire a spawned
 * process's lifecycle and output callbacks back to the worker, keyed by the
 * handle id carried in `processId`. `panel-lifecycle` streams this plugin's
 * own panel transitions (#11301) — the host replays each live panel's current
 * phase at subscribe time. `system-wake` streams machine resume pulses
 * (#12175); nothing is replayed for it, since a pulse has no resting state.
 * `push-listeners-observe` streams whether any renderer in scope listens on
 * the push channel named by `key` — a boolean, the current value first, then
 * each change — backing the worker's synchronous `host.hasListeners`. It is an
 * internal observation: it does not count as a plugin event subscription, so it
 * never holds the worker against idle disposal. `push-listeners` streams the
 * same values for a plugin's own `host.onDidChangeListeners` and is a real event
 * subscription, holding the worker like any other.
 */
export type PluginWorkerSubscriptionKind =
  | "active-worktree"
  | "worktrees"
  | "settings"
  | "storage"
  | "account"
  | "agent-state"
  | "terminal-lifecycle"
  | "terminal-input"
  | "all-agents"
  | "focused-panel"
  | "project-presence"
  | "panel-lifecycle"
  | "system-wake"
  | "push-listeners"
  | "push-listeners-observe"
  | "process-exit"
  | "process-crash"
  | "process-data";

/**
 * Callback kinds main invokes back in the worker. `file-decoration-method`
 * round-trips a registered `FileDecorationProviderImpl` method (just
 * `provideDecorations`, which is async — see {@link RegisterFileDecorationProviderParams}).
 * `worktree-delete-notes` runs the bound `WorktreeDeleteNotesProviderImpl`'s
 * `provideNotes` for one worktree (#13805).
 * `mcp-tool` runs one tool of a roster bound through `host.mcp.registerTools`,
 * `worktree-setup-step` one handler bound through
 * `host.registerWorktreeSetupStep`, `search-provider` asks a quick switcher
 * provider bound through `host.registerSearchProvider`, and
 * `context-provider-method` asks a `host.registerContextProvider` impl to
 * search or resolve (#13795), `service-method` runs one method of a
 * service bound through `host.registerService` for another plugin's call
 * (#14105), and `cloud-provider-method` one call of a cloud provider bound
 * through `host.registerCloudProvider` (#17351); they are the kinds main can
 * cancel (`invoke-cancel`), each handing the plugin a signal.
 * `command` is the odd one out: nothing is registered ahead of it. The handler
 * module for a manifest-declared command is imported by the worker on first
 * dispatch, from the absolute path main resolved (#12274), so there is no
 * worker-side registry to look the target up in.
 * Forge providers are deliberately absent: `ForgeProviderImpl` has required
 * SYNCHRONOUS methods (`parseRemote`, the URL builders, `classifyPushError`)
 * the host calls and consumes synchronously, which can't cross this async port.
 */
export type PluginWorkerInvokeKind =
  | "action"
  | "command"
  | "handler"
  | "file-decoration-method"
  | "mcp-tool"
  | "worktree-setup-step"
  | "search-provider"
  | "context-provider-method"
  | "service-method"
  | "worktree-delete-notes"
  | "cloud-provider-method";

/** Messages sent main → worker. */
export type PluginHostToWorkerMessage =
  /**
   * Kick off: import the plugin bundle at `bundleUrl` and call `activate(proxy)`.
   * `bundleUrl` is absent for a commands-only plugin — one with no `main`, whose
   * only executable code is its manifest commands' handler modules (#12274).
   * That worker boots the harness and reports `activated` without importing
   * anything; the handler modules are imported on first dispatch instead.
   */
  | {
      type: "start";
      bundleUrl?: string;
      pluginId: string;
      /**
       * The plugin's identity as the main-process host knows it. Sent rather
       * than re-derived worker-side because `projectRoot` lives on the host's
       * binding and cannot be recovered from the instance key alone.
       */
      identity: PluginIdentity;
    }
  /** Graceful shutdown request — worker runs the plugin's cleanup then exits. */
  | { type: "dispose" }
  /** Reply to a worker `host-call`. */
  | { type: "host-result"; requestId: string; ok: true; result: unknown }
  | {
      type: "host-result";
      requestId: string;
      ok: false;
      error: string;
      /**
       * The host error's own primitive fields (`code`, `currentRevision`, …).
       * An `Error` loses everything but its message crossing the port, and a
       * caller branching on `err.code` — a `REVISION_MISMATCH` retry — needs
       * the same object in the worker that it would get in process.
       */
      errorFields?: Record<string, string | number | boolean>;
    }
  /**
   * Invoke a worker-held callback (action or IPC handler) and await its result
   * via a matching `invoke-result` from the worker.
   */
  | {
      type: "invoke";
      requestId: string;
      kind: "action";
      namespacedId: string;
      args: unknown;
      /** The host-built dispatch context (#16751); the worker re-freezes it. */
      context: PluginActionContext;
    }
  /**
   * Import (once, lazily) a manifest-declared command's handler module and call
   * its default export (#12274). `resolvedPath` is the absolute path main
   * already probed and containment-checked in `resolveCommandHandlerPath` — the
   * worker never derives it, so the two sides can't disagree about which file a
   * command maps to.
   */
  | {
      type: "invoke";
      requestId: string;
      kind: "command";
      namespacedId: string;
      resolvedPath: string;
      args: unknown;
      /** The host-built dispatch context (#16751); the worker re-freezes it. */
      context: PluginActionContext;
    }
  | {
      type: "invoke";
      requestId: string;
      kind: "handler";
      channel: string;
      ctx: PluginIpcContext;
      args: unknown[];
    }
  | {
      type: "invoke";
      requestId: string;
      kind: "file-decoration-method";
      providerId: string;
      method: string;
      args: unknown[];
    }
  /** Ask the bound worktree delete notes provider about one worktree (#13805). */
  | {
      type: "invoke";
      requestId: string;
      kind: "worktree-delete-notes";
      providerId: string;
      worktree: PluginWorktreeSnapshot;
    }
  /**
   * Ask a registered context provider to search (the user's text after its
   * prefix) or resolve (one item id). Cancellable like `mcp-tool`: the worker
   * hands the plugin a signal that a matching `invoke-cancel` aborts.
   */
  | {
      type: "invoke";
      requestId: string;
      kind: "context-provider-method";
      providerId: string;
      method: "search" | "resolve";
      args: [string];
    }
  /**
   * Run one method of a service the worker bound through `host.registerService`
   * for another plugin's `host.services.call` (#14105). `caller` is the host's
   * record of who called. Cancellable like `context-provider-method`.
   */
  | {
      type: "invoke";
      requestId: string;
      kind: "service-method";
      serviceName: string;
      method: string;
      args: unknown;
      caller: PluginServiceCaller;
    }
  /**
   * One call of a cloud provider the worker bound (#17351). `args` are the
   * method's arguments without its signal (the credentials' `signal`, or
   * `checkCredentials`' last argument); the worker builds that signal itself,
   * and `invoke-cancel` aborts it. The result is the answer envelope as one
   * JSON string (`encodeCloudProviderAnswer`), so the provider's own failure
   * keeps its code across the port.
   */
  | {
      type: "invoke";
      requestId: string;
      kind: "cloud-provider-method";
      providerId: string;
      method: CloudProviderMethod;
      args: unknown[];
    }
  /**
   * Run one tool of an `agentMcp` roster the worker registered. `caller` is the
   * host's provenance for the call, copied field by field on the main side so
   * nothing beyond the public descriptor crosses the port.
   */
  | {
      type: "invoke";
      requestId: string;
      kind: "mcp-tool";
      endpointId: string;
      toolName: string;
      args: Record<string, unknown>;
      caller: PluginMcpCaller;
    }
  /**
   * Run the worktree setup step handler the worker bound for `stepId`. The
   * worker builds the handler's `signal` itself; `invoke-cancel` aborts it.
   */
  | {
      type: "invoke";
      requestId: string;
      kind: "worktree-setup-step";
      stepId: string;
      context: WorktreeSetupStepWireContext;
    }
  /**
   * Ask a runtime search provider the worker registered (#13792). The worker
   * hands the provider an `AbortSignal` that a matching `invoke-cancel` aborts.
   */
  | {
      type: "invoke";
      requestId: string;
      kind: "search-provider";
      providerId: string;
      query: string;
      context: { mode: "scoped" | "blended"; limit: number };
    }
  /**
   * Abort an in-flight `mcp-tool`, `worktree-setup-step`, `search-provider`,
   * `context-provider-method` or `service-method` invoke — the main-side counterpart of the
   * worker's `host-cancel`, since an `AbortSignal` cannot cross the port. Main
   * has already settled the caller by the time this is sent, so any
   * `invoke-result` that follows for this id is dropped.
   */
  | { type: "invoke-cancel"; requestId: string }
  /** Deliver a subscription event to a worker-held callback (fire-and-forget). */
  | { type: "subscription-event"; subscriptionId: string; payload: unknown }
  /**
   * Async outcome of a fire-and-forget registration (`registerAction` /
   * `registerHandler`). Lets the worker surface a registration that the real
   * host rejected — the proxy call already returned synchronously, so this is
   * the only channel for a deep-validation failure.
   */
  | { type: "register-error"; registrationKey: string; error: string };

/**
 * Empirical permission-model self-check the worker reports at boot (spike
 * #10890). `present` is `true` when Node's permission model is actually active
 * in the worker (`process.permission` exists). It lets the host record whether
 * Electron honored the `--permission` `execArgv` flags — expected `false` on
 * Electron 42, whose utility-process bootstrap does not run Node's permission
 * CLI parsing. Optional so older workers (no self-check) stay protocol-compatible.
 */
export interface PluginWorkerPermissionStatus {
  present: boolean;
}

/** Messages sent worker → main. */
export type PluginWorkerToHostMessage =
  /** Worker booted, parent-port listener attached, ready for `start`. */
  | { type: "ready"; permission?: PluginWorkerPermissionStatus }
  /** `activate(proxy)` resolved. `hasCleanup` records whether it returned a disposer. */
  | { type: "activated"; hasCleanup: boolean }
  /** `activate(proxy)` threw or rejected. */
  | { type: "activate-error"; error: string; stack?: string }
  /** Bootstrap / uncaught error before or after activation. */
  | { type: "error"; error: string }
  /** Async host method call expecting a `host-result`. */
  | {
      type: "host-call";
      requestId: string;
      method: PluginHostCallMethod;
      params: unknown;
      /**
       * The `invoke` requestId whose handler made this call, when it made it
       * while handling one. Main uses it to answer the prompt or clipboard
       * call for that invocation's caller.
       */
      invocationId?: string;
    }
  /**
   * Cancel an in-flight `host-call`. The proxy posts this when the caller's
   * `AbortSignal` fires — the signal itself isn't structured-clone-safe, so the
   * `requestId` is the cancellation handle. The bridge aborts the matching
   * in-flight host call; a no-op if it already settled.
   */
  | { type: "host-cancel"; requestId: string }
  /** Fire-and-forget host method call. `registrationKey` correlates `register-error`. */
  | {
      type: "host-notify";
      method: PluginHostNotifyMethod;
      params: unknown;
      registrationKey?: string;
      /**
       * The `invoke` requestId whose handler sent this, as for `host-call`, so
       * a process write made while handling a view's call is held to that
       * view's drive lease rather than passing as background work.
       */
      invocationId?: string;
    }
  /** Open an event subscription against the host. */
  | {
      type: "subscribe";
      subscriptionId: string;
      kind: PluginWorkerSubscriptionKind;
      key?: string;
      scope?: PluginSettingsScope | PluginStorageScope;
      /**
       * Coalescing window for the `worktrees`, `active-worktree` and
       * `agent-state` subscriptions, applied host-side. Absent means the
       * host's default window, exactly as for an in-process plugin; ignored
       * for other kinds. Mirrors `PluginHostSubscriptionOptions.debounceMs`.
       */
      debounceMs?: number;
      /** Handle id for `process-exit` / `process-crash` / `process-data` subscriptions. */
      processId?: string;
      /** The project an `account` subscription's binding is read for; its `key` names the connection. */
      projectId?: string;
    }
  /** Close a previously opened subscription. */
  | { type: "unsubscribe"; subscriptionId: string }
  /** Reply to a main `invoke`. */
  | { type: "invoke-result"; requestId: string; ok: true; result: unknown }
  | { type: "invoke-result"; requestId: string; ok: false; error: string };

/** Params for `registerAction` (`host-notify`). Mirrors `PluginActionContribution`. */
export interface RegisterActionParams {
  descriptor: {
    id: string;
    title: string;
    description: string;
    category: string;
    kind: "command" | "query";
    danger: "safe" | "confirm";
    keywords?: string[];
    when?: string;
    enablement?: string;
    inputSchema?: Record<string, unknown>;
    /** Crosses explicitly, like `requires`; main compiles and enforces it. */
    resultSchema?: PluginActionResultSchema;
    /**
     * Per-action capability intent (#11299). Must cross the port explicitly:
     * the bridge reconstructs the descriptor field by field, so an omitted
     * field is silently dropped rather than failing to compile. Dropping it
     * would send a dev plugin's one-click action back to whole-manifest
     * elevation — the exact bug this field exists to fix, visible only in the
     * dev loop.
     */
    requires?: readonly BuiltInPluginCapability[];
  };
}

/**
 * Params for `registerHandler` (`host-notify`). The Zod schema can't cross the
 * port, so only the declared `requires` capabilities travel — the bridge
 * registers an untyped wrapper and the worker keeps the schema for local
 * `safeParse` validation. `hasSchema` distinguishes the typed overload (so the
 * bridge can fail-closed on the capability gate) from the legacy untyped one.
 */
export interface RegisterHandlerParams {
  channel: string;
  hasSchema: boolean;
  requires?: string[];
  /** The plugin's `options.timeoutMs`, forwarded verbatim; main validates it. */
  timeoutMs?: number;
}

/** Params for `broadcastToRenderer` (`host-notify`). */
export interface BroadcastToRendererParams {
  channel: string;
  payload: unknown;
}

/**
 * Params for `postToPanel` (`host-notify`) — the post-activation-safe sibling
 * of `broadcastToRenderer`. Relayed off the activation-window guard so it stays
 * callable from worker timers and subscription callbacks. `panelId` carries the
 * per-instance target (#10618): a non-empty string targets one panel instance,
 * `null`/absent broadcasts. Forwarded verbatim — the main-side host resolves the
 * routing and wraps the renderer envelope.
 */
export interface PostToPanelParams {
  channel: string;
  payload: unknown;
  panelId?: string | null;
}

/** Params for `invalidateFileDecorations` (`host-notify`). */
export interface InvalidateFileDecorationsParams {
  scope: string;
  paths?: string[];
}

/** Params for `setPanelBadge` (`host-notify`). `null` clears the badge. */
export interface SetPanelBadgeParams {
  panelId: string;
  badge: PluginPanelBadge | null;
}

/** Params for `setToolbarButtonBadge` (`host-notify`). `null` clears the badge. */
export interface SetToolbarButtonBadgeParams {
  buttonId: string;
  badge: PluginPanelBadge | null;
}

/** Params for `setToolbarButtonState` (`host-call`). `null` clears the state. */
export interface SetToolbarButtonStateParams {
  buttonId: string;
  state: PluginToolbarButtonRuntimeState | null;
}

/** Params for `setContext` (`host-call`). `null` clears the key. */
export interface SetContextParams {
  key: string;
  value: PluginContextValue | null;
}

/** Params for `setWorktreeCardStatus` (`host-call`). `null` clears the status. */
export interface SetWorktreeCardStatusParams {
  worktreeId: string;
  status: PluginWorktreeCardStatus | null;
}

/** Params for `setWorktreeReviewChecks` (`host-call`). `null` clears the list. */
export interface SetWorktreeReviewChecksParams {
  worktreeId: string;
  checks: readonly PluginWorktreeReviewCheck[] | null;
}

/** Params for `setTerminalStatus` (`host-call`). `null` clears the status. */
export interface SetTerminalStatusParams {
  terminalId: string;
  status: PluginTerminalStatus | null;
}

/** Params for `setPanelActivity` (`host-call`). `null` clears the report. */
export interface SetPanelActivityParams {
  panelId: string;
  activity: PluginPanelActivity | null;
}

/** Params for `setPanelMenuItems` (`host-notify`). `null` clears the list. */
export interface SetPanelMenuItemsParams {
  panelId: string;
  items: readonly PanelMenuItemContribution[] | null;
}

/**
 * Params for `registerFileDecorationProvider` (`host-notify`). Only the
 * structured-clone-safe descriptor fields travel; the `provideDecorations` impl
 * stays in the worker and main invokes it back via a `file-decoration-method`
 * `invoke` (mirrors the `registerAction` handler round-trip).
 */
export interface RegisterFileDecorationProviderParams {
  descriptor: {
    id: string;
    scopes?: string[];
  };
}

/** Params for `unregisterFileDecorationProvider` (`host-notify`). */
export interface UnregisterFileDecorationProviderParams {
  providerId: string;
}

/**
 * Params for `registerWorktreeSetupStep` and `unregisterWorktreeSetupStep`
 * (`host-notify`). The handler stays in the worker; main runs it through a
 * `worktree-setup-step` invoke.
 */
export interface WorktreeSetupStepRegistrationParams {
  stepId: string;
}

/** A {@link PluginWorktreeSetupStepContext} without its signal, which cannot cross the port. */
export type WorktreeSetupStepWireContext = Omit<PluginWorktreeSetupStepContext, "signal">;

/**
 * Params for `registerSearchProvider` and `unregisterSearchProvider`
 * (`host-notify`). Only the id travels; the provider function stays in the
 * worker and main asks it through a `search-provider` invoke.
 */
export interface SearchProviderRegistrationParams {
  providerId: string;
}

/**
 * Params for `registerContextProvider` (`host-notify`, #13795). Only the
 * descriptor travels; `search` and `resolve` stay in the worker and main asks
 * them through a `context-provider-method` invoke.
 */
export interface RegisterContextProviderParams {
  descriptor: { id: string };
}

/** Params for `unregisterContextProvider` (`host-notify`). */
export interface UnregisterContextProviderParams {
  providerId: string;
}

/**
 * Params for `registerService` (`host-notify`, #14105). Only the name and the
 * method names travel; the handlers stay in the worker and main runs them
 * through a `service-method` invoke.
 */
export interface RegisterServiceParams {
  name: string;
  methods: string[];
}

/** Params for `unregisterService` (`host-notify`). */
export interface UnregisterServiceParams {
  name: string;
}

/** Params for `services.call` (`host-call`). The signal travels as `host-cancel`. */
export interface ServicesCallParams {
  name: string;
  method: string;
  args: unknown;
  timeoutMs?: number;
}

/** Params for `services.status` (`host-call`). */
export interface ServicesStatusParams {
  name: string;
}

/**
 * Params for `registerWorktreeDeleteNotesProvider` (`host-notify`, #13805). The
 * `provideNotes` impl stays in the worker; main asks it through a
 * `worktree-delete-notes` invoke.
 */
export interface RegisterWorktreeDeleteNotesProviderParams {
  descriptor: { id: string };
}

/** Params for `unregisterWorktreeDeleteNotesProvider` (`host-notify`). */
export interface UnregisterWorktreeDeleteNotesProviderParams {
  providerId: string;
}

/**
 * Params for `registerCloudProvider` (`host-notify`, #17351). Only the
 * manifest id and the names of the methods the impl has travel; the impl stays
 * in the worker and main calls it through a `cloud-provider-method` invoke.
 */
export interface RegisterCloudProviderParams {
  descriptor: { id: string; methods: string[] };
}

/** Params for `unregisterCloudProvider` (`host-notify`). */
export interface UnregisterCloudProviderParams {
  providerId: string;
}

/**
 * Params for `mcp.registerTools` (`host-notify`). Only what an agent is shown
 * travels; each tool's `execute` stays in the worker and main runs it through an
 * `mcp-tool` invoke. The host re-validates the whole roster — the worker is the
 * untrusted side of this port.
 */
export interface RegisterMcpToolsParams {
  endpointId: string;
  tools: Record<
    string,
    {
      description: string;
      inputSchema: PluginMcpJsonSchema;
      outputSchema?: PluginMcpJsonSchema;
      annotations?: PluginMcpToolAnnotations;
      group?: string;
    }
  >;
}

/** Params for `mcp.unregisterTools` (`host-notify`). */
export interface UnregisterMcpToolsParams {
  endpointId: string;
}

/** Params for a `logger.*` call (`host-notify`). */
export interface LoggerParams {
  message: string;
  fields?: Record<string, unknown>;
}

/** Params for `settings.get` (`host-call`). */
export interface SettingsGetParams {
  key: string;
  /**
   * Omitted (`undefined`) when the plugin passed no scope, so the host resolves
   * the key's manifest-declared scope on read (#10586) rather than a defaulted
   * "user" that a project-scoped key would reject.
   */
  scope?: PluginSettingsScope;
}

/** Params for `settings.set` (`host-call`). */
export interface SettingsSetParams {
  key: string;
  value: unknown;
  scope: PluginSettingsScope;
}

/** Params for `settings.unset` (`host-call`). Omitted `scope` targets the key's declared scope. */
export interface SettingsUnsetParams {
  key: string;
  scope?: PluginSettingsScope;
}

/** Params for `settings.open` (`host-call`). `key` omitted opens the plugin's settings home. */
export interface SettingsOpenParams {
  key?: string;
}

/** Params for `account.getState` / `account.getAccessToken` (`host-call`). Omitted means no ref. */
export interface AccountCallParams {
  ref?: PluginAccountRef;
}

/** Params for `storage.get` (`host-call`). */
export interface StorageGetParams {
  key: string;
  scope: PluginStorageScope;
}

/** Params for `storage.set` (`host-call`). */
export interface StorageSetParams {
  key: string;
  value: unknown;
  scope: PluginStorageScope;
}

/** Params for `storage.delete` (`host-call`). */
export interface StorageDeleteParams {
  key: string;
  scope: PluginStorageScope;
}

/** Params for `showToast` (`host-call`). */
export interface ShowToastParams {
  message: string;
  type?: string;
  durationMs?: number;
}

/**
 * Params for `notify` (`host-call`, #13505): the options object as the plugin
 * wrote it, relayed whole so the host's strict schema sees any unknown key.
 */
export interface NotifyParams {
  options: unknown;
}

/** Params for `reloadPanel` (`host-call`, #12610). */
export interface ReloadPanelParams {
  panelId: string;
}

/** Params for `dispatch` (`host-call`). */
export interface DispatchParams {
  actionId: string;
  args?: unknown;
  /** Relayed as-is; the real host validates and authorizes it (#13119). */
  options?: unknown;
}

/**
 * Params for `actions.get` (`host-call`, #10561). `actions.list` takes no
 * params. `actions.canDispatch` is derived worker-side from `actions.get`, so it
 * has no dedicated host-call method.
 */
export interface ActionsGetParams {
  actionId: string;
}

/** Params for `sendToActiveAgent` (`host-call`). */
export interface SendToActiveAgentParams {
  text: string;
  options?: { submit?: boolean };
}

/** Params for `agents.interrupt` (`host-call`). */
export interface AgentsInterruptParams {
  terminalId: string;
  options?: PluginAgentInputOptions;
}

/** Params for `agents.sendKeys` (`host-call`). */
export interface AgentsSendKeysParams {
  terminalId: string;
  input: PluginAgentKeysInput;
  options?: PluginAgentInputOptions;
}

/** Params for `agents.submit` (`host-call`). */
export interface AgentsSubmitParams {
  terminalId: string;
  text: string;
  options?: PluginAgentInputOptions;
}

/** Params for `terminals.readScreen` (`host-call`). */
export interface TerminalsReadScreenParams {
  terminalId: string;
  options?: PluginTerminalReadScreenOptions;
}

/** Params for `sendToAgent` (`host-call`). `agents.list` takes none. */
export interface SendToAgentParams {
  text: string;
  options?: PluginSendToAgentOptions;
}

/** Params for `runRecipe` (`host-call`). */
export interface RunRecipeParams {
  recipeId: string;
  options?: PluginRunRecipeOptions;
}

/** Params for `showQuickPick` (`host-call`). */
export interface ShowQuickPickParams {
  items: PluginQuickPickItem[];
  options?: PluginQuickPickOptions;
  whenNoFrontend?: "fail" | "queue";
}

/** Params for `showInputBox` (`host-call`). */
export interface ShowInputBoxParams {
  options?: PluginInputBoxOptions;
  whenNoFrontend?: "fail" | "queue";
}

/** Params for `showConfirm` (`host-call`). */
export interface ShowConfirmParams {
  options: PluginConfirmOptions;
  whenNoFrontend?: "fail" | "queue";
}

/**
 * Params for `fs.readFile` / `fs.readFileBytes` / `fs.readFileWithRevision` /
 * `fs.readdir` / `fs.stat` / `fs.mkdir` (`host-call`).
 */
export interface FsPathParams {
  path: string;
  /**
   * `fs.readdir` only — request the host's full listing (size, mtime, symlink
   * classification, collated order) rather than a bare `readdir`. Absent means
   * the cheap read, so an existing worker build keeps its current behaviour.
   */
  detail?: boolean;
}

/** Params for `fs.readFiles` (`host-call`); options are forwarded as given. */
export interface FsReadFilesParams {
  paths: readonly string[];
  encoding?: PluginFsReadFilesEncoding;
  maxBytesPerFile?: number;
}

/** Params for `fs.walk` (`host-call`); options are forwarded as given, minus the signal. */
export interface FsWalkParams {
  root: string;
  options?: Omit<PluginFsWalkOptions, "signal">;
}

/**
 * Payload of a `worktrees` `subscription-event`: the list and the change set
 * main computed against the previous delivery on this subscription.
 */
export interface PluginWorkerWorktreesEvent {
  snapshots: PluginWorktreeSnapshot[];
  change: PluginWorktreesChange;
}

/** Payload of a `focused-panel` `subscription-event`: both callback arguments. */
export interface PluginWorkerFocusedPanelEvent {
  focus: PluginFocusedPanel;
  observation: PluginFocusedPanelObservation;
}

/** Params for `fs.writeFile` (`host-call`). */
export interface FsWriteFileParams {
  path: string;
  contents: string;
  /** Absent is the same write as `{}` (#12618); forwarded exactly as sent. */
  options?: PluginFsWriteOptions;
}

/** Params for `fs.appendFile` (`host-call`). */
export interface FsAppendFileParams {
  path: string;
  contents: string;
}

/** Params for `git.status` / `git.diff` / `git.add` / `git.commit` (`host-call`). */
export interface GitOpParams {
  worktreePath: string;
  filePath?: string;
  paths?: string[];
  message?: string;
}

/** Params for `clipboard.writeText` (`host-call`). `clipboard.readText` takes no params. */
export interface ClipboardWriteTextParams {
  text: string;
}

/**
 * Params for `clipboard.writeImage` (`host-call`). The bytes ride the port as a
 * `Uint8Array`; structured clone preserves the typed array, so the bridge hands
 * the host the same view the plugin passed. The host re-checks the size cap on
 * its side — the worker is the untrusted party here.
 */
export interface ClipboardWriteImageParams {
  pngData: Uint8Array;
}

/** Params for `system.openPath` / `system.showItemInFolder` (`host-call`). */
export interface SystemPathParams {
  targetPath: string;
}

/** Params for `system.openExternal` (`host-call`). */
export interface SystemOpenExternalParams {
  url: string;
}

/**
 * Params for `documents.renderPdf` (`host-call`). The options are forwarded
 * untouched: the host is the one that validates them, since the worker is the
 * untrusted side.
 */
export interface DocumentsRenderPdfParams {
  options: unknown;
}

/**
 * Params for the creating `artifacts.*` calls (`host-call`). Arguments travel
 * as sent, minus what can't be cloned: the signal rides the call's own
 * `host-cancel`, and `onProgress` becomes `progressSubscriptionId`, whose
 * `subscription-event`s carry `PluginArtifactProgress` values.
 */
export interface ArtifactsTransferParams {
  /** `import`'s source, `download`'s and `upload`'s request. */
  target: unknown;
  /** `upload`'s artifact id. */
  artifactId?: unknown;
  options: unknown;
  progressSubscriptionId?: string;
}

/** Params for `artifacts.stat` / `artifacts.release` (`host-call`). */
export interface ArtifactsIdParams {
  artifactId: unknown;
}

/** Params for `artifacts.list` (`host-call`). */
export interface ArtifactsListParams {
  options: unknown;
}

/** Params for `process.spawn` (`host-call`). */
export interface ProcessSpawnParams {
  command: string;
  options?:
    | PluginProcessSpawnOptions
    | PluginDuplexProcessSpawnOptions
    | PluginPtyProcessSpawnOptions;
}

/**
 * Result of `process.spawn` (`host-call`). The host-assigned handle id the
 * worker proxy uses to address `process.kill` / `process.restart` / `process.write`
 * / `process.resize` and to open the `process-exit` / `process-crash` /
 * `process-data` subscriptions.
 *
 * `mode` is authoritative, not an echo of what the worker asked for: the proxy
 * builds each handle shape from what the host actually allocated — `write()`
 * only for a writable backend (duplex stdin or a PTY), `resize()` only for a
 * real PTY — so a plugin can never be handed an operation that goes nowhere.
 */
export interface ProcessSpawnResult {
  id: string;
  mode: PluginProcessMode;
}

/**
 * Params for `tasks.start` (`host-call`). The user's Cancel arrives as a
 * `subscription-event` keyed by `subscriptionId`, which the worker registers
 * before the call so a cancel can't race ahead of it.
 */
export interface TaskStartParams {
  subscriptionId: string;
  options: PluginTaskStartOptions;
}

/**
 * The `subscription-event` payload that aborts a worker-side task signal:
 * whether the user cancelled or the host interrupted.
 */
export interface TaskAbortEvent {
  cause: PluginTaskAbortCause;
}

/** Result of `tasks.start` (`host-call`): the host-assigned task id. */
export interface TaskStartResult {
  id: string;
  /** The plugin had unloaded: the worker hands back an inert handle. */
  inert?: true;
}

/** Params for `tasks.report` (`host-notify`): one coalescing window's latest report per task. */
export interface TaskReportParams {
  reports: Array<{ taskId: string; progress: PluginTaskProgress }>;
}

/** Params for `tasks.finish` (`host-call`). */
export interface TaskFinishParams {
  taskId: string;
  result: PluginTaskResult;
}

/** Params for `process.kill` (`host-notify`) and `process.restart` (`host-call`). */
export interface ProcessHandleRefParams {
  processId: string;
}

/** Params for `process.write` (`host-notify`) — writable (duplex/PTY) processes only. */
export interface ProcessWriteParams {
  processId: string;
  data: string;
}

/** Params for `process.resize` (`host-notify`) — PTY processes only. */
export interface ProcessResizeParams {
  processId: string;
  cols: number;
  rows: number;
}

/**
 * Params for `fs.watch` (`host-call`). The call both establishes the watcher —
 * rejecting on a missing capability / out-of-scope path so the in-process
 * `watch` rejection contract is preserved — and opens the subscription whose
 * change events arrive as `subscription-event`s keyed by `subscriptionId`.
 */
export interface FsWatchParams {
  subscriptionId: string;
  paths: string[];
  /** Absent means a plain, non-recursive watch, so older worker builds keep their behaviour. */
  recursive?: boolean;
  /** Applied in main, so a coalesced burst crosses the port as one event. */
  debounceMs?: number;
  /** Absent means a missing path rejects the watch, as before. */
  allowMissing?: boolean;
}

/**
 * Env var name set on the forked worker so the worker module can assert it is
 * running in the intended utility-process kind (mirrors the
 * `DAINTREE_UTILITY_PROCESS_KIND` convention used by the other hosts).
 */
export const PLUGIN_DEV_WORKER_KIND = "plugin-dev-worker";

/**
 * Sibling of {@link PLUGIN_DEV_WORKER_KIND} for production plugins. They run in
 * the same `utilityProcess.fork` worker but without the dev hot-reload file
 * watcher; the distinct kind keeps the two apart in process-monitor logs.
 */
export const PLUGIN_PROD_WORKER_KIND = "plugin-prod-worker";
