import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const writes = vi.hoisted(() => ({ fail: false, count: 0 }));
vi.mock("../../utils/fs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../utils/fs.js")>();
  return {
    ...actual,
    resilientAtomicWriteFile: (...args: Parameters<typeof actual.resilientAtomicWriteFile>) => {
      writes.count += 1;
      return writes.fail
        ? Promise.reject(new Error("disk full"))
        : actual.resilientAtomicWriteFile(...args);
    },
  };
});

import { PendingHelpHibernationStore } from "../PendingHelpHibernationStore.js";
import { assistantSlotKey as slotKey } from "../../../shared/config/assistantSlots.js";

describe("PendingHelpHibernationStore", () => {
  let tmpDir: string;
  let filePath: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pending-hib-"));
    filePath = path.join(tmpDir, "pending.json");
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(async () => {
    writes.fail = false;
    vi.restoreAllMocks();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("returns null for a missing project before any set call", async () => {
    const store = new PendingHelpHibernationStore(filePath);
    await store.load();
    expect(store.get("proj-1")).toBeNull();
  });

  it("set writes the entry to disk and round-trips through a fresh load", async () => {
    const capturedAt = Date.now();
    const store = new PendingHelpHibernationStore(filePath);
    await store.load();
    await store.set("proj-1", {
      agentId: "claude",
      agentSessionId: "agent-resume-id",
      cwd: "/sessions/proj-1",
      capturedAt,
    });

    const fresh = new PendingHelpHibernationStore(filePath);
    await fresh.load();
    expect(fresh.get("proj-1")).toEqual({
      agentId: "claude",
      agentSessionId: "agent-resume-id",
      cwd: "/sessions/proj-1",
      capturedAt,
    });
  });

  it("keeps what a conversation ran on after its lane moves on, across a load (#18600)", async () => {
    const store = new PendingHelpHibernationStore(filePath);
    await store.load();
    const lane = slotKey("proj-1", 0);
    const entry = { agentId: "claude", cwd: "/s", capturedAt: Date.now() };
    const sub = {
      presetId: "sub",
      accountId: "acct-1",
      source: "project" as const,
      launcherPresetId: "wrap",
    };
    await store.set(lane, {
      ...entry,
      agentSessionId: "conv-1",
      launchPreset: sub,
    });
    // An id not known yet names no conversation.
    await store.set(lane, {
      ...entry,
      agentSessionId: "",
      launchPreset: { presetId: null, accountId: null },
    });
    await store.clear(lane);

    const fresh = new PendingHelpHibernationStore(filePath);
    await fresh.load();
    expect(fresh.conversationPreset("claude", "conv-1")).toEqual(sub);
    expect(fresh.conversationPreset("codex", "conv-1")).toBeUndefined();
    expect(fresh.conversationPreset("claude", "")).toBeUndefined();
    expect(fresh.conversationPreset("claude", "conv-before")).toBeUndefined();
  });

  it("never takes a conversation whose record was lost for one that had none (#18600)", async () => {
    const launchPreset = { presetId: "sub", accountId: null, source: "custom" as const };
    const parked = {
      agentId: "claude",
      cwd: "/s",
      capturedAt: Date.now(),
      agentSessionId: "conv-parked",
      launchPreset,
    };
    const seed = (conversationPresets: unknown) =>
      fs.writeFile(
        filePath,
        JSON.stringify({
          version: 2,
          entries: { [slotKey("proj-1", 0)]: parked },
          conversationPresets,
        })
      );

    // Past the limit, the oldest goes; the lane still naming it answers for it.
    await seed(
      Object.fromEntries([
        ["claude:conv-parked", launchPreset],
        ...Array.from({ length: 1999 }, (_, i) => [`claude:c-${i}`, launchPreset]),
      ])
    );
    const full = new PendingHelpHibernationStore(filePath);
    await full.load();
    expect(full.conversationPreset("claude", "unknown")).toBeUndefined();
    for (const id of ["new-1", "new-2"]) {
      await full.set(slotKey("proj-2", 0), { ...parked, agentSessionId: id });
    }
    expect(full.conversationPreset("claude", "conv-parked")).toEqual(launchPreset);
    expect(full.conversationPreset("claude", "c-0")).toBe("forgotten");
    const reloaded = new PendingHelpHibernationStore(filePath);
    await reloaded.load();
    expect(reloaded.conversationPreset("claude", "c-0")).toBe("forgotten");

    // A record that can't be read is lost too, as is a whole file.
    await seed({
      "claude:conv-parked": { presetId: "sub" },
      "claude:bad": { ...launchPreset, source: "elsewhere" },
    });
    const damaged = new PendingHelpHibernationStore(filePath);
    await damaged.load();
    expect(damaged.conversationPreset("claude", "conv-parked")).toEqual(launchPreset);
    expect(damaged.conversationPreset("claude", "bad")).toBe("forgotten");
    await fs.writeFile(filePath, "{not json");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const corrupt = new PendingHelpHibernationStore(filePath);
    await corrupt.load();
    expect(corrupt.conversationPreset("claude", "conv-parked")).toBe("forgotten");
  });

  it("clear removes the entry from memory and persists the removal", async () => {
    const store = new PendingHelpHibernationStore(filePath);
    await store.load();
    await store.set("proj-1", {
      agentId: "claude",
      agentSessionId: "id-a",
      cwd: "/a",
      capturedAt: Date.now(),
    });
    await store.clear("proj-1");

    expect(store.get("proj-1")).toBeNull();

    const fresh = new PendingHelpHibernationStore(filePath);
    await fresh.load();
    expect(fresh.get("proj-1")).toBeNull();
  });

  it("preserves entries for other projects when one is cleared", async () => {
    const store = new PendingHelpHibernationStore(filePath);
    await store.load();
    await store.set("proj-A", {
      agentId: "claude",
      agentSessionId: "id-A",
      cwd: "/a",
      capturedAt: Date.now(),
    });
    await store.set("proj-B", {
      agentId: "codex",
      agentSessionId: "id-B",
      cwd: "/b",
      capturedAt: Date.now(),
    });
    await store.clear("proj-A");

    expect(store.get("proj-A")).toBeNull();
    expect(store.get("proj-B")).not.toBeNull();
  });

  // #12108
  it("migrates v1 bare-projectId keys onto slot 0 rather than dropping the file", async () => {
    // `load()` returns early on an unrecognized version, so without the
    // migration a version bump would silently destroy every existing user's
    // captured resume tokens.
    await fs.writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        entries: {
          "proj-legacy": {
            agentId: "claude",
            agentSessionId: "legacy-id",
            cwd: "/legacy",
            capturedAt: Date.now(),
          },
        },
      }),
      "utf-8"
    );

    const store = new PendingHelpHibernationStore(filePath);
    await store.load();

    expect(store.get(slotKey("proj-legacy", 0))?.agentSessionId).toBe("legacy-id");
    // The bare key is gone — nothing looks it up any more.
    expect(store.get("proj-legacy")).toBeNull();
  });

  it("rewrites every lane's cwd when a project folder moves", async () => {
    const store = new PendingHelpHibernationStore(filePath);
    await store.load();
    await store.set(slotKey("proj-multi", 0), {
      agentId: "claude",
      agentSessionId: "s0",
      cwd: "/old/root/sessions/a",
      capturedAt: Date.now(),
    });
    await store.set(slotKey("proj-multi", 1), {
      agentId: "claude",
      agentSessionId: "s1",
      cwd: "/old/root/sessions/b",
      capturedAt: Date.now(),
    });

    await store.rewriteProjectPath("proj-multi", "/old/root", "/new/root");

    // Leaving a sibling behind would resume it in a folder that no longer
    // exists — the failure the rebase exists to prevent, once per lane.
    expect(store.get(slotKey("proj-multi", 0))?.cwd).toBe("/new/root/sessions/a");
    expect(store.get(slotKey("proj-multi", 1))?.cwd).toBe("/new/root/sessions/b");
  });

  it("drops entries older than the staleness cutoff on load", async () => {
    // Stale = older than 14 days. Write a file directly with one stale and
    // one fresh entry, then load and verify only the fresh one survives.
    const stalePast = Date.now() - 15 * 24 * 60 * 60 * 1000;
    await fs.writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        entries: {
          "proj-stale": {
            agentId: "claude",
            agentSessionId: "stale-id",
            cwd: "/stale",
            capturedAt: stalePast,
          },
          "proj-fresh": {
            agentId: "claude",
            agentSessionId: "fresh-id",
            cwd: "/fresh",
            capturedAt: Date.now(),
          },
        },
      }),
      "utf-8"
    );

    const store = new PendingHelpHibernationStore(filePath);
    await store.load();
    expect(store.get(slotKey("proj-stale", 0))).toBeNull();
    expect(store.get(slotKey("proj-fresh", 0))).not.toBeNull();
  });

  it("accepts an empty agentSessionId as the resume-latest sentinel (#9639)", async () => {
    // The empty-sentinel placeholder written before gracefulKill must survive a
    // round-trip through load — dropping it would reintroduce the fresh-launch
    // race after an app restart mid-capture.
    const capturedAt = Date.now();
    const store = new PendingHelpHibernationStore(filePath);
    await store.load();
    await store.set("proj-sentinel", {
      agentId: "claude",
      agentSessionId: "",
      cwd: "/sessions/proj-sentinel",
      capturedAt,
    });

    const fresh = new PendingHelpHibernationStore(filePath);
    await fresh.load();
    expect(fresh.get("proj-sentinel")).toEqual({
      agentId: "claude",
      agentSessionId: "",
      cwd: "/sessions/proj-sentinel",
      capturedAt,
    });
  });

  it("still drops a stale empty-sentinel entry past the 14-day cutoff (#9639)", async () => {
    const stalePast = Date.now() - 15 * 24 * 60 * 60 * 1000;
    await fs.writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        entries: {
          "proj-stale-sentinel": {
            agentId: "claude",
            agentSessionId: "",
            cwd: "/stale",
            capturedAt: stalePast,
          },
        },
      }),
      "utf-8"
    );

    const store = new PendingHelpHibernationStore(filePath);
    await store.load();
    expect(store.get(slotKey("proj-stale-sentinel", 0))).toBeNull();
  });

  it("rejects entries with a far-future capturedAt (corruption / clock skew)", async () => {
    // A future timestamp would never satisfy the `capturedAt < now - 14d` stale
    // cutoff, pinning a dead resume entry forever — isValid must drop it.
    await fs.writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        entries: {
          "proj-future-stamp": {
            agentId: "claude",
            agentSessionId: "future-id",
            cwd: "/future",
            capturedAt: Date.now() + 999_999_999_999,
          },
        },
      }),
      "utf-8"
    );

    const store = new PendingHelpHibernationStore(filePath);
    await store.load();
    expect(store.get(slotKey("proj-future-stamp", 0))).toBeNull();
  });

  it("ignores entries with the wrong shape", async () => {
    await fs.writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        entries: {
          "proj-malformed": { agentId: 42, agentSessionId: "x", cwd: "/x", capturedAt: 1 },
          "proj-ok": {
            agentId: "claude",
            agentSessionId: "ok-id",
            cwd: "/ok",
            capturedAt: Date.now(),
          },
        },
      }),
      "utf-8"
    );

    const store = new PendingHelpHibernationStore(filePath);
    await store.load();
    expect(store.get(slotKey("proj-malformed", 0))).toBeNull();
    expect(store.get(slotKey("proj-ok", 0))).not.toBeNull();
  });

  it("drops a token captured for the retired assistant CLI, which can never resume", async () => {
    const entry = (agentId: string) => ({
      agentId,
      agentSessionId: "id",
      cwd: "/x",
      capturedAt: Date.now(),
    });
    await fs.writeFile(
      filePath,
      JSON.stringify({
        version: 2,
        entries: {
          [slotKey("proj-retired", 0)]: entry("daintree-assistant"),
          [slotKey("proj-live", 0)]: entry("copilot"),
        },
      }),
      "utf-8"
    );

    const store = new PendingHelpHibernationStore(filePath);
    await store.load();
    expect(store.get(slotKey("proj-retired", 0))).toBeNull();
    expect(store.get(slotKey("proj-live", 0))?.agentId).toBe("copilot");
  });

  it("ignores files written with a future version (forward incompatibility)", async () => {
    await fs.writeFile(
      filePath,
      JSON.stringify({
        version: 99,
        entries: {
          "proj-future": {
            agentId: "claude",
            agentSessionId: "f",
            cwd: "/f",
            capturedAt: Date.now(),
          },
        },
      }),
      "utf-8"
    );

    const store = new PendingHelpHibernationStore(filePath);
    await store.load();
    expect(store.get("proj-future")).toBeNull();
  });

  it("keeps a lane's conversation ownership id across a reload (#17919)", async () => {
    const store = new PendingHelpHibernationStore(filePath);
    await store.load();
    await store.set(slotKey("proj-1", 0), {
      agentId: "claude",
      agentSessionId: "conv-1",
      cwd: "/sessions/proj-1",
      capturedAt: Date.now(),
      conversationOwnershipId: "owner-1",
    });

    const fresh = new PendingHelpHibernationStore(filePath);
    await fresh.load();
    expect(fresh.get(slotKey("proj-1", 0))?.conversationOwnershipId).toBe("owner-1");
  });

  it("names the lane whose pointer can resume a conversation, and none whose pointer can't (#18407)", async () => {
    const store = new PendingHelpHibernationStore(filePath);
    await store.load();
    const entry = (agentSessionId: string, conversationOwnershipId: string) => ({
      agentId: "codex",
      agentSessionId,
      cwd: "/sessions/proj-1",
      capturedAt: Date.now(),
      conversationOwnershipId,
    });
    await store.set(slotKey("proj-1", 2), entry("thread-1", "owner-1"));
    await store.set(slotKey("proj-1", 3), entry("", "owner-2"));

    expect(store.slotKeyOfConversation("owner-1")).toBe(slotKey("proj-1", 2));
    expect(store.slotKeyOfConversation("owner-2")).toBeNull();
    expect(store.slotKeyOfConversation("owner-3")).toBeNull();
  });

  describe("the lane that coordinates (#18143)", () => {
    const entry = (agentSessionId: string, conversationOwnershipId: string) => ({
      agentId: "claude",
      agentSessionId,
      cwd: "/sessions/global",
      capturedAt: Date.now(),
      conversationOwnershipId,
    });

    it("writes two lanes' entries and the coordinator in one write, kept across a reload", async () => {
      const store = new PendingHelpHibernationStore(filePath);
      await store.load();
      await store.set(slotKey("global", 0), entry("conv-a", "held"));
      await store.set(slotKey("global", 1), entry("conv-b", "theirs"));
      await store.commit({ coordinator: { projectId: "elsewhere", slot: 0 } });
      const before = writes.count;

      await store.commit({
        entries: {
          [slotKey("global", 0)]: entry("conv-a", "theirs"),
          [slotKey("global", 1)]: entry("conv-b", "held"),
        },
        coordinator: { projectId: "global", slot: 1 },
      });

      expect(writes.count - before).toBe(1);
      const onDisk = JSON.parse(await fs.readFile(filePath, "utf-8")) as {
        coordinators?: Record<string, number>;
      };
      expect(onDisk.coordinators).toEqual({ elsewhere: 0, global: 1 });
      const fresh = new PendingHelpHibernationStore(filePath);
      await fresh.load();
      expect(fresh.getCoordinator("global")).toBe(1);
      expect(fresh.getCoordinator("elsewhere")).toBe(0);
      expect(fresh.get(slotKey("global", 1))).toMatchObject({
        agentSessionId: "conv-b",
        conversationOwnershipId: "held",
      });
      expect(fresh.get(slotKey("global", 0))).toMatchObject({
        agentSessionId: "conv-a",
        conversationOwnershipId: "theirs",
      });
    });

    it("keeps the coordinator through a later write that names none, and with no lane kept", async () => {
      const store = new PendingHelpHibernationStore(filePath);
      await store.load();
      await store.commit({ coordinator: { projectId: "global", slot: 1 } });
      await store.set(slotKey("proj-1", 0), entry("conv-p", "p"));
      await store.clear(slotKey("proj-1", 0));

      const fresh = new PendingHelpHibernationStore(filePath);
      await fresh.load();
      expect(fresh.getCoordinator("global")).toBe(1);
      expect(fresh.getCoordinator("proj-1")).toBeNull();
      expect(fresh.get(slotKey("proj-1", 0))).toBeNull();
    });

    it("drops a coordinator it can't read and keeps the rest", async () => {
      await fs.writeFile(
        filePath,
        JSON.stringify({
          version: 2,
          entries: { [slotKey("global", 0)]: entry("conv-a", "held") },
          coordinators: { global: "1", other: -1, half: 1.5, ok: 1, first: 0 },
        })
      );

      const store = new PendingHelpHibernationStore(filePath);
      await store.load();

      expect(store.getCoordinator("global")).toBeNull();
      expect(store.getCoordinator("other")).toBeNull();
      expect(store.getCoordinator("half")).toBeNull();
      expect(store.getCoordinator("ok")).toBe(1);
      expect(store.getCoordinator("first")).toBe(0);
      expect(store.get(slotKey("global", 0))?.agentSessionId).toBe("conv-a");
    });
  });

  it("keeps a lane whose ownership id is unreadable, without the id (#17919)", async () => {
    const entry = { agentId: "claude", cwd: "/sessions", capturedAt: Date.now() };
    await fs.writeFile(
      filePath,
      JSON.stringify({
        version: 2,
        entries: {
          [slotKey("proj-1", 0)]: { ...entry, agentSessionId: "a", conversationOwnershipId: 42 },
          [slotKey("proj-1", 1)]: { ...entry, agentSessionId: "b", conversationOwnershipId: "" },
          [slotKey("proj-1", 2)]: { ...entry, agentSessionId: "c" },
        },
      })
    );

    const store = new PendingHelpHibernationStore(filePath);
    await store.load();

    for (const slot of [0, 1, 2]) {
      const loaded = store.get(slotKey("proj-1", slot));
      expect(loaded?.agentSessionId).toBe(["a", "b", "c"][slot]);
      expect(loaded).not.toHaveProperty("conversationOwnershipId");
    }
  });

  it("names the conversations the loaded lanes can reopen, as loaded (#16845)", async () => {
    const entry = { agentId: "claude", cwd: "/sessions", capturedAt: Date.now() };
    await fs.writeFile(
      filePath,
      JSON.stringify({
        version: 2,
        entries: {
          [slotKey("proj-1", 0)]: { ...entry, agentSessionId: "a", conversationOwnershipId: "c-1" },
          [slotKey("proj-1", 1)]: { ...entry, agentSessionId: "", conversationOwnershipId: "c-2" },
          [slotKey("proj-1", 2)]: { ...entry, agentSessionId: "c" },
          [slotKey("proj-3", 0)]: { ...entry, agentSessionId: "f", conversationOwnershipId: "c-4" },
          [slotKey("proj-2", 0)]: {
            ...entry,
            agentSessionId: "d",
            conversationOwnershipId: "c-stale",
            capturedAt: Date.now() - 15 * 24 * 60 * 60 * 1000,
          },
        },
      })
    );

    const store = new PendingHelpHibernationStore(filePath);
    await store.load();
    await store.set(slotKey("proj-1", 0), {
      ...entry,
      agentSessionId: "e",
      conversationOwnershipId: "c-3",
    });

    await store.clear(slotKey("proj-3", 0));

    expect([...store.loadedConversationOwnershipIds()].sort()).toEqual(["c-1", "c-4"]);
  });

  it("never persists the in-memory-only panelWasOpen flag to disk (#10815)", async () => {
    // panelWasOpen drives cold switch-back auto-resume and must stay session-
    // local: if it leaked to disk, a token reloaded on app restart would
    // wrongly auto-reopen + auto-resume a prior session. The in-memory entry
    // keeps the flag; the serialized file must not.
    const capturedAt = Date.now();
    const store = new PendingHelpHibernationStore(filePath);
    await store.load();
    await store.set("proj-1", {
      agentId: "claude",
      agentSessionId: "agent-resume-id",
      cwd: "/sessions/proj-1",
      capturedAt,
      panelWasOpen: true,
    });

    // In-memory read still exposes the flag for the live capture.
    expect(store.get("proj-1")?.panelWasOpen).toBe(true);

    // The serialized JSON must not carry it.
    const raw = await fs.readFile(filePath, "utf-8");
    expect(raw).not.toContain("panelWasOpen");
    const parsed = JSON.parse(raw) as {
      entries: Record<string, Record<string, unknown>>;
    };
    expect(parsed.entries["proj-1"]).not.toHaveProperty("panelWasOpen");

    // A fresh load (simulating an app restart) yields the entry without the
    // flag, so the cold-resume guard reads it as a prior-session token.
    const fresh = new PendingHelpHibernationStore(filePath);
    await fresh.load();
    expect(fresh.get("proj-1")?.panelWasOpen).toBeUndefined();
  });

  it("strips panelWasOpen from a disk file that already contains it (defensive load) (#10815)", async () => {
    // persist() always strips the flag, but a manually-edited / corrupted file
    // could still carry `panelWasOpen: true`. load() must drop it so an
    // app-restart token can never auto-resume a prior session.
    await fs.writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        entries: {
          "proj-tainted": {
            agentId: "claude",
            agentSessionId: "resume-id",
            cwd: "/tainted",
            capturedAt: Date.now(),
            panelWasOpen: true,
          },
        },
      }),
      "utf-8"
    );

    const store = new PendingHelpHibernationStore(filePath);
    await store.load();
    const entry = store.get(slotKey("proj-tainted", 0));
    expect(entry).not.toBeNull();
    expect(entry?.panelWasOpen).toBeUndefined();
  });

  describe("resume at launch (#16753)", () => {
    const entry = (agentSessionId: string) => ({
      agentId: "claude",
      agentSessionId,
      cwd: "/sessions/p",
      capturedAt: Date.now(),
    });

    it("hands the next launch the lanes an update left running, once", async () => {
      const store = new PendingHelpHibernationStore(filePath);
      await store.load();
      await store.set(slotKey("proj-1", 0), entry("id-0"));
      await store.set(slotKey("proj-1", 2), entry("id-2"));
      await store.recordResumeAtLaunch({ [slotKey("proj-1", 2)]: "id-2" }, 1_000);
      // A write after the record (a late capture, the shutdown flush) keeps it.
      await store.set(slotKey("proj-1", 0), entry("id-0b"));

      const next = new PendingHelpHibernationStore(filePath);
      await next.load();
      expect(next.takeResumeAtLaunch()).toEqual({
        lanes: { [slotKey("proj-1", 2)]: "id-2" },
        standing: new Set(),
      });
      expect(next.takeResumeAtLaunch()).toBeNull();
      expect(next.get(slotKey("proj-1", 2))?.agentSessionId).toBe("id-2");
    });

    it("takes the record off disk as it loads, so a crash during that launch resumes nothing", async () => {
      const store = new PendingHelpHibernationStore(filePath);
      await store.load();
      await store.set(slotKey("proj-1", 1), entry("id-1"));
      await store.recordResumeAtLaunch({ [slotKey("proj-1", 1)]: "id-1" }, 1_000);

      const next = new PendingHelpHibernationStore(filePath);
      await next.load();
      expect(JSON.parse(await fs.readFile(filePath, "utf-8"))).not.toHaveProperty("resumeAtLaunch");

      const afterCrash = new PendingHelpHibernationStore(filePath);
      await afterCrash.load();
      expect(afterCrash.takeResumeAtLaunch()).toBeNull();
      expect(afterCrash.get(slotKey("proj-1", 1))?.agentSessionId).toBe("id-1");
    });

    it("resumes nothing when the launch can't take the record off disk", async () => {
      const store = new PendingHelpHibernationStore(filePath);
      await store.load();
      await store.set(slotKey("proj-1", 1), entry("id-1"));
      await store.recordResumeAtLaunch({ [slotKey("proj-1", 1)]: "id-1" }, 1_000);

      writes.fail = true;
      const next = new PendingHelpHibernationStore(filePath);
      await next.load();

      expect(next.takeResumeAtLaunch()).toBeNull();
      expect(next.get(slotKey("proj-1", 1))?.agentSessionId).toBe("id-1");
    });

    it("gives a caller arriving mid-load the loaded entries and record", async () => {
      const store = new PendingHelpHibernationStore(filePath);
      await store.load();
      await store.set(slotKey("proj-1", 1), entry("id-1"));
      await store.recordResumeAtLaunch({ [slotKey("proj-1", 1)]: "id-1" }, 1_000);

      const next = new PendingHelpHibernationStore(filePath);
      const first = next.load();
      await next.load();

      expect(next.get(slotKey("proj-1", 1))?.agentSessionId).toBe("id-1");
      expect(next.takeResumeAtLaunch()?.lanes).toEqual({ [slotKey("proj-1", 1)]: "id-1" });
      await first;
    });

    it("an ordinary write never records one", async () => {
      const store = new PendingHelpHibernationStore(filePath);
      await store.load();
      await store.set(slotKey("proj-1", 0), entry("id-0"));
      await store.recordResumeAtLaunch({});
      expect(JSON.parse(await fs.readFile(filePath, "utf-8"))).not.toHaveProperty("resumeAtLaunch");

      const next = new PendingHelpHibernationStore(filePath);
      await next.load();
      expect(next.takeResumeAtLaunch()).toBeNull();
    });

    it("drops lanes with no conversation id and a record stamped in the future", async () => {
      const write = (resumeAtLaunch: unknown) =>
        fs.writeFile(
          filePath,
          JSON.stringify({
            version: 2,
            entries: { [slotKey("proj-1", 0)]: entry("id-0") },
            resumeAtLaunch,
          }),
          "utf-8"
        );

      await write({
        recordedAt: 1_000,
        lanes: {
          [slotKey("proj-1", 0)]: "id-0",
          [slotKey("proj-1", 1)]: "",
          // Not a lane: no slot, or one past the last.
          "proj-1": "id-x",
          [slotKey("proj-1", 99)]: "id-y",
        },
      });
      const partial = new PendingHelpHibernationStore(filePath);
      await partial.load();
      expect(partial.takeResumeAtLaunch()?.lanes).toEqual({ [slotKey("proj-1", 0)]: "id-0" });

      await write({ recordedAt: Date.now() + 60_000, lanes: { [slotKey("proj-1", 0)]: "id-0" } });
      const future = new PendingHelpHibernationStore(filePath);
      await future.load();
      expect(future.takeResumeAtLaunch()).toBeNull();
    });
  });

  describe("lanes kept running across restarts (#18177)", () => {
    const entry = (agentSessionId: string, capturedAt = Date.now()) => ({
      agentId: "claude",
      agentSessionId,
      cwd: "/sessions/p",
      capturedAt,
    });
    const kept = slotKey("proj-1", 0);
    const sibling = slotKey("proj-1", 1);

    it("hands the next launch a kept lane that was running, by the conversation its pointer names, once", async () => {
      const store = new PendingHelpHibernationStore(filePath);
      await store.load();
      await store.set(kept, entry("conv-0"));
      await store.set(sibling, entry("conv-1"));
      expect(await store.setKeepRunning(kept, true, true)).toBe(true);
      // A capture moving the pointer after the mark is what comes back.
      await store.set(kept, entry("conv-0b"));

      const next = new PendingHelpHibernationStore(filePath);
      await next.load();
      expect(next.takeResumeAtLaunch()).toEqual({
        lanes: { [kept]: "conv-0b" },
        standing: new Set([kept]),
      });
      expect(next.takeResumeAtLaunch()).toBeNull();
      expect(next.isKeptRunning(kept)).toBe(true);
      expect(next.isKeptRunning(sibling)).toBe(false);
    });

    it("takes the mark off disk as it loads, keeping the choice, so a crash during that launch brings nothing back", async () => {
      const store = new PendingHelpHibernationStore(filePath);
      await store.load();
      await store.set(kept, entry("conv-0"));
      await store.setKeepRunning(kept, true, true);

      const next = new PendingHelpHibernationStore(filePath);
      await next.load();
      const onDisk = JSON.parse(await fs.readFile(filePath, "utf-8")) as {
        keepRunning?: Record<string, unknown>;
      };
      expect(onDisk.keepRunning).toEqual({ [kept]: {} });

      const afterCrash = new PendingHelpHibernationStore(filePath);
      await afterCrash.load();
      expect(afterCrash.takeResumeAtLaunch()).toBeNull();
      expect(afterCrash.isKeptRunning(kept)).toBe(true);
    });

    it("brings back nothing when the launch can't take the mark off disk", async () => {
      const store = new PendingHelpHibernationStore(filePath);
      await store.load();
      await store.set(kept, entry("conv-0"));
      await store.setKeepRunning(kept, true, true);

      writes.fail = true;
      const next = new PendingHelpHibernationStore(filePath);
      await next.load();
      expect(next.takeResumeAtLaunch()).toBeNull();
    });

    it("leaves down a kept lane whose run ended, one whose conversation id never came back, and one no longer kept", async () => {
      const store = new PendingHelpHibernationStore(filePath);
      await store.load();
      const idless = slotKey("proj-1", 2);
      const dropped = slotKey("proj-2", 0);
      await store.set(kept, entry("conv-0"));
      await store.set(idless, entry(""));
      await store.set(dropped, entry("conv-x"));
      await store.setKeepRunning(kept, true, true);
      await store.setKeepRunning(idless, true, true);
      await store.setKeepRunning(dropped, true, true);
      await store.setRunning({ [kept]: false });

      const next = new PendingHelpHibernationStore(filePath);
      await next.load();
      await next.setKeepRunning(dropped, false);
      expect(next.takeResumeAtLaunch()).toBeNull();
    });

    it("hands a lane both an update and its choice brought back once, as the update's", async () => {
      const store = new PendingHelpHibernationStore(filePath);
      await store.load();
      await store.set(kept, entry("conv-0"));
      await store.set(sibling, entry("conv-1"));
      await store.setKeepRunning(kept, true, true);
      await store.setKeepRunning(sibling, true, true);
      await store.recordResumeAtLaunch({ [kept]: "conv-0" }, 1_000);

      const next = new PendingHelpHibernationStore(filePath);
      await next.load();
      expect(next.takeResumeAtLaunch()).toEqual({
        lanes: { [kept]: "conv-0", [sibling]: "conv-1" },
        standing: new Set([sibling]),
      });
    });

    it("keeps a running kept lane's pointer past the staleness cutoff, and no other", async () => {
      const old = Date.now() - 30 * 24 * 60 * 60 * 1000;
      await fs.writeFile(
        filePath,
        JSON.stringify({
          version: 2,
          entries: { [kept]: entry("conv-0", old), [sibling]: entry("conv-1", old) },
          keepRunning: { [kept]: { running: true }, [sibling]: {} },
        })
      );

      const store = new PendingHelpHibernationStore(filePath);
      await store.load();
      expect(store.get(kept)?.agentSessionId).toBe("conv-0");
      expect(store.get(sibling)).toBeNull();
      expect(store.takeResumeAtLaunch()?.lanes).toEqual({ [kept]: "conv-0" });
    });

    it("marks only a kept lane running, with its pointer in the same write", async () => {
      const store = new PendingHelpHibernationStore(filePath);
      await store.load();
      await store.setKeepRunning(kept, true);
      const before = writes.count;
      await store.set(kept, entry("conv-0"), true);
      await store.set(sibling, entry("conv-1"), true);
      expect(writes.count - before).toBe(2);

      const onDisk = JSON.parse(await fs.readFile(filePath, "utf-8")) as {
        keepRunning?: Record<string, unknown>;
      };
      expect(onDisk.keepRunning).toEqual({ [kept]: { running: true } });
    });

    it("writes nothing for a mark that doesn't change, and one write for one that does", async () => {
      const store = new PendingHelpHibernationStore(filePath);
      await store.load();
      await store.setKeepRunning(kept, true, true);
      const before = writes.count;
      await store.setRunning({ [kept]: true, [sibling]: false });
      expect(await store.setKeepRunning(kept, true, true)).toBe(true);
      expect(writes.count).toBe(before);

      await store.setRunning({ [kept]: false, [sibling]: true });
      expect(writes.count).toBe(before + 1);
    });

    it("says a choice wasn't saved, holds it, and writes it again when asked for again", async () => {
      const store = new PendingHelpHibernationStore(filePath);
      await store.load();
      await store.set(kept, entry("conv-0"));
      await store.setKeepRunning(kept, true, true);

      writes.fail = true;
      expect(await store.setKeepRunning(kept, false)).toBe(false);
      expect(store.isKeptRunning(kept)).toBe(false);
      expect(await store.setKeepRunning(kept, false)).toBe(false);

      writes.fail = false;
      const before = writes.count;
      expect(await store.setKeepRunning(kept, false)).toBe(true);
      expect(writes.count).toBe(before + 1);
      const onDisk = JSON.parse(await fs.readFile(filePath, "utf-8")) as {
        keepRunning?: Record<string, unknown>;
      };
      expect(onDisk.keepRunning).toBeUndefined();
      expect(await store.setKeepRunning(kept, false)).toBe(true);
      expect(writes.count).toBe(before + 1);
    });

    it("answers an ask for the choice a pending write carries once that write lands", async () => {
      const store = new PendingHelpHibernationStore(filePath);
      await store.load();
      writes.fail = true;
      const first = store.setKeepRunning(kept, true);
      const again = store.setKeepRunning(kept, true);
      expect(await first).toBe(false);
      expect(await again).toBe(false);
    });

    it("lands what failed to write when flushed", async () => {
      const store = new PendingHelpHibernationStore(filePath);
      await store.load();
      await store.setKeepRunning(kept, true, true);
      writes.fail = true;
      await store.setRunning({ [kept]: false });
      writes.fail = false;

      await store.flush();

      const onDisk = JSON.parse(await fs.readFile(filePath, "utf-8")) as {
        keepRunning?: Record<string, unknown>;
      };
      expect(onDisk.keepRunning).toEqual({ [kept]: {} });
    });

    it("leaves down a kept lane started on another conversation since this launch read it", async () => {
      const store = new PendingHelpHibernationStore(filePath);
      await store.load();
      await store.set(kept, entry("conv-0"));
      await store.setKeepRunning(kept, true, true);

      const next = new PendingHelpHibernationStore(filePath);
      await next.load();
      // A view started the lane on another conversation before the resume took its batch.
      await next.set(kept, entry("conv-new"));
      expect(next.takeResumeAtLaunch()).toBeNull();
    });

    it("drops the choice with the conversation unless the lane starts over", async () => {
      const store = new PendingHelpHibernationStore(filePath);
      await store.load();
      await store.set(kept, entry("conv-0"));
      await store.set(sibling, entry("conv-1"));
      await store.setKeepRunning(kept, true, true);
      await store.setKeepRunning(sibling, true, true);

      await store.clear(kept);
      await store.clear(sibling, { keepRunningChoice: true });

      const next = new PendingHelpHibernationStore(filePath);
      await next.load();
      expect(next.isKeptRunning(kept)).toBe(false);
      expect(next.isKeptRunning(sibling)).toBe(true);
      expect(next.takeResumeAtLaunch()).toBeNull();
    });

    it("forgets a removed project's choices and no other's", async () => {
      const other = slotKey("proj-2", 0);
      const store = new PendingHelpHibernationStore(filePath);
      await store.load();
      await store.setKeepRunning(kept, true);
      await store.setKeepRunning(sibling, true);
      await store.setKeepRunning(other, true);

      await store.forgetKeepRunning("proj-1");

      const next = new PendingHelpHibernationStore(filePath);
      await next.load();
      expect([kept, sibling, other].map((key) => next.isKeptRunning(key))).toEqual([
        false,
        false,
        true,
      ]);
    });

    it("drops a choice it can't read and keeps the rest", async () => {
      await fs.writeFile(
        filePath,
        JSON.stringify({
          version: 2,
          entries: { [kept]: entry("conv-0") },
          keepRunning: { [kept]: { running: true }, "proj-1": {}, [sibling]: "yes" },
        })
      );

      const store = new PendingHelpHibernationStore(filePath);
      await store.load();
      expect(store.isKeptRunning(kept)).toBe(true);
      expect(store.isKeptRunning("proj-1")).toBe(false);
      expect(store.isKeptRunning(sibling)).toBe(false);
      expect(store.takeResumeAtLaunch()?.lanes).toEqual({ [kept]: "conv-0" });
    });
  });

  describe("rewriteProjectPath", () => {
    it("rebases only the matching project's cwd and persists it", async () => {
      const store = new PendingHelpHibernationStore(filePath);
      await store.load();
      await store.set("proj-1", {
        agentId: "claude",
        agentSessionId: "id-1",
        cwd: "/old/project/sub",
        capturedAt: Date.now(),
      });
      await store.set("proj-2", {
        agentId: "claude",
        agentSessionId: "id-2",
        cwd: "/old/project/sub",
        capturedAt: Date.now(),
      });

      await store.rewriteProjectPath("proj-1", "/old/project", "/new/renamed");

      expect(store.get("proj-1")?.cwd).toBe("/new/renamed/sub");
      expect(store.get("proj-2")?.cwd).toBe("/old/project/sub");

      const fresh = new PendingHelpHibernationStore(filePath);
      await fresh.load();
      expect(fresh.get("proj-1")?.cwd).toBe("/new/renamed/sub");
    });

    it("is a no-op for a missing project or a cwd outside the old root", async () => {
      const store = new PendingHelpHibernationStore(filePath);
      await store.load();
      await store.set("proj-1", {
        agentId: "claude",
        agentSessionId: "id-1",
        cwd: "/elsewhere/dir",
        capturedAt: Date.now(),
      });

      await store.rewriteProjectPath("missing", "/old/project", "/new/renamed");
      await store.rewriteProjectPath("proj-1", "/old/project", "/new/renamed");

      expect(store.get("proj-1")?.cwd).toBe("/elsewhere/dir");
    });
  });
});
