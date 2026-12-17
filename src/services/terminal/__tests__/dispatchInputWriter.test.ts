import { describe, expect, it } from "vitest";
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
