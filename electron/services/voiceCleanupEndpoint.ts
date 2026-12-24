/**
 * Dictation cleanup on one of this device's inference endpoints (#18569): which
 * ones it can use, and the URL, model and key one is asked with. The endpoint is
 * read afresh for every request, so an edit or a rotated key reaches the next one.
 *
 * Nothing here falls back to OpenAI or Anthropic: an endpoint that can't be used
 * is a failure the user hears about, with their words left as dictated.
 */
import {
  VOICE_CLEANUP_ENDPOINT_APIS,
  cleanupEndpointApiOf,
} from "../../shared/config/voiceCorrectionPolicy.js";
import type {
  VoiceCleanupEndpointApi,
  VoiceCleanupEndpointOption,
  VoiceCleanupFailure,
  VoiceInputSettings,
} from "../../shared/types/ipc/api.js";
import { normalizeInferenceModel } from "../../shared/utils/inferenceEndpoints.js";
import { isLoopbackHostname } from "../../shared/utils/urlUtils.js";
import {
  getInferenceEndpointsSnapshot,
  openInferenceEndpoint,
} from "./InferenceEndpointService.js";
import type { VoiceCorrectionSettings } from "./VoiceCorrectionService.js";

/** What each API's clients append to the endpoint's base URL (`INFERENCE_API_FAMILY_URL_HINTS`). */
const API_PATHS: Record<VoiceCleanupEndpointApi, string> = {
  "openai-responses": "/responses",
  "anthropic-messages": "/v1/messages",
};

// Cleanup sends screen text and a key, so plain HTTP is for this machine only (#12406).
function isInsecure(baseUrl: string): boolean {
  const url = new URL(baseUrl);
  return url.protocol !== "https:" && !isLoopbackHostname(url.hostname);
}

export function listVoiceCleanupEndpoints(): VoiceCleanupEndpointOption[] {
  return getInferenceEndpointsSnapshot().endpoints.map(
    ({ id, name, model, baseUrls, revision }) => ({
      id,
      name,
      revision,
      ...(model ? { model } : {}),
      apis: VOICE_CLEANUP_ENDPOINT_APIS.flatMap((api) => {
        const baseUrl = baseUrls[api];
        return baseUrl ? [{ api, insecure: isInsecure(baseUrl) }] : [];
      }),
    })
  );
}

export type VoiceCleanupTarget = Pick<
  VoiceCorrectionSettings,
  "model" | "apiKey" | "endpoint" | "stillCurrent"
>;

export async function resolveVoiceCleanupEndpoint(
  settings: Pick<
    VoiceInputSettings,
    | "correctionProvider"
    | "correctionEndpointId"
    | "correctionEndpointApi"
    | "correctionEndpointModel"
  >
): Promise<{ target: VoiceCleanupTarget } | { failure: VoiceCleanupFailure }> {
  const api = cleanupEndpointApiOf(settings) ?? VOICE_CLEANUP_ENDPOINT_APIS[0];
  for (;;) {
    const opened = openInferenceEndpoint(settings.correctionEndpointId ?? "");
    if (!opened) return { failure: { reason: "endpoint_removed", provider: "endpoint" } };
    const { endpoint, revision } = opened;
    const fail = (reason: VoiceCleanupFailure["reason"]) => ({
      failure: {
        reason,
        provider: "endpoint" as const,
        endpointName: endpoint.name,
      },
    });
    const baseUrl = endpoint.baseUrls[api];
    if (!baseUrl) return fail("endpoint_api_missing");
    if (isInsecure(baseUrl)) return fail("endpoint_insecure");
    const model = normalizeInferenceModel(settings.correctionEndpointModel) || endpoint.model;
    if (!model) return fail("endpoint_model_missing");
    let apiKey: string;
    try {
      apiKey = await opened.readKey();
    } catch {
      return fail("endpoint_key_unreadable");
    }
    const stillCurrent = () => openInferenceEndpoint(endpoint.id)?.revision === revision;
    // Edited or removed while the keychain answered: this URL and key are no longer the endpoint's.
    if (!stillCurrent()) continue;
    return {
      target: {
        model,
        apiKey,
        endpoint: {
          name: endpoint.name,
          api,
          url: baseUrl + API_PATHS[api],
          revision,
        },
        stillCurrent,
      },
    };
  }
}
