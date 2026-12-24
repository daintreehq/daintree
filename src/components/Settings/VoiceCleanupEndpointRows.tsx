import { useEffect, useRef, useState } from "react";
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
    let latest = 0;
    const load = () => {
      const mine = ++latest;
      window.electron.voiceInput.listCleanupEndpoints().then(
        (next) => {
          if (mine !== latest) return;
          setEndpoints(next);
          setError(null);
        },
        (err: unknown) => {
          if (mine === latest) {
            setError(formatErrorMessage(err, "Couldn't load inference endpoints"));
          }
        }
      );
    };
    load();
    // Another project's view may have edited them while this page stayed open.
    window.addEventListener("focus", load);
    return () => {
      latest = -1;
      window.removeEventListener("focus", load);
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
      ...(reason ? { description: reason, unavailable: true } : {}),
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
      unavailable: true,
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
    ...(insecure ? { description: "Needs HTTPS", unavailable: true } : {}),
  }));
}

/** What a test ran against, so its result goes once any of it changes. */
function testSubject(
  endpoint: VoiceCleanupEndpointOption | undefined,
  api: string | undefined,
  model: string
): string {
  return JSON.stringify([endpoint?.id, endpoint?.revision, api, model || endpoint?.model]);
}

/**
 * The model asked for (the endpoint's default, or the user's own) and a test of
 * the choice. The model is saved when the field is left, since every keystroke
 * of an id is another model, and a test first waits for that save. Keyed by
 * endpoint: a draft and a result belong to one.
 */
export function CleanupEndpointRows({
  endpoint,
  settings,
  onModelChange,
}: {
  endpoint: VoiceCleanupEndpointOption | undefined;
  settings: VoiceInputSettings;
  /** Saves the user's own model, empty to follow the endpoint's default; false when it didn't save. */
  onModelChange: (model: string) => Promise<boolean>;
}) {
  const api = cleanupEndpointApiOf(settings);
  const model = settings.correctionEndpointModel ?? "";
  const defaultModel = endpoint?.model;
  // Null while the field shows what is saved, so a late list or a rolled-back
  // save reaches it without taking back what is being typed.
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? (model || defaultModel || "");
  const next = normalizeInferenceModel(shown);
  const modelError =
    next === null
      ? "Model ids use letters, numbers and . _ : / @ + - only, up to 200 characters"
      : next || defaultModel || !endpoint
        ? undefined
        : "This endpoint has no default model, so cleanup needs one here";

  const [testing, setTesting] = useState(false);
  const [outcome, setOutcome] = useState<{
    subject: string;
    result: VoiceCleanupTestResult | { status: "error"; message: string };
  } | null>(null);
  const saving = useRef<Promise<boolean> | null>(null);

  const save = (chosen: string) => {
    setDraft(null);
    if (chosen === model) return;
    const pending = onModelChange(chosen).finally(() => {
      if (saving.current === pending) saving.current = null;
    });
    saving.current = pending;
  };

  const chosen = !next || next === defaultModel ? "" : next;
  const commit = () => {
    if (next !== null) save(chosen);
  };

  const runTest = async () => {
    commit();
    const subject = testSubject(endpoint, api, chosen);
    setTesting(true);
    setOutcome(null);
    // Main tests what is saved, so a model that didn't save has nothing to test.
    const saved = saving.current ? await saving.current : true;
    if (saved) {
      const result = await window.electron.voiceInput
        .testCleanupEndpoint()
        .catch((err: unknown) => ({
          status: "error" as const,
          message: formatErrorMessage(err, "Couldn't run the test"),
        }));
      setOutcome({ subject, result });
    }
    setTesting(false);
  };

  // Dropped, not hidden, so switching back never shows an old result as new.
  if (outcome && outcome.subject !== testSubject(endpoint, api, model)) setOutcome(null);
  const result = draft === null ? outcome?.result : undefined;
  const passed =
    result?.status === "passed"
      ? `Cleaned up the sample in ${(result.ms / 1000).toFixed(1)} s`
      : undefined;
  const failure =
    result?.status === "failed"
      ? `${describeCleanupEndpointFailure(result.failure)}.${
          result.serverMessage ? ` It said: ${result.serverMessage}` : ""
        }`
      : result?.status === "error"
        ? result.message
        : undefined;

  return (
    <>
      <SettingsInput
        rowId="voice-cleanup-model"
        label="Cleanup model"
        description={
          defaultModel
            ? `Spoken rewrites of a selection use it too. The endpoint's default is ${defaultModel}.`
            : "Spoken rewrites of a selection use it too"
        }
        value={shown}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
        }}
        error={modelError}
        isModified={model !== "" && model !== defaultModel}
        onReset={() => save("")}
        placeholder="Model id"
        spellCheck={false}
        autoComplete="off"
        layout="inline"
        controlWidth="wide"
      />
      <SettingsRow
        label="Test cleanup"
        description="Sends a fixed sample sentence and the core prompt, nothing of yours"
        note={passed}
        error={failure}
        control={({ disabled, descriptionId }) => (
          <>
            <Button
              size="sm"
              variant="outline"
              aria-describedby={descriptionId}
              disabled={disabled || testing || modelError !== undefined}
              onClick={() => void runTest()}
            >
              {testing ? "Testing…" : "Test"}
            </Button>
            <span role="status" className="sr-only">
              {passed ?? failure ?? ""}
            </span>
          </>
        )}
      />
    </>
  );
}
