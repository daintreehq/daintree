import { describe, expect, it } from "vitest";
import { reportedIncompatibleVersion } from "../cliVersionProbe.js";

const rule = { name: "Open Interpreter", fromVersion: "0.1.0" };

describe("reportedIncompatibleVersion", () => {
  it.each([
    [
      "the legacy banner with its release name",
      "Open Interpreter 0.4.3 Developer Preview",
      "0.4.3",
    ],
    [
      "the banner after a warning",
      "UserWarning: pkg_resources is deprecated\nOpen Interpreter 0.4.2\n",
      "0.4.2",
    ],
    ["the banner in colour", "\x1b[1mOpen Interpreter 0.3.14\x1b[0m\r\n", "0.3.14"],
    ["the lowest version of the other program", "Open Interpreter 0.1.0", "0.1.0"],
    ["a v prefix", "Open Interpreter v1.0.0", "1.0.0"],
  ])("reads %s", (_label, output, version) => {
    expect(reportedIncompatibleVersion(output, rule)).toBe(version);
  });

  it.each([
    ["this agent's own version under the same name", "Open Interpreter 0.0.71"],
    ["another program's line", "interpreter 0.4.3"],
    ["the name inside a sentence", "Upgrade Open Interpreter 0.4.3 with pip"],
    ["the name glued to more words", "Open Interpreters 0.4.3"],
    ["the TUI header", "Open Interpreter (v0.4.3)"],
    ["a version that isn't one", "Open Interpreter 0.4"],
    ["nothing", ""],
  ])("ignores %s", (_label, output) => {
    expect(reportedIncompatibleVersion(output, rule)).toBeNull();
  });
});
