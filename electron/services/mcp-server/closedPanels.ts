/** Far more closes than one dedup window sees. */
const MAX_PANEL_RECORDS = 1024;

export interface PanelClose {
  /** The MCP session whose own call closed it, when one did. */
  readonly bySession: string | undefined;
}

interface PanelRecord {
  readonly at: number;
  readonly open: boolean;
  readonly bySession: string | undefined;
  /** The host's trash event for `bySession`'s close is still to come. */
  readonly trashDue: boolean;
  /** Launches marked before this opened a panel the id no longer names. */
  readonly replacedAt: number;
}

/**
 * Which panels closed, and in what order against the launches that opened
 * them, so a launch's cached answer is never handed out again once its panel
 * is gone (#18577). Kept in order rather than as a flag per id, because a
 * caller-chosen id can name one panel after another, and a close, its undo and
 * the close's own answer can reach main in any order.
 *
 * `isGone` answers for the panels nothing announced: a finished command, a
 * one-shot agent, a panel removed without passing through the trash.
 */
export class ClosedPanels {
  private sequence = 0;
  private readonly records = new Map<string, PanelRecord>();

  constructor(private readonly isGone: (terminalId: string) => boolean = () => false) {}

  /** A point in the order. */
  mark(): number {
    return ++this.sequence;
  }

  /**
   * A call by `sessionId`, marked `mark` when it started, answered that it
   * closed the panel. One restored since the call started stays open.
   */
  noteClosedBy(terminalId: string, sessionId: string, mark: number): void {
    const record = this.records.get(terminalId);
    if (record?.open === true && record.at > mark) return;
    // The host's event may have come first; then none is left to wait for.
    const trashDue = !(record !== undefined && !record.open && record.at > mark);
    this.write(terminalId, { open: false, bySession: sessionId, trashDue });
  }

  /** The host put the panel in the trash. */
  noteTrashed(terminalId: string): void {
    const record = this.records.get(terminalId);
    const own = record !== undefined && !record.open && record.trashDue;
    this.write(terminalId, {
      open: false,
      bySession: own ? record.bySession : undefined,
      trashDue: false,
    });
  }

  noteRestored(terminalId: string): void {
    this.write(terminalId, { open: true, bySession: undefined, trashDue: false });
  }

  /** A launch marked `mark` opened a panel under this id. */
  noteLaunched(terminalId: string, mark: number): void {
    const record = this.records.get(terminalId);
    if (record === undefined || record.open || record.at > mark) return;
    this.records.set(terminalId, {
      at: mark,
      open: true,
      bySession: undefined,
      trashDue: false,
      replacedAt: mark,
    });
  }

  /** How the panel a launch marked `mark` opened has closed, or undefined while it is open. */
  closedSince(terminalId: string, mark: number): PanelClose | undefined {
    const record = this.records.get(terminalId);
    if (record !== undefined && mark >= record.replacedAt && !record.open && record.at > mark) {
      return record;
    }
    const replaced = record !== undefined && mark < record.replacedAt;
    return replaced || this.isGone(terminalId) ? { bySession: undefined } : undefined;
  }

  private write(terminalId: string, next: Omit<PanelRecord, "at" | "replacedAt">): void {
    const replacedAt = this.records.get(terminalId)?.replacedAt ?? 0;
    this.records.delete(terminalId);
    this.records.set(terminalId, { ...next, at: ++this.sequence, replacedAt });
    while (this.records.size > MAX_PANEL_RECORDS) {
      const oldest = this.records.keys().next().value;
      if (oldest === undefined) break;
      this.records.delete(oldest);
    }
  }
}
