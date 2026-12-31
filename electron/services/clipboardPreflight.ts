import { BrowserWindow, clipboard, type Input, type WebContents } from "electron";
import { execFile } from "node:child_process";
import type { MainProcessToastPayload } from "../../shared/types/ipc/maps.js";
import { CHANNELS } from "../ipc/channels.js";
import { broadcastToVisibleRenderersOrAll } from "../ipc/utils.js";
import { AppError } from "../utils/errorTypes.js";
import { logWarn } from "../utils/logger.js";
import { minimalSpawnEnv } from "../utils/minimalSpawnEnv.js";
import { getAppWebContents } from "../window/webContentsRegistry.js";

/**
 * A Universal Clipboard item is a promise: its types are known here, its data
 * is on the phone. Whoever reads the data waits for the phone, and Electron
 * reads the pasteboard on Main's thread, so a phone out of range held Main
 * until the watchdog killed it (#18590). A child process does that wait
 * instead. The pasteboard server keeps what the child fetched, so Main's own
 * read afterwards is answered locally.
 */

/** The marker macOS puts on an item from another device. Asking for it fetches nothing. */
const REMOTE_ITEM_FORMAT =
  'electron application/osclipboard;format="com.apple.is-remote-clipboard"';

/** Longest a read or paste waits for the other device. */
export const REMOTE_CLIPBOARD_WAIT_MS = 2_000;
/**
 * The fetch outlives the reads that gave up on it, so a large image that needs
 * longer has arrived by the time the user pastes again.
 */
const FETCH_TIMEOUT_MS = 15_000;

/**
 * Reads every type, since Chromium picks its own among them, and starts over
 * when the clipboard changes underneath. A public type that comes back empty is
 * a promise the other device never kept, which Main would wait on again.
 */
const FETCH_SCRIPT = `
ObjC.import("AppKit");
const pb = $.NSPasteboard.generalPasteboard;
let count, missing;
do {
  count = Number(pb.changeCount);
  missing = false;
  for (const type of ObjC.deepUnwrap(pb.types) || []) {
    if (pb.dataForType(type).isNil() && /^(public\\.|NSStringPboardType$)/.test(type)) missing = true;
  }
} while (Number(pb.changeCount) !== count);
missing ? "missing" : "ok";
`;

const NOTICE_KEY = "remote-clipboard";
const NOT_ARRIVED: MainProcessToastPayload = {
  type: "info",
  title: "Clipboard data didn't arrive",
  message: "It's still on your other device. Bring the device closer, then paste again.",
  rateLimitKey: NOTICE_KEY,
  replaceKey: NOTICE_KEY,
};
const PASTE_INTERRUPTED: MainProcessToastPayload = {
  type: "info",
  title: "Paste cancelled",
  message: "You moved on before the data arrived from your other device. Paste again to insert it.",
  rateLimitKey: NOTICE_KEY,
  replaceKey: NOTICE_KEY,
};

let fetching: Promise<boolean> | null = null;

function fetchRemoteItem(): Promise<boolean> {
  if (fetching) return fetching;
  const fetch = new Promise<boolean>((resolve) => {
    let killOnExit: (() => void) | null = null;
    const settle = (fetched: boolean): void => {
      if (killOnExit) process.off("exit", killOnExit);
      resolve(fetched);
    };
    try {
      const child = execFile(
        "/usr/bin/osascript",
        ["-l", "JavaScript", "-e", FETCH_SCRIPT],
        {
          env: minimalSpawnEnv(),
          timeout: FETCH_TIMEOUT_MS,
          killSignal: "SIGKILL",
        },
        (error, stdout) => settle(!error && stdout.trim() === "ok")
      );
      killOnExit = () => child.kill("SIGKILL");
      process.once("exit", killOnExit);
    } catch (error) {
      logWarn("[clipboard] Couldn't start the remote clipboard fetch", {
        error,
      });
      settle(false);
    }
  });
  fetching = fetch;
  void fetch.then(() => {
    fetching = null;
  });
  return fetch;
}

async function holdsRemoteItem(): Promise<boolean> {
  try {
    return await clipboard.has(REMOTE_ITEM_FORMAT);
  } catch {
    return false;
  }
}

async function remoteItemArrives(): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), REMOTE_CLIPBOARD_WAIT_MS);
  });
  const arrived = await Promise.race([fetchRemoteItem(), deadline]);
  clearTimeout(timer);
  return arrived;
}

function showNotice(payload: MainProcessToastPayload): void {
  const win = BrowserWindow.getFocusedWindow();
  const wc = win && !win.isDestroyed() ? getAppWebContents(win) : null;
  if (wc && !wc.isDestroyed()) wc.send(CHANNELS.NOTIFICATION_SHOW_TOAST, payload);
  else broadcastToVisibleRenderersOrAll(CHANNELS.NOTIFICATION_SHOW_TOAST, payload);
}

/**
 * Whether Main can read the clipboard now without waiting on another device.
 * Every read of the general clipboard asks first. `false` means the item never
 * arrived: the caller fails its own read, and the user has been told unless
 * `notify` is off.
 */
export async function prepareClipboardRead(options: { notify?: boolean } = {}): Promise<boolean> {
  if (process.platform !== "darwin") return true;
  if (!(await holdsRemoteItem())) return true;
  if (await remoteItemArrives()) return true;
  if (options.notify !== false) showNotice(NOT_ARRIVED);
  return false;
}

export function remoteClipboardError(): AppError {
  return new AppError({
    code: "CLIPBOARD_UNAVAILABLE",
    message: "Clipboard data from another device didn't arrive",
    userMessage: "The clipboard data is still on your other device. Try again.",
  });
}

const MODIFIER_KEYS = new Set(["Meta", "Control", "Alt", "Shift", "CapsLock", "Fn"]);
const waitingPastes = new WeakSet<WebContents>();

/**
 * Paste into `wc`, as its Paste command does. A paste that has to wait for
 * another device lands wherever the caret is by then, so typing, clicking or
 * leaving in the meantime cancels it. Enter is held back rather than counted as
 * typing: it would submit a prompt without the text about to land in it.
 */
export async function pasteClipboard(wc: WebContents): Promise<void> {
  if (process.platform !== "darwin") {
    wc.paste();
    return;
  }
  if (!(await holdsRemoteItem())) {
    if (!wc.isDestroyed()) wc.paste();
    return;
  }
  if (wc.isDestroyed() || waitingPastes.has(wc)) return;

  let interrupted = false;
  const onInput = (event: { preventDefault(): void }, input: Input): void => {
    if (input.type !== "keyDown" || MODIFIER_KEYS.has(input.key)) return;
    if (input.meta && input.key.toLowerCase() === "v") return;
    if (input.key === "Enter") event.preventDefault();
    else interrupted = true;
  };
  const onMouse = (_event: unknown, mouse: { type: string }): void => {
    if (mouse.type === "mouseDown") interrupted = true;
  };
  const onLeave = (): void => {
    interrupted = true;
  };
  waitingPastes.add(wc);
  wc.on("before-input-event", onInput);
  wc.on("before-mouse-event", onMouse);
  wc.on("blur", onLeave);
  wc.on("did-navigate", onLeave);
  let arrived: boolean;
  try {
    arrived = await remoteItemArrives();
  } finally {
    waitingPastes.delete(wc);
    if (!wc.isDestroyed()) {
      wc.off("before-input-event", onInput);
      wc.off("before-mouse-event", onMouse);
      wc.off("blur", onLeave);
      wc.off("did-navigate", onLeave);
    }
  }
  if (!arrived) showNotice(NOT_ARRIVED);
  else if (interrupted) showNotice(PASTE_INTERRUPTED);
  else if (!wc.isDestroyed()) wc.paste();
}
