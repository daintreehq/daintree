import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateAgentCommand } from "../../../shared/types/agentSettings.js";
import { applyAgentLauncher } from "../../../shared/utils/agentPresetLauncher.js";
import { requireRecordedLauncher, resolveAgentLauncher } from "../agentLauncher.js";

const windows = vi.hoisted(() => ({
  refreshPath: vi.fn(async (): Promise<void> => undefined),
  resolveTarget: vi.fn(),
}));
vi.mock("../../setup/windowsPath.js", () => ({
  refreshWindowsPathForSpawn: windows.refreshPath,
}));
vi.mock("../../utils/windowsCliSpawn.js", async (original) => ({
  ...(await original<typeof import("../../utils/windowsCliSpawn.js")>()),
  resolveWindowsCliTarget: windows.resolveTarget,
}));

const PRESET = {
  id: "local",
  name: "Local",
  launcher: { command: "flynn", args: ["--p", "a b"] },
};

describe.skipIf(process.platform === "win32")("resolveAgentLauncher (#18595)", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "launcher-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const install = (name: string) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' "${name}" "$@"\n`, {
      mode: 0o755,
    });
    return file;
  };
  const resolve = (
    presets: unknown[],
    ids: { presetId?: string; launcherPresetId?: string } = {
      presetId: "local",
    }
  ) =>
    resolveAgentLauncher({
      agentSettings: { agents: { claude: { customPresets: presets } } },
      agentId: "claude",
      presetId: ids.presetId,
      launcherPresetId: ids.launcherPresetId,
      env: { PATH: dir },
    });

  it("runs the launcher, its arguments, the agent's command, then the launch's own arguments", async () => {
    const flynn = install("flynn");
    install("claude");
    const launcher = await resolve([PRESET]);
    expect(launcher).toEqual({
      presetId: "local",
      executable: flynn,
      args: ["--p", "a b"],
      agentCommand: "claude",
    });

    const plain = generateAgentCommand("claude", {}, "claude", {
      initialPrompt: "it's a prompt with spaces",
    });
    const run = (command: string) =>
      execFileSync("/bin/sh", ["-c", command], {
        env: { PATH: `${dir}:/usr/bin:/bin` },
        encoding: "utf8",
      })
        .trimEnd()
        .split("\n");
    const direct = run(plain);
    expect(run(applyAgentLauncher(plain, launcher!, "posix")!)).toEqual([
      "flynn",
      "--p",
      "a b",
      ...direct,
    ]);
    expect(direct.at(-1)).toBe("it's a prompt with spaces");
    expect(run(plain)).toEqual(direct);
  });

  it("launches plain with no preset, a plain preset, or one that isn't the user's", async () => {
    await expect(resolve([PRESET], {})).resolves.toBeNull();
    await expect(resolve([{ id: "local", name: "Local" }])).resolves.toBeNull();
    await expect(resolve([PRESET], { presetId: "team" })).resolves.toBeNull();
  });

  it("refuses a launcher that isn't installed, naming it", async () => {
    await expect(resolve([PRESET])).rejects.toThrow(/Couldn't find the launcher "flynn"/);
  });

  it("refuses a malformed launcher instead of ignoring it", async () => {
    install("flynn");
    const launcher = { command: "flynn", args: [""] };
    await expect(resolve([{ ...PRESET, launcher }])).rejects.toThrow(/can't be used/);
  });

  it("refuses a pane whose launcher is gone, even with its preset id cleared", async () => {
    install("flynn");
    const marked = { launcherPresetId: "local" };
    await expect(resolve([], marked)).rejects.toThrow(/deleted/);
    await expect(resolve([{ id: "local", name: "Local" }], marked)).rejects.toThrow(
      /no longer has/
    );
    await expect(resolve([PRESET], marked)).resolves.toMatchObject({
      presetId: "local",
    });
  });
});

describe("requireRecordedLauncher on Windows (#18600)", () => {
  let dir: string;
  let installed: string;
  const savedPath = process.env.PATH;
  beforeEach(() => {
    vi.clearAllMocks();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "launcher-win-"));
    installed = path.join(dir, "flynn.exe");
    fs.writeFileSync(installed, "");
    windows.resolveTarget.mockResolvedValue({ kind: "direct", command: installed, args: [] });
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.env.PATH = savedPath;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const requireLauncher = (launchEnv?: Record<string, string>) =>
    requireRecordedLauncher({
      agentSettings: { agents: { claude: { customPresets: [PRESET] } } },
      agentId: "claude",
      launcherPresetId: "local",
      launchEnv,
      cwd: dir,
    });
  const searchedPaths = () =>
    Object.entries(windows.resolveTarget.mock.lastCall![1].env as Record<string, string>)
      .filter(([key]) => key.toUpperCase() === "PATH")
      .map(([, value]) => value);

  it("refuses a launcher that isn't on PATH", async () => {
    windows.resolveTarget.mockRejectedValue(new Error("ENOENT"));
    await expect(requireLauncher()).rejects.toThrow(/Couldn't find the launcher "flynn"/);
    expect(windows.resolveTarget).toHaveBeenCalledWith(
      "flynn",
      expect.objectContaining({ cwd: dir })
    );
  });

  it.skipIf(process.platform === "win32")("refuses a link whose target was deleted", async () => {
    const link = path.join(dir, "linked.exe");
    fs.symlinkSync(installed, link);
    windows.resolveTarget.mockResolvedValue({ kind: "direct", command: link, args: [] });
    await expect(requireLauncher()).resolves.toBeUndefined();
    fs.rmSync(installed);
    await expect(requireLauncher()).rejects.toThrow(/Couldn't find/);
  });

  it("refuses one a PATH listing still names after its file was deleted", async () => {
    await expect(requireLauncher()).resolves.toBeUndefined();
    windows.resolveTarget.mockResolvedValue({ kind: "batch", file: installed });
    await expect(requireLauncher()).resolves.toBeUndefined();
    fs.rmSync(installed);
    await expect(requireLauncher()).rejects.toThrow(/Couldn't find/);
    windows.resolveTarget.mockResolvedValue({ kind: "direct", command: installed, args: [] });
    await expect(requireLauncher()).rejects.toThrow(/Couldn't find/);
  });

  it("refuses one a folder now stands in for", async () => {
    fs.rmSync(installed);
    fs.mkdirSync(installed);
    await expect(requireLauncher()).rejects.toThrow(/Couldn't find/);
  });

  it("looks on the launch's own PATH, or the freshly read one when it sets none", async () => {
    windows.refreshPath.mockImplementation(async () => {
      process.env.PATH = "C:\\fresh";
    });
    await requireLauncher({ Path: "C:\\tools" });
    expect(windows.refreshPath).not.toHaveBeenCalled();
    expect(searchedPaths()).toEqual(["C:\\tools"]);

    await requireLauncher();
    expect(searchedPaths()).toEqual(["C:\\fresh"]);
  });
});
