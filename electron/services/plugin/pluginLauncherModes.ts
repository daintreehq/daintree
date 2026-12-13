import fs from "node:fs/promises";
import path from "node:path";
import { isOutsidePluginDir } from "./pluginManifestAssetFiles.js";

interface LauncherManifest {
  contributes?: {
    agents?: ReadonlyArray<{ command: string }>;
    mcpServers?: ReadonlyArray<{ command: string }>;
  };
}

/**
 * The tokens each spawn path substitutes, as the manifest validator reads them:
 * an agent command keeps an empty `${settings:}` as literal text, and the MCP
 * supervisor has no such exception.
 */
const SETTINGS_TOKEN = {
  agents: /(?<!\\)\$\{settings:[^}]+\}/,
  mcpServers: /\$\{settings:[^}]*\}/,
};

/**
 * The plugin-relative file a `./` command names, or null when the command is a
 * PATH name or carries a settings token resolved only at spawn. Empty and `.`
 * segments collapse here as they do when the spawn resolves the path; `..` is
 * refused because that collapse would be lexical while the spawn's is physical.
 */
function launcherPath(command: string, token: RegExp): string | null {
  if (!command.startsWith("./") || token.test(command) || command.includes("\0")) return null;
  const segments = command.split("/");
  // A trailing `/` or `/.` names a directory at spawn, which a file can't be.
  if (segments.includes("..") || segments.at(-1) === "" || segments.at(-1) === ".") return null;
  return command;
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
  const relatives = [
    ...(manifest.contributes?.agents ?? []).map((agent) =>
      launcherPath(agent.command, SETTINGS_TOKEN.agents)
    ),
    ...(manifest.contributes?.mcpServers ?? []).map((server) =>
      launcherPath(server.command, SETTINGS_TOKEN.mcpServers)
    ),
  ];
  const realDir = await fs.realpath(dir);
  const done = new Set<string>();
  for (const relative of relatives) {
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
