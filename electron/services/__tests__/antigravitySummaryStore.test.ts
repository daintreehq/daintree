import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "fs/promises";
import os from "os";
import path from "path";
import Database from "better-sqlite3";
import {
  defaultAntigravitySummaryStore,
  readAntigravitySummaries,
} from "../antigravitySummaryStore.js";

// The columns agy 1.5.23 keeps that the reader looks at, plus one it ignores.
const SCHEMA = `CREATE TABLE conversation_summaries (
  conversation_id text, title text NOT NULL DEFAULT "", preview text NOT NULL DEFAULT "",
  last_modified_time datetime NOT NULL, workspace_uris text NOT NULL,
  parent_conversation_id text NOT NULL DEFAULT "", nesting_depth integer NOT NULL DEFAULT 0,
  raw_summary blob, PRIMARY KEY (conversation_id))`;

describe("readAntigravitySummaries", () => {
  let root: string;
  let agyDir: string;
  let storePath: string;
  let live: Database.Database | null;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "agy-store-"));
    agyDir = path.join(root, ".gemini", "antigravity-cli");
    await mkdir(agyDir, { recursive: true });
    storePath = path.join(agyDir, "conversation_summaries.db");
    live = null;
  });
  afterEach(async () => {
    live?.close();
    await rm(root, { recursive: true, force: true });
  });

  /** agy's own connection: WAL mode, left open so new rows sit in the WAL. */
  function openLikeAgy(): Database.Database {
    live = new Database(storePath);
    live.pragma("journal_mode = WAL");
    live.pragma("wal_autocheckpoint = 0");
    live.exec(SCHEMA);
    return live;
  }

  const insert = (db: Database.Database, id: string, uri: string) =>
    db
      .prepare(
        "INSERT INTO conversation_summaries (conversation_id, title, last_modified_time, workspace_uris) VALUES (?, ?, ?, ?)"
      )
      .run(id, `Title ${id}`, "2026-12-03 18:43:20.934033+00:00", JSON.stringify([uri]));

  it("finds agy's store under the home folder", () => {
    expect(defaultAntigravitySummaryStore(root)).toBe(storePath);
  });

  it("is no history when agy keeps no store", async () => {
    await expect(readAntigravitySummaries(["h.antigravity.0"], storePath)).resolves.toBeNull();
  });

  it("reads rows still in agy's WAL without touching agy's files", async () => {
    const db = openLikeAgy();
    insert(db, "mine", "file:///data/help-sessions/h.antigravity.0");
    insert(db, "other", "file:///work/other-repo");
    const before = (await readdir(agyDir)).sort();
    expect(before).toContain("conversation_summaries.db-wal");

    const rows = await readAntigravitySummaries(["h.antigravity.0", "h.antigravity.1"], storePath);

    expect(rows).toEqual([
      {
        conversation_id: "mine",
        title: "Title mine",
        last_modified_time: "2026-12-03 18:43:20.934033+00:00",
        workspace_uris: '["file:///data/help-sessions/h.antigravity.0"]',
        parent_conversation_id: "",
        nesting_depth: 0,
      },
    ]);
    expect((await readdir(agyDir)).sort()).toEqual(before);
  });

  it("reads a store agy closed, creating no sidecars beside it", async () => {
    const db = openLikeAgy();
    insert(db, "mine", "file:///data/help-sessions/h.antigravity.3");
    db.close();
    live = null;
    const before = (await readdir(agyDir)).sort();
    expect(before).toEqual(["conversation_summaries.db"]);

    const rows = await readAntigravitySummaries(["h.antigravity.3"], storePath);

    expect(rows?.map((row) => row.conversation_id)).toEqual(["mine"]);
    expect((await readdir(agyDir)).sort()).toEqual(before);
  });

  it("refuses a store of an unknown shape", async () => {
    const db = new Database(storePath);
    db.exec("CREATE TABLE conversation_summaries (id text)");
    db.close();
    await expect(readAntigravitySummaries(["h.antigravity.0"], storePath)).rejects.toThrow();
  });

  it("refuses a store that isn't a file, and something that isn't a database", async () => {
    const elsewhere = path.join(root, "elsewhere.db");
    await writeFile(elsewhere, "");
    await symlink(elsewhere, storePath);
    await expect(readAntigravitySummaries(["h.antigravity.0"], storePath)).rejects.toThrow();

    await rm(storePath);
    await writeFile(storePath, "not a database at all, just some text that is long enough");
    await expect(readAntigravitySummaries(["h.antigravity.0"], storePath)).rejects.toThrow();
  });

  it("leaves no copy behind", async () => {
    const db = openLikeAgy();
    insert(db, "mine", "file:///data/help-sessions/h.antigravity.0");
    const tmpBefore = (await readdir(os.tmpdir())).filter((name) =>
      name.startsWith("daintree-agy-history-")
    );
    await readAntigravitySummaries(["h.antigravity.0"], storePath);
    const tmpAfter = (await readdir(os.tmpdir())).filter((name) =>
      name.startsWith("daintree-agy-history-")
    );
    expect(tmpAfter.sort()).toEqual(tmpBefore.sort());
  });
});
