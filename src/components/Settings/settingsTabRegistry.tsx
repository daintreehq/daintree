import type { ReactNode } from "react";
import { lazyWithPreload } from "@/lib/lazyWithPreload";
import {
  Blocks,
  FileCode,
  GitBranchPlus,
  History,
  LayoutGrid,
  Link,
  Mic,
  Package,
  PanelTop,
  Keyboard,
  ScrollText,
  SquareTerminal,
  Settings as SettingsIcon,
  Settings2,
  LifeBuoy,
  Bell,
  KeyRound,
  Shield,
  ArrowDownUp,
  Server,
} from "lucide-react";
import {
  CalendarClock,
  DaintreeIcon,
  DecisionsIcon,
  FolderGit2,
  GitPullRequest,
  Plug,
  McpServerIcon,
  Telescope,
  Workflow,
} from "@/components/icons";
import { BUILT_IN_AGENT_IDS } from "@shared/config/agentIds";
import { AGENT_REGISTRY } from "@shared/config/agentRegistry";
import { CANOPY_LOCAL } from "@shared/config/canopyTerms";
import { GeneralTab } from "./GeneralTab";
import { isRemoteShellSupported } from "@/lib/remoteHosts";
import { SECTION_SETTINGS } from "./settingsSectionOwners";
import { settingsOwnerOf, type SettingRef, type SettingsOwner } from "@/hooks/useSettingsOwner";
import type {
  GlobalSettingsTab,
  ProjectSettingsTab,
  SettingsScope,
  SettingsTab,
} from "./settingsTabIds";

// Boot-path consumers import the ids/validators from settingsTabIds (no
// component imports); re-export them so registry consumers are untouched.
import { scopeForTab } from "./settingsTabIds";
import { isSettingsTabAvailable } from "./settingsTabAvailability";

export { isSettingsTab, scopeForTab } from "./settingsTabIds";
export type { GlobalSettingsTab, ProjectSettingsTab, SettingsScope, SettingsTab };

// ── Entry types ─────────────────────────────────────────────────────────

export interface SettingsSectionMeta {
  /** DOM-anchor id when present; otherwise a stable virtual id for search/cache. */
  readonly id: string;
  readonly section: string;
  readonly title: string;
  readonly description: string;
  readonly keywords?: readonly string[];
  readonly subtab?: string;
  readonly subtabLabel?: string;
  readonly requiresEnabled?: {
    readonly settingId: string;
    readonly label: string;
    /** A proper noun ("Decisions"), never lowercased mid-sentence. */
    readonly keepCase?: boolean;
  };
  /** What this entry writes when it differs from its section's or its tab's. */
  readonly settings?: readonly SettingRef[];
}

export interface SettingsTabEntry {
  // Typed against the settingsTabIds tuples so an id added here without a
  // matching tuple entry fails to compile (drift guard, direction 1).
  readonly id: SettingsTab;
  readonly scope: "global" | "project";
  /**
   * What the tab's content actually writes to, when that differs from the nav scope it
   * is filed under. `integrations` lives in the global nav but every control inside it
   * saves against the current project, so the dialog's accessible name has to say
   * project or it states the wrong scope outright. Nav placement is unchanged.
   */
  readonly contentScope?: "global" | "project";
  /**
   * The settings the tab writes. Its owner is read from the settings catalog (#14694), so
   * a tab can't name a machine that isn't the one its settings live on: the header names
   * the owner they share, and a page holding both leaves each section to name its own.
   * A section or row of another owner marks itself.
   */
  readonly settings: readonly SettingRef[];
  /**
   * What each section of a mixed page writes, by the section name search lists it under,
   * so a result names the owner its heading does.
   */
  readonly sectionSettings?: Readonly<Record<string, readonly SettingRef[]>>;
  readonly group: string;
  readonly label: string;
  readonly headerTitle?: string;
  readonly icon: ReactNode;
  readonly importKind: "eager" | "lazy";
  readonly searchNavDescription?: string;
  readonly searchNavKeywords?: readonly string[];
  readonly sections?: readonly SettingsSectionMeta[];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- heterogeneous component storage
type AnyComponent = React.ComponentType<any>;

export interface LazySettingsTabEntry extends SettingsTabEntry {
  readonly importKind: "lazy";
  readonly importer: () => Promise<unknown>;
  readonly LazyComponent: AnyComponent & { readonly isLoaded?: () => boolean };
  readonly needsSubtabs?: boolean;
  readonly needsOnClose?: boolean;
  readonly needsOnSettingsChange?: boolean;
  readonly needsProjectForm?: boolean;
  readonly needsOnNavigateToTab?: boolean;
  /**
   * Hand the tab `isActive`. Visited tabs stay mounted while hidden, so a tab that
   * holds a live resource (an open mic) uses it to let go when it stops showing.
   */
  readonly needsIsActive?: boolean;
}

export interface EagerSettingsTabEntry extends SettingsTabEntry {
  readonly importKind: "eager";
  readonly Component: AnyComponent;
}

export type AnySettingsTabEntry = LazySettingsTabEntry | EagerSettingsTabEntry;

export interface ProjectSettingsTabSearchMeta {
  readonly tabLabel: string;
  readonly searchNavDescription: string;
  readonly searchNavKeywords: readonly string[];
  readonly sections?: readonly SettingsSectionMeta[];
}

// ── Lazy import thunks (module-level for referential stability) ─────────

const importAgentSettings = () => import("./AgentSettings");
const importTerminalSettingsTab = () => import("./TerminalSettingsTab");
const importTerminalAppearanceTab = () => import("./TerminalAppearanceTab");
const importTroubleshootingTab = () => import("./TroubleshootingTab");
const importCodeForgeSettingsTab = () => import("./CodeForgeSettingsTab");
const importNotificationSettingsTab = () => import("./NotificationSettingsTab");
const importLinksSettingsTab = () => import("./LinksSettingsTab");
const importKeyboardShortcutsTab = () => import("./KeyboardShortcutsTab");
const importWorktreeSettingsTab = () => import("./WorktreeSettingsTab");
const importToolbarSettingsTab = () => import("./ToolbarSettingsTab");
const importIntegrationsTab = () => import("./IntegrationsTab");
const importVoiceInputSettingsTab = () => import("./VoiceInputSettingsTab");
const importCanopySettingsTab = () => import("./CanopySettingsTab");
const importDecisionsSettingsTab = () => import("./Decisions/DecisionsSettingsTab");
const importMcpServerSettingsTab = () => import("./McpServerSettingsTab");
const importPluginActionsSettingsTab = () => import("./PluginActionsSettingsTab");
const importRunHistorySettingsTab = () => import("./RunHistorySettingsTab");
const importPluginsTab = () => import("./PluginsTab");
const importDaintreeAssistantSettingsTab = () => import("./DaintreeAssistantSettingsTab");
const importEnvironmentSettingsTab = () => import("./EnvironmentSettingsTab");
const importPrivacyDataTab = () => import("./PrivacyDataTab");
const importImportExportSettingsTab = () => import("./ImportExportSettingsTab");
const importHostsSettingsTab = () => import("./Hosts/HostsSettingsTab");
const importProjectGeneralTab = () => import("@/components/Project/GeneralTab");
const importProjectContextTab = () => import("@/components/Project/ContextTab");
const importProjectVariablesTab = () => import("@/components/Project/EnvironmentVariablesEditor");
const importProjectAutomationTab = () => import("@/components/Project/AutomationTab");
const importProjectRecipesTab = () => import("@/components/Project/RecipesTab");
const importProjectSchedulesTab = () => import("@/components/Project/ProjectSchedulesTab");
const importProjectNotificationsTab = () => import("@/components/Project/ProjectNotificationsTab");
const importProjectCodeForgeTab = () => import("@/components/Project/CodeForgeTab");
const importProjectPluginsTab = () => import("./ProjectPluginsTab");

// ── Lazy components (module-level — React requires stable lazy() refs) ──

const LazyAgentSettings = lazyWithPreload(importAgentSettings, (m) => m.AgentSettings);
const LazyTerminalSettingsTab = lazyWithPreload(
  importTerminalSettingsTab,
  (m) => m.TerminalSettingsTab
);
const LazyTerminalAppearanceTab = lazyWithPreload(
  importTerminalAppearanceTab,
  (m) => m.TerminalAppearanceTab
);
const LazyTroubleshootingTab = lazyWithPreload(
  importTroubleshootingTab,
  (m) => m.TroubleshootingTab
);
const LazyNotificationSettingsTab = lazyWithPreload(
  importNotificationSettingsTab,
  (m) => m.NotificationSettingsTab
);
const LazyLinksSettingsTab = lazyWithPreload(importLinksSettingsTab, (m) => m.LinksSettingsTab);
const LazyKeyboardShortcutsTab = lazyWithPreload(
  importKeyboardShortcutsTab,
  (m) => m.KeyboardShortcutsTab
);
const LazyWorktreeSettingsTab = lazyWithPreload(
  importWorktreeSettingsTab,
  (m) => m.WorktreeSettingsTab
);
const LazyToolbarSettingsTab = lazyWithPreload(
  importToolbarSettingsTab,
  (m) => m.ToolbarSettingsTab
);
const LazyIntegrationsTab = lazyWithPreload(importIntegrationsTab, (m) => m.IntegrationsTab);
const LazyCodeForgeSettingsTab = lazyWithPreload(
  importCodeForgeSettingsTab,
  (m) => m.CodeForgeSettingsTab
);
const LazyCanopySettingsTab = lazyWithPreload(importCanopySettingsTab, (m) => m.CanopySettingsTab);
const LazyDecisionsSettingsTab = lazyWithPreload(
  importDecisionsSettingsTab,
  (m) => m.DecisionsSettingsTab
);
const LazyVoiceInputSettingsTab = lazyWithPreload(
  importVoiceInputSettingsTab,
  (m) => m.VoiceInputSettingsTab
);
const LazyMcpServerSettingsTab = lazyWithPreload(
  importMcpServerSettingsTab,
  (m) => m.McpServerSettingsTab
);
const LazyPluginActionsSettingsTab = lazyWithPreload(
  importPluginActionsSettingsTab,
  (m) => m.PluginActionsSettingsTab
);
const LazyRunHistorySettingsTab = lazyWithPreload(
  importRunHistorySettingsTab,
  (m) => m.RunHistorySettingsTab
);
const LazyPluginsTab = lazyWithPreload(importPluginsTab, (m) => m.PluginsTab);
const LazyHostsSettingsTab = lazyWithPreload(importHostsSettingsTab, (m) => m.default);
const LazyDaintreeAssistantSettingsTab = lazyWithPreload(
  importDaintreeAssistantSettingsTab,
  (m) => m.DaintreeAssistantSettingsTab
);
const LazyEnvironmentSettingsTab = lazyWithPreload(
  importEnvironmentSettingsTab,
  (m) => m.EnvironmentSettingsTab
);
const LazyPrivacyDataTab = lazyWithPreload(importPrivacyDataTab, (m) => m.PrivacyDataTab);
const LazyImportExportSettingsTab = lazyWithPreload(
  importImportExportSettingsTab,
  (m) => m.ImportExportSettingsTab
);
const LazyProjectGeneralTab = lazyWithPreload(importProjectGeneralTab, (m) => m.GeneralTab);
const LazyProjectContextTab = lazyWithPreload(importProjectContextTab, (m) => m.ContextTab);
const LazyProjectVariablesTab = lazyWithPreload(
  importProjectVariablesTab,
  (m) => m.EnvironmentVariablesEditor
);
const LazyProjectAutomationTab = lazyWithPreload(
  importProjectAutomationTab,
  (m) => m.AutomationTab
);
const LazyProjectRecipesTab = lazyWithPreload(importProjectRecipesTab, (m) => m.RecipesTab);
const LazyProjectSchedulesTab = lazyWithPreload(
  importProjectSchedulesTab,
  (m) => m.ProjectSchedulesTab
);
const LazyProjectNotificationsTab = lazyWithPreload(
  importProjectNotificationsTab,
  (m) => m.ProjectNotificationsTab
);
const LazyProjectCodeForgeTab = lazyWithPreload(importProjectCodeForgeTab, (m) => m.CodeForgeTab);
const LazyProjectPluginsTab = lazyWithPreload(importProjectPluginsTab, (m) => m.ProjectPluginsTab);

// ── Voice requiresEnabled gates (referenced repeatedly) ─────────────────

const VOICE_REQUIRES_ENABLED = {
  settingId: "voice-enable",
  label: "Voice input",
} as const;

const VOICE_AI_REQUIRES_ENABLED = {
  settingId: "voice-ai-correction-enable",
  label: "AI text correction",
} as const;

const DECISIONS_REQUIRES_ENABLED = {
  settingId: "decisions-enable",
  label: "Decisions",
  keepCase: true,
} as const;

const MCP_REQUIRES_ENABLED = {
  settingId: "mcp-server-enable",
  label: "MCP server",
} as const;

/**
 * Settings → Hosts. Registered only where Remote Hosts exists (never on
 * Windows), so the tab, its panel and its search entries are all absent there.
 */
const HOSTS_TAB = {
  id: "hosts",
  scope: "global",
  group: "Integrations",
  settings: ["remoteHosts", "hostMode"],
  label: "Hosts",
  icon: <Server className="w-4 h-4" />,
  importKind: "lazy",
  importer: LazyHostsSettingsTab.preload,
  LazyComponent: LazyHostsSettingsTab,
  // A setup failure's fix opens in a terminal, which Settings closes for first.
  needsOnClose: true,
  searchNavDescription:
    "Machines this one opens projects on over SSH, adding one, and this machine as a host",
  searchNavKeywords: [
    "hosts",
    "remote",
    "ssh",
    "tailscale",
    "netbird",
    "linux",
    "mac",
    "server",
    "host mode",
    "install",
    "update",
    "cloud",
    "boat",
    "agent 37",
    "agent37",
    "digitalocean",
    "droplet",
    "google cloud",
    "compute engine",
    "aws",
    "ec2",
  ],
  sections: [
    {
      id: "hosts-list",
      section: "Remote hosts",
      title: "Remote hosts",
      description: "Add a host, rename it, change its SSH target, update its build or forget it",
      keywords: ["add host", "forget", "rename", "ssh target", "discover", "bonjour"],
    },
    {
      id: "hosts-cloud-providers",
      section: "Cloud providers",
      title: "Cloud providers",
      description:
        "Connect a cloud provider account to create machines as hosts, start and stop them, and delete them when you're done",
      keywords: [
        "boat",
        "agent 37",
        "agent37",
        "digitalocean",
        "digital ocean",
        "droplet",
        "google cloud",
        "gcp",
        "compute engine",
        "service account",
        "aws",
        "amazon",
        "ec2",
        "cloud",
        "api key",
        "access token",
        "access key",
        "provider",
        "machine",
        "vm",
        "sandbox",
        "instance",
        "account",
      ],
    },
    {
      id: "host-mode",
      section: "This machine as a host",
      title: "Allow this machine to be a host",
      description: "Let Daintree on your other machines open this one's projects over SSH",
      keywords: ["host mode", "start at login", "socket", "keychain", "attached machines"],
    },
    {
      id: "device-answer",
      section: "Answer from another device",
      title: "Allow paired devices to answer",
      description: "Pick the options waiting agents show from a phone or another computer",
      keywords: ["phone", "mobile", "remote", "pair", "tailscale", "away", "answer"],
    },
  ],
} as const satisfies LazySettingsTabEntry;

// ── Registry (module-level const — stable identity for Fuse.js WeakMap) ─

export const SETTINGS_REGISTRY = [
  // ═══ Global — General ═══
  {
    id: "general",
    scope: "global",
    group: "General",
    settings: ["sessionRestore", "windowOpening"],
    sectionSettings: {
      "System status": SECTION_SETTINGS.systemStatus,
      Updates: SECTION_SETTINGS.updates,
      Startup: SECTION_SETTINGS.startup,
      "Opening folders": SECTION_SETTINGS.openingFolders,
      "Keep awake": SECTION_SETTINGS.keepAwake,
      "Background projects": SECTION_SETTINGS.backgroundProjects,
      "Interface elements": SECTION_SETTINGS.interfaceElements,
    },
    label: "General",
    icon: <Settings2 className="w-4 h-4" />,
    importKind: "eager",
    Component: GeneralTab,
    searchNavDescription: "About, system status, background projects, and display settings",
    searchNavKeywords: ["general", "settings", "about", "status"],
    sections: [
      {
        id: "general-about",
        subtab: "overview",
        subtabLabel: "Overview",
        section: "About",
        title: "About Daintree",
        description: "App version and description",
        keywords: ["version", "about", "info"],
      },
      {
        id: "general-system-status",
        subtab: "overview",
        subtabLabel: "Overview",
        section: "System status",
        title: "System status",
        description: "Installed agents and their operational status",
        keywords: ["agents", "cli", "available", "status", "check", "ready"],
      },
      {
        id: "general-update-channel",
        subtab: "overview",
        subtabLabel: "Overview",
        section: "Updates",
        title: "Update channel",
        description: "Switch between stable and nightly update channels",
        keywords: ["update", "channel", "stable", "nightly", "releases"],
      },
      {
        id: "general-session-restore",
        subtab: "overview",
        subtabLabel: "Overview",
        section: "Startup",
        title: "Restore live projects",
        description:
          "Bring back every project that was running after a restart, not just the one each window was showing.",
        keywords: [
          "restore",
          "startup",
          "session",
          "relaunch",
          "restart",
          "resume",
          "reopen",
          "projects",
        ],
      },
      {
        id: "general-resume-on-restart",
        subtab: "overview",
        subtabLabel: "Overview",
        section: "Startup",
        title: "Resume agents after restart",
        description:
          "Resume every agent panel after a restart, only when each is first focused, or never on its own.",
        keywords: [
          "resume",
          "restart",
          "startup",
          "agents",
          "session",
          "conversation",
          "lazy",
          "focus",
          "memory",
        ],
      },
      {
        id: "general-window-opening",
        subtab: "overview",
        subtabLabel: "Overview",
        section: "Opening folders",
        title: "Open folders in a new window",
        description:
          "Choose whether a folder opened from your file manager or the command line, or picked in Daintree, gets a new window or replaces the current one.",
        keywords: [
          "folder",
          "project",
          "window",
          "new window",
          "current window",
          "replace",
          "dock",
          "finder",
          "explorer",
          "file manager",
          "cli",
          "command line",
          "open",
        ],
      },
      {
        id: "general-keep-awake",
        subtab: "overview",
        subtabLabel: "Overview",
        section: "Keep awake",
        title: "Keep awake while agents work",
        description:
          "Hold off idle sleep while an agent is working, and choose whether that applies on battery power.",
        keywords: [
          "keep awake",
          "awake",
          "sleep",
          "idle",
          "power",
          "battery",
          "unplugged",
          "laptop",
          "caffeinate",
        ],
      },
      {
        id: "general-idle-terminal-notify",
        subtab: "background",
        subtabLabel: "Background",
        section: "Background projects",
        title: "Notify me about idle terminals",
        description:
          "Notify when background project terminals have been idle past a threshold. Includes Sleep project / Mute project actions.",
        keywords: [
          "idle",
          "notify",
          "terminal",
          "background",
          "reminder",
          "inactive",
          "close",
          "sleep",
        ],
      },
      {
        id: "general-idle-terminal-threshold",
        subtab: "background",
        subtabLabel: "Background",
        section: "Background projects",
        title: "Remind after",
        description: "Minutes of inactivity before notifying: 30m, 1h, 2h, or 4h",
        keywords: ["idle", "threshold", "minutes", "notify", "inactivity", "background"],
      },
      {
        id: "general-idle-background-auto-close",
        subtab: "background",
        subtabLabel: "Background",
        section: "Background projects",
        title: "Close idle projects automatically",
        description:
          "Reclaim memory from background projects that have no terminals and have been idle for a while",
        keywords: ["idle", "auto-close", "close", "memory", "background", "project", "reclaim"],
      },
      {
        id: "general-idle-background-threshold",
        subtab: "background",
        subtabLabel: "Background",
        section: "Background projects",
        title: "Close after",
        description: "Minutes of inactivity before auto-closing: 15m, 30m, 1h, or 2h",
        keywords: ["idle", "threshold", "minutes", "auto-close", "memory", "background"],
      },
      {
        id: "general-idle-background-include-shells",
        subtab: "background",
        subtabLabel: "Background",
        section: "Background projects",
        title: "Include projects with idle terminals",
        description:
          "Also sleep projects whose shells have nothing running and whose agents sit at their prompt",
        keywords: [
          "idle",
          "shell",
          "agent",
          "terminal",
          "sleep",
          "memory",
          "background",
          "project",
        ],
      },
      {
        id: "general-idle-shell-threshold",
        subtab: "background",
        subtabLabel: "Background",
        section: "Background projects",
        title: "Sleep after",
        description: "Time off screen with no terminal activity before sleeping: 1h, 2h, 4h, or 8h",
        keywords: ["idle", "shell", "threshold", "hours", "sleep", "memory", "background"],
      },
      {
        id: "general-project-pulse",
        subtab: "display",
        subtabLabel: "Display",
        section: "Interface elements",
        title: "Project pulse",
        description: "Show activity heatmap on the empty panel grid",
        keywords: ["heatmap", "activity", "pulse", "display", "visualization"],
      },
      {
        id: "general-developer-tools",
        subtab: "display",
        subtabLabel: "Display",
        section: "Interface elements",
        title: "Developer tools",
        description: "Show the Problems button in the toolbar",
        keywords: ["developer", "debug", "problems", "panel", "toolbar"],
      },
      {
        id: "general-grid-agent-highlights",
        subtab: "display",
        subtabLabel: "Display",
        section: "Interface elements",
        title: "Grid panel agent highlights",
        description:
          "Show working state borders on grid panels, including plugin-reported activity; waiting and failed borders always show",
        keywords: [
          "agent",
          "highlight",
          "border",
          "waiting",
          "working",
          "grid",
          "panel",
          "state",
          "plugin",
          "activity",
        ],
      },
      {
        id: "general-dock-agent-highlights",
        subtab: "display",
        subtabLabel: "Display",
        section: "Interface elements",
        title: "Dock item agent highlights",
        description: "Show waiting state borders on dock items",
        keywords: ["agent", "highlight", "border", "waiting", "dock", "item", "state"],
      },
      {
        id: "general-agent-task-titles",
        subtab: "display",
        subtabLabel: "Display",
        section: "Interface elements",
        title: "Agent task in terminal titles",
        description: "Show the agent's current task next to its name in tabs and panel headers",
        keywords: ["agent", "task", "title", "tab", "terminal", "panel", "header", "name"],
      },
      {
        id: "general-reduce-animations",
        subtab: "display",
        subtabLabel: "Display",
        section: "Interface elements",
        title: "Reduce UI animations",
        description:
          "Minimize motion across the interface, independent of your OS reduce-motion setting",
        keywords: ["animation", "motion", "reduce", "accessibility", "transition", "performance"],
      },
    ],
  } satisfies EagerSettingsTabEntry,

  {
    id: "terminalAppearance",
    scope: "global",
    group: "General",
    settings: ["appTheme", "terminalConfig.fontSize"],
    label: "Appearance",
    icon: <SquareTerminal className="w-4 h-4" />,
    importKind: "lazy",
    importer: LazyTerminalAppearanceTab.preload,
    LazyComponent: LazyTerminalAppearanceTab,
    needsSubtabs: true,
    needsOnClose: true,
    searchNavDescription: "Theme, terminal colors, font size, and font family",
    searchNavKeywords: ["general", "appearance", "theme", "colors", "font"],
    sections: [
      {
        id: "appearance-theme",
        subtab: "app",
        subtabLabel: "App",
        section: "App theme",
        title: "App theme",
        description: "Choose the application color theme",
        keywords: ["theme", "dark", "light", "color", "scheme", "appearance", "mode"],
      },
      {
        id: "appearance-color-vision",
        subtab: "app",
        subtabLabel: "App",
        section: "Color vision",
        title: "Color vision",
        description: "Adjust colors for color vision deficiency (colorblind mode)",
        keywords: [
          "colorblind",
          "color vision",
          "deuteranopia",
          "protanopia",
          "tritanopia",
          "accessibility",
          "CVD",
          "red-green",
          "blue-yellow",
        ],
      },
      {
        id: "appearance-dock-density",
        subtab: "app",
        subtabLabel: "App",
        section: "Dock density",
        title: "Dock density",
        description: "Control dock bar height: compact, normal, or comfortable",
        keywords: ["dock", "density", "compact", "comfortable", "height", "size", "spacing"],
      },
      {
        id: "appearance-color-scheme",
        subtab: "terminal",
        subtabLabel: "Terminal",
        section: "Color scheme",
        title: "Terminal color scheme",
        description: "Choose the terminal color scheme and palette",
        keywords: ["color", "scheme", "terminal", "colors", "palette", "theme"],
      },
      {
        id: "appearance-font-size",
        subtab: "terminal",
        subtabLabel: "Terminal",
        section: "Font size",
        title: "Font size",
        description: "Set terminal font size from 8px to 24px",
        keywords: ["font", "size", "text", "px", "terminal", "larger", "smaller"],
      },
      {
        id: "appearance-font-family",
        subtab: "terminal",
        subtabLabel: "Terminal",
        section: "Font family",
        title: "Font family",
        description: "Choose terminal font: JetBrains Mono or system monospace",
        keywords: ["font", "family", "mono", "JetBrains", "monospace", "typeface"],
      },
    ],
  } satisfies LazySettingsTabEntry,

  {
    id: "keyboard",
    scope: "global",
    group: "General",
    settings: ["keybindingOverrides"],
    label: "Keyboard",
    headerTitle: "Keyboard shortcuts",
    icon: <Keyboard className="w-4 h-4" />,
    importKind: "lazy",
    importer: LazyKeyboardShortcutsTab.preload,
    LazyComponent: LazyKeyboardShortcutsTab,
    searchNavDescription: "View and customize keyboard shortcut bindings",
    searchNavKeywords: ["general", "keyboard", "keybindings", "hotkeys", "shortcuts"],
    sections: [
      {
        id: "keyboard-shortcuts",
        section: "Keyboard shortcuts",
        title: "Keyboard shortcuts",
        description:
          "View and customize keyboard bindings for all actions. Search and override shortcuts.",
        keywords: ["keybindings", "shortcuts", "hotkeys", "bindings", "key", "remap"],
      },
      {
        id: "keyboard-profiles",
        section: "Keyboard shortcuts",
        title: "Shortcut profiles",
        description: "Import and export shortcut profile configurations",
        keywords: ["profile", "import", "export", "backup", "keybindings"],
      },
      {
        id: "keyboard-reset",
        section: "Keyboard shortcuts",
        title: "Reset all shortcuts",
        description: "Reset all keyboard shortcuts to their default bindings",
        keywords: ["reset", "default", "shortcuts", "restore", "keybindings"],
      },
    ],
  } satisfies LazySettingsTabEntry,

  {
    id: "notifications",
    scope: "global",
    group: "General",
    settings: ["notificationSettings"],
    label: "Notifications",
    icon: <Bell className="w-4 h-4" />,
    importKind: "lazy",
    importer: LazyNotificationSettingsTab.preload,
    LazyComponent: LazyNotificationSettingsTab,
    searchNavDescription: "Agent notification alerts and sound settings",
    searchNavKeywords: ["general", "notifications", "alerts", "sounds"],
    sections: [
      {
        id: "notifications-completed",
        section: "Agent notifications",
        title: "Agent finished notification",
        description: "Send an OS notification when an agent finishes its task",
        keywords: ["notification", "alert", "complete", "done", "agent", "finish"],
      },
      {
        id: "notifications-waiting",
        section: "Agent notifications",
        title: "Agent waiting for input",
        description: "Send an OS notification as soon as an agent needs input",
        keywords: ["notification", "waiting", "input", "agent", "prompt", "pause"],
      },
      {
        id: "notifications-system-memory",
        section: "System",
        title: "Memory notices",
        description: "Show notices in the inbox and above the grid when memory use is high",
        keywords: ["memory", "ram", "swap", "pressure", "system", "silence", "notification"],
      },
      {
        id: "notifications-sound",
        section: "Sound",
        title: "Notification sound",
        description:
          "Play a sound when notifications fire. Choose chime, ping, complete, waiting, error, pulse, or your own audio file.",
        keywords: ["sound", "audio", "chime", "ping", "notification", "alert", "custom", "file"],
      },
      {
        id: "notifications-sound-volume",
        section: "Sound",
        title: "Notification volume",
        description:
          "How loud notification, working pulse and UI feedback sounds play, on top of the system volume.",
        keywords: ["volume", "loud", "quiet", "level", "sound", "audio"],
      },
    ],
  } satisfies LazySettingsTabEntry,

  {
    id: "links",
    scope: "global",
    group: "General",
    settings: ["storage:daintree-global-links"],
    label: "Links",
    icon: <Link className="w-4 h-4" />,
    importKind: "lazy",
    importer: LazyLinksSettingsTab.preload,
    LazyComponent: LazyLinksSettingsTab,
    searchNavDescription: "Your own links, offered in every project",
    searchNavKeywords: ["links", "bookmarks", "urls", "launcher", "global"],
    sections: [
      {
        id: "global-links",
        section: "Your links",
        title: "Your links",
        description: "Add, edit, reorder, or turn off the links you keep for every project",
        keywords: [
          "links",
          "custom links",
          "global links",
          "bookmarks",
          "url",
          "add",
          "reorder",
          "launcher",
          "portal",
        ],
      },
    ],
  } satisfies LazySettingsTabEntry,

  {
    id: "privacy",
    scope: "global",
    group: "General",
    settings: ["privacy", "agentSessionHistory"],
    sectionSettings: {
      "Telemetry & diagnostics": SECTION_SETTINGS.privacy,
      "Log retention": SECTION_SETTINGS.privacy,
      "Data folder": SECTION_SETTINGS.privacy,
      "Clear cache": SECTION_SETTINGS.privacy,
      "Reset all app data": SECTION_SETTINGS.privacy,
    },
    label: "Privacy & data",
    icon: <Shield className="w-4 h-4" />,
    importKind: "lazy",
    importer: LazyPrivacyDataTab.preload,
    LazyComponent: LazyPrivacyDataTab,
    needsSubtabs: true,
    needsOnClose: true,
    searchNavDescription: "Telemetry level, log retention, data folder, cache, and factory reset",
    searchNavKeywords: ["privacy", "data", "telemetry", "reset", "cache", "logs"],
    sections: [
      {
        id: "privacy-telemetry-level",
        subtab: "telemetry",
        subtabLabel: "Telemetry",
        section: "Telemetry & diagnostics",
        title: "Telemetry level",
        description: "Control what data is collected: Off, Errors Only, or Full Usage analytics",
        keywords: [
          "telemetry",
          "crash",
          "reporting",
          "analytics",
          "privacy",
          "sentry",
          "diagnostics",
        ],
      },
      {
        id: "privacy-log-retention",
        subtab: "storage",
        subtabLabel: "Data & storage",
        section: "Log retention",
        title: "Log retention",
        description: "Auto-prune log files older than 7, 30, or 90 days on startup",
        keywords: ["log", "retention", "prune", "cleanup", "days", "storage"],
      },
      {
        id: "privacy-data-folder",
        subtab: "storage",
        subtabLabel: "Data & storage",
        section: "Data folder",
        title: "Data folder",
        description: "View and open the app data folder in your file manager",
        keywords: ["data", "folder", "path", "storage", "finder", "explorer"],
      },
      {
        id: "privacy-clear-cache",
        subtab: "storage",
        subtabLabel: "Data & storage",
        section: "Clear cache",
        title: "Clear cache",
        description: "Clear HTTP disk cache and code caches without affecting settings",
        keywords: ["cache", "clear", "disk", "http", "cleanup"],
      },
      {
        id: "privacy-reset-data",
        subtab: "storage",
        subtabLabel: "Data & storage",
        section: "Reset all app data",
        title: "Reset all app data",
        description:
          "Permanently delete all settings, API keys, session data, and logs. Factory reset.",
        keywords: ["reset", "wipe", "factory", "delete", "all", "data", "fresh"],
      },
      {
        id: "troubleshooting-crash",
        subtab: "telemetry",
        subtabLabel: "Telemetry",
        section: "Telemetry & diagnostics",
        title: "Crash reporting",
        description: "Configure crash reporting and telemetry level in Privacy & Data settings",
        keywords: ["crash", "reporting", "telemetry", "error", "stack trace", "sentry"],
      },
    ],
  } satisfies LazySettingsTabEntry,

  {
    id: "import-export",
    scope: "global",
    group: "General",
    settings: ["_schemaVersion"],
    label: "Import & export",
    icon: <ArrowDownUp className="w-4 h-4" />,
    importKind: "lazy",
    importer: LazyImportExportSettingsTab.preload,
    LazyComponent: LazyImportExportSettingsTab,
    searchNavDescription: "Export your configuration to a file or import one from another machine",
    searchNavKeywords: ["import", "export", "backup", "restore", "config", "configuration"],
    sections: [
      {
        id: "import-export-config-export",
        section: "Configuration file",
        title: "Export configuration",
        description: "Save your agents, shortcuts, theme, and other settings to a JSON file",
        keywords: ["export", "backup", "config", "configuration", "save", "migrate", "transfer"],
      },
      {
        id: "import-export-config-import",
        section: "Configuration file",
        title: "Import configuration",
        description: "Replace matching settings with the values in an exported file",
        keywords: ["import", "restore", "config", "configuration", "load", "migrate", "transfer"],
      },
    ],
  } satisfies LazySettingsTabEntry,

  // ═══ Global — Terminal ═══
  {
    id: "terminal",
    scope: "global",
    group: "Terminal",
    settings: ["terminalConfig.scrollbackLines", "terminalConfig.resourceMonitoringEnabled"],
    sectionSettings: {
      "Performance mode": SECTION_SETTINGS.performanceMode,
      "Panel limits": SECTION_SETTINGS.panelLimits,
      "Two-panel split layout": SECTION_SETTINGS.twoPaneSplit,
      "Scrollback history": SECTION_SETTINGS.scrollback,
      "Grid layout": SECTION_SETTINGS.gridLayout,
      "Screen reader mode": SECTION_SETTINGS.assistiveTechnology,
      "Copying from programs": SECTION_SETTINGS.osc52Clipboard,
    },
    label: "Panel grid",
    icon: <LayoutGrid className="w-4 h-4" />,
    importKind: "lazy",
    importer: LazyTerminalSettingsTab.preload,
    LazyComponent: LazyTerminalSettingsTab,
    needsSubtabs: true,
    searchNavDescription: "Panel grid layout, scrollback, panel split, and performance settings",
    searchNavKeywords: ["terminal", "panel", "grid", "layout", "panes"],
    sections: [
      {
        id: "terminal-performance-mode",
        subtab: "performance",
        subtabLabel: "Performance",
        section: "Performance mode",
        title: "Performance mode",
        description:
          "Reduces scrollback and disables animations for maximum performance on low-end hardware",
        keywords: ["performance", "speed", "low-end", "memory", "animation", "disable"],
      },
      {
        id: "terminal-panel-limits",
        subtab: "performance",
        subtabLabel: "Performance",
        section: "Panel limits",
        title: "Panel limits",
        description:
          "Hardware-aware panel limits with soft warning, confirmation, and hard limit thresholds",
        keywords: [
          "panel",
          "limit",
          "warning",
          "hardware",
          "RAM",
          "memory",
          "disable",
          "threshold",
          "confirm",
        ],
      },
      {
        id: "terminal-panel-warnings-toggle",
        subtab: "performance",
        subtabLabel: "Performance",
        section: "Panel limits",
        title: "Panel warnings",
        description:
          "Turn off soft warning banner and confirmation dialog while keeping the hard limit",
        keywords: ["disable", "warning", "panel", "nag", "dismiss", "suppress"],
      },
      {
        id: "terminal-two-pane-split",
        subtab: "layout",
        subtabLabel: "Layout",
        section: "Two-panel split layout",
        title: "Two-panel split layout",
        description: "When exactly two panels are open, display them with a resizable divider",
        keywords: ["split", "two panel", "two pane", "layout", "divider", "resize", "ratio"],
      },
      {
        id: "terminal-scrollback",
        subtab: "scrollback",
        subtabLabel: "Scrollback",
        section: "Scrollback history",
        title: "Scrollback history",
        description:
          "Set base scrollback lines for terminal history: 500, 1,000, 2,500, or 5,000 lines",
        keywords: ["scrollback", "history", "lines", "buffer", "memory", "terminal"],
      },
      {
        id: "terminal-grid-layout",
        subtab: "layout",
        subtabLabel: "Layout",
        section: "Grid layout",
        title: "Grid layout strategy",
        description:
          "Control how panels arrange in the grid: automatic, fixed columns, or fixed rows",
        keywords: ["grid", "layout", "columns", "rows", "panels", "arrangement", "strategy"],
      },
      {
        id: "terminal-screen-reader",
        subtab: "accessibility",
        subtabLabel: "Accessibility",
        section: "Screen reader mode",
        title: "Screen reader mode",
        description:
          "Enable screen reader support for terminal output. Auto mode follows OS accessibility state.",
        keywords: [
          "screen reader",
          "accessibility",
          "a11y",
          "voiceover",
          "jaws",
          "nvda",
          "screenReaderMode",
          "assistive",
        ],
      },
      {
        id: "terminal-osc52-clipboard",
        subtab: "clipboard",
        subtabLabel: "Clipboard",
        section: "Copying from programs",
        title: "Let programs copy to the clipboard (OSC 52)",
        description:
          "Let tmux, Neovim, Zellij and fzf copy text from a shell, including over SSH, right after you type or click in it",
        keywords: [
          "clipboard",
          "copy",
          "osc 52",
          "osc52",
          "yank",
          "tmux",
          "neovim",
          "vim",
          "zellij",
          "fzf",
          "ssh",
          "remote",
          "pastejacking",
        ],
      },
      {
        id: "terminal-preview-layout",
        subtab: "layout",
        subtabLabel: "Layout",
        section: "Two-panel split layout",
        title: "Preview-focused layout",
        description:
          "Give more space to browser or dev-preview panels (65/35 split) vs balanced layout (50/50)",
        keywords: ["preview", "browser", "focused", "ratio", "split", "layout", "two pane"],
      },
      {
        id: "terminal-default-ratio",
        subtab: "layout",
        subtabLabel: "Layout",
        section: "Two-panel split layout",
        title: "Default split ratio",
        description: "Set the default left/right split ratio for the two-panel layout",
        keywords: ["ratio", "split", "default", "percentage", "slider", "two pane"],
      },
      {
        id: "terminal-reset-ratios",
        subtab: "layout",
        subtabLabel: "Layout",
        section: "Two-panel split layout",
        title: "Reset all worktree split ratios",
        description: "Clear all per-worktree split ratio overrides and return to the default ratio",
        keywords: ["reset", "worktree", "ratio", "split", "default", "clear"],
      },
    ],
  } satisfies LazySettingsTabEntry,

  {
    id: "worktree",
    scope: "global",
    group: "Terminal",
    settings: [
      "worktreeConfig",
      "storage:daintree-preferences",
      "storage:daintree-worktree-filters*",
    ],
    sectionSettings: {
      "Worktree sidebar": SECTION_SETTINGS.worktreeSidebar,
      "Worktree path pattern": SECTION_SETTINGS.worktreePathPattern,
      "Always-hidden files": SECTION_SETTINGS.clientPreferences,
    },
    label: "Worktree",
    headerTitle: "Worktree paths",
    icon: <FolderGit2 className="w-4 h-4" />,
    importKind: "lazy",
    importer: LazyWorktreeSettingsTab.preload,
    LazyComponent: LazyWorktreeSettingsTab,
    searchNavDescription: "Configure where git worktrees are created",
    searchNavKeywords: [
      "terminal",
      "worktree",
      "paths",
      "git",
      "directory",
      "file browser",
      "hidden files",
      "dotfiles",
      "junk files",
    ],
    sections: [
      {
        id: "worktree-sidebar-density",
        section: "Worktree sidebar",
        title: "Sidebar density",
        description:
          "Comfortable gives each fact about a worktree its own line; Compact fits more worktrees on screen",
        keywords: [
          "density",
          "compact",
          "comfortable",
          "dense",
          "spacing",
          "sidebar",
          "worktree cards",
          "view",
        ],
      },
      {
        id: "worktree-path-pattern",
        section: "Worktree path pattern",
        title: "Worktree path pattern",
        description:
          "Customize where worktrees are created using variables: {base-folder}, {branch-slug}, {repo-name}, {parent-dir}",
        keywords: [
          "worktree",
          "path",
          "pattern",
          "branch",
          "folder",
          "directory",
          "location",
          "git",
        ],
      },
      {
        id: "file-browser-always-hidden",
        section: "Always-hidden files",
        title: "Always-hidden files",
        description:
          "Names always hidden in the file browser (junk like .DS_Store, Thumbs.db). Match by name; * is a wildcard.",
        keywords: [
          "file browser",
          "hidden files",
          "dotfiles",
          "dot files",
          "junk files",
          "ds_store",
          "thumbs.db",
          "gitignore",
          "ignored",
        ],
      },
    ],
  } satisfies LazySettingsTabEntry,

  {
    id: "toolbar",
    scope: "global",
    group: "Terminal",
    // Agent pins are this machine's like the rest of the toolbar (#14702).
    settings: ["storage:daintree-toolbar-preferences", "agentToolbarPins"],
    sectionSettings: {
      "Left side buttons": SECTION_SETTINGS.toolbarLayout,
      "Right side buttons": SECTION_SETTINGS.toolbarLayout,
      "Not on the toolbar": SECTION_SETTINGS.toolbarLayout,
      "Launcher palette": SECTION_SETTINGS.toolbarLayout,
      "Toolbar customization": SECTION_SETTINGS.toolbarLayout,
    },
    label: "Toolbar",
    headerTitle: "Toolbar customization",
    // Not the gear: that is project General's glyph, and global General's sliders
    // already read as "settings". This is the strip along the top of the window.
    icon: <PanelTop className="w-4 h-4" />,
    importKind: "lazy",
    importer: LazyToolbarSettingsTab.preload,
    LazyComponent: LazyToolbarSettingsTab,
    searchNavDescription: "Reorder, show, and hide toolbar buttons and launcher settings",
    searchNavKeywords: ["terminal", "toolbar", "buttons", "customize"],
    sections: [
      {
        id: "toolbar-left-buttons",
        section: "Left side buttons",
        title: "Left toolbar buttons",
        description: "Reorder, move or hide left toolbar buttons",
        keywords: ["toolbar", "buttons", "left", "reorder", "customize", "hide"],
      },
      {
        id: "toolbar-right-buttons",
        section: "Right side buttons",
        title: "Right toolbar buttons",
        description: "Reorder, move or hide right toolbar buttons",
        keywords: ["toolbar", "buttons", "right", "reorder", "customize", "hide"],
      },
      {
        id: "toolbar-hidden-buttons",
        section: "Not on the toolbar",
        title: "Add buttons to the toolbar",
        description: "Pin an agent or panel, promote a plugin button, or show a hidden button",
        keywords: ["toolbar", "pin", "agent", "panel", "plugin", "show", "hidden", "add"],
      },
      {
        id: "toolbar-launcher",
        section: "Launcher palette",
        title: "Launcher palette settings",
        description:
          "Configure the default panel type highlighted when opening the launcher. Always show dev server option.",
        keywords: ["launcher", "palette", "default", "panel", "dev server", "open", "selection"],
      },
      {
        id: "toolbar-reset",
        section: "Toolbar customization",
        title: "Reset toolbar to defaults",
        description: "Reset all toolbar button positions and visibility to defaults",
        keywords: ["reset", "default", "toolbar", "restore"],
      },
    ],
  } satisfies LazySettingsTabEntry,

  {
    id: "environment",
    scope: "global",
    group: "Terminal",
    settings: ["globalEnvironmentVariables"],
    label: "Environment",
    headerTitle: "Environment variables",
    icon: <KeyRound className="w-4 h-4" />,
    importKind: "lazy",
    importer: LazyEnvironmentSettingsTab.preload,
    LazyComponent: LazyEnvironmentSettingsTab,
    searchNavDescription:
      "Global environment variables injected into every terminal in every project",
    searchNavKeywords: [
      "terminal",
      "environment",
      "variables",
      "env",
      "project",
      "inject",
      "secrets",
    ],
    sections: [
      {
        id: "environment-variables",
        section: "Environment variables",
        title: "Global environment variables",
        description:
          "Add, edit, and delete key/value environment variables that apply in every project. Injected into new terminals at spawn time.",
        keywords: [
          "env",
          "environment",
          "variables",
          "project",
          "api key",
          "secret",
          "token",
          "password",
          "PATH",
          "inject",
          "terminal",
          "encryption",
          "dotenv",
        ],
      },
    ],
  } satisfies LazySettingsTabEntry,

  // ═══ Global — Assistant ═══
  {
    id: "assistant",
    scope: "global",
    group: "Assistant",
    settings: ["helpAssistant"],
    label: "Daintree Assistant",
    icon: <DaintreeIcon className="w-4 h-4" size={16} />,
    importKind: "lazy",
    importer: LazyDaintreeAssistantSettingsTab.preload,
    LazyComponent: LazyDaintreeAssistantSettingsTab,
    searchNavDescription: "Tools, security, and audit logging for the Daintree Assistant",
    searchNavKeywords: [
      "assistant",
      "daintree",
      "help",
      "claude",
      "audit",
      "permissions",
      "doc search",
      "mcp",
    ],
    sections: [
      {
        id: "assistant-presets",
        section: "Preset",
        title: "Preset",
        description: "The agent preset the assistants start new sessions on",
        keywords: ["assistant", "preset", "backend", "provider", "model", "project", "global"],
      },
      {
        id: "assistant-doc-search",
        section: "Behavior",
        title: "Search documentation",
        description:
          "Let the assistant search Daintree documentation and changelog while answering",
        keywords: ["assistant", "docs", "documentation", "search", "help", "behavior"],
      },
      {
        id: "assistant-daintree-control",
        section: "Behavior",
        title: "Daintree control",
        description: "Let the assistant call Daintree actions through the local MCP server",
        keywords: ["assistant", "control", "mcp", "actions", "tools", "behavior"],
      },
      {
        id: "assistant-coordinator-usage-limit",
        section: "Global sessions",
        title: "When the coordinator hits a usage limit",
        description:
          "When a coordinating Claude or Codex session stops at its usage limit: offer the handover, or hand coordination to the next running session",
        keywords: [
          "assistant",
          "coordinator",
          "coordination",
          "usage limit",
          "quota",
          "rate limit",
          "hand over",
          "handover",
          "global",
          "sessions",
          "workers",
        ],
      },
      {
        id: "assistant-skip-permissions",
        section: "Security",
        title: "Skip permission prompts",
        description: "Bypass the selected agent's confirmation gate for help sessions",
        keywords: [
          "assistant",
          "permissions",
          "skip",
          "dangerously",
          "confirm",
          "security",
          "bypass",
        ],
      },
      {
        id: "assistant-daintree-confirmations",
        section: "Security",
        title: "Daintree confirmations",
        description:
          "Whether Daintree asks before the assistant runs an action: follow Skip permission prompts, always ask, or never ask",
        keywords: [
          "assistant",
          "confirmations",
          "confirm",
          "dialog",
          "ask",
          "never ask",
          "always ask",
          "skip",
          "permissions",
          "security",
          "delete",
          "close",
          "kill",
        ],
      },
      {
        id: "assistant-kept-preferences",
        section: "Kept preferences",
        title: "Kept preferences",
        description: "What you asked an Assistant to remember, for every new session on any agent",
        keywords: ["assistant", "remember", "memory", "preferences", "kept", "forget"],
      },
      {
        id: "assistant-audit-retention",
        section: "Privacy",
        title: "Audit log retention",
        description: "How long help-session logs are kept on this machine",
        keywords: [
          "assistant",
          "audit",
          "log",
          "retention",
          "privacy",
          "history",
          "logging",
          "days",
        ],
      },
      {
        id: "assistant-mcp-status",
        section: "Connection",
        title: "MCP connection",
        description:
          "Status of the local MCP server, copy the config snippet, and regenerate the API key",
        keywords: [
          "assistant",
          "mcp",
          "connection",
          "regenerate",
          "key",
          "snippet",
          "config",
          "external",
          "client",
        ],
      },
    ],
  } satisfies LazySettingsTabEntry,

  // ═══ Global — Integrations ═══
  {
    id: "agents",
    scope: "global",
    group: "Integrations",
    settings: ["agentSettings", "userAgentRegistry", "agentUpdateSettings"],
    sectionSettings: {
      Input: SECTION_SETTINGS.agentInput,
      "Prompt templates": SECTION_SETTINGS.promptTemplates,
      "CLI updates": SECTION_SETTINGS.agentUpdates,
      Usage: SECTION_SETTINGS.agentUsage,
    },
    label: "CLI agents",
    icon: <Plug className="w-4 h-4" />,
    importKind: "lazy",
    importer: LazyAgentSettings.preload,
    LazyComponent: LazyAgentSettings,
    needsSubtabs: true,
    needsOnSettingsChange: true,
    // A hidden, prefetched tab must not run every copy of an agent's CLI.
    needsIsActive: true,
    // A sign-in terminal opened from an agent's Accounts closes Settings first.
    needsOnClose: true,
    searchNavDescription: "Configure CLI agent settings",
    searchNavKeywords: [
      "integrations",
      "agents",
      ...BUILT_IN_AGENT_IDS.flatMap((id) =>
        [id, AGENT_REGISTRY[id]?.name?.toLowerCase()].filter((s): s is string => Boolean(s))
      ),
    ],
    sections: [
      {
        id: "agents-inventory",
        subtab: "general",
        subtabLabel: "General",
        section: "Agents",
        title: "Installed agents",
        description: "Which agents are installed, which need attention, and the setup wizard",
        keywords: ["installed", "missing", "blocked", "credentials", "status", "setup", "wizard"],
      },
      {
        id: "agents-updates",
        subtab: "general",
        subtabLabel: "General",
        section: "CLI updates",
        title: "CLI updates",
        description: "Installed agent CLIs against their latest versions, and updating them",
        keywords: [
          "update",
          "upgrade",
          "outdated",
          "version",
          "latest",
          "npm",
          "homebrew",
          "copy command",
        ],
      },
      {
        id: "agents-updates-auto-check",
        subtab: "general",
        subtabLabel: "General",
        section: "CLI updates",
        title: "Check for updates automatically",
        description: "Look for newer agent CLI versions in the background",
        keywords: ["automatic", "check", "update", "version", "background", "daily"],
      },
      {
        id: "agents-default-agent",
        subtab: "general",
        subtabLabel: "General",
        section: "All agents",
        title: "Default agent",
        description:
          'Agent used for the Daintree Assistant and automated workflows ("What\'s next?", onboarding, project explanations).',
        keywords: [
          "default",
          "agent",
          "workflow",
          "automated",
          "whats next",
          "onboarding",
          "help",
          "dock",
          "launch",
          "keyboard shortcut",
          ...BUILT_IN_AGENT_IDS,
        ],
      },
      {
        id: "agents-usage-tracking",
        subtab: "general",
        subtabLabel: "General",
        section: "Usage",
        title: "Track agent usage",
        description:
          "Show each agent's usage in the sidebar, read in the background here and on linked hosts",
        keywords: [
          "usage",
          "quota",
          "limit",
          "rate limit",
          "sidebar",
          "background",
          "tracking",
          "codex",
          "claude",
        ],
      },
      {
        id: "agents-prompt-templates",
        subtab: "general",
        subtabLabel: "General",
        section: "Prompt templates",
        title: "Prompt templates",
        description: "Your own reusable prompts, kept as Markdown files, in every agent's composer",
        keywords: ["prompt", "template", "markdown", "folder", "slash", "composer", "frontmatter"],
      },
      {
        id: "agents-hybrid-input",
        subtab: "general",
        subtabLabel: "General",
        section: "Input",
        title: "Hybrid input",
        description: "Show the multi-line input at the bottom of agent terminals",
        keywords: ["input", "hybrid", "bar", "multi-line", "agent", "textarea", "typing"],
      },
      {
        id: "agents-hybrid-focus",
        subtab: "general",
        subtabLabel: "General",
        section: "Input",
        title: "Focus first",
        description:
          "Switching to an agent panel focuses its hybrid input or its terminal, and a file dropped on another panel's terminal goes there too",
        keywords: [
          "focus",
          "autofocus",
          "hybrid",
          "input",
          "terminal",
          "pane",
          "select",
          "drop",
          "file",
        ],
      },
      {
        id: "agents-enable",
        subtab: "claude",
        subtabLabel: "Claude",
        section: "Launching",
        title: "Enable / disable agent",
        description: "Enable or disable individual CLI agents",
        keywords: ["agent", "enable", "disable", ...BUILT_IN_AGENT_IDS, "select"],
      },
      {
        id: "agents-skip-permissions",
        subtab: "claude",
        subtabLabel: "Claude",
        section: "Launch preset",
        title: "Permission prompts",
        description: "Keep the CLI default, use the agent's Auto mode, or skip every prompt",
        keywords: [
          "permissions",
          "auto",
          "auto-approve",
          "skip",
          "confirm",
          "prompts",
          "dangerous",
          "allow",
          "bypass",
          "review",
        ],
      },
      {
        id: "agents-clipboard",
        subtab: "gemini",
        subtabLabel: "Gemini",
        section: "Launching",
        title: "Share clipboard directory",
        description: "Allow Gemini to read pasted clipboard images",
        keywords: ["clipboard", "images", "share", "gemini", "paste", "screenshot"],
      },
      {
        id: "agents-custom-args",
        subtab: "claude",
        subtabLabel: "Claude",
        section: "Launch preset",
        title: "Custom arguments",
        description: "Extra CLI flags appended when launching agents",
        keywords: ["args", "arguments", "flags", "cli", "custom", "launch", "options"],
      },
      {
        id: "agents-preset-launcher",
        subtab: "claude",
        subtabLabel: "Claude",
        section: "Launch preset",
        title: "Launcher",
        description: "Run a custom preset's agent through another command",
        keywords: ["launcher", "wrapper", "command", "preset", "backend", "prefix", "executable"],
      },
      {
        id: "agents-installation",
        subtab: "claude",
        subtabLabel: "Claude",
        section: "Not installed",
        title: "Agent installation",
        description:
          "Install commands, detected path and troubleshooting for an agent that isn't ready",
        keywords: ["install", "setup", "wizard", "cli", "download", "npm", "brew"],
      },
      {
        id: "agents-cli-copies",
        subtab: "claude",
        subtabLabel: "Claude",
        section: "Detected CLI",
        title: "Detected CLI",
        description: "Which copy of an agent's CLI launches, and the version each copy reports",
        keywords: ["path", "version", "copy", "copies", "duplicate", "binary", "which", "update"],
      },
    ],
  } satisfies LazySettingsTabEntry,

  {
    id: "code-forge",
    scope: "global",
    group: "Integrations",
    settings: ["forgeCredentials", "forgeDefaultProviderId"],
    label: "Code forge",
    headerTitle: "Code forge",
    icon: <GitPullRequest className="w-4 h-4" />,
    importKind: "lazy",
    importer: LazyCodeForgeSettingsTab.preload,
    LazyComponent: LazyCodeForgeSettingsTab,
    needsSubtabs: true,
    searchNavDescription: "Configure forge providers (GitHub, GitLab, Gitea, …) and authentication",
    searchNavKeywords: [
      "forge",
      "provider",
      "code",
      "github",
      "gitlab",
      "gitea",
      "bitbucket",
      "authentication",
      "token",
      "default",
      "integrations",
    ],
    sections: [
      {
        id: "forge-access-token",
        section: "Authentication",
        title: "Code forge access token",
        description: "Configure access tokens and credentials for your code forge providers",
        keywords: [
          "token",
          "forge",
          "authentication",
          "auth",
          "PAT",
          "access",
          "credentials",
          "github",
          "gitlab",
          "gitea",
          "linear",
          "jira",
          "atlassian",
          "API",
        ],
      },
      {
        id: "forge-default-provider",
        subtab: "general",
        subtabLabel: "General",
        section: "Default forge provider",
        title: "Default forge provider",
        description:
          "Choose the forge provider used for newly opened projects when no per-project setting wins.",
        keywords: [
          "forge",
          "provider",
          "default",
          "global",
          "github",
          "gitlab",
          "gitea",
          "auto-detect",
          "hostname",
        ],
      },
      {
        id: "forge-active-project-routing",
        subtab: "general",
        subtabLabel: "General",
        section: "Active project routing",
        title: "Active project routing",
        description:
          "Inspect which forge provider each remote of the active project routes to and why.",
        keywords: [
          "forge",
          "remote",
          "routing",
          "provider",
          "match",
          "hostname",
          "override",
          "active project",
        ],
      },
    ],
  } satisfies LazySettingsTabEntry,

  {
    id: "integrations",
    scope: "global",
    // Both children (EditorIntegrationTab, ImageViewerTab) write per-project:
    // editorClient.setConfig({ projectId }) and projectClient.saveSettings(projectId).
    contentScope: "project",
    group: "Integrations",
    settings: ["projectPluginAccountBindings"],
    label: "Integrations",
    icon: <Blocks className="w-4 h-4" />,
    importKind: "lazy",
    importer: LazyIntegrationsTab.preload,
    LazyComponent: LazyIntegrationsTab,
    searchNavDescription: "External editor, image viewer, and other tool integrations",
    searchNavKeywords: [
      "integrations",
      "editor",
      "vscode",
      "cursor",
      "antigravity",
      "ide",
      "image",
      "viewer",
      "photo",
    ],
    sections: [
      {
        id: "editor-external",
        section: "External editor",
        title: "External editor",
        description:
          "Configure external editor: VS Code, Cursor, Windsurf, Antigravity IDE, Zed, Neovim, a JetBrains IDE, Sublime Text, or custom",
        keywords: [
          "editor",
          "vscode",
          "cursor",
          "zed",
          "neovim",
          "webstorm",
          "jetbrains",
          "intellij",
          "pycharm",
          "phpstorm",
          "goland",
          "rider",
          "clion",
          "datagrip",
          "rubymine",
          "sublime",
          "external",
          "open",
          "ide",
          "windsurf",
          "antigravity",
        ],
      },
      {
        id: "image-viewer",
        section: "Image viewer",
        title: "Image viewer",
        description:
          "Configure image viewer: use OS default (Preview, Photos) or a custom command (Photoshop, GIMP)",
        keywords: [
          "image",
          "viewer",
          "photo",
          "picture",
          "preview",
          "png",
          "jpg",
          "svg",
          "gif",
          "open",
          "photoshop",
          "gimp",
        ],
      },
    ],
  } satisfies LazySettingsTabEntry,

  {
    id: "voice",
    scope: "global",
    group: "Integrations",
    settings: ["voiceInput"],
    label: "Voice input",
    icon: <Mic className="w-4 h-4" />,
    importKind: "lazy",
    importer: LazyVoiceInputSettingsTab.preload,
    LazyComponent: LazyVoiceInputSettingsTab,
    needsIsActive: true,
    searchNavDescription: "Speech-to-text transcription and AI text correction settings",
    searchNavKeywords: [
      "voice",
      "microphone",
      "speech",
      "dictation",
      "openai",
      "deepgram",
      "grok",
      "xai",
      "transcription",
      "push to talk",
      "shortcut",
    ],
    sections: [
      {
        id: "voice-enable",
        section: "Speech-to-text",
        title: "Voice input enable",
        description: "Enable or disable voice input for speech-to-text transcription",
        keywords: ["voice", "microphone", "dictate", "speech", "recording", "enable", "mic"],
      },
      {
        id: "voice-stt-openai-key",
        section: "Speech-to-text",
        title: "OpenAI API key",
        description: "Configure your OpenAI API key for realtime speech recognition",
        keywords: ["openai", "api", "key", "speech-to-text", "stt"],
        requiresEnabled: VOICE_REQUIRES_ENABLED,
      },
      {
        id: "voice-provider",
        section: "Speech-to-text",
        title: "Transcription provider",
        description: "Choose which provider transcribes your microphone audio",
        keywords: [
          "provider",
          "openai",
          "deepgram",
          "grok",
          "xai",
          "stt",
          "privacy",
          "audio",
          "on device",
          "local",
          "offline",
          "nemotron",
        ],
        requiresEnabled: VOICE_REQUIRES_ENABLED,
      },
      {
        id: "voice-mic-access",
        section: "Microphone",
        title: "Microphone access",
        description: "Check or grant the operating system's permission to record",
        keywords: ["mic", "permission", "privacy", "denied", "blocked"],
        requiresEnabled: VOICE_REQUIRES_ENABLED,
      },
      {
        id: "voice-input-device",
        section: "Microphone",
        title: "Input device",
        description: "Choose the device dictation records from",
        keywords: ["mic", "device", "input", "audio", "headset"],
        requiresEnabled: VOICE_REQUIRES_ENABLED,
      },
      {
        id: "voice-language",
        section: "Speech-to-text",
        title: "Transcription language",
        description: "Select the language for speech transcription",
        keywords: ["language", "locale", "english", "multilingual", "transcription"],
        requiresEnabled: VOICE_REQUIRES_ENABLED,
      },
      {
        id: "voice-paragraph-breaks",
        section: "Speech-to-text",
        title: "Paragraph breaks",
        description: "Add breaks with spoken commands, or by hand with Shift+Enter",
        keywords: ["paragraph", "break", "new line", "newline", "formatting", "spoken"],
        requiresEnabled: VOICE_REQUIRES_ENABLED,
      },
      {
        id: "voice-recording-mode",
        section: "Speech-to-text",
        title: "Recording mode",
        description: "Toggle dictation on and off, or hold the shortcut to record",
        keywords: ["recording", "mode", "push to talk", "hold", "toggle", "ptt"],
        requiresEnabled: VOICE_REQUIRES_ENABLED,
      },
      {
        id: "voice-shortcuts",
        section: "Speech-to-text",
        title: "Dictation shortcuts",
        description: "Start, pause, cancel and send while dictating, with a link to rebind them",
        keywords: ["shortcut", "keybinding", "hotkey", "pause", "escape", "enter", "rebind"],
        requiresEnabled: VOICE_REQUIRES_ENABLED,
      },
      {
        id: "voice-custom-dictionary",
        section: "Speech-to-text",
        title: "Custom dictionary",
        description: "Add domain-specific terms to improve recognition accuracy",
        keywords: ["dictionary", "terms", "domain", "vocabulary", "recognition", "custom"],
        requiresEnabled: VOICE_REQUIRES_ENABLED,
      },
      {
        id: "voice-learn-words",
        section: "Speech-to-text",
        title: "Learn words from corrections",
        description: "Suggest dictionary terms when you fix a mishearing before sending",
        keywords: ["dictionary", "suggest", "learn", "corrections", "mishearing"],
        requiresEnabled: VOICE_REQUIRES_ENABLED,
      },
      {
        id: "voice-ai-correction-enable",
        section: "AI text correction",
        title: "AI text correction",
        description:
          "Correct dictation when you stop, or a stretch at a time during long dictations",
        keywords: ["correction", "ai", "cleanup", "post-process", "filler"],
        requiresEnabled: VOICE_REQUIRES_ENABLED,
      },
      {
        id: "voice-custom-instructions",
        section: "AI text correction",
        title: "Custom instructions",
        description: "Add your own rules to the correction prompt in every project",
        keywords: ["instructions", "prompt", "rules", "custom"],
        requiresEnabled: VOICE_AI_REQUIRES_ENABLED,
      },
      {
        id: "voice-cleanup-provider",
        section: "AI text correction",
        title: "Cleanup provider",
        description:
          "OpenAI, Anthropic or a saved inference endpoint for cleanup and spoken rewrites",
        keywords: [
          "provider",
          "openai",
          "claude",
          "anthropic",
          "cleanup",
          "correction",
          "endpoint",
          "gateway",
          "self-hosted",
        ],
        requiresEnabled: VOICE_AI_REQUIRES_ENABLED,
      },
      {
        id: "voice-cleanup-model",
        section: "AI text correction",
        title: "Cleanup model",
        description: "The provider's model for cleanup and spoken rewrites",
        keywords: [
          "model",
          "terra",
          "luna",
          "gpt",
          "openai",
          "claude",
          "haiku",
          "sonnet",
          "rewrite",
          "cleanup",
        ],
        requiresEnabled: VOICE_AI_REQUIRES_ENABLED,
      },
      {
        id: "voice-resolve-file-links",
        section: "AI text correction",
        title: "Resolve file references",
        description: 'Voice commands like "link to the input component" insert @file references',
        keywords: ["file", "reference", "link", "mention", "@"],
        requiresEnabled: VOICE_AI_REQUIRES_ENABLED,
      },
    ],
  } satisfies LazySettingsTabEntry,

  ...(isRemoteShellSupported() ? [HOSTS_TAB] : []),

  {
    id: "mcp",
    scope: "global",
    group: "Integrations",
    settings: ["mcpServer"],
    label: "MCP server",
    icon: <McpServerIcon className="w-4 h-4" />,
    importKind: "lazy",
    importer: LazyMcpServerSettingsTab.preload,
    LazyComponent: LazyMcpServerSettingsTab,
    searchNavDescription: "Local MCP server for AI agent automation",
    searchNavKeywords: ["integrations", "mcp", "server", "automation", "api"],
    sections: [
      {
        id: "mcp-server-enable",
        section: "MCP server",
        title: "Enable MCP server",
        description:
          "Start a local MCP server so AI agents can invoke Daintree actions (open terminals, inject context, switch worktrees, etc.)",
        keywords: ["mcp", "server", "agent", "local", "tools", "automation", "api", "enable"],
      },
      {
        id: "mcp-server-config",
        section: "Connection",
        title: "Copy MCP config",
        description:
          "Copy the MCP server config for your client — JSON for Claude Code, TOML for Codex, or raw connection details",
        keywords: [
          "mcp",
          "config",
          "copy",
          "snippet",
          "json",
          "toml",
          "client",
          "cursor",
          "claude",
          "codex",
          "connect",
        ],
        requiresEnabled: MCP_REQUIRES_ENABLED,
      },
      {
        id: "mcp-server-port",
        section: "Port",
        title: "Server port",
        description:
          "Set a fixed port for the MCP server or leave empty for automatic ephemeral port assignment",
        keywords: ["mcp", "port", "fixed", "ephemeral", "network", "bind"],
        requiresEnabled: MCP_REQUIRES_ENABLED,
      },
      {
        id: "mcp-server-auth",
        section: "Authentication",
        title: "API key authentication",
        description:
          "Generate a bearer token to secure MCP connections. Clients must include the token in the Authorization header.",
        keywords: ["mcp", "api", "key", "auth", "token", "bearer", "security", "password"],
        requiresEnabled: MCP_REQUIRES_ENABLED,
      },
    ],
  } satisfies LazySettingsTabEntry,

  {
    id: "plugins",
    scope: "global",
    group: "Integrations",
    settings: ["plugins", "pluginCapabilityConsent"],
    sectionSettings: {
      "Plugin catalogs": SECTION_SETTINGS.pluginCatalogs,
    },
    label: "Plugins",
    icon: <Package className="w-4 h-4" />,
    importKind: "lazy",
    importer: LazyPluginsTab.preload,
    LazyComponent: LazyPluginsTab,
    searchNavDescription: "Open the plugin manager to install, enable, and update plugins",
    searchNavKeywords: [
      "integrations",
      "plugins",
      "extensions",
      "install",
      "enable",
      "disable",
      "uninstall",
      "addons",
    ],
    sections: [
      {
        id: "plugins-manage",
        section: "Plugins",
        title: "Plugin manager",
        description:
          "Open the plugin manager to install from a file or URL, enable or disable, uninstall, check for updates, and change a plugin's settings and connected accounts.",
        keywords: [
          "plugin settings",
          "connections",
          "accounts",
          "install",
          "plugin",
          "plugins",
          "manage",
          "from file",
          "from url",
          "sideload",
          "dntr",
          "enable",
          "disable",
          "uninstall",
          "extension",
          "addon",
        ],
      },
      {
        id: "plugins-catalogs",
        section: "Plugin catalogs",
        title: "Plugin catalogs",
        description:
          "Add catalogs beside Daintree's own for Browse to list. Whoever runs an added catalog reviews what it lists, not Daintree.",
        keywords: [
          "catalog",
          "catalogs",
          "source",
          "sources",
          "marketplace",
          "curator",
          "community",
          "browse",
          "plugin list",
          "add catalog",
        ],
      },
    ],
  } satisfies LazySettingsTabEntry,

  {
    id: "plugin-actions",
    scope: "global",
    group: "Integrations",
    settings: ["pluginCapabilityConsent"],
    label: "Plugin actions",
    headerTitle: "Plugin actions",
    icon: <ScrollText className="w-4 h-4" />,
    importKind: "lazy",
    importer: LazyPluginActionsSettingsTab.preload,
    LazyComponent: LazyPluginActionsSettingsTab,
    searchNavDescription: "Audit log of actions dispatched by installed plugins",
    searchNavKeywords: ["plugins", "audit", "log", "actions", "dispatch", "history", "security"],
    sections: [
      {
        id: "plugin-audit-enable",
        section: "Plugin action audit log",
        title: "Record plugin actions",
        description:
          "Append a structured audit record each time an installed plugin dispatches an action. Arguments are hashed by default.",
        keywords: ["plugin", "audit", "log", "record", "actions", "dispatch", "hash", "privacy"],
      },
    ],
  } satisfies LazySettingsTabEntry,

  {
    id: "canopy",
    scope: "global",
    group: "Integrations",
    settings: ["canopyMode"],
    label: "Canopy",
    icon: <Telescope className="w-4 h-4" />,
    importKind: "lazy",
    importer: LazyCanopySettingsTab.preload,
    LazyComponent: LazyCanopySettingsTab,
    searchNavDescription: "Show or hide Canopy, and turn its reading on or off",
    // The model's own rows render only while Canopy reads (its revision, an update on its
    // way, a failed check), so model searches land on rows that are always there.
    searchNavKeywords: [
      "canopy",
      "inbox",
      "agents",
      "summary",
      "priority",
      "privacy",
      "local",
      "model",
    ],
    sections: [
      {
        id: "canopy-show",
        section: "Reading",
        title: "Show Canopy",
        description: "Its toolbar button, shortcut and command palette entry",
        keywords: ["canopy", "hide", "show", "disable", "remove", "toolbar", "shortcut", "ai"],
      },
      {
        id: "canopy-read-terminals",
        section: "Reading",
        title: "Read agent terminals",
        // The page and the turn-on offer say it with the same words, so search can't drift.
        description: CANOPY_LOCAL,
        keywords: [
          "canopy",
          "privacy",
          "consent",
          "activate",
          "turn on",
          "local",
          "offline",
          "model",
        ],
      },
    ],
  } satisfies LazySettingsTabEntry,

  {
    id: "decisions",
    scope: "global",
    group: "Integrations",
    settings: ["decisions.enabled"],
    label: "Decisions",
    icon: <DecisionsIcon className="w-4 h-4" size={16} />,
    importKind: "lazy",
    importer: LazyDecisionsSettingsTab.preload,
    LazyComponent: LazyDecisionsSettingsTab,
    needsOnClose: true,
    needsIsActive: true,
    searchNavDescription:
      "Answer agents' questions from your phone, through a relay in your own Cloudflare account",
    searchNavKeywords: [
      "integrations",
      "decisions",
      "phone",
      "mobile",
      "ask",
      "question",
      "answer",
      "relay",
      "cloudflare",
    ],
    sections: [
      {
        id: "decisions-enable",
        section: "Decisions",
        title: "Enable Decisions",
        description:
          "Agents ask you a question and end their turn. You answer from your phone, and Daintree types your answer into the terminal that asked. Needs a relay in your own Cloudflare account and a paired phone.",
        keywords: ["decisions", "enable", "phone", "ask human", "question", "answer", "consent"],
      },
      {
        id: "decisions-connection",
        section: "Connection",
        title: "Relay connection",
        description:
          "Whether this computer is connected to the relay in your Cloudflare account, and a check of a relay's URL",
        keywords: [
          "relay",
          "cloudflare",
          "connected",
          "status",
          "worker",
          "server",
          "url",
          "address",
          "check",
          "health",
          "protocol",
          "version",
          "update",
          "claim",
          "deploy",
          "wrangler",
        ],
        requiresEnabled: DECISIONS_REQUIRES_ENABLED,
      },
      {
        id: "decisions-devices",
        section: "Devices",
        title: "Paired phones and tablets",
        description:
          "Phones and tablets paired with this computer, where you answer your agents' questions",
        keywords: [
          "phone",
          "tablet",
          "pair",
          "device",
          "mobile",
          "qr",
          "scan",
          "code",
          "iphone",
          "ipad",
          "android",
          "notifications",
          "push",
          "last seen",
          "revoke",
        ],
        requiresEnabled: DECISIONS_REQUIRES_ENABLED,
      },
      {
        id: "decisions-hosts",
        section: "Remote Hosts",
        title: "Remote Host enrollment",
        description:
          "Whether each Remote Host's agents can ask you through your relay, enrolled automatically or one at a time",
        keywords: [
          "remote host",
          "host",
          "enroll",
          "enrollment",
          "automatic",
          "ssh",
          "remote",
          "revoke",
          "keychain",
        ],
        requiresEnabled: DECISIONS_REQUIRES_ENABLED,
      },
      {
        id: "decisions-rotate-keys",
        section: "Encryption",
        title: "Rotate keys",
        description: "Replaces the shared encryption key without revoking any phone or Host",
        keywords: ["encryption", "keys", "rotate", "rotation", "key", "e2ee", "secret", "security"],
        requiresEnabled: DECISIONS_REQUIRES_ENABLED,
      },
      {
        id: "decisions-agents",
        section: "Agents",
        // Not "Agents …": a title holding "agent" outranks Agents → Default agent for "agent".
        title: "Who can ask you",
        description:
          "Which installed agents get ask_human when they launch, each switched on one at a time. Every agent is off until you switch it on",
        keywords: [
          "agents",
          "ask_human",
          "ask human",
          "mcp",
          "launch",
          "switch",
          "opt in",
          "supported",
          "claude",
          "codex",
          "gemini",
          "qwen",
          "opencode",
          "copilot",
          "amp",
          "mistral",
          "vibe",
        ],
        requiresEnabled: DECISIONS_REQUIRES_ENABLED,
      },
      {
        id: "decisions-involvement",
        section: "Involvement",
        title: "How involved you want to be",
        description:
          "Whether agents ask you while they explore the options or consult other agents first and bring a recommendation, for good or for a while",
        keywords: [
          "involvement",
          "involved",
          "involve",
          "recommend",
          "recommendation",
          "consult",
          "explore",
          "exploring",
          "temporary",
          "for a while",
          "until",
          "agents",
          "preference",
        ],
        requiresEnabled: DECISIONS_REQUIRES_ENABLED,
      },
      {
        id: "decisions-questions",
        section: "Questions",
        title: "Default question expiry",
        description:
          "How long a question on this computer waits when its agent sets no time, never included, and what an expired one authorises",
        keywords: [
          "expiry",
          "expire",
          "expires",
          "timeout",
          "wait",
          "question",
          "authorise",
          "default",
          "never",
        ],
        requiresEnabled: DECISIONS_REQUIRES_ENABLED,
      },
      {
        id: "decisions-questions-inbox",
        section: "Questions",
        title: "Inbox",
        description:
          "Every question your agents asked on this computer: what waits on you, what's being delivered, and what was decided",
        keywords: [
          "inbox",
          "questions",
          "all questions",
          "history",
          "answered",
          "waiting",
          "delivered",
          "asked",
        ],
        requiresEnabled: DECISIONS_REQUIRES_ENABLED,
      },
      {
        id: "decisions-terminal-snapshots",
        section: "Questions",
        title: "Show agent status and recent terminal lines on my phone",
        description:
          "For the agent that asked, only while its question is open, redacted on a best-effort basis",
        keywords: [
          "terminal",
          "snapshot",
          "screen",
          "lines",
          "output",
          "status",
          "state",
          "pane",
          "title",
          "phone",
          "privacy",
          "consent",
          "redact",
        ],
        requiresEnabled: DECISIONS_REQUIRES_ENABLED,
      },
      {
        id: "decisions-hold-phone-pushes",
        section: "Notifications",
        title: "Hold phone notifications while I'm at this computer",
        description:
          "While desktop notifications are on, tells your relay whether you're here, so it waits up to two minutes before notifying your phone of a new question",
        keywords: [
          "presence",
          "present",
          "away",
          "idle",
          "phone",
          "push",
          "hold",
          "delay",
          "desktop",
          "privacy",
        ],
        requiresEnabled: DECISIONS_REQUIRES_ENABLED,
      },
      {
        id: "decisions-agent-stopped-pushes",
        section: "Notifications",
        title: "Notify my phone when an agent stops",
        description:
          "While you're away and outside quiet hours, your relay tells your phone only that an agent stopped, never which one. That covers this computer and the Remote Hosts it's connected to: one with a project open here, or with its notifications turned on.",
        keywords: [
          "phone",
          "push",
          "notification",
          "finished",
          "completed",
          "stopped",
          "done",
          "away",
          "mobile",
        ],
        requiresEnabled: DECISIONS_REQUIRES_ENABLED,
      },
      {
        id: "decisions-policy",
        section: "Policy",
        title: "Workflow gates",
        description:
          "The gates Daintree sets, such as design-review/final, which only you can answer",
        keywords: ["policy", "gate", "workflow", "design review", "human", "required", "approve"],
        requiresEnabled: DECISIONS_REQUIRES_ENABLED,
      },
      {
        id: "decisions-model",
        section: "Decision model",
        title: "Answer automatically",
        description:
          "Lets the decision model answer in your place once it's evaluated, labelled as a proxy's answer and never for a question only you can answer",
        keywords: [
          "proxy",
          "allowlist",
          "decision model",
          "automatic",
          "auto-answer",
          "answer",
          "threshold",
          "confidence",
        ],
        requiresEnabled: DECISIONS_REQUIRES_ENABLED,
      },
      {
        id: "decisions-model-learning",
        section: "Decision model",
        title: "Learn from your answers",
        description:
          "Keeps the questions you answer from your phone on this computer, so the decision model can answer the way you would",
        keywords: ["decision model", "learning", "learn", "history", "proxy", "consent", "model"],
        requiresEnabled: DECISIONS_REQUIRES_ENABLED,
      },
      {
        id: "decisions-model-adapter",
        section: "Decision model",
        title: "Agent CLI",
        description:
          "The agent CLI the decision model runs, and where it sends your past answers (by default Claude Code to Anthropic, Codex CLI to OpenAI, Gemini CLI to Google)",
        keywords: [
          "decision model",
          "adapter",
          "cli",
          "claude",
          "codex",
          "gemini",
          "evaluate",
          "evaluation",
          "report",
          "threshold",
          "confidence",
        ],
        requiresEnabled: DECISIONS_REQUIRES_ENABLED,
      },
      {
        id: "decisions-model-history",
        section: "Decision model",
        title: "Clear history",
        description: "Deletes what the decision model learned on this computer, and its evaluation",
        keywords: ["decision model", "clear", "delete", "history", "forget", "learned"],
        requiresEnabled: DECISIONS_REQUIRES_ENABLED,
      },
      {
        id: "decisions-voice",
        section: "Data",
        title: "Dictating answers",
        description: "Dictation in the phone app isn't end-to-end encrypted",
        keywords: ["voice", "dictation", "speech", "encrypted", "microphone"],
        requiresEnabled: DECISIONS_REQUIRES_ENABLED,
      },
      {
        id: "decisions-recovery-kit-save",
        section: "Data",
        title: "Recovery kit",
        description:
          "Save a file holding this computer's Decisions keys, locked with a passphrase, and verify it",
        keywords: [
          "recovery",
          "recovery kit",
          "kit",
          "backup",
          "restore",
          "keys",
          "passphrase",
          "verify",
          "lost",
        ],
        requiresEnabled: DECISIONS_REQUIRES_ENABLED,
      },
      {
        id: "decisions-data-export",
        section: "Data",
        title: "Export decision history",
        description:
          "Saves every question and answer stored on this computer, with the audit log, to an encrypted file",
        keywords: ["export", "history", "download", "audit", "log", "backup", "passphrase", "save"],
        requiresEnabled: DECISIONS_REQUIRES_ENABLED,
      },
      {
        id: "decisions-data",
        section: "Data",
        title: "What's sent, and where",
        description: "What Decisions sends to your relay, and what the relay can read",
        keywords: ["privacy", "data", "encrypted", "metadata", "push", "consent", "sent"],
        requiresEnabled: DECISIONS_REQUIRES_ENABLED,
      },
    ],
  } satisfies LazySettingsTabEntry,

  {
    id: "run-history",
    scope: "global",
    group: "Integrations",
    settings: ["runHistory"],
    label: "Run history",
    headerTitle: "Run history",
    icon: <History className="w-4 h-4" />,
    importKind: "lazy",
    importer: LazyRunHistorySettingsTab.preload,
    LazyComponent: LazyRunHistorySettingsTab,
    searchNavDescription: "Durable history of recipe runs and fleet broadcasts",
    searchNavKeywords: [
      "integrations",
      "run",
      "history",
      "recipe",
      "fleet",
      "broadcast",
      "automation",
      "outcome",
      "audit",
    ],
    sections: [
      {
        id: "run-history-log",
        section: "Run history",
        title: "Run history",
        description:
          "Review each recipe run and fleet broadcast, including spawned terminals, targets, and failures. Clear the log at any time.",
        keywords: [
          "run",
          "history",
          "recipe",
          "fleet",
          "broadcast",
          "automation",
          "outcome",
          "spawned",
          "clear",
        ],
      },
    ],
  } satisfies LazySettingsTabEntry,

  // ═══ Global — Support ═══
  {
    id: "troubleshooting",
    scope: "global",
    group: "Support",
    settings: ["agentSettings", "gpu", "logLevelOverrides"],
    sectionSettings: {
      "Hardware acceleration": SECTION_SETTINGS.hardwareAcceleration,
      "System health check": SECTION_SETTINGS.systemStatus,
      "Application logs": SECTION_SETTINGS.logging,
      "Developer mode": SECTION_SETTINGS.developerTools,
    },
    label: "Troubleshooting",
    icon: <LifeBuoy className="w-4 h-4" />,
    importKind: "lazy",
    importer: LazyTroubleshootingTab.preload,
    LazyComponent: LazyTroubleshootingTab,
    searchNavDescription: "System health, logs, diagnostics, and developer mode",
    searchNavKeywords: ["support", "troubleshooting", "debug", "logs", "health"],
    sections: [
      {
        id: "troubleshooting-gpu-acceleration",
        section: "Hardware acceleration",
        title: "Hardware acceleration",
        description:
          "Disable GPU hardware acceleration if you experience blank panels or rendering issues",
        keywords: [
          "gpu",
          "hardware",
          "acceleration",
          "blank",
          "white",
          "crash",
          "rendering",
          "graphics",
        ],
      },
      {
        id: "troubleshooting-health",
        section: "System health check",
        title: "System health check",
        description: "Verify Git, Node.js, npm installation and system dependencies",
        keywords: ["health", "check", "git", "node", "npm", "system", "verify", "diagnosis"],
      },
      {
        id: "troubleshooting-logs",
        section: "Application logs",
        title: "Application logs",
        description: "Open log file and clear application logs",
        keywords: ["logs", "debug", "log file", "clear", "application", "output"],
      },
      {
        id: "troubleshooting-devmode",
        section: "Developer mode",
        title: "Developer mode",
        description:
          "Enable developer mode, auto-open diagnostics, verbose logging, persistent verbose logging",
        keywords: [
          "developer",
          "debug",
          "verbose",
          "logging",
          "diagnostics",
          "devtools",
          "DAINTREE_DEBUG",
        ],
      },
      {
        id: "troubleshooting-auto-diagnostics",
        section: "Developer mode",
        title: "Auto-open diagnostics dock",
        description: "Automatically open the diagnostics panel on app startup",
        keywords: ["diagnostics", "dock", "auto", "startup", "open", "developer"],
      },
      {
        id: "troubleshooting-focus-events",
        section: "Developer mode",
        title: "Focus events tab",
        description: "Default to the Events tab when the diagnostics panel opens",
        keywords: ["events", "focus", "diagnostics", "tab", "developer"],
      },
      {
        id: "troubleshooting-verbose-logging",
        section: "Developer mode",
        title: "Verbose logging",
        description: "Enable verbose logging for this session only. Resets on app restart.",
        keywords: ["verbose", "logging", "debug", "log level", "session"],
      },
    ],
  } satisfies LazySettingsTabEntry,

  // ═══ Project — Project ═══
  {
    id: "project:general",
    scope: "project",
    group: "Project",
    settings: ["projectPresentation"],
    label: "General",
    icon: <SettingsIcon className="w-4 h-4" />,
    importKind: "lazy",
    importer: LazyProjectGeneralTab.preload,
    LazyComponent: LazyProjectGeneralTab,
    needsProjectForm: true,
  } satisfies LazySettingsTabEntry,

  {
    id: "project:context",
    scope: "project",
    group: "Project",
    settings: ["projectPresentation"],
    label: "Context",
    icon: <FileCode className="w-4 h-4" />,
    importKind: "lazy",
    importer: LazyProjectContextTab.preload,
    LazyComponent: LazyProjectContextTab,
    needsProjectForm: true,
  } satisfies LazySettingsTabEntry,

  {
    id: "project:variables",
    scope: "project",
    group: "Project",
    settings: ["projectEnv"],
    label: "Variables",
    icon: <KeyRound className="w-4 h-4" />,
    importKind: "lazy",
    importer: LazyProjectVariablesTab.preload,
    LazyComponent: LazyProjectVariablesTab,
    needsProjectForm: true,
  } satisfies LazySettingsTabEntry,

  {
    id: "project:automation",
    scope: "project",
    group: "Project",
    settings: ["worktreeConfig"],
    label: "Worktree setup",
    // Not GitBranch: that glyph names a checked-out branch, while this tab creates them.
    icon: <GitBranchPlus className="w-4 h-4" />,
    importKind: "lazy",
    importer: LazyProjectAutomationTab.preload,
    LazyComponent: LazyProjectAutomationTab,
    needsProjectForm: true,
  } satisfies LazySettingsTabEntry,

  {
    id: "project:recipes",
    scope: "project",
    group: "Project",
    settings: ["appState.recipes"],
    label: "Recipes",
    icon: <Workflow className="w-4 h-4" />,
    importKind: "lazy",
    importer: LazyProjectRecipesTab.preload,
    LazyComponent: LazyProjectRecipesTab,
    needsProjectForm: true,
  } satisfies LazySettingsTabEntry,

  {
    id: "project:schedules",
    scope: "project",
    group: "Project",
    settings: ["file:schedules"],
    label: "Schedules",
    icon: <CalendarClock className="w-4 h-4" />,
    importKind: "lazy",
    importer: LazyProjectSchedulesTab.preload,
    LazyComponent: LazyProjectSchedulesTab,
    // Reads its own schedules over IPC rather than the shared project form.
    needsProjectForm: true,
    needsOnClose: true,
    needsIsActive: true,
  } satisfies LazySettingsTabEntry,

  {
    id: "project:notifications",
    scope: "project",
    group: "Project",
    settings: ["idleTerminalNotify"],
    label: "Notifications",
    icon: <Bell className="w-4 h-4" />,
    importKind: "lazy",
    importer: LazyProjectNotificationsTab.preload,
    LazyComponent: LazyProjectNotificationsTab,
    needsProjectForm: true,
  } satisfies LazySettingsTabEntry,

  {
    id: "project:code-forge",
    scope: "project",
    group: "Project",
    settings: ["forgeEnableDismissedPaths"],
    label: "Code forge",
    icon: <GitPullRequest className="w-4 h-4" />,
    importKind: "lazy",
    importer: LazyProjectCodeForgeTab.preload,
    LazyComponent: LazyProjectCodeForgeTab,
    needsProjectForm: true,
  } satisfies LazySettingsTabEntry,

  {
    id: "project:plugins",
    scope: "project",
    group: "Project",
    settings: ["projectPluginTrust", "projectPluginVisibility"],
    label: "Plugins",
    icon: <Package className="w-4 h-4" />,
    importKind: "lazy",
    importer: LazyProjectPluginsTab.preload,
    LazyComponent: LazyProjectPluginsTab,
    // Routed through ProjectFormTabContent like every other project tab, though
    // it reads its own stores rather than the shared project form.
    needsProjectForm: true,
  } satisfies LazySettingsTabEntry,
] as const satisfies readonly AnySettingsTabEntry[];

// ── Drift guards against settingsTabIds (direction 2) ───────────────────
// Direction 1 (registry id must exist in the tuples) is the `id: SettingsTab`
// field on SettingsTabEntry. Direction 2: every tuple id must have a
// registered entry — `_Missing` is non-never (and this fails to compile) when
// an id is added to settingsTabIds without a registry entry.

/**
 * The scope a tab's content actually writes to — its `contentScope` when it declares
 * one, otherwise the nav scope it is filed under. The dialog's accessible name keys off
 * this rather than `scopeForTab`, so a tab that is filed globally but saves against the
 * current project announces the project instead of claiming to be application-wide.
 */
export function contentScopeForTab(tab: SettingsTab): "global" | "project" {
  // Widened to the interface on purpose: SETTINGS_REGISTRY is `as const`, so `find`
  // returns the literal union of entries and `contentScope` only exists on the members
  // that declare it. The base type is where the optional property lives.
  const entry: AnySettingsTabEntry | undefined = SETTINGS_REGISTRY.find((e) => e.id === tab);
  return entry?.contentScope ?? scopeForTab(tab);
}

/** Whose values the tab edits, from the owners the catalog declares for its settings. */
export function ownerForTab(tab: SettingsTab): SettingsOwner {
  const settings = getSettingsTabEntry(tab)?.settings;
  return settings ? settingsOwnerOf(settings) : "host";
}

type ProjectScopedEntry = Extract<(typeof SETTINGS_REGISTRY)[number], { scope: "project" }>;

type _Missing = Exclude<SettingsTab, (typeof SETTINGS_REGISTRY)[number]["id"]>;
const _assertAllRegistered: _Missing extends never ? true : never = true;
void _assertAllRegistered;

// ── Project tab search metadata (parallel to SETTINGS_REGISTRY entries) ──

export const PROJECT_SETTINGS_SECTIONS: Readonly<
  Record<ProjectSettingsTab, ProjectSettingsTabSearchMeta>
> = {
  "project:general": {
    tabLabel: "General",
    searchNavDescription:
      "Project name, emoji, color, group, icon, dev server and project links configuration",
    searchNavKeywords: [
      "project",
      "name",
      "emoji",
      "color",
      "group",
      "icon",
      "theme",
      "dev server",
      "portal",
    ],
    sections: [
      {
        id: "project-name",
        section: "Project identity",
        title: "Project name",
        description: "Display name for the project",
        keywords: ["name", "title", "label"],
      },
      {
        id: "project-theme",
        section: "Project identity",
        settings: SECTION_SETTINGS.projectTheme,
        title: "Theme",
        description: "Show this project in its own theme instead of the global one",
        keywords: ["theme", "appearance", "colors", "dark", "light", "suggested"],
      },
      {
        id: "project-group",
        section: "Project identity",
        title: "Group",
        description: "Files this project under a heading in the project switcher",
        keywords: ["group", "folder", "organize", "category", "move", "switcher"],
      },
      {
        id: "project-features",
        section: "Features",
        title: "Features",
        description: "Show, demote or hide built-in surfaces such as forge stats in this project",
        keywords: ["features", "presentation", "profile", "hide", "demote", "forge", "toolbar"],
      },
      {
        id: "project-dev-server",
        section: "Dev server",
        title: "Dev server command",
        description: "Command to start the development server for live preview",
        keywords: ["dev", "server", "preview", "start", "command"],
      },
      {
        id: "project-links",
        section: "Project links",
        title: "Project links",
        description: "Addresses offered in this project's links launcher, such as staging",
        keywords: ["links", "launcher", "staging", "production", "dashboard", "url"],
      },
      {
        id: "project-agent-integrations",
        section: "Agent integrations",
        title: "Keep workspace resident",
        description: "Hold this project's view in the cache so a bound MCP session stays reachable",
        keywords: ["resident", "mcp", "cache", "evict", "keep", "warm", "tier"],
      },
      {
        id: "project-in-repo-settings",
        section: "In-repo settings",
        title: "In-repo settings",
        description: "Store project settings in the repository for team sharing",
        keywords: ["repo", "repository", "shared", "team", "daintree.json"],
      },
    ],
  },
  "project:context": {
    tabLabel: "Context",
    searchNavDescription: "Excluded paths, copy tree settings and dictation vocabulary",
    searchNavKeywords: ["project", "context", "exclude", "paths", "copy tree", "dictation"],
    sections: [
      {
        id: "project-excluded-paths",
        section: "Excluded paths",
        title: "Excluded paths",
        description: "Paths to exclude from context tree and file operations",
        keywords: ["exclude", "ignore", "paths", "gitignore", "filter"],
      },
      {
        id: "project-copy-tree",
        section: "Copy tree",
        title: "Copy tree settings",
        description:
          "Configure context size limits, file size limits, and include/exclude patterns",
        keywords: ["copy", "tree", "context", "size", "limit", "include", "exclude"],
      },
      {
        id: "project-dictation-vocabulary",
        section: "Dictation vocabulary",
        title: "Dictation vocabulary",
        description: "Project terms sent with dictation, shared through the repo",
        keywords: ["voice", "dictation", "dictionary", "vocabulary", "terms", "heard as"],
      },
    ],
  },
  "project:variables": {
    tabLabel: "Variables",
    searchNavDescription: "Project environment variables injected into terminals",
    searchNavKeywords: ["project", "variables", "environment", "env", "secrets", "inject"],
    sections: [
      {
        id: "project-env-vars",
        section: "Environment variables",
        title: "Environment variables",
        description: "Project-specific environment variables injected into terminals",
        keywords: ["env", "environment", "variables", "secrets", "inject"],
      },
    ],
  },
  "project:automation": {
    tabLabel: "Worktree setup",
    searchNavDescription:
      "Configure worktree paths, run commands, branch prefix, and terminal defaults",
    searchNavKeywords: [
      "project",
      "automation",
      "run",
      "commands",
      "worktree",
      "terminal",
      "branch",
    ],
    sections: [
      {
        id: "project-run-commands",
        section: "Run commands",
        title: "Run commands",
        description: "Named commands to run in worktree terminals on creation",
        keywords: ["run", "commands", "startup", "init", "worktree"],
      },
      {
        id: "project-branch-prefix",
        section: "Branch prefix",
        title: "Branch prefix",
        description: "Automatic prefix for new branch names (none, username, or custom)",
        keywords: ["branch", "prefix", "username", "git", "naming"],
      },
      {
        id: "project-worktree-path-pattern",
        section: "Worktree path pattern",
        title: "Path pattern",
        description: "Where this project's new worktrees are created, built from path variables",
        keywords: ["worktree", "path", "pattern", "location", "directory", "folder", "variables"],
      },
      {
        id: "project-merged-worktrees",
        section: "Merged worktrees",
        title: "Remove worktrees once their PR has merged",
        description: "Removes clean worktrees Daintree created a day after their PR merged",
        keywords: ["merged", "cleanup", "remove", "delete", "prune", "worktree", "pr", "automatic"],
      },
      {
        // Id kept for deep links; the names follow the heading the page renders, which
        // is what a result with no DOM section lands by.
        id: "project-terminal-settings",
        section: "Terminal defaults",
        title: "Terminal defaults",
        description: "Project-specific shell, shell args, working directory, and scrollback",
        keywords: ["terminal", "shell", "bash", "zsh", "scrollback", "cwd"],
      },
      {
        // Historical id retained (kept as `tab-nav-project:environments` for
        // backward-compatible deep links); the entry is a regular section
        // surfaced inside the Worktree Setup tab, not a separate project tab.
        id: "tab-nav-project:environments",
        section: "Resource environments",
        title: "Resources",
        description: "Remote resource definitions and default worktree mode",
        keywords: ["project", "resources", "environments", "remote", "docker", "akash", "worktree"],
      },
    ],
  },
  "project:recipes": {
    tabLabel: "Recipes",
    searchNavDescription: "Manage terminal recipes and pin a default recipe for new worktrees",
    searchNavKeywords: ["project", "recipes", "template", "terminal", "default", "worktree", "pin"],
    sections: [
      {
        id: "project-default-recipe",
        section: "Terminal recipes",
        title: "Default worktree recipe",
        description: "Pin a recipe to run automatically when creating new worktrees",
        keywords: ["default", "recipe", "worktree", "auto", "launch", "startup", "pin"],
      },
    ],
  },
  "project:schedules": {
    tabLabel: "Schedules",
    searchNavDescription:
      "Agents this project runs on a schedule: their cadence, prompt, and run history",
    searchNavKeywords: [
      "project",
      "schedules",
      "schedule",
      "scheduled",
      "cron",
      "recurring",
      "nightly",
      "timer",
      "automation",
      "agent",
      "runs",
    ],
    sections: [
      {
        id: "project-schedules",
        section: "Agent schedules",
        title: "Schedules",
        description:
          "Run an agent with your prompt at the times you set, and see what each run did",
        keywords: ["schedule", "cron", "recurring", "nightly", "run now", "history", "resume"],
      },
    ],
  },
  "project:notifications": {
    tabLabel: "Notifications",
    searchNavDescription: "Project-specific notification overrides",
    searchNavKeywords: ["project", "notifications", "alerts", "sounds", "overrides"],
  },
  "project:plugins": {
    tabLabel: "Plugins",
    searchNavDescription:
      "This project's own plugins, their per-plugin off switches, and which installed plugins show up here",
    searchNavKeywords: [
      "project",
      "plugins",
      "extensions",
      "trust",
      "enable",
      "disable",
      "mute",
      "off",
      "hide",
      "local settings",
      "staged",
    ],
  },
  "project:code-forge": {
    tabLabel: "Code forge",
    searchNavDescription: "Per-project forge remote configuration for issues, PRs, and pulse data",
    searchNavKeywords: [
      "project",
      "forge",
      "code",
      "github",
      "remote",
      "origin",
      "repository",
      "pull requests",
      "issues",
    ],
    sections: [
      {
        id: "project-code-forge-remote",
        section: "Forge remote",
        title: "Forge remote",
        description: "Select which git remote to use for forge integration",
        keywords: [
          "forge",
          "code",
          "github",
          "remote",
          "origin",
          "git",
          "repository",
          "fetch",
          "push",
        ],
      },
    ],
  },
};

export const PROJECT_TAB_IDS: readonly ProjectSettingsTab[] = SETTINGS_REGISTRY.filter(
  (e): e is ProjectScopedEntry => e.scope === "project"
).map((e) => e.id);

// ── Derived maps ────────────────────────────────────────────────────────

// Keyed as `string` so `getSettingsTabEntry` keeps accepting unvalidated ids.
const _entryMap = new Map<string, AnySettingsTabEntry>(SETTINGS_REGISTRY.map((e) => [e.id, e]));

export function getSettingsTabEntry(id: string): AnySettingsTabEntry | undefined {
  return _entryMap.get(id);
}

export const globalTabTitles = Object.fromEntries(
  (SETTINGS_REGISTRY as readonly AnySettingsTabEntry[])
    .filter((e) => e.scope === "global")
    .map((e) => [e.id, e.headerTitle ?? e.label])
) as Record<GlobalSettingsTab, string>;

export const globalTabIcons: Record<GlobalSettingsTab, ReactNode> = {
  general: <Settings2 className="w-5 h-5 text-text-secondary" />,
  keyboard: <Keyboard className="w-5 h-5 text-text-secondary" />,
  terminal: <LayoutGrid className="w-5 h-5 text-text-secondary" />,
  terminalAppearance: <SquareTerminal className="w-5 h-5 text-text-secondary" />,
  worktree: <FolderGit2 className="w-5 h-5 text-text-secondary" />,
  agents: <Plug className="w-5 h-5 text-text-secondary" />,
  assistant: <DaintreeIcon className="w-5 h-5 text-text-secondary" size={20} />,
  "code-forge": <GitPullRequest className="w-5 h-5 text-text-secondary" />,
  links: <Link className="w-5 h-5 text-text-secondary" />,
  toolbar: <PanelTop className="w-5 h-5 text-text-secondary" />,
  notifications: <Bell className="w-5 h-5 text-text-secondary" />,
  "import-export": <ArrowDownUp className="w-5 h-5 text-text-secondary" />,
  integrations: <Blocks className="w-5 h-5 text-text-secondary" />,
  hosts: <Server className="w-5 h-5 text-text-secondary" />,
  voice: <Mic className="w-5 h-5 text-text-secondary" />,
  canopy: <Telescope className="w-5 h-5 text-text-secondary" />,
  decisions: <DecisionsIcon className="w-5 h-5 text-text-secondary" size={20} />,
  mcp: <McpServerIcon className="w-5 h-5 text-text-secondary" />,
  plugins: <Package className="w-5 h-5 text-text-secondary" />,
  "plugin-actions": <ScrollText className="w-5 h-5 text-text-secondary" />,
  "run-history": <History className="w-5 h-5 text-text-secondary" />,
  environment: <KeyRound className="w-5 h-5 text-text-secondary" />,
  privacy: <Shield className="w-5 h-5 text-text-secondary" />,
  troubleshooting: <LifeBuoy className="w-5 h-5 text-text-secondary" />,
};

export const projectTabTitles = Object.fromEntries(
  (SETTINGS_REGISTRY as readonly AnySettingsTabEntry[])
    .filter((e) => e.scope === "project")
    .map((e) => [e.id, e.headerTitle ?? e.label])
) as Record<ProjectSettingsTab, string>;

export const projectTabIcons: Record<ProjectSettingsTab, ReactNode> = {
  "project:general": <SettingsIcon className="w-5 h-5 text-text-secondary" />,
  "project:context": <FileCode className="w-5 h-5 text-text-secondary" />,
  "project:variables": <KeyRound className="w-5 h-5 text-text-secondary" />,
  "project:automation": <GitBranchPlus className="w-5 h-5 text-text-secondary" />,
  "project:recipes": <Workflow className="w-5 h-5 text-text-secondary" />,
  "project:schedules": <CalendarClock className="w-5 h-5 text-text-secondary" />,
  "project:notifications": <Bell className="w-5 h-5 text-text-secondary" />,
  "project:code-forge": <GitPullRequest className="w-5 h-5 text-text-secondary" />,
  "project:plugins": <Package className="w-5 h-5 text-text-secondary" />,
};

/** Whether rendering `tab` now could suspend on its chunk. Eager tabs never do. */
export function isSettingsTabLoaded(tab: string): boolean {
  const entry = SETTINGS_REGISTRY.find((e) => e.id === tab);
  if (!entry) return false;
  if (entry.importKind !== "lazy") return true;
  return entry.LazyComponent.isLoaded?.() ?? false;
}

export function preloadAllSettingsTabs(): void {
  for (const entry of SETTINGS_REGISTRY) {
    if (entry.importKind === "lazy") {
      void entry.importer();
    }
  }
}

// ── Nav group ordering ──────────────────────────────────────────────────

export interface SettingsNavGroup {
  label: string;
  scope: SettingsScope;
  entries: AnySettingsTabEntry[];
}

const GLOBAL_GROUP_ORDER = ["General", "Terminal", "Assistant", "Integrations", "Support"];

const _globalGroups: SettingsNavGroup[] = GLOBAL_GROUP_ORDER.map((label) => ({
  label,
  scope: "global" as const,
  entries: SETTINGS_REGISTRY.filter((e) => e.scope === "global" && e.group === label),
})).filter((g) => g.entries.length > 0);

const _projectGroups: SettingsNavGroup[] = [
  {
    label: "Project",
    scope: "project" as const,
    entries: SETTINGS_REGISTRY.filter((e) => e.scope === "project"),
  },
].filter((g) => g.entries.length > 0);

export function getSettingsNavGroups(scope: SettingsScope): SettingsNavGroup[] {
  const groups = scope === "global" ? _globalGroups : _projectGroups;
  // Asked each time rather than at load: the window learns which host it drives after boot.
  return groups
    .map((group) => ({
      ...group,
      entries: group.entries.filter((entry) => isSettingsTabAvailable(entry.id)),
    }))
    .filter((group) => group.entries.length > 0);
}
