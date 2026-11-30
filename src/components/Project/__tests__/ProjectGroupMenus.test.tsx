// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("zustand/react/shallow", () => ({
  useShallow: (fn: unknown) => fn,
}));

vi.mock("@/hooks/useOverlayState", () => ({
  useOverlayState: () => {},
}));

vi.mock("@/hooks/useAnimatedPresence", () => ({
  useAnimatedPresence: ({ isOpen }: { isOpen: boolean }) => ({
    isVisible: isOpen,
    shouldRender: isOpen,
  }),
}));

vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
);

const { clientMock } = vi.hoisted(() => ({
  clientMock: {
    list: vi.fn((): Promise<ProjectGroup[]> => Promise.resolve([])),
    onUpdate: vi.fn((_callback: (groups: ProjectGroup[]) => void) => () => {}),
    create: vi.fn(),
    rename: vi.fn(),
    delete: vi.fn(),
    reorder: vi.fn(),
    setSortMode: vi.fn(),
    setMembership: vi.fn(),
    setArchived: vi.fn(),
    setHidden: vi.fn(),
  },
}));
vi.mock("@/clients/projectGroupsClient", () => ({ projectGroupsClient: clientMock }));

import { ProjectGroupDialogs } from "../ProjectGroupMenus";
import { useProjectGroupsStore } from "@/store/projectGroupsStore";
import { useProjectStore } from "@/store/projectStore";
import type { ProjectGroup } from "@shared/types/project";

const group = (id: string, position: number): ProjectGroup => ({
  id,
  name: id.toUpperCase(),
  position,
  sortMode: "mostUsed",
  createdAt: position,
});

describe("project group dialogs", () => {
  beforeEach(() => {
    vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: false }));
    useProjectGroupsStore.setState({ groups: [group("a", 0), group("b", 1)], dialog: null });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("lists every group with its actions, ends disabled", () => {
    useProjectGroupsStore.setState({ dialog: { kind: "manage" } });
    render(<ProjectGroupDialogs />);
    expect(screen.getByText("Manage groups")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Move A up" }) as HTMLButtonElement).disabled).toBe(
      true
    );
    expect(
      (screen.getByRole("button", { name: "Move B down" }) as HTMLButtonElement).disabled
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Move A down" }) as HTMLButtonElement).disabled
    ).toBe(false);
  });

  it("returns to Manage groups when a rename opened from it closes", () => {
    useProjectGroupsStore.setState({ dialog: { kind: "manage" } });
    render(<ProjectGroupDialogs />);
    fireEvent.click(screen.getByRole("button", { name: "Rename A" }));
    expect(useProjectGroupsStore.getState().dialog).toEqual({
      kind: "rename",
      groupId: "a",
      returnTo: "manage",
      returnIndex: 0,
    });
    act(() => useProjectGroupsStore.getState().closeDialog());
    expect(useProjectGroupsStore.getState().dialog).toEqual({
      kind: "manage",
      focusGroupId: "a",
      focusIndex: 0,
    });
  });

  it("closes outright when a rename wasn't opened from Manage groups", () => {
    useProjectGroupsStore.setState({ dialog: { kind: "rename", groupId: "a" } });
    act(() => useProjectGroupsStore.getState().closeDialog());
    expect(useProjectGroupsStore.getState().dialog).toBeNull();
  });

  it("creates a group from the name typed and files the project into it", async () => {
    clientMock.create.mockResolvedValue(group("new", 2));
    clientMock.setMembership.mockResolvedValue({});
    useProjectGroupsStore.setState({ dialog: { kind: "create", projectId: "p1" } });
    render(<ProjectGroupDialogs />);
    const input = screen.getByTestId("project-group-name-input");
    fireEvent.change(input, { target: { value: "  Crisp Vector " } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(useProjectGroupsStore.getState().dialog).toBeNull());
    expect(clientMock.create).toHaveBeenCalledWith("Crisp Vector");
    expect(clientMock.setMembership).toHaveBeenCalledWith("p1", "new");
  });

  it("shows the host's refusal inline and keeps the dialog open", async () => {
    clientMock.create.mockRejectedValue(new Error('A group called "a" already exists'));
    useProjectGroupsStore.setState({ dialog: { kind: "create" } });
    render(<ProjectGroupDialogs />);
    const input = screen.getByTestId("project-group-name-input");
    fireEvent.change(input, { target: { value: "a" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect((await screen.findByRole("alert")).textContent).toContain("already exists");
    expect(useProjectGroupsStore.getState().dialog).toEqual({ kind: "create" });
  });

  it("recomputes a group move from the current list on every attempt", async () => {
    clientMock.reorder
      .mockRejectedValueOnce(new Error("The group list changed — try again"))
      .mockImplementation((ids: string[]) =>
        Promise.resolve(ids.map((id, position) => group(id, position)))
      );
    await act(() => useProjectGroupsStore.getState().moveGroup("b", -1));
    expect(clientMock.reorder).toHaveBeenLastCalledWith(["b", "a"]);
    // Another window adds a group before the user retries.
    useProjectGroupsStore.setState({ groups: [group("a", 0), group("b", 1), group("c", 2)] });
    await act(() => useProjectGroupsStore.getState().moveGroup("b", -1));
    expect(clientMock.reorder).toHaveBeenLastCalledWith(["b", "a", "c"]);
  });

  it("steps a switcher move over hidden groups, which keep their slots", async () => {
    clientMock.reorder.mockImplementation((ids: string[]) =>
      Promise.resolve(ids.map((id, position) => group(id, position)))
    );
    useProjectGroupsStore.setState({
      groups: [group("a", 0), { ...group("h", 1), hidden: true }, group("b", 2)],
    });
    await act(() => useProjectGroupsStore.getState().moveGroup("b", -1));
    expect(clientMock.reorder).toHaveBeenLastCalledWith(["b", "h", "a"]);
    // Nothing shown above B any more: a further move up does nothing.
    clientMock.reorder.mockClear();
    useProjectGroupsStore.setState({
      groups: [{ ...group("h", 0), hidden: true }, group("b", 1)],
    });
    await act(() => useProjectGroupsStore.getState().moveGroup("b", -1));
    expect(clientMock.reorder).not.toHaveBeenCalled();
  });

  it("moves across hidden groups one slot at a time in Manage groups, and marks them", async () => {
    clientMock.reorder.mockImplementation((ids: string[]) =>
      Promise.resolve(ids.map((id, position) => group(id, position)))
    );
    useProjectGroupsStore.setState({
      groups: [group("a", 0), { ...group("h", 1), hidden: true }],
      dialog: { kind: "manage" },
    });
    useProjectStore.setState({ projects: [] });
    render(<ProjectGroupDialogs />);
    const rows = screen.getAllByRole("listitem");
    expect(rows[0]!.textContent).not.toContain("Hidden in switcher");
    expect(rows[1]!.textContent).toContain("0 projects · Hidden in switcher");
    fireEvent.click(screen.getByRole("button", { name: "Move A down" }));
    await waitFor(() => expect(clientMock.reorder).toHaveBeenCalledWith(["h", "a"]));
  });

  it("hides a group at once, before the host answers, and keeps the host's answer", async () => {
    let answer!: (groups: ProjectGroup[]) => void;
    clientMock.setHidden.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const hiding = useProjectGroupsStore.getState().setGroupHidden("b", true);
    const hiddenNow = () => useProjectGroupsStore.getState().groups.map((g) => g.hidden ?? false);
    expect(hiddenNow()).toEqual([false, true]);
    expect(clientMock.setHidden).toHaveBeenCalledWith("b", true);
    await act(async () => {
      answer([
        { ...group("a", 0), hidden: true },
        { ...group("b", 1), hidden: true },
      ]);
      await hiding;
    });
    expect(hiddenNow()).toEqual([true, true]);
  });

  it("goes back to the host's list when a hide is refused", async () => {
    clientMock.setHidden.mockRejectedValue(new Error("Only an empty group can be hidden"));
    clientMock.list.mockResolvedValue([group("a", 0), group("b", 1)]);
    await act(() => useProjectGroupsStore.getState().setGroupHidden("b", true));
    expect(clientMock.list).toHaveBeenCalled();
    expect(useProjectGroupsStore.getState().groups.some((g) => g.hidden)).toBe(false);
  });

  it("drops a mutation's answer when a newer push landed while it was in flight", async () => {
    let push!: (groups: ProjectGroup[]) => void;
    clientMock.onUpdate.mockImplementation((callback: (groups: ProjectGroup[]) => void) => {
      push = callback;
      return () => {};
    });
    useProjectGroupsStore.getState().init();
    let answer!: (groups: ProjectGroup[]) => void;
    clientMock.setSortMode.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    useProjectGroupsStore.setState({ groups: [group("a", 0), { ...group("b", 1), hidden: true }] });

    const sorting = useProjectGroupsStore.getState().setGroupSortMode("a", "alphabetical");
    // Another window files a project into B; the host's push shows it again.
    act(() => push([group("a", 0), group("b", 1)]));
    await act(async () => {
      answer([
        { ...group("a", 0), sortMode: "alphabetical" },
        { ...group("b", 1), hidden: true },
      ]);
      await sorting;
    });
    expect(useProjectGroupsStore.getState().groups.map((g) => g.hidden ?? false)).toEqual([
      false,
      false,
    ]);
  });

  it("keeps focus on the moved group when its button disables at an end", async () => {
    clientMock.reorder.mockImplementation((ids: string[]) =>
      Promise.resolve(ids.map((id, position) => group(id, position)))
    );
    useProjectGroupsStore.setState({ dialog: { kind: "manage" } });
    render(<ProjectGroupDialogs />);
    const down = screen.getByRole("button", { name: "Move A down" });
    down.focus();
    fireEvent.click(down);
    // A is now last: its down button is disabled, so focus moves to its up button.
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Move A up" }))
    );
  });

  it("goes back to Manage groups when the group being renamed is deleted elsewhere", async () => {
    useProjectGroupsStore.setState({
      dialog: { kind: "rename", groupId: "a", returnTo: "manage" },
    });
    render(<ProjectGroupDialogs />);
    act(() => useProjectGroupsStore.setState({ groups: [group("b", 0)] }));
    await waitFor(() =>
      expect(useProjectGroupsStore.getState().dialog).toEqual({
        kind: "manage",
        focusGroupId: "a",
      })
    );
  });

  it("lands on the row that took a deleted group's place", async () => {
    useProjectGroupsStore.setState({
      groups: [group("a", 0), group("c", 1)],
      dialog: { kind: "manage", focusGroupId: "b", focusIndex: 1 },
    });
    render(<ProjectGroupDialogs />);
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Rename C" }))
    );
  });

  it("returns to the renamed group's own row", async () => {
    useProjectGroupsStore.setState({
      groups: [group("a", 0), group("b", 1), group("c", 2)],
      dialog: { kind: "manage", focusGroupId: "b", focusIndex: 1 },
    });
    render(<ProjectGroupDialogs />);
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Rename B" }))
    );
  });

  it("doesn't submit on the Enter that commits an IME candidate", () => {
    useProjectGroupsStore.setState({ dialog: { kind: "create" } });
    render(<ProjectGroupDialogs />);
    const input = screen.getByTestId("project-group-name-input");
    fireEvent.change(input, { target: { value: "日本" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    expect(clientMock.create).not.toHaveBeenCalled();
  });

  it("says the delete leaves projects ungrouped, singular and plural", () => {
    const member = (id: string) => ({
      id,
      name: id,
      path: `/p/${id}`,
      emoji: "🌲",
      lastOpened: 0,
      groupId: "a",
    });
    useProjectGroupsStore.setState({ dialog: { kind: "delete", groupId: "a" } });

    useProjectStore.setState({ projects: [] });
    const empty = render(<ProjectGroupDialogs />);
    expect(screen.getByText("It has no projects in it.")).toBeTruthy();
    empty.unmount();

    useProjectStore.setState({ projects: [member("p1")] });
    const one = render(<ProjectGroupDialogs />);
    expect(
      screen.getByText("Its project becomes ungrouped. Nothing is removed from disk.")
    ).toBeTruthy();
    one.unmount();

    useProjectStore.setState({ projects: [member("p1"), member("p2")] });
    render(<ProjectGroupDialogs />);
    expect(
      screen.getByText("Its 2 projects become ungrouped. Nothing is removed from disk.")
    ).toBeTruthy();
  });
});
