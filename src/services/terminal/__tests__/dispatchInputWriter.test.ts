// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import type { ActionDispatchOptions } from "@shared/types/actions";
import { asBroadcast, dispatchInputWriter } from "../dispatchInputWriter";

describe("dispatchInputWriter (#18528)", () => {
  it("reads an agent's dispatch as the assistant's, even with a person's approval on it", () => {
    expect(
      dispatchInputWriter({ source: "agent", confirmed: true, inputPrincipal: "abc" })
    ).toEqual({ source: "assistant", principal: "abc" });
    expect(dispatchInputWriter({ source: "agent" })).toEqual({ source: "assistant" });
  });

  it("names the plugin that dispatched", () => {
    expect(dispatchInputWriter({ source: "plugin", callerPluginId: "acme.timer" })).toEqual({
      source: "plugin",
      principal: "acme.timer",
    });
  });

  it.each(["user", "keybinding", "menu", "context-menu"] as const)(
    "reads %s as a person",
    (source) => {
      expect(dispatchInputWriter({ source })).toEqual({ source: "person" });
    }
  );

  describe("under an event", () => {
    const own = Object.getOwnPropertyDescriptor(window, "event");
    afterEach(() => {
      if (own) Object.defineProperty(window, "event", own);
      else Reflect.deleteProperty(window, "event");
    });
    const under = (event: Partial<Event>) =>
      Object.defineProperty(window, "event", { configurable: true, value: event });

    it("names nobody for a shortcut whose key press script made", () => {
      under({ type: "keydown", isTrusted: false });
      expect(dispatchInputWriter({ source: "keybinding" })).toBeUndefined();
      expect(dispatchInputWriter({ source: "agent" })).toEqual({ source: "assistant" });
    });

    it("keeps a person's key press, and the app's own event raised by one", () => {
      under({ type: "keydown", isTrusted: true });
      expect(dispatchInputWriter({ source: "keybinding" })).toEqual({ source: "person" });
      under({ type: "daintree:open", isTrusted: false });
      expect(dispatchInputWriter({ source: "user" })).toEqual({ source: "person" });
    });
  });

  it("names nobody for a dispatch that doesn't say", () => {
    expect(dispatchInputWriter(undefined)).toBeUndefined();
    expect(dispatchInputWriter({})).toBeUndefined();
    expect(
      dispatchInputWriter({ source: "somewhere-new" } as unknown as ActionDispatchOptions)
    ).toBeUndefined();
  });

  it("marks a fleet send without inventing a sender for it", () => {
    expect(asBroadcast({ source: "assistant", principal: "abc" })).toEqual({
      source: "assistant",
      principal: "abc",
      broadcast: true,
    });
    expect(asBroadcast(undefined)).toBeUndefined();
  });
});
