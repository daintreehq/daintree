import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: {
    getPath: () => {
      throw new Error("the store root is set for tests");
    },
  },
}));

import {
  KeptPreferenceError,
  deleteKeptPreference,
  keepPreference,
  normalizeKeptPreferenceText,
  readKeptPreferences,
  removeProjectKeptPreferences,
  setKeptPreferencesRootForTests,
  updateKeptPreference,
} from "../AssistantKeptPreferences.js";
import {
  KEPT_PREFERENCE_MAX_CHARS,
  KEPT_PREFERENCES_MAX_COUNT,
  KEPT_PREFERENCES_MAX_TOTAL_CHARS,
} from "../../../shared/types/assistantKeptPreferences.js";

const project = { scope: "project" as const, projectId: "a".repeat(64) };
const global = { scope: "global" as const, projectId: null };

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "kept-prefs-"));
  setKeptPreferencesRootForTests(root);
});

afterEach(async () => {
  setKeptPreferencesRootForTests(null);
  await fs.rm(root, { recursive: true, force: true });
});

describe("AssistantKeptPreferences (#18415)", () => {
  it("reads nothing kept as an empty list", async () => {
    await expect(readKeptPreferences(project)).resolves.toEqual([]);
    await expect(readKeptPreferences(global)).resolves.toEqual([]);
  });

  it("keeps a preference per scope, in order, where a later read finds it", async () => {
    await keepPreference(project, "Leave the sidebar as it is.", 1);
    await keepPreference(project, "UI work goes to Antigravity.", 2);
    await keepPreference(global, "Answer in British English.", 3);

    const kept = await readKeptPreferences(project);
    expect(kept.map((entry) => entry.text)).toEqual([
      "Leave the sidebar as it is.",
      "UI work goes to Antigravity.",
    ]);
    expect((await readKeptPreferences(global)).map((entry) => entry.text)).toEqual([
      "Answer in British English.",
    ]);
    expect(
      (await readKeptPreferences({ scope: "project", projectId: "b".repeat(64) })).length
    ).toBe(0);
  });

  it("answers the same text kept again with the entry already there", async () => {
    const first = await keepPreference(project, "Leave the sidebar as it is.", 1);
    const again = await keepPreference(project, "  Leave the sidebar as it is.  ", 2);
    expect(first.created).toBe(true);
    expect(again.created).toBe(false);
    expect(again.entry).toEqual(first.entry);
    expect(await readKeptPreferences(project)).toHaveLength(1);
  });

  it("keeps two sessions' preferences when they keep at once", async () => {
    await Promise.all(
      Array.from({ length: 10 }, (_, index) => keepPreference(project, `Preference ${index}.`))
    );
    expect(await readKeptPreferences(project)).toHaveLength(10);
  });

  it("edits and removes by id, and a removed preference stays removed", async () => {
    const { entry } = await keepPreference(project, "Don't merge before I've seen screenshots.");
    const other = (await keepPreference(project, "Leave the sidebar as it is.")).entry;

    await updateKeptPreference(project, entry.id, "Don't merge before I've seen the screenshots.");
    expect((await readKeptPreferences(project))[0].text).toBe(
      "Don't merge before I've seen the screenshots."
    );

    await deleteKeptPreference(project, other.id);
    expect((await readKeptPreferences(project)).map((kept) => kept.id)).toEqual([entry.id]);
    await expect(deleteKeptPreference(project, other.id)).rejects.toMatchObject({
      reason: "missing",
    });
    await expect(updateKeptPreference(project, other.id, "Back again.")).rejects.toMatchObject({
      reason: "missing",
    });
    expect(await readKeptPreferences(project)).toHaveLength(1);
  });

  it("refuses empty, oversized and over-budget text without writing", async () => {
    await expect(keepPreference(project, "  \n ")).rejects.toBeInstanceOf(KeptPreferenceError);
    await expect(keepPreference(project, 42)).rejects.toMatchObject({ reason: "invalid" });
    await expect(
      keepPreference(project, "x".repeat(KEPT_PREFERENCE_MAX_CHARS + 1))
    ).rejects.toMatchObject({ reason: "invalid" });

    const perEntry = KEPT_PREFERENCE_MAX_CHARS;
    const fits = Math.floor(KEPT_PREFERENCES_MAX_TOTAL_CHARS / perEntry);
    for (let index = 0; index < fits; index += 1) {
      await keepPreference(project, `${index}`.padEnd(perEntry, "x"));
    }
    await expect(keepPreference(project, "One more.")).rejects.toMatchObject({ reason: "full" });
    expect(await readKeptPreferences(project)).toHaveLength(fits);
  });

  it("caps how many are kept, so a keep that succeeds always reads back", async () => {
    for (let index = 0; index < KEPT_PREFERENCES_MAX_COUNT; index += 1) {
      await keepPreference(global, `漢${index}`);
    }
    await expect(keepPreference(global, "漢")).rejects.toMatchObject({ reason: "full" });
    expect(await readKeptPreferences(global)).toHaveLength(KEPT_PREFERENCES_MAX_COUNT);
  });

  it("refuses an edit or removal of a preference changed since it was shown", async () => {
    const { entry } = await keepPreference(project, "Leave the sidebar alone.", 10);
    await updateKeptPreference(project, entry.id, "Leave the sidebar as it is.", 10, 10);
    // The second edit still holds the stamp the first one replaced.
    await expect(
      updateKeptPreference(project, entry.id, "Move the sidebar.", 11, 10)
    ).rejects.toMatchObject({ reason: "changed" });
    await expect(deleteKeptPreference(project, entry.id, 10)).rejects.toMatchObject({
      reason: "changed",
    });
    const [current] = await readKeptPreferences(project);
    expect(current?.text).toBe("Leave the sidebar as it is.");
    await deleteKeptPreference(project, entry.id, current!.keptAt);
    expect(await readKeptPreferences(project)).toEqual([]);
  });

  it("removes a removed project's preferences and no other's", async () => {
    await keepPreference(project, "Leave the sidebar as it is.");
    await keepPreference(global, "Answer in British English.");
    await removeProjectKeptPreferences(project.projectId);
    expect(await readKeptPreferences(project)).toEqual([]);
    expect(await readKeptPreferences(global)).toHaveLength(1);
  });

  it("removes a removed project's preferences even when the file can't be read", async () => {
    await keepPreference(project, "Leave the sidebar as it is.");
    await fs.writeFile(path.join(root, "projects", `${project.projectId}.json`), "{not json");
    await expect(readKeptPreferences(project)).rejects.toThrow();
    await removeProjectKeptPreferences(project.projectId);
    expect(await readKeptPreferences(project)).toEqual([]);
  });

  it("never deletes through a projects folder linked out of the store", async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "kept-outside-dir-"));
    const victim = path.join(outside, `${project.projectId}.json`);
    await fs.writeFile(victim, "keep me");
    try {
      await fs.rm(path.join(root, "projects"), { recursive: true, force: true });
      await fs.symlink(outside, path.join(root, "projects"));
      await expect(removeProjectKeptPreferences(project.projectId)).rejects.toThrow(/outside/);
      expect(await fs.readFile(victim, "utf8")).toBe("keep me");
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it("refuses a bucket file that links out of the store", async () => {
    const outside = path.join(os.tmpdir(), `kept-outside-${process.pid}.json`);
    await fs.writeFile(outside, JSON.stringify({ version: 1, entries: [] }));
    try {
      await fs.symlink(outside, path.join(root, "global.json"));
      await expect(readKeptPreferences(global)).rejects.toThrow(/outside/);
    } finally {
      await fs.rm(outside, { force: true });
    }
  });

  it("refuses a project id that isn't a safe file name", async () => {
    await expect(
      keepPreference({ scope: "project", projectId: "../escape" }, "Anything.")
    ).rejects.toMatchObject({ reason: "invalid" });
  });

  it("throws on a file it can't read rather than reading it as nothing kept", async () => {
    await fs.writeFile(path.join(root, "global.json"), "{ not json");
    await expect(readKeptPreferences(global)).rejects.toThrow(/not valid JSON/);
    await fs.writeFile(
      path.join(root, "global.json"),
      JSON.stringify({ version: 99, entries: [] })
    );
    await expect(readKeptPreferences(global)).rejects.toThrow(/can read/);
  });

  it("normalizes line endings and control characters", () => {
    expect(normalizeKeptPreferenceText("a\r\nb\u0007\n\n\n\nc  ")).toBe("a\nb\n\nc");
  });
});
