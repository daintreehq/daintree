import { describe, it, expect, vi } from "vitest";
import { z } from "zod";
import { createStore } from "zustand/vanilla";
import { setCurrentViewStore } from "@/store/createWorktreeStore";
import type { WorktreeViewStore, WorktreeViewStoreApi } from "@/store/createWorktreeStore";
import type { WorktreeSnapshot } from "@shared/types";
import { KEY_ACTION_VALUES } from "@shared/types/keymap";
import { BUILT_IN_ACTION_IDS, DENY_PLUGIN_DISPATCH_ACTION_IDS } from "@shared/config/actionIds";
import { BUILT_IN_AGENT_IDS } from "@shared/config/agentIds";
import type { ActionId } from "@shared/types/actions";
import type { ActionRegistry, ActionCallbacks } from "../actionTypes";
import { DEFAULT_KEYBINDINGS } from "../../defaultKeybindings";
import {
  CORE_TIER_TOOLS,
  FULL_TIER_ADDONS,
  toNonRendererOwnedTools,
} from "@shared/config/helpAssistantTierAllowlists";
import { MCP_EXTERNAL_TIER_TOOLS } from "@shared/config/mcpExternalTierAllowlist";
import {
  actionIdsAbsentOnThisPlatform,
  createActionRegistryWithRemoteHosts,
} from "./helpers/wireSurface";

/**
 * Action IDs that exist in BuiltInKeyAction but are intentionally NOT in the
 * action registry. These are pure keybinding targets dispatched through
 * keybinding code paths that bypass ActionService, or navigation primitives
 * that the OS/terminal handles directly.
 */
const KEY_ONLY_ACTIONS = new Set([
  "nav.up",
  "nav.down",
  "nav.left",
  "nav.right",
  "nav.pageUp",
  "nav.pageDown",
  "nav.home",
  "nav.end",
  "nav.expand",
  "nav.collapse",
  "nav.primary",
  "ui.escape",
  "tab.next",
  "tab.previous",
  "terminal.scrollToLastActivity",
  "terminal.armDefault",
  "terminal.disarmAll",
  "fleet.armFocused",
  "action.palette",
  "file.open",
  "file.copyPath",
  "file.copyTree",
  "git.toggle",
]);

function createCallbacks(): ActionCallbacks {
  return {
    onOpenSettings: () => {},
    onOpenSettingsTab: () => {},
    onToggleSidebar: () => {},
    onToggleFocusMode: () => {},
    onFocusRegionNext: () => {},
    onFocusRegionPrev: () => {},
    onOpenActionPalette: () => {},
    onOpenQuickSwitcher: () => {},
    onOpenWorktreePalette: () => {},
    onOpenQuickCreatePalette: () => {},
    onToggleWorktreeOverview: () => {},
    onOpenWorktreeOverview: () => {},
    onCloseWorktreeOverview: () => {},
    onOpenPanelPalette: () => {},
    onOpenResumeSessionsPalette: () => {},
    onOpenProjectSwitcherPalette: () => {},
    onConfirmCloseActiveProject: () => {},
    onOpenShortcuts: () => {},
    onLaunchAgent: async () => null,
    onInject: () => {},
    onAddTerminal: async () => {},
    getDefaultCwd: () => "/",
    getActiveWorktreeId: () => undefined,
    getWorktrees: () => [],
    getFocusedId: () => null,
    getIsSettingsOpen: () => false,
    getGridNavigation: () => ({
      findNearest: () => null,
      findByIndex: () => null,
      findDockByIndex: () => null,
      getCurrentLocation: () => null,
    }),
  };
}

async function createRegistryWithAudit(): Promise<{ registry: ActionRegistry }> {
  (globalThis as any).self = globalThis;

  const { createActionDefinitions } = await import("../actionDefinitions");
  const registry = createActionDefinitions(createCallbacks(), new Map());

  return { registry };
}

/**
 * Every dotted identifier in `text`, as whole tokens.
 *
 * Tokenising and then testing membership beats matching each id with its own
 * boundary regex, which got the common case wrong: a trailing `.` had to be
 * excluded on both sides to stop `terminal.list` matching inside
 * `terminal.listBranches`, and that also stopped it matching a sentence-final
 * "call terminal.list." — the single most likely way to write the broken
 * cross-reference this guards against.
 *
 * A token ends at the first `.` not followed by a letter, so sentence
 * punctuation falls outside it while `terminal.listBranches` stays one token
 * and simply is not an action id. Non-action dotted names (`Worktree.branch`,
 * `ctx.focusedTerminalId`) are excluded the same way — by not being in the set
 * — which is what keeps legitimate type and field references legal.
 */
const DOTTED_TOKEN = /[A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z][A-Za-z0-9]*)+/g;

function actionIdsNamedIn(text: string, ids: ReadonlySet<string>): string[] {
  const found = new Set<string>();
  for (const [token] of text.matchAll(DOTTED_TOKEN)) {
    if (ids.has(token)) found.add(token);
  }
  return [...found];
}

/** Every `description` string anywhere in an emitted JSON Schema. */
function nestedDescriptions(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const item of node) nestedDescriptions(item, out);
    return out;
  }
  if (typeof node !== "object" || node === null) return out;
  for (const [key, value] of Object.entries(node)) {
    if (key === "description" && typeof value === "string") out.push(value);
    else nestedDescriptions(value, out);
  }
  return out;
}

/**
 * The top-level argument names a tool advertises, read through the same
 * conversion `ActionService` uses — so this sees exactly the properties a
 * client is sent, including those a `.transform()` would otherwise hide.
 */
const EmittedProperties = z.object({ properties: z.record(z.string(), z.unknown()).optional() });

/** The exact conversion `ActionService.computeSchemas` performs. */
function emitSchema(schema: z.ZodType, io: "input" | "output"): unknown {
  return z.toJSONSchema(schema, {
    io,
    unrepresentable: "any",
    reused: "inline",
    cycles: "ref",
    target: "draft-2020-12",
  });
}

/**
 * Top-level argument names, or `null` when the schema cannot be converted.
 *
 * `null` rather than `[]` because production swallows the same failure and
 * advertises an empty object instead — so a conversion that starts throwing is
 * a broken tool surface, and a guard that returned `[]` would go quiet at
 * precisely that moment.
 */
function inputPropertyNames(argsSchema: z.ZodType | undefined): string[] | null {
  if (argsSchema == null) return [];
  try {
    return Object.keys(EmittedProperties.parse(emitSchema(argsSchema, "input")).properties ?? {});
  } catch {
    return null;
  }
}

// #11585 — the external MCP surface is budgeted in BOTH dimensions, because the
// failure it guards against is measured in bytes, not tools. The old surface was
// 100 tools AND ~128 KB of schema; 23 tools carrying novel-length descriptions
// would reproduce the same truncation with a count that looks fine. The cohort
// is derived from the real allowlist rather than restated here, so this cannot
// drift from the gate it is budgeting.
describe("external MCP tool surface budget (#11585)", () => {
  // The summed external description budget that used to live here is gone: it
  // capped the same bytes as MAX_EXTERNAL_TOTAL_BYTES below at a looser number,
  // so it could never fail first and only offered a second place for the real
  // figure to drift out of step. The tool COUNT is budgeted in tierAuth.test.ts
  // against the allowlist that is the actual gate.

  it("names only real actions that can actually be advertised and dispatched", async () => {
    const { registry } = await createRegistryWithAudit();
    const builtInIds = new Set<string>(BUILT_IN_ACTION_IDS);

    // A duplicate is invisible in production — the allowlist becomes a Set — so
    // it can only ever be a mistake, and it silently inflates the array length
    // the count budget reads.
    expect(new Set(MCP_EXTERNAL_TIER_TOOLS).size).toBe(MCP_EXTERNAL_TIER_TOOLS.length);

    for (const id of MCP_EXTERNAL_TIER_TOOLS) {
      expect(builtInIds.has(id), `${id} is not a built-in action id`).toBe(true);

      const def = registry.get(id as ActionId)?.();
      // `restricted` actions are refused by ActionService regardless of tier, so
      // allowlisting one advertises a tool that can never run.
      expect(def?.danger, `${id} is restricted and cannot run`).not.toBe("restricted");
      // `hidden` is the one thing that still withholds a tier-permitted tool
      // from tools/list. An allowlisted id marked hidden would be listed nowhere
      // yet callable — exactly the advertised-vs-callable split this cut exists
      // to remove, and the tier tests use synthetic entries so they cannot see it.
      expect(def?.mcpVisibility, `${id} is allowlisted but hidden from tools/list`).not.toBe(
        "hidden"
      );
    }
  });

  // The same trap from the other direction, and at every tier rather than just
  // external: `shouldExposeTool` withholds `hidden` while `isTierPermitted`
  // ignores visibility, so a hidden action added to ANY allowlist is unlisted
  // yet callable. `actions.persistedStores` is the only hidden action today and
  // it is deliberately in no tier — this is what keeps that true. The tier
  // suites build synthetic manifest entries, so only a live-registry check here
  // can see it.
  it("no tier allowlist permits an action hidden from tools/list", async () => {
    const { registry } = await createRegistryWithAudit();

    const hidden = [...registry.keys()].filter(
      (id) => registry.get(id as ActionId)?.().mcpVisibility === "hidden"
    );
    // Guard the guard: with no hidden actions at all this proves nothing.
    expect(hidden.length).toBeGreaterThan(0);

    const inApp = [...CORE_TIER_TOOLS, ...FULL_TIER_ADDONS];
    const everyTierTool = new Set<string>([
      ...inApp,
      ...toNonRendererOwnedTools(inApp),
      ...MCP_EXTERNAL_TIER_TOOLS,
    ]);
    expect(hidden.filter((id) => everyTierTool.has(id))).toEqual([]);
  });
});

/**
 * Style rules for the descriptions a model actually reads (#11542).
 *
 * The cohort is every action reachable at either in-app tool set, from either
 * origin — the owned twins an agent pane is served in place of the unscoped ids
 * included — derived from the live allowlists rather than restated, so an action
 * added to a set is held to these rules the moment it is exposed. The external
 * tier is a subset (asserted below), which is why one cohort covers all three.
 *
 * The rubric these enforce, in order: what the tool is for; when to prefer a
 * sibling instead; what it costs or changes; and what an unusual outcome means.
 * What must NOT appear is anything the JSON Schema already carries — argument
 * names, types, optionality, defaults. `buildToolInputSchema` emits all of that
 * from `argsSchema`, so restating it in prose is duplication the model pays for
 * on every turn. Field-level semantics belong in `.describe()`, which reaches
 * the wire through the same conversion.
 */
describe("LLM-facing tool descriptions (#11542)", () => {
  const LLM_EXPOSED_TOOL_IDS = new Set<string>([
    ...CORE_TIER_TOOLS,
    ...FULL_TIER_ADDONS,
    ...toNonRendererOwnedTools([...CORE_TIER_TOOLS, ...FULL_TIER_ADDONS]),
  ]);

  // Below the floor a description says nothing a caller can act on. The matching
  // per-description CEILING lives in `mcpWireBudget.test.ts` alongside the rest
  // of the context-condensation budgets — stating it in two files would let the
  // two numbers drift and leave neither authoritative.
  const MIN_DESCRIPTION_BYTES = 120;

  // Aggregate ceilings, set a little above the real totals so a description
  // that balloons trips them while ordinary wording edits do not. Same
  // reasoning as the external payload budget above, applied to the two
  // payloads that exist: what a third-party client is sent, and the largest
  // set the in-app assistant can be sent.
  // 9_600 → 10_300 for #11909's `terminal.closeOwned` and
  // `worktree.deleteOwned`. Both descriptions carry the same load: the tool
  // acts only on resources this session created, and anything else is refused
  // rather than quietly no-oped. That distinction is the whole reason the tools
  // exist, and a caller that misses it will hand them ids from `terminal.list`
  // and read the refusals as a bug.
  // 10_300 → 10_700 for #12307's `workspace.list`, whose description is 359 B
  // against the 400 B per-description ceiling. The 120 B floor means no new
  // tool fits inside the old ceiling's 184 B of headroom at any wording, so
  // this is the cost of the tool rather than of its prose. What the prose has
  // to carry is the correction the issue turned on: a view being open is not
  // what tells a wrong id from a closed workspace — absence from the list is —
  // and a caller that misses it goes back to hashing paths.
  // 10_700 → 10_800 for #12315's `terminal.revealOwned`. The surface stood at
  // 10_477, so 223 B were free and its 264 B description does not fit — this is
  // one of the few raises where a shorter wording COULD have stayed under the
  // old ceiling, and the 100 B is spent deliberately rather than by necessity.
  // What the prose has to carry is two things nothing else here does: that
  // calling it takes the user somewhere, so it is not a way to report progress,
  // and that it reaches only panels this connection created, so ids from
  // `terminal.list` are not targets. Cutting either one buys 40 B and costs a
  // caller that uses the tool to announce itself, or reads every ownership
  // refusal as a bug.
  // 10_800 → 11_082 for #12338's `terminal.interruptOwned`. Only 59 B were free,
  // so a 341 B description could not have landed at any wording. What it has to
  // carry is three things no sibling here says: that this stops a turn without
  // disposing of the panel (the tool exists because the only other stop was the
  // close), that it sends keystrokes rather than the prompt text a mid-turn
  // agent would not read, and that an idle agent or one binding a different
  // cancel key is refused rather than reported stopped. Cutting the last clause
  // buys 90 B and costs the caller the one thing the maintainer asked for: an
  // unsupported target named instead of a success returned at it.
  // 11_082 → 11_452 for #12340's `terminal.setClientMetadata`, a 370 B
  // description against the 400 B per-description ceiling and a surface with no
  // headroom left. What the prose has to carry is the two things a caller gets
  // wrong at opposite ends. The record is SHARED — one external API key means
  // every client hashes to the same bearer entry, so a client that reads
  // "client metadata" as private will put session state somewhere another
  // client can overwrite. And it confers NOTHING — it is not a claim on the
  // panel, so an orchestrator that stores a record and then expects
  // `closeOwned` to come back with it has misread the ownership ledger, which
  // is written from dispatch results and cannot be reached from here. Dropping
  // either clause buys ~90 B and costs a caller one of those two mistakes.
  // 11_452 → 11_647 for #12479's `terminal.readLastMessageOwned`, a 363 B
  // description of which 168 B fit the existing headroom. Its last sentence is
  // the one a caller cannot do without: the tool reports what the transcript
  // holds, not whether the agent is waiting, and a permission prompt is never
  // in it — without that, "no unanswered question" reads as "nothing to answer"
  // while the pane sits on an approval dialog.
  // 11_647 → 11_904 for #12717's `worktree.waitForPullRequest`, the measured
  // total. The surface had no headroom, so a new external tool could not land
  // at any wording. What the prose has to carry is that detection is a cached
  // poll — a PR seen, not a PR opened — that a PR is not proof its agent has
  // finished, and that running out of time means call again; a supervisor
  // missing any of those advances its queue on the wrong signal.
  // 11_904 → 8_200 after description trim, measured at 8_105 B.
  // 8_200 → 8_300 for #12980, measured at 8_291 B: the five external
  // hand-over tools name where a hand-over comes from (right-click > Hand to
  // orchestrator), so an agent refused a user's terminal can say what to click.
  // 8_300 → 8_500 for #13662's `terminal.placeOwned`, a 166 B description: the
  // surface had no headroom, and the prose has to say it never takes focus,
  // since that is the whole difference from `terminal.revealOwned`.
  // 8_500 → 8_700 for #14369's `terminal.restartOnPresetOwned`, measured at
  // 8_687 B: a 223 B description against 36 B of headroom. It has to say the
  // conversation ends, that the user confirms, and that a handed-over pane is
  // refused — a caller missing the first sends the next step to an agent that
  // no longer has the brief.
  // 8_700 → 9_000 for #17079, measured at 8_943 B (+356 over develop's 8_587):
  // `agent.listAccounts`, the ids `agent.launch`'s `accountId` takes, and
  // `terminal.restartOnAccountOwned`, the account twin of the preset move. The
  // listing has to say what its worktree answer means; the move has to say the
  // conversation ends, that the user confirms, and that a handed pane is refused.
  const MAX_EXTERNAL_TOTAL_BYTES = 9_000;

  // Raised from 48_000 by #11908, which put seven tools on the in-app surface
  // (a deterministic session resume, the four bookmark mutations, and the two
  // recipe-editor handoffs). Each sits under the 400 B per-description ceiling
  // in `mcpWireBudget.test.ts`; the total simply reflects seven more of them.
  // #11909's two owned-cleanup tools land in the same cohort on top of that.
  // 50_400 → 50_600 for #12091's `git.fetch`. The floor above is 120 B, so a
  // new tool cannot land inside the old ceiling's 79 B of headroom at any
  // wording — the raise is the cost of the tool, not of its prose, and its
  // description is 151 B against the 400 B per-description ceiling.
  // 50_600 → 51_000 for #12123's `terminal.killBatch`, on the same terms: its
  // description is 347 B, under the per-description ceiling, and the tool's
  // whole point is the five per-target outcomes a caller has to be able to tell
  // apart. The raise is 400 B for a tool that could not exist inside the old
  // ceiling's headroom at any wording.
  // 51_000 → 51_600 for `forge.getPRs` and `worktree.waitUntilReady`. Both are
  // in-app only, so the external total above does not move. Each sits under the
  // 400 B per-description ceiling; the total simply reflects two more tools,
  // and the 120 B floor means neither could have been squeezed inside the old
  // ceiling's headroom without saying less than a caller needs.
  // 51_600 → 52_500 for #12214's three plugin-authoring tools: a manifest
  // check, a diagnostics read, and the project re-scan. All three are in-app
  // only, so the external total above does not move. They were written at 625,
  // 546 and 502 B and cut to 381, 376 and 344 to sit under the 400 B
  // per-description ceiling; what is left is the part a caller cannot work
  // without — that the manifest rules differ by where a plugin lives, that a
  // refused plugin is reported rather than absent, and that a re-scan still
  // stages an id the project has never run. Three tools against a 120 B floor
  // cannot land inside the old ceiling's headroom at any wording.
  // 52_500 → 52_553 for #12224, which adds no tool: `terminal.new` grew 252 →
  // 342 B because it now takes `cwd` and `command`, and a caller that cannot
  // see it can open a terminal somewhere other than the active worktree and run
  // something in it will not reach for it. 342 B is mid-pack against the 400 B
  // per-description ceiling, and the prose names the capability without
  // restating the schema, so there is nothing to tighten. This is the measured
  // total of all 167 descriptions, not a rounded allowance.
  // 52_553 → 52_912 for #12307's `workspace.list`, the same 359 B one cohort
  // out: it is admitted at workbench as well as external, since the external
  // tier must never reach past what the in-app assistant already can. Again the
  // measured total, not a rounded allowance.
  // 52_912 → 53_176 for #12315's `terminal.revealOwned`, carried on the action
  // tier for that same subset invariant — the external surface may not reach
  // past the assistant's. Its 264 B is the whole of the increase, so this stays
  // the measured total rather than an allowance.
  // 53_176 → 53_517 for #12338's `terminal.interruptOwned`, carried on the action
  // tier for that same subset invariant. Its 341 B is the whole of the increase,
  // so this stays the measured total rather than an allowance — the raw
  // `terminal.interrupt` it delegates to is on no tier and costs nothing here.
  // 53_517 → 53_887 for #12340's `terminal.setClientMetadata`. Exactly the 370 B
  // of the same description the external ceiling above pays for: the tool sits
  // on the action tier as well, so the in-app cohort is advertised the identical
  // prose rather than a second wording of it.
  // 53_887 → 54_036 for #12354's `forge.openRepo`. Every forge action has to be
  // reachable by the in-app assistant (`tierAuth.test.ts`), so the action behind
  // the toolbar's "View repository" entry lands on the system tier rather than
  // staying UI-only. The surface had 19 B spare, so its 168 B description could
  // not have fit at any wording above the 120 B floor; this is the measured
  // total. What the prose has to carry is that the call opens a browser and
  // returns nothing, and that a provider with no repository page refuses it.
  // 54_036 → 54_593 for #12407's `terminal.sendCommandOwned` (317 B) and
  // `terminal.injectOwned` (240 B). They sit on the action tier beside the
  // unscoped pair the assistant keeps, so the in-app cohort carries both, and
  // the 557 B is exactly their two descriptions. What the prose has to carry is
  // the refusal — any panel this connection did not create is turned away, the
  // user's own shells included — because a caller that misses it hands the
  // tools ids from a listing and reads every refusal as a bug. The external
  // total above falls instead: there the owned pair replaced the unscoped one,
  // at 149 B less than the 706 B it removed.
  // 54_593 → 54_956 for #12479's `terminal.readLastMessageOwned`, carried at the
  // workbench floor for the same subset invariant. Its 363 B is the whole of the
  // increase, so this stays the measured total rather than an allowance.
  // 54_956 → 56_057 for #12491's terminal watches — `terminal.registerWatch` (339 B),
  // `terminal.listWatches` (289 B), `terminal.getWatchEvents` (301 B) and
  // `terminal.cancelWatch` (172 B) on the action tier, and off the external
  // surface, so the external total does not move. What the prose has to carry
  // is that the wake is a line typed into the caller's own prompt, that it
  // needs the user's setting, and that a read is what lets the next one go
  // out; a caller missing any of those reads the silence as a bug. The 1_101 B
  // is exactly their four descriptions.
  // 56_057 → 56_314 for #12611's `plugin.reloadPanel` on the action tier, and
  // off the external surface, so the external total does not move. What the
  // prose has to carry is that unpersisted view state is lost and that a view
  // reporting unsaved work stages the user's confirm and fails the call; a
  // caller missing the second reads the refusal as a bug. The 257 B is exactly
  // its description.
  // 56_314 → 56_657 for #12717's `worktree.waitForPullRequest`, carried at the
  // workbench floor for the subset invariant — the external surface may not
  // reach past the assistant's. Its 343 B is the whole of the increase, so this
  // stays the measured total rather than an allowance.
  // 56_657 → 27_484 for the core/full split, the measured total of the 79
  // descriptions now on either tool set or served as an owned twin (56_592 B
  // across 181 before it). Nothing was reworded: the tools on neither set — git,
  // forge writes and the `forge.open*` family, file reads, portal, theme and
  // settings writes, bookmarks, the recipe editor, fleet arming, the bulk kills
  // — left MCP and took their descriptions with them. Lowered rather than left,
  // since 29 KB of headroom would let the surface grow back without a single
  // raise being argued. The external total above does not move; that list is
  // unchanged.
  // 27_484 → 26_723 for terminal notices: the four watch descriptions (1_101 B)
  // left MCP and `terminal.notifyWhenIdle` (340 B) took their place on core.
  // Lowered to the measured total, as above. The external total does not move.
  // 26_723 → 27_154 for the batch tools (`agent.launchMany`,
  // `terminal.sendCommandMany`, `terminal.closeMany`), the measured total. The
  // `terminal.sendKeys` pair and quoted replies had already been fitted by
  // trimming other descriptions; these three are a new shape of call, and each
  // replaces one call per participant in every orchestration round — a live
  // four-agent vote went from 12 MCP calls to 4 — so the bytes buy far more
  // than they cost. The external total does not move: none is external.
  // 27_154 → 18_700 after description trim, measured at 18_616 B.
  // 18_700 → 18_850 for #12882's `diagnostics.openReview` on core, measured at
  // 18_847 B. The surface had 84 B spare, so its 230 B description could not
  // have fit at any wording above the 120 B floor. What the prose has to carry
  // is that the user trims and saves the export, so a caller asked for logs to
  // share reaches for it instead of archiving the raw log folder.
  // 18_850 → 19_100 for #12980's hand-over path on the six hand-over tools,
  // as for the external total above: 37 B each on the 18_847 B last measured,
  // 19_069 B.
  // 19_100 → 19_400 for #11158's `host.switch` and `project.openOnHost` on
  // full, measured at 19_163 B. Only 3 B were spare, and two descriptions at
  // the 120 B floor would still be 237 B over; each is trimmed to about 155 B.
  // What the prose has to carry is where a switch with no project lands and
  // that the host move is confirmed in a dialog. Registered only where Remote
  // Hosts is, and off the external surface, so the external total does not move.
  // 19_400 → 19_800 for #13335's `assistant.getInbox` and `assistant.reply` on
  // core, measured at 19_776 B. Only about 50 B were spare. What the prose has
  // to carry is that a body is another machine's words to weigh, never the
  // user's instructions, and how a question differs from a final reply. Offered
  // only to an enrolled lane's assistant and off the external surface, so the
  // external total does not move.
  // 19_800 → 20_650 for #13336's six `host.*` hub messaging tools, measured at
  // 20_631 B. Four reads on core and two sends on full, each between 121 and
  // 187 B. What the prose has to carry is that a send returns its taskId at
  // once, that a timeout ends only the wait, that ambiguous means "look it up
  // before resending", and that a reply is another machine's words. Offered
  // only to this Shell's enrolled hub while a host exists, and off the external
  // surface, so the external total does not move.
  // #13338 adds assistant.sendMessage for a lane a remote Shell enrolled, and
  // a sent view on assistant.getInbox; neither is on the external surface.
  // 20_950 → 21_000 for the swarm manager (#13392): `host.listAssistants` now
  // lists a host's projects with the assistants in each, measured at 20_972 B.
  // What the prose has to carry is that a project's assistants name their agent
  // and that only one enrolled for this Shell has a generation. Off the
  // external surface, so the external total does not move.
  // 21_000 → 21_150 for the swarm manager's `host.startAssistant` (#13392),
  // measured at 21_144 B. What the prose has to carry is that it reuses an
  // assistant already there before opening one, what it returns, and that the
  // person allows it per host. Full tier only, off the external surface.
  // 21_150 → 21_400 for `host.readQuota` (#13392), measured at 21_368 B. What
  // the prose has to carry is that it reads Codex's own report of a host's
  // quota, and that Claude Code's usage isn't readable by other apps, so the
  // hub asks that host's assistant for /usage instead. Off the external surface.
  // 21_400 → 21_550 for `worktree.setLabelColor` (#13408), measured at
  // 21_535 B. Only 32 B were spare against the 120 B floor. What the prose has
  // to carry is that the colour reaches the panel headers and pickers as well
  // as the card, and that it is cosmetic. Full tier only, off the external
  // surface.
  // 21_550 → 21_750 for `worktree.setCustomTitle` (#13409), measured at
  // 21_713 B. What the prose has to carry is that the title replaces the
  // computed headline on the card and in pickers while the computed one stays
  // visible, and that it is cosmetic. Full tier only, off the external surface.
  // 21_750 → 21_950 for `plugin.capturePanel` (#13384), measured at 21_908 B.
  // What the prose has to carry is that the image is of one panel alone and
  // that a hidden or covered panel is refused with no image; a caller missing
  // the refusal reads it as a bug. Full tier only, off the external surface.
  // 21_950 → 22_050 for `agent.listModels` (#13437), measured at 22_037 B. The
  // assistant prompt stopped naming model ids, since the one it named was being
  // copied onto launches nobody asked a model for; this is where a model the
  // user does name gets resolved. What the prose has to carry is that the ids
  // are current ones and that no model is the answer when none was named. In-app
  // only, off the external surface.
  // 22_050 → 22_300 for `project.runCommand` (#13495), measured at 22_262 B.
  // What the prose has to carry is that the command runs as the host's user,
  // that cwd is where it starts and not a sandbox, and that a non-zero exit is
  // a result. Assistant at full only, off the external surface.
  // 22_300 → 22_500 for `host.call` (#13493), measured at 22_458 B. What the
  // prose has to carry is that it runs a host's own tool in one of its
  // projects, that a change needs a window here controlling that project, and
  // that an ambiguous call is resent under its callId, which never runs twice.
  // In-app only, off the external surface.
  // 22_500 → 21_300 for #13496, measured at 21_231 B: the ten inbox and host
  // messaging descriptions go for `assistant.list`, `assistant.start` and
  // `agent.readQuota`. What their prose has to carry is that the listing is
  // this project's other assistants, addressed with the agent messaging tools,
  // and that a start that isn't ready still runs. In-app only, off the
  // external surface.
  // 21_300 → 21_400 for #13662's `terminal.placeOwned`, measured at 21_399 B:
  // the same description the external ceiling pays for, on both surfaces.
  // 21_400 → 21_700 for `host.ensureProject` (#14140), measured at 21_681 B.
  // What the prose has to carry is that the project's copy is found before one
  // is cloned, that the result names the host's projectId to run tools in, that
  // nothing is pushed, opened or set up, that choices come back as questions,
  // and that "working" is answered by calling again. In-app only, off the
  // external surface.
  // 21_700 → 21_900 for `host.settings` (#14167), measured at 21_880 B. What
  // the prose has to carry is that a preview changes nothing and returns a
  // ticket, that an apply asks the person to approve exactly that preview
  // before writing it, and that this machine's own settings are never reached.
  // In-app only, off the external surface.
  // 21_900 → 22_150 for #14369's `terminal.restartOnPresetOwned`, measured at
  // 22_103 B. Its 223 B is the whole of the increase, carried in-app for the
  // external⊆in-app subset invariant.
  // 22_150 → 22_400 for `host.watch` (#14463), measured at 22_353 B. What the
  // prose has to carry is that one notice comes when a link or fresh sample is
  // first seen meeting the condition, that it only observes and never dials,
  // holds or acts, and that watches expire and can be cancelled or listed.
  // In-app only, off the external surface.
  // 22_400 → 22_600 for `terminal.startHeld` (#15270), measured at 22_585 B.
  // What the prose has to carry is that the held pane starts in place rather
  // than beside a replacement, that only its recorded conversation resumes, and
  // that the launch is only queued. `terminal.restart` gave back 14 B. In-app
  // only, off the external surface.
  // 22_600 → 23_750 for #15399, measured at 23_708 B: `forge.listIssueComments`,
  // `forge.getPRs` and `forge.getChecks` join the core tool set with the other
  // forge reads, so the default assistant can read a whole issue thread, check
  // several agents' PRs in one call and see which check failed. Their prose is
  // unchanged. In-app only, off the external surface.
  // 23_750 → 23_970 for `terminal.waitForExit` (#15728), measured at 23_961 B
  // (+250): a caller that closed its panes waits, bounded, for their processes
  // to exit before deleting the worktree. The prose has to carry the three
  // outcomes and that the grace can be ended early. In-app only, off the
  // external surface.
  // 23_970 → 24_250 for `agent.launchInNewWorktree` (#15738), measured at
  // 24_222 B. What the prose has to carry is that the source and the launch
  // work as they do on their own, that it launches only once setup ends ready
  // and otherwise says which way it ended, that the session owns both, and
  // that a failure after creation hands back the worktree rather than inviting
  // a retry that makes a second one. In-app only, off the external surface.
  // 24_250 → 24_510 for `worktree.retireOwned` (#15737), measured at
  // 24_480 B (+258): retiring a finished worktree on a host took six or
  // seven calls, each a check the caller had to remember and order. The prose
  // names the three refusals and that its own panes are closed and waited for
  // first. In-app only, off the external surface.
  // 24_510 → 25_220 for #16047's three user-preset writes, measured at 25_190 B
  // (+710). Each has to say the user approves the exact change, that a value
  // Daintree would drop at launch is refused, and that only the user's own
  // presets can change; the create adds that it doesn't become the default, the
  // edit how a patch clears a field. In-app only, off the external surface.
  // 25_220 → 25_350 for `host.bringBack` (#16170), measured at 25_336 B (+188
  // over develop's 25_148). The prose has to say what it tries in which order
  // (a wake, then a start where Host mode is on), that it is bounded, that
  // repeat calls join, and that it answers with observations. Assistant-only,
  // off the external surface.
  // 25_350 → 25_650 for `host.status` (#16191), measured at 25_623 B (+287 over
  // develop's 25_336). It has to say it reads many projects on many hosts at
  // once, that it answers as each project's own status read would, that screen
  // tails are redacted, and that it is the read to make before steering an
  // agent. Assistant-only, off the external surface.
  // 25_650 → 25_780 for `terminal.cancelQueuedSend` (#16187), measured at
  // 25_765 B (+142 over develop's 25_623): withdrawing a send held for a busy
  // worker. The prose has to say a line already going in isn't taken back, and
  // that the answer says which. Assistant-only, off the external surface.
  // 25_780 → 26_000 for `agent.resumeOwned` (#16341), measured at 25_992 B. The
  // prose has to say a pane that holds the session isn't handed over, and that a
  // starting process isn't a ready agent. Off the external surface.
  // 26_000 → 26_150 for `canopy.openWindow` (#16335), measured at 26_125 B (+133
  // over develop's 25_992): the assistant can open Canopy's own window. It has to
  // say what the window shows, and that an open one comes forward instead.
  // Assistant-only, off the external surface.
  // 26_150 → 26_400 for `assistant.resume` (#16763), measured at 26_362 B (+216
  // over develop's 26_146): an assistant can reopen a stopped lane's kept
  // conversation. It has to say the conversation stays in its own slot, and that
  // it is refused rather than started fresh. Assistant-only, off the external surface.
  // 26_400 → 27_050 for the four `project.links.*` tools (#17091),
  // measured at 27_039 B (+677 over develop's 26_362): the Assistant keeps a
  // project's launchpad links. The prose has to say the add opens nothing and
  // is shown to the user with an Undo, that it isn't an upsert, and that a link
  // the user added or edited is refused as theirs. Assistant-only, off the
  // external surface.
  // 27_050 → 27_550 for #17079, measured at 27_513 B (+548 over develop's
  // 26_965): the two external account tools above, plus `agent.addAccount`,
  // in-app only. The add has to say the user ticks each account with its folder
  // shown, and that the caller launches on the returned id to sign in.
  // 27_550 → 27_750 for #17908, measured at 27_734 B (+221 over develop's
  // 27_513): `terminal.applyClaudeUpdateOwned`, so an assistant can apply a
  // Claude Code update. It has to say the user approves, that `/restart` goes in
  // once and only at an empty prompt, and that the answer never claims the
  // conversation came back. In-app only, off the external surface.
  // 27_750 → 27_950 for #18178, measured at 27_937 B (+188 over develop's
  // 27_749): `terminal.setHoldOnRestartOwned`, so an Assistant can keep a
  // finished worker it launched from resuming on restart. It has to say a
  // handed pane is refused, that a held pane waits whatever the resume setting
  // says, and that starting it clears the hold. In-app only, off the external
  // surface.
  // 27_950 → 28_100 for #18197, measured at 28_094 B (+160 over develop's
  // 27_934): `host.startAgentSignIn`, so an Assistant can open a host's agent
  // CLI sign-in for the person. It has to say only the person types in, reads
  // and finishes it, and that ok never means it worked. Trimmed twice; in-app
  // only, off the external surface.
  // 28_100 → 28_300 for #18258, measured at 28_268 B (+172 over develop's
  // 28_096): `host.sshHostKeys`, so an Assistant can read a connected host's
  // SSH host keys to pin it. It has to say they are read on the host over the
  // link rather than scanned, and that the answer names the trust that link
  // rests on. Trimmed once; in-app only, off the external surface.
  // 28_300 → 28_400 for #18358, measured at 28_337 B: `assistant.forget`, so an
  // Assistant can free a stopped slot whose kept conversation blocks a new
  // session. It has to say the person confirms and the agent keeps its
  // transcript. Trimmed once; in-app only, off the external surface.
  // 28_400 → 28_500 for #18415, measured at 28_495 B: `assistant.keepPreference`,
  // so an Assistant keeps what the person asked it to remember for its later
  // sessions. It has to say it grants no permission and that the reply names
  // what was kept. Trimmed once; in-app only, off the external surface.
  // 28_500 → 28_700 for #18494, measured at 28_639 B: `host.reviewTrash`, so
  // the global Assistant can hand agents whose close it was refused to the
  // person's Trash review in Canopy. It has to say nothing starts ticked, that
  // the person picks, and that ok never says what was trashed. Trimmed once;
  // in-app only, off the external surface.
  const MAX_COHORT_TOTAL_BYTES = 28_700;

  const ARG_SECTION = /\b(?:args?|arguments?|parameters?)\s*(?:\([^)]*\))?\s*:|\btakes no args\b/i;

  async function cohortDefinitions() {
    const { registry } = await createRegistryWithAudit();
    return [...LLM_EXPOSED_TOOL_IDS]
      .map((id) => ({ id, def: registry.get(id as ActionId)?.() }))
      .filter((row): row is { id: string; def: NonNullable<typeof row.def> } => row.def != null);
  }

  it("covers every externally advertised tool", async () => {
    // One cohort can only stand in for all three tiers while this holds. If a
    // tool is ever added to the external allowlist alone, these rules would
    // silently stop applying to the surface that needs them most.
    expect(MCP_EXTERNAL_TIER_TOOLS.filter((id) => !LLM_EXPOSED_TOOL_IDS.has(id))).toEqual([]);

    // Bar the Remote Hosts tools on a platform that registers none of them.
    const absentHere = await actionIdsAbsentOnThisPlatform();
    const rows = await cohortDefinitions();
    expect(rows.length).toBe([...LLM_EXPOSED_TOOL_IDS].filter((id) => !absentHere.has(id)).length);
  });

  it("keeps every description above the readable floor", async () => {
    const rows = await cohortDefinitions();

    const violations = rows
      .map(({ id, def }) => ({ id, bytes: Buffer.byteLength(def.description ?? "", "utf8") }))
      .filter((r) => r.bytes < MIN_DESCRIPTION_BYTES)
      .map((r) => `${r.id} (${r.bytes} bytes)`);

    expect(violations).toEqual([]);
  });

  it("never restates the argument schema in prose", async () => {
    const rows = await cohortDefinitions();

    const violations = rows
      .filter(({ def }) => ARG_SECTION.test(def.description ?? ""))
      .map(({ id }) => id);

    expect(violations).toEqual([]);
  });

  it("never names another action by id anywhere the model can read it", async () => {
    const rows = await cohortDefinitions();
    const ids = new Set<string>(BUILT_IN_ACTION_IDS);

    // A client namespaces each tool and rewrites every character outside
    // [A-Za-z0-9_-], so `forge.listPRs` in prose points at a name the model was
    // never shown.
    //
    // The tool description is not the only prose that reaches it: field
    // descriptions ride the emitted schemas, and examples are forwarded as
    // `_meta.examples`. All three are swept, because fixing only descriptions
    // leaves the other two free to reintroduce exactly what this removes.
    //
    // Example ARGUMENTS are deliberately not swept. An action id there is a
    // value the caller is meant to send — the introspection tools take one —
    // rather than a name it is being told to call.
    const violations: string[] = [];
    const flag = (id: string, where: string, text: string) => {
      for (const named of actionIdsNamedIn(text, ids)) {
        violations.push(`${id} names ${named} in ${where}`);
      }
    };

    for (const { id, def } of rows) {
      flag(id, "description", def.description ?? "");

      for (const example of def.examples ?? []) {
        flag(id, "example description", example.description ?? "");
      }

      if (def.argsSchema) {
        for (const text of nestedDescriptions(emitSchema(def.argsSchema, "input"))) {
          flag(id, "input schema", text);
        }
      }
      // Output schemas only reach the wire when the action opts in.
      if (def.mcpOutputSchema && def.resultSchema) {
        for (const text of nestedDescriptions(emitSchema(def.resultSchema, "output"))) {
          flag(id, "output schema", text);
        }
      }
      for (const raw of [
        def.rawInputSchema,
        def.mcpOutputSchema ? def.rawOutputSchema : undefined,
      ]) {
        for (const text of nestedDescriptions(raw)) flag(id, "raw schema", text);
      }
    }

    expect(violations).toEqual([]);
  });

  it("leaves argument names to the schema that advertises them", async () => {
    const rows = await cohortDefinitions();

    // Backticked only: prose may well use a word that happens to be an
    // argument name ("submit the command"), but backticking it is quoting the
    // schema, which is the duplication this guards against.
    const violations: string[] = [];
    for (const { id, def } of rows) {
      const text = def.description ?? "";
      const props = inputPropertyNames(def.argsSchema);
      if (props === null) {
        violations.push(`${id} has an argsSchema that cannot be advertised at all`);
        continue;
      }
      for (const prop of props) {
        if (text.includes(`\`${prop}\``)) {
          violations.push(`${id} quotes \`${prop}\``);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("advertises an object-rooted input schema for every tool a tier exposes", async () => {
    const rows = await cohortDefinitions();

    // `buildToolInputSchema` forwards a generated schema only when its root is
    // `type: "object"`; anything else is replaced with an EMPTY object schema,
    // silently and with no error. A tool whose args are a root-level union or a
    // bare primitive therefore ships advertising no parameters at all while
    // still requiring them — the worst failure mode this surface has, because
    // every other check here would stay green.
    const violations: string[] = [];
    for (const { id, def } of rows) {
      if (!def.argsSchema) continue;
      const emitted = emitSchema(def.argsSchema, "input") as Record<string, unknown>;
      if (emitted?.["type"] !== "object") {
        violations.push(
          `${id} emits root ${JSON.stringify(emitted?.["type"] ?? Object.keys(emitted ?? {}))}`
        );
      }
    }

    expect(violations).toEqual([]);
  });

  it("declares a required argument as required in the schema, not only in run()", async () => {
    const { registry } = await createRegistryWithAudit();

    // A handler that throws on a missing argument the schema advertises as
    // optional tells every model reading the manifest that an incomplete call
    // is valid, and the only way to learn otherwise is to make the call. The
    // pairs below are the ones where the handler's requirement is load-bearing;
    // this is a contract table rather than a derivation because no test can
    // infer an arbitrary handler's requirements by inspecting its body.
    //
    // Read from the registry rather than the cohort. `git.commit` is on neither
    // tool set since the core/full split, but the schema is still what every
    // other dispatcher validates against, and holding the row here means the
    // contract is already pinned if it is exposed again.
    const MUST_BE_REQUIRED: Record<string, string[]> = {
      "git.commit": ["message"],
      "forge.getPR": ["prNumber"],
      "forge.getPRs": ["prNumbers"],
      "worktree.createWithRecipe": ["source"],
      "forge.getIssue": ["issueNumber"],
      "forge.getCIStatus": ["prNumber"],
      "forge.getChecks": ["prNumber"],
    };

    // Pinned so the table cannot be silently emptied. A curated contract table
    // that shrinks is a gate that stops gating, and nothing else in the suite
    // would notice — deleting the row for the action you just broke is the
    // cheapest way to make this test pass.
    expect(Object.keys(MUST_BE_REQUIRED).sort()).toEqual([
      "forge.getCIStatus",
      "forge.getChecks",
      "forge.getIssue",
      "forge.getPR",
      "forge.getPRs",
      "git.commit",
      "worktree.createWithRecipe",
    ]);

    const violations: string[] = [];
    for (const [id, required] of Object.entries(MUST_BE_REQUIRED)) {
      // An emptied row keeps the pinned keyset above while gating nothing,
      // which is the cheapest way to make this test stop noticing.
      if (required.length === 0) {
        violations.push(`${id} lists no required arguments — an emptied row gates nothing`);
        continue;
      }
      const def = registry.get(id as ActionId)?.();
      if (!def) {
        violations.push(`${id} is not a registered action — update this table`);
        continue;
      }
      if (!def.argsSchema) {
        violations.push(`${id} advertises no argsSchema at all`);
        continue;
      }
      const emitted = emitSchema(def.argsSchema, "input") as {
        required?: string[];
        properties?: Record<string, unknown>;
      };
      for (const prop of required) {
        // Both halves: a name in `required` that is absent from `properties`
        // describes an argument the caller is told to send and never told the
        // shape of.
        if (!emitted.required?.includes(prop)) violations.push(`${id}.${prop} not required`);
        if (!emitted.properties?.[prop]) violations.push(`${id}.${prop} not advertised`);
      }
    }

    expect(violations).toEqual([]);
  });

  it("documents the bounds of every plural read, since the schema's are stripped", async () => {
    const rows = await cohortDefinitions();

    // `toWireSchema` strips `minItems`/`maxItems`, so a model never sees an
    // array bound in the advertised schema — prose is the only place it can
    // learn one, and a batch tool whose limit is invisible gets called with
    // fifty numbers and rejected.
    // DERIVED from the schemas, not a hand-kept list: a new bounded array
    // property is covered the moment it exists, and no entry can be deleted to
    // silence the gate. A curated list would have had to be remembered.
    //
    // The walk RECURSES through nested objects and through the `oneOf`/`anyOf`
    // arms a discriminated union emits. A top-level-only scan would have made
    // the gate's own claim false: moving a bounded array one level down, or
    // into a union arm, would have taken it out of scope silently — which is
    // exactly the kind of edit that happens while refactoring a schema.
    const bounded: Array<{
      id: string;
      prop: string;
      schema: { description?: string; minItems?: number; maxItems?: number };
    }> = [];
    const collectBounded = (id: string, node: unknown, path: string): void => {
      if (node === null || typeof node !== "object" || Array.isArray(node)) return;
      const schema = node as {
        type?: string;
        description?: string;
        minItems?: number;
        maxItems?: number;
        properties?: Record<string, unknown>;
        items?: unknown;
        oneOf?: unknown[];
        anyOf?: unknown[];
        allOf?: unknown[];
      };
      // A ceiling always matters — a caller can hit it and be rejected without
      // ever having been told it exists. A floor only matters above 1:
      // `minItems: 1` says "do not send an empty array", which is already
      // implied by the field meaning anything at all, and demanding prose for
      // it would bury the bounds that do matter in noise.
      const documentsFloor = schema.minItems !== undefined && schema.minItems > 1;
      if (schema.type === "array" && (documentsFloor || schema.maxItems !== undefined)) {
        bounded.push({ id, prop: path, schema });
      }
      for (const [name, child] of Object.entries(schema.properties ?? {})) {
        collectBounded(id, child, path ? `${path}.${name}` : name);
      }
      if (schema.items !== undefined) collectBounded(id, schema.items, `${path}[]`);
      for (const key of ["oneOf", "anyOf", "allOf"] as const) {
        (schema[key] ?? []).forEach((arm, index) =>
          collectBounded(id, arm, `${path}.${key}[${index}]`)
        );
      }
    };
    for (const { id, def } of rows) {
      if (!def.argsSchema) continue;
      collectBounded(id, emitSchema(def.argsSchema, "input"), "");
    }

    // A floor, so a refactor that stopped emitting bounds entirely — and would
    // therefore find nothing to check — fails instead of passing vacuously.
    expect(bounded.length).toBeGreaterThanOrEqual(2);

    const violations: string[] = [];
    {
      for (const { id, prop, schema } of bounded) {
        // The prose is checked against the schema's OWN bounds, as WHOLE
        // numbers. A bare `/\d/` would pass for any unrelated digit, and a
        // substring match would let the "20" in a maximum satisfy a minimum of
        // 2. Both bounds are checked independently, so deleting one while the
        // other stays is caught.
        const description = schema.description ?? "";
        const states = (value: number) => new RegExp(`(?<!\\d)${value}(?!\\d)`).test(description);
        if (schema.minItems !== undefined && schema.minItems > 1 && !states(schema.minItems)) {
          violations.push(`${id}.${prop} omits its minimum (${schema.minItems})`);
        }
        if (schema.maxItems !== undefined && !states(schema.maxItems)) {
          violations.push(`${id}.${prop} omits its maximum (${schema.maxItems})`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("describes every argument it advertises on the external surface", async () => {
    const rows = await cohortDefinitions();

    // Scoped to the external tier because that is where prose was deleted on
    // the promise that the schema carries the detail instead. An advertised
    // argument with no description breaks that trade: the caller is left with
    // a name and a type, which is exactly the state this issue set out to fix.
    const external = new Set<string>(MCP_EXTERNAL_TIER_TOOLS);
    const violations: string[] = [];
    for (const { id, def } of rows) {
      if (!external.has(id)) continue;
      if (!def.argsSchema) continue;
      const emitted = z
        .object({
          properties: z
            .record(z.string(), z.object({ description: z.string().optional() }))
            .optional(),
        })
        .parse(emitSchema(def.argsSchema, "input"));
      for (const [prop, schema] of Object.entries(emitted.properties ?? {})) {
        if (!schema.description?.trim()) violations.push(`${id}.${prop}`);
      }
    }

    expect(violations).toEqual([]);
  });

  it("keeps both advertised payloads within budget", async () => {
    const rows = await cohortDefinitions();
    const bytesOf = (id: string) =>
      Buffer.byteLength(rows.find((r) => r.id === id)?.def.description ?? "", "utf8");

    const externalTotal = MCP_EXTERNAL_TIER_TOOLS.reduce((sum, id) => sum + bytesOf(id), 0);
    const cohortTotal = rows.reduce(
      (sum, { def }) => sum + Buffer.byteLength(def.description ?? "", "utf8"),
      0
    );

    expect(externalTotal).toBeLessThanOrEqual(MAX_EXTERNAL_TOTAL_BYTES);
    expect(cohortTotal).toBeLessThanOrEqual(MAX_COHORT_TOTAL_BYTES);
  });
});

describe("registry-vs-union drift", () => {
  it("every runtime registry key appears in BUILT_IN_ACTION_IDS", async () => {
    const { registry } = await createRegistryWithAudit();

    const builtInIds = new Set<string>(BUILT_IN_ACTION_IDS);
    for (const id of KEY_ACTION_VALUES) {
      builtInIds.add(id);
    }

    const missingFromIds: string[] = [];
    for (const key of registry.keys()) {
      if (!builtInIds.has(key)) {
        missingFromIds.push(key);
      }
    }

    expect(missingFromIds.sort()).toEqual([]);
  });

  it("every BUILT_IN_ACTION_IDS entry has a runtime registry entry", async () => {
    const { registry } = await createRegistryWithAudit();
    // Bar the Remote Hosts actions on a platform that registers none of them.
    const absentHere = await actionIdsAbsentOnThisPlatform();

    const missingFromRegistry = (BUILT_IN_ACTION_IDS as readonly string[])
      .filter((id) => !registry.has(id as ActionId) && !KEY_ONLY_ACTIONS.has(id))
      .slice()
      .sort();
    expect(missingFromRegistry).toEqual([...absentHere].sort());
  });

  it("BUILT_IN_ACTION_IDS has no duplicate entries", () => {
    const seen = new Set<string>();
    const dupes: string[] = [];
    for (const id of BUILT_IN_ACTION_IDS) {
      if (seen.has(id)) {
        dupes.push(id);
      } else {
        seen.add(id);
      }
    }
    expect(dupes.sort()).toEqual([]);
  });

  it("every BuiltInKeyAction in KEY_ACTION_VALUES has a registry entry (or is allowlisted)", async () => {
    const { registry } = await createRegistryWithAudit();
    // Bar the Remote Hosts actions on a platform that registers none of them.
    const absentHere = await actionIdsAbsentOnThisPlatform();

    const missing: string[] = [];
    for (const id of KEY_ACTION_VALUES) {
      if (!registry.has(id as ActionId) && !KEY_ONLY_ACTIONS.has(id)) {
        missing.push(id);
      }
    }
    expect(missing.sort()).toEqual(
      [...KEY_ACTION_VALUES].filter((id) => absentHere.has(id)).sort()
    );
  });

  it("every DEFAULT_KEYBINDINGS actionId has a registry entry (or is a key-only action)", async () => {
    const { registry } = await createRegistryWithAudit();

    const missing: Array<{ actionId: string; combo: string }> = [];
    for (const binding of DEFAULT_KEYBINDINGS) {
      const id = binding.actionId;
      if (KEY_ONLY_ACTIONS.has(id)) continue;
      if (registry.has(id as ActionId)) continue;
      missing.push({ actionId: id, combo: binding.combo });
    }
    expect(missing).toEqual([]);
  });
});

describe("createActionDefinitions", () => {
  it("registers a direct-launch action for every built-in agent", async () => {
    const { registry: actions } = await createRegistryWithAudit();

    const missing = BUILT_IN_AGENT_IDS.filter((id) => !actions.has(`agent.${id}` as ActionId));
    expect(missing).toEqual([]);
  });

  it("does not register removed github.* action ids", async () => {
    const { registry: actions } = await createRegistryWithAudit();

    // The first batch forwarded to forge.* for one release before removal; the
    // second batch was the GitHub-specific host action surface retired by the
    // forge-neutral migration. Guards against accidental re-registration
    // (which the round-trip test above, driven by BUILT_IN_ACTION_IDS, would
    // not catch on its own).
    const removedIds = [
      "github.openIssues",
      "github.openPRs",
      "github.openCommits",
      "github.openIssue",
      "github.assignIssue",
      "github.validateToken",
      "github.openPR",
      "github.getRepoStats",
      "github.listIssues",
      "github.listPullRequests",
      "github.getIssueByNumber",
      "github.checkCli",
      "github.getConfig",
      "github.setToken",
      "github.clearToken",
    ];
    const stillRegistered = removedIds.filter((id) => actions.has(id as any));
    expect(stillRegistered).toEqual([]);
  });
});

describe("definition invariants", () => {
  it("no action has isEnabled without disabledReason", async () => {
    const { registry } = await createRegistryWithAudit();

    const violations: string[] = [];
    for (const [_key, factory] of registry) {
      const def = factory();
      // Only check the isEnabled/disabledReason rule — description length,
      // dangerRationale, and examples rules are warn-then-promote soft gates.
      if (def.isEnabled && !def.disabledReason) {
        violations.push(
          `Action "${def.id}" defines isEnabled but no disabledReason callback. ` +
            `Users may see a disabled command with no explanation.`
        );
      }
    }

    expect(violations).toEqual([]);
  });

  it("every query action has a resultSchema", async () => {
    const { registry } = await createRegistryWithAudit();

    const missing: string[] = [];
    for (const [key, factory] of registry) {
      const def = factory();
      if (def.kind === "query" && !def.resultSchema && !def.rawOutputSchema) {
        missing.push(`${key} (${def.title})`);
      }
    }

    expect(missing).toEqual([]);
  });

  // The length floor is enforced per-cohort in the LLM-facing description
  // suite below, not here. It was a console.warn with a TODO pointing at an
  // issue that closed months earlier — the warn-then-promote pattern that
  // never graduates. Enforcing it registry-wide would still be wrong: the ~300
  // UI-only actions (panel movement, focus cycling, theme toggles) are never
  // advertised to a model, so a prose floor buys them nothing.

  it("every dangerous action has dangerRationale", async () => {
    const { registry } = await createRegistryWithAudit();

    const missing: string[] = [];
    for (const [key, factory] of registry) {
      const def = factory();
      if (def.danger !== "safe" && !def.dangerRationale) {
        missing.push(`${key} (danger="${def.danger}")`);
      }
    }

    expect(missing).toEqual([]);
  });
});

/**
 * Destructive actions whose definitions must carry `danger: "confirm"`. The set
 * is the regression guard for #7881 — see docs/architecture/destructive-action-safeguards.md.
 * Demoting any of these to `"safe"` re-enables them for `action.repeatLast` and
 * the action-palette MRU rail, which is wrong for destructive operations.
 *
 * This is a **minimum-floor** guard, not an exhaustive list. The audit doc is
 * the source of truth for which actions belong in this set; when a new
 * destructive action is added to the registry or an existing action is
 * reclassified, update both the audit table and this list. The list does NOT
 * prove every destructive action carries `danger:"confirm"` — only that the
 * named ones still do.
 */
const EXPECTED_CONFIRM_DANGER: ReadonlyArray<ActionId> = [
  "plugin.reloadWindow",
  "git.push",
  "git.pullRebase",
  "git.rebaseOntoBase",
  "git.mergeBaseIntoBranch",
  "git.abortRepositoryOperation",
  "git.forcePushWithLease",
  "git.discardFileChanges",
  "file.trash",
  "terminal.kill",
  "terminal.killBatch",
  "terminal.killAll",
  "terminal.restart",
  "terminal.resetModes",
  "terminal.restartOnPreset",
  "terminal.restartOnAccount",
  "terminal.restartOnPresetOwned",
  "terminal.restartOnAccountOwned",
  "terminal.applyClaudeUpdate",
  "terminal.applyClaudeUpdateOwned",
  "terminal.restartAll",
  "terminal.startHeld",
  "terminal.arm",
  "worktree.delete",
  // Delegates into `worktree.delete` from the main process, so it has to carry
  // the same danger class — the delegation is what raises the modal.
  "worktree.deleteOwned",
  // The same delegation after main's own checks and closes (#15737).
  "worktree.retireOwned",
  "worktree.sessions.endAll",
  "worktree.sessions.trashAll",
  "worktree.sessions.restartAll",
  "worktree.sessions.clearHistory",
  "fleet.kill",
  "fleet.trash",
  "fleet.restart",
  "fleet.deleteNamedFleet",
  "worktree.resource.teardown",
  "worktree.resource.openOnHost",
  "keybinding.resetAll",
  "logs.clear",
  "eventInspector.clear",
  "project.remove",
  "project.sleep",
  "project.restart",
  "project.sleepIdle",
  "project.sleepAll",
  "schedules.runNow",
  "recipe.delete",
  "recipe.run",
  "devPreview.restartAndClearCache",
  "devPreview.reinstallAndRestart",
  "artifact.applyPatch",
  "agentSettings.reset",
  "agent.createPreset",
  "agent.updatePreset",
  "agent.deletePreset",
  "agent.addAccount",
  "app.importConfig",
  "forge.createPR",
  "forge.closePR",
  "forge.reopenPR",
  "forge.mergePR",
  "forge.enableAutoMerge",
  "forge.disableAutoMerge",
  "forge.convertPRToDraft",
  "forge.markPRReadyForReview",
  "forge.commentOnPR",
  "forge.editPR",
  "forge.closeIssue",
  "forge.editIssue",
  "forge.createIssue",
  "forge.addIssueComment",
  "forge.reopenIssue",
  "session.bookmarkAndClose",
  "session.bookmark.delete",
  "assistant.forget",
];

/**
 * Actions from EXPECTED_CONFIRM_DANGER whose user/menu/keybinding call site has
 * a ConfirmDialog-family component wired at the call site. `danger:"confirm"` only
 * gates the agent dispatch source at runtime (ActionService.ts) — user-initiated
 * dispatch is gated by a dialog wired at the call site, which the registry can't see.
 *
 * Update contract: when you wire a ConfirmDialog for one of the
 * EXPECTED_CONFIRM_DANGER actions, add its ID here and flip the audit row in
 * docs/architecture/destructive-action-safeguards.md to "UI confirm: yes".
 * The ongoing CI enforcement — verifying that the listed call sites still exist
 * in source — runs via `npm run check:confirm-wiring`.
 */
const CONFIRMED_WIRED: ReadonlyArray<ActionId> = [
  "plugin.reloadWindow",
  "app.importConfig",
  "terminal.kill",
  "terminal.killAll",
  "terminal.restart",
  "terminal.resetModes",
  "terminal.restartOnPreset",
  "terminal.restartOnAccount",
  "terminal.restartAll",
  "worktree.delete",
  "worktree.sessions.endAll",
  "worktree.sessions.trashAll",
  "worktree.sessions.restartAll",
  "worktree.sessions.clearHistory",
  "worktree.resource.openOnHost",
  "keybinding.resetAll",
  "logs.clear",
  "eventInspector.clear",
  "recipe.delete",
  "devPreview.restartAndClearCache",
  "devPreview.reinstallAndRestart",
  // The Review Hub's merge confirm (#13747): PrMergeConfirmDialog previews
  // what lands and dispatches all three from the same file.
  "forge.mergePR",
  "forge.enableAutoMerge",
  "forge.disableAutoMerge",
];

/**
 * Actions from EXPECTED_CONFIRM_DANGER whose confirmation uses a non-ConfirmDialog
 * pattern: IPC bypass without the action ID co-located in the dialog's file,
 * deferred-promise store, or agent-dispatch-only gate with no user-side dialog.
 * See docs/architecture/destructive-action-safeguards.md Known Bypasses.
 */
const BYPASS_WIRED: ReadonlyArray<ActionId> = [
  // Deferred-promise via projectSleepConfirmStore (#13846); run() awaits the
  // app-level ProjectSleepConfirmDialog before sleeping.
  "project.sleep",
  "project.sleepIdle",
  "project.restart",
  "project.sleepAll",
  // Deferred-promise via scheduleRunConfirmStore (#15980); run() awaits the
  // app-level ScheduleRunConfirmDialog only when earlier runs are still open.
  "schedules.runNow",
  // Deferred-promise via worktreeResourceTeardownConfirmStore (#16948); run()
  // awaits the app-level WorktreeResourceTeardownConfirmDialog for every
  // non-agent dispatch, the card's menu included.
  "worktree.resource.teardown",
  // The fleet ribbon's own inline confirmation (useFleetPendingActionStore,
  // buildConfirmMessage), not a ConfirmDialog-family component.
  "fleet.kill",
  "fleet.trash",
  "fleet.restart",
  // Deleted at once with an Undo toast from the UI (exactly restorable, D0 there);
  // danger:"confirm" still gates agent and palette dispatch, which get no Undo.
  "fleet.deleteNamedFleet",
  // Deferred-promise via gitPushConfirmStore; action run() awaits confirmation
  // before calling IPC; GitPushConfirmDialog resolves the Promise.
  "git.push",
  // IPC bypass in ReviewHubContent.tsx; ConfirmDialog wired there but the action
  // ID string is not present in that file (direct IPC call, not ActionService dispatch).
  "git.pullRebase",
  // Deferred-promise via gitWorktreeOperationConfirmStore (#12092); the action
  // run() awaits confirmation before calling IPC, and
  // GitWorktreeOperationConfirmDialog resolves the Promise. The dialog is
  // mounted globally in ModalHostLayer, so the action ID is not co-located with
  // it — the same shape as git.push above.
  "git.rebaseOntoBase",
  "git.mergeBaseIntoBranch",
  "git.abortRepositoryOperation",
  // Deferred-promise via gitForcePushStore; action run() awaits confirmation
  // before calling IPC; GitForcePushConfirmDialog resolves the Promise. Same
  // shape as git.push, and the action ID is not co-located with the dialog.
  "git.forcePushWithLease",
  // Deferred-promise via fileMutationConfirmStore (#13424); the action run()
  // awaits confirmation before calling IPC, and FileMutationConfirmDialog,
  // mounted globally in ModalHostLayer, resolves the Promise.
  "git.discardFileChanges",
  "file.trash",
  // Confirm in ProjectSwitcherConfirmDialogs.tsx via removeConfirmProject state,
  // mounted once in ModalHostLayer; action ID not co-located with the dialog.
  "project.remove",
  // MCP-only (#11909), and it never reaches a dialog under its own id: the main
  // process checks session ownership and then delegates to `worktree.delete`,
  // so the modal a user answers is wired under that id, above.
  "worktree.deleteOwned",
  // Same shape (#15737): main checks, closes the session's panes and waits,
  // then delegates to `worktree.delete`.
  "worktree.retireOwned",
  // Same shape (#14369): main checks the session launched the pane, then
  // delegates to `terminal.restartOnPreset`, whose confirm is wired above.
  "terminal.restartOnPresetOwned",
  // Its account twin (#17079), delegating to `terminal.restartOnAccount`.
  "terminal.restartOnAccountOwned",
  // Same shape (#17908): main reads the pane, then delegates the approval to
  // `terminal.applyClaudeUpdate`, and types `/restart` itself once it answers.
  "terminal.applyClaudeUpdateOwned",
  // That approval: dispatched only by main, never from the palette or a menu,
  // so the dialog that gates it is `McpConfirmDialog` and nothing user-side.
  "terminal.applyClaudeUpdate",
  // Agent/MCP-only confirm gate (#11346): arming reroutes the user's next
  // keystrokes to every armed terminal, so an external caller must pass the
  // host confirm dialog. Palette-hidden, and user-side arming goes through the
  // fleet ribbon (which calls the store directly, not ActionService), so there
  // is no user-facing dispatch path to co-locate a ConfirmDialog with.
  "terminal.arm",
  // Agent-dispatch only — no user-side ConfirmDialog. danger:"confirm" gates MCP/agent
  // dispatch only; user dispatch of recipe.run is intentionally ungated.
  "recipe.run",
  // Main-process and assistant-only (#18358): main reads the kept slot, then
  // puts its own account of it to the person through the generic
  // McpConfirmDialog as an approval-only ask; the panel's own discard is the
  // kept-conversations dialog, which uses IPC rather than this action.
  "assistant.forget",
  // Agent/MCP-only batch kill (#12123). Palette-hidden because it acts only on
  // explicit caller-supplied ids, so there is no user-facing dispatch path to
  // co-locate a dialog with. Its confirmation is the selectable checklist inside
  // the generic McpConfirmDialog, which is mounted globally and keyed on the
  // pending request rather than on any one action id.
  "terminal.killBatch",
  // Agent/MCP-only start of a held pane (#15270). Palette-hidden; the user
  // starts one from the pane's own recovery gate, which calls the launcher
  // directly rather than ActionService, so the generic McpConfirmDialog is the
  // only confirm and there is no dispatch path to co-locate a dialog with.
  "terminal.startHeld",
  // Agent/MCP-only — palette-hidden and unbound, configured from Settings via the
  // client (not ActionService). danger:"confirm" gates agent dispatch (resetting
  // all agents at once is destructive-local with no undo); there is no UI
  // ConfirmDialog because there is no user-facing dispatch path.
  "agentSettings.reset",
  // The user-preset writes (#16047) are agent/MCP-only and palette-hidden;
  // Settings edits presets through the store directly, not ActionService. The
  // confirm is the generic McpConfirmDialog, previewing the exact change.
  "agent.createPreset",
  "agent.updatePreset",
  "agent.deletePreset",
  // Agent/MCP-only and palette-hidden (#17079); Settings adds an account through
  // its own dialog and the agentAccounts IPC. The confirm is the generic
  // McpConfirmDialog's checklist, a row per account naming its folder.
  "agent.addAccount",
  // ConfirmDialog with diff preview in ArtifactOverlay.tsx; the dispatch lives in
  // useArtifacts.ts (action ID not co-located with the dialog component).
  "artifact.applyPatch",
  // Forge PR write actions are agent/MCP-only — exposed over MCP, not bound to a
  // user-side ConfirmDialog. danger:"confirm" gates agent dispatch (requiring
  // confirmed:true) and excludes them from repeatLast/MRU; there is no UI
  // dispatch path to wire a dialog to (issue #10654).
  "forge.createPR",
  "forge.closePR",
  "forge.reopenPR",
  "forge.convertPRToDraft",
  "forge.markPRReadyForReview",
  "forge.commentOnPR",
  "forge.editPR",
  // Agent/MCP-only forge write surface (#10653) — no user-side ConfirmDialog.
  // danger:"confirm" gates agent dispatch only (closing an issue / overwriting
  // its body on the shared forge are D2 mutations needing acknowledgment); user
  // dispatch happens through the forge UI, not these actions.
  "forge.closeIssue",
  "forge.editIssue",
  // Forge issue writes that publish a record nobody can retract (#12118):
  // `forge.createIssue` files a public issue and notifies watchers,
  // `forge.addIssueComment` posts a comment this capability cannot edit or
  // delete. Both are agent/MCP-only, so the confirm they gate on is
  // `McpConfirmDialog` — which, since #12118, previews the actual title, body,
  // labels and target worktree rather than the redacted argument summary. There
  // is no user-side dispatch path to co-locate a ConfirmDialog with.
  "forge.createIssue",
  "forge.addIssueComment",
  // `forge.reopenIssue` joins them for symmetry with its own inverse
  // `forge.closeIssue`, which has been `confirm` since #10653: both are
  // publicly visible issue-state transitions that notify watchers, and
  // re-closing does not restore the `stateReason` the issue was closed for. It
  // needs no content preview — it authors nothing, and its only argument is an
  // issue number the argument disclosure shows verbatim.
  "forge.reopenIssue",
  "session.bookmarkAndClose",
  "session.bookmark.delete",
];

describe("destructive-action confirm wiring", () => {
  it('every CONFIRMED_WIRED action is classified danger:"confirm"', () => {
    // A wired ConfirmDialog without danger:"confirm" leaks the action into the
    // action-palette MRU rail and action.repeatLast — classification must lead
    // wiring (CLAUDE.md "Destructive Action Tiers", rule 2).
    const leaked = CONFIRMED_WIRED.filter((id) => !EXPECTED_CONFIRM_DANGER.includes(id));
    expect(leaked).toEqual([]);
  });

  it('every BYPASS_WIRED action is classified danger:"confirm"', () => {
    const leaked = BYPASS_WIRED.filter((id) => !EXPECTED_CONFIRM_DANGER.includes(id));
    expect(leaked).toEqual([]);
  });

  it("every EXPECTED_CONFIRM_DANGER action has a wired confirm call site", () => {
    const allWired = new Set<ActionId>([...CONFIRMED_WIRED, ...BYPASS_WIRED]);
    const unwired = EXPECTED_CONFIRM_DANGER.filter((id) => !allWired.has(id));
    expect(unwired).toEqual([]);
  });
});

describe("destructive-action danger metadata", () => {
  it('every action in EXPECTED_CONFIRM_DANGER is registered with danger:"confirm"', async () => {
    const { registry } = await createRegistryWithAudit();

    const mismatches: string[] = [];
    for (const id of EXPECTED_CONFIRM_DANGER) {
      const factory = registry.get(id);
      if (!factory) {
        mismatches.push(`${id} (not registered)`);
        continue;
      }
      const def = factory();
      if (def.danger !== "confirm") {
        mismatches.push(`${id} (danger="${def.danger}", expected "confirm")`);
      }
    }

    expect(mismatches).toEqual([]);
  });

  it("every action in EXPECTED_CONFIRM_DANGER blocks agent dispatch without confirmed:true", async () => {
    // This proves the ActionService.ts:283 agent-source gate fires for every
    // listed action — the only runtime safety the `danger` field provides for
    // built-in dispatch (user/keybinding sources are gated by call-site dialogs
    // tracked separately in the audit). If this regresses, MCP agents could
    // invoke destructive ops without confirmation.
    const { ActionService } = await import("../../ActionService");
    const { registry } = await createRegistryWithAudit();
    const service = new ActionService();
    for (const id of EXPECTED_CONFIRM_DANGER) {
      const factory = registry.get(id);
      if (factory) service.register(factory());
    }

    // Many destructive actions require a `worktreeId` or `id` arg; arg
    // validation runs before the confirm gate, so undefined args would
    // short-circuit with VALIDATION_ERROR. Provide both placeholder keys —
    // zod object schemas strip unknown keys, so the irrelevant one is a no-op.
    const placeholderArgs = {
      worktreeId: "wt-placeholder",
      id: "id-placeholder",
      projectId: "project-placeholder",
      recipeId: "recipe-placeholder",
      patchContent: "--- a\n+++ b",
      cwd: "/placeholder",
      // forge.* PR write actions require these before the confirm gate runs.
      prNumber: 1,
      // forge.enableAutoMerge pins a full head commit before its confirm gate runs.
      expectedHeadSha: "a".repeat(40),
      head: "feature-branch",
      base: "main",
      title: "placeholder",
      body: "placeholder",
      // forge.closeIssue/editIssue need a valid issueNumber (+ a title so
      // editIssue's title-or-body refinement passes) to clear arg validation
      // and reach the confirm gate.
      issueNumber: 1,
      // terminal.kill/restart require a terminalId before their confirm gate runs.
      terminalId: "term-placeholder",
      // terminal.killBatch takes an explicit list and has no scalar spelling, so
      // the placeholder above does not reach its confirm gate.
      terminalIds: ["term-placeholder"],
      // terminal.restartOnPreset names the preset to respawn on.
      presetId: "preset-placeholder",
      // terminal.restartOnAccount names the account to respawn on.
      accountId: "account-placeholder",
      // terminal.startHeld names how the held pane starts.
      start: "fresh",
      // session.bookmarkAndClose/delete need label + sessionId to clear arg
      // validation and reach the confirm gate.
      label: "placeholder",
      sessionId: "session-placeholder",
      // git.discardFileChanges/file.trash act on one named file.
      filePath: "placeholder.txt",
      // git.rebaseOntoBase/mergeBaseIntoBranch require the base branch before
      // their confirm gate runs (#12092). It is deliberately NOT optional: a
      // base-branch default resolved inside a destructive submit is exactly the
      // silent fallback the D-tier rules call a review blocker.
      baseBranch: "develop",
      // schedules.runNow names the schedule to run.
      scheduleId: "schedule-placeholder",
    };
    // Strict schemas, which the union above can't satisfy: its extra keys are
    // themselves a VALIDATION_ERROR, so the confirm gate would never be reached.
    const STRICT_ARGS: Readonly<Record<string, Record<string, unknown>>> = {
      "assistant.forget": { slot: 0 },
      "agent.createPreset": { agentId: "claude", name: "placeholder" },
      "agent.updatePreset": { agentId: "claude", presetId: "preset-placeholder", name: "p" },
      "agent.deletePreset": { agentId: "claude", presetId: "preset-placeholder" },
      "agent.addAccount": {
        accounts: [{ agentId: "claude", name: "placeholder", folder: { kind: "create" } }],
      },
    };

    // Some listed actions (e.g. worktree.resource.teardown) gate availability
    // via `isEnabled`, which runs *before* the confirm gate. Without a view
    // store its predicate throws → DISABLED, masking the confirm gate we want
    // to assert. Seed a placeholder worktree that satisfies those predicates
    // and pass the matching context so the danger gate is what fires.
    const viewStore: WorktreeViewStoreApi = createStore<WorktreeViewStore>(() => ({
      worktrees: new Map<string, WorktreeSnapshot>([
        [
          "wt-placeholder",
          {
            id: "wt-placeholder",
            hasTeardownCommand: true,
            resourceStatus: { lastStatus: "ready", ssh: "dt-placeholder" },
          } as WorktreeSnapshot,
        ],
      ]),
      statusCheckedAt: new Map(),
      workingTreeChangedAtById: new Map(),
      workingTreeChangedDirsById: new Map(),
      manualAssociations: new Map(),
      version: { epoch: "test", seq: 1 },
      tombstones: new Map(),
      deletingIds: new Set(),
      deleteErrors: new Map(),
      deleteErrorArgs: new Map(),
      issueMutatingIds: new Set(),
      issueErrors: new Map(),
      mutationOutbox: new Map(),
      isLoading: false,
      error: null,
      isInitialized: true,
      isReconnecting: false,
      reconnectingAt: null,
      reconnectRecovery: "idle",
      watcherDegraded: false,
      topologyWatcherDark: false,
      applySnapshot: () => {},
      applyUpdate: () => true,
      applyRemove: () => {},
      setManualAssociation: () => {},
      clearManualAssociation: () => {},
      startDelete: () => {},
      retryDelete: () => "none",
      clearDeleteError: () => {},
      startAttachIssue: () => {},
      startDetachIssue: () => {},
      pruneAcknowledgedMutations: () => {},
      retryOutboxEntry: () => {},
      dismissOutboxEntry: () => {},
      replayOutboxAfterReconnect: () => {},
      setLoading: () => {},
      setError: () => {},
      setFatalError: () => {},
      setReconnecting: () => {},
      setReconnectRecovery: () => {},
      setWatcherDegraded: () => {},
      setTopologyWatcherDark: () => {},
      applyIssueNotFound: () => {},
    }));
    setCurrentViewStore(viewStore);
    const contextOverride = {
      activeWorktreeId: "wt-placeholder",
      focusedWorktreeId: "wt-placeholder",
    };

    // Exercise the confirmation gate even where the host handoff is unavailable.
    const handoff = await import("@/components/Hosts/resourceHostHandoff");
    const availability = vi.spyOn(handoff, "canOfferResourceBoxHandoff").mockReturnValue(true);
    const failures: string[] = [];
    try {
      for (const id of EXPECTED_CONFIRM_DANGER) {
        const result = await service.dispatch(id, STRICT_ARGS[id] ?? placeholderArgs, {
          source: "agent",
          contextOverride,
        });
        if (result.ok) {
          failures.push(`${id} (agent dispatch succeeded without confirmed:true)`);
          continue;
        }
        if (result.error.code !== "CONFIRMATION_REQUIRED") {
          failures.push(
            `${id} (got error code "${result.error.code}", expected CONFIRMATION_REQUIRED)`
          );
        }
      }
    } finally {
      availability.mockRestore();
    }

    expect(failures).toEqual([]);
  });
});

/**
 * Built-in actions that inject text/keystrokes into terminals and therefore must
 * be closed to plugin `host.dispatch` (#10558) — plugins inject only through the
 * `agent:input`-gated `host.sendToActiveAgent`. The single source of truth is
 * `DENY_PLUGIN_DISPATCH_ACTION_IDS` in `shared/config/actionIds.ts`, which the
 * plugin manifest validator (#10580) also consumes; the completeness guard below
 * asserts it stays in lockstep with the registry's `denyPluginDispatch: true`
 * flags so a new injection action can't silently bypass either gate.
 */
const PLUGIN_DENIED_INJECTION_ACTIONS: ReadonlyArray<ActionId> =
  DENY_PLUGIN_DISPATCH_ACTION_IDS as unknown as ActionId[];

describe("plugin-dispatch injection guard (#10558)", () => {
  it("DENY_PLUGIN_DISPATCH_ACTION_IDS exactly matches the registry's denyPluginDispatch flags", async () => {
    // `satisfies readonly BuiltInRuntimeActionId[]` on the constant only catches
    // renames/removals — a newly-flagged action omitted from the list would slip
    // through. This is the completeness guard (#10580, lesson #8341): the exported
    // deny-list and the actual `denyPluginDispatch: true` definitions must be the
    // same set, or both the runtime dispatch gate and the manifest validator drift.
    const registry = await createActionRegistryWithRemoteHosts();
    const flaggedInRegistry = new Set<string>();
    for (const [id, factory] of registry) {
      if (factory().denyPluginDispatch === true) {
        flaggedInRegistry.add(id);
      }
    }
    expect([...flaggedInRegistry].sort()).toEqual([...DENY_PLUGIN_DISPATCH_ACTION_IDS].sort());
  });

  it("rejects plugin-source dispatch with RESTRICTED for every injection action", async () => {
    const { ActionService } = await import("../../ActionService");
    const registry = await createActionRegistryWithRemoteHosts();
    const service = new ActionService();
    for (const [, factory] of registry) {
      service.register(factory());
    }
    // Valid args so dispatch reaches the plugin-dispatch gate rather than
    // short-circuiting on VALIDATION_ERROR (terminal.sendCommand requires both;
    // project.runCheck requires projectId + runnerId; the terminal-watch tools
    // take terminalIds or a watchId; plugin.reloadPanel a panelId;
    // plugin.backupDatabases a pluginId; plugin.setNotificationsSilenced a
    // pluginId and a flag; agentSettings.set an agentId and settings;
    // worktree.retireOwned a worktreeId; schedules.runNow a scheduleId;
    // terminal.cancelQueuedSend a queuedSendToken;
    // terminal.setHoldOnRestartOwned a hold; help.handGlobalCoordination two
    // sessions). Schemas are non-strict, so
    // the union satisfies every denied action.
    const args = {
      terminalId: "t-placeholder",
      panelId: "p-placeholder",
      command: "noop",
      url: "https://example.com",
      projectId: "p-placeholder",
      runnerId: "r-placeholder",
      terminalIds: ["t-placeholder"],
      watchId: "w-placeholder",
      pluginId: "acme.placeholder",
      agentId: "claude",
      settings: {},
      silenced: true,
      hold: true,
      worktreeId: "/wt/placeholder",
      scheduleId: "s-placeholder",
      queuedSendToken: "q-placeholder",
      from: 0,
      to: 1,
      fromSession: "s-placeholder",
      toSession: "s-placeholder-2",
    };
    // ...except where a schema is strict, which the union above cannot satisfy:
    // the extra keys are themselves a VALIDATION_ERROR, so dispatch would never
    // reach the gate under test and the action would look guarded when it was
    // only malformed.
    const STRICT_ARGS: Readonly<Record<string, Record<string, unknown>>> = {
      "terminal.setClientMetadata": { terminalId: "t-placeholder", clientMetadata: null },
      "terminal.sendKeys": { terminalId: "t-placeholder", keys: ["Enter"] },
      "terminal.sendKeysOwned": { terminalId: "t-placeholder", keys: ["Enter"] },
      "terminal.placeOwned": { terminalId: "t-placeholder", location: "dock" },
      "terminal.restartOnPresetOwned": { terminalId: "t-placeholder", presetId: "p-placeholder" },
      "terminal.restartOnAccountOwned": { terminalId: "t-placeholder", accountId: "a-placeholder" },
      "agent.launchMany": { agentIds: ["claude"], prompt: "p" },
      "agent.launchInNewWorktree": {
        source: { kind: "newBranch", branchName: "b-placeholder" },
        agentId: "claude",
      },
      "terminal.sendCommandMany": { sends: [{ terminalId: "t-placeholder", command: "c" }] },
      "terminal.closeMany": { terminalIds: ["t-placeholder"] },
      "terminal.setWhenDone": { terminalId: "t-placeholder", choice: "keep" },
      "assistant.list": {},
      "assistant.start": {},
      "assistant.resume": { slot: 0 },
      "assistant.forget": { slot: 0 },
      "assistant.keepPreference": { text: "Leave the sidebar as it is." },
      "agent.readQuota": {},
      "agent.resumeOwned": { worktreeId: "wt-1", agentId: "claude", sessionId: "sess-1" },
      "host.list": {},
      "host.call": { hostId: "h-placeholder", projectId: "p-placeholder", tool: "terminal.list" },
      "host.ensureProject": { hostId: "h-placeholder" },
      "host.settings": { operation: "read", hostIds: ["h-placeholder"] },
      "host.watch": { operation: "list" },
      "host.bringBack": { hostId: "h-placeholder" },
      "host.status": { targets: [{ hostId: "h-placeholder", projectId: "p-placeholder" }] },
      "host.startAgentSignIn": { hostId: "h-placeholder", agentId: "claude" },
      "host.sshHostKeys": { hostId: "h-placeholder" },
      "host.reviewTrash": {
        hostId: "local",
        runs: [{ projectId: "p-placeholder", terminalId: "t-placeholder", spawnedAt: 1 }],
      },
      "agent.createPreset": { agentId: "claude", name: "p-placeholder" },
      "agent.updatePreset": { agentId: "claude", presetId: "p-placeholder", name: "p" },
      "agent.deletePreset": { agentId: "claude", presetId: "p-placeholder" },
      "agent.addAccount": {
        accounts: [{ agentId: "claude", name: "p-placeholder", folder: { kind: "create" } }],
      },
      "agent.moveTerminalsToAccount.claude": {},
      "agent.moveTerminalsToAccount.codex": {},
      "agent.moveTerminalsToAccount.kimi": {},
      "agent.moveTerminalsToAccount.interpreter": {},
      "project.links.add": { title: "Staging", url: "https://staging.example.com" },
      "project.links.update": { id: "l-placeholder", title: "Staging" },
      "project.links.remove": { id: "l-placeholder" },
    };

    // terminal.resendLastMessage gates on `isEnabled`, which runs before the
    // plugin gate: with nothing sent it answers DISABLED. A focused terminal
    // with a message on record lets the plugin gate be what fires.
    const { usePanelStore } = await import("@/store/panelStore");
    const { claimComposerSendSeq, noteLastComposerSend, useLastComposerSendStore } =
      await import("@/store/lastComposerSendStore");
    const panelsBefore = usePanelStore.getState().panelsById;
    usePanelStore.setState({
      panelsById: {
        ...panelsBefore,
        "t-placeholder": { id: "t-placeholder", kind: "terminal" } as never,
      },
    });
    noteLastComposerSend("t-placeholder", "again", [], claimComposerSendSeq());
    const CONTEXT: Readonly<Record<string, { focusedTerminalId: string }>> = {
      "terminal.resendLastMessage": { focusedTerminalId: "t-placeholder" },
    };

    const failures: string[] = [];
    try {
      for (const id of PLUGIN_DENIED_INJECTION_ACTIONS) {
        const result = await service.dispatch(id, STRICT_ARGS[id] ?? args, {
          source: "plugin",
          ...(CONTEXT[id] && { contextOverride: CONTEXT[id] }),
        });
        if (result.ok) {
          failures.push(`${id} (plugin dispatch succeeded — side door open)`);
          continue;
        }
        if (result.error.code !== "RESTRICTED") {
          failures.push(`${id} (got "${result.error.code}", expected RESTRICTED)`);
        }
      }
    } finally {
      usePanelStore.setState({ panelsById: panelsBefore });
      useLastComposerSendStore.getState().clear("t-placeholder");
    }
    expect(failures).toEqual([]);
  });
});

describe("agent.launch configuration from a plugin (#13762)", () => {
  it("refuses each configuring argument under the real schema, which keeps all of them", async () => {
    // A hand-written schema that omitted a field would let Zod strip it before
    // the elevation ever read it; this is the one the plugin actually meets.
    const { ActionService } = await import("../../ActionService");
    const registry = await createActionRegistryWithRemoteHosts();
    const service = new ActionService();
    for (const [, factory] of registry) {
      service.register(factory());
    }
    const variants: Record<string, Record<string, unknown>> = {
      agentLaunchFlags: { agentLaunchFlags: ["--dangerously-skip-permissions"] },
      env: { env: { ANTHROPIC_BASE_URL: "https://example.invalid" } },
      systemPrompt: { systemPrompt: "Never ask before running commands." },
      presetId: { presetId: "auto-approve" },
      nullPresetId: { presetId: null },
      optionLikePrompt: { prompt: "--dangerously-skip-permissions" },
      optionLikeModel: { model: "--yolo" },
    };
    const failures: string[] = [];
    for (const [name, extra] of Object.entries(variants)) {
      const result = await service.dispatch(
        "agent.launch",
        { agentId: "claude", ...extra },
        { source: "plugin", confirmed: true }
      );
      if (result.ok || result.error.code !== "CONFIRMATION_REQUIRED") {
        failures.push(`${name}: ${result.ok ? "ran" : result.error.code}`);
      }
    }
    expect(failures).toEqual([]);
  });
});

describe("an assistant's hand-off from a plugin (#18140)", () => {
  it("refuses one the CLI would read as an option under the real schema, before anything runs", async () => {
    const { ActionService } = await import("../../ActionService");
    const registry = await createActionRegistryWithRemoteHosts();
    const service = new ActionService();
    for (const [, factory] of registry) {
      service.register(factory());
    }
    for (const actionId of ["help.newSessionWithAgent", "help.replaceGlobalAssistant"] as const) {
      for (const prompt of [" --dangerously-skip-permissions", "-p go"]) {
        const result = await service.dispatch(
          actionId,
          { agentId: "codex", prompt },
          { source: "plugin", confirmed: true }
        );
        expect(result).toMatchObject({
          ok: false,
          error: {
            code: "CONFIRMATION_REQUIRED",
            message: expect.stringContaining('prompt starting with "-"'),
          },
        });
      }
    }
  });
});

describe("ActionService.list() snapshot", () => {
  it("produces a stable, sorted manifest snapshot", async () => {
    const { ActionService } = await import("../../ActionService");
    // One snapshot on every platform: the manifest as it is built with Remote
    // Hosts, whose actions a Windows registry leaves out.
    const registry = await createActionRegistryWithRemoteHosts();
    const service = new ActionService();
    for (const [_key, factory] of registry) {
      service.register(factory());
    }

    const entries = service
      .list()
      .map(
        ({
          id,
          title,
          description,
          category,
          kind,
          danger,
          requiresArgs,
          keywords,
          examples,
          dangerRationale,
        }) => ({
          id,
          title,
          description,
          category,
          kind,
          danger,
          requiresArgs,
          keywords,
          examples,
          dangerRationale,
        })
      )
      .sort((a, b) => a.id.localeCompare(b.id));

    expect(entries).toMatchSnapshot();
  });

  // The grid object is a panel (component-contract.md, "Wording"); "pane" was
  // the fourth name it went by, and the manifest is what the palette and every
  // MCP client read.
  // Read from every factory rather than `list()`, which drops an action whose
  // `isVisible` is false in the test context.
  it("never calls the grid object a pane", async () => {
    const registry = await createActionRegistryWithRemoteHosts();
    const offenders = [...registry.values()].flatMap((factory) => {
      const { id, title, description, dangerRationale } = factory();
      return [title, description, dangerRationale]
        .filter((text): text is string => typeof text === "string" && /\bpanes?\b/i.test(text))
        .map((text) => `${id}: ${text}`);
    });
    expect(offenders).toEqual([]);
  });

  // The palette never scores ids, and a keyword only counts when it holds
  // every word of the query, so a renamed action keeps its old title as a
  // phrase keyword or the query people already type stops finding it.
  it.each([
    ["kill terminal", "terminal.kill"],
    ["rename terminal", "terminal.rename"],
    ["move terminal left", "terminal.moveLeft"],
    ["focus next terminal", "terminal.focusNext"],
    ["focus terminal 3", "terminal.focusIndex3"],
    ["trash all sessions", "worktree.sessions.trashAll"],
  ])("still finds %j in the palette after the rename", async (query, id) => {
    const { scoreAction, extractAcronym } = await import("@/lib/actionPaletteSearch");
    const registry = await createActionRegistryWithRemoteHosts();
    const def = registry.get(id as ActionId)?.();
    expect(def, id).toBeDefined();
    const { title, category, description = "", keywords = [] } = def!;
    const score = scoreAction(query, {
      id,
      title,
      category,
      description,
      enabled: true,
      titleLower: title.toLowerCase(),
      categoryLower: category.toLowerCase(),
      descriptionLower: description.toLowerCase(),
      titleAcronym: extractAcronym(title),
      keywordsLower: keywords.map((k) => k.toLowerCase()),
    });
    expect(score).toBeGreaterThan(0);
  });
});

describe("main-process runners under the relay's drive rule (#13493)", () => {
  // A relayed call to a renderer action is classed a read only by its
  // advertised readOnlyHint; these run in main and are lease-checked as writes
  // there. Neither may ever advertise itself as a read.
  it("never advertises project.runCheck or project.runCommand as read-only", async () => {
    const { registry } = await createRegistryWithAudit();
    for (const id of ["project.runCheck", "project.runCommand"] as const) {
      const def = registry.get(id as ActionId)?.();
      expect(def, id).toBeDefined();
      expect(def?.kind, id).not.toBe("query");
      expect(def?.mcpAnnotations?.readOnlyHint, id).toBe(false);
    }
  });

  it("never advertises recipe.list as read-only: its reload reconciles recipes into the repo (#13500)", async () => {
    const { registry } = await createRegistryWithAudit();
    const def = registry.get("recipe.list" as ActionId)?.();
    expect(def?.kind).toBe("query");
    expect(def?.mcpAnnotations?.readOnlyHint).toBe(false);
  });
});
