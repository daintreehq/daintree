import { eq, isNotNull } from "drizzle-orm";
import { isProjectListSortMode, type ProjectGroup } from "../../shared/types/project.js";
import { getSharedDb } from "./persistence/db.js";
import { appState as appStateTable, projects as projectsTable } from "./persistence/schema.js";
import { logError } from "../utils/logger.js";

/**
 * User-made project groups, stored as one JSON document in `app_state`.
 *
 * A handful of named rows that only ever change by explicit user action, read
 * whole every time and written whole every time — so a document, not a table:
 * no migration to add a field, and a write is atomic by construction. The
 * membership side lives on the project row (`projects.group_id`), where the
 * project's own reads already are.
 */
const APP_STATE_KEY = "projectGroups";

const DOCUMENT_VERSION = 1;

export type ProjectGroupsWriter = Pick<ReturnType<typeof getSharedDb>, "insert">;

interface ProjectGroupsDocument {
  version: number;
  groups: ProjectGroup[];
}

function isProjectGroup(value: unknown): value is ProjectGroup {
  if (typeof value !== "object" || value === null) return false;
  const group = value as Record<string, unknown>;
  return (
    typeof group.id === "string" &&
    group.id.length > 0 &&
    typeof group.name === "string" &&
    group.name.length > 0 &&
    typeof group.position === "number" &&
    Number.isFinite(group.position) &&
    isProjectListSortMode(group.sortMode) &&
    typeof group.createdAt === "number"
  );
}

/**
 * Stored as `hidden: true` or not at all, so a document written before the
 * flag existed and one where nothing is hidden read the same, and a malformed
 * flag shows the group rather than dropping it.
 */
function normalizeHidden(group: ProjectGroup): ProjectGroup {
  if (group.hidden === true || !("hidden" in group)) return group;
  const { hidden: _hidden, ...rest } = group;
  return rest;
}

/**
 * A hidden group that holds a project reads as shown. Filing a project into a
 * group writes the project row and then clears the flag, as two commits; a
 * crash or a failed write between them, or an older version filing into a
 * group it didn't know was hidden, would otherwise leave a project in a group
 * the switcher neither draws nor offers to show. Checked only while something
 * is hidden, so the common read costs nothing extra.
 */
function showGroupsWithMembers(groups: ProjectGroup[]): ProjectGroup[] {
  if (!groups.some((group) => group.hidden)) return groups;
  const filed = new Set(
    getSharedDb()
      .selectDistinct({ groupId: projectsTable.groupId })
      .from(projectsTable)
      .where(isNotNull(projectsTable.groupId))
      .all()
      .map((row) => row.groupId)
  );
  return groups.map((group) =>
    group.hidden && filed.has(group.id) ? normalizeHidden({ ...group, hidden: false }) : group
  );
}

/** Position, then creation time, then id — total, so two equal slots never flip. */
function sortGroups(groups: ProjectGroup[]): ProjectGroup[] {
  return [...groups].sort(
    (a, b) => a.position - b.position || a.createdAt - b.createdAt || a.id.localeCompare(b.id)
  );
}

/** Rewrites positions to 0..n-1 in the given order, so they never drift apart. */
function renumber(groups: ProjectGroup[]): ProjectGroup[] {
  return groups.map((group, position) =>
    group.position === position ? group : { ...group, position }
  );
}

/**
 * Every valid group, in render order. Shared by {@link ProjectGroupStore} and
 * the project registry, which checks a creation dialog's group against it at
 * the moment a new row is written, so both read one definition of a group.
 */
export function readProjectGroups(): ProjectGroup[] {
  return showGroupsWithMembers(readStoredGroups());
}

/** The document as stored, before {@link showGroupsWithMembers}. */
function readStoredGroups(): ProjectGroup[] {
  const row = getSharedDb()
    .select()
    .from(appStateTable)
    .where(eq(appStateTable.key, APP_STATE_KEY))
    .get();
  if (!row) return [];
  try {
    const parsed = JSON.parse(row.value) as Partial<ProjectGroupsDocument>;
    if (!Array.isArray(parsed.groups)) return [];
    // A malformed entry is dropped rather than failing the whole list: one
    // bad row must not take every other group's header with it. A repeated
    // id keeps its first entry, or no reorder could ever name each group
    // once, and a rename would rename both.
    const seen = new Set<string>();
    const valid = parsed.groups
      .filter(isProjectGroup)
      .filter((group) => {
        if (seen.has(group.id)) return false;
        seen.add(group.id);
        return true;
      })
      .map(normalizeHidden);
    return renumber(sortGroups(valid));
  } catch (error) {
    logError("Failed to read project groups", error);
    return [];
  }
}

/** Writes through `writer` so a caller inside a transaction can pass its own. */
export function writeProjectGroups(
  groups: ProjectGroup[],
  writer: ProjectGroupsWriter = getSharedDb()
): ProjectGroup[] {
  const ordered = renumber(sortGroups(groups.map(normalizeHidden)));
  const value = JSON.stringify({
    version: DOCUMENT_VERSION,
    groups: ordered,
  } satisfies ProjectGroupsDocument);
  writer
    .insert(appStateTable)
    .values({ key: APP_STATE_KEY, value })
    .onConflictDoUpdate({ target: appStateTable.key, set: { value } })
    .run();
  return ordered;
}

type ProjectGroupsListener = (groups: ProjectGroup[]) => void;
const listeners = new Set<ProjectGroupsListener>();

/**
 * Follows group changes made outside the project-groups IPC — today only a
 * hidden group revealed by a project being filed into it — so the handler that
 * owns the broadcast can tell every window.
 */
export function onProjectGroupsChanged(listener: ProjectGroupsListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Shows a hidden group again because a project was just filed into it, and
 * tells every listener so each window draws its band again. Called right after
 * the project row is written. A group that is already shown, or gone, is left
 * alone and nobody is told.
 *
 * Never throws: the project write it follows has committed, and failing the
 * caller would report a move or a creation that happened as one that didn't.
 * A failed write here is healed by the next read, which shows a hidden group
 * that holds a project.
 */
export function revealProjectGroup(groupId: string): void {
  let saved: ProjectGroup[];
  try {
    const stored = readStoredGroups();
    if (!stored.find((g) => g.id === groupId)?.hidden) return;
    // Written healed, so another group a missed reveal left hidden with a
    // project in it is written down as shown too, rather than sent back to
    // every window as hidden.
    saved = writeProjectGroups(
      showGroupsWithMembers(stored).map((g) => (g.id === groupId ? { ...g, hidden: false } : g))
    );
  } catch (error) {
    logError("Failed to show project group", error);
    return;
  }
  for (const listener of listeners) {
    try {
      listener(saved);
    } catch (error) {
      logError("Project groups listener failed", error);
    }
  }
}
