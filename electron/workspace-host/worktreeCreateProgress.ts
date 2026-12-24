import type { WorktreeCreateProgress } from "../../shared/types/git.js";

/**
 * How often a changed percentage may be sent. Git prints one line per percent,
 * so a fast checkout would otherwise send dozens a second to a row that can't
 * usefully show them.
 */
export const CREATE_PROGRESS_INTERVAL_MS = 250;

// Git's own wording: the hardened env pins `LC_MESSAGES=C`, so it is never
// translated. "Filtering content" follows the files when a smudge filter such
// as git-lfs hands its work back late.
const STAGE_BY_TITLE = {
  "Updating files": "checkout",
  "Filtering content": "filtering",
} as const;

const PROGRESS_LINE = /^(Updating files|Filtering content):\s+(\d{1,3})% \(\d+\/\d+\)/;

function isProgressTitle(title: string | undefined): title is keyof typeof STAGE_BY_TITLE {
  return title !== undefined && title in STAGE_BY_TITLE;
}

function parseProgressLine(line: string): WorktreeCreateProgress | null {
  const [, title, percent] = PROGRESS_LINE.exec(line) ?? [];
  if (!isProgressTitle(title)) return null;
  return {
    stage: STAGE_BY_TITLE[title],
    percent: Math.min(100, Number(percent)),
  };
}

/**
 * Reads the checkout progress `git worktree add` prints to stderr. Git holds
 * the first line back for two seconds, so a quick checkout reports nothing.
 *
 * Returns a sink for stderr chunks, which can end anywhere in a line. No timer
 * is held: a percentage that arrives inside the interval is dropped, and the
 * next one stands in for it.
 */
export function createCheckoutProgressReader(
  report: (progress: WorktreeCreateProgress) => void
): (chunk: Buffer | string) => void {
  let partial = "";
  let last: WorktreeCreateProgress | null = null;
  let lastSentAt = 0;

  return (chunk) => {
    const lines = (partial + String(chunk)).split(/[\r\n]/);
    partial = lines.pop() ?? "";

    let latest: WorktreeCreateProgress | null = null;
    for (const line of lines) latest = parseProgressLine(line) ?? latest;
    if (!latest) return;

    const sameStage = last?.stage === latest.stage;
    if (sameStage && last?.percent === latest.percent) return;
    const now = Date.now();
    if (sameStage && latest.percent !== 100 && now - lastSentAt < CREATE_PROGRESS_INTERVAL_MS) {
      return;
    }
    last = latest;
    lastSentAt = now;
    report(latest);
  };
}
