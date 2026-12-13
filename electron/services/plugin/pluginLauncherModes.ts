import fs from "node:fs/promises";
import path from "node:path";
import { isOutsidePluginDir } from "./pluginManifestAssetFiles.js";

interface LauncherManifest {
  contributes?: {
    agents?: ReadonlyArray<{ command: string }>;
    mcpServers?: ReadonlyArray<{ command: string }>;
  };
}

/** Matches the token the agent validator and the MCP supervisor substitute. */
const SETTINGS_TOKEN = /\$\{settings:[^}]*\}/;

/**
 * The plugin-relative file a `./` command names, or null when the command is
 * a PATH name, carries a `${settings:*}` token resolved only at spawn, or
 * isn't a plain POSIX path inside the plugin.
 */
function launcherPath(command: string): string | null {
  if (!command.startsWith("./") || SETTINGS_TOKEN.test(command)) return null;
  if (command.includes("\\") || command.includes("\0")) return null;
  const segments = command.slice(2).split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return null;
  }
  return segments.join(path.sep);
}

/**
 * Give every `./` agent and MCP server launcher the manifest declares the
 * execute bits (#18474). Archive extraction writes every entry at 0644 whatever
 * mode it recorded, and an archive packed on Windows records none, so the
 * declared launchers are the only files made executable. A launcher that
 * doesn't ship under its exact name (Windows resolves `./bin/x` to `x.exe`), or
 * that resolves outside the plugin or to something other than a regular file,
 * is left alone. Throws when a launcher that does ship can't be changed.
 */
export async function grantDeclaredLauncherExecute(
  dir: string,
  manifest: LauncherManifest
): Promise<void> {
  if (process.platform === "win32") return;
  const commands = [
    ...(manifest.contributes?.agents ?? []),
    ...(manifest.contributes?.mcpServers ?? []),
  ].map((entry) => entry.command);
  const realDir = await fs.realpath(dir);
  const done = new Set<string>();
  for (const command of commands) {
    const relative = launcherPath(command);
    if (relative === null) continue;
    let real: string;
    try {
      real = await fs.realpath(path.join(dir, relative));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      throw err;
    }
    if (done.has(real) || isOutsidePluginDir(path.relative(realDir, real))) continue;
    const stat = await fs.stat(real);
    if (!stat.isFile()) continue;
    done.add(real);
    await fs.chmod(real, (stat.mode & 0o7777) | 0o111);
  }
}
