import type { AgentUsageReadout, AntigravityAgentUsageReading } from "@shared/types/ipc/agentUsage";
import type {
  AntigravityQuotaUnavailableReason,
  AntigravityQuotaWindow,
} from "@shared/types/ipc/agentQuota";
import { defaultLoginLabel, sanitizeLoginName } from "@shared/utils/agentAccounts";
import {
  AGENT_USAGE_ATTENTION_PERCENT,
  AGENT_USAGE_STALE_AFTER_MS,
  agentUsageShownUntil,
  antigravityWindowsShown,
  isAgentUsagePastAttention,
} from "@shared/utils/agentUsage";
import { claudeWindowLabel, formatResetClock } from "./agentAccountHeadroom";
import { windowLabel } from "./codexQuotaFormat";
import { formatTimeAgo } from "./timeAgo";

export interface AgentUsageLine {
  /** The whole reading, for the row's accessible name: "Codex 82% · Work · resets 14:05". */
  text: string;
  /**
   * What the sidebar row shows beside the agent's own icon: the figure and
   * the reset, "82% · resets 14:05". The agent, login and machine are the
   * icon's, the tooltip's and the accessible name's to say, and a Codex
   * reading that missed its read says "stale" after its figure.
   */
  row: string;
  /** What the row leaves out or shortens: the limit, the login and machine, the age. */
  detail: string[];
  /** Past the threshold, or a message that says the limit is near or reached. */
  attention: boolean;
  /** A Codex reading that missed its read; already spoken in `text` and `row`. */
  stale: boolean;
  /**
   * What the row names before its figure, cut short on its own so the figure
   * and reset always show: an Antigravity model group's name.
   */
  label?: string;
}

/** A readout of Codex or Claude Code: one window per reading. */
export type WindowReadout = AgentUsageReadout & {
  reading: Exclude<AgentUsageReadout["reading"], AntigravityAgentUsageReading>;
};

// Floored, so a figure shown as 80% always carries the tone 80% does.
function percent(value: number): string {
  return `${Math.floor(value)}%`;
}

function figure(readout: WindowReadout): string {
  const { reading } = readout;
  if (reading.agentId === "codex") return percent(reading.usedPercent);
  if (reading.statement === "reached") return `${reading.window} reached`;
  if (reading.usedPercent !== null && reading.statement === "used") {
    return percent(reading.usedPercent);
  }
  if (reading.usedPercent !== null && reading.statement === "over") {
    return `over ${percent(reading.usedPercent)}`;
  }
  return `approaching ${reading.window}`;
}

/**
 * The figure alone for the sidebar row, short enough to sit beside a reset
 * in ~150px: the window ("weekly limit") is the detail's to name, and an
 * unquantified "approaching" message reads as "Near limit".
 */
function denseFigure(readout: WindowReadout): string {
  const { reading } = readout;
  if (reading.agentId === "codex") return percent(reading.usedPercent);
  if (reading.statement === "reached") return "Limit reached";
  if (reading.usedPercent !== null && reading.statement === "used") {
    return percent(reading.usedPercent);
  }
  if (reading.usedPercent !== null && reading.statement === "over") {
    return `Over ${percent(reading.usedPercent)}`;
  }
  return "Near limit";
}

function limitLine(readout: WindowReadout): string {
  const { reading } = readout;
  if (reading.agentId === "codex") {
    return `${windowLabel(reading.windowDurationMins)} ${percent(reading.usedPercent)} used`;
  }
  const limit = claudeWindowLabel(reading.window);
  if (reading.statement === "reached") return `${limit} reached`;
  if (reading.usedPercent !== null && reading.statement === "used") {
    return `${limit} ${percent(reading.usedPercent)} used`;
  }
  if (reading.usedPercent !== null && reading.statement === "over") {
    return `${limit} over ${percent(reading.usedPercent)} used`;
  }
  return `Approaching ${reading.window}`;
}

/** The name the reading's own host gave its default login (#17080). */
function loginName(readout: WindowReadout): string | undefined {
  const { reading } = readout;
  return reading.isDefault ? sanitizeLoginName(reading.defaultLoginName) : undefined;
}

function accountLabel(readout: WindowReadout): string {
  const { reading } = readout;
  const names = reading.accountNames.join(", ");
  if (!reading.isDefault) {
    return names || (reading.agentId === "codex" ? "Other profile" : "Other config folder");
  }
  const name = loginName(readout);
  const login = reading.agentId === "codex" && !name ? "Default profile" : defaultLoginLabel(name);
  return names ? `${login} · ${names}` : login;
}

/**
 * When the sidebar drops the reading (#18426), at the same moment it does, but
 * only when that comes before the reset the row names or it names none: a
 * reset that comes first already says it.
 */
function clearsLine(
  reading: AgentUsageReadout["reading"],
  namedReset: number | null,
  now: number
): string[] {
  const until = agentUsageShownUntil(reading);
  if (namedReset !== null && namedReset <= until) return [];
  return [`Clears from the sidebar at ${formatResetClock(until, now)}`];
}

/**
 * One sidebar row for a readout (#17318): what was read or printed and when
 * it resets for the row, and the login it is for, the host it came from and
 * how old it is for the detail. Never a verdict about the account beyond the
 * fixed threshold's tone.
 */
export function describeAgentUsage(
  readout: WindowReadout,
  agentName: string,
  now: number
): AgentUsageLine {
  const { reading, hostName: machine } = readout;
  const stale =
    reading.agentId === "codex" && now - reading.observedAt > AGENT_USAGE_STALE_AFTER_MS;
  const reset =
    reading.resetsAt === null ? undefined : `resets ${formatResetClock(reading.resetsAt, now)}`;
  const name = loginName(readout);
  const names = name ? [name, ...reading.accountNames] : reading.accountNames;
  const parts = [
    `${agentName} ${figure(readout)}`,
    names.length > 0 ? names.join(", ") : undefined,
    machine ?? undefined,
    reset,
  ].filter((part): part is string => Boolean(part));
  const text = parts.join(" · ");
  const row = [denseFigure(readout), stale ? "stale" : undefined, reset]
    .filter((part): part is string => Boolean(part))
    .join(" · ");
  const account = accountLabel(readout);
  const age = formatTimeAgo(reading.observedAt, now);
  return {
    text: stale ? `Stale · ${text}` : text,
    row,
    detail: [
      [limitLine(readout), reset].filter(Boolean).join(" · "),
      machine ? `${account} on ${machine}` : account,
      reading.agentId === "codex" ? `Read from Codex ${age}` : `Printed in a terminal ${age}`,
      ...clearsLine(reading, reading.resetsAt, now),
    ],
    attention: isAgentUsagePastAttention(reading),
    stale,
  };
}

/** What Settings and the sidebar say when agy gave no quota (#18414). */
export const ANTIGRAVITY_UNAVAILABLE_COPY: Record<AntigravityQuotaUnavailableReason, string> = {
  "cli-missing":
    "Daintree couldn't find an Antigravity CLI it can run, so there's no quota to read",
  timeout: "Antigravity didn't answer in time. Daintree will ask again shortly.",
  "read-failed":
    "Antigravity didn't return a quota. It has none to report when signed out or signed in with an API key.",
  "unsupported-response": "Antigravity answered in a format Daintree doesn't read yet",
  "no-groups": "Antigravity didn't report any model groups for this account",
};

/** agy's window names as limits: `5h` as "5-hour limit", `weekly` as "Weekly limit". */
export function antigravityWindowLabel(window: string): string {
  const hours = /^(\d+)h$/.exec(window);
  if (hours) return `${hours[1]}-hour limit`;
  const days = /^(\d+)d$/.exec(window);
  if (days) return `${days[1]}-day limit`;
  return `${window.charAt(0).toUpperCase()}${window.slice(1)} limit`;
}

/** The fullest window still running, the sooner reset first among equals. */
function tightestWindow(windows: readonly AntigravityQuotaWindow[]): AntigravityQuotaWindow {
  return windows.reduce((best, window) => {
    if (window.usedPercent !== best.usedPercent) {
      return window.usedPercent > best.usedPercent ? window : best;
    }
    const left = window.resetsAt ?? Infinity;
    const right = best.resetsAt ?? Infinity;
    return left < right ? window : best;
  });
}

function resetText(resetsAt: number | null, now: number): string | undefined {
  return resetsAt === null ? undefined : `resets ${formatResetClock(resetsAt, now)}`;
}

/**
 * The sidebar rows for an Antigravity reading (#18414): one per model group,
 * since each is a quota of its own, with the group's fullest window still
 * running and its reset; every window and its reset in the detail. A group
 * whose windows have all reset waits for the next read. A read that failed
 * is one row that says so, never a figure.
 */
export function describeAntigravityUsage(
  readout: AgentUsageReadout & { reading: AntigravityAgentUsageReading },
  agentName: string,
  now: number
): Array<AgentUsageLine & { key: string }> {
  const { reading, hostName: machine } = readout;
  const stale = now - reading.observedAt > AGENT_USAGE_STALE_AFTER_MS;
  const age = `Read from ${agentName} ${formatTimeAgo(reading.observedAt, now)}`;
  const where = machine ? [`On ${machine}`] : [];
  if (reading.quota.status === "unavailable") {
    const copy = ANTIGRAVITY_UNAVAILABLE_COPY[reading.quota.reason];
    return [
      {
        key: "unavailable",
        text: [`${agentName} quota unavailable`, machine ?? undefined].filter(Boolean).join(" · "),
        row: "Quota unavailable",
        detail: [copy, ...where, age, ...clearsLine(reading, null, now)],
        attention: false,
        stale: false,
      },
    ];
  }
  const shown = antigravityWindowsShown(reading, now);
  return reading.quota.groups.flatMap((group, index) => {
    const windows = shown.filter((entry) => entry.group === group).map(({ window }) => window);
    if (windows.length === 0) return [];
    const tightest = tightestWindow(windows);
    const reset = resetText(tightest.resetsAt, now);
    const figureText = percent(tightest.usedPercent);
    const text = [`${agentName} ${group.name} ${figureText}`, machine ?? undefined, reset]
      .filter((part): part is string => Boolean(part))
      .join(" · ");
    return [
      {
        // Index-qualified: nothing stops two groups reporting the same name.
        key: `group:${index}:${group.name}`,
        text: stale ? `Stale · ${text}` : text,
        label: group.name,
        row: [figureText, stale ? "stale" : undefined, reset]
          .filter((part): part is string => Boolean(part))
          .join(" · "),
        detail: [
          group.name,
          ...windows.map((window) =>
            [
              `${antigravityWindowLabel(window.window)} ${percent(window.usedPercent)} used`,
              resetText(window.resetsAt, now),
            ]
              .filter(Boolean)
              .join(" · ")
          ),
          ...where,
          age,
          ...clearsLine(reading, tightest.resetsAt, now),
        ],
        attention: windows.some((window) => window.usedPercent >= AGENT_USAGE_ATTENTION_PERCENT),
        stale,
      },
    ];
  });
}
