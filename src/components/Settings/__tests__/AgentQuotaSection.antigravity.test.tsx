// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { AgentUsageReadout, AgentUsageSnapshot } from "@shared/types/ipc/agentUsage";
import type { AntigravityQuota } from "@shared/types/ipc/agentQuota";

const { clock, dispatch } = vi.hoisted(() => ({ clock: { now: 0 }, dispatch: vi.fn() }));
vi.mock("@/hooks/useGlobalMinuteTicker", () => ({ useGlobalMinuteClock: () => clock.now }));
vi.mock("@/services/ActionService", () => ({ actionService: { dispatch } }));
vi.mock("@/lib/viewCacheState", () => ({
  isProjectViewObservable: () => true,
  subscribeProjectViewObservability: () => () => {},
}));

import { AgentQuotaSection } from "../AgentQuotaSection";
import { SidebarAgentUsage } from "@/components/Layout/SidebarAgentUsage";
import { setAgentUsageExpanded } from "@/components/Layout/agentUsageExpanded";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useAgentUsageTrackingStore } from "@/store/agentUsageTrackingStore";

// The sidebar moves its clock on at a reset by the wall clock, so readings sit around now.
const NOW = Date.now();
/** A reset this close, and a wait well past it but far short of the minute clock. */
const RESET_IN_MS = 200;
const PAST_RESET_MS = 300;

const OK: AntigravityQuota = {
  status: "ok",
  groups: [
    {
      name: "Gemini Models",
      windows: [
        { window: "weekly", usedPercent: 67.4, resetsAt: NOW + 2 * 86_400_000 },
        { window: "5h", usedPercent: 23.2, resetsAt: NOW + 2 * 3_600_000 },
      ],
    },
    {
      name: "Claude and GPT models",
      windows: [
        { window: "weekly", usedPercent: 0, resetsAt: null },
        { window: "5h", usedPercent: 0, resetsAt: null },
      ],
    },
  ],
};

function antigravity(quota: AntigravityQuota, hostId = "local"): AgentUsageReadout {
  return {
    hostId,
    hostName: hostId === "local" ? null : hostId,
    reading: {
      agentId: "antigravity",
      accountNames: [],
      isDefault: true,
      resetsAt: null,
      observedAt: NOW - 60_000,
      quota,
    },
  };
}

const setFollowing =
  vi.fn<(payload: { following: boolean }) => Promise<AgentUsageSnapshot | null>>();

function installBridge(readouts: AgentUsageReadout[]) {
  setFollowing.mockImplementation(async ({ following }) =>
    following ? { readouts, revision: 1 } : null
  );
  Object.defineProperty(window, "electron", {
    configurable: true,
    writable: true,
    value: { agentUsage: { setFollowing, onChanged: () => () => {} } },
  });
}

/** Each sidebar row as its group name and its figure. */
function sidebarRows(container: HTMLElement) {
  return [...container.querySelectorAll<HTMLElement>("[data-sidebar-agent-usage-row]")].map(
    (row) => [
      row.querySelector("[data-sidebar-agent-usage-label]")?.textContent ?? null,
      row.querySelector("[data-sidebar-agent-usage-figure]")?.textContent ?? row.textContent,
    ]
  );
}

function meters() {
  return [...document.querySelectorAll('[role="meter"]')].map((meter) => [
    meter.getAttribute("aria-label"),
    meter.getAttribute("aria-valuenow"),
  ]);
}

async function renderSettings(isActive = true) {
  const rendered = render(<AgentQuotaSection agentId="antigravity" isActive={isActive} />);
  await act(async () => {});
  return rendered;
}

describe("Antigravity quota (#18414)", () => {
  beforeEach(() => {
    clock.now = NOW;
    setFollowing.mockReset();
    dispatch.mockReset();
    setAgentUsageExpanded(true);
    useAgentUsageTrackingStore.setState({ enabled: true });
  });

  afterEach(() => {
    cleanup();
    Reflect.deleteProperty(window, "electron");
    Reflect.deleteProperty(window, "__DAINTREE_HOST_ID__");
  });

  it("shows each model group's windows apart in Settings, with no reset where agy sent none", async () => {
    installBridge([antigravity(OK)]);
    await renderSettings();
    expect(meters()).toEqual([
      ["Gemini Models weekly limit used", "67"],
      ["Gemini Models 5-hour limit used", "23"],
      ["Claude and GPT models weekly limit used", "0"],
      ["Claude and GPT models 5-hour limit used", "0"],
    ]);
    expect(screen.getAllByText("Reset time not reported")).toHaveLength(2);
    expect(screen.getByText("Current reading")).toBeTruthy();
    expect(screen.getByText("Gemini Models")).toBeTruthy();
    expect(screen.getByText("Claude and GPT models")).toBeTruthy();
  });

  it("says why there's no quota instead of showing a figure", async () => {
    installBridge([antigravity({ status: "unavailable", reason: "read-failed" })]);
    await renderSettings();
    expect(screen.getByText("Quota unavailable")).toBeTruthy();
    expect(document.body.textContent).toContain("signed in with an API key");
    expect(meters()).toEqual([]);
    cleanup();
    installBridge([antigravity({ status: "unavailable", reason: "timeout" })]);
    await renderSettings();
    expect(document.body.textContent).toContain("didn't answer in time");
    expect(document.body.textContent).not.toContain("API key");
  });

  it("shows a host view its host's reading, never this machine's", async () => {
    Object.defineProperty(window, "__DAINTREE_HOST_ID__", {
      configurable: true,
      value: { id: "studio" },
    });
    installBridge([
      antigravity({ status: "unavailable", reason: "timeout" }),
      antigravity({ status: "unavailable", reason: "no-groups" }, "vps"),
      antigravity(OK, "studio"),
    ]);
    await renderSettings();
    expect(meters()).toHaveLength(4);
    expect(screen.queryByText("Quota unavailable")).toBeNull();
  });

  it("asks for nothing while tracking is off, not yet known, or Settings is on another page", async () => {
    installBridge([antigravity(OK)]);
    useAgentUsageTrackingStore.setState({ enabled: null });
    await renderSettings();
    expect(screen.getByText("Checking…")).toBeTruthy();
    cleanup();
    useAgentUsageTrackingStore.setState({ enabled: false });
    await renderSettings();
    expect(screen.getByText("Usage tracking is off")).toBeTruthy();
    cleanup();
    useAgentUsageTrackingStore.setState({ enabled: true });
    await renderSettings(false);
    expect(setFollowing).not.toHaveBeenCalled();
  });

  it("keeps the sidebar following when Settings closes, and lets go once both have", async () => {
    installBridge([antigravity(OK)]);
    const sidebar = render(
      <TooltipProvider>
        <SidebarAgentUsage />
      </TooltipProvider>
    );
    const settings = await renderSettings();
    settings.unmount();
    await act(async () => {});
    expect(setFollowing.mock.calls.map(([payload]) => payload.following)).toEqual([true]);
    sidebar.unmount();
    await act(async () => {});
    expect(setFollowing.mock.calls.map(([payload]) => payload.following)).toEqual([true, false]);
  });

  it("follows afresh when tracking goes off and on again before Settings lets go", async () => {
    installBridge([antigravity(OK)]);
    useAgentUsageTrackingStore.setState({ enabled: true, revision: 1 });
    await renderSettings();
    expect(meters()).toHaveLength(4);
    // Main dropped this view's follow at the off; both changes land in one batch.
    act(() => {
      useAgentUsageTrackingStore.setState({ enabled: false, revision: 2 });
      useAgentUsageTrackingStore.setState({ enabled: true, revision: 3 });
    });
    await act(async () => {});
    expect(setFollowing.mock.calls.map(([payload]) => payload.following)).toEqual([
      true,
      false,
      true,
    ]);
    expect(meters()).toHaveLength(4);
  });

  it("gives the sidebar a row per model group, and opens Antigravity's quota from one", async () => {
    installBridge([antigravity(OK)]);
    const { container } = render(
      <TooltipProvider>
        <SidebarAgentUsage />
      </TooltipProvider>
    );
    await act(async () => {});
    const rows = [...container.querySelectorAll<HTMLElement>("[data-sidebar-agent-usage-row]")];
    expect(sidebarRows(container)).toEqual([
      ["Gemini Models", expect.stringMatching(/^67% · resets /)],
      ["Claude and GPT models", "0%"],
    ]);
    expect(rows[0]!.getAttribute("aria-label")).toMatch(
      /Weekly limit 67% used · resets .*5-hour limit 23% used · resets /
    );
    fireEvent.click(rows[1]!);
    expect(dispatch.mock.calls).toEqual([
      [
        "app.settings.openTab",
        { tab: "agents", subtab: "antigravity", sectionId: "agents-account-quota" },
        { source: "user" },
      ],
    ]);
  });

  it("clears every model group's row at once, saying so, while Settings keeps the meters (#18425)", async () => {
    const clearSidebarReading = vi.fn(async () => {});
    let seed: AgentUsageSnapshot = { readouts: [antigravity(OK)], revision: 1 };
    setFollowing.mockImplementation(async ({ following }) => (following ? seed : null));
    let push: ((snapshot: AgentUsageSnapshot) => void) | null = null;
    Object.defineProperty(window, "electron", {
      configurable: true,
      writable: true,
      value: {
        agentUsage: {
          setFollowing,
          clearSidebarReading,
          onChanged: (callback: (snapshot: AgentUsageSnapshot) => void) => {
            push = callback;
            return () => (push = null);
          },
        },
      },
    });
    const { container } = render(
      <TooltipProvider>
        <SidebarAgentUsage />
        <AgentQuotaSection agentId="antigravity" isActive />
      </TooltipProvider>
    );
    await act(async () => {});
    const rows = [...container.querySelectorAll<HTMLElement>("[data-sidebar-agent-usage-row]")];
    expect(rows).toHaveLength(2);
    await act(async () => {
      fireEvent.contextMenu(rows[1]!, { clientX: 10, clientY: 10 });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Clear all Antigravity readings" }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(clearSidebarReading).toHaveBeenCalledWith({ hostId: "local", agentId: "antigravity" });
    // Main's answer, with a figure Settings hasn't shown yet: it reads every reading, the sidebar its own.
    const later = structuredClone(OK);
    if (later.status === "ok") later.groups[0]!.windows[0]!.usedPercent = 91;
    seed = { readouts: [antigravity(later)], sidebarReadouts: [], revision: 2 };
    await act(async () => push?.(seed));
    expect(container.querySelector("[data-sidebar-agent-usage]")).toBeNull();
    expect(meters().map(([, value]) => value)).toContain("91");
  });

  it("says in the sidebar that the quota couldn't be read, and drops a window once it resets", async () => {
    installBridge([antigravity({ status: "unavailable", reason: "cli-missing" })]);
    const first = render(
      <TooltipProvider>
        <SidebarAgentUsage />
      </TooltipProvider>
    );
    await act(async () => {});
    expect(sidebarRows(first.container)).toEqual([[null, "Quota unavailable"]]);
    first.unmount();

    clock.now = NOW + 3 * 3_600_000;
    installBridge([antigravity(OK)]);
    const { container } = render(
      <TooltipProvider>
        <SidebarAgentUsage />
      </TooltipProvider>
    );
    await act(async () => {});
    const row = container.querySelector<HTMLElement>("[data-sidebar-agent-usage-row]")!;
    expect(row.getAttribute("aria-label")).not.toContain("5-hour limit 23%");
    // Three hours on, the reading missed its read and says so.
    expect(sidebarRows(container)[0]).toEqual([
      "Gemini Models",
      expect.stringMatching(/^67% · stale · resets /),
    ]);
  });

  it("warns once a window crosses the threshold, and lets the warning go as that window resets", async () => {
    const resetsAt = Date.now() + RESET_IN_MS;
    installBridge([
      antigravity({
        status: "ok",
        groups: [
          {
            name: "Gemini Models",
            windows: [
              { window: "5h", usedPercent: 92, resetsAt },
              { window: "weekly", usedPercent: 40, resetsAt: NOW + 86_400_000 },
            ],
          },
        ],
      }),
    ]);
    const { container } = render(
      <TooltipProvider>
        <SidebarAgentUsage />
      </TooltipProvider>
    );
    await act(async () => {});
    const row = () => container.querySelector<HTMLElement>("[data-sidebar-agent-usage-row]")!;
    expect(row().hasAttribute("data-attention")).toBe(true);
    expect(sidebarRows(container)[0]![1]).toMatch(/^92% · resets /);
    // The row's own clock moves on at the reset, with no new reading pushed.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, PAST_RESET_MS));
    });
    expect(row().hasAttribute("data-attention")).toBe(false);
    expect(sidebarRows(container)[0]![1]).toMatch(/^40% · resets /);
  });
});
