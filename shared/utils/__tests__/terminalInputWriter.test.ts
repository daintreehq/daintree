import { describe, expect, it } from "vitest";
import { terminalInputWriterOf } from "../terminalInputWriter.js";

describe("terminalInputWriterOf (#18528)", () => {
  it("keeps only the fields a writer may hold", () => {
    expect(
      terminalInputWriterOf({
        source: "assistant",
        principal: "p",
        broadcast: true,
        text: "secret",
      })
    ).toEqual({ source: "assistant", principal: "p", broadcast: true });
    expect(terminalInputWriterOf({ source: "person", broadcast: false })).toEqual({
      source: "person",
    });
  });

  it("gives a name to an assistant or a plugin only", () => {
    expect(terminalInputWriterOf({ source: "person", principal: "p" })).toEqual({
      source: "person",
    });
    expect(terminalInputWriterOf({ source: "daintree", principal: "p" })).toEqual({
      source: "daintree",
    });
  });

  it.each([
    undefined,
    null,
    "person",
    {},
    { source: "unknown" },
    { source: "Person" },
    { source: "person", principal: "" },
    { source: "person", principal: 1 },
    { source: "plugin", principal: "x".repeat(257) },
  ])("names nobody for %j", (value) => {
    expect(terminalInputWriterOf(value)).toBeUndefined();
  });
});
