import { describe, expect, it } from "vitest";
import { rendererBlocksDisplayModes } from "../agentLiveness.js";
describe("rendererBlocksDisplayModes (#18369)", () => {
  it("reads the detected agent ahead of the launched one", () => {
    expect(rendererBlocksDisplayModes({ launchAgentId: "claude", detectedAgentId: "codex" })).toBe(
      true
    );
    expect(rendererBlocksDisplayModes({ launchAgentId: "codex", detectedAgentId: "claude" })).toBe(
      false
    );
  });

  it("holds nothing against a plain terminal or an agent the renderer has no config for", () => {
    expect(rendererBlocksDisplayModes({})).toBe(false);
    expect(rendererBlocksDisplayModes({ launchAgentId: "my-plugin-agent" as never })).toBe(false);
  });
});
