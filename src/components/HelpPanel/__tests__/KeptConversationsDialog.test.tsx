// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { primeRadix } from "@/components/ui/radix-loader";
import { assistantSlotKey } from "@shared/config/assistantSlots";

const notify = vi.hoisted(() => vi.fn());
vi.mock("@/lib/notify", () => ({ notify }));
vi.mock("@/config/agents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/config/agents")>()),
  getAgentConfig: () => ({ name: "Claude Code" }),
}));

import { KeptConversationsDialog } from "../KeptConversationsDialog";
import {
  openKeptConversations,
  useKeptConversationsDialogStore,
} from "@/store/keptConversationsDialogStore";
import { useHelpPanelStore } from "@/store/helpPanelStore";

const KEPT = {
  slot: 3,
  agentId: "claude",
  agentSessionId: "conv-3",
  capturedAt: Date.UTC(2026, 10, 2, 9, 30),
  revision: 5,
  busy: false,
};

let listKeptConversations: Mock;
let listPendingHibernationSlots: Mock;
let forgetKeptConversation: Mock;

function mirror(slot: number, sessionId = "conv-m") {
  useHelpPanelStore.setState((state) => ({
    hibernateSessions: {
      ...state.hibernateSessions,
      [assistantSlotKey("p1", slot)]: { sessionId, cwd: "/repo", agentId: "claude" },
    },
  }));
}

async function rows(): Promise<HTMLElement[]> {
  await screen.findByTestId("kept-conversations-list");
  return screen.getAllByTestId("kept-conversation-row");
}

describe("KeptConversationsDialog (#18358)", () => {
  beforeAll(async () => {
    await primeRadix();
  });

  beforeEach(() => {
    notify.mockReset();
    listKeptConversations = vi.fn(async () => [KEPT]);
    listPendingHibernationSlots = vi.fn(async () => [3]);
    forgetKeptConversation = vi.fn(async () => {
      listKeptConversations.mockResolvedValue([]);
      listPendingHibernationSlots.mockResolvedValue([]);
      return { status: "forgotten" };
    });
    Object.defineProperty(window, "electron", {
      configurable: true,
      value: {
        help: { listKeptConversations, listPendingHibernationSlots, forgetKeptConversation },
      },
    });
    useHelpPanelStore.setState(useHelpPanelStore.getInitialState(), true);
    useKeptConversationsDialogStore.setState({ projectId: null, requestSeq: 0 });
  });

  afterEach(cleanup);

  it("lists each session's kept conversation with its agent, date and where it is kept", async () => {
    mirror(4, "");
    openKeptConversations("p1");
    render(<KeptConversationsDialog />);

    const [kept, mirrored] = await rows();
    expect(kept.textContent).toContain("Session 4");
    expect(kept.textContent).toContain("Claude Code · last saved");
    expect(kept.textContent).toContain("2026");
    expect(mirrored.textContent).toContain("Session 5");
    expect(mirrored.textContent).toContain("kept in this window only");
    expect(mirrored.textContent).toContain("no conversation id recorded");
  });

  it("leaves out a session with a tab here, and a mirror main still holds", async () => {
    mirror(3);
    useHelpPanelStore.setState((state) => ({
      sessions: { ...state.sessions, 3: state.sessions[0]! },
    }));
    openKeptConversations("p1");
    render(<KeptConversationsDialog />);

    expect(await screen.findByTestId("kept-conversations-empty")).toBeTruthy();
  });

  it("discards only after a confirm naming it, with the identity it was shown", async () => {
    mirror(3);
    openKeptConversations("p1");
    render(<KeptConversationsDialog />);

    const [row] = await rows();
    fireEvent.click(within(row!).getByRole("button", { name: "Discard conversation" }));
    expect(await screen.findByText("Discard Session 4's kept conversation?")).toBeTruthy();
    expect(document.body.textContent).toContain("Claude Code keeps its own transcript");
    expect(forgetKeptConversation).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Discard kept conversation" }));

    await waitFor(() =>
      expect(forgetKeptConversation).toHaveBeenCalledWith("p1", 3, {
        agentId: "claude",
        agentSessionId: "conv-3",
        capturedAt: KEPT.capturedAt,
        revision: 5,
      })
    );
    expect(await screen.findByTestId("kept-conversations-empty")).toBeTruthy();
    expect(
      useHelpPanelStore.getState().hibernateSessions[assistantSlotKey("p1", 3)]
    ).toBeUndefined();
  });

  it("keeps it when declined", async () => {
    openKeptConversations("p1");
    render(<KeptConversationsDialog />);

    const [row] = await rows();
    fireEvent.click(within(row!).getByRole("button", { name: "Discard conversation" }));
    fireEvent.click(await screen.findByRole("button", { name: "Keep it" }));

    await waitFor(() =>
      expect(screen.queryByText("Discard Session 4's kept conversation?")).toBeNull()
    );
    expect(forgetKeptConversation).not.toHaveBeenCalled();
  });

  it("says why main refused, and keeps the mirror", async () => {
    mirror(3);
    forgetKeptConversation.mockResolvedValue({ status: "refused", reason: "changed" });
    openKeptConversations("p1");
    render(<KeptConversationsDialog />);

    const [row] = await rows();
    fireEvent.click(within(row!).getByRole("button", { name: "Discard conversation" }));
    fireEvent.click(await screen.findByRole("button", { name: "Discard kept conversation" }));

    await waitFor(() =>
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Conversation kept",
          message: expect.stringContaining("different conversation"),
        })
      )
    );
    expect(useHelpPanelStore.getState().hibernateSessions[assistantSlotKey("p1", 3)]).toBeDefined();
  });

  it("drops a mirror-only conversation from this window without asking main", async () => {
    listKeptConversations.mockResolvedValue([]);
    listPendingHibernationSlots.mockResolvedValue([]);
    mirror(1);
    openKeptConversations("p1");
    render(<KeptConversationsDialog />);

    const [row] = await rows();
    fireEvent.click(within(row!).getByRole("button", { name: "Discard conversation" }));
    fireEvent.click(await screen.findByRole("button", { name: "Discard kept conversation" }));

    await waitFor(() =>
      expect(
        useHelpPanelStore.getState().hibernateSessions[assistantSlotKey("p1", 1)]
      ).toBeUndefined()
    );
    expect(forgetKeptConversation).not.toHaveBeenCalled();
  });

  it("holds a conversation being resumed or saved", async () => {
    listKeptConversations.mockResolvedValue([{ ...KEPT, busy: true }]);
    openKeptConversations("p1");
    render(<KeptConversationsDialog />);

    const [row] = await rows();
    expect(row!.textContent).toContain("being resumed or saved");
    const discard = within(row!).getByRole("button", { name: "Discard conversation" });
    expect(
      discard.getAttribute("aria-disabled") ?? (discard as HTMLButtonElement).disabled.toString()
    ).toMatch(/true/);
  });
});
