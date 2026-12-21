import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

const sendCliRequest = vi.hoisted(() => vi.fn());
vi.mock("../ipc/client.js", () => ({ sendCliRequest }));

import { runAgentSettingsGet, runAgentSettingsPatch } from "../commands/agentSettings.js";

const reply = { agentId: "claude", customPresets: [], globalEnvNames: [] };
let dir: string;

beforeEach(async () => {
  sendCliRequest.mockReset().mockResolvedValue(reply);
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "daintree-agent-settings-"));
});

afterEach(() => fs.rm(dir, { recursive: true, force: true }));

async function patchFile(contents: string): Promise<string> {
  const file = path.join(dir, "patch.json");
  await fs.writeFile(file, contents);
  return file;
}

describe("agent-settings", () => {
  it("reads one agent", async () => {
    await expect(runAgentSettingsGet("codex")).resolves.toEqual(reply);
    expect(sendCliRequest).toHaveBeenCalledWith("plugin.agentSettings.get", {
      agentId: "claude",
    });
  });

  it("sends a patch from a file, byte-order mark and all", async () => {
    const file = await patchFile('\uFEFF{"globalEnv":{"A":"1","B":null}}');
    await expect(runAgentSettingsPatch("claude", { file })).resolves.toEqual(reply);
    expect(sendCliRequest).toHaveBeenCalledWith("plugin.agentSettings.patch", {
      agentId: "claude",
      globalEnv: { A: "1", B: null },
    });
  });

  it("sends a patch from stdin", async () => {
    const stdin = Readable.from(['{"agentId":"claude","globalEnv":', '{"A":"1"}}']);
    await runAgentSettingsPatch("claude", { file: "-", stdin });
    expect(sendCliRequest).toHaveBeenCalledWith("plugin.agentSettings.patch", {
      agentId: "claude",
      globalEnv: { A: "1" },
    });
  });

  it.each([
    ['{"globalEnv":{"A":s3cret}}', /isn't valid JSON$/],
    ["[]", /must be a JSON object/],
    ["null", /must be a JSON object/],
    ['{"agentId":"codex","globalEnv":{}}', /names another agent/],
  ])("sends nothing for %s", async (contents, message) => {
    const error = await runAgentSettingsPatch("claude", {
      file: await patchFile(contents),
    }).then(
      () => undefined,
      (err: Error) => err
    );
    expect(error?.message).toMatch(message);
    expect(error?.message).not.toContain("s3cret");
    expect(sendCliRequest).not.toHaveBeenCalled();
  });

  it("says when Daintree is too old, and passes any other refusal on", async () => {
    sendCliRequest.mockRejectedValueOnce(new Error("Unknown method: plugin.agentSettings.get"));
    await expect(runAgentSettingsGet("claude")).rejects.toThrow(/too old/);
    sendCliRequest.mockRejectedValueOnce(new Error("Unknown method: plugin.agentSettings.patch"));
    const file = await patchFile('{"globalEnv":{"A":"1"}}');
    await expect(runAgentSettingsPatch("claude", { file })).rejects.toThrow(/too old/);
    sendCliRequest.mockRejectedValueOnce(new Error("Nothing was changed."));
    await expect(runAgentSettingsGet("claude")).rejects.toThrow("Nothing was changed.");
  });
});
