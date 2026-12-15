import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  pty: null as unknown,
  spawnHostAssistantLive: vi.fn(),
  releaseUnstartedLane: vi.fn(async () => true),
  revokeSession: vi.fn(async () => {}),
}));

vi.mock("electron", () => ({ app: { getPath: () => "/user-data" } }));
vi.mock("../../HelpSessionService.js", () => ({
  helpSessionService: {
    releaseUnstartedLane: mocks.releaseUnstartedLane,
    revokeSession: mocks.revokeSession,
  },
}));
vi.mock("../../ProjectStore.js", () => ({ projectStore: {} }));
vi.mock("../../../window/serviceRefs.js", () => ({
  getPtyClient: () => mocks.pty,
  getCliAvailabilityServiceRef: () => null,
  getAgentModelCatalogService: () => null,
  getAgentVersionService: () => null,
}));
vi.mock("../../viewless/index.js", () => ({
  spawnHostAssistantLive: mocks.spawnHostAssistantLive,
}));
vi.mock("../../../store.js", () => ({ store: { get: () => undefined } }));
vi.mock("../../agentDefaults.js", () => ({ readAgentDefaults: () => ({}) }));

import { liveAssistantLaunchDeps } from "../assistantLaunch.js";

const PROJECT = { id: "proj-1", path: "/repos/one" };
const SPEC = {
  terminalId: "terminal-1",
  agentId: "copilot",
  cwd: "/sessions/one",
  env: {},
  prompt: "",
  agentLaunchFlags: [],
};

describe("liveAssistantLaunchDeps (#18497)", () => {
  it("reports the code PtyClient refused the spawn with, as it reports it inside the handler", async () => {
    const pty = new EventEmitter();
    mocks.pty = pty;
    mocks.spawnHostAssistantLive.mockImplementationOnce(async () => {
      pty.emit("spawn-result", SPEC.terminalId, {
        success: false,
        id: SPEC.terminalId,
        error: { code: "PENDING_SPAWNS_CAPPED", message: "cap" },
      });
      return true;
    });
    const deps = await liveAssistantLaunchDeps();

    await expect(deps.spawn(PROJECT, SPEC)).resolves.toEqual({
      started: false,
      code: "PENDING_SPAWNS_CAPPED",
    });
  });

  it("gives an unstarted lane back through the help sessions", async () => {
    const deps = await liveAssistantLaunchDeps();

    await expect(deps.releaseUnstarted?.("session-1")).resolves.toBe(true);
    expect(mocks.releaseUnstartedLane).toHaveBeenCalledExactlyOnceWith("session-1");
  });
});
