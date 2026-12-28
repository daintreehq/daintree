import type { ReactNode } from "react";
import { setPermanentFallbackHandler } from "@/store/persistence/safeStorage";
import {
  useNotificationStore,
  type NotificationPriority,
  type NotificationType,
  type NotificationAction,
  type NotificationPlacement,
  type NotificationProgress,
} from "@/store/notificationStore";
import {
  useNotificationHistoryStore,
  getEntriesByCorrelationId,
  type NotificationHistoryAction,
} from "@/store/slices/notificationHistorySlice";
import { shouldReToast } from "@/lib/notificationSeverity";
import { useNotificationSettingsStore } from "@/store/notificationSettingsStore";
import { useAnnouncerStore } from "@/store/accessibilityAnnouncerStore";
import { isScheduledQuietNow, nextOccurrenceTimestamp } from "@shared/utils/quietHours";
import { normalizeForDedup } from "@shared/utils/normalizeErrorMessage";
import { UNDO_ACTION_LABEL } from "@/lib/undoToast";
import { worktreeNameFromId } from "@/lib/notificationSourceLabel";
import { isScreenLocked, subscribeScreenLock } from "@/lib/powerPolicyState";
import type { ErrorRetryability, ErrorType } from "@/store/errorStore";
import type { NotificationSettings } from "@shared/types/ipc/api";
import type { NotificationPluginSource } from "@shared/types/ipc/maps";

/**
 * Closed union of routing-relevant notification domains. Kept closed (not
 * widened with `(string & {})`) on purpose: this is an internal taxonomy, not a
 * plugin extension point, so the closed union buys compile-time completeness
 * checks on `EVENT_POLICY` and `EVENT_KIND_LABEL`. The first four are the
 * historical sound/silence kinds; the rest classify the higher-traffic
 * notification sources so `notify()` can resolve routing defaults centrally.
 */
export type NotificationEventKind =
  | "completed"
  | "waiting"
  | "workingPulse"
  | "uiFeedback"
  | "agent"
  | "git"
  | "host"
  | "systemMemory"
  | "recovery"
  | "settings"
  | "connectivity";

/**
 * Baseline interruption level a kind warrants, independent of the per-call
 * `type`. Maps to a default `priority` (see `INTERRUPTION_TO_PRIORITY`):
 * `passive` → inbox-only, `active` → toast-when-focused, `time-sensitive` →
 * toast + bypass the startup quiet gate, `critical` → toast + OS-native banner.
 */
export type EventInterruption = "passive" | "active" | "time-sensitive" | "critical";

/**
 * Declarative routing policy for a notification kind. `notify()` consults this
 * manifest at dispatch time to fill routing defaults the caller didn't set —
 * explicit fields on the payload always win. Replaces the per-call-site
 * four-question checklist with a single typed source of truth.
 */
export interface EventPolicy {
  /** Baseline interruption level → resolved `priority` (+ `urgent` when time-sensitive). */
  baseInterruption: EventInterruption;
  /**
   * Preferred delivery surface. `"auto"` keeps the default priority routing;
   * `"grid-bar"` pins the signal inline. Limited to real `NotificationPlacement`
   * values — `"toast"`/`"inbox"`/`"frame"` are not standalone placements.
   */
  preferredSurface: "grid-bar" | "auto";
  /** Default auto-dismiss (ms) when the caller omits `duration`; falls through to `TOAST_DURATION[type]`. */
  defaultDurationMs?: number;
  /** Persisted user-facing toggle that silences this kind, when one exists. */
  userOverrideKey?: keyof NotificationSettings;
}

export const EVENT_POLICY: Record<NotificationEventKind, EventPolicy> = {
  completed: {
    baseInterruption: "active",
    preferredSurface: "auto",
    userOverrideKey: "completedEnabled",
  },
  waiting: {
    baseInterruption: "active",
    preferredSurface: "auto",
    userOverrideKey: "waitingEnabled",
  },
  workingPulse: {
    baseInterruption: "passive",
    preferredSurface: "auto",
    userOverrideKey: "workingPulseEnabled",
  },
  uiFeedback: {
    baseInterruption: "passive",
    preferredSurface: "auto",
    userOverrideKey: "uiFeedbackSoundEnabled",
  },
  agent: {
    baseInterruption: "active",
    preferredSurface: "auto",
  },
  git: {
    baseInterruption: "active",
    preferredSurface: "auto",
    // Git operation confirmations are brief — shorter than the per-type default.
    defaultDurationMs: 6000,
  },
  host: {
    baseInterruption: "time-sensitive",
    preferredSurface: "auto",
  },
  // Apart from "host" so silencing it takes nothing else with it (#18584).
  // Interrupts at the critical level only, which quiet hours still hold.
  systemMemory: {
    baseInterruption: "active",
    preferredSurface: "auto",
    userOverrideKey: "systemMemoryEnabled",
  },
  recovery: {
    baseInterruption: "active",
    preferredSurface: "auto",
  },
  settings: {
    baseInterruption: "passive",
    preferredSurface: "auto",
  },
  connectivity: {
    baseInterruption: "active",
    preferredSurface: "auto",
  },
};

/**
 * Per-kind persisted silence toggle, derived from `EVENT_POLICY` so the
 * manifest stays the single source of truth. Partial: kinds without a
 * user-facing setting (the routing-only domains) are absent — consumers must
 * guard for `undefined`.
 */
export const EVENT_KIND_TO_SETTING_KEY: Partial<
  Record<NotificationEventKind, keyof NotificationSettings>
> = Object.fromEntries(
  (Object.entries(EVENT_POLICY) as [NotificationEventKind, EventPolicy][])
    .filter((entry) => entry[1].userOverrideKey !== undefined)
    .map(([kind, policy]) => [kind, policy.userOverrideKey])
) as Partial<Record<NotificationEventKind, keyof NotificationSettings>>;

export const EVENT_KIND_LABEL: Record<NotificationEventKind, string> = {
  completed: "finished notifications",
  waiting: "waiting notifications",
  workingPulse: "working pulse sound",
  uiFeedback: "UI feedback sounds",
  agent: "agent notifications",
  git: "git notifications",
  host: "system notifications",
  systemMemory: "memory notices",
  recovery: "recovery notifications",
  settings: "settings notifications",
  connectivity: "connection notifications",
};

export type SilenceableEventKind =
  | "completed"
  | "waiting"
  | "workingPulse"
  | "uiFeedback"
  | "systemMemory";

/**
 * True only for kinds backed by a persisted user-override setting, i.e. the
 * ones `project.silenceNotificationKind` accepts. Routing-only kinds ("git",
 * "host", ...) pass `NotificationEventKind` but have nothing to silence.
 */
const SILENCEABLE_EVENT_KINDS: ReadonlySet<string> = new Set(
  Object.keys(EVENT_KIND_TO_SETTING_KEY)
);

export function isSilenceableEventKind(v: string | undefined): v is SilenceableEventKind {
  return v !== undefined && SILENCEABLE_EVENT_KINDS.has(v);
}

/** Kinds whose setting is app-wide: a project can't override them, so none is offered or saved. */
export function isGlobalOnlyEventKind(kind: NotificationEventKind): boolean {
  return kind === "uiFeedback" || kind === "systemMemory";
}

const INTERRUPTION_TO_PRIORITY: Record<EventInterruption, NotificationPriority> = {
  passive: "low",
  active: "high",
  "time-sensitive": "high",
  critical: "watch",
};

/**
 * Fills routing defaults (priority, urgent, placement) from `EVENT_POLICY` for
 * the payload's `context.eventKind`. Only gaps are filled — any field the
 * caller set explicitly is preserved. Returns a new object; never mutates.
 * `duration` is resolved separately in `notify()` so the sticky-action default
 * can still win over a policy's `defaultDurationMs`.
 */
function resolveEventPolicyDefaults<T extends NotifyPayload>(payload: T): T {
  const eventKind = payload.context?.eventKind;
  if (!eventKind) return payload;
  const policy = EVENT_POLICY[eventKind];
  if (!policy) return payload;

  let next: T = payload;
  if (next.priority === undefined) {
    next = { ...next, priority: INTERRUPTION_TO_PRIORITY[policy.baseInterruption] };
  }
  if (
    next.urgent === undefined &&
    (policy.baseInterruption === "time-sensitive" || policy.baseInterruption === "critical")
  ) {
    next = { ...next, urgent: true };
  }
  if (next.placement === undefined && policy.preferredSurface !== "auto") {
    next = { ...next, placement: policy.preferredSurface };
  }
  return next;
}

/**
 * Default auto-dismiss durations (ms) by notification type.
 *
 * Tuned toward the published industry midpoint rather than the high end.
 * Surveyed defaults: Material Design 3 4s (short) / 10s (long), IBM Carbon 5s,
 * Shopify Polaris 5s, Apple HIG 5s, Adobe Spectrum 5s (React) / 6s (Web
 * Components a11y minimum), Microsoft Fluent 2 7s, Atlassian AutoDismissFlag
 * 8s. The cluster centres on 5–8s, so:
 *   - error/warning 8s — Atlassian's ceiling; the types where users most need
 *     reading time, kept at the top of the range rather than above it.
 *   - info 6s — Spectrum Web Components' accessibility minimum.
 *   - success 5s — the cross-system consensus for confirmations.
 * When a toast fires, the persistent inbox is the WCAG 2.2.1 conforming
 * alternative — users who miss a toast can always recover it from the
 * notification center. When no toast is shown (priority "low"), the inbox is
 * the primary channel and carries no compliance load.
 *
 * Action-bearing toasts override this to `0` (sticky) so the action remains
 * available; explicit `duration` on the payload always wins.
 */
export const TOAST_DURATION: Record<NotificationType, number> = {
  error: 8000,
  warning: 8000,
  success: 5000,
  info: 6000,
};

function carriesUndo(payload: Pick<NotifyPayloadBase, "action" | "actions">): boolean {
  if (payload.action?.label === UNDO_ACTION_LABEL) return true;
  return payload.actions?.some((a) => a.label === UNDO_ACTION_LABEL) ?? false;
}

interface CoalesceOptionsBase {
  key: string;
  windowMs?: number;
  buildTitle?: (count: number) => string | undefined;
  buildAction?: (count: number) => NotificationAction | undefined;
}

/**
 * Mirrors the `NotifyPayload` discriminated union for the coalesce patch path:
 * a string `buildMessage` keeps `buildInboxMessage` optional, but a ReactNode
 * `buildMessage` MUST be paired with a `buildInboxMessage` so the coalesced
 * inbox row still carries plain-text content. Without this, a future caller
 * with a rich `buildMessage` would silently overwrite the live notification's
 * `inboxMessage` with `undefined` on coalesce.
 */
export type CoalesceOptions = CoalesceOptionsBase &
  (
    | {
        buildMessage: (count: number) => string;
        buildInboxMessage?: (count: number) => string | undefined;
      }
    | {
        buildMessage: (count: number) => Exclude<ReactNode, string>;
        buildInboxMessage: (count: number) => string | undefined;
      }
  );

/**
 * Fields shared by every `notify()` payload, regardless of message shape.
 * Split out so the discriminated union on `message`/`inboxMessage` (see
 * `NotifyPayload`) doesn't have to repeat them.
 */
interface NotifyPayloadBase {
  type: NotificationType;
  title?: string;
  duration?: number;
  action?: NotificationAction;
  actions?: NotificationAction[];
  placement?: NotificationPlacement;
  progress?: NotificationProgress;
  /**
   * Controls routing:
   * - "high" (default): toast when focused, history only when blurred
   * - "low": history inbox only — never shown as toast or OS notification
   * - "watch": always shows both in-app toast and OS native notification
   */
  priority?: NotificationPriority;
  /** Groups related notifications into a thread in the notification center */
  correlationId?: string;
  /**
   * Logical pairing key. When a later `notify()` carries the same
   * `supersedeKey`, the prior non-archived inbox entry with that key is
   * archived automatically — used for resolving-event pairs like
   * "disconnected" → "reconnected" so the inbox doesn't accumulate stale
   * stateful rows. Independent of `correlationId`: `correlationId` threads
   * conversational entries; `supersedeKey` retires them.
   */
  supersedeKey?: string;
  /**
   * Exact id of a prior inbox entry to archive when this one is added.
   * Takes precedence over `supersedeKey`. No-op when the target is missing
   * or already archived.
   */
  supersedes?: string;
  /**
   * The inbox row's id, for an event every project view hears at once (a host
   * broadcast). Each view files it under this id, so their writes merge into
   * one row and a view already holding it files no second one; only the
   * focused view toasts, as for any notification. Names the one event, never
   * its kind. A rate-limited one keeps its own row rather than joining a
   * summary row, which every other view's copy would duplicate.
   */
  historyId?: string;
  /**
   * Replace an earlier notification with the same key: its live toast is
   * dismissed and, unless `supersedeKey` says otherwise, its inbox row is
   * retired. Unlike `coalesce` there is no window and no count — the new one
   * stands alone. Retirement happens whether or not the new one toasts.
   */
  replaceKey?: string;
  /** When set, rapidly fired notifications with the same key coalesce into a single updating toast */
  coalesce?: CoalesceOptions;
  /**
   * Per-source rate-limit bucket key. When the same key fires more than
   * RATE_LIMIT_MAX_TOKENS toasts within RATE_LIMIT_REFILL_MS × MAX_TOKENS,
   * overflow is redirected to a single in-place summary inbox row instead of
   * the toaster. Distinct from `coalesce.key`: coalesce collapses bursts into
   * a single updating toast over a short window (~2s); `rateLimitKey` drops
   * the would-be toast entirely and aggregates the missed signal into an
   * inbox summary, catching slow-dripping noisy producers that sit outside
   * the coalesce window. Falls back to `correlationId`, then
   * `context.projectId`, then `<context.worktreeId>:<type>`, then `type`.
   * Printed as the source in the overflow summary unless `rateLimitLabel`
   * names it.
   */
  rateLimitKey?: string;
  /**
   * How the overflow summary names a `rateLimitKey` source, for a key that is
   * an internal id (a plugin's instance key). Never part of the bucket's
   * identity: two sources may share a label.
   */
  rateLimitLabel?: string;
  /** When false, the history entry exists but does not increment the unread badge. Defaults to true. */
  countable?: boolean;
  /**
   * When true, the notification is shown as a toast only — no history entry is
   * written and no unread badge increments. Use only for news the user can't
   * see for themselves that isn't worth keeping. Never confirm the user's own
   * action when its result is already on screen (a delete, an import, a save to
   * a destination they chose): the change is the confirmation. Stronger than `countable: false`, which still
   * writes the entry; `transient` skips the inbox entirely.
   */
  transient?: boolean;
  /**
   * When true, the notification bypasses quiet hours (scheduled and the startup
   * quiet period) and the per-source rate limit. Defaults to true for a toast
   * carrying an Undo action: the user just made the change, and an Undo held
   * back until quiet hours end would expire unseen. Pass `false` to opt out.
   */
  urgent?: boolean;
  /**
   * Opt in to active-context suppression: when the `context.panelId` (or, with
   * no panel, `context.worktreeId`) is on screen in a focused window, a
   * high-priority toast is held back and recorded as seen, then promoted if the
   * user navigates away within the grace window. Only for events the origin
   * surface already shows inline (agent state, a crash banner) — never for the
   * result of something the user just did. Ignored for `transient` payloads,
   * which have no inbox entry to fall back to.
   */
  suppressWhenOriginVisible?: boolean;
  /**
   * Set when main already judged this event from another host by this
   * machine's notification settings (on/off, quiet hours, #14701), with an
   * older host's own quiet verdict folded in. A view's settings mirror can lag
   * a change, so it doesn't decide again: only this screen's focus and session
   * mute still apply. `quiet` routes it to the inbox, as quiet hours would for
   * a local event.
   */
  sourceHostPolicy?: { quiet: boolean };
  /**
   * Main already paged for this with a native banner, finding no window
   * focused. It routes as it would in a blurred window, so one focused while
   * it was on its way doesn't toast it as well.
   */
  pagedNatively?: boolean;
  /** Fires exactly once when the user explicitly dismisses the toast via the close or action button */
  onDismiss?: () => void;
  /**
   * Origin context — the address of what the notification is about. Surfaces
   * contextual affordances (e.g. "Mute project notifications", "Go to source")
   * and groups the inbox row under its worktree. Propagated to both the active
   * notification and the history entry. An address never changes delivery on
   * its own; see `suppressWhenOriginVisible`.
   */
  context?: {
    projectId?: string;
    worktreeId?: string;
    panelId?: string;
    /** When set, per-kind silence affordances are surfaced on the toast and notification center kebab. */
    eventKind?: NotificationEventKind;
    /**
     * The other machine this came from, for a host the window isn't showing.
     * Its project ids mean nothing here, so the host's name is the source.
     */
    hostName?: string;
    /**
     * The plugin that raised it, set by main from the plugin's own binding.
     * Names the plugin in the row's source and offers "Silence <Plugin>".
     */
    plugin?: NotificationPluginSource;
  };
}

/**
 * Public payload accepted by `notify()`. The message/inboxMessage pair is a
 * discriminated union: a `string` message keeps `inboxMessage` optional, but a
 * `ReactNode` message MUST carry a plain-text `inboxMessage` so the persistent
 * inbox row (the WCAG 2.2.1 conforming alternative for the time-limited toast)
 * isn't silently dropped. Enforced at the type level — `notify({ message:
 * <span/> })` without `inboxMessage` is a compile error.
 */
export type NotifyPayload = NotifyPayloadBase &
  (
    | {
        /** Display message — plain string. The string itself is reused as the inbox row text when `inboxMessage` is omitted. */
        message: string;
        /** Optional override for the inbox row text. Defaults to the string `message` when omitted. */
        inboxMessage?: string;
      }
    | {
        /** Display message — rich ReactNode for toast content. Cannot be reused for the inbox, so `inboxMessage` is required. */
        message: Exclude<ReactNode, string>;
        /** Plain-text fallback used as the inbox row text. Required when `message` is a ReactNode. */
        inboxMessage: string;
      }
  );

interface CoalesceEntry {
  id: string;
  expiresAt: number;
  count: number;
}

const _activeCoalesced = new Map<string, CoalesceEntry>();

// Match the 200-entry cap on the sibling `_escalationTrackers` /
// `_rateLimitBuckets` maps. In practice only a handful of static coalesce keys
// are live, but the map was add-only with no upper bound (#10842).
const ACTIVE_COALESCED_MAX_ENTRIES = 200;

export function _resetCoalesceMap(): void {
  _activeCoalesced.clear();
}

/** Test-only: observe the bounded coalesce map's current size. */
export function _getActiveCoalescedSizeForTest(): number {
  return _activeCoalesced.size;
}

// Bound `_activeCoalesced`. First drop entries whose window has already
// elapsed (a coalesced entry is dead once `expiresAt` passes), then, if still
// over the cap, evict the soonest-to-expire entries. Sort key is `expiresAt`,
// not last-activity: coalesce windows are time-bounded, so the entries closest
// to expiry are the least useful to keep. `protectKey` is the entry the caller
// just set — it must never be evicted by its own prune pass, even when it has
// the smallest `expiresAt` (a short coalesce window), or the very next call for
// that key would spawn a duplicate toast instead of coalescing.
function pruneCoalesceMap(now: number, protectKey?: string): void {
  for (const [key, entry] of _activeCoalesced) {
    if (key !== protectKey && entry.expiresAt <= now) _activeCoalesced.delete(key);
  }
  if (_activeCoalesced.size <= ACTIVE_COALESCED_MAX_ENTRIES) return;

  const candidates = Array.from(_activeCoalesced.entries()).filter(([key]) => key !== protectKey);
  candidates.sort((a, b) => a[1].expiresAt - b[1].expiresAt);

  const removeCount = _activeCoalesced.size - ACTIVE_COALESCED_MAX_ENTRIES;
  for (const [key] of candidates.slice(0, removeCount)) {
    _activeCoalesced.delete(key);
  }
}

// ── active-context suppression ──────────────────────────────────────────────
//
// When a focused, high-priority notification that opted in with
// `suppressWhenOriginVisible` originates from a surface the user is already
// looking at (its `context.panelId`, else its `context.worktreeId`), the
// toast is suppressed and the event is recorded only in the inbox. A 500ms grace window catches navigate-away races: if
// the user moves to a different surface before the timer expires, the
// suppressed event is promoted to a real toast so the missed signal still
// reaches them.

export interface ActiveContextAccessors {
  getActiveWorktreeId: () => string | null;
  getFocusedPanelId: () => string | null;
  /** Subscribes to changes in either active worktree or focused panel. Returns an unsubscribe. */
  subscribeActiveContext: (cb: () => void) => () => void;
}

let _activeContextAccessors: ActiveContextAccessors | null = null;

export function setActiveContextAccessors(accessors: ActiveContextAccessors): void {
  _activeContextAccessors = accessors;
}

export function _resetActiveContextAccessorsForTest(): void {
  _activeContextAccessors = null;
}

const SUPPRESS_GRACE_MS = 500;

interface PendingSuppressedEntry {
  timerId: ReturnType<typeof setTimeout>;
  unsub: () => void;
}

const _pendingSuppressed = new Map<string, PendingSuppressedEntry>();

export function _resetPendingSuppressedForTest(): void {
  for (const entry of _pendingSuppressed.values()) {
    clearTimeout(entry.timerId);
    entry.unsub();
  }
  _pendingSuppressed.clear();
}

/**
 * Whether anyone can be looking at this window. A locked screen fires no blur,
 * so focus alone keeps answering yes on one (#14885).
 */
export function isWindowAttended(): boolean {
  if (isScreenLocked()) return false;
  return typeof document === "undefined" || document.hasFocus();
}

function isOriginSurfaceVisible(context: NotifyPayload["context"]): boolean {
  if (!context) return false;
  if (!_activeContextAccessors) return false;
  if (!isWindowAttended()) return false;

  // A panel address is the narrower surface: its worktree being active doesn't
  // put that panel on screen, so the worktree only decides when no panel is named.
  if (context.panelId) {
    return _activeContextAccessors.getFocusedPanelId() === context.panelId;
  }
  if (context.worktreeId) {
    return _activeContextAccessors.getActiveWorktreeId() === context.worktreeId;
  }
  // `projectId` alone is not a surface — a project can have many worktrees.
  return false;
}

// ── transient error escalation ──────────────────────────────────────────────
//
// Transient errors (EBUSY, EAGAIN, ETIMEDOUT, ECONNRESET, ENOTFOUND) are
// routed to priority "low" by default (history-only, no toast). When the same
// error repeats beyond a threshold within a time window, we escalate the next
// instance to priority "high" so the user gets a toast. Escalation is one-shot
// per group with a 60-minute cooldown to avoid toast storms.

interface EscalationTracker {
  count: number;
  firstAt: number;
  lastAt: number;
  escalated: boolean;
  cooldownUntil: number;
}

const ESCALATION_MAX_ENTRIES = 200;
const ESCALATION_COOLDOWN_MS = 60 * 60 * 1000;

interface EscalationProfile {
  windowMs: number;
  threshold: number;
}

const LOCAL_RESOURCE_PROFILE: EscalationProfile = { windowMs: 5_000, threshold: 3 };
const NETWORK_PROFILE: EscalationProfile = { windowMs: 120_000, threshold: 3 };

function classifyErrorType(type: ErrorType): EscalationProfile {
  switch (type) {
    case "filesystem":
    case "process":
      return LOCAL_RESOURCE_PROFILE;
    default:
      return NETWORK_PROFILE;
  }
}

function buildEscalationKey(error: { type: ErrorType; message: string; source?: string }): string {
  return `${error.type}|${error.source ?? ""}|${normalizeForDedup(error.message)}`;
}

const _escalationTrackers = new Map<string, EscalationTracker>();

export function _resetEscalationTrackers(): void {
  _escalationTrackers.clear();
}

function pruneEscalationTrackers(): void {
  if (_escalationTrackers.size <= ESCALATION_MAX_ENTRIES) return;

  const entries = Array.from(_escalationTrackers.entries());
  entries.sort((a, b) => a[1].lastAt - b[1].lastAt);

  const toRemove = entries.slice(0, entries.length - ESCALATION_MAX_ENTRIES);
  for (const [key] of toRemove) {
    _escalationTrackers.delete(key);
  }
}

export function shouldEscalateTransientError(error: {
  type: ErrorType;
  message: string;
  source?: string;
  retryability: ErrorRetryability;
}): boolean {
  if (error.retryability !== "auto") return false;

  const key = buildEscalationKey(error);
  const now = Date.now();
  const profile = classifyErrorType(error.type);
  const tracker = _escalationTrackers.get(key);

  if (tracker) {
    if (tracker.escalated && now < tracker.cooldownUntil) return false;

    if (now - tracker.firstAt <= profile.windowMs) {
      tracker.count += 1;
      tracker.lastAt = now;
    } else {
      tracker.count = 1;
      tracker.firstAt = now;
      tracker.lastAt = now;
      tracker.escalated = false;
    }

    if (tracker.count >= profile.threshold && !tracker.escalated) {
      return true;
    }
  } else {
    _escalationTrackers.set(key, {
      count: 1,
      firstAt: now,
      lastAt: now,
      escalated: false,
      cooldownUntil: 0,
    });
    pruneEscalationTrackers();
  }

  return false;
}

export function consumeEscalation(error: {
  type: ErrorType;
  message: string;
  source?: string;
  retryability: ErrorRetryability;
}): void {
  if (error.retryability !== "auto") return;

  const key = buildEscalationKey(error);
  const tracker = _escalationTrackers.get(key);
  if (!tracker || tracker.escalated) return;

  const profile = classifyErrorType(error.type);
  if (tracker.count >= profile.threshold) {
    tracker.escalated = true;
    tracker.cooldownUntil = Date.now() + ESCALATION_COOLDOWN_MS;
  }
}

// ── per-source rate-limit (token bucket) ────────────────────────────────────
//
// Catches slow-dripping noisy producers that sit outside `coalesce` (2s
// window) and `shouldEscalateTransientError` (retryability: "auto" only).
// A bucket holds up to RATE_LIMIT_MAX_TOKENS = 3 tokens and refills at
// 1 token per RATE_LIMIT_REFILL_MS (10s) → 3-toast burst + ~3/30s long-run
// average per source. On overflow, the would-be toast is suppressed and an
// in-place `priority: "low"` summary inbox row tracks the count so the
// signal still lands.
//
// Bypassed for: priority "low" (already inbox-only), transient: true (no
// inbox fallback — would silently drop), placement "grid-bar" (renders
// inline and is its own gate), and explicit `urgent: true` (caller has
// declared the event critical enough to outrun even quiet hours).

const RATE_LIMIT_MAX_TOKENS = 3;
const RATE_LIMIT_REFILL_MS = 10_000;
const RATE_LIMIT_MAX_BUCKETS = 200;

interface RateLimitBucket {
  tokens: number;
  /**
   * Token-refill clock — advances only when a refill interval elapses, so
   * its rate of change reflects token mechanics, not source activity. Don't
   * use it for LRU pruning; use `lastSeen` instead.
   */
  lastRefill: number;
  /**
   * Wall-clock of the most recent rate-limit check on this bucket. Updated
   * on every call (allow or overflow). Used as the LRU sort key so an
   * actively-overflowing source stays in the map and isn't recycled into a
   * fresh 3-token bucket by an unrelated insert burst.
   */
  lastSeen: number;
  /** id of the active summary inbox row, or null when no overflow is in flight */
  overflowEntryId: string | null;
  overflowCount: number;
}

const _rateLimitBuckets = new Map<string, RateLimitBucket>();

/** Per-source cooldown to avoid spamming the polite aria-live region when a
 *  noisy producer overflows the bucket on every refill tick. */
const OVERFLOW_ANNOUNCEMENT_COOLDOWN_MS = 3_000;
const _overflowAnnouncementTimestamps = new Map<string, number>();

export function _resetRateLimitBuckets(): void {
  _rateLimitBuckets.clear();
}

export function _resetOverflowAnnouncements(): void {
  _overflowAnnouncementTimestamps.clear();
}

function pruneRateLimitBuckets(): void {
  if (_rateLimitBuckets.size <= RATE_LIMIT_MAX_BUCKETS) return;

  const entries = Array.from(_rateLimitBuckets.entries());
  entries.sort((a, b) => a[1].lastSeen - b[1].lastSeen);

  const toRemove = entries.slice(0, entries.length - RATE_LIMIT_MAX_BUCKETS);
  for (const [key] of toRemove) {
    _rateLimitBuckets.delete(key);
  }
  // Evicting a bucket while it was in overflow would otherwise strand its
  // cooldown timestamp forever; drop those keys in lockstep.
  for (const [key] of toRemove) {
    _overflowAnnouncementTimestamps.delete(key);
  }
}

interface RateLimitBucketId {
  key: string;
  /** How the overflow summary names the source. */
  label: string;
  /** Set when every event in the bucket is about this one worktree. */
  worktreeId?: string;
}

function getRateLimitBucketId(payload: NotifyPayload): RateLimitBucketId {
  const explicit = payload.rateLimitKey ?? payload.correlationId ?? payload.context?.projectId;
  if (explicit) return { key: explicit, label: payload.rateLimitLabel || explicit };
  const worktreeId = payload.context?.worktreeId;
  if (worktreeId) {
    // Keyed by severity too: a burst of routine successes in one worktree
    // must not spend the tokens its next failure needs.
    return {
      key: `${worktreeId}:${payload.type}`,
      label: worktreeNameFromId(worktreeId),
      worktreeId,
    };
  }
  return { key: payload.type, label: payload.type };
}

function buildOverflowSummary(source: string, count: number): string {
  const eventsWord = count === 1 ? "event" : "events";
  return `${source} reported ${count} more ${eventsWord} — open inbox`;
}

/**
 * Returns true when the would-be toast should be suppressed and the caller
 * must not write its own inbox entry. Refills tokens based on elapsed time,
 * consumes one when available, otherwise writes (or updates) an in-place
 * low-priority summary inbox row keyed by the bucket.
 */
function checkAndApplyRateLimit(payload: NotifyPayload): boolean {
  const { key, label, worktreeId } = getRateLimitBucketId(payload);
  const now = Date.now();
  let bucket = _rateLimitBuckets.get(key);

  if (!bucket) {
    bucket = {
      tokens: RATE_LIMIT_MAX_TOKENS,
      lastRefill: now,
      lastSeen: now,
      overflowEntryId: null,
      overflowCount: 0,
    };
    _rateLimitBuckets.set(key, bucket);
    pruneRateLimitBuckets();
  } else {
    bucket.lastSeen = now;
    const elapsed = now - bucket.lastRefill;
    const refill = Math.floor(elapsed / RATE_LIMIT_REFILL_MS);
    if (refill > 0) {
      const newTokens = Math.min(RATE_LIMIT_MAX_TOKENS, bucket.tokens + refill);
      const wasEmpty = bucket.tokens === 0;
      bucket.tokens = newTokens;
      bucket.lastRefill += refill * RATE_LIMIT_REFILL_MS;
      // Recovered from overflow → next overflow starts a fresh summary row.
      if (wasEmpty && newTokens > 0) {
        bucket.overflowEntryId = null;
        bucket.overflowCount = 0;
        if (_overflowAnnouncementTimestamps.has(key)) {
          useAnnouncerStore.getState().announce("Event stream resumed", "polite");
          _overflowAnnouncementTimestamps.delete(key);
        }
      }
    }
  }

  if (bucket.tokens > 0) {
    bucket.tokens -= 1;
    return false;
  }

  // A held-back replacement keeps its own inbox row (the caller writes it),
  // so it isn't counted again in a summary row.
  if (payload.replaceKey !== undefined) return true;
  // So does an event every view hears, since the others file its own row and a
  // summary here would be a second; the held-back toast is still announced.
  if (payload.historyId !== undefined) {
    announceOverflow(key, now);
    return true;
  }

  bucket.overflowCount += 1;
  const historyStore = useNotificationHistoryStore.getState();

  // Try to update an existing summary row first. If the row has been
  // archived, dismissed, or pushed off the end of the 200-entry history
  // ring, `updateEntryMessage` returns false — fall through and write a
  // fresh row so the overflow signal isn't silently lost.
  if (bucket.overflowEntryId) {
    const updated = historyStore.updateEntryMessage(
      bucket.overflowEntryId,
      buildOverflowSummary(label, bucket.overflowCount)
    );
    if (!updated) {
      bucket.overflowEntryId = null;
      bucket.overflowCount = 1;
    }
  }
  if (!bucket.overflowEntryId) {
    // No project context on the summary row: a bucket can span multiple
    // projects when its key isn't context-derived (explicit `rateLimitKey`,
    // falls back to `correlationId` or `type`), so a contextual affordance
    // like "Mute project X" would dispatch against the first overflow's
    // project and silently mute the wrong target on later events. A
    // worktree-keyed bucket is about one worktree, so the row files under it.
    // A plugin's bucket is that one plugin's (on another host, `plugin:<host>:<id>`),
    // so its row keeps the plugin: a noisy plugin's summary is exactly where
    // "Silence <Plugin>" is wanted.
    const plugin = payload.context?.plugin;
    const bucketPlugin =
      plugin &&
      (key === `plugin:${plugin.id}` ||
        (key.startsWith("plugin:") && key.endsWith(`:${plugin.id}`)))
        ? plugin
        : undefined;
    bucket.overflowEntryId = historyStore.addEntry({
      type: payload.type,
      title: payload.title,
      message: buildOverflowSummary(label, bucket.overflowCount),
      correlationId: payload.correlationId,
      seenAsToast: false,
      countable: payload.countable,
      ...(worktreeId || bucketPlugin
        ? {
            context: {
              ...(worktreeId ? { worktreeId } : {}),
              ...(bucketPlugin ? { plugin: bucketPlugin } : {}),
            },
          }
        : {}),
    });
  }

  announceOverflow(key, now);
  return true;
}

function announceOverflow(key: string, now: number): void {
  const lastAnnounce = _overflowAnnouncementTimestamps.get(key);
  if (lastAnnounce === undefined || now - lastAnnounce >= OVERFLOW_ANNOUNCEMENT_COOLDOWN_MS) {
    useAnnouncerStore.getState().announce("Events suppressed — check notification inbox", "polite");
    _overflowAnnouncementTimestamps.set(key, now);
  }
}

let _quietUntil = 0;

export function setStartupQuietPeriod(durationMs: number): void {
  _quietUntil = Date.now() + durationMs;
}

export function getQuietPeriodRemaining(): number {
  return Math.max(0, _quietUntil - Date.now());
}

export function _setQuietUntil(ts: number): void {
  _quietUntil = ts;
}

/** Session-only mute helper used by the notification-center quick actions. */
export function setSessionQuietUntil(ts: number): void {
  _quietUntil = ts;
  // Mirror to the renderer store so the toolbar bell can react. Module-level
  // _quietUntil stays the hot-path cache for notify().
  useNotificationSettingsStore.getState().setQuietUntil(ts);
  // Mirror to main so completion watch notifications and working-pulse sounds
  // are also suppressed until the timestamp.
  if (typeof window !== "undefined") {
    window.electron?.notification?.setSessionMuteUntil?.(ts);
  }
}

export function muteForDuration(durationMs: number): number {
  const until = Date.now() + Math.max(0, durationMs);
  setSessionQuietUntil(until);
  return until;
}

/** Mutes notifications until the next occurrence of `morningMin` (default 08:00). */
export function muteUntilNextMorning(morningMin = 8 * 60): number {
  const until = nextOccurrenceTimestamp(morningMin);
  setSessionQuietUntil(until);
  return until;
}

/**
 * Whether notifications are on and whether this one is held back as quiet. A
 * cross-host event carries main's verdict in place of this window's schedule
 * and on/off switch; the session mute is always this screen's.
 */
function deliveryGates(payload: NotifyPayload): { enabled: boolean; quiet: boolean } {
  const hostPolicy = payload.sourceHostPolicy;
  const enabled = hostPolicy ? true : useNotificationSettingsStore.getState().enabled;
  const scheduledQuiet = hostPolicy ? hostPolicy.quiet : isScheduledQuietHours();
  return { enabled, quiet: !payload.urgent && (Date.now() < _quietUntil || scheduledQuiet) };
}

export function isScheduledQuietHours(now: Date = new Date()): boolean {
  const state = useNotificationSettingsStore.getState();
  return isScheduledQuietNow(
    {
      quietHoursEnabled: state.quietHoursEnabled,
      quietHoursStartMin: state.quietHoursStartMin,
      quietHoursEndMin: state.quietHoursEndMin,
      quietHoursWeekdays: state.quietHoursWeekdays,
    },
    now
  );
}

/**
 * The single public API for creating any notification in Daintree.
 *
 * Every call:
 * 1. Adds a persistent entry to the notification center history
 * 2. Routes display output based on priority and current focus state
 *
 * Routing matrix:
 * | Focus   | Priority | Toast | OS Native | History |
 * |---------|----------|-------|-----------|---------|
 * | focused | high     | yes   | no        | yes     |
 * | focused | low      | no    | no        | yes     |
 * | blurred | high     | no    | no        | yes     |
 * | blurred | low      | no    | no        | yes     |
 * | any     | watch    | yes   | yes       | yes     |
 *
 * The `grid-bar` placement bypasses priority routing and always renders inline.
 *
 * `transient: true` skips step 1 — no history entry, no badge tick. Use it
 * only for one-shot confirmations whose result is already visible elsewhere
 * (clipboard, file dialog, in-place UI). It is stronger than `countable:
 * false`, which still writes the entry but suppresses the badge. Constraints:
 * combine with `priority: "high"` (or default) only — `priority: "low"` is a
 * no-op (no toast and no inbox), and `priority: "watch"` still fires the OS
 * native banner with no inbox fallback. A transient payload may carry
 * `context` as an address, but never enters active-context suppression.
 *
 * Only call for events the user could not otherwise observe: completion, failure,
 * or required action. Don't duplicate in-place UI state changes — those are
 * already visible without a notification.
 *
 * When `message` is a non-string ReactNode, `inboxMessage` is required at the
 * type level — string messages auto-derive the history text from the message
 * itself. See the `NotifyPayload` JSDoc for the WCAG 2.2.1 rationale.
 */
export function notify(payload: NotifyPayload): string {
  // Resolve routing defaults from the EVENT_POLICY manifest before reading any
  // routing fields — explicit caller fields are preserved, only gaps are filled.
  // Capture whether the caller supplied a priority first, so we can tell a
  // caller-written "low" apart from one the passive-eventKind policy filled in.
  const hadExplicitPriority = payload.priority !== undefined;
  payload = resolveEventPolicyDefaults(payload);
  if (payload.urgent === undefined && carriesUndo(payload)) {
    payload = { ...payload, urgent: true };
  }

  if (payload.replaceKey !== undefined) {
    const store = useNotificationStore.getState();
    for (const live of store.notifications) {
      if (live.replaceKey === payload.replaceKey && !live.dismissed) {
        store.dismissNotification(live.id);
      }
    }
    if (payload.supersedeKey === undefined) {
      payload = { ...payload, supersedeKey: payload.replaceKey };
    }
  }

  const priority = payload.priority ?? "high";
  const { placement, correlationId, type, title, message, inboxMessage, context } = payload;

  if (import.meta.env.DEV && payload.transient) {
    // transient bypasses the inbox, so priority="low" (which routes only to
    // the inbox) collapses to a silent drop. Surface here so the
    // contradictory shape is caught at write-time.
    if (priority === "low") {
      if (hadExplicitPriority) {
        console.warn(
          "[notify] transient: true with priority: 'low' is a silent no-op — low priority skips the toast and transient skips the inbox."
        );
      } else {
        console.warn(
          "[notify] transient: true with a passive eventKind resolved to priority: 'low' — this is a silent no-op (low priority skips the toast, transient skips the inbox). Add an explicit priority: 'high' at the call site to override the policy default."
        );
      }
    }
  }
  if (import.meta.env.DEV && payload.suppressWhenOriginVisible) {
    if (payload.transient) {
      console.warn(
        "[notify] suppressWhenOriginVisible is ignored with transient: true — the suppression-grace path needs an inbox entry to fall back to."
      );
    } else if (!context?.panelId && !context?.worktreeId) {
      console.warn(
        "[notify] suppressWhenOriginVisible has no effect without context.panelId or context.worktreeId."
      );
    }
  }

  const historyMessage = inboxMessage ?? (typeof message === "string" ? message : undefined);
  // A titled entry whose body would only repeat the title carries an empty
  // message; it still belongs in the inbox, where the title is the row.
  const hasHistory = historyMessage !== undefined && (historyMessage !== "" || Boolean(title));

  const allActions = [...(payload.actions ?? []), ...(payload.action ? [payload.action] : [])];

  // Action-bearing toasts persist by default so users can act; toaster's 3s fallback would otherwise dismiss them.
  if (payload.duration === undefined && allActions.length > 0) {
    payload = { ...payload, duration: 0 };
  }

  // Policy-declared default duration fills the gap after the sticky-action
  // default (so action-bearing toasts stay sticky) but before the per-type
  // fallback. Caller-supplied `duration` still wins over both.
  if (payload.duration === undefined && context?.eventKind) {
    const policyDuration = EVENT_POLICY[context.eventKind]?.defaultDurationMs;
    if (policyDuration !== undefined) {
      payload = { ...payload, duration: policyDuration };
    }
  }

  // Severity-based dismiss defaults. When a toast fires, the persistent inbox is
  // the WCAG 2.2.1 conforming alternative for time-limited content, so
  // error/warning use 8s instead of full sticky to keep the active stack from
  // growing.
  if (payload.duration === undefined) {
    payload = { ...payload, duration: TOAST_DURATION[type] };
  }

  const historyActions: NotificationHistoryAction[] = allActions
    .filter(
      (a): a is NotificationAction & { actionId: NonNullable<NotificationAction["actionId"]> } =>
        !!a.actionId
    )
    .map((a) => ({
      label: a.label,
      actionId: a.actionId,
      actionArgs: a.actionArgs,
      variant: a.variant,
    }));

  const { enabled: notificationsEnabled, quiet: isQuiet } = deliveryGates(payload);

  if (placement === "grid-bar") {
    // Auto-resurface: grid-bar bypasses the toast gate but still mutates
    // history. Mirror the post-gate `clearSnooze` from the main path so an
    // escalating/un-snoozing grid-bar entry on a snoozed thread doesn't
    // land hidden behind a stale snooze. Same predicate as the main path so
    // routine same-severity grid-bar updates keep the snooze intact.
    if (correlationId && !payload.transient) {
      const wouldRePromote = shouldReToast(
        type,
        getEntriesByCorrelationId(correlationId),
        payload.urgent
      );
      if (wouldRePromote) {
        useNotificationHistoryStore.getState().clearSnooze(correlationId);
      }
    }
    const entryId =
      hasHistory && !payload.transient
        ? useNotificationHistoryStore.getState().addEntry({
            type,
            title,
            message: historyMessage,
            correlationId,
            seenAsToast: !isQuiet && notificationsEnabled,
            countable: payload.countable,
            actions: historyActions.length > 0 ? historyActions : undefined,
            context,
            supersedeKey: payload.supersedeKey,
            supersedes: payload.supersedes,
            id: payload.historyId,
          })
        : undefined;
    if (!notificationsEnabled || isQuiet) return "";
    return useNotificationStore.getState().addNotification({
      ...payload,
      priority,
      historyEntryId: entryId,
    });
  }

  // A locked screen counts as blurred, though it never fires a blur (#14885).
  const isFocused = payload.pagedNatively !== true && isWindowAttended();

  const originVisible =
    payload.suppressWhenOriginVisible === true &&
    !payload.transient &&
    historyMessage !== undefined &&
    priority === "high" &&
    isFocused &&
    isOriginSurfaceVisible(context);
  const shouldToast = priority === "watch" || (priority === "high" && isFocused && !originVisible);
  const shouldNative = priority === "watch";

  // Thread re-promotion: a notification that shares a `correlationId` with an
  // existing thread re-toasts even when the normal gate would route it
  // inbox-only, but only when it escalates the thread's worst severity or
  // un-snoozes a fully-archived thread. Routine same/lower-severity child
  // updates keep updating the inbox row silently. Evaluated against the
  // pre-commit thread state (before the `addEntry` write below), so
  // `getWorstSeverity` compares the incoming severity against the existing
  // entries rather than itself. `transient` payloads have no inbox thread, so
  // there is nothing to re-promote against. Gated on `isFocused` like
  // `shouldToast` (#10056): a re-promotion fired into a blurred window would
  // render unseen, auto-dismiss, and write `seenAsToast: true` — hiding the
  // escalation from the unread badge and re-entry summary. Blurred
  // escalations stay inbox-only (`seenAsToast: false`) so they surface on
  // refocus; `urgent` bypasses quiet hours and rate limiting, not focus.
  const wouldRePromoteThread =
    correlationId && !payload.transient
      ? shouldReToast(type, getEntriesByCorrelationId(correlationId), payload.urgent)
      : false;
  const shouldToastThread = !shouldToast && isFocused && wouldRePromoteThread;
  const effectiveShouldToast = shouldToast || shouldToastThread;

  // Auto-resurface: a snoozed thread that re-promotes (escalated severity,
  // urgent, or full un-snooze) must clear its snooze before `addEntry`
  // lands the new history row. Running this before the write keeps the
  // store atomically consistent — observers never see an unread badge that
  // counts the new entry while still hiding its thread behind the snooze
  // filter. Routine same-severity updates that would otherwise route
  // inbox-only do not pass `shouldReToast` and therefore stay snoozed,
  // preserving the user's defer choice; an update that clears the normal
  // toast gate (`effectiveShouldToast`) un-snoozes regardless, because a
  // thread actively toasting must not keep its inbox row hidden.
  //
  // `wouldRePromoteThread` is included alongside `effectiveShouldToast` so a
  // blurred escalation still un-snoozes: the toast stays focus-gated
  // (#10056), but the escalated entry must land unread and count toward the
  // badge rather than staying hidden behind a snooze the user set on a
  // milder thread. Mirrors the grid-bar path, which already clears the
  // snooze off `shouldReToast` regardless of focus.
  if ((effectiveShouldToast || wouldRePromoteThread) && correlationId) {
    useNotificationHistoryStore.getState().clearSnooze(correlationId);
  }

  // Per-source rate-limit gate. Only consumes a token (and routes to the
  // overflow summary inbox row) when the notification would actually toast
  // in the current state — blurred/quiet/disabled paths already deliver
  // inbox-only, so rate-limiting them would create a confusing summary row
  // alongside the normal inbox entries it's meant to replace. Bypasses:
  // `transient` (no inbox fallback would silently drop), `urgent` (explicit
  // critical override — `isQuiet` is already false here when `urgent`),
  // and `coalesce` (its own gate over a shorter window). Runs before the
  // history-entry write so overflowed events aren't double-recorded as
  // both an original row and a summary row. Re-promoted toasts layer on top
  // of this gate — they still consume a token rather than bypassing it.
  if (
    effectiveShouldToast &&
    notificationsEnabled &&
    !isQuiet &&
    !payload.transient &&
    !payload.urgent &&
    !payload.coalesce &&
    checkAndApplyRateLimit(payload)
  ) {
    // A replacement still retires the row it replaces and leaves its own
    // buttons in the inbox, and an event every view hears keeps its one row;
    // only the toast is held back.
    if ((payload.replaceKey !== undefined || payload.historyId !== undefined) && hasHistory) {
      useNotificationHistoryStore.getState().addEntry({
        type,
        title,
        message: historyMessage,
        correlationId,
        seenAsToast: false,
        countable: payload.countable,
        actions: historyActions.length > 0 ? historyActions : undefined,
        context,
        supersedeKey: payload.supersedeKey,
        supersedes: payload.supersedes,
        id: payload.historyId,
      });
    }
    return "";
  }

  const historyEntryId =
    hasHistory && !payload.transient
      ? useNotificationHistoryStore.getState().addEntry({
          type,
          title,
          message: historyMessage,
          correlationId,
          seenAsToast: !isQuiet && notificationsEnabled && (effectiveShouldToast || originVisible),
          countable: payload.countable,
          actions: historyActions.length > 0 ? historyActions : undefined,
          context,
          supersedeKey: payload.supersedeKey,
          supersedes: payload.supersedes,
          id: payload.historyId,
        })
      : undefined;

  if (!notificationsEnabled || isQuiet) return "";

  if (shouldNative && hasHistory && typeof window !== "undefined") {
    window.electron?.notification?.showNative?.({
      title: title ?? "Daintree",
      body: historyMessage ?? "",
    });
  }

  if (originVisible && historyEntryId) {
    scheduleSuppressionGrace(historyEntryId, payload, priority, context);
    return "";
  }

  if (effectiveShouldToast && payload.coalesce) {
    const { coalesce } = payload;
    const windowMs = coalesce.windowMs ?? 2000;
    const now = Date.now();
    const existing = _activeCoalesced.get(coalesce.key);

    if (existing && existing.expiresAt > now) {
      const notification = useNotificationStore
        .getState()
        .notifications.find((n) => n.id === existing.id && !n.dismissed);

      if (notification) {
        existing.count += 1;
        existing.expiresAt = now + windowMs;
        const count = existing.count;

        // When the caller provides `buildAction`, it owns the action slot on
        // coalesce — clear any per-item `actions` array from the initial toast
        // so stale buttons (e.g. "Close project-1") don't linger after we
        // collapse multiple notifications together.
        const patchAction = coalesce.buildAction?.(count) ?? payload.action;
        const patch: Parameters<
          ReturnType<typeof useNotificationStore.getState>["updateNotification"]
        >[1] = {
          message: coalesce.buildMessage(count),
          title: coalesce.buildTitle?.(count) ?? title,
          inboxMessage: coalesce.buildInboxMessage?.(count),
          action: patchAction,
        };
        if (coalesce.buildAction) {
          patch.actions = undefined;
        }
        // Key-presence, as in the store's correlation collapse: a later payload
        // moves the bar, and an explicit `progress: undefined` removes it.
        if ("progress" in payload) {
          patch.progress = payload.progress;
        }
        // Clear context on coalesce: the combined toast now represents multiple
        // events which may originate from different subjects. A contextual
        // affordance like "Mute project notifications" or "Go to source" would
        // otherwise act on the first event's address and hit the wrong target.
        if (
          notification.context?.projectId !== context?.projectId ||
          notification.context?.worktreeId !== context?.worktreeId ||
          notification.context?.panelId !== context?.panelId
        ) {
          // A kind both events share still names the combined toast, so its
          // "Silence …" affordance stays; only the address is ambiguous.
          const sharedKind =
            notification.context?.eventKind === context?.eventKind ? context?.eventKind : undefined;
          patch.context = sharedKind ? { eventKind: sharedKind } : undefined;
        }
        // Mirror the create-path rule: when the updated toast will be
        // action-bearing, promote it to sticky so the user has time to act.
        // Preserve an explicit caller-supplied duration that differs from the
        // type default — that signals an intentional UX choice.
        const resultingActionsCount =
          (patchAction ? 1 : 0) + (coalesce.buildAction ? 0 : (notification.actions?.length ?? 0));
        // A duration is "default" if it's the per-type fallback, the policy's
        // defaultDurationMs for the kind, or unset — any of these means the
        // caller didn't pin a duration, so the sticky promotion is safe.
        const policyDefaultDuration = notification.context?.eventKind
          ? EVENT_POLICY[notification.context.eventKind]?.defaultDurationMs
          : undefined;
        const storedDurationIsDefault =
          notification.duration === undefined ||
          notification.duration === TOAST_DURATION[notification.type] ||
          notification.duration === policyDefaultDuration;
        if (resultingActionsCount > 0 && storedDurationIsDefault) {
          patch.duration = 0;
        }
        useNotificationStore.getState().updateNotification(existing.id, patch);

        return existing.id;
      }
    }

    const id = useNotificationStore.getState().addNotification({
      ...payload,
      priority,
      historyEntryId,
    });
    _activeCoalesced.set(coalesce.key, {
      id,
      expiresAt: now + windowMs,
      count: 1,
    });
    pruneCoalesceMap(now, coalesce.key);
    return id;
  }

  if (effectiveShouldToast) {
    return useNotificationStore.getState().addNotification({
      ...payload,
      priority,
      historyEntryId,
    });
  }

  return "";
}

function scheduleSuppressionGrace(
  historyEntryId: string,
  payload: NotifyPayload,
  priority: NotificationPriority,
  context: NotifyPayload["context"]
): void {
  const subscriber = _activeContextAccessors?.subscribeActiveContext;

  // Replace any prior pending entry for this id (defensive — historyEntryId
  // is a UUID, but cancel-and-replace keeps the invariant clean).
  const prev = _pendingSuppressed.get(historyEntryId);
  if (prev) {
    clearTimeout(prev.timerId);
    prev.unsub();
    _pendingSuppressed.delete(historyEntryId);
  }

  const cleanup = (): void => {
    const entry = _pendingSuppressed.get(historyEntryId);
    if (!entry) return;
    clearTimeout(entry.timerId);
    entry.unsub();
    _pendingSuppressed.delete(historyEntryId);
  };

  const promote = (): void => {
    // Re-read state at callback time to avoid the stale-closure trap (#5087).
    if (isOriginSurfaceVisible(context)) return;
    cleanup();
    const gates = deliveryGates(payload);
    if (!gates.enabled || gates.quiet) return;
    useNotificationStore.getState().addNotification({
      ...payload,
      priority,
      historyEntryId,
    });
  };

  // If no subscriber is registered (very early startup), the timer is the
  // sole gate — falls back to "suppress for 500ms then drop". A context
  // change while the window is blurred (programmatic worktree/panel switch)
  // must not toast into the invisible window — the dispatch required focus,
  // so any blur has already armed the refocus listener below, which promotes
  // when the user returns.
  const unsubContext = subscriber
    ? subscriber(() => {
        if (!isWindowAttended()) return;
        promote();
      })
    : () => {};

  // Window blur during grace means the user can no longer see the inline
  // affordance, but no worktree/panel state changes to fire `subscriber`.
  // Promoting immediately would fire the toast into a blurred window where it
  // auto-dismisses unseen (#10056), so instead: pause the drop timer (the
  // "visible for 500ms = seen" assumption breaks while blurred) and defer the
  // decision to a one-shot refocus listener. On refocus, the origin surface
  // being visible again resumes the grace countdown; otherwise the user came
  // back somewhere else and the missed signal promotes to a toast they can
  // actually see. `document.hasFocus()` is stale inside a blur handler in
  // Chromium 148 — the event arrival itself is the signal; nothing here
  // re-reads focus synchronously.
  let unsubBlur = (): void => {};
  let unsubFocus = (): void => {};
  let unsubLock = (): void => {};
  if (typeof window !== "undefined") {
    const focusHandler = (): void => {
      // Focus on a still-locked screen is no return; the unlock below is.
      if (isScreenLocked()) return;
      window.removeEventListener("focus", focusHandler);
      unsubFocus = (): void => {};
      const entry = _pendingSuppressed.get(historyEntryId);
      if (!entry) return;
      if (isOriginSurfaceVisible(context)) {
        // Inline affordance is visible again — restart the grace countdown.
        entry.timerId = setTimeout(cleanup, SUPPRESS_GRACE_MS);
        return;
      }
      promote();
    };
    const blurHandler = (): void => {
      const entry = _pendingSuppressed.get(historyEntryId);
      if (!entry) return;
      clearTimeout(entry.timerId);
      // One-shot, idempotent: repeated blur events must not stack listeners.
      window.removeEventListener("focus", focusHandler);
      window.addEventListener("focus", focusHandler);
      unsubFocus = (): void => window.removeEventListener("focus", focusHandler);
    };
    window.addEventListener("blur", blurHandler);
    unsubBlur = (): void => window.removeEventListener("blur", blurHandler);
    // Locking hides the affordance without a blur (#14885), so it pauses the
    // same way. Unlocking into a focused window is the return, and focus read
    // here, outside a focus handler, is current; unlocking anywhere else
    // leaves the refocus listener to decide.
    unsubLock = subscribeScreenLock((locked) => {
      if (locked) blurHandler();
      else if (document.hasFocus()) focusHandler();
    });
  }

  const unsub = (): void => {
    unsubContext();
    unsubBlur();
    unsubFocus();
    unsubLock();
  };

  const timerId = setTimeout(() => {
    cleanup();
  }, SUPPRESS_GRACE_MS);

  _pendingSuppressed.set(historyEntryId, { timerId, unsub });
}

// Wire the synchronous storage-fallback notifier. safeStorage cannot import
// notify directly (would create a TDZ via notificationHistorySlice → safeStorage
// on module init). Registering at module load gives safeStorage a sync handler
// without the dynamic-import pattern that caused the persistenceBoundaryHardening
// notify-count flake.
setPermanentFallbackHandler(() => {
  notify({
    type: "warning",
    title: "Settings won't be saved",
    message:
      "Couldn't access local storage, so changes made this session won't persist after restart.",
    // settings is a passive eventKind (→ priority "low" / inbox-only); a
    // storage-failure warning must surface as a toast, so pin it high.
    priority: "high",
    context: { eventKind: "settings" },
  });
});
