import type * as pty from "node-pty";
import type { TerminalInfo } from "./types.js";
import type { AnalysisBackend } from "./analysis/AnalysisBackend.js";
import type { SessionSnapshotter } from "./SessionSnapshotter.js";
import type { TerminalForensicsBuffer } from "./TerminalForensicsBuffer.js";
import type { IdentityWatcher } from "./IdentityWatcher.js";
import type { SemanticBufferManager } from "./SemanticBufferManager.js";
import { handleOscColorQueries } from "./OscResponder.js";
import { getLiveAgentId } from "./terminalTitle.js";
import { forwardsAgentOutput } from "./AgentOutputForwarder.js";

export interface PtyDataPipelineHost {
  readonly terminalInfo: TerminalInfo;
  readonly analysis: AnalysisBackend;
  readonly sessionSnapshotter: SessionSnapshotter;
  readonly forensicsBuffer: TerminalForensicsBuffer;
  readonly identityWatcher: IdentityWatcher;
  readonly semanticBufferManager: SemanticBufferManager;
  readonly isAgentLive: boolean;
  readonly shouldHandleOscColorQueries: boolean;
  /** Returns the stream offset just past `data`. */
  emitData(data: string | Uint8Array): number;
  queueAgentOutput(agentId: string, data: string): void;
  shouldDiscardCapturedChunk(data: string): boolean;
}

export class PtyDataPipeline {
  constructor(private readonly host: PtyDataPipelineHost) {}

  handlePtyData(ptyProcess: pty.IPty, data: string): void {
    const terminal = this.host.terminalInfo;
    if (terminal.ptyProcess !== ptyProcess) {
      return;
    }

    const now = Date.now();
    // One-shot startup metric: wall-clock time of the first PTY data byte.
    // Surfaces in `getPublicState()` and the `[AgentStartup]` structured log.
    if (terminal.firstByteAt === undefined) {
      terminal.firstByteAt = now;
    }
    terminal.lastOutputTime = now;

    // Graceful-shutdown capture (#12432): the teardown reads this PTY on its own
    // listener past holds that would otherwise have paused it. Everywhere else
    // a chunk those holds still want stopped is handled as if it had stayed
    // unread — no renderer delivery, analysis, headless mirror, or agent output
    // — so the exemption costs nothing downstream of the capture itself.
    if (this.host.shouldDiscardCapturedChunk(data)) {
      // Colour queries are still answered: a TUI blocks on its reply for
      // longer than the whole teardown, and would never print its hint.
      this.answerOscColorQueries(data);
      return;
    }

    // Hibernation removed: PTY output ALWAYS flows through the live parse
    // pipeline regardless of activity tier, so a backgrounded pane's renderer
    // buffer stays current instead of being held in a coalesce queue until
    // reveal. The agent-state poll cadence (50ms active / 500ms background, set
    // in setActivityMonitorTier) still throttles the headless poll loop.
    this.runPipeline(data);
  }

  /** Returns the renderer-bound copy, with any query answered here stripped. */
  private answerOscColorQueries(data: string): string {
    if (!this.host.shouldHandleOscColorQueries || !data.includes("\x1b]1")) {
      return data;
    }
    const terminal = this.host.terminalInfo;
    return handleOscColorQueries(data, (response) => {
      terminal.ptyProcess.write(response);
    });
  }

  /**
   * The per-chunk parse pipeline downstream of the OSC 9;4 tap and timestamp
   * bookkeeping. Runs immediately for every chunk regardless of activity tier.
   * `data` is the raw PTY string; the renderer-bound copy is derived here after
   * OSC color queries are answered.
   */
  private runPipeline(data: string): void {
    const terminal = this.host.terminalInfo;

    // OSC 10/11 color queries are answered whenever the terminal is agent-owned
    // (spawn-time agent panel OR runtime-promoted plain terminal). The
    // call-site gate and quick-test heuristic stay here; the responder logic
    // lives in OscResponder. See OscResponder.ts for the strip-on-success
    // contract that keeps the renderer's xterm.js from double-responding.
    // This is the ONLY stage that must precede the forward — it derives the
    // renderer-bound copy.
    const rendererData = this.answerOscColorQueries(data);

    // Forward to the renderer before the analysis stages below: they are
    // bookkeeping the user never sees, and on the batcher's synchronous
    // threshold-flush path every pre-forward millisecond is a millisecond
    // added to the visible frame's latency. Routing it also decides who
    // answers the queries in it, which the mirror's replies look up by the
    // tag returned here (#18367).
    const replyTag = this.host.emitData(rendererData);

    // Analysis stack: OSC 9;4 tap, ActivityMonitor onData, headless mirror
    // write, agent-output temperature. In worker mode this is one postMessage.
    // The mirror parses the renderer's copy: a colour query stripped from the
    // middle of another sequence leaves the renderer a query the raw bytes
    // never complete, and the host must find the same queries a view would.
    this.host.analysis.feedChunk(
      rendererData,
      { agentLive: this.host.isAgentLive, agentState: terminal.agentState },
      replyTag
    );
    this.host.sessionSnapshotter.schedule();

    this.host.forensicsBuffer.capture(data);
    this.host.identityWatcher.observeOutput(data);
    this.host.semanticBufferManager.onData(data);

    // Queue the chunk for Main's agent:output only when an agent is live
    // (launched hint or detection) and Main has a reader for it.
    if (this.host.isAgentLive && forwardsAgentOutput(terminal)) {
      const liveId = getLiveAgentId(terminal);
      if (liveId) {
        this.host.queueAgentOutput(liveId, data);
      }
    }
  }
}
