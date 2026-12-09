/**
 * Whether cached views of a project no window shows get no copies of its plain
 * terminals' output (#18365). They repaint from the host snapshot on reveal
 * instead. `DAINTREE_CACHED_VIEW_PLAIN_DELIVERY=1` in the app's environment
 * restores the budgeted delivery that only a frozen audience skipped, with no
 * rebuild, until measurements settle whether the skip stays.
 */
export function readSkipPlainCachedViewCopies(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.DAINTREE_CACHED_VIEW_PLAIN_DELIVERY !== "1";
}

/**
 * Whether those cached views get none of its agent terminals' output either
 * (#18369): the host answers an agent's queries and observes its state and
 * titles, so its cached xterm has nothing left to do while unshown.
 * `DAINTREE_CACHED_VIEW_AGENT_DELIVERY=1` restores the agents' budgeted
 * delivery alone. The plain rollback restores both, since the agents' skip
 * leans on the same cached-set routing and exit handling.
 */
export function readSkipAgentCachedViewCopies(env: NodeJS.ProcessEnv = process.env): boolean {
  return readSkipPlainCachedViewCopies(env) && env.DAINTREE_CACHED_VIEW_AGENT_DELIVERY !== "1";
}

/**
 * No window shows the project, so only its cached views could take its output.
 * An empty map is startup, before any project is routed: nothing is cached yet.
 * A window keeps its project through a failed port, so this reads the window
 * map, never the connected ports.
 */
export function isProjectShownNowhere(
  projectId: string,
  windowProjectMap: ReadonlyMap<number, string | null>
): boolean {
  if (windowProjectMap.size === 0) return false;
  for (const shown of windowProjectMap.values()) {
    if (shown === projectId) return false;
  }
  return true;
}
