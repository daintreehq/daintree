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
    expect(kept!.textContent).toContain("Session 4");
    expect(kept!.textContent).toContain("Claude Code · last saved");
    expect(kept!.textContent).toContain("2026");
    expect(kept!.textContent).not.toContain("no conversation id recorded");
    expect(mirrored!.textContent).toContain("Session 5");
    expect(mirrored!.textContent).toContain("kept in this window only");
    expect(mirrored!.textContent).toContain("no conversation id recorded");
  });

  it("leaves out a session with a tab here", async () => {
    useHelpPanelStore.setState((state) => ({
      sessions: { ...state.sessions, 3: state.sessions[0]! },
    }));
    openKeptConversations("p1");
    render(<KeptConversationsDialog />);

    expect(await screen.findByTestId("kept-conversations-empty")).toBeTruthy();
  });

  it("leaves out a mirror of a session main still runs", async () => {
    listKeptConversations.mockResolvedValue([]);
    // A running assistant main lists but doesn't count as stopped.
    listPendingHibernationSlots.mockResolvedValue([5]);
    mirror(5);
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

  it("says why main refused, keeps the mirror, and shows what the session keeps now", async () => {
    mirror(3);
    forgetKeptConversation.mockImplementation(async () => {
      listKeptConversations.mockResolvedValue([
        { ...KEPT, capturedAt: Date.UTC(2027, 0, 5, 9, 30), revision: 6 },
      ]);
      return { status: "refused", reason: "changed" };
    });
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
    await waitFor(() =>
      expect(screen.getAllByTestId("kept-conversation-row")[0]!.textContent).toContain("2027")
    );
  });

  it("names who has control and offers it when the host refuses the discard (#18396)", async () => {
    mirror(3);
    forgetKeptConversation.mockRejectedValue(
      new Error(
        "[AppError|DRIVEN_ELSEWHERE|greg-studio%20has%20control%20of%20this%20project.%20Take%20control%20first.] help:forget-kept-conversation changes p1"
      )
    );
    openKeptConversations("p1");
    render(<KeptConversationsDialog />);

    const [row] = await rows();
    fireEvent.click(within(row!).getByRole("button", { name: "Discard conversation" }));
    fireEvent.click(await screen.findByRole("button", { name: "Discard kept conversation" }));

    await waitFor(() =>
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Conversation kept",
          message: expect.stringContaining("greg-studio has control"),
          action: expect.objectContaining({ label: "Take control" }),
        })
      )
    );
    expect(notify).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: "Couldn't discard conversation" })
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

  it("keeps a mirror-only conversation main took up while the confirm was open", async () => {
    listKeptConversations.mockResolvedValue([]);
    listPendingHibernationSlots.mockResolvedValue([]);
    mirror(1);
    openKeptConversations("p1");
    render(<KeptConversationsDialog />);

    const [row] = await rows();
    fireEvent.click(within(row!).getByRole("button", { name: "Discard conversation" }));
    const confirm = await screen.findByRole("button", { name: "Discard kept conversation" });
    listPendingHibernationSlots.mockResolvedValue([1]);
    fireEvent.click(confirm);

    await waitFor(() => expect(listPendingHibernationSlots).toHaveBeenCalledTimes(3));
    expect(useHelpPanelStore.getState().hibernateSessions[assistantSlotKey("p1", 1)]).toBeDefined();
  });

  it("says a conversation is being resumed or saved, and leaves main to hold it", async () => {
    listKeptConversations.mockResolvedValue([{ ...KEPT, busy: true }]);
    forgetKeptConversation.mockImplementation(async () => {
      listKeptConversations.mockResolvedValue([KEPT]);
      return { status: "refused", reason: "busy" };
    });
    openKeptConversations("p1");
    render(<KeptConversationsDialog />);

    const [row] = await rows();
    expect(row!.textContent).toContain("being resumed or saved");
    fireEvent.click(within(row!).getByRole("button", { name: "Discard conversation" }));
    fireEvent.click(await screen.findByRole("button", { name: "Discard kept conversation" }));

    await waitFor(() =>
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining("being resumed or saved") })
      )
    );
    // Settled since: the refreshed row no longer says so.
    await waitFor(() =>
      expect(screen.getAllByTestId("kept-conversation-row")[0]!.textContent).not.toContain(
        "being resumed or saved"
      )
    );
  });
});
