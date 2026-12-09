// Probes for the skipped-terminal reveal arm of the project-switch rotation
// benchmark (#18363). Each pane keeps a model of what its canvas shows: every
// xterm render repaints only the rows in its range, so a row reads as whatever
// the buffer held when it was last painted. A pane counts as correctly painted
// at the first render after which every row above the cursor row shows exactly
// what the harness expects. The cursor row is left out because the host
// barrier's sentinel and the typed nonce's echo both land on it. Times are
// renderer monotonic milliseconds aligned to `Date.now()` when the probe is
// armed, so they line up with the wall-clock ISO timestamps of main's
// `project_switch.*` marks without the drift a page's navigation-time origin
// gathers over a long launch.

export interface SkipRevealPaneExpectation {
  panelId: string;
  /** Viewport rows 0..rows-2, right-trimmed, as they must read once painted. */
  rows: string[];
}

export interface SkipRevealPaneProbe {
  correctAtArm: boolean;
  correctAt: number | null;
  renders: number;
  rendersBeforeCorrect: number;
  /** Renders after the first correct one whose rows were wrong: a visible flash. */
  wrongAfterCorrect: number;
  /** Renders before the first correct one showing neither the stale screen nor the expected one. */
  intermediate: number;
  /** The first few flashes: when, what range painted, and the first wrong row. */
  flashes: Array<{
    at: number;
    start: number;
    end: number;
    viewportY: number;
    baseY: number;
    bufferLength: number;
    row: number;
    painted: string;
    expected: string;
  }>;
  /** The first few intermediate frames, in the same shape as flashes. */
  intermediates: SkipRevealPaneProbe["flashes"];
}

export interface SkipRevealProbeState {
  armedAt: number;
  nonce: string | null;
  noncePanelId: string | null;
  noncePaintedAt: number | null;
  panes: Record<string, SkipRevealPaneProbe>;
}

const FILL = "abcdefghijklmnopqrstuvwxyz0123456789";

/**
 * `count` numbered rows exactly `cols` wide, so the host serializes full-width
 * history. `tag` makes every batch's rows unique to it.
 */
export function numberedRows(from: number, count: number, cols: number, tag: string): string[] {
  const rows: string[] = [];
  for (let n = from; n < from + count; n++) {
    let row = `${tag} ${String(n).padStart(6, "0")} `;
    let i = n % FILL.length;
    while (row.length < cols) {
      row += FILL[i % FILL.length];
      i++;
    }
    rows.push(row.slice(0, cols));
  }
  return rows;
}

/** The bytes that print `rows`, one per line, leaving the cursor at column 0 of a fresh row. */
export function rowsPayload(rows: string[]): string {
  return rows.map((row) => `\r${row}\r\n`).join("");
}

export function skipRevealProbeInstallScript(
  panes: SkipRevealPaneExpectation[],
  nonce: { panelId: string; nonce: string } | null
): string {
  return `(() => {
    const w = window;
    const getTerm = w.__daintreeGetTerminalForE2E;
    if (typeof getTerm !== "function") return { armed: false, reason: "no-terminal-bridge" };
    if (w.__skipRevealProbe && typeof w.__skipRevealProbe.dispose === "function") {
      w.__skipRevealProbe.dispose();
    }
    const wallAtArm = Date.now() - performance.now();
    const now = () => wallAtArm + performance.now();
    const panes = ${JSON.stringify(panes)};
    const nonce = ${JSON.stringify(nonce)};
    const terms = [];
    for (const pane of panes) {
      const term = getTerm(pane.panelId);
      if (!term) return { armed: false, reason: "no-terminal " + pane.panelId };
      terms.push(term);
    }
    const nonceTerm = nonce ? getTerm(nonce.panelId) : null;
    if (nonce && !nonceTerm) return { armed: false, reason: "no-terminal " + nonce.panelId };
    const UNPAINTED = "\u0000";
    const viewRow = (term, r) => {
      const buf = term.buffer.active;
      const line = buf.getLine(buf.viewportY + r);
      return line ? line.translateToString(true) : "";
    };
    // What the canvas shows, assumed current when armed: a cached view's
    // buffer was painted before it was hidden, and skipped output never reached it.
    const snapshotRows = (term) => Array.from({ length: term.rows }, (_, r) => viewRow(term, r));
    const paintedMatches = (painted, rows) => {
      if (painted.length - 1 !== rows.length) return false;
      for (let i = 0; i < rows.length; i++) if (painted[i] !== rows[i]) return false;
      return true;
    };
    const showsNonce = (term, text) => {
      const buf = term.buffer.active;
      const end = Math.min(buf.length, buf.viewportY + term.rows);
      for (let i = buf.viewportY; i < end; i++) {
        const line = buf.getLine(i);
        if (line && line.translateToString(true).includes(text)) return true;
      }
      return false;
    };
    const subs = [];
    const state = {
      armedAt: now(),
      nonce: nonce ? nonce.nonce : null,
      noncePanelId: nonce ? nonce.panelId : null,
      noncePaintedAt: null,
      panes: {},
    };
    panes.forEach((pane, index) => {
      const term = terms[index];
      let painted = snapshotRows(term);
      const stale = painted.slice(0, pane.rows.length);
      const probe = {
        correctAtArm: paintedMatches(painted, pane.rows),
        correctAt: null,
        renders: 0,
        rendersBeforeCorrect: 0,
        wrongAfterCorrect: 0,
        intermediate: 0,
        flashes: [],
        intermediates: [],
      };
      const describeWrong = (at, start, end) => {
        const buf = term.buffer.active;
        let row = 0;
        while (row < pane.rows.length && painted[row] === pane.rows[row]) row++;
        return {
          at,
          start,
          end,
          viewportY: buf.viewportY,
          baseY: buf.baseY,
          bufferLength: buf.length,
          row,
          painted: String(painted[row] ?? "").slice(0, 40),
          expected: String(pane.rows[row] ?? "").slice(0, 40),
        };
      };
      state.panes[pane.panelId] = probe;
      subs.push(
        term.onRender((range) => {
          const at = now();
          probe.renders += 1;
          if (painted.length !== term.rows) painted = Array.from({ length: term.rows }, () => UNPAINTED);
          const start = Math.max(0, range && typeof range.start === "number" ? range.start : 0);
          const end = Math.min(term.rows - 1, range && typeof range.end === "number" ? range.end : term.rows - 1);
          for (let r = start; r <= end; r++) painted[r] = viewRow(term, r);
          const ok = paintedMatches(painted, pane.rows);
          if (probe.correctAt === null) {
            if (ok) probe.correctAt = at;
            else {
              probe.rendersBeforeCorrect += 1;
              let showsStale = true;
              for (let i = 0; i < stale.length; i++) {
                if (painted[i] !== stale[i]) {
                  showsStale = false;
                  break;
                }
              }
              if (!showsStale) {
                probe.intermediate += 1;
                if (probe.intermediates.length < 3) probe.intermediates.push(describeWrong(at, start, end));
              }
            }
          } else if (!ok) {
            probe.wrongAfterCorrect += 1;
            if (probe.flashes.length < 3) probe.flashes.push(describeWrong(at, start, end));
          }
        })
      );
    });
    if (nonce && nonceTerm) {
      subs.push(
        nonceTerm.onRender(() => {
          if (state.noncePaintedAt === null && showsNonce(nonceTerm, nonce.nonce)) {
            state.noncePaintedAt = now();
          }
        })
      );
    }
    Object.defineProperty(state, "dispose", {
      enumerable: false,
      value: () => subs.forEach((sub) => sub.dispose()),
    });
    w.__skipRevealProbe = state;
    return { armed: true, correctAtArm: panes.map((pane) => state.panes[pane.panelId].correctAtArm) };
  })()`;
}

export const SKIP_REVEAL_PROBE_READ_SCRIPT =
  "window.__skipRevealProbe ? JSON.parse(JSON.stringify(window.__skipRevealProbe)) : null";

export const SKIP_REVEAL_PROBE_DISPOSE_SCRIPT =
  "(() => { const p = window.__skipRevealProbe; if (p && typeof p.dispose === 'function') p.dispose(); window.__skipRevealProbe = undefined; return true; })()";

/** Viewport rows 0..rows-2 of a pane, right-trimmed, or null when it isn't at the bottom. */
export function paneScreenScript(panelId: string): string {
  return `(() => {
    const term = window.__daintreeGetTerminalForE2E?.(${JSON.stringify(panelId)});
    if (!term) return null;
    const buf = term.buffer.active;
    if (buf.viewportY !== buf.baseY) return null;
    const rows = [];
    for (let i = 0; i < term.rows - 1; i++) {
      rows.push(buf.getLine(buf.baseY + i)?.translateToString(true) ?? "");
    }
    return { cols: term.cols, rows: term.rows, screen: rows, bufferType: buf.type };
  })()`;
}

export function median(values: number[]): number {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return NaN;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function quantile(values: number[], q: number): number {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}
