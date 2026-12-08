// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { DriveLeaseView } from "@shared/types/ipc/driveLease";

vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@/utils/logger", () => ({
  logError: vi.fn(),
  logDebug: vi.fn(),
  logInfo: vi.fn(),
  logWarn: vi.fn(),
}));

import { HelpPanelControlBanner } from "../HelpPanelControlBanner";
import { _resetTerminalInputGateForTesting } from "@/services/terminal/inputGate";
import {
  _resetDriveLeaseBannerForTesting,
  seedDriveLeaseView,
} from "@/components/Recovery/driveLeaseState";

const takeOver = vi.fn<(payload: { projectId: string }) => Promise<DriveLeaseView>>();

function heldBy(clientName: string, projectId = "proj-1"): DriveLeaseView {
  return {
    projectId,
    holder: {
      leaseId: 3,
      endpointId: "view-4",
      clientId: "client-2",
      clientName,
      isHostLocal: false,
      acquiredAt: 2,
    },
    drivingHere: false,
    isHolderEndpoint: false,
    viewerIsHostLocal: true,
  };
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

beforeEach(() => {
  _resetTerminalInputGateForTesting();
  _resetDriveLeaseBannerForTesting();
  takeOver.mockReset();
  Object.defineProperty(window, "electron", {
    value: { driveLease: { takeOver } },
    writable: true,
    configurable: true,
  });
});

afterEach(() => {
  cleanup();
});

describe("HelpPanelControlBanner (#18396)", () => {
  it("names who has control and what taking it does to them", () => {
    act(() => seedDriveLeaseView(heldBy("greg-studio")));
    render(
      <HelpPanelControlBanner workspaceId="proj-1" hold="driven-elsewhere" terminalId="term-1" />
    );

    const status = screen.getByRole("status");
    expect(status.textContent).toContain("greg-studio has control of");
    expect(status.textContent).toMatch(/read-only on greg-studio/);
    expect(status.getAttribute("aria-live")).toBe("off");
  });

  it("asks the host for control of the assistant's project", async () => {
    act(() => seedDriveLeaseView(heldBy("greg-studio")));
    takeOver.mockResolvedValue({ ...heldBy("greg-studio"), drivingHere: true });
    render(
      <HelpPanelControlBanner workspaceId="proj-1" hold="driven-elsewhere" terminalId={null} />
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Take control/ }));
    });

    expect(takeOver).toHaveBeenCalledWith({ projectId: "proj-1" });
  });

  it("offers nothing to take while the host hasn't said who has control", () => {
    render(<HelpPanelControlBanner workspaceId="proj-1" hold="unknown" terminalId={null} />);

    const status = screen.getByRole("status");
    expect(status.textContent).toContain("confirm who has control");
    expect(status.querySelectorAll("button")).toHaveLength(0);
  });

  it("never names the holder of another project's lease", () => {
    act(() => seedDriveLeaseView(heldBy("someone-else", "proj-other")));
    render(
      <HelpPanelControlBanner workspaceId="proj-1" hold="driven-elsewhere" terminalId={null} />
    );

    const status = screen.getByRole("status");
    expect(status.textContent).not.toContain("someone-else");
    expect(screen.getByRole("button", { name: "Take control" })).toBeTruthy();
  });
});
