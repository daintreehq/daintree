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
import { config as opencode } from "../../../shared/config/agents/opencode.js";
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

  /** What Homebrew leaves: its `brew`, and a receipt naming the tap. */
  function homebrew(receipt: string, tap: string): void {
    mkdirSync(path.join(root, "bin"), { recursive: true });
    writeFileSync(path.join(root, "bin/brew"), "", { mode: 0o755 });
    mkdirSync(path.dirname(path.join(root, receipt)), { recursive: true });
    writeFileSync(path.join(root, receipt), JSON.stringify({ source: { tap } }));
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
    expect(result?.run?.command).toBe("npm install -g @openai/codex@latest");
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
    homebrew("Cellar/gemini-cli/1.0.0/INSTALL_RECEIPT.json", "homebrew/core");
    const launcher = install(
      "bin/gemini",
      "Cellar/gemini-cli/1.0.0/libexec/lib/node_modules/@google/gemini-cli/dist/index.js"
    );
    const result = await plan(gemini, launcher);
    expect(result?.method).toBe("homebrew");
    expect(result?.command).toBe(`${root}/bin/brew upgrade --formula gemini-cli`);
    expect(result?.run?.command).toBe(`${root}/bin/brew upgrade --formula gemini-cli`);
  });

  it("updates a cask as the cask it was installed as", async () => {
    homebrew("Caskroom/claude-code@latest/.metadata/INSTALL_RECEIPT.json", "homebrew/cask");
    const launcher = install("bin/claude", "Caskroom/claude-code@latest/2.0.0/claude");
    const command = `${root}/bin/brew upgrade --cask claude-code@latest`;
    expect(await plan(claude, launcher)).toMatchObject({ command, run: { command } });
  });

  it("upgrades from the tap it came from, and not a namesake Daintree doesn't support", async () => {
    const launcher = install("bin/opencode", "Cellar/opencode/1.0.0/bin/opencode");
    const receipt = "Cellar/opencode/1.0.0/INSTALL_RECEIPT.json";
    homebrew(receipt, "anomalyco/tap");
    const command = `${root}/bin/brew upgrade --formula anomalyco/tap/opencode`;
    expect(await plan(opencode, launcher)).toMatchObject({ command, run: { command } });
    homebrew(receipt, "homebrew/core");
    expect(await plan(opencode, launcher)).toBeNull();
  });

  it("takes a folder merely called Cellar for nothing", async () => {
    const launcher = install("bin/claude", "Cellar/wrapper/1/bin/claude");
    mkdirSync(path.join(root, "bin"), { recursive: true });
    writeFileSync(path.join(root, "bin/brew"), "", { mode: 0o755 });
    expect(await plan(claude, launcher)).toBeNull();
  });

  it("doesn't upgrade Node for an agent npm put in Node's own keg", async () => {
    homebrew("Cellar/node@22/22.1.0/INSTALL_RECEIPT.json", "homebrew/core");
    const launcher = install(
      "bin/codex",
      "Cellar/node@22/22.1.0/lib/node_modules/@openai/codex/bin/codex.js"
    );
    expect(await plan(codex, launcher)).toBeNull();
  });

  it.each([
    ["uv", "x/uv/tools", "aider-chat", "uv tool upgrade aider-chat", "UV_TOOL_DIR"],
    ["pipx", "x/pipx", "venvs/aider-chat", "pipx upgrade aider-chat", "PIPX_HOME"],
  ])("updates a %s tool in the folder that holds it", async (method, home, tool, command, name) => {
    const launcher = install(".local/bin/aider", `${home}/${tool}/bin/aider`);
    const folder = path.join(root, home);
    expect(await plan(aider, launcher)).toEqual({
      method,
      command: `${name}=${folder} ${command}`,
      run: { command, env: { [name]: folder } },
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

describe("resolveAgentUpdatePlan on Windows", () => {
  const original = process.platform;
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "agent-update-win-")));
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  });
  afterEach(() => {
    Object.defineProperty(process, "platform", { value: original, configurable: true });
    rmSync(root, { recursive: true, force: true });
  });

  it.skipIf(original === "win32")("tells npm's shim from a binary beside it", async () => {
    const at = (ext: string) => `${root}\\codex${ext}`;
    writeFileSync(at(".cmd"), '"%_prog%" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*');
    writeFileSync(at(".exe"), "");
    try {
      expect(await resolveAgentUpdatePlan(codex, at(".cmd"), [])).toMatchObject({
        method: "npm",
        run: { command: "npm install -g @openai/codex@latest", env: { npm_config_prefix: root } },
      });
      expect(await resolveAgentUpdatePlan(codex, at(".exe"), [])).toBeNull();
    } finally {
      rmSync(at(".cmd"));
      rmSync(at(".exe"));
    }
  });
});
