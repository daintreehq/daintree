import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ResourceOwnershipLedger,
  helpConversationKey,
  helpOwnershipPrincipal,
  principalOwnerKey,
  relayConversationKey,
  relayOwnershipPrincipal,
} from "../resourceOwnership.js";
import { TerminalAdoptionLedger } from "../terminalAdoption.js";
import {
  LOCAL_RELAY_CONVERSATION_RETENTION_MS,
  MAX_STORED_ASSISTANT_PANE_CREATIONS,
  STORED_ASSISTANT_PANE_CREATION_TTL_MS,
  _resetAssistantPaneCreationsForTests,
  _setWorktreeIdentityReaderForTests,
  admitKeptWorktree,
  admitRestoredAssistantPanes,
  assistantPaneCreationLedgerFor,
  assistantPaneCreationObserver,
  attachAssistantPaneCreationLedger,
  attachAssistantPaneCreationPersistence,
  beginAssistantPaneCreationQuit,
  forgetTrashedAssistantPane,
  isKeptAssistantPane,
  keptCreationHolderOf,
  keptLocalRelayConversations,
  keptRemoteRelayConversations,
  noteLocalRelayCall,
  noteRemoteRelayCall,
  supersedeAssistantPane,
  supersedeByPluginLaunch,
  type StoredAssistantPaneCreation,
} from "../assistantPaneCreations.js";

const T0 = 1_800_000_000_000;

/** The disk both runs share. */
function makeDisk(initial?: unknown) {
  let saved: unknown = initial;
  const save = vi.fn((records: Record<string, StoredAssistantPaneCreation>) => {
    saved = JSON.parse(JSON.stringify(records));
  });
  return {
    persistence: { load: () => saved, save },
    save,
    read: () => (saved ?? {}) as Record<string, StoredAssistantPaneCreation>,
  };
}

/** One run of the app: a ledger wired to the kept records on `disk`. */
function startRun(disk: ReturnType<typeof makeDisk>): ResourceOwnershipLedger {
  _resetAssistantPaneCreationsForTests();
  const ledger = new ResourceOwnershipLedger(assistantPaneCreationObserver);
  attachAssistantPaneCreationPersistence(disk.persistence);
  attachAssistantPaneCreationLedger(ledger);
  return ledger;
}

function bindHelp(ledger: ResourceOwnershipLedger, helpSessionId: string, conversationId: string) {
  const principal = helpOwnershipPrincipal(helpSessionId);
  ledger.bindPrincipal(`s-${helpSessionId}`, principal);
  ledger.attachConversation(principal, helpConversationKey(conversationId));
  return principalOwnerKey(principal);
}

function bindLocalRelay(
  ledger: ResourceOwnershipLedger,
  helpSessionId: string,
  conversationId: string
) {
  const principal = relayOwnershipPrincipal("local", helpSessionId);
  ledger.bindPrincipal(`r-${helpSessionId}`, principal);
  ledger.attachConversation(principal, relayConversationKey("local", conversationId));
  return principalOwnerKey(principal);
}

function bindRemoteRelay(
  ledger: ResourceOwnershipLedger,
  senderId: string,
  helpSessionId: string,
  conversationId: string
) {
  const principal = relayOwnershipPrincipal(senderId, helpSessionId);
  ledger.bindPrincipal(`r-${senderId}-${helpSessionId}`, principal);
  ledger.attachConversation(principal, relayConversationKey(senderId, conversationId));
  return principalOwnerKey(principal);
}

/** Two Shells' proven senders, shaped as the host derives them. */
const SHELL_A = "a".repeat(64);
const SHELL_B = "b".repeat(64);

const flush = () => Promise.resolve();

/** A restored pane as the hydrate hands it back, stamped as each surface launches. */
const byHelp = (id: string) => ({ id, spawnedBy: "assistant" });
const byRelay = (id: string) => ({ id, spawnedBy: "mcp" });

describe("assistant pane creations kept across a restart (#16845)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });

  afterEach(() => {
    _resetAssistantPaneCreationsForTests();
    vi.useRealTimers();
  });

  it("gives a resumed conversation back the pane it launched before the restart", async () => {
    const disk = makeDisk();
    const first = startRun(disk);
    const owner = bindHelp(first, "help-a", "conv-1");
    first.record(owner, [{ kind: "terminal", id: "claude-7f3a" }], "proj-1");
    await flush();
    expect(disk.read()["claude-7f3a"]).toMatchObject({
      scope: "help",
      conversationId: "conv-1",
      projectId: "proj-1",
    });

    const second = startRun(disk);
    expect(second.get(bindHelp(second, "help-b", "conv-1"), "terminal", "claude-7f3a")).toBe(
      undefined
    );
    admitRestoredAssistantPanes("proj-1", [byHelp("claude-7f3a")], new Set(["conv-1"]));

    expect(
      second.get(principalOwnerKey(helpOwnershipPrincipal("help-b")), "terminal", "claude-7f3a")
    ).toMatchObject({ id: "claude-7f3a", workspaceId: "proj-1" });
    // Another conversation's bearer gets nothing.
    expect(second.get(bindHelp(second, "help-c", "conv-2"), "terminal", "claude-7f3a")).toBe(
      undefined
    );
  });

  it("gives the pane back to a conversation that resumes after the hydrate as well", async () => {
    const disk = makeDisk();
    const first = startRun(disk);
    first.record(bindHelp(first, "help-a", "conv-1"), [{ kind: "terminal", id: "t1" }], "proj-1");
    await flush();

    const second = startRun(disk);
    admitRestoredAssistantPanes("proj-1", [byHelp("t1")], new Set(["conv-1"]));
    expect(second.get(bindHelp(second, "help-b", "conv-1"), "terminal", "t1")).toBeDefined();
  });

  it("holds a hydrate's records until the ledger exists, then hands them over", async () => {
    const disk = makeDisk();
    const first = startRun(disk);
    first.record(bindHelp(first, "help-a", "conv-1"), [{ kind: "terminal", id: "t1" }], "proj-1");
    await flush();

    _resetAssistantPaneCreationsForTests();
    attachAssistantPaneCreationPersistence(disk.persistence);
    admitRestoredAssistantPanes("proj-1", [byHelp("t1")], new Set(["conv-1"]));
    const second = new ResourceOwnershipLedger(assistantPaneCreationObserver);
    attachAssistantPaneCreationLedger(second);

    expect(second.get(bindHelp(second, "help-b", "conv-1"), "terminal", "t1")).toBeDefined();
  });

  it("keeps the local relay's creations too, with when its conversation last called", async () => {
    const disk = makeDisk();
    const first = startRun(disk);
    first.record(
      bindLocalRelay(first, "help-a", "conv-1"),
      [{ kind: "terminal", id: "t1" }],
      "proj-2"
    );
    await flush();
    expect(disk.read().t1).toEqual({
      scope: "localRelay",
      conversationId: "conv-1",
      projectId: "proj-2",
      seenAt: T0,
      lastCallAt: T0,
    });

    const second = startRun(disk);
    expect(keptLocalRelayConversations()).toEqual([{ conversationId: "conv-1", usedAt: T0 }]);
    admitRestoredAssistantPanes("proj-2", [byRelay("t1")], new Set(["conv-1"]));
    expect(second.get(bindLocalRelay(second, "help-b", "conv-1"), "terminal", "t1")).toBeDefined();
    // The same conversation's direct help bearer is another holder.
    expect(second.get(bindHelp(second, "help-b", "conv-1"), "terminal", "t1")).toBeUndefined();
  });

  it("keeps nothing for a bare bearer, a worktree or an unknown project", async () => {
    const disk = makeDisk();
    const ledger = startRun(disk);
    const bare = helpOwnershipPrincipal("help-x");
    ledger.bindPrincipal("s-x", bare);
    ledger.record(principalOwnerKey(bare), [{ kind: "terminal", id: "unbound" }], "proj-1");
    const owner = bindHelp(ledger, "help-a", "conv-1");
    ledger.record(owner, [{ kind: "terminal", id: "nowhere" }]);
    ledger.record(owner, [{ kind: "worktree", id: "/tmp/wt" }], "proj-1");
    ledger.record(owner, [{ kind: "terminal", id: "kept" }], "proj-1");
    await flush();

    expect(Object.keys(disk.read())).toEqual(["kept"]);
  });

  it("keeps another machine's relay creations under the sender its Shell proved (#18314)", async () => {
    const disk = makeDisk();
    const first = startRun(disk);
    first.record(
      bindRemoteRelay(first, SHELL_A, "help-a", "conv-r"),
      [{ kind: "terminal", id: "wb0954-u3041" }],
      "proj-1"
    );
    await flush();
    expect(disk.read()["wb0954-u3041"]).toEqual({
      scope: "remoteRelay",
      senderId: SHELL_A,
      conversationId: "conv-r",
      projectId: "proj-1",
      seenAt: T0,
      lastCallAt: T0,
    });

    const second = startRun(disk);
    expect(keptRemoteRelayConversations()).toEqual([
      { senderId: SHELL_A, conversationId: "conv-r", usedAt: T0 },
    ]);
    expect(keptLocalRelayConversations()).toEqual([]);
    // No lane pointer here names another machine's conversation.
    admitRestoredAssistantPanes("proj-1", [byRelay("wb0954-u3041")], new Set());

    // Another Shell naming the same conversation, or this machine's own relay, gets nothing.
    expect(
      second.get(bindRemoteRelay(second, SHELL_B, "help-x", "conv-r"), "terminal", "wb0954-u3041")
    ).toBeUndefined();
    expect(
      second.get(bindLocalRelay(second, "help-y", "conv-r"), "terminal", "wb0954-u3041")
    ).toBeUndefined();
    expect(
      second.get(bindRemoteRelay(second, SHELL_A, "help-b", "conv-r"), "terminal", "wb0954-u3041")
    ).toBeDefined();
  });

  it("holds another machine's conversation for its own day, apart from any other sender's", async () => {
    const disk = makeDisk();
    const first = startRun(disk);
    first.record(
      bindRemoteRelay(first, SHELL_A, "help-a", "conv-r"),
      [{ kind: "terminal", id: "a1" }],
      "proj-1"
    );
    first.record(
      bindRemoteRelay(first, SHELL_B, "help-b", "conv-r"),
      [{ kind: "terminal", id: "b1" }],
      "proj-1"
    );
    await flush();
    vi.setSystemTime(T0 + LOCAL_RELAY_CONVERSATION_RETENTION_MS - 60_000);
    // Only Shell B calls again: its day moves, Shell A's doesn't.
    noteRemoteRelayCall(SHELL_B, "conv-r");
    // This machine's own relay under the same conversation id moves neither.
    noteLocalRelayCall("conv-r");
    await flush();
    vi.setSystemTime(T0 + LOCAL_RELAY_CONVERSATION_RETENTION_MS + 60_000);

    const second = startRun(disk);
    admitRestoredAssistantPanes("proj-1", [byRelay("a1"), byRelay("b1")], new Set());
    await flush();

    expect(
      second.get(bindRemoteRelay(second, SHELL_A, "help-c", "conv-r"), "terminal", "a1")
    ).toBeUndefined();
    expect(
      second.get(bindRemoteRelay(second, SHELL_B, "help-d", "conv-r"), "terminal", "b1")
    ).toBeDefined();
    expect(Object.keys(disk.read())).toEqual(["b1"]);
  });

  it("gives back no remote pane another surface launched under the id", async () => {
    const disk = makeDisk();
    const first = startRun(disk);
    first.record(
      bindRemoteRelay(first, SHELL_A, "help-a", "conv-r"),
      [{ kind: "terminal", id: "t1" }],
      "proj-1"
    );
    await flush();

    const second = startRun(disk);
    admitRestoredAssistantPanes("proj-1", [byHelp("t1")], new Set());
    await flush();
    expect(
      second.get(bindRemoteRelay(second, SHELL_A, "help-b", "conv-r"), "terminal", "t1")
    ).toBeUndefined();
    expect(disk.read()).toEqual({});
  });

  it("caps other machines' records apart from this machine's own", async () => {
    const local = { scope: "help", conversationId: "c", projectId: "p", seenAt: T0 - 10_000 };
    const remote = {
      scope: "remoteRelay",
      senderId: SHELL_A,
      conversationId: "c",
      projectId: "p",
      lastCallAt: T0,
    };
    const many: Record<string, unknown> = { mine: local };
    // Newest first, across two Shells: the cap is all other machines' together, oldest first.
    for (let i = MAX_STORED_ASSISTANT_PANE_CREATIONS + 4; i >= 0; i--) {
      many[`r${i}`] = {
        ...remote,
        senderId: i % 2 === 0 ? SHELL_A : SHELL_B,
        seenAt: T0 - (MAX_STORED_ASSISTANT_PANE_CREATIONS + 5 - i),
      };
    }
    const disk = makeDisk(many);
    startRun(disk);
    await flush();
    const kept = Object.keys(disk.read());
    expect(kept).toContain("mine");
    const remoteKept = kept.filter((id) => id.startsWith("r"));
    expect(remoteKept).toHaveLength(MAX_STORED_ASSISTANT_PANE_CREATIONS);
    expect(remoteKept.sort()).toEqual(
      Array.from({ length: MAX_STORED_ASSISTANT_PANE_CREATIONS }, (_, i) => `r${i + 5}`).sort()
    );
  });

  it("keeps a bearer's creations once it binds its conversation", async () => {
    const disk = makeDisk();
    const ledger = startRun(disk);
    const principal = helpOwnershipPrincipal("help-a");
    ledger.bindPrincipal("s-a", principal);
    ledger.record(principalOwnerKey(principal), [{ kind: "terminal", id: "t1" }], "proj-1");
    ledger.attachConversation(principal, helpConversationKey("conv-1"));
    await flush();

    expect(disk.read().t1).toMatchObject({ scope: "help", conversationId: "conv-1" });
  });

  it("gives back only panes the hydrate of the same project hands back, for a conversation a lane names", async () => {
    const disk = makeDisk();
    const first = startRun(disk);
    const owner = bindHelp(first, "help-a", "conv-1");
    first.record(owner, [{ kind: "terminal", id: "t1" }], "proj-1");
    first.record(owner, [{ kind: "terminal", id: "t2" }], "proj-1");
    first.record(
      bindHelp(first, "help-z", "conv-gone"),
      [{ kind: "terminal", id: "t3" }],
      "proj-1"
    );
    await flush();

    const second = startRun(disk);
    const resumed = bindHelp(second, "help-b", "conv-1");
    admitRestoredAssistantPanes("proj-2", [byHelp("t1")], new Set(["conv-1"]));
    expect(second.get(resumed, "terminal", "t1")).toBeUndefined();
    admitRestoredAssistantPanes("proj-1", [byHelp("t2"), byHelp("t3")], new Set(["conv-1"]));
    await flush();

    expect(second.get(resumed, "terminal", "t2")).toBeDefined();
    expect(second.get(resumed, "terminal", "t1")).toBeUndefined();
    expect(second.get(bindHelp(second, "help-y", "conv-gone"), "terminal", "t3")).toBeUndefined();
    // The conversation no lane named is gone from disk; the pane not handed back stays kept.
    expect(Object.keys(disk.read()).sort()).toEqual(["t1", "t2"]);
  });

  it("lets any creation under the id in a later run end the kept record, even one that records nothing", async () => {
    const disk = makeDisk();
    const first = startRun(disk);
    const owner = bindHelp(first, "help-a", "conv-1");
    first.record(owner, [{ kind: "terminal", id: "t1" }], "proj-1");
    first.record(owner, [{ kind: "terminal", id: "t2" }], "proj-1");
    first.record(owner, [{ kind: "terminal", id: "t3" }], "proj-1");
    await flush();

    const second = startRun(disk);
    const other = helpOwnershipPrincipal("help-other");
    second.bindPrincipal("s-other", other);
    second.record(principalOwnerKey(other), [{ kind: "terminal", id: "t1" }], "proj-1");
    second.revokePrincipal(other);
    second.record(principalOwnerKey(other), [{ kind: "terminal", id: "t2" }], "proj-1");
    second.supersedeRestored([{ kind: "terminal", id: "t3" }], "proj-1");
    admitRestoredAssistantPanes(
      "proj-1",
      [byHelp("t1"), byHelp("t2"), byHelp("t3")],
      new Set(["conv-1"])
    );
    await flush();

    const resumed = bindHelp(second, "help-b", "conv-1");
    expect(second.get(resumed, "terminal", "t1")).toBeUndefined();
    expect(second.get(resumed, "terminal", "t2")).toBeUndefined();
    expect(second.get(resumed, "terminal", "t3")).toBeUndefined();
    expect(disk.read()).toEqual({});
  });

  it("never lets a later hydrate put back a record this run released", async () => {
    const disk = makeDisk();
    const first = startRun(disk);
    first.record(bindHelp(first, "help-a", "conv-1"), [{ kind: "terminal", id: "t1" }], "proj-1");
    await flush();

    const second = startRun(disk);
    const resumed = bindHelp(second, "help-b", "conv-1");
    admitRestoredAssistantPanes("proj-1", [byHelp("t1")], new Set(["conv-1"]));
    const record = second.get(resumed, "terminal", "t1");
    second.release(resumed, "terminal", "t1", record);
    admitRestoredAssistantPanes("proj-1", [byHelp("t1")], new Set(["conv-1"]));
    await flush();

    expect(second.get(resumed, "terminal", "t1")).toBeUndefined();
    expect(disk.read()).toEqual({});
  });

  it("forgets a conversation's records, given back or not, when its lane can't resume it", async () => {
    const disk = makeDisk();
    const first = startRun(disk);
    const owner = bindHelp(first, "help-a", "conv-1");
    first.record(owner, [{ kind: "terminal", id: "t1" }], "proj-1");
    first.record(owner, [{ kind: "terminal", id: "t2" }], "proj-2");
    await flush();

    const second = startRun(disk);
    admitRestoredAssistantPanes("proj-1", [byHelp("t1")], new Set(["conv-1"]));
    second.forgetConversation(helpConversationKey("conv-1"));
    await flush();

    expect(disk.read()).toEqual({});
    admitRestoredAssistantPanes("proj-2", [byHelp("t2")], new Set(["conv-1"]));
    expect(second.get(bindHelp(second, "help-b", "conv-1"), "terminal", "t2")).toBeUndefined();
  });

  it("lets nothing the quit tears down end a kept record, while a creation then is still kept", async () => {
    const disk = makeDisk();
    const ledger = startRun(disk);
    const help = bindHelp(ledger, "help-a", "conv-1");
    ledger.record(help, [{ kind: "terminal", id: "t1" }], "proj-1");
    const relay = relayOwnershipPrincipal("local", "help-a");
    ledger.bindPrincipal("r-a", relay);
    ledger.attachConversation(relay, relayConversationKey("local", "conv-1"));
    ledger.record(principalOwnerKey(relay), [{ kind: "terminal", id: "t2" }], "proj-2");
    await flush();

    beginAssistantPaneCreationQuit();
    ledger.revokePrincipal(relay, { dropUnboundConversation: true });
    ledger.forgetConversation(helpConversationKey("conv-1"));
    forgetTrashedAssistantPane("t1");
    const late = bindHelp(ledger, "help-late", "conv-late");
    ledger.record(late, [{ kind: "terminal", id: "t3" }], "proj-1");
    await flush();

    expect(Object.keys(disk.read()).sort()).toEqual(["t1", "t2", "t3"]);
  });

  it("drops a pane the person trashed", async () => {
    const disk = makeDisk();
    const ledger = startRun(disk);
    ledger.record(bindHelp(ledger, "help-a", "conv-1"), [{ kind: "terminal", id: "t1" }], "proj-1");
    await flush();

    forgetTrashedAssistantPane("t1");
    await flush();
    expect(disk.read()).toEqual({});
  });

  it("ends a given-back record when a plugin launches a pane under the id", async () => {
    const disk = makeDisk();
    const first = startRun(disk);
    first.record(bindHelp(first, "help-a", "conv-1"), [{ kind: "terminal", id: "t1" }], "proj-1");
    await flush();

    const second = startRun(disk);
    const resumed = bindHelp(second, "help-b", "conv-1");
    admitRestoredAssistantPanes("proj-1", [byHelp("t1")], new Set(["conv-1"]));
    supersedeByPluginLaunch(
      "agent.launch",
      { ok: true, result: { launched: true, terminalId: "t1" } },
      "proj-1"
    );
    await flush();

    expect(second.get(resumed, "terminal", "t1")).toBeUndefined();
    expect(isKeptAssistantPane("t1")).toBe(false);
    expect(disk.read()).toEqual({});
  });

  it("reports kept ids as in use until they are let go", async () => {
    const disk = makeDisk();
    const ledger = startRun(disk);
    const owner = bindHelp(ledger, "help-a", "conv-1");
    ledger.record(owner, [{ kind: "terminal", id: "t1" }], "proj-1");
    expect(isKeptAssistantPane("t1")).toBe(true);
    ledger.release(owner, "terminal", "t1");
    expect(isKeptAssistantPane("t1")).toBe(false);
  });

  it("gives back no local relay pane whose conversation's day ran out, and keeps it fresh while it calls", async () => {
    const disk = makeDisk();
    const first = startRun(disk);
    first.record(
      bindLocalRelay(first, "help-a", "conv-1"),
      [{ kind: "terminal", id: "t1" }],
      "proj-1"
    );
    first.record(
      bindLocalRelay(first, "help-b", "conv-2"),
      [{ kind: "terminal", id: "t2" }],
      "proj-1"
    );
    await flush();
    vi.setSystemTime(T0 + LOCAL_RELAY_CONVERSATION_RETENTION_MS - 60_000);
    noteLocalRelayCall("conv-2");
    await flush();
    vi.setSystemTime(T0 + LOCAL_RELAY_CONVERSATION_RETENTION_MS + 60_000);

    const second = startRun(disk);
    admitRestoredAssistantPanes(
      "proj-1",
      [byRelay("t1"), byRelay("t2")],
      new Set(["conv-1", "conv-2"])
    );

    expect(
      second.get(bindLocalRelay(second, "help-c", "conv-1"), "terminal", "t1")
    ).toBeUndefined();
    expect(second.get(bindLocalRelay(second, "help-d", "conv-2"), "terminal", "t2")).toBeDefined();
  });

  it("drops malformed, expired and future records on load, and holds the cap", async () => {
    const valid = { scope: "help", conversationId: "c", projectId: "p", seenAt: T0 };
    const disk = makeDisk({
      ok: valid,
      badScope: { ...valid, scope: "remote" },
      noProject: { ...valid, projectId: "" },
      expired: { ...valid, seenAt: T0 - STORED_ASSISTANT_PANE_CREATION_TTL_MS - 1 },
      future: { ...valid, seenAt: T0 + 10 * 60_000 },
      relayNoCall: { ...valid, scope: "localRelay" },
      remoteNoSender: { ...valid, scope: "remoteRelay", lastCallAt: T0 },
      remoteAsLocal: { ...valid, scope: "remoteRelay", senderId: "local", lastCallAt: T0 },
      remoteNoCall: { ...valid, scope: "remoteRelay", senderId: SHELL_A },
      notAnObject: "x",
    });
    startRun(disk);
    await flush();
    expect(Object.keys(disk.read())).toEqual(["ok"]);

    const many: Record<string, unknown> = {};
    for (let i = 0; i < MAX_STORED_ASSISTANT_PANE_CREATIONS + 5; i++) {
      many[`t${i}`] = { ...valid, seenAt: T0 - (MAX_STORED_ASSISTANT_PANE_CREATIONS + 5 - i) };
    }
    const crowded = makeDisk(many);
    startRun(crowded);
    await flush();
    const kept = Object.keys(crowded.read());
    expect(kept).toHaveLength(MAX_STORED_ASSISTANT_PANE_CREATIONS);
    expect(kept).not.toContain("t0");
  });

  it("writes once for every change one ledger operation makes", async () => {
    const disk = makeDisk();
    const ledger = startRun(disk);
    const owner = bindHelp(ledger, "help-a", "conv-1");
    ledger.record(
      owner,
      [
        { kind: "terminal", id: "t1" },
        { kind: "terminal", id: "t2" },
        { kind: "terminal", id: "t3" },
      ],
      "proj-1"
    );
    await flush();
    expect(disk.save).toHaveBeenCalledTimes(1);
    expect(Object.keys(disk.read()).sort()).toEqual(["t1", "t2", "t3"]);
  });

  it("gives back nothing for a pane under the id that another surface launched, and lets the record go", async () => {
    const disk = makeDisk();
    const first = startRun(disk);
    first.record(bindHelp(first, "help-a", "conv-1"), [{ kind: "terminal", id: "t1" }], "proj-1");
    await flush();

    const second = startRun(disk);
    admitRestoredAssistantPanes(
      "proj-1",
      [{ id: "t1", spawnedBy: "palette" }],
      new Set(["conv-1"])
    );
    await flush();

    expect(second.get(bindHelp(second, "help-b", "conv-1"), "terminal", "t1")).toBeUndefined();
    expect(disk.read()).toEqual({});
  });

  it("applies a creation or trash seen before the records load once they do", async () => {
    const disk = makeDisk();
    const first = startRun(disk);
    const owner = bindHelp(first, "help-a", "conv-1");
    for (const id of ["t1", "t2", "t3"]) {
      first.record(owner, [{ kind: "terminal", id }], "proj-1");
    }
    await flush();

    _resetAssistantPaneCreationsForTests();
    supersedeAssistantPane("t1", "proj-1");
    supersedeAssistantPane("t2", "proj-9");
    forgetTrashedAssistantPane("t3");
    attachAssistantPaneCreationPersistence(disk.persistence);
    await flush();

    expect(Object.keys(disk.read())).toEqual(["t2"]);
  });

  it("drops what a conversation let go before the records load, whatever it calls after (#18314)", async () => {
    const disk = makeDisk();
    const first = startRun(disk);
    first.record(
      bindRemoteRelay(first, SHELL_A, "help-a", "conv-r"),
      [{ kind: "terminal", id: "a1" }],
      "proj-1"
    );
    first.record(
      bindRemoteRelay(first, SHELL_B, "help-b", "conv-r"),
      [{ kind: "terminal", id: "b1" }],
      "proj-1"
    );
    await flush();

    _resetAssistantPaneCreationsForTests();
    const second = new ResourceOwnershipLedger(assistantPaneCreationObserver);
    noteRemoteRelayCall(SHELL_A, "conv-r", T0 + 60_000);
    second.forgetConversation(relayConversationKey(SHELL_A, "conv-r"));
    noteRemoteRelayCall(SHELL_A, "conv-r", T0 + 120_000);
    attachAssistantPaneCreationPersistence(disk.persistence);
    await flush();

    expect(Object.keys(disk.read())).toEqual(["b1"]);
    expect(keptRemoteRelayConversations()).toEqual([
      { senderId: SHELL_B, conversationId: "conv-r", usedAt: T0 },
    ]);
  });

  it("lets a pane no one recorded end only what an earlier run kept, and only in its workspace", async () => {
    const disk = makeDisk();
    const first = startRun(disk);
    const owner = bindHelp(first, "help-a", "conv-1");
    first.record(owner, [{ kind: "terminal", id: "t1" }], "proj-1");
    await flush();

    const second = startRun(disk);
    const resumed = bindHelp(second, "help-b", "conv-1");
    admitRestoredAssistantPanes("proj-1", [byHelp("t1")], new Set(["conv-1"]));
    second.record(resumed, [{ kind: "terminal", id: "t5" }], "proj-1");
    supersedeByPluginLaunch("agent.launch", { ok: true, result: { terminalId: "t1" } }, "proj-2");
    supersedeByPluginLaunch("agent.launch", { ok: true, result: { terminalId: "t5" } }, "proj-1");
    supersedeByPluginLaunch("terminal.new", { ok: true, result: { terminalId: "t1" } }, "proj-1");
    await flush();

    expect(second.get(resumed, "terminal", "t1")).toBeDefined();
    expect(second.get(resumed, "terminal", "t5")).toBeDefined();
    expect(Object.keys(disk.read()).sort()).toEqual(["t1", "t5"]);

    second.supersedeRestored([{ kind: "terminal", id: "t1" }], "proj-1");
    await flush();
    expect(second.get(resumed, "terminal", "t1")).toBeUndefined();
    expect(second.creatorOf("terminal", "t1")).toBeUndefined();
    expect(Object.keys(disk.read())).toEqual(["t5"]);
  });

  it("gives nothing back over a terminal the person handed to a pane", async () => {
    const disk = makeDisk();
    const first = startRun(disk);
    first.record(bindHelp(first, "help-a", "conv-1"), [{ kind: "terminal", id: "t1" }], "proj-1");
    await flush();

    _resetAssistantPaneCreationsForTests();
    const ledger = new ResourceOwnershipLedger(assistantPaneCreationObserver);
    const handOvers = new TerminalAdoptionLedger();
    attachAssistantPaneCreationPersistence(disk.persistence);
    attachAssistantPaneCreationLedger(assistantPaneCreationLedgerFor(ledger, handOvers));
    handOvers.adopt({ terminalId: "t1", orchestratorPaneId: "pane-o", principalId: "pane-p" });
    admitRestoredAssistantPanes("proj-1", [byHelp("t1")], new Set(["conv-1"]));

    expect(ledger.creatorOf("terminal", "t1")).toBeUndefined();
  });

  it("holds one last-call time per relay conversation, written at least every step and at the quit", async () => {
    const disk = makeDisk();
    const first = startRun(disk);
    const owner = bindLocalRelay(first, "help-a", "conv-1");
    first.record(owner, [{ kind: "terminal", id: "p" }], "proj-1");
    vi.setSystemTime(T0 + 9 * 60_000);
    first.record(owner, [{ kind: "terminal", id: "q" }], "proj-1");
    await flush();
    noteLocalRelayCall("conv-1", T0 + 12 * 60_000);
    await flush();
    // Under a step since the last write: held, not written.
    expect(disk.read().p.lastCallAt).toBe(T0 + 9 * 60_000);
    beginAssistantPaneCreationQuit();
    expect(disk.read().p.lastCallAt).toBe(T0 + 12 * 60_000);
    expect(disk.read().q.lastCallAt).toBe(T0 + 12 * 60_000);

    vi.setSystemTime(T0 + LOCAL_RELAY_CONVERSATION_RETENTION_MS + 5 * 60_000);
    const second = startRun(disk);
    expect(keptLocalRelayConversations()).toEqual([
      { conversationId: "conv-1", usedAt: T0 + 12 * 60_000 },
    ]);
    admitRestoredAssistantPanes("proj-1", [byRelay("p"), byRelay("q")], new Set(["conv-1"]));
    const resumed = bindLocalRelay(second, "help-b", "conv-1");
    expect(second.get(resumed, "terminal", "p")).toBeDefined();
    expect(second.get(resumed, "terminal", "q")).toBeDefined();
  });

  it("drops what creations before the load name only in the workspaces they ran in", async () => {
    const disk = makeDisk();
    const first = startRun(disk);
    first.record(bindHelp(first, "help-a", "conv-1"), [{ kind: "terminal", id: "t1" }], "proj-3");
    await flush();

    _resetAssistantPaneCreationsForTests();
    supersedeAssistantPane("t1", "proj-1");
    supersedeAssistantPane("t1", "proj-2");
    attachAssistantPaneCreationPersistence(disk.persistence);
    await flush();

    expect(Object.keys(disk.read())).toEqual(["t1"]);
  });

  it("ends a given-back record when a later hydrate shows another surface's pane under the id", async () => {
    const disk = makeDisk();
    const first = startRun(disk);
    first.record(bindHelp(first, "help-a", "conv-1"), [{ kind: "terminal", id: "t1" }], "proj-1");
    await flush();

    const second = startRun(disk);
    const resumed = bindHelp(second, "help-b", "conv-1");
    admitRestoredAssistantPanes("proj-1", [byHelp("t1")], new Set(["conv-1"]));
    expect(second.get(resumed, "terminal", "t1")).toBeDefined();
    admitRestoredAssistantPanes(
      "proj-1",
      [{ id: "t1", spawnedBy: "palette" }],
      new Set(["conv-1"])
    );
    await flush();

    expect(second.get(resumed, "terminal", "t1")).toBeUndefined();
    expect(disk.read()).toEqual({});
  });

  it("leaves a record this run made to the ledger, whatever an older snapshot of the id says", async () => {
    const disk = makeDisk();
    const ledger = startRun(disk);
    const owner = bindHelp(ledger, "help-a", "conv-1");
    ledger.record(owner, [{ kind: "terminal", id: "t1" }], "proj-1");
    await flush();

    admitRestoredAssistantPanes(
      "proj-1",
      [{ id: "t1", spawnedBy: "palette" }],
      new Set(["conv-1"])
    );
    await flush();

    expect(ledger.get(owner, "terminal", "t1")).toBeDefined();
    expect(Object.keys(disk.read())).toEqual(["t1"]);
  });

  it("gives nothing back while the id runs in another project, and keeps the record for later", async () => {
    const disk = makeDisk();
    const first = startRun(disk);
    first.record(bindHelp(first, "help-a", "conv-1"), [{ kind: "terminal", id: "t1" }], "proj-1");
    first.record(bindHelp(first, "help-a", "conv-1"), [{ kind: "terminal", id: "t2" }], "proj-1");
    await flush();

    _resetAssistantPaneCreationsForTests();
    const second = new ResourceOwnershipLedger(assistantPaneCreationObserver);
    attachAssistantPaneCreationPersistence(disk.persistence);
    attachAssistantPaneCreationLedger(
      assistantPaneCreationLedgerFor(second, new TerminalAdoptionLedger(), (id) =>
        id === "t1" ? "proj-other" : id === "t2" ? "proj-1" : null
      )
    );
    admitRestoredAssistantPanes("proj-1", [byHelp("t1"), byHelp("t2")], new Set(["conv-1"]));
    const resumed = bindHelp(second, "help-b", "conv-1");
    await flush();

    expect(second.get(resumed, "terminal", "t1")).toBeUndefined();
    expect(second.get(resumed, "terminal", "t2")).toBeDefined();
    expect(Object.keys(disk.read()).sort()).toEqual(["t1", "t2"]);
  });

  it("ends a given-back record when another surface's pane shows up under it, kept on disk or not", async () => {
    const disk = makeDisk();
    const first = startRun(disk);
    first.record(bindHelp(first, "help-a", "conv-1"), [{ kind: "terminal", id: "t1" }], "proj-1");
    await flush();

    const second = startRun(disk);
    const resumed = bindHelp(second, "help-b", "conv-1");
    admitRestoredAssistantPanes("proj-1", [byHelp("t1")], new Set(["conv-1"]));
    // No longer kept on disk (crowded out, say), still given back in this run.
    forgetTrashedAssistantPane("t1");
    admitRestoredAssistantPanes(
      "proj-1",
      [{ id: "t1", spawnedBy: "palette" }],
      new Set(["conv-1"])
    );

    expect(second.get(resumed, "terminal", "t1")).toBeUndefined();
  });

  it("lets an early relay call keep a conversation only if it came back within its day", async () => {
    const disk = makeDisk();
    const first = startRun(disk);
    first.record(
      bindLocalRelay(first, "help-a", "conv-1"),
      [{ kind: "terminal", id: "t1" }],
      "proj-1"
    );
    await flush();

    vi.setSystemTime(T0 + LOCAL_RELAY_CONVERSATION_RETENTION_MS + 60 * 60_000);
    _resetAssistantPaneCreationsForTests();
    noteLocalRelayCall("conv-1", T0 + LOCAL_RELAY_CONVERSATION_RETENTION_MS + 60_000);
    attachAssistantPaneCreationPersistence(disk.persistence);
    await flush();

    expect(isKeptAssistantPane("t1")).toBe(false);
    expect(disk.read()).toEqual({});
  });

  it("ends a given-back record, but nothing kept on disk, for a launch whose workspace isn't known", async () => {
    const disk = makeDisk();
    const first = startRun(disk);
    const owner = bindHelp(first, "help-a", "conv-1");
    first.record(owner, [{ kind: "terminal", id: "t1" }], "proj-1");
    first.record(owner, [{ kind: "terminal", id: "t2" }], "proj-1");
    await flush();

    const second = startRun(disk);
    admitRestoredAssistantPanes("proj-1", [byHelp("t1")], new Set(["conv-1"]));
    supersedeByPluginLaunch("agent.launch", { ok: true, result: { terminalId: "t1" } }, null);
    supersedeByPluginLaunch("agent.launch", { ok: true, result: { terminalId: "t2" } }, null);
    await flush();

    expect(second.creatorOf("terminal", "t1")).toBeUndefined();
    expect(Object.keys(disk.read())).toEqual(["t2"]);
  });

  it("lets an early relay call that came back in time keep nothing a day after it", async () => {
    const disk = makeDisk();
    const first = startRun(disk);
    first.record(
      bindLocalRelay(first, "help-a", "conv-1"),
      [{ kind: "terminal", id: "t1" }],
      "proj-1"
    );
    await flush();

    _resetAssistantPaneCreationsForTests();
    noteLocalRelayCall("conv-1", T0 + 60 * 60_000);
    vi.setSystemTime(T0 + LOCAL_RELAY_CONVERSATION_RETENTION_MS + 2 * 60 * 60_000);
    attachAssistantPaneCreationPersistence(disk.persistence);

    expect(isKeptAssistantPane("t1")).toBe(false);
  });

  it("tries a failed write again at the quit, a dropped record included", async () => {
    const disk = makeDisk();
    const ledger = startRun(disk);
    const owner = bindHelp(ledger, "help-a", "conv-1");
    ledger.record(owner, [{ kind: "terminal", id: "t1" }], "proj-1");
    await flush();
    disk.save.mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    ledger.release(owner, "terminal", "t1");
    await flush();
    expect(Object.keys(disk.read())).toEqual(["t1"]);

    beginAssistantPaneCreationQuit();

    expect(disk.read()).toEqual({});
  });

  it("counts a relay call made before the records load", async () => {
    const disk = makeDisk();
    const first = startRun(disk);
    first.record(
      bindLocalRelay(first, "help-a", "conv-1"),
      [{ kind: "terminal", id: "t1" }],
      "proj-1"
    );
    await flush();

    vi.setSystemTime(T0 + LOCAL_RELAY_CONVERSATION_RETENTION_MS + 60_000);
    _resetAssistantPaneCreationsForTests();
    noteLocalRelayCall("conv-1", T0 + LOCAL_RELAY_CONVERSATION_RETENTION_MS - 60_000);
    attachAssistantPaneCreationPersistence(disk.persistence);

    expect(isKeptAssistantPane("t1")).toBe(true);
    expect(keptLocalRelayConversations()).toEqual([
      { conversationId: "conv-1", usedAt: T0 + LOCAL_RELAY_CONVERSATION_RETENTION_MS - 60_000 },
    ]);
    // Ahead of the disk by more than a step, so the load writes it.
    await flush();
    expect(disk.read().t1.lastCallAt).toBe(T0 + LOCAL_RELAY_CONVERSATION_RETENTION_MS - 60_000);
  });

  it("writes a relay call that lands during the quit at once, and retries a failed write there", async () => {
    const disk = makeDisk();
    const ledger = startRun(disk);
    ledger.record(
      bindLocalRelay(ledger, "help-a", "conv-1"),
      [{ kind: "terminal", id: "t1" }],
      "proj-1"
    );
    await flush();
    disk.save.mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    noteLocalRelayCall("conv-1", T0 + 11 * 60_000);
    await flush();
    expect(disk.read().t1.lastCallAt).toBe(T0);

    beginAssistantPaneCreationQuit();
    expect(disk.read().t1.lastCallAt).toBe(T0 + 11 * 60_000);
    noteLocalRelayCall("conv-1", T0 + 12 * 60_000);
    expect(disk.read().t1.lastCallAt).toBe(T0 + 12 * 60_000);
  });

  it("keeps a caller-named creation too once its bearer binds the conversation (#18314)", async () => {
    const disk = makeDisk();
    const ledger = startRun(disk);
    const principal = helpOwnershipPrincipal("help-a");
    ledger.bindPrincipal("s-a", principal);
    ledger.record(principalOwnerKey(principal), [{ kind: "terminal", id: "named" }], "proj-1");
    ledger.attachConversation(principal, helpConversationKey("conv-1"));
    await flush();

    expect(disk.read().named).toMatchObject({ scope: "help", conversationId: "conv-1" });
  });
});

describe("assistant worktree creations kept across a restart (#18318)", () => {
  const WT = "/repo-worktrees/feature";
  /** What sits at each path now, as `readWorktreeIdentity` would read it. */
  let atPath: Map<string, string | null | Error>;

  function makeWorktreeDisk() {
    let saved: unknown;
    let savedWorktrees: unknown;
    const saveWorktrees = vi.fn((records: unknown) => {
      savedWorktrees = JSON.parse(JSON.stringify(records));
    });
    return {
      persistence: {
        load: () => saved,
        save: (records: unknown) => {
          saved = JSON.parse(JSON.stringify(records));
        },
        loadWorktrees: () => savedWorktrees,
        saveWorktrees,
      },
      saveWorktrees,
      worktrees: () => (savedWorktrees ?? {}) as Record<string, Record<string, unknown>>,
    };
  }

  function startWorktreeRun(disk: ReturnType<typeof makeWorktreeDisk>) {
    _resetAssistantPaneCreationsForTests();
    _setWorktreeIdentityReaderForTests(async (worktreeId) => {
      const found = atPath.get(worktreeId) ?? null;
      if (found instanceof Error) throw found;
      return found;
    });
    const ledger = new ResourceOwnershipLedger(assistantPaneCreationObserver);
    attachAssistantPaneCreationPersistence(disk.persistence);
    attachAssistantPaneCreationLedger(
      assistantPaneCreationLedgerFor(ledger, new TerminalAdoptionLedger())
    );
    return ledger;
  }

  const settle = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    atPath = new Map([[WT, "stamp-1"]]);
  });

  afterEach(() => {
    _resetAssistantPaneCreationsForTests();
    vi.useRealTimers();
  });

  /** Run one creates the worktree under a help conversation; run two resumes it. */
  async function createdBeforeRestart(disk = makeWorktreeDisk()) {
    const first = startWorktreeRun(disk);
    first.record(bindHelp(first, "help-a", "conv-1"), [{ kind: "worktree", id: WT }], "proj-1");
    await settle();
    const second = startWorktreeRun(disk);
    const owner = bindHelp(second, "help-b", "conv-1");
    return { disk, second, owner };
  }

  it("gives the conversation that created a worktree it back after the restart", async () => {
    const { disk, second, owner } = await createdBeforeRestart();
    expect(disk.worktrees()[WT]).toEqual({
      scope: "help",
      conversationId: "conv-1",
      projectId: "proj-1",
      seenAt: T0,
      identity: "stamp-1",
    });
    expect(second.get(owner, "worktree", WT)).toBeUndefined();

    vi.setSystemTime(T0 + 1_000);
    expect(await admitKeptWorktree(second.conversationHeldBy(owner), WT)).toBe(true);

    expect(second.get(owner, "worktree", WT)).toMatchObject({ id: WT, workspaceId: "proj-1" });
    await settle();
    // Given back, its 30 days start again.
    expect(disk.worktrees()[WT]?.seenAt).toBe(T0 + 1_000);
    // Released by the delete, it is kept for no later run.
    second.release(owner, "worktree", WT);
    await settle();
    expect(disk.worktrees()).toEqual({});
  });

  it("gives another conversation nothing, and leaves the record for its own", async () => {
    const { disk, second, owner } = await createdBeforeRestart();
    const other = bindHelp(second, "help-c", "conv-2");

    const reads: string[] = [];
    _setWorktreeIdentityReaderForTests(async (worktreeId) => {
      reads.push(worktreeId);
      return "stamp-1";
    });
    atPath.set(WT, null);
    await admitKeptWorktree(second.conversationHeldBy(other), WT);
    await admitKeptWorktree(undefined, WT);

    expect(second.get(other, "worktree", WT)).toBeUndefined();
    expect(second.get(owner, "worktree", WT)).toBeUndefined();
    // Nothing about the path is read, or changed, for another conversation.
    expect(reads).toEqual([]);
    expect(disk.worktrees()[WT]).toBeDefined();
    await admitKeptWorktree(second.conversationHeldBy(owner), WT);
    expect(second.get(owner, "worktree", WT)).toBeDefined();
  });

  it("treats a worktree made again at the path, or one gone, as no one's", async () => {
    for (const now of ["stamp-2", null]) {
      atPath = new Map([[WT, "stamp-1"]]);
      const { disk, second, owner } = await createdBeforeRestart();
      atPath.set(WT, now);

      await admitKeptWorktree(second.conversationHeldBy(owner), WT);
      await settle();

      expect(second.get(owner, "worktree", WT)).toBeUndefined();
      expect(disk.worktrees()).toEqual({});
    }
  });

  it("keeps the record through a read that can't tell, for the next call", async () => {
    const { disk, second, owner } = await createdBeforeRestart();
    atPath.set(WT, new Error("EIO"));

    expect(await admitKeptWorktree(second.conversationHeldBy(owner), WT)).toBe(false);
    expect(second.get(owner, "worktree", WT)).toBeUndefined();
    expect(disk.worktrees()[WT]).toBeDefined();

    atPath.set(WT, "stamp-1");
    expect(await admitKeptWorktree(second.conversationHeldBy(owner), WT)).toBe(true);
    expect(second.get(owner, "worktree", WT)).toBeDefined();

    // Given back, a read that can't tell still refuses its use, and keeps it.
    atPath.set(WT, new Error("EIO"));
    expect(await admitKeptWorktree(second.conversationHeldBy(owner), WT)).toBe(false);
    expect(second.get(owner, "worktree", WT)).toBeDefined();
  });

  it("checks a given-back record against the path even once the disk's cap dropped its row", async () => {
    const { disk, second, owner } = await createdBeforeRestart();
    await admitKeptWorktree(second.conversationHeldBy(owner), WT);
    const crowd = bindHelp(second, "help-z", "conv-z");
    for (let i = 0; i <= MAX_STORED_ASSISTANT_PANE_CREATIONS; i++) {
      vi.setSystemTime(T0 + 10_000 + i);
      atPath.set(`/crowd/${i}`, `crowd-${i}`);
      second.record(crowd, [{ kind: "worktree", id: `/crowd/${i}` }], "proj-1");
    }
    await settle();
    expect(disk.worktrees()[WT]).toBeUndefined();

    atPath.set(WT, "stamp-2");
    expect(await admitKeptWorktree(second.conversationHeldBy(owner), WT)).toBe(false);
    expect(second.get(owner, "worktree", WT)).toBeUndefined();
  });

  it("lets go of this run's record once the worktree at the path is another", async () => {
    const disk = makeWorktreeDisk();
    const ledger = startWorktreeRun(disk);
    const owner = bindHelp(ledger, "help-a", "conv-1");
    ledger.record(owner, [{ kind: "worktree", id: WT }], "proj-1");
    await settle();
    atPath.set(WT, "stamp-2");

    expect(await admitKeptWorktree(ledger.conversationHeldBy(owner), WT)).toBe(false);
    await settle();

    expect(ledger.get(owner, "worktree", WT)).toBeUndefined();
    expect(disk.worktrees()).toEqual({});
  });

  it("keeps nothing for a worktree Daintree didn't stamp, or one replaced before the read", async () => {
    const disk = makeWorktreeDisk();
    const ledger = startWorktreeRun(disk);
    const owner = bindHelp(ledger, "help-a", "conv-1");
    atPath.set("/unstamped", null);
    ledger.record(owner, [{ kind: "worktree", id: "/unstamped" }], "proj-1");
    ledger.record(owner, [{ kind: "worktree", id: WT }], "proj-1");
    // Recorded again by someone else before the first record's read landed.
    const bare = helpOwnershipPrincipal("help-x");
    ledger.bindPrincipal("s-x", bare);
    ledger.record(principalOwnerKey(bare), [{ kind: "worktree", id: WT }], "proj-1");
    await settle();

    expect(disk.worktrees()).toEqual({});
  });

  it("keeps nothing whose conversation ended while its identity was read", async () => {
    const disk = makeWorktreeDisk();
    const ledger = startWorktreeRun(disk);
    let land: (identity: string) => void = () => {};
    _setWorktreeIdentityReaderForTests(
      () =>
        new Promise((resolve) => {
          land = resolve;
        })
    );
    ledger.record(bindHelp(ledger, "help-a", "conv-1"), [{ kind: "worktree", id: WT }], "proj-1");
    ledger.forgetConversation(helpConversationKey("conv-1"));
    land("stamp-1");
    await settle();

    expect(disk.worktrees()).toEqual({});
  });

  it("ends with the conversation, and survives the quit's teardown", async () => {
    const disk = makeWorktreeDisk();
    const ledger = startWorktreeRun(disk);
    const owner = bindHelp(ledger, "help-a", "conv-1");
    ledger.record(owner, [{ kind: "worktree", id: WT }], "proj-1");
    await settle();

    beginAssistantPaneCreationQuit();
    ledger.revokePrincipal(helpOwnershipPrincipal("help-a"));
    ledger.forgetConversation(helpConversationKey("conv-1"));
    await settle();
    expect(disk.worktrees()[WT]).toBeDefined();

    const second = startWorktreeRun(disk);
    second.forgetConversation(helpConversationKey("conv-1"));
    await settle();
    expect(disk.worktrees()).toEqual({});
  });

  it("keeps a remote caller's worktree under the sender its Shell proved, for its day", async () => {
    const disk = makeWorktreeDisk();
    const first = startWorktreeRun(disk);
    first.record(
      bindRemoteRelay(first, SHELL_A, "help-a", "conv-r"),
      [{ kind: "worktree", id: WT }],
      "proj-1"
    );
    await settle();
    expect(disk.worktrees()[WT]).toMatchObject({
      scope: "remoteRelay",
      senderId: SHELL_A,
      lastCallAt: T0,
    });

    const second = startWorktreeRun(disk);
    // A worktree alone keeps the conversation held by the relay.
    expect(keptRemoteRelayConversations()).toEqual([
      { senderId: SHELL_A, conversationId: "conv-r", usedAt: T0 },
    ]);
    const otherShell = bindRemoteRelay(second, SHELL_B, "help-b", "conv-r");
    await admitKeptWorktree(second.conversationHeldBy(otherShell), WT);
    expect(second.get(otherShell, "worktree", WT)).toBeUndefined();
    const owner = bindRemoteRelay(second, SHELL_A, "help-c", "conv-r");
    await admitKeptWorktree(second.conversationHeldBy(owner), WT);
    expect(second.get(owner, "worktree", WT)).toBeDefined();

    // A day without a call ends it at the next load.
    vi.setSystemTime(T0 + LOCAL_RELAY_CONVERSATION_RETENTION_MS + 60_000);
    const third = startWorktreeRun(disk);
    await admitKeptWorktree(
      third.conversationHeldBy(bindRemoteRelay(third, SHELL_A, "help-d", "conv-r")),
      WT
    );
    expect(keptRemoteRelayConversations()).toEqual([]);
    await settle();
    expect(disk.worktrees()).toEqual({});
  });

  it("drops a record whose conversation ended before the records loaded", async () => {
    const disk = makeWorktreeDisk();
    const first = startWorktreeRun(disk);
    first.record(bindHelp(first, "help-a", "conv-1"), [{ kind: "worktree", id: WT }], "proj-1");
    await settle();

    _resetAssistantPaneCreationsForTests();
    assistantPaneCreationObserver.dropped(helpConversationKey("conv-1"));
    attachAssistantPaneCreationPersistence(disk.persistence);
    await settle();

    expect(disk.worktrees()).toEqual({});
  });
});

describe("whose conversation keeps a pane no hydrate has given back yet (#18407)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });

  afterEach(() => {
    _resetAssistantPaneCreationsForTests();
    vi.useRealTimers();
  });

  const resumable = () => true;

  it("names the conversation a record is kept under, for its own project only", async () => {
    const disk = makeDisk();
    const first = startRun(disk);
    first.record(bindHelp(first, "help-a", "conv-1"), [{ kind: "terminal", id: "t1" }], "proj-1");
    await flush();

    const second = startRun(disk);

    expect(second.creatorOf("terminal", "t1")).toBeUndefined();
    expect(keptCreationHolderOf("t1", "proj-1", resumable)).toBe(helpConversationKey("conv-1"));
    expect(keptCreationHolderOf("t1", undefined, resumable)).toBe(helpConversationKey("conv-1"));
    expect(keptCreationHolderOf("t1", "proj-2", resumable)).toBeUndefined();
    expect(keptCreationHolderOf("t-other", "proj-1", resumable)).toBeUndefined();
    // Read from disk and not yet checked against the pointers this launch
    // loaded: only a conversation they could resume holds it.
    expect(keptCreationHolderOf("t1", "proj-1", (id) => id === "conv-2")).toBeUndefined();
  });

  it("asks nothing of the loaded pointers once a hydrate checked the records against them", async () => {
    const disk = makeDisk();
    const first = startRun(disk);
    first.record(bindHelp(first, "help-a", "conv-1"), [{ kind: "terminal", id: "t1" }], "proj-1");
    first.record(bindHelp(first, "help-b", "conv-2"), [{ kind: "terminal", id: "t2" }], "proj-2");
    await flush();

    startRun(disk);
    admitRestoredAssistantPanes("proj-1", [byHelp("t1")], new Set(["conv-2"]));

    // conv-1 no pointer named: dropped. conv-2's record, kept for its own project's hydrate.
    expect(keptCreationHolderOf("t1", "proj-1", resumable)).toBeUndefined();
    expect(keptCreationHolderOf("t2", "proj-2", () => false)).toBe(helpConversationKey("conv-2"));
  });

  it("leaves a hydrated project's panes to the ledger, a row the hydrate didn't hand back included", async () => {
    const disk = makeDisk();
    const first = startRun(disk);
    first.record(bindHelp(first, "help-a", "conv-1"), [{ kind: "terminal", id: "t1" }], "proj-1");
    await flush();

    startRun(disk);
    expect(keptCreationHolderOf("t1", "proj-1", resumable)).toBe(helpConversationKey("conv-1"));
    admitRestoredAssistantPanes("proj-1", [], new Set(["conv-1"]));

    expect(isKeptAssistantPane("t1")).toBe(true);
    expect(keptCreationHolderOf("t1", "proj-1", resumable)).toBeUndefined();
  });

  it("names no relayed conversation whose day ran out, as a restore would give it nothing", async () => {
    const disk = makeDisk();
    const first = startRun(disk);
    first.record(
      bindLocalRelay(first, "help-a", "conv-1"),
      [{ kind: "terminal", id: "t1" }],
      "proj-1"
    );
    first.record(
      bindLocalRelay(first, "help-b", "conv-2"),
      [{ kind: "terminal", id: "t2" }],
      "proj-1"
    );
    await flush();
    vi.setSystemTime(T0 + LOCAL_RELAY_CONVERSATION_RETENTION_MS - 60_000);
    noteLocalRelayCall("conv-2");
    await flush();
    vi.setSystemTime(T0 + LOCAL_RELAY_CONVERSATION_RETENTION_MS + 60_000);

    startRun(disk);

    expect(keptCreationHolderOf("t1", "proj-1", resumable)).toBeUndefined();
    expect(keptCreationHolderOf("t2", "proj-1", resumable)).toBe(
      relayConversationKey("local", "conv-2")
    );
  });

  it("names nothing once the person trashed the pane", async () => {
    const disk = makeDisk();
    const first = startRun(disk);
    first.record(bindHelp(first, "help-a", "conv-1"), [{ kind: "terminal", id: "t1" }], "proj-1");
    await flush();

    startRun(disk);
    forgetTrashedAssistantPane("t1");

    expect(keptCreationHolderOf("t1", "proj-1", resumable)).toBeUndefined();
  });
});
