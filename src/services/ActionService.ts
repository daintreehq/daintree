import { z } from "zod";
import type {
  ActionId,
  ActionDefinition,
  ActionContext,
  ActionManifestEntry,
  ActionDispatchResult,
  ActionDispatchOptions,
  ActionSource,
  ActionDanger,
  ActionError,
} from "../../shared/types/actions.js";
import type { AnyActionDefinition } from "./actions/actionTypes";
import { logWarn } from "@/utils/logger";
import { keybindingService } from "./KeybindingService";
import { shortcutHintStore } from "../store/shortcutHintStore";
import { useUIStore } from "@/store/uiStore";
import { formatErrorMessage } from "@shared/utils/errorMessage";
import { pickAppErrorDetails } from "@shared/utils/ipcErrorSerialization";
import { currentHostId, getHostPlatformInfo, isRemoteWindow } from "@/hooks/useHostPlatform";
import { isClientAppError } from "@/utils/clientAppError";
import { PartialSuccessError } from "@shared/utils/partialSuccess";
import { TerminalInOtherProjectError } from "@shared/utils/terminalInOtherProject";
import { parsePluginPaletteArgs, type PluginPaletteArgs } from "@/lib/pluginPaletteArgs";
import { ConfirmationStagedError } from "./actions/confirmationStaged";
import { UnactionableTargetError } from "./actions/unactionableTarget";
import { ConfirmationTimeoutError } from "./actions/confirmationTimeout";
import {
  CORE_TIER_TOOLS,
  FULL_TIER_ADDONS,
  toNonRendererOwnedTools,
} from "@shared/config/helpAssistantTierAllowlists";
import { deriveBand } from "../../shared/utils/actionRiskBand.js";
import {
  AGENT_LAUNCH_ACTION_ID,
  ASSISTANT_HANDOFF_ACTION_IDS,
  elevatedDangerRationale,
  resolveEffectiveActionDanger,
} from "./actions/effectiveDanger";
import { hostApprovalCoversPresetLaunch } from "@shared/utils/agentPresetLaunchConsent";
import { ASSISTANT_PRESET_MOVE_DELEGATE } from "@shared/config/assistantConfirmationDelegation";

/**
 * Fields that should be redacted from event payloads to prevent secret leakage.
 * Substring match (no word boundaries) so `apiKey`, `authHeader`, `refreshToken`
 * are caught at any depth. Prompts are the user's own words to an agent and are
 * never logged, so `prompt`, `systemPrompt` and `initialPrompt` go too, and
 * `hunks` are lines of the user's files.
 * Module-level so we don't allocate a fresh matcher per recursive frame in
 * `redactSensitiveArgs`.
 */
const SENSITIVE_ARG_FIELD_PATTERN = /token|password|secret|key|auth|credential|prompt|hunk/i;

/** Max size for args in event payloads (prevents explosion) */
const MAX_ARG_PAYLOAD_SIZE = 1024;

/**
 * Every action a model can be shown, at either in-app tier and from either
 * origin. Derived from the live allowlists so a newly exposed action picks up
 * the description rules without a second list to keep in step.
 */
const LLM_EXPOSED_ACTION_IDS = new Set<string>([
  ...CORE_TIER_TOOLS,
  ...FULL_TIER_ADDONS,
  ...toNonRendererOwnedTools([...CORE_TIER_TOOLS, ...FULL_TIER_ADDONS]),
]);

/**
 * Validate a definition against invariants that should hold for every action.
 * Returns an array of violation messages (empty = valid). Pure function with
 * no side effects — safe to call from vitest, ActionService.register(), or CI.
 */
export function validateDefinitionInvariants(definition: AnyActionDefinition): string[] {
  const violations: string[] = [];

  if (definition.isEnabled && !definition.disabledReason) {
    violations.push(
      `Action "${definition.id}" defines isEnabled but no disabledReason callback. ` +
        `Users may see a disabled command with no explanation.`
    );
  }

  // Scoped to the tools a model can actually be shown (#11542). It used to fire
  // for every action, which meant ~300 warnings for panel movement and focus
  // cycling — prose no model ever reads. That noise is not free: renderer
  // console output is captured into the buffer agents read back, so an
  // unactionable warning per UI action is worse than no warning at all. The
  // hard range for this cohort lives in actionDefinitions.quality.test.ts; this
  // is the authoring-time nudge that points the same way.
  if (LLM_EXPOSED_ACTION_IDS.has(definition.id) && (definition.description?.length ?? 0) < 80) {
    violations.push(
      `Action "${definition.id}" description is ${definition.description?.length ?? 0} chars ` +
        `(minimum 80). Descriptions are the primary MCP tool docs — short descriptions ` +
        `degrade model routing accuracy.`
    );
  }

  if (definition.danger !== "safe" && !definition.dangerRationale?.trim()) {
    violations.push(
      `Action "${definition.id}" has danger="${definition.danger}" but no dangerRationale. ` +
        `Rationale surfaces in the host confirmation dialog so users see why the action is gated.`
    );
  }

  const requiresArgs = definition.argsSchema
    ? !definition.argsSchema.safeParse(undefined).success &&
      !definition.argsSchema.safeParse({}).success
    : rawSchemaRequiresArgs(definition.rawInputSchema);

  // Core's reads: the cohort this check covered when the read-only `workbench`
  // tier held them. Widening it to core's commands is a separate call, since
  // every example rides `_meta.examples` on each turn's tool list.
  if (
    requiresArgs &&
    definition.kind === "query" &&
    (CORE_TIER_TOOLS as readonly string[]).includes(definition.id) &&
    (!definition.examples || definition.examples.length === 0)
  ) {
    violations.push(
      `Action "${definition.id}" is a core-tier arg-requiring query with no examples. ` +
        `Examples improve MCP model accuracy by showing concrete arg shapes.`
    );
  }

  return violations;
}

/**
 * Validate an action definition for common anti-patterns.
 * Emits console warnings in dev mode only.
 */
function validateActionDefinition(definition: AnyActionDefinition): void {
  if (!import.meta.env.DEV) return;

  for (const violation of validateDefinitionInvariants(definition)) {
    console.warn(`[ActionRegistry] ${violation}`);
  }
}

function isElectronApiAvailable(): boolean {
  return typeof window !== "undefined" && !!window.electron;
}

/**
 * Converts a zod schema to JSON Schema format using Zod v4's native toJSONSchema.
 */
function zodSchemaToJsonSchema(
  schema: z.ZodType,
  io: "input" | "output" = "input"
): Record<string, unknown> | undefined {
  try {
    return z.toJSONSchema(schema, {
      io,
      unrepresentable: "any",
      reused: "inline",
      cycles: "ref",
      target: "draft-2020-12",
    }) as Record<string, unknown>;
  } catch (err) {
    logWarn("Failed to convert zod schema to JSON Schema", { error: err });
    return undefined;
  }
}

/**
 * Cap on reported issues. A deeply wrong result can produce an issue per row;
 * the first few identify the mismatch and the rest only inflate a payload that
 * crosses IPC.
 */
const MAX_REPORTED_RESULT_ISSUES = 10;

/**
 * Summarize a result-validation failure as issue CODES and structural depth.
 *
 * Deliberately drops the rejected value, zod's rendered message, AND the issue
 * path. Dropping the path is not over-caution: under `z.record(...)` the path
 * segment IS a key from the data, so a result shaped
 * `{ "sk-live-abc": 42 }` reports that key verbatim. This summary reaches two
 * surfaces an agent can read — `ActionError.details`, which crosses IPC to the
 * MCP client, and the renderer log buffer, which `logs.getAll` serves as a tool
 * — so a leaked key would re-open the hole this validation exists to close.
 *
 * There is deliberately no richer DEV-only variant either: `console.warn` is
 * not local. `rendererConsoleCapture` forwards renderer console messages to
 * the main logger, which buffers them before scrubbing, so a prettified error
 * would reach `logs.getAll` too.
 *
 * The action id plus code and depth locate the mismatch against a schema the
 * developer already has.
 */
function summarizeResultIssues(error: z.ZodError): string[] {
  const seen = new Set<string>();
  for (const issue of error.issues) {
    seen.add(`${issue.code} at depth ${issue.path.length}`);
    if (seen.size >= MAX_REPORTED_RESULT_ISSUES) break;
  }
  return [...seen];
}

/**
 * Heuristic for plugin-contributed actions that declare a raw JSON Schema.
 * Treat the action as requiring args if the schema has a non-empty
 * `required` array. Anything else (no schema, schema without required) is
 * treated as taking no required args — matches how argsSchema=undefined
 * behaves for built-ins.
 */
function rawSchemaRequiresArgs(schema: Record<string, unknown> | undefined): boolean {
  if (!schema || typeof schema !== "object") return false;
  const required = (schema as { required?: unknown }).required;
  return Array.isArray(required) && required.length > 0;
}

/** Sources whose successful dispatches are eligible to be recorded as the "last action". */
const REPEATABLE_SOURCES: ReadonlySet<ActionSource> = new Set<ActionSource>([
  "user",
  "keybinding",
  "menu",
  "context-menu",
]);

/**
 * Snapshot args for replay. Structured clone isolates the captured copy from
 * later mutation. Falls back to JSON round-trip when args contain class
 * instances or other non-cloneable shapes that JSON can still represent;
 * returns `undefined` if both fail rather than aliasing the live reference,
 * which would silently defeat the isolation guarantee.
 */
function cloneArgsForReplay(args: unknown): unknown {
  if (args === undefined || args === null) return args;
  if (typeof args !== "object") return args;
  try {
    return structuredClone(args);
  } catch {
    try {
      return JSON.parse(JSON.stringify(args));
    } catch {
      return undefined;
    }
  }
}

/**
 * Whether a dispatch's args carry someone's approval past a confirmation: the
 * `{ confirmed: true }` a runtime-escalated action's own prompt re-dispatches
 * with. Recorded for `action.repeatLast`, it would apply that approval to
 * whatever the action targets when it's replayed, without asking again
 * (#17205). `options.confirmed` needs no check: a replay carries args only.
 */
function argsCarryConfirmation(args: unknown): boolean {
  return (
    typeof args === "object" &&
    args !== null &&
    (args as { confirmed?: unknown }).confirmed === true
  );
}

export interface LastDispatchedAction {
  actionId: ActionId;
  args: unknown;
}

/**
 * Cached JSON Schemas derived from an action definition. Computed lazily on the
 * first {@link ActionService.toManifestEntry} call that needs them, because
 * `z.toJSONSchema()` is sync-CPU and ~308 built-in actions otherwise compile
 * during cold start before any consumer needs the manifest (issue #8614).
 */
type CachedSchemas = {
  inputSchema: Record<string, unknown> | undefined;
  outputSchema: Record<string, unknown> | undefined;
};

function computeRequiresArgs(definition: AnyActionDefinition): boolean {
  return definition.argsSchema
    ? !definition.argsSchema.safeParse(undefined).success &&
        !definition.argsSchema.safeParse({}).success
    : rawSchemaRequiresArgs(definition.rawInputSchema);
}

/**
 * Recursively freezes a value in DEV so any consumer that mutates a cached
 * schema — including nested `properties`/`items`/`$defs` that a shallow
 * `Object.freeze` leaves writable — fails loudly in tests rather than silently
 * poisoning the shared cache (issue #9569). No-op in production. The `seen`
 * guard keeps it safe against a cyclic `rawInputSchema` (an unconstrained
 * plugin-supplied object), which would otherwise overflow the stack.
 */
function deepFreeze(val: unknown, seen: WeakSet<object> = new WeakSet()): void {
  if (!import.meta.env.DEV || val === null || typeof val !== "object") return;
  if (seen.has(val)) return;
  seen.add(val);
  Object.freeze(val);
  for (const child of Object.values(val as Record<string, unknown>)) {
    deepFreeze(child, seen);
  }
}

function computeSchemas(definition: AnyActionDefinition): CachedSchemas {
  // Zod-derived schemas are fresh objects per call, but raw plugin-supplied
  // schemas are the definition's live reference — clone them so the cache (and
  // the DEV freeze below) never aliases or mutates the plugin's own object.
  const inputSchema = definition.argsSchema
    ? zodSchemaToJsonSchema(definition.argsSchema)
    : definition.rawInputSchema
      ? structuredClone(definition.rawInputSchema)
      : undefined;
  const outputSchema =
    definition.mcpOutputSchema && definition.resultSchema
      ? zodSchemaToJsonSchema(definition.resultSchema, "output")
      : definition.mcpOutputSchema && definition.rawOutputSchema
        ? structuredClone(definition.rawOutputSchema)
        : undefined;
  // Freeze the cached copies only (DEV). toManifestEntry hands consumers a
  // fresh structuredClone, so this never restricts callers that legitimately
  // mutate their own manifest entry — it only catches writes back into the cache.
  deepFreeze(inputSchema);
  deepFreeze(outputSchema);
  return { inputSchema, outputSchema };
}

const ONLY_HERE_CACHE_MS = 30_000;
const ONLY_HERE_WAIT_MS = 1_500;

/** The most specific of the plugins whose namespace an action id falls in. */
function longestOwner(pluginIds: readonly string[]): string | null {
  let owner: string | null = null;
  for (const id of pluginIds) if (owner === null || id.length > owner.length) owner = id;
  return owner;
}

export class ActionService {
  private registry = new Map<ActionId, AnyActionDefinition>();
  /** Every plugin that has registered an action in this view, kept after it unregisters. */
  private pluginIdsSeen = new Set<string>();
  private onlyHereCache: { hostId: string; pluginIds: string[]; at: number } | null = null;
  private requiresArgsCache = new Map<ActionId, boolean>();
  /** Palette prompt specs for plugin commands, `null` for ones the palette can't prompt. */
  private paletteArgsCache = new Map<ActionId, PluginPaletteArgs | null>();
  /**
   * Lazily-filled JSON schema cache. Populated on first `toManifestEntry()` for
   * a given id; `.has(id)` distinguishes "not computed yet" from "computed but
   * the schema is intentionally undefined" (the input/output fields can both
   * be undefined for actions without schemas).
   */
  private schemaCache = new Map<ActionId, CachedSchemas>();
  private contextProvider: (() => ActionContext) | null = null;
  /**
   * Last eligible {actionId, args} captured after a successful dispatch from a
   * user-facing source. Lives in renderer memory only — intentionally does not
   * survive reloads. Consumed by `action.repeatLast`.
   */
  private lastAction: LastDispatchedAction | null = null;

  register<S extends z.ZodTypeAny | undefined = undefined, Result = unknown>(
    definition: ActionDefinition<S, Result>
  ): void {
    if (this.registry.has(definition.id)) {
      throw new Error(`Action "${definition.id}" is already registered.`);
    }
    // Validate after the duplicate-ID guard: on HMR / plugin reload a
    // re-registering action was already validated on first pass — emitting
    // a warning before the throw would be spurious noise.
    validateActionDefinition(definition);
    const typed = definition as AnyActionDefinition;
    // Compute requiresArgs before mutating the registry: if argsSchema.safeParse
    // throws, we don't want has() to start returning true for a half-registered
    // action. JSON-schema compilation is intentionally deferred to first
    // toManifestEntry() call (issue #8614) — bulk-compiling 308 schemas at
    // startup would block ~150-300ms of frame budget for data no consumer
    // needs until the action palette or MCP manifest is first opened.
    const requiresArgs = computeRequiresArgs(typed);
    if (typed.pluginId) this.pluginIdsSeen.add(typed.pluginId);
    this.registry.set(definition.id, typed);
    this.requiresArgsCache.set(definition.id, requiresArgs);
    this.paletteArgsCache.delete(definition.id);
  }

  /** Whether an action id is present in the registry. */
  has(id: ActionId): boolean {
    return this.registry.has(id);
  }

  /**
   * Resolve an action's human-readable title via a single O(1) registry lookup.
   * Bypasses toManifestEntry() (isEnabled callbacks, schema cloning) — use this
   * when only the title is needed (e.g. labelling a transient hint). Returns ""
   * for unknown/plugin actions registered without a title.
   */
  getTitle(id: ActionId): string {
    return this.registry.get(id)?.title ?? "";
  }

  /**
   * Whether `dispatch` refuses the action for the `"plugin"` source however it
   * is called. Renderer-local like `selfNotifiesOnExecutionError`, so a kit
   * control can draw such an action unavailable before a click is refused.
   */
  deniesPluginDispatch(id: ActionId): boolean {
    return this.registry.get(id)?.denyPluginDispatch === true;
  }

  /**
   * Whether the action guarantees it has already shown its own error toast for
   * any failure escaping `run()`. Single O(1) registry lookup — the flag is
   * renderer-local and deliberately absent from `ActionManifestEntry`, so the
   * palette reads it here rather than off the manifest row.
   *
   * Fails closed: unknown ids return false, so a caller that can't confirm
   * ownership keeps showing its own fallback toast rather than silencing one.
   */
  selfNotifiesOnExecutionError(id: ActionId): boolean {
    return this.registry.get(id)?.selfNotifiesOnExecutionError === true;
  }

  /**
   * Lightweight dispatch-gating metadata via a single O(1) registry lookup.
   * Bypasses toManifestEntry() (isEnabled/palette predicates, schema
   * compilation and cloning) — use when only danger/title/description are
   * needed, e.g. the MCP bridge's confirmation gate.
   */
  getDispatchMeta(
    id: ActionId,
    /**
     * The dispatch this metadata is for. Omitted, `danger` is the definition's
     * declared value; supplied, it is the EFFECTIVE tier
     * `dispatch()` will enforce for that exact call — which is what lets the
     * MCP bridge raise a modal for an args-conditional elevation instead of
     * dispatching straight into a `CONFIRMATION_REQUIRED` it can't resolve
     * (#11860).
     */
    dispatch?: { source: ActionSource; args: unknown }
  ): {
    danger: ActionDanger;
    title: string;
    description: string;
    dangerRationale?: string;
  } | null {
    const definition = this.registry.get(id);
    if (!definition) return null;
    const danger = dispatch
      ? resolveEffectiveActionDanger(id, definition.danger, dispatch.source, dispatch.args)
      : definition.danger;
    const elevated = danger !== definition.danger;
    return {
      danger,
      title: definition.title ?? "",
      description: definition.description ?? "",
      // Surfaces in the MCP host confirmation dialog so the human sees the same
      // "why this is gated" reasoning the model does (#11342). Omitted when
      // absent so callers/tests observe exactly the populated fields. An
      // elevated dispatch falls back to the elevation's own rationale, since a
      // statically-safe action has no reason to carry one — matching
      // `resolveEffectiveActionDanger`'s own precedence when a dispatch trips
      // both clauses.
      ...(definition.dangerRationale
        ? { dangerRationale: definition.dangerRationale }
        : elevated && dispatch
          ? { dangerRationale: elevatedDangerRationale(id, dispatch.args) }
          : {}),
    };
  }

  /** Remove an action from the registry. Silent no-op if unknown — safe for unload cleanup. */
  unregister(id: ActionId): void {
    this.registry.delete(id);
    this.requiresArgsCache.delete(id);
    this.paletteArgsCache.delete(id);
    this.schemaCache.delete(id);
  }

  /**
   * The prompts the palette can use to collect a plugin command's required
   * arguments, or null when the action isn't a plugin command with a small flat
   * schema. Reads the raw schema directly and memoizes per registration, so
   * re-registering yields a new object — callers compare identity to detect it.
   */
  getPluginPaletteArgs(id: ActionId): PluginPaletteArgs | null {
    const cached = this.paletteArgsCache.get(id);
    if (cached !== undefined) return cached;
    const definition = this.registry.get(id);
    if (!definition) return null;
    const spec =
      definition.pluginId && definition.kind === "command" && this.requiresArgsCache.get(id)
        ? parsePluginPaletteArgs(definition.rawInputSchema)
        : null;
    this.paletteArgsCache.set(id, spec);
    return spec;
  }

  /**
   * Iterate registered action ids without materializing manifest entries. Avoids
   * the JSON-schema compilation that `list()` triggers — use this when only
   * ids are needed (e.g. plugin id validation at startup).
   */
  listIds(): IterableIterator<ActionId> {
    return this.registry.keys();
  }

  setContextProvider(provider: (() => ActionContext) | null): void {
    this.contextProvider = provider;
  }

  getContext(): ActionContext {
    return this.getActionContext();
  }

  getLastAction(): LastDispatchedAction | null {
    return this.lastAction;
  }

  /**
   * In a window attached to a remote host, an unregistered action of a plugin
   * the host doesn't have comes back typed, naming the plugin and the host. A
   * plugin action id is `{pluginId}.{id}`, and plugin ids may hold dots, so the
   * owner is read from what was seen, never guessed from the id: a plugin
   * that registered actions in this view before, or one this machine has and
   * the host's plugin comparison lists as only here. Locally an unknown id
   * stays NOT_FOUND.
   */
  private async pluginNotOnHost(actionId: string): Promise<ActionError | null> {
    if (!isRemoteWindow()) return null;
    const hostId = currentHostId();
    const owns = (pluginId: string) => actionId.startsWith(`${pluginId}.`);
    let pluginId = longestOwner([...this.pluginIdsSeen].filter(owns));
    if (pluginId === null && !this.inBuiltInNamespace(actionId)) {
      const onlyHere = await this.onlyHerePlugins(hostId);
      pluginId = longestOwner(onlyHere.filter(owns));
    }
    if (pluginId === null) return null;
    const hostName = getHostPlatformInfo().hostName ?? hostId;
    return {
      code: "PLUGIN_NOT_ON_HOST",
      message: `Plugin "${pluginId}" isn't installed on ${hostName}, so "${actionId}" can't run there`,
      details: pickAppErrorDetails({ code: "PLUGIN_NOT_ON_HOST", pluginId, hostId }),
    };
  }

  /** A stale or mistyped built-in id: its first segment names a built-in action family. */
  private inBuiltInNamespace(actionId: string): boolean {
    const dot = actionId.indexOf(".");
    if (dot <= 0) return true;
    const prefix = actionId.slice(0, dot + 1);
    for (const [id, registered] of this.registry) {
      if (!registered.pluginId && id.startsWith(prefix)) return true;
    }
    return false;
  }

  /**
   * This machine's plugins the host lacks, from the parity diff. Cached briefly
   * and waited on only briefly, so an unknown id never stalls on the host.
   */
  private async onlyHerePlugins(hostId: string): Promise<string[]> {
    const cached = this.onlyHereCache;
    if (cached && cached.hostId === hostId && Date.now() - cached.at < ONLY_HERE_CACHE_MS) {
      return cached.pluginIds;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const diff = window.electron?.pluginParity?.diff({ hostId });
      if (!diff) return [];
      const rows = await Promise.race([
        diff,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), ONLY_HERE_WAIT_MS);
        }),
      ]);
      // Unanswered in time: say only what is certain, that the action isn't here.
      if (rows === null) return [];
      const pluginIds = rows.filter((row) => row.group === "only-here").map((row) => row.pluginId);
      this.onlyHereCache = { hostId, pluginIds, at: Date.now() };
      return pluginIds;
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  async dispatch<Result = unknown>(
    actionId: ActionId,
    args?: unknown,
    options?: ActionDispatchOptions
  ): Promise<ActionDispatchResult<Result>> {
    const definition = this.registry.get(actionId);
    const source: ActionSource = options?.source ?? "user";

    if (!definition) {
      const notOnHost = await this.pluginNotOnHost(actionId);
      if (notOnHost) return { ok: false, error: notOnHost };
      const error: ActionError = {
        code: "NOT_FOUND",
        message: `Action "${actionId}" not found in registry`,
      };
      return { ok: false, error };
    }

    const context = options?.contextOverride ?? this.getActionContext();

    if (options?.contextOverride) {
      const liveContext = this.getActionContext();
      if (
        liveContext.projectId &&
        options.contextOverride.projectId &&
        liveContext.projectId !== options.contextOverride.projectId
      ) {
        const error: ActionError = {
          code: "BINDING_STALE",
          message:
            "The session context no longer matches live state — this session was bound to a project that is no longer active. Do not retry.",
        };
        return { ok: false, error };
      }
    }

    let validatedArgs = args;
    if (definition.argsSchema) {
      // Rescue `undefined` args ONLY for an all-optional object schema — one that
      // rejects `undefined` but accepts `{}` (e.g. terminal.kill resolves the
      // focused terminal when no id is passed). Keybinding/HUD dispatch sites pass
      // `undefined`, which would otherwise fail with "Invalid arguments". A truly
      // required field still fails (that's `requiresArgs`), and a schema that
      // meaningfully accepts `undefined` (z.void/z.undefined) is left untouched.
      let toValidate = args;
      if (
        args === undefined &&
        !definition.argsSchema.safeParse(undefined).success &&
        definition.argsSchema.safeParse({}).success
      ) {
        toValidate = {};
      }
      const validation = definition.argsSchema.safeParse(toValidate);
      if (!validation.success) {
        const error: ActionError = {
          code: "VALIDATION_ERROR",
          message: `Invalid arguments for action "${actionId}"`,
          details: z.prettifyError(validation.error),
        };
        return { ok: false, error };
      }
      validatedArgs = validation.data;
    }

    // Fail closed if isEnabled throws: a single broken predicate must not
    // crash dispatch. Mirrors the guard in toManifestEntry().
    let isEnabled = true;
    try {
      isEnabled = definition.isEnabled?.(context) ?? true;
    } catch (err) {
      logWarn("Action isEnabled threw during dispatch", { actionId, error: err });
      isEnabled = false;
    }
    if (!isEnabled) {
      let reasonText: string | undefined;
      try {
        reasonText = definition.disabledReason?.(context);
      } catch (err) {
        logWarn("Action disabledReason threw during dispatch", { actionId, error: err });
      }
      const disabledReason = reasonText ?? "Action is currently disabled";
      // No toast: disabled state is already visible on the originating surface
      // (palette row, menu item, button). Callers receive the DISABLED error
      // and may decide to surface it themselves (issue #8814).
      const error: ActionError = {
        code: "DISABLED",
        message: disabledReason,
      };
      return { ok: false, error };
    }

    if (definition.danger === "restricted") {
      const error: ActionError = {
        code: "RESTRICTED",
        message: `Action "${actionId}" is restricted and cannot be executed`,
      };
      return { ok: false, error };
    }

    // Close the plugin `host.dispatch(...)` side door for actions whose effect
    // belongs behind a plugin capability rather than the ungated `safe` built-in
    // path (#10558). Agent (MCP) and user dispatch are unaffected — only the
    // "plugin" source is rejected. `danger` stays "safe" so this carries no
    // collateral host-confirmation cost for legitimate callers.
    if (definition.denyPluginDispatch && source === "plugin") {
      const error: ActionError = {
        code: "RESTRICTED",
        message: `Action "${actionId}" is not available to plugin dispatch; use the corresponding capability-gated host API instead.`,
      };
      return { ok: false, error };
    }

    // Enforce confirmation for destructive actions from agent and plugin
    // sources. `{ confirmed: true }` is a host attestation — set only by the MCP
    // renderer bridge after the user approves the native ConfirmDialog, or by a
    // host-issued grant; it is never taken from client input (#11342). Plugins
    // have NO confirm bypass — the `confirmed` flag is ignored for plugin
    // sources, so danger:"confirm" actions always return CONFIRMATION_REQUIRED
    // for them even if a caller spoofs `confirmed: true` on a "plugin" dispatch.
    // Computed from VALIDATED args and before `run()`, so an args-conditional
    // elevation (an agent dispatch carrying a recipeId) is rejected before the
    // composite has created a worktree or fetched an issue — not prompted for
    // after the effects have already landed (#11860).
    const effectiveDanger = resolveEffectiveActionDanger(
      actionId,
      definition.danger,
      source,
      validatedArgs
    );
    // The one configured plugin launch the host can approve (#16324): a preset
    // and nothing else, approved by the person in main for this very agent and
    // preset. Anything more on the launch keeps it refused.
    const pluginPresetApproved =
      source === "plugin" &&
      definition.danger === "safe" &&
      hostApprovalCoversPresetLaunch(
        options?.hostApprovedPluginPresetLaunch,
        actionId,
        validatedArgs
      );
    // The assistant's next-fallback tick (#17917): main offers it, and only
    // this action's own run decides whether the move qualifies. That run hops
    // or refuses; it never switches, so it needs no approval to enter.
    const ownFallbackStep =
      source === "agent" &&
      options?.ownFallbackStep === true &&
      actionId === ASSISTANT_PRESET_MOVE_DELEGATE;
    if (
      effectiveDanger === "confirm" &&
      !pluginPresetApproved &&
      (source === "plugin" || (source === "agent" && !options?.confirmed && !ownFallbackStep))
    ) {
      // A plugin has no confirmation to give, so the configured-launch refusal
      // names what to drop rather than pointing at a dialog it can't reach.
      const pluginLaunchConfig =
        source === "plugin" && actionId === AGENT_LAUNCH_ACTION_ID && definition.danger === "safe";
      const pluginHandoff =
        source === "plugin" &&
        ASSISTANT_HANDOFF_ACTION_IDS.has(actionId) &&
        definition.danger === "safe";
      const error: ActionError = {
        code: "CONFIRMATION_REQUIRED",
        message: pluginLaunchConfig
          ? `Action "${actionId}" can't take agentLaunchFlags, env, systemPrompt, presetId, or a prompt or model starting with "-" from a plugin: plugins can give an agent a task, not choose how it runs.`
          : pluginHandoff
            ? `Action "${actionId}" can't take a prompt starting with "-" from a plugin: the agent would read it as an option, not a first turn.`
            : `Action "${actionId}" requires explicit confirmation from ${source} sources.`,
      };
      return { ok: false, error };
    }

    const wallClockStartMs = Date.now();
    const monotonicStartMs = typeof performance !== "undefined" ? performance.now() : Date.now();

    // Snapshot the overlay epoch before run() so the post-run hint can tell
    // "an overlay opened while this ran" from "one was already open". Only the
    // former must suppress — see emitShortcutHint. Skipped entirely when no
    // hint can be emitted anyway.
    const overlayEpochBeforeRun =
      source === "user" && !definition.suppressShortcutHint
        ? useUIStore.getState().overlayClaimEpoch
        : null;

    // Read before `run()`: args an action doesn't validate are the caller's
    // object, which the run could change.
    const confirmedDispatch = argsCarryConfirmation(validatedArgs);

    try {
      // Derive (don't mutate — `context` may be a shared object from the
      // context provider) a run-scoped context carrying the dispatch source
      // so source-aware definitions (plugin synthetic actions) can avoid
      // double-confirming an agent dispatch the MCP bridge already gated.
      const runContext: ActionContext = {
        ...context,
        dispatchSource: source,
        // Stamped from the dispatch options for the same reason as
        // `dispatchSource`: it is the caller's own claim about which surface it
        // is, and a definition must not be able to read a stale one left on a
        // shared context object.
        copyTreeRunSource: options?.copyTreeRunSource,
        // Stamped for the same reason, and this one is load-bearing: it is the
        // ONLY way `run()` can see the attestation the gate above already
        // required. Without it a confirm-gated action could only consult the
        // client-settable `confirmed` on its own args, so it re-asked after the
        // host modal was approved — staging a second dialog and changing
        // nothing (#12120). Unconditional, so a `contextOverride` cannot claim
        // an approval the host never made.
        hostConfirmed: options?.confirmed,
        // Stamped for the same reason and on the same terms: the per-target
        // half of the same attestation. An action whose confirmation offered
        // deselection needs to know WHICH targets survived it, and the only
        // trustworthy source is the host that raised the dialog (#12123).
        hostApprovedTargets: options?.hostApprovedTargets,
        // And the recipe half of it (#12263). Same unconditional stamp for the
        // same reason: this is what tells a recipe run that a human read the
        // terminals a dialog listed, so an injected `contextOverride` must not
        // be able to claim an approval that raises the agent terminal cap.
        hostApprovedRecipeRun: options?.hostApprovedRecipeRun,
        // And the push half (#15646): the branch, commit and destination a
        // human was shown. Unconditional for the same reason, so an injected
        // `contextOverride` cannot pin a push to a review nobody saw.
        hostApprovedPush: options?.hostApprovedPush,
        // And the preset half (#16047): the change a human was shown, so an
        // injected `contextOverride` cannot claim an approval for another.
        hostApprovedPresetWrite: options?.hostApprovedPresetWrite,
        // Same unconditional stamp, so a `contextOverride` can't turn a
        // confirmed restart into a hop or claim the offer main never made.
        hostOwnFallbackStep: ownFallbackStep ? true : undefined,
        // Same unconditional stamp (#16667): it silences an action's own
        // failure toast, so only the caller that will show the failure itself
        // may set it, never a `contextOverride`.
        callerReportsFailure: options?.callerReportsFailure,
        // Same unconditional stamp (#16751), and only for the agent source the
        // MCP bridge dispatches as: a plugin action hands both to its handler,
        // which may let an operator-only step through on them. A person's
        // approval needs the confirmation the gate above already required.
        hostCallerOrigin:
          source === "agent" &&
          (options?.hostCallerOrigin === "assistant" ||
            options?.hostCallerOrigin === "global-assistant")
            ? options.hostCallerOrigin
            : undefined,
        hostPersonApproved:
          source === "agent" && options?.confirmed === true && options.hostPersonApproved === true
            ? true
            : undefined,
        // Same unconditional stamp (#15648): an action that waits on a person
        // gives up at this deadline, so a `contextOverride` must not be able
        // to stretch or plant one.
        dispatchDeadlineAt: options?.dispatchDeadlineAt,
        // Same unconditional stamp (#17036), agent only: it widens what one
        // `actions.list` page holds, which only main's own walk may ask for.
        actionsListWalk: source === "agent" && options?.actionsListWalk === true ? true : undefined,
        // Same unconditional stamp: a plugin's identity comes from the host's
        // own bridge closure, never from a context the caller could shape.
        callerPluginId: source === "plugin" ? options?.callerPluginId : undefined,
        // Same unconditional stamp: only main's envelope carries a preset
        // approval, and only for a dispatch the gate above let through on it.
        hostApprovedPluginPresetLaunch: pluginPresetApproved
          ? options?.hostApprovedPluginPresetLaunch
          : undefined,
        // Same unconditional stamp: it is what makes a launch a scheduled
        // run's, so a `contextOverride` must not be able to plant one (#15977).
        scheduledRun: options?.scheduledRun,
      };
      const result = await definition.run(validatedArgs, runContext);
      // Enforce the action's own result contract. Zod objects strip unknown
      // keys, so this is what makes the published projection the delivered one
      // rather than a claim nothing checks (#11539). Keyed on `resultSchema`
      // alone: `mcpOutputSchema` only gates the advertised JSON Schema, while
      // the MCP *text* response serializes this value either way.
      //
      // Fails closed, mirroring the argsSchema gate above. A result that
      // violates its own schema means the action is wrong; passing the raw
      // value through would preserve the leak in exactly the case this exists
      // to catch.
      //
      // Returns BEFORE the success-only bookkeeping below. `run()` did execute
      // and its side effects stand, but `action:dispatched` is contractually a
      // completion event and `lastAction` feeds `action.repeatLast` — recording
      // a dispatch whose result was rejected would let a keybinding replay it
      // and would log a success breadcrumb for a call that returned an error.
      const validatedResult = definition.resultSchema
        ? definition.resultSchema.safeParse(result)
        : undefined;
      if (validatedResult && !validatedResult.success) {
        const issues = summarizeResultIssues(validatedResult.error);
        logWarn("Action result failed its own resultSchema", { actionId, issues });
        const error: ActionError = {
          code: "RESULT_VALIDATION_ERROR",
          message: `Action "${actionId}" returned a result that does not match its declared schema`,
          details: issues,
        };
        return { ok: false, error };
      }
      const durationMs =
        (typeof performance !== "undefined" ? performance.now() : Date.now()) - monotonicStartMs;
      if (
        REPEATABLE_SOURCES.has(source) &&
        !definition.nonRepeatable &&
        definition.danger === "safe" &&
        !confirmedDispatch
      ) {
        // Only danger:"safe" actions are eligible for repeat. Confirm-gated actions
        // rely on originating UI dialogs for consent — replaying them from a keybinding
        // would silently bypass that UI and repeat a destructive op. The same goes
        // for a safe action's confirmed dispatch, whose consent was given once.
        this.lastAction = { actionId, args: cloneArgsForReplay(validatedArgs) };
      }
      void this.emitActionDispatchedEvent({
        actionId,
        args: this.redactSensitiveArgs(args),
        context,
        source,
        timestamp: wallClockStartMs,
        category: definition.category,
        durationMs,
        danger: definition.danger,
        safeArgs: this.extractSafeBreadcrumbArgs(args, definition),
        confirmed: options?.confirmed,
        // A plugin's dispatch is audited under the plugin that made it rather
        // than the action's owner, which a built-in action doesn't have (#13759).
        pluginId:
          (source === "plugin" && options?.callerPluginId ? options.callerPluginId : undefined) ??
          definition.pluginId,
      });
      if (!definition.suppressShortcutHint)
        this.emitShortcutHint(actionId, source, overlayEpochBeforeRun);
      return { ok: true, result: (validatedResult ? validatedResult.data : result) as Result };
    } catch (err) {
      // An AppError that crossed the contextBridge carries its code in an
      // `[AppError|CODE] ` message prefix and nowhere else (#6116), and
      // `formatErrorMessage` hands the message back verbatim — so without this
      // every pane that renders `error.message` shows the transport prefix.
      // The guard strips it as a side effect, which is the whole point: one
      // decode here clears FilePane, DiffPane and FileBrowserViewer together.
      // `details` still points at the same throw, so consumers that decode it
      // themselves (`reportFileLinkFailure`) hit the guard's same-realm path.
      const message = isClientAppError(err)
        ? err.message
        : formatErrorMessage(err, `Action "${actionId}" failed`);
      const error: ActionError = {
        // `PartialSuccessError` is the one throw that carries a provenance
        // claim: a composite created a real worktree before failing, and the
        // MCP ownership ledger attributes it on the strength of this code
        // rather than the message shape (#11909). An `instanceof` check is
        // sound here because the throw and this catch are the same realm; an
        // upstream forge/git rejection reaching this line is an ordinary
        // `EXECUTION_ERROR` however its message happens to read.
        // `ConfirmationStagedError` is the other class-authenticated throw: an
        // action that parked a confirmation instead of acting. It reuses the
        // existing `CONFIRMATION_REQUIRED` rather than widening the union
        // (`panelLimitError`'s rule — the union is the plugin-facing contract),
        // and that code already means what happened: the dispatch did not
        // proceed because it needs an approval it does not have. What it must
        // NOT be is `ok` — an agent read a staged kill as a completed one
        // (#12120).
        // `UnactionableTargetError` is the third: an action that refused the
        // target it was given rather than failing at it. It maps to
        // `VALIDATION_ERROR` for one reason — `EXECUTION_ERROR` is in
        // `RETRIABLE_ERROR_CODES`, and telling a caller to retry a refusal it
        // cannot change is how a model ends up looping on one (#12338).
        // `TerminalInOtherProjectError` gets its own code (#13120) and, unlike
        // the others, plain `details`: its fields are the point, and custom
        // `Error` properties are dropped by the structured clone to plugins.
        // `ConfirmationTimeoutError` is a confirm of the action's own that ran
        // out of time behind an agent dispatch (#15648), so it reports what a
        // host confirm nobody answered reports.
        // `TERMINAL_CHOICE_DIALOG` is main refusing a send into a choice dialog
        // (#16209): not retriable as sent, and named so a caller can tell it
        // to answer the dialog with keys.
        // A plugin action's result is checked in main, against the JSON Schema
        // only main holds, and comes back as a decoded AppError: it is the same
        // failure the `resultSchema` gate above reports for a built-in, so it
        // takes the same code rather than reading as a retriable execution error.
        code:
          definition.pluginId && isClientAppError(err) && err.code === "RESULT_VALIDATION_ERROR"
            ? "RESULT_VALIDATION_ERROR"
            : err instanceof ConfirmationStagedError
              ? "CONFIRMATION_REQUIRED"
              : err instanceof PartialSuccessError
                ? "PARTIAL_SUCCESS"
                : err instanceof UnactionableTargetError
                  ? "VALIDATION_ERROR"
                  : err instanceof TerminalInOtherProjectError
                    ? "TERMINAL_IN_OTHER_PROJECT"
                    : err instanceof ConfirmationTimeoutError
                      ? "CONFIRMATION_TIMEOUT"
                      : isClientAppError(err) && err.code === "TERMINAL_CHOICE_DIALOG"
                        ? "TERMINAL_CHOICE_DIALOG"
                        : "EXECUTION_ERROR",
        message,
        details: err instanceof TerminalInOtherProjectError ? err.toDetails() : err,
      };
      return { ok: false, error };
    }
  }

  /**
   * Pass `{ includeSchemas: false }` to skip JSON-schema compilation and
   * cloning — entries come back with inputSchema/outputSchema undefined. Use
   * for consumers that never read the schemas (palette, actions.search); the
   * default keeps the full manifest for MCP.
   */
  list(ctx?: ActionContext, options?: { includeSchemas?: boolean }): ActionManifestEntry[] {
    return this.collectManifest(ctx, options?.includeSchemas !== false, false);
  }

  /**
   * The full manifest for a caller that hands it straight to IPC (#17036).
   * Entries are fresh objects, but their schemas are the cached ones and their
   * examples the definition's own, rather than copies: the send's own
   * structured clone is the isolation `list()` pays a second clone for. Never
   * keep or write to what this returns; in DEV the cached schemas are frozen,
   * so a write to one throws.
   */
  listForTransfer(ctx?: ActionContext): ActionManifestEntry[] {
    return this.collectManifest(ctx, true, true);
  }

  private collectManifest(
    ctx: ActionContext | undefined,
    includeSchemas: boolean,
    borrowShared: boolean
  ): ActionManifestEntry[] {
    const context = ctx ?? this.getActionContext();
    const entries: ActionManifestEntry[] = [];
    for (const definition of this.registry.values()) {
      if (definition.danger === "restricted") continue;
      if (definition.isVisible) {
        try {
          if (!(definition.isVisible(context) ?? true)) continue;
        } catch (err) {
          logWarn("Action isVisible threw", { actionId: definition.id, error: err });
        }
      }
      entries.push(this.toManifestEntry(definition, context, includeSchemas, borrowShared));
    }
    return entries;
  }

  get(
    actionId: ActionId,
    ctx?: ActionContext,
    options?: { includeSchemas?: boolean }
  ): ActionManifestEntry | null {
    const definition = this.registry.get(actionId);
    if (!definition) return null;

    const context = ctx ?? this.getActionContext();
    return this.toManifestEntry(definition, context, options?.includeSchemas !== false);
  }

  private toManifestEntry(
    definition: AnyActionDefinition,
    context: ActionContext,
    includeSchemas = true,
    borrowShared = false
  ): ActionManifestEntry {
    // Fail closed if isEnabled throws: a single broken action must not crash
    // ActionService.list(), which runs during initial render and would take
    // the whole React tree down.
    let enabled = true;
    try {
      enabled = definition.isEnabled?.(context) ?? true;
    } catch (err) {
      logWarn("Action isEnabled threw", { actionId: definition.id, error: err });
      enabled = false;
    }
    let disabledReason: string | undefined;
    if (!enabled) {
      try {
        disabledReason = definition.disabledReason?.(context);
      } catch (err) {
        logWarn("Action disabledReason threw", { actionId: definition.id, error: err });
      }
    }

    // requiresArgs is populated by register(); the defensive fallback covers
    // tests that bypass register() and write to the registry directly,
    // matching getActionContext()'s graceful-degradation pattern.
    let requiresArgs = this.requiresArgsCache.get(definition.id);
    if (requiresArgs === undefined) {
      requiresArgs = computeRequiresArgs(definition);
      this.requiresArgsCache.set(definition.id, requiresArgs);
    }

    // Project the palette behavior onto the manifest. These fields are read by
    // useActionPalette (and the redirect by keybindings and the command HUD,
    // through resolveInteractiveActionId) and ignored by dispatch()/MCP, so
    // context menus and the MCP tool surface are unaffected. The
    // `requireContext` predicate fails CLOSED (disabled-with-reason) since
    // that's purely a palette-row state, not a dispatch gate.
    let paletteHidden: true | undefined;
    let paletteRedirectTo: ActionId | undefined;
    let paletteDisabled: true | undefined;
    let paletteDisabledReason: string | undefined;
    const palette = definition.palette;
    if (palette) {
      if (palette.mode === "hidden") {
        paletteHidden = true;
      } else if (palette.mode === "redirect") {
        paletteRedirectTo = palette.to;
      } else if (palette.mode === "requireContext") {
        let ready = false;
        try {
          ready = palette.isReady(context);
        } catch (err) {
          logWarn("Action palette.requireContext predicate threw", {
            actionId: definition.id,
            error: err,
          });
          ready = false;
        }
        if (!ready) {
          paletteDisabled = true;
          let specificReason: string | undefined;
          try {
            specificReason = palette.reasonFor?.(context);
          } catch (err) {
            logWarn("Action palette.requireContext reason threw", {
              actionId: definition.id,
              error: err,
            });
          }
          paletteDisabledReason = specificReason ?? palette.reason;
        }
      }
    }

    // JSON schemas are deferred from register-time to first-use (issue #8614).
    // Use .has() rather than truthy-check so an action whose schemas are both
    // intentionally undefined isn't recomputed on every call. Skipped entirely
    // when the caller opted out of schemas.
    let schemas: CachedSchemas | undefined;
    if (includeSchemas) {
      schemas = this.schemaCache.get(definition.id);
      if (!this.schemaCache.has(definition.id)) {
        schemas = computeSchemas(definition);
        this.schemaCache.set(definition.id, schemas);
      }
    }

    // Deep-clone the cached schemas so a downstream consumer (e.g. an MCP
    // adapter normalizing in place) that mutates entry.inputSchema — including
    // nested `properties`/`items`/`$defs`, which Zod v4's `reused: "inline"`
    // physically shares — can't poison subsequent list()/get() reads. A shallow
    // spread only isolated the top level (issue #9569). structuredClone is safe
    // here: z.toJSONSchema finalizes through a JSON round-trip, so the cached
    // value has no cycles or non-cloneable shapes. A transfer borrows them
    // instead, since its IPC send clones them anyway.
    const share = <T>(value: T): T => (borrowShared ? value : structuredClone(value));
    const entry: ActionManifestEntry = {
      id: definition.id,
      name: definition.id,
      title: definition.title ?? "",
      description: definition.description ?? "",
      category: definition.category,
      kind: definition.kind,
      danger: definition.danger,
      band: deriveBand({
        id: definition.id,
        danger: definition.danger,
        category: definition.category,
      }),
      inputSchema: schemas?.inputSchema ? share(schemas.inputSchema) : undefined,
      outputSchema: schemas?.outputSchema ? share(schemas.outputSchema) : undefined,
      enabled,
      disabledReason,
      requiresArgs,
      keywords: definition.keywords?.slice(),
    };
    if (definition.mcpAnnotations) entry.mcpAnnotations = { ...definition.mcpAnnotations };
    if (definition.mcpVisibility) entry.mcpVisibility = definition.mcpVisibility;
    if (definition.deprecated) entry.deprecated = { ...definition.deprecated };
    if (definition.pluginId) entry.pluginId = definition.pluginId;
    if (definition.pluginId && definition.pluginName) entry.pluginName = definition.pluginName;
    if (definition.examples) entry.examples = share(definition.examples);
    if (definition.dangerRationale) entry.dangerRationale = definition.dangerRationale;
    if (paletteHidden) entry.paletteHidden = true;
    if (paletteRedirectTo) entry.paletteRedirectTo = paletteRedirectTo;
    if (definition.paletteDescription) entry.paletteDescription = definition.paletteDescription;
    if (paletteDisabled) entry.paletteDisabled = true;
    if (paletteDisabledReason) entry.paletteDisabledReason = paletteDisabledReason;
    return entry;
  }

  private getActionContext(): ActionContext {
    if (this.contextProvider) {
      try {
        return this.contextProvider();
      } catch (err) {
        logWarn("Context provider threw an error", { error: err });
        return {};
      }
    }
    return {};
  }

  /**
   * Redact sensitive fields and truncate large payloads to prevent secret leakage
   * and payload explosion in event logs.
   */
  private redactSensitiveArgs(args: unknown): unknown {
    if (args === undefined || args === null) return args;

    // Check size first
    let serialized: string;
    try {
      serialized = JSON.stringify(args);
    } catch {
      return { _redacted: "unserializable" };
    }
    if (serialized.length > MAX_ARG_PAYLOAD_SIZE) {
      return { _redacted: "payload_too_large", size: serialized.length };
    }

    if (typeof args !== "object") return args;

    if (Array.isArray(args)) {
      return args.map((item) => this.redactSensitiveArgs(item));
    }

    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
      if (SENSITIVE_ARG_FIELD_PATTERN.test(key)) {
        result[key] = "[REDACTED]";
      } else if (typeof value === "object" && value !== null) {
        result[key] = this.redactSensitiveArgs(value);
      } else {
        result[key] = value;
      }
    }
    return result;
  }

  /**
   * Extract the subset of top-level arg keys the action opts in to exposing
   * in Sentry breadcrumbs. Returns undefined when no allowlist is declared
   * or when args aren't a plain object. Listed keys are passed through
   * verbatim — the allowlist is the policy.
   */
  private extractSafeBreadcrumbArgs(
    args: unknown,
    definition: AnyActionDefinition
  ): Record<string, unknown> | undefined {
    const allowlist = definition.safeBreadcrumbArgs;
    if (!allowlist || allowlist.length === 0) return undefined;
    if (args === null || typeof args !== "object" || Array.isArray(args)) return undefined;

    const source = args as Record<string, unknown>;
    const picked: Record<string, unknown> = {};
    let hasAny = false;
    for (const key of allowlist) {
      if (Object.prototype.hasOwnProperty.call(source, key)) {
        picked[key] = source[key];
        hasAny = true;
      }
    }
    return hasAny ? picked : undefined;
  }

  /**
   * Suppresses the hint when an overlay is on screen that opened while run()
   * was in flight. Such a hint would render above it (z-toast sits over
   * z-modal) and the dialog's own `clearDialogOverlays()` already fired
   * *before* this emit, so nothing would take the hint down for the full
   * auto-dismiss window — issue #11507.
   *
   * Both halves are load-bearing. The epoch alone would suppress after a
   * dialog that opened and closed again, where there is nothing left to strand
   * on; a non-empty stack alone would suppress hints for actions invoked
   * inside a dialog that was already open and stays open.
   *
   * The epoch rather than the stack contents because claim ids are reused: a
   * dialog reopening at the same tree position keeps its `useId()`, so an
   * open→close→reopen across one dispatch is invisible to a contents diff.
   *
   * The test is temporal, not attributive: claims carry no owning action, so a
   * dialog opened by a *concurrent* dispatch suppresses this one's hint too.
   * That is the conservative direction — the hint would have landed over that
   * dialog either way.
   */
  private emitShortcutHint(
    actionId: ActionId,
    source: ActionSource,
    overlayEpochBeforeRun: number | null
  ): void {
    if (source !== "user") return;
    try {
      // Bail before incrementCount so a suppressed hint doesn't silently
      // consume one of the teaching milestones.
      if (overlayEpochBeforeRun !== null) {
        const { overlayStack, overlayClaimEpoch } = useUIStore.getState();
        if (overlayStack.length > 0 && overlayClaimEpoch !== overlayEpochBeforeRun) return;
      }

      const combo = keybindingService.getEffectiveCombo(actionId);
      if (!combo) return;

      const state = shortcutHintStore.getState();
      if (!state.hydrated) return;

      state.incrementCount(actionId);
      state.show(actionId, combo);
    } catch {
      // never break dispatch flow
    }
  }

  private async emitActionDispatchedEvent(payload: {
    actionId: ActionId;
    args?: unknown;
    context: ActionContext;
    source: ActionSource;
    timestamp: number;
    category: string;
    durationMs: number;
    danger: ActionDanger;
    safeArgs?: Record<string, unknown>;
    confirmed?: boolean;
    pluginId?: string;
  }): Promise<void> {
    if (!isElectronApiAvailable()) return;

    // Plugin-attributed dispatches feed the plugin-action audit log: compute
    // the SHA-256 digest of the (already redacted) args in the renderer so raw
    // args need never cross IPC for fingerprinting. Everything else skips it.
    const argsHash = payload.pluginId !== undefined ? await sha256Hex(payload.args) : undefined;

    try {
      await window.electron.events.emit("action:dispatched", {
        actionId: payload.actionId,
        args: payload.args,
        source: payload.source,
        context: payload.context,
        timestamp: payload.timestamp,
        category: payload.category,
        durationMs: payload.durationMs,
        danger: payload.danger,
        ...(payload.safeArgs ? { safeArgs: payload.safeArgs } : {}),
        ...(payload.confirmed !== undefined ? { confirmed: payload.confirmed } : {}),
        ...(payload.pluginId !== undefined ? { pluginId: payload.pluginId } : {}),
        ...(argsHash !== undefined ? { argsHash } : {}),
      });
    } catch (err) {
      logWarn("Failed to emit action:dispatched event", {
        actionId: payload.actionId,
        error: err,
      });
    }
  }
}

/**
 * SHA-256 hex digest of the JSON-serialized value, computed via SubtleCrypto.
 * Returns an empty string when the value is absent, unserializable, or when
 * the Web Crypto API is unavailable — the audit record stores `""` rather
 * than failing the dispatch flow.
 */
async function sha256Hex(value: unknown): Promise<string> {
  if (value === undefined || value === null) return "";
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    serialized = "[unserializable]";
  }
  if (serialized === undefined) serialized = "[unserializable]";
  try {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) return "";
    const buf = await subtle.digest("SHA-256", new TextEncoder().encode(serialized));
    return Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return "";
  }
}

export const actionService = new ActionService();

export function installE2EActionDispatchBridge(): void {
  // Expose dispatch function for E2E tests (WebGL renderer has no DOM-level action API).
  // Gated on the preload-injected __DAINTREE_E2E_MODE__ flag so the global is never
  // attached in production sessions — the flag is only exposed when the Electron
  // process was launched with DAINTREE_E2E_MODE=1 (set exclusively by e2e/helpers/launch.ts).
  if (typeof window === "undefined" || window.__DAINTREE_E2E_MODE__ !== true) return;

  window.__daintreeDispatchAction = (
    actionId: string,
    args?: unknown,
    options?: { source?: string; confirmed?: boolean }
  ) => actionService.dispatch(actionId as ActionId, args, options as ActionDispatchOptions);
}

installE2EActionDispatchBridge();

export function getActionContext(): ActionContext {
  return actionService.getContext();
}
