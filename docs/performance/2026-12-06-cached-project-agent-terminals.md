# Cached project views while their agents stream, with the skip, 6 December 2026

What changes when cached views of a project no window shows stop receiving its agents' output (#18369), measured with the #18362 harness. Per-launch readings are in the companion [`2026-12-06-cached-project-agent-terminals.json`](2026-12-06-cached-project-agent-terminals.json).

## Protocol

Harness and method as in [`2026-12-06-cached-project-streaming.md`](2026-12-06-cached-project-streaming.md), with `CACHED_VIEW_WORKLOAD=agent`: each project runs four fake Claude agents from the fanout fixture, launched as agents and detected as `claude`, each printing a TUI stream and an OSC 9;4 progress heartbeat while working. Each program also writes its own frame count to a progress file once a second, which is the evidence it kept streaming that doesn't depend on what any view received.

One build, stamped `131d7ba3ba` in `dist-electron/build-info.json` before the first launch, for every launch. The two arms differ only in the app's environment:

- **A, rollback**: `DAINTREE_CACHED_VIEW_AGENT_DELIVERY=1`, develop's delivery for agents, where an unfrozen cached view is fed up to the hidden budget. Run with `CACHED_VIEW_EXPECT_INGRESS=1`, so the result is invalid unless every cached pane received and parsed output in both halves of every window and Main relayed to every cached view.
- **B, skip**: the default. Run with `CACHED_VIEW_EXPECT_INGRESS=0`, so the result is invalid unless every cached pane received and parsed nothing in both halves of every window, Main relayed nothing to any cached view, and every cached program's progress count still rose in each half.

Order A B B A, each launch running the fleet tier then saturation in fresh apps: 3 windows of 30 s per tier, 10 warm switches to each cached project, 3 forced-cold switches, then the smoke check that every revealed pane's last visible line is the one its program printed last. That gives 6 windows per arm per tier and one switch percentile per launch. Default resource profile (balanced), so no cached view is frozen. Electron 45.2.3 (Chromium 156.0.8078.80), Apple M4 Max, 16 cores, 64 GB, Darwin 25.3.0.

Every launch also records the agent-state changes Main pushed to the views, from launch to the end of the smoke check, for the parity check below.

Three things about the run itself:

- **The first `rollback-2` launch failed its smoke check at fleet** and wrote no saturation result. One revealed pane's buffer ended on its program's last line, `done d39c6592 after step 5515`, but its viewport sat 32 rows above the bottom, so the line the check read was an older one. That is the rollback arm, so develop's delivery. The launch was run again in the same A position, and its fleet result is kept in the companion under `failedRuns`.
- **`gitHead` in the `skip-2` results reads `57c61cb0f0`**, the branch's checkout when the launch started, not the build. The harness took the checkout's HEAD while the branch moved on during the run. It now reads the build stamp, which the rerun of `rollback-2` records. The companion names the build and keeps the recorded value as `recordedGitHead`.
- **The harness changed between `skip-2` and the rerun of `rollback-2`** in what it records about a run and nothing it measures: the build stamp above, and a run counted valid only when every agent's state changed and changed again after its IDLE token. The first three launches meet that rule too.

The measured build predates the branch's last fixes: the title observer's run tracking, the display-mode exemption's sticky flag, the snapshot's mouse encoding and its cursor after a scroll region, the title relay's local-only fallback and the resync label. None of them is on the path these fake Claude agents take: Claude has no title-state patterns and blocks no display modes, and the fixture sets no mouse encoding and no scroll region.

The caveats in the #18362 write-up still apply: Playwright keeps every attached page `visible`, so render and GPU figures are pinned-visible, and ingress means Main-relayed IPC.

## Results

Medians over 6 windows per arm per tier. CPU is a percent of one core; rates are per second. "Separate" means the two arms' ranges don't overlap.

| Metric | fleet A → B | saturation A → B |
| --- | --: | --: |
| Cached views, IPC ingress, all three | 28.8 KB → 0, separate | 764.5 KB → 0, separate |
| Cached views, parse callbacks, all three | 110 → 0, separate | 112 → 0, separate |
| Main, `terminal:data` relayed | 28.8 KB → 0, separate | 764.5 KB → 0, separate |
| Cached renderers, CPU, all three | 6.1 → 0.2, separate | 9.8 → 0.2, separate |
| Cached renderer, CPU, each | 1.8–2.2 → 0–0.2 | 3.1–3.6 → 0–0.2 |
| Cached views, task time, all three | 35 → 1 ms, separate | 58 → 1 ms, separate |
| Cached renderers, interrupt wakeups, all three | 132 → 8, separate | 124 → 8, separate |
| Cached renderers, footprint, all three | 496 → 463 MB, separate | 628 → 476 MB, separate |
| Main, CPU | 3.9 → 0.6, separate | 8.1 → 0.6, separate |
| pty-host, CPU | 10.0 → 10.0 | 23.6 → 22.3 |
| GPU, CPU | 8.6 → 6.7 | 9.9 → 12.2 |
| pty-host, footprint | 213 → 215 MB | 317 → 313 MB |
| Main event-loop delay p50 / p99 | 1.4 / 2.8 → 1.4 / 4.2 ms, not repeated below | 1.1 / 2.8 → 1.3 / 2.9 ms |
| Warm switch, reveal p50 / p95 | 49.5 / 101 → 47.7 / 68 ms | 48.4 / 91 → 38.7 / 59 ms, separate |
| Warm switch, typed nonce painted p50 / p95 | 133 / 215 → 137 / 181 ms | 138 / 218 → 122 / 165 ms |
| Cold switch, reveal | 240 → 249 ms | 245 → 239 ms |

**Soak.** One more launch per arm at fleet, after the four above, on the same build: one 30 s window, then 30 minutes of streaming with each renderer's footprint read once a minute, and its slope fitted by least squares.

| Renderer | rollback, MB/h (first → last MB) | skip, MB/h (first → last MB) |
| -------- | -------------------------------: | ---------------------------: |
| visible  |                +37.4 (183 → 211) |            +30.7 (177 → 200) |
| cached 1 |                 −0.5 (165 → 162) |             +2.9 (161 → 155) |
| cached 2 |                 −3.4 (163 → 156) |             +1.5 (160 → 155) |
| cached 3 |                 −1.9 (168 → 159) |             +3.6 (156 → 152) |

**Main's event-loop delay, again.** The fleet tier's p99 rose with the skip in the table above, so a second A B B A ran at fleet only, after the soak, on the same build: 3 windows a launch and no switches, 6 windows per arm. Ranges over those windows:

| Main                    |     rollback |        skip |
| ----------------------- | -----------: | ----------: |
| event-loop delay p50    |   1.4–1.7 ms |  1.4–1.7 ms |
| event-loop delay p99    |   2.6–2.9 ms |  2.5–2.9 ms |
| event-loop delay max    |  4.1–19.8 ms | 3.1–11.1 ms |
| CPU                     |     4.0–4.5% |    0.6–0.7% |
| `terminal:data` relayed | 28.4–28.9 KB |           0 |

The soak launches' 30 s windows read 2.85 ms at p99 with the rollback and 2.76 ms with the skip. The rerun also repeats the headlines: the three cached renderers' CPU falls from 6.4% to 0.2%, and ingress and relay fall to 0.

## Agent state, with and without the skip

The host observes agent state from the PTY output, upstream of the router that skips the copies, so the skip should leave it untouched. The record agrees, in every launch of both arms at both tiers:

- **Sequence**: all 16 agents went `working` then `waiting`, and nothing else, from launch to the end of the smoke check.
- **Inside the windows**: no state changed while a window was measuring, in either arm.
- **Timing**: each agent's change to `waiting` came 8.04–8.20 s (p50) and 8.35–8.49 s (p95) after its IDLE token, per run, in both arms. The rollback's runs read 8.04, 8.20, 8.09 and 8.19 s at p50, and the skip's 8.09, 8.18, 8.05 and 8.06 s.

The fake agents start working from their banner, before their WORK token, so the IDLE token is the one change the record can time. Title-driven state, which these agents don't have, is covered by the host title observer's unit tests rather than here.

## What it shows

**Cached views of an unshown project get none of its agents' output.** Ingress, parse callbacks and Main's relay are exactly 0 in every skip window, while every cached program's progress count kept rising, so the agents kept producing output that no cached view received. Each pane then showed what its program printed last after a reveal, repainted from the host mirror, in every skip launch.

**Cached renderer CPU falls far beyond the 5x target.** The three cached renderers' CPU falls from 6.15% to 0.22% at fleet and from 9.79% to 0.22% at saturation, by medians, 29x and 45x. The rollback's A-vs-A spread is 4.94–8.84% at fleet and 8.28–12.30% at saturation, and the skip's readings are 0.16–1.84% and 0.18–1.88%, so the ranges are far apart. Task time and interrupt wakeups fall by the same order, and the cached renderers' footprint is 33 MB lower at fleet and 152 MB lower at saturation. Main's CPU falls 85% at fleet and 92% at saturation with the relay.

**Neither arm's cached renderers grow beyond their noise, so the growth target has nothing to cut.** Over 30 minutes the three cached renderers' fitted slopes are −3.4 to −0.5 MB/h with the rollback and +1.5 to +3.6 MB/h with the skip: a few MB an hour either way, inside the 7–20 MB band each renderer's readings moved in, and in both arms every cached renderer ended below where it started. Develop's cached views already hold flat under this load: their xterms keep a bounded scrollback, and #18368 releases a long-hidden pane's history after a 2-minute dwell, which the rollback's log shows firing. A target of 5x lower growth can't be met or missed against a baseline that doesn't grow. What the skip changes is the level: the cached renderers sit 33 MB lower across the three at fleet and 152 MB lower at saturation in the windows above, where the rollback's renderers hold parsed output the skip never sends. The visible renderer grows in both arms, by 37 and 31 MB/h, and the change doesn't touch it.

**The guarded metrics hold.** Warm-switch reveal and typed-nonce latency hold at fleet and improve at saturation, where reveal p50 drops about 10 ms with separate ranges. The pty-host's CPU holds at both tiers: it still parses every byte into its mirror, and now encodes and queues no IPC copies. Main's event-loop delay holds at saturation, 2.5–3.0 ms at p99 against 2.7–4.4 ms. At fleet the first run's skip windows read higher, 2.9–5.6 ms at p99 against 2.7–2.9 ms, with the max at 8.6–22.9 ms against 2.9–6.0 ms. Nothing else repeats that: not the soak's windows, not the rerun's six windows per arm, where the skip reads 2.5–2.9 ms against 2.6–2.9 ms and its max is the lower, and not the plain-terminal skip (#18365), which cut Main's work as far and held p99. Main does less in the skip arm, 0.6% CPU against about 4%, and inside the windows it served 8–19 IPC requests per 10 s in both arms, by the perf marks saved beside each raw result: the extra snapshot fetches the skip brings (555 against 33 in a fleet launch) all land at reveals. This Mac carried other load during the runs (a media-analysis daemon was using more than one core when checked during the soak), and the first run's fleet reading isn't repeated, so it isn't read as the change's.

**The visible renderer and the GPU read higher at saturation, unexplained.** With the skip, the visible renderer's CPU reads 13.3% against 11.7% and the GPU's 12.2% against 9.9%, each median outside the other arm's range though the ranges overlap (12.1–14.7% against 11.4–12.4%, and 10.8–13.6% against 9.7–11.9%). At fleet both read lower, 7.5% against 8.2% and 6.7% against 8.6%. The visible view painted the same frames in both arms, 60 a second at saturation and 20 at fleet, and its terminals come over the pty-host port, which the change doesn't touch. Neither is a guarded metric, and the cause isn't established here; across the processes measured, the skip arm still spends about 14 points of a core less at saturation.

**The reveal is correct.** The smoke check passed in every skip launch. The reveal-correctness spec (`e2e/full/terminal/cached-terminal-reveal.spec.ts`), run on the same build with an agent subject beside the plain ones, and again on a build with the snapshot cursor fix, passes all 15 scenarios, the 5 agent ones included: screen first, typing works, history backfills.

## Noise

A-vs-A within each arm, by the compare's rule that a strictly positive series can resolve a 2x change only when `max < 2 × min`:

- **Rollback, too noisy for 2x**: one cached renderer's CPU at fleet (1.8–4.0%), Main's lag max at both tiers, and warm reveal p95 at fleet. Everything else the table uses resolves 2x.
- **Skip, too noisy for 2x**: every cached-renderer CPU and task time figure and all but one cached renderer's wakeups, because they sit near zero, where any reading is a large ratio, and Main's lag max.

Regenerate both with `npm run perf cached-project-streaming-compare -- <the four results of one arm>`, and the table with `--before <rollback results> --after <skip results>`. The compare refuses results from different builds, so the raw `skip-2` results need their `gitHead` set to the build's, `131d7ba3ba53887e6b96f5822ecf215866b94d9b`, first.
