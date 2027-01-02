// eager-import-allow: reads and writes the assistants' preset choices via store.get synchronously so a merge and its write share one turn
import { store } from "../store.js";
import type {
  AssistantPresetChoiceMap,
  AssistantPresetChoices,
  AssistantPresetScope,
} from "../../shared/types/assistantPreset.js";
import { AppError } from "../utils/errorTypes.js";
import { isSafeAgentKey } from "../utils/helpAssistantModels.js";

/** Most projects with a choice kept; setting one past it forgets the oldest. */
export const PROJECT_PRESET_CHOICES_MAX = 500;
const PROJECT_ID_MAX = 256;
const PRESET_ID_MAX = 100;

function isPresetId(value: unknown): value is string {
  return typeof value === "string" && value !== "" && value.length <= PRESET_ID_MAX;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeMap(raw: unknown): AssistantPresetChoiceMap {
  if (!isRecord(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw).filter(
      (entry): entry is [string, string | null] =>
        isSafeAgentKey(entry[0]) && (entry[1] === null || isPresetId(entry[1]))
    )
  );
}

/** Choices as stored, made safe: an invalid one is no choice. */
export function readAssistantPresetChoices(): AssistantPresetChoices {
  const stored: unknown = store.get("helpAssistant")?.presets;
  const record = isRecord(stored) ? stored : {};
  const projects = Object.entries(isRecord(record.projects) ? record.projects : {})
    .filter(([id]) => id !== "" && id.length <= PROJECT_ID_MAX)
    .map(([id, map]) => [id, sanitizeMap(map)] as const)
    .filter(([, map]) => Object.keys(map).length > 0);
  return {
    app: sanitizeMap(record.app),
    global: sanitizeMap(record.global),
    // fromEntries defines own properties, so no project id can reach a prototype.
    projects: Object.fromEntries(projects.slice(-PROJECT_PRESET_CHOICES_MAX)),
  };
}

function refuse(message: string): never {
  throw new AppError({ code: "VALIDATION", message, userMessage: message });
}

function parseScope(value: unknown): AssistantPresetScope {
  if (isRecord(value)) {
    if (value.kind === "app" || value.kind === "global") return { kind: value.kind };
    const { projectId } = value;
    if (
      value.kind === "project" &&
      typeof projectId === "string" &&
      projectId !== "" &&
      projectId.length <= PROJECT_ID_MAX
    ) {
      return { kind: "project", projectId };
    }
  }
  return refuse("An assistant scope is required.");
}

function parseChoice(value: unknown): string | null | undefined {
  if (isRecord(value)) {
    if (value.kind === "inherit") return undefined;
    if (value.kind === "none") return null;
    if (value.kind === "preset" && isPresetId(value.presetId)) return value.presetId;
  }
  return refuse("A preset choice is required.");
}

/**
 * Save one scope's choice for one agent and return every choice as now stored.
 * Merged into what's stored, so a view that read it earlier can't erase
 * another scope's or agent's.
 */
export function writeAssistantPresetChoice(request: unknown): AssistantPresetChoices {
  const record = isRecord(request) ? request : {};
  const scope = parseScope(record.scope);
  const { agentId } = record;
  if (typeof agentId !== "string" || !isSafeAgentKey(agentId)) refuse("An agent is required.");
  const choice = parseChoice(record.choice);
  const withChoice = (map: AssistantPresetChoiceMap | undefined): AssistantPresetChoiceMap => {
    const { [agentId]: _replaced, ...rest } = map ?? {};
    return choice === undefined ? rest : { ...rest, [agentId]: choice };
  };

  const current = readAssistantPresetChoices();
  let next: AssistantPresetChoices;
  if (scope.kind !== "project") {
    next = { ...current, [scope.kind]: withChoice(current[scope.kind]) };
  } else {
    const own = withChoice(
      Object.hasOwn(current.projects, scope.projectId)
        ? current.projects[scope.projectId]
        : undefined
    );
    const projects = Object.entries(current.projects).filter(([id]) => id !== scope.projectId);
    if (Object.keys(own).length > 0) projects.push([scope.projectId, own]);
    next = {
      ...current,
      projects: Object.fromEntries(projects.slice(-PROJECT_PRESET_CHOICES_MAX)),
    };
  }
  store.set("helpAssistant.presets", next);
  return next;
}
