import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { serializePtyPanel } from "@/panels/terminal/serializer";
import type { PtyPanelData } from "@shared/types/panel";

type SavedSnapshot = Parameters<typeof buildArgsForRespawn>[0];

vi.mock("@/utils/logger", () => ({
  logWarn: vi.fn(),
}));

const getMergedPresetMock = vi.hoisted(() => vi.fn());

vi.mock("@/config/agents", () => ({
  isRegisteredAgent: (type: string) =>
    ["claude", "gemini", "antigravity", "codex", "opencode", "grok"].includes(type),
  getAgentConfig: (id: string) => ({
    command: id,
    name: id.charAt(0).toUpperCase() + id.slice(1),
  }),
  getMergedPreset: (...args: unknown[]) => getMergedPresetMock(...args),
  // Pass-through: global env sanitization is tested separately in agents-adversarial
  sanitizeAgentEnv: (env: Record<string, unknown> | undefined) => {
    if (!env || typeof env !== "object") return undefined;
    const result: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) {
      if (typeof v === "string") result[k] = v;
    }
    return Object.keys(result).length > 0 ? result : undefined;
  },
}));

vi.mock("@/store/ccrPresetsStore", () => ({
  useCcrPresetsStore: {
    getState: vi.fn(() => ({ ccrPresetsByAgent: {} })),
  },
}));

const buildResumeCommandMock = vi.fn(
  (
    agentId: string,
    sessionId: string,
    _flags?: string[],
    baseCommand?: string
  ): string | undefined => `${baseCommand ?? agentId} --resume ${sessionId}`
);

const buildResumeLatestCommandMock = vi.fn(
  (_agentId: string, _flags?: string[], _baseCommand?: string): string | undefined => undefined
);

const generateAgentCommandMock = vi.hoisted(() =>
  vi.fn(
    (base: string, _entry?: unknown, _agentId?: string, _options?: unknown): string =>
      `${base} --generated`
  )
);

vi.mock("@shared/types", async () => {
  const actual = await vi.importActual<typeof import("@shared/types")>("@shared/types");
  return {
    ...actual,
    generateAgentCommand: (base: string, entry: unknown, agentId: string, options: unknown) =>
      generateAgentCommandMock(base, entry, agentId, options),
    buildResumeCommand: (...args: unknown[]) =>
      buildResumeCommandMock(...(args as [string, string, string[]?, string?])),
    buildResumeLatestCommand: (...args: unknown[]) =>
      buildResumeLatestCommandMock(...(args as [string, string[]?, string?])),
  };
});

const {
  inferAgentIdFromTitle,
  resolveAgentId,
  buildArgsForBackendTerminal,
  buildArgsForReconnectedFallback,
  buildArgsForRespawn,
  buildArgsForNonPtyRecreation,
  buildArgsForOrphanedTerminal,
  inferWorktreeIdFromCwd,
} = await import("../statePatcher");
const { parkIfSavedInBackground } = await import("../backgroundParking");
type SavedTerminalData = import("../statePatcher").SavedTerminalData;
type AddTerminalArgs = import("../statePatcher").AddTerminalArgs;

beforeEach(() => {
  buildResumeCommandMock.mockReset();
  buildResumeCommandMock.mockImplementation(
    (agentId: string, sessionId: string, _flags?: string[], baseCommand?: string) =>
      `${baseCommand ?? agentId} --resume ${sessionId}`
  );
  buildResumeLatestCommandMock.mockReset();
  buildResumeLatestCommandMock.mockImplementation(() => undefined);
  generateAgentCommandMock.mockReset();
  generateAgentCommandMock.mockImplementation(
    (base: string, _entry?: unknown, _agentId?: string, _options?: unknown) => `${base} --generated`
  );
});

/** A new conversation, under one id on the command and the record alike (#18552). */
function expectFreshLaunch(
  launch: { command?: string; agentSessionId?: string },
  command: string,
  executable = "claude"
): void {
  expect(launch.agentSessionId).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  expect(launch.command).toBe(
    command.replace(executable, `${executable} --session-id '${launch.agentSessionId}'`)
  );
}

describe("inferAgentIdFromTitle", () => {
  it("returns existing agentId when provided", () => {
    expect(inferAgentIdFromTitle("Claude AI", "agent", "gemini", "t1", "test")).toBe("gemini");
  });

  it("returns undefined for non-PTY kind (e.g. browser)", () => {
    expect(inferAgentIdFromTitle("Claude", "browser", undefined, "t1", "test")).toBeUndefined();
  });

  it("does not mine plain terminal titles (avoids #5777 respawn takeover regression)", () => {
    // A user-renamed plain terminal "Claude notes" must not be silently
    // promoted to a Claude agent terminal on respawn. Title mining is gated
    // on the legacy kind: "agent" marker — plain terminals do not enter.
    expect(
      inferAgentIdFromTitle("Claude notes", "terminal", undefined, "t1", "test")
    ).toBeUndefined();
  });

  it("infers claude from title", () => {
    expect(inferAgentIdFromTitle("Claude Code", "agent", undefined, "t1", "test")).toBe("claude");
  });

  it("infers gemini from title", () => {
    expect(inferAgentIdFromTitle("Gemini Pro", "agent", undefined, "t1", "test")).toBe("gemini");
  });

  it("infers antigravity from title", () => {
    expect(inferAgentIdFromTitle("Antigravity", "agent", undefined, "t1", "test")).toBe(
      "antigravity"
    );
  });

  it("infers codex from title", () => {
    expect(inferAgentIdFromTitle("Codex CLI", "agent", undefined, "t1", "test")).toBe("codex");
  });

  it("infers opencode from title", () => {
    expect(inferAgentIdFromTitle("OpenCode Terminal", "agent", undefined, "t1", "test")).toBe(
      "opencode"
    );
  });

  it("returns undefined for unrecognized agent title", () => {
    expect(
      inferAgentIdFromTitle("Unknown Agent", "agent", undefined, "t1", "test")
    ).toBeUndefined();
  });
});

describe("resolveAgentId", () => {
  it("returns fallback agentId when primary is undefined", () => {
    expect(resolveAgentId(undefined, "gemini")).toBe("gemini");
  });

  it("prefers primary over fallback", () => {
    expect(resolveAgentId("claude", "gemini")).toBe("claude");
  });

  it("returns undefined when both are undefined", () => {
    expect(resolveAgentId(undefined, undefined)).toBeUndefined();
  });
});

describe("the account a live process reports (#18598)", () => {
  const live = {
    id: "t1",
    cwd: "/p",
    launchAgentId: "codex",
    agentAccountId: "personal",
    agentAccountDir: "/home/me/.codex-personal",
  };
  const account = {
    agentAccountId: "personal",
    env: { CODEX_HOME: "/home/me/.codex-personal" },
  };

  afterEach(() => {
    getMergedPresetMock.mockReset();
  });

  it("goes onto a pane rebuilt with no snapshot", () => {
    expect(buildArgsForOrphanedTerminal(live, "/p")).toMatchObject(account);
  });

  it("outranks a snapshot that lost it or names an earlier one, keeping its other env", () => {
    const earlier = {
      id: "t1",
      agentAccountId: "company",
      env: { codex_home: "/home/me/.codex-company", KEEP: "1" },
    };
    for (const build of [buildArgsForBackendTerminal, buildArgsForReconnectedFallback]) {
      expect(build(live, { id: "t1" }, "/p")).toMatchObject(account);
      const args = build(live, earlier, "/p");
      expect(args.agentAccountId).toBe("personal");
      expect(args.env).toEqual({ KEEP: "1", CODEX_HOME: "/home/me/.codex-personal" });
    }
  });

  it("doesn't pass for the whole launch env when that pane is later restored cold", () => {
    getMergedPresetMock.mockReturnValue({
      id: "zai",
      name: "Z.ai",
      env: { PROVIDER: "z", CODEX_HOME: "/home/me/.codex-preset" },
    });
    const saved = {
      kind: "terminal" as const,
      agentId: "codex",
      cwd: "/p",
      location: "grid" as const,
      agentPresetId: "zai",
      agentAccountId: "personal",
    };
    const restoredEnv = (env: Record<string, string>) =>
      buildArgsForRespawn(
        { id: "t1", ...saved, env },
        "terminal",
        "/p",
        { agents: { codex: {} } },
        false,
        undefined
      ).env;

    expect(restoredEnv(account.env)).toEqual({ PROVIDER: "z", ...account.env });
    // Anything beside the folder was captured at launch, and is replayed whole (#10922).
    expect(restoredEnv({ ...account.env, KEEP: "1" })).toEqual({ ...account.env, KEEP: "1" });
  });

  it("leaves the snapshot's account when the host names none", () => {
    const saved = { id: "t1", ...account };
    expect(
      buildArgsForBackendTerminal({ id: "t1", cwd: "/p", launchAgentId: "codex" }, saved, "/p")
    ).toMatchObject(account);
  });
});

describe("buildArgsForBackendTerminal", () => {
  it("takes the launcher from the same side as the preset (#18595)", () => {
    const live = {
      id: "t1",
      cwd: "/p",
      agentPresetId: "wrapped",
      agentLauncherPresetId: "wrapped",
    };
    const markerFor = (saved: { agentPresetId?: string; agentLauncherPresetId?: string }) =>
      buildArgsForBackendTerminal(live, { id: "t1", ...saved }, "/p").agentLauncherPresetId;
    expect(markerFor({})).toBe("wrapped");
    expect(markerFor({ agentPresetId: "plain" })).toBeUndefined();
    expect(markerFor({ agentPresetId: "other", agentLauncherPresetId: "other" })).toBe("other");
    expect(markerFor({ agentLauncherPresetId: "deleted" })).toBe("wrapped");
    expect(markerFor({ agentPresetId: "wrapped" })).toBe("wrapped");
  });

  it("builds args from backend terminal data", () => {
    const backend = {
      id: "t1",
      kind: "terminal" as const,
      title: "Shell",
      cwd: "/project",
      worktreeId: "wt1",
      agentState: undefined,
      lastStateChange: undefined,
    };
    const saved = {
      id: "t1",
      location: "grid",
      exitBehavior: undefined,
      agentSessionId: undefined,
      agentLaunchFlags: undefined,
    };

    const result = buildArgsForBackendTerminal(backend, saved, "/fallback");
    expect(result.existingId).toBe("t1");
    expect(result.cwd).toBe("/project");
    expect(result.kind).toBe("terminal");
    expect(result.location).toBe("grid");
  });

  it("hands a rebuilt pane the label the host observed, and nothing when it has none (#18369)", () => {
    const saved = { id: "t1", location: "grid" };
    expect(
      buildArgsForBackendTerminal(
        { id: "t1", cwd: "/p", lastObservedTitle: "Fix the login flow" },
        saved,
        "/p"
      ).lastObservedTitle
    ).toBe("Fix the login flow");
    expect(
      "lastObservedTitle" in buildArgsForBackendTerminal({ id: "t1", cwd: "/p" }, saved, "/p")
    ).toBe(false);
    expect(
      buildArgsForReconnectedFallback(
        { id: "t1", cwd: "/p", lastObservedTitle: "Fix the login flow" },
        saved,
        "/p"
      ).lastObservedTitle
    ).toBe("Fix the login flow");
  });

  it("falls back to projectRoot when backend cwd is empty", () => {
    const result = buildArgsForBackendTerminal(
      { id: "t1", cwd: "", title: "Test" },
      { id: "t1", location: "grid" },
      "/project"
    );
    expect(result.cwd).toBe("/project");
  });

  // #13046: Main doesn't track caller ownership, so the snapshot's is kept only
  // while the live flag list still ends with it.
  it("keeps the snapshot's caller flags while the live flags still end with them", () => {
    const result = buildArgsForBackendTerminal(
      { id: "t1", cwd: "/p", agentLaunchFlags: ["--live", "--effort", "high"] },
      {
        id: "t1",
        location: "grid",
        agentLaunchFlags: ["--saved", "--effort", "high"],
        callerLaunchFlags: ["--effort", "high"],
      },
      "/p"
    );
    expect(result.agentLaunchFlags).toEqual(["--live", "--effort", "high"]);
    expect(result.callerLaunchFlags).toEqual(["--effort", "high"]);
  });

  it("drops the snapshot's caller flags when the live flags diverged", () => {
    const result = buildArgsForBackendTerminal(
      { id: "t1", cwd: "/p", agentLaunchFlags: ["--effort", "high", "--live"] },
      {
        id: "t1",
        location: "grid",
        agentLaunchFlags: ["--effort", "high"],
        callerLaunchFlags: ["--effort", "high"],
      },
      "/p"
    );
    expect(result.callerLaunchFlags).toBeUndefined();
  });

  it("falls back to saved.launchAgentId when backend record lost it", () => {
    // Mirrors buildArgsForReconnectedFallback's saved-agentId recovery so a
    // PTY-host restart that wiped backend.launchAgentId doesn't strip the panel's
    // agent identity if the renderer state still has it.
    const result = buildArgsForBackendTerminal(
      { id: "t1", cwd: "/p", launchAgentId: undefined },
      { id: "t1", location: "grid", launchAgentId: "claude" },
      "/p"
    );
    expect(result.launchAgentId).toBe("claude");
  });

  it("includes dev-preview browser fields", () => {
    const result = buildArgsForBackendTerminal(
      { id: "t1", cwd: "/p", kind: "dev-preview" },
      {
        id: "t1",
        location: "grid",
        command: "npm run dev",
        browserUrl: "http://localhost:3000",
        browserZoom: 1.5,
        devPreviewConsoleOpen: true,
      },
      "/p"
    );
    expect(result.devCommand).toBe("npm run dev");
    expect(result.browserUrl).toBe("http://localhost:3000");
    expect(result.browserZoom).toBe(1.5);
    expect(result.devPreviewConsoleOpen).toBe(true);
  });

  it("keeps every known dev-preview console tab and rejects unknown values", () => {
    for (const tab of ["output", "console", "diagnostics"] as const) {
      const result = buildArgsForBackendTerminal(
        { id: "t1", cwd: "/p", kind: "dev-preview" },
        { id: "t1", location: "grid", devPreviewConsoleTab: tab },
        "/p"
      );
      expect(result.devPreviewConsoleTab).toBe(tab);
    }

    const rejected = buildArgsForBackendTerminal(
      { id: "t1", cwd: "/p", kind: "dev-preview" },
      {
        id: "t1",
        location: "grid",
        devPreviewConsoleTab: "bogus" as unknown as "output",
      },
      "/p"
    );
    expect(rejected.devPreviewConsoleTab).toBeUndefined();
  });

  it("excludes browser fields for non-dev-preview", () => {
    const result = buildArgsForBackendTerminal(
      { id: "t1", cwd: "/p", kind: "terminal" },
      { id: "t1", location: "grid", browserUrl: "http://example.com" },
      "/p"
    );
    expect(result.browserUrl).toBeUndefined();
    expect(result.devCommand).toBeUndefined();
  });

  it('infers agentId from backend title on legacy kind:"agent" and emits terminal kind', () => {
    // Legacy persistence: backend reports kind:"agent" with no explicit
    // agentId. Title mining recovers the identity; the returned args emit
    // the normalized kind:"terminal" per the #5777 collapse.
    const result = buildArgsForBackendTerminal(
      { id: "t1", cwd: "/p", kind: "agent", title: "Claude Code" },
      { id: "t1", location: "grid" },
      "/p"
    );
    expect(result.launchAgentId).toBe("claude");
    expect(result.kind).toBe("terminal");
  });

  it("prefers saved title over backend title to preserve user renames", () => {
    const result = buildArgsForBackendTerminal(
      { id: "t1", cwd: "/p", kind: "terminal", title: "Shell" },
      { id: "t1", location: "grid", title: "My Custom Name" },
      "/p"
    );
    expect(result.title).toBe("My Custom Name");
  });

  it("falls back to backend title when saved title is missing", () => {
    const result = buildArgsForBackendTerminal(
      { id: "t1", cwd: "/p", kind: "terminal", title: "Shell" },
      { id: "t1", location: "grid" },
      "/p"
    );
    expect(result.title).toBe("Shell");
  });

  it("uses saved worktreeId (renderer-owned layout state)", () => {
    const result = buildArgsForBackendTerminal(
      { id: "t1", cwd: "/p", kind: "terminal", title: "Claude" },
      { id: "t1", location: "grid", worktreeId: "wt-dragged" },
      "/p"
    );
    expect(result.worktreeId).toBe("wt-dragged");
  });

  it('remaps the retired agentState "running" to "working" (issue #5810)', () => {
    const result = buildArgsForBackendTerminal(
      {
        id: "t1",
        cwd: "/p",
        kind: "terminal",
        title: "Shell",
        agentState: "running" as never,
      },
      { id: "t1", location: "grid" },
      "/p"
    );
    expect(result.agentState).toBe("working");
  });

  it("restores the waiting reason for a waiting terminal (attention survives eviction)", () => {
    const result = buildArgsForBackendTerminal(
      {
        id: "t1",
        cwd: "/p",
        kind: "terminal",
        title: "Claude",
        agentState: "waiting",
        waitingReason: "approval",
      },
      { id: "t1", location: "grid" },
      "/p"
    );
    expect(result.agentState).toBe("waiting");
    expect(result.waitingReason).toBe("approval");
  });

  it("drops the waiting reason when the restored state is not waiting", () => {
    const result = buildArgsForBackendTerminal(
      {
        id: "t1",
        cwd: "/p",
        kind: "terminal",
        title: "Claude",
        agentState: "working",
        waitingReason: "approval",
      },
      { id: "t1", location: "grid" },
      "/p"
    );
    expect(result.waitingReason).toBeUndefined();
  });

  it("restores an approval wait's kind only beside the approval it qualifies (#18170)", () => {
    const restore = (fields: Record<string, unknown>) =>
      buildArgsForBackendTerminal(
        { id: "t1", cwd: "/p", kind: "terminal", title: "Claude", ...fields },
        { id: "t1", location: "grid" },
        "/p"
      );
    expect(
      restore({ agentState: "waiting", waitingReason: "approval", approvalKind: "trust" })
        .approvalKind
    ).toBe("trust");
    expect(
      restore({ agentState: "waiting", waitingReason: "prompt", approvalKind: "trust" })
        .approvalKind
    ).toBeUndefined();
    expect(
      restore({ agentState: "working", waitingReason: "approval", approvalKind: "trust" })
        .approvalKind
    ).toBeUndefined();
    expect(
      restore({ agentState: "waiting", waitingReason: "approval", approvalKind: "tool" })
        .approvalKind
    ).toBeUndefined();
  });

  it("drops junk waiting-reason values off the wire", () => {
    const result = buildArgsForBackendTerminal(
      {
        id: "t1",
        cwd: "/p",
        kind: "terminal",
        title: "Claude",
        agentState: "waiting",
        waitingReason: "permission" as never,
      },
      { id: "t1", location: "grid" },
      "/p"
    );
    expect(result.agentState).toBe("waiting");
    expect(result.waitingReason).toBeUndefined();
  });
});

describe("buildArgsForReconnectedFallback", () => {
  it("merges reconnected terminal with saved data", () => {
    const reconnected = {
      id: "t1",
      cwd: "/reconnected",
      kind: "terminal" as const,
      type: undefined,
      title: "Shell",
    };
    const saved = { id: "t1", location: "dock", worktreeId: "wt-old", title: "Old Title" };

    const result = buildArgsForReconnectedFallback(reconnected, saved, "/fallback");
    expect(result.existingId).toBe("t1");
    expect(result.cwd).toBe("/reconnected");
    expect(result.title).toBe("Old Title");
    expect(result.worktreeId).toBe("wt-old");
    expect(result.location).toBe("dock");
  });

  it('remaps the retired agentState "running" to "working" (issue #5810)', () => {
    const result = buildArgsForReconnectedFallback(
      {
        id: "t1",
        cwd: "/p",
        kind: "terminal",
        title: "Shell",
        agentState: "running" as never,
      },
      { id: "t1", location: "grid" },
      "/p"
    );
    expect(result.agentState).toBe("working");
  });

  it("restores the waiting reason for a waiting terminal on reconnect", () => {
    const result = buildArgsForReconnectedFallback(
      {
        id: "t1",
        cwd: "/p",
        kind: "terminal",
        title: "Claude",
        agentState: "waiting",
        waitingReason: "error",
      },
      { id: "t1", location: "grid" },
      "/p"
    );
    expect(result.waitingReason).toBe("error");
  });

  it("falls back to saved fields when reconnected is missing data", () => {
    const result = buildArgsForReconnectedFallback(
      { id: "t1" },
      { id: "t1", cwd: "/saved", title: "Saved", worktreeId: "wt1", location: "grid" },
      "/project"
    );
    expect(result.cwd).toBe("/saved");
    expect(result.title).toBe("Saved");
    expect(result.worktreeId).toBe("wt1");
  });

  it("falls back to reconnected title when saved title is missing", () => {
    const result = buildArgsForReconnectedFallback(
      { id: "t1", cwd: "/p", kind: "terminal", title: "Shell" },
      { id: "t1", location: "grid" },
      "/p"
    );
    expect(result.title).toBe("Shell");
  });
});

describe("buildArgsForRespawn", () => {
  // Force POSIX shell-escape semantics so the hardcoded single-quote
  // assertions below hold on Windows CI. The Windows double-quote branch is
  // covered by shellEscape's own unit tests.
  const originalPlatform = process.platform;
  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  });
  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
  });

  it("builds respawn args with resume command for agent terminal with session", () => {
    const saved = {
      id: "t1",
      kind: "terminal" as const,
      agentId: "claude",
      title: "Claude Code",
      cwd: "/project",
      location: "grid",
      agentSessionId: "sess-123",
      agentLaunchFlags: ["--flag"],
    };

    const result = buildArgsForRespawn(
      saved,
      "terminal",
      "/project",
      { agents: {} },
      false,
      "/tmp"
    );
    expect(result.command).toBe("claude --resume sess-123");
    expect(result.kind).toBe("terminal");
    expect(result.launchAgentId).toBe("claude");
    expect(result.requestedId).toBe("t1");
    expect(result.restore).toBe(true);
  });

  it("omits requestedId when reconnect timed out", () => {
    const result = buildArgsForRespawn(
      { id: "t1", kind: "terminal" as const, cwd: "/p", location: "grid" },
      "terminal",
      "/p",
      undefined,
      true,
      undefined
    );
    expect(result.requestedId).toBeUndefined();
  });

  // #13172: the original may still be running its command when the saved id
  // can't be reused, so the respawn must not carry it — not even as metadata a
  // later spawn of this pane would run.
  it("drops a plain terminal's command when the saved id can't be reused", () => {
    const result = buildArgsForRespawn(
      { id: "t1", kind: "terminal" as const, cwd: "/p", location: "grid", command: "npm run dev" },
      "terminal",
      "/p",
      undefined,
      true,
      undefined
    );
    expect(result.requestedId).toBeUndefined();
    expect(result.command).toBeUndefined();
    expect(result.cwd).toBe("/p");
  });

  it("runs a plain terminal's command when respawning under its saved id", () => {
    const result = buildArgsForRespawn(
      { id: "t1", kind: "terminal" as const, cwd: "/p", location: "grid", command: "npm run dev" },
      "terminal",
      "/p",
      undefined,
      false,
      undefined
    );
    expect(result.requestedId).toBe("t1");
    expect(result.command).toBe("npm run dev");
  });

  it("leaves an agent respawn's command to the resume logic when the saved id can't be reused", () => {
    const result = buildArgsForRespawn(
      { id: "t1", kind: "terminal" as const, agentId: "claude", cwd: "/p", location: "grid" },
      "terminal",
      "/p",
      { agents: { claude: {} } },
      true,
      undefined
    );
    expect(result.launchAgentId).toBe("claude");
    expect(result.command).toBeDefined();
  });

  it("generates fresh command for agent terminal without session", () => {
    const result = buildArgsForRespawn(
      { id: "t1", kind: "terminal" as const, agentId: "claude", cwd: "/p", location: "grid" },
      "terminal",
      "/p",
      { agents: { claude: {} } },
      false,
      "/tmp/clip"
    );
    expect(result.command).toBe("claude --generated");
  });

  it("clears exitBehavior for agent terminals", () => {
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        exitBehavior: "keep",
      },
      "terminal",
      "/p",
      { agents: {} },
      false,
      undefined
    );
    expect(result.exitBehavior).toBeUndefined();
  });

  // issue #9802 — surface the session-lost signal whenever restore falls
  // through to a fresh launch, and only then.
  describe("sessionLostOnRestore signal", () => {
    it("is not set when an exact-session resume command succeeds", () => {
      const result = buildArgsForRespawn(
        {
          id: "t1",
          kind: "terminal" as const,
          agentId: "claude",
          cwd: "/p",
          location: "grid",
          agentSessionId: "sess-123",
        },
        "terminal",
        "/p",
        { agents: { claude: {} } },
        false,
        "/tmp"
      );
      expect(result.command).toBe("claude --resume sess-123");
      expect(result.sessionLostOnRestore).toBeUndefined();
    });

    it("is set when a captured session can no longer be resumed (branch 2)", () => {
      buildResumeCommandMock.mockReturnValue(undefined);
      const result = buildArgsForRespawn(
        {
          id: "t1",
          kind: "terminal" as const,
          agentId: "claude",
          cwd: "/p",
          location: "grid",
          agentSessionId: "sess-expired",
        },
        "terminal",
        "/p",
        { agents: { claude: {} } },
        false,
        "/tmp"
      );
      expect(result.command).toBe("claude --generated");
      expect(result.sessionLostOnRestore).toBe("no-resume-command");
    });

    it("is set when no session was captured and resume-latest is unavailable (branch 3)", () => {
      buildResumeLatestCommandMock.mockReturnValue(undefined);
      const result = buildArgsForRespawn(
        { id: "t1", kind: "terminal" as const, agentId: "claude", cwd: "/p", location: "grid" },
        "terminal",
        "/p",
        { agents: { claude: {} } },
        false,
        "/tmp"
      );
      // The resume-latest fallback must have been consulted before the
      // fresh-launch fallthrough flips the signal — guards against a regression
      // that flags the session lost without trying to recover it first.
      expect(buildResumeLatestCommandMock).toHaveBeenCalledWith("claude", undefined);
      expect(result.command).toBe("claude --generated");
      expect(result.sessionLostOnRestore).toBe("no-resume-path");
    });

    it("is left unset when agent settings are unavailable (no fresh launch produced)", () => {
      // IPC hydrate failure: agentSettings undefined, no persisted flags. The
      // respawn falls back to the saved command rather than generating a fresh
      // one, so we don't claim the session was lost. Documents a known gap.
      buildResumeCommandMock.mockReturnValue(undefined);
      const result = buildArgsForRespawn(
        {
          id: "t1",
          kind: "terminal" as const,
          agentId: "claude",
          cwd: "/p",
          location: "grid",
          agentSessionId: "sess-expired",
        },
        "terminal",
        "/p",
        undefined,
        false,
        "/tmp"
      );
      expect(result.sessionLostOnRestore).toBeUndefined();
    });

    it("is not set when resume-latest succeeds as a fallback", () => {
      buildResumeLatestCommandMock.mockReturnValue("claude --continue");
      const result = buildArgsForRespawn(
        { id: "t1", kind: "terminal" as const, agentId: "claude", cwd: "/p", location: "grid" },
        "terminal",
        "/p",
        { agents: { claude: {} } },
        false,
        "/tmp"
      );
      expect(result.command).toBe("claude --continue");
      expect(result.sessionLostOnRestore).toBeUndefined();
    });

    it("is set when resume-latest is suppressed for a sibling-owned slot (#11461)", () => {
      buildResumeLatestCommandMock.mockReturnValue("claude --continue");
      const result = buildArgsForRespawn(
        { id: "t1", kind: "terminal" as const, agentId: "claude", cwd: "/p", location: "grid" },
        "terminal",
        "/p",
        { agents: { claude: {} } },
        false,
        "/tmp",
        undefined,
        { allowResumeLatest: false }
      );
      // The bare single-arg call is the reason-classification probe (#12182) —
      // it never builds a usable command, only names why the pane fell
      // through. The fallback must still never be genuinely ATTEMPTED: no
      // call carries flags/baseCommand, and its return value never reaches
      // `result.command` below — that's the suppression #11461 exists for.
      expect(buildResumeLatestCommandMock).toHaveBeenCalledTimes(1);
      expect(buildResumeLatestCommandMock).toHaveBeenCalledWith("claude");
      expect(result.command).toBe("claude --generated");
      expect(result.sessionLostOnRestore).toBe("sibling-owns-resume-latest-slot");
    });

    it("does not inherit a persisted resume-latest command when suppressed (#11461)", () => {
      // A prior restore persists its resume command, so `saved.command` can itself
      // be `--continue`. With no settings and no flags to rebuild from, the
      // suppressed pane must still not re-run it.
      buildResumeLatestCommandMock.mockReturnValue("claude --continue");
      const result = buildArgsForRespawn(
        {
          id: "t1",
          kind: "terminal" as const,
          agentId: "claude",
          cwd: "/p",
          location: "grid",
          command: "claude --continue",
        },
        "terminal",
        "/p",
        undefined,
        false,
        "/tmp",
        undefined,
        { allowResumeLatest: false }
      );
      expectFreshLaunch(result, "claude");
      expect(result.sessionLostOnRestore).toBe("sibling-owns-resume-latest-slot");
    });

    it("still resumes an exact session id when resume-latest is suppressed (#11461)", () => {
      // The gate must touch only the no-session-id branch.
      buildResumeCommandMock.mockReturnValue("claude --resume sess-1");
      const result = buildArgsForRespawn(
        {
          id: "t1",
          kind: "terminal" as const,
          agentId: "claude",
          cwd: "/p",
          location: "grid",
          agentSessionId: "sess-1",
        },
        "terminal",
        "/p",
        { agents: { claude: {} } },
        false,
        "/tmp",
        undefined,
        { allowResumeLatest: false }
      );
      expect(result.command).toBe("claude --resume sess-1");
      expect(result.sessionLostOnRestore).toBeUndefined();
    });

    it("prefers persisted flags over a bare rebuild when suppressed (#11461)", () => {
      buildResumeLatestCommandMock.mockReturnValue("claude --continue");
      const result = buildArgsForRespawn(
        {
          id: "t1",
          kind: "terminal" as const,
          agentId: "claude",
          cwd: "/p",
          location: "grid",
          agentLaunchFlags: ["--flagged"],
        },
        "terminal",
        "/p",
        { agents: { claude: {} } },
        false,
        "/tmp",
        undefined,
        { allowResumeLatest: false }
      );
      expectFreshLaunch(result, "claude --flagged");
      expect(result.sessionLostOnRestore).toBe("sibling-owns-resume-latest-slot");
    });

    it("leaves an agent with no resume-latest fallback untouched when suppressed (#11461)", () => {
      // Suppression may only affect an agent that has a fallback to suppress, so
      // the option can't quietly rewrite an unrelated agent's saved command.
      buildResumeLatestCommandMock.mockReturnValue(undefined);
      const saved = {
        id: "t1",
        kind: "terminal" as const,
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        command: "claude --custom-mode",
      };
      const allowed = buildArgsForRespawn(saved, "terminal", "/p", undefined, false, "/tmp");
      const suppressed = buildArgsForRespawn(
        saved,
        "terminal",
        "/p",
        undefined,
        false,
        "/tmp",
        undefined,
        { allowResumeLatest: false }
      );

      expect(suppressed.command).toBe(allowed.command);
      expect(suppressed.sessionLostOnRestore).toBe(allowed.sessionLostOnRestore);
    });

    it("withholds an exact session id a sibling owns (#11461)", () => {
      // Two panes can persist ONE session id — that is what the collision this
      // guards against leaves behind — so the loser must not replay it.
      buildResumeCommandMock.mockReturnValue("claude --resume dupe");
      buildResumeLatestCommandMock.mockReturnValue("claude --continue");
      const result = buildArgsForRespawn(
        {
          id: "t1",
          kind: "terminal" as const,
          agentId: "claude",
          cwd: "/p",
          location: "grid",
          agentSessionId: "dupe",
        },
        "terminal",
        "/p",
        { agents: { claude: {} } },
        false,
        "/tmp",
        undefined,
        { allowSessionIdResume: false, allowResumeLatest: false }
      );
      expect(result.command).toBe("claude --generated");
      expect(result.sessionLostOnRestore).toBe("sibling-owns-session-id");
    });

    it("does not inherit a persisted --resume command when the id is withheld (#11461)", () => {
      // With nothing to rebuild from, `saved.command` still holds the resume
      // command an earlier restore built. Re-running it would put this pane back
      // in the owner's conversation, which is the collision being prevented.
      buildResumeCommandMock.mockReturnValue("claude --resume dupe");
      // No resume-latest fallback for this agent: the withheld id alone has to
      // drive the clean rebuild.
      buildResumeLatestCommandMock.mockReturnValue(undefined);
      const result = buildArgsForRespawn(
        {
          id: "t1",
          kind: "terminal" as const,
          agentId: "claude",
          cwd: "/p",
          location: "grid",
          agentSessionId: "dupe",
          command: "claude --resume dupe",
        },
        "terminal",
        "/p",
        undefined,
        false,
        "/tmp",
        undefined,
        { allowSessionIdResume: false, allowResumeLatest: false }
      );
      expectFreshLaunch(result, "claude");
      expect(result.sessionLostOnRestore).toBe("sibling-owns-session-id");
    });

    it("does not fall back to resume-latest when the session id is withheld (#11461)", () => {
      // The two allowances always travel together from the election, but the gate
      // holds on its own: reaching the fallback here would land in the very
      // conversation the owner is replaying.
      buildResumeCommandMock.mockReturnValue("claude --resume dupe");
      buildResumeLatestCommandMock.mockReturnValue("claude --continue");
      const result = buildArgsForRespawn(
        {
          id: "t1",
          kind: "terminal" as const,
          agentId: "claude",
          cwd: "/p",
          location: "grid",
          agentSessionId: "dupe",
        },
        "terminal",
        "/p",
        { agents: { claude: {} } },
        false,
        "/tmp",
        undefined,
        { allowSessionIdResume: false }
      );
      expect(result.command).toBe("claude --generated");
      expect(result.sessionLostOnRestore).toBe("sibling-owns-session-id");
    });

    it("is not set for non-agent panels", () => {
      const result = buildArgsForRespawn(
        { id: "t1", kind: "terminal" as const, cwd: "/p", location: "grid" },
        "terminal",
        "/p",
        undefined,
        false,
        undefined
      );
      expect(result.sessionLostOnRestore).toBeUndefined();
    });
  });

  it("preserves exitBehavior for non-agent panels", () => {
    const result = buildArgsForRespawn(
      { id: "t1", kind: "terminal" as const, cwd: "/p", location: "grid", exitBehavior: "keep" },
      "terminal",
      "/p",
      undefined,
      false,
      undefined
    );
    expect(result.exitBehavior).toBe("keep");
  });

  it("preserves agentModelId through respawn", () => {
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentModelId: "claude-opus-4-6",
      },
      "agent",
      "/p",
      { agents: { claude: {} } },
      false,
      undefined
    );
    expect(result.agentModelId).toBe("claude-opus-4-6");
  });

  it("passes agentLaunchFlags to buildResumeCommand", () => {
    buildResumeCommandMock.mockClear();
    buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentSessionId: "sess-1",
        agentLaunchFlags: ["--yolo", "--dangerously-skip-permissions"],
      },
      "agent",
      "/p",
      // dangerousEnabled keeps the effective bypass on, so the persisted flag
      // survives bypass reconciliation (#10432) and replays verbatim.
      { agents: { claude: { dangerousEnabled: true } } },
      false,
      undefined
    );
    expect(buildResumeCommandMock).toHaveBeenCalledWith("claude", "sess-1", [
      "--yolo",
      "--dangerously-skip-permissions",
    ]);
  });

  it("uses persisted agentLaunchFlags for no-session agent respawn", () => {
    // Sentinel return value would signal the bug (settings path taken instead of flags path)
    generateAgentCommandMock.mockReturnValue("claude --from-settings");
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentLaunchFlags: ["--dangerously-skip-permissions", "--model", "claude-opus-4-7"],
      },
      "agent",
      "/p",
      { agents: { claude: { dangerousEnabled: true } } },
      false,
      "/tmp/clip"
    );
    // `--...` flags pass through raw; the positional `claude-opus-4-7` is escaped.
    // dangerousEnabled keeps the effective bypass on, so reconciliation (#10432)
    // leaves the persisted flag in place.
    expectFreshLaunch(result, "claude --dangerously-skip-permissions --model 'claude-opus-4-7'");
    expect(generateAgentCommandMock).not.toHaveBeenCalled();
  });

  it("falls back to generateAgentCommand when agentLaunchFlags is empty (pre-fix terminals)", () => {
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentLaunchFlags: [],
      },
      "agent",
      "/p",
      { agents: { claude: {} } },
      false,
      "/tmp/clip"
    );
    expect(result.command).toBe("claude --generated");
    expect(generateAgentCommandMock).toHaveBeenCalledOnce();
  });

  it("uses the resolved executable when rebuilding a cold-respawn command", () => {
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentLaunchFlags: [],
      },
      "agent",
      "/p",
      { agents: { claude: {} } },
      false,
      "/tmp/clip",
      undefined,
      { resolvedAgentBaseCommand: "'/tmp/daintree-fake-bin/claude'" }
    );

    expect(result.command).toBe("'/tmp/daintree-fake-bin/claude' --generated");
    expect(generateAgentCommandMock).toHaveBeenCalledWith(
      "'/tmp/daintree-fake-bin/claude'",
      expect.any(Object),
      "claude",
      expect.any(Object)
    );
  });

  it("uses persisted agentLaunchFlags when session exists but resume returns undefined", () => {
    buildResumeCommandMock.mockReturnValue(undefined);
    generateAgentCommandMock.mockReturnValue("claude --from-settings");
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentSessionId: "sess-expired",
        agentLaunchFlags: ["--dangerously-skip-permissions"],
      },
      "agent",
      "/p",
      { agents: { claude: { dangerousEnabled: true } } },
      false,
      undefined
    );
    expectFreshLaunch(result, "claude --dangerously-skip-permissions");
    expect(generateAgentCommandMock).not.toHaveBeenCalled();
  });

  it("uses resume-latest fallback when session ID was never captured", () => {
    // The graceful-shutdown capture loop missed (timeout, pattern change).
    // Instead of a fresh launch that loses context, use the agent's
    // resume-latest flag (e.g. claude --continue).
    buildResumeLatestCommandMock.mockReturnValue("claude --continue");
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "claude",
        cwd: "/p",
        location: "grid",
      },
      "agent",
      "/p",
      { agents: { claude: {} } },
      false,
      undefined
    );
    expect(result.command).toBe("claude --continue");
    expect(buildResumeLatestCommandMock).toHaveBeenCalledWith("claude", undefined);
    expect(generateAgentCommandMock).not.toHaveBeenCalled();
  });

  it("uses the resolved executable for resume-latest after a cold restore", () => {
    buildResumeLatestCommandMock.mockImplementation(
      (agentId: string, _flags?: string[], baseCommand?: string) =>
        `${baseCommand ?? agentId} --continue`
    );
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "claude",
        cwd: "/p",
        location: "grid",
      },
      "agent",
      "/p",
      { agents: { claude: {} } },
      false,
      undefined,
      undefined,
      { resolvedAgentBaseCommand: "'/tmp/daintree-fake-bin/claude'" }
    );

    expect(result.command).toBe("'/tmp/daintree-fake-bin/claude' --continue");
    expect(buildResumeLatestCommandMock).toHaveBeenCalledWith(
      "claude",
      undefined,
      "'/tmp/daintree-fake-bin/claude'"
    );
  });

  it("passes persisted agentLaunchFlags to buildResumeLatestCommand", () => {
    buildResumeLatestCommandMock.mockReturnValue(
      "claude --dangerously-skip-permissions --continue"
    );
    buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentLaunchFlags: ["--dangerously-skip-permissions"],
      },
      "agent",
      "/p",
      { agents: { claude: { dangerousEnabled: true } } },
      false,
      undefined
    );
    expect(buildResumeLatestCommandMock).toHaveBeenCalledWith("claude", [
      "--dangerously-skip-permissions",
    ]);
  });

  it("falls through to persisted flags when no session ID and no resume-latest fallback", () => {
    buildResumeLatestCommandMock.mockReturnValue(undefined);
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentLaunchFlags: ["--dangerously-skip-permissions"],
      },
      "agent",
      "/p",
      { agents: { claude: { dangerousEnabled: true } } },
      false,
      undefined
    );
    expectFreshLaunch(result, "claude --dangerously-skip-permissions");
    expect(buildResumeLatestCommandMock).toHaveBeenCalledOnce();
    expect(generateAgentCommandMock).not.toHaveBeenCalled();
  });

  it("strips a stale bypass flag from persisted flags when the effective setting is off (#10432)", () => {
    buildResumeCommandMock.mockClear();
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentSessionId: "sess-1",
        agentLaunchFlags: ["--dangerously-skip-permissions", "--model", "opus"],
      },
      "agent",
      "/p",
      // Per-agent toggle off and global off → effective bypass false → strip the
      // stale flag the snapshot carried from a prior dangerous launch.
      { agents: { claude: { dangerousEnabled: false } } },
      false,
      undefined
    );
    expect(buildResumeCommandMock).toHaveBeenCalledWith("claude", "sess-1", ["--model", "opus"]);
    expect(result.agentLaunchFlags).toEqual(["--model", "opus"]);
  });

  it("strips a plugin agent's recorded bypass flag before its catalog has loaded (#16374)", () => {
    // Nothing registers "hermes" here: cold restore runs before the plugin
    // catalog, so only the recorded history knows `--yolo` is its bypass.
    const saved = {
      id: "t1",
      kind: "terminal" as const,
      agentId: "hermes",
      cwd: "/p",
      location: "grid" as const,
      agentLaunchFlags: ["--tui", "--yolo"],
    };
    const recorded = { pluginBypassArgHistory: { hermes: [["--yolo"]] } };

    const off = buildArgsForRespawn(
      saved,
      "agent",
      "/p",
      { agents: {}, globalSkipPermissions: false, ...recorded },
      false,
      undefined
    );
    expect(off.agentLaunchFlags).toEqual(["--tui"]);

    const vetoed = buildArgsForRespawn(
      saved,
      "agent",
      "/p",
      { agents: { hermes: { dangerousMode: "off" } }, globalSkipPermissions: true, ...recorded },
      false,
      undefined
    );
    expect(vetoed.agentLaunchFlags).toEqual(["--tui"]);

    const unrecorded = buildArgsForRespawn(
      saved,
      "agent",
      "/p",
      { agents: {}, globalSkipPermissions: false },
      false,
      undefined
    );
    expect(unrecorded.agentLaunchFlags).toEqual(["--tui", "--yolo"]);
  });

  it("re-adds the bypass flag for a supported agent when the global override is on (#10432)", () => {
    buildResumeCommandMock.mockClear();
    buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentSessionId: "sess-1",
        agentLaunchFlags: ["--model", "opus"],
      },
      "agent",
      "/p",
      { agents: { claude: { dangerousEnabled: false } }, globalSkipPermissions: true },
      false,
      undefined
    );
    expect(buildResumeCommandMock).toHaveBeenCalledWith("claude", "sess-1", [
      "--model",
      "opus",
      "--dangerously-skip-permissions",
    ]);
  });

  it("re-adds the bypass flag for an agent with no assistant bypass when the global override is on (#16414)", () => {
    buildResumeCommandMock.mockClear();
    buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "gemini",
        cwd: "/p",
        location: "grid",
        agentSessionId: "sess-1",
        agentLaunchFlags: ["--model", "flash"],
      },
      "agent",
      "/p",
      { agents: { gemini: { dangerousEnabled: false } }, globalSkipPermissions: true },
      false,
      undefined
    );
    expect(buildResumeCommandMock).toHaveBeenCalledWith("gemini", "sess-1", [
      "--model",
      "flash",
      "--yolo",
    ]);
  });

  it("does not inject a bypass flag for an agent that has none even when the global override is on (#10432)", () => {
    // A written flag makes the bypass token observable: it would be appended
    // if the global switch wrongly reached OpenCode.
    const written = "--dangerously-skip-permissions";
    buildResumeCommandMock.mockClear();
    buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "opencode",
        cwd: "/p",
        location: "grid",
        agentSessionId: "sess-1",
        agentLaunchFlags: ["--model", "x"],
      },
      "agent",
      "/p",
      { agents: { opencode: { dangerousArgs: written } }, globalSkipPermissions: true },
      false,
      undefined
    );
    expect(buildResumeCommandMock).toHaveBeenCalledTimes(1);
    const flags = buildResumeCommandMock.mock.calls[0]?.[2] as string[];
    expect(flags.slice(0, 2)).toEqual(["--model", "x"]);
    expect(flags).not.toContain(written);

    // ...while the agent's own On still carries it.
    buildResumeCommandMock.mockClear();
    buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "opencode",
        cwd: "/p",
        location: "grid",
        agentSessionId: "sess-1",
        agentLaunchFlags: ["--model", "x"],
      },
      "agent",
      "/p",
      {
        agents: { opencode: { dangerousArgs: written, dangerousMode: "on" } },
        globalSkipPermissions: true,
      },
      false,
      undefined
    );
    expect(buildResumeCommandMock.mock.calls[0]?.[2]).toContain(written);
  });

  it("injects the bypass flag into an empty snapshot at resume when the global override is on (#10432)", () => {
    buildResumeCommandMock.mockClear();
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentSessionId: "sess-1",
        // Launched before bypass existed — no flags were captured.
        agentLaunchFlags: [],
      },
      "agent",
      "/p",
      { agents: { claude: { dangerousEnabled: false } }, globalSkipPermissions: true },
      false,
      undefined
    );
    // The resume command gets the injected bypass token...
    expect(buildResumeCommandMock).toHaveBeenCalledWith("claude", "sess-1", [
      "--dangerously-skip-permissions",
    ]);
    // ...but the stored snapshot is not synthesized from nothing.
    expect(result.agentLaunchFlags).toEqual([]);
  });

  // Settings an older build saved while alt screen was a choice (#16356).
  const legacyAltScreenSettings = {
    agents: { grok: { inlineMode: "off" } },
    globalUseAltScreen: true,
  };

  it("injects the inline flag into an empty snapshot at resume, whatever was saved (#16356)", () => {
    // The live crash-recovery boundary: this file runs the REAL reconciler, so
    // it proves the chokepoint threads the inline flag through rather than
    // merely that the reconciler works in isolation.
    buildResumeCommandMock.mockClear();
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "grok",
        cwd: "/p",
        location: "grid",
        agentSessionId: "sess-1",
        agentLaunchFlags: [],
      },
      "agent",
      "/p",
      legacyAltScreenSettings,
      false,
      undefined
    );
    expect(buildResumeCommandMock).toHaveBeenCalledWith("grok", "sess-1", ["--no-alt-screen"]);
    expect(result.agentLaunchFlags).toEqual([]);
  });

  it("rewrites a saved --fullscreen to the inline flag on restore and resume (#16356)", () => {
    buildResumeCommandMock.mockClear();
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "grok",
        cwd: "/p",
        location: "grid",
        agentSessionId: "sess-1",
        // Captured while alt screen was chosen.
        agentLaunchFlags: ["--fullscreen", "--model", "grok-build"],
      },
      "agent",
      "/p",
      legacyAltScreenSettings,
      false,
      undefined
    );
    const inline = ["--no-alt-screen", "--model", "grok-build"];
    expect(buildResumeCommandMock).toHaveBeenCalledWith("grok", "sess-1", inline);
    // The snapshot stored for the next restart is inline too.
    expect(result.agentLaunchFlags).toEqual(inline);
  });

  it("prefers primary buildResumeCommand over resume-latest when session ID is present", () => {
    buildResumeLatestCommandMock.mockReturnValue("claude --continue");
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentSessionId: "sess-1",
      },
      "agent",
      "/p",
      { agents: { claude: {} } },
      false,
      undefined
    );
    expect(result.command).toBe("claude --resume sess-1");
    expect(buildResumeLatestCommandMock).not.toHaveBeenCalled();
  });

  it("shell-escapes non-flag tokens in persisted agentLaunchFlags (defends against metachars)", () => {
    // Simulates a user customFlag like `--log /tmp/a;b.log` persisted at launch time.
    // The `/tmp/a;b.log` positional must be quoted so the shell doesn't split on `;`.
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentLaunchFlags: ["--log", "/tmp/a;b.log"],
      },
      "agent",
      "/p",
      { agents: { claude: {} } },
      false,
      undefined
    );
    expectFreshLaunch(result, "claude --log '/tmp/a;b.log'");
    expect(generateAgentCommandMock).not.toHaveBeenCalled();
  });

  it("re-injects --include-directories for Gemini on respawn (runtime-dynamic, excluded at capture)", () => {
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "gemini",
        cwd: "/p",
        location: "grid",
        agentLaunchFlags: ["--yolo"],
      },
      "agent",
      "/p",
      { agents: { gemini: { dangerousMode: "on" } } },
      false,
      "/tmp/daintree-clipboard"
    );
    // Exact assertion locks flag/value pairing and ordering.
    expect(result.command).toBe("gemini --yolo --include-directories '/tmp/daintree-clipboard'");
    expect(generateAgentCommandMock).not.toHaveBeenCalled();
  });

  it("respects shareClipboardDirectory=false for Gemini on respawn", () => {
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "gemini",
        cwd: "/p",
        location: "grid",
        agentLaunchFlags: ["--yolo"],
      },
      "agent",
      "/p",
      { agents: { gemini: { shareClipboardDirectory: false } } },
      false,
      "/tmp/daintree-clipboard"
    );
    expect(result.command).not.toContain("--include-directories");
  });

  // Regression: stale-preset split-brain on respawn. If saved.agentPresetId
  // was set but the preset no longer resolves (deleted custom preset, CCR
  // route removed), the respawned panel should NOT carry forward the stale
  // agentPresetId, agentPresetColor, or a preset-suffixed title — otherwise
  // a default-running panel appears labeled and colored as the missing preset.
  it("clears stale agentPresetId/color/title when preset no longer resolves", () => {
    // getMergedPreset mock returns undefined by default when no value is set.
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentPresetId: "user-deleted",
        agentPresetColor: "#ff00ff",
        title: "Claude (Deleted Preset)",
      },
      "agent",
      "/p",
      { agents: { claude: {} } },
      false,
      undefined
    );
    expect(result.agentPresetId).toBeUndefined();
    expect(result.agentPresetColor).toBeUndefined();
    expect(result.title).not.toContain("Deleted");
  });

  it("keeps the launcher marker when its preset is gone, so the host can refuse (#18595)", () => {
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentPresetId: "user-deleted",
        agentLauncherPresetId: "user-deleted",
      },
      "agent",
      "/p",
      { agents: { claude: {} } },
      false,
      undefined
    );
    expect(result.agentPresetId).toBeUndefined();
    expect(result.agentLauncherPresetId).toBe("user-deleted");
  });

  // A user-locked title never contains preset branding — the stale-preset
  // strip must not destroy a human rename or drop its lock. The preset badge
  // fields are still cleared.
  it("preserves a user-locked title (and its lock) through a stale-preset strip", () => {
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentPresetId: "user-deleted",
        agentPresetColor: "#ff00ff",
        title: "My debug shell",
        titleMode: "user" as const,
      },
      "agent",
      "/p",
      { agents: { claude: {} } },
      false,
      undefined
    );
    expect(result.title).toBe("My debug shell");
    expect(result.titleMode).toBe("user");
    expect(result.agentPresetId).toBeUndefined();
    expect(result.agentPresetColor).toBeUndefined();
  });

  it("drops a custom (preset-pinned) titleMode with the stale-preset strip", () => {
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentPresetId: "user-deleted",
        title: "Claude (Deleted Preset)",
        titleMode: "custom" as const,
      },
      "agent",
      "/p",
      { agents: { claude: {} } },
      false,
      undefined
    );
    expect(result.titleMode).toBeUndefined();
    expect(result.title).not.toContain("Deleted");
  });

  // #12431: the stale-preset strip voids the captured flags, but the caller's
  // standing instruction has no setting to be rebuilt from, so it is kept.
  it("keeps a standing instruction through a stale-preset strip", () => {
    getMergedPresetMock.mockReturnValue(undefined);
    const pair = ["--append-system-prompt", "Infer the best option"];
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentPresetId: "user-deleted",
        agentSessionId: "sess-1",
        agentLaunchFlags: ["--provider", "gone", ...pair],
      },
      "agent",
      "/p",
      { agents: { claude: {} } },
      false,
      undefined
    );
    expect(buildResumeCommandMock).toHaveBeenLastCalledWith("claude", "sess-1", pair);
    expect(result.agentLaunchFlags).toEqual(pair);
    expect(result.agentPresetId).toBeUndefined();
  });

  // A fresh conversation still gets its assigned id (#11782) when the
  // instruction is carried: it rides the settings-derived command.
  it("carries a stale-preset pane's instruction into a fresh settings-derived launch", () => {
    getMergedPresetMock.mockReturnValue(undefined);
    const pair = ["--append-system-prompt", "Infer the best option"];
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentPresetId: "user-deleted",
        agentLaunchFlags: ["--provider", "gone", ...pair],
      },
      "agent",
      "/p",
      { agents: { claude: {} } },
      false,
      undefined,
      undefined,
      { allowResumeLatest: false }
    );
    expect(result.agentSessionId).toBeTruthy();
    expect(generateAgentCommandMock.mock.lastCall?.[3]).toMatchObject({
      systemPromptArgs: pair,
      sessionId: result.agentSessionId,
    });
    expect(result.agentLaunchFlags).toEqual(pair);
  });

  // A pane held for recovery (#12434) keeps the fresh command "Start new" runs;
  // under a stale preset that is settings-derived and must carry it too.
  it("carries a stale-preset pane's instruction into a held pane's fresh command", () => {
    getMergedPresetMock.mockReturnValue(undefined);
    const pair = ["--append-system-prompt", "Infer the best option"];
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentPresetId: "user-deleted",
        agentSessionId: "sess-1",
        agentLaunchFlags: ["--provider", "gone", ...pair],
      },
      "agent",
      "/p",
      { agents: { claude: {} } },
      false,
      undefined,
      undefined,
      { coldLaunch: { cwd: "/p", awaitingDestination: true } }
    );
    expect(result.restoreRecovery?.awaitingDestination).toBe(true);
    expect(generateAgentCommandMock.mock.lastCall?.[3]).toMatchObject({
      systemPromptArgs: pair,
    });
    expect(result.agentLaunchFlags).toEqual(pair);
  });

  it("still drops the captured flags on a stale-preset strip with no instruction", () => {
    getMergedPresetMock.mockReturnValue(undefined);
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentPresetId: "user-deleted",
        agentLaunchFlags: ["--provider", "gone"],
      },
      "agent",
      "/p",
      { agents: { claude: {} } },
      false,
      undefined,
      undefined,
      { allowResumeLatest: false }
    );
    expect(result.agentLaunchFlags).toBeUndefined();
    expect(generateAgentCommandMock.mock.lastCall?.[3]).toMatchObject({ systemPromptArgs: [] });
  });

  // #13046: the caller's own flags survive the stale-preset strip too, and the
  // resume keeps the pane's explicit model instead of the CLI default.
  it("keeps the caller's flags and the explicit model through a stale-preset resume", () => {
    getMergedPresetMock.mockReturnValue(undefined);
    const caller = ["--effort", "high"];
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentPresetId: "user-deleted",
        agentSessionId: "sess-1",
        agentModelId: "opus",
        agentLaunchFlags: ["--model", "opus", "--provider", "gone", ...caller],
        callerLaunchFlags: caller,
      },
      "agent",
      "/p",
      { agents: { claude: {} } },
      false,
      undefined
    );
    expect(buildResumeCommandMock).toHaveBeenLastCalledWith("claude", "sess-1", [
      "--model",
      "opus",
      ...caller,
    ]);
    expect(result.agentLaunchFlags).toEqual(["--model", "opus", ...caller]);
    expect(result.callerLaunchFlags).toEqual(caller);
  });

  it("appends the caller's flags to a stale-preset pane's fresh settings-derived launch", () => {
    getMergedPresetMock.mockReturnValue(undefined);
    const caller = ["--effort", "high"];
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentPresetId: "user-deleted",
        agentLaunchFlags: ["--provider", "gone", ...caller],
        callerLaunchFlags: caller,
      },
      "agent",
      "/p",
      { agents: { claude: {} } },
      false,
      undefined,
      undefined,
      { allowResumeLatest: false }
    );
    expect(result.command).toBe("claude --generated --effort high");
    expect(result.agentLaunchFlags?.slice(-2)).toEqual(caller);
    expect(result.agentLaunchFlags).not.toContain("gone");
  });

  it("does not trust a caller tail the saved flags no longer end with", () => {
    getMergedPresetMock.mockReturnValue(undefined);
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentPresetId: "user-deleted",
        agentLaunchFlags: ["--effort", "high", "--provider", "gone"],
        callerLaunchFlags: ["--effort", "high"],
      },
      "agent",
      "/p",
      { agents: { claude: {} } },
      false,
      undefined,
      undefined,
      { allowResumeLatest: false }
    );
    expect(result.agentLaunchFlags).toBeUndefined();
    expect(result.callerLaunchFlags).toBeUndefined();
    expect(result.command).toBe("claude --generated");
  });

  // A custom `-c` bypass shares its `-c` with the caller's config override; the
  // reconcile must neither strip nor orphan the caller's pair.
  it("keeps a caller's `-c` override paired under a custom `-c` bypass", () => {
    const caller = ["-c", "model_reasoning_effort=high"];
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "codex",
        cwd: "/p",
        location: "grid",
        agentSessionId: "sess-1",
        agentLaunchFlags: ["-c", "approval_policy=never", ...caller],
        callerLaunchFlags: caller,
      },
      "agent",
      "/p",
      {
        globalSkipPermissions: false,
        agents: { codex: { dangerousEnabled: false, dangerousArgs: "-c approval_policy=never" } },
      },
      false,
      undefined
    );
    const flags = result.agentLaunchFlags ?? [];
    expect(flags).not.toContain("approval_policy=never");
    expect(flags.slice(-2)).toEqual(caller);
    expect(flags[flags.indexOf("model_reasoning_effort=high") - 1]).toBe("-c");
    expect(buildResumeCommandMock.mock.lastCall?.[2]?.slice(-2)).toEqual(caller);
    expect(result.callerLaunchFlags).toEqual(caller);
  });

  it("keeps a caller's `-c` override paired while a custom `-c` bypass is on", () => {
    const caller = ["-c", "model_reasoning_effort=high"];
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "codex",
        cwd: "/p",
        location: "grid",
        agentSessionId: "sess-1",
        agentLaunchFlags: ["-c", "approval_policy=never", ...caller],
        callerLaunchFlags: caller,
      },
      "agent",
      "/p",
      {
        agents: { codex: { dangerousEnabled: true, dangerousArgs: "-c approval_policy=never" } },
      },
      false,
      undefined
    );
    const flags = result.agentLaunchFlags ?? [];
    expect(flags.slice(-2)).toEqual(caller);
    expect(flags.filter((flag) => flag === "approval_policy=never")).toHaveLength(1);
    expect(flags[flags.indexOf("approval_policy=never") - 1]).toBe("-c");
  });

  // Regression: the inverse — when the preset still resolves, everything is preserved.
  it("preserves agentPresetId/color/title when preset still resolves", () => {
    getMergedPresetMock.mockReturnValueOnce({
      id: "user-live",
      name: "LivePreset",
      color: "#00ff00",
    });
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal" as const,
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentPresetId: "user-live",
        agentPresetColor: "#00ff00",
        title: "LivePreset",
      },
      "agent",
      "/p",
      {
        agents: {
          claude: { customPresets: [{ id: "user-live", name: "LivePreset", color: "#00ff00" }] },
        },
      },
      false,
      undefined
    );
    expect(result.agentPresetId).toBe("user-live");
    expect(result.agentPresetColor).toBe("#00ff00");
    expect(result.title).toBe("LivePreset");
  });
});

// Regression for #12419: the spawn source is stamped once at creation and can
// never be re-derived, so every builder that reads a saved snapshot has to carry
// it forward. Missing it in any one of them half-fixes the bug — cold boot works
// while a renderer reload against a live PTY (or vice versa) still shows
// "Spawn source: Unknown" and drops QuickRun panes out of Running Tasks.
describe("spawnedBy propagation", () => {
  const savedQuickRun = {
    id: "t1",
    kind: "terminal" as const,
    cwd: "/p",
    location: "grid",
    spawnedBy: "quickrun" as const,
  };

  it.each([true, false])(
    "buildArgsForRespawn carries the saved spawn source (fresh id: %s)",
    (mintFreshTerminalId) => {
      const result = buildArgsForRespawn(
        { ...savedQuickRun, agentId: "claude" },
        "agent",
        "/p",
        { agents: { claude: {} } },
        mintFreshTerminalId,
        undefined
      );
      expect(result.spawnedBy).toBe("quickrun");
    }
  );

  // A pre-#12419 snapshot has no spawn source and there is nothing to infer one
  // from, so restore must leave it unset rather than guessing a plausible origin.
  it("leaves the spawn source unset for a legacy snapshot", () => {
    const legacy = { id: "t1", kind: "terminal" as const, cwd: "/p", location: "grid" };
    expect(
      buildArgsForBackendTerminal({ id: "t1", cwd: "/p", kind: "terminal" }, legacy, "/p").spawnedBy
    ).toBeUndefined();
    expect(
      buildArgsForReconnectedFallback({ id: "t1", cwd: "/p" }, legacy, "/p").spawnedBy
    ).toBeUndefined();
    expect(
      buildArgsForRespawn(legacy, "terminal", "/p", {}, false, undefined).spawnedBy
    ).toBeUndefined();
  });

  // The two builders that deliberately do NOT carry a source: an orphan has no
  // saved snapshot to read one from, and a non-PTY recreation is a kind the field
  // does not exist on. Pinned so neither grows a guessed attribution later.
  it("does not invent a spawn source for an orphaned backend terminal", () => {
    const result = buildArgsForOrphanedTerminal(
      { id: "t1", cwd: "/p", kind: "terminal", launchAgentId: "claude" },
      "/p"
    );
    expect(result.spawnedBy).toBeUndefined();
  });

  it("does not carry a spawn source onto a non-PTY recreation", () => {
    const result = buildArgsForNonPtyRecreation(
      { ...savedQuickRun, kind: "browser" as const },
      "browser",
      "/p"
    );
    expect(result.spawnedBy).toBeUndefined();
  });

  // The write side is what closes the cycle: a builder that forgot the field
  // would produce a live panel whose very next save strips it again, so the
  // second serialize is the assertion that matters. The restored panel is built
  // from the builder's own output rather than by spreading the original, so a
  // missing assignment cannot be masked.
  it.each([
    [
      "backend match",
      (saved: SavedSnapshot) =>
        buildArgsForBackendTerminal({ id: "t1", cwd: "/p", kind: "terminal" }, saved, "/p"),
    ],
    [
      "reconnect fallback",
      (saved: SavedSnapshot) =>
        buildArgsForReconnectedFallback({ id: "t1", cwd: "/p" }, saved, "/p"),
    ],
    [
      "respawn",
      (saved: SavedSnapshot) => buildArgsForRespawn(saved, "terminal", "/p", {}, false, undefined),
    ],
  ])("survives save -> disk -> %s -> save", (_label, build) => {
    const snapshot = serializePtyPanel({
      id: "t1",
      title: "Task",
      kind: "terminal",
      cwd: "/p",
      location: "grid",
      cols: 80,
      rows: 24,
      spawnedBy: "quickrun",
    } as PtyPanelData);
    expect(snapshot.spawnedBy).toBe("quickrun");

    const onDisk = JSON.parse(JSON.stringify({ ...snapshot, id: "t1", location: "grid" }));
    const args = build(onDisk);

    const restored = {
      id: "t1",
      title: args.title ?? "Task",
      kind: "terminal",
      cwd: args.cwd,
      location: "grid",
      cols: 80,
      rows: 24,
      spawnedBy: args.spawnedBy,
    } as PtyPanelData;

    expect(serializePtyPanel(restored).spawnedBy).toBe("quickrun");
  });
});

// A scheduled run's pane keeps its schedule and run across a restart (#15977),
// and only ever as a pair.
describe("scheduled run provenance across a restore", () => {
  const RUN = { scheduleId: "schedule-1", runId: "run-1" };
  const builders = [
    [
      "backend match",
      (saved: SavedSnapshot) =>
        buildArgsForBackendTerminal({ id: "t1", cwd: "/p", kind: "terminal" }, saved, "/p"),
    ],
    [
      "reconnect fallback",
      (saved: SavedSnapshot) =>
        buildArgsForReconnectedFallback({ id: "t1", cwd: "/p" }, saved, "/p"),
    ],
    [
      "respawn",
      (saved: SavedSnapshot) => buildArgsForRespawn(saved, "terminal", "/p", {}, false, undefined),
    ],
  ] as const;

  it.each(builders)("survives save -> disk -> %s -> save", (_label, build) => {
    const snapshot = serializePtyPanel({
      id: "t1",
      title: "Nightly",
      kind: "terminal",
      launchAgentId: "claude",
      command: "claude",
      agentSessionId: "sess-1",
      cwd: "/p",
      location: "grid",
      cols: 80,
      rows: 24,
      spawnedBy: "schedule",
      scheduledRun: RUN,
    } as PtyPanelData);
    expect(snapshot).toMatchObject({ spawnedBy: "schedule", scheduledRun: RUN });

    const onDisk = JSON.parse(JSON.stringify({ ...snapshot, id: "t1", location: "grid" }));
    const args = build(onDisk);
    // Premise: the builder brought back an agent pane, not a bare shell.
    expect(args.launchAgentId).toBe("claude");
    expect(args).toMatchObject({ spawnedBy: "schedule", scheduledRun: RUN });

    const restored = {
      id: "t1",
      title: args.title ?? "Nightly",
      kind: "terminal",
      cwd: args.cwd,
      location: "grid",
      cols: 80,
      rows: 24,
      spawnedBy: args.spawnedBy,
      scheduledRun: args.scheduledRun,
    } as PtyPanelData;
    expect(serializePtyPanel(restored)).toMatchObject({
      spawnedBy: "schedule",
      scheduledRun: RUN,
    });
  });

  it.each(builders)("drops a half pair from disk on a %s", (_label, build) => {
    const base = { id: "t1", kind: "terminal" as const, cwd: "/p", location: "grid" };

    const sourceOnly = build({ ...base, spawnedBy: "schedule" });
    expect(sourceOnly.spawnedBy).toBeUndefined();
    expect(sourceOnly.scheduledRun).toBeUndefined();

    const strayRun = build({ ...base, spawnedBy: "palette", scheduledRun: RUN });
    expect(strayRun.spawnedBy).toBe("palette");
    expect(strayRun.scheduledRun).toBeUndefined();
  });
});

// Regression for #5765: the sticky everDetectedAgent flag must survive every
// reconnect/hydration builder so a reload doesn't drop it and then expose the
// original trash-on-exit bug.
describe("everDetectedAgent propagation", () => {
  it("buildArgsForBackendTerminal forwards everDetectedAgent", () => {
    const result = buildArgsForBackendTerminal(
      { id: "t1", cwd: "/p", kind: "terminal", everDetectedAgent: true },
      { id: "t1", location: "grid" },
      "/p"
    );
    expect(result.everDetectedAgent).toBe(true);
  });

  it("buildArgsForReconnectedFallback forwards everDetectedAgent", () => {
    const result = buildArgsForReconnectedFallback(
      { id: "t1", cwd: "/p", everDetectedAgent: true },
      { id: "t1", location: "grid" },
      "/p"
    );
    expect(result.everDetectedAgent).toBe(true);
  });

  it("buildArgsForOrphanedTerminal forwards everDetectedAgent", () => {
    const result = buildArgsForOrphanedTerminal(
      { id: "t1", cwd: "/p", kind: "terminal", everDetectedAgent: true },
      "/p"
    );
    expect(result.everDetectedAgent).toBe(true);
  });

  it("buildArgsForOrphanedTerminal labels the adopted pane with the host's observed title (#18369)", () => {
    const labelled = buildArgsForOrphanedTerminal(
      { id: "t1", cwd: "/p", kind: "terminal", lastObservedTitle: "Fix the login flow" },
      "/p"
    );
    expect(labelled.lastObservedTitle).toBe("Fix the login flow");
    const unlabelled = buildArgsForOrphanedTerminal(
      { id: "t2", cwd: "/p", kind: "terminal" },
      "/p"
    );
    expect("lastObservedTitle" in unlabelled).toBe(false);
  });
});

// #5768: the live-detected agent identity must survive every reconnect
// hydration builder so consumers (fleet arming, focus nav, headlines) can
// read a single source of truth after a project switch.
describe("detectedAgentId propagation", () => {
  it("buildArgsForBackendTerminal forwards detectedAgentId", () => {
    const result = buildArgsForBackendTerminal(
      { id: "t1", cwd: "/p", kind: "terminal", detectedAgentId: "claude" },
      { id: "t1", location: "grid" },
      "/p"
    );
    expect(result.detectedAgentId).toBe("claude");
  });

  it("buildArgsForReconnectedFallback forwards detectedAgentId", () => {
    const result = buildArgsForReconnectedFallback(
      { id: "t1", cwd: "/p", detectedAgentId: "gemini" },
      { id: "t1", location: "grid" },
      "/p"
    );
    expect(result.detectedAgentId).toBe("gemini");
  });

  it("buildArgsForOrphanedTerminal forwards detectedAgentId", () => {
    const result = buildArgsForOrphanedTerminal(
      { id: "t1", cwd: "/p", kind: "terminal", detectedAgentId: "codex" },
      "/p"
    );
    expect(result.detectedAgentId).toBe("codex");
  });

  // Runtime detection must never be resurrected from saved JSON — the cold-start
  // path relies on the backend detector to repopulate the field post-spawn.
  it("buildArgsForRespawn does not carry detectedAgentId even if saved JSON somehow has one", () => {
    const saved = {
      id: "t1",
      kind: "terminal" as const,
      agentId: "claude",
      title: "Claude",
      cwd: "/p",
      location: "grid",
    } as Parameters<typeof buildArgsForRespawn>[0] & { detectedAgentId?: string };
    (saved as { detectedAgentId?: string }).detectedAgentId = "claude";
    const result = buildArgsForRespawn(saved, "agent", "/p", { agents: {} }, false, undefined);
    expect((result as { detectedAgentId?: string }).detectedAgentId).toBeUndefined();
  });
});

// Hydration builders must forward detectedAgentId and everDetectedAgent verbatim
// from the backend — these are live runtime fields that the renderer uses for chrome.
describe("detectedAgentId propagation", () => {
  it("buildArgsForBackendTerminal does not set launchAgentId from detectedAgentId alone", () => {
    // A plain shell with runtime detection must not have launchAgentId set —
    // launchAgentId is the sealed spawn-time hint, not a detection result.
    const result = buildArgsForBackendTerminal(
      {
        id: "t1",
        cwd: "/p",
        kind: "terminal",
        detectedAgentId: "claude",
        everDetectedAgent: true,
      },
      { id: "t1", location: "grid" },
      "/p"
    );
    expect(result.launchAgentId).toBeUndefined();
  });
});

describe("buildArgsForNonPtyRecreation", () => {
  describe("docked plugin panel whose kind is not registered yet (#13907)", () => {
    const pluginKind = "ext-a.viewer" as Parameters<typeof buildArgsForNonPtyRecreation>[1];
    const savedPlugin = (extra: Record<string, unknown> = {}) =>
      ({
        id: "p1",
        kind: "ext-a.viewer",
        title: "Viewer",
        location: "dock",
        pluginId: "ext-a",
        ...extra,
      }) as Parameters<typeof buildArgsForNonPtyRecreation>[0];

    it("records the saved worktree before the grid rescue adopts the active one", () => {
      const result = buildArgsForNonPtyRecreation(
        savedPlugin({ worktreeId: "wt-saved" }),
        pluginKind,
        "/project",
        "wt-active"
      );
      expect(result.location).toBe("grid");
      expect(result.worktreeId).toBe("wt-saved");
      expect(result.pendingDockWorktreeId).toBe("wt-saved");
    });

    it("records a worktree-less panel as null", () => {
      const result = buildArgsForNonPtyRecreation(
        savedPlugin(),
        pluginKind,
        "/project",
        "wt-active"
      );
      expect(result.worktreeId).toBe("wt-active");
      expect(result.pendingDockWorktreeId).toBeNull();
    });

    it("keeps a pending request saved by an earlier boot", () => {
      const result = buildArgsForNonPtyRecreation(
        savedPlugin({ location: "grid", worktreeId: "wt-active", pendingDockWorktreeId: null }),
        pluginKind,
        "/project",
        "wt-active"
      );
      expect(result.location).toBe("grid");
      expect(result.pendingDockWorktreeId).toBeNull();
    });

    it("does not mark a plain grid panel", () => {
      const result = buildArgsForNonPtyRecreation(
        savedPlugin({ location: "grid" }),
        pluginKind,
        "/project",
        "wt-active"
      );
      expect(result).not.toHaveProperty("pendingDockWorktreeId");
    });

    it("does not mark a built-in non-dockable kind", () => {
      const result = buildArgsForNonPtyRecreation(
        { id: "r1", kind: "review", title: "Review", location: "dock" },
        "review",
        "/project",
        "wt-active"
      );
      expect(result.location).toBe("grid");
      expect(result).not.toHaveProperty("pendingDockWorktreeId");
    });
  });

  it("builds browser panel args", () => {
    const result = buildArgsForNonPtyRecreation(
      {
        id: "b1",
        kind: "browser",
        title: "Browser",
        browserUrl: "https://example.com",
        browserZoom: 1.2,
        browserConsoleOpen: true,
        location: "grid",
      },
      "browser",
      "/project"
    );
    expect(result.kind).toBe("browser");
    expect(result.browserUrl).toBe("https://example.com");
    expect(result.browserConsoleOpen).toBe(true);
    expect(result.requestedId).toBe("b1");
  });

  it("builds dev-preview panel args with devCommand fallback", () => {
    const result = buildArgsForNonPtyRecreation(
      { id: "d1", kind: "dev-preview", title: "Dev", command: "npm start", location: "grid" },
      "dev-preview",
      "/project"
    );
    expect(result.devCommand).toBe("npm start");
  });

  it("carries file-browser layout state through recreation (#11496)", () => {
    // The hop the per-kind serializer tests can't see: a field can round-trip
    // through serialize/deserialize and still be dropped here, which is how a
    // restored panel silently loses the layout the user last chose.
    const result = buildArgsForNonPtyRecreation(
      {
        id: "fb1",
        kind: "file-browser",
        title: "Files",
        browserViewerCollapsed: true,
        browserSelectedPath: "src/app.ts",
        browserSidebarWidth: 360,
        location: "grid",
      },
      "file-browser",
      "/project"
    );

    expect(result.browserViewerCollapsed).toBe(true);
    expect(result.browserSelectedPath).toBe("src/app.ts");
    expect(result.browserSidebarWidth).toBe(360);
  });

  it("restores a persisted file-browser to the dock it was left in (#11917)", () => {
    // A combination that could not exist before the kind became dockable, and
    // the rescue below is keyed on `panelKindIsDockable` — so a regression on
    // the registry flag resurfaces here as a panel silently reappearing in the
    // grid, with the layout state intact and the placement wrong.
    const result = buildArgsForNonPtyRecreation(
      {
        id: "fb-dock",
        kind: "file-browser",
        title: "Files — develop",
        location: "dock",
        worktreeId: "wt-1",
        browserRootPath: "src",
        browserExpandedPaths: ["src", "src/components"],
      },
      "file-browser",
      "/project",
      "wt-active"
    );

    expect(result.location).toBe("dock");
    // The rescue's worktree adoption is for panels it pulls back to the grid;
    // a kept dock placement must not have its attribution rewritten.
    expect(result.worktreeId).toBe("wt-1");
    expect(result.browserRootPath).toBe("src");
    expect(result.browserExpandedPaths).toEqual(["src", "src/components"]);
  });

  it("falls back to projectRoot when a non-PTY saved cwd is relative", () => {
    const result = buildArgsForNonPtyRecreation(
      {
        id: "d1",
        kind: "dev-preview",
        title: "Dev",
        cwd: "relative/path",
        command: "npm start",
        location: "grid",
      },
      "dev-preview",
      "/project"
    );
    expect(result.cwd).toBe("/project");
  });

  it("prefers devCommand over command for dev-preview", () => {
    const result = buildArgsForNonPtyRecreation(
      {
        id: "d1",
        kind: "dev-preview",
        title: "Dev",
        devCommand: "npm run dev",
        command: "npm start",
        location: "grid",
      },
      "dev-preview",
      "/project"
    );
    expect(result.devCommand).toBe("npm run dev");
  });

  it("forwards extensionState from saved data", () => {
    const extState = { activeTab: "stats", zoom: 1.5 };
    const result = buildArgsForNonPtyRecreation(
      {
        id: "ext-1",
        kind: "my-plugin",
        title: "Plugin",
        location: "grid",
        extensionState: extState,
      },
      "my-plugin",
      "/project"
    );
    expect(result.extensionState).toEqual(extState);
  });

  describe("dock→grid rescue on hydration (#11375 point 3)", () => {
    it("keeps a dockable dock panel in the dock and stays global", () => {
      // `browser` is dockable — a persisted global dock browser stays in the
      // dock (visible in every worktree's dock); no worktree is stamped.
      const result = buildArgsForNonPtyRecreation(
        { id: "b1", kind: "browser", title: "Browser", location: "dock" },
        "browser",
        "/project",
        "wt-active"
      );
      expect(result.location).toBe("dock");
      expect(result.worktreeId).toBeUndefined();
    });

    it("keeps a persisted dock dev-preview in the dock (#12397)", () => {
      const result = buildArgsForNonPtyRecreation(
        { id: "d1", kind: "dev-preview", title: "Dev", location: "dock", worktreeId: "wt-1" },
        "dev-preview",
        "/project",
        "wt-active"
      );
      expect(result.location).toBe("dock");
      expect(result.worktreeId).toBe("wt-1");
    });

    it("keeps a global dock dev-preview global rather than adopting the active worktree", () => {
      const result = buildArgsForNonPtyRecreation(
        { id: "d2", kind: "dev-preview", title: "Dev", location: "dock", command: "npm run dev" },
        "dev-preview",
        "/project",
        "wt-active"
      );
      expect(result.location).toBe("dock");
      expect(result.worktreeId).toBeUndefined();
    });

    it("rescues a non-dockable dock panel to the grid and adopts the active worktree", () => {
      // `review` is a non-dockable built-in. A persisted global dock review
      // must land visibly in the active worktree's grid, not worktree-less in
      // the global-only bucket.
      const result = buildArgsForNonPtyRecreation(
        { id: "r1", kind: "review", title: "Review", location: "dock" },
        "review",
        "/project",
        "wt-active"
      );
      expect(result.location).toBe("grid");
      expect(result.worktreeId).toBe("wt-active");
    });

    it("rescues an unregistered (not-yet-loaded plugin) dock kind to the grid and adopts", () => {
      // At hydration a plugin kind may not be registered yet — treated as
      // non-dockable — so a global dock panel of that kind is rescued to the
      // grid with the active worktree, returning visibly rather than stranding.
      const result = buildArgsForNonPtyRecreation(
        { id: "p1", kind: "acme.viewer", title: "Plugin", location: "dock" },
        "acme.viewer",
        "/project",
        "wt-active"
      );
      expect(result.location).toBe("grid");
      expect(result.worktreeId).toBe("wt-active");
    });

    it("does not override an explicit saved worktree when rescuing", () => {
      const result = buildArgsForNonPtyRecreation(
        { id: "r1", kind: "review", title: "Review", location: "dock", worktreeId: "wt-saved" },
        "review",
        "/project",
        "wt-active"
      );
      expect(result.location).toBe("grid");
      expect(result.worktreeId).toBe("wt-saved");
    });

    it("rescues to the grid worktree-less when no active worktree is known", () => {
      const result = buildArgsForNonPtyRecreation(
        { id: "r1", kind: "review", title: "Review", location: "dock" },
        "review",
        "/project",
        null
      );
      expect(result.location).toBe("grid");
      expect(result.worktreeId).toBeUndefined();
    });
  });
});

describe("buildArgsForOrphanedTerminal", () => {
  it("builds args for orphaned terminal", () => {
    const result = buildArgsForOrphanedTerminal(
      {
        id: "t1",
        kind: "terminal",
        title: "Shell",
        cwd: "/project",
        agentState: "idle",
        lastStateChange: 12345,
      },
      "/fallback"
    );
    expect(result.existingId).toBe("t1");
    expect(result.location).toBe("grid");
    expect(result.kind).toBe("terminal");
    expect(result.agentState).toBe("idle");
    // Orphan builder returns undefined; caller assigns via cwd inference
    expect(result.worktreeId).toBeUndefined();
  });

  it('recovers agentId from title on orphaned legacy kind:"agent" terminals', () => {
    // Legacy pre-refactor persistence: backend reports kind:"agent" with no
    // explicit agentId. The migration shim normalizes kind to "terminal" in
    // the returned args, but the agentId is recovered from the title mining
    // path because the input `kind: "agent"` still signals agent intent.
    const result = buildArgsForOrphanedTerminal(
      { id: "t1", kind: "agent", title: "Gemini", cwd: "/p" },
      "/p"
    );
    expect(result.launchAgentId).toBe("gemini");
    expect(result.kind).toBe("terminal");
  });

  it("falls back to projectRoot when cwd is empty", () => {
    const result = buildArgsForOrphanedTerminal({ id: "t1", cwd: "", title: "Test" }, "/project");
    expect(result.cwd).toBe("/project");
  });

  it('remaps the retired agentState "running" to "working" (issue #5810)', () => {
    const result = buildArgsForOrphanedTerminal(
      {
        id: "t1",
        cwd: "/p",
        kind: "terminal",
        title: "Shell",
        agentState: "running" as never,
      },
      "/p"
    );
    expect(result.agentState).toBe("working");
  });

  it("preserves agentLaunchFlags and agentModelId from backend", () => {
    const result = buildArgsForOrphanedTerminal(
      {
        id: "t1",
        kind: "terminal",
        launchAgentId: "claude",
        title: "Claude",
        cwd: "/project",
        agentLaunchFlags: ["--dangerously-skip-permissions", "--yolo"],
        agentModelId: "sonnet",
        agentSessionId: "sess-123",
      },
      "/project"
    );
    expect(result.agentLaunchFlags).toEqual(["--dangerously-skip-permissions", "--yolo"]);
    expect(result.agentModelId).toBe("sonnet");
    expect(result.agentSessionId).toBe("sess-123");
  });
});

describe("inferWorktreeIdFromCwd", () => {
  it("returns the id of the worktree whose path equals cwd", () => {
    const worktrees = [
      { id: "/repo/wt-a", path: "/repo/wt-a" },
      { id: "/repo/wt-b", path: "/repo/wt-b" },
    ];
    expect(inferWorktreeIdFromCwd("/repo/wt-a", worktrees)).toBe("/repo/wt-a");
  });

  it("returns the id of the worktree whose path is a directory prefix of cwd", () => {
    const worktrees = [{ id: "/repo/wt-a", path: "/repo/wt-a" }];
    expect(inferWorktreeIdFromCwd("/repo/wt-a/src/lib", worktrees)).toBe("/repo/wt-a");
  });

  it("picks the longest matching path when multiple worktrees could match", () => {
    const worktrees = [
      { id: "/repo/wt", path: "/repo/wt" },
      { id: "/repo/wt-long", path: "/repo/wt-long" },
    ];
    expect(inferWorktreeIdFromCwd("/repo/wt-long/src", worktrees)).toBe("/repo/wt-long");
  });

  it("does not match sibling directories that share a prefix", () => {
    const worktrees = [{ id: "/repo/wt", path: "/repo/wt" }];
    // "/repo/wt-long" starts with "/repo/wt" as a raw prefix but is not inside it.
    expect(inferWorktreeIdFromCwd("/repo/wt-long/src", worktrees)).toBeUndefined();
  });

  it("returns undefined when cwd is outside every worktree", () => {
    const worktrees = [{ id: "/repo/wt", path: "/repo/wt" }];
    expect(inferWorktreeIdFromCwd("/home/user", worktrees)).toBeUndefined();
  });

  it("returns undefined when cwd is missing or worktrees are empty", () => {
    expect(inferWorktreeIdFromCwd(undefined, [{ id: "/a", path: "/a" }])).toBeUndefined();
    expect(inferWorktreeIdFromCwd("/a", [])).toBeUndefined();
    expect(inferWorktreeIdFromCwd("/a", undefined)).toBeUndefined();
  });

  it("matches Windows-style paths with backslash separators", () => {
    const worktrees = [{ id: "C:\\repo\\wt-a", path: "C:\\repo\\wt-a" }];
    expect(inferWorktreeIdFromCwd("C:\\repo\\wt-a\\src\\lib", worktrees)).toBe("C:\\repo\\wt-a");
  });

  it("matches when cwd uses backslashes but worktree path uses forward slashes", () => {
    const worktrees = [{ id: "C:/repo/wt-a", path: "C:/repo/wt-a" }];
    expect(inferWorktreeIdFromCwd("C:\\repo\\wt-a\\src\\lib", worktrees)).toBe("C:/repo/wt-a");
  });

  it("matches when cwd uses forward slashes but worktree path uses backslashes", () => {
    const worktrees = [{ id: "C:\\repo\\wt-a", path: "C:\\repo\\wt-a" }];
    expect(inferWorktreeIdFromCwd("C:/repo/wt-a/src/lib", worktrees)).toBe("C:\\repo\\wt-a");
  });

  it("returns the worktree id unchanged when it differs from the path", () => {
    const worktrees = [{ id: "worktree-uuid-123", path: "C:/repo/wt-a" }];
    expect(inferWorktreeIdFromCwd("C:\\repo\\wt-a\\src\\lib", worktrees)).toBe("worktree-uuid-123");
  });

  it("ignores trailing separators on either side", () => {
    const worktrees = [{ id: "C:/repo/wt-a", path: "C:/repo/wt-a/" }];
    expect(inferWorktreeIdFromCwd("C:/repo/wt-a/src", worktrees)).toBe("C:/repo/wt-a");
    expect(inferWorktreeIdFromCwd("C:\\repo\\wt-a\\", worktrees)).toBe("C:/repo/wt-a");
  });

  it("does not match Windows sibling directories that share a prefix across separator styles", () => {
    const worktrees = [{ id: "C:/repo/wt-a", path: "C:/repo/wt-a" }];
    expect(inferWorktreeIdFromCwd("C:\\repo\\wt-a-long\\src", worktrees)).toBeUndefined();
  });
});

describe("buildArgsForBackendTerminal — extensionState", () => {
  it("forwards extensionState from saved data", () => {
    const extState = { tab: "overview" };
    const result = buildArgsForBackendTerminal(
      { id: "t1", kind: "terminal", title: "Shell", cwd: "/p" },
      { id: "t1", extensionState: extState },
      "/p"
    );
    expect(result.extensionState).toEqual(extState);
  });
});

describe("buildArgsForReconnectedFallback — extensionState", () => {
  it("forwards extensionState from saved data", () => {
    const extState = { scroll: 42 };
    const result = buildArgsForReconnectedFallback(
      { id: "t1", kind: "terminal", title: "Shell", cwd: "/p" },
      { id: "t1", extensionState: extState },
      "/p"
    );
    expect(result.extensionState).toEqual(extState);
  });
});

describe("buildArgsForRespawn — a pane saved showing its exit (#15941)", () => {
  function respawn(saved: Record<string, unknown>, mintFreshTerminalId = false) {
    return buildArgsForRespawn(
      { id: "t1", kind: "terminal", cwd: "/p", location: "grid", ...saved } as SavedTerminalData,
      "terminal",
      "/p",
      { agents: {} },
      mintFreshTerminalId,
      undefined
    );
  }

  it("restores a plain terminal's exit instead of a new process", () => {
    const panel = {
      id: "t1",
      kind: "terminal",
      title: "Dev server",
      cwd: "/p",
      location: "grid",
      command: "npm run dev",
      runtimeStatus: "exited",
      exitCode: 3,
    } as PtyPanelData;

    const result = respawn({ title: "Dev server", ...serializePtyPanel(panel) });

    expect(result.restoredExitCode).toBe(3);
    expect(result.command).toBe("npm run dev");
    // Nothing is rebuilt, so restore claims no disposition for it.
    expect(result.restoreProvenance).toBeUndefined();
  });

  it("keeps a clean exit, since zero is a code", () => {
    expect(respawn({ exitCode: 0 }).restoredExitCode).toBe(0);
  });

  it("restores the exit under a fresh id too, since nothing starts either way", () => {
    const result = respawn({ exitCode: 2 }, true);
    expect(result.requestedId).toBeUndefined();
    expect(result.restoredExitCode).toBe(2);
  });

  it("keeps a negative code, which a process can report", () => {
    expect(respawn({ exitCode: -1 }).restoredExitCode).toBe(-1);
  });

  it("ignores a saved value that was never an exit code", () => {
    for (const exitCode of ["3", 1.5, Number.NaN, Number.POSITIVE_INFINITY, null, true]) {
      const result = respawn({ exitCode });
      expect(result.restoredExitCode).toBeUndefined();
      expect(result.restoreProvenance?.disposition).toBe("fresh");
    }
  });

  it("leaves an agent pane on its resume path", () => {
    const result = respawn({
      launchAgentId: "claude",
      title: "Claude",
      agentSessionId: "sess-1",
      exitCode: 1,
    });
    expect(result.command).toBe("claude --resume sess-1");
    expect(result.agentSessionId).toBe("sess-1");
    expect(result.restoreProvenance?.disposition).toBe("resume");
    expect(result.restoredExitCode).toBeUndefined();
  });

  it("leaves a dev preview to start its server again", () => {
    const result = buildArgsForRespawn(
      { id: "t1", kind: "dev-preview", cwd: "/p", location: "grid", exitCode: 1 },
      "dev-preview",
      "/p",
      { agents: {} },
      false,
      undefined
    );
    expect(result.restoredExitCode).toBeUndefined();
  });

  it("starts a terminal with no saved exit as before", () => {
    expect(respawn({}).restoredExitCode).toBeUndefined();
  });
});

describe("buildArgsForBackendTerminal — a host record with no process left (#15941)", () => {
  const saved = { id: "t1", kind: "terminal" as const, cwd: "/p", location: "grid", exitCode: 0 };

  it("reattaches a plain terminal showing the exit it saved", () => {
    const result = buildArgsForBackendTerminal({ id: "t1", cwd: "/p", hasPty: false }, saved, "/p");
    expect(result.existingId).toBe("t1");
    expect(result.restoredExitCode).toBe(0);
  });

  it("reattaches a live one as live, whatever the snapshot says", () => {
    const result = buildArgsForBackendTerminal({ id: "t1", cwd: "/p", hasPty: true }, saved, "/p");
    expect(result.restoredExitCode).toBeUndefined();
  });

  it("claims no exit it never saw", () => {
    const result = buildArgsForBackendTerminal(
      { id: "t1", cwd: "/p", hasPty: false },
      { ...saved, exitCode: undefined },
      "/p"
    );
    expect(result.restoredExitCode).toBeUndefined();
  });

  it("leaves an agent's record to the agent paths", () => {
    const result = buildArgsForBackendTerminal(
      { id: "t1", cwd: "/p", hasPty: false, launchAgentId: "claude" },
      saved,
      "/p"
    );
    expect(result.restoredExitCode).toBeUndefined();
  });
});

describe("buildArgsForRespawn — extensionState", () => {
  it("forwards extensionState from saved data", () => {
    const extState = { config: true };
    const result = buildArgsForRespawn(
      { id: "t1", kind: "terminal", title: "Shell", cwd: "/p", extensionState: extState },
      "terminal",
      "/p",
      undefined,
      false,
      undefined
    );
    expect(result.extensionState).toEqual(extState);
  });
});

describe("pluginId forwarding", () => {
  it("buildArgsForBackendTerminal forwards pluginId from saved data", () => {
    const result = buildArgsForBackendTerminal(
      { id: "t1", kind: "terminal", title: "Shell", cwd: "/p" },
      { id: "t1", pluginId: "my-plugin" },
      "/p"
    );
    expect(result.pluginId).toBe("my-plugin");
  });

  it("buildArgsForReconnectedFallback forwards pluginId from saved data", () => {
    const result = buildArgsForReconnectedFallback(
      { id: "t1", kind: "terminal", title: "Shell", cwd: "/p" },
      { id: "t1", pluginId: "my-plugin" },
      "/p"
    );
    expect(result.pluginId).toBe("my-plugin");
  });

  it("buildArgsForRespawn forwards pluginId from saved data", () => {
    const result = buildArgsForRespawn(
      { id: "t1", kind: "terminal", title: "Shell", cwd: "/p", pluginId: "my-plugin" },
      "terminal",
      "/p",
      undefined,
      false,
      undefined
    );
    expect(result.pluginId).toBe("my-plugin");
  });

  it("buildArgsForNonPtyRecreation forwards pluginId from saved data", () => {
    const result = buildArgsForNonPtyRecreation(
      { id: "t1", kind: "my-plugin.custom", title: "Custom", pluginId: "my-plugin" },
      "my-plugin.custom",
      "/p"
    );
    expect(result.pluginId).toBe("my-plugin");
  });
});

describe("buildArgsForBackendTerminal — agent launch flags", () => {
  it("prefers backend agentLaunchFlags over saved", () => {
    const result = buildArgsForBackendTerminal(
      {
        id: "t1",
        kind: "terminal",
        launchAgentId: "claude",
        title: "Claude",
        cwd: "/p",
        agentLaunchFlags: ["--yolo"],
        agentModelId: "opus",
      },
      {
        id: "t1",
        agentLaunchFlags: ["--old-flag"],
        agentModelId: "old-model",
      },
      "/p"
    );
    expect(result.agentLaunchFlags).toEqual(["--yolo"]);
    expect(result.agentModelId).toBe("opus");
  });

  it("falls back to saved when backend has no flags", () => {
    const result = buildArgsForBackendTerminal(
      { id: "t1", kind: "terminal", launchAgentId: "claude", title: "Claude", cwd: "/p" },
      { id: "t1", agentLaunchFlags: ["--saved-flag"], agentModelId: "saved-model" },
      "/p"
    );
    expect(result.agentLaunchFlags).toEqual(["--saved-flag"]);
    expect(result.agentModelId).toBe("saved-model");
  });

  it("falls back to saved when backend fields are null (stale JSON)", () => {
    const result = buildArgsForBackendTerminal(
      {
        id: "t1",
        kind: "terminal",
        launchAgentId: "claude",
        title: "Claude",
        cwd: "/p",
        agentLaunchFlags: null as unknown as string[] | undefined,
        agentModelId: null as unknown as string | undefined,
      },
      { id: "t1", agentLaunchFlags: ["--saved"], agentModelId: "saved" },
      "/p"
    );
    expect(result.agentLaunchFlags).toEqual(["--saved"]);
    expect(result.agentModelId).toBe("saved");
  });
});

describe("buildArgsForReconnectedFallback — agent launch flags", () => {
  it("prefers reconnected flags over saved", () => {
    const result = buildArgsForReconnectedFallback(
      { id: "t1", kind: "terminal", title: "Claude", cwd: "/p", agentLaunchFlags: ["--new"] },
      { id: "t1", agentLaunchFlags: ["--old"] },
      "/p"
    );
    expect(result.agentLaunchFlags).toEqual(["--new"]);
  });

  it("falls back to saved when reconnected has no flags", () => {
    const result = buildArgsForReconnectedFallback(
      { id: "t1", kind: "terminal", title: "Claude", cwd: "/p" },
      { id: "t1", agentLaunchFlags: ["--saved"], agentModelId: "saved-m" },
      "/p"
    );
    expect(result.agentLaunchFlags).toEqual(["--saved"]);
    expect(result.agentModelId).toBe("saved-m");
  });
});

// ── persisted launch env replay (#10922) ─────────────────────────────────────
// A session launched via a preset/recipe pointing Claude Code at an alternate
// provider (Z.AI/GLM) must replay the SAME provider env on restore, even when
// that preset/recipe no longer resolves in the current store. The snapshot env
// is preferred over live preset re-resolution.
describe("buildArgsForRespawn — persisted launch env (#10922)", () => {
  beforeEach(() => {
    getMergedPresetMock.mockReset();
  });

  it("prefers the saved snapshot env over live preset re-resolution", () => {
    // Live resolution would yield {A: "live", B: "liveB"}; the persisted launch
    // env must win wholesale (it already captured every launch layer).
    getMergedPresetMock.mockReturnValue({
      id: "user-aaa",
      name: "Preset",
      env: { A: "live", B: "liveB" },
    });
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal",
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentPresetId: "user-aaa",
        agentSessionId: "sess-1",
        env: { ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic", A: "saved" },
      },
      "agent",
      "/p",
      { agents: { claude: {} } },
      false,
      undefined
    );
    expect(result.env).toEqual({
      ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic",
      A: "saved",
    });
    // The live-only key must NOT leak in — saved env replaces, not merges.
    expect(result.env).not.toHaveProperty("B");
  });

  it.each([
    ["beside the references it resolves", "${settings:apiKey}", { envNames: ["ACME_KEY"] }, true],
    ["not beside an env without one", "literal", { envNames: ["ACME_KEY"] }, false],
    ["not when the saved value is damaged", "${settings:apiKey}", { envNames: "ACME_KEY" }, false],
  ])("restores a pane's settings recipe %s (#18546)", (_name, value, saved, kept) => {
    getMergedPresetMock.mockReturnValue(undefined);
    const settingsRecipe = { recipeId: "acme.provider", ...saved };
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal",
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentSessionId: "sess-1",
        env: { ACME_KEY: value },
        settingsRecipe,
      },
      "agent",
      "/p",
      { agents: { claude: {} } },
      false,
      undefined
    );
    expect(result.env).toEqual({ ACME_KEY: value });
    expect(result.settingsRecipe).toEqual(kept ? settingsRecipe : undefined);
  });

  it("replays the saved env even when the originating preset is now stale", () => {
    // The exact recipe/deleted-preset failure mode from the issue: no preset
    // resolves, so live re-resolution is empty, but the launch env survives.
    getMergedPresetMock.mockReturnValue(undefined);
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal",
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentPresetId: "user-deleted",
        agentSessionId: "sess-1",
        env: { ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic" },
      },
      "agent",
      "/p",
      { agents: { claude: {} } },
      false,
      undefined
    );
    expect(result.env).toEqual({ ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic" });
    // Stale-preset split-brain guard still clears the visual preset identity.
    expect(result.agentPresetId).toBeUndefined();
  });

  it("falls back to live preset env for legacy snapshots without saved env", () => {
    getMergedPresetMock.mockReturnValue({
      id: "user-aaa",
      name: "Preset",
      env: { A: "live" },
    });
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal",
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentPresetId: "user-aaa",
      },
      "agent",
      "/p",
      { agents: { claude: {} } },
      false,
      undefined
    );
    expect(result.env).toEqual({ A: "live" });
  });

  it("replays saved env for a recipe-launched agent with no preset id", () => {
    // Recipe inline env has no preset identity to re-resolve — the persisted
    // snapshot env is the only way to recover it.
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal",
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentSessionId: "sess-1",
        env: { ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic" },
      },
      "agent",
      "/p",
      { agents: { claude: {} } },
      false,
      undefined
    );
    expect(result.env).toEqual({ ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic" });
    // No preset was consulted (no agentPresetId on the saved snapshot).
    expect(getMergedPresetMock).not.toHaveBeenCalled();
  });
});

// Reconnect paths attach UI state to a still-live PTY (whose process env is
// already fixed), but they must still carry the captured env forward so the
// re-serialized snapshot keeps it — otherwise a project switch / renderer reload
// silently drops env and reintroduces the provider swap on the next full restart.
describe("reconnect builders forward the captured launch env (#10922)", () => {
  it("buildArgsForBackendTerminal forwards sanitized saved.env", () => {
    const result = buildArgsForBackendTerminal(
      { id: "t1", cwd: "/p", kind: "terminal", launchAgentId: "claude" },
      {
        id: "t1",
        location: "grid",
        env: { ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic", BAD: 1 },
      },
      "/p"
    );
    expect(result.env).toEqual({ ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic" });
  });

  it("buildArgsForReconnectedFallback forwards sanitized saved.env", () => {
    const result = buildArgsForReconnectedFallback(
      { id: "t1", cwd: "/p" },
      {
        id: "t1",
        location: "grid",
        env: { ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic" },
      },
      "/p"
    );
    expect(result.env).toEqual({ ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic" });
  });
});

// ── preset override path ──────────────────────────────────────────────────────

describe("buildArgsForRespawn — preset overrides", () => {
  const PRESET = {
    id: "user-aaa",
    name: "My Preset",
    env: { MY_API_KEY: "secret", ANTHROPIC_BASE_URL: "https://proxy.test" },
    customFlags: "--verbose",
    dangerousEnabled: true,
    inlineMode: false,
  };

  beforeEach(() => {
    getMergedPresetMock.mockReset();
  });

  it("propagates preset env vars into the returned env", () => {
    getMergedPresetMock.mockReturnValue(PRESET);
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal",
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentPresetId: "user-aaa",
      },
      "agent",
      "/p",
      { agents: { claude: {} } },
      false,
      undefined
    );
    expect(result.env).toEqual(PRESET.env);
  });

  it("calls getMergedPreset with the correct agentId and presetId", () => {
    getMergedPresetMock.mockReturnValue(PRESET);
    buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal",
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentPresetId: "user-aaa",
      },
      "agent",
      "/p",
      { agents: { claude: { customPresets: [PRESET] } } },
      false,
      undefined
    );
    expect(getMergedPresetMock).toHaveBeenCalledWith(
      "claude",
      "user-aaa",
      [PRESET],
      undefined, // no CCR presets in ccrPresetsByAgent mock
      undefined
    );
  });

  it("passes project presets into preset resolution on respawn", () => {
    const projectPreset = {
      id: "team-blue",
      name: "Team Blue",
      env: { TEAM_PROVIDER: "blue" },
      color: "#3366ff",
    };
    getMergedPresetMock.mockReturnValue(projectPreset);
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal",
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentPresetId: "team-blue",
      },
      "agent",
      "/p",
      { agents: { claude: {} } },
      false,
      undefined,
      { claude: [projectPreset] }
    );
    expect(getMergedPresetMock).toHaveBeenCalledWith("claude", "team-blue", undefined, undefined, [
      projectPreset,
    ]);
    expect(result.env).toEqual({ TEAM_PROVIDER: "blue" });
    expect(result.agentPresetColor).toBe("#3366ff");
  });

  it("returns no env when the preset has no env block", () => {
    getMergedPresetMock.mockReturnValue({ id: "user-bbb", name: "No Env Preset" });
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal",
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentPresetId: "user-bbb",
      },
      "agent",
      "/p",
      { agents: { claude: {} } },
      false,
      undefined
    );
    expect(result.env).toBeUndefined();
  });

  it("falls back gracefully when the saved preset no longer exists (stale ID)", () => {
    getMergedPresetMock.mockReturnValue(undefined);
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal",
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentPresetId: "user-deleted",
      },
      "agent",
      "/p",
      { agents: { claude: {} } },
      false,
      undefined
    );
    expect(result.env).toBeUndefined();
    // command should still be generated from base settings
    expect(result.command).toBe("claude --generated");
  });

  it("does not call getMergedPreset when agentPresetId is absent", () => {
    buildArgsForRespawn(
      { id: "t1", kind: "terminal", agentId: "claude", cwd: "/p", location: "grid" },
      "agent",
      "/p",
      { agents: { claude: {} } },
      false,
      undefined
    );
    expect(getMergedPresetMock).not.toHaveBeenCalled();
  });

  it("preserves agentPresetId through all four buildArgs paths", () => {
    // buildArgsForBackendTerminal
    const r1 = buildArgsForBackendTerminal(
      { id: "t1", cwd: "/p", kind: "terminal", launchAgentId: "claude" },
      { id: "t1", location: "grid", agentPresetId: "user-aaa" },
      "/p"
    );
    expect(r1.agentPresetId).toBe("user-aaa");

    // buildArgsForReconnectedFallback
    const r2 = buildArgsForReconnectedFallback(
      { id: "t1", cwd: "/p" },
      { id: "t1", location: "grid", agentPresetId: "user-bbb" },
      "/p"
    );
    expect(r2.agentPresetId).toBe("user-bbb");

    // buildArgsForRespawn
    getMergedPresetMock.mockReturnValue({ id: "user-ddd", name: "P" });
    const r3 = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal",
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentPresetId: "user-ddd",
      },
      "agent",
      "/p",
      { agents: { claude: {} } },
      false,
      undefined
    );
    expect(r3.agentPresetId).toBe("user-ddd");
    getMergedPresetMock.mockReset();

    // buildArgsForNonPtyRecreation
    const r4 = buildArgsForNonPtyRecreation(
      { id: "t1", kind: "browser", location: "grid", agentPresetId: "user-ccc" },
      "browser",
      "/p"
    );
    expect(r4.agentPresetId).toBe("user-ccc");
  });

  // Backward-compat fallback for project JSON written before issue #5459.
  // Pre-v16 saved terminals use agentFlavorId / agentFlavorColor; all four
  // hydration builders must read those legacy keys when the new keys are
  // absent so users don't lose preset assignment after upgrade. Issue #5459.
  it("reads legacy agentFlavorId/agentFlavorColor when new keys are absent", () => {
    const legacy = {
      id: "t1",
      location: "grid" as const,
      agentFlavorId: "old-aaa",
      agentFlavorColor: "#ff0000",
    };

    const r1 = buildArgsForBackendTerminal(
      { id: "t1", cwd: "/p", kind: "terminal", launchAgentId: "claude" },
      legacy,
      "/p"
    );
    expect(r1.agentPresetId).toBe("old-aaa");
    expect(r1.agentPresetColor).toBe("#ff0000");

    const r2 = buildArgsForReconnectedFallback({ id: "t1", cwd: "/p" }, legacy, "/p");
    expect(r2.agentPresetId).toBe("old-aaa");
    expect(r2.agentPresetColor).toBe("#ff0000");

    getMergedPresetMock.mockReturnValue({ id: "old-aaa", name: "Legacy", color: "#00ff00" });
    const r3 = buildArgsForRespawn(
      { ...legacy, kind: "terminal", agentId: "claude", cwd: "/p" },
      "agent",
      "/p",
      { agents: { claude: {} } },
      false,
      undefined
    );
    expect(r3.agentPresetId).toBe("old-aaa");
    getMergedPresetMock.mockReset();

    const r4 = buildArgsForNonPtyRecreation({ ...legacy, kind: "browser" }, "browser", "/p");
    expect(r4.agentPresetId).toBe("old-aaa");
    expect(r4.agentPresetColor).toBe("#ff0000");
  });

  it("prefers new agentPresetId over legacy agentFlavorId when both are present", () => {
    const mixed = {
      id: "t1",
      location: "grid" as const,
      agentPresetId: "new-zzz",
      agentPresetColor: "#0000ff",
      agentFlavorId: "old-aaa",
      agentFlavorColor: "#ff0000",
    };
    const r = buildArgsForBackendTerminal(
      { id: "t1", cwd: "/p", kind: "terminal", launchAgentId: "claude" },
      mixed,
      "/p"
    );
    expect(r.agentPresetId).toBe("new-zzz");
    expect(r.agentPresetColor).toBe("#0000ff");
  });
});

// ── adversarial: behavioral overrides must reach generateAgentCommand ─────────
// These tests spy on generateAgentCommand arguments to prove that preset
// dangerousEnabled / customFlags / args overrides are actually
// merged into the effectiveEntry passed to the command builder.  Previously the
// mock ignored the settings arg entirely, so a bug in the merge would be silent.

describe("adversarial: behavioral overrides flow through to generateAgentCommand", () => {
  const BASE = {
    id: "t1",
    kind: "terminal" as const,
    agentId: "claude",
    cwd: "/p",
    location: "grid" as const,
    agentPresetId: "user-x",
  };

  beforeEach(() => {
    getMergedPresetMock.mockReset();
    generateAgentCommandMock.mockClear();
  });

  it("dangerousEnabled=true from preset overrides base false in effectiveEntry", () => {
    getMergedPresetMock.mockReturnValue({
      id: "user-x",
      name: "Dangerous",
      dangerousEnabled: true,
    });
    buildArgsForRespawn(
      BASE,
      "agent",
      "/p",
      { agents: { claude: { dangerousEnabled: false } } },
      false,
      undefined
    );
    const entry = generateAgentCommandMock.mock.calls[0]![1] as Record<string, unknown>;
    expect(entry.dangerousEnabled).toBe(true);
  });

  it("customFlags from preset overrides empty base in effectiveEntry", () => {
    getMergedPresetMock.mockReturnValue({
      id: "user-x",
      name: "Flagged",
      customFlags: "--my-flag",
    });
    buildArgsForRespawn(
      BASE,
      "agent",
      "/p",
      { agents: { claude: { customFlags: "" } } },
      false,
      undefined
    );
    const entry = generateAgentCommandMock.mock.calls[0]![1] as Record<string, unknown>;
    expect(entry.customFlags).toBe("--my-flag");
  });

  it("never layers a preset's stored alt-screen choice onto effectiveEntry (#16356)", () => {
    getMergedPresetMock.mockReturnValue({
      id: "user-x",
      name: "OldAltScreen",
      inlineMode: false,
      customFlags: "--kept",
    });
    buildArgsForRespawn(BASE, "agent", "/p", { agents: { claude: {} } }, false, undefined);
    const entry = generateAgentCommandMock.mock.calls[0]![1] as Record<string, unknown>;
    expect(entry.inlineMode).toBeUndefined();
    // Everything else the preset sets still applies.
    expect(entry.customFlags).toBe("--kept");
  });

  it("preset.dangerousEnabled=undefined does NOT clobber base true (undefined guard)", () => {
    getMergedPresetMock.mockReturnValue({ id: "user-x", name: "NoOverride" });
    buildArgsForRespawn(
      BASE,
      "agent",
      "/p",
      { agents: { claude: { dangerousEnabled: true } } },
      false,
      undefined
    );
    const entry = generateAgentCommandMock.mock.calls[0]![1] as Record<string, unknown>;
    expect(entry.dangerousEnabled).toBe(true);
  });

  it("preset.customFlags=undefined does NOT clobber base value (undefined guard)", () => {
    getMergedPresetMock.mockReturnValue({ id: "user-x", name: "NoFlagOverride" });
    buildArgsForRespawn(
      BASE,
      "agent",
      "/p",
      { agents: { claude: { customFlags: "--base-flag" } } },
      false,
      undefined
    );
    const entry = generateAgentCommandMock.mock.calls[0]![1] as Record<string, unknown>;
    expect(entry.customFlags).toBe("--base-flag");
  });

  it("preset.args are passed as presetArgs element by element (#15638)", () => {
    getMergedPresetMock.mockReturnValue({
      id: "user-x",
      name: "WithArgs",
      args: ["--system-prompt", "be concise"],
    });
    buildArgsForRespawn(BASE, "agent", "/p", { agents: { claude: {} } }, false, undefined);
    const opts = generateAgentCommandMock.mock.calls[0]![3] as Record<string, unknown>;
    expect(opts.presetArgs).toEqual(["--system-prompt", "be concise"]);
  });

  it("no preset → generateAgentCommand receives unmodified base entry", () => {
    const baseWithNoPreset = {
      id: "t1",
      kind: "terminal" as const,
      agentId: "claude",
      cwd: "/p",
      location: "grid" as const,
    };
    buildArgsForRespawn(
      baseWithNoPreset,
      "agent",
      "/p",
      { agents: { claude: { dangerousEnabled: true, customFlags: "--base-flag" } } },
      false,
      undefined
    );
    const entry = generateAgentCommandMock.mock.calls[0]![1] as Record<string, unknown>;
    expect(entry.dangerousEnabled).toBe(true);
    expect(entry.customFlags).toBe("--base-flag");
  });

  it("presetArgs is undefined when preset has no args field", () => {
    getMergedPresetMock.mockReturnValue({ id: "user-x", name: "NoArgs" });
    buildArgsForRespawn(BASE, "agent", "/p", { agents: { claude: {} } }, false, undefined);
    const opts = generateAgentCommandMock.mock.calls[0]![3] as Record<string, unknown>;
    expect(opts.presetArgs).toBeUndefined();
  });
});

// ── adversarial: agentPresetColor missing from non-respawn build paths ─────────
// buildArgsForRespawn was fixed to include agentPresetColor, but three other
// builder functions (BackendTerminal, ReconnectedFallback, NonPtyRecreation)
// still forward agentPresetId without forwarding agentPresetColor.
// That means panels hydrated via those paths lose their color fallback.

describe("Adversarial: buildArgsForBackendTerminal preserves agentPresetColor", () => {
  it("forwards agentPresetColor from saved state", () => {
    const result = buildArgsForBackendTerminal(
      { id: "t1", cwd: "/p", kind: "terminal", launchAgentId: "claude" },
      { id: "t1", location: "grid", agentPresetId: "user-x", agentPresetColor: "#ff6600" },
      "/p"
    );
    expect(result.agentPresetColor).toBe("#ff6600");
  });
});

describe("Adversarial: buildArgsForReconnectedFallback preserves agentPresetColor", () => {
  it("forwards agentPresetColor from saved state", () => {
    const result = buildArgsForReconnectedFallback(
      { id: "t1", cwd: "/p", kind: "terminal", launchAgentId: "claude" },
      { id: "t1", location: "grid", agentPresetId: "user-x", agentPresetColor: "#ff6600" },
      "/p"
    );
    expect(result.agentPresetColor).toBe("#ff6600");
  });
});

describe("Adversarial: buildArgsForNonPtyRecreation preserves agentPresetColor", () => {
  it("forwards agentPresetColor from saved state", () => {
    const result = buildArgsForNonPtyRecreation(
      { id: "t1", location: "grid", agentPresetId: "user-x", agentPresetColor: "#ff6600" },
      "agent",
      "/p"
    );
    expect(result.agentPresetColor).toBe("#ff6600");
  });
});

describe("Adversarial: buildArgsForOrphanedTerminal preserves agentPresetColor", () => {
  it("forwards backend preset metadata when no saved state is available", () => {
    const result = buildArgsForOrphanedTerminal(
      {
        id: "t1",
        cwd: "/p",
        kind: "terminal",
        launchAgentId: "claude",
        agentPresetId: "user-x",
        agentPresetColor: "#ff6600",
        originalAgentPresetId: "user-original",
      },
      "/p"
    );
    expect(result.agentPresetId).toBe("user-x");
    expect(result.agentPresetColor).toBe("#ff6600");
    expect(result.originalPresetId).toBe("user-original");
  });
});

// ── adversarial: globalEnv merge in buildArgsForRespawn ───────────────────────
// globalEnv is a new per-agent field that applies env vars to every launch
// regardless of which preset is active. Three invariants to verify:
//   1. Global env applies even when no preset is active (default mode)
//   2. Preset env wins when keys overlap
//   3. Non-overlapping keys from both global and preset survive

describe("Adversarial: globalEnv merge in buildArgsForRespawn", () => {
  it("applies globalEnv when no preset is active (no saved agentPresetId)", () => {
    getMergedPresetMock.mockReturnValue(undefined);
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal",
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        // no agentPresetId
      },
      "agent",
      "/p",
      { agents: { claude: { globalEnv: { MY_GLOBAL: "base-url" } } } },
      false,
      undefined
    );
    expect(result.env).toEqual({ MY_GLOBAL: "base-url" });
  });

  it("preset env wins over globalEnv when keys overlap", () => {
    getMergedPresetMock.mockReturnValue({
      id: "f1",
      name: "Preset",
      env: { SHARED: "preset-wins", PRESET_ONLY: "f" },
    });
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal",
        agentId: "claude",
        cwd: "/p",
        location: "grid",
        agentPresetId: "f1",
      },
      "agent",
      "/p",
      { agents: { claude: { globalEnv: { SHARED: "global-loses", GLOBAL_ONLY: "g" } } } },
      false,
      undefined
    );
    expect(result.env?.SHARED).toBe("preset-wins");
    expect(result.env?.PRESET_ONLY).toBe("f");
    expect(result.env?.GLOBAL_ONLY).toBe("g");
  });
});

// Issue #9933 — `lastActiveAt` must round-trip from the saved snapshot to
// the live panel so `useAppHydration`'s post-hydration focus picker can
// rank panels by recency instead of falling back to first-in-`panelIds`-
// order. Each builder that consumes a `SavedTerminalData` must propagate
// the field, and the propagation must apply the same `Number.isFinite &&
// > 0` rejection as `panelRestorePhase.ts:109` so corrupted persisted
// values never seed the picker with a sentinel that would always win.
describe("lastActiveAt propagation (issue #9933)", () => {
  it("buildArgsForBackendTerminal propagates a valid saved timestamp", () => {
    const result = buildArgsForBackendTerminal(
      { id: "t1", cwd: "/p", title: "T" },
      { id: "t1", location: "grid", lastActiveAt: 1_700_000_000_000 },
      "/p"
    );
    expect(result.lastActiveAt).toBe(1_700_000_000_000);
  });

  it("buildArgsForBackendTerminal rejects lastActiveAt <= 0", () => {
    // Mirrors `panelRestorePhase.ts:109` — a zero stamp is treated as
    // "no stamp" so a corrupted writer that emits 0 can't promote an
    // arbitrary panel to the boot focus.
    const result = buildArgsForBackendTerminal(
      { id: "t1", cwd: "/p", title: "T" },
      { id: "t1", location: "grid", lastActiveAt: 0 },
      "/p"
    );
    expect(result.lastActiveAt).toBeUndefined();
  });

  it("buildArgsForBackendTerminal rejects NaN / ±Infinity", () => {
    // Defense in depth: even if the persisted file is corrupted, the
    // sanitizer refuses to propagate non-finite values.
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const result = buildArgsForBackendTerminal(
        { id: "t1", cwd: "/p", title: "T" },
        { id: "t1", location: "grid", lastActiveAt: bad },
        "/p"
      );
      expect(result.lastActiveAt).toBeUndefined();
    }
  });

  it("buildArgsForReconnectedFallback propagates a valid saved timestamp", () => {
    const result = buildArgsForReconnectedFallback(
      { id: "t1", cwd: "/p" },
      { id: "t1", location: "grid", lastActiveAt: 1_700_000_000_000 },
      "/p"
    );
    expect(result.lastActiveAt).toBe(1_700_000_000_000);
  });

  it("buildArgsForRespawn propagates a valid saved timestamp", () => {
    const result = buildArgsForRespawn(
      { id: "t1", cwd: "/p", location: "grid", lastActiveAt: 1_700_000_000_000 },
      "terminal",
      "/p",
      undefined,
      false,
      undefined
    );
    expect(result.lastActiveAt).toBe(1_700_000_000_000);
  });

  it("buildArgsForNonPtyRecreation propagates a valid saved timestamp", () => {
    const result = buildArgsForNonPtyRecreation(
      { id: "t1", cwd: "/p", location: "grid", lastActiveAt: 1_700_000_000_000 },
      "browser",
      "/p"
    );
    expect(result.lastActiveAt).toBe(1_700_000_000_000);
  });
});

// #11782 — a pane's session id must reach the terminal record at spawn rather
// than depending on a teardown to observe it, so the respawn args carry it.
describe("buildArgsForRespawn — assigned session id", () => {
  const saved = (overrides: Record<string, unknown> = {}) => ({
    id: "t1",
    kind: "terminal" as const,
    agentId: "claude",
    cwd: "/p",
    location: "grid",
    ...overrides,
  });

  it("carries the saved id when the pane genuinely reattaches to it", () => {
    const result = buildArgsForRespawn(
      saved({ agentSessionId: "sess-keep" }),
      "terminal",
      "/p",
      { agents: { claude: {} } },
      false,
      "/tmp"
    );

    expect(result.command).toBe("claude --resume sess-keep");
    // Same conversation the command resumes — not a new one.
    expect(result.agentSessionId).toBe("sess-keep");
  });

  it("mints a different id when the saved session can no longer be resumed", () => {
    // Replaying the dead id would offer the CLI one it has already issued and
    // the relaunch would be rejected, so this branch must start over.
    buildResumeCommandMock.mockReturnValue(undefined);

    const result = buildArgsForRespawn(
      saved({ agentSessionId: "sess-expired" }),
      "terminal",
      "/p",
      { agents: { claude: {} } },
      false,
      "/tmp"
    );

    expect(result.sessionLostOnRestore).toBe("no-resume-command");
    expect(result.agentSessionId).not.toBe("sess-expired");
    // Must be a real UUID — the CLI rejects anything else — and, crucially, the
    // SAME id the rebuilt command was given. A record holding an id the command
    // never carried would resume a conversation this pane isn't running.
    expect(result.agentSessionId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    );
    expect(generateAgentCommandMock).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ sessionId: result.agentSessionId })
    );
  });

  it("gives two restores of the same dead snapshot different ids", () => {
    buildResumeCommandMock.mockReturnValue(undefined);
    const build = () =>
      buildArgsForRespawn(
        saved({ agentSessionId: "sess-expired" }),
        "terminal",
        "/p",
        { agents: { claude: {} } },
        false,
        "/tmp"
      ).agentSessionId;

    expect(build()).not.toBe(build());
  });

  it("assigns nothing for an agent that mints its own id", () => {
    buildResumeCommandMock.mockReturnValue(undefined);

    const result = buildArgsForRespawn(
      saved({ agentId: "codex", agentSessionId: "sess-expired" }),
      "terminal",
      "/p",
      { agents: { codex: {} } },
      false,
      "/tmp"
    );

    expect(result.agentSessionId).toBeUndefined();
  });
});

describe("buildArgsForRespawn — a named resume-latest session (#12178)", () => {
  const codexPane = {
    id: "t1",
    kind: "terminal" as const,
    agentId: "codex",
    cwd: "/p",
    location: "grid" as const,
  };

  it("launches the resolved session by name instead of `--last`", () => {
    buildResumeCommandMock.mockReturnValue("codex resume sess-9");
    buildResumeLatestCommandMock.mockReturnValue("codex resume --last");

    const result = buildArgsForRespawn(
      codexPane,
      "terminal",
      "/p",
      { agents: { codex: {} } },
      false,
      "/tmp",
      undefined,
      { resolvedResumeLatestSessionId: "sess-9" }
    );

    expect(result.command).toBe("codex resume sess-9");
    expect(buildResumeCommandMock.mock.calls[0]?.slice(0, 2)).toEqual(["codex", "sess-9"]);
    expect(buildResumeLatestCommandMock).not.toHaveBeenCalled();
  });

  it("records the id on the pane, so the PTY is never an unknown writer", () => {
    buildResumeCommandMock.mockReturnValue("codex resume sess-9");

    const result = buildArgsForRespawn(
      codexPane,
      "terminal",
      "/p",
      { agents: { codex: {} } },
      false,
      "/tmp",
      undefined,
      { resolvedResumeLatestSessionId: "sess-9" }
    );

    expect(result.agentSessionId).toBe("sess-9");
    expect(result.sessionLostOnRestore).toBeUndefined();
  });

  it("passes the resolved executable and reconciled flags through, like the exact-id branch", () => {
    buildResumeCommandMock.mockReturnValue("/bin/codex resume sess-9");

    const result = buildArgsForRespawn(
      { ...codexPane, agentLaunchFlags: ["--yolo"] },
      "terminal",
      "/p",
      { agents: { codex: {} } },
      false,
      "/tmp",
      undefined,
      { resolvedResumeLatestSessionId: "sess-9", resolvedAgentBaseCommand: "/bin/codex" }
    );

    // Flags are the reconciled set, not the raw saved array — the same ones the
    // `--last` branch would have prepended, which is the point of the swap.
    const [agentId, sessionId, flags, baseCommand] = buildResumeCommandMock.mock.calls[0] ?? [];
    expect([agentId, sessionId, baseCommand]).toEqual(["codex", "sess-9", "/bin/codex"]);
    expect(flags).toEqual(expect.arrayContaining(["--yolo"]));
    expect(result.command).toBe("/bin/codex resume sess-9");
  });

  it("keeps today's `--last` behaviour when the lookup resolved nothing", () => {
    buildResumeLatestCommandMock.mockReturnValue("codex resume --last");

    const result = buildArgsForRespawn(
      codexPane,
      "terminal",
      "/p",
      { agents: { codex: {} } },
      false,
      "/tmp"
    );

    expect(result.command).toBe("codex resume --last");
    expect(result.agentSessionId).toBeUndefined();
  });

  it("falls back to `--last` if the exact resume cannot be built, and attaches no id", () => {
    buildResumeCommandMock.mockReturnValue(undefined);
    buildResumeLatestCommandMock.mockReturnValue("codex resume --last");

    const result = buildArgsForRespawn(
      codexPane,
      "terminal",
      "/p",
      { agents: { codex: {} } },
      false,
      "/tmp",
      undefined,
      { resolvedResumeLatestSessionId: "sess-9" }
    );

    expect(result.command).toBe("codex resume --last");
    expect(result.agentSessionId).toBeUndefined();
  });

  it("is ignored when the election suppressed this pane's resume-latest slot (#11461)", () => {
    buildResumeCommandMock.mockReturnValue("codex resume sess-9");
    buildResumeLatestCommandMock.mockReturnValue("codex resume --last");

    const result = buildArgsForRespawn(
      codexPane,
      "terminal",
      "/p",
      { agents: { codex: {} } },
      false,
      "/tmp",
      undefined,
      { resolvedResumeLatestSessionId: "sess-9", allowResumeLatest: false }
    );

    expect(result.command).toBe("codex --generated");
    expect(result.agentSessionId).not.toBe("sess-9");
    expect(result.sessionLostOnRestore).toBe("sibling-owns-resume-latest-slot");
  });

  it("never displaces the exact id a snapshot already carries", () => {
    buildResumeCommandMock.mockImplementation(
      (_agentId: string, sessionId: string) => `codex resume ${sessionId}`
    );

    const result = buildArgsForRespawn(
      { ...codexPane, agentSessionId: "saved-1" },
      "terminal",
      "/p",
      { agents: { codex: {} } },
      false,
      "/tmp",
      undefined,
      { resolvedResumeLatestSessionId: "sess-9" }
    );

    expect(result.command).toBe("codex resume saved-1");
    expect(result.agentSessionId).toBe("saved-1");
  });
});

describe("buildArgsForRespawn — cold launch for an agent that resumes across directories (#12434)", () => {
  // A Codex pane that began in /repo and was moved onto the task-a worktree.
  const movedPane = {
    id: "pane-a",
    kind: "terminal" as const,
    launchAgentId: "codex",
    cwd: "/repo",
    worktreeId: "/worktrees/task-a",
    location: "grid" as const,
    title: "Task A",
  };
  const moved = { cwd: "/worktrees/task-a", conversationCwd: "/repo" };
  const settings = { agents: { codex: {} } };
  const respawn = (
    snapshot: SavedSnapshot,
    options: Parameters<typeof buildArgsForRespawn>[7]
  ): AddTerminalArgs =>
    buildArgsForRespawn(snapshot, "terminal", "/repo", settings, false, "/tmp", undefined, options);

  it("resumes an uncontested exact id in the destination worktree", () => {
    buildResumeCommandMock.mockImplementation(
      (_agentId: string, sessionId: string) => `codex resume ${sessionId} -C '.'`
    );

    const result = respawn({ ...movedPane, agentSessionId: "sess-a" }, { coldLaunch: moved });

    expect(result.command).toBe("codex resume sess-a -C '.'");
    expect(result.cwd).toBe("/worktrees/task-a");
    expect(result.worktreeId).toBe("/worktrees/task-a");
    expect(result.agentSessionId).toBe("sess-a");
    expect(result.conversationCwd).toBe("/repo");
    expect(result.restoreRecovery).toBeUndefined();
    expect(result.sessionLostOnRestore).toBeUndefined();
  });

  it("resumes a conversation the origin folder's lookup named, in the destination", () => {
    buildResumeCommandMock.mockImplementation(
      (_agentId: string, sessionId: string) => `codex resume ${sessionId} -C '.'`
    );

    const result = respawn(movedPane, {
      coldLaunch: moved,
      resolvedResumeLatestSessionId: "sess-named",
    });

    expect(result.command).toBe("codex resume sess-named -C '.'");
    expect(result.cwd).toBe("/worktrees/task-a");
    expect(result.agentSessionId).toBe("sess-named");
    expect(result.restoreRecovery).toBeUndefined();
  });

  it("holds a moved pane whose conversation couldn't be named, rather than running --last there", () => {
    buildResumeLatestCommandMock.mockReturnValue("codex resume --last");

    const result = respawn(movedPane, { coldLaunch: moved });

    expect(result.restoreRecovery).toEqual({ reason: "session-unresolved" });
    expect(result.command).not.toContain("resume");
    expect(result.agentSessionId).toBeUndefined();
    expect(result.sessionLostOnRestore).toBeUndefined();
    expect(result.cwd).toBe("/worktrees/task-a");
    expect(result.conversationCwd).toBe("/repo");
    expect(buildResumeLatestCommandMock).not.toHaveBeenCalled();
  });

  it("holds an election loser instead of starting a blank conversation", () => {
    buildResumeLatestCommandMock.mockReturnValue("codex resume --last");

    const result = respawn(movedPane, { coldLaunch: moved, allowResumeLatest: false });

    expect(result.restoreRecovery).toEqual({ reason: "sibling-owns-resume-latest-slot" });
    expect(result.command).toBe("codex --generated");
    expect(result.sessionLostOnRestore).toBeUndefined();
    expect(result.agentSessionId).toBeUndefined();
  });

  it("holds a loser even when it never moved", () => {
    buildResumeLatestCommandMock.mockReturnValue("codex resume --last");

    const result = respawn(
      { ...movedPane, worktreeId: "/repo" },
      { coldLaunch: { cwd: "/repo" }, allowResumeLatest: false }
    );

    expect(result.restoreRecovery).toEqual({ reason: "sibling-owns-resume-latest-slot" });
    expect(result.cwd).toBe("/repo");
    expect(result.conversationCwd).toBeUndefined();
  });

  it("holds a pane denied the id it carries, and drops that id and its old resume command", () => {
    const result = respawn(
      { ...movedPane, agentSessionId: "sess-dup", command: "codex resume sess-dup" },
      { coldLaunch: moved, allowSessionIdResume: false }
    );

    expect(result.restoreRecovery).toEqual({ reason: "sibling-owns-session-id" });
    expect(result.agentSessionId).toBeUndefined();
    expect(result.command).toBe("codex --generated");
    expect(buildResumeCommandMock).not.toHaveBeenCalled();
  });

  it("keeps today's --last for a winner that runs where its conversation began", () => {
    buildResumeLatestCommandMock.mockReturnValue("codex resume --last");

    const result = respawn({ ...movedPane, worktreeId: "/repo" }, { coldLaunch: { cwd: "/repo" } });

    expect(result.command).toBe("codex resume --last");
    expect(result.restoreRecovery).toBeUndefined();
  });

  it("holds an exact id without launching it while the destination is unresolved", () => {
    const result = respawn(
      { ...movedPane, agentSessionId: "sess-a" },
      { coldLaunch: { cwd: "/repo", awaitingDestination: true } }
    );

    expect(result.restoreRecovery).toEqual({
      reason: "destination-unavailable",
      sessionId: "sess-a",
      awaitingDestination: true,
    });
    expect(result.agentSessionId).toBeUndefined();
    expect(result.cwd).toBe("/repo");
    expect(buildResumeCommandMock).not.toHaveBeenCalled();
  });

  it("offers no candidate an unresolved pane lost to a sibling", () => {
    const result = respawn(
      { ...movedPane, agentSessionId: "sess-dup" },
      {
        coldLaunch: { cwd: "/repo", awaitingDestination: true },
        allowSessionIdResume: false,
      }
    );

    expect(result.restoreRecovery).toEqual({
      reason: "sibling-owns-session-id",
      awaitingDestination: true,
    });
  });

  it("holds a pane held last time again as-is, whatever id the snapshot carries", () => {
    const result = respawn(
      {
        ...movedPane,
        cwd: "/worktrees/task-a",
        conversationCwd: "/repo",
        agentSessionId: "sess-stale",
        command: "codex resume sess-stale",
        restoreRecovery: { reason: "sibling-owns-resume-latest-slot" },
      },
      { coldLaunch: moved, resolvedResumeLatestSessionId: "sess-named" }
    );

    expect(result.restoreRecovery).toEqual({ reason: "sibling-owns-resume-latest-slot" });
    expect(result.agentSessionId).toBeUndefined();
    expect(result.command).toBe("codex --generated");
    expect(result.conversationCwd).toBe("/repo");
    expect(buildResumeCommandMock).not.toHaveBeenCalled();
  });

  it("puts a held pane back to waiting when restore says its destination is gone", () => {
    const result = respawn(
      {
        ...movedPane,
        restoreRecovery: { reason: "sibling-owns-session-id" },
      },
      { coldLaunch: { cwd: "/repo", awaitingDestination: true } }
    );

    expect(result.restoreRecovery).toEqual({
      reason: "sibling-owns-session-id",
      awaitingDestination: true,
    });
    expect(result.cwd).toBe("/repo");
  });

  it("still holds a pane whose saved marker it can't read", () => {
    const result = respawn(
      { ...movedPane, agentSessionId: "sess-a", restoreRecovery: { reason: "unknown" } },
      { coldLaunch: moved }
    );

    expect(result.restoreRecovery).toEqual({ reason: "session-unresolved" });
    expect(result.agentSessionId).toBeUndefined();
  });

  it("builds the held command from captured flags, never from a stored resume", () => {
    buildResumeLatestCommandMock.mockReturnValue("codex resume --last");
    const result = buildArgsForRespawn(
      {
        ...movedPane,
        agentLaunchFlags: ["--model", "gpt-5"],
        command: "codex --model gpt-5 resume --last",
      },
      "terminal",
      "/repo",
      undefined,
      false,
      "/tmp",
      undefined,
      { coldLaunch: moved, allowResumeLatest: false }
    );

    expect(result.restoreRecovery).toEqual({ reason: "sibling-owns-resume-latest-slot" });
    expect(result.command).toMatch(/^codex --model ['"]gpt-5['"]/);
    expect(result.command).not.toContain("resume");
  });

  // Any agent can be held now that the resume setting holds whichever it finds
  // (#13509), so a held Claude pane must stay held on the next restart too.
  it("holds a pane of any agent held last time again as-is", () => {
    const result = buildArgsForRespawn(
      {
        id: "t1",
        kind: "terminal",
        launchAgentId: "claude",
        cwd: "/repo",
        location: "grid",
        agentSessionId: "sess-c",
        restoreRecovery: { reason: "sibling-owns-session-id" },
      },
      "terminal",
      "/repo",
      { agents: { claude: {} } },
      false,
      "/tmp"
    );

    expect(result.restoreRecovery).toEqual({ reason: "sibling-owns-session-id" });
    expect(result.agentSessionId).toBeUndefined();
    expect(result.command).not.toContain("--resume");
  });
});

describe("buildArgsForRespawn — the resume-on-restart setting (#13509)", () => {
  const claudePane = {
    id: "t1",
    kind: "terminal" as const,
    launchAgentId: "claude",
    cwd: "/repo",
    location: "grid" as const,
    title: "Claude",
  };
  const settings = { agents: { claude: {} } };
  const respawn = (
    snapshot: SavedSnapshot,
    options: Parameters<typeof buildArgsForRespawn>[7]
  ): AddTerminalArgs =>
    buildArgsForRespawn(snapshot, "terminal", "/repo", settings, false, "/tmp", undefined, options);

  it("resumes as today under always", () => {
    const result = respawn(
      { ...claudePane, agentSessionId: "sess-c" },
      { resumeOnRestart: "always" }
    );

    expect(result.command).toBe("claude --resume sess-c");
    expect(result.agentSessionId).toBe("sess-c");
    expect(result.restoreRecovery).toBeUndefined();
  });

  it.each(["never", "on-focus"] as const)(
    "holds a pane under %s, keeping the exact conversation on the hold",
    (policy) => {
      const result = respawn(
        { ...claudePane, agentSessionId: "sess-c", command: "claude --resume sess-c" },
        { resumeOnRestart: policy }
      );

      expect(result.restoreRecovery).toEqual({ reason: "resume-deferred", sessionId: "sess-c" });
      // Nothing launches, and the pane claims no conversation until it resumes.
      expect(result.agentSessionId).toBeUndefined();
      expect(result.command).not.toContain("--resume");
      expect(result.sessionLostOnRestore).toBeUndefined();
    }
  );

  it("keeps the conversation a resume-latest lookup named", () => {
    const result = respawn(claudePane, {
      resumeOnRestart: "on-focus",
      resolvedResumeLatestSessionId: "sess-named",
    });

    expect(result.restoreRecovery).toEqual({
      reason: "resume-deferred",
      sessionId: "sess-named",
    });
    expect(result.agentSessionId).toBeUndefined();
  });

  it("holds a pane with nothing exact to resume, offering no conversation", () => {
    buildResumeLatestCommandMock.mockReturnValue("claude --continue");

    const result = respawn(claudePane, { resumeOnRestart: "never" });

    expect(result.restoreRecovery).toEqual({ reason: "resume-deferred" });
    expect(result.command).not.toContain("--continue");
    expect(result.agentSessionId).toBeUndefined();
  });

  it("holds a pane whose resume was withheld without offering the sibling's conversation", () => {
    const result = respawn(
      { ...claudePane, agentSessionId: "sess-dup" },
      { resumeOnRestart: "never", allowSessionIdResume: false }
    );

    expect(result.restoreRecovery).toEqual({ reason: "resume-deferred" });
    expect(result.sessionLostOnRestore).toBeUndefined();
  });

  it("keeps a hold restore itself decided, with its own reason", () => {
    const result = buildArgsForRespawn(
      {
        id: "pane-a",
        kind: "terminal",
        launchAgentId: "codex",
        cwd: "/repo",
        worktreeId: "/repo",
        location: "grid",
        agentSessionId: "sess-a",
      },
      "terminal",
      "/repo",
      { agents: { codex: {} } },
      false,
      "/tmp",
      undefined,
      { coldLaunch: { cwd: "/repo", awaitingDestination: true }, resumeOnRestart: "never" }
    );

    expect(result.restoreRecovery).toEqual({
      reason: "destination-unavailable",
      sessionId: "sess-a",
      awaitingDestination: true,
    });
  });

  it("keeps a pane the setting held held on the next restart, conversation and all", () => {
    const result = respawn(
      { ...claudePane, restoreRecovery: { reason: "resume-deferred", sessionId: "sess-c" } },
      { resumeOnRestart: "always" }
    );

    expect(result.restoreRecovery).toEqual({ reason: "resume-deferred", sessionId: "sess-c" });
    expect(result.agentSessionId).toBeUndefined();
  });

  it("leaves a plain terminal alone", () => {
    const result = buildArgsForRespawn(
      { id: "t2", kind: "terminal", cwd: "/repo", location: "grid", command: "npm run dev" },
      "terminal",
      "/repo",
      settings,
      false,
      "/tmp",
      undefined,
      { resumeOnRestart: "never" }
    );

    expect(result.restoreRecovery).toBeUndefined();
    expect(result.command).toBe("npm run dev");
  });
});

describe("reconnect builders keep a pane's conversation folder (#12434)", () => {
  it("carries a valid folder and drops a malformed one", () => {
    const backend = { id: "t1", cwd: "/worktrees/task-a", kind: "terminal" as const };
    const withOrigin = {
      id: "t1",
      kind: "terminal" as const,
      cwd: "/worktrees/task-a",
      conversationCwd: "/repo",
    };

    expect(buildArgsForBackendTerminal(backend, withOrigin, "/repo").conversationCwd).toBe("/repo");
    expect(
      buildArgsForReconnectedFallback({ id: "t1", cwd: "/worktrees/task-a" }, withOrigin, "/repo")
        .conversationCwd
    ).toBe("/repo");
    expect(
      buildArgsForBackendTerminal(backend, { ...withOrigin, conversationCwd: 42 }, "/repo")
        .conversationCwd
    ).toBeUndefined();
  });
});

describe("extension state and its version travel together (#12280)", () => {
  // Every restore path must carry the bag AND the version that describes it. A
  // builder that forwards only the bag leaves `addPanel` reading the absent
  // version as "fresh spawn" and stamping whatever the plugin declares TODAY,
  // relabelling a legacy bag as current and skipping the plugin's migration.
  const BAG = { activeTab: "overview" };

  function saved(extra: Partial<SavedTerminalData> = {}): SavedTerminalData {
    return { id: "t1", location: "grid", cwd: "/project", ...extra };
  }

  const builders: ReadonlyArray<{
    name: string;
    build: (s: SavedTerminalData) => AddTerminalArgs;
  }> = [
    {
      name: "buildArgsForNonPtyRecreation",
      build: (s) => buildArgsForNonPtyRecreation(s, "acme.dash.overview", "/project"),
    },
    {
      name: "buildArgsForRespawn",
      build: (s) => buildArgsForRespawn(s, "terminal", "/project", undefined, false, undefined),
    },
    {
      name: "buildArgsForBackendTerminal",
      build: (s) =>
        buildArgsForBackendTerminal(
          { id: "t1", kind: "terminal", title: "Shell", cwd: "/project" },
          s,
          "/project"
        ),
    },
    {
      name: "buildArgsForReconnectedFallback",
      build: (s) => buildArgsForReconnectedFallback({ id: "t1", cwd: "/project" }, s, "/project"),
    },
  ];

  for (const { name, build } of builders) {
    it(`${name} keeps a stamped version with its bag`, () => {
      expect(
        build(saved({ extensionState: BAG, extensionStateVersion: 3 })).extensionStateVersion
      ).toBe(3);
    });

    it(`${name} resolves an unstamped restored bag to explicit legacy v0`, () => {
      // Absent, `addPanel` would read it as a fresh spawn and stamp the version
      // the plugin declares now — the silent relabel this exists to stop.
      expect(build(saved({ extensionState: BAG })).extensionStateVersion).toBe(0);
    });

    it(`${name} leaves the version absent when there is no bag`, () => {
      expect(build(saved()).extensionStateVersion).toBeUndefined();
    });
  }
});

describe("scratchpad restore (#12835)", () => {
  const scratchpad = { content: "- rerun e2e\n", collapsed: true, width: 300 };

  it("carries the notes through every PTY restore builder", () => {
    const saved = { id: "t1", kind: "terminal" as const, cwd: "/p", location: "grid", scratchpad };

    expect(buildArgsForBackendTerminal({ id: "t1", cwd: "/p" }, saved, "/p").scratchpad).toEqual(
      scratchpad
    );
    expect(
      buildArgsForReconnectedFallback({ id: "t1", cwd: "/p", title: "Shell" }, saved, "/p")
        .scratchpad
    ).toEqual(scratchpad);
    // A reconnect that timed out respawns under a fresh id; the notes ride the
    // snapshot, not the id, so they follow the pane anyway.
    expect(
      buildArgsForRespawn(saved, "terminal", "/p", undefined, true, undefined).scratchpad
    ).toEqual(scratchpad);
  });

  it("round-trips through the serializer", () => {
    const panel = {
      id: "t1",
      kind: "terminal",
      title: "Shell",
      cwd: "/p",
      location: "grid",
      scratchpad,
    } as PtyPanelData;
    const saved = { id: "t1", location: "grid", ...serializePtyPanel(panel) };

    expect(
      buildArgsForRespawn(saved, "terminal", "/p", undefined, false, undefined).scratchpad
    ).toEqual(scratchpad);
  });

  it("drops a malformed on-disk value instead of handing it to the pane", () => {
    const result = buildArgsForBackendTerminal(
      { id: "t1", cwd: "/p" },
      { id: "t1", location: "grid", scratchpad: { content: 42 } },
      "/p"
    );
    expect(result.scratchpad).toBeUndefined();
  });
});

describe("parkIfSavedInBackground (#13661)", () => {
  function backendArgs(saved: SavedTerminalData): AddTerminalArgs {
    return buildArgsForBackendTerminal({ id: saved.id, cwd: "/p", title: "T" }, saved, "/p");
  }

  it("re-parks a saved background panel with its recorded restore target", () => {
    const saved: SavedTerminalData = {
      id: "t1",
      location: "background",
      backgroundRestoreLocation: "dock",
    };
    const args = backendArgs(saved);

    parkIfSavedInBackground(args, saved);

    expect(args.location).toBe("background");
    expect(args.backgroundRestoreLocation).toBe("dock");
  });

  it("falls back to a grid restore target when none (or an unknown one) was saved", () => {
    for (const backgroundRestoreLocation of [undefined, "overlay"]) {
      const saved: SavedTerminalData = {
        id: "t1",
        location: "background",
        backgroundRestoreLocation,
      };
      const args = backendArgs(saved);

      parkIfSavedInBackground(args, saved);

      expect(args.location).toBe("background");
      expect(args.backgroundRestoreLocation).toBe("grid");
    }
  });

  it("leaves a panel saved on the grid or dock where the builder placed it", () => {
    for (const location of ["grid", "dock"]) {
      const saved: SavedTerminalData = { id: "t1", location, backgroundRestoreLocation: "dock" };
      const args = backendArgs(saved);

      parkIfSavedInBackground(args, saved);

      expect(args.location).toBe(location);
      expect(args.backgroundRestoreLocation).toBeUndefined();
    }
  });
});

describe("buildArgsForNonPtyRecreation with a parked panel (#13661)", () => {
  it("returns a parked panel to the dock it was parked from", () => {
    const args = buildArgsForNonPtyRecreation(
      { id: "b1", location: "background", backgroundRestoreLocation: "dock" },
      "browser",
      "/p"
    );
    expect(args.location).toBe("dock");
  });

  it("returns a parked panel with no recorded target to the grid", () => {
    const args = buildArgsForNonPtyRecreation(
      { id: "b1", location: "background" },
      "browser",
      "/p"
    );
    expect(args.location).toBe("grid");
  });
});

describe("restore provenance and the plugin hold (#14017)", () => {
  const claudePane = {
    id: "t1",
    kind: "terminal" as const,
    launchAgentId: "claude",
    cwd: "/repo",
    location: "grid" as const,
    title: "Claude",
  };
  const settings = { agents: { claude: {} } };
  const respawn = (
    snapshot: SavedSnapshot,
    options?: Parameters<typeof buildArgsForRespawn>[7]
  ): AddTerminalArgs =>
    buildArgsForRespawn(snapshot, "terminal", "/repo", settings, false, "/tmp", undefined, {
      restoredAt: 5_000,
      ...options,
    });

  it("records a resume with the agent state last observed before the restart", () => {
    const saved = {
      ...claudePane,
      agentSessionId: "sess-c",
      // The display pair can hold a guess the host never confirmed.
      agentState: "working",
      lastStateChange: 4_500,
      lastAgentObservation: { agentState: "idle", at: 4_000 },
    };
    const result = respawn(saved);

    expect(result.command).toBe("claude --resume sess-c");
    expect(result.restoreProvenance).toEqual({
      at: 5_000,
      disposition: "resume",
      lastSeen: { agentState: "idle", at: 4_000 },
    });
    // The pane keeps it as its own until its new process reports something.
    expect(result.lastAgentObservation).toEqual({ agentState: "idle", at: 4_000 });
  });

  it("never reads the saved state pair as seen: it also holds the renderer's guesses", () => {
    // A pane that never had a host report saves its bootstrap `working`.
    const noReport = {
      ...claudePane,
      agentSessionId: "sess-c",
      agentState: "working",
      lastStateChange: 4_000,
    };
    const held = {
      ...claudePane,
      restoreRecovery: { reason: "resume-deferred" },
      agentState: "idle",
      lastStateChange: 4_000,
    };

    expect(respawn(noReport).restoreProvenance).toEqual({ at: 5_000, disposition: "resume" });
    expect(respawn(held).restoreProvenance).toEqual({ at: 5_000, disposition: "held" });
  });

  it("records a resume-latest launch as a resume", () => {
    buildResumeLatestCommandMock.mockReturnValue("claude --continue");

    const result = respawn(claudePane);

    expect(result.command).toBe("claude --continue");
    expect(result.restoreProvenance?.disposition).toBe("resume");
  });

  it("records a launch that lost its conversation as fresh", () => {
    const result = respawn({
      ...claudePane,
      lastAgentObservation: { agentState: "waiting", at: 4_000 },
    });

    expect(result.sessionLostOnRestore).toBe("no-resume-path");
    expect(result.restoreProvenance).toEqual({
      at: 5_000,
      disposition: "fresh",
      lastSeen: { agentState: "waiting", at: 4_000 },
    });
  });

  it("records a hold and keeps what was seen before it", () => {
    const result = respawn(
      {
        ...claudePane,
        agentSessionId: "sess-c",
        lastAgentObservation: { agentState: "idle", at: 4_000 },
      },
      { resumeOnRestart: "never" }
    );

    expect(result.restoreProvenance).toEqual({
      at: 5_000,
      disposition: "held",
      lastSeen: { agentState: "idle", at: 4_000 },
    });
  });

  it("carries the last state seen through a second restart that holds the pane again", () => {
    const firstRestart = respawn(
      {
        ...claudePane,
        agentSessionId: "sess-c",
        lastAgentObservation: { agentState: "idle", at: 4_000 },
      },
      { resumeOnRestart: "never" }
    );
    // What the held pane saves: no live state, but the pane's observation.
    const saved = serializePtyPanel({
      ...claudePane,
      ...firstRestart,
      cols: 80,
      rows: 24,
    } as PtyPanelData);
    expect(saved).not.toHaveProperty("agentState");
    expect(saved.lastAgentObservation).toEqual({ agentState: "idle", at: 4_000 });

    const secondRestart = buildArgsForRespawn(
      { ...claudePane, ...saved } as SavedSnapshot,
      "terminal",
      "/repo",
      settings,
      false,
      "/tmp",
      undefined,
      { restoredAt: 9_000, resumeOnRestart: "never" }
    );

    expect(secondRestart.restoreProvenance).toEqual({
      at: 9_000,
      disposition: "held",
      lastSeen: { agentState: "idle", at: 4_000 },
    });
  });

  it("keeps what was seen at the stop only while the pane stays held", () => {
    const stopped = {
      ...claudePane,
      agentSessionId: "sess-c",
      lastAgentObservation: { agentState: "waiting", at: 4_500 },
      stopObservation: { agentState: "working", at: 4_000 },
    };
    // A launched pane will be stopped again by whatever ends it.
    expect(respawn(stopped).stopObservation).toBeUndefined();

    const held = respawn(stopped, { resumeOnRestart: "never" });
    expect(held.stopObservation).toEqual({ agentState: "working", at: 4_000 });
    const saved = serializePtyPanel({
      ...claudePane,
      ...held,
      cols: 80,
      rows: 24,
    } as PtyPanelData);
    expect(saved.stopObservation).toEqual({ agentState: "working", at: 4_000 });
    // Once it runs, the next stop is Main's to record.
    const started = serializePtyPanel({
      ...claudePane,
      ...held,
      restoreRecovery: undefined,
      cols: 80,
      rows: 24,
    } as PtyPanelData);
    expect(started).not.toHaveProperty("stopObservation");

    expect(
      respawn(
        { ...stopped, stopObservation: { agentState: "directing", at: 4_000 } },
        { resumeOnRestart: "never" }
      ).stopObservation
    ).toBeUndefined();
  });

  it("reports what was seen at the stop, for a pane no view ever showed (#18314)", () => {
    // A worker launched with no view open: no host report reached a renderer,
    // only the quit's own reading of it, mid-turn.
    const killedMidTurn = respawn({
      ...claudePane,
      agentSessionId: "sess-c",
      stopObservation: { agentState: "working", at: 4_000 },
    });
    expect(killedMidTurn.restoreProvenance).toEqual({
      at: 5_000,
      disposition: "resume",
      lastSeen: { agentState: "working", at: 4_000 },
    });
    // The pane's own observation stays the host's report, which it never had.
    expect(killedMidTurn.lastAgentObservation).toBeUndefined();

    // The stop is the later word on a pane that reported before it.
    const finished = respawn({
      ...claudePane,
      agentSessionId: "sess-c",
      lastAgentObservation: { agentState: "working", at: 3_000 },
      stopObservation: { agentState: "idle", at: 4_000 },
    });
    expect(finished.restoreProvenance?.lastSeen).toEqual({ agentState: "idle", at: 4_000 });
    expect(finished.lastAgentObservation).toEqual({ agentState: "working", at: 3_000 });
  });

  it("takes the newer observation once a resumed pane has run again", () => {
    const result = respawn(
      {
        ...claudePane,
        agentSessionId: "sess-c",
        lastAgentObservation: { agentState: "working", at: 8_000 },
        restoreProvenance: {
          at: 5_000,
          disposition: "resume",
          lastSeen: { agentState: "idle", at: 4_000 },
        },
      },
      { restoredAt: 9_000 }
    );

    expect(result.restoreProvenance).toEqual({
      at: 9_000,
      disposition: "resume",
      lastSeen: { agentState: "working", at: 8_000 },
    });
  });

  it("never reports a renderer-only or unknown state as seen", () => {
    for (const agentState of ["directing", "bogus"]) {
      const result = respawn({ ...claudePane, lastAgentObservation: { agentState, at: 4_000 } });
      expect(result.restoreProvenance).not.toHaveProperty("lastSeen");
      expect(result.lastAgentObservation).toBeUndefined();
    }
  });

  it("records a plain shell as fresh with nothing seen", () => {
    const result = buildArgsForRespawn(
      { id: "t2", kind: "terminal", cwd: "/repo", location: "grid", command: "npm run dev" },
      "terminal",
      "/repo",
      settings,
      false,
      "/tmp",
      undefined,
      { restoredAt: 5_000 }
    );

    expect(result.restoreProvenance).toEqual({ at: 5_000, disposition: "fresh" });
  });

  it("holds a pane its plugin asked to hold, even under always", () => {
    const result = respawn(
      {
        ...claudePane,
        agentSessionId: "sess-c",
        launchedByPluginId: "acme.orchestrator",
        holdOnRestart: true,
      },
      { resumeOnRestart: "always" }
    );

    expect(result.restoreRecovery).toEqual({ reason: "held-by-plugin", sessionId: "sess-c" });
    expect(result.command).not.toContain("--resume");
    expect(result.agentSessionId).toBeUndefined();
    expect(result.restoreProvenance?.disposition).toBe("held");
    expect(result.launchedByPluginId).toBe("acme.orchestrator");
    expect(result.holdOnRestart).toBe(true);
  });

  it("keeps a pane an unclean end cut short held, with what was observed (#14382)", () => {
    const hostEnd = { cause: "watchdog-deadlock", at: 4_000, missedBeats: 3 };
    const result = respawn(
      {
        ...claudePane,
        agentSessionId: "sess-c",
        restoreRecovery: { reason: "host-ended-uncleanly", sessionId: "sess-c", hostEnd },
      },
      { resumeOnRestart: "always" }
    );

    expect(result.restoreRecovery).toEqual({
      reason: "host-ended-uncleanly",
      sessionId: "sess-c",
      hostEnd,
    });
    expect(result.command).not.toContain("--resume");
    expect(result.agentSessionId).toBeUndefined();
    expect(result.restoreProvenance?.disposition).toBe("held");
  });

  it("names the plugin's hold over the setting's", () => {
    const result = respawn(
      {
        ...claudePane,
        agentSessionId: "sess-c",
        launchedByPluginId: "acme.orchestrator",
        holdOnRestart: true,
      },
      { resumeOnRestart: "never" }
    );

    expect(result.restoreRecovery?.reason).toBe("held-by-plugin");
  });

  // An Assistant's worker, or one launched holding (#18178): no plugin set the
  // hold, so none is named, and it holds under "always" all the same.
  it.each(["always", "never"] as const)(
    "holds a pane no plugin launched under %s, without naming a plugin",
    (resumeOnRestart) => {
      const result = respawn(
        { ...claudePane, agentSessionId: "sess-c", holdOnRestart: true },
        { resumeOnRestart }
      );

      expect(result.restoreRecovery).toEqual({ reason: "held-on-restart", sessionId: "sess-c" });
      expect(result.command).not.toContain("--resume");
      expect(result.agentSessionId).toBeUndefined();
      expect(result.restoreProvenance?.disposition).toBe("held");
      expect(result.launchedByPluginId).toBeUndefined();
      expect(result.holdOnRestart).toBe(true);
    }
  );

  it("ignores a malformed plugin hold or owner", () => {
    const result = respawn({
      ...claudePane,
      agentSessionId: "sess-c",
      launchedByPluginId: 42,
      holdOnRestart: "yes",
    });

    expect(result.restoreRecovery).toBeUndefined();
    expect(result.launchedByPluginId).toBeUndefined();
    expect(result.holdOnRestart).toBeUndefined();
  });

  it("drops held provenance for a PTY that is running, and takes the host's observation", () => {
    const saved = {
      id: "t1",
      kind: "terminal" as const,
      cwd: "/repo",
      restoreProvenance: { at: 5_000, disposition: "held" as const },
      lastAgentObservation: { agentState: "idle" as const, at: 4_000 },
    };
    const backend = {
      id: "t1",
      cwd: "/repo",
      kind: "terminal" as const,
      agentState: "working" as const,
      lastStateChange: 6_000,
    };

    for (const args of [
      buildArgsForBackendTerminal(backend, saved, "/repo"),
      buildArgsForReconnectedFallback(backend, saved, "/repo"),
    ]) {
      expect(args.restoreProvenance).toBeUndefined();
      expect(args.lastAgentObservation).toEqual({ agentState: "working", at: 6_000 });
    }
    // A record with no state of its own keeps what was saved.
    expect(
      buildArgsForBackendTerminal({ id: "t1", cwd: "/repo" }, saved, "/repo").lastAgentObservation
    ).toEqual({ agentState: "idle", at: 4_000 });
  });

  it("keeps a surviving PTY's provenance as it was rather than restamping it", () => {
    const provenance = {
      at: 5_000,
      disposition: "resume" as const,
      lastSeen: { agentState: "idle" as const, at: 4_000 },
    };
    const saved = {
      id: "t1",
      kind: "terminal" as const,
      cwd: "/repo",
      restoreProvenance: provenance,
      launchedByPluginId: "acme.orchestrator",
      holdOnRestart: true,
    };
    const backend = { id: "t1", cwd: "/repo", kind: "terminal" as const };

    for (const args of [
      buildArgsForBackendTerminal(backend, saved, "/repo"),
      buildArgsForReconnectedFallback(backend, saved, "/repo"),
    ]) {
      expect(args.restoreProvenance).toEqual(provenance);
      expect(args.launchedByPluginId).toBe("acme.orchestrator");
      expect(args.holdOnRestart).toBe(true);
    }
    expect(buildArgsForBackendTerminal(backend, { id: "t1" }, "/repo").restoreProvenance).toBe(
      undefined
    );
  });
});

describe("first prompt restore (#14592)", () => {
  const firstPrompt = { text: "Fix the flaky test\nthen push", via: "launch" as const, at: 1_000 };
  const claudePane = {
    id: "t1",
    kind: "terminal" as const,
    launchAgentId: "claude",
    cwd: "/repo",
    location: "grid" as const,
    title: "Claude",
    firstPrompt,
  };
  const settings = { agents: { claude: {} } };
  const respawn = (snapshot: SavedSnapshot): AddTerminalArgs =>
    buildArgsForRespawn(snapshot, "terminal", "/repo", settings, false, "/tmp", undefined, {
      restoredAt: 5_000,
    });

  it("keeps the record for a pane whose process outlived the view", () => {
    const backend = { id: "t1", cwd: "/repo", kind: "terminal" as const };
    expect(buildArgsForBackendTerminal(backend, claudePane, "/repo").firstPrompt).toEqual(
      firstPrompt
    );
    expect(buildArgsForReconnectedFallback(backend, claudePane, "/repo").firstPrompt).toEqual(
      firstPrompt
    );
  });

  it("keeps the record when the respawn resumes the run's conversation", () => {
    const result = respawn({ ...claudePane, agentSessionId: "sess-c" });
    expect(result.restoreProvenance?.disposition).toBe("resume");
    expect(result.firstPrompt).toEqual(firstPrompt);
  });

  it("keeps the record for a pane held for recovery", () => {
    const result = respawn({ ...claudePane, restoreRecovery: { reason: "resume-deferred" } });
    expect(result.restoreProvenance?.disposition).toBe("held");
    expect(result.firstPrompt).toEqual(firstPrompt);
  });

  it("drops the record when the respawn starts a new conversation", () => {
    const result = respawn(claudePane);
    expect(result.restoreProvenance?.disposition).toBe("fresh");
    expect(result.firstPrompt).toBeUndefined();
  });

  it("keeps the record when the respawn runs the saved launch command again", () => {
    // No settings to rebuild from and no resume path: the saved command, prompt
    // included, is what launches.
    const saved = { ...claudePane, command: "claude 'Fix the flaky test then push'" };
    const result = buildArgsForRespawn(saved, "terminal", "/repo", undefined, false, "/tmp");
    expect(result.command).toBe(saved.command);
    expect(result.firstPrompt).toEqual(firstPrompt);
  });

  it("never keeps a sent prompt, or one with no saved command, for a run that starts over", () => {
    const sent = { ...firstPrompt, via: "send" as const };
    const replayed = buildArgsForRespawn(
      { ...claudePane, command: "claude", firstPrompt: sent },
      "terminal",
      "/repo",
      undefined,
      false,
      "/tmp"
    );
    expect(replayed.command).toBe("claude");
    expect(replayed.firstPrompt).toBeUndefined();

    const shell = buildArgsForRespawn(
      { id: "s1", kind: "terminal" as const, cwd: "/repo", location: "grid", firstPrompt },
      "terminal",
      "/repo",
      undefined,
      false,
      "/tmp"
    );
    expect(shell.command).toBeUndefined();
    expect(shell.firstPrompt).toBeUndefined();
  });

  describe("an untrusted on-disk record", () => {
    const backend = { id: "t1", cwd: "/repo", kind: "terminal" as const };
    const builders: Array<[string, (saved: SavedSnapshot) => AddTerminalArgs]> = [
      ["a live PTY", (saved) => buildArgsForBackendTerminal(backend, saved, "/repo")],
      ["a reconnect fallback", (saved) => buildArgsForReconnectedFallback(backend, saved, "/repo")],
      ["a resumed respawn", (saved) => respawn({ ...saved, agentSessionId: "sess-c" })],
      [
        "a held respawn",
        (saved) => respawn({ ...saved, restoreRecovery: { reason: "resume-deferred" } }),
      ],
    ];

    it.each(builders)("is dropped when malformed, for %s", (_label, build) => {
      expect(
        build({ ...claudePane, firstPrompt: { text: 42, via: "launch", at: 1 } }).firstPrompt
      ).toBeUndefined();
    });

    it.each(builders)("is cut to the cap when oversized, for %s", (_label, build) => {
      const restored = build({
        ...claudePane,
        firstPrompt: { text: "y".repeat(9_000), via: "launch", at: 1 },
      }).firstPrompt;
      expect(restored?.text.length).toBe(8_000);
      expect(restored?.truncated).toBe(true);
    });
  });
});

describe("update-installed observation on restore (#17905)", () => {
  const observed = { observedAt: 1_700_000_000_000, namesRestart: true };

  // A view attached after the footer appeared learns of it from the host's
  // record alone: nothing replays the event it missed.
  it("carries the host's observation through every restore path", () => {
    const record = { id: "t1", cwd: "/p", kind: "terminal" as const, title: "Claude" };
    expect(
      buildArgsForBackendTerminal(
        { ...record, updateInstalled: observed },
        { id: "t1", location: "grid" },
        "/p"
      ).updateInstalled
    ).toEqual(observed);
    expect(
      buildArgsForReconnectedFallback(
        { ...record, updateInstalled: observed },
        { id: "t1", location: "grid" },
        "/p"
      ).updateInstalled
    ).toEqual(observed);
    expect(
      buildArgsForOrphanedTerminal({ ...record, updateInstalled: observed }, "/p").updateInstalled
    ).toEqual(observed);
  });

  it("restores none where the host has none", () => {
    const result = buildArgsForBackendTerminal(
      { id: "t1", cwd: "/p", kind: "terminal", title: "Claude" },
      { id: "t1", location: "grid" },
      "/p"
    );
    expect(result.updateInstalled).toBeUndefined();
  });

  it("is never persisted with the pane", () => {
    const snapshot = serializePtyPanel({
      id: "t1",
      kind: "terminal",
      title: "Claude",
      cwd: "/p",
      cols: 80,
      rows: 24,
      location: "grid",
      launchAgentId: "claude",
      updateInstalled: observed,
    } as PtyPanelData);
    expect(JSON.stringify(snapshot)).not.toContain("updateInstalled");
  });
});
