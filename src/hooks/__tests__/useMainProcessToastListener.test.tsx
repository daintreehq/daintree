// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useMainProcessToastListener } from "../useMainProcessToastListener";
import { useDistributionStore } from "@/store/distributionStore";
import type { NotifyPayload } from "@/lib/notify";

const notifyMock = vi.fn<(payload: NotifyPayload) => string>().mockReturnValue("toast-id");

const switchToHostMock = vi.hoisted(() =>
  vi.fn<(hostId: string, newWindow: boolean, projectId?: string) => Promise<void>>(() =>
    Promise.resolve()
  )
);
const notifyHostSwitchFailureMock = vi.hoisted(() =>
  vi.fn<
    (
      hostId: string,
      error: unknown,
      retry: () => void,
      options?: { title?: string; reconnect?: () => void; needsReconnect?: boolean }
    ) => void
  >()
);
vi.mock("@/components/Hosts/hostSwitching", () => ({
  switchToHost: switchToHostMock,
  notifyHostSwitchFailure: notifyHostSwitchFailureMock,
}));

const dispatchMock = vi.hoisted(() =>
  vi.fn<(id: string, args?: unknown, options?: unknown) => Promise<{ ok: boolean }>>(() =>
    Promise.resolve({ ok: true })
  )
);
vi.mock("@/services/ActionService", () => ({ actionService: { dispatch: dispatchMock } }));

vi.mock("@/lib/notify", () => ({
  notify: (...args: [NotifyPayload]) => notifyMock(...args),
}));

type ToastCallback = (payload: {
  type: "success" | "error" | "info" | "warning";
  title?: string;
  message: string;
  inboxMessage?: string;
  duration?: number;
  rateLimitKey?: string;
  rateLimitLabel?: string;
  priority?: "high" | "low" | "watch";
  urgent?: boolean;
  action?: { label: string; ipcChannel: string; data?: string };
  agentCliCopies?: { agentId: string };
  hostSwitchFailure?: {
    hostId: string;
    projectId: string;
    code: string | null;
    reconnect?: true;
  };
  pluginActions?: Array<{ label: string; actionId: string; args?: Record<string, unknown> }>;
  replaceKey?: string;
  historyId?: string;
  context?: {
    projectId?: string;
    worktreeId?: string;
    panelId?: string;
    plugin?: { id: string; name: string };
  };
}) => void;

let capturedCallback: ToastCallback | null = null;
const cleanupFn = vi.fn();
// Typed rather than `vi.fn()` so reading `mock.calls[0][0]` yields a `string`
// without an assertion — casts on mock reads regress the lint ratchet.
const openExternalMock = vi.fn<(url: string) => Promise<void>>(() => Promise.resolve());

describe("useMainProcessToastListener", () => {
  const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");

  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    useDistributionStore.setState({ isWindowsStore: false });
    capturedCallback = null;
    cleanupFn.mockClear();
    notifyMock.mockClear();
    openExternalMock.mockClear();

    window.electron = {
      notification: {
        onShowToast: vi.fn((cb: ToastCallback) => {
          capturedCallback = cb;
          return cleanupFn;
        }),
      },
      system: { openExternal: openExternalMock },
    } as unknown as typeof window.electron;
  });

  afterEach(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    delete (window as any).electron;
    if (originalPlatformDescriptor) {
      Object.defineProperty(process, "platform", originalPlatformDescriptor);
    }
  });

  it("gives the duplicate-install toast a button to that agent's copies (#16409)", async () => {
    dispatchMock.mockClear();
    renderHook(() => useMainProcessToastListener());
    act(() => {
      capturedCallback!({
        type: "warning",
        title: "Multiple Codex installations found",
        message: "Launches /a/codex. Also found: /b/codex.",
        agentCliCopies: { agentId: "codex" },
      });
    });

    const action = notifyMock.mock.calls[0]![0].action!;
    const target = { tab: "agents", subtab: "codex", sectionId: "agents-cli-copies" };
    expect(action.label).toBe("View copies");
    // What keeps the button on the inbox row, where a startup toast can end up.
    expect(action.actionId).toBe("app.settings.openTab");
    expect(action.actionArgs).toEqual(target);

    await action.onClick();
    expect(dispatchMock).toHaveBeenCalledWith("app.settings.openTab", target, { source: "user" });
  });

  it("turns a plugin notification's actions into buttons that run them (#13505)", async () => {
    renderHook(() => useMainProcessToastListener());
    act(() => {
      capturedCallback!({
        type: "info",
        title: "Acme: Run needs you",
        message: "Approve",
        pluginActions: [
          { label: "Open", actionId: "acme.openRun", args: { runId: "r1" } },
          { label: "Undo", actionId: "acme.undoRun" },
        ],
        replaceKey: "plugin:acme:k",
      });
    });

    const payload = notifyMock.mock.calls[0]![0];
    expect(payload.replaceKey).toBe("plugin:acme:k");
    // An action labelled "Undo" must not pick up the internal urgent bypass.
    expect(payload.urgent).toBe(false);
    expect(payload.actions?.map((a) => [a.label, a.actionId, a.actionArgs, a.variant])).toEqual([
      ["Open", "acme.openRun", { runId: "r1" }, "primary"],
      ["Undo", "acme.undoRun", undefined, "secondary"],
    ]);

    await payload.actions![0]!.onClick();
    expect(dispatchMock).toHaveBeenCalledWith("acme.openRun", { runId: "r1" }, { source: "user" });
    await payload.actions![1]!.onClick();
    expect(dispatchMock).toHaveBeenLastCalledWith("acme.undoRun", undefined, { source: "user" });
  });

  it("leaves an ordinary toast without plugin buttons or replacement", () => {
    renderHook(() => useMainProcessToastListener());
    act(() => {
      capturedCallback!({ type: "info", message: "plain" });
    });

    const payload = notifyMock.mock.calls[0]![0];
    expect(payload.actions).toBeUndefined();
    expect(payload.replaceKey).toBeUndefined();
    expect(payload.inboxMessage).toBeUndefined();
    expect(payload.historyId).toBeUndefined();
    expect(payload.urgent).toBeUndefined();
    expect(payload.context).toBeUndefined();
    expect("inboxMessage" in payload).toBe(false);
  });

  it("keeps main's fuller inbox text apart from the short toast (#18442)", () => {
    renderHook(() => useMainProcessToastListener());
    act(() => {
      capturedCallback!({
        type: "error",
        title: "Update failed",
        message: "Retry, or read the error in the Notification Center.",
        inboxMessage: "net::ERR_NAME_NOT_RESOLVED",
      });
    });

    const payload = notifyMock.mock.calls[0]![0];
    expect(payload.message).toBe("Retry, or read the error in the Notification Center.");
    expect(payload.inboxMessage).toBe("net::ERR_NAME_NOT_RESOLVED");
  });

  it("files main's inbox detail under main's row id, apart from the toast text (#18440)", () => {
    renderHook(() => useMainProcessToastListener());
    act(() => {
      capturedCallback!({
        type: "warning",
        message: "Short toast",
        inboxMessage: "Short toast\n\nwt-a\nRecovery folder: /repo/.git/worktrees/wt-a/modules",
        historyId: "worktree-prune-retained:1",
      });
    });

    const payload = notifyMock.mock.calls[0]![0];
    expect(payload.message).toBe("Short toast");
    expect(payload.inboxMessage).toContain("Recovery folder: /repo/.git/worktrees/wt-a/modules");
    expect(payload.historyId).toBe("worktree-prune-retained:1");
  });

  it("hands main's provenance and target to the inbox row (#13818)", () => {
    renderHook(() => useMainProcessToastListener());
    const context = {
      projectId: "project-a",
      worktreeId: "/repos/alpha/feature",
      plugin: { id: "project__abc__acme.records", name: "Acme Records" },
    };
    act(() => {
      capturedCallback!({ type: "warning", message: "Acme Records: Stale", context });
    });

    expect(notifyMock.mock.calls[0]![0].context).toEqual(context);
  });

  it("retries a window's host restore from its toast, and ignores a malformed target", async () => {
    renderHook(() => useMainProcessToastListener());
    const fire = (data?: string) =>
      act(() => {
        capturedCallback!({
          type: "error",
          title: "Couldn't reopen this window on Studio",
          message: "Couldn't reach this host.",
          action: { label: "Retry", ipcChannel: "remote-hosts:switch-window-host", data },
        });
      });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    fire(JSON.stringify({ hostId: "studio-01", projectId: "p1" }));
    await act(async () => notifyMock.mock.calls.at(-1)![0].action!.onClick!());
    await vi.waitFor(() => expect(switchToHostMock).toHaveBeenCalledWith("studio-01", false, "p1"));
    for (const bad of [undefined, "not json", JSON.stringify({ hostId: "studio-01" })]) {
      fire(bad);
      await act(async () => notifyMock.mock.calls.at(-1)![0].action!.onClick!());
    }
    expect(switchToHostMock).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("hands coordination over as a usage-limit toast offers, from the session it names (#18510)", async () => {
    const setCoordinator = vi.fn<(slot: number, from?: number) => Promise<unknown[]>>(() =>
      Promise.resolve([])
    );
    (window.electron as unknown as { help: unknown }).help = {
      setGlobalAssistantCoordinator: setCoordinator,
    };
    renderHook(() => useMainProcessToastListener());
    const click = async (data?: string) => {
      act(() => {
        capturedCallback!({
          type: "warning",
          title: "Session 1 stopped at a usage limit",
          message: "It still coordinates the workers, so they wait on it.",
          action: {
            label: "Hand to Session 3",
            ipcChannel: "help:global-assistant-set-coordinator",
            data,
          },
        });
      });
      const action = notifyMock.mock.calls.at(-1)![0].action!;
      await act(async () => action.onClick!());
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await click(JSON.stringify({ from: 0, to: 2 }));
    await vi.waitFor(() => expect(setCoordinator).toHaveBeenCalledWith(2, 0));

    for (const bad of [
      undefined,
      "2",
      "not json",
      JSON.stringify({ from: 0, to: 7 }),
      JSON.stringify({ from: 1, to: 1 }),
    ]) {
      await click(bad);
    }
    expect(setCoordinator).toHaveBeenCalledTimes(1);

    // Main refuses once coordination has moved: the person hears why.
    setCoordinator.mockRejectedValueOnce(
      Object.assign(new Error("moved"), {
        name: "AppError",
        code: "VALIDATION",
        userMessage: "Session 1 no longer coordinates, so nothing was handed over.",
      })
    );
    notifyMock.mockClear();
    await click(JSON.stringify({ from: 0, to: 2 }));
    await vi.waitFor(() =>
      expect(notifyMock.mock.calls.map(([payload]) => payload.message)).toContain(
        "Session 1 no longer coordinates, so nothing was handed over."
      )
    );
    warn.mockRestore();
  });

  it("hands a failed host restore to the shared host-switch presenter", async () => {
    renderHook(() => useMainProcessToastListener());
    notifyHostSwitchFailureMock.mockClear();
    switchToHostMock.mockClear();
    act(() => {
      capturedCallback!({
        type: "error",
        title: "Couldn't reopen this window on Studio",
        message: "Daintree isn't running in Host mode on Studio.",
        action: {
          label: "Retry",
          ipcChannel: "remote-hosts:switch-window-host",
          data: JSON.stringify({ hostId: "studio-01", projectId: "p1" }),
        },
        hostSwitchFailure: { hostId: "studio-01", projectId: "p1", code: "HOST_MODE_OFF" },
      });
    });
    await vi.waitFor(() => expect(notifyHostSwitchFailureMock).toHaveBeenCalledTimes(1));
    expect(notifyMock).not.toHaveBeenCalled();
    const [hostId, error, retry, options] = notifyHostSwitchFailureMock.mock.calls[0]!;
    expect(hostId).toBe("studio-01");
    expect(error).toMatchObject({
      code: "HOST_MODE_OFF",
      userMessage: "Daintree isn't running in Host mode on Studio.",
    });
    expect(options).toMatchObject({
      title: "Couldn't reopen this window on Studio",
      needsReconnect: false,
    });
    retry();
    expect(switchToHostMock).toHaveBeenCalledWith("studio-01", false, "p1");
  });

  it("lets a restore to a host that disconnected this machine reconnect to the same project (#18397)", async () => {
    renderHook(() => useMainProcessToastListener());
    notifyHostSwitchFailureMock.mockClear();
    switchToHostMock.mockClear();
    act(() => {
      capturedCallback!({
        type: "error",
        title: "Couldn't reopen this window on Studio",
        message: "Studio disconnected this machine. Reconnect to it to use it again.",
        action: {
          label: "Retry",
          ipcChannel: "remote-hosts:switch-window-host",
          data: JSON.stringify({ hostId: "studio-01", projectId: "p1" }),
        },
        hostSwitchFailure: {
          hostId: "studio-01",
          projectId: "p1",
          code: "HOST_CONNECTION_UNUSABLE",
          reconnect: true,
        },
      });
    });
    await vi.waitFor(() => expect(notifyHostSwitchFailureMock).toHaveBeenCalledTimes(1));
    const [, , retry, options] = notifyHostSwitchFailureMock.mock.calls[0]!;
    expect(options).toMatchObject({ needsReconnect: true });
    options?.reconnect?.();
    expect(switchToHostMock).toHaveBeenCalledWith("studio-01", false, "p1", { reconnect: true });
    retry();
    expect(switchToHostMock).toHaveBeenLastCalledWith("studio-01", false, "p1");
  });

  it("subscribes to onShowToast on mount and cleans up on unmount", () => {
    const { unmount } = renderHook(() => useMainProcessToastListener());

    expect(window.electron.notification.onShowToast).toHaveBeenCalledTimes(1);
    expect(capturedCallback).toBeInstanceOf(Function);

    unmount();
    expect(cleanupFn).toHaveBeenCalledTimes(1);
  });

  it("calls notify with correct payload for a simple toast", () => {
    renderHook(() => useMainProcessToastListener());

    act(() => {
      capturedCallback!({
        type: "success",
        title: "CLI installed",
        message: "The daintree command is now available",
      });
    });

    expect(notifyMock).toHaveBeenCalledWith({
      type: "success",
      title: "CLI installed",
      message: "The daintree command is now available",
      rateLimitKey: undefined,
      action: undefined,
    });
  });

  it("threads priority through to notify (low → inbox-only)", () => {
    renderHook(() => useMainProcessToastListener());

    act(() => {
      capturedCallback!({
        type: "warning",
        title: "Plugin blocked",
        message: "acme.bad was blocked from loading",
        priority: "low",
      });
    });

    expect(notifyMock).toHaveBeenCalledWith(expect.objectContaining({ priority: "low" }));
  });

  it("threads main's urgent flag so a time-critical notice outruns quiet hours", () => {
    renderHook(() => useMainProcessToastListener());
    act(() => {
      capturedCallback!({ type: "warning", message: "Database damage", urgent: true });
    });

    expect(notifyMock.mock.calls[0]![0].urgent).toBe(true);
  });

  it("keeps a plugin toast non-urgent even if the payload asks", () => {
    renderHook(() => useMainProcessToastListener());
    act(() => {
      capturedCallback!({
        type: "info",
        message: "Approve",
        urgent: true,
        pluginActions: [{ label: "Open", actionId: "acme.openRun" }],
      });
    });

    expect(notifyMock.mock.calls[0]![0].urgent).toBe(false);
  });

  it("threads the overflow label beside the rate-limit key (#13760)", () => {
    renderHook(() => useMainProcessToastListener());

    act(() => {
      capturedCallback!({
        type: "info",
        message: "Acme Records: Synced",
        rateLimitKey: "plugin:project__abc__acme.records",
        rateLimitLabel: "Acme Records",
      });
    });

    expect(notifyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        rateLimitKey: "plugin:project__abc__acme.records",
        rateLimitLabel: "Acme Records",
      })
    );
  });

  it("calls notify with an action that triggers checkForUpdates", () => {
    const checkForUpdatesMock = vi.fn(() => Promise.resolve());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (window.electron as any).update = {
      checkForUpdates: checkForUpdatesMock,
    };

    renderHook(() => useMainProcessToastListener());

    act(() => {
      capturedCallback!({
        type: "error",
        title: "Update failed",
        message: "Network error",
        action: { label: "Retry", ipcChannel: "update:check-for-updates" },
      });
    });

    expect(notifyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        title: "Update failed",
        action: expect.objectContaining({ label: "Retry" }),
      })
    );

    // Click the action button
    const call = notifyMock.mock.calls[0]![0];
    call.action!.onClick();
    expect(checkForUpdatesMock).toHaveBeenCalledTimes(1);
  });

  it("ignores update retry toast actions on Windows Store builds", () => {
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    useDistributionStore.setState({ isWindowsStore: true });
    const checkForUpdatesMock = vi.fn(() => Promise.resolve());
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (window.electron as any).update = {
      checkForUpdates: checkForUpdatesMock,
    };

    renderHook(() => useMainProcessToastListener());

    act(() => {
      capturedCallback!({
        type: "error",
        title: "Update failed",
        message: "Network error",
        action: { label: "Retry", ipcChannel: "update:check-for-updates" },
      });
    });

    const call = notifyMock.mock.calls[0]![0];
    call.action!.onClick();
    expect(checkForUpdatesMock).not.toHaveBeenCalled();
  });

  // The manual-download recovery action on the failed-install toast (#11481).
  // This branch is the boundary that turns a main-process toast payload into a
  // browser navigation, so it must stay pinned to our own origin.
  describe("system:open-external action", () => {
    function mountWithOpenExternal() {
      renderHook(() => useMainProcessToastListener());
      return openExternalMock;
    }

    function clickActionWith(data: string | undefined) {
      act(() => {
        capturedCallback!({
          type: "error",
          title: "Update didn't install",
          message: "Daintree is still on 0.28.1",
          action: { label: "Download manually", ipcChannel: "system:open-external", data },
        });
      });
      const call = notifyMock.mock.calls[notifyMock.mock.calls.length - 1]![0];
      void call.action!.onClick();
    }

    it("opens a trusted https daintree.org URL through the system bridge", () => {
      mountWithOpenExternal();

      clickActionWith("https://daintree.org/download");

      expect(openExternalMock).toHaveBeenCalledTimes(1);
      // Asserts the hook forwards the SAME origin+path it was given, without
      // asserting the literal the main process happens to send today.
      const opened = new URL(openExternalMock.mock.calls[0]![0]);
      expect(opened.protocol).toBe("https:");
      expect(opened.hostname).toBe("daintree.org");
      expect(opened.pathname).toBe("/download");
    });

    it("accepts a daintree.org subdomain but not a lookalike suffix", () => {
      mountWithOpenExternal();

      clickActionWith("https://www.daintree.org/download");
      expect(openExternalMock).toHaveBeenCalledTimes(1);

      clickActionWith("https://notdaintree.org/download");
      clickActionWith("https://daintree.org.evil.test/download");
      // Both lookalikes are refused, so the count is unchanged from the one
      // legitimate subdomain call above.
      expect(openExternalMock).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["the default https port spelled out", "https://daintree.org:443/download"],
      ["an uppercase host", "https://DAINTREE.ORG/download"],
      // Chromium normalizes the backslash to a path separator, so the host is
      // still ours — opening it is correct, not a bypass.
      ["a backslash the parser folds into the path", "https://daintree.org\\@evil.test/download"],
    ])("still opens %s", (_label, data) => {
      mountWithOpenExternal();

      clickActionWith(data);

      expect(openExternalMock).toHaveBeenCalledTimes(1);
      expect(new URL(openExternalMock.mock.calls[0]![0]).hostname).toBe("daintree.org");
    });

    it.each([
      ["missing data", undefined],
      ["a non-URL string", "not a url"],
      ["a protocol-relative URL", "//daintree.org/download"],
      ["plain http", "http://daintree.org/download"],
      ["a javascript: payload", "javascript:alert(1)"],
      ["a file: payload", "file:///etc/passwd"],
      // Host is evil.test — the userinfo only LOOKS like our domain.
      ["a trusted-looking username", "https://daintree.org@evil.test/download"],
      // Host really is ours, so only the credential guard rejects these two.
      ["credentials on a trusted host", "https://evil.test@daintree.org/download"],
      ["a password on a trusted host", "https://u:pw@daintree.org/download"],
      ["a non-default port", "https://daintree.org:8443/download"],
      ["an unrelated host", "https://evil.test/download"],
      ["our domain only in the query", "https://evil.test/?x=daintree.org"],
      ["a punycode homograph", "https://xn--dintree-n1a.org/download"],
      ["a trailing-dot host", "https://daintree.org./download"],
    ])("refuses to open %s", (_label, data) => {
      mountWithOpenExternal();

      clickActionWith(data);

      expect(openExternalMock).not.toHaveBeenCalled();
    });

    it("stays inert when the toast names an unknown ipc channel", () => {
      mountWithOpenExternal();

      act(() => {
        capturedCallback!({
          type: "error",
          message: "Anything",
          action: { label: "Go", ipcChannel: "shell:execute", data: "https://daintree.org" },
        });
      });
      const call = notifyMock.mock.calls[notifyMock.mock.calls.length - 1]![0];
      void call.action!.onClick();

      expect(openExternalMock).not.toHaveBeenCalled();
    });
  });

  it("does not crash when window.electron is undefined", () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    delete (window as any).electron;
    expect(() => renderHook(() => useMainProcessToastListener())).not.toThrow();
  });
});
