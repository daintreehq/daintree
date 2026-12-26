/** Far more closes than the dedup window can hold launches for. */
const MAX_CLOSED_PANELS = 1024;

export interface PanelClose {
  /** The MCP session whose own call closed it, when one did. */
  readonly bySession: string | undefined;
}

/**
 * Which panels closed, and in what order against the launches that opened
 * them, so a launch's cached answer is never handed out again once its panel
 * is gone (#18577). Ordered by a counter rather than a flag per id: a later
 * launch under the same caller-chosen id is not stale because of an older
 * panel's close.
 */
export class ClosedPanels {
  private sequence = 0;
  private readonly closed = new Map<string, PanelClose & { readonly at: number }>();

  /** A point in the order, for {@link closedSince}. */
  mark(): number {
    return ++this.sequence;
  }

  note(terminalId: string, bySession?: string): void {
    // The host's trash event follows the close that caused it, and must not
    // take the credit for it.
    const closer = this.closed.get(terminalId)?.bySession ?? bySession;
    this.closed.delete(terminalId);
    this.closed.set(terminalId, { at: ++this.sequence, bySession: closer });
    while (this.closed.size > MAX_CLOSED_PANELS) {
      const oldest = this.closed.keys().next().value;
      if (oldest === undefined) break;
      this.closed.delete(oldest);
    }
  }

  /** The panel is open again: out of the trash, or a new one under its id. */
  noteOpen(terminalId: string): void {
    this.closed.delete(terminalId);
  }

  closedSince(terminalId: string, mark: number): PanelClose | undefined {
    const record = this.closed.get(terminalId);
    return record !== undefined && record.at > mark ? record : undefined;
  }
}
