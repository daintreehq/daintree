import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ app: { getPath: () => "/tmp" } }));
vi.mock("../agentDefaults.js", () => ({ onAgentDefaultsChanged: () => () => {} }));

const disk = vi.hoisted(() => ({ values: new Map<string, unknown>() }));
vi.mock("../../store.js", () => ({
  store: {
    get: (key: string) => disk.values.get(key),
    set: (key: string, value: unknown) => disk.values.set(key, value),
  },
}));

/** The help service as the sessions see it: one kept pointer per slot, by agent. */
const help = vi.hoisted(() => ({
  kept: new Map<number, string>(),
  wired: true,
  /** Every pointer call, by the slot it named. */
  pointer: [] as string[],
  spawnOk: true,
  provisioned: [] as Array<{ slot: number; agentId: string }>,
  revoked: [] as Array<{ sessionId: string; capture: boolean }>,
  /** The session chosen to coordinate, as the pointer file keeps it (#18143). */
  coordinator: null as number | null,
  /** Holds every spawn until released, so a launch can be caught in flight. */
  spawnGate: null as Promise<void> | null,
  /** Why the next handover is refused, as the help service would say it. */
  refuseHandOver: null as "starting" | "unheld" | null,
  /** The sessions kept running across restarts (#18177), and how each was last discarded. */
  keptRunning: new Set<number>(),
  keepSaves: true,
  discards: [] as Array<{ slot: number; keepRunningChoice: boolean }>,
}));
/** What each handover gave the MCP server to move, outgoing run first. */
const work = vi.hoisted(() => ({
  moved: [] as Array<{ from: string; to: { sessionId: string; terminalId: string } | null }>,
}));
vi.mock("../McpServerService.js", () => ({
  mcpServerService: {
    handOverGlobalAssistantWork: (
      from: string,
      to: { sessionId: string; terminalId: string } | null
    ) => work.moved.push({ from, to }),
  },
}));
vi.mock("../HelpSessionService.js", () => ({
  helpSessionService: {
    whenPendingHibernationStoreWired: async () => help.wired,
    peekPendingHibernation: (_projectId: string, slot: number) => {
      const agentId = help.kept.get(slot);
      return agentId ? { agentId, agentSessionId: "conv", cwd: "/g", panelWasOpen: false } : null;
    },
    takePendingHibernation: async (_projectId: string, slot: number) => {
      help.pointer.push(`take-${slot}`);
      const agentId = help.kept.get(slot);
      return agentId
        ? { agentId, agentSessionId: `conv-${slot}`, cwd: "/g", claimId: `c-${slot}` }
        : null;
    },
    restorePendingHibernation: async (_projectId: string, slot: number) => {
      help.pointer.push(`restore-${slot}`);
      return true;
    },
    discardConversation: async (
      _projectId: string,
      slot: number,
      options?: { keepRunningChoice?: boolean }
    ) => {
      help.pointer.push(`discard-${slot}`);
      help.kept.delete(slot);
      help.discards.push({ slot, keepRunningChoice: options?.keepRunningChoice === true });
      if (options?.keepRunningChoice !== true) help.keptRunning.delete(slot);
    },
    isLaneKeptRunning: (_projectId: string, slot: number) => help.keptRunning.has(slot),
    setLaneKeepRunning: async (_projectId: string, slot: number, keep: boolean) => {
      if (keep) help.keptRunning.add(slot);
      else help.keptRunning.delete(slot);
      return help.keepSaves;
    },
    provisionSession: async (input: { slot: number; agentId: string }) => {
      help.provisioned.push({ slot: input.slot, agentId: input.agentId });
      return {
        sessionId: `s-${input.slot}-${help.provisioned.length}`,
        sessionPath: "/g",
        token: "t",
        mcpUrl: null,
      };
    },
    revokeSession: async (sessionId: string, options?: { captureHibernation?: boolean }) => {
      help.revoked.push({ sessionId, capture: options?.captureHibernation === true });
    },
    getLaneCoordinator: () => (help.wired ? help.coordinator : null),
    setLaneCoordinator: async (_projectId: string, slot: number) => {
      if (help.wired) help.coordinator = slot;
    },
    handOverLaneCoordination: (_projectId: string, from: number, to: number) => {
      if (help.refuseHandOver !== null) return { refused: help.refuseHandOver };
      help.pointer.push(`handover-${from}-${to}`);
      help.coordinator = to;
      return { written: Promise.resolve() };
    },
  },
}));
vi.mock("../assistants/assistantLaunch.js", () => ({
  liveAssistantLaunchDeps: async () => ({
    launchableAgents: async () => [
      { id: "claude", byDefault: true },
      { id: "codex", byDefault: true },
      { id: "antigravity", byDefault: true },
      { id: "copilot", byDefault: false },
    ],
    launchFlags: async () => [],
  }),
  firstUsableDefault: async () => "claude",
  spawnAndConfirm: async () => {
    await help.spawnGate;
    return help.spawnOk;
  },
}));
vi.mock("../assistants/assistantPreset.js", () => ({
  resolveAssistantLaunchPresetLive: async () => ({
    status: "ok",
    launch: {},
    recorded: false,
    presetName: null,
  }),
  assistantPresetRefusalMessage: () => "",
}));
vi.mock("../viewless/index.js", () => ({ spawnHostAssistantLive: async () => ({}) }));
const ptyListeners = vi.hoisted(() => new Map<string, (...args: unknown[]) => void>());
/** Screen checks of a reported limit stop, each answering that it still shows. */
const screenChecks = vi.hoisted(() => ({ count: 0, shown: true }));
vi.mock("../../window/serviceRefs.js", () => ({
  getPtyClient: () => ({
    on: (event: string, listener: (...args: unknown[]) => void) =>
      ptyListeners.set(event, listener),
    off: () => {},
    setCodexLimitContinue: () => {},
    limitStopShownAsync: async () => {
      screenChecks.count++;
      return screenChecks.shown;
    },
    kill: () => {},
    cancelPendingInput: () => {},
  }),
}));
vi.mock("../../window/windowRef.js", () => ({ getWindowRegistry: () => null }));

type Registry = typeof import("../globalAssistant.js");
let registry: Registry;
const usable = async () => true;

beforeEach(async () => {
  disk.values.clear();
  help.kept.clear();
  help.wired = true;
  help.pointer = [];
  help.spawnOk = true;
  help.provisioned = [];
  help.revoked = [];
  help.coordinator = null;
  help.spawnGate = null;
  help.refuseHandOver = null;
  help.keptRunning.clear();
  help.keepSaves = true;
  help.discards = [];
  work.moved = [];
  ptyListeners.clear();
  screenChecks.count = 0;
  screenChecks.shown = true;
  vi.resetModules();
  registry = await import("../globalAssistant.js");
});

const LIMIT = "This machine already has 3 global assistant sessions. Stop one to start another.";

describe("global assistant sessions (#18142)", () => {
  it("starts new sessions beside a running first one, and refuses a fourth with the reason (#18322)", async () => {
    await registry.getGlobalAssistantService(0).ensureSession();

    const second = await registry.startNewGlobalAssistantSession("codex", usable);
    expect(second.slot).toBe(1);
    await registry.joinNewGlobalAssistantLaunch(1, second.getState().generation);
    expect(second.getState()).toMatchObject({ phase: "running", agentId: "codex" });
    const third = await registry.startNewGlobalAssistantSession("antigravity", usable);
    expect(third.slot).toBe(2);
    await registry.joinNewGlobalAssistantLaunch(2, third.getState().generation);
    expect(third.getState()).toMatchObject({ phase: "running", agentId: "antigravity" });
    expect(help.provisioned).toEqual([
      { slot: 0, agentId: "claude" },
      { slot: 1, agentId: "codex" },
      { slot: 2, agentId: "antigravity" },
    ]);

    await expect(registry.startNewGlobalAssistantSession("claude", usable)).rejects.toMatchObject({
      code: "VALIDATION",
      userMessage: LIMIT,
    });
    expect(help.provisioned).toHaveLength(3);
  });

  it("starts every session on the agent another one already runs, up to the machine's limit (#18322)", async () => {
    await registry.getGlobalAssistantService(0).ensureSession();

    const second = await registry.startNewGlobalAssistantSession("claude", usable);
    await registry.joinNewGlobalAssistantLaunch(1, second.getState().generation);
    const third = await registry.startNewGlobalAssistantSession("claude", usable);
    await registry.joinNewGlobalAssistantLaunch(2, third.getState().generation);

    expect(second.getState()).toMatchObject({ phase: "running", agentId: "claude" });
    expect(third.getState()).toMatchObject({ phase: "running", agentId: "claude" });
    expect(help.provisioned).toEqual([
      { slot: 0, agentId: "claude" },
      { slot: 1, agentId: "claude" },
      { slot: 2, agentId: "claude" },
    ]);
    await expect(registry.startNewGlobalAssistantSession("codex", usable)).rejects.toMatchObject({
      userMessage: LIMIT,
    });
  });

  it("counts a session that keeps a conversation, and uses a first one stopped for good", async () => {
    help.kept.set(0, "claude");
    const first = await registry.startNewGlobalAssistantSession("codex", usable);
    expect(first.slot).toBe(1);

    help.kept.clear();
    await registry.getGlobalAssistantService(1).discard();
    await registry.getGlobalAssistantService(0).discard();
    help.kept.set(1, "codex");
    const reused = await registry.startNewGlobalAssistantSession("antigravity", usable);
    expect(reused.slot).toBe(0);
    expect(reused.getState().pinnedAgentId).toBe("antigravity");
  });

  it("gives three windows asking at once three sessions, and the fourth the reason", async () => {
    const results = await Promise.allSettled([
      registry.startNewGlobalAssistantSession("codex", usable),
      registry.startNewGlobalAssistantSession("claude", usable),
      registry.startNewGlobalAssistantSession("antigravity", usable),
      registry.startNewGlobalAssistantSession("claude", usable),
    ]);
    const slots = results.flatMap((result) =>
      result.status === "fulfilled" ? [result.value.slot] : []
    );
    expect(slots.sort()).toEqual([0, 1, 2]);
    const refused = results.filter((result) => result.status === "rejected");
    expect(refused).toHaveLength(1);
    expect((refused[0] as PromiseRejectedResult).reason).toMatchObject({ userMessage: LIMIT });
  });

  it("refuses an agent it doesn't offer, or one that can't run here, naming it", async () => {
    await expect(registry.startNewGlobalAssistantSession("copilot", usable)).rejects.toMatchObject({
      code: "UNSUPPORTED",
    });
    await expect(
      registry.startNewGlobalAssistantSession("codex", async () => false)
    ).rejects.toMatchObject({ code: "UNSUPPORTED", userMessage: expect.stringContaining("Codex") });
    expect(registry.getGlobalAssistantServices().some((s) => s.isOccupied())).toBe(false);
  });

  it("joins only the launch it began: one that failed is said, never started again", async () => {
    help.spawnOk = false;
    const service = await registry.startNewGlobalAssistantSession("codex", usable);
    const generation = service.getState().generation;
    await expect(
      registry.joinNewGlobalAssistantLaunch(service.slot, generation)
    ).rejects.toMatchObject({ code: "INTERNAL" });

    help.spawnOk = true;
    const provisions = help.provisioned.length;
    // A late join, or one for a launch since replaced, starts nothing.
    await expect(
      registry.joinNewGlobalAssistantLaunch(service.slot, generation)
    ).rejects.toMatchObject({ code: "CANCELLED" });
    expect(help.provisioned).toHaveLength(provisions);
  });

  it("keeps each session's chosen agent across a restart of the app until it is stopped", async () => {
    const service = await registry.startNewGlobalAssistantSession("codex", usable);
    await registry.joinNewGlobalAssistantLaunch(service.slot, service.getState().generation);
    expect(disk.values.get("globalAssistantPinnedAgents")).toEqual({ "0": "codex" });

    vi.resetModules();
    const restarted = await import("../globalAssistant.js");
    expect(restarted.getGlobalAssistantService(0).getState()).toMatchObject({
      pinnedAgentId: "codex",
      agentId: "codex",
      occupied: true,
    });
    expect(restarted.getGlobalAssistantService(1).getState().pinnedAgentId).toBeNull();

    await restarted.getGlobalAssistantService(0).discard();
    expect(disk.values.get("globalAssistantPinnedAgents")).toEqual({});
  });

  it("brings a second session's conversation back on its agent when its choice was lost", async () => {
    help.kept.set(1, "codex");
    const state = await registry.getGlobalAssistantService(1).ensureSession();
    expect(state).toMatchObject({ phase: "running", agentId: "codex" });
  });

  it("captures every session at quit, and starts none after", async () => {
    await registry.getGlobalAssistantService(0).ensureSession();
    const second = await registry.startNewGlobalAssistantSession("codex", usable);
    await registry.joinNewGlobalAssistantLaunch(second.slot, second.getState().generation);

    await registry.beginGlobalAssistantShutdown();
    expect(
      help.revoked
        .filter((r) => r.capture)
        .map((r) => r.sessionId)
        .sort()
    ).toEqual(["s-0-1", "s-1-2"]);
    await expect(registry.startNewGlobalAssistantSession("claude", usable)).rejects.toMatchObject({
      code: "CANCELLED",
    });
  });

  it("drops a closing window's readers from every session", async () => {
    const [first, second] = registry.getGlobalAssistantServices();
    first!.attach(10, 1);
    second!.attach(10, 1);
    second!.attach(20, 2);
    registry.detachGlobalAssistantWindow(1);
    expect(first!.getState().attachments).toEqual([]);
    expect(second!.getState().attachments.map((a) => a.windowId)).toEqual([2]);
  });

  it("touches only its own session's pointer when started, cleared or stopped", async () => {
    help.kept.set(0, "claude");
    help.kept.set(1, "codex");
    disk.values.set("globalAssistantPinnedAgents", { "1": "codex" });
    vi.resetModules();
    registry = await import("../globalAssistant.js");
    const [first, second] = registry.getGlobalAssistantServices();

    await second!.ensureSession();
    expect(help.pointer).toEqual(["take-1"]);
    await second!.restart();
    await second!.discard();
    expect(help.pointer).toEqual(["take-1", "discard-1", "discard-1"]);
    expect(help.kept.get(0)).toBe("claude");

    await first!.ensureSession();
    expect(help.pointer.at(-1)).toBe("take-0");
    expect(first!.getState().agentId).toBe("claude");
  });

  it("keeps each session running across restarts on its own, through a clear but not a stop (#18177)", async () => {
    const [first, second] = registry.getGlobalAssistantServices();
    const heard: boolean[] = [];
    first!.onChange((state) => heard.push(state.keepRunning));

    await registry.setGlobalAssistantKeepRunning(0, true);
    expect([first!.getState().keepRunning, second!.getState().keepRunning]).toEqual([true, false]);
    // Every window hears it, the help service's own load aside.
    expect(heard.at(-1)).toBe(true);

    await first!.ensureSession();
    await first!.restart();
    expect(first!.getState().keepRunning).toBe(true);
    await first!.discard();
    expect(help.discards).toEqual([
      { slot: 0, keepRunningChoice: true },
      { slot: 0, keepRunningChoice: false },
    ]);
    expect(first!.getState().keepRunning).toBe(false);
  });

  it("refuses a choice that wasn't saved, telling every window what it holds (#18177)", async () => {
    const [first] = registry.getGlobalAssistantServices();
    const heard: boolean[] = [];
    first!.onChange((state) => heard.push(state.keepRunning));
    help.keepSaves = false;

    await expect(registry.setGlobalAssistantKeepRunning(0, true)).rejects.toMatchObject({
      code: "INTERNAL",
      userMessage: expect.stringContaining("couldn't save"),
    });
    expect(heard.at(-1)).toBe(true);
  });

  it("starts no new session before the kept conversations can be read", async () => {
    help.wired = false;
    await expect(registry.startNewGlobalAssistantSession("codex", usable)).rejects.toMatchObject({
      code: "UNSUPPORTED",
      userMessage: expect.stringContaining("still starting"),
    });
    expect(registry.getGlobalAssistantServices().some((s) => s.isOccupied())).toBe(false);
  });

  describe("which session coordinates (#18143)", () => {
    const coordinating = () =>
      registry.getGlobalAssistantServices().map((service) => service.getState().coordinating);

    async function twoRunning() {
      const first = registry.getGlobalAssistantService(0);
      await first.ensureSession();
      const second = await registry.startNewGlobalAssistantSession("codex", usable);
      await registry.joinNewGlobalAssistantLaunch(1, second.getState().generation);
      return [first, second] as const;
    }

    function holdSpawns(): () => void {
      let release = () => {};
      help.spawnGate = new Promise<void>((resolve) => (release = resolve));
      return release;
    }

    it("keeps a lone session coordinating, and one started beside it never takes over", async () => {
      await registry.getGlobalAssistantService(0).ensureSession();
      expect(coordinating()).toEqual([true, false, false]);
      expect(help.coordinator).toBe(0);

      await twoRunning();

      expect(coordinating()).toEqual([true, false, false]);
      expect(help.coordinator).toBe(0);
    });

    it("hands coordination over as asked, with the work its run held, and leaves both runs be", async () => {
      const [first, second] = await twoRunning();
      const told: Array<[number, boolean]> = [];
      first.onChange((state) => told.push([0, state.coordinating]));
      second.onChange((state) => told.push([1, state.coordinating]));
      const stoodDown: string[] = [];
      registry.onGlobalAssistantStandDown((sessionId) => stoodDown.push(sessionId));
      const changedTo: number[] = [];
      registry.onGlobalAssistantCoordinatorChanged(() =>
        changedTo.push(registry.globalAssistantCoordinatorSlot())
      );
      const outgoing = first.getRunningSession()!.sessionId;
      const runs = [first.getRunningSession(), second.getRunningSession()];

      await registry.handGlobalAssistantCoordination(1);
      expect(changedTo).toEqual([1]);

      expect(coordinating()).toEqual([false, true, false]);
      // Both windows' states hear it.
      expect(told).toEqual(
        expect.arrayContaining([
          [0, false],
          [1, true],
        ])
      );
      expect(stoodDown).toEqual([outgoing]);
      expect([first.getRunningSession(), second.getRunningSession()]).toEqual(runs);
      expect(help.pointer).toContain("handover-0-1");
      expect(work.moved).toEqual([{ from: outgoing, to: second.getRunningSession() }]);
      expect(first.getState().phase).toBe("running");
      expect(help.revoked).toEqual([]);

      // Already there: nothing moves again.
      await registry.handGlobalAssistantCoordination(1);
      expect(help.pointer.filter((entry) => entry.startsWith("handover"))).toHaveLength(1);

      await registry.handGlobalAssistantCoordination(0);
      expect(coordinating()).toEqual([true, false, false]);
      expect(work.moved.at(-1)).toEqual({
        from: second.getRunningSession()!.sessionId,
        to: first.getRunningSession(),
      });
      // Told once per change, never for a hand-over to the session already coordinating.
      expect(changedTo).toEqual([1, 0]);
    });

    it("refuses a session that isn't open, or one still starting, moving nothing", async () => {
      await registry.getGlobalAssistantService(0).ensureSession();
      await expect(registry.handGlobalAssistantCoordination(1)).rejects.toMatchObject({
        code: "VALIDATION",
        userMessage: expect.stringContaining("Session 2 isn't open"),
      });

      const release = holdSpawns();
      const second = await registry.startNewGlobalAssistantSession("codex", usable);
      await expect(registry.handGlobalAssistantCoordination(1)).rejects.toMatchObject({
        code: "VALIDATION",
        userMessage: expect.stringContaining("starting or stopping"),
      });
      release();
      await registry.joinNewGlobalAssistantLaunch(1, second.getState().generation);

      expect(coordinating()).toEqual([true, false, false]);
      expect(help.pointer.some((entry) => entry.startsWith("handover"))).toBe(false);
      expect(work.moved).toEqual([]);
    });

    it("hands the coordinator's work to the session that stays before stopping it", async () => {
      const [first, second] = await twoRunning();
      const outgoing = first.getRunningSession()!.sessionId;

      await registry.stopGlobalAssistantSession(0);

      expect(help.pointer.indexOf("handover-0-1")).toBeGreaterThanOrEqual(0);
      expect(help.pointer.indexOf("handover-0-1")).toBeLessThan(help.pointer.indexOf("discard-0"));
      expect(work.moved).toEqual([{ from: outgoing, to: second.getRunningSession() }]);
      expect(first.isOccupied()).toBe(false);
      expect(coordinating()).toEqual([false, true, false]);

      // A first session started again later never takes coordination back.
      const reused = await registry.startNewGlobalAssistantSession("claude", usable);
      await registry.joinNewGlobalAssistantLaunch(0, reused.getState().generation);
      expect(coordinating()).toEqual([false, true, false]);
    });

    it("leaves the coordinator be when the other session stops", async () => {
      const [first] = await twoRunning();
      const run = first.getRunningSession();

      await registry.stopGlobalAssistantSession(1);

      expect(first.getRunningSession()).toEqual(run);

      expect(help.pointer.some((entry) => entry.startsWith("handover"))).toBe(false);
      expect(help.pointer).toContain("discard-1");
      expect(work.moved).toEqual([]);
      expect(coordinating()).toEqual([true, false, false]);
    });

    it("hands a second session's coordination back to the first when it stops", async () => {
      const [first, second] = await twoRunning();
      await registry.handGlobalAssistantCoordination(1);
      const outgoing = second.getRunningSession()!.sessionId;

      await registry.stopGlobalAssistantSession(1);

      expect(help.pointer).toContain("handover-1-0");
      expect(help.pointer.indexOf("handover-1-0")).toBeLessThan(help.pointer.indexOf("discard-1"));
      expect(work.moved.at(-1)).toEqual({ from: outgoing, to: first.getRunningSession() });
      expect(coordinating()).toEqual([true, false, false]);
    });

    it("stops nothing when the session staying has no conversation to take the work into", async () => {
      const [first] = await twoRunning();
      help.refuseHandOver = "unheld";
      const stoodDown: string[] = [];
      registry.onGlobalAssistantStandDown((sessionId) => stoodDown.push(sessionId));

      await expect(registry.stopGlobalAssistantSession(0)).rejects.toMatchObject({
        code: "VALIDATION",
        userMessage: expect.stringContaining("Session 2 hasn't started a conversation yet"),
      });
      await expect(registry.handGlobalAssistantCoordination(1)).rejects.toMatchObject({
        userMessage: expect.stringContaining("Start it, then hand coordination to it"),
      });

      expect(first.getState().phase).toBe("running");
      expect(help.pointer).not.toContain("discard-0");
      expect(work.moved).toEqual([]);
      expect(stoodDown).toEqual([]);
      expect(coordinating()).toEqual([true, false, false]);
    });

    it("stops nothing while the kept conversations still can't be read", async () => {
      const first = registry.getGlobalAssistantService(0);
      await first.ensureSession();
      help.wired = false;

      await expect(registry.stopGlobalAssistantSession(0)).rejects.toMatchObject({
        userMessage: expect.stringContaining("still starting"),
      });
      expect(first.getState().phase).toBe("running");
      expect(help.pointer).not.toContain("discard-0");
    });

    it("stops nothing when the check refuses, or while the session staying is still starting", async () => {
      const first = registry.getGlobalAssistantService(0);
      await first.ensureSession();

      await expect(
        registry.stopGlobalAssistantSession(0, () => {
          throw new Error("changed since asked");
        })
      ).rejects.toThrow("changed since asked");
      expect(first.getState().phase).toBe("running");

      const release = holdSpawns();
      const second = await registry.startNewGlobalAssistantSession("codex", usable);
      await expect(registry.stopGlobalAssistantSession(0)).rejects.toMatchObject({
        code: "VALIDATION",
        userMessage: expect.stringContaining("Session 2 is starting"),
      });
      release();
      await registry.joinNewGlobalAssistantLaunch(1, second.getState().generation);

      expect(first.getState().phase).toBe("running");
      expect(help.pointer.some((entry) => entry.startsWith("handover"))).toBe(false);
      expect(help.pointer).not.toContain("discard-0");
    });

    it("comes back after a restart with the session chosen before it", async () => {
      help.kept.set(0, "claude");
      help.kept.set(1, "codex");
      help.coordinator = 1;
      await registry.whenGlobalAssistantSessionsReadable();

      expect(coordinating()).toEqual([false, true, false]);
      expect(registry.globalAssistantCoordinatorSlot()).toBe(1);
    });

    describe("with three sessions (#18322)", () => {
      async function threeRunning() {
        const [first, second] = await twoRunning();
        const third = await registry.startNewGlobalAssistantSession("antigravity", usable);
        await registry.joinNewGlobalAssistantLaunch(2, third.getState().generation);
        return [first, second, third] as const;
      }

      describe("a coordinator stopped on a usage limit (#18510)", () => {
        it("hands coordination and its work to the next running session, keeping the limited run open", async () => {
          const [first, second] = await threeRunning();
          const outgoing = first.getRunningSession()!.sessionId;

          const to = await registry.handOverLimitedGlobalAssistantCoordination(
            0,
            outgoing,
            () => true,
            () => true
          );

          expect(to).toBe(1);
          expect(coordinating()).toEqual([false, true, false]);
          expect(work.moved).toEqual([{ from: outgoing, to: second.getRunningSession() }]);
          expect(first.getState().phase).toBe("running");
          expect(help.revoked).toEqual([]);
          expect(help.discards).toEqual([]);
        });

        it("skips a successor stopped on its own limit", async () => {
          const [first, second] = await threeRunning();
          const limited = second.getRunningSession()!.terminalId;

          const to = await registry.handOverLimitedGlobalAssistantCoordination(
            0,
            first.getRunningSession()!.sessionId,
            () => true,
            (run) => run.terminalId !== limited
          );

          expect(to).toBe(2);
          expect(coordinating()).toEqual([false, false, true]);
        });

        it("moves nothing once the person has changed the coordinator, or the stop no longer holds", async () => {
          const [first] = await threeRunning();
          const sessionId = first.getRunningSession()!.sessionId;

          expect(
            await registry.handOverLimitedGlobalAssistantCoordination(
              0,
              sessionId,
              () => false,
              () => true
            )
          ).toBeNull();
          expect(coordinating()).toEqual([true, false, false]);

          await registry.handGlobalAssistantCoordination(2);
          expect(
            await registry.handOverLimitedGlobalAssistantCoordination(
              0,
              sessionId,
              () => true,
              () => true
            )
          ).toBeNull();
          expect(coordinating()).toEqual([false, false, true]);
          expect(help.pointer.filter((entry) => entry.startsWith("handover"))).toEqual([
            "handover-0-2",
          ]);
        });

        it("moves nothing for a run that has since been replaced, or when no other session runs", async () => {
          const first = registry.getGlobalAssistantService(0);
          await first.ensureSession();
          expect(
            await registry.handOverLimitedGlobalAssistantCoordination(
              0,
              first.getRunningSession()!.sessionId,
              () => true,
              () => true
            )
          ).toBeNull();

          await registry
            .startNewGlobalAssistantSession("codex", usable)
            .then((second) =>
              registry.joinNewGlobalAssistantLaunch(1, second.getState().generation)
            );
          expect(
            await registry.handOverLimitedGlobalAssistantCoordination(
              0,
              "an-earlier-run",
              () => true,
              () => true
            )
          ).toBeNull();
          expect(coordinating()).toEqual([true, false, false]);
        });
      });

      it("hands over from the session an offer names only while it still coordinates (#18510)", async () => {
        await threeRunning();
        await registry.handGlobalAssistantCoordination(2);

        await expect(registry.handGlobalAssistantCoordination(1, 0)).rejects.toMatchObject({
          code: "VALIDATION",
          userMessage: "Session 1 no longer coordinates, so nothing was handed over.",
        });
        expect(coordinating()).toEqual([false, false, true]);

        await registry.handGlobalAssistantCoordination(1, 2);
        expect(coordinating()).toEqual([false, true, false]);
      });

      /** The watch running, with the first session's stop reported and every session watched long enough. */
      async function offeredFromALimit(first: {
        getRunningSession(): { terminalId: string } | null;
      }) {
        await vi.waitFor(() => expect(ptyListeners.has("codex-limit-stopped")).toBe(true));
        const reportStop = (terminalId: string) =>
          ptyListeners.get("codex-limit-stopped")!({ terminalId, run: "r1", seq: 1 });
        reportStop(first.getRunningSession()!.terminalId);
        // Its screen read to show the stop, as an offer stands on.
        await vi.waitFor(() => expect(screenChecks.count).toBeGreaterThan(0));
        await new Promise((resolve) => setTimeout(resolve, 0));
        const now = performance.now();
        vi.spyOn(performance, "now").mockReturnValue(now + 60_000);
        return reportStop;
      }

      it("hands over between the runs an offer names only, never to a run started since (#18510)", async () => {
        const [first, second] = await threeRunning();
        const runs = {
          from: first.getRunningSession()!.sessionId,
          to: second.getRunningSession()!.sessionId,
        };
        await offeredFromALimit(first);

        await expect(
          registry.handGlobalAssistantCoordination(1, 0, { ...runs, to: "an-earlier-run" })
        ).rejects.toMatchObject({
          code: "VALIDATION",
          userMessage:
            "Session 1 or Session 2 changed since this was offered, so nothing was handed over.",
        });
        await expect(
          registry.handGlobalAssistantCoordination(1, 0, { ...runs, from: "an-earlier-run" })
        ).rejects.toMatchObject({ code: "VALIDATION" });
        expect(coordinating()).toEqual([true, false, false]);

        await registry.handGlobalAssistantCoordination(1, 0, runs);
        expect(coordinating()).toEqual([false, true, false]);
        vi.restoreAllMocks();
      });

      it("refuses an offer once its target stopped at a limit, or its source is past one (#18510)", async () => {
        const [first, second] = await threeRunning();
        const runs = {
          from: first.getRunningSession()!.sessionId,
          to: second.getRunningSession()!.sessionId,
        };
        const reportStop = await offeredFromALimit(first);
        reportStop(second.getRunningSession()!.terminalId);

        await expect(registry.handGlobalAssistantCoordination(1, 0, runs)).rejects.toMatchObject({
          code: "VALIDATION",
          userMessage: "Session 2 can't take the work now, so nothing was handed over.",
        });
        expect(coordinating()).toEqual([true, false, false]);
        // The person's own choice in the panel still goes through.
        await registry.handGlobalAssistantCoordination(1);
        expect(coordinating()).toEqual([false, true, false]);
        vi.restoreAllMocks();
      });

      it("refuses an offer once the source's screen no longer shows its stop (#18510)", async () => {
        const [first, second] = await threeRunning();
        const runs = {
          from: first.getRunningSession()!.sessionId,
          to: second.getRunningSession()!.sessionId,
        };
        await offeredFromALimit(first);
        // Gone from the screen with no work since, so no state change said so.
        screenChecks.shown = false;
        await expect(registry.handGlobalAssistantCoordination(1, 0, runs)).rejects.toMatchObject({
          code: "VALIDATION",
          userMessage: "Session 1 is past its usage limit, so nothing was handed over.",
        });
        expect(coordinating()).toEqual([true, false, false]);
        vi.restoreAllMocks();
      });

      it("refuses an offer once the session it was made for works again (#18510)", async () => {
        const [first, second] = await threeRunning();
        await vi.waitFor(() => expect(ptyListeners.has("codex-limit-stopped")).toBe(true));
        await expect(
          registry.handGlobalAssistantCoordination(1, 0, {
            from: first.getRunningSession()!.sessionId,
            to: second.getRunningSession()!.sessionId,
          })
        ).rejects.toMatchObject({
          code: "VALIDATION",
          userMessage: "Session 1 is past its usage limit, so nothing was handed over.",
        });
        expect(coordinating()).toEqual([true, false, false]);
      });

      it("keeps the first coordinating as two more start, and hands it to any of them", async () => {
        const [, , third] = await threeRunning();
        expect(coordinating()).toEqual([true, false, false]);

        await registry.handGlobalAssistantCoordination(2);
        expect(coordinating()).toEqual([false, false, true]);
        expect(help.pointer).toContain("handover-0-2");
        expect(third.getState().phase).toBe("running");

        await registry.handGlobalAssistantCoordination(1);
        expect(coordinating()).toEqual([false, true, false]);
        expect(help.pointer).toContain("handover-2-1");
      });

      it("hands a stopped coordinator's work to the lowest-numbered session left", async () => {
        const [first, second, third] = await threeRunning();
        await registry.handGlobalAssistantCoordination(2);
        const outgoing = third.getRunningSession()!.sessionId;

        await registry.stopGlobalAssistantSession(2);

        expect(help.pointer).toContain("handover-2-0");
        expect(help.pointer.indexOf("handover-2-0")).toBeLessThan(
          help.pointer.indexOf("discard-2")
        );
        expect(work.moved.at(-1)).toEqual({ from: outgoing, to: first.getRunningSession() });
        expect(coordinating()).toEqual([true, false, false]);

        // With the first gone too, the lowest left is the second.
        await registry.stopGlobalAssistantSession(0);
        expect(help.pointer).toContain("handover-0-1");
        expect(work.moved.at(-1)?.to).toEqual(second.getRunningSession());
        expect(coordinating()).toEqual([false, true, false]);
      });

      it("hands a stopped coordinator's work past a vacant first session to the third", async () => {
        const [first, second, third] = await threeRunning();
        await registry.handGlobalAssistantCoordination(1);
        await first.discard();
        expect(registry.globalAssistantSuccessorSlot(1)).toBe(2);
        const outgoing = second.getRunningSession()!.sessionId;

        await registry.stopGlobalAssistantSession(1);

        expect(help.pointer).toContain("handover-1-2");
        expect(work.moved.at(-1)).toEqual({ from: outgoing, to: third.getRunningSession() });
        expect(coordinating()).toEqual([false, false, true]);
      });

      it("names the successor it would hand to, and refuses while that one is starting", async () => {
        const [first] = await threeRunning();
        await registry.handGlobalAssistantCoordination(2);
        expect(registry.globalAssistantSuccessorSlot(2)).toBe(0);
        expect(registry.globalAssistantSuccessorSlot(0)).toBe(1);

        await first.discard();
        expect(registry.globalAssistantSuccessorSlot(2)).toBe(1);
        const release = holdSpawns();
        const reused = await registry.startNewGlobalAssistantSession("claude", usable);
        expect(reused.slot).toBe(0);
        expect(registry.globalAssistantSuccessorSlot(2)).toBe(0);

        // The second is ready, but the first comes first and is still starting.
        await expect(registry.stopGlobalAssistantSession(2)).rejects.toMatchObject({
          code: "VALIDATION",
          userMessage: expect.stringContaining("Session 1 is starting"),
        });
        release();
        await registry.joinNewGlobalAssistantLaunch(0, reused.getState().generation);
        expect(help.pointer).not.toContain("discard-2");
        expect(coordinating()).toEqual([false, false, true]);
      });

      it("settles a choice naming a session no longer open on the lowest open one, before a new start", async () => {
        help.kept.set(0, "claude");
        help.kept.set(2, "antigravity");
        help.coordinator = 1;
        await registry.whenGlobalAssistantSessionsReadable();

        expect(registry.globalAssistantCoordinatorSlot()).toBe(0);
        expect(coordinating()).toEqual([true, false, false]);

        // The free session a start takes is the one the stale choice names:
        // it starts as a conversation, never as the coordinator.
        const started = await registry.startNewGlobalAssistantSession("codex", usable);
        expect(started.slot).toBe(1);
        expect(help.coordinator).toBe(0);
        expect(registry.globalAssistantCoordinatorSlot()).toBe(0);
        expect(coordinating()).toEqual([true, false, false]);
      });
    });
  });
});
