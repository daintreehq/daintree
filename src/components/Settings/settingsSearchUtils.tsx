import Fuse, { type Expression, type IFuseOptions } from "fuse.js";
import type { SettingsTab, SettingsScope } from "./SettingsDialog";
import type { SettingsSearchEntry } from "./settingsSearchIndex";

export type SettingsSearchResult = SettingsSearchEntry;

const MODIFIED_TOKEN_RE = /(?:^|\s)@mod(?:ified)?(?=\s|$)/i;

/** The shortest run of characters the matcher counts as a match. */
export const MIN_MATCH_CHARS = 2;

const FUSE_OPTIONS: IFuseOptions<SettingsSearchEntry> = {
  keys: [
    { name: "title", weight: 0.7 },
    { name: "keywords", weight: 0.5 },
    { name: "tabLabel", weight: 0.3 },
    { name: "description", weight: 0.2 },
    { name: "section", weight: 0.15 },
    { name: "subtabLabel", weight: 0.15 },
  ],
  threshold: 0.3,
  location: 0,
  distance: 100,
  minMatchCharLength: MIN_MATCH_CHARS,
  includeScore: true,
  ignoreLocation: false,
  ignoreFieldNorm: false,
  useExtendedSearch: true,
};

const fuseCache = new WeakMap<readonly SettingsSearchEntry[], Fuse<SettingsSearchEntry>>();

function getFuse(index: readonly SettingsSearchEntry[]): Fuse<SettingsSearchEntry> {
  let fuse = fuseCache.get(index);
  if (!fuse) {
    fuse = new Fuse(index as SettingsSearchEntry[], FUSE_OPTIONS);
    fuseCache.set(index, fuse);
  }
  return fuse;
}

export interface ParsedQuery {
  cleanQuery: string;
  tokens: string[];
  filterModified: boolean;
}

export function parseQuery(raw: string): ParsedQuery {
  const filterModified = MODIFIED_TOKEN_RE.test(raw);
  // Use a global version to strip all occurrences
  let cleanQuery = raw;
  if (filterModified) {
    cleanQuery = raw.replace(/(?:^|\s)@mod(?:ified)?(?=\s|$)/gi, " ");
  }
  cleanQuery = cleanQuery.trim();
  const tokens = cleanQuery.toLowerCase().split(/\s+/).filter(Boolean);
  return { cleanQuery, tokens, filterModified };
}

export interface FilterSettingsOptions {
  modifiedTabs?: ReadonlySet<SettingsTab>;
  /**
   * Ids of the individual entries whose setting differs from its default. When
   * present, `@modified` keeps exactly these rows instead of every row on a tab that
   * has at least one change — which listed "About Daintree" and "System status" as
   * modified the moment any General switch moved.
   */
  modifiedSettingIds?: ReadonlySet<string>;
  /**
   * The user's currently-active scope. When a text query is present this
   * acts as a *ranking boost* — same-scope entries earn `SAME_SCOPE_BOOST`
   * to win close ties but cross-scope results still appear, so searching
   * "branch prefix" from the global scope still surfaces the project-scope
   * entry. For `@modified`-only queries this remains a hard filter, since
   * the empty-state copy is scope-specific.
   */
  scope?: SettingsScope;
  /**
   * When false, strips project-scope entries from text-query results — they
   * would navigate to a tab that shows an empty project form when no
   * project is open. Omitted = no guard (preserves call-sites that don't
   * know project state).
   */
  hasProject?: boolean;
}

// Boost given to entries whose scope matches the user's active scope when a
// text query is present. Sized to keep same-scope content (e.g.
// notifications-sound when on global) above cross-scope tab navigation
// entries that match the same query — absorbs small data quirks like
// titles using the singular ("Notification sound") while the user types
// the plural ("notifications").
const SAME_SCOPE_BOOST = 5;

function modifiedPredicate(
  options: FilterSettingsOptions | undefined
): ((entry: SettingsSearchEntry) => boolean) | null {
  const ids = options?.modifiedSettingIds;
  if (ids) return ids.size === 0 ? null : (entry) => ids.has(entry.id);
  const tabs = options?.modifiedTabs;
  if (!tabs || tabs.size === 0) return null;
  return (entry) => tabs.has(entry.tab);
}

/** The words of lowercased text, split on anything but letters and digits. */
function words(text: string): string[] {
  return text.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

export function filterSettings(
  index: readonly SettingsSearchEntry[],
  query: string,
  options?: FilterSettingsOptions
): SettingsSearchResult[] {
  const { cleanQuery, tokens: queryTokens, filterModified } = parseQuery(query);
  // A word shorter than the matcher's minimum can never match in Fuse, and inside
  // the all-words query it failed every row: "get a token" found nothing. Beside
  // longer words it only ranks: a title with it as a word, or a word starting with
  // it, earns a bonus, so "x token" prefers the row named "X token" and "voice t" the voice rows
  // starting a word with "t" while the rest is still being typed. It never filters,
  // since a lone letter is as often half a word, a digit or a script without spaces.
  const longTokens = queryTokens.filter((token) => token.length >= MIN_MATCH_CHARS);
  const tokens = longTokens.length > 0 ? longTokens : queryTokens;
  const shortWords =
    longTokens.length > 0 ? queryTokens.filter((token) => token.length < MIN_MATCH_CHARS) : [];

  if (!cleanQuery && !filterModified) return [];

  const activeScope = options?.scope;

  // @modified only — return all entries in modified tabs, still scoped to
  // the active scope so the scope-specific empty state stays coherent.
  if (!cleanQuery && filterModified) {
    const isModified = modifiedPredicate(options);
    if (!isModified) return [];
    const scopedIndex = activeScope ? index.filter((entry) => entry.scope === activeScope) : index;
    return scopedIndex.filter(isModified);
  }

  // Key the Fuse cache on the stable index reference. Previously the cache
  // was keyed on the .filter()-derived scopedIndex which returns a new array
  // on every call, so the WeakMap never hit and a fresh Fuse was built for
  // each query.
  const fuse = getFuse(index);

  // Always use structured $and query; escape operator prefixes so user input
  // like "!font" isn't interpreted as a Fuse NOT operator
  const structured = {
    $and: tokens.map((token) => {
      // Prefix with ' (include operator) to force literal fuzzy matching
      // and prevent =, !, ^, $ from being treated as Fuse operators
      const safeToken = /^[=!'^$]/.test(token) ? `'${token}` : token;
      return {
        $or: [
          { title: safeToken },
          { keywords: safeToken },
          { tabLabel: safeToken },
          { description: safeToken },
          { section: safeToken },
          { subtabLabel: safeToken },
        ],
      };
    }),
  };
  const fuseResults = fuse.search(structured as unknown as Expression);

  // Apply post-scoring: preserve existing ranking behavior
  const normalized = cleanQuery.toLowerCase();
  const scored = fuseResults.map((result) => {
    const entry = result.item;
    const fuseScore = result.score ?? 0;
    // Convert Fuse score (0=best, 1=worst) to our convention (higher=better)
    let score = (1 - fuseScore) * 10;

    const titleLower = entry.title.toLowerCase();
    const tabLabelLower = entry.tabLabel.toLowerCase();
    const keywordsLower = (entry.keywords ?? []).join(" ").toLowerCase();

    for (const token of tokens) {
      if (titleLower.includes(token)) score += 3;
      if (keywordsLower.includes(token)) score += 1;
    }
    if (shortWords.length > 0) {
      const titleWords = words(titleLower);
      // A word of its own is what was typed; a word it starts is likely mid-typing.
      for (const short of shortWords) {
        if (titleWords.includes(short)) score += 5;
        else if (titleWords.some((word) => word.startsWith(short))) score += 2;
      }
    }

    // A subtab shown as a page of its own (a forge provider's Code forge tab) is
    // named by its subtab, so that is the label an exact query earns the page bonus on.
    const pageLabelLower =
      entry.kind === "tab-nav" && entry.subtabLabel
        ? entry.subtabLabel.toLowerCase()
        : tabLabelLower;
    if (pageLabelLower === normalized) {
      score += 5;
      if (entry.kind === "tab-nav") {
        // Only stack the extra tab-nav bonus when the entry is in the
        // user's active scope. Cross-scope tab-nav rows would otherwise
        // bury same-scope content entries that match the same label
        // (e.g. tab-nav-project:notifications burying notifications-sound
        // when the user searches "notifications" from global scope).
        const isSameScope = !activeScope || entry.scope === activeScope;
        if (isSameScope) score += 2;
      }
    } else if (tokens.length > 1 && entry.kind === "tab-nav") {
      score -= 3;
    }

    if (activeScope && entry.scope === activeScope) {
      score += SAME_SCOPE_BOOST;
    }

    return { entry, score };
  });

  scored.sort((a, b) => b.score - a.score);

  let results = scored.map((r) => r.entry);

  // Apply @modified filter if active
  if (filterModified) {
    const isModified = modifiedPredicate(options);
    if (!isModified) return [];
    results = results.filter(isModified);
  }

  // Hide project-scope entries when no project is open — they'd lead to an
  // empty project form. Same guard the nav sidebar already applies.
  if (options?.hasProject === false) {
    results = results.filter((entry) => entry.scope !== "project");
  }

  // Relevance gate — LAST, after the hard eligibility filters above. Run
  // earlier, a literal hit that was about to be filtered out (a project-scope
  // row with no project open, an unmodified tab under `@modified`) still
  // counted as "a literal match exists", evicted the eligible fuzzy rows, and
  // was then removed itself, leaving nothing.
  //
  // Fuse's fuzziness is what lets a typo still find a setting,
  // but with a well-spelled query it also returns rows that contain the term
  // nowhere at all — searching "theme" surfaced the MCP server port, with
  // nothing on the row to explain why it was there. A result the user has to
  // interpret costs more than the one it displaced.
  //
  // So: when ANY result contains the query literally, keep only those. When
  // none does, the query was probably mistyped and the fuzzy set is the whole
  // value of the feature, so it survives untouched. Every indexed field counts
  // as evidence, not just the title — a literal hit in a description is a real
  // reason to be in the list, and it is visible to the reader.
  const containsEveryToken = (entry: SettingsSearchEntry): boolean =>
    tokens.every((token) => {
      const haystacks = [
        entry.title,
        entry.tabLabel,
        entry.description ?? "",
        entry.section ?? "",
        entry.subtabLabel ?? "",
        ...(entry.keywords ?? []),
      ];
      return haystacks.some((h) => h.toLowerCase().includes(token));
    });

  const literal = results.filter(containsEveryToken);
  if (literal.length > 0) results = literal;

  return results;
}

export function countMatchesPerTab(
  results: SettingsSearchResult[]
): Partial<Record<SettingsTab, number>> {
  const counts: Partial<Record<SettingsTab, number>> = {};
  for (const r of results) {
    counts[r.tab] = (counts[r.tab] ?? 0) + 1;
  }
  return counts;
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface HighlightTextProps {
  text: string;
  query: string;
}

export function HighlightText({ text, query }: HighlightTextProps) {
  const { cleanQuery, tokens } = parseQuery(query);
  if (!cleanQuery) return <span>{text}</span>;

  try {
    // A one-letter word beside longer ones counts only at the start of a word, so
    // only there is it marked; alone, it is the whole query and marks as before.
    const hasLong = tokens.some((t) => t.length >= MIN_MATCH_CHARS);
    // Longest first, so a one-letter word can't claim the start of a longer one.
    const pattern = [...tokens]
      .sort((a, b) => b.length - a.length)
      .map((t) =>
        hasLong && t.length < MIN_MATCH_CHARS
          ? `(?<![\\p{L}\\p{N}])${escapeRegex(t)}`
          : escapeRegex(t)
      )
      .join("|");
    const parts = text.split(new RegExp(`(${pattern})`, "giu"));
    const lowerTokens = tokens.map((t) => t.toLowerCase());
    return (
      <span>
        {parts.map((part, i) =>
          i % 2 === 1 && lowerTokens.some((t) => part.toLowerCase() === t) ? (
            // Neutral band, matching `HighlightedText` — a query matching four
            // rows painted four accent runs across the results list. Not bold:
            // weight was removed here deliberately so the row does not reflow
            // as the user types.
            <span key={i} className="bg-overlay-medium text-text-primary">
              {part}
            </span>
          ) : (
            <span key={i}>{part}</span>
          )
        )}
      </span>
    );
  } catch {
    return <span>{text}</span>;
  }
}
