import {
  HANDBACK_MESSAGE_MAX_CHARS,
  HANDBACK_SUMMARY_PLACEHOLDER,
  type HandbackReport,
  type TerminalHandback,
} from "../../../shared/types/handback.js";
import {
  handbackEndMarker,
  handbackNeedsYouMarker,
  handbackStartMarker,
} from "../../../shared/utils/handback.js";
import { stripAnsiCodes } from "../../../shared/utils/artifactParser.js";
import type { HandbackRequest } from "./HandbackTracker.js";
import { SEMANTIC_BUFFER_TRUNCATION_MARKER } from "./types.js";

/**
 * Finds a handback marker for one minted code in recent terminal text (#12488).
 *
 * Precision over recall, like `CheckResultDetector`: a `null` return means "no
 * complete marker for this code in the window", never "the agent is still
 * working". What makes a hit trustworthy is mostly the caller — the code is
 * fresh per submission and only looked for at a settle out of `working` — so
 * this only has to reject the shapes that can carry the right code:
 *
 * - the echoed instruction, whose capture carries the `<summary>` placeholder;
 * - a marker still streaming, which has no closing `END-<code>` yet;
 * - an opening marker the agent mentioned and never closed, which is skipped
 *   in favour of the next opening marker rather than swallowing it;
 * - a capture spanning a line the semantic buffer cut short, whose missing
 *   bytes could have held the placeholder;
 * - a marker on a spinner row, or one trailing off into an ellipsis: a status
 *   line quoting the task while the agent is still working. Antigravity's
 *   spinner shows a model-written title, and Gemini has written that title as
 *   a complete marker seconds before the real reply printed.
 *
 * Detection also runs on every output sample while a request is open, not
 * only at a settle, so none of these can lean on the agent having stopped.
 */

/**
 * Leading glyphs a TUI paints on a wrapped continuation row: indentation, box
 * drawing and block elements, and the bullets and quote gutters Claude Code and
 * Codex put beside messages. `-` and `*` are deliberately absent — a wrapped
 * row can legitimately start with either.
 */
const CONTINUATION_GUTTER_RE = /^[\s\u2500-\u259f\u23bf\u23fa|>›❯•●◦·]+/u;

/** Braille patterns: the spinner frames CLIs animate beside a status line. */
const SPINNER_GLYPH_RE = /[\u2800-\u28ff]/u;

/**
 * Whether the row holding the marker opened at `openAt` is a spinner's status
 * line, or the marker closing at `closeEnd` trails off into an ellipsis. The
 * instruction asks for the marker as the last line exactly, so neither is a
 * reply: a spinner row is transient, and an ellipsis means a title cut short.
 */
function isStatusLineMarker(text: string, openAt: number, closeEnd: number): boolean {
  const rowStart = Math.max(text.lastIndexOf("\n", openAt - 1), text.lastIndexOf("\r", openAt - 1));
  if (SPINNER_GLYPH_RE.test(text.slice(rowStart + 1, openAt))) return true;
  const after = text.slice(closeEnd, closeEnd + 3);
  return after === "..." || after.startsWith("\u2026");
}

/** Right-hand borders and cell padding at the end of any row. */
const TRAILING_BORDER_RE = /[\s\u2500-\u259f|]+$/u;

/**
 * Stands in for cells a raw stream moved past without writing. A private-use
 * character, which agent output has no reason to contain.
 */
const RAW_CELLS_SKIPPED = "\u{E000}";

export interface HandbackMatch {
  /** Captured text, normalized; `null` for a bare handback. */
  message: string | null;
  /** True when `message` was cut at {@link HANDBACK_MESSAGE_MAX_CHARS}. */
  truncated: boolean;
}

function normalizeCapture(raw: string): string {
  const rows = raw.replace(/^\s*:/, "").split("\n");
  const cleaned = rows.map((row, index) => {
    const withoutBorder = row.replace(TRAILING_BORDER_RE, "");
    return index === 0 ? withoutBorder : withoutBorder.replace(CONTINUATION_GUTTER_RE, "");
  });
  return cleaned.join(" ").replace(/\s+/g, " ").trim();
}

// Anything a TUI can paint around the placeholder when it echoes the prompt:
// whitespace, box drawing, block elements and gutter glyphs. Not `>` — that
// closes the placeholder itself.
const ECHO_NOISE_RE = /[\s\u2500-\u259f\u23bf\u23fa|›❯•●◦·]+/gu;

/**
 * The echoed instruction, recognised by its placeholder. Containment rather
 * than equality: a raw stream painted by cursor addressing can interleave a
 * gutter or status glyph with the echo, and no real summary carries the
 * literal placeholder.
 */
function isEchoedInstruction(text: string): boolean {
  return text.replace(ECHO_NOISE_RE, "").includes(HANDBACK_SUMMARY_PLACEHOLDER);
}

/**
 * A row that ends in a hyphen straight after a letter or digit, and the next
 * row's gutter. Codex wraps with `textwrap`'s hyphen splitter, so a marker near
 * the right edge can land as `DAINTREE-DONE-` / `k7f3qa:` on two rows; joining
 * the halves back lets the literal search see it. Claude Code wraps only at
 * whitespace.
 */
const HYPHEN_ROW_BREAK_RE =
  /(?<=[A-Za-z0-9])-[ \t\u2500-\u259f|]*\r?\n[ \t\u2500-\u259f\u23bf\u23fa|>›❯•●◦·]*/gu;

/** Rendered rows with every row broken at a hyphen joined back, as the detector reads them. */
export function rejoinHyphenRowBreaks(text: string): string {
  return text.replace(HYPHEN_ROW_BREAK_RE, "-");
}

function capMessage(message: string): HandbackMatch {
  if (message.length === 0) return { message: null, truncated: false };
  if (message.length <= HANDBACK_MESSAGE_MAX_CHARS) return { message, truncated: false };
  let end = HANDBACK_MESSAGE_MAX_CHARS;
  // Never leave half a surrogate pair at the cut.
  const last = message.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return { message: message.slice(0, end), truncated: true };
}

/**
 * A summary that is only an ellipsis: what a TUI paints in the marker while
 * the reply is still being written (#18508), so it is no answer while the
 * agent works. A settled agent may still mean it. Exactly the ellipsis, once
 * the spaces a wrapped row leaves in it are gone: any other run of dots could
 * be an answer.
 */
export function isProvisionalHandbackMessage(message: string | null): boolean {
  if (message === null) return false;
  const compact = message.replace(/\s+/g, "");
  return compact === "..." || compact === "\u2026";
}

/**
 * The most recent complete, non-echo marker pair for `code` in `text`, which
 * must already be plain text (no ANSI) with rows separated by `\n`.
 *
 * `rendered` says the rows are the screen's own. Only then is a row break a
 * real wrap point, so only then are markers split at a hyphen rejoined — in a
 * raw stream a newline can sit between fragments painted anywhere.
 */
export function detectHandback(input: string, code: string, rendered = true): HandbackMatch | null {
  return scanHandback(input, code, rendered, false).match;
}

interface Opening {
  at: number;
  marker: string;
  report: HandbackReport;
}

/**
 * Every opening marker for `code` in `text`, in position order, of either
 * form: every request is offered both (#15982, #16190), and the code is fresh,
 * so either one carrying it is the agent's answer. The two share the closing
 * marker, and neither can start inside the other.
 */
function openingsOf(text: string, code: string): Opening[] {
  const forms: Array<Omit<Opening, "at">> = [
    { marker: handbackStartMarker(code), report: "done" },
    { marker: handbackNeedsYouMarker(code), report: "needs-you" },
  ];
  const openings: Opening[] = [];
  for (const form of forms) {
    for (
      let at = text.indexOf(form.marker);
      at !== -1;
      at = text.indexOf(form.marker, at + form.marker.length)
    ) {
      openings.push({ at, ...form });
    }
  }
  return openings.sort((a, b) => a.at - b.at);
}

/**
 * {@link detectHandback}, also saying which form the marker took and whether a
 * status-line marker was passed over.
 */
function scanHandback(
  input: string,
  code: string,
  rendered: boolean,
  skipProvisional: boolean
): {
  match: HandbackMatch | null;
  report: HandbackReport;
  statusLine: boolean;
  /** A capture was passed over as provisional. */
  provisional: boolean;
} {
  if (!input) return { match: null, report: "done", statusLine: false, provisional: false };
  const text = rendered ? rejoinHyphenRowBreaks(input) : input;
  const end = handbackEndMarker(code);
  const openings = openingsOf(text, code);

  let statusLine = false;
  let provisional = false;
  const captures: Array<{ body: string; report: HandbackReport }> = [];
  let index = 0;
  while (index < openings.length) {
    const open = openings[index]!;
    const bodyStart = open.at + open.marker.length;
    const closeAt = text.indexOf(end, bodyStart);
    if (closeAt === -1) break;
    const next = openings[index + 1];
    if (next !== undefined && next.at < closeAt) {
      // Opened and never closed before the next opening marker, of either form.
      index += 1;
      continue;
    }
    const closeEnd = closeAt + end.length;
    if (isStatusLineMarker(text, open.at, closeEnd)) statusLine = true;
    else captures.push({ body: text.slice(bodyStart, closeAt), report: open.report });
    while (index < openings.length && openings[index]!.at < closeEnd) index += 1;
  }

  for (const { body: capture, report } of captures.reverse()) {
    // Bytes the capture never saw — cut by the semantic buffer, or cells a
    // repaint skipped over — could have held the placeholder.
    if (capture.includes(SEMANTIC_BUFFER_TRUNCATION_MARKER)) continue;
    if (capture.includes(RAW_CELLS_SKIPPED)) continue;
    const message = normalizeCapture(capture);
    // Checked on both forms: normalizing rejoins a placeholder wrapped across a
    // `>` gutter, while the raw capture keeps a `>` that closes the placeholder
    // at the start of a continuation row, which gutter stripping removes.
    if (isEchoedInstruction(capture) || isEchoedInstruction(message)) continue;
    // Passed over rather than ending the scan, so an earlier real summary
    // still answers.
    if (skipProvisional && isProvisionalHandbackMessage(message)) {
      provisional = true;
      continue;
    }
    return { match: capMessage(message), report, statusLine, provisional };
  }
  return { match: null, report: "done", statusLine, provisional };
}

// Cursor movement: up/down/forward/back, next/previous line, column, row and
// absolute position.
// eslint-disable-next-line no-control-regex -- intentional ESC in the CSI form
const CURSOR_MOVE_RE = /\x1b\[(\d*)(?:;\d*)?([A-Gdf]|H)/g;

/**
 * The raw semantic buffer as plain text. A one-cell cursor-forward is kept as a
 * space — TUIs, Claude Code pervasively, paint the gap between words that way.
 * Any other movement means the stream skipped cells it had painted before, so
 * it becomes {@link RAW_CELLS_SKIPPED} and no capture spanning it is trusted:
 * a cell-diff repaint of the echoed instruction can leave out the unchanged
 * `<summary>` between two markers it does rewrite.
 */
/** How much of the buffer's end the raw fallback reads; a marker is short and last. */
const RAW_TAIL_CHARS = 32_768;

export function rawHandbackText(semanticBuffer: readonly string[]): string {
  // Bounded from the end: a line with no newline keeps growing, and this runs
  // on every output sample while a handback is outstanding.
  const tail: string[] = [];
  let budget = RAW_TAIL_CHARS;
  for (let i = semanticBuffer.length - 1; i >= 0 && budget > 0; i--) {
    const line = semanticBuffer[i] ?? "";
    tail.unshift(line.length > budget ? line.slice(-budget) : line);
    budget -= line.length + 1;
  }
  const moves = tail
    .join("\n")
    .replace(CURSOR_MOVE_RE, (_sequence, count: string, op: string) =>
      op === "C" && Number(count || "1") <= 1 ? " " : RAW_CELLS_SKIPPED
    );
  return stripAnsiCodes(moves);
}

export interface HandbackHit {
  handback: TerminalHandback;
  code: string;
  /** Which marker the agent printed, as `handback.report` also says. */
  report: HandbackReport;
  /**
   * The request reports to Main's run consumers: a scheduled run's launch
   * prompt (#15982) or a prompt to an armed terminal (#16171).
   */
  run: boolean;
}

/**
 * The handback to record for a fresh capture, given the one already held.
 * A later submission clears the held one, so one still present answers the
 * same request: the capture keeps its first observation, and input typed
 * since then still reads as after the handback (#13128). An unchanged capture
 * keeps the held object itself.
 */
export function keepFirstObservation(
  previous: TerminalHandback | undefined,
  next: TerminalHandback
): TerminalHandback {
  if (previous === undefined || previous.submissionToken !== next.submissionToken) return next;
  if (
    previous.message === next.message &&
    previous.truncated === next.truncated &&
    previous.report === next.report
  ) {
    return previous;
  }
  return { ...next, observedAt: Math.min(previous.observedAt, next.observedAt) };
}

/**
 * Look for a marker for any of `requests` in the given texts, in order.
 *
 * Callers pass the rendered screen first: it is what the terminal actually
 * shows, so a TUI that paints by cursor addressing or cell diffs still reads
 * as text. The raw semantic buffer follows as the fallback for a screen that
 * has not caught up with the last chunk. Neither can manufacture a false hit —
 * the code is fresh — so reading both only adds recall. `skipProvisional`
 * passes over ellipsis-only summaries, for a sample taken while the agent works.
 */
export interface HandbackTextSource {
  read: () => string;
  /** The rows are rendered screen rows, not a raw stream. */
  rendered: boolean;
}

export function findHandback(
  sources: readonly HandbackTextSource[],
  requests: readonly HandbackRequest[],
  observedAt: number,
  options: { skipProvisional?: boolean } = {}
): HandbackHit | undefined {
  if (requests.length === 0) return undefined;
  // Codes the rendered screen shows only on a status line. The raw stream is
  // not asked to overrule that: it turns the carriage return a spinner repaints
  // with into a row break, so the spinner glyph falls off the marker's row.
  // Likewise for one it shows only with an ellipsis for a summary: raw bytes
  // the screen has since painted over could read as a summary.
  const screenOnly = new Set<string>();
  for (const source of sources) {
    const text = source.read();
    if (!text) continue;
    // Latest request first: it is the one the agent is answering.
    for (const request of [...requests].reverse()) {
      if (!source.rendered && screenOnly.has(request.code)) continue;
      const run = request.instruction === "run";
      const { match, report, statusLine, provisional } = scanHandback(
        text,
        request.code,
        source.rendered,
        options.skipProvisional === true
      );
      if (!match) {
        if (source.rendered && (statusLine || provisional)) screenOnly.add(request.code);
        continue;
      }
      return {
        code: request.code,
        report,
        run,
        handback: {
          message: match.message,
          report,
          observedAt,
          ...(request.submissionToken !== undefined
            ? { submissionToken: request.submissionToken }
            : {}),
          truncated: match.truncated,
        },
      };
    }
  }
  return undefined;
}
