import type { ActionRegistry } from "../actionTypes";
import {
  AgentReadQuotaArgsSchema,
  AgentReadQuotaResultSchema,
  AssistantForgetArgsSchema,
  AssistantForgetResultSchema,
  AssistantKeepPreferenceArgsSchema,
  AssistantKeepPreferenceResultSchema,
  AssistantListArgsSchema,
  AssistantListResultSchema,
  AssistantResumeArgsSchema,
  AssistantStartArgsSchema,
  AssistantStartResultSchema,
} from "@shared/types/assistantControl";

function mainProcessOnly(id: string): () => Promise<never> {
  return async () => {
    throw new Error(
      `${id} must be invoked through the MCP main-process path, not renderer dispatch.`
    );
  };
}

/**
 * One assistant finding, starting and resuming another (#13496, #16763), and
 * this machine's quota, registered here for manifest metadata only — schema, description,
 * tier and audit. Execution lives in the MCP CallTool handler
 * (electron/services/mcp-server/sessionServer.ts), for an assistant caller
 * alone: this machine's own, or another machine's through its Shell's
 * `host.call`. Never a worker pane, a plugin or an api-key client.
 * `run()` throws if the renderer ever invokes it directly.
 */
export function registerAssistantControlActions(actions: ActionRegistry): void {
  actions.set("assistant.list", () => ({
    id: "assistant.list",
    title: "List assistants",
    description:
      "List this project's other Assistants, vacant slots and the global one; self is you. Message one by terminalId with its generation.",
    category: "help",
    kind: "query",
    danger: "safe",
    denyPluginDispatch: true,
    scope: "renderer",
    keywords: ["assistant", "delegate", "lane", "host"],
    palette: { mode: "hidden" },
    argsSchema: AssistantListArgsSchema,
    resultSchema: AssistantListResultSchema,
    mcpOutputSchema: true,
    mcpAnnotations: {
      readOnlyHint: true,
      idempotentHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    run: mainProcessOnly("assistant.list"),
  }));

  actions.set("assistant.start", () => ({
    id: "assistant.start",
    title: "Open another assistant",
    description:
      "Open another Daintree Assistant in this project with no window, in a vacant slot, and return it as the assistant listing does. Not ready still means it runs; don't open another.",
    category: "help",
    kind: "command",
    danger: "safe",
    denyPluginDispatch: true,
    scope: "renderer",
    keywords: ["assistant", "delegate", "host"],
    palette: { mode: "hidden" },
    argsSchema: AssistantStartArgsSchema,
    resultSchema: AssistantStartResultSchema,
    mcpOutputSchema: true,
    mcpAnnotations: {
      readOnlyHint: false,
      idempotentHint: false,
      destructiveHint: false,
      openWorldHint: false,
    },
    run: mainProcessOnly("assistant.start"),
  }));

  actions.set("assistant.resume", () => ({
    id: "assistant.resume",
    title: "Resume a kept assistant",
    description:
      "Reopen the conversation a stopped Daintree Assistant slot keeps, in that slot with no window, returned as the assistant listing shows it. Refused, never started fresh, when it can't be. Not ready still means it runs.",
    category: "help",
    kind: "command",
    danger: "safe",
    denyPluginDispatch: true,
    scope: "renderer",
    keywords: ["assistant", "resume", "kept", "lane", "host"],
    palette: { mode: "hidden" },
    argsSchema: AssistantResumeArgsSchema,
    resultSchema: AssistantStartResultSchema,
    mcpOutputSchema: true,
    mcpAnnotations: {
      readOnlyHint: false,
      idempotentHint: false,
      destructiveHint: false,
      openWorldHint: false,
    },
    run: mainProcessOnly("assistant.resume"),
  }));

  actions.set("assistant.forget", () => ({
    id: "assistant.forget",
    title: "Forget a kept assistant conversation",
    description:
      "Forget a stopped Assistant slot's kept conversation once the person confirms, freeing the slot. The agent keeps its transcript.",
    category: "help",
    kind: "command",
    danger: "confirm",
    dangerRationale:
      "Daintree stops keeping the slot's conversation, so the slot can no longer resume it; the agent's own transcript is untouched.",
    denyPluginDispatch: true,
    scope: "renderer",
    keywords: ["assistant", "forget", "discard", "kept", "lane", "slot"],
    palette: { mode: "hidden" },
    argsSchema: AssistantForgetArgsSchema,
    resultSchema: AssistantForgetResultSchema,
    mcpOutputSchema: true,
    mcpAnnotations: {
      readOnlyHint: false,
      idempotentHint: false,
      destructiveHint: true,
      openWorldHint: false,
    },
    run: mainProcessOnly("assistant.forget"),
  }));

  actions.set("assistant.keepPreference", () => ({
    id: "assistant.keepPreference",
    title: "Keep a preference",
    description:
      "Keep a standing preference the user asked you to remember, for every later session of this Assistant on any agent. Background context only: it grants no permission. Say in your reply what you kept.",
    category: "help",
    kind: "command",
    danger: "safe",
    denyPluginDispatch: true,
    scope: "renderer",
    keywords: ["assistant", "remember", "preference", "memory", "keep"],
    palette: { mode: "hidden" },
    argsSchema: AssistantKeepPreferenceArgsSchema,
    resultSchema: AssistantKeepPreferenceResultSchema,
    mcpOutputSchema: true,
    mcpAnnotations: {
      readOnlyHint: false,
      idempotentHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    run: mainProcessOnly("assistant.keepPreference"),
  }));

  actions.set("agent.readQuota", () => ({
    id: "agent.readQuota",
    title: "Read agent quota",
    description:
      "Read this machine's Codex quota as Codex reports it, and the last Claude Code usage-limit message per limit its terminals showed (not a live reading).",
    category: "agent",
    kind: "query",
    danger: "safe",
    denyPluginDispatch: true,
    scope: "renderer",
    keywords: ["codex", "claude", "quota", "usage", "limit"],
    palette: { mode: "hidden" },
    argsSchema: AgentReadQuotaArgsSchema,
    resultSchema: AgentReadQuotaResultSchema,
    mcpOutputSchema: true,
    mcpAnnotations: {
      readOnlyHint: true,
      idempotentHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    run: mainProcessOnly("agent.readQuota"),
  }));
}
