import { beforeEach, describe, expect, it, vi } from "vitest";

const entry = vi.hoisted(() => vi.fn());
vi.mock("@/store/storeAccessors", () => ({ getAgentSettingsEntrySnapshot: entry }));

import { withCurrentLauncher } from "../currentLauncher";
import type { AddPanelOptions } from "../types";

const pane = (overrides: Partial<AddPanelOptions> = {}): AddPanelOptions =>
  ({
    kind: "terminal",
    launchAgentId: "claude",
    agentPresetId: "local",
    ...overrides,
  }) as AddPanelOptions;

describe("withCurrentLauncher (#18595)", () => {
  beforeEach(() => {
    entry.mockReturnValue({
      customPresets: [
        { id: "plain", name: "Plain" },
        { id: "local", name: "Local", launcher: { command: "flynn" } },
      ],
    });
  });

  it("records the launcher a saved pane's preset has gained", () => {
    expect(withCurrentLauncher(pane()).agentLauncherPresetId).toBe("local");
    expect(entry).toHaveBeenCalledWith("claude");
  });

  it("keeps what the pane already recorded", () => {
    const recorded = pane({ agentLauncherPresetId: "deleted" });
    expect(withCurrentLauncher(recorded)).toBe(recorded);
  });

  it("leaves plain launches alone", () => {
    for (const options of [
      pane({ agentPresetId: "plain" }),
      pane({ agentPresetId: "project-preset" }),
      pane({ agentPresetId: undefined }),
      pane({ launchAgentId: undefined }),
    ]) {
      expect(withCurrentLauncher(options)).toBe(options);
    }
    entry.mockReturnValue(null);
    const unread = pane();
    expect(withCurrentLauncher(unread)).toBe(unread);
  });
});
