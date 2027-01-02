import type { AgentPresetSource } from "../utils/agentPresets.js";

/** Whose preset choice is read or written (#18600). */
export type AssistantPresetScope =
  | { kind: "app" }
  | { kind: "global" }
  | { kind: "project"; projectId: string };

/** One scope's choices by agent id: a preset id, or `null` for no preset. An absent agent inherits. */
export type AssistantPresetChoiceMap = Record<string, string | null>;

/**
 * The presets assistants launch on (#18600). A project's own choice wins over
 * the app-wide one, and the global assistant's own likewise; with neither, an
 * assistant follows the agent's default preset, as a worker does.
 */
export interface AssistantPresetChoices {
  app: AssistantPresetChoiceMap;
  global: AssistantPresetChoiceMap;
  projects: Record<string, AssistantPresetChoiceMap>;
}

export interface SetAssistantPresetChoiceRequest {
  scope: AssistantPresetScope;
  agentId: string;
  choice: { kind: "inherit" } | { kind: "none" } | { kind: "preset"; presetId: string };
}

/** What an assistant conversation runs on, kept with it so a resume goes back to it (#18600). */
export interface ConversationLaunchPreset {
  /** `null` ran on no preset. */
  presetId: string | null;
  /** `null` ran on the CLI's default login. */
  accountId: string | null;
  /** Where that preset was defined: another source's under the same id is another backend. */
  source?: AgentPresetSource;
  /** The preset whose launcher it ran through (#18595); absent ran the plain CLI. */
  launcherPresetId?: string;
}

/** What is kept of a conversation: `forgotten` ran on something, and what is lost. */
export type KeptConversationPreset = ConversationLaunchPreset | "forgotten" | undefined;

/**
 * - `missing`: the chosen or recorded preset no longer exists.
 * - `unread`: whether it exists couldn't be read, so nothing may start.
 */
export type AssistantPresetRefusal = "missing" | "unread";

/** What a view's assistant launch must run on, settled by the host. */
export type AssistantLaunchPresetAnswer =
  | {
      status: "ok";
      /** Absent: no choice applies, so the launch resolves the agent's default itself. */
      presetId?: string | null;
      /** The account the conversation ran on, or the one the chosen preset signs in with. */
      accountId?: string | null;
      /** Where the named preset is defined, which the view's own copy must match. */
      source?: AgentPresetSource;
      /** The conversation being reopened says what it ran on. */
      recorded: boolean;
    }
  | { status: "refused"; reason: AssistantPresetRefusal; recorded: boolean };
