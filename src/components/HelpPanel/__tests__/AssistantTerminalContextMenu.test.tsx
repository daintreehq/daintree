// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AssistantTerminalContextMenu } from "../AssistantTerminalContextMenu";

const dispatch = vi.hoisted(() => vi.fn(() => Promise.resolve({ ok: true })));
const copyTerminalId = vi.hoisted(() => vi.fn());
const live = vi.hoisted(() => ({
  selection: "",
  hoveredUrl: null as string | null,
  hoveredFilePath: null as string | null,
}));

vi.mock("@/services/ActionService", () => ({
  actionService: {
    dispatch,
    get: () => undefined,
    list: () => [],
    getContext: () => ({}),
  },
}));
vi.mock("@/lib/terminalIdCopy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/terminalIdCopy")>()),
  copyTerminalId,
}));
vi.mock("@/hooks/useSidebarWorktreeOrder", () => ({ useSidebarWorktreeOrder: () => [] }));
vi.mock("@/clients/systemClient", () => ({
  systemClient: { getCachedHomeDir: () => "/Users/me" },
}));
vi.mock("@/services/terminal/terminalInstanceServiceAccessor", () => ({
  peek: () => ({
    get: () => ({ terminal: { getSelection: () => live.selection }, hoveredLink: null }),
    getHoveredLinkText: () => live.hoveredUrl,
    getHoveredLinkPluginName: () => null,
    getHoveredFilePath: () => live.hoveredFilePath,
    getHoveredFileKind: () => (live.hoveredFilePath ? "file" : null),
    openLink: vi.fn(),
  }),
}));

type Props = Partial<Parameters<typeof AssistantTerminalContextMenu>[0]>;

const onClearConversation = vi.fn();

function ui(props: Props = {}) {
  return (
    <AssistantTerminalContextMenu
      terminalId="help-term-abcdef123456"
      slot={1}
      cwd="/repo"
      live
      ended={false}
      pasteLocked={false}
      canClearConversation
      onClearConversation={onClearConversation}
      {...props}
    >
      <div data-testid="assistant-body" />
    </AssistantTerminalContextMenu>
  );
}

const body = () => screen.getByTestId("assistant-body");
/** Each row's own words, without the shortcut or the id drawn beside them. */
const rows = (menu: HTMLElement) =>
  Array.from(menu.querySelectorAll('[role="menuitem"], [role="separator"]')).map((el) =>
    el.getAttribute("role") === "separator"
      ? "—"
      : Array.from(el.childNodes)
          .filter((node) => node.nodeType === Node.TEXT_NODE)
          .map((node) => node.textContent)
          .join("")
  );
/** Opens the menu and waits for its rows, which load on first open. */
const openMenu = async () => {
  fireEvent.contextMenu(body());
  const menu = await screen.findByTestId("assistant-terminal-menu");
  await within(menu).findAllByRole("menuitem");
  return menu;
};

// The rows load on first open; loaded here so no test's time goes on the chunk.
beforeAll(async () => {
  await import("../AssistantTerminalMenuItems");
});

beforeEach(() => {
  dispatch.mockClear();
  copyTerminalId.mockClear();
  onClearConversation.mockClear();
  live.selection = "";
  live.hoveredUrl = null;
  live.hoveredFilePath = null;
});

afterEach(() => cleanup());

describe("AssistantTerminalContextMenu (#18451)", () => {
  it("offers the output items, the screen's repairs, Clear conversation and the id, and nothing of the grid's", async () => {
    live.selection = "some output";
    render(ui());
    const menu = await openMenu();
    expect(rows(menu)).toEqual([
      "Copy",
      "Copy clean text",
      "Paste",
      "—",
      "Redraw",
      "Reset terminal modes",
      "—",
      "Clear conversation",
      "—",
      "Copy terminal ID",
    ]);
    for (const gridOnly of [
      /Fleet/,
      /Watch/,
      /When done/,
      /Park/,
      /Rename/,
      /Duplicate/,
      /Trash/,
    ]) {
      expect(within(menu).queryByText(gridOnly)).toBeNull();
    }
    expect(within(menu).queryByText(/Kill/)).toBeNull();
    expect(within(menu).queryByText(/Move to/)).toBeNull();
  });

  it("acts on the terminal it opened on", async () => {
    live.selection = "some output";
    render(ui());
    fireEvent.click(within(await openMenu()).getByRole("menuitem", { name: /^Copy$/ }));
    expect(dispatch).toHaveBeenLastCalledWith(
      "terminal.copy",
      { terminalId: "help-term-abcdef123456" },
      expect.anything()
    );
    await waitFor(() => expect(screen.queryByTestId("assistant-terminal-menu")).toBeNull());

    fireEvent.click(within(await openMenu()).getByRole("menuitem", { name: "Redraw" }));
    expect(dispatch).toHaveBeenLastCalledWith(
      "terminal.redraw",
      { terminalId: "help-term-abcdef123456" },
      expect.anything()
    );
    await waitFor(() => expect(screen.queryByTestId("assistant-terminal-menu")).toBeNull());

    fireEvent.click(within(await openMenu()).getByTestId("assistant-terminal-copy-id"));
    expect(copyTerminalId).toHaveBeenCalledExactlyOnceWith("help-term-abcdef123456");
  });

  it("asks to clear the conversation, and resets modes, only once the menu has closed", async () => {
    render(ui());
    fireEvent.click(within(await openMenu()).getByRole("menuitem", { name: "Clear conversation" }));
    expect(onClearConversation).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(onClearConversation).toHaveBeenCalledExactlyOnceWith(1, "help-term-abcdef123456")
    );

    fireEvent.click(
      within(await openMenu()).getByRole("menuitem", { name: "Reset terminal modes" })
    );
    expect(dispatch).not.toHaveBeenCalledWith(
      "terminal.resetModes",
      expect.anything(),
      expect.anything()
    );
    await waitFor(() =>
      expect(dispatch).toHaveBeenCalledWith(
        "terminal.resetModes",
        { terminalId: "help-term-abcdef123456" },
        expect.anything()
      )
    );
  });

  it("keeps Paste off while the input is locked", async () => {
    render(ui({ pasteLocked: true }));
    const paste = within(await openMenu()).getByRole("menuitem", { name: /Paste/ });
    expect(paste.getAttribute("aria-disabled")).toBe("true");
  });

  it("offers the link under the pointer", async () => {
    live.hoveredUrl = "https://example.com";
    render(ui());
    const menu = await openMenu();
    expect(within(menu).getByText("Open link")).toBeTruthy();
    expect(within(menu).getByText("Copy link address")).toBeTruthy();
  });

  it("keeps what still reads the screen, and the way to start over, once it has ended", async () => {
    live.selection = "some output";
    render(ui({ ended: true }));
    const menu = await openMenu();
    expect(rows(menu)).toEqual(["Copy", "Copy clean text", "Paste", "—", "Clear conversation"]);
    expect(
      within(menu).getByRole("menuitem", { name: /Paste/ }).getAttribute("aria-disabled")
    ).toBe("true");
  });

  it("opens nothing while the session launches, and never the native edit menu", async () => {
    render(ui({ live: false }));
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    act(() => {
      body().dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    await act(async () => {});
    expect(screen.queryByTestId("assistant-terminal-menu")).toBeNull();
  });

  it("closes when the lane on screen changes under it", async () => {
    const view = render(ui());
    await openMenu();
    view.rerender(ui({ terminalId: "help-term-other", slot: 0 }));
    await waitFor(() => expect(screen.queryByTestId("assistant-terminal-menu")).toBeNull());
    expect(onClearConversation).not.toHaveBeenCalled();
  });
});
