import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostListEntry } from "@shared/types/remoteHosts";

const m = vi.hoisted(() => ({
  notify: vi.fn(),
  hosts: [] as HostListEntry[],
  switchWindowHost: vi.fn(),
  checkForUpdates: vi.fn(() => Promise.resolve()),
  dispatchEvent: vi.fn((_event: Event) => true),
}));

vi.mock("@/lib/notify", () => ({ notify: m.notify }));
vi.mock("../hostList", () => ({
  getHostListSnapshot: () => ({ hosts: m.hosts, localSummary: null }),
}));
vi.mock("@/services/ActionService", () => ({
  actionService: { dispatch: vi.fn(() => Promise.resolve({ ok: true })) },
}));

import { ClientAppError } from "@/utils/clientAppError";
import {
  _resetHostProjectPickerForTesting,
  currentHostProjectPickerRequest,
  registerHostProjectPickerHost,
} from "@/components/HostSwitch/hostProjectPickerRequests";
import { takePendingHostUpdate } from "@/components/Settings/Hosts/hostUpdateRequests";
import { takePendingHostSettings } from "@/components/Settings/Hosts/hostSettingsRequests";
import { hostSwitchRecovery, notifyHostSwitchFailure, switchToHost } from "../hostSwitching";
import { usePendingHostSwitchStore } from "@/store/pendingHostSwitchStore";
import type { PendingHostSwitch } from "@shared/types/ipc/remoteHosts";

const HANDSHAKE = {
  version: "1.3.0",
  commit: "abc",
  protocolVersion: 1,
  platform: "linux",
  arch: "x64",
} as const;

function studio(connection: HostListEntry["connection"]): HostListEntry {
  return {
    descriptor: {
      id: "h1",
      name: "studio-01",
      connection: { kind: "ssh", target: "greg@studio" },
      platform: "linux",
      arch: "x64",
      lastHandshake: null,
      lastSeenAt: null,
      addedAt: 1,
      notificationsEnabled: false,
      assistantControlEnabled: false,
    },
    connection,
    summary: null,
  };
}

beforeEach(() => {
  _resetHostProjectPickerForTesting();
  m.notify.mockClear();
  m.switchWindowHost.mockReset();
  m.hosts = [];
  m.dispatchEvent.mockClear();
  (globalThis as unknown as { window: unknown }).window = {
    dispatchEvent: m.dispatchEvent,
    electron: {
      remoteHosts: { switchWindowHost: m.switchWindowHost },
      update: { checkForUpdates: m.checkForUpdates },
    },
  };
});

afterEach(() => {
  _resetHostProjectPickerForTesting();
  usePendingHostSwitchStore.setState({ pending: null });
});

function failedPending(switchId: string): PendingHostSwitch {
  return {
    switchId,
    hostId: "h1",
    hostName: "studio-01",
    projectName: null,
    phase: "failed",
    failure: { code: "HOST_DISCONNECTED", message: "down" },
  };
}

describe("switchToHost", () => {
  it("shows the host's project list when the host had nothing to return to", async () => {
    registerHostProjectPickerHost();
    m.switchWindowHost.mockResolvedValue({ outcome: "choose-project", hostId: "h1" });
    await switchToHost("h1", false);
    expect(m.switchWindowHost).toHaveBeenCalledWith({ hostId: "h1", newWindow: false });
    expect(currentHostProjectPickerRequest()).toMatchObject({ hostId: "h1" });
    expect(m.notify).not.toHaveBeenCalled();
  });

  it("leaves nothing open when the switch landed", async () => {
    registerHostProjectPickerHost();
    m.switchWindowHost.mockResolvedValue({ outcome: "switched", hostId: "h1", projectId: "p" });
    await switchToHost("h1", false);
    expect(currentHostProjectPickerRequest()).toBeNull();
  });

  it("offers the refused host's update, named for it, instead of a retry", async () => {
    m.hosts = [
      studio({
        status: "version-mismatch",
        mismatch: { kind: "version", local: "1.4.0", remote: "1.3.0" },
        remote: HANDSHAKE,
      }),
    ];
    m.switchWindowHost.mockRejectedValue(
      new ClientAppError("HOST_VERSION_MISMATCH", "different build", "Update it to connect.")
    );
    await switchToHost("h1", false);
    const toast = m.notify.mock.calls[0]![0] as {
      title: string;
      actions: Array<{ label: string; onClick: () => void }>;
    };
    expect(toast.title).toBe("Couldn't switch to studio-01");
    expect(toast.actions.map((action) => action.label)).toEqual(["Update studio-01"]);
    toast.actions[0]!.onClick();
    expect(takePendingHostUpdate()).toBe("h1");
    // The update flow lives in Settings → Hosts, which the request opens.
    const opened = m.dispatchEvent.mock.calls[0]![0] as CustomEvent<{ tab: string }>;
    expect(opened.type).toBe("daintree:open-settings-tab");
    expect(opened.detail).toEqual({ tab: "hosts" });
  });

  it("offers to set the host up when Daintree there isn't in Host mode", async () => {
    m.hosts = [
      studio({ status: "unreachable", lastSeenAt: null, detail: null, hostModeOff: true }),
    ];
    m.switchWindowHost.mockRejectedValue(
      new ClientAppError(
        "HOST_MODE_OFF",
        "Daintree isn't running in Host mode on studio-01",
        "Daintree isn't running in Host mode on studio-01. Set it up to work there."
      )
    );
    await switchToHost("h1", false);
    const toast = m.notify.mock.calls[0]![0] as {
      message: string;
      actions: Array<{ label: string; onClick: () => void }>;
    };
    expect(toast.message).toContain("isn't running in Host mode");
    expect(toast.actions.map((action) => action.label)).toEqual(["Set up…"]);
    toast.actions[0]!.onClick();
    expect(takePendingHostUpdate()).toBe("h1");
  });

  it("offers a retry, not setting up, when Host mode is off on a host this machine has reached", async () => {
    const entry = studio({
      status: "unreachable",
      lastSeenAt: 1_000,
      detail: null,
      hostModeOff: true,
    });
    entry.descriptor.lastSeenAt = 1_000;
    m.hosts = [entry];
    m.switchWindowHost.mockRejectedValue(
      new ClientAppError(
        "HOST_MODE_OFF",
        "Daintree isn't running in Host mode on studio-01",
        "Daintree isn't listening on studio-01. Try again once it's running there."
      )
    );
    await switchToHost("h1", false, "p1");
    const toast: { message: string; actions: Array<{ label: string; onClick: () => void }> } =
      m.notify.mock.calls[0]![0];
    expect(toast.message).toBe(
      "Daintree isn't listening on studio-01. Try again once it's running there."
    );
    expect(toast.actions.map((action) => action.label)).toEqual(["Retry"]);
    m.switchWindowHost.mockClear();
    toast.actions[0]!.onClick();
    await vi.waitFor(() => expect(m.switchWindowHost).toHaveBeenCalledTimes(1));
  });

  it("offers a retry when the host list hasn't said whether it was ever reached", async () => {
    // A restore's toast can come before the host list has loaded.
    m.hosts = [];
    m.switchWindowHost.mockRejectedValue(
      new ClientAppError(
        "HOST_MODE_OFF",
        "Daintree isn't running in Host mode on studio-01",
        "Daintree isn't listening on studio-01. Try again once it's running there."
      )
    );
    await switchToHost("h1", false, "p1");
    const toast: { actions: Array<{ label: string }> } = m.notify.mock.calls[0]![0];
    expect(toast.actions.map((action) => action.label)).toEqual(["Retry"]);
  });

  it("says what ssh said and offers the host's settings when ssh couldn't log in", async () => {
    m.hosts = [
      studio({
        status: "unreachable",
        lastSeenAt: null,
        detail: "Permission denied (publickey).",
        stoppedRetrying: true,
      }),
    ];
    m.switchWindowHost.mockRejectedValue(
      new ClientAppError(
        "HOST_SSH_ACCESS_DENIED",
        "ssh couldn't log in to studio-01",
        "ssh couldn't log in to studio-01: Permission denied (publickey)."
      )
    );
    await switchToHost("h1", false);
    const toast = m.notify.mock.calls[0]![0] as {
      message: string;
      actions: Array<{ label: string; onClick: () => void }>;
    };
    expect(toast.message).toBe("ssh couldn't log in to studio-01: Permission denied (publickey).");
    expect(toast.actions.map((action) => action.label)).toEqual(["Settings…"]);
    toast.actions[0]!.onClick();
    expect(takePendingHostSettings()).toEqual({ kind: "detail", hostId: "h1" });
    const opened = m.dispatchEvent.mock.calls.at(-1)![0] as CustomEvent;
    expect(opened.detail).toEqual({ tab: "hosts" });
  });

  it("offers the host's settings, never an ssh hint, when a WSL distribution is gone", async () => {
    m.hosts = [
      studio({
        status: "unreachable",
        lastSeenAt: null,
        detail: "There is no distribution with the supplied name.",
        stoppedRetrying: true,
        blocker: { kind: "wsl-distro-missing", distro: "Ubuntu-24.04" },
      }),
    ];
    m.switchWindowHost.mockRejectedValue(
      new ClientAppError(
        "HOST_CONNECTION_UNUSABLE",
        "WSL has no distribution named Ubuntu-24.04",
        "WSL couldn't find Ubuntu-24.04 for studio-01. Restore it under that name, then try again."
      )
    );
    const recovery = hostSwitchRecovery(
      "h1",
      new ClientAppError("HOST_CONNECTION_UNUSABLE", "gone"),
      vi.fn()
    );
    expect(recovery).toMatchObject({ kind: "settings", label: "Settings…" });
    expect(recovery.hint).not.toMatch(/ssh/i);
    await switchToHost("h1", false);
    const toast: {
      message: string;
      actions: Array<{ label: string; onClick: () => void }>;
    } = m.notify.mock.calls[0]![0];
    expect(toast.message).toBe(
      "WSL couldn't find Ubuntu-24.04 for studio-01. Restore it under that name, then try again."
    );
    toast.actions[0]!.onClick();
    expect(takePendingHostSettings()).toEqual({ kind: "detail", hostId: "h1" });
    const opened = m.dispatchEvent.mock.calls.at(-1)![0];
    expect(opened?.type).toBe("daintree:open-settings-tab");
    expect(opened instanceof CustomEvent && opened.detail).toEqual({ tab: "hosts" });
  });

  it("titles a failure as its caller asks, keeping the same recovery", () => {
    m.hosts = [studio({ status: "unreachable", lastSeenAt: null, detail: null })];
    const retry = vi.fn();
    notifyHostSwitchFailure("h1", new ClientAppError("HOST_DISCONNECTED", "gone"), retry, {
      title: "Couldn't reopen this window on studio-01",
    });
    const toast = m.notify.mock.calls[0]![0] as {
      title: string;
      actions: Array<{ label: string; onClick: () => void }>;
    };
    expect(toast.title).toBe("Couldn't reopen this window on studio-01");
    toast.actions[0]!.onClick();
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("offers a retry for any other failure", async () => {
    m.hosts = [studio({ status: "unreachable", lastSeenAt: null, detail: null })];
    m.switchWindowHost.mockRejectedValue(new ClientAppError("HOST_DISCONNECTED", "gone"));
    await switchToHost("h1", false);
    const toast = m.notify.mock.calls[0]![0] as { actions: Array<{ label: string }> };
    expect(toast.actions.map((action) => action.label)).toEqual(["Retry"]);
  });

  it("offers that host's project list when the host says the project is gone", async () => {
    registerHostProjectPickerHost();
    m.hosts = [studio({ status: "connected", rttMs: 1, handshake: HANDSHAKE })];
    m.switchWindowHost.mockRejectedValue(
      new ClientAppError(
        "NOT_FOUND",
        "Host h1 has no project p",
        "This project isn't on that host."
      )
    );
    await switchToHost("h1", false, "p");
    const toast = m.notify.mock.calls[0]![0] as {
      message: string;
      actions: Array<{ label: string; onClick: () => void }>;
    };
    // Retrying a project the host just said it doesn't have can't help.
    expect(toast.message).toBe("This project isn't on that host.");
    expect(toast.actions.map((action) => action.label)).toEqual(["Choose project…"]);
    toast.actions[0]!.onClick();
    expect(currentHostProjectPickerRequest()).toMatchObject({ hostId: "h1" });
  });

  it("says when the window stayed where it was, and only then", async () => {
    const onStayed = vi.fn();
    m.switchWindowHost.mockResolvedValueOnce({ outcome: "switched", hostId: "h1", projectId: "p" });
    await switchToHost("h1", false, undefined, { onStayed });
    expect(onStayed).not.toHaveBeenCalled();

    m.switchWindowHost.mockResolvedValueOnce({ outcome: "superseded", hostId: "h1" });
    await switchToHost("h1", false, undefined, { onStayed });
    expect(onStayed).toHaveBeenCalledTimes(1);

    m.switchWindowHost.mockRejectedValueOnce(new ClientAppError("HOST_DISCONNECTED", "gone"));
    await switchToHost("h1", false, undefined, { onStayed });
    expect(onStayed).toHaveBeenCalledTimes(2);
  });

  it("adds nothing for a failure the window's switch screen is already showing", async () => {
    const onStayed = vi.fn();
    const onScreen = new ClientAppError(
      "HOST_DISCONNECTED",
      "Host h1 did not connect (timeout)",
      "Couldn't reach this host. Check that it is on and try again.",
      { code: "HOST_SWITCH_ON_SCREEN", switchId: "1:1:x" }
    );
    m.switchWindowHost.mockRejectedValueOnce(onScreen);
    await switchToHost("h1", false, "p", { onStayed });

    // The window is on the switch's screen, not where it was.
    expect(m.notify).not.toHaveBeenCalled();
    expect(onStayed).not.toHaveBeenCalled();
    notifyHostSwitchFailure("h1", onScreen, () => {});
    expect(m.notify).not.toHaveBeenCalled();

    // Cancel on that screen takes the window back: now it stayed.
    usePendingHostSwitchStore.setState({ pending: failedPending("1:1:x") });
    expect(onStayed).not.toHaveBeenCalled();
    usePendingHostSwitchStore.setState({ pending: null });
    // Heard once the screen has gone, so the focus it puts back sticks.
    expect(onStayed).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onStayed).toHaveBeenCalledTimes(1);
  });

  it("doesn't say the window stayed when a Retry takes the failed screen over", async () => {
    const onStayed = vi.fn();
    m.switchWindowHost.mockRejectedValueOnce(
      new ClientAppError("HOST_DISCONNECTED", "down", "down", {
        code: "HOST_SWITCH_ON_SCREEN",
        switchId: "1:1:x",
      })
    );
    await switchToHost("h1", false, "p", { onStayed });
    usePendingHostSwitchStore.setState({ pending: failedPending("1:1:x") });
    usePendingHostSwitchStore.setState({
      pending: { ...failedPending("1:2:y"), phase: "connecting", failure: undefined },
    });
    usePendingHostSwitchStore.setState({ pending: null });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onStayed).not.toHaveBeenCalled();
  });

  it("offers a retry, not the project list, for a host that is no longer listed", async () => {
    m.hosts = [];
    m.switchWindowHost.mockRejectedValue(new ClientAppError("NOT_FOUND", "Unknown host h1"));
    await switchToHost("h1", false, "p");
    const toast = m.notify.mock.calls[0]![0] as { actions: Array<{ label: string }> };
    expect(toast.actions.map((action) => action.label)).toEqual(["Retry"]);
  });
});

describe("a switch to a host that disconnected this machine (#18397)", () => {
  const disconnected = (details?: { code: "HOST_RECONNECT_NEEDED" }) =>
    new ClientAppError(
      "HOST_CONNECTION_UNUSABLE",
      "studio-01 disconnected this machine",
      "studio-01 disconnected this machine. Reconnect to it to use it again.",
      details
    );

  it("offers Reconnect where main said a reconnect is the way back", () => {
    const reconnect = vi.fn();
    const retry = vi.fn();
    const recovery = hostSwitchRecovery("h1", disconnected(), retry, {
      reconnect,
      needsReconnect: true,
    });
    expect(recovery).toMatchObject({ kind: "reconnect", label: "Reconnect" });
    expect(recovery.hint).toBeUndefined();
    recovery.run();
    expect(reconnect).toHaveBeenCalledTimes(1);
    expect(retry).not.toHaveBeenCalled();
    // In a window with no project shell too: reconnecting runs anywhere.
    const standalone = hostSwitchRecovery(
      "h1",
      disconnected({ code: "HOST_RECONNECT_NEEDED" }),
      retry,
      { reconnect, standalone: true }
    );
    expect(standalone.kind).toBe("reconnect");
    standalone.run();
    expect(reconnect).toHaveBeenCalledTimes(2);
    expect(retry).not.toHaveBeenCalled();
  });

  it("keeps Settings… for the other unusable connections, whatever an older host list says", () => {
    m.hosts = [
      studio({
        status: "unreachable",
        lastSeenAt: 1,
        detail: null,
        stoppedRetrying: true,
        blocker: { kind: "host-disconnected" },
      }),
    ];
    const wsl = new ClientAppError(
      "HOST_CONNECTION_UNUSABLE",
      "WSL has no distribution named Ubuntu-24.04"
    );
    expect(hostSwitchRecovery("h1", wsl, vi.fn(), { reconnect: vi.fn() }).kind).toBe("settings");
    // A caller with no reconnect to run keeps what it offered before.
    expect(
      hostSwitchRecovery("h1", disconnected({ code: "HOST_RECONNECT_NEEDED" }), vi.fn()).kind
    ).toBe("settings");
  });

  it("offers Reconnect on a failure's toast, which asks again for the same switch", async () => {
    const focusIntent = { intent: "focus-panel" as const, panelId: "agent-1" };
    m.switchWindowHost.mockRejectedValueOnce(disconnected({ code: "HOST_RECONNECT_NEEDED" }));
    await switchToHost("h1", true, "p", { focusIntent });

    const toast = m.notify.mock.calls[0]![0] as {
      message: string;
      actions: Array<{ label: string; onClick: () => void }>;
    };
    expect(toast.message).toBe(
      "studio-01 disconnected this machine. Reconnect to it to use it again."
    );
    expect(toast.actions.map((action) => action.label)).toEqual(["Reconnect"]);

    m.switchWindowHost.mockResolvedValueOnce({
      outcome: "switched",
      hostId: "h1",
      projectId: "p",
    });
    toast.actions[0]!.onClick();
    await vi.waitFor(() => expect(m.switchWindowHost).toHaveBeenCalledTimes(2));
    expect(m.switchWindowHost.mock.calls[0]![0]).not.toHaveProperty("reconnect");
    expect(m.switchWindowHost.mock.calls[1]![0]).toEqual({
      hostId: "h1",
      newWindow: true,
      projectId: "p",
      focusIntent,
      reconnect: true,
    });
  });

  it("never repeats the ask from a later Retry, which a host's newer Disconnect must still stop", async () => {
    m.switchWindowHost.mockRejectedValueOnce(disconnected({ code: "HOST_RECONNECT_NEEDED" }));
    await switchToHost("h1", true, "p");
    const first = m.notify.mock.calls[0]![0] as { actions: Array<{ onClick: () => void }> };
    // Let back in, then the project lookup fails: an ordinary failure with a Retry.
    m.switchWindowHost.mockRejectedValueOnce(new ClientAppError("HOST_DISCONNECTED", "gone"));
    first.actions[0]!.onClick();
    await vi.waitFor(() => expect(m.notify).toHaveBeenCalledTimes(2));
    const second = m.notify.mock.calls[1]![0] as {
      actions: Array<{ label: string; onClick: () => void }>;
    };
    expect(second.actions.map((action) => action.label)).toEqual(["Retry"]);
    m.switchWindowHost.mockResolvedValueOnce({ outcome: "switched", hostId: "h1", projectId: "p" });
    second.actions[0]!.onClick();
    await vi.waitFor(() => expect(m.switchWindowHost).toHaveBeenCalledTimes(3));
    expect(m.switchWindowHost.mock.calls[1]![0]).toMatchObject({ reconnect: true });
    expect(m.switchWindowHost.mock.calls[2]![0]).not.toHaveProperty("reconnect");
  });
});

describe("a switch asked from a window with no project shell (#16337)", () => {
  const goTo = () =>
    switchToHost("h1", true, "p", {
      focusIntent: { intent: "focus-panel", panelId: "agent-1" },
      standalone: true,
    });
  const labels = () =>
    (m.notify.mock.calls[0]![0] as { actions: Array<{ label: string }> }).actions.map(
      (action) => action.label
    );

  it.each([
    [
      "ssh couldn't log in",
      studio({
        status: "unreachable",
        lastSeenAt: null,
        detail: "Permission denied (publickey).",
        stoppedRetrying: true,
      }),
      new ClientAppError("HOST_SSH_ACCESS_DENIED", "ssh couldn't log in to studio-01"),
    ],
    [
      "its WSL distribution is gone",
      studio({
        status: "unreachable",
        lastSeenAt: null,
        detail: null,
        stoppedRetrying: true,
        blocker: { kind: "wsl-distro-missing", distro: "Ubuntu-24.04" },
      }),
      new ClientAppError("HOST_CONNECTION_UNUSABLE", "WSL has no distribution named Ubuntu-24.04"),
    ],
    [
      "the host was never set up",
      studio({ status: "unreachable", lastSeenAt: null, detail: null, hostModeOff: true }),
      new ClientAppError("HOST_MODE_OFF", "Daintree isn't running in Host mode on studio-01"),
    ],
    [
      "the host says the project is gone",
      studio({ status: "connected", rttMs: 1, handshake: HANDSHAKE }),
      new ClientAppError("NOT_FOUND", "Host h1 has no project p"),
    ],
    [
      "the host runs an older build",
      studio({
        status: "version-mismatch",
        mismatch: { kind: "version", local: "1.4.0", remote: "1.3.0" },
        remote: HANDSHAKE,
      }),
      new ClientAppError("HOST_VERSION_MISMATCH", "different build"),
    ],
  ])(
    "offers trying the same switch again when %s, not a place this window can't show",
    async (_label, entry, error) => {
      registerHostProjectPickerHost();
      m.hosts = [entry];
      // The retry fails the same way: its toast still offers only what runs here.
      m.switchWindowHost.mockRejectedValue(error);

      await goTo();

      expect(labels()).toEqual(["Retry"]);
      const retry = (m.notify.mock.calls[0]![0] as { actions: Array<{ onClick: () => void }> })
        .actions[0]!;
      retry.onClick();
      await vi.waitFor(() => expect(m.notify).toHaveBeenCalledTimes(2));
      expect(m.switchWindowHost).toHaveBeenCalledTimes(2);
      expect(
        (m.notify.mock.calls[1]![0] as { actions: Array<{ label: string }> }).actions.map(
          (action) => action.label
        )
      ).toEqual(["Retry"]);
      expect(m.switchWindowHost.mock.calls[1]![0]).toEqual({
        hostId: "h1",
        newWindow: true,
        projectId: "p",
        focusIntent: { intent: "focus-panel", panelId: "agent-1" },
      });
      expect(m.dispatchEvent).not.toHaveBeenCalled();
      expect(currentHostProjectPickerRequest()).toBeNull();
    }
  );

  it("still offers this machine's own update, which runs anywhere", async () => {
    m.checkForUpdates.mockClear();
    m.hosts = [
      studio({
        status: "version-mismatch",
        mismatch: { kind: "version", local: "1.3.0", remote: "1.4.0" },
        remote: HANDSHAKE,
      }),
    ];
    m.switchWindowHost.mockRejectedValue(
      new ClientAppError("HOST_VERSION_MISMATCH", "different build")
    );

    await goTo();

    expect(labels()).toEqual(["Update this machine"]);
    (
      m.notify.mock.calls[0]![0] as { actions: Array<{ onClick: () => void }> }
    ).actions[0]!.onClick();
    expect(m.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(m.dispatchEvent).not.toHaveBeenCalled();
    expect(takePendingHostUpdate()).toBeNull();
  });
});
