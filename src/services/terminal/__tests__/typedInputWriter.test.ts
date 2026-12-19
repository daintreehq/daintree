// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { Terminal } from "@xterm/xterm";
import { pasteFrom, trackTypedInput, writerOfEvent } from "../typedInputWriter";

const PERSON = { source: "person" };

describe("trackTypedInput (#18528), against the real xterm", () => {
  const terminals: Terminal[] = [];
  afterEach(() => {
    for (const terminal of terminals.splice(0)) terminal.dispose();
  });

  function observe() {
    const terminal = new Terminal({ allowProposedApi: true });
    terminals.push(terminal);
    const typed = trackTypedInput(terminal);
    const heard: Array<[string, unknown]> = [];
    terminal.onData((data) => heard.push([data, typed.take()]));
    return { terminal, typed, heard };
  }

  it("credits a person with user input and nobody with xterm's own reply", async () => {
    const { terminal, heard } = observe();

    terminal.input("y", true);
    await new Promise<void>((resolve) => terminal.write("\x1b[6n", resolve));
    terminal.input("z", false);
    terminal.input("\r", true);

    expect(heard).toEqual([
      ["y", PERSON],
      ["\x1b[1;1R", undefined],
      ["z", undefined],
      ["\r", PERSON],
    ]);
  });

  it("does not credit a person with input a scripted event made", () => {
    const { terminal, heard } = observe();
    const target = new EventTarget();
    target.addEventListener("go", () => terminal.input("x", true));
    const spy = Object.getOwnPropertyDescriptor(window, "event");
    const scripted = new Event("go");
    Object.defineProperty(window, "event", { configurable: true, value: scripted });
    try {
      target.dispatchEvent(scripted);
    } finally {
      if (spy) Object.defineProperty(window, "event", spy);
      else Reflect.deleteProperty(window, "event");
    }

    expect(scripted.isTrusted).toBe(false);
    expect(heard).toEqual([["x", undefined]]);
  });

  it("credits a paste read after its key press to whoever pressed the key", () => {
    const { terminal, heard } = observe();
    // `paste` clears the textarea an opened terminal has.
    (terminal as Terminal & { _core: { textarea?: HTMLTextAreaElement } })._core.textarea =
      document.createElement("textarea");

    pasteFrom(terminal, "a", undefined);
    pasteFrom(terminal, "b", { source: "person" });
    terminal.paste("c");

    expect(heard).toEqual([
      ["a", undefined],
      ["b", PERSON],
      ["c", PERSON],
    ]);
  });

  it("names nobody once disposed, or on a build without the internal event", () => {
    const { terminal, typed, heard } = observe();
    typed.dispose();
    terminal.input("y", true);
    expect(heard).toEqual([["y", undefined]]);

    const bare = trackTypedInput({} as Terminal);
    expect(bare.take()).toBeUndefined();
    bare.dispose();
  });
});

describe("writerOfEvent (#18528)", () => {
  it("credits only a trusted event to a person", () => {
    expect(writerOfEvent(new MouseEvent("click"))).toBeUndefined();
    expect(writerOfEvent({ isTrusted: true } as Event)).toEqual(PERSON);
  });
});
