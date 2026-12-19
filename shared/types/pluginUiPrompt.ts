// Cross-process payload types for the imperative plugin UI-prompt bridge
// (#10522). A plugin's `host.showQuickPick` / `showInputBox` / `showConfirm`
// call originates in main (`PluginUIPromptDispatcher`), is sent to the active
// renderer over `PLUGIN_UI_PROMPT_REQUEST`, rendered by a queue-driven dialog,
// and answered back over `PLUGIN_UI_PROMPT_RESPONSE`. These types describe the
// serializable shapes that cross that boundary — the public option/item types
// they reference live in `plugin.ts` (the frozen SDK surface).

import type {
  PluginQuickPickItem,
  PluginQuickPickOptions,
  PluginInputBoxOptions,
  PluginConfirmOptions,
  PluginSendToAgentResult,
  PluginRunRecipeResult,
} from "./plugin.js";

/**
 * Discriminant for the imperative prompt kinds. `sendToAgent` is
 * `host.sendToAgent`: it rides this bridge because, without a `terminalId`, it
 * is a picker the user answers — and with one it still has to reach the one
 * renderer that owns the project's drafts.
 */
export type PluginUiPromptKind = "quickPick" | "inputBox" | "confirm" | "sendToAgent" | "runRecipe";

/**
 * A validated `host.sendToAgent` call on its way to the renderer. `sourceLabel`
 * is the plugin's display name, resolved by the host rather than taken from the
 * plugin, so the draft's heading cannot claim to come from someone else.
 */
export interface PluginSendToAgentRequest {
  text: string;
  title?: string;
  sourceLabel: string;
  terminalId?: string;
  worktreeId?: string;
}

/**
 * A validated `host.runRecipe` call on its way to the renderer (#13797).
 * `recipeId` is the qualified id main built from the calling plugin's own
 * instance, never one the plugin named, and `variables` are already checked
 * against the recipe's declarations.
 */
export interface PluginRunRecipeRequest {
  recipeId: string;
  variables: Record<string, string>;
  worktreeId?: string;
  sourceLabel: string;
}

/**
 * Set on a prompt that waited for someone to attach before it could be shown:
 * the host it came from and when the plugin asked. The dialog says so, since
 * the question may be hours old.
 */
export interface PluginUiPromptWaited {
  hostName: string;
  /** Epoch ms. */
  askedAt: number;
}

/** Kind-tagged parameters for one prompt request. */
export type PluginUiPromptParams = (
  | { kind: "quickPick"; items: PluginQuickPickItem[]; options: PluginQuickPickOptions }
  | { kind: "inputBox"; options: PluginInputBoxOptions }
  | { kind: "confirm"; options: PluginConfirmOptions }
  | { kind: "sendToAgent"; request: PluginSendToAgentRequest }
  | { kind: "runRecipe"; request: PluginRunRecipeRequest }
) & { waited?: PluginUiPromptWaited };

/**
 * Whether a prompt puts a dialog in front of the user. A `sendToAgent` with a
 * target drafts and answers at once, so it neither waits behind nor counts
 * against the plugin's one open dialog.
 */
export function promptOpensDialog(params: PluginUiPromptParams): boolean {
  return !(params.kind === "sendToAgent" && params.request.terminalId !== undefined);
}

/**
 * What a prompt does when nobody is attached to answer it: fail with
 * `NO_FRONTEND_ATTACHED` (the default), or wait and show on the next frontend
 * that attaches.
 */
export type PluginUiPromptWhenNoFrontend = "fail" | "queue";

/**
 * One prompt request sent main → renderer. `promptId` correlates the eventual
 * `PluginUiPromptResponse`; `pluginId` drives provenance display and the
 * unload-cancel drain.
 */
export interface PluginUiPromptRequest {
  promptId: string;
  pluginId: string;
  params: PluginUiPromptParams;
  /**
   * Epoch ms after which main has already answered for this request. Set only
   * on requests that open no dialog (a targeted send-to-agent), which main
   * times out; a renderer that receives one late drops it rather than acting
   * on something the caller was told did not happen.
   */
  expiresAt?: number;
}

/**
 * The resolved value for a prompt, by kind. `undefined` is the dismiss/cancel
 * outcome for quick-pick and input-box; `false` for confirm. Survives the
 * structured-clone IPC boundary (Electron serializes `undefined`).
 */
export type PluginUiPromptResultValue =
  | PluginQuickPickItem
  | PluginQuickPickItem[]
  | string
  | boolean
  | PluginSendToAgentResult
  | PluginRunRecipeResult
  | undefined;

/**
 * Renderer → main reply (fire-and-forget): the user's answer, or — for a
 * send-to-agent picker whose chosen row starts an agent first — word that the
 * user accepted and the answer will follow once that work settles. From then
 * on the work is the user's, and a cancel from the caller no longer ends it.
 */
export type PluginUiPromptResponse =
  | { promptId: string; result: PluginUiPromptResultValue }
  | { promptId: string; accepted: true };

/**
 * Main → renderer broadcast telling the renderer to drop pending prompts —
 * sent when a plugin is unloaded with a prompt still open. `promptId` cancels
 * one specific prompt; omitting it cancels every prompt for `pluginId`.
 */
export interface PluginUiPromptCancel {
  pluginId: string;
  promptId?: string;
}
