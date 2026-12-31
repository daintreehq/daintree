import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebContents } from "electron";

type ExecCallback = (error: Error | null, stdout: string) => void;

const mocks = vi.hoisted(() => ({
  has: vi.fn<(format: string) => Promise<boolean>>(),
  execFile: vi.fn(),
  send: vi.fn(),
  broadcast: vi.fn(),
  getFocusedWindow: vi.fn(),
  getFocusedWebContents: vi.fn(),
}));

vi.mock("electron", () => ({
  clipboard: { has: mocks.has },
  BrowserWindow: { getFocusedWindow: mocks.getFocusedWindow },
  webContents: { getFocusedWebContents: mocks.getFocusedWebContents },
}));
vi.mock("node:child_process", () => ({ execFile: mocks.execFile }));
vi.mock("../../ipc/utils.js", () => ({
  broadcastToVisibleRenderersOrAll: mocks.broadcast,
}));
vi.mock("../../window/webContentsRegistry.js", () => ({
  getAppWebContents: (win: { name: string }) => ({
    isDestroyed: () => false,
    send: (_channel: string, payload: { title: string }) => mocks.send(payload.title, win.name),
  }),
}));

import {
  pasteClipboard,
  prepareClipboardRead,
  REMOTE_CLIPBOARD_WAIT_MS,
} from "../clipboardPreflight.js";

const realPlatform = process.platform;
const setPlatform = (value: string) =>
  Object.defineProperty(process, "platform", { value, configurable: true });

const kill = vi.fn();
let answers: ExecCallback[] = [];

/** The child's answer: what it printed, or the error it ended with. */
function childAnswers(result: string | Error): void {
  const callback = answers.shift()!;
  if (typeof result === "string") callback(null, `${result}\n`);
  // "ok" printed by a child that then failed still isn't an answer.
  else callback(result, "ok\n");
}

const flush = () => vi.advanceTimersByTimeAsync(0);

function createWebContents() {
  const wc = Object.assign(new EventEmitter(), {
    paste: vi.fn(),
    isDestroyed: vi.fn(() => false),
  });
  const press = (key: string, extra: Record<string, unknown> = {}) => {
    const event = { preventDefault: vi.fn() };
    wc.emit("before-input-event", event, {
      type: "keyDown",
      key,
      meta: false,
      ...extra,
    });
    return event;
  };
  return { wc, press, target: wc as unknown as WebContents };
}

const notices = () => mocks.send.mock.calls.map(([title]) => title as string);

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  setPlatform("darwin");
  answers = [];
  mocks.has.mockResolvedValue(true);
  mocks.getFocusedWindow.mockReturnValue({ name: "first", isDestroyed: () => false });
  mocks.execFile.mockImplementation((...args: unknown[]) => {
    answers.push(args[3] as ExecCallback);
    return { kill };
  });
});

afterEach(async () => {
  // The fetch is shared for as long as it runs; end it so none leaks across tests.
  while (answers.length > 0) childAnswers("ok");
  await flush();
  vi.useRealTimers();
  setPlatform(realPlatform);
});

describe("prepareClipboardRead", () => {
  it("starts no process for an item copied on this machine", async () => {
    mocks.has.mockResolvedValue(false);
    expect(await prepareClipboardRead()).toBe(true);
    expect(mocks.has).toHaveBeenCalledWith(
      expect.stringContaining("com.apple.is-remote-clipboard")
    );
    expect(mocks.execFile).not.toHaveBeenCalled();
  });

  it("fetches in the child when it can't tell where the item is from", async () => {
    mocks.has.mockRejectedValue(new Error("no pasteboard"));
    const read = prepareClipboardRead();
    await flush();
    childAnswers("missing");
    expect(await read).toBe(false);
  });

  it("asks nothing of the clipboard off macOS", async () => {
    setPlatform("linux");
    expect(await prepareClipboardRead()).toBe(true);
    expect(mocks.has).not.toHaveBeenCalled();
  });

  it("waits for a remote item to arrive before allowing the read", async () => {
    const settled = vi.fn();
    void prepareClipboardRead().then(settled);
    await flush();
    expect(settled).not.toHaveBeenCalled();
    childAnswers("ok");
    await flush();
    expect(settled).toHaveBeenCalledWith(true);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("refuses the read and says so when the other device never answers", async () => {
    const settled = vi.fn();
    void prepareClipboardRead().then(settled);
    await vi.advanceTimersByTimeAsync(REMOTE_CLIPBOARD_WAIT_MS - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith(false);
    expect(notices()).toEqual(["Clipboard data didn't arrive"]);
  });

  it("shares one child between reads made together", async () => {
    const reads = [prepareClipboardRead(), prepareClipboardRead()];
    await flush();
    expect(mocks.execFile).toHaveBeenCalledTimes(1);
    childAnswers("ok");
    expect(await Promise.all(reads)).toEqual([true, true]);
  });

  it("isn't held up by a child stuck on an item since replaced", async () => {
    const first = prepareClipboardRead();
    await vi.advanceTimersByTimeAsync(REMOTE_CLIPBOARD_WAIT_MS);
    expect(await first).toBe(false);

    const second = prepareClipboardRead();
    await flush();
    expect(answers).toHaveLength(2);
    answers.pop()!(null, "ok\n");
    expect(await second).toBe(true);
  });

  it("stops adding children while every one is stuck", async () => {
    for (let i = 0; i < 6; i++) {
      const read = prepareClipboardRead();
      await vi.advanceTimersByTimeAsync(REMOTE_CLIPBOARD_WAIT_MS);
      expect(await read).toBe(false);
    }
    expect(mocks.execFile.mock.calls.length).toBeLessThan(6);
  });

  it("keeps fetching past the deadline, so a second try gets a slow item", async () => {
    const first = prepareClipboardRead();
    await vi.advanceTimersByTimeAsync(REMOTE_CLIPBOARD_WAIT_MS);
    expect(await first).toBe(false);

    const second = prepareClipboardRead();
    await flush();
    childAnswers("ok");
    expect(await second).toBe(true);
  });

  it.each([
    ["reports a promise the device never kept", "missing"],
    ["fails", new Error("spawn failed")],
  ])("refuses the read when the child %s", async (_what, answer) => {
    const read = prepareClipboardRead();
    await flush();
    childAnswers(answer);
    expect(await read).toBe(false);
  });

  it("recovers from a child that can't be started", async () => {
    mocks.execFile.mockImplementationOnce(() => {
      throw new Error("EAGAIN");
    });
    expect(await prepareClipboardRead()).toBe(false);

    const retry = prepareClipboardRead();
    await flush();
    childAnswers("ok");
    expect(await retry).toBe(true);
  });

  it("stays quiet for a caller that reports the failure itself", async () => {
    const read = prepareClipboardRead({ notify: false });
    await vi.advanceTimersByTimeAsync(REMOTE_CLIPBOARD_WAIT_MS);
    expect(await read).toBe(false);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it("kills a running child when the app exits, and only then", async () => {
    const before = process.listeners("exit");
    const read = prepareClipboardRead();
    await flush();
    expect(kill).not.toHaveBeenCalled();
    const [onExit] = process.listeners("exit").filter((l) => !before.includes(l));
    (onExit as () => void)();
    expect(kill).toHaveBeenCalledWith("SIGKILL");
    childAnswers("ok");
    await read;
    expect(process.listeners("exit")).toEqual(before);
  });
});

describe("pasteClipboard", () => {
  it("pastes at once off macOS", () => {
    setPlatform("win32");
    const { wc, target } = createWebContents();
    void pasteClipboard(target);
    expect(wc.paste).toHaveBeenCalledTimes(1);
  });

  it("pastes every press of a local item, however close together", async () => {
    mocks.has.mockResolvedValue(false);
    const { wc, target } = createWebContents();
    await Promise.all([pasteClipboard(target), pasteClipboard(target)]);
    expect(wc.paste).toHaveBeenCalledTimes(2);
  });

  it("pastes a remote item once it has arrived, and once for repeated presses", async () => {
    const { wc, press, target } = createWebContents();
    void pasteClipboard(target);
    await flush();
    press("v", { meta: true });
    void pasteClipboard(target);
    await flush();
    expect(wc.paste).not.toHaveBeenCalled();
    childAnswers("ok");
    await flush();
    expect(wc.paste).toHaveBeenCalledTimes(1);
    expect(wc.eventNames()).toEqual([]);
  });

  it("never pastes an item that didn't arrive", async () => {
    const { wc, target } = createWebContents();
    void pasteClipboard(target);
    await vi.advanceTimersByTimeAsync(REMOTE_CLIPBOARD_WAIT_MS);
    childAnswers("ok");
    await flush();
    expect(wc.paste).not.toHaveBeenCalled();
    expect(notices()).toEqual(["Clipboard data didn't arrive"]);
  });

  it("holds Enter back so it can't submit ahead of the paste", async () => {
    const { wc, press, target } = createWebContents();
    void pasteClipboard(target);
    await flush();
    expect(press("Enter").preventDefault).toHaveBeenCalled();
    childAnswers("ok");
    await flush();
    expect(wc.paste).toHaveBeenCalledTimes(1);
    expect(press("Enter").preventDefault).not.toHaveBeenCalled();
  });

  it.each<[string, (page: ReturnType<typeof createWebContents>) => void]>([
    ["typing", ({ press }) => press("a")],
    ["clicking", ({ wc }) => wc.emit("before-mouse-event", {}, { type: "mouseDown" })],
    ["pasting without formatting", ({ press }) => press("V", { meta: true, shift: true })],
    ["navigating", ({ wc }) => wc.emit("did-navigate")],
    ["moving to another view", () => mocks.getFocusedWebContents.mockReturnValue({ id: 2 })],
  ])("drops the paste after %s, and says so", async (_what, act) => {
    const page = createWebContents();
    void pasteClipboard(page.target);
    await flush();
    act(page);
    childAnswers("ok");
    await flush();
    expect(page.wc.paste).not.toHaveBeenCalled();
    expect(notices()).toEqual(["Paste cancelled"]);
  });

  it("lets go at once when interrupted, so Enter and a fresh paste work", async () => {
    const { wc, press, target } = createWebContents();
    void pasteClipboard(target);
    await flush();
    press("a");
    await flush();
    expect(notices()).toEqual(["Paste cancelled"]);
    expect(press("Enter").preventDefault).not.toHaveBeenCalled();

    void pasteClipboard(target);
    await flush();
    childAnswers("ok");
    await flush();
    expect(wc.paste).toHaveBeenCalledTimes(1);
  });

  it("tells the window the paste was made in", async () => {
    const { target } = createWebContents();
    void pasteClipboard(target);
    await flush();
    mocks.getFocusedWindow.mockReturnValue({ name: "second", isDestroyed: () => false });
    mocks.getFocusedWebContents.mockReturnValue({ id: 2 });
    childAnswers("ok");
    await flush();
    expect(mocks.send).toHaveBeenCalledExactlyOnceWith("Paste cancelled", "first");
  });

  it("says nothing once the window the paste was made in has closed", async () => {
    const { wc, target } = createWebContents();
    const win = { name: "first", isDestroyed: vi.fn(() => false) };
    mocks.getFocusedWindow.mockReturnValue(win);
    void pasteClipboard(target);
    await flush();
    win.isDestroyed.mockReturnValue(true);
    wc.isDestroyed.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(REMOTE_CLIPBOARD_WAIT_MS);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it("ignores pointer moves and bare modifiers while waiting", async () => {
    const { wc, press, target } = createWebContents();
    void pasteClipboard(target);
    await flush();
    press("Shift");
    wc.emit("before-mouse-event", {}, { type: "mouseMove" });
    childAnswers("ok");
    await flush();
    expect(wc.paste).toHaveBeenCalledTimes(1);
  });

  it("leaves a view that closed while waiting alone", async () => {
    const { wc, target } = createWebContents();
    void pasteClipboard(target);
    await flush();
    wc.isDestroyed.mockReturnValue(true);
    childAnswers("ok");
    await flush();
    expect(wc.paste).not.toHaveBeenCalled();
  });
});
