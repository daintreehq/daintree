# Cached project views while their agents stream, 6 December 2026

What a cached project view costs while the agents in it keep printing, measured on `develop` (#18362). Per-window readings for every run are in the companion [`2026-12-06-cached-project-streaming.json`](2026-12-06-cached-project-streaming.json).

## Protocol

Harness: `e2e/perf/cached-project-streaming-perf.spec.ts`, run with `npm run perf cached-project-streaming` (macOS only). Compare result sets with `npm run perf cached-project-streaming-compare`, which prints the A-vs-A spread of one build's runs, or `--before <runs> --after <runs>`.

Measured build: `develop` at `a12502c28f` plus this change's harness, which touches no product code (`gitHead` 57610f8af8 in the results). That harness timed each view's span from when its replies landed; the merged one takes those timestamps inside the renderer, CDP and Main, which removes reply transit from the denominators. The results it writes are schema 3 and the baseline's are schema 2, so the compare never pools the two. Electron 45.2.3 (Chromium 156.0.8078.80, V8 15.6, Node 24.22.2), Apple M4 Max, 16 cores, 64 GB, Darwin 25.3.0. Fresh profile and fixture repositories each launch, a 1600 × 1000 window, not headed, WebGL active on the visible agent it was sampled on. Nothing else building or testing alongside.

One window holds four projects: one visible and three cached, inside the view cache cap (set to 4 for the run). Each project runs four fake agents from the fanout fixture in TUI mode: every frame clears a one-row status line, prints transcript rows, and redraws the status, the way a working agent's TUI repaints. Two rate tiers, each in a fresh app:

- **fleet**: 20 frames a second, one transcript row a frame.
- **saturation**: 100 frames a second, ten rows a frame.

Each tier measures three 30 s windows, then 10 warm switches to each cached project (30 in all) and 3 forced-cold switches (the view destroyed first), then a correctness smoke. The baseline is three launches of the same build, so every metric has 9 windows per tier, and switch percentiles have one value per launch.

Each window brackets:

- **Footprint**: macOS physical footprint per pid from `top` (main, each renderer by project, pty-host, workspace hosts, GPU), three readings, median, taken after the window so they don't count against its CPU.
- **IOSurface**: the GPU process's IOSurface resident size from `vmmap -summary`, recorded beside its footprint and never added to it.
- **CPU and wakeups**: own CPU as a percent of one core and interrupt wakeups per second from `scripts/idle-harness-sampler.c`, not `getAppMetrics`, because the app calls `getAppMetrics` itself and each call resets its intervals. Idle wakeups read 0 for every process here, so interrupt wakeups carry the wakeup signal.
- **Per view**: bytes the renderer received over IPC for its terminals (a passive `terminal.onData` subscription), xterm `onWriteParsed` and `onRender` callbacks, and CDP `TaskDuration`, each divided by the span between two timestamps that view's renderer (or its CDP sample) took itself, so reply transit is not in the denominator.
- **Main**: event-loop delay from `monitorEventLoopDelay` (50 ms resolution, reported as delay beyond it), and the `terminal:data` bytes Main sent each view, counted by wrapping that view's `webContents.send`.

The harness fails the run, and marks its result invalid, unless every cached agent's output arrived and parsed in both halves of every window, Main relayed to every cached view in every window, warm switches stayed on the same view and cold ones recreated it, every switch had its timings, and every agent's last visible line matched the line it recorded printing last.

### What the numbers omit

- **Pinned-visible.** Playwright's focus emulation keeps every attached page `visible`, so cached views here are never hidden from Chromium, though the shipped app does hide them. The app still reports them as cached (`isViewCached` is true), and their xterms rendered nothing. Treat compositor, GPU and IOSurface figures as pinned-visible. Delivery and parsing do not depend on page visibility in the code paths measured here, but this run cannot show that.
- **Ingress means Main-relayed IPC.** A cached view's output comes through Main's hidden-view fallback (`terminal:data`). The visible view gets its bytes over the pty-host MessagePort, which bypasses Main, so its IPC ingress reads 0 by design.
- **The probes cost something.** Every window includes the lag histogram's 20 Hz timer on Main and perf capture's sampled marks, which the switch timing needs. Both run in every window of every build with the same settings, so they are part of each absolute number. Their cost in a comparison is the same only as far as the build under test doesn't change how often perf capture fires.
- **Cold nonce time** includes the harness arming its probe in the new view, so reveal is the cold number to read.

## Results

Medians over 9 windows per tier, range in brackets where it matters. Rates are per second.

| Metric                                              |              fleet |         saturation |
| --------------------------------------------------- | -----------------: | -----------------: |
| Cached renderers, footprint, all three              |   498 MB (494–509) |   630 MB (593–634) |
| Cached renderer, footprint, each, by slot           | 168 / 167 / 167 MB | 211 / 210 / 208 MB |
| Visible renderer, footprint                         |             184 MB |             226 MB |
| GPU process, footprint                              |           1,458 MB |           1,505 MB |
| GPU IOSurface resident (beside, not added)          |           690.5 MB |           720.3 MB |
| Main, footprint                                     |             155 MB |             163 MB |
| pty-host, footprint                                 |   217 MB (172–235) |             317 MB |
| Workspace hosts, footprint, all                     |             109 MB |             110 MB |
| Cached renderers, CPU % of a core, all three        |      5.6 (5.1–8.4) |    10.2 (8.9–13.3) |
| Cached renderer, CPU %, each                        |            1.7–2.1 |            3.1–3.6 |
| Visible renderer, CPU %                             |                7.0 |               11.7 |
| Main, CPU %                                         |                4.0 |                8.0 |
| pty-host, CPU %                                     |                9.9 |               22.6 |
| GPU, CPU %                                          |               7.45 |               11.0 |
| Cached renderers, interrupt wakeups, all three      |                120 |                131 |
| Visible renderer, interrupt wakeups                 |                 61 |                 71 |
| Main, interrupt wakeups                             |                 57 |                 55 |
| pty-host, interrupt wakeups                         |              1,561 |              3,795 |
| Cached views, IPC ingress, all three                |            29.1 KB |             784 KB |
| Main, `terminal:data` relayed (all to cached views) |            29.1 KB |             784 KB |
| Cached views, parse callbacks, all three            |                108 |                112 |
| Visible view, parse callbacks                       |                 48 |                122 |
| Cached views, renders                               |                  0 |                  0 |
| Visible view, renders                               |                 20 |                 60 |
| Cached views, task time, all three                  |              33 ms |              60 ms |
| Visible view, task time                             |              39 ms |              69 ms |
| Main event-loop delay p50 / p99 / max               |  1.1 / 2.6 / 12 ms | 1.0 / 3.9 / 9.3 ms |
| Hidden-view skip pulses seen in a window            |                  0 |                  0 |

Switches, one value per launch, median of the three:

| Switch                                                 |        fleet |   saturation |
| ------------------------------------------------------ | -----------: | -----------: |
| Warm, reveal p50 / p95 (30 samples a launch)           |  52 / 142 ms |  53 / 138 ms |
| Warm, typed nonce painted p50 / p95                    | 141 / 230 ms | 136 / 224 ms |
| Cold, reveal (3 a launch)                              |       246 ms |       248 ms |
| Cold, typed nonce painted (2 a launch, first excluded) |       593 ms |       635 ms |

Every run's smoke passed: all 16 agents showed their last emitted line after a reveal, including the agents in the view recreated cold. The fake agents missed 1.6–1.8% of their frame deadlines at the fleet tier and 6.8–10.6% at saturation, recorded per agent in each stop record.

## What it shows

**Cached views keep receiving and parsing output and render none of it.** Each cached agent's output reached its view and parsed there in both halves of every window, and what the view received matched what Main relayed to it to within 0.25 KB a second. Parse callbacks stayed at about 36–37 a second per view at both tiers while the bytes grew 27x, so each callback covers more bytes at the higher rate. Cached views rendered nothing. At the fleet rate a cached view costs about 2% of a core, about 40 interrupt wakeups a second, and 10 ms of renderer task time a second. Main relays its 9.7 KB a second on top.

**No hidden-view skip was observed.** At 261 KB a second per cached view, no `hidden-view-skip` pulse arrived in any measured window. The pty-host latches that notice per terminal until a snapshot clears it, so this does not prove no copy was skipped outside a window. It does mean the skip path is not what these tiers measure. A custom tier (`CACHED_VIEW_RATES=<fps>x<lines>`) is the way to push harder.

**Memory is higher at the higher rate.** Each cached renderer sits 41–43 MB higher at saturation than at fleet. The pty-host sits 100 MB higher, and the GPU's IOSurface 30 MB.

**The pty-host's wakeups dominate.** At 1,561 interrupt wakeups a second at the fleet rate and 3,795 at saturation, it wakes far more than any renderer. That covers all 16 agents, visible ones included, so it is not a cached-view cost on its own.

**The first forced-cold switch needed help with focus in every run (6 of 6).** After the first recreation, the probe pane had not taken keyboard focus within 5 s, and the harness clicked it. The second and third cold switches in the same run took focus on their own. Reveal is timed before focus matters, and those samples' reveal times (246–269 ms) sit with the others. Their nonce times are counted as `focusRescued` and left out of the nonce latency.

**API-driven switches can share a switch id.** `projectStore.switchProject` calls `consumeSwitchTrace() ?? beginSwitchTrace("api")`, and `beginSwitchTrace` also parks the new trace as pending for 5 s (`src/utils/switchTrace.ts`). A second API switch from the same view inside those 5 s adopts the first one's id, and the two switches' `project_switch.*` marks merge. The harness spaces each view's dispatches by more than 5 s.

## Noise

A-vs-A across the three launches, by the compare's rule that a strictly positive series can resolve a 2x change only when `max < 2 × min`. Too noisy to resolve 2x:

- `main.lagP99Ms` (fleet 1.7–13.4 ms, saturation 1.7–7.3 ms) and `main.lagMaxMs` (fleet 6.8–21.8 ms, saturation 2.0–68.4 ms).
- `switch.warmRevealP95Ms` at fleet (79.8–165.4 ms over three launches).
- `cpuPercent.renderer:cached-3` at fleet (1.8–3.8%); the three-view total resolves.
- `cpuPercent.workspace-host` at both tiers: near zero, so any reading is a large ratio.

Everything else resolves 2x, though not all of it with room:

- **Tight:** ingress, relay and parse rates vary by under 5%. Footprints vary by under 15%, except the pty-host (37% at fleet).
- **Tight outside the cached renderers and workspace hosts:** CPU varies by under 25% for every other process.
- **Close to the limit:**
  - cached renderers' CPU, up to 1.7x;
  - cached views' task time, up to 1.6x for the total and 1.9x for one view;
  - Main's interrupt wakeups, up to 1.8x.

  These resolve 2x with little margin at three launches, so a claim close to 2x on any of them needs more launches.

Renders, idle wakeups and the visible view's IPC ingress are 0 and have no ratio.
