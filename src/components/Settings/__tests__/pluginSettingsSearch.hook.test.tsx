// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ForgeProviderEntry } from "@shared/types";
import { makeForgeProviderId } from "@shared/utils/forgeProviderIds";

vi.mock("@/utils/logger", () => ({ logError: vi.fn(), logWarn: vi.fn() }));
// Every provider tab resolves; what the registry gates is covered on its own.
const resolveAll = vi.hoisted(() => () => ({}));
vi.mock("@/registry/builtinRendererRegistry", () => ({ useBuiltinViewSearch: () => resolveAll }));

import { usePluginSettingsSearchIndex } from "../pluginSettingsSearch";

function provider(pluginId: string, id: string, name: string): ForgeProviderEntry {
  return {
    pluginId,
    contribution: { id, name, matches: [`${id}.com`], slots: { settingsTab: `${id}.tab` } },
  };
}

const GITHUB = provider("daintree.github", "github", "GitHub");
const GITLAB = provider("daintree.gitlab", "gitlab", "GitLab");
const pageOf = (entry: ForgeProviderEntry) =>
  `forge-provider:${makeForgeProviderId(entry.pluginId, entry.contribution.id)}`;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let reads: Array<ReturnType<typeof deferred<ForgeProviderEntry[]>>> = [];
let provenanceListeners: Array<() => void> = [];

beforeEach(() => {
  reads = [];
  provenanceListeners = [];
  window.electron = {
    plugin: {
      list: vi.fn(async () => []),
      onProvenanceChanged: vi.fn((listener: () => void) => {
        provenanceListeners.push(listener);
        return () => {
          provenanceListeners = provenanceListeners.filter((l) => l !== listener);
        };
      }),
    },
    forge: {
      getProviders: vi.fn(() => {
        const read = deferred<ForgeProviderEntry[]>();
        reads.push(read);
        return read.promise;
      }),
    },
  } as unknown as typeof window.electron;
});

const provenanceChanged = () =>
  act(async () => {
    for (const listener of provenanceListeners) listener();
  });

const pages = (entries: readonly { id: string; kind: string }[]) =>
  entries
    .filter((e) => e.kind === "tab-nav" && e.id.startsWith("forge-provider:"))
    .map((e) => e.id);

describe("usePluginSettingsSearchIndex forge provider rows", () => {
  it("lists each provider tab, and drops one a later read no longer has", async () => {
    const { result } = renderHook(() => usePluginSettingsSearchIndex(true));
    await act(async () => reads[0]!.resolve([GITHUB, GITLAB]));
    expect(pages(result.current)).toEqual([pageOf(GITHUB), pageOf(GITLAB)]);

    await provenanceChanged();
    await act(async () => reads.at(-1)!.resolve([GITHUB]));
    expect(pages(result.current)).toEqual([pageOf(GITHUB)]);
  });

  it("ignores an older read that answers after a newer one", async () => {
    const { result } = renderHook(() => usePluginSettingsSearchIndex(true));
    await act(async () => reads[0]!.resolve([GITHUB, GITLAB]));
    await provenanceChanged();
    await provenanceChanged();
    const [older, newer] = reads.slice(-2);

    await act(async () => newer!.resolve([GITHUB]));
    await act(async () => older!.resolve([GITHUB, GITLAB]));
    expect(pages(result.current)).toEqual([pageOf(GITHUB)]);
  });

  it("keeps the list showing when the latest read fails, ignoring an older reply", async () => {
    const { result } = renderHook(() => usePluginSettingsSearchIndex(true));
    await act(async () => reads[0]!.resolve([GITHUB]));
    await provenanceChanged();
    await provenanceChanged();
    const [older, newer] = reads.slice(-2);

    // The older reply lands while the latest read is still out: it never shows.
    await act(async () => older!.resolve([GITHUB, GITLAB]));
    expect(pages(result.current)).toEqual([pageOf(GITHUB)]);
    await act(async () => newer!.reject(new Error("ipc")));
    // Code forge drops the older reply too, so search lists nothing it can't open.
    expect(pages(result.current)).toEqual([pageOf(GITHUB)]);
  });

  it("reads nothing while the dialog is closed", () => {
    renderHook(() => usePluginSettingsSearchIndex(false));
    expect(reads).toHaveLength(0);
  });
});
