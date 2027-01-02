import type { AssistantLaunchPreset } from "./assistants/assistantPreset.js";
import { randomUUID } from "node:crypto";
import { AppError } from "../utils/errorTypes.js";
import type { GlobalAssistantPhase, GlobalAssistantState } from "../../shared/types/ipc/help.js";
import {
  GLOBAL_ASSISTANT_SLOT,
  type GlobalAssistantSlot,
} from "../../shared/config/globalAssistant.js";

/**
 * The installation's one global Daintree Assistant (#14159).
 *
 * Main owns it: its provisioning, its PTY, its credentials and its resume
 * pointer. A window's Assistant panel only ever attaches to it. An attachment
 * is a reader that can be added or dropped at any time — a project switch, a
 * hidden panel, a closed window or an evicted project view removes the
 * attachment and nothing else — so no `webContents` id is pinned to the
 * session, which is what ends a project lane with its view.
 *
 * Input has one owner at a time. Every attachment shows the same PTY; the
 * owner is the one whose keystrokes are accepted. Taking input from another
 * owner is an explicit claim, never a side effect of focus. A vacancy is
 * filled, though (#16098): when the owner's attachment goes, or input has no
 * owner, it goes to the attachment in the most recently focused window that
 * can type, so one person moving between windows never has to take it back.
 * Each change of owner bumps an epoch so a write queued by the previous owner
 * is refused rather than landing in the new owner's line. Composer drafts live
 * in the windows, not here, so a handover cannot overwrite one.
 *
 * A machine may hold more sessions beside the first (#18142, #18322). Each is its
 * own instance of this service, on its own lane and resume pointer, so every
 * guarantee here holds for each session alone and nothing one does reaches
 * the other.
 */

/** Why a run ended; decides whether its conversation is kept for the next one. */
export type GlobalAssistantEndReason =
  | "restart"
  | "discard"
  | "cancel"
  | "agent-change"
  | "launch-failed"
  | "exited"
  | "shutdown"
  /** Stopped for an earlier conversation the person chose (#18169): captured and kept. */
  | "switch";

export interface GlobalAssistantProvision {
  sessionId: string;
  sessionPath: string;
  token: string;
  mcpUrl: string | null;
}

export interface GlobalAssistantResume {
  agentId: string;
  agentSessionId: string;
  claimId: string;
}

export interface GlobalAssistantSpawnSpec {
  terminalId: string;
  agentId: string;
  cwd: string;
  env: Record<string, string>;
  /** Reopen this exact conversation; absent, start one. */
  resumeAgentSessionId?: string;
  /** Refuse rather than start another conversation when that one can't be reopened (#18177, #18169). */
  exactResume?: true;
  /**
   * A switch to an earlier conversation (#18169): reopen that conversation
   * itself, never a fork, and count only a start its PTY reported.
   */
  exactConversation?: true;
  /** The first turn of a run that continues from a hand-off (#18140). */
  prompt?: string;
  /** What it must run on (#18600). Absent, the agent's default. */
  preset?: AssistantLaunchPreset;
}

/** An agent and hand-off a run is started on in place of the default (#18140). */
export interface GlobalAssistantChoice {
  agentId: string;
  prompt: string;
}

/** The session as a person was shown it, which an approved change must still find. */
export interface GlobalAssistantPhaseExpectation {
  generation: number;
  phase: GlobalAssistantPhase;
}

/** An earlier conversation of the session's, by its agent and exact id (#18169). */
export interface GlobalAssistantConversation {
  agentId: string;
  agentSessionId: string;
}

/** A launch that reopens an earlier conversation in a run's place (#18169). */
interface GlobalAssistantSwitchTo {
  conversation: GlobalAssistantConversation;
  /** The ownership id the seat's work was held under when the person asked. */
  work: string | undefined;
  /** The run it replaces was started on an agent chosen for it, so a change of default leaves this one be too. */
  chosen: boolean;
}

/** What a run that switches to an earlier conversation is provisioned with (#18169). */
export interface GlobalAssistantSwitch {
  agentSessionId: string;
  /** The ownership id the seat's work was held under when the person asked. */
  work: string | undefined;
}

export interface GlobalAssistantDeps {
  /**
   * The agent the session runs as when no agent was chosen for it, or null
   * when none can (a later session follows no default: it runs as chosen).
   */
  agentId(): Promise<string | null>;
  /** Whether this agent, named for a run, can run the global assistant here. */
  canRun(agentId: string): Promise<boolean>;
  provision(
    agentId: string,
    options?: { switchingTo?: GlobalAssistantSwitch }
  ): Promise<GlobalAssistantProvision | null>;
  /** Write a switch once its spawn is confirmed, so a spawn that never ran changes nothing (#18169). */
  confirmSwitch?(sessionId: string): void;
  /** The ownership id the seat's work is held under now; read before a switch stops the run. */
  laneWork?(): string | undefined;
  /** The conversation the session's lane keeps for its next start, if any. */
  keptConversation?(): GlobalAssistantConversation | null;
  /** Claim the exact conversation a previous run left, if any. */
  takeResume(): Promise<GlobalAssistantResume | null>;
  releaseResume(claimId: string): Promise<void>;
  /**
   * Forget the conversation: the next run starts a new one. The choice to keep
   * the session running across restarts goes with it unless `keepRunningChoice` (#18177).
   */
  discardResume(options?: { keepRunningChoice?: boolean }): Promise<void>;
  /**
   * What a run of `agentId` launches on (#18600): the preset chosen for the
   * global assistant, or the one the conversation it reopens ran on. Throws
   * for the person when that can't be had. Absent, the agent's default.
   */
  resolvePreset?(
    agentId: string,
    agentSessionId?: string
  ): Promise<{ launch: AssistantLaunchPreset; presetName: string | null }>;
  /** Spawn the PTY; false when nothing started. */
  spawn(spec: GlobalAssistantSpawnSpec): Promise<boolean>;
  /**
   * Revoke the session's credentials, then end its PTY. With `capture` the
   * agent is given the chance to flush and its conversation id is recorded.
   */
  revoke(sessionId: string, options: { capture: boolean }): Promise<void>;
  /** Kill a PTY the session record may not know yet. */
  kill(terminalId: string): void;
  /** Ids of the windows that have been focused, most recent first; read when input needs an owner. */
  focusedWindows(): readonly number[];
  /** Whether the session's lane keeps a conversation for its next run. Absent, none is known. */
  keepsConversation?(): boolean;
  /** Keep the agent chosen for the session across restarts, or forget it with null. */
  savePinnedAgent?(agentId: string | null): void;
  /** Whether it is the session that coordinates (#18143). Absent, it always is. */
  coordinates?(): boolean;
  /** Whether the person chose to keep it running across restarts (#18177). Absent, it isn't. */
  keptRunning?(): boolean;
}

export interface GlobalAssistantOptions {
  slot?: GlobalAssistantSlot;
  /** The agent chosen for the session in an earlier run of the app. */
  pinnedAgentId?: string | null;
  /**
   * Whether the session runs as the assistant's default agent when none was
   * chosen for it (the first session). One that doesn't keeps the agent it
   * first runs on as if it had been chosen.
   */
  followsDefault?: boolean;
}

interface Attachment {
  attachmentId: string;
  webContentsId: number;
  windowId: number;
  /**
   * Whether its view could type to the run now (not behind Canopy, say), so
   * an empty owner's seat may be given to it. An owner keeps input either way.
   */
  eligible: boolean;
}

interface Run {
  sessionId: string;
  terminalId: string;
  agentId: string;
  /** Started on an agent chosen for it, so a change of default leaves it be. */
  chosen: boolean;
  /** The preset it runs on, by name; null on none. */
  presetName: string | null;
}

const LAUNCH_ENV_KEYS = {
  token: "DAINTREE_MCP_TOKEN",
  url: "DAINTREE_MCP_URL",
} as const;

function refuse(
  code: "VALIDATION" | "STALE_GENERATION" | "NOT_FOUND" | "UNSUPPORTED" | "INTERNAL" | "CANCELLED",
  message: string,
  userMessage?: string
): AppError {
  return new AppError({ code, message, ...(userMessage ? { userMessage } : {}) });
}

const stoppedWhileStarting = () =>
  refuse("CANCELLED", "The global assistant was stopped while starting.");

export class GlobalAssistantService {
  private generation = 0;
  private launch: Promise<GlobalAssistantState> | null = null;
  private launchGeneration = -1;
  /** The agent the launch in flight chose, so a change of agent can cancel it. */
  private launchAgentId: string | null = null;
  /** The launch in flight was given its agent, so a change of default can't cancel it. */
  private launchChosen = false;
  /** The earlier conversation the launch in flight reopens, until it settles (#18169). */
  private launchSwitch: GlobalAssistantConversation | null = null;
  private startingExited = false;
  /** The run being started, known before its PTY is confirmed so teardown can reach it. */
  private starting: Run | null = null;
  private run: Run | null = null;
  private closed = false;
  private teardownTail: Promise<void> = Promise.resolve();
  private readonly attachments = new Map<string, Attachment>();
  private inputOwner: string | null = null;
  private inputEpoch = 0;
  private readonly listeners = new Set<(state: GlobalAssistantState) => void>();
  readonly slot: GlobalAssistantSlot;
  /**
   * The agent a person started this session on (#18142), kept until it is
   * stopped: it follows no change of the assistant's default agent. Null, the
   * session runs as that default.
   */
  private pinnedAgentId: string | null;
  /** Restarts and stops under way: the session stays taken until each has finished. */
  private holds = 0;
  private readonly followsDefault: boolean;

  constructor(
    private readonly deps: GlobalAssistantDeps,
    options: GlobalAssistantOptions = {}
  ) {
    this.slot = options.slot ?? GLOBAL_ASSISTANT_SLOT;
    this.pinnedAgentId = options.pinnedAgentId ?? null;
    this.followsDefault = options.followsDefault ?? true;
  }

  getState(): GlobalAssistantState {
    return {
      slot: this.slot,
      phase: this.run ? "running" : this.launchInFlight() ? "launching" : "absent",
      occupied: this.isOccupied(),
      pinnedAgentId: this.pinnedAgentId,
      coordinating: this.coordinates(),
      keepRunning: this.deps.keptRunning?.() ?? false,
      generation: this.generation,
      agentId: this.run?.agentId ?? this.starting?.agentId ?? this.pinnedAgentId ?? null,
      presetName: this.run?.presetName ?? null,
      terminalId: this.run?.terminalId ?? null,
      attachments: [...this.attachments.values()].map(({ attachmentId, windowId }) => ({
        attachmentId,
        windowId,
      })),
      inputOwner: this.inputOwner,
      inputEpoch: this.inputEpoch,
    };
  }

  /**
   * Whether a launch that can still become the run is under way. One stopped
   * while starting may take a while yet to wind down, but nothing comes of it.
   */
  private launchInFlight(): boolean {
    return this.launch !== null && this.launchGeneration === this.generation;
  }

  /**
   * Whether the session counts toward the machine's limit (#18142): it runs,
   * is starting, was started on an agent of the person's choosing, or keeps a
   * conversation its next start picks up. Only a stop frees it.
   */
  isOccupied(): boolean {
    if (
      this.run ||
      this.starting ||
      this.launchInFlight() ||
      this.pinnedAgentId !== null ||
      this.holds > 0
    ) {
      return true;
    }
    try {
      return this.deps.keepsConversation?.() === true;
    } catch {
      return false;
    }
  }

  /**
   * Whether nothing is starting, clearing or stopping it (#18143): only then
   * can coordination move to or from it, since a launch or teardown under way
   * settles which conversation, and so whose work, the session holds.
   */
  isSettled(): boolean {
    return !this.launchInFlight() && this.starting === null && this.holds === 0;
  }

  private coordinates(): boolean {
    try {
      return this.deps.coordinates?.() ?? true;
    } catch {
      return true;
    }
  }

  /** The live run's session and PTY, or null while none is confirmed running. */
  getRunningSession(): { sessionId: string; terminalId: string } | null {
    return this.run ? { sessionId: this.run.sessionId, terminalId: this.run.terminalId } : null;
  }

  /**
   * The view a question for the running assistant is put to the person in
   * (#14161): the one that holds its input, else the latest to attach. Null
   * while no view shows it, so nothing is asked in a window that doesn't.
   * `canAsk` leaves out a view that shows it but can't put a question.
   */
  presenterWebContentsId(canAsk: (webContentsId: number) => boolean = () => true): number | null {
    if (!this.run) return null;
    const owner = this.inputOwner !== null ? this.attachments.get(this.inputOwner) : undefined;
    if (owner && canAsk(owner.webContentsId)) return owner.webContentsId;
    let latest: Attachment | undefined;
    for (const attachment of this.attachments.values()) {
      if (canAsk(attachment.webContentsId)) latest = attachment;
    }
    return latest?.webContentsId ?? null;
  }

  onChange(listener: (state: GlobalAssistantState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * The running session, or the one launch every concurrent caller joins. The
   * launch is claimed before the first await, so two windows opening at once
   * provision, spawn and mint credentials once.
   */
  ensureSession(options?: { fresh?: boolean }): Promise<GlobalAssistantState> {
    return this.admit(options?.fresh === true, null);
  }

  /**
   * Reopen exactly the conversation a run kept running across restarts was on
   * (#18177), as a Start would, refusing rather than starting another. Only a
   * session with nothing running or starting is resumed this way.
   */
  resumeAfterRestart(agentSessionId: string): Promise<GlobalAssistantState> {
    if (this.closed) {
      return Promise.reject(refuse("CANCELLED", "The app is shutting down."));
    }
    // Held by a clear or stop under way: that one decides what runs next.
    if (this.run || (this.launch && this.launchInFlight()) || this.holds > 0) {
      return Promise.reject(refuse("VALIDATION", "This global assistant session is in use."));
    }
    return this.admit(false, null, agentSessionId);
  }

  private admit(
    fresh: boolean,
    choice: GlobalAssistantChoice | null,
    exact: string | null = null,
    switchTo: GlobalAssistantSwitchTo | null = null
  ): Promise<GlobalAssistantState> {
    if (this.closed) {
      return Promise.reject(refuse("CANCELLED", "The app is shutting down."));
    }
    if (this.run) return Promise.resolve(this.getState());
    if (this.launch && this.launchInFlight()) return this.launch;
    // One stopped while starting may still be winding down: this one is shown
    // at once and waits for it, so the conversation it held is back first.
    const predecessor = this.launch;
    const generation = this.generation;
    this.launchGeneration = generation;
    this.launchChosen = choice !== null || switchTo?.chosen === true;
    this.launchSwitch = switchTo?.conversation ?? null;
    const launch: Promise<GlobalAssistantState> = this.runLaunch(
      generation,
      fresh,
      predecessor,
      choice,
      exact,
      switchTo
    )
      .catch((err: unknown) => {
        // Stopped while starting, whatever it ran into on the way down.
        if (generation !== this.generation || this.closed) throw stoppedWhileStarting();
        // Failed by itself, it is over too: a Cancel still on its way for it
        // must not stop the next launch, which would otherwise share its generation.
        this.generation += 1;
        throw err;
      })
      .finally(() => {
        if (this.launch === launch) {
          this.launch = null;
          this.launchAgentId = null;
          this.launchChosen = false;
          this.launchSwitch = null;
        }
        this.emit();
      });
    this.launch = launch;
    // Every window shows the launch, not only the one that asked for it.
    this.emit();
    return launch;
  }

  private async runLaunch(
    generation: number,
    fresh: boolean,
    predecessor: Promise<unknown> | null,
    choice: GlobalAssistantChoice | null,
    exact: string | null,
    switchTo: GlobalAssistantSwitchTo | null
  ): Promise<GlobalAssistantState> {
    const superseded = () => generation !== this.generation || this.closed;

    // A launch stopped while starting hands its conversation back on its way
    // down, and a run being torn down may still be revoking: never provision
    // beside either, or its cleanup could remove what this launch writes.
    if (predecessor) await predecessor.catch(() => undefined);
    await this.teardownTail;
    if (superseded()) throw stoppedWhileStarting();

    // Chosen before the await, so a stop meanwhile can't hand it another's agent.
    // A hand-off names its own agent for the run (#18140), and an earlier
    // conversation the agent it ran on (#18169).
    const pinned = this.pinnedAgentId;
    const named = choice?.agentId ?? switchTo?.conversation.agentId ?? null;
    let agentId: string | null = named ?? pinned ?? (await this.deps.agentId());
    if (superseded()) throw stoppedWhileStarting();
    const noAgent = () =>
      refuse("UNSUPPORTED", "No agent is available to run the global assistant.");
    // A restore after a restart needs no default: it runs as its conversation did (#18177).
    if (!agentId && exact === null) throw noAgent();
    this.launchAgentId = agentId;
    this.startingExited = false;

    const pending = fresh ? null : await this.deps.takeResume();
    // A conversation kept on another agent than the one chosen was left by a
    // build that knew no choice: it is the newer of the two, so it wins.
    if (!choice && pinned !== null && pending?.agentSessionId && pending.agentId !== pinned) {
      agentId = pending.agentId;
      this.launchAgentId = agentId;
    }
    // A restore after a restart reopens its conversation on the agent it ran,
    // which a hand-off may have made another than a Start chooses (#18177).
    // Held as chosen, as that run was, so a change of default leaves it be.
    let restoredElsewhere = false;
    if (
      exact !== null &&
      pending &&
      pending.agentSessionId === exact &&
      pending.agentId !== agentId
    ) {
      agentId = pending.agentId;
      this.launchAgentId = agentId;
      restoredElsewhere = true;
    }
    const resume = switchTo
      ? switchTo.conversation
      : pending && pending.agentId === agentId && pending.agentSessionId
        ? pending
        : null;
    // Awaited, so a Start right after a Cancel finds the conversation free to take.
    const releaseResume = async () => {
      if (pending) await this.deps.releaseResume(pending.claimId).catch(() => {});
    };
    if (superseded()) {
      await releaseResume();
      throw stoppedWhileStarting();
    }
    // Only once it is still this launch, so a superseded one can't hand it to the next.
    if (restoredElsewhere) this.launchChosen = true;
    // A restore after a restart reopens exactly the conversation the run was
    // on, on the agent a Start chooses, or nothing (#18177).
    if (exact !== null && resume?.agentSessionId !== exact) {
      await releaseResume();
      throw refuse("NOT_FOUND", "The global assistant's conversation can't be reopened as it was.");
    }
    if (!agentId) {
      await releaseResume();
      throw noAgent();
    }
    // The agent it will run, when no default chose it, is checked here: the CLI
    // may have gone, or be too old for its wiring. The conversation is kept.
    // A hand-off's agent, or an earlier conversation's, was checked as it was asked for.
    if (named === null && (pinned !== null || !this.followsDefault || restoredElsewhere)) {
      const usable = await this.canRun(agentId);
      if (!usable || superseded()) {
        await releaseResume();
        if (superseded()) throw stoppedWhileStarting();
        throw refuse(
          "UNSUPPORTED",
          `${agentId} can't run the global assistant here now.`,
          "This session's agent isn't available on this machine now. Its conversation is kept."
        );
      }
    }

    // Before anything is provisioned, so a refusal keeps the conversation.
    let preset: Awaited<ReturnType<NonNullable<GlobalAssistantDeps["resolvePreset"]>>> | undefined;
    try {
      preset = await this.deps.resolvePreset?.(agentId, resume?.agentSessionId);
    } catch (err) {
      await releaseResume();
      throw superseded() ? stoppedWhileStarting() : err;
    }
    if (superseded()) {
      await releaseResume();
      throw stoppedWhileStarting();
    }

    let session: GlobalAssistantProvision | null;
    try {
      session = switchTo
        ? await this.deps.provision(agentId, {
            switchingTo: {
              agentSessionId: switchTo.conversation.agentSessionId,
              work: switchTo.work,
            },
          })
        : await this.deps.provision(agentId);
    } catch (err) {
      await releaseResume();
      throw err;
    }
    if (!session) {
      await releaseResume();
      throw refuse("INTERNAL", "The global assistant could not be provisioned.");
    }

    const terminalId = `terminal-${randomUUID()}`;
    const run: Run = {
      sessionId: session.sessionId,
      terminalId,
      agentId,
      chosen: choice !== null || switchTo?.chosen === true || restoredElsewhere,
      presetName: preset?.presetName ?? null,
    };
    this.starting = run;

    if (superseded()) {
      await this.abandon(run, "launch-failed");
      await releaseResume();
      throw stoppedWhileStarting();
    }

    let spawned = false;
    try {
      spawned = await this.deps.spawn({
        terminalId,
        agentId,
        cwd: session.sessionPath,
        env: {
          [LAUNCH_ENV_KEYS.token]: session.token,
          ...(session.mcpUrl ? { [LAUNCH_ENV_KEYS.url]: session.mcpUrl } : {}),
        },
        ...(resume ? { resumeAgentSessionId: resume.agentSessionId } : {}),
        ...(switchTo || (resume && exact !== null) ? { exactResume: true as const } : {}),
        ...(switchTo ? { exactConversation: true as const } : {}),
        ...(choice ? { prompt: choice.prompt } : {}),
        ...(preset ? { preset: preset.launch } : {}),
      });
    } catch (err) {
      console.warn("[GlobalAssistant] Spawn failed:", err);
    }

    // Re-checked after the spawn: a teardown that ran during it has already
    // revoked this session, and a PTY it could not yet see is ours to end.
    if (!spawned || this.startingExited || superseded()) {
      await this.abandon(run, "launch-failed");
      await releaseResume();
      throw superseded()
        ? stoppedWhileStarting()
        : refuse("INTERNAL", "The global assistant failed to start.");
    }

    // Only now does the lane point at the conversation it switched to, and
    // take the seat's work with it: a spawn refused before this changed nothing.
    if (switchTo) {
      try {
        this.deps.confirmSwitch?.(run.sessionId);
      } catch (err) {
        console.warn(
          "[GlobalAssistant] Writing the switch to an earlier conversation failed:",
          err
        );
      }
    }
    this.starting = null;
    this.run = run;
    // Kept once it runs: a conversation that won over the choice, or the agent
    // a session that follows no default first ran on, so a clear that forgets
    // the conversation still knows what to start.
    if (this.pinnedAgentId !== agentId && (pinned !== null || !this.followsDefault)) {
      this.setPinnedAgent(agentId);
    }
    // Teardown left input with nobody: the new run's goes to a reader that can type.
    this.fillVacancy();
    return this.getState();
  }

  /** End a run that never became the live one: credentials first, then the PTY. */
  private async abandon(run: Run, _reason: GlobalAssistantEndReason): Promise<void> {
    if (this.starting === run) this.starting = null;
    await this.deps.revoke(run.sessionId, { capture: false }).catch((err) => {
      console.warn("[GlobalAssistant] Revoking an abandoned session failed:", err);
    });
    this.deps.kill(run.terminalId);
  }

  /**
   * The one way a run ends. Idempotent and serialized: the generation moves on
   * first, so a launch still in flight sees it has been superseded; then the
   * credentials are revoked, then the PTY ends. Only a restart or discard
   * forgets the conversation; shutdown asks the agent to flush it.
   */
  teardown(reason: GlobalAssistantEndReason): Promise<void> {
    // After quit began, only the shutdown capture may end a run: a discard or
    // restart then would erase the conversation it is capturing.
    if (this.closed && reason !== "shutdown") return this.teardownTail;
    this.generation += 1;
    const run = this.run ?? this.starting;
    this.run = null;
    this.starting = null;
    // The agent a launch it stopped chose: a Start queued behind that launch
    // chooses its own, and an agent change must not stop it for this one's.
    this.launchAgentId = null;
    this.launchChosen = false;
    this.launchSwitch = null;
    this.releaseInputOwner();
    const work = this.teardownTail.then(async () => {
      if (run) {
        await this.deps
          .revoke(run.sessionId, { capture: reason === "shutdown" || reason === "switch" })
          .catch((err) => console.warn("[GlobalAssistant] Revoke failed:", err));
        this.deps.kill(run.terminalId);
      }
      if (reason === "restart" || reason === "discard") {
        // A clear starts the same session over, still kept running (#18177); a stop doesn't.
        await this.deps
          .discardResume(reason === "restart" ? { keepRunningChoice: true } : undefined)
          .catch((err) =>
            console.warn("[GlobalAssistant] Forgetting the conversation failed:", err)
          );
      }
    });
    this.teardownTail = work.catch(() => {});
    void work.finally(() => this.emit());
    this.emit();
    return work;
  }

  /**
   * Start over on a new conversation. The session stays taken throughout, so
   * a new session asked for meanwhile never lands in it.
   */
  async restart(): Promise<GlobalAssistantState> {
    if (this.closed) throw refuse("CANCELLED", "The app is shutting down.");
    this.holds += 1;
    let held = true;
    const release = () => {
      if (!held) return;
      held = false;
      this.holds -= 1;
    };
    try {
      // Asked before the run and its conversation go: a preset that can't be had
      // would leave the session with neither.
      if (this.deps.resolvePreset) {
        const before = this.generation;
        const agentId = this.pinnedAgentId ?? (await this.deps.agentId());
        if (agentId) await this.deps.resolvePreset(agentId);
        if (this.generation !== before || this.closed) throw stoppedWhileStarting();
      }
      const torn = this.teardown("restart");
      const generation = this.generation;
      await torn;
      // A Cancel or a stop while the old run was going ends the restart with it.
      if (this.generation !== generation) throw stoppedWhileStarting();
      // The launch claims the session before the hold lets go of it.
      const launch = this.ensureSession({ fresh: true });
      release();
      return await launch;
    } finally {
      release();
    }
  }

  /**
   * End the run and forget its conversation; nothing starts it again until
   * asked. The agent chosen for it goes with it at once; the session stays
   * taken until the stop has finished, so nothing new lands in it meanwhile,
   * and only then is it free.
   */
  discard(): Promise<void> {
    if (this.closed) return this.teardown("discard");
    // Held first, so no state says it is free while the stop is still going.
    this.holds += 1;
    this.setPinnedAgent(null);
    return this.teardown("discard").finally(() => {
      this.holds -= 1;
      this.emit();
    });
  }

  /**
   * Start this session afresh on the agent the person chose (#18142). Only a
   * session with nothing in it starts this way, so neither a run nor a kept
   * conversation is ever replaced by it.
   */
  startOn(agentId: string): Promise<GlobalAssistantState> {
    if (this.closed) {
      return Promise.reject(refuse("CANCELLED", "The app is shutting down."));
    }
    if (this.isOccupied()) {
      return Promise.reject(refuse("VALIDATION", "This global assistant session is in use."));
    }
    this.setPinnedAgent(agentId);
    return this.ensureSession({ fresh: true });
  }

  /**
   * Replace whatever runs with a new conversation on `choice.agentId` that
   * starts from its hand-off (#18140), as the person approved it. Refused,
   * with nothing stopped, when the agent can't run here or the global
   * assistant is no longer what they were shown. The successor is reserved
   * as the old run is stopped, so a Start pressed meanwhile joins it rather
   * than starting the default in its place.
   */
  async replace(
    choice: GlobalAssistantChoice,
    expected: { generation: number; phase: GlobalAssistantPhase },
    /** Whether it is still the session the person was shown, read after the agent check. */
    stillShown: () => boolean = () => true
  ): Promise<GlobalAssistantState> {
    if (this.closed) throw refuse("CANCELLED", "The app is shutting down.");
    const usable = await this.canRun(choice.agentId);
    // Quitting while the agent was checked wins over whatever the check found.
    if (this.closed) throw refuse("CANCELLED", "The app is shutting down.");
    if (!usable) {
      throw refuse("UNSUPPORTED", `${choice.agentId} can't run the global assistant here.`);
    }
    await this.deps.resolvePreset?.(choice.agentId);
    if (this.closed) throw refuse("CANCELLED", "The app is shutting down.");
    const state = this.getState();
    // One being cleared or stopped is not the one the person was shown either.
    if (
      state.generation !== expected.generation ||
      state.phase !== expected.phase ||
      this.holds > 0 ||
      !stillShown()
    ) {
      throw refuse("STALE_GENERATION", "The global assistant changed since this was asked.");
    }
    // Held from teardown to the successor's claim, so the session never reads
    // free in between and the other one never becomes the lone coordinator.
    this.holds += 1;
    try {
      // Not awaited: the successor waits on the teardown itself before it provisions.
      this.teardown("restart").catch(() => {});
      return this.admit(true, choice);
    } finally {
      this.holds -= 1;
    }
  }

  /**
   * Reopen an earlier conversation of the session's in place of whatever it
   * runs (#18169), as the person approved it. The run is stopped with its
   * conversation captured and kept, never forgotten, so it can be chosen back.
   * The conversation reopened takes the work the seat held once its spawn is
   * confirmed. Refused, with nothing stopped, when the agent can't run here,
   * while the session starts or stops, when it is no longer what the person
   * was shown, or when `stillFree` says the other session holds the
   * conversation now; that is read after every await, with none between it
   * and the claim.
   */
  async resumeConversation(
    conversation: GlobalAssistantConversation,
    expected: GlobalAssistantPhaseExpectation,
    stillFree: () => boolean = () => true
  ): Promise<GlobalAssistantState> {
    if (this.closed) throw refuse("CANCELLED", "The app is shutting down.");
    const usable = await this.canRun(conversation.agentId);
    if (this.closed) throw refuse("CANCELLED", "The app is shutting down.");
    if (!usable) {
      throw refuse("UNSUPPORTED", `${conversation.agentId} can't run the global assistant here.`);
    }
    await this.deps.resolvePreset?.(conversation.agentId, conversation.agentSessionId);
    if (this.closed) throw refuse("CANCELLED", "The app is shutting down.");
    const state = this.getState();
    if (
      state.generation !== expected.generation ||
      state.phase !== expected.phase ||
      state.phase === "launching" ||
      this.holds > 0 ||
      (this.run !== null && this.run.agentId !== conversation.agentId)
    ) {
      throw refuse("STALE_GENERATION", "The global assistant changed since this was asked.");
    }
    if (!stillFree()) {
      throw refuse(
        "VALIDATION",
        "The other global assistant session holds that conversation.",
        "The other global assistant session has that conversation open."
      );
    }
    // Read before the run is stopped: its capture may file the work under the
    // conversation it started on.
    let work: string | undefined;
    try {
      work = this.deps.laneWork?.();
    } catch {
      work = undefined;
    }
    const chosen = this.run?.chosen === true;
    // Held from teardown to the successor's claim, as a replacement is.
    this.holds += 1;
    try {
      if (this.run) this.teardown("switch").catch(() => {});
      return this.admit(true, null, null, { conversation, work, chosen });
    } finally {
      this.holds -= 1;
    }
  }

  /**
   * The conversation a launch under way reopens by the person's choice, so
   * the other session never reopens it too before its spawn has written it.
   */
  switchingTo(): GlobalAssistantConversation | null {
    return this.launchInFlight() ? this.launchSwitch : null;
  }

  /**
   * The agent whose earlier conversations the session can reopen (#18169):
   * its run's, the launch's, or the one its next start would run, kept
   * conversation included. Null when none is known.
   */
  async resumableAgentId(): Promise<string | null> {
    const live = this.run?.agentId ?? this.starting?.agentId ?? this.launchAgentId;
    if (live) return live;
    const pinned = this.pinnedAgentId;
    let kept: GlobalAssistantConversation | null;
    try {
      kept = this.deps.keptConversation?.() ?? null;
    } catch {
      kept = null;
    }
    // As a start would: a conversation kept on another agent than the chosen one wins.
    if (pinned !== null && kept?.agentSessionId && kept.agentId !== pinned) return kept.agentId;
    return pinned ?? (await this.deps.agentId());
  }

  /** Whether `agentId`, named for a run, could run it here now; a failed check says no. */
  canRun(agentId: string): Promise<boolean> {
    return this.deps.canRun(agentId).catch(() => false);
  }

  /** Tell listeners the state again: a kept conversation it reads may have become readable. */
  refresh(): void {
    this.emit();
  }

  private setPinnedAgent(agentId: string | null): void {
    if (this.pinnedAgentId === agentId) return;
    this.pinnedAgentId = agentId;
    try {
      this.deps.savePinnedAgent?.(agentId);
    } catch (err) {
      console.warn("[GlobalAssistant] Keeping the session's agent failed:", err);
    }
    this.emit();
  }

  /**
   * Stop the launch under way and keep the conversation it was picking up.
   * One that has already become the run is left alone: Cancel ends only what
   * was still starting.
   */
  cancelLaunch(): Promise<void> {
    if (this.run || !this.launchInFlight()) return Promise.resolve();
    return this.teardown("cancel");
  }

  /**
   * The assistant agent changed: the run belongs to the old one. Nothing starts
   * until asked. A session started on an agent of the person's choosing keeps
   * it, and a run started on an agent chosen for it was never the default's,
   * so it carries on.
   */
  async onAgentChanged(agentId: string | null): Promise<void> {
    if (this.pinnedAgentId !== null) return;
    if (this.run ? this.run.chosen : (this.starting?.chosen ?? this.launchChosen)) return;
    const current = this.run?.agentId ?? this.starting?.agentId ?? this.launchAgentId ?? undefined;
    if (current === undefined || current === agentId) return;
    await this.teardown("agent-change");
  }

  /** The PTY ended by itself; credentials go with it. */
  handleTerminalExit(terminalId: string): void {
    if (this.starting?.terminalId === terminalId) this.startingExited = true;
    if (this.run?.terminalId !== terminalId) return;
    void this.teardown("exited");
  }

  /** Quit began: nothing new starts, however late it is asked for. */
  closeAdmission(): void {
    this.closed = true;
    this.attachments.clear();
  }

  /** App quit: stop admitting, then end the run, capturing its conversation. */
  async shutdown(): Promise<void> {
    this.closeAdmission();
    await this.teardown("shutdown");
  }

  attach(webContentsId: number, windowId: number, eligible = true): string {
    if (this.closed) throw refuse("CANCELLED", "The app is shutting down.");
    const attachmentId = randomUUID();
    this.attachments.set(attachmentId, { attachmentId, webContentsId, windowId, eligible });
    this.fillVacancy();
    this.emit();
    return attachmentId;
  }

  /** Whether the attachment's view can type now; one that can fills a vacancy. */
  setEligible(attachmentId: string, webContentsId: number, eligible: boolean): void {
    const attachment = this.requireAttachment(attachmentId, webContentsId);
    if (attachment.eligible === eligible) return;
    attachment.eligible = eligible;
    if (eligible && this.fillVacancy()) this.emit();
  }

  detach(attachmentId: string, webContentsId?: number): boolean {
    const attachment = this.attachments.get(attachmentId);
    if (!attachment) return false;
    if (webContentsId !== undefined && attachment.webContentsId !== webContentsId) return false;
    this.attachments.delete(attachmentId);
    if (this.inputOwner === attachmentId) this.setInputOwner(this.successor());
    this.emit();
    return true;
  }

  /** A view went away: drop its attachments and nothing else. */
  detachWebContents(webContentsId: number): void {
    this.detachWhere((attachment) => attachment.webContentsId === webContentsId);
  }

  /** A window closed: drop the attachments its views held and nothing else. */
  detachWindow(windowId: number): void {
    this.detachWhere((attachment) => attachment.windowId === windowId);
  }

  private detachWhere(match: (attachment: Attachment) => boolean): void {
    let changed = false;
    let ownerLeft = false;
    for (const attachment of [...this.attachments.values()]) {
      if (!match(attachment)) continue;
      this.attachments.delete(attachment.attachmentId);
      if (this.inputOwner === attachment.attachmentId) ownerLeft = true;
      changed = true;
    }
    // Chosen once every match has gone, so input never lands on one leaving with it.
    if (ownerLeft) this.setInputOwner(this.successor());
    if (changed) this.emit();
  }

  /**
   * Take input, explicitly. Only the attachment's own view may claim for it.
   * With `from`, it moves only from that attachment, only while that one
   * still holds it, and only within the same view: one window's surfaces
   * passing input between them never take it from another window.
   */
  claimInput(attachmentId: string, webContentsId: number, from?: string): number {
    const attachment = this.requireAttachment(attachmentId, webContentsId);
    if (
      from !== undefined &&
      (this.inputOwner !== from || this.attachments.get(from)?.webContentsId !== webContentsId)
    ) {
      return this.inputEpoch;
    }
    this.setInputOwner(attachment.attachmentId);
    this.emit();
    return this.inputEpoch;
  }

  releaseInput(attachmentId: string, webContentsId: number): void {
    this.requireAttachment(attachmentId, webContentsId);
    if (this.inputOwner !== attachmentId) return;
    this.releaseInputOwner();
    this.emit();
  }

  /** The window view whose attachment holds input now, or null when none does. */
  inputOwnerWebContentsId(): number | null {
    if (this.inputOwner === null) return null;
    return this.attachments.get(this.inputOwner)?.webContentsId ?? null;
  }

  /** Whether input from this attachment, stamped with the epoch it held, is accepted. */
  canWrite(attachmentId: string, epoch: number): boolean {
    return this.inputOwner === attachmentId && this.inputEpoch === epoch;
  }

  private requireAttachment(attachmentId: string, webContentsId: number): Attachment {
    const attachment = this.attachments.get(attachmentId);
    if (!attachment) throw refuse("NOT_FOUND", "That attachment is gone.");
    if (attachment.webContentsId !== webContentsId) {
      throw refuse("VALIDATION", "That attachment belongs to another window.");
    }
    return attachment;
  }

  private setInputOwner(attachmentId: string | null): void {
    this.inputOwner = attachmentId;
    this.inputEpoch += 1;
  }

  private releaseInputOwner(): void {
    if (this.inputOwner === null) return;
    this.setInputOwner(null);
  }

  /** Give input with no owner to the best attachment for it; true when one took it. */
  private fillVacancy(): boolean {
    if (this.inputOwner !== null) return false;
    const next = this.successor();
    if (next === null) return false;
    this.setInputOwner(next);
    return true;
  }

  /**
   * The attachment input goes to when nobody holds it: one that can type, in
   * the most recently focused window, the latest to attach breaking ties and
   * standing in where no window it is in has been focused.
   */
  private successor(): string | null {
    const focused = this.deps.focusedWindows();
    let best: Attachment | null = null;
    let bestRank = Infinity;
    // Attachments iterate in the order they attached, so `<=` lets the later one win a tie.
    for (const attachment of this.attachments.values()) {
      if (!attachment.eligible) continue;
      const at = focused.indexOf(attachment.windowId);
      const rank = at === -1 ? focused.length : at;
      if (rank <= bestRank) {
        best = attachment;
        bestRank = rank;
      }
    }
    return best?.attachmentId ?? null;
  }

  private emit(): void {
    const state = this.getState();
    for (const listener of [...this.listeners]) {
      try {
        listener(state);
      } catch (err) {
        console.warn("[GlobalAssistant] A state listener threw:", err);
      }
    }
  }
}
