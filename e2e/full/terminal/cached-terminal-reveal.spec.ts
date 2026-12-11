import { test, expect, type Locator, type Page } from "@playwright/test";
import type { Terminal } from "@xterm/xterm";
import { launchApp, closeApp, type AppContext } from "../../helpers/launch";
import { createFixtureRepo, type FixtureRepo } from "../../helpers/fixtures";
import { openAndOnboardProject } from "../../helpers/project";
import { addAndSwitchToProject, spawnTerminalAndVerify } from "../../helpers/workflows";
import { dispatchAction } from "../../helpers/actions";
import {
  RevealFixture,
  currentProjectId,
  frozenViewProjectIds,
  switchToProject,
  waitForFrozen,
} from "../../helpers/revealOracle";
import { T_LONG, T_MEDIUM, T_SHORT } from "../../helpers/timeouts";

/**
 * A terminal whose project went unshown, had its output skipped by the
 * pty-host and was repainted from the host snapshot on reveal (#17144) must end
 * up indistinguishable from one fed every byte continuously (#18361): every
 * cell of the screen and of the scrollback, cursor, active buffer, scroll
 * region, the modes that change later input and output, the parser's state,
 * and where typing lands afterwards. The oracle and the fixture are in
 * `e2e/helpers/revealOracle.ts`.
 *
 * Plain terminals' output is skipped for every cached view of a project no
 * window shows (#18365), and so is a live agent's (#18369), so the subjects
 * below are a plain terminal in a frozen view under the Efficiency profile, one
 * in a cached view that is never frozen, under Balanced, and an agent in a
 * cached view under Balanced (a view with a working agent is never frozen).
 * The agent is the same fixture run as `node claude.cjs`, which the process
 * detector promotes to Claude. Each subject runs in an app of its own, launched
 * under its profile. Each entry in `SUBJECTS` says how its pane is identified,
 * what state hiding it must reach, and whether its hidden output is skipped and
 * repainted or keeps being delivered.
 *
 * Every checkpoint compares against the oracle at a quiet point: after a
 * reveal, once the repaint has run and before any live output could redraw
 * over a bad repaint, and after the live output that follows. A visible
 * baseline comes first in each scenario, so a harness fault shows up there
 * rather than as a repaint bug.
 *
 * Today's snapshot cannot carry three states, so no checkpoint sits on them:
 * an open DEC 2026 frame (the serializer drops it, so frames that straddle a
 * boundary are compared only once closed: the final state, not whether the
 * open frame survived), the cursor while a non-default scroll region is set
 * (DECSTBM at the end of the payload homes it; that checkpoint is taken with
 * the cursor at home), and SGR mouse encoding (never enabled here; the
 * comparison still reads it).
 *
 * Under Playwright a cached view's renderer is never really frozen (focus
 * emulation turns the CDP freeze into a no-op), but main's freeze bookkeeping
 * is real, so the skip, the notice and the repaint are the production ones.
 *
 * Run (macOS or Linux; ConPTY re-renders output, so Windows is skipped):
 *   npm run build:e2e
 *   npx playwright test --project=full-terminal e2e/full/terminal/cached-terminal-reveal.spec.ts
 */

const ESC = "\x1b";
/** What an Ink line break reaches the terminal as once the PTY's ONLCR has run. */
const CRLF = "\r\n";
const CSI = `${ESC}[`;
const BSU = `${CSI}?2026h`;
const ESU = `${CSI}?2026l`;
const cup = (row: number, col: number): string => `${CSI}${row};${col}H`;
const sgr = (...params: number[]): string => `${CSI}${params.join(";")}m`;
/** Ink's `eraseLines`: clear the previous frame bottom-up, leaving the cursor at its top. */
const eraseLines = (count: number): string =>
  Array.from({ length: count }, (_, i) => `${CSI}2K${i < count - 1 ? `${CSI}1A` : ""}`).join("") +
  `${CSI}G`;
/** Half an SGR sequence: the parser is left inside the CSI until `31m`/`32m` completes it. */
const SPLIT_CSI_HEAD = `${CSI}3`;
const PARSER_GROUND_STATE = 0;
const CSI_PARAM_STATE = 4;

interface Geometry {
  cols: number;
  rows: number;
}

/** What a scenario is run against. */
interface RevealSubject {
  name: string;
  /** The resource profile its app runs under. Only Efficiency freezes cached views. */
  profile: "efficiency" | "balanced";
  /** Once the fixture runs: check the pane is what this subject claims to be. */
  verify(panelId: string): Promise<void>;
  /** Once another project is shown: wait until the state this subject is about holds. */
  awaitHidden(): Promise<void>;
  /**
   * `skipped`: the host drops hidden output and the pane repaints on reveal.
   * `delivered`: hidden output keeps reaching the pane, and no repaint is owed.
   */
  delivery: "skipped" | "delivered";
  /** The script name node runs the fixture as, when it isn't the default. */
  programName?: string;
}

const SUBJECTS: RevealSubject[] = [
  {
    name: "plain terminal, frozen view",
    profile: "efficiency",
    verify: (panelId) => expectPlainTerminal(panelId),
    awaitHidden: () => waitForFrozen(ctx.app, subjectProjectId),
    delivery: "skipped",
  },
  {
    name: "plain terminal, cached view",
    profile: "balanced",
    verify: (panelId) => expectPlainTerminal(panelId),
    awaitHidden: () => waitForCachedNotFrozen(),
    delivery: "skipped",
  },
  {
    name: "agent terminal, cached view",
    profile: "balanced",
    verify: (panelId) => expectDetectedAgent(panelId, "claude"),
    awaitHidden: () => waitForCachedNotFrozen(),
    delivery: "skipped",
    programName: "claude",
  },
];

let ctx: AppContext;
let subjectRepo: FixtureRepo;
let otherRepo: FixtureRepo;
let subjectPage: Page;
let otherPage: Page;
let subjectProjectId: string;
let otherProjectId: string;

function startGeometry(fixture: RevealFixture): Geometry {
  const start = fixture.events().find((event) => event.t === "start");
  if (!start || start.t !== "start") throw new Error("fixture has no start geometry");
  return { cols: start.cols, rows: start.rows };
}

async function activeProjectId(): Promise<string | null> {
  return ctx.app.evaluate(() => {
    const pvm = (
      (globalThis as Record<string, unknown>).__daintreeGetPvm as
        | (() => { getActiveProjectId?: () => string | null } | null)
        | undefined
    )?.();
    return pvm?.getActiveProjectId?.() ?? null;
  });
}

async function openSubjectTerminal(): Promise<{ panel: Locator; panelId: string }> {
  // A scenario that failed while hidden leaves the other project on screen.
  if ((await activeProjectId()) !== subjectProjectId) {
    await switchToProject(ctx.app, otherPage, subjectProjectId);
  }
  const panel = await spawnTerminalAndVerify(subjectPage);
  const panelId = (await panel.getAttribute("data-panel-id")) ?? "";
  expect(panelId, "new terminal has a panel id").not.toBe("");
  return { panel, panelId };
}

async function closeSubjectTerminal(fixture: RevealFixture | null, panelId: string): Promise<void> {
  if (fixture) {
    await fixture.dispose();
    await fixture.quit();
  }
  await dispatchAction(subjectPage, "terminal.kill", { terminalId: panelId }, { confirmed: true });
}

function readTerminalInfo(
  panelId: string
): Promise<{ detectedAgentId?: string; launchAgentId?: string } | null> {
  return subjectPage.evaluate(async (id) => {
    const api = (
      window as unknown as {
        electron?: {
          terminal?: {
            getInfo?: (
              terminalId: string
            ) => Promise<{ detectedAgentId?: string; launchAgentId?: string } | null>;
          };
        };
      }
    ).electron?.terminal;
    return (await api?.getInfo?.(id)) ?? null;
  }, panelId);
}

/** The subject must be a plain terminal, which no detection has promoted. */
async function expectPlainTerminal(panelId: string): Promise<void> {
  const info = await readTerminalInfo(panelId);
  expect(info, "subject terminal info").not.toBeNull();
  expect(info?.detectedAgentId, "subject is not detected as an agent").toBeUndefined();
  expect(info?.launchAgentId, "subject was not launched as an agent").toBeUndefined();
}

/**
 * The host must hold the subject as a live agent before it is hidden, or its
 * output would be skipped as a plain terminal's and the agent path go untested.
 */
async function expectDetectedAgent(panelId: string, agentId: string): Promise<void> {
  await expect
    .poll(async () => (await readTerminalInfo(panelId))?.detectedAgentId, {
      timeout: T_LONG,
      intervals: [250, 500],
      message: `subject is detected as ${agentId}`,
    })
    .toBe(agentId);
}

/**
 * The subject's view is cached and was never frozen. `project.switch` tells the
 * host before it resolves, so its routing already has the project unshown.
 */
async function waitForCachedNotFrozen(): Promise<void> {
  await expect
    .poll(
      () =>
        subjectPage.evaluate(
          () =>
            (
              window as unknown as { electron?: { app?: { isViewCached?: () => boolean } } }
            ).electron?.app?.isViewCached?.() ?? false
        ),
      { timeout: T_LONG, message: "subject view is cached" }
    )
    .toBe(true);
  expect(await frozenViewProjectIds(ctx.app), "subject view is not frozen").not.toContain(
    subjectProjectId
  );
}

/** Show the other project, so no window shows the subject's. */
async function hideSubject(subject: RevealSubject): Promise<void> {
  await switchToProject(ctx.app, subjectPage, otherProjectId);
  await subject.awaitHidden();
}

/** Show the subject's project again and wait until its view has handled the activation. */
async function revealSubject(): Promise<void> {
  await switchToProject(ctx.app, otherPage, subjectProjectId);
  await expect
    .poll(
      () =>
        subjectPage.evaluate(
          () =>
            (
              window as unknown as { electron?: { app?: { isViewCached?: () => boolean } } }
            ).electron?.app?.isViewCached?.() ?? true
        ),
      { timeout: T_LONG, message: "subject view handled its activation" }
    )
    .toBe(false);
}

/**
 * Write while the subject is hidden and wait until the host has read it. A
 * skipping subject must not have received the bytes; a delivering one must
 * have parsed them.
 */
async function writeHidden(
  subject: RevealSubject,
  fixture: RevealFixture,
  data: string,
  options: { tail?: string; absent?: string } = {}
): Promise<{ seq: number; pendingEscapeTail?: string }> {
  const written = await fixture.writeThroughHost(data, { tail: options.tail });
  if (subject.delivery === "skipped") {
    if (options.absent !== undefined) {
      expect(
        await fixture.subjectBufferText(),
        "hidden output never reached the cached xterm"
      ).not.toContain(options.absent);
    }
  } else if (options.tail === undefined) {
    await fixture.waitForSubjectSeq(written.seq);
  } else {
    // A tail leaves the parser mid-sequence, and it carries no marker to wait on.
    await expect
      .poll(() => fixture.subjectParserState(), {
        timeout: T_MEDIUM,
        message: "delivered tail parsed",
      })
      .not.toBe(PARSER_GROUND_STATE);
  }
  return written;
}

/**
 * Whether the pane holds a hidden-view-skip notice owing it a repaint: the host
 * skipped what was written while hidden and said so. Without this, a scenario
 * whose output was quietly delivered instead would pass without testing the
 * path.
 */
async function repaintOwed(fixture: RevealFixture): Promise<boolean> {
  try {
    await expect
      .poll(async () => (await fixture.repaintState())?.pending ?? false, { timeout: T_MEDIUM })
      .toBe(true);
    return (await fixture.skipNotices()) > 0;
  } catch {
    return false;
  }
}

/** Before a reveal: the pane is owed a repaint exactly when its subject skips. */
async function expectRevealPath(subject: RevealSubject, fixture: RevealFixture): Promise<void> {
  if (subject.delivery === "skipped") {
    expect(
      await repaintOwed(fixture),
      "a hidden-view-skip notice marked the pane for repaint"
    ).toBe(true);
  } else {
    expect((await fixture.repaintState())?.pending, "no repaint is owed").toBe(false);
  }
}

/**
 * Reveal, let the repaint run, and compare before anything live is written.
 * The comparison runs before the coverage assertion, so a gap that was never
 * repainted fails on the cells it left wrong rather than on the bookkeeping.
 */
async function revealAndCompare(
  subject: RevealSubject,
  fixture: RevealFixture,
  checkpoint: string
): Promise<void> {
  const skipped = subject.delivery === "skipped";
  const pathHeld = skipped
    ? await repaintOwed(fixture)
    : (await fixture.repaintState())?.pending === false;
  await revealSubject();
  await fixture.waitForRepaintIdle();
  await fixture.expectMatchesOracle(checkpoint);
  expect(
    pathHeld,
    skipped
      ? `${checkpoint}: a hidden-view-skip notice marked the pane for repaint`
      : `${checkpoint}: no repaint was owed`
  ).toBe(true);
}

/**
 * Count the snapshot restores written into the subject from now on: each
 * replay leads with the parser-ground CAN and carries a completion callback.
 * A screen-first repaint writes one; falling back to a full history restore
 * writes a second.
 */
async function countRestoreWrites(panelId: string): Promise<() => Promise<number>> {
  await subjectPage.evaluate((id) => {
    const w = window as unknown as {
      __daintreeGetTerminalForE2E?: (panelId: string) => Terminal | null;
      __daintreeRestoreWrites?: Record<string, number>;
    };
    const terminal = w.__daintreeGetTerminalForE2E?.(id);
    if (!terminal) throw new Error(`no xterm for ${id}`);
    const counts = (w.__daintreeRestoreWrites ??= {});
    counts[id] = 0;
    const original = terminal.write.bind(terminal);
    terminal.write = (data: string | Uint8Array, callback?: () => void): void => {
      if (
        typeof callback === "function" &&
        typeof data === "string" &&
        data.charCodeAt(0) === 0x18
      ) {
        counts[id] = (counts[id] ?? 0) + 1;
      }
      original(data, callback);
    };
  }, panelId);
  return () =>
    subjectPage.evaluate((id) => {
      const w = window as unknown as {
        __daintreeGetTerminalForE2E?: (panelId: string) => Terminal | null;
        __daintreeRestoreWrites?: Record<string, number>;
      };
      const count = w.__daintreeRestoreWrites?.[id] ?? 0;
      delete w.__daintreeRestoreWrites?.[id];
      const terminal = w.__daintreeGetTerminalForE2E?.(id);
      // The wrapper is an own property; deleting it restores the prototype's.
      if (terminal) Reflect.deleteProperty(terminal, "write");
      return count;
    }, panelId);
}

/** The text a copy of the subject's oldest rows would put on the clipboard. */
function copyOldestRows(panelId: string, count: number): Promise<string> {
  return subjectPage.evaluate(
    ({ id, count }) => {
      const terminal = (
        window as unknown as { __daintreeGetTerminalForE2E?: (panelId: string) => Terminal | null }
      ).__daintreeGetTerminalForE2E?.(id);
      if (!terminal) throw new Error(`no xterm for ${id}`);
      terminal.selectLines(0, count - 1);
      const text = terminal.getSelection();
      terminal.clearSelection();
      return text;
    },
    { id: panelId, count }
  );
}

/** Write while visible, wait for the subject to parse it, compare. */
async function writeVisibleAndCompare(
  fixture: RevealFixture,
  data: string,
  checkpoint: string
): Promise<void> {
  const seq = await fixture.write(data);
  await fixture.waitForSubjectSeq(seq);
  await fixture.expectMatchesOracle(checkpoint);
}

/**
 * Type a nonce with real keystrokes, prove the program received exactly it,
 * and compare where its echo painted.
 */
async function typeNonceAndCompare(
  fixture: RevealFixture,
  panel: Locator,
  nonce: string
): Promise<void> {
  await fixture.setEcho(true);
  const input = panel.locator(".xterm-helper-textarea");
  await expect
    .poll(
      async () => {
        await input.focus().catch(() => undefined);
        return input.evaluate((el) => el === document.activeElement).catch(() => false);
      },
      { timeout: T_SHORT, message: "subject xterm holds keyboard focus" }
    )
    .toBe(true);
  await subjectPage.keyboard.type(nonce, { delay: 15 });
  await expect
    .poll(() => fixture.stdin(), { timeout: T_MEDIUM, message: "program received the nonce" })
    .toContain(nonce);
  await expect
    .poll(() => fixture.output().toString("latin1"), {
      timeout: T_MEDIUM,
      message: "program echoed the nonce",
    })
    .toContain(nonce);
  await writeVisibleAndCompare(fixture, "", "typed nonce echo");
}

interface WindowState {
  width: number;
  height: number;
  minWidth: number;
  minHeight: number;
  maximized: boolean;
  fullScreen: boolean;
}

async function readWindowState(): Promise<WindowState> {
  return ctx.app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed());
    if (!win) throw new Error("no window");
    const [width, height] = win.getSize();
    const [minWidth, minHeight] = win.getMinimumSize();
    return {
      width,
      height,
      minWidth,
      minHeight,
      maximized: win.isMaximized(),
      fullScreen: win.isFullScreen(),
    };
  });
}

/**
 * Resize the window and wait until it has taken the size. A maximized or
 * fullscreen window ignores `setSize`, and leaving either state is
 * asynchronous, so the request is repeated until it sticks.
 */
async function setWindowSize(size: { width: number; height: number }): Promise<void> {
  await expect
    .poll(
      () =>
        ctx.app.evaluate(({ BrowserWindow }, target) => {
          const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed());
          if (!win) throw new Error("no window");
          if (win.isFullScreen()) win.setFullScreen(false);
          else if (win.isMaximized()) win.unmaximize();
          else win.setSize(target.width, target.height);
          return win.getSize();
        }, size),
      { timeout: T_MEDIUM, message: `window took ${size.width}x${size.height}` }
    )
    .toEqual([size.width, size.height]);
}

async function restoreWindowState(state: WindowState): Promise<void> {
  await setWindowSize(state);
  if (!state.maximized && !state.fullScreen) return;
  await ctx.app.evaluate(({ BrowserWindow }, target) => {
    const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed());
    if (target.fullScreen) win?.setFullScreen(true);
    else win?.maximize();
  }, state);
}

/**
 * After a reveal that follows a resize while cached: wait until the PTY has
 * taken a grid other than `previous` (the fixture records it, quiet) and the
 * subject shows that same grid.
 */
async function waitForNewGrid(fixture: RevealFixture, previous: Geometry): Promise<Geometry> {
  const reached: { grid?: Geometry } = {};
  let seen: string | null = null;
  await expect
    .poll(
      async () => {
        // One read of the resize log per poll, so the grid and its position
        // in the log belong together.
        const resizes = fixture.resizes();
        const last = resizes.at(-1);
        const now = await fixture.subjectGeometry();
        if (
          !last ||
          !now ||
          last.cols === previous.cols ||
          last.cols !== now.cols ||
          last.rows !== now.rows
        ) {
          seen = null;
          return false;
        }
        // The layout can pass through a grid on its way to the final one, and
        // the pane and its PTY agree on that one too: only a grid that holds,
        // with no resize in between, is the one the reveal settles at.
        const key = `${last.cols}x${last.rows}:${resizes.length}`;
        const held = key === seen;
        seen = key;
        reached.grid = { cols: last.cols, rows: last.rows };
        return held;
      },
      {
        timeout: T_LONG,
        intervals: [250],
        message: "subject and its PTY reached the new grid and held it",
      }
    )
    .toBe(true);
  if (!reached.grid) throw new Error("no new grid recorded");
  return reached.grid;
}

function numberedLine(n: number, cols: number): string {
  // Every seventh line wraps, so scrollback carries wrapped rows too.
  const fill = n % 7 === 0 ? "=".repeat(cols + (n % 13)) : "·".repeat(n % 41);
  return `${sgr(31 + (n % 7))}line ${String(n).padStart(4, "0")}${sgr(0)} ${fill} end\r\n`;
}

function numberedLines(from: number, count: number, cols: number): string {
  return Array.from({ length: count }, (_, i) => numberedLine(from + i, cols)).join("");
}

/** One Ink-style frame of a composer: a box, the input row and a status row. */
function composerFrame(text: string, status: string, cols: number): string[] {
  const width = Math.max(20, Math.min(cols - 2, 72));
  const inner = width - 2;
  const pad = (value: string, width = inner): string => value.slice(0, width).padEnd(width, " ");
  return [
    `${sgr(38, 5, 244)}╭${"─".repeat(inner)}╮${sgr(0)}`,
    `${sgr(38, 5, 244)}│${sgr(0)}${sgr(1)}> ${sgr(22)}${pad(text, inner - 2)}${sgr(38, 5, 244)}│${sgr(0)}`,
    `${sgr(38, 5, 244)}╰${"─".repeat(inner)}╯${sgr(0)}`,
    `${sgr(2)}${pad(status)}${sgr(22)}  ${sgr(38, 2, 215, 119, 87)}●${sgr(0)} 日本語`,
  ];
}

/** Ink's redraw: one synchronized write that erases the last frame and draws the next. */
function inkRedraw(previousLines: number, lines: string[]): string {
  return `${BSU}${eraseLines(previousLines)}${lines.join(CRLF)}${ESU}`;
}

/** A full-screen alternate-screen layout addressed by absolute position. */
function dashboard(label: string, geometry: Geometry, tick: number): string {
  const { cols, rows } = geometry;
  const far = Math.max(2, Math.floor(cols * 0.75));
  const parts = [`${sgr(0)}${CSI}2J`, cup(1, 1), `${sgr(7)} ${label} `.padEnd(24, " "), sgr(0)];
  for (let row = 3; row < Math.min(rows - 1, 14); row++) {
    parts.push(cup(row, 2), `${sgr(38, 5, 16 + ((row * 7 + tick) % 200))}row ${row} tick ${tick}`);
    parts.push(cup(row, far), `${sgr(48, 2, 30, 30 + row * 8, 90)}◆${tick % 10}${sgr(0)}`);
  }
  parts.push(cup(rows, 1), `${sgr(4, 3)}status ${label} ${tick}${sgr(0)}`, `${CSI}K`);
  return parts.join("");
}

test.describe("cached terminal reveal", () => {
  for (const subject of SUBJECTS) {
    test.describe(subject.name, () => {
      test.beforeAll(async () => {
        if (process.platform === "win32") {
          const reason =
            "ConPTY re-renders output, so a fixture's bytes are not the stream the pane receives";
          test.info().annotations.push({ type: "platform-skip", description: reason });
          test.skip(true, reason);
        }
        subjectRepo = createFixtureRepo({ name: "reveal-subject" });
        otherRepo = createFixtureRepo({ name: "reveal-other" });
        ctx = await launchApp({ env: { DAINTREE_E2E_FAULT_MODE: "1" } });
        subjectPage = await openAndOnboardProject(
          ctx.app,
          ctx.window,
          subjectRepo.dir,
          "reveal-subject"
        );
        subjectProjectId = await currentProjectId(subjectPage);
        otherPage = await addAndSwitchToProject(
          ctx.app,
          subjectPage,
          otherRepo.dir,
          "reveal-other"
        );
        otherProjectId = await currentProjectId(otherPage);
        expect(otherProjectId).not.toBe(subjectProjectId);
        // Forced either way, so a machine on battery can't pick the profile.
        await ctx.app.evaluate((_electron, profile) => {
          const force = (globalThis as Record<string, unknown>).__daintreeForceResourceProfile as
            | ((profile: string) => void)
            | undefined;
          if (!force) throw new Error("launch with DAINTREE_E2E_FAULT_MODE=1");
          force(profile);
        }, subject.profile);
        await switchToProject(ctx.app, otherPage, subjectProjectId);
      });

      test.afterAll(async () => {
        if (ctx?.app) await closeApp(ctx.app);
        subjectRepo?.cleanup();
        otherRepo?.cleanup();
      });

      test(`${subject.name}: a long scrolling stream repaints with its scrollback`, async () => {
        const { panel, panelId } = await openSubjectTerminal();
        let fixture: RevealFixture | null = null;
        try {
          fixture = await RevealFixture.launch(subjectPage, panelId, {
            programName: subject.programName,
          });
          await subject.verify(panelId);
          const { cols } = startGeometry(fixture);

          await writeVisibleAndCompare(fixture, numberedLines(1, 40, cols), "visible baseline");

          const noticesBefore = await fixture.skipNotices();
          await hideSubject(subject);
          let next = 41;
          for (let batch = 0; batch < 6; batch++) {
            await writeHidden(subject, fixture, numberedLines(next, 60, cols), {
              absent: `line ${String(next).padStart(4, "0")}`,
            });
            next += 60;
          }
          await revealAndCompare(subject, fixture, "after reveal");
          expect(await fixture.skipNotices(), "one notice for one run of skips").toBe(
            noticesBefore + (subject.delivery === "skipped" ? 1 : 0)
          );

          await writeVisibleAndCompare(fixture, numberedLines(next, 5, cols), "live after reveal");
          await typeNonceAndCompare(fixture, panel, "nonce7q2x");
        } finally {
          await closeSubjectTerminal(fixture, panelId);
        }
      });

      // Only a skipped pane repaints its screen first.
      if (subject.delivery === "skipped") {
        test(`${subject.name}: history fills in behind the screen while the pane stays live`, async () => {
          const { panel, panelId } = await openSubjectTerminal();
          let fixture: RevealFixture | null = null;
          let restoreWrites: (() => Promise<number>) | null = null;
          try {
            fixture = await RevealFixture.launch(subjectPage, panelId, {
              programName: subject.programName,
            });
            await subject.verify(panelId);
            const { cols } = startGeometry(fixture);

            await writeVisibleAndCompare(fixture, numberedLines(1, 40, cols), "visible baseline");
            await hideSubject(subject);
            let next = 41;
            for (let batch = 0; batch < 10; batch++) {
              await writeHidden(subject, fixture, numberedLines(next, 60, cols), {
                absent: `line ${String(next).padStart(4, "0")}`,
              });
              next += 60;
            }
            await expectRevealPath(subject, fixture);
            restoreWrites = await countRestoreWrites(panelId);
            await revealSubject();

            // Output and typing straight after the reveal, while the history may
            // still be filling in behind the screen: neither waits for it.
            const live = await fixture.write(numberedLines(next, 5, cols));
            next += 5;
            await fixture.waitForSubjectSeq(live);
            await fixture.setEcho(true);
            await panel.locator(".xterm-helper-textarea").focus();
            await subjectPage.keyboard.type("nonce9b1d", { delay: 15 });
            await expect
              .poll(() => fixture!.stdin(), {
                timeout: T_MEDIUM,
                message: "program received the nonce",
              })
              .toContain("nonce9b1d");

            await expect
              .poll(() => fixture!.output().toString("latin1"), {
                timeout: T_MEDIUM,
                message: "program echoed the nonce",
              })
              .toContain("nonce9b1d");

            await fixture.waitForRepaintIdle();
            // A marker behind the echo, so the comparison sees the echo painted.
            await writeVisibleAndCompare(fixture, "", "history filled in behind live output");
            const writes = await restoreWrites();
            restoreWrites = null;
            expect(
              writes,
              "the screen was restored once and its history filled in, not restored"
            ).toBe(1);
            // Two rows, in case the ring left the oldest one mid-way through a wrapped line.
            expect(await copyOldestRows(panelId, 2), "the oldest rows copy as text").toMatch(
              /line \d{4} | end/
            );

            await writeVisibleAndCompare(
              fixture,
              numberedLines(next, 5, cols),
              "live after the fill"
            );
          } finally {
            await restoreWrites?.().catch(() => undefined);
            await closeSubjectTerminal(fixture, panelId);
          }
        });
      }

      test(`${subject.name}: an Ink-style composer and an alternate-screen TUI repaint exactly`, async () => {
        const { panel, panelId } = await openSubjectTerminal();
        let fixture: RevealFixture | null = null;
        try {
          fixture = await RevealFixture.launch(subjectPage, panelId, {
            programName: subject.programName,
          });
          await subject.verify(panelId);
          const geometry = startGeometry(fixture);
          const { cols } = geometry;

          // The modes an agent TUI runs with, then Ink's static transcript and composer.
          const modes = `${CSI}?2004h${CSI}?1004h${CSI}?1h${ESC}=${CSI}?1002h${CSI}?25l`;
          let frame = composerFrame("", "ready", cols);
          await writeVisibleAndCompare(
            fixture,
            modes + numberedLines(1, 12, cols) + frame.join(CRLF),
            "visible composer"
          );

          // A frame opened while shown and left inside an SGR sequence, so both
          // the DEC 2026 block and the CSI straddle the skip boundary.
          await fixture.write(`${BSU}${eraseLines(frame.length)}${SPLIT_CSI_HEAD}`, {
            marker: false,
          });
          await expect
            .poll(() => fixture!.subjectParserState(), {
              timeout: T_MEDIUM,
              message: "subject parsed the CSI head while shown",
            })
            .toBe(CSI_PARAM_STATE);

          await hideSubject(subject);
          frame = composerFrame("hidden-1 draft", "thinking", cols);
          await writeHidden(subject, fixture, `1m${frame.join(CRLF)}${sgr(0)}${ESU}`, {
            absent: "hidden-1 draft",
          });
          for (let i = 2; i <= 6; i++) {
            const next = composerFrame(`hidden-${i} ${"word ".repeat(i)}`, `step ${i}`, cols);
            // Ink prints a finished message above the live frame, as <Static> does.
            const staticLine = `${sgr(36)}● finished step ${i}${sgr(0)}`;
            await writeHidden(
              subject,
              fixture,
              `${BSU}${eraseLines(frame.length)}${staticLine}${CRLF}${next.join(CRLF)}${ESU}`
            );
            frame = next;
          }
          // Left inside a CSI at the reveal: the snapshot must carry the parser's tail.
          const split = await writeHidden(subject, fixture, inkRedraw(frame.length, frame), {
            tail: SPLIT_CSI_HEAD,
          });
          expect(split.pendingEscapeTail, "the host's parser holds the split CSI").toBe(
            SPLIT_CSI_HEAD
          );
          await revealAndCompare(subject, fixture, "reveal inside a CSI");
          await writeVisibleAndCompare(fixture, `2m ✓${sgr(0)}`, "CSI completed after reveal");

          // A frame still open at the reveal is closed live, then compared.
          await hideSubject(subject);
          const opened = composerFrame("hidden-open frame", "streaming", cols);
          await writeHidden(
            subject,
            fixture,
            `${BSU}${eraseLines(frame.length)}${opened.join(CRLF)}`
          );
          await expectRevealPath(subject, fixture);
          await revealSubject();
          await fixture.waitForRepaintIdle();
          await writeVisibleAndCompare(
            fixture,
            `${sgr(33)} …${sgr(0)}${ESU}`,
            "frame closed after reveal"
          );

          // Alternate screen: absolute positioning, colour, wide cells past mid-width.
          await writeVisibleAndCompare(
            fixture,
            `${CSI}?1049h${dashboard("visible", geometry, 0)}`,
            "visible alternate screen"
          );
          await hideSubject(subject);
          for (let tick = 1; tick <= 4; tick++) {
            await writeHidden(subject, fixture, dashboard("hidden", geometry, tick), {
              absent: tick === 1 ? "row 3 tick 1" : undefined,
            });
          }
          // A scroll region scrolled inside, then the cursor homed: today's
          // snapshot ends with DECSTBM, which homes the cursor.
          const region = `${CSI}3;${Math.max(4, geometry.rows - 2)}r${cup(3, 1)}${CSI}2S${cup(1, 1)}`;
          await writeHidden(subject, fixture, region);
          await revealAndCompare(subject, fixture, "alternate screen with a scroll region");
          await writeVisibleAndCompare(
            fixture,
            `${CSI}r${CSI}?1049l${CSI}?25h`,
            "normal screen restored after the alternate one"
          );

          await typeNonceAndCompare(fixture, panel, "nonce4k8m");
        } finally {
          await closeSubjectTerminal(fixture, panelId);
        }
      });

      test(`${subject.name}: a resize while cached repaints at the new geometry`, async () => {
        const { panelId } = await openSubjectTerminal();
        let fixture: RevealFixture | null = null;
        const original = await readWindowState();
        try {
          expect(original.width, "window has a size to shrink from").toBeGreaterThan(600);
          fixture = await RevealFixture.launch(subjectPage, panelId, {
            programName: subject.programName,
          });
          await subject.verify(panelId);
          const before = startGeometry(fixture);

          await writeVisibleAndCompare(
            fixture,
            numberedLines(1, 30, before.cols),
            "visible baseline"
          );
          await hideSubject(subject);
          // Past a screenful, so scrollback and wrapped rows both cross the
          // resize: content that fits the screen survives a repaint at the wrong
          // grid, because the reflow back to the pane's grid rejoins it.
          for (let next = 31; next < 211; next += 60) {
            await writeHidden(subject, fixture, numberedLines(next, 60, before.cols), {
              absent: `line ${String(next).padStart(4, "0")}`,
            });
          }

          // A short runner screen leaves the window near its minimum height;
          // a narrower window is what changes the grid's columns.
          const shrunkWindow = {
            width: Math.max(original.minWidth, original.width - 260),
            height: Math.max(original.minHeight, original.height - 140),
          };
          expect(shrunkWindow.width, "window can get narrower").toBeLessThan(original.width);
          await setWindowSize(shrunkWindow);
          await expectRevealPath(subject, fixture);
          await revealSubject();
          const shrunk = await waitForNewGrid(fixture, before);
          await fixture.waitForRepaintIdle();
          await fixture.expectMatchesOracle("reveal at the new geometry");
          await writeVisibleAndCompare(
            fixture,
            numberedLines(211, 6, shrunk.cols),
            "live at the new geometry"
          );

          // A full-screen TUI: the alternate screen is cut or padded by a resize,
          // never reflowed, so a repaint at the wrong grid stays wrong.
          await writeVisibleAndCompare(
            fixture,
            `${CSI}?1049h${dashboard("visible", shrunk, 0)}`,
            "visible alternate screen at the new geometry"
          );
          await hideSubject(subject);
          await writeHidden(subject, fixture, dashboard("hidden", shrunk, 1), {
            absent: "row 3 tick 1",
          });
          await setWindowSize(original);
          await expectRevealPath(subject, fixture);
          await revealSubject();
          const grown = await waitForNewGrid(fixture, shrunk);
          await fixture.waitForRepaintIdle();
          await fixture.expectMatchesOracle("alternate screen revealed after a second resize");
          // What the TUI does on SIGWINCH: redraw for the grid it now has.
          await writeVisibleAndCompare(
            fixture,
            dashboard("redrawn", grown, 2),
            "alternate screen redrawn at the restored geometry"
          );
        } finally {
          try {
            await closeSubjectTerminal(fixture, panelId);
          } finally {
            await restoreWindowState(original);
          }
        }
      });

      test(`${subject.name}: switching away during a repaint and switching rapidly loses nothing`, async () => {
        const { panelId } = await openSubjectTerminal();
        let fixture: RevealFixture | null = null;
        try {
          fixture = await RevealFixture.launch(subjectPage, panelId, {
            programName: subject.programName,
          });
          await subject.verify(panelId);
          const geometry = startGeometry(fixture);

          await writeVisibleAndCompare(
            fixture,
            `${CSI}?1049h${CSI}?2004h${dashboard("visible", geometry, 0)}`,
            "visible baseline"
          );

          if (subject.delivery === "skipped") {
            await hideSubject(subject);
            await writeHidden(subject, fixture, dashboard("hidden-A", geometry, 1), {
              absent: "hidden-A",
            });

            // The first repaint parses its snapshot but never completes, so its
            // restore is still open when the view goes away and comes back.
            await fixture.holdNextRestore();
            await expectRevealPath(subject, fixture);
            await revealSubject();
            await expect
              .poll(() => fixture!.restoreHeld(), {
                timeout: T_LONG,
                message: "first repaint parsed and held open",
              })
              .toBe(true);
            await hideSubject(subject);
            const noticesBefore = await fixture.skipNotices();
            await writeHidden(subject, fixture, dashboard("hidden-B", geometry, 2), {
              absent: "hidden-B",
            });
            // The held repaint's snapshot request re-armed the notice, so output
            // skipped after its capture is owed a repaint of its own.
            await expectRevealPath(subject, fixture);
            await revealSubject();
            await fixture.releaseHeldRestore();
            await fixture.waitForRepaintIdle();
            await fixture.expectMatchesOracle("reveal after switching away mid-repaint");
            expect(await fixture.skipNotices(), "one notice for the run after the capture").toBe(
              noticesBefore + 1
            );
          }

          // Rapid switching: back and away again without waiting for repaints.
          // Each hidden run leaves its own row, so losing any one of them shows.
          const runRow = (k: number): number => geometry.rows - 3 + k;
          const runs = ["C", "D", "E"];
          for (const [k, run] of runs.entries()) {
            await hideSubject(subject);
            await writeHidden(
              subject,
              fixture,
              `${cup(runRow(k), 2)}${sgr(35)}rapid run ${run}${sgr(0)}${cup(2, 2)}`
            );
            if (k < runs.length - 1) {
              await expectRevealPath(subject, fixture);
              await switchToProject(ctx.app, otherPage, subjectProjectId);
            }
          }
          await revealAndCompare(subject, fixture, "reveal after rapid switching");

          await writeVisibleAndCompare(
            fixture,
            `${cup(2, 2)}${sgr(32)}live${sgr(0)}`,
            "live after rapid switching"
          );
        } finally {
          await closeSubjectTerminal(fixture, panelId);
        }
      });
    });
  }
});
