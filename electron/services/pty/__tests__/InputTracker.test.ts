import { describe, it, expect, beforeEach } from "vitest";
import { InputTracker } from "../InputTracker.js";

describe("InputTracker", () => {
  let tracker: InputTracker;

  beforeEach(() => {
    tracker = new InputTracker();
  });

  describe("process", () => {
    it("ignores soft newline sequences", () => {
      const result = tracker.process("\x1b\r", 1000);
      expect(result.kind).toBe("ignored");
    });

    it("ignores focus-in (CSI I) when configured (#8865)", () => {
      const focusTracker = new InputTracker({
        ignoredInputSequences: ["\x1b\r", "\x1b[I", "\x1b[O"],
      });
      const result = focusTracker.process("\x1b[I", 1000);
      expect(result.kind).toBe("ignored");
      expect(focusTracker.lastUserInputAt).toBe(0);
    });

    it("still stamps lastUserInputAt for normal keystrokes after focus events (#8865)", () => {
      const focusTracker = new InputTracker({
        ignoredInputSequences: ["\x1b\r", "\x1b[I", "\x1b[O"],
      });
      focusTracker.process("\x1b[I", 1000);
      focusTracker.process("a", 2000);
      expect(focusTracker.lastUserInputAt).toBe(2000);
    });

    it("returns no-enter for non-enter input", () => {
      const result = tracker.process("abc", 1000);
      expect(result.kind).toBe("no-enter");
    });

    it("returns enter with hadText=false for empty Enter", () => {
      const result = tracker.process("\r", 1000);
      expect(result).toEqual({ kind: "enter", hadText: false });
    });

    it("returns enter with hadText=true after typing", () => {
      tracker.process("abc", 1000);
      const result = tracker.process("\r", 1001);
      expect(result).toEqual({ kind: "enter", hadText: true });
    });

    it("tracks backspace reducing char count", () => {
      tracker.process("abc", 1000);
      tracker.process("\x7f\x7f\x7f", 1001);
      const result = tracker.process("\r", 1002);
      expect(result).toEqual({ kind: "enter", hadText: false });
    });

    it("tracks Ctrl-U clearing input", () => {
      tracker.process("abc", 1000);
      tracker.process("\x15", 1001);
      const result = tracker.process("\r", 1002);
      expect(result).toEqual({ kind: "enter", hadText: false });
    });

    it("handles bracketed paste mode", () => {
      // Start paste
      tracker.process("\x1b[200~hello world\x1b[201~", 1000);
      // The paste content doesn't count as typed characters for the Enter check
      // but the paste itself counts as input
      const result = tracker.process("\r", 1001);
      expect(result).toEqual({ kind: "enter", hadText: true });
    });

    it("exits bracketed paste after timeout", () => {
      tracker.process("\x1b[200~", 1000);
      // Paste timeout is 5000ms — process input after timeout to trigger exit
      tracker.process("x", 7000);
      // After timeout, paste mode exits
      expect(tracker.process("\r", 7001)).toEqual({ kind: "enter", hadText: true });
    });

    it("handles escape sequences in input without counting as text", () => {
      // Arrow key sequence should not count as typed text
      tracker.process("\x1b[A", 1000);
      // Enter after escape-only input should report hadText=false
      const result = tracker.process("\r", 1001);
      expect(result).toEqual({ kind: "enter", hadText: false });
    });

    it("handles partial escape sequences across calls without counting as text", () => {
      tracker.process("\x1b", 1000);
      tracker.process("[A", 1001);
      // Escape sequence was split across calls but should not count as text
      const result = tracker.process("\r", 1002);
      expect(result).toEqual({ kind: "enter", hadText: false });
    });

    it("resets pendingInputChars on Enter", () => {
      tracker.process("abc", 1000);
      tracker.process("\r", 1001);
      // After Enter, chars should be 0
      const result = tracker.process("\r", 1002);
      expect(result).toEqual({ kind: "enter", hadText: false });
    });
  });

  describe("isRecentUserInput", () => {
    it("returns false when no input was sent", () => {
      expect(tracker.isRecentUserInput(1000)).toBe(false);
    });

    it("returns true within echo window", () => {
      tracker.process("a", 1000);
      expect(tracker.isRecentUserInput(1500)).toBe(true);
    });

    it("returns false after echo window expires", () => {
      tracker.process("a", 1000);
      expect(tracker.isRecentUserInput(2500)).toBe(false);
    });
  });

  describe("isLikelyUserEcho", () => {
    it("returns false when no recent input", () => {
      expect(tracker.isLikelyUserEcho("a", 1000)).toBe(false);
    });

    it("returns true for small printable data after recent input", () => {
      tracker.process("a", 1000);
      expect(tracker.isLikelyUserEcho("a", 1100)).toBe(true);
    });

    it("returns false if data contains escape sequences", () => {
      tracker.process("a", 1000);
      expect(tracker.isLikelyUserEcho("\x1b[31m", 1100)).toBe(false);
    });

    it("returns false if data contains newlines", () => {
      tracker.process("a", 1000);
      expect(tracker.isLikelyUserEcho("a\n", 1100)).toBe(false);
    });

    it("returns false for large data", () => {
      tracker.process("a", 1000);
      expect(tracker.isLikelyUserEcho("a".repeat(30), 1100)).toBe(false);
    });

    it("returns false during pending input confirmation", () => {
      tracker.pendingInputUntil = 2000;
      tracker.process("a", 1000);
      expect(tracker.isLikelyUserEcho("a", 1100)).toBe(false);
    });

    it("returns false for control characters", () => {
      tracker.process("a", 1000);
      expect(tracker.isLikelyUserEcho("\x01", 1100)).toBe(false);
    });
  });

  describe("reset", () => {
    it("clears all state", () => {
      tracker.process("abc", 1000);
      tracker.pendingInputUntil = 2000;
      tracker.pendingInputWasNonEmpty = true;
      tracker.reset();
      expect(tracker.lastUserInputAt).toBe(0);
      expect(tracker.pendingInputUntil).toBe(0);
      expect(tracker.pendingInputWasNonEmpty).toBe(false);
    });
  });

  describe("findEscapeSequenceEnd", () => {
    it("returns null for non-escape", () => {
      expect(InputTracker.findEscapeSequenceEnd("abc")).toBeNull();
    });

    it("returns null for incomplete CSI", () => {
      expect(InputTracker.findEscapeSequenceEnd("\x1b[")).toBeNull();
    });

    it("parses CSI sequence", () => {
      expect(InputTracker.findEscapeSequenceEnd("\x1b[A")).toBe(3);
    });

    it("parses OSC sequence with BEL", () => {
      // \x1b ] 0 ; t i t l e \x07 = indices 0-9, end at 10
      expect(InputTracker.findEscapeSequenceEnd("\x1b]0;title\x07")).toBe(10);
    });

    it("parses OSC sequence with ST", () => {
      // \x1b ] 0 ; t i t l e \x1b \ — ST at index 9, end = 9+2 = 11
      expect(InputTracker.findEscapeSequenceEnd("\x1b]0;title\x1b\\")).toBe(11);
    });

    it("parses DCS sequence", () => {
      // \x1b P d a t a \x1b \ = indices 0-7, end at 9 (accounting for the 2-char ST)
      expect(InputTracker.findEscapeSequenceEnd("\x1bPdata\x1b\\")).toBe(8);
    });

    it("parses single-char escape", () => {
      expect(InputTracker.findEscapeSequenceEnd("\x1bM")).toBe(2);
    });
  });
});

describe("InputTracker.pendingTextLength (#18502)", () => {
  it("counts what may still be in the input row since the last Enter", () => {
    const tracker = new InputTracker();
    tracker.process("2", 1);
    expect(tracker.pendingTextLength()).toBe(1);
    tracker.process("\r", 2);
    expect(tracker.pendingTextLength()).toBe(0);

    tracker.process("hello", 3);
    tracker.process("\x7f\x7f", 4);
    expect(tracker.pendingTextLength()).toBe(3);
    tracker.process("\x1b[200~pasted\x1b[201~", 5);
    expect(tracker.pendingTextLength()).toBe(9);
  });

  it("clears on a line kill or Ctrl+C, and keeps the count over a deletion of unknown reach", () => {
    const tracker = new InputTracker();
    tracker.process("Ask Codex to do anything extra", 1);
    // A word erased by Ctrl+W or Option+Backspace: how much is gone isn't known.
    tracker.process("\x17", 2);
    tracker.process("\x1b\x7f", 3);
    expect(tracker.pendingTextLength()).toBe(30);
    tracker.process("\x15", 4);
    expect(tracker.pendingTextLength()).toBe(0);

    tracker.process("draft", 5);
    tracker.process("\x03", 6);
    expect(tracker.pendingTextLength()).toBe(0);
  });
});
