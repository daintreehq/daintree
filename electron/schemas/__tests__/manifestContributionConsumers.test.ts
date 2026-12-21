import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  AssistantKnowledgeContributionSchema,
  AssistantKnowledgeReferenceSchema,
  AssistantKnowledgeSkillSchema,
  AgentContributionSchema,
  AgentDetectionConfigSchema,
  AgentMcpContributionSchema,
  AgentMcpToolGroupSchema,
  AgentPackagesContributionSchema,
  AgentPresetContributionSchema,
  CanopyViewContributionSchema,
  CommandContributionSchema,
  ContextMenuContributionSchema,
  CredentialFieldSchema,
  DatabaseContributionSchema,
  DatabaseQueryContributionSchema,
  DatabaseQueryParamSchema,
  FileDecorationContributionSchema,
  ContextProviderContributionSchema,
  WorktreeDeleteNotesContributionSchema,
  CloudCredentialFieldSchema,
  CloudProviderContributionSchema,
  FileEditorContributionSchema,
  ElementPickerDetectionRuleSchema,
  ElementPickerProviderContributionSchema,
  ForgeProviderContributionSchema,
  getPluginManifestSchema,
  KeybindingContributionSchema,
  LaunchEntryAgentTargetSchema,
  LaunchEntryCommandTargetSchema,
  LaunchEntryContributionSchema,
  LaunchEntryPanelTargetSchema,
  LayoutContributionSchema,
  LayoutEntryContributionSchema,
  SearchProviderContributionSchema,
  SearchProviderTargetSchema,
  McpServerContributionSchema,
  MenuItemContributionSchema,
  PanelContributionObjectSchema,
  PanelMenuItemSchema,
  PanelToolbarItemSchema,
  PluginApplicationNavigationSchema,
  PluginApplicationSchema,
  PluginApplicationSectionSchema,
  PluginApplicationTourRefSchema,
  PluginServiceProvideContributionSchema,
  PluginServiceRequireContributionSchema,
  PluginServicesContributionSchema,
  ProjectTemplateContributionSchema,
  ProcessToolContributionSchema,
  RecipeContributionSchema,
  RecipeContributionTerminalSchema,
  SettingDefinitionObjectSchema,
  PromptTemplateContributionSchema,
  TerminalLinkContributionSchema,
  TerminalLinkUrlSchema,
  SkillContributionSchema,
  SurfaceContributionsSchema,
  ThemeContributionSchema,
  SurfaceViewSlotSchema,
  ToolbarButtonContributionSchema,
  ToolbarButtonPopoverSchema,
  TourCaptionSchema,
  TourFinishSchema,
  TourChapterSchema,
  TourContributionSchema,
  ViewContributionSchema,
  WorktreeSetupStepContributionSchema,
  SetupStepContributionSchema,
  SetupStepSettingDoneSchema,
  SetupStepAccountDoneSchema,
  SetupStepContextDoneSchema,
  SetupStepSettingsActionSchema,
  SetupStepCommandActionSchema,
} from "../plugin.js";

/**
 * Contract test for #10888: every field the plugin-manifest schema accepts must
 * have a real runtime (or first-party tooling) consumer. The manifest schema is
 * strict and will be frozen at 1.0 — a field an author can set that nothing
 * reads is a silent lie in the public contract. This test walks each
 * `contributes.*` contribution schema (and the high-fanout nested schemas) and
 * asserts every accepted field is present in a hand-authored field→consumer
 * map. A new schema field fails this test until it is wired to a consumer (or
 * cut), which keeps the schema and the runtime from silently drifting apart.
 *
 * The map is the assertion, not the source of truth: it records WHERE and HOW
 * each field is consumed. `mode` distinguishes a value read and applied
 * verbatim from one that only feeds a host-derived value (`danger` → the
 * host-authoritative `effectiveDanger`, #8331), one validated only as a
 * cross-reference against another contribution, and one deliberately validated
 * for shape without runtime authority (documented in the schema). The runtime
 * sweep below is the regression guard; the `satisfies`/assignment check adds a
 * compile-time break when a field is added to a schema without a map entry.
 *
 * Scope note: this is a curated map, not a static usage analysis — it proves a
 * consumer file EXISTS and is documented for every accepted field, and that the
 * schema's field set can't drift from the map. It does not statically prove the
 * cited symbol still reads the field; that stays a human-reviewed claim.
 */

type ConsumerMode = "verbatim" | "derived-input" | "cross-reference" | "intentional-metadata";

const ALL_MODES: readonly ConsumerMode[] = [
  "verbatim",
  "derived-input",
  "cross-reference",
  "intentional-metadata",
];

interface ConsumerRef {
  /** Repo-relative path (POSIX) to a file that consumes the field. */
  file: string;
  /** The symbol / function / component that reads the field, for the reader. */
  symbol: string;
}

interface ConsumerDescriptor {
  mode: ConsumerMode;
  consumers: readonly ConsumerRef[];
  /** Why/how the field is consumed — kept short but always present. */
  note: string;
}

const PLUGIN_SERVICE = "electron/services/PluginService.ts";
const PLUGIN_CONTRIBUTION_REGISTRAR = "electron/services/plugin/PluginContributionRegistrar.ts";
const TERMINAL_ACTIVITY_PATTERNS = "electron/services/pty/terminalActivityPatterns.ts";
const PLUGIN_SETTINGS_FORM = "src/components/Settings/PluginSettingsForm.tsx";
const CODE_FORGE_TAB = "src/components/Settings/CodeForgeSettingsTab.tsx";
const FORGE_REGISTRY = "electron/services/forgeProviderRegistry.ts";
const ELEMENT_PICKER_REGISTRY = "electron/services/elementPickerProviderRegistry.ts";
const AGENT_REGISTRY = "shared/config/pluginAgentRegistry.ts";
const MCP_SUPERVISOR = "electron/services/PluginMcpSupervisor.ts";
const PLUGIN_SCHEMA = "electron/schemas/plugin.ts";
const PLUGIN_TOOLBAR_POPOVER = "src/components/Layout/PluginToolbarPopover.tsx";
const CANOPY_PLUGIN_SECTION = "src/components/Canopy/CanopyPluginSection.tsx";
const SKILL_REGISTRY = "electron/services/plugin/PluginSkillRegistry.ts";
const ASSISTANT_PLUGIN_KNOWLEDGE = "electron/services/AssistantPluginKnowledge.ts";
const PROMPT_TEMPLATE_UTIL = "shared/utils/pluginPromptTemplates.ts";
const PLUGIN_RUNTIME_STORE = "src/store/pluginRuntimeStore.ts";
const PLUGIN_TERMINAL_LINKS = "src/services/terminal/pluginTerminalLinks.ts";
const PLUGIN_TERMINAL_LINK_UTIL = "shared/utils/pluginTerminalLinks.ts";
const PROMPT_TEMPLATE_COMPLETION = "src/components/Terminal/promptTemplateCompletion.ts";
const PROMPT_TEMPLATE_FORM = "src/components/Commands/PromptTemplateForm.tsx";
const THEME_REGISTRY = "electron/services/plugin/PluginThemeRegistry.ts";
const RECIPE_REGISTRY = "electron/services/plugin/PluginRecipeRegistry.ts";
const TOUR_REGISTRY = "electron/services/plugin/PluginTourRegistry.ts";
const PLUGIN_TOURS = "src/components/Tour/pluginTours.tsx";
const PROJECT_TEMPLATE_REGISTRY = "electron/services/plugin/PluginProjectTemplateRegistry.ts";
const PROJECT_TEMPLATE_FILES = "electron/services/plugin/projectTemplateFiles.ts";
const CREATE_PROJECT_DIALOG = "src/components/Project/CreateProjectFolderDialog.tsx";
const RECIPE_SANITIZER = "shared/utils/recipeSanitizer.ts";
const RECIPE_AGENT_STEP = "src/utils/recipeAgentStep.ts";
const PLUGIN_RECIPE_AGENT_TOOLS = "src/utils/pluginRecipeAgentTools.ts";
const ARCHIVE_MANIFEST_PREVIEW = "electron/services/plugin/archiveManifestPreview.ts";
const PROCESS_TOOL_REGISTRY = "shared/config/pluginProcessToolRegistry.ts";
const PLUGIN_ICON_ASSETS = "electron/services/plugin/pluginIconAssets.ts";
const PROCESS_DETECTOR_REGISTRIES = "electron/services/ProcessDetector/registries.ts";
const AGENT_MCP_DECLARED = "electron/services/pluginAgentMcp/declaredEndpoints.ts";
const AGENT_MCP_PROJECT_ENABLEMENT = "electron/services/pluginAgentMcp/projectEnablement.ts";
const AGENT_MCP_CONTRIBUTED_SERVER =
  "electron/services/pluginAgentMcp/contributedServerEndpoint.ts";
const WORKTREE_SETUP_STEP_REGISTRY = "electron/services/worktreeSetupStepRegistry.ts";
const WORKTREE_SETUP_RPC = "electron/services/worktreeSetupRpcServer.ts";
const LIFECYCLE_COMMAND_TRUST = "electron/workspace-host/lifecycleCommandTrust.ts";
const PLUGIN_DATABASE = "electron/services/plugin/pluginDatabase.ts";
const PLUGIN_DATABASE_HANDLE = "shared/utils/pluginDatabaseHandle.ts";
const PROJECT_APPLICATION_PREFLIGHT = "electron/services/plugin/projectApplicationPreflight.ts";
const PLUGIN_HOST_CONTRIBUTIONS = "electron/services/plugin/pluginHostContributionsApi.ts";
const PLUGIN_HOST_NOTIFICATIONS = "electron/services/plugin/pluginHostNotificationsApi.ts";
const PLUGIN_HOST_SETTINGS = "electron/services/plugin/pluginHostSettingsApi.ts";
const PLUGIN_DATABASES_SECTION = "src/components/Plugin/PluginDatabasesSection.tsx";
const DATABASE_ENDPOINT = "electron/services/pluginAgentMcp/databaseEndpoint.ts";
const DECLARED_QUERIES = "electron/services/pluginAgentMcp/declaredQueries.ts";
const GENERIC_PANEL_MENU = "src/components/Panel/genericPanelMenu.ts";
const PLUGIN_PANEL_TOOLBAR = "src/components/Panel/PluginPanelToolbar.tsx";
const SIDEBAR_VIEWS = "src/lib/sidebarViews.ts";
const SIDEBAR_VIEW_HOST = "src/components/Sidebar/SidebarViewHost.tsx";
const PLUGIN_SETUP_CHECKLIST = "src/components/Plugin/PluginSetupChecklist.tsx";
const PLUGIN_SETUP_PROGRESS = "src/services/plugin/pluginSetupProgress.ts";
const PLUGIN_SETUP_SKIPS = "electron/services/plugin/projectPluginSetupSkips.ts";
const SIDEBAR_VIEW_SWITCHER = "src/components/Sidebar/SidebarViewSwitcher.tsx";
const LAUNCH_ENTRY_REGISTRY = "shared/config/pluginLaunchEntryRegistry.ts";
const DOCK_LAUNCH_ITEMS = "src/components/Layout/dockLaunchItems.ts";
const APPLY_PLUGIN_LAYOUT = "src/services/layout/applyPluginLayout.ts";
const SEARCH_PROVIDER_REGISTRY = "electron/services/plugin/pluginSearchProviderRegistry.ts";
const PLUGIN_SEARCH_SERVICE = "electron/services/plugin/PluginSearchService.ts";
const QUICK_SWITCHER = "src/components/QuickSwitcher/QuickSwitcher.tsx";
const OPEN_PLUGIN_SEARCH_HIT = "src/components/QuickSwitcher/openPluginSearchHit.ts";
const PROJECT_APPLICATION = "shared/utils/projectApplication.ts";
const APPLICATION_NAVIGATION = "shared/utils/applicationNavigation.ts";
const APPLICATION_NAVIGATION_SERVICE = "src/services/plugin/applicationNavigation.ts";
const APPLICATION_NAVIGATION_STORE = "src/store/applicationNavigationStore.ts";
const USE_APPLICATION_NAVIGATION = "src/hooks/useApplicationNavigation.ts";
const PROJECT_PLUGIN_CONTROLLER = "electron/services/plugin/ProjectPluginController.ts";
const PROJECT_PLUGIN_STORE = "src/store/projectPluginStore.ts";
const PROJECT_HOME_STORE = "src/store/projectHomeStore.ts";
const PROJECT_APPLICATION_WELCOME = "src/hooks/useProjectApplicationWelcome.ts";
const SERVICE_BROKER = "electron/services/plugin/PluginServiceBroker.ts";

/**
 * The schemas swept for field coverage. The first block matches the fourteen
 * `contributes.*` array kinds one-to-one; the second block covers the
 * high-fanout nested object schemas (a new detection tuning field or credential
 * field would otherwise be able to drift silently under a top-level kind).
 */
const SWEPT_SCHEMAS = {
  panels: PanelContributionObjectSchema,
  toolbarButtons: ToolbarButtonContributionSchema,
  canopyViews: CanopyViewContributionSchema,
  launchEntries: LaunchEntryContributionSchema,
  layouts: LayoutContributionSchema,
  searchProviders: SearchProviderContributionSchema,
  menuItems: MenuItemContributionSchema,
  keybindings: KeybindingContributionSchema,
  contextMenus: ContextMenuContributionSchema,
  commands: CommandContributionSchema,
  views: ViewContributionSchema,
  mcpServers: McpServerContributionSchema,
  skills: SkillContributionSchema,
  themes: ThemeContributionSchema,
  promptTemplates: PromptTemplateContributionSchema,
  terminalLinks: TerminalLinkContributionSchema,
  contextProviders: ContextProviderContributionSchema,
  forgeProviders: ForgeProviderContributionSchema,
  elementPickerProviders: ElementPickerProviderContributionSchema,
  fileDecorationProviders: FileDecorationContributionSchema,
  worktreeDeleteNotes: WorktreeDeleteNotesContributionSchema,
  cloudProviders: CloudProviderContributionSchema,
  fileEditors: FileEditorContributionSchema,
  agents: AgentContributionSchema,
  processTools: ProcessToolContributionSchema,
  settings: SettingDefinitionObjectSchema,
  recipes: RecipeContributionSchema,
  agentMcp: AgentMcpContributionSchema,
  tours: TourContributionSchema,
  projectTemplates: ProjectTemplateContributionSchema,
  databases: DatabaseContributionSchema,
  worktreeSetupSteps: WorktreeSetupStepContributionSchema,
  setup: SetupStepContributionSchema,
  surfaces: SurfaceContributionsSchema,
  services: PluginServicesContributionSchema,
  "services.provides": PluginServiceProvideContributionSchema,
  "services.requires": PluginServiceRequireContributionSchema,
  "databases.queries": DatabaseQueryContributionSchema,
  "databases.queries.params": DatabaseQueryParamSchema,
  "agentMcp.groups": AgentMcpToolGroupSchema,
  "panels.menu": PanelMenuItemSchema,
  "panels.toolbar": PanelToolbarItemSchema,
  "agents.detection": AgentDetectionConfigSchema,
  "agents.packages": AgentPackagesContributionSchema,
  "agents.presets": AgentPresetContributionSchema,
  "surfaces.emptyCanvas": SurfaceViewSlotSchema,
  "surfaces.projectHome": SurfaceViewSlotSchema,
  "surfaces.worktreeCreate": SurfaceViewSlotSchema,
  "toolbarButtons.popover": ToolbarButtonPopoverSchema,
  "launchEntries.panel": LaunchEntryPanelTargetSchema,
  "launchEntries.command": LaunchEntryCommandTargetSchema,
  "launchEntries.agent": LaunchEntryAgentTargetSchema,
  "layouts.entries": LayoutEntryContributionSchema,
  "searchProviders.target": SearchProviderTargetSchema,
  "terminalLinks.url": TerminalLinkUrlSchema,
  "recipes.terminals": RecipeContributionTerminalSchema,
  "forgeProviders.credentialFields": CredentialFieldSchema,
  "forgeProviders.slots": ForgeProviderContributionSchema.shape.slots,
  "cloudProviders.credentialFields": CloudCredentialFieldSchema,
  "elementPickerProviders.detection": ElementPickerDetectionRuleSchema,
  "tours.chapters": TourChapterSchema,
  "tours.chapters.captions": TourCaptionSchema,
  "tours.finish": TourFinishSchema,
  "setup.done.setting": SetupStepSettingDoneSchema,
  "setup.done.account": SetupStepAccountDoneSchema,
  "setup.done.context": SetupStepContextDoneSchema,
  "setup.action.settings": SetupStepSettingsActionSchema,
  "setup.action.command": SetupStepCommandActionSchema,
  // Optional and not defaulted, like `account`, so it is swept here rather
  // than as one of the kinds an empty manifest materializes.
  assistantKnowledge: AssistantKnowledgeContributionSchema,
  "assistantKnowledge.skills": AssistantKnowledgeSkillSchema,
  "assistantKnowledge.references": AssistantKnowledgeReferenceSchema,
  // Top-level and optional, outside `contributes`, so it never shows up on the
  // empty-manifest parse and is swept here by name.
  application: PluginApplicationSchema,
  "application.welcomeTour": PluginApplicationTourRefSchema,
  "application.navigation": PluginApplicationNavigationSchema,
  "application.navigation.sections": PluginApplicationSectionSchema,
} as const;

type SweptGroup = keyof typeof SWEPT_SCHEMAS;

/**
 * The fourteen keys that must line up one-to-one with `contributes.*`. Kept
 * separate from the nested-group keys so the "no unknown contribution kind"
 * guard can compare against exactly the parsed `contributes` shape.
 */
const TOP_LEVEL_GROUPS = [
  "panels",
  "toolbarButtons",
  "canopyViews",
  "launchEntries",
  "layouts",
  "searchProviders",
  "menuItems",
  "keybindings",
  "contextMenus",
  "commands",
  "views",
  "mcpServers",
  "skills",
  "themes",
  "promptTemplates",
  "terminalLinks",
  "contextProviders",
  "forgeProviders",
  "elementPickerProviders",
  "fileDecorationProviders",
  "worktreeDeleteNotes",
  "cloudProviders",
  "fileEditors",
  "agents",
  "processTools",
  "settings",
  "recipes",
  "agentMcp",
  "tours",
  "projectTemplates",
  "databases",
  "worktreeSetupSteps",
  "setup",
  "surfaces",
  "services",
] as const;

/** Reduce a swept schema entry to its ZodObject and read the field keys. */
function shapeKeys(schema: z.ZodType): string[] {
  const object =
    schema instanceof z.ZodObject
      ? schema
      : (schema as z.ZodOptional<z.ZodObject<z.ZodRawShape>>).unwrap();
  if (!(object instanceof z.ZodObject)) {
    throw new Error("Expected a ZodObject (directly or under an optional wrapper)");
  }
  return Object.keys(object.shape).sort();
}

/**
 * Compile-time coverage: `satisfies` this type checks the map literal in BOTH
 * directions per group — a NEW schema field breaks the build here (map missing
 * the key) and a STALE map entry for a removed field is flagged as excess. This
 * is the fast signal; the runtime sweep below is the backstop that also guards
 * against `z.infer` edge cases and anyone weakening these types.
 */
type ForgeSlots = NonNullable<z.infer<typeof ForgeProviderContributionSchema>["slots"]>;
type FieldConsumerCoverage = {
  panels: Record<keyof z.infer<typeof PanelContributionObjectSchema>, ConsumerDescriptor>;
  toolbarButtons: Record<keyof z.infer<typeof ToolbarButtonContributionSchema>, ConsumerDescriptor>;
  canopyViews: Record<keyof z.infer<typeof CanopyViewContributionSchema>, ConsumerDescriptor>;
  launchEntries: Record<keyof z.infer<typeof LaunchEntryContributionSchema>, ConsumerDescriptor>;
  "launchEntries.panel": Record<
    keyof z.infer<typeof LaunchEntryPanelTargetSchema>,
    ConsumerDescriptor
  >;
  "launchEntries.command": Record<
    keyof z.infer<typeof LaunchEntryCommandTargetSchema>,
    ConsumerDescriptor
  >;
  "launchEntries.agent": Record<
    keyof z.infer<typeof LaunchEntryAgentTargetSchema>,
    ConsumerDescriptor
  >;
  layouts: Record<keyof z.infer<typeof LayoutContributionSchema>, ConsumerDescriptor>;
  "layouts.entries": Record<
    keyof z.infer<typeof LayoutEntryContributionSchema>,
    ConsumerDescriptor
  >;
  searchProviders: Record<
    keyof z.infer<typeof SearchProviderContributionSchema>,
    ConsumerDescriptor
  >;
  "searchProviders.target": Record<
    keyof z.infer<typeof SearchProviderTargetSchema>,
    ConsumerDescriptor
  >;
  menuItems: Record<keyof z.infer<typeof MenuItemContributionSchema>, ConsumerDescriptor>;
  keybindings: Record<keyof z.infer<typeof KeybindingContributionSchema>, ConsumerDescriptor>;
  contextMenus: Record<keyof z.infer<typeof ContextMenuContributionSchema>, ConsumerDescriptor>;
  commands: Record<keyof z.infer<typeof CommandContributionSchema>, ConsumerDescriptor>;
  views: Record<keyof z.infer<typeof ViewContributionSchema>, ConsumerDescriptor>;
  mcpServers: Record<keyof z.infer<typeof McpServerContributionSchema>, ConsumerDescriptor>;
  skills: Record<keyof z.infer<typeof SkillContributionSchema>, ConsumerDescriptor>;
  themes: Record<keyof z.infer<typeof ThemeContributionSchema>, ConsumerDescriptor>;
  promptTemplates: Record<
    keyof z.infer<typeof PromptTemplateContributionSchema>,
    ConsumerDescriptor
  >;
  terminalLinks: Record<keyof z.infer<typeof TerminalLinkContributionSchema>, ConsumerDescriptor>;
  "terminalLinks.url": Record<keyof z.infer<typeof TerminalLinkUrlSchema>, ConsumerDescriptor>;
  contextProviders: Record<
    keyof z.infer<typeof ContextProviderContributionSchema>,
    ConsumerDescriptor
  >;
  forgeProviders: Record<keyof z.infer<typeof ForgeProviderContributionSchema>, ConsumerDescriptor>;
  elementPickerProviders: Record<
    keyof z.infer<typeof ElementPickerProviderContributionSchema>,
    ConsumerDescriptor
  >;
  fileDecorationProviders: Record<
    keyof z.infer<typeof FileDecorationContributionSchema>,
    ConsumerDescriptor
  >;
  worktreeDeleteNotes: Record<
    keyof z.infer<typeof WorktreeDeleteNotesContributionSchema>,
    ConsumerDescriptor
  >;
  cloudProviders: Record<keyof z.infer<typeof CloudProviderContributionSchema>, ConsumerDescriptor>;
  "cloudProviders.credentialFields": Record<
    keyof z.infer<typeof CloudCredentialFieldSchema>,
    ConsumerDescriptor
  >;
  fileEditors: Record<keyof z.infer<typeof FileEditorContributionSchema>, ConsumerDescriptor>;
  agents: Record<keyof z.infer<typeof AgentContributionSchema>, ConsumerDescriptor>;
  processTools: Record<keyof z.infer<typeof ProcessToolContributionSchema>, ConsumerDescriptor>;
  settings: Record<keyof z.infer<typeof SettingDefinitionObjectSchema>, ConsumerDescriptor>;
  recipes: Record<keyof z.infer<typeof RecipeContributionSchema>, ConsumerDescriptor>;
  agentMcp: Record<keyof z.infer<typeof AgentMcpContributionSchema>, ConsumerDescriptor>;
  databases: Record<keyof z.infer<typeof DatabaseContributionSchema>, ConsumerDescriptor>;
  worktreeSetupSteps: Record<
    keyof z.infer<typeof WorktreeSetupStepContributionSchema>,
    ConsumerDescriptor
  >;
  "databases.queries": Record<
    keyof z.infer<typeof DatabaseQueryContributionSchema>,
    ConsumerDescriptor
  >;
  "databases.queries.params": Record<
    keyof z.infer<typeof DatabaseQueryParamSchema>,
    ConsumerDescriptor
  >;
  "agentMcp.groups": Record<keyof z.infer<typeof AgentMcpToolGroupSchema>, ConsumerDescriptor>;
  surfaces: Record<keyof z.infer<typeof SurfaceContributionsSchema>, ConsumerDescriptor>;
  services: Record<keyof z.infer<typeof PluginServicesContributionSchema>, ConsumerDescriptor>;
  "services.provides": Record<
    keyof z.infer<typeof PluginServiceProvideContributionSchema>,
    ConsumerDescriptor
  >;
  "services.requires": Record<
    keyof z.infer<typeof PluginServiceRequireContributionSchema>,
    ConsumerDescriptor
  >;
  "panels.menu": Record<keyof z.infer<typeof PanelMenuItemSchema>, ConsumerDescriptor>;
  "panels.toolbar": Record<keyof z.infer<typeof PanelToolbarItemSchema>, ConsumerDescriptor>;
  "agents.detection": Record<keyof z.infer<typeof AgentDetectionConfigSchema>, ConsumerDescriptor>;
  "agents.packages": Record<
    keyof z.infer<typeof AgentPackagesContributionSchema>,
    ConsumerDescriptor
  >;
  "agents.presets": Record<keyof z.infer<typeof AgentPresetContributionSchema>, ConsumerDescriptor>;
  "surfaces.emptyCanvas": Record<keyof z.infer<typeof SurfaceViewSlotSchema>, ConsumerDescriptor>;
  "surfaces.projectHome": Record<keyof z.infer<typeof SurfaceViewSlotSchema>, ConsumerDescriptor>;
  "surfaces.worktreeCreate": Record<
    keyof z.infer<typeof SurfaceViewSlotSchema>,
    ConsumerDescriptor
  >;
  assistantKnowledge: Record<
    keyof z.infer<typeof AssistantKnowledgeContributionSchema>,
    ConsumerDescriptor
  >;
  "assistantKnowledge.skills": Record<
    keyof z.infer<typeof AssistantKnowledgeSkillSchema>,
    ConsumerDescriptor
  >;
  "assistantKnowledge.references": Record<
    keyof z.infer<typeof AssistantKnowledgeReferenceSchema>,
    ConsumerDescriptor
  >;
  application: Record<keyof z.infer<typeof PluginApplicationSchema>, ConsumerDescriptor>;
  "application.welcomeTour": Record<
    keyof z.infer<typeof PluginApplicationTourRefSchema>,
    ConsumerDescriptor
  >;
  "application.navigation": Record<
    keyof z.infer<typeof PluginApplicationNavigationSchema>,
    ConsumerDescriptor
  >;
  "application.navigation.sections": Record<
    keyof z.infer<typeof PluginApplicationSectionSchema>,
    ConsumerDescriptor
  >;
  "toolbarButtons.popover": Record<
    keyof z.infer<typeof ToolbarButtonPopoverSchema>,
    ConsumerDescriptor
  >;
  "recipes.terminals": Record<
    keyof z.infer<typeof RecipeContributionTerminalSchema>,
    ConsumerDescriptor
  >;
  "forgeProviders.credentialFields": Record<
    keyof z.infer<typeof CredentialFieldSchema>,
    ConsumerDescriptor
  >;
  "forgeProviders.slots": Record<keyof ForgeSlots, ConsumerDescriptor>;
  "elementPickerProviders.detection": Record<
    keyof z.infer<typeof ElementPickerDetectionRuleSchema>,
    ConsumerDescriptor
  >;
  tours: Record<keyof z.infer<typeof TourContributionSchema>, ConsumerDescriptor>;
  projectTemplates: Record<
    keyof z.infer<typeof ProjectTemplateContributionSchema>,
    ConsumerDescriptor
  >;
  "tours.chapters": Record<keyof z.infer<typeof TourChapterSchema>, ConsumerDescriptor>;
  "tours.chapters.captions": Record<keyof z.infer<typeof TourCaptionSchema>, ConsumerDescriptor>;
  "tours.finish": Record<keyof z.infer<typeof TourFinishSchema>, ConsumerDescriptor>;
  setup: Record<keyof z.infer<typeof SetupStepContributionSchema>, ConsumerDescriptor>;
  "setup.done.setting": Record<
    keyof z.infer<typeof SetupStepSettingDoneSchema>,
    ConsumerDescriptor
  >;
  "setup.done.account": Record<
    keyof z.infer<typeof SetupStepAccountDoneSchema>,
    ConsumerDescriptor
  >;
  "setup.done.context": Record<
    keyof z.infer<typeof SetupStepContextDoneSchema>,
    ConsumerDescriptor
  >;
  "setup.action.settings": Record<
    keyof z.infer<typeof SetupStepSettingsActionSchema>,
    ConsumerDescriptor
  >;
  "setup.action.command": Record<
    keyof z.infer<typeof SetupStepCommandActionSchema>,
    ConsumerDescriptor
  >;
};

const MANIFEST_CONTRIBUTION_FIELD_CONSUMERS = {
  panels: {
    id: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (panelId `${name}.${id}`)",
        },
      ],
      note: "Namespaced into the registered panel-kind id.",
    },
    name: {
      mode: "verbatim",
      consumers: [{ file: "shared/config/panelKindRegistry.ts", symbol: "registerPanelKind" }],
      note: "Registered as the panel kind's display name.",
    },
    iconId: {
      mode: "derived-input",
      consumers: [
        { file: "shared/config/panelKindRegistry.ts", symbol: "registerPanelKind" },
        { file: PLUGIN_ICON_ASSETS, symbol: "loadPluginCustomIcons" },
      ],
      note: "Registered as the panel kind icon; a `./…svg` reference is loaded and rewritten to its custom-icon runtime key first (#13143).",
    },
    color: {
      mode: "verbatim",
      consumers: [{ file: "shared/config/panelKindRegistry.ts", symbol: "registerPanelKind" }],
      note: "Registered as the panel kind accent color.",
    },
    hasPty: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (panels loop)",
        },
      ],
      note: "Selects PTY vs view rendering and gates the view componentPath attach.",
    },
    canRestart: {
      mode: "verbatim",
      consumers: [{ file: "shared/config/panelKindRegistry.ts", symbol: "registerPanelKind" }],
      note: "Registered as the panel kind restart policy.",
    },
    canConvert: {
      mode: "verbatim",
      consumers: [{ file: "shared/config/panelKindRegistry.ts", symbol: "registerPanelKind" }],
      note: "Registered as the panel kind convert policy.",
    },
    showInPalette: {
      mode: "verbatim",
      consumers: [{ file: "shared/config/panelKindRegistry.ts", symbol: "registerPanelKind" }],
      note: "Registered as the panel kind palette visibility.",
    },
    dockable: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (panels loop) → registerPanelKind",
        },
      ],
      note: "Registered as the panel kind dock eligibility; undefined defaults to dockable, false opts out (panelKindIsDockable).",
    },
    stateVersion: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (panels loop) → registerPanelKind",
        },
      ],
      note: "Registered as the panel kind's extensionState schema version; stamped onto the panel record at the write gate (setPanelExtensionState) and enforced on restore by decodePanelExtensionState, which refuses a bag written above it (#12280).",
    },
    scope: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (panels loop) → registerPanelKind",
        },
        {
          file: "src/services/actions/definitions/panelCoreActions.ts",
          symbol: "panel.openPluginPanel (panelKindIsProjectScoped)",
        },
      ],
      note: "Registered as the panel kind's scope; panel.openPluginPanel opens a project-scoped kind with no worktree (dock by default), which the dock and dialogs show in every worktree (#13778).",
    },
    reportsActivity: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (panels loop) → registerPanelKind",
        },
        {
          file: "electron/services/plugin/pluginHostPresentationApi.ts",
          symbol: "setPanelActivity (declaration and panel-kind gate)",
        },
        {
          file: "src/lib/pluginPanelActivityPresentation.ts",
          symbol: "resolveActivityReporter",
        },
        {
          file: "src/components/Plugin/PluginDetailPane.tsx",
          symbol: "PluginContributedPanels (Reports activity)",
        },
      ],
      note: "Registered as the panel kind's activity opt-in; host.setPanelActivity refuses a plugin with no declaring kind and a known panel of an undeclared kind, the renderer draws a report only on a declaring kind, and the plugin manager lists the kind as reporting activity (#13820).",
    },
    menu: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (panels loop → PanelKindConfig.pluginMenu)",
        },
        { file: GENERIC_PANEL_MENU, symbol: "readPanelKindMenuCapabilities (pluginMenuItems)" },
      ],
      note: "Registered on the panel kind and drawn by both panel menus, above the plugin's own entries, once each action is registered.",
    },
    toolbar: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (panels loop → PanelKindConfig.pluginToolbar)",
        },
        { file: PLUGIN_PANEL_TOOLBAR, symbol: "resolvePluginToolbarButtons" },
      ],
      note: "Registered on the panel kind and drawn as buttons in the panel header once each action is registered.",
    },
  },
  "panels.toolbar": {
    actionId: {
      mode: "verbatim",
      consumers: [
        { file: PLUGIN_SCHEMA, symbol: "manifest superRefine (panel_toolbar_action_not_own)" },
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (qualifyActionId → pluginToolbar)",
        },
        { file: PLUGIN_PANEL_TOOLBAR, symbol: "PluginPanelToolbarItem (dispatch)" },
      ],
      note: "Checked to be the plugin's own action, qualified to the instance namespace and dispatched with { panelId }; the authored id is kept as the stateKey the view's setToolbarItemState names.",
    },
    label: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_PANEL_TOOLBAR,
          symbol: "resolvePluginToolbarButtons (label ?? action title)",
        },
      ],
      note: "The button's accessible name and resting tooltip; the action's registered title when absent.",
    },
    iconId: {
      mode: "derived-input",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (resolveIconId → pluginToolbar)",
        },
        { file: PLUGIN_PANEL_TOOLBAR, symbol: "PluginPanelToolbarItem (resolvePluginIcon)" },
      ],
      note: "Drawn as the button's glyph, resolved like a panel's own iconId; absent, the label is drawn as text.",
    },
    status: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_PANEL_TOOLBAR, symbol: "PluginPanelToolbarStatus" }],
      note: "Draws the live state's text, updatedAt age and tone beside the button.",
    },
  },
  "panels.menu": {
    actionId: {
      mode: "verbatim",
      consumers: [
        { file: PLUGIN_SCHEMA, symbol: "manifest superRefine (panel_menu_action_not_own)" },
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (qualifyActionId → pluginMenu)",
        },
        { file: GENERIC_PANEL_MENU, symbol: "pluginMenuCommandActionId" },
      ],
      note: "Checked to be the plugin's own action, qualified to the instance namespace, then dispatched with { panelId } from the panel menus.",
    },
    label: {
      mode: "verbatim",
      consumers: [
        {
          file: GENERIC_PANEL_MENU,
          symbol: "readPanelKindMenuCapabilities (label ?? action title)",
        },
      ],
      note: "The menu row's text; the action's registered title when absent.",
    },
  },
  toolbarButtons: {
    id: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar → registerToolbarButton",
        },
      ],
      note: "Namespaced into the registered toolbar button id.",
    },
    label: {
      mode: "verbatim",
      consumers: [
        { file: "shared/config/toolbarButtonRegistry.ts", symbol: "registerToolbarButton" },
      ],
      note: "Registered as the toolbar button label.",
    },
    iconId: {
      mode: "derived-input",
      consumers: [
        { file: "shared/config/toolbarButtonRegistry.ts", symbol: "registerToolbarButton" },
        { file: PLUGIN_ICON_ASSETS, symbol: "loadPluginCustomIcons" },
      ],
      note: "Registered as the toolbar button icon; a `./…svg` reference is loaded and rewritten to its custom-icon runtime key first (#13143).",
    },
    actionId: {
      mode: "verbatim",
      consumers: [
        { file: "shared/config/toolbarButtonRegistry.ts", symbol: "registerToolbarButton" },
      ],
      note: "Registered as the action the button dispatches.",
    },
    popover: {
      mode: "derived-input",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "manifest superRefine (toolbar_button_behavior_*)",
        },
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar → registerToolbarButton (popover)",
        },
        { file: PLUGIN_TOOLBAR_POPOVER, symbol: "PluginToolbarPopover" },
      ],
      note: "Exclusive with actionId. Registered as the popover the button opens instead of dispatching, drawn by the host around the named view (#13784).",
    },
    menu: {
      mode: "derived-input",
      consumers: [
        { file: PLUGIN_SCHEMA, symbol: "manifest superRefine (toolbar_button_menu_*)" },
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar → registerToolbarButton",
        },
        {
          file: "src/components/Layout/pluginToolbarMenu.ts",
          symbol: "resolvePluginToolbarMenu",
        },
      ],
      note: "Qualified into the plugin instance's namespace and registered on the button; the toolbar draws it as a split button's chevron menu or a menu button, and the tray as a submenu, each item shown while its action is registered (#13786).",
    },
    priority: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (priority ?? 3)",
        },
        {
          file: "src/components/Layout/PluginTrayButton.tsx",
          symbol: "groupPluginToolbarButtons",
        },
      ],
      note: "Registered as the toolbar button ordering priority (defaulted to 3), consumed by the plugin tray's within-group sort (#11304).",
    },
    when: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar → trackPluginExpression",
        },
        { file: "src/hooks/usePluginToolbarButtons.ts", symbol: "useVisiblePluginToolbarButtons" },
      ],
      note: "Registered on the toolbar button config and evaluated live in the renderer; a false clause drops the button from the toolbar and the tray without touching its saved position.",
    },
  },
  launchEntries: {
    id: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar → registerPluginLaunchEntry",
        },
      ],
      note: "Namespaced into the runtime entry id `{pluginId}.{id}`, which also keys the entry's toolbar pin.",
    },
    label: {
      mode: "verbatim",
      consumers: [
        { file: LAUNCH_ENTRY_REGISTRY, symbol: "registerPluginLaunchEntry" },
        { file: DOCK_LAUNCH_ITEMS, symbol: "toPluginEntryItem" },
      ],
      note: "The launcher row's text and its pinned button's label.",
    },
    iconId: {
      mode: "derived-input",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (resolveIconId)",
        },
        { file: PLUGIN_ICON_ASSETS, symbol: "collectPluginCustomIconRefs" },
      ],
      note: "The row's glyph; a `./…svg` reference is loaded and rewritten to its custom-icon runtime key first.",
    },
    description: {
      mode: "verbatim",
      consumers: [
        { file: DOCK_LAUNCH_ITEMS, symbol: "toPluginEntryItem" },
        { file: "src/components/Layout/DockLaunchButton.tsx", symbol: "DockLaunchOption (title)" },
      ],
      note: "Searched, and shown as the row's tooltip and accessible description.",
    },
    priority: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (priority ?? 3)",
        },
        { file: DOCK_LAUNCH_ITEMS, symbol: "buildPluginGroups" },
      ],
      note: "Orders entries within their plugin's group (defaulted to 3).",
    },
    when: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar → trackPluginExpression",
        },
        { file: DOCK_LAUNCH_ITEMS, symbol: "buildPluginGroups (evaluateWhenClause)" },
      ],
      note: "Evaluated live against the chrome context; a false clause drops the row without unpinning it.",
    },
    showInEmptyState: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar → registerPluginLaunchEntry",
        },
        { file: DOCK_LAUNCH_ITEMS, symbol: "buildEmptyCanvasPluginGroups" },
      ],
      note: 'Opts the entry into the stock empty-canvas launcher\'s "From <plugin>" band; only an explicit true does.',
    },
    panel: {
      mode: "derived-input",
      consumers: [
        { file: PLUGIN_SCHEMA, symbol: "manifest superRefine (launch_entry_target_*)" },
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (launch entry panel target)",
        },
      ],
      note: "One of three exclusive targets: open one of the plugin's own panels.",
    },
    command: {
      mode: "derived-input",
      consumers: [
        { file: PLUGIN_SCHEMA, symbol: "manifest superRefine (launch_entry_command_not_own)" },
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (qualifyActionId)",
        },
      ],
      note: "One of three exclusive targets: dispatch one of the plugin's own commands.",
    },
    agent: {
      mode: "derived-input",
      consumers: [
        { file: PLUGIN_SCHEMA, symbol: "LaunchEntryAgentTargetSchema" },
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (launch entry agent target)",
        },
      ],
      note: "One of three exclusive targets: start an agent with a first prompt.",
    },
  },
  "launchEntries.panel": {
    id: {
      mode: "derived-input",
      consumers: [
        { file: PLUGIN_SCHEMA, symbol: "manifest superRefine (launch_entry_panel_unknown)" },
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (toRuntimePanelKindId)",
        },
      ],
      note: "Resolved to the runtime panel kind id, project-qualified for a project plugin.",
    },
    args: {
      mode: "verbatim",
      consumers: [{ file: DOCK_LAUNCH_ITEMS, symbol: "activatePluginLaunchEntry (initialArgs)" }],
      note: "Handed to `panel.openPluginPanel` as `initialArgs`.",
    },
    placement: {
      mode: "derived-input",
      consumers: [
        { file: PLUGIN_SCHEMA, symbol: "manifest superRefine (launch_entry_panel_placement)" },
        { file: DOCK_LAUNCH_ITEMS, symbol: "entryPresentation" },
      ],
      note: "Mapped to `panel.openPluginPanel`'s presentation, `grid` as `panel`.",
    },
  },
  "launchEntries.command": {
    actionId: {
      mode: "derived-input",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (qualifyActionId)",
        },
        { file: DOCK_LAUNCH_ITEMS, symbol: "activatePluginLaunchEntry" },
      ],
      note: "Rewritten into the instance namespace and dispatched, after an own-namespace check.",
    },
    args: {
      mode: "verbatim",
      consumers: [{ file: DOCK_LAUNCH_ITEMS, symbol: "activatePluginLaunchEntry" }],
      note: "Passed to the dispatched action as its arguments.",
    },
  },
  "launchEntries.agent": {
    id: {
      mode: "verbatim",
      consumers: [{ file: DOCK_LAUNCH_ITEMS, symbol: "activatePluginLaunchEntry (onLaunchAgent)" }],
      note: "The agent the surface's own launch starts.",
    },
    prompt: {
      mode: "verbatim",
      consumers: [{ file: DOCK_LAUNCH_ITEMS, symbol: "activatePluginLaunchEntry (onLaunchAgent)" }],
      note: "The launch's first turn, and the only thing about it the plugin chooses.",
    },
  },
  layouts: {
    id: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar → registerPluginLayout",
        },
        { file: APPLY_PLUGIN_LAYOUT, symbol: "resolveLayout" },
      ],
      note: "Namespaced into the runtime layout id `{pluginId}.{id}`, which a plugin's own `layout.apply` names and the palette row is keyed by.",
    },
    name: {
      mode: "verbatim",
      consumers: [
        { file: "src/hooks/usePluginLayouts.ts", symbol: "toAction" },
        {
          file: "src/components/Layout/LayoutApplyConfirmDialog.tsx",
          symbol: "LayoutApplyConfirmDialog",
        },
      ],
      note: "The palette row's title and the confirmation dialog's question.",
    },
    entries: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (layout entries)",
        },
        { file: APPLY_PLUGIN_LAYOUT, symbol: "applyResolved" },
      ],
      note: "Opened in order, then placed, grouped and maximized.",
    },
  },
  "layouts.entries": {
    panel: {
      mode: "derived-input",
      consumers: [
        { file: PLUGIN_SCHEMA, symbol: "manifest superRefine (layout_panel_*)" },
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (toRuntimePanelKindId)",
        },
        { file: APPLY_PLUGIN_LAYOUT, symbol: "openEntry" },
      ],
      note: "One of three exclusive targets: one of the plugin's own non-PTY panels, reused when already open.",
    },
    browser: {
      mode: "verbatim",
      consumers: [{ file: APPLY_PLUGIN_LAYOUT, symbol: "openEntry (browser)" }],
      note: "One of three exclusive targets: a browser panel at this URL, reused when one already shows it.",
    },
    recipe: {
      mode: "derived-input",
      consumers: [
        { file: PLUGIN_SCHEMA, symbol: "manifest superRefine (layout_recipe_unknown)" },
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (qualified recipe id)",
        },
        { file: APPLY_PLUGIN_LAYOUT, symbol: "resolveLayoutRecipes" },
      ],
      note: "One of three exclusive targets: one of the plugin's own recipes, started through `recipe.run` after the user confirms.",
    },
    location: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (layout entry location)",
        },
        { file: APPLY_PLUGIN_LAYOUT, symbol: "arrange (placeTerminal)" },
      ],
      note: "Grid or dock; a project panel defaults to the dock.",
    },
    tabGroup: {
      mode: "verbatim",
      consumers: [{ file: APPLY_PLUGIN_LAYOUT, symbol: "arrange (createTabGroup)" }],
      note: "Entries sharing a key become the tabs of one group, in entry order.",
    },
    maximized: {
      mode: "verbatim",
      consumers: [{ file: APPLY_PLUGIN_LAYOUT, symbol: "arrange (toggleMaximize)" }],
      note: "Maximizes the entry's panel, or its group, in the grid.",
    },
  },
  searchProviders: {
    id: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar → registerSearchProviders",
        },
        { file: PLUGIN_HOST_CONTRIBUTIONS, symbol: "registerSearchProvider" },
      ],
      note: "Namespaced into the provider key `{pluginId}.{id}`, which a runtime binding must name and the user's switch is stored under.",
    },
    kind: {
      mode: "verbatim",
      consumers: [
        { file: PLUGIN_SEARCH_SERVICE, symbol: "PluginSearchCoordinator.ask" },
        { file: SEARCH_PROVIDER_REGISTRY, symbol: "bindSearchProviderImpl" },
      ],
      note: "Declarative answers from its query without the plugin running; runtime asks the function bound in activate().",
    },
    title: {
      mode: "verbatim",
      consumers: [{ file: QUICK_SWITCHER, symbol: "QuickSwitcher (scope chip, placeholder)" }],
      note: "The scope chip, the scoped placeholder and the Settings row.",
    },
    keyword: {
      mode: "verbatim",
      consumers: [
        { file: SEARCH_PROVIDER_REGISTRY, symbol: "searchKeywordRefusals" },
        { file: "src/hooks/useQuickSwitcher.ts", symbol: "keywordProvider" },
      ],
      note: "Typed then Tab to scope the switcher; the first provider the user left shown to claim it in a project keeps it.",
    },
    iconId: {
      mode: "derived-input",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (resolveIconId)",
        },
        { file: PLUGIN_ICON_ASSETS, symbol: "collectPluginCustomIconRefs" },
      ],
      note: "The glyph of results that carry none; a `./…svg` reference is loaded and rewritten to its custom-icon key first.",
    },
    blend: {
      mode: "verbatim",
      consumers: [
        { file: PLUGIN_SEARCH_SERVICE, symbol: "PluginSearchCoordinator.eligibleProvider" },
      ],
      note: "Opts the provider into the unscoped search; only an explicit true does.",
    },
    query: {
      mode: "derived-input",
      consumers: [
        { file: PLUGIN_SCHEMA, symbol: "manifest superRefine (search_provider_query_*)" },
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar → createDeclarativeSearchRunner",
        },
      ],
      note: "Names the declared read query, with one string param, that a declarative provider runs.",
    },
    target: {
      mode: "derived-input",
      consumers: [
        { file: PLUGIN_SCHEMA, symbol: "manifest superRefine (search_provider_target_*)" },
        { file: PLUGIN_SEARCH_SERVICE, symbol: "validateSearchResults (defaultTarget)" },
      ],
      note: "Where results open: required for a declarative provider, the default for a runtime one's results.",
    },
  },
  "searchProviders.target": {
    panel: {
      mode: "derived-input",
      consumers: [
        { file: PLUGIN_SCHEMA, symbol: "manifest superRefine (search_provider_panel_unknown)" },
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (search provider resolveTarget)",
        },
        { file: OPEN_PLUGIN_SEARCH_HIT, symbol: "openPluginSearchHit (panel.openPluginPanel)" },
      ],
      note: "Resolved to the runtime panel kind id and opened with the result's args, reusing an open panel.",
    },
    command: {
      mode: "derived-input",
      consumers: [
        { file: PLUGIN_SCHEMA, symbol: "manifest superRefine (search_provider_command_not_own)" },
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (search provider resolveTarget)",
        },
        { file: OPEN_PLUGIN_SEARCH_HIT, symbol: "openPluginSearchHit" },
      ],
      note: "Rewritten into the instance namespace and dispatched with the result's args, after an own-namespace check.",
    },
  },
  menuItems: {
    label: {
      mode: "verbatim",
      consumers: [
        { file: "electron/services/pluginMenuRegistry.ts", symbol: "registerPluginMenuItem" },
      ],
      note: "Registered into the plugin menu registry read by the renderer menus.",
    },
    actionId: {
      mode: "verbatim",
      consumers: [
        { file: "electron/services/pluginMenuRegistry.ts", symbol: "registerPluginMenuItem" },
      ],
      note: "Registered as the action the menu item dispatches.",
    },
    location: {
      mode: "verbatim",
      consumers: [
        { file: "electron/services/pluginMenuRegistry.ts", symbol: "registerPluginMenuItem" },
      ],
      note: "Registered as the menu surface the item is placed into.",
    },
    accelerator: {
      mode: "verbatim",
      consumers: [
        { file: "electron/services/pluginMenuRegistry.ts", symbol: "registerPluginMenuItem" },
      ],
      note: "Registered as the menu item accelerator.",
    },
    when: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar → trackPluginExpression",
        },
      ],
      note: "Tracked and evaluated as the item's visibility expression.",
    },
  },
  keybindings: {
    actionId: {
      mode: "verbatim",
      consumers: [
        {
          file: "electron/services/pluginKeybindingRegistry.ts",
          symbol: "registerPluginKeybinding",
        },
      ],
      note: "Registered as the action the keybinding dispatches.",
    },
    combo: {
      mode: "verbatim",
      consumers: [{ file: "src/services/keybindingUtils.ts", symbol: "parseCombo" }],
      note: "Parsed and matched against pressed key combos.",
    },
    scope: {
      mode: "verbatim",
      consumers: [
        { file: "src/services/KeybindingService.ts", symbol: "KeybindingService" },
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar → isRetiredPluginKeybindingScope",
        },
      ],
      note: "Gates the binding to the active key scope (defaulted to global in the hook); a retired scope drops the binding instead.",
    },
    description: {
      mode: "verbatim",
      consumers: [
        {
          file: "electron/services/pluginKeybindingRegistry.ts",
          symbol: "registerPluginKeybinding",
        },
      ],
      note: "Registered as the keybinding description shown in the renderer.",
    },
    when: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar → trackPluginExpression",
        },
      ],
      note: "Tracked and evaluated as the binding's enablement expression.",
    },
  },
  contextMenus: {
    actionId: {
      mode: "verbatim",
      consumers: [
        {
          file: "electron/services/pluginContextMenuRegistry.ts",
          symbol: "registerPluginContextMenuItem",
        },
      ],
      note: "Registered as the action the context-menu item dispatches.",
    },
    location: {
      mode: "verbatim",
      consumers: [
        {
          file: "electron/services/pluginContextMenuRegistry.ts",
          symbol: "registerPluginContextMenuItem",
        },
      ],
      note: "Registered as the context-menu surface the item is placed into.",
    },
    label: {
      mode: "verbatim",
      consumers: [
        {
          file: "electron/services/pluginContextMenuRegistry.ts",
          symbol: "registerPluginContextMenuItem",
        },
      ],
      note: "Registered as the context-menu item label.",
    },
    when: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar → trackPluginExpression",
        },
      ],
      note: "Tracked and evaluated as the item's visibility expression.",
    },
    kind: {
      mode: "verbatim",
      consumers: [
        {
          file: "electron/services/pluginContextMenuRegistry.ts",
          symbol: "registerPluginContextMenuItem",
        },
      ],
      note: "Registered whole and matched per row by the file menu: files or folders only.",
    },
    extensions: {
      mode: "verbatim",
      consumers: [
        {
          file: "electron/services/pluginContextMenuRegistry.ts",
          symbol: "registerPluginContextMenuItem",
        },
      ],
      note: "Registered whole and matched per row by the file menu against the file extension.",
    },
    paths: {
      mode: "verbatim",
      consumers: [
        {
          file: "electron/services/pluginContextMenuRegistry.ts",
          symbol: "registerPluginContextMenuItem",
        },
      ],
      note: "Registered whole and matched per row by the file menu against the worktree-relative path.",
    },
    availability: {
      mode: "verbatim",
      consumers: [
        {
          file: "src/components/Plugin/PluginContextMenuSection.tsx",
          symbol: "CheckedPluginMenuRow",
        },
      ],
      note: "Sent to the plugin's availability handler when the row mounts; a reason disables the row.",
    },
  },
  commands: {
    id: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_SERVICE, symbol: "validateAndBuildActionDescriptor" }],
      note: "Namespaced into the registered action descriptor id.",
    },
    title: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_SERVICE, symbol: "validateAndBuildActionDescriptor" }],
      note: "Copied into the action descriptor title.",
    },
    description: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_SERVICE, symbol: "validateAndBuildActionDescriptor" }],
      note: "Copied into the action descriptor description.",
    },
    category: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_SERVICE, symbol: "validateAndBuildActionDescriptor" }],
      note: "Copied into the action descriptor category.",
    },
    kind: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_SERVICE, symbol: "validateAndBuildActionDescriptor" }],
      note: "Copied into the action descriptor kind (command vs query).",
    },
    danger: {
      mode: "derived-input",
      consumers: [
        { file: PLUGIN_SERVICE, symbol: "validateAndBuildActionDescriptor (effectiveDanger)" },
      ],
      note: "Advisory input to the host-authoritative effectiveDanger; raised, never trusted verbatim (#8331).",
    },
    assistantReach: {
      mode: "verbatim",
      consumers: [
        { file: PLUGIN_SERVICE, symbol: "validateAndBuildActionDescriptor" },
        { file: PLUGIN_SERVICE, symbol: "isAssistantReachAction" },
      ],
      note: "Checked against the declared danger, copied onto the descriptor, and read live by the MCP tier gate to put the action on the project Assistant's tools (#16751).",
    },
    keywords: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_SERVICE, symbol: "validateAndBuildActionDescriptor" }],
      note: "Copied into the action descriptor keywords for palette search.",
    },
    when: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_SERVICE, symbol: "validateAndBuildActionDescriptor" }],
      note: "Parse-checked, then copied onto the descriptor; the command palette alone evaluates it to hide the command.",
    },
    enablement: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_SERVICE, symbol: "validateAndBuildActionDescriptor" }],
      note: "Parse-checked, then copied onto the descriptor; the command palette alone evaluates it to grey the command out.",
    },
    inputSchema: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_SERVICE, symbol: "validateAndBuildActionDescriptor" }],
      note: "Copied into the action descriptor inputSchema for arg validation.",
    },
    resultSchema: {
      mode: "derived-input",
      consumers: [
        {
          file: "electron/services/plugin/pluginActionResultSchema.ts",
          symbol: "compilePluginActionResultSchema",
        },
        { file: PLUGIN_SERVICE, symbol: "dispatchHandlerUnmetered (enforcePluginActionResult)" },
      ],
      note: "Compiled at registration; every result is checked against it, and the host's copy is published as the catalog and MCP outputSchema.",
    },
    requires: {
      mode: "derived-input",
      consumers: [
        { file: PLUGIN_SERVICE, symbol: "validateAndBuildActionDescriptor (effectiveDanger)" },
      ],
      note: "Per-action capability intent (#11299): validated as a subset of manifest.capabilities, then narrows which capabilities effectiveDanger consults. Grants no access — never a capability check input.",
    },
  },
  views: {
    id: {
      mode: "cross-reference",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (view → panel id match)",
        },
      ],
      note: "Matched against a contributes.panels entry id to attach the view.",
    },
    componentPath: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar → buildPluginViewUrl",
        },
      ],
      note: "Resolved to a plugin:// URL and attached to the panel kind, or registered as the hosted view.",
    },
    location: {
      mode: "cross-reference",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "ViewContributionSchema (enum 'panel' | 'settings' | 'fileEditor' | 'sidebar')",
        },
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar → registerPluginHostedViews (non-panel)",
        },
      ],
      note: "'panel' ties the view to the panel host; any other location is registered as a hosted view that mounts outside the panel grid — 'settings' is the plugin's one custom settings section, mounted in its settings home; 'fileEditor' backs a view-backed file editor and mounts only in the file panel; and 'sidebar' a sidebar view chosen from the header switcher. None is ever matched to a panel.",
    },
    iconId: {
      mode: "verbatim",
      consumers: [
        { file: "packages/daintree-plugin/src/commands/validate.ts", symbol: "validateManifest" },
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar → sidebar hosted view (resolveIconId)",
        },
        { file: SIDEBAR_VIEW_SWITCHER, symbol: "SidebarViewSwitcher (resolvePluginIcon)" },
      ],
      note: "A sidebar view's switcher glyph, custom SVG references resolved at load. Advisory on a panel, settings or file editor view: the SDK validate command flags it as ignored there.",
    },
    name: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar → sidebar hosted view title",
        },
        { file: SIDEBAR_VIEW_HOST, symbol: "SidebarViewHost (header title)" },
      ],
      note: "Sidebar views only: the switcher entry and the header title while the view shows.",
    },
    priority: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar → sidebar hosted view priority",
        },
        { file: SIDEBAR_VIEWS, symbol: "resolveSidebarViewOptions (ordering)" },
      ],
      note: "Sidebar views only: orders the switcher against the worktree list's fixed priority.",
    },
    when: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "getPluginManifestSchema (sidebar when reads no activeSidebarView)",
        },
        { file: SIDEBAR_VIEWS, symbol: "resolveSidebarViewOptions (evaluateWhenClause)" },
      ],
      note: "Sidebar views only: evaluated live against the chrome when context to decide whether the view is on offer.",
    },
    title: {
      mode: "verbatim",
      consumers: [
        {
          file: "src/components/Settings/pluginSettingsSearch.ts",
          symbol: "buildPluginSettingsSearchEntries",
        },
      ],
      note: "Settings views only: the custom section's title in settings search.",
    },
    description: {
      mode: "verbatim",
      consumers: [
        {
          file: "src/components/Settings/pluginSettingsSearch.ts",
          symbol: "buildPluginSettingsSearchEntries",
        },
      ],
      note: "Settings views only: the custom section's description in settings search.",
    },
    pages: {
      mode: "cross-reference",
      consumers: [
        { file: "src/components/Plugin/PluginSettingsView.tsx", symbol: "PluginSettingsView" },
        {
          file: "src/services/plugin/pluginSettingsHome.ts",
          symbol: "resolvePluginSettingsTarget",
        },
        {
          file: "src/components/Settings/pluginSettingsSearch.ts",
          symbol: "buildPluginSettingsSearchEntries",
        },
      ],
      note: "Settings views only: listed under the custom section and opened in place, the open page's id handed to the view as settingsContext.page; deep links and search results name a page by id, and an undeclared one is dropped.",
    },
  },
  mcpServers: {
    id: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_SERVICE, symbol: "findMcpServerContribution" }],
      note: "Keys the supervised server state and IPC lookups.",
    },
    name: {
      mode: "verbatim",
      consumers: [{ file: MCP_SUPERVISOR, symbol: "PluginMcpSupervisor (handshake/display)" }],
      note: "Used in the server's display name and handshake diagnostics.",
    },
    command: {
      mode: "verbatim",
      consumers: [{ file: MCP_SUPERVISOR, symbol: "resolveContribution → spawn" }],
      note: "Substituted for ${settings:*} and spawned as the MCP subprocess command.",
    },
    args: {
      mode: "verbatim",
      consumers: [{ file: MCP_SUPERVISOR, symbol: "resolveContribution → spawn" }],
      note: "Substituted for ${settings:*} and passed as the subprocess argv.",
    },
    env: {
      mode: "verbatim",
      consumers: [{ file: MCP_SUPERVISOR, symbol: "resolveContribution → spawn" }],
      note: "Substituted for ${settings:*} and folded into the subprocess env.",
    },
  },
  skills: {
    id: {
      mode: "verbatim",
      consumers: [
        { file: SKILL_REGISTRY, symbol: "registerPluginSkills (qualifiedId `${pluginId}.${id}`)" },
      ],
      note: "Namespaced into the registered skill's qualified id.",
    },
    name: {
      mode: "verbatim",
      consumers: [{ file: SKILL_REGISTRY, symbol: "registerPluginSkills → indexSkill" }],
      note: "Copied into the registered skill and returned by skills.search / skills.load.",
    },
    path: {
      mode: "verbatim",
      consumers: [
        { file: SKILL_REGISTRY, symbol: "registerPluginSkills (resolveContainedPath → readFile)" },
      ],
      note: "Resolved against the plugin dir, realpath-contained, and read as the skill markdown.",
    },
    triggers: {
      mode: "verbatim",
      consumers: [{ file: SKILL_REGISTRY, symbol: "searchPluginSkills (trigger tokens)" }],
      note: "Tokenized into the skills.search keyword haystack.",
    },
  },
  themes: {
    id: {
      mode: "verbatim",
      consumers: [
        {
          file: THEME_REGISTRY,
          symbol: "loadPluginThemes (makePluginThemeId → `plugin:${pluginId}:${id}`)",
        },
      ],
      note: "Namespaced into the offered theme's id, which the selection persists.",
    },
    name: {
      mode: "verbatim",
      consumers: [{ file: THEME_REGISTRY, symbol: "loadPluginThemes → compilePluginTheme" }],
      note: "The theme's name in Appearance, the theme palette and the fallback notice.",
    },
    type: {
      mode: "verbatim",
      consumers: [{ file: THEME_REGISTRY, symbol: "loadPluginThemes → parsePluginThemeFile" }],
      note: "The polarity the palette must declare; sorts the theme into Dark or Light.",
    },
    path: {
      mode: "verbatim",
      consumers: [
        { file: THEME_REGISTRY, symbol: "readThemeFile (resolveContainedPath → readFile)" },
      ],
      note: "Resolved against the plugin dir, realpath-contained, and read as the theme JSON.",
    },
  },
  promptTemplates: {
    id: {
      mode: "verbatim",
      consumers: [
        { file: PLUGIN_RUNTIME_STORE, symbol: "pullPluginRuntimeSnapshot (key)" },
        { file: PROMPT_TEMPLATE_COMPLETION, symbol: "scorePromptTemplate" },
      ],
      note: "Namespaced under the plugin's instance id into the template's key; searched by the `/` menu.",
    },
    title: {
      mode: "verbatim",
      consumers: [
        { file: PROMPT_TEMPLATE_COMPLETION, symbol: "toPromptTemplateItems / scorePromptTemplate" },
        { file: PROMPT_TEMPLATE_FORM, symbol: "PromptTemplateForm" },
      ],
      note: "The row's name in the composer's `/` menu and the form's title; searched.",
    },
    description: {
      mode: "verbatim",
      consumers: [{ file: PROMPT_TEMPLATE_COMPLETION, symbol: "toPromptTemplateItems" }],
      note: "The row's description in the composer's `/` menu.",
    },
    body: {
      mode: "verbatim",
      consumers: [{ file: PROMPT_TEMPLATE_UTIL, symbol: "renderPromptTemplate" }],
      note: "Expanded with the form's values and put in the composer draft.",
    },
    args: {
      mode: "verbatim",
      consumers: [
        { file: PROMPT_TEMPLATE_FORM, symbol: "PromptTemplateForm" },
        { file: PROMPT_TEMPLATE_UTIL, symbol: "renderPromptTemplate" },
      ],
      note: "Each argument is a form field whose value replaces {{name}} in the body; required ones must be filled.",
    },
  },
  terminalLinks: {
    id: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_RUNTIME_STORE, symbol: "pullPluginRuntimeSnapshot (key)" }],
      note: "Namespaced under the plugin's instance id into the matcher's key, which the slow-matcher switch-off records.",
    },
    actionId: {
      mode: "derived-input",
      consumers: [
        { file: PLUGIN_RUNTIME_STORE, symbol: "pullPluginRuntimeSnapshot (actionId)" },
        {
          file: PLUGIN_TERMINAL_LINKS,
          symbol: "activatePluginPatternLink / activatePluginUrlLink",
        },
      ],
      note: "Rewritten into the instance namespace after an own-namespace check, then dispatched with the clicked text.",
    },
    pattern: {
      mode: "verbatim",
      consumers: [
        { file: PLUGIN_TERMINAL_LINKS, symbol: "findPluginPatternLinks" },
        {
          file: "src/services/terminal/terminalLinkMatchWork.ts",
          symbol: "createTerminalLinkMatchHandler",
        },
        { file: PLUGIN_TERMINAL_LINK_UTIL, symbol: "compileTerminalLinkPattern" },
      ],
      note: "Compiled once per worker and run over the hovered row's text, off the renderer thread.",
    },
    ignoreCase: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_TERMINAL_LINK_UTIL, symbol: "compileTerminalLinkPattern" }],
      note: "Adds the `i` flag to the compiled pattern.",
    },
    url: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_TERMINAL_LINKS, symbol: "findPluginUrlClaim" }],
      note: "Claims a hovered or clicked web link; see terminalLinks.url for its fields.",
    },
  },
  "terminalLinks.url": {
    scheme: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_TERMINAL_LINK_UTIL, symbol: "urlMatchesTerminalLinkTarget" }],
      note: "The URL's parsed protocol must equal it.",
    },
    host: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_TERMINAL_LINK_UTIL, symbol: "urlMatchesTerminalLinkTarget" }],
      note: "The URL's parsed hostname must equal it exactly, and pass the same loopback/private check again.",
    },
    pathPrefix: {
      mode: "verbatim",
      consumers: [
        { file: PLUGIN_TERMINAL_LINK_UTIL, symbol: "urlMatchesTerminalLinkTarget" },
        { file: PLUGIN_TERMINAL_LINKS, symbol: "findPluginUrlClaim (longest prefix wins)" },
      ],
      note: "The URL's parsed path must start with it; the longest prefix wins between plugins.",
    },
  },
  elementPickerProviders: {
    id: {
      mode: "verbatim",
      consumers: [{ file: ELEMENT_PICKER_REGISTRY, symbol: "registerElementPickerProviders" }],
      note: "Namespaced with the plugin name; the id a page or request must name.",
    },
    name: {
      mode: "verbatim",
      consumers: [{ file: ELEMENT_PICKER_REGISTRY, symbol: "registerElementPickerProviders" }],
      note: "Kept on the registered descriptor for surfaces that label the provider.",
    },
    detection: {
      mode: "verbatim",
      consumers: [{ file: ELEMENT_PICKER_REGISTRY, symbol: "matchElementPickerProviders" }],
      note: "Compared as data against observed page markers; nothing the plugin shipped runs.",
    },
    guestEntry: {
      mode: "verbatim",
      consumers: [{ file: ELEMENT_PICKER_REGISTRY, symbol: "registerElementPickerProviders" }],
      note: "Recorded for installed guest execution, which is a follow-up; not loaded here.",
    },
    resolverEntry: {
      mode: "verbatim",
      consumers: [
        {
          file: "electron/services/elementPicker/pluginResolverAssets.ts",
          symbol: "locatePluginResolverEntry",
        },
      ],
      note: "Contained in the plugin directory, then imported by that plugin's own resolver host; its presence is what requires fs:project-read.",
    },
  },
  "elementPickerProviders.detection": {
    kind: {
      mode: "verbatim",
      consumers: [{ file: ELEMENT_PICKER_REGISTRY, symbol: "ruleMatches" }],
      note: "Must equal the observed marker's kind.",
    },
    name: {
      mode: "verbatim",
      consumers: [{ file: ELEMENT_PICKER_REGISTRY, symbol: "ruleMatches" }],
      note: "Compared with the observed marker name.",
    },
    match: {
      mode: "verbatim",
      consumers: [{ file: ELEMENT_PICKER_REGISTRY, symbol: "ruleMatches" }],
      note: "Selects exact or prefix comparison.",
    },
  },
  forgeProviders: {
    id: {
      mode: "verbatim",
      consumers: [{ file: FORGE_REGISTRY, symbol: "registerForgeProviders" }],
      note: "Keys the frozen forge-provider descriptor and impl binding.",
    },
    name: {
      mode: "verbatim",
      consumers: [
        {
          file: "src/components/Settings/ForgeIntegrationsTab.tsx",
          symbol: "ForgeIntegrationsTab",
        },
      ],
      note: "Displayed as the provider name in settings.",
    },
    matches: {
      mode: "verbatim",
      consumers: [{ file: FORGE_REGISTRY, symbol: "hostnameMatchesAny" }],
      note: "Matched against a repo host to route to the provider.",
    },
    matchesSettingRef: {
      mode: "cross-reference",
      consumers: [
        {
          file: "electron/schemas/plugin/validation/providers.ts",
          symbol: "validateForgeProviderRefs",
        },
        { file: FORGE_REGISTRY, symbol: "setForgeProviderSettingMatch" },
      ],
      note: "Validated against a declared user-scoped string setting; its value joins the provider's hostname matches.",
    },
    roles: {
      mode: "verbatim",
      consumers: [
        { file: "electron/services/forgeProviderResolver.ts", symbol: "forgeProviderServesRole" },
        { file: FORGE_REGISTRY, symbol: "validateForgeImplRoles" },
      ],
      note: "Gates which role (issues, code) the resolver may pick the provider for, and what its impl must implement.",
    },
    kind: {
      mode: "verbatim",
      consumers: [{ file: CODE_FORGE_TAB, symbol: "CodeForgeSettingsTab (kind === 'local')" }],
      note: "Switches local vs network provider presentation.",
    },
    capabilities: {
      mode: "verbatim",
      consumers: [{ file: CODE_FORGE_TAB, symbol: "ProviderSettingsBody (capabilities list)" }],
      note: "Rendered as the provider's capability list in settings; informational only — behavior gates on the runtime ForgeProviderImpl, never on these strings (schema doc).",
    },
    credentialFields: {
      mode: "verbatim",
      consumers: [
        { file: "electron/services/forge/forgeCredentialUtils.ts", symbol: "credentialFieldsFor" },
      ],
      note: "Read to render the credential form and pick the primary token value.",
    },
    settingsScopeRef: {
      mode: "cross-reference",
      consumers: [{ file: PLUGIN_SCHEMA, symbol: "getPluginManifestSchema superRefine (#10620)" }],
      note: "Validated against a declared contributes.settings id; a dangling ref is a parse error.",
    },
    viewRefs: {
      mode: "cross-reference",
      consumers: [{ file: PLUGIN_SCHEMA, symbol: "getPluginManifestSchema superRefine (#10620)" }],
      note: "Validated against declared contributes.views ids and frozen into the descriptor.",
    },
    slots: {
      mode: "verbatim",
      consumers: [{ file: CODE_FORGE_TAB, symbol: "CodeForgeSettingsTab (slot resolution)" }],
      note: "Resolved to renderer view ids for the provider's UI slots.",
    },
    referencePrefixes: {
      mode: "verbatim",
      consumers: [
        {
          file: "src/components/Terminal/hooks/useForgeReferences.ts",
          symbol: "useForgeReferences",
        },
      ],
      note: "Written before an issue or PR number in the references the composer's `#` menu inserts; a kind with no prefix isn't offered.",
    },
  },
  contextProviders: {
    id: {
      mode: "verbatim",
      consumers: [
        {
          file: "electron/services/contextProviderRegistry.ts",
          symbol: "registerContextProviders",
        },
        {
          file: "electron/services/plugin/pluginHostContributionsApi.ts",
          symbol: "registerContextProvider (declared-id check)",
        },
      ],
      note: "Keys the provider's descriptor and the impl host.registerContextProvider binds to it.",
    },
    prefix: {
      mode: "verbatim",
      consumers: [
        {
          file: "electron/services/contextProviderRegistry.ts",
          symbol: "arbitrateContextProviders",
        },
        {
          file: "electron/services/plugin/contextProviderCalls.ts",
          symbol: "searchContextProvider / resolveContextReferences",
        },
        { file: "src/components/Terminal/HybridInputBar.tsx", symbol: "contextClaim" },
      ],
      note: "The @{prefix}: the composer routes to the provider; first claimant in a project holds it.",
    },
    label: {
      mode: "verbatim",
      consumers: [
        {
          file: "src/components/Terminal/inputEditorExtensions/contextReferenceChip.ts",
          symbol: "createContextReferenceChipTooltip",
        },
        {
          file: "src/components/Settings/ContextProvidersSection.tsx",
          symbol: "ContextProvidersSection",
        },
      ],
      note: "What the provider offers, on its chips' card and in Project settings.",
    },
  },
  fileDecorationProviders: {
    id: {
      mode: "verbatim",
      consumers: [
        {
          file: "electron/services/fileDecorationRegistry.ts",
          symbol: "registerFileDecorationProviders",
        },
      ],
      note: "Keys the file-decoration provider descriptor.",
    },
    scopes: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_SERVICE, symbol: "scopeMatchesPattern routing" }],
      note: "Matched to route renderer decoration pulls to the provider.",
    },
    forgeProvider: {
      mode: "verbatim",
      consumers: [
        {
          file: "electron/services/fileDecorationRegistry.ts",
          symbol: "decorationServesForge",
        },
      ],
      note: "Routes pulls to the provider only in projects whose code forge is that provider.",
    },
  },
  cloudProviders: {
    id: {
      mode: "derived-input",
      consumers: [
        {
          file: "electron/services/plugin/pluginCloudProviders.ts",
          symbol: "publishPluginCloudProviders (pluginCloudProviderId)",
        },
      ],
      note: "Joined to the plugin id as the provider's registered id, {pluginId}.{id}.",
    },
    name: {
      mode: "verbatim",
      consumers: [
        {
          file: "electron/remote/cloud/PluginCloudProvider.ts",
          symbol: "PluginCloudProvider.info",
        },
      ],
      note: "Shown wherever the provider, its accounts and its machines are named.",
    },
    description: {
      mode: "verbatim",
      consumers: [
        {
          file: "electron/remote/cloud/PluginCloudProvider.ts",
          symbol: "PluginCloudProvider.info",
        },
      ],
      note: "Shown with the provider in Settings.",
    },
    apiUrl: {
      mode: "verbatim",
      consumers: [
        {
          file: "electron/remote/cloud/pluginCloudProviderRegistrations.ts",
          symbol: "watchPluginCloudProviders (registry apiUrl)",
        },
      ],
      note: "The origin an account is tied to and its credentials are handed over for.",
    },
    apiKeyUrl: {
      mode: "verbatim",
      consumers: [
        {
          file: "electron/remote/cloud/PluginCloudProvider.ts",
          symbol: "PluginCloudProvider.info",
        },
      ],
      note: "Opened from Connect account.",
    },
    dashboardUrl: {
      mode: "verbatim",
      consumers: [
        {
          file: "electron/remote/cloud/PluginCloudProvider.ts",
          symbol: "PluginCloudProvider.info",
        },
      ],
      note: "Opened from the provider's account and machines.",
    },
    docsUrl: {
      mode: "verbatim",
      consumers: [
        {
          file: "electron/remote/cloud/PluginCloudProvider.ts",
          symbol: "PluginCloudProvider.info",
        },
      ],
      note: "Opened from the provider's help links.",
    },
    credentialFields: {
      mode: "verbatim",
      consumers: [
        {
          file: "electron/remote/cloud/PluginCloudProvider.ts",
          symbol: "PluginCloudProvider.info",
        },
        {
          file: "electron/remote/cloud/CloudProviderRegistry.ts",
          symbol: "register (credentialFieldsProblem)",
        },
      ],
      note: "What connecting an account asks for, and what the credentials are normalised against.",
    },
    capabilities: {
      mode: "verbatim",
      consumers: [
        {
          file: "electron/remote/cloud/PluginCloudProvider.ts",
          symbol: "PluginCloudProvider constructor (conditional methods)",
        },
        {
          file: "electron/services/plugin/pluginCloudProviderCalls.ts",
          symbol: "cloudProviderMethodsNeeded",
        },
      ],
      note: "Drives the lifecycle exactly as a built-in's do, and which methods the bound impl must have.",
    },
    createReplay: {
      mode: "verbatim",
      consumers: [
        {
          file: "electron/remote/cloud/PluginCloudProvider.ts",
          symbol: "PluginCloudProvider constructor (createReplay)",
        },
        {
          file: "electron/remote/cloud/CloudHostLifecycle.ts",
          symbol: "CloudHostLifecycle runCreate (createReplay)",
        },
      ],
      note: "Whether a create whose answer was lost is sent again with its key once a lookup finds nothing, or only looked for again.",
    },
  },
  "cloudProviders.credentialFields": {
    id: {
      mode: "verbatim",
      consumers: [
        { file: "electron/remote/cloud/cloudCredentials.ts", symbol: "normalizeCloudCredentials" },
      ],
      note: "The key each entered value is kept and handed to the provider under.",
    },
    label: {
      mode: "verbatim",
      consumers: [
        {
          file: "src/components/Settings/Hosts/ConnectCloudAccountDialog.tsx",
          symbol: "ConnectCloudAccountDialog",
        },
      ],
      note: "The field's label in Connect account.",
    },
    secret: {
      mode: "verbatim",
      consumers: [
        { file: "electron/remote/cloud/cloudCredentials.ts", symbol: "cloudCredentialHint" },
      ],
      note: "Masked as typed, and the only kind a key hint is taken from.",
    },
    input: {
      mode: "verbatim",
      consumers: [
        {
          file: "electron/remote/cloud/cloudCredentials.ts",
          symbol: "normalizeCloudCredentials (normalizeValue)",
        },
      ],
      note: "One line, several lines, or a key file chosen from disk.",
    },
    required: {
      mode: "verbatim",
      consumers: [
        { file: "electron/remote/cloud/cloudCredentials.ts", symbol: "normalizeCloudCredentials" },
      ],
      note: "A blank required field is refused before the provider is asked.",
    },
    help: {
      mode: "verbatim",
      consumers: [
        {
          file: "src/components/Settings/Hosts/ConnectCloudAccountDialog.tsx",
          symbol: "ConnectCloudAccountDialog",
        },
      ],
      note: "A short hint shown with the field.",
    },
  },
  worktreeDeleteNotes: {
    id: {
      mode: "verbatim",
      consumers: [
        {
          file: "electron/services/plugin/pluginHostContributionsApi.ts",
          symbol: "registerWorktreeDeleteNotesProvider (declared-id check)",
        },
      ],
      note: "Names the check a plugin binds; declaring it is what lets a delete confirmation ask the plugin.",
    },
  },
  fileEditors: {
    id: {
      mode: "verbatim",
      consumers: [
        { file: "src/registry/fileEditorRegistry.ts", symbol: "registerFileEditor" },
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar → hosted view fileEditors",
        },
      ],
      note: "Keys the renderer-side editor registration, and a view-backed editor's 'Edit with…' answer.",
    },
    slot: {
      mode: "verbatim",
      consumers: [{ file: "src/registry/fileEditorRegistry.ts", symbol: "useFileEditor" }],
      note: "Resolved enable-aware through the builtin view registry to the component the file panel mounts for Edit mode. Built-in plugins only.",
    },
    view: {
      mode: "cross-reference",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar → hosted view fileEditors",
        },
      ],
      note: "Names the plugin's location: 'fileEditor' view the editor mounts; attached to that view's hosted descriptor.",
    },
    mode: {
      mode: "verbatim",
      consumers: [
        { file: "src/registry/fileEditorRegistry.ts", symbol: "pluginFileEditorCandidates" },
      ],
      note: "Whether the editor fills the file panel's Edit mode or its Rendered mode.",
    },
    extensions: {
      mode: "verbatim",
      consumers: [
        { file: "src/registry/fileEditorRegistry.ts", symbol: "resolveFileEditor" },
        { file: "src/registry/fileEditorRegistry.ts", symbol: "pluginFileEditorCandidates" },
      ],
      note: "Matched case-insensitively against the panel file's extension to decide whether the editor is offered.",
    },
    paths: {
      mode: "verbatim",
      consumers: [{ file: "src/registry/fileEditorGlob.ts", symbol: "matchesFileEditorGlob" }],
      note: "Project plugins only: globs matched against the file's path relative to the project or worktree root.",
    },
    default: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (fileEditors default → claimProjectSurface)",
        },
        { file: "src/registry/fileEditorDefaults.ts", symbol: "resolveFileEditorDefault" },
      ],
      note: "Project plugins only: each of the entry's paths claims a file editor slot, which decides what a matching file opens in.",
    },
    maxBytes: {
      mode: "verbatim",
      consumers: [{ file: "src/panels/file/FilePane.tsx", symbol: "availableModes (edit gate)" }],
      note: "Upper bound on the loaded file's byte size before the panel offers the editor; the host document refuses larger reads and saves.",
    },
  },
  agents: {
    id: {
      mode: "verbatim",
      consumers: [{ file: AGENT_REGISTRY, symbol: "registerPluginAgents" }],
      note: "Keys the registered plugin agent config.",
    },
    name: {
      mode: "verbatim",
      consumers: [{ file: AGENT_REGISTRY, symbol: "toPluginAgentConfig" }],
      note: "Copied into the runtime agent config display name.",
    },
    command: {
      mode: "verbatim",
      consumers: [{ file: AGENT_REGISTRY, symbol: "resolvePluginAgentCommand" }],
      note: "Resolved against the plugin dir and spawned as the agent CLI.",
    },
    args: {
      mode: "verbatim",
      consumers: [{ file: AGENT_REGISTRY, symbol: "toPluginAgentConfig" }],
      note: "Copied into the runtime agent config argv.",
    },
    color: {
      mode: "verbatim",
      consumers: [{ file: AGENT_REGISTRY, symbol: "toPluginAgentConfig" }],
      note: "Copied into the runtime agent config color.",
    },
    iconId: {
      mode: "derived-input",
      consumers: [
        { file: PLUGIN_ICON_ASSETS, symbol: "loadPluginCustomIcons" },
        { file: PLUGIN_CONTRIBUTION_REGISTRAR, symbol: "registerPluginAgents" },
        { file: AGENT_REGISTRY, symbol: "contributionToAgentConfig" },
        { file: "src/config/agentIcons.ts", symbol: "resolveAgentIcon" },
      ],
      note: "A loaded `./…svg` reference is rewritten to the plugin's custom-icon key before the agent registers. The renderer draws that key or a bundled brand mark, and a generic glyph for anything else, never another agent's mark.",
    },
    supportsContextInjection: {
      mode: "verbatim",
      consumers: [{ file: AGENT_REGISTRY, symbol: "toPluginAgentConfig" }],
      note: "Copied into the runtime agent config context-injection flag.",
    },
    nativePaths: {
      mode: "verbatim",
      consumers: [
        { file: AGENT_REGISTRY, symbol: "contributionToAgentConfig" },
        { file: "electron/services/CliAvailabilityService.ts", symbol: "probedNativePaths" },
      ],
      note: "Copied onto the agent config, where discovery checks each path for an executable file and launch starts from a hit; nothing is run to find it.",
    },
    packages: {
      mode: "verbatim",
      consumers: [
        { file: AGENT_REGISTRY, symbol: "contributionToAgentConfig" },
        { file: "electron/services/CliAvailabilityService.ts", symbol: "probeCommand" },
        { file: "electron/services/CliAvailabilityService.ts", symbol: "collectCopies" },
      ],
      note: "Copied onto the agent config, key by key (see agents.packages).",
    },
    presets: {
      mode: "verbatim",
      consumers: [
        { file: AGENT_REGISTRY, symbol: "contributionToAgentConfig" },
        { file: "shared/utils/agentPresets.ts", symbol: "getMergedPresets" },
      ],
      note: "Copied onto the agent config, key by key (see agents.presets), as the lowest layer of the agent's preset merge.",
    },
    detection: {
      mode: "verbatim",
      consumers: [{ file: AGENT_REGISTRY, symbol: "toPluginAgentConfig" }],
      note: "Copied into the runtime agent config detection block (see agents.detection).",
    },
    launchMcp: {
      mode: "derived-input",
      consumers: [
        { file: AGENT_REGISTRY, symbol: "contributionToAgentConfig" },
        { file: "shared/config/launchMcp.ts", symbol: "buildLaunchMcpInjection" },
      ],
      note: "Only the format is declared; the registry builds capabilities.launchMcp, pinning any env var name, and lifecycle hands the agent the endpoints its project allows.",
    },
    inputLine: {
      mode: "derived-input",
      consumers: [
        { file: AGENT_REGISTRY, symbol: "contributionToAgentConfig" },
        { file: "shared/config/inputLineReaders.ts", symbol: "buildInputLineReader" },
      ],
      note: "Only the reader's name is declared; the registry builds inputSuggestion from Daintree's own rule, which the terminal and plugin screen reads both take.",
    },
    resume: {
      mode: "derived-input",
      consumers: [
        { file: AGENT_REGISTRY, symbol: "contributionToAgentConfig" },
        { file: "shared/config/agentRegistry.ts", symbol: "expandResumeTemplate" },
      ],
      note: "Kept as data on resumeTemplate across the snapshot broadcast, then expanded into the function-shaped resume in each process's effective registry.",
    },
    initialPromptForm: {
      mode: "verbatim",
      consumers: [
        { file: AGENT_REGISTRY, symbol: "contributionToAgentConfig" },
        { file: "shared/config/agentRegistry.ts", symbol: "getAgentPromptForm" },
        { file: "shared/types/agentSettings.ts", symbol: "appendPromptForm" },
      ],
      note: "Copied as data onto the runtime agent config, where a launch with a prompt reads its mode's form to build the prompt's arguments.",
    },
    permissionBypassArgs: {
      mode: "derived-input",
      consumers: [
        { file: AGENT_REGISTRY, symbol: "contributionToAgentConfig" },
        { file: "shared/types/agentSettings.ts", symbol: "getDefaultDangerousArgs" },
        { file: "shared/types/agentSettings.ts", symbol: "isAgentTerminalBypassSupported" },
        { file: ARCHIVE_MANIFEST_PREVIEW, symbol: "permissionBypassAgents" },
        { file: "electron/services/plugin/PluginInstaller.ts", symbol: "permissionBypassAgents" },
        {
          file: "electron/services/plugin/pluginAgentBypassHistory.ts",
          symbol: "recordPluginAgentBypassArgs",
        },
      ],
      note: "Names the CLI's bypass flag only: it is the agent's default bypass args and its eligibility for the global skip switch, added to a launch only when the resolved setting is on; every declaration is also recorded as strip-only history for restore, and the agents declaring it are named in the install and update consent.",
    },
    executableNames: {
      mode: "derived-input",
      consumers: [
        { file: "electron/schemas/plugin/agents.ts", symbol: "resolveAgentExecutableNames" },
        { file: AGENT_REGISTRY, symbol: "findContestedExecutableNames" },
        { file: PROCESS_DETECTOR_REGISTRIES, symbol: "getAgentCliNames" },
      ],
      note: "Resolved in main (a bare command claims its own name when the list is omitted), stripped of any name two plugin agents claim, then keyed into the pty-host detector's name → agent map, which promotes a plain terminal running that executable (#16469).",
    },
    env: {
      mode: "derived-input",
      consumers: [
        { file: AGENT_REGISTRY, symbol: "getPluginAgentLaunchEnv" },
        { file: "electron/ipc/handlers/terminal/lifecycle.ts", symbol: "pluginLaunchEnv" },
        { file: "electron/services/pty/terminalSpawn.ts", symbol: "buildTerminalEnv" },
      ],
      note: "Kept main-only off the broadcast agent config; its `${settings:…}` templates resolve at spawn and the result lands in the PTY env under every intentional layer, never in argv or a launch carrier (#18449).",
    },
  },
  processTools: {
    command: {
      mode: "verbatim",
      consumers: [
        { file: PROCESS_TOOL_REGISTRY, symbol: "registerPluginProcessTools (snapshot key)" },
        { file: PROCESS_DETECTOR_REGISTRIES, symbol: "getProcessIconMap" },
      ],
      note: "Keys the flattened command → icon snapshot the pty-host detector looks a running process up by.",
    },
    iconId: {
      mode: "derived-input",
      consumers: [
        { file: PROCESS_TOOL_REGISTRY, symbol: "registerPluginProcessTools (snapshot value)" },
        { file: "src/components/Terminal/TerminalIcon.tsx", symbol: "getPluginIconComponent" },
        { file: PLUGIN_ICON_ASSETS, symbol: "loadPluginCustomIcons" },
      ],
      note: "Collapsed to the generic `terminal` glyph unless it names a PLUGIN_ICON_ID or the plugin's own loaded custom-icon key (#13143), then emitted as the detected process icon id — the id doubles as process identity, so an unsanitized value could borrow a built-in agent's mark or a built-in tool's detection priority.",
    },
  },
  settings: {
    id: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_SETTINGS_FORM, symbol: "PluginSettingField (def.id)" }],
      note: "Keys the stored setting value and form field.",
    },
    type: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_SETTINGS_FORM, symbol: "settingType (def.type)" }],
      note: "Selects the rendered control and value coercion.",
    },
    label: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_SETTINGS_FORM, symbol: "PluginSettingField (def.label)" }],
      note: "Rendered as the setting label.",
    },
    description: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_SETTINGS_FORM, symbol: "PluginSettingField (def.description)" }],
      note: "Rendered as the setting help text.",
    },
    default: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_SETTINGS_FORM, symbol: "PluginSettingField (def.default)" }],
      note: "Seeds the control's initial/reset value.",
    },
    scope: {
      mode: "verbatim",
      consumers: [
        {
          file: "electron/services/plugin/PluginSettingsManager.ts",
          symbol: "PluginSettingsManager",
        },
      ],
      note: "Selects the user vs project storage scope.",
    },
    options: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_SETTINGS_FORM, symbol: "PluginSettingField (def.options)" }],
      note: "Rendered as the enum select options.",
    },
    min: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_SETTINGS_FORM, symbol: "PluginSettingField (def.min)" }],
      note: "Enforced as the numeric minimum on input.",
    },
    max: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_SETTINGS_FORM, symbol: "PluginSettingField (def.max)" }],
      note: "Enforced as the numeric maximum on input.",
    },
    mustExist: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_SETTINGS_FORM, symbol: "PluginSettingField (def.mustExist)" }],
      note: "Drives the advisory path-existence check for path/file settings.",
    },
    extensions: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_SETTINGS_FORM, symbol: "PluginSettingField (def.extensions)" }],
      note: "Passed as the native file-chooser extension filter.",
    },
    secret: {
      mode: "derived-input",
      consumers: [
        { file: PLUGIN_SCHEMA, symbol: "SettingDefinitionSchema transform (→ type 'secret')" },
      ],
      note: "Normalized into type: 'secret' by the schema; also read directly by the form.",
    },
    required: {
      mode: "verbatim",
      consumers: [
        {
          file: "electron/services/plugin/PluginSettingsManager.ts",
          symbol: "missingRequired (host.settings.missingRequired, setup strip)",
        },
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (hasRequiredSettings kind flag)",
        },
      ],
      note: "An unset required setting shows the panel's needs-setup strip and is listed by host.settings.missingRequired.",
    },
    editor: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_SETTINGS_FORM, symbol: "PluginSettingsForm (fields)" }],
      note: 'editor: "view" leaves the field to the plugin\'s own settings view, when it declares one.',
    },
  },
  agentMcp: {
    id: {
      mode: "verbatim",
      consumers: [{ file: AGENT_MCP_DECLARED, symbol: "listDeclaredAgentMcpPlugins" }],
      note: "Names the plugin's own roster within its one MCP server, and in its grant's scope.",
    },
    name: {
      mode: "verbatim",
      consumers: [{ file: AGENT_MCP_DECLARED, symbol: "listDeclaredAgentMcpPlugins" }],
      note: "Shown in the plugin's agent access row.",
    },
    description: {
      mode: "verbatim",
      consumers: [{ file: AGENT_MCP_DECLARED, symbol: "listDeclaredAgentMcpPlugins" }],
      note: "Shown beneath the tools' name in the plugin's agent access row.",
    },
    mode: {
      mode: "intentional-metadata",
      consumers: [{ file: PLUGIN_SCHEMA, symbol: "AgentMcpContributionSchema (literal 'tools')" }],
      note: "Only 'tools' is accepted; kept explicit so a later endpoint mode is additive.",
    },
    groups: {
      mode: "verbatim",
      consumers: [
        { file: AGENT_MCP_DECLARED, symbol: "declaredPluginEndpointOf" },
        {
          file: PLUGIN_HOST_CONTRIBUTIONS,
          symbol: "mcp.registerTools (validateAgentMcpTools groups)",
        },
      ],
      note: "The groups the user allows one at a time, and what each registered tool must name.",
    },
    source: {
      mode: "verbatim",
      consumers: [
        { file: PLUGIN_SERVICE, symbol: "findAgentMcpServerSource" },
        { file: AGENT_MCP_CONTRIBUTED_SERVER, symbol: "ContributedServerEndpoints" },
      ],
      note: "Serves the named tools of one of the plugin's own mcpServers on this endpoint, registered by the host on the first agent demand.",
    },
  },
  "agentMcp.groups": {
    id: {
      mode: "cross-reference",
      consumers: [
        {
          file: PLUGIN_HOST_CONTRIBUTIONS,
          symbol: "mcp.registerTools (validateAgentMcpTools groups)",
        },
        { file: AGENT_MCP_PROJECT_ENABLEMENT, symbol: "agentMcpScopeFor" },
      ],
      note: "What a tool's `group` names, and what the user's choice and a grant's scope are kept under.",
    },
    name: {
      mode: "verbatim",
      consumers: [{ file: AGENT_MCP_DECLARED, symbol: "declaredPluginEndpointOf" }],
      note: "Shown on the group's switch in the plugin's agent access row.",
    },
    description: {
      mode: "verbatim",
      consumers: [{ file: AGENT_MCP_DECLARED, symbol: "declaredPluginEndpointOf" }],
      note: "Shown beneath the group's name.",
    },
    access: {
      mode: "verbatim",
      consumers: [
        { file: AGENT_MCP_DECLARED, symbol: "declaredPluginEndpointOf" },
        { file: AGENT_MCP_PROJECT_ENABLEMENT, symbol: "choicesAllowGroup" },
      ],
      note: "Shown as the plugin's own description; a choice made under one class never allows the other.",
    },
  },
  worktreeSetupSteps: {
    id: {
      mode: "verbatim",
      consumers: [
        { file: WORKTREE_SETUP_STEP_REGISTRY, symbol: "isWorktreeSetupStepDeclared" },
        { file: WORKTREE_SETUP_RPC, symbol: "WorktreeSetupRpcServer.runStep" },
      ],
      note: "The id a handler registers under, and the step the host asks main to run.",
    },
    label: {
      mode: "verbatim",
      consumers: [
        { file: WORKTREE_SETUP_STEP_REGISTRY, symbol: "getWorktreeSetupSteps" },
        { file: LIFECYCLE_COMMAND_TRUST, symbol: "fingerprintPluginSetupStep" },
      ],
      note: "Shown on the worktree card while the step runs and in the approval dialog; part of what is approved.",
    },
    timeoutMs: {
      mode: "verbatim",
      consumers: [{ file: WORKTREE_SETUP_RPC, symbol: "WorktreeSetupRpcServer.runStep" }],
      note: "The step's deadline: its signal aborts and it is recorded as timed out. Part of what is approved.",
    },
  },
  setup: {
    id: {
      mode: "verbatim",
      consumers: [
        { file: PLUGIN_SERVICE, symbol: "getSetupStatusForUi / setSetupStepSkippedFromUi" },
        { file: PLUGIN_SETUP_SKIPS, symbol: "setProjectPluginSetupStepSkipped" },
      ],
      note: "What a skip is remembered by, per project; a skip for an undeclared step is refused.",
    },
    title: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_SETUP_CHECKLIST, symbol: "PluginSetupChecklist (row label)" }],
      note: "The step's row label on the setup strip's popover and the settings checklist.",
    },
    description: {
      mode: "verbatim",
      consumers: [
        { file: PLUGIN_SETUP_CHECKLIST, symbol: "PluginSetupChecklist (row description)" },
      ],
      note: "The step's row description.",
    },
    done: {
      mode: "derived-input",
      consumers: [
        { file: PLUGIN_SERVICE, symbol: "getSetupStatusForUi (check)" },
        { file: PLUGIN_SETUP_PROGRESS, symbol: "resolvePluginSetupProgress" },
      ],
      note: "Which host-observable state decides the step is done; never stored.",
    },
    action: {
      mode: "derived-input",
      consumers: [
        { file: PLUGIN_SERVICE, symbol: "getSetupStatusForUi (action, with defaults)" },
        { file: PLUGIN_SETUP_CHECKLIST, symbol: "runSetupAction" },
      ],
      note: "What clicking the step does; absent defaults to the step's setting or the plugin's settings.",
    },
  },
  "setup.done.setting": {
    kind: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_SERVICE, symbol: "getSetupStatusForUi (check)" }],
      note: "Selects the setting-presence check.",
    },
    key: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "getPluginManifestSchema superRefine (setup_setting_unknown)",
        },
        {
          file: "electron/services/plugin/PluginSettingsManager.ts",
          symbol: "settingPresenceForUi",
        },
      ],
      note: "Cross-checked against contributes.settings, then read for presence only — a default never counts.",
    },
  },
  "setup.done.account": {
    kind: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "getPluginManifestSchema superRefine (setup_account_undeclared)",
        },
        { file: PLUGIN_SERVICE, symbol: "getSetupStatusForUi (accounts.getStateFor)" },
      ],
      note: "Done while the declared contributes.account is connected.",
    },
    connection: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "getPluginManifestSchema superRefine (setup_connection_unknown)",
        },
        { file: PLUGIN_SERVICE, symbol: "getSetupStatusForUi (accounts.getStateFor)" },
      ],
      note: "Done while that named connection is connected; without it, the one the project uses.",
    },
  },
  "setup.done.context": {
    kind: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_SERVICE, symbol: "getSetupStatusForUi (check)" }],
      note: "Hands the clause to the renderer instead of an answer.",
    },
    when: {
      mode: "verbatim",
      consumers: [
        { file: PLUGIN_SCHEMA, symbol: "getPluginManifestSchema superRefine (setup_when_invalid)" },
        { file: PLUGIN_SETUP_PROGRESS, symbol: "resolvePluginSetupProgress (evaluateWhenClause)" },
      ],
      note: "Parsed at the gate, then evaluated against the context keys the view mirrors.",
    },
  },
  "setup.action.settings": {
    kind: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_SETUP_CHECKLIST, symbol: "runSetupAction (plugin.openSettings)" }],
      note: "Opens the plugin's settings.",
    },
    key: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "getPluginManifestSchema superRefine (setup_setting_unknown)",
        },
        { file: PLUGIN_SETUP_CHECKLIST, symbol: "runSetupAction (plugin.openSettings key)" },
      ],
      note: "Cross-checked against contributes.settings; the settings open at that row.",
    },
  },
  "setup.action.command": {
    kind: {
      mode: "verbatim",
      consumers: [
        { file: PLUGIN_SETUP_CHECKLIST, symbol: "runSetupAction (actionService.dispatch)" },
      ],
      note: "Runs one of the plugin's own commands.",
    },
    actionId: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "getPluginManifestSchema superRefine (setup_command_not_own)",
        },
        { file: PLUGIN_SERVICE, symbol: "getSetupStatusForUi (qualify)" },
      ],
      note: "Own-namespace only, cross-checked against contributes.commands, then rewritten into the instance's namespace.",
    },
  },
  databases: {
    id: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_HOST_SETTINGS, symbol: "createHost resolveDatabase" }],
      note: "What host.db.open names; also the default file name under .daintree/data/<manifestId>/.",
    },
    description: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_DATABASES_SECTION, symbol: "PluginDatabasesSection" }],
      note: "Shown beside the database in the plugin manager's disclosure.",
    },
    location: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_DATABASE, symbol: "resolvePluginDatabaseLocation" }],
      note: "Chooses the project root or the plugin's data dir as the containment root.",
    },
    path: {
      mode: "derived-input",
      consumers: [{ file: PLUGIN_DATABASE, symbol: "resolvePluginDatabaseLocation" }],
      note: "Resolved against the bound project root and realpath-contained to it.",
    },
    journalMode: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_DATABASE_HANDLE, symbol: "openPluginDatabase connect" }],
      note: "Re-applied as PRAGMA journal_mode on every open.",
    },
    schemaVersion: {
      mode: "verbatim",
      consumers: [
        { file: PROJECT_APPLICATION_PREFLIGHT, symbol: "preflightProjectApplication" },
        { file: PLUGIN_DATABASE_HANDLE, symbol: "openPluginDatabase" },
      ],
      note: "Compared against an existing file before an application loads, and held against the migrations a writable open passes.",
    },
    queries: {
      mode: "derived-input",
      consumers: [{ file: DATABASE_ENDPOINT, symbol: "registerPluginDatabaseEndpoint" }],
      note: "Each becomes a host tool on the database roster, run against this database.",
    },
  },
  "databases.queries": {
    name: {
      mode: "verbatim",
      consumers: [{ file: DECLARED_QUERIES, symbol: "declaredQueryDescriptor" }],
      note: "The tool name agents call, on the plugin's one MCP server.",
    },
    mode: {
      mode: "derived-input",
      consumers: [
        { file: DECLARED_QUERIES, symbol: "declaredQueryProblems" },
        { file: DECLARED_QUERIES, symbol: "declaredQueryDescriptor" },
        { file: DATABASE_ENDPOINT, symbol: "registerPluginDatabaseEndpoint" },
        { file: AGENT_MCP_DECLARED, symbol: "declaresDatabaseWrites" },
      ],
      note: "Picks the statement a query may be, the connection it runs on, and whether only read and write access serves it.",
    },
    description: {
      mode: "verbatim",
      consumers: [{ file: DECLARED_QUERIES, symbol: "declaredQueryDescriptor" }],
      note: "The tool description agents are shown.",
    },
    params: {
      mode: "derived-input",
      consumers: [
        { file: DECLARED_QUERIES, symbol: "declaredQueryInputSchema" },
        { file: DECLARED_QUERIES, symbol: "bindDeclaredQueryArgs" },
      ],
      note: "Built into the tool's input schema, then bound to the placeholders of the same name.",
    },
    sql: {
      mode: "verbatim",
      consumers: [
        { file: DECLARED_QUERIES, symbol: "declaredQueryProblems" },
        { file: DATABASE_ENDPOINT, symbol: "registerPluginDatabaseEndpoint invoke" },
      ],
      note: "Checked at load; run as written on the read-only connection.",
    },
  },
  "databases.queries.params": {
    type: {
      mode: "derived-input",
      consumers: [
        { file: DECLARED_QUERIES, symbol: "declaredQueryInputSchema" },
        { file: DECLARED_QUERIES, symbol: "bindDeclaredQueryArgs" },
      ],
      note: "The JSON type the input schema demands; integers and booleans bind as INTEGER.",
    },
    description: {
      mode: "verbatim",
      consumers: [{ file: DECLARED_QUERIES, symbol: "declaredQueryInputSchema" }],
      note: "The property description in the tool's input schema.",
    },
    minLength: {
      mode: "verbatim",
      consumers: [{ file: DECLARED_QUERIES, symbol: "declaredQueryInputSchema" }],
      note: "Copied into the param's input-schema property; the host checks it before the statement runs.",
    },
    maxLength: {
      mode: "verbatim",
      consumers: [{ file: DECLARED_QUERIES, symbol: "declaredQueryInputSchema" }],
      note: "Copied into the param's input-schema property; the host checks it before the statement runs.",
    },
    pattern: {
      mode: "verbatim",
      consumers: [{ file: DECLARED_QUERIES, symbol: "declaredQueryInputSchema" }],
      note: "Copied into the param's input-schema property; the host checks it before the statement runs.",
    },
    format: {
      mode: "verbatim",
      consumers: [{ file: DECLARED_QUERIES, symbol: "declaredQueryInputSchema" }],
      note: "Copied into the param's input-schema property; the host's Ajv formats enforce it.",
    },
    minimum: {
      mode: "verbatim",
      consumers: [{ file: DECLARED_QUERIES, symbol: "declaredQueryInputSchema" }],
      note: "Copied into the param's input-schema property, replacing an integer's safe-range default.",
    },
    maximum: {
      mode: "verbatim",
      consumers: [{ file: DECLARED_QUERIES, symbol: "declaredQueryInputSchema" }],
      note: "Copied into the param's input-schema property, replacing an integer's safe-range default.",
    },
    not: {
      mode: "verbatim",
      consumers: [{ file: DECLARED_QUERIES, symbol: "declaredQueryInputSchema" }],
      note: "Copied into the param's input-schema property: the one value the param refuses.",
    },
  },
  recipes: {
    id: {
      mode: "verbatim",
      consumers: [
        {
          file: RECIPE_REGISTRY,
          symbol: "registerPluginRecipes (qualifiedId `${pluginId}.${id}`)",
        },
      ],
      note: "Namespaced into the registered recipe's qualified id and its provenance field.",
    },
    name: {
      mode: "verbatim",
      consumers: [
        { file: RECIPE_REGISTRY, symbol: "toTerminalRecipe (TerminalRecipe.name)" },
        {
          file: ARCHIVE_MANIFEST_PREVIEW,
          symbol: "readArchiveManifestPreview (install-time disclosure)",
        },
      ],
      note: "Displayed name of the merged recipe, and listed in the archive install confirmation.",
    },
    terminals: {
      mode: "derived-input",
      consumers: [
        { file: RECIPE_SANITIZER, symbol: "sanitizeRecipeTerminals" },
        { file: RECIPE_REGISTRY, symbol: "registerPluginRecipes" },
      ],
      note: "Content-validated at registration; only surviving terminals reach the spawn path.",
    },
    showInEmptyState: {
      mode: "derived-input",
      consumers: [{ file: RECIPE_REGISTRY, symbol: "toTerminalRecipe (metadata overlay)" }],
      note: "Default for the empty-state pin; a user override in the sidecar wins.",
    },
    autoAssign: {
      mode: "derived-input",
      consumers: [{ file: RECIPE_REGISTRY, symbol: "toTerminalRecipe (metadata overlay)" }],
      note: "Default issue auto-assign mode; a user override in the sidecar wins.",
    },
    variables: {
      mode: "verbatim",
      consumers: [
        { file: RECIPE_REGISTRY, symbol: "toTerminalRecipe (TerminalRecipe.pluginVariables)" },
        { file: PLUGIN_HOST_NOTIFICATIONS, symbol: "validateRunRecipeCall" },
      ],
      note: "The {{plugin.<name>}} names host.runRecipe may fill; any other name is refused.",
    },
    requiresAgentTools: {
      mode: "derived-input",
      consumers: [
        { file: RECIPE_REGISTRY, symbol: "toTerminalRecipe (TerminalRecipe.requiresAgentTools)" },
        { file: PLUGIN_RECIPE_AGENT_TOOLS, symbol: "recipeRunNeedsAgentTools" },
      ],
      note: "Refuses a launch with agent steps while the plugin's agent tools are off in the project.",
    },
  },
  "recipes.terminals": {
    type: {
      mode: "cross-reference",
      consumers: [{ file: RECIPE_SANITIZER, symbol: "isAllowedRecipeType" }],
      note: "Must be a built-in terminal kind or an agent id the same plugin owns, else dropped.",
    },
    title: {
      mode: "verbatim",
      consumers: [{ file: RECIPE_SANITIZER, symbol: "sanitizeRecipeTerminal" }],
      note: "Copied to the spawned panel's title.",
    },
    command: {
      mode: "verbatim",
      consumers: [{ file: RECIPE_SANITIZER, symbol: "sanitizeRecipeTerminal" }],
      note: "Shell command for a `terminal` entry, forwarded to the spawn path.",
    },
    env: {
      mode: "verbatim",
      consumers: [{ file: RECIPE_SANITIZER, symbol: "sanitizeRecipeTerminal" }],
      note: "Environment applied to the spawned terminal; keys and values are control-char checked. A `${settings:…}` value stays a reference everywhere but the PTY env: the spawn path resolves it against the registered recipe (`resolveRecipeSettingEnv`).",
    },
    initialPrompt: {
      mode: "verbatim",
      consumers: [{ file: RECIPE_SANITIZER, symbol: "sanitizeRecipeTerminal" }],
      note: "Sent to an agent terminal after boot.",
    },
    args: {
      mode: "verbatim",
      consumers: [{ file: RECIPE_SANITIZER, symbol: "sanitizeRecipeTerminal" }],
      note: "Extra CLI flags for an agent entry.",
    },
    devCommand: {
      mode: "verbatim",
      consumers: [{ file: RECIPE_SANITIZER, symbol: "sanitizeRecipeTerminal" }],
      note: "Command for a `dev-preview` entry.",
    },
    exitBehavior: {
      mode: "verbatim",
      consumers: [{ file: RECIPE_SANITIZER, symbol: "sanitizeRecipeTerminal" }],
      note: "What happens to the panel when its process exits.",
    },
    systemPrompt: {
      mode: "verbatim",
      consumers: [
        { file: RECIPE_SANITIZER, symbol: "sanitizeRecipeTerminal (allowSystemPrompt)" },
        { file: RECIPE_AGENT_STEP, symbol: "resolveRecipeAgentStep" },
      ],
      note: "Standing instruction for an agent step, substituted like the prompt.",
    },
    panelId: {
      mode: "cross-reference",
      consumers: [{ file: RECIPE_REGISTRY, symbol: "toRuntimeStep (panelKindId)" }],
      note: "Must name one of this plugin's own panels; becomes the runtime kind the step opens.",
    },
    panelArgs: {
      mode: "verbatim",
      consumers: [{ file: RECIPE_SANITIZER, symbol: "copyPanelArgs" }],
      note: "Handed to the opened panel as initialArgs, or as openRequest to a panel it reuses.",
    },
  },
  "agents.packages": {
    npm: {
      mode: "derived-input",
      consumers: [
        { file: "electron/services/CliAvailabilityService.ts", symbol: "probeCommand" },
        { file: "electron/services/CliAvailabilityService.ts", symbol: "collectCopies" },
      ],
      note: "Only switches the npm-global shim check on: the name reaches no path and no command.",
    },
    pypi: {
      mode: "derived-input",
      consumers: [
        { file: "electron/services/CliAvailabilityService.ts", symbol: "synthesisePypiProbePaths" },
      ],
      note: "Names the uv and pipx tool directories discovery checks for the agent's command.",
    },
  },
  "agents.presets": {
    id: {
      mode: "verbatim",
      consumers: [{ file: "shared/utils/agentPresets.ts", symbol: "getMergedPresets" }],
      note: "What a saved pick, a launch and a fallback name; the person's or project's preset of the same id wins.",
    },
    name: {
      mode: "verbatim",
      consumers: [
        {
          file: "src/components/Settings/PresetSelector.tsx",
          symbol: "PresetSelector",
        },
      ],
      note: "Shown in every preset picker.",
    },
    description: {
      mode: "verbatim",
      consumers: [
        {
          file: "src/components/Settings/AgentScopeEditor/ReadOnlyDetail.tsx",
          symbol: "ReadOnlyDetail",
        },
      ],
      note: "Shown under the preset in Settings.",
    },
    env: {
      mode: "verbatim",
      consumers: [
        {
          file: "src/utils/agentRuntimeSettings.ts",
          symbol: "mergeAgentRuntimeEnv",
        },
      ],
      note: "Layered over the agent's own env once the preset is picked.",
    },
    args: {
      mode: "verbatim",
      consumers: [
        {
          file: "shared/utils/agentLaunchPlan.ts",
          symbol: "buildAgentLaunchPlan",
        },
      ],
      note: "Added to the launch command once the preset is picked.",
    },
    fallbacks: {
      mode: "verbatim",
      consumers: [{ file: "shared/utils/agentPresets.ts", symbol: "sanitizePreset" }],
      note: "The ids a launch on the preset tries in order.",
    },
    color: {
      mode: "verbatim",
      consumers: [
        {
          file: "src/components/Settings/PresetSelector.tsx",
          symbol: "PresetSelector",
        },
      ],
      note: "Drawn as the preset's swatch; the agent's own colour when omitted.",
    },
  },
  "agents.detection": {
    primaryPatterns: {
      mode: "verbatim",
      consumers: [{ file: TERMINAL_ACTIVITY_PATTERNS, symbol: "buildPatternConfig" }],
      note: "Compiled into the working-state detector's primary patterns.",
    },
    fallbackPatterns: {
      mode: "verbatim",
      consumers: [{ file: TERMINAL_ACTIVITY_PATTERNS, symbol: "buildPatternConfig" }],
      note: "Compiled into the detector's fallback patterns.",
    },
    bootCompletePatterns: {
      mode: "verbatim",
      consumers: [{ file: TERMINAL_ACTIVITY_PATTERNS, symbol: "buildBootCompletePatterns" }],
      note: "Compiled into the boot-complete detector patterns.",
    },
    promptPatterns: {
      mode: "verbatim",
      consumers: [{ file: TERMINAL_ACTIVITY_PATTERNS, symbol: "buildPromptPatterns" }],
      note: "Compiled into the prompt detector patterns.",
    },
    promptHintPatterns: {
      mode: "verbatim",
      consumers: [{ file: TERMINAL_ACTIVITY_PATTERNS, symbol: "buildPromptHintPatterns" }],
      note: "Compiled into the prompt-hint detector patterns.",
    },
    completionPatterns: {
      mode: "verbatim",
      consumers: [{ file: TERMINAL_ACTIVITY_PATTERNS, symbol: "buildCompletionPatterns" }],
      note: "Compiled into the completion detector patterns.",
    },
    scanLineCount: {
      mode: "verbatim",
      consumers: [{ file: TERMINAL_ACTIVITY_PATTERNS, symbol: "buildPatternConfig" }],
      note: "Passed as the pattern detector's scan-line window.",
    },
    promptScanLineCount: {
      mode: "verbatim",
      consumers: [{ file: TERMINAL_ACTIVITY_PATTERNS, symbol: "buildActivityMonitorOptions" }],
      note: "Passed as the prompt detector's scan-line window.",
    },
    debounceMs: {
      mode: "verbatim",
      consumers: [
        {
          file: TERMINAL_ACTIVITY_PATTERNS,
          symbol: "buildActivityMonitorOptions (idleDebounceMs)",
        },
      ],
      note: "Floors the idle debounce for the waiting-state transition.",
    },
    promptFastPathMinQuietMs: {
      mode: "verbatim",
      consumers: [{ file: TERMINAL_ACTIVITY_PATTERNS, symbol: "buildActivityMonitorOptions" }],
      note: "Floors the prompt fast-path quiet window.",
    },
    primaryConfidence: {
      mode: "verbatim",
      consumers: [{ file: TERMINAL_ACTIVITY_PATTERNS, symbol: "buildPatternConfig" }],
      note: "Passed as the primary-tier confidence weight.",
    },
    fallbackConfidence: {
      mode: "verbatim",
      consumers: [{ file: TERMINAL_ACTIVITY_PATTERNS, symbol: "buildPatternConfig" }],
      note: "Passed as the fallback-tier confidence weight.",
    },
    promptConfidence: {
      mode: "verbatim",
      consumers: [{ file: TERMINAL_ACTIVITY_PATTERNS, symbol: "buildActivityMonitorOptions" }],
      note: "Passed as the prompt-tier confidence weight.",
    },
    completionConfidence: {
      mode: "verbatim",
      consumers: [{ file: TERMINAL_ACTIVITY_PATTERNS, symbol: "buildActivityMonitorOptions" }],
      note: "Passed as the completion-tier confidence weight.",
    },
    titleStatePatterns: {
      mode: "verbatim",
      consumers: [
        {
          file: "src/services/terminal/TerminalListenerInstaller.ts",
          symbol: "TerminalListenerInstaller",
        },
      ],
      note: "Read to drive title-based working/waiting state detection.",
    },
  },
  "forgeProviders.credentialFields": {
    id: {
      mode: "verbatim",
      consumers: [{ file: CODE_FORGE_TAB, symbol: "CredentialFieldsForm (field.id)" }],
      note: "Keys the entered value and the primary-value pick.",
    },
    label: {
      mode: "verbatim",
      consumers: [{ file: CODE_FORGE_TAB, symbol: "CredentialFieldsForm (field.label)" }],
      note: "Rendered as the credential field label.",
    },
    type: {
      mode: "verbatim",
      consumers: [{ file: CODE_FORGE_TAB, symbol: "CredentialFieldsForm (field.type)" }],
      note: "Selects password masking and the primary-value field.",
    },
    placeholder: {
      mode: "verbatim",
      consumers: [{ file: CODE_FORGE_TAB, symbol: "CredentialFieldsForm (field.placeholder)" }],
      note: "Rendered as the credential input placeholder.",
    },
    helpText: {
      mode: "verbatim",
      consumers: [{ file: CODE_FORGE_TAB, symbol: "CredentialFieldsForm (field.helpText)" }],
      note: "Rendered as the credential field help text.",
    },
  },
  "forgeProviders.slots": {
    settingsTab: {
      mode: "verbatim",
      consumers: [{ file: CODE_FORGE_TAB, symbol: "CodeForgeSettingsTab (settingsTab slot)" }],
      note: "Resolved to the provider's settings-tab renderer view.",
    },
    icon: {
      mode: "verbatim",
      consumers: [{ file: CODE_FORGE_TAB, symbol: "CodeForgeSettingsTab (icon slot)" }],
      note: "Resolved to the provider's icon renderer view.",
    },
    statsDropdown: {
      mode: "verbatim",
      consumers: [
        {
          file: "src/components/Layout/ForgeStatsToolbarButton.tsx",
          symbol: "ForgeStatsToolbarButton",
        },
      ],
      note: "Resolved to the provider's stats-dropdown renderer view.",
    },
    bulkCreateWorktreeDialog: {
      mode: "verbatim",
      consumers: [{ file: "src/components/Sidebar/SidebarContent.tsx", symbol: "SidebarContent" }],
      note: "Resolved to the provider's bulk-create-worktree dialog view.",
    },
    issueSelector: {
      mode: "verbatim",
      consumers: [
        {
          file: "src/components/Worktree/views/IssueSelectorView.tsx",
          symbol: "IssueSelectorView",
        },
      ],
      note: "Resolved to the provider's issue-selector renderer view.",
    },
  },
  surfaces: {
    emptyCanvas: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (surfaces loop → claimProjectSurface)",
        },
        {
          file: "src/hooks/app/useEmptyCanvasContent.tsx",
          symbol: "useEmptyCanvasContent (useProjectSurface)",
        },
      ],
      note: "Claims the project's empty-canvas slot at load; the renderer draws the claimed view in place of the stock launcher.",
    },
    projectHome: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (surfaces loop → claimProjectSurface)",
        },
        {
          file: "src/components/Terminal/ContentGrid.tsx",
          symbol: "ContentGrid (useProjectSurface → ContentGridProjectHome)",
        },
      ],
      note: "Claims the project's Home slot at load; the main area offers a Home/Grid switch and draws the claimed view as the project's Home.",
    },
    worktreeCreate: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (surfaces loop → claimProjectSurface)",
        },
        {
          file: "src/services/actions/definitions/worktreeCreateActions.ts",
          symbol: "worktree.createDialog.open (currentProjectSurface)",
        },
        {
          file: "src/components/Layout/ProjectWorktreeCreateDialog.tsx",
          symbol: "ProjectWorktreeCreateDialog (ProjectSurfaceFrame → ProjectSurfaceView)",
        },
      ],
      note: "Claims the project's New worktree slot at load; the action opens the claimed view as the dialog in place of the stock one.",
    },
    defaultLayout: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "getPluginManifestSchema superRefine (surface_default_layout_unknown)",
        },
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (registerPluginLayout projectDefault)",
        },
        {
          file: "src/hooks/useProjectLayoutSeed.ts",
          symbol: "useProjectLayoutSeed (selectProjectDefaultLayout)",
        },
      ],
      note: "Cross-checked against declared contributes.layouts, then marks that layout as the project's default; the renderer opens it once on the project's first open on this machine.",
    },
  },
  services: {
    provides: {
      mode: "verbatim",
      consumers: [
        { file: SERVICE_BROKER, symbol: "PluginServiceBroker.resolve (provides lookup)" },
        {
          file: PLUGIN_HOST_CONTRIBUTIONS,
          symbol: "createHost registerService (declared provides)",
        },
      ],
      note: "The services an import can resolve to, and the only names host.registerService may bind.",
    },
    requires: {
      mode: "verbatim",
      consumers: [
        { file: SERVICE_BROKER, symbol: "PluginServiceBroker.resolve (declared import)" },
      ],
      note: "A host.services call or status for a name not listed answers not-declared.",
    },
  },
  "services.provides": {
    name: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "getPluginManifestSchema superRefine (service_name_foreign)",
        },
        { file: SERVICE_BROKER, symbol: "PluginServiceBroker.resolve (provides.find by name)" },
        { file: PLUGIN_HOST_CONTRIBUTIONS, symbol: "createHost registerService (provides.find)" },
      ],
      note: "Must sit under the provider's own id; matched against imports and registrations.",
    },
    version: {
      mode: "verbatim",
      consumers: [
        { file: SERVICE_BROKER, symbol: "PluginServiceBroker.resolve (semver.satisfies)" },
        { file: SERVICE_BROKER, symbol: "providerInfo (status provider.version)" },
      ],
      note: "Checked against each importer's range; disclosed by host.services.status.",
    },
    methods: {
      mode: "verbatim",
      consumers: [
        { file: SERVICE_BROKER, symbol: "PluginServiceBroker.call (method allowlist)" },
        { file: PLUGIN_HOST_CONTRIBUTIONS, symbol: "serviceMethodTable (exact method set)" },
      ],
      note: "The only methods a call may name, and exactly the functions registerService binds.",
    },
  },
  "services.requires": {
    name: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "getPluginManifestSchema superRefine (service_requires_self)",
        },
        { file: SERVICE_BROKER, symbol: "PluginServiceBroker.resolve (provider manifest id)" },
      ],
      note: "Names the provider by its id prefix; the broker resolves it to that plugin's instance.",
    },
    range: {
      mode: "verbatim",
      consumers: [
        { file: SERVICE_BROKER, symbol: "PluginServiceBroker.resolve (semver.satisfies)" },
      ],
      note: "A provider outside the range answers incompatible.",
    },
    optional: {
      mode: "verbatim",
      consumers: [
        { file: SERVICE_BROKER, symbol: "PluginServiceBroker.reportIfRequired" },
        { file: SERVICE_BROKER, symbol: "PluginServiceBroker.status (required)" },
      ],
      note: "A required import that can't be reached is written to the plugin's log once; optional ones aren't.",
    },
  },
  canopyViews: {
    viewId: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "getPluginManifestSchema superRefine (canopy_view_unknown)",
        },
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (canopy hosted view → registerPluginHostedViews)",
        },
        { file: PLUGIN_SERVICE, symbol: "findHostedView (activatePluginForHostedView)" },
        { file: CANOPY_PLUGIN_SECTION, symbol: "CanopyPluginSection (the Canopy window's rows)" },
      ],
      note: "Names the panel view Canopy shows; the panel lends its name, icon and stateVersion.",
    },
  },
  "toolbarButtons.popover": {
    viewId: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "getPluginManifestSchema superRefine (toolbar_popover_view_unknown)",
        },
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (toRuntimePanelKindId → registerToolbarButton)",
        },
        { file: PLUGIN_TOOLBAR_POPOVER, symbol: "PluginToolbarPopoverView (usePanelKindRegistry)" },
      ],
      note: "Cross-checked against declared contributes.views, then resolved to the runtime panel-kind id the popover mounts.",
    },
  },
  "surfaces.emptyCanvas": {
    viewId: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "getPluginManifestSchema superRefine (surface_view_ref_unknown)",
        },
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (toRuntimePanelKindId → claimProjectSurface)",
        },
      ],
      note: "Cross-checked against declared contributes.views, then resolved to the runtime panel-kind id the surface mounts.",
    },
  },
  "surfaces.projectHome": {
    viewId: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "getPluginManifestSchema superRefine (surface_view_ref_unknown)",
        },
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (toRuntimePanelKindId → claimProjectSurface)",
        },
      ],
      note: "Cross-checked against declared contributes.views, then resolved to the runtime panel-kind id the Home view mounts.",
    },
  },
  "surfaces.worktreeCreate": {
    viewId: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "getPluginManifestSchema superRefine (surface_view_ref_unknown)",
        },
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (toRuntimePanelKindId → claimProjectSurface)",
        },
      ],
      note: "Cross-checked against declared contributes.views, then resolved to the runtime panel-kind id the dialog mounts.",
    },
  },
  tours: {
    id: {
      mode: "derived-input",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "getPluginManifestSchema superRefine (reportDuplicateIds tours)",
        },
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (makePluginTourId → PanelKindConfig.tourId)",
        },
        { file: TOUR_REGISTRY, symbol: "registerPluginTours (makePluginTourId)" },
      ],
      note: "Unique within contributes.tours. Qualified as `{pluginId}.{id}`, the id progress, Help, the palette and a panel kind's menus (#12774) key on; also names the remote-audio route.",
    },
    title: {
      mode: "verbatim",
      consumers: [
        { file: TOUR_REGISTRY, symbol: "registerPluginTours" },
        { file: "electron/menu.ts", symbol: "createApplicationMenu (pluginTourItems)" },
      ],
      note: "Shown in the dialog header and listed as `<plugin>: <title>` in Help and the palette.",
    },
    componentPath: {
      mode: "derived-input",
      consumers: [
        { file: PLUGIN_SCHEMA, symbol: "TourContributionSchema (isSafePluginAssetPath)" },
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (registerPluginTours, buildPluginViewUrl)",
        },
        { file: PLUGIN_TOURS, symbol: "createPluginTourRegistration (load)" },
      ],
      note: "Resolved to a generation-stamped plugin:// URL and imported only when the tour opens.",
    },
    panelKind: {
      mode: "cross-reference",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "getPluginManifestSchema superRefine (tour_panel_kind_unknown)",
        },
        {
          file: PLUGIN_CONTRIBUTION_REGISTRAR,
          symbol: "PluginContributionRegistrar (tourIdByPanelId → PanelKindConfig.tourId)",
        },
        {
          file: "src/hooks/usePluginTours.ts",
          symbol: "mirror (panel tours stay off the palette)",
        },
      ],
      note: "Must name one of this manifest's own contributes.panels ids. Stamps the tour onto that panel kind so its menus offer it as a Welcome Tour once registered (#12774), and keeps it out of Help and the palette; the first tour naming a kind wins.",
    },
    audioHosts: {
      mode: "cross-reference",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "TourContributionSchema superRefine (tour_audio_host_undeclared)",
        },
        {
          file: "electron/setup/protocols/plugin.ts",
          symbol: "proxyPluginTourAudio (isAllowedHost)",
        },
      ],
      note: "Every remote chapter audioUrl hostname must appear here, and every fetch hop must stay on it.",
    },
    chapters: {
      mode: "derived-input",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "TourContributionSchema superRefine (tour_chapter_duplicate_id)",
        },
        { file: TOUR_REGISTRY, symbol: "registerPluginTours" },
      ],
      note: "Played in manifest order; each needs a scene in the module.",
    },
    version: {
      mode: "verbatim",
      consumers: [
        { file: TOUR_REGISTRY, symbol: "registerPluginTours (descriptor.version)" },
        { file: PLUGIN_TOURS, symbol: "buildPluginTourDefinition, pluginTourSummary (version)" },
        { file: "src/components/Tour/TourHost.tsx", symbol: "resumeChapter, Run.version" },
        { file: "src/components/Tour/tourStatus.ts", symbol: "readTourStatus" },
      ],
      note: "Stamped on every progress write; saved progress resumes by chapter id only while it matches (#14098).",
    },
    finish: {
      mode: "derived-input",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "getPluginManifestSchema superRefine (tour_finish_command_not_own)",
        },
        { file: TOUR_REGISTRY, symbol: "registerPluginTours (descriptor.finish, qualifyActionId)" },
        { file: PLUGIN_TOURS, symbol: "buildPluginTourDefinition (runFinish)" },
      ],
      note: "Becomes the tour's Finish: the hint on the last end card, then plugin.openSettings or the plugin's own command, dispatched as the user's click.",
    },
  },
  "tours.finish": {
    hint: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_TOURS, symbol: "buildPluginTourDefinition (finish.hint)" }],
      note: "The line on the last end card that says what Finish does.",
    },
    action: {
      mode: "derived-input",
      consumers: [
        { file: TOUR_REGISTRY, symbol: "registerPluginTours (qualifyActionId)" },
        { file: PLUGIN_TOURS, symbol: "runFinish (actionService.dispatch)" },
      ],
      note: "The same settings/command targets as a setup step, held to the same rules; the command is rewritten into the instance's namespace.",
    },
  },
  projectTemplates: {
    id: {
      mode: "derived-input",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "ProjectTemplateContributionSchema (PROJECT_TEMPLATE_ID_PATTERN)",
        },
        { file: PROJECT_TEMPLATE_FILES, symbol: "resolveProjectTemplateDir" },
        { file: PROJECT_TEMPLATE_REGISTRY, symbol: "getPluginProjectTemplatePluginDir" },
        {
          file: ARCHIVE_MANIFEST_PREVIEW,
          symbol: "readArchiveManifestPreview (readArchiveTemplateProjectPlugins)",
        },
      ],
      note: "Names the payload folder, project-templates/<id>/, the host lists and copies from; with the plugin id, it is what a create request names.",
    },
    title: {
      mode: "verbatim",
      consumers: [
        { file: PROJECT_TEMPLATE_REGISTRY, symbol: "registerPluginProjectTemplates" },
        { file: CREATE_PROJECT_DIALOG, symbol: "CreateProjectFolderDialog (template Select)" },
        { file: ARCHIVE_MANIFEST_PREVIEW, symbol: "readArchiveManifestPreview (projectTemplates)" },
      ],
      note: "The choice in the Create project dialog's template picker, and the name the archive install confirmation lists.",
    },
    description: {
      mode: "verbatim",
      consumers: [
        { file: PROJECT_TEMPLATE_REGISTRY, symbol: "registerPluginProjectTemplates" },
        { file: CREATE_PROJECT_DIALOG, symbol: "CreateProjectFolderDialog (template hint)" },
      ],
      note: "Shown under the template picker once the template is chosen.",
    },
    iconId: {
      mode: "verbatim",
      consumers: [
        { file: PROJECT_TEMPLATE_REGISTRY, symbol: "registerPluginProjectTemplates" },
        { file: CREATE_PROJECT_DIALOG, symbol: "CreateProjectFolderDialog (resolvePluginIcon)" },
      ],
      note: "Advisory plugin icon id drawn beside the title in the picker; an unknown id falls back to the default plugin glyph.",
    },
  },
  "tours.chapters": {
    id: {
      mode: "cross-reference",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "TourContributionSchema superRefine (tour_chapter_duplicate_id)",
        },
        { file: PLUGIN_TOURS, symbol: "readPluginTourModule (scenes by chapter id)" },
      ],
      note: "Keys the module's scene and optional title.",
    },
    duration: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_TOURS, symbol: "buildPluginTourDefinition (resolveTimings)" }],
      note: "Chapter timing handed to the player; also sums to the summary's minutes.",
    },
    cues: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_TOURS, symbol: "buildPluginTourDefinition (resolveTimings)" }],
      note: "Named cues scenes read through useCue.",
    },
    captions: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_TOURS, symbol: "buildPluginTourDefinition (resolveTimings)" }],
      note: "Shown under the stage, and all a chapter has when its audio can't play.",
    },
    audioUrl: {
      mode: "derived-input",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "TourContributionSchema superRefine (tour_audio_host_undeclared)",
        },
        { file: TOUR_REGISTRY, symbol: "registerPluginTours (bundled or audio route)" },
      ],
      note: "A bundled path resolves from the plugin root; a remote URL stays in main behind the plugin:// audio route.",
    },
    narrationHash: {
      mode: "intentional-metadata",
      consumers: [
        { file: PLUGIN_SCHEMA, symbol: "TourChapterSchema (TOUR_NARRATION_HASH_PATTERN)" },
      ],
      note: "Authoring metadata for `daintree-plugin tour voice`; playback has no narration to check it against.",
    },
  },
  "tours.chapters.captions": {
    start: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "TourChapterSchema superRefine (tour_caption_out_of_range)",
        },
        { file: PLUGIN_TOURS, symbol: "buildPluginTourDefinition (resolveTimings)" },
      ],
      note: "Caption timing handed to the player.",
    },
    end: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "TourChapterSchema superRefine (tour_caption_out_of_range)",
        },
        { file: PLUGIN_TOURS, symbol: "buildPluginTourDefinition (resolveTimings)" },
      ],
      note: "Caption timing handed to the player.",
    },
    text: {
      mode: "verbatim",
      consumers: [{ file: PLUGIN_TOURS, symbol: "buildPluginTourDefinition (resolveTimings)" }],
      note: "The caption line shown under the stage.",
    },
  },
  assistantKnowledge: {
    instructions: {
      mode: "verbatim",
      consumers: [
        { file: ASSISTANT_PLUGIN_KNOWLEDGE, symbol: "readPluginKnowledge (instructions)" },
      ],
      note: "Read from the plugin dir and inlined in the Assistant's prompt, or handed over as reference/plugins/<key>/instructions.md past 4 KiB.",
    },
    skills: {
      mode: "verbatim",
      consumers: [{ file: ASSISTANT_PLUGIN_KNOWLEDGE, symbol: "readPluginKnowledge (skills)" }],
      note: "Each skill directory's Markdown is mirrored into the Assistant session's skills tree.",
    },
    references: {
      mode: "verbatim",
      consumers: [{ file: ASSISTANT_PLUGIN_KNOWLEDGE, symbol: "readPluginKnowledge (references)" }],
      note: "Mirrored into reference/plugins/<key>/ and listed under the plugin in the prompt.",
    },
  },
  "assistantKnowledge.skills": {
    id: {
      mode: "derived-input",
      consumers: [{ file: ASSISTANT_PLUGIN_KNOWLEDGE, symbol: "pluginSkillName" }],
      note: "Joined to the plugin's MCP server key to name the mirrored skill directory.",
    },
    path: {
      mode: "verbatim",
      consumers: [
        {
          file: ASSISTANT_PLUGIN_KNOWLEDGE,
          symbol: "readPluginKnowledge (resolveContainedPath → collectSourceFiles)",
        },
      ],
      note: "Resolved against the plugin dir, realpath-contained, and walked for Markdown.",
    },
  },
  "assistantKnowledge.references": {
    id: {
      mode: "derived-input",
      consumers: [{ file: ASSISTANT_PLUGIN_KNOWLEDGE, symbol: "readPluginKnowledge (<id>.md)" }],
      note: "Names the mirrored file under reference/plugins/<key>/.",
    },
    path: {
      mode: "verbatim",
      consumers: [
        { file: ASSISTANT_PLUGIN_KNOWLEDGE, symbol: "readPluginKnowledge (KnowledgeReader.read)" },
      ],
      note: "Resolved against the plugin dir, realpath-contained, and read as Markdown.",
    },
  },
  application: {
    name: {
      mode: "intentional-metadata",
      consumers: [
        { file: PROJECT_PLUGIN_CONTROLLER, symbol: "getProjectApplication" },
        { file: PROJECT_APPLICATION, symbol: "resolveProjectApplication (application)" },
        { file: PROJECT_PLUGIN_STORE, symbol: "applySnapshot (application)" },
        { file: PROJECT_APPLICATION_WELCOME, symbol: "declaredWelcome (appName)" },
      ],
      note: "Carried in the resolved state the project's views receive; names the application on its welcome strip, with no runtime authority of its own.",
    },
    iconId: {
      mode: "intentional-metadata",
      consumers: [{ file: PLUGIN_SCHEMA, symbol: "PluginApplicationSchema" }],
      note: "Carried in the resolved state, in the same vocabulary as a sidebar view's iconId; nothing draws it yet.",
    },
    destination: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "getPluginManifestSchema superRefine (application_home_unclaimed)",
        },
        { file: PROJECT_APPLICATION, symbol: "resolveProjectApplication (replaced)" },
        { file: PROJECT_HOME_STORE, symbol: "applicationDefaultRoute" },
      ],
      note: "Home or Grid only. Home needs the plugin's own projectHome claim, and another plugin holding that Home makes the application replaced. An active application's destination is the main area's route until the user picks one.",
    },
    arrangement: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "PluginApplicationSchema superRefine (application_arrangement_needs_home)",
        },
        { file: PROJECT_HOME_STORE, symbol: "applicationDefaultRoute" },
      ],
      note: "Full or beside-grid, for a Home destination only. An active application's arrangement picks Home alone or the split until the user picks a route.",
    },
    sidebarViewId: {
      mode: "cross-reference",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "getPluginManifestSchema superRefine (application_sidebar_view_unknown)",
        },
      ],
      note: "Must name one of the plugin's own sidebar views, which the sidebar switcher already offers.",
    },
    settingsViewId: {
      mode: "cross-reference",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "getPluginManifestSchema superRefine (application_settings_view_unknown)",
        },
      ],
      note: "Must name the plugin's own settings view, which its settings home already mounts.",
    },
    welcomeTour: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "getPluginManifestSchema superRefine (application_tour_unknown)",
        },
        { file: PROJECT_APPLICATION_WELCOME, symbol: "useProjectApplicationWelcome" },
      ],
      note: "Must name one of the plugin's own tours that is not scoped to a panel; offered once per project and revision on the active application's first run, never played unasked (#14106).",
    },
    firstWorkflow: {
      mode: "verbatim",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "getPluginManifestSchema superRefine (application_command_unknown)",
        },
        { file: PROJECT_APPLICATION_WELCOME, symbol: "syncHandoff" },
      ],
      note: "Must name one of the plugin's own commands of kind command; offered as a button once the welcome is answered, and run only on the user's click.",
    },
    requiredTools: {
      mode: "cross-reference",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "getPluginManifestSchema superRefine (application_tool_unknown)",
        },
      ],
      note: "Each must name one of the plugin's own agentMcp endpoints; declaring one grants no access.",
    },
    presentation: {
      mode: "intentional-metadata",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "PluginApplicationSchema (isPresentationFeatureId, isLevelAllowed)",
        },
      ],
      note: "Checked against the host's closed presentation vocabulary and carried in the resolved state; a suggestion with no authority, never written over the user's profile.",
    },
    navigation: {
      mode: "verbatim",
      consumers: [
        { file: APPLICATION_NAVIGATION_SERVICE, symbol: "applicationNavigationContext" },
        { file: USE_APPLICATION_NAVIGATION, symbol: "useApplicationNavigation" },
      ],
      note: "Puts the shared location in force for the application's views while the application is active; absent, no view is handed navigation.",
    },
  },
  "application.welcomeTour": {
    id: {
      mode: "cross-reference",
      consumers: [
        {
          file: PLUGIN_SCHEMA,
          symbol: "getPluginManifestSchema superRefine (application_tour_panel_scoped)",
        },
      ],
      note: "A contributes.tours[].id of this plugin, not scoped to a panel kind.",
    },
    version: {
      mode: "verbatim",
      consumers: [
        { file: PLUGIN_SCHEMA, symbol: "PluginApplicationTourRefSchema" },
        {
          file: PROJECT_APPLICATION_WELCOME,
          symbol: "useProjectApplicationWelcome (record.version)",
        },
      ],
      note: "The welcome revision: an answer recorded under a lower one offers the welcome again. The tour's own playback and progress are unchanged.",
    },
  },
  "application.navigation": {
    version: {
      mode: "verbatim",
      consumers: [
        {
          file: APPLICATION_NAVIGATION_STORE,
          symbol: "selectApplicationNavigationRecord (version)",
        },
      ],
      note: "Stamps the saved location; a raised version reads the old record as absent, so it restores as the default section.",
    },
    defaultSectionId: {
      mode: "verbatim",
      consumers: [
        { file: APPLICATION_NAVIGATION, symbol: "defaultNavigationLocation" },
        {
          file: PLUGIN_SCHEMA,
          symbol: "PluginApplicationNavigationSchema (application_navigation_default_unknown)",
        },
      ],
      note: "Where navigation starts and where a location that no longer resolves lands; must name a section that requires no parameters.",
    },
    sections: {
      mode: "verbatim",
      consumers: [{ file: APPLICATION_NAVIGATION, symbol: "decodeNavigationLocation" }],
      note: "The only destinations a location may name; an intent or a restored entry naming any other is refused or dropped.",
    },
  },
  "application.navigation.sections": {
    id: {
      mode: "verbatim",
      consumers: [{ file: APPLICATION_NAVIGATION, symbol: "decodeNavigationLocation (sectionId)" }],
      note: "The name a location and an intent use for the section; unique within the application.",
    },
    title: {
      mode: "verbatim",
      consumers: [
        {
          file: APPLICATION_NAVIGATION_SERVICE,
          symbol: "applicationNavigationSnapshot (sections)",
        },
      ],
      note: "Handed to the application's views with the section ids, for the navigation they draw.",
    },
    params: {
      mode: "verbatim",
      consumers: [
        { file: APPLICATION_NAVIGATION, symbol: "decodeNavigationLocation (admitsValue)" },
        { file: APPLICATION_NAVIGATION, symbol: "persistableNavigationHistory (persist)" },
      ],
      note: "The only parameters a location may carry, each held to its type and bounds; only those marked persist are written to disk.",
    },
  },
} satisfies FieldConsumerCoverage;

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

function parseEmptyContributes() {
  return getPluginManifestSchema("user").safeParse({
    name: "acme.consumer-contract",
    version: "1.0.0",
    contributes: {},
  });
}

describe("manifest contribution field → consumer contract (#10888)", () => {
  it("maps a consumer for every contributes.* contribution kind", () => {
    // Guard against a new contribution kind being added to the schema without a
    // matching swept schema + consumer group (mirrors contributionCaps.test.ts).
    const parsed = parseEmptyContributes();
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    for (const key of Object.keys(parsed.data.contributes)) {
      expect(SWEPT_SCHEMAS).toHaveProperty(key);
      expect(MANIFEST_CONTRIBUTION_FIELD_CONSUMERS).toHaveProperty(key);
    }
    // Exact set match against the parsed empty manifest: a new contribution kind
    // shows up here (every contributes.* array is `.default([])`, so an empty
    // manifest materializes them all) and forces a swept-schema + consumer entry;
    // a removed kind can't leave a stale group behind. Caveat: a future kind
    // declared `.optional()` WITHOUT a default would not appear on the empty
    // parse and would slip this guard — the `.default([])` convention on every
    // array kind (see MANIFEST_CONTRIBUTION_CAPS) is what keeps that watertight.
    expect(Object.keys(parsed.data.contributes).sort()).toEqual([...TOP_LEVEL_GROUPS].sort());
  });

  it.each(Object.keys(SWEPT_SCHEMAS) as SweptGroup[])(
    "declares a consumer for every field the %s schema accepts",
    (group) => {
      const schemaFields = shapeKeys(SWEPT_SCHEMAS[group]);
      const mappedFields = Object.keys(MANIFEST_CONTRIBUTION_FIELD_CONSUMERS[group]).sort();
      // Exact match in BOTH directions: a new schema field with no consumer
      // (missing here) and a stale map entry for a removed field (extra here)
      // both fail — the field set and its documented consumers can't drift.
      expect(mappedFields).toEqual(schemaFields);
    }
  );

  const allDescriptors: { group: SweptGroup; field: string; descriptor: ConsumerDescriptor }[] = (
    Object.keys(SWEPT_SCHEMAS) as SweptGroup[]
  ).flatMap((group) =>
    Object.entries(MANIFEST_CONTRIBUTION_FIELD_CONSUMERS[group]).map(([field, descriptor]) => ({
      group,
      field,
      descriptor,
    }))
  );

  it.each(allDescriptors)(
    "records a concrete, existing consumer for $group.$field",
    ({ descriptor }) => {
      expect(ALL_MODES).toContain(descriptor.mode);
      expect(descriptor.note.trim().length).toBeGreaterThan(0);
      expect(descriptor.consumers.length).toBeGreaterThan(0);
      for (const consumer of descriptor.consumers) {
        expect(consumer.symbol.trim().length).toBeGreaterThan(0);
        // A consumer must live in first-party source (main, renderer, shared) or
        // the first-party plugin SDK/tooling — not point at a plugin or nowhere.
        expect(consumer.file).toMatch(/^(electron|src|shared|packages)\//);
        expect(existsSync(join(REPO_ROOT, consumer.file))).toBe(true);
      }
    }
  );
});
