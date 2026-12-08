import { Lock } from "lucide-react";
import { InlineStatusBanner } from "@/components/Terminal/InlineStatusBanner";
import { takeControl, useTakeControlBusy } from "@/components/Recovery/takeControl";
import { useControlFacts } from "@/components/Recovery/driveLeaseState";
import {
  controlHolderSentence,
  takeControlAriaLabel,
  takeControlSentence,
} from "@/components/Recovery/recoveryCopy";

/**
 * The assistant's lane while another device has control of its project
 * (#18396): the host refuses every start, restart, stop and discard from this
 * window, so the panel says who has control and offers it here, as a pane,
 * a file or a plugin view does. A running session keeps its output; once
 * control lands, the same controls work without reopening the panel.
 */
export function HelpPanelControlBanner({
  workspaceId,
  terminalId,
}: {
  workspaceId: string;
  /** The lane's terminal, so the keyboard comes back to it once control lands. */
  terminalId: string | null;
}) {
  const facts = useControlFacts();
  const busy = useTakeControlBusy(workspaceId);
  const holder = facts !== null && facts.projectId === workspaceId ? facts : null;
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
      title={holder !== null ? controlHolderSentence(holder) : "Another device has control"}
      description={`Start, restart and stop the assistant here once this window has control.${
        holder !== null ? ` ${takeControlSentence(holder)}` : ""
      }`}
      actions={[
        {
          id: "take-control",
          label: "Take control",
          ...(holder !== null && { ariaLabel: takeControlAriaLabel(holder) }),
          variant: "primary",
          loading: busy,
          loadingPresentation: "labelled",
          onClick: () => void takeControl(workspaceId, terminalId ?? undefined),
        },
      ]}
    />
  );
}
