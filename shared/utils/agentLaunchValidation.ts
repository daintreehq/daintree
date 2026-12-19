/**
 * Pure launch-id validation shared by the launcher hook, the action layer and
 * the host's viewless launch (#13495).
 *
 * Lives outside `useAgentLauncher.ts` so an action definition can validate an
 * agent id without importing that hook — it pulls React, the IPC clients, and
 * a half-dozen Zustand stores into whatever module graph imports it, which is
 * the wrong dependency direction for action registration (#11547).
 */

import {
  canSelectAgentModel,
  getAgentPromptForm,
  getEffectiveAgentConfig,
  promptModeDeclinedMessage,
} from "../config/agentRegistry.js";
import { assignmentReopensSession } from "../types/agentSettings.js";

/**
 * Sanitize an assistant-supplied string for use as a panel title or an echoed
 * error fragment. Strips ASCII control characters (an LLM could emit newlines,
 * tabs, or ANSI escape sequences), collapses internal whitespace, and trims.
 * Returns "" when nothing printable remains, which the title path treats as
 * "no name" (falls back to the default computed title with no `titleMode` pin).
 */
export function sanitizeTerminalName(raw: string): string {
  let out = "";
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    // Drop C0 controls (0x00–0x1f) and DEL (0x7f); replace with a space so
    // adjacent words don't fuse, then collapse the runs below.
    out += code <= 0x1f || code === 0x7f ? " " : ch;
  }
  return out.replace(/\s+/g, " ").trim();
}

/**
 * Classify a launch id, rejecting one that resolves to no agent. Without this,
 * an unregistered id left `isAgent` false and fell through to the generic
 * terminal branch, spawning a plain shell and reporting success — a typo'd id
 * from MCP looked identical to a launched agent (#11498). Throwing (rather than
 * returning null) is what makes it visible: `ActionService` serializes a
 * rejection as `ok:false`/`EXECUTION_ERROR`, while a resolved null reads as a
 * terminal-less success.
 *
 * Returns the kind rather than just asserting so the call site stays
 * load-bearing: deleting it breaks `isAgent` instead of quietly restoring the
 * fallback this fixes.
 *
 * `"terminal"` is the deliberate plain-shell launch, accepted unregistered
 * because no built-in agent claims that id. A plugin or user agent may still
 * register it, in which case it resolves as an agent — unchanged from before.
 * `"browser"` and `"dev-preview"` return from their own panel branches earlier
 * and never reach here, so they are not accepted: this stays correct standalone
 * and fails closed if either branch is ever bypassed.
 */
export function resolveAgentLaunchKind(
  agentId: string,
  isRegistered: boolean
): "agent" | "terminal" {
  if (isRegistered) return "agent";
  if (agentId === "terminal") return "terminal";
  throw new Error(unknownAgentIdMessage(agentId));
}

/** The refusal for an agent id nothing registers, which is most often a misspelling. */
export function unknownAgentIdMessage(agentId: string): string {
  // The id can arrive from an LLM via MCP, so keep it printable and bounded —
  // otherwise it can forge log lines or bloat the error crossing the boundary.
  // Format characters go too: directional ones reorder how the rest of the
  // message reads, and invisible ones hide what the id really is.
  const safeId = sanitizeTerminalName(agentId)
    .replace(/\p{Cf}/gu, "")
    .slice(0, 80);
  return (
    `Unknown agent ID '${safeId}'. Call agent.listAvailable for registered agent IDs, ` +
    `then retry, or use terminal.new to open a plain terminal.`
  );
}

/** Whether verbatim launch flags pass `--model`, before any `--` ends the options. */
function passesModelFlag(flags: readonly string[] | undefined): boolean {
  for (const flag of flags ?? []) {
    if (flag === "--") return false;
    if (flag === "--model" || flag.startsWith("--model=")) return true;
  }
  return false;
}

/**
 * Why a launch can't take the model it asks for, in `model` or in its verbatim
 * flags, or `undefined` when it can (#15569). Mistral Vibe's `--model` applies
 * only to a new headless run: its interactive sessions ignore it (3.0.4) or
 * refuse it as unknown (earlier releases), so the pane would run another model
 * than the one asked for, or not start. Refused rather than dropped, so the
 * caller doesn't take the launch as running that model.
 */
export function launchModelRefusal(
  agentId: string,
  launch: {
    model?: string;
    interactive?: boolean;
    prompt?: string;
    agentLaunchFlags?: readonly string[];
  }
): string | undefined {
  if (!launch.model && !passesModelFlag(launch.agentLaunchFlags)) return undefined;
  if (
    canSelectAgentModel(agentId, { interactive: launch.interactive, initialPrompt: launch.prompt })
  ) {
    return undefined;
  }
  const name = getEffectiveAgentConfig(agentId)?.name ?? agentId;
  return `${name} applies a model only to a new headless run (interactive false, with a prompt) on versions that support it, and an interactive session ignores or rejects it. Launch headless, or without a model.`;
}

/**
 * Why a launch's first prompt can't be sent in its mode, or `undefined` when it
 * can (#18536): the agent declared `{ supported: false }` for that mode. Only a
 * nonblank prompt is refused, so a blank launch opens as before, and the
 * launch never moves to the other mode on the caller's behalf.
 */
export function launchPromptModeRefusal(
  agentId: string,
  launch: { interactive?: boolean; prompt?: string }
): string | undefined {
  return promptModeDeclinedMessage(agentId, launch);
}

/**
 * Why a launch's verbatim flags would reach the agent as prompt text, or
 * `undefined` when they wouldn't (#18469). Caller flags join the command after
 * the prompt form, so behind a form's `--` the CLI reads them as positional
 * arguments: the first turn runs without them while the saved flags, which a
 * resume replays with no prompt, carry them. Names neither the prompt nor the
 * flags, which are the caller's own.
 */
export function launchPromptFormRefusal(
  agentId: string,
  launch: {
    interactive?: boolean;
    prompt?: string;
    agentLaunchFlags?: readonly string[];
  }
): string | undefined {
  if (!launch.prompt?.trim()) return undefined;
  if (!launch.agentLaunchFlags?.some(Boolean)) return undefined;
  const mode = (launch.interactive ?? true) ? "interactive" : "headless";
  if (!getAgentPromptForm(agentId, mode)?.args.includes("--")) return undefined;
  const name = getEffectiveAgentConfig(agentId)?.name ?? agentId;
  return `${name}'s ${mode} prompt form holds "--", and agentLaunchFlags follow the form, so the agent would read them as prompt text. Launch without the prompt, then send it with terminal.sendCommand.`;
}

/** Whether `run` appears in the option words of `flags`, before any standalone `--`. */
function passesFlagRun(flags: readonly string[] | undefined, run: readonly string[]): boolean {
  if (run.length === 0) return false;
  const words = (flags ?? []).filter(Boolean);
  const end = words.indexOf("--");
  const options = end === -1 ? words : words.slice(0, end);
  for (let at = 0; at + run.length <= options.length; at++) {
    if (run.every((token, offset) => options[at + offset] === token)) return true;
  }
  return false;
}

/**
 * Why a launch's verbatim flags would ask for the agent's latest conversation
 * beside the id Daintree assigns it, or `undefined` when they wouldn't
 * (#18512). An agent whose assigning args are also its resume args (Pi's
 * `--session-id`) reads the assigned id as the conversation to open or create,
 * so the declared `resumeLatestArgs` beside it is a second, contradictory
 * selector and the CLI exits before the first prompt. Refused rather than
 * resolved either way: dropping the flag loses the caller's intent, and
 * dropping the id could continue another conversation than the one meant.
 * Matched on the declared selector among the flags only, never prompt text.
 */
export function launchConversationSelectorRefusal(
  agentId: string,
  launch: { agentLaunchFlags?: readonly string[] }
): string | undefined {
  if (!launch.agentLaunchFlags?.some(Boolean)) return undefined;
  if (!assignmentReopensSession(agentId)) return undefined;
  const resume = getEffectiveAgentConfig(agentId)?.resume;
  const latest = resume?.kind === "session-id" ? (resume.resumeLatestArgs ?? []) : [];
  if (!passesFlagRun(launch.agentLaunchFlags, latest)) return undefined;
  const name = getEffectiveAgentConfig(agentId)?.name ?? agentId;
  return `agentLaunchFlags asks ${name} to continue its latest conversation (${latest.join(" ")}), but every new ${name} pane is assigned its own session id, and ${name} refuses both at once. Launch without ${latest.join(" ")} to start a new conversation, or resume a known session by its id.`;
}
