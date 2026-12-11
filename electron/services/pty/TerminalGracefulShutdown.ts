import { getEffectiveAgentConfig } from "../../../shared/config/agentRegistry.js";
import { getPluginAgentRegistry } from "../../../shared/config/pluginAgentRegistry.js";
import type { AgentGatedKeyEscalation } from "../../../shared/config/agentRegistry.js";
import { supportsSessionIdAssignment } from "../../../shared/types/agentSettings.js";
import { stripAnsiCodes } from "../../../shared/utils/artifactParser.js";
import { formatErrorMessage } from "../../../shared/utils/errorMessage.js";
import {
  GRACEFUL_SHUTDOWN_TIMEOUT_MS,
  GRACEFUL_SHUTDOWN_BUFFER_SIZE,
  GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS,
  type TerminalInfo,
} from "./types.js";
import { createSessionIdMatcher } from "./sessionIdCapture.js";
import { getLiveAgentId } from "./terminalTitle.js";
import { normalizeSubmitEnterDelay } from "./terminalInput.js";
import { createLogger } from "../../utils/logger.js";

const logger = createLogger("pty:TerminalGracefulShutdown");

export interface TerminalGracefulShutdownHost {
  readonly terminalInfo: TerminalInfo;
  readonly isAgentLive: boolean;
  /**
   * Take exclusive ownership of the terminal's input for the teardown and
   * return the release. Shutdown writes bypass the normal input path, so
   * anything still draining there would interleave with them (#11851).
   */
  acquireInputLock(): () => void;
  /**
   * Open the capture window and return its close (#12432). While open, the
   * host keeps this PTY's reads flowing past its memory and backpressure holds,
   * which otherwise outlast the whole teardown budget. Opened only once the
   * capture listeners exist, since reads can resume the moment it opens.
   */
  enterCaptureMode(): () => void;
  kill(reason: string): void;
}

/**
 * Which branch of `gracefulShutdown()` resolved this terminal. Logged so a
 * restore that falls through to a fresh launch can be traced back to a cause:
 * `timeout` points at the 2.5s budget, `agent-not-live` at state detection,
 * `exited-no-match` at the agent's `sessionIdPattern`, and the write/demotion
 * outcomes at the quit signal never landing (#11591).
 *
 * Success collapses into a single `captured` — whether the id arrived
 * mid-stream or on the last-chance match at exit doesn't explain anything,
 * because nothing went wrong. Failure stays granular for the opposite reason:
 * each bucket points at a different suspect.
 *
 * A stalled gated escalation (#11851) deliberately gets no bucket of its own.
 * Running out of gate matches or presses stops the ESCALATION, not the
 * teardown: the remaining budget is still spent listening, so the terminal
 * ends on whichever of `captured` / `exited-no-match` / `timeout` it earns.
 * How far the escalation got rides the same log line as `pressesSent` instead,
 * which keeps every outcome a distinct branch.
 *
 * `preassigned` is a third thing: not a capture that succeeded but a capture
 * that was never needed, because the id was chosen at launch (#11782). It stays
 * its own bucket so the outcome counts still say how the scrape itself is
 * doing — folding it into `captured` would inflate that rate with terminals the
 * scrape never ran for.
 *
 * `awaiting-approval` is a scrape refused on purpose (#13842): the agent was
 * seen showing an approval selector, before the first write or between two,
 * where the quit bytes would be read as the answer. A missing id there points
 * at the prompt, not at the scrape.
 */
export type GracefulShutdownOutcome =
  | "already-exited"
  | "already-killed"
  | "agent-not-live"
  | "no-resume-config"
  | "awaiting-approval"
  | "no-quit-signal"
  | "captured"
  | "preassigned"
  | "timeout"
  | "exited-no-pattern"
  | "exited-no-match"
  | "prelude-write-failed"
  | "demoted-during-clear-delay"
  | "demoted-during-submit-delay"
  | "demoted-during-gated-signal"
  | "quit-signal-write-failed"
  | "gated-signal-write-failed";

/**
 * A plugin author's `sessionIdPattern` is the one capture input Daintree didn't
 * write, and a miss degrades restore silently. The pattern is searched
 * unanchored without the `m` flag, so an anchored one matches nothing.
 * Built-in agents are skipped: their patterns are tested here.
 */
function warnPluginPatternNeverMatched(
  agentId: string,
  terminalId: string,
  outcome: GracefulShutdownOutcome
): void {
  // The pty-host holds only the flattened mirror, not the per-plugin map, so
  // membership is the signal. A built-in or user agent of the same id wins the
  // merge, and then the effective config no longer carries the plugin's resume.
  const declared = getPluginAgentRegistry()[agentId]?.resumeTemplate;
  if (!declared || getEffectiveAgentConfig(agentId)?.resumeTemplate !== declared) return;
  logger.warn(
    "Plugin agent's resume.sessionIdPattern matched nothing in the output during graceful shutdown, so no session id was captured. The pattern is searched unanchored, without the multiline flag, so ^ only matches the first character.",
    { terminalId, agentId, outcome }
  );
}

/**
 * Issue the agent's `quitCommand` / `shutdownKeySequence`, optionally wait
 * for a `session-id` echo to land, then `kill("graceful-shutdown")`. Used
 * by Daintree's resume flow to capture a chat session ID before tearing
 * down the PTY. Returns the captured session id, or `null` if the agent
 * has no resume config, has already exited, is waiting on an approval,
 * demoted before shutdown, or the timeout fires before a match.
 *
 * Every agent terminal emits exactly one `info` line naming its
 * {@link GracefulShutdownOutcome}; terminals with no agent identity stay
 * silent. Callers get the bare id back — the outcome rides the log rather
 * than the return type, so no caller signature has to widen for it.
 */
export async function gracefulShutdown(host: TerminalGracefulShutdownHost): Promise<string | null> {
  const startedAt = Date.now();
  const terminal = host.terminalInfo;

  // Scope gate: only agent terminals get an outcome line. A plain shell has
  // neither agent id, so `host.isAgentLive` is already false for it — without
  // this gate every non-agent pane would log `agent-not-live` on each quit.
  // Deliberately hoisted above the liveness gate: `getLiveAgentId` and
  // `isAgentLive` are both pure field reads, so the ordering swap is invisible
  // and both paths still return null. Don't "restore" the original order.
  const liveAgentId = getLiveAgentId(terminal);
  if (!liveAgentId) {
    return null;
  }

  // Never log the captured session id itself — it's a resume credential
  // (`--resume <id>`) and `logs.getAll` serves this buffer to agents verbatim.
  // `captured` carries everything the issue asked for.
  // Presses the gated escalation actually got out (#11851). Zero for every
  // agent on the `quitCommand` path, which is what makes the field readable:
  // a Codex line reading `captured` with 1 press and one reading `timeout`
  // with 3 are different stories, and neither needs its own outcome bucket.
  let pressesSent = 0;
  const logOutcome = (outcome: GracefulShutdownOutcome, captured: boolean): void => {
    logger.info("Graceful shutdown capture outcome", {
      terminalId: terminal.id,
      projectId: terminal.projectId ?? null,
      agentId: liveAgentId,
      outcome,
      captured,
      pressesSent,
      elapsedMs: Date.now() - startedAt,
    });
  };

  // Split rather than folded into one bucket: `wasKilled` is set when a kill
  // is *requested*, while `isExited` means the process is actually gone. A
  // terminal that is only `wasKilled` has something else tearing it down
  // concurrently — a different suspect from one that had already exited.
  if (terminal.isExited) {
    logOutcome("already-exited", false);
    return null;
  }
  if (terminal.wasKilled) {
    logOutcome("already-killed", false);
    return null;
  }

  // Don't inject quit into terminals whose agent already exited — e.g.
  // user typed /quit and the terminal demoted to a plain shell. The
  // launchAgentId persists for identity, but the agent is gone.
  if (!host.isAgentLive) {
    logOutcome("agent-not-live", false);
    return null;
  }

  const agentConfig = getEffectiveAgentConfig(liveAgentId);
  const resume = agentConfig?.resume;

  // Nothing to send — agent has no resume config or the config supplies
  // neither a quit command nor a key sequence we can emit on shutdown.
  if (!resume) {
    logOutcome("no-resume-config", false);
    return null;
  }

  // The id was chosen at launch, so there is nothing to scrape (#11782). Kill
  // without writing a single byte into the PTY, which is what makes the whole
  // class of scrape failures unreachable for these agents: the quit signal
  // can't be swallowed by a modal, can't be steered into a running turn as
  // chat text (burning tokens and polluting the transcript), and can't be
  // over-sent to the point of killing the process before it prints anything.
  // It also gives back the timeout budget — this path costs no wall clock at
  // all, where the scrape spends up to GRACEFUL_SHUTDOWN_TIMEOUT_MS per
  // terminal, most expensively on app quit when they all run at once.
  //
  // Deliberately gated on the agent declaring `assignSessionIdArgs` rather than
  // on the id merely being present: agents that still mint their own id keep
  // the scrape as their only capture path, so skipping it for them would drop
  // an id that only teardown can observe.
  //
  // The id belongs to whatever this terminal LAUNCHED, so the live agent has to
  // still be that agent. A pane that launched one agent and now hosts another
  // (the user quit it and started a different CLI by hand) carries an id from
  // the previous conversation — returning it would file one agent's session
  // under another's and restore would resume the wrong thing.
  if (
    terminal.agentSessionId &&
    liveAgentId === terminal.launchAgentId &&
    supportsSessionIdAssignment(liveAgentId)
  ) {
    const preassignedId = terminal.agentSessionId;
    logOutcome("preassigned", true);
    host.kill("graceful-shutdown");
    return preassignedId;
  }

  // Every quit signal below ends in Enter, a key press or Ctrl-C, and at an
  // approval selector any of those can be taken as the answer — approving
  // whatever the agent asked to do on the way out (#13842). Write nothing and
  // leave the kill to the caller; losing a scraped id costs a fresh launch on
  // restore, which is the cheaper mistake. Questions and errors leave the agent
  // at its composer, where the quit command is the ordinary way out. The
  // reason is only read while waiting: a record can keep a stale one after.
  // Re-read between writes too, since detection can lag a selector already on
  // screen.
  const atApproval = (): boolean =>
    terminal.agentState === "waiting" && terminal.waitingReason === "approval";
  if (atApproval()) {
    logOutcome("awaiting-approval", false);
    return null;
  }
  // Structured escalation is `session-id`-only, so the union has to be narrowed
  // before the field exists. It REPLACES the quit-command path rather than
  // preceding it: the type makes them mutually exclusive, and falling back to
  // `quitCommand` after a stalled escalation would write the very text into the
  // transcript that the escalation exists to keep out (#11851).
  const shutdownSignal = resume.kind === "session-id" ? resume.shutdownSignal : undefined;
  const quitCommand = resume.quitCommand;
  const shutdownKeySequence = resume.shutdownKeySequence;
  if (!quitCommand && !shutdownKeySequence && !shutdownSignal) {
    logOutcome("no-quit-signal", false);
    return null;
  }
  const quitSubmitEnterDelayMs = normalizeSubmitEnterDelay(
    agentConfig?.capabilities?.submitEnterDelayMs
  );
  const quitSubmitMode = agentConfig?.capabilities?.quitSubmitMode ?? "split-write";

  // Only a declared `sessionIdPattern` triggers the post-quit capture loop.
  // Other kinds (rolling-history, named-target, project-scoped) just send the
  // quit signal and resolve null. Lesson from #4781: never run the capture loop
  // for non-`session-id` agents — directory-scoped sessions (Kiro) don't emit
  // IDs and the ghost regex would either time out or false-positive on
  // unrelated output. A `session-id` agent that omits the pattern is the same
  // case (#11851): it resumes by an id this tree can hold but never observes
  // one being printed, so a pattern would be a ghost regex too.
  const sessionIdPattern = resume.kind === "session-id" ? resume.sessionIdPattern : undefined;
  // First match, not last: this buffer starts empty at the quit signal, so it is
  // already scoped to the teardown and the earliest match in it is the agent's
  // own hint. The passive boundaries (#12179) scan a rolling buffer instead and
  // take the last match for exactly the opposite reason.
  const matcher = createSessionIdMatcher(sessionIdPattern);

  let shutdownBuffer = "";
  let resolved = false;

  // The overall budget as an instant, not just a timer. A timer callback only
  // runs when the loop gets a turn, so an `onData` that began before the
  // deadline can settle a gate and have its continuation write AFTER it if the
  // pty-host stalls in between — on app quit, under load, which is exactly when
  // that happens. The timer wakes the teardown; this is what bounds the writes.
  const deadlineAt = startedAt + GRACEFUL_SHUTDOWN_TIMEOUT_MS;

  // Held for the whole teardown so nothing else can write between our bytes,
  // and released on every exit path by the `finally` below — including a
  // throwing `host.kill()`, which would otherwise strand the terminal's input.
  const releaseInputLock = host.acquireInputLock();
  // Assigned inside the executor below; the cast keeps TS from narrowing the
  // `finally` read to the initial null.
  let exitCaptureMode = null as (() => void) | null;
  try {
    return await new Promise<string | null>((resolve) => {
      // Pre-declared so finish() can dispose them centrally (forward reference).
      // No-op sentinel keeps disposal safe even on synchronous early-exit paths
      // before assignment. node-pty's IDisposable scan is idempotent, so the
      // existing branch-local dispose calls remain harmless double-disposes.
      let origOnData: { dispose(): void } = { dispose() {} };
      let origOnExit: { dispose(): void } = { dispose() {} };

      // At most one gate arm is live at a time, created immediately before each
      // press and settled by the first of: a fresh `gateTexts` match in
      // `gateProbe`, its own per-press timer, or `finish()`. `settled` is the
      // latch that makes Ratatui's full-frame redraws harmless — a footer gate
      // is repainted on every tick, so without it one press would keep
      // re-arming the escalation off a single stale frame.
      let gateArm: {
        settled: boolean;
        timer: NodeJS.Timeout | null;
        resolve: (matched: boolean) => void;
      } | null = null;
      // Output since the CURRENT press only. Reset per press rather than scanned
      // by offset into `shutdownBuffer`, whose tail truncation would shift any
      // stored index; accumulating also means a gate split across two PTY
      // chunks still matches.
      let gateProbe = "";
      // Latched by a quitting text or the start of a resume hint, including
      // during a settle wait, where there is no arm to settle. Once the TUI is
      // quitting, no press is safe.
      let quitSeen = false;
      // The wait between a gate and the next press (`pressSettleMs`), held so
      // `finish()` can wake it instead of leaving its timer behind.
      let settleWait: { timer: NodeJS.Timeout; wake: () => void } | null = null;
      // An agent that settles between presses has a window with no arm, from
      // the gate that opened to the next press, and a quit or a hint in it has
      // to stop that press. Without a settle there is no such window, and the
      // first press is never held back, so both keep their old behaviour.
      const watchingBetweenPresses = (): boolean =>
        pressesSent > 0 && (shutdownSignal?.pressSettleMs ?? 0) > 0;

      const settleGateArm = (matched: boolean): void => {
        const arm = gateArm;
        if (!arm || arm.settled) return;
        arm.settled = true;
        if (arm.timer) clearTimeout(arm.timer);
        gateArm = null;
        arm.resolve(matched);
      };

      let provisionalMatchSeen = false;

      const finish = (sessionId: string | null, outcome: GracefulShutdownOutcome) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timer);
        // Unblocks an escalation parked on its gate and clears that press's
        // timer; the loop re-checks `resolved` after every await, so it stops
        // rather than sending a press into a process that is already going.
        settleGateArm(false);
        settleWait?.wake();

        // Dispose listeners before kill() so a synchronous onExit during teardown
        // can't re-enter this path. Lesson from #4974: order matters in shutdown.
        origOnData.dispose();
        origOnExit.dispose();

        if (sessionId) {
          terminal.agentSessionId = sessionId;
          terminal.sessionIdCapturedAtTeardown = true;
        }

        // Logged before kill() so a throwing kill can't erase the diagnostic, and
        // after the `resolved` guard so a losing racer never double-logs.
        logOutcome(outcome, sessionId !== null);
        // A provisional match means the pattern did find an id and was only
        // waiting for a trailing character, so it is not the author's miss.
        if (
          matcher &&
          !provisionalMatchSeen &&
          (outcome === "exited-no-match" || outcome === "timeout")
        ) {
          warnPluginPatternNeverMatched(liveAgentId, terminal.id, outcome);
        }

        // A throwing kill must not escape. `finish()` is reached from the
        // `onData`/`onExit` listeners, so an escaping throw unwinds into
        // node-pty's emitter instead of this promise — which would then never
        // settle, stranding the input lock the `finally` below releases and
        // hanging the caller's own timeout. Swallow it and resolve: the
        // terminal is still live, and `PtyManager.gracefulKill` already has a
        // fallback kill for exactly that observation.
        try {
          host.kill("graceful-shutdown");
        } catch (error) {
          logger.warn("Graceful shutdown kill threw; falling through to the caller", {
            terminalId: terminal.id,
            error: formatErrorMessage(error, "kill threw a non-Error"),
          });
        }
        resolve(sessionId);
      };

      const timer = setTimeout(() => finish(null, "timeout"), GRACEFUL_SHUTDOWN_TIMEOUT_MS);

      origOnData = terminal.ptyProcess.onData((data: string) => {
        if (resolved) return;

        // Gate first so the escalation is never starved by an early `return`
        // below, but settled only after the capture check — a frame that carries
        // both a gate and the resume hint must resolve as a capture, not as
        // permission to press again.
        //
        // Both buffers are matched BEFORE they are trimmed to their cap. Reads
        // held back by a pause arrive as one large chunk once they resume, and
        // trimming first would drop whatever sits at its head (#12432).
        let gateMatched = false;
        if (shutdownSignal && (gateArm || watchingBetweenPresses()) && !quitSeen) {
          gateProbe += data;
          const visible = stripAnsiCodes(gateProbe);
          // A press seen quitting the TUI ends the escalation even with a gate
          // beside it. A gate proves only that its text was DELIVERED after the
          // press, not printed after it: held-back reads resume as one burst
          // (#12432), and an acknowledgement printed before the press can ride
          // in with the shutdown that press started.
          if (shutdownSignal.quittingTexts?.some((text) => visible.includes(text))) {
            quitSeen = true;
            settleGateArm(false);
          } else if (gateArm) {
            gateMatched = shutdownSignal.gateTexts.some((gate) => visible.includes(gate));
          }
        }
        if (gateProbe.length > GRACEFUL_SHUTDOWN_BUFFER_SIZE) {
          gateProbe = gateProbe.slice(-GRACEFUL_SHUTDOWN_BUFFER_SIZE);
        }

        if (!matcher) {
          if (gateMatched) settleGateArm(true);
          return;
        }

        shutdownBuffer += data;
        const match = matcher(shutdownBuffer, { occurrence: "first", boundary: "stream" });
        if (shutdownBuffer.length > GRACEFUL_SHUTDOWN_BUFFER_SIZE) {
          shutdownBuffer = shutdownBuffer.slice(-GRACEFUL_SHUTDOWN_BUFFER_SIZE);
        }
        if (match.kind !== "none") {
          if (match.kind === "needs-boundary") provisionalMatchSeen = true;
          // A session id in this chunk means the agent is already on its way
          // out, so this chunk must never also read as permission to press
          // again — including when the capture below turns out to be
          // provisional. A chunk ending exactly after the id (no trailing
          // boundary yet) would otherwise fall through to the gate and fire the
          // next press at the precise moment the hint is printing. Leaving the
          // arm pending is safe: the next chunk completes the capture, `onExit`
          // takes EOF as the boundary, or the per-press timer stops the
          // escalation without ending the teardown.
          if (gateArm) settleGateArm(false);
          // Between presses there is no arm to settle, so the latch is what
          // keeps the next press from following a hint still arriving.
          if (watchingBetweenPresses()) quitSeen = true;
          // `needs-boundary` means the id may still be mid-arrival, so keep
          // listening: the next chunk completes the capture, or `onExit` takes
          // EOF as the boundary. See the truncation guard in `sessionIdCapture`.
          if (match.kind === "match") {
            finish(match.sessionId, "captured");
            return;
          }
        }

        if (gateMatched) settleGateArm(true);
      });

      origOnExit = terminal.ptyProcess.onExit(() => {
        if (!matcher) {
          finish(null, "exited-no-pattern");
          return;
        }
        const match = matcher(shutdownBuffer, { occurrence: "first", boundary: "eof" });
        const sessionId = match.kind === "match" ? match.sessionId : null;
        finish(sessionId, sessionId ? "captured" : "exited-no-match");
      });

      // Escalate one press at a time, gated on the agent's own acknowledgement
      // of the last one (#11851, #15267). Nothing else is written: no
      // input-clear prelude (its Ctrl-E/Ctrl-U readline assumption does not
      // hold here, and a draft doesn't stop a press from quitting: Codex clears
      // it, agy leaves it in place and arms the exit regardless) and no quit
      // command.
      //
      // Running out of gate matches or presses ends the ESCALATION, never the
      // teardown. Codex's resume hint was measured landing 0.76-1.16s after the
      // first press, so killing at the first unanswered gate would throw away captures
      // the old code would have caught — a press that quit the agent outright,
      // or one that dismissed a modal without printing a gate, prints its
      // hint with no further gate ever appearing. Stop pressing, keep
      // listening, and let the normal outcomes decide.
      const runGatedEscalation = async (signal: AgentGatedKeyEscalation): Promise<void> => {
        while (pressesSent < signal.maxPresses) {
          if (resolved || quitSeen) return;
          if (Date.now() >= deadlineAt) return;

          // Same demotion guard the quit path uses between its writes: if the
          // agent exited between presses, the next one lands in a plain shell.
          if (!host.isAgentLive) {
            finish(null, "demoted-during-gated-signal");
            return;
          }
          if (atApproval()) {
            finish(null, "awaiting-approval");
            return;
          }
          // Something else is tearing the terminal down (a kill sets
          // `wasKilled` before the exit arrives). Stop pressing and let its exit
          // or the deadline end the teardown.
          if (terminal.wasKilled || terminal.isExited) return;

          // Armed BEFORE the write so a footer arriving in the same tick as the
          // press is still counted; `gateProbe` resets with it so only output
          // produced by THIS press can satisfy it.
          gateProbe = "";
          const armed = new Promise<boolean>((resolveArm) => {
            const arm = {
              settled: false,
              timer: null as NodeJS.Timeout | null,
              resolve: resolveArm,
            };
            arm.timer = setTimeout(() => settleGateArm(false), signal.perPressTimeoutMs);
            gateArm = arm;
          });

          try {
            terminal.ptyProcess.write(signal.keySequence);
          } catch {
            settleGateArm(false);
            finish(null, "gated-signal-write-failed");
            return;
          }
          pressesSent++;

          const matchedGate = await armed;
          if (resolved) return;

          // A press whose gate never matched is the end of the escalation: with
          // no positive proof the TUI is still holding raw mode, the next press
          // could be a real SIGINT that kills the process before it prints
          // anything (three ungated presses produced nothing at all after 12s).
          if (!matchedGate) return;

          // The output keeps feeding `gateProbe` through the wait, so a quit
          // that starts in it is still seen; the checks at the top of the loop
          // cover the rest.
          const settleMs = signal.pressSettleMs ?? 0;
          if (settleMs > 0 && pressesSent < signal.maxPresses) {
            await new Promise<void>((resolveWait) => {
              const wait = {
                timer: setTimeout(() => wait.wake(), settleMs),
                wake: () => {
                  clearTimeout(wait.timer);
                  if (settleWait === wait) settleWait = null;
                  resolveWait();
                },
              };
              settleWait = wait;
            });
          }
        }
      };

      // Listeners first, then the capture window: a held-back read can land as
      // soon as reads resume, and it must find somebody listening. A host that
      // fails to open the window costs the protection, not the teardown.
      try {
        exitCaptureMode = host.enterCaptureMode();
      } catch (error) {
        logger.warn("Graceful shutdown could not open its capture window", {
          terminalId: terminal.id,
          error: formatErrorMessage(error, "enterCaptureMode threw a non-Error"),
        });
      }

      (async () => {
        // Resuming reads can deliver the hint, or the exit, before a byte is
        // written — nothing is left to send by then.
        if (resolved) return;
        if (shutdownSignal) {
          await runGatedEscalation(shutdownSignal);
          return;
        }

        // Clear any partial user input at the agent prompt before issuing the quit command.
        // Without this prelude, concatenated input (e.g. "half-typed/quit") is treated as a
        // chat message by the agent and the session-ID line is never emitted. See #5785.
        //   \x05 — Ctrl-E: move cursor to end of line
        //   \x15 — Ctrl-U: erase from cursor to beginning of line
        // ESC is avoided because it navigates/dismisses TUI state in bubbletea and ink CLIs.
        // Not sent on the gated path above: Ctrl-E/Ctrl-U assume readline semantics that
        // the agents taking that path don't have, and a draft doesn't stop their Ctrl-C.
        try {
          terminal.ptyProcess.write("\x05\x15");
        } catch {
          origOnData.dispose();
          origOnExit.dispose();
          finish(null, "prelude-write-failed");
          return;
        }

        await new Promise<void>((r) => setTimeout(r, GRACEFUL_SHUTDOWN_CLEAR_DELAY_MS));

        if (resolved) return;

        // Re-check liveness: if the agent demoted during the clear-delay
        // window (e.g. user typed /quit milliseconds before shutdown), the
        // pending write would land in a plain shell.
        if (!host.isAgentLive) {
          origOnData.dispose();
          origOnExit.dispose();
          finish(null, "demoted-during-clear-delay");
          return;
        }
        if (atApproval()) {
          finish(null, "awaiting-approval");
          return;
        }

        try {
          if (shutdownKeySequence) {
            terminal.ptyProcess.write(shutdownKeySequence);
          }
          if (quitCommand) {
            if (quitSubmitMode === "single-write") {
              // Ink-based TUIs (e.g. Claude Code) require body + Enter in the
              // same PTY write so the slash-command parser sees them in one
              // event-loop tick. A non-zero gap is interpreted as deliberate
              // slow typing, so the command never submits and the
              // session-ID line is never echoed (issue #6981).
              terminal.ptyProcess.write(quitCommand + "\r");
            } else {
              terminal.ptyProcess.write(quitCommand);
              await new Promise<void>((r) => setTimeout(r, quitSubmitEnterDelayMs));

              if (resolved) return;

              if (!host.isAgentLive) {
                origOnData.dispose();
                origOnExit.dispose();
                finish(null, "demoted-during-submit-delay");
                return;
              }
              // The body is typed but inert; it is the Enter that would answer.
              if (atApproval()) {
                finish(null, "awaiting-approval");
                return;
              }

              terminal.ptyProcess.write("\r");
            }
          }
        } catch {
          origOnData.dispose();
          origOnExit.dispose();
          finish(null, "quit-signal-write-failed");
        }
      })();
    });
  } finally {
    // Closed on every exit path, including a throwing kill: a terminal that
    // survives its close must not keep draining past its memory protection.
    if (exitCaptureMode) {
      try {
        exitCaptureMode();
      } catch (error) {
        logger.warn("Graceful shutdown could not close its capture window", {
          terminalId: terminal.id,
          error: formatErrorMessage(error, "exitCaptureMode threw a non-Error"),
        });
      }
    }
    releaseInputLock();
  }
}
