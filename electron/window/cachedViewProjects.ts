import {
  getRegisteredProjectViews,
  isCachedViewWebContents,
  onCachedViewMarksChanged,
  onRendererScopeChanged,
} from "./webContentsRegistry.js";

/**
 * Projects with at least one local view, every one of which is cached
 * (#18365). The host skips their plain terminals' output while no window shows
 * them; its own window map learns of a switch only after the view is
 * reactivated, so this set is what keeps a returning view fed in between. A
 * project with no view at all is left out, as the frozen set leaves it out.
 */
export function getCachedViewProjectIds(): string[] {
  const cached = new Set<string>();
  const active = new Set<string>();
  for (const { webContents, projectId } of getRegisteredProjectViews()) {
    (isCachedViewWebContents(webContents.id) ? cached : active).add(projectId);
  }
  return [...cached].filter((projectId) => !active.has(projectId)).sort();
}

/**
 * Keep `publish` told of {@link getCachedViewProjectIds}: now, then whenever a
 * view is cached or reactivated or the set of project views changes, and only
 * when the set itself moved. Returns the stop.
 */
export function startCachedViewProjectsPublisher(
  publish: (projectIds: string[]) => void
): () => void {
  // The host starts with an empty set, so an empty one needs no message.
  let published = "[]";
  const sync = (): void => {
    const projectIds = getCachedViewProjectIds();
    const serialized = JSON.stringify(projectIds);
    if (serialized === published) return;
    published = serialized;
    publish(projectIds);
  };
  const stopMarks = onCachedViewMarksChanged(sync);
  const stopScope = onRendererScopeChanged(sync);
  sync();
  return () => {
    stopMarks();
    stopScope();
  };
}
