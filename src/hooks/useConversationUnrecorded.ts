import { useEffect, useState } from "react";
import { terminalClient } from "@/clients";
import { usePanelStore } from "@/store";
import { supportsExactSessionCapture } from "@shared/types";
import { isPtyPanel } from "@shared/types/panel";

/**
 * How often a running pane with no conversation id is checked against the host.
 * The first check waits as long, since an id learned from a live run takes a
 * turn and several seconds to land.
 */
export const UNRECORDED_CHECK_INTERVAL_MS = 60_000;

/**
 * Whether the agent this pane launched is running with no conversation id on
 * record (#18552), so a crash or an unclean quit would leave nothing to resume
 * by. An id Main learns while the run goes on stays on the host's record and
 * isn't written to the panel, so the host is asked. False until it has
 * answered, for a pane that already holds an id, and for an agent that isn't
 * reopened by one.
 */
export function useConversationUnrecorded(id: string): boolean {
  const run = usePanelStore((state) => {
    const panel = state.panelsById[id];
    if (!panel || !isPtyPanel(panel) || panel.agentSessionId || panel.isRestarting) return null;
    const agentId = panel.launchAgentId;
    if (!agentId || panel.detectedAgentId !== agentId) return null;
    if (panel.agentState === undefined || panel.agentState === "exited") return null;
    return supportsExactSessionCapture(agentId)
      ? `${id}:${agentId}:${panel.restartKey ?? 0}`
      : null;
  });
  const [unrecordedRun, setUnrecordedRun] = useState<string | null>(null);

  useEffect(() => {
    if (run === null) return;
    let cancelled = false;
    const timer = setInterval(() => {
      terminalClient.getInfo(id).then(
        (info) => {
          if (cancelled) return;
          if (info.agentSessionId) clearInterval(timer);
          setUnrecordedRun(info.agentSessionId ? null : run);
        },
        // An unanswered check says nothing either way.
        () => {}
      );
    }, UNRECORDED_CHECK_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [id, run]);

  return run !== null && unrecordedRun === run;
}
