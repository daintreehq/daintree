import { resolveMcpDriveTarget } from "./driveTarget.js";

/**
 * Where a call one of another machine's assistants relayed here (#13493)
 * stands on changing a project, for the Shell whose link session it came in
 * on. A null link session is this host's own assistant running with no view
 * (#13511): no view is its own, so only a vacant project is one it may change.
 *
 * - `own-view`: that Shell's own view drives the project, so the change goes
 *   through that view.
 * - `vacant`: nobody drives it, so the host runs the change itself as that
 *   Shell, without taking the lease.
 * - `elsewhere`: someone else's view holds the lease, or Host-mode routing is
 *   off, so nothing on this machine acts for another one. `hostWindow`: the
 *   holder is one of this machine's own windows (#18355).
 * - `unavailable`: a holder exists but can't be reached right now. Retriable,
 *   and never acted around.
 *
 * Read as a call is admitted and again right before each change it makes, so
 * a view that takes the lease in between stops it. Each read is for a change:
 * a vacant answer tells the lease the host is about to make it.
 *
 * A `local` call is one of this machine's own assistants reaching another of
 * its projects (#14024): every view of this machine's is its own, so it
 * changes a project anyone here drives, or every project while Host-mode
 * routing is off, and never one another machine drives.
 */
export type RelayWriteStanding =
  | { kind: "own-view" }
  | { kind: "vacant" }
  | { kind: "elsewhere"; holderName: string | null; hostWindow: boolean }
  | { kind: "unavailable" };

export function relayWriteStanding(
  projectId: string,
  linkSessionId: string | null,
  local = false
): RelayWriteStanding {
  return standingOf(projectId, linkSessionId, local, true);
}

/**
 * The same standing for another machine's Shell, read without telling the
 * lease a change is coming: for revisiting work admitted earlier once a
 * project's drive target moves (#18256), rather than for a change about to be made.
 */
export function relayWriteStandingNow(
  projectId: string,
  linkSessionId: string
): RelayWriteStanding {
  return standingOf(projectId, linkSessionId, false, false);
}

/**
 * Where a remote view's own assistant, which runs on this host for that view
 * (#18395), stands on a change main makes itself: its own only while that
 * very view drives the project. Another view of the same Shell may hold it,
 * but the assistant's calls go to its own view, which then only watches. A
 * vacant answer tells the lease the change is that Shell's.
 */
export function remoteViewWriteStanding(
  projectId: string,
  view: { handle: number; linkSessionId: string | null }
): RelayWriteStanding {
  const target = resolveMcpDriveTarget(projectId, { linkSessionId: view.linkSessionId });
  if (target === null) return { kind: "elsewhere", holderName: null, hostWindow: false };
  if (target.state === "vacant") return { kind: "vacant" };
  if (target.state === "unavailable") return { kind: "unavailable" };
  if (target.endpoint.kind === "remote-view" && target.endpoint.handle === view.handle) {
    return { kind: "own-view" };
  }
  return {
    kind: "elsewhere",
    holderName: target.holderName ?? null,
    hostWindow: target.endpoint.kind === "local-view",
  };
}

function standingOf(
  projectId: string,
  linkSessionId: string | null,
  local: boolean,
  forChange: boolean
): RelayWriteStanding {
  const target = resolveMcpDriveTarget(
    projectId,
    forChange ? { linkSessionId: local ? null : linkSessionId } : undefined
  );
  if (target === null) {
    return local
      ? { kind: "own-view" }
      : { kind: "elsewhere", holderName: null, hostWindow: false };
  }
  if (target.state === "vacant") return { kind: "vacant" };
  if (target.state === "unavailable") return { kind: "unavailable" };
  const hostWindow = target.endpoint.kind === "local-view";
  if (local) {
    return hostWindow
      ? { kind: "own-view" }
      : { kind: "elsewhere", holderName: target.holderName ?? null, hostWindow };
  }
  if (linkSessionId !== null && target.endpoint.linkSessionId === linkSessionId) {
    return { kind: "own-view" };
  }
  return { kind: "elsewhere", holderName: target.holderName ?? null, hostWindow };
}
