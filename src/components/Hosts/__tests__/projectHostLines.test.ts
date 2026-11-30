import { describe, expect, it, vi } from "vitest";
import type { HostWorktreeEntry } from "@shared/types/ipc/hostMetrics";
import type { HostMenuRow } from "../hostModel";
import type { ProjectHost } from "../projectHosts";
import { summarizeHostProject } from "../projectHostSummary";
import { hostRowLabel, hostRowStatus, hostRowTooltip } from "../projectHostLines";
import { HANDSHAKE, makeRow } from "../Overview/__tests__/fixtures";

const NOW = 10 * 3_600_000;

function projectHost(row: Partial<HostMenuRow> = {}, rest: Partial<ProjectHost> = {}): ProjectHost {
  const menuRow = makeRow(row);
  return {
    hostId: menuRow.hostId,
    hostName: menuRow.name,
    platform: menuRow.platform,
    isLocal: menuRow.isLocal,
    isCurrent: menuRow.isCurrent,
    row: menuRow,
    away: null,
    presence: "has",
    projectIds: ["p"],
    entries: null,
    unread: [],
    readFailed: false,
    ...rest,
  };
}

function entry(branch: string, overrides: Partial<HostWorktreeEntry> = {}): HostWorktreeEntry {
  return {
    hostId: "studio-01",
    projectId: "p",
    projectName: "daintree",
    worktreeId: `/w/${branch}`,
    name: branch,
    branch,
    path: `/w/${branch}`,
    isMainWorktree: false,
    modifiedCount: null,
    lastActivityAt: null,
    observed: null,
    runs: [],
    ...overrides,
  };
}

const entries = [
  entry("feature/a", {
    lastActivityAt: NOW - 4 * 60_000,
    modifiedCount: 3,
    runs: [
      { terminalId: "t1", band: "needs-you", agentState: "waiting" },
      { terminalId: "t2", band: "running", agentState: "working" },
    ],
  }),
  entry("develop", {
    lastActivityAt: NOW - 60 * 60_000,
    runs: [{ terminalId: "t3", band: "done", agentState: "completed" }],
  }),
];

describe("hostRowTooltip", () => {
  it("reads who, what is going on there, then what a click does", () => {
    const summary = summarizeHostProject(entries);
    expect(hostRowTooltip(projectHost(), summary, "Cmd", NOW)).toEqual({
      title: "studio-01",
      note: null,
      // A healthy link says nothing about itself, and the machine's own load is not this project's.
      lines: [
        "1 waiting · 1 working · 1 finished (observed)",
        "2 worktrees · active 4 minutes ago",
      ],
      hint: "Click to switch · Cmd-click: new window",
    });
  });

  it("marks the window's own host, where a click does nothing", () => {
    const host = projectHost({ isCurrent: true, isLocal: true, name: "This Mac" });
    const tooltip = hostRowTooltip(host, summarizeHostProject(entries), "Cmd", NOW);
    expect(tooltip.title).toBe("This Mac");
    expect(tooltip.note).toBe("This window");
    expect(tooltip.hint).toBeNull();
  });

  it("says a host has no copy, and that a click opens the project there", () => {
    const host = projectHost({}, { presence: "none", projectIds: [] });
    expect(hostRowStatus(host, null)).toEqual({ kind: "note", text: "Not added" });
    expect(hostRowTooltip(host, null, "Ctrl", NOW)).toEqual({
      title: "studio-01",
      note: null,
      lines: ["No project here shares this repository"],
      hint: "Click to open it there · Ctrl-click: new window",
    });
  });

  it("gives a disconnected host's last sighting and nothing it said while connected", () => {
    const host = projectHost(
      { connection: { status: "disconnected" }, lastSeenAt: NOW - 3 * 3_600_000 },
      { away: "Not connected" }
    );
    vi.useFakeTimers();
    try {
      vi.setSystemTime(NOW);
      // The row shows no words for a dropped link, so its spoken name carries the last sighting too.
      expect(hostRowLabel(host, null)).toBe("studio-01, not connected · last seen 3 hours ago");
    } finally {
      vi.useRealTimers();
    }
    expect(hostRowTooltip(host, summarizeHostProject(entries), "Cmd", NOW).lines).toEqual([
      "Not connected · last seen 3 hours ago",
    ]);
  });

  it("keeps WSL and the distribution's case when it says one is missing", () => {
    const host = projectHost(
      {
        connection: {
          status: "unreachable",
          lastSeenAt: null,
          detail: null,
          stoppedRetrying: true,
          blocker: { kind: "wsl-distro-missing", distro: "Ubuntu-24.04" },
        },
      },
      { away: "Distro not found" }
    );
    expect(hostRowTooltip(host, null, "Cmd", NOW).lines).toEqual([
      "Distro not found · WSL couldn't find Ubuntu-24.04",
    ]);
  });

  it("says when a host was last heard from once its link goes silent", () => {
    const host = projectHost(
      {
        connection: {
          status: "connected",
          rttMs: 12,
          handshake: HANDSHAKE,
          quietSince: NOW - 2 * 60_000,
        },
      },
      { away: "No reply" }
    );
    expect(hostRowTooltip(host, null, "Cmd", NOW).lines).toEqual([
      "No reply · last heard 2 minutes ago",
    ]);
  });

  it("says a host's list couldn't be read rather than that it is still being checked", () => {
    const host = projectHost({}, { readFailed: true });
    expect(hostRowStatus(host, null)).toEqual({ kind: "note", text: "Couldn't read" });
    expect(hostRowLabel(host, null)).toBe("studio-01, couldn't read");
    expect(hostRowTooltip(host, null, "Cmd", NOW).lines).toEqual([
      "Couldn't read this host's worktrees",
    ]);
  });

  it("counts the agents observed in a checkout it couldn't read, beside saying so", () => {
    const unread = [
      {
        projectId: "p",
        projectName: "daintree",
        observed: [
          { band: "running" as const, count: 8 },
          { band: "done" as const, count: 1 },
        ],
      },
    ];
    const host = projectHost({}, { entries: [], unread });
    const summary = summarizeHostProject([], unread);
    expect(summary.counts.running).toBe(8);
    expect(summary.worktreeCount).toBe(0);
    expect(hostRowStatus(host, summary)).toEqual({ kind: "counts", note: "Couldn't read" });
    expect(hostRowLabel(host, summary)).toBe(
      "studio-01: 8 working, 1 finished (observed), couldn't read its worktrees"
    );
    expect(hostRowTooltip(host, summary, "Cmd", NOW).lines).toEqual([
      "8 working · 1 finished (observed)",
      "Couldn't read its worktrees",
    ]);
  });

  it("adds a checkout it couldn't read to the worktrees another checkout listed", () => {
    const unread = [
      {
        projectId: "p2",
        projectName: "daintree",
        observed: [{ band: "running" as const, count: 6 }],
      },
    ];
    const host = projectHost({}, { projectIds: ["p", "p2"], entries, unread });
    const summary = summarizeHostProject(entries, unread);
    expect(summary.counts).toEqual({ asking: 1, quiet: 0, review: 0, running: 7 });
    expect(hostRowTooltip(host, summary, "Cmd", NOW).lines).toEqual([
      "1 waiting · 7 working · 1 finished (observed)",
      "2 worktrees · active 4 minutes ago · couldn't read 1 of 2 checkouts",
    ]);
  });

  it("says a project it couldn't read with only settled agents couldn't be read, rather than quiet", () => {
    const unread = [
      { projectId: "p", projectName: "daintree", observed: [{ band: "done" as const, count: 2 }] },
    ];
    const host = projectHost({}, { entries: [], unread });
    const summary = summarizeHostProject([], unread);
    expect(hostRowStatus(host, summary)).toEqual({ kind: "note", text: "Couldn't read" });
    expect(hostRowLabel(host, summary)).toBe(
      "studio-01: 2 finished (observed), couldn't read its worktrees"
    );
  });

  it("counts the agents of a checkout with no workspace loaded there, with no failure", () => {
    const unread = [
      {
        projectId: "p",
        projectName: "daintree",
        observed: [
          { band: "running" as const, count: 3 },
          { band: "done" as const, count: 1 },
        ],
        reason: "not-loaded" as const,
      },
    ];
    const host = projectHost({}, { entries: [], unread });
    const summary = summarizeHostProject([], unread);
    expect(hostRowStatus(host, summary)).toEqual({ kind: "counts" });
    expect(hostRowLabel(host, summary)).toBe(
      "studio-01: 3 working, 1 finished (observed), worktrees not loaded"
    );
    expect(hostRowTooltip(host, summary, "Cmd", NOW).lines).toEqual([
      "3 working · 1 finished (observed)",
      "Worktrees not loaded",
    ]);
  });

  it("says a checkout with no workspace loaded and only settled agents is quiet, not failed", () => {
    const unread = [
      {
        projectId: "p",
        projectName: "daintree",
        observed: [{ band: "done" as const, count: 2 }],
        reason: "not-loaded" as const,
      },
    ];
    const host = projectHost({}, { entries: [], unread });
    const summary = summarizeHostProject([], unread);
    expect(hostRowStatus(host, summary)).toEqual({ kind: "quiet", text: "2 agents" });
    expect(hostRowTooltip(host, summary, "Cmd", NOW).lines).toEqual([
      "2 finished (observed)",
      "Worktrees not loaded",
    ]);
    expect(hostRowLabel(host, summary)).toBe(
      "studio-01: 2 finished (observed), worktrees not loaded"
    );
  });

  it("keeps a real failure's note beside a checkout that just isn't loaded", () => {
    const unread = [
      {
        projectId: "p",
        projectName: "daintree",
        observed: [{ band: "running" as const, count: 2 }],
        reason: "failed" as const,
      },
      {
        projectId: "p2",
        projectName: "daintree",
        observed: [{ band: "running" as const, count: 1 }],
        reason: "not-loaded" as const,
      },
    ];
    const host = projectHost({}, { projectIds: ["p", "p2"], entries: [], unread });
    const summary = summarizeHostProject([], unread);
    expect(hostRowStatus(host, summary)).toEqual({ kind: "counts", note: "Couldn't read" });
    expect(hostRowTooltip(host, summary, "Cmd", NOW).lines).toEqual([
      "3 working (observed)",
      "Couldn't read 1 of 2 checkouts · 1 of 2 checkouts not loaded",
    ]);
    expect(hostRowLabel(host, summary)).toBe(
      "studio-01: 3 working (observed), couldn't read 1 of 2 checkouts, 1 of 2 checkouts not loaded"
    );
  });

  it("adds a checkout with no workspace loaded to the worktrees another checkout listed", () => {
    const unread = [
      {
        projectId: "p2",
        projectName: "daintree",
        observed: [{ band: "running" as const, count: 6 }],
        reason: "not-loaded" as const,
      },
    ];
    const host = projectHost({}, { projectIds: ["p", "p2"], entries, unread });
    const summary = summarizeHostProject(entries, unread);
    expect(hostRowStatus(host, summary)).toEqual({ kind: "counts" });
    expect(hostRowTooltip(host, summary, "Cmd", NOW).lines).toEqual([
      "1 waiting · 7 working · 1 finished (observed)",
      "2 worktrees · active 4 minutes ago · 1 of 2 checkouts not loaded",
    ]);
    expect(hostRowLabel(host, summary)).toBe(
      "studio-01: 1 waiting, 7 working, 1 finished (observed), 1 of 2 checkouts not loaded"
    );
  });

  it("keeps a project with genuinely no worktrees quiet", () => {
    const host = projectHost({}, { entries: [] });
    expect(hostRowStatus(host, summarizeHostProject([]))).toEqual({
      kind: "quiet",
      text: "No worktrees",
    });
  });

  it("says a host is being checked while its answer is out", () => {
    const host = projectHost({}, { presence: "pending", projectIds: [] });
    expect(hostRowStatus(host, null)).toEqual({ kind: "checking" });
    expect(hostRowLabel(host, null)).toBe("studio-01, checking");
    expect(hostRowTooltip(host, null, "Cmd", NOW).lines).toEqual(["Checking for this project…"]);
  });
});
