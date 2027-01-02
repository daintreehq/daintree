import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GLOBAL_ASSISTANT_ID } from "../../../../shared/config/globalAssistant.js";
import { EMPTY_ASSISTANT_PRESET_CHOICES } from "../../../../shared/utils/assistantPreset.js";
import { makeDeps } from "../../viewless/__tests__/viewlessTestDeps.js";
import {
  resolveAssistantLaunchPreset,
  type AssistantPresetDeps,
  type AssistantPresetRequest,
} from "../assistantPreset.js";

const request: AssistantPresetRequest = {
  projectId: "p1",
  projectPath: "/repo",
  agentId: "claude",
};
const settings = {
  agents: {
    claude: {
      presetId: "worker",
      customPresets: [
        { id: "worker", name: "Worker" },
        { id: "sub", name: "Subscription" },
      ],
      accounts: [{ id: "acct-1", name: "Work", configDir: "/home/me/.claude-work" }],
    },
  },
};

const launcherCheck = vi.hoisted(() => ({ spy: vi.fn() }));
vi.mock("../../agentLauncher.js", async (original) => {
  const real = await original<typeof import("../../agentLauncher.js")>();
  launcherCheck.spy.mockImplementation(real.requireRecordedLauncher);
  return { ...real, requireRecordedLauncher: launcherCheck.spy };
});

describe("resolveAssistantLaunchPreset (#18600)", () => {
  let deps: AssistantPresetDeps;

  beforeEach(() => {
    deps = {
      agents: {
        ...makeDeps({}).deps.agents,
        getSettings: (async () => settings) as never,
        getProjectPresets: vi.fn(async () => ({
          claude: [{ id: "team", name: "Team" }],
        })),
      },
      launchEnvLayers: async () => ({ global: {}, project: {} }),
      sessionsFolder: os.tmpdir(),
      choices: () => EMPTY_ASSISTANT_PRESET_CHOICES,
      conversationPreset: async () => undefined,
    };
  });

  const resolve = (extra: Partial<AssistantPresetRequest> = {}) =>
    resolveAssistantLaunchPreset({ ...request, ...extra }, deps);
  const chosen = (presetId: string | null) => {
    deps.choices = () => ({
      ...EMPTY_ASSISTANT_PRESET_CHOICES,
      app: { claude: presetId },
    });
  };

  it("leaves a launch with no choice to the agent's default, and names it", async () => {
    await expect(resolve()).resolves.toEqual({
      status: "ok",
      launch: {},
      recorded: false,
      presetName: "Worker",
    });
  });

  it("runs on the chosen preset, or on none when that is the choice", async () => {
    chosen("sub");
    await expect(resolve()).resolves.toMatchObject({
      launch: { presetId: "sub" },
    });
    chosen(null);
    await expect(resolve()).resolves.toMatchObject({
      launch: { presetId: null },
      presetName: null,
    });
  });

  it("refuses a chosen preset that is gone", async () => {
    chosen("deleted");
    await expect(resolve()).resolves.toEqual({
      status: "refused",
      reason: "missing",
      recorded: false,
    });
  });

  it("says it couldn't tell, never that the preset is gone, when a source can't be read", async () => {
    chosen("team");
    deps.agents.getProjectPresets = async () => {
      throw new Error("EACCES");
    };
    await expect(resolve()).resolves.toMatchObject({
      status: "refused",
      reason: "unread",
    });

    chosen("sub");
    deps.agents.getSettings = async () => {
      throw new Error("EACCES");
    };
    await expect(resolve()).resolves.toMatchObject({
      status: "refused",
      reason: "unread",
    });
  });

  it("gives a project's own preset to its assistant and not to the global one", async () => {
    chosen("team");
    await expect(resolve()).resolves.toMatchObject({
      status: "ok",
      presetName: "Team",
    });
    await expect(resolve({ projectId: GLOBAL_ASSISTANT_ID })).resolves.toMatchObject({
      reason: "missing",
    });
  });

  it("reopens a conversation on what it ran on, whatever is chosen since", async () => {
    chosen("worker");
    deps.conversationPreset = async () => ({
      presetId: "sub",
      accountId: "acct-1",
    });
    await expect(resolve({ agentSessionId: "conv-1" })).resolves.toEqual({
      status: "ok",
      launch: { presetId: "sub", accountId: "acct-1", source: "custom" },
      recorded: true,
      presetName: "Subscription",
    });

    deps.conversationPreset = async () => ({ presetId: null, accountId: null });
    await expect(resolve({ agentSessionId: "conv-1" })).resolves.toMatchObject({
      launch: { presetId: null, accountId: null },
    });
  });

  it.each([
    ["preset", { presetId: "deleted", accountId: null }],
    ["account", { presetId: "sub", accountId: "acct-gone" }],
  ])("refuses a conversation whose %s is gone", async (_what, ranOn) => {
    deps.conversationPreset = async () => ranOn;
    await expect(resolve({ agentSessionId: "conv-1" })).resolves.toEqual({
      status: "refused",
      reason: "missing",
      recorded: true,
    });
  });

  it("reopens a conversation from before presets were kept as it always has", async () => {
    chosen("sub");
    const resolved = await resolve({ agentSessionId: "conv-old" });
    expect(resolved).toMatchObject({ status: "ok", recorded: false });
    expect(resolved).toHaveProperty("launch", {});
  });

  it("refuses a conversation whose record was lost, which could have run on anything", async () => {
    deps.conversationPreset = async () => "forgotten";
    await expect(resolve({ agentSessionId: "conv-1" })).resolves.toMatchObject({
      reason: "missing",
      recorded: true,
    });
  });

  it("refuses another source's preset standing under the recorded id", async () => {
    deps.agents.getProjectPresets = async () => ({ claude: [{ id: "gateway", name: "Gateway" }] });
    deps.conversationPreset = async (agentId, agentSessionId) => ({
      presetId: "gateway",
      accountId: null,
      source: agentId === "claude" && agentSessionId === "conv-team" ? "project" : "custom",
    });
    await expect(resolve({ agentSessionId: "conv-1" })).resolves.toMatchObject({
      reason: "missing",
    });
    await expect(resolve({ agentSessionId: "conv-team" })).resolves.toMatchObject({
      status: "ok",
      launch: { presetId: "gateway", source: "project" },
    });
  });

  it("refuses a conversation whose launcher is gone, before anything is stopped for it", async () => {
    const withLauncher = (launcher?: { command: string }) => async () => ({
      agents: {
        claude: {
          ...settings.agents.claude,
          customPresets: [{ id: "sub", name: "Sub", launcher }],
        },
      },
    });
    deps.conversationPreset = async () => ({
      presetId: "sub",
      accountId: null,
      launcherPresetId: "sub",
    });
    deps.agents.getSettings = withLauncher({ command: process.execPath }) as never;
    await expect(resolve({ agentSessionId: "conv-1" })).resolves.toMatchObject({ status: "ok" });
    deps.agents.getSettings = withLauncher() as never;
    await expect(resolve({ agentSessionId: "conv-1" })).resolves.toMatchObject({
      reason: "missing",
      recorded: true,
    });
  });

  it.skipIf(process.platform === "win32")(
    "looks for the launcher on the PATH the spawn will have, not only the app's",
    async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "assistant-launcher-"));
      try {
        writeFileSync(path.join(dir, "only-here-18600"), "#!/bin/sh\n", { mode: 0o755 });
        deps.agents.getSettings = (async () => ({
          agents: {
            claude: {
              customPresets: [{ id: "sub", name: "Sub", launcher: { command: "only-here-18600" } }],
            },
          },
        })) as never;
        deps.conversationPreset = async () => ({
          presetId: "sub",
          accountId: null,
          launcherPresetId: "sub",
        });
        const reopened = () => resolve({ agentSessionId: "conv-1" });

        await expect(reopened()).resolves.toMatchObject({ reason: "missing" });
        deps.launchEnvLayers = async () => ({ global: {}, project: { PATH: dir } });
        await expect(reopened()).resolves.toMatchObject({ status: "ok" });
        deps.launchEnvLayers = async () => ({ global: { PATH: dir }, project: {} });
        await expect(reopened()).resolves.toMatchObject({ status: "ok" });
        deps.launchEnvLayers = async () => ({
          global: { PATH: dir },
          project: { PATH: "/nowhere" },
        });
        await expect(reopened()).resolves.toMatchObject({ reason: "missing" });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  it("looks for the launcher under the variables of the preset the conversation ran on", async () => {
    deps.agents.getSettings = (async () => ({
      agents: {
        claude: {
          globalEnv: { PATHEXT: ".BAT", B: "2" },
          customPresets: [
            { id: "worker", name: "Worker", env: { PATHEXT: ".PS1" } },
            {
              id: "sub",
              name: "Sub",
              env: { PATHEXT: ".CMD" },
              launcher: { command: process.execPath },
            },
          ],
        },
      },
    })) as never;
    deps.launchEnvLayers = async (projectId) => ({
      global: { PATHEXT: ".EXE", C: "3" },
      project: projectId === "p1" ? { A: "1" } : ({} as Record<string, string>),
    });
    deps.conversationPreset = async () => ({
      presetId: "sub",
      accountId: null,
      launcherPresetId: "sub",
    });
    await resolve({ agentSessionId: "conv-1" });
    expect(launcherCheck.spy.mock.lastCall?.[0].launchEnv).toEqual({
      PATHEXT: ".CMD",
      A: "1",
      B: "2",
      C: "3",
    });
  });

  it("signs in with the account the chosen preset pins, and refuses one that is gone", async () => {
    const pinned = (accountId: string) => async () => ({
      agents: {
        claude: {
          ...settings.agents.claude,
          customPresets: [{ id: "sub", name: "Sub", accountId }],
        },
      },
    });
    chosen("sub");
    deps.agents.getSettings = pinned("acct-1") as never;
    await expect(resolve()).resolves.toMatchObject({
      launch: { presetId: "sub", accountId: "acct-1" },
    });
    deps.agents.getSettings = pinned("acct-gone") as never;
    await expect(resolve()).resolves.toMatchObject({ reason: "missing", recorded: false });
  });
});
