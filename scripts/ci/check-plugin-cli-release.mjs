#!/usr/bin/env node
// The daintree-plugin CLI validates against the host's manifest schema, built
// in at release time. A schema change that ships without a CLI version bump
// leaves npm validating against a stale schema (#18448: 0.1.0 refused agent
// fields the host had accepted for two months). This guard fingerprints the
// generated manifest schemas next to the CLI's version, so a schema change
// cannot merge until the CLI version moves with it; publishing that version is
// the `daintree-plugin-v*` tag (release-packages.yml).
//
// Check (CI): node scripts/ci/check-plugin-cli-release.mjs
// Record after bumping packages/daintree-plugin's version:
//   node scripts/ci/check-plugin-cli-release.mjs --update
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const schemaFiles = () =>
  readdirSync(path.join(ROOT, "schemas"))
    .filter((name) => /^plugin.*\.json$/.test(name))
    .sort()
    .map((name) => `schemas/${name}`);
const RECORD = "packages/daintree-plugin/schema-release.json";
const PACKAGE = "packages/daintree-plugin/package.json";

export function fingerprint(contents) {
  const hash = createHash("sha256");
  for (const text of contents) hash.update(text).update("\0");
  return hash.digest("hex");
}

/** @returns {{ok: true} | {ok: false, message: string}} */
export function evaluate({ recorded, version, schemaHash }) {
  if (!recorded) {
    return { ok: false, message: `${RECORD} is missing or invalid; run with --update --init.` };
  }
  if (recorded.schemaSha256 === schemaHash && recorded.version === version) return { ok: true };
  if (recorded.schemaSha256 !== schemaHash && recorded.version === version) {
    return {
      ok: false,
      message: `The plugin manifest schema changed since daintree-plugin@${version} was recorded. Bump the version in ${PACKAGE} so the CLI is republished against the new schema, then run with --update.`,
    };
  }
  return {
    ok: false,
    message: `${PACKAGE} is at ${version} but ${RECORD} records ${recorded.version}. Run with --update to record the schema this version ships.`,
  };
}

function read(file) {
  return readFileSync(path.join(ROOT, file), "utf8");
}

function main() {
  const version = JSON.parse(read(PACKAGE)).version;
  const schemaHash = fingerprint(schemaFiles().map(read));
  let recorded = null;
  try {
    const parsed = JSON.parse(read(RECORD));
    if (typeof parsed?.version === "string" && typeof parsed?.schemaSha256 === "string") {
      recorded = parsed;
    }
  } catch {
    // a missing record is reported by evaluate()
  }
  if (process.argv.includes("--update")) {
    if (!recorded && !process.argv.includes("--init")) {
      console.error(
        `${RECORD} is missing or unreadable; restore it, or pass --init to start a new record.`
      );
      process.exit(1);
    }
    if (recorded && recorded.version === version && recorded.schemaSha256 !== schemaHash) {
      console.error(`Bump the version in ${PACKAGE} before recording a changed schema.`);
      process.exit(1);
    }
    writeFileSync(
      path.join(ROOT, RECORD),
      `${JSON.stringify({ version, schemaSha256: schemaHash }, null, 2)}\n`
    );
    console.log(`Recorded daintree-plugin@${version}.`);
    return;
  }
  const result = evaluate({ recorded, version, schemaHash });
  if (!result.ok) {
    console.error(result.message);
    process.exit(1);
  }
  console.log(`daintree-plugin@${version} matches the manifest schema.`);
}

const isMain = () => {
  try {
    return pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    return false;
  }
};
if (isMain()) main();
