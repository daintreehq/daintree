// Worker-side deadline policy for host calls (#13410). Lives with the worker
// proxy, not in main, so a call still settles when main is the side that has
// stopped answering.

import {
  PLUGIN_HOST_CALL_INTERACTIVE_TIMEOUT_MS,
  PLUGIN_HOST_CALL_SLOW_TIMEOUT_MS,
  PLUGIN_HOST_CALL_TIMEOUT_MS,
} from "../../../shared/types/plugin.js";
import {
  PLUGIN_SERVICE_DEFAULT_TIMEOUT_MS,
  PLUGIN_SERVICE_MAX_TIMEOUT_MS,
  PLUGIN_SERVICE_RPC_GRACE_MS,
} from "../../../shared/config/pluginBudgets.js";
import type {
  DispatchParams,
  PluginHostCallMethod,
  SendToAgentParams,
  ServicesCallParams,
} from "../../../shared/types/pluginDevWorker.js";
import { pluginPresetLaunchRequest } from "../../../shared/utils/agentPresetLaunchConsent.js";

/** No deadline: the call waits on a person, for as long as they take. */
const NONE = 0;
const DEFAULT = PLUGIN_HOST_CALL_TIMEOUT_MS;
const SLOW = PLUGIN_HOST_CALL_SLOW_TIMEOUT_MS;
// A first-use capability consent dialog, an OS keychain prompt behind a
// secret setting, or (in Host mode) the driving machine's clipboard consent
// can sit in front of these before the work itself starts.
const INTERACTIVE = PLUGIN_HOST_CALL_INTERACTIVE_TIMEOUT_MS;

type DeadlinePolicy = number | ((params: unknown) => number);

const HOST_CALL_DEADLINES = {
  getActiveWorktree: DEFAULT,
  getWorktrees: DEFAULT,
  getWorktreesResult: DEFAULT,
  getWorktreeStatus: DEFAULT,
  getAgentState: DEFAULT,
  sendToActiveAgent: INTERACTIVE,
  "agents.list": DEFAULT,
  "agents.listAll": DEFAULT,
  "agents.snapshot": DEFAULT,
  // A consent prompt can stand in front of the first, like sendToActiveAgent.
  "agents.interrupt": INTERACTIVE,
  "agents.sendKeys": INTERACTIVE,
  "agents.submit": INTERACTIVE,
  // May dial a host whose link went idle (8 s) and then read its projects (5 s).
  "remoteHosts.list": INTERACTIVE,
  "terminals.readScreen": INTERACTIVE,
  // Without a target the host opens a picker and waits on the person; with one
  // it is a consent check followed by an immediate draft.
  sendToAgent: (params) =>
    (params as SendToAgentParams | undefined)?.options?.terminalId !== undefined
      ? INTERACTIVE
      : NONE,
  // A confirmation dialog the person reads before anything starts (#13797).
  runRecipe: NONE,
  showToast: DEFAULT,
  notify: DEFAULT,
  // A launch that names a preset may wait on its first-use prompt (#16324):
  // the dialog's own five minutes plus delivery, then the dispatch itself.
  dispatch: (params) => {
    const call = params as DispatchParams | undefined;
    if (call !== undefined && pluginPresetLaunchRequest(call.actionId, call.args) !== null) {
      return INTERACTIVE;
    }
    // A Remote Host's project (#16767): dialling the host, then the call there.
    const target = call?.options as { hostId?: unknown } | null | undefined;
    return target !== null && typeof target === "object" && target.hostId !== undefined
      ? SLOW
      : DEFAULT;
  },
  reloadPanel: DEFAULT,
  restartWorker: DEFAULT,
  setContext: DEFAULT,
  setToolbarButtonState: DEFAULT,
  setWorktreeCardStatus: DEFAULT,
  setWorktreeReviewChecks: DEFAULT,
  setTerminalStatus: DEFAULT,
  setPanelActivity: DEFAULT,
  "actions.list": DEFAULT,
  "actions.get": DEFAULT,
  "settings.get": INTERACTIVE,
  "settings.set": INTERACTIVE,
  "settings.unset": INTERACTIVE,
  "settings.open": DEFAULT,
  "settings.missingRequired": DEFAULT,
  "account.getState": DEFAULT,
  // A refresh can wait on the keychain and then on the service.
  "account.getAccessToken": INTERACTIVE,
  "storage.get": DEFAULT,
  "storage.set": DEFAULT,
  "storage.delete": DEFAULT,
  "db.resolve": INTERACTIVE,
  "db.authorizeWrite": DEFAULT,
  "db.prepareBackup": INTERACTIVE,
  "fs.readFile": DEFAULT,
  "fs.readFileBytes": DEFAULT,
  "fs.readFileWithRevision": DEFAULT,
  "fs.readFiles": DEFAULT,
  "fs.writeFile": INTERACTIVE,
  "fs.mkdir": INTERACTIVE,
  "fs.appendFile": INTERACTIVE,
  "fs.readdir": DEFAULT,
  "fs.walk": SLOW,
  "fs.stat": DEFAULT,
  "fs.watch": DEFAULT,
  "git.status": SLOW,
  "git.diff": SLOW,
  "git.add": INTERACTIVE,
  "git.commit": INTERACTIVE,
  "clipboard.writeText": INTERACTIVE,
  "clipboard.writeImage": INTERACTIVE,
  "clipboard.readText": INTERACTIVE,
  "system.openPath": DEFAULT,
  "system.showItemInFolder": DEFAULT,
  // Waits on the user's answer to a first-use prompt.
  "system.openExternal": INTERACTIVE,
  "documents.renderPdf": INTERACTIVE,
  // A transfer is bounded by the host's own idle timeout and attempt cap, not
  // a wall clock: a multi-gigabyte download that keeps moving is not stuck.
  "artifacts.import": NONE,
  "artifacts.download": NONE,
  "artifacts.upload": NONE,
  "artifacts.stat": DEFAULT,
  "artifacts.list": DEFAULT,
  "artifacts.release": DEFAULT,
  showQuickPick: NONE,
  showInputBox: NONE,
  showConfirm: NONE,
  "process.spawn": INTERACTIVE,
  "process.restart": DEFAULT,
  "tasks.start": DEFAULT,
  // Raises the failure's notification, which waits on the same lookups notify does.
  "tasks.finish": DEFAULT,
  // Main runs the call's own deadline and answers `timeout` itself, so the
  // worker waits a little past it. An invalid value is refused at once.
  "services.call": (params) => {
    const requested = (params as ServicesCallParams | undefined)?.timeoutMs;
    const timeoutMs =
      typeof requested === "number" && requested > 0
        ? Math.min(requested, PLUGIN_SERVICE_MAX_TIMEOUT_MS)
        : PLUGIN_SERVICE_DEFAULT_TIMEOUT_MS;
    return timeoutMs + PLUGIN_SERVICE_RPC_GRACE_MS;
  },
  "services.status": DEFAULT,
} as const satisfies Record<PluginHostCallMethod, DeadlinePolicy>;

/** Milliseconds the worker waits for `method`'s answer; `0` means no deadline. */
export function hostCallDeadlineMs(method: PluginHostCallMethod, params: unknown): number {
  const policy: DeadlinePolicy = HOST_CALL_DEADLINES[method];
  return typeof policy === "function" ? policy(params) : policy;
}

export interface HostCallTimeoutError extends Error {
  code: "TIMEOUT";
}

export function hostCallTimeoutError(
  pluginId: string,
  method: PluginHostCallMethod,
  deadlineMs: number
): HostCallTimeoutError {
  const err = new Error(
    `TIMEOUT: plugin "${pluginId}" host call ${method} got no answer within ${deadlineMs}ms`
  ) as HostCallTimeoutError;
  err.code = "TIMEOUT";
  return err;
}

export function isHostCallTimeoutError(err: unknown): err is HostCallTimeoutError {
  return err instanceof Error && (err as { code?: unknown }).code === "TIMEOUT";
}
