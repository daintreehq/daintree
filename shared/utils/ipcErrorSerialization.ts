import type { SerializedError, IpcSuccessEnvelope, IpcErrorEnvelope } from "../types/ipc/errors.js";
import type { AppErrorDetails, CachedViewReleaseBlock } from "../types/appError.js";
import {
  REQUIRED_PLUGIN_TOOLS_STATES,
  type RequiredPluginToolStatus,
  type RequiredPluginToolsState,
} from "../types/ipc/pluginAgentMcp.js";
import type { HostPlatform, PluginIncompatibleReason } from "../types/remoteHosts.js";

/**
 * A serialized error that may carry `AppError.details`: allowlisted structured
 * data that, unlike `context`, survives the packaged-build strip.
 */
export type SerializedAppError = SerializedError & { details?: AppErrorDetails };

const KNOWN_ERROR_KEYS = new Set([
  "name",
  "message",
  "stack",
  "code",
  "userMessage",
  "gitReason",
  "reason",
  "leaseSha",
  "branchName",
  "errno",
  "syscall",
  "path",
  "context",
  "details",
  "cause",
  "errors",
]);

// `Error.isError` reads the [[ErrorData]] internal slot, so it recognizes an
// Error from any realm. Feature-checked rather than assumed: it is recent
// enough that the CI runtime does not have it, and this must not quietly become
// a no-op there — hence the `Object.prototype.toString` fallback below.
const nativeIsError = (Error as unknown as { isError?: (value: unknown) => boolean }).isError;

/**
 * True when `value` is an Error, including one constructed in another realm.
 *
 * Realms matter here: each has its own `Error.prototype`, so `instanceof` says
 * no to an error that arrived from a utility process or the preload's isolated
 * world — precisely the errors most worth reporting. `Object.prototype.toString`
 * consults the same internal slot `Error.isError` does and is available
 * everywhere, so detection does not depend on the runtime being new enough.
 *
 * Never throws. `instanceof` runs a Proxy's `getPrototypeOf` trap and the
 * `toString` path can trip a `get` trap, so a hostile — or merely unusual —
 * context value must not turn a log call into the exception it was reporting.
 */
export function isErrorLike(value: unknown): value is Error {
  if (typeof nativeIsError === "function" && nativeIsError(value)) return true;
  try {
    if (value instanceof Error) return true;
    return Object.prototype.toString.call(value) === "[object Error]";
  } catch {
    return false;
  }
}

function sanitizeCloneValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null) return null;

  const valueType = typeof value;
  if (
    valueType === "string" ||
    valueType === "number" ||
    valueType === "boolean" ||
    valueType === "bigint"
  ) {
    return value;
  }

  if (valueType === "undefined" || valueType === "function" || valueType === "symbol") {
    return undefined;
  }

  if (isErrorLike(value)) {
    return serializeError(value, seen);
  }

  if (typeof value !== "object") {
    return String(value);
  }

  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => {
      const sanitized = sanitizeCloneValue(item, seen);
      return sanitized === undefined ? null : sanitized;
    });
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return String(value);
  }

  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const sanitized = sanitizeCloneValue(child, seen);
    if (sanitized !== undefined) {
      result[key] = sanitized;
    }
  }
  return result;
}

const HOST_PLATFORMS: ReadonlySet<string> = new Set<HostPlatform>(["darwin", "linux"]);
const MAX_DETAIL_STRING_LENGTH = 256;
const MAX_DETAIL_LIST_LENGTH = 32;
const REQUIRED_PLUGIN_TOOLS_STATE_SET: ReadonlySet<string> = new Set(REQUIRED_PLUGIN_TOOLS_STATES);

function pickDetailString(value: unknown): string | undefined {
  return typeof value === "string" ? value.slice(0, MAX_DETAIL_STRING_LENGTH) : undefined;
}

function pickHostPlatform(value: unknown): HostPlatform | undefined {
  return typeof value === "string" && HOST_PLATFORMS.has(value)
    ? (value as HostPlatform)
    : undefined;
}

function pickIncompatibleReason(value: unknown): PluginIncompatibleReason | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  switch (raw.kind) {
    case "engine": {
      const required = pickDetailString(raw.required);
      const hostVersion = pickDetailString(raw.hostVersion);
      if (required === undefined || hostVersion === undefined) return undefined;
      return { kind: "engine", required, hostVersion };
    }
    case "platform": {
      const hostPlatform = pickHostPlatform(raw.hostPlatform);
      if (hostPlatform === undefined || !Array.isArray(raw.supported)) return undefined;
      const supported: HostPlatform[] = [];
      for (const entry of raw.supported.slice(0, MAX_DETAIL_LIST_LENGTH)) {
        const platform = pickHostPlatform(entry);
        if (platform === undefined) return undefined;
        supported.push(platform);
      }
      return { kind: "platform", hostPlatform, supported };
    }
    case "remote-unsupported":
      return { kind: "remote-unsupported" };
    case "untrusted":
      return { kind: "untrusted" };
    case "unconfigured": {
      if (!Array.isArray(raw.missing)) return undefined;
      const missing: string[] = [];
      for (const entry of raw.missing.slice(0, MAX_DETAIL_LIST_LENGTH)) {
        const name = pickDetailString(entry);
        if (name === undefined) return undefined;
        missing.push(name);
      }
      return { kind: "unconfigured", missing };
    }
    default:
      return undefined;
  }
}

/**
 * `details` survives the packaged-build strip and crosses the link and the
 * contextBridge, so it is rebuilt field by field from the `AppErrorDetails`
 * union rather than copied: anything that is not exactly a recognised variant
 * is dropped, and unknown fields never ride along.
 */
function pickRequiredPluginTools(value: unknown): RequiredPluginToolStatus[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const tools: RequiredPluginToolStatus[] = [];
  for (const entry of value.slice(0, MAX_DETAIL_LIST_LENGTH)) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return undefined;
    const raw = entry as Record<string, unknown>;
    const pluginInstanceId = pickDetailString(raw.pluginInstanceId);
    const pluginDisplayName = pickDetailString(raw.pluginDisplayName);
    const state = raw.state;
    if (
      pluginInstanceId === undefined ||
      pluginDisplayName === undefined ||
      typeof state !== "string" ||
      !REQUIRED_PLUGIN_TOOLS_STATE_SET.has(state)
    ) {
      return undefined;
    }
    tools.push({ pluginInstanceId, pluginDisplayName, state: state as RequiredPluginToolsState });
  }
  return tools;
}

const CACHED_VIEW_RELEASE_BLOCKS: ReadonlySet<string> = new Set<CachedViewReleaseBlock>([
  "assistant",
  "unsaved-work",
  "mcp",
  "flush",
  "dictation",
  "worktree-creation",
  "unavailable",
]);

export function pickAppErrorDetails(value: unknown): AppErrorDetails | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.code === "PROJECT_HELD_ELSEWHERE") {
    const { reason, showable } = raw;
    if (typeof reason !== "string" || !CACHED_VIEW_RELEASE_BLOCKS.has(reason)) return undefined;
    if (typeof showable !== "boolean") return undefined;
    return {
      code: "PROJECT_HELD_ELSEWHERE",
      reason: reason as CachedViewReleaseBlock,
      showable,
    };
  }
  if (raw.code === "REQUIRED_PLUGIN_TOOLS_UNAVAILABLE") {
    const tools = pickRequiredPluginTools(raw.tools);
    return tools === undefined ? undefined : { code: "REQUIRED_PLUGIN_TOOLS_UNAVAILABLE", tools };
  }
  if (raw.code === "FILE_TOO_LARGE") {
    const { sizeBytes, pathIsCanonical } = raw;
    if (typeof sizeBytes !== "number" || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
      return undefined;
    }
    return {
      code: "FILE_TOO_LARGE",
      sizeBytes,
      ...(pathIsCanonical === true && { pathIsCanonical: true }),
    };
  }
  if (raw.code === "HOST_RECONNECT_NEEDED") return { code: "HOST_RECONNECT_NEEDED" };
  if (raw.code === "HOST_SWITCH_ON_SCREEN") {
    const switchId = pickDetailString(raw.switchId);
    return switchId === undefined ? undefined : { code: "HOST_SWITCH_ON_SCREEN", switchId };
  }
  const pluginId = pickDetailString(raw.pluginId);
  const hostId = pickDetailString(raw.hostId);
  if (pluginId === undefined || hostId === undefined) return undefined;
  if (raw.code === "PLUGIN_NOT_ON_HOST") {
    return { code: "PLUGIN_NOT_ON_HOST", pluginId, hostId };
  }
  if (raw.code !== "PLUGIN_INCOMPATIBLE") return undefined;
  const reason = pickIncompatibleReason(raw.reason);
  if (reason === undefined) return undefined;
  return { code: "PLUGIN_INCOMPATIBLE", pluginId, hostId, reason };
}

export function serializeError(error: unknown, seen = new WeakSet<object>()): SerializedAppError {
  if (error === null || error === undefined) {
    return { name: "Error", message: String(error) };
  }

  if (typeof error !== "object") {
    return { name: "Error", message: String(error) };
  }

  if (seen.has(error)) {
    return { name: "Error", message: "[Circular]" };
  }
  seen.add(error);

  const err = error as Record<string, unknown>;
  const serialized: SerializedAppError = {
    name: typeof err.name === "string" ? err.name : "Error",
    message: typeof err.message === "string" ? err.message : String(error),
  };

  if (typeof err.stack === "string") serialized.stack = err.stack;
  if (typeof err.code === "string") serialized.code = err.code;
  if (typeof err.userMessage === "string") serialized.userMessage = err.userMessage;
  // GitOperationError exposes `reason`; promote to a top-level `gitReason`
  // field on the wire so it survives the packaged-build strip.
  if (typeof err.gitReason === "string") {
    serialized.gitReason = err.gitReason as SerializedError["gitReason"];
  } else if (typeof err.reason === "string") {
    serialized.gitReason = err.reason as SerializedError["gitReason"];
  }
  if (typeof err.leaseSha === "string") serialized.leaseSha = err.leaseSha;
  if (typeof err.branchName === "string") serialized.branchName = err.branchName;
  if (typeof err.errno === "number") serialized.errno = err.errno;
  if (typeof err.syscall === "string") serialized.syscall = err.syscall;
  if (typeof err.path === "string") serialized.path = err.path;

  if (err.context !== undefined && typeof err.context === "object" && err.context !== null) {
    const context = sanitizeCloneValue(err.context, seen);
    if (context !== undefined && typeof context === "object" && context !== null) {
      serialized.context = context as Record<string, unknown>;
    }
  }

  const details = pickAppErrorDetails(err.details);
  if (details !== undefined) serialized.details = details;

  if (err.cause !== undefined && err.cause !== null && typeof err.cause === "object") {
    serialized.cause = serializeError(err.cause, seen);
  }

  const properties: Record<string, unknown> = {};
  let hasProperties = false;

  // `AggregateError.prototype.errors` is an own but NON-enumerable property, so
  // the `Object.keys` walk below never reaches it and every aggregated failure
  // would be dropped. Handled here (and listed in `KNOWN_ERROR_KEYS` so the
  // walk skips it) because `sanitizeCloneValue` shares the `seen` set — a
  // second visit to the same array would serialize as "[Circular]". Carried in
  // the `properties` bag rather than a new top-level field so `SerializedError`
  // and the packaged-build strip in `electron/setup/security.ts` are unchanged.
  // Read once: a getter could answer differently on a second access, and
  // `sanitizeCloneValue` shares `seen`, so a second visit to the same array
  // would serialize as "[Circular]".
  const aggregateMembers = err.errors;
  if (aggregateMembers !== undefined) {
    const aggregated = sanitizeCloneValue(aggregateMembers, seen);
    if (aggregated !== undefined) {
      properties.errors = aggregated;
      hasProperties = true;
    }
  }

  for (const key of Object.keys(err)) {
    if (KNOWN_ERROR_KEYS.has(key)) continue;
    const val = err[key];
    const sanitized = sanitizeCloneValue(val, seen);
    if (sanitized !== undefined) {
      properties[key] = sanitized;
      hasProperties = true;
    }
  }
  if (hasProperties) serialized.properties = properties;

  return serialized;
}

export function deserializeError(serialized: SerializedAppError): Error {
  const error = new Error(serialized.message);
  error.name = serialized.name;

  if (serialized.stack !== undefined) error.stack = serialized.stack;
  if (serialized.code !== undefined) (error as NodeJS.ErrnoException).code = serialized.code;
  if (serialized.userMessage !== undefined) {
    (error as unknown as Record<string, unknown>).userMessage = serialized.userMessage;
  }
  if (serialized.gitReason !== undefined) {
    (error as unknown as Record<string, unknown>).gitReason = serialized.gitReason;
  }
  if (serialized.leaseSha !== undefined) {
    (error as unknown as Record<string, unknown>).leaseSha = serialized.leaseSha;
  }
  if (serialized.branchName !== undefined) {
    (error as unknown as Record<string, unknown>).branchName = serialized.branchName;
  }
  if (serialized.correlationId !== undefined) {
    (error as unknown as Record<string, unknown>).correlationId = serialized.correlationId;
  }
  if (serialized.errno !== undefined) (error as NodeJS.ErrnoException).errno = serialized.errno;
  if (serialized.syscall !== undefined)
    (error as NodeJS.ErrnoException).syscall = serialized.syscall;
  if (serialized.path !== undefined) (error as NodeJS.ErrnoException).path = serialized.path;

  if (serialized.context !== undefined) {
    (error as unknown as Record<string, unknown>).context = serialized.context;
  }

  const details = pickAppErrorDetails(serialized.details);
  if (details !== undefined) {
    (error as unknown as Record<string, unknown>).details = details;
  }

  if (serialized.cause !== undefined) {
    error.cause = deserializeError(serialized.cause);
  }

  if (serialized.properties !== undefined) {
    for (const [key, val] of Object.entries(serialized.properties)) {
      (error as unknown as Record<string, unknown>)[key] = val;
    }
  }

  return error;
}

export function wrapSuccess<T>(data: T): IpcSuccessEnvelope<T> {
  return { __daintreeIpcEnvelope: true, ok: true, data };
}

export function wrapError(error: unknown): IpcErrorEnvelope {
  return { __daintreeIpcEnvelope: true, ok: false, error: serializeError(error) };
}
