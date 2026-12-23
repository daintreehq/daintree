import { getEffectiveAgentConfig } from "../../../shared/config/agentRegistry.js";
import {
  isAssignableSessionId,
  supportsSessionIdAssignment,
} from "../../../shared/types/agentSettings.js";
import type { AgentEndObservation } from "../../../shared/types/ipc/agent.js";
import { formatErrorMessage } from "../../../shared/utils/errorMessage.js";
import { createLogger } from "../../utils/logger.js";
import { events } from "../events.js";
import { resolveCaptureBranch, trackAgentSessionCapture } from "./agentSessionCaptureDelivery.js";
import {
  createSessionIdMatcher,
  tailMatchesPattern,
  type SessionIdMatch,
} from "./sessionIdCapture.js";
import type { TerminalInfo } from "./types.js";
import { scheduledRunForRecord } from "../../../shared/utils/scheduledRunProvenance.js";
import { launchChoiceForRecord } from "../../../shared/utils/sessionLaunchChoice.js";

const logger = createLogger("pty:AgentEndCapture");

/**
 * Non-blank trailing lines of output the passive scrape will trust.
 *
 * Taking the last match is not enough on its own: with no real hint printed, the
 * last match would be whatever `codex resume <id>` text the conversation
 * happened to contain. The window is what makes the scrape mean "the agent's
 * farewell".
 *
 * Eight lines, not the four `IdentityWatcher` uses for prompt-return
 * (`SHELL_IDENTITY_FALLBACK_SCAN_LINES`): that scan only has to reach the prompt
 * itself, while this one has to reach PAST the prompt to the hint printed before
 * it. A direnv banner plus a two-line powerlevel10k prompt is four lines on its
 * own. Blank lines are free, so trailing padding costs nothing.
 *
 * This bound only bites on output that actually carries line breaks, which is
 * why {@link CAPTURE_SCAN_CHARS} applies alongside it.
 */
const CAPTURE_SCAN_LINES = 8;

/**
 * The same window expressed in characters, applied alongside the line budget.
 *
 * The line budget alone is not enough, because the scrape cannot count on the
 * text having line breaks at all: `stripAnsiCodes` deletes cursor-positioning
 * escapes with no replacement, so a full-screen TUI repaint arrives as one
 * enormous line and a line budget over it bounds nothing. What a farewell hint
 * always is, whatever the line structure, is CLOSE TO THE END — everything
 * legitimately printed after it (alt-screen restore, a direnv banner, a
 * multi-line prompt) runs to a few hundred characters at most.
 *
 * Deliberately scanned against the RAW pty tail rather than the headless
 * mirror's rendered rows. The mirror looks like the better source — it resolves
 * alt-screen and cursor moves into real rows — but it is wrong twice over here:
 * its rows are physical, with no wrap reflow, so a hint longer than the pane
 * splits mid-id and gets journaled truncated; and xterm parses on a deferred
 * task, so at an exit the mirror is reliably missing the very chunk the farewell
 * arrived in. The raw tail has neither problem: a soft wrap emits no byte, and
 * the forensic buffer is fed synchronously on every chunk.
 */
const CAPTURE_SCAN_CHARS = 400;

/**
 * Which lifecycle boundary is asking. `exit` is the agent's PTY going away;
 * `demotion` is the agent process ending while the pane survives as a shell.
 */
type AgentEndBoundary = "exit" | "demotion";

type AgentEndCaptureOutcome =
  | "captured"
  | "preassigned"
  | "switched"
  | "assistant"
  | "no-resume-config"
  | "no-pattern"
  | "no-match"
  | "needs-boundary"
  | "launch-id";

interface AgentEndCaptureArgs {
  terminalId: string;
  terminal: TerminalInfo;
  /** Agent that just ended — the one whose hint is in the output. */
  agentId: string;
  boundary: AgentEndBoundary;
  /** Raw forensic tail, snapshotted before any teardown that would clear it. */
  recentOutput: string;
}

/**
 * Journal the resumable session of an agent that ended on its own — a natural
 * PTY exit, or a `/quit`-style demotion back to the shell. Daintree-initiated
 * teardown has always captured its own id (`gracefulShutdown`); these two
 * boundaries were the gap, so quitting Codex by hand left the session invisible
 * to the resume palette (#12179).
 *
 * Ships the record to Main over the existing `agent-session:captured` event
 * rather than writing the journal here: Main is the journal's single writer,
 * and it owns retention and the exactly-once ledger.
 *
 * Best-effort throughout — every failure mode resolves to one log line and no
 * record. Never logs the captured id itself, which is a resume credential.
 */
export function captureAgentEndSession(args: AgentEndCaptureArgs): AgentEndObservation {
  const { terminalId, terminal, agentId, boundary, recentOutput } = args;

  const launchedRun =
    terminal.isAssistantTerminal !== true &&
    agentId === terminal.launchAgentId &&
    terminal.agentIncarnation === 0;
  const selfUpdateSucceeded =
    launchedRun &&
    tailMatchesPattern(
      recentOutput,
      getEffectiveAgentConfig(agentId)?.capabilities?.selfUpdateSuccessPattern,
      { tailLines: CAPTURE_SCAN_LINES, tailChars: CAPTURE_SCAN_CHARS }
    );
  const agentResume = getEffectiveAgentConfig(agentId)?.resume;
  const resumeRefused =
    launchedRun &&
    agentResume?.kind === "session-id" &&
    tailMatchesPattern(recentOutput, agentResume.refusalPattern, {
      tailLines: CAPTURE_SCAN_LINES,
      tailChars: CAPTURE_SCAN_CHARS,
    });
  const observe = (resumeHintSeen: boolean): AgentEndObservation => ({
    launchedRun,
    resumeHintSeen,
    selfUpdateSucceeded,
    resumeRefused,
  });

  const logOutcome = (outcome: AgentEndCaptureOutcome): void => {
    logger.info("Passive agent session capture outcome", {
      terminalId,
      projectId: terminal.projectId ?? null,
      agentId,
      boundary,
      outcome,
      captured:
        outcome === "captured" ||
        outcome === "preassigned" ||
        outcome === "switched" ||
        outcome === "launch-id",
      selfUpdateSucceeded,
      resumeRefused,
    });
  };

  // The assistant's overlay terminal is not a resumable grid pane and must
  // never produce a resume record (#12183), exactly as trash expiry skips it.
  if (terminal.isAssistantTerminal === true) {
    logOutcome("assistant");
    return observe(false);
  }

  const resume = agentResume;
  if (resume?.kind !== "session-id") {
    logOutcome("no-resume-config");
    return observe(false);
  }

  const matcher = createSessionIdMatcher(resume.sessionIdPattern);
  const match: SessionIdMatch = matcher
    ? matcher(recentOutput, {
        occurrence: "last",
        // An exited PTY can deliver nothing further, so its end-of-output is a
        // real token boundary. A demoted pane is still live and still writing.
        boundary: boundary === "exit" ? "eof" : "stream",
        tailLines: CAPTURE_SCAN_LINES,
        tailChars: CAPTURE_SCAN_CHARS,
      })
    : { kind: "none" };

  // The id was chosen at launch (#11782), so it needs no scrape. It still has
  // to belong to THIS agent: a pane that launched one agent and now hosts
  // another carries an id from the previous conversation, and filing it under
  // the wrong agent would resume the wrong thing.
  if (
    terminal.agentSessionId &&
    agentId === terminal.launchAgentId &&
    supportsSessionIdAssignment(agentId)
  ) {
    // Choosing the id doesn't pin the conversation: Claude Code's `/resume`
    // and `/clear` move the run to another session without touching argv, and
    // the farewell names the one it ended in (#16377). Only a complete
    // farewell naming another id overrides the assigned one, and only a UUID,
    // the one shape these CLIs mint: an exit with no farewell (a double
    // Ctrl-C prints none) leaves the conversation's own last lines in the
    // window, where `claude --resume abc123` is prose, not a session.
    if (
      match.kind === "match" &&
      match.sessionId !== terminal.agentSessionId &&
      isAssignableSessionId(match.sessionId)
    ) {
      // The host's copy is what a renderer reload and a later close read, so
      // it follows the launched run to where it ended. A later run in the same
      // shell is another conversation, not this pane's.
      if (launchedRun) terminal.agentSessionId = match.sessionId;
      emitCapture(args, match.sessionId);
      logOutcome("switched");
      return observe(true);
    }
    emitCapture(args, terminal.agentSessionId);
    logOutcome("preassigned");
    return observe(true);
  }

  if (!matcher) {
    logOutcome("no-pattern");
    return observe(false);
  }

  if (match.kind !== "match") {
    // No farewell, but the launched run was opened on a known conversation —
    // a restored `codex resume <id>` that exited at its updater, say. Journal
    // that id so closing the pane can't lose it (#13226). Titleless: the
    // pane's title describes whatever conversation the user ended in, which
    // `/resume` or `/new` may have switched without a trace, so it can't be
    // filed against the id the pane happened to launch with.
    if (launchedRun && terminal.agentSessionId) {
      emitCapture(args, terminal.agentSessionId, { titleless: true });
      logOutcome("launch-id");
    } else {
      logOutcome(match.kind === "needs-boundary" ? "needs-boundary" : "no-match");
    }
    return observe(false);
  }

  // A copy the host already holds follows the launched run to where it ended:
  // a reloaded view reads it ahead of the saved pane (#18552).
  if (launchedRun && terminal.agentSessionId) terminal.agentSessionId = match.sessionId;
  emitCapture(args, match.sessionId);
  logOutcome("captured");
  return observe(true);
}

function emitCapture(
  args: AgentEndCaptureArgs,
  sessionId: string,
  options: { titleless?: boolean } = {}
): void {
  const { terminalId, terminal, agentId, boundary } = args;

  // Read every field before the caller's own teardown rewrites the title or
  // clears identity (lesson #5948), and hold `cwd` across the async branch
  // probe so a respawn can't retarget it.
  const cwd = terminal.cwd;
  const record = {
    sessionId,
    agentId,
    worktreeId: terminal.worktreeId ?? null,
    // The observed task title unless the user locked the title, matching every
    // other close path — a locked record should read like the frozen live tab.
    title: options.titleless
      ? null
      : ((terminal.titleMode === "user"
          ? terminal.title
          : (terminal.lastObservedTitle ?? terminal.title)) ?? null),
    projectId: terminal.projectId ?? null,
    // Flags and model describe the agent Daintree launched. A different agent
    // the user started by hand in the same pane must not inherit them.
    // So does the scheduled run, which a later hand-started run of the same CLI
    // (a respawn in this PTY) doesn't take either.
    ...(agentId === terminal.launchAgentId
      ? {
          agentLaunchFlags: terminal.agentLaunchFlags,
          agentModelId: terminal.agentModelId,
          ...scheduledRunForRecord(terminal),
          ...launchChoiceForRecord(terminal),
        }
      : {}),
    cwd: cwd || undefined,
    closedBy: "exit" as const,
    // Named so a later close of the pane, once the user trashes it, can find
    // this record: the agent ended first, and nothing is captured after it.
    terminal: { id: terminalId, spawnedAt: terminal.spawnedAt },
  };

  // Main's ledger journals at most once per (terminalId, generation), whatever
  // the session id. That is the right key for an exit — one PTY incarnation
  // closes once — and the wrong one for a demotion, where the shell survives and
  // can host several agent runs in the same generation: gating there would let
  // the first `/quit` consume the slot and silently drop every later session,
  // including one a Daintree-initiated close captured. `null` is the journal's
  // explicit fail-open, leaving sessionId dedupe to collapse true duplicates.
  const launchGeneration = boundary === "exit" ? terminal.launchGeneration : null;
  // The run itself, read now: the branch lookup below yields, and a run
  // started in the meantime would otherwise claim this farewell.
  const run =
    typeof terminal.launchGeneration === "number"
      ? { launchGeneration: terminal.launchGeneration, agentIncarnation: terminal.agentIncarnation }
      : undefined;

  const delivery = (async () => {
    try {
      // Best-effort branch stamp for resume sanity checks, mirroring the
      // trash-expiry capture: the pty-host has FS access but no WorkspaceClient,
      // and the lookup is bounded, never throws, and is skipped once a quit
      // asks for the observed ids (#12433).
      const branch = await resolveCaptureBranch(cwd);
      events.emit("agent-session:captured", {
        terminalId,
        launchGeneration,
        boundary,
        record: { ...record, ...(branch ? { branch } : {}) },
        ...(run ? { run } : {}),
      });
    } catch (error) {
      // `events.emit` fans out synchronously with no per-listener guard, so a
      // throwing subscriber lands here as an unhandled rejection — which the
      // pty-host turns into process.exit(1), taking every terminal on the shard
      // with it. Losing one resume record is the cheaper failure.
      logger.warn("Passive agent session capture failed to ship its record", {
        terminalId,
        agentId,
        boundary,
        error: formatErrorMessage(error, "capture emit threw a non-Error"),
      });
    }
  })();
  trackAgentSessionCapture(delivery);
}
