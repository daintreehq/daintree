import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { clipboard, shell } from "electron";
import type { AppState, BootResult, HydrateResult } from "../../../shared/types/ipc/app.js";
import type {
  ProjectFocusOnActivateIntent,
  ProjectSwitchPayload,
  ProjectSwitchResult,
  ProjectSwitchTrace,
} from "../../../shared/types/ipc/project.js";
import {
  resolveEffectiveEditor,
  type EditorConfig,
  type EditorGetConfigResult,
} from "../../../shared/types/editor.js";
import type { SystemOpenInEditorFallback } from "../../../shared/types/ipc/system.js";
import type { ScratchSwitchPayload } from "../../../shared/types/ipc/scratch.js";
import type { Scratch } from "../../../shared/types/scratch.js";
import {
  isValidWslDistroName,
  toHostScopedKey,
  wslDistroOf,
  type HostDescriptor,
  type HostId,
} from "../../../shared/types/remoteHosts.js";
import { openExternalUrl } from "../../utils/openExternal.js";
import { assertExtensionAllowed } from "../../utils/executablePathGuard.js";
import { CHANNELS } from "../../ipc/channels.js";
import type { HybridSplit } from "../../ipc/endpoint.js";
import type { IpcContext } from "../../ipc/types.js";
import { composeBootResult, readShellHydrateFields } from "../../ipc/handlers/app/state.js";
import { readHydrateTerminalConfig } from "../../services/AppHydrationService.js";
import { store } from "../../store.js";
import {
  APP_STATE_FIELD_OWNERSHIP,
  TERMINAL_CONFIG_FIELD_OWNERSHIP,
} from "../../storeOwnership.js";
import { AppError } from "../../utils/errorTypes.js";
import type { ProjectViewManager } from "../../window/ProjectViewManager.js";
import { hasLiveProjectView } from "../../window/projectOwnership.js";
import {
  getWindowForWebContents,
  resolveLiveWebContents,
} from "../../window/webContentsRegistry.js";
import { getWindowRegistry } from "../../window/windowRef.js";
import { isValidSshTarget } from "../client/sshTransport.js";
import { getRemoteService } from "../runtime.js";
import { mergeByOwnership, splitByOwnership } from "./fieldOwnership.js";
import { sshTargetOf } from "../client/connection.js";
import { expectAccountSignIn } from "../plugins/accountSignIn.js";
import { wslUncPath } from "../../../shared/utils/wslPath.js";
import {
  BUILTIN_GITHUB_PROVIDER_ID,
  normalizeProviderId,
} from "../../../shared/utils/forgeProviderIds.js";
import {
  pluginBrowseCatalog,
  pluginInstallFromCatalog,
  pluginPreviewFromCatalog,
} from "./pluginCatalogSplits.js";

type SplitCall = Parameters<HybridSplit>[0];

function hostDescriptor(hostId: HostId): HostDescriptor | null {
  const entry = getRemoteService("remoteHostsClient")
    ?.list()
    .find((candidate) => candidate.descriptor.id === hostId);
  return entry?.descriptor ?? null;
}

function hostLabel(hostId: HostId): string {
  return hostDescriptor(hostId)?.name ?? "the host";
}

/**
 * A hybrid call with no remote half yet. Refused with a typed error naming
 * the host rather than answered from this machine, where it would act on the
 * wrong filesystem.
 */
function refuse(userMessage: (host: string) => string): HybridSplit {
  return async ({ hostId }) => {
    throw new AppError({
      code: "UNSUPPORTED",
      message: `Not available in a window attached to host ${hostId}`,
      userMessage: userMessage(hostLabel(hostId)),
      context: { hostId },
    });
  };
}

const localOnly: HybridSplit = ({ local }) => local();
const remoteOnly: HybridSplit = ({ remote }) => remote();

/**
 * A plugin account sign-in from a remote window runs on the host, which asks
 * this Shell to open the browser here and catch the redirect on this
 * machine's loopback. That request is answered only while this call is in
 * flight, and its loopback comes down when the call settles however it ends:
 * signed in, cancelled, superseded or a dropped link.
 */
const pluginAccountConnect: HybridSplit = async ({ hostId, webContentsId, args, remote }) => {
  const [pluginId, connectionId] = args;
  if (
    typeof pluginId !== "string" ||
    (connectionId !== undefined && typeof connectionId !== "string")
  ) {
    // The host refuses it; nothing here is waited on.
    return remote();
  }
  const { signInId, release } = expectAccountSignIn(
    hostId,
    webContentsId,
    pluginId,
    connectionId ?? null
  );
  try {
    // The id rides along so the host's request names this click and no other.
    return await remote(undefined, [pluginId, connectionId, signInId]);
  } finally {
    release();
  }
};

/** The Shell half of a hydrate merged over the host's answer. */
function mergeHydrate(host: HydrateResult): HydrateResult {
  return {
    ...host,
    ...readShellHydrateFields({ consumeOneShots: true }),
    appState: mergeByOwnership<AppState>(
      store.get("appState"),
      host.appState,
      APP_STATE_FIELD_OWNERSHIP
    ),
    terminalConfig: mergeByOwnership<HydrateResult["terminalConfig"]>(
      readHydrateTerminalConfig(),
      host.terminalConfig,
      TERMINAL_CONFIG_FIELD_OWNERSHIP
    ),
  };
}

async function hostHydrate(remote: SplitCall["remote"]): Promise<HydrateResult> {
  return (await remote(CHANNELS.APP_HYDRATE, [])) as HydrateResult;
}

const appHydrate: HybridSplit = async ({ remote }) => mergeHydrate(await hostHydrate(remote));

// The host's own crash gate describes the host process, never this window's.
const appBoot: HybridSplit = async ({ remote }): Promise<BootResult> =>
  composeBootResult(mergeHydrate(await hostHydrate(remote)));

const appGetState: HybridSplit = async ({ local, remote }) => {
  const [device, host] = await Promise.all([local(), remote()]);
  return mergeByOwnership<AppState>(device, host, APP_STATE_FIELD_OWNERSHIP);
};

const appSetState: HybridSplit = async ({ args, local, remote }) => {
  const { device, host } = splitByOwnership(args[0], APP_STATE_FIELD_OWNERSHIP);
  await Promise.all([
    Object.keys(device).length > 0 ? local([device]) : undefined,
    Object.keys(host).length > 0 ? remote(undefined, [host]) : undefined,
  ]);
};

const terminalConfigGet: HybridSplit = async ({ local, remote }) => {
  const [device, host] = await Promise.all([local(), remote()]);
  return mergeByOwnership(device, host, TERMINAL_CONFIG_FIELD_OWNERSHIP);
};

/**
 * A project's own editor choice is the host's; which editors exist, and the
 * default for projects without a choice, are this machine's, where the editor
 * launches. Only the host's project field is read, so an older host's answer
 * still works and the host's own default never reaches this machine.
 */
const editorGetConfig: HybridSplit = async ({ local, remote }) => {
  const [device, host] = (await Promise.all([local([undefined]), remote()])) as [
    EditorGetConfigResult,
    EditorGetConfigResult,
  ];
  const preferredEditor = host.preferredEditor ?? null;
  const defaultEditor = device.defaultEditor ?? null;
  return {
    preferredEditor,
    defaultEditor,
    effectiveEditor: resolveEffectiveEditor(preferredEditor, defaultEditor),
    discoveredEditors: device.discoveredEditors,
  } satisfies EditorGetConfigResult;
};

const appReloadConfig: HybridSplit = async ({ local, remote }) => {
  await remote();
  return local();
};

// The content is already here; a host cwd names nothing on this machine.
const artifactSaveToFile: HybridSplit = ({ args, local }) => {
  const options = args[0];
  if (!options || typeof options !== "object") return local();
  return local([{ ...(options as Record<string, unknown>), cwd: undefined }]);
};

// Hover prefetch warms this machine's hydrate cache, which a remote view never reads.
const prefetchHydrate: HybridSplit = async () => undefined;

function senderContext(webContentsId: number): IpcContext {
  // switchWindowHost resolves the window from the sender id alone.
  return { webContentsId, senderWindow: null } as unknown as IpcContext;
}

function projectViewManagerOf(webContentsId: number): ProjectViewManager | null {
  const wc = resolveLiveWebContents(webContentsId);
  const win = wc ? getWindowForWebContents(wc) : null;
  if (!win || win.isDestroyed()) return null;
  return getWindowRegistry()?.getByWindowId(win.id)?.services.projectViewManager ?? null;
}

interface SwitchOptions {
  focusIntent?: ProjectFocusOnActivateIntent;
  trace?: Partial<ProjectSwitchTrace>;
}

/**
 * The host accepts the switch, answering once its repository check passes
 * while the outgoing layout's save and the project's workspace start carry
 * on; this Shell then shows it, in a view keyed to that host, whose own
 * endpoint holds the project there, and does what a local switch does for the
 * view it lands on: hands it the focus intent and tells it, and only it, that
 * it was switched to.
 */
const projectSwitch: HybridSplit = async ({ hostId, webContentsId, args, remote }) => {
  const result = (await remote()) as ProjectSwitchResult;
  if (result.outcome !== "switched") return result;
  const client = getRemoteService("remoteHostsClient");
  if (!client) {
    throw new AppError({
      code: "HOST_DISCONNECTED",
      message: "Remote hosts client is not running",
    });
  }
  const projectId = args[0] as string;
  const options = (args[2] && typeof args[2] === "object" ? args[2] : {}) as SwitchOptions;
  const key = toHostScopedKey(hostId, projectId);
  const pvm = projectViewManagerOf(webContentsId);
  const cacheHit = hasLiveProjectView(pvm, key);
  // Before the swap, as a local switch records it: the view consumes it on activation.
  if (options.focusIntent) pvm?.setPendingFocusIntent(key, options.focusIntent);
  // The view's own project switch words its failure itself, as a local one does.
  // The host's answer names the project's path there, so it isn't asked again.
  const shown = await client.switchWindowHost(
    senderContext(webContentsId),
    { hostId, projectId, newWindow: false },
    {
      failureOnScreen: false,
      ...(result.project?.id === projectId && result.project.path
        ? { known: { path: result.project.path, name: result.project.name } }
        : {}),
    }
  );
  // The asking view is still on screen unless this window really moved: a
  // window that already had the project came forward, or a newer navigation
  // here won. Reporting `switched` for those left the view busy for good.
  if (shown.outcome === "focused-elsewhere") {
    return {
      outcome: "focused-elsewhere",
      project: result.project,
      targetWindowId: shown.targetWindowId,
    };
  }
  if (shown.outcome !== "switched") return { outcome: "superseded", project: result.project };
  const view = pvm?.getActiveProjectId() === key ? pvm.getActiveView() : null;
  const wc = view?.webContents;
  if (wc && !wc.isDestroyed()) {
    wc.send(CHANNELS.PROJECT_ON_SWITCH, {
      project: result.project,
      switchId:
        typeof options.trace?.switchId === "string" && options.trace.switchId
          ? options.trace.switchId
          : randomUUID(),
      entryPoint: options.trace?.entryPoint ?? "api",
      cacheHit,
    } satisfies ProjectSwitchPayload);
  }
  return result;
};

/**
 * A scratch is a workspace like a project, with no project row: the host
 * confirms it and marks it opened; this Shell shows it in a view keyed to that
 * host and tells that view, and only it, that it switched. The host's own
 * current-scratch pointer describes its own windows and is left alone. Null
 * when this window didn't move to it.
 */
const scratchSwitch: HybridSplit = async ({ hostId, webContentsId, args, remote }) => {
  const scratch = (await remote()) as Scratch | null;
  if (!scratch || typeof scratch.id !== "string" || !scratch.id) {
    throw new AppError({ code: "INTERNAL", message: "The host sent no scratch for the switch" });
  }
  const client = getRemoteService("remoteHostsClient");
  if (!client) {
    throw new AppError({
      code: "HOST_DISCONNECTED",
      message: "Remote hosts client is not running",
    });
  }
  const options = (args[1] && typeof args[1] === "object" ? args[1] : {}) as SwitchOptions;
  const key = toHostScopedKey(hostId, scratch.id);
  const pvm = projectViewManagerOf(webContentsId);
  if (options.focusIntent) pvm?.setPendingFocusIntent(key, options.focusIntent);
  // A scratch switch's callers word its failure themselves, as a local one's
  // do, so main keeps reporting a cancelled one.
  const shown = await client.switchWindowHost(
    senderContext(webContentsId),
    { hostId, projectId: scratch.id, newWindow: false },
    {
      requesterReports: false,
      failureOnScreen: false,
      // The host's answer names the scratch's path there, so it isn't asked again.
      ...(scratch.path ? { known: { path: scratch.path, name: scratch.name || scratch.id } } : {}),
    }
  );
  // Another window had it and came forward, or a newer navigation here won:
  // the asking view still shows what it showed, so it must not adopt the scratch.
  if (shown.outcome !== "switched") return null;
  const view = pvm?.getActiveProjectId() === key ? pvm.getActiveView() : null;
  const wc = view?.webContents;
  if (wc && !wc.isDestroyed()) {
    wc.send(CHANNELS.SCRATCH_ON_SWITCH, {
      scratch,
      switchId: randomUUID(),
    } satisfies ScratchSwitchPayload);
  }
  return scratch;
};

/**
 * Editors that open a folder or file on an SSH host through the VS Code remote
 * URL. Zed has its own form; see `remoteEditorRoot`.
 */
const REMOTE_EDITOR_SCHEMES: Partial<Record<EditorConfig["id"], string>> = {
  vscode: "vscode",
  "vscode-insiders": "vscode-insiders",
  cursor: "cursor",
  windsurf: "windsurf",
};

/** Spelled plainly after `ssh-remote+`: nothing the URI or the resolver's own `+` split reads. */
const PLAIN_AUTHORITY_TARGET = /^[A-Za-z0-9@._-]+$/;

/**
 * The `ssh-remote+` authority for a target. Anything the transport accepts
 * beyond the plain set (`+`, `%`, brackets) goes as Remote-SSH's hex-encoded
 * JSON form, which survives URI parsing untouched.
 */
function remoteSshAuthority(sshTarget: string): string {
  if (PLAIN_AUTHORITY_TARGET.test(sshTarget)) return `ssh-remote+${sshTarget}`;
  const encoded = Buffer.from(JSON.stringify({ hostName: sshTarget }), "utf8").toString("hex");
  return `ssh-remote+${encoded}`;
}

/**
 * A target Zed's `zed://ssh/` link gives back as the same user and host. Stricter
 * than the transport: Zed decodes `%` in a user, can't parse brackets that aren't
 * an IPv6 address, and would read `@-x` as a host of `-x`. The target is a path
 * segment of the link, so a bare `.` or `..` would be resolved away before Zed sees it.
 */
const ZED_SSH_TARGET = /^(?!\.\.?$)(?:[\w.+-]+@)*[\w.+][\w.+-]*$/;

/**
 * Host paths Zed wouldn't open as spelled. Encoding can't save them: it decodes
 * before reading, then trims by Rust's whitespace, which includes U+0085.
 */
const ZED_MISREAD_PATHS = [
  // Expanded on the host, as `~/x` or `~user/x`.
  /^\/~/,
  // Resolved in the link before Zed sees it, where `/../x` would replace the target.
  /\/\.\.?(?:\/|$)/,
  // Zed reads a position out of a file name: `a:5` at line 12 opens `a` at 5:12.
  /:[^/]*[\s\u0085/]*$/,
  // Likewise `a(1)`, if it has gone from the host by the time Zed looks. `(1)` alone is safe.
  // Rust's `\d` is Unicode, and only a row Zed can parse needs refusing, whatever the column.
  /[^/(]\(\d+(?:,\p{Nd}+)?\)[\s\u0085/]*$/u,
];

/** Zed parses a line or column as a u32; a larger one would be taken as part of the file name. */
const ZED_MAX_POSITION = 0xffffffff;

function zedWouldMisread(path: string, line = 0, col = 0): boolean {
  return (
    line > ZED_MAX_POSITION ||
    col > ZED_MAX_POSITION ||
    ZED_MISREAD_PATHS.some((misread) => misread.test(path))
  );
}

type RemoteEditorHost = { sshTarget: string } | { wslDistro: string };

/** The editor's remote URL up to the path, or null when it can't reach this host. */
function remoteEditorRoot(editorId: EditorConfig["id"], host: RemoteEditorHost): string | null {
  if (editorId === "zed") {
    // Zed's WSL remote has no URL, only its CLI's `--wsl`.
    if ("wslDistro" in host) return null;
    if (!isValidSshTarget(host.sshTarget) || !ZED_SSH_TARGET.test(host.sshTarget)) return null;
    return `zed://ssh/${host.sshTarget}`;
  }
  const scheme = REMOTE_EDITOR_SCHEMES[editorId];
  if (!scheme) return null;
  // The same grammar the connection itself accepts, so every host that connects can open files.
  if ("wslDistro" in host) {
    if (!isValidWslDistroName(host.wslDistro)) return null;
    // The WSL remote's authority: `wsl+<distro>`, encoded so a space survives.
    return `${scheme}://vscode-remote/wsl+${encodeURIComponent(host.wslDistro)}`;
  }
  if (!isValidSshTarget(host.sshTarget)) return null;
  return `${scheme}://vscode-remote/${remoteSshAuthority(host.sshTarget)}`;
}

export function buildRemoteEditorUrl(
  options: {
    editorId: EditorConfig["id"] | null;
    path: string;
    line?: number;
    col?: number;
  } & RemoteEditorHost
): string | null {
  const editorId = options.editorId ?? "vscode";
  const root = remoteEditorRoot(editorId, options);
  if (!root) return null;
  // A lone surrogate has no encoding, so `encodeURIComponent` would throw on it below.
  if (!options.path.startsWith("/") || /[\0\r\n\p{Cs}]/u.test(options.path)) return null;
  const isPosition = (n: number | undefined) => n === undefined || (Number.isInteger(n) && n > 0);
  if (!isPosition(options.line) || !isPosition(options.col)) return null;
  if (editorId === "zed" && zedWouldMisread(options.path, options.line, options.col)) return null;
  // Per segment, so `?` and `#` in a file name stay part of the path.
  const encodedPath = options.path.split("/").map(encodeURIComponent).join("/");
  const position =
    options.line !== undefined
      ? `:${options.line}${options.col !== undefined ? `:${options.col}` : ""}`
      : "";
  return `${root}${encodedPath}${position}`;
}

/**
 * No editor here can open the host's file, so its path goes to this
 * machine's clipboard instead, and the window says so, naming the host.
 */
async function copyHostPathInstead(
  hostId: HostId,
  hostPath: string
): Promise<SystemOpenInEditorFallback> {
  await clipboard.writeText(hostPath);
  return { outcome: "copied-host-path", path: hostPath, hostName: hostLabel(hostId) };
}

/**
 * The file is on the host, so the editor on this machine opens it through its
 * SSH remote. Never opens a local path for a host file: where no editor can,
 * the host path is copied instead.
 */
const openInEditor: HybridSplit = async ({ hostId, args, remote }) => {
  const payload = (args[0] ?? {}) as {
    path?: unknown;
    line?: number;
    col?: number;
    projectId?: unknown;
  };
  if (typeof payload.path !== "string" || !payload.path.startsWith("/")) {
    throw new AppError({ code: "VALIDATION", message: "An absolute host path is required" });
  }
  const hostPath = payload.path;
  const descriptor = hostDescriptor(hostId);
  if (!descriptor) return copyHostPathInstead(hostId, hostPath);

  let preferredEditor: EditorConfig | null = null;
  if (typeof payload.projectId === "string" && payload.projectId) {
    try {
      const config = (await remote(CHANNELS.EDITOR_GET_CONFIG, [
        payload.projectId,
      ])) as EditorGetConfigResult;
      preferredEditor = config.preferredEditor ?? null;
    } catch {
      // No preference readable: this machine's default still gets a chance.
    }
  }
  const { readDefaultEditor } = await import("../../services/defaultEditor.js");
  const editorId = resolveEffectiveEditor(preferredEditor, readDefaultEditor())?.id ?? null;

  // The editor's own remote: SSH for an ssh host, WSL for a distro on this PC.
  const sshTarget = sshTargetOf(descriptor.connection);
  const wslDistro = wslDistroOf(descriptor.connection);
  const position = { path: hostPath, line: payload.line, col: payload.col };
  const url = sshTarget
    ? buildRemoteEditorUrl({ editorId, sshTarget, ...position })
    : wslDistro
      ? buildRemoteEditorUrl({ editorId, wslDistro, ...position })
      : null;
  if (!url) return copyHostPathInstead(hostId, hostPath);
  try {
    await shell.openExternal(url, { activate: true });
  } catch {
    // No application here handles the editor's remote URL.
    return copyHostPathInstead(hostId, hostPath);
  }
  return undefined;
};

/** The host path an open or reveal names; the renderer sends it as a string or `{ path }`. */
function requireHostPath(arg: unknown): string {
  const targetPath = typeof arg === "string" ? arg : (arg as { path?: unknown } | undefined)?.path;
  if (typeof targetPath !== "string" || !targetPath.startsWith("/")) {
    throw new AppError({ code: "VALIDATION", message: "An absolute host path is required" });
  }
  return targetPath;
}

/** The path's place in this PC's file manager when the host is a WSL distro here; else null. */
function wslWindowsPath(hostId: HostId, hostPath: string): string | null {
  const descriptor = hostDescriptor(hostId);
  const distro = descriptor ? wslDistroOf(descriptor.connection) : null;
  return distro ? wslUncPath(distro, hostPath) : null;
}

/**
 * A remote window's reveal is "Copy host path": a file manager opened here
 * would show this machine, and one on the host's screen helps nobody. A WSL
 * distro's files are on this PC, so Explorer shows them through WSL's share.
 */
const copyHostPath: HybridSplit = async ({ hostId, args }) => {
  const targetPath = requireHostPath(args[0]);
  const windowsPath = wslWindowsPath(hostId, targetPath);
  if (windowsPath) {
    shell.showItemInFolder(windowsPath);
    return undefined;
  }
  await clipboard.writeText(targetPath);
  return undefined;
};

/**
 * A forge page opens in this machine's browser: the host builds the URL from
 * its own checkout and forge config, answers a remote caller with it instead of
 * opening it on its own screen, and it is checked here like any URL we open.
 */
const openForgePage: HybridSplit = async ({ hostId, remote }) => {
  const url = await remote();
  if (typeof url !== "string") {
    throw new AppError({
      code: "UNSUPPORTED",
      message: "The host answered a forge page open without a URL",
      userMessage: `${hostLabel(hostId)} didn't send a page to open here.`,
    });
  }
  await openExternalUrl(url);
  return undefined;
};

/** A credential call's provider id: its first argument, or the `providerId` of its payload. */
function credentialProviderId(args: readonly unknown[]): string | null {
  const first = args[0];
  if (typeof first === "string") return normalizeProviderId(first);
  if (first && typeof first === "object") {
    return normalizeProviderId((first as { providerId?: unknown }).providerId);
  }
  return null;
}

/**
 * GitHub's credential is this machine's: a host's projects make their GitHub
 * requests through this Shell with it (#18513), so a remote window shows,
 * saves, imports, tests and reports the health of the one here. Every other
 * provider's credential stays the host's.
 */
const githubCredentialHere: HybridSplit = ({ args, local, remote }) =>
  credentialProviderId(args) === BUILTIN_GITHUB_PROVIDER_ID ? local() : remote();

/** The built-in GitHub plugin and its Enterprise Server account channels (plugins/builtin/github/shared/enterprise.ts). */
const GITHUB_PLUGIN_ID = "daintree.github";
const ENTERPRISE_SET_HOST = "enterprise.setHost";
const ENTERPRISE_CREDENTIAL_CHANNELS: ReadonlySet<string> = new Set([
  "enterprise.testToken",
  "enterprise.saveToken",
  "enterprise.clearToken",
  "enterprise.previewImport",
  "enterprise.commitImport",
]);

const ENTERPRISE_STATUS = "enterprise.status";
const ENTERPRISE_SAVE_TOKEN = "enterprise.saveToken";
const ENTERPRISE_COMMIT_IMPORT = "enterprise.commitImport";

function enterpriseServer(status: unknown): string | null | undefined {
  if (!status || typeof status !== "object") return undefined;
  const host = (status as { host?: unknown }).host;
  return typeof host === "string" || host === null ? host : undefined;
}

/**
 * The host recognises an Enterprise Server's remotes only by the server's
 * name. A host with none is given this computer's when the account is shown,
 * in the background so the answer never waits on the host; a server the host
 * already has is changed only by setting one, never by a read.
 */
function fillEnterpriseServer(status: unknown, remote: Parameters<HybridSplit>[0]["remote"]): void {
  const server = enterpriseServer(status);
  if (typeof server !== "string") return;
  void (async () => {
    const hosts = await remote(CHANNELS.PLUGIN_INVOKE, [GITHUB_PLUGIN_ID, ENTERPRISE_STATUS, {}]);
    if (enterpriseServer(hosts) !== null) return;
    await remote(CHANNELS.PLUGIN_INVOKE, [GITHUB_PLUGIN_ID, ENTERPRISE_SET_HOST, { host: server }]);
  })().catch(() => {
    // The host is given it the next time the account is shown.
  });
}

function savedCredential(result: unknown): boolean {
  if (!result || typeof result !== "object") return false;
  const answer = result as { valid?: unknown; ok?: unknown };
  return answer.valid === true || answer.ok === true;
}

/**
 * A saved or imported token's server, set on the host too so its remotes
 * resolve before the next refresh.
 */
async function setEnterpriseServerForSave(
  args: readonly unknown[],
  result: unknown,
  remote: Parameters<HybridSplit>[0]["remote"]
): Promise<void> {
  if (!savedCredential(result)) return;
  const server = (args[2] as { host?: unknown } | undefined)?.host;
  if (typeof server !== "string") return;
  try {
    await remote(CHANNELS.PLUGIN_INVOKE, [GITHUB_PLUGIN_ID, ENTERPRISE_SET_HOST, { host: server }]);
  } catch {
    // Saved here either way; showing the account fills an empty host later.
  }
}

/**
 * A plugin call runs on the host, except the GitHub Enterprise Server account:
 * its token is this machine's like github.com's (#18513), so it is tested,
 * saved, imported and reported here. The server's name is set on both
 * machines: this one makes the requests, and the host has to recognise the
 * server's remotes to send them here. Its token never goes to the host.
 */
const pluginInvoke: HybridSplit = async ({ args, local, remote }) => {
  const [pluginId, channel] = args;
  if (pluginId !== GITHUB_PLUGIN_ID || typeof channel !== "string") return remote();
  if (channel === ENTERPRISE_STATUS) {
    const status = await local();
    fillEnterpriseServer(status, remote);
    return status;
  }
  if (channel === ENTERPRISE_SAVE_TOKEN || channel === ENTERPRISE_COMMIT_IMPORT) {
    const result = await local();
    await setEnterpriseServerForSave(args, result, remote);
    return result;
  }
  if (ENTERPRISE_CREDENTIAL_CHANNELS.has(channel)) return local();
  if (channel !== ENTERPRISE_SET_HOST) return remote();
  const result = await local();
  await remote();
  return result;
};

const refuseOpenOnHost = refuse(
  (host) => `This file is on ${host}, not this computer. Use Copy host path instead.`
);

/**
 * Opening a host file with this machine's default app: only a WSL distro's,
 * through its share. The default app runs what it opens, so the launcher's
 * executable deny-list applies to the path as named and to what it resolves
 * to: a harmless-looking name in the distro can't link to something Windows
 * would execute.
 */
const openOnHost: HybridSplit = async (context) => {
  const arg = context.args[0];
  const targetPath = typeof arg === "string" ? arg : (arg as { path?: unknown } | undefined)?.path;
  const windowsPath =
    typeof targetPath === "string" && targetPath.startsWith("/")
      ? wslWindowsPath(context.hostId, targetPath)
      : null;
  if (!windowsPath) return refuseOpenOnHost(context);
  assertExtensionAllowed(windowsPath);
  let resolved: string;
  try {
    resolved = await fs.realpath(windowsPath);
  } catch {
    // Windows can't follow a link made in the distro, so the default app couldn't open one either.
    throw new AppError({
      code: "INVALID_PATH",
      message: `Couldn't resolve ${windowsPath}`,
      userMessage: `Couldn't open ${String(targetPath)} from Windows: it isn't on ${hostLabel(context.hostId)}, or it's a link Windows can't follow.`,
    });
  }
  assertExtensionAllowed(resolved);
  const failure = await shell.openPath(resolved);
  if (failure) {
    throw new AppError({ code: "INTERNAL", message: failure, userMessage: failure });
  }
  return undefined;
};

/**
 * Every hybrid invoke channel with its split for a remote-bound window. Hybrid
 * channels missing here stay refused with CHANNEL_NOT_REMOTABLE until their
 * remote half exists.
 */
export const HYBRID_SPLITS: Readonly<Record<string, HybridSplit>> = {
  [CHANNELS.APP_HYDRATE]: appHydrate,
  [CHANNELS.APP_BOOT]: appBoot,
  [CHANNELS.APP_GET_STATE]: appGetState,
  [CHANNELS.APP_SET_STATE]: appSetState,
  [CHANNELS.APP_RELOAD_CONFIG]: appReloadConfig,
  [CHANNELS.TERMINAL_CONFIG_GET]: terminalConfigGet,
  [CHANNELS.EDITOR_GET_CONFIG]: editorGetConfig,
  [CHANNELS.EDITOR_SET_CONFIG]: remoteOnly,
  [CHANNELS.EDITOR_CLEAR_PROJECT_PREFERENCE]: remoteOnly,
  [CHANNELS.PROJECT_SWITCH]: projectSwitch,
  [CHANNELS.PROJECT_REOPEN]: projectSwitch,
  [CHANNELS.PROJECT_GET_CURRENT]: remoteOnly,
  [CHANNELS.PROJECT_CLOSE]: remoteOnly,
  [CHANNELS.PROJECT_PREFETCH_HYDRATE]: prefetchHydrate,
  // Each machine holds its own power assertion for its own work.
  [CHANNELS.KEEP_AWAKE_GET_STATE]: localOnly,
  [CHANNELS.KEEP_AWAKE_UPDATE_CONFIG]: localOnly,
  // Action breadcrumbs describe this machine's UI.
  [CHANNELS.EVENTS_EMIT]: localOnly,
  // A window answers for this machine's assistants, which refuse one bound
  // elsewhere; another host's are read through a viewer it serves (#14163).
  [CHANNELS.CANOPY_WATCH_ASSISTANT_TERMINAL]: localOnly,
  [CHANNELS.CANOPY_RESOLVE_ASSISTANT]: localOnly,
  // The preview's browser and its proxy live on this machine.
  [CHANNELS.DEV_PREVIEW_GET_PROXY_PORT]: localOnly,
  [CHANNELS.DEV_PREVIEW_MINT_BROWSER_TOKEN]: localOnly,
  // The records arrive from the renderer; the save dialog and file are this machine's.
  [CHANNELS.MCP_SERVER_EXPORT_AUDIT_LOG]: localOnly,
  [CHANNELS.FORGE_AUDIT_EXPORT_LOG]: localOnly,
  [CHANNELS.PLUGIN_EXPORT_AUDIT_LOG]: localOnly,
  [CHANNELS.ARTIFACT_SAVE_TO_FILE]: artifactSaveToFile,
  [CHANNELS.PLUGIN_ACCOUNT_CONNECT]: pluginAccountConnect,
  [CHANNELS.FORGE_OPEN_PR]: openForgePage,
  [CHANNELS.FORGE_OPEN_PRS]: openForgePage,
  [CHANNELS.FORGE_OPEN_ISSUE]: openForgePage,
  [CHANNELS.FORGE_OPEN_ISSUES]: openForgePage,
  [CHANNELS.FORGE_OPEN_COMMITS]: openForgePage,
  [CHANNELS.FORGE_OPEN_REPO]: openForgePage,
  [CHANNELS.FORGE_GET_CREDENTIAL_STATUS]: githubCredentialHere,
  [CHANNELS.FORGE_SET_CREDENTIAL]: githubCredentialHere,
  [CHANNELS.FORGE_CLEAR_CREDENTIAL]: githubCredentialHere,
  [CHANNELS.FORGE_PREVIEW_CREDENTIAL_IMPORT]: githubCredentialHere,
  [CHANNELS.FORGE_COMMIT_CREDENTIAL_IMPORT]: githubCredentialHere,
  [CHANNELS.FORGE_VALIDATE_TOKEN]: githubCredentialHere,
  [CHANNELS.FORGE_GET_TOKEN_HEALTH]: githubCredentialHere,
  [CHANNELS.PLUGIN_INVOKE]: pluginInvoke,
  [CHANNELS.SYSTEM_OPEN_IN_EDITOR]: openInEditor,
  [CHANNELS.SYSTEM_OPEN_PATH]: openOnHost,
  [CHANNELS.SYSTEM_SHOW_ITEM_IN_FOLDER]: copyHostPath,
  [CHANNELS.SYSTEM_SHOW_ITEM_IN_FOLDER_UNCONFINED]: copyHostPath,
  [CHANNELS.CLIPBOARD_SAVE_IMAGE]: refuse(
    (host) => `Pasting images into a terminal on ${host} isn't available yet.`
  ),
  [CHANNELS.CLIPBOARD_PICK_ATTACHMENTS]: refuse(
    (host) => `Attaching files from this computer to ${host} isn't available yet.`
  ),
  [CHANNELS.PROJECT_OPEN_GIT_INIT_DIALOG]: refuse(
    (host) => `Opening a folder on ${host} from this window isn't available yet.`
  ),
  [CHANNELS.SCRATCH_SWITCH]: scratchSwitch,
  // Which catalogs the person trusts is this machine's setting (#17434).
  [CHANNELS.PLUGIN_BROWSE_CATALOG]: pluginBrowseCatalog,
  [CHANNELS.PLUGIN_PREVIEW_FROM_CATALOG]: pluginPreviewFromCatalog,
  [CHANNELS.PLUGIN_INSTALL_FROM_CATALOG]: pluginInstallFromCatalog,
  [CHANNELS.PLUGIN_INSTALL_FROM_FILE]: refuse(
    (host) => `Installing a plugin file from this computer on ${host} isn't available yet.`
  ),
  [CHANNELS.PLUGIN_INSTALL_FROM_PATH]: refuse(
    (host) => `Installing a plugin folder from this computer on ${host} isn't available yet.`
  ),
  [CHANNELS.CONFIG_BUNDLE_EXPORT]: refuse(
    (host) => `Export configuration from a window on this computer, not one attached to ${host}.`
  ),
  [CHANNELS.CONFIG_BUNDLE_PREVIEW_IMPORT]: refuse(
    (host) => `Import configuration from a window on this computer, not one attached to ${host}.`
  ),
  [CHANNELS.CONFIG_BUNDLE_APPLY_IMPORT]: refuse(
    (host) => `Import configuration from a window on this computer, not one attached to ${host}.`
  ),
};

/**
 * Hybrid channels a remote Shell's splits invoke on this host (the `remote`
 * legs above, plus sends whose deciding half runs here). The host admits each
 * for link calls; everything else hybrid stays refused over a link, since
 * answering it wholesale would leak this machine's Shell half.
 */
export const HYBRID_HOST_LEGS: readonly string[] = [
  // Relayed by the Shell's own handler (see ipc/hostSendRelay.ts): a remote
  // view's focused panel with the focus only its Shell can see, and its plugin
  // perf subscription, which the Shell ends when the view reloads.
  CHANNELS.PLUGIN_REPORT_FOCUSED_PANEL,
  CHANNELS.PLUGIN_PERF_SNAPSHOTS_SUBSCRIBE,
  CHANNELS.PLUGIN_PERF_SNAPSHOTS_UNSUBSCRIBE,
  CHANNELS.APP_HYDRATE,
  CHANNELS.APP_GET_STATE,
  CHANNELS.APP_SET_STATE,
  CHANNELS.APP_RELOAD_CONFIG,
  CHANNELS.TERMINAL_CONFIG_GET,
  CHANNELS.EDITOR_GET_CONFIG,
  CHANNELS.EDITOR_SET_CONFIG,
  CHANNELS.EDITOR_CLEAR_PROJECT_PREFERENCE,
  CHANNELS.PROJECT_SWITCH,
  CHANNELS.PROJECT_REOPEN,
  CHANNELS.PROJECT_GET_CURRENT,
  CHANNELS.PROJECT_CLOSE,
  CHANNELS.SCRATCH_SWITCH,
  // The picker split's host leg (see pickers.ts), with the folder chosen in the host picker.
  CHANNELS.SCRATCH_SAVE_AS_PROJECT,
  CHANNELS.NOTIFICATION_SYNC_WATCHED,
  CHANNELS.NOTIFICATION_SESSION_MUTE_SET,
  // The sign-in runs on the host; its browser half is asked back of the calling Shell.
  CHANNELS.PLUGIN_ACCOUNT_CONNECT,
  // Browse and catalog installs, with the calling Shell's catalogs (#17434).
  CHANNELS.PLUGIN_BROWSE_CATALOG,
  CHANNELS.PLUGIN_PREVIEW_FROM_CATALOG,
  CHANNELS.PLUGIN_INSTALL_FROM_CATALOG,
  // Answer a remote caller with the page's URL, for its Shell to open.
  CHANNELS.FORGE_OPEN_PR,
  CHANNELS.FORGE_OPEN_PRS,
  CHANNELS.FORGE_OPEN_ISSUE,
  CHANNELS.FORGE_OPEN_ISSUES,
  CHANNELS.FORGE_OPEN_COMMITS,
  CHANNELS.FORGE_OPEN_REPO,
  // Every provider's credential but GitHub's, which the Shell keeps (#18513).
  CHANNELS.FORGE_GET_CREDENTIAL_STATUS,
  CHANNELS.FORGE_SET_CREDENTIAL,
  CHANNELS.FORGE_CLEAR_CREDENTIAL,
  CHANNELS.FORGE_PREVIEW_CREDENTIAL_IMPORT,
  CHANNELS.FORGE_COMMIT_CREDENTIAL_IMPORT,
  CHANNELS.FORGE_VALIDATE_TOKEN,
  CHANNELS.FORGE_GET_TOKEN_HEALTH,
  // Every plugin call but the GitHub Enterprise account's (#18513).
  CHANNELS.PLUGIN_INVOKE,
];
