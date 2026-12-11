import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BackupSuspensionNotice } from "../DatabaseMaintenanceService.js";

interface FakeWebContents {
  id: number;
  send: ReturnType<typeof vi.fn>;
  loading: boolean;
  crashed: boolean;
  isDestroyed: () => boolean;
  isLoadingMainFrame: () => boolean;
  isCrashed: () => boolean;
}

const { views, cachedIds, suspensionListeners } = vi.hoisted(() => ({
  views: [] as FakeWebContents[],
  cachedIds: new Set<number>(),
  suspensionListeners: [] as Array<(notice: BackupSuspensionNotice) => void>,
}));

vi.mock("../../window/webContentsRegistry.js", () => ({
  getAllAppWebContents: () => views,
  isCachedViewWebContents: (id: number) => cachedIds.has(id),
}));

vi.mock("../DatabaseMaintenanceService.js", () => ({
  getDatabaseMaintenanceService: () => ({
    onBackupsSuspended: (listener: (notice: BackupSuspensionNotice) => void) => {
      suspensionListeners.push(listener);
      return () => {
        suspensionListeners.splice(suspensionListeners.indexOf(listener), 1);
      };
    },
  }),
}));

import { CHANNELS } from "../../ipc/channels.js";
import {
  buildDatabaseBackupNotice,
  formatBackupTime,
  installDatabaseBackupNotice,
  noteDatabaseNoticeRendererReady,
  resetDatabaseBackupNoticeForTest,
  showDatabaseBackupNotice,
} from "../databaseBackupNotice.js";

const WRITTEN_AT = Date.UTC(2026, 9, 30, 14, 5);
const DAY_EARLIER = WRITTEN_AT - 24 * 60 * 60 * 1000;
const SAVED = { kind: "saved", writtenAt: WRITTEN_AT } as const;
const CORRUPTION: BackupSuspensionNotice = { reason: "corruption", backup: SAVED };
const VERIFICATION: BackupSuspensionNotice = { reason: "verification", backup: SAVED };

function view(
  id: number,
  opts: { cached?: boolean; destroyed?: boolean; ready?: boolean } = {}
): FakeWebContents {
  if (opts.cached) cachedIds.add(id);
  const wc: FakeWebContents = {
    id,
    send: vi.fn(),
    loading: false,
    crashed: false,
    isDestroyed: () => opts.destroyed ?? false,
    isLoadingMainFrame: () => wc.loading,
    isCrashed: () => wc.crashed,
  };
  views.push(wc);
  if (opts.ready ?? true) noteDatabaseNoticeRendererReady(id);
  return wc;
}

const toastsSentTo = (wc: FakeWebContents) =>
  wc.send.mock.calls
    .filter(([channel]) => channel === CHANNELS.NOTIFICATION_SHOW_TOAST)
    .map(([, payload]) => payload as { title: string });

describe("databaseBackupNotice", () => {
  beforeEach(() => {
    views.length = 0;
    cachedIds.clear();
    suspensionListeners.length = 0;
    resetDatabaseBackupNoticeForTest();
  });

  afterEach(() => {
    resetDatabaseBackupNoticeForTest();
  });

  describe("confirmed corruption", () => {
    it("names when the preserved backup was written and what relaunching will try", () => {
      const { inboxMessage: message, duration } = buildDatabaseBackupNotice(CORRUPTION);

      expect(message).toContain(formatBackupTime(WRITTEN_AT));
      expect(message).not.toContain(formatBackupTime(DAY_EARLIER));
      expect(message).toMatch(/relaunching will try to recover from that backup/i);
      expect(message).toMatch(/successful restore won't include changes made since/i);
      expect(message).toMatch(/if the backup can't be used, the database starts fresh/i);
      // Recovery can still fail or fall back to a fresh database.
      expect(message).not.toMatch(/will (be )?restore|has been restored|will recover/i);
      expect(duration).toBe(0);
    });

    it("is shown through quiet hours, since every minute it waits is unrecoverable work", () => {
      expect(buildDatabaseBackupNotice(CORRUPTION).urgent).toBe(true);
      expect(buildDatabaseBackupNotice(VERIFICATION).urgent).toBeUndefined();
    });

    it("promises no restore when there is no backup to restore", () => {
      const { message, inboxMessage } = buildDatabaseBackupNotice({
        reason: "corruption",
        backup: { kind: "missing" },
      });

      for (const text of [message, inboxMessage]) {
        expect(text).toMatch(/no earlier backup/i);
        expect(text).toMatch(/fresh/i);
        expect(text).not.toMatch(/restor|recover from that backup/i);
      }
    });

    it("keeps the recovery wording without a time when the backup's metadata is unreadable", () => {
      const { inboxMessage: message } = buildDatabaseBackupNotice({
        reason: "corruption",
        backup: { kind: "unreadable" },
      });

      expect(message).toMatch(/recover from that backup/i);
      expect(message).not.toMatch(/no earlier backup|\(saved/i);
    });
  });

  describe("repeated verification failures", () => {
    it.each([
      ["saved", SAVED],
      ["unreadable", { kind: "unreadable" } as const],
      ["missing", { kind: "missing" } as const],
    ])("says backups stopped with no restore or relaunch claim (%s backup)", (_label, backup) => {
      const payload = buildDatabaseBackupNotice({ reason: "verification", backup });

      expect(payload.inboxMessage).toMatch(/stopped making them/i);
      for (const text of [payload.message, payload.inboxMessage]) {
        expect(text).not.toMatch(/restor|recover|relaunch|restart|corrupt|damage/i);
      }
      expect(payload.title).not.toBe(buildDatabaseBackupNotice(CORRUPTION).title);
      // Raised by an idle tick while the user is away: a timed toast would be gone.
      expect(payload.duration).toBe(0);
    });

    it("names when the kept backup was written", () => {
      const { message, inboxMessage } = buildDatabaseBackupNotice(VERIFICATION);

      for (const text of [message, inboxMessage]) {
        expect(text).toContain(formatBackupTime(WRITTEN_AT));
        expect(text).not.toContain(formatBackupTime(DAY_EARLIER));
      }
      expect(message).toMatch(/aren't backed up/i);
      expect(inboxMessage).toMatch(/changes made since then aren't backed up/i);
    });

    it("says nothing is backed up when no backup exists", () => {
      const { message, inboxMessage } = buildDatabaseBackupNotice({
        reason: "verification",
        backup: { kind: "missing" },
      });

      expect(inboxMessage).toMatch(/no earlier backup exists/i);
      for (const text of [message, inboxMessage]) {
        expect(text).toMatch(/nothing is backed up/i);
        expect(text).not.toMatch(/existing backup/i);
      }
    });

    it("keeps the existing backup without a time when its metadata is unreadable", () => {
      const { inboxMessage: message } = buildDatabaseBackupNotice({
        reason: "verification",
        backup: { kind: "unreadable" },
      });

      expect(message).toMatch(/existing backup is kept/i);
      expect(message).not.toMatch(/no earlier backup|, saved /i);
    });

    it("rate-limits apart from the corruption notice", () => {
      expect(buildDatabaseBackupNotice(VERIFICATION).rateLimitKey).not.toBe(
        buildDatabaseBackupNotice(CORRUPTION).rateLimitKey
      );
    });
  });

  describe("toast copy (#18442)", () => {
    const BACKUPS = [SAVED, { kind: "unreadable" } as const, { kind: "missing" } as const];
    const NOTICES: BackupSuspensionNotice[] = BACKUPS.flatMap((backup) => [
      { reason: "corruption", backup },
      { reason: "verification", backup },
    ]);
    // The backup time is masked first: some locales punctuate it ("p.m.").
    const sentences = (text: string) =>
      text
        .replace(formatBackupTime(WRITTEN_AT), "TIME")
        .split(/[.!?](?:\s|$)/)
        .filter((s) => s.trim());

    it.each(NOTICES.map((notice) => [`${notice.reason}/${notice.backup.kind}`, notice] as const))(
      "keeps the toast to two sentences and the whole explanation for the inbox row (%s)",
      (_label, notice) => {
        const { message, inboxMessage } = buildDatabaseBackupNotice(notice);

        expect(sentences(message).length).toBeLessThanOrEqual(2);
        expect(inboxMessage!.length).toBeGreaterThan(message.length);
        expect(message.replace(formatBackupTime(WRITTEN_AT), "TIME")).not.toMatch(/[/\\]/);
      }
    );

    it.each(BACKUPS.map((backup) => [backup.kind, backup] as const))(
      "tells the user to relaunch in the damage toast itself (%s backup)",
      (_label, backup) => {
        const { message, inboxMessage } = buildDatabaseBackupNotice({
          reason: "corruption",
          backup,
        });

        expect(message).toMatch(/relaunch/i);
        expect(inboxMessage).toMatch(/repositories and worktrees on disk aren't affected/i);
        expect(message).not.toMatch(/will (be )?restore|has been restored|will recover/i);
      }
    );
  });

  it("formats the backup's local date and time", () => {
    const local = new Date(2026, 9, 23, 14, 7).getTime();
    const shown = formatBackupTime(local);

    expect(shown).toContain("2026");
    expect(shown).toContain("23");
    expect(shown).toContain("07");
    expect(formatBackupTime(local - 24 * 60 * 60 * 1000)).not.toContain("23");
  });

  describe("delivery", () => {
    it("sends one copy where the user is looking, not one per cached project view", () => {
      const active = view(1);
      const cached = view(2, { cached: true });

      showDatabaseBackupNotice(CORRUPTION);

      expect(toastsSentTo(active)).toEqual([buildDatabaseBackupNotice(CORRUPTION)]);
      expect(toastsSentTo(cached)).toEqual([]);
    });

    it("falls back to a cached view when nothing else is live", () => {
      const cached = view(2, { cached: true });
      view(3, { destroyed: true });

      showDatabaseBackupNotice(CORRUPTION);

      expect(toastsSentTo(cached)).toHaveLength(1);
    });

    it("holds the notice while no window is open and delivers it once one is interactive", () => {
      showDatabaseBackupNotice(CORRUPTION);

      const reopened = view(4);
      noteDatabaseNoticeRendererReady(4);

      expect(toastsSentTo(reopened)).toEqual([buildDatabaseBackupNotice(CORRUPTION)]);
    });

    it("waits for a loading window's first-interactive instead of sending into it", () => {
      const loading = view(8, { ready: false });

      showDatabaseBackupNotice(CORRUPTION);
      expect(toastsSentTo(loading)).toEqual([]);

      noteDatabaseNoticeRendererReady(8);
      noteDatabaseNoticeRendererReady(8);
      expect(toastsSentTo(loading)).toEqual([buildDatabaseBackupNotice(CORRUPTION)]);
    });

    it("holds the notice while a renderer reloads and delivers it once it is interactive again", () => {
      const reloading = view(14);
      reloading.loading = true;

      showDatabaseBackupNotice(CORRUPTION);
      expect(toastsSentTo(reloading)).toEqual([]);

      reloading.loading = false;
      noteDatabaseNoticeRendererReady(14);
      expect(toastsSentTo(reloading)).toEqual([buildDatabaseBackupNotice(CORRUPTION)]);
    });

    it("skips a crashed renderer and reaches it once it has recovered", () => {
      const crashed = view(16);
      crashed.crashed = true;

      showDatabaseBackupNotice(CORRUPTION);
      expect(toastsSentTo(crashed)).toEqual([]);

      crashed.crashed = false;
      noteDatabaseNoticeRendererReady(16);
      expect(toastsSentTo(crashed)).toHaveLength(1);
    });

    it("ignores a first-interactive from a sender with no local view", () => {
      showDatabaseBackupNotice(CORRUPTION);
      noteDatabaseNoticeRendererReady(19);

      // Registered later but not yet interactive: the earlier report must not count.
      const loading = view(19, { ready: false });
      showDatabaseBackupNotice(VERIFICATION);
      expect(toastsSentTo(loading)).toEqual([]);

      noteDatabaseNoticeRendererReady(19);
      expect(toastsSentTo(loading)).toEqual([buildDatabaseBackupNotice(CORRUPTION)]);
    });

    it("keeps the notice when every send fails, for the next ready renderer", () => {
      const closing = view(9);
      closing.send.mockImplementation(() => {
        throw new Error("Render frame was disposed");
      });

      showDatabaseBackupNotice(CORRUPTION);
      const next = view(10);

      expect(toastsSentTo(next)).toEqual([buildDatabaseBackupNotice(CORRUPTION)]);
    });

    it("counts a notice delivered when one of several recipients fails", () => {
      const closing = view(11);
      closing.send.mockImplementation(() => {
        throw new Error("Render frame was disposed");
      });
      const other = view(12);

      showDatabaseBackupNotice(CORRUPTION);
      const later = view(13);

      expect(toastsSentTo(other)).toHaveLength(1);
      expect(toastsSentTo(later)).toEqual([]);
    });

    it("keeps a held corruption notice over a later backups-stopped one", () => {
      showDatabaseBackupNotice(CORRUPTION);
      showDatabaseBackupNotice(VERIFICATION);

      const reopened = view(5);

      expect(toastsSentTo(reopened)).toEqual([buildDatabaseBackupNotice(CORRUPTION)]);
    });

    it("replaces a held backups-stopped notice with corruption", () => {
      showDatabaseBackupNotice(VERIFICATION);
      showDatabaseBackupNotice(CORRUPTION);

      const reopened = view(6);

      expect(toastsSentTo(reopened)).toEqual([buildDatabaseBackupNotice(CORRUPTION)]);
    });

    it("subscribes once however often it is installed, and delivers what the service reports", () => {
      const active = view(7);
      installDatabaseBackupNotice();
      installDatabaseBackupNotice();

      expect(suspensionListeners).toHaveLength(1);
      suspensionListeners[0](VERIFICATION);
      expect(toastsSentTo(active)).toEqual([buildDatabaseBackupNotice(VERIFICATION)]);
    });
  });
});
