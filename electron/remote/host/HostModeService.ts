import { formatErrorMessage } from "../../../shared/utils/errorMessage.js";
import type {
  AttachedClientInfo,
  HostModeStatus,
  SetHostModePayload,
} from "../../../shared/types/ipc/hostMode.js";
import type {
  HostModeObservation,
  StagedHostUpdate,
} from "../../../shared/types/ipc/remoteHosts.js";
import type { AdvertiseState } from "./advertise.js";
import type { CommandResult, CommandRunner } from "./hostCommands.js";
import type { HostListener } from "./hostListener.js";
import {
  driversRow,
  isWslKernel,
  keychainRow,
  sleepRow,
  socketRow,
  startAtLoginRow,
} from "./hostModeRows.js";
import {
  classifyKeychainWithoutTrial,
  runKeychainPreflight,
  type KeychainCheck,
  type KeychainProbe,
} from "./keychainPreflight.js";
import type { StartAtLoginController, StartAtLoginObservation } from "./startAtLogin.js";
import { createLogger } from "../../utils/logger.js";

const logger = createLogger("main:HostModeService");

declare module "../runtime.js" {
  interface RemoteServices {
    hostMode: HostMode;
  }
}

/** What core code reaches through the registry: the service itself, or the stand-in that loads it. */
export type HostMode = Pick<HostModeService, keyof HostModeService>;

export interface HostModeSettings {
  enabled: boolean;
  startAtLogin: boolean;
  /** Say so on the local network (mDNS) while hosting. */
  advertise: boolean;
}

export interface HostModeAdvertiser {
  start(): void;
  stop(): void;
  getState(): AdvertiseState;
}

export interface HostModeServiceDeps {
  platform: NodeJS.Platform;
  /** Whether this Linux runs in WSL; read from the kernel when left out. */
  wsl?: boolean;
  readSettings(): HostModeSettings;
  writeSettings(next: HostModeSettings): void;
  /** Where the socket lives (or would), known before anything listens. */
  socketPath: string | null;
  startListener(signal: AbortSignal): Promise<HostListener>;
  /** Null where this platform has no start-at-login support. */
  startAtLogin: StartAtLoginController | null;
  /**
   * Linux with no init system (PID 1 isn't systemd): nothing can start the
   * host at login, so setup asks for none, and the record says a Shell's
   * connection starts it instead.
   */
  startsOnConnect?: boolean;
  /** Built by the service so advertise changes reach its status pushes. */
  createAdvertiser(onChange: () => void): HostModeAdvertiser;
  keychain: KeychainProbe;
  run: CommandRunner;
  broadcast(status: HostModeStatus): void;
  keychainTimeoutMs?: number;
  /** Coalesce bursts of session changes into one push. */
  pushDelayMs?: number;
  /**
   * Record the setting where setup on another machine can read it back over
   * SSH (see hostModeStatusFile.ts). Written only when it changes.
   */
  writeStatus?(observation: Omit<HostModeObservation, "pid">): Promise<void>;
  /**
   * What an earlier process recorded there. Only its keychain result is taken
   * back, so the row keeps saying when the check last ran instead of reverting
   * to "not checked" on every restart.
   */
  readStatus?(): Promise<HostModeObservation | null>;
  /**
   * What this process is doing that bears on restarting it from another
   * machine: whether a window is open, and the update its updater holds.
   * Recorded with the setting while the record is kept; `subscribe` says when
   * either may have changed.
   */
  runtime?: {
    read(): { windows: boolean; stagedUpdate: StagedHostUpdate | null };
    subscribe(onChange: () => void): () => void;
  };
}

function messageOf(error: unknown): string {
  return formatErrorMessage(error, "unknown error");
}

/**
 * "Allow this machine to be a host". On: the socket listens, the host is
 * advertised on the local network, and (only with the user's explicit
 * consent) start at login is installed. Off: the socket closes, every
 * attached Shell's session is dropped, the discovery file goes, and the
 * start-at-login unit is removed. Quitting the app stops listening but keeps
 * the setting and the unit, so the next login brings the host back; it
 * records that it quit, so a Shell doesn't start it again before then.
 */
export class HostModeService {
  private readonly advertiser: HostModeAdvertiser;
  private listener: HostListener | null = null;
  private offListener: (() => void) | null = null;
  private starting: Promise<void> | null = null;
  private abort: AbortController | null = null;
  private listenError: string | null = null;
  private installError: string | null = null;
  private keychainCheck: KeychainCheck | null = null;
  private keychainCheckedAt: number | null = null;
  private restored: Promise<void> = Promise.resolve();
  private preflight: Promise<void> | null = null;
  private observation: StartAtLoginObservation | null = null;
  private pmset: CommandResult | null = null;
  private readonly wsl: boolean;
  private observed: Promise<void> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private pushTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private recordedStatus: string | null = null;
  private statusWrite: Promise<void> = Promise.resolve();
  private recordTimer: ReturnType<typeof setTimeout> | null = null;
  /** A record has been written (or tried) this run, so it is kept current from here on. */
  private recording = false;
  private offRuntime: (() => void) | null = null;

  constructor(private readonly deps: HostModeServiceDeps) {
    this.advertiser = deps.createAdvertiser(() => this.pushSoon());
    this.wsl = deps.wsl ?? isWslKernel(deps.platform);
    if (deps.readStatus) {
      this.restored = deps
        .readStatus()
        .then((previous) => {
          const saved = previous?.keychain;
          // A check run since construction is newer than anything on disk.
          if (!saved?.checked || this.keychainCheck) return;
          this.keychainCheck = { state: saved.state, detail: saved.detail };
          this.keychainCheckedAt = saved.checkedAt ?? null;
        })
        .catch(() => {});
    }
    this.offRuntime = deps.runtime?.subscribe(() => this.recordSoon()) ?? null;
  }

  /** Listen for Shells; used at boot and by the switch. Concurrent calls share one start. */
  startListening(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.starting) return this.starting;
    if (this.listener?.isListening()) return Promise.resolve();
    const abort = new AbortController();
    this.abort = abort;
    this.listenError = null;
    const start = (async () => {
      try {
        const listener = await this.deps.startListener(abort.signal);
        if (abort.signal.aborted) {
          await listener.stop();
          return;
        }
        this.listener = listener;
        this.offListener = listener.onChange(() => this.pushSoon());
        if (this.deps.readSettings().advertise) this.advertiser.start();
      } catch (error) {
        if (abort.signal.aborted) return;
        this.listenError = messageOf(error);
        throw error;
      }
    })();
    this.starting = start;
    // Registered before any caller's await, so they see it settled.
    const settle = (): void => {
      if (this.starting === start) this.starting = null;
      this.push();
    };
    start.then(settle, settle);
    return start;
  }

  /** Close the socket and drop every session. Leaves the setting and start at login alone. */
  async stopListening(): Promise<void> {
    this.abort?.abort();
    this.abort = null;
    this.advertiser.stop();
    await this.starting?.catch(() => {});
    const listener = this.listener;
    this.listener = null;
    this.offListener?.();
    this.offListener = null;
    await listener?.stop();
    this.listenError = null;
    this.push();
  }

  /**
   * Rewrite a start-at-login item this build would write differently (a launch
   * flag or service setting changed since), so an update reaches it. Only an
   * item that launches this install: another install sharing the name keeps
   * its own. Called from a launch that item started.
   */
  refreshStartAtLogin(): Promise<void> {
    // Queued behind any switch in flight, so Host mode turned off meanwhile is never reinstalled.
    const run = this.queue.then(() => this.applyRefreshStartAtLogin());
    this.queue = run.catch(() => {});
    return run;
  }

  private async applyRefreshStartAtLogin(): Promise<void> {
    const settings = this.deps.readSettings();
    const startAtLogin = this.deps.startAtLogin;
    if (this.disposed || !startAtLogin || !settings.enabled || !settings.startAtLogin) return;
    const seen = await startAtLogin.observe().catch(() => null);
    if (this.disposed || !seen?.installed || seen.current || seen.ownLaunch !== true) return;
    try {
      await startAtLogin.install();
    } catch (error) {
      logger.warn("Refreshing start at login failed", { error: messageOf(error) });
      return;
    }
    await this.observe();
    this.push();
  }

  /** The machines attached right now, read without the observations `getStatus` makes. */
  getAttachedClients(): AttachedClientInfo[] {
    return this.listener?.isListening() === true ? this.listener.attachedClients() : [];
  }

  /**
   * Disconnect one attached machine, leaving hosting on for everyone else. Its
   * sessions ending reach the status push through the listener's own change.
   */
  disconnectClient(clientId: string): boolean {
    if (this.disposed || this.listener?.isListening() !== true) return false;
    return this.listener.disconnectClient(clientId);
  }

  getStatus(): Promise<HostModeStatus> {
    return this.observe().then(() => this.snapshot());
  }

  setEnabled(payload: SetHostModePayload): Promise<HostModeStatus> {
    const run = this.queue.then(() => this.applyEnabled(payload));
    this.queue = run.catch(() => {});
    return run;
  }

  /**
   * Setup on another machine asked for Host mode (`--enable-host-mode`): it is
   * switched on exactly as the Settings switch does it, with start at login
   * (the person confirmed both there), and the keychain is checked here.
   */
  async enableFromSetup(): Promise<HostModeStatus> {
    const status = await this.setEnabled({
      enabled: true,
      startAtLogin: this.deps.startsOnConnect !== true,
    });
    void this.runKeychainPreflight();
    return status;
  }

  /** Run the keychain or keyring check now, from this (GUI) session. */
  async runKeychainPreflight(): Promise<HostModeStatus> {
    this.preflight ??= runKeychainPreflight(
      this.deps.platform,
      this.deps.keychain,
      this.deps.keychainTimeoutMs
    )
      .then(
        (check) => {
          this.keychainCheck = check;
          this.keychainCheckedAt = Date.now();
        },
        (error: unknown) => {
          this.keychainCheck = { state: "unknown", detail: `Check failed: ${messageOf(error)}` };
          this.keychainCheckedAt = Date.now();
        }
      )
      .finally(() => {
        this.preflight = null;
        this.push();
      });
    await this.preflight;
    return this.snapshot();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.pushTimer) clearTimeout(this.pushTimer);
    this.pushTimer = null;
    if (this.recordTimer) clearTimeout(this.recordTimer);
    this.recordTimer = null;
    this.offRuntime?.();
    this.offRuntime = null;
    this.abort?.abort();
    this.abort = null;
    this.advertiser.stop();
    // A change in flight sees `disposed` at its next step and stops there.
    await this.queue;
    await this.starting?.catch(() => {});
    // Before the socket closes: a Shell that sees the drop and looks finds a
    // host that quit on purpose, and doesn't start it again.
    // A listener whose first record is still waiting on the restore counts as recorded too.
    if (this.recordedStatus !== null || this.listener !== null)
      await this.recordStatus({ stopped: true });
    const listener = this.listener;
    this.listener = null;
    this.offListener?.();
    this.offListener = null;
    await listener?.stop();
  }

  private async applyEnabled(payload: SetHostModePayload): Promise<HostModeStatus> {
    // Quitting: no change to the setting or the login unit after this point.
    if (this.disposed) return this.snapshot();
    const previous = this.deps.readSettings();
    if (!payload.enabled) {
      // The advertise choice can be made before hosting is ever turned on. Only
      // a change to it, with nothing listening, skips the turn-off: a retry of
      // a turn-off whose cleanup failed must run the cleanup again.
      const advertise = payload.advertise ?? previous.advertise;
      const advertiseOnly =
        payload.advertise !== undefined &&
        payload.advertise !== previous.advertise &&
        !previous.enabled &&
        this.listener?.isListening() !== true;
      if (advertiseOnly) {
        this.deps.writeSettings({ ...previous, advertise });
        this.push();
        return this.snapshot();
      }
      this.deps.writeSettings({ enabled: false, startAtLogin: false, advertise });
      // Recorded before the goodbye drain: a Shell that reconnects meanwhile
      // must read off, or it starts the host straight back up.
      await this.recordStatus();
      await this.stopListening();
      // A unit left behind would bring the host back at the next login, so
      // this one is reported rather than swallowed.
      await this.removeStartAtLogin({ strict: true });
      await this.observe();
      this.push();
      return this.snapshot();
    }

    // Start at login needs the user's explicit yes: an omitted value keeps
    // what they chose before, and never turns it on by itself.
    const startAtLogin = payload.startAtLogin ?? previous.startAtLogin;
    const advertise = payload.advertise ?? previous.advertise;
    this.deps.writeSettings({ enabled: true, startAtLogin, advertise });
    const wasListening = this.listener?.isListening() === true;
    try {
      await this.startListening();
    } catch (error) {
      this.deps.writeSettings(previous);
      throw error;
    }
    if (this.disposed) return this.snapshot();
    // Already listening: follow the advertise switch now; a fresh start just followed it.
    if (wasListening) {
      if (advertise) this.advertiser.start();
      else this.advertiser.stop();
    }

    this.installError = null;
    if (startAtLogin) {
      try {
        if (!this.deps.startAtLogin) {
          throw new Error(
            this.deps.startsOnConnect
              ? "it needs systemd, which this machine doesn't run"
              : "not supported on this platform"
          );
        }
        await this.deps.startAtLogin.install();
      } catch (error) {
        this.installError = messageOf(error);
        this.deps.writeSettings({ enabled: true, startAtLogin: false, advertise });
        // Don't leave a half-installed unit behind a setting that says off.
        await this.removeStartAtLogin();
      }
    } else {
      await this.removeStartAtLogin();
    }

    // The check can prompt; it runs from here, at the machine, never from a
    // remote session, and it reports back when done rather than holding this call.
    if (!previous.enabled) void this.runKeychainPreflight();
    await this.observe();
    this.push();
    return this.snapshot();
  }

  private async removeStartAtLogin(options: { strict?: boolean } = {}): Promise<void> {
    const controller = this.deps.startAtLogin;
    if (!controller) return;
    try {
      if (await controller.isInstalled()) await controller.remove();
    } catch (error) {
      if (options.strict) {
        throw new Error(
          `Start at login couldn't be removed from ${controller.path}: ${messageOf(error)}`,
          { cause: error }
        );
      }
      logger.warn("Removing start at login failed", { error: messageOf(error) });
    }
  }

  /** Re-read what the system says; the pushes in between reuse it. */
  private async observe(): Promise<void> {
    const [observation, pmset] = await Promise.all([
      this.deps.startAtLogin ? this.deps.startAtLogin.observe().catch(() => null) : null,
      this.deps.platform === "darwin"
        ? this.deps.run("pmset", ["-g"]).catch(() => null)
        : Promise.resolve(null),
    ]);
    await this.restored;
    this.observation = observation;
    this.pmset = pmset;
    this.observed ??= Promise.resolve();
  }

  private recordStatus(extra: { stopped?: true } = {}): Promise<void> {
    // Not before the earlier result is back: the file would lose it.
    return this.restored.then(() => this.writeRecordedStatus(extra));
  }

  private writeRecordedStatus(extra: { stopped?: true }): Promise<void> {
    const write = this.deps.writeStatus;
    if (!write) return Promise.resolve();
    this.recording = true;
    const settings = this.deps.readSettings();
    const keychain =
      this.keychainCheck ?? classifyKeychainWithoutTrial(this.deps.platform, this.deps.keychain);
    // A process that has quit holds no windows and installs nothing more.
    const runtime = extra.stopped ? null : (this.deps.runtime?.read() ?? null);
    const observation: Omit<HostModeObservation, "pid"> = {
      ...extra,
      ...(runtime ? { windows: runtime.windows } : {}),
      ...(runtime?.stagedUpdate ? { stagedUpdate: runtime.stagedUpdate } : {}),
      enabled: settings.enabled,
      ...(this.deps.startsOnConnect ? { startMethod: "on-connect" as const } : {}),
      startAtLogin: settings.startAtLogin,
      startAtLoginInstalled: this.observation?.installed ?? null,
      startAtLoginError: this.installError,
      keychain: {
        state: keychain.state,
        detail: keychain.detail,
        checked: this.keychainCheck !== null,
        ...(this.keychainCheckedAt !== null && { checkedAt: this.keychainCheckedAt }),
      },
    };
    const text = JSON.stringify(observation);
    if (text === this.recordedStatus) return this.statusWrite;
    this.recordedStatus = text;
    this.statusWrite = this.statusWrite
      .then(() => write(observation))
      .catch((error: unknown) => {
        // Written again on the next change.
        this.recordedStatus = null;
        logger.warn("Recording Host mode status failed", { error: messageOf(error) });
      });
    return this.statusWrite;
  }

  private snapshot(): HostModeStatus {
    const settings = this.deps.readSettings();
    const listening = this.listener?.isListening() === true;
    const attachedClients = this.getAttachedClients();
    const keychain =
      this.keychainCheck ?? classifyKeychainWithoutTrial(this.deps.platform, this.deps.keychain);
    return {
      supported: true,
      enabled: settings.enabled,
      startAtLogin: settings.startAtLogin,
      advertise: settings.advertise,
      socketPath: this.deps.socketPath,
      listening,
      attachedClients,
      rows: [
        socketRow({
          enabled: settings.enabled,
          listening,
          socketPath: this.deps.socketPath,
          listenError: this.listenError,
          advertise: this.advertiser.getState(),
        }),
        startAtLoginRow({
          consented: settings.startAtLogin,
          observation: this.observation,
          installError: this.installError,
          wsl: this.wsl,
          startsOnConnect: this.deps.startsOnConnect,
        }),
        keychainRow(keychain, this.keychainCheckedAt),
        sleepRow(this.deps.platform, this.pmset, this.wsl),
        driversRow(attachedClients),
      ],
    };
  }

  private push(): void {
    if (this.disposed) return;
    if (this.pushTimer) {
      clearTimeout(this.pushTimer);
      this.pushTimer = null;
    }
    // The first push waits for one read of the system, so no view is told
    // "couldn't be read" about something that was simply never asked.
    this.observed ??= this.observe();
    void this.observed.then(() => {
      if (this.disposed) return;
      try {
        this.deps.broadcast(this.snapshot());
      } catch (error) {
        logger.warn("Host mode status push failed", { error: messageOf(error) });
      }
      void this.recordStatus();
    });
  }

  private pushSoon(): void {
    if (this.disposed || this.pushTimer) return;
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null;
      this.push();
    }, this.deps.pushDelayMs ?? 100);
    this.pushTimer.unref?.();
  }

  /**
   * Record again after a window opened or closed or an update was staged.
   * Only once a record is kept this run: a machine that never hosted gets none.
   */
  private recordSoon(): void {
    if (this.disposed || this.recordTimer || !this.recording) return;
    this.recordTimer = setTimeout(() => {
      this.recordTimer = null;
      if (!this.disposed) void this.recordStatus();
    }, this.deps.pushDelayMs ?? 100);
    this.recordTimer.unref?.();
  }
}
