import { constants } from "node:fs";
import { access, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { AgentConfig, AgentInstallBlock } from "../../shared/config/agentRegistry.js";
import type { AgentUpdateMethod } from "../../shared/types/ipc/agentUpdates.js";
import { requiresShell } from "../../shared/utils/installCommand.js";

export interface AgentUpdatePlan {
  method: AgentUpdateMethod;
  /** As a person would type it. */
  command: string;
  /** What Daintree runs, or null when it's only to copy. */
  run: { command: string; env?: Record<string, string> } | null;
  needsAdmin?: true;
}

const PACKAGE_NAME = /^[A-Za-z0-9][A-Za-z0-9@+._-]*$/;

/**
 * Prefixes whose `lib/node_modules` another tool owns and versions: npm writing
 * there would change files that tool believes it placed.
 */
const MANAGED_NPM_PREFIX =
  /\/nix\/store\/|\/\.volta\/|\/mise\/installs\/npm-|\/asdf\/installs\/npm-/;

/**
 * How to update the copy of an agent's CLI at `launchPath`, read from where its
 * files really are, never from which installers the agent supports: the wrong one
 * would leave this copy alone and add a second. Null when they don't say.
 */
export async function resolveAgentUpdatePlan(
  config: AgentConfig,
  launchPath: string,
  /** The registry's native install locations, expanded for this machine. */
  nativePaths: readonly string[]
): Promise<AgentUpdatePlan | null> {
  let real: string;
  try {
    real = await realpath(launchPath);
  } catch {
    return null;
  }
  return process.platform === "win32"
    ? ((await windowsNpmPlan(config, launchPath)) ??
        wingetPlan(config, real) ??
        installerPlan(config, launchPath, nativePaths))
    : ((await homebrewPlan(config, real)) ??
        (await npmPlan(config, real)) ??
        pythonToolPlan(config, real) ??
        installerPlan(config, launchPath, nativePaths));
}

function npmPackages(config: AgentConfig): string[] {
  const names = [config.packages?.npm, config.npmGlobalPackage, config.version?.npmPackage];
  return [...new Set(names.filter((name): name is string => Boolean(name)))];
}

/**
 * A keg or cask with Homebrew's own receipt, upgraded from the tap the receipt
 * names: the same name in another tap can be another program. Node's own keg is
 * the exception, since a package under it was put there by npm.
 */
async function homebrewPlan(config: AgentConfig, real: string): Promise<AgentUpdatePlan | null> {
  const match = /^(.+?)\/(Cellar|Caskroom)\/([^/]+)\/([^/]+)\//.exec(real);
  if (!match) return null;
  const [, prefix, kind, name, version] = match as unknown as [
    string,
    string,
    string,
    string,
    string,
  ];
  if (/^node(@|$)/.test(name) || !PACKAGE_NAME.test(name)) return null;
  const tap = await receiptTap(
    `${prefix}/${kind}/${name}/${kind === "Cellar" ? version : ".metadata"}/INSTALL_RECEIPT.json`
  );
  if (!tap) return null;
  const fullName = /^homebrew\/(core|cask)$/.test(tap) ? name : `${tap}/${name}`;
  // Where the registry names a tap, the same name from elsewhere is a release
  // line Daintree doesn't support (Homebrew's own `opencode` is version 2).
  const expected = config.update?.brew?.split(" ").at(-1);
  if (expected?.endsWith(`/${name}`) && expected !== fullName) return null;
  const args = `upgrade ${kind === "Caskroom" ? "--cask" : "--formula"} ${fullName}`;
  const brew = `${prefix}/bin/brew`;
  try {
    await access(brew, constants.X_OK);
  } catch {
    return null;
  }
  return {
    method: "homebrew",
    command: `${quoteForShell(brew)} ${args}`,
    // The Homebrew that owns the keg, not whichever PATH finds first.
    run: requiresShell(brew) || /\s/.test(brew) ? null : { command: `${brew} ${args}` },
  };
}

async function receiptTap(file: string): Promise<string | null> {
  try {
    const receipt = JSON.parse(await readFile(file, "utf8")) as { source?: { tap?: unknown } };
    const tap = receipt.source?.tap;
    return typeof tap === "string" && /^[\w.-]+\/[\w.-]+$/.test(tap) ? tap : null;
  } catch {
    return null;
  }
}

async function npmPlan(config: AgentConfig, real: string): Promise<AgentUpdatePlan | null> {
  const marker = "/lib/node_modules/";
  const at = real.indexOf(marker);
  if (at <= 0) return null;
  const prefix = real.slice(0, at);
  if (MANAGED_NPM_PREFIX.test(`${prefix}/`) || /\/Cellar\//.test(prefix)) return null;
  const inside = real.slice(at + marker.length);
  const name = npmPackages(config).find((candidate) => inside.startsWith(`${candidate}/`));
  if (!name) return null;
  // The prefix is npm's to write, and a system Node keeps it root-owned.
  const writable = (
    await Promise.all([isWritable(`${prefix}/lib/node_modules`), isWritable(`${prefix}/bin`)])
  ).every(Boolean);
  return npmUpdate(prefix, name, writable);
}

/** npm's Windows launcher sits in the prefix and names the package script it starts. */
async function windowsNpmPlan(
  config: AgentConfig,
  launchPath: string
): Promise<AgentUpdatePlan | null> {
  const { dir, name: base, ext } = path.win32.parse(launchPath);
  // An `.exe` of the same name beside the shim is another copy.
  if (!["", ".cmd", ".ps1"].includes(ext.toLowerCase())) return null;
  let shim: string;
  try {
    shim = await readFile(`${dir}\\${base}.cmd`, "utf8");
  } catch {
    return null;
  }
  const name = npmPackages(config).find((candidate) =>
    shim.includes(`%dp0%\\node_modules\\${candidate.replace(/\//g, "\\")}\\`)
  );
  return name ? npmUpdate(dir, name, true) : null;
}

function npmUpdate(prefix: string, name: string, writable: boolean): AgentUpdatePlan {
  const typed = `npm install -g --prefix ${quoteForShell(prefix)} ${name}@latest`;
  if (!writable) {
    return {
      method: "npm",
      command: `sudo ${typed}`,
      run: null,
      needsAdmin: true,
    };
  }
  return {
    method: "npm",
    command: typed,
    // By environment rather than `--prefix`, which would have to survive being
    // split on spaces and, on Windows, cmd.exe.
    run: {
      command: `npm install -g ${name}@latest`,
      env: { npm_config_prefix: prefix },
    },
  };
}

/** uv and pipx give each tool a virtual environment named for its package. */
function pythonToolPlan(config: AgentConfig, real: string): AgentUpdatePlan | null {
  const name = config.packages?.pypi;
  if (!name) return null;
  const share = path.join(homedir(), ".local/share");
  const uv = real.indexOf(`/uv/tools/${name}/`);
  if (uv > 0) {
    const root = real.slice(0, uv + "/uv/tools".length);
    return toolPlan("uv", `uv tool upgrade ${name}`, "UV_TOOL_DIR", root, [`${share}/uv/tools`]);
  }
  const pipx = real.indexOf(`/pipx/venvs/${name}/`);
  if (pipx > 0) {
    const root = real.slice(0, pipx + "/pipx".length);
    return toolPlan("pipx", `pipx upgrade ${name}`, "PIPX_HOME", root, [
      `${share}/pipx`,
      path.join(homedir(), ".local/pipx"),
    ]);
  }
  return null;
}

/** Pointed at the folder this copy is in: the tool's default may hold another. */
function toolPlan(
  method: "uv" | "pipx",
  command: string,
  variable: string,
  root: string,
  defaults: string[]
): AgentUpdatePlan {
  return {
    method,
    command: defaults.includes(root) ? command : `${variable}=${quoteForShell(root)} ${command}`,
    run: { command, env: { [variable]: root } },
  };
}

/** A WinGet link resolves into a package folder named `<id>_<source>`. */
function wingetPlan(config: AgentConfig, real: string): AgentUpdatePlan | null {
  const id =
    config.packages?.winget ??
    config.install?.byOs?.windows
      ?.flatMap((block) => block.commands ?? [])
      .map((command) => /^winget install .*--id (\S+)/.exec(command)?.[1])
      .find(Boolean);
  if (!id || !real.toLowerCase().includes(`\\winget\\packages\\${id.toLowerCase()}_`)) return null;
  const command = `winget upgrade --id ${id} -e --source winget --accept-source-agreements --accept-package-agreements`;
  return { method: "winget", command, run: { command } };
}

/** The vendor's own installer, which places its CLI at a path the registry declares. */
function installerPlan(
  config: AgentConfig,
  launchPath: string,
  nativePaths: readonly string[]
): AgentUpdatePlan | null {
  const windows = process.platform === "win32";
  const normal = (value: string) => (windows ? value.toLowerCase() : value);
  if (!nativePaths.some((entry) => normal(entry) === normal(launchPath))) return null;
  const declared = windows ? config.update?.powershell : config.update?.curl;
  const byOs = config.install?.byOs;
  const blocks: AgentInstallBlock[] | undefined = windows
    ? byOs?.windows
    : process.platform === "darwin"
      ? byOs?.macos
      : byOs?.linux;
  const command =
    declared ??
    blocks?.find((block) => block.commands?.length === 1 && requiresShell(block.commands[0]!))
      ?.commands?.[0];
  return command ? { method: "installer", command, run: null } : null;
}

async function isWritable(folder: string): Promise<boolean> {
  try {
    await access(folder, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function quoteForShell(value: string): string {
  if (process.platform === "win32") return /\s/.test(value) ? `"${value}"` : value;
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}
