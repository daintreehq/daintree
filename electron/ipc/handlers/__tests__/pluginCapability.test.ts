// @vitest-environment node
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * These tests model Daintree's BrowserWindow/WebContentsView split, which the
 * pre-#11708 fixture did not: it returned a single `{ webContents }` object, so
 * "the window's webContents" and "the renderer running the app" were the same
 * object by construction and the routing bug could not be expressed, let alone
 * caught. Worse, `getAppWebContents()` falls back to `win.webContents` when no
 * app view is registered, so a fixture that skips registration passes
 * identically before and after the fix.
 *
 * So: a distinct shell WebContents and app-view WebContents, wired through the
 * REAL `webContentsRegistry`. Asserting the shell is never sent to is what makes
 * these tests fail against the old implementation.
 */

interface FakeWebContents extends EventEmitter {
  id: number;
  destroyed: boolean;
  isDestroyed: () => boolean;
  send: ReturnType<typeof vi.fn>;
  destroy: () => void;
}

let nextWebContentsId = 100;
/** What `webContents.fromId` finds, so the real project-view registry sees these. */
const liveWebContents = new Map<number, FakeWebContents>();

function makeWebContents(): FakeWebContents {
  const wc = new EventEmitter() as FakeWebContents;
  wc.id = nextWebContentsId++;
  liveWebContents.set(wc.id, wc);
  wc.destroyed = false;
  wc.isDestroyed = () => wc.destroyed;
  wc.send = vi.fn();
  wc.destroy = () => {
    wc.destroyed = true;
    wc.emit("destroyed");
  };
  return wc;
}

interface Harness {
  win: { id: number; webContents: FakeWebContents; isDestroyed: () => boolean };
  /** The BrowserWindow's own renderer — `about:blank`, no preload, no listener. */
  shellWebContents: FakeWebContents;
  /** The WebContentsView actually running the React app. */
  appView: { webContents: FakeWebContents };
  appWebContents: FakeWebContents;
}

let nextWindowId = 1;

function makeHarness(): Harness {
  const shellWebContents = makeWebContents();
  const appWebContents = makeWebContents();
  return {
    win: { id: nextWindowId++, webContents: shellWebContents, isDestroyed: () => false },
    shellWebContents,
    appView: { webContents: appWebContents },
    appWebContents,
  };
}

let harness: Harness | null = null;
/** A window focused in place of the harness's, which stays the primary one. */
let focusedInstead: Harness["win"] | null = null;

vi.mock("electron", () => ({
  app: {
    getPath: vi.fn((key: string) => `/mock/electron/${key}`),
    getVersion: vi.fn(() => "0.0.0"),
  },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  BrowserWindow: {
    getFocusedWindow: () => focusedInstead ?? harness?.win ?? null,
    getAllWindows: () => (harness ? [harness.win] : []),
    fromWebContents: () => null,
  },
  // The real webContentsRegistry imports both of these at module scope.
  WebContentsView: vi.fn(),
  webContents: { fromId: vi.fn((id: number) => liveWebContents.get(id) ?? null) },
}));

/** Windows the registry lists beyond focus and primary, each showing its app view. */
let registryWindows: Harness[] | null = null;
/** A window still showing its outgoing project's view while it switches away. */
let bridging: { windowId: number; projectId: string; webContentsId: number } | null = null;

vi.mock("../../../window/windowRef.js", () => ({
  getMainWindow: () => harness?.win ?? null,
  getWindowRegistry: () =>
    registryWindows || bridging
      ? {
          getPrimary: () => undefined,
          all: () =>
            (registryWindows ?? []).map((h) => ({
              browserWindow: h.win,
              services: { projectViewManager: { getActiveView: () => h.appView } },
            })),
          getByWindowId: (windowId: number) => {
            const bridge = bridging;
            if (bridge?.windowId !== windowId) return undefined;
            return {
              services: {
                projectViewManager: {
                  getOutgoingBridgeProjectId: () => bridge.projectId,
                  getProjectIdForWebContents: (id: number) =>
                    id === bridge.webContentsId ? bridge.projectId : null,
                },
              },
            };
          },
        }
      : null,
  getProjectViewManager: () => null,
}));

vi.mock("../../utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils.js")>()),
  broadcastToRenderer: vi.fn(),
}));

import {
  handleAcknowledgeConsent,
  handleGetOsNotifications,
  handleGetPanelAttention,
  handleGetHostTargeting,
  handleGetProjectTargeting,
  handleListPanelAttention,
  handleListPresetGrants,
  handleResolveConsent,
  handleRevokePresetGrant,
  handleSetOsNotifications,
  handleGetWorktreeDeleteNotes,
  handleSetWorktreeDeleteNotes,
  handleSetPanelAttention,
  handleSetHostTargeting,
  handleSetProjectTargeting,
  registerPluginCapabilityHandlers,
  _resetCapabilityConsentBridgeForTest,
} from "../pluginCapability.js";
import {
  registerAppView,
  registerCachedViewWebContents,
  registerProjectView,
  registerWebContents,
  unregisterAppView,
  unregisterProjectView,
} from "../../../window/webContentsRegistry.js";
import { _resetRemoteServicesForTest, registerRemoteService } from "../../../remote/runtime.js";
import { makeProjectPluginInstanceKey } from "../../../../shared/types/plugin.js";
import {
  _resetPluginFrontendRoutingForTesting,
  runInPluginInvocation,
  setPluginFrontendRouter,
  type PluginFrontend,
} from "../../../services/plugin/pluginFrontendRouting.js";
import type { ClientEndpoint } from "../../endpoint.js";
import { markProjectlessView } from "../../../window/projectlessViews.js";
import { broadcastToRenderer } from "../../utils.js";
import {
  getPluginCapabilityConsentService,
  getPluginCapabilityConsentStore,
  _resetPluginCapabilityServicesForTest,
} from "../../../services/plugin-capability/instances.js";
import {
  PLUGIN_CAPABILITY_CONSENT_DELIVERY_TIMEOUT_MS,
  PLUGIN_CAPABILITY_CONSENT_RESEND_INTERVAL_MS,
  PLUGIN_CAPABILITY_CONSENT_TIMEOUT_MS,
} from "../../../../shared/types/pluginCapabilityConsent.js";
import type { IpcContext } from "../../types.js";

function ctx(webContentsId: number): IpcContext {
  return {
    event: {} as never,
    webContentsId,
    senderWindow: null,
    projectId: null,
    endpoint: {} as IpcContext["endpoint"],
    client: {} as IpcContext["client"],
  };
}

/** Start a gated call and capture its settlement without an unhandled rejection. */
function startGatedCall(): Promise<{ ok: true } | { ok: false; err: Error }> {
  return getPluginCapabilityConsentService()
    .ensureAllowed("acme.x", "Acme", "shell:exec", ["shell:exec"])
    .then(
      () => ({ ok: true }) as const,
      (err: Error) => ({ ok: false, err }) as const
    );
}

/** The requestId of the Nth push made to a given WebContents. */
function pushedRequestId(wc: FakeWebContents, callIndex = 0): string {
  const call = wc.send.mock.calls[callIndex] as [string, { payload: { requestId: string } }];
  return call[1].payload.requestId;
}

beforeEach(() => {
  harness = makeHarness();
  registerAppView(harness.win as never, harness.appView as never);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  getPluginCapabilityConsentService();
});

afterEach(() => {
  liveWebContents.clear();
  _resetCapabilityConsentBridgeForTest();
  _resetPluginCapabilityServicesForTest();
  if (harness) unregisterAppView(harness.win as never);
  harness = null;
  vi.restoreAllMocks();
});

describe("pluginCapability consent bridge — routing (#11708)", () => {
  it("pushes the prompt to the app view's renderer, never the BrowserWindow shell", async () => {
    const dispose = registerPluginCapabilityHandlers();
    const settled = startGatedCall();

    // The app renderer got it...
    expect(harness!.appWebContents.send).toHaveBeenCalledTimes(1);
    const pushed = harness!.appWebContents.send.mock.calls[0][1] as {
      name: string;
      payload: { requestId: string; capability: string };
    };
    expect(pushed.name).toBe("plugin-capability:consent-request");
    expect(pushed.payload.capability).toBe("shell:exec");

    // ...and the shell — an `about:blank` document with no preload bridge — did
    // not. This is the assertion that fails against the pre-#11708 code.
    expect(harness!.shellWebContents.send).not.toHaveBeenCalled();

    await handleAcknowledgeConsent(ctx(harness!.appWebContents.id), {
      requestId: pushed.payload.requestId,
    });
    await handleResolveConsent(ctx(harness!.appWebContents.id), {
      requestId: pushed.payload.requestId,
      decision: "approved-once",
    });
    await expect(settled).resolves.toEqual({ ok: true });

    dispose();
  });

  it.each(["custom", "plugin"] as const)(
    "pushes a %s preset's prompt with the whole summary, and a grant on approval (#16324)",
    async (source) => {
      const dispose = registerPluginCapabilityHandlers();
      const summary = {
        agentId: "claude",
        agentName: "Claude",
        presetId: "zai",
        presetName: "Z.ai",
        source,
        args: ["--model", "glm"],
        dangerousMode: "on" as const,
        permissionLevel: "skip" as const,
        envNames: ["TOKEN"],
        fallbacks: [],
        fallbackOnRateLimit: false,
      };
      const settled = getPluginCapabilityConsentService().ensurePresetLaunchAllowed(
        "acme.x",
        "Acme",
        summary,
        "f1",
        ["agent:launch-preset"],
        "global"
      );
      const pushed = harness!.appWebContents.send.mock.calls[0][1] as {
        payload: { requestId: string; capability: string; preset?: unknown };
      };
      expect(pushed.payload.capability).toBe("agent:launch-preset");
      expect(pushed.payload.preset).toEqual(summary);

      await handleAcknowledgeConsent(ctx(harness!.appWebContents.id), {
        requestId: pushed.payload.requestId,
      });
      await handleResolveConsent(ctx(harness!.appWebContents.id), {
        requestId: pushed.payload.requestId,
        decision: "approved-and-pin",
      });
      await expect(settled).resolves.toBeUndefined();
      expect(await handleListPresetGrants({ pluginId: "acme.x" })).toEqual([
        expect.objectContaining({
          agentId: "claude",
          presetId: "zai",
          presetName: "Z.ai",
          source,
          scopeKey: "global",
        }),
      ]);
      await handleRevokePresetGrant({
        pluginId: "acme.x",
        agentId: "claude",
        presetId: "zai",
        source,
        scopeKey: "global",
      });
      expect(await handleListPresetGrants({ pluginId: "acme.x" })).toEqual([]);
      await expect(
        handleRevokePresetGrant({
          pluginId: "acme.x",
          agentId: "claude",
          presetId: "zai",
          source: "elsewhere" as never,
          scopeKey: "global",
        })
      ).rejects.toThrow();
      dispose();
    }
  );

  it("pins the response to the app view, so the shell's id cannot answer", async () => {
    const dispose = registerPluginCapabilityHandlers();
    const settled = startGatedCall();
    const requestId = pushedRequestId(harness!.appWebContents);

    // The shell webContents is a real, live WebContents in production — it just
    // isn't the one holding the dialog. It must not be able to approve.
    await handleAcknowledgeConsent(ctx(harness!.shellWebContents.id), { requestId });
    await handleResolveConsent(ctx(harness!.shellWebContents.id), {
      requestId,
      decision: "approved-and-pin",
    });

    await handleResolveConsent(ctx(harness!.appWebContents.id), {
      requestId,
      decision: "rejected",
    });
    const outcome = await settled;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      // The shell's attempt neither approved nor changed how the real answer is
      // reported — this is the app view's rejection, not a delivery failure.
      expect(outcome.err.message).toContain("was denied");
      expect(outcome.err.message).not.toContain("could not present");
      expect(outcome.err.message).not.toContain("timed out");
    }

    dispose();
  });
});

describe("pluginCapability consent bridge — delivery acknowledgement (#11708)", () => {
  it("settles undeliverable well before the decision timeout when nothing acknowledges", async () => {
    vi.useFakeTimers();
    try {
      const dispose = registerPluginCapabilityHandlers();
      const settled = startGatedCall();

      await vi.advanceTimersByTimeAsync(PLUGIN_CAPABILITY_CONSENT_DELIVERY_TIMEOUT_MS);

      const outcome = await settled;
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        // Fails closed, but does not claim the user refused.
        expect(outcome.err.message).toContain("PERMISSION_REQUIRED");
        expect(outcome.err.message).toContain("could not present");
        expect(outcome.err.message).not.toContain("was denied");
      }

      dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up on delivery far sooner than the five-minute decision window", () => {
    // The original bug held the plugin for the full decision timeout before
    // reporting a denial. Delivery failure must be detected in a fraction of it.
    expect(PLUGIN_CAPABILITY_CONSENT_DELIVERY_TIMEOUT_MS).toBeLessThan(
      PLUGIN_CAPABILITY_CONSENT_TIMEOUT_MS / 10
    );
    expect(PLUGIN_CAPABILITY_CONSENT_RESEND_INTERVAL_MS).toBeLessThan(
      PLUGIN_CAPABILITY_CONSENT_DELIVERY_TIMEOUT_MS
    );
  });

  it("re-pushes an unacknowledged prompt, then stops once it is acknowledged", async () => {
    vi.useFakeTimers();
    try {
      const dispose = registerPluginCapabilityHandlers();
      const settled = startGatedCall();
      const requestId = pushedRequestId(harness!.appWebContents);

      expect(harness!.appWebContents.send).toHaveBeenCalledTimes(1);

      // A renderer mid-cold-start isn't listening yet; the re-push is what lets
      // it receive the prompt once React mounts instead of losing it.
      await vi.advanceTimersByTimeAsync(PLUGIN_CAPABILITY_CONSENT_RESEND_INTERVAL_MS);
      expect(harness!.appWebContents.send).toHaveBeenCalledTimes(2);
      // Same request, not a second dialog.
      expect(pushedRequestId(harness!.appWebContents, 1)).toBe(requestId);

      await handleAcknowledgeConsent(ctx(harness!.appWebContents.id), { requestId });

      const callsAtAck = harness!.appWebContents.send.mock.calls.length;
      await vi.advanceTimersByTimeAsync(PLUGIN_CAPABILITY_CONSENT_RESEND_INTERVAL_MS * 3);
      expect(harness!.appWebContents.send).toHaveBeenCalledTimes(callsAtAck);

      await handleResolveConsent(ctx(harness!.appWebContents.id), {
        requestId,
        decision: "approved-once",
      });
      await expect(settled).resolves.toEqual({ ok: true });

      dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts the five-minute decision clock only after acknowledgement", async () => {
    vi.useFakeTimers();
    try {
      const dispose = registerPluginCapabilityHandlers();
      const settled = startGatedCall();
      const requestId = pushedRequestId(harness!.appWebContents);

      // Acknowledge late — the user's full decision window should start here,
      // not at push time, so a slow delivery doesn't eat into their time.
      await vi.advanceTimersByTimeAsync(PLUGIN_CAPABILITY_CONSENT_RESEND_INTERVAL_MS);
      await handleAcknowledgeConsent(ctx(harness!.appWebContents.id), { requestId });

      await vi.advanceTimersByTimeAsync(PLUGIN_CAPABILITY_CONSENT_TIMEOUT_MS - 1);
      await handleResolveConsent(ctx(harness!.appWebContents.id), {
        requestId,
        decision: "approved-and-pin",
      });

      await expect(settled).resolves.toEqual({ ok: true });
      dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports an acknowledged-but-unanswered prompt as a timeout, not a denial", async () => {
    vi.useFakeTimers();
    try {
      const dispose = registerPluginCapabilityHandlers();
      const settled = startGatedCall();
      const requestId = pushedRequestId(harness!.appWebContents);

      await handleAcknowledgeConsent(ctx(harness!.appWebContents.id), { requestId });
      await vi.advanceTimersByTimeAsync(PLUGIN_CAPABILITY_CONSENT_TIMEOUT_MS);

      const outcome = await settled;
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.err.message).toContain("timed out");
        expect(outcome.err.message).not.toContain("was denied");
        expect(outcome.err.message).not.toContain("could not present");
      }

      // A reply arriving after the request is gone is a no-op.
      await handleResolveConsent(ctx(harness!.appWebContents.id), {
        requestId,
        decision: "approved-and-pin",
      });

      dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores an acknowledgement from a different sender and still fails delivery", async () => {
    vi.useFakeTimers();
    try {
      const dispose = registerPluginCapabilityHandlers();
      const settled = startGatedCall();
      const requestId = pushedRequestId(harness!.appWebContents);

      // A sibling renderer must not be able to vouch for delivery on behalf of
      // the renderer that was actually targeted.
      await handleAcknowledgeConsent(ctx(9999), { requestId });
      await vi.advanceTimersByTimeAsync(PLUGIN_CAPABILITY_CONSENT_DELIVERY_TIMEOUT_MS);

      const outcome = await settled;
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.err.message).toContain("could not present");

      dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats a decision arriving before the acknowledgement as proof of delivery", async () => {
    vi.useFakeTimers();
    try {
      const dispose = registerPluginCapabilityHandlers();
      const settled = startGatedCall();
      const requestId = pushedRequestId(harness!.appWebContents);

      // The reply itself proves the prompt was displayed and answered, so it
      // must settle rather than being overtaken by the delivery deadline.
      await handleResolveConsent(ctx(harness!.appWebContents.id), {
        requestId,
        decision: "approved-once",
      });
      await expect(settled).resolves.toEqual({ ok: true });

      // Every timer the request owned is gone. Asserting the count directly
      // matters: a leaked timer would just fire against a deleted map entry and
      // no-op, so advancing the clock alone proves nothing.
      expect(vi.getTimerCount()).toBe(0);
      dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("settles undeliverable when a re-push throws after the first push succeeded", async () => {
    vi.useFakeTimers();
    try {
      const dispose = registerPluginCapabilityHandlers();
      const settled = startGatedCall();
      expect(harness!.appWebContents.send).toHaveBeenCalledTimes(1);

      // The renderer can go away between the initial push and a retry; the
      // retry's failure path is separate code from the initial one.
      harness!.appWebContents.send.mockImplementation(() => {
        throw new Error("render frame was disposed");
      });
      await vi.advanceTimersByTimeAsync(PLUGIN_CAPABILITY_CONSENT_RESEND_INTERVAL_MS);

      const outcome = await settled;
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.err.message).toContain("could not present");
      // Settled on the retry, not by waiting out the delivery deadline.
      expect(vi.getTimerCount()).toBe(0);

      dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps concurrent prompts for different capabilities independent", async () => {
    vi.useFakeTimers();
    try {
      const dispose = registerPluginCapabilityHandlers();
      const service = getPluginCapabilityConsentService();
      const shell = service
        .ensureAllowed("acme.x", "Acme", "shell:exec", ["shell:exec", "git:write"])
        .then(
          () => ({ ok: true }) as const,
          (err: Error) => ({ ok: false, err }) as const
        );
      const git = service.ensureAllowed("acme.x", "Acme", "git:write", ["shell:exec", "git:write"]);
      git.catch(() => {});

      expect(harness!.appWebContents.send).toHaveBeenCalledTimes(2);
      const shellId = pushedRequestId(harness!.appWebContents, 0);
      const gitId = pushedRequestId(harness!.appWebContents, 1);
      expect(shellId).not.toBe(gitId);

      // Answering one must not settle or disturb the other.
      await handleAcknowledgeConsent(ctx(harness!.appWebContents.id), { requestId: shellId });
      await handleResolveConsent(ctx(harness!.appWebContents.id), {
        requestId: shellId,
        decision: "approved-once",
      });
      await expect(shell).resolves.toEqual({ ok: true });

      // Tearing down settles everything still pending.
      dispose();
      await expect(git).rejects.toThrow(/could not present/);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("pluginCapability consent bridge — unpromptable states (#11708)", () => {
  it("puts a prompt to the project window behind a focused window with no project", async () => {
    const dispose = registerPluginCapabilityHandlers();
    const canopy = makeHarness();
    registerAppView(canopy.win as never, canopy.appView as never);
    markProjectlessView(canopy.appWebContents as never, canopy.win as never);
    focusedInstead = canopy.win;

    const settled = startGatedCall();

    expect(canopy.appWebContents.send).not.toHaveBeenCalled();
    expect(harness!.appWebContents.send).toHaveBeenCalledTimes(1);
    const requestId = pushedRequestId(harness!.appWebContents);
    await handleAcknowledgeConsent(ctx(harness!.appWebContents.id), { requestId });
    await handleResolveConsent(ctx(harness!.appWebContents.id), {
      requestId,
      decision: "approved-once",
    });
    await expect(settled).resolves.toEqual({ ok: true });

    focusedInstead = null;
    unregisterAppView(canopy.win as never);
    canopy.appWebContents.destroy();
    dispose();
  });

  it("fails fast as undeliverable when there is no window to prompt in", async () => {
    const dispose = registerPluginCapabilityHandlers();
    unregisterAppView(harness!.win as never);
    const saved = harness;
    harness = null; // no focused window, no primary window

    const outcome = await startGatedCall();
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.err.message).toContain("could not present");
      expect(outcome.err.message).not.toContain("was denied");
    }

    harness = saved;
    dispose();
  });

  it("fails as undeliverable when the push itself throws", async () => {
    const dispose = registerPluginCapabilityHandlers();
    harness!.appWebContents.send.mockImplementation(() => {
      throw new Error("render frame was disposed");
    });

    const outcome = await startGatedCall();
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.err.message).toContain("could not present");

    dispose();
  });

  it("fails as undeliverable when the target renderer is destroyed before acknowledging", async () => {
    const dispose = registerPluginCapabilityHandlers();
    const settled = startGatedCall();

    harness!.appWebContents.destroy();

    const outcome = await settled;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.err.message).toContain("could not present");

    dispose();
  });

  it("fails as undeliverable when the renderer is destroyed after acknowledging", async () => {
    const dispose = registerPluginCapabilityHandlers();
    const settled = startGatedCall();
    const requestId = pushedRequestId(harness!.appWebContents);

    await handleAcknowledgeConsent(ctx(harness!.appWebContents.id), { requestId });
    // The dialog the user was looking at went away with the renderer — they
    // never answered it, so this is still not a denial.
    harness!.appWebContents.destroy();

    const outcome = await settled;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.err.message).toContain("could not present");

    dispose();
  });

  it("settles pending prompts as undeliverable when the handlers are torn down", async () => {
    const dispose = registerPluginCapabilityHandlers();
    const settled = startGatedCall();

    dispose();

    const outcome = await settled;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.err.message).toContain("could not present");
  });
});

describe("pluginCapability consent bridge — where a local plugin's prompt may open (#17214)", () => {
  const REMOTE_HOST = "staging-server";
  const opened: Harness[] = [];
  const looseViews: FakeWebContents[] = [];

  /** Another window, its app view showing `viewKey` (a host-scoped project key) or nothing. */
  function openWindow(viewKey: string | null): Harness {
    const h = makeHarness();
    registerAppView(h.win as never, h.appView as never);
    if (viewKey !== null) registerProjectView(viewKey, h.appWebContents as never);
    opened.push(h);
    return h;
  }

  function showInPrimary(viewKey: string): void {
    registerProjectView(viewKey, harness!.appWebContents as never);
  }

  function startProjectGatedCall(
    projectId: string
  ): Promise<{ ok: true } | { ok: false; err: Error }> {
    return getPluginCapabilityConsentService()
      .ensureAllowed(makeProjectPluginInstanceKey(projectId, "acme.x"), "Acme", "shell:exec", [
        "shell:exec",
      ])
      .then(
        () => ({ ok: true }) as const,
        (err: Error) => ({ ok: false, err }) as const
      );
  }

  async function approveIn(wc: FakeWebContents): Promise<void> {
    const requestId = pushedRequestId(wc);
    await handleAcknowledgeConsent(ctx(wc.id), { requestId });
    await handleResolveConsent(ctx(wc.id), { requestId, decision: "approved-once" });
  }

  function expectUndeliverable(outcome: { ok: true } | { ok: false; err: Error }): void {
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.err.message).toContain("could not present");
      expect(outcome.err.message).not.toContain("was denied");
    }
  }

  afterEach(() => {
    focusedInstead = null;
    registryWindows = null;
    bridging = null;
    _resetPluginFrontendRoutingForTesting();
    for (const h of opened.splice(0)) {
      unregisterProjectView(h.appWebContents.id);
      unregisterAppView(h.win as never);
      h.appWebContents.destroy();
    }
    for (const wc of looseViews.splice(0)) {
      unregisterProjectView(wc.id);
      wc.destroy();
    }
    if (harness) unregisterProjectView(harness.appWebContents.id);
    _resetRemoteServicesForTest();
  });

  it("keeps an app-global plugin's prompt out of a focused window showing a Remote Host's project", async () => {
    const dispose = registerPluginCapabilityHandlers();
    showInPrimary("proj-local");
    const remote = openWindow(`${REMOTE_HOST}:proj-r`);
    focusedInstead = remote.win;

    const settled = startGatedCall();

    expect(remote.appWebContents.send).not.toHaveBeenCalled();
    expect(harness!.appWebContents.send).toHaveBeenCalledTimes(1);
    await approveIn(harness!.appWebContents);
    await expect(settled).resolves.toEqual({ ok: true });
    dispose();
  });

  it("keeps it out of a window bound to a Remote Host before any project shows there", async () => {
    const dispose = registerPluginCapabilityHandlers();
    const remote = openWindow(null);
    registerRemoteService("windowHosts", {
      viewHost: (id: number) => (id === remote.appWebContents.id ? REMOTE_HOST : "local"),
      windowHost: (id: number) => (id === remote.win.id ? REMOTE_HOST : "local"),
    } as never);
    focusedInstead = remote.win;

    const settled = startGatedCall();

    expect(remote.appWebContents.send).not.toHaveBeenCalled();
    expect(harness!.appWebContents.send).toHaveBeenCalledTimes(1);
    await approveIn(harness!.appWebContents);
    await expect(settled).resolves.toEqual({ ok: true });
    dispose();
  });

  it("settles undeliverable when the only window is on a Remote Host", async () => {
    const dispose = registerPluginCapabilityHandlers();
    showInPrimary(`${REMOTE_HOST}:proj-r`);

    expectUndeliverable(await startGatedCall());
    expect(harness!.appWebContents.send).not.toHaveBeenCalled();
    dispose();
  });

  it("puts a project plugin's prompt over its own project, not the focused project", async () => {
    const dispose = registerPluginCapabilityHandlers();
    showInPrimary("proj-b");
    const projectA = openWindow("proj-a");

    const settled = startProjectGatedCall("proj-a");

    expect(harness!.appWebContents.send).not.toHaveBeenCalled();
    expect(projectA.appWebContents.send).toHaveBeenCalledTimes(1);
    await approveIn(projectA.appWebContents);
    await expect(settled).resolves.toEqual({ ok: true });
    dispose();
  });

  it("prefers the focused window when the project is open in more than one", async () => {
    const dispose = registerPluginCapabilityHandlers();
    const focused = openWindow("proj-a");
    showInPrimary("proj-a");
    const other = openWindow("proj-a");
    focusedInstead = focused.win;

    const settled = startProjectGatedCall("proj-a");

    expect(harness!.appWebContents.send).not.toHaveBeenCalled();
    expect(other.appWebContents.send).not.toHaveBeenCalled();
    expect(focused.appWebContents.send).toHaveBeenCalledTimes(1);
    await approveIn(focused.appWebContents);
    await expect(settled).resolves.toEqual({ ok: true });
    dispose();
  });

  it("then the primary window, when the focused one shows something else", async () => {
    const dispose = registerPluginCapabilityHandlers();
    const before = openWindow("proj-a");
    showInPrimary("proj-a");
    const after = openWindow("proj-a");
    focusedInstead = openWindow("proj-b").win;

    const settled = startProjectGatedCall("proj-a");

    expect(before.appWebContents.send).not.toHaveBeenCalled();
    expect(after.appWebContents.send).not.toHaveBeenCalled();
    expect(harness!.appWebContents.send).toHaveBeenCalledTimes(1);
    await approveIn(harness!.appWebContents);
    await expect(settled).resolves.toEqual({ ok: true });
    dispose();
  });

  it("asks in the project's view a window still shows while it switches away", async () => {
    const dispose = registerPluginCapabilityHandlers();
    // The window's app view is already the incoming project's, while the
    // outgoing one stays on screen, not yet cached, until the incoming paints.
    const switching = openWindow("proj-b");
    // Registered to the window under the same project, but not the view its
    // manager is bridging, so it is not what the window shows.
    const stray = makeWebContents();
    const outgoing = makeWebContents();
    looseViews.push(stray, outgoing);
    for (const wc of [stray, outgoing]) {
      registerWebContents(wc as never, switching.win as never);
      registerProjectView("proj-a", wc as never);
    }
    bridging = { windowId: switching.win.id, projectId: "proj-a", webContentsId: outgoing.id };

    const settled = startProjectGatedCall("proj-a");

    expect(switching.appWebContents.send).not.toHaveBeenCalled();
    expect(stray.send).not.toHaveBeenCalled();
    expect(outgoing.send).toHaveBeenCalledTimes(1);
    await approveIn(outgoing);
    await expect(settled).resolves.toEqual({ ok: true });
    dispose();
  });

  it("settles undeliverable when the project has no view, rather than asking over another project", async () => {
    const dispose = registerPluginCapabilityHandlers();
    showInPrimary("proj-b");

    expectUndeliverable(await startProjectGatedCall("proj-a"));
    expect(harness!.appWebContents.send).not.toHaveBeenCalled();
    dispose();
  });

  it("passes over a view still restoring out of sight for one a window shows", async () => {
    const dispose = registerPluginCapabilityHandlers();
    showInPrimary("proj-b");
    // A background restore registers its view in the focused window, neither
    // attached nor cached until it hydrates.
    const restoring = makeWebContents();
    looseViews.push(restoring);
    registerWebContents(restoring as never, harness!.win as never);
    registerProjectView("proj-a", restoring as never);
    const shown = openWindow("proj-a");

    const settled = startProjectGatedCall("proj-a");

    expect(restoring.send).not.toHaveBeenCalled();
    expect(shown.appWebContents.send).toHaveBeenCalledTimes(1);
    await approveIn(shown.appWebContents);
    await expect(settled).resolves.toEqual({ ok: true });
    dispose();
  });

  it("settles undeliverable when the project's only view is cached out of sight", async () => {
    const dispose = registerPluginCapabilityHandlers();
    showInPrimary("proj-b");
    const projectA = openWindow("proj-a");
    registerCachedViewWebContents(projectA.appWebContents as never);

    expectUndeliverable(await startProjectGatedCall("proj-a"));
    expect(projectA.appWebContents.send).not.toHaveBeenCalled();
    expect(harness!.appWebContents.send).not.toHaveBeenCalled();
    dispose();
  });

  it("falls back to another local window when the focused and primary ones are on a Remote Host", async () => {
    const dispose = registerPluginCapabilityHandlers();
    showInPrimary(`${REMOTE_HOST}:proj-r`);
    const local = openWindow("proj-local");
    registryWindows = [harness!, local];

    const settled = startGatedCall();

    expect(harness!.appWebContents.send).not.toHaveBeenCalled();
    expect(local.appWebContents.send).toHaveBeenCalledTimes(1);
    await approveIn(local.appWebContents);
    await expect(settled).resolves.toEqual({ ok: true });
    dispose();
  });

  it("asks an app-global plugin's question over the project of the call that raised it", async () => {
    setPluginFrontendRouter({ resolve: () => ({ kind: "local" }), onChange: () => () => {} });
    const dispose = registerPluginCapabilityHandlers();
    showInPrimary("proj-b");
    const projectA = openWindow("proj-a");
    const caller = {
      kind: "local-view",
      projectId: "proj-a",
      isClosed: () => false,
    } as unknown as ClientEndpoint;

    const settled = runInPluginInvocation("acme.x", caller, () => startGatedCall());

    expect(harness!.appWebContents.send).not.toHaveBeenCalled();
    expect(projectA.appWebContents.send).toHaveBeenCalledTimes(1);
    await approveIn(projectA.appWebContents);
    await expect(settled).resolves.toEqual({ ok: true });
    dispose();
  });

  it("asks an app-global plugin's question in the focused window ahead of the primary one", async () => {
    const dispose = registerPluginCapabilityHandlers();
    showInPrimary("proj-b");
    const focused = openWindow("proj-a");
    focusedInstead = focused.win;

    const settled = startGatedCall();

    expect(harness!.appWebContents.send).not.toHaveBeenCalled();
    expect(focused.appWebContents.send).toHaveBeenCalledTimes(1);
    await approveIn(focused.appWebContents);
    await expect(settled).resolves.toEqual({ ok: true });
    dispose();
  });

  it("refuses a Remote Host's view even when a project id names that host", async () => {
    const dispose = registerPluginCapabilityHandlers();
    const remote = openWindow(`${REMOTE_HOST}:proj-a`);
    focusedInstead = remote.win;

    expectUndeliverable(await startProjectGatedCall(`${REMOTE_HOST}:proj-a`));
    expect(remote.appWebContents.send).not.toHaveBeenCalled();
    dispose();
  });

  it("never takes a Remote Host's project of the same id for the plugin's own", async () => {
    const dispose = registerPluginCapabilityHandlers();
    showInPrimary("proj-b");
    const remote = openWindow(`${REMOTE_HOST}:proj-a`);
    focusedInstead = remote.win;

    expectUndeliverable(await startProjectGatedCall("proj-a"));
    expect(remote.appWebContents.send).not.toHaveBeenCalled();
    expect(harness!.appWebContents.send).not.toHaveBeenCalled();
    dispose();
  });
});

describe("pluginCapability consent bridge — decisions", () => {
  it("persists the grant on approve-and-pin so a second call never prompts", async () => {
    const dispose = registerPluginCapabilityHandlers();
    const first = startGatedCall();
    const requestId = pushedRequestId(harness!.appWebContents);

    await handleAcknowledgeConsent(ctx(harness!.appWebContents.id), { requestId });
    await handleResolveConsent(ctx(harness!.appWebContents.id), {
      requestId,
      decision: "approved-and-pin",
    });
    await expect(first).resolves.toEqual({ ok: true });

    const pushesAfterGrant = harness!.appWebContents.send.mock.calls.length;
    await expect(startGatedCall()).resolves.toEqual({ ok: true });
    expect(harness!.appWebContents.send).toHaveBeenCalledTimes(pushesAfterGrant);

    dispose();
  });

  it("still says the plugin was denied when the user actually rejects", async () => {
    const dispose = registerPluginCapabilityHandlers();
    const settled = startGatedCall();
    const requestId = pushedRequestId(harness!.appWebContents);

    await handleAcknowledgeConsent(ctx(harness!.appWebContents.id), { requestId });
    await handleResolveConsent(ctx(harness!.appWebContents.id), {
      requestId,
      decision: "rejected",
    });

    const outcome = await settled;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.err.message).toContain("was denied");
      expect(outcome.err.message).not.toContain("could not present");
      expect(outcome.err.message).not.toContain("timed out");
    }

    dispose();
  });

  it("is a no-op for an unknown requestId on both reply channels", async () => {
    await expect(
      handleResolveConsent(ctx(harness!.appWebContents.id), {
        requestId: "does-not-exist",
        decision: "rejected",
      })
    ).resolves.toBeUndefined();
    await expect(
      handleAcknowledgeConsent(ctx(harness!.appWebContents.id), { requestId: "does-not-exist" })
    ).resolves.toBeUndefined();
  });

  it("ignores a reply from a different sender and keeps waiting", async () => {
    vi.useFakeTimers();
    try {
      const dispose = registerPluginCapabilityHandlers();
      const settled = startGatedCall();
      const requestId = pushedRequestId(harness!.appWebContents);
      await handleAcknowledgeConsent(ctx(harness!.appWebContents.id), { requestId });

      // Must not settle, and must not disarm the decision clock either.
      await handleResolveConsent(ctx(9999), { requestId, decision: "approved-and-pin" });

      await vi.advanceTimersByTimeAsync(PLUGIN_CAPABILITY_CONSENT_TIMEOUT_MS);
      const outcome = await settled;
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.err.message).toContain("timed out");

      dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("pluginCapability consent bridge — offer-back after a replacing install (#14019)", () => {
  const GRANTS = [
    { pluginId: "acme.x", capability: "terminal:read", scopeKey: "global" },
    { pluginId: "acme.x", capability: "project:dispatch", scopeKey: "global" },
  ] as const;

  function offerBack() {
    return getPluginCapabilityConsentService().offerRestore({
      pluginId: "acme.x",
      pluginDisplayName: "Acme",
      grants: GRANTS,
      declaredCapabilities: ["terminal:read", "project:dispatch"],
      isCurrent: () => true,
    });
  }

  it("pushes one prompt listing the grants, and restores them all on approval", async () => {
    const dispose = registerPluginCapabilityHandlers();
    const restored = offerBack();

    expect(harness!.appWebContents.send).toHaveBeenCalledTimes(1);
    const pushed = harness!.appWebContents.send.mock.calls[0][1] as {
      name: string;
      payload: Record<string, unknown> & { requestId: string };
    };
    expect(pushed.name).toBe("plugin-capability:consent-request");
    expect(pushed.payload).toEqual({
      requestId: pushed.payload.requestId,
      pluginId: "acme.x",
      pluginDisplayName: "Acme",
      restore: ["terminal:read", "project:dispatch"],
      declaredCapabilities: ["terminal:read", "project:dispatch"],
    });

    const { requestId } = pushed.payload;
    await handleAcknowledgeConsent(ctx(harness!.appWebContents.id), { requestId });
    await handleResolveConsent(ctx(harness!.appWebContents.id), {
      requestId,
      decision: "approved-and-pin",
    });

    await expect(restored).resolves.toBe(true);
    const store = getPluginCapabilityConsentStore();
    for (const grant of GRANTS) expect(store.hasGrant(grant)).toBe(true);
    // The switch reads back on, so "Allow project targeting" is on again.
    await expect(handleGetProjectTargeting({ pluginId: "acme.x" })).resolves.toBe(true);

    dispose();
  });

  it("leaves the grants off when the offer is declined", async () => {
    const dispose = registerPluginCapabilityHandlers();
    const restored = offerBack();
    const requestId = pushedRequestId(harness!.appWebContents);

    await handleResolveConsent(ctx(harness!.appWebContents.id), {
      requestId,
      decision: "rejected",
    });

    await expect(restored).resolves.toBe(false);
    expect(getPluginCapabilityConsentStore().list()).toEqual([]);

    dispose();
  });
});

describe("pluginCapability project targeting switch (#13119)", () => {
  it("is off until turned on, and off again once turned off", async () => {
    expect(await handleGetProjectTargeting({ pluginId: "acme.orchestrator" })).toBe(false);

    expect(await handleSetProjectTargeting({ pluginId: "acme.orchestrator", enabled: true })).toBe(
      true
    );
    expect(await handleGetProjectTargeting({ pluginId: "acme.orchestrator" })).toBe(true);
    expect(
      getPluginCapabilityConsentStore().hasGrant({
        pluginId: "acme.orchestrator",
        capability: "project:dispatch",
        scopeKey: "global",
      })
    ).toBe(true);
    // Per plugin: another plugin is untouched.
    expect(await handleGetProjectTargeting({ pluginId: "acme.other" })).toBe(false);

    expect(await handleSetProjectTargeting({ pluginId: "acme.orchestrator", enabled: false })).toBe(
      false
    );
    expect(await handleGetProjectTargeting({ pluginId: "acme.orchestrator" })).toBe(false);
  });

  it("is purged with the plugin's other grants on uninstall", async () => {
    await handleSetProjectTargeting({ pluginId: "acme.orchestrator", enabled: true });
    getPluginCapabilityConsentService().revokeAllForPlugin("acme.orchestrator");
    expect(await handleGetProjectTargeting({ pluginId: "acme.orchestrator" })).toBe(false);
  });

  it("rejects when the switch could not be saved, instead of reporting it as set", async () => {
    vi.spyOn(getPluginCapabilityConsentStore(), "setGrant").mockReturnValue(false);
    await expect(
      handleSetProjectTargeting({ pluginId: "acme.orchestrator", enabled: false })
    ).rejects.toThrow(/could not be saved/);
  });

  it("rejects malformed input rather than writing a grant", async () => {
    await expect(handleGetProjectTargeting({ pluginId: "" })).rejects.toThrow(/pluginId/);
    await expect(
      handleSetProjectTargeting({ pluginId: "acme.orchestrator", enabled: "yes" as never })
    ).rejects.toThrow(/enabled/);
    expect(await handleGetProjectTargeting({ pluginId: "acme.orchestrator" })).toBe(false);
  });
});

describe("pluginCapability host targeting switch (#16767)", () => {
  it("is its own grant, off until turned on, separate from project targeting", async () => {
    expect(await handleGetHostTargeting({ pluginId: "acme.orchestrator" })).toBe(false);

    expect(await handleSetHostTargeting({ pluginId: "acme.orchestrator", enabled: true })).toBe(
      true
    );
    expect(await handleGetHostTargeting({ pluginId: "acme.orchestrator" })).toBe(true);
    expect(
      getPluginCapabilityConsentStore().hasGrant({
        pluginId: "acme.orchestrator",
        capability: "host:dispatch",
        scopeKey: "global",
      })
    ).toBe(true);
    expect(await handleGetProjectTargeting({ pluginId: "acme.orchestrator" })).toBe(false);
    expect(await handleGetHostTargeting({ pluginId: "acme.other" })).toBe(false);

    expect(await handleSetHostTargeting({ pluginId: "acme.orchestrator", enabled: false })).toBe(
      false
    );
    expect(await handleGetHostTargeting({ pluginId: "acme.orchestrator" })).toBe(false);
  });

  it("is purged with the plugin's other grants on uninstall, and refuses malformed input", async () => {
    await handleSetHostTargeting({ pluginId: "acme.orchestrator", enabled: true });
    getPluginCapabilityConsentService().revokeAllForPlugin("acme.orchestrator");
    expect(await handleGetHostTargeting({ pluginId: "acme.orchestrator" })).toBe(false);

    await expect(handleGetHostTargeting({ pluginId: "" })).rejects.toThrow(/pluginId/);
    await expect(
      handleSetHostTargeting({ pluginId: "acme.orchestrator", enabled: "yes" as never })
    ).rejects.toThrow(/enabled/);
  });
});

describe("pluginCapability OS notifications switch (#13505)", () => {
  it("is its own grant, separate from project targeting", async () => {
    expect(await handleGetOsNotifications({ pluginId: "acme.orchestrator" })).toBe(false);

    expect(await handleSetOsNotifications({ pluginId: "acme.orchestrator", enabled: true })).toBe(
      true
    );
    expect(
      getPluginCapabilityConsentStore().hasGrant({
        pluginId: "acme.orchestrator",
        capability: "notification:os",
        scopeKey: "global",
      })
    ).toBe(true);
    expect(await handleGetProjectTargeting({ pluginId: "acme.orchestrator" })).toBe(false);
    expect(await handleGetOsNotifications({ pluginId: "acme.other" })).toBe(false);

    expect(await handleSetOsNotifications({ pluginId: "acme.orchestrator", enabled: false })).toBe(
      false
    );
  });

  it("is purged with the plugin's other grants on uninstall", async () => {
    await handleSetOsNotifications({ pluginId: "acme.orchestrator", enabled: true });
    getPluginCapabilityConsentService().revokeAllForPlugin("acme.orchestrator");
    expect(await handleGetOsNotifications({ pluginId: "acme.orchestrator" })).toBe(false);
  });

  it("rejects a failed save and malformed input", async () => {
    await expect(handleGetOsNotifications({ pluginId: "" })).rejects.toThrow(/pluginId/);
    await expect(
      handleSetOsNotifications({ pluginId: "acme.orchestrator", enabled: 1 as never })
    ).rejects.toThrow(/enabled/);
    vi.spyOn(getPluginCapabilityConsentStore(), "setGrant").mockReturnValue(false);
    await expect(
      handleSetOsNotifications({ pluginId: "acme.orchestrator", enabled: true })
    ).rejects.toThrow(/could not be saved/);
  });
});

describe("pluginCapability attention views switch (#13821)", () => {
  const provenanceBroadcasts = () =>
    vi
      .mocked(broadcastToRenderer)
      .mock.calls.filter(
        ([channel, payload]) =>
          channel === "events:push" &&
          JSON.stringify(payload) ===
            JSON.stringify({ name: "plugin:provenance-changed", payload: {} })
      ).length;

  beforeEach(() => vi.mocked(broadcastToRenderer).mockClear());

  it("is its own off-by-default grant, listed by instance id", async () => {
    expect(await handleGetPanelAttention({ pluginId: "acme.board" })).toBe(false);
    expect(await handleListPanelAttention()).toEqual([]);

    expect(await handleSetPanelAttention({ pluginId: "acme.board", enabled: true })).toBe(true);
    await handleSetOsNotifications({ pluginId: "acme.other", enabled: true });

    expect(await handleGetPanelAttention({ pluginId: "acme.board" })).toBe(true);
    expect(await handleGetOsNotifications({ pluginId: "acme.board" })).toBe(false);
    expect(await handleListPanelAttention()).toEqual(["acme.board"]);

    expect(await handleSetPanelAttention({ pluginId: "acme.board", enabled: false })).toBe(false);
    expect(await handleListPanelAttention()).toEqual([]);
  });

  it("announces every flip, so each view re-reads the granted set", async () => {
    await handleSetPanelAttention({ pluginId: "acme.board", enabled: true });
    await handleSetPanelAttention({ pluginId: "acme.board", enabled: false });
    expect(provenanceBroadcasts()).toBe(2);
  });

  it("still announces a failed save, since a failed off is revoked in memory", async () => {
    await handleSetPanelAttention({ pluginId: "acme.board", enabled: true });
    vi.mocked(broadcastToRenderer).mockClear();
    vi.spyOn(getPluginCapabilityConsentStore(), "setGrant").mockReturnValue(false);

    await expect(
      handleSetPanelAttention({ pluginId: "acme.board", enabled: false })
    ).rejects.toThrow(/could not be saved/);
    expect(provenanceBroadcasts()).toBe(1);
  });

  it("is purged on uninstall and rejects malformed input", async () => {
    await handleSetPanelAttention({ pluginId: "acme.board", enabled: true });
    getPluginCapabilityConsentService().revokeAllForPlugin("acme.board");
    expect(await handleListPanelAttention()).toEqual([]);
    vi.mocked(broadcastToRenderer).mockClear();

    await expect(handleGetPanelAttention({ pluginId: "" })).rejects.toThrow(/pluginId/);
    await expect(
      handleSetPanelAttention({ pluginId: "acme.board", enabled: "yes" as never })
    ).rejects.toThrow(/enabled/);
    expect(provenanceBroadcasts()).toBe(0);
  });
});

// ── Host mode: consent goes to the frontend that drives the project ──

import { PluginFrontendMethod } from "../../../services/plugin/pluginFrontendRequests.js";

describe("pluginCapability consent bridge — Host mode routing", () => {
  let frontend: PluginFrontend = { kind: "local" };

  beforeEach(() => {
    _resetPluginFrontendRoutingForTesting();
    setPluginFrontendRouter({ resolve: () => frontend, onChange: () => () => {} });
  });

  afterEach(() => {
    _resetPluginFrontendRoutingForTesting();
  });

  it("denies at once when nobody is attached — no dialog here, no hang", async () => {
    frontend = { kind: "none", reason: "vacant" };
    const dispose = registerPluginCapabilityHandlers();
    const settled = await startGatedCall();
    expect(settled.ok).toBe(false);
    expect((settled as { err: Error }).err.message).toMatch(/^PERMISSION_REQUIRED:/);
    expect(harness!.appWebContents.send).not.toHaveBeenCalled();
    dispose();
  });

  it("asks the driving remote frontend and honours its decision", async () => {
    const request = vi.fn(async () => "approved-once");
    frontend = {
      kind: "remote",
      endpoint: { request, isClosed: () => false } as unknown as ClientEndpoint,
    };
    const dispose = registerPluginCapabilityHandlers();
    await expect(startGatedCall()).resolves.toEqual({ ok: true });
    expect(request).toHaveBeenCalledWith(
      PluginFrontendMethod.CONSENT,
      {
        pluginId: "acme.x",
        pluginDisplayName: "Acme",
        capability: "shell:exec",
        declaredCapabilities: ["shell:exec"],
      },
      { timeoutMs: expect.any(Number) }
    );
    expect(harness!.appWebContents.send).not.toHaveBeenCalled();
    dispose();
  });

  it("never forwards an offer-back to a remote frontend or holds it for nobody (#14019)", async () => {
    const offer = () =>
      getPluginCapabilityConsentService().offerRestore({
        pluginId: "acme.x",
        pluginDisplayName: "Acme",
        grants: [{ pluginId: "acme.x", capability: "project:dispatch", scopeKey: "global" }],
        declaredCapabilities: ["project:dispatch"],
        isCurrent: () => true,
      });
    // Would approve if asked, so forwarding the offer would show up as a restore.
    const request = vi.fn(async () => "approved-and-pin");
    frontend = {
      kind: "remote",
      endpoint: { request, isClosed: () => false } as unknown as ClientEndpoint,
    };
    const dispose = registerPluginCapabilityHandlers();
    await expect(offer()).resolves.toBe(false);
    expect(request).not.toHaveBeenCalled();

    frontend = { kind: "none", reason: "vacant" };
    await expect(offer()).resolves.toBe(false);

    expect(harness!.appWebContents.send).not.toHaveBeenCalled();
    expect(getPluginCapabilityConsentStore().list()).toEqual([]);
    dispose();
  });

  it("never asks a remote frontend about a preset, whose wire can't carry its summary (#16324)", async () => {
    const request = vi.fn(async () => "approved-and-pin");
    frontend = {
      kind: "remote",
      endpoint: { request, isClosed: () => false } as unknown as ClientEndpoint,
    };
    const dispose = registerPluginCapabilityHandlers();
    await expect(
      getPluginCapabilityConsentService().ensurePresetLaunchAllowed(
        "acme.x",
        "Acme",
        {
          agentId: "claude",
          agentName: "Claude",
          presetId: "zai",
          presetName: "Z.ai",
          source: "custom",
          args: [],
          dangerousMode: "on",
          permissionLevel: "skip",
          envNames: [],
          fallbacks: [],
          fallbackOnRateLimit: false,
        },
        "f1",
        ["agent:launch-preset"],
        "global"
      )
    ).rejects.toThrow(/^PERMISSION_REQUIRED:/);
    expect(request).not.toHaveBeenCalled();
    expect(getPluginCapabilityConsentStore().list()).toEqual([]);
    dispose();
  });

  it("treats a remote answer it can't read, or a lost link, as undeliverable", async () => {
    frontend = {
      kind: "remote",
      endpoint: {
        request: vi.fn(async () => "yes please"),
        isClosed: () => false,
      } as unknown as ClientEndpoint,
    };
    const dispose = registerPluginCapabilityHandlers();
    expect((await startGatedCall()).ok).toBe(false);
    frontend = {
      kind: "remote",
      endpoint: {
        request: vi.fn(async () => {
          throw new Error("HOST_DISCONNECTED");
        }),
        isClosed: () => false,
      } as unknown as ClientEndpoint,
    };
    expect((await startGatedCall()).ok).toBe(false);
    dispose();
  });
});

describe("pluginCapability consent bridge — a driver that lost the lease", () => {
  afterEach(() => _resetPluginFrontendRoutingForTesting());

  it("does not accept an approval from a window that no longer drives the project", async () => {
    _resetPluginFrontendRoutingForTesting();
    const former = { isClosed: () => false } as unknown as ClientEndpoint;
    const current = { request: vi.fn(), isClosed: () => false } as unknown as ClientEndpoint;
    let frontend: PluginFrontend = { kind: "remote", endpoint: former };
    (former as { request: unknown }).request = vi.fn(async () => {
      frontend = { kind: "remote", endpoint: current };
      return "approved-and-pin";
    });
    setPluginFrontendRouter({ resolve: () => frontend, onChange: () => () => {} });
    const dispose = registerPluginCapabilityHandlers();
    const settled = await startGatedCall();
    expect(settled.ok).toBe(false);
    dispose();
  });

  it("does not accept an approval from the same window after it lost and retook the lease", async () => {
    _resetPluginFrontendRoutingForTesting();
    const endpoint = { isClosed: () => false } as unknown as ClientEndpoint;
    let frontend: PluginFrontend = { kind: "remote", endpoint, leaseId: 1 };
    (endpoint as { request: unknown }).request = vi.fn(async () => {
      frontend = { kind: "remote", endpoint, leaseId: 3 };
      return "approved-and-pin";
    });
    setPluginFrontendRouter({ resolve: () => frontend, onChange: () => () => {} });
    const dispose = registerPluginCapabilityHandlers();
    const settled = await startGatedCall();
    expect(settled.ok).toBe(false);
    dispose();
  });
});

describe("pluginCapability worktree delete notes switch (#13805)", () => {
  afterEach(async () => {
    await handleSetWorktreeDeleteNotes({ pluginId: "acme.records", enabled: true });
  });

  it("starts on, turns off for that plugin alone, and turns back on", async () => {
    expect(await handleGetWorktreeDeleteNotes({ pluginId: "acme.records" })).toBe(true);
    expect(await handleSetWorktreeDeleteNotes({ pluginId: "acme.records", enabled: false })).toBe(
      false
    );
    expect(await handleGetWorktreeDeleteNotes({ pluginId: "acme.records" })).toBe(false);
    expect(await handleGetWorktreeDeleteNotes({ pluginId: "acme.other" })).toBe(true);
    expect(await handleSetWorktreeDeleteNotes({ pluginId: "acme.records", enabled: true })).toBe(
      true
    );
  });

  it("rejects malformed input", async () => {
    await expect(handleGetWorktreeDeleteNotes({ pluginId: "../escape" })).rejects.toThrow(
      /pluginId/
    );
    await expect(
      handleSetWorktreeDeleteNotes({ pluginId: "acme.records", enabled: "no" as never })
    ).rejects.toThrow(/enabled/);
  });
});
