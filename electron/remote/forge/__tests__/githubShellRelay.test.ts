import { afterEach, describe, expect, it, vi } from "vitest";

const registry = vi.hoisted(() => ({
  views: new Map<number, { projectKey: string | null }>(),
}));

vi.mock("../../../window/webContentsRegistry.js", () => ({
  resolveLiveWebContents: (id: number) => (registry.views.has(id) ? { id } : null),
  getProjectForWebContents: (id: number) => registry.views.get(id)?.projectKey ?? null,
}));

import type { AnyForgeProviderImpl } from "../../../../shared/types/forge.js";
import { toHostScopedKey } from "../../../../shared/types/remoteHosts.js";
import type { ViewReverseRequest } from "../../client/RemoteHostManager.js";
import {
  _resetForgeWritesInFlightForTesting,
  answerGitHubRelay,
  expectForgeWrite,
} from "../githubShellRelay.js";

const HOST = "studio";
const VIEW = 21;
const REPO = {
  host: "github.com",
  owner: "acme",
  repo: "widgets",
  rawData: null,
};

function fakeImpl(credential: boolean) {
  return {
    getCredentials: vi.fn(async () =>
      credential ? { kind: "bearer" as const, value: "shell-token" } : null
    ),
    getPR: vi.fn(async (...args: unknown[]) => {
      if ((args[0] as { host?: string }).host === "ghe.acme.test") {
        throw new Error("No GitHub token for ghe.acme.test. Set it in Settings.");
      }
      return { number: 7, args };
    }),
    getRateLimit: vi.fn(async () => ({ remaining: 12 })),
    mergePR: vi.fn(async () => ({ merged: true })),
    batchLookups: { getCIStatuses: vi.fn(async () => new Map([[7, null]])) },
  };
}

function ask(
  payload: unknown,
  impl: ReturnType<typeof fakeImpl> | undefined,
  { hostId = HOST, webContentsId = VIEW } = {}
) {
  const request: ViewReverseRequest = {
    hostId,
    webContentsId,
    method: "forge.github.v1",
    payload,
  };
  return answerGitHubRelay(request, {
    resolveImpl: async () => impl as unknown as AnyForgeProviderImpl | undefined,
  });
}

function showHostProject(webContentsId = VIEW, hostId = HOST): void {
  registry.views.set(webContentsId, {
    projectKey: toHostScopedKey(hostId, "project-1"),
  });
}

afterEach(() => {
  registry.views.clear();
  _resetForgeWritesInFlightForTesting();
});

describe("answerGitHubRelay", () => {
  it("answers a read with this machine's provider, passing the arguments through", async () => {
    showHostProject();
    const impl = fakeImpl(true);
    const answer = await ask({ path: "getPR", args: [REPO, 7, { fresh: true }] }, impl);
    expect(answer).toEqual({
      ok: true,
      value: { number: 7, args: [REPO, 7, { fresh: true }] },
    });
  });

  it("answers capability reads, Maps and all", async () => {
    showHostProject();
    const answer = await ask(
      { path: "batchLookups.getCIStatuses", args: [REPO, [7]] },
      fakeImpl(true)
    );
    expect(answer.ok && answer.value).toEqual(new Map([[7, null]]));
  });

  it("drops anything but the repository's identity before calling the provider", async () => {
    showHostProject();
    const impl = fakeImpl(true);
    await ask(
      {
        path: "getPR",
        args: [{ ...REPO, projectPath: "/srv/acme", rawData: { big: 1 } }, 7],
      },
      impl
    );
    expect(impl.getPR).toHaveBeenCalledWith(REPO, 7);
  });

  it("says it has no credential to lend rather than calling GitHub without one", async () => {
    showHostProject();
    const impl = fakeImpl(false);
    await expect(ask({ path: "getPR", args: [REPO, 7] }, impl)).resolves.toEqual({
      ok: false,
      reason: "no-credential",
    });
    expect(impl.getPR).not.toHaveBeenCalled();
    await expect(ask({ path: "getPR", args: [REPO, 7] }, undefined)).resolves.toEqual({
      ok: false,
      reason: "no-credential",
    });
  });

  it("says it has no credential for a server its token doesn't cover", async () => {
    showHostProject();
    const impl = fakeImpl(true);
    await expect(
      ask({ path: "getPR", args: [{ ...REPO, host: "ghe.acme.test" }, 7] }, impl)
    ).resolves.toEqual({ ok: false, reason: "no-credential" });
  });

  it("answers the account's rate limit, which names no repository", async () => {
    showHostProject();
    await expect(ask({ path: "getRateLimit", args: [] }, fakeImpl(true))).resolves.toEqual({
      ok: true,
      value: { remaining: 12 },
    });
    await expect(ask({ path: "getPR", args: [] }, fakeImpl(true))).rejects.toMatchObject({
      code: "VALIDATION",
    });
  });

  it("refuses a write nobody here asked for, and makes one while a view's write is in flight", async () => {
    showHostProject();
    const impl = fakeImpl(true);
    await expect(ask({ path: "mergePR", args: [REPO, 7] }, impl)).rejects.toMatchObject({
      code: "PERMISSION",
    });
    expect(impl.mergePR).not.toHaveBeenCalled();

    const release = expectForgeWrite(HOST, VIEW);
    await expect(ask({ path: "mergePR", args: [REPO, 7] }, impl)).resolves.toEqual({
      ok: true,
      value: { merged: true },
    });
    release();
    release();
    await expect(ask({ path: "mergePR", args: [REPO, 7] }, impl)).rejects.toMatchObject({
      code: "PERMISSION",
    });
  });

  it("doesn't let one view's write in flight open writes through another view", async () => {
    showHostProject(VIEW);
    showHostProject(VIEW + 1);
    const release = expectForgeWrite(HOST, VIEW);
    await expect(
      ask({ path: "mergePR", args: [REPO, 7] }, fakeImpl(true), { webContentsId: VIEW + 1 })
    ).rejects.toMatchObject({ code: "PERMISSION" });
    release();
  });

  it("doesn't let one host's write in flight open writes for another host", async () => {
    showHostProject(VIEW, "other-host");
    const release = expectForgeWrite(HOST, VIEW);
    await expect(
      ask({ path: "mergePR", args: [REPO, 7] }, fakeImpl(true), {
        hostId: "other-host",
      })
    ).rejects.toMatchObject({ code: "PERMISSION" });
    release();
  });

  it("refuses operations off the list and malformed repositories", async () => {
    showHostProject();
    const impl = fakeImpl(true);
    await expect(ask({ path: "setCredentials", args: [null] }, impl)).rejects.toMatchObject({
      code: "VALIDATION",
    });
    await expect(
      ask({ path: "getPR", args: [{ ...REPO, owner: "../x" }, 7] }, impl)
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(
      ask({ path: "getPR", args: [{ ...REPO, host: "evil.example/path" }, 7] }, impl)
    ).rejects.toMatchObject({ code: "VALIDATION" });
    expect(impl.getPR).not.toHaveBeenCalled();
  });

  it("answers only through a live view of the asking host", async () => {
    const impl = fakeImpl(true);
    await expect(ask({ path: "getPR", args: [REPO, 7] }, impl)).rejects.toMatchObject({
      code: "HOST_DISCONNECTED",
    });
    showHostProject(VIEW, "other-host");
    await expect(ask({ path: "getPR", args: [REPO, 7] }, impl)).rejects.toMatchObject({
      code: "VALIDATION",
    });
    expect(impl.getPR).not.toHaveBeenCalled();
  });
});
