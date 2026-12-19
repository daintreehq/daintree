import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GLOBAL_ASSISTANT_ID } from "../../../../shared/config/globalAssistant.js";
import {
  HostReviewTrashResultSchema,
  type HostReviewTrashArgs,
} from "../../../../shared/types/hostControl.js";
import { HostCallRuntime, type OpenRun } from "../HostCallRuntime.js";

const PROJECT_RUN: OpenRun = {
  projectId: "proj-1",
  slot: 0,
  sessionId: "a",
  terminalId: "t-a",
  launchGeneration: 1,
};
const GLOBAL_RUN: OpenRun = {
  projectId: GLOBAL_ASSISTANT_ID,
  slot: 0,
  sessionId: "g",
  terminalId: "t-g",
  launchGeneration: 7,
};

type Offer = (runs: HostReviewTrashArgs["runs"]) => Promise<"ok" | "canopy_off" | "no_window">;

const named = (terminalId: string, spawnedAt = 100) => ({
  projectId: "proj-1",
  terminalId,
  spawnedAt,
});

describe("HostCallRuntime host.reviewTrash (#18494)", () => {
  let runs: Map<string, OpenRun>;
  let offer: ReturnType<typeof vi.fn<Offer>>;
  let runtime: HostCallRuntime;

  function build(withOffer = true): HostCallRuntime {
    return new HostCallRuntime({
      getSessionLane: (id) => {
        const run = runs.get(id);
        return run ? { projectId: run.projectId, slot: run.slot } : null;
      },
      callerRun: (id) => runs.get(id) ?? null,
      client: () => null,
      hosts: () => [],
      inLocalView: () => true,
      ...(withOffer ? { offerTrashReview: offer } : {}),
    });
  }

  beforeEach(() => {
    runs = new Map([
      ["a", { ...PROJECT_RUN }],
      ["g", { ...GLOBAL_RUN }],
    ]);
    offer = vi.fn<Offer>(async () => "ok");
    runtime = build();
  });

  afterEach(() => {
    runtime.dispose();
  });

  it("hands the global Assistant's runs to Canopy and answers in fixed words", async () => {
    const outcome = await runtime.reviewTrash("g", {
      hostId: "local",
      runs: [named("t-1"), named("t-2")],
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(HostReviewTrashResultSchema.parse(outcome.value)).toEqual(outcome.value);
    expect(outcome.value.outcome).toBe("ok");
    expect(offer).toHaveBeenCalledWith([named("t-1"), named("t-2")]);
  });

  it("answers the same for a run nothing lists as for one Canopy shows, so it tells nothing", async () => {
    const listed = await runtime.reviewTrash("g", { hostId: "local", runs: [named("t-1")] });
    const unknown = await runtime.reviewTrash("g", {
      hostId: "local",
      runs: [named("no-such-terminal", 1)],
    });
    expect(unknown).toEqual(listed);
  });

  it("refuses a project's assistant and a global session that isn't coordinating", async () => {
    const project = await runtime.reviewTrash("a", { hostId: "local", runs: [named("t-1")] });
    expect(project.ok && project.value.outcome).toBe("policy_rejected");
    runs.set("g", { ...GLOBAL_RUN, standby: true });
    const standby = await runtime.reviewTrash("g", { hostId: "local", runs: [named("t-1")] });
    expect(standby.ok && standby.value.outcome).toBe("policy_rejected");
    expect(offer).not.toHaveBeenCalled();
  });

  it("refuses an unknown caller outright", async () => {
    const outcome = await runtime.reviewTrash("nobody", { hostId: "local", runs: [named("t-1")] });
    expect(outcome.ok).toBe(false);
  });

  it("takes this machine's runs alone, and says when there's nowhere to show them", async () => {
    const remote = await runtime.reviewTrash("g", { hostId: "studio", runs: [named("t-1")] });
    expect(remote.ok && remote.value.outcome).toBe("unsupported");
    expect(offer).not.toHaveBeenCalled();
    offer.mockResolvedValueOnce("canopy_off");
    const off = await runtime.reviewTrash("g", { hostId: "local", runs: [named("t-1")] });
    expect(off.ok && off.value.outcome).toBe("unsupported");
    expect(off.ok && off.value.detail).toContain("Canopy isn't on");
    runtime.dispose();
    runtime = build(false);
    const none = await runtime.reviewTrash("g", { hostId: "local", runs: [named("t-1")] });
    expect(none.ok && none.value.outcome).toBe("unsupported");
  });
});
