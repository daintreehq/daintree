import { describe, expect, it, vi } from "vitest";

vi.mock("../../../utils/windowsCliSpawn.js", () => ({
  cliSpawnTarget: async (command: string, args: readonly string[]) => ({
    command,
    args: [...args],
    shell: false,
  }),
}));

import { parseAntigravityUsage, readAntigravityQuota } from "../AntigravityQuotaService.js";
import type { AgentCliDetail } from "../../../../shared/types/ipc/system.js";

// The issue's own reply from agy 1.5.28, groups and buckets in agy's order.
const REPLY = {
  status: "SUCCESS",
  num_turns: 0,
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              window: "weekly",
              remaining_fraction: 0.326,
              reset_time: "2026-12-13T02:22:26Z",
            },
            {
              id: "gemini-5h",
              window: "5h",
              remaining_fraction: 0.768,
              reset_time: "2026-12-10T10:23:12Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            { id: "3p-weekly", window: "weekly", remaining_fraction: 1 },
            { id: "3p-5h", window: "5h", remaining_fraction: 1 },
          ],
        },
      ],
    },
  },
};

function withGroups(groups: unknown): string {
  return JSON.stringify({ ...REPLY, command: { name: "usage", data: { groups } } });
}

describe("parseAntigravityUsage", () => {
  it("keeps each model group and window apart, with only the resets agy sent", () => {
    const quota = parseAntigravityUsage(JSON.stringify(REPLY));
    expect(quota.status).toBe("ok");
    if (quota.status !== "ok") return;
    expect(
      quota.groups.map((group) => [
        group.name,
        group.windows.map((window) => [
          window.window,
          Math.round(window.usedPercent * 10) / 10,
          window.resetsAt,
        ]),
      ])
    ).toEqual([
      [
        "Gemini Models",
        [
          ["weekly", 67.4, Date.UTC(2026, 11, 13, 2, 22, 26)],
          ["5h", 23.2, Date.UTC(2026, 11, 10, 10, 23, 12)],
        ],
      ],
      [
        "Claude and GPT models",
        [
          ["weekly", 0, null],
          ["5h", 0, null],
        ],
      ],
    ]);
  });

  it("reads the envelope past a line agy printed before it", () => {
    expect(parseAntigravityUsage(`Checking for updates…\n${JSON.stringify(REPLY)}`).status).toBe(
      "ok"
    );
  });

  it("says why there is no quota rather than guessing one", () => {
    expect(parseAntigravityUsage("")).toEqual({
      status: "unavailable",
      reason: "unsupported-response",
    });
    expect(parseAntigravityUsage("not json")).toMatchObject({ reason: "unsupported-response" });
    expect(parseAntigravityUsage(JSON.stringify({ ...REPLY, status: "ERROR" }))).toMatchObject({
      reason: "read-failed",
    });
    expect(parseAntigravityUsage(withGroups([]))).toMatchObject({ reason: "no-groups" });
    expect(
      parseAntigravityUsage(
        JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: {} } })
      )
    ).toMatchObject({ reason: "no-groups" });
    expect(
      parseAntigravityUsage(
        JSON.stringify({ ...REPLY, command: { ...REPLY.command, name: "models" } })
      )
    ).toMatchObject({ reason: "unsupported-response" });
  });

  it("reads none of an answer with one bucket it can't read", () => {
    const bucket = (overrides: Record<string, unknown>) =>
      withGroups([
        {
          name: "Gemini Models",
          buckets: [
            { window: "weekly", remaining_fraction: 0.5 },
            { window: "5h", remaining_fraction: 0.5, ...overrides },
          ],
        },
      ]);
    for (const bad of [
      { remaining_fraction: 1.5 },
      { remaining_fraction: -0.1 },
      { remaining_fraction: "0.5" },
      { window: "" },
      { window: "weekly" },
      { reset_time: "soon" },
      { reset_time: 1765000000 },
      { reset_time: "0" },
      { reset_time: "2026-12-10 10:23" },
    ]) {
      expect(parseAntigravityUsage(bucket(bad))).toMatchObject({ reason: "unsupported-response" });
    }
    expect(parseAntigravityUsage(bucket({ reset_time: null })).status).toBe("ok");
    expect(
      parseAntigravityUsage(bucket({ reset_time: "2026-12-10T10:23:12.5+02:00" })).status
    ).toBe("ok");
  });

  it("takes groups and buckets of any name, count and order agy sends, reading 0.8 remaining as 20%", () => {
    const quota = parseAntigravityUsage(
      withGroups([
        { name: "Flash", buckets: [{ window: "1d", remaining_fraction: 0.8 }] },
        {
          name: "Gemini Models",
          buckets: [
            { window: "5h", remaining_fraction: 0.5 },
            { window: "weekly", remaining_fraction: 0.25 },
            { window: "monthly", remaining_fraction: 0 },
          ],
        },
        { name: "Claude and GPT models", buckets: [{ window: "weekly", remaining_fraction: 1 }] },
      ])
    );
    expect(quota).toEqual({
      status: "ok",
      groups: [
        { name: "Flash", windows: [{ window: "1d", usedPercent: 20, resetsAt: null }] },
        {
          name: "Gemini Models",
          windows: [
            { window: "5h", usedPercent: 50, resetsAt: null },
            { window: "weekly", usedPercent: 75, resetsAt: null },
            { window: "monthly", usedPercent: 100, resetsAt: null },
          ],
        },
        {
          name: "Claude and GPT models",
          windows: [{ window: "weekly", usedPercent: 0, resetsAt: null }],
        },
      ],
    });
    expect(parseAntigravityUsage(withGroups(null))).toMatchObject({ reason: "no-groups" });
    expect(parseAntigravityUsage(withGroups({}))).toMatchObject({ reason: "unsupported-response" });
  });
});

describe("readAntigravityQuota", () => {
  const ready: AgentCliDetail = {
    state: "ready",
    resolvedPath: "/home/u/.local/bin/agy",
    via: "native",
  } as AgentCliDetail;

  it("runs the detected agy's read-only usage command and nothing else", async () => {
    const execFile = vi.fn(async (..._args: unknown[]) => ({
      stdout: JSON.stringify(REPLY),
      stderr: "",
    }));
    const answer = await readAntigravityQuota(() => true, {
      getCliDetail: async () => ready,
      execFile: execFile as never,
      now: () => 42,
    });
    expect(execFile).toHaveBeenCalledTimes(1);
    expect(execFile.mock.calls[0]!.slice(0, 2)).toEqual([
      "/home/u/.local/bin/agy",
      ["usage", "--json"],
    ]);
    expect(execFile.mock.calls[0]![2]).toMatchObject({ timeout: 15_000, maxBuffer: 256 * 1024 });
    expect(answer).toMatchObject({ observedAt: 42, quota: { status: "ok" } });
  });

  it("starts nothing for a watch that stopped wanting it", async () => {
    const execFile = vi.fn();
    expect(
      await readAntigravityQuota(async () => false, {
        getCliDetail: async () => ready,
        execFile: execFile as never,
      })
    ).toBeNull();
    expect(execFile).not.toHaveBeenCalled();
  });

  it("says agy is missing when no copy can run, without trying another", async () => {
    const execFile = vi.fn();
    const missing = { state: "missing", resolvedPath: null, via: null } as AgentCliDetail;
    expect(
      await readAntigravityQuota(() => true, {
        getCliDetail: async () => missing,
        execFile: execFile as never,
      })
    ).toMatchObject({ quota: { status: "unavailable", reason: "cli-missing" } });
    expect(execFile).not.toHaveBeenCalled();
    const wsl = { state: "ready", resolvedPath: "/usr/bin/agy", via: "wsl" } as AgentCliDetail;
    expect(
      await readAntigravityQuota(() => true, {
        getCliDetail: async () => wsl,
        execFile: execFile as never,
      })
    ).toMatchObject({ quota: { reason: "cli-missing" } });
    expect(execFile).not.toHaveBeenCalled();
    const enoent = vi.fn(async () => {
      throw Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" });
    });
    expect(
      await readAntigravityQuota(() => true, {
        getCliDetail: async () => ready,
        execFile: enoent as never,
      })
    ).toMatchObject({ quota: { reason: "cli-missing" } });
  });

  it("tells a timeout, an overflow and a failing exit apart", async () => {
    const failing = (error: object) =>
      readAntigravityQuota(() => true, {
        getCliDetail: async () => ready,
        execFile: (async () => {
          throw Object.assign(new Error("failed"), error);
        }) as never,
      });
    expect(await failing({ killed: true, signal: "SIGTERM" })).toMatchObject({
      quota: { reason: "timeout" },
    });
    expect(
      await failing({ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", killed: true })
    ).toMatchObject({ quota: { reason: "unsupported-response" } });
    expect(await failing({ code: 1, stdout: "" })).toMatchObject({
      quota: { reason: "read-failed" },
    });
    expect(await failing({ code: 1, stdout: "garbled" })).toMatchObject({
      quota: { reason: "read-failed" },
    });
    // A failing exit that printed a successful envelope still shows no figure.
    expect(await failing({ code: 1, stdout: JSON.stringify(REPLY) })).toMatchObject({
      quota: { reason: "read-failed" },
    });
  });
});
