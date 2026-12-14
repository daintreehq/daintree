import type { ActionRegistry } from "../actionTypes";
import {
  HostBringBackArgsSchema,
  HostBringBackResultSchema,
  HostCallArgsSchema,
  HostCallResultSchema,
  HostEnsureProjectArgsSchema,
  HostEnsureProjectResultSchema,
  HostListArgsSchema,
  HostListResultSchema,
  HostReviewTrashArgsSchema,
  HostReviewTrashResultSchema,
  HostSettingsArgsSchema,
  HostSettingsResultSchema,
  HostSshHostKeysArgsSchema,
  HostSshHostKeysResultSchema,
  HostStartAgentSignInArgsSchema,
  HostStartAgentSignInResultSchema,
  HostStatusArgsSchema,
  HostStatusResultSchema,
  HostWatchArgsSchema,
  HostWatchResultSchema,
} from "@shared/types/hostControl";

function mainProcessOnly(id: string): () => Promise<never> {
  return async () => {
    throw new Error(
      `${id} must be invoked through the MCP main-process path, not renderer dispatch.`
    );
  };
}

/**
 * A Shell's assistants' reach into its hosts (#13493), registered here for
 * manifest metadata only — schema, description, tier and audit. Execution
 * lives in the MCP CallTool handler
 * (electron/services/mcp-server/sessionServer.ts): any assistant running in
 * one of this machine's own views may call them (#13468), and they reach
 * hosts over the link from main, and this machine's other projects in
 * process under its own id, `local` (#14024). Delegating to a host's assistant is agent
 * messaging run through `host.call` (#13496), and a host's own named settings
 * are read and changed through `host.settings` (#14167), `host.watch`
 * wakes an assistant once a host's link or capacity is seen to change (#14463),
 * `host.bringBack` tries to bring back a host whose link is down (#16170), and
 * `host.status` reads agents' status and screens across projects and hosts in
 * one call (#16191), and `host.startAgentSignIn` opens an agent CLI's own
 * sign-in on a host for the person to finish (#18197), and `host.sshHostKeys`
 * reads a connected host's SSH host keys over the link (#18258). `run()` throws if the
 * renderer ever invokes it directly.
 */
export function registerHostControlActions(actions: ActionRegistry): void {
  actions.set("host.list", () => ({
    id: "host.list",
    title: "List hosts",
    description:
      "List the hosts this assistant reaches, this machine first as local, as observed: link flags, build, installed CLIs, load sample, agent counts and a page of each connected host's projects, which calls name. Null means unmeasured.",
    category: "help",
    kind: "query",
    danger: "safe",
    denyPluginDispatch: true,
    scope: "renderer",
    keywords: ["host", "remote", "assistant", "control", "load"],
    palette: { mode: "hidden" },
    argsSchema: HostListArgsSchema,
    resultSchema: HostListResultSchema,
    mcpOutputSchema: true,
    mcpAnnotations: {
      readOnlyHint: true,
      idempotentHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    run: mainProcessOnly("host.list"),
  }));

  actions.set("host.call", () => ({
    id: "host.call",
    title: "Run a tool on a host",
    description:
      "Run a host's own Daintree tool in one of its projects (local reaches another project here) and get its result, such as starting its assistant. Changes are refused while another machine drives that project. ambiguous: resend under its callId, which never runs twice.",
    category: "help",
    kind: "command",
    danger: "safe",
    denyPluginDispatch: true,
    scope: "renderer",
    keywords: ["host", "remote", "call", "tool", "relay", "control"],
    palette: { mode: "hidden" },
    argsSchema: HostCallArgsSchema,
    resultSchema: HostCallResultSchema,
    mcpOutputSchema: true,
    mcpAnnotations: {
      readOnlyHint: false,
      // A resend under its callId is; a new call runs again.
      idempotentHint: false,
      destructiveHint: false,
      openWorldHint: true,
    },
    run: mainProcessOnly("host.call"),
  }));

  actions.set("host.ensureProject", () => ({
    id: "host.ensureProject",
    title: "Bring this project to a host",
    description:
      "Make sure this project is on a host: its copy found, else cloned there, plus the branch's worktree when asked. Returns the host's projectId to run its tools in. Never pushes, opens a window or runs setup; choices for the person come back as questions. working: call again the same way.",
    category: "help",
    kind: "command",
    danger: "safe",
    denyPluginDispatch: true,
    scope: "renderer",
    keywords: ["host", "remote", "clone", "project", "worktree", "bring"],
    palette: { mode: "hidden" },
    argsSchema: HostEnsureProjectArgsSchema,
    resultSchema: HostEnsureProjectResultSchema,
    mcpOutputSchema: true,
    mcpAnnotations: {
      readOnlyHint: false,
      // A repeat finds what the first made.
      idempotentHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    run: mainProcessOnly("host.ensureProject"),
  }));

  actions.set("host.settings", () => ({
    id: "host.settings",
    title: "Change a host's settings",
    description:
      "Read or change named settings on hosts, such as turning Canopy on across several. preview returns a ticket and changes nothing; apply asks the person to approve exactly that preview, then writes it. Never this machine's own settings.",
    category: "help",
    kind: "command",
    danger: "safe",
    denyPluginDispatch: true,
    scope: "renderer",
    keywords: ["host", "remote", "settings", "canopy", "enable", "configure"],
    palette: { mode: "hidden" },
    argsSchema: HostSettingsArgsSchema,
    resultSchema: HostSettingsResultSchema,
    mcpOutputSchema: true,
    mcpAnnotations: {
      readOnlyHint: false,
      // A repeated preview makes a new ticket and can retire an older one.
      idempotentHint: false,
      destructiveHint: false,
      openWorldHint: true,
    },
    run: mainProcessOnly("host.settings"),
  }));

  actions.set("host.watch", () => ({
    id: "host.watch",
    title: "Watch a host",
    description:
      "One notice when a host's link or a fresh load sample meets your condition, an agent here or on a host starts to wait, or a plugin notifies an assistant, so you can end your turn. It only observes: never dials, holds or acts. Watches expire.",
    category: "help",
    kind: "command",
    danger: "safe",
    denyPluginDispatch: true,
    scope: "renderer",
    keywords: [
      "host",
      "remote",
      "watch",
      "notify",
      "reconnect",
      "capacity",
      "wake",
      "agents",
      "waiting",
      "approval",
      "plugin",
    ],
    palette: { mode: "hidden" },
    argsSchema: HostWatchArgsSchema,
    resultSchema: HostWatchResultSchema,
    mcpOutputSchema: true,
    mcpAnnotations: {
      readOnlyHint: false,
      // A repeat finds a watch still armed, but arms anew once that one has ended.
      idempotentHint: false,
      destructiveHint: false,
      openWorldHint: true,
    },
    run: mainProcessOnly("host.watch"),
  }));

  actions.set("host.bringBack", () => ({
    id: "host.bringBack",
    title: "Bring back a host",
    description:
      "Bring back a host whose link is down: wake it if set up here or start its asleep cloud machine, then start Daintree if Host mode is on. Up to 2 min; repeat calls join. Says what it saw.",
    category: "help",
    kind: "command",
    danger: "safe",
    denyPluginDispatch: true,
    scope: "renderer",
    keywords: ["host", "remote", "wake", "start", "reconnect", "asleep"],
    palette: { mode: "hidden" },
    argsSchema: HostBringBackArgsSchema,
    resultSchema: HostBringBackResultSchema,
    mcpOutputSchema: true,
    mcpAnnotations: {
      readOnlyHint: false,
      // A repeat joins the attempt under way, or finds the host back.
      idempotentHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    run: mainProcessOnly("host.bringBack"),
  }));

  actions.set("host.status", () => ({
    id: "host.status",
    title: "Read agents' status across hosts",
    description:
      "Read agents' status in many projects on many hosts in one call, as each project's own status read answers it: states, handbacks and, with includeOutput, screen tails, redacted. Read it before prompting, keying or interrupting an agent, or answering about running work. Never fails whole.",
    category: "help",
    kind: "query",
    danger: "safe",
    denyPluginDispatch: true,
    scope: "renderer",
    keywords: ["host", "remote", "status", "screen", "agent", "state", "waiting"],
    palette: { mode: "hidden" },
    argsSchema: HostStatusArgsSchema,
    resultSchema: HostStatusResultSchema,
    mcpOutputSchema: true,
    mcpAnnotations: {
      readOnlyHint: true,
      idempotentHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    run: mainProcessOnly("host.status"),
  }));

  actions.set("host.startAgentSignIn", () => ({
    id: "host.startAgentSignIn",
    title: "Sign in to a host's agent CLI",
    description:
      "Open a host agent CLI's sign-in in a terminal in the window showing you. Only the person can type in, read or finish it. ok means it opened, not that it worked.",
    category: "help",
    kind: "command",
    danger: "safe",
    denyPluginDispatch: true,
    scope: "renderer",
    keywords: ["host", "cli", "sign in", "login", "auth"],
    palette: { mode: "hidden" },
    argsSchema: HostStartAgentSignInArgsSchema,
    resultSchema: HostStartAgentSignInResultSchema,
    mcpOutputSchema: true,
    mcpAnnotations: {
      readOnlyHint: false,
      // Each call opens a sign-in of its own while none is open in that window.
      idempotentHint: false,
      destructiveHint: false,
      openWorldHint: true,
    },
    run: mainProcessOnly("host.startAgentSignIn"),
  }));

  actions.set("host.reviewTrash", () => ({
    id: "host.reviewTrash",
    title: "Hand runs to the person's Trash review",
    description:
      "Show the person these runs in Canopy's Trash review, none ticked, each with a link to its terminal. They decide what goes; you close nothing. ok means Canopy took it, never what is listed or trashed.",
    category: "help",
    kind: "command",
    danger: "safe",
    denyPluginDispatch: true,
    scope: "renderer",
    keywords: ["host", "canopy", "trash", "close", "clean up", "review"],
    palette: { mode: "hidden" },
    argsSchema: HostReviewTrashArgsSchema,
    resultSchema: HostReviewTrashResultSchema,
    mcpOutputSchema: true,
    mcpAnnotations: {
      readOnlyHint: false,
      // A second call replaces a review nobody has opened yet.
      idempotentHint: false,
      destructiveHint: false,
      openWorldHint: false,
    },
    run: mainProcessOnly("host.reviewTrash"),
  }));

  actions.set("host.sshHostKeys", () => ({
    id: "host.sshHostKeys",
    title: "Read a host's SSH host keys",
    description:
      "A connected host's SSH host public keys by sshd listener, read there over its link, never by scanning. Says what that link's trust rests on and marks the key Daintree pins.",
    category: "help",
    kind: "query",
    danger: "safe",
    denyPluginDispatch: true,
    scope: "renderer",
    keywords: ["host", "ssh", "host key", "fingerprint", "known_hosts", "pin"],
    palette: { mode: "hidden" },
    argsSchema: HostSshHostKeysArgsSchema,
    resultSchema: HostSshHostKeysResultSchema,
    mcpOutputSchema: true,
    mcpAnnotations: {
      readOnlyHint: true,
      idempotentHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    run: mainProcessOnly("host.sshHostKeys"),
  }));
}
