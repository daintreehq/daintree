// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, fireEvent } from "@testing-library/react";
import { PresetSelector } from "../PresetSelector";
import type { AgentPreset } from "@/config/agents";

vi.mock("lucide-react", () => ({
  ChevronDown: () => <span data-testid="chevron-icon" />,
  Check: () => <span data-testid="check-icon" />,
}));

// Render Popover children inline for test visibility — we're asserting on the
// listbox markup, not on portal/focus-trap mechanics.
vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

const mkPreset = (id: string, name: string, color?: string): AgentPreset =>
  ({
    id,
    name,
    color,
  }) as AgentPreset;

describe("PresetSelector", () => {
  let onChange: ReturnType<typeof vi.fn<(presetId: string | undefined) => void>>;

  beforeEach(() => {
    onChange = vi.fn<(presetId: string | undefined) => void>();
  });

  it("trigger label shows the agent-default copy when no preset selected", () => {
    const { getByTestId } = render(
      <PresetSelector
        selectedPresetId={undefined}
        allPresets={[]}
        ccrPresets={[]}
        customPresets={[]}
        onChange={onChange}
        agentColor="#888"
      />
    );
    expect(getByTestId("preset-selector-trigger").textContent).toContain("Default");
  });

  it("trigger shows the stripped CCR name (without 'CCR:' prefix) when a CCR preset is selected", () => {
    const ccr = mkPreset("ccr-opus", "CCR: Opus");
    const { getByTestId } = render(
      <PresetSelector
        selectedPresetId="ccr-opus"
        allPresets={[ccr]}
        ccrPresets={[ccr]}
        customPresets={[]}
        onChange={onChange}
        agentColor="#888"
      />
    );
    const label = getByTestId("preset-selector-trigger").textContent ?? "";
    expect(label).toContain("Opus");
    expect(label).not.toContain("CCR:"); // prefix is stripped in the visible label
  });

  it("renders a group label for each non-empty category (Settings is explicit-management context)", () => {
    const ccr = mkPreset("ccr-a", "CCR: A");
    const custom = mkPreset("user-b", "B");
    const { queryByTestId, rerender } = render(
      <PresetSelector
        selectedPresetId={undefined}
        allPresets={[ccr]}
        ccrPresets={[ccr]}
        customPresets={[]}
        onChange={onChange}
        agentColor="#888"
      />
    );
    // Only CCR group present → show CCR label but no Custom label.
    expect(queryByTestId("preset-group-ccr-routes")).toBeTruthy();
    expect(queryByTestId("preset-group-custom")).toBeNull();

    rerender(
      <PresetSelector
        selectedPresetId={undefined}
        allPresets={[ccr, custom]}
        ccrPresets={[ccr]}
        customPresets={[custom]}
        onChange={onChange}
        agentColor="#888"
      />
    );
    expect(queryByTestId("preset-group-ccr-routes")).toBeTruthy();
    expect(queryByTestId("preset-group-custom")).toBeTruthy();
  });

  it("credits a plugin's presets in a group of their own and picks the one clicked (#18545)", () => {
    const shipped = [mkPreset("fast", "Fast"), mkPreset("deep", "Deep")];
    const custom = mkPreset("user-b", "B");
    const team = mkPreset("team", "Team");
    const { container, getByTestId } = render(
      <PresetSelector
        selectedPresetId="deep"
        allPresets={[custom, team, ...shipped]}
        ccrPresets={[]}
        projectPresets={[team]}
        shippedPresets={{
          presets: shipped,
          label: "From Acme",
          pluginName: "Acme",
        }}
        customPresets={[custom]}
        onChange={onChange}
        agentColor="#888"
      />
    );
    expect(getByTestId("preset-selector-trigger").textContent).toContain("Deep");
    expect(getByTestId("preset-group-shipped").textContent).toBe("From Acme");
    const rows = [...container.querySelectorAll('[role="option"]')].map((el) => el.textContent);
    expect(rows).toEqual([
      expect.stringContaining("Default"),
      expect.stringContaining("Team"),
      expect.stringContaining("Fast"),
      expect.stringContaining("Deep"),
      expect.stringContaining("B"),
    ]);
    fireEvent.click(getByTestId("preset-option-shipped-fast"));
    expect(onChange).toHaveBeenCalledWith("fast");

    const listbox = container.querySelector('[role="listbox"]')!;
    for (const key of ["Home", "ArrowDown", "ArrowDown", "ArrowDown", "Enter"]) {
      fireEvent.keyDown(listbox, { key });
    }
    expect(onChange).toHaveBeenLastCalledWith("deep");
  });

  it("selecting a custom preset invokes onChange with its id", () => {
    const custom = mkPreset("user-x", "X", "#123456");
    const { getByTestId } = render(
      <PresetSelector
        selectedPresetId={undefined}
        allPresets={[custom]}
        ccrPresets={[]}
        customPresets={[custom]}
        onChange={onChange}
        agentColor="#888"
      />
    );
    fireEvent.click(getByTestId("preset-option-user-x"));
    expect(onChange).toHaveBeenCalledWith("user-x");
  });

  it("selecting Default invokes onChange with undefined", () => {
    const custom = mkPreset("user-x", "X");
    const { getByTestId } = render(
      <PresetSelector
        selectedPresetId="user-x"
        allPresets={[custom]}
        ccrPresets={[]}
        customPresets={[custom]}
        onChange={onChange}
        agentColor="#888"
      />
    );
    fireEvent.click(getByTestId("preset-option-default"));
    expect(onChange).toHaveBeenCalledWith(undefined);
  });

  it("options announce aria-selected on the currently selected preset", () => {
    const custom = mkPreset("user-x", "X");
    const { getByTestId } = render(
      <PresetSelector
        selectedPresetId="user-x"
        allPresets={[custom]}
        ccrPresets={[]}
        customPresets={[custom]}
        onChange={onChange}
        agentColor="#888"
      />
    );
    expect(getByTestId("preset-option-user-x").getAttribute("aria-selected")).toBe("true");
    expect(getByTestId("preset-option-default").getAttribute("aria-selected")).toBe("false");
  });

  it("shows a saved preset that hasn't loaded as loading, not as Default (#15025)", () => {
    const custom = mkPreset("user-x", "X");
    const props = {
      selectedPresetId: "team-opus",
      allPresets: [custom],
      ccrPresets: [],
      customPresets: [custom],
      onChange,
      agentColor: "#888",
    };
    const { getByTestId, queryAllByTestId, rerender } = render(
      <PresetSelector {...props} selectionLoading />
    );

    expect(getByTestId("preset-selector-trigger").textContent).toContain("Loading saved preset…");
    expect(getByTestId("preset-option-default").getAttribute("aria-current")).toBeNull();
    expect(queryAllByTestId("check-icon")).toHaveLength(0);

    // Still a picker meanwhile: Default and the presets on hand can be chosen.
    fireEvent.click(getByTestId("preset-option-default"));
    expect(onChange).toHaveBeenLastCalledWith(undefined);
    fireEvent.click(getByTestId("preset-option-user-x"));
    expect(onChange).toHaveBeenLastCalledWith("user-x");

    // Once its presets have loaded without it, it's an ordinary stale id again.
    rerender(<PresetSelector {...props} />);
    expect(getByTestId("preset-selector-trigger").textContent).toContain("Default");
  });

  it("renders 'Project shared' group and badge when project presets are present", () => {
    const project = mkPreset("team-opus", "Team Opus");
    const { getByTestId, queryByTestId } = render(
      <PresetSelector
        selectedPresetId="team-opus"
        allPresets={[project]}
        ccrPresets={[]}
        projectPresets={[project]}
        customPresets={[]}
        onChange={onChange}
        agentColor="#888"
      />
    );
    expect(queryByTestId("preset-group-project-shared")).toBeTruthy();
    // The source is named once, by the chip on the row that owns the picker, so the
    // trigger carries only the preset's own name.
    expect(getByTestId("preset-selector-trigger").textContent).toContain("Team Opus");
    expect(getByTestId("preset-option-project-team-opus")).toBeTruthy();
  });

  it("project preset with a ccr- prefixed id still renders as Project, not CCR", () => {
    // Regression guard: without a membership-first source classification,
    // a project preset authored with id `ccr-team` would get stolen by the
    // CCR badge/group path and appear under "CCR routes".
    const project = mkPreset("ccr-team", "Team Route");
    const { getByTestId, queryByTestId } = render(
      <PresetSelector
        selectedPresetId="ccr-team"
        allPresets={[project]}
        ccrPresets={[]}
        projectPresets={[project]}
        customPresets={[]}
        onChange={onChange}
        agentColor="#888"
      />
    );
    expect(queryByTestId("preset-group-project-shared")).toBeTruthy();
    expect(queryByTestId("preset-group-ccr-routes")).toBeNull();
    // The selection resolves to the project entry, not a CCR one.
    expect(getByTestId("preset-option-project-ccr-team").getAttribute("aria-selected")).toBe(
      "true"
    );
  });

  it("project group is absent when projectPresets is empty", () => {
    const { queryByTestId } = render(
      <PresetSelector
        selectedPresetId={undefined}
        allPresets={[]}
        ccrPresets={[]}
        projectPresets={[]}
        customPresets={[]}
        onChange={onChange}
        agentColor="#888"
      />
    );
    expect(queryByTestId("preset-group-project-shared")).toBeNull();
  });

  it("keyboard Enter on an option invokes onChange", () => {
    const custom = mkPreset("user-x", "X");
    const { getByTestId } = render(
      <PresetSelector
        selectedPresetId={undefined}
        allPresets={[custom]}
        ccrPresets={[]}
        customPresets={[custom]}
        onChange={onChange}
        agentColor="#888"
      />
    );
    fireEvent.keyDown(getByTestId("preset-option-user-x"), { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("user-x");
  });

  it("is one tab stop: only the listbox is focusable, and arrows move the active option", () => {
    const a = mkPreset("user-a", "A");
    const b = mkPreset("user-b", "B");
    const { getByRole, getAllByRole } = render(
      <PresetSelector
        selectedPresetId={undefined}
        allPresets={[a, b]}
        ccrPresets={[]}
        customPresets={[a, b]}
        onChange={onChange}
        agentColor="#888"
      />
    );
    const listbox = getByRole("listbox");
    const options = getAllByRole("option");
    expect(listbox.tabIndex).toBe(0);
    for (const option of options) expect(option.tabIndex).toBe(-1);

    const activeId = () => listbox.getAttribute("aria-activedescendant");
    expect(activeId()).toBe(options[0]!.id);
    fireEvent.keyDown(listbox, { key: "ArrowDown" });
    expect(activeId()).toBe(options[1]!.id);
    fireEvent.keyDown(listbox, { key: "End" });
    expect(activeId()).toBe(options[options.length - 1]!.id);
    fireEvent.keyDown(listbox, { key: "ArrowDown" });
    expect(activeId()).toBe(options[options.length - 1]!.id);

    fireEvent.keyDown(listbox, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("user-b");
  });
});
