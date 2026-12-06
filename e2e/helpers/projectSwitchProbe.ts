/* eslint-disable @typescript-eslint/no-explicit-any -- window.electron is untyped in Playwright evaluate() */
import type { ElectronApplication, Page } from "@playwright/test";
import { getActiveAppWindow } from "./launch";

// The typed-nonce switch probe shared by the project-switch perf harnesses:
// find which project view is attached, run a script inside a (possibly
// cached) view, and arm an `onRender` probe that marks
// `project_switch.nonce_painted` the moment a typed nonce shows in a pane.

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function getAttachedProjectId(app: ElectronApplication): Promise<string | null> {
  return app.evaluate(async ({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win || win.isDestroyed()) return null;
    const views = (win.contentView?.children ?? []) as Electron.WebContentsView[];
    for (let i = views.length - 1; i >= 0; i--) {
      const wc = views[i]?.webContents;
      if (!wc || wc.isDestroyed()) continue;
      const id = await wc
        .executeJavaScript("window.__DAINTREE_INITIAL_PROJECT__?.id ?? null", true)
        .catch(() => null);
      if (typeof id === "string" && id.length > 0) return id;
    }
    return null;
  });
}

export interface ViewEval<T> {
  found: boolean;
  value: T | null;
  error?: string;
}

/** Run a script inside the (possibly hidden, cached) view for a project. */
export async function evaluateInProjectView<T>(
  app: ElectronApplication,
  projectId: string,
  script: string
): Promise<ViewEval<T>> {
  return app.evaluate(
    async ({ BrowserWindow }, { projectId, script }) => {
      const g = globalThis as Record<string, unknown>;
      const pvm = (g.__daintreeGetPvm as (() => any) | undefined)?.();
      const candidates: Electron.WebContents[] = [];
      for (const entry of pvm?.getAllViews?.() ?? []) {
        const wc = entry?.view?.webContents as Electron.WebContents | undefined;
        if (wc && !wc.isDestroyed()) candidates.push(wc);
      }
      if (candidates.length === 0) {
        const win = BrowserWindow.getAllWindows()[0];
        for (const view of (win?.contentView?.children ?? []) as Electron.WebContentsView[]) {
          const wc = view?.webContents;
          if (wc && !wc.isDestroyed()) candidates.push(wc);
        }
      }
      for (const wc of candidates) {
        const id = await wc
          .executeJavaScript("window.__DAINTREE_INITIAL_PROJECT__?.id ?? null", true)
          .catch(() => null);
        if (id !== projectId) continue;
        try {
          const value = await Promise.race([
            wc.executeJavaScript(script, true),
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error("view eval timeout")), 10_000)
            ),
          ]);
          return { found: true, value: value as any };
        } catch (error) {
          return { found: true, value: null, error: String(error) };
        }
      }
      return { found: false, value: null };
    },
    { projectId, script }
  );
}

// ── Nonce probe (runs inside the target view) ────────────

export function probeInstallScript(panelId: string, nonce: string): string {
  return `(() => {
    const w = window;
    const getTerm = w.__daintreeGetTerminalForE2E;
    const term = typeof getTerm === "function" ? getTerm(${JSON.stringify(panelId)}) : null;
    if (!term) return { armed: false, reason: "no-terminal" };
    if (w.__switchProbe && typeof w.__switchProbe.dispose === "function") w.__switchProbe.dispose();
    const nonce = ${JSON.stringify(nonce)};
    const panelId = ${JSON.stringify(panelId)};
    const state = { nonce, panelId, hits: 0, done: false, paintedAt: null, frameAt: null, dispose: null, renders: 0, lastScan: null };
    const scan = () => {
      // The echo lands on the cursor row, which on a tall, fresh pane is row 0,
      // so scan the whole viewport rather than the buffer tail.
      const buf = term.buffer.active;
      const start = buf.baseY;
      const end = Math.min(buf.length, start + term.rows);
      let hits = 0;
      for (let i = Math.max(0, start); i < end; i++) {
        const line = buf.getLine(i);
        if (line && line.translateToString(true).includes(nonce)) hits++;
      }
      return hits;
    };
    const sub = term.onRender(() => {
      state.renders += 1;
      if (state.done) return;
      const hits = scan();
      state.lastScan = hits;
      if (hits === 0) return;
      state.hits = hits;
      state.done = true;
      state.paintedAt = performance.now();
      if (typeof w.__daintreeMarkPerf === "function") {
        w.__daintreeMarkPerf("project_switch.nonce_painted", { nonce, panelId });
      }
      requestAnimationFrame(() => {
        state.frameAt = performance.now();
        if (typeof w.__daintreeMarkPerf === "function") {
          w.__daintreeMarkPerf("project_switch.nonce_frame", { nonce, panelId });
        }
      });
    });
    state.dispose = () => sub.dispose();
    w.__switchProbe = state;
    return { armed: true };
  })()`;
}

export const PROBE_READ_SCRIPT =
  "window.__switchProbe ? { done: window.__switchProbe.done, hits: window.__switchProbe.hits, nonce: window.__switchProbe.nonce, markHook: typeof window.__daintreeMarkPerf, renders: window.__switchProbe.renders, lastScan: window.__switchProbe.lastScan } : null";

export async function waitForAttached(
  app: ElectronApplication,
  targetProjectId: string,
  timeoutMs: number
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await getAttachedProjectId(app)) === targetProjectId) return true;
    await sleep(10);
  }
  return false;
}

export async function pageForProject(app: ElectronApplication, projectId: string): Promise<Page> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const page = await getActiveAppWindow(app, 60_000, { requireProject: true });
    const id = await page
      .evaluate(() => (window as any).__DAINTREE_INITIAL_PROJECT__?.id ?? null)
      .catch(() => null);
    if (id === projectId) return page;
    await sleep(100);
  }
  throw new Error(`active page never resolved to project ${projectId}`);
}

export async function isProbeFocused(page: Page, probePanelId: string): Promise<boolean> {
  return page
    .evaluate((id) => {
      const el = document.activeElement;
      return Boolean(
        el &&
        el.classList.contains("xterm-helper-textarea") &&
        el.closest(`[data-panel-id="${id}"]`) !== null
      );
    }, probePanelId)
    .catch(() => false);
}

let warnedMissingMarkHook = false;

export async function waitForProbeDone(page: Page, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const probe = (await page.evaluate(PROBE_READ_SCRIPT).catch(() => null)) as {
      done: boolean;
      markHook?: string;
    } | null;
    if (probe && probe.markHook !== "function" && !warnedMissingMarkHook) {
      warnedMissingMarkHook = true;
      console.log(`[rotation] probe has no __daintreeMarkPerf (typeof=${probe.markHook})`);
    }
    if (probe?.done) return true;
    await sleep(25);
  }
  const diag = await page
    .evaluate(() => {
      const w = window as any;
      const probe = w.__switchProbe;
      const term = probe ? w.__daintreeGetTerminalForE2E?.(probe.panelId) : null;
      const buf = term?.buffer?.active;
      const tail: string[] = [];
      if (buf) {
        for (let i = Math.max(0, buf.length - 4); i < buf.length; i++) {
          tail.push(buf.getLine(i)?.translateToString(true) ?? "");
        }
      }
      return {
        probe: probe
          ? { done: probe.done, renders: probe.renders, lastScan: probe.lastScan }
          : null,
        bufLength: buf?.length ?? null,
        baseY: buf?.baseY ?? null,
        cursorY: buf?.cursorY ?? null,
        rows: term?.rows ?? null,
        tail,
        activeElement: document.activeElement?.className?.toString().slice(0, 60) ?? null,
      };
    })
    .catch((e) => ({ evaluateError: String(e) }));
  console.log(`[rotation] probe not done: ${JSON.stringify(diag)}`);
  return false;
}
