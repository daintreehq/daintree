import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CliAvailabilitySnapshot } from "@shared/types";
import { ClientAppError } from "@/utils/clientAppError";
import { cliAvailabilityClient } from "../cliAvailabilityClient";

const electron = {
  cliAvailability: { snapshot: vi.fn() },
  system: {
    getCliAvailability: vi.fn(),
    refreshCliAvailability: vi.fn(),
    getAgentCliDetails: vi.fn(),
  },
};

const snapshot: CliAvailabilitySnapshot = {
  availability: { claude: "ready" },
  details: { claude: { state: "ready", resolvedPath: "/bin/claude", via: "which" } },
  checkedAt: 5_000,
  revision: 2,
  hostRunId: "host-1",
};

describe("cliAvailabilityClient.snapshot (#18466)", () => {
  beforeEach(() => {
    vi.stubGlobal("window", { electron });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it("answers with the host's versioned check", async () => {
    electron.cliAvailability.snapshot.mockResolvedValue(snapshot);

    await expect(cliAvailabilityClient.snapshot("refresh")).resolves.toEqual(snapshot);
    expect(electron.cliAvailability.snapshot).toHaveBeenCalledWith("refresh");
    expect(electron.system.refreshCliAvailability).not.toHaveBeenCalled();
  });

  it.each(["CHANNEL_NOT_REMOTABLE", "HOST_BUILD_SKEW"] as const)(
    "reads a host on an older build the way it answers (%s)",
    async (code) => {
      electron.cliAvailability.snapshot.mockRejectedValue(new ClientAppError(code, "unknown"));
      electron.system.refreshCliAvailability.mockResolvedValue({ claude: "missing" });
      electron.system.getCliAvailability.mockResolvedValue({ claude: "ready" });
      electron.system.getAgentCliDetails.mockRejectedValue(new Error("blip"));

      const before = Date.now();
      const refreshed = await cliAvailabilityClient.snapshot("refresh");
      expect(refreshed).toMatchObject({
        availability: { claude: "missing" },
        details: null,
        revision: null,
      });
      // The check it asked for ran just now; a read can't say when its check ran.
      expect(refreshed.checkedAt).toBeGreaterThanOrEqual(before);
      await expect(cliAvailabilityClient.snapshot("read")).resolves.toEqual({
        availability: { claude: "ready" },
        details: null,
        checkedAt: null,
        revision: null,
      });
    }
  );

  it("passes any other failure on", async () => {
    electron.cliAvailability.snapshot.mockRejectedValue(
      new ClientAppError("INTERNAL", "CLI detection isn't available")
    );

    await expect(cliAvailabilityClient.snapshot("read")).rejects.toThrow(
      "CLI detection isn't available"
    );
    expect(electron.system.getCliAvailability).not.toHaveBeenCalled();
  });
});
