import type { Terminal } from "@xterm/xterm";
import { getEffectiveScrollbarWidth } from "@/config/xtermConfig";

/**
 * Which renderer a pane's grid is sized for, and so which cell width its
 * columns are counted in. The two renderers xterm 6.1 ships measure the same
 * font differently: the DOM renderer keeps the fractional advance, and the
 * WebGL renderer floors it to whole device pixels so its glyph atlas stays
 * sharp (`WebglRenderer._updateDimensions`). At a 7.7px advance on a 2x display
 * that is 7.7 against 7.5, so a box that holds 294 DOM columns holds 302 WebGL
 * ones.
 *
 * A pane changes renderer far more often than it changes size: hiding it
 * releases its WebGL context, a reveal measures it on the DOM renderer before
 * the context comes back a frame or more later, and a context loss drops it
 * for a while. Counting columns in whichever renderer is attached at that
 * moment moved the grid, and with it the PTY, on every switch, with nothing
 * about the box having changed: two SIGWINCHes for an agent mid-stream and a
 * window for its output to land at the other width. So the grid is counted in
 * the cell of the renderer the pane is SHOWN with, whatever is attached now.
 */
export interface GridMetricsSource {
  terminal: Terminal;
  /**
   * Whether this pane renders with WebGL when it's on screen. Absent, the grid
   * follows the live renderer, as xterm's FitAddon does.
   */
  rendersWithWebGLWhenShown?: () => boolean;
}

interface XtermCoreCellMetrics {
  _renderService?: {
    dimensions?: { css?: { cell?: { width?: number; height?: number } } };
  };
  _charSizeService?: { width?: number; height?: number };
  _coreBrowserService?: { dpr?: number };
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * The live renderer's CSS cell size. xterm 6.1 has no public cell-dimension
 * API, so this reads `_core._renderService.dimensions` as FitAddon does, and
 * returns null on any failure so callers can fall back.
 */
export function getLiveCellDimensions(
  terminal: Terminal
): { width: number; height: number } | null {
  try {
    const core = (terminal as Terminal & { _core?: XtermCoreCellMetrics })._core;
    const cell = core?._renderService?.dimensions?.css?.cell;
    if (cell && isPositiveFinite(cell.width) && isPositiveFinite(cell.height)) {
      return { width: cell.width, height: cell.height };
    }
  } catch {
    // Fall through: the terminal may not be fully initialized.
  }
  return null;
}

/**
 * The CSS cell a renderer derives from the measured character, mirroring each
 * renderer's `_updateDimensions`. Width: the DOM renderer keeps the fractional
 * advance, WebGL floors it to whole device pixels; letter spacing is added in
 * whole device pixels by both. Height: both take the same whole device-pixel
 * cell height, but the DOM renderer then divides a rounded canvas by the row
 * count, so its CSS height moves with the grid it holds; counting rows in the
 * device height both share keeps the row count from following it. The DOM
 * width is counted the same way, without its whole-canvas rounding, which can
 * leave a column unused on the DOM renderer but never one it can't show.
 * Null when the private shape has drifted, so callers keep the live renderer's.
 */
function rendererCell(
  terminal: Terminal,
  webgl: boolean
): { width: number; height: number } | null {
  try {
    const core = (terminal as Terminal & { _core?: XtermCoreCellMetrics })._core;
    const charWidth = core?._charSizeService?.width;
    const charHeight = core?._charSizeService?.height;
    const dpr = core?._coreBrowserService?.dpr;
    if (!isPositiveFinite(charWidth) || !isPositiveFinite(charHeight) || !isPositiveFinite(dpr)) {
      return null;
    }
    const letterSpacing = Math.round(terminal.options.letterSpacing ?? 0);
    const lineHeight = terminal.options.lineHeight ?? 1;
    const deviceCharWidth = webgl ? Math.floor(charWidth * dpr) : charWidth * dpr;
    const width = (deviceCharWidth + letterSpacing) / dpr;
    const height = Math.floor(Math.ceil(charHeight * dpr) * lineHeight) / dpr;
    return isPositiveFinite(width) && isPositiveFinite(height) ? { width, height } : null;
  } catch {
    return null;
  }
}

/**
 * The cell the pane's grid is counted in: that of the renderer the pane is
 * shown with, whichever one is attached now.
 */
export function getGridCellDimensions(
  source: GridMetricsSource
): { width: number; height: number } | null {
  const live = getLiveCellDimensions(source.terminal);
  if (!live) return null;
  const predicate = source.rendersWithWebGLWhenShown;
  if (!predicate) return live;
  let webgl: boolean;
  try {
    webgl = predicate();
  } catch {
    return live;
  }
  return rendererCell(source.terminal, webgl) ?? live;
}

/**
 * The grid the pane's container holds, counted in the grid cell. While the
 * live renderer is the one the pane is shown with, that is FitAddon's own
 * answer; otherwise it is `FitAddon.proposeDimensions()` (@xterm/addon-fit
 * 0.12) redone with the other cell width: same box, same gutter, same floors.
 */
export function proposeGridDimensions(
  source: GridMetricsSource & {
    fitAddon?: { proposeDimensions?: () => { cols: number; rows: number } | undefined };
  }
): { cols: number; rows: number } | undefined {
  const terminal = source.terminal;
  const live = getLiveCellDimensions(terminal);
  const cell = source.rendersWithWebGLWhenShown ? getGridCellDimensions(source) : null;
  if (!live || !cell || (cell.width === live.width && cell.height === live.height)) {
    return source.fitAddon?.proposeDimensions?.();
  }
  const element = terminal.element;
  const parent = element?.parentElement;
  if (!element || !parent) return undefined;
  const view = element.ownerDocument?.defaultView ?? window;
  const parentStyle = view.getComputedStyle(parent);
  const height = Math.max(0, parseInt(parentStyle.getPropertyValue("height"), 10) || 0);
  const width = Math.max(0, parseInt(parentStyle.getPropertyValue("width"), 10) || 0);
  const style = view.getComputedStyle(element);
  const padding = (name: string) => parseInt(style.getPropertyValue(name), 10) || 0;
  const availableHeight = height - padding("padding-top") - padding("padding-bottom");
  const availableWidth =
    width -
    padding("padding-left") -
    padding("padding-right") -
    getEffectiveScrollbarWidth(terminal.options);
  return {
    cols: Math.max(2, Math.floor(availableWidth / cell.width)),
    rows: Math.max(1, Math.floor(availableHeight / cell.height)),
  };
}
