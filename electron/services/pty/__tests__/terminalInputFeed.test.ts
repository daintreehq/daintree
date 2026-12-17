import { afterEach, describe, expect, it, vi } from "vitest";
import { COMPOSER_PROMPT_OWNER } from "../../../../shared/utils/terminalInputProvenance.js";
import {
  assistantInputPrincipal,
  isTerminalInputObserved,
  observeTerminalInput,
  onTerminalInputDemand,
  ownedInputWriter,
  publishTerminalInput,
  type TerminalInputObservation,
} from "../terminalInputFeed.js";

const OBSERVATION: TerminalInputObservation = {
  terminalId: "t1",
  projectId: "p1",
  input: { kind: "submit", writer: { source: "person" }, at: 1 },
};

describe("terminal input feed (#18528)", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    vi.restoreAllMocks();
  });

  it("wants input only while something listens, and says when that changes", () => {
    const demand = vi.fn(() => isTerminalInputObserved());
    cleanups.push(onTerminalInputDemand(demand));
    expect(isTerminalInputObserved()).toBe(false);

    const listener = vi.fn();
    const first = observeTerminalInput(listener);
    const second = observeTerminalInput(listener);
    first();
    first();
    expect(isTerminalInputObserved()).toBe(true);
    second();

    expect(demand.mock.results.map((r) => r.value)).toEqual([true, false]);
  });

  it("keeps delivering past an observer that throws", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const heard = vi.fn();
    cleanups.push(
      observeTerminalInput(() => {
        throw new Error("boom");
      }),
      observeTerminalInput(heard)
    );

    publishTerminalInput(OBSERVATION);

    expect(heard).toHaveBeenCalledWith(OBSERVATION);
  });

  it("names an assistant stably without giving away its ownership key", () => {
    const owner = "session-secret-1";
    expect(assistantInputPrincipal(owner)).toBe(assistantInputPrincipal(owner));
    expect(assistantInputPrincipal(owner)).not.toBe(assistantInputPrincipal("session-secret-2"));
    expect(assistantInputPrincipal(owner)).not.toContain(owner);
  });

  it("reads an owned write as its assistant's, a composer's as a person's, and no owner as nobody's", () => {
    expect(ownedInputWriter("a1")).toEqual({
      source: "assistant",
      principal: assistantInputPrincipal("a1"),
    });
    expect(ownedInputWriter(COMPOSER_PROMPT_OWNER)).toEqual({ source: "person" });
    expect(ownedInputWriter(undefined)).toBeUndefined();
  });
});
