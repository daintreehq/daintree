import { BrowserWindow, clipboard, webContents, type Input, type WebContents } from "electron";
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
 * Reads every type of every item, since the pasteboard answers for a type with
 * its first item and Chromium picks its own among them, and starts over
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
  const sources = [pb];
  const items = pb.pasteboardItems;
  for (let i = 0; !items.isNil() && i < Number(items.count); i++) sources.push(items.objectAtIndex(i));
  for (const source of sources) {
    for (const type of ObjC.deepUnwrap(source.types) || []) {
      if (source.dataForType(type).isNil() && /^(public\\.|NSStringPboardType$)/.test(type)) missing = true;
    }
  }
} while (Number(pb.changeCount) !== count);
missing ? "missing" : "ok";
`;

const NOTICE_KEY = "remote-clipboard";
const NOT_ARRIVED: MainProcessToastPayload = {
  type: "info",
  title: "Clipboard data didn't arrive",
  message: "Bring your other device closer, then try again.",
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

interface RemoteFetch {
  startedAt: number;
  fetched: Promise<boolean>;
}

/** Oldest first. More than one only when an earlier one is stuck on its device. */
let fetches: RemoteFetch[] = [];
const MAX_FETCHES = 3;

function startFetch(): RemoteFetch {
  const fetched = new Promise<boolean>((resolve) => {
    let killOnExit: (() => void) | null = null;
    const settle = (ok: boolean): void => {
      if (killOnExit) process.off("exit", killOnExit);
      resolve(ok);
    };
    try {
      const child = execFile(
        "/usr/bin/osascript",
        ["-l", "JavaScript", "-e", FETCH_SCRIPT],
        { env: minimalSpawnEnv(), timeout: FETCH_TIMEOUT_MS, killSignal: "SIGKILL" },
        (error, stdout) => settle(!error && stdout.trim() === "ok")
      );
      killOnExit = () => child.kill("SIGKILL");
      process.once("exit", killOnExit);
    } catch (error) {
      logWarn("[clipboard] Couldn't start the remote clipboard fetch", { error });
      settle(false);
    }
  });
  const fetch = { startedAt: performance.now(), fetched };
  void fetched.then(() => {
    fetches = fetches.filter((other) => other !== fetch);
  });
  return fetch;
}

/**
 * Reads close together share a fetch. One already past the wait may be stuck on
 * an item since replaced, so a later read starts another beside it and takes
 * whichever arrives: each says the clipboard was complete as it finished.
 */
function fetchRemoteItem(): Promise<boolean> {
  const latest = fetches.at(-1);
  const stuck = latest && performance.now() - latest.startedAt >= REMOTE_CLIPBOARD_WAIT_MS;
  if (!latest || (stuck && fetches.length < MAX_FETCHES)) fetches.push(startFetch());
  return Promise.any(
    fetches.map(async ({ fetched }) => {
      if (!(await fetched)) throw new Error("Remote clipboard item didn't arrive");
    })
  ).then(
    () => true,
    () => false
  );
}

/** A marker that can't be read is taken as there, so Main never reads unchecked. */
async function holdsRemoteItem(): Promise<boolean> {
  try {
    return await clipboard.has(REMOTE_ITEM_FORMAT);
  } catch (error) {
    logWarn("[clipboard] Couldn't tell where the clipboard item is from", { error });
    return true;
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

/** Tells the window the read was asked for in, wherever the user is by then. */
function noticeFor(win: BrowserWindow | null): (payload: MainProcessToastPayload) => void {
  return (payload) => {
    if (!win) {
      broadcastToVisibleRenderersOrAll(CHANNELS.NOTIFICATION_SHOW_TOAST, payload);
      return;
    }
    if (win.isDestroyed()) return;
    const wc = getAppWebContents(win);
    if (!wc.isDestroyed()) wc.send(CHANNELS.NOTIFICATION_SHOW_TOAST, payload);
  };
}

/**
 * Whether Main can read the clipboard now without waiting on another device.
 * Every read of the general clipboard asks first. `false` means the item never
 * arrived: the caller fails its own read, and the user has been told unless
 * `notify` is off.
 */
export async function prepareClipboardRead(options: { notify?: boolean } = {}): Promise<boolean> {
  if (process.platform !== "darwin") return true;
  const notice = options.notify === false ? null : noticeFor(BrowserWindow.getFocusedWindow());
  if (!(await holdsRemoteItem())) return true;
  if (await remoteItemArrives()) return true;
  notice?.(NOT_ARRIVED);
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
 * Settles once the user does something in `wc` that the paste must not
 * land after. Enter is held back rather than counted: it would submit a prompt
 * without the text about to land in it.
 */
function watchForInterruption(wc: WebContents): { interrupted: Promise<void>; stop(): void } {
  let interrupt!: () => void;
  const interrupted = new Promise<void>((resolve) => {
    interrupt = resolve;
  });
  const onInput = (event: { preventDefault(): void }, input: Input): void => {
    if (input.type !== "keyDown" || MODIFIER_KEYS.has(input.key)) return;
    const bareCommand = input.meta && !input.shift && !input.alt && !input.control;
    if (bareCommand && input.key.toLowerCase() === "v") return;
    if (input.key === "Enter") event.preventDefault();
    else interrupt();
  };
  const onMouse = (_event: unknown, mouse: { type: string }): void => {
    if (mouse.type === "mouseDown") interrupt();
  };
  wc.on("before-input-event", onInput);
  wc.on("before-mouse-event", onMouse);
  wc.on("did-navigate", interrupt);
  return {
    interrupted,
    stop() {
      if (wc.isDestroyed()) return;
      wc.off("before-input-event", onInput);
      wc.off("before-mouse-event", onMouse);
      wc.off("did-navigate", interrupt);
    },
  };
}

/**
 * Paste into `wc`, as its Paste command does. A paste that has to wait for
 * another device lands wherever the caret is by then, so typing, clicking or
 * moving to another view in the meantime cancels it.
 */
export async function pasteClipboard(wc: WebContents): Promise<void> {
  if (process.platform !== "darwin") {
    wc.paste();
    return;
  }
  const focused = webContents.getFocusedWebContents();
  const notice = noticeFor(BrowserWindow.getFocusedWindow());
  if (!(await holdsRemoteItem())) {
    if (!wc.isDestroyed()) wc.paste();
    return;
  }
  if (wc.isDestroyed() || waitingPastes.has(wc)) return;

  waitingPastes.add(wc);
  const watch = watchForInterruption(wc);
  const outcome = await Promise.race([
    remoteItemArrives(),
    watch.interrupted.then(() => "interrupted" as const),
  ]);
  watch.stop();
  waitingPastes.delete(wc);

  if (outcome === false) notice(NOT_ARRIVED);
  else if (wc.isDestroyed()) return;
  else if (outcome === "interrupted" || webContents.getFocusedWebContents() !== focused) {
    notice(PASTE_INTERRUPTED);
  } else wc.paste();
}
