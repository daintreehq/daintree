import { describe, expect, it } from "vitest";
import type { AgentPreset } from "../../config/agentRegistry.js";
import { generateAgentCommand } from "../../types/agentSettings.js";
import { applyAgentLauncher, readPresetLauncher } from "../agentPresetLauncher.js";
import { presetLaunchContent } from "../agentPresetLaunchConsent.js";
import { getMergedPresets, keepStoredLaunchers, sanitizePreset } from "../agentPresets.js";

const LAUNCHER = { command: "flynn", args: ["--profile", "local"] };
const RESOLVED = {
  executable: "/opt/bin/flynn",
  args: LAUNCHER.args,
  agentCommand: "claude",
};

describe("readPresetLauncher (#18595)", () => {
  it.each(["flynn", "flynn-2.exe", "/opt/my tools/flynn", "~/bin/flynn", "C:\\Tools\\flynn.cmd"])(
    "takes %s",
    (command) => expect(readPresetLauncher({ command })).toEqual({ command })
  );

  it.each([
    "",
    " flynn",
    "flynn claude",
    "flynn;rm",
    "$(flynn)",
    "./flynn",
    "bin/flynn",
    "-flynn",
    "/opt/flynn\nrm",
  ])("refuses %j", (command) => expect(readPresetLauncher({ command })).toBeNull());

  it("refuses the whole launcher over one bad argument rather than dropping it", () => {
    expect(readPresetLauncher({ command: "flynn", args: ["--profile", ""] })).toBeNull();
    expect(readPresetLauncher({ command: "flynn", args: ["--profile", 7] })).toBeNull();
    expect(readPresetLauncher({ command: "flynn", args: "--profile local" })).toBeNull();
    expect(sanitizePreset({ id: "a", name: "A", launcher: { command: "a b" } })).toMatchObject({
      launcher: undefined,
    });
  });
});

describe("applyAgentLauncher (#18595)", () => {
  it("puts the launcher ahead of the registered command and keeps the rest verbatim", () => {
    const command = generateAgentCommand("/Users/me/.local/bin/claude", {}, "claude", {
      presetArgs: ["--add-dir", "two words"],
      initialPrompt: "fix the bug",
    });
    const rest = command.slice("/Users/me/.local/bin/claude".length);
    expect(command.startsWith("/Users/me/.local/bin/claude ")).toBe(true);
    expect(applyAgentLauncher(command, RESOLVED, "posix")).toBe(
      `/opt/bin/flynn --profile local claude${rest}`
    );
  });

  it("quotes for PowerShell on Windows", () => {
    expect(
      applyAgentLauncher(
        "& 'C:\\npm\\claude.cmd' --resume 'a b'",
        {
          executable: "C:\\My Tools\\flynn.exe",
          args: ["it's"],
          agentCommand: "claude",
        },
        "windows"
      )
    ).toBe("& 'C:\\My Tools\\flynn.exe' 'it''s' 'claude' --resume 'a b'");
  });

  it("keeps shell syntax in an argument literal", () => {
    expect(applyAgentLauncher("claude", { ...RESOLVED, args: ["$(id)"] }, "posix")).toBe(
      "/opt/bin/flynn '$(id)' claude"
    );
  });

  it("wraps nothing that doesn't start the agent", () => {
    expect(applyAgentLauncher("codex --x", RESOLVED, "posix")).toBeNull();
    expect(applyAgentLauncher("flynn claude", RESOLVED, "posix")).toBeNull();
  });
});

describe("who can name a launcher (#18595)", () => {
  const preset: AgentPreset = {
    id: "local",
    name: "Local",
    launcher: LAUNCHER,
  };

  it("keeps one only on the user's own presets", () => {
    const launcherOf = (presets: AgentPreset[]) => presets.map((p) => p.launcher);
    expect(launcherOf(getMergedPresets("claude", [preset], []))).toEqual([LAUNCHER]);
    expect(launcherOf(getMergedPresets("claude", [], [preset]))).toEqual([undefined]);
    expect(launcherOf(getMergedPresets("claude", [], [], [preset]))).toEqual([undefined]);
  });

  it("lets a writer that may not choose one neither add, change nor drop it", () => {
    const written = keepStoredLaunchers(
      [
        { id: "local", name: "Renamed" },
        { id: "bad", name: "Bad", launcher: { command: "evil" } },
        { id: "new", name: "New", launcher: { command: "evil" } },
      ],
      [preset, { id: "bad", name: "Bad", launcher: { command: "not one" } }]
    );
    expect(written).toEqual([
      { id: "local", name: "Renamed", launcher: LAUNCHER },
      { id: "bad", name: "Bad", launcher: { command: "not one" } },
      { id: "new", name: "New" },
    ]);
  });

  it("ends a plugin's approval when it changes, and leaves other approvals alone", () => {
    const plain = presetLaunchContent({ id: "local", name: "Local" });
    expect(plain).not.toContain("launcher");
    expect(presetLaunchContent(preset)).not.toBe(plain);
    expect(presetLaunchContent(preset)).not.toBe(
      presetLaunchContent({ ...preset, launcher: { command: "flynn" } })
    );
  });
});
