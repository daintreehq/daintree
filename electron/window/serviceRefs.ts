// Leaf module: zero runtime imports so every consumer can safely import
// from it without risking ESM TDZ during cold startup. Holds the global
// (cross-window) singleton refs that windowServices.ts and its extracted
// helpers (globalServicesInit, perWindowInit) read and mutate. Type-only
// imports are erased at compile time and cannot create circular runtime
// edges.
import type { PtyClient } from "../services/PtyClient.js";
import type { MainProcessWatchdogClient } from "../services/MainProcessWatchdogClient.js";
import type { WorkspaceClient } from "../services/WorkspaceClient.js";
import type { CliAvailabilityService } from "../services/CliAvailabilityService.js";
import type { AgentUpdateService } from "../services/AgentUpdateService.js";
import type { AgentVersionService } from "../services/AgentVersionService.js";
import type { AgentModelCatalogService } from "../services/AgentModelCatalogService.js";
import type { ResourceProfileService } from "../services/ResourceProfileService.js";
import type { WorktreePortBroker } from "../services/WorktreePortBroker.js";
import type { CcrConfigService } from "../services/CcrConfigService.js";
import type { autoUpdaterService as AutoUpdaterServiceType } from "../services/AutoUpdaterService.js";
import type { agentNotificationService as AgentNotificationServiceType } from "../services/AgentNotificationService.js";
import type { windowsStoreNotifierService as WindowsStoreNotifierServiceType } from "../services/WindowsStoreNotifierService.js";
import type { mcpServerService as McpServerServiceType } from "../services/McpServerService.js";
import type { FleetSnapshotService } from "../services/FleetSnapshotService.js";
import type { RunAttentionService } from "../services/RunAttentionService.js";
import type { RunHandBackService } from "../services/RunHandBackService.js";
import type * as DecisionsModule from "../services/decisions/index.js";
import type { DecisionsHostsPort } from "../types/decisionsHosts.js";

// Guard: process.argv CLI path should only be consumed by the first window
let processArgvCliHandled = false;

// Guard: process.argv `.dntr` archives should only be consumed by the first window
let processArgvDntrHandled = false;

// Guard: process.argv `file://` folder URIs should only be consumed by the first window
let processArgvDirectoryHandled = false;

// Guard: IPC handlers are globally scoped (ipcMain.handle throws on re-registration)
let ipcHandlersRegistered = false;

// Guard: one-time global initialization (migrations, GitHubAuth, etc.)
let globalServicesInitialized = false;

// ── Global service refs (shared across all windows) ──
let ptyClient: PtyClient | null = null;
let mainProcessWatchdogClient: MainProcessWatchdogClient | null = null;
let workspaceClient: WorkspaceClient | null = null;
let cliAvailabilityService: CliAvailabilityService | null = null;
let agentVersionService: AgentVersionService | null = null;
let agentUpdateService: AgentUpdateService | null = null;
let agentModelCatalogService: AgentModelCatalogService | null = null;
let cleanupIpcHandlers: (() => void) | null = null;
let cleanupErrorHandlers: (() => void) | null = null;
let stopEventLoopLagMonitor: (() => void) | null = null;
let stopProcessMemoryMonitor: (() => void) | null = null;
let stopAppMetricsMonitor: (() => void) | null = null;
let stopDiskSpaceMonitor: (() => void) | null = null;
let resourceProfileService: ResourceProfileService | null = null;
let worktreePortBroker: WorktreePortBroker | null = null;
let ccrConfigService: CcrConfigService | null = null;
// Owned by the project stats handlers, which create and stop it; held here so
// the plugin host can read the fleet without importing the IPC handler graph.
let fleetSnapshotService: FleetSnapshotService | null = null;
// Owned by the same handlers; held here so the host's summary can band its runs
// as the fleet does without importing the IPC handler graph either.
let runAttentionService: RunAttentionService | null = null;
let runHandBackService: RunHandBackService | null = null;

// Singletons resolved by deferred tasks. Held here so dispose paths can clean
// them up safely if the task ran. If the window closes before the task runs
// (early shutdown), these stay null and the dispose path no-ops.
let autoUpdaterServiceRef: typeof AutoUpdaterServiceType | null = null;
let agentNotificationServiceRef: typeof AgentNotificationServiceType | null = null;
let windowsStoreNotifierServiceRef: typeof WindowsStoreNotifierServiceType | null = null;
// Published by McpServerService at module scope, so it lands on whichever load
// path reaches that module first (#11790). Read by main.ts to hand each
// ProjectViewManager its `mcpViewActivity` callback: the MCP graph is behind a
// dynamic import to stay off eager boot, and electron/window/ must not drag it
// back on by importing the service directly. Null until something loads it,
// which reads as "no view is protected" — the correct answer when there is no
// server and therefore no session.
let mcpServerServiceRef: typeof McpServerServiceType | null = null;
// Decisions' entry module, loaded at most once and only by a caller that has
// already read the setting as on, so with Decisions off nothing of it is ever
// imported. Held here so shutdown can stop a load already under way without
// importing Decisions itself; sealed at quit so no load starts after that.
let decisionsModule: Promise<typeof DecisionsModule> | null = null;
let decisionsModuleSealed = false;

// ── Public getters/setters (consumed by main.ts, menu.ts, shutdown.ts) ──
export function getPtyClient(): PtyClient | null {
  return ptyClient;
}
export function setPtyClientRef(v: PtyClient | null): void {
  ptyClient = v;
}
export function getFleetSnapshotServiceRef(): FleetSnapshotService | null {
  return fleetSnapshotService;
}
export function setFleetSnapshotServiceRef(v: FleetSnapshotService | null): void {
  fleetSnapshotService = v;
}
export function getRunAttentionServiceRef(): RunAttentionService | null {
  return runAttentionService;
}
export function setRunAttentionServiceRef(v: RunAttentionService | null): void {
  runAttentionService = v;
}
export function getRunHandBackServiceRef(): RunHandBackService | null {
  return runHandBackService;
}
export function setRunHandBackServiceRef(v: RunHandBackService | null): void {
  runHandBackService = v;
}
export function getMainProcessWatchdogClientRef(): MainProcessWatchdogClient | null {
  return mainProcessWatchdogClient;
}
export function setMainProcessWatchdogClientRef(v: MainProcessWatchdogClient | null): void {
  mainProcessWatchdogClient = v;
}
export function getWorkspaceClientRef(): WorkspaceClient | null {
  return workspaceClient;
}
export function setWorkspaceClientRef(v: WorkspaceClient | null): void {
  workspaceClient = v;
}
export function getWorktreePortBrokerRef(): WorktreePortBroker | null {
  return worktreePortBroker;
}
export function setWorktreePortBrokerRef(v: WorktreePortBroker | null): void {
  worktreePortBroker = v;
}
export function getCliAvailabilityServiceRef(): CliAvailabilityService | null {
  return cliAvailabilityService;
}
export function setCliAvailabilityServiceRef(v: CliAvailabilityService | null): void {
  cliAvailabilityService = v;
}
export function getCleanupIpcHandlers(): (() => void) | null {
  return cleanupIpcHandlers;
}
export function setCleanupIpcHandlers(v: (() => void) | null): void {
  cleanupIpcHandlers = v;
}
export function getCleanupErrorHandlers(): (() => void) | null {
  return cleanupErrorHandlers;
}
export function setCleanupErrorHandlers(v: (() => void) | null): void {
  cleanupErrorHandlers = v;
}
export function getStopEventLoopLagMonitor(): (() => void) | null {
  return stopEventLoopLagMonitor;
}
export function setStopEventLoopLagMonitor(v: (() => void) | null): void {
  stopEventLoopLagMonitor = v;
}
export function getStopProcessMemoryMonitor(): (() => void) | null {
  return stopProcessMemoryMonitor;
}
export function setStopProcessMemoryMonitor(v: (() => void) | null): void {
  stopProcessMemoryMonitor = v;
}
export function getStopAppMetricsMonitor(): (() => void) | null {
  return stopAppMetricsMonitor;
}
export function setStopAppMetricsMonitor(v: (() => void) | null): void {
  stopAppMetricsMonitor = v;
}
export function getStopDiskSpaceMonitor(): (() => void) | null {
  return stopDiskSpaceMonitor;
}
export function setStopDiskSpaceMonitor(v: (() => void) | null): void {
  stopDiskSpaceMonitor = v;
}

// ── Internal getters/setters (used across split modules) ──
export function getProcessArgvCliHandled(): boolean {
  return processArgvCliHandled;
}
export function setProcessArgvCliHandled(v: boolean): void {
  processArgvCliHandled = v;
}
export function getProcessArgvDntrHandled(): boolean {
  return processArgvDntrHandled;
}
export function setProcessArgvDntrHandled(v: boolean): void {
  processArgvDntrHandled = v;
}
export function getProcessArgvDirectoryHandled(): boolean {
  return processArgvDirectoryHandled;
}
export function setProcessArgvDirectoryHandled(v: boolean): void {
  processArgvDirectoryHandled = v;
}
export function getIpcHandlersRegistered(): boolean {
  return ipcHandlersRegistered;
}
export function setIpcHandlersRegistered(v: boolean): void {
  ipcHandlersRegistered = v;
}
export function getGlobalServicesInitialized(): boolean {
  return globalServicesInitialized;
}
export function setGlobalServicesInitialized(v: boolean): void {
  globalServicesInitialized = v;
}
export function getAgentVersionService(): AgentVersionService | null {
  return agentVersionService;
}
export function setAgentVersionService(v: AgentVersionService | null): void {
  agentVersionService = v;
}
export function getAgentUpdateService(): AgentUpdateService | null {
  return agentUpdateService;
}
export function setAgentUpdateService(v: AgentUpdateService | null): void {
  agentUpdateService = v;
}
export function getAgentModelCatalogService(): AgentModelCatalogService | null {
  return agentModelCatalogService;
}
export function setAgentModelCatalogService(v: AgentModelCatalogService | null): void {
  agentModelCatalogService = v;
}
export function getResourceProfileService(): ResourceProfileService | null {
  return resourceProfileService;
}
export function setResourceProfileService(v: ResourceProfileService | null): void {
  resourceProfileService = v;
}
export function getCcrConfigService(): CcrConfigService | null {
  return ccrConfigService;
}
export function setCcrConfigService(v: CcrConfigService | null): void {
  ccrConfigService = v;
}
export function getMcpServerServiceRef(): typeof McpServerServiceType | null {
  return mcpServerServiceRef;
}
export function setMcpServerServiceRef(v: typeof McpServerServiceType | null): void {
  mcpServerServiceRef = v;
}
export function getAutoUpdaterServiceRef(): typeof AutoUpdaterServiceType | null {
  return autoUpdaterServiceRef;
}
export function setAutoUpdaterServiceRef(v: typeof AutoUpdaterServiceType | null): void {
  autoUpdaterServiceRef = v;
}
export function getAgentNotificationServiceRef(): typeof AgentNotificationServiceType | null {
  return agentNotificationServiceRef;
}
export function setAgentNotificationServiceRef(
  v: typeof AgentNotificationServiceType | null
): void {
  agentNotificationServiceRef = v;
}
export function getWindowsStoreNotifierServiceRef(): typeof WindowsStoreNotifierServiceType | null {
  return windowsStoreNotifierServiceRef;
}
export function setWindowsStoreNotifierServiceRef(
  v: typeof WindowsStoreNotifierServiceType | null
): void {
  windowsStoreNotifierServiceRef = v;
}

/**
 * Decisions' entry module, loading it with `load` the first time. Null once
 * quit has sealed it. A failed load is forgotten, so the next caller retries.
 */
export function loadDecisionsModule(
  load: () => Promise<typeof DecisionsModule>
): Promise<typeof DecisionsModule> | null {
  if (decisionsModuleSealed) return null;
  if (!decisionsModule) {
    const loading = load();
    decisionsModule = loading;
    loading.catch(() => {
      if (decisionsModule === loading) decisionsModule = null;
    });
  }
  return decisionsModule;
}

/** Decisions' entry module if something already loaded it (or is loading it); never loads it. */
export function peekDecisionsModule(): Promise<typeof DecisionsModule> | null {
  return decisionsModuleSealed ? null : decisionsModule;
}

function fieldOf(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

/**
 * This machine is a Remote Host enrolled in its owner's Decisions (#16022)
 * and serves its own panes now: its saved record (`decisionsHost`) names a
 * device, and neither the owner turned it off nor the relay revoked it. Read
 * from the saved value alone, before anything of Decisions is imported.
 */
export function decisionsHostServes(record: unknown): boolean {
  return (
    typeof fieldOf(record, "deviceId") === "string" &&
    fieldOf(record, "ownerOffAt") == null &&
    fieldOf(record, "revokedAt") == null
  );
}

/**
 * Agents launched here can get `ask_human` (#16012, #16022): the owner's switch
 * (`decisions`) is on, or this machine is an enrolled Host that serves its
 * panes. The owner's launches get it only for the agents switched on
 * (#16223), which `decisionsServesAgent` in `lifecycle.ts` checks. Read
 * before anything of Decisions is imported.
 */
export function decisionsServesPanes(settings: unknown, hostRecord: unknown): boolean {
  return fieldOf(settings, "enabled") === true || decisionsHostServes(hostRecord);
}

/**
 * Decisions has something to do at startup: it serves panes, or a revoked
 * Host's keys are still to be removed.
 */
export function decisionsWantedAtStartup(settings: unknown, hostRecord: unknown): boolean {
  return (
    decisionsServesPanes(settings, hostRecord) ||
    (typeof fieldOf(hostRecord, "deviceId") === "string" &&
      fieldOf(hostRecord, "revokedAt") != null &&
      fieldOf(hostRecord, "credentialsRemovedAt") == null)
  );
}

/** Quit: no Decisions load starts after this. Returns the one already under way, if any. */
export function sealDecisionsModule(): Promise<typeof DecisionsModule> | null {
  decisionsModuleSealed = true;
  return decisionsModule;
}

/** @internal Tests only. */
export function _resetDecisionsModuleForTesting(): void {
  decisionsModule = null;
  decisionsModuleSealed = false;
}

/**
 * The Remote Hosts client's side of enrolling Hosts as Decisions devices
 * (#16021). The client publishes it once it is up and Decisions, loaded only
 * once it is on, watches for it, so neither imports the other and either may
 * start first.
 */
let decisionsHostsPort: DecisionsHostsPort | null = null;
const decisionsHostsPortWatchers = new Set<(port: DecisionsHostsPort | null) => void>();

function tellDecisionsHostsPortWatchers(): void {
  for (const watcher of [...decisionsHostsPortWatchers]) {
    try {
      watcher(decisionsHostsPort);
    } catch (error) {
      console.error("[serviceRefs] A Decisions hosts port watcher threw:", error);
    }
  }
}

/** Publishes the port; the returned function withdraws it, if it is still the one published. */
export function setDecisionsHostsPort(port: DecisionsHostsPort): () => void {
  decisionsHostsPort = port;
  tellDecisionsHostsPortWatchers();
  return () => {
    if (decisionsHostsPort !== port) return;
    decisionsHostsPort = null;
    tellDecisionsHostsPortWatchers();
  };
}

/** The Remote Hosts client's port now; null while it isn't up. */
export function getDecisionsHostsPort(): DecisionsHostsPort | null {
  return decisionsHostsPort;
}

/** Calls `watcher` with the port now, and again whenever it is published or withdrawn. */
export function watchDecisionsHostsPort(
  watcher: (port: DecisionsHostsPort | null) => void
): () => void {
  decisionsHostsPortWatchers.add(watcher);
  watcher(decisionsHostsPort);
  return () => {
    decisionsHostsPortWatchers.delete(watcher);
  };
}
