import { parseDiff } from "react-diff-view";
import type { HunkData } from "react-diff-view";
import { unified } from "unified";
import remarkParse from "remark-parse";
import type { Root, RootContent } from "mdast";
import type { GitStatus } from "@shared/types/git";
import {
  isFrontmatterNode,
  MARKDOWN_REMARK_PLUGINS,
} from "@/components/Markdown/markdownRemarkPlugins";
import {
  inlineChangeRanges,
  MAX_INLINE_TOKENS,
  NO_RANGES,
  type InlineCellBudget,
  type InlineRanges,
} from "./markdownInlineDiff";

/**
 * The rendered-Markdown diff engine (issue #12171): everything between a
 * unified patch and the block list `RenderedMarkdownDiff` paints. Pure and
 * synchronous — no React, no DOM — so the whole pipeline is unit-testable and
 * could move to a worker later without touching the component.
 *
 * Three stages, in order:
 *   1. Reconstruct the full old and new documents. Rendering a hunk in
 *      isolation is meaningless (a list item without its list, a table row
 *      without its header), so both sides must be whole documents.
 *   2. Split each side into top-level Markdown blocks and match them by an
 *      exact-source LCS, then pair the leftovers by similarity.
 *   3. Mark what changed inside each paired block, by aligning sentences and
 *      then words within an aligned pair (`markdownInlineDiff`).
 */

/** Why the rendered view can't be built from these inputs. */
export type MarkdownDiffFailure =
  | "unsupported-patch"
  | "source-required"
  | "source-mismatch"
  | "too-large";

/**
 * Ceilings. The reconstruction ceiling matches the diff viewer's full-file
 * expansion limit — both commit an unvirtualized document to the DOM, so the
 * point where that stops being responsive is the same. The block and cell
 * ceilings bound the two quadratic matrices; a document that trips one falls
 * back to the source diff rather than degrading silently.
 */
export const MARKDOWN_DIFF_MAX_LINES = 5000;
export const MARKDOWN_DIFF_MAX_BLOCKS = 500;
export const MARKDOWN_DIFF_MAX_INLINE_TOKENS = MAX_INLINE_TOKENS;
/**
 * Total word-LCS cells one document may spend. The per-pair token cap alone
 * bounds one matrix at ~16MB but says nothing about how many get built: a
 * document at the block ceiling can hold 250 modified pairs, which would run
 * ~1e9 cell updates synchronously inside a single render. Pairs past the budget
 * keep their whole-block treatment and lose only the finer emphasis.
 */
export const MARKDOWN_DIFF_MAX_INLINE_CELLS = 4_000_000;

/** Below this the two blocks are too different in length to be the same block. */
const PAIR_LENGTH_RATIO_FLOOR = 0.25;

/**
 * Similarity a removed/added pair must reach to render as one modified block
 * rather than two.
 *
 * Set from a measured corpus rather than by feel — see the pairing-corpus test,
 * which is the real specification. Across the cases a reader would call one
 * edited paragraph, the lowest score is 0.447 (a paragraph expanded by a third);
 * across the cases a reader would call two different paragraphs, the highest is
 * 0.331 (two paragraphs sharing only their boilerplate). This sits in the middle
 * of that gap with comparable headroom either side.
 *
 * It was 0.45, which is above the floor: the paragraph that opened this design
 * review scored 0.447 and rendered as two unrelated walls of text. A threshold
 * set flush against the lowest true positive has no tolerance at all.
 */
export const PAIR_SIMILARITY_THRESHOLD = 0.39;

export interface MarkdownBlock {
  /** mdast node type — `paragraph`, `list`, `table`, `code`, … */
  type: string;
  /**
   * The block's verbatim source slice, which with its type is its exact-match
   * identity.
   * Deliberately unnormalized: rendered mode always requests a
   * whitespace-sensitive patch, so a whitespace-only edit is a real edit here.
   */
  source: string;
  /** Visible text, flattened for similarity scoring and the word diff. */
  text: string;
  /**
   * Normalized identifiers this block resolves through document-level
   * definitions. A change to one of those definitions changes what the block
   * renders even when its own source is byte-identical, so they are tracked
   * per-block: comparing the document's definitions wholesale would mark every
   * referencing block as edited whenever any unrelated definition moved.
   */
  referenceIds: readonly string[];
  /**
   * Offsets into `text` where a structural child begins — a list item, a table
   * cell, a paragraph inside a blockquote. The inline diff treats each as a hard
   * segment boundary, which is what stops one cell's words matching another's.
   */
  segments: readonly number[];
}

export type { InlineCellBudget, InlineRanges, TextRange } from "./markdownInlineDiff";

export type MarkdownBlockChange =
  | { kind: "unchanged"; block: MarkdownBlock }
  | { kind: "removed"; block: MarkdownBlock }
  | { kind: "added"; block: MarkdownBlock }
  | { kind: "modified"; old: MarkdownBlock; new: MarkdownBlock; inline: InlineRanges };

export interface MarkdownDiffModel {
  changes: readonly MarkdownBlockChange[];
  /**
   * Link/image reference definitions from each side, appended to every block
   * before it renders. A definition lives anywhere in the document but is
   * referenced from a block, so a block rendered on its own would otherwise
   * lose the target. They render to nothing, so appending them unconditionally
   * costs a few bytes and removes a whole class of per-block bookkeeping.
   */
  oldDefinitions: string;
  newDefinitions: string;
  /**
   * No block changed. The source did (there was a patch), so the change was
   * invisible to the renderer: raw HTML under `skipHtml`, or trailing
   * whitespace. Callers say so rather than showing an empty pane.
   */
  identical: boolean;
}

export type MarkdownDiffResult =
  | { ok: true; model: MarkdownDiffModel }
  | { ok: false; reason: MarkdownDiffFailure };

/**
 * Split file content for comparison against a patch body.
 *
 * Unlike `DiffViewer`'s equivalent this KEEPS the empty trailing element a
 * newline-terminated file splits with, because the patch it is compared against
 * keeps it too: the added/untracked path in `WorkspaceService` builds its patch
 * by hand as `content.split("\n").map(l => "+" + l)`, so a file ending in a
 * newline contributes a final `+` line with nothing after it. Dropping the
 * element made every newline-terminated added Markdown file fail to
 * reconstruct.
 *
 * Carriage returns are stripped on both sides rather than one, so a CRLF file
 * matches whether or not the producer normalized them.
 */
function toComparableLines(source: string): string[] {
  // No empty-string special case: `"".split("\n")` is `[""]`, which is exactly
  // what the added-file producer emits for an empty file (one `+` line with
  // nothing after it). Returning no lines made every empty addition mismatch.
  return source.split("\n").map(stripCarriageReturn);
}

function stripCarriageReturn(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

/** Logical line count, ignoring the phantom element a trailing newline adds. */
function logicalLineCount(lines: readonly string[]): number {
  return lines.length > 1 && lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
}

/**
 * The hunk header's REAL line counts.
 *
 * `parseDiff` normalizes an omitted or zero count to 1, which erases the
 * difference between "one line" and "no lines on this side" — the shape every
 * addition, whole-file deletion and zero-context edit takes. The raw header
 * survives on the hunk, so read the counts from there and take only positions
 * from the parsed fields.
 */
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function rawHunkCounts(hunk: HunkData): { old: number; new: number } | null {
  const match = HUNK_HEADER_RE.exec(hunk.content ?? "");
  if (!match) return null;
  return {
    old: match[2] === undefined ? 1 : Number(match[2]),
    new: match[4] === undefined ? 1 : Number(match[4]),
  };
}

/**
 * Rebuild the old document by walking the new one and swapping each hunk's
 * new-side lines back for its old-side lines.
 *
 * Every line a hunk names is verified against the supplied source as it goes,
 * so a source that has drifted from the patch is rejected rather than rendered
 * as plausible-looking prose from a different revision. Lines in the gaps
 * between hunks are trusted, which is sound because the caller only offers this
 * mode for disk-backed diff sources and withdraws it the moment the worktree
 * store reports the file changed.
 */
function reverseApplyHunks(
  newLines: readonly string[],
  hunks: readonly HunkData[]
): string[] | null {
  const oldLines: string[] = [];
  // 1-based index of the next new-side line still to be consumed.
  let newCursor = 1;
  for (const hunk of hunks) {
    const counts = rawHunkCounts(hunk);
    if (!counts || !hunk.changes.length) return null;

    // Structural validation against the REAL counts, which the parsed fields
    // could not support. Without it a header may claim a span its body doesn't
    // fill, and the next hunk lands at an offset nothing checked — assembling a
    // document that never existed and presenting it as history.
    let bodyOld = 0;
    let bodyNew = 0;
    for (const change of hunk.changes) {
      if (change.type !== "insert") bodyOld++;
      if (change.type !== "delete") bodyNew++;
    }
    if (bodyOld !== counts.old || bodyNew !== counts.new) return null;

    // A zero-length side names the line BEFORE the range rather than its first
    // line, so a pure deletion under `diff.context=0` starts one line later
    // than its header reads, and a hunk emptying the file starts at 0.
    const start = counts.new === 0 ? hunk.newStart + 1 : hunk.newStart;
    if (start < newCursor) return null;
    for (let line = newCursor; line < start; line++) {
      const content = newLines[line - 1];
      if (content === undefined) return null;
      oldLines.push(content);
    }
    newCursor = start;
    for (const change of hunk.changes) {
      const content = stripCarriageReturn(change.content);
      if (change.type === "delete") {
        oldLines.push(content);
        continue;
      }
      if (newLines[newCursor - 1] !== content) return null;
      if (change.type === "normal") oldLines.push(content);
      newCursor++;
    }
  }
  for (let line = newCursor; line <= newLines.length; line++) {
    const content = newLines[line - 1];
    if (content === undefined) break;
    oldLines.push(content);
  }
  return oldLines;
}

/**
 * Rebuild a deleted file's content from the patch alone — every line is there.
 *
 * Held to the shape a real deletion has rather than merely to contiguity: every
 * change must be a delete and the new side must be genuinely empty. A patch
 * that only removes some lines from a still-present file satisfies contiguity,
 * and accepting it would present its surviving context lines as deleted prose.
 */
function oldSourceFromHunks(hunks: readonly HunkData[]): string[] | null {
  if (!hunks.length) return null;
  const oldLines: string[] = [];
  for (const hunk of hunks) {
    const counts = rawHunkCounts(hunk);
    if (!counts || counts.new !== 0 || !hunk.changes.length) return null;
    if (hunk.oldStart !== oldLines.length + 1) return null;
    if (hunk.changes.length !== counts.old) return null;
    for (const change of hunk.changes) {
      if (change.type !== "delete") return null;
      oldLines.push(stripCarriageReturn(change.content));
    }
  }
  return oldLines;
}

export interface ReconstructInput {
  /** Raw unified patch text, as `useDiffContent` returns it. */
  diff: string;
  /** Whole new-side file from disk; absent for a deleted file. */
  newSource: string | undefined;
  status: GitStatus;
}

export interface MarkdownDocuments {
  old: string;
  new: string;
}

/**
 * Recover both whole documents from the patch plus the new side on disk.
 * A new IPC returning the old blob would be more direct, but the only existing
 * git blob reader is exposed behind an image-MIME gate that returns data URLs,
 * so reaching it would mean designing a new text-blob channel for a view that
 * this reconstruction already serves.
 */
export function reconstructMarkdownDocuments(
  input: ReconstructInput
): { ok: true; documents: MarkdownDocuments } | { ok: false; reason: MarkdownDiffFailure } {
  let files;
  try {
    files = parseDiff(input.diff);
  } catch (error) {
    console.warn("[markdownBlockDiff] failed to parse diff", error);
    return { ok: false, reason: "unsupported-patch" };
  }
  if (files.length !== 1) return { ok: false, reason: "unsupported-patch" };
  const file = files[0];
  const hunks = file?.hunks ?? [];

  if (input.status === "deleted") {
    // The patch must agree that this is a deletion, not just the caller. A
    // panel holds the status it was opened with, and a zero-context patch that
    // merely strips a file's opening lines has the same hunk shape as a whole
    // file removed — accepting it would present surviving prose as deleted.
    if (file?.type !== "delete") return { ok: false, reason: "unsupported-patch" };
    // An empty file's deletion is metadata only; there is no hunk to rebuild.
    if (!hunks.length) return { ok: true, documents: { old: "", new: "" } };
    const oldLines = oldSourceFromHunks(hunks);
    if (!oldLines) return { ok: false, reason: "unsupported-patch" };
    if (oldLines.length > MARKDOWN_DIFF_MAX_LINES) return { ok: false, reason: "too-large" };
    return { ok: true, documents: { old: oldLines.join("\n"), new: "" } };
  }

  if (input.newSource === undefined) return { ok: false, reason: "source-required" };
  const newLines = toComparableLines(input.newSource);
  if (logicalLineCount(newLines) > MARKDOWN_DIFF_MAX_LINES) {
    return { ok: false, reason: "too-large" };
  }

  // A pure rename, copy or mode change carries no hunks: the content is
  // identical on both sides, and the rename is the whole story.
  //
  // Guarded on the header because `parseDiff` reports any text it cannot
  // understand as a hunkless "modify" of a file named `a` — indistinguishable
  // from a real rename by shape alone. Without this, arbitrary junk would
  // reconstruct as "both sides equal the file on disk" and render a clean,
  // entirely fictional no-op diff.
  if (!hunks.length) {
    if (!input.diff.trimStart().startsWith("diff --git ")) {
      return { ok: false, reason: "unsupported-patch" };
    }
    const content = newLines.join("\n");
    return { ok: true, documents: { old: content, new: content } };
  }

  const oldLines = reverseApplyHunks(newLines, hunks);
  if (!oldLines) return { ok: false, reason: "source-mismatch" };
  if (logicalLineCount(oldLines) > MARKDOWN_DIFF_MAX_LINES) {
    return { ok: false, reason: "too-large" };
  }
  return { ok: true, documents: { old: oldLines.join("\n"), new: newLines.join("\n") } };
}

// Frozen once: building the processor per parse re-runs plugin attachment for
// every document, and both sides of every file go through it.
const markdownProcessor = unified().use(remarkParse).use(MARKDOWN_REMARK_PLUGINS).freeze();

const REFERENCE_TYPES: ReadonlySet<string> = new Set([
  "linkReference",
  "imageReference",
  "footnoteReference",
]);

/** Every definition identifier this block resolves through. */
function referenceIdsOf(node: RootContent): string[] {
  const ids = new Set<string>();
  const walk = (current: unknown): void => {
    if (typeof current !== "object" || current === null) return;
    const candidate = current as { type?: string; identifier?: unknown; children?: unknown };
    if (
      candidate.type !== undefined &&
      REFERENCE_TYPES.has(candidate.type) &&
      typeof candidate.identifier === "string"
    ) {
      ids.add(candidate.identifier);
    }
    if (Array.isArray(candidate.children)) {
      for (const child of candidate.children) walk(child);
    }
  };
  walk(node);
  return [...ids];
}

/**
 * Concatenate every visible character a node contributes, in document order.
 *
 * The offsets this produces are matched against the rendered tree before any
 * inline mark is placed, so the traversal deliberately mirrors what
 * `mdast-util-to-hast` emits: a fence body gains the trailing newline the hast
 * `code` handler adds, a hard break is a newline, and raw HTML contributes
 * nothing because `skipHtml` drops it before it renders. Where the two still
 * disagree the renderer notices and falls back to whole-block marking, so this
 * needs to be right for the common shapes rather than exhaustive.
 */
/**
 * Node types whose start is a hard boundary in the flattened text.
 *
 * A list's items and a table's cells contribute their characters with NOTHING
 * between them — mdast-util-to-hast's layout whitespace carries no source
 * position, so `collectTextNodes` drops it and the two flattenings only agree if
 * this one drops it too. The consequence is that a whole table flattens to one
 * unbroken string, and a word diff run over it anchors the `O` of one cell's
 * "Option-Command-O" against the identical `O` in a completely different cell.
 *
 * Recording where each structural child STARTS costs nothing in the text and
 * gives the inline diff the boundaries it cannot otherwise see.
 */
const STRUCTURAL_BOUNDARY_TYPES: ReadonlySet<string> = new Set([
  "listItem",
  "tableRow",
  "tableCell",
  "paragraph",
  "heading",
  "blockquote",
  "code",
]);

function flattenText(node: RootContent): { text: string; boundaries: number[] } {
  const parts: string[] = [];
  const boundaries: number[] = [];
  let length = 0;
  const push = (value: string): void => {
    parts.push(value);
    length += value.length;
  };
  const walk = (current: unknown): void => {
    if (typeof current !== "object" || current === null) return;
    const candidate = current as { type?: string; value?: unknown; children?: unknown };
    if (candidate.type === "html") return;
    if (candidate.type !== undefined && STRUCTURAL_BOUNDARY_TYPES.has(candidate.type)) {
      if (boundaries[boundaries.length - 1] !== length) boundaries.push(length);
    }
    if (typeof candidate.value === "string") {
      push(candidate.type === "code" && candidate.value ? `${candidate.value}\n` : candidate.value);
      return;
    }
    // A break is a visible boundary; without a separator the words either side
    // of it fuse into one token and the word diff reports a spurious edit.
    if (candidate.type === "break") {
      push("\n");
      return;
    }
    if (Array.isArray(candidate.children)) {
      for (const child of candidate.children) walk(child);
    }
  };
  walk(node);
  return { text: parts.join(""), boundaries };
}

export interface ParsedMarkdown {
  blocks: readonly MarkdownBlock[];
  /** Every definition's source, for appending to the blocks that cite them. */
  definitions: string;
  /** Definition source by normalized identifier, for detecting what moved. */
  definitionsById: ReadonlyMap<string, string>;
}

/**
 * Split a document into the top-level blocks the rendered diff marks up.
 *
 * Every top-level mdast child is one block, so a list or a table stays atomic:
 * splitting them would emit invalid HTML fragments, and it is also the honest
 * granularity — restructuring a list is a change to the list.
 *
 * Raw `html` nodes are dropped rather than kept as blocks. `MarkdownDocument`
 * renders with `skipHtml` and no `rehype-raw`, which is the boundary that lets
 * arbitrary repo files render inside an Electron renderer at all; a retained
 * html block would be an empty tinted box standing for something invisible.
 */
export function parseMarkdownBlocks(input: string): ParsedMarkdown {
  // The parser skips one leading byte order mark and its offsets don't count
  // it, so the slices come from the input without it. Slicing the input itself
  // would cut every block one character short, front matter's closing fence
  // included; parsing the stripped copy would skip a second mark as well.
  const source = input.startsWith("\uFEFF") ? input.slice(1) : input;
  let tree: Root;
  try {
    tree = markdownProcessor.parse(input);
  } catch (error) {
    console.warn("[markdownBlockDiff] failed to parse markdown", error);
    return { blocks: [], definitions: "", definitionsById: new Map() };
  }
  const blocks: MarkdownBlock[] = [];
  const definitions: string[] = [];
  const definitionsById = new Map<string, string>();
  for (const node of tree.children) {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) continue;
    const slice = source.slice(start, end);
    // Footnote definitions ride with link definitions rather than standing as
    // blocks of their own. A footnote definition rendered alone produces no
    // visible output, and the paragraph citing it would render a literal
    // `[^1]` — between them the note's text would vanish from the diff.
    if (node.type === "definition" || node.type === "footnoteDefinition") {
      definitions.push(slice);
      definitionsById.set(node.identifier, slice);
      continue;
    }
    if (node.type === "html") continue;
    // Blank front matter renders nothing either (see `markdownRemarkPlugins`).
    if (isFrontmatterNode(node) && !node.value.trim()) continue;
    const flattened = flattenText(node);
    blocks.push({
      type: node.type,
      source: slice,
      text: flattened.text,
      referenceIds: referenceIdsOf(node),
      segments: flattened.boundaries,
    });
  }
  return { blocks, definitions: definitions.join("\n\n"), definitionsById };
}

/**
 * Indices of a longest common subsequence of two arrays, by exact equality.
 * Uint32Array over a nested array keeps a 500×500 table at 1MB and flat.
 */
function longestCommonSubsequence(
  left: readonly string[],
  right: readonly string[]
): Array<[number, number]> {
  const rows = left.length + 1;
  const cols = right.length + 1;
  const table = new Uint32Array(rows * cols);
  for (let i = left.length - 1; i >= 0; i--) {
    for (let j = right.length - 1; j >= 0; j--) {
      table[i * cols + j] =
        left[i] === right[j]
          ? (table[(i + 1) * cols + j + 1] ?? 0) + 1
          : Math.max(table[(i + 1) * cols + j] ?? 0, table[i * cols + j + 1] ?? 0);
    }
  }
  const matches: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    if (left[i] === right[j]) {
      matches.push([i, j]);
      i++;
      j++;
    } else if ((table[(i + 1) * cols + j] ?? 0) >= (table[i * cols + j + 1] ?? 0)) {
      // Ties drop the left element first, so duplicate blocks anchor
      // deterministically to their earliest counterpart.
      i++;
    } else {
      j++;
    }
  }
  return matches;
}

const WORD_TOKEN_RE = /\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]+/gu;

function tokenize(text: string): string[] {
  return text.match(WORD_TOKEN_RE) ?? [];
}

interface TokenStats {
  bag: Map<string, number>;
  count: number;
}

/** Multiset of lowercased non-whitespace tokens, for the similarity score. */
function tokenStats(text: string): TokenStats {
  const bag = new Map<string, number>();
  let count = 0;
  for (const token of tokenize(text)) {
    if (!/\S/.test(token)) continue;
    const key = token.toLowerCase();
    bag.set(key, (bag.get(key) ?? 0) + 1);
    count++;
  }
  return { bag, count };
}

function commonAffixLength(a: string, b: string, fromEnd: boolean): number {
  const limit = Math.min(a.length, b.length);
  let count = 0;
  while (count < limit) {
    const left = fromEnd ? a[a.length - 1 - count] : a[count];
    const right = fromEnd ? b[b.length - 1 - count] : b[count];
    if (left !== right) break;
    count++;
  }
  return count;
}

/**
 * How alike two same-type blocks are, in [0, 1].
 *
 * Token overlap carries the score because prose edits keep most of their words;
 * the shared prefix/suffix term is the tiebreak that favours a block edited at
 * one end over an unrelated one of similar vocabulary — the same shape of
 * judgment `diffTokenizer`'s `edgeSimilarity` makes for line pairing.
 *
 * The length term is deliberately soft. Dice already charges for a length
 * mismatch — it divides by the sum of both token counts, so a paragraph that
 * grew loses score for the words it gained — and multiplying that by the raw
 * length ratio charged for it a second time. The paragraph that opened this
 * review is the case: an agent expanded it by a third while keeping most of its
 * wording, and it scored 0.38 against a 0.45 threshold, so the two halves of one
 * obvious edit rendered as two unrelated walls of text. Halving the term's reach
 * puts it at 0.52 without moving a genuinely unrelated pair anywhere near the
 * threshold, because those fail on dice rather than on length.
 *
 * `PAIR_LENGTH_RATIO_FLOOR` still gates outright: a block that grew tenfold is
 * not the same block whatever its vocabulary says.
 */
export function blockSimilarity(oldText: string, newText: string): number {
  return similarityFrom(oldText, newText, tokenStats(oldText), tokenStats(newText));
}

/**
 * The scoring itself, taking token stats the caller already holds. `pairGap`
 * compares every candidate against every other, so recomputing both bags per
 * comparison would re-tokenize each block once per counterpart.
 */
function similarityFrom(
  oldText: string,
  newText: string,
  oldStats: TokenStats,
  newStats: TokenStats
): number {
  if (oldText === "" || newText === "") return 0;
  const minLength = Math.min(oldText.length, newText.length);
  const maxLength = Math.max(oldText.length, newText.length);
  const lengthRatio = minLength / maxLength;
  if (lengthRatio < PAIR_LENGTH_RATIO_FLOOR) return 0;

  if (oldStats.count === 0 || newStats.count === 0) return 0;
  let overlap = 0;
  for (const [token, count] of oldStats.bag) {
    overlap += Math.min(count, newStats.bag.get(token) ?? 0);
  }
  const dice = (2 * overlap) / (oldStats.count + newStats.count);

  const prefix = commonAffixLength(oldText, newText, false);
  const suffix = Math.min(commonAffixLength(oldText, newText, true), minLength - prefix);
  const edge = (prefix + Math.max(suffix, 0)) / minLength;

  return (0.5 + 0.5 * lengthRatio) * (0.8 * dice + 0.2 * edge);
}

/**
 * Word- and sentence-level ranges for one modified pair.
 *
 * The judgment lives in `markdownInlineDiff`, which aligns sentences before it
 * looks at words. This wrapper keeps the block engine's own ceilings in one
 * place and gives the call site a name that says what it produces.
 */
export function inlineWordRanges(
  oldBlock: Pick<MarkdownBlock, "text" | "segments">,
  newBlock: Pick<MarkdownBlock, "text" | "segments">,
  budget?: InlineCellBudget
): InlineRanges {
  return inlineChangeRanges(oldBlock, newBlock, budget);
}

/**
 * Pair the leftovers between two exact-match anchors.
 *
 * A score-maximizing walk rather than greedy nearest-match: greedy pairing
 * crosses over when a block is inserted mid-gap, which reads as two unrelated
 * blocks being "edited into" each other. Only same-type candidates are
 * considered, so a list item promoted to a blockquote necessarily degrades to a
 * removal followed by an addition — the legible failure the issue asks for
 * rather than a nonsense edit.
 */
function pairGap(
  oldBlocks: readonly MarkdownBlock[],
  newBlocks: readonly MarkdownBlock[],
  budget: InlineCellBudget
): MarkdownBlockChange[] {
  if (!oldBlocks.length) return newBlocks.map((block) => ({ kind: "added" as const, block }));
  if (!newBlocks.length) return oldBlocks.map((block) => ({ kind: "removed" as const, block }));

  const rows = oldBlocks.length + 1;
  const cols = newBlocks.length + 1;
  const scores = new Float64Array(rows * cols);
  const candidate = new Float64Array(oldBlocks.length * newBlocks.length);
  // Tokenized once per block rather than once per comparison — the matrix is
  // quadratic, so the difference is a block's tokens counted once against being
  // counted for every counterpart it is measured against.
  const oldStats = oldBlocks.map((block) => tokenStats(block.text));
  const newStats = newBlocks.map((block) => tokenStats(block.text));
  for (let i = 0; i < oldBlocks.length; i++) {
    const oldBlock = oldBlocks[i];
    const oldStat = oldStats[i];
    if (!oldBlock || !oldStat) continue;
    for (let j = 0; j < newBlocks.length; j++) {
      const newBlock = newBlocks[j];
      const newStat = newStats[j];
      if (!newBlock || !newStat) continue;
      const score =
        oldBlock.type === newBlock.type
          ? similarityFrom(oldBlock.text, newBlock.text, oldStat, newStat)
          : 0;
      candidate[i * newBlocks.length + j] = score >= PAIR_SIMILARITY_THRESHOLD ? score : 0;
    }
  }
  for (let i = oldBlocks.length - 1; i >= 0; i--) {
    for (let j = newBlocks.length - 1; j >= 0; j--) {
      const paired =
        (candidate[i * newBlocks.length + j] ?? 0) > 0
          ? (candidate[i * newBlocks.length + j] ?? 0) + (scores[(i + 1) * cols + j + 1] ?? 0)
          : -1;
      scores[i * cols + j] = Math.max(
        paired,
        scores[(i + 1) * cols + j] ?? 0,
        scores[i * cols + j + 1] ?? 0
      );
    }
  }

  const changes: MarkdownBlockChange[] = [];
  let i = 0;
  let j = 0;
  while (i < oldBlocks.length && j < newBlocks.length) {
    const score = candidate[i * newBlocks.length + j] ?? 0;
    const paired = score > 0 ? score + (scores[(i + 1) * cols + j + 1] ?? 0) : -1;
    const current = scores[i * cols + j] ?? 0;
    const oldBlock = oldBlocks[i];
    const newBlock = newBlocks[j];
    if (!oldBlock || !newBlock) break;
    if (paired === current) {
      changes.push({
        kind: "modified",
        old: oldBlock,
        new: newBlock,
        // A fence's body is highlighted source, not prose; word marks inside it
        // fight the syntax colouring for the same characters. The block keeps
        // its removed/added treatment, which is the readable signal there.
        inline: oldBlock.type === "code" ? NO_RANGES : inlineWordRanges(oldBlock, newBlock, budget),
      });
      i++;
      j++;
    } else if (current === (scores[(i + 1) * cols + j] ?? 0)) {
      changes.push({ kind: "removed", block: oldBlock });
      i++;
    } else {
      changes.push({ kind: "added", block: newBlock });
      j++;
    }
  }
  for (; i < oldBlocks.length; i++) {
    const block = oldBlocks[i];
    if (block) changes.push({ kind: "removed", block });
  }
  for (; j < newBlocks.length; j++) {
    const block = newBlocks[j];
    if (block) changes.push({ kind: "added", block });
  }
  return changes;
}

/** Match blocks exactly, then pair what's left in each gap by similarity. */
export function diffMarkdownBlocks(
  oldBlocks: readonly MarkdownBlock[],
  newBlocks: readonly MarkdownBlock[],
  /**
   * Identifiers whose definition differs between the two sides. A block whose
   * own source is byte-identical still renders differently when a definition it
   * resolves through has moved, so those blocks cannot anchor as unchanged.
   */
  changedDefinitionIds: ReadonlySet<string> = new Set()
): { ok: true; changes: MarkdownBlockChange[] } | { ok: false; reason: MarkdownDiffFailure } {
  if (oldBlocks.length > MARKDOWN_DIFF_MAX_BLOCKS || newBlocks.length > MARKDOWN_DIFF_MAX_BLOCKS) {
    return { ok: false, reason: "too-large" };
  }
  // Keyed on the type as well as the source: the same bytes can parse as two
  // kinds of block, as a `+++` fenced block is TOML front matter at the top of
  // a document and a paragraph anywhere else, and those render differently.
  const identity = (block: MarkdownBlock) => `${block.type}\n${block.source}`;
  const anchors = longestCommonSubsequence(oldBlocks.map(identity), newBlocks.map(identity));
  const budget: InlineCellBudget = { remaining: MARKDOWN_DIFF_MAX_INLINE_CELLS };
  const changes: MarkdownBlockChange[] = [];
  let oldCursor = 0;
  let newCursor = 0;
  for (const [oldIndex, newIndex] of anchors) {
    changes.push(
      ...pairGap(oldBlocks.slice(oldCursor, oldIndex), newBlocks.slice(newCursor, newIndex), budget)
    );
    const oldBlock = oldBlocks[oldIndex];
    const newBlock = newBlocks[newIndex];
    if (!oldBlock || !newBlock) continue;
    // Identical source, but it renders through a definition that moved — so the
    // block really did change and must not be reported as untouched. The word
    // marks stay empty: the text is the same, the target behind it is not.
    //
    // Both sides' identifiers count. Removing a definition outright makes the
    // new side parse `[docs][d]` as literal text with no reference at all, so
    // testing the new block alone would miss exactly the case where the
    // rendered output changed most.
    const touchesMovedDefinition =
      oldBlock.referenceIds.some((id) => changedDefinitionIds.has(id)) ||
      newBlock.referenceIds.some((id) => changedDefinitionIds.has(id));
    changes.push(
      touchesMovedDefinition
        ? { kind: "modified", old: oldBlock, new: newBlock, inline: NO_RANGES }
        : { kind: "unchanged", block: newBlock }
    );
    oldCursor = oldIndex + 1;
    newCursor = newIndex + 1;
  }
  changes.push(...pairGap(oldBlocks.slice(oldCursor), newBlocks.slice(newCursor), budget));
  return { ok: true, changes };
}

/** The whole pipeline: patch plus disk source in, block changes out. */
export function buildMarkdownDiff(input: ReconstructInput): MarkdownDiffResult {
  const reconstructed = reconstructMarkdownDocuments(input);
  if (!reconstructed.ok) return reconstructed;

  const oldParsed = parseMarkdownBlocks(reconstructed.documents.old);
  const newParsed = parseMarkdownBlocks(reconstructed.documents.new);
  const changedDefinitionIds = new Set<string>();
  for (const id of new Set([
    ...oldParsed.definitionsById.keys(),
    ...newParsed.definitionsById.keys(),
  ])) {
    if (oldParsed.definitionsById.get(id) !== newParsed.definitionsById.get(id)) {
      changedDefinitionIds.add(id);
    }
  }
  const diffed = diffMarkdownBlocks(oldParsed.blocks, newParsed.blocks, changedDefinitionIds);
  if (!diffed.ok) return diffed;

  return {
    ok: true,
    model: {
      changes: diffed.changes,
      oldDefinitions: oldParsed.definitions,
      newDefinitions: newParsed.definitions,
      identical: diffed.changes.every((change) => change.kind === "unchanged"),
    },
  };
}
