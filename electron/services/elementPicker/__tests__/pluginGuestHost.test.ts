// @vitest-environment jsdom
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  webContents: { getAllWebContents: () => [], fromId: () => null },
  app: { getAppPath: () => "/nonexistent", isPackaged: false },
}));

import { __resetCdpLeasesForTests } from "../../cdp/WebContentsCdpService.js";
import {
  registerElementPickerProviders,
  unregisterElementPickerProviders,
} from "../../elementPickerProviderRegistry.js";
import { LATE_PROBE_DELAY_MS } from "../coreGuest.js";
import { BOOTSTRAP_GLOBAL, EXTRACTOR_REGISTRY_GLOBAL } from "../guestChannel.js";
import { buildCoreGuestAssets } from "./buildCoreGuestAssets.js";
import { buildFixtureGuestEntry } from "./buildFixtureGuestEntry.js";
import {
  BINDING_NAME,
  makeHarness as makeFakeHarness,
  scope,
  settle as settleMicrotasks,
} from "./fixtures/fakeCdp.js";
// Loaded up front: the host imports it on the first plugin install, and a module
// load needs more real time than the microtask rounds `settle` gives.
import "../pluginGuestAssets.js";
import { mountLitPage } from "./fixtures/pages.js";

/**
 * Plugin providers through the real bridge: the fixture plugin under
 * `fixtures/plugins/lit-picker` is a framework outside the built-in enum,
 * packaged the way an installed plugin is (a manifest and a built guest entry
 * in its own directory) and loaded through the real host loader.
 */

const FIXTURE = "electron/services/elementPicker/__tests__/fixtures/plugins/lit-picker";
const PROVIDER_ID = "fixture.lit-picker.lit";
const PLUGIN_ID = "fixture.lit-picker";

let shipped: Record<string, string> = {};
let guestEntry = "";
const tempDirs: string[] = [];

beforeAll(() => {
  shipped = buildCoreGuestAssets();
  guestEntry = buildFixtureGuestEntry(`${FIXTURE}/src/lit.ts`);
}, 60_000);

function manifest(): { contributes: { elementPickerProviders: never[] } } {
  const file = path.resolve(__dirname, "../../../..", FIXTURE, "plugin.json");
  return JSON.parse(fs.readFileSync(file, "utf8")) as ReturnType<typeof manifest>;
}

/** An installed copy of the fixture: its manifest and the entry as built. */
function install(entry: string | null = guestEntry): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "daintree-lit-picker-"));
  tempDirs.push(dir);
  fs.cpSync(
    path.resolve(__dirname, "../../../..", FIXTURE, "plugin.json"),
    path.join(dir, "plugin.json")
  );
  if (entry !== null) {
    fs.mkdirSync(path.join(dir, "dist/picker"), { recursive: true });
    fs.writeFileSync(path.join(dir, "dist/picker/lit.js"), entry);
  }
  return dir;
}

function register(dir: string): void {
  registerElementPickerProviders(
    PLUGIN_ID,
    PLUGIN_ID,
    manifest().contributes.elementPickerProviders,
    dir
  );
}

function litDetection(): () => void {
  const scopeRecord = globalThis as unknown as Record<string, unknown>;
  scopeRecord.litElementVersions = ["4.2.0"];
  return () => {
    delete scopeRecord.litElementVersions;
  };
}

function registry(): { has(id: string): boolean } | undefined {
  return scope[EXTRACTOR_REGISTRY_GLOBAL] as { has(id: string): boolean } | undefined;
}

const cleanups: Array<() => void> = [];

let active: ReturnType<typeof makeFakeHarness> | null = null;

function makeHarness(catalog: Record<string, string>) {
  active = makeFakeHarness(catalog);
  return active;
}

/**
 * Reading a plugin's entry is real file I/O, which fake timers and microtask
 * rounds don't wait for, so this runs until the host has gone quiet: nothing
 * new sent to the page or reported for a run of event-loop turns.
 */
async function settle(): Promise<void> {
  const activity = () => (active?.wc.debugger.commands.length ?? 0) + (active?.sunk.length ?? 0);
  let quiet = 0;
  let last = -1;
  for (let round = 0; round < 600 && quiet < 15; round += 1) {
    await settleMicrotasks();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const now = activity();
    quiet = now === last ? quiet + 1 : 0;
    last = now;
  }
}

/** What the host last told the picker about the plugin's extractor: pending, installed, failed. */
function pluginAvailability(h: ReturnType<typeof makeHarness>): string | undefined {
  const states = h.wc.debugger.commands.flatMap((command) => {
    const match = /api\.setAvailability\((.*)\);/.exec(String(command.params.expression ?? ""));
    if (match === null) return [];
    const extractors = (JSON.parse(match[1]!) as { extractors?: Record<string, string> })
      .extractors;
    return [extractors?.[PROVIDER_ID]];
  });
  return states.at(-1);
}

/** The install attempt has come to something, whatever it was. */
function attemptSettled(h: ReturnType<typeof makeHarness>): boolean {
  const state = pluginAvailability(h);
  return state !== undefined && state !== "pending";
}

/**
 * Turns the event loop until `done` holds, against a real-time deadline: the
 * entry read is real file I/O, which no fixed number of turns is sure to
 * outlast on a loaded machine. Then lets whatever it set off finish.
 */
async function settleUntil(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!done() && Date.now() < deadline) {
    await settleMicrotasks();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  await settle();
}

beforeEach(() => {
  __resetCdpLeasesForTests();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  document.body.innerHTML = "";
});

afterEach(() => {
  vi.useRealTimers();
  unregisterElementPickerProviders(PLUGIN_ID);
  // Last in, first out: a page's cleanup restores what the cleanup before it saw.
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  active = null;
  const api = scope[BOOTSTRAP_GLOBAL] as { dispose?: (() => void) | null } | undefined;
  try {
    api?.dispose?.();
  } catch {
    // asserted where it matters
  }
  delete scope[BOOTSTRAP_GLOBAL];
  delete scope[EXTRACTOR_REGISTRY_GLOBAL];
  delete scope[BINDING_NAME];
  __resetCdpLeasesForTests();
});

function pluginInstalls(h: ReturnType<typeof makeHarness>) {
  return h.wc.debugger
    .evaluates()
    .filter((entry) => entry.kind === "extractor" && entry.framework === PROVIDER_ID);
}

describe("plugin framework extractors", () => {
  it("reads nothing and installs nothing on a page whose markers match no provider", async () => {
    register(install());
    document.body.innerHTML = "<main><h1>Plain</h1></main>";
    const h = makeHarness(shipped);
    await h.bind();
    await settle();
    await vi.advanceTimersByTimeAsync(LATE_PROBE_DELAY_MS);
    await settle();

    expect(pluginInstalls(h)).toHaveLength(0);
    expect(registry()).toBeUndefined();
    expect(h.kinds("extractor-installed")).toHaveLength(0);
  });

  it("hands a vanilla install's probe no providers", async () => {
    document.body.innerHTML = "<main></main>";
    const h = makeHarness(shipped);
    await h.bind();
    await settle();
    const probes = h.wc.debugger.commands.filter(
      (command) =>
        command.method === "Runtime.evaluate" &&
        String(command.params.expression).includes("const api = { result: null,")
    );
    expect(probes.length).toBeGreaterThan(0);
    for (const probe of probes) {
      expect(String(probe.params.expression)).toContain("providers: []");
    }
  });

  it("installs the plugin's extractor once its detector matches", async () => {
    register(install());
    cleanups.push(litDetection());
    const page = mountLitPage();
    cleanups.push(page.cleanup);
    const h = makeHarness(shipped);
    await h.bind();
    await settleUntil(() => attemptSettled(h));
    expect(pluginInstalls(h)).toHaveLength(1);
    expect(h.kinds("extractor-installed")).toEqual([
      expect.objectContaining({ framework: PROVIDER_ID, documentEpoch: 0 }),
    ]);
    expect(registry()?.has(PROVIDER_ID)).toBe(true);

    // Again at the late probe: still one install.
    await vi.advanceTimersByTimeAsync(LATE_PROBE_DELAY_MS);
    await settle();
    expect(pluginInstalls(h)).toHaveLength(1);
  });

  it("answers a selection with the plugin's evidence", async () => {
    register(install());
    const page = mountLitPage();
    cleanups.push(page.cleanup);
    const h = makeHarness(shipped);
    await h.bind();
    await settleUntil(() => attemptSettled(h));
    expect(pluginAvailability(h)).toBe("installed");

    (page.target as HTMLElement).click();
    await settle();
    const event = h.pickerEvents("selectionChanged").at(-1)?.event as
      | { observations: Array<{ frameworkEvidence: unknown[] }> }
      | undefined;
    expect(event?.observations[0]?.frameworkEvidence).toEqual([
      expect.objectContaining({ kind: "generic", framework: PROVIDER_ID }),
    ]);
  });

  it("reports a stamped Lit element's source on selection only, and nothing for a malformed stamp", async () => {
    register(install());
    const page = mountLitPage();
    cleanups.push(page.cleanup);
    const hero = document.getElementById("hero")!;
    hero.setAttribute("data-fixture-lit-source", "src/card.ts:4:3");
    const h = makeHarness(shipped);
    await h.bind();
    await settleUntil(() => attemptSettled(h));

    (page.target as HTMLElement).click();
    await settle();
    const selected = h.pickerEvents("selectionChanged").at(-1)?.event as
      | { observations: Array<{ sourceCandidates: unknown[] }> }
      | undefined;
    expect(selected?.observations[0]?.sourceCandidates).toEqual([
      {
        kind: "template-location",
        candidateId: "lit-source",
        framework: PROVIDER_ID,
        extraction: { kind: "attribute", attribute: "data-fixture-lit-source" },
        file: "src/card.ts",
        location: { lineBase: 1, columnBase: 1, columnUnit: "utf16", line: 4, column: 3 },
      },
    ]);

    hero.setAttribute("data-fixture-lit-source", "src/card.ts");
    (page.target as HTMLElement).click();
    await settle();
    const malformed = h.pickerEvents("selectionChanged").at(-1)?.event as
      | { observations: Array<{ sourceCandidates: unknown[] }> }
      | undefined;
    expect(malformed?.observations[0]?.sourceCandidates).toEqual([]);
  });

  it("lets a core extractor and a plugin extractor share a mixed page", async () => {
    register(install());
    document.body.innerHTML =
      '<div id="app" data-v-app=""><fixture-lit-card></fixture-lit-card></div>';
    const h = makeHarness(shipped);
    await h.bind();
    await settleUntil(() => attemptSettled(h));

    expect(registry()?.has("vue")).toBe(true);
    expect(registry()?.has(PROVIDER_ID)).toBe(true);
    expect(
      h
        .kinds("extractor-installed")
        .map((payload) => payload.framework)
        .sort()
    ).toEqual(["vue", PROVIDER_ID].sort());
  });

  it("leaves DOM picking working when the entry is missing", async () => {
    register(install(null));
    const page = mountLitPage();
    cleanups.push(page.cleanup);
    const h = makeHarness(shipped);
    await h.bind();
    await settleUntil(() => attemptSettled(h));

    expect(h.kinds("extractor-installed")).toHaveLength(0);
    const issues = h.kinds("host-issue");
    expect(issues).toEqual([
      expect.objectContaining({
        issue: expect.objectContaining({ code: "extractor-failed", framework: PROVIDER_ID }),
      }),
    ]);
    (page.target as HTMLElement).click();
    await settle();
    expect(h.pickerEvents("selectionChanged")).toHaveLength(1);
  });

  it("reports an entry that throws while installing and keeps the other extractors", async () => {
    register(install('var __daintreeExtractor = { default() { throw new Error("boom"); } };'));
    document.body.innerHTML =
      '<div id="app" data-v-app=""><fixture-lit-card></fixture-lit-card></div>';
    const h = makeHarness(shipped);
    await h.bind();
    await settleUntil(() => attemptSettled(h));

    expect(registry()?.has("vue")).toBe(true);
    expect(registry()?.has(PROVIDER_ID)).toBe(false);
    expect(h.kinds("host-issue")).toEqual([
      expect.objectContaining({
        issue: expect.objectContaining({ code: "extractor-failed", framework: PROVIDER_ID }),
      }),
    ]);
  });

  it("refuses an entry that escapes its plugin directory through a symlink", async () => {
    const dir = install(null);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "daintree-outside-"));
    tempDirs.push(outside);
    fs.writeFileSync(path.join(outside, "lit.js"), guestEntry);
    fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
    fs.symlinkSync(outside, path.join(dir, "dist/picker"));
    register(dir);
    const page = mountLitPage();
    cleanups.push(page.cleanup);
    const h = makeHarness(shipped);
    await h.bind();
    await settleUntil(() => attemptSettled(h));

    expect(pluginAvailability(h)).toBe("failed");
    expect(registry()?.has(PROVIDER_ID) ?? false).toBe(false);
    expect(h.kinds("extractor-installed")).toHaveLength(0);
  });

  it("disposes the extractor when the plugin is disabled, leaving the rest", async () => {
    register(install());
    document.body.innerHTML =
      '<div id="app" data-v-app=""><fixture-lit-card></fixture-lit-card></div>';
    const h = makeHarness(shipped);
    await h.bind();
    await settleUntil(() => attemptSettled(h));
    expect(registry()?.has(PROVIDER_ID)).toBe(true);

    unregisterElementPickerProviders(PLUGIN_ID);
    await settleUntil(() => registry()?.has(PROVIDER_ID) === false);

    expect(registry()?.has(PROVIDER_ID)).toBe(false);
    expect(registry()?.has("vue")).toBe(true);
  });

  it("installs again in the document a navigation brings, and not before its detector matches", async () => {
    register(install());
    cleanups.push(litDetection());
    const page = mountLitPage();
    cleanups.push(page.cleanup);
    const h = makeHarness(shipped);
    await h.bind();
    await settleUntil(() => attemptSettled(h));
    expect(pluginInstalls(h)).toHaveLength(1);

    // The new document has no marker: nothing of the old install carries over.
    document.body.innerHTML = "<main>Plain</main>";
    page.cleanup();
    delete (globalThis as Record<string, unknown>).litElementVersions;
    h.navigate();
    await settle();
    await vi.advanceTimersByTimeAsync(LATE_PROBE_DELAY_MS);
    await settle();
    expect(pluginInstalls(h)).toHaveLength(1);
    expect(h.kinds("extractor-installed").filter((p) => p.documentEpoch > 0)).toHaveLength(0);

    // A later document that matches installs, once.
    cleanups.push(litDetection());
    h.navigate();
    await settleUntil(() => pluginInstalls(h).length === 2 && attemptSettled(h));
    expect(pluginInstalls(h)).toHaveLength(2);
    expect(h.kinds("extractor-installed").at(-1)).toMatchObject({ framework: PROVIDER_ID });
  });
});
