import { z } from "zod";
import { MCP_RESPONSE_TEXT_MAX_BYTES } from "../config/mcpLimits.js";
import { utf8ByteLength } from "./boundedOutput.js";
import type { toWorktreeSummary } from "./worktreeSummary.js";

export type WorktreeSummary = ReturnType<typeof toWorktreeSummary>;

/**
 * Byte ceiling for one `worktree.list` page as compact JSON (#18463).
 *
 * Below the MCP cap rather than at it: a `host.call` carries the page as its
 * `result.structured`, and the wrapper around it costs about 150 bytes, up to
 * about 1.7 KiB when the caller's own call id escapes badly. A page at the cap
 * would pass the destination and be cut by the Shell, losing its structured
 * half there instead.
 */
export const WORKTREE_LIST_PAGE_MAX_BYTES = MCP_RESPONSE_TEXT_MAX_BYTES - 2 * 1024;

export const WORKTREE_LIST_LIMIT_MAX = 500;

/** Free-text fields an oversized row gives up, least useful first. */
const DROPPABLE_FIELDS = ["lastCommit", "issueTitle", "prTitle", "prUrl"] as const;
type DroppableField = (typeof DROPPABLE_FIELDS)[number];

export const WorktreeListArgsSchema = z
  .object({
    branch: z
      .string()
      .min(1)
      .optional()
      .describe("Exact branch name; none back means no worktree has it."),
    offset: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe("A page's `nextOffset`, sent with its `setFingerprint`."),
    limit: z
      .number()
      .int()
      .positive()
      .max(WORKTREE_LIST_LIMIT_MAX)
      .optional()
      .describe(`Most rows per page (max ${WORKTREE_LIST_LIMIT_MAX}).`),
    setFingerprint: z.string().min(1).optional().describe("From the page `nextOffset` came from."),
  })
  .refine((args) => !args.offset || args.setFingerprint !== undefined, {
    path: ["setFingerprint"],
    message: "Send the previous page's `setFingerprint` with `offset`.",
  })
  .optional();
export type WorktreeListArgs = z.infer<typeof WorktreeListArgsSchema>;

export interface WorktreeListRow extends WorktreeSummary {
  /** Fields nulled so this row fits a page on its own; their real values are not null. */
  omittedFields?: DroppableField[];
}

export interface WorktreeListPage {
  worktrees: WorktreeListRow[];
  total: number;
  hasMore: boolean;
  offset: number;
  nextOffset: number | null;
  setFingerprint: string;
  restarted: boolean;
}

/** Main first, then by id, so the renderer and the host page one order. */
function compareRows(a: WorktreeSummary, b: WorktreeSummary): number {
  if (a.isMain !== b.isMain) return a.isMain ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** cyrb53: a fast 53-bit string hash. Detects change; not a security check. */
function hash53(text: string, seed: number): number {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/**
 * Identity of the ordered set a continuation walks. Only what decides which row
 * sits at which offset: a title or status changing between pages moves nothing.
 */
function fingerprintOf(branch: string | null, rows: readonly WorktreeSummary[]): string {
  const text = JSON.stringify([
    1,
    branch,
    rows.map((row) => [row.id, row.path, row.branch, row.isMain]),
  ]);
  return [hash53(text, 0), hash53(text, 1)]
    .map((part) => part.toString(16).padStart(14, "0"))
    .join("");
}

const bytesOf = (value: unknown): number => utf8ByteLength(JSON.stringify(value));

/**
 * A worktree whose id, path and branch alone outgrow a page. Permanent for that
 * worktree, so callers report it as one rather than as a read worth retrying.
 */
export class WorktreeListRowTooLargeError extends Error {
  constructor(offset: number) {
    super(`The worktree at offset ${offset} is too large to list.`);
    this.name = "WorktreeListRowTooLargeError";
  }
}

/**
 * A row too large for a page of its own, with its free text dropped, longest
 * first, until it fits. Null when even its identity does not fit.
 */
function shrinkRow(row: WorktreeSummary, budget: number): WorktreeListRow | null {
  const omittedFields: DroppableField[] = [];
  let shrunk: WorktreeListRow = { ...row };
  const longestFirst = DROPPABLE_FIELDS.filter((field) => row[field] !== null).sort(
    (a, b) => bytesOf(row[b]) - bytesOf(row[a])
  );
  for (const field of longestFirst) {
    omittedFields.push(field);
    shrunk = { ...shrunk, [field]: null, omittedFields: [...omittedFields] };
    if (bytesOf(shrunk) <= budget) return shrunk;
  }
  return null;
}

/**
 * One page of a `worktree.list` (#18463), the same from a view's store and from
 * the workspace host.
 *
 * Pages are cut by bytes, so long paths, PR titles and escaping can't push one
 * past the response cap and cost it its structured half. A continuation carries
 * the fingerprint of the set it was cut from; when the set has changed, an
 * offset could skip or repeat a row, so the walk starts again from the top and
 * says so with `restarted`.
 */
export function buildWorktreeListPage(
  summaries: readonly WorktreeSummary[],
  args: WorktreeListArgs,
  maxBytes: number = WORKTREE_LIST_PAGE_MAX_BYTES
): WorktreeListPage {
  const branch = args?.branch ?? null;
  const matched = (branch === null ? summaries : summaries.filter((s) => s.branch === branch))
    .slice()
    .sort(compareRows);
  const total = matched.length;
  const setFingerprint = fingerprintOf(branch, matched);
  const requested = Math.max(Math.trunc(args?.offset ?? 0) || 0, 0);
  const restarted = requested > 0 && args?.setFingerprint !== setFingerprint;
  const offset = restarted ? 0 : Math.min(requested, total);
  const rowCap = Math.min(
    Math.max(Math.trunc(args?.limit ?? WORKTREE_LIST_LIMIT_MAX) || 1, 1),
    WORKTREE_LIST_LIMIT_MAX
  );

  // The envelope at its longest: `false` outspells `true`, and `nextOffset` is
  // either null or at most `total`.
  const envelope = (nextOffset: number | null): WorktreeListPage => ({
    worktrees: [],
    total,
    hasMore: false,
    offset,
    nextOffset,
    setFingerprint,
    restarted: false,
  });
  const envelopeBytes = Math.max(bytesOf(envelope(null)), bytesOf(envelope(total)));

  const worktrees: WorktreeListRow[] = [];
  let used = envelopeBytes;
  for (let index = offset; index < total && worktrees.length < rowCap; index++) {
    const row = matched[index]!;
    const separator = worktrees.length > 0 ? 1 : 0;
    const cost = bytesOf(row) + separator;
    if (used + cost <= maxBytes) {
      worktrees.push(row);
      used += cost;
      continue;
    }
    // A row that misses a page with others in it gets the next page to itself.
    if (worktrees.length > 0) break;
    const shrunk = shrinkRow(row, maxBytes - envelopeBytes);
    if (!shrunk) {
      throw new WorktreeListRowTooLargeError(index);
    }
    worktrees.push(shrunk);
    used += bytesOf(shrunk);
  }

  const end = offset + worktrees.length;
  const hasMore = end < total;
  return {
    worktrees,
    total,
    hasMore,
    offset,
    nextOffset: hasMore ? end : null,
    setFingerprint,
    restarted,
  };
}
