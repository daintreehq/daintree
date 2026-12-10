import { getEffectiveAgentConfig } from "../../../shared/config/agentRegistry.js";
import { buildNetworkProbeEnv } from "../../utils/spawnEnv.js";

/**
 * Sign-in settings an `agy` probe needs beside the declared key: ADC
 * (`AGY_ADC_AUTH` and where its credentials and project come from) and the
 * custom endpoint a `GEMINI_API_KEY` may point at, so the probe answers for
 * the account the user's own panes use. Passed through, never read.
 */
export const AGY_PROBE_ENV_KEYS = [
  "AGY_ADC_AUTH",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "CLOUDSDK_CONFIG",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_REGION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GEMINI_BASE_URL",
];

/** The environment an `agy` probe runs with: the network allowlist and agy's sign-in settings. */
export function buildAgyProbeEnv(): Record<string, string> {
  const config = getEffectiveAgentConfig("antigravity");
  return buildNetworkProbeEnv([
    ...(config?.account?.kind === "api-key" ? config.account.keyVars : []),
    ...AGY_PROBE_ENV_KEYS,
  ]);
}
