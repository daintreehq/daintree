import type { HelpAssistantTier } from "../types/ipc/maps.js";
import type { BuiltInActionId } from "../types/actions.js";

export const ACTIONS_LIST_TOOL = "actions.list";

/**
 * The two in-app tool sets, smallest first. Every help session and every agent
 * pane with Daintree MCP enabled runs at one of them.
 */
export const HELP_ASSISTANT_TIERS = [
  "core",
  "full",
] as const satisfies readonly HelpAssistantTier[];

export const DEFAULT_HELP_ASSISTANT_TIER: HelpAssistantTier = "core";

/**
 * Map a stored tier onto the current pair. Settings written before the
 * core/full split carry the old three-rung ladder; `workbench` and `action`
 * read as `core` and `system` as `full`, so nothing on disk has to be
 * rewritten. Anything unrecognised is `null`.
 */
export function normalizeHelpAssistantTier(value: unknown): HelpAssistantTier | null {
  switch (value) {
    case "core":
    case "full":
      return value;
    case "workbench":
    case "action":
      return "core";
    case "system":
      return "full";
    default:
      return null;
  }
}

/**
 * The orchestration surface: create worktrees, launch agents, prompt them,
 * read and wait on them, move and close them, and read the issues and pull
 * requests that work comes from and lands in. It is the default because it
 * covers what the Daintree assistant and its runbooks actually call — terminal
 * reads, sends and launches are nearly all real traffic — and every tool here
 * is re-sent to the model on each turn, so what is not needed for that loop
 * belongs in `full`.
 */
export const CORE_TIER_TOOLS = [
  "actions.getContext",
  "actions.search",
  "actions.getSchema",
  // Reports the caller's own tool surface as data (#11549) — a read of what
  // `tools/list` already told this session, so it grants nothing.
  "mcp.surface",
  // Workspace ids are minted by Daintree and cannot be reconstructed from
  // outside it (#12307). Identity only.
  "workspace.list",

  "worktree.list",
  // Daintree's own creator: copies project config, initializes submodules and
  // runs setup. A recipe is optional.
  "worktree.createWithRecipe",
  // A caller that can see setup `running` must be able to wait for it.
  "worktree.waitUntilReady",
  // Waits on the PR Daintree already detects, so a queue can start the next
  // agent once this one has opened its PR without polling the forge (#12717).
  "worktree.waitForPullRequest",
  // Reaches any eligible worktree in the project, not only ones this help
  // session made, so cleanup survives a restart or a new help session
  // (#13135). Swapped for `worktree.deleteOwned` outside the assistant.
  // `danger: "confirm"`: it asks unless the user has skipped confirmations,
  // and the main worktree, the submodule guard and the typed-name gate for a
  // D3 force (#12115) refuse under any grant.
  "worktree.delete",
  // What every other session gets in the unscoped delete's place: it deletes
  // a worktree the calling session created and refuses everything else
  // (#11909).
  "worktree.deleteOwned",
  // The owned delete with its checks run first, in one call (#15737): clean
  // and pushed, no one else's process there, this session's panes closed and
  // their processes gone. Owned for every origin, like the delete it ends in.
  "worktree.retireOwned",
  // `worktree.createWithRecipe` takes a recipe id, and nothing else says what
  // the ids are.
  "recipe.list",

  // Choosing what to work on, triaging it and confirming an agent's PR landed
  // green are the orchestration loop, not extras (#15399). Reads only: forge
  // writes are on no tier, and an agent has its own forge CLI for those.
  "forge.listIssues",
  "forge.getIssue",
  // `forge.getIssue` reports only how many comments exist; triage needs the thread.
  "forge.listIssueComments",
  "forge.listPRs",
  "forge.getPR",
  // Several agents' PRs in one call, with a failed lookup kept apart from a
  // missing PR.
  "forge.getPRs",
  "forge.getCIStatus",
  // Which check failed, once the roll-up shows trouble.
  "forge.getChecks",

  "agent.launch",
  // One prompt to every named agent in one call, each run as `agent.launch`.
  "agent.launchMany",
  // A new worktree and its agent in one call, run as its create, setup wait
  // and launch; core because `worktree.waitUntilReady` is (#15738).
  "agent.launchInNewWorktree",
  // `agent.launch` accepts user- and plugin-contributed agent ids; only Daintree
  // knows the effective registry and live launchability.
  "agent.listAvailable",
  // Preset ids are generated, merged from settings, `.daintree/presets/` and
  // CCR discovery; without this the launch argument is undiscoverable (#11859).
  "agent.listPresets",
  // The user's own presets, written as Settings writes them (#16047). Each is
  // `danger: "confirm"` with the exact change previewed, so the person approves
  // it here; repository, CCR and built-in presets stay read-only.
  "agent.createPreset",
  "agent.updatePreset",
  "agent.deletePreset",
  // Account ids are minted when an account is added, so `agent.launch`'s
  // `accountId` was an argument an agent could only guess (#17079). Identity
  // only: an account's folder holds its login and names the user's home.
  "agent.listAccounts",
  // Model ids come from each CLI's own catalog and change with its releases, so
  // a model the user names ("use Sol") is resolved here rather than from a slug
  // the prompt would have to carry (#13437).
  "agent.listModels",
  // Bringing agents back after a restart is part of the loop (#16764): the
  // history is a read, and the reopen launches into a pane the caller owns,
  // the reach `agent.launch` already has. `agentSessionHistory.resume` stays
  // in `full`, since the pane it opens is never the caller's.
  "agentSessionHistory.list",
  // Run in main so it needs no view (#16341).
  "agent.resumeOwned",

  "terminal.list",
  "terminal.getStatus",
  "terminal.getOutput",
  // What an agent this session launched last said (#12479). Scoped to panels
  // the session created — or, for the assistant, to any panel in the project
  // its view shows, the panes its unscoped input already reaches (#12883).
  "terminal.readLastMessageOwned",
  // Reaches any panel, so sessions that are not Daintree's own assistant get
  // `terminal.sendCommandOwned` in its place — see `OWNED_TWIN_TOOLS`.
  "terminal.sendCommand",
  // A message per terminal in one call; each item runs as the send (owned
  // for a pane), so it reaches exactly what the single call would.
  "terminal.sendCommandMany",
  "terminal.waitUntilIdle",
  "terminal.waitUntilIdleBatch",
  // The asynchronous twin of the waits: returns at once, and types one line
  // into the caller's own prompt when the terminal stops working. The send
  // tools' `notify` flag does the same for the prompt they carry.
  "terminal.notifyWhenIdle",
  // Withdraws a message held for a busy worker (#16187). Only the global
  // Assistant's relayed sessions ever hold one; for any other it finds none.
  "terminal.cancelQueuedSend",
  // Stop a turn without losing the conversation (#12338).
  "terminal.interruptOwned",
  // Answers a CLI's own dialog (trust, permission, a selection) that a
  // submitted prompt cannot: a send types text and Enter, which picks whatever
  // is highlighted. Swapped for `terminal.sendKeysOwned` outside the assistant.
  "terminal.sendKeys",
  // Swapped for `terminal.closeOwned` outside the assistant, like the send.
  "terminal.close",
  // Several closes in one call, each run as the close above (owned for a pane).
  "terminal.closeMany",
  // Waits for the processes of panels this session closed to exit, and can end
  // their trash grace early (#15728). Only what this session closed, so it
  // needs no owned twin.
  "terminal.waitForExit",
  // Moves a pane this session launched to another preset of its agent, after
  // the user confirms (#14369). Owned for every origin: the unscoped
  // `terminal.restartOnPreset` is on no tier.
  "terminal.restartOnPresetOwned",
  // The same move to another of its agent's accounts (#17079). Owned for every
  // origin: the unscoped `terminal.restartOnAccount` is on no tier.
  "terminal.restartOnAccountOwned",
  // Applies a Claude Code update a pane this session launched installed, by
  // typing `/restart` once at its empty prompt after the user approves (#17908).
  "terminal.applyClaudeUpdateOwned",
  "terminal.moveToWorktree",
  // Brings a panel this session created into view (#12315).
  "terminal.revealOwned",
  // Parks or brings back a panel this session created, without moving the
  // user (#13662). Owned for every origin, so it has no unscoped twin.
  "terminal.placeOwned",
  // Keeps a finished worker this session launched from resuming on restart
  // (#18178). Owned for every origin: the plugin form is on no tier.
  "terminal.setHoldOnRestartOwned",
  "terminal.rename",
  // Read-only. How much usage is left lives only in each CLI's own view, and
  // the command that opens it is only typed after this confirms it exists.
  "slashCommands.list",
  // Runs any command the assistant names, in a project root or worktree: the
  // shell a hub lacks on a host it reaches over a relay (#13495), which the
  // runbooks verify and sync with. Here rather than in `full` because this
  // tier already reaches a shell — `terminal.sendCommand` locally, any
  // launched agent on a host — so leaving it out only cost the audit and the
  // exit code. Reserved to the assistant below, and off the external list.
  "project.runCommand",

  "help.displayImage",
  // One assistant finding and starting another (#13496), and this machine's
  // Codex quota. Offered only to an assistant caller: this machine's own, or
  // another machine's through its Shell's `host.call`.
  "assistant.list",
  "assistant.resume",
  "assistant.forget",
  "assistant.keepPreference",
  "assistant.start",
  "agent.readQuota",
  // This Shell's hosts, and their own tools run there for this machine's
  // assistant (#13493). Offered from every such session's start, hosts or
  // not; each wrapped tool keeps the host's own gates, and the person's
  // per-host switch decides what it reaches.
  "host.list",
  "host.call",
  // Bringing this machine's project to one of those hosts, with no window (#14140).
  "host.ensureProject",
  // A host's own named settings, each change approved by the person here (#14167).
  "host.settings",
  // One notice when a host's link or capacity is first seen meeting a
  // condition (#14463): passive, and it acts on nothing when it fires.
  "host.watch",
  // Waking a host whose link is down and starting Daintree there where its
  // Host mode is on (#16170): never its settings.
  "host.bringBack",
  // `terminal.getStatus` across projects and hosts in one answer (#16191): a
  // read, at the tier `terminal.getStatus` itself is.
  "host.status",
  // An agent CLI's own sign-in on a host, opened in the window showing the
  // assistant for the person to finish (#18197): it types and reads nothing there.
  "host.startAgentSignIn",
  // A connected host's SSH host public keys, read on the host over the link
  // with the trust that link rests on (#18258): a read.
  "host.sshHostKeys",
  // A named set of runs handed to the person's own Trash review in Canopy,
  // nothing ticked (#18494): the person closes them. Global Assistant only.
  "host.reviewTrash",
  // Logs meant for someone else go through the review the user trims and saves
  // themselves, not an archive the assistant builds from the raw log folder
  // (#12882). Reserved to the assistant below; off the external list.
  "diagnostics.openReview",
  // This project's own links (#17091): the staging, production and dashboard
  // addresses the assistant knows from the repo. Adding one opens nothing and
  // moves no view, and the assistant can change only the links it added.
  // Reserved to the assistant below: worker panes read untrusted repo content
  // with nobody watching.
  "project.links.list",
  "project.links.add",
  "project.links.update",
  "project.links.remove",
] as const satisfies readonly BuiltInActionId[];

/**
 * Added on top of `core`. Everything an orchestrator reaches for less often —
 * recipes and workflows, project checks, git activity, context bundles,
 * diagnostics, worktree resources, the plugin-authoring loop.
 *
 * Deliberately absent from both sets, and so from MCP entirely: git writes and
 * most git reads, forge writes and browser openers, file reads, UI navigation
 * and layout, theme and settings writes, session bookmarks, the recipe editor,
 * fleet arming, and bulk kills. An agent has its own shell and forge CLI for
 * repository work, and the rest is the user's to drive from the UI.
 * `agentSettings.get` is out too: its result carries launch flags and preset
 * payloads that can hold credentials.
 */
export const FULL_TIER_ADDONS = [
  ACTIONS_LIST_TOOL,
  "canopy.openWindow",
  "worktree.getCurrent",
  "worktree.setActive",
  "worktree.reviewReadiness",
  "worktree.resource.status",
  "worktree.resource.provision",
  "worktree.resource.pause",
  "worktree.resource.resume",
  // The teardown command is project-defined and may destroy a remote resource,
  // so it keeps `danger: "confirm"`. The deletes run it implicitly too.
  "worktree.resource.teardown",
  // The one piece of sidebar organisation an agent is offered (#13408): an
  // orchestrator can mark the worktree it is steering the user towards. A
  // per-project label the user sees and clears from the card menu, nothing more.
  "worktree.setLabelColor",
  // Its companion (#13409): naming the worktree on its card, same scope.
  "worktree.setCustomTitle",

  // Resume spawns a pane; the record owns its launch directory (#11908).
  "agentSessionHistory.resume",
  // Adding accounts makes credential folders and changes what later launches
  // sign in as (#17079). Every call asks, with a row per account naming its
  // folder for the person to untick, and no grant or Never ask stands in.
  "agent.addAccount",

  "terminal.new",
  "terminal.inject",
  "terminal.kill",
  "terminal.restart",
  // A held pane's way out in place (#15270), so an orchestrator that finds one
  // never launches a replacement beside it.
  "terminal.startHeld",
  "terminal.closeAll",
  // Orchestrator-owned metadata about a panel (#12340). Bounded, invisible in
  // the UI, and confers no ownership.
  "terminal.setClientMetadata",

  "recipe.run",
  "workflow.startWorkOnIssue",
  "workflow.prepBranchForReview",
  "project.detectRunners",
  // Runs a project-declared command as a real child process.
  "project.runCheck",

  "git.getProjectPulse",

  "copyTree.generate",
  "copyTree.injectToTerminal",
  // Puts a file on the clipboard with the project's own CopyTree policy, the
  // same way on every platform (#11722). Its blast radius is a clipboard
  // overwrite, which `actionRiskBand` bands `destructive-local`.
  "copyTree.generateAndCopyFile",

  "skills.search",
  "skills.load",
  // Read-only snapshot of the user's fleet broadcast run (#10930). Dispatching
  // a broadcast stays off MCP.
  "fleet.getRunStatus",

  "browser.getConsoleMessages",
  "devPreview.reloadPreview",
  "devPreview.restart",
  "errors.recent",
  "notifications.recent",

  // The plugin-authoring loop (#12214, #12611, #13384): two reads, a project
  // reload, a single-view remount that stages the user's confirm on unsaved
  // work, and a capture of one panel as it renders.
  "plugin.validate",
  "plugin.diagnostics",
  "plugin.reloadProject",
  "plugin.reloadPanel",
  "plugin.capturePanel",

  // Remote Hosts (#11158): which machine a window runs on, and taking its
  // project to another host through the switch dialog. Both change what the
  // person at this screen is looking at, so only a `full` session asks; a host
  // switch is confirm-gated for any agent, and every push or clone in the
  // switch dialog is confirmed there. Registered only where Remote Hosts is.
  "host.switch",
  "project.openOnHost",
] as const satisfies readonly BuiltInActionId[];

/**
 * Tools that act on any panel or worktree a listing returns, paired with the
 * form scoped to what the calling session created (#11909, #12407).
 *
 * The tool sets name the unscoped id. Daintree's own assistant keeps it — it
 * runs pinned to the window the user is watching, and prompting agents the
 * user launched is most of what it is asked to do. Every other session gets
 * the owned form in its place: an agent pane's own bearer, whose origin is
 * `external`, could otherwise type into or close a neighbouring shell, and an
 * agent running in a read-only sandbox would then be running commands as the
 * user. That is not a sandbox — a session holding `terminal.new` can still open
 * a shell — but it stops the authority reaching panels the session did not
 * open.
 */
export const OWNED_TWIN_TOOLS = {
  "terminal.sendCommand": "terminal.sendCommandOwned",
  "terminal.inject": "terminal.injectOwned",
  "terminal.close": "terminal.closeOwned",
  "terminal.sendKeys": "terminal.sendKeysOwned",
  "worktree.delete": "worktree.deleteOwned",
} as const satisfies Partial<Record<BuiltInActionId, BuiltInActionId>>;

/**
 * Unscoped tools with no owned form, reserved for Daintree's own assistant
 * surface — `help` sessions — for the reason above.
 * Withheld from every other session at discovery and at dispatch.
 */
export const RENDERER_OWNED_ORIGIN_ONLY_TOOLS = [
  "copyTree.injectToTerminal",
  "terminal.kill",
  "terminal.restart",
  "terminal.startHeld",
  "terminal.closeAll",
  // Opens a dialog in the window the user is watching, which only the
  // assistant pinned to that window should do.
  "diagnostics.openReview",
  // Assistants are an assistant's to find and start, never a pane's (#13496);
  // a relayed assistant is admitted to them by its own rule.
  "assistant.list",
  "assistant.resume",
  "assistant.forget",
  "assistant.keepPreference",
  "assistant.start",
  "agent.readQuota",
  // So is the Shell's reach into its hosts (#13493).
  "host.list",
  "host.call",
  "host.ensureProject",
  "host.settings",
  "host.watch",
  "host.bringBack",
  "host.status",
  "host.startAgentSignIn",
  "host.sshHostKeys",
  "host.reviewTrash",
  // A shell command is the assistant's to run, never a worker pane's (#13495).
  "project.runCommand",
  // A project's own links are the assistant's to keep (#17091).
  "project.links.list",
  "project.links.add",
  "project.links.update",
  "project.links.remove",
] as const satisfies readonly BuiltInActionId[];

/**
 * The surface a session whose origin is not renderer-owned is admitted
 * against: each unscoped tool swapped for its owned twin, and the reserved
 * tools removed. Order-preserving and duplicate-free, so core — which carries
 * both `worktree.delete` and `worktree.deleteOwned` — collapses to one.
 */
export function toNonRendererOwnedTools(ids: readonly string[]): string[] {
  const reserved = new Set<string>(RENDERER_OWNED_ORIGIN_ONLY_TOOLS);
  const twins: Readonly<Record<string, string>> = OWNED_TWIN_TOOLS;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (reserved.has(id)) continue;
    const mapped = twins[id] ?? id;
    if (seen.has(mapped)) continue;
    seen.add(mapped);
    out.push(mapped);
  }
  return out;
}

/**
 * Tools added at each tier on top of the previous one. Useful for the
 * blast-radius preview UI which shows the incremental capability change.
 */
export const HELP_TIER_INCREMENTAL: Record<HelpAssistantTier, readonly string[]> = {
  core: CORE_TIER_TOOLS,
  full: FULL_TIER_ADDONS,
};

/**
 * Cumulative static allow-list per tier, as Daintree's own assistant sees it —
 * every tool that tier permits before a live grant widens the session.
 */
export const HELP_TIER_CUMULATIVE: Record<HelpAssistantTier, readonly string[]> = {
  core: CORE_TIER_TOOLS,
  full: [...CORE_TIER_TOOLS, ...FULL_TIER_ADDONS],
};

/**
 * Tools whose blast radius is high enough that the UI pins them at the top of a
 * tier's preview so users don't miss them in a long list.
 *
 * Operational risk, not minimum tier. The preview intersects this list with the
 * tier being previewed, so the same tool is called out wherever it first
 * becomes reachable. The first four run project-defined teardown — arbitrary
 * commands from `.daintree/config.json`, and resource teardown that can destroy
 * a remote devbox. The three delete variants then remove the tree as well. The
 * last runs whatever command the assistant chooses.
 */
export const HIGH_BLAST_RADIUS_TOOLS: readonly string[] = [
  "worktree.delete",
  "worktree.deleteOwned",
  "worktree.retireOwned",
  "worktree.resource.teardown",
  "project.runCommand",
];
