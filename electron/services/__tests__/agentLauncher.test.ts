import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateAgentCommand } from "../../../shared/types/agentSettings.js";
import { applyAgentLauncher } from "../../../shared/utils/agentPresetLauncher.js";
import { requireRecordedLauncher, resolveAgentLauncher } from "../agentLauncher.js";

const windows = vi.hoisted(() => ({
  refreshPath: vi.fn(async () => undefined),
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
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  });
  afterEach(() => vi.restoreAllMocks());

  const require = (launchEnv?: Record<string, string>) =>
    requireRecordedLauncher({
      agentSettings: { agents: { claude: { customPresets: [PRESET] } } },
      agentId: "claude",
      launcherPresetId: "local",
      launchEnv,
    });

  it("refuses a launcher whose executable was uninstalled", async () => {
    windows.resolveTarget.mockRejectedValue(new Error("ENOENT"));
    await expect(require()).rejects.toThrow(/Couldn't find the launcher "flynn"/);
  });

  it("looks on the launch's own PATH, or a freshly read one when it sets none", async () => {
    windows.resolveTarget.mockResolvedValue({ kind: "direct", command: "flynn.exe", args: [] });
    await require({ Path: "C:\\tools" });
    expect(windows.refreshPath).not.toHaveBeenCalled();
    const [command, { env }] = windows.resolveTarget.mock.calls[0]!;
    expect(command).toBe("flynn");
    const paths = Object.entries(env).filter(([key]) => key.toUpperCase() === "PATH");
    expect(paths.map(([, value]) => value)).toEqual(["C:\\tools"]);

    await require();
    expect(windows.refreshPath).toHaveBeenCalledTimes(1);
  });
});
