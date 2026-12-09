import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WebContents } from "electron";

const views = vi.hoisted(() => [] as Array<{ webContents: WebContents; projectId: string }>);
const cached = vi.hoisted(() => new Set<number>());
const scopeListeners = vi.hoisted(() => new Set<() => void>());
const markListeners = vi.hoisted(() => new Set<() => void>());
vi.mock("../webContentsRegistry.js", () => ({
  getRegisteredProjectViews: () => [...views],
  isCachedViewWebContents: (id: number) => cached.has(id),
  onRendererScopeChanged: (listener: () => void) => {
    scopeListeners.add(listener);
    return () => scopeListeners.delete(listener);
  },
  onCachedViewMarksChanged: (listener: () => void) => {
    markListeners.add(listener);
    return () => markListeners.delete(listener);
  },
}));

import {
  getCachedViewProjectIds,
  startCachedViewProjectsPublisher,
} from "../cachedViewProjects.js";

let nextId = 1;

function addView(projectId: string): WebContents {
  const wc = { id: nextId++, isDestroyed: () => false } as unknown as WebContents;
  views.push({ webContents: wc, projectId });
  return wc;
}

function setCached(wc: WebContents, value: boolean): void {
  if (value) cached.add(wc.id);
  else cached.delete(wc.id);
  for (const listener of [...markListeners]) listener();
}

describe("cachedViewProjects (#18365)", () => {
  beforeEach(() => {
    views.length = 0;
    cached.clear();
    scopeListeners.clear();
    markListeners.clear();
  });

  it("names a project only when every one of its views is cached", () => {
    const a1 = addView("proj-a");
    const a2 = addView("proj-a");
    const b = addView("proj-b");
    addView("proj-c");

    setCached(a1, true);
    setCached(b, true);
    expect(getCachedViewProjectIds()).toEqual(["proj-b"]);

    setCached(a2, true);
    expect(getCachedViewProjectIds()).toEqual(["proj-a", "proj-b"]);
  });

  it("drops a project the moment one of its views is reactivated", () => {
    const publish = vi.fn();
    const a = addView("proj-a");
    const stop = startCachedViewProjectsPublisher(publish);
    // The host starts empty, so an empty set is never sent.
    expect(publish).not.toHaveBeenCalled();

    setCached(a, true);
    expect(publish).toHaveBeenLastCalledWith(["proj-a"]);

    setCached(a, false);
    expect(publish).toHaveBeenLastCalledWith([]);
    expect(publish).toHaveBeenCalledTimes(2);

    stop();
    setCached(a, true);
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it("republishes when the set of views changes, and only if the set moved", () => {
    const publish = vi.fn();
    const a = addView("proj-a");
    setCached(a, true);
    startCachedViewProjectsPublisher(publish);
    expect(publish).toHaveBeenCalledTimes(1);

    // A second, active view of the same project: not every view is cached.
    addView("proj-a");
    for (const listener of [...scopeListeners]) listener();
    expect(publish).toHaveBeenLastCalledWith([]);

    for (const listener of [...scopeListeners]) listener();
    expect(publish).toHaveBeenCalledTimes(2);
  });
});
