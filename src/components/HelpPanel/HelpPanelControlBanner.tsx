import { Lock } from "lucide-react";
import { InlineStatusBanner, type BannerAction } from "@/components/Terminal/InlineStatusBanner";
import { takeControl, useTakeControlBusy } from "@/components/Recovery/takeControl";
import { useControlFacts } from "@/components/Recovery/driveLeaseState";
import {
  controlHolderSentence,
  takeControlAriaLabel,
  takeControlSentence,
} from "@/components/Recovery/recoveryCopy";
import { useHostConnectionStore } from "@/store/hostConnectionStore";
import { useLinkDownHost } from "@/hooks/useHostConnection";
import type { HelpControlHold } from "@/controllers/helpDriveLease";

const WAITS = "Start, restart and stop the assistant here once this window has control.";

/**
 * The assistant's lane while this window can't change its sessions (#18396):
 * the host refuses every start, restart, stop and discard from it. When another
 * device has control, the panel says who and offers it here, as a pane, a file
 * or a plugin view does; while a remote view still waits to hear who has it,
 * or the host's link is down, there is nothing to take yet. A running session
 * keeps its output, and once control lands the same controls work without
 * reopening the panel.
 */
export function HelpPanelControlBanner({
  workspaceId,
  hold,
  terminalId,
}: {
  workspaceId: string;
  hold: HelpControlHold;
  /** The lane's terminal, so the keyboard comes back to it once control lands. */
  terminalId: string | null;
}) {
  const facts = useControlFacts();
  const busy = useTakeControlBusy(workspaceId);
  const linkDownHost = useLinkDownHost();
  const hostName = useHostConnectionStore((s) => s.hostName ?? s.hostId ?? "the host");
  const holder = facts !== null && facts.projectId === workspaceId ? facts : null;

  let title: string;
  let description = WAITS;
  if (linkDownHost !== null) {
    title = `Waiting for ${linkDownHost}`;
  } else if (hold === "unknown") {
    title = `Waiting for ${hostName} to confirm who has control`;
  } else if (holder !== null) {
    title = controlHolderSentence(holder);
    description = `${WAITS} ${takeControlSentence(holder)}`;
  } else {
    title = "Another device has control of this project";
  }

  const actions: BannerAction[] =
    linkDownHost === null && hold === "driven-elsewhere"
      ? [
          {
            id: "take-control",
            label: "Take control",
            ...(holder !== null && { ariaLabel: takeControlAriaLabel(holder) }),
            variant: "primary",
            loading: busy,
            loadingPresentation: "labelled",
            onClick: () => void takeControl(workspaceId, terminalId ?? undefined),
          },
        ]
      : [];

  return (
    <InlineStatusBanner
      icon={Lock}
      severity="neutral"
      layout="stacked"
      animated={false}
      role="status"
      // Said once for the window by the lease state, never per surface.
      ariaLive="off"
      data-testid="help-control-held-banner"
      title={title}
      description={description}
      actions={actions}
    />
  );
}
