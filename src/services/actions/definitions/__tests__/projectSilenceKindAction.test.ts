// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const saveSettingsMock = vi.hoisted(() => vi.fn());
const notifyMock = vi.hoisted(() =>
  vi.fn<(payload: { action?: { onClick: () => Promise<void> } }) => string>(() => "id")
);

vi.mock("@/clients", () => ({
  projectClient: { getSettings: vi.fn(async () => ({})), saveSettings: saveSettingsMock },
}));
vi.mock("@/store/projectStore", () => ({ useProjectStore: { getState: () => ({}) } }));
vi.mock("@shared/utils/projectMru", () => ({ getMruProjects: () => [] }));
vi.mock("@/lib/notify", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/notify")>()),
  notify: notifyMock,
}));

import type { ActionCallbacks, ActionRegistry } from "../../actionTypes";
import { registerProjectActions } from "../projectActions";

function silenceAction() {
  const actions: ActionRegistry = new Map();
  registerProjectActions(actions, {
    onOpenProjectSwitcherPalette: vi.fn(),
  } as unknown as ActionCallbacks);
  return actions.get("project.silenceNotificationKind")!();
}

describe("project.silenceNotificationKind for memory notices (#18584)", () => {
  let settings: Record<string, unknown>;

  beforeEach(() => {
    vi.clearAllMocks();
    settings = { waitingEnabled: true, systemMemoryEnabled: true };
    vi.stubGlobal("window", {
      electron: {
        notification: {
          getSettings: async () => ({ ...settings }),
          setSettings: async (patch: Record<string, unknown>) =>
            void Object.assign(settings, patch),
        },
      },
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(window, "electron");
  });

  it("silences them app-wide even from a project, touches nothing else, and undoes it", async () => {
    const action = silenceAction();
    const args = action.argsSchema!.parse({ kind: "systemMemory", projectId: "p1" });

    await action.run(args, {});
    expect(settings).toEqual({ waitingEnabled: true, systemMemoryEnabled: false });
    expect(saveSettingsMock).not.toHaveBeenCalled();

    await notifyMock.mock.calls[0]![0].action!.onClick();
    expect(settings).toEqual({ waitingEnabled: true, systemMemoryEnabled: true });
  });
});
