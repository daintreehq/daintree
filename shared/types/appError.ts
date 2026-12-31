import type { PluginHostError } from "./remoteHosts.js";
import type { RequiredPluginToolsError } from "./ipc/pluginAgentMcp.js";

/**
 * Structured, allowlisted error details that survive IPC serialization and
 * the packaged-build sanitiser (unlike `context`, which is stripped). Keep
 * every member small and free of paths, secrets and user content.
 */
export type AppErrorDetails =
  | PluginHostError
  | RequiredPluginToolsError
  | HostSwitchOnScreenError
  | HostReconnectNeededError
  | ProjectHeldElsewhereError
  | FileTooLargeError;

/**
 * A file read refused for its size, with the size it was refused at, so the
 * renderer can tell a file another viewer still opens from one nothing will.
 */
export interface FileTooLargeError {
  code: "FILE_TOO_LARGE";
  sizeBytes: number;
  /**
   * The path asked for is the file's own canonical path, as a successful
   * read's `pathIsCanonical` says, so a watcher's directories can still scope
   * re-reads of a file only a viewer can show.
   */
  pathIsCanonical?: boolean;
}

/**
 * A host switch that failed and is showing why on the window's own switch
 * screen: whoever asked for it says nothing more, so the failure reads once.
 */
export interface HostSwitchOnScreenError {
  code: "HOST_SWITCH_ON_SCREEN";
  switchId: string;
}

/**
 * A host switch that failed where a person's reconnect is the way back: the
 * host disconnected this machine, or a reconnect asked for didn't get through.
 */
export interface HostReconnectNeededError {
  code: "HOST_RECONNECT_NEEDED";
}

/**
 * Why another window's cached view of a project can't be let go so the project
 * can open in the window asking for it (#16724). An Assistant running there, or
 * unsaved work only that view holds, lasts until the person deals with it in
 * that window; the rest clear on their own. `unavailable` is a view that isn't
 * settled in the background, so it names no hold at all.
 */
export type CachedViewReleaseBlock =
  | "assistant"
  | "unsaved-work"
  | "mcp"
  | "flush"
  | "dictation"
  | "worktree-creation"
  | "unavailable";

/**
 * A project another window keeps in its cache and can't release. `showable`
 * says whether this machine can bring that window to the project when the
 * person asks: not for a host's project, whose view that window keeps under
 * its host.
 */
export interface ProjectHeldElsewhereError {
  code: "PROJECT_HELD_ELSEWHERE";
  reason: CachedViewReleaseBlock;
  showable: boolean;
}

/**
 * Discriminated codes carried by `AppError` (main process) and
 * `ClientAppError` (renderer) so callers can `e.code === "BINARY_FILE"`
 * pattern-match instead of substring-matching `e.message`. These survive the
 * IPC envelope and packaged-build serialization strip.
 */
export type AppErrorCode =
  | "INVALID_PATH"
  | "OUTSIDE_ROOT"
  | "BINARY_FILE"
  | "FILE_TOO_LARGE"
  | "LFS_POINTER"
  | "NOT_FOUND"
  | "NOT_A_GIT_REPO"
  // Folder-open failures classified by a pre-flight stat rather than by
  // pattern-matching library error text after the fact (#11409). `NOT_FOUND`
  // and `PERMISSION` cover the rest of that set.
  | "NOT_A_DIRECTORY"
  // The path resolved to a directory where a file was required. A submodule
  // gitlink is the case that surfaces it: its path is the submodule's own
  // checkout, so reading it as a file gets EISDIR (#12309).
  | "NOT_A_FILE"
  | "GIT_NOT_INSTALLED"
  | "DUBIOUS_OWNERSHIP"
  | "PROJECT_OPEN_FAILED"
  // Another window keeps the project in its cache and can't let it go, and is
  // never switched to it on this window's behalf (#13291); why travels as
  // details (#16724).
  | "PROJECT_HELD_ELSEWHERE"
  | "CLIPBOARD_EMPTY"
  | "CLIPBOARD_INVALID"
  // The clipboard holds an item from another device that never arrived. Main
  // has already told the user (#18590).
  | "CLIPBOARD_UNAVAILABLE"
  | "UNSUPPORTED"
  | "CANCELLED"
  | "RATE_LIMITED"
  | "VALIDATION"
  | "PERMISSION"
  | "ARG_COUNT_EXCEEDED"
  | "PAYLOAD_TOO_LARGE"
  | "RECIPE_STALE_CONFLICT"
  // A write into `.daintree/recipes/` would delete content this build cannot
  // represent — unknown fields, or terminals of an unrecognized type — that a
  // newer build (or a plugin) put in the tracked file (#12261).
  | "RECIPE_FORWARD_COMPAT_CONFLICT"
  // A project's state.json is still at its live path but could neither be read
  // nor moved aside, so the save that would replace it was refused (#15613).
  | "PROJECT_STATE_UNREADABLE"
  | "PLUGIN_ACTIVATION_FAILED"
  // A project-bound plugin host call had no live renderer for its own project.
  // Deliberately not a fallback to the focused view: delivering it elsewhere is
  // the confused-deputy bug this code exists to make visible.
  | "PROJECT_VIEW_UNAVAILABLE"
  // The kernel reports critical memory pressure, so an open that would add a
  // renderer is held until it eases or the user opens it anyway (#13530).
  | "MEMORY_PRESSURE_CRITICAL"
  // Session-bookmark capture/persistence outcomes (#11288). Stable codes so the
  // UI (and MCP/automation callers) surface copy from the code, not exception text.
  | "NOT_BOOKMARKABLE"
  | "SESSION_CAPTURE_FAILED"
  | "STALE_GENERATION"
  | "PERSIST_FAILED"
  | "SESSION_NOT_FOUND"
  // An exact Claude resume whose conversation the store its launch reads
  // provably lacks; the message names that store (#18190).
  | "CLAUDE_CONVERSATION_NOT_FOUND"
  // An agent launch refused before it spawned: the executable it would start
  // reports a major the registry says rejects its interactive launch (#18472).
  | "AGENT_VERSION_UNSUPPORTED"
  // Remote Hosts. A plugin is missing on, or can't run on, the window's host;
  // the details travel as `AppErrorDetails`.
  | "PLUGIN_NOT_ON_HOST"
  | "PLUGIN_INCOMPATIBLE"
  // A plugin action returned a result its own `resultSchema` rejects. Crosses
  // to the renderer so the dispatch reports it as the built-in code does.
  | "RESULT_VALIDATION_ERROR"
  // The link to the window's host is down. For a mutation this is an unknown
  // outcome, not a failure: resolve it through the operation id.
  | "HOST_DISCONNECTED"
  | "OUTCOME_UNKNOWN"
  | "HOST_VERSION_MISMATCH"
  // A host's port couldn't be forwarded to the same port here: something on
  // this machine, or another forward, already has it.
  | "PORT_IN_USE"
  // A host's settings changed after the copy to it was previewed; it applies
  // nothing and asks for a fresh preview rather than write over the change.
  | "SETTINGS_PREVIEW_STALE"
  // A file changed between the confirm that previewed a discard and the
  // discard itself; nothing is touched and the confirm asks again (#15122).
  | "FILE_CHANGED_SINCE_REVIEW"
  // Another git process holds the worktree's index lock. Classified in main,
  // before the packaged sanitiser scrubs the lock's path out of the message.
  | "GIT_INDEX_LOCKED"
  // The host's last settings copy was replaced or already undone since the
  // page showed it; nothing is undone and the page refreshes to see why.
  | "SETTINGS_COPY_UNDO_STALE"
  // ssh reached the host, but Daintree there isn't running in Host mode.
  | "HOST_MODE_OFF"
  // ssh reached the host and couldn't log in: authentication or the host key
  // failed. Trying again finds the same until it is fixed outside Daintree.
  | "HOST_SSH_ACCESS_DENIED"
  // The link stopped retrying for something other than ssh or Host mode: a WSL
  // distribution that isn't there, a connection this machine can't use as set up.
  | "HOST_CONNECTION_UNUSABLE"
  // An action that is inherently UI (focus a panel, open a dialog) was
  // dispatched with no frontend attached to the host.
  | "NO_FRONTEND_ATTACHED"
  // A channel reached a host over the link that has no host-side meaning.
  | "CHANNEL_NOT_REMOTABLE"
  // The window's host refused a channel its build doesn't have, while its build
  // differs from this machine's. The link stays up; only that call fails.
  | "HOST_BUILD_SKEW"
  // Another frontend holds the drive lease for this project.
  | "DRIVEN_ELSEWHERE"
  // A send meant for an agent's prompt was refused: the agent was observed
  // waiting on a choice dialog, which would take the text (#16209).
  | "TERMINAL_CHOICE_DIALOG"
  // An agent launch that requires a plugin's agent tools was refused because
  // they couldn't be handed over; the per-plugin states travel as details.
  | "REQUIRED_PLUGIN_TOOLS_UNAVAILABLE"
  // The project's repository is still being cloned, or its clone ended without
  // a checkout: there is no folder to start a terminal or load worktrees in.
  | "PROJECT_NOT_READY"
  | "INTERNAL";
