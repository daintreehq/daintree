// Lightweight runtime flags derived from process-level Electron signals /
// `process.argv`.
// Kept separate from the heavy `environment.ts` (which runs `app.getPath`/
// `setPath`, fs, and SQLite work at module load) so importers that only need a
// flag — e.g. `ProjectViewManager` reading `isDemoMode` — don't pull that
// startup machinery into their graph. Same rationale as `deepLinkUrlQueue.ts`.

const isElectronProcess = process.versions.electron !== undefined;
const isPackaged = isElectronProcess && process.defaultApp !== true;

export const isDemoMode = !isPackaged && process.argv.includes("--demo-mode");
export const isSmokeTest = process.argv.includes("--smoke-test");
export const E2E_MODE_ARG = "--daintree-e2e-mode";
export const E2E_SKIP_FIRST_RUN_DIALOGS_ARG = "--daintree-e2e-skip-first-run-dialogs";
export const E2E_FAULT_MODE_ARG = "--daintree-e2e-fault-mode";
export const E2E_DEFER_RENDERER_LOAD_ARG = "--daintree-e2e-defer-renderer-load";
export const E2E_BACKGROUND_WINDOWS_ARG = "--daintree-e2e-background-windows";
export const E2E_DISABLE_CACHED_VIEW_CPU_THROTTLE_ARG =
  "--daintree-e2e-disable-cached-view-cpu-throttle";
export const E2E_FAKE_MICROPHONE_ARG = "--daintree-e2e-fake-microphone";
export const E2E_CRASH_DUMPS_DIR_ARG = "--daintree-e2e-crash-dumps-dir=";
export const E2E_SIDELOAD_PLUGIN_DIR_ARG = "--daintree-e2e-sideload-plugin-dir=";
export const FREEZE_HARNESS_ARG = "--daintree-freeze-harness";
export const IDLE_HARNESS_ARG = "--daintree-idle-harness";
export const GPU_MEMORY_HARNESS_ARG = "--daintree-gpu-memory-harness";

function hasArg(flag: string): boolean {
  return process.argv.includes(flag);
}

function getArgValue(prefix: string): string | undefined {
  const arg = process.argv.find((entry) => entry.startsWith(prefix));
  const value = arg?.slice(prefix.length);
  return value && value.trim().length > 0 ? value : undefined;
}

export function getIsE2EMode(): boolean {
  return !isPackaged && (process.env.DAINTREE_E2E_MODE === "1" || hasArg(E2E_MODE_ARG));
}

export function getIsE2ESkipFirstRunDialogs(): boolean {
  return (
    !isPackaged &&
    (process.env.DAINTREE_E2E_SKIP_FIRST_RUN_DIALOGS === "1" ||
      hasArg(E2E_SKIP_FIRST_RUN_DIALOGS_ARG))
  );
}

export function getIsE2EFaultMode(): boolean {
  return !isPackaged && (process.env.DAINTREE_E2E_FAULT_MODE === "1" || hasArg(E2E_FAULT_MODE_ARG));
}

export function getIsE2EDeferRendererLoad(): boolean {
  return (
    !isPackaged &&
    (process.env.DAINTREE_E2E_DEFER_RENDERER_LOAD === "1" || hasArg(E2E_DEFER_RENDERER_LOAD_ARG))
  );
}

/**
 * Local e2e runs keep every window invisible and never take OS focus, so a
 * suite can run while the developer keeps working. See e2eBackgroundWindows.ts.
 */
export function getIsE2EBackgroundWindows(): boolean {
  return (
    !isPackaged &&
    (process.env.DAINTREE_E2E_BACKGROUND_WINDOWS === "1" || hasArg(E2E_BACKGROUND_WINDOWS_ARG))
  );
}

/**
 * Windows-CI e2e opt-out for the cached-view CDP commands that share
 * Playwright's debugger session: the periodic memory purge and the defensive
 * CPU-rate reset. The name predates #12456, which stopped throttling cached
 * views; freeze/thaw is not gated here.
 */
export function getIsE2EDisableCachedViewCpuThrottle(): boolean {
  return (
    !isPackaged &&
    (process.env.DAINTREE_E2E_DISABLE_CACHED_VIEW_CPU_THROTTLE === "1" ||
      hasArg(E2E_DISABLE_CACHED_VIEW_CPU_THROTTLE_ARG))
  );
}

/**
 * E2E launches whose microphone is Chromium's fake device reading a WAV. The audio service
 * reads that file, and its sandbox refuses the read on macOS and Windows.
 */
export function getIsE2EFakeMicrophone(): boolean {
  return (
    !isPackaged &&
    (process.env.DAINTREE_E2E_FAKE_MICROPHONE === "1" || hasArg(E2E_FAKE_MICROPHONE_ARG))
  );
}

export function getE2ECrashDumpsDir(): string | undefined {
  return !isPackaged && process.env.DAINTREE_E2E_CRASH_DUMPS_DIR
    ? process.env.DAINTREE_E2E_CRASH_DUMPS_DIR
    : !isPackaged
      ? getArgValue(E2E_CRASH_DUMPS_DIR_ARG)
      : undefined;
}

export function getE2ESideloadPluginDir(): string | undefined {
  return !isPackaged && process.env.DAINTREE_E2E_SIDELOAD_PLUGIN_DIR
    ? process.env.DAINTREE_E2E_SIDELOAD_PLUGIN_DIR
    : !isPackaged
      ? getArgValue(E2E_SIDELOAD_PLUGIN_DIR_ARG)
      : undefined;
}

/**
 * Freeze harness mode (#11846). Boots the real app, drives one cached project
 * view through the production freeze/thaw path and measures whether its
 * renderer actually stopped executing tasks. Never packaged: this is a
 * developer/CI measurement mode, not a product surface.
 */
export function getIsFreezeHarness(): boolean {
  return !isPackaged && hasArg(FREEZE_HARNESS_ARG);
}

/**
 * Idle harness mode (#12521). Boots the real app with GPU compositing, opens a
 * fixture of projects and terminals through the production paths and measures
 * what the whole process tree costs while nothing is happening. Never
 * packaged, for the same reason as the freeze harness.
 */
export function getIsIdleHarness(): boolean {
  return !isPackaged && hasArg(IDLE_HARNESS_ARG);
}

/**
 * GPU memory harness mode (#18370). Boots the real app in a never-focused
 * background window, opens a fixture of projects with terminals and reads the
 * GPU process's IOSurface memory while they sit cached. Never packaged.
 */
export function getIsGpuMemoryHarness(): boolean {
  return !isPackaged && hasArg(GPU_MEMORY_HARNESS_ARG);
}

export const isE2EMode = getIsE2EMode();
export const isE2ESkipFirstRunDialogs = getIsE2ESkipFirstRunDialogs();
export const isE2EFaultMode = getIsE2EFaultMode();
export const isE2EDeferRendererLoad = getIsE2EDeferRendererLoad();
export const isE2EBackgroundWindows = getIsE2EBackgroundWindows();
export const isE2EFakeMicrophone = getIsE2EFakeMicrophone();
export const e2eCrashDumpsDir = getE2ECrashDumpsDir();
export const e2eSideloadPluginDir = getE2ESideloadPluginDir();
export const isFreezeHarness = getIsFreezeHarness();
export const isIdleHarness = getIsIdleHarness();
export const isGpuMemoryHarness = getIsGpuMemoryHarness();
export const smokeTestStart = isSmokeTest ? Date.now() : 0;
