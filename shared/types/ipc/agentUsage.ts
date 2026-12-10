import type { HostId } from "../remoteHosts.js";
import type { AntigravityQuota, ClaudeUsageStatement, ClaudeUsageWindow } from "./agentQuota.js";

/** Account names one reading carries across a link, and the length of each. */
export const MAX_AGENT_USAGE_ACCOUNT_NAMES = 32;
export const MAX_AGENT_USAGE_ACCOUNT_NAME_CHARS = 256;
/** Readings one machine's shortlist carries across a link. */
export const MAX_AGENT_USAGE_SHORTLIST = 16;

interface AgentUsageReadingBase {
  /**
   * Names the user gave the accounts on this login (#16040), or for a Codex
   * home no account names, the presets that set it. Empty for an unnamed login.
   */
  accountNames: string[];
  /** The login a launch with no account of its own lands on. */
  isDefault: boolean;
  /**
   * The name the user gave that host's default login (#17080), on a default
   * reading only. The host's own, so another machine's name never labels it.
   */
  defaultLoginName?: string;
  /** Epoch ms of the reset the reading names; null when it named none. */
  resetsAt: number | null;
  /** Epoch ms: when Codex or Antigravity answered, or when a Claude Code pane printed the message. */
  observedAt: number;
}

/** One Codex rate-limit window, as `account/rateLimits/read` reported it (#12797). */
export interface CodexAgentUsageReading extends AgentUsageReadingBase {
  agentId: "codex";
  windowDurationMins: number;
  usedPercent: number;
}

/** One usage message a Claude Code pane printed (#15727), as parsed fields only. */
export interface ClaudeAgentUsageReading extends AgentUsageReadingBase {
  agentId: "claude";
  window: ClaudeUsageWindow;
  statement: ClaudeUsageStatement;
  /** Exact for `used`, a floor for `over`, else null. */
  usedPercent: number | null;
}

/**
 * What `agy usage --json` answered on this machine (#18414): every model
 * group and window together, or why there was nothing to read. agy keeps one
 * account per machine, so this is always the default login's, with no
 * account names and no reset of its own: each window carries its own.
 */
export interface AntigravityAgentUsageReading extends AgentUsageReadingBase {
  agentId: "antigravity";
  quota: AntigravityQuota;
}

/**
 * The tightest known window of an account that has an agent running now
 * (#17318). What was read or printed, never a verdict about the account.
 */
export type AgentUsageReading =
  | CodexAgentUsageReading
  | ClaudeAgentUsageReading
  | AntigravityAgentUsageReading;

/** A reading with the machine its agents run on. */
export interface AgentUsageReadout {
  /** `local` for this machine. */
  hostId: HostId;
  /** The host's name as this machine lists it; null for this machine. */
  hostName: string | null;
  reading: AgentUsageReading;
}

/** Every readout this machine knows of: its own agents and every linked host's. */
export interface AgentUsageSnapshot {
  readouts: AgentUsageReadout[];
  /**
   * What the sidebar may show: `readouts` less every reading observed up to
   * a clear of its agent on its machine (#18425). Settings and the account
   * picker keep the full set. Absent reads as `readouts`.
   */
  sidebarReadouts?: AgentUsageReadout[];
  /** Increases on every change, so a view can drop a seed a newer push overtook. */
  revision: number;
}

/**
 * Whether this machine tracks its agents' usage (#17981): the sidebar's Usage
 * section in every window drawn here, and the background reads behind it here
 * and on every host this machine links to. On unless turned off.
 */
export interface AgentUsageTrackingSnapshot {
  enabled: boolean;
  /** Increases on every change, so a view can drop a read a newer push overtook. */
  revision: number;
}

/**
 * Per machine and agent, the newest observation the sidebar no longer shows
 * (#18425), in epoch ms on that machine's own clock, so a link's changing
 * offset never brings a cleared reading back.
 */
export type AgentUsageSidebarClears = Record<
  HostId,
  Partial<Record<AgentUsageReading["agentId"], number>>
>;

export interface ClearAgentUsageSidebarReadingPayload {
  /** The machine the row's reading came from. */
  hostId: HostId;
  agentId: AgentUsageReading["agentId"];
}
