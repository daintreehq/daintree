/**
 * Assistant paused-session review: the assistant panel's idle empty state when
 * the project's first lane holds a paused conversation to resume, beside the
 * plain "Start assistant" state it replaces.
 *
 * The pause comes through the real data path: main's pending-hibernation store
 * file in userData, written between two launches on the same userData so the
 * next launch loads it at startup, and a Claude transcript where the past
 * sessions reader looks (`CLAUDE_CONFIG_DIR/projects/<slug of the assistant's
 * session dir>/<id>.jsonl`), so the panel can name the conversation. A fake
 * Claude CLI on PATH makes Claude count as installed, which Resume requires.
 *
 *   DAINTREE_SHOT_ASSISTANT_PAUSED=1 DESIGN_CAPTURE_DIR=/abs/dir \
 *     ./node_modules/.bin/playwright test --project=screenshots assistant-paused-session-review --workers=1
 *
 * Env knobs:
 *   DAINTREE_SHOT_ASSISTANT_PAUSED  required — any truthy value runs the capture
 *   DESIGN_CAPTURE_DIR              required — output directory (never the repo)
 *   DAINTREE_SHOT_THEMES            comma-separated theme ids (default daintree,svalbard,bondi)
 *   DAINTREE_SCREENSHOT_SCALE       device scale factor (default 2)
 *
 * Output: <dir>/<state>--<theme>.png. Every frame checks the control its state
 * is defined by after its settle and before it is written, and the run fails
 * at the end if any expected file is missing.
 */

import { expect, test, type Locator, type Page } from "@playwright/test";
import { execSync } from "child_process";
import { createHash, randomUUID } from "crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import path from "path";
import { launchApp, closeApp, waitForActiveProject, type AppContext } from "../helpers/launch";
import { openAndOnboardProject } from "../helpers/project";
import { dismissBlockingPalette } from "../helpers/overlays";
import { setAppTheme } from "../helpers/theme";
import { dispatchAction } from "../helpers/actions";
import { installFakeAgent, fakeAgentEnv } from "../helpers/fakeAgent";
import { T_LONG } from "../helpers/timeouts";

const ENABLED = !!process.env.DAINTREE_SHOT_ASSISTANT_PAUSED;
const OUTPUT_DIR = process.env.DESIGN_CAPTURE_DIR
  ? path.resolve(process.env.DESIGN_CAPTURE_DIR)
  : "";
const THEMES = (process.env.DAINTREE_SHOT_THEMES ?? "daintree,svalbard,bondi")
  .split(",")
  .map((t) => t.trim())
  .filter(Boolean);
const SCALE = process.env.DAINTREE_SCREENSHOT_SCALE ?? "2";

const WINDOW = { width: 1440, height: 900 };
const PROJECT = "helios";
const ASSISTANT_PANEL = 'aside[aria-label="Daintree Assistant"]';
const RESUME = '[data-testid="help-resume-assistant"]';
const RESTART_PAUSED = '[data-testid="help-restart-paused-conversation"]';
const START = '[data-testid="help-start-assistant"]';
const RESIZE = '[data-testid="help-panel-resize"]';
const POLISH_ID = "pw-assistant-paused-polish";
const POLISH_CSS = `
  *, *::before, *::after {
    animation-duration: 0s !important;
    animation-delay: 0s !important;
    transition-duration: 0s !important;
    transition-delay: 0s !important;
    caret-color: transparent !important;
  }
`;

// Mirrors main's own constants (PendingHelpHibernationStore, HelpSessionService):
// the file is written the way main writes it, so main reads it as its own.
const PENDING_FILE = "help-pending-hibernation.json";
const PENDING_FILE_VERSION = 2;
const SESSIONS_DIR = "help-sessions";
const PROJECT_HASH_LEN = 16;
const SLOT = 0;

const TITLE = "Set up a recipe that runs the test suite in every new worktree";
const FIRST_PROMPT =
  "Can you set up a recipe that runs npm test in every new worktree I create, and tell me when it fails?";
const PAUSED_AGO_MS = 2 * 60 * 60 * 1000;

/** Captured in every theme. */
const THEMED_STATES = ["paused"] as const;
/** Captured in the default theme only. */
const DEFAULT_STATES = [
  "paused-untitled",
  "paused-untitled-confirm",
  "paused-narrow",
  "paused-focus",
  "idle-start",
] as const;
const DIALOG = '[role="alertdialog"], [role="dialog"]';
type State = (typeof THEMED_STATES)[number] | (typeof DEFAULT_STATES)[number];
const STATES: readonly State[] = [...THEMED_STATES, ...DEFAULT_STATES];
const DEFAULT_THEME = THEMES[0] ?? "daintree";
/** Expected files a state had no seam for, logged where it was skipped. */
const skipped = new Set<string>();
/** The page in use, for describing what the panel showed when a state fails. */
let lastPage: Page | undefined;

function git(cmd: string, cwd: string): void {
  execSync(`git ${cmd}`, { cwd, stdio: "ignore" });
}

/** Own prefix: the shared e2e temp reaper never touches it. */
function createRepo(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), "apaushot-helios-"));
  git("init -b main", dir);
  git('config user.email "test@daintree.dev"', dir);
  git('config user.name "Daintree Test"', dir);
  git("config commit.gpgsign false", dir);
  writeFileSync(path.join(dir, "README.md"), "# Helios\n\nOperational dashboard.\n");
  writeFileSync(path.join(dir, ".gitignore"), ".e2e bin/\n");
  git("add -A", dir);
  git('commit -m "initial commit"', dir);
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

async function settle(page: Page, ms = 400): Promise<void> {
  await page.evaluate(
    () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))
  );
  await page.waitForTimeout(ms);
}

async function polish(page: Page): Promise<void> {
  await page.evaluate(
    ({ id, css }) => {
      document.getElementById(id)?.remove();
      const style = document.createElement("style");
      style.id = id;
      style.textContent = css;
      document.head.appendChild(style);
    },
    { id: POLISH_ID, css: POLISH_CSS }
  );
}

async function parkPointer(page: Page): Promise<void> {
  const size = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
  await page.mouse.move(Math.min(160, size.w / 2), size.h - 40);
}

async function act(page: Page, id: string, args?: unknown): Promise<unknown> {
  const result = await dispatchAction(page, id, args, { source: "test" });
  if (!result.ok) throw new Error(`${id} failed: ${JSON.stringify(result.error ?? result)}`);
  return (result as { result?: unknown }).result;
}

function outFile(state: State, theme: string): string {
  return path.join(OUTPUT_DIR, `${state}--${theme}.png`);
}

async function assistantOpen(page: Page): Promise<boolean> {
  const aside = page.locator(ASSISTANT_PANEL);
  return (await aside.count()) > 0 && (await aside.getAttribute("inert")) === null;
}

async function ensureAssistantOpen(page: Page): Promise<void> {
  if (await assistantOpen(page)) return;
  await act(page, "help.togglePanel");
  await expect
    .poll(() => assistantOpen(page), { timeout: T_LONG, message: "assistant never opened" })
    .toBe(true);
  await settle(page, 800);
}

async function applyTheme(page: Page, theme: string): Promise<void> {
  const current = await page.locator("html").getAttribute("data-theme");
  if (current !== theme) {
    await setAppTheme(page, theme);
    await dismissBlockingPalette(page);
  }
  await polish(page);
  await settle(page, 800);
}

/** The control a state is defined by, visible inside the panel. */
const KEPT_NOTE = "This conversation stays in past sessions";

/** The frame shows the seeded conversation by name, not the loading or fallback state. */
async function expectNamedPause(page: Page): Promise<void> {
  const panel = page.locator(ASSISTANT_PANEL);
  await panel.getByText(TITLE, { exact: true }).waitFor({ timeout: T_LONG });
  await panel.getByText(KEPT_NOTE, { exact: true }).waitFor({ timeout: T_LONG });
  await panel.locator("time").first().waitFor({ timeout: T_LONG });
}

async function expectInPanel(page: Page, selector: string): Promise<Locator> {
  const target = page.locator(ASSISTANT_PANEL).locator(selector);
  await target.first().waitFor({ state: "visible", timeout: T_LONG });
  return target.first();
}

/**
 * Opening the panel focuses its Project tab, which paints a ring and opens the
 * tab's tooltip; neither is part of a resting state.
 */
async function dropFocus(page: Page): Promise<void> {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expect
    .poll(() => page.locator('[role="tooltip"]').count(), {
      timeout: 5000,
      message: "a tooltip stayed open",
    })
    .toBe(0);
}

async function snapPanel(page: Page, state: State, theme: string, expected: string) {
  await parkPointer(page);
  await dropFocus(page);
  await settle(page, 500);
  await expectInPanel(page, expected);
  await page.locator(ASSISTANT_PANEL).screenshot({
    path: outFile(state, theme),
    type: "png",
    caret: "hide",
    animations: "disabled",
  });
}

async function shoot(
  failures: string[],
  state: State,
  theme: string,
  fn: () => Promise<void>
): Promise<void> {
  try {
    await fn();
    console.log(`[assistant-paused] wrote ${state}--${theme}`);
  } catch (error) {
    rmSync(outFile(state, theme), { force: true });
    const shown = await lastPage
      ?.locator(ASSISTANT_PANEL)
      .innerText({ timeout: 2000 })
      .catch(() => null);
    if (shown != null)
      console.warn(`[assistant-paused] panel showed: ${shown.replace(/\s+/g, " ")}`);
    const message = `${state}--${theme}: ${String(error).split("\n")[0]}`;
    failures.push(message);
    console.warn(`[assistant-paused] FAILED ${message}`);
  }
}

interface ProjectFacts {
  id: string;
  path: string;
}

async function currentProject(page: Page): Promise<ProjectFacts> {
  const project = await page.evaluate(async () => {
    const current = await window.electron.project.getCurrent();
    return current ? { id: current.id, path: current.path } : null;
  });
  if (!project?.id || !project.path) throw new Error("no current project");
  return project;
}

/** The directory main runs the project's Claude lanes in (HelpSessionService). */
function claudeSessionPath(userDataDir: string, projectPath: string): string {
  const hash = createHash("sha256").update(projectPath).digest("hex").slice(0, PROJECT_HASH_LEN);
  return path.join(userDataDir, SESSIONS_DIR, hash);
}

/** Main's pending-hibernation file, with the lane's pointer added to whatever it holds. */
function writePendingEntry(
  userDataDir: string,
  projectId: string,
  entry: { agentSessionId: string; cwd: string; capturedAt: number }
): void {
  const file = path.join(userDataDir, PENDING_FILE);
  let existing: { entries?: Record<string, unknown> } = {};
  if (existsSync(file)) {
    try {
      existing = JSON.parse(readFileSync(file, "utf8")) as typeof existing;
    } catch {
      existing = {};
    }
  }
  const shape = {
    ...existing,
    version: PENDING_FILE_VERSION,
    entries: {
      ...(existing.entries ?? {}),
      [`${projectId}\u0000${SLOT}`]: { agentId: "claude", ...entry },
    },
  };
  writeFileSync(file, JSON.stringify(shape, null, 2) + "\n", { mode: 0o600 });
}

/** A Claude transcript as the CLI files it, aged so its mtime reads as two hours ago. */
function writeTranscript(
  homeDir: string,
  sessionPath: string,
  sessionId: string,
  updatedAt: number
): string {
  mkdirSync(sessionPath, { recursive: true });
  // Claude files the conversation under the cwd as the process saw it, the resolved spelling.
  const cwd = realpathSync(sessionPath);
  const dir = path.join(homeDir, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(dir, { recursive: true });
  const at = (offsetMs: number) => new Date(updatedAt - offsetMs).toISOString();
  const base = { sessionId, cwd, version: "2.1.0", gitBranch: "main", isSidechain: false };
  const u1 = randomUUID();
  const a1 = randomUUID();
  const u2 = randomUUID();
  const a2 = randomUUID();
  const lines = [
    {
      ...base,
      type: "user",
      uuid: u1,
      parentUuid: null,
      timestamp: at(9 * 60_000),
      message: { role: "user", content: FIRST_PROMPT },
    },
    {
      ...base,
      type: "assistant",
      uuid: a1,
      parentUuid: u1,
      timestamp: at(8 * 60_000),
      message: {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "I'll add a recipe that runs `npm test` in each new worktree's first terminal.",
          },
        ],
      },
    },
    { type: "ai-title", sessionId, aiTitle: TITLE },
    {
      ...base,
      type: "user",
      uuid: u2,
      parentUuid: a1,
      timestamp: at(3 * 60_000),
      message: { role: "user", content: "Make it skip the docs-only worktrees." },
    },
    {
      ...base,
      type: "assistant",
      uuid: a2,
      parentUuid: u2,
      timestamp: at(2 * 60_000),
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Done. The recipe now skips worktrees under docs/." }],
      },
    },
    { type: "last-prompt", sessionId, lastPrompt: "Make it skip the docs-only worktrees." },
  ];
  const file = path.join(dir, `${sessionId}.jsonl`);
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const when = new Date(updatedAt);
  utimesSync(file, when, when);
  return file;
}

/** What the app's own past-sessions reader makes of the paused conversation, if anything. */
async function pastSessionFor(
  page: Page,
  projectId: string,
  sessionId: string
): Promise<{ title: string; updatedAt: number } | null> {
  return page.evaluate(
    async ({ projectId, sessionId }) => {
      const listing = (await window.electron.help.listPastSessions(projectId, {
        listing: true,
      })) as { sessions: Array<{ sessionId: string; title: string; updatedAt: number }> };
      const row = listing.sessions.find((s) => s.sessionId === sessionId);
      return row ? { title: row.title, updatedAt: row.updatedAt } : null;
    },
    { projectId, sessionId }
  );
}

function expectedFiles(): string[] {
  return [
    ...THEMES.flatMap((theme) => THEMED_STATES.map((s) => `${s}--${theme}.png`)),
    ...DEFAULT_STATES.map((s) => `${s}--${DEFAULT_THEME}.png`),
  ].sort();
}

interface Fixture {
  repo: { dir: string; cleanup: () => void };
  env: Record<string, string>;
  userDataDir: string;
  ctx?: AppContext;
}

async function launch(fx: Fixture, fresh: boolean): Promise<Page> {
  fx.ctx = await launchApp({
    headed: false,
    userDataDir: fx.userDataDir,
    screenshotScale: SCALE,
    windowSize: WINDOW,
    env: fx.env,
    extraArgs: ["--disable-gpu", "--in-process-gpu", "--disable-breakpad", "--noerrdialogs"],
  });
  const { app } = fx.ctx;
  const page = fresh
    ? await openAndOnboardProject(app, fx.ctx.window, fx.repo.dir, PROJECT)
    : await waitForActiveProject(app, fx.ctx.window, path.basename(fx.repo.dir));
  await dismissBlockingPalette(page);
  await app.evaluate(({ BrowserWindow }, s) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(s.width, s.height);
  }, WINDOW);
  await settle(page, 1200);
  lastPage = page;
  return page;
}

async function relaunch(fx: Fixture): Promise<Page> {
  if (fx.ctx?.app) await closeApp(fx.ctx.app);
  fx.ctx = undefined;
  return launch(fx, false);
}

/** The lane's pause, as the panel first draws it once the peek resolves. */
async function openPaused(page: Page): Promise<void> {
  await ensureAssistantOpen(page);
  await expectInPanel(page, RESUME);
  await polish(page);
  await settle(page, 600);
}

test("capture the assistant's paused-session empty state", async () => {
  test.info().annotations.push({
    type: "conditional-skip",
    description: "DAINTREE_SHOT_ASSISTANT_PAUSED is required for the assistant paused capture",
  });
  test.skip(!ENABLED, "design capture harness — set DAINTREE_SHOT_ASSISTANT_PAUSED=1");
  if (!OUTPUT_DIR)
    throw new Error("DESIGN_CAPTURE_DIR must be set to a directory outside the repo");
  test.setTimeout(20 * 60_000);

  mkdirSync(OUTPUT_DIR, { recursive: true });
  const repoRoot = realpathSync(process.cwd());
  const outReal = realpathSync(OUTPUT_DIR);
  if (outReal === repoRoot || outReal.startsWith(repoRoot + path.sep)) {
    throw new Error(`DESIGN_CAPTURE_DIR must be outside the repo (${OUTPUT_DIR})`);
  }
  for (const file of readdirSync(OUTPUT_DIR)) {
    if (STATES.some((s) => file.startsWith(`${s}--`)))
      rmSync(path.join(OUTPUT_DIR, file), { force: true });
  }

  const failures: string[] = [];
  await capture(failures).catch((e) => failures.push(`run: ${String(e).split("\n")[0]}`));

  const expected = expectedFiles();
  const present = readdirSync(OUTPUT_DIR)
    .filter((f) => STATES.some((s) => f.startsWith(`${s}--`)))
    .sort();
  const missing = expected.filter((f) => !present.includes(f) && !skipped.has(f));
  console.log(
    `[assistant-paused] wrote ${present.length}/${expected.length} PNGs to ${OUTPUT_DIR}`
  );
  expect(failures, "state captures failed").toEqual([]);
  expect(missing, "files missing from the output directory").toEqual([]);
});

/**
 * Three launches on one userData: the first has no pause (idle-start); the
 * second loads a pause whose conversation has no transcript (paused-untitled);
 * the third has the transcript too, and takes every other state.
 */
async function capture(failures: string[]): Promise<void> {
  const repo = createRepo();
  const binDir = installFakeAgent(repo.dir, { identity: "claude", perPane: true });
  const fx: Fixture = {
    repo,
    env: fakeAgentEnv(binDir),
    userDataDir: mkdtempSync(path.join(tmpdir(), "apaushot-ud-")),
  };
  const theme = DEFAULT_THEME;
  try {
    let page = await launch(fx, true);
    // Real CLIs further down PATH can count as installed too, and with more than
    // one agent and no choice made the idle state is the agent chooser, not Start.
    await page.evaluate(() => window.electron.agentDefaults.set({ assistantAgentId: "claude" }));
    await applyTheme(page, theme);
    const project = await currentProject(page);
    const homeDir = fx.ctx!.homeDir;
    const sessionPath = claudeSessionPath(fx.userDataDir, project.path);
    const sessionId = randomUUID();
    const updatedAt = Date.now() - PAUSED_AGO_MS;

    await ensureAssistantOpen(page);
    await polish(page);
    await shoot(failures, "idle-start", theme, async () => {
      await expectInPanel(page, START);
      if ((await page.locator(ASSISTANT_PANEL).locator(RESUME).count()) > 0) {
        throw new Error("a fresh project already offers Resume");
      }
      await snapPanel(page, "idle-start", theme, START);
    });

    // Written while no app holds the file: main loads it once, at startup.
    await closeApp(fx.ctx!.app);
    fx.ctx = undefined;
    mkdirSync(sessionPath, { recursive: true });
    writePendingEntry(fx.userDataDir, project.id, {
      agentSessionId: sessionId,
      cwd: sessionPath,
      capturedAt: updatedAt,
    });

    page = await launch(fx, false);
    await applyTheme(page, theme);
    await shoot(failures, "paused-untitled", theme, async () => {
      await openPaused(page);
      const row = await pastSessionFor(page, project.id, sessionId);
      if (row) throw new Error(`the paused conversation has a past-session row: ${row.title}`);
      const panel = page.locator(ASSISTANT_PANEL);
      await panel.getByText("Paused conversation", { exact: true }).waitFor({ timeout: T_LONG });
      if ((await panel.getByText(KEPT_NOTE).count()) > 0)
        throw new Error("the untitled pause promises it stays in past sessions");
      await snapPanel(page, "paused-untitled", theme, RESUME);
    });

    // With no listing row the fresh start can't promise the conversation comes
    // back, so it asks; the dialog is a portal, so this frame is the window.
    await shoot(failures, "paused-untitled-confirm", theme, async () => {
      await openPaused(page);
      await page.locator(ASSISTANT_PANEL).locator(RESTART_PAUSED).first().click();
      const dialog = page.locator(DIALOG).filter({ hasText: "Start a new conversation?" }).last();
      await dialog.waitFor({ state: "visible", timeout: 5000 });
      await dialog.getByText("wasn't found in past sessions").waitFor({ timeout: 5000 });
      await parkPointer(page);
      await settle(page, 500);
      if (!(await dialog.isVisible())) throw new Error("dialog closed before the capture");
      await page.screenshot({
        path: outFile("paused-untitled-confirm", theme),
        type: "png",
        caret: "hide",
      });
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden", timeout: 5000 });
      // The cancelled start must leave the pause in place for the states after it.
      await expectInPanel(page, RESUME);
    });

    const transcript = writeTranscript(homeDir, sessionPath, sessionId, updatedAt);
    page = await relaunch(fx);
    console.log(`[assistant-paused] transcript ${transcript}`);
    await applyTheme(page, theme);
    await openPaused(page);
    const row = await pastSessionFor(page, project.id, sessionId);
    if (!row) throw new Error("the app's past-sessions reader never found the transcript");
    console.log(
      `[assistant-paused] past session "${row.title}", updated ${Math.round(
        (Date.now() - row.updatedAt) / 60_000
      )} min ago`
    );

    await shoot(failures, "paused", theme, async () => {
      await openPaused(page);
      await expectNamedPause(page);
      await snapPanel(page, "paused", theme, RESUME);
    });

    // Keyboard focus on the fresh-start choice: a Tab from Resume, so Chromium
    // draws the ring it shows a keyboard user rather than a scripted focus.
    await shoot(failures, "paused-focus", theme, async () => {
      await openPaused(page);
      const panel = page.locator(ASSISTANT_PANEL);
      await panel.locator(RESUME).first().focus();
      await page.keyboard.press("Tab");
      await expect
        .poll(
          () =>
            page.evaluate((sel) => document.activeElement?.matches(sel) ?? false, RESTART_PAUSED),
          { timeout: 5000, message: "Tab from Resume never reached the fresh-start choice" }
        )
        .toBe(true);
      await parkPointer(page);
      await settle(page, 500);
      await expectInPanel(page, RESUME);
      const ringed = await page.evaluate(
        (sel) => document.activeElement?.matches(`${sel}:focus-visible`) ?? false,
        RESTART_PAUSED
      );
      if (!ringed)
        throw new Error("the fresh-start choice lost its keyboard focus before the capture");
      const outline = await panel
        .locator(RESTART_PAUSED)
        .first()
        .evaluate((el) => getComputedStyle(el).outlineStyle);
      if (outline === "none") throw new Error("the focused fresh-start choice draws no ring");
      await panel.screenshot({
        path: outFile("paused-focus", theme),
        type: "png",
        caret: "hide",
        animations: "disabled",
      });
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    });

    await shoot(failures, "paused-narrow", theme, async () => {
      await openPaused(page);
      const handle = page.locator(ASSISTANT_PANEL).locator(RESIZE).first();
      if ((await handle.count()) === 0) throw new Error("the panel has no resize handle");
      const before = (await page.locator(ASSISTANT_PANEL).boundingBox())?.width ?? 0;
      try {
        await handle.focus();
        await page.keyboard.press("Home");
        const min = Number(await handle.getAttribute("aria-valuemin"));
        await expect
          .poll(async () => Number(await handle.getAttribute("aria-valuenow")), {
            timeout: 5000,
            message: "the panel never reached its minimum width",
          })
          .toBe(min);
        await settle(page, 400);
        const after = (await page.locator(ASSISTANT_PANEL).boundingBox())?.width ?? 0;
        console.log(`[assistant-paused] panel ${Math.round(before)}px -> ${Math.round(after)}px`);
        if (!(after < before)) throw new Error(`the panel never narrowed (${before} -> ${after})`);
        await snapPanel(page, "paused-narrow", theme, RESUME);
      } finally {
        // Back to the default width (Enter resets) for anything captured after.
        await handle.focus();
        await page.keyboard.press("Enter");
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await settle(page, 300);
      }
    });

    for (const other of THEMES.filter((t) => t !== DEFAULT_THEME)) {
      await shoot(failures, "paused", other, async () => {
        await applyTheme(page, other);
        await openPaused(page);
        await expectNamedPause(page);
        await snapPanel(page, "paused", other, RESUME);
      });
    }
  } finally {
    if (fx.ctx?.app) await closeApp(fx.ctx.app).catch(() => {});
    repo.cleanup();
    rmSync(fx.userDataDir, { recursive: true, force: true });
  }
}
