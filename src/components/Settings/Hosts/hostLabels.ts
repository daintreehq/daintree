import { formatRelativeTime } from "@/lib/formatRelativeTime";
import type {
  HandshakeMismatch,
  HostArch,
  HostConnection,
  HostConnectionBlocker,
  HostConnectionState,
  HostDescriptor,
  HostPlatform,
} from "@shared/types/remoteHosts";
import type {
  HostInstallInfo,
  HostInstallPlan,
  HostProbeResult,
  HostRestartImpact,
  StagedHostUpdate,
} from "@shared/types/ipc/remoteHosts";
import { pluralize } from "@/lib/pluralize";
import type { CloudSshTrust } from "@shared/types/cloudHosts";

import { sshRefusalAdvice } from "@shared/utils/sshRefusal";

export { sshRefusalAdvice };
export type { SshRefusalAdvice } from "@shared/utils/sshRefusal";

export function platformLabel(platform: HostPlatform | null, arch: HostArch | null): string {
  if (!platform) return "Platform not seen yet";
  const os = platform === "darwin" ? "macOS" : "Linux";
  if (!arch) return os;
  const cpu = platform === "darwin" && arch === "arm64" ? "Apple silicon" : arch;
  return `${os} · ${cpu}`;
}

export function shortCommit(commit: string | null | undefined): string | null {
  return commit ? commit.slice(0, 7) : null;
}

/** What differs about a host's build, as the handshake reported it: "different build (0.43.0)". */
export function describeBuildMismatch(mismatch: HandshakeMismatch): string {
  switch (mismatch.kind) {
    case "protocol":
      return `different link protocol (${mismatch.remote})`;
    case "version":
      return `different build (${mismatch.remote})`;
    case "commit":
      return `different build (${shortCommit(mismatch.remote)})`;
  }
}

/** How a host's build compares with this machine's, for its Build row: "Differs from this machine (0.43.0)". */
export function describeBuildDifference(mismatch: HandshakeMismatch): string {
  switch (mismatch.kind) {
    case "protocol":
      return `Uses link protocol ${mismatch.remote}; this machine uses ${mismatch.local}`;
    case "version":
      return `Differs from this machine (${mismatch.local})`;
    case "commit":
      return `Differs from this machine (${shortCommit(mismatch.local)})`;
  }
}

export function buildLabel(descriptor: HostDescriptor): string {
  const seen = descriptor.lastHandshake;
  if (!seen) return "Build not seen yet";
  return `Daintree ${seen.version} (${shortCommit(seen.commit)})`;
}

export function installLabel(install: HostInstallInfo | null): string {
  if (!install) return "Daintree isn't installed";
  const version = install.version ? `Daintree ${install.version}` : "Daintree (version unknown)";
  const commit = shortCommit(install.commit);
  return commit ? `${version} (${commit})` : version;
}

export function stagedUpdateLabel(staged: StagedHostUpdate): string {
  return staged.installsOnQuit && !staged.ready
    ? `Daintree ${staged.version}, still being prepared`
    : `Daintree ${staged.version}`;
}

/** What stopped the retries, as the label's lead; null for an ssh refusal, said by its detail. */
function parkedLead(blocker: HostConnectionBlocker | undefined): string | null {
  if (blocker?.kind === "wsl-distro-missing") return `WSL couldn't find ${blocker.distro}`;
  if (blocker?.kind === "unusable") return withoutStop(blocker.message) || null;
  if (blocker?.kind === "host-disconnected") return "Disconnected by the host";
  return null;
}

function withoutStop(text: string): string {
  return text.trim().replace(/\.$/, "");
}

function formatSeen(at: number | null, now: number): string {
  if (at === null) return "never seen";
  return `last seen ${formatRelativeTime(at, now)}`;
}

/** What the link last reported: observations only, never a guessed cause. */
export function connectionLabel(state: HostConnectionState, now: number = Date.now()): string {
  switch (state.status) {
    case "local":
      return "This machine";
    case "disconnected":
      return "Not connected";
    case "connecting":
      if (state.restarting) return "Restarting…";
      return state.attempt > 1 ? `Connecting… (attempt ${state.attempt})` : "Connecting…";
    case "connected": {
      if (state.quietSince !== undefined) {
        return `Connected · no reply since ${new Date(state.quietSince).toLocaleTimeString()}`;
      }
      // A build that differs but connected is the Build row's to say, not the link's.
      return state.rttMs === null ? "Connected" : `Connected · ${Math.round(state.rttMs)} ms`;
    }
    case "unreachable": {
      if (state.restarting) return "Restarting…";
      // The host menus' word for the same state.
      if (state.hostModeOff) return `Not listening · ${formatSeen(state.lastSeenAt, now)}`;
      // What was seen, when there is something: the transport's words for why it couldn't reach it.
      const lead = parkedLead(state.blocker);
      return [
        lead ?? "Unreachable",
        formatSeen(state.lastSeenAt, now),
        ...(state.stoppedRetrying ? ["not retrying until you connect"] : []),
        // A transport that said the same thing twice (cloud hosts do) is said
        // once, and the host's own disconnect word is the lead already.
        ...(state.detail &&
        withoutStop(state.detail) !== lead &&
        state.blocker?.kind !== "host-disconnected"
          ? [state.detail]
          : []),
      ].join(" · ");
    }
    case "version-mismatch":
      // Exact builds are the Build row's; here, what it means for connecting.
      return "Can't connect · needs a compatible build";
    case "driven-elsewhere":
      // In the window banner's words.
      return `${state.driver.isHostLocal ? "Its own screen" : state.driver.clientName} has control`;
  }
}

export function deliveryLabel(plan: HostInstallPlan, host = "the host"): string {
  const what =
    plan.packaging === "app-bundle"
      ? "the macOS app"
      : plan.packaging === "deb"
        ? "the .deb package"
        : "the AppImage";
  switch (plan.delivery) {
    case "push-bundle":
      return `Copies ${what} from this machine to ${host}`;
    case "host-fetch":
      return `${capitalize(host)} downloads ${what} from the ${plan.channel} release feed; if it can't reach the feed, this machine downloads it and copies it over`;
    case "client-download-push":
      return `Downloads ${what} here and copies it to ${host}`;
    default:
      return "";
  }
}

function capitalize(text: string): string {
  // Only the generic phrase: a machine's own name keeps its case.
  return text === "the host" ? "The host" : text;
}

/** An installer progress message naming the machine, where main can only say "the host". */
export function namedProgressMessage(message: string, host: string): string {
  return message.replace(/\b[Tt]he host\b/g, host);
}

/**
 * What a check found, as the one thing to act on first. A newer host comes
 * before anything it downloaded: restarting it into its own update would only
 * move it further ahead.
 */
export type CheckVerdict =
  | "unreachable"
  | "not-installed"
  | "newer"
  | "staged-preparing"
  | "staged-ready"
  | "update"
  | "host-mode-off"
  | "host-mode-temporary"
  | "up-to-date";

export function checkVerdict(probe: HostProbeResult): CheckVerdict {
  if (!probe.reachable) return "unreachable";
  if (!probe.install) return "not-installed";
  if (probe.hostBuild?.order === "newer") return "newer";
  // Quitting installs it, so Daintree can restart the host into it from here.
  const staged =
    probe.hostModeListening && probe.stagedUpdate?.installsOnQuit ? probe.stagedUpdate : null;
  if (staged && probe.matchesClient !== true) {
    return staged.ready ? "staged-ready" : "staged-preparing";
  }
  if (probe.matchesClient !== true) return "update";
  if (!probe.hostModeListening) return "host-mode-off";
  if (!hostModeSwitchedOn(probe)) return "host-mode-temporary";
  return "up-to-date";
}

/**
 * What to do about an install failure whose cause the installer's words name
 * outright; null when they don't, and the words stand on their own.
 */
export function installFailureLead(message: string, host: string): string | null {
  if (/No space left on device/i.test(message)) {
    return `${host} ran out of disk space. Free some there, then retry.`;
  }
  return null;
}

/** "Daintree 0.48.0", or what the probe could read of it. */
function hostVersion(probe: HostProbeResult): string {
  const version = probe.hostBuild?.version ?? probe.install?.version;
  return version ? `Daintree ${version}` : "a build that couldn't be read";
}

/**
 * The verdict in words: a headline naming the machine and one sentence on
 * what it means. `local` is this machine's version, when it has been read.
 */
export function verdictCopy(
  verdict: CheckVerdict,
  probe: HostProbeResult,
  host: string,
  local: string | null,
  /** This machine is already updating to catch up: no instruction to start it. */
  updatingHere = false
): { title: string; detail: string } {
  const here = local ? `this machine runs ${local}` : null;
  const staged = probe.stagedUpdate?.version ?? "";
  switch (verdict) {
    case "unreachable":
      return { title: `Couldn't reach ${host}`, detail: "" };
    case "not-installed":
      return {
        title: `Daintree isn't installed on ${host}`,
        detail: `Install ${local ? `Daintree ${local}, ` : ""}this machine's exact build${local ? "," : ""} there to use it as a host.`,
      };
    case "newer":
      return {
        title: `${host} is ahead of this machine`,
        detail: `It runs ${hostVersion(probe)}${here ? `; ${here}` : ""}.${updatingHere ? "" : " Update this machine to match it."}`,
      };
    case "staged-preparing":
      return {
        title: `${host} is still preparing an update`,
        detail: `It downloaded Daintree ${staged}, which isn't ready to install yet. Check again in a minute.`,
      };
    case "staged-ready":
      return {
        title: `${host} has downloaded Daintree ${staged}`,
        detail: `It runs ${hostVersion(probe)} and installs the download when Daintree restarts there.`,
      };
    case "update":
      if (probe.hostBuild?.order === "older") {
        return {
          title: `${host} is behind this machine`,
          detail: `It runs ${hostVersion(probe)}${here ? `; ${here}` : ""}. Updating installs this machine's exact build there.`,
        };
      }
      return {
        title: `${host} runs a different build`,
        detail: `It runs ${installLabel(probe.install)}${here ? `; ${here}` : ""}. Updating installs this machine's exact build there.`,
      };
    case "host-mode-off":
      return {
        title: `Host mode is off on ${host}`,
        detail: `It runs ${hostVersion(probe)}, the same build as this machine. Turn on Host mode so this machine can connect.`,
      };
    case "host-mode-temporary":
      return {
        title: `Host mode on ${host} stops when Daintree quits there`,
        detail: probe.startsOnConnect
          ? `It runs the same build as this machine. Switch Host mode on for good so connecting from Daintree starts it again.`
          : `It runs the same build as this machine. Switch Host mode on for good so it starts at login.`,
      };
    case "up-to-date":
      return {
        title: `${host} is up to date`,
        detail: `It runs ${hostVersion(probe)}, the same build as this machine.`,
      };
  }
}

/** The SSH target forms the host list accepts (main's `isValidSshTarget`): no ports, no IPv6 literals. */
export const SSH_TARGET_HINT =
  "Enter user@host, a host name or IPv4 address, or an ~/.ssh/config alias";

/** A readable default name for a machine from what the user typed or discovery found. */
export function defaultHostName(sshTarget: string): string {
  const host = sshTarget.slice(sshTarget.lastIndexOf("@") + 1);
  // An address is only a name whole: "192" names nothing.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith("[")) return host;
  return host.split(".")[0] || host;
}

/**
 * `user@studio.local` for `user@studio` when ssh couldn't resolve that bare
 * name itself: on a LAN a machine usually answers only by its Bonjour name.
 * Null when the name already has a domain, or ssh failed on some other name
 * (an ~/.ssh/config alias's HostName, a jump host), where `.local` would
 * bypass that configuration.
 */
export function localNameSuggestion(sshTarget: string, sshError: string | null): string | null {
  const unresolved = /Could not resolve hostname ([^\s:]+)/i.exec(sshError ?? "")?.[1];
  if (!unresolved) return null;
  const at = sshTarget.lastIndexOf("@");
  const host = sshTarget.slice(at + 1);
  if (!host || host.includes(".") || host.includes(":") || host.startsWith("[")) return null;
  if (unresolved.toLowerCase() !== host.toLowerCase()) return null;
  return `${sshTarget.slice(0, at + 1)}${host}.local`;
}

/** A target as one shell word: the host list accepts `[` and `]`, which a shell reads as a glob. */
export function shellWord(target: string): string {
  return /^[\w@.%+-]+$/.test(target) ? target : `'${target.replace(/'/g, "'\\''")}'`;
}

/**
 * A link that stopped because ssh reached the login and was refused: it waits
 * for a person, and a Sign in can pass ssh's own prompts (a passphrase, a
 * code) to them.
 */
export function isLoginRefused(connection: HostConnectionState): boolean {
  return (
    connection.status === "unreachable" &&
    connection.stoppedRetrying === true &&
    sshRefusalAdvice(connection.detail) === "login-refused"
  );
}

/**
 * How a host started on connect is kept running, and what that doesn't
 * cover: said wherever setup or the host's details describe it.
 */
export const STARTS_ON_CONNECT_COVERAGE =
  "It keeps running after you disconnect, but doesn't come back by itself after the machine reboots, stops or is rebuilt. Connecting from Daintree starts it again.";

/**
 * Host mode is on for good there: listening, saved as on and set to start at
 * login, as the host's own Daintree recorded it and the probe saw it. Where
 * nothing can start it at login, recorded as started on connect instead.
 */
export function hostModeSwitchedOn(probe: HostProbeResult | null): boolean {
  const state = probe?.hostModeState;
  if (probe?.startsOnConnect === true) {
    return (
      probe.hostModeListening && !!state && state.enabled && state.startMethod === "on-connect"
    );
  }
  return (
    probe?.hostModeListening === true &&
    !!state &&
    state.enabled &&
    state.startAtLogin &&
    state.startAtLoginInstalled === true &&
    probe.advice.startAtLoginInstalled === true
  );
}

/**
 * What restarting a host ends, a line per item, in the host's own counts.
 * Agent states are what was observed, never a claim that the rest is idle.
 */
export function restartImpactLines(impact: HostRestartImpact): string[] {
  const detail = impact.detail;
  if (detail) {
    const lines = detail.projects.map((project) => {
      // "2 agents working, 1 waiting": the noun once, on the first count.
      const agents = [
        project.working > 0 ? `${pluralize(project.working, "agent")} working` : null,
        project.waiting > 0
          ? project.working > 0
            ? `${project.waiting} waiting`
            : `${pluralize(project.waiting, "agent")} waiting`
          : null,
      ].filter((part) => part !== null);
      const name = project.projectName ?? "Outside any project";
      return [`${name}: ${pluralize(project.terminals, "terminal")}`, ...agents].join(", ");
    });
    if (!detail.complete) lines.push("Possibly more terminals: the host couldn't list them all");
    if (detail.operations > 0) {
      lines.push(`${pluralize(detail.operations, "operation")} still running`);
    }
    if (detail.otherShells.length > 0) {
      lines.push(`Sessions from ${detail.otherShells.join(", ")}`);
    }
    return lines;
  }
  const agents = impact.agents;
  if (!agents) return ["Every terminal there: the host couldn't say what is running"];
  const waiting =
    agents.waiting === null
      ? "whether any agents are waiting can't be seen"
      : pluralize(agents.waiting, "agent") + " waiting";
  return [
    `${pluralize(agents.working, "agent")} working, ${waiting}`,
    "Every other terminal there too: plain shells and dev servers aren't reported by this host",
  ];
}

/** Terminals the restart ends, when the host counted them; null when it couldn't. */
export function restartTerminalCount(impact: HostRestartImpact): number | null {
  if (!impact.detail) return null;
  return impact.detail.projects.reduce((sum, project) => sum + project.terminals, 0);
}

/**
 * The confirm button for an update that restarts the host, naming what it
 * ends. With no terminals counted it names the operations and Sessions that
 * held it up instead, never "0 terminals".
 */
export function restartConfirmLabel(
  impact: HostRestartImpact,
  verb: "Update" | "Downgrade" = "Update"
): string {
  const detail = impact.detail;
  const terminals = restartTerminalCount(impact);
  if (!detail || terminals === null) return `${verb} and end terminals`;
  if (terminals > 0) return `${verb} and end ${pluralize(terminals, "terminal")}`;
  if (!detail.complete) return `${verb} and end terminals`;
  const ends = [
    detail.operations > 0 ? pluralize(detail.operations, "operation") : null,
    detail.otherShells.length > 0 ? pluralize(detail.otherShells.length, "session") : null,
  ].filter((part) => part !== null);
  return ends.length > 0 ? `${verb} and end ${ends.join(" and ")}` : `${verb} now`;
}

/** Whether waiting for idle can be watched: the host reports both working and waiting agents. */
export function canWaitForIdle(impact: HostRestartImpact): boolean {
  return impact.detail !== null || (impact.agents !== null && impact.agents.waiting !== null);
}

/**
 * What removing a host from this device does to it. A remote machine runs on;
 * a WSL distro is only kept running by this app, so its terminals and agents
 * end once WSL stops it; and Daintree on a machine where it was started on
 * connect is stopped, since nothing else ever would.
 */
export function removeHostOutcome(
  connection: HostConnection | undefined,
  hostName: string,
  startsOnConnect = false
): {
  label: string;
  sentence: string;
} {
  if (startsOnConnect && connection?.kind !== "wsl") {
    return {
      label: `Daintree on ${hostName} stops, with its terminals and agents`,
      sentence: `Daintree on ${hostName} is stopped if it can be reached there, ending its terminals and agents. Its projects and the Daintree install stay there.`,
    };
  }
  if (connection?.kind === "wsl") {
    return {
      label: `Terminals and agents in ${hostName} end once WSL stops it`,
      sentence: `Its projects stay in the distribution, but Daintree stops keeping ${hostName} running, so WSL stops it, with its terminals and agents, once nothing else on this PC uses it.`,
    };
  }
  return {
    label: `Projects and Daintree on ${hostName} keep running`,
    sentence: `Projects and Daintree on ${hostName} keep running.`,
  };
}

/**
 * Where this computer's trust in a host's SSH server comes from, for the
 * host-key section: only what this computer itself checks, never a guess at
 * the person's own SSH configuration.
 */
export function sshKeyTrustText(subject: {
  connectionKind: "ssh" | "wsl" | "cloud";
  providerName: string | null;
  sshTrust: CloudSshTrust | null;
  pinnedFingerprint: string | null;
}): string {
  if (subject.connectionKind === "wsl") {
    return "This computer reaches the distribution through WSL, not SSH, so no host key is checked";
  }
  if (subject.connectionKind === "ssh") {
    return "Your own SSH configuration decides which host key this computer accepts. Compare these with it";
  }
  const provider = subject.providerName ?? "the provider";
  const pin = subject.pinnedFingerprint;
  switch (subject.sshTrust) {
    case "provider-tunnel":
      return `${provider}'s tunnel vouches for the machine, so no host key is pinned and nothing else on this computer flags a new one`;
    case "pinned-from-api":
      return pin !== null
        ? `This computer pins ${pin}, the key ${provider}'s API reports for the machine`
        : `This computer pins the key ${provider}'s API reports, once it reports one`;
    case "api-or-confirm":
      return pin !== null
        ? `This computer pins ${pin}. A different key waits for you to trust it`
        : `The first key is trusted when ${provider}'s API reports the one the machine presents, or when you confirm it`;
    case "confirm-on-first-connect":
      return pin !== null
        ? `This computer pins ${pin}. A different key waits for you to trust it`
        : "No host key is pinned yet: you confirm the machine's key the first time it connects";
    case null:
      return "How this computer trusts the machine's key isn't known while its provider is unavailable";
  }
}
