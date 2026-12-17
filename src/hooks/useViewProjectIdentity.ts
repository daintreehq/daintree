import { useProjectStore } from "@/store/projectStore";
import { selectViewProject } from "@/store/viewWorkspace";
import { getViewWorkspaceId } from "@/store/viewWorkspaceId";
import { DEFAULT_PROJECT_EMOJI } from "@shared/utils/projectEmoji";

export interface ViewProjectIdentity {
  name: string;
  emoji: string;
}

type ProjectState = Parameters<typeof selectViewProject>[1];

/**
 * The name main is called by on the surfaces that name it by its project
 * (#18533): this view's own project, never `currentProject`, which a second
 * window's switch repoints. Undefined until the project row is known, so a
 * caller falls back to main's folder. For a read at dispatch time, outside
 * render.
 */
export function getViewProjectName(
  state: ProjectState = useProjectStore.getState()
): string | undefined {
  return selectViewProject(getViewWorkspaceId(), state)?.name.trim() || undefined;
}

/**
 * {@link getViewProjectName} as a subscription, with the emoji the project
 * selector shows beside it, its default included. `enabled` lets a row that
 * may or may not be main call it unconditionally and subscribe to nothing
 * when it is not.
 */
export function useViewProjectIdentity(enabled = true): ViewProjectIdentity | undefined {
  const name = useProjectStore((state) => (enabled ? getViewProjectName(state) : undefined));
  const emoji = useProjectStore((state) =>
    enabled ? selectViewProject(getViewWorkspaceId(), state)?.emoji : undefined
  );
  if (!name) return undefined;
  return { name, emoji: emoji?.trim() || DEFAULT_PROJECT_EMOJI };
}

export function useViewProjectName(enabled = true): string | undefined {
  return useProjectStore((state) => (enabled ? getViewProjectName(state) : undefined));
}
