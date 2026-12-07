/* eslint-disable @typescript-eslint/no-explicit-any -- window bridges are untyped in Playwright evaluate() */
import { expect, type Locator, type Page } from "@playwright/test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from "fs";
import { execSync } from "child_process";
import path from "path";
import { tmpdir } from "os";
import { launchApp, type AppContext, type LaunchOptions } from "../helpers/launch";
import { openAndOnboardProject } from "../helpers/project";
import { T_LONG } from "../helpers/timeouts";

// Fixture and session setup shared by store-fanout-perf and
// background-energy-perf: a repo with (scale-1) sibling worktrees, one fake
// claude per worktree, the main worktree's agent visible in the grid, and the
// render-probe accessors both harnesses sample.

export const READY_TOKEN = "FAKE_CLAUDE_READY";
export const WORK_TOKEN = "__DAINTREE_FAKE_WORK__";
export const IDLE_TOKEN = "__DAINTREE_FAKE_IDLE__";
export const TITLE_TOKEN = "__DAINTREE_FAKE_TITLE__";

export interface EventSample {
  /** commits observed in the event window */
  commits: number;
  /** component fibers rendered across those commits */
  renders: number;
  /** total self render ms across those commits */
  selfMs: number;
  /** per-component rollup for the window */
  byComponent: Record<string, { n: number; ms: number }>;
  /** wall ms from trigger to last attributed commit (diagnostic) */
  windowMs: number;
}

export interface ProbeCommit {
  t: number;
  renders: number;
  selfMs: number;
  byComponent: any;
}

// Attribute captured commits to [t0, t1] windows on the page clock.
export function collectWindow(commits: ProbeCommit[], t0: number, t1: number): EventSample {
  const inWindow = commits.filter((c) => c.t >= t0 && c.t <= t1);
  const byComponent: Record<string, { n: number; ms: number }> = {};
  for (const c of inWindow) {
    for (const [name, v] of Object.entries(
      c.byComponent as Record<string, { n: number; ms: number }>
    )) {
      const entry = (byComponent[name] ??= { n: 0, ms: 0 });
      entry.n += v.n;
      entry.ms += v.ms;
    }
  }
  const last = inWindow.length > 0 ? inWindow[inWindow.length - 1].t : t0;
  return {
    commits: inWindow.length,
    renders: inWindow.reduce((a, c) => a + c.renders, 0),
    selfMs: inWindow.reduce((a, c) => a + c.selfMs, 0),
    byComponent,
    windowMs: last - t0,
  };
}

export function topComponents(
  events: EventSample[],
  limit = 12
): Array<{ name: string; n: number; ms: number }> {
  const merged = new Map<string, { n: number; ms: number }>();
  for (const e of events) {
    for (const [name, v] of Object.entries(e.byComponent)) {
      const entry = merged.get(name) ?? { n: 0, ms: 0 };
      entry.n += v.n;
      entry.ms += v.ms;
      merged.set(name, entry);
    }
  }
  return [...merged.entries()]
    .map(([name, v]) => ({ name, ...v }))
    .sort((a, b) => b.ms - a.ms)
    .slice(0, limit);
}

function git(cmd: string, cwd: string): void {
  execSync(`git ${cmd}`, { cwd, stdio: "ignore" });
}

// The default WORK stream: one numbered line every `streamMs`.
function lineStreamSource(streamMs: number): string[] {
  return [
    "const startWork = () => {",
    "  if (oscTimer) return;",
    "  process.stdout.write(OSC_WORKING);",
    "  oscTimer = setInterval(() => process.stdout.write(OSC_WORKING), 1000);",
    "  streamTimer = setInterval(() => {",
    "    tick++;",
    "    process.stdout.write('working... step ' + tick + '\\n');",
    `  }, ${streamMs});`,
    "};",
    "const stopWork = () => {",
    "  if (oscTimer) { clearInterval(oscTimer); oscTimer = null; }",
    "  if (streamTimer) { clearInterval(streamTimer); streamTimer = null; }",
    "  process.stdout.write(OSC_IDLE);",
    "};",
  ];
}

function tuiStreamSource(tui: TuiStream, plain = false): string[] {
  const frameMs = Math.max(1, Math.round(1000 / tui.framesPerSec));
  return [
    `const FRAME_MS = ${frameMs};`,
    "const fs = require('fs');",
    "const nodePath = require('path');",
    `const STOP_DIR = ${JSON.stringify(tui.stopDir)};`,
    `const LINES_PER_FRAME = ${Math.max(1, Math.floor(tui.linesPerFrame))};`,
    plain
      ? "const PANE = process.argv[2] || ('pid-' + process.pid);"
      : "const PANE = process.env.DAINTREE_PANE_ID || ('pid-' + process.pid);",
    "if (process.stdin.isTTY) process.stdin.setRawMode(true);",
    "let emittedBytes = 0;",
    "let skippedFrames = 0;",
    "let statusDrawn = false;",
    "let blocked = false;",
    "let workStartedAt = 0;",
    "const emit = (text) => {",
    "  emittedBytes += Buffer.byteLength(text);",
    "  if (!process.stdout.write(text) && !blocked) {",
    "    blocked = true;",
    "    process.stdout.once('drain', () => { blocked = false; });",
    "  }",
    "};",
    "const clearStatus = () => (statusDrawn ? '\\r\\u001b[2K' : '');",
    "const countLate = (pending) => {",
    "  const due = Math.floor((performance.now() - workStartedAt) / FRAME_MS);",
    "  const late = due - (tick + skippedFrames + pending);",
    "  if (late > 0) skippedFrames += late;",
    "};",
    "const frame = () => {",
    "  countLate(1);",
    "  if (blocked) { skippedFrames++; return; }",
    "  tick++;",
    "  let text = clearStatus();",
    "  for (let i = 0; i < LINES_PER_FRAME; i++) {",
    "    text += '\\u001b[36m\\u23fa\\u001b[0m Edit src/module-' + (tick % 12) + '.ts step ' + tick + '.' + i + ' \\u001b[2m(+' + ((tick * 7 + i) % 97) + ' -' + ((tick * 3 + i) % 41) + ')\\u001b[0m\\r\\n';",
    "  }",
    "  text += '\\u001b[33m\\u273b\\u001b[0m Working\\u2026 ' + tick + ' \\u001b[2m(esc to interrupt)\\u001b[0m';",
    "  statusDrawn = true;",
    "  emit(text);",
    "};",
    "const startWork = () => {",
    "  if (oscTimer) return;",
    "  emit(OSC_WORKING);",
    "  workStartedAt = performance.now() - tick * FRAME_MS - skippedFrames * FRAME_MS;",
    "  const progress = () => { const file = nodePath.join(STOP_DIR, PANE + '.progress'); fs.writeFileSync(file + '.tmp', String(tick)); fs.renameSync(file + '.tmp', file); };",
    plain
      ? "  oscTimer = setInterval(progress, 1000);"
      : "  oscTimer = setInterval(() => { emit(OSC_WORKING); progress(); }, 1000);",
    `  streamTimer = setInterval(frame, ${frameMs});`,
    "};",
    "const stopWork = () => {",
    "  const wasWorking = !!oscTimer;",
    "  if (oscTimer) { clearInterval(oscTimer); oscTimer = null; }",
    "  if (streamTimer) { clearInterval(streamTimer); streamTimer = null; countLate(0); }",
    "  if (!wasWorking) { process.stdout.write(OSC_IDLE); return; }",
    "  const lastLine = 'done ' + PANE.slice(-8) + ' after step ' + tick;",
    "  const text = clearStatus() + lastLine + '\\r\\n' + OSC_IDLE;",
    "  statusDrawn = false;",
    "  emittedBytes += Buffer.byteLength(text);",
    "  process.stdout.write(text, () => {",
    "    const record = { paneId: PANE, sequence: tick, lastLine, emittedBytes, skippedFrames };",
    "    const file = nodePath.join(STOP_DIR, PANE + '.json');",
    "    fs.writeFileSync(file + '.tmp', JSON.stringify(record));",
    "    fs.renameSync(file + '.tmp', file);",
    "  });",
    "};",
  ];
}

function fakeCliSource(streamMs: number, tui: TuiStream | undefined, plain: boolean): string {
  return [
    "#!/usr/bin/env node",
    "if (process.argv.includes('--version')) {",
    "  console.log('claude code v9.9.9');",
    "  process.exit(0);",
    "}",
    `const WORK = ${JSON.stringify(WORK_TOKEN)};`,
    `const IDLE = ${JSON.stringify(IDLE_TOKEN)};`,
    plain ? "const OSC_WORKING = '';" : "const OSC_WORKING = '\\u001b]9;4;1;0\\u0007';",
    plain ? "const OSC_IDLE = '';" : "const OSC_IDLE = '\\u001b]9;4;0;0\\u0007';",
    plain
      ? `process.stdout.write(${JSON.stringify(READY_TOKEN)} + '\\n');`
      : `process.stdout.write('╭─ fake claude ─╮\\n│ fanout bench │\\n╰──────────────╯\\n' + ${JSON.stringify(READY_TOKEN)} + '\\n');`,
    "process.stdin.resume();",
    "process.stdin.setEncoding('utf8');",
    "let oscTimer = null;",
    "let streamTimer = null;",
    "let tick = 0;",
    ...(tui ? tuiStreamSource(tui, plain) : lineStreamSource(streamMs)),
    "const keepAlive = setInterval(() => {}, 1000);",
    "const shutdown = () => { stopWork(); clearInterval(keepAlive); process.exit(0); };",
    `const TITLE = ${JSON.stringify(TITLE_TOKEN)};`,
    // Raw mode can split a token across reads, so TUI mode matches against
    // a short tail of everything received.
    ...(tui ? ["let inputTail = '';"] : []),
    "process.stdin.on('data', (chunk) => {",
    `  const input = ${tui ? "(inputTail = (inputTail + String(chunk)).slice(-512))" : "String(chunk)"};`,
    "  const ti = input.lastIndexOf(TITLE);",
    "  if (ti >= 0) {",
    "    const text = input.slice(ti + TITLE.length).split(/[\\r\\n]/)[0];",
    "    process.stdout.write('\\u001b]0;' + text + '\\u0007');",
    "  }",
    "  const wi = input.lastIndexOf(WORK);",
    "  const ii = input.lastIndexOf(IDLE);",
    "  if (wi >= 0 && wi > ii) startWork();",
    "  else if (ii >= 0) stopWork();",
    ...(tui ? ["  if (wi >= 0 || ii >= 0) inputTail = '';"] : []),
    "});",
    "process.stdin.on('end', shutdown);",
    "process.stdin.on('close', shutdown);",
    "process.on('SIGINT', shutdown);",
    "process.on('SIGTERM', shutdown);",
    "",
  ].join("\n");
}

export interface Fixture {
  dir: string;
  worktreeDirs: string[];
  fakeBinDir: string;
  cleanup: () => void;
}

/**
 * Opt-in TUI stream for the fake agent. Each frame clears the one-row status
 * line the way a TUI redraws its spinner (CR, `CSI 2K`), prints
 * `linesPerFrame` transcript rows and redraws the status. The tty runs raw, so
 * control tokens are never echoed onto the screen. A frame the PTY cannot take
 * is skipped, not queued: a write that reports backpressure skips the frames
 * until `drain`, and since TTY writes on macOS and Linux block instead, every
 * frame deadline that passed while the agent was stuck counts as skipped too.
 * While working it writes `<stopDir>/<DAINTREE_PANE_ID>.progress` once a second
 * with the frames it has printed, so a reader can tell it kept streaming
 * whatever its views received. On IDLE_TOKEN the agent prints one final line
 * and records it, with its frame count and bytes, in
 * `<stopDir>/<DAINTREE_PANE_ID>.json`.
 */
export interface TuiStream {
  framesPerSec: number;
  linesPerFrame: number;
  stopDir: string;
}

/**
 * The same TUI stream as a plain program: run from a shell, it is never
 * detected as an agent, so its output takes a plain terminal's routing. It
 * prints no banner and no OSC 9;4 heartbeat, takes its pane id as its first
 * argument, and writes the same progress file.
 */
export const PLAIN_TUI_COMMAND = "daintree-tui-fixture";

/** What a TUI-mode agent recorded when it stopped streaming. */
export interface TuiStopRecord {
  paneId: string;
  sequence: number;
  lastLine: string;
  emittedBytes: number;
  skippedFrames: number;
}

// Fresh repo + (scale-1) sibling git worktrees + a fake `claude` CLI that
// boots instantly (no trust prompt) and flips working/idle on stdin tokens.
// The OSC 9;4 heartbeat drives the working state viewport-independently
// (#8753); WORK mode also streams a short line every `streamMs` (150 by default), which exercises
// terminal output but not panelStatusBuffer (see the activity workload).
// `tui` swaps that line stream for TuiStream frames; without it the byte tape
// is unchanged.
export function prepareFixture(scale: number, streamMs = 150, tui?: TuiStream): Fixture {
  const dir = mkdtempSync(path.join(tmpdir(), `daintree-e2e-store-fanout-${scale}-`));
  try {
    return buildFixture(scale, dir, streamMs, tui);
  } catch (error) {
    // A failed git/chmod step would otherwise leak the temp repo and the
    // sibling worktree root.
    rmSync(path.join(path.dirname(dir), path.basename(dir) + "-worktrees"), {
      recursive: true,
      force: true,
    });
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

function buildFixture(
  scale: number,
  dir: string,
  streamMs: number,
  tui: TuiStream | undefined
): Fixture {
  git("init -b main", dir);
  git('config user.email "test@daintree.dev"', dir);
  git('config user.name "Daintree Test"', dir);
  writeFileSync(path.join(dir, "README.md"), `# store-fanout-${scale}\n`);
  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: `store-fanout-${scale}`, version: "1.0.0", private: true }, null, 2) +
      "\n"
  );

  const fakeBinDir = path.join(dir, ".e2e-bin");
  mkdirSync(fakeBinDir, { recursive: true });
  const implName = process.platform === "win32" ? "claude.js" : "claude";
  writeFileSync(path.join(fakeBinDir, implName), fakeCliSource(streamMs, tui, false));
  chmodSync(path.join(fakeBinDir, implName), 0o755);
  if (tui && process.platform !== "win32") {
    writeFileSync(path.join(fakeBinDir, PLAIN_TUI_COMMAND), fakeCliSource(streamMs, tui, true));
    chmodSync(path.join(fakeBinDir, PLAIN_TUI_COMMAND), 0o755);
  }
  if (process.platform === "win32") {
    writeFileSync(
      path.join(fakeBinDir, "claude.cmd"),
      ["@echo off", 'node "%~dp0claude.js" %*', ""].join("\r\n")
    );
  }

  git("add -A", dir);
  git('commit -m "store-fanout fixture"', dir);

  const worktreeRoot = path.join(path.dirname(dir), path.basename(dir) + "-worktrees");
  mkdirSync(worktreeRoot, { recursive: true });
  const worktreeDirs: string[] = [];
  for (let i = 1; i < scale; i++) {
    const branch = `wt-${String(i).padStart(2, "0")}`;
    const wtDir = path.join(worktreeRoot, branch);
    git(`worktree add -b ${branch} ${JSON.stringify(wtDir)} main`, dir);
    worktreeDirs.push(wtDir);
  }

  const cleanup = () => {
    try {
      rmSync(worktreeRoot, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  };
  return { dir, worktreeDirs, fakeBinDir, cleanup };
}

// enableWebgl keeps the GPU process out-of-process (and matches production
// rendering). The local-macOS default of --disable-gpu --in-process-gpu makes a
// compositor fault under sustained terminal streaming fatal to the whole app —
// observed as a mid-flip "graceful shutdown" cascade that killed the measured view.
export function launchFanoutApp(
  fixture: Fixture,
  options: Pick<LaunchOptions, "headed" | "windowSize"> & { env?: Record<string, string> } = {}
): Promise<AppContext> {
  return launchApp({
    enableWebgl: true,
    headed: options.headed,
    windowSize: options.windowSize,
    env: {
      PATH: `${fixture.fakeBinDir}${path.delimiter}${process.env.PATH ?? ""}`,
      DAINTREE_CLI_PATH_PREPEND: fixture.fakeBinDir,
      DAINTREE_IDENTITY_DEBUG_PASS: "1",
      ...options.env,
    },
  });
}

export interface FanoutWorktree {
  id: string;
  path: string;
  isMain: boolean;
}

export interface FanoutSession {
  page: Page;
  probeInstalled: boolean;
  worktrees: FanoutWorktree[];
  mainWt: FanoutWorktree;
  /** Terminal id of each worktree's agent, in `worktrees` order. */
  launched: string[];
  gridPanel: Locator;
  flipPanelId: string;
  probeStart: () => Promise<unknown>;
  probeStop: () => Promise<any>;
  assertNoReload: (where: string) => Promise<void>;
}

export interface FanoutSessionOptions {
  projectName: string;
  requireProbe: boolean;
  /** Runs after the settle and before the first agent launch. */
  beforeAgentLaunch?: (page: Page) => Promise<void>;
  /**
   * `plain` opens a shell per worktree and runs {@link PLAIN_TUI_COMMAND} in
   * it instead of launching an agent (needs a fixture prepared with a TUI
   * stream). Default `agent`.
   */
  workload?: "agent" | "plain";
}

export async function startFanoutSession(
  ctx: AppContext,
  scale: number,
  fixture: Fixture,
  options: FanoutSessionOptions
): Promise<FanoutSession> {
  ctx.window = await openAndOnboardProject(ctx.app, ctx.window, fixture.dir, options.projectName);
  return launchFanoutAgents(ctx.window, scale, options);
}

/** The pty-host's own record of a terminal, read through the preload. */
async function terminalInfo(
  page: Page,
  id: string
): Promise<{ detectedAgentId?: string; launchAgentId?: string } | null> {
  return page.evaluate(
    async (id) => (await (window as any).electron.terminal.getInfo(id)) ?? null,
    id
  );
}

/**
 * A shell in the worktree running the plain TUI program, ready for WORK_TOKEN.
 * Its pane id goes on the command line, since a pooled shell's environment
 * can predate the pane.
 */
async function launchPlainTui(page: Page, worktreeId: string): Promise<string> {
  await page.evaluate((id) => (window as any).electron.worktree.setActive(id), worktreeId);
  const terminalId: string | null = await page.evaluate(async () => {
    const envelope = await (window as any).__daintreeDispatchAction(
      "terminal.new",
      { focusPolicy: "preserve" },
      { source: "test" }
    );
    return envelope?.ok ? (envelope.result?.terminalId ?? null) : null;
  });
  expect(terminalId, `plain terminal in ${worktreeId}`).toBeTruthy();
  const id = terminalId!;
  const started = async () => {
    const state = await page.evaluate(
      async (id) => (await (window as any).electron.terminal.getSerializedState(id)) ?? null,
      id
    );
    const text = typeof state === "string" ? state : String(state?.data ?? "");
    return text.includes(READY_TOKEN);
  };
  // A shell still starting can drop typeahead, so the command is retyped
  // until the program announces itself.
  for (let attempt = 0; attempt < 5 && !(await started()); attempt++) {
    await page.evaluate(([id, data]) => (window as any).electron.terminal.write(id, data), [
      id,
      `${PLAIN_TUI_COMMAND} ${id}\r`,
    ] as const);
    try {
      await expect.poll(started, { timeout: 10_000 }).toBe(true);
    } catch {
      // Retyped on the next attempt.
    }
  }
  expect(await started(), `${PLAIN_TUI_COMMAND} started in ${id}`).toBe(true);
  const info = await terminalInfo(page, id);
  expect(info, `terminal info for ${id}`).not.toBeNull();
  expect(info?.detectedAgentId, `${id} is not detected as an agent`).toBeUndefined();
  expect(info?.launchAgentId, `${id} was not launched as an agent`).toBeUndefined();
  return id;
}

/**
 * The session body of startFanoutSession for a project that is already open
 * and in front on `page`: one fake agent per worktree, main's agent visible.
 */
export async function launchFanoutAgents(
  page: Page,
  scale: number,
  options: Omit<FanoutSessionOptions, "projectName">
): Promise<FanoutSession> {
  // The probe only exists in bench builds — fail loudly unless the caller is
  // deliberately measuring a production bundle.
  const probeState = await page.evaluate(() => {
    const probe = (window as any).__DAINTREE_RENDER_PROBE__;
    return { installed: !!probe?.installed };
  });
  if (options.requireProbe)
    expect(
      probeState.installed,
      "render probe missing — build with `npm run build:e2e:bench` first"
    ).toBe(true);

  // All worktrees discovered by the workspace scan.
  await expect
    .poll(
      async () =>
        await page.evaluate(async () => {
          const all = await (window as any).electron.worktree.getAll();
          return Array.isArray(all) ? all.length : 0;
        }),
      { timeout: 120_000, intervals: [500, 1000] }
    )
    .toBeGreaterThanOrEqual(scale);

  const worktrees: FanoutWorktree[] = await page.evaluate(async () => {
    const all = await (window as any).electron.worktree.getAll();
    return all.map((w: any) => ({
      id: w.id,
      path: w.path,
      isMain: !!(w.isMain ?? w.isMainWorktree),
    }));
  });
  expect(worktrees.length).toBeGreaterThanOrEqual(scale);
  const mainWt = worktrees.find((w) => w.isMain) ?? worktrees[0];

  // Let post-onboarding work (availability probes, pool warmup) settle
  // before the first launch — `agent.launch` returns null while the
  // fake claude hasn't been probed as installed yet.
  await page.waitForTimeout(3_000);

  if (options.beforeAgentLaunch) await options.beforeAgentLaunch(page);

  // One fake agent per worktree. Launches beyond the spawn token bucket
  // (6) queue at 1/s — dispatch sequentially and let the queue drain.
  // Retried because the very first dispatch can race the availability
  // probe on slow starts.
  const launched: string[] = [];
  const plain = options.workload === "plain";
  for (const wt of worktrees.slice(0, scale)) {
    if (plain) {
      launched.push(await launchPlainTui(page, wt.id));
      continue;
    }
    let terminalId: string | null = null;
    for (let attempt = 0; attempt < 20 && !terminalId; attempt++) {
      terminalId = await page.evaluate(async (worktreeId) => {
        const dispatch = (window as any).__daintreeDispatchAction;
        // dispatch returns the ActionDispatchResult envelope, not the
        // action's raw result.
        const envelope = await dispatch(
          "agent.launch",
          { agentId: "claude", worktreeId, focusPolicy: "preserve" },
          { source: "test" }
        );
        return envelope?.ok ? (envelope.result?.terminalId ?? null) : null;
      }, wt.id);
      if (!terminalId) await page.waitForTimeout(1_500);
    }
    expect(terminalId, `agent launch in ${wt.id}`).toBeTruthy();
    launched.push(terminalId!);
  }

  // Deterministic focus across scales: the main worktree is active, so
  // the visible grid panel (and flip target) is always main's agent.
  await page.evaluate((id) => (window as any).electron.worktree.setActive(id), mainWt.id);
  await page.waitForTimeout(1_000);

  // The active worktree's agent is the one we flip; find its grid panel.
  const gridPanel = page.locator('[data-panel-location="grid"]').first();
  await expect(gridPanel).toBeVisible({ timeout: T_LONG });
  const flipPanelId = await gridPanel.getAttribute("data-panel-id");
  expect(flipPanelId).toBeTruthy();

  // Wait for the visible agent to be detected and READY, then let the
  // background spawn queue + availability probes fully settle.
  await expect
    .poll(() => gridPanel.getAttribute("data-detected-agent-id"), {
      timeout: 120_000,
      intervals: [500, 1000],
    })
    .toBe(plain ? null : "claude");
  const queueSettleMs = Math.max(5_000, (scale - 6) * 1_100 + 4_000);
  await page.waitForTimeout(queueSettleMs);

  // Reload sentinel: a renderer crash/reload mid-scale reinstalls a fresh
  // probe and silently truncates captured commits — fail loudly instead.
  await page.evaluate(() => {
    (window as any).__FANOUT_SESSION_MARKER__ = true;
  });
  const assertNoReload = async (where: string) => {
    const alive = await page.evaluate(() => !!(window as any).__FANOUT_SESSION_MARKER__);
    expect(alive, `renderer view survived without reload (${where})`).toBe(true);
  };

  const probeStart = () => page.evaluate(() => (window as any).__DAINTREE_RENDER_PROBE__?.start());
  const probeStop = () =>
    page.evaluate(() => (window as any).__DAINTREE_RENDER_PROBE__?.stop() ?? []);

  return {
    page,
    probeInstalled: probeState.installed,
    worktrees,
    mainWt,
    launched,
    gridPanel,
    flipPanelId: flipPanelId!,
    probeStart,
    probeStop,
    assertNoReload,
  };
}
