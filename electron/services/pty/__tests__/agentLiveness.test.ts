import { describe, expect, it } from "vitest";
import { mirrorMayDifferFromViews, rendererBlocksDisplayModes } from "../agentLiveness.js";
describe("rendererBlocksDisplayModes (#18369)", () => {
  it("reads the detected agent ahead of the launched one", () => {
    expect(rendererBlocksDisplayModes({ launchAgentId: "claude", detectedAgentId: "codex" })).toBe(
      true
    );
    expect(rendererBlocksDisplayModes({ launchAgentId: "codex", detectedAgentId: "claude" })).toBe(
      false
    );
  });

  it("counts an agent that blocks mouse reporting alone", () => {
    expect(rendererBlocksDisplayModes({ detectedAgentId: "copilot" })).toBe(true);
  });

  it("holds nothing against a plain terminal or an agent the renderer has no config for", () => {
    expect(rendererBlocksDisplayModes({})).toBe(false);
    expect(rendererBlocksDisplayModes({ launchAgentId: "my-plugin-agent" as never })).toBe(false);
  });
});

describe("mirrorMayDifferFromViews (#18369)", () => {
  it("holds for the rest of the pty once a display-blocking agent ran there", () => {
    expect(mirrorMayDifferFromViews({ detectedAgentId: "claude" })).toBe(false);
    expect(mirrorMayDifferFromViews({ detectedAgentId: "codex" })).toBe(true);
    expect(mirrorMayDifferFromViews({ everBlockedDisplayModes: true })).toBe(true);
    expect(
      mirrorMayDifferFromViews({ detectedAgentId: "claude", everBlockedDisplayModes: true })
    ).toBe(true);
  });
});
