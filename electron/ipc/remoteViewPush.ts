import type { ClientEndpoint, EndpointGroup } from "./endpoint.js";
import { getEndpointRegistry } from "./endpointRegistry.js";

/**
 * Pushes `channel` to every remote view with the arguments its own project
 * gets, leaving out the views of `skipProjects`, which a project-scoped send has
 * already reached. A remote view is bound to one project (or none) whether or
 * not this machine has a local view of it.
 *
 * A link session whose every view gets the same arguments is sent one frame for
 * all of them, as `broadcastToRemoteEndpoints` does: a large snapshot
 * copied once per view could fill the session's queue and force a resync.
 */
export function sendToRemoteViewsByProject(
  channel: string,
  argsFor: (projectId: string | null) => unknown[],
  skipProjects: ReadonlySet<string>
): void {
  const registry = getEndpointRegistry();
  if (!registry.hasRemote()) return;
  const argsByProject = new Map<string | null, unknown[]>();
  const targets: Array<{ endpoint: ClientEndpoint; args: unknown[] | null }> = [];
  for (const endpoint of registry.getRemote()) {
    if (endpoint.kind !== "remote-view" || endpoint.isClosed()) continue;
    const { projectId } = endpoint;
    let args: unknown[] | null = null;
    if (projectId === null || !skipProjects.has(projectId)) {
      args = argsByProject.get(projectId) ?? null;
      if (!args) {
        args = argsFor(projectId);
        argsByProject.set(projectId, args);
      }
    }
    targets.push({ endpoint, args });
  }

  // A group can't leave any of its views out, so it takes one frame only when
  // every view in it gets the very same arguments.
  const groupArgs = new Map<EndpointGroup, unknown[] | null>();
  for (const { endpoint, args } of targets) {
    const { group } = endpoint;
    if (!group) continue;
    if (!groupArgs.has(group)) groupArgs.set(group, args);
    else if (groupArgs.get(group) !== args) groupArgs.set(group, null);
  }

  const sentGroups = new Set<EndpointGroup>();
  for (const { endpoint, args } of targets) {
    if (!args) continue;
    const { group } = endpoint;
    try {
      if (group && groupArgs.get(group) === args) {
        if (sentGroups.has(group)) continue;
        sentGroups.add(group);
        group.sendToAll({ type: "event", channel, args });
      } else {
        endpoint.send({ type: "event", channel, args });
      }
    } catch {
      // A closing link must not break delivery to the remaining endpoints.
    }
  }
}
