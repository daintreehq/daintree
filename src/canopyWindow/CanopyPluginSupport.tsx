import { useEffect } from "react";
import { usePluginUnsavedPanelsReporter } from "@/hooks/app/usePluginUnsavedPanelsReporter";

/**
 * What a plugin's view in this window leans on beyond its own loader, mounted
 * only while some plugin offers one: its unsaved work told to main, so the
 * plugin manager in any window asks before disabling, updating or removing the
 * plugin under it. Custom icons are the window's own, since run rows draw them.
 */
export function CanopyPluginSupport() {
  usePluginUnsavedPanelsReporter();
  // Gone with the last view offered, and the view with it: whatever the
  // reporter last said, nothing of this window is unsaved now. A view clears
  // its own flag a moment after it goes, when nothing is listening any more.
  useEffect(
    () => () => {
      const report = window.electron?.plugin?.reportUnsavedPanels;
      if (report) void report([]).catch(() => {});
    },
    []
  );
  return null;
}
