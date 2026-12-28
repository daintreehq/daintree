import { useEffect, useRef, useState, type MouseEvent, type Ref } from "react";
import {
  Clock,
  MoreHorizontal,
  Copy,
  Bug,
  ArrowRight,
  Archive,
  ArchiveRestore,
  Mail,
  MailOpen,
  BellMinus,
  BellOff,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { SEVERITY_GLYPH } from "@/lib/statusSeverity";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { DismissButton } from "@/components/ui/DismissButton";
import { ARIA_DISABLED_CLASSES } from "@/components/ui/ariaDisabled";
import { PALETTE_ROW_FOCUS_CLASS } from "@/components/ui/paletteRowStyles";
import type {
  NotificationHistoryAction,
  NotificationHistoryEntry,
} from "@/store/slices/notificationHistorySlice";
import { actionService } from "@/services/ActionService";
import { EVENT_KIND_LABEL, isGlobalOnlyEventKind, notify } from "@/lib/notify";
import { useSilenceableEventKind } from "@/hooks/useSilenceableEventKind";
import { projectIdFromPluginInstanceKey } from "@shared/types/plugin";
import type { NotificationType } from "@/store/notificationStore";
import { DURATION_150, DURATION_250 } from "@/lib/animationUtils";
import { copyWithToast } from "@/lib/copyWithToast";
import {
  formatNotificationCountAriaLabel,
  formatNotificationCountGlyph,
} from "./notificationCount";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuMeta,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  SNOOZE_DURATION_OPTIONS,
  SNOOZE_LABEL,
  resolveSnoozeDuration,
  type SnoozeDurationOption,
} from "@shared/utils/snoozeTimestamps";
import {
  useNotificationDestination,
  useNotificationRowSource,
  useNotificationSource,
} from "./notificationSource";
import {
  goToNotificationSource,
  panelActionContext,
  panelActionTarget,
  runNotificationAction,
} from "./notificationNavigation";
import {
  NOTIFICATION_UNAVAILABLE_LABEL,
  hasNotificationAddress,
  type NotificationDestination,
} from "@/lib/notificationDestination";
import { useProjectSettingsStore } from "@/store/projectSettingsStore";
import { useProjectStore } from "@/store/projectStore";
import { pluginSilenceScope } from "@/lib/notificationSourceLabel";
import { useUIStore } from "@/store/uiStore";
import { CountBadge } from "@/components/ui/badge";
import { TruncatedTooltip } from "@/components/ui/TruncatedTooltip";
import { FactSeparator } from "@/components/ui/FactSeparator";

const snoozedUntilFormatter = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  hour: "numeric",
  minute: "2-digit",
});

const wakeTimeFormatter = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
});

/**
 * When a snooze would end, as the picker previews it. A same-day wake is just
 * the time; anything later names the day, because "8:00 AM" alone doesn't say
 * which morning "Until tomorrow" means.
 */
export function formatSnoozeWake(wakeAt: number, now: Date = new Date()): string {
  const target = new Date(wakeAt);
  return target.toDateString() === now.toDateString()
    ? wakeTimeFormatter.format(target)
    : snoozedUntilFormatter.format(target);
}

/** The row's own words, for control names that have to say which row they act on. */
function rowLabel(entry: NotificationHistoryEntry): string {
  if (entry.title) return entry.title;
  const message = typeof entry.message === "string" ? entry.message : "";
  return message.length > 60 ? `${message.slice(0, 57)}…` : message || "notification";
}

// What a click inside the row can land on that is not the row: its recovery
// actions, its menu and dismiss controls, and the menu's own items.
const ROW_NESTED_CONTROL_SELECTOR =
  'button, a, input, select, textarea, [contenteditable="true"], [role="menuitem"]';

/**
 * The options trigger beside the row's dismiss: the same ghost `icon-xs` box
 * and 14px glyph as `DismissButton`, ringed inside the row because the
 * popover's scroller clips anything drawn outside it.
 */
const ROW_CONTROL_CLASS = "shrink-0 [&_svg]:size-3.5 focus-visible:-outline-offset-2";

const TYPE_CONFIG = {
  success: { icon: SEVERITY_GLYPH.success, className: "text-status-success" },
  error: { icon: SEVERITY_GLYPH.error, className: "text-status-error" },
  info: { icon: SEVERITY_GLYPH.info, className: "text-status-info" },
  warning: { icon: SEVERITY_GLYPH.warning, className: "text-status-warning" },
};

// `numeric`, like every other clock time in the inbox: `2-digit` printed
// "Yesterday 04:05 AM" a row away from "Yesterday 11:05 PM".
const yesterdayTimeFormatter = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
});
const sameYearFormatter = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
});
const priorYearFormatter = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  year: "numeric",
});
const absoluteFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: "full",
  timeStyle: "short",
});

function formatNotificationTimestamp(timestamp: number): {
  label: string;
  absolute: string;
} {
  const now = new Date();
  const date = new Date(timestamp);
  const absolute = absoluteFormatter.format(date);

  if (date.toDateString() === now.toDateString()) {
    const seconds = Math.floor((now.getTime() - date.getTime()) / 1000);
    if (seconds < 60) return { label: "just now", absolute };
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return { label: `${minutes}m ago`, absolute };
    const hours = Math.floor(minutes / 60);
    return { label: `${hours}h ago`, absolute };
  }

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) {
    return { label: `Yesterday ${yesterdayTimeFormatter.format(date)}`, absolute };
  }

  if (date.getFullYear() === now.getFullYear()) {
    return { label: sameYearFormatter.format(date), absolute };
  }

  return { label: priorYearFormatter.format(date), absolute };
}

interface NotificationCenterEntryProps {
  entry: NotificationHistoryEntry;
  displayType?: NotificationType;
  threadCount?: number;
  isNew?: boolean;
  onDismiss?: () => void;
  rowRef?: Ref<HTMLDivElement>;
  tabIndex?: number;
  role?: string;
  onFocus?: () => void;
  onDropdownOpenChange?: (open: boolean) => void;
  /**
   * When true, the parent (NotificationCenter) is requesting that the snooze
   * picker open programmatically for this row — set by the `h` keybinding.
   * The row consumes the request via `onConsumeSnoozePending` after opening
   * so the same flag doesn't reopen the menu on subsequent renders.
   */
  isSnoozePending?: boolean;
  isSnoozed?: boolean;
  snoozedUntil?: number;
  onConsumeSnoozePending?: () => void;
  onSnooze?: (option: SnoozeDurationOption) => void;
  onUnsnooze?: () => void;
  /** Row-menu twins of the list's `e` and `u` keys; absent, the item is too. */
  onArchive?: () => void;
  onToggleRead?: () => void;
  /** Archive's inverse, offered in the Archived tab. */
  onRestore?: () => void;
  /**
   * True under a grouped section header, which already names the row's host,
   * project and worktree; the row then names only what the header can't (a
   * plugin).
   */
  grouped?: boolean;
}

export function NotificationCenterEntry({
  entry,
  displayType,
  threadCount,
  isNew = false,
  onDismiss,
  rowRef,
  tabIndex,
  role,
  onFocus,
  onDropdownOpenChange,
  isSnoozePending = false,
  isSnoozed = false,
  snoozedUntil,
  onConsumeSnoozePending,
  onSnooze,
  onUnsnooze,
  onArchive,
  onToggleRead,
  onRestore,
  grouped = false,
}: NotificationCenterEntryProps) {
  const config = TYPE_CONFIG[displayType ?? entry.type];
  const Icon = config.icon;
  const source = useNotificationSource(entry.context);
  const label = rowLabel(entry);
  const showSnoozeLine = isSnoozed && snoozedUntil !== undefined;
  const metaSource = useNotificationRowSource(entry.context, grouped);
  const destination = useNotificationDestination(entry.context);
  const navigable = destination.kind !== "none";
  // Rows from another project or machine already name it, so saying it again
  // in the status would be noise; the menu still gives it as the reason.
  const unavailableLabel =
    destination.kind === "none" &&
    destination.reason &&
    destination.reason !== "other-project" &&
    destination.reason !== "other-host"
      ? NOTIFICATION_UNAVAILABLE_LABEL[destination.reason]
      : null;

  // The body is the link; the controls inside it are their own targets. React
  // bubbles a portalled menu's clicks through this row too, so a click that
  // did not land inside the row's own DOM is not the row's.
  const handleRowClick = (e: MouseEvent<HTMLDivElement>) => {
    if (e.defaultPrevented) return;
    const target = e.target;
    if (!(target instanceof Element) || !e.currentTarget.contains(target)) return;
    if (target.closest(ROW_NESTED_CONTROL_SELECTOR)) return;
    // Selecting the row's text to copy it ends in a click; the record stays
    // readable. A selection elsewhere in the app is not this gesture.
    const selection = typeof window !== "undefined" ? window.getSelection() : null;
    if (
      selection &&
      !selection.isCollapsed &&
      selection.anchorNode &&
      e.currentTarget.contains(selection.anchorNode)
    ) {
      return;
    }
    void goToNotificationSource(entry.context, entry.id);
  };

  const showChip =
    typeof threadCount === "number" && Number.isFinite(threadCount) && threadCount > 1;
  // Leading-edge throttle: bump the chip's React `key` to remount the span and
  // restart the CSS animation, but suppress re-fires within DURATION_250 so
  // chatty agent-state churn (#6427) doesn't strobe the chip. The displayed
  // count still updates immediately — only the animation trigger is gated.
  const safeCount = threadCount ?? 0;
  const lastCountRef = useRef(safeCount);
  const lastBumpTimeRef = useRef(0);
  const [bumpKey, setBumpKey] = useState(0);
  useEffect(() => {
    if (safeCount <= lastCountRef.current) {
      lastCountRef.current = safeCount;
      return;
    }
    lastCountRef.current = safeCount;
    const now = Date.now();
    if (now - lastBumpTimeRef.current < DURATION_250) return;
    lastBumpTimeRef.current = now;
    setBumpKey((k) => k + 1);
  }, [safeCount]);

  return (
    <div
      ref={rowRef}
      tabIndex={tabIndex}
      role={role}
      onFocus={onFocus}
      onClick={navigable ? handleRowClick : undefined}
      data-navigable={navigable ? "true" : undefined}
      className={cn(
        "group relative flex items-start gap-2 py-2.5 pl-4 pr-3 transition-colors",
        // A row with nowhere to go does not dress as a link. `group` stays, so
        // hovering still reveals the row's own controls.
        navigable ? "cursor-pointer hover:bg-overlay-subtle" : "cursor-default",
        // The shared palette-row focus treatment, not a bespoke ring: `outline`
        // survives Windows High Contrast where a box-shadow ring does not, and
        // the offset is negative because this row is full-bleed inside three
        // nested clipping ancestors (ScrollShadow's scrollport and wrapper, and
        // the popover itself), so an outset outline loses all four sides.
        tabIndex !== undefined && PALETTE_ROW_FOCUS_CLASS,
        // The row the list's cursor is on wears the app's one highlighted-row
        // fill; the accent ring is the focus anchor on top of it, not the mark.
        // Both high-contrast modes keep that ring as the fill's outline.
        tabIndex !== undefined &&
          "focus-visible:bg-overlay-highlight contrast-more:focus-visible:outline-2 forced-colors:focus-visible:outline-2"
      )}
    >
      <div
        className={cn(
          "flex w-4 shrink-0 items-center justify-center",
          // Grid row 1 is 24px tall on a titled row — the trailing rail's
          // controls set that height and the title centres inside it. The icon
          // is a flex sibling of that grid rather than a cell in it, so
          // `items-start` parked it at the top of a 16px box and left it 4px
          // above the title it labels. Matching the height and centring in it
          // puts the two on the same optical line. An untitled row has no such
          // cell: its message starts at the top of the track, which is where a
          // top-aligned icon already sits, so that case keeps its natural box.
          entry.title ? "h-6" : "h-4",
          config.className
        )}
      >
        {/* The dot is aria-hidden, so unread was carried by nothing but colour
            and a heavier title weight — neither of which reaches a screen
            reader. First in the row's DOM order, which is where it reads. */}
        {isNew && <span className="sr-only">Unread. </span>}
        <Icon className="h-4 w-4" />
      </div>
      {/* Unread sits in the row's own gutter, on the first line, in one
          column down the list. Badged onto the severity glyph's corner it
          nicked the triangle and the circle that carry severity, and the eye
          had to inspect each icon to find it. The 16px inset already holds
          it, so read rows keep the same text column. After the icon in the
          DOM, so the row's leading in-flow child is the same read or unread. */}
      {isNew && (
        <span
          aria-hidden="true"
          // The handle the `forced-colors: active` block repaints: the UA
          // forces this background to Canvas, and an untitled unread row has
          // no other visual unread signal.
          data-notification-unread="true"
          className={cn(
            "absolute left-[5px] h-1.5 w-1.5 rounded-full bg-status-info",
            // Centred on the first line: the 24px title track on a titled row,
            // the message's first line on an untitled one.
            entry.title ? "top-[19px]" : "top-[15px]"
          )}
        />
      )}
      <div className="grid flex-1 min-w-0 grid-cols-[minmax(0,1fr)_auto] gap-x-2">
        {entry.title && (
          <div className="col-start-1 row-start-1 flex min-w-0 items-center gap-1.5">
            {/* The title is what the notification concerns, so a clipped one
                says so in full on hover. Not focusable: the row is the stop. */}
            <TruncatedTooltip content={entry.title} focusable={false}>
              <p
                className={cn(
                  "min-w-0 text-xs text-text-primary truncate",
                  isNew ? "font-semibold" : "font-normal"
                )}
              >
                {entry.title}
              </p>
            </TruncatedTooltip>
            {showChip && (
              <CountBadge
                key={bumpKey}
                // Spoken as "N events"; the capped glyph ("99+") is for the eye.
                label={formatNotificationCountAriaLabel(safeCount)}
                // Handle for the forced-colors repaint — the tint fill is forced
                // to Canvas there, leaving a bare numeral that reads as part of
                // the title.
                data-notification-count="true"
                style={{ animationDuration: `${DURATION_150}ms` }}
                className={cn("min-w-[2.5ch]", bumpKey > 0 && "animate-badge-bump")}
              >
                {formatNotificationCountGlyph(safeCount)}
              </CountBadge>
            )}
          </div>
        )}
        {/* A titled row's message spans both columns on row 2, under the rail,
            so it gets the full width. An untitled row has nothing else to put
            on row 1, so the message takes that cell instead — otherwise the
            rail sits alone against an empty gutter and the row wastes a line.
            It wraps inside column 1 there, which costs nothing at the widths
            this popover actually uses: the rail is about 100px for a relative
            stamp, and a message long enough to wrap at 210px was already
            wrapping at 312px. */}
        {/* Untitled, the message is the row's headline, so it takes the
            title's ink and its unread weight; in secondary ink it read as the
            supporting line of a row that had none. */}
        {entry.title && entry.message === "" ? null : (
          <p
            className={cn(
              // pre-line: a row that lists several items, one per line,
              // keeps its line breaks (#18440).
              "text-xs leading-snug break-words whitespace-pre-line",
              entry.title
                ? "col-span-2 row-start-2 text-text-secondary"
                : cn(
                    "col-start-1 row-start-1 min-w-0 text-text-primary",
                    isNew ? "font-semibold" : "font-normal"
                  )
            )}
          >
            {entry.message}
          </p>
        )}
        {showChip && !entry.title && (
          <CountBadge
            key={bumpKey}
            label={formatNotificationCountAriaLabel(safeCount)}
            data-notification-count="true"
            style={{ animationDuration: `${DURATION_150}ms` }}
            className={cn(
              "col-span-2 row-start-2 mt-0.5 justify-self-start min-w-[2.5ch]",
              bumpKey > 0 && "animate-badge-bump"
            )}
          >
            {formatNotificationCountGlyph(safeCount)}
          </CountBadge>
        )}
        {/* Where it came from, and on a snoozed row when it comes back: quiet
            lines under the message rather than more weight on the title line.
            At fleet volume "Tests failed" is only half a fact until it says
            which worktree. They get a line each; side by side, the source was
            truncated to a fragment on the one tab that shows both. */}
        {showSnoozeLine && (
          <p
            data-testid="notification-snoozed-indicator"
            className="col-span-2 row-start-3 mt-0.5 flex items-center gap-1 text-2xs text-text-secondary"
          >
            <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />
            Snoozed until {formatSnoozeWake(snoozedUntil)}
          </p>
        )}
        {(metaSource || unavailableLabel) && (
          <p
            data-testid="notification-source"
            className={cn(
              "col-span-2 mt-1 flex min-w-0 items-baseline gap-1 text-2xs text-text-secondary",
              showSnoozeLine ? "row-start-4" : "row-start-3"
            )}
          >
            {metaSource && (
              <TruncatedTooltip content={metaSource} focusable={false}>
                <span className="min-w-0 truncate">{metaSource}</span>
              </TruncatedTooltip>
            )}
            {/* Kept when the name truncates, and on a grouped row that
                carries no name: the record stays readable, and this says
                that it no longer leads anywhere. */}
            {unavailableLabel && (
              <span
                data-testid="notification-destination-unavailable"
                // `gap`, not spaces: a leading space is the first thing in a
                // flex item and collapses, which glued the dot to the name.
                className="flex shrink-0 items-baseline gap-1"
              >
                {metaSource && <FactSeparator />}
                {unavailableLabel}
              </span>
            )}
          </p>
        )}
        {entry.actions && entry.actions.length > 0 && (
          <div className="col-span-2 row-start-5 mt-1.5 flex flex-wrap gap-1.5">
            {entry.actions.map((action, index) => (
              <RowActionButton key={`${action.actionId}-${index}`} action={action} entry={entry} />
            ))}
          </div>
        )}
        {/* One stable rail — the row's trailing metadata and management
            controls, held in a grid cell rather than an overlay or a float.

            The old build cross-faded the metadata out and covered it with an
            absolutely positioned layer carrying its own `bg-overlay-raised`
            fill, so time — the orientation cue the inbox exists to provide —
            vanished at exactly the moment the user was inspecting the row, and
            on the Snoozed tab took the snooze state with it. It was also the
            only metadata-covering action layer in the app. Now nothing moves
            and nothing is covered: the controls hold their place at every
            state, quiet at rest and stronger under the pointer, which is the
            treatment the worktree card's action toolbar already uses here.
            Keeping them in flow is what makes them reachable on a touch screen,
            where there is no hover to reveal anything.

            Grid, not a flex sibling and not a float. A flex sibling subtracts
            its width from every line of the row rather than the one it sits on,
            which cost the default message a line and the dense one two. A float
            fixes that but has to precede the content it shifts, which put the
            management controls ahead of the title, message and recovery actions
            in DOM order — so tabbing reached Dismiss before "Pull and rebase",
            and a screen reader read the metadata before the event. Explicit
            grid placement gets both: this rail is last in the DOM and reads
            last, but paints in row 1's trailing column, and the message and
            actions below it span the full width. */}
        {/* `min-h-6` and `self-start` pin the first line to 24px and hold the
            rail on it: the icon opposite is centred against that height, and an
            untitled row whose message wraps must not drag the controls down to
            the middle of the block they act on. */}
        <div
          className={cn(
            "col-start-2 row-start-1 flex min-h-6 items-center self-start gap-1.5",
            // An untitled row's first line is its message, 16.5px of text-xs
            // against this 24px rail. Pulling the rail up and down by 4px puts
            // its centre on that line instead of 4px below it.
            !entry.title && "-my-1"
          )}
        >
          {(() => {
            const ts = formatNotificationTimestamp(entry.timestamp);
            return (
              <span
                data-testid="notification-timestamp"
                title={ts.absolute}
                aria-label={ts.absolute}
                // A solid token, not `text-daintree-text/40`: slash-alpha
                // composites against whatever is behind it and read at ~3.2:1
                // here. `theme-tokens.md` gates `text-secondary` at >=3:1 across
                // every theme and prefers a solid token for exactly this.
                className="text-3xs text-text-secondary tabular-nums"
              >
                {ts.label}
              </span>
            );
          })()}
          <RowOptionsMenu
            entry={entry}
            rowLabel={label}
            onDropdownOpenChange={onDropdownOpenChange}
            isSnoozePending={isSnoozePending}
            isSnoozed={isSnoozed}
            snoozedUntil={snoozedUntil}
            onConsumeSnoozePending={onConsumeSnoozePending}
            onSnooze={onSnooze}
            onUnsnooze={onUnsnooze}
            isRead={!isNew}
            onArchive={onArchive}
            onToggleRead={onToggleRead}
            onRestore={onRestore}
            // App-level rows have no source worth naming; every other kind,
            // host- and plugin-only ones included, gets it in full here.
            source={
              entry.context?.projectId ||
              entry.context?.worktreeId ||
              entry.context?.hostName ||
              entry.context?.plugin
                ? source
                : undefined
            }
            destination={destination}
          />
          {onDismiss && (
            <DismissButton
              aria-label={`Dismiss ${label}`}
              onClick={(e) => {
                e.stopPropagation();
                onDismiss();
              }}
              className="focus-visible:-outline-offset-2"
            />
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * One of the row's recovery actions. "Go to terminal" is judged by its panel,
 * the way the row is: a trashed or vanished panel makes it unavailable with
 * the row's own reason, rather than a button that runs and does nothing.
 */
function RowActionButton({
  action,
  entry,
}: {
  action: NotificationHistoryAction;
  entry: NotificationHistoryEntry;
}) {
  const panelId = panelActionTarget(action);
  const panelDestination = useNotificationDestination(
    panelId ? panelActionContext(entry.context, panelId) : undefined
  );
  const manifest = panelId ? null : actionService.get(action.actionId);
  let unavailableReason: string | null;
  if (panelId) {
    unavailableReason =
      panelDestination.kind !== "none"
        ? null
        : NOTIFICATION_UNAVAILABLE_LABEL[panelDestination.reason ?? "gone"];
  } else {
    unavailableReason =
      manifest !== null && manifest.enabled
        ? null
        : (manifest?.disabledReason ?? "Action unavailable");
  }
  const isAvailable = unavailableReason === null;
  const button = (
    <Button
      // Same mapping as the toast, grid bar and inline banners: the
      // recommended action is outlined, the alternative is ghost,
      // and severity stays on the row's icon.
      variant={action.variant === "secondary" ? "ghost" : "outline"}
      size="xs"
      // Handle for the `forced-colors: active` block in index.css:
      // the UA flattens outline and ghost to the same border, so
      // this restores the primary's heavier one.
      data-notification-action={action.variant === "secondary" ? "secondary" : "primary"}
      aria-disabled={!isAvailable || undefined}
      onClick={
        isAvailable
          ? () => void runNotificationAction(action, { id: entry.id, context: entry.context })
          : undefined
      }
      // A list row takes the inline banner's trim: no raised shadow.
      className={cn("px-2 shadow-none inset-shadow-none", !isAvailable && ARIA_DISABLED_CLASSES)}
    >
      {action.label}
    </Button>
  );
  // Why it can't run, on the button itself: it stays focusable through
  // aria-disabled, so this costs no extra Tab stop, and a native title never
  // showed on focus at all.
  if (isAvailable) return button;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent side="top">{unavailableReason}</TooltipContent>
    </Tooltip>
  );
}

// Module-level so the try/catch/finally and awaited import() expressions stay
// outside RowOptionsMenu — both bail React Compiler memoization for the
// per-row component.
async function reportNotificationOnGitHub(
  entry: NotificationHistoryEntry,
  messageString: string
): Promise<void> {
  const correlationId = entry.correlationId;
  if (!correlationId) return;
  // Only the reported entry's address carries over — its eventKind and
  // correlation identity describe that entry, not this feedback.
  const { projectId, worktreeId, panelId } = entry.context ?? {};
  const feedbackAddress = {
    ...(projectId ? { projectId } : {}),
    ...(worktreeId ? { worktreeId } : {}),
    ...(panelId ? { panelId } : {}),
  };
  try {
    // Lazy-load the report-flow dependencies so they stay off the boot
    // path — appClient + buildNotificationReportUrl + logger together push
    // the renderer eager-import count past budget when imported statically.
    const [{ appClient }, { buildNotificationReportUrl }, { logError }] = await Promise.all([
      import("@/clients/appClient"),
      import("@/components/ErrorBoundary/buildReportIssueUrl"),
      import("@/utils/logger"),
    ]);
    let envInfo: Awaited<ReturnType<typeof appClient.getVersionInfo>>;
    try {
      envInfo = await appClient.getVersionInfo();
    } catch (envError) {
      logError("Failed to load version info for inbox report", envError);
      envInfo = {
        appVersion: "unknown",
        electron: "unknown",
        chrome: "unknown",
        os: "unknown",
        arch: "unknown",
      };
    }

    const reportMessage =
      entry.title && messageString
        ? `${entry.title} — ${messageString}`
        : entry.title || messageString || "Notification";

    const { url, fullBody, usedClipboardFallback } = buildNotificationReportUrl({
      correlationId,
      message: reportMessage,
      notificationType: entry.type,
      context: entry.context,
      envInfo,
    });

    if (usedClipboardFallback) {
      const writeText = window.electron?.clipboard?.writeText;
      let clipboardOk = false;
      if (writeText) {
        try {
          await writeText(fullBody);
          clipboardOk = true;
        } catch (clipboardError) {
          logError("Failed to copy notification report to clipboard", clipboardError);
        }
      }
      if (clipboardOk) {
        notify({
          type: "info",
          title: "Report details copied",
          message:
            "The full notification report was copied to your clipboard — paste it into the issue body.",
          transient: true,
          priority: "high",
          context: { eventKind: "uiFeedback", ...feedbackAddress },
        });
      } else {
        notify({
          type: "info",
          title: "Report too long to send",
          message: "Couldn't copy the full report. Quote the correlation ID when filing the issue.",
          inboxMessage: "Couldn't copy notification report to clipboard.",
          priority: "high",
          context: { eventKind: "uiFeedback", ...feedbackAddress },
        });
      }
    }

    if (!window.electron?.system?.openExternal) return;
    try {
      const result = await actionService.dispatch(
        "system.openExternal",
        { url },
        { source: "user" }
      );
      if (!result.ok) {
        await window.electron.system.openExternal(url);
      }
    } catch (dispatchError) {
      logError("Failed to open notification report URL", dispatchError);
    }
  } catch (reportError) {
    // buildNotificationReportUrl can surface URIError (lone surrogates in
    // title/message) and JSON.stringify can surface TypeError (circular
    // refs / BigInt in context). Without this catch the rejection escapes
    // the fire-and-forget call site as an unhandled promise.

    console.warn("Failed to build notification report", reportError);
  }
}

/**
 * The silence and mute actions write the project's settings file, and the
 * silence tells no renderer store at all, so the inbox's quiet strip kept
 * describing the state from before the click until the panel reopened.
 */
function refreshProjectOverrides(projectId: string | undefined): void {
  if (!projectId) return;
  void useProjectSettingsStore.getState().loadNotificationOverridesForProjects([projectId]);
}

interface RowOptionsMenuProps {
  entry: NotificationHistoryEntry;
  rowLabel: string;
  onDropdownOpenChange?: (open: boolean) => void;
  isSnoozePending: boolean;
  isSnoozed: boolean;
  snoozedUntil: number | undefined;
  onConsumeSnoozePending?: () => void;
  onSnooze?: (option: SnoozeDurationOption) => void;
  onUnsnooze?: () => void;
  isRead: boolean;
  onArchive?: () => void;
  onToggleRead?: () => void;
  onRestore?: () => void;
  /** Where the row came from, in full — the row's own line truncates it. */
  source?: string;
  destination: NotificationDestination;
}

function RowOptionsMenu({
  entry,
  rowLabel,
  onDropdownOpenChange,
  isSnoozePending,
  isSnoozed,
  snoozedUntil,
  onConsumeSnoozePending,
  onSnooze,
  onUnsnooze,
  isRead,
  onArchive,
  onToggleRead,
  onRestore,
  source,
  destination,
}: RowOptionsMenuProps) {
  const silenceableKind = useSilenceableEventKind(entry.context?.eventKind);
  const plugin = entry.context?.plugin;
  const pluginProjectId = plugin ? projectIdFromPluginInstanceKey(plugin.id) : null;
  const pluginProjectName = useProjectStore((s) =>
    pluginProjectId ? s.projects.find((p) => p.id === pluginProjectId)?.name : undefined
  );
  const hasContextActions = silenceableKind !== null || !!entry.context?.projectId || !!plugin;
  // Not on a filed row: the Snoozed tab never shows archived entries, so a
  // snooze set here vanished into neither tab.
  const supportsSnooze = !!entry.correlationId && !!onSnooze && !entry.archivedAt;
  const messageString = typeof entry.message === "string" ? entry.message : "";
  // Diagnostics affordances. "Report on GitHub" is restricted to error/warning
  // entries so the inbox isn't a vector for filing noise issues on success
  // toasts; correlation ID is still required so reviewers have a join key.
  const supportsCopyCorrelationId = !!entry.correlationId;
  const supportsReportOnGitHub =
    !!entry.correlationId && (entry.type === "error" || entry.type === "warning");
  // Offered whenever the record names a panel or worktree, and disabled with
  // the reason when neither is still there — a row click's twin, never a
  // silent no-op.
  const supportsGoToSource = hasNotificationAddress(entry.context);
  const goToSourceUnavailable =
    destination.kind === "none" && destination.reason
      ? NOTIFICATION_UNAVAILABLE_LABEL[destination.reason]
      : null;
  const hasReportingActions = supportsCopyCorrelationId || supportsReportOnGitHub;
  const hasDiagnosticsActions = hasReportingActions || supportsGoToSource;
  const hasTriageActions = !!onToggleRead || !!onArchive || !!onRestore;
  const hasActions =
    hasTriageActions || hasContextActions || supportsSnooze || hasDiagnosticsActions;
  const [open, setOpen] = useState(false);
  // `h` asks for the snooze durations, not the whole menu, so it opens a menu
  // of just those. A controlled submenu opened in the same frame as its parent
  // never mounted, and the programmatic open left focus on <body>.
  const [snoozeOnly, setSnoozeOnly] = useState(false);
  const menuContentRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  // Set when `h` opened the menu. That path started on the ROW, and the list's
  // keys only move between rows, so an Escape that handed focus to this
  // trigger (the default) left the user outside j/k.
  const openedFromRowRef = useRef(false);
  // Set by "Go to source"; consumed by the menu's close-autofocus handler.
  const goToSourcePendingRef = useRef(false);
  // Opened from the keyboard with nothing under the pointer, so focus goes on
  // the first duration explicitly. Radix's own open focus left it on <body>
  // for a programmatic open. One frame later so it lands after Radix's.
  useEffect(() => {
    if (!open || !snoozeOnly) return;
    const frame = requestAnimationFrame(() => {
      menuContentRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open, snoozeOnly]);
  const [reportInFlight, setReportInFlight] = useState(false);

  // Programmatic open from the parent's `h` keybinding. Open exactly once
  // per pending request and consume the flag in the same effect so the menu
  // doesn't re-open on subsequent renders.
  useEffect(() => {
    if (!isSnoozePending) return;
    if (!supportsSnooze) {
      onConsumeSnoozePending?.();
      return;
    }
    setSnoozeOnly(!isSnoozed);
    openedFromRowRef.current = true;
    setOpen(true);
    onDropdownOpenChange?.(true);
    onConsumeSnoozePending?.();
  }, [isSnoozePending, supportsSnooze, isSnoozed, onConsumeSnoozePending, onDropdownOpenChange]);

  if (!hasActions) return null;

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) setSnoozeOnly(false);
    onDropdownOpenChange?.(next);
  };

  const handleCopyCorrelationId = () => {
    if (!entry.correlationId) return;
    copyWithToast("Correlation ID", entry.correlationId);
  };

  // The one row-menu item that takes you somewhere else. It only marks the
  // request: Radix restores focus to the trigger after the menu's exit
  // animation, which would land after navigation had already moved focus to
  // the destination and pull it back into the closing inbox. The menu's close
  // handler starts the navigation instead, once there is nothing left to
  // restore.
  const handleGoToSource = () => {
    goToSourcePendingRef.current = true;
  };

  const handleReportOnGitHub = () => {
    if (reportInFlight) return;
    if (!entry.correlationId) return;
    if (entry.type !== "error" && entry.type !== "warning") return;
    // Leaves for the browser, so the inbox closes behind it like Go to source.
    useUIStore.getState().closeNotificationCenter();
    setReportInFlight(true);
    void reportNotificationOnGitHub(entry, messageString).finally(() => {
      setReportInFlight(false);
    });
  };

  const durationItems = SNOOZE_DURATION_OPTIONS.map((option) => (
    <DropdownMenuItem
      key={option}
      onSelect={() => {
        onSnooze?.(option);
      }}
    >
      <Clock data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
      {SNOOZE_LABEL[option]}
      {/* The commitment, before it's made: "Until tomorrow" is 8:00 AM, and
          "Until next week" is Monday. */}
      <DropdownMenuMeta aria-hidden={false} className="pl-6">
        {formatSnoozeWake(resolveSnoozeDuration(option))}
      </DropdownMenuMeta>
    </DropdownMenuItem>
  ));

  return (
    <DropdownMenu open={open} onOpenChange={handleOpenChange}>
      <DropdownMenuTrigger asChild>
        <Button
          ref={triggerRef}
          variant="ghost"
          size="icon-xs"
          aria-label={`Options for ${rowLabel}`}
          onClick={(e) => e.stopPropagation()}
          // `data-[state=open]` so the trigger reads as pressed while its menu
          // is up — the repo's standard open-row cue. Without it nothing said
          // which of the two controls opened the menu.
          className={cn(ROW_CONTROL_CLASS, "data-[state=open]:bg-overlay-raised")}
        >
          <MoreHorizontal />
        </Button>
      </DropdownMenuTrigger>
      {/* Bounded on both sides, matching the panel-header and docked-tab menus:
          a floor so short items do not collapse it, and a ceiling so it cannot
          end up wider than the 360px popover it belongs to — it was overlaying
          three rows of the inbox behind it. */}
      <DropdownMenuContent
        align="end"
        sideOffset={4}
        className="min-w-[200px] max-w-[280px]"
        ref={menuContentRef}
        onCloseAutoFocus={(event) => {
          if (goToSourcePendingRef.current) {
            goToSourcePendingRef.current = false;
            openedFromRowRef.current = false;
            event.preventDefault();
            const row = triggerRef.current?.closest('[role="listitem"]');
            void goToNotificationSource(entry.context, entry.id).then((arrived) => {
              // A source gone since the menu opened leaves the inbox open, and
              // the row, which now says why, takes focus back.
              if (!arrived && row instanceof HTMLElement && row.isConnected) {
                row.focus({ preventScroll: true });
              }
            });
            return;
          }
          if (!openedFromRowRef.current) return;
          openedFromRowRef.current = false;
          const row = triggerRef.current?.closest('[role="listitem"]');
          // A snooze removes the row; the list's own recovery then picks the
          // neighbour. Only a cancel finds the row still here.
          if (row instanceof HTMLElement) {
            event.preventDefault();
            row.focus({ preventScroll: true });
          }
        }}
      >
        {snoozeOnly ? (
          <>
            <DropdownMenuLabel>Snooze</DropdownMenuLabel>
            {durationItems}
          </>
        ) : (
          <>
            {/* The full project and worktree, which the row truncates and a
                grouped row omits. Here it costs no Tab stop, and a keyboard
                user reaches it with the menu they already open for triage. */}
            {/* Which notification, then where from. The source alone left the
                menu naming a place rather than the thing it acts on, and a
                title the row truncates was readable nowhere from the keyboard. */}
            {(entry.title || source) && (
              <>
                <DropdownMenuLabel className="break-words font-medium normal-case tracking-normal">
                  {entry.title && <span className="block text-text-primary">{entry.title}</span>}
                  {source && (
                    <span className="mt-0.5 block font-normal text-text-secondary">{source}</span>
                  )}
                </DropdownMenuLabel>
                <DropdownMenuSeparator />
              </>
            )}
            {/* Triage first — the same verbs, and the same keys, as the list:
                without these a pointer user could only read or archive one
                notification by learning `u` and `e`, or by doing it to all. */}
            {onToggleRead && (
              <DropdownMenuItem onSelect={onToggleRead} aria-keyshortcuts="U">
                {isRead ? (
                  <Mail data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <MailOpen data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
                )}
                {isRead ? "Mark as unread" : "Mark as read"}
                <DropdownMenuShortcut shortcut="U" />
              </DropdownMenuItem>
            )}
            {onRestore && (
              <DropdownMenuItem onSelect={onRestore}>
                <ArchiveRestore data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
                Move to inbox
              </DropdownMenuItem>
            )}
            {onArchive && (
              <DropdownMenuItem onSelect={onArchive} aria-keyshortcuts="E">
                <Archive data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
                Archive
                <DropdownMenuShortcut shortcut="E" />
              </DropdownMenuItem>
            )}
            {supportsSnooze &&
              (isSnoozed ? (
                <DropdownMenuItem
                  onSelect={() => {
                    onUnsnooze?.();
                  }}
                >
                  <Clock data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
                  {snoozedUntil !== undefined ? (
                    <span>
                      Snoozed until {formatSnoozeWake(snoozedUntil)} <FactSeparator /> Unsnooze
                    </span>
                  ) : (
                    "Unsnooze"
                  )}
                </DropdownMenuItem>
              ) : (
                <DropdownMenuSub>
                  {/* `h` is announced but not drawn: the submenu chevron owns
                      the trailing column, and a key glyph beside it sat off the
                      U and E column above. The `h` menu itself is titled Snooze. */}
                  <DropdownMenuSubTrigger aria-keyshortcuts="H">
                    <Clock data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
                    Snooze
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent>{durationItems}</DropdownMenuSubContent>
                </DropdownMenuSub>
              ))}
            {supportsGoToSource && (
              <DropdownMenuItem
                onSelect={handleGoToSource}
                disabled={!!goToSourceUnavailable}
                aria-keyshortcuts={goToSourceUnavailable ? undefined : "Enter"}
                aria-label={
                  goToSourceUnavailable
                    ? `Go to source, ${goToSourceUnavailable.toLowerCase()}`
                    : undefined
                }
              >
                <ArrowRight data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
                Go to source
                {goToSourceUnavailable ? (
                  <DropdownMenuMeta>{goToSourceUnavailable}</DropdownMenuMeta>
                ) : (
                  <DropdownMenuShortcut shortcut="Enter" />
                )}
              </DropdownMenuItem>
            )}
            {/* Then what to hear less of, and the diagnostics last: on a
                routine row they are the least likely thing anyone wants. */}
            {(hasTriageActions || supportsSnooze || supportsGoToSource) && hasContextActions && (
              <DropdownMenuSeparator />
            )}
            {silenceableKind && (
              <DropdownMenuItem
                onSelect={() => {
                  const projectId = entry.context?.projectId;
                  void actionService
                    .dispatch("project.silenceNotificationKind", {
                      kind: silenceableKind,
                      projectId,
                    })
                    .then(() => refreshProjectOverrides(projectId));
                }}
              >
                <BellMinus data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
                Silence {EVENT_KIND_LABEL[silenceableKind]}
                {entry.context?.projectId && !isGlobalOnlyEventKind(silenceableKind)
                  ? " from this project"
                  : ""}
              </DropdownMenuItem>
            )}
            {plugin && (
              // Main holds the plugin's later notifications back; this row and
              // the rest already in the inbox stay (#13818).
              <DropdownMenuItem
                onSelect={() => {
                  void actionService.dispatch("plugin.setNotificationsSilenced", {
                    pluginId: plugin.id,
                    silenced: true,
                  });
                }}
              >
                <BellMinus data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
                Silence {plugin.name}
                {pluginSilenceScope(pluginProjectId, pluginProjectName)}
              </DropdownMenuItem>
            )}
            {entry.context?.projectId && (
              <DropdownMenuItem
                onSelect={() => {
                  const projectId = entry.context?.projectId;
                  if (!projectId) return;
                  void actionService
                    .dispatch("project.muteNotifications", { projectId })
                    .then(() => refreshProjectOverrides(projectId));
                }}
              >
                <BellOff data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
                Mute project notifications
              </DropdownMenuItem>
            )}
            {(hasTriageActions || supportsSnooze || supportsGoToSource || hasContextActions) &&
              hasReportingActions && <DropdownMenuSeparator />}
            {supportsCopyCorrelationId && (
              <DropdownMenuItem onSelect={handleCopyCorrelationId}>
                <Copy data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
                Copy correlation ID
              </DropdownMenuItem>
            )}
            {supportsReportOnGitHub && (
              <DropdownMenuItem
                disabled={reportInFlight}
                onSelect={() => {
                  void handleReportOnGitHub();
                }}
              >
                <Bug data-menu-icon className="mr-2 h-3.5 w-3.5" aria-hidden="true" />
                Report on GitHub
              </DropdownMenuItem>
            )}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
