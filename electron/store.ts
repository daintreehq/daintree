// eager-import-allow: reads/writes the electron-store JSON file via sync fs (it is the synchronous store itself)
import Store from "electron-store";
import fs from "fs";
import path from "path";
import type {
  AgentSettings,
  PanelGridConfig,
  PanelKind,
  UserAgentRegistry,
  AgentUpdateSettings,
  AppAgentConfig,
} from "../shared/types/index.js";
import type { PendingUpdateInstallStage } from "./utils/updateInstallStages.js";
import type { TerminalConfig } from "../shared/types/ipc/config.js";
import type { StoredInferenceEndpoint } from "../shared/types/ipc/inferenceEndpoints.js";
import type { HostDescriptor } from "../shared/types/remoteHosts.js";
import type { DeviceAnswerSettings } from "../shared/types/ipc/deviceAnswer.js";
import type { DecisionsSettings } from "../shared/types/decisions.js";
import type { DecisionsHostRecord } from "../shared/types/decisionsHosts.js";
import type { EditorConfig } from "../shared/types/editor.js";
import type { CustomNotificationSound } from "../shared/types/ipc/notificationSounds.js";
import type { DisplayIdentity } from "../shared/types/displayIdentity.js";
import type { AssistantPresetChoices } from "../shared/types/assistantPreset.js";
import type { IssueAssociation } from "../shared/types/ipc/worktree.js";
import type { InstalledPluginRecord } from "../shared/types/plugin.js";
import type { ErrorRecord } from "../shared/types/ipc/errors.js";
import type { MergedWorktreeRemovalReceipt } from "../shared/types/mergedWorktreeCleanup.js";
import type { DevPreviewUserStoppedRecord } from "../shared/types/ipc/devPreview.js";
import type {
  AssistantTurnRecord,
  McpAuditRecord,
  McpLogRecord,
} from "../shared/types/ipc/mcpServer.js";
import { MCP_AUDIT_DEFAULT_MAX_RECORDS } from "../shared/types/ipc/mcpServer.js";
import type { PluginActionAuditRecord } from "../shared/types/ipc/pluginAudit.js";
import { PLUGIN_AUDIT_DEFAULT_MAX_RECORDS } from "../shared/types/ipc/pluginAudit.js";
import type { PluginMcpAuditRecord } from "../shared/types/ipc/pluginMcpAudit.js";
import { PLUGIN_MCP_AUDIT_DEFAULT_MAX_RECORDS } from "../shared/types/ipc/pluginMcpAudit.js";
import type { PluginMcpConsentRecord } from "../shared/types/pluginMcpConsent.js";
import type { PluginCapabilityConsentRecord } from "../shared/types/pluginCapabilityConsent.js";
import type {
  FileEditorChoices,
  ProjectPluginTrustRecord,
  ProjectSurfaceChoices,
  ProjectLayoutSeedRecord,
  ProjectWelcomeRecord,
} from "../shared/types/plugin.js";
import { PLUGIN_MCP_DEFAULT_MAX_TOOLS_PER_SESSION } from "../shared/types/ipc/pluginMcp.js";
import type { ForgeAuditRecord } from "../shared/types/ipc/forge.js";
import type { RunParkRecord, RunSnoozeRecord } from "../shared/types/ipc/fleet.js";
import type { RunHistoryRecord } from "../shared/types/ipc/runHistory.js";
import type { CanopyMode } from "../shared/types/ipc/canopy.js";
import type { WindowOpeningConfig } from "../shared/types/ipc/windowOpening.js";
import { DEFAULT_OPEN_FOLDERS_IN_NEW_WINDOW } from "../shared/types/windowOpen.js";
import { DEFAULT_HOST_IDLE_MINUTES } from "../shared/types/hostIdle.js";
import type {
  DismissedSuggestion,
  SuggestedDictionaryEntry,
  VoiceDictionaryEntry,
} from "../shared/types/ipc/api.js";
import { FORGE_AUDIT_DEFAULT_MAX_RECORDS } from "../shared/types/ipc/forge.js";
import type { BuiltInAgentId } from "../shared/config/agentIds.js";
import type { AgentId } from "../shared/types/agent.js";
import { DEFAULT_AGENT_SETTINGS, DEFAULT_APP_AGENT_CONFIG } from "../shared/types/index.js";
import type { AppThemeConfig } from "../shared/types/appTheme.js";
import type {
  SettingsRecovery,
  ActionFrecencyEntry,
  ActionUsageEntry,
} from "../shared/types/ipc/app.js";
import type { HelpAssistantTier } from "../shared/types/ipc/maps.js";
import { attributeCall, spanEnd, spanStart } from "./utils/stallAttribution.js";

interface WindowStateEntry {
  x?: number;
  y?: number;
  width: number;
  height: number;
  isMaximized: boolean;
  isFullScreen?: boolean;
  /**
   * The display a maximized or full-screen window's frame was on: its id and
   * its bounds. The normal bounds can sit on another display (#16579).
   */
  display?: { id?: number; x: number; y: number; width: number; height: number };
}

export interface WindowStatesStoreSchema {
  windowStates: Record<string, WindowStateEntry>;
}

export interface AuditLogsStoreSchema {
  mcpAuditLog: McpLogRecord[];
  mcpTurnOutcomeLog: AssistantTurnRecord[];
  pluginAuditLog: PluginActionAuditRecord[];
  forgeAuditLog: ForgeAuditRecord[];
  runHistoryRecords: RunHistoryRecord[];
  pluginMcpAuditLog: PluginMcpAuditRecord[];
}

export interface StoreSchema {
  _schemaVersion: number;
  windowState: {
    x?: number;
    y?: number;
    width: number;
    height: number;
    isMaximized: boolean;
    isFullScreen?: boolean;
  };
  terminalConfig: {
    scrollbackLines: number; // 100-10000 (user-configurable)
    performanceMode: boolean;
    hybridInputEnabled?: boolean;
    hybridInputAutoFocus?: boolean;
    screenReaderMode?: "auto" | "on" | "off";
    resourceMonitoringEnabled?: boolean;
    memoryLeakDetectionEnabled?: boolean;
    memoryLeakAutoRestartThresholdMb?: number;
    cachedProjectViews?: number;
    osc52ClipboardEnabled?: boolean;
    // Appearance fields written by the terminal-config handlers. Declared so
    // the device/host split in shared/config/settingOwnership.ts covers them.
    fontSize?: TerminalConfig["fontSize"];
    fontFamily?: TerminalConfig["fontFamily"];
    colorSchemeId?: TerminalConfig["colorSchemeId"];
    customSchemes?: TerminalConfig["customSchemes"];
    recentSchemeIds?: TerminalConfig["recentSchemeIds"];
  };
  /**
   * Whether a relaunch brings back every project that was live, or only the one
   * each window was showing (#12320). Read once in main before the window fleet
   * is rebuilt, so the renderer is never asked and a disabled setting costs
   * nothing at startup.
   */
  sessionRestore: {
    enabled: boolean;
  };
  /**
   * Whether opening a folder reuses the current window or opens a new one
   * (#12595). Read through `readWindowOpeningConfig`, which folds an absent or
   * hand-edited value back to the default.
   */
  windowOpening: WindowOpeningConfig;
  /**
   * Whether the power save blocker is held while agents work or a scheduled
   * run is live, and whether that extends to battery power (#12516, #15981). `PowerSaveBlockerService` is the sole
   * reader and writer.
   */
  keepAwake: {
    enabled: boolean;
    onBattery: boolean;
  };
  idleTerminalNotify: {
    enabled: boolean;
    thresholdMinutes: number;
  };
  idleTerminalDismissals: Record<string, number>;
  idleTerminalNotifiedAt: Record<string, number>;
  /**
   * Park records keyed by terminal id (`RunAttentionService` is the sole
   * reader/writer). Terminal ids survive app restart — panels rehydrate and
   * respawn under the same ids — so a park set before quitting still holds
   * after relaunch. Records for ids that never come back are pruned by age.
   */
  parkedRuns: Record<string, RunParkRecord>;
  /**
   * Snooze records keyed by terminal id (`RunAttentionService` is the sole
   * reader/writer). Separate from {@link parkedRuns} because the two are
   * written on very different cadences — a snooze is cleared by any typed
   * input — and one blob would rewrite the park set on every keystroke that
   * lands on a snoozed run. Expired records are pruned at load.
   */
  snoozedRuns: Record<string, RunSnoozeRecord>;
  idleBackgroundAutoClose: {
    enabled: boolean;
    thresholdMinutes: number;
    includeIdleShells: boolean;
    /** One of `IDLE_SHELL_THRESHOLD_MINUTES`; the service normalizes anything else. */
    idleShellThresholdMinutes: number;
  };
  /**
   * How long this machine, as a host, goes without seeing work before its idle
   * time ends (#17357). Kept here so it is judged with no Shell attached; read
   * through `hostIdleMinutesOf`, which folds anything out of bounds back to
   * the default.
   */
  hostIdle: {
    idleAfterMinutes: number;
  };
  pluginBackgroundUpdateCheck: {
    enabled: boolean;
    /**
     * Wall-clock ms of the last conclusive pass (one with no targets, or where at
     * least one check answered); null until the first runs. A pass where every
     * check failed leaves it alone so a later idle tick retries after a backoff
     * instead of waiting a day.
     */
    lastCheckedAt: number | null;
  };
  appState: {
    activeWorktreeId?: string;
    sidebarWidth: number;
    focusMode?: boolean;
    focusPanelState?: {
      sidebarWidth: number;
      diagnosticsOpen: boolean;
    };
    diagnosticsHeight?: number;
    dockedPopoverHeight?: number;
    hasSeenWelcome?: boolean;
    developerMode?: {
      enabled: boolean;
      showStateDebug: boolean;
      autoOpenDiagnostics: boolean;
      focusEventsTab: boolean;
      /**
       * Persist raw (redacted) plugin-action args alongside the SHA-256 hash
       * in the plugin audit log. Off by default — the audit log stores only
       * the hash for privacy. Opt-in for plugin authors debugging dispatch.
       */
      pluginAuditPlaintext?: boolean;
    };
    terminals: Array<{
      id: string;
      kind?: PanelKind;
      launchAgentId?: AgentId;
      title: string;
      titleMode?: "default" | "custom" | "user";
      cwd?: string;
      worktreeId?: string;
      location: "grid" | "dock";
      command?: string;
      settings?: {
        autoRestart?: boolean;
      };
      isInputLocked?: boolean;
      browserUrl?: string;
      devCommand?: string;
      browserConsoleOpen?: boolean;
      devPreviewConsoleOpen?: boolean;
      agentState?: string;
      lastStateChange?: number;
    }>;
    /** @deprecated Recipes are now stored per-project. This field is kept for migration only. */
    recipes?: Array<{
      id: string;
      name: string;
      worktreeId?: string;
      terminals: Array<{
        launchAgentId?: BuiltInAgentId;
        title?: string;
        command?: string;
        env?: Record<string, string>;
      }>;
      createdAt: number;
      showInEmptyState?: boolean;
      lastUsedAt?: number;
    }>;
    panelGridConfig?: PanelGridConfig;
    mruList?: string[];
    actionMruList?: ActionUsageEntry[] | ActionFrecencyEntry[] | string[];
    actionPinnedIds?: string[];
    actionHiddenIds?: string[];
    fleetScopeMode?: "legacy" | "scoped";
  };
  /**
   * Workspace that owns the legacy pre-multi-project fields of `appState`
   * (`terminals`, `activeWorktreeId`, `focusMode`, `focusPanelState`,
   * `mruList`). Those fields belong to whichever project was open before
   * per-workspace state existed, but carry no owner identity of their own, so
   * every project row without saved terminals used to re-inherit them —
   * handing a brand-new project another project's panels and `cwd`s (#11651).
   * The first real project to hydrate stamps its id here and becomes the sole
   * heir; every later row reads its own state or clean defaults.
   *
   * Deliberately top-level rather than a field of `appState`:
   * `CrashRecoveryService.applySessionSnapshot` replaces `appState` wholesale
   * from a captured snapshot, which would roll an inner marker back to
   * unclaimed. Also keeps the marker out of the hydrate IPC payload — it is
   * main-process migration bookkeeping, not renderer state.
   */
  legacyWorkspaceStateOwnerId?: string;
  /**
   * Unclean ends of the app that cut agents short (#14382), each kept until
   * every workspace that was live when it happened has had its saved agent
   * panes held for it. Top-level for the reason `legacyWorkspaceStateOwnerId`
   * is: a crash restore replaces `appState` wholesale.
   */
  hostEndRestoreHolds?: Array<{
    crashId: string;
    cause: "watchdog-deadlock" | "external-kill" | "unknown";
    at: number;
    missedBeats?: number;
    /** Workspaces still to be held. */
    workspaceIds: string[];
  }>;
  userConfig: {
    githubToken?: string;
  };
  worktreeConfig: {
    pathPattern: string;
  };
  agentSettings: AgentSettings;
  /**
   * This machine's toolbar agent pins (#14702), moved out of
   * `agentSettings.agents[id].pinned` by migration 039. Absent only on a fresh
   * install that hasn't seeded its first pins yet; see
   * `electron/services/agentToolbarPins.ts`.
   */
  agentToolbarPins?: Record<string, boolean>;
  /**
   * Inference endpoints (#18446), each key sealed by this host's keychain.
   * Absent until the first one is added; see
   * `electron/services/InferenceEndpointService.ts`.
   */
  inferenceEndpoints?: StoredInferenceEndpoint[];
  /**
   * The agent each global assistant session was started on by choice
   * (#18142), by slot, kept until that session is stopped. See
   * `electron/services/globalAssistant.ts`.
   */
  globalAssistantPinnedAgents?: Record<string, string>;
  /**
   * This machine's agent usage tracking switch (#17981); absent reads as on.
   * See `electron/services/agentUsage/AgentUsageTracking.ts`.
   */
  agentUsageTrackingEnabled?: boolean;
  /**
   * Per machine and agent, the newest observation this device's sidebar
   * no longer shows (#18425). See `electron/services/agentUsage/AgentUsageTracking.ts`.
   */
  agentUsageSidebarClears?: Record<string, Record<string, number>>;
  /** Sounds imported on this device, by id; the WAVs live under `<userData>/sounds/custom/`. */
  customNotificationSounds?: CustomNotificationSound[];
  notificationSettings: {
    enabled: boolean;
    completedEnabled: boolean;
    waitingEnabled: boolean;
    soundEnabled: boolean;
    completedSoundFile: string;
    waitingSoundFile: string;
    escalationSoundFile: string;
    waitingEscalationEnabled: boolean;
    waitingEscalationDelayMs: number;
    workingPulseEnabled: boolean;
    workingPulseSoundFile: string;
    uiFeedbackSoundEnabled: boolean;
    soundVolume?: number;
    systemMemoryEnabled?: boolean;
    flashEnabled: boolean;
    quietHoursEnabled: boolean;
    quietHoursStartMin: number;
    quietHoursEndMin: number;
    quietHoursWeekdays: number[];
    groupByContext?: boolean;
  };
  userAgentRegistry: UserAgentRegistry;
  agentUpdateSettings: AgentUpdateSettings;
  /**
   * The copy of each agent's CLI the user chose to launch on this machine, by
   * agent id: a path Daintree detected when it was chosen. An agent without an
   * entry launches whichever copy detection finds first.
   */
  agentCliChoices?: Record<string, string>;
  keybindingOverrides: {
    overrides: Record<string, string[]>;
  };
  projectEnv: Record<string, string>;
  globalEnvironmentVariables: Record<string, string>;
  appAgentConfig: AppAgentConfig;
  /**
   * Where the user stands on Canopy: `on` once they turn it on, `hidden` when
   * they don't want it at all. Nothing is read unless it is `on`.
   */
  canopyMode: CanopyMode;
  windowStates: Record<
    string,
    {
      x?: number;
      y?: number;
      width: number;
      height: number;
      isMaximized: boolean;
      isFullScreen?: boolean;
    }
  >;
  worktreeIssueMap: Record<string, IssueAssociation>;
  /**
   * Per-worktree WSL git routing state. Key is the worktree id (UNC path on
   * Windows). `enabled` opts into routing git through `wsl.exe git`; `dismissed`
   * hides the suggestion banner without enabling. Only meaningful on Windows.
   */
  wslGitByWorktree: Record<string, { enabled: boolean; dismissed: boolean }>;
  /**
   * Permanent dismissal of the Rosetta translation warning banner. Machine-level
   * (the installed binary's architecture never changes via auto-update), so a
   * single global flag rather than per-project state.
   */
  rosettaWarningDismissed: boolean;
  appTheme: Partial<AppThemeConfig>;
  privacy: {
    telemetryLevel: "off" | "errors" | "full";
    hasSeenPrompt: boolean;
    logRetentionDays: 7 | 30 | 90 | 0;
  };
  /**
   * Agent resume journal (`agent-session-history.json`) settings. Kept as its
   * own slice rather than folded into `privacy` — it governs a distinct record
   * type (resumable agent sessions), not telemetry/log retention.
   */
  agentSessionHistory: {
    /** Retention window in days; `0` = keep forever. */
    retentionDays: 7 | 30 | 90 | 0;
  };
  voiceInput: {
    enabled: boolean;
    openaiApiKey: string;
    deepgramApiKey: string;
    xaiApiKey: string;
    anthropicApiKey: string;
    language: string;
    dictionary: VoiceDictionaryEntry[];
    transcriptionProvider: string;
    transcriptionModel: string;
    correctionEnabled: boolean;
    correctionProvider: string;
    correctionModel: string;
    correctionEndpointId?: string;
    correctionEndpointApi?: string;
    correctionEndpointModel?: string;
    correctionCustomInstructions: string;
    paragraphingStrategy: string;
    resolveFileLinks: boolean;
    deviceId: string;
    deviceLabel: string;
    organizationId: string;
    projectId: string;
    recordingMode: string;
    suggestedDictionary: SuggestedDictionaryEntry[];
    dismissedSuggestions: DismissedSuggestion[];
    learnFromCorrections: boolean;
  };
  mcpServer: {
    enabled: boolean;
    port: number | null;
    apiKey: string;
    auditEnabled: boolean;
    auditMaxRecords: number;
    /** @deprecated Legacy ring; imported into SQLite `audit_rings` at boot (legacyAuditRingImport). */
    auditLog?: McpAuditRecord[];
    /** @deprecated Legacy ring; imported into SQLite `audit_rings` at boot (legacyAuditRingImport). */
    turnOutcomeLog?: AssistantTurnRecord[];
    abusePolicyEnabled: boolean;
    abusePolicyMaxDenials: number;
    abusePolicyWindowMs: number;
  };
  /**
   * Help-assistant settings. Includes audit/permission configuration plus
   * help-session provisioning options. Fields in the provisioning subset are
   * optional to remain forward-compatible with the dedicated settings UI
   * landing in #6517 / #6522 — the service falls back to safe defaults
   * when keys are absent.
   */
  helpAssistant: {
    docSearch: boolean;
    daintreeControl: boolean;
    /** Absent in stores written before runbooks shipped; read as on. */
    runbookSearch?: boolean;
    /**
     * MCP tool set for the help assistant. Read-time migrated from the
     * pre-split ladder values and the legacy `skipPermissions` boolean — see
     * `helpAssistant.ts` `sanitizeStored` and `HelpSessionService.readSettings`.
     */
    tier: HelpAssistantTier;
    /**
     * Bypass Claude Code's per-tool confirmation prompt for help sessions.
     * Migrated at read time from the legacy `skipPermissions` boolean.
     */
    bypassPermissions: boolean;
    /**
     * Legacy field — kept in the schema for backward compatibility so old
     * stored values round-trip through the read-time migration without being
     * stripped by the typed accessor. New writes use `tier` and
     * `bypassPermissions`; this field is no longer written to.
     */
    skipPermissions?: boolean;
    auditRetention: 7 | 30 | 0;
    /**
     * The assistant's model per agent ID. An absent entry is that agent's
     * recommended model; "" is the CLI default. Sanitized at read time in
     * `helpAssistant.ts`; the legacy scalar `modelId` is moved here by
     * migration 031.
     */
    modelIds?: Record<string, string>;
    /** Absent in stores written before #12874; read as `"inherit"`. */
    daintreeConfirmations?: "inherit" | "always-ask" | "never-ask" | "ask-except";
    /** Absent in stores written before #16752; read as none. */
    daintreeConfirmationsExcept?: string[];
    /** Absent in stores written before #13493; read as on. */
    acceptRemoteControl?: boolean;
    /** Absent in stores written before #18510; read as `"ask"`. */
    coordinatorUsageLimit?: "ask" | "hand-over";
    /**
     * The agent the assistant runs on (#13345). Absent means never set on this
     * host; `null` is an explicit clear. Written only through
     * `electron/services/agentDefaults.ts`, never by `helpAssistant.setSettings`.
     */
    agentId?: string | null;
    /**
     * The personas the person gave the global assistant and each project's
     * assistant (#16213). Absent means none. Sanitized at read time and
     * written only through `electron/services/assistantIdentity.ts`.
     */
    identities?: {
      global?: DisplayIdentity;
      projects?: Record<string, DisplayIdentity>;
    };
    /**
     * The presets the person chose for assistants (#18600). Absent means they
     * follow the agent's default. Sanitized at read time and written only
     * through `electron/services/assistantPresetChoices.ts`.
     */
    presets?: AssistantPresetChoices;
  };
  pendingErrors: ErrorRecord[];
  /**
   * Worktrees the merged-worktree rule removed (#17321) that no window has
   * put in its notification inbox yet. Written only by that rule's service.
   */
  mergedWorktreeRemovalReceipts: MergedWorktreeRemovalReceipt[];
  errorFingerprints: Record<string, { count: number; firstSeen: number; lastSeen: number }>;
  gpu: {
    hardwareAccelerationDisabled: boolean;
  };
  crashRecovery: {
    autoRestoreOnCrash: boolean;
  };
  onboarding: {
    schemaVersion: number;
    completed: boolean;
    currentStep: string | null;
    agentSetupIds: string[];
    firstRunToastSeen: boolean;
    newsletterPromptSeen: boolean;
    waitingNudgeSeen: boolean;
    seenAgentIds: string[];
    availabilityFirstSeen: Record<string, number>;
    welcomeCardDismissed: boolean;
    setupBannerDismissed: boolean;
    checklist: {
      dismissed: boolean;
      celebrationShown: boolean;
      items: {
        openedProject: boolean;
        launchedAgent: boolean;
        createdWorktree: boolean;
        ranSecondParallelAgent: boolean;
      };
    };
    /**
     * @deprecated Single-tour record from before progress was kept per tour.
     * Migration 029 moves it into `tours` and `tourMuted`; kept optional so
     * `clearInvalidConfig` doesn't strip it before that migration runs.
     */
    tour?: {
      completed: boolean;
      dismissed: boolean;
      muted: boolean;
      lastChapter: number;
    };
    tours?: Record<string, { completed: boolean; dismissed: boolean; lastChapter: number }>;
    tourMuted?: boolean;
  };
  // Once-per-agent duplicate-CLI-install warning flags. The name outlives the
  // retired milestone toasts; renaming it would re-fire warnings already shown.
  orchestrationMilestones: Record<string, boolean>;
  shortcutHintCounts: Record<string, number>;
  /**
   * One-shot hover-hint keys (`actionId@count`) already shown to the user.
   * Persisted so keyboard-shortcut teaching tooltips don't reappear every
   * session. Bounded by `|actionIds| × |HINT_MILESTONES|`.
   */
  shortcutHintHoveredKeys?: string[];
  /**
   * Project paths for which the "enable forge plugin" recommendation has
   * already fired or been dismissed. Persisted so the nudge doesn't reappear
   * on every launch. Bounded by the number of distinct projects opened.
   */
  forgeEnableDismissedPaths?: Record<string, true>;
  updateChannel: "stable" | "nightly";
  dismissedUpdateVersion?: string;
  dismissedUpdateAt?: number;
  lastUpdateCheck?: number | null;
  /**
   * Persisted between `update-downloaded` and the next boot so we can detect
   * silent install failures (e.g. macOS ShipIt aborting without surfacing an
   * error, NSIS empty-directory races on Windows). Read-and-deleted on boot
   * before any await; if the stored version doesn't match `app.getVersion()`
   * the mismatch is reported via `trackEvent`. Absent means "no install
   * pending" — no migration entry required (mirrors `dismissedUpdateVersion`).
   */
  pendingUpdateVersion?: string;
  /**
   * How far the last install attempt got, written before the process hands off
   * to the installer and read alongside `pendingUpdateVersion` on the next boot.
   * Its presence is what separates "an install was tried and the version still
   * didn't move" from "a staged update simply never got installed" — an app
   * killed before `autoInstallOnAppQuit` runs leaves the version marker behind
   * too, and there the staged installer is still perfectly good. Only a stored
   * attempt promotes the boot-time mismatch from telemetry to a user-facing
   * recovery prompt.
   *
   * A closed enum, never a raw error string: electron-updater and Squirrel
   * embed absolute cache paths in their messages, which would persist the
   * user's home directory into the config file. Absent means "no install
   * attempted" — no migration entry required (mirrors `dismissedUpdateVersion`).
   */
  pendingUpdateInstallStage?: PendingUpdateInstallStage;
  /**
   * The running version and when it first launched on this profile, recorded
   * at boot on every install path. `firstRunAtMs` is null for a baseline taken
   * without an observed version change. Absent means "nothing recorded yet" —
   * no migration entry required (mirrors `dismissedUpdateVersion`).
   */
  versionFirstRun?: { version: string; firstRunAtMs: number | null };
  /**
   * Windows Store notifier state. All fields are optional and read with `??`
   * fallbacks at the call site so an absent value behaves like a default —
   * no migration entry required (mirrors `dismissedUpdateVersion` pattern).
   */
  storeUpdateNotificationsEnabled?: boolean;
  lastNotifiedStoreVersion?: string;
  storeNotifierEtag?: string;
  /**
   * Per-logger level overrides keyed by stable `"<process>:Module"` names (or
   * `"*"` / `"<process>:*"` wildcards). Values are `"debug" | "info" | "warn"
   * | "error" | "off"`. Persisted so support sessions can reproduce boot-time
   * issues without reconfiguring on every launch.
   */
  logLevelOverrides: Record<string, string>;
  /**
   * Plugin runtime state. `disabled` lists plugin ids (manifest.name) the user
   * has disabled from Preferences — covering both built-in and user-installed
   * plugins. PluginService filters these out at startup; disabling takes effect
   * on next launch (built-ins additionally cannot be uninstalled, only
   * disabled). `disabledBuiltins` is the legacy built-ins-only field; kept as
   * an optional `@deprecated` key so `clearInvalidConfig` doesn't strip a
   * persisted value before migration021 merges it into `disabled` (the merge
   * runs after `new Store()`). New code reads `disabled`.
   */
  plugins: {
    disabled: string[];
    /** Explicit enable choices, including opt-in built-ins. Missing means no choice yet. */
    enabled?: string[];
    /** @deprecated Merged into `disabled` by migration021 (#9284). Read-only carryover. */
    disabledBuiltins?: string[];
    /** Master switch for the plugin-action audit log. Defaults to true. */
    auditEnabled: boolean;
    /** Ring-buffer cap for persisted plugin-action audit records. */
    auditMaxRecords: number;
    /** @deprecated Legacy ring; imported into SQLite `audit_rings` at boot (legacyAuditRingImport). */
    auditLog?: PluginActionAuditRecord[];
    installed: Record<string, InstalledPluginRecord>;
  };
  /**
   * Global default forge provider id for newly opened projects. `null` (or
   * absent) means "no global default — fall back to hostname auto-match"
   * per the forge resolver contract. Read with `?? null` fallback — no
   * migration entry required (mirrors `dismissedUpdateVersion` pattern).
   */
  forgeDefaultProviderId?: string | null;
  /**
   * Per-provider credential records, keyed by the canonical
   * `{pluginId}.{contributionId}` forge provider id. Each value is a
   * `JSON.stringify`-serialized `Record<string, string>` of the provider's
   * declared credential fields. Stored as a single flat top-level object —
   * never written via electron-store dot-notation paths, since provider ids
   * themselves contain dots and would silently nest. Absent means "no
   * provider credentials saved" (read with `?? {}`). Plain text, same
   * security model as `forgeDefaultProviderId` / the GitHub token (~/.gitconfig
   * equivalent) — deliberately not encrypted.
   */
  forgeCredentials?: Record<string, string>;
  /**
   * Audit ring buffer for `ForgeProviderImpl` method calls. Parallel to
   * `mcpServer.auditLog` but scoped to host-side forge invocations — slow
   * providers, credential failures, and malformed responses leave a trail.
   * Only the flags live here: `auditEnabled` is the kill switch and
   * `auditMaxRecords` the cap; the ring itself is the `forgeAuditLog` ring in
   * SQLite `audit_rings`. Read defensively (`?? {}` defaults applied by
   * electron-store).
   */
  forgeAudit: {
    auditEnabled: boolean;
    auditMaxRecords: number;
    /** @deprecated Legacy ring; imported into SQLite `audit_rings` at boot (legacyAuditRingImport). */
    auditLog?: ForgeAuditRecord[];
  };
  /**
   * Legacy home of the run-history ring for recipe and fleet automation
   * outcomes (#9949). The ring now lives in SQLite `audit_rings`
   * (`runHistoryRecords`), owned by `RunHistoryLog`; only a pre-0.19 carryover
   * can remain here until the boot import moves it.
   */
  runHistory: {
    /** @deprecated Legacy ring; imported into SQLite `audit_rings` at boot (legacyAuditRingImport). */
    records?: RunHistoryRecord[];
  };
  /**
   * Inbound plugin-MCP `tools/call` audit ring buffer (#9234). Parallel to
   * `plugins.auditLog` but scoped to *inbound* MCP tool calls — i.e. calls a
   * plugin's stdio MCP server makes back into the host. Records never store
   * raw args, raw tool descriptions, or raw input schemas; only SHA-256 hex
   * digests. Only the flags live here (`auditEnabled` is the kill switch);
   * the ring itself is the `pluginMcpAuditLog` ring in SQLite `audit_rings`.
   */
  pluginMcpAudit: {
    auditEnabled: boolean;
    auditMaxRecords: number;
    /** @deprecated Legacy ring; imported into SQLite `audit_rings` at boot (legacyAuditRingImport). */
    auditLog?: PluginMcpAuditRecord[];
  };
  /**
   * Trust-on-first-use (TOFU) consent pins for plugin-MCP tool descriptions
   * and schemas (#9234). Re-prompting is gated on the raw-bytes hash so a
   * rug-pull payload hidden in invisible Unicode flips the pin even when the
   * displayed text looks identical.
   */
  pluginMcpConsent: {
    pins?: PluginMcpConsentRecord[];
    revoked?: string[];
  };
  /**
   * Advanced plugin-MCP tuning (#9235). `maxToolsPerSession` is the hard cap on
   * the number of tools surfaced into agent context across ALL supervised
   * servers per session — lazy tier-1 enumeration clips to this so a chatty
   * server can't flood the agent's tool budget. Additive key; absence falls
   * back to {@link PLUGIN_MCP_DEFAULT_MAX_TOOLS_PER_SESSION}.
   */
  pluginMcpConfig: {
    maxToolsPerSession: number;
  };
  /**
   * Just-in-time (JIT) consent grants for plugin host capabilities (#10524).
   * Each grant is a `(scopeKey, pluginId, capability)` triple the user approved
   * on first use of a high-risk host surface (`shell:exec`, `fs:*-write`,
   * `git:write`), so later calls run without re-prompting. Plaintext, matching
   * the `pluginMcpConsent` precedent — a grant holds no secret, only the triple
   * and a timestamp. Records written before the scope key existed have no
   * `scopeKey` field and hydrate as `"global"`.
   */
  pluginCapabilityConsent: {
    grants?: PluginCapabilityConsentRecord[];
  };
  /**
   * Per-project trust decisions for `<projectRoot>/.daintree/plugins/`, keyed by
   * `projectId`. Deliberately here and never in the repository: a decision that
   * a repository could carry would be a decision the repository makes for you,
   * and the whole gate exists because a project folder is writable by everyone
   * who can push to it — agents included.
   *
   * Absence means no decision, which means disabled: discovery still parses
   * manifests so the UI can say what is there, but nothing runs. An
   * enable-for-this-session choice is held in memory by
   * `ProjectPluginController` and never reaches this key.
   *
   * Additive key with no numbered migration, matching `forgeDefaultProviderId`,
   * `pluginMcpConfig` and `pluginCapabilityConsent` — every read goes through
   * `?? {}` and a missing key is indistinguishable from an empty one.
   */
  projectPluginTrust?: Record<string, ProjectPluginTrustRecord>;

  /**
   * Which projects an installed `instanceMode: "project"` package is enabled in:
   * `projectId → manifest ids`. Kept apart from `plugins.installed` because that
   * record is the package's provenance and a project id is machine-local state.
   * Absent or empty means no instance anywhere, and the host runs nothing for it.
   * Additive key with no numbered migration, like `projectPluginTrust`.
   */
  pluginProjectInstances?: Record<string, string[]>;

  /**
   * The agents each plugin started with its own `agent.launch`, by terminal id
   * (#16240): what lets `host.agents` reach them again after an app restart.
   * Written and read only by `pluginLaunchedAgents.ts`, which treats every
   * entry as untrusted on load. Additive key with no numbered migration, like
   * `projectPluginTrust`.
   */
  pluginLaunchedAgents?: Record<
    string,
    { pluginId: string; projectId: string | null; seenAt: number }
  >;

  /**
   * The panes each Assistant conversation launched on this machine, by
   * terminal id (#16845): what lets that conversation close them again after
   * an app restart. Written and read only by `assistantPaneCreations.ts`,
   * which treats every entry as untrusted on load. Additive key with no
   * numbered migration, like `pluginLaunchedAgents`.
   */
  assistantPaneCreations?: Record<
    string,
    {
      scope: "help" | "localRelay" | "remoteRelay";
      conversationId: string;
      senderId?: string;
      projectId: string;
      seenAt: number;
      lastCallAt?: number;
    }
  >;

  /**
   * The worktrees each Assistant conversation created, by worktree id
   * (#18318), with which worktree it was, so the conversation can retire or
   * delete it after an app restart and never one made again at the path.
   * Written and read only by `assistantPaneCreations.ts`, which treats every
   * entry as untrusted on load. Additive key with no numbered migration.
   */
  assistantWorktreeCreations?: Record<
    string,
    {
      scope: "help" | "localRelay" | "remoteRelay";
      conversationId: string;
      senderId?: string;
      projectId: string;
      seenAt: number;
      lastCallAt?: number;
      identity: string;
    }
  >;

  /**
   * Per-project visibility for INSTALLED (global) plugins: which manifest ids
   * are hidden by default, plus each project's explicit answers, which win in
   * either direction. Absence everywhere means visible.
   *
   * Kept here rather than in the project's own repository on purpose: which
   * plugins one person wants surfaced in one checkout is not a fact about the
   * project, and committing it would push a personal choice onto everyone who
   * clones it. Same additive-key convention as `projectPluginTrust` above.
   */
  projectPluginVisibility?: {
    defaultHiddenPluginIds: string[];
    projectOverrides: Record<string, Record<string, boolean>>;
  };

  /**
   * Per-project answers about project plugin surface claims (§7.8): whether a
   * claimed slot shows the plugin's surface or the host's stock content, and
   * which plugin the answer was about. Keyed `projectId → slot → record`.
   *
   * Beside the trust decision rather than inside `ProjectPluginTrustRecord`:
   * the controller rewrites that record from its own memory, and a session-only
   * trust grant has no record at all to hold one. Kept out of the repository
   * for the same reason as `projectPluginVisibility`. Same additive-key
   * convention as `projectPluginTrust` above.
   */
  projectSurfaceChoices?: Record<string, ProjectSurfaceChoices>;

  /**
   * Per-project "Edit with…" answers (#13809): which file editor opens a
   * file type's Edit or Rendered mode when more than one matches. Keyed by
   * project id, then by {@link FileEditorChoiceKey}. Daintree's own settings,
   * never the repository. Same additive-key convention as above.
   */
  projectFileEditorChoices?: Record<string, FileEditorChoices>;

  /**
   * Per-project first-open layout seed (#13782): whether a project plugin's
   * `surfaces.defaultLayout` may still be applied or offered here. Keyed by
   * project id. Decided once, on the project's first hydrate on this machine,
   * so a `state.json` cleared or quarantined later can never make a project
   * look new again. Same additive-key convention as above.
   */
  projectLayoutSeeds?: Record<string, ProjectLayoutSeedRecord>;

  /**
   * Per-project application welcomes the user skipped or finished (#14106):
   * project id → declaring plugin's manifest id → welcome tour id → record.
   * See `services/plugin/projectApplicationWelcomes.ts`. Same additive-key
   * convention as above.
   */
  projectApplicationWelcomes?: Record<string, Record<string, Record<string, ProjectWelcomeRecord>>>;

  /**
   * Per-project launcher groups the user hid (#13788): plugin instance ids
   * whose launch entries this project's launcher leaves out. Keyed by project
   * id. Daintree's own settings, never the repository, and separate from
   * `projectPluginVisibility` — hiding a plugin's rows hides nothing else it
   * contributes. Same additive-key convention as above.
   */
  projectHiddenLaunchGroups?: Record<string, string[]>;

  /**
   * Per-project skipped plugin setup steps (#13824): project id → plugin
   * instance id → the `contributes.setup` step ids the user skipped there.
   * Whether a step is done is never stored. Read and written only through
   * `services/plugin/projectPluginSetupSkips.ts`. Daintree's own settings,
   * never the repository. Same additive-key convention as above.
   */
  projectPluginSetupSkips?: Record<string, Record<string, string[]>>;

  /**
   * Per-project plugin connection bindings (#14102): project id → plugin
   * instance id → which connection that project uses. A reference only — the
   * tokens stay in the owning instance's account file. Read and written only
   * through `services/plugin/pluginAccountBindings.ts`. Same additive-key
   * convention as above.
   */
  projectPluginAccountBindings?: Record<
    string,
    Record<string, { connectionId: string; source: "own" | "machine" }>
  >;

  /**
   * Plugin instance ids whose toasts and notifications the user silenced
   * (#13818). A project plugin's instance id names its project, so its silence
   * is that project's alone. Read and written only through
   * `services/plugin/pluginNotificationSilences.ts`. Daintree's own settings,
   * never the repository. Same additive-key convention as above.
   */
  pluginNotificationSilences?: string[];

  /**
   * Plugin catalogs the person added beside Daintree's own (#17434), as
   * normalized `https://` URLs in the order they were added. This machine's
   * own settings, never a repository's, so a pull can't add one. Read and
   * written only through `services/plugin/pluginCatalogSources.ts`, which
   * checks each value again on every read. Same additive-key convention as
   * above.
   */
  pluginCatalogSources?: string[];

  /**
   * Plugin search providers the user turned off in the quick switcher
   * (#13792), as `{pluginId}.{provider id}` keys. One list serves both scopes:
   * a project plugin's instance id already names its project, so its key is
   * per project, and an installed plugin's is global. Same additive-key
   * convention as above.
   */
  hiddenSearchProviders?: string[];

  /**
   * Plugin instance ids whose `@` context providers the user switched off
   * (#13795). An installed plugin's id spans every project; a project plugin's
   * embeds its project, so its switch is that project's alone. Daintree's own
   * settings, never the repository. Same additive-key convention as above.
   */
  pluginContextProvidersOff?: string[];

  /**
   * Plugin instance ids whose worktree delete notes the user turned off
   * (#13805). Read and written only through
   * `services/plugin/pluginWorktreeDeleteNoteMutes.ts`. Same scoping and
   * additive-key convention as `pluginNotificationSilences`.
   */
  pluginWorktreeDeleteNoteMutes?: string[];

  /**
   * Per-project presentation profiles (#13771): the levels the user set or
   * accepted for each built-in surface, and their answer to the repository's
   * `.daintree/presentation.json` suggestion. Read and written only through
   * `services/projectPresentation/profileStore.ts`, which validates every
   * entry. Out of the repository for the same reason as
   * `projectPluginVisibility`. Same additive-key convention as
   * `projectPluginTrust` above.
   */
  projectPresentation?: Record<
    string,
    {
      levels?: Record<string, string>;
      /** Suggestion hash → answer, the most recent few (`profileStore.ts`). */
      suggestionAnswers?: Record<string, { answer: "accepted" | "declined"; decidedAt: number }>;
      /** Bumped on every write; views drop snapshots older than one they hold. */
      revision?: number;
    }
  >;

  /**
   * Per-workspace custom worktree titles (#14022): worktree id → title, or
   * `null` for one the user cleared, kept so a view's stale localStorage copy
   * can't bring it back. Read and written only through
   * `services/worktreeCustomTitles.ts`, which validates every entry. Same
   * additive-key convention as `projectPresentation`.
   */
  worktreeCustomTitles?: Record<
    string,
    {
      titles?: Record<string, string | null>;
      /** Bumped on every write; views drop snapshots older than one they hold. */
      revision?: number;
    }
  >;

  /**
   * Plugin agent-tool access, read and written only through
   * `services/pluginAgentMcp/projectEnablement.ts`: the per-endpoint answers
   * given before access levels (`projectAgentMcpEnablement`, read-only now),
   * the per-project access level, and an installed plugin's level for every
   * project. Out of the repository for the same reason as
   * `projectPluginVisibility`. Same additive-key convention as
   * `projectPluginTrust` above.
   */
  projectAgentMcpEnablement?: Record<
    string,
    Record<string, Record<string, { decidedAt: number; enabled?: boolean }>>
  >;
  projectAgentMcpAccess?: Record<
    string,
    Record<string, { decidedAt: number; access: "off" | "read-only" | "read-write" | null }>
  >;
  pluginAgentMcpAccess?: Record<
    string,
    { decidedAt: number; access: "off" | "read-only" | "read-write" | null }
  >;
  /**
   * How much of each plugin's agent tools the project's Daintree Assistant may
   * use, capped at the project's own access. Answered by the user alone: no
   * repository default and no all-projects answer reach it.
   */
  projectAssistantAgentMcpAccess?: Record<
    string,
    Record<string, { decidedAt: number; access: "off" | "read-only" | "read-write" }>
  >;

  /**
   * Workspaces the user asked to keep resident in the project-view cache
   * (#12313), keyed by workspace id — a project's 64-hex id or a scratch
   * workspace's UUID, the same vocabulary `ProjectViewManager.views` and an MCP
   * session binding use.
   *
   * A grant, not a floor: it orders the workspace last in the eviction
   * candidate queue, so a grant is surrendered only once every ungranted
   * candidate is gone. That ordering is the whole mechanism — residency never
   * carries the cache over the user's configured cap, because a candidate is
   * always available to take, and a forced critical reclaim (`effectiveMax`
   * collapsed to 1) takes the grants along with everything else. The client
   * cannot set this — only the user, through project settings.
   *
   * Additive key with no numbered migration, matching `projectPluginTrust`
   * above: every read goes through `?? {}`, and only an exact `true` counts, so
   * a stale entry for a deleted workspace grants nothing.
   */
  workspaceKeepResident?: Record<string, true>;

  /**
   * Dev-preview panels whose server the user stopped and hasn't started since
   * (#13169). Owned by `DevPreviewSessionService`, which refuses automatic
   * ensures for these panels so Stop survives remounts and relaunch. Additive
   * key with no numbered migration; entries are validated on load.
   */
  devPreviewUserStopped?: DevPreviewUserStoppedRecord[];
  /**
   * Hosts this client can attach to, and the ids of hosts removed from this
   * device (never reused). Device-owned: never synced between machines.
   */
  remoteHosts?: {
    hosts: HostDescriptor[];
    retiredIds?: string[];
    /** Host id → when a window last landed there; "local" is this machine. */
    lastUsed?: Record<string, number>;
    /** Host id → the last complete SSH host-key reading per listener (#18259). */
    sshHostKeys?: Record<
      string,
      {
        connection: import("../shared/types/remoteHosts.js").HostConnection;
        listeners: import("../shared/types/ipc/remoteHosts.js").HostSshListenerBaseline[];
      }
    >;
  };
  /**
   * Cloud accounts (never their keys, which live in the keychain-sealed
   * credential file) and the bindings that tie a host to a provider machine.
   * Device-owned; additive key with no numbered migration, validated on load.
   */
  cloudHosts?: unknown;
  /**
   * Orders offer-based cloud creates placed, kept until the provider confirms
   * each closed or leased (#18230). Its own key, so a build that rewrites
   * `cloudHosts` whole never drops one. Device-owned; validated on load.
   */
  cloudCreateOrders?: unknown;
  /** This machine as a host: whether it listens for Shells and starts at login. */
  hostMode?: { enabled: boolean; startAtLogin: boolean; advertise?: boolean };
  /**
   * Answer from another device: whether its page is served, where, the
   * devices paired to it (token digests only, never the tokens) and the
   * answers they gave. Additive key with no numbered migration; entries are
   * validated on load.
   */
  deviceAnswer?: DeviceAnswerSettings;
  /**
   * Daintree Decisions (#15998): the owner's one switch, the relay this machine
   * talks to, and its ids there. Never a secret. Additive key with no numbered
   * migration: absent reads as off, and every read goes through
   * `sanitizeDecisionsSettings`.
   */
  decisions?: DecisionsSettings;
  /**
   * This machine as a Remote Host enrolled in its owner's Decisions (#16022):
   * the enrollment's public half, so startup can tell it runs Decisions for
   * its own panes without opening the sealed keys. Never a secret, and never
   * a switch of its own: the owner's Shell turns it off and on. Additive key
   * with no numbered migration; absent means not enrolled.
   */
  decisionsHost?: DecisionsHostRecord;
  /**
   * The external editor a project with no saved editor of its own launches
   * (#16162). This machine's, since the editor runs where you sit. Additive key
   * with no numbered migration: absent means automatic selection, and every
   * read goes through `readDefaultEditor`.
   */
  defaultEditor?: EditorConfig;
  /** Client-side behaviour while a window is attached to a remote host. */
  remoteHostsPreferences?: { interceptCtrlVImages: boolean };
  /**
   * The person's answers, on this machine, about a host's plugin reading or
   * writing this machine's clipboard: host id → plugin instance id → access →
   * decision. Additive key with no numbered migration; a missing entry means
   * the question has not been asked.
   */
  remoteHostPluginClipboardGrants?: Record<
    string,
    Record<string, Partial<Record<"read" | "write", "allow" | "deny">>>
  >;
  /**
   * The host plugins this machine lets run their view code here: host id →
   * plugin instance id → the digest of the exact bundle allowed (the host's
   * list of the plugin's files and their sha256). Additive key with no
   * numbered migration; a missing or malformed entry means not allowed.
   */
  remoteHostPluginViewConsent?: Record<string, Record<string, { digest: string }>>;
}

const storeOptions = {
  defaults: {
    _schemaVersion: 0,
    terminalConfig: {
      scrollbackLines: 1000,
      performanceMode: false,
      hybridInputEnabled: true,
      hybridInputAutoFocus: true,
      screenReaderMode: "auto" as const,
      osc52ClipboardEnabled: false,
    },
    // Defaults ON, unlike the opt-in lifecycle toggles around it: every editor
    // that restores a session at all does it without being asked, and the cost
    // here is bounded by the warm-view ceiling rather than by how many projects
    // the user has.
    sessionRestore: {
      enabled: true,
    },
    windowOpening: {
      openFoldersInNewWindow: DEFAULT_OPEN_FOLDERS_IN_NEW_WINDOW,
    },
    // On while plugged in, which is how it always behaved; off on battery, where
    // an unattended laptop that never idle-sleeps drains itself.
    keepAwake: {
      enabled: true,
      onBattery: false,
    },
    idleTerminalNotify: {
      enabled: true,
      thresholdMinutes: 60,
    },
    idleTerminalDismissals: {},
    idleTerminalNotifiedAt: {},
    parkedRuns: {},
    snoozedRuns: {},
    // Auto-close defaults OFF: it's a structural change to project lifecycle
    // (frees the renderer + workspace host), so users opt in. 15-min default
    // threshold matches the issue spec.
    idleBackgroundAutoClose: {
      enabled: false,
      thresholdMinutes: 15,
      includeIdleShells: false,
      idleShellThresholdMinutes: 60,
    },
    hostIdle: {
      idleAfterMinutes: DEFAULT_HOST_IDLE_MINUTES,
    },
    // Background plugin update checks default OFF (#10893): a periodic network
    // re-fetch of every URL-installed plugin is an opt-in behavior, not a default.
    pluginBackgroundUpdateCheck: {
      enabled: false,
      lastCheckedAt: null,
    },
    appState: {
      sidebarWidth: 350,
      focusMode: false,
      terminals: [],
      recipes: [],
      hasSeenWelcome: false,
      panelGridConfig: { strategy: "automatic" as const, value: 3 },
    },
    userConfig: {},
    worktreeConfig: {
      pathPattern: "{parent-dir}/{base-folder}-worktrees/{branch-slug}",
    },
    agentSettings: DEFAULT_AGENT_SETTINGS,
    notificationSettings: {
      enabled: true,
      completedEnabled: false,
      waitingEnabled: true,
      soundEnabled: false,
      completedSoundFile: "complete.wav",
      waitingSoundFile: "waiting.wav",
      escalationSoundFile: "ping.wav",
      waitingEscalationEnabled: false,
      waitingEscalationDelayMs: 180_000,
      workingPulseEnabled: false,
      workingPulseSoundFile: "pulse.wav",
      uiFeedbackSoundEnabled: false,
      flashEnabled: false,
      quietHoursEnabled: false,
      quietHoursStartMin: 22 * 60,
      quietHoursEndMin: 8 * 60,
      quietHoursWeekdays: [],
      groupByContext: false,
    },
    userAgentRegistry: {},
    agentUpdateSettings: {
      autoCheck: true,
      checkFrequencyHours: 24,
      lastAutoCheck: null,
    },
    keybindingOverrides: {
      overrides: {},
    },
    projectEnv: {},
    globalEnvironmentVariables: {},
    appAgentConfig: DEFAULT_APP_AGENT_CONFIG,
    canopyMode: "on" as const,
    worktreeIssueMap: {},
    wslGitByWorktree: {},
    rosettaWarningDismissed: false,
    appTheme: {},
    privacy: {
      telemetryLevel: "off" as const,
      hasSeenPrompt: false,
      logRetentionDays: 30 as const,
    },
    agentSessionHistory: {
      retentionDays: 30 as const,
    },
    voiceInput: {
      enabled: false,
      openaiApiKey: "",
      deepgramApiKey: "",
      xaiApiKey: "",
      anthropicApiKey: "",
      language: "en",
      dictionary: [],
      transcriptionProvider: "openai",
      transcriptionModel: "gpt-live-transcribe",
      correctionEnabled: true,
      correctionProvider: "openai",
      correctionModel: "gpt-6.1-terra",
      correctionCustomInstructions: "",
      paragraphingStrategy: "spoken-command",
      resolveFileLinks: true,
      deviceId: "",
      deviceLabel: "",
      organizationId: "",
      projectId: "",
      recordingMode: "tap-or-hold",
      suggestedDictionary: [],
      dismissedSuggestions: [],
      learnFromCorrections: true,
    },
    mcpServer: {
      enabled: false,
      port: 45454,
      apiKey: "",
      auditEnabled: true,
      auditMaxRecords: MCP_AUDIT_DEFAULT_MAX_RECORDS,
      abusePolicyEnabled: false,
      abusePolicyMaxDenials: 5,
      abusePolicyWindowMs: 60_000,
    },
    helpAssistant: {
      docSearch: true,
      daintreeControl: true,
      runbookSearch: true,
      tier: "core" as const,
      bypassPermissions: false,
      auditRetention: 7 as const,
    },
    pendingErrors: [],
    mergedWorktreeRemovalReceipts: [],
    errorFingerprints: {},
    gpu: {
      hardwareAccelerationDisabled: false,
    },
    crashRecovery: {
      autoRestoreOnCrash: true,
    },
    onboarding: {
      schemaVersion: 2,
      completed: false,
      currentStep: null,
      agentSetupIds: [],
      firstRunToastSeen: false,
      newsletterPromptSeen: false,
      waitingNudgeSeen: false,
      seenAgentIds: [],
      availabilityFirstSeen: {},
      welcomeCardDismissed: false,
      setupBannerDismissed: false,
      checklist: {
        dismissed: false,
        celebrationShown: false,
        items: {
          openedProject: false,
          launchedAgent: false,
          createdWorktree: false,
          ranSecondParallelAgent: false,
        },
      },
      tours: {},
      tourMuted: false,
    },
    orchestrationMilestones: {},
    shortcutHintCounts: {},
    shortcutHintHoveredKeys: [],
    forgeEnableDismissedPaths: {},
    updateChannel: "stable" as const,
    lastUpdateCheck: null,
    logLevelOverrides: {},
    plugins: {
      disabled: [],
      auditEnabled: true,
      auditMaxRecords: PLUGIN_AUDIT_DEFAULT_MAX_RECORDS,
      installed: {},
    },
    forgeAudit: {
      auditEnabled: true,
      auditMaxRecords: FORGE_AUDIT_DEFAULT_MAX_RECORDS,
    },
    runHistory: {},
    pluginMcpAudit: {
      auditEnabled: true,
      auditMaxRecords: PLUGIN_MCP_AUDIT_DEFAULT_MAX_RECORDS,
    },
    pluginMcpConsent: {},
    pluginMcpConfig: {
      maxToolsPerSession: PLUGIN_MCP_DEFAULT_MAX_TOOLS_PER_SESSION,
    },
    pluginCapabilityConsent: {},
    projectPluginTrust: {},
    projectSurfaceChoices: {},
    projectFileEditorChoices: {},
    projectLayoutSeeds: {},
    projectApplicationWelcomes: {},
    projectHiddenLaunchGroups: {},
    projectPluginSetupSkips: {},
    projectPluginAccountBindings: {},
    pluginNotificationSilences: [],
    pluginCatalogSources: [],
    hiddenSearchProviders: [],
    pluginContextProvidersOff: [],
    pluginWorktreeDeleteNoteMutes: [],
    projectPresentation: {},
    worktreeCustomTitles: {},
    projectAgentMcpEnablement: {},
    projectAgentMcpAccess: {},
    pluginAgentMcpAccess: {},
    projectAssistantAgentMcpAccess: {},
    workspaceKeepResident: {},
  },
  cwd: process.env.DAINTREE_USER_DATA,
};

function getElectronUserDataPath(): string | undefined {
  try {
    // Dynamic require to avoid breaking tests that mock electron
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require("electron");
    return electron.app?.getPath("userData");
  } catch {
    return undefined;
  }
}

function resolveConfigPath(cwd: string | undefined): string | null {
  const dir = cwd ?? getElectronUserDataPath();
  if (!dir) return null;
  return path.join(dir, "config.json");
}

// On the valid path, `rawBuffer` carries the bytes already read here so the
// caller can use them as the pre-construction wipe-detection snapshot instead
// of reading config.json a second time, and `parsed` carries their parse so an
// unchanged file can seed the store's value cache without a third parse. Both
// are absent only on the fail-open branch below, where no usable bytes were
// obtained.
type ConfigPreflightResult =
  | { status: "valid"; rawBuffer?: Buffer; parsed?: Record<string, unknown> }
  | { status: "missing" }
  | { status: "corrupt" };

function preflightValidateConfig(configPath: string): ConfigPreflightResult {
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, "utf8");
  } catch {
    // existsSync only on the failure path, so a present file costs one read.
    return fs.existsSync(configPath) ? { status: "valid" } : { status: "missing" };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { status: "corrupt" };
    }
    // Re-encode the bytes preflight just decoded so the caller can use them as
    // the pre-construction wipe snapshot without reading the file again. For
    // well-formed UTF-8 (BOM-free — a BOM throws SyntaxError above) this is
    // byte-identical to fs.readFileSync(configPath) raw. The lone edge is a
    // file with invalid UTF-8 byte sequences that still parses as JSON: those
    // bytes round-trip through U+FFFD, so rawBuffer matches what electron-store
    // itself decodes and rewrites — which is exactly what detectStoreWipe needs.
    return {
      status: "valid",
      rawBuffer: Buffer.from(raw, "utf8"),
      parsed: parsed as Record<string, unknown>,
    };
  } catch (err) {
    if (err instanceof SyntaxError) return { status: "corrupt" };
    return { status: "valid" };
  }
}

function quarantineCorruptConfig(configPath: string): string | null {
  try {
    const quarantinePath = `${configPath}.corrupted.${Date.now()}`;
    fs.renameSync(configPath, quarantinePath);
    // The quarantined file inherits the original (potentially 0o644) inode mode
    // and may contain partial secrets; tighten before it lingers on disk.
    tightenFilePermissions(quarantinePath);
    console.log(`[Store] Quarantined corrupt config to ${quarantinePath}`);
    return quarantinePath;
  } catch (err) {
    console.warn("[Store] Failed to quarantine corrupt config:", err);
    return null;
  }
}

function restoreFromBackup(configPath: string): boolean {
  const backupPath = `${configPath}.bak`;
  try {
    if (!fs.existsSync(backupPath)) return false;
    const raw = fs.readFileSync(backupPath, "utf8");
    JSON.parse(raw);
    fs.copyFileSync(backupPath, configPath);
    // copyFileSync's mode propagation varies across platforms/filesystems and
    // a subsequent Store constructor failure would leave the restored file at
    // the backup's original mode — tighten unconditionally.
    tightenFilePermissions(configPath);
    console.log("[Store] Restored config from backup");
    return true;
  } catch {
    console.warn("[Store] Backup is missing or corrupt, cannot restore");
    return false;
  }
}

function refreshBackup(configPath: string): void {
  try {
    if (fs.existsSync(configPath)) {
      const backupPath = `${configPath}.bak`;
      fs.copyFileSync(configPath, backupPath);
      tightenFilePermissions(backupPath);
    }
  } catch (err) {
    console.warn("[Store] Failed to create config backup:", err);
  }
}

// Restrict the user-data store file (and its sidecar backup) to owner-only
// read/write. The store persists secrets — github tokens, voice/MCP API keys —
// and conf's default 0o666 lands at 0o644 after the typical umask, leaving the
// file world-readable on multi-user macOS/Linux machines. Windows ignores
// POSIX mode bits, so the platform guard keeps the call a no-op there.
function tightenFilePermissions(filePath: string): void {
  if (process.platform === "win32") return;
  if (!filePath) return;
  try {
    if (!fs.existsSync(filePath)) return;
    fs.chmodSync(filePath, 0o600);
  } catch (err) {
    console.warn("[Store] Failed to tighten file permissions:", filePath, err);
  }
}

function readRawSnapshot(filePath: string): Buffer | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return fs.readFileSync(filePath);
  } catch {
    return null;
  }
}

// A "wipe" is an electron-store rewrite that loses user data (clearInvalidConfig
// path). A "merge" is an electron-store rewrite that adds missing default keys
// while preserving every user value. Byte-equality cannot tell them apart, so
// we parse pre/post and check whether every key from pre survives in post with
// an identical value. Any dropped or changed user value means the file was
// wiped.
function detectStoreWipe(pre: Buffer, post: Buffer | null): boolean {
  if (post === null) return true;
  if (pre.equals(post)) return false;
  let preObj: unknown;
  let postObj: unknown;
  try {
    preObj = JSON.parse(pre.toString("utf8"));
  } catch {
    // Pre-content was not parseable JSON; preflight should have caught this,
    // but if we got here the safest move is to treat the rewrite as a wipe.
    return true;
  }
  try {
    postObj = JSON.parse(post.toString("utf8"));
  } catch {
    return true;
  }
  if (typeof preObj !== "object" || preObj === null || Array.isArray(preObj)) {
    return false;
  }
  if (typeof postObj !== "object" || postObj === null || Array.isArray(postObj)) {
    return true;
  }
  const preRecord = preObj as Record<string, unknown>;
  const postRecord = postObj as Record<string, unknown>;
  for (const key of Object.keys(preRecord)) {
    if (!Object.prototype.hasOwnProperty.call(postRecord, key)) return true;
    if (JSON.stringify(preRecord[key]) !== JSON.stringify(postRecord[key])) return true;
  }
  return false;
}

function createInMemoryFallback(): Store<StoreSchema> {
  const memoryStore = new Map();
  return {
    get: (key: string) => memoryStore.get(key),
    set: (key: string, value: unknown) => memoryStore.set(key, value),
    delete: (key: string) => memoryStore.delete(key),
    has: (key: string) => memoryStore.has(key),
    clear: () => memoryStore.clear(),
    store: {},
    path: "",
  } as unknown as Store<StoreSchema>;
}

let pendingSettingsRecovery: SettingsRecovery | null = null;

export function consumePendingSettingsRecovery(): SettingsRecovery | null {
  const value = pendingSettingsRecovery;
  pendingSettingsRecovery = null;
  return value;
}

export function _resetPendingSettingsRecovery(): void {
  pendingSettingsRecovery = null;
}

let storeInstance: Store<StoreSchema> | undefined;

// Options that change how conf turns the file into its `store` (validation,
// decryption, a custom parser, migrations). Any of them rules out standing in
// for conf's read with preflight's plain JSON.parse.
const CACHE_SEED_BLOCKING_OPTIONS = [
  "schema",
  "encryptionKey",
  "serialize",
  "deserialize",
  "migrations",
] as const;

/**
 * The snapshot conf's `store` getter would return for a file preflight parsed,
 * or null when that can't be reproduced exactly. conf hands back a
 * null-prototype copy of the parsed root with its `__internal__` bookkeeping
 * detached; a key that could spell that bookkeeping through dot-prop paths or
 * escapes declines seeding rather than re-implementing conf's key parser.
 */
function confSnapshotFromPreflight(
  storeOpts: object,
  parsed: Record<string, unknown>
): Record<string, unknown> | null {
  const confOptions = storeOpts as Record<string, unknown>;
  if (CACHE_SEED_BLOCKING_OPTIONS.some((option) => confOptions[option] !== undefined)) {
    return null;
  }
  for (const key of Object.keys(parsed)) {
    if (key.includes("__internal__") || key.includes("\\")) return null;
  }
  return Object.assign(Object.create(null) as Record<string, unknown>, parsed);
}

/**
 * Drop the cached store snapshot. The proxy invalidates automatically for all
 * mutations routed through it; this export exists for the rare paths that
 * replace config.json behind electron-store's back (MigrationRunner's
 * restore-from-backup file swap) and for tests.
 */
export function invalidateStoreValueCache(): void {
  primaryStore.invalidate();
}

/** Dot-path lookup mirroring conf's `accessPropertiesByDotNotation` reads. */
function getCachedValue(snapshot: Record<string, unknown>, key: string): unknown {
  let node: unknown = snapshot;
  for (const part of key.split(".")) {
    if (node === null || typeof node !== "object" || !Object.hasOwn(node, part)) {
      return undefined;
    }
    node = (node as Record<string, unknown>)[part];
  }
  return node;
}

const WRITE_THROUGH_SEGMENT = /^[A-Za-z_$][\w$]*$/;
const WRITE_THROUGH_EXCLUDED = new Set(["__internal__", "__proto__", "prototype", "constructor"]);

/**
 * Path segments for a `set(key, value)` the proxy can apply to its snapshot
 * with the same result as conf's dot-prop `setProperty`, or null to fall back
 * to conf. Only plain identifier segments qualify: escapes, bracket indices,
 * numeric (array-coercing) segments, reserved keys and object-form sets keep
 * conf's own parsing, and invalid values keep conf's own errors.
 */
function writeThroughSegments(key: unknown, value: unknown): string[] | null {
  if (typeof key !== "string") return null;
  if (value === undefined || typeof value === "function" || typeof value === "symbol") {
    return null;
  }
  const segments = key.split(".");
  for (const segment of segments) {
    if (!WRITE_THROUGH_SEGMENT.test(segment) || WRITE_THROUGH_EXCLUDED.has(segment)) return null;
  }
  return segments;
}

/**
 * Copy-on-write walk mirroring dot-prop's `setProperty` for identifier
 * segments: objects along the path are copied (own properties only, prototype
 * kept) so the previous snapshot is never mutated, and a missing or primitive
 * intermediate becomes a fresh object. Returns the new root and the object
 * that receives the leaf, or null to let conf handle a path through an array
 * (whose named properties JSON drops) or an inherited property.
 */
function copyPathForSet(
  base: Record<string, unknown>,
  segments: string[]
): { root: Record<string, unknown>; parent: Record<string, unknown> } | null {
  const copy = (node: object): Record<string, unknown> =>
    Object.setPrototypeOf(Object.fromEntries(Object.entries(node)), Object.getPrototypeOf(node));
  const root = copy(base);
  let parent = root;
  for (const segment of segments.slice(0, -1)) {
    const existing = parent[segment];
    if (Array.isArray(existing)) return null;
    if (existing !== undefined && !Object.hasOwn(parent, segment)) return null;
    const child = existing !== null && typeof existing === "object" ? copy(existing) : {};
    parent[segment] = child;
    parent = child;
  }
  return { root, parent };
}

/**
 * Refreshing the `.bak` copy (and tightening its permissions) is recovery
 * housekeeping, not boot-critical work — but it ran synchronously inside
 * `initializeStore()` on the bootstrap critical path. `initializeStore()` now
 * stashes the work here and `bootstrap.ts` schedules it after main.js has
 * loaded. Until it runs, the previous session's `.bak` remains valid for
 * corrupt-config recovery, so the deferral window loses nothing.
 */
let deferredBackupTask: (() => void) | null = null;

export function runDeferredStoreBackup(): void {
  const task = deferredBackupTask;
  deferredBackupTask = null;
  task?.();
}

/**
 * True when no config.json existed on disk when initializeStore() ran — a
 * brand-new install (or wiped profile). The migration runner uses this to
 * stamp the latest schema version directly instead of replaying the full
 * migration chain against an empty store, which costs one atomic config
 * write per migration on the boot-critical path. Defaults to false so any
 * ambiguous state (in-memory fallback, unresolved path) takes the safe
 * migrate-everything route.
 */
let storeWasFreshAtBoot = false;

export function wasStoreFreshAtBoot(): boolean {
  return storeWasFreshAtBoot;
}

export function initializeStore(options: typeof storeOptions = storeOptions): Store<StoreSchema> {
  if (storeInstance) return storeInstance;

  const configPath = resolveConfigPath(options.cwd);
  const preflight = configPath ? preflightValidateConfig(configPath) : null;
  storeWasFreshAtBoot = preflight?.status === "missing";
  if (preflight?.status === "corrupt") {
    console.warn("[Store] Detected corrupt config.json");
    const quarantinedPath = quarantineCorruptConfig(configPath!) ?? undefined;
    const restored = restoreFromBackup(configPath!);
    pendingSettingsRecovery = restored
      ? { kind: "restored-from-backup", quarantinedPath }
      : { kind: "reset-to-defaults", quarantinedPath };
  }

  try {
    // Reuse the bytes preflight already read on the valid path; the corrupt
    // branch mutated the file (quarantine + restore), so fall through to a
    // fresh read there so the snapshot reflects the post-recovery bytes.
    const preSnapshot =
      preflight?.status === "valid" && preflight.rawBuffer
        ? preflight.rawBuffer
        : configPath
          ? readRawSnapshot(configPath)
          : null;
    const created = new Store<StoreSchema>({
      ...options,
      clearInvalidConfig: true,
      configFileMode: 0o600,
    });
    const postSnapshot = configPath ? readRawSnapshot(configPath) : null;
    const wipedDuringConstruction =
      preSnapshot !== null && detectStoreWipe(preSnapshot, postSnapshot);
    // Byte-identical bytes before and after construction mean conf neither
    // cleared nor rewrote the file, so preflight's parse is what the first
    // store.get() would otherwise read and parse a third time.
    const cacheSeed =
      preflight?.status === "valid" &&
      preflight.parsed &&
      preflight.rawBuffer &&
      postSnapshot !== null &&
      preflight.rawBuffer.equals(postSnapshot)
        ? confSnapshotFromPreflight(options, preflight.parsed)
        : null;
    if (wipedDuringConstruction) {
      console.warn(
        "[Store] electron-store silently replaced config.json during construction; preserving .bak"
      );
      // Don't clobber a more specific recovery state already set by preflight.
      if (pendingSettingsRecovery === null) {
        pendingSettingsRecovery = { kind: "reset-to-defaults" };
      }
    }
    // Migrate existing 0o644 files (created before configFileMode landed) to
    // 0o600 even when the user never triggers a write this session. The live
    // config carries secrets, so this stays synchronous; the .bak refresh and
    // its chmod are deferred off the boot path (see runDeferredStoreBackup).
    tightenFilePermissions(created.path);
    const configFilePath = created.path;
    deferredBackupTask = () => {
      // Wipe detection above means the on-disk config no longer reflects the
      // user's data — never overwrite the last-good .bak with it.
      if (!wipedDuringConstruction) {
        refreshBackup(configFilePath);
      }
      tightenFilePermissions(`${configFilePath}.bak`);
    };
    storeInstance = created;
    if (cacheSeed) primaryStore.seed(cacheSeed);
    return created;
  } catch (error) {
    console.warn("[Store] Failed to initialize electron-store, using in-memory fallback:", error);
    pendingSettingsRecovery = { kind: "reset-to-defaults" };
    // An unreadable/unwritable config path can look "fresh" (existsSync false)
    // while real data still exists on disk. The in-memory fallback is an
    // ambiguous state — never let it claim the fresh-install migration
    // fast path.
    storeWasFreshAtBoot = false;
    const fallback = createInMemoryFallback();
    storeInstance = fallback;
    return fallback;
  }
}

export function _resetStoreInstance(): void {
  storeInstance = undefined;
  primaryStore.invalidate();
  deferredBackupTask = null;
  storeWasFreshAtBoot = false;
}

export function _peekStoreInstance(): Store<StoreSchema> | undefined {
  return storeInstance;
}

function getOrLazyInitInstance(): Store<StoreSchema> {
  // In production, bootstrap.ts calls initializeStore() explicitly before
  // any module reads the store, so this branch is unreachable. The lazy
  // fallback exists for tests that import services using `store` without
  // mocking it: they get the in-memory fallback that the previous
  // module-load `export const store = initializeStore()` provided implicitly.
  return storeInstance ?? initializeStore();
}

/**
 * Batched read-mutate-set helpers for `wslGitByWorktree` (#9926). Every
 * `store.set("wslGitByWorktree", …)` re-serializes the whole electron-store
 * file, and `set(undefined)` throws on electron-store v11 — so per-key writes
 * or `delete` is not safe. The host drives both the per-removal and
 * bulk-load self-heal paths, so the host emits `clear-wsl-git-opt-in` events
 * and main invokes these helpers from `WorkspaceHostEventRouter`.
 *
 * Legacy persisted entries may have been written with mixed-case UNC paths
 * (Windows is case-insensitive but the in-memory map is keyed by whatever
 * the renderer sent). The lookup here is case-insensitive on win32 so a host
 * emit with the canonical lowercase form still finds the legacy key.
 */
export function clearWslGitEntry(worktreeId: string): void {
  if (typeof worktreeId !== "string" || !worktreeId) return;
  const current = store.get("wslGitByWorktree");
  if (!current || typeof current !== "object") return;
  const map = current as Record<string, { enabled: boolean; dismissed: boolean }>;

  // Prefer an exact match; fall back to case-insensitive on win32 for legacy
  // mixed-case keys. POSIX stays case-sensitive — the in-memory host key is
  // also case-sensitive there, so a mismatch would be a real bug, not a
  // legacy artifact.
  let matchedKey: string | undefined;
  if (Object.prototype.hasOwnProperty.call(map, worktreeId)) {
    matchedKey = worktreeId;
  } else if (process.platform === "win32") {
    const target = worktreeId.toLowerCase();
    matchedKey = Object.keys(map).find((k) => k.toLowerCase() === target);
  }
  if (!matchedKey) return;

  const next = { ...map };
  delete next[matchedKey];
  // Always write the full (possibly empty) object — never `undefined` — so
  // electron-store v11 doesn't throw and the on-disk shape stays consistent.
  store.set("wslGitByWorktree", next);
}

export function writeWslGitMap(
  map: Record<string, { enabled: boolean; dismissed: boolean }>
): void {
  const safe = map && typeof map === "object" ? map : {};
  store.set("wslGitByWorktree", safe);
}

/**
 * Methods that mutate the backing file. The proxy nulls the value cache
 * before delegating (or, for a write-through `set`, replaces it with the
 * written snapshot) so a same-tick read after a write never sees stale data.
 * Every production write goes through this proxy — it is the module's only
 * exported handle — so proxy-level invalidation is the primary (and
 * sufficient) path; `invalidateStoreValueCache()` covers the lone file-swap
 * bypass in MigrationRunner.
 */
const STORE_MUTATING_METHODS = new Set(["set", "delete", "clear", "reset", "appendToArray"]);

/**
 * A lazy proxy over a conf store that keeps an in-memory snapshot of its file,
 * so a `get()` doesn't re-read and re-parse it on Main's thread. conf's own
 * `cache` option can't stand in: it drops its cache on every write, so the next
 * read goes back to disk, and the values it hands out are frozen. The snapshot
 * is populated lazily on the first read and serves all subsequent reads from
 * memory. Plain `set(key, value)` calls are written through (the snapshot is
 * replaced with the one conf just wrote); every other mutation invalidates
 * synchronously BEFORE it is delegated (main is single-threaded, so a pre-write
 * snapshot can never be served after the write — cf. the agentSettingsClient
 * write-window precedent). Only the main process writes these files (the
 * pty-host and workspace-host subprocesses never import this module), so no
 * cross-process invalidation channel is needed.
 */
function createCachedStoreProxy<TStore extends { path: string; store: unknown }>(
  getInstance: () => TStore,
  // Stall attribution label (#18371): conf writes the whole file synchronously.
  label: string
): {
  proxy: TStore;
  invalidate: () => void;
  seed: (snapshot: Record<string, unknown>) => void;
} {
  let valueCache: Record<string, unknown> | null = null;
  // Bumped by every mutation, so a write-through set can tell whether a nested
  // write (from a synchronous change listener) superseded its snapshot.
  let mutationEpoch = 0;
  const invalidate = () => {
    mutationEpoch++;
    valueCache = null;
  };
  // Installs a snapshot the caller has already proven equal to the file's
  // current `store`, so the first get() skips its read + parse.
  const seed = (snapshot: Record<string, unknown>) => {
    valueCache = snapshot;
  };

  const proxy = new Proxy({} as TStore, {
    get(_target, prop) {
      const instance = getInstance();
      const value = Reflect.get(instance as object, prop, instance);
      if (typeof value !== "function") return value;
      const bound = (value as (...args: unknown[]) => unknown).bind(instance);
      // Cached read path. Skipped for the in-memory fallback (path === ""),
      // whose Map-backed `store` property is always empty.
      if (prop === "get" && instance.path !== "") {
        return (key: string, defaultValue?: unknown) => {
          if (valueCache === null) {
            // One disk read + parse; every get until the next write is a memory hit.
            valueCache = instance.store as unknown as Record<string, unknown>;
          }
          const resolved = getCachedValue(valueCache, key);
          if (resolved === undefined) return defaultValue;
          // conf returns a freshly-parsed object per get; clone so a caller
          // mutating the returned value can't corrupt the shared snapshot.
          return typeof resolved === "object" && resolved !== null
            ? structuredClone(resolved)
            : resolved;
        };
      }
      if (prop === "set" && instance.path !== "") {
        // conf's own set() reads + parses the file, and nulling the snapshot
        // made the next get() read it again. Build the next snapshot from the
        // cached one and hand it to conf's public `store` setter, which keeps
        // conf's validate / atomic write / change event, and the one read of
        // the file (for its __internal__ bookkeeping) no public write skips.
        // The value is cached as its JSON round-trip so the snapshot matches
        // the bytes on disk and the caller keeps no alias into it.
        return attributeCall(label, "set", (...args: unknown[]) => {
          const segments = args.length === 2 ? writeThroughSegments(args[0], args[1]) : null;
          const target = segments
            ? copyPathForSet(
                valueCache ?? (instance.store as unknown as Record<string, unknown>),
                segments
              )
            : null;
          if (!segments || !target) {
            invalidate();
            return bound(...args);
          }
          // Serialize under the leaf key so a toJSON(key) sees what conf's
          // whole-store serialize passes it; a toJSON() returning undefined
          // leaves the key out on disk, so it is left out of the snapshot too.
          const leaf = segments[segments.length - 1]!;
          const wrapped = JSON.parse(JSON.stringify({ [leaf]: args[1] })) as Record<
            string,
            unknown
          >;
          if (Object.hasOwn(wrapped, leaf)) target.parent[leaf] = wrapped[leaf];
          else delete target.parent[leaf];
          const epoch = ++mutationEpoch;
          valueCache = null;
          (instance as unknown as { store: Record<string, unknown> }).store = target.root;
          // A change listener that wrote re-entrantly already published a newer snapshot.
          if (epoch === mutationEpoch) valueCache = target.root;
          return undefined;
        });
      }
      if (STORE_MUTATING_METHODS.has(prop as string)) {
        return attributeCall(label, prop as string, (...args: unknown[]) => {
          invalidate();
          return bound(...args);
        });
      }
      return bound;
    },
    set(_target, prop, value) {
      // Resolve first: a lazy init seeds the cache, which this write must drop.
      const instance = getInstance();
      invalidate();
      const startedAt = spanStart();
      try {
        return Reflect.set(instance as object, prop, value, instance);
      } finally {
        spanEnd(startedAt, label, "assign");
      }
    },
    has(_target, prop) {
      const instance = getInstance();
      return Reflect.has(instance as object, prop);
    },
  });

  return { proxy, invalidate, seed };
}

const primaryStore = createCachedStoreProxy(getOrLazyInitInstance, "config-store");

export const store = primaryStore.proxy;

let windowStatesInstance: Store<WindowStatesStoreSchema> | undefined;

function initializeWindowStatesStore(): Store<WindowStatesStoreSchema> {
  if (windowStatesInstance) return windowStatesInstance;
  try {
    const created = new Store<WindowStatesStoreSchema>({
      name: "window-states",
      cwd: storeOptions.cwd,
      defaults: { windowStates: {} },
      clearInvalidConfig: true,
      configFileMode: 0o600,
    });
    tightenFilePermissions(created.path);
    windowStatesInstance = created;
    return created;
  } catch (error) {
    console.warn(
      "[Store] Failed to initialize window-states store, using in-memory fallback:",
      error
    );
    const memoryStore = new Map();
    const fallback = {
      // Callers edit the map they read before saving it, so this keeps its own copies.
      get: (key: string) => structuredClone(memoryStore.get(key)),
      set: (key: string, value: unknown) => memoryStore.set(key, structuredClone(value)),
      delete: (key: string) => memoryStore.delete(key),
      has: (key: string) => memoryStore.has(key),
      clear: () => memoryStore.clear(),
      store: {},
      path: "",
    } as unknown as Store<WindowStatesStoreSchema>;
    windowStatesInstance = fallback;
    return fallback;
  }
}

// Lazy like the main `store` Proxy: defers the sync read+parse of
// window-states.json past the single-instance lock check, so a losing second
// instance never constructs it.
export const windowStatesStore = createCachedStoreProxy(
  initializeWindowStatesStore,
  "window-states-store"
).proxy;

/**
 * Where each audit ring lived in config.json up to v0.18. Migrations 022/023
 * moved them into `audit-logs.json` under the `ring` key (or left them here
 * when that store was not durable), but every owner reads SQLite
 * `audit_rings`, so `legacyAuditRingImport` brings both sources across.
 */
export const LEGACY_CONFIG_AUDIT_RINGS = [
  { parentKey: "mcpServer", field: "auditLog", ring: "mcpAuditLog" },
  { parentKey: "mcpServer", field: "turnOutcomeLog", ring: "mcpTurnOutcomeLog" },
  { parentKey: "plugins", field: "auditLog", ring: "pluginAuditLog" },
  { parentKey: "forgeAudit", field: "auditLog", ring: "forgeAuditLog" },
  { parentKey: "runHistory", field: "records", ring: "runHistoryRecords" },
  { parentKey: "pluginMcpAudit", field: "auditLog", ring: "pluginMcpAuditLog" },
] as const satisfies readonly {
  parentKey: keyof StoreSchema;
  field: string;
  ring: keyof AuditLogsStoreSchema;
}[];

/** The audit-logs.json path electron-store derives from `storeOptions.cwd`, without constructing it. */
export function resolveAuditLogsPath(): string | null {
  const cwd = storeOptions.cwd;
  if (cwd && path.isAbsolute(cwd)) return path.join(cwd, "audit-logs.json");
  const userData = getElectronUserDataPath();
  return userData ? path.join(userData, cwd ?? "", "audit-logs.json") : null;
}

export type AuditLogsFileRead =
  | { status: "missing" }
  | { status: "unreadable"; reason: string }
  | { status: "ok"; data: Record<string, unknown> };

/**
 * Read audit-logs.json raw, never through electron-store: constructing the
 * store over a corrupt or non-object file rewrites it with defaults.
 */
export function readAuditLogsFile(filePath: string): AuditLogsFileRead {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" };
    return { status: "unreadable", reason: (error as NodeJS.ErrnoException).code ?? "read failed" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: "unreadable", reason: "invalid JSON" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { status: "unreadable", reason: "not a JSON object" };
  }
  return { status: "ok", data: parsed as Record<string, unknown> };
}

/**
 * Cheap boot check for audit rings no owner reads yet: anything still at a
 * legacy config.json location (a malformed value too, so the import logs it),
 * or an audit-logs.json on disk. An in-memory config store says nothing about
 * disk, so the import waits for a durable boot.
 */
export function hasLegacyAuditRingSources(): boolean {
  if (store.path === "") return false;
  for (const { parentKey, field } of LEGACY_CONFIG_AUDIT_RINGS) {
    const parent: unknown = store.get(parentKey);
    if (parent !== null && typeof parent === "object" && field in parent) return true;
  }
  const sidecarPath = resolveAuditLogsPath();
  return sidecarPath !== null && fs.existsSync(sidecarPath);
}

let auditLogsInstance: Store<AuditLogsStoreSchema> | undefined;

function initializeAuditLogsStore(): Store<AuditLogsStoreSchema> {
  if (auditLogsInstance) return auditLogsInstance;
  try {
    // A file electron-store would reset or coerce stays as it is: the
    // fallback below makes migrations 022/023 leave the rings in config.json.
    const sidecarPath = resolveAuditLogsPath();
    const existing = sidecarPath ? readAuditLogsFile(sidecarPath) : null;
    if (existing?.status === "unreadable") {
      throw new Error(`audit-logs.json is unreadable (${existing.reason})`);
    }
    if (existing?.status === "ok") {
      const malformed = LEGACY_CONFIG_AUDIT_RINGS.find(
        ({ ring }) => ring in existing.data && !Array.isArray(existing.data[ring])
      );
      if (malformed) throw new Error(`audit-logs.json has a malformed "${malformed.ring}" ring`);
    }
    const created = new Store<AuditLogsStoreSchema>({
      name: "audit-logs",
      cwd: storeOptions.cwd,
      defaults: {
        mcpAuditLog: [],
        mcpTurnOutcomeLog: [],
        pluginAuditLog: [],
        forgeAuditLog: [],
        runHistoryRecords: [],
        pluginMcpAuditLog: [],
      },
      clearInvalidConfig: false,
      configFileMode: 0o600,
    });
    tightenFilePermissions(created.path);
    auditLogsInstance = created;
    return created;
  } catch (error) {
    console.warn("[Store] Failed to initialize audit-logs store, using in-memory fallback:", error);
    const memoryStore = new Map();
    const fallback = {
      get: (key: string) => memoryStore.get(key),
      set: (key: string, value: unknown) => memoryStore.set(key, value),
      delete: (key: string) => memoryStore.delete(key),
      has: (key: string) => memoryStore.has(key),
      clear: () => memoryStore.clear(),
      store: {},
      path: "",
    } as unknown as Store<AuditLogsStoreSchema>;
    auditLogsInstance = fallback;
    return fallback;
  }
}

// Lazy like the main `store` Proxy: only migrations 022/023 open it, on a
// profile upgrading from before v0.19. No owner reads it; the boot import
// (legacyAuditRingImport) reads the file raw and moves it into SQLite.
export const auditLogsStore = new Proxy({} as Store<AuditLogsStoreSchema>, {
  get(_target, prop) {
    const instance = initializeAuditLogsStore();
    const value = Reflect.get(instance as object, prop, instance);
    return typeof value === "function"
      ? (value as (...args: unknown[]) => unknown).bind(instance)
      : value;
  },
  set(_target, prop, value) {
    const instance = initializeAuditLogsStore();
    return Reflect.set(instance as object, prop, value, instance);
  },
  has(_target, prop) {
    const instance = initializeAuditLogsStore();
    return Reflect.has(instance as object, prop);
  },
});

export type { WindowStateEntry };

export {
  resolveConfigPath,
  preflightValidateConfig,
  quarantineCorruptConfig,
  restoreFromBackup,
  refreshBackup,
  createInMemoryFallback,
  tightenFilePermissions,
};
