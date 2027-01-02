import { describe, expect, it } from "vitest";
import { composeAgentLaunchEnv } from "../agentLaunchPlan.js";
import { mergeTerminalLaunchEnv, spawnSourceForMcpOrigin } from "../terminalLaunchOptions.js";

describe("mergeTerminalLaunchEnv", () => {
  it("layers global under project under the launch env", () => {
    expect(
      mergeTerminalLaunchEnv({ A: "g", B: "g", C: "g" }, { B: "p", C: "p" }, { C: "l" })
    ).toEqual({ A: "g", B: "p", C: "l" });
  });

  it("leaves names that differ only in case as the separate variables they are elsewhere", () => {
    expect(mergeTerminalLaunchEnv({ http_proxy: "g" }, { HTTP_PROXY: "p" }, undefined)).toEqual({
      http_proxy: "g",
      HTTP_PROXY: "p",
    });
  });

  it("keeps the caller's value where names differing in case are one variable (#18600)", () => {
    // As the Windows spawn folds them: the last spelling read wins.
    const asWindows = (env: Record<string, string> | undefined) => {
      const folded: Record<string, string> = {};
      for (const [name, value] of Object.entries(env ?? {})) folded[name.toUpperCase()] = value;
      return folded;
    };
    const caller = { DAINTREE_MCP_TOKEN: "assistant" };
    const preset = {
      id: "p",
      name: "P",
      env: { daintree_mcp_token: "preset", Daintree_Mcp_Token: "preset" },
    };
    const launch = composeAgentLaunchEnv(
      { globalEnv: { DAINTREE_MCP_TOKEN: "agent" } },
      preset,
      caller,
      undefined
    );
    expect(asWindows(launch)).toEqual({ DAINTREE_MCP_TOKEN: "assistant" });
    expect(
      asWindows(
        mergeTerminalLaunchEnv(
          { DAINTREE_MCP_TOKEN: "global" },
          { daintree_mcp_token: "project" },
          launch
        )
      )
    ).toEqual({ DAINTREE_MCP_TOKEN: "assistant" });
  });

  it("passes the launch env through, undefined included, when no ambient layer is set", () => {
    const launch = { X: "1" };
    expect(mergeTerminalLaunchEnv({}, {}, launch)).toBe(launch);
    expect(mergeTerminalLaunchEnv(null, undefined, undefined)).toBeUndefined();
  });

  it("returns a fresh object when it merges", () => {
    const global = { A: "g" };
    const merged = mergeTerminalLaunchEnv(global, {}, undefined);
    expect(merged).toEqual({ A: "g" });
    expect(merged).not.toBe(global);
  });
});

describe("spawnSourceForMcpOrigin", () => {
  it("credits only Daintree's own assistant panel to the assistant", () => {
    expect(spawnSourceForMcpOrigin("help")).toBe("assistant");
    expect(spawnSourceForMcpOrigin("external")).toBe("mcp");
    expect(spawnSourceForMcpOrigin(undefined)).toBe("mcp");
  });
});
