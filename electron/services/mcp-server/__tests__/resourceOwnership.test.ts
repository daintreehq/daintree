import { describe, expect, it, vi } from "vitest";
import {
  CLOSED_TERMINAL_TTL_MS,
  ResourceOwnershipLedger,
  helpConversationKey,
  helpOwnershipPrincipal,
  principalOwnerKey,
  relayConversationKey,
  extractOwnedResources,
  extractOwnedResourcesFromDispatch,
  extractOwnedResourcesFromFailure,
  OWNERSHIP_RECORDING_TOOLS,
} from "../resourceOwnership.js";
import { formatPartialSuccessMessage } from "../../../../shared/utils/partialSuccess.js";
import { NON_RENDERER_OWNED_TIER_ALLOWLISTS } from "../shared.js";

describe("ResourceOwnershipLedger", () => {
  it("only reports a resource as owned by the session that created it", () => {
    const ledger = new ResourceOwnershipLedger();
    ledger.record("session-a", [{ kind: "terminal", id: "terminal-1" }]);

    expect(ledger.owns("session-a", "terminal", "terminal-1")).toBe(true);
    expect(ledger.owns("session-b", "terminal", "terminal-1")).toBe(false);
  });

  it("distinguishes resource kinds sharing an id string", () => {
    const ledger = new ResourceOwnershipLedger();
    ledger.record("s", [{ kind: "worktree", id: "shared-id" }]);

    expect(ledger.owns("s", "worktree", "shared-id")).toBe(true);
    // A worktree record must not authorize closing a panel that happens to be
    // named the same, or the kind is decoration rather than a boundary.
    expect(ledger.owns("s", "terminal", "shared-id")).toBe(false);
  });

  it("reports an unknown session as owning nothing", () => {
    const ledger = new ResourceOwnershipLedger();
    expect(ledger.owns("never-handshook", "terminal", "terminal-1")).toBe(false);
    expect(ledger.list("never-handshook")).toEqual([]);
  });

  it("moves the record to the newest creator when an id is reused", () => {
    const ledger = new ResourceOwnershipLedger();
    ledger.record("session-a", [{ kind: "terminal", id: "terminal-1" }]);

    // Ids are reusable — `agent.launch` takes a `requestedId` that `addPanel`
    // honours without a collision check, and a reused id names a REPLACEMENT
    // panel. Keeping A's record would let A close B's live panel; moving it
    // keeps authority pointing at what actually exists.
    ledger.record("session-b", [{ kind: "terminal", id: "terminal-1" }]);

    expect(ledger.owns("session-b", "terminal", "terminal-1")).toBe(true);
    expect(ledger.owns("session-a", "terminal", "terminal-1")).toBe(false);
    // The displaced session is not left holding an empty husk of a record.
    expect(ledger.list("session-a")).toEqual([]);
  });

  it("leaves a displaced session's other resources alone", () => {
    const ledger = new ResourceOwnershipLedger();
    ledger.record("session-a", [
      { kind: "terminal", id: "terminal-1" },
      { kind: "terminal", id: "terminal-keep" },
    ]);

    ledger.record("session-b", [{ kind: "terminal", id: "terminal-1" }]);

    expect(ledger.owns("session-a", "terminal", "terminal-keep")).toBe(true);
    expect(ledger.list("session-a")).toHaveLength(1);
  });

  it("re-stamps the workspace when the same session re-records an id", () => {
    const ledger = new ResourceOwnershipLedger();
    ledger.record("s", [{ kind: "terminal", id: "terminal-1" }], "ws-a");
    ledger.record("s", [{ kind: "terminal", id: "terminal-1" }], "ws-b");

    // The later creation is the live one, so its workspace is the true one.
    expect(ledger.get("s", "terminal", "terminal-1")?.workspaceId).toBe("ws-b");
  });

  it("stamps the dispatched workspace when one was resolved and omits it otherwise", () => {
    const ledger = new ResourceOwnershipLedger();
    ledger.record("s", [{ kind: "terminal", id: "with-ws" }], "ws-a");
    ledger.record("s", [{ kind: "terminal", id: "without-ws" }]);

    expect(ledger.get("s", "terminal", "with-ws")?.workspaceId).toBe("ws-a");
    expect(ledger.get("s", "terminal", "without-ws")).toEqual({
      kind: "terminal",
      id: "without-ws",
    });
  });

  it("ignores empty ids rather than recording an unusable entry", () => {
    const ledger = new ResourceOwnershipLedger();
    expect(ledger.record("s", [{ kind: "terminal", id: "" }])).toEqual([]);
    expect(ledger.list("s")).toEqual([]);
  });

  it("release frees the id for a later session to own", () => {
    const ledger = new ResourceOwnershipLedger();
    ledger.record("session-a", [{ kind: "terminal", id: "terminal-1" }]);
    ledger.release("session-a", "terminal", "terminal-1");

    expect(ledger.owns("session-a", "terminal", "terminal-1")).toBe(false);
    expect(ledger.record("session-b", [{ kind: "terminal", id: "terminal-1" }])).toHaveLength(1);
  });

  it("release by a non-owner leaves the owner's record intact", () => {
    const ledger = new ResourceOwnershipLedger();
    ledger.record("session-a", [{ kind: "terminal", id: "terminal-1" }]);
    ledger.release("session-b", "terminal", "terminal-1");

    expect(ledger.owns("session-a", "terminal", "terminal-1")).toBe(true);
  });

  it("release against an expected record leaves a newer record under the same id alone", () => {
    const ledger = new ResourceOwnershipLedger();
    const [checked] = ledger.record("owner", [{ kind: "terminal", id: "terminal-1" }]);
    // The id is created again before the cleanup that checked the first
    // record completes.
    ledger.record("owner", [{ kind: "terminal", id: "terminal-1" }]);

    ledger.release("owner", "terminal", "terminal-1", checked);
    expect(ledger.owns("owner", "terminal", "terminal-1")).toBe(true);

    const current = ledger.get("owner", "terminal", "terminal-1");
    ledger.release("owner", "terminal", "terminal-1", current);
    expect(ledger.owns("owner", "terminal", "terminal-1")).toBe(false);
  });

  it("clearSession revokes one session's authority and frees its ids, leaving others alone", () => {
    const ledger = new ResourceOwnershipLedger();
    ledger.record("session-a", [
      { kind: "terminal", id: "terminal-a" },
      { kind: "worktree", id: "/tmp/wt-a" },
    ]);
    ledger.record("session-b", [{ kind: "terminal", id: "terminal-b" }]);

    ledger.clearSession("session-a");

    expect(ledger.list("session-a")).toEqual([]);
    expect(ledger.list("session-b")).toHaveLength(1);
    // The id is genuinely released, not merely hidden — a reconnecting client
    // that recreates the resource must be able to own it again.
    expect(ledger.record("session-c", [{ kind: "terminal", id: "terminal-a" }])).toHaveLength(1);
  });

  it("clearAllSessions drops every session at once", () => {
    const ledger = new ResourceOwnershipLedger();
    ledger.record("session-a", [{ kind: "terminal", id: "terminal-a" }]);
    ledger.record("session-b", [{ kind: "worktree", id: "/tmp/wt-b" }]);

    ledger.clearAllSessions();

    expect(ledger.list("session-a")).toEqual([]);
    expect(ledger.list("session-b")).toEqual([]);
    expect(ledger.record("session-c", [{ kind: "terminal", id: "terminal-a" }])).toHaveLength(1);
  });

  describe("pane bearer principals (#12487)", () => {
    it("treats an unbound session as its own owner", () => {
      const ledger = new ResourceOwnershipLedger();
      expect(ledger.ownerOf("session-a")).toBe("session-a");
      expect(ledger.isPrincipalOwner(ledger.ownerOf("session-a"))).toBe(false);
    });

    it("hands a reconnecting session the records its bearer's earlier session created", () => {
      const ledger = new ResourceOwnershipLedger();
      ledger.bindPrincipal("session-1", "principal-p");
      ledger.record(ledger.ownerOf("session-1"), [{ kind: "terminal", id: "terminal-1" }], "ws-a");

      ledger.clearSession("session-1");
      ledger.bindPrincipal("session-2", "principal-p");

      const owner = ledger.ownerOf("session-2");
      expect(ledger.isPrincipalOwner(owner)).toBe(true);
      expect(ledger.get(owner, "terminal", "terminal-1")).toEqual({
        kind: "terminal",
        id: "terminal-1",
        workspaceId: "ws-a",
      });
      // Nothing is readable under the raw session id — authority sits with the
      // principal, and only a session bound to it reaches it.
      expect(ledger.owns("session-2", "terminal", "terminal-1")).toBe(false);
    });

    it("shares one set of records between two live sessions on the same bearer", () => {
      const ledger = new ResourceOwnershipLedger();
      ledger.bindPrincipal("session-1", "principal-p");
      ledger.bindPrincipal("session-2", "principal-p");

      ledger.record(ledger.ownerOf("session-1"), [{ kind: "terminal", id: "terminal-1" }]);
      ledger.record(ledger.ownerOf("session-2"), [{ kind: "terminal", id: "terminal-2" }]);
      ledger.release(ledger.ownerOf("session-2"), "terminal", "terminal-1");

      expect(ledger.list(ledger.ownerOf("session-1"))).toEqual([
        { kind: "terminal", id: "terminal-2" },
      ]);
      expect(ledger.list(ledger.ownerOf("session-2"))).toEqual(
        ledger.list(ledger.ownerOf("session-1"))
      );
    });

    it("keeps a principal's records when one of its sessions ends", () => {
      const ledger = new ResourceOwnershipLedger();
      ledger.bindPrincipal("session-1", "principal-p");
      ledger.bindPrincipal("session-2", "principal-p");
      ledger.record(ledger.ownerOf("session-1"), [{ kind: "terminal", id: "terminal-1" }]);

      ledger.clearSession("session-1");

      expect(ledger.ownerOf("session-1")).toBe("session-1");
      expect(ledger.owns(ledger.ownerOf("session-2"), "terminal", "terminal-1")).toBe(true);
    });

    it("drops a revoked principal's records and refuses to record under it again", () => {
      const ledger = new ResourceOwnershipLedger();
      ledger.bindPrincipal("session-1", "principal-p");
      const owner = ledger.ownerOf("session-1");
      ledger.record(owner, [{ kind: "terminal", id: "terminal-1" }]);

      ledger.revokePrincipal("principal-p");

      expect(ledger.list(owner)).toEqual([]);
      // A creation admitted before the revocation must not bring it back.
      expect(ledger.record(owner, [{ kind: "terminal", id: "terminal-2" }])).toEqual([]);
      expect(ledger.list(owner)).toEqual([]);
      // The session stays bound to the dead principal rather than falling back
      // to records of its own, so it owns and records nothing until it ends.
      expect(ledger.ownerOf("session-1")).toBe(owner);
      // The ids are freed for whoever creates them next.
      expect(ledger.record("session-2", [{ kind: "terminal", id: "terminal-1" }])).toHaveLength(1);
    });

    it("never lets a relaunch's new principal inherit the old one's records", () => {
      const ledger = new ResourceOwnershipLedger();
      ledger.bindPrincipal("session-1", "principal-old");
      ledger.record(ledger.ownerOf("session-1"), [{ kind: "terminal", id: "terminal-1" }]);

      ledger.bindPrincipal("session-2", "principal-new");

      expect(ledger.owns(ledger.ownerOf("session-2"), "terminal", "terminal-1")).toBe(false);
    });

    it("still gives an id to its newest creator across principals and sessions", () => {
      const ledger = new ResourceOwnershipLedger();
      ledger.bindPrincipal("pane-session", "principal-p");
      const principal = ledger.ownerOf("pane-session");
      ledger.record(principal, [{ kind: "terminal", id: "terminal-1" }]);

      ledger.record("api-session", [{ kind: "terminal", id: "terminal-1" }]);
      expect(ledger.owns(principal, "terminal", "terminal-1")).toBe(false);
      expect(ledger.owns("api-session", "terminal", "terminal-1")).toBe(true);

      // And back again, after the pane's session was replaced.
      ledger.clearSession("pane-session");
      ledger.bindPrincipal("pane-session-2", "principal-p");
      ledger.record(ledger.ownerOf("pane-session-2"), [{ kind: "terminal", id: "terminal-1" }]);
      expect(ledger.owns("api-session", "terminal", "terminal-1")).toBe(false);
      expect(ledger.owns(principal, "terminal", "terminal-1")).toBe(true);
    });

    it("keeps principals' records through clearAllSessions but unbinds every session", () => {
      const ledger = new ResourceOwnershipLedger();
      ledger.bindPrincipal("pane-session", "principal-p");
      const principal = ledger.ownerOf("pane-session");
      ledger.record(principal, [{ kind: "terminal", id: "terminal-pane" }]);
      ledger.record("api-session", [{ kind: "terminal", id: "terminal-api" }]);

      ledger.clearAllSessions();

      expect(ledger.ownerOf("pane-session")).toBe("pane-session");
      expect(ledger.list("api-session")).toEqual([]);
      ledger.bindPrincipal("pane-session-2", "principal-p");
      expect(ledger.owns(ledger.ownerOf("pane-session-2"), "terminal", "terminal-pane")).toBe(true);
    });

    it("cannot be reached by a session whose id spells the principal id", () => {
      const ledger = new ResourceOwnershipLedger();
      ledger.bindPrincipal("pane-session", "principal-p");
      ledger.record(ledger.ownerOf("pane-session"), [{ kind: "terminal", id: "terminal-1" }]);

      expect(ledger.owns("principal-p", "terminal", "terminal-1")).toBe(false);
      expect(ledger.isPrincipalOwner("principal-p")).toBe(false);
    });
  });

  describe("conversation ownership (#17919)", () => {
    const T1 = { kind: "terminal", id: "terminal-1" } as const;

    function resumed(): ResourceOwnershipLedger {
      const ledger = new ResourceOwnershipLedger();
      ledger.bindPrincipal("session-a", "help-a");
      ledger.attachConversation("help-a", helpConversationKey("conv-1"));
      ledger.record(ledger.ownerOf("session-a"), [T1], "ws-a");
      return ledger;
    }

    it("hands a resumed conversation's new bearer what the last one launched", () => {
      const ledger = resumed();
      const oldOwner = ledger.ownerOf("session-a");
      ledger.revokePrincipal("help-a");

      expect(ledger.list(oldOwner)).toEqual([]);
      expect(ledger.record(oldOwner, [{ kind: "terminal", id: "late" }])).toEqual([]);

      ledger.bindPrincipal("session-b", "help-b");
      ledger.attachConversation("help-b", helpConversationKey("conv-1"));
      const owner = ledger.ownerOf("session-b");
      expect(ledger.get(owner, "terminal", "terminal-1")).toEqual({ ...T1, workspaceId: "ws-a" });
      // The bearer that made it holds nothing, before or after its successor binds.
      expect(ledger.owns(oldOwner, "terminal", "terminal-1")).toBe(false);
      expect(ledger.owns("session-a", "terminal", "terminal-1")).toBe(false);
      expect(ledger.list(oldOwner)).toEqual([]);
    });

    it("gives a fresh conversation, or a bearer bound to none, nothing", () => {
      const ledger = resumed();
      ledger.revokePrincipal("help-a");

      ledger.bindPrincipal("session-b", "help-b");
      ledger.attachConversation("help-b", helpConversationKey("conv-2"));
      ledger.bindPrincipal("session-c", "help-c");

      expect(ledger.owns(ledger.ownerOf("session-b"), "terminal", "terminal-1")).toBe(false);
      expect(ledger.owns(ledger.ownerOf("session-c"), "terminal", "terminal-1")).toBe(false);
      // The relay key for the same id is another conversation.
      ledger.attachConversation("help-c", relayConversationKey("sender", "conv-1"));
      expect(ledger.owns(ledger.ownerOf("session-c"), "terminal", "terminal-1")).toBe(false);
    });

    it("binds nothing to a revoked principal and only conversation keys", () => {
      const ledger = resumed();
      ledger.revokePrincipal("help-a");
      ledger.attachConversation("help-a", helpConversationKey("conv-1"));
      expect(ledger.owns(ledger.ownerOf("session-a"), "terminal", "terminal-1")).toBe(false);

      ledger.bindPrincipal("session-b", "help-b");
      ledger.record(ledger.ownerOf("session-b"), [{ kind: "terminal", id: "mine" }]);
      // A bare principal or session key is not a conversation to bind to.
      ledger.attachConversation("help-b", "session-a");
      expect(ledger.owns(ledger.ownerOf("session-b"), "terminal", "mine")).toBe(true);
      expect(ledger.owns(ledger.ownerOf("session-b"), "terminal", "terminal-1")).toBe(false);
    });

    it("moves what a principal recorded before it was bound into its conversation", () => {
      const ledger = new ResourceOwnershipLedger();
      ledger.bindPrincipal("session-a", "help-a");
      ledger.record(ledger.ownerOf("session-a"), [T1]);
      ledger.attachConversation("help-a", helpConversationKey("conv-1"));
      ledger.revokePrincipal("help-a");

      ledger.bindPrincipal("session-b", "help-b");
      ledger.attachConversation("help-b", helpConversationKey("conv-1"));
      expect(ledger.owns(ledger.ownerOf("session-b"), "terminal", "terminal-1")).toBe(true);
    });

    it("lets another creator take a dormant conversation's id, and the resumed bearer then has none", () => {
      const ledger = resumed();
      ledger.revokePrincipal("help-a");
      ledger.record("api-session", [T1]);

      ledger.bindPrincipal("session-b", "help-b");
      ledger.attachConversation("help-b", helpConversationKey("conv-1"));
      expect(ledger.owns(ledger.ownerOf("session-b"), "terminal", "terminal-1")).toBe(false);
      expect(ledger.creatorOf("terminal", "terminal-1")).toBe("api-session");
    });

    it("releases only the record a cleanup expected, through the conversation", () => {
      const ledger = resumed();
      ledger.revokePrincipal("help-a");
      ledger.bindPrincipal("session-b", "help-b");
      ledger.attachConversation("help-b", helpConversationKey("conv-1"));
      const owner = ledger.ownerOf("session-b");
      const stale = ledger.get(owner, "terminal", "terminal-1");
      ledger.record(owner, [T1]);

      ledger.release(owner, "terminal", "terminal-1", stale);
      expect(ledger.owns(owner, "terminal", "terminal-1")).toBe(true);
      ledger.release(owner, "terminal", "terminal-1");
      expect(ledger.owns(owner, "terminal", "terminal-1")).toBe(false);
      expect(ledger.creatorOf("terminal", "terminal-1")).toBeUndefined();
    });

    it("shares a conversation between its live bearers and keeps it while one is bound", () => {
      const ledger = resumed();
      ledger.bindPrincipal("session-b", "help-b");
      ledger.attachConversation("help-b", helpConversationKey("conv-1"));
      expect(ledger.owns(ledger.ownerOf("session-b"), "terminal", "terminal-1")).toBe(true);
      expect(ledger.controllerOf("terminal", "terminal-1")).toBe(ledger.ownerOf("session-b"));

      ledger.revokePrincipal("help-b", { dropUnboundConversation: true });
      expect(ledger.owns(ledger.ownerOf("session-a"), "terminal", "terminal-1")).toBe(true);
      expect(ledger.controllerOf("terminal", "terminal-1")).toBe(ledger.ownerOf("session-a"));
    });

    it("has no controller while a conversation is dormant, and the record stays its creation", () => {
      const ledger = resumed();
      const record = ledger.recordOf("terminal", "terminal-1");
      expect(record).toEqual({ ...T1, workspaceId: "ws-a" });
      ledger.revokePrincipal("help-a");

      expect(ledger.controllerOf("terminal", "terminal-1")).toBeUndefined();
      expect(ledger.recordOf("terminal", "terminal-1")).toBe(record);
      expect(ledger.creatorOf("terminal", "terminal-1")).toBe(helpConversationKey("conv-1"));
    });

    it("forgets a conversation's records and frees its ids", () => {
      const ledger = resumed();
      ledger.forgetConversation(helpConversationKey("conv-1"));

      // A bearer still bound to it now records under itself.
      const owner = ledger.ownerOf("session-a");
      expect(ledger.owns(owner, "terminal", "terminal-1")).toBe(false);
      expect(ledger.creatorOf("terminal", "terminal-1")).toBeUndefined();
      ledger.record(owner, [{ kind: "terminal", id: "next" }]);
      ledger.revokePrincipal("help-a");
      ledger.bindPrincipal("session-b", "help-b");
      ledger.attachConversation("help-b", helpConversationKey("conv-1"));
      expect(ledger.list(ledger.ownerOf("session-b"))).toEqual([]);
    });

    it("drops a relay conversation with its last hold, and keeps it while another is bound", () => {
      const ledger = new ResourceOwnershipLedger();
      const conversation = relayConversationKey("sender", "conv-1");
      for (const [session, principal] of [
        ["relay-a", "relay-p-a"],
        ["relay-b", "relay-p-b"],
      ]) {
        ledger.bindPrincipal(session!, principal!);
        ledger.attachConversation(principal!, conversation);
      }
      ledger.record(ledger.ownerOf("relay-a"), [T1]);

      ledger.revokePrincipal("relay-p-a", { dropUnboundConversation: true });
      expect(ledger.owns(ledger.ownerOf("relay-b"), "terminal", "terminal-1")).toBe(true);

      ledger.revokePrincipal("relay-p-b", { dropUnboundConversation: true });
      expect(ledger.creatorOf("terminal", "terminal-1")).toBeUndefined();
    });

    it("gives a global session taking coordination the work by the id handed to it (#18143)", () => {
      const ledger = new ResourceOwnershipLedger();
      const work = relayConversationKey("local", "work");
      // The coordinator's call, under the conversation that holds the work.
      ledger.bindPrincipal("relay-a", "relay-p-a");
      ledger.attachConversation("relay-p-a", work);
      ledger.record(ledger.ownerOf("relay-a"), [T1]);
      // The other session, while it didn't coordinate, named no conversation.
      ledger.bindPrincipal("relay-b", "relay-p-b");
      expect(ledger.owns(ledger.ownerOf("relay-b"), "terminal", "terminal-1")).toBe(false);

      // Handed over: its calls now carry the work's id.
      ledger.attachConversation("relay-p-b", work);
      expect(ledger.owns(ledger.ownerOf("relay-b"), "terminal", "terminal-1")).toBe(true);
      // A launch the old coordinator sent before the handover lands with the work.
      ledger.record(ledger.ownerOf("relay-a"), [{ kind: "terminal", id: "late" }]);
      expect(ledger.owns(ledger.ownerOf("relay-b"), "terminal", "late")).toBe(true);

      // Its run ending keeps the work for the new coordinator, and its next run holds none.
      ledger.revokePrincipal("relay-p-a");
      ledger.bindPrincipal("relay-a2", "relay-p-a2");
      expect(ledger.list(ledger.ownerOf("relay-a2"))).toEqual([]);
      expect(ledger.list(ledger.ownerOf("relay-b")).map((record) => record.id)).toEqual([
        "terminal-1",
        "late",
      ]);
    });

    it("holds what a principal makes after it moves to another conversation under itself", () => {
      const ledger = resumed();
      ledger.attachConversation("help-a", helpConversationKey("conv-2"));
      const owner = ledger.ownerOf("session-a");
      ledger.record(owner, [{ kind: "terminal", id: "terminal-2" }]);
      // Moving back changes nothing either.
      ledger.attachConversation("help-a", helpConversationKey("conv-1"));

      expect(ledger.list(owner)).toEqual([{ kind: "terminal", id: "terminal-2" }]);
      expect(ledger.creatorOf("terminal", "terminal-1")).toBe(helpConversationKey("conv-1"));
      ledger.revokePrincipal("help-a");
      for (const conversationId of ["conv-1", "conv-2"]) {
        ledger.bindPrincipal(`session-${conversationId}`, `help-${conversationId}`);
        ledger.attachConversation(`help-${conversationId}`, helpConversationKey(conversationId));
      }
      expect(ledger.list(ledger.ownerOf("session-conv-1"))).toEqual([
        { ...T1, workspaceId: "ws-a" },
      ]);
      expect(ledger.list(ledger.ownerOf("session-conv-2"))).toEqual([]);
      expect(ledger.creatorOf("terminal", "terminal-2")).toBeUndefined();
    });

    it("lets a cleanup admitted before its bearer was revoked take out the very record it acted on", () => {
      const ledger = resumed();
      const owner = ledger.ownerOf("session-a");
      const admitted = ledger.get(owner, "terminal", "terminal-1");
      expect(admitted).toBeDefined();
      ledger.revokePrincipal("help-a");

      ledger.release(owner, "terminal", "terminal-1", admitted);

      expect(ledger.creatorOf("terminal", "terminal-1")).toBeUndefined();
    });

    it("takes a dormant conversation's record away when a revoked bearer's creation lands late", () => {
      const ledger = resumed();
      ledger.revokePrincipal("help-a");
      ledger.bindPrincipal("session-x", "pane-x");
      ledger.revokePrincipal("pane-x");

      expect(ledger.record(ledger.ownerOf("session-x"), [T1])).toEqual([]);

      expect(ledger.creatorOf("terminal", "terminal-1")).toBeUndefined();
      ledger.bindPrincipal("session-b", "help-b");
      ledger.attachConversation("help-b", helpConversationKey("conv-1"));
      expect(ledger.owns(ledger.ownerOf("session-b"), "terminal", "terminal-1")).toBe(false);
    });

    it("keeps conversations through clearAllSessions", () => {
      const ledger = resumed();
      ledger.revokePrincipal("help-a");
      ledger.clearAllSessions();

      ledger.bindPrincipal("session-b", "help-b");
      ledger.attachConversation("help-b", helpConversationKey("conv-1"));
      expect(ledger.owns(ledger.ownerOf("session-b"), "terminal", "terminal-1")).toBe(true);
    });

    it("keeps what a bearer closed with the bearer, not the conversation", () => {
      const ledger = resumed();
      const owner = ledger.ownerOf("session-a");
      ledger.noteClosed(owner, [{ terminalId: "terminal-1", launchGeneration: 1 }], undefined, 0);
      ledger.revokePrincipal("help-a");

      ledger.bindPrincipal("session-b", "help-b");
      ledger.attachConversation("help-b", helpConversationKey("conv-1"));
      expect(ledger.closedRecord(ledger.ownerOf("session-b"), "terminal-1", 0)).toBeUndefined();
    });
  });

  describe("closed terminals (#15728)", () => {
    it("keeps what an owner closed after its creation record is released", () => {
      const ledger = new ResourceOwnershipLedger();
      ledger.record("session-a", [{ kind: "terminal", id: "t1" }]);
      ledger.noteClosed("session-a", [{ terminalId: "t1", launchGeneration: 3 }], "ws-a", 1_000);
      ledger.release("session-a", "terminal", "t1");

      expect(ledger.closedRecord("session-a", "t1", 1_000)).toEqual({
        terminalId: "t1",
        launchGeneration: 3,
        workspaceId: "ws-a",
        closedAt: 1_000,
      });
      expect(ledger.closedRecord("session-b", "t1", 1_000)).toBeUndefined();
    });

    it("forgets a close once its window passes, and the newest close of an id replaces the last", () => {
      const ledger = new ResourceOwnershipLedger();
      ledger.noteClosed("session-a", [{ terminalId: "t1", launchGeneration: 1 }], undefined, 0);
      ledger.noteClosed("session-a", [{ terminalId: "t2", launchGeneration: 1 }], undefined, 0);
      ledger.noteClosed("session-a", [{ terminalId: "t1", launchGeneration: 2 }], undefined, 1_000);

      const later = CLOSED_TERMINAL_TTL_MS + 500;
      expect(ledger.closedRecord("session-a", "t2", later)).toBeUndefined();
      expect(ledger.closedRecord("session-a", "t1", later)?.launchGeneration).toBe(2);
    });

    it("drops a session's closes with the session, and a principal's only with its bearer", () => {
      const ledger = new ResourceOwnershipLedger();
      ledger.bindPrincipal("pane-session", "principal-p");
      const principal = ledger.ownerOf("pane-session");
      ledger.noteClosed("api-session", [{ terminalId: "t1", launchGeneration: 1 }], undefined, 0);
      ledger.noteClosed(principal, [{ terminalId: "t2", launchGeneration: 1 }], undefined, 0);

      ledger.clearAllSessions();
      expect(ledger.closedRecord("api-session", "t1", 0)).toBeUndefined();
      expect(ledger.closedRecord(principal, "t2", 0)).toBeDefined();

      ledger.revokePrincipal("principal-p");
      expect(ledger.closedRecord(principal, "t2", 0)).toBeUndefined();
      ledger.noteClosed(principal, [{ terminalId: "t3", launchGeneration: 1 }], undefined, 0);
      expect(ledger.closedRecord(principal, "t3", 0)).toBeUndefined();
    });

    it("answers with the ids it kept, which a revoked principal and the bound leave out (#18471)", () => {
      const ledger = new ResourceOwnershipLedger();
      const many = Array.from({ length: 257 }, (_, i) => ({
        terminalId: `t${i}`,
        launchGeneration: 1,
      }));

      const noted = ledger.noteClosed("session-a", many, undefined, 0);

      // The oldest of one close past the bound is dropped, and not reported.
      expect(noted.size).toBe(256);
      expect(noted.has("t0")).toBe(false);
      expect(noted.has("t256")).toBe(true);
      expect(ledger.noteClosed("session-a", [], undefined, 0).size).toBe(0);

      ledger.bindPrincipal("pane-session", "principal-p");
      const principal = ledger.ownerOf("pane-session");
      ledger.revokePrincipal("principal-p");
      expect(
        ledger.noteClosed(principal, [{ terminalId: "t1", launchGeneration: 1 }], undefined, 0).size
      ).toBe(0);
    });

    it("clears one session's closes and leaves another's", () => {
      const ledger = new ResourceOwnershipLedger();
      ledger.noteClosed("session-a", [{ terminalId: "t1", launchGeneration: 1 }], undefined, 0);
      ledger.noteClosed("session-b", [{ terminalId: "t2", launchGeneration: 1 }], undefined, 0);

      ledger.clearSession("session-a");

      expect(ledger.closedRecord("session-a", "t1", 0)).toBeUndefined();
      expect(ledger.closedRecord("session-b", "t2", 0)).toBeDefined();
    });
  });
});

describe("extractOwnedResources", () => {
  it("attributes the panel terminal.new reports", () => {
    expect(extractOwnedResources("terminal.new", { terminalId: "terminal-1" })).toEqual([
      { kind: "terminal", id: "terminal-1" },
    ]);
  });

  it("attributes a launched agent's terminal but not the worktree it launched into", () => {
    const drafts = extractOwnedResources("agent.launch", {
      launched: true,
      terminalId: "terminal-1",
      worktreeId: "/tmp/pre-existing-worktree",
    });

    // The session did not create that worktree, so recording it would grant
    // delete authority over someone else's directory.
    expect(drafts).toEqual([{ kind: "terminal", id: "terminal-1" }]);
  });

  it("attributes the issue agent a ladder-tier session opened, not its worktree (#12407)", () => {
    // The worktree the workflow created is deliberately not attributed.
    expect(
      extractOwnedResources("workflow.startWorkOnIssue", {
        worktreeId: "/tmp/wt",
        terminalId: "terminal-2",
        spawnedTerminalCount: 2,
      })
    ).toEqual([{ kind: "terminal", id: "terminal-2" }]);
    expect(
      extractOwnedResources("workflow.startWorkOnIssue", {
        worktreeId: "/tmp/wt",
        terminalId: null,
      })
    ).toEqual([]);
  });

  it("attributes nothing for a failed agent launch", () => {
    expect(extractOwnedResources("agent.launch", { launched: false, terminalId: null })).toEqual(
      []
    );
    // Belt and braces: a stale id beside `launched: false` still records nothing.
    expect(
      extractOwnedResources("agent.launch", { launched: false, terminalId: "terminal-1" })
    ).toEqual([]);
  });

  it("attributes every child terminal a recipe run started", () => {
    expect(
      extractOwnedResources("recipe.run", {
        spawnedCount: 2,
        failedCount: 1,
        spawnedTerminalIds: ["terminal-1", "terminal-2"],
        failedTerminals: [{ index: 2, reason: "panel limit" }],
      })
    ).toEqual([
      { kind: "terminal", id: "terminal-1" },
      { kind: "terminal", id: "terminal-2" },
    ]);
  });

  it("attributes the worktree and every composite child terminal together", () => {
    expect(
      extractOwnedResources("worktree.createWithRecipe", {
        worktreeId: "/tmp/wt",
        worktreePath: "/tmp/wt",
        branch: "feature/x",
        recipeLaunched: true,
        spawnedTerminalCount: 2,
        spawnedTerminalIds: ["terminal-1", "terminal-2"],
        failedTerminalCount: 0,
      })
    ).toEqual([
      { kind: "worktree", id: "/tmp/wt" },
      { kind: "terminal", id: "terminal-1" },
      { kind: "terminal", id: "terminal-2" },
    ]);
  });

  it("records nothing for actions outside the creation set", () => {
    // `terminal.list` returns panel ids the session did not create; attributing
    // them would turn a listing into a grant.
    expect(
      extractOwnedResources("terminal.list", { terminals: [{ id: "terminal-victim" }] })
    ).toEqual([]);
    expect(extractOwnedResources("worktree.list", { worktreeId: "/tmp/wt" })).toEqual([]);
  });

  it("tolerates malformed results without recording a partial claim", () => {
    expect(extractOwnedResources("terminal.new", null)).toEqual([]);
    expect(extractOwnedResources("terminal.new", "terminal-1")).toEqual([]);
    expect(extractOwnedResources("terminal.new", { terminalId: 42 })).toEqual([]);
    expect(extractOwnedResources("recipe.run", { spawnedTerminalIds: "terminal-1" })).toEqual([]);
    // A mixed array keeps the usable ids and drops the rest rather than
    // failing the whole attribution.
    expect(
      extractOwnedResources("recipe.run", { spawnedTerminalIds: ["terminal-1", 7, "", null] })
    ).toEqual([{ kind: "terminal", id: "terminal-1" }]);
  });
});

describe("extractOwnedResourcesFromFailure", () => {
  const partialError = {
    // The code is the provenance claim `ActionService` stamps for a thrown
    // `PartialSuccessError`; the message is only the human-readable half.
    code: "PARTIAL_SUCCESS",
    message: formatPartialSuccessMessage("Recipe r1 failed to run: boom", {
      worktreeId: "/tmp/wt",
      worktreePath: "/tmp/wt",
      branch: "feature/x",
      recipeLaunched: false,
      spawnedTerminalCount: 0,
      spawnedTerminalIds: [],
      failedTerminalCount: 0,
    }),
  };

  it("attributes the worktree a half-failed composite already created", () => {
    expect(extractOwnedResourcesFromFailure("worktree.createWithRecipe", partialError)).toEqual([
      { kind: "worktree", id: "/tmp/wt" },
    ]);
  });

  it("attributes nothing when the composite failed before creating anything", () => {
    expect(
      extractOwnedResourcesFromFailure("worktree.createWithRecipe", {
        code: "EXECUTION_ERROR",
        message: "Failed to create worktree: no worktreeId returned from backend",
      })
    ).toEqual([]);
  });

  it("refuses a correctly-shaped payload that lacks the provenance code", () => {
    // The composite calls forge providers and git BEFORE the worktree exists,
    // and `forgeAuditService` rethrows a provider's error unchanged. A provider
    // returning this exact string must not mint an ownership record, so the
    // message shape alone is never enough.
    expect(
      extractOwnedResourcesFromFailure("worktree.createWithRecipe", {
        code: "EXECUTION_ERROR",
        message: partialError.message,
      })
    ).toEqual([]);
    expect(
      extractOwnedResourcesFromFailure("worktree.createWithRecipe", {
        message: partialError.message,
      })
    ).toEqual([]);
  });

  it("refuses a partial payload smuggled through another action's error message", () => {
    // The prefix is only trusted on the composites that actually emit it, so a
    // failure message a caller can influence elsewhere cannot mint ownership.
    expect(extractOwnedResourcesFromFailure("terminal.new", partialError)).toEqual([]);
    expect(extractOwnedResourcesFromFailure("recipe.run", partialError)).toEqual([]);
  });

  it("refuses malformed or embedded partial payloads even with the right code", () => {
    const withCode = (message: string) => ({ code: "PARTIAL_SUCCESS", message });
    expect(
      extractOwnedResourcesFromFailure(
        "worktree.createWithRecipe",
        withCode("PARTIAL_SUCCESS: {not json")
      )
    ).toEqual([]);
    expect(
      extractOwnedResourcesFromFailure("worktree.createWithRecipe", withCode("PARTIAL_SUCCESS: []"))
    ).toEqual([]);
    // Must START with the prefix: a message that merely quotes it is a report
    // about a partial success, not one.
    expect(
      extractOwnedResourcesFromFailure(
        "worktree.createWithRecipe",
        withCode(`the run said PARTIAL_SUCCESS: {"partialResult":{"worktreeId":"/tmp/forged"}}`)
      )
    ).toEqual([]);
  });
});

describe("extractOwnedResourcesFromDispatch", () => {
  it("reads the success leg of an ok envelope", () => {
    expect(
      extractOwnedResourcesFromDispatch("terminal.new", {
        ok: true,
        result: { terminalId: "terminal-1" },
      })
    ).toEqual([{ kind: "terminal", id: "terminal-1" }]);
  });

  it("reads the partial payload off a failed envelope", () => {
    // `ActionService.dispatch` flattens every renderer throw into
    // `{ ok: false, error: { code, message } }`, so the PARTIAL_SUCCESS payload
    // arrives on this leg rather than as a thrown error in main.
    expect(
      extractOwnedResourcesFromDispatch("worktree.createWithRecipe", {
        ok: false,
        error: {
          code: "PARTIAL_SUCCESS",
          message: formatPartialSuccessMessage("recipe blew up", { worktreeId: "/tmp/wt" }),
        },
      })
    ).toEqual([{ kind: "worktree", id: "/tmp/wt" }]);
  });

  it("records nothing for an ordinary failure", () => {
    expect(
      extractOwnedResourcesFromDispatch("terminal.new", {
        ok: false,
        error: { code: "EXECUTION_ERROR", message: "no worktree available" },
      })
    ).toEqual([]);
  });
});

describe("a resumed session's pane (#16341)", () => {
  const answer = (status: string) => ({
    ok: true as const,
    result: { status, terminalId: "terminal-1" },
  });

  it("records the pane the call started", () => {
    expect(extractOwnedResourcesFromDispatch("agent.resumeOwned", answer("launched"))).toEqual([
      { kind: "terminal", id: "terminal-1" },
    ]);
  });

  it.each(["existing", "refused"])("records nothing for an `%s` answer", (status) => {
    expect(extractOwnedResourcesFromDispatch("agent.resumeOwned", answer(status))).toEqual([]);
  });
});

describe("ownership recording coverage", () => {
  // A manually maintained contract, not a derived one: nothing in the registry
  // marks an action as "creates a resource", so this list is the record of that
  // judgement. Exact set equality rather than a subset check, so REMOVING an
  // extractor fails here too — and so the failure message names the tool.
  const EXPECTED_RECORDING_TOOLS = [
    "terminal.new",
    "agent.launch",
    "agent.resumeOwned",
    "workflow.startWorkOnIssue",
    "recipe.run",
    "worktree.createWithRecipe",
  ];

  it("has an extractor for exactly the creation tools we decided to attribute", () => {
    expect([...OWNERSHIP_RECORDING_TOOLS].sort()).toEqual([...EXPECTED_RECORDING_TOOLS].sort());
  });

  it("keeps every attributed tool reachable by a session that is not the assistant", () => {
    // The gap this closes is a caller that can create but not clean up — or,
    // since #12407, not type into what it created — so an attributed tool no
    // such session can reach would mean the ledger is recording for a caller
    // class that can no longer use it.
    for (const id of EXPECTED_RECORDING_TOOLS) {
      expect(
        NON_RENDERER_OWNED_TIER_ALLOWLISTS.external.has(id) ||
          NON_RENDERER_OWNED_TIER_ALLOWLISTS.full.has(id),
        `${id} is attributed but no non-assistant session can call it`
      ).toBe(true);
    }
  });
});

describe("ResourceOwnershipLedger and what a restart keeps (#16845)", () => {
  const readable = (holder: string) => holder.split("\u0000").join("|");

  function observed() {
    const events: string[] = [];
    const ledger = new ResourceOwnershipLedger({
      created: (kind, id) => events.push(`created ${kind}:${id}`),
      held: (holder, record) => events.push(`held ${readable(holder)} ${record.id}`),
      released: (holder, record) => events.push(`released ${readable(holder)} ${record.id}`),
      dropped: (holder) => events.push(`dropped ${readable(holder)}`),
      superseded: (kind, id, workspaceId) =>
        events.push(`superseded ${kind}:${id} ${workspaceId ?? "-"}`),
    });
    return { ledger, events };
  }

  it("reports each creation, what a conversation comes to hold, and what it stops holding", () => {
    const { ledger, events } = observed();
    const principal = helpOwnershipPrincipal("help-a");
    ledger.bindPrincipal("s-a", principal);
    const owner = principalOwnerKey(principal);
    ledger.record(owner, [{ kind: "terminal", id: "t1" }], "p");
    ledger.attachConversation(principal, helpConversationKey("c"));
    ledger.record(owner, [{ kind: "terminal", id: "t2" }], "p");
    ledger.release(owner, "terminal", "t1");
    ledger.forgetConversation(helpConversationKey("c"));

    expect(events).toEqual([
      "created terminal:t1",
      "held principal|help|help-a t1",
      "held conversation|help|c t1",
      "created terminal:t2",
      "held conversation|help|c t2",
      "released conversation|help|c t1",
      "dropped conversation|help|c",
    ]);
  });

  it("gives a conversation a kept record back only while nothing holds the id", () => {
    const ledger = new ResourceOwnershipLedger();
    const principal = helpOwnershipPrincipal("help-b");
    ledger.bindPrincipal("s-b", principal);
    ledger.attachConversation(principal, helpConversationKey("c"));
    const other = principalOwnerKey(helpOwnershipPrincipal("help-x"));
    ledger.bindPrincipal("s-x", helpOwnershipPrincipal("help-x"));
    ledger.record(other, [{ kind: "terminal", id: "taken" }], "p");

    expect(
      ledger.restoreIfUnclaimed(helpConversationKey("c"), { kind: "terminal", id: "taken" }, "p")
    ).toBe(false);
    expect(
      ledger.restoreIfUnclaimed(helpConversationKey("c"), { kind: "terminal", id: "t1" }, "p")
    ).toBe(true);
    expect(
      ledger.restoreIfUnclaimed(principalOwnerKey(principal), { kind: "terminal", id: "t2" }, "p")
    ).toBe(false);
    expect(ledger.get(principalOwnerKey(principal), "terminal", "t1")).toEqual({
      kind: "terminal",
      id: "t1",
      workspaceId: "p",
    });
    expect(ledger.creatorOf("terminal", "t1")).toBe(helpConversationKey("c"));
    expect(
      ledger.restoreIfUnclaimed(helpConversationKey("c"), { kind: "terminal", id: "t1" }, "p")
    ).toBe(false);
    expect(ledger.get(other, "terminal", "taken")).toBeDefined();
  });

  it("lets a pane no one recorded end only a record an earlier run kept, in its workspace", () => {
    const { ledger, events } = observed();
    const principal = helpOwnershipPrincipal("help-a");
    ledger.bindPrincipal("s-a", principal);
    const owner = principalOwnerKey(principal);
    ledger.attachConversation(principal, helpConversationKey("c"));
    ledger.record(owner, [{ kind: "terminal", id: "made" }], "p");
    ledger.restoreIfUnclaimed(helpConversationKey("c"), { kind: "terminal", id: "kept" }, "p");
    events.length = 0;

    ledger.supersedeRestored(
      [
        { kind: "terminal", id: "made" },
        { kind: "terminal", id: "kept" },
      ],
      "other"
    );
    expect(ledger.get(owner, "terminal", "kept")).toBeDefined();
    ledger.supersedeRestored([
      { kind: "terminal", id: "made" },
      { kind: "terminal", id: "kept" },
    ]);

    expect(ledger.get(owner, "terminal", "made")).toBeDefined();
    expect(ledger.get(owner, "terminal", "kept")).toBeUndefined();
    expect(ledger.creatorOf("terminal", "kept")).toBeUndefined();
    expect(events).toEqual([
      "superseded terminal:made other",
      "superseded terminal:kept other",
      "superseded terminal:made -",
      "superseded terminal:kept -",
      "released conversation|help|c kept",
    ]);
  });

  it("lets a creation that landed after its session was gone end only what was recorded before it was asked", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000);
      const ledger = new ResourceOwnershipLedger();
      const older = principalOwnerKey(helpOwnershipPrincipal("help-a"));
      ledger.bindPrincipal("s-a", helpOwnershipPrincipal("help-a"));
      ledger.record(older, [{ kind: "terminal", id: "t1" }], "p");
      vi.setSystemTime(2_000);
      const newer = principalOwnerKey(helpOwnershipPrincipal("help-b"));
      ledger.bindPrincipal("s-b", helpOwnershipPrincipal("help-b"));
      ledger.record(newer, [{ kind: "worktree", id: "/wt" }], "p");

      ledger.supersedeOlder(
        [
          { kind: "terminal", id: "t1" },
          { kind: "worktree", id: "/wt" },
        ],
        1_500
      );

      expect(ledger.get(older, "terminal", "t1")).toBeUndefined();
      expect(ledger.get(newer, "worktree", "/wt")).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets a late creation end a given-back record whenever it was given back, in its workspace only", () => {
    const ledger = new ResourceOwnershipLedger();
    const conversation = helpConversationKey("c");
    ledger.restoreIfUnclaimed(conversation, { kind: "terminal", id: "here" }, "p");
    ledger.restoreIfUnclaimed(conversation, { kind: "terminal", id: "there" }, "q");

    ledger.supersedeOlder([{ kind: "terminal", id: "here" }], 0, "p");
    ledger.supersedeOlder([{ kind: "terminal", id: "there" }], Date.now() + 1, "p");

    expect(ledger.creatorOf("terminal", "here")).toBeUndefined();
    expect(ledger.creatorOf("terminal", "there")).toBe(conversation);
  });

  it("ends a given-back record when its id starts in another workspace, never this run's or its own", () => {
    const ledger = new ResourceOwnershipLedger();
    const owner = principalOwnerKey(helpOwnershipPrincipal("help-a"));
    ledger.bindPrincipal("s-a", helpOwnershipPrincipal("help-a"));
    ledger.attachConversation(helpOwnershipPrincipal("help-a"), helpConversationKey("c"));
    ledger.restoreIfUnclaimed(helpConversationKey("c"), { kind: "terminal", id: "kept" }, "p");
    ledger.record(owner, [{ kind: "terminal", id: "made" }], "p");

    ledger.supersedeRestoredOutside("kept", "p");
    ledger.supersedeRestoredOutside("made", "q");
    expect(ledger.get(owner, "terminal", "kept")).toBeDefined();
    expect(ledger.get(owner, "terminal", "made")).toBeDefined();

    ledger.supersedeRestoredOutside("kept", "q");
    expect(ledger.get(owner, "terminal", "kept")).toBeUndefined();
  });

  it("reports a creation that replaces the holder's own record of the id", () => {
    const { ledger, events } = observed();
    const principal = helpOwnershipPrincipal("help-a");
    ledger.bindPrincipal("s-a", principal);
    const owner = principalOwnerKey(principal);
    ledger.record(owner, [{ kind: "terminal", id: "t1" }], "p");
    const first = ledger.get(owner, "terminal", "t1");
    events.length = 0;

    ledger.record(owner, [{ kind: "terminal", id: "t1" }], "p");

    expect(ledger.get(owner, "terminal", "t1")).not.toBe(first);
    expect(events).toEqual([
      "created terminal:t1",
      "released principal|help|help-a t1",
      "held principal|help|help-a t1",
    ]);
  });
});
