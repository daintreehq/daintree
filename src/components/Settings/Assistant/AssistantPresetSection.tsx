import { useCallback, useEffect, useRef, useState } from "react";
import { getAgentConfig } from "@/config/agents";
import { useAgentPresetIdentities } from "@/hooks/useAgentPresetIdentities";
import { useProjectStore } from "@/store/projectStore";
import { useScratchStore } from "@/store/scratchStore";
import { clientErrorCode } from "@/utils/clientAppError";
import { logError } from "@/utils/logger";
import type {
  AssistantPresetChoices,
  AssistantPresetScope,
  SetAssistantPresetChoiceRequest,
} from "@shared/types/assistantPreset";
import { ownAssistantPresetChoice } from "@shared/utils/assistantPreset";
import { formatErrorMessage } from "@shared/utils/errorMessage";
import type { AgentPresetIdentity } from "@shared/utils/agentPresets";
import { SettingsGroup } from "../SettingsGroup";
import { SettingsLoadErrorBanner } from "../SettingsLoadErrorBanner";
import { SettingsSection } from "../SettingsSection";
import { SettingsSelect, type SettingsSelectOption } from "../SettingsSelect";

const INHERIT = "inherit";
const NONE = "none";
const PRESET_PREFIX = "preset:";
const NO_PRESET = "No preset";

function toValue(choice: string | null | undefined): string {
  if (choice === undefined) return INHERIT;
  return choice === null ? NONE : `${PRESET_PREFIX}${choice}`;
}

function toChoice(value: string): SetAssistantPresetChoiceRequest["choice"] {
  if (value === INHERIT || value === NONE) return { kind: value };
  return { kind: "preset", presetId: value.slice(PRESET_PREFIX.length) };
}

interface PresetRowProps {
  agentId: string;
  scope: AssistantPresetScope;
  label: string;
  description: string;
  /** What following along means here, with the preset it lands on. */
  inheritLabel: string;
  presets: AgentPresetIdentity[];
  settled: boolean;
  choices: AssistantPresetChoices;
  /** Makes a call that answers with every choice, and shows that answer. */
  request: (call: () => Promise<AssistantPresetChoices>) => Promise<void>;
}

function PresetRow({
  agentId,
  scope,
  label,
  description,
  inheritLabel,
  presets,
  settled,
  choices,
  request,
}: PresetRowProps) {
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const choice = ownAssistantPresetChoice(choices, scope, agentId);
  const unlisted =
    typeof choice === "string" && !presets.some((preset) => preset.id === choice) ? choice : null;
  const missing = unlisted !== null && settled;

  const options: SettingsSelectOption[] = [
    { value: INHERIT, label: inheritLabel },
    { value: NONE, label: NO_PRESET },
    ...presets.map((preset) => ({
      value: toValue(preset.id),
      label: preset.name,
      description: preset.description,
    })),
    ...(unlisted !== null
      ? [
          {
            value: toValue(unlisted),
            label: unlisted,
            description: missing ? "No longer available" : undefined,
          },
        ]
      : []),
  ];

  const save = async (value: string): Promise<void> => {
    setSaving(true);
    try {
      await request(() =>
        window.electron.helpAssistant.setPresetChoice({ scope, agentId, choice: toChoice(value) })
      );
      setSaveError(null);
    } catch (error) {
      logError("Failed to save the assistant's preset", error);
      setSaveError(formatErrorMessage(error, "Couldn't save the preset"));
    }
    setSaving(false);
  };

  return (
    <SettingsSelect
      label={label}
      description={description}
      value={toValue(choice)}
      onValueChange={(value) => void save(value)}
      options={options}
      controlWidth="wide"
      disabled={saving}
      isModified={choice !== undefined}
      onReset={() => void save(INHERIT)}
      error={
        saveError ??
        (missing
          ? "This preset is no longer available, so new sessions won't start. Choose another."
          : undefined)
      }
    />
  );
}

/**
 * The presets the assistants start `agentId` on (#18600), apart from the ones
 * workers on the same agent use.
 */
export function AssistantPresetSection({ agentId }: { agentId: string }) {
  const projectId = useProjectStore((s) => s.currentProject?.id ?? null);
  const scratchId = useScratchStore((s) => s.currentScratch?.id ?? null);
  const workspaceId = projectId ?? scratchId;
  const [choices, setChoices] = useState<AssistantPresetChoices | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const here = useAgentPresetIdentities(agentId);
  const everywhere = useAgentPresetIdentities(agentId, { withProject: false });
  const asked = useRef(0);
  const shown = useRef(0);

  // Answers can land out of order, and each holds every choice: one asked for
  // earlier never replaces a later one's.
  const request = useCallback(async (call: () => Promise<AssistantPresetChoices>) => {
    const order = ++asked.current;
    const answer = await call();
    if (order < shown.current) return;
    shown.current = order;
    setChoices(answer);
  }, []);

  useEffect(() => {
    let current = true;
    const load = async () => {
      try {
        await request(() => window.electron.helpAssistant.getPresetChoices());
        if (current) setLoadError(null);
      } catch (error) {
        const code = clientErrorCode(error);
        // A host from before assistant presets has none to choose.
        if (!current || code === "CHANNEL_NOT_REMOTABLE" || code === "HOST_BUILD_SKEW") return;
        logError("Failed to load the assistants' presets", error);
        // What is shown stands; only a first read has nothing to fall back to.
        if (shown.current > 0) return;
        setLoadError(formatErrorMessage(error, "Couldn't load the assistants' presets"));
      }
    };
    void load();
    // Another window may have changed them since.
    const reread = () => void load();
    window.addEventListener("focus", reread);
    return () => {
      current = false;
      window.removeEventListener("focus", reread);
    };
  }, [attempt, request]);

  if (loadError !== null) {
    return (
      <SettingsLoadErrorBanner
        title="Couldn't load assistant presets"
        message={loadError}
        onRetry={() => setAttempt((n) => n + 1)}
      />
    );
  }
  if (choices === null) return null;

  const projectScope: AssistantPresetScope | null = workspaceId
    ? { kind: "project", projectId: workspaceId }
    : null;
  const appChoice = ownAssistantPresetChoice(choices, { kind: "app" }, agentId);
  const hasChoice =
    appChoice !== undefined ||
    ownAssistantPresetChoice(choices, { kind: "global" }, agentId) !== undefined ||
    (projectScope !== null &&
      ownAssistantPresetChoice(choices, projectScope, agentId) !== undefined);
  if (here.presets.length === 0 && !hasChoice) return null;

  const agentName = getAgentConfig(agentId)?.name ?? agentId;
  const inherited = (list: typeof here): string => {
    if (appChoice === undefined) {
      return `Same as ${agentName}'s default: ${list.defaultName ?? NO_PRESET}`;
    }
    const name =
      appChoice === null
        ? NO_PRESET
        : (list.presets.find((preset) => preset.id === appChoice)?.name ?? appChoice);
    return `Same as all assistants: ${name}`;
  };
  const shared = { agentId, choices, request };

  return (
    <SettingsSection
      id="assistant-presets"
      title="Preset"
      description={`What the assistants run ${agentName} on. Applies to new sessions; a reopened conversation goes back to the preset it ran on.`}
    >
      <SettingsGroup>
        <PresetRow
          {...shared}
          scope={{ kind: "app" }}
          label="All assistants"
          description="Used by every assistant without its own choice"
          inheritLabel={`Same as ${agentName}'s default: ${everywhere.defaultName ?? NO_PRESET}`}
          presets={everywhere.presets}
          settled={everywhere.settled}
        />
        {projectScope && (
          <PresetRow
            key={workspaceId}
            {...shared}
            scope={projectScope}
            label="This project's assistant"
            description="Every new session in this project"
            inheritLabel={inherited(here)}
            presets={here.presets}
            settled={here.settled || (projectId === null && everywhere.settled)}
          />
        )}
        <PresetRow
          {...shared}
          scope={{ kind: "global" }}
          label="Global assistant"
          description="Can't use a project's own presets"
          inheritLabel={inherited(everywhere)}
          presets={everywhere.presets}
          settled={everywhere.settled}
        />
      </SettingsGroup>
    </SettingsSection>
  );
}
