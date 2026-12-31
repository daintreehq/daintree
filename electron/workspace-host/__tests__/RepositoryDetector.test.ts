import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { lstat, watch } = vi.hoisted(() => ({
  lstat: vi.fn(),
  watch: {
    onChange: null as ((type: string, name: string | null) => void) | null,
    onError: null as ((error: Error) => void) | null,
    fail: false,
    opened: 0,
    closed: 0,
  },
}));

vi.mock("fs/promises", () => ({ lstat, default: { lstat } }));
vi.mock("../../utils/directoryWatch.js", () => ({
  watchDirectory: (
    _dir: string,
    onChange: NonNullable<typeof watch.onChange>,
    onError: NonNullable<typeof watch.onError>
  ) => {
    if (watch.fail) throw new Error("ENOSPC");
    watch.opened++;
    watch.onChange = onChange;
    watch.onError = onError;
    return { close: () => watch.closed++ };
  },
}));

import { RepositoryDetector } from "../RepositoryDetector.js";

const absent = () => Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
const marker = (mtimeMs = 1) => Promise.resolve({ ino: 7, mtimeMs, ctimeMs: mtimeMs });

describe("RepositoryDetector (#18591)", () => {
  let backgrounded: boolean;
  const isRepositoryRoot = vi.fn<() => Promise<boolean>>();
  const onDetected = vi.fn();
  let detector: RepositoryDetector;

  beforeEach(() => {
    vi.useFakeTimers();
    lstat.mockReset().mockImplementation(absent);
    isRepositoryRoot.mockReset().mockResolvedValue(true);
    onDetected.mockReset();
    Object.assign(watch, {
      onChange: null,
      onError: null,
      fail: false,
      opened: 0,
      closed: 0,
    });
    backgrounded = false;
    detector = new RepositoryDetector({
      isBackgrounded: () => backgrounded,
      isRepositoryRoot,
      onDetected,
    });
  });

  afterEach(() => {
    detector.stop();
    vi.useRealTimers();
  });

  const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

  it("reports a repository once and lets go of everything it held", async () => {
    detector.start("/folder");
    await settle();
    lstat.mockImplementation(() => marker());
    watch.onChange!("rename", ".git");
    await settle(200);

    expect(onDetected).toHaveBeenCalledOnce();
    expect(watch.closed).toBe(watch.opened);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never runs git in a folder with no .git, however busy or long open", async () => {
    detector.start("/folder");
    for (let i = 0; i < 50; i++) watch.onChange!("change", `file-${i}.ts`);
    await settle(60 * 60_000);

    expect(isRepositoryRoot).not.toHaveBeenCalled();
    expect(lstat.mock.calls.length).toBeLessThanOrEqual(121);
  });

  it("finds a repository created before the watch was armed", async () => {
    lstat.mockImplementation(() => marker());
    detector.start("/folder");
    await settle();
    expect(onDetected).toHaveBeenCalledOnce();
  });

  it("finds one without a working watch, and arms the watch when it can", async () => {
    watch.fail = true;
    detector.start("/folder");
    await settle();
    lstat.mockImplementation(() => marker());
    isRepositoryRoot.mockResolvedValue(false);
    watch.fail = false;
    await settle(30_000);
    expect(watch.opened).toBe(1);
    isRepositoryRoot.mockResolvedValue(true);
    await settle(1_000);
    expect(onDetected).toHaveBeenCalledOnce();
  });

  it("retries while git init is still writing, or git can't answer", async () => {
    lstat.mockImplementation(() => marker());
    isRepositoryRoot
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error("spawn EAGAIN"))
      .mockResolvedValue(true);
    detector.start("/folder");
    await settle(1_500);
    expect(isRepositoryRoot).toHaveBeenCalledTimes(3);
    expect(onDetected).toHaveBeenCalledOnce();
  });

  it("gives up on a .git that isn't a repository until it changes", async () => {
    lstat.mockImplementation(() => marker(1));
    isRepositoryRoot.mockResolvedValue(false);
    detector.start("/folder");
    await settle(5_000);
    const spent = isRepositoryRoot.mock.calls.length;
    await settle(4 * 60_000);
    expect(isRepositoryRoot).toHaveBeenCalledTimes(spent);

    lstat.mockImplementation(() => marker(2));
    isRepositoryRoot.mockResolvedValue(true);
    await settle(30_000);
    expect(onDetected).toHaveBeenCalledOnce();
  });

  it("holds nothing while backgrounded and checks on the way back", async () => {
    detector.start("/folder");
    await settle();
    backgrounded = true;
    detector.pause();
    expect(vi.getTimerCount()).toBe(0);
    expect(watch.closed).toBe(1);

    lstat.mockImplementation(() => marker());
    await settle(60 * 60_000);
    expect(onDetected).not.toHaveBeenCalled();

    backgrounded = false;
    detector.resume();
    await settle();
    expect(onDetected).toHaveBeenCalledOnce();
  });

  it("waits for the foreground when started in a backgrounded host", async () => {
    backgrounded = true;
    lstat.mockImplementation(() => marker());
    detector.start("/folder");
    await settle(60_000);
    expect(lstat).not.toHaveBeenCalled();
    backgrounded = false;
    detector.resume();
    await settle();
    expect(onDetected).toHaveBeenCalledOnce();
  });

  it("drops an answer that lands after it was stopped", async () => {
    let answer!: (found: boolean) => void;
    isRepositoryRoot.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    lstat.mockImplementation(() => marker());
    detector.start("/folder");
    await settle();
    detector.stop();
    answer(true);
    await settle(60_000);
    expect(onDetected).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does nothing on resume once stopped", async () => {
    detector.start("/folder");
    detector.stop();
    detector.resume();
    expect(vi.getTimerCount()).toBe(0);
  });
});
