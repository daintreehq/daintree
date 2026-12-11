import { useEffect, useId, useState } from "react";
import { AppDialog } from "@/components/ui/AppDialog";
import { Callout } from "@/components/ui/Callout";
import { Checkbox } from "@/components/ui/checkbox";
import { Field, FieldDescription, FieldLabel, InlineError } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { useCliAvailabilityStore } from "@/store";
import { BUILT_IN_AGENT_IDS } from "@shared/config/agentIds";
import { getAgentConfig } from "@shared/config/agentRegistry";
import {
  CLAUDE_MODEL_ALIASES,
  INFERENCE_API_FAMILIES,
  INFERENCE_API_FAMILY_LABELS,
  INFERENCE_API_FAMILY_URL_HINTS,
  type ClaudeModelAlias,
  type InferenceApiFamily,
} from "@shared/config/inferenceEndpoints";
import type {
  InferenceEndpointFields,
  InferenceEndpointsSnapshot,
  InferenceEndpointView,
} from "@shared/types/ipc/inferenceEndpoints";
import { isAgentInstalled } from "@shared/utils/agentAvailability";
import { formatErrorMessage } from "@shared/utils/errorMessage";
import {
  describeInferenceRoute,
  inferenceAgentFit,
  INFERENCE_NAME_MAX,
  type InferenceAgentFit,
} from "@shared/utils/inferenceEndpoints";

interface InferenceEndpointDialogProps {
  isOpen: boolean;
  onClose: () => void;
  /** The endpoint to edit; absent to add one. */
  endpoint?: InferenceEndpointView;
  keyStorage: InferenceEndpointsSnapshot["keyStorage"];
}

const CLAUDE_ALIAS_LABELS: Record<ClaudeModelAlias, string> = {
  opus: "Opus model",
  sonnet: "Sonnet model",
  haiku: "Haiku model",
};

function fitDetail(fit: InferenceAgentFit): string {
  switch (fit.kind) {
    case "ready": {
      const sets = `${INFERENCE_API_FAMILY_LABELS[fit.route.family]} · sets ${describeInferenceRoute(fit.route).join(", ")}`;
      return fit.route.kind === "env" && fit.route.note ? `${sets} · ${fit.route.note}` : sets;
    }
    case "needs-model":
      return "Needs a default model";
    case "no-family":
      return `Speaks ${fit.families.map((family) => INFERENCE_API_FAMILY_LABELS[family]).join(" or ")}`;
    case "unsupported":
      return fit.reason;
    case "unchecked":
      return "How it takes a custom endpoint isn't confirmed yet";
  }
}

/**
 * Adds an inference endpoint (#18446) and a linked preset in each installed
 * CLI that can reach it, or edits one. Every CLI that could take the endpoint
 * is ticked to start with, beside the variables it would get; the rest say why
 * not. The key is sent once and never shown again.
 */
export function InferenceEndpointDialog({
  isOpen,
  onClose,
  endpoint,
  keyStorage,
}: InferenceEndpointDialogProps) {
  const availability = useCliAvailabilityStore((state) => state.availability);
  const discovered = useCliAvailabilityStore((state) => state.hasRealData);
  const discovering = useCliAvailabilityStore((state) => state.isLoading);
  const discoveryFailed = useCliAvailabilityStore((state) => state.error !== null);
  const isEditing = endpoint !== undefined;
  const [name, setName] = useState("");
  const [families, setFamilies] = useState<Set<InferenceApiFamily>>(new Set());
  const [urls, setUrls] = useState<Partial<Record<InferenceApiFamily, string>>>({});
  const [key, setKey] = useState("");
  const [model, setModel] = useState("");
  const [claudeModels, setClaudeModels] = useState<Partial<Record<ClaudeModelAlias, string>>>({});
  // Create: every ready CLI is ticked unless the person unticked it. Edit: the
  // linked CLIs stay, and the person ticks any others to add.
  const [unticked, setUnticked] = useState<Set<string>>(new Set());
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const formId = useId();

  useEffect(() => {
    if (!isOpen) return;
    setName(endpoint?.name ?? "");
    setFamilies(new Set(INFERENCE_API_FAMILIES.filter((family) => !!endpoint?.baseUrls[family])));
    setUrls({ ...endpoint?.baseUrls });
    setKey("");
    setModel(endpoint?.model ?? "");
    setClaudeModels({ ...endpoint?.claudeModels });
    setUnticked(new Set());
    setTicked(new Set());
    setError(null);
    setIsSaving(false);
  }, [isOpen, endpoint]);

  const baseUrls: Partial<Record<InferenceApiFamily, string>> = {};
  for (const family of families) {
    const url = urls[family]?.trim();
    if (url) baseUrls[family] = url;
  }
  const draft = { baseUrls, model: model.trim() || undefined };
  const linked = new Map(endpoint?.presets.map((preset) => [preset.agentId, preset]));
  const agents = BUILT_IN_AGENT_IDS.filter(
    (agentId) => linked.has(agentId) || isAgentInstalled(availability[agentId])
  ).map((agentId) => ({
    agentId,
    name: getAgentConfig(agentId)?.name ?? agentId,
    fit: inferenceAgentFit(agentId, draft),
    linked: linked.get(agentId),
  }));
  const chosen = agents
    .filter(
      ({ agentId, fit, linked: link }) =>
        !link && fit.kind === "ready" && (isEditing ? ticked.has(agentId) : !unticked.has(agentId))
    )
    .map(({ agentId }) => agentId);
  const showsClaudeModels = linked.has("claude") || chosen.includes("claude");

  const keyStorageProblem =
    keyStorage === "keychain"
      ? null
      : keyStorage === "locked"
        ? "The keychain gave Daintree no key this session, so a key can't be saved. Restart Daintree to try again."
        : "Secure storage is unavailable on this device, so a key can't be saved.";
  const needsKey = !isEditing || key.trim() !== "";
  // Every API ticked needs its URL: one left blank would quietly drop out.
  const canSave =
    !isSaving &&
    name.trim() !== "" &&
    families.size > 0 &&
    Object.keys(baseUrls).length === families.size &&
    (isEditing || key.trim() !== "") &&
    !(needsKey && keyStorageProblem);

  const toggleFamily = (family: InferenceApiFamily, on: boolean) => {
    setFamilies((current) => {
      const next = new Set(current);
      if (on) next.add(family);
      else next.delete(family);
      return next;
    });
    // A gateway usually serves its APIs from one host, so a newly ticked
    // family starts from the URL already typed, to adjust.
    if (on && !urls[family]) {
      const seed = INFERENCE_API_FAMILIES.map((f) => urls[f]).find((url) => url?.trim());
      if (seed) setUrls((current) => ({ ...current, [family]: seed }));
    }
  };

  const toggleAgent = (agentId: string, on: boolean) => {
    const update = (current: Set<string>, add: boolean) => {
      const next = new Set(current);
      if (add) next.add(agentId);
      else next.delete(agentId);
      return next;
    };
    if (isEditing) setTicked((current) => update(current, on));
    else setUnticked((current) => update(current, !on));
  };

  const save = async () => {
    if (!canSave) return;
    setError(null);
    setIsSaving(true);
    const aliases: Partial<Record<ClaudeModelAlias, string>> = {};
    for (const alias of CLAUDE_MODEL_ALIASES) {
      const value = claudeModels[alias]?.trim();
      if (value) aliases[alias] = value;
    }
    const fields: InferenceEndpointFields = {
      name: name.trim(),
      ...(endpoint?.color ? { color: endpoint.color } : {}),
      baseUrls,
      ...(draft.model ? { model: draft.model } : {}),
      claudeModels: aliases,
    };
    try {
      const api = window.electron.inferenceEndpoints;
      if (endpoint) {
        await api.update({
          id: endpoint.id,
          revision: endpoint.revision,
          fields,
          ...(key.trim() ? { key } : {}),
          addAgentIds: chosen,
        });
      } else {
        await api.create({ fields, key, agentIds: chosen });
      }
      setKey("");
      setIsSaving(false);
      onClose();
    } catch (e) {
      setError(formatErrorMessage(e, "Couldn't save the endpoint"));
      setIsSaving(false);
    }
  };

  const close = () => {
    setKey("");
    onClose();
  };

  return (
    <AppDialog
      isOpen={isOpen}
      onClose={close}
      size="md"
      dismissible={!isSaving}
      data-testid="inference-endpoint-dialog"
    >
      <AppDialog.Header>
        <AppDialog.Title>
          {isEditing ? `Edit ${endpoint.name}` : "Add inference endpoint"}
        </AppDialog.Title>
        <AppDialog.CloseButton />
      </AppDialog.Header>

      <AppDialog.Body>
        <form
          id={formId}
          className="space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <Field>
            <FieldLabel>Name</FieldLabel>
            <Input
              value={name}
              maxLength={INFERENCE_NAME_MAX}
              placeholder="My gateway"
              spellCheck={false}
              autoFocus
              onChange={(event) => setName(event.target.value)}
              disabled={isSaving}
              data-testid="inference-endpoint-name"
            />
            <FieldDescription>Each preset it creates is named after it</FieldDescription>
          </Field>

          <fieldset className="space-y-2">
            <legend className="text-sm font-medium text-text-primary">APIs it serves</legend>
            {INFERENCE_API_FAMILIES.map((family) => (
              <FamilyRow
                key={family}
                family={family}
                checked={families.has(family)}
                url={urls[family] ?? ""}
                disabled={isSaving}
                onToggle={(on) => toggleFamily(family, on)}
                onUrlChange={(url) => setUrls((current) => ({ ...current, [family]: url }))}
              />
            ))}
          </fieldset>

          <Field>
            <FieldLabel>Key</FieldLabel>
            <Input
              type="password"
              value={key}
              autoComplete="off"
              spellCheck={false}
              placeholder={isEditing ? "Unchanged" : undefined}
              onChange={(event) => setKey(event.target.value)}
              disabled={isSaving}
              data-testid="inference-endpoint-key"
            />
            <FieldDescription>
              {isEditing
                ? "Sealed in this device's keychain. Enter a new one to replace it in every linked preset"
                : "Sealed in this device's keychain and handed to each launch, never stored in a preset"}
            </FieldDescription>
          </Field>
          {keyStorageProblem && needsKey && (
            <Callout severity="warning">{keyStorageProblem}</Callout>
          )}

          <Field>
            <FieldLabel>Default model</FieldLabel>
            <Input
              value={model}
              spellCheck={false}
              placeholder="Optional for some agents"
              onChange={(event) => setModel(event.target.value)}
              disabled={isSaving}
              data-testid="inference-endpoint-model"
            />
            <FieldDescription>
              The gateway's id for the model every preset starts on, unless a launch picks another
            </FieldDescription>
          </Field>

          {showsClaudeModels && (
            <div className="grid grid-cols-3 gap-3">
              {CLAUDE_MODEL_ALIASES.map((alias) => (
                <Field key={alias}>
                  <FieldLabel>{CLAUDE_ALIAS_LABELS[alias]}</FieldLabel>
                  <Input
                    value={claudeModels[alias] ?? ""}
                    spellCheck={false}
                    placeholder="Optional"
                    onChange={(event) =>
                      setClaudeModels((current) => ({ ...current, [alias]: event.target.value }))
                    }
                    disabled={isSaving}
                  />
                </Field>
              ))}
              <p className="col-span-3 -mt-1 text-xs text-text-secondary">
                What Claude Code&apos;s opus, sonnet and haiku resolve to on this gateway
              </p>
            </div>
          )}

          <fieldset className="space-y-1">
            <legend className="mb-1 text-sm font-medium text-text-primary">
              {isEditing ? "Presets" : "Create presets for"}
            </legend>
            {!discovered && discovering && (
              <p className="text-sm text-text-secondary">Looking for installed agents…</p>
            )}
            {!discovering && agents.length === 0 ? (
              <p className="text-sm text-text-secondary">
                {discoveryFailed
                  ? "Couldn't check which agent CLIs are installed. Presets can be added later by editing the endpoint"
                  : "No agent CLIs are installed"}
              </p>
            ) : (
              <ul className="space-y-1">
                {agents.map(({ agentId, name: agentName, fit, linked: link }) => (
                  <AgentRow
                    key={agentId}
                    label={agentName}
                    detail={link ? `Linked as "${link.presetName}"` : fitDetail(fit)}
                    checked={!!link || chosen.includes(agentId)}
                    disabled={isSaving || !!link || fit.kind !== "ready"}
                    onToggle={(on) => toggleAgent(agentId, on)}
                  />
                ))}
              </ul>
            )}
          </fieldset>

          {error && <InlineError role="alert">{error}</InlineError>}
        </form>
      </AppDialog.Body>

      <AppDialog.Footer
        secondaryAction={{ label: "Cancel", onClick: close, disabled: isSaving }}
        primaryAction={{
          label: isEditing ? "Save" : chosen.length > 0 ? "Create presets" : "Add endpoint",
          onClick: () => void save(),
          disabled: !canSave,
        }}
      />
    </AppDialog>
  );
}

function FamilyRow({
  family,
  checked,
  url,
  disabled,
  onToggle,
  onUrlChange,
}: {
  family: InferenceApiFamily;
  checked: boolean;
  url: string;
  disabled: boolean;
  onToggle: (on: boolean) => void;
  onUrlChange: (url: string) => void;
}) {
  const labelId = useId();
  const hintId = useId();
  return (
    <div className="space-y-1.5">
      <div className="relative flex items-center gap-2">
        <Checkbox
          size="sm"
          checked={checked}
          disabled={disabled}
          onCheckedChange={(next) => onToggle(next === true)}
          aria-labelledby={labelId}
          className="static before:absolute before:inset-0 before:content-['']"
        />
        <span id={labelId} className="text-sm text-text-primary">
          {INFERENCE_API_FAMILY_LABELS[family]}
        </span>
      </div>
      {checked && (
        <div className="space-y-1 pl-6">
          <Input
            value={url}
            spellCheck={false}
            placeholder="https://gateway.example.com"
            aria-labelledby={labelId}
            aria-describedby={hintId}
            onChange={(event) => onUrlChange(event.target.value)}
            disabled={disabled}
            data-testid={`inference-endpoint-url-${family}`}
          />
          <p id={hintId} className="text-xs text-text-secondary">
            {INFERENCE_API_FAMILY_URL_HINTS[family]}
          </p>
        </div>
      )}
    </div>
  );
}

function AgentRow({
  label,
  detail,
  checked,
  disabled,
  onToggle,
}: {
  label: string;
  detail: string;
  checked: boolean;
  disabled: boolean;
  onToggle: (on: boolean) => void;
}) {
  const labelId = useId();
  const detailId = useId();
  return (
    <li className="relative flex items-start gap-2 py-0.5">
      <Checkbox
        size="sm"
        checked={checked}
        disabled={disabled}
        onCheckedChange={(next) => onToggle(next === true)}
        aria-labelledby={labelId}
        aria-describedby={detailId}
        className="static mt-0.5 before:absolute before:inset-0 before:content-['']"
      />
      <span className="min-w-0 flex-1">
        <span id={labelId} className="block text-sm text-text-primary">
          {label}
        </span>
        <span id={detailId} className="block text-xs break-words text-text-secondary">
          {detail}
        </span>
      </span>
    </li>
  );
}
