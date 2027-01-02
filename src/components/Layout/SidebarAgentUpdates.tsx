import { CircleArrowUp } from "@/components/icons";
import { SidebarFooterGlyph } from "@/components/Layout/SidebarFooterGlyph";
import { pluralize } from "@/lib/pluralize";
import { actionService } from "@/services/ActionService";
import { useAgentUpdatesStore } from "@/store/agentUpdatesStore";

/**
 * How many installed agent CLIs are behind their latest release, on the machine
 * this window's agents run on (#18599). Nothing at all when none is. Opens the
 * list in Settings, which is where updating them happens.
 */
export function SidebarAgentUpdates() {
  const count = useAgentUpdatesStore(
    (state) => state.snapshot?.rows.filter((row) => row.updateAvailable).length ?? 0
  );
  if (count === 0) return null;
  return (
    <button
      type="button"
      data-sidebar-agent-updates=""
      className="flex min-h-7 w-full shrink-0 items-center gap-2 px-4 py-1.5 text-left transition-colors hover:bg-overlay-subtle focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-primary"
      onClick={() =>
        void actionService.dispatch(
          "app.settings.openTab",
          { tab: "agents", subtab: "general", sectionId: "agents-updates" },
          { source: "user" }
        )
      }
    >
      <SidebarFooterGlyph>
        <CircleArrowUp className="size-3 text-text-secondary" aria-hidden="true" />
      </SidebarFooterGlyph>
      <span className="min-w-0 truncate text-2xs font-medium text-text-secondary">
        {pluralize(count, "agent CLI update")}
      </span>
    </button>
  );
}
