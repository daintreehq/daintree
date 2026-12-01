import type { ProjectGroup } from "@shared/types/project";

/**
 * A user-made group's band in the project switcher. Namespaced so a group can
 * never collide with a built-in band key in the shared collapse map, whatever
 * id it was minted with.
 */
export type ProjectGroupBandKey = `group:${string}`;

export function groupBandKey(groupId: string): ProjectGroupBandKey {
  return `group:${groupId}`;
}

export function isGroupBandKey(key: string): key is ProjectGroupBandKey {
  return key.startsWith("group:");
}

export function groupIdOfBandKey(key: ProjectGroupBandKey): string {
  return key.slice("group:".length);
}

/**
 * Groups in render order. Position is the primary key; creation time and id
 * break ties so two writers racing to the same slot can never make the order
 * flip between renders.
 */
export function sortProjectGroups(groups: readonly ProjectGroup[]): ProjectGroup[] {
  return [...groups].sort(
    (a, b) => a.position - b.position || a.createdAt - b.createdAt || a.id.localeCompare(b.id)
  );
}

/** Which groups a move steps among: those the switcher shows, or every one. */
export type GroupMoveScope = "shown" | "all";

/**
 * The index of the group a move up (-1) or down (+1) swaps with, or -1 when
 * there is none: the nearest group the switcher shows, or for `"all"` the
 * nearest group at all.
 */
export function neighbourIndex(
  groups: readonly ProjectGroup[],
  from: number,
  delta: -1 | 1,
  among: GroupMoveScope = "shown"
): number {
  if (from === -1) return -1;
  for (let i = from + delta; i >= 0 && i < groups.length; i += delta) {
    if (among === "all" || !groups[i]!.hidden) return i;
  }
  return -1;
}
