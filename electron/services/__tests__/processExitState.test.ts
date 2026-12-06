import { describe, expect, it } from "vitest";
import { classifyProcessStat } from "../processExitState.js";

describe("classifyProcessStat", () => {
  it("reads macOS's exiting flag, in uninterruptible wait or not", () => {
    expect(classifyProcessStat("UE")).toBe("exiting");
    expect(classifyProcessStat("RE")).toBe("exiting");
    expect(classifyProcessStat("SE+")).toBe("exiting");
  });

  it("reads zombies and Linux's dead state as exited", () => {
    expect(classifyProcessStat("Z")).toBe("zombie");
    expect(classifyProcessStat("Z+")).toBe("zombie");
    expect(classifyProcessStat("ZE")).toBe("zombie");
    expect(classifyProcessStat("X")).toBe("zombie");
  });

  it("leaves anything else running, including Linux's ambiguous D", () => {
    expect(classifyProcessStat("S")).toBe("running");
    expect(classifyProcessStat("Ss+")).toBe("running");
    expect(classifyProcessStat("U")).toBe("running");
    expect(classifyProcessStat("D")).toBe("running");
    expect(classifyProcessStat("D+")).toBe("running");
  });
});
