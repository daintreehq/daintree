import type { AgentId } from "../agent.js";

/** How the copy of a CLI that launches got onto the machine, where its files prove it. */
export type AgentUpdateMethod = "npm" | "homebrew" | "uv" | "pipx" | "winget" | "installer";

/** One installed agent CLI, on the machine the agents run on. */
export interface AgentUpdateRow {
  agentId: AgentId;
  /** The copy launches start. */
  path: string;
  installedVersion: string | null;
  latestVersion: string | null;
  updateAvailable: boolean;
  /** What went wrong reading either version. */
  problem?: string;
  /** Null when the files don't show how it was installed. */
  method: AgentUpdateMethod | null;
  /** The command that updates this copy, as a person would type it. Null when unknown. */
  command: string | null;
  /** Daintree can run `command` itself: no shell, no administrator rights. */
  runnable: boolean;
  /** `command` needs administrator rights, which Daintree never asks for. */
  needsAdmin?: true;
  /**
   * Names the copy, its version and the command this row describes. An update has
   * to quote it back, so one reviewed for a copy can't run against another.
   */
  target: string | null;
  /** Panes running this agent now, across every project. Null when it can't be told. */
  runningPanes: number | null;
  /** An update of it is queued or running. */
  updating: boolean;
}

export interface AgentUpdatesSnapshot {
  rows: AgentUpdateRow[];
  /** When versions were last compared (epoch ms, that machine's clock), or null if never. */
  checkedAt: number | null;
  checking: boolean;
}

export type AgentUpdateOutcomeStatus =
  | "updated"
  /** The command succeeded and the version is the one it was before. */
  | "unchanged"
  /** The command succeeded, but the copy wouldn't say its version afterwards. */
  | "unverified"
  | "failed"
  /** A pane is running the agent. */
  | "in-use"
  /** Whether a pane is running it couldn't be told, so nothing ran. */
  | "in-use-unknown"
  /** What launches, or how it updates, is no longer what the row described. */
  | "changed"
  | "manual"
  | "busy";

export interface AgentUpdateOutcome {
  status: AgentUpdateOutcomeStatus;
  installedVersion: string | null;
  /** The end of what the command printed, scrubbed, when it failed. */
  output?: string;
}
