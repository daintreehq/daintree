// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { whenPluginUiReady } from "@daintreehq/plugin-ui";
import { act, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { GitHubSettingsTab } from "../components/GitHubSettingsTab";
import { SettingsValidationProvider } from "@/components/Settings/SettingsValidationRegistry";
import { newFineGrainedTokenUrl } from "../../shared/githubHost.js";
import type { ForgeTokenHealthState } from "@shared/types/forge";
import type { ForgeTokenHealthChangedPayload } from "@shared/types/ipc/forge";

vi.mock("../stores/githubConfigStore", () => ({
  useGitHubConfigStore: vi.fn(),
}));

vi.mock("@/services/ActionService", () => ({
  actionService: {
    dispatch: vi.fn(),
  },
}));

vi.mock("@/lib/notify", () => ({ notify: vi.fn() }));
vi.mock("@/utils/logger", () => ({
  logError: vi.fn(),
  logDebug: vi.fn(),
  logInfo: vi.fn(),
  logWarn: vi.fn(),
}));

import { useGitHubConfigStore } from "../stores/githubConfigStore";
import { actionService } from "@/services/ActionService";
import { notify } from "@/lib/notify";
import { _resetHostPlatformForTests, setHostPlatformInfo } from "@/hooks/useHostPlatform";
import { notifyHostResync } from "@/store/hostResyncSignal";

const mockedUseGitHubConfigStore = vi.mocked(useGitHubConfigStore);
const mockedDispatch = vi.mocked(actionService.dispatch);
const mockedNotify = vi.mocked(notify);

const setCredentialMock = vi.fn();
const clearCredentialMock = vi.fn(async () => {});
const getTokenHealthMock = vi.fn(async (): Promise<ForgeTokenHealthState | null> => null);
const healthListeners = new Set<(payload: ForgeTokenHealthChangedPayload) => void>();
const onTokenHealthChangedMock = vi.fn(
  (listener: (payload: ForgeTokenHealthChangedPayload) => void) => {
    healthListeners.add(listener);
    return () => healthListeners.delete(listener);
  }
);

function pushTokenHealth(isUnhealthy: boolean, providerId = "daintree.github.github") {
  act(() => {
    for (const listener of healthListeners) listener({ providerId, isUnhealthy });
  });
}

// Errors render on the token field and again in a visually hidden copy inside
// the actions live region, so the text appears twice by design. Assert the
// visible field error and that the input is flagged invalid.
function expectTokenFieldError(text: RegExp) {
  const matches = screen.getAllByText(text);
  expect(matches.length).toBeGreaterThanOrEqual(1);
  expect(matches.some((el) => !el.classList.contains("sr-only"))).toBe(true);
  expect(screen.getByLabelText(/github personal access token/i).getAttribute("aria-invalid")).toBe(
    "true"
  );
}

function installForgeMocks() {
  window.electron = {
    forge: {
      setCredential: setCredentialMock,
      clearCredential: clearCredentialMock,
      getTokenHealth: getTokenHealthMock,
      onTokenHealthChanged: onTokenHealthChangedMock,
    },
  } as unknown as typeof window.electron;
}

function setupStore(overrides: Record<string, unknown> = {}) {
  mockedUseGitHubConfigStore.mockReturnValue({
    config: { hasToken: false },
    isLoading: false,
    error: null,
    initialize: vi.fn(),
    updateConfig: vi.fn(),
    ...overrides,
  } as ReturnType<typeof useGitHubConfigStore>);
}

beforeAll(() => whenPluginUiReady(), 30_000);

describe("GitHubSettingsTab handleSaveToken", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installForgeMocks();
    setupStore();
  });

  it("saves via forge.setCredential keyed by the canonical GitHub provider id", async () => {
    setCredentialMock.mockResolvedValue({ valid: true, scopes: [] });
    mockedDispatch.mockImplementation(async () => {
      return { ok: true, result: undefined } as never;
    });

    render(
      <SettingsValidationProvider>
        <GitHubSettingsTab />
      </SettingsValidationProvider>
    );

    fireEvent.change(screen.getByLabelText(/github personal access token/i), {
      target: { value: "  ghp_valid_token  " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save token" }));

    await waitFor(() => {
      expect(setCredentialMock).toHaveBeenCalledWith("daintree.github.github", {
        token: "ghp_valid_token",
      });
    });
  });

  it("saves on Enter in the token field, and ignores Enter on an empty field", async () => {
    setCredentialMock.mockResolvedValue({ valid: true, scopes: [] });
    mockedDispatch.mockImplementation(async () => {
      return { ok: true, result: undefined } as never;
    });

    render(
      <SettingsValidationProvider>
        <GitHubSettingsTab />
      </SettingsValidationProvider>
    );

    const input = screen.getByLabelText(/github personal access token/i);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(setCredentialMock).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "ghp_valid_token" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => {
      expect(setCredentialMock).toHaveBeenCalledWith("daintree.github.github", {
        token: "ghp_valid_token",
      });
    });
    expect(setCredentialMock).toHaveBeenCalledTimes(1);
  });

  it("dispatches worktree.refresh after a successful token save so the sidebar re-fetches", async () => {
    setCredentialMock.mockResolvedValue({ valid: true, scopes: [] });
    mockedDispatch.mockImplementation(async () => {
      return { ok: true, result: undefined } as never;
    });

    render(
      <SettingsValidationProvider>
        <GitHubSettingsTab />
      </SettingsValidationProvider>
    );

    fireEvent.change(screen.getByLabelText(/github personal access token/i), {
      target: { value: "ghp_valid_token" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save token" }));

    await waitFor(() => {
      expect(mockedDispatch).toHaveBeenCalledWith(
        "worktree.refresh",
        undefined,
        expect.objectContaining({ source: "user" })
      );
    });

    expect(mockedDispatch).not.toHaveBeenCalledWith(
      "worktree.refreshPullRequests",
      expect.anything(),
      expect.anything()
    );
  });

  it("does not dispatch worktree.refresh when token validation fails", async () => {
    setCredentialMock.mockResolvedValue({ valid: false, scopes: [], error: "Invalid token" });
    mockedDispatch.mockImplementation(async () => {
      return { ok: true, result: undefined } as never;
    });

    render(
      <SettingsValidationProvider>
        <GitHubSettingsTab />
      </SettingsValidationProvider>
    );

    fireEvent.change(screen.getByLabelText(/github personal access token/i), {
      target: { value: "ghp_invalid" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save token" }));

    await waitFor(() => {
      expectTokenFieldError(/invalid token/i);
    });

    expect(mockedDispatch).not.toHaveBeenCalledWith(
      "worktree.refresh",
      expect.anything(),
      expect.anything()
    );
    expect(mockedDispatch).not.toHaveBeenCalledWith(
      "worktree.refreshPullRequests",
      expect.anything(),
      expect.anything()
    );
  });

  it("shows inline error on IPC failure without firing notify", async () => {
    setCredentialMock.mockRejectedValue(new Error("IPC down"));
    mockedDispatch.mockImplementation(async () => {
      return { ok: true, result: undefined } as never;
    });

    render(
      <SettingsValidationProvider>
        <GitHubSettingsTab />
      </SettingsValidationProvider>
    );

    fireEvent.change(screen.getByLabelText(/github personal access token/i), {
      target: { value: "ghp_token" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save token" }));

    await waitFor(() => {
      expectTokenFieldError(/couldn't save token/i);
    });

    expect(mockedNotify).not.toHaveBeenCalled();
  });

  it("clears via forge.clearCredential keyed by the canonical GitHub provider id", async () => {
    setupStore({ config: { hasToken: true } });
    mockedDispatch.mockImplementation(async () => {
      return { ok: true, result: undefined } as never;
    });

    render(
      <SettingsValidationProvider>
        <GitHubSettingsTab />
      </SettingsValidationProvider>
    );

    fireEvent.click(screen.getByRole("button", { name: "Clear token" }));

    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Clear the GitHub token?")).toBeTruthy();
    expect(clearCredentialMock).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Clear token" }));

    await waitFor(() => {
      expect(clearCredentialMock).toHaveBeenCalledWith("daintree.github.github");
    });
  });

  it("shows inline error when token validation IPC fails", async () => {
    mockedDispatch.mockImplementation(async (actionId: string) => {
      if (actionId === "forge.validateToken") {
        return { ok: false, error: { message: "IPC down" } } as never;
      }
      return { ok: true, result: undefined } as never;
    });

    render(
      <SettingsValidationProvider>
        <GitHubSettingsTab />
      </SettingsValidationProvider>
    );

    fireEvent.change(screen.getByLabelText(/github personal access token/i), {
      target: { value: "ghp_token" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Test token" }));

    await waitFor(() => {
      expectTokenFieldError(/couldn't validate token/i);
    });

    expect(mockedNotify).not.toHaveBeenCalled();
  });

  it("Test button dispatches forge.validateToken with the GitHub provider id so a non-GitHub default cannot reroute the call (#9985)", async () => {
    mockedDispatch.mockImplementation(async (actionId: string, args: unknown) => {
      if (actionId === "forge.validateToken") {
        return {
          ok: true,
          result: { valid: true, scopes: ["repo"], error: undefined },
        } as never;
      }
      // Defensive — make the assertion message below specific to the test id
      void args;
      return { ok: true, result: undefined } as never;
    });

    render(
      <SettingsValidationProvider>
        <GitHubSettingsTab />
      </SettingsValidationProvider>
    );

    fireEvent.change(screen.getByLabelText(/github personal access token/i), {
      target: { value: "  ghp_typed_token  " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Test token" }));

    await waitFor(() => {
      expect(mockedDispatch).toHaveBeenCalledWith(
        "forge.validateToken",
        expect.objectContaining({
          providerId: "daintree.github.github",
          token: "ghp_typed_token",
        }),
        expect.objectContaining({ source: "user" })
      );
    });

    await waitFor(() => {
      expect(screen.getByText(/token works — not saved yet/i)).toBeTruthy();
    });
  });
});

describe("GitHubSettingsTab in a window attached to another host", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installForgeMocks();
  });

  const renderTab = () =>
    render(
      <SettingsValidationProvider>
        <GitHubSettingsTab />
      </SettingsValidationProvider>
    );

  it("says GitHub isn't connected on that host, and names it when it is", () => {
    window.__DAINTREE_HOST_ID__ = { id: "studio" };
    setHostPlatformInfo({ hostName: "studio-01" });
    try {
      setupStore();
      const { unmount } = renderTab();
      expect(screen.getByText("GitHub isn't connected on studio-01")).toBeTruthy();
      unmount();
      setupStore({ config: { hasToken: true, username: "greg" } });
      renderTab();
      expect(screen.getByText("Token saved for @greg on studio-01")).toBeTruthy();
    } finally {
      delete window.__DAINTREE_HOST_ID__;
      _resetHostPlatformForTests();
    }
  });

  it("keeps the local wording in a local window", () => {
    setupStore();
    renderTab();
    expect(screen.getByText("No token saved")).toBeTruthy();
  });
});

describe("GitHubSettingsTab token status", () => {
  const REJECTED: ForgeTokenHealthState = { status: "unhealthy", tokenVersion: 1, checkedAt: 1 };

  beforeEach(() => {
    vi.clearAllMocks();
    healthListeners.clear();
    getTokenHealthMock.mockReset().mockResolvedValue(null);
    installForgeMocks();
    setupStore({ config: { hasToken: true, username: "greg" } });
  });

  const renderTab = () =>
    render(
      <SettingsValidationProvider>
        <GitHubSettingsTab />
      </SettingsValidationProvider>
    );

  const saveToken = (token: string) => {
    fireEvent.change(screen.getByLabelText(/github personal access token/i), {
      target: { value: token },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save token" }));
  };

  it("says GitHub rejected the token when it opens on one", async () => {
    getTokenHealthMock.mockResolvedValue(REJECTED);
    renderTab();

    expect(await screen.findByText("GitHub rejected the token for @greg")).toBeTruthy();
    expect(screen.queryByText(/token saved/i)).toBeNull();
    expect(getTokenHealthMock).toHaveBeenCalledWith({ providerId: "daintree.github.github" });
  });

  it("follows a rejection while open, and goes back once the token works", () => {
    renderTab();
    expect(screen.getByText("Token saved for @greg")).toBeTruthy();

    pushTokenHealth(true);
    expect(screen.getByText("GitHub rejected the token for @greg")).toBeTruthy();

    pushTokenHealth(false);
    expect(screen.getByText("Token saved for @greg")).toBeTruthy();
  });

  it("names the host whose token was rejected", () => {
    window.__DAINTREE_HOST_ID__ = { id: "studio" };
    setHostPlatformInfo({ hostName: "studio-01" });
    try {
      renderTab();
      pushTokenHealth(true);
      expect(screen.getByText("GitHub rejected the token for @greg on studio-01")).toBeTruthy();
    } finally {
      delete window.__DAINTREE_HOST_ID__;
      _resetHostPlatformForTests();
    }
  });

  it("ignores another forge's rejected token", () => {
    renderTab();
    pushTokenHealth(true, "daintree.gitlab.gitlab");
    expect(screen.getByText("Token saved for @greg")).toBeTruthy();
  });

  it("keeps a pushed state over a slower first read", async () => {
    let answer!: (state: ForgeTokenHealthState) => void;
    getTokenHealthMock.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    renderTab();
    pushTokenHealth(false);
    await act(async () => answer(REJECTED));
    expect(screen.getByText("Token saved for @greg")).toBeTruthy();
  });

  it("goes back as soon as a new token is saved, before the next probe answers", async () => {
    getTokenHealthMock.mockResolvedValue(REJECTED);
    setCredentialMock.mockResolvedValue({ valid: true, scopes: [], account: "greg" });
    mockedDispatch.mockResolvedValue({ ok: true, result: undefined } as never);
    renderTab();
    await screen.findByText("GitHub rejected the token for @greg");

    saveToken("ghp_working");
    expect(await screen.findByText("Token saved for @greg")).toBeTruthy();
  });

  it("keeps the rejection when the replacement is refused too", async () => {
    getTokenHealthMock.mockResolvedValue(REJECTED);
    setCredentialMock.mockResolvedValue({ valid: false, scopes: [], error: "Invalid token" });
    renderTab();
    await screen.findByText("GitHub rejected the token for @greg");

    saveToken("ghp_bad");
    await waitFor(() => expectTokenFieldError(/invalid token/i));
    expect(screen.getByText("GitHub rejected the token for @greg")).toBeTruthy();
  });

  it("reads again when a host's link comes back, since a push may have been lost", async () => {
    renderTab();
    expect(screen.getByText("Token saved for @greg")).toBeTruthy();

    getTokenHealthMock.mockResolvedValue(REJECTED);
    act(() => notifyHostResync());
    expect(await screen.findByText("GitHub rejected the token for @greg")).toBeTruthy();
  });

  it("says no token is saved once a rejected one is cleared", () => {
    setupStore({ config: { hasToken: false } });
    renderTab();
    pushTokenHealth(true);
    expect(screen.getByText("No token saved")).toBeTruthy();
  });

  it("stops listening when it closes", () => {
    const { unmount } = renderTab();
    expect(healthListeners.size).toBe(1);
    unmount();
    expect(healthListeners.size).toBe(0);
  });
});

describe("GitHubSettingsTab accessibility", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    setupStore();
    // Validation and save never resolve, pinning the loading state for the
    // aria-busy assertions.
    mockedDispatch.mockImplementation(() => new Promise(() => {}));
    window.electron = {
      forge: {
        setCredential: vi.fn(() => new Promise(() => {})),
        clearCredential: vi.fn(() => new Promise(() => {})),
        getTokenHealth: getTokenHealthMock,
        onTokenHealthChanged: onTokenHealthChangedMock,
      },
    } as unknown as typeof window.electron;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("password input has an accessible name and autoComplete", () => {
    render(
      <SettingsValidationProvider>
        <GitHubSettingsTab />
      </SettingsValidationProvider>
    );
    const input = screen.getByLabelText(/github personal access token/i);
    expect(input).toBeTruthy();
    expect(input.getAttribute("type")).toBe("password");
    expect(input.getAttribute("autocomplete")).toBe("new-password");
  });

  it("Test button shows aria-busy=true and retains accessible name during loading", () => {
    render(
      <SettingsValidationProvider>
        <GitHubSettingsTab />
      </SettingsValidationProvider>
    );
    const input = screen.getByLabelText(/github personal access token/i);
    fireEvent.change(input, { target: { value: "ghp_test123" } });

    const testBtn = screen.getByRole("button", { name: "Test token" });
    fireEvent.click(testBtn);

    const busyBtn = screen.getByRole("button", { name: "Test token" });
    expect(busyBtn.getAttribute("aria-busy")).toBe("true");

    const spinnerSvgs = busyBtn.querySelectorAll("svg");
    expect(spinnerSvgs.length).toBeGreaterThan(0);
    for (const svg of spinnerSvgs) {
      expect(svg.getAttribute("aria-hidden")).toBe("true");
    }
  });

  it("Save button shows aria-busy=true and retains accessible name during loading", () => {
    render(
      <SettingsValidationProvider>
        <GitHubSettingsTab />
      </SettingsValidationProvider>
    );
    const input = screen.getByLabelText(/github personal access token/i);
    fireEvent.change(input, { target: { value: "ghp_test123" } });

    const saveBtn = screen.getByRole("button", { name: "Save token" });
    fireEvent.click(saveBtn);

    const busyBtn = screen.getByRole("button", { name: "Save token" });
    expect(busyBtn.getAttribute("aria-busy")).toBe("true");

    const spinnerSvgs = busyBtn.querySelectorAll("svg");
    expect(spinnerSvgs.length).toBeGreaterThan(0);
    for (const svg of spinnerSvgs) {
      expect(svg.getAttribute("aria-hidden")).toBe("true");
    }
  });

  it("Create classic token opens GitHub with the classic scopes", () => {
    render(
      <SettingsValidationProvider>
        <GitHubSettingsTab />
      </SettingsValidationProvider>
    );
    const btn = screen.getByRole("button", { name: "Create classic token" });
    fireEvent.click(btn);

    expect(actionService.dispatch).toHaveBeenCalledTimes(1);
    expect(actionService.dispatch).toHaveBeenCalledWith(
      "system.openExternal",
      {
        url: "https://github.com/settings/tokens/new?scopes=repo,read:org&description=Daintree",
      },
      { source: "user" }
    );
  });

  it("Create fine-grained token opens GitHub's fine-grained page with Daintree's permissions", () => {
    render(
      <SettingsValidationProvider>
        <GitHubSettingsTab />
      </SettingsValidationProvider>
    );
    fireEvent.click(screen.getByRole("button", { name: "Create fine-grained token" }));

    expect(actionService.dispatch).toHaveBeenCalledTimes(1);
    expect(actionService.dispatch).toHaveBeenCalledWith(
      "system.openExternal",
      { url: newFineGrainedTokenUrl() },
      { source: "user" }
    );
  });
});
