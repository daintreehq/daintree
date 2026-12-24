import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { formatErrorMessage } from "@shared/utils/errorMessage";
import { describeCleanupEndpointFailure } from "@shared/utils/voiceCleanupFailure";
import { normalizeInferenceModel } from "@shared/utils/inferenceEndpoints";
import { INFERENCE_API_FAMILY_LABELS } from "@shared/config/inferenceEndpoints";
import { cleanupEndpointApiOf } from "@shared/config/voiceCorrection";
import type {
  VoiceCleanupEndpointOption,
  VoiceCleanupTestResult,
  VoiceInputSettings,
} from "@shared/types";
import { SettingsRow } from "./SettingsGroup";
import { SettingsInput } from "./SettingsInput";
import type { SettingsSelectOption } from "./SettingsSelect";

const OPTION_PREFIX = "endpoint:";

interface VoiceCleanupEndpoints {
  /** Null until this device has answered. */
  endpoints: VoiceCleanupEndpointOption[] | null;
  error: string | null;
  retry: () => void;
}

/**
 * This device's inference endpoints, read whenever the page comes into view:
 * they are added and edited on another page. Cleanup runs on this device, so a
 * view of a remote host's project lists these too, not that host's.
 */
export function useVoiceCleanupEndpoints(shown: boolean): VoiceCleanupEndpoints {
  const [endpoints, setEndpoints] = useState<VoiceCleanupEndpointOption[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!shown) return;
    let live = true;
    window.electron.voiceInput.listCleanupEndpoints().then(
      (next) => {
        if (!live) return;
        setEndpoints(next);
        setError(null);
      },
      (err: unknown) => {
        if (live) setError(formatErrorMessage(err, "Couldn't load inference endpoints"));
      }
    );
    return () => {
      live = false;
    };
  }, [shown, attempt]);

  return { endpoints, error, retry: () => setAttempt((n) => n + 1) };
}

export function cleanupEndpointValue(id: string): string {
  return OPTION_PREFIX + id;
}

function whyUnusable({ apis }: VoiceCleanupEndpointOption): string | null {
  if (apis.length === 0) return "Needs the Responses or Messages API";
  return apis.every((api) => api.insecure) ? "Needs HTTPS" : null;
}

/** The endpoints as provider choices, with the chosen one kept in the list after it's removed. */
export function cleanupEndpointChoices(
  endpoints: VoiceCleanupEndpointOption[] | null,
  settings: VoiceInputSettings
): SettingsSelectOption[] {
  const options = (endpoints ?? []).map((endpoint): SettingsSelectOption => {
    const reason = whyUnusable(endpoint);
    return {
      value: cleanupEndpointValue(endpoint.id),
      label: endpoint.name,
      ...(reason ? { description: reason, disabled: true } : {}),
    };
  });
  const chosen = cleanupEndpointValue(settings.correctionEndpointId ?? "");
  if (
    settings.correctionProvider === "endpoint" &&
    !options.some((option) => option.value === chosen)
  ) {
    options.push({
      value: chosen,
      label: endpoints ? "Removed endpoint" : "Inference endpoint",
      disabled: true,
    });
  }
  return options;
}

/** What choosing an endpoint saves; null for a value that names none it can use. */
export function cleanupEndpointPatch(
  value: string,
  endpoints: VoiceCleanupEndpointOption[] | null
): Pick<
  VoiceInputSettings,
  | "correctionProvider"
  | "correctionEndpointId"
  | "correctionEndpointApi"
  | "correctionEndpointModel"
> | null {
  const endpoint = endpoints?.find(({ id }) => cleanupEndpointValue(id) === value);
  const usable = endpoint?.apis.find((api) => !api.insecure);
  if (!endpoint || !usable) return null;
  return {
    correctionProvider: "endpoint",
    correctionEndpointId: endpoint.id,
    correctionEndpointApi: usable.api,
    correctionEndpointModel: "",
  };
}

/** Why the saved choice can't clean up, as far as this device's list shows; null while unknown. */
export function cleanupEndpointBlocker(
  endpoints: VoiceCleanupEndpointOption[] | null,
  settings: VoiceInputSettings
): string | null {
  if (settings.correctionProvider !== "endpoint" || !endpoints) return null;
  const endpoint = endpoints.find(({ id }) => id === settings.correctionEndpointId);
  if (!endpoint) {
    return `${describeCleanupEndpointFailure({ reason: "endpoint_removed" })}. Choose another cleanup provider above.`;
  }
  const served = endpoint.apis.find(({ api }) => api === cleanupEndpointApiOf(settings));
  if (served && !served.insecure) return null;
  const why = describeCleanupEndpointFailure({
    reason: served ? "endpoint_insecure" : "endpoint_api_missing",
    endpointName: endpoint.name,
  });
  return `${why}. Edit the endpoint under CLI agents, or make another choice above.`;
}

/** The APIs to choose between; empty when there is nothing to choose. */
export function cleanupEndpointApiChoices(
  endpoint: VoiceCleanupEndpointOption | undefined,
  settings: VoiceInputSettings
): SettingsSelectOption[] {
  const apis = endpoint?.apis ?? [];
  const chosen = cleanupEndpointApiOf(settings);
  if (apis.length < 2 && apis.every(({ api }) => api === chosen)) return [];
  return apis.map(({ api, insecure }) => ({
    value: api,
    label: INFERENCE_API_FAMILY_LABELS[api],
    ...(insecure ? { description: "Needs HTTPS", disabled: true } : {}),
  }));
}

/**
 * The model asked for: the endpoint's default, or the user's own. Saved when
 * the field is left, since every keystroke of an id is another model.
 */
export function CleanupEndpointModelRow({
  defaultModel,
  model,
  onChange,
}: {
  defaultModel: string | undefined;
  /** The user's own; empty follows the endpoint's default. */
  model: string;
  onChange: (model: string) => void;
}) {
  const saved = model || defaultModel || "";
  const [draft, setDraft] = useState(saved);
  const next = normalizeInferenceModel(draft);
  const error =
    next === null
      ? "Model ids use letters, numbers and . _ : / @ + - only"
      : saved
        ? undefined
        : "This endpoint has no default model, so cleanup needs one here";

  const commit = () => {
    if (next === null) return;
    const chosen = next === undefined || next === defaultModel ? "" : next;
    setDraft(chosen || defaultModel || "");
    if (chosen !== model) onChange(chosen);
  };

  return (
    <SettingsInput
      rowId="voice-cleanup-model"
      label="Cleanup model"
      description={
        defaultModel
          ? `Spoken rewrites of a selection use it too. The endpoint's default is ${defaultModel}.`
          : "Spoken rewrites of a selection use it too"
      }
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") commit();
      }}
      error={error}
      isModified={model !== "" && model !== defaultModel}
      onReset={() => onChange("")}
      placeholder="Model id"
      spellCheck={false}
      autoComplete="off"
      layout="inline"
      controlWidth="wide"
    />
  );
}

/** Runs one real cleanup of a fixed sentence, and shows what the server said when it fails. */
export function CleanupEndpointTestRow() {
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<VoiceCleanupTestResult | null>(null);
  const [callError, setCallError] = useState<string | null>(null);

  const run = async () => {
    setTesting(true);
    setResult(null);
    setCallError(null);
    try {
      setResult(await window.electron.voiceInput.testCleanupEndpoint());
    } catch (err) {
      setCallError(formatErrorMessage(err, "Couldn't run the test"));
    } finally {
      setTesting(false);
    }
  };

  const passed =
    result?.status === "passed"
      ? `Cleaned up the sample in ${(result.ms / 1000).toFixed(1)} s`
      : undefined;
  const failure =
    result?.status === "failed"
      ? `${describeCleanupEndpointFailure(result.failure)}.${
          result.serverMessage ? ` It said: ${result.serverMessage}` : ""
        }`
      : (callError ?? undefined);

  return (
    <SettingsRow
      label="Test cleanup"
      description="Sends a fixed sample sentence and the core prompt, nothing of yours"
      note={passed}
      error={failure}
      control={({ disabled }) => (
        <>
          <Button
            size="sm"
            variant="outline"
            disabled={disabled || testing}
            onClick={() => void run()}
          >
            {testing ? "Testing…" : "Test"}
          </Button>
          <span role="status" className="sr-only">
            {passed ?? failure ?? ""}
          </span>
        </>
      )}
    />
  );
}
