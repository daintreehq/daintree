/* eslint-disable @typescript-eslint/no-explicit-any -- window bridges are untyped in Playwright evaluate() */
import {
  test,
  expect,
  type CDPSession,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { closeApp, type AppContext } from "../helpers/launch";
import { addAndSwitchToProject } from "../helpers/workflows";
import { getGridPanelIds, openTerminal } from "../helpers/panels";
import { waitForTerminalReady } from "../helpers/terminal";
import { SEL } from "../helpers/selectors";
import { T_LONG } from "../helpers/timeouts";
import { listAppTree, readFootprints, viewInventory } from "../helpers/appProcesses";
import { median, parseVmmapSummary } from "../helpers/emptyProjectViewMemory";
import {
  evaluateInProjectView,
  isProbeFocused,
  pageForProject,
  probeInstallScript,
  waitForAttached,
  waitForProbeDone,
} from "../helpers/projectSwitchProbe";
import {
  findMark,
  groupMarksBySwitch,
  parseNdjson,
  summarizeSample,
  SWITCH_MARK,
  type MarkRecord,
} from "../helpers/switchRotation";
import {
  compileSampler,
  excessDelayMs,
  headlineMetrics,
  ioSurfaceResidentKb,
  latencySummary,
  olsSlope,
  parseRateTiers,
  parseWorkload,
  processWindow,
  readIntEnv,
  RESULT_SCHEMA,
  sampleProcesses,
  type CachedStreamingResult,
  type LatencySummary,
  type RateTier,
  type WindowProcess,
  type WindowRenderer,
  type WindowResult,
} from "../helpers/cachedProjectStreaming";
import {
  IDLE_TOKEN,
  WORK_TOKEN,
  launchFanoutAgents,
  launchFanoutApp,
  prepareFixture,
  startFanoutSession,
  type Fixture,
  type FanoutWorktree,
  type TuiStopRecord,
} from "./fanoutFixture";

// What cached project views cost while their agents keep streaming. One
// visible project and N cached ones in the same window, each with M fake
// agents (one per worktree, the fanout fixture) printing TUI frames. Each
// measurement window brackets per-process footprint, CPU and wakeups, the
// GPU's IOSurface, every view's terminal ingress, xterm parse and task time,
// and Main's event-loop lag and the terminal bytes it relayed. Then warm
// switches to each cached project and forced-cold ones are timed to a typed
// nonce, and every revealed agent's last visible line is checked against what
// the agent recorded it printed last. Write-up:
// docs/performance/2026-12-06-cached-project-streaming.md.
//
//   npm run perf cached-project-streaming
//   RUN_PERF_CACHED_PROJECT_STREAMING=1 npx playwright test \
//     --config=playwright.perf.config.ts e2e/perf/cached-project-streaming-perf.spec.ts
//
// Knobs:
//   CACHED_VIEW_CACHED_PROJECTS  N cached projects, 1-4 (default 3; the cap is N + 1)
//   CACHED_VIEW_AGENTS           M agents per project, 1-8 (default 4)
//   CACHED_VIEW_RATES            tiers, each in a fresh app: fleet, saturation or
//                                <fps>x<lines> (default fleet,saturation)
//   CACHED_VIEW_WINDOWS          measurement windows per tier (default 3)
//   CACHED_VIEW_WINDOW_MS        window length (default 30000)
//   CACHED_VIEW_SWITCH_REPS      warm switches to each cached project (default 10)
//   CACHED_VIEW_COLD_SWITCHES    forced-cold switches (default 3)
//   CACHED_VIEW_SOAK_MINUTES     opt-in soak for footprint growth, 0 or >= 30 (default 0)
//   CACHED_VIEW_EXPECT_INGRESS   0 for a build that stops feeding cached views: then
//                                every cached pane must receive and parse nothing
//                                while its producer keeps streaming (default 1:
//                                develop must show live ingress)
//   CACHED_VIEW_WORKLOAD         agent (default) or plain: the same TUI stream from
//                                a program run in a shell, never detected as an agent
//   DAINTREE_CACHED_VIEW_PLAIN_DELIVERY=1  forwarded to the app: the rollback that
//                                feeds plain terminals' and agents' cached views again (#18365)
//   DAINTREE_CACHED_VIEW_AGENT_DELIVERY=1  forwarded to the app: the rollback that
//                                feeds only agents' cached views again (#18369)
//   CACHED_VIEW_HEADED=1         show the window (default: background window)
//   CACHED_VIEW_LABEL / CACHED_VIEW_OUTPUT_DIR
//
// Playwright keeps every page it attaches to "visible" (focus emulation), so
// a cached view here is detached by the app but reports visible to Blink;
// render and GPU figures are pinned-visible, not the packaged app's.

const CACHED = readIntEnv("CACHED_VIEW_CACHED_PROJECTS", 3, 1, 4);
const AGENTS = readIntEnv("CACHED_VIEW_AGENTS", 4, 1, 8);
const TIERS = parseRateTiers(process.env.CACHED_VIEW_RATES ?? "fleet,saturation");
const WINDOWS = readIntEnv("CACHED_VIEW_WINDOWS", 3, 1, 50);
const WINDOW_MS = readIntEnv("CACHED_VIEW_WINDOW_MS", 30_000, 2_000, 600_000);
const SWITCH_REPS = readIntEnv("CACHED_VIEW_SWITCH_REPS", 10, 0, 100);
const COLD_SWITCHES = readIntEnv("CACHED_VIEW_COLD_SWITCHES", 3, 0, 20);
const SOAK_MINUTES = readIntEnv("CACHED_VIEW_SOAK_MINUTES", 0, 0, 600);
if (SOAK_MINUTES > 0 && SOAK_MINUTES < 30) {
  throw new Error("CACHED_VIEW_SOAK_MINUTES must be 0 or at least 30");
}
const EXPECT_INGRESS = process.env.CACHED_VIEW_EXPECT_INGRESS !== "0";
const WORKLOAD = parseWorkload(process.env.CACHED_VIEW_WORKLOAD);
const PLAIN_DELIVERY_ROLLBACK = process.env.DAINTREE_CACHED_VIEW_PLAIN_DELIVERY === "1";
const AGENT_DELIVERY_ROLLBACK = process.env.DAINTREE_CACHED_VIEW_AGENT_DELIVERY === "1";
const HEADED = process.env.CACHED_VIEW_HEADED === "1";
const LABEL = process.env.CACHED_VIEW_LABEL ?? "run";
const OUTPUT_DIR =
  process.env.CACHED_VIEW_OUTPUT_DIR ??
  path.join(process.cwd(), ".tmp", "perf-results", "cached-project-streaming");
const WINDOW_SIZE = { width: 1600, height: 1000 };
const SETTLE_MS = 10_000;
const LAG_RESOLUTION_MS = 50;
const FOOTPRINT_READINGS = 3;
const SOAK_SAMPLE_MS = 60_000;

interface Slot {
  slot: number;
  name: string;
  projectId: string;
  page: Page;
  worktrees: FanoutWorktree[];
  /** Streaming terminal ids, agents or plain, in `worktrees` order. */
  agentIds: string[];
  probePanelId: string;
  webContentsId: number;
  pid: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// The checkout the launcher starts the app from, wherever the run was started.
const APP_ROOT = path.resolve(import.meta.dirname, "../..");

/**
 * The commit the app under test was built from, which its stamp records: the
 * checkout can move on while a run is going, so its HEAD is only a fallback.
 */
function gitHead(): string | null {
  try {
    const stamp = JSON.parse(
      readFileSync(path.join(APP_ROOT, "dist-electron", "build-info.json"), "utf8")
    ) as { commit?: unknown };
    if (typeof stamp.commit === "string" && stamp.commit !== "unknown") return stamp.commit;
  } catch {
    // No stamp: an older build.
  }
  try {
    return execFileSync("git", ["-C", APP_ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

async function dispatch(page: Page, actionId: string, args: unknown): Promise<any> {
  return page.evaluate(
    ([id, payload]) => (window as any).__daintreeDispatchAction(id, payload, { source: "test" }),
    [actionId, args] as const
  );
}

// ── Renderer counters (one install per project view) ─────

/**
 * Passive counters on every terminal of one view: IPC ingress through the
 * preload multiplexer (bytes Main delivered to this renderer), xterm parse
 * callbacks and renders. Nothing on the data path is wrapped. A sentinel and
 * the xterm instances are kept so a reload or a recreated terminal shows as
 * broken instrumentation, not as a quiet view.
 */
async function installRendererCounters(page: Page, ids: string[]): Promise<void> {
  const missing = await page.evaluate((ids) => {
    const w = window as any;
    w.__cachedViewBench?.dispose();
    // Inline, not imported: this body is serialised into the page.
    const utf8Length = (data: string | Uint8Array): number => {
      if (typeof data !== "string") return data.byteLength;
      let bytes = 0;
      for (let i = 0; i < data.length; i++) {
        const code = data.charCodeAt(i);
        if (code < 0x80) bytes += 1;
        else if (code < 0x800) bytes += 2;
        else if (code >= 0xd800 && code <= 0xdbff) {
          bytes += 4;
          i++;
        } else bytes += 3;
      }
      return bytes;
    };
    const disposers: Array<() => void> = [];
    const state = {
      sentinel: Math.random(),
      counters: {} as Record<string, any>,
      instances: {} as Record<string, unknown>,
      dispose: () => {
        for (const d of disposers) d();
        delete w.__cachedViewBench;
      },
    };
    for (const id of ids) {
      const counter = { ingressBytes: 0, ingressChunks: 0, parsed: 0, renders: 0 };
      state.counters[id] = counter;
      disposers.push(
        w.electron.terminal.onData(id, (data: string | Uint8Array) => {
          counter.ingressChunks++;
          counter.ingressBytes += utf8Length(data);
        })
      );
      const term = w.__daintreeGetTerminalForE2E(id);
      state.instances[id] = term ?? null;
      if (term) {
        const parsed = term.onWriteParsed(() => counter.parsed++);
        const rendered = term.onRender(() => counter.renders++);
        disposers.push(
          () => parsed.dispose(),
          () => rendered.dispose()
        );
      }
    }
    w.__cachedViewBench = state;
    return ids.filter((id) => state.instances[id] === null);
  }, ids);
  // A terminal without an xterm at install would never count a parse, and a
  // sibling agent could carry the view's integrity check for it.
  expect(missing, "every terminal has an xterm to count on").toEqual([]);
}

interface RendererSnapshot {
  /** The renderer's own clock when the counters were copied, so reply transit is not in a span. */
  takenAtMs: number;
  sentinel: number | null;
  intact: boolean;
  visibility: string;
  isViewCached: boolean | null;
  counters: Record<
    string,
    { ingressBytes: number; ingressChunks: number; parsed: number; renders: number }
  >;
}

async function readRendererCounters(page: Page): Promise<RendererSnapshot> {
  return page.evaluate(async () => {
    const w = window as any;
    const state = w.__cachedViewBench;
    const takenAtMs = performance.now();
    const counters = JSON.parse(JSON.stringify(state?.counters ?? {}));
    const intact =
      !!state &&
      Object.entries(state.instances).every(
        ([id, term]) => term !== null && w.__daintreeGetTerminalForE2E(id) === term
      );
    return {
      takenAtMs,
      sentinel: state?.sentinel ?? null,
      intact,
      visibility: document.visibilityState,
      isViewCached: (await w.electron?.app?.isViewCached?.()) ?? null,
      counters,
    };
  });
}

function sumCounters(snapshot: RendererSnapshot) {
  const total = { ingressBytes: 0, parsed: 0, renders: 0 };
  for (const c of Object.values(snapshot.counters)) {
    total.ingressBytes += c.ingressBytes;
    total.parsed += c.parsed;
    total.renders += c.renders;
  }
  return total;
}

/** CDP task time with the renderer's own sample timestamp, both in ms. */
async function taskDuration(cdp: CDPSession): Promise<{ taskMs: number; atMs: number } | null> {
  const { metrics } = await cdp.send("Performance.getMetrics");
  const value = (name: string) => metrics.find((m: { name: string }) => m.name === name)?.value;
  const task = value("TaskDuration");
  const at = value("Timestamp");
  return task === undefined || at === undefined ? null : { taskMs: task * 1000, atMs: at * 1000 };
}

// ── Main-process probe ───────────────────────────────────

/**
 * Counts what Main sends each project view: `terminal:data` payload bytes per
 * view and terminal, and `hidden-view-skip` status pulses (each one is a run
 * of copies the pty-host skipped for a full hidden budget). `wc.send` is
 * wrapped as an own property and restored by deleting it.
 */
async function installMainProbe(app: ElectronApplication, webContentsIds: number[]): Promise<void> {
  await app.evaluate(({ webContents }, ids) => {
    const g = globalThis as any;
    g.__cachedViewBench?.dispose();
    const restores: Array<() => void> = [];
    const state: any = { relay: {}, skips: {}, histogram: null };
    for (const id of ids) {
      const wc = webContents.fromId(id) as any;
      if (!wc || wc.isDestroyed()) throw new Error(`project view ${id} is gone`);
      if (Object.prototype.hasOwnProperty.call(wc, "send")) {
        throw new Error(`webContents ${id}.send is already patched`);
      }
      const original = wc.send;
      const relay = { bytes: 0, chunks: 0, byTerminal: {} as Record<string, number> };
      state.relay[id] = relay;
      state.skips[id] = 0;
      wc.send = function (channel: string, ...args: any[]) {
        if (channel === "terminal:data") {
          const data = args[1];
          const bytes =
            typeof data === "string" ? Buffer.byteLength(data) : (data?.byteLength ?? 0);
          relay.bytes += bytes;
          relay.chunks++;
          relay.byTerminal[args[0]] = (relay.byTerminal[args[0]] ?? 0) + bytes;
        } else if (channel === "terminal:status" && args[0]?.reason === "hidden-view-skip") {
          state.skips[id]++;
        }
        return original.apply(this, [channel, ...args]);
      };
      restores.push(() => {
        if (!wc.isDestroyed()) delete wc.send;
      });
    }
    state.dispose = () => {
      for (const restore of restores) restore();
      state.histogram?.disable();
      delete g.__cachedViewBench;
    };
    g.__cachedViewBench = state;
  }, webContentsIds);
}

async function startMainLag(app: ElectronApplication): Promise<void> {
  await app.evaluate((_electron, resolution) => {
    const state = (globalThis as any).__cachedViewBench;
    state.histogram?.disable();
    const { monitorEventLoopDelay } = (process as any).getBuiltinModule("node:perf_hooks");
    state.histogram = monitorEventLoopDelay({ resolution });
    state.histogram.enable();
  }, LAG_RESOLUTION_MS);
}

interface MainSnapshot {
  /** Main's own clock when the counters were copied. */
  atMs: number;
  relay: Record<string, { bytes: number; chunks: number; byTerminal: Record<string, number> }>;
  skips: Record<string, number>;
  lag: { count: number; p50Ns: number; p99Ns: number; maxNs: number } | null;
}

async function readMainProbe(app: ElectronApplication, stopLag: boolean): Promise<MainSnapshot> {
  return app.evaluate((_electron, stop) => {
    const state = (globalThis as any).__cachedViewBench;
    let lag = null;
    if (stop && state.histogram) {
      const h = state.histogram;
      h.disable();
      lag = { count: h.count, p50Ns: h.percentile(50), p99Ns: h.percentile(99), maxNs: h.max };
      state.histogram = null;
    }
    return {
      atMs: performance.now(),
      relay: JSON.parse(JSON.stringify(state.relay)),
      skips: { ...state.skips },
      lag,
    };
  }, stopLag);
}

async function disposeMainProbe(app: ElectronApplication): Promise<void> {
  await app.evaluate(() => (globalThis as any).__cachedViewBench?.dispose()).catch(() => {});
}

// ── Agent-state parity ───────────────────────────────────

/** A WORK or IDLE token the harness wrote to an agent, on the wall clock. */
interface StateToken {
  terminalId: string;
  token: "work" | "idle";
  at: number;
}

/** An `agent:state-changed` the host emitted, as Main pushed it, on the wall clock. */
interface StateTransition {
  terminalId: string;
  state: string;
  previousState: string | null;
  trigger: string | null;
  at: number;
}

let stateTokens: StateToken[] = [];

async function writeStateToken(page: Page, id: string, token: StateToken["token"]): Promise<void> {
  stateTokens.push({ terminalId: id, token, at: Date.now() });
  await page.evaluate(([id, data]) => (window as any).electron.terminal.write(id, data), [
    id,
    token === "work" ? WORK_TOKEN : IDLE_TOKEN,
  ] as const);
}

/**
 * Records every agent-state change Main pushes, for the whole run. It wraps
 * the WebContents prototype's `send` before any per-view patch takes its
 * original, so it sees the push to every view, and keeps one entry per event.
 */
async function installStateRecorder(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ webContents }, channel) => {
    const g = globalThis as any;
    if (g.__cachedViewStates) return;
    const sample = webContents.getAllWebContents()[0];
    if (!sample) throw new Error("no webContents to record agent states through");
    const proto = Object.getPrototypeOf(sample);
    const original = proto.send;
    const seen = new Set<string>();
    const transitions: unknown[] = [];
    proto.send = function (sent: string, ...args: any[]) {
      const envelope = args[0];
      if (sent === channel && envelope?.name === "agent:state-changed") {
        const p = envelope.payload ?? {};
        const key = `${p.terminalId}|${p.previousState}|${p.state}|${p.timestamp}`;
        if (!seen.has(key)) {
          seen.add(key);
          transitions.push({
            terminalId: p.terminalId,
            state: p.state,
            previousState: p.previousState ?? null,
            trigger: p.trigger ?? null,
            at: Date.now(),
          });
        }
      }
      return original.apply(this, [sent, ...args]);
    };
    g.__cachedViewStates = { transitions };
  }, "events:push");
}

async function readStateRecorder(app: ElectronApplication): Promise<StateTransition[]> {
  return app.evaluate(() => (globalThis as any).__cachedViewStates?.transitions ?? []);
}

/**
 * After the smoke's IDLE tokens: wait until every agent's state has changed
 * since its token, so the record holds each one's settled state. A miss is
 * left for the result to show rather than failing the run.
 */
async function waitForIdleTransitions(app: ElectronApplication): Promise<StateTransition[]> {
  const idle = stateTokens.filter((t) => t.token === "idle");
  const pending = (transitions: readonly StateTransition[]) =>
    idle.filter((t) => !transitions.some((s) => s.terminalId === t.terminalId && s.at >= t.at));
  let transitions = await readStateRecorder(app);
  const deadline = Date.now() + 60_000;
  while (pending(transitions).length > 0 && Date.now() < deadline) {
    await sleep(500);
    transitions = await readStateRecorder(app);
  }
  return transitions;
}

/**
 * What the host made of the agents' state, to hold against the other arm: the
 * order of states each agent went through, how many changes fell inside the
 * measurement windows, and how long after its IDLE token each agent's next
 * change came. Each fake agent is working from its banner on, before its WORK
 * token, so that token has no change to time. The raw record is kept too.
 */
function stateParity(
  transitions: readonly StateTransition[],
  tokens: readonly StateToken[],
  agentIds: ReadonlySet<string>,
  windows: { from: number; to: number }
) {
  const ours = transitions.filter((t) => agentIds.has(t.terminalId));
  const byTerminal = new Map<string, StateTransition[]>();
  for (const t of ours) byTerminal.set(t.terminalId, [...(byTerminal.get(t.terminalId) ?? []), t]);
  const sequences: Record<string, number> = {};
  for (const id of agentIds) {
    const key = (byTerminal.get(id) ?? []).map((t) => t.state).join(">") || "(none)";
    sequences[key] = (sequences[key] ?? 0) + 1;
  }
  const idle = tokens.filter((t) => t.token === "idle" && agentIds.has(t.terminalId));
  const afterIdle = idle.map((t) => {
    const next = (byTerminal.get(t.terminalId) ?? []).find((s) => s.at >= t.at);
    return next ? next.at - t.at : Number.NaN;
  });
  // An IDLE token is settled when the agent was recorded working before it and
  // its next change leaves working.
  const settled = idle.filter((t) => {
    const seen = byTerminal.get(t.terminalId) ?? [];
    const next = seen.find((s) => s.at >= t.at);
    return (
      next !== undefined &&
      next.state !== "working" &&
      seen.some((s) => s.at < t.at && s.state === "working")
    );
  });
  const origin = tokens[0]?.at ?? 0;
  return {
    agents: agentIds.size,
    sequences,
    transitionsInWindows: ours.filter((t) => t.at >= windows.from && t.at <= windows.to).length,
    afterIdleMs: latencySummary(afterIdle),
    afterIdleMissing: afterIdle.filter((v) => !Number.isFinite(v)).length,
    // Agents with at least one settled IDLE token.
    agentsSettled: new Set(settled.map((t) => t.terminalId)).size,
    // Wall-clock offsets from the first token, so runs line up.
    tokens: tokens.map((t) => ({ ...t, at: t.at - origin })),
    transitions: ours.map((t) => ({ ...t, at: t.at - origin })),
  };
}

// ── Processes ────────────────────────────────────────────

interface Census {
  gpuPid: number | null;
  utilities: Array<{ pid: number; name: string | null; serviceName: string | null }>;
}

async function census(app: ElectronApplication): Promise<Census> {
  return app.evaluate(({ app }) => {
    const metrics = app.getAppMetrics();
    return {
      gpuPid: metrics.find((m) => m.type === "GPU")?.pid ?? null,
      utilities: metrics
        .filter((m) => m.type === "Utility")
        .map((m) => ({
          pid: m.pid,
          name: (m as any).name ?? null,
          serviceName: (m as any).serviceName ?? null,
        })),
    };
  });
}

function rolesFor(mainPid: number, slots: Slot[], c: Census): Array<{ role: string; pid: number }> {
  const roles: Array<{ role: string; pid: number }> = [{ role: "main", pid: mainPid }];
  for (const s of slots) {
    roles.push({
      role: s.slot === 0 ? "renderer:visible" : `renderer:cached-${s.slot}`,
      pid: s.pid,
    });
  }
  if (c.gpuPid !== null) roles.push({ role: "gpu", pid: c.gpuPid });
  for (const u of c.utilities) {
    const label = u.name ?? u.serviceName ?? "unknown";
    const role = label.includes("pty-host")
      ? "pty-host"
      : label.includes("workspace-host")
        ? `workspace-host:${label.split(":").slice(1).join(":") || u.pid}`
        : `utility:${label}`;
    roles.push({ role, pid: u.pid });
  }
  return roles;
}

function footprintsKb(pids: number[]): Map<number, number | null> {
  const readings = new Map<number, number[]>();
  for (let i = 0; i < FOOTPRINT_READINGS; i++) {
    const map = readFootprints(pids);
    for (const pid of pids) {
      const kb = map.get(pid);
      if (kb !== undefined) readings.set(pid, [...(readings.get(pid) ?? []), kb]);
    }
  }
  return new Map(pids.map((pid) => [pid, median(readings.get(pid) ?? [])]));
}

function gpuIoSurfaceKb(gpuPid: number | null): number | null {
  if (gpuPid === null) return null;
  try {
    const raw = execFileSync("vmmap", ["-summary", String(gpuPid)], {
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: 64 * 1024 * 1024,
    });
    return ioSurfaceResidentKb(parseVmmapSummary(raw));
  } catch {
    return null;
  }
}

// ── Topology guard ───────────────────────────────────────

async function assertTopology(app: ElectronApplication, slots: Slot[], where: string) {
  const { views, activeProjectId } = await viewInventory(app);
  expect(activeProjectId, `visible project is slot 0 (${where})`).toBe(slots[0]!.projectId);
  for (const s of slots) {
    const view = views.find((v) => v.projectId === s.projectId);
    expect(view, `slot ${s.slot} still has its view (${where})`).toBeTruthy();
    expect(view!.webContentsId, `slot ${s.slot} kept its webContents (${where})`).toBe(
      s.webContentsId
    );
    expect(view!.pid, `slot ${s.slot} kept its renderer (${where})`).toBe(s.pid);
    expect(view!.state, `slot ${s.slot} view state (${where})`).toBe(
      s.slot === 0 ? "active" : "cached"
    );
  }
}

// ── Setup ────────────────────────────────────────────────

async function projectIdOf(page: Page): Promise<string> {
  const id = await page.evaluate(() => (window as any).__DAINTREE_INITIAL_PROJECT__?.id ?? null);
  expect(id, "project view knows its project").toBeTruthy();
  return id as string;
}

/**
 * Opens every project, launches its agents, adds a shell pane for the switch
 * nonce and starts the stream while the project is still in front, so each
 * agent is live before its view is cached. Ends with slot 0 in front.
 */
async function setupSlots(ctx: AppContext, fixtures: Fixture[], stopDir: string): Promise<Slot[]> {
  const slots: Slot[] = [];
  for (let i = 0; i < fixtures.length; i++) {
    const name = `Cached streaming ${i}`;
    const session =
      i === 0
        ? await startFanoutSession(ctx, AGENTS, fixtures[0]!, {
            projectName: name,
            requireProbe: false,
            workload: WORKLOAD,
          })
        : await (async () => {
            ctx.window = await addAndSwitchToProject(ctx.app, ctx.window, fixtures[i]!.dir, name);
            return launchFanoutAgents(ctx.window, AGENTS, {
              requireProbe: false,
              workload: WORKLOAD,
            });
          })();
    const page = session.page;
    if (i === 0) {
      // The cap counts the active view too. Pressure eviction stays out of it:
      // the launch env reports 40 GB free, and the low-memory floor is off.
      await ctx.app.evaluate((_electron, limit) => {
        const pvm = (globalThis as any).__daintreeGetPvm?.();
        pvm.setLowMemoryFreeThresholdMb(null);
        pvm.setCachedViewLimit(limit);
      }, fixtures.length);
      const config = await ctx.app.evaluate(() =>
        (globalThis as any).__daintreeGetPvm().getCacheConfig()
      );
      expect(config.maxCachedViews, "cache cap holds every project").toBe(fixtures.length);
    }
    const projectId = await projectIdOf(page);
    const before = new Set(await getGridPanelIds(page));
    await openTerminal(page);
    await expect
      .poll(async () => (await getGridPanelIds(page)).filter((id) => !before.has(id)).length, {
        timeout: T_LONG,
      })
      .toBeGreaterThan(0);
    const probePanelId = (await getGridPanelIds(page)).filter((id) => !before.has(id)).at(-1)!;
    await waitForTerminalReady(page, page.locator(`[data-panel-id="${probePanelId}"]`), T_LONG);
    const agentIds = session.launched.slice(0, AGENTS);
    for (const id of agentIds) await writeStateToken(page, id, "work");
    if (WORKLOAD === "plain") {
      await expect
        .poll(() => agentIds.every((id) => (readProgress(stopDir, id) ?? 0) > 0), {
          timeout: 60_000,
          message: `slot ${i} plain programs report progress`,
        })
        .toBe(true);
    } else {
      await expect
        .poll(() => session.gridPanel.getAttribute("data-agent-state"), { timeout: 60_000 })
        .toBe("working");
    }
    slots.push({
      slot: i,
      name,
      projectId,
      page,
      worktrees: session.worktrees.slice(0, AGENTS),
      agentIds,
      probePanelId,
      webContentsId: -1,
      pid: -1,
    });
    console.log(`[cached-view] slot ${i} ready: ${projectId} agents=${agentIds.join(",")}`);
  }

  await dispatchSwitch(ctx.window, slots[0]!.projectId);
  expect(await waitForAttached(ctx.app, slots[0]!.projectId, 60_000), "slot 0 in front").toBe(true);
  const { views } = await viewInventory(ctx.app);
  for (const s of slots) {
    const view = views.find((v) => v.projectId === s.projectId);
    expect(view?.pid, `slot ${s.slot} has a renderer`).toBeTruthy();
    s.webContentsId = view!.webContentsId;
    s.pid = view!.pid!;
    expect(await projectIdOf(s.page), `slot ${s.slot} page is its view`).toBe(s.projectId);
  }
  expect(new Set(slots.map((s) => s.pid)).size, "every view has its own renderer").toBe(
    slots.length
  );
  return slots;
}

/**
 * Frames a program or fake agent has printed, from its own progress file:
 * evidence it kept streaming that does not depend on what any view received.
 */
function readProgress(stopDir: string, id: string): number | null {
  try {
    const value = Number(readFileSync(path.join(stopDir, `${id}.progress`), "utf8"));
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

// ── One measurement window ───────────────────────────────

interface WindowEvidence {
  result: WindowResult;
  halves: Array<{
    slot: number;
    terminalId: string;
    first: { bytes: number; parsed: number; produced: number | null };
    second: { bytes: number; parsed: number; produced: number | null };
  }>;
  relayBySlot: Record<number, number>;
  skipsBySlot: Record<number, number>;
  rendererState: Array<{ slot: number; visibility: string; isViewCached: boolean | null }>;
}

async function measureWindow(
  ctx: AppContext,
  slots: Slot[],
  cdps: Map<number, CDPSession>,
  sampler: string,
  index: number,
  stopDir: string
): Promise<WindowEvidence> {
  const mainPid = ctx.app.process().pid!;
  const processCensus = await census(ctx.app);
  const roles = rolesFor(mainPid, slots, processCensus);

  // Each counter carries the timestamp its own process took it at, and each
  // rate is divided by the span between that process's two readings, so
  // neither a slow reply nor another view's delay enters a denominator.
  const readAll = () => Promise.all(slots.map((s) => readRendererCounters(s.page)));
  const progressAll = () =>
    new Map(slots.flatMap((s) => s.agentIds.map((id) => [id, readProgress(stopDir, id)] as const)));
  const taskAll = () => Promise.all(slots.map((s) => taskDuration(cdps.get(s.slot)!)));

  await startMainLag(ctx.app);
  const mainA = await readMainProbe(ctx.app, false);
  const tasksA = await taskAll();
  const countersA = await readAll();
  const progressA = progressAll();
  const samplerA = sampleProcesses(sampler);
  const startedAt = performance.now();
  await sleep(WINDOW_MS / 2);
  const countersMid = await readAll();
  const progressMid = progressAll();
  await sleep(Math.max(0, WINDOW_MS - (performance.now() - startedAt)));
  const samplerB = sampleProcesses(sampler);
  const elapsedMs = (samplerB.atUs - samplerA.atUs) / 1000;
  const countersB = await readAll();
  const progressB = progressAll();
  const tasksB = await taskAll();
  const mainB = await readMainProbe(ctx.app, true);

  for (const [i, s] of slots.entries()) {
    for (const snap of [countersA[i]!, countersMid[i]!, countersB[i]!]) {
      expect(snap.sentinel, `slot ${s.slot} counters survived (window ${index})`).toBe(
        countersA[i]!.sentinel
      );
      expect(snap.intact, `slot ${s.slot} terminals unchanged (window ${index})`).toBe(true);
    }
  }
  await assertTopology(ctx.app, slots, `window ${index}`);

  // Footprints and vmmap run outside the bracket: they cost CPU themselves.
  const footprints = footprintsKb(roles.map((r) => r.pid));
  const ioSurface = gpuIoSurfaceKb(processCensus.gpuPid);

  const processes: WindowProcess[] = roles.map(({ role, pid }) => {
    const reading = processWindow(samplerA, samplerB, pid);
    return {
      role,
      pid,
      footprintKb: footprints.get(pid) ?? null,
      cpuPercentOfCore: reading?.cpuPercentOfCore ?? null,
      idleWakeupsPerSec: reading?.idleWakeupsPerSec ?? null,
      interruptWakeupsPerSec: reading?.interruptWakeupsPerSec ?? null,
    };
  });
  const renderers: WindowRenderer[] = slots.map((s, i) => {
    const a = sumCounters(countersA[i]!);
    const b = sumCounters(countersB[i]!);
    const ta = tasksA[i];
    const tb = tasksB[i];
    return {
      slot: s.slot,
      role: s.slot === 0 ? "visible" : "cached",
      ingressBytes: b.ingressBytes - a.ingressBytes,
      parseCallbacks: b.parsed - a.parsed,
      renders: b.renders - a.renders,
      counterSpanMs: countersB[i]!.takenAtMs - countersA[i]!.takenAtMs,
      taskDurationMs: ta && tb && tb.taskMs >= ta.taskMs ? tb.taskMs - ta.taskMs : null,
      cdpSpanMs: ta && tb ? tb.atMs - ta.atMs : 0,
    };
  });
  // Per agent, not per view: one streaming agent must not cover for a
  // sibling whose output stopped arriving.
  const none = { ingressBytes: 0, parsed: 0 };
  const halves = slots.flatMap((s, i) =>
    s.agentIds.map((id) => {
      // A counter that vanished reads as no progress, which the integrity check reports.
      const a = countersA[i]!.counters[id] ?? none;
      const m = countersMid[i]!.counters[id] ?? none;
      const b = countersB[i]!.counters[id] ?? none;
      // Only a plain program writes progress; an agent's reads null.
      const produced = (from: number | null | undefined, to: number | null | undefined) =>
        from == null || to == null ? null : to - from;
      return {
        slot: s.slot,
        terminalId: id,
        first: {
          bytes: m.ingressBytes - a.ingressBytes,
          parsed: m.parsed - a.parsed,
          produced: produced(progressA.get(id), progressMid.get(id)),
        },
        second: {
          bytes: b.ingressBytes - m.ingressBytes,
          parsed: b.parsed - m.parsed,
          produced: produced(progressMid.get(id), progressB.get(id)),
        },
      };
    })
  );
  const relayBySlot: Record<number, number> = {};
  const skipsBySlot: Record<number, number> = {};
  for (const s of slots) {
    relayBySlot[s.slot] =
      (mainB.relay[s.webContentsId]?.bytes ?? 0) - (mainA.relay[s.webContentsId]?.bytes ?? 0);
    skipsBySlot[s.slot] = (mainB.skips[s.webContentsId] ?? 0) - (mainA.skips[s.webContentsId] ?? 0);
  }
  const lag = mainB.lag;
  const gpuFootprint =
    processCensus.gpuPid === null ? null : (footprints.get(processCensus.gpuPid) ?? null);
  const result: WindowResult = {
    index,
    elapsedMs,
    mainSpanMs: mainB.atMs - mainA.atMs,
    processes,
    gpu: { footprintKb: gpuFootprint, ioSurfaceResidentKb: ioSurface },
    renderers,
    main: {
      lagP50Ms: lag && lag.count > 0 ? excessDelayMs(lag.p50Ns, LAG_RESOLUTION_MS) : null,
      lagP99Ms: lag && lag.count > 0 ? excessDelayMs(lag.p99Ns, LAG_RESOLUTION_MS) : null,
      lagMaxMs: lag && lag.count > 0 ? excessDelayMs(lag.maxNs, LAG_RESOLUTION_MS) : null,
      relayBytes: Object.values(relayBySlot).reduce((sum, b) => sum + b, 0),
      relayBytesBySlot: relayBySlot,
    },
  };
  const cached = renderers.filter((r) => r.role === "cached");
  console.log(
    `[cached-view] window ${index}: ${(elapsedMs / 1000).toFixed(1)}s cached ingress=${cached.map((r) => (r.ingressBytes / 1024).toFixed(0)).join("/")}KB parse=${cached.map((r) => r.parseCallbacks).join("/")} relay=${(result.main.relayBytes / 1024).toFixed(0)}KB lag p50/p99/max=${result.main.lagP50Ms?.toFixed(1)}/${result.main.lagP99Ms?.toFixed(1)}/${result.main.lagMaxMs?.toFixed(1)}ms skips=${JSON.stringify(skipsBySlot)}`
  );
  return {
    result,
    halves,
    relayBySlot,
    skipsBySlot,
    rendererState: slots.map((s, i) => ({
      slot: s.slot,
      visibility: countersB[i]!.visibility,
      isViewCached: countersB[i]!.isViewCached,
    })),
  };
}

// ── Switch latency ───────────────────────────────────────

// An API-driven switch mints its trace with beginSwitchTrace, which also parks
// it as the renderer's pending trace for PENDING_TRACE_TTL_MS (5 s) in
// src/utils/switchTrace.ts. A second switch from the same view inside that
// window adopts the first one's switchId, and the two switches' marks merge.
// Each view therefore dispatches at most one switch per 5 s.
const SWITCH_TRACE_TTL_MS = 5_000;
const lastSwitchFrom = new WeakMap<Page, number>();

async function dispatchSwitch(page: Page, projectId: string): Promise<void> {
  const last = lastSwitchFrom.get(page);
  if (last !== undefined) await sleep(Math.max(0, last + SWITCH_TRACE_TTL_MS + 250 - Date.now()));
  lastSwitchFrom.set(page, Date.now());
  await dispatch(page, "project.switch", { projectId });
}

interface SwitchSample {
  kind: "warm" | "cold";
  targetSlot: number;
  switchId: string | null;
  actualCache: string | null;
  anchorMark: string | null;
  revealMs: number;
  noncePaintedMs: number;
  nonceHit: boolean;
  focusRescued: boolean;
  newWebContents: boolean;
}

function readMarks(metricsPath: string): MarkRecord[] {
  return existsSync(metricsPath) ? parseNdjson(readFileSync(metricsPath, "utf8")) : [];
}

/**
 * The switch this dispatch started. Marks reach the file late, so a record
 * count taken before the dispatch can still be followed by the previous
 * switch's `main_received`: every id already measured is skipped.
 */
async function waitForSwitchMarks(
  metricsPath: string,
  consumed: Set<string>,
  projectId: string,
  nonce: string | null
): Promise<string | null> {
  const deadline = Date.now() + 20_000;
  let switchId: string | null = null;
  let settledAt: number | null = null;
  while (Date.now() < deadline) {
    const received = readMarks(metricsPath).filter(
      (r) =>
        r.mark === SWITCH_MARK.MAIN_RECEIVED &&
        r.meta?.targetProjectId === projectId &&
        !consumed.has(String(r.meta?.switchId))
    );
    switchId = (received.at(-1)?.meta?.switchId as string | undefined) ?? switchId;
    if (switchId) {
      // The renderer flushes the nonce mark on its own schedule, so a settled
      // switch can still be missing it; a painted nonce waits for its mark too.
      const grouped = groupMarksBySwitch(readMarks(metricsPath));
      const group = grouped.bySwitch.get(switchId);
      const nonceMarked =
        nonce === null ||
        (grouped.byNonce.get(nonce) ?? []).some((r) => r.mark === SWITCH_MARK.NONCE_PAINTED);
      if (group && findMark(group.marks, SWITCH_MARK.SETTLED)) {
        settledAt ??= Date.now();
        // A nonce mark that never lands fails the sample's timing check; it
        // should not also cost every later switch the full deadline.
        if (nonceMarked || Date.now() - settledAt > 5_000) return switchId;
      }
    }
    await sleep(100);
  }
  return switchId;
}

/** One measured switch from the current front project to `target`, typed nonce included. */
async function timedSwitch(
  ctx: AppContext,
  metricsPath: string,
  from: Slot,
  target: Slot,
  kind: "warm" | "cold",
  consumed: Set<string>
): Promise<SwitchSample> {
  const nonce = `cv${kind[0]}${target.slot}x${Math.random().toString(36).slice(2, 8)}`;
  const probe = probeInstallScript(target.probePanelId, nonce);
  const preArm = await evaluateInProjectView<{ armed: boolean }>(ctx.app, target.projectId, probe);
  for (const r of readMarks(metricsPath)) {
    if (r.mark === SWITCH_MARK.MAIN_RECEIVED && r.meta?.switchId)
      consumed.add(String(r.meta.switchId));
  }
  await dispatchSwitch(from.page, target.projectId);
  expect(await waitForAttached(ctx.app, target.projectId, 30_000), `attached ${target.name}`).toBe(
    true
  );
  const page = await pageForProject(ctx.app, target.projectId);
  if (!preArm.found || !preArm.value?.armed) {
    await expect
      .poll(async () => Boolean(((await page.evaluate(probe).catch(() => null)) as any)?.armed), {
        timeout: 30_000,
      })
      .toBe(true);
  }
  let focusRescued = false;
  const focusDeadline = Date.now() + 5_000;
  while (!(await isProbeFocused(page, target.probePanelId)) && Date.now() < focusDeadline) {
    await sleep(20);
  }
  if (!(await isProbeFocused(page, target.probePanelId))) {
    focusRescued = true;
    await page
      .locator(`[data-panel-id="${target.probePanelId}"] ${SEL.terminal.xtermRows}`)
      .first()
      .click({ force: true });
    await expect
      .poll(() => isProbeFocused(page, target.probePanelId), { timeout: 5_000 })
      .toBe(true);
  }
  await page.keyboard.type(nonce);
  const nonceHit = await waitForProbeDone(page, 6_000);
  await page.keyboard.press("Control+U");
  const switchId = await waitForSwitchMarks(
    metricsPath,
    consumed,
    target.projectId,
    nonceHit ? nonce : null
  );
  if (switchId) consumed.add(switchId);
  const grouped = groupMarksBySwitch(readMarks(metricsPath));
  const group = switchId ? grouped.bySwitch.get(switchId) : undefined;
  const summary = group ? summarizeSample(group, grouped.byNonce.get(nonce) ?? []) : null;
  const { views } = await viewInventory(ctx.app);
  const view = views.find((v) => v.projectId === target.projectId);
  const newWebContents = view?.webContentsId !== target.webContentsId;
  if (newWebContents && view?.pid) {
    target.webContentsId = view.webContentsId;
    target.pid = view.pid;
  }
  target.page = page;
  return {
    kind,
    targetSlot: target.slot,
    switchId,
    actualCache: summary?.actualCache ?? null,
    anchorMark: summary?.anchorMark ?? null,
    revealMs: summary?.timings.intentToRevealedMs ?? NaN,
    noncePaintedMs: summary?.timings.intentToNoncePaintedMs ?? NaN,
    nonceHit,
    focusRescued,
    newWebContents,
  };
}

async function switchBack(ctx: AppContext, from: Slot, to: Slot): Promise<void> {
  await dispatchSwitch(from.page, to.projectId);
  expect(await waitForAttached(ctx.app, to.projectId, 30_000), `back to ${to.name}`).toBe(true);
  await sleep(1_500);
}

async function runSwitches(ctx: AppContext, slots: Slot[], metricsPath: string) {
  const source = slots[0]!;
  const samples: SwitchSample[] = [];
  const consumed = new Set<string>();
  for (let rep = 0; rep < SWITCH_REPS; rep++) {
    for (const target of slots.slice(1)) {
      const sample = await timedSwitch(ctx, metricsPath, source, target, "warm", consumed);
      samples.push(sample);
      console.log(
        `[cached-view] warm ${rep}/${target.slot}: ${sample.actualCache} reveal=${sample.revealMs.toFixed(0)}ms nonce=${sample.noncePaintedMs.toFixed(0)}ms`
      );
      await switchBack(ctx, target, source);
    }
  }
  const coldTarget = slots.at(-1)!;
  for (let i = 0; i < COLD_SWITCHES; i++) {
    const destroyed = await ctx.app.evaluate(
      (_electron, id) => (globalThis as any).__daintreeGetPvm().destroyView(id),
      coldTarget.projectId
    );
    expect(destroyed, "cold target view destroyed").toBe(true);
    await expect
      .poll(async () =>
        (await viewInventory(ctx.app)).views.some((v) => v.projectId === coldTarget.projectId)
      )
      .toBe(false);
    const sample = await timedSwitch(ctx, metricsPath, source, coldTarget, "cold", consumed);
    samples.push(sample);
    console.log(
      `[cached-view] cold ${i}: ${sample.actualCache} reveal=${sample.revealMs.toFixed(0)}ms nonce=${sample.noncePaintedMs.toFixed(0)}ms`
    );
    // The recreated view must own the same running agents.
    await expect
      .poll(
        () =>
          coldTarget.page.evaluate(
            (ids) => ids.every((id) => !!(window as any).__daintreeGetTerminalForE2E(id)),
            coldTarget.agentIds
          ),
        { timeout: 60_000 }
      )
      .toBe(true);
    await switchBack(ctx, coldTarget, source);
  }
  const of = (kind: "warm" | "cold", key: "revealMs" | "noncePaintedMs") =>
    samples
      .filter((s) => s.kind === kind)
      // A rescued sample waited out the focus deadline before the harness
      // clicked the pane, so its nonce time is the harness's, not the app's.
      .filter((s) => key === "revealMs" || !s.focusRescued)
      .map((s) => s[key]);
  const rescued = (kind: "warm" | "cold") =>
    samples.filter((s) => s.kind === kind && s.focusRescued).length;
  const warmRevealByTarget: Record<string, LatencySummary> = {};
  for (const target of slots.slice(1)) {
    warmRevealByTarget[target.slot] = latencySummary(
      samples
        .filter((s) => s.kind === "warm" && s.targetSlot === target.slot)
        .map((s) => s.revealMs)
    );
  }
  return {
    samples,
    summary: {
      warm: {
        reveal: latencySummary(of("warm", "revealMs")),
        nonce: latencySummary(of("warm", "noncePaintedMs")),
        focusRescued: rescued("warm"),
        revealByTarget: warmRevealByTarget,
      },
      cold: {
        reveal: latencySummary(of("cold", "revealMs")),
        nonce: latencySummary(of("cold", "noncePaintedMs")),
        focusRescued: rescued("cold"),
      },
    },
  };
}

// ── Soak ─────────────────────────────────────────────────

async function runSoak(ctx: AppContext, slots: Slot[]) {
  const points: Record<string, Array<{ t: number; y: number }>> = {};
  const startedAt = Date.now();
  while (Date.now() - startedAt < SOAK_MINUTES * 60_000) {
    await assertTopology(ctx.app, slots, "soak");
    const footprints = footprintsKb(slots.map((s) => s.pid));
    const hours = (Date.now() - startedAt) / 3_600_000;
    for (const s of slots) {
      const kb = footprints.get(s.pid);
      if (kb != null) (points[String(s.slot)] ??= []).push({ t: hours, y: kb / 1024 });
    }
    await sleep(SOAK_SAMPLE_MS);
  }
  const slopeMbPerHourBySlot: Record<string, number | null> = {};
  for (const [slot, series] of Object.entries(points))
    slopeMbPerHourBySlot[slot] = olsSlope(series);
  return { minutes: SOAK_MINUTES, slopeMbPerHourBySlot, points };
}

// ── Correctness smoke ────────────────────────────────────

/** Stops every agent, then reveals each one and compares its last visible line. */
async function runSmoke(ctx: AppContext, slots: Slot[], stopDir: string) {
  for (const s of slots) {
    for (const id of s.agentIds) await writeStateToken(s.page, id, "idle");
  }
  const records = new Map<string, TuiStopRecord>();
  await expect
    .poll(
      () => {
        for (const s of slots) {
          for (const id of s.agentIds) {
            const file = path.join(stopDir, `${id}.json`);
            if (!records.has(id) && existsSync(file)) {
              records.set(id, JSON.parse(readFileSync(file, "utf8")) as TuiStopRecord);
            }
          }
        }
        return records.size;
      },
      { timeout: 60_000, message: "every agent recorded its last line under its pane id" }
    )
    .toBe(slots.length * AGENTS);

  const smoke: Array<{
    slot: number;
    terminalId: string;
    expected: string;
    actual: string | null;
    ok: boolean;
    diagnostics?: unknown;
  }> = [];
  let front = slots[0]!;
  for (const s of slots) {
    if (s !== front) {
      await switchBack(ctx, front, s);
      s.page = await pageForProject(ctx.app, s.projectId);
      front = s;
    }
    for (const [i, wt] of s.worktrees.entries()) {
      const id = s.agentIds[i]!;
      const expected = records.get(id)!.lastLine;
      await s.page.evaluate((wtId) => (window as any).electron.worktree.setActive(wtId), wt.id);
      await expect(
        s.page.locator(`[data-panel-id="${id}"][data-panel-location="grid"]`)
      ).toBeVisible({
        timeout: T_LONG,
      });
      const lastVisible = () =>
        s.page.evaluate((id) => {
          const term = (window as any).__daintreeGetTerminalForE2E(id);
          const buffer = term?.buffer.active;
          if (!buffer) return null;
          for (let row = buffer.viewportY + term.rows - 1; row >= buffer.viewportY; row--) {
            const text = buffer.getLine(row)?.translateToString(true).trim();
            if (text) return text;
          }
          return null;
        }, id);
      let actual: string | null = null;
      try {
        await expect
          .poll(async () => (actual = await lastVisible()), { timeout: 15_000 })
          .toBe(expected);
      } catch {
        // Recorded and asserted below with every pane's result.
      }
      const ok = actual === expected;
      // A miss says whether the host mirror held the line the pane is missing.
      const diagnostics = ok
        ? undefined
        : await s.page.evaluate(async (id) => {
            const term = (window as any).__daintreeGetTerminalForE2E(id);
            const buffer = term?.buffer.active;
            const tail: string[] = [];
            for (
              let row = Math.max(0, (buffer?.length ?? 0) - 6);
              row < (buffer?.length ?? 0);
              row++
            ) {
              tail.push(buffer.getLine(row)?.translateToString(true) ?? "");
            }
            const snapshot = await (window as any).electron.terminal.getSerializedState(id);
            const hostTail = String(snapshot?.data ?? "")
              .split(/\r?\n/)
              .map((line: string) =>
                line
                  .replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, "g"), "")
                  .trim()
              )
              .filter(Boolean)
              .slice(-3);
            return {
              bufferLength: buffer?.length ?? null,
              viewportY: buffer?.viewportY ?? null,
              baseY: buffer?.baseY ?? null,
              rows: term?.rows ?? null,
              tail,
              hostTail,
            };
          }, id);
      smoke.push({ slot: s.slot, terminalId: id, expected, actual, ok, diagnostics });
    }
  }
  return { records: [...records.values()], smoke };
}

// ── The benchmark ────────────────────────────────────────

const perfDescribe =
  process.env.RUN_PERF_CACHED_PROJECT_STREAMING === "1" && process.platform === "darwin"
    ? test.describe.serial
    : test.describe.skip;

perfDescribe("Perf: cached project views while their agents stream", () => {
  for (const tier of TIERS) {
    const streams = WORKLOAD === "plain" ? "plain terminals" : "agents";
    test(`${CACHED} cached x ${AGENTS} ${streams} at ${tier.name}`, async () => {
      test.setTimeout(3_600_000 + SOAK_MINUTES * 60_000);
      await runTier(tier);
    });
  }
});

async function runTier(tier: RateTier): Promise<void> {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "daintree-cached-view-"));
  const stopDir = path.join(scratch, "stops");
  mkdirSync(stopDir);
  const metricsPath = path.join(scratch, "perf-marks.ndjson");
  const fixtures: Fixture[] = [];
  let ctx: AppContext | undefined;
  const cdps = new Map<number, CDPSession>();
  try {
    const sampler = compileSampler(scratch);
    for (let i = 0; i <= CACHED; i++) {
      fixtures.push(
        prepareFixture(AGENTS, 150, {
          framesPerSec: tier.framesPerSec,
          linesPerFrame: tier.linesPerFrame,
          stopDir,
        })
      );
    }
    // Every fixture writes the same fake CLI; the first one's bin dir serves all.
    ctx = await launchFanoutApp(fixtures[0]!, {
      headed: HEADED,
      windowSize: WINDOW_SIZE,
      env: {
        DAINTREE_PERF_CAPTURE: "1",
        DAINTREE_PERF_METRICS_FILE: metricsPath,
        DAINTREE_E2E_SYSTEM_AVAILABLE_MEMORY_MB: "40000",
        DAINTREE_CACHED_VIEW_PLAIN_DELIVERY: PLAIN_DELIVERY_ROLLBACK ? "1" : "0",
        DAINTREE_CACHED_VIEW_AGENT_DELIVERY: AGENT_DELIVERY_ROLLBACK ? "1" : "0",
      },
    });
    stateTokens = [];
    await installStateRecorder(ctx.app);
    const slots = await setupSlots(ctx, fixtures, stopDir);
    await sleep(SETTLE_MS);
    await assertTopology(ctx.app, slots, "settled");

    const webgl = await slots[0]!.page.evaluate(
      (id) => (window as any).__daintreeGetTerminalWebGLState?.(id)?.active ?? null,
      slots[0]!.agentIds[0]!
    );
    for (const s of slots) {
      await installRendererCounters(s.page, [...s.agentIds, s.probePanelId]);
      const cdp = await s.page.context().newCDPSession(s.page);
      await cdp.send("Performance.enable");
      cdps.set(s.slot, cdp);
    }
    await installMainProbe(
      ctx.app,
      slots.map((s) => s.webContentsId)
    );

    const evidence = [];
    const windowSpan = { from: Date.now(), to: 0 };
    for (let i = 0; i < WINDOWS; i++) {
      evidence.push(await measureWindow(ctx, slots, cdps, sampler, i, stopDir));
    }
    windowSpan.to = Date.now();
    const soak = SOAK_MINUTES > 0 ? await runSoak(ctx, slots) : null;

    for (const cdp of cdps.values()) await cdp.detach().catch(() => {});
    cdps.clear();
    await disposeMainProbe(ctx.app);
    for (const s of slots) {
      await s.page.evaluate(() => (window as any).__cachedViewBench?.dispose()).catch(() => {});
    }

    const switches =
      SWITCH_REPS > 0 || COLD_SWITCHES > 0 ? await runSwitches(ctx, slots, metricsPath) : null;
    const { records, smoke } = await runSmoke(ctx, slots, stopDir);
    const agentStates = stateParity(
      WORKLOAD === "agent"
        ? await waitForIdleTransitions(ctx.app)
        : await readStateRecorder(ctx.app),
      stateTokens,
      new Set(slots.flatMap((s) => s.agentIds)),
      windowSpan
    );

    const versions = await ctx.app.evaluate(() => ({
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      v8: process.versions.v8,
    }));
    const cachedHalves = evidence.flatMap((e) =>
      e.halves.filter((h) => h.slot !== 0).map((h) => ({ window: e.result.index, ...h }))
    );
    const streamed = (h: (typeof cachedHalves)[number]) =>
      h.first.bytes > 0 && h.second.bytes > 0 && h.first.parsed > 0 && h.second.parsed > 0;
    const silent = (h: (typeof cachedHalves)[number]) =>
      h.first.bytes === 0 && h.second.bytes === 0 && h.first.parsed === 0 && h.second.parsed === 0;
    // A silent pane counts only beside proof its program kept printing.
    const produced = (h: (typeof cachedHalves)[number]) =>
      (h.first.produced ?? 0) > 0 && (h.second.produced ?? 0) > 0;
    const integrity = {
      cachedIngressBothHalves: cachedHalves.every(streamed),
      cachedRelayEveryWindow: evidence.every((e) =>
        slots.slice(1).every((s) => (e.relayBySlot[s.slot] ?? 0) > 0)
      ),
      cachedSilentBothHalves: cachedHalves.every(silent),
      cachedRelayNone: evidence.every((e) =>
        slots.slice(1).every((s) => (e.relayBySlot[s.slot] ?? 0) === 0)
      ),
      cachedProducersStreamed: cachedHalves.every(produced),
      // Every agent was recorded working, then leaving working after its IDLE
      // token: without that, the parity record says nothing about either arm.
      agentStatesRecorded:
        WORKLOAD === "plain" ||
        (agentStates.afterIdleMissing === 0 && agentStates.agentsSettled === agentStates.agents),
      smokeOk: smoke.every((r) => r.ok),
      warmSwitchesWarm: (switches?.samples ?? [])
        .filter((s) => s.kind === "warm")
        .every((s) => s.actualCache === "warm" && !s.newWebContents),
      coldSwitchesCold: (switches?.samples ?? [])
        .filter((s) => s.kind === "cold")
        .every((s) => s.actualCache === "cold" && s.newWebContents),
      noncesPainted: (switches?.samples ?? []).every((s) => s.nonceHit),
      switchTimingsComplete: (switches?.samples ?? []).every(
        (s) => Number.isFinite(s.revealMs) && (s.focusRescued || Number.isFinite(s.noncePaintedMs))
      ),
    };
    // A run whose apparatus failed still writes its evidence, but the compare
    // refuses it: a broken run reads as a cheap one.
    const valid =
      integrity.smokeOk &&
      integrity.agentStatesRecorded &&
      integrity.warmSwitchesWarm &&
      integrity.coldSwitchesCold &&
      integrity.noncesPainted &&
      integrity.switchTimingsComplete &&
      (EXPECT_INGRESS
        ? integrity.cachedIngressBothHalves && integrity.cachedRelayEveryWindow
        : integrity.cachedSilentBothHalves &&
          integrity.cachedRelayNone &&
          integrity.cachedProducersStreamed === true);
    const result: CachedStreamingResult & Record<string, unknown> = {
      schema: RESULT_SCHEMA,
      label: LABEL,
      createdAt: new Date().toISOString(),
      gitHead: gitHead(),
      versions,
      machine: {
        platform: process.platform,
        release: os.release(),
        cpu: os.cpus()[0]?.model ?? null,
        cores: os.cpus().length,
        memoryGb: Math.round(os.totalmem() / 2 ** 30),
      },
      config: {
        rate: tier,
        cachedProjects: CACHED,
        agentsPerProject: AGENTS,
        windows: WINDOWS,
        windowMs: WINDOW_MS,
        switchReps: SWITCH_REPS,
        coldSwitches: COLD_SWITCHES,
        soakMinutes: SOAK_MINUTES,
        headed: HEADED,
        windowSize: WINDOW_SIZE,
        webglRequested: true,
        webglActiveOnVisibleAgent: webgl,
        lagResolutionMs: LAG_RESOLUTION_MS,
        // Both stay on for every window, so they are part of what each window
        // costs: the lag histogram's timer wakes Main 1000/resolution times a
        // second, and perf capture appends sampled marks for the switch timing.
        mainLagTimerHz: 1000 / LAG_RESOLUTION_MS,
        perfCapture: true,
        expectIngress: EXPECT_INGRESS,
        workload: WORKLOAD,
        plainDeliveryRollback: PLAIN_DELIVERY_ROLLBACK,
        agentDeliveryRollback: AGENT_DELIVERY_ROLLBACK,
      },
      topology: {
        mainPid: ctx.app.process().pid,
        slots: slots.map((s) => ({
          slot: s.slot,
          role: s.slot === 0 ? "visible" : "cached",
          projectId: s.projectId,
          agentIds: s.agentIds,
          probePanelId: s.probePanelId,
        })),
        processTree: listAppTree(ctx.app.process().pid!).length,
      },
      windows: evidence.map((e) => e.result),
      windowEvidence: evidence.map((e) => ({
        index: e.result.index,
        halves: e.halves,
        relayBySlot: e.relayBySlot,
        hiddenViewSkipPulsesBySlot: e.skipsBySlot,
        rendererState: e.rendererState,
      })),
      switches: switches?.summary ?? null,
      switchSamples: switches?.samples ?? [],
      soak,
      stopRecords: records,
      smoke,
      agentStates,
      integrity,
      valid,
    };
    result.headline = headlineMetrics(result);
    mkdirSync(OUTPUT_DIR, { recursive: true });
    const outFile = path.join(
      OUTPUT_DIR,
      `${LABEL}-${tier.name}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`
    );
    if (existsSync(metricsPath)) {
      copyFileSync(metricsPath, outFile.replace(/\.json$/, ".marks.ndjson"));
    }
    writeFileSync(
      outFile,
      JSON.stringify(
        result,
        (_k, v) => (typeof v === "number" && !Number.isFinite(v) ? null : v),
        2
      )
    );
    console.log(`[cached-view] ${tier.name}: ${JSON.stringify(integrity)} -> ${outFile}`);

    // Apparatus invariants. Costs are reported, never gated.
    expect(
      smoke.filter((r) => !r.ok),
      "every revealed agent shows its last emitted line"
    ).toEqual([]);
    expect(integrity.warmSwitchesWarm, "warm switches stayed warm on the same view").toBe(true);
    expect(integrity.coldSwitchesCold, "forced-cold switches were cold").toBe(true);
    expect(integrity.noncesPainted, "every switch nonce painted").toBe(true);
    expect(
      (switches?.samples ?? []).filter(
        (s) =>
          !Number.isFinite(s.revealMs) || (!s.focusRescued && !Number.isFinite(s.noncePaintedMs))
      ),
      "every switch has its reveal and nonce timings"
    ).toEqual([]);
    if (EXPECT_INGRESS) {
      expect(
        cachedHalves.filter((h) => !streamed(h)),
        "every cached agent's output arrives and parses in both halves of every window"
      ).toEqual([]);
      expect(integrity.cachedRelayEveryWindow, "Main relayed output to every cached view").toBe(
        true
      );
    } else {
      expect(
        cachedHalves.filter((h) => !silent(h)),
        "no cached pane receives or parses output in either half of any window"
      ).toEqual([]);
      expect(integrity.cachedRelayNone, "Main relayed nothing to any cached view").toBe(true);
      expect(
        cachedHalves.filter((h) => !produced(h)),
        "every cached pane's program kept printing in both halves of every window"
      ).toEqual([]);
    }
  } finally {
    for (const cdp of cdps.values()) await cdp.detach().catch(() => {});
    if (ctx?.app) {
      await disposeMainProbe(ctx.app);
      await closeApp(ctx.app);
    }
    for (const fixture of fixtures) fixture.cleanup();
    rmSync(scratch, { recursive: true, force: true });
  }
}
