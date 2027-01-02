import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ASSISTANT_SLOTS } from "../../../../shared/config/assistantSlots.js";
import { NO_VIEW_HANDLE } from "../../../ipc/endpoint.js";
import {
  getAssistantSupportedAgentIds,
  getAssistantWiredAgentIds,
} from "../../../../shared/config/agentRegistry.js";
import {
  firstUsableDefault,
  meetsAssistantVersionFloor,
  spawnAndConfirm,
  spawnAndReport,
  startAssistantWithoutView,
  viewlessLaunchableAgents,
  type AssistantLaunchDeps,
  type AssistantLaunchRequest,
  type SpawnOutcome,
} from "../assistantLaunch.js";

const PROJECT = { id: "proj-1", path: "/repos/one" };
const SESSION_FOLDER =
  "/Users/me/Library/Application Support/Daintree/help-sessions/9630935fa5c2fbb7.codex";
const STARTED_BY = {
  kind: "relay",
  senderId: "sender-a",
  linkSessionId: "link-a",
  askingHelpSessionId: "hub-help-1",
} as const;
const trustScreen = [
  "> You are in /Users/me/Library/Application Support/Daintree/",
  "  help-sessions/9630935fa5c2fbb7.codex",
  "  Do you trust the contents of this directory?",
  "› 1. Yes, continue",
  "  2. No, quit",
].join("\n");
const READY_SCREEN = [
  "› Daintree started you for the hub assistant on another machine.",
  "",
  "• Ready.",
  "",
  "› Ask Codex to do anything",
].join("\n");

describe("startAssistantWithoutView (#13511, #13496)", () => {
  let clock: number;
  let screens: string[];
  let running: boolean;
  let writes: string[];
  let occupied: number[];
  let deps: AssistantLaunchDeps & {
    provision: ReturnType<typeof vi.fn>;
    spawn: ReturnType<typeof vi.fn>;
    revoke: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    clock = 0;
    screens = [READY_SCREEN];
    running = true;
    writes = [];
    occupied = [];
    deps = {
      getProject: (projectId) => (projectId === PROJECT.id ? PROJECT : null),
      occupiedSlots: () => occupied,
      launchableAgents: async () => [
        { id: "copilot", byDefault: false },
        { id: "codex", byDefault: true },
        { id: "claude", byDefault: true },
        { id: "gemini", byDefault: true },
      ],
      provision: vi.fn(async () => ({
        sessionId: "session-1",
        sessionPath: SESSION_FOLDER,
        token: "bearer-1",
        mcpUrl: "http://127.0.0.1:45454/mcp",
      })),
      revoke: vi.fn(async () => {}),
      launchFlags: async () => ["--model", "gpt-6.1"],
      spawn: vi.fn(async (): Promise<SpawnOutcome> => ({ started: true })),
      isRunning: () => running,
      serializedState: async () => ({ data: screens[0]! }),
      // A key moves the CLI on to its next screen.
      write: (_terminalId, data) => {
        writes.push(data);
        if (screens.length > 1) screens.shift();
      },
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    } as typeof deps;
  });

  const start = (request: Partial<AssistantLaunchRequest> = {}) =>
    startAssistantWithoutView(
      { projectId: PROJECT.id, slot: 1, startedBy: STARTED_BY, ...request },
      deps
    );

  it("spawns on the preset resolved for it, and takes no slot when that is gone (#18600)", async () => {
    const launch = { presetId: "sub", accountId: "acct-1", source: "custom" as const };
    deps.resolvePreset = vi.fn(async () => ({
      status: "ok" as const,
      launch,
      recorded: false,
      presetName: "Subscription",
    }));
    await expect(start()).resolves.toMatchObject({ status: "started" });
    expect(deps.spawn.mock.calls[0]![1]).toMatchObject({ preset: launch });

    deps.provision.mockClear();
    for (const [reason, refusal] of [
      ["missing", "preset-missing"],
      ["unread", "preset-unread"],
    ] as const) {
      deps.resolvePreset = async () => ({
        status: "refused",
        reason,
        recorded: false,
      });
      await expect(start()).resolves.toMatchObject({
        status: "refused",
        reason: refusal,
      });
    }
    expect(deps.provision).not.toHaveBeenCalled();
  });

  it("starts the default agent in the slot named, with no view, recording who asked", async () => {
    const result = await start();
    expect(result).toMatchObject({
      status: "started",
      sessionId: "session-1",
      slot: 1,
      agentId: "codex",
      ready: true,
      notReadyReason: null,
    });
    expect(deps.provision).toHaveBeenCalledWith({
      projectId: PROJECT.id,
      projectPath: PROJECT.path,
      agentId: "codex",
      slot: 1,
      windowId: NO_VIEW_HANDLE,
      projectViewWebContentsId: NO_VIEW_HANDLE,
      vacantOnly: true,
      startedBy: STARTED_BY,
    });
    const [project, spec] = deps.spawn.mock.calls[0]!;
    expect(project).toBe(PROJECT);
    expect(result.status === "started" && result.terminalId).toBe(spec.terminalId);
    expect(spec).toMatchObject({
      agentId: "codex",
      cwd: SESSION_FOLDER,
      env: {
        DAINTREE_MCP_TOKEN: "bearer-1",
        DAINTREE_PROJECT_ID: PROJECT.id,
        DAINTREE_MCP_URL: "http://127.0.0.1:45454/mcp",
      },
      agentLaunchFlags: ["--model", "gpt-6.1"],
    });
    expect(spec.prompt).toMatch(/^Daintree started you/);
  });

  it("takes the lowest vacant slot when none is named, passing over one taken meanwhile", async () => {
    occupied = [0];
    deps.provision.mockRejectedValueOnce(
      Object.assign(new Error("busy"), { code: "LANE_OCCUPIED" })
    );
    await expect(start({ slot: undefined })).resolves.toMatchObject({
      status: "started",
      slot: 2,
    });
    expect(deps.provision.mock.calls.map(([input]) => input.slot)).toEqual([1, 2]);
  });

  it("refuses with no slot when every slot is taken", async () => {
    deps.provision.mockRejectedValue(Object.assign(new Error("busy"), { code: "LANE_OCCUPIED" }));
    await expect(start({ slot: undefined })).resolves.toEqual({
      status: "refused",
      reason: "no-slot",
    });
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it("answers its own session folder's trust question, and nothing else", async () => {
    screens = [trustScreen, READY_SCREEN];
    await expect(start()).resolves.toMatchObject({ status: "started", ready: true });
    expect(writes).toEqual(["\r"]);

    writes = [];
    screens = [trustScreen.replace("help-sessions/9630935fa5c2fbb7.codex", "repos/one")];
    await expect(start()).resolves.toMatchObject({
      status: "started",
      ready: false,
      notReadyReason: "timed-out",
    });
    expect(writes).toEqual([]);
  });

  it("starts only a live backend, and only one this machine can run", async () => {
    await expect(start({ agentId: "gemini" })).resolves.toEqual({
      status: "refused",
      reason: "agent-unavailable",
    });
    deps.launchableAgents = async () => [{ id: "gemini", byDefault: true }];
    await expect(start()).resolves.toEqual({ status: "refused", reason: "agent-unavailable" });
    expect(deps.provision).not.toHaveBeenCalled();
  });

  it("runs a backend the picker doesn't offer only when it's named", async () => {
    await expect(start({ agentId: "copilot" })).resolves.toMatchObject({
      status: "started",
      agentId: "copilot",
    });
    deps.launchableAgents = async () => [{ id: "copilot", byDefault: false }];
    await expect(start()).resolves.toEqual({ status: "refused", reason: "agent-unavailable" });
  });

  it("starts Antigravity by name or as the default, ready at its own prompt with no keys typed (#16815)", async () => {
    // agy's `--settings` trusts the lane folder, so its first screen is the prompt.
    screens = [
      ["  Antigravity CLI", "", ">", "", "? for shortcuts          Gemini 4 Carbon · high"].join(
        "\n"
      ),
    ];
    deps.launchableAgents = async () => [
      { id: "codex", byDefault: true },
      { id: "antigravity", byDefault: true },
    ];
    await expect(start({ agentId: "antigravity" })).resolves.toMatchObject({
      status: "started",
      agentId: "antigravity",
      ready: true,
    });
    expect(deps.provision).toHaveBeenLastCalledWith(
      expect.objectContaining({ agentId: "antigravity" })
    );
    expect(deps.spawn.mock.calls.at(-1)![1]).toMatchObject({ agentId: "antigravity" });
    expect(writes).toEqual([]);

    // The machine's own pick comes first in the list the deps answer with.
    deps.launchableAgents = async () => [
      { id: "antigravity", byDefault: true },
      { id: "codex", byDefault: true },
    ];
    await expect(start()).resolves.toMatchObject({ status: "started", agentId: "antigravity" });
  });

  it("asks only the agent it settles on whether its CLI is new enough, passing over a too-old one (#16815)", async () => {
    const tooOld = new Set(["codex"]);
    const meetsVersionFloor = vi.fn(async (id: string) => !tooOld.has(id));
    deps.meetsVersionFloor = meetsVersionFloor;

    // The default skips a too-old pick for the next default, and asks no further.
    await expect(start()).resolves.toMatchObject({ status: "started", agentId: "claude" });
    expect(meetsVersionFloor.mock.calls).toEqual([["codex"], ["claude"]]);

    // Named, a too-old agent is refused before anything is provisioned.
    deps.provision.mockClear();
    meetsVersionFloor.mockClear();
    await expect(start({ agentId: "codex" })).resolves.toEqual({
      status: "refused",
      reason: "agent-unavailable",
    });
    expect(meetsVersionFloor.mock.calls).toEqual([["codex"]]);
    expect(deps.provision).not.toHaveBeenCalled();

    // A new-enough named agent is the only one asked.
    meetsVersionFloor.mockClear();
    await expect(start({ agentId: "copilot" })).resolves.toMatchObject({ agentId: "copilot" });
    expect(meetsVersionFloor.mock.calls).toEqual([["copilot"]]);
  });

  it("refuses a slot in use without touching it, and an unknown project", async () => {
    deps.provision.mockRejectedValueOnce(
      Object.assign(new Error("busy"), { code: "LANE_OCCUPIED" })
    );
    await expect(start()).resolves.toEqual({ status: "refused", reason: "no-slot" });
    await expect(start({ projectId: "nope" })).resolves.toEqual({
      status: "refused",
      reason: "no-project",
    });
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it("revokes the session it provisioned when nothing spawned", async () => {
    const releaseUnstarted = vi.fn(async () => true);
    deps.releaseUnstarted = releaseUnstarted;
    deps.spawn.mockResolvedValueOnce({ started: false });
    await expect(start()).resolves.toEqual({ status: "refused", reason: "launch-failed" });
    expect(deps.revoke).toHaveBeenCalledExactlyOnceWith("session-1");
    // No code proves it never ran.
    expect(releaseUnstarted).not.toHaveBeenCalled();
  });

  describe("a start whose spawn failed after its lane recorded a pointer (#18497)", () => {
    let kept: number[];
    let releaseUnstarted: ReturnType<typeof vi.fn<(sessionId: string) => Promise<boolean>>>;
    // The spawn handler writes the lane's pointer as it hands the spawn off.
    const failingSpawn = (outcome: SpawnOutcome) =>
      deps.spawn.mockImplementationOnce(async (): Promise<SpawnOutcome> => {
        kept = [deps.provision.mock.calls.at(-1)![0].slot];
        return outcome;
      });

    beforeEach(() => {
      kept = [];
      deps.keptSlots = () => kept;
      releaseUnstarted = vi.fn(async () => {
        kept = [];
        return true;
      });
      deps.releaseUnstarted = releaseUnstarted;
    });

    it.each(["PENDING_SPAWNS_CAPPED", "PROJECT_NOT_READY", "TERMINAL_ALREADY_LIVE"] as const)(
      "gives the lane back, and only then revokes, when %s proves the spawn never ran",
      async (code) => {
        let finish: (released: boolean) => void = () => {};
        releaseUnstarted.mockImplementationOnce(
          () =>
            new Promise<boolean>((resolve) => {
              finish = (released) => {
                kept = [];
                resolve(released);
              };
            })
        );
        failingSpawn({ started: false, code });
        const result = start();
        await vi.waitFor(() => expect(releaseUnstarted).toHaveBeenCalledOnce());
        expect(deps.revoke).not.toHaveBeenCalled();
        finish(true);

        await expect(result).resolves.toEqual({ status: "refused", reason: "launch-failed" });
        expect(releaseUnstarted).toHaveBeenCalledExactlyOnceWith("session-1");
        expect(deps.revoke).toHaveBeenCalledExactlyOnceWith("session-1");
      }
    );

    it.each([
      ["a bare host error", { started: false, code: "ENOENT" }, 0],
      ["an unknown host error", { started: false, code: "UNKNOWN" }, 1],
      ["no code at all", { started: false }, 2],
    ] as const)("keeps the lane and names it after %s", async (_label, outcome, slot) => {
      occupied = Array.from({ length: slot }, (_, taken) => taken);
      failingSpawn(outcome);
      // The slot the start settled on, though none was named.
      await expect(start({ slot: undefined })).resolves.toEqual({
        status: "refused",
        reason: "launch-failed",
        keptSlot: slot,
      });
      expect(releaseUnstarted).not.toHaveBeenCalled();
      expect(deps.revoke).toHaveBeenCalledExactlyOnceWith("session-1");
    });

    it("names the lane a pointer still holds when its release was refused", async () => {
      releaseUnstarted.mockResolvedValueOnce(false);
      failingSpawn({ started: false, code: "PENDING_SPAWNS_CAPPED" });
      await expect(start()).resolves.toEqual({
        status: "refused",
        reason: "launch-failed",
        keptSlot: 1,
      });
      expect(releaseUnstarted).toHaveBeenCalledExactlyOnceWith("session-1");
    });

    it("names the lane a run that lost it after spawning left kept", async () => {
      failingSpawn({ started: true });
      // Displaced while it was being read for its prompt.
      deps.serializedState = async () => {
        running = false;
        return { data: screens[0]! };
      };
      await expect(start()).resolves.toEqual({
        status: "refused",
        reason: "launch-failed",
        keptSlot: 1,
      });
      expect(releaseUnstarted).not.toHaveBeenCalled();
    });

    it("never names a lane another run has taken since", async () => {
      failingSpawn({ started: true });
      deps.serializedState = async () => {
        running = false;
        occupied = [1];
        return { data: screens[0]! };
      };
      await expect(start()).resolves.toEqual({ status: "refused", reason: "launch-failed" });
    });
  });

  it("stops typing, and reports no start, once the run is no longer its slot's", async () => {
    screens = [trustScreen];
    running = false;
    await expect(start()).resolves.toEqual({ status: "refused", reason: "launch-failed" });
    expect(writes).toEqual([]);
  });

  it("reports a run that answered with its CLI's own failure as started but not ready", async () => {
    screens = [READY_SCREEN.replace("• Ready.", "■ You've hit your usage limit.")];
    await expect(start()).resolves.toMatchObject({
      status: "started",
      ready: false,
      notReadyReason: "agent-error",
    });
    expect(deps.revoke).not.toHaveBeenCalled();
  });

  it("starts a schedule's run in its reserved terminal with its prompt, ready once at its prompt (#16169)", async () => {
    const scheduled = {
      terminalId: "terminal-reserved",
      prompt: "Pick a host and run the nightly checks.",
      scheduledRun: { scheduleId: "schedule-1", runId: "run-1" },
    };
    // At its prompt, working on the run's prompt rather than answering a greeting.
    screens = [
      ["› Pick a host and run the nightly checks.", "", "› Ask Codex to do anything"].join("\n"),
    ];

    const result = await start({
      slot: undefined,
      startedBy: { kind: "schedule", scheduleId: "schedule-1", runId: "run-1" },
      scheduled,
    });

    expect(result).toMatchObject({
      status: "started",
      terminalId: "terminal-reserved",
      ready: true,
    });
    // No greeting to wait on: the first look at its prompt is enough.
    expect(clock).toBe(0);
    expect(deps.spawn.mock.calls[0]![1]).toMatchObject({
      terminalId: "terminal-reserved",
      prompt: scheduled.prompt,
      scheduledRun: scheduled.scheduledRun,
    });
  });

  describe("resuming a conversation by id (#16753)", () => {
    const resume = { agentSessionId: "conv-7", cwd: SESSION_FOLDER, claimId: "claim-7" };
    const UPDATE_RESTART = { kind: "update-restart" } as const;

    it("reopens it in its own slot on its own agent, with no greeting, refusing a fresh one", async () => {
      // Back at its prompt with the conversation on screen: nothing to wait on.
      screens = [["› earlier work", "", "› Ask Codex to do anything"].join("\n")];
      const result = await start({
        slot: 2,
        agentId: "claude",
        startedBy: UPDATE_RESTART,
        resume,
        stillWanted: () => true,
      });

      expect(result).toMatchObject({ status: "started", slot: 2, agentId: "claude", ready: true });
      expect(clock).toBe(0);
      expect(deps.provision).toHaveBeenCalledTimes(1);
      expect(deps.provision.mock.calls[0]![0]).toMatchObject({
        slot: 2,
        agentId: "claude",
        vacantOnly: true,
        resumeClaimId: "claim-7",
        startedBy: UPDATE_RESTART,
      });
      expect(deps.provision.mock.calls[0]![0]).not.toHaveProperty("refuseKept");
      expect(deps.spawn.mock.calls[0]![1]).toMatchObject({
        prompt: "",
        resumeAgentSessionId: "conv-7",
        exactResume: true,
      });
    });

    it("tells a conversation its agent's store doesn't have from any other failure (#18552)", async () => {
      const request = {
        slot: 2,
        agentId: "claude",
        startedBy: UPDATE_RESTART,
        resume,
      } as const;
      deps.spawn.mockRejectedValueOnce(
        Object.assign(new Error("no transcript"), {
          code: "CLAUDE_CONVERSATION_NOT_FOUND",
        })
      );
      await expect(start(request)).resolves.toEqual({
        status: "refused",
        reason: "conversation-missing",
      });
      expect(deps.revoke).toHaveBeenCalledExactlyOnceWith("session-1");

      deps.spawn.mockRejectedValueOnce(new Error("bad shell"));
      await expect(start(request)).resolves.toMatchObject({
        reason: "launch-failed",
      });
    });

    it("reads the CLI's own refusal off the screen, and ends the shell it left (#18552)", async () => {
      const request = {
        slot: 2,
        agentId: "claude",
        startedBy: UPDATE_RESTART,
        resume,
      } as const;
      screens = ["No conversation found with session ID: conv-7\n$"];
      await expect(start(request)).resolves.toEqual({
        status: "refused",
        reason: "conversation-missing",
      });
      expect(deps.revoke).toHaveBeenCalledExactlyOnceWith("session-1");

      // On screen while the agent still runs, it is part of the conversation.
      deps.runsAgent = async () => true;
      await expect(start(request)).resolves.toMatchObject({
        status: "started",
        ready: false,
      });

      // Quoted further up a conversation that did reopen, it is no refusal.
      deps.runsAgent = async () => false;
      const later = Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n");
      screens = [`No conversation found with session ID: x\n${later}`];
      await expect(start(request)).resolves.toMatchObject({
        status: "started",
        ready: false,
      });
    });

    it("confirms a resumed run to its lane only once it reaches its prompt (#18358)", async () => {
      const confirmResume = vi.fn(async () => {});
      deps.confirmResume = confirmResume;
      screens = [["› earlier work", "", "› Ask Codex to do anything"].join("\n")];
      const request = { slot: 2, agentId: "claude", startedBy: UPDATE_RESTART, resume } as const;

      await start(request);
      expect(confirmResume).toHaveBeenCalledExactlyOnceWith("session-1");
      // Any resume, not only the one an update's restart asks for.
      confirmResume.mockClear();
      await start({ slot: 2, agentId: "claude", resume });
      expect(confirmResume).toHaveBeenCalledOnce();

      confirmResume.mockClear();
      deps.spawn.mockResolvedValueOnce({ started: false });
      await expect(start(request)).resolves.toMatchObject({ status: "refused" });
      screens = ["Error: no conversation found"];
      await expect(start(request)).resolves.toMatchObject({ status: "started", ready: false });
      running = false;
      await expect(start(request)).resolves.toMatchObject({ status: "refused" });
      expect(confirmResume).not.toHaveBeenCalled();
    });

    it("never confirms a fresh start, which has no kept date to hold", async () => {
      const confirmResume = vi.fn(async () => {});
      deps.confirmResume = confirmResume;

      await start();

      expect(confirmResume).not.toHaveBeenCalled();
    });

    it("never moves to another slot or agent, or starts with nothing to resume", async () => {
      deps.provision.mockRejectedValueOnce(
        Object.assign(new Error("busy"), { code: "LANE_OCCUPIED" })
      );
      await expect(
        start({ slot: 2, agentId: "claude", startedBy: UPDATE_RESTART, resume })
      ).resolves.toEqual({ status: "refused", reason: "no-slot" });
      expect(deps.provision.mock.calls.map(([input]) => input.slot)).toEqual([2]);

      deps.provision.mockClear();
      for (const request of [
        { slot: undefined, agentId: "claude" },
        { slot: 2, agentId: undefined },
        { slot: 2, agentId: "claude", resume: { ...resume, agentSessionId: "" } },
        // Its provision would hold no claim on the lane.
        { slot: 2, agentId: "claude", resume: { ...resume, claimId: "" } },
        // A schedule's run starts fresh by definition.
        {
          slot: 2,
          agentId: "claude",
          scheduled: {
            terminalId: "terminal-reserved",
            prompt: "Run the checks.",
            scheduledRun: { scheduleId: "schedule-1", runId: "run-1" },
          },
        },
      ]) {
        await expect(start({ startedBy: UPDATE_RESTART, resume, ...request })).resolves.toEqual({
          status: "refused",
          reason: "launch-failed",
        });
      }
      // Not one this machine starts with no view: no other agent stands in.
      await expect(
        start({ slot: 2, agentId: "gemini", startedBy: UPDATE_RESTART, resume })
      ).resolves.toEqual({ status: "refused", reason: "agent-unavailable" });
      expect(deps.provision).not.toHaveBeenCalled();
      expect(deps.spawn).not.toHaveBeenCalled();
    });

    it("gives the lane back unspawned when its folder isn't the conversation's, or it's no longer wanted", async () => {
      await expect(
        start({
          slot: 2,
          agentId: "claude",
          startedBy: UPDATE_RESTART,
          resume: { ...resume, cwd: "/elsewhere" },
        })
      ).resolves.toEqual({ status: "refused", reason: "folder-moved" });

      // Still wanted when it provisioned, no longer once its flags were read.
      let wanted = true;
      let flagsRead: ((flags: string[]) => void) | undefined;
      deps.launchFlags = () =>
        new Promise<string[]>((resolve) => {
          flagsRead = resolve;
        });
      const started = start({
        slot: 2,
        agentId: "claude",
        startedBy: UPDATE_RESTART,
        resume,
        stillWanted: () => wanted,
      });
      await vi.waitFor(() => expect(flagsRead).toBeDefined());
      expect(deps.provision).toHaveBeenCalledTimes(2);
      wanted = false;
      flagsRead!([]);
      await expect(started).resolves.toEqual({ status: "refused", reason: "withdrawn" });

      expect(deps.revoke.mock.calls).toEqual([["session-1"], ["session-1"]]);
      expect(deps.spawn).not.toHaveBeenCalled();
    });
  });

  it("tries a slot keeping a stopped session's conversation last", async () => {
    occupied = [0];
    deps.keptSlots = () => [1];

    await expect(start({ slot: undefined })).resolves.toMatchObject({ slot: 2 });
    expect(deps.provision.mock.calls.map(([input]) => input.slot)).toEqual([2]);

    // Every fresh slot is taken first, in order, before the kept one is touched.
    const fresh = ASSISTANT_SLOTS.filter((slot) => slot !== 0 && slot !== 1);
    deps.provision.mockClear();
    for (const _slot of fresh) {
      deps.provision.mockRejectedValueOnce(
        Object.assign(new Error("taken"), { code: "LANE_OCCUPIED" })
      );
    }
    await expect(start({ slot: undefined })).resolves.toMatchObject({ slot: 1 });
    expect(deps.provision.mock.calls.map(([input]) => input.slot)).toEqual([...fresh, 1]);
  });

  describe("preserving kept conversations (#16763)", () => {
    const LANE_KEPT = () => Object.assign(new Error("kept"), { code: "LANE_KEPT" });

    it("never tries a kept slot, and has every provision refuse one kept meanwhile", async () => {
      occupied = [0];
      deps.keptSlots = () => [1, 3];

      await expect(start({ slot: undefined, preserveKept: true })).resolves.toMatchObject({
        slot: 2,
      });
      expect(deps.provision.mock.calls[0]![0]).toMatchObject({ slot: 2, refuseKept: true });

      // Kept since it was listed: passed over for the next vacant one.
      deps.provision.mockClear();
      deps.provision.mockRejectedValueOnce(LANE_KEPT());
      await expect(start({ slot: undefined, preserveKept: true })).resolves.toMatchObject({
        slot: 4,
      });
      expect(deps.provision.mock.calls.map(([input]) => input.slot)).toEqual([2, 4]);
      // Every attempt is held to it, the retry included.
      expect(deps.provision.mock.calls.every(([input]) => input.refuseKept === true)).toBe(true);
    });

    it("refuses with no slot rather than take a kept one once the vacant ones run out", async () => {
      deps.keptSlots = () => [0, 1];
      const fresh = ASSISTANT_SLOTS.filter((slot) => slot > 1);
      for (const _slot of fresh) {
        deps.provision.mockRejectedValueOnce(
          Object.assign(new Error("taken"), { code: "LANE_OCCUPIED" })
        );
      }

      await expect(start({ slot: undefined, preserveKept: true })).resolves.toEqual({
        status: "refused",
        reason: "no-slot",
      });
      expect(deps.provision.mock.calls.map(([input]) => input.slot)).toEqual(fresh);
      expect(deps.spawn).not.toHaveBeenCalled();
    });

    it("refuses a kept slot it names, as listed or as its provision finds it", async () => {
      deps.keptSlots = () => [1];
      await expect(start({ slot: 1, preserveKept: true })).resolves.toEqual({
        status: "refused",
        reason: "kept",
      });
      expect(deps.provision).not.toHaveBeenCalled();

      deps.provision.mockRejectedValueOnce(LANE_KEPT());
      await expect(start({ slot: 2, preserveKept: true })).resolves.toEqual({
        status: "refused",
        reason: "kept",
      });
      expect(deps.provision.mock.calls.map(([input]) => input.slot)).toEqual([2]);
      expect(deps.spawn).not.toHaveBeenCalled();
    });

    it("reports a resume whose claim was dropped before its provision as withdrawn, not taken", async () => {
      deps.provision.mockRejectedValueOnce(
        Object.assign(new Error("being resumed"), { code: "LANE_OCCUPIED" })
      );
      await expect(
        start({
          slot: 2,
          agentId: "claude",
          resume: { agentSessionId: "conv-7", cwd: SESSION_FOLDER, claimId: "claim-7" },
          stillWanted: () => false,
        })
      ).resolves.toEqual({ status: "refused", reason: "withdrawn" });
      expect(deps.spawn).not.toHaveBeenCalled();
    });

    it("answers a running slot it names as in use, though its lane has a pointer too", async () => {
      occupied = [1];
      deps.keptSlots = () => [1];
      deps.provision.mockRejectedValueOnce(
        Object.assign(new Error("busy"), { code: "LANE_OCCUPIED" })
      );
      await expect(start({ slot: 1, preserveKept: true })).resolves.toEqual({
        status: "refused",
        reason: "no-slot",
      });
    });

    it("leaves a resume in its own kept slot", async () => {
      deps.keptSlots = () => [2];
      screens = [["› earlier work", "", "› Ask Codex to do anything"].join("\n")];
      await expect(
        start({
          slot: 2,
          agentId: "claude",
          preserveKept: true,
          resume: { agentSessionId: "conv-7", cwd: SESSION_FOLDER, claimId: "claim-7" },
        })
      ).resolves.toMatchObject({ status: "started", slot: 2 });
      expect(deps.provision.mock.calls[0]![0]).not.toHaveProperty("refuseKept");
    });
  });
});

describe("viewlessLaunchableAgents against the real registry (#16815)", () => {
  const launchable = (installed: string[], preferred: (string | null)[] = [null, null]) =>
    viewlessLaunchableAgents({
      wired: getAssistantWiredAgentIds(),
      offered: getAssistantSupportedAgentIds(),
      isLaunchable: (id) => installed.includes(id),
      preferred,
    });

  it("offers an installed Antigravity as a default, first when it's the assistant's pick", () => {
    expect(launchable(["codex", "antigravity"], ["antigravity", "codex"])).toEqual([
      { id: "antigravity", byDefault: true },
      { id: "codex", byDefault: true },
    ]);
    // With no pick, the order a view's fallback would read keeps Codex first.
    expect(launchable(["codex", "antigravity"])).toEqual([
      { id: "codex", byDefault: true },
      { id: "antigravity", byDefault: true },
    ]);
  });

  it("keeps an experimental backend for starts that name it, and drops a picked agent with no viewless start", () => {
    expect(launchable(["copilot", "gemini"], ["gemini", null])).toEqual([
      { id: "copilot", byDefault: false },
    ]);
  });
});

describe("firstUsableDefault (#16815)", () => {
  const agents = [
    { id: "copilot", byDefault: false },
    { id: "antigravity", byDefault: true },
    { id: "codex", byDefault: true },
    { id: "claude", byDefault: true },
  ];

  it("settles on the first default new enough, asking no agent after it", async () => {
    const newEnough = vi.fn(async (id: string) => id !== "antigravity");
    await expect(firstUsableDefault(agents, newEnough)).resolves.toBe("codex");
    expect(newEnough.mock.calls).toEqual([["antigravity"], ["codex"]]);
  });

  it("settles on nothing when no default is new enough", async () => {
    await expect(firstUsableDefault(agents, async () => false)).resolves.toBeUndefined();
  });
});

describe("meetsAssistantVersionFloor (#16815)", () => {
  const reads = (cached: string | null, fresh: string | null = cached) => {
    const read = vi.fn(async (refresh: boolean) => (refresh ? fresh : cached));
    return read;
  };

  it("passes a CLI at or above the floor on its cached reading alone", async () => {
    const read = reads("1.5.5");
    await expect(meetsAssistantVersionFloor("1.5.5", read)).resolves.toBe(true);
    expect(read.mock.calls).toEqual([[false]]);
  });

  it("fails a CLI below the floor only once a fresh read agrees", async () => {
    const read = reads("1.4.12");
    await expect(meetsAssistantVersionFloor("1.5.5", read)).resolves.toBe(false);
    expect(read.mock.calls).toEqual([[false], [true]]);
    // An upgrade since the cached reading counts at once.
    await expect(meetsAssistantVersionFloor("1.5.5", reads("1.4.12", "1.5.5"))).resolves.toBe(true);
  });

  it("doesn't hold back a CLI whose version can't be read or compared, or one with no floor", async () => {
    await expect(meetsAssistantVersionFloor("1.5.5", reads(null))).resolves.toBe(true);
    await expect(meetsAssistantVersionFloor("1.5.5", reads("not a version"))).resolves.toBe(true);
    const failing = vi.fn(async () => {
      throw new Error("probe failed");
    });
    await expect(meetsAssistantVersionFloor("1.5.5", failing)).resolves.toBe(true);
    const unread = reads("0.0.1");
    await expect(meetsAssistantVersionFloor(undefined, unread)).resolves.toBe(true);
    expect(unread).not.toHaveBeenCalled();
  });
});

describe("spawnAndConfirm (#13511)", () => {
  it("answers whether the PTY really started, not just that its spawn was queued", async () => {
    const pty = new EventEmitter();
    const failed = spawnAndConfirm(
      pty as never,
      async () => {
        pty.emit("spawn-result", "other-terminal", { success: true });
        pty.emit("spawn-result", "t-1", { success: false });
        return true;
      },
      "t-1"
    );
    await expect(failed).resolves.toBe(false);

    const started = spawnAndConfirm(
      pty as never,
      async () => {
        setTimeout(() => pty.emit("spawn-result", "t-2", { success: true }), 0);
        return true;
      },
      "t-2"
    );
    await expect(started).resolves.toBe(true);
    expect(pty.listenerCount("spawn-result")).toBe(0);
  });

  it("reads no report in time as no start when the caller asks it to (#14445)", async () => {
    vi.useFakeTimers();
    try {
      const pty = new EventEmitter();
      const strict = spawnAndConfirm(pty as never, async () => true, "t-1", {
        unreportedStarted: false,
      });
      const lenient = spawnAndConfirm(pty as never, async () => true, "t-2");
      await vi.advanceTimersByTimeAsync(15_000);
      await expect(strict).resolves.toBe(false);
      await expect(lenient).resolves.toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts a strict caller's wait only from the spawn, so a slow preparation is no failure (#18169)", async () => {
    vi.useFakeTimers();
    try {
      const pty = new EventEmitter();
      const strict = spawnAndConfirm(
        pty as never,
        () => new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 20_000)),
        "t-1",
        { unreportedStarted: false }
      );
      await vi.advanceTimersByTimeAsync(20_000);
      pty.emit("spawn-result", "t-1", { success: true });
      await expect(strict).resolves.toBe(true);
      expect(pty.listenerCount("spawn-result")).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never waits on a spawn the handler refused outright", async () => {
    const pty = new EventEmitter();
    await expect(spawnAndConfirm(pty as never, async () => false, "t-1")).resolves.toBe(false);
    await expect(spawnAndConfirm(null, async () => true, "t-1")).resolves.toBe(false);
  });
});

describe("spawnAndReport (#18190)", () => {
  it("keeps the code of the first report for its own terminal", async () => {
    const pty = new EventEmitter();
    const outcome = spawnAndReport(
      pty as never,
      async () => {
        pty.emit("spawn-result", "other-terminal", {
          success: false,
          error: { code: "ENOENT", message: "x" },
        });
        // Emitted inside the spawn call, as PtyClient's own refusals are.
        pty.emit("spawn-result", "t-1", {
          success: false,
          error: { code: "PROJECT_NOT_READY", message: "still cloning" },
        });
        pty.emit("spawn-result", "t-1", { success: true });
        return true;
      },
      "t-1"
    );
    await expect(outcome).resolves.toEqual({ started: false, code: "PROJECT_NOT_READY" });
    expect(pty.listenerCount("spawn-result")).toBe(0);
  });

  it("reports a failure with no code as one", async () => {
    const pty = new EventEmitter();
    const outcome = spawnAndReport(
      pty as never,
      async () => {
        setTimeout(() => pty.emit("spawn-result", "t-1", { success: false }), 0);
        return true;
      },
      "t-1"
    );
    await expect(outcome).resolves.toEqual({ started: false });
  });

  it("reads a refusal reported during a handler slower than the wait, not the wait's default", async () => {
    vi.useFakeTimers();
    try {
      const pty = new EventEmitter();
      const outcome = spawnAndReport(
        pty as never,
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 20_000));
          pty.emit("spawn-result", "t-1", {
            success: false,
            error: { code: "EACCES", message: "denied" },
          });
          return true;
        },
        "t-1"
      );
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(outcome).resolves.toEqual({ started: false, code: "EACCES" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits its full time for a report that comes after a slow handler has returned", async () => {
    vi.useFakeTimers();
    try {
      const pty = new EventEmitter();
      const outcome = spawnAndReport(
        pty as never,
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 20_000));
          setTimeout(
            () =>
              pty.emit("spawn-result", "t-1", {
                success: false,
                error: { code: "ENOENT", message: "no shell" },
              }),
            1_000
          );
          return true;
        },
        "t-1"
      );
      await vi.advanceTimersByTimeAsync(21_000);
      await expect(outcome).resolves.toEqual({ started: false, code: "ENOENT" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers not started when the handler declines, whatever was reported", async () => {
    const pty = new EventEmitter();
    const outcome = spawnAndReport(
      pty as never,
      async () => {
        pty.emit("spawn-result", "t-1", { success: true });
        return false;
      },
      "t-1"
    );
    await expect(outcome).resolves.toEqual({ started: false });
  });

  it("keeps a code reported before the handler declined", async () => {
    const pty = new EventEmitter();
    const outcome = spawnAndReport(
      pty as never,
      async () => {
        pty.emit("spawn-result", "t-1", {
          success: false,
          error: { code: "PENDING_SPAWNS_CAPPED", message: "cap" },
        });
        return false;
      },
      "t-1"
    );
    await expect(outcome).resolves.toEqual({ started: false, code: "PENDING_SPAWNS_CAPPED" });
  });

  it("lets a handler error through, with nothing left listening", async () => {
    const pty = new EventEmitter();
    await expect(
      spawnAndReport(
        pty as never,
        async () => {
          throw new Error("spawn queue full");
        },
        "t-1"
      )
    ).rejects.toThrow("spawn queue full");
    expect(pty.listenerCount("spawn-result")).toBe(0);
  });
});
