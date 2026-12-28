# Notification, banner & signal-routing system

How a runtime signal reaches the user. The agent rule [`.claude/rules/user-signals.md`](../../.claude/rules/user-signals.md) carries the abbreviated policy — the `notify()` gate, the five-surface taxonomy, and the Tier 0–4b escalation model; this doc maps that policy to the machinery that enforces it. The rule is the policy, the code below is the mechanism — when they drift, the code wins and the rule should be corrected.

## The five delivery surfaces

Ordered least-restricted → most-restricted. The policy is to pick the lowest-visibility surface that keeps the signal actionable.

| Surface | Producer | Renderer | Durable? |
| --- | --- | --- | --- |
| Frame indicator | `panel-state-*` class on the grid panel container | `ContentPanel` (`src/components/Panel/ContentPanel.tsx`) | no — ambient, derived from agent state |
| Grid-bar inline | `notify({ placement: "grid-bar" })` | `GridNotificationBar` (`src/components/Terminal/GridNotificationBar.tsx`) — single slot | history entry only (the bar itself is ephemeral) |
| Component banner | component owns it directly | `InlineStatusBanner` (`src/components/Terminal/InlineStatusBanner.tsx`) | no — lives with its component |
| Notification inbox | `notify()` writes a history entry | `NotificationCenter` (`src/components/Notifications/NotificationCenter.tsx`) | yes — persisted bell + history |
| Toast | `notify()` default placement | `useNotificationStore` → toaster | yes (inbox entry); the toast itself is time-limited |

Two of these (grid-bar, toast) are produced through the single `notify()` entry point; the frame indicator and the component banner are produced directly by the surface that owns the state.

### Frame indicator (ambient, `panel-state-*`)

The lowest tier. A grid panel's border colour encodes its agent state — no `notify()` call, no history, no dismissal. `ContentPanel` selects one of these classes in a ternary (`src/components/Panel/ContentPanel.tsx`):

- `panel-state-waiting` — agent waiting for input (`--color-activity-waiting`)
- `panel-state-working` — agent working (static border; the old 4s breathe was removed as a WCAG-COGA fatigue trigger, see CSS comment at `src/index.css`)
- `panel-state-compiling` — framework compile activity, neutral `--color-border-subtle` (accent-restraint)
- `panel-state-arming` — voice-dictation pre-audio window, the one panel-state class that uses the accent token because it is the single load-bearing focus signal for ~200ms

The CSS, the edge geometry vars, and the dedicated `forced-colors` / `prefers-contrast` overrides all live in `src/index.css`. These borders coexist with the voice-lock border by design — a panel can be both working and dictation-locked.

### Grid-bar inline (single-slot)

`placement: "grid-bar"` pins a signal inline above the content grid. It **bypasses priority routing** (it renders even when the toast gate would suppress it) but still writes a history entry. The contract is single-slot: only one grid-bar notification is visible at a time. Selection is `selectGridBarNotification()` (`src/store/notificationStore.ts`):

- score = `PRIORITY_WEIGHTS[priority] + GRID_BAR_TYPE_WEIGHTS[type]`, highest wins; ties break to oldest `firstShownAt`.
- `PRIORITY_WEIGHTS` (`watch: 100, high: 10, low: 0`) are spaced so no type bonus (max 3) can lift a lower priority above a higher one.
- A `lockedId` (the currently-visible notification) is held for `GRID_BAR_DWELL_FLOOR_MS` (5000ms, `src/store/notificationStore.ts`) so a higher-severity newcomer cannot preempt mid-read.

`GridNotificationBar` owns the dwell timer, the entry/exit animation, and a VoiceOver live-region buffer flush on swap (clear → `LIVE_REGION_SWAP_DELAY` → repopulate, which is an AT concern and is _not_ gated on reduced-motion). It is rendered in all four content-grid layout variants — `ContentGridDefault` (which also lays out the two-pane split), `ContentGridMaximizedGroup`, `ContentGridMaximizedSingle`, `ContentGridFleetScope` — **above** the component-owned `TerminalCountWarning`/`InlineStatusBanner` instances (e.g. `ContentGridDefault.tsx`). That stacking order is a convention; future producers must not invert it.

### Component banner (`InlineStatusBanner`)

A component owns its own banner when the signal _originates_ in that component and the recovery action _lives_ in or near it (the IBM-Carbon inline-vs-toast / Atlassian component-vs-system axis). It is not routed through `notify()`. `InlineStatusBanner` (`src/components/Terminal/InlineStatusBanner.tsx`) enforces the Title-Message-Action rule at the type level: an `error` severity banner accepts at most one `action` (`actions?: never` in `ErrorActionProps`), while non-error severities may pass an `actions[]`. Demoted affordances go through `trailingSlot`. Canonical instance: `TerminalCountWarning` (`src/components/Terminal/TerminalCountWarning.tsx`).

### Notification inbox (`NotificationCenter`)

The durable surface. Every non-`transient` `notify()` writes a `NotificationHistoryEntry` (`src/store/slices/notificationHistorySlice.ts`). It is the WCAG 2.2.1 conforming alternative for the time-limited toast — anything a user misses as a toast is recoverable here. The center renders All / Unread / Snoozed / Archived views and the bell badge. See [Stores](#stores-renderer) for retention and snooze mechanics. Entries can also arrive whole from main: `importEntries` adds records under the ids their source gave them, keeping their own timestamps and skipping an id already held, so a record handed over twice is one row; when a sibling view already stored that id, the write merge keeps the read or archive it was given. That is how scheduled runs that ended with no window open reach the inbox, unread, without a toast ([Scheduled runs](./scheduled-runs.md), Runs that ended with no window open).

**Rows go to their source.** An entry's `context` (`projectId`, `worktreeId`, `panelId`) is the address of the notification's subject, recorded when it fired. Clicking a row, pressing Enter on it, and the row menu's "Go to source" all resolve that address live, at the moment of activation, through `resolveNotificationDestination` (`src/lib/notificationDestination.ts`): the panel if it still exists outside the trash, otherwise the worktree if this project view still has it. There is no bare-project fallback: a record that names no panel or worktree doesn't navigate. Every project view shares one history, so a record can belong to another workspace on this machine; when that workspace is a registered project whose folder isn't missing, or a scratch still listed, the destination is that workspace, and `goToNotificationSource` closes the center and switches to it with the address as a `focus-panel` intent (carrying the worktree as its fallback) or a `focus-worktree` one, which the incoming view lands on once hydrated (`useFocusOnActivateIntent`). That row keeps its read state, since the landing happens in a view that can't report back; a project switch that fails reports itself with a Try again that keeps the address, and the row is still in the inbox. Records from another machine (`context.hostName`) never navigate, whatever their ids match here. `navigateToNotificationSource` (`src/components/Notifications/notificationNavigation.ts`) selects the panel's current worktree first when it differs from the active one, then focuses the panel; the center closes only once that lands, so focus has already left it and the bell's close handler leaves it where it went. A record whose subject is gone stays readable but doesn't navigate: the row drops its pointer cursor and hover tint, its metadata line says why ("Source unavailable", "Panel in trash"; a row from an unavailable project or another machine already names it, so only the menu says "Project unavailable" or "On another machine"), a section whose worktree is gone is marked unavailable rather than showing the raw slug as live, and "Go to source" is disabled with the same reason. The entry's persisted `actions` keep their own buttons; the first one's keyboard route is Mod+Enter, never plain Enter. Both run through `runNotificationAction`: the center closes once the action has run, or staged a confirmation, or opened a dialog while it was still running (an overlay claim, since the center otherwise stays up through overlays for its own Clear all confirm), and stays open when the action fails. A `panel.focus` action ("Go to terminal") is navigation to that panel alone, by `goToNotificationSource` rather than a bare focus, and is disabled with the same reason when its panel is trashed or gone; it never falls back to the row's worktree. The watch toast's "Go to terminal" (`src/lib/watchNotification.ts`) navigates the same way. OS notification clicks navigate through their own path (`showWatchNotification` in `electron/services/NotificationService.ts`).

### Toast (most-restricted default)

The default `notify()` placement and the _most-restricted_ surface despite being the default of convenience. Gated by focus + priority (see [Priority routing matrix](#priority-routing-matrix)). `useNotificationStore` caps the visible stack at `MAX_VISIBLE_TOASTS` (3) and prefers evicting the oldest non-error toast so an error survives a flurry of successes (`src/store/notificationStore.ts`, issue #5861). Evicted toasts are re-marked unseen in the inbox so they aren't lost.

#### Toast copy

The toast body is one or two short sentences that, with the title and the toast's action, say what happened, what it means for the user and what to do next. The body never restates the title. Everything else goes to the Notification Center row through `inboxMessage`: the full explanation, absolute paths, commit subjects, raw error messages, stack traces and per-item breakdowns. The row is the durable record and is readable after the toast is dismissed, so a toast can point at it ("The error is in the Notification Center") instead of carrying the detail. Main-process toasts carry the same split on `MainProcessToastPayload.inboxMessage` (`shared/types/ipc/maps.ts`), which `useMainProcessToastListener` threads into `notify()`. One event raises one toast; a run of related events groups or coalesces rather than stacking several (Carbon keeps toasts to about two lines and moves the rest behind an action; Apple's HIG advises against several notifications for one event). There is no character cap: a truncated body can cut off the recovery step, so keep the copy short at the call site. Examples: `buildDatabaseBackupNotice` (`electron/services/databaseBackupNotice.ts`), the Decisions storage warning (`storageOutageToast`, `electron/services/decisions/index.ts`) and the manual update failure in `AutoUpdaterService`.

## `notify()` — the single renderer entry point

`src/lib/notify.ts` is the only public API for creating any notification. Every call (1) writes a persistent history entry and (2) routes display output by priority + focus.

### The payload union and the ReactNode constraint

`NotifyPayload` (`src/lib/notify.ts`) is a discriminated union on the message shape:

- a `string` `message` keeps `inboxMessage` optional (the string is reused as the inbox row text);
- a `ReactNode` `message` **requires** `inboxMessage` — a compile error otherwise.

This is the load-bearing invariant: a rich toast cannot exist without a plain-text inbox fallback, so the durable WCAG-conforming row is never silently dropped. `CoalesceOptions` (`src/lib/notify.ts`) mirrors the same union for the coalesce patch path so a `buildMessage` returning a ReactNode is forced to supply `buildInboxMessage`.

### Priority routing matrix

`priority` is `"high" | "low" | "watch"` (`src/store/notificationStore.ts`). The routing matrix (documented at `src/lib/notify.ts`):

| Focus   | Priority | Toast | OS native | History |
| ------- | -------- | ----- | --------- | ------- |
| focused | high     | yes   | no        | yes     |
| focused | low      | no    | no        | yes     |
| blurred | high     | no    | no        | yes     |
| blurred | low      | no    | no        | yes     |
| any     | watch    | yes   | yes       | yes     |

`grid-bar` placement bypasses this entirely. `watch` is the only priority that fires the OS-native banner (`window.electron.notification.showNative`).

### EVENT_POLICY — declarative routing defaults

Rather than every call site re-running the four-question checklist, a kind-based manifest fills routing defaults. `resolveEventPolicyDefaults()` (`src/lib/notify.ts`) runs first in `notify()` and fills only the gaps the caller left — explicit fields always win. The taxonomy `NotificationEventKind` (`completed`, `waiting`, `workingPulse`, `uiFeedback`, `agent`, `git`, `host`, `systemMemory`, `recovery`, `settings`, `connectivity` — `src/lib/notify.ts`) is kept a _closed_ union for compile-time completeness on `EVENT_POLICY` and `EVENT_KIND_LABEL`. Each kind declares a `baseInterruption` (`passive | active | time-sensitive | critical`) mapped to a priority by `INTERRUPTION_TO_PRIORITY` (`src/lib/notify.ts`: `passive→low`, `active/time-sensitive→high`, `critical→watch`), an optional `defaultDurationMs`, and an optional `userOverrideKey` (the persisted silence toggle). `EVENT_KIND_TO_SETTING_KEY` is derived from the manifest so it stays the single source of truth.

### The banned combination

`notify({ type: "error", priority: "low" })` is **lint-banned** (issue #6885): a low-priority error skips the toast and lands inbox-only, silently dropping an error the user needs to see now. Use `console.warn` for diagnostic-only failures, or raise the priority.

Three sibling rules live beside it in the renderer `no-restricted-syntax` block of `eslint.config.js`. All four share one escape hatch — `// eslint-disable-next-line no-restricted-syntax -- notify-no-action: ok` plus a rationale:

| Rule | Bans | Way out |
| --- | --- | --- |
| Banned error+low (#6885) | `type: "error"` with `priority: "low"` | raise the priority, or `console.warn` |
| Action-free error (#8097) | `type: "error"` with no `action`/`actions` | wire a recovery action (Title-Message-Action), or annotate when the surrounding UI _is_ the recovery surface |
| Unprotected success toast (#8249) | `type: "success"` with none of `transient: true`, `priority: "low"`, or a `correlationId` | drop the notify when the user did it and the result is on screen — the change is the confirmation; otherwise pick one of the three |
| Missing `context.eventKind` | an inline-literal payload with no `context.eventKind` | add the kind so `EVENT_POLICY` can resolve priority/placement/duration centrally |

The last rule skips spread-bearing payloads (`notify({ ...payload })`) and variable-reference contexts, neither of which can be checked statically; the remaining legacy sites carry the annotation.

### Suppression, dedup, escalation, rate-limiting

`notify()` layers several gates between the priority decision and the toast write:

- **Active-context suppression** (`src/lib/notify.ts`): opt-in via `suppressWhenOriginVisible: true`, only for events the origin surface already shows inline (watched-panel exited/waiting/completed, crash-loop banners). A focused high-priority notification that opts in and whose origin surface is visible — its `context.panelId` when set, else its `context.worktreeId` — is suppressed and recorded inbox-only. `context` alone is an address and never changes delivery, so every notification with a subject should carry one; `transient` payloads never suppress. A 500ms grace (`SUPPRESS_GRACE_MS`) catches navigate-away and window-blur races — if the user leaves before it expires, the suppressed event is promoted to a real toast. Accessors are wired at boot in `src/store/rendererStoreOrchestrator.ts` via `setActiveContextAccessors`.
- **Transient-error escalation** (`src/lib/notify.ts`): auto-retryable errors (EBUSY/EAGAIN/etc.) route to `low` by default; when the same normalized error repeats past a threshold within a window (local-resource 3/5s, network 3/120s) the next instance escalates to a toast, one-shot per group with a 60-min cooldown.
- **Per-source token-bucket rate-limit** (`src/lib/notify.ts`): catches slow-dripping noisy producers outside the coalesce window. 3 tokens, refill 1/10s; on overflow the would-be toast is dropped and an in-place `priority: "low"` summary inbox row ("{N} more events") tracks the count. Bypassed for `priority:"low"`, `transient`, `placement:"grid-bar"`, `urgent`, and `coalesce` (each is its own gate or has no inbox fallback).
- **Coalesce** (`src/lib/notify.ts`): same `coalesce.key` within ~2s collapses into a single updating toast with a count badge.
- **Thread re-promotion** (`shouldReToast`, `src/lib/notificationSeverity.ts`): a child notification sharing a `correlationId` re-toasts only when it escalates the thread's worst severity or un-snoozes an archived thread; routine same-severity updates stay inbox-silent and clear any stale snooze before the write.
- **Quiet gates**: `_quietUntil` (session mute, module-level hot-path cache) and `isScheduledQuietHours()` (the persisted schedule) suppress non-`urgent` toasts. `urgent: true` bypasses the startup quiet period and quiet hours.

`TOAST_DURATION` (`src/lib/notify.ts`) sets per-type auto-dismiss (error/warning 8s, info 6s, success 5s); action-bearing toasts default to sticky (`duration: 0`) so the action stays reachable.

## Stores (renderer)

| Store | File | Owns |
| --- | --- | --- |
| `useNotificationStore` | `src/store/notificationStore.ts` | live toasts + grid-bar; `MAX_VISIBLE_TOASTS`, entity-collapse by `correlationId`, grid-bar selection |
| `useNotificationHistoryStore` | `src/store/slices/notificationHistorySlice.ts` | persisted inbox entries, unread count, snooze map |
| `useNotificationSettingsStore` | `src/store/notificationSettingsStore.ts` | `enabled`, per-kind toggles, quiet-hours schedule, session `quietUntil`, mirrored OS-DND state |

The history store is `persist`-wrapped (key `daintree-notification-history`, version 2) with a debounced safe-JSON storage. Retention: read entries age out after `READ_RETENTION_MS` (7d), archived after `ARCHIVED_RETENTION_MS` (30d), **unread entries are kept indefinitely** (subject to the 200-entry `MAX_ENTRIES` cap) — losing a missed error to a clock is exactly the failure mode the inbox exists to prevent. `pruneNotificationEntries()` runs age-pruning before the cap so unread entries survive a burst storm. `useNotificationHistoryPruning` (`src/hooks/app/useNotificationHistoryPruning.ts`) ticks the prune hourly for long-lived renderers.

Persist v1→v2 (`migrate` at `src/store/slices/notificationHistorySlice.ts`) adds the `snoozedThreads` map (issue #9200); `merge` re-sanitizes every entry off the wire (`sanitizePersistedEntry` forces `message` to a string and rejects implausible timestamps) so a corrupt blob can't crash React on render.

`supersedeKey` retires a prior inbox row when a later notify carries the same key (resolving-event pairs like "disconnected" → "reconnected"); `correlationId` threads conversational entries. They are independent axes.

**Memory notices** (`src/hooks/useSystemMemoryPressureNotice.ts`, `src/services/systemMemoryLaunchNotice.ts`) are their own kind, `systemMemory`, silenced app-wide by `notificationSettings.systemMemoryEnabled` (#18584). Main enforces it where each view claims a once-per-episode surface (`claimSystemMemoryNotice` in `electron/window/systemMemoryPressureDelivery.ts`), so no view's stale copy of the setting matters: while silenced it refuses the inbox rows and the launch bar and still grants an episode's one critical toast. With no inbox row behind it, a toast that nobody was there to see, or a quiet period held, is retried until it shows or the episode closes. A change is pushed to every view as `system:memory-notices-silenced`. The sidebar row is a live reading, not a notice, and never silenced. Recovery files nothing: it clears each surface and archives the episode's rows. Rows outlive the document that filed them, so a view that loads with no episode open is told so (`noEpisodeAt`) and archives any left behind.

**Quiet hours** are backfilled by store **migration 017** (`electron/services/migrations/017-add-notification-quiet-hours.ts`, version 17) which adds `quietHoursEnabled/StartMin/EndMin/Weekdays` to `notificationSettings`. The renderer mirrors them into `useNotificationSettingsStore` and evaluates `isScheduledQuietNow` (`shared/utils/quietHours.ts`) in `notify()`. Notification settings are always the machine at the keyboard's: a window attached to a remote host reads and writes this machine's, and this machine applies its own quiet hours, on its own clock, to what a host sends it (#14701; [Remote hosts](./remote-hosts.md), Notifications).

## Main-process services

The renderer `notify()` covers in-app surfaces. The main process owns OS-native banners, taskbar/badge counts, and the background producers that _originate_ completion/idle signals.

| Service | File | Responsibility |
| --- | --- | --- |
| `notificationService` | `electron/services/NotificationService.ts` | Window title `(N) Daintree` + macOS dock badge; OS-native banner via `Notification`; click-to-navigate `showWatchNotification` |
| `AgentNotificationService` | `electron/services/AgentNotificationService.ts` | Completion/waiting notifications + working-pulse / all-clear sounds from agent-state events; debounce/burst/boot grace windows; consults quiet hours + OS-DND; a remote Shell's views go by that Shell's own alert choices |
| `IdleTerminalNotificationService` | `electron/services/IdleTerminalNotificationService.ts` | Fires when an agent sits idle past a per-project threshold (15–1440 min); coordinates with `SystemSleepService` |
| `WindowsStoreNotifierService` | `electron/services/WindowsStoreNotifierService.ts` | Polls the update feed (~8h) for Store builds and surfaces an update-available signal |
| `OsDndService` | `electron/services/OsDndService.ts` | Surfaces OS Do-Not-Disturb / Focus state to the renderer |

**OS-DND is display-only and a sound gate — never a toast suppressor.** `OsDndService` probes macOS Focus via `~/Library/DoNotDisturb/DB/Assertions.json` and the private `_NSDoNotDisturbEnabled/Disabled` Darwin notifications; Windows/Linux are left `undefined` (fail-soft). On macOS, the startup probe reports `false` only when it read the file and found no assertion; a probe that fails (a timeout, a TCC denial that can surface as a missing file) or reads a shape it doesn't recognise leaves the state `undefined` until the first live transition, and a live transition always wins over the probe. It is consumed by the informational-audio gate in `AgentNotificationService` (working pulse and all-clear) and by the read-only DND indicators in the renderer (toolbar button + Notification Center). The OS already silences its own native banners, so gating in-app toasts on it would double-suppress (`src/store/notificationSettingsStore.ts`, `electron/services/OsDndService.ts` class JSDoc).

**Plugin notifications are attributed and gated in main (#13818).** `host.showToast` and `host.notify` (`electron/services/plugin/pluginHostNotificationsApi.ts`) reach the renderer as `NOTIFICATION_SHOW_TOAST` with a `context` main builds from the plugin's own binding: `plugin` (instance id + display name, rendered as "<Plugin> · <Project>" and offering "Silence <Plugin>" on the inbox row), the bound `projectId`, and a `panelId`/`worktreeId` target the host checked against the panel kind registry and the plugin's visible worktrees. Before the plugin's rate budget is spent, main drops the call if the instance id is in `pluginNotificationSilences` (`electron/services/plugin/pluginNotificationSilences.ts`; a project plugin's instance id names its project, so its silence is per project) or the notification's project is muted (both of its own `completedEnabled`/`waitingEnabled` overrides off, `ProjectSettingsManager.isNotificationsMuted`). `delivery: "passive"` maps to `priority: "low"`; there is no plugin urgency level, quiet-hours bypass, badge or window-title count. Settings → Notifications lists the silences with an Unsilence.

Session mute crosses the process boundary: `setSessionQuietUntil` (`src/lib/notify.ts`) writes the module-level `_quietUntil`, mirrors to `useNotificationSettingsStore` for the toolbar bell, and calls `window.electron.notification.setSessionMuteUntil` so main-side completion notifications and working-pulse sounds honour the same window.

## Global banner coordinator (Tier 4a)

Top-of-app global banners all contend for a **single slot** through `GlobalBannerCoordinator` (`src/components/Recovery/GlobalBannerCoordinator.tsx`), mounted once (lazily) in `src/components/Layout/AppLayout.tsx`. `useGlobalBannerPriority` (`src/components/Recovery/useGlobalBannerPriority.ts`) resolves the highest-priority active banner:

```
host-crash           backendStatus !== "connected"        (backend unusable now)
  ↓
watchdog-disabled    watchdogStatus === "disabled"        (deadlock detector down)
  ↓
safe-mode            safeMode && !dismissed               (panels not restored after crash loop)
  ↓
restore-confirmation restoreVisible                       (session-recovered, auto-dismiss timer)
  ↓
missing-prerequisite prerequisiteVisible                  (a fatal tool — Git — isn't installed)
  ↓
cloud-sync           cloudSyncService !== null            (environmental warning)
  ↓
rosetta              rosettaVisible                       (x64 build translated on Apple Silicon)
```

Rationale for the order lives inline in `useGlobalBannerPriority.ts`: watchdog sits below host-crash (a live host failure outranks a downed monitor) and above safe-mode (the watchdog protects against the _next_ crash; safe-mode is a consequence of the _previous_ one); `restore-confirmation` stays above everything below it because its auto-dismiss timer only runs while mounted, so it must keep that window; `missing-prerequisite` (#11763) sits below the recovery block — a downed backend is the more urgent read, and the banner self-clears because it re-checks on window focus; an expired forge token is not a global banner at all: it points at the forge pill (`ForgeTokenCallout`, #12831); `rosetta` sits last because nothing in the app can change it — any more actionable banner deserves the slot first.

**Suppressed banners unmount — they are not CSS-hidden.** The coordinator returns exactly one component; the losers are removed from the tree. This is deliberate: mount-driven effects (most notably `RestoreConfirmationBanner`'s auto-dismiss timer) must not run while the banner is invisible. A CSS-hide would leave those timers ticking behind a higher-priority banner.

**Low-priority inbox fallback.** Because a live global banner can be suppressed by a higher-priority one, any suppressible banner whose signal must stay findable also routes a `priority: "low"` inbox `notify()` with a project-scoped `supersedeKey`. The canonical example is `useCloudSyncWarning` (`src/hooks/app/useCloudSyncWarning.tsx`): it sets the `CloudSyncBanner` live surface _and_ fires a one-per-project inbox entry (`supersedeKey: cloud-sync:<projectId>`, `countable: false`, `context.eventKind: "host"`, explicit `priority: "low"` to override the host kind's time-sensitive default). When the banner loses the slot, the audit trail survives in the inbox.

New top-of-app global banners belong in this coordinator, not as additional layout siblings. Region-scoped globals (settings, worktree dashboard — Tier 4b) mount within their own region and do not contend for the slot.

## Tier model → enforcing code

The Tier 0–4b model from `.claude/rules/user-signals.md`, mapped to the machinery:

| Tier | Meaning | Surface / enforcing code |
| --- | --- | --- |
| **0** | Silent log — user can't act differently | `console.warn` / log only; e.g. pty-host FD growth, logged once per episode in main (`electron/ipc/handlers/terminal/events.ts`; demoted from a toast in c41d0ab50) |
| **1** | Ambient indicator — observable, non-blocking | `panel-state-*` frame borders (`ContentPanel`); toolbar pips; flow-status pill |
| **2** | Inline warning banner — risk/threshold, no failure yet | `InlineStatusBanner` warning severity; `TerminalCountWarning` |
| **3** | Inline error banner — pane-local failure + recovery | `InlineStatusBanner` error severity (single-action enforced by `ErrorActionProps`); `TerminalErrorBanner`/`SpawnErrorBanner`/`ReconnectErrorBanner` |
| **4a** | Coordinator-arbitrated global | `GlobalBannerCoordinator` + `useGlobalBannerPriority`; suppressed banners unmount; suppressible ones add a `priority:"low"` inbox fallback |
| **4b** | Region-scoped global | Banner mounted within its own region (settings, worktree dashboard); no top-of-app slot contention |

Cross-cutting routing inside `notify()` (suppression, escalation, rate-limit, quiet gates) sits _underneath_ this — it decides whether a Tier-2/3 _toast or inbox_ signal actually fires, independent of where on the tier ladder the producer chose to sit. Promote/demote heuristics (auto-recovering states stay Tier 1; a stuck state >30s or exhausted retries promotes to Tier 3; multi-terminal failures escalate to Tier 4) are policy in `.claude/rules/user-signals.md`, not encoded in a single switch — they guide where a producer wires its signal.

## Pointers

- Entry point: `src/lib/notify.ts` — read `notify()` top-to-bottom for the full routing order.
- Payload contract: `NotifyPayload` (`src/lib/notify.ts`) and the `CoalesceOptions` mirror.
- Grid-bar selection: `selectGridBarNotification` (`src/store/notificationStore.ts`).
- History/retention/snooze: `src/store/slices/notificationHistorySlice.ts`.
- Banner precedence: `src/components/Recovery/useGlobalBannerPriority.ts`.
- Lint enforcement: the renderer `no-restricted-syntax` block in `eslint.config.js` — banned error+low, action-free error, unprotected success toast, missing `context.eventKind`.

## Related docs

- [Fatal-error spine](./fatal-error-spine.md) — the crash/dirty-exit path that feeds `host-crash` / `safe-mode` / `restore-confirmation` into the banner coordinator.
- [Destructive action safeguards](./destructive-action-safeguards.md) — the parallel confirm-dialog tier model for destructive actions.
