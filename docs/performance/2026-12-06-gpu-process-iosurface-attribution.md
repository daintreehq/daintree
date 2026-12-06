# GPU-process IOSurface attribution (#18370)

#18370 reported the shared GPU process at 2.6 GB physical footprint, 1.7 GB of it resident `IOSurface`, with one project on screen and five other project renderers. This write-up attributes that memory to the views and surfaces that hold it. Raw numbers are in [`2026-12-06-gpu-process-iosurface-attribution.json`](./2026-12-06-gpu-process-iosurface-attribution.json).

**Result.** Almost all of the IOSurface memory that scales with project count belongs to cached (off-screen) project views: about 110 MB per cached view at 1600×1000 DIP and DPR 2 with four terminals, scaling with the window's physical pixel count. Each cached view keeps its last raster tiles (about 83% of it) and a few WebGL drawing buffers (about 15%) for as long as it stays cached. Nothing tried releases that memory while keeping the view alive: no ordering of hide and detach, no Chromium feature, no memory-pressure signal, and no dwell up to seven minutes. Only destroying the view (eviction) returns it. No reduction lands, so by the issue's close rule this closes with the numbers. The cached-view limit (`maxCachedViews`) remains the lever: each cached view it allows costs about `110 MB × (physical window pixels ÷ 6.4 Mpx)` of GPU-process memory.

## Harness

`npm run test:gpu-memory-harness -- {flags}` (`scripts/run-gpu-memory-harness.mjs`, in-app half `electron/services/gpuMemoryHarness.ts`) runs the production build without Playwright. Playwright's focus emulation keeps every attached page visible, which is exactly what this measurement can't have. The app runs in its background-window mode: the window is mapped at opacity 0 and never activated or focused. Every cached view reported `document.visibilityState` `hidden`, and the harness fails a sample in which one doesn't.

Fixture: K+1 fresh git repos opened as projects, each with N grid terminals running `/bin/sh` and filled with 400 lines of output, so every terminal has painted WebGL content before its view is cached. Projects open last-first, so project 1 ends on screen and projects 2..K+1 are cached. Samples are taken at fixed times after the last switch (`--dwell`), and with `--evict` once more 15 s after the cached views are destroyed. Each sample records:

- the GPU process's physical footprint and its `IOSurface` dirty size from `footprint -j` (median of 3 readings, equal to `vmmap` resident), plus `vmmap -summary` rows;
- each view's renderer pid, visibility, xterm count and WebGL canvas count;
- with `--memory-infra`, a Chromium MemoryInfra dump. The Perfetto protobuf is parsed in `gpuMemoryHarnessMeasurement.ts`, and the GPU process's `gpu/shared_images` are grouped by debug label (`GpuRasterTile_Pid:N`, `WebGLDrawingBuffer_Pid:N`, `VizBufferQueue`, ...). The pid in each label ties a surface to the renderer that owns it.

Reproduce a cell (after `npm run build`):

```bash
npm run test:gpu-memory-harness -- --cached=2 --terminals=4 --size=1600x1000 --dwell=5,35 --evict --memory-infra --json=.tmp/k2.json
```

`--scale=1` forces DPR 1, `--runs=3` repeats a cell in fresh processes for an A/A band, and `--trace-dir` keeps the `.pftrace` files.

Machine: Apple M4 Max, 64 GB, macOS 26.3.1, 6K Retina display at scale 2. Electron 45.2.3, Chrome 156.0.8078.80, Skia Graphite, WebGL hardware-accelerated.

## Numbers

IOSurface per cached view is `(IOSurface at cached@35s − IOSurface after eviction) ÷ K`.

| Cell | GPU footprint, cached@35s | after eviction | IOSurface, cached@35s | after eviction | IOSurface per cached view |
| --- | --: | --: | --: | --: | --: |
| K=0, 4 terminals | 828 MB | n/a | 223 MB | n/a | n/a |
| K=1, 4 terminals | 914 MB | 772 MB | 322 MB | 210 MB | 112.0 MB |
| K=2, 4 terminals (2 runs) | 1040, 1044 MB | 781, 781 MB | 428, 426 MB | 208, 207 MB | 109.7, 109.7 MB |
| K=4, 4 terminals (3 runs, A/A) | 1255, 1293, 1256 MB | 790, 814, 789 MB | 645, 684, 642 MB | 207, 250, 210 MB | 109.5, 108.6, 108.1 MB |
| K=2, 0 terminals | 841 MB | 232 MB | 270 MB | 138 MB | 65.9 MB |
| K=2, 8 terminals | 1149 MB | 843 MB | 529 MB | 259 MB | 135.0 MB |
| K=2, 4 terminals, 2800×1600 | 2101 MB | 1404 MB | 1294 MB | 625 MB | 334.5 MB |
| K=2, 4 terminals, DPR 1 | 639 MB | 567 MB | 110 MB | 53 MB | 28.4 MB |

All cells are 1600×1000 DIP at DPR 2 unless named. Boot (no project open) is about 230 MB footprint and 130 MB IOSurface.

- **Scales with cached views.** The per-view cost is flat from K=1 to K=4 (108–112 MB), so the cost is linear in K.
- **Scales with terminals.** About 66 MB per cached view with no terminals (the project shell's own tiles), 110 MB with 4, and 135 MB with 8.
- **Scales with physical pixels.** 2800×1600 has 2.8× the area of 1600×1000 and costs 3.05× per view. DPR 1 has a quarter of the pixels and costs 0.26×.
- **On screen.** The visible project with 4 terminals adds about 92 MB of IOSurface over boot (K=0 at 223 MB). Eviction brings IOSurface back to that level (207–213 MB).
- **Noise.** In the A/A cell, IOSurface at cached@35s spans 642–684 MB and GPU footprint 1255–1293 MB, a band of about 40 MB, while the per-view IOSurface cost spans only 1.4 MB. Most of the run-to-run spread is in the window's own output buffers (`VizBufferQueue`: 3, 6 or 9 window-sized surfaces depending on timing), not in the views.

### What a cached view holds

MemoryInfra, K=4 run 1 at cached@35s, divided by the four cached views:

| Shared image                                 | Count per view | Size per view |
| -------------------------------------------- | -------------: | ------------: |
| `GpuRasterTile_Pid:<cached renderer>`        |             19 |       90.9 MB |
| `WebGLDrawingBuffer_Pid:<cached renderer>`   |              5 |       16.9 MB |
| `CanvasResourceRaster_Pid:<cached renderer>` |            2–3 |    0.4–1.4 MB |

That is 108 MB against the 109.5 MB `footprint` measured, so the cached view's own surfaces account for all of its cost. The hidden renderer's own `cc/tile_memory` dump still reports the same tiles. The renderer keeps its last frame's tiles resident after `setVisible(false)` and detach; they are not a compositor frame retained by the browser.

The WebGL buffers are what is left after the renderer's 20 s suppressed-view release (`SUPPRESSED_VIEW_WEBGL_RELEASE_DELAY_MS`). At cached@5s a cached view in the K=1/T=2 fixture holds 5 buffers (36.6 MB). After the release its WebGL canvas count is 0 but 3 buffers (21.9 MB) stay allocated to its pid, and they were still there at seven minutes.

### GPU footprint beyond IOSurface

The GPU footprint carries a pool of about 500 MB in `Owned physical footprint (unmapped) (graphics)` from the moment the fixture paints, in every cell including K=0. It isn't attributable to cached views, and it drops to about 100 MB after roughly five idle minutes (the long-dwell arm: 504 MB at 200 s, 101 MB at 330 s). This pool, not the views, is why GPU footprint is noisy between runs. It is also why the K=2/0-terminal cell's footprint falls further at eviction than its IOSurface does.

### Against the report

The report's window was close to full screen on a 6K display: about 6016×3384 physical pixels, 3.2× the fixture's 6.4 Mpx. At the measured 110 MB per 6.4 Mpx with four terminals, each cached view would hold about 350 MB, so 4–5 cached views come to 1.4–1.75 GB of IOSurface. That matches the 1.7 GB resident in the report.

## Levers tried

Each lever was a temporary patch on the investigation branch, measured on K=1, 2 terminals, 1600×1000 (IOSurface, then the cached view's own shared images at cached@35s). None ships.

| Lever | IOSurface cached@35s | Cached view's surfaces |
| --- | --: | --: |
| Baseline (detach, then `setVisible(false)`) | 334.9 MB | tiles 20 × 93.1 MB, WebGL 3 × 21.9 MB |
| `setVisible(false)` before `removeChildView` | 334.9 MB | unchanged |
| `--enable-features=HideDelegatedFrameHostMac` | 334.9 MB | unchanged |
| Both of the above | 327.6 MB | unchanged |
| Critical memory-pressure notification (CDP `Memory.simulatePressureNotification`) at 40 s, with and without the feature | 334.9–335.9 MB | unchanged at 50 s and 80 s |
| Long dwell, with and without the feature | 329.3 MB at 420 s | unchanged at 420 s |
| Efficiency freeze on the cached view | 366.6 MB | tiles 24 × 112.4 MB, WebGL 4 × 28.4 MB |
| Destroy the view (eviction) | 216.6 MB | none |

Electron 45 offers no API to drop a hidden `WebContentsView`'s tiles while keeping its renderer (`webContents.discard()` doesn't exist there), and Chromium exposes no switch for it. The frame-eviction machinery (`FrameEvictionManager`) governs browser-side saved frames, which are not where this memory sits.

### Follow-up candidate: WebGL under the efficiency freeze

The efficiency freeze makes a cached view hold _more_: about 148 MB against 118 MB unfrozen in this fixture. The freeze lands before the renderer's 20 s WebGL release timer, and a frozen renderer never runs it, so the view keeps its pre-release buffers and tiles until it is thawed. This only applies under the Efficiency profile and doesn't touch the default-profile footprint this issue is about. A fix would release WebGL on the cached edge when the view is about to be frozen, for example as cached-edge flush work (`electron/services/cachedViewFlush.ts`), which already holds a freeze until the renderer answers. Expected saving: about 30 MB per frozen cached view in this fixture, scaling with terminals and pixels.

## Not measured

- **WebGL against the DOM renderer.** A renderer built with `DAINTREE_DISABLE_WEBGL=1` still mounted WebGL terminals: the build-time flag sets `TerminalWebGLManager`'s initial `hardwareAvailable` to false, but state hydration then calls `setGpuHardwareAvailable(gpuWebGLHardware ?? true)` and turns it back on. That cell (`k2dom` in the JSON) is therefore another WebGL repeat. The split is still visible directly: WebGL drawing buffers are about 15% of a cached view's IOSurface, and tiles are the rest.
- **Warm-switch reveal latency and frame captures.** No reduction landed, so there was nothing to guard.
