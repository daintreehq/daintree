/* eslint-disable @typescript-eslint/no-explicit-any -- window bridges are untyped in Playwright evaluate() */
import path from "node:path";
import { readFileSync, existsSync } from "node:fs";
import { test, expect, type Page } from "@playwright/test";
import { launchApp, closeApp, type AppContext } from "../../helpers/launch";
import { openAndOnboardProject } from "../../helpers/project";
import {
  createSwitchFixture,
  seedProjectWorkload,
  type SwitchFixture,
} from "../../helpers/switchFixture";
import { SEL } from "../../helpers/selectors";
import { T_LONG } from "../../helpers/timeouts";

// A pane's WebGL context goes when it's hidden and comes back a frame or more
// after it's revealed, and the DOM renderer it falls back to counts a wider
// cell (xterm floors WebGL's to whole device pixels). A streaming agent pane
// must keep its grid through that: a grid that follows the attached renderer
// resizes the agent twice per worktree switch, mid-stream. Needs a real GPU,
// and a display whose cell width isn't a whole number of device pixels.
// Set RENDERER_SWAP_APP_ROOT to run it against another checkout's build.
const APP_ROOT = process.env.RENDERER_SWAP_APP_ROOT
  ? path.resolve(process.env.RENDERER_SWAP_APP_ROOT)
  : undefined;
const CYCLES = 4;

let ctx: AppContext;
let fixture: SwitchFixture | undefined;

async function selectWorktree(page: Page, worktreeId: string, branch: string): Promise<void> {
  const result = await page.evaluate(
    async ([id]) =>
      (window as any).__daintreeDispatchAction(
        "worktree.select",
        { worktreeId: id },
        { source: "test" }
      ),
    [worktreeId] as const
  );
  if (result && result.ok === false) {
    throw new Error(`worktree.select failed: ${result.error?.message ?? "unknown"}`);
  }
  await expect(
    page.locator(`${SEL.worktree.card(branch)}[data-active="true"]`).first()
  ).toBeAttached({ timeout: T_LONG });
}

function webglActive(page: Page, panelId: string): Promise<boolean> {
  return page.evaluate(
    (id) => Boolean((window as any).__daintreeGetTerminalWebGLState?.(id)?.active),
    panelId
  );
}

function geometryWarnings(logPath: string, panelId: string, sinceMs: number): string[] {
  expect(existsSync(logPath), `log at ${logPath}`).toBe(true);
  const found: string[] = [];
  const entries = readFileSync(logPath, "utf8").split(/\n(?=\[)/);
  for (const entry of entries) {
    const at = Date.parse(entry.match(/^\[([^\]]+)\]/)?.[1] ?? "");
    if (!Number.isFinite(at) || at < sinceMs) continue;
    if (!entry.includes(panelId)) continue;
    if (/geometry divergence|grids split/.test(entry)) found.push(entry.split("\n")[0]!);
  }
  return found;
}

// WebGL needs a real GPU, which CI runners don't have.
const gpuDescribe = process.env.CI ? test.describe.skip : test.describe.serial;

gpuDescribe("Terminal grid through renderer swaps", () => {
  test.beforeAll(async () => {
    fixture = createSwitchFixture({ projects: 1, worktreesPerProject: 2, filesPerRepo: 15 });
    ctx = await launchApp({ env: fixture.launchEnv, enableWebgl: true, appRoot: APP_ROOT });
  });

  test.afterAll(async () => {
    if (ctx?.app) await closeApp(ctx.app);
    fixture?.cleanup();
  });

  test("a streaming agent pane keeps its grid across worktree switches", async () => {
    test.setTimeout(300_000);
    const project = fixture!.projects[0]!;
    const logPath = path.join(ctx.userDataDir, "logs", "daintree.log");
    ctx.window = await openAndOnboardProject(ctx.app, ctx.window, project.dir);
    const page = ctx.window;
    const workload = await seedProjectWorkload(ctx.app, page, project);
    const [here, away] = workload.worktreeIds as [string, string];
    const [hereBranch, awayBranch] = project.branches as [string, string];
    const pane = workload.agentPanelIds[0]!;

    await expect.poll(() => webglActive(page, pane), { timeout: T_LONG }).toBe(true);
    const grid = () =>
      page.evaluate((id) => (window as any).__daintreeProposeTerminalDimensions(id), pane);
    await expect
      .poll(
        async () => {
          const g = await grid();
          return g && g.cols === g.proposedCols && g.rows === g.proposedRows;
        },
        { timeout: T_LONG }
      )
      .toBe(true);
    const start = await grid();
    const dpr = await page.evaluate(() => window.devicePixelRatio);
    test.info().annotations.push({
      type: "grid",
      description: `${start.cols}x${start.rows} at dpr ${dpr}, cells ${start.domCellWidth} (DOM) / ${start.webglCellWidth} (WebGL)`,
    });
    // A build from before the bridge reported renderer cells and the PTY's
    // grid (a RENDERER_SWAP_APP_ROOT baseline) is judged on xterm's grid alone.
    const fullBridge = "domCellWidth" in start;
    if (fullBridge) {
      // Where both renderers count the same cell there's no swap to survive.
      expect(start.domCellWidth, "the renderers count different cells on this display").not.toBe(
        start.webglCellWidth
      );
      // The grid is the one WebGL, now attached, would fit itself.
      expect(start.liveProposedCols).toBe(start.cols);
      expect([start.ptyCols, start.ptyRows]).toEqual([start.cols, start.rows]);
      await expect
        .poll(
          async () => {
            const g = await grid();
            return [g.ptyAppliedCols, g.ptyAppliedRows];
          },
          { timeout: T_LONG, message: "the PTY reported holding the pane's grid" }
        )
        .toEqual([start.cols, start.rows]);
    }

    // Every grid the pane and its PTY hold while hidden and revealed. A timer,
    // not animation frames: a hidden pane's resizes happen while nothing paints.
    await page.evaluate((id) => {
      const seen: string[] = [];
      (window as any).__rendererSwapSeen = seen;
      (window as any).__rendererSwapTimer = setInterval(() => {
        const g = (window as any).__daintreeProposeTerminalDimensions(id);
        const key = !g
          ? "none"
          : "domCellWidth" in g
            ? `${g.cols}x${g.rows} pty ${g.ptyCols}x${g.ptyRows} holds ${g.ptyAppliedCols}x${g.ptyAppliedRows}`
            : `${g.cols}x${g.rows}`;
        if (seen[seen.length - 1] !== key) seen.push(key);
      }, 10);
    }, pane);
    const since = Date.now();

    for (let cycle = 0; cycle < CYCLES; cycle++) {
      await selectWorktree(page, away, awayBranch);
      // Hidden long enough for the hide dwell to release its context.
      await expect.poll(() => webglActive(page, pane), { timeout: T_LONG }).toBe(false);
      await selectWorktree(page, here, hereBranch);
      await expect.poll(() => webglActive(page, pane), { timeout: T_LONG }).toBe(true);
      await expect
        .poll(
          async () => {
            const g = await grid();
            return g && g.cols === g.proposedCols && g.rows === g.proposedRows;
          },
          { timeout: 15_000 }
        )
        .toBe(true);
    }

    const seen: string[] = await page.evaluate(() => {
      clearInterval((window as any).__rendererSwapTimer);
      return (window as any).__rendererSwapSeen;
    });
    const end = await grid();
    test.info().annotations.push({ type: "seen", description: seen.join(" → ") });

    expect(end.cols).toBe(start.cols);
    expect(end.rows).toBe(start.rows);
    const startGrid = `${start.cols}x${start.rows}`;
    if (fullBridge) expect(end.liveProposedCols).toBe(end.cols);
    expect(seen, "grids the pane and its PTY held across the switches").toEqual([
      fullBridge ? `${startGrid} pty ${startGrid} holds ${startGrid}` : startGrid,
    ]);
    expect(geometryWarnings(logPath, pane, since)).toEqual([]);
  });
});
