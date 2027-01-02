// @vitest-environment jsdom
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantPresetChoices } from "@shared/types/assistantPreset";

vi.mock("@/utils/logger", () => ({ logError: vi.fn(), logWarn: vi.fn() }));
vi.mock("../../SettingsSelect", () => ({
  SettingsSelect: (props: {
    label: string;
    value: string;
    options: { value: string; label: string }[];
    onValueChange: (value: string) => void;
    onReset: () => void;
    isModified: boolean;
    error?: string;
  }): ReactNode => (
    <div>
      <select
        aria-label={props.label}
        value={props.value}
        onChange={(event) => props.onValueChange(event.target.value)}
      >
        {props.options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      {props.isModified && (
        <button type="button" aria-label={`Reset ${props.label}`} onClick={props.onReset} />
      )}
      {props.error && <p>{props.error}</p>}
    </div>
  ),
}));

import { AssistantPresetSection } from "../AssistantPresetSection";
import { useAgentSettingsStore } from "@/store/agentSettingsStore";
import { useCcrPresetsStore } from "@/store/ccrPresetsStore";
import { useProjectPresetsStore } from "@/store/projectPresetsStore";
import { useProjectStore } from "@/store/projectStore";

const NONE: AssistantPresetChoices = { app: {}, global: {}, projects: {} };
const getPresetChoices = vi.fn(async () => NONE);
const setPresetChoice = vi.fn(async (_request: unknown) => NONE);

beforeEach(() => {
  getPresetChoices.mockReset().mockResolvedValue(NONE);
  setPresetChoice.mockReset().mockResolvedValue(NONE);
  useProjectStore.setState({ currentProject: { id: "p1" } } as never);
  useCcrPresetsStore.setState({
    isInitialized: true,
    ccrPresetsByAgent: {},
  } as never);
  useProjectPresetsStore.setState({
    hydratedProjectId: "p1",
    presetsByAgent: { claude: [{ id: "team", name: "Team" }] },
  });
  useAgentSettingsStore.setState({
    settings: {
      agents: {
        claude: {
          presetId: "zai",
          customPresets: [{ id: "zai", name: "Z.ai" }],
        },
      },
    },
  } as never);
  Object.defineProperty(window, "electron", {
    value: { helpAssistant: { getPresetChoices, setPresetChoice } },
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  Reflect.deleteProperty(window, "electron");
});

const optionsOf = (element: HTMLElement) =>
  [...element.querySelectorAll("option")].map((option) => option.textContent);

describe("AssistantPresetSection (#18600)", () => {
  it("names the default each assistant follows, and keeps project presets to the project", async () => {
    const { findByLabelText, getByLabelText } = render(<AssistantPresetSection agentId="claude" />);
    const app = await findByLabelText("All assistants");

    expect(optionsOf(app)[0]).toMatch(/default: Z\.ai$/);
    expect(optionsOf(getByLabelText("This project's assistant"))).toContain("Team");
    expect(optionsOf(app)).not.toContain("Team");
    expect(optionsOf(getByLabelText("Global assistant"))).not.toContain("Team");
  });

  it("saves a pick for its own scope and shows what the host stored", async () => {
    setPresetChoice.mockResolvedValue({
      ...NONE,
      projects: { p1: { claude: null } },
    });
    const { findByLabelText, getByLabelText } = render(<AssistantPresetSection agentId="claude" />);
    const project = (await findByLabelText("This project's assistant")) as HTMLSelectElement;
    await act(async () => {
      fireEvent.change(project, { target: { value: "none" } });
    });

    expect(setPresetChoice).toHaveBeenCalledWith({
      scope: { kind: "project", projectId: "p1" },
      agentId: "claude",
      choice: { kind: "none" },
    });
    expect(project.value).toBe("none");

    await act(async () => {
      fireEvent.click(getByLabelText("Reset This project's assistant"));
    });
    expect(setPresetChoice.mock.lastCall?.[0]).toMatchObject({
      choice: { kind: "inherit" },
    });
  });

  it("says a chosen preset is gone once every source has been read", async () => {
    getPresetChoices.mockResolvedValue({ ...NONE, global: { claude: "old" } });
    useCcrPresetsStore.setState({ isInitialized: false } as never);
    const { findByLabelText, container } = render(<AssistantPresetSection agentId="claude" />);
    expect(((await findByLabelText("Global assistant")) as HTMLSelectElement).value).toBe(
      "preset:old"
    );
    expect(container.textContent).not.toContain("no longer available");

    act(() => useCcrPresetsStore.setState({ isInitialized: true } as never));
    expect(container.textContent).toContain("no longer available");
  });

  it("shows nothing for an agent with no presets", async () => {
    useAgentSettingsStore.setState({ settings: { agents: {} } } as never);
    useProjectPresetsStore.setState({ presetsByAgent: {} });
    const { container } = render(<AssistantPresetSection agentId="codex" />);
    await waitFor(() => expect(getPresetChoices).toHaveBeenCalled());
    await act(async () => {});
    expect(container.textContent).toBe("");
  });

  it("rereads the choices when the window is back, and keeps them if that fails", async () => {
    const { findByLabelText, container } = render(<AssistantPresetSection agentId="claude" />);
    const app = (await findByLabelText("All assistants")) as HTMLSelectElement;
    getPresetChoices.mockResolvedValue({ ...NONE, app: { claude: "zai" } });
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(app.value).toBe("preset:zai");

    getPresetChoices.mockRejectedValue(new Error("host went away"));
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(app.value).toBe("preset:zai");
    expect(container.textContent).not.toContain("Retry");
  });

  it("never lets an earlier read replace what a later save answered", async () => {
    const { findByLabelText } = render(<AssistantPresetSection agentId="claude" />);
    const app = (await findByLabelText("All assistants")) as HTMLSelectElement;
    let finishRead: (choices: AssistantPresetChoices) => void = () => {};
    getPresetChoices.mockReturnValue(new Promise((resolve) => (finishRead = resolve)));
    setPresetChoice.mockResolvedValue({ ...NONE, app: { claude: "zai" } });
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      fireEvent.change(app, { target: { value: "preset:zai" } });
    });
    await act(async () => finishRead(NONE));
    expect(app.value).toBe("preset:zai");
  });

  it("lists no presets left over from the project shown before", async () => {
    useProjectPresetsStore.setState({ hydratedProjectId: "p0" });
    const { findByLabelText } = render(<AssistantPresetSection agentId="claude" />);
    expect(optionsOf(await findByLabelText("This project's assistant"))).not.toContain("Team");
  });
});
