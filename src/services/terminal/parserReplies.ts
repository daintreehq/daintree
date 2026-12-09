import type { Terminal } from "@xterm/xterm";

/**
 * Whether this pane answers the queries in one xterm write (#18367):
 * - `legacy`: output that came without grants (a remote host, a repaint),
 *   which the pane answers as it always has;
 * - `granted`: the host granted the pane the queries in it;
 * - `withheld`: another view, or the host, answers them;
 * - `host`: the host answers them, all but the reports only a renderer makes.
 *
 * `clean` says the pane's parser met the write in the stream's own state: it
 * had parsed everything before it, in order, since the stream began or a
 * fenced restore. A parser that missed bytes can see a query's end without its
 * start, so the host, which saw all of it, answers instead.
 */
export interface ReplyTag {
  grant: "legacy" | "granted" | "withheld" | "host";
  clean: boolean;
}

interface XtermParseInternals {
  _core?: {
    _writeBuffer?: { write?: (data: unknown, callback?: () => void) => void };
    _inputHandler?: { parse?: (data: unknown, promiseResult?: boolean) => unknown };
  };
}

interface QueuedWrite {
  data: unknown;
  // Null for output Daintree writes itself (a snapshot, a mode reset, a
  // notice), which asks the program nothing.
  tag: ReplyTag | null;
}

/**
 * Tells a report xterm makes while parsing (a cursor position, device
 * attributes, a mode, a focus report on enabling focus reporting) from input
 * the user gives it, and names the write the report came from. Both reach the
 * same `onData`. xterm parses its writes in order, one at a time, and calls a
 * write's callback before it parses the next, so the write being parsed is the
 * oldest one not yet called back; a report fires inside the parse, and input
 * never does.
 *
 * Reaches into xterm's write buffer and input handler, which the shipped
 * bundle calls through their instance properties.
 */
export class ParserReplySource {
  private writes: QueuedWrite[] = [];
  private nextTag: ReplyTag | null = null;
  private parsingDepth = 0;
  private parsingTag: ReplyTag | null = null;

  /** Null when this xterm doesn't expose what it needs; the pane then answers everything. */
  static install(terminal: Terminal): ParserReplySource | null {
    const core = (terminal as unknown as XtermParseInternals)._core;
    const writeBuffer = core?._writeBuffer;
    const inputHandler = core?._inputHandler;
    const write = writeBuffer?.write;
    const parse = inputHandler?.parse;
    if (
      !writeBuffer ||
      !inputHandler ||
      typeof write !== "function" ||
      typeof parse !== "function"
    ) {
      return null;
    }
    const source = new ParserReplySource();
    writeBuffer.write = function (data: unknown, callback?: () => void) {
      const entry: QueuedWrite = { data, tag: source.nextTag };
      source.nextTag = null;
      source.writes.push(entry);
      return write.call(this, data, () => {
        source.retire(entry);
        callback?.();
      });
    };
    inputHandler.parse = function (data: unknown, promiseResult?: boolean) {
      const outerTag = source.parsingTag;
      source.parsingDepth++;
      source.parsingTag = source.tagFor(data);
      try {
        return parse.call(this, data, promiseResult);
      } finally {
        source.parsingDepth--;
        source.parsingTag = outerTag;
      }
    };
    return source;
  }

  /** `terminal.write`, with the queries in `data` answered as `tag` says. */
  write(terminal: Terminal, data: string | Uint8Array, tag: ReplyTag, callback?: () => void): void {
    this.nextTag = tag;
    try {
      if (callback) terminal.write(data, callback);
      else terminal.write(data);
    } finally {
      this.nextTag = null;
    }
  }

  /**
   * The tag of the write whose parse emitted the data being handled now: null
   * for output Daintree wrote itself, undefined when xterm isn't parsing (the
   * data is input).
   */
  current(): ReplyTag | null | undefined {
    return this.parsingDepth > 0 ? this.parsingTag : undefined;
  }

  private tagFor(data: unknown): ReplyTag | null {
    const oldest = this.writes[0];
    if (oldest !== undefined && oldest.data === data) return oldest.tag;
    const index = this.writes.findIndex((entry) => entry.data === data);
    if (index < 0) return null;
    // Writes ahead of it were dropped without a callback, as a sync drain
    // does to whatever follows an empty string.
    this.writes.splice(0, index);
    return this.writes[0]!.tag;
  }

  private retire(entry: QueuedWrite): void {
    const index = this.writes.indexOf(entry);
    if (index >= 0) this.writes.splice(0, index + 1);
  }
}

// Reports the host mirror never makes, so a pane that may not answer the
// queries in its output still sends them: pixel sizes (CSI 14t, 16t), theme
// colours (OSC 4 and 12, CSI ?996n) and the cell size (OSC 1337). OSC 10 and
// 11 too: the host answers those only ahead of the renderer, stripping each
// query it answers, so any that reaches a pane is the pane's.
// eslint-disable-next-line no-control-regex
const RENDERER_ONLY_REPLY_RE = /^\x1b(?:\[[46];\d+;\d+t|\](?:4|10|11|12|1337);|\[\?997;\d+n)/;

export function isRendererOnlyReply(data: string): boolean {
  return RENDERER_ONLY_REPLY_RE.test(data);
}

/** Whether a report xterm made while parsing a write tagged `tag` goes to the program. */
export function mayAnswerQuery(tag: ReplyTag | null, data: string): boolean {
  if (tag === null) return false;
  switch (tag.grant) {
    case "legacy":
      return true;
    case "withheld":
      return false;
    case "host":
      return isRendererOnlyReply(data);
    case "granted":
      return tag.clean || isRendererOnlyReply(data);
  }
}
