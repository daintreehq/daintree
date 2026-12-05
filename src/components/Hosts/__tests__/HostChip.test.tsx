// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { HostConnectionState, HostListEntry } from "@shared/types/remoteHosts";
import type { RemoteHostsEvent } from "@shared/types/ipc/remoteHosts";

const { supported, dispatch, has, mac } = vi.hoisted(() => ({
  supported: { value: true },
  dispatch: vi.fn(() => Promise.resolve({ ok: true, result: undefined })),
  has: vi.fn(() => false),
  mac: { value: true },
}));

vi.mock("react-dom", async () => {
  const actual = await vi.importActual<typeof import("react-dom")>("react-dom");
  return { ...actual, createPortal: (children: React.ReactNode) => children };
});
// How this machine reaches hosts: ssh, or (a Windows Shell) WSL distros.
const connectionKind = vi.hoisted(() => ({ value: "ssh" as "ssh" | "wsl" }));
vi.mock("@/lib/remoteHosts", () => ({
  isRemoteShellSupported: () => supported.value,
  isRemoteHostSupported: () => supported.value,
  isEitherRemoteRoleSupported: () => supported.value,
  remoteConnectionKind: () => connectionKind.value,
}));
vi.mock("@/lib/platform", async () => {
  const actual = await vi.importActual<typeof import("@/lib/platform")>("@/lib/platform");
  return {
    ...actual,
    isMac: () => mac.value,
    isWindows: () => false,
    isLinux: () => !mac.value,
  };
});
vi.mock("@/services/ActionService", () => ({ actionService: { dispatch, has } }));
vi.mock("@/utils/logger", () => ({
  logError: vi.fn(),
  logDebug: vi.fn(),
  logInfo: vi.fn(),
  logWarn: vi.fn(),
}));

import { TooltipProvider } from "@/components/ui/tooltip";
import { HostChip } from "../HostChip";
import { _resetHostListForTesting } from "../hostList";
import { takePendingHostUpdate } from "@/components/Settings/Hosts/hostUpdateRequests";
import { useHostConnectionStore } from "@/store/hostConnectionStore";
import { useProjectStore } from "@/store/projectStore";
import type { Project } from "@shared/types";
import { _resetDriveLeaseBannerForTesting } from "@/components/Recovery/driveLeaseState";

const HANDSHAKE = {
  version: "1.0.0",
  commit: "abc",
  protocolVersion: 1,
  platform: "linux",
  arch: "x64",
} as const;

function host(id: string, name: string, extra: Partial<HostListEntry> = {}): HostListEntry {
  return {
    descriptor: {
      id,
      name,
      connection: { kind: "ssh", target: `greg@${name}` },
      platform: "linux",
      arch: "x64",
      lastHandshake: null,
      lastSeenAt: null,
      addedAt: 1,
      notificationsEnabled: false,
      assistantControlEnabled: false,
    },
    connection: { status: "connected", rttMs: 1, handshake: HANDSHAKE },
    summary: null,
    ...extra,
  };
}

let emit: ((event: RemoteHostsEvent) => void) | null = null;
/** Everything listening: the host list, and each reconnect waiting for its host to answer. */
const listeners = new Set<(event: RemoteHostsEvent) => void>();
const list = vi.fn<() => Promise<HostListEntry[]>>();
const switchWindowHost = vi.fn(() => Promise.resolve());
const connect = vi.fn<(payload: { hostId: string }) => Promise<HostConnectionState>>();

beforeEach(() => {
  cleanup();
  _resetHostListForTesting();
  _resetDriveLeaseBannerForTesting();
  useHostConnectionStore.getState().reset();
  supported.value = true;
  connectionKind.value = "ssh";
  mac.value = true;
  dispatch.mockClear();
  has.mockReturnValue(false);
  switchWindowHost.mockClear();
  list.mockReset();
  connect.mockReset();
  connect.mockResolvedValue({ status: "connecting", attempt: 1 });
  listeners.clear();
  emit = null;
  Object.defineProperty(window, "electron", {
    configurable: true,
    writable: true,
    value: {
      remoteHosts: {
        list,
        switchWindowHost,
        connect,
        onEvent: (cb: (event: RemoteHostsEvent) => void) => {
          listeners.add(cb);
          emit = (event) => [...listeners].forEach((listener) => listener(event));
          return () => {
            listeners.delete(cb);
            if (listeners.size === 0) emit = null;
          };
        },
      },
      update: { checkForUpdates: vi.fn(() => Promise.resolve()) },
    },
  });
});

/** The Settings tabs asked to open, in order: Update <host> opens Settings → Hosts. */
let openedSettingsTabs: string[] = [];
const recordSettingsTab = (event: Event) => {
  openedSettingsTabs.push((event as CustomEvent<{ tab: string }>).detail.tab);
};

beforeEach(() => {
  openedSettingsTabs = [];
  window.addEventListener("daintree:open-settings-tab", recordSettingsTab);
});

afterEach(() => {
  window.removeEventListener("daintree:open-settings-tab", recordSettingsTab);
  cleanup();
});

async function renderWithHosts(hosts: HostListEntry[]) {
  list.mockResolvedValue(hosts);
  const utils = render(
    <TooltipProvider>
      <HostChip />
    </TooltipProvider>
  );
  await act(async () => {
    await Promise.resolve();
  });
  return utils;
}

async function openMenu() {
  fireEvent.keyDown(screen.getByTestId("host-chip"), { key: "Enter" });
  return screen.findByRole("menu");
}

describe("HostChip", () => {
  it("stays hidden until a host other than this machine exists", async () => {
    const { container } = await renderWithHosts([]);
    expect(container.querySelector("[data-testid='host-chip']")).toBeNull();

    act(() => emit?.({ type: "hosts-changed", hosts: [host("h1", "studio-01")] }));
    expect(container.querySelector("[data-testid='host-chip']")).not.toBeNull();
  });

  it("rereads the list when an event names a host it doesn't have yet", async () => {
    const { container } = await renderWithHosts([]);
    list.mockResolvedValue([host("h1", "studio-01")]);
    await act(async () => {
      emit?.({
        type: "connection-changed",
        hostId: "h1",
        connection: { status: "connecting", attempt: 1 },
      });
      await Promise.resolve();
    });
    expect(list).toHaveBeenCalledTimes(2);
    expect(container.querySelector("[data-testid='host-chip']")).not.toBeNull();
  });

  it("never appears where Remote Hosts isn't supported, and makes no host calls", async () => {
    supported.value = false;
    const { container } = await renderWithHosts([host("h1", "studio-01")]);
    expect(container.querySelector("[data-testid='host-chip']")).toBeNull();
    expect(list).not.toHaveBeenCalled();
  });

  it("names this machine in words in a local window, with no accent and no remote tint", async () => {
    const { container } = await renderWithHosts([host("h1", "studio-01")]);
    const chip = container.querySelector<HTMLElement>("[data-testid='host-chip']")!;
    expect(chip.textContent).toBe("This Mac");
    expect(chip.getAttribute("aria-label")).toBe("Working on This Mac");
    expect(chip.getAttribute("data-host-location")).toBe("local");
    expect(chip.className).not.toMatch(/status-info/);
    expect(chip.getAttribute("data-host-status")).toBe("local");
    expect(chip.className).not.toMatch(/accent/);
    for (const el of chip.querySelectorAll("*")) {
      expect(el.getAttribute("class") ?? "").not.toMatch(/accent/);
    }
  });

  it("shows the remote host's link state in a remote window", async () => {
    window.__DAINTREE_HOST_ID__ = { id: "h1" };
    try {
      useHostConnectionStore.setState({
        hostId: "h1",
        hostName: "studio-01",
        connection: { status: "unreachable", lastSeenAt: 1, detail: null },
      });
      const { container } = await renderWithHosts([host("h1", "studio-01")]);
      const chip = container.querySelector<HTMLElement>("[data-testid='host-chip']")!;
      expect(chip.textContent).toContain("studio-01");
      expect(chip.textContent).toContain("unreachable");
      expect(chip.getAttribute("aria-label")).toBe("Working on SSH · studio-01, unreachable");
      // A different place reads as one, never as a status fill or an accent,
      // in every remote state.
      expect(chip.getAttribute("data-host-location")).toBe("remote");
      expect(chip.className).not.toMatch(/status-/);
      expect(chip.className).not.toMatch(/accent/);
    } finally {
      delete (window as { __DAINTREE_HOST_ID__?: unknown }).__DAINTREE_HOST_ID__;
    }
  });

  it.each([
    [
      { kind: "wsl-distro-missing", distro: "Ubuntu-24.04" },
      "Working on WSL · Ubuntu, distro not found",
    ],
    [
      { kind: "unusable", message: "WSL isn't available on this PC" },
      "Working on WSL · Ubuntu, unavailable",
    ],
  ] as const)(
    "marks a parked WSL link as trouble without a word about ssh",
    async (blocker, label) => {
      const shown = label.slice(label.lastIndexOf(", ") + 2);
      connectionKind.value = "wsl";
      mac.value = false;
      window.__DAINTREE_HOST_ID__ = { id: "h1" };
      try {
        useHostConnectionStore.setState({
          hostId: "h1",
          hostName: "Ubuntu",
          connection: {
            status: "unreachable",
            lastSeenAt: 1,
            detail: null,
            stoppedRetrying: true,
            blocker,
          },
        });
        const { container } = await renderWithHosts([host("h1", "Ubuntu")]);
        const chip = container.querySelector<HTMLElement>("[data-testid='host-chip']")!;
        expect(chip.getAttribute("aria-label")).toBe(label);
        expect(container.querySelector("[data-link-trouble]")?.textContent).toBe(shown);
        expect(container.querySelector("[data-link-trouble] svg")).not.toBeNull();
        expect(chip.textContent?.toLowerCase()).not.toContain("log in");
      } finally {
        delete (window as { __DAINTREE_HOST_ID__?: unknown }).__DAINTREE_HOST_ID__;
      }
    }
  );

  it("says a Windows Shell's remote window is in a WSL distro", async () => {
    connectionKind.value = "wsl";
    mac.value = false;
    window.__DAINTREE_HOST_ID__ = { id: "h1" };
    try {
      useHostConnectionStore.setState({
        hostId: "h1",
        hostName: "Ubuntu",
        connection: { status: "unreachable", lastSeenAt: 1, detail: null },
      });
      const { container } = await renderWithHosts([host("h1", "Ubuntu")]);
      const chip = container.querySelector<HTMLElement>("[data-testid='host-chip']")!;
      expect(chip.getAttribute("aria-label")).toBe("Working on WSL · Ubuntu, unreachable");
      expect(chip.textContent).not.toContain("SSH");
    } finally {
      delete (window as { __DAINTREE_HOST_ID__?: unknown }).__DAINTREE_HOST_ID__;
    }
  });

  it("lists this machine first, then hosts alphabetically, with Add host", async () => {
    await renderWithHosts([host("h2", "studio-02"), host("h1", "build-linux")]);
    const menu = await openMenu();
    const rows = [...menu.querySelectorAll("[data-host-id]")].map((el) =>
      el.getAttribute("data-host-id")
    );
    expect(rows).toEqual(["local", "h1", "h2"]);
    expect(menu.textContent).toContain("Add host…");
    expect(menu.textContent).not.toContain("Hosts overview…");
  });

  it("offers the hosts overview once something registers it", async () => {
    has.mockReturnValue(true);
    await renderWithHosts([host("h1", "studio-01")]);
    const menu = await openMenu();
    expect(menu.textContent).toContain("Hosts overview…");
  });

  it("only goes to a host on a plain click, even with a project open; Cmd-click opens a new window", async () => {
    const previous = useProjectStore.getState().currentProject;
    useProjectStore.setState({ currentProject: { id: "proj-1" } as Project });
    try {
      await renderWithHosts([host("h1", "studio-01")]);
      let menu = await openMenu();
      fireEvent.click(menu.querySelector("[data-host-id='h1']")!);
      await waitFor(() =>
        expect(switchWindowHost).toHaveBeenCalledWith({ hostId: "h1", newWindow: false })
      );
      expect(dispatch).not.toHaveBeenCalledWith(
        "project.openOnHost",
        expect.anything(),
        expect.anything()
      );

      menu = await openMenu();
      fireEvent.click(menu.querySelector("[data-host-id='h1']")!, { metaKey: true });
      await waitFor(() =>
        expect(switchWindowHost).toHaveBeenCalledWith({ hostId: "h1", newWindow: true })
      );
    } finally {
      useProjectStore.setState({ currentProject: previous });
    }
  });

  it('brings the branch along only from "Continue this branch on…"', async () => {
    const previous = useProjectStore.getState().currentProject;
    useProjectStore.setState({ currentProject: { id: "proj-1" } as Project });
    try {
      await renderWithHosts([host("h1", "studio-01")]);
      const menu = await openMenu();
      const continueOn = within(menu).getByText("Continue this branch on…");
      fireEvent.keyDown(continueOn, { key: "ArrowRight" });
      fireEvent.click(await screen.findByTitle("studio-01"));
      await waitFor(() =>
        expect(dispatch).toHaveBeenCalledWith(
          "project.openOnHost",
          { hostId: "h1", projectId: "proj-1" },
          { source: "user" }
        )
      );
    } finally {
      useProjectStore.setState({ currentProject: previous });
    }
  });

  it("keeps a long submenu name on one line, clipped beside its state", async () => {
    const longName = "build-runner-eu-west-07.ci.internal";
    await renderWithHosts([host("h1", longName)]);
    const menu = await openMenu();
    fireEvent.keyDown(within(menu).getByText("Open in new window"), { key: "ArrowRight" });
    const name = await screen.findByTitle(longName);
    const item = name.closest("[data-new-window-host-id]")!;
    expect(item).not.toBeNull();
    expect(item.querySelector(".flex-wrap")).toBeNull();
    expect(item.querySelector(".break-words")).toBeNull();
    expect(name.textContent).toBe(longName);
    expect(name.querySelector(".truncate")).not.toBeNull();
  });

  it("uses Ctrl-click for a new window off macOS", async () => {
    mac.value = false;
    await renderWithHosts([host("h1", "studio-01")]);
    const menu = await openMenu();
    fireEvent.click(menu.querySelector("[data-host-id='h1']")!, { ctrlKey: true });
    await waitFor(() =>
      expect(switchWindowHost).toHaveBeenCalledWith({ hostId: "h1", newWindow: true })
    );
  });

  it("does nothing when the current host is picked again", async () => {
    await renderWithHosts([host("h1", "studio-01")]);
    const menu = await openMenu();
    fireEvent.click(menu.querySelector("[data-host-id='local']")!);
    expect(switchWindowHost).not.toHaveBeenCalled();
  });

  it("leaves a different build it connected to anyway to the host's details", async () => {
    window.__DAINTREE_HOST_ID__ = { id: "h1" };
    try {
      useHostConnectionStore.setState({
        hostId: "h1",
        hostName: "studio-01",
        connection: {
          status: "connected",
          rttMs: 4,
          handshake: { ...HANDSHAKE, version: "1.3.0" },
          buildMismatch: { kind: "version", local: "1.4.0", remote: "1.3.0" },
        },
      });
      const { container } = await renderWithHosts([host("h1", "studio-01")]);
      const chip = container.querySelector<HTMLElement>("[data-testid='host-chip']")!;
      expect(chip.getAttribute("data-host-status")).toBe("build-differs");
      expect(chip.textContent).not.toContain("different build");
      const menu = await openMenu();
      expect(menu.textContent).not.toContain("Update studio-01");
    } finally {
      delete (window as { __DAINTREE_HOST_ID__?: unknown }).__DAINTREE_HOST_ID__;
    }
  });

  it("routes Update <host> to that host's own update flow", async () => {
    window.__DAINTREE_HOST_ID__ = { id: "h1" };
    try {
      useHostConnectionStore.setState({
        hostId: "h1",
        hostName: "studio-01",
        connection: {
          status: "version-mismatch",
          mismatch: { kind: "version", local: "1.4.0", remote: "1.3.0" },
          remote: { ...HANDSHAKE, version: "1.3.0" },
        },
      });
      await renderWithHosts([host("h1", "studio-01")]);
      await openMenu();
      fireEvent.click(screen.getByText("Update studio-01"));
      expect(takePendingHostUpdate()).toBe("h1");
      expect(openedSettingsTabs).toEqual(["hosts"]);
    } finally {
      delete (window as { __DAINTREE_HOST_ID__?: unknown }).__DAINTREE_HOST_ID__;
    }
  });

  it("offers the update of a host a switch was refused for, from a window still on this machine", async () => {
    const behind = host("h1", "studio-01", {
      connection: {
        status: "version-mismatch",
        mismatch: { kind: "version", local: "1.4.0", remote: "1.3.0" },
        remote: { ...HANDSHAKE, version: "1.3.0" },
      },
    });
    await renderWithHosts([behind, host("h2", "studio-02")]);
    const menu = await openMenu();
    expect(menu.textContent).toContain("Update studio-01");
    expect(menu.textContent).not.toContain("Update studio-02");
    fireEvent.click(screen.getByText("Update studio-01"));
    expect(takePendingHostUpdate()).toBe("h1");
    expect(openedSettingsTabs).toEqual(["hosts"]);
  });

  it("offers to update this machine once, however many hosts are ahead of it", async () => {
    const ahead = (id: string, name: string) =>
      host(id, name, {
        connection: {
          status: "version-mismatch",
          mismatch: { kind: "version", local: "1.3.0", remote: "1.4.0" },
          remote: { ...HANDSHAKE, version: "1.4.0" },
        },
      });
    await renderWithHosts([ahead("h1", "studio-01"), ahead("h2", "studio-02")]);
    const menu = await openMenu();
    expect(menu.textContent?.match(/Update this machine/g)).toHaveLength(1);
    fireEvent.click(screen.getByText("Update this machine"));
    expect(window.electron.update.checkForUpdates).toHaveBeenCalled();
  });
});

describe("HostChip reconnecting hosts in place (#18313)", () => {
  const down = (id: string, name: string, connection: HostConnectionState) =>
    host(id, name, { connection });
  const unreachable: HostConnectionState = { status: "unreachable", lastSeenAt: 1, detail: null };
  const linkChanged = (hostId: string, connection: HostConnectionState) =>
    act(() => emit?.({ type: "connection-changed", hostId, connection }));
  /** A new list from main, which moves rows without the link itself reporting anything. */
  const listChanged = (hosts: HostListEntry[]) =>
    act(() => emit?.({ type: "hosts-changed", hosts }));
  const row = (menu: HTMLElement, hostId: string) =>
    menu.querySelector<HTMLElement>(`[data-host-id='${hostId}']`)!;
  const reconnectItem = (hostId: string) =>
    document.querySelector<HTMLElement>(`[data-reconnect-host-id='${hostId}']`);
  /** A connect whose answer the test gives later. */
  function deferredConnect() {
    let fail: (error: Error) => void = () => {};
    const promise = new Promise<HostConnectionState>((_resolve, reject) => {
      fail = reject;
    });
    return { promise, fail: (error = new Error("ipc gone")) => fail(error) };
  }
  async function openReconnectSubmenu(menu: HTMLElement, hostId: string) {
    fireEvent.keyDown(within(menu).getByTestId("host-chip-reconnect-one"), { key: "ArrowRight" });
    return waitFor(() => {
      const found = reconnectItem(hostId);
      expect(found).not.toBeNull();
      return found!;
    });
  }

  it("offers nothing to reconnect while every host is connected or dialling", async () => {
    await renderWithHosts([
      host("h1", "studio-01"),
      down("h2", "studio-02", { status: "connecting", attempt: 1 }),
      down("h3", "studio-03", { status: "connecting", attempt: 3 }),
    ]);
    const menu = await openMenu();
    expect(menu.textContent).not.toMatch(/Reconnect/);
  });

  it("leaves a cloud machine alone until its machine is reported running", async () => {
    const box = down("h2", "cloud-box", { status: "disconnected" });
    box.descriptor.connection = { kind: "cloud", bindingId: "cb_abcdefgh" };
    await renderWithHosts([down("h1", "studio-01", unreachable), box]);
    const menu = await openMenu();
    const all = within(menu).getByTestId("host-chip-reconnect-all");
    expect(all.textContent).toBe("Reconnect studio-01");
    fireEvent.click(all);
    expect(connect.mock.calls).toEqual([[{ hostId: "h1", reconnect: true }]]);
  });

  it("names the one host it would reconnect", async () => {
    await renderWithHosts([host("h1", "studio-01"), down("h2", "studio-02", unreachable)]);
    const menu = await openMenu();
    const all = within(menu).getByTestId("host-chip-reconnect-all");
    expect(all.textContent).toBe("Reconnect studio-02");
    // One host needs no list of one.
    expect(within(menu).queryByTestId("host-chip-reconnect-one")).toBeNull();
    fireEvent.click(all);
    expect(connect.mock.calls).toEqual([[{ hostId: "h2", reconnect: true }]]);
  });

  it("reconnects the window's own host in place when its link is down", async () => {
    window.__DAINTREE_HOST_ID__ = { id: "h1" };
    try {
      await renderWithHosts([down("h1", "studio-01", unreachable), host("h2", "studio-02")]);
      const menu = await openMenu();
      fireEvent.click(within(menu).getByTestId("host-chip-reconnect-all"));
      expect(connect.mock.calls).toEqual([[{ hostId: "h1", reconnect: true }]]);
      expect(row(menu, "h1").textContent).toContain("Connecting…");
      expect(switchWindowHost).not.toHaveBeenCalled();
    } finally {
      delete (window as { __DAINTREE_HOST_ID__?: unknown }).__DAINTREE_HOST_ID__;
    }
  });

  it("reconnects every host that is down at once, leaving the window and connected hosts be", async () => {
    await renderWithHosts([
      host("h1", "studio-01"),
      down("h2", "studio-02", { status: "disconnected" }),
      down("h3", "studio-03", { ...unreachable, stoppedRetrying: true }),
      down("h4", "studio-04", { ...unreachable, hostModeOff: true, stoppedRetrying: true }),
    ]);
    const menu = await openMenu();
    const all = within(menu).getByTestId("host-chip-reconnect-all");
    expect(all.textContent).toBe("Reconnect 3 hosts");

    const refused = deferredConnect();
    connect.mockImplementation(({ hostId }) =>
      hostId === "h3" ? refused.promise : Promise.resolve({ status: "connecting", attempt: 1 })
    );
    act(() => all.focus());
    fireEvent.click(all);

    expect(connect.mock.calls.map(([payload]) => payload.hostId).sort()).toEqual([
      "h2",
      "h3",
      "h4",
    ]);
    expect(switchWindowHost).not.toHaveBeenCalled();
    // Still open, each row dialling, and nothing left to reconnect.
    expect(menu.isConnected).toBe(true);
    for (const hostId of ["h2", "h3", "h4"]) {
      expect(row(menu, hostId).textContent).toContain("Connecting…");
    }
    expect(within(menu).queryByTestId("host-chip-reconnect-all")).toBeNull();
    // The keyboard stays in the menu after the item it was on goes.
    await act(async () => {
      await Promise.resolve();
    });
    expect(menu.contains(document.activeElement)).toBe(true);

    // Each answers on its own, as it comes: one connects while the others still dial.
    linkChanged("h2", { status: "connected", rttMs: 1, handshake: HANDSHAKE });
    expect(row(menu, "h2").textContent).toContain("Connected");
    expect(row(menu, "h3").textContent).toContain("Connecting…");
    // An away host retrying says so, not when it was last seen.
    linkChanged("h4", { status: "connecting", attempt: 2 });
    expect(row(menu, "h4").textContent).toContain("Connecting…");
    linkChanged("h4", { ...unreachable, hostModeOff: true, stoppedRetrying: true });
    expect(row(menu, "h4").textContent).toContain("Not listening");
    // One that main never answered says so.
    await act(async () => {
      refused.fail();
      await Promise.resolve();
    });
    expect(row(menu, "h3").textContent).toContain("Couldn't reconnect");
    expect(switchWindowHost).not.toHaveBeenCalled();
  });

  it("reconnects one host from its own list without switching to it", async () => {
    await renderWithHosts([
      down("h1", "studio-01", unreachable),
      down("h2", "studio-02", { status: "disconnected" }),
    ]);
    const menu = await openMenu();
    const item = await openReconnectSubmenu(menu, "h2");
    fireEvent.click(item);
    expect(connect.mock.calls).toEqual([[{ hostId: "h2", reconnect: true }]]);
    expect(switchWindowHost).not.toHaveBeenCalled();
    // It stays listed while it dials, saying so, and can't be asked again meanwhile.
    const again = reconnectItem("h2")!;
    expect(again.textContent).toContain("Connecting…");
    expect(again.getAttribute("data-disabled")).not.toBeNull();
    fireEvent.click(again);
    expect(connect).toHaveBeenCalledTimes(1);
    // The bulk action now counts only the host still down.
    expect(within(menu).getByTestId("host-chip-reconnect-all").textContent).toBe(
      "Reconnect studio-01"
    );
  });

  it("says in the host's own list when main never answered", async () => {
    await renderWithHosts([
      down("h1", "studio-01", unreachable),
      down("h2", "studio-02", { status: "disconnected" }),
    ]);
    const menu = await openMenu();
    connect.mockRejectedValue(new Error("ipc gone"));
    await act(async () => {
      fireEvent.click(await openReconnectSubmenu(menu, "h1"));
      await Promise.resolve();
    });
    const item = reconnectItem("h1")!;
    expect(item.textContent).toContain("Couldn't reconnect");
    // Its link is still down, so it can be asked again.
    expect(item.getAttribute("data-disabled")).toBeNull();
  });

  it("takes in a host that drops while the menu is open, and keeps it there once asked", async () => {
    await renderWithHosts([down("h1", "studio-01", unreachable), host("h2", "studio-02")]);
    const menu = await openMenu();
    expect(within(menu).queryByTestId("host-chip-reconnect-one")).toBeNull();
    linkChanged("h2", { status: "disconnected" });
    expect(within(menu).getByTestId("host-chip-reconnect-all").textContent).toBe(
      "Reconnect 2 hosts"
    );
    fireEvent.click(await openReconnectSubmenu(menu, "h2"));
    expect(connect.mock.calls).toEqual([[{ hostId: "h2", reconnect: true }]]);
    expect(reconnectItem("h2")?.textContent).toContain("Connecting…");
    expect(reconnectItem("h1")).not.toBeNull();
  });

  it("keeps saying it is dialling when the link only repeats the state it was asked from", async () => {
    await renderWithHosts([host("h1", "studio-01"), down("h2", "studio-02", unreachable)]);
    const menu = await openMenu();
    connect.mockImplementation(() => deferredConnect().promise);
    fireEvent.click(within(menu).getByTestId("host-chip-reconnect-all"));
    linkChanged("h2", { ...unreachable });
    linkChanged("h1", { status: "connected", rttMs: 2, handshake: HANDSHAKE });
    expect(row(menu, "h2").textContent).toContain("Connecting…");
    expect(within(menu).queryByTestId("host-chip-reconnect-all")).toBeNull();
  });

  it("lets a new reading of the link win over a reconnect that answers late", async () => {
    const studio1 = host("h1", "studio-01");
    await renderWithHosts([studio1, down("h2", "studio-02", unreachable)]);
    const menu = await openMenu();
    const late = deferredConnect();
    connect.mockImplementation(() => late.promise);
    fireEvent.click(within(menu).getByTestId("host-chip-reconnect-all"));
    // Main's list says it is up, without the reconnect's own wait hearing it.
    listChanged([studio1, host("h2", "studio-02")]);
    await act(async () => {
      late.fail(new Error("late"));
      await Promise.resolve();
    });
    expect(row(menu, "h2").textContent).toContain("Connected");
    expect(row(menu, "h2").textContent).not.toContain("Couldn't reconnect");
  });

  it("keeps a host's progress when another host leaves the list", async () => {
    const studio1 = down("h1", "studio-01", { status: "disconnected" });
    const studio2 = down("h2", "studio-02", unreachable);
    await renderWithHosts([studio1, studio2]);
    const menu = await openMenu();
    connect.mockImplementation(() => deferredConnect().promise);
    fireEvent.click(await openReconnectSubmenu(menu, "h2"));
    // studio-01 goes, so studio-02 moves up a place with the same link.
    listChanged([{ ...studio2, connection: { ...unreachable } }]);
    expect(row(menu, "h2").textContent).toContain("Connecting…");
    expect(within(menu).queryByTestId("host-chip-reconnect-all")).toBeNull();
  });

  it("never lets an earlier reconnect's answer speak over a later one", async () => {
    const studio2 = down("h2", "studio-02", unreachable);
    await renderWithHosts([host("h1", "studio-01"), studio2]);
    const menu = await openMenu();
    const first = deferredConnect();
    connect.mockImplementationOnce(() => first.promise);
    fireEvent.click(within(menu).getByTestId("host-chip-reconnect-all"));
    // The link moves on without the first wait hearing it, and is down again.
    listChanged([host("h1", "studio-01"), { ...studio2, connection: { status: "disconnected" } }]);
    connect.mockImplementationOnce(() => deferredConnect().promise);
    fireEvent.click(within(menu).getByTestId("host-chip-reconnect-all"));
    expect(connect).toHaveBeenCalledTimes(2);
    await act(async () => {
      first.fail();
      await Promise.resolve();
    });
    expect(row(menu, "h2").textContent).toContain("Connecting…");
    expect(row(menu, "h2").textContent).not.toContain("Couldn't reconnect");
  });

  it("hands a host back to its live link, to be asked again, when nothing is heard in time", async () => {
    await renderWithHosts([host("h1", "studio-01"), down("h2", "studio-02", unreachable)]);
    const menu = await openMenu();
    vi.useFakeTimers();
    try {
      fireEvent.click(within(menu).getByTestId("host-chip-reconnect-all"));
      expect(row(menu, "h2").textContent).toContain("Connecting…");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
    } finally {
      vi.useRealTimers();
    }
    expect(row(menu, "h2").textContent).not.toContain("Connecting…");
    expect(within(menu).getByTestId("host-chip-reconnect-all").textContent).toBe(
      "Reconnect studio-02"
    );
  });

  it("forgets answers once the menu reopens, including ones that came in while it was closed", async () => {
    await renderWithHosts([
      down("h1", "studio-01", unreachable),
      down("h2", "studio-02", { status: "disconnected" }),
      down("h3", "studio-03", { status: "disconnected" }),
    ]);
    const menu = await openMenu();
    const whileClosed = deferredConnect();
    connect.mockImplementation(({ hostId }) =>
      hostId === "h1"
        ? Promise.reject(new Error("ipc gone"))
        : hostId === "h3"
          ? whileClosed.promise
          : Promise.resolve({ status: "connecting", attempt: 1 })
    );
    await act(async () => {
      fireEvent.click(within(menu).getByTestId("host-chip-reconnect-all"));
      await Promise.resolve();
    });
    expect(row(menu, "h1").textContent).toContain("Couldn't reconnect");

    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await act(async () => {
      whileClosed.fail();
      await Promise.resolve();
    });
    const reopened = await openMenu();
    expect(row(reopened, "h1").textContent).not.toContain("Couldn't reconnect");
    expect(row(reopened, "h3").textContent).not.toContain("Couldn't reconnect");
    expect(row(reopened, "h2").textContent).toContain("Connecting…");
    expect(within(reopened).getByTestId("host-chip-reconnect-all").textContent).toBe(
      "Reconnect 2 hosts"
    );
  });
});
