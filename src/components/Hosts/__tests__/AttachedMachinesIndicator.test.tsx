// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { HostModeEvent, HostModeStatus } from "@shared/types/ipc/hostMode";

const supported = vi.hoisted(() => ({ value: true }));
vi.mock("@/lib/remoteHosts", () => ({ isRemoteHostSupported: () => supported.value }));

import {
  AttachedMachinesIndicator,
  disconnectConsequence,
  disconnectTarget,
} from "../AttachedMachinesIndicator";
import {
  _resetDriveLeaseBannerForTesting,
  seedDriveLeaseView,
} from "@/components/Recovery/driveLeaseState";
import type { DriveLeaseView } from "@shared/types/ipc/driveLease";

function status(overrides: Partial<HostModeStatus> = {}): HostModeStatus {
  return {
    supported: true,
    enabled: true,
    startAtLogin: true,
    socketPath: "/tmp/host.sock",
    listening: true,
    attachedClients: [],
    rows: [],
    ...overrides,
  };
}

const machine = (name: string, driving: string[] = []) => ({
  clientId: `id-${name}`,
  clientName: name,
  connectedAt: Date.now() - 60_000,
  drivingProjectIds: driving,
});

let push: ((event: HostModeEvent) => void) | null = null;
let getStatus: ReturnType<typeof vi.fn>;
let disconnectClient: ReturnType<typeof vi.fn>;
let takeOver: ReturnType<typeof vi.fn>;

beforeEach(() => {
  supported.value = true;
  push = null;
  getStatus = vi.fn(async () => status());
  disconnectClient = vi.fn(async () => true);
  takeOver = vi.fn(async () => leaseHeldBy(null));
  Object.defineProperty(window, "electron", {
    value: {
      driveLease: { takeOver },
      hostMode: {
        getStatus,
        disconnectClient,
        onEvent: (callback: (event: HostModeEvent) => void) => {
          push = callback;
          return () => {
            push = null;
          };
        },
      },
    },
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  cleanup();
  _resetDriveLeaseBannerForTesting();
  Reflect.deleteProperty(window, "electron");
  delete (window as { __DAINTREE_HOST_ID__?: unknown }).__DAINTREE_HOST_ID__;
});

/** This window's project, p1, as the lease shows it with `holder` driving it from another machine. */
function leaseHeldBy(
  holder: string | null,
  overrides: Partial<DriveLeaseView> = {}
): DriveLeaseView {
  return {
    projectId: "p1",
    holder:
      holder === null
        ? null
        : {
            leaseId: 4,
            endpointId: "remote-1",
            clientId: `id-${holder}`,
            clientName: holder,
            isHostLocal: false,
            acquiredAt: 1,
          },
    drivingHere: holder === null,
    isHolderEndpoint: false,
    viewerIsHostLocal: true,
    ...overrides,
  };
}

const pill = (container: HTMLElement) =>
  container.ownerDocument.querySelector<HTMLElement>("[data-testid='attached-machines-indicator']");

function openMenu(container: HTMLElement): void {
  fireEvent.keyDown(pill(container)!, { key: "Enter" });
}

describe("AttachedMachinesIndicator", () => {
  it("appears while another machine is attached and goes when it disconnects", async () => {
    getStatus.mockResolvedValue(status({ attachedClients: [machine("greg-mbp", ["p1"])] }));
    const { container } = render(<AttachedMachinesIndicator />);
    await act(async () => {});
    // One icon: what it says is its name, and the pip says one of them has control.
    expect(pill(container)?.getAttribute("aria-label")).toBe("greg-mbp controls 1 project");
    expect(pill(container)?.textContent).toBe("");
    expect(pill(container)?.dataset.hasControl).toBe("true");

    act(() => push?.({ type: "status-changed", status: status({ attachedClients: [] }) }));
    expect(pill(container)).toBeNull();
  });

  it("counts several machines and says nothing while Host mode isn't listening", async () => {
    getStatus.mockResolvedValue(
      status({ attachedClients: [machine("greg-mbp"), machine("studio-02")] })
    );
    const { container } = render(<AttachedMachinesIndicator />);
    await act(async () => {});
    // Connected is not in control: neither drives a project here.
    expect(pill(container)?.getAttribute("aria-label")).toBe("2 machines connected");
    expect(pill(container)?.dataset.hasControl).toBe("false");

    act(() =>
      push?.({
        type: "status-changed",
        status: status({ listening: false, attachedClients: [machine("greg-mbp")] }),
      })
    );
    expect(pill(container)).toBeNull();
  });

  it("never lets the first status read, answered late, undo a newer push", async () => {
    let answer: (value: HostModeStatus) => void = () => {};
    getStatus.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    const { container } = render(<AttachedMachinesIndicator />);
    await act(async () => {});
    act(() => push?.({ type: "status-changed", status: status({ attachedClients: [] }) }));
    await act(async () => answer(status({ attachedClients: [machine("greg-mbp")] })));
    expect(pill(container)).toBeNull();
  });

  it("never shows in a window running on another host, and asks nothing there", async () => {
    window.__DAINTREE_HOST_ID__ = { id: "studio-01" };
    getStatus.mockResolvedValue(status({ attachedClients: [machine("greg-mbp")] }));
    const { container } = render(<AttachedMachinesIndicator />);
    await act(async () => {});
    expect(pill(container)).toBeNull();
    expect(getStatus).not.toHaveBeenCalled();
  });

  it("disconnects the machine named, after saying what that ends", async () => {
    getStatus.mockResolvedValue(
      status({ attachedClients: [machine("greg-mbp", ["p1"]), machine("studio-02")] })
    );
    const { container } = render(<AttachedMachinesIndicator />);
    await act(async () => {});
    openMenu(container);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Disconnect studio-02…" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("Disconnect studio-02?");
    expect(dialog.textContent).toContain(disconnectConsequence(machine("studio-02"), new Map()));
    expect(disconnectClient).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Disconnect machine" }));
    await waitFor(() =>
      expect(disconnectClient).toHaveBeenCalledWith({ clientId: "id-studio-02" })
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("disconnects nothing when the confirm is cancelled", async () => {
    getStatus.mockResolvedValue(status({ attachedClients: [machine("greg-mbp")] }));
    const { container } = render(<AttachedMachinesIndicator />);
    await act(async () => {});
    openMenu(container);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Disconnect greg-mbp…" }));
    await screen.findByRole("alertdialog");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(disconnectClient).not.toHaveBeenCalled();
  });

  it("keeps the dialog open with the reason when the disconnect fails, and retries the same machine", async () => {
    getStatus.mockResolvedValue(status({ attachedClients: [machine("greg-mbp")] }));
    disconnectClient.mockRejectedValueOnce(new Error("Host mode isn't running."));
    const { container } = render(<AttachedMachinesIndicator />);
    await act(async () => {});
    openMenu(container);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Disconnect greg-mbp…" }));
    await screen.findByRole("alertdialog");
    fireEvent.click(screen.getByRole("button", { name: "Disconnect machine" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Couldn't disconnect greg-mbp. Host mode isn't running."
    );
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Disconnect machine" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(disconnectClient.mock.calls).toEqual([
      [{ clientId: "id-greg-mbp" }],
      [{ clientId: "id-greg-mbp" }],
    ]);
  });

  it("tells apart two launches sharing a name, and disconnects the one picked", async () => {
    const earlier = {
      ...machine("studio"),
      clientId: "id-a",
      connectedAt: Date.UTC(2026, 0, 1, 9, 5),
    };
    const later = {
      ...machine("studio"),
      clientId: "id-b",
      connectedAt: Date.UTC(2026, 0, 1, 11, 40),
    };
    getStatus.mockResolvedValue(status({ attachedClients: [earlier, later] }));
    const { container } = render(<AttachedMachinesIndicator />);
    await act(async () => {});
    openMenu(container);
    const items = await screen.findAllByRole("menuitem", {
      name: /^Disconnect studio \(connected at /,
    });
    expect(items).toHaveLength(2);
    expect(items[0]!.textContent).not.toBe(items[1]!.textContent);
    fireEvent.click(items[1]!);
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect machine" }));
    await waitFor(() => expect(disconnectClient).toHaveBeenCalledWith({ clientId: "id-b" }));
  });

  it("numbers same-name launches that connected in the same minute", () => {
    const at = Date.UTC(2026, 0, 1, 9, 5, 10);
    const a = { ...machine("studio"), clientId: "id-a", connectedAt: at };
    const b = { ...machine("studio"), clientId: "id-b", connectedAt: at + 20_000 };
    const other = machine("laptop");
    const roster = [b, a, other];
    expect(disconnectTarget(a, roster)).toMatch(/^studio \(connected at .+, #1\)$/);
    expect(disconnectTarget(b, roster)).toMatch(/^studio \(connected at .+, #2\)$/);
    expect(disconnectTarget(other, roster)).toBe("laptop");
  });

  it("keeps the confirm open, unremounted, when the last machine leaves under it", async () => {
    getStatus.mockResolvedValue(status({ attachedClients: [machine("greg-mbp", ["p1"])] }));
    const { container } = render(<AttachedMachinesIndicator />);
    await act(async () => {});
    openMenu(container);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Disconnect greg-mbp…" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("and control of 1 project");
    act(() => push?.({ type: "status-changed", status: status({ attachedClients: [] }) }));
    expect(pill(container)).toBeNull();
    expect(screen.getByRole("alertdialog")).toBe(dialog);
  });

  it("says what a disconnect takes from a machine that has control", () => {
    expect(
      disconnectConsequence(machine("greg-mbp", ["p1", "p2"]), new Map([["p1", "Web"]]))
    ).toContain("loses its connection to this machine and control of 2 projects");
    expect(disconnectConsequence(machine("greg-mbp", ["p1"]), new Map([["p1", "Web"]]))).toContain(
      "and control of Web"
    );
    expect(disconnectConsequence(machine("greg-mbp"), new Map())).not.toContain("control of");
  });

  it("offers Take control of this window's project to the machine holding it", async () => {
    seedDriveLeaseView(leaseHeldBy("greg-mbp"));
    getStatus.mockResolvedValue(status({ attachedClients: [machine("greg-mbp", ["p1"])] }));
    const { container } = render(<AttachedMachinesIndicator />);
    await act(async () => {});
    openMenu(container);
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Take control of this project/ }));
    await waitFor(() => expect(takeOver).toHaveBeenCalledWith({ projectId: "p1" }));
  });

  it("stays while a machine that went away still holds this window's project", async () => {
    seedDriveLeaseView(leaseHeldBy("greg-mbp", { holderAwayMs: 15_000 }));
    // Its link dropped: off the roster, while the lease waits for it.
    const { container } = render(<AttachedMachinesIndicator />);
    await act(async () => {});
    expect(pill(container)?.getAttribute("aria-label")).toBe(
      "greg-mbp has control of this project · away"
    );
    openMenu(container);
    expect(
      await screen.findByRole("menuitem", { name: /^Take control of this project/ })
    ).toBeTruthy();
    // Nothing attached to disconnect.
    expect(screen.queryByRole("menuitem", { name: /^Disconnect/ })).toBeNull();
  });
});
