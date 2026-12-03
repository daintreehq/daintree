import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { FSWatcher } from "fs";

type ChangeCallback = (eventType: string, filename: string | Buffer | null) => void;

interface FakeHandle {
  dir: string;
  emit: ChangeCallback;
  fail: (error: Error) => void;
  close: ReturnType<typeof vi.fn>;
}

const { handles, identities } = vi.hoisted(() => ({
  handles: [] as FakeHandle[],
  identities: new Map<string, number>(),
}));

vi.mock("fs", () => ({
  statSync: vi.fn((dir: string) => {
    const ino = identities.get(dir);
    if (ino === undefined) throw new Error(`ENOENT: no such file or directory, stat '${dir}'`);
    return { dev: 1, ino };
  }),
  watch: vi.fn((dir: string, _options: unknown, callback: ChangeCallback) => {
    let onError: ((error: Error) => void) | undefined;
    const handle: FakeHandle = {
      dir,
      emit: callback,
      fail: (error) => onError?.(error),
      close: vi.fn(),
    };
    handles.push(handle);
    return {
      close: handle.close,
      on: vi.fn((event: string, listener: (error: Error) => void) => {
        if (event === "error") onError = listener;
      }),
    } as unknown as FSWatcher;
  }),
}));

import { watch } from "fs";
import { _resetDirectoryWatchesForTesting, watchDirectory } from "../directoryWatch.js";

const originalPlatform = process.platform;

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
}

describe("watchDirectory", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    handles.length = 0;
    identities.clear();
    for (const dir of ["/repo/.git", "/repo/.git/", "/repo/.git/logs", "C:\\repo\\.git"]) {
      identities.set(dir, 1);
    }
    _resetDirectoryWatchesForTesting();
  });

  afterEach(() => {
    setPlatform(originalPlatform);
  });

  it("watches non-persistently and throws when the directory can't be watched", () => {
    setPlatform("linux");
    vi.mocked(watch).mockImplementationOnce(() => {
      throw new Error("ENOENT: no such file or directory");
    });

    expect(() => watchDirectory("/repo/.git/missing", vi.fn())).toThrow("ENOENT");

    watchDirectory("/repo/.git", vi.fn());
    expect(vi.mocked(watch).mock.calls.at(-1)?.[1]).toEqual({ persistent: false });
  });

  describe("on macOS", () => {
    beforeEach(() => setPlatform("darwin"));

    it("never closes a released handle, and reuses it for the next watch of that directory", () => {
      const first = vi.fn();
      const lease = watchDirectory("/repo/.git", first);
      lease.close();

      expect(handles).toHaveLength(1);
      expect(handles[0]!.close).not.toHaveBeenCalled();

      // A parked handle reports to nobody.
      handles[0]!.emit("rename", "HEAD");
      expect(first).not.toHaveBeenCalled();

      const second = vi.fn();
      watchDirectory("/repo/.git/", second);
      expect(handles).toHaveLength(1);
      handles[0]!.emit("rename", "HEAD");
      expect(second).toHaveBeenCalledWith("rename", "HEAD");
    });

    it("shares one handle between watchers of the same directory", () => {
      const a = vi.fn();
      const b = vi.fn();
      const leaseA = watchDirectory("/repo/.git", a);
      watchDirectory("/repo/.git", b);
      watchDirectory("/repo/.git/logs", vi.fn());

      expect(handles.map((h) => h.dir)).toEqual(["/repo/.git", "/repo/.git/logs"]);
      handles[0]!.emit("change", "index");
      expect(a).toHaveBeenCalledWith("change", "index");
      expect(b).toHaveBeenCalledWith("change", "index");

      leaseA.close();
      leaseA.close();
      handles[0]!.emit("change", "HEAD");
      expect(a).toHaveBeenCalledTimes(1);
      expect(b).toHaveBeenCalledTimes(2);
    });

    it("skips a watcher released by an earlier listener in the same dispatch", () => {
      const b = vi.fn();
      let leaseB: { close(): void } | undefined;
      const a = vi.fn(() => leaseB?.close());
      watchDirectory("/repo/.git", a);
      leaseB = watchDirectory("/repo/.git", b);

      handles[0]!.emit("rename", "HEAD");

      expect(a).toHaveBeenCalledTimes(1);
      expect(b).not.toHaveBeenCalled();
    });

    it("refuses a parked directory that is gone, as fs.watch would", () => {
      watchDirectory("/repo/.git", vi.fn()).close();
      identities.delete("/repo/.git");

      expect(() => watchDirectory("/repo/.git", vi.fn())).toThrow("ENOENT");
      expect(handles).toHaveLength(1);
    });

    it("opens a fresh handle for a directory recreated since its handle opened", () => {
      const stale = vi.fn();
      watchDirectory("/repo/.git", stale);
      identities.set("/repo/.git", 2);

      const fresh = vi.fn();
      watchDirectory("/repo/.git", fresh);
      expect(handles).toHaveLength(2);
      expect(handles[0]!.close).not.toHaveBeenCalled();

      handles[1]!.emit("rename", "HEAD");
      expect(fresh).toHaveBeenCalledTimes(1);
      expect(stale).not.toHaveBeenCalled();

      // The recreated directory's handle is the one later watches share.
      const later = vi.fn();
      watchDirectory("/repo/.git", later);
      expect(handles).toHaveLength(2);
      handles[1]!.emit("rename", "index");
      expect(later).toHaveBeenCalledTimes(1);
    });

    it("drops a handle that errored, so the next watch opens a fresh one", () => {
      const onError = vi.fn();
      const lease = watchDirectory("/repo/.git", vi.fn(), onError);
      const error = new Error("EPERM");

      handles[0]!.fail(error);
      expect(onError).toHaveBeenCalledWith(error);

      const next = vi.fn();
      watchDirectory("/repo/.git", next);
      expect(handles).toHaveLength(2);
      handles[1]!.emit("rename", "HEAD");
      expect(next).toHaveBeenCalledTimes(1);

      // Releasing the dead lease must not touch the fresh handle.
      lease.close();
      expect(handles[1]!.close).not.toHaveBeenCalled();
    });
  });

  describe("off macOS", () => {
    beforeEach(() => setPlatform("linux"));

    it("gives every watcher its own handle and closes it on release", () => {
      const a = vi.fn();
      const b = vi.fn();
      const leaseA = watchDirectory("/repo/.git", a);
      const leaseB = watchDirectory("/repo/.git", b);

      expect(handles).toHaveLength(2);
      handles[0]!.emit("rename", "HEAD");
      expect(a).toHaveBeenCalledTimes(1);
      expect(b).not.toHaveBeenCalled();

      leaseA.close();
      leaseA.close();
      expect(handles[0]!.close).toHaveBeenCalledTimes(1);
      expect(handles[1]!.close).not.toHaveBeenCalled();

      leaseB.close();
      expect(handles[1]!.close).toHaveBeenCalledTimes(1);
    });

    it("swallows a close that throws on a stale handle", () => {
      const lease = watchDirectory("C:\\repo\\.git", vi.fn());
      handles[0]!.close.mockImplementation(() => {
        throw new Error("EPERM: operation not permitted");
      });

      expect(() => lease.close()).not.toThrow();
    });
  });
});
