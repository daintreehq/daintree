import type { Terminal, IDisposable } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";
import type { SerializeAddon } from "@xterm/addon-serialize";
import type { ImageAddon } from "@xterm/addon-image";
import type { SearchAddon } from "@xterm/addon-search";
import type { WebLinksAddon } from "@xterm/addon-web-links";
import { getLoadedXtermCore, loadXtermCore } from "./xtermCore";
import { systemClient } from "@/clients/systemClient";
import { FileLinksAddon, HoverCallback, type FileLinkRoute } from "./FileLinksAddon";
import { ImageLinksAddon, OnActivateFigure } from "./ImageLinksAddon";
import {
  SuggestedCommandLinksAddon,
  type OnRunSuggestedCommand,
  type SuggestedCommandLinks,
} from "./SuggestedCommandLinksAddon";
import {
  PluginTerminalLinksAddon,
  type PluginTerminalLinkHandlers,
} from "./PluginTerminalLinksAddon";
import { TERMINAL_IMAGE_ADDON_OPTIONS } from "@shared/config/terminalImageAddon";

// Image, search, and Unicode11 addons load via dynamic import so their module
// code stays out of the renderer's eager critical path — they are parsed and
// compiled only when a terminal actually needs them. This mirrors the lazy WebGL loader in
// TerminalWebGLManager.ts: a module-level class cache plus a single in-flight
// promise guard so concurrent callers share one import, and the promise is nulled
// on failure so a later call can retry.
// Constructor types are derived from the modules themselves (`typeof import(...)`
// is a type-only construct — erased at compile time, no eager runtime import), so
// the resolved class assigns to the cache without a type assertion.
type ImageAddonConstructor = (typeof import("@xterm/addon-image"))["ImageAddon"];
type SearchAddonConstructor = (typeof import("@xterm/addon-search"))["SearchAddon"];
type Unicode11AddonConstructor = (typeof import("@xterm/addon-unicode11"))["Unicode11Addon"];

let ImageAddonClass: ImageAddonConstructor | null = null;
let imageAddonLoadPromise: Promise<ImageAddonConstructor> | null = null;

function loadImageAddon(): Promise<ImageAddonConstructor> {
  if (ImageAddonClass) return Promise.resolve(ImageAddonClass);
  if (imageAddonLoadPromise) return imageAddonLoadPromise;
  imageAddonLoadPromise = import("@xterm/addon-image").then(
    (mod) => {
      ImageAddonClass = mod.ImageAddon;
      return ImageAddonClass;
    },
    (err) => {
      imageAddonLoadPromise = null;
      throw err;
    }
  );
  return imageAddonLoadPromise;
}

let SearchAddonClass: SearchAddonConstructor | null = null;
let searchAddonLoadPromise: Promise<SearchAddonConstructor> | null = null;

function loadSearchAddon(): Promise<SearchAddonConstructor> {
  if (SearchAddonClass) return Promise.resolve(SearchAddonClass);
  if (searchAddonLoadPromise) return searchAddonLoadPromise;
  searchAddonLoadPromise = import("@xterm/addon-search").then(
    (mod) => {
      SearchAddonClass = mod.SearchAddon;
      return SearchAddonClass;
    },
    (err) => {
      searchAddonLoadPromise = null;
      throw err;
    }
  );
  return searchAddonLoadPromise;
}

let Unicode11AddonClass: Unicode11AddonConstructor | null = null;
let unicode11AddonLoadPromise: Promise<Unicode11AddonConstructor> | null = null;

export function loadUnicode11Addon(): Promise<Unicode11AddonConstructor> {
  if (Unicode11AddonClass) return Promise.resolve(Unicode11AddonClass);
  if (unicode11AddonLoadPromise) return unicode11AddonLoadPromise;
  unicode11AddonLoadPromise = import("@xterm/addon-unicode11").then(
    (mod) => {
      Unicode11AddonClass = mod.Unicode11Addon;
      return Unicode11AddonClass;
    },
    (err) => {
      unicode11AddonLoadPromise = null;
      throw err;
    }
  );
  return unicode11AddonLoadPromise;
}

export const SEARCH_HIGHLIGHT_LIMIT = 1000;

export interface TerminalAddons {
  fitAddon: FitAddon;
  serializeAddon: SerializeAddon;
  imageAddon: ImageAddon | null;
  searchAddon: SearchAddon | null;
  fileLinksDisposable: IDisposable | null;
  imageLinksDisposable: IDisposable | null;
  commandLinksDisposable: SuggestedCommandLinks | null;
  pluginLinksDisposable: IDisposable | null;
  webLinksAddon: WebLinksAddon | null;
}

export interface WebLinksHoverHandlers {
  hover: (event: MouseEvent, text: string) => void;
  leave: () => void;
}

export async function setupTerminalAddons(terminal: Terminal): Promise<TerminalAddons> {
  // Eager core set — only the addons whose absence would corrupt the very first
  // frame or break restore. FitAddon (sizing) and SerializeAddon (snapshot
  // save/restore) are always needed; Unicode11 must be active before any data
  // is written so cell widths are recorded correctly. The heavier, tier-managed
  // addons (Image DCS handlers, file/web link providers) are deferred to
  // `ensureDeferredAddons()` once a terminal is actually opened, so bulk session
  // restore doesn't build them for terminals that may never be shown (#9809).
  // WebGL is managed separately by TerminalWebGLManager (focused terminal only).

  const { FitAddon, SerializeAddon } = await loadXtermCore();
  const fitAddon = new FitAddon();
  const serializeAddon = new SerializeAddon();
  terminal.loadAddon(fitAddon);
  terminal.loadAddon(serializeAddon);

  // The single caller, getOrCreate(), awaits setupTerminalAddons before wiring
  // the PTY data listener, keeping the activation strictly before any write.
  await activateUnicode11(terminal);

  return {
    fitAddon,
    serializeAddon,
    imageAddon: null,
    searchAddon: null,
    fileLinksDisposable: null,
    imageLinksDisposable: null,
    commandLinksDisposable: null,
    pluginLinksDisposable: null,
    webLinksAddon: null,
  };
}

/**
 * xterm 6.0 ships with Unicode 6 width tables, so modern emoji and many CJK
 * glyphs render at 1 cell instead of 2. Await this before any data is written,
 * so the buffer records correct cell widths from the start; the addon module
 * is lazy-loaded (#10840). A load failure degrades to Unicode 6 widths rather
 * than failing terminal creation: a terminal with mis-measured emoji is far
 * better than no terminal.
 */
export async function activateUnicode11(terminal: Terminal): Promise<void> {
  try {
    const Unicode11AddonCtor = await loadUnicode11Addon();
    const unicode11Addon = new Unicode11AddonCtor();
    terminal.loadAddon(unicode11Addon);
    terminal.unicode.activeVersion = "11";
  } catch (err) {
    console.warn(
      "[TerminalAddonManager] Failed to load Unicode11 addon — falling back to Unicode 6 widths",
      err
    );
  }
}

export async function createSearchAddon(terminal: Terminal): Promise<SearchAddon> {
  const SearchAddonCtor = await loadSearchAddon();
  const addon = new SearchAddonCtor({ highlightLimit: SEARCH_HIGHLIGHT_LIMIT });
  terminal.loadAddon(addon);
  return addon;
}

export async function createImageAddon(terminal: Terminal): Promise<ImageAddon> {
  const ImageAddonCtor = await loadImageAddon();
  const addon = new ImageAddonCtor(TERMINAL_IMAGE_ADDON_OPTIONS);
  terminal.loadAddon(addon);
  return addon;
}

export function createFileLinksAddon(
  terminal: Terminal,
  getCwd: () => string,
  onHover?: HoverCallback,
  route?: FileLinkRoute
): IDisposable {
  const addon = new FileLinksAddon(
    terminal,
    getCwd,
    onHover,
    () => systemClient.getCachedHomeDir(),
    route
  );
  const registration = terminal.registerLinkProvider(addon);
  // Composed, not just the registration: the addon defers link replies across
  // an async validation, and its dispose() is what tells an in-flight reply
  // the linkifier is gone. xterm's registration disposable never calls it.
  return {
    dispose: () => {
      registration.dispose();
      addon.dispose();
    },
  };
}

export function createImageLinksAddon(
  terminal: Terminal,
  getFigureNumbers: () => readonly number[],
  onActivate: OnActivateFigure
): IDisposable {
  const addon = new ImageLinksAddon(terminal, getFigureNumbers, onActivate);
  return terminal.registerLinkProvider(addon);
}

export function createPluginTerminalLinksAddon(
  terminal: Terminal,
  handlers: PluginTerminalLinkHandlers
): IDisposable {
  const addon = new PluginTerminalLinksAddon(terminal, handlers);
  const registration = terminal.registerLinkProvider(addon);
  // Composed for the same reason as the file links: dropping the registration
  // leaves an already-provided link able to activate.
  return {
    dispose: () => {
      registration.dispose();
      addon.dispose();
    },
  };
}

export function createSuggestedCommandLinksAddon(
  terminal: Terminal,
  isEnabled: () => boolean,
  onRun: OnRunSuggestedCommand
): SuggestedCommandLinks {
  const addon = new SuggestedCommandLinksAddon(terminal, isEnabled, onRun);
  const registration = terminal.registerLinkProvider(addon);
  // Composed for the same reason as the file links: dropping the registration
  // leaves an already-provided link able to activate.
  return {
    dispose: () => {
      registration.dispose();
      addon.dispose();
    },
    widthKnownFrom: (buffer) => addon.widthKnownFrom(buffer),
    markRowsStale: () => addon.markRowsStale(),
  };
}

export function createWebLinksAddon(
  terminal: Terminal,
  onActivate: (event: MouseEvent, uri: string) => void,
  hoverHandlers?: WebLinksHoverHandlers
): WebLinksAddon {
  const { WebLinksAddon } = getLoadedXtermCore();
  const addon = new WebLinksAddon(onActivate, {
    hover: hoverHandlers ? (event, text) => hoverHandlers.hover(event, text) : undefined,
    leave: hoverHandlers ? () => hoverHandlers.leave() : undefined,
  });
  terminal.loadAddon(addon);
  return addon;
}

// Internal hooks — exposed only for tests in this repo. The lazy loaders cache
// the resolved class at module scope, so a test that exercises a load failure
// must reset that cache to avoid leaking state into the next test. Mirrors the
// `__testing` surface on TerminalWebGLManager.
export const __testing = {
  resetLoaderState(): void {
    ImageAddonClass = null;
    imageAddonLoadPromise = null;
    SearchAddonClass = null;
    searchAddonLoadPromise = null;
    Unicode11AddonClass = null;
    unicode11AddonLoadPromise = null;
  },
};
