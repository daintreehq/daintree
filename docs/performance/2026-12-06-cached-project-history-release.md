# Cached project views after their history is released, 6 December 2026

What changes when panes in a cached project view release their retained xterm history after a 2-minute dwell (#18368, PR #18381), measured with the #18362 harness against `develop`. Per-launch readings are in the companion [`2026-12-06-cached-project-history-release.json`](2026-12-06-cached-project-history-release.json).

## Protocol

Harness and method as in [`2026-12-06-cached-project-streaming.md`](2026-12-06-cached-project-streaming.md): one visible project and three cached ones, four fake agents each, default agent workload, `CACHED_VIEW_EXPECT_INGRESS=1`. Two changes to the run, both through the harness's own knobs:

- **8 windows, not 3** (`CACHED_VIEW_WINDOWS=8`). The release fires 2 minutes after a view is cached, and the last view is cached when the harness brings the first project back to the front, about 10 s plus probe setup before the first window. The default 3 windows end around the time the last view's dwell does, so they can't be relied on to measure a fully released state. The window count was fixed before any run. The headline slice, **windows 6-8** of each launch, was chosen after the first PR run showed where its drop lands: every cached view in every PR run has dropped by the footprint reading after window 6. The sensitivity to that choice is under Noise. The longer run also brings the agents' buffers to 5,000 lines at the fleet tier, which the 3-window baseline never did: the smoke found them full, and `develop`'s fleet total flattens from window 6.
- **One tier per invocation** (`CACHED_VIEW_RATES=fleet`, then `saturation`, each in a fresh app). The tiers run serially inside one Playwright file, so a failed smoke in the first skips the second. Each tier now stands alone.

Two builds:

- **develop**: `064606d7df`, `origin/develop` at the time of the run, built in a detached worktree.
- **PR**: `108911314a`, the head of PR #18381, which is `develop` at `064606d7df` plus the PR.

Order A B B A: `develop-1`, `branch-1`, `branch-2`, `develop-2`. That gives each build an A/A pair: 6 post-dwell windows per build per tier, and two values per switch percentile. Default resource profile (balanced), so no cached view is frozen. Electron 45.2.3 (Chromium 156.0.8078.80), Apple M4 Max, 16 cores, 64 GB, Darwin 25.3.0, a 1600 × 1000 background window.

The caveats in the #18362 write-up still apply: Playwright keeps every attached page `visible`, so render and GPU figures are pinned-visible, and ingress means Main-relayed IPC.

## Results

Medians over windows 6-8 of both launches (6 windows per build per tier), range in brackets. CPU is a percent of one core.

| Metric | fleet develop → PR | saturation develop → PR |
| --- | --: | --: |
| **Cached renderers, footprint, all three** | **540.5 (532–543) → 467.5 (456–474) MB, separate** | **645.5 (637–649) → 573.5 (570–578) MB, separate** |
| Cached renderer, footprint, each (range of per-slot medians) | 176–183 → 152–159 MB | 213–217 → 190–193 MB |
| Visible renderer, footprint | 193.5 → 194.0 MB | 227.0 → 228.0 MB |
| pty-host, footprint | 291 → 289 MB | 319 → 319 MB |
| Main, footprint | 157.5 → 157.5 MB | 179.5 → 179.5 MB |
| Cached renderers, CPU, all three | 5.5 (4.8–5.8) → 5.3 (4.8–5.5) | 9.0 (7.7–10.9) → 9.1 (8.8–10.1) |
| Visible renderer, CPU | 7.5 (6.8–8.4) → 8.1 (8.0–8.5) | 11.4 (10.4–13.5) → 12.9 (12.5–13.2) |
| Main, CPU | 3.7 → 3.9 | 7.3 → 7.7 |
| pty-host, CPU | 9.8 (8.9–10.1) → 10.3 (10.1–10.7) | 19.6 (17.9–22.8) → 21.1 (20.5–21.6) |
| Main event-loop delay p50 / p99 | 1.6 / 2.8 → 1.6 / 2.7 ms | 1.4 / 2.8 → 1.5 / 2.9 ms |

Switches, one value per launch (develop-1/develop-2 → branch-1/branch-2). The warm switches run after the windows, so on the PR the first warm switch to each cached project reveals released panes and recovers their history.

| Switch                        |       fleet develop → PR |  saturation develop → PR |
| ----------------------------- | -----------------------: | -----------------------: |
| Warm, reveal p50              |     44 / 45 → 43 / 44 ms |     48 / 47 → 42 / 46 ms |
| Warm, reveal p95              |    65 / 244 → 69 / 71 ms |   140 / 157 → 65 / 69 ms |
| Warm, typed nonce painted p50 | 123 / 128 → 127 / 126 ms | 128 / 131 → 123 / 128 ms |
| Warm, typed nonce painted p95 | 164 / 377 → 176 / 177 ms | 242 / 297 → 175 / 170 ms |
| Cold, reveal                  | 245 / 326 → 246 / 236 ms | 248 / 256 → 248 / 238 ms |

Total cached-renderer footprint by window, MB:

| Launch    | tier       |   1 |   2 |   3 |   4 |   5 |   6 |   7 |   8 |
| --------- | ---------- | --: | --: | --: | --: | --: | --: | --: | --: |
| develop-1 | fleet      | 493 | 496 | 507 | 511 | 525 | 542 | 543 | 543 |
| develop-2 | fleet      | 492 | 494 | 506 | 509 | 523 | 539 | 532 | 537 |
| branch-1  | fleet      | 493 | 496 | 506 | 500 | 466 | 456 | 462 | 468 |
| branch-2  | fleet      | 494 | 493 | 502 | 492 | 459 | 467 | 472 | 474 |
| develop-1 | saturation | 596 | 628 | 629 | 633 | 635 | 637 | 638 | 645 |
| develop-2 | saturation | 598 | 634 | 634 | 639 | 643 | 646 | 647 | 649 |
| branch-1  | saturation | 596 | 627 | 628 | 615 | 577 | 578 | 573 | 571 |
| branch-2  | saturation | 595 | 626 | 629 | 614 | 577 | 578 | 574 | 570 |

## What it shows

**The cached footprint falls well beyond the A/A noise band at both tiers.** The three cached renderers hold 73 MB less at fleet (−13.5%) and 72 MB less at saturation (−11.2%). `develop`'s A/A spread over the same windows is 11 MB at fleet and 12 MB at saturation, the PR's is 18 MB and 8 MB, and the two builds' ranges sit 58 MB and 59 MB apart. Each cached renderer's median drops by 17–31 MB at fleet and 22.5–26 MB at saturation, about 6 MB per agent pane on average (the total's median drop over 12 panes).

**It holds on harness-valid results alone, at fleet.** Four results failed the correctness smoke (below), which marks them `valid: false`. Counting only valid ones, fleet compares `develop-2` with both PR launches: 537 (532–539) → 467.5 (456–474) MB, a 69.5 MB drop with the ranges 58 MB apart. At saturation only `develop-2` is valid, so no valid-only comparison exists there. The saturation results failed nothing but the smoke, which runs after every window and fails on a view the PR can't have released, so their windows are still read here.

**The drop arrives after the dwell.** Both builds track each other for the first three windows. The PR's cached total turns down in window 4 and is in a lower range from windows 5-6 in all four PR runs, a little over 2 minutes after the last view was cached. `develop`'s keeps rising, slowly once its fleet buffers are full, and both of its saturation runs peak in window 8. Each view's own drop lands in window 4, 5 or 6, in no fixed order across runs. Footprint falls when the trimmed buffer is collected and its pages returned, not at the release itself, so the window a view drops in doesn't time its release.

**No other metric in the table separates.** Every other row's ranges overlap between the builds at both tiers: the visible renderer's, the pty-host's and Main's footprints, every CPU row, and Main's event-loop delay. The GPU's CPU, outside the table, overlaps too. Cached-renderer CPU holds because a released pane still parses every byte it receives.

**The guarded switch metrics hold.** Warm typed-nonce p50 overlaps at both tiers (123–131 ms on `develop`, 123–128 ms on the PR), and so do the cold reveals. At saturation, warm reveal p50 and p95 and warm nonce p95 read lower on the PR with separate ranges, from two launches a build, both PR ones with a failed smoke. At fleet every switch row overlaps. The PR's four warm p95s are tight (65–71 ms reveal, 170–177 ms nonce), while `develop`'s two launches range up to 244 ms and 377 ms. Revealing a released pane repaints its screen first and backfills its history behind it, and that backfill lands after the reveal mark, so the reveal figure doesn't include it. None of this is a claim about total reveal work.

**Correctness smoke: one base-level failure, on both builds.** The smoke after the switches checks every revealed agent's last visible line. Four of the eight results failed it, always the same way: one pane in slot 3, the project the forced-cold switches destroy and recreate, holds its last line at the bottom of its buffer, but its viewport sits above it (`viewportY` 4968 at fleet, 3699–3709 at saturation, with `baseY` 5000). It happened in `develop-1` at both tiers and in both PR saturation runs. Every failing pane had a full 5,000-line buffer, which the 3-window baseline never reached at fleet. The PR's release can't reach it. The perf marks time it: in all eight results the smoke reveals slot 3 9 s after the last cold switch recreated it, and 8–9 s after it was cached again. Its panes are new instances whose 2-minute cached timer has barely started. All four PR fleet and `develop-2` results passed the smoke. A failed smoke fails the Playwright test and marks the result `valid: false`, and the compare script refuses any comparison that includes such a result. The smoke runs after every window, so the windows themselves were all measured.

## Not measured here

- **Per-terminal retained-buffer bytes.** The harness reads process footprint, not xterm buffer bytes. The PR keeps 200 of 5,000 lines (25x fewer), and its own unit test (`TerminalHistoryReleaseController.test.ts`) estimates a real xterm's cell-storage bytes from its line count and width, and finds them cut by more than 10x at 180 columns. The footprint drop per pane here, about 6 MB at the harness's narrower panes, is the process-level view of the same change.
- **Long animation frames on reveal.** The harness doesn't record them. The reveal and typed-nonce timings above are the closest it gets.
- **Scrollback contents after backfill.** The smoke checks only the last visible line. Matching scrollback and search reaching the oldest retained line are #18361's and the PR's unit tests' job.

## Noise

A/A within each build, over windows 6-8 of both launches:

- **Cached renderers' footprint**: `develop` 532–543 MB at fleet and 637–649 MB at saturation, per-launch medians 543 and 537, 638 and 647. The PR's 456–474 MB and 570–578 MB, per-launch medians 462 and 472, 573 and 574. Each build's spread is under 4%, and the change is 11–14%.
- **Window choice.** The headline survives other post-dwell slices. Windows 5-8 give a 71.5 MB drop at fleet and 68.5 MB at saturation, with the ranges 49 MB and 57 MB apart. Window 8 alone gives 69 MB and 76.5 MB, with gaps of 63 MB and 74 MB. Pooling all eight windows mixes readings from before and after the dwell, and those ranges overlap.
- **Switch p95s on `develop`** vary widely between its two launches (warm reveal p95 65 and 244 ms at fleet, warm nonce p95 164 and 377 ms), so they can't resolve a change in either direction from two launches. The PR's four values are tight, but with two `develop` launches any tail difference is a reading, not a result.
- **CPU, by the compare's `max/min − 1`.** On `develop`, the visible renderer's CPU varies by up to 30.4% and the GPU's by up to 36.8%, as in the earlier runs.

Regenerate the headline from the companion JSON, for example `jq '.runs[] | {label, tier, cached: .headline["footprintMb.renderer:cached"][5:8]}' docs/performance/2026-12-06-cached-project-history-release.json`. `npm run perf cached-project-streaming-compare` refuses the four results whose smoke failed and pools all eight windows, so it doesn't reproduce this table.
