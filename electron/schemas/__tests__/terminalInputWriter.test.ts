import { describe, expect, it } from "vitest";
import { TerminalInPortMessageSchema } from "../../remote/terminal/protocol.js";
import { SubmitFleetPayloadSchema } from "../../remote/metrics/linkMethods.js";

describe("a sender carried between machines (#18528)", () => {
  const write = { type: "write", id: "t1", data: "x" } as const;

  it("travels with the input", () => {
    const writer = { source: "assistant", principal: "abc", broadcast: true };
    expect(TerminalInPortMessageSchema.parse({ ...write, writer })).toEqual({ ...write, writer });
  });

  it("travels with a fleet submit", () => {
    const writer = { source: "person", broadcast: true };
    const submit = { terminalId: "t1", text: "go" };
    expect(SubmitFleetPayloadSchema.parse({ ...submit, writer })).toEqual({ ...submit, writer });
    expect(
      SubmitFleetPayloadSchema.parse({ ...submit, writer: { source: "human" } }).writer
    ).toBeUndefined();
  });

  it("is dropped when malformed, and the input still goes, as nobody's", () => {
    for (const writer of [{ source: "human" }, { source: "person", broadcast: "yes" }, "person"]) {
      const parsed = TerminalInPortMessageSchema.parse({ ...write, writer });
      expect(parsed).toMatchObject(write);
      expect((parsed as { writer?: unknown }).writer).toBeUndefined();
    }
  });

  it("is absent from an older Shell's message, which still parses", () => {
    expect(TerminalInPortMessageSchema.parse(write)).toMatchObject(write);
  });
});
