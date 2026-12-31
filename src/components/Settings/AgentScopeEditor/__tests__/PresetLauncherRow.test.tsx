// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { PresetLauncherRow } from "../PresetLauncherRow";
import { SettingsGroup } from "../../SettingsGroup";

function renderRow(stored?: unknown) {
  const onChange = vi.fn();
  render(
    <SettingsGroup>
      <PresetLauncherRow
        agentName="Claude"
        agentCommand="claude"
        presetName="Local"
        stored={stored}
        onChange={onChange}
      />
    </SettingsGroup>
  );
  return {
    onChange,
    input: screen.getByRole<HTMLInputElement>("textbox", { name: "Launcher" }),
  };
}

afterEach(cleanup);

describe("PresetLauncherRow (#18595)", () => {
  it("saves separate words when the field is left, not while typing", () => {
    const { onChange, input } = renderRow();
    fireEvent.change(input, {
      target: { value: "flynn --profile 'my local'" },
    });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.blur(input);
    expect(onChange).toHaveBeenCalledExactlyOnceWith({
      command: "flynn",
      args: ["--profile", "my local"],
    });
  });

  it("shows a stored launcher and saves nothing when it's left unchanged", () => {
    const { onChange, input } = renderRow({ command: "/opt/my tools/flynn" });
    expect(input.value).toBe("'/opt/my tools/flynn'");
    fireEvent.change(input, { target: { value: '"/opt/my tools/flynn"' } });
    fireEvent.blur(input);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("keeps the draft and says why when it can't be used", () => {
    const { onChange, input } = renderRow();
    fireEvent.change(input, { target: { value: "./flynn" } });
    fireEvent.blur(input);
    expect(onChange).not.toHaveBeenCalled();
    expect(input.value).toBe("./flynn");
    expect(screen.getByText("Start with a command name or a full path")).toBeTruthy();
  });

  it("clears the launcher when emptied or reset", () => {
    const { onChange, input } = renderRow({ command: "flynn" });
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.blur(input);
    expect(onChange).toHaveBeenLastCalledWith(undefined);
    fireEvent.click(screen.getByRole("button", { name: "Remove the launcher from Local" }));
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("says a stored launcher no launch can use is refusing launches", () => {
    renderRow({ command: "not one" });
    expect(screen.getByText(/launches with this preset are refused/)).toBeTruthy();
  });
});
