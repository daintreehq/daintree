// @vitest-environment jsdom
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { render, screen, cleanup, act, fireEvent } from "@testing-library/react";

vi.mock("@/services/ActionService", () => ({
  actionService: {
    dispatch: vi.fn().mockResolvedValue({ ok: true, result: undefined }),
  },
}));

vi.mock("@/utils/logger", () => ({
  logError: vi.fn(),
  logDebug: vi.fn(),
  logInfo: vi.fn(),
  logWarn: vi.fn(),
}));

import { GlobalBannerCoordinator } from "../GlobalBannerCoordinator";
import { usePanelStore } from "@/store/panelStore";
import { useSafeModeStore } from "@/store/safeModeStore";
import { useRestoreConfirmationStore } from "@/store/restoreConfirmationStore";
import { useForgeProviderHealthStore } from "@/store/forgeProviderHealthStore";
import { useCloudSyncBannerStore } from "@/store/cloudSyncBannerStore";
import { useOnlineOnlyFilesStore } from "@/store/onlineOnlyFilesStore";
import { useProjectPluginStore } from "@/store/projectPluginStore";
import { useRosettaBannerStore } from "@/store/rosettaBannerStore";
import { useHostMemoryPauseStore } from "@/store/hostMemoryPauseStore";
import { HOST_MEMORY_PAUSE_COPY } from "@/lib/hostMemoryPauseCopy";
import { getCloudSyncWarningCopy } from "@/utils/cloudSyncWarningCopy";
import { useMissingPrerequisiteStore } from "@/store/missingPrerequisiteStore";
import { useGlobalBannerDismissalStore } from "@/store/globalBannerDismissalStore";
import { useHostConnectionStore } from "@/store/hostConnectionStore";
import { _resetDriveLeaseBannerForTesting, seedDriveLeaseView } from "../driveLeaseState";
import type { PrerequisiteCheckResult } from "@shared/types";

function missingGit(overrides: Partial<PrerequisiteCheckResult> = {}): PrerequisiteCheckResult {
  return {
    tool: "git",
    label: "Git",
    available: false,
    unavailableReason: "not-found",
    version: null,
    severity: "fatal",
    meetsMinVersion: false,
    ...overrides,
  };
}

const PROVIDER_ID = "daintree.github.github";

// These cases assert which banner wins the slot, not its wording — resolve the
// title from the copy module so rewording can't churn the routing tests.
const cloudSyncTitle = getCloudSyncWarningCopy("Dropbox").title;

function setForgeTokenUnhealthy(value: boolean) {
  const store = useForgeProviderHealthStore.getState();
  store.setTokenUnhealthy(PROVIDER_ID, value);
  store.setProviderMeta(PROVIDER_ID, { providerName: "GitHub", pluginId: "daintree.github" });
}

// MissingPrerequisiteBanner probes for a package manager on mount whenever it
// has an install block to offer. Installed per test rather than once for the
// file: the caption-strip blocks below swap in their own window.electron and
// delete it on teardown, which would otherwise strip this stub for every test
// that runs after them.
function installBaseElectronStub() {
  Object.defineProperty(window, "electron", {
    writable: true,
    configurable: true,
    value: {
      system: {
        checkCommand: vi.fn().mockResolvedValue(false),
        onAgentInstallProgress: vi.fn().mockReturnValue(() => {}),
        installAgent: vi.fn(),
        healthCheck: vi.fn().mockResolvedValue({ prerequisites: [], allRequired: true }),
      },
    },
  });
}

beforeAll(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
});

function resetStores() {
  useProjectPluginStore.getState().reset();
  usePanelStore.setState({
    backendStatus: "connected",
    lastCrashType: null,
    watchdogStatus: "active",
    watchdogDisabledInfo: null,
  });
  useSafeModeStore.setState({
    safeMode: false,
    dismissed: false,
    crashCount: undefined,
    skippedPanelCount: undefined,
    lastCrashAt: undefined,
  });
  useRestoreConfirmationStore.setState({ visible: false, suspectCount: 0, crashCount: 0 });
  useForgeProviderHealthStore.setState({ providers: {} });
  useCloudSyncBannerStore.setState({ service: null, projectId: null });
  useOnlineOnlyFilesStore.getState().reset();
  useRosettaBannerStore.setState({ visible: false });
  useGlobalBannerDismissalStore.setState({ dismissed: new Set() });
  useMissingPrerequisiteStore.setState({
    missing: [],
    dismissed: false,
    inlineSurfaceCount: 0,
    install: null,
  });
}

beforeEach(() => {
  installBaseElectronStub();
  resetStores();
  cleanup();
});

afterEach(() => {
  if (vi.isFakeTimers()) {
    vi.useRealTimers();
  }
});

describe("GlobalBannerCoordinator", () => {
  it("renders nothing when no recovery state is active", () => {
    const { container } = render(<GlobalBannerCoordinator />);
    expect(container.firstChild).toBeNull();
  });

  it("puts a remote window's lost host link above a backend crash", () => {
    usePanelStore.setState({ backendStatus: "disconnected", lastCrashType: null });
    useHostConnectionStore.setState({
      hostId: "studio-01",
      hostName: "studio-01",
      everConnected: true,
      connection: { status: "unreachable", lastSeenAt: null, detail: null },
    });
    vi.useFakeTimers();
    render(<GlobalBannerCoordinator />);
    // Inside the settle window it holds the slot and shows nothing.
    expect(screen.queryByText("studio-01 is unreachable")).toBeNull();
    expect(screen.queryByText("Terminal service crashed")).toBeNull();
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(screen.getByText("studio-01 is unreachable")).toBeTruthy();
    expect(screen.queryByText("Terminal service crashed")).toBeNull();
    useHostConnectionStore.getState().reset();
  });

  const remoteHolder = {
    leaseId: 3,
    endpointId: "remote-1",
    clientId: "client-2",
    clientName: "greg-mbp",
    isHostLocal: false,
    acquiredAt: 1,
  };

  it("shows a remote window who has control below a backend crash but above the watchdog", () => {
    window.__DAINTREE_HOST_ID__ = { id: "studio-01" };
    seedDriveLeaseView({
      projectId: "p1",
      holder: remoteHolder,
      drivingHere: false,
      isHolderEndpoint: false,
      viewerIsHostLocal: false,
    });
    try {
      usePanelStore.setState({ watchdogStatus: "disabled" });
      render(<GlobalBannerCoordinator />);
      expect(screen.getByText(/^greg-mbp has control\./)).toBeTruthy();
      expect(screen.queryByText("Crash watchdog disabled")).toBeNull();

      // Still mounted, so the lease is still there when the crash lands over it.
      act(() => usePanelStore.setState({ backendStatus: "disconnected", lastCrashType: null }));
      expect(screen.getByText("Terminal service crashed")).toBeTruthy();
      expect(screen.queryByText(/^greg-mbp has control\./)).toBeNull();
    } finally {
      _resetDriveLeaseBannerForTesting();
      delete (window as { __DAINTREE_HOST_ID__?: unknown }).__DAINTREE_HOST_ID__;
    }
  });

  it("leaves the slot to the next banner on the host's own screen, whose toolbar says who has control", () => {
    seedDriveLeaseView({
      projectId: "p1",
      holder: remoteHolder,
      drivingHere: false,
      isHolderEndpoint: false,
      viewerIsHostLocal: true,
    });
    try {
      usePanelStore.setState({ watchdogStatus: "disabled" });
      render(<GlobalBannerCoordinator />);
      expect(screen.queryByText(/^greg-mbp has control\./)).toBeNull();
      expect(screen.getByText("Crash watchdog disabled")).toBeTruthy();
    } finally {
      _resetDriveLeaseBannerForTesting();
    }
  });

  it("never shows a host banner in a window that runs on this machine", () => {
    useHostConnectionStore.setState({
      hostId: null,
      connection: { status: "unreachable", lastSeenAt: null, detail: null },
    });
    const { container } = render(<GlobalBannerCoordinator />);
    expect(container.firstChild).toBeNull();
    useHostConnectionStore.getState().reset();
  });

  it("leaves global chrome empty when project plugins need a trust decision", () => {
    const { container } = render(<GlobalBannerCoordinator />);
    act(() => {
      useProjectPluginStore.getState().openPrompt({
        projectId: "proj-a",
        plugins: [{ id: "acme.dashboard", displayName: "Acme Dashboard" }],
      });
    });
    expect(useProjectPluginStore.getState().prompt).not.toBeNull();
    expect(container.firstChild).toBeNull();
  });

  it("renders only the host crash banner when all three states are active", () => {
    usePanelStore.setState({ backendStatus: "disconnected", lastCrashType: "UNKNOWN_CRASH" });
    useSafeModeStore.setState({ safeMode: true, dismissed: false });
    useRestoreConfirmationStore.setState({ visible: true, suspectCount: 0, crashCount: 1 });

    render(<GlobalBannerCoordinator />);

    expect(screen.getByText("Terminal service crashed")).toBeTruthy();
    expect(screen.queryByText("Safe mode — panels weren't restored")).toBeNull();
    expect(screen.queryByText(/Session recovered after unexpected exit/)).toBeNull();
  });

  it("renders the safe mode banner when host is connected and safe mode is active", () => {
    useSafeModeStore.setState({ safeMode: true, dismissed: false });
    useRestoreConfirmationStore.setState({ visible: true, suspectCount: 0, crashCount: 1 });

    render(<GlobalBannerCoordinator />);

    expect(screen.getByText("Safe mode — panels weren't restored")).toBeTruthy();
    expect(screen.queryByText(/Session recovered after unexpected exit/)).toBeNull();
  });

  it("treats a dismissed safe mode as inactive and promotes restore", () => {
    useSafeModeStore.setState({ safeMode: true, dismissed: true });
    useRestoreConfirmationStore.setState({ visible: true, suspectCount: 0, crashCount: 1 });

    render(<GlobalBannerCoordinator />);

    expect(screen.getByText("Session recovered after unexpected exit")).toBeTruthy();
    expect(screen.queryByText("Safe mode — panels weren't restored")).toBeNull();
  });

  it("starts the restore auto-dismiss timer fresh after promotion from suppressed", () => {
    vi.useFakeTimers();
    usePanelStore.setState({ backendStatus: "disconnected", lastCrashType: "UNKNOWN_CRASH" });
    useRestoreConfirmationStore.setState({ visible: true, suspectCount: 0, crashCount: 1 });

    render(<GlobalBannerCoordinator />);

    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(useRestoreConfirmationStore.getState().visible).toBe(true);

    act(() => {
      usePanelStore.setState({ backendStatus: "connected", lastCrashType: null });
    });

    act(() => {
      vi.advanceTimersByTime(9_999);
    });
    expect(useRestoreConfirmationStore.getState().visible).toBe(true);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(useRestoreConfirmationStore.getState().visible).toBe(false);
  });

  it("switches from restore to safe mode reactively via store subscription", async () => {
    useRestoreConfirmationStore.setState({ visible: true, suspectCount: 0, crashCount: 1 });
    render(<GlobalBannerCoordinator />);
    expect(screen.getByText("Session recovered after unexpected exit")).toBeTruthy();

    act(() => {
      useSafeModeStore.setState({ safeMode: true, dismissed: false });
    });

    expect(await screen.findByText("Safe mode — panels weren't restored")).toBeTruthy();
    expect(screen.queryByText(/Session recovered after unexpected exit/)).toBeNull();
  });

  it("drains the stack: host-crash -> safe-mode -> restore with a fresh timer each step", () => {
    vi.useFakeTimers();
    usePanelStore.setState({ backendStatus: "disconnected", lastCrashType: "UNKNOWN_CRASH" });
    useSafeModeStore.setState({ safeMode: true, dismissed: false });
    useRestoreConfirmationStore.setState({ visible: true, suspectCount: 0, crashCount: 1 });

    render(<GlobalBannerCoordinator />);

    expect(screen.getByText("Terminal service crashed")).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(useRestoreConfirmationStore.getState().visible).toBe(true);

    act(() => {
      usePanelStore.setState({ backendStatus: "connected", lastCrashType: null });
    });
    expect(screen.getByText("Safe mode — panels weren't restored")).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(useRestoreConfirmationStore.getState().visible).toBe(true);

    act(() => {
      useSafeModeStore.setState({ dismissed: true });
    });
    expect(screen.getByText("Session recovered after unexpected exit")).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(useRestoreConfirmationStore.getState().visible).toBe(false);
  });

  it("does not auto-dismiss a suspect-count restore after promotion", () => {
    vi.useFakeTimers();
    usePanelStore.setState({ backendStatus: "disconnected", lastCrashType: "UNKNOWN_CRASH" });
    useRestoreConfirmationStore.setState({ visible: true, suspectCount: 2, crashCount: 1 });

    render(<GlobalBannerCoordinator />);

    act(() => {
      usePanelStore.setState({ backendStatus: "connected", lastCrashType: null });
    });

    act(() => {
      vi.advanceTimersByTime(30_000);
    });

    expect(useRestoreConfirmationStore.getState().visible).toBe(true);
  });

  it("documents Doherty-gated recovering behavior: nothing shown for <400ms, then host-crash recovering banner", () => {
    vi.useFakeTimers();
    usePanelStore.setState({ backendStatus: "recovering" });
    useSafeModeStore.setState({ safeMode: true, dismissed: false });

    const { container } = render(<GlobalBannerCoordinator />);

    expect(container.firstChild).toBeNull();
    expect(screen.queryByText("Safe mode — panels weren't restored")).toBeNull();

    act(() => {
      vi.advanceTimersByTime(400);
    });

    expect(screen.getByText("Terminal service restarting")).toBeTruthy();
    expect(screen.queryByText("Safe mode — panels weren't restored")).toBeNull();
  });

  it("suppresses cloud-sync while the watchdog is disabled", () => {
    usePanelStore.setState({ watchdogStatus: "disabled" });
    useCloudSyncBannerStore.setState({ service: "Dropbox", projectId: "p1" });

    render(<GlobalBannerCoordinator />);

    expect(screen.getByText("Crash watchdog disabled")).toBeTruthy();
    expect(screen.queryByText(cloudSyncTitle)).toBeNull();
  });

  it("claims no global banner for an unhealthy forge token", () => {
    // A rejected token points at the forge pill instead (#12831).
    setForgeTokenUnhealthy(true);

    const { container } = render(<GlobalBannerCoordinator />);

    expect(container.firstChild).toBeNull();
  });

  it("lets a dismissed watchdog warning yield the slot, and shows it again on the next disable", () => {
    usePanelStore.setState({
      watchdogStatus: "disabled",
      watchdogDisabledInfo: { attemptCount: 3, lastExitCode: null, timestamp: 0 },
    });
    useCloudSyncBannerStore.setState({ service: "Dropbox", projectId: "p1" });

    render(<GlobalBannerCoordinator />);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss watchdog warning" }));
    expect(screen.queryByText("Crash watchdog disabled")).toBeNull();
    expect(screen.getByText("Project in a cloud folder")).toBeTruthy();

    act(() => {
      usePanelStore.setState({ watchdogStatus: "active", watchdogDisabledInfo: null });
    });
    act(() => {
      usePanelStore.setState({
        watchdogStatus: "disabled",
        watchdogDisabledInfo: { attemptCount: 1, lastExitCode: null, timestamp: 1 },
      });
    });
    expect(screen.getByText("Crash watchdog disabled")).toBeTruthy();
  });

  it("leaves the slot to cloud sync when a forge token is also unhealthy", () => {
    setForgeTokenUnhealthy(true);
    useCloudSyncBannerStore.setState({ service: "Dropbox", projectId: "p1" });

    render(<GlobalBannerCoordinator />);

    expect(screen.getByText(cloudSyncTitle)).toBeTruthy();
    expect(screen.queryByText("GitHub token rejected")).toBeNull();
  });

  it("suppresses cloud-sync while restore is active", () => {
    useRestoreConfirmationStore.setState({ visible: true, suspectCount: 0, crashCount: 1 });
    useCloudSyncBannerStore.setState({ service: "Dropbox", projectId: "p1" });

    render(<GlobalBannerCoordinator />);

    expect(screen.getByText("Session recovered after unexpected exit")).toBeTruthy();
    expect(screen.queryByText(cloudSyncTitle)).toBeNull();
  });

  it("suppresses every lower-priority banner when the host has crashed", () => {
    usePanelStore.setState({ backendStatus: "disconnected", lastCrashType: "UNKNOWN_CRASH" });
    useCloudSyncBannerStore.setState({ service: "Dropbox", projectId: "p1" });

    render(<GlobalBannerCoordinator />);

    expect(screen.getByText("Terminal service crashed")).toBeTruthy();
    expect(screen.queryByText(cloudSyncTitle)).toBeNull();
  });

  describe("online-only files", () => {
    const onlineOnlyTitle = "Some files aren't downloaded yet";
    const counts = (files: number) => ({ files, directories: 0, complete: true });
    const report = (git: number | null, workingTree: number | null, revision = 1) => {
      useOnlineOnlyFilesStore.setState({
        phase: "answered",
        revision,
        files: {
          projectId: "p1",
          service: "Dropbox",
          revision,
          git: git === null ? null : counts(git),
          workingTree: workingTree === null ? null : counts(workingTree),
        },
      });
    };

    beforeEach(() => {
      useCloudSyncBannerStore.setState({ service: "Dropbox", projectId: "p1" });
    });

    it("takes the slot from cloud sync while anything is outstanding", () => {
      report(5, 0);
      render(<GlobalBannerCoordinator />);

      expect(screen.getByText(onlineOnlyTitle)).toBeTruthy();
      expect(screen.queryByText(cloudSyncTitle)).toBeNull();
    });

    it("takes the slot for project files alone, and for folders alone", () => {
      report(0, 5);
      const { unmount } = render(<GlobalBannerCoordinator />);
      expect(screen.getByText(onlineOnlyTitle)).toBeTruthy();
      expect(screen.queryByText(cloudSyncTitle)).toBeNull();
      unmount();

      useOnlineOnlyFilesStore.setState({
        files: {
          projectId: "p1",
          service: "Dropbox",
          revision: 2,
          git: counts(0),
          workingTree: { files: 0, directories: 2, complete: true },
        },
      });
      render(<GlobalBannerCoordinator />);
      expect(screen.getByText(onlineOnlyTitle)).toBeTruthy();
    });

    it("clears project files by itself too, and keeps a dismissal until then", () => {
      report(0, 5);
      render(<GlobalBannerCoordinator />);
      fireEvent.click(screen.getByRole("button", { name: "Dismiss online-only files notice" }));
      expect(screen.queryByText(onlineOnlyTitle)).toBeNull();
      expect(screen.queryByText(cloudSyncTitle)).toBeNull();

      act(() => report(0, 4, 2));
      expect(screen.queryByText(onlineOnlyTitle)).toBeNull();

      act(() => report(0, 0, 3));
      expect(screen.getByText(cloudSyncTitle)).toBeTruthy();

      act(() => report(0, 3, 4));
      expect(screen.getByText(onlineOnlyTitle)).toBeTruthy();
    });

    it("shows even after the cloud warning was turned off for the project", () => {
      useCloudSyncBannerStore.setState({ service: null, projectId: null });
      report(5, 0);
      render(<GlobalBannerCoordinator />);

      expect(screen.getByText(onlineOnlyTitle)).toBeTruthy();
    });

    it("yields to a recovery banner", () => {
      usePanelStore.setState({ watchdogStatus: "disabled" });
      report(5, 0);
      render(<GlobalBannerCoordinator />);

      expect(screen.getByText("Crash watchdog disabled")).toBeTruthy();
      expect(screen.queryByText(onlineOnlyTitle)).toBeNull();
    });

    it("clears by itself at zero, leaving exactly today's banner", () => {
      report(5, 0);
      render(<GlobalBannerCoordinator />);

      act(() => report(0, 0, 2));

      expect(screen.queryByText(onlineOnlyTitle)).toBeNull();
      expect(screen.getByText(cloudSyncTitle)).toBeTruthy();
    });

    it("clears to nothing for a project with no cloud warning to return to", () => {
      useCloudSyncBannerStore.setState({ service: null, projectId: null });
      report(5, 0);
      render(<GlobalBannerCoordinator />);

      act(() => report(0, 0, 2));

      expect(screen.queryByText(onlineOnlyTitle)).toBeNull();
      expect(screen.queryByRole("status")).toBeNull();
    });

    it("doesn't flash the cloud warning while the first walk is out", () => {
      useOnlineOnlyFilesStore.getState().ask();
      render(<GlobalBannerCoordinator />);
      expect(screen.queryByText(cloudSyncTitle)).toBeNull();

      act(() => report(null, null));
      expect(screen.queryByText(cloudSyncTitle)).toBeNull();

      act(() => report(5, null, 2));
      expect(screen.getByText(onlineOnlyTitle)).toBeTruthy();
    });

    it("shows the cloud warning as today once a walk finds everything downloaded", () => {
      useOnlineOnlyFilesStore.getState().ask();
      render(<GlobalBannerCoordinator />);

      act(() => report(0, 0));

      expect(screen.getByText(cloudSyncTitle)).toBeTruthy();
    });

    it("shows the cloud warning as today where none of this applies", () => {
      useOnlineOnlyFilesStore.getState().ask();
      render(<GlobalBannerCoordinator />);

      act(() => useOnlineOnlyFilesStore.getState().answer(null));

      expect(screen.getByText(cloudSyncTitle)).toBeTruthy();
    });

    it("doesn't hand a dismissed notice's slot to advice to move the project", () => {
      report(5, 0);
      render(<GlobalBannerCoordinator />);

      fireEvent.click(screen.getByRole("button", { name: "Dismiss online-only files notice" }));

      expect(screen.queryByText(onlineOnlyTitle)).toBeNull();
      expect(screen.queryByText(cloudSyncTitle)).toBeNull();
    });

    it("stays dismissed as the count falls, and returns for a later batch", () => {
      report(5, 0);
      render(<GlobalBannerCoordinator />);
      fireEvent.click(screen.getByRole("button", { name: "Dismiss online-only files notice" }));

      act(() => report(2, 0, 2));
      expect(screen.queryByText(onlineOnlyTitle)).toBeNull();

      act(() => report(0, 0, 3));
      act(() => report(4, 0, 4));
      expect(screen.getByText(onlineOnlyTitle)).toBeTruthy();
    });
  });

  it("renders the Rosetta banner when only the translation warning is active", () => {
    useRosettaBannerStore.setState({ visible: true });

    render(<GlobalBannerCoordinator />);

    expect(screen.getByText("Running under Rosetta")).toBeTruthy();
  });

  it("prefers cloud sync over the Rosetta warning when both are active", () => {
    useCloudSyncBannerStore.setState({ service: "Dropbox", projectId: "p1" });
    useRosettaBannerStore.setState({ visible: true });

    render(<GlobalBannerCoordinator />);

    expect(screen.getByText(cloudSyncTitle)).toBeTruthy();
    expect(screen.queryByText("Running under Rosetta")).toBeNull();
  });
});

/**
 * Issue #11766. The Windows caption strip is painted by the OS above every
 * WebContentsView, so main has to be told which banner severity currently sits
 * under it — otherwise the strip keeps the canvas colour and reads as a pale
 * rectangle punched into a tinted banner.
 */
describe("GlobalBannerCoordinator caption-strip reporting", () => {
  let setBannerSeverity: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    setBannerSeverity = vi.fn().mockResolvedValue(undefined);
    (window as unknown as { electron?: unknown }).electron = {
      windowChrome: { setBannerSeverity },
    };
  });

  afterEach(() => {
    delete (window as unknown as { electron?: unknown }).electron;
  });

  it("reports the severity of the banner actually on screen", () => {
    useCloudSyncBannerStore.setState({ service: "Dropbox", projectId: "p1" });

    render(<GlobalBannerCoordinator />);

    expect(setBannerSeverity).toHaveBeenCalledWith({ severity: "warning" });
  });

  it("reports the winning banner's severity, not the suppressed one's", () => {
    // Host crash (error) outranks cloud sync (warning); the strip must follow
    // whichever banner actually renders.
    usePanelStore.setState({ backendStatus: "disconnected", lastCrashType: "UNKNOWN_CRASH" });
    useCloudSyncBannerStore.setState({ service: "Dropbox", projectId: "p1" });

    render(<GlobalBannerCoordinator />);

    expect(setBannerSeverity).toHaveBeenCalledWith({ severity: "error" });
    expect(setBannerSeverity).not.toHaveBeenCalledWith({ severity: "warning" });
  });

  it("asserts an empty band rather than staying silent", () => {
    // A project view that becomes visible with no banner has to clear whatever
    // tint the previously presenting view left on the caption strip.
    render(<GlobalBannerCoordinator />);
    expect(setBannerSeverity).toHaveBeenCalledWith({ severity: null });
  });

  it("goes straight from one severity to the next when banners swap", () => {
    useCloudSyncBannerStore.setState({ service: "Dropbox", projectId: "p1" });
    render(<GlobalBannerCoordinator />);
    setBannerSeverity.mockClear();

    // Host crash outranks cloud sync, so the mounted banner is replaced.
    act(() => {
      usePanelStore.setState({ backendStatus: "disconnected", lastCrashType: "UNKNOWN_CRASH" });
    });

    // Bouncing through null would repaint the native frame back to canvas
    // mid-swap — a visible flash between two tinted banners.
    expect(setBannerSeverity).toHaveBeenCalledWith({ severity: "error" });
    expect(setBannerSeverity).not.toHaveBeenCalledWith({ severity: null });
  });

  it("does not tint for a slot whose banner is still gated and renders nothing", () => {
    // HostCrashBanner claims the slot immediately but renders nothing for the
    // first 400ms (Doherty gate). Tinting off the slot rather than the mounted
    // banner would colour the strip for a banner that isn't on screen.
    vi.useFakeTimers();
    try {
      usePanelStore.setState({ backendStatus: "recovering", lastCrashType: null });
      render(<GlobalBannerCoordinator />);

      expect(screen.queryByText("Terminal service crashed")).toBeNull();
      expect(setBannerSeverity).not.toHaveBeenCalledWith({ severity: "error" });
      expect(setBannerSeverity).not.toHaveBeenCalledWith({ severity: "warning" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-asserts its severity when a cached view becomes visible again", () => {
    useCloudSyncBannerStore.setState({ service: "Dropbox", projectId: "p1" });
    render(<GlobalBannerCoordinator />);
    setBannerSeverity.mockClear();

    // Switching back to a cached project view produces no re-render, so
    // without this the strip would keep the other view's tint.
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(setBannerSeverity).toHaveBeenCalledWith({ severity: "warning" });
  });

  it("does not re-assert while hidden", () => {
    useCloudSyncBannerStore.setState({ service: "Dropbox", projectId: "p1" });
    render(<GlobalBannerCoordinator />);
    setBannerSeverity.mockClear();

    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    try {
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(setBannerSeverity).not.toHaveBeenCalled();
    } finally {
      visibility.mockRestore();
    }
  });

  it("clears the report when the banner goes away", () => {
    useCloudSyncBannerStore.setState({ service: "Dropbox", projectId: "p1" });
    const { unmount } = render(<GlobalBannerCoordinator />);
    setBannerSeverity.mockClear();

    unmount();

    expect(setBannerSeverity).toHaveBeenCalledWith({ severity: null });
  });

  it("survives a host without the windowChrome bridge", () => {
    delete (window as unknown as { electron?: unknown }).electron;
    useCloudSyncBannerStore.setState({ service: "Dropbox", projectId: "p1" });

    expect(() => render(<GlobalBannerCoordinator />)).not.toThrow();
  });
});

/**
 * A cached project view is parked with `setVisible(false)`, which emits no DOM
 * lifecycle event — so DOM `visibilitychange` never fires for a warm project
 * switch and main's explicit `app:view-revealed` signal is the only thing that
 * can drive the re-assert.
 */
describe("GlobalBannerCoordinator cached-view reveal", () => {
  let setBannerSeverity: ReturnType<typeof vi.fn>;
  let revealListeners: Set<() => void>;

  function revealView() {
    act(() => {
      for (const listener of [...revealListeners]) listener();
    });
  }

  beforeEach(() => {
    setBannerSeverity = vi.fn().mockResolvedValue(undefined);
    revealListeners = new Set();
    (window as unknown as { electron?: unknown }).electron = {
      windowChrome: { setBannerSeverity },
      app: {
        onViewRevealed: (callback: () => void) => {
          revealListeners.add(callback);
          return () => revealListeners.delete(callback);
        },
      },
    };
  });

  afterEach(() => {
    delete (window as unknown as { electron?: unknown }).electron;
  });

  it("re-asserts its severity when main reveals the cached view", () => {
    useCloudSyncBannerStore.setState({ service: "Dropbox", projectId: "p1" });
    render(<GlobalBannerCoordinator />);
    setBannerSeverity.mockClear();

    revealView();

    expect(setBannerSeverity).toHaveBeenCalledWith({ severity: "warning" });
  });

  it("re-asserts the severity on screen now, not the one captured at subscribe time", () => {
    useCloudSyncBannerStore.setState({ service: "Dropbox", projectId: "p1" });
    render(<GlobalBannerCoordinator />);

    act(() => {
      usePanelStore.setState({ backendStatus: "disconnected", lastCrashType: "UNKNOWN_CRASH" });
    });
    setBannerSeverity.mockClear();

    revealView();

    expect(setBannerSeverity).toHaveBeenCalledWith({ severity: "error" });
    expect(setBannerSeverity).not.toHaveBeenCalledWith({ severity: "warning" });
  });

  it("re-asserts an empty band when the revealed view has no banner", () => {
    render(<GlobalBannerCoordinator />);
    setBannerSeverity.mockClear();

    revealView();

    expect(setBannerSeverity).toHaveBeenCalledWith({ severity: null });
  });

  it("keeps a single reveal subscription across banner swaps", () => {
    useCloudSyncBannerStore.setState({ service: "Dropbox", projectId: "p1" });
    render(<GlobalBannerCoordinator />);

    act(() => {
      usePanelStore.setState({ backendStatus: "disconnected", lastCrashType: "UNKNOWN_CRASH" });
    });

    expect(revealListeners.size).toBe(1);
  });

  it("stops listening once the view is torn down", () => {
    useCloudSyncBannerStore.setState({ service: "Dropbox", projectId: "p1" });
    const { unmount } = render(<GlobalBannerCoordinator />);

    unmount();
    setBannerSeverity.mockClear();
    revealView();

    expect(revealListeners.size).toBe(0);
    expect(setBannerSeverity).not.toHaveBeenCalled();
  });
});

describe("GlobalBannerCoordinator — missing prerequisite slot (#11763)", () => {
  it("renders the banner when a fatal prerequisite is missing", () => {
    useMissingPrerequisiteStore.setState({ missing: [missingGit()] });

    render(<GlobalBannerCoordinator />);

    expect(screen.getByText("Git is missing")).toBeTruthy();
  });

  it("loses the slot to restore confirmation", () => {
    useRestoreConfirmationStore.setState({ visible: true, suspectCount: 0, crashCount: 1 });
    useMissingPrerequisiteStore.setState({ missing: [missingGit()] });

    render(<GlobalBannerCoordinator />);

    expect(screen.queryByText("Git is missing")).toBeNull();
    expect(screen.getByText(/Session recovered after unexpected exit/)).toBeTruthy();
  });

  it("wins the slot over the Rosetta warning", () => {
    useRosettaBannerStore.setState({ visible: true });
    useMissingPrerequisiteStore.setState({ missing: [missingGit()] });

    render(<GlobalBannerCoordinator />);

    expect(screen.getByText("Git is missing")).toBeTruthy();
    expect(screen.queryByText("Running under Rosetta")).toBeNull();
  });

  it("yields the slot to the next banner once dismissed for the session", () => {
    useCloudSyncBannerStore.setState({ service: "Dropbox", projectId: "p1" });
    useMissingPrerequisiteStore.setState({ missing: [missingGit()], dismissed: true });

    render(<GlobalBannerCoordinator />);

    expect(screen.queryByText("Git is missing")).toBeNull();
    // Asserting the promotion, not just the disappearance — the slot must go to
    // cloud-sync rather than the coordinator rendering nothing.
    expect(screen.getByText(cloudSyncTitle)).toBeTruthy();
  });

  it("stands down while a surface already showing prerequisites is mounted", () => {
    useMissingPrerequisiteStore.setState({ missing: [missingGit()], inlineSurfaceCount: 1 });

    const { container } = render(<GlobalBannerCoordinator />);

    expect(container.firstChild).toBeNull();
  });

  it("clears once a re-check reports the tool healthy", () => {
    useMissingPrerequisiteStore.setState({ missing: [missingGit()] });
    render(<GlobalBannerCoordinator />);
    expect(screen.getByText("Git is missing")).toBeTruthy();

    act(() => {
      useMissingPrerequisiteStore.setState({ missing: [] });
    });

    expect(screen.queryByText("Git is missing")).toBeNull();
  });

  it("names the tools collectively when more than one is missing", () => {
    useMissingPrerequisiteStore.setState({
      missing: [missingGit(), missingGit({ tool: "other-tool", label: "Other tool" })],
    });

    render(<GlobalBannerCoordinator />);

    expect(screen.getByText("Required tools are missing")).toBeTruthy();
  });
});

describe("GlobalBannerCoordinator — host memory stall slot (#12375)", () => {
  const STALLED = { active: true, paused: true, stalled: true };
  const stallTitle = HOST_MEMORY_PAUSE_COPY.stall.title;

  afterEach(() => {
    useHostMemoryPauseStore.setState({ snapshot: null, visible: false });
  });

  it("stays out of the slot while the pause is still recovering on its own", () => {
    useHostMemoryPauseStore.setState({
      snapshot: { active: true, paused: true, stalled: false },
      visible: true,
    });

    const { container } = render(<GlobalBannerCoordinator />);

    expect(container.firstChild).toBeNull();
  });

  it("takes the slot once recovery stalls", () => {
    useHostMemoryPauseStore.setState({ snapshot: STALLED, visible: true });

    render(<GlobalBannerCoordinator />);

    expect(screen.getByText(stallTitle)).toBeTruthy();
  });

  it("wins the slot over the session-restore confirmation", () => {
    useRestoreConfirmationStore.setState({ visible: true, suspectCount: 0, crashCount: 1 });
    useHostMemoryPauseStore.setState({ snapshot: STALLED, visible: true });

    render(<GlobalBannerCoordinator />);

    expect(screen.getByText(stallTitle)).toBeTruthy();
    expect(screen.queryByText(/Session recovered after unexpected exit/)).toBeNull();
  });

  it("yields the slot to a disabled crash watchdog", () => {
    usePanelStore.setState({ watchdogStatus: "disabled" });
    useHostMemoryPauseStore.setState({ snapshot: STALLED, visible: true });

    render(<GlobalBannerCoordinator />);

    expect(screen.getByText("Crash watchdog disabled")).toBeTruthy();
    expect(screen.queryByText(stallTitle)).toBeNull();
  });

  it("clears itself when the episode closes", () => {
    useHostMemoryPauseStore.setState({ snapshot: STALLED, visible: true });
    render(<GlobalBannerCoordinator />);
    expect(screen.getByText(stallTitle)).toBeTruthy();

    act(() => {
      useHostMemoryPauseStore.setState({
        snapshot: { active: false, paused: false, stalled: false },
        visible: false,
      });
    });

    expect(screen.queryByText(stallTitle)).toBeNull();
  });
});
