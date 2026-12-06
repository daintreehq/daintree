// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import type { ProcessInventorySnapshot } from "@shared/types/processes";
import type { ActionCallbacks, ActionRegistry } from "@/services/actions/actionTypes";

const view = vi.hoisted(() => ({
  cached: false,
  listeners: new Set<(phase: string) => void>(),
}));

vi.mock("@/lib/viewCacheState", () => ({
  isProjectViewCached: () => view.cached,
  subscribeProjectViewLifecycle: (listener: (phase: string) => void) => {
    view.listeners.add(listener);
    return () => view.listeners.delete(listener);
  },
}));

vi.mock("@/clients", () => ({ systemClient: {} }));

vi.mock("@/clients/processesClient", () => ({
  processesClient: { getSnapshot: vi.fn(), killClosedTerminalProcesses: vi.fn() },
}));

vi.mock("@/clients/terminalClient", () => ({ terminalClient: { kill: vi.fn() } }));

vi.mock("@/clients/systemClient", () => ({
  systemClient: { getMemorySnapshot: vi.fn() },
}));

import { processesClient } from "@/clients/processesClient";
import { systemClient } from "@/clients/systemClient";
import { primeRadix } from "@/components/ui/radix-loader";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ActionService } from "@/services/ActionService";
import { registerDiagnosticsActions } from "@/services/actions/definitions/diagnosticsActions";
import { useProcessesDialogStore } from "@/store/processesDialogStore";
import { ProcessesDialogHost } from "../ProcessesDialogHost";

function snapshot(): ProcessInventorySnapshot {
  return {
    terminals: [],
    closedTerminalProcesses: [],
    cleanup: null,
    plugins: [],
    complete: true,
    samplesAvailable: true,
    sampledAt: Date.now(),
  };
}

function actionService(): ActionService {
  const registry: ActionRegistry = new Map();
  const callbacks: ActionCallbacks = new Proxy(Object.create(null), { get: () => vi.fn() });
  registerDiagnosticsActions(registry, callbacks);
  const service = new ActionService();
  for (const factory of registry.values()) service.register(factory());
  return service;
}

function renderHost() {
  return render(
    <TooltipProvider>
      <ProcessesDialogHost />
    </TooltipProvider>
  );
}

beforeAll(async () => {
  await primeRadix();
  Object.defineProperty(window, "electron", {
    configurable: true,
    value: {
      devPreview: { getAllSessions: vi.fn().mockResolvedValue([]), stop: vi.fn() },
      terminal: { getInfo: vi.fn() },
    },
  });
});

beforeEach(() => {
  view.cached = false;
  view.listeners.clear();
  vi.mocked(processesClient.getSnapshot).mockResolvedValue(snapshot());
  // Never settles: the dialog's memory line isn't what these tests read.
  vi.mocked(systemClient.getMemorySnapshot).mockReturnValue(new Promise(() => {}));
});

afterEach(() => {
  cleanup();
  useProcessesDialogStore.setState({ isOpen: false, fallbackFocus: null, hostMounted: false });
});

describe("diagnostics.openProcesses (#18382)", () => {
  it("opens Running processes for the machine this view shows", async () => {
    renderHost();
    expect(screen.queryByRole("dialog")).toBeNull();

    const result = await act(() =>
      actionService().dispatch("diagnostics.openProcesses", undefined, { source: "user" })
    );

    expect(result.ok).toBe(true);
    expect(await screen.findByRole("dialog", { name: "Running processes" })).toBeTruthy();
    // No source passed: the dialog reads the host this window is attached to.
    await waitFor(() => expect(processesClient.getSnapshot).toHaveBeenCalled());
  });

  it("keeps the one dialog when opened again", async () => {
    renderHost();
    act(() => {
      useProcessesDialogStore.getState().open();
    });

    const result = await act(() =>
      actionService().dispatch("diagnostics.openProcesses", undefined, { source: "user" })
    );

    expect(result.ok).toBe(true);
    expect(await screen.findAllByRole("dialog", { name: "Running processes" })).toHaveLength(1);
  });

  it("fails rather than opening unseen when the view is cached", async () => {
    renderHost();
    view.cached = true;

    const result = await act(() =>
      actionService().dispatch("diagnostics.openProcesses", undefined, { source: "user" })
    );

    expect(result.ok).toBe(false);
    expect(useProcessesDialogStore.getState().isOpen).toBe(false);
  });

  it("fails when no host is mounted to show it", async () => {
    const result = await actionService().dispatch("diagnostics.openProcesses", undefined, {
      source: "user",
    });

    expect(result.ok).toBe(false);
    expect(useProcessesDialogStore.getState().isOpen).toBe(false);
  });

  it("closes when the view is cached, and with the host", async () => {
    const { unmount } = renderHost();
    act(() => {
      useProcessesDialogStore.getState().open();
    });
    await screen.findByRole("dialog", { name: "Running processes" });

    act(() => {
      view.cached = true;
      for (const listener of view.listeners) listener("cached");
    });
    expect(useProcessesDialogStore.getState().isOpen).toBe(false);

    // Back in front, it opens again.
    view.cached = false;
    let reopened = false;
    act(() => {
      reopened = useProcessesDialogStore.getState().open();
    });
    expect(reopened).toBe(true);
    expect(useProcessesDialogStore.getState().isOpen).toBe(true);

    unmount();
    expect(useProcessesDialogStore.getState()).toMatchObject({
      isOpen: false,
      hostMounted: false,
    });
    expect(view.listeners.size).toBe(0);
  });

  it("is found in the palette by processes, memory and kill", async () => {
    const { scoreAction, extractAcronym } = await import("@/lib/actionPaletteSearch");
    const entry = actionService()
      .list()
      .find((action) => action.id === "diagnostics.openProcesses");
    expect(entry).toBeDefined();
    const { id, title, category, keywords = [] } = entry!;
    const description = entry!.paletteDescription ?? entry!.description ?? "";
    for (const query of ["processes", "memory", "kill"]) {
      const score = scoreAction(query, {
        id,
        title,
        category,
        description,
        enabled: true,
        titleLower: title.toLowerCase(),
        categoryLower: category.toLowerCase(),
        descriptionLower: description.toLowerCase(),
        titleAcronym: extractAcronym(title),
        keywordsLower: keywords.map((keyword) => keyword.toLowerCase()),
      });
      expect(score, query).toBeGreaterThan(0);
    }
  });
});
