// @vitest-environment jsdom
import "../__preview__/toolbarShims";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { CliAvailability } from "@shared/types";
import { TooltipProvider } from "@/components/ui/tooltip";
import { WorktreeStoreContext } from "@/contexts/WorktreeStoreContext";
import { createWorktreeStore, setCurrentViewStore } from "@/store/createWorktreeStore";
import { useProjectStore } from "@/store/projectStore";
import { initBuiltInPanelKinds } from "@/panels/registry";
import { PREVIEW_PROJECT } from "../__preview__/toolbarShims";
import { Toolbar } from "../Toolbar";
import { useProjectSwitcherPalette } from "@/hooks/useProjectSwitcherPalette";

const noop = () => {};

function Harness(props: { hasWorkspace: boolean; hasSidebar: boolean; onToggle: () => void }) {
  const projectSwitcherPalette = useProjectSwitcherPalette();
  return (
    <Toolbar
      onLaunchAgent={noop}
      onSettings={noop}
      onToggleFocusMode={props.onToggle}
      hasWorkspace={props.hasWorkspace}
      hasSidebar={props.hasSidebar}
      agentAvailability={{} as CliAvailability}
      projectSwitcherPalette={projectSwitcherPalette}
    />
  );
}

async function mount(props: { hasWorkspace: boolean; hasSidebar: boolean }) {
  const onToggle = vi.fn();
  const worktreeStore = createWorktreeStore();
  setCurrentViewStore(worktreeStore);
  render(
    <TooltipProvider>
      <WorktreeStoreContext.Provider value={worktreeStore}>
        <Harness {...props} onToggle={onToggle} />
      </WorktreeStoreContext.Provider>
    </TooltipProvider>
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  return {
    onToggle,
    toggle: screen.getByRole("button", { name: "Toggle sidebar" }),
  };
}

async function tooltipOf(button: HTMLElement): Promise<string | null> {
  fireEvent.focus(button);
  return (await screen.findByRole("tooltip")).textContent;
}

beforeEach(() => {
  initBuiltInPanelKinds();
  useProjectStore.setState({ currentProject: PREVIEW_PROJECT });
});

afterEach(cleanup);

describe("Toolbar sidebar toggle", () => {
  it("toggles the sidebar where the view has one", async () => {
    const { onToggle, toggle } = await mount({
      hasWorkspace: true,
      hasSidebar: true,
    });

    expect(toggle.getAttribute("aria-disabled")).toBeNull();
    fireEvent.click(toggle);
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it("does nothing while the project has no checkout, and says why (#18532)", async () => {
    const { onToggle, toggle } = await mount({
      hasWorkspace: true,
      hasSidebar: false,
    });

    expect(toggle.getAttribute("aria-disabled")).toBe("true");
    // Never natively disabled: that would drop the events the tooltip opens on.
    expect(toggle.hasAttribute("disabled")).toBe(false);
    fireEvent.click(toggle);
    expect(onToggle).not.toHaveBeenCalled();
    expect(await tooltipOf(toggle)).toContain("Finish cloning the project to use the sidebar");
  });

  it("does nothing with no workspace, and asks for one (#11499)", async () => {
    const { onToggle, toggle } = await mount({
      hasWorkspace: false,
      hasSidebar: false,
    });

    expect(toggle.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(toggle);
    expect(onToggle).not.toHaveBeenCalled();
    expect(await tooltipOf(toggle)).toContain("Open a project or scratch to use the sidebar");
  });
});
