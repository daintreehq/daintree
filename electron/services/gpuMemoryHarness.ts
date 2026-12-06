/**
 * GPU memory harness (#18370) — which project views the shared GPU process's
 * IOSurface memory belongs to: the one on screen, or the cached ones nobody
 * can see.
 *
 * Playwright cannot measure this. It sends `Emulation.setFocusEmulationEnabled`
 * to every page it attaches to, which keeps every renderer user-visible, so a
 * cached view is never hidden from Chromium and holds its compositor memory for
 * as long as Playwright is attached. This harness boots the real app with no
 * debugger client of its own, in the background-window mode (mapped, opacity 0,
 * never activated or focused), opens a fixture of projects with grid terminals
 * through the production switch, and reads the GPU process at fixed offsets
 * after the last switch, then again after the cached views are destroyed.
 *
 * It reports; it does not judge. The run fails only when the fixture did not
 * materialise as requested or a reading cannot be what it claims to be — a
 * cached view whose document still reports visible, or a GPU process that was
 * replaced mid-run.
 */

import { app, contentTracing, screen, type BrowserWindow, type WebContentsView } from "electron";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ProjectViewManager } from "../window/ProjectViewManager.js";
import { getPtyClient, getWorkspaceClientRef } from "../window/serviceRefs.js";
import { projectStore } from "./ProjectStore.js";
import { store } from "../store.js";
import { formatErrorMessage } from "../../shared/utils/errorMessage.js";
import {
  createFixtureRepo,
  liveTerminalsByProject,
  projectState,
  switchToProject,
  waitFor,
  waitForApp,
  withTimeout,
  type FixtureProject,
} from "./idleHarness.js";
import {
  categoryDirty,
  checkViews,
  GPU_MEMORY_HARNESS_CONFIG_ENV,
  median,
  parseFootprintJson,
  parseGpuMemoryHarnessConfig,
  parseVmmapSummary,
  parseMemoryInfraTrace,
  allocatorSizes,
  groupSharedImages,
  toMb,
  topAllocators,
  topCategories,
  type FootprintReading,
  type GpuMemoryHarnessConfig,
  type ViewObservation,
} from "./gpuMemoryHarnessMeasurement.js";

const execFileAsync = promisify(execFile);

export const GPU_MEMORY_HARNESS_LOG_PREFIX = "[GPU-MEMORY-HARNESS]";
export const GPU_MEMORY_HARNESS_RESULT_SCHEMA = 1;

const TERMINALS_TIMEOUT_MS = 90_000;
const RENDERER_SCRIPT_TIMEOUT_MS = 3_000;
const TOOL_TIMEOUT_MS = 60_000;
const READING_GAP_MS = 1_000;
/** Lets a freshly shown project lay out, attach WebGL and paint its output. */
const PROJECT_PAINT_SETTLE_MS = 4_000;
const BOOT_SETTLE_MS = 5_000;
const CLEANUP_KILL_TIMEOUT_MS = 10_000;
const MEMORY_INFRA_DUMP_MS = 2_500;
/** Electron can leave a trace's stop pending when its endpoint fails to write. */
const TRACING_TIMEOUT_MS = 15_000;
/** How late a sample may start against its dwell label. */
const DWELL_TOLERANCE_MS = 5_000;

/**
 * Set once a trace start or stop outlives its timeout. The operation is still
 * pending inside Electron, so a later recording could overlap it.
 */
let tracingStalled = false;

async function tracingStep<T>(operation: Promise<T>, message: string): Promise<T> {
  try {
    return await withTimeout(operation, TRACING_TIMEOUT_MS, message);
  } catch (error) {
    if (error instanceof Error && error.message === message) tracingStalled = true;
    throw error;
  }
}
/** A periodic dump can miss the GPU process inside one window; one retry covers it. */
const MEMORY_INFRA_ATTEMPTS = 2;
const FIXTURE_SHELL = "/bin/sh";

/**
 * A screenful of plain text per terminal, so every pane has painted glyphs in
 * its WebGL atlas and drawing buffer before its project is cached. No fork per
 * line: the shell's own loop.
 */
const FILL_COMMAND =
  'i=0; while [ $i -lt 400 ]; do echo "gpu-memory-harness $i abcdefghijklmnopqrstuvwxyz ABCDEFGHIJKLMNOPQRSTUVWXYZ 0123456789"; i=$((i+1)); done\r';

/**
 * Per-view probe through Blink script execution, not CDP: a debugger client
 * would be exactly the attachment that keeps views visible. Counts the
 * canvases xterm's WebGL renderer adds; the DOM renderer adds none.
 */
const VIEW_PROBE_JS = `(() => ({
  visibilityState: document.visibilityState,
  xtermCount: document.querySelectorAll(".xterm").length,
  webglCanvases: document.querySelectorAll(".xterm-screen canvas").length,
  devicePixelRatio: window.devicePixelRatio,
}))()`;

interface ViewProbe {
  visibilityState: string;
  xtermCount: number;
  webglCanvases: number;
  devicePixelRatio: number;
}

function log(message: string, ...args: unknown[]): void {
  // console.error, not console.log: production builds strip console.log.
  console.error(`${GPU_MEMORY_HARNESS_LOG_PREFIX} ${message}`, ...args);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.max(0, ms));
    timer.unref();
  });
}

function gpuPid(): number | null {
  return app.getAppMetrics().find((metric) => metric.type === "GPU")?.pid ?? null;
}

async function readFootprints(pids: readonly number[], dir: string) {
  const file = path.join(dir, `footprint-${Date.now()}.json`);
  try {
    await execFileAsync("footprint", ["-f", "bytes", "-j", file, ...pids.map(String)], {
      timeout: TOOL_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    });
    return parseFootprintJson(await readFile(file, "utf8"));
  } finally {
    await rm(file, { force: true }).catch(() => {});
  }
}

async function readVmmapIOSurface(pid: number) {
  try {
    const { stdout } = await execFileAsync("vmmap", ["-summary", String(pid)], {
      timeout: TOOL_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
    });
    const rows = parseVmmapSummary(stdout);
    const pick = (name: string) => {
      const row = rows.get(name);
      return row
        ? {
            virtualMb: toMb(row.virtual),
            residentMb: toMb(row.resident),
            dirtyMb: toMb(row.dirty),
            regions: row.regions,
          }
        : null;
    };
    return {
      IOSurface: pick("IOSurface"),
      "IOAccelerator (graphics)": pick("IOAccelerator (graphics)"),
      IOAccelerator: pick("IOAccelerator"),
      TOTAL: pick("TOTAL"),
    };
  } catch (error) {
    return { error: formatErrorMessage(error, "vmmap failed").slice(0, 300) };
  }
}

/**
 * One detailed MemoryInfra dump, read for the GPU process's shared images by
 * purpose and client. `views` maps a renderer pid to its fixture project so the
 * report names projects rather than pids.
 */
async function captureMemoryInfra(
  dir: string,
  keepDir: string | null,
  label: string,
  gpu: number,
  views: readonly ViewSample[]
) {
  if (tracingStalled) return { error: "an earlier trace never finished, so tracing is off" };
  const file = path.join(dir, `memory-infra-${Date.now()}.pftrace`);
  try {
    const start = contentTracing.startRecording({
      included_categories: ["disabled-by-default-memory-infra"],
      excluded_categories: ["*"],
      memory_dump_config: { triggers: [{ mode: "detailed", periodic_interval_ms: 1_000 }] },
    } as Electron.TraceConfig);
    await tracingStep(start, "tracing did not start").catch((error: unknown) => {
      // A start that lands after its timeout would trace for the rest of the run.
      void start.then(() => contentTracing.stopRecording(file)).catch(() => {});
      throw error;
    });
    try {
      await delay(MEMORY_INFRA_DUMP_MS);
    } finally {
      // A start that timed out may still begin later; stopping is what ends it.
      await tracingStep(contentTracing.stopRecording(file), "tracing did not stop");
    }
    if (keepDir) {
      await mkdir(keepDir, { recursive: true });
      const name = `${label.replace(/[^\w.-]+/g, "_")}-${Date.now()}.pftrace`;
      await copyFile(file, path.join(keepDir, name));
    }
    const byPid = parseMemoryInfraTrace(new Uint8Array(await readFile(file)));
    const gpuNodes = byPid.get(gpu);
    if (!gpuNodes?.length)
      return { error: "the trace has no MemoryInfra snapshot of the GPU process" };
    const projectByPid = new Map(
      views.filter((v) => v.pid !== null).map((v) => [v.pid!, `p${v.project}:${v.state}`])
    );
    return {
      allocatorsMb: Object.fromEntries(
        topAllocators(allocatorSizes(gpuNodes)).map(([name, bytes]) => [name, toMb(bytes)])
      ),
      sharedImages: groupSharedImages(gpuNodes).map((group) => ({
        type: group.type,
        kind: group.kind,
        client:
          group.clientPid === null
            ? "browser"
            : (projectByPid.get(group.clientPid) ?? `pid ${group.clientPid}`),
        count: group.count,
        mb: toMb(group.bytes),
      })),
    };
  } catch (error) {
    return { error: formatErrorMessage(error, "memory-infra capture failed").slice(0, 300) };
  } finally {
    await rm(file, { force: true }).catch(() => {});
  }
}

async function captureMemoryInfraWithRetry(
  ctx: SampleContext,
  label: string,
  views: readonly ViewSample[]
) {
  let report = await captureMemoryInfra(ctx.toolDir, ctx.config.traceDir, label, ctx.gpuPid, views);
  for (
    let attempt = 1;
    attempt < MEMORY_INFRA_ATTEMPTS && "error" in report && !tracingStalled;
    attempt++
  ) {
    report = await captureMemoryInfra(ctx.toolDir, ctx.config.traceDir, label, ctx.gpuPid, views);
  }
  return report;
}

interface ViewSample extends ViewObservation {
  xtermCount: number | null;
  webglCanvases: number | null;
  devicePixelRatio: number | null;
  footprintMb: number | null;
  iosurfaceMb: number | null;
}

async function probeView(wc: Electron.WebContents): Promise<ViewProbe | null> {
  if (wc.isDestroyed()) return null;
  return withTimeout(
    wc.executeJavaScript(VIEW_PROBE_JS, true) as Promise<ViewProbe>,
    RENDERER_SCRIPT_TIMEOUT_MS,
    "view probe timed out"
  ).catch(() => null);
}

interface SampleContext {
  config: GpuMemoryHarnessConfig;
  pvm: ProjectViewManager;
  projects: readonly FixtureProject[];
  toolDir: string;
  startedAtMs: number;
  gpuPid: number;
}

async function takeSample(
  ctx: SampleContext,
  label: string,
  expected: { active: number; cached: number },
  memoryInfra: boolean,
  dueAtMs: number | null = null
) {
  const atMs = Date.now();
  const failures: string[] = [];
  // Judged at the start, on the monotonic clock: a previous sample that ran
  // long makes this one late; its own probes and readings don't.
  const lateMs = dueAtMs === null ? null : Math.round(performance.now() - dueAtMs);
  if (lateMs !== null && lateMs > DWELL_TOLERANCE_MS) {
    failures.push(`${label}: started ${lateMs}ms after its dwell`);
  }
  const pid = gpuPid();
  if (pid !== ctx.gpuPid) {
    failures.push(`${label}: GPU process changed (${ctx.gpuPid} -> ${pid ?? "none"})`);
  }

  const entries = ctx.projects.map((project) => ({
    project,
    entry: ctx.pvm.getAllViews().find((view) => view.projectId === project.id) ?? null,
  }));
  const views: ViewSample[] = [];
  for (const { project, entry } of entries) {
    if (!entry || entry.view.webContents.isDestroyed()) {
      views.push({
        project: project.index + 1,
        state: entry ? entry.state : "none",
        pid: null,
        visibilityState: null,
        xtermCount: null,
        webglCanvases: null,
        devicePixelRatio: null,
        footprintMb: null,
        iosurfaceMb: null,
      });
      continue;
    }
    const wc = entry.view.webContents;
    const probe = await probeView(wc);
    views.push({
      project: project.index + 1,
      state: entry.state,
      pid: wc.getOSProcessId(),
      visibilityState: probe?.visibilityState ?? null,
      xtermCount: probe?.xtermCount ?? null,
      webglCanvases: probe?.webglCanvases ?? null,
      devicePixelRatio: probe?.devicePixelRatio ?? null,
      footprintMb: null,
      iosurfaceMb: null,
    });
  }
  failures.push(
    ...checkViews(
      label,
      expected,
      views.filter((view) => view.state !== "none")
    )
  );

  const rendererPids = views.map((view) => view.pid).filter((p): p is number => p !== null);
  const gpuReadings: FootprintReading[] = [];
  const rendererReadings = new Map<number, FootprintReading[]>();
  for (let i = 0; i < ctx.config.readings; i++) {
    if (i > 0) await delay(READING_GAP_MS);
    const readings = await readFootprints([ctx.gpuPid, ...rendererPids], ctx.toolDir);
    const gpu = readings.get(ctx.gpuPid);
    if (gpu) gpuReadings.push(gpu);
    for (const rendererPid of rendererPids) {
      const reading = readings.get(rendererPid);
      if (reading) {
        const list = rendererReadings.get(rendererPid) ?? [];
        list.push(reading);
        rendererReadings.set(rendererPid, list);
      }
    }
  }
  if (gpuReadings.length !== ctx.config.readings) {
    failures.push(
      `${label}: read the GPU footprint ${gpuReadings.length} of ${ctx.config.readings} times`
    );
  }
  for (const view of views) {
    const list = view.pid === null ? [] : (rendererReadings.get(view.pid) ?? []);
    view.footprintMb = toMb(median(list.map((r) => r.physFootprint)));
    view.iosurfaceMb = toMb(median(list.map((r) => categoryDirty(r, "IOSurface"))));
  }

  const vmmap = await readVmmapIOSurface(ctx.gpuPid);
  const memoryInfraReport = memoryInfra
    ? await captureMemoryInfraWithRetry(ctx, label, views)
    : null;
  if (memoryInfraReport && "error" in memoryInfraReport) {
    failures.push(`${label}: ${memoryInfraReport.error}`);
  }

  const sample = {
    label,
    atMs,
    sinceStartMs: atMs - ctx.startedAtMs,
    lateMs,
    gpu: {
      pid: ctx.gpuPid,
      footprintMb: toMb(median(gpuReadings.map((r) => r.physFootprint))),
      footprintReadingsMb: gpuReadings.map((r) => toMb(r.physFootprint)),
      peakMb: toMb(median(gpuReadings.map((r) => r.physFootprintPeak ?? Number.NaN))),
      iosurfaceDirtyMb: toMb(median(gpuReadings.map((r) => categoryDirty(r, "IOSurface")))),
      iosurfaceRegions: median(gpuReadings.map((r) => r.categories.IOSurface?.regions ?? 0)),
      ioAcceleratorDirtyMb: toMb(median(gpuReadings.map((r) => categoryDirty(r, "IOAccelerator")))),
      // One reading's breakdown, so the categories add up to one footprint.
      categoriesMb: gpuReadings[0]
        ? Object.fromEntries(topCategories(gpuReadings[0]).map(([name, b]) => [name, toMb(b)]))
        : null,
      vmmap,
    },
    views,
    efficiencyFreeze: ctx.pvm.efficiencyFreezeEnabled,
    memoryInfra: memoryInfraReport,
  };
  log(
    "SAMPLE %s gpu=%sMB iosurface=%sMB regions=%s vmmapIOSurfaceResident=%sMB views=%s",
    label,
    String(sample.gpu.footprintMb),
    String(sample.gpu.iosurfaceDirtyMb),
    String(sample.gpu.iosurfaceRegions),
    String("IOSurface" in vmmap && vmmap.IOSurface ? (vmmap.IOSurface.residentMb ?? "?") : "?"),
    views
      .map(
        (v) =>
          `p${v.project}:${v.state}/${v.visibilityState ?? "?"}/gl${v.webglCanvases ?? "?"}/${v.footprintMb ?? "?"}MB`
      )
      .join(",")
  );
  return { sample, failures };
}

async function buildFixture(
  config: GpuMemoryHarnessConfig,
  pvm: ProjectViewManager,
  appView: WebContentsView,
  tempRoot: string,
  projects: FixtureProject[]
): Promise<Array<{ project: number; probe: ViewProbe | null }>> {
  const pty = getPtyClient();
  if (!pty) throw new Error("no PTY client");
  for (let index = 0; index <= config.cachedViews; index++) {
    const repoPath = await createFixtureRepo(tempRoot, `project-${index + 1}`);
    const project = await projectStore.addProject(repoPath);
    // addProject creates a closed row; hydration skips closed projects.
    projectStore.updateProjectStatus(project.id, "background");
    const fixture: FixtureProject = {
      index,
      id: project.id,
      path: repoPath,
      terminals: config.terminalsPerProject,
    };
    projects.push(fixture);
    const settings = await projectStore.getProjectSettings(project.id);
    await projectStore.saveProjectSettings(project.id, {
      ...settings,
      terminalSettings: { ...settings.terminalSettings, shell: FIXTURE_SHELL },
    });
    await projectStore.saveProjectState(project.id, projectState(fixture));
  }

  // The view cap counts the active view. Pressure eviction stays live, and a
  // view it takes fails the run at the next sample.
  const limit = Math.max(1, projects.length);
  const terminalConfig = store.get("terminalConfig");
  store.set("terminalConfig", { ...terminalConfig, cachedProjectViews: limit });
  pvm.setCachedViewLimit(limit);

  const painted: Array<{ project: number; probe: ViewProbe | null }> = [];
  // Last project first, so project 1 ends active and the rest are cached.
  for (const project of [...projects].reverse()) {
    await switchToProject(pvm, appView, project);
    const live = await waitFor(
      async () => {
        const inventory = await liveTerminalsByProject(pty, projects);
        return !inventory.degraded && inventory.counts[project.index] === project.terminals
          ? inventory
          : null;
      },
      TERMINALS_TIMEOUT_MS,
      `project ${project.index + 1}'s ${project.terminals} terminals`
    );
    for (const terminal of live.byProject.get(project.id) ?? []) {
      pty.write(terminal.id, FILL_COMMAND);
    }
    await delay(PROJECT_PAINT_SETTLE_MS);
    const entry = pvm.getAllViews().find((view) => view.projectId === project.id);
    const probe = entry ? await probeView(entry.view.webContents) : null;
    painted.push({ project: project.index + 1, probe });
    log(
      "opened project %d: xterm=%s webglCanvases=%s visibility=%s",
      project.index + 1,
      String(probe?.xtermCount ?? "?"),
      String(probe?.webglCanvases ?? "?"),
      probe?.visibilityState ?? "?"
    );
  }
  return painted;
}

function environmentReport(win: BrowserWindow) {
  const bounds = win.getBounds();
  const display = screen.getDisplayMatching(bounds);
  const [contentWidth, contentHeight] = win.getContentSize();
  return {
    platform: process.platform,
    arch: process.arch,
    osRelease: os.release(),
    cpu: os.cpus()[0]?.model ?? null,
    totalMemGb: Math.round(os.totalmem() / 1024 ** 3),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    gpuFeatureStatus: app.getGPUFeatureStatus(),
    window: { contentWidth, contentHeight, opacity: win.getOpacity() },
    display: {
      scaleFactor: display.scaleFactor,
      width: display.size.width,
      height: display.size.height,
    },
    forcedScaleFactor: app.commandLine.getSwitchValue("force-device-scale-factor") || null,
  };
}

async function teardownFixture(projects: readonly FixtureProject[], tempRoot: string | null) {
  const pty = getPtyClient();
  for (const project of projects) {
    try {
      if (pty) {
        await withTimeout(pty.killByProject(project.id), CLEANUP_KILL_TIMEOUT_MS, "kill timed out");
      }
    } catch {
      // best-effort
    }
    try {
      await projectStore.removeProject(project.id);
    } catch {
      // best-effort
    }
  }
  if (!tempRoot) return;
  await rm(tempRoot, { recursive: true, force: true }).catch((error: unknown) => {
    log("WARN — could not remove %s: %s", tempRoot, formatErrorMessage(error, "unknown"));
  });
}

export async function runGpuMemoryHarness(
  win: BrowserWindow,
  pvm: ProjectViewManager,
  appView: WebContentsView
): Promise<boolean> {
  const parsed = parseGpuMemoryHarnessConfig(process.env[GPU_MEMORY_HARNESS_CONFIG_ENV]);
  if ("errors" in parsed) {
    for (const error of parsed.errors) log("FAILED — config: %s", error);
    return false;
  }
  const config = parsed.config;
  let tempRoot: string | null = null;
  let toolDir: string | null = null;
  const projects: FixtureProject[] = [];

  try {
    await waitForApp();
    win.setContentSize(config.contentWidth, config.contentHeight);
    await delay(BOOT_SETTLE_MS);
    const pid = gpuPid();
    if (pid === null) {
      log("FAILED — no GPU process; hardware acceleration is off");
      return false;
    }
    log("CHECK: app ready — OK (gpu pid %d)", pid);

    tempRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "daintree-gpu-harness-")));
    toolDir = await mkdtemp(path.join(os.tmpdir(), "daintree-gpu-harness-tools-"));
    const ctx: SampleContext = {
      config,
      pvm,
      projects,
      toolDir,
      startedAtMs: Date.now(),
      gpuPid: pid,
    };
    const samples: unknown[] = [];
    const failures: string[] = [];
    const record = (taken: { sample: unknown; failures: string[] }) => {
      samples.push(taken.sample);
      failures.push(...taken.failures);
    };

    record(await takeSample(ctx, "boot", { active: 0, cached: 0 }, false));
    const painted = await buildFixture(config, pvm, appView, tempRoot, projects);
    for (const { project, probe } of painted) {
      if (config.terminalsPerProject > 0 && (probe?.xtermCount ?? 0) < config.terminalsPerProject) {
        failures.push(
          `project ${project} showed ${probe?.xtermCount ?? 0} of ${config.terminalsPerProject} terminals before caching`
        );
      }
    }
    log("CHECK: fixture materialised — projects=%d", projects.length);

    const lastSwitchAtMs = performance.now();
    for (const dwell of config.dwellMs) {
      await delay(lastSwitchAtMs + dwell - performance.now());
      record(
        await takeSample(
          ctx,
          `cached@${Math.round(dwell / 1000)}s`,
          { active: 1, cached: config.cachedViews },
          config.memoryInfra,
          lastSwitchAtMs + dwell
        )
      );
    }

    if (config.evict) {
      for (const project of projects.slice(1)) pvm.destroyView(project.id);
      await delay(config.evictSettleMs);
      record(await takeSample(ctx, "evicted", { active: 1, cached: 0 }, config.memoryInfra));
    }

    const result = {
      schema: GPU_MEMORY_HARNESS_RESULT_SCHEMA,
      cell: config.cell,
      config,
      valid: failures.length === 0,
      failures,
      environment: environmentReport(win),
      painted,
      samples,
    };
    log("RESULT %s", JSON.stringify(result));
    if (failures.length > 0) {
      for (const failure of failures) log("FAILED — %s", failure);
      return false;
    }
    log("COMPLETE");
    return true;
  } catch (error) {
    log("FAILED — %s", formatErrorMessage(error, "gpu memory harness threw"));
    return false;
  } finally {
    await teardownFixture(projects, tempRoot);
    if (toolDir) await rm(toolDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Entry point from `main.ts`; `app.exit` sits in the finally, as in the other harnesses. */
export async function runGpuMemoryHarnessAndExit(
  win: BrowserWindow,
  pvm: ProjectViewManager,
  appView: WebContentsView
): Promise<void> {
  let passed = false;
  try {
    passed = await runGpuMemoryHarness(win, pvm, appView);
  } catch (error) {
    log("FAILED — harness threw: %s", formatErrorMessage(error, "unknown"));
  } finally {
    try {
      if (!win.isDestroyed()) win.destroy();
    } catch {
      /* ignore */
    }
    try {
      getWorkspaceClientRef()?.dispose();
    } catch {
      /* ignore */
    }
    try {
      getPtyClient()?.dispose();
    } catch {
      /* ignore */
    }
    app.exit(passed ? 0 : 1);
  }
}
