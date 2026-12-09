# GPU-process IOSurface attribution (#18370)

#18370 reported the shared GPU process at 2.6 GB physical footprint, 1.7 GB of it resident `IOSurface`, with one project on screen and five other project renderers. This write-up attributes that memory to the views and surfaces that hold it. Raw numbers are in [`2026-12-06-gpu-process-iosurface-attribution.json`](./2026-12-06-gpu-process-iosurface-attribution.json). All memory figures are MiB (bytes ÷ 1024²).

**Result.** The IOSurface memory that grows with project count belongs to cached (off-screen) project views: about 110 MiB per cached view at 1600×1000 DIP and DPR 2 with four terminals, growing with terminals and with the window's physical pixel count. MemoryInfra labels the surfaces with the cached renderer's pid: its last raster tiles, and the WebGL drawing buffers left after the renderer's own release. Their allocation sizes add up to the measured per-view cost. Every lever tried left the tiles in place while the view stayed alive: either ordering of hide and detach, `HideDelegatedFrameHostMac`, `EvictionUnlocksResources`, a critical memory-pressure notification, and dwells up to seven minutes. Only destroying the view (eviction) returned them. No reduction lands, so by the issue's close rule this closes with the numbers. The cached-view limit (`maxCachedViews`) remains the lever: in this fixture each cached view it allows costs roughly `110 MiB × (physical window pixels ÷ 6.4 Mpx)` of IOSurface at four terminals (the 2800×1600 cell measured a little above that, at 334.5 MiB against 308).

## Harness

`npm run test:gpu-memory-harness -- {flags}` (`scripts/run-gpu-memory-harness.mjs`, in-app half `electron/services/gpuMemoryHarness.ts`) runs the production build without Playwright. Playwright's focus emulation keeps every attached page visible, which is exactly what this measurement can't have. The app runs in its background-window mode: the window is mapped at opacity 0 and never activated or focused. Every cached-view probe that answered reported `document.visibilityState` `hidden`; seven went unanswered (two in the A/A cell, five in the lever arms, three of them frozen). The harness fails a sample in which one reports `visible`.

Fixture: K+1 fresh git repos opened as projects, each with N grid terminals running `/bin/sh` and filled with 400 lines of output, so every terminal has painted before its view is cached. Projects open last-first, so project 1 ends on screen and projects 2..K+1 are cached. Samples are taken at fixed times (`--dwell`) after the fixture completes: the last switch, its terminals, a 4 s paint settle and a probe, and with `--evict` once more 15 s after the cached views are destroyed. Each sample records:

- the GPU process's physical footprint and the dirty size of its `IOSurface` category from `footprint -j` (median of 3 readings), plus a separate `vmmap -summary` reading, which agreed with it within 3%;
- each view's renderer pid, visibility, xterm count and WebGL canvas count;
- with `--memory-infra`, a Chromium MemoryInfra dump. The Perfetto protobuf is parsed in `gpuMemoryHarnessMeasurement.ts`, and the GPU process's `gpu/shared_images` are grouped by debug label (`GpuRasterTile_Pid:N`, `WebGLDrawingBuffer_Pid:N`, `VizBufferQueue`, ...). The pid in each label ties a surface to the renderer that owns it. These are allocation sizes, not resident sizes.

The harness fails a run when a sample starts more than 5 s after its dwell label, or when a requested MemoryInfra capture misses the GPU process twice. The runner refuses dwell times too close together for one sample to finish before the next.

Reproduce a cell (after `npm run build`):

```bash
mkdir -p .tmp
npm run test:gpu-memory-harness -- --cached=2 --terminals=4 --size=1600x1000 --dwell=5,35 --evict --memory-infra --json=.tmp/k2.json
```

`--scale=1` forces DPR 1, `--runs=3` repeats a cell in fresh processes for an A/A band, and `--trace-dir` keeps the `.pftrace` files.

Machine: Apple M4 Max, 64 GB, macOS 26.3.1, 6K Retina display at scale 2. Electron 45.2.3, Chrome 156.0.8078.80, Skia Graphite, WebGL hardware-accelerated. The app ran in its default resource profile; no cell froze a view except the efficiency-freeze arm.

## Numbers

IOSurface per cached view is `(IOSurface at cached@35s − IOSurface after eviction) ÷ K`.

| Cell | GPU footprint, cached@35s | after eviction | IOSurface, cached@35s | after eviction | IOSurface per cached view |
| --- | --: | --: | --: | --: | --: |
| K=0, 4 terminals | 828 | n/a | 223 | n/a | n/a |
| K=1, 4 terminals | 914 | 772 | 322 | 210 | 112.0 |
| K=2, 4 terminals (2 runs) | 1040, 1044 | 781, 781 | 428, 426 | 208, 207 | 109.7, 109.7 |
| K=4, 4 terminals (3 runs, A/A) | 1255, 1293, 1256 | 790, 814, 789 | 645, 684, 642 | 207, 250, 210 | 109.5, 108.6, 108.1 |
| K=2, 0 terminals | 841 | 232 | 270 | 138 | 65.9 |
| K=2, 8 terminals | 1149 | 843 | 529 | 259 | 135.0 |
| K=2, 4 terminals, 2800×1600 | 2101 | 1404 | 1294 | 625 | 334.5 |
| K=2, 4 terminals, DPR 1 | 639 | 567 | 110 | 53 | 28.4 |

All values are MiB. All cells are 1600×1000 DIP at DPR 2 unless named. At that size and DPR, boot (no project open) is about 230 MiB footprint and 130 MiB IOSurface.

- **Grows with cached views.** The per-view cost is flat from K=1 to K=4 (108–112 MiB), so over the tested range the cost is linear in K.
- **Grows with terminals.** About 66 MiB per cached view with no terminals (the project shell's own tiles), 110 MiB with 4, and 135 MiB with 8.
- **Grows with physical pixels.** 2800×1600 has 2.8× the area of 1600×1000 and costs 3.05× per view. DPR 1 has a quarter of the pixels and costs 0.26×.
- **On screen.** With the visible project and 4 terminals, IOSurface is 223 MiB, 92 MiB over boot. In the 1600×1000, DPR 2, four-terminal runs, eviction brings IOSurface back to 207–214 MiB in all but one (250 MiB in A/A run 2).
- **In GPU footprint.** Per cached view, the footprint falls by 116–143 MiB at eviction in the four-terminal cells at this size and DPR 2, a little more than the IOSurface delta.
- **Noise.** In the A/A cell, IOSurface at cached@35s spans 642–684 MiB and GPU footprint 1255–1293 MiB, a band of about 40 MiB, while the per-view IOSurface cost spans only 1.4 MiB. A comparison of totals between runs needs that band; the per-view delta within a run is far tighter.

### What a cached view holds

MemoryInfra, K=4 run 1 at cached@35s, divided by the four cached views:

| Shared image                                 | Count per view | Allocation per view |
| -------------------------------------------- | -------------: | ------------------: |
| `GpuRasterTile_Pid:<cached renderer>`        |             19 |            90.9 MiB |
| `WebGLDrawingBuffer_Pid:<cached renderer>`   |              5 |            16.9 MiB |
| `CanvasResourceRaster_Pid:<cached renderer>` |              4 |             0.4 MiB |

That is 108.2 MiB of allocations against the 109.5 MiB per-view IOSurface delta `footprint` measured in that run. The tiles stay through `setVisible(false)` and detach.

The WebGL buffers are what remains after the renderer's 20 s suppressed-view release (`SUPPRESSED_VIEW_WEBGL_RELEASE_DELAY_MS`). In the K=1/T=2 baseline, the cached view holds 5 buffers (36.6 MiB) at cached@5s. At cached@35s its WebGL canvas count is 0, but 3 buffers (21.9 MiB) are still labelled with its pid. In the seven-minute arm with `HideDelegatedFrameHostMac` they were still there at 420 s; the plain seven-minute arm has no breakdown.

### GPU footprint beyond IOSurface

The GPU footprint also carries an `Owned physical footprint (unmapped) (graphics)` region of about 500 MiB at this size from the moment the fixture paints. It is present at K=0, so cached views don't cause it, and it grows with the window (694 MiB at 2800×1600, 456 MiB at DPR 1). In the seven-minute baseline it went from 504 MiB at 200 s to 101 MiB at 330 s, and the GPU footprint dropped by about 400 MiB with it, while IOSurface didn't move. In the K=2 cell with no terminals it fell from 507 to 58 MiB at eviction, which is why that cell's footprint drops far more than its IOSurface.

### Against the report

The report's window size, terminal layout and profile weren't recorded, so this is an extrapolation, not a reproduction. A near-full-screen window on the same 6K display is about 6016×3384 physical pixels, 3.2× the fixture's 6.4 Mpx. At the measured 110 MiB per 6.4 Mpx with four terminals, each cached view would hold about 350 MiB, so 4–5 cached views come to roughly 1.4–1.7 GiB of IOSurface. That is consistent with the 1.7 GB resident in the report.

## Levers tried

Each lever was a temporary, env-gated patch on the investigation branch, measured on K=1, 2 terminals, 1600×1000. None ships. The JSON's `experiments` section describes each patch.

| Lever | IOSurface | Cached view's surfaces |
| --- | --: | --: |
| Baseline (detach, then `setVisible(false)`) | 334.9 at 35 s | tiles 20 / 93.1, WebGL 3 / 21.9 |
| `setVisible(false)` before `removeChildView` | 334.9 at 35 s | same as baseline |
| `HideDelegatedFrameHostMac` | 334.9 at 35 s | same as baseline |
| Both of the above | 327.6 at 35 s | tiles unchanged, WebGL 2 / 14.6 |
| `EvictionUnlocksResources` with `HideDelegatedFrameHostMac` | 329.5 at 95 s | tiles unchanged, WebGL 3 / 21.9 |
| `EvictionUnlocksResources` | 330.8 at 95 s | tiles unchanged, WebGL 2 / 14.6 |
| Critical memory-pressure notification at 40 s, without and with `HideDelegatedFrameHostMac` | 329.3, 329.5 at 80 s | tiles unchanged at 80 s (and at 50 s without the feature) |
| Seven-minute dwell, without and with `HideDelegatedFrameHostMac` | 329.3, 356.8 at 420 s | tiles unchanged at 420 s (breakdown from the second) |
| Efficiency freeze on the cached view | 366.6 at 35 s | tiles 24 / 112.4, WebGL 4 / 28.4 |
| Destroy the view (eviction) | 216.6 | none |

Values are MiB; surfaces are count / allocation. The pressure notification goes to the browser process through CDP. That it reached the cached renderer isn't established, only that nothing was released. Electron 45 offers no API to drop a hidden `WebContentsView`'s tiles while keeping its renderer: `webContents.discard()` doesn't exist there.

Untried: lowering `force-gpu-mem-available-mb` (2048 on this machine), which also cuts the visible view's tile budget, and shrinking a view's viewport before it detaches, which the background-resize path warns can rewrap terminal scrollback.

### Follow-up candidate: WebGL under the efficiency freeze

The efficiency freeze makes a cached view hold _more_: 366.6 against 334.9 MiB of IOSurface at 35 s, or 147.8 against 118.3 MiB once each arm's eviction reading is subtracted. The freeze lands before the renderer's 20 s WebGL release timer, and a frozen renderer never runs it. With the freeze enabled, the cached view kept 4 WebGL buffers and 24 tiles through 80 s. The freeze applies only under the Efficiency profile, which the app enters on battery, thermal or memory signals. The report's profile wasn't recorded. A fix would release WebGL before the freeze lands. Cached-edge flush work (`electron/services/cachedViewFlush.ts`) already holds a freeze until the renderer answers, but the Efficiency-entry and refreeze sweeps also freeze already-cached views, and a fix needs to cover them too. It also needs the issue's guarded metrics under a verified freeze: reveal latency, typed-nonce latency and a reveal frame capture. The measured difference here is about 30 MiB of IOSurface per frozen cached view. MemoryInfra's allocations for the view differ by 19.3 MiB of tiles and 6.5 MiB of WebGL.

## Not measured

- **WebGL against the DOM renderer.** A renderer built with `DAINTREE_DISABLE_WEBGL=1` still mounted WebGL terminals. The build-time flag sets `TerminalWebGLManager`'s initial `hardwareAvailable` to false, but state hydration then calls `setGpuHardwareAvailable(gpuWebGLHardware ?? true)` and turns it back on. That cell (`k2dom` in the JSON) is therefore another WebGL repeat. The split is still visible directly: WebGL drawing buffers are about 15% of a cached view's labelled allocations, and tiles are the rest.
- **Warm-switch reveal latency and frame captures.** No reduction landed, so there was nothing to guard.
