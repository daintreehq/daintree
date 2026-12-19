import { isGlobalAssistantId } from "../../../shared/config/globalAssistant.js";
import type { AssistantKeepPreferenceResult } from "../../../shared/types/assistantControl.js";
import { AssistantTargetError } from "../assistants/AssistantTerminalControl.js";
import { KeptPreferenceError, keepPreference } from "../AssistantKeptPreferences.js";

/**
 * Keeps a preference for the calling assistant's own scope (#18415): the
 * project its lane is in, or every project for the global Assistant. The
 * scope comes from the caller's session, never from anything it sent.
 */
export async function keepAssistantPreference(
  callerProjectId: string,
  text: string,
  now: number = Date.now()
): Promise<AssistantKeepPreferenceResult> {
  const scope = isGlobalAssistantId(callerProjectId) ? "global" : "project";
  try {
    const { entry, created } = await keepPreference(
      { scope, projectId: scope === "global" ? null : callerProjectId },
      text,
      now
    );
    return { kept: entry.text, scope, alreadyKept: !created };
  } catch (err) {
    if (err instanceof KeptPreferenceError) {
      throw new AssistantTargetError(
        err.reason === "invalid" ? "VALIDATION_ERROR" : "EXECUTION_ERROR",
        `${err.message} Nothing was kept.`
      );
    }
    throw err;
  }
}
