# Cached project views while their plain terminals stream, 6 December 2026

What changes when cached views of a project no window shows stop receiving its plain terminals' output (#18365), measured with the #18362 harness. Per-launch readings are in the companion [`2026-12-06-cached-project-plain-terminals.json`](2026-12-06-cached-project-plain-terminals.json).

## Protocol

Harness and method as in [`2026-12-06-cached-project-streaming.md`](2026-12-06-cached-project-streaming.md), with `CACHED_VIEW_WORKLOAD=plain`: each project runs four copies of the same TUI stream from a program started in a shell, never detected as an agent. Each program writes its own frame count to a progress file once a second, which is the evidence it kept streaming that doesn't depend on what any view received.

One build, `gitHead` b68785ad7a, for every launch. That build predates #18367, which keeps a terminal's cached copies skipped, once one is skipped, until a view restores from a snapshot. That changes nothing in the skip arm, where no copy is sent, and only over-budget stretches in the rollback arm. The two arms differ only in the app's environment:

- **A, rollback**: `DAINTREE_CACHED_VIEW_PLAIN_DELIVERY=1`, today's delivery, where an unfrozen cached view is fed up to the hidden budget. Run with `CACHED_VIEW_EXPECT_INGRESS=1`, so the result is invalid unless every cached pane received and parsed output in both halves of every window and Main relayed to every cached view.
- **B, skip**: the default. Run with `CACHED_VIEW_EXPECT_INGRESS=0`, so the result is invalid unless every cached pane received and parsed nothing in both halves of every window, Main relayed nothing to any cached view, and every cached program's progress count still rose in each half.

Order A B B A, each launch running the fleet tier then saturation in fresh apps: 3 windows of 30 s per tier, 10 warm switches to each cached project, 3 forced-cold switches, then the smoke check that every revealed pane's last visible line is the one its program printed last. That gives 6 windows per arm per tier and one switch percentile per launch. Default resource profile (balanced), so no cached view is frozen. Electron 45.2.3 (Chromium 156.0.8078.80), Apple M4 Max, 16 cores, 64 GB, Darwin 25.3.0.

All eight results are valid, and every smoke check passed in both arms, the skip's reveals included.

The caveats in the #18362 write-up still apply: Playwright keeps every attached page `visible`, so render and GPU figures are pinned-visible, and ingress means Main-relayed IPC.

## Results

Medians over 6 windows per arm per tier. CPU is a percent of one core; rates are per second. "Separate" means the two arms' ranges don't overlap.

| Metric | fleet A → B | saturation A → B |
| --- | --: | --: |
| Cached views, IPC ingress, all three | 28.7 KB → 0 | 757 KB → 0 |
| Cached views, parse callbacks, all three | 111 → 0 | 112 → 0 |
| Main, `terminal:data` relayed | 28.7 KB → 0 | 757 KB → 0 |
| Cached renderers, CPU, all three | 6.9 → 0.2, separate | 11.1 → 0.2, separate |
| Cached renderer, CPU, each | 2.2–2.5 → 0–0.1 | 3.5–3.8 → 0–0.1 |
| Cached views, task time, all three | 38 → 1 ms, separate | 60 → 1 ms, separate |
| Cached renderers, interrupt wakeups, all three | 162 → 5, separate | 163 → 6, separate |
| Cached renderers, footprint, all three | 488 → 463 MB | 542 → 483 MB, separate |
| Main, CPU | 3.4 → 0.4, separate | 6.7 → 0.7, separate |
| pty-host, CPU | 8.0 → 6.0, separate | 15.6 → 12.1 |
| GPU, CPU | 5.2 → 3.5, separate | 9.3 → 7.8, separate |
| pty-host, footprint | 220 → 218 MB | 272 → 278 MB |
| Main event-loop delay p50 / p99 | 1.5 / 2.7 → 1.7 / 2.6 ms | 1.4 / 2.7 → 1.5 / 2.6 ms |
| Warm switch, reveal p50 | 46.7 → 40.2 ms | 46.2 → 39.8 ms |
| Warm switch, typed nonce painted p50 / p95 | 131 / 167 → 125 / 176 ms | 129 / 184 → 126 / 173 ms |
| Cold switch, reveal | 244 → 247 ms | 246 → 238 ms |

## What it shows

**Cached views of an unshown project get none of its plain terminals' output.** Ingress, parse callbacks and Main's relay are exactly 0 in every skip window, while every cached program's progress count kept rising, so the output was produced and held only by the host mirror. Each pane then matched what its program printed last after a reveal.

**Cached renderer CPU falls well beyond the noise band.** The rollback's A-vs-A spread for the three cached renderers' CPU is 6.2–8.6% at fleet and 9.5–13.1% at saturation. The skip's readings are 0.1–1.3% at both tiers, so the ranges are far apart at both tiers. Task time and interrupt wakeups fall by the same order. Main's CPU falls about 90% with the relay, and the pty-host's by a quarter at fleet, since it no longer encodes or queues IPC copies. It still parses every byte into its mirror.

**The guarded metrics hold.** Warm-switch reveal and typed-nonce latency, Main's event-loop delay and the pty-host's CPU all hold or improve, inside the arms' spreads or better. Warm reveal p50 drops about 6 ms at both tiers, with separate ranges. A revealed project's panes repaint from the host snapshot, and that work lands after the reveal mark, so the reveal figure doesn't include it. The reveal-correctness spec (`e2e/full/terminal/cached-terminal-reveal.spec.ts`) is what shows those panes end up right.

**The visible renderer is too noisy to read in either arm.** Its CPU spans 9.6–42.2% across the rollback's saturation windows and 4.1–15.8% across the skip's fleet windows. Its footprint sits in one of two steady states, about 175–210 MB or 240–250 MB, and both arms land in both: `rollback-1` moved into the higher one in its last saturation window, and `skip-2` stayed in the lower one at fleet. The visible project's parse and render rates are the same in both arms (fleet 47 parse callbacks and 19.5 renders a second, saturation 118 and 60), and its terminals' output still comes over the pty-host port, which the change doesn't touch. Nothing here supports a claim about the visible renderer either way.

## Noise

A-vs-A within each arm, by the compare's rule that a strictly positive series can resolve a 2x change only when `max < 2 × min`:

- **Rollback, too noisy for 2x**: the visible renderer's CPU and task time at saturation, Main's lag max at saturation, warm reveal p95 at saturation, and one cached renderer's CPU at fleet (2.0–4.1%). Everything else the table uses resolves 2x.
- **Skip, too noisy for 2x**: every cached-renderer figure, because they sit near zero, where any reading is a large ratio, and the visible renderer's CPU and task time. Main's lag max is noisy too.

Regenerate both with `npm run perf cached-project-streaming-compare -- <the four results of one arm>`, and the table with `--before <rollback results> --after <skip results>`.
