import { Hourglass, Pause, Unlink, type LucideIcon } from "lucide-react";
import type { TerminalFlowStatus } from "@/types";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useConversationUnrecorded } from "@/hooks/useConversationUnrecorded";
import { usePanelStore } from "@/store";
import { isPtyPanel } from "@shared/types/panel";
import { formatElapsedDuration } from "@/utils/formatElapsedDuration";
import { FactSeparator } from "@/components/ui/FactSeparator";
import { cn } from "@/lib/utils";

// FUTURE_SAB: the `flowStatus` prop is widened to `TerminalFlowStatus` (not
// `PersistableFlowStatus`) so the suspended presentation below remains
// type-safe while `suspended` is a skeleton value with no production producer
// (#9900). Callers in practice only pass `PersistableFlowStatus` values; the
// wider type is purely so the future-sab branch is reachable. When the SAB
// transport path is revived, restore the narrow prop type.

// No `paused-resource-governor`: the governor pauses every terminal on its host
// at once, so that pause shows once for the whole app on the toolbar's
// HostMemoryPauseIndicator rather than on every pane (#12375).
type HoldStatus = Extract<TerminalFlowStatus, "paused-backpressure" | "suspended">;

interface HoldDisplay {
  icon: LucideIcon;
  /** The glyph's accessible name and the tooltip's heading — one name for the state. */
  label: string;
  /** Why it is happening. */
  body: string;
  /** What happens next, on its own line so it never breaks across the cause. */
  recovery: string;
  showsHeldDuration: boolean;
}

// Auto-recovering flow holds are Tier-1 ambient, demoted off `status-warning`
// per docs/architecture/resource-governance.md#173. Each keeps its own glyph.
const HOLD_DISPLAY: Record<HoldStatus, HoldDisplay> = {
  "paused-backpressure": {
    icon: Pause,
    label: "Output paused",
    body: "This terminal is catching up on queued output.",
    recovery: "The pause lifts on its own.",
    showsHeldDuration: true,
  },
  // FUTURE_SAB: `suspended` is only emitted by the SharedArrayBuffer transport
  // path in the PTY host (`BackpressureManager.suspendVisualStream`, see
  // `electron/pty-host/backpressure.ts`). That path is unreachable in
  // production — SharedArrayBuffer is not supported in Electron UtilityProcess
  // (PR #7724, issue #7653) — so this never renders until the SAB transport is
  // revived. See issue #9900.
  suspended: {
    icon: Hourglass,
    label: "Output suspended",
    body: "Streaming stalled.",
    recovery: "Recovers automatically on focus.",
    showsHeldDuration: true,
  },
};

function toHoldStatus(status: TerminalFlowStatus | undefined): HoldStatus | null {
  switch (status) {
    case "paused-backpressure":
    case "suspended":
      return status;
    default:
      return null;
  }
}

// Trails the heading as "Output paused · 12s", the same state-then-duration
// shape as the agent indicator's tooltip beside it, so the hold's name stays
// the first thing read and the duration never reads as a third sentence.
function HeldDuration({ id }: { id: string }) {
  const heldDurationMs = usePanelStore((state) => {
    const panel = state.panelsById[id];
    return panel && isPtyPanel(panel) ? panel.heldDurationMs : undefined;
  });
  if (heldDurationMs == null || heldDurationMs <= 0) return null;
  return (
    <span className="font-normal text-text-secondary tabular-nums">
      {" "}
      <FactSeparator /> {formatElapsedDuration(heldDurationMs)}
    </span>
  );
}

export interface TerminalStatusSlotProps {
  id: string;
  flowStatus?: TerminalFlowStatus;
  /**
   * Submit-lane state for this terminal (#11875). Only `"slow"` renders here —
   * it is the Tier-1 ambient half of the signal. `"stalled"`/`"failed"` escalate
   * to `TerminalSubmitStatusBanner` in the pane, which owns the recovery action.
   */
  submitStatus?: "slow" | "stalled" | "failed";
}

/**
 * Transient pane status as one small glyph, with the explanation in its
 * tooltip. It leads the header's metadata, in the region that absorbs width, so
 * a status coming or going never moves the window controls and never resizes
 * the terminal (#12374).
 *
 * Deliberately no action: a slow submit still has its original Enter armed, so
 * any "send again" affordance would double-submit, and flow holds recover on
 * their own.
 */
export function TerminalStatusSlot({ id, flowStatus, submitStatus }: TerminalStatusSlotProps) {
  const hold = toHoldStatus(flowStatus);
  const isSubmitSlow = submitStatus === "slow";
  // Ambient, since most panes that show it quit cleanly and record it then (#18552).
  const isUnrecorded = useConversationUnrecorded(id);
  const isActive = hold !== null || isSubmitSlow || isUnrecorded;

  const holdDisplay = hold ? HOLD_DISPLAY[hold] : null;
  // Held output is often why a prompt has not landed yet, so the hold owns the
  // glyph; the label and tooltip still name both states.
  const Icon = holdDisplay?.icon ?? (isSubmitSlow ? Hourglass : Unlink);
  const states: string[] = [];
  if (holdDisplay) states.push(holdDisplay.label);
  if (isSubmitSlow)
    states.push(states.length > 0 ? "prompt still sending" : "Prompt still sending");
  if (isUnrecorded) {
    states.push(states.length > 0 ? "session ID not recorded" : "Session ID not recorded");
  }
  const label = states.join(", ");

  // The glyph shows no text, so it takes focus and its tooltip stays up while
  // focused — the tooltip is the only place a keyboard user can read the
  // explanation. The same trigger element renders when nothing is showing, so
  // focus sitting on it when the status clears stays put instead of dropping
  // to the document body; idle, it has no role, no name and no tab stop.
  //
  // aria-live="off" overrides role="status"'s implicit polite live region; the
  // global announcer owns announcements across a multi-pane fleet (#9204).
  return (
    <Tooltip autoDismiss={false}>
      <TooltipTrigger asChild>
        <span
          className={cn(
            "flex h-5 items-center justify-center rounded-sm text-text-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent-primary focus-visible:-outline-offset-2",
            // Idle, it holds no width. Active, it is a 12px mark leading the
            // header's readings, a size under the 14px window controls, so it
            // reads as the pane's condition and never as a fifth button.
            isActive ? "mr-1 w-5" : "w-0 overflow-hidden"
          )}
          role={isActive ? "status" : undefined}
          aria-live="off"
          aria-label={isActive ? label : undefined}
          tabIndex={isActive ? 0 : -1}
        >
          {isActive && <Icon className="h-3 w-3" aria-hidden="true" />}
        </span>
      </TooltipTrigger>
      {isActive && (
        <TooltipContent side="bottom" className="max-w-xs">
          <div className="flex flex-col gap-2">
            {holdDisplay && (
              <div className="flex flex-col gap-0.5">
                <span className="font-medium">
                  {holdDisplay.label}
                  {holdDisplay.showsHeldDuration && <HeldDuration id={id} />}
                </span>
                <span>{holdDisplay.body}</span>
                <span>{holdDisplay.recovery}</span>
              </div>
            )}
            {isSubmitSlow && (
              <div className="flex flex-col gap-0.5">
                <span className="font-medium">Prompt still sending</span>
                <span>Later prompts stay queued so they can&apos;t merge into this one.</span>
              </div>
            )}
            {isUnrecorded && (
              <div className="flex flex-col gap-0.5">
                <span className="font-medium">Session ID not recorded</span>
                <span>If this agent stops unexpectedly, its session may not reopen here.</span>
                <span>Quitting the agent normally usually records it.</span>
              </div>
            )}
          </div>
        </TooltipContent>
      )}
    </Tooltip>
  );
}
