import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DICTATION_VOICE_ID_ATTR,
  globalAssistantHoldsInput,
  noteGlobalAssistantDictationChanged,
  registerGlobalAssistantDictation,
  subscribeGlobalAssistantDictation,
  resolveFocusedGlobalAssistantDictation,
  resolveGlobalAssistantDictation,
} from "../globalAssistantDictation";

const target = (panelId: string) => ({ panelId, surface: "global-assistant" as const });

function inComposer(voiceId: string | null) {
  return {
    closest: (selector: string) =>
      voiceId !== null && selector === `[${DICTATION_VOICE_ID_ATTR}]`
        ? { getAttribute: (name: string) => (name === DICTATION_VOICE_ID_ATTR ? voiceId : null) }
        : null,
  };
}

describe("globalAssistantDictation", () => {
  it("answers from the latest mount, and an older mount's cleanup leaves it", () => {
    const older = registerGlobalAssistantDictation(
      "a",
      () => ({
        ok: false,
        message: "older",
      }),
      () => true
    );
    const newer = registerGlobalAssistantDictation(
      "a",
      () => ({
        ok: true,
        target: target("a"),
        focus: () => {},
      }),
      () => true
    );
    older();
    expect(resolveGlobalAssistantDictation()).toMatchObject({ ok: true });
    newer();
    expect(resolveGlobalAssistantDictation()).toBeNull();
  });

  it("finds only the composer the keyboard is in, and none from elsewhere", () => {
    const offA = registerGlobalAssistantDictation(
      "a",
      () => ({
        ok: true,
        target: target("a"),
        focus: () => {},
      }),
      () => true
    );
    const offB = registerGlobalAssistantDictation(
      "b",
      () => ({
        ok: true,
        target: target("b"),
        focus: () => {},
      }),
      () => true
    );
    expect(resolveFocusedGlobalAssistantDictation(inComposer("a"))).toMatchObject({
      target: { panelId: "a" },
    });
    // A Canopy reply's composer carries a dictation id too, of no global composer.
    expect(resolveFocusedGlobalAssistantDictation(inComposer("reply"))).toBeNull();
    expect(resolveFocusedGlobalAssistantDictation(inComposer(null))).toBeNull();
    expect(resolveFocusedGlobalAssistantDictation(null)).toBeNull();
    offA();
    offB();
  });

  it("reads the keyboard's place from the document when asked with nothing", () => {
    const off = registerGlobalAssistantDictation(
      "a",
      () => ({
        ok: true,
        target: target("a"),
        focus: () => {},
      }),
      () => true
    );
    vi.stubGlobal("document", { activeElement: inComposer("a") });
    expect(resolveFocusedGlobalAssistantDictation()).toMatchObject({ target: { panelId: "a" } });
    vi.stubGlobal("document", { activeElement: inComposer(null) });
    expect(resolveFocusedGlobalAssistantDictation()).toBeNull();
    off();
  });
});

describe("globalAssistantHoldsInput", () => {
  it("holds while any mount under the id can take words, and tells listeners of every change", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeGlobalAssistantDictation(listener);
    let holds = false;
    const refuse = () => ({ ok: false as const, message: "No input." });
    const offReadOnly = registerGlobalAssistantDictation("a", refuse, () => false);
    const offOwner = registerGlobalAssistantDictation("a", refuse, () => holds);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(globalAssistantHoldsInput("a")).toBe(false);

    holds = true;
    noteGlobalAssistantDictationChanged();
    expect(listener).toHaveBeenCalledTimes(3);
    // A read-only mount beside it doesn't hide the one that can.
    expect(globalAssistantHoldsInput("a")).toBe(true);
    expect(globalAssistantHoldsInput("b")).toBe(false);

    offOwner();
    expect(globalAssistantHoldsInput("a")).toBe(false);
    offReadOnly();
    expect(listener).toHaveBeenCalledTimes(5);
    unsubscribe();
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});
