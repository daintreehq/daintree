import { useEffect, useRef, useState } from "react";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { RadioChoiceGroup, RadioChoiceRow } from "@/components/ui/RadioChoice";
import { notify } from "@/lib/notify";
import { pluralize } from "@/lib/pluralize";
import { useInferenceEndpoints } from "@/hooks/useInferenceEndpoints";
import { getAgentConfig } from "@shared/config/agentRegistry";
import { INFERENCE_API_FAMILY_LABELS } from "@shared/config/inferenceEndpoints";
import type { InferenceEndpointView } from "@shared/types/ipc/inferenceEndpoints";
import { formatErrorMessage } from "@shared/utils/errorMessage";
import { endpointFamilies } from "@shared/utils/inferenceEndpoints";
import { InferenceEndpointDialog } from "./InferenceEndpointDialog";
import { SettingsSection } from "./SettingsSection";
import { SettingsEmptyRow, SettingsGroup, SettingsRow } from "./SettingsGroup";

function agentName(agentId: string): string {
  return getAgentConfig(agentId)?.name ?? agentId;
}

function endpointSummary(endpoint: InferenceEndpointView): string {
  const apis = endpointFamilies(endpoint)
    .map((family) => INFERENCE_API_FAMILY_LABELS[family])
    .join(", ");
  const presets =
    endpoint.presets.length === 0
      ? "No presets"
      : `Presets in ${endpoint.presets.map((preset) => agentName(preset.agentId)).join(", ")}`;
  return `${apis} · ${presets}`;
}

/**
 * Inference endpoints (#18446): a gateway added once, with a linked preset in
 * every installed CLI that can reach it. Editing one here reaches all of them.
 */
export function InferenceEndpointsSection() {
  const { snapshot, error, retry } = useInferenceEndpoints();
  const [editing, setEditing] = useState<InferenceEndpointView | "new" | null>(null);
  const [removing, setRemoving] = useState<InferenceEndpointView | null>(null);
  const [keepPresets, setKeepPresets] = useState<"remove" | "keep">("remove");
  // A confirmed removal hands focus to Add endpoint rather than to a row
  // about to unmount; cancelling still returns to the row.
  const [removeConfirmed, setRemoveConfirmed] = useState(false);
  const endpoints = snapshot?.endpoints ?? [];
  // A retry from the toast asks again about the endpoint as it is by then.
  const latestRef = useRef<InferenceEndpointView[]>([]);
  useEffect(() => {
    latestRef.current = snapshot?.endpoints ?? [];
  }, [snapshot]);

  const addButtonRef = useRef<HTMLButtonElement>(null);
  // Removing the last endpoint moves Add endpoint from the heading into the
  // empty row, a different button, so focus on the old one moves with it.
  const addButtonFocusedRef = useRef(false);
  const attachAddButton = (node: HTMLButtonElement | null) => {
    addButtonRef.current = node;
    if (!node) return;
    const handOff = addButtonFocusedRef.current;
    addButtonFocusedRef.current = false;
    const active = document.activeElement;
    if (handOff && (!active || active === document.body)) node.focus();
    return () => {
      addButtonFocusedRef.current = document.activeElement === node;
      if (addButtonRef.current === node) addButtonRef.current = null;
    };
  };

  const addButton = (
    <Button ref={attachAddButton} size="sm" variant="outline" onClick={() => setEditing("new")}>
      <Plus aria-hidden="true" />
      Add endpoint
    </Button>
  );

  const confirmRemove = (endpoint: InferenceEndpointView) => {
    setRemoveConfirmed(false);
    setKeepPresets("remove");
    setRemoving(endpoint);
  };

  const remove = (endpoint: InferenceEndpointView, presets: "remove" | "keep") => {
    void window.electron.inferenceEndpoints
      .remove({ id: endpoint.id, revision: endpoint.revision, presets })
      .catch((err: unknown) => {
        notify({
          type: "error",
          title: "Couldn't remove endpoint",
          message: formatErrorMessage(err, "The endpoint is still listed in Settings."),
          context: { eventKind: "agent" },
          action: {
            label: "Retry",
            onClick: () => {
              const current = latestRef.current.find((e) => e.id === endpoint.id);
              if (current) confirmRemove(current);
            },
          },
        });
      });
  };

  // An endpoint removed from another view while its edit is open takes the
  // dialog with it.
  const editingEndpoint = editing === "new" || editing === null ? undefined : editing;
  const editingGone =
    editingEndpoint !== undefined &&
    snapshot !== null &&
    !snapshot.endpoints.some((endpoint) => endpoint.id === editingEndpoint.id);

  return (
    <SettingsSection
      id="agents-inference-endpoints"
      title="Inference endpoints"
      description="Your own gateways, each with a linked preset in every agent that can use it. A change here reaches every linked preset at its next launch"
      action={endpoints.length > 0 ? addButton : undefined}
    >
      <SettingsGroup>
        {error ? (
          <SettingsEmptyRow
            action={
              <Button size="sm" variant="outline" onClick={retry}>
                Retry
              </Button>
            }
          >
            {error}
          </SettingsEmptyRow>
        ) : endpoints.length === 0 ? (
          <SettingsEmptyRow action={addButton}>
            Add an endpoint to create a preset for it in every agent that can use it
          </SettingsEmptyRow>
        ) : (
          endpoints.map((endpoint) => (
            <SettingsRow
              key={endpoint.id}
              label={endpoint.name}
              description={endpointSummary(endpoint)}
              control={
                <div className="flex items-center gap-1">
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={`Edit ${endpoint.name}`}
                    onClick={() => setEditing(endpoint)}
                  >
                    <Pencil aria-hidden="true" />
                  </Button>
                  <Button
                    size="icon-sm"
                    variant="ghost-danger"
                    aria-label={`Remove ${endpoint.name}`}
                    onClick={() => confirmRemove(endpoint)}
                  >
                    <Trash2 aria-hidden="true" />
                  </Button>
                </div>
              }
            />
          ))
        )}
      </SettingsGroup>

      <InferenceEndpointDialog
        isOpen={editing !== null && !editingGone}
        onClose={() => setEditing(null)}
        endpoint={editingEndpoint}
        keyStorage={snapshot?.keyStorage ?? "keychain"}
      />

      <ConfirmDialog
        isOpen={removing !== null}
        variant="destructive"
        onClose={() => setRemoving(null)}
        restoreFocusTo={addButtonRef}
        preferRestoreFocusTo={removeConfirmed}
        title={`Remove '${removing?.name ?? "endpoint"}'?`}
        description={
          removing && removing.presets.length > 0
            ? `Daintree forgets the endpoint and its key. Its ${pluralize(removing.presets.length, "preset")}: ${removing.presets
                .map((preset) => `${agentName(preset.agentId)} "${preset.presetName}"`)
                .join(", ")}.`
            : "Daintree forgets the endpoint and its key."
        }
        confirmLabel={keepPresets === "remove" ? "Remove endpoint and presets" : "Remove endpoint"}
        onConfirm={() => {
          const endpoint = removing;
          setRemoveConfirmed(true);
          setRemoving(null);
          if (endpoint) remove(endpoint, endpoint.presets.length > 0 ? keepPresets : "remove");
        }}
      >
        {removing && removing.presets.length > 0 && (
          <RadioChoiceGroup legend="Its presets">
            <RadioChoiceRow
              name="inference-endpoint-presets"
              value="remove"
              checked={keepPresets === "remove"}
              onChange={() => setKeepPresets("remove")}
              label="Remove them"
              description="Panels running on them keep running, and one restarted starts on its agent's own sign-in"
            />
            <RadioChoiceRow
              name="inference-endpoint-presets"
              value="keep"
              checked={keepPresets === "keep"}
              onChange={() => setKeepPresets("keep")}
              label="Keep them"
              description="As ordinary presets on each agent's own sign-in, without the endpoint's URL, model or key"
            />
          </RadioChoiceGroup>
        )}
      </ConfirmDialog>
    </SettingsSection>
  );
}
