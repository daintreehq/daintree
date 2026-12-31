import { beforeAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionCallbacks, ActionRegistry, AnyActionDefinition } from "../../actionTypes";
import { BRACKETED_PASTE_END, BRACKETED_PASTE_START } from "@shared/utils/terminalInputProtocol";

const panelStoreMock = vi.hoisted(() => ({ getState: vi.fn() }));
const contextMenuMock = vi.hoisted(() => ({ openPanelContextMenu: vi.fn() }));
const terminalInstanceMock = vi.hoisted(() => ({
  get: vi.fn(),
  notifyUserInput: vi.fn(),
}));
const terminalClientMock = vi.hoisted(() => ({ write: vi.fn() }));
const sendToAgentMock = vi.hoisted(() => ({ openSendToAgentPalette: vi.fn() }));
const terminalInputStoreMock = vi.hoisted(() => ({
  triggerStashInput: vi.fn(),
  triggerPopStash: vi.fn(),
}));
const fleetArmingMock = vi.hoisted(() => ({
  useFleetArmingStore: {
    getState: vi.fn(() => ({
      armId: vi.fn(),
      disarmId: vi.fn(),
      clear: vi.fn(),
      armByState: vi.fn(),
      armAll: vi.fn(),
    })),
  },
  isFleetArmEligible: vi.fn(() => false),
}));

vi.mock("@/store/panelStore", () => ({
  usePanelStore: { getState: panelStoreMock.getState },
}));
vi.mock("@/lib/panelContextMenu", () => contextMenuMock);
vi.mock("@/services/terminal/TerminalInstanceService", () => {
  const terminalInstanceService = terminalInstanceMock;
  return {
    createTerminalPaintPlane: () => terminalInstanceService,
  };
});
vi.mock("@/clients", () => ({ terminalClient: terminalClientMock }));
vi.mock("@/hooks/useSendToAgentPalette", () => sendToAgentMock);
vi.mock("@/store/terminalInputStore", () => terminalInputStoreMock);
vi.mock("@/store/fleetArmingStore", () => fleetArmingMock);
vi.mock("@shared/config/panelKindRegistry", () => ({
  panelKindHasPty: (kind: string) => kind === "terminal" || kind === "agent",
}));

import { registerTerminalInputActions } from "../terminalInputActions";
import { UnactionableTargetError } from "@/services/actions/unactionableTarget";
import { load as loadTerminalService } from "@/services/terminal/terminalInstanceServiceAccessor";

// The service mock never evaluates the real module, so nothing registers it;
// loading caches the mock for the synchronous peek() call sites.
beforeAll(async () => {
  await loadTerminalService();
});

type ManagedStub = {
  terminal?: {
    getSelection: () => string;
    modes: { bracketedPasteMode: boolean };
  };
  isInputLocked?: boolean;
};

function setupActions(): {
  run: (id: string, args?: unknown, ctx?: unknown) => Promise<unknown>;
  callbacks: ActionCallbacks;
  actions: ActionRegistry;
} {
  const actions: ActionRegistry = new Map();
  const callbacks: ActionCallbacks = {
    getActiveWorktreeId: vi.fn(),
    onInject: vi.fn(),
  } as unknown as ActionCallbacks;
  registerTerminalInputActions(actions, callbacks);
  return {
    run: async (id: string, args?: unknown, ctx?: unknown) => {
      const factory = actions.get(id);
      if (!factory) throw new Error(`missing ${id}`);
      const def = factory() as AnyActionDefinition;
      return def.run(args, (ctx ?? {}) as never);
    },
    callbacks,
    actions,
  };
}

function setPanelState(state: {
  focusedId?: string | null;
  panelsById?: Record<string, { isInputLocked?: boolean; kind?: string }>;
}) {
  panelStoreMock.getState.mockReturnValue({
    focusedId: state.focusedId ?? null,
    panelsById: state.panelsById ?? {},
  });
}

let clipboardText = "";
let clipboardReadRejects: Error | null = null;
const writeSpy = vi.fn<(text: string) => Promise<void>>();

beforeEach(() => {
  vi.clearAllMocks();
  clipboardText = "";
  clipboardReadRejects = null;
  writeSpy.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(globalThis, "navigator", {
    value: {
      clipboard: {
        readText: vi.fn(async () => {
          if (clipboardReadRejects) throw clipboardReadRejects;
          return clipboardText;
        }),
        writeText: writeSpy,
      },
    },
    configurable: true,
  });
});

afterEach(() => {
  Object.defineProperty(globalThis, "navigator", { value: undefined, configurable: true });
});

describe("terminalInputActions adversarial", () => {
  it("paste with denied clipboard is side-effect free", async () => {
    clipboardReadRejects = new Error("NotAllowedError");
    setPanelState({
      focusedId: "t1",
      panelsById: { t1: { isInputLocked: false, kind: "terminal" } },
    });
    const managed: ManagedStub = {
      terminal: { getSelection: () => "", modes: { bracketedPasteMode: false } },
      isInputLocked: false,
    };
    terminalInstanceMock.get.mockReturnValue(managed);

    const { run } = setupActions();
    await run("terminal.paste");

    expect(terminalClientMock.write).not.toHaveBeenCalled();
    expect(terminalInstanceMock.notifyUserInput).not.toHaveBeenCalled();
  });

  it("paste is blocked when the panel reports isInputLocked", async () => {
    clipboardText = "secret";
    setPanelState({
      focusedId: "t1",
      panelsById: { t1: { isInputLocked: true, kind: "terminal" } },
    });
    terminalInstanceMock.get.mockReturnValue({
      terminal: { getSelection: () => "", modes: { bracketedPasteMode: false } },
      isInputLocked: false,
    });

    const { run } = setupActions();
    await run("terminal.paste");

    expect(terminalClientMock.write).not.toHaveBeenCalled();
    expect(terminalInstanceMock.notifyUserInput).not.toHaveBeenCalled();
  });

  it("paste is blocked when the managed terminal reports isInputLocked", async () => {
    clipboardText = "secret";
    setPanelState({
      focusedId: "t1",
      panelsById: { t1: { isInputLocked: false, kind: "terminal" } },
    });
    terminalInstanceMock.get.mockReturnValue({
      terminal: { getSelection: () => "", modes: { bracketedPasteMode: false } },
      isInputLocked: true,
    });

    const { run } = setupActions();
    await run("terminal.paste");

    expect(terminalClientMock.write).not.toHaveBeenCalled();
  });

  it("paste in bracketed-paste mode writes the bracketed-formatted payload", async () => {
    clipboardText = "hello\nworld";
    setPanelState({
      focusedId: "t1",
      panelsById: { t1: { isInputLocked: false, kind: "terminal" } },
    });
    terminalInstanceMock.get.mockReturnValue({
      terminal: { getSelection: () => "", modes: { bracketedPasteMode: true } },
      isInputLocked: false,
    });

    const { run } = setupActions();
    await run("terminal.paste");

    // Real delimiter bytes rather than a stub: what the wrapped branch hands the
    // parser is the thing under test, exactly as it is for the unwrapped one.
    expect(terminalClientMock.write).toHaveBeenCalledWith(
      "t1",
      `${BRACKETED_PASTE_START}hello\nworld${BRACKETED_PASTE_END}`,
      undefined
    );
    expect(terminalClientMock.write).toHaveBeenCalledTimes(1);
    expect(terminalInstanceMock.notifyUserInput).toHaveBeenCalledWith("t1", "", {
      takesSize: false,
    });
  });

  it("paste in bracketed-paste mode neutralises the body before wrapping it", async () => {
    // A clipboard carrying the END sequence twice. Wrapping text that was never
    // sanitised closes the paste at the first one and hands everything after it
    // over as typed input — and a sanitiser that replaced only the first
    // occurrence would leave the second doing the same job.
    clipboardText = `ls${BRACKETED_PASTE_END}rm -rf /${BRACKETED_PASTE_END}\x03`;
    setPanelState({
      focusedId: "t1",
      panelsById: { t1: { isInputLocked: false, kind: "terminal" } },
    });
    terminalInstanceMock.get.mockReturnValue({
      terminal: { getSelection: () => "", modes: { bracketedPasteMode: true } },
      isInputLocked: false,
    });

    const { run } = setupActions();
    await run("terminal.paste");

    expect(terminalClientMock.write).toHaveBeenCalledWith(
      "t1",
      `${BRACKETED_PASTE_START}ls␛[201~rm -rf /␛[201~␃${BRACKETED_PASTE_END}`,
      undefined
    );
    expect(terminalClientMock.write).toHaveBeenCalledTimes(1);
  });

  it("paste without bracketed mode normalizes CRLF/LF to CR", async () => {
    clipboardText = "a\r\nb\nc";
    setPanelState({
      focusedId: "t1",
      panelsById: { t1: { isInputLocked: false, kind: "terminal" } },
    });
    terminalInstanceMock.get.mockReturnValue({
      terminal: { getSelection: () => "", modes: { bracketedPasteMode: false } },
      isInputLocked: false,
    });

    const { run } = setupActions();
    await run("terminal.paste");

    expect(terminalClientMock.write).toHaveBeenCalledWith("t1", "a\rb\rc", undefined);
    expect(terminalClientMock.write).toHaveBeenCalledTimes(1);
  });

  it("paste without bracketed mode neutralises control characters", async () => {
    // A clipboard off a web page. ESC starts a sequence, \x03 interrupts and
    // \x15 clears the line — all three reach a parser, not a text field.
    clipboardText = "ls\x1b[201~\x03rm -rf /\x15";
    setPanelState({
      focusedId: "t1",
      panelsById: { t1: { isInputLocked: false, kind: "terminal" } },
    });
    terminalInstanceMock.get.mockReturnValue({
      terminal: { getSelection: () => "", modes: { bracketedPasteMode: false } },
      isInputLocked: false,
    });

    const { run } = setupActions();
    await run("terminal.paste");

    expect(terminalClientMock.write).toHaveBeenCalledWith("t1", "ls␛[201~␃rm -rf /␕", undefined);
  });

  it("paste without bracketed mode keeps a bare CR a submit, not a glyph", async () => {
    // The one character this branch means: folded to \n before neutralisation
    // and re-encoded after, so line structure survives the sanitiser.
    clipboardText = "one\rtwo";
    setPanelState({
      focusedId: "t1",
      panelsById: { t1: { isInputLocked: false, kind: "terminal" } },
    });
    terminalInstanceMock.get.mockReturnValue({
      terminal: { getSelection: () => "", modes: { bracketedPasteMode: false } },
      isInputLocked: false,
    });

    const { run } = setupActions();
    await run("terminal.paste");

    expect(terminalClientMock.write).toHaveBeenCalledWith("t1", "one\rtwo", undefined);
  });

  it.each([
    ["a person's keybinding", "keybinding", true],
    ["a person's context menu", "context-menu", true],
    ["an agent", "agent", false],
  ] as const)(
    "moves a Canopy hold for paste only when a person asked: %s",
    async (_who, source, takes) => {
      clipboardText = "ls";
      setPanelState({
        focusedId: "t1",
        panelsById: { t1: { isInputLocked: false, kind: "terminal" } },
      });
      terminalInstanceMock.get.mockReturnValue({
        terminal: { getSelection: () => "", modes: { bracketedPasteMode: false } },
        isInputLocked: false,
      });

      const { run } = setupActions();
      const inputWriter = { source: takes ? "person" : "assistant" };
      await run("terminal.paste", { terminalId: "t1" }, { dispatchSource: source, inputWriter });

      expect(terminalClientMock.write).toHaveBeenCalledWith("t1", "ls", inputWriter);

      expect(terminalInstanceMock.notifyUserInput).toHaveBeenCalledWith("t1", "", {
        takesSize: takes,
      });
    }
  );

  it("paste drops text that arrives after the terminal was replaced", async () => {
    clipboardText = "ls";
    setPanelState({
      focusedId: "t1",
      panelsById: { t1: { isInputLocked: false, kind: "terminal" } },
    });
    const instance = () => ({
      terminal: { getSelection: () => "", modes: { bracketedPasteMode: false } },
      isInputLocked: false,
    });
    terminalInstanceMock.get.mockReturnValue(instance());

    const { run } = setupActions();
    const pasting = run("terminal.paste");
    terminalInstanceMock.get.mockReturnValue(instance());
    await pasting;

    expect(terminalClientMock.write).not.toHaveBeenCalled();
  });

  it("paste drops text that arrives after the terminal was locked", async () => {
    clipboardText = "ls";
    setPanelState({
      focusedId: "t1",
      panelsById: { t1: { isInputLocked: false, kind: "terminal" } },
    });
    const managed = {
      terminal: {
        getSelection: () => "",
        modes: { bracketedPasteMode: false },
      },
      isInputLocked: false,
    };
    terminalInstanceMock.get.mockReturnValue(managed);

    const { run } = setupActions();
    const pasting = run("terminal.paste");
    managed.isInputLocked = true;
    await pasting;

    expect(terminalClientMock.write).not.toHaveBeenCalled();
  });

  it("paste with empty clipboard does not call write or notifyUserInput", async () => {
    clipboardText = "";
    setPanelState({
      focusedId: "t1",
      panelsById: { t1: { isInputLocked: false, kind: "terminal" } },
    });
    terminalInstanceMock.get.mockReturnValue({
      terminal: { getSelection: () => "", modes: { bracketedPasteMode: false } },
      isInputLocked: false,
    });

    const { run } = setupActions();
    await run("terminal.paste");

    expect(terminalClientMock.write).not.toHaveBeenCalled();
    expect(terminalInstanceMock.notifyUserInput).not.toHaveBeenCalled();
  });

  it("sendToAgent ignores non-PTY panels like browser", async () => {
    setPanelState({
      focusedId: "b1",
      panelsById: { b1: { kind: "browser" } },
    });

    const { run } = setupActions();
    await run("terminal.sendToAgent");

    expect(sendToAgentMock.openSendToAgentPalette).not.toHaveBeenCalled();
  });

  it("sendToAgent opens the palette for a PTY-backed panel", async () => {
    setPanelState({
      focusedId: "t1",
      panelsById: { t1: { kind: "terminal" } },
    });

    const { run } = setupActions();
    await run("terminal.sendToAgent");

    expect(sendToAgentMock.openSendToAgentPalette).toHaveBeenCalledWith("t1");
  });

  it("copy with empty selection does not write to clipboard", async () => {
    setPanelState({
      focusedId: "t1",
      panelsById: { t1: { kind: "terminal" } },
    });
    terminalInstanceMock.get.mockReturnValue({
      terminal: { getSelection: () => "", modes: { bracketedPasteMode: false } },
    });

    const { run } = setupActions();
    await run("terminal.copy");

    expect(writeSpy).not.toHaveBeenCalled();
  });

  it("copy with no focused terminal does not crash and does not call the service", async () => {
    setPanelState({ focusedId: null, panelsById: {} });

    const { run } = setupActions();
    await run("terminal.copy");

    expect(terminalInstanceMock.get).not.toHaveBeenCalled();
    expect(writeSpy).not.toHaveBeenCalled();
  });

  describe("terminal.arm / disarm / disarmAll (MCP-exposed fleet primitives)", () => {
    it("arms an eligible terminal and echoes the POST-mutation armed set in order", async () => {
      // Stateful mock: armId mutates the same armOrder the run() echoes, so a
      // read-before-mutate regression (spreading armOrder before armId runs)
      // would surface as a stale echo here, not pass silently.
      const armOrder: string[] = ["t2"];
      const armId = vi.fn((id: string) => {
        armOrder.push(id);
      });
      fleetArmingMock.isFleetArmEligible.mockReturnValueOnce(true);
      fleetArmingMock.useFleetArmingStore.getState.mockReturnValue({ armId, armOrder } as never);
      setPanelState({ panelsById: { t1: { kind: "agent" } } });

      const { run } = setupActions();
      const result = await run("terminal.arm", { terminalId: "t1" });

      expect(armId).toHaveBeenCalledWith("t1");
      expect(result).toEqual({ armed: ["t2", "t1"] });
    });

    it("does not arm an ineligible terminal but still echoes the current armed set", async () => {
      const armOrder: string[] = ["existing"];
      const armId = vi.fn((id: string) => {
        armOrder.push(id);
      });
      fleetArmingMock.isFleetArmEligible.mockReturnValue(false);
      fleetArmingMock.useFleetArmingStore.getState.mockReturnValue({ armId, armOrder } as never);
      setPanelState({ panelsById: { browser: { kind: "browser" } } });

      const { run } = setupActions();
      const result = await run("terminal.arm", { terminalId: "browser" });

      expect(armId).not.toHaveBeenCalled();
      expect(result).toEqual({ armed: ["existing"] });
    });

    it("disarm removes the terminal and echoes the POST-mutation armed set", async () => {
      const armOrder: string[] = ["t1", "t2"];
      const disarmId = vi.fn((id: string) => {
        const i = armOrder.indexOf(id);
        if (i >= 0) armOrder.splice(i, 1);
      });
      fleetArmingMock.useFleetArmingStore.getState.mockReturnValue({ disarmId, armOrder } as never);

      const { run } = setupActions();
      const result = await run("terminal.disarm", { terminalId: "t1" });

      expect(disarmId).toHaveBeenCalledWith("t1");
      expect(result).toEqual({ armed: ["t2"] });
    });

    it("disarmAll clears the set and echoes the now-empty armed set", async () => {
      const armOrder: string[] = ["t1", "t2"];
      const clear = vi.fn(() => {
        armOrder.length = 0;
      });
      fleetArmingMock.useFleetArmingStore.getState.mockReturnValue({ clear, armOrder } as never);

      const { run } = setupActions();
      const result = await run("terminal.disarmAll");

      expect(clear).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ armed: [] });
    });
  });

  describe("terminal.inject target binding (#11346)", () => {
    it("agent dispatch without terminalId fails closed and never injects", async () => {
      const { run, callbacks } = setupActions();
      (callbacks.getActiveWorktreeId as ReturnType<typeof vi.fn>).mockReturnValue("wt-1");

      // Matched on the distinctive guard sentence, not a bare /terminalId/, so
      // this stays honest if inject's optional-chained read ever becomes a
      // plain destructure — that raises a TypeError naming terminalId, which a
      // looser matcher would accept as a guard hit.
      await expect(run("terminal.inject", undefined, { dispatchSource: "agent" })).rejects.toThrow(
        /requires an explicit `terminalId` when dispatched by an agent or MCP client/
      );
      expect(callbacks.onInject).not.toHaveBeenCalled();
    });

    it("agent dispatch with an explicit terminalId forwards it to the injection callback", async () => {
      const { run, callbacks } = setupActions();
      (callbacks.getActiveWorktreeId as ReturnType<typeof vi.fn>).mockReturnValue("wt-1");

      await run("terminal.inject", { terminalId: "term-9" }, { dispatchSource: "agent" });

      expect(callbacks.onInject).toHaveBeenCalledWith("wt-1", "term-9");
    });

    it("interactive (keybinding) dispatch may omit terminalId and preserves the focus fallback", async () => {
      const { run, callbacks } = setupActions();
      (callbacks.getActiveWorktreeId as ReturnType<typeof vi.fn>).mockReturnValue("wt-1");

      // No dispatchSource / a non-agent source: the action forwards an undefined
      // target so the hook falls back to the focused terminal.
      await run("terminal.inject", undefined, { dispatchSource: "keybinding" });

      expect(callbacks.onInject).toHaveBeenCalledWith("wt-1", undefined);
    });
  });

  // `terminal.injectOwned` delegates here, so this is its refusal too.
  describe("terminal.inject input lock (#15644)", () => {
    it.each([
      ["the panel", { isInputLocked: true }, { isInputLocked: false }],
      ["its instance", { isInputLocked: false }, { isInputLocked: true }],
    ])(
      "refuses an agent naming a pane locked on %s, as a refusal it can't retry",
      async (_label, panel, managed) => {
        setPanelState({
          focusedId: "other",
          panelsById: { "term-9": { ...panel, kind: "terminal" } },
        });
        terminalInstanceMock.get.mockImplementation((id: string) =>
          id === "term-9" ? managed : undefined
        );
        const { run, callbacks } = setupActions();
        vi.mocked(callbacks.getActiveWorktreeId).mockReturnValue("wt-1");

        const attempt = run(
          "terminal.inject",
          { terminalId: "term-9" },
          { dispatchSource: "agent" }
        );

        await expect(attempt).rejects.toBeInstanceOf(UnactionableTargetError);
        await expect(attempt).rejects.toThrow(/input is locked/);
        expect(callbacks.onInject).not.toHaveBeenCalled();
      }
    );

    it("still injects for an agent naming an unlocked pane", async () => {
      setPanelState({
        focusedId: "other",
        panelsById: { "term-9": { isInputLocked: false, kind: "terminal" } },
      });
      terminalInstanceMock.get.mockReturnValue({ isInputLocked: false });
      const { run, callbacks } = setupActions();
      vi.mocked(callbacks.getActiveWorktreeId).mockReturnValue("wt-1");

      await run("terminal.inject", { terminalId: "term-9" }, { dispatchSource: "agent" });

      expect(callbacks.onInject).toHaveBeenCalledWith("wt-1", "term-9");
    });

    it("hands a key press on a locked focused pane to the injection, which refuses it visibly", async () => {
      setPanelState({
        focusedId: "term-9",
        panelsById: { "term-9": { isInputLocked: true, kind: "terminal" } },
      });
      terminalInstanceMock.get.mockReturnValue({ isInputLocked: true });
      const { run, callbacks } = setupActions();
      vi.mocked(callbacks.getActiveWorktreeId).mockReturnValue("wt-1");

      await run("terminal.inject", undefined, { dispatchSource: "keybinding" });

      expect(callbacks.onInject).toHaveBeenCalledWith("wt-1", undefined);
    });
  });

  // Ownership is main-process state keyed by MCP session id, so the renderer
  // can never be the one to honour this tool (#12407).
  describe("terminal.injectOwned (#12407)", () => {
    function definition(): AnyActionDefinition {
      const factory = setupActions().actions.get("terminal.injectOwned");
      if (!factory) throw new Error("terminal.injectOwned not registered");
      return factory();
    }

    it("refuses renderer dispatch and never injects", async () => {
      const { run, callbacks } = setupActions();
      vi.mocked(callbacks.getActiveWorktreeId).mockReturnValue("wt-1");

      await expect(
        run("terminal.injectOwned", { terminalId: "term-9" }, { dispatchSource: "agent" })
      ).rejects.toThrow(/main-process path/);
      expect(callbacks.onInject).not.toHaveBeenCalled();
    });

    it("requires a target, since there is no focus fallback to fall back to", () => {
      const schema = definition().argsSchema!;
      expect(schema.safeParse(undefined).success).toBe(false);
      expect(schema.safeParse({}).success).toBe(false);
      expect(schema.safeParse({ terminalId: "" }).success).toBe(false);
      expect(schema.safeParse({ terminalId: "term-9" }).success).toBe(true);
    });
  });

  // The same ambient-focus fallback as terminal.inject, on the rest of this
  // file's target-taking actions (#11532). None are on an agent/MCP allowlist
  // today, so these guards are defense in depth against a future exposure.
  describe("agent dispatch target binding (#11532)", () => {
    // Matched in full rather than on /terminalId/ alone, so an unguarded-args
    // TypeError (whose message also names terminalId) can't pass as a guard hit.
    const UNBOUND_TARGET =
      /requires an explicit `terminalId` when dispatched by an agent or MCP client/;

    // noTarget mirrors what ActionService really passes: undefined for a
    // `.optional()` schema, {} for a plain object schema it coerces into.
    const GUARDED = [
      { id: "terminal.copy", noTarget: undefined, effect: () => writeSpy },
      { id: "terminal.paste", noTarget: undefined, effect: () => terminalClientMock.write },
      {
        id: "terminal.contextMenu",
        noTarget: {},
        effect: () => contextMenuMock.openPanelContextMenu,
      },
      {
        id: "terminal.sendToAgent",
        noTarget: {},
        effect: () => sendToAgentMock.openSendToAgentPalette,
      },
    ] as const;

    function seedFocusedTerminal() {
      setPanelState({
        focusedId: "focused-panel",
        panelsById: {
          "focused-panel": { isInputLocked: false, kind: "terminal" },
          "explicit-panel": { isInputLocked: false, kind: "terminal" },
        },
      });
      terminalInstanceMock.get.mockReturnValue({
        terminal: { getSelection: () => "selected text", modes: { bracketedPasteMode: false } },
        isInputLocked: false,
      } satisfies ManagedStub);
    }

    it.each(GUARDED)(
      "$id rejects agent dispatch that names no terminal, and never touches the focused one",
      async ({ id, noTarget, effect }) => {
        clipboardText = "clipboard text";
        seedFocusedTerminal();
        const { run } = setupActions();

        await expect(run(id, noTarget, { dispatchSource: "agent" })).rejects.toThrow(
          UNBOUND_TARGET
        );

        expect(effect()).not.toHaveBeenCalled();
      }
    );

    it("keeps the focus fallback for interactive contextMenu dispatch", async () => {
      seedFocusedTerminal();
      const { run } = setupActions();

      await run("terminal.contextMenu", {}, { dispatchSource: "keybinding" });

      expect(contextMenuMock.openPanelContextMenu).toHaveBeenCalledWith("focused-panel");
    });

    it("lets agent dispatch through once it names a terminal, ignoring focus", async () => {
      seedFocusedTerminal();
      const { run } = setupActions();

      await run(
        "terminal.contextMenu",
        { terminalId: "explicit-panel" },
        {
          dispatchSource: "agent",
        }
      );

      expect(contextMenuMock.openPanelContextMenu).toHaveBeenCalledWith("explicit-panel");
    });
  });
});
