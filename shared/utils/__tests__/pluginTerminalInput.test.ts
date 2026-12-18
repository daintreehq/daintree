import { describe, expect, it } from "vitest";
import { pluginTerminalInputEventOf, toPluginTerminalInputEvent } from "../pluginTerminalInput.js";

const CONTEXT = { terminalId: "t1", workspaceId: "p1" };

describe("pluginTerminalInputEventOf (#18528)", () => {
  it("projects only the allowlist, frozen", () => {
    const event = pluginTerminalInputEventOf(
      {
        kind: "submit",
        at: 5,
        data: "secret",
        writer: { source: "assistant", principal: "abc", broadcast: true, sessionId: "secret" },
      },
      CONTEXT
    );
    expect(event).toEqual({
      terminalId: "t1",
      workspaceId: "p1",
      kind: "submit",
      source: "assistant",
      principal: "abc",
      broadcast: true,
      timestamp: 5,
    });
    expect(Object.isFrozen(event)).toBe(true);
  });

  it.each([undefined, null, {}, { source: "admin", principal: "x", broadcast: true }])(
    "reports writer %j as unknown, with nobody's name",
    (writer) => {
      expect(pluginTerminalInputEventOf({ kind: "keys", at: 5, writer }, CONTEXT)).toEqual({
        terminalId: "t1",
        workspaceId: "p1",
        kind: "keys",
        source: "unknown",
        timestamp: 5,
      });
    }
  );

  it("never names a person", () => {
    const writer = { source: "person", principal: "someone" };
    expect(pluginTerminalInputEventOf({ kind: "keys", at: 5, writer }, CONTEXT)).toEqual({
      terminalId: "t1",
      workspaceId: "p1",
      kind: "keys",
      source: "person",
      timestamp: 5,
    });
  });

  it("leaves the workspace off a terminal that has none", () => {
    expect(
      pluginTerminalInputEventOf({ kind: "keys", at: 5 }, { terminalId: "t1", workspaceId: null })
    ).not.toHaveProperty("workspaceId");
  });

  it.each([null, "x", { kind: "typed", at: 5 }, { kind: "keys" }, { kind: "keys", at: NaN }])(
    "drops %j",
    (input) => {
      expect(pluginTerminalInputEventOf(input, CONTEXT)).toBeNull();
    }
  );
});

describe("toPluginTerminalInputEvent (#18528)", () => {
  it("rebuilds an event and nothing else", () => {
    const event = {
      terminalId: "t1",
      kind: "paste",
      source: "plugin",
      principal: "a",
      timestamp: 1,
    };
    expect(toPluginTerminalInputEvent({ ...event, text: "secret" })).toEqual(event);
  });

  it("never lets an unrecognised source through", () => {
    expect(
      toPluginTerminalInputEvent({ terminalId: "t1", kind: "keys", source: "human", timestamp: 1 })
    ).toMatchObject({ source: "unknown" });
    expect(toPluginTerminalInputEvent({ kind: "keys", source: "person", timestamp: 1 })).toBeNull();
  });
});

describe("an Enter on a dialog (#18538)", () => {
  const ON_DIALOG = {
    kind: "submit",
    at: 5,
    writer: { source: "person" },
    dialogBeforeWrite: true,
  };

  it("tells a plugin that may read agent state", () => {
    expect(
      pluginTerminalInputEventOf(ON_DIALOG, { ...CONTEXT, readsAgentState: true })
    ).toMatchObject({ kind: "submit", source: "person", dialogBeforeWrite: true });
  });

  it.each([undefined, false])("tells nothing more to one whose agent:read is %j", (granted) => {
    const event = pluginTerminalInputEventOf(ON_DIALOG, { ...CONTEXT, readsAgentState: granted });
    expect(event).toMatchObject({ kind: "submit", source: "person" });
    expect(event).not.toHaveProperty("dialogBeforeWrite");
  });

  it.each([
    ["a sender that never says", { kind: "submit", at: 5 }],
    ["a value that isn't true", { kind: "submit", at: 5, dialogBeforeWrite: "yes" }],
    ["a write that held no Enter", { kind: "keys", at: 5, dialogBeforeWrite: true }],
  ])("leaves it unknown for %s", (_label, input) => {
    const event = pluginTerminalInputEventOf(input, { ...CONTEXT, readsAgentState: true });
    expect(event).not.toBeNull();
    expect(event).not.toHaveProperty("dialogBeforeWrite");
  });

  it("survives the worker port, and nothing else does", () => {
    const event = pluginTerminalInputEventOf(ON_DIALOG, { ...CONTEXT, readsAgentState: true });
    expect(event).toHaveProperty("dialogBeforeWrite", true);
    expect(toPluginTerminalInputEvent({ ...structuredClone(event), text: "secret" })).toEqual(
      event
    );
    expect(
      toPluginTerminalInputEvent({
        terminalId: "t1",
        kind: "paste",
        dialogBeforeWrite: true,
        timestamp: 1,
      })
    ).not.toHaveProperty("dialogBeforeWrite");
  });
});
