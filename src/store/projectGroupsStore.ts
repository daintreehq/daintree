import { create } from "zustand";
import type { ProjectGroup, ProjectListSortMode } from "@shared/types/project";
import { projectGroupsClient } from "@/clients/projectGroupsClient";
import { neighbourIndex, sortProjectGroups, type GroupMoveScope } from "@/lib/projectGroupBands";
import { notify } from "@/lib/notify";
import { distinctDetail, formatErrorMessage } from "@shared/utils/errorMessage";
import { logError } from "@/utils/logger";
import { onHostResync } from "@/store/hostResyncSignal";

/**
 * The project switcher's dialogs for naming and deleting groups. Held here
 * rather than in the palette so a context-menu item deep in a row can open one
 * without threading a callback through every surface that renders the list.
 */
export type ProjectGroupDialog =
  | { kind: "create"; projectId?: string; returnTo?: "manage" }
  | { kind: "rename"; groupId: string; returnTo?: "manage"; returnIndex?: number }
  | { kind: "delete"; groupId: string; returnTo?: "manage"; returnIndex?: number }
  /**
   * Every group in one keyboard-reachable list: rename, reorder, delete.
   * `focusGroupId` is the group a dialog opened from here was about, so coming
   * back lands on that row (or, after a delete, on the row that took its place).
   */
  | { kind: "manage"; focusGroupId?: string; focusIndex?: number };

interface ProjectGroupsState {
  /** Every group, in render order. Mirrors the host; never persisted here. */
  groups: ProjectGroup[];
  dialog: ProjectGroupDialog | null;
  /** Idempotent: pulls the list once and follows live updates from then on. */
  init: () => void;
  openDialog: (dialog: ProjectGroupDialog) => void;
  /** Closes the dialog — back to Manage groups when that is where it came from. */
  closeDialog: () => void;
  /**
   * Creates a group, filing `projectId` under it when given. Rejects with the
   * host's message (an empty or duplicate name) so a dialog can show it inline.
   */
  createGroup: (name: string, projectId?: string) => Promise<ProjectGroup>;
  /** Rejects with the host's message, for the same reason as {@link createGroup}. */
  renameGroup: (groupId: string, name: string) => Promise<void>;
  deleteGroup: (groupId: string) => Promise<void>;
  /**
   * Moves a group one place up (-1) or down (+1). A move off either end does
   * nothing. By default it moves among the groups the switcher shows, stepping
   * over hidden ones, which keep their slots; `"all"` moves across every slot,
   * for Manage groups, which lists hidden groups too.
   */
  moveGroup: (groupId: string, delta: -1 | 1, among?: GroupMoveScope) => Promise<void>;
  setGroupSortMode: (groupId: string, sortMode: ProjectListSortMode) => Promise<void>;
  /** Hides an empty group from the switcher's bands, or shows it again. */
  setGroupHidden: (groupId: string, hidden: boolean) => Promise<void>;
  /** Files a project under a group, or back into Other projects with `null`. */
  setProjectGroup: (projectId: string, groupId: string | null) => Promise<void>;
  setProjectArchived: (projectId: string, archived: boolean) => Promise<void>;
}

let subscribed = false;
/** True once a pull has landed; until then every `init()` tries again. */
let loaded = false;
// Bumped by every push. A pull only applies if no push arrived while it was in
// flight — the push is newer than whatever the pull read.
let pushSeq = 0;

/**
 * Runs an operation the user can't otherwise see failing, and says so with one
 * way to try it again.
 */
async function withRetry(title: string, operation: () => Promise<unknown>): Promise<void> {
  try {
    await operation();
  } catch (error) {
    const retry = () => void withRetry(title, operation);
    notify({
      type: "error",
      title,
      message: distinctDetail(formatErrorMessage(error, title), title),
      actions: [{ label: "Try again", variant: "primary", onClick: retry }],
      // Filing is organisation the user chose, routed like any other saved
      // preference that failed to stick.
      context: { eventKind: "settings" },
    });
  }
}

export const useProjectGroupsStore = create<ProjectGroupsState>((set, get) => {
  const applyGroups = (groups: ProjectGroup[]) => set({ groups: sortProjectGroups(groups) });
  /**
   * Applies a mutation's answer unless a push landed while it was in flight.
   * The push is at least as new — it may carry another window's change, such
   * as a hidden group shown again by a project filed into it — and an older
   * answer applied over it would put that change back.
   */
  const reply = async (request: Promise<ProjectGroup[]>) => {
    const startedAt = pushSeq;
    const groups = await request;
    if (pushSeq === startedAt) applyGroups(groups);
  };

  return {
    groups: [],
    dialog: null,

    init: () => {
      const pull = () => {
        const startedAt = pushSeq;
        projectGroupsClient
          .list()
          .then((groups) => {
            loaded = true;
            if (pushSeq === startedAt) applyGroups(groups);
          })
          .catch((error) => logError("Failed to load project groups", error));
      };
      if (!subscribed) {
        subscribed = true;
        projectGroupsClient.onUpdate((groups) => {
          pushSeq += 1;
          applyGroups(groups);
        });
        // A remote view's link dropping can lose pushes on the way back: the
        // list is fetched again rather than trusted.
        onHostResync(pull);
      }
      if (!loaded) pull();
    },

    openDialog: (dialog) => set({ dialog }),
    closeDialog: () =>
      set((state) => ({
        dialog:
          state.dialog && "returnTo" in state.dialog && state.dialog.returnTo === "manage"
            ? {
                kind: "manage",
                focusGroupId: "groupId" in state.dialog ? state.dialog.groupId : undefined,
                focusIndex: "returnIndex" in state.dialog ? state.dialog.returnIndex : undefined,
              }
            : null,
      })),

    createGroup: async (name, projectId) => {
      const group = await projectGroupsClient.create(name);
      // The host's push carries the list too, but applying the answer here
      // means the new header is on screen the moment the dialog closes.
      if (!get().groups.some((g) => g.id === group.id)) applyGroups([...get().groups, group]);
      if (projectId) {
        await withRetry("Couldn't move project", () =>
          projectGroupsClient.setMembership(projectId, group.id)
        );
      }
      return group;
    },

    renameGroup: async (groupId, name) => {
      await reply(projectGroupsClient.rename(groupId, name));
    },

    deleteGroup: (groupId) =>
      withRetry("Couldn't delete group", async () => {
        await reply(projectGroupsClient.delete(groupId));
      }),

    moveGroup: (groupId, delta, among = "shown") =>
      // The order is worked out inside each attempt, from the list as it is
      // then: a retry after another window added a group must send the new
      // whole order, not repeat the one the host already refused.
      withRetry("Couldn't move group", async () => {
        const groups = get().groups;
        const from = groups.findIndex((g) => g.id === groupId);
        const to = neighbourIndex(groups, from, delta, among);
        if (from === -1 || to === -1) return;
        // A swap, not a splice: the hidden groups in between stay where they
        // are, so each one comes back in the slot it was hidden from.
        const ids = groups.map((g) => g.id);
        [ids[from], ids[to]] = [ids[to]!, ids[from]!];
        await reply(projectGroupsClient.reorder(ids));
      }),

    setGroupSortMode: (groupId, sortMode) =>
      withRetry("Couldn't change sort order", async () => {
        await reply(projectGroupsClient.setSortMode(groupId, sortMode));
      }),

    setGroupHidden: (groupId, hidden) =>
      withRetry(hidden ? "Couldn't hide group" : "Couldn't show group", async () => {
        // Applied before the host answers, in the same tick as the click or
        // keypress: the band (or its Hidden groups row) is on screen for the
        // switcher's cursor to land on at once, rather than a beat later, when
        // a second Enter would already have gone to whatever sat there.
        applyGroups(get().groups.map((g) => (g.id === groupId ? { ...g, hidden } : g)));
        try {
          await reply(projectGroupsClient.setHidden(groupId, hidden));
        } catch (error) {
          // The host's list is the truth again: refused (a project arrived
          // first) or never reached.
          await reply(projectGroupsClient.list()).catch(() => {});
          throw error;
        }
      }),

    setProjectGroup: (projectId, groupId) =>
      withRetry("Couldn't move project", () =>
        projectGroupsClient.setMembership(projectId, groupId)
      ),

    setProjectArchived: (projectId, archived) =>
      withRetry(archived ? "Couldn't archive project" : "Couldn't unarchive project", () =>
        projectGroupsClient.setArchived(projectId, archived)
      ),
  };
});
