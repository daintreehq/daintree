/**
 * Whether each Assistant session's own CLI has been handed Daintree's tools
 * (#18553). The server is proven up before the CLI starts, but the CLI
 * connects on its own schedule, so a prompt typed the moment its composer is
 * drawn can run a whole turn with no `daintree` tools. What is recorded is
 * only that this server answered a tool listing with tools in it.
 */
export class HelpToolReadiness {
  /** Sessions started with Daintree's tools, and whether a client that keeps its list has one. */
  private readonly expected = new Map<string, { keepsList: boolean }>();
  /** Live transport id → the session whose listing it carried. */
  private readonly listedOver = new Map<string, string>();

  /**
   * The session's CLI is about to start: whatever was listed before belongs to
   * a readiness probe. A session never named here waits for nothing.
   */
  expect(helpSessionId: string): void {
    this.dropListings(helpSessionId);
    this.expected.set(helpSessionId, { keepsList: false });
  }

  /** The session's CLI starts again in another terminal, if it was one that waits. */
  restart(helpSessionId: string): void {
    if (this.expected.has(helpSessionId)) this.expect(helpSessionId);
  }

  forget(helpSessionId: string): void {
    this.dropListings(helpSessionId);
    this.expected.delete(helpSessionId);
  }

  /**
   * An SSE client loses its tools with its stream and lists again once it
   * reconnects, so its listing counts while that stream is open. A Streamable
   * HTTP client has no stream to lose: Codex keeps its list and neither
   * reconnects nor lists again until its next call, so one listing counts for
   * the process's life. Waiting for another would hold every prompt for good.
   */
  noteListed(helpSessionId: string, transportId: string, transport: "sse" | "http"): void {
    const session = this.expected.get(helpSessionId);
    if (session === undefined) return;
    if (transport === "http") session.keepsList = true;
    else this.listedOver.set(transportId, helpSessionId);
  }

  transportClosed(transportId: string): void {
    this.listedOver.delete(transportId);
  }

  allTransportsClosed(): void {
    this.listedOver.clear();
  }

  awaitsTools(helpSessionId: string): boolean {
    const session = this.expected.get(helpSessionId);
    if (session === undefined || session.keepsList) return false;
    for (const listedFor of this.listedOver.values()) {
      if (listedFor === helpSessionId) return false;
    }
    return true;
  }

  private dropListings(helpSessionId: string): void {
    for (const [transportId, listedFor] of this.listedOver) {
      if (listedFor === helpSessionId) this.listedOver.delete(transportId);
    }
  }
}
