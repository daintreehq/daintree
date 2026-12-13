import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentCliDetails, CliAvailability, CliAvailabilitySnapshot } from "@shared/types";
import { buildAvailableAgentListing, runAvailabilityRecheck } from "@shared/utils/agentListing";

// One machine's CLI check, shared by every view the way main's service is: a
// check that publishes a different result is pushed to every view. With
// `holdPushes` the pushes wait, as a remote link sends answers ahead of them.
const host = vi.hoisted(() => {
  const state: {
    found: CliAvailability;
    published: CliAvailabilitySnapshot | null;
    revision: number;
    listeners: Set<(snapshot: CliAvailabilitySnapshot) => void>;
    checks: number;
    failNext: boolean;
    holdPushes: boolean;
    heldPushes: Array<() => void>;
  } = {
    found: {},
    published: null,
    revision: 0,
    listeners: new Set(),
    checks: 0,
    failNext: false,
    holdPushes: false,
    heldPushes: [],
  };
  const check = async (): Promise<CliAvailabilitySnapshot> => {
    state.checks++;
    if (state.failNext) {
      state.failNext = false;
      throw new Error("The link to the host dropped");
    }
    const availability: CliAvailability = { ...state.found };
    const details: AgentCliDetails = {};
    for (const [id, found] of Object.entries(state.found)) {
      details[id] =
        found === "missing"
          ? { state: found, resolvedPath: null, via: null }
          : { state: found, resolvedPath: `/Users/me/.local/bin/${id}`, via: "which" };
    }
    const previous = state.published;
    const changed =
      JSON.stringify([previous?.availability, previous?.details]) !==
      JSON.stringify([availability, details]);
    const snapshot: CliAvailabilitySnapshot = {
      availability,
      details,
      checkedAt: Date.now(),
      revision: ++state.revision,
      hostRunId: "host-1",
    };
    state.published = snapshot;
    if (changed) {
      for (const listener of state.listeners) {
        if (state.holdPushes) state.heldPushes.push(() => listener(snapshot));
        else listener(snapshot);
      }
    }
    return snapshot;
  };
  return { state, check };
});

vi.mock("@/clients", () => ({
  cliAvailabilityClient: {
    snapshot: async (mode: "read" | "refresh") =>
      mode === "refresh" ? host.check() : (host.state.published ?? (await host.check())),
    onChanged: (listener: (snapshot: CliAvailabilitySnapshot) => void) => {
      host.state.listeners.add(listener);
      return () => host.state.listeners.delete(listener);
    },
    onCopiesChanged: () => () => {},
  },
}));
vi.mock("@/hooks/useElectron", () => ({ isElectronAvailable: () => true }));
vi.mock("@/config/agents", () => ({ getAgentIds: () => ["grok", "cursor"] }));
vi.mock("@/store/hostResyncSignal", () => ({ onHostResync: () => () => {} }));

const REGISTRY = { grok: { name: "Grok" }, cursor: { name: "Cursor Agent" } };

/** A project view: its own store, kept in step with the host the way the app does. */
async function openView() {
  vi.resetModules();
  const { useCliAvailabilityStore } = await import("../cliAvailabilityStore");
  const { initAgentCliChoiceSync } = await import("@/services/agentCliChoiceSync");
  const dispose = initAgentCliChoiceSync();
  await useCliAvailabilityStore.getState().initialize();
  const listing = (recheck?: Parameters<typeof buildAvailableAgentListing>[0]["recheck"]) => {
    const state = useCliAvailabilityStore.getState();
    return buildAvailableAgentListing({
      registry: REGISTRY,
      userRegistry: {},
      pins: {},
      availability: state.availability,
      checkedAt: state.checkedAt,
      details: state.details,
      recheck,
    });
  };
  const grok = (recheck?: Parameters<typeof listing>[0]) =>
    listing(recheck).agents.find((agent) => agent.id === "grok");
  return { store: useCliAvailabilityStore, dispose, listing, grok };
}

describe("CLI availability across two project views on one host (#18466)", () => {
  const disposers: Array<() => void> = [];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000);
    vi.stubGlobal("window", { electron: { cliAvailability: { onChanged: () => {} } } });
    host.state.found = { grok: "missing", cursor: "missing" };
    host.state.published = null;
    host.state.revision = 0;
    host.state.holdPushes = false;
    host.state.heldPushes = [];
    host.state.listeners.clear();
    host.state.checks = 0;
    host.state.failNext = false;
  });

  afterEach(() => {
    for (const dispose of disposers.splice(0)) dispose();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  async function openTwoViews() {
    const a = await openView();
    const b = await openView();
    disposers.push(a.dispose, b.dispose);
    return { a, b };
  }

  it("brings a view nobody focuses into agreement with another view's check", async () => {
    const { a, b } = await openTwoViews();
    expect(b.grok()).toMatchObject({ installed: false, launchable: false });
    const checkedBefore = b.listing().checkedAt;

    host.state.found.grok = "unauthenticated";
    vi.setSystemTime(5_000);
    await a.store.getState().refresh(true);
    const checks = host.state.checks;

    expect(a.grok()).toMatchObject({ availability: "unauthenticated", installed: true });
    expect(b.grok()).toMatchObject({
      availability: "unauthenticated",
      installed: true,
      launchable: true,
    });
    expect(b.listing()).toMatchObject({ availabilityComplete: true, checkedAt: 5_000 });
    expect(checkedBefore).toBe(1_000);
    // B took A's check rather than probing again.
    expect(host.state.checks).toBe(checks);
  });

  it("reports the new installation once a recheck finishes in the other view", async () => {
    const { b } = await openTwoViews();
    // Installed while nothing checked.
    host.state.found.grok = "unauthenticated";
    vi.setSystemTime(9_000);
    const checks = host.state.checks;

    const recheck = await runAvailabilityRecheck(() => b.store.getState().recheck());

    expect(host.state.checks).toBe(checks + 1);
    expect(recheck).toEqual({ status: "done" });
    expect(b.listing(recheck)).toMatchObject({ checkedAt: 9_000 });
    expect(b.listing(recheck)).not.toHaveProperty("recheckError");
    expect(b.grok()).toMatchObject({ installed: true, launchable: true });
  });

  // A push sent before an answer can reach a remote view after it.
  it("keeps both views on the newest check whatever order pushes and answers land in", async () => {
    const { a, b } = await openTwoViews();
    host.state.holdPushes = true;
    host.state.found.grok = "unauthenticated";
    vi.setSystemTime(5_000);
    await a.store.getState().refresh(true);
    host.state.found.grok = "ready";
    vi.setSystemTime(9_000);

    await b.store.getState().recheck();
    expect(b.grok()).toMatchObject({ availability: "ready" });
    // A's check reaches both views only now, after B already took the newer one.
    const [olderToA, olderToB, ...newer] = host.state.heldPushes.splice(0);
    olderToA!();
    olderToB!();
    expect(b.grok()).toMatchObject({ availability: "ready" });
    expect(b.listing()).toMatchObject({ checkedAt: 9_000 });
    for (const deliver of newer) deliver();

    for (const view of [a, b]) {
      expect(view.grok()).toMatchObject({ availability: "ready", installed: true });
      expect(view.listing()).toMatchObject({ availabilityComplete: true, checkedAt: 9_000 });
    }
  });

  it("keeps the earlier result and its time when the recheck fails", async () => {
    const { b } = await openTwoViews();
    host.state.found.grok = "unauthenticated";
    host.state.failNext = true;
    vi.setSystemTime(9_000);

    const recheck = await runAvailabilityRecheck(() => b.store.getState().recheck());

    expect(b.listing(recheck)).toMatchObject({
      recheckError: "The link to the host dropped",
      checkedAt: 1_000,
    });
    expect(b.grok()).toMatchObject({ availability: "missing", installed: false });
  });
});
