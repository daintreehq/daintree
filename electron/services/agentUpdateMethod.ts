import { constants } from "node:fs";
import { access, readFile, realpath } from "node:fs/promises";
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
    : (homebrewPlan(real) ??
        (await npmPlan(config, real)) ??
        pythonToolPlan(config, real) ??
        installerPlan(config, launchPath, nativePaths));
}

function npmPackages(config: AgentConfig): string[] {
  const names = [config.packages?.npm, config.npmGlobalPackage, config.version?.npmPackage];
  return [...new Set(names.filter((name): name is string => Boolean(name)))];
}

/**
 * A keg or cask folder belongs to the formula or cask it is named for. Node's own
 * keg is the exception: a package under it was put there by npm.
 */
function homebrewPlan(real: string): AgentUpdatePlan | null {
  const match = /^(.+?)\/(Cellar|Caskroom)\/([^/]+)\//.exec(real);
  if (!match) return null;
  const [, prefix, kind, name] = match as unknown as [string, string, string, string];
  if (/^node(@|$)/.test(name) || !PACKAGE_NAME.test(name)) return null;
  const args = `upgrade ${kind === "Caskroom" ? "--cask" : "--formula"} ${name}`;
  const brew = `${prefix}/bin/brew`;
  return {
    method: "homebrew",
    command: `brew ${args}`,
    // The Homebrew that owns the keg, not whichever PATH finds first.
    run: requiresShell(brew) || /\s/.test(brew) ? null : { command: `${brew} ${args}` },
  };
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
  const { dir, name: base } = path.win32.parse(launchPath);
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
  if (real.includes(`/uv/tools/${name}/`)) {
    const command = `uv tool upgrade ${name}`;
    return { method: "uv", command, run: { command } };
  }
  if (real.includes(`/pipx/venvs/${name}/`)) {
    const command = `pipx upgrade ${name}`;
    return { method: "pipx", command, run: { command } };
  }
  return null;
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
