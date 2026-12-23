import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: {
    getPath: vi.fn(() => path.join(os.tmpdir(), `unused-userdata-${process.pid}`)),
    hasSingleInstanceLock: vi.fn(() => true),
  },
}));

const { getCompileCacheDir } = vi.hoisted(() => ({
  getCompileCacheDir: vi.fn<() => string | undefined>(),
}));

vi.mock("node:module", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:module")>();
  return { ...actual, default: actual, getCompileCacheDir };
});

vi.mock("../../utils/logger.js", () => ({
  logInfo: vi.fn(),
  logError: vi.fn(),
}));

import { app } from "electron";
import { logInfo } from "../../utils/logger.js";
import {
  initializeOwnCompileCacheCleanup,
  runOwnCompileCacheCleanup,
} from "../OwnCompileCacheCleanupService.js";

const CURRENT = "v24.22.2-arm64-aec97084-501";
const OLD_RUNTIME = "v24.14.0-arm64-12cce18c-501";
const OLD_BUILD = "v24.22.2-arm64-c7e6146f-501";
const OLD_WINDOWS = "v24.19.0-x64-2db1a721";

let base: string;
let root: string;

async function seed(name: string): Promise<string> {
  const dir = path.join(root, name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "blob"), "x");
  return dir;
}

async function remaining(): Promise<string[]> {
  return (await fs.readdir(root)).sort();
}

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), "daintree-own-compile-cache-"));
  root = path.join(base, "compile-cache");
  await fs.mkdir(root);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(base, { recursive: true, force: true });
});

describe("runOwnCompileCacheCleanup", () => {
  it("keeps only the live directory, however old its mtime is", async () => {
    const current = await seed(CURRENT);
    await Promise.all([OLD_RUNTIME, OLD_BUILD, OLD_WINDOWS].map(seed));
    // A fully warm cache is never written to, so the live directory can be the
    // oldest one there.
    const ancient = new Date("2020-01-01");
    await fs.utimes(current, ancient, ancient);

    const result = await runOwnCompileCacheCleanup(root, current);

    expect(result).toEqual({ removed: 3, failed: 0 });
    expect(await remaining()).toEqual([CURRENT]);
    expect(await fs.readdir(current)).toEqual(["blob"]);
  });

  it("removes nothing when the live directory is outside the root", async () => {
    await seed(OLD_RUNTIME);
    const elsewhere = path.join(base, "compile-cache-other", CURRENT);
    await fs.mkdir(elsewhere, { recursive: true });

    await runOwnCompileCacheCleanup(root, elsewhere);

    expect(await remaining()).toEqual([OLD_RUNTIME]);
  });

  it("removes nothing when the live directory does not exist", async () => {
    await seed(OLD_RUNTIME);

    await runOwnCompileCacheCleanup(root, path.join(root, CURRENT));

    expect(await remaining()).toEqual([OLD_RUNTIME]);
  });

  it("leaves files and directories Node did not name", async () => {
    const current = await seed(CURRENT);
    const foreign = [
      "notes",
      "v24.14.0-backup-deadbeef",
      "v24.14.0-arm64-12cce18",
      "v24.14.0-deadbeef",
    ];
    await Promise.all(foreign.map(seed));
    await fs.writeFile(path.join(root, "v24.14.0-arm64-12cce18c-502"), "x");

    await runOwnCompileCacheCleanup(root, current);

    expect(await remaining()).toEqual([...foreign, "v24.14.0-arm64-12cce18c-502", CURRENT].sort());
  });

  it("removes nothing when no compile cache is active", async () => {
    await seed(OLD_RUNTIME);

    getCompileCacheDir.mockReturnValue(undefined);
    const realpath = vi.spyOn(fs, "realpath");

    await runOwnCompileCacheCleanup(root);

    expect(realpath).not.toHaveBeenCalled();
    expect(await remaining()).toEqual([OLD_RUNTIME]);
  });

  it("keeps the same runtime's directory with and without a uid", async () => {
    const portable = CURRENT.replace(/-501$/, "");
    const current = await seed(portable);
    await seed(CURRENT);
    await seed(OLD_RUNTIME);

    await runOwnCompileCacheCleanup(root, current);

    expect(await remaining()).toEqual([portable, CURRENT]);
  });

  it("never follows a symlinked directory out of the root", async () => {
    const current = await seed(CURRENT);
    const outside = path.join(base, "outside");
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, "keep"), "x");
    await fs.symlink(outside, path.join(root, OLD_RUNTIME), "junction");

    await runOwnCompileCacheCleanup(root, current);

    expect(await fs.readdir(outside)).toEqual(["keep"]);
    expect(await remaining()).toEqual([OLD_RUNTIME, CURRENT].sort());
  });

  it("sweeps a root reached through a symlink", async () => {
    await seed(CURRENT);
    await seed(OLD_RUNTIME);
    const link = path.join(base, "link");
    await fs.symlink(root, link, "junction");

    const result = await runOwnCompileCacheCleanup(link, path.join(root, CURRENT));

    expect(result.removed).toBe(1);
    expect(await remaining()).toEqual([CURRENT]);
  });

  it("carries on past a directory that cannot be removed", async () => {
    const current = await seed(CURRENT);
    await seed(OLD_RUNTIME);
    await seed(OLD_BUILD);
    vi.spyOn(fs, "rm").mockRejectedValueOnce(Object.assign(new Error("locked"), { code: "EBUSY" }));

    const result = await runOwnCompileCacheCleanup(root, current);

    expect(result).toEqual({ removed: 1, failed: 1 });
    const left = await remaining();
    expect(left).toHaveLength(2);
    expect(left).toContain(CURRENT);
  });
});

describe("initializeOwnCompileCacheCleanup", () => {
  beforeEach(async () => {
    vi.mocked(app.getPath).mockReturnValue(base);
    vi.mocked(logInfo).mockClear();
    getCompileCacheDir.mockReturnValue(await seed(CURRENT));
    await seed(OLD_RUNTIME);
  });

  it("sweeps the profile's cache around the directory main is using", async () => {
    vi.mocked(app.hasSingleInstanceLock).mockReturnValue(true);

    initializeOwnCompileCacheCleanup();

    await vi.waitFor(() => expect(logInfo).toHaveBeenCalled());
    expect(await remaining()).toEqual([CURRENT]);
  });

  it("does nothing without the single-instance lock", () => {
    vi.mocked(app.hasSingleInstanceLock).mockReturnValue(false);
    getCompileCacheDir.mockClear();

    initializeOwnCompileCacheCleanup();

    expect(getCompileCacheDir).not.toHaveBeenCalled();
  });
});
