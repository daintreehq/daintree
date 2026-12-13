import os from "node:os";
import { describe, expect, it, vi } from "vitest";
import { refuseUnsupportedLaunchVersion } from "../agentLaunchVersionGate.js";
import { generateAgentCommand } from "../../../shared/types/agentSettings.js";
import { resolveAgentLaunchBaseCommandFor } from "../../../shared/utils/agentLaunchCommand.js";
import { getEffectiveAgentConfig } from "../../../shared/config/agentRegistry.js";

const BREW = "/opt/homebrew/bin/opencode";
const NPM = "/usr/local/lib/node_modules/.bin/opencode";

/** The executables on a host and what each says it is right now, as a relink leaves them. */
function host(versions: Record<string, string | null>) {
  const asked: string[] = [];
  const read = vi.fn(async (_agentId: string, executable: string) => {
    asked.push(executable);
    return versions[executable] ?? null;
  });
  return { read, asked, versions };
}

function launch(
  base: string,
  options: {
    interactive?: boolean;
    initialPrompt?: string;
    presetArgs?: string[];
  } = {}
): string {
  return generateAgentCommand(base, {}, "opencode", options);
}

const brewBase = resolveAgentLaunchBaseCommandFor(
  "opencode",
  { state: "ready", resolvedPath: BREW } as never,
  "posix",
  undefined
);

describe("refuseUnsupportedLaunchVersion (#18472)", () => {
  it("refuses an interactive OpenCode 2 launch, naming the version and the way back", async () => {
    const { read } = host({ [BREW]: "2.5.1" });

    await expect(
      refuseUnsupportedLaunchVersion("opencode", launch(brewBase), read)
    ).rejects.toMatchObject({
      code: "AGENT_VERSION_UNSUPPORTED",
      userMessage: expect.stringContaining("OpenCode 2.5.1"),
    });
    // The registry's own fix, whole, so the person reads every way back.
    await expect(
      refuseUnsupportedLaunchVersion("opencode", launch(brewBase), read)
    ).rejects.toMatchObject({
      userMessage: expect.stringContaining(
        getEffectiveAgentConfig("opencode")!.version!.unsupportedMajorFix!
      ),
    });
  });

  it.each([
    ["a blank launch", {}],
    ["a preset's model with no prompt", { presetArgs: ["-m", "anthropic/claude-sonnet-4"] }],
    [
      "a preset's model and a prompt",
      {
        presetArgs: ["-m", "anthropic/claude-sonnet-4"],
        initialPrompt: "Fix the bug's edge",
      },
    ],
  ])("refuses %s on 2.x and starts it on 1.x", async (_name, options) => {
    const command = launch(brewBase, options);
    expect(command).toContain("--mini");

    await expect(
      refuseUnsupportedLaunchVersion("opencode", command, host({ [BREW]: "2.5.1" }).read)
    ).rejects.toMatchObject({ code: "AGENT_VERSION_UNSUPPORTED" });
    await expect(
      refuseUnsupportedLaunchVersion("opencode", command, host({ [BREW]: "1.19.4" }).read)
    ).resolves.toBeUndefined();
  });

  it("asks the executable at every launch, so a relink after discovery is seen both ways", async () => {
    const machine = host({ [BREW]: "1.19.4" });
    const command = launch(brewBase, {
      presetArgs: ["-m", "anthropic/claude-sonnet-4"],
    });

    await expect(
      refuseUnsupportedLaunchVersion("opencode", command, machine.read)
    ).resolves.toBeUndefined();
    machine.versions[BREW] = "2.5.1";
    await expect(refuseUnsupportedLaunchVersion("opencode", command, machine.read)).rejects.toThrow(
      /2\.5\.1/
    );
    machine.versions[BREW] = "1.19.4";
    await expect(
      refuseUnsupportedLaunchVersion("opencode", command, machine.read)
    ).resolves.toBeUndefined();
    expect(machine.asked).toEqual([BREW, BREW, BREW]);
  });

  it("asks the copy the command starts, not whichever one PATH reaches", async () => {
    const machine = host({
      opencode: "2.5.1",
      [BREW]: "2.5.1",
      [NPM]: "1.19.4",
    });
    const npmBase = resolveAgentLaunchBaseCommandFor(
      "opencode",
      { state: "ready", resolvedPath: NPM, chosenPath: NPM } as never,
      "posix",
      undefined
    );

    await expect(
      refuseUnsupportedLaunchVersion("opencode", launch(npmBase), machine.read)
    ).resolves.toBeUndefined();
    await expect(
      refuseUnsupportedLaunchVersion("opencode", launch("opencode"), machine.read)
    ).rejects.toMatchObject({ code: "AGENT_VERSION_UNSUPPORTED" });
    expect(machine.asked).toEqual([NPM, "opencode"]);
  });

  it("refuses a saved 1.x launch restarted after the switch to 2.x", async () => {
    const saved = `'${BREW}' --mini -m anthropic/claude-sonnet-4 -s ses_abc123`;
    const machine = host({ [BREW]: "2.5.1" });

    await expect(refuseUnsupportedLaunchVersion("opencode", saved, machine.read)).rejects.toThrow(
      /2\.5\.1/
    );
  });

  it("asks a home-relative copy by its full path", async () => {
    const home = os.homedir();
    const machine = host({ [`${home}/.opencode/bin/opencode`]: "2.0.0" });

    await expect(
      refuseUnsupportedLaunchVersion("opencode", launch("~/.opencode/bin/opencode"), machine.read)
    ).rejects.toMatchObject({ code: "AGENT_VERSION_UNSUPPORTED" });
  });

  it.each([
    ["a headless one-shot", launch(brewBase, { interactive: false, initialPrompt: "Fix it" })],
    [
      "a headless one-shot whose prompt is the flag",
      launch(brewBase, { interactive: false, initialPrompt: "--mini" }),
    ],
    [
      "a headless one-shot with a preset's model",
      launch(brewBase, {
        interactive: false,
        initialPrompt: "a --mini b",
        presetArgs: ["-m", "x/y"],
      }),
    ],
    ["a command Daintree didn't write", `env FOO=1 ${BREW} --mini`],
  ])("leaves %s alone without asking", async (_name, command) => {
    const machine = host({ [BREW]: "2.5.1" });

    await expect(
      refuseUnsupportedLaunchVersion("opencode", command, machine.read)
    ).resolves.toBeUndefined();
    expect(machine.read).not.toHaveBeenCalled();
  });

  it("refuses an interactive prompt that happens to be the one-shot's word", async () => {
    const command = launch(brewBase, { initialPrompt: "run" });

    await expect(
      refuseUnsupportedLaunchVersion("opencode", command, host({ [BREW]: "2.5.1" }).read)
    ).rejects.toMatchObject({ code: "AGENT_VERSION_UNSUPPORTED" });
  });

  it("starts a major the registry doesn't name", async () => {
    await expect(
      refuseUnsupportedLaunchVersion("opencode", launch(brewBase), host({ [BREW]: "3.0.0" }).read)
    ).resolves.toBeUndefined();
  });

  it.each([
    ["no version printed", null],
    ["a probe that failed", "throw"],
    ["text that isn't a version", "error 2"],
  ])("starts the launch when the version can't be told: %s", async (_name, answer) => {
    const read = vi.fn(async () => {
      if (answer === "throw") throw new Error("timed out");
      return answer;
    });

    await expect(
      refuseUnsupportedLaunchVersion("opencode", launch(brewBase), read)
    ).resolves.toBeUndefined();
    expect(read).toHaveBeenCalledWith("opencode", BREW);
  });

  it("never asks for an agent that declares no unsupported major", async () => {
    const read = vi.fn(async () => "2.5.1");

    await expect(
      refuseUnsupportedLaunchVersion("claude", "claude --model opus", read)
    ).resolves.toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });

  it("refuses PowerShell's call form on Windows", async () => {
    const exe = "C:\\Users\\o'brien\\scoop\\shims\\opencode.exe";
    const base = resolveAgentLaunchBaseCommandFor(
      "opencode",
      { state: "ready", resolvedPath: exe } as never,
      "windows",
      undefined
    );
    const machine = host({ [exe]: "2.5.1" });

    await expect(
      refuseUnsupportedLaunchVersion("opencode", `${base} --mini`, machine.read)
    ).rejects.toMatchObject({ code: "AGENT_VERSION_UNSUPPORTED" });
    expect(machine.asked).toEqual([exe]);
  });
});
