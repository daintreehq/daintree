import type { HostForgeObservation } from "@shared/types/remoteHosts";
import {
  BUILTIN_GITHUB_PROVIDER_ID,
  normalizeProviderId,
} from "@shared/utils/forgeProviderIds";

/**
 * A host's forge connections as the host itself reports them. Each host signs
 * in for itself, so every line names the host it describes. These are the
 * host's observations: a saved credential whose account the provider hasn't
 * reported is said to be saved, never assumed signed in.
 *
 * GitHub is the exception: a host's GitHub requests are made by the computer
 * driving its project, with that computer's credential (#18513). A credential
 * saved on the host is used only while no computer drives the project.
 */

/** One provider, as a full sentence naming the host. */
export function describeHostForge(
  forge: HostForgeObservation,
  hostName: string,
): string {
  if (normalizeProviderId(forge.providerId) === BUILTIN_GITHUB_PROVIDER_ID) {
    if (!forge.hasCredential) return "Uses the GitHub account on this computer";
    const own = forge.account
      ? `${hostName}'s own sign-in as ${forge.account}`
      : `${hostName}'s own saved credential`;
    return `Uses the GitHub account on this computer, and ${own} when no computer is connected`;
  }
  if (!forge.hasCredential)
    return `${forge.name} isn't connected on ${hostName}`;
  if (forge.account) return `Signed in as ${forge.account} on ${hostName}`;
  return `A credential is saved on ${hostName}, and it hasn't reported an account`;
}
