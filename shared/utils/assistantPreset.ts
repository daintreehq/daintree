import type {
  AssistantPresetChoiceMap,
  AssistantPresetChoices,
  AssistantPresetScope,
} from "../types/assistantPreset.js";

export const EMPTY_ASSISTANT_PRESET_CHOICES: AssistantPresetChoices = {
  app: {},
  global: {},
  projects: {},
};

function choiceIn(
  map: AssistantPresetChoiceMap | undefined,
  agentId: string
): string | null | undefined {
  return map && Object.hasOwn(map, agentId) ? map[agentId] : undefined;
}

/** The choice saved on `scope` itself; `undefined` when it inherits. */
export function ownAssistantPresetChoice(
  choices: AssistantPresetChoices,
  scope: AssistantPresetScope,
  agentId: string
): string | null | undefined {
  if (scope.kind !== "project") return choiceIn(choices[scope.kind], agentId);
  return Object.hasOwn(choices.projects, scope.projectId)
    ? choiceIn(choices.projects[scope.projectId], agentId)
    : undefined;
}

/**
 * The preset an assistant in `scope` launches `agentId` on (#18600): its own
 * choice, else the app-wide one. `null` is no preset; `undefined` follows the
 * agent's default.
 */
export function resolveAssistantPresetChoice(
  choices: AssistantPresetChoices,
  scope: AssistantPresetScope,
  agentId: string
): string | null | undefined {
  const own = ownAssistantPresetChoice(choices, scope, agentId);
  return own !== undefined ? own : ownAssistantPresetChoice(choices, { kind: "app" }, agentId);
}
