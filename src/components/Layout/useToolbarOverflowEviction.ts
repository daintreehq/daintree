import { useEffect } from "react";
import type React from "react";
import type { AnyToolbarButtonId } from "@shared/types/toolbar";
import { useUIStore } from "@/store/uiStore";
import { closePluginToolbarPopoverIfHidden } from "./PluginToolbarPopover";
import { closeLinksLauncherForHiddenButton } from "./LinksLauncher";
import type { ForgeStatsHandle } from "./ForgeStatsToolbarButton";

export interface ToolbarOverflowEvictionInput {
  measuredLeftOverflow: AnyToolbarButtonId[];
  measuredRightOverflow: AnyToolbarButtonId[];
  demotedIds: ReadonlySet<AnyToolbarButtonId>;
  forgeStatsRef: React.RefObject<ForgeStatsHandle | null>;
}

export function useToolbarOverflowEviction({
  measuredLeftOverflow,
  measuredRightOverflow,
  demotedIds,
  forgeStatsRef,
}: ToolbarOverflowEvictionInput) {
  // Close open dropdowns when their buttons move into overflow. Keyed on the
  // overflow hook's own results and the demoted set, not the merged lists:
  // those are rebuilt whenever the button registry is (a problem count, a
  // hover), and re-running on each would shut a forge dropdown the
  // user just opened from the `…` menu of a project that demotes the pill.
  useEffect(() => {
    const overflowSet = new Set<AnyToolbarButtonId>([
      ...measuredLeftOverflow,
      ...measuredRightOverflow,
      ...demotedIds,
    ]);
    if (overflowSet.has("forge-stats")) {
      forgeStatsRef.current?.closeAll();
    }
    if (overflowSet.has("notification-center")) {
      useUIStore.getState().closeNotificationCenter();
    }
    // Portaled out of the toolbar; its links are rows of the `…` menu that took
    // the button now.
    if (overflowSet.has("links-launcher")) {
      closeLinksLauncherForHiddenButton(
        measuredRightOverflow.includes("links-launcher") ? "right" : "left"
      );
    }
    // A plugin popover is portaled too. It hangs off a promoted button or the
    // tray, so it closes with whichever one moved, and focus goes where the
    // command lives now: the `…` trigger on the side that took it, since the
    // other side's trigger is display:none and untabbable when it has no overflow.
    const hiddenIds: ReadonlySet<string> = overflowSet;
    const rightHiddenIds: readonly string[] = measuredRightOverflow;
    closePluginToolbarPopoverIfHidden(
      (opening) =>
        (opening.origin === "button" && hiddenIds.has(opening.buttonId)) ||
        (opening.origin === "tray" && hiddenIds.has("plugin-tray")),
      (opening) =>
        rightHiddenIds.includes(opening.origin === "tray" ? "plugin-tray" : opening.buttonId)
          ? "right"
          : "left"
    );
  }, [
    measuredLeftOverflow,
    measuredRightOverflow,
    demotedIds,
    // A stable ref: listed for the linter, never a rerun.
    forgeStatsRef,
  ]);
}
