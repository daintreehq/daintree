import { test, expect, type Locator, type Page } from "@playwright/test";
import { launchApp, closeApp, type AppContext } from "../../helpers/launch";
import { createFixtureRepo, type FixtureRepo } from "../../helpers/fixtures";
import { openAndOnboardProject } from "../../helpers/project";
import { addAndSwitchToProject, spawnTerminalAndVerify } from "../../helpers/workflows";
import { dispatchAction } from "../../helpers/actions";
import {
  RevealFixture,
  currentProjectId,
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
 * Today's skip path is plain terminals in frozen cached views under the
 * Efficiency profile, so that is the subject below. Later children of #18360
 * run these same scenarios against the subjects they add (an agent launch, a
 * cached view that is not frozen): a new entry in `SUBJECTS`, nothing else.
 *
 * Every checkpoint compares against the oracle at a quiet point: after a
 * reveal, once the repaint has run and before any live output could redraw
 * over a bad repaint, and after the live output that follows. A visible
 * baseline comes first in each scenario, so a harness fault shows up there
 * rather than as a repaint bug.
 *
 * Today's snapshot cannot carry three states, so no checkpoint sits on them:
 * an open DEC 2026 frame (the serializer drops it; the frame is compared once
 * closed), the cursor while a non-default scroll region is set (DECSTBM at the
 * end of the payload homes it; that checkpoint is taken with the cursor at
 * home), and SGR mouse encoding (never enabled here; the comparison still reads
 * it).
 *
 * Under Playwright a cached view's renderer is never really frozen (focus
 * emulation turns the CDP freeze into a no-op), but main's freeze bookkeeping
 * is real and is what the host skips on, so the skip, the notice and the
 * repaint are the production ones.
 *
 * Run (macOS or Linux; ConPTY re-renders output, so Windows is skipped):
 *   npm run build:e2e
 *   npx playwright test --project=full-terminal e2e/full/terminal/cached-terminal-reveal.spec.ts
 */

const ESC = "\x1b";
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
const CSI_PARAM_STATE = 4;

interface Geometry {
  cols: number;
  rows: number;
}

/** What a scenario is run against. Today: a plain terminal in a frozen cached view. */
interface RevealSubject {
  name: string;
  /** Whether the host must have skipped this subject's output while cached. */
  expectSkip: boolean;
}

const SUBJECTS: RevealSubject[] = [{ name: "plain terminal, frozen view", expectSkip: true }];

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
        (() => { getActiveProjectId?: () => string | null } | null) | undefined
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
  await fixture?.quit();
  await dispatchAction(subjectPage, "terminal.kill", { terminalId: panelId }, { confirmed: true });
}

/** The subject must be a plain terminal: an agent's output is never skipped today. */
async function expectPlainTerminal(panelId: string): Promise<void> {
  const info = await subjectPage.evaluate(async (id) => {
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
  expect(info, "subject terminal info").not.toBeNull();
  expect(info?.detectedAgentId, "subject is not detected as an agent").toBeUndefined();
  expect(info?.launchAgentId, "subject was not launched as an agent").toBeUndefined();
}

/** Show the other project, so no window shows the subject's, and wait for the freeze. */
async function hideSubject(): Promise<void> {
  await switchToProject(ctx.app, subjectPage, otherProjectId);
  await waitForFrozen(ctx.app, subjectProjectId);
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
 * Write while the subject is hidden and wait until the host has read it. When
 * the subject skips, the bytes must not have reached the cached xterm.
 */
async function writeHidden(
  subject: RevealSubject,
  fixture: RevealFixture,
  data: string,
  options: { tail?: string; marker?: boolean; absent?: string } = {}
): Promise<void> {
  await fixture.writeThroughHost(data, { tail: options.tail, marker: options.marker });
  if (subject.expectSkip && options.absent !== undefined) {
    expect(
      await fixture.subjectBufferText(),
      "hidden output never reached the cached xterm"
    ).not.toContain(options.absent);
  }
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

async function expectRepaintOwed(subject: RevealSubject, fixture: RevealFixture): Promise<void> {
  if (!subject.expectSkip) return;
  expect(await repaintOwed(fixture), "a hidden-view-skip notice marked the pane for repaint").toBe(
    true
  );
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
  const owed = subject.expectSkip ? await repaintOwed(fixture) : true;
  await revealSubject();
  await fixture.waitForRepaintIdle();
  await fixture.expectMatchesOracle(checkpoint);
  expect(owed, `${checkpoint}: a hidden-view-skip notice marked the pane for repaint`).toBe(true);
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
  await writeVisibleAndCompare(fixture, "", "typed nonce echo");
}

async function setWindowSize(size: { width: number; height: number }): Promise<void> {
  await ctx.app.evaluate(({ BrowserWindow }, target) => {
    const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed());
    win?.setSize(target.width, target.height);
  }, size);
}

/**
 * After a reveal that follows a resize while cached: wait until the PTY has
 * taken a grid other than `previous` (the fixture records it, quiet) and the
 * subject shows that same grid.
 */
async function waitForNewGrid(fixture: RevealFixture, previous: Geometry): Promise<Geometry> {
  const reached: { grid?: Geometry } = {};
  await expect
    .poll(
      async () => {
        const last = fixture.resizes().at(-1);
        const now = await fixture.subjectGeometry();
        if (!last || !now || last.cols === previous.cols) return false;
        if (last.cols !== now.cols || last.rows !== now.rows) return false;
        reached.grid = { cols: last.cols, rows: last.rows };
        return true;
      },
      { timeout: T_LONG, message: "subject and its PTY reached the new grid" }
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
  const pad = (value: string): string => value.slice(0, inner).padEnd(inner, " ");
  return [
    `${sgr(38, 5, 244)}╭${"─".repeat(inner)}╮${sgr(0)}`,
    `${sgr(38, 5, 244)}│${sgr(0)}${sgr(1)}> ${sgr(22)}${pad(text).slice(2)}${sgr(38, 5, 244)}│${sgr(0)}`,
    `${sgr(38, 5, 244)}╰${"─".repeat(inner)}╯${sgr(0)}`,
    `${sgr(2)}${pad(status)}${sgr(22)}  ${sgr(38, 2, 215, 119, 87)}●${sgr(0)} 日本語`,
  ];
}

/** Ink's redraw: one synchronized write that erases the last frame and draws the next. */
function inkRedraw(previousLines: number, lines: string[]): string {
  return `${BSU}${eraseLines(previousLines)}${lines.join("\n")}${ESU}`;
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
  test.beforeAll(async () => {
    test.info().annotations.push({
      type: "platform-skip",
      description:
        "ConPTY re-renders output, so a fixture's bytes are not the stream the pane receives",
    });
    test.skip(
      process.platform === "win32",
      "ConPTY re-renders output, so a fixture's bytes are not the stream the pane receives"
    );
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
    otherPage = await addAndSwitchToProject(ctx.app, subjectPage, otherRepo.dir, "reveal-other");
    otherProjectId = await currentProjectId(otherPage);
    expect(otherProjectId).not.toBe(subjectProjectId);
    // Efficiency freezes cached views; the host skips a frozen view's plain terminals.
    await ctx.app.evaluate(() => {
      const force = (globalThis as Record<string, unknown>).__daintreeForceResourceProfile as
        ((profile: string) => void) | undefined;
      if (!force) throw new Error("launch with DAINTREE_E2E_FAULT_MODE=1");
      force("efficiency");
    });
    await switchToProject(ctx.app, otherPage, subjectProjectId);
  });

  test.afterAll(async () => {
    if (ctx?.app) await closeApp(ctx.app);
    subjectRepo?.cleanup();
    otherRepo?.cleanup();
  });

  for (const subject of SUBJECTS) {
    test(`${subject.name}: a long scrolling stream repaints with its scrollback`, async () => {
      test.setTimeout(120_000);
      const { panel, panelId } = await openSubjectTerminal();
      let fixture: RevealFixture | null = null;
      try {
        fixture = await RevealFixture.launch(subjectPage, panelId);
        await expectPlainTerminal(panelId);
        const { cols } = startGeometry(fixture);

        await writeVisibleAndCompare(fixture, numberedLines(1, 40, cols), "visible baseline");

        await hideSubject();
        let next = 41;
        for (let batch = 0; batch < 6; batch++) {
          await writeHidden(subject, fixture, numberedLines(next, 60, cols), {
            absent: `line ${String(next).padStart(4, "0")}`,
          });
          next += 60;
        }
        await revealAndCompare(subject, fixture, "after reveal");

        await writeVisibleAndCompare(fixture, numberedLines(next, 5, cols), "live after reveal");
        await typeNonceAndCompare(fixture, panel, "nonce7q2x");
      } finally {
        await closeSubjectTerminal(fixture, panelId);
      }
    });

    test(`${subject.name}: an Ink-style composer and an alternate-screen TUI repaint exactly`, async () => {
      test.setTimeout(150_000);
      const { panel, panelId } = await openSubjectTerminal();
      let fixture: RevealFixture | null = null;
      try {
        fixture = await RevealFixture.launch(subjectPage, panelId);
        await expectPlainTerminal(panelId);
        const geometry = startGeometry(fixture);
        const { cols } = geometry;

        // The modes an agent TUI runs with, then Ink's static transcript and composer.
        const modes = `${CSI}?2004h${CSI}?1004h${CSI}?1h${ESC}=${CSI}?1002h${CSI}?25l`;
        let frame = composerFrame("", "ready", cols);
        await writeVisibleAndCompare(
          fixture,
          modes + numberedLines(1, 12, cols) + frame.join("\n"),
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

        await hideSubject();
        frame = composerFrame("hidden-1 draft", "thinking", cols);
        await writeHidden(subject, fixture, `1m${frame.join("\n")}${sgr(0)}${ESU}`, {
          absent: "hidden-1 draft",
        });
        for (let i = 2; i <= 6; i++) {
          const next = composerFrame(`hidden-${i} ${"word ".repeat(i)}`, `step ${i}`, cols);
          // Ink prints a finished message above the live frame, as <Static> does.
          const staticLine = `${sgr(36)}● finished step ${i}${sgr(0)}`;
          await writeHidden(
            subject,
            fixture,
            `${BSU}${eraseLines(frame.length)}${staticLine}\n${next.join("\n")}${ESU}`
          );
          frame = next;
        }
        // Left inside a CSI at the reveal: the snapshot must carry the parser's tail.
        await writeHidden(subject, fixture, inkRedraw(frame.length, frame), {
          tail: SPLIT_CSI_HEAD,
          marker: false,
        });
        await revealAndCompare(subject, fixture, "reveal inside a CSI");
        await writeVisibleAndCompare(fixture, `2m ✓${sgr(0)}`, "CSI completed after reveal");

        // A frame still open at the reveal is closed live, then compared.
        await hideSubject();
        const opened = composerFrame("hidden-open frame", "streaming", cols);
        await writeHidden(
          subject,
          fixture,
          `${BSU}${eraseLines(frame.length)}${opened.join("\n")}`
        );
        await expectRepaintOwed(subject, fixture);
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
        await hideSubject();
        for (let tick = 1; tick <= 4; tick++) {
          await writeHidden(subject, fixture, dashboard("hidden", geometry, tick), {
            absent: tick === 1 ? "tick 1" : undefined,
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
      test.setTimeout(120_000);
      const { panelId } = await openSubjectTerminal();
      let fixture: RevealFixture | null = null;
      const original = await ctx.app.evaluate(({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed());
        const [width, height] = win?.getSize() ?? [0, 0];
        return { width, height };
      });
      expect(original.width, "window has a size to shrink from").toBeGreaterThan(600);
      try {
        fixture = await RevealFixture.launch(subjectPage, panelId);
        await expectPlainTerminal(panelId);
        const before = startGeometry(fixture);

        await writeVisibleAndCompare(
          fixture,
          numberedLines(1, 30, before.cols),
          "visible baseline"
        );
        await hideSubject();
        // Past a screenful, so scrollback and wrapped rows both cross the
        // resize: content that fits the screen survives a repaint at the wrong
        // grid, because the reflow back to the pane's grid rejoins it.
        for (let next = 31; next < 211; next += 60) {
          await writeHidden(subject, fixture, numberedLines(next, 60, before.cols), {
            absent: `line ${String(next).padStart(4, "0")}`,
          });
        }

        await setWindowSize({ width: original.width - 260, height: original.height - 140 });
        await expectRepaintOwed(subject, fixture);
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
        await hideSubject();
        await writeHidden(subject, fixture, dashboard("hidden", shrunk, 1), {
          absent: "status hidden 1",
        });
        await setWindowSize(original);
        await expectRepaintOwed(subject, fixture);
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
        await closeSubjectTerminal(fixture, panelId);
        await setWindowSize(original);
      }
    });

    test(`${subject.name}: switching away during a repaint and switching rapidly loses nothing`, async () => {
      test.setTimeout(150_000);
      const { panelId } = await openSubjectTerminal();
      let fixture: RevealFixture | null = null;
      try {
        fixture = await RevealFixture.launch(subjectPage, panelId);
        await expectPlainTerminal(panelId);
        const geometry = startGeometry(fixture);

        await writeVisibleAndCompare(
          fixture,
          `${CSI}?1049h${CSI}?2004h${dashboard("visible", geometry, 0)}`,
          "visible baseline"
        );

        await hideSubject();
        await writeHidden(subject, fixture, dashboard("hidden-A", geometry, 1), {
          absent: "hidden-A",
        });

        // The first repaint parses its snapshot but never completes, so its
        // restore is still open when the view goes away and comes back.
        await fixture.holdNextRestore();
        await expectRepaintOwed(subject, fixture);
        await revealSubject();
        await expect
          .poll(() => fixture!.restoreHeld(), {
            timeout: T_LONG,
            message: "first repaint parsed and held open",
          })
          .toBe(true);
        await hideSubject();
        await writeHidden(subject, fixture, dashboard("hidden-B", geometry, 2), {
          absent: "hidden-B",
        });
        // The held repaint's snapshot request re-armed the notice, so output
        // skipped after its capture is owed a repaint of its own.
        await expectRepaintOwed(subject, fixture);
        await revealSubject();
        await fixture.releaseHeldRestore();
        await fixture.waitForRepaintIdle();
        await fixture.expectMatchesOracle("reveal after switching away mid-repaint");

        // Rapid switching: back and away again without waiting for repaints.
        await hideSubject();
        await writeHidden(subject, fixture, dashboard("hidden-C", geometry, 3));
        await expectRepaintOwed(subject, fixture);
        await switchToProject(ctx.app, otherPage, subjectProjectId);
        await hideSubject();
        await writeHidden(subject, fixture, dashboard("hidden-D", geometry, 4));
        await expectRepaintOwed(subject, fixture);
        await switchToProject(ctx.app, otherPage, subjectProjectId);
        await hideSubject();
        await writeHidden(subject, fixture, dashboard("hidden-E", geometry, 5));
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
  }
});
