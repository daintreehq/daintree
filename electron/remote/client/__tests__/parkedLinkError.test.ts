import { describe, expect, it } from "vitest";
import { needsReconnect, parkedLinkError, reconnectFailedError } from "../parkedLinkError.js";

describe("parkedLinkError", () => {
  it("says an ssh refusal in ssh's words", () => {
    expect(
      parkedLinkError("studio-01", { kind: "ssh-access" }, "greg@studio-01: Permission denied.")
    ).toMatchObject({
      code: "HOST_SSH_ACCESS_DENIED",
      userMessage: "ssh couldn't log in to studio-01: greg@studio-01: Permission denied.",
    });
  });

  it("names the missing WSL distribution, and the host when its name differs", () => {
    const missing = (distro: string, host: string) =>
      parkedLinkError(host, { kind: "wsl-distro-missing", distro }, "no such distribution");
    expect(missing("Debian", "Debian")).toMatchObject({
      code: "HOST_CONNECTION_UNUSABLE",
      userMessage: "WSL couldn't find Debian. Restore it under that name, then try again.",
    });
    expect(missing("Ubuntu-24.04", "Build").userMessage).toBe(
      "WSL couldn't find Ubuntu-24.04 for Build. Restore it under that name, then try again."
    );
    expect(missing("Ubuntu-24.04", "Build").userMessage).not.toMatch(/ssh/i);
  });

  it("says an unusable connection in the transport's words, as one sentence", () => {
    const unusable = (message: string) =>
      parkedLinkError("Dev", { kind: "unusable", message }, null).userMessage;
    expect(parkedLinkError("Dev", { kind: "unusable", message: "x" }, null).code).toBe(
      "HOST_CONNECTION_UNUSABLE"
    );
    expect(unusable("  The provider is still checking…  ")).toBe(
      "Couldn't connect to Dev. The provider is still checking…"
    );
    expect(unusable("WSL isn't available on this PC")).toBe(
      "Couldn't connect to Dev. WSL isn't available on this PC."
    );
    expect(unusable("The cloud machine was deleted.")).toBe(
      "Couldn't connect to Dev. The cloud machine was deleted."
    );
    // No words from the transport: no empty sentence after the first.
    expect(unusable("  ")).toBe("Couldn't connect to Dev, and automatic retries have stopped.");
  });

  it("marks only a host's own disconnect as one a reconnect gets past", () => {
    const disconnected = parkedLinkError("studio-03", { kind: "host-disconnected" }, null);
    expect(disconnected).toMatchObject({
      code: "HOST_CONNECTION_UNUSABLE",
      userMessage: "studio-03 disconnected this machine. Reconnect to it to use it again.",
    });
    expect(needsReconnect(disconnected)).toBe(true);
    expect(
      needsReconnect(
        parkedLinkError("Build", { kind: "wsl-distro-missing", distro: "Ubuntu" }, null)
      )
    ).toBe(false);
    expect(needsReconnect(parkedLinkError("Dev", { kind: "unusable", message: "x" }, null))).toBe(
      false
    );
    expect(needsReconnect(parkedLinkError("Dev", undefined, null))).toBe(false);
    expect(needsReconnect(parkedLinkError("Dev", { kind: "ssh-access" }, "denied"))).toBe(false);
    expect(needsReconnect(new Error("studio-03 disconnected this machine"))).toBe(false);
  });

  it("says a reconnect that didn't get through in the host's words, or that it didn't answer", () => {
    const refused = reconnectFailedError("studio-03", "Host refused the connection: busy");
    expect(refused).toMatchObject({
      code: "HOST_DISCONNECTED",
      userMessage: "Couldn't reconnect to studio-03. Host refused the connection: busy.",
    });
    expect(reconnectFailedError("studio-03", null).code).toBe("HOST_DISCONNECTED");
    expect(reconnectFailedError("studio-03", null).userMessage).toBe(
      "studio-03 didn't answer the reconnect in time. Check that it is on, then reconnect again."
    );
    expect(reconnectFailedError("studio-03", "   ").userMessage).toBe(
      "studio-03 didn't answer the reconnect in time. Check that it is on, then reconnect again."
    );
    // Asking again is still the way back.
    expect(needsReconnect(refused)).toBe(true);
    expect(needsReconnect(reconnectFailedError("studio-03", null))).toBe(true);
  });

  it("says only that retries stopped when nothing said why", () => {
    expect(parkedLinkError("Dev", undefined, "Permission denied")).toMatchObject({
      code: "HOST_CONNECTION_UNUSABLE",
      userMessage: "Couldn't connect to Dev, and automatic retries have stopped.",
    });
  });
});
