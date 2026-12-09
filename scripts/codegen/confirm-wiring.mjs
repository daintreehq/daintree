#!/usr/bin/env node
// Audits confirm-dialog wiring for danger:"confirm" actions.
//
// For each action in CONFIRMED_WIRED, verifies that at least one source file
// contains both a ConfirmDialog-family component reference AND the action ID as
// a text token. Actions in BYPASS_WIRED use non-ConfirmDialog patterns (deferred-
// promise stores, IPC bypasses, agent-only gates) and are exempt from the scan.
//
// Usage:
//   node scripts/codegen/confirm-wiring.mjs     # exits 0 (ok) or 1 (violations)
//
// The check is registered as `npm run check:confirm-wiring` and gates `npm run check`.
// The companion test in src/services/actions/__tests__/actionDefinitions.quality.test.ts
// asserts the static classification (every EXPECTED_CONFIRM_DANGER action is in
// CONFIRMED_WIRED or BYPASS_WIRED). This script verifies the dynamic side: that
// the listed call sites still exist in the source tree.

import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Project } from "ts-morph";

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, "..", "..");
const TSCONFIG_PATH = path.join(REPO_ROOT, "tsconfig.json");

// Mirror of EXPECTED_CONFIRM_DANGER from actionDefinitions.quality.test.ts.
// Keep in sync when adding/removing destructive actions.
const EXPECTED_CONFIRM_DANGER = new Set([
  "plugin.reloadWindow",
  "git.push",
  "git.pullRebase",
  "git.rebaseOntoBase",
  "git.mergeBaseIntoBranch",
  "git.abortRepositoryOperation",
  "git.forcePushWithLease",
  "git.discardFileChanges",
  "file.trash",
  "terminal.kill",
  "terminal.killBatch",
  "terminal.killAll",
  "terminal.restart",
  "terminal.resetModes",
  "terminal.restartOnPreset",
  "terminal.restartOnAccount",
  "terminal.restartAll",
  "terminal.startHeld",
  "terminal.arm",
  "worktree.delete",
  "worktree.sessions.endAll",
  "worktree.sessions.trashAll",
  "worktree.sessions.restartAll",
  "worktree.sessions.clearHistory",
  "fleet.kill",
  "fleet.trash",
  "fleet.restart",
  "fleet.deleteNamedFleet",
  "worktree.resource.teardown",
  "worktree.resource.openOnHost",
  "keybinding.resetAll",
  "logs.clear",
  "eventInspector.clear",
  "project.remove",
  "project.sleep",
  "project.restart",
  "project.sleepIdle",
  "project.sleepAll",
  "schedules.runNow",
  "recipe.delete",
  "recipe.run",
  "devPreview.restartAndClearCache",
  "devPreview.reinstallAndRestart",
  "artifact.applyPatch",
  "agentSettings.reset",
  "agent.createPreset",
  "agent.updatePreset",
  "agent.deletePreset",
  "agent.addAccount",
  "app.importConfig",
  "forge.createPR",
  "forge.closePR",
  "forge.reopenPR",
  "forge.mergePR",
  "forge.enableAutoMerge",
  "forge.disableAutoMerge",
  "forge.convertPRToDraft",
  "forge.markPRReadyForReview",
  "forge.commentOnPR",
  "forge.editPR",
  "forge.closeIssue",
  "forge.editIssue",
  "forge.createIssue",
  "forge.addIssueComment",
  "forge.reopenIssue",
  "session.bookmarkAndClose",
  "session.bookmark.delete",
  "assistant.forget",
]);

// Actions with a ConfirmDialog-family component co-located in the same source file
// as the action ID string. The script verifies each action has at least one such file.
// Mirror of CONFIRMED_WIRED in actionDefinitions.quality.test.ts.
const CONFIRMED_WIRED = [
  "plugin.reloadWindow",
  "app.importConfig",
  "terminal.kill",
  "terminal.killAll",
  "terminal.restart",
  "terminal.resetModes",
  "terminal.restartOnPreset",
  "terminal.restartOnAccount",
  "terminal.restartAll",
  "worktree.delete",
  "worktree.sessions.endAll",
  "worktree.sessions.trashAll",
  "worktree.sessions.restartAll",
  "worktree.sessions.clearHistory",
  "worktree.resource.openOnHost",
  "keybinding.resetAll",
  "logs.clear",
  "eventInspector.clear",
  "recipe.delete",
  "devPreview.restartAndClearCache",
  "devPreview.reinstallAndRestart",
  // The Review Hub's merge confirm (#13747): PrMergeConfirmDialog previews
  // what lands and dispatches all three from the same file.
  "forge.mergePR",
  "forge.enableAutoMerge",
  "forge.disableAutoMerge",
];

// Actions whose confirmation uses a non-ConfirmDialog-family pattern. These are
// documented in docs/architecture/destructive-action-safeguards.md Known Bypasses
// and are excluded from the co-location scan.
// Mirror of BYPASS_WIRED in actionDefinitions.quality.test.ts.
const BYPASS_WIRED = new Set([
  // The fleet ribbon's own inline confirmation (useFleetPendingActionStore,
  // buildConfirmMessage), not a ConfirmDialog-family component.
  "fleet.kill",
  "fleet.trash",
  "fleet.restart",
  // Deleted at once with an Undo toast from the UI (exactly restorable, D0 there);
  // danger:"confirm" still gates agent and palette dispatch, which get no Undo.
  "fleet.deleteNamedFleet",
  "git.push", // deferred-promise via gitPushConfirmStore; GitPushConfirmDialog resolves it
  "git.pullRebase", // IPC bypass in ReviewHubContent.tsx; ConfirmDialog wired but ID not co-located
  // Deferred-promise via gitWorktreeOperationConfirmStore (#12092); the dialog
  // is mounted globally in ModalHostLayer, so the ID is not co-located with it.
  "git.rebaseOntoBase",
  "git.mergeBaseIntoBranch",
  "git.abortRepositoryOperation",
  "git.forcePushWithLease", // deferred-promise via gitForcePushStore; GitForcePushConfirmDialog resolves it
  // Deferred-promise via fileMutationConfirmStore (#13424); FileMutationConfirmDialog
  // is mounted globally in ModalHostLayer, so neither ID is co-located with it.
  "git.discardFileChanges",
  "file.trash",
  "project.remove", // confirm in ProjectSwitcherPalette.tsx; action ID not co-located
  "project.sleep", // deferred-promise via projectSleepConfirmStore; ProjectSleepConfirmDialog resolves it
  "project.sleepIdle", // same store and dialog
  "project.sleepAll", // same store and dialog
  "project.restart", // same store and dialog
  "schedules.runNow", // deferred-promise via scheduleRunConfirmStore; ScheduleRunConfirmDialog resolves it
  "worktree.resource.teardown", // deferred-promise via worktreeResourceTeardownConfirmStore (#16948); WorktreeResourceTeardownConfirmDialog resolves it
  "terminal.arm", // agent/MCP-only confirm gate (#11346); palette-hidden, user arming goes through the fleet ribbon (not ActionService), so no user-side ConfirmDialog to co-locate
  "recipe.run", // agent-dispatch only; no user-side ConfirmDialog (danger:"confirm" gates MCP only)
  // Agent/MCP-only batch kill (#12123); palette-hidden because it acts only on
  // explicit caller-supplied ids. Its confirmation is the generic
  // McpConfirmDialog's selectable checklist, mounted globally, so the action id
  // is not co-located with a ConfirmDialog-family component.
  "terminal.killBatch",
  // Agent/MCP-only start of a held pane (#15270); palette-hidden, and the user
  // starts one from its own recovery gate (not ActionService), so the confirm is
  // the generic McpConfirmDialog and there is nothing to co-locate.
  "terminal.startHeld",
  "artifact.applyPatch", // ConfirmDialog in ArtifactOverlay.tsx; dispatch in useArtifacts.ts (ID not co-located)
  "agentSettings.reset", // agent/MCP-only; palette-hidden, configured from Settings via client (danger:"confirm" gates agent dispatch only)
  // User-preset writes (#16047): agent/MCP-only and palette-hidden. Settings edits
  // presets through the store, not ActionService, so the confirm is the generic
  // McpConfirmDialog with the exact change previewed, and there is nothing to co-locate.
  "agent.createPreset",
  "agent.updatePreset",
  "agent.deletePreset",
  "agent.addAccount", // agent/MCP-only (#17079); palette-hidden, Settings adds through its own dialog and the agentAccounts IPC
  // Forge PR write actions are agent/MCP-only (issue #10654); danger:"confirm"
  // gates agent dispatch — no user-side ConfirmDialog to co-locate.
  "forge.createPR",
  "forge.closePR",
  "forge.reopenPR",
  "forge.convertPRToDraft",
  "forge.markPRReadyForReview",
  "forge.commentOnPR",
  "forge.editPR",
  "forge.closeIssue", // agent/MCP-only forge write (#10653); danger:"confirm" gates agent dispatch only, no user-side ConfirmDialog
  "forge.editIssue", // agent/MCP-only forge write (#10653); danger:"confirm" gates agent dispatch only, no user-side ConfirmDialog
  // Forge issue writes that publish a record nobody can retract (#12118):
  // `forge.createIssue` files a public issue and notifies watchers,
  // `forge.addIssueComment` posts a comment this capability cannot edit or
  // delete. Both are agent/MCP-only, so the confirm they gate on is
  // `McpConfirmDialog` — which, since #12118, previews the actual title, body,
  // labels and target worktree rather than the redacted argument summary. There
  // is no user-side dispatch path to co-locate a ConfirmDialog with.
  "forge.createIssue",
  "forge.addIssueComment",
  // `forge.reopenIssue` joins them for symmetry with its own inverse
  // `forge.closeIssue`, which has been `confirm` since #10653: both are
  // publicly visible issue-state transitions that notify watchers, and
  // re-closing does not restore the `stateReason` the issue was closed for. It
  // needs no content preview — it authors nothing, and its only argument is an
  // issue number the argument disclosure shows verbatim.
  "forge.reopenIssue",
  // Session bookmarks (#11288): Phase 1 is programmatic/MCP-only and palette-hidden;
  // confirmation is the explicit `confirmed: true` arg. The Phase-2 pane dialog
  // will add a co-located ConfirmDialog; until then there is none to scan.
  "session.bookmarkAndClose",
  "session.bookmark.delete",
  // Main-process and assistant-only (#18358): main reads the kept slot, then puts
  // its own account of it to the person as an approval-only ask through the
  // generic McpConfirmDialog. The panel's own discard uses IPC, not this action.
  "assistant.forget",
]);

// Text tokens identifying a ConfirmDialog-family component in a source file.
// A file is considered "confirm-bearing" when its full text contains any of these.
const CONFIRM_TOKENS = [
  "ConfirmDialog",
  "WorktreeDeleteDialog",
  "DevPreviewDestructiveConfirmDialog",
  "TerminalDestructiveActionConfirmDialog",
  "GitPushConfirmDialog",
  "ForcePushConfirmDialog",
];

/**
 * Run the confirm-wiring audit.
 * @returns {Promise<{ok: boolean, missingWiring: string[], unaccounted: string[], wiringMap: Map<string, string[]>}>}
 */
export async function checkConfirmWiring() {
  const project = new Project({
    tsConfigFilePath: TSCONFIG_PATH,
    skipAddingFilesFromTsConfig: true,
  });
  project.addSourceFilesAtPaths([
    path.join(REPO_ROOT, "src/**/*.{ts,tsx}"),
    path.join(REPO_ROOT, "shared/**/*.{ts,tsx}"),
  ]);

  const sourceFiles = project.getSourceFiles().filter((sf) => {
    const fp = sf.getFilePath();
    return !fp.includes("/__tests__/") && !fp.includes("/__snapshots__/") && !fp.endsWith(".d.ts");
  });

  // Build a map: actionId → list of source file paths where the action ID is
  // co-located with a ConfirmDialog-family component.
  /** @type {Map<string, string[]>} */
  const wiringMap = new Map(CONFIRMED_WIRED.map((id) => [id, []]));

  for (const sf of sourceFiles) {
    const text = sf.getFullText();

    const hasConfirmToken = CONFIRM_TOKENS.some((token) => text.includes(token));
    if (!hasConfirmToken) continue;

    const relPath = path.relative(REPO_ROOT, sf.getFilePath());

    for (const id of CONFIRMED_WIRED) {
      if (text.includes(`"${id}"`)) {
        wiringMap.get(id).push(relPath);
      }
    }
  }

  // Actions in CONFIRMED_WIRED whose co-located call site is no longer detectable.
  const missingWiring = CONFIRMED_WIRED.filter((id) => wiringMap.get(id).length === 0);

  // Actions in EXPECTED_CONFIRM_DANGER not accounted for in either list.
  const unaccounted = [...EXPECTED_CONFIRM_DANGER].filter(
    (id) => !CONFIRMED_WIRED.includes(id) && !BYPASS_WIRED.has(id)
  );

  const ok = missingWiring.length === 0 && unaccounted.length === 0;
  return { ok, missingWiring, unaccounted, wiringMap };
}

async function main() {
  let result;
  try {
    result = await checkConfirmWiring();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  const { ok, missingWiring, unaccounted } = result;

  if (ok) {
    console.log(
      `[confirm-wiring] OK — all ${CONFIRMED_WIRED.length} CONFIRMED_WIRED actions have co-located ConfirmDialog wiring`
    );
    return;
  }

  if (missingWiring.length > 0) {
    console.error(
      `[confirm-wiring] ${missingWiring.length} CONFIRMED_WIRED action(s) have no detectable ConfirmDialog co-location:`
    );
    for (const id of missingWiring) {
      console.error(`  - ${id}`);
    }
    console.error(
      `  Fix: restore the ConfirmDialog at the call site, or move the action to BYPASS_WIRED with a documented reason.`
    );
  }

  if (unaccounted.length > 0) {
    console.error(
      `[confirm-wiring] ${unaccounted.length} EXPECTED_CONFIRM_DANGER action(s) not in CONFIRMED_WIRED or BYPASS_WIRED:`
    );
    for (const id of unaccounted) {
      console.error(`  - ${id}`);
    }
    console.error(
      `  Fix: add to CONFIRMED_WIRED (if it has a ConfirmDialog call site) or BYPASS_WIRED (with a documented reason).`
    );
  }

  process.exit(1);
}

const isMain =
  import.meta.url === pathToFileURL(process.argv[1] ?? "").href ||
  (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]));

if (isMain) {
  main();
}
