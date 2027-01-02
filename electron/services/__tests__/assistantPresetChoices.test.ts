import { beforeEach, describe, expect, it, vi } from "vitest";

const fakeStore = vi.hoisted(() => {
  let helpAssistant: Record<string, unknown> = {};
  return {
    reset: (initial: Record<string, unknown>) => (helpAssistant = structuredClone(initial)),
    dump: () => helpAssistant,
    get: () => structuredClone(helpAssistant),
    set: (key: string, value: unknown) => {
      helpAssistant[key.split(".")[1]!] = structuredClone(value);
    },
  };
});
vi.mock("../../store.js", () => ({ store: fakeStore }));

import {
  PROJECT_PRESET_CHOICES_MAX,
  readAssistantPresetChoices,
  writeAssistantPresetChoice,
} from "../assistantPresetChoices.js";
import { resolveAssistantPresetChoice } from "../../../shared/utils/assistantPreset.js";
import type { AssistantPresetScope } from "../../../shared/types/assistantPreset.js";

const P1: AssistantPresetScope = { kind: "project", projectId: "p1" };
const preset = (presetId: string) => ({ kind: "preset", presetId }) as const;
const choose = (scope: AssistantPresetScope, choice: unknown, agentId = "claude") =>
  writeAssistantPresetChoice({ scope, agentId, choice });
const runs = (scope: AssistantPresetScope, agentId = "claude") =>
  resolveAssistantPresetChoice(readAssistantPresetChoices(), scope, agentId);

describe("assistant preset choices (#18600)", () => {
  beforeEach(() => fakeStore.reset({ docSearch: true }));

  it("follows the agent's default until something is chosen", () => {
    expect(runs(P1)).toBeUndefined();
    expect(runs({ kind: "global" })).toBeUndefined();
  });

  it("lets a project and the global assistant each override the app-wide choice", () => {
    choose({ kind: "app" }, preset("sub"));
    choose(P1, preset("zai"));
    choose({ kind: "global" }, { kind: "none" });

    expect(runs(P1)).toBe("zai");
    expect(runs({ kind: "project", projectId: "p2" })).toBe("sub");
    // No preset is a choice of its own, never a fall through to the app-wide one.
    expect(runs({ kind: "global" })).toBeNull();
    expect(runs(P1, "codex")).toBeUndefined();
    expect(fakeStore.dump()).toMatchObject({ docSearch: true });
  });

  it("goes back to inheriting, and forgets a project with nothing chosen", () => {
    choose({ kind: "app" }, preset("sub"));
    choose(P1, preset("zai"));
    const after = choose(P1, { kind: "inherit" });

    expect(after.projects).toEqual({});
    expect(runs(P1)).toBe("sub");
  });

  it("keeps another agent's choice in the same scope", () => {
    choose(P1, preset("zai"));
    choose(P1, preset("work"), "codex");
    choose(P1, { kind: "none" });

    expect(runs(P1)).toBeNull();
    expect(runs(P1, "codex")).toBe("work");
  });

  it("forgets the oldest project past the limit", () => {
    fakeStore.reset({
      presets: {
        projects: Object.fromEntries(
          Array.from({ length: PROJECT_PRESET_CHOICES_MAX }, (_, i) => [
            `old-${i}`,
            { claude: "x" },
          ])
        ),
      },
    });
    const { projects } = choose(P1, preset("zai"));

    expect(Object.keys(projects)).toHaveLength(PROJECT_PRESET_CHOICES_MAX);
    expect(projects).not.toHaveProperty("old-0");
    expect(projects.p1).toEqual({ claude: "zai" });
  });

  it("drops stored entries it can't use", () => {
    fakeStore.reset({
      presets: { app: { claude: 7, codex: "work" }, global: [], projects: "x" },
    });

    expect(readAssistantPresetChoices()).toEqual({
      app: { codex: "work" },
      global: {},
      projects: {},
    });
  });

  it.each([
    [
      {
        scope: { kind: "elsewhere" },
        agentId: "claude",
        choice: { kind: "none" },
      },
    ],
    [
      {
        scope: { kind: "project", projectId: "" },
        agentId: "claude",
        choice: { kind: "none" },
      },
    ],
    [
      {
        scope: { kind: "app" },
        agentId: "__proto__",
        choice: { kind: "none" },
      },
    ],
    [
      {
        scope: { kind: "app" },
        agentId: "claude",
        choice: { kind: "preset", presetId: "" },
      },
    ],
    [null],
  ])("refuses a malformed request, writing nothing: %j", (request) => {
    expect(() => writeAssistantPresetChoice(request)).toThrow();
    expect(fakeStore.dump()).not.toHaveProperty("presets");
  });
});
