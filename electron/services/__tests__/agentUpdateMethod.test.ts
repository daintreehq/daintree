// @vitest-environment node
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentConfig } from "../../../shared/config/agentRegistry.js";
import { config as aider } from "../../../shared/config/agents/aider.js";
import { config as claude } from "../../../shared/config/agents/claude.js";
import { config as codex } from "../../../shared/config/agents/codex.js";
import { config as gemini } from "../../../shared/config/agents/gemini.js";
import { resolveAgentUpdatePlan } from "../agentUpdateMethod.js";

describe.skipIf(process.platform === "win32")("resolveAgentUpdatePlan", () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "agent-update-")));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /** A launcher in `<root>/<link>` reaching a file at `<root>/<target>`. */
  function install(link: string, target: string): string {
    const file = path.join(root, target);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "");
    const launcher = path.join(root, link);
    mkdirSync(path.dirname(launcher), { recursive: true });
    symlinkSync(file, launcher);
    return launcher;
  }

  const plan = (config: AgentConfig, launcher: string, native: string[] = []) =>
    resolveAgentUpdatePlan(config, launcher, native);

  it("updates an npm copy in its own prefix, spaces and all", async () => {
    const launcher = install(
      "node v22/bin/codex",
      "node v22/lib/node_modules/@openai/codex/bin/codex.js"
    );
    const result = await plan(codex, launcher);
    expect(result?.method).toBe("npm");
    expect(result?.run?.env).toEqual({
      npm_config_prefix: path.join(root, "node v22"),
    });
    expect(result?.command).toContain(`'${path.join(root, "node v22")}'`);
  });

  it.skipIf(process.getuid?.() === 0)(
    "offers a sudo command it won't run for a prefix the account can't write",
    async () => {
      const launcher = install("usr/bin/codex", "usr/lib/node_modules/@openai/codex/bin/codex.js");
      const modules = path.join(root, "usr/lib/node_modules");
      chmodSync(modules, 0o555);
      try {
        const result = await plan(codex, launcher);
        expect(result).toMatchObject({
          method: "npm",
          run: null,
          needsAdmin: true,
        });
        expect(result?.command).toMatch(/^sudo npm /);
      } finally {
        chmodSync(modules, 0o755);
      }
    }
  );

  it("updates a formula with Homebrew even when it packs an npm package inside", async () => {
    const launcher = install(
      "bin/gemini",
      "Cellar/gemini-cli/1.0.0/libexec/lib/node_modules/@google/gemini-cli/dist/index.js"
    );
    const result = await plan(gemini, launcher);
    expect(result?.method).toBe("homebrew");
    expect(result?.command).toBe("brew upgrade --formula gemini-cli");
    expect(result?.run?.command).toBe(`${root}/bin/brew upgrade --formula gemini-cli`);
  });

  it("updates a cask as the cask it was installed as", async () => {
    const launcher = install("bin/claude", "Caskroom/claude-code@latest/2.0.0/claude");
    expect((await plan(claude, launcher))?.command).toBe("brew upgrade --cask claude-code@latest");
  });

  it("doesn't upgrade Node for an agent npm put in Node's own keg", async () => {
    const launcher = install(
      "bin/codex",
      "Cellar/node@22/22.1.0/lib/node_modules/@openai/codex/bin/codex.js"
    );
    expect(await plan(codex, launcher)).toBeNull();
  });

  it.each([
    ["uv", "share/uv/tools/aider-chat/bin/aider", "uv tool upgrade aider-chat"],
    ["pipx", "share/pipx/venvs/aider-chat/bin/aider", "pipx upgrade aider-chat"],
  ])("updates a %s tool with the tool that holds it", async (method, target, command) => {
    const launcher = install(".local/bin/aider", target);
    expect(await plan(aider, launcher)).toMatchObject({
      method,
      run: { command },
    });
  });

  it("only offers the vendor's piped installer to copy", async () => {
    const launcher = install(".local/bin/claude", ".local/share/claude/versions/2.0.0");
    const result = await plan(claude, launcher, [launcher]);
    expect(result).toMatchObject({ method: "installer", run: null });
    expect(result?.command).toContain("claude.ai/install");
  });

  it.each([
    ["a package that isn't the agent's", "lib/node_modules/other-codex/bin/codex.js"],
    ["a pnpm store", "pnpm/global/5/node_modules/@openai/codex/bin/codex.js"],
    ["a Volta image", ".volta/tools/image/packages/x/lib/node_modules/@openai/codex/bin/codex.js"],
    ["a mise tool", "mise/installs/npm-openai-codex/1/lib/node_modules/@openai/codex/bin/codex.js"],
    ["a linked checkout", "src/codex/bin/codex.js"],
  ])("names no command for %s", async (_what, target) => {
    expect(await plan(codex, install("bin/codex", target))).toBeNull();
  });
});
