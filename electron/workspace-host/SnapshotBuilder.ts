import type {
  Worktree,
  WorktreeMood,
  WorktreeLifecycleStatus,
  WorktreeSetupStatus,
  WorktreeLifecyclePhaseResult,
  WorktreeResourceStatus,
  WslGitEligibility,
  WorktreeAttachment,
} from "../../shared/types/worktree.js";
import type { CIStatusState } from "../../shared/types/forge.js";
import type {
  WorktreeSnapshot,
  WorktreeWatchExclusions,
} from "../../shared/types/workspace-host.js";
import type { GitStatusUnanswered, WorktreeChanges, RepoState } from "../../shared/types/git.js";
import type { PluginWorktreeLinked } from "../../shared/types/plugin.js";
import { issueNumberBelongsToLinkedPr } from "../../shared/utils/worktreeIssueProjection.js";
import type { IssueClaimProvenance } from "../services/issueBranchClaim.js";

export interface SnapshotBuilderHost {
  readonly id: string;
  readonly generation: number;
  readonly path: string;
  readonly name: string;
  readonly branch: string | undefined;
  readonly isCurrent: boolean;
  readonly isMainWorktree: boolean;
  readonly gitDir: Worktree["gitDir"];
  readonly summary: string | undefined;
  readonly modifiedCount: number;
  readonly mood: WorktreeMood;
  readonly lastActivityTimestamp: number | null;
  readonly createdAt: number | undefined;
  readonly aiNote: string | undefined;
  readonly aiNoteTimestamp: number | undefined;
  readonly issueNumber: number | undefined;
  /** Who owns `issueNumber` when an issues provider claimed it from the branch (#13744). */
  readonly issueClaim?: IssueClaimProvenance;
  readonly prNumber: number | undefined;
  readonly prUrl: string | undefined;
  readonly prState: import("../../shared/types/forge.js").NormalizedPRState | undefined;
  readonly prCiStatus: CIStatusState | undefined;
  readonly prTitle: string | undefined;
  readonly issueTitle: string | undefined;
  readonly branchDerivedTitle: string | undefined;
  readonly sourcePrNumber: number | undefined;
  readonly prLastUpdatedAt: number | undefined;
  readonly issueLastUpdatedAt: number | undefined;
  readonly worktreeChanges: WorktreeChanges | null;
  readonly lifecycleStatus: WorktreeLifecycleStatus | undefined;
  readonly setupRun: WorktreeLifecycleStatus | undefined;
  readonly setupStatus: WorktreeSetupStatus | undefined;
  readonly lifecyclePhaseResults: readonly WorktreeLifecyclePhaseResult[];
  readonly resourceStatus: WorktreeResourceStatus | undefined;
  readonly resourceConnectCommand: string | undefined;
  readonly resourceProvider: string | undefined;
  readonly hasResourceConfig: boolean;
  readonly hasStatusCommand: boolean;
  readonly hasPauseCommand: boolean;
  readonly hasResumeCommand: boolean;
  readonly hasTeardownCommand: boolean;
  readonly hasProvisionCommand: boolean;
  readonly lifecycleCommandsNeedApproval: boolean | undefined;
  readonly attachments?: WorktreeAttachment[];
  readonly worktreeMode: string;
  readonly worktreeEnvironmentLabel: string | undefined;
  readonly hasPlanFile: boolean;
  readonly planFilePath: string | undefined;
  readonly aheadCount: number | undefined;
  readonly behindCount: number | undefined;
  readonly upstreamRef: string | null | undefined;
  readonly upstreamHeadSha: string | null | undefined;
  readonly baseBranchName: string | null | undefined;
  readonly baseAheadCount: number | null | undefined;
  readonly baseBehindCount: number | null | undefined;
  readonly baseMatchesUpstream: boolean | undefined;
  readonly baseCompareRef: string | null | undefined;
  readonly lastFetchedAt: number | null;
  readonly lastGitStatusCheckedAt: number;
  readonly workingTreeChangedAt: number;
  readonly workingTreeChangedDirs: readonly string[] | null | undefined;
  readonly pathMembershipChangedAt: number;
  readonly fetchAuthFailed: boolean;
  readonly fetchNetworkFailed: boolean;
  readonly gitStatusUnanswered: GitStatusUnanswered | null;
  readonly gitStatusWaitingForDownload: boolean;
  readonly watchExclusions: WorktreeWatchExclusions | undefined;
  readonly hasRemote: boolean | undefined;
  readonly isFetchInFlight: boolean;
  readonly matchedForgeProviderId: string | null;
  readonly isExternal: boolean | undefined;
  readonly isWslPath: boolean;
  readonly wslDistro: string | undefined;
  readonly wslPosixPath: string | undefined;
  readonly wslGitEligible: WslGitEligibility;
  readonly wslGitOptIn: boolean;
  readonly wslGitDismissed: boolean;
  readonly linked: PluginWorktreeLinked | null | undefined;
  readonly repoState: RepoState | undefined;
  readonly isDetached: boolean;
  readonly head: string | undefined;
}

/** Assembles the IPC-serializable `WorktreeSnapshot` from live monitor state. */
export class SnapshotBuilder {
  constructor(private readonly host: SnapshotBuilderHost) {}

  build(): WorktreeSnapshot {
    let resourceStatus: WorktreeResourceStatus | undefined;
    if (this.host.resourceStatus) {
      resourceStatus = { ...this.host.resourceStatus, provider: this.host.resourceProvider };
    } else if (this.host.resourceProvider) {
      resourceStatus = { provider: this.host.resourceProvider };
    }

    // `linked` is the source of truth (#8452). When present, the legacy flat
    // fields are derived from it; the private flat fields only serve the
    // legacy/branch-parse path where `_linked` was never populated.
    const linkedPr = this.host.linked?.pr;
    const linkedIssue = this.host.linked?.issue;
    const linkedPrState: "open" | "merged" | "closed" | undefined = linkedPr
      ? linkedPr.state === "declined"
        ? "closed"
        : linkedPr.state
      : undefined;
    const linkedPrCiStatus: CIStatusState | undefined =
      linkedPr?.ciStatus &&
      (linkedPr.ciStatus.state === "success" ||
        linkedPr.ciStatus.state === "failure" ||
        linkedPr.ciStatus.state === "pending")
        ? linkedPr.ciStatus.state
        : undefined;
    // A claimed issue is the issues provider's, never the code forge's
    // `linked.issue`, which only ever describes a code-forge number (#13744).
    const issueClaim = this.host.issueClaim;
    const detectedIssueNumber = issueClaim
      ? this.host.issueNumber
      : (linkedIssue?.ref.number ?? this.host.issueNumber);
    // Dropped from the projection only: the monitor keeps the parsed number so
    // `onIssueNotFound` still matches its lookup, and a genuine PR clear brings
    // the #8851 offline fallback back (#12381).
    const issueIsLinkedPr = issueNumberBelongsToLinkedPr(
      detectedIssueNumber,
      this.host.linked,
      issueClaim?.issueProviderId
    );

    const snapshot: WorktreeSnapshot = {
      id: this.host.id,
      generation: this.host.generation,
      path: this.host.path,
      name: this.host.name,
      branch: this.host.branch,
      isCurrent: this.host.isCurrent,
      isMainWorktree: this.host.isMainWorktree,
      gitDir: this.host.gitDir,
      summary: this.host.summary,
      modifiedCount: this.host.modifiedCount,
      mood: this.host.mood,
      lastActivityTimestamp: this.host.lastActivityTimestamp,
      createdAt: this.host.createdAt,
      aiNote: this.host.aiNote,
      aiNoteTimestamp: this.host.aiNoteTimestamp,
      issueNumber: issueIsLinkedPr ? undefined : detectedIssueNumber,
      prNumber: linkedPr?.ref.number ?? this.host.prNumber,
      prUrl: linkedPr?.url ?? this.host.prUrl,
      prState: linkedPr
        ? linkedPrState
        : this.host.prState === "declined"
          ? "closed"
          : this.host.prState,
      prCiStatus: linkedPr ? linkedPrCiStatus : this.host.prCiStatus,
      prTitle: linkedPr ? linkedPr.title : this.host.prTitle,
      issueTitle: issueIsLinkedPr
        ? undefined
        : linkedIssue && !issueClaim
          ? linkedIssue.title
          : this.host.issueTitle,
      ...(issueClaim && !issueIsLinkedPr && detectedIssueNumber !== undefined
        ? {
            issueProviderId: issueClaim.issueProviderId,
            issueKey: issueClaim.issueKey,
            ...(issueClaim.issueId ? { issueId: issueClaim.issueId } : {}),
          }
        : {}),
      branchDerivedTitle: this.host.branchDerivedTitle,
      sourcePrNumber: this.host.sourcePrNumber,
      prLastUpdatedAt: this.host.prLastUpdatedAt,
      issueLastUpdatedAt: this.host.issueLastUpdatedAt,
      worktreeChanges: this.host.worktreeChanges,
      worktreeId: this.host.id,
      timestamp: Date.now(),
      lifecycleStatus: this.host.lifecycleStatus,
      setupRun: this.host.setupRun,
      setupStatus: this.host.setupStatus,
      lifecyclePhaseResults:
        this.host.lifecyclePhaseResults.length > 0
          ? [...this.host.lifecyclePhaseResults]
          : undefined,
      resourceStatus,
      resourceConnectCommand: this.host.resourceConnectCommand,
      hasResourceConfig: this.host.hasResourceConfig || undefined,
      hasStatusCommand: this.host.hasStatusCommand || undefined,
      hasPauseCommand: this.host.hasPauseCommand || undefined,
      hasResumeCommand: this.host.hasResumeCommand || undefined,
      hasTeardownCommand: this.host.hasTeardownCommand || undefined,
      hasProvisionCommand: this.host.hasProvisionCommand || undefined,
      // Only `true` is load-bearing; "checked, nothing waiting" and "not
      // checked yet" both mean there is nothing to review.
      lifecycleCommandsNeedApproval: this.host.lifecycleCommandsNeedApproval || undefined,
      attachments: this.host.attachments,
      worktreeMode: this.host.worktreeMode !== "local" ? this.host.worktreeMode : undefined,
      worktreeEnvironmentLabel: this.host.worktreeEnvironmentLabel,
      hasPlanFile: this.host.hasPlanFile || undefined,
      planFilePath: this.host.planFilePath,
      aheadCount: this.host.aheadCount,
      behindCount: this.host.behindCount,
      upstreamRef: this.host.upstreamRef ?? undefined,
      upstreamHeadSha: this.host.upstreamHeadSha ?? undefined,
      baseBranchName: this.host.baseBranchName ?? undefined,
      baseAheadCount: this.host.baseAheadCount ?? undefined,
      baseBehindCount: this.host.baseBehindCount ?? undefined,
      baseMatchesUpstream: this.host.baseMatchesUpstream ?? undefined,
      baseCompareRef: this.host.baseCompareRef ?? undefined,
      lastFetchedAt: this.host.lastFetchedAt ?? undefined,
      lastGitStatusCheckedAt: this.host.lastGitStatusCheckedAt,
      // 0 → undefined so a worktree that has never seen a raw fs write serializes
      // lean; the store side map treats absent as "no signal yet".
      workingTreeChangedAt: this.host.workingTreeChangedAt || undefined,
      // Passed through verbatim, never `|| undefined`: `null` ("the burst could
      // not be described — re-read everything") and `[]` ("a real burst that
      // touched no directory") are distinct answers, and both differ from
      // absent ("no burst has been described at all"). Suppressed only when
      // there is no stamp for them to belong to (#12244).
      workingTreeChangedDirs: this.host.workingTreeChangedAt
        ? this.host.workingTreeChangedDirs
        : undefined,
      pathMembershipChangedAt: this.host.pathMembershipChangedAt || undefined,
      fetchAuthFailed: this.host.fetchAuthFailed || undefined,
      fetchNetworkFailed: this.host.fetchNetworkFailed || undefined,
      gitStatusUnanswered: this.host.gitStatusUnanswered ?? undefined,
      gitStatusWaitingForDownload: this.host.gitStatusWaitingForDownload || undefined,
      // Absent rather than empty when nothing is excluded, so a repo that
      // ignores no directory sends the same snapshot as before #18350.
      watchExclusions: this.host.watchExclusions?.dirs.length
        ? this.host.watchExclusions
        : undefined,
      // Verbatim: `false` is the answer that matters, so it must survive.
      hasRemote: this.host.hasRemote,
      // Read in-flight state authoritatively at snapshot time (lesson #1700)
      // so a snapshot emitted between fetch-start and fetch-end always
      // serializes the correct value, never a stale cached copy.
      isFetchInFlight: this.host.isFetchInFlight || undefined,
      matchedForgeProviderId: this.host.matchedForgeProviderId ?? undefined,
      // Passed through verbatim rather than `|| undefined` like the flags above:
      // false ("inside the boundary") and undefined ("boundary unknown") are
      // distinct states, and collapsing them would lose that.
      isExternal: this.host.isExternal,
      isWslPath: this.host.isWslPath || undefined,
      wslDistro: this.host.wslDistro,
      wslPosixPath: this.host.wslPosixPath,
      // Emit the three-state value directly for WSL paths so the renderer can
      // tell "ineligible" (distro mismatch) from "unprobed" (probe pending /
      // failed). Suppressed for non-WSL worktrees to keep snapshots lean.
      wslGitEligible: this.host.isWslPath ? this.host.wslGitEligible : undefined,
      wslGitOptIn: this.host.wslGitOptIn || undefined,
      wslGitDismissed: this.host.wslGitDismissed || undefined,
      linked: this.host.linked,
      repoState: this.host.repoState || undefined,
      isDetached: this.host.isDetached || undefined,
      head: this.host.head || undefined,
    };

    return snapshot;
  }
}
