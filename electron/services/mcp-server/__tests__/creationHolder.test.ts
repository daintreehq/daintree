import { describe, expect, it, vi } from "vitest";
import { GLOBAL_ASSISTANT_ID } from "../../../../shared/config/globalAssistant.js";
import { LOCAL_HOST_ID } from "../../../../shared/types/remoteHosts.js";
import {
  creationHolderOf,
  withCreationHolders,
  type AssistantLaneLookup,
} from "../creationHolder.js";
import {
  helpConversationKey,
  helpOwnershipPrincipal,
  principalOwnerKey,
  relayConversationKey,
  relayOwnershipPrincipal,
} from "../resourceOwnership.js";

function lanes(overrides: Partial<AssistantLaneLookup> = {}): AssistantLaneLookup {
  return {
    laneOfConversation: vi.fn((id: string) =>
      id === "c-current"
        ? { projectId: "p-1", slot: 0, previous: false }
        : id === "c-earlier"
          ? { projectId: "p-1", slot: 3, previous: true }
          : id === "c-global"
            ? { projectId: GLOBAL_ASSISTANT_ID, slot: 2, previous: false }
            : null
    ),
    getSessionLane: vi.fn((id: string) => (id === "h-live" ? { projectId: "p-2", slot: 4 } : null)),
    resumableAtBoot: vi.fn(() => true),
    ...overrides,
  };
}

describe("creationHolderOf", () => {
  it("names the lane that keeps a local conversation, directly or through its own host.call", () => {
    expect(creationHolderOf(helpConversationKey("c-current"), lanes())).toEqual({
      kind: "assistant",
      projectId: "p-1",
      slot: 0,
    });
    expect(creationHolderOf(relayConversationKey(LOCAL_HOST_ID, "c-current"), lanes())).toEqual({
      kind: "assistant",
      projectId: "p-1",
      slot: 0,
    });
  });

  it("marks a lane's earlier conversation, and names a global lane by slot", () => {
    expect(creationHolderOf(helpConversationKey("c-earlier"), lanes())).toEqual({
      kind: "assistant",
      projectId: "p-1",
      slot: 3,
      previous: true,
    });
    expect(creationHolderOf(helpConversationKey("c-global"), lanes())).toEqual({
      kind: "global",
      slot: 2,
    });
  });

  it("reads a conversation no lane keeps as no one's", () => {
    expect(creationHolderOf(helpConversationKey("c-gone"), lanes())).toEqual({ kind: "none" });
    expect(creationHolderOf(helpConversationKey("c-current"), undefined)).toEqual({ kind: "none" });
  });

  it("names a live Assistant's own principal by the lane it runs in, and none once it ended", () => {
    const live = principalOwnerKey(helpOwnershipPrincipal("h-live"));
    const ended = principalOwnerKey(helpOwnershipPrincipal("h-ended"));
    const relayed = principalOwnerKey(relayOwnershipPrincipal(LOCAL_HOST_ID, "h-live"));
    expect(creationHolderOf(live, lanes())).toEqual({
      kind: "assistant",
      projectId: "p-2",
      slot: 4,
    });
    expect(creationHolderOf(relayed, lanes())).toEqual({
      kind: "assistant",
      projectId: "p-2",
      slot: 4,
    });
    expect(creationHolderOf(ended, lanes())).toEqual({ kind: "none" });
  });

  it("names another machine's assistant without asking this machine's lanes", () => {
    const lookup = lanes();
    expect(creationHolderOf(relayConversationKey("host-b", "c-current"), lookup)).toEqual({
      kind: "remote",
    });
    expect(
      creationHolderOf(principalOwnerKey(relayOwnershipPrincipal("host-b", "h-live")), lookup)
    ).toEqual({ kind: "remote" });
    expect(lookup.laneOfConversation).not.toHaveBeenCalled();
    expect(lookup.getSessionLane).not.toHaveBeenCalled();
  });

  it("reads a pane bearer, an api-key session and no record as no Assistant's", () => {
    expect(creationHolderOf(principalOwnerKey("pane-principal"), lanes())).toEqual({
      kind: "none",
    });
    expect(creationHolderOf("session-uuid", lanes())).toEqual({ kind: "none" });
    expect(creationHolderOf(undefined, lanes())).toEqual({ kind: "none" });
  });
});

describe("withCreationHolders", () => {
  const holderOf = (id: string) =>
    id === "t-1"
      ? ({ kind: "assistant", projectId: "p", slot: 1 } as const)
      : ({ kind: "none" } as const);

  it("adds a holder to each listed row, keeping every other field and the listing's own", () => {
    const listing = { terminals: [{ id: "t-1", title: "a" }, { id: "t-2" }], panelLimit: 3 };
    expect(withCreationHolders(listing, "id", holderOf)).toEqual({
      terminals: [
        { id: "t-1", title: "a", creationHeldBy: { kind: "assistant", projectId: "p", slot: 1 } },
        { id: "t-2", creationHeldBy: { kind: "none" } },
      ],
      panelLimit: 3,
    });
  });

  it("leaves a status row for a terminal that wasn't found, but not a partial read's", () => {
    const answer = {
      terminals: [
        { terminalId: "t-1", error: "Failed to fetch submission status" },
        { terminalId: "t-9", error: "Terminal not found or status unavailable" },
      ],
      source: "pty",
    };
    const told = withCreationHolders(answer, "terminalId", holderOf) as typeof answer & {
      terminals: Array<Record<string, unknown>>;
    };
    expect(told.terminals[0]!.creationHeldBy).toEqual({
      kind: "assistant",
      projectId: "p",
      slot: 1,
    });
    expect(told.terminals[1]).toEqual(answer.terminals[1]);
  });

  it("returns the answer itself when there is nothing to add to", () => {
    const empty = { terminals: [] };
    const odd = { terminals: "nope" };
    expect(withCreationHolders(empty, "id", holderOf)).toBe(empty);
    expect(withCreationHolders(odd, "id", holderOf)).toBe(odd);
  });
});
