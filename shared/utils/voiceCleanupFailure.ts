import type { VoiceCleanupFailure } from "../types/ipc/api.js";

/**
 * Why cleanup on an inference endpoint failed, as the opening clause of a
 * sentence: the notice and the settings test end it their own ways.
 */
export function describeCleanupEndpointFailure({
  reason,
  endpointName,
  status,
}: Pick<VoiceCleanupFailure, "reason" | "endpointName" | "status">): string {
  const name = endpointName ? `"${endpointName}"` : "The cleanup endpoint";
  const answered = status === undefined ? "" : ` (HTTP ${status})`;
  switch (reason) {
    case "endpoint_removed":
      return "The inference endpoint chosen for cleanup has been removed";
    case "endpoint_api_missing":
      return `${name} no longer lists the API cleanup uses`;
    case "endpoint_insecure":
      return `${name} uses plain HTTP to another machine, which cleanup doesn't send to`;
    case "endpoint_model_missing":
      return `${name} has no model to clean up with`;
    case "endpoint_key_unreadable":
      return `The key saved for ${name} couldn't be read`;
    case "endpoint_unreachable":
      return `${name} couldn't be reached`;
    case "endpoint_timed_out":
      return `${name} didn't answer in time`;
    case "endpoint_unusable_reply":
      return `${name} answered, but not in the format cleanup asks for`;
    case "key_rejected":
      return `${name} rejected its API key${answered}`;
    case "billing_required":
      return `${name} says its account is out of credit or at a limit${answered}`;
    case "region_refused":
      return `${name} isn't available in your region${answered}`;
    case "access_denied":
      return `${name} refused the model or the key's access to it${answered}`;
    case "endpoint_error":
      return `${name} refused the request or failed on it${answered}`;
  }
}
