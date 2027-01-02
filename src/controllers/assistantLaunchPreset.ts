import type { AssistantLaunchPresetAnswer } from "@shared/types/assistantPreset";
import { clientErrorCode } from "@/utils/clientAppError";
import { logError } from "@/utils/logger";

const FOLLOWS_DEFAULT: AssistantLaunchPresetAnswer = {
  status: "ok",
  recorded: false,
};

/**
 * What the host says this launch must run on (#18600): with `agentSessionId`,
 * what that conversation ran on. An older host knows no assistant presets, so
 * its launches go on as they always have; any other failure refuses, since the
 * choice may be another backend.
 */
export async function askLaunchPreset(
  projectId: string,
  token: string,
  agentSessionId?: string
): Promise<AssistantLaunchPresetAnswer> {
  const ask = window.electron.help.resolveLaunchPreset;
  if (!ask) return FOLLOWS_DEFAULT;
  try {
    return agentSessionId
      ? await ask(projectId, token, agentSessionId)
      : await ask(projectId, token);
  } catch (err) {
    const code = clientErrorCode(err);
    if (code === "CHANNEL_NOT_REMOTABLE" || code === "HOST_BUILD_SKEW") return FOLLOWS_DEFAULT;
    logError("HelpPanel: couldn't ask the host for the assistant's preset", err);
    return { status: "refused", reason: "unread", recorded: false };
  }
}
