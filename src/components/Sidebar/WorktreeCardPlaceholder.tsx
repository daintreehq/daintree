import { useEffect, useId, useState } from "react";
import { ChevronRight, XCircle } from "lucide-react";
import type { WorktreeCreateProgress } from "@shared/types/git";
import type { PendingCreation } from "@/store/worktreeStore";
import { BranchLabel } from "@/components/Worktree/BranchLabel";
import { mapCreationError } from "@/components/Worktree/worktreeCreationErrors";
import { Button } from "@/components/ui/button";
import { TruncatedTooltip } from "@/components/ui/TruncatedTooltip";
import { SKELETON_HINT_FIRST_THRESHOLD_MS, useLiveRegionReady } from "@/components/ui/Skeleton";
import { Spinner } from "@/components/ui/Spinner";
import { useDohertyGate } from "@/hooks/useDeferredLoading";
import { cn } from "@/lib/utils";

interface WorktreeCardPlaceholderProps {
  pendingCreation: PendingCreation;
  onRetry: (pendingCreation: PendingCreation) => void;
  onDismiss: (path: string) => void;
}

const CREATING_COPY = "Creating…";
const STILL_CREATING_COPY = "Still creating…";
const FINISHING_COPY = "Finishing…";

/**
 * How long a creation runs before the row says what it is doing. Anything
 * quicker keeps the plain "Creating…", with no progress flashing past.
 */
export const CREATE_PROGRESS_GATE_MS = 3_000;

const STAGE_COPY: Record<WorktreeCreateProgress["stage"], string> = {
  queued: "Queued",
  fetching: "Fetching base",
  checkout: "Writing files",
  filtering: "Processing files",
};

const STAGE_ANNOUNCEMENT: Record<WorktreeCreateProgress["stage"], string> = {
  queued: "waiting for another worktree to finish",
  fetching: "fetching the base branch",
  checkout: "writing files",
  filtering: "processing files",
};

/** The live region speaks each time this changes, so it moves in quarters. */
function announceProgress({ stage, percent }: WorktreeCreateProgress): string {
  if (percent === 100) return "finishing";
  const quarter = percent === undefined ? 0 : Math.floor(percent / 25) * 25;
  return quarter > 0 ? `${STAGE_ANNOUNCEMENT[stage]}, ${quarter}%` : STAGE_ANNOUNCEMENT[stage];
}

/**
 * True once the creation has been running for `thresholdMs`. Measured from
 * `startedAt`, not from mount, so a list re-render that remounts the row does
 * not restart the clock, and a resubmission that reuses the row does.
 */
function useHasRunFor(thresholdMs: number, startedAt: number, active: boolean): boolean {
  const dueAt = startedAt + thresholdMs;
  const [passedAt, setPassedAt] = useState(() => (Date.now() >= dueAt ? dueAt : null));
  const due = passedAt === dueAt;
  useEffect(() => {
    if (!active || due) return;
    const id = setTimeout(() => setPassedAt(dueAt), Math.max(0, dueAt - Date.now()));
    return () => clearTimeout(id);
  }, [active, due, dueAt]);
  return due;
}

export function WorktreeCardPlaceholder({
  pendingCreation,
  onRetry,
  onDismiss,
}: WorktreeCardPlaceholderProps) {
  const isError = pendingCreation.status === "error";
  const slow = useHasRunFor(SKELETON_HINT_FIRST_THRESHOLD_MS, pendingCreation.startedAt, !isError);
  const showProgress = useHasRunFor(CREATE_PROGRESS_GATE_MS, pendingCreation.startedAt, !isError);
  const liveReady = useLiveRegionReady();
  // Setup hooks routinely take tens of seconds; a static "Creating…" that long
  // reads as stuck. A spinner past the Doherty gate, stilled by reduced motion
  // like every other.
  const showSpinner = useDohertyGate(!isError);
  const [showDetails, setShowDetails] = useState(false);
  const detailsId = useId();

  if (isError) {
    const title = `Couldn't create ${pendingCreation.branch}`;
    // Opening the worktree that already holds the branch is the fix, so the row
    // it would leave behind goes with it.
    const error = pendingCreation.error
      ? mapCreationError(pendingCreation.error, () => onDismiss(pendingCreation.path))
      : null;
    const hasDetails = error !== null && error.raw !== error.friendly;
    // The sidebar's failed-row vocabulary (`WorktreeCardErrorFallback`): neutral
    // surface, one red glyph, compact recovery buttons — so one failure doesn't
    // paint a red block into the list. Retry reopens the create dialog with the
    // request as it was submitted, which is where a conflict like "already
    // exists" gets fixed.
    return (
      <div
        role="alert"
        data-pending-creation-path={pendingCreation.path}
        data-variant="sidebar"
        className="sidebar-worktree-card flex items-start gap-2 px-4 py-3"
      >
        <XCircle className="mt-0.5 size-3.5 shrink-0 text-status-error" aria-hidden="true" />
        <div className="min-w-0 flex-1 space-y-1">
          <TruncatedTooltip content={title}>
            <span className="block truncate text-xs text-text-primary">{title}</span>
          </TruncatedTooltip>
          {error && (
            <TruncatedTooltip content={error.friendly}>
              <p className="line-clamp-3 break-words text-xs text-text-secondary">
                {error.friendly}
              </p>
            </TruncatedTooltip>
          )}
          {hasDetails && (
            <div>
              <button
                type="button"
                onClick={() => setShowDetails((shown) => !shown)}
                aria-expanded={showDetails}
                aria-controls={detailsId}
                className={cn(
                  "-ml-1 inline-flex h-6 items-center gap-1 rounded-[var(--radius-sm)] px-1",
                  "text-xs text-text-secondary hover:text-text-primary",
                  "transition-colors duration-150 ease-out",
                  "focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent-primary focus-visible:outline-offset-2"
                )}
              >
                <ChevronRight
                  data-animated-chevron
                  className={cn(
                    "size-3 shrink-0 transition-transform duration-150 ease-out",
                    showDetails && "rotate-90"
                  )}
                  aria-hidden="true"
                />
                Git output
              </button>
              {showDetails && (
                <pre
                  id={detailsId}
                  tabIndex={0}
                  aria-label="Git output"
                  className={cn(
                    "mt-1 max-h-32 overflow-auto rounded-[var(--radius-sm)] px-2 py-1.5",
                    "border border-divider bg-overlay-subtle",
                    "select-text whitespace-pre-wrap break-words font-mono text-2xs leading-relaxed text-text-secondary",
                    "focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent-primary focus-visible:outline-offset-2"
                  )}
                >
                  {error.raw}
                </pre>
              )}
            </div>
          )}
          <div className="flex items-center gap-1.5 pt-1">
            {error?.recovery && (
              <Button type="button" variant="subtle" size="xs" onClick={error.recovery.onAction}>
                {error.recovery.label}
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => onRetry(pendingCreation)}
            >
              Retry
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => onDismiss(pendingCreation.path)}
            >
              Dismiss
            </Button>
          </div>
        </div>
      </div>
    );
  }

  // Shaped like the collapsed card it turns into — same card chrome, gutter and
  // `py-1` band — so the list keeps its rhythm and the real row lands in place.
  // The line's height comes from the card's own action button, carried as an
  // invisible zero-width strut: that button sets a real row's height, and it
  // measures differently when forced colors gives it a border, so a fixed
  // min-height would match in one mode and not the other. The branch is already
  // known, so it is shown rather than stood in for; the status sits where the
  // row's controls will appear. The visible row is not the live region: the
  // sr-only status beside it is registered empty and filled a commit later, so
  // "Creating worktree …" is actually announced.
  // The percentage lives in a progressbar of its own, which assistive tech reads
  // when asked; the live region only speaks at a new stage or quarter.
  const progress = showProgress ? pendingCreation.progress : undefined;
  let status = slow ? STILL_CREATING_COPY : CREATING_COPY;
  let announcement = `${slow ? "Still creating" : "Creating"} worktree ${pendingCreation.branch}`;
  if (progress) {
    const stage = STAGE_COPY[progress.stage];
    status = progress.percent === undefined ? `${stage}…` : `${stage} ${progress.percent}%`;
    // Git still has work to do after the last file, so 100% isn't ready yet.
    if (progress.percent === 100) status = FINISHING_COPY;
    announcement = `Creating worktree ${pendingCreation.branch}: ${announceProgress(progress)}`;
  }
  return (
    <div
      data-pending-creation-path={pendingCreation.path}
      data-variant="sidebar"
      className="sidebar-worktree-card relative flex"
    >
      <span role="status" aria-live="polite" className="sr-only">
        {liveReady ? announcement : ""}
      </span>
      {progress?.percent !== undefined && (
        <span
          role="progressbar"
          aria-label={`${STAGE_COPY[progress.stage]} for ${pendingCreation.branch}`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progress.percent}
          className="sr-only"
        />
      )}
      <div className="w-4 shrink-0" aria-hidden="true" />
      <div className="min-w-0 flex-1 pe-4" aria-hidden="true">
        <div className="py-1">
          <div className="flex min-h-[22px] items-center gap-2">
            <div className="flex min-w-0 flex-1 items-center">
              <BranchLabel label={pendingCreation.branch} isActive={false} />
            </div>
            <span className="flex shrink-0 items-center gap-1.5 text-xs text-text-secondary tabular-nums">
              {showSpinner && <Spinner size="xs" className="shrink-0" />}
              {status}
            </span>
            {/* Holds the row at a live card's height: its toolbar buttons are 24px. */}
            <span className="block h-6 w-0 shrink-0" />
          </div>
        </div>
      </div>
    </div>
  );
}
