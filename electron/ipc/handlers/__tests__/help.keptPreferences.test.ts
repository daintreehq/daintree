import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IpcContext } from "../../types.js";
import { GLOBAL_ASSISTANT_ID as global } from "../../../../shared/config/globalAssistant.js";

vi.mock("../../../services/HelpSessionService.js", () => ({ helpSessionService: {} }));

const { handleListKeptPreferences, handleEditKeptPreference } = await import("../help.js");
const store = await import("../../../services/AssistantKeptPreferences.js");

const viewOf = (projectId: string | null): IpcContext => ({ projectId, webContentsId: 7 }) as never;
const P1 = { scope: "project" as const, projectId: "p1" };
const GLOBAL = { scope: "global" as const, projectId: null };

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "kept-prefs-ipc-"));
  store.setKeptPreferencesRootForTests(root);
});

afterEach(async () => {
  store.setKeptPreferencesRootForTests(null);
  await fs.rm(root, { recursive: true, force: true });
});

describe("kept preferences over IPC (#18415)", () => {
  it("lists every project's preferences and the asking view's own project's", async () => {
    await store.keepPreference(GLOBAL, "Answer in British English.");
    await store.keepPreference(P1, "Leave the sidebar as it is.");

    const listing = await handleListKeptPreferences(viewOf("p1"), "p1");
    expect(listing.global.map((entry) => entry.text)).toEqual(["Answer in British English."]);
    expect(listing.project?.map((entry) => entry.text)).toEqual(["Leave the sidebar as it is."]);
  });

  it("shows no project's preferences to a view of another project, or to none", async () => {
    await store.keepPreference(P1, "Leave the sidebar as it is.");
    expect((await handleListKeptPreferences(viewOf("p2"), "p1")).project).toBeNull();
    expect((await handleListKeptPreferences(viewOf(null), "p1")).project).toBeNull();
    expect((await handleListKeptPreferences(viewOf(global), global)).project).toBeNull();
  });

  it("edits and removes for good, answering with the new listing", async () => {
    const { entry } = await store.keepPreference(P1, "Leave the sidebar alone.");

    const edited = await handleEditKeptPreference(viewOf("p1"), "project", "p1", {
      kind: "update",
      id: entry.id,
      keptAt: entry.keptAt,
      text: "Leave the sidebar as it is.",
    });
    expect(edited.status).toBe("ok");
    if (edited.status !== "ok") throw new Error("expected ok");
    expect(edited.listing?.project?.map((kept) => kept.text)).toEqual([
      "Leave the sidebar as it is.",
    ]);

    const [edited1] = await store.readKeptPreferences(P1);
    // The stamp the view showed before the edit no longer matches.
    await expect(
      handleEditKeptPreference(viewOf("p1"), "project", "p1", {
        kind: "delete",
        id: entry.id,
        keptAt: entry.keptAt,
      })
    ).resolves.toMatchObject({ status: "refused", reason: "changed" });
    const removed = await handleEditKeptPreference(viewOf("p1"), "project", "p1", {
      kind: "delete",
      id: entry.id,
      keptAt: edited1!.keptAt,
    });
    expect(removed).toMatchObject({ status: "ok", listing: { project: [] } });
    expect(await store.readKeptPreferences(P1)).toEqual([]);

    const again = await handleEditKeptPreference(viewOf("p1"), "project", "p1", {
      kind: "delete",
      id: entry.id,
      keptAt: edited1!.keptAt,
    });
    expect(again).toMatchObject({ status: "refused", reason: "missing" });
  });

  it("refuses another project's preferences and an edit that isn't one", async () => {
    const { entry } = await store.keepPreference(P1, "Leave the sidebar as it is.");

    for (const [view, scope, projectId, edit] of [
      [viewOf("p2"), "project", "p1", { kind: "delete", id: entry.id, keptAt: entry.keptAt }],
      [viewOf("p1"), "project", null, { kind: "delete", id: entry.id, keptAt: entry.keptAt }],
      [viewOf("p1"), "elsewhere", "p1", { kind: "delete", id: entry.id, keptAt: entry.keptAt }],
      [viewOf("p1"), "project", "p1", { kind: "update", id: entry.id, keptAt: entry.keptAt }],
      [viewOf("p1"), "project", "p1", { kind: "delete", id: entry.id }],
      [viewOf("p1"), "project", "p1", null],
    ] as const) {
      await expect(
        handleEditKeptPreference(view, scope as never, projectId, edit as never)
      ).resolves.toMatchObject({ status: "refused", reason: "invalid" });
    }
    expect(await store.readKeptPreferences(P1)).toHaveLength(1);
  });

  it("edits every project's preferences from a view with no project", async () => {
    const { entry } = await store.keepPreference(GLOBAL, "Answer in British English.");
    const result = await handleEditKeptPreference(viewOf(null), "global", null, {
      kind: "delete",
      id: entry.id,
      keptAt: entry.keptAt,
    });
    expect(result).toMatchObject({ status: "ok", listing: { global: [], project: null } });
  });

  it("refuses an empty edit and keeps the preference as it was", async () => {
    const { entry } = await store.keepPreference(GLOBAL, "Answer in British English.");
    const refused = await handleEditKeptPreference(viewOf(null), "global", null, {
      kind: "update",
      id: entry.id,
      keptAt: entry.keptAt,
      text: "   ",
    });
    expect(refused).toMatchObject({ status: "refused", reason: "invalid" });
    expect((await store.readKeptPreferences(GLOBAL))[0]?.text).toBe("Answer in British English.");
  });
});
