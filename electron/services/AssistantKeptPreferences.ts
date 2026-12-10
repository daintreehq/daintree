/**
 * Standing preferences the person told an Assistant to keep (#18415).
 *
 *   <userData>/assistant-kept-preferences/global.json
 *   <userData>/assistant-kept-preferences/projects/<projectId>.json
 *
 * Daintree owns the store, outside the repository and every agent CLI's own
 * config, so a preference kept by a Claude Code session reaches the next
 * Codex or Antigravity one. Projects are keyed by their registered id, which
 * survives a folder move. The file is the one source: every session is
 * provisioned from it, so an edit or a deletion in Settings is what the next
 * session sees, and nothing the store dropped comes back.
 *
 * A kept preference is text the model reads, never authority: the session
 * prompt places it under Daintree's rules and the person's instructions.md,
 * and no permission, confirmation or tier is ever read from here.
 */
import fs from "fs/promises";
import path from "path";
import { randomUUID } from "crypto";
import { app } from "electron";
import { resilientAtomicWriteFile } from "../utils/fs.js";
import { readBoundedFile } from "./AssistantUserConfig.js";
import {
  KEPT_PREFERENCE_MAX_CHARS,
  KEPT_PREFERENCES_MAX_TOTAL_CHARS,
  type KeptPreference,
  type KeptPreferenceScope,
} from "../../shared/types/assistantKeptPreferences.js";

const STORE_DIR_NAME = "assistant-kept-preferences";
const SCHEMA_VERSION = 1;
// Far above what the character caps can produce, so only a foreign file trips it.
const MAX_FILE_BYTES = 256 * 1024;
const SAFE_PROJECT_ID = /^[A-Za-z0-9_-]{1,128}$/;

export interface KeptPreferenceBucket {
  scope: KeptPreferenceScope;
  /** Null for the global scope. */
  projectId: string | null;
}

export class KeptPreferenceError extends Error {
  constructor(
    readonly reason: "missing" | "invalid" | "full",
    message: string
  ) {
    super(message);
    this.name = "KeptPreferenceError";
  }
}

let rootOverride: string | null = null;

/** Test seam: points the store somewhere other than userData. */
export function setKeptPreferencesRootForTests(root: string | null): void {
  rootOverride = root;
}

function storeRoot(): string {
  return rootOverride ?? path.join(app.getPath("userData"), STORE_DIR_NAME);
}

function bucketPath(bucket: KeptPreferenceBucket): string {
  if (bucket.scope === "global") return path.join(storeRoot(), "global.json");
  if (bucket.projectId === null || !SAFE_PROJECT_ID.test(bucket.projectId)) {
    throw new KeptPreferenceError("invalid", "That project can't keep preferences.");
  }
  return path.join(storeRoot(), "projects", `${bucket.projectId}.json`);
}

/**
 * Plain text, one preference: line endings unified, control characters other
 * than newlines and tabs removed, blank runs collapsed, ends trimmed.
 */
export function normalizeKeptPreferenceText(raw: string): string {
  return (
    raw
      .replace(/\r\n?/g, "\n")
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
  );
}

function validText(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new KeptPreferenceError("invalid", "A preference is text.");
  }
  const text = normalizeKeptPreferenceText(raw);
  if (text.length === 0) throw new KeptPreferenceError("invalid", "A preference can't be empty.");
  if (text.length > KEPT_PREFERENCE_MAX_CHARS) {
    throw new KeptPreferenceError(
      "invalid",
      `A preference is at most ${KEPT_PREFERENCE_MAX_CHARS} characters; this one is ${text.length}.`
    );
  }
  return text;
}

function isEntry(value: unknown): value is KeptPreference {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.id === "string" &&
    entry.id.length > 0 &&
    typeof entry.text === "string" &&
    typeof entry.keptAt === "number" &&
    Number.isFinite(entry.keptAt)
  );
}

/**
 * The bucket's preferences, oldest first. Missing is empty. A file that is
 * present but unreadable or not ours throws: a session must not launch as if
 * the person had kept nothing when they had.
 */
export async function readKeptPreferences(bucket: KeptPreferenceBucket): Promise<KeptPreference[]> {
  const file = bucketPath(bucket);
  const raw = await readBoundedFile(file, MAX_FILE_BYTES);
  if (raw === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${file} is not valid JSON`);
  }
  const data = parsed as { version?: unknown; entries?: unknown };
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    data.version !== SCHEMA_VERSION ||
    !Array.isArray(data.entries) ||
    !data.entries.every(isEntry)
  ) {
    throw new Error(`${file} is not a kept-preferences file Daintree can read`);
  }
  return data.entries.map((entry) => ({ id: entry.id, text: entry.text, keptAt: entry.keptAt }));
}

async function writeBucket(bucket: KeptPreferenceBucket, entries: KeptPreference[]): Promise<void> {
  const file = bucketPath(bucket);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await resilientAtomicWriteFile(
    file,
    JSON.stringify({ version: SCHEMA_VERSION, entries }, null, 2) + "\n",
    "utf-8",
    { mode: 0o600 }
  );
}

// One read-modify-write at a time per bucket, so two sessions keeping at once,
// or a keep racing an edit in Settings, never drop each other's change.
const bucketLocks = new Map<string, Promise<unknown>>();

async function withBucket<T>(
  bucket: KeptPreferenceBucket,
  fn: (entries: KeptPreference[]) => Promise<{ entries: KeptPreference[] | null; result: T }>
): Promise<T> {
  const key = bucketPath(bucket);
  const previous = bucketLocks.get(key) ?? Promise.resolve();
  const run = previous
    .catch(() => {})
    .then(async () => {
      const { entries, result } = await fn(await readKeptPreferences(bucket));
      if (entries !== null) await writeBucket(bucket, entries);
      return result;
    });
  bucketLocks.set(key, run);
  try {
    return await run;
  } finally {
    if (bucketLocks.get(key) === run) bucketLocks.delete(key);
  }
}

function assertFits(entries: KeptPreference[]): void {
  const total = entries.reduce((sum, entry) => sum + entry.text.length, 0);
  if (total > KEPT_PREFERENCES_MAX_TOTAL_CHARS) {
    throw new KeptPreferenceError(
      "full",
      `These preferences would pass the ${KEPT_PREFERENCES_MAX_TOTAL_CHARS}-character limit. Remove or shorten some in Settings > Daintree Assistant first.`
    );
  }
}

/** Keeps one preference; the same text kept again is the entry already there. */
export async function keepPreference(
  bucket: KeptPreferenceBucket,
  rawText: unknown,
  now: number = Date.now()
): Promise<{ entry: KeptPreference; created: boolean }> {
  const text = validText(rawText);
  return withBucket(bucket, async (entries) => {
    const existing = entries.find((entry) => entry.text === text);
    if (existing) return { entries: null, result: { entry: existing, created: false } };
    const entry: KeptPreference = { id: randomUUID(), text, keptAt: now };
    const next = [...entries, entry];
    assertFits(next);
    return { entries: next, result: { entry, created: true } };
  });
}

/** Replaces one preference's text, as the person edited it. */
export async function updateKeptPreference(
  bucket: KeptPreferenceBucket,
  id: string,
  rawText: unknown,
  now: number = Date.now()
): Promise<KeptPreference[]> {
  const text = validText(rawText);
  return withBucket(bucket, async (entries) => {
    const index = entries.findIndex((entry) => entry.id === id);
    if (index === -1) {
      throw new KeptPreferenceError("missing", "That preference is no longer kept.");
    }
    const next = entries.slice();
    next[index] = { id, text, keptAt: now };
    assertFits(next);
    return { entries: next, result: next };
  });
}

/** Removes one preference for good. */
export async function deleteKeptPreference(
  bucket: KeptPreferenceBucket,
  id: string
): Promise<KeptPreference[]> {
  return withBucket(bucket, async (entries) => {
    const next = entries.filter((entry) => entry.id !== id);
    if (next.length === entries.length) {
      throw new KeptPreferenceError("missing", "That preference is no longer kept.");
    }
    return { entries: next, result: next };
  });
}
