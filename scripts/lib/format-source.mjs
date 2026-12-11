import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const require = createRequire(import.meta.url);

// The package exports no bin path, so it is found beside its package.json. Run
// under this Node so a direct `node scripts/...` call and Windows both use the
// installed formatter rather than whatever `oxfmt` is on PATH. Resolved on first
// use so importing this module never requires the formatter.
let oxfmtBin;
const resolveOxfmtBin = () =>
  (oxfmtBin ??= path.join(path.dirname(require.resolve("oxfmt/package.json")), "bin", "oxfmt"));

/**
 * `source` as `npm run format` would write it at `filePath`. Generators go
 * through the CLI rather than oxfmt's JS API, which takes options but resolves
 * no config, so their output and `format:check` read the same `.oxfmtrc.json`.
 * A `filePath` matched by `.prettierignore` comes back unchanged, since oxfmt
 * leaves ignored files alone.
 */
export function formatSource(filePath, source) {
  const result = spawnSync(
    process.execPath,
    [resolveOxfmtBin(), `--stdin-filepath=${path.resolve(REPO_ROOT, filePath)}`],
    { cwd: REPO_ROOT, input: source, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `oxfmt could not format ${filePath} (exit ${result.status}):\n${result.stderr}`
    );
  }
  return result.stdout;
}
