import type {
  HostArch,
  HostConnection,
  HostConnectionState,
  HostDescriptor,
  HostDiscoverySource,
  HostHandshakeInfo,
  HostId,
  HostListEntry,
  HostPlatform,
  HostPreviousEnd,
  OperationId,
  OperationOutcome,
  OperationProgress,
  PendingHostPlacement,
} from "../remoteHosts.js";
import type { HostProjectDriver } from "../hostControl.js";
import type { ProjectFocusOnActivateIntent } from "./project.js";
import type { HostWakeSetup } from "../hostWake.js";
import type { AppErrorCode } from "../appError.js";

export interface AddHostPayload {
  name: string;
  connection: HostConnection;
  /** Added for this worktree's resource environment, and removed along with it. */
  ownerWorktreeId?: string;
  /** A worktree waiting on the new host, written with the host so no restart can split them. */
  pendingPlacement?: PendingHostPlacement;
  /** Setup's check saw a machine where Daintree starts on connect (see {@link HostProbeResult.startsOnConnect}). */
  startsOnConnect?: boolean;
}

export interface UpdateHostPayload {
  hostId: HostId;
  name?: string;
  connection?: HostConnection;
  notificationsEnabled?: boolean;
  assistantControlEnabled?: boolean;
  forwardSshAgent?: boolean;
  /** The host's wake setup (#16170); null removes it. */
  wake?: HostWakeSetup | null;
  /**
   * A worktree to open here once setup finishes; null removes it. One that
   * carries a failure is recorded only on the placement it names (the same
   * `requestedAt`): a cancelled or replaced one is left as it is.
   */
  pendingPlacement?: PendingHostPlacement | null;
}

/** What Settings shows beside a host's agent forwarding switch (#17432). */
export interface HostAgentForwardingCheck {
  /** Whether the agent this computer's ssh uses for the host is running. */
  localAgent: boolean;
  /**
   * The `IdentityAgent` the host's ssh config sets for github.com, which takes
   * the place of the forwarded agent there; null when it sets none. Absent
   * while the host isn't connected, or when its build can't say.
   */
  hostIdentityAgent?: string | null;
}

export interface WindowHostInfo {
  hostId: HostId;
  /** Null for the local host. */
  descriptor: HostDescriptor | null;
  connection: HostConnectionState;
  /** The platform commands and paths are built for: the host's, not this client's. */
  hostPlatform: HostPlatform | "win32";
  hostHomeDir: string | null;
  hostTmpDir: string | null;
}

export interface SwitchWindowHostPayload {
  hostId: HostId;
  /** Cmd/Ctrl-click: open the host in a new window instead of switching this one. */
  newWindow: boolean;
  /** Project to open on the target host once attached. */
  projectId?: string;
  /**
   * What to focus in that project once it is showing, wherever it ends up:
   * this window, a new one, or the window that already had it. Ignored
   * without a `projectId`.
   */
  focusIntent?: ProjectFocusOnActivateIntent;
  /**
   * A person's Reconnect from the switch screen: the switch's dial also asks
   * a host that disconnected this machine to let it back in.
   */
  reconnect?: boolean;
}

/**
 * Where a host switch left the window. `switched`: the window shows `projectId`
 * on `hostId` (the one asked for, or the last one this machine had open there).
 * `window-opened`: a new window is on the host, showing its project list.
 * `choose-project`: the host reported no project to return to, so nothing
 * moved; the caller shows that host's project list for the window to pick from.
 * `superseded`: a newer switch for the same window was asked for while this
 * one waited, so this one moved nothing.
 */
export type SwitchWindowHostResult =
  | { outcome: "switched"; hostId: HostId; projectId: string }
  | { outcome: "window-opened"; hostId: HostId }
  | { outcome: "choose-project"; hostId: HostId }
  | { outcome: "superseded"; hostId: HostId }
  /** Another window already had the project: it came forward, and the asking window stayed as it was. */
  | { outcome: "focused-elsewhere"; hostId: HostId; projectId: string; targetWindowId: number };

/**
 * A window's switch to a host that hasn't landed yet. Ends when the window
 * moves, the switch fails, or it is cancelled or overtaken by a newer navigation.
 */
export interface PendingHostSwitch {
  /** This request, as `cancelPendingSwitch` names it. */
  switchId: string;
  hostId: HostId;
  /** The host as this machine's list names it. */
  hostName: string;
  /** Known once the host has described the project; null before, or when returning to its last one. */
  projectName: string | null;
  /**
   * `connecting` while the link comes up, `starting` while Daintree is being
   * started on the host, `opening` once the host is answering, `failed` once
   * it gave up: the window stays on the switch's screen, saying why, until
   * the person retries or cancels.
   */
  phase: "connecting" | "starting" | "opening" | "failed";
  /** What the switch asked for, so a Retry from its screen asks for the same thing. */
  request?: { projectId?: string; focusIntent?: ProjectFocusOnActivateIntent };
  /**
   * Set with `phase: "failed"`: the error as the host or link reported it, and
   * the phase the switch had reached when it stopped (`connecting` when it
   * stopped before saying any).
   */
  failure?: {
    code: AppErrorCode;
    message: string;
    phase?: Exclude<PendingHostSwitch["phase"], "failed">;
    /**
     * A person's reconnect is the way back: the host disconnected this
     * machine, or a reconnect asked for didn't get through.
     */
    reconnect?: true;
  };
  /**
   * Past the point of no return: the window is moving and can no longer be
   * cancelled, but its new view isn't showing yet. Typing stays held until
   * the pending switch clears, so nothing lands in the view being left.
   */
  committed?: true;
}

export interface CancelPendingSwitchPayload {
  switchId: string;
}

/** A project as the host that has it lists it. Its id means something only on that host. */
export interface HostProjectSummary {
  id: string;
  name: string;
  path: string;
  emoji?: string;
  /**
   * Whether a tool only a frontend can run would reach one there now, as that
   * host reads it (#14122). Absent when the host didn't say.
   */
  frontendAttached?: boolean;
  /** Who has control of it, as the host read it for the Shell asking (#18355). Absent when the host didn't say. */
  driver?: HostProjectDriver;
}

export interface ListHostProjectsPayload {
  hostId: HostId;
}

/** One SSH host public key as the host read it from its `.pub` file. */
export interface HostSshKey {
  /** The key's algorithm as its public file names it: `ssh-ed25519`, `ecdsa-sha2-nistp256`, `ssh-rsa`. */
  type: string;
  /** `SHA256:…`, as `ssh-keygen -E sha256 -lf` prints it. */
  fingerprint: string;
  /** `type base64`, as the public file holds it. */
  publicKey: string;
}

/** A configured host key whose public file gave no key, and why. */
export interface HostSshKeyGap {
  publicKeyPath: string;
  reason:
    | "missing"
    | "permission-denied"
    | "not-a-public-file"
    | "invalid"
    | "relative-path"
    | "unreadable";
}

/** One sshd listener, as this reading found it. */
export interface HostSshListenerReading {
  /** Stable across restarts on the host; null when it can't be told apart, so it is never compared. */
  listenerId: string | null;
  /** `-f` as given, or null for the daemon's built-in default. */
  configFile: string | null;
  listenAddresses: string[];
  /** Every configured key was read, and nothing else is missing. */
  complete: boolean;
  /** Why the listener's reading is incomplete, beyond its own key files. */
  gaps: string[];
  keys: HostSshKey[];
  keyGaps: HostSshKeyGap[];
}

/** A listener's last complete reading, kept by this device. */
export interface HostSshListenerBaseline {
  listenerId: string;
  configFile: string | null;
  listenAddresses: string[];
  /** Sorted by fingerprint: order is never a change. */
  keys: HostSshKey[];
  /** When this device last read exactly these keys. */
  readAt: number;
  /** The last time a complete reading differed from the one before it; null when none has. */
  change: { previous: HostSshKey[]; changedAt: number } | null;
}

/** What asking the host for its SSH host keys came to just now. */
export type HostSshReadOutcome =
  | {
      status: "reading";
      complete: boolean;
      truncated: boolean;
      listeners: HostSshListenerReading[];
    }
  | { status: "no-sshd-visible" }
  | { status: "discovery-failed" }
  | { status: "timed-out" }
  | { status: "unsupported-platform"; platform: string }
  /** The host's Daintree is from before it could read them. */
  | { status: "host-outdated" }
  /** Not connected: nothing was asked, and only what this device kept is shown. */
  | { status: "not-connected" }
  | { status: "failed"; message: string };

/**
 * A host's SSH host keys: what it said now, and the last complete reading this
 * device keeps per listener. Reading never changes any pin.
 */
export interface HostSshHostKeys {
  outcome: HostSshReadOutcome;
  baselines: HostSshListenerBaseline[];
}

/** This machine's answer about one host plugin reaching its clipboard. */
export interface HostPluginClipboardGrant {
  /** The plugin's instance id on that host. */
  pluginId: string;
  read?: "allow" | "deny";
  write?: "allow" | "deny";
}

export interface ResetClipboardGrantsPayload {
  hostId: HostId;
  /** One plugin's answers; omitted, every plugin's on that host. */
  pluginId?: string;
}

/** A host plugin this machine was asked about running the view code of. */
export interface PluginViewConsentEntry {
  pluginId: string;
  /** "allowed": a yes kept here; "refused": a "Don't run" this run. */
  state: "allowed" | "refused";
}

export interface PreparePluginViewPayload {
  /** The `plugin://…/__dth-<host>/…` URL the view is about to import. */
  url: string;
}

/** Forget this machine's yes to a host plugin's view code; it is asked again. */
export interface ResetPluginViewConsentPayload {
  hostId: HostId;
  /** One plugin; omitted, every plugin on that host. */
  pluginId?: string;
}

/** A NetBird peer's connection as `netbird status` reports it; `idle` is a lazy connection, often reachable. */
export type NetbirdPeerStatus = "connected" | "connecting" | "idle" | "disconnected";

/** A machine discovery saw. Reachability only; whether Daintree runs there is learned by connecting. */
export interface DiscoveredHost {
  name: string;
  connection: HostConnection;
  source: HostDiscoverySource;
  platform: HostPlatform | null;
  online: boolean;
  /** NetBird's own word for the peer's connection; absent for other sources or a status it didn't recognise. */
  netbirdStatus?: NetbirdPeerStatus;
  /** True when this account on this machine is already in the host list. */
  alreadyAdded: boolean;
  /** The machine is in the host list under another account (or ssh's default one). */
  knownMachine?: boolean;
  /** A WSL distro's own facts, as `wsl.exe --list --verbose` printed them. */
  wsl?: {
    /** 1 or 2; null when the list didn't say. Only WSL 2 can run a Host. */
    version: number | null;
    /** The distro `wsl.exe` runs when none is named. */
    isDefault: boolean;
  };
}

export interface HostInstallInfo {
  path: string;
  version: string | null;
  commit: string | null;
  packaging: "app-bundle" | "deb" | "appimage" | "unknown";
}

export interface HostProbeResult {
  connection: HostConnection;
  reachable: boolean;
  /** ssh's own error text when unreachable. */
  sshError: string | null;
  platform: HostPlatform | null;
  arch: HostArch | null;
  install: HostInstallInfo | null;
  hostModeListening: boolean;
  /** Commands the user runs themselves (sudo, linger, pmset). Daintree never runs sudo. */
  suggestedCommands: Array<{ label: string; command: string }>;
  /** A Daintree process is running there, in Host mode or not. */
  appRunning: boolean;
  /** AppImages found in ~/Applications on a Linux host. */
  appImages: string[];
  /**
   * curl or wget is there, so the host tries fetching its own build first. It
   * says nothing about internet access: when that fetch fails, this machine
   * downloads the build and copies it over.
   */
  canDownload: boolean;
  /** The installed build is this client's version and commit; null when that can't be read. */
  matchesClient: boolean | null;
  /**
   * The host's build and where it stands against this client's: the build a
   * listening host runs, else the installed one; null when neither can be read.
   */
  hostBuild: { version: string; commit: string | null; order: HostBuildOrder } | null;
  /**
   * An update the host's own updater downloaded and holds until Daintree
   * there restarts. Only from the live listener's own record; null otherwise.
   */
  stagedUpdate: StagedHostUpdate | null;
  advice: HostAdvice;
  /** What Daintree on the host last wrote about its Host mode setting; null when it wrote nothing. */
  hostModeState: HostModeObservation | null;
  /**
   * Linux over SSH or a cloud route, where PID 1 was seen not to be systemd:
   * no user service can keep Host mode running, so Daintree there runs in the
   * background once started and a connection from here starts it again.
   * Absent or false everywhere else, including a WSL distro.
   */
  startsOnConnect?: boolean;
}

/** Where a host's build stands against this machine's, by release order. */
export type HostBuildOrder = "same" | "older" | "newer" | "unordered";

/** An update a Daintree downloaded for itself and installs when it next restarts. */
export interface StagedHostUpdate {
  version: string;
  /**
   * Quitting installs it: a Mac app or an AppImage. A deb or rpm only installs
   * from Restart to update there, which asks for an administrator password.
   */
  installsOnQuit: boolean;
  /**
   * Ready to install on quit. A Mac hands the download to macOS's own updater
   * after it lands, and quitting before that finishes installs nothing.
   */
  ready: boolean;
}

/**
 * Host mode as the host's own Daintree last recorded it (`host-mode.json`
 * beside its socket): the saved setting, start at login, and its keychain
 * check. Written by the host process; read over SSH, so it needs no link.
 */
export interface HostModeObservation {
  /** The Daintree process that wrote it; 0 once it has quit. */
  pid: number;
  /**
   * The host quit on purpose (the person quit it, or turned Host mode off):
   * a Shell must not start it again. The next launch there rewrites it.
   * Absent in files written before it existed, and while the host runs.
   */
  stopped?: true;
  /**
   * The build that process runs, which is what a link handshake compares.
   * It can differ from the installed app (a build run from elsewhere, or an
   * update not yet restarted into). Absent in files written before it existed.
   */
  build?: { version: string; commit: string };
  /**
   * The process had a window open when it wrote this: someone uses it at its
   * own screen. Absent in files written before it existed.
   */
  windows?: boolean;
  /** What the process's updater has downloaded; absent with nothing staged, or in older files. */
  stagedUpdate?: StagedHostUpdate;
  enabled: boolean;
  /**
   * How the host is kept running when nothing starts it at login: "on-connect"
   * where its machine has no init system to run a service under, so it runs
   * until stopped and a Shell connecting starts it again. Absent where start
   * at login applies, and in files written before it existed.
   */
  startMethod?: "on-connect";
  startAtLogin: boolean;
  /** The Daintree-owned login item or unit was on disk when the host last looked; null when unread. */
  startAtLoginInstalled: boolean | null;
  /** Why start at login couldn't be installed, in the host's words. */
  startAtLoginError: string | null;
  keychain: {
    state: "ok" | "warning" | "unavailable" | "unknown";
    detail: string;
    /** The host ran its keychain check; false while it hasn't yet. */
    checked: boolean;
    /** When the check last finished (Unix ms); kept across restarts. Absent in files written before it existed. */
    checkedAt?: number;
  };
}

/** What starting Host mode on a host from setup ended with. */
export interface StartHostModeResult {
  probe: HostProbeResult;
  /**
   * Linux: `loginctl enable-linger` was asked for and refused, in its own
   * words. Without lingering the Host mode service stops when the last login
   * session there ends.
   */
  lingerRefused: string | null;
}

/** What the probe saw that bears on running a host unattended. Observations only. */
export interface HostAdvice {
  /** macOS: pmset's `sleep` value. Linux: the state of sleep.target. */
  sleepObserved: string | null;
  /** True when the observed value means the machine does not sleep when idle. */
  sleepDisabled: boolean | null;
  /** Linux: whether a keyring daemon was running for this user. Null on macOS. */
  keyring: "running" | "not-running" | null;
  /** Linux: whether lingering is on, so user services run without a login. */
  linger: boolean | null;
  /** Linux: whether the Daintree-owned systemd user unit is there. */
  hostModeUnit: boolean | null;
  /**
   * The Daintree-owned start-at-login item is in place: the LaunchAgent on
   * macOS, the systemd user unit (file present and enabled) on Linux.
   */
  startAtLoginInstalled: boolean | null;
  /**
   * Linux: FUSE is usable for an AppImage (`/dev/fuse` and a setuid
   * fusermount3 or fusermount; the static runtime needs no libfuse2).
   * Without it an AppImage host runs extracted. Null on macOS.
   */
  fuse: boolean | null;
  /**
   * Linux: whether systemd is the init system (PID 1), which Host mode's user
   * service needs. A WSL distro runs without it unless its /etc/wsl.conf
   * turns it on. Null on macOS, or when it wasn't seen.
   */
  systemd?: boolean | null;
}

export type LinuxPackagePreference = "deb" | "appimage";

/**
 * How the build reaches the host: this client's own bundle copied over (same
 * platform and arch), the host downloading its artifact from the release
 * feed, or this client downloading that artifact and copying it over.
 */
export type InstallDelivery = "push-bundle" | "host-fetch" | "client-download-push";

export interface HostInstallPlan {
  /**
   * `host-newer`: the host runs a later release than this client, so this
   * client's build would be a downgrade; it installs only when asked for one.
   */
  kind: "up-to-date" | "install" | "unsupported" | "host-newer";
  delivery: InstallDelivery | null;
  packaging: "app-bundle" | "deb" | "appimage" | null;
  /** Installing puts this client's older build over the host's newer one, as asked. */
  downgrade: boolean;
  /** The exact build the host gets: always this client's. */
  version: string;
  commit: string;
  /** This client's release channel, which the host follows. */
  channel: "stable" | "nightly";
  artifactName: string | null;
  artifactUrl: string | null;
  /** Installing restarts Daintree on the host, which ends its terminals. */
  restartsHost: boolean;
  /** A deb needs sudo, so the last step is a command the user runs. */
  userCommandNeeded: boolean;
  /** Why nothing can be installed, when kind is "unsupported" or "host-newer". */
  reason: string | null;
}

/** Which machine a setup call (probe, install, Host mode) is about. */
export interface HostSetupTarget {
  connection: HostConnection;
}

/**
 * A person's Sign in to an ssh host that refused a batch login: the one ssh
 * that may prompt, with each of its prompts relayed to the view that asked.
 */
export interface StartSshSignInPayload {
  /** Chosen by the view, so the prompts that arrive before the answer can be matched to it. */
  attemptId: string;
  connection: HostConnection;
}

/**
 * How a sign-in ended. `signed-in` means ssh is logged in to the host (a
 * master is up for every later call to ride), not that Daintree answers
 * there. `failed` carries ssh's own words, one line, when it said any.
 */
export type SshSignInResult =
  | { status: "signed-in" }
  | { status: "cancelled" }
  | { status: "failed"; detail: string | null };

export interface AnswerSshSignInPayload {
  attemptId: string;
  promptId: string;
  /** What the person typed, handed to ssh once and kept nowhere. */
  answer: string;
}

export interface CancelSshSignInPayload {
  attemptId: string;
}

/** `secret`: ssh wants text back (a passphrase, a password, a code). `notice`: nothing to type (touch a security key). */
export type SshSignInPromptKind = "secret" | "notice";

/** Sent only to the view that started the sign-in; never carries an answer. */
export type SshSignInEvent =
  | {
      type: "prompt";
      attemptId: string;
      promptId: string;
      kind: SshSignInPromptKind;
      /** ssh's prompt as it wrote it, made safe to show. */
      text: string;
    }
  | { type: "prompt-closed"; attemptId: string; promptId: string };

export interface PlanInstallPayload {
  connection: HostConnection;
  linuxPackage?: LinuxPackagePreference;
  /** Plan this client's build even over a newer one on the host. */
  allowDowngrade?: boolean;
}

export interface InstallHostPayload {
  opId: OperationId;
  connection: HostConnection;
  /** Set when the host is already in the list, so its link can be checked afterwards. */
  hostId?: HostId;
  linuxPackage?: LinuxPackagePreference;
  /**
   * When the update restarts the host: stop and say what it would end
   * (default), go ahead because the user confirmed that, or stage now and
   * restart once no agent is working or waiting.
   */
  whileWorking?: "refuse" | "proceed" | "wait-for-idle";
  /**
   * What the user confirmed ending, as last reported. Checked again right
   * before the restart: anything that appeared since stops the update.
   */
  confirmed?: HostRestartImpact;
  /** The user chose to put this client's older build over the host's newer one. */
  allowDowngrade?: boolean;
  /**
   * Install the update the host already downloaded, by restarting Daintree
   * there, instead of this client's build. The version is the one the user
   * was shown: a host now holding another stops it.
   */
  applyStaged?: { version: string };
}

/** One project's terminals that a restart of the host ends. */
export interface HostRestartProject {
  /** Null for terminals outside any project. */
  projectName: string | null;
  terminals: number;
  /** Agents observed working or waiting among them: observations, not a promise they're idle. */
  working: number;
  waiting: number;
}

/** What restarting a host would end. */
export interface HostRestartImpact {
  /**
   * What the host itself reported; null when it couldn't (a host from before
   * it could say, or one that didn't answer).
   */
  detail: {
    projects: HostRestartProject[];
    /** False when some terminals couldn't be listed: there may be more. */
    complete: boolean;
    /** Long operations still running there (clones, worktree changes). */
    operations: number;
    /** Other Shells attached to the host, by machine name. */
    otherShells: string[];
    /** Ids behind the counts, so a re-check can tell what is new. */
    terminalIds: string[];
    shellIds: string[];
  } | null;
  /**
   * Agent counts the host last reported, for when there's no detail; null
   * when unknown. `waiting` is null from a host on another build, whose
   * refusal says only how many are working.
   */
  agents: { working: number; waiting: number | null } | null;
}

export type InstallHostResult =
  | { status: "installed"; probe: HostProbeResult; reconnected: boolean | null }
  | { status: "up-to-date"; probe: HostProbeResult }
  /** Nothing was changed: the host runs a later release than this client. */
  | { status: "host-newer"; probe: HostProbeResult }
  /**
   * The host restarted into the update it had downloaded. It may now run a
   * different build from this client's, which `reconnected` doesn't count against it.
   */
  | { status: "staged-applied"; probe: HostProbeResult; reconnected: boolean | null }
  /** Nothing was changed: restarting the host would end this, and needs the user's yes. */
  | { status: "needs-confirmation"; impact: HostRestartImpact }
  | {
      status: "needs-user-command";
      command: { label: string; command: string };
      probe: HostProbeResult;
    };

export type RemoteHostsEvent =
  | { type: "hosts-changed"; hosts: HostListEntry[] }
  | { type: "connection-changed"; hostId: HostId; connection: HostConnectionState }
  | { type: "local-handshake"; handshake: HostHandshakeInfo }
  /**
   * Sent to one remote view: the host dropped events on their way to it (the
   * link fell behind, or it was away), or the link came back on a fresh
   * session that knows nothing of the old one, so what it shows may be stale.
   * Refetch state rather than trusting what has been applied.
   * `host-restarted` is a fresh session from a host whose process restarted,
   * so the terminals it no longer has ended with it.
   */
  | {
      type: "resync-required";
      hostId: HostId;
      reason: "overflow" | "reattached" | "reconnected" | "host-restarted";
      /**
       * With `host-restarted`: how the host's previous process ended, when
       * the host recorded an unclean end. Absent for a planned restart.
       */
      previousEnd?: HostPreviousEnd;
    }
  /**
   * Sent to a window's view when a switch to a host found no project to show
   * (a new window opened onto it, or a click on a banner about one of its
   * agents): it has that host's project list to offer, taken with
   * `takeProjectOffer`.
   */
  | { type: "project-offer" }
  /**
   * Sent to the views a window is showing: where its switch to a host is
   * while that host is on its way, and null once it lands, fails or is
   * cancelled. A window that is switching keeps showing what it shows until then.
   */
  | { type: "switch-pending"; pending: PendingHostSwitch | null }
  /** An install or update this client is running on a host. */
  | {
      type: "install-progress";
      opId: OperationId;
      connection: HostConnection;
      progress: OperationProgress;
    }
  | {
      type: "install-settled";
      opId: OperationId;
      connection: HostConnection;
      outcome: OperationOutcome;
    }
  /**
   * A host was removed from this device. Every view drops what it kept under
   * the host's id (history, layout, toggles): no later host is given that id.
   */
  | { type: "host-forgotten"; hostId: HostId }
  /** Cloud accounts or a cloud host's machine changed: the whole cloud picture, credential-free. */
  | { type: "cloud-changed"; snapshot: import("../cloudHosts.js").CloudHostsSnapshot };
