import {
  useState,
  useEffect,
  useCallback,
  useRef,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { isPointerClaimed } from "@/lib/pointerClaim";
import {
  RefreshCw,
  XCircle,
  ArrowUp,
  GitCommitHorizontal,
  Check,
  ChevronRight,
  Copy,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/EmptyState";
import { FactSeparator } from "@/components/ui/FactSeparator";
import { KbdChord } from "@/components/ui/Kbd";
import { SearchField } from "@/components/ui/SearchField";
import { SkeletonBone, SkeletonHint } from "@/components/ui/Skeleton";
import { useScrollShadowOverlays } from "@/components/ui/ScrollShadow";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import {
  UI_ANIMATION_DURATION,
  UI_DOHERTY_THRESHOLD,
  UI_STILL_WORKING_MS,
} from "@/lib/animationUtils";
import { useDebounce } from "@/hooks/useDebounce";
import { useDeferredLoading } from "@/hooks/useDeferredLoading";
import { LiveAgeText } from "@/components/ui/LiveAgeText";
import { formatErrorMessage } from "@shared/utils/errorMessage";
import { classifyGitError, getGitRecoveryHint } from "@shared/utils/gitOperationErrors";
import { logError } from "@/utils/logger";
import type { GitCommit, GitPushCommitPreview } from "@shared/types/git";
import { SpinningIcon } from "@/components/ui/SpinningIcon";
import { keyBelongsToField, stepListboxCursor } from "@/hooks/useListboxCursor";
import { FORGE_DROPDOWN_PANEL_SIZE } from "./forgeStatsDropdownContract";

// The commits pill's list (issue #10414). Commit history is local git data, not
// forge data, so the host renders it when no forge provider supplies a stats
// dropdown view, and forge plugins render it too, adding their own footer
// action. Self-contained: owns its fetch, search, pagination, and keyboard
// navigation; FixedDropdown (via ForgeStatPill) owns the portal, positioning,
// and dismiss behavior.
//
// Chrome follows the forge issue/PR dropdowns: a fixed
// 450×500 panel, the search shell as the region's one accent, a grid popup so
// rows may carry a control, and the shared highlight fill on the cursor row.

interface LocalCommitsDropdownProps {
  cwd: string;
  branch?: string;
  open: boolean;
  initialCount?: number | null;
  onClose?: () => void;
  /** A forge's way out to its own commit view, set at the footer's trailing edge. */
  footerAction?: ReactNode;
}

const PAGE_SIZE = 30;

const HASH_QUERY_RE = /^[0-9a-f]{4,40}$/i;

// Last unsearched first page per `cwd branch` scope. The commits pill unmounts
// its content on close, so without this every open waited on a fresh git read
// before showing a row; with it the reopen paints the last page at once and
// the open-time fetch revalidates it in place.
const firstPageCache = new Map<string, GitCommit[]>();
const FIRST_PAGE_CACHE_LIMIT = 16;

/** Test seam: the cache is module state and would otherwise leak across cases. */
export function resetCommitsFirstPageCacheForTests(): void {
  firstPageCache.clear();
}

function rememberFirstPage(scopeKey: string, items: GitCommit[]): void {
  firstPageCache.delete(scopeKey);
  firstPageCache.set(scopeKey, items);
  if (firstPageCache.size > FIRST_PAGE_CACHE_LIMIT) {
    const oldest = firstPageCache.keys().next().value;
    if (oldest !== undefined) firstPageCache.delete(oldest);
  }
}

function commitMatchesQuery(commit: GitCommit, lowerQuery: string): boolean {
  if (HASH_QUERY_RE.test(lowerQuery) && commit.hash.toLowerCase().startsWith(lowerQuery)) {
    return true;
  }
  return (
    commit.message.toLowerCase().includes(lowerQuery) ||
    (commit.body?.toLowerCase().includes(lowerQuery) ?? false)
  );
}

/**
 * Rows to show while a typed query waits out the debounce. The server search
 * (`git log --grep -i`, plus a hash-prefix lookup) is the answer; this answers
 * the keystroke in the meantime from commits already loaded — the unsearched
 * first page and the current results — so the list narrows as the user types
 * instead of sitting still for the debounce and the git round trip. It never
 * invents an empty state: with no local match the current rows stay until the
 * server says otherwise.
 */
function previewCommits(query: string, current: GitCommit[], unfiltered: GitCommit[]): GitCommit[] {
  if (!query) return unfiltered.length > 0 ? unfiltered : current;
  const lowerQuery = query.toLowerCase();
  const seen = new Set<string>();
  const matches: GitCommit[] = [];
  for (const commit of [...unfiltered, ...current]) {
    if (seen.has(commit.hash)) continue;
    seen.add(commit.hash);
    if (commitMatchesQuery(commit, lowerQuery)) matches.push(commit);
  }
  if (matches.length > 0) return matches;
  // An empty `current` can be an older query's answer landing mid-typing; the
  // unsearched page says less that is wrong about the query being typed.
  return current.length > 0 ? current : unfiltered;
}
const COPY_FEEDBACK_MS = 2000;
// The push range read is capped in main; the rows it names are the only ones
// this list marks. A row outside it is never called "pushed".
const PUSH_RANGE_LIMIT = 100;

// Mirrors a rendered commit row (py-2.5 + title + metadata) so skeleton rows
// don't shift the layout when real content lands.
const COMMIT_ROW_HEIGHT_PX = 58;

// The body's grid-rows transition runs on the shared state-change tier; the
// reveal scroll waits a frame past it so it measures the settled height.
const EXPAND_REVEAL_DELAY_MS = UI_ANIMATION_DURATION + 16;

const LIST_ID = "local-commit-list";
const LOAD_MORE_ID = "local-commit-load-more";
const optionIdFor = (hash: string) => `local-commit-row-${hash}`;

const skeletonRowCount = (initialCount: number | null | undefined) =>
  Math.max(1, Math.min(initialCount ?? 3, 8));

type PushStatus =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ready"; preview: GitPushCommitPreview; hashes: Set<string> }
  | { kind: "no-destination" }
  | { kind: "failed" };

/**
 * What git said, without the transport around it. Electron prefixes every
 * rejected invoke with "Error invoking remote method '<channel>': Error: ",
 * which is plumbing, not information.
 */
function describeReadError(error: unknown, fallback: string): string {
  const reason = classifyGitError(error);
  // Name the fix, so the Retry beside it is the step after it rather than a
  // button that can only fail the same way again.
  if (reason === "not-a-repository") {
    return "This folder isn't a Git repository. Run git init here, then retry.";
  }
  const hint = reason === "unknown" ? undefined : getGitRecoveryHint(reason);
  if (hint) return hint;
  const cleaned = formatErrorMessage(error, fallback)
    .replace(/^Error invoking remote method '[^']+': /, "")
    .replace(/^(?:Error: )+/, "")
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > 140 ? `${cleaned.slice(0, 139)}…` : cleaned;
}

// Commit bodies are conventionally hard-wrapped at ~72 columns. In the narrow
// dropdown panel those hard breaks collide with the panel's own soft wrapping,
// producing ragged double-wrapped text (issue #10718). Reflow continuation
// prose lines back into their paragraph so soft-wrapping is the only break,
// while preserving structure that depends on its own line breaks: blank lines
// (paragraph separators), list items, indented/code lines, and `Key: value`
// trailers (Co-authored-by:, Signed-off-by:, Fixes:, …). The <pre> keeps
// whitespace-pre-wrap + break-words so long unwrapped lines (e.g. pasted URLs)
// still wrap. Pure, non-throwing, and idempotent.
export function reflowCommitBody(body: string): string {
  if (!body) return body;

  const lines = body.replace(/\r\n?/g, "\n").split("\n");

  const isBlank = (line: string) => line.trim() === "";
  const isFenceDelimiter = (line: string) => line.startsWith("```");
  // Lines whose own break is meaningful regardless of context. (Fence
  // delimiters and fenced content are handled separately via inFence below.)
  const isAlwaysStructural = (line: string) =>
    /^\s/.test(line) || // indented / code / continuation line
    /^\s*[-*+]\s/.test(line) || // bullet list item
    /^\s*\d+[.)]\s/.test(line); // numbered list item
  // Trailer-shaped line (`Key: value`, incl. `BREAKING CHANGE:`). Only counts
  // as structural inside a trailer block (see below) so a wrapped prose line
  // that merely starts "Word: …" still reflows.
  const isTrailerShaped = (line: string) =>
    /^[A-Za-z][A-Za-z0-9-]*:\s/.test(line) || /^BREAKING CHANGE:\s/.test(line);

  const out: string[] = [];
  let paragraph: string[] = [];

  const flush = () => {
    if (paragraph.length > 0) {
      out.push(paragraph.join(" "));
      paragraph = [];
    }
  };

  // A trailer block is a run of `Key: value` lines that begins after a blank
  // line (or at the body start) — matching git's own trailer convention. Mid-
  // paragraph lines that happen to look like trailers are treated as prose.
  let prevBlank = true;
  let inTrailerBlock = false;
  // Track whether we're between fence delimiters. Inside a fence every line is
  // verbatim code — even unindented ones — so it must not join the paragraph
  // buffer the way a wrapped prose line would.
  let inFence = false;

  for (const line of lines) {
    if (isFenceDelimiter(line)) {
      flush();
      out.push(line);
      inFence = !inFence;
      prevBlank = false;
      inTrailerBlock = false;
      continue;
    }

    if (inFence) {
      flush();
      out.push(line);
      prevBlank = false;
      inTrailerBlock = false;
      continue;
    }

    if (isBlank(line)) {
      flush();
      out.push(line);
      prevBlank = true;
      inTrailerBlock = false;
      continue;
    }

    const isTrailer: boolean = isTrailerShaped(line) && (prevBlank || inTrailerBlock);
    if (isAlwaysStructural(line) || isTrailer) {
      flush();
      out.push(line);
      inTrailerBlock = isTrailer;
    } else {
      paragraph.push(line.replace(/\s+$/, ""));
      inTrailerBlock = false;
    }
    prevBlank = false;
  }
  flush();

  return out.join("\n");
}

function LocalCommitsSkeleton({ count }: { count: number | null | undefined }) {
  return (
    <div aria-hidden="true">
      {Array.from({ length: skeletonRowCount(count) }).map((_, i) => (
        <div
          key={i}
          className="flex items-start gap-2 px-3 py-2.5 box-border"
          style={{ height: `${COMMIT_ROW_HEIGHT_PX}px` }}
        >
          <SkeletonBone className="size-4 mt-0.5 shrink-0 rounded-full" />
          <div className="flex-1 min-w-0">
            <SkeletonBone className="h-5 w-3/4 rounded-[var(--radius-sm)]" />
            <div className="mt-0.5 flex items-center gap-1.5">
              <SkeletonBone className="h-4 w-20 rounded-[var(--radius-sm)]" />
              <SkeletonBone className="h-4 w-12 rounded-[var(--radius-sm)]" />
              <SkeletonBone className="ml-auto h-4 w-16 rounded-[var(--radius-sm)]" />
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

interface LocalCommitRowProps {
  commit: GitCommit;
  rowIndex: number;
  isActive: boolean;
  isExpanded: boolean;
  isUnpushed: boolean;
  isCopied: boolean;
  onToggle: (hash: string) => void;
  onCopy: (commit: GitCommit) => void;
  /** Moves the list's cursor here on real pointer movement — one cursor for pointer and keys. */
  onPointerActivate: () => void;
}

function LocalCommitRow({
  commit,
  rowIndex,
  isActive,
  isExpanded,
  isUnpushed,
  isCopied,
  onToggle,
  onCopy,
  onPointerActivate,
}: LocalCommitRowProps) {
  const trimmedBody = reflowCommitBody(commit.body?.trim() ?? "");
  const hasBody = trimmedBody.length > 0;

  const handleCopyHash = (e: MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    onCopy(commit);
  };

  return (
    /* A row, not an option: `option` admits no interactive descendants and the
       hash is a control. The input keeps DOM focus and points
       `aria-activedescendant` here, as in the forge issue/PR grid. */
    <div
      id={optionIdFor(commit.hash)}
      role="row"
      aria-rowindex={rowIndex}
      data-active={isActive ? "true" : undefined}
      {...(hasBody ? { "aria-expanded": isExpanded } : {})}
      // Keeps DOM focus in the search input so the arrow keys still drive the
      // list after a click — except inside the body, where the press starts a
      // text selection.
      onMouseDown={(e) => {
        if (!(e.target instanceof Element) || !e.target.closest("pre")) e.preventDefault();
      }}
      onClick={(e) => {
        // A click in the body is reading or selecting it, not collapsing it.
        if (e.target instanceof Element && e.target.closest("pre")) return;
        if (hasBody) onToggle(commit.hash);
      }}
      className={cn(
        "forge-row group relative select-none transition-colors duration-150 ease-out",
        // Nearest-scrolling stops clear of the 32px scroll fades, so the row
        // under the cursor is never the one being washed out.
        "scroll-my-8",
        hasBody ? "cursor-pointer" : "cursor-default",
        // The app's highlighted-row fill on the one row the pointer or the
        // arrow keys last put the cursor on — never a second, hover-only row.
        isActive && "bg-overlay-highlight"
      )}
      onPointerMove={isActive ? undefined : onPointerActivate}
    >
      <div role="gridcell" className="flex items-start gap-2 px-3 py-2.5">
        {hasBody ? (
          <ChevronRight
            aria-hidden="true"
            data-animated-chevron
            className={cn(
              "shrink-0 mt-0.5 size-4 text-text-secondary transition-transform duration-150 ease-out",
              isExpanded && "rotate-90"
            )}
          />
        ) : (
          <GitCommitHorizontal
            aria-hidden="true"
            className="shrink-0 mt-0.5 size-4 text-text-secondary"
          />
        )}

        <div className="flex-1 min-w-0">
          {isExpanded || isActive ? (
            // Under the cursor or expanded, the whole subject is on screen:
            // the tooltip is pointer-only, and a bodyless commit has no
            // expansion to read it through.
            <p className="text-sm font-medium text-text-primary break-words">{commit.message}</p>
          ) : (
            <Tooltip autoDismiss={false}>
              <TooltipTrigger asChild>
                <p className="text-sm font-medium text-text-primary truncate">{commit.message}</p>
              </TooltipTrigger>
              <TooltipContent side="bottom">{commit.message}</TooltipContent>
            </Tooltip>
          )}

          <div className="flex items-center gap-1.5 mt-0.5 min-w-0 text-xs text-text-secondary">
            {/* One fixed 16px line that wraps what does not fit onto a second,
                hidden one: an item that cannot fit drops out whole with its
                separator, never as a clipped fragment. The author is placed at
                6ch and grows into the room left, so it truncates before the age
                is lost. The hash keeps its own place outside the line. */}
            <div
              data-commit-meta=""
              className="flex h-4 min-w-0 flex-1 flex-wrap items-center gap-x-1.5 overflow-hidden leading-4"
            >
              {isUnpushed && (
                <span className="inline-flex shrink-0 items-center gap-0.5 font-medium text-text-primary">
                  <ArrowUp aria-hidden="true" className="size-3" />
                  Not pushed
                </span>
              )}
              <span className="inline-flex min-w-0 max-w-max shrink-0 grow basis-[6ch] items-center gap-1.5">
                {isUnpushed && <FactSeparator />}
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span className="min-w-0 truncate">{commit.author.name}</span>
                  </TooltipTrigger>
                  <TooltipContent side="bottom">{commit.author.email}</TooltipContent>
                </Tooltip>
              </span>
              <span className="inline-flex shrink-0 items-center gap-1.5">
                <FactSeparator />
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span className="shrink-0">
                      <LiveAgeText timestamp={commit.date} />
                    </span>
                  </TooltipTrigger>
                  <TooltipContent side="bottom">
                    {(() => {
                      const d = new Date(commit.date);
                      return isNaN(d.getTime()) ? "Unknown" : d.toLocaleString();
                    })()}
                  </TooltipContent>
                </Tooltip>
              </span>
            </div>

            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  tabIndex={-1}
                  // Chromium focuses a native button on press even at tabIndex
                  // -1, which would pull focus out of the search input and leave
                  // the arrow keys bound to nothing.
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={handleCopyHash}
                  className={cn(
                    // 24px tall to the pointer without growing the metadata line.
                    "relative after:absolute after:-inset-y-1 after:inset-x-0 after:content-['']",
                    // -me-1 puts the hash's last glyph on the row's content edge,
                    // the line the search field, body and footer all end on.
                    "group/hash ml-auto -me-1 shrink-0 flex items-center gap-1 px-1 font-mono text-xs text-text-secondary hover:text-text-primary transition-colors duration-150 ease-out focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent-primary focus-visible:outline-offset-2 rounded-[var(--radius-sm)]",
                    isCopied && "text-text-primary"
                  )}
                  aria-label={`Copy hash ${commit.shortHash}`}
                >
                  {/* The slot is always reserved so the hashes hold one column;
                      the glyph shows on the cursor row — where the pointer is, or
                      the row Enter acts on — and turns into the check once copied. */}
                  {isCopied ? (
                    <Check aria-hidden="true" className="size-3 shrink-0" />
                  ) : (
                    <Copy
                      aria-hidden="true"
                      className={cn(
                        "size-3 shrink-0 transition-opacity duration-150 ease-out",
                        isActive ? "opacity-100" : "opacity-0 group-hover/hash:opacity-100"
                      )}
                    />
                  )}
                  <span>{commit.shortHash}</span>
                </button>
              </TooltipTrigger>
              <TooltipContent side="bottom">{isCopied ? "Copied" : "Copy hash"}</TooltipContent>
            </Tooltip>
          </div>

          {hasBody && (
            <div
              aria-hidden={!isExpanded}
              data-animated-reveal
              className={cn(
                "grid transition-[grid-template-rows] duration-150 ease-out",
                isExpanded ? "grid-rows-[1fr]" : "grid-rows-[0fr]"
              )}
            >
              <div className="overflow-hidden">
                <pre className="mt-2 rounded-[var(--radius-sm)] bg-surface-inset px-3 py-2 text-xs font-mono whitespace-pre-wrap break-words text-text-primary select-text cursor-text">
                  {trimmedBody}
                </pre>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

interface PushLine {
  /** The count, the part of the line worth reading first. */
  lead?: string;
  /** Carries the destination, so it is the part that truncates. */
  detail: string;
  /** Must survive a narrow footer: without it the marks read as the remote's boundary. */
  caveat?: string;
  outgoing: boolean;
}

/**
 * The footer's one line about the remote, worded as what git reported. It
 * never says "up to date": a tracking ref is only as fresh as the last fetch.
 */
function describePush(status: PushStatus): PushLine | null {
  if (status.kind === "idle" || status.kind === "loading") return null;
  if (status.kind === "no-destination") {
    // Name the fix: without an upstream or a push remote, nothing can say
    // which of these rows have left the machine.
    return { detail: "No push destination · set an upstream to push", outgoing: false };
  }
  if (status.kind === "failed") {
    return { detail: "Couldn't read push status", outgoing: false };
  }
  const { preview } = status;
  const target = `${preview.destination.remote}/${preview.destination.branch}`;
  if (preview.rangeBasis === "unverified") {
    return { detail: `Couldn't verify what ${target} has`, outgoing: false };
  }
  if (preview.total === 0) {
    return { detail: `Nothing to push to ${target}`, outgoing: false };
  }
  // Main caps the returned rows; past the cap the rows below go unmarked, and
  // the footer has to say so rather than let the boundary pass for the remote's.
  const caveat =
    preview.total > status.hashes.size ? `newest ${status.hashes.size} marked` : undefined;
  return {
    lead: `${preview.total} not pushed`,
    detail: preview.rangeBasis === "creates" ? `${target} doesn't exist yet` : `to ${target}`,
    caveat,
    outgoing: true,
  };
}

function pushLineText(line: PushLine): string {
  return [line.lead ? `${line.lead} ${line.detail}` : line.detail, line.caveat]
    .filter(Boolean)
    .join(", ");
}

function PushSummary({ line }: { line: PushLine }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1" title={pushLineText(line)}>
      {line.outgoing && (
        <ArrowUp aria-hidden="true" className="size-3 shrink-0 text-text-primary" />
      )}
      {line.lead && (
        <span className="shrink-0 font-medium text-text-primary">
          {line.lead}
          {line.detail.startsWith("to ") ? null : (
            <>
              {" "}
              <FactSeparator />
            </>
          )}
        </span>
      )}
      <span className="truncate">{line.detail}</span>
      {line.caveat && (
        <span className="shrink-0">
          <FactSeparator /> {line.caveat}
        </span>
      )}
    </span>
  );
}

export function LocalCommitsDropdown({
  cwd,
  branch,
  open,
  initialCount,
  onClose,
  footerAction,
}: LocalCommitsDropdownProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [fetched, setFetched] = useState<GitCommit[]>(
    () => firstPageCache.get(`${cwd} ${branch ?? ""}`) ?? []
  );
  // The last unsearched first page, kept so a search preview and a cleared
  // query can answer from it without waiting on git.
  const [unfiltered, setUnfiltered] = useState<GitCommit[]>(
    () => firstPageCache.get(`${cwd} ${branch ?? ""}`) ?? []
  );
  // True while the rows on screen are only the cache seed — no read has
  // confirmed them since this mount. A failed read drops a seed rather than
  // leave stale rows standing in for the error.
  const rowsAreSeedRef = useRef(firstPageCache.has(`${cwd} ${branch ?? ""}`));
  const [skip, setSkip] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [cursorIndex, setCursorIndex] = useState(-1);
  const [expandedHashes, setExpandedHashes] = useState<Set<string>>(() => new Set());
  const [copiedHash, setCopiedHash] = useState<string | null>(null);
  const [copyFailed, setCopyFailed] = useState(false);
  const [pushStatus, setPushStatus] = useState<PushStatus>({ kind: "idle" });
  const inputRef = useRef<HTMLInputElement>(null);
  const copyTimeoutRef = useRef<number | undefined>(undefined);
  // Monotonic fetch generation. Every fresh (non-append) fetch and every
  // effect teardown bumps it; in-flight requests — including appends — compare
  // their captured generation before touching state, so a late "Load more"
  // can't splice an old page into a newer search's results.
  const fetchGenRef = useRef(0);
  const pushGenRef = useRef(0);
  const loadingMoreRef = useRef(false);

  const debouncedSearch = useDebounce(searchQuery, 300);
  // The query `fetched` answers. The preview holds until rows for the typed
  // query have actually arrived — not merely until the debounce fires, which
  // would put the previous query's rows back on screen for the git round trip.
  const [fetchedQuery, setFetchedQuery] = useState("");
  const pendingQuery = searchQuery.trim();
  const isSearchPending = pendingQuery !== fetchedQuery;
  const data = isSearchPending ? previewCommits(pendingQuery, fetched, unfiltered) : fetched;
  const showLoadingMore = useDeferredLoading(loadingMore, UI_DOHERTY_THRESHOLD);
  // A search or retry keeps the previous rows on screen while it runs, so the
  // wait needs its own mark once it outlasts the Doherty gate.
  const showRefreshing = useDeferredLoading(loading && data.length > 0, UI_DOHERTY_THRESHOLD);
  const isSlowRefresh = useDeferredLoading(loading && data.length > 0, UI_STILL_WORKING_MS);
  const isSlowLoadingMore = useDeferredLoading(loadingMore, UI_STILL_WORKING_MS);
  const scrollerRef = useRef<HTMLElement | null>(null);
  const { ref: scrollShadowRef, topShadow, bottomShadow } = useScrollShadowOverlays(scrollerRef);
  const revealHashRef = useRef<string | null>(null);
  const showCheckingPush = useDeferredLoading(pushStatus.kind === "loading", UI_DOHERTY_THRESHOLD);
  const isSlowPush = useDeferredLoading(pushStatus.kind === "loading", UI_STILL_WORKING_MS);

  const maxCursor = data.length - 1 + (hasMore ? 1 : 0);
  const activeCommit = cursorIndex >= 0 && cursorIndex < data.length ? data[cursorIndex] : null;
  const isLoadMoreActive = hasMore && cursorIndex === data.length;
  const activeDescendantId = activeCommit
    ? optionIdFor(activeCommit.hash)
    : isLoadMoreActive
      ? LOAD_MORE_ID
      : undefined;
  const unpushedHashes = pushStatus.kind === "ready" ? pushStatus.hashes : null;

  useEffect(() => {
    return () => {
      if (copyTimeoutRef.current) clearTimeout(copyTimeoutRef.current);
    };
  }, []);

  const toggleCommitExpanded = useCallback((hash: string) => {
    setExpandedHashes((prev) => {
      const next = new Set(prev);
      if (next.has(hash)) {
        next.delete(hash);
      } else {
        next.add(hash);
        revealHashRef.current = hash;
      }
      return next;
    });
  }, []);

  // Enter doesn't move the cursor, so nothing else scrolls an opening body
  // into view: a row near the bottom would expand below the fold.
  useEffect(() => {
    const hash = revealHashRef.current;
    if (!hash || !expandedHashes.has(hash)) return;
    revealHashRef.current = null;
    const timer = window.setTimeout(() => {
      document.getElementById(optionIdFor(hash))?.scrollIntoView({ block: "nearest" });
    }, EXPAND_REVEAL_DELAY_MS);
    return () => clearTimeout(timer);
  }, [expandedHashes]);

  const copyHash = useCallback((commit: GitCommit) => {
    const settle = (copied: boolean) => {
      if (copyTimeoutRef.current) clearTimeout(copyTimeoutRef.current);
      setCopiedHash(copied ? commit.hash : null);
      setCopyFailed(!copied);
      copyTimeoutRef.current = window.setTimeout(() => {
        setCopiedHash(null);
        setCopyFailed(false);
      }, COPY_FEEDBACK_MS);
    };
    if (!navigator.clipboard) {
      settle(false);
      return;
    }
    navigator.clipboard.writeText(commit.hash).then(
      () => settle(true),
      (err: unknown) => {
        logError("Failed to copy commit hash", err);
        settle(false);
      }
    );
  }, []);

  useEffect(() => {
    setExpandedHashes(new Set());
  }, [debouncedSearch, cwd, branch]);

  useEffect(() => {
    if (activeDescendantId) {
      const row = document.getElementById(activeDescendantId);
      // A row under the pointer was just claimed by it; revealing it would
      // scroll a half-visible row out from under the pointer.
      if (isPointerClaimed(row)) return;
      row?.scrollIntoView({ block: "nearest" });
    }
  }, [activeDescendantId]);

  const fetchData = useCallback(
    async (currentSkip: number, append: boolean) => {
      if (!cwd) return;

      if (append) {
        loadingMoreRef.current = true;
        setLoadingMore(true);
        setLoadMoreError(null);
      } else {
        fetchGenRef.current += 1;
        loadingMoreRef.current = false;
        setCursorIndex(-1);
        setLoading(true);
        setError(null);
        setLoadMoreError(null);
      }
      const gen = fetchGenRef.current;

      try {
        const result = await window.electron.git.listCommits({
          cwd,
          branch,
          search: debouncedSearch || undefined,
          skip: currentSkip,
          limit: PAGE_SIZE,
          includeTotal: false,
        });

        if (gen !== fetchGenRef.current) return;

        if (append) {
          setFetched((prev) => [...prev, ...result.items]);
        } else {
          setFetched(result.items);
          setFetchedQuery(debouncedSearch.trim());
          rowsAreSeedRef.current = false;
          if (!debouncedSearch && currentSkip === 0) {
            setUnfiltered(result.items);
            rememberFirstPage(`${cwd} ${branch ?? ""}`, result.items);
          }
        }
        setSkip(currentSkip + result.items.length);
        setHasMore(result.hasMore);
      } catch (err) {
        if (gen !== fetchGenRef.current) return;
        const message = describeReadError(err, "Git didn't answer.");
        if (append) {
          setLoadMoreError(message);
        } else {
          if (rowsAreSeedRef.current) {
            rowsAreSeedRef.current = false;
            setFetched([]);
            setUnfiltered([]);
          }
          // The failure answers this query: stop previewing so the error shows.
          setFetchedQuery(debouncedSearch.trim());
          setError(message);
        }
      } finally {
        if (gen === fetchGenRef.current) {
          if (append) loadingMoreRef.current = false;
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [cwd, branch, debouncedSearch]
  );

  // Push status is read once per open and scope, not per search: it describes
  // the branch, not the query.
  const fetchPushStatus = useCallback(async () => {
    pushGenRef.current += 1;
    const gen = pushGenRef.current;
    if (!cwd || !branch) {
      setPushStatus({ kind: "idle" });
      return;
    }
    setPushStatus({ kind: "loading" });
    try {
      const preview = await window.electron.git.listPushCommits(cwd, branch, PUSH_RANGE_LIMIT);
      if (gen !== pushGenRef.current) return;
      setPushStatus({
        kind: "ready",
        preview,
        // An unverified range is a local approximation that can overstate, so
        // it marks no rows; only the footer says what was and wasn't checked.
        hashes:
          preview.rangeBasis === "unverified"
            ? new Set()
            : new Set(preview.commits.map((c) => c.hash)),
      });
    } catch (err) {
      if (gen !== pushGenRef.current) return;
      setPushStatus(
        classifyGitError(err) === "config-missing" ? { kind: "no-destination" } : { kind: "failed" }
      );
    }
  }, [cwd, branch]);

  // Stale rows from another repo or branch must not linger under the next
  // scope's skeleton or error state. Same-scope search refetches keep the
  // previous results visible while loading instead (matching the provider
  // dropdown's behavior).
  const scopeKey = `${cwd} ${branch ?? ""}`;
  const lastScopeRef = useRef<string | null>(null);

  useEffect(() => {
    if (!open) return;

    if (lastScopeRef.current !== null && lastScopeRef.current !== scopeKey) {
      setFetched([]);
      setUnfiltered([]);
      setFetchedQuery("");
    }
    lastScopeRef.current = scopeKey;

    setSkip(0);
    setHasMore(false);
    void fetchData(0, false);

    return () => {
      fetchGenRef.current += 1;
    };
  }, [open, scopeKey, fetchData]);

  useEffect(() => {
    if (!open) return;
    void fetchPushStatus();
    return () => {
      pushGenRef.current += 1;
    };
  }, [open, fetchPushStatus]);

  const handleLoadMore = useCallback(() => {
    if (!loadingMoreRef.current && hasMore) {
      void fetchData(skip, true);
    }
  }, [hasMore, fetchData, skip]);

  const handleRetry = useCallback(() => {
    setSkip(0);
    void fetchData(0, false);
    if (pushStatus.kind === "failed") void fetchPushStatus();
    inputRef.current?.focus();
  }, [fetchData, fetchPushStatus, pushStatus.kind]);

  const handleRetryPush = useCallback(() => {
    void fetchPushStatus();
    inputRef.current?.focus();
  }, [fetchPushStatus]);

  const handleClearSearch = () => {
    setSearchQuery("");
    inputRef.current?.focus();
  };

  // A failed page replaces Load more with Retry in the same slot; bring it
  // into view so the recovery is where the eye already is.
  useEffect(() => {
    if (loadMoreError) {
      document.getElementById(LOAD_MORE_ID)?.scrollIntoView({ block: "nearest" });
    }
  }, [loadMoreError]);

  const handleInputKeyDown = useCallback(
    (e: KeyboardEvent<HTMLInputElement>) => {
      // An IME owns the keys while it composes: the Enter that commits a
      // candidate must not also expand or copy a row. The keyCode check covers
      // WebKit's first keydown, before `isComposing` is set.
      if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
      // The Load more row is the list's last row; -1 is the search field itself.
      const next = keyBelongsToField(e)
        ? null
        : stepListboxCursor(e.key, cursorIndex, maxCursor + 1, { allowNone: true });
      if (next !== null) {
        e.preventDefault();
        e.stopPropagation();
        setCursorIndex(next);
        return;
      }
      switch (e.key) {
        case "Enter": {
          e.preventDefault();
          e.stopPropagation();
          if (error && !activeCommit && !isLoadMoreActive) {
            handleRetry();
          } else if (!activeCommit && !isLoadMoreActive && pushStatus.kind === "failed") {
            handleRetryPush();
          } else if (isLoadMoreActive) {
            handleLoadMore();
          } else if (activeCommit) {
            if (!e.shiftKey && activeCommit.body?.trim()) {
              toggleCommitExpanded(activeCommit.hash);
            } else {
              copyHash(activeCommit);
            }
          }
          break;
        }
        case "PageDown":
        case "PageUp": {
          e.preventDefault();
          e.stopPropagation();
          const down = e.key === "PageDown";
          const scroller = scrollerRef.current;
          const viewport = scroller?.clientHeight ?? 0;
          // An expanded body taller than the list pages through itself first,
          // so it can be read without leaving search; once its far edge is in
          // view, paging moves on like any other row.
          const activeRow =
            activeCommit && expandedHashes.has(activeCommit.hash)
              ? document.getElementById(optionIdFor(activeCommit.hash))
              : null;
          if (scroller && activeRow && activeRow.offsetHeight > viewport) {
            const rowBox = activeRow.getBoundingClientRect();
            const listBox = scroller.getBoundingClientRect();
            const remaining = down ? rowBox.bottom - listBox.bottom : listBox.top - rowBox.top;
            if (remaining > 1) {
              const step = Math.min(viewport * 0.8, remaining);
              scroller.scrollTop += down ? step : -step;
              break;
            }
          }
          // Otherwise the cursor pages with the viewport, so the row that
          // Enter and Shift+Enter act on is always the one on screen.
          const pageRows = Math.max(1, Math.floor(viewport / COMMIT_ROW_HEIGHT_PX) - 1);
          setCursorIndex((prev) =>
            down ? Math.min(prev + pageRows, maxCursor) : Math.max(prev - pageRows, 0)
          );
          break;
        }
        case "Escape":
          // A query is SearchField's to clear; only an empty field closes the
          // dropdown.
          if (searchQuery) break;
          e.preventDefault();
          e.stopPropagation();
          onClose?.();
          break;
      }
    },
    [
      error,
      pushStatus.kind,
      handleRetryPush,
      expandedHashes,
      handleRetry,
      cursorIndex,
      maxCursor,
      isLoadMoreActive,
      activeCommit,
      handleLoadMore,
      onClose,
      toggleCommitExpanded,
      copyHash,
      searchQuery,
    ]
  );

  const trimmedSearch = debouncedSearch.trim();
  const showSkeleton = loading && !data.length;
  // The branch-level line waits for the list it describes, and stands down
  // when the history read failed with nothing to show.
  // Kept through a search refetch, which holds the previous rows on screen.
  const showPushSummary = data.length > 0;
  const pushLine = showPushSummary ? describePush(pushStatus) : null;

  const renderEmpty = () =>
    trimmedSearch ? (
      <EmptyState
        variant="filtered-empty"
        scale="canvas"
        title={`No commits match “${trimmedSearch}”`}
        description="Search matches commit messages and hashes"
        action={
          <Button variant="ghost" size="sm" onClick={handleClearSearch}>
            Clear search
          </Button>
        }
        className="flex-1 justify-center"
      />
    ) : (
      <EmptyState
        variant="zero-data"
        scale="canvas"
        icon={<GitCommitHorizontal />}
        title="No commits on this branch yet"
        description="Commit a change and it shows up here"
        className="flex-1 justify-center"
      />
    );

  const loadMoreRowIndex = data.length + 1;

  return (
    <div className={cn("relative flex flex-col", FORGE_DROPDOWN_PANEL_SIZE)}>
      <div className="p-3 border-b border-divider shrink-0">
        <SearchField
          size="compact"
          // The dropdown header's 32px, text-sm field, the same as the issue
          // and pull request lists beside it.
          fieldClassName="h-8 text-sm"
          icon={
            showRefreshing ? (
              <SpinningIcon
                icon={RefreshCw}
                active
                className="w-3.5 h-3.5 text-text-secondary pointer-events-none"
                aria-hidden
              />
            ) : undefined
          }
          inputRef={inputRef}
          placeholder="Search commits…"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          onKeyDown={handleInputKeyDown}
          autoFocus
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={true}
          aria-haspopup="grid"
          aria-controls={LIST_ID}
          aria-activedescendant={activeDescendantId}
          aria-label="Search commits"
          aria-keyshortcuts="ArrowDown ArrowUp Home End Enter Shift+Enter PageDown PageUp Escape"
          onClear={handleClearSearch}
          trailing={
            isSlowRefresh && (
              // The previous rows stay up while a search runs, so the list can't
              // carry the wait; the field that started it does.
              <span className="shrink-0 text-xs text-text-secondary whitespace-nowrap">
                Still working…
              </span>
            )
          }
        />
      </div>

      {/* Outside the grid, whose aria-busy would hold the announcement back.
          Errors are alerts of their own, so they stay out of here. */}
      <span role="status" aria-live="polite" className="sr-only">
        {loading
          ? data.length > 0
            ? isSlowRefresh
              ? "Still working…"
              : "Searching commits…"
            : "Loading commits…"
          : !error && data.length === 0
            ? trimmedSearch
              ? "No matching commits"
              : "No commits"
            : loadingMore
              ? "Loading more commits…"
              : pushLine
                ? pushLineText(pushLine)
                : showPushSummary && showCheckingPush
                  ? isSlowPush
                    ? "Still checking push status…"
                    : "Checking push status…"
                  : ""}
      </span>
      {/* Copy feedback has its own region: rows stay actionable while a search
          or revalidation runs, and the read's status above must not hold the
          confirmation back past its two seconds. */}
      <span role="status" aria-live="polite" className="sr-only">
        {copyFailed ? "Couldn't copy hash" : copiedHash ? "Hash copied" : ""}
      </span>

      {/* The combobox points `aria-controls` here, so it exists in every state
          — loading, empty and failed included. */}
      <div
        id={LIST_ID}
        role="grid"
        aria-label="Commits"
        aria-busy={loading || loadingMore}
        aria-rowcount={hasMore ? -1 : data.length}
        className="flex-1 min-h-0 flex flex-col relative"
      >
        {showSkeleton ? (
          <div className="flex-1 min-h-0 flex flex-col">
            <div className="flex-1 min-h-0 overflow-hidden">
              <LocalCommitsSkeleton count={initialCount} />
            </div>
            <SkeletonHint
              firstThreshold={UI_STILL_WORKING_MS}
              message="Still working…"
              onRetry={handleRetry}
              className="shrink-0 px-3"
            />
          </div>
        ) : data.length > 0 ? (
          <div className="flex-1 min-h-0 flex flex-col">
            {error && (
              <div
                role="alert"
                className="px-3 py-2 border-b border-divider flex items-center gap-2 text-text-secondary bg-overlay-soft shrink-0"
              >
                <XCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                {/* Wraps rather than clipping the cause, like the forge lists'
                    saved-results banners. */}
                <p className="min-w-0 flex-1 text-xs">
                  Couldn&apos;t refresh commits <FactSeparator /> {error}
                </p>
                <Button
                  variant="outline"
                  size="xs"
                  onClick={handleRetry}
                  className="ml-auto shrink-0"
                >
                  <RefreshCw aria-hidden="true" />
                  Retry
                </Button>
              </div>
            )}
            <div role="rowgroup" className="relative flex-1 min-h-0">
              {topShadow}
              {bottomShadow}
              <div ref={scrollShadowRef} className="h-full overflow-y-auto overscroll-contain">
                <div>
                  <div>
                    {data.map((commit, index) => (
                      <LocalCommitRow
                        key={commit.hash}
                        commit={commit}
                        rowIndex={index + 1}
                        isActive={cursorIndex === index}
                        isExpanded={expandedHashes.has(commit.hash)}
                        isUnpushed={unpushedHashes?.has(commit.hash) ?? false}
                        isCopied={copiedHash === commit.hash}
                        onToggle={toggleCommitExpanded}
                        onCopy={copyHash}
                        onPointerActivate={() => setCursorIndex(index)}
                      />
                    ))}
                  </div>

                  {hasMore && (
                    <div
                      id={LOAD_MORE_ID}
                      role="row"
                      aria-rowindex={loadMoreRowIndex}
                      data-active={isLoadMoreActive ? "true" : undefined}
                      className={cn(
                        "forge-row relative scroll-my-8 p-2",
                        "transition-colors duration-150 ease-out",
                        // The same highlight as a commit row: this is where the
                        // cursor lands last.
                        isLoadMoreActive && "bg-overlay-highlight"
                      )}
                      onPointerMove={
                        isLoadMoreActive ? undefined : () => setCursorIndex(data.length)
                      }
                    >
                      <div role="gridcell">
                        {loadMoreError ? (
                          // One way out, not two: Retry takes Load more's place.
                          <div className="flex items-center gap-2 px-1">
                            <XCircle
                              className="h-3.5 w-3.5 shrink-0 text-text-secondary"
                              aria-hidden="true"
                            />
                            <p role="alert" className="flex-1 min-w-0 text-xs text-text-secondary">
                              Couldn&apos;t load more commits <FactSeparator /> {loadMoreError}
                            </p>
                            <Button
                              variant="outline"
                              size="xs"
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={handleLoadMore}
                              className={cn(
                                "shrink-0",
                                // The row carries the highlight fill; the button
                                // only steps its text up rather than painting a
                                // second fill on top.
                                isLoadMoreActive && "text-text-primary"
                              )}
                            >
                              <RefreshCw aria-hidden="true" />
                              Retry
                            </Button>
                          </div>
                        ) : (
                          <Button
                            variant="ghost"
                            size="sm"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={handleLoadMore}
                            disabled={loadingMore}
                            className={cn(
                              "w-full",
                              // The row carries the highlight fill; the button
                              // only steps its text up rather than painting a
                              // second fill on top.
                              isLoadMoreActive && "text-text-primary"
                            )}
                          >
                            {showLoadingMore ? (
                              <>
                                <SpinningIcon icon={RefreshCw} active aria-hidden />
                                {isSlowLoadingMore ? "Still working…" : "Loading…"}
                              </>
                            ) : (
                              "Load more"
                            )}
                          </Button>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        ) : null}

        {!loading && !data.length && error && (
          <div role="alert" className="contents">
            <EmptyState
              variant="zero-data"
              scale="canvas"
              icon={<XCircle />}
              title="Couldn't load commits"
              description={error}
              action={
                <Button variant="outline" size="sm" onClick={handleRetry}>
                  <RefreshCw className="h-3.5 w-3.5" />
                  Retry
                </Button>
              }
              className="flex-1 justify-center"
            />
          </div>
        )}
        {!loading && !error && !data.length && renderEmpty()}
      </div>

      {/* Only while it has something to say: an empty bordered band under an
          empty or failed list reads as a missing line. */}
      {(pushLine ||
        (showPushSummary && showCheckingPush) ||
        copyFailed ||
        activeCommit ||
        footerAction) && (
        <div className="px-3 h-10 border-t border-divider flex items-center gap-3 shrink-0 text-xs text-text-secondary">
          <div className="flex-1 min-w-0 flex items-center gap-2">
            {pushLine ? (
              <PushSummary line={pushLine} />
            ) : showPushSummary && showCheckingPush ? (
              <span className="truncate">
                {isSlowPush ? "Still checking push status…" : "Checking push status…"}
              </span>
            ) : null}
            {showPushSummary && pushStatus.kind === "failed" && (
              <Button
                variant="outline"
                size="xs"
                onMouseDown={(e) => e.preventDefault()}
                onClick={handleRetryPush}
                className="shrink-0"
              >
                Retry
              </Button>
            )}
          </div>
          {copyFailed ? (
            <span className="shrink-0 whitespace-nowrap">Couldn&apos;t copy hash</span>
          ) : activeCommit && !pushLine?.caveat ? (
            // The key hint yields to the marking caveat: count, caveat, hint and a
            // forge's footer action can't all hold their width in 450px, and the
            // caveat is what keeps the marks from reading as the remote's edge.
            <span
              className="shrink-0 inline-flex items-center gap-1.5 whitespace-nowrap"
              aria-hidden="true"
            >
              {/* The key that copies this row's hash: Shift+Enter where Enter
                  opens a message, plain Enter where there is none to open. */}
              <KbdChord shortcut={activeCommit.body?.trim() ? "Shift+Enter" : "Enter"} />
              Copy hash
            </span>
          ) : null}
          {footerAction && <div className="shrink-0 -me-1.5">{footerAction}</div>}
        </div>
      )}
    </div>
  );
}
