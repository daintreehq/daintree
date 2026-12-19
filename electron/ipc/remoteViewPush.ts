import { getEndpointRegistry } from "./endpointRegistry.js";

/**
 * Pushes `channel` to every remote view with the arguments its own project
 * gets, leaving out the views of `skipProjects`, which a project-scoped send has
 * already reached. A remote view is bound to one project (or none) whether or
 * not this machine has a local view of it.
 *
 * Each view is addressed on its own, as every project-scoped remote push is: a
 * link session's shared frame carries no endpoint, so the Shell would hand it
 * to whichever views it holds on arrival, one of another project included.
 */
export function sendToRemoteViewsByProject(
  channel: string,
  argsFor: (projectId: string | null) => unknown[],
  skipProjects: ReadonlySet<string>
): void {
  const registry = getEndpointRegistry();
  if (!registry.hasRemote()) return;
  const argsByProject = new Map<string | null, unknown[]>();
  for (const endpoint of registry.getRemote()) {
    if (endpoint.kind !== "remote-view" || endpoint.isClosed()) continue;
    const { projectId } = endpoint;
    if (projectId !== null && skipProjects.has(projectId)) continue;
    let args = argsByProject.get(projectId);
    if (!args) {
      args = argsFor(projectId);
      argsByProject.set(projectId, args);
    }
    try {
      endpoint.send({ type: "event", channel, args });
    } catch {
      // A closing link must not break delivery to the remaining endpoints.
    }
  }
}
