import os from "node:os";
import path from "node:path";
import { app } from "electron";
import { BUILD_COMMIT } from "../buildGate.js";
import {
  getFleetSnapshotService,
  getProjectStatsService,
} from "../../ipc/handlers/projectCrud/index.js";
import {
  createDriveLeaseGate,
  getDriveLeaseService,
} from "../../services/DriveLeaseService.js";
import { createLeaseTargetResolvers } from "../../services/driveLeaseTargetResolvers.js";
import { getIpcDispatcher } from "../../ipc/dispatcher.js";
import { getEndpointRegistry } from "../../ipc/endpointRegistry.js";
import {
  notifyMcpDriveTargetChange,
  onMcpDriveTargetChange,
  setMcpDriveTargetResolver,
} from "../../services/mcp-server/driveTarget.js";
import { relayWriteStandingNow } from "../../services/mcp-server/relayWriteRule.js";
import type { AttachedClientInfo } from "../../../shared/types/ipc/hostMode.js";
import {
  attachHostFiles,
  installHostFileService,
} from "../files/hostInstall.js";
import {
  attachHostUploads,
  installHostUploadService,
} from "../files/uploadHostInstall.js";
import { getLocalHandshakeInfo } from "../handshakeInfo.js";
import {
  admitHybridHostLegs,
  installNotificationPolicyHost,
} from "../hybrid/index.js";
import { Lane } from "../link/frames.js";
import { ControlKind, type LinkClientInfo } from "../link/messages.js";
import type { LinkSession } from "../link/session.js";
import {
  attachHostPluginAssets,
  installPluginHost,
} from "../plugins/install.js";
import { installGitHubHostRelay } from "../forge/githubHostRelay.js";
import { installPluginParityHost } from "../plugins/parity/install.js";
import { installSettingsCopyHost } from "../settingsCopy/install.js";
import { installSettingsControlHost } from "../settingsControl/install.js";
import { installMcpServerEnableHost } from "./mcpServerEnableHost.js";
import { installHostPortService } from "../ports/hostPorts.js";
import { installHostAgentForwarding } from "../agentForwarding/hostForwarder.js";
import { installProjectsHost } from "../projects/hostInstall.js";
import { getRemoteService, registerRemoteService } from "../runtime.js";
import {
  attachTerminalBridge,
  detachTerminalBridge,
  disposeAllTerminalBridges,
} from "../terminal/hostAttach.js";
import {
  attachWorktreePortBridge,
  detachWorktreePortBridge,
} from "../worktreePort/attach.js";
import { HostServer } from "./HostServer.js";
import { getHostPreviousEnd } from "../../services/hostPreviousEnd.js";
import { hostLaunchCommand, hostLocation } from "./hostLocation.js";
import type { HostSocketLocation } from "./hostSocketPath.js";
import { initRemoteHostsHost } from "./initHost.js";
import { installHostIdle } from "./hostIdle.js";
import { installMachineKeeperHost } from "./machineKeeperHost.js";
import {
  installHostMetricsHost,
  installLinkActivityHost,
  installProcessInventoryHost,
} from "../metrics/hostMetricsHost.js";
import { composeLinkActivity } from "./linkActivity.js";
import { installCanopyHost } from "../canopy/hostInstall.js";
import { installDeviceAnswerHost } from "../deviceAnswer/hostInstall.js";
import { installDecisionsHost } from "../decisions/hostInstall.js";
import { installVoicePaneHost } from "../voice/hostInstall.js";
import { installAssistantSenderHost } from "../assistant/hostSenders.js";
import {
  installHostMcpRelay,
  relayCallerOf,
} from "../assistant/hostMcpRelay.js";
import {
  HostWorkerOffers,
  workerOfferDriverOf,
} from "../assistant/hostWorkerOffers.js";
import { createHostPluginTools } from "../assistant/hostPluginTools.js";
import { installHostPluginControlHost } from "../pluginControl/hostInstall.js";
import {
  getHelpAssistantSettings,
  onHelpAssistantSettingsChanged,
} from "../../ipc/handlers/helpAssistant.js";
import { projectStore } from "../../services/ProjectStore.js";
import { replaySystemMemoryPressureToEndpoint } from "../../window/systemMemoryPressureDelivery.js";
import { observeAgents } from "../metrics/hostSources.js";
import type { RemoteViewEndpoint } from "./RemoteViewEndpoint.js";
import { createRemoteScopeGate } from "../../ipc/channelRemoteScope.js";
import { createLogger } from "../../utils/logger.js";
import {
  keptRemoteRelayConversations,
  noteRemoteRelayCall,
} from "../../services/mcp-server/assistantPaneCreations.js";

const logger = createLogger("main:hostListener");

declare module "../runtime.js" {
  interface RemoteServices {
    hostServer: HostServer;
  }
}

/**
 * The listening half of Host mode: the socket, the session host that turns
 * attached Shells into endpoints, and the per-endpoint stream bridges. Started
 * at boot when Host mode is on, and by the Host mode switch at runtime;
 * stopping it closes the socket, drops every session and removes the
 * discovery file.
 */
export interface HostListener {
  readonly socketPath: string;
  isListening(): boolean;
  /** Shells attached right now, with the projects each currently drives. */
  attachedClients(): AttachedClientInfo[];
  /** Sessions or endpoints came or went, or a lease moved. */
  onChange(listener: () => void): () => void;
  /**
   * End every session of one Shell launch and turn it away until a person
   * there reconnects. False when it had none (already gone, or never here).
   */
  disconnectClient(clientId: string): boolean;
  stop(): Promise<void>;
}

export { hostLocation } from "./hostLocation.js";

function attachHostStreams(
  session: LinkSession,
  endpoint: RemoteViewEndpoint,
  onInput: () => void,
): void {
  attachTerminalBridge(session, endpoint, { onInput });
  attachWorktreePortBridge(session, endpoint);
  attachHostFiles(session, endpoint);
  attachHostUploads(session, endpoint);
  attachHostPluginAssets(session, endpoint);
}

function replaySnapshots(endpoint: RemoteViewEndpoint): void {
  // What a local view gets on onViewReady; a remote view has no such hook.
  getProjectStatsService()?.pushSnapshotToEndpoint(endpoint);
  getFleetSnapshotService()?.pushSnapshotToEndpoint(endpoint);
  replaySystemMemoryPressureToEndpoint(endpoint);
  // Plugin contributions, badges, panel menus and running actions: what a local
  // view's did-finish-load replay gives it.
  void import("../../services/PluginService.js")
    .then((m) => m.pluginService.pushSnapshotToEndpoint(endpoint))
    .catch((error: unknown) => {
      logger.warn("Plugin snapshot for a remote view failed", { error });
    });
  void import("../../services/runHistory/runHistoryService.js")
    .then((m) => m.pushRunHistorySnapshotToEndpoint(endpoint))
    .catch((error: unknown) => {
      logger.warn("Run history snapshot for a remote view failed", { error });
    });
}

type Teardown = () => void | Promise<void>;

async function runTeardowns(teardowns: Teardown[]): Promise<void> {
  for (const teardown of teardowns.splice(0).reverse()) {
    try {
      await teardown();
    } catch (error) {
      console.error("[RemoteHosts] Host teardown step failed:", error);
    }
  }
}

/**
 * Build and start the listener. Aborting `signal` stops it, and a stop during
 * startup is not a failure: the start resolves with the stopped listener. A
 * failure anywhere in setup undoes whatever was already registered.
 */
export async function startHostListener(
  options: {
    signal?: AbortSignal;
    now?: () => number;
    location?: HostSocketLocation;
  } = {},
): Promise<HostListener> {
  const teardowns: Teardown[] = [];
  try {
    return await buildHostListener(options, teardowns);
  } catch (error) {
    await runTeardowns(teardowns);
    throw error;
  }
}

async function buildHostListener(
  options: {
    signal?: AbortSignal;
    now?: () => number;
    location?: HostSocketLocation;
  },
  teardowns: Teardown[],
): Promise<HostListener> {
  const now = options.now ?? Date.now;
  let stopped = false;
  let stopping: Promise<void> | null = null;
  const changeListeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of changeListeners) {
      try {
        listener();
      } catch {
        // One broken subscriber must not stop the others.
      }
    }
  };

  const location = options.location ?? hostLocation();
  const server = new HostServer({
    location,
    handshake: getLocalHandshakeInfo(),
    hostName: os.hostname(),
    launchCommand: hostLaunchCommand(),
    observeWorkingAgents: async () => (await observeAgents())?.working ?? null,
    previousEnd: getHostPreviousEnd(),
  });
  teardowns.push(() => server.close());
  teardowns.push(registerRemoteService("hostServer", server));

  // Must exist before the server's own listeners so SessionHost has bound the
  // new link (and closed expired endpoints) by the time ours run.
  const host = initRemoteHostsHost(server);
  teardowns.push(() => host.dispose());
  // When this machine last saw work, with or without a Shell attached (#17357).
  teardowns.push(installHostIdle(host.sessionHost));
  teardowns.push(() => disposeAllTerminalBridges());

  teardowns.push(
    admitHybridHostLegs({
      onTransportChange: (listener) =>
        host.sessionHost.onTransportChange(listener),
    }),
  );

  // Each attached Shell's own alert choices, for what this host sends its views (#14701).
  teardowns.push(installNotificationPolicyHost(server));
  // Summaries to every attached Shell, and the overview's and fleet's session methods.
  teardowns.push(
    await installHostMetricsHost(
      server,
      () => getHelpAssistantSettings().acceptRemoteControl,
    ),
  );
  // Canopy for Shells reading this host from a view bound elsewhere.
  teardowns.push(installCanopyHost(server));
  // Devices paired with those Shells answering this host's agents, under its own lease.
  teardowns.push(installDeviceAnswerHost(server));
  // The Decisions owner among those Shells enrolls this host as its own device (#16021).
  teardowns.push(installDecisionsHost(server));
  // A Shell dictating into one of this host's panes reads its context here (#14782).
  teardowns.push(installVoicePaneHost(server));
  // The sender each Shell proves, for the tools this host runs for its
  // assistants, and what v0.44 Shells still read of their retired exchanges (#13496).
  teardowns.push(await installAssistantSenderHost(server));
  // A Shell's global Assistant reaching the plugin agent tools this host's
  // projects allow their Assistant (#18256), built on its first list or call.
  const pluginTools = createHostPluginTools({
    mayStillChange: (projectId, linkSessionId) => {
      const standing = relayWriteStandingNow(projectId, linkSessionId);
      return standing.kind === "vacant" || standing.kind === "own-view";
    },
    createTools: async (policy) => {
      const [{ createGlobalAssistantPluginTools }, { mcpServerService }] =
        await Promise.all([
          import("../../services/pluginAgentMcp/globalAssistantTools.js"),
          import("../../services/McpServerService.js"),
        ]);
      return createGlobalAssistantPluginTools({
        activatePlugin: (pluginInstanceId) =>
          mcpServerService.activateAgentMcpPlugin(pluginInstanceId),
        isSessionLive: policy.isSessionLive,
        refuseWrite: policy.refuseWrite,
      });
    },
  });
  teardowns.push(() => pluginTools.dispose());
  // Withdrawn consent, or a project driven from elsewhere, ends what relayed
  // grants hold, queued work included.
  teardowns.push(
    onHelpAssistantSettingsChanged(() => {
      if (!getHelpAssistantSettings().acceptRemoteControl)
        pluginTools.consentWithdrawn();
    }),
  );
  teardowns.push(
    onMcpDriveTargetChange(() => pluginTools.driveTargetChanged()),
  );
  // A driving view closing on a live link reserves the lease with no holder change to say so.
  teardowns.push(
    getEndpointRegistry().onChange(() => pluginTools.driveTargetChanged()),
  );
  // This host's own tools, run for a Shell's assistant through this host's MCP gates (#13493).
  const relay = installHostMcpRelay(server, {
    senders: () => getRemoteService("assistantSenderSessions"),
    acceptsRemoteControl: () => getHelpAssistantSettings().acceptRemoteControl,
    hasProject: async (projectId) =>
      projectStore.getProjectById(projectId) !== null,
    throwawayRuns: () => getRemoteService("hostThrowawayRuns") ?? null,
    endHeldSends: (senderId, helpSessionId) => {
      void import("../../services/McpServerService.js")
        .then(({ mcpServerService }) =>
          mcpServerService.endRelayHeldSends(senderId, helpSessionId),
        )
        .catch((error: unknown) => {
          logger.warn("Couldn't drop an ended session's held messages", {
            error,
          });
        });
    },
    endPluginGrants: (senderId, helpSessionId) =>
      pluginTools.endHelpSession(senderId, helpSessionId),
    expirePluginGrants: (linkSessionId) =>
      pluginTools.expireLink(linkSessionId),
    // Loaded on the first read: a host no Shell's assistant lists reads none.
    readAgents: async (options) => {
      const { getLocalAgentDirectory } =
        await import("../../services/assistants/localAgentDirectory.js");
      return getLocalAgentDirectory().read(options);
    },
    // A Shell's watch leaves a wait to the lane here that its route takes it to (#18343).
    heldForLane: (terminalId, incarnation) =>
      getRemoteService("workerWaitRoute")?.holdForLane(
        terminalId,
        incarnation,
      ) === true,
    openSession: async (spec) => {
      const [{ mcpServerService }, { helpSessionService }] = await Promise.all([
        import("../../services/McpServerService.js"),
        import("../../services/HelpSessionService.js"),
      ]);
      // A host that hasn't run an assistant of its own still lists and starts
      // its assistants for another machine's (#13496).
      await helpSessionService.ensureAssistantControl();
      const session = await mcpServerService.openRelaySession({
        tier: spec.tier,
        workspaceId: spec.projectId,
        caller: relayCallerOf(spec),
      });
      return session === null ? null : pluginTools.decorate(session, spec);
    },
    retirePrincipal: (senderId, helpSessionId, keepConversation) => {
      void import("../../services/McpServerService.js")
        .then(({ mcpServerService }) =>
          mcpServerService.retireRelayPrincipal(
            senderId,
            helpSessionId,
            keepConversation,
          ),
        )
        .catch((error: unknown) => {
          logger.warn("Couldn't retire a relay principal", { error });
        });
    },
    forgetConversation: (senderId, conversationId) => {
      void import("../../services/McpServerService.js")
        .then(({ mcpServerService }) =>
          mcpServerService.forgetRelayConversation(senderId, conversationId),
        )
        .catch((error: unknown) => {
          logger.warn("Couldn't forget a relay conversation", { error });
        });
    },
    watchingNoticeCalls: async (senderId, helpSessionId) => {
      const { mcpServerService } =
        await import("../../services/McpServerService.js");
      return mcpServerService.relayNoticeCallsWatching(senderId, helpSessionId);
    },
    // What another machine's conversation launched here before a restart
    // keeps the day its caller would have had (#18314).
    keptConversations: () => keptRemoteRelayConversations(),
    noteConversationCall: (senderId, conversationId, at) =>
      noteRemoteRelayCall(senderId, conversationId, at),
  });
  teardowns.push(() => relay.dispose());
  // A linked Shell's coordinator hearing this host's workers that no Assistant here hears (#18343).
  const workerOffers = new HostWorkerOffers({
    server,
    senders: () => getRemoteService("assistantSenderSessions"),
    acceptsRemoteControl: () => getHelpAssistantSettings().acceptRemoteControl,
    driver: workerOfferDriverOf,
  });
  teardowns.push(() => workerOffers.dispose());
  teardowns.push(registerRemoteService("hostWorkerOffers", workerOffers));
  // A driver taking or leaving a project moves which Shell hears it, with no session changing.
  teardowns.push(onMcpDriveTargetChange(() => workerOffers.refresh()));
  teardowns.push(getEndpointRegistry().onChange(() => workerOffers.refresh()));
  teardowns.push(onHelpAssistantSettingsChanged(() => workerOffers.refresh()));
  // A Shell's installed plugins reaching this host, as themselves (#16767).
  teardowns.push(installHostPluginControlHost(server));

  // Previews, downloads and host pickers for remote views; revoked with the listener.
  const files = installHostFileService();
  teardowns.push(() => files.dispose());
  // Files dropped, pasted or attached in remote windows, into the inbox or a project.
  const uploads = installHostUploadService();
  teardowns.push(() => uploads.dispose());
  // Port forwards and project moves are per session, not per endpoint.
  teardowns.push(installHostPortService(server));
  // A socket per project carrying ssh-agent requests to the Shell driving it (#17432).
  const agentForwarding = installHostAgentForwarding({
    server,
    lease: getDriveLeaseService(),
    socketDir: path.join(location.dir, "agent"),
    // A driver's view leaving, or its link dropping, makes its lease reserved
    // with no holder change to say so.
    onRouteMaybeChanged: (listener) => {
      const offs = [
        getEndpointRegistry().onChange(listener),
        host.sessionHost.onTransportChange(() => listener()),
      ];
      return () => {
        for (const off of offs) off();
      };
    },
  });
  teardowns.push(() => agentForwarding.dispose());
  teardowns.push(registerRemoteService("agentForwardingHost", agentForwarding));
  // A Shell's assistant bringing a project here asks under the same setting (#14140).
  teardowns.push(
    installProjectsHost(
      server,
      undefined,
      () => getHelpAssistantSettings().acceptRemoteControl,
    ),
  );
  // Plugin inventory for attached Shells, and installs one sends on request.
  teardowns.push(installPluginParityHost(server));
  // Settings an attached Shell copies here, previewed and applied on request.
  teardowns.push(installSettingsCopyHost(server));
  // This machine's own settings, read and changed by name when a Shell asks (#14167).
  teardowns.push(installSettingsControlHost(server));
  // The MCP server a Shell turns on once, for a cloud machine added with that asked (#18187).
  teardowns.push(installMcpServerEnableHost(server));
  // A cloud machine renewing and stopping itself by its idle clock, with the key a Shell hands it
  // (#17361), and the claim a Shell makes before acting on this host's idleness (#17922).
  teardowns.push(installMachineKeeperHost(server));
  // Plugin prompts go to the project's driving frontend; view bundles are
  // served per endpoint alongside its other streams.
  teardowns.push(installPluginHost());

  // MCP dispatch and the drive lease agree on who drives a project. Installing
  // the resolver is also what lets the host run actions with no frontend
  // attached: only Host mode does, so a plain local app routes as it always did.
  const lease = getDriveLeaseService();
  // GitHub requests for a project driven from another machine are made by that
  // machine's Shell, with its credential, which never comes here (#18513).
  teardowns.push(
    installGitHubHostRelay({
      remoteDriverFor: async (projectPath) => {
        const { projectStore } = await import("../../services/ProjectStore.js");
        const project = await projectStore
          .getProjectByPath(projectPath)
          .catch(() => null);
        if (!project) return null;
        const target = lease.getDriveTarget(project.id);
        return target.kind === "live" && target.endpoint.kind === "remote-view"
          ? target.endpoint
          : null;
      },
    }),
  );
  // Only the holder changes a project: the channels that do are refused to
  // everyone else, from a link or from this machine's own views, on whichever
  // project the call targets.
  const resolvers = createLeaseTargetResolvers();
  teardowns.push(
    getIpcDispatcher().setLeaseGate(createDriveLeaseGate(lease, resolvers)),
  );
  // A remote view reads only its own project's terminals, images and history.
  teardowns.push(
    getIpcDispatcher().setScopeGate(createRemoteScopeGate(resolvers)),
  );
  teardowns.push(
    setMcpDriveTargetResolver((projectId, change) => {
      const target = lease.getDriveTarget(projectId);
      if (target.kind === "vacant" && change) {
        lease.noteSessionChange(projectId, change.linkSessionId);
      }
      if (target.kind === "live") {
        return {
          state: "live",
          endpoint: target.endpoint,
          holderName: target.holder.clientName,
        };
      }
      return target.kind === "vacant"
        ? { state: "vacant" }
        : { state: "unavailable", reason: "reserved" };
    }),
  );
  // The lease's release grace starts when a holder's link drops, not when its
  // session finally expires, and a resume inside it keeps the lease.
  teardowns.push(
    host.sessionHost.onTransportChange((endpointIds, attached) => {
      lease.noteEndpointTransport(endpointIds, attached);
      // The holder can stay the same while it goes from live to reserved and
      // back, which the lease tells only the project's views, not its holder
      // listeners.
      notifyMcpDriveTargetChange();
    }),
  );

  const endpointsBySession = new Map<string, Map<string, RemoteViewEndpoint>>();
  const linksBySession = new Map<string, () => LinkSession | null>();
  const clientsBySession = new Map<string, LinkClientInfo>();
  const connectedAtBySession = new Map<string, number>();

  teardowns.push(
    host.sessionHost.onEndpointOpened((endpoint, handle) => {
      lease.noteEndpointClient(endpoint.endpointId, handle.client);
      linksBySession.set(handle.sessionId, handle.link);
      if (handle.client) clientsBySession.set(handle.sessionId, handle.client);
      let endpoints = endpointsBySession.get(handle.sessionId);
      if (!endpoints) {
        endpoints = new Map();
        endpointsBySession.set(handle.sessionId, endpoints);
      }
      endpoints.set(endpoint.endpointId, endpoint);
      endpoint.onClose(() => {
        endpointsBySession.get(handle.sessionId)?.delete(endpoint.endpointId);
        notify();
      });

      const link = handle.link();
      if (link) {
        attachHostStreams(link, endpoint, () =>
          host.sessionHost.noteActivity(handle.sessionId),
        );
      }
      replaySnapshots(endpoint);
      notify();
    }),
  );

  // A view's resync refetches what it can ask for, but not the memory episode
  // (#18275): one that opened or ended while its events were being dropped, or
  // while its link was down, would otherwise never reach it.
  // One copy per session: the Shell spreads a host's episode to each of its
  // views of the host. Never re-entered: a replay it couldn't post marks the
  // view stale, which must not resync again on the same stack.
  let replayingMemory = false;
  teardowns.push(
    host.sessionHost.onEndpointsResynced((endpoints) => {
      const endpoint = endpoints.find((candidate) => !candidate.isClosed());
      if (!endpoint || replayingMemory) return;
      replayingMemory = true;
      try {
        replaySystemMemoryPressureToEndpoint(endpoint);
      } finally {
        replayingMemory = false;
      }
    }),
  );

  // A resumed session is a new LinkSession under the same id; its endpoints
  // (and their stream rings) carry on and follow it.
  teardowns.push(
    server.onSession((ctx) => {
      clientsBySession.set(ctx.sessionId, ctx.client);
      if (!connectedAtBySession.has(ctx.sessionId))
        connectedAtBySession.set(ctx.sessionId, now());
      notify();
      if (!ctx.resumed) return;
      for (const endpoint of endpointsBySession.get(ctx.sessionId)?.values() ??
        []) {
        if (!endpoint.isClosed()) {
          attachHostStreams(ctx.session, endpoint, () =>
            host.sessionHost.noteActivity(ctx.sessionId),
          );
        }
      }
    }),
  );

  // A Shell whose link dropped is no longer attached, though it may resume:
  // the attached-machines list says so now rather than at expiry.
  teardowns.push(server.onSessionDetached(() => notify()));

  teardowns.push(
    server.onSessionExpired(({ sessionId }) => {
      const endpoints = endpointsBySession.get(sessionId);
      endpointsBySession.delete(sessionId);
      linksBySession.delete(sessionId);
      clientsBySession.delete(sessionId);
      connectedAtBySession.delete(sessionId);
      for (const endpointId of endpoints?.keys() ?? []) {
        detachTerminalBridge(endpointId);
        detachWorktreePortBridge(endpointId);
      }
      notify();
    }),
  );

  // A Shell showing the project hears of every holder change, beside the
  // per-view drive-lease events its views get.
  teardowns.push(
    lease.onChange((state) => {
      for (const [sessionId, endpoints] of endpointsBySession) {
        const showsProject = [...endpoints.values()].some(
          (endpoint) =>
            !endpoint.isClosed() && endpoint.projectId === state.projectId,
        );
        if (!showsProject) continue;
        try {
          linksBySession
            .get(sessionId)?.()
            ?.post({
              lane: Lane.CONTROL,
              kind: ControlKind.LEASE_CHANGED,
              body: state,
            });
        } catch {
          // A closing link; its Shell resyncs on the way back.
        }
      }
      notifyMcpDriveTargetChange();
      notify();
    }),
  );

  // What a Shell's view of this host shows of its links, drivers and attached Shells.
  teardowns.push(
    installLinkActivityHost(server, () => {
      const { version, commit } = getLocalHandshakeInfo();
      return composeLinkActivity({
        now: now(),
        listeningSince: server.listeningSince,
        version,
        commit,
        history: server.linkHistory(),
        leases: lease.snapshotLeases(),
        projectName: (projectId) =>
          projectStore.getProjectById(projectId)?.name ?? null,
        sessions: server.sessions.map((ctx) => ({
          sessionId: ctx.sessionId,
          client: ctx.client,
          connectedAt: connectedAtBySession.get(ctx.sessionId) ?? now(),
        })),
      });
    }),
  );

  // What a Shell's Processes view of this host lists, read only when it asks.
  teardowns.push(
    installProcessInventoryHost(server, async () => {
      const [{ readLocalProcessInventory }, { getPtyClient }] =
        await Promise.all([
          import("../../services/localProcessInventory.js"),
          import("../../window/serviceRefs.js"),
        ]);
      return readLocalProcessInventory(getPtyClient);
    }),
  );

  const listener: HostListener = {
    socketPath: location.socketPath,
    isListening: () => !stopped && server.isListening,
    attachedClients() {
      // Only sessions attached now; a parked (resumable) one has no Shell behind it.
      const attached = new Set(server.sessions.map((ctx) => ctx.sessionId));
      const byClient = new Map<string, AttachedClientInfo>();
      for (const ctx of server.sessions) {
        const connectedAt = connectedAtBySession.get(ctx.sessionId) ?? now();
        const known = byClient.get(ctx.client.clientId);
        if (known) {
          known.connectedAt = Math.min(known.connectedAt, connectedAt);
          continue;
        }
        byClient.set(ctx.client.clientId, {
          clientId: ctx.client.clientId,
          clientName: ctx.client.clientName,
          connectedAt,
          drivingProjectIds: [],
        });
      }
      for (const [sessionId, endpoints] of endpointsBySession) {
        if (!attached.has(sessionId)) continue;
        const client = clientsBySession.get(sessionId);
        const info = client ? byClient.get(client.clientId) : undefined;
        if (!info) continue;
        for (const endpoint of endpoints.values()) {
          const projectId = endpoint.projectId;
          if (endpoint.isClosed() || !projectId) continue;
          if (lease.getHolder(projectId)?.clientId !== info.clientId) continue;
          if (!info.drivingProjectIds.includes(projectId))
            info.drivingProjectIds.push(projectId);
        }
      }
      return [...byClient.values()];
    },
    onChange(fn) {
      changeListeners.add(fn);
      return () => changeListeners.delete(fn);
    },
    disconnectClient(clientId) {
      if (stopped) return false;
      // Its sessions end synchronously, closing their endpoints, so its
      // leases can go on now rather than wait out the away grace.
      const ended = server.disconnectClient(clientId);
      if (ended) lease.releaseClient(clientId);
      return ended;
    },
    stop() {
      if (stopping) return stopping;
      stopped = true;
      stopping = runTeardowns(teardowns).then(() => changeListeners.clear());
      return stopping;
    },
  };

  if (options.signal) {
    if (options.signal.aborted) void listener.stop();
    else
      options.signal.addEventListener("abort", () => void listener.stop(), {
        once: true,
      });
  }

  // A server closed before it listened would otherwise start afresh.
  if (stopped) return listener;
  try {
    await server.listen();
    logger.info("Host mode listening", {
      version: app.getVersion(),
      buildCommit: BUILD_COMMIT,
      pid: process.pid,
      platform: process.platform,
    });
  } catch (error) {
    // A stop during startup closes the server under listen(); that is not a failure.
    if (stopped) return listener;
    await listener.stop();
    throw error;
  }
  return listener;
}
