import { z } from "zod";
import { SAFE_ID_PATTERN } from "../../pluginIdentifiers.js";
import { AGENT_MCP_MAX_TOOLS_PER_ENDPOINT } from "../../../../shared/types/plugin.js";
import { isBuiltInAgentId } from "../../../../shared/config/agentIds.js";
import { LAUNCH_MCP_ENV_ONLY_FORMATS } from "../../../../shared/config/launchMcp.js";
import { PROCESS_TOOL_ICON_BY_COMMAND } from "../../../../shared/config/processToolRegistry.js";
import { AGENT_CLI_NAMES } from "../../../services/ProcessDetector/registries.js";
import { RESERVED_AGENT_MCP_TOOL_NAMES } from "../../../services/pluginAgentMcp/types.js";
import type { ManifestValidationContext } from "./context.js";
import type { ParsedPluginManifest } from "../manifestShape.js";

// `contributes.agents` registers a launchable agent CLI — gate it behind
// the explicit `agent:register` capability so the contribution is
// surfaced to the user at install time (#9560).
export function validateAgentRegistration(
  manifest: ParsedPluginManifest,
  ctx: z.RefinementCtx,
  context: ManifestValidationContext
): void {
  const { capabilities } = context;
  const agents = manifest.contributes.agents;
  if (agents.length > 0 && !capabilities.has("agent:register")) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["contributes", "agents"],
      message:
        'contributes.agents requires the "agent:register" capability to be declared in capabilities.',
      params: { errorCode: "agent_register_capability_required" },
    });
  }
}

// An agent-facing tools endpoint is a new way for a plugin's data to reach
// agents, so it is disclosed at install like any other capability. Unlike
// `mcpServers` it is allowed under `scope: "project"`: every credential for
// it is minted per terminal and bound to one project, so the surface has
// the project axis those registries lack.
export function validateAgentMcp(
  manifest: ParsedPluginManifest,
  ctx: z.RefinementCtx,
  context: ManifestValidationContext
): void {
  const { capabilities } = context;
  if (manifest.contributes.agentMcp.length > 0 && !capabilities.has("mcp:expose")) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["contributes", "agentMcp"],
      message:
        'contributes.agentMcp requires the "mcp:expose" capability to be declared in capabilities.',
      params: { errorCode: "mcp_expose_capability_required" },
    });
  }

  // A bridged endpoint's roster is the manifest's allowlist, so every rule
  // registerTools enforces on names, groups and budget is checked here,
  // where an author sees it before any server runs.
  manifest.contributes.agentMcp.forEach((endpoint, endpointIndex) => {
    const source = endpoint.source;
    if (!source) return;
    const sourcePath = ["contributes", "agentMcp", endpointIndex, "source"] as const;
    if (!manifest.contributes.mcpServers.some((server) => server.id === source.mcpServer)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [...sourcePath, "mcpServer"],
        message: `agentMcp source "${source.mcpServer}" matches no contributes.mcpServers[].id.`,
        params: { errorCode: "agent_mcp_source_unknown_server" },
      });
    }
    const declaredQueryNames = new Set(
      manifest.contributes.databases.flatMap((database) =>
        (database.queries ?? []).map((query) => query.name)
      )
    );
    if (source.tools.length + declaredQueryNames.size > AGENT_MCP_MAX_TOOLS_PER_ENDPOINT) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [...sourcePath, "tools"],
        message: `agentMcp source serves ${source.tools.length} tools beside the ${declaredQueryNames.size} database queries the manifest declares; a plugin may serve at most ${AGENT_MCP_MAX_TOOLS_PER_ENDPOINT} of the two together.`,
        params: { errorCode: "agent_mcp_source_too_many_tools" },
      });
    }
    const groupIds = new Set((endpoint.groups ?? []).map((group) => group.id));
    const names = new Set<string>();
    const serverTools = new Set<string>();
    source.tools.forEach((tool, toolIndex) => {
      const toolPath = [...sourcePath, "tools", toolIndex] as const;
      const issue = (field: string, message: string, errorCode: string) =>
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [...toolPath, field],
          message,
          params: { errorCode },
        });
      if (names.has(tool.name)) {
        issue("name", `Tool name "${tool.name}" is served twice.`, "agent_mcp_source_duplicate");
      }
      names.add(tool.name);
      if (serverTools.has(tool.serverTool)) {
        issue(
          "serverTool",
          `Server tool "${tool.serverTool}" is selected twice.`,
          "agent_mcp_source_duplicate"
        );
      }
      serverTools.add(tool.serverTool);
      if (RESERVED_AGENT_MCP_TOOL_NAMES.has(tool.name) || declaredQueryNames.has(tool.name)) {
        issue(
          "name",
          `Tool name "${tool.name}" is taken by the host's database tools on this plugin's MCP server.`,
          "agent_mcp_source_reserved_name"
        );
      }
      if (groupIds.size === 0 && tool.group !== undefined) {
        issue(
          "group",
          `Tool "${tool.name}" names group "${tool.group}", but its endpoint declares no groups.`,
          "agent_mcp_source_group_unknown"
        );
      } else if (groupIds.size > 0 && (tool.group === undefined || !groupIds.has(tool.group))) {
        issue(
          "group",
          `Tool "${tool.name}" must name one of its endpoint's groups: ${[...groupIds].join(", ")}.`,
          "agent_mcp_source_group_unknown"
        );
      }
    });
  });
}

// Plugin agent IDs are additive for new IDs only — they may never shadow
// or patch a built-in agent.
export function validateAgentIds(manifest: ParsedPluginManifest, ctx: z.RefinementCtx): void {
  const agents = manifest.contributes.agents;
  agents.forEach((agent, index) => {
    if (isBuiltInAgentId(agent.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["contributes", "agents", index, "id"],
        message: `Plugin agent id "${agent.id}" collides with a built-in agent — plugin agents must use new IDs.`,
        params: { errorCode: "agent_id_reserved" },
      });
    }
  });
}

// A declared agent executable name is the identity a plain terminal promotes
// to (#16469), so it may never be a name a built-in agent or tool already
// owns: built-ins win at runtime, and the claim would validate and then never
// fire. Two agents in one manifest declaring the same name is a typo, and at
// runtime it would cost both of them the name.
export function validateAgentExecutableNames(
  manifest: ParsedPluginManifest,
  ctx: z.RefinementCtx
): void {
  const claimedBy = new Map<string, string>();
  manifest.contributes.agents.forEach((agent, index) => {
    agent.executableNames?.forEach((name, nameIndex) => {
      const path = ["contributes", "agents", index, "executableNames", nameIndex];
      if (
        Object.hasOwn(AGENT_CLI_NAMES, name) ||
        Object.hasOwn(PROCESS_TOOL_ICON_BY_COMMAND, name)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path,
          message: `Agent executable name "${name}" belongs to a built-in agent or tool — plugin agents must claim new names.`,
          params: { errorCode: "agent_executable_name_reserved" },
        });
        return;
      }
      const owner = claimedBy.get(name);
      if (owner !== undefined && owner !== agent.id) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path,
          message: `Agent executable name "${name}" is already claimed by agent "${owner}" in this manifest.`,
          params: { errorCode: "agent_executable_name_duplicate" },
        });
        return;
      }
      claimedBy.set(name, agent.id);
    });
  });
}

// A declared bypass flag rides only a launch the person's setting turns it on
// for (#16374). The same flag in args every launch or resume carries would
// skip prompts past an "off" veto, so none of them may hold a declared option
// (with its value, when it takes one). `--approval ask` beside a declared
// `--approval never` is a different setting and stays allowed.
export function validateAgentPermissionBypass(
  manifest: ParsedPluginManifest,
  ctx: z.RefinementCtx
): void {
  manifest.contributes.agents.forEach((agent, index) => {
    if (!agent.permissionBypassArgs) return;
    const groups = optionGroups(agent.permissionBypassArgs);
    const carriers: Array<[readonly (string | number)[], readonly string[] | undefined]> = [
      [["args"], agent.args],
      [["resume", "args"], agent.resume?.args],
      [
        ["resume", "assignSessionIdArgs"],
        agent.resume?.kind === "session-id" ? agent.resume.assignSessionIdArgs : undefined,
      ],
      [
        ["resume", "resumeLatestArgs"],
        agent.resume?.kind === "session-id" ? agent.resume.resumeLatestArgs : undefined,
      ],
      [["initialPromptForm", "interactive", "args"], promptFormArgs(agent, "interactive")],
      [["initialPromptForm", "headless", "args"], promptFormArgs(agent, "headless")],
    ];
    const findCarried = (args: readonly string[]) =>
      groups.find((group) =>
        args.some((_, start) => group.every((token, offset) => args[start + offset] === token))
      );
    // Read after the agent's own args, as a launch orders them, so an option
    // left open there can't take its value from a preset (#18545).
    const ownArgs = agent.args ?? [];
    agent.presets?.forEach((preset, presetIndex) => {
      if (!preset.args || findCarried(ownArgs) !== undefined) return;
      carriers.push([
        ["presets", presetIndex, "args"],
        [...ownArgs, ...preset.args],
      ]);
    });
    for (const [field, args] of carriers) {
      if (!args) continue;
      const carried = findCarried(args);
      if (carried === undefined) continue;
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["contributes", "agents", index, ...field],
        message: `Agent "${agent.id}" carries its permission-bypass arg "${carried.join(" ")}" in ${field.join(".")}, which would skip permission prompts whatever the person chose — declare it only in permissionBypassArgs.`,
        params: { errorCode: "agent_permission_bypass_in_args" },
      });
    }
  });
}

// A launch keeps the first preset of an id and drops a fallback that names none,
// or names itself, so a duplicate or a typo would load and then quietly do
// nothing (#18545).
export function validateAgentPresets(manifest: ParsedPluginManifest, ctx: z.RefinementCtx): void {
  manifest.contributes.agents.forEach((agent, index) => {
    const ids = new Set(agent.presets?.map((preset) => preset.id));
    const seen = new Set<string>();
    agent.presets?.forEach((preset, presetIndex) => {
      const issue = (path: readonly (string | number)[], message: string, errorCode: string) =>
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["contributes", "agents", index, "presets", presetIndex, ...path],
          message,
          params: { errorCode },
        });
      if (seen.has(preset.id)) {
        issue(
          ["id"],
          `Agent "${agent.id}" declares preset "${preset.id}" more than once.`,
          "agent_preset_id_duplicate"
        );
      }
      seen.add(preset.id);
      preset.fallbacks?.forEach((fallback, fallbackIndex) => {
        const problem =
          fallback === preset.id
            ? "names itself as a fallback"
            : !ids.has(fallback)
              ? `falls back to "${fallback}", which isn't one of this agent's presets`
              : preset.fallbacks?.indexOf(fallback) !== fallbackIndex
                ? `lists the fallback "${fallback}" more than once`
                : undefined;
        if (problem === undefined) return;
        issue(
          ["fallbacks", fallbackIndex],
          `Preset "${preset.id}" of agent "${agent.id}" ${problem}.`,
          "agent_preset_fallback_invalid"
        );
      });
    });
  });
}

// The launchers the probe appends to an extensionless native path on Windows.
const APPENDED_LAUNCHER_SUFFIX = /\.(?:cmd|exe|bat|com)$/i;
// What a command can already end in and be probed as written, so nothing is added.
const COMMAND_LAUNCHER_SUFFIX = /\.(?:cmd|exe|bat|com|ps1)$/i;

// A manifest declares where its own CLI lives, so a native path can't name some
// other file (#16468). A `./` command is probed directly and never reaches
// these layers, so declaring them beside one would read as accepted and do
// nothing. A command already carrying a launcher suffix would have the package
// layers look for `acme.cmd.cmd`, so it fails here rather than as a quiet miss.
export function validateAgentDiscovery(manifest: ParsedPluginManifest, ctx: z.RefinementCtx): void {
  manifest.contributes.agents.forEach((agent, index) => {
    const { command, nativePaths, packages } = agent;
    const issue = (path: readonly (string | number)[], message: string, errorCode: string) =>
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["contributes", "agents", index, ...path],
        message,
        params: { errorCode },
      });

    if (command.startsWith("./")) {
      for (const [field, declared] of [
        ["nativePaths", nativePaths],
        ["packages", packages],
      ] as const) {
        if (declared === undefined) continue;
        issue(
          [field],
          `Agent "${agent.id}" has a bundled command, which is probed directly, so ${field} would never be read.`,
          "agent_discovery_bundled_command"
        );
      }
      return;
    }

    const hasLauncherSuffix = COMMAND_LAUNCHER_SUFFIX.test(command);
    if (packages && hasLauncherSuffix) {
      issue(
        ["packages"],
        `Agent "${agent.id}" declares packages, which need a command with no launcher suffix: write "${command.replace(COMMAND_LAUNCHER_SUFFIX, "")}", not "${command}".`,
        "agent_discovery_suffixed_command"
      );
    }

    nativePaths?.forEach((entry, pathIndex) => {
      const fileName = entry.split(/[\\/]/).at(-1) as string;
      const namesCommand =
        fileName === command ||
        (!hasLauncherSuffix && fileName.replace(APPENDED_LAUNCHER_SUFFIX, "") === command);
      if (namesCommand) return;
      issue(
        ["nativePaths", pathIndex],
        `Native path "${entry}" must end in the agent's own command "${command}"${hasLauncherSuffix ? "" : ", optionally with .cmd, .exe, .bat or .com"}.`,
        "agent_native_path_not_command"
      );
    });
  });
}

// A launch MCP format's flags join the command at spawn, after the prompt form.
// Behind a form's `--` a CLI would read them as positionals, and the agent would
// start without its tools. The env-var formats add no flags.
export function validateAgentPromptFormTerminator(
  manifest: ParsedPluginManifest,
  ctx: z.RefinementCtx
): void {
  manifest.contributes.agents.forEach((agent, index) => {
    const { initialPromptForm: form, launchMcp } = agent;
    if (!form || !launchMcp || LAUNCH_MCP_ENV_ONLY_FORMATS.has(launchMcp.format)) return;
    for (const mode of ["interactive", "headless"] as const) {
      if (!promptFormArgs(agent, mode)?.includes("--")) continue;
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["contributes", "agents", index, "initialPromptForm", mode, "args"],
        message: `Agent "${agent.id}" has "--" in its ${mode} prompt form, but launchMcp format "${launchMcp.format}" adds flags after the form, where the CLI would read them as positional arguments.`,
        params: { errorCode: "agent_prompt_form_terminator" },
      });
    }
  });
}

/** A mode's prompt-form args, or `undefined` when the agent declares no form or declines the mode. */
function promptFormArgs(
  agent: ParsedPluginManifest["contributes"]["agents"][number],
  mode: "interactive" | "headless"
): readonly string[] | undefined {
  const form = agent.initialPromptForm?.[mode];
  return form && "args" in form ? form.args : undefined;
}

/** Pairs each option with the non-option value after it, as a launch reads bypass args. */
function optionGroups(tokens: readonly string[]): string[][] {
  const groups: string[][] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] as string;
    const next = tokens[index + 1];
    if (token.startsWith("-") && next !== undefined && !next.startsWith("-")) {
      groups.push([token, next]);
      index += 1;
    } else {
      groups.push([token]);
    }
  }
  return groups;
}

// Plugin process-tool commands are additive for new commands only (#11613).
// A command already claimed by a built-in tool or by a built-in agent's CLI
// would never win at runtime — the detector merges built-ins over the plugin
// snapshot — so accepting it would register a detection that silently never
// fires. Reject at parse time, mirroring the agent-id reservation above.
// Cross-plugin collisions are deliberately NOT checked here: they resolve
// first-registered-wins at runtime, and a manifest cannot know what else is
// installed.
export function validateProcessTools(manifest: ParsedPluginManifest, ctx: z.RefinementCtx): void {
  const processTools = manifest.contributes.processTools;
  const seenProcessToolCommands = new Set<string>();
  processTools.forEach((tool, index) => {
    if (Object.hasOwn(PROCESS_TOOL_ICON_BY_COMMAND, tool.command)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["contributes", "processTools", index, "command"],
        message: `Process-tool command "${tool.command}" collides with a built-in tool — plugin process tools must use new commands.`,
        params: { errorCode: "process_tool_command_reserved" },
      });
    } else if (Object.hasOwn(AGENT_CLI_NAMES, tool.command)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["contributes", "processTools", index, "command"],
        message: `Process-tool command "${tool.command}" collides with a built-in agent CLI — plugin process tools must use new commands.`,
        params: { errorCode: "process_tool_command_reserved" },
      });
    }
    // A manifest declaring the same command twice is a typo, not a
    // precedence question — the registry's per-plugin map is last-wins, so
    // one of the two icons would silently disappear. Reject rather than
    // pick.
    if (seenProcessToolCommands.has(tool.command)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["contributes", "processTools", index, "command"],
        message: `Duplicate process-tool command "${tool.command}" in this manifest.`,
        params: { errorCode: "process_tool_command_duplicate" },
      });
    }
    seenProcessToolCommands.add(tool.command);
  });
}

// Every `${settings:<id>}` token a manifest resolves at spawn must name a
// declared setting: an MCP server's command/args/env, a plugin agent's
// command/args/env (#18449), and a recipe step's env (#18546), which follows
// the agent's rules. The MCP supervisor substitutes only declared ids
// (`SETTINGS_TEMPLATE_RE` in PluginMcpSupervisor.ts), so an unknown id there
// resolves to the empty string and silently drops the value; an agent's
// unknown id would refuse every launch with `SettingTemplateError`. Either way
// the author learns at load rather than from a user's failed launch. The scan
// matches any `${settings:...}` shape (broad inner pattern), then classifies:
// a key outside the `${SAFE_ID_PATTERN}` grammar is malformed (the
// supervisor's stricter regex would skip it, passing the literal token to
// exec); a well-formed key naming no setting is unknown. The agent scan
// matches what the agent spawn path substitutes, which leaves an escaped
// `\${settings:…}` and an empty `${settings:}` as literal text; a resume's
// args reach that same substitution. The MCP supervisor has no escape.
export function validateSettingsTokens(
  manifest: ParsedPluginManifest,
  ctx: z.RefinementCtx,
  context: ManifestValidationContext
): void {
  const { settingIds } = context;
  const tokenRe = {
    mcpServers: /\$\{settings:([^}]*)\}/g,
    agents: /(?<!\\)\$\{settings:([^}]+)\}/g,
  };
  const reportUnknownSettingsTokens = (
    text: string,
    kind: keyof typeof tokenRe,
    path: (string | number)[]
  ) => {
    for (const match of text.matchAll(tokenRe[kind])) {
      const key = match[1]!;
      if (!SAFE_ID_PATTERN.test(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path,
          message: `Malformed settings token "${match[0]}" — the setting id must match ${SAFE_ID_PATTERN.source}.`,
          params: { errorCode: "settings_token_malformed" },
        });
        continue;
      }
      if (!settingIds.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path,
          message: `Reference to undeclared setting "\${settings:${key}}" — no contributes.settings[].id matches "${key}".`,
          params: { errorCode: "settings_token_unknown" },
        });
      }
    }
  };
  const scan = (
    kind: keyof typeof tokenRe,
    index: number,
    entry: { command: string; args?: readonly string[]; env?: Readonly<Record<string, string>> }
  ) => {
    reportUnknownSettingsTokens(entry.command, kind, ["contributes", kind, index, "command"]);
    entry.args?.forEach((arg, argIndex) =>
      reportUnknownSettingsTokens(arg, kind, ["contributes", kind, index, "args", argIndex])
    );
    for (const [envKey, envValue] of Object.entries(entry.env ?? {})) {
      reportUnknownSettingsTokens(envValue, kind, ["contributes", kind, index, "env", envKey]);
    }
  };
  manifest.contributes.mcpServers.forEach((server, index) => scan("mcpServers", index, server));
  manifest.contributes.agents.forEach((agent, index) => {
    scan("agents", index, agent);
    const resume = agent.resume;
    if (!resume) return;
    const resumeArgs: [string, readonly string[] | undefined][] = [
      ["args", resume.args],
      ["resumeLatestArgs", resume.kind === "session-id" ? resume.resumeLatestArgs : undefined],
    ];
    for (const [field, args] of resumeArgs) {
      args?.forEach((arg, argIndex) =>
        reportUnknownSettingsTokens(arg, "agents", [
          "contributes",
          "agents",
          index,
          "resume",
          field,
          argIndex,
        ])
      );
    }
  });
  manifest.contributes.recipes.forEach((recipe, recipeIndex) => {
    recipe.terminals.forEach((step, stepIndex) => {
      for (const [name, value] of Object.entries(step.env ?? {})) {
        reportUnknownSettingsTokens(value, "agents", [
          "contributes",
          "recipes",
          recipeIndex,
          "terminals",
          stepIndex,
          "env",
          name,
        ]);
      }
    });
  });
}
