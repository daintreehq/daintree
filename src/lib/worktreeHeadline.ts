import type { Worktree, WorktreeState } from "@shared/types/worktree";
import { isStandardBranch } from "@shared/config/branchPrefixes";

/**
 * What a worktree row is called, as data rather than markup. The sidebar card
 * renders these four branches through its badges; `label` is the same headline
 * flattened to one line, for a surface too compact to draw a badge. Both come
 * from here so the two cannot drift apart.
 *
 * `label` is the one place the two intentionally differ: a row with nothing but
 * a blank branch reads as `"Untitled worktree"` rather than as empty, matching
 * the context menu. The card can afford to render nothing there because the
 * rest of the card still says which worktree it is; a one-line row cannot.
 */
export type ComputedWorktreeHeadline =
  | { kind: "pr"; number: number; title: string | undefined; label: string }
  | { kind: "issue"; number: number; title: string; label: string }
  | { kind: "main"; label: string }
  | { kind: "branch"; label: string };

/**
 * A custom title (#13409) replaces only `label`. `kind` and its fields stay the
 * computed headline's, so a caller that draws provenance — the PR glyph, the
 * issue mark — keeps drawing it, and `computedLabel` is what the title
 * displaced, for a secondary line or tooltip. Both are absent without a title.
 */
export type WorktreeHeadline = ComputedWorktreeHeadline & {
  customTitle?: string;
  computedLabel?: string;
};

/**
 * The branch name a worktree row shows, falling back to the worktree's own
 * name when there is no branch to show. Returned raw: callers that need a
 * non-empty string supply their own fallback, because inventing one here would
 * put words in the mouth of every caller that renders this verbatim.
 *
 * `projectName` is the view's own project name (#18533), which a caller that
 * names main by its project passes so main's fallback is the project rather
 * than its folder. Ignored for every other worktree.
 */
export function getWorktreeBranchLabel(
  worktree: Worktree | WorktreeState,
  projectName?: string
): string {
  // Detached HEAD keeps the pre-detach branch on the snapshot — a name the
  // worktree no longer has checked out — so main falls back to its own name.
  if (isMainWorktreeWithoutBranch(worktree)) {
    return projectName || worktree.name;
  }
  return worktree.branch ?? worktree.name;
}

/**
 * What a one-line row says beside a worktree's title when that adds anything:
 * the commit a detached HEAD sits on, else the branch, else the worktree's own
 * name, whichever the title is not. A custom title (#13409) displaces the name,
 * so this is what still tells its row apart from the others. Detached is
 * checked first because its snapshot keeps the pre-detach branch, a name the
 * worktree no longer has checked out.
 */
export function getWorktreeQualifier(
  worktree: Worktree | WorktreeState,
  title: string
): string | null {
  if (worktree.isDetached) {
    const head = worktree.head?.slice(0, 7);
    const label = head ? `detached at ${head}` : "detached";
    return label !== title ? label : null;
  }
  if (worktree.branch && worktree.branch !== title) return worktree.branch;
  return worktree.name && worktree.name !== title ? worktree.name : null;
}

/**
 * Main with no branch to show: none checked out, or a detached HEAD. Its row
 * is then named rather than branched — by its folder, or by its project.
 */
export function isMainWorktreeWithoutBranch(worktree: Worktree | WorktreeState): boolean {
  return !!(worktree.isMainWorktree && (!worktree.branch || worktree.isDetached));
}

/**
 * A branch named without its type prefix: everything after the first slash,
 * not just the last segment, so feature/ui/login and feature/api/login do not
 * both read "login".
 */
export function branchTitle(branch: string): string {
  return branch.includes("/") ? branch.slice(branch.indexOf("/") + 1) : branch;
}

/**
 * Main sitting on a standard branch, where the row names the project rather
 * than the branch — `main` on `main` says nothing the row does not already.
 */
export function isMainWorktreeOnStandardBranch(worktree: Worktree | WorktreeState): boolean {
  return !!(
    worktree.isMainWorktree &&
    worktree.branch &&
    !worktree.isDetached &&
    isStandardBranch(worktree.branch)
  );
}

/**
 * The title is passed in rather than read from the filter store, so this stays
 * pure and a caller with no title to hand gets the computed headline.
 *
 * `projectName` opts a surface into naming main by the view's project (#18533)
 * wherever it would name it by its folder: a standard branch, no branch, or a
 * detached HEAD. Main named that way is a `main` headline, so a caller sets it
 * as a name rather than as a branch. A branch, issue or PR headline is left
 * alone, and a caller that passes nothing keeps the folder.
 */
export function getWorktreeHeadline(
  worktree: Worktree | WorktreeState,
  customTitle?: string | null,
  projectName?: string
): WorktreeHeadline {
  const computed = getComputedWorktreeHeadline(worktree, projectName);
  if (!customTitle) return computed;
  return { ...computed, label: customTitle, customTitle, computedLabel: computed.label };
}

function getComputedWorktreeHeadline(
  worktree: Worktree | WorktreeState,
  projectName: string | undefined
): ComputedWorktreeHeadline {
  // PR-originated worktrees (created from the PR dropdown, #8888) invert the
  // default issue-first headline. `sourcePrNumber` is the in-memory
  // discriminator seeded at creation time, and the headline renders even before
  // the title has been fetched — the cold gap shows just "#NNN".
  const prNumber = worktree.sourcePrNumber;
  if (prNumber) {
    const title = worktree.linked?.pr?.title ?? worktree.prTitle;
    return {
      kind: "pr",
      number: prNumber,
      title,
      label: title ? `#${prNumber} ${title}` : `#${prNumber}`,
    };
  }

  // An issue headline needs both halves: a number with no title anywhere falls
  // through to the branch, rather than rendering a bare "#456".
  const issueNumber = worktree.issueNumber;
  const issueTitle = worktree.issueTitle ?? worktree.branchDerivedTitle;
  if (issueNumber && issueTitle) {
    return {
      kind: "issue",
      number: issueNumber,
      title: issueTitle,
      label: `${worktree.issueKey ?? `#${issueNumber}`} ${issueTitle}`,
    };
  }

  if (isMainWorktreeOnStandardBranch(worktree)) {
    return { kind: "main", label: projectName || worktree.name };
  }

  if (projectName && isMainWorktreeWithoutBranch(worktree)) {
    return { kind: "main", label: projectName };
  }

  return {
    kind: "branch",
    label: getWorktreeBranchLabel(worktree).trim() || "Untitled worktree",
  };
}
