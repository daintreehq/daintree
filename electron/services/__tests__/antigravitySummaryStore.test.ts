import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { lstat, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "fs/promises";
import os from "os";
import path from "path";
import Database from "better-sqlite3";
import {
  defaultAntigravitySummaryStore,
  readAntigravitySummaries,
} from "../antigravitySummaryStore.js";

// The columns agy 1.5.23 keeps that the reader looks at, plus ones it ignores.
const SCHEMA = `CREATE TABLE conversation_summaries (
  conversation_id text, title text NOT NULL DEFAULT "", preview text NOT NULL DEFAULT "",
  last_modified_time datetime NOT NULL, workspace_uris text NOT NULL,
  parent_conversation_id text NOT NULL DEFAULT "", nesting_depth integer NOT NULL DEFAULT 0,
  raw_summary blob, PRIMARY KEY (conversation_id))`;

const LANE0 = "file:///data/help-sessions/h.antigravity.s0";
const LANE1 = "file:///data/help-sessions/h.antigravity.s1";
const TERMS = ["h.antigravity.s0", "h.antigravity.s1"];

const agyCopies = async () =>
  (await readdir(os.tmpdir())).filter((name) => name.startsWith("daintree-agy-history-")).sort();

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
  function openLikeAgy(at = storePath): Database.Database {
    const db = new Database(at);
    db.pragma("journal_mode = WAL");
    db.pragma("wal_autocheckpoint = 0");
    db.exec(SCHEMA);
    if (at === storePath) live = db;
    return db;
  }

  const insert = (db: Database.Database, id: string, uri: string, time = "2026-12-03 18:00:00") =>
    db
      .prepare(
        "INSERT INTO conversation_summaries (conversation_id, title, last_modified_time, workspace_uris) VALUES (?, ?, ?, ?)"
      )
      .run(id, `Title ${id}`, `${time}+00:00`, JSON.stringify([uri]));

  /** Every file in agy's folder, with what a write to it would change. */
  const agyFiles = async () =>
    Promise.all(
      (await readdir(agyDir)).sort().map(async (name) => {
        const stats = await lstat(path.join(agyDir, name));
        return [name, stats.size, stats.mtimeMs];
      })
    );

  it("finds agy's store under the home folder", () => {
    expect(defaultAntigravitySummaryStore(root)).toBe(storePath);
  });

  it("is no history when agy keeps no store, even beside a stray WAL", async () => {
    await expect(readAntigravitySummaries(TERMS, storePath)).resolves.toBeNull();
    await writeFile(`${storePath}-wal`, "");
    await expect(readAntigravitySummaries(TERMS, storePath)).resolves.toBeNull();
  });

  it("reads rows still in agy's WAL, for every folder asked about, without touching agy's files", async () => {
    const db = openLikeAgy();
    insert(db, "first", LANE0, "2026-12-03 10:00:00");
    insert(db, "second", LANE1, "2026-12-03 11:00:00");
    insert(db, "other", "file:///work/other-repo");
    const before = await agyFiles();
    expect(before.map(([name]) => name)).toContain("conversation_summaries.db-wal");

    const read = await readAntigravitySummaries(TERMS, storePath);

    expect(read).toEqual({
      rows: [
        {
          conversation_id: "second",
          title: "Title second",
          last_modified_time: "2026-12-03 11:00:00+00:00",
          workspace_uris: JSON.stringify([LANE1]),
          parent_conversation_id: "",
          nesting_depth: 0,
        },
        expect.objectContaining({ conversation_id: "first" }),
      ],
      more: false,
    });
    expect(await agyFiles()).toEqual(before);
  });

  it("reads a store agy closed, creating no sidecars beside it", async () => {
    const db = openLikeAgy();
    insert(db, "mine", LANE0);
    insert(db, "other", "file:///work/other-repo");
    db.close();
    live = null;
    const before = await agyFiles();
    expect(before.map(([name]) => name)).toEqual(["conversation_summaries.db"]);

    const read = await readAntigravitySummaries(["h.antigravity.s0"], storePath);

    expect(read?.rows.map((row) => row.conversation_id)).toEqual(["mine"]);
    expect(await agyFiles()).toEqual(before);
  });

  it("matches a folder whatever case agy recorded it in", async () => {
    insert(openLikeAgy(), "shouted", LANE0.toUpperCase());
    const read = await readAntigravitySummaries(["h.antigravity.s0"], storePath);
    expect(read?.rows.map((row) => row.conversation_id)).toEqual(["shouted"]);
  });

  it("reads to a bound, newest first, and says older rows were left", async () => {
    const db = openLikeAgy();
    const insertMany = db.transaction(() => {
      for (let i = 0; i < 501; i++) {
        const second = String(i % 60).padStart(2, "0");
        const minute = String(Math.floor(i / 60)).padStart(2, "0");
        insert(db, `c${i}`, LANE0, `2026-12-03 10:${minute}:${second}`);
      }
    });
    insertMany();
    const read = await readAntigravitySummaries(TERMS, storePath);
    expect(read?.rows).toHaveLength(500);
    expect(read?.rows[0]?.conversation_id).toBe("c500");
    expect(read?.rows.map((row) => row.conversation_id)).not.toContain("c0");
    expect(read?.more).toBe(true);
  });

  it("leaves subagents out before the bound, so a burst of them hides no conversation", async () => {
    const db = openLikeAgy();
    insert(db, "own", LANE0, "2026-12-03 09:00:00");
    const subagent = db.prepare(
      "INSERT INTO conversation_summaries (conversation_id, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth) VALUES (?, ?, ?, ?, ?)"
    );
    db.transaction(() => {
      for (let i = 0; i < 501; i++) {
        const second = String(i % 60).padStart(2, "0");
        const minute = String(Math.floor(i / 60)).padStart(2, "0");
        const time = `2026-12-03 10:${minute}:${second}+00:00`;
        // Half name a parent, half only their depth.
        subagent.run(`sub${i}`, time, JSON.stringify([LANE0]), i % 2 ? "own" : "", i % 2 ? 0 : 1);
      }
    })();
    const read = await readAntigravitySummaries(TERMS, storePath);
    expect(read).toEqual({
      rows: [expect.objectContaining({ conversation_id: "own" })],
      more: false,
    });
  });

  it("refuses a store without the columns it scopes by, and leaves no copy behind", async () => {
    const tmpBefore = await agyCopies();
    const db = new Database(storePath);
    db.exec("CREATE TABLE conversation_summaries (conversation_id text, title text)");
    db.close();
    await expect(readAntigravitySummaries(TERMS, storePath)).rejects.toThrow(/unknown shape/);
    expect(await agyCopies()).toEqual(tmpBefore);
  });

  it("refuses a store that is a symlink, even to a good one", async () => {
    const elsewhere = path.join(root, "elsewhere.db");
    const db = openLikeAgy(elsewhere);
    insert(db, "planted", LANE0);
    db.close();
    await symlink(elsewhere, storePath);
    await expect(readAntigravitySummaries(TERMS, storePath)).rejects.toThrow(/not a file/);
  });

  it("refuses something that isn't a database", async () => {
    await writeFile(storePath, "not a database at all, just some text that is long enough");
    await expect(readAntigravitySummaries(TERMS, storePath)).rejects.toThrow();
  });

  it("copies the store once for reads asked for together, and leaves no copy behind", async () => {
    insert(openLikeAgy(), "mine", LANE0);
    const tmpBefore = await agyCopies();
    const [a, b] = await Promise.all([
      readAntigravitySummaries(TERMS, storePath),
      readAntigravitySummaries([...TERMS].reverse(), storePath),
    ]);
    expect(b).toBe(a);
    expect(await agyCopies()).toEqual(tmpBefore);
    // Once settled, the next read is a fresh one.
    expect(await readAntigravitySummaries(TERMS, storePath)).not.toBe(a);
  });
});
