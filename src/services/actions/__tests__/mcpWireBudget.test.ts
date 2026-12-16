import { beforeAll, describe, it, expect } from "vitest";
import { findWireStrippedKeywords } from "@shared/utils/mcpWireSchema";
import { HELP_TIER_CUMULATIVE } from "@shared/config/helpAssistantTierAllowlists";
import {
  actionIdsAbsentOnThisPlatform,
  measureWireSurface,
  type WireTool,
} from "./helpers/wireSurface";
import { TerminalSubmissionRecordSchema } from "../definitions/schemas";

/**
 * The context-condensation budgets — see `docs/architecture/mcp-context-condensation.md`.
 *
 * Every string here is paid on every model turn, by every connected client, and
 * the tool region is the single largest part of a request. These gates hold the
 * shape of that region rather than its wording: each is a predicate on the
 * finished text, so a conforming surface passes unchanged and re-running the
 * standard over it changes nothing.
 *
 * What they deliberately do NOT do is push text toward a target. A ceiling gates;
 * it never instructs a rewrite on its own. Prose already under a ceiling is left
 * alone, because iterated "make it shorter" passes compound until meaning breaks,
 * and the resulting failure is invisible — it shows up as the model picking the
 * wrong tool, not as a size number.
 */

/** One imperative sentence, an optional trigger, disambiguation, traps, return shape. */
const MAX_TOOL_DESCRIPTION_BYTES = 400;

/**
 * One clause: what the value means and its unit. This is the authoring standard's
 * number, and it is enforced here as a ratchet on the tail rather than as a hard
 * ceiling — see {@link MAX_PROPERTIES_OVER_TARGET}.
 */
const PROPERTY_DESCRIPTION_TARGET_BYTES = 160;

/**
 * The hard ceiling for a single property description.
 *
 * It sits well above the target on purpose, because this repo pulls in the
 * opposite direction from the standard's calibration and did so deliberately:
 * #11542 moved field semantics OUT of tool descriptions and INTO `.describe()`,
 * precisely so the top-level prose could shrink. Enforcing 160 B here would undo
 * that — the text has nowhere to go but back up into the tool description this
 * suite has just capped at 400 B, or into deletion.
 *
 * So the target gates drift (below) while this catches an outright essay. What is
 * left above the target is protected content under the standard: focus-drift
 * warnings, invisibility side effects, provider-dialect traps. None of it can be
 * cut to fit a number without removing the reason it was written.
 */
const MAX_PROPERTY_DESCRIPTION_BYTES = 320;

/**
 * How many property descriptions may exceed {@link PROPERTY_DESCRIPTION_TARGET_BYTES}.
 *
 * A ratchet: it may fall freely, and raising it is a deliberate act that belongs
 * in a commit message with a reason. This is what makes the target load-bearing
 * without pretending every field can reach it — a new over-target description
 * fails the suite unless an existing one is brought under.
 *
 * 49 → 50 for #12354's `forge.openRepo`. Its one over-target property is the
 * shared `projectId` selector (204 B) that every project-scoped forge open action
 * already carries, reused verbatim rather than worded afresh. Bringing that under
 * would mean cutting its unknown-id caveat from every tool that shares it — the
 * protected content the target is not allowed to buy back.
 *
 * 50 → 42 for the core/full split, measured at 42. Nothing was trimmed: eight
 * over-target descriptions left with the tools that carried them, which are on
 * no in-app tool set any more — `forge.openRepo`'s `projectId` above and its
 * three `forge.open*` siblings, `agent.terminal`'s `focusPolicy`,
 * `git.getFileDiff`'s `status`, `terminal.killAll`'s `confirmed` and
 * `terminal.killBatch`'s `terminalIds`.
 */
// 42 → 3 after description trim, measured at 3.
const MAX_PROPERTIES_OVER_TARGET = 3;

/**
 * Total bytes spent above {@link PROPERTY_DESCRIPTION_TARGET_BYTES}, summed over
 * every over-target description.
 *
 * Paired with the count because the count alone is gameable: the same thirty
 * descriptions can each grow from 161 B to 319 B without moving it. Together
 * they bound both how many descriptions run long and how far they run.
 *
 * 3_000 → 2_200 for the core/full split, measured at 2_170 B (2_557 B before
 * it). The same eight descriptions as the count above took 387 B of excess off
 * the surface with them, which would otherwise have been left as headroom for
 * the next long description to spend without anyone deciding it should.
 */
// 2_200 → 400 after description trim, measured at 366 B.
const MAX_EXCESS_PROPERTY_BYTES = 400;

/** Above this a tool is almost always polymorphic and wants splitting. */
const MAX_TOOL_PARAMS_BYTES = 1_500;

/**
 * Tools whose advertised `parameters` exceed {@link MAX_TOOL_PARAMS_BYTES}, each
 * with the reason it is not simply split.
 *
 * This list may shrink and must never grow without a reason written beside the
 * entry. An unexplained addition is the failure this allowlist exists to make
 * visible: it converts "we shipped a Swiss Army knife" from an invisible drift
 * into a reviewable line.
 */
const OVERSIZED_PARAMS_ALLOWLIST: Readonly<Record<string, string>> = {
  // The three copyTree tools share one options object whose field semantics are
  // pinned clause-by-clause by regression tests (#11722, #11750) — each clause
  // is there because a caller got it wrong. Trimming to fit would delete exactly
  // the content the standard protects, so the honest fix is a narrower tool, not
  // shorter prose.
  "copyTree.generate": "shared CopyTreeOptions object; field semantics are regression-pinned",
  "copyTree.generateAndCopyFile": "shared CopyTreeOptions object; see copyTree.generate",
  "copyTree.injectToTerminal": "shared CopyTreeOptions object; see copyTree.generate",
  // Launch takes the union of agent identity, preset, placement and terminal
  // setup. Splitting it would force a caller to create a panel and then launch
  // into it, which is two round trips and a partially-created panel to clean up
  // on failure.
  "agent.launch": "single-round-trip launch; splitting it leaks a half-created panel on failure",
  "worktree.createWithRecipe": "composite create-plus-launch; splitting is the plain create tool",
  // The create's source and every launch argument, in one call: the split is
  // the three calls it exists to replace, with a worktree left behind when the
  // last one fails (#15738).
  "agent.launchInNewWorktree": "create, setup wait and launch in one call; split, it is three",
  // One tool for every one-shot watch: a host's link or capacity, agents
  // waiting, and plugins' notifications for an assistant (#18154), which share
  // one per-run budget, one list and one cancel. A second watch tool would
  // be the second channel #13496 and #16215 rule out.
  "host.watch":
    "every watch kind shares one budget, list and cancel; split, it is a second channel",
};

/**
 * Individual property descriptions permitted to exceed
 * {@link MAX_PROPERTY_DESCRIPTION_BYTES}, keyed by `toolId :: schema path`.
 *
 * Scoped to the exact property rather than the whole tool on purpose. Exempting
 * a tool would mean a brand-new 500-byte field on the same tool inherits the
 * exemption and never trips anything — the allowlist would grow silent coverage
 * it was never granted.
 *
 * Same contract as above: shrink freely, grow only with a reason. Everything
 * here is protected content under the standard — a negative constraint, a shape
 * requirement, or a disambiguation against a named sibling — which cannot be cut
 * to fit a ceiling. The three copyTree tools share one options object, so the
 * text is written once and advertised three times.
 */
const OVERSIZED_PROPERTY_ALLOWLIST: Readonly<Record<string, string>> = Object.fromEntries(
  ["copyTree.generate", "copyTree.generateAndCopyFile", "copyTree.injectToTerminal"].flatMap(
    (tool) =>
      [
        "properties.options.properties.scopeIgnoresIgnoreFiles",
        "properties.options.properties.always",
        "properties.options.properties.scopePaths",
        "properties.options.properties.includePaths",
      ].map((path) => [
        `${tool} :: ${path}`,
        "CopyTreeOptions precedence rules; every clause is regression-pinned (#11722, #11750)",
      ])
  )
);

let cached: WireTool[] | undefined;
async function surface(): Promise<WireTool[]> {
  cached ??= await measureWireSurface();
  return cached;
}

// The first measurement cold-loads every action definition, which alone can run
// past a test's 15s budget on a slow CI runner; pay it once here instead.
beforeAll(async () => {
  await surface();
}, 120_000);

/** Every property description above the one-clause target, allowlist applied. */
async function propertiesOverTarget(): Promise<Array<{ id: string; path: string; bytes: number }>> {
  const tools = await surface();
  return tools
    .flatMap((t) => t.propertyDescriptions.map((p) => ({ id: t.id, path: p.path, bytes: p.bytes })))
    .filter((p) => !(`${p.id} :: ${p.path}` in OVERSIZED_PROPERTY_ALLOWLIST))
    .filter((p) => p.bytes > PROPERTY_DESCRIPTION_TARGET_BYTES)
    .sort((a, b) => b.bytes - a.bytes);
}

describe("MCP wire budget — tool descriptions (§4.2)", () => {
  it("keeps every advertised description within one screen of prose", async () => {
    const tools = await surface();

    const over = tools
      .filter((t) => t.descriptionBytes > MAX_TOOL_DESCRIPTION_BYTES)
      .map((t) => `${t.id} (${t.descriptionBytes}B)`);

    expect(over).toEqual([]);
  });
});

describe("MCP wire budget — property descriptions (§4.3)", () => {
  it("lets no single property description run to an essay", async () => {
    const tools = await surface();

    const over: string[] = [];
    for (const tool of tools) {
      for (const prop of tool.propertyDescriptions) {
        if (`${tool.id} :: ${prop.path}` in OVERSIZED_PROPERTY_ALLOWLIST) continue;
        if (prop.bytes > MAX_PROPERTY_DESCRIPTION_BYTES) {
          over.push(`${tool.id} :: ${prop.path} (${prop.bytes}B)`);
        }
      }
    }

    expect(over).toEqual([]);
  });

  it("ratchets down the number of properties above the one-clause target", async () => {
    const overTarget = await propertiesOverTarget();

    // Named in the failure so the ratchet says which descriptions to look at,
    // rather than only that a count moved.
    expect(
      overTarget.length,
      overTarget.map((p) => `${p.id} :: ${p.path} (${p.bytes}B)`).join("\n")
    ).toBeLessThanOrEqual(MAX_PROPERTIES_OVER_TARGET);
  });

  it("ratchets down the total bytes spent above the target", async () => {
    // The count alone is gameable: thirty descriptions can each grow from 161 B
    // to 319 B without moving it. Summing the excess prices that growth, so the
    // two together bound both how many descriptions run long and how far.
    const overTarget = await propertiesOverTarget();
    const excess = overTarget.reduce(
      (sum, p) => sum + (p.bytes - PROPERTY_DESCRIPTION_TARGET_BYTES),
      0
    );

    expect(excess).toBeLessThanOrEqual(MAX_EXCESS_PROPERTY_BYTES);
  });

  it("allowlists only properties that actually exceed the ceiling", async () => {
    // A stale allowlist entry is worse than none: it silently exempts a tool
    // whose prose has since been fixed, so the next regression there goes unseen.
    const tools = await surface();
    // Compared against the ceiling the allowlist actually exempts, not the
    // target. Checking the target instead would keep an entry looking "fresh"
    // long after its description fell back under the ceiling.
    const stillOver = new Set(
      tools.flatMap((t) =>
        t.propertyDescriptions
          .filter((p) => p.bytes > MAX_PROPERTY_DESCRIPTION_BYTES)
          .map((p) => `${t.id} :: ${p.path}`)
      )
    );

    const stale = Object.keys(OVERSIZED_PROPERTY_ALLOWLIST).filter((key) => !stillOver.has(key));
    expect(stale).toEqual([]);
  });

  it("holds the submission record's output observation to the one-clause target", () => {
    // The collector above walks input schemas only, so an output property
    // escapes the target unless it is pinned by name. #12478 was allowed onto a
    // tool at its description cap on the condition that it fit here.
    const description = TerminalSubmissionRecordSchema.shape.outputChangeAfterWriteAt.description;

    expect(description).toBeDefined();
    expect(Buffer.byteLength(description ?? "", "utf8")).toBeLessThanOrEqual(
      PROPERTY_DESCRIPTION_TARGET_BYTES
    );
  });
});

describe("MCP wire budget — atomicity (§4.4)", () => {
  it("keeps each tool's advertised parameters small enough to reason over", async () => {
    const tools = await surface();

    const over = tools
      .filter((t) => t.paramsBytes > MAX_TOOL_PARAMS_BYTES && !(t.id in OVERSIZED_PARAMS_ALLOWLIST))
      .map((t) => `${t.id} (${t.paramsBytes}B)`);

    expect(over).toEqual([]);
  });

  it("allowlists only tools that actually exceed the ceiling", async () => {
    const tools = await surface();
    const stillOver = new Set(
      tools.filter((t) => t.paramsBytes > MAX_TOOL_PARAMS_BYTES).map((t) => t.id)
    );

    const stale = Object.keys(OVERSIZED_PARAMS_ALLOWLIST).filter((id) => !stillOver.has(id));
    expect(stale).toEqual([]);
  });
});

describe("MCP wire budget — the wire/validation split (§4.1)", () => {
  it("advertises no value-range keyword anywhere in the tool surface", async () => {
    // These are not enforced by constrained decoding, so they reach the model as
    // prompt text and nothing else. `argsSchema` still rejects a bad value, so
    // their absence costs no safety — a bound the caller genuinely needs belongs
    // in the field's own description, where it survives the projection.
    const tools = await surface();

    const leaked: string[] = [];
    for (const tool of tools) {
      for (const path of findWireStrippedKeywords(tool.inputSchema)) {
        leaked.push(`${tool.id} :: ${path}`);
      }
    }

    expect(leaked).toEqual([]);
  });

  it("keeps additionalProperties:false on every advertised input schema", async () => {
    // The half of the split that must NOT be projected away: with a complete
    // `required` array it is what lets a strict backend build a deterministic
    // mask, and it measurably reduces hallucinated keys.
    const tools = await surface();

    const missing = tools
      .filter((t) => (t.inputSchema as Record<string, unknown>)["additionalProperties"] !== false)
      .map((t) => t.id);

    expect(missing).toEqual([]);
  });
});

describe("MCP wire budget — aggregate ratchets (§9)", () => {
  // Ratchets, not targets. Each sits a little above the real total so ordinary
  // wording edits pass while a doubling trips. They may fall freely; raising one
  // is a deliberate act that belongs in a commit message with a reason.
  //
  // These bound the description-and-schema payload, which is the part authors
  // control and the part that moves. They are deliberately NOT the full
  // serialized `tools/list` byte count: that also carries tool names,
  // annotations, `_meta.examples` and JSON framing, none of which this standard
  // governs. Reading them as the wire total would overstate what a rewrite here
  // can achieve.
  // 43_000 → 45_500 for #11909, which spent bytes in two places: the two new
  // `*Owned` cleanup tools, and a `spawnedTerminalIds` field added to
  // `recipe.run` and `worktree.createWithRecipe`. The second is the one worth
  // defending — those composites previously reported only a count, so the
  // panels they created were unidentifiable, and no wording change buys that
  // back.
  // 45_500 → 45_800 for the `worktree.createWithRecipe` source union. The flat
  // predecessor advertised five independently optional fields whose legal
  // combinations existed only inside `run()`, so the generated schema accepted
  // `{}` — an empty call was advertised as valid and only a dispatch could
  // teach otherwise. The union costs a repeated `branchName` across two arms
  // and buys a schema that names the three creation modes and their required
  // fields. Those bytes are the contract; the old ones were a claim that was
  // not true.
  // 45_800 → 46_200: each arm of the `worktree.createWithRecipe` source union
  // is `.strict()`, so the generated schema closes them individually. Production
  // only adds `additionalProperties: false` to the ROOT object, so without this
  // the advertised arms accepted fields borrowed from a sibling mode —
  // `baseBranch` on an existing-branch reuse, a `branchName` beside a pull
  // request — which runtime zod then silently stripped. The bytes buy a schema
  // that refuses the combination instead of quietly ignoring half of it.
  // 46_200 → 46_400 for `terminal.list`'s `owned` filter: 191 B, 2 B of it
  // description and 189 B the params advertising the boolean and the sentence
  // saying what it answers — the terminals this session's own ledger recorded,
  // so a session that reconnected owns none. Unsaid, that honest empty result
  // reads as a broken filter and the caller falls back to the unfiltered
  // listing, which is the fan-out the filter exists to remove. A ceiling gates;
  // it does not instruct a rewrite, and this is the text that standard protects.
  // The headroom went to #12312's `workspace.list`; each PR fits alone and only
  // the landing order does not.
  // 46_400 → 46_600 ahead of the spend, for #12189's two additions to the
  // external tier:
  //   - `agent.listAvailable`'s `defaultAgentId` and `resolvedDefaultAgentId`,
  //     207 B. The user's explicit pick and what a launch would actually spawn
  //     are different answers whenever the pick is unset or its CLI is not
  //     launchable, and a caller that reads one as the other names an agent the
  //     host then refuses. The two descriptions are what make the pair legible;
  //     without them "resolved" is a word a client has to guess at.
  //   - `agent.launch`'s `worktreeId`, 36 B. The action now fails closed when a
  //     headless caller omits it, so the old "Defaults to the active worktree"
  //     describes a behaviour only a person driving the UI still gets.
  // #12189 is within budget alone; #12312's `workspace.list` consumed the prior
  // headroom and only the landing order exceeds the ceiling.
  //
  // Raised here rather than on that branch because #12317, #12318 and #12319 are
  // all open against this same surface and would otherwise each re-raise it on
  // rebase.
  // 46_600 → 47_600, extending that same pre-spend to the two of those three
  // that actually cost bytes. Both were raising this constant on their own
  // branches and colliding with each other on every rebase:
  //   - #12318's `terminal.getStatus`, 462 B. An orchestrator holding a bound
  //     workspace whose view has been evicted had no way to read that terminal
  //     at all; the status is what makes an evicted binding reachable instead
  //     of merely reported.
  //   - #12319's `terminal.revealOwned`, 479 B. An owning session could act on
  //     its panel but not bring the user to it, so a client that needed a human
  //     to look had nothing to call.
  // #12317 spends nothing here — its additions are main-process resources, and
  // this budget measures the renderer action registry.
  // The cost of pre-spending is real: measured external usage on develop is
  // 46_332 B, so develop sits 1_268 B under its own ceiling until all three
  // land, and a spend that drifts into that window will not be caught. Once
  // #12189 (243 B), #12318 and #12319 are in, usage is 47_516 B and the ratchet
  // is back to biting with 84 B of slack.
  // 47_600 → 48_865 for #12338's `terminal.interruptOwned`. Most of the spend is
  // its output schema, and that is the tool rather than its prose: it is the one
  // tool here whose contract is mostly what it does NOT confirm.
  // `batchDoubleEscape` is a one-way `ipcRenderer.send`, so every outcome it can
  // report is something it asked for — `requested` or `requested-unverified`,
  // the latter meaning the target's CLI names no interrupt key at all — and
  // `agentStateAtDispatch` is the heuristic that gated the call rather than
  // evidence a turn was running. A caller that reads a bare success here retries
  // against an agent it never stopped, so each of those needs advertising.
  // 48_865 → 49_150 for the `hasPty` field #12342 added to `terminal.getStatus`
  // on develop; the tool is externally advertised, so this branch inherits the
  // 285 B on rebase rather than spending them.
  // 49_150 is develop's own measured total, not headroom: #12342's `hasPty` and
  // #12345's interrupt tools both landed while this branch was open, so it
  // inherits their bytes on rebase and spends only the 3_255 B below.
  // 49_150 → 52_500 for #12339's two wait tools, measured at 52_405 B. Almost
  // all of it is the output schemas they never advertised: 1_865 B for
  // `terminal.waitUntilIdle` and 1_366 B for the batch, against a net wait-tool
  // growth of 3_255 B.
  // Both carried a hand-written `rawOutputSchema` without `mcpOutputSchema`, so
  // `computeSchemas` produced nothing and `tools/list` published no output
  // contract at all — while the main-process short-circuit was already
  // attaching `structuredContent` on every call, with no advertised schema for
  // a client to validate it against. Turning the flag on is what closes that
  // mismatch, and the bytes are the contract itself, not decoration: the point
  // of the issue is that a reconciler cannot tell an agent that finished from a
  // session that is gone, and `trackingState` is only actionable if a generated
  // client can see it.
  // Not paid for by weakening the output schemas, whose structure is
  // AJV-validated client-side; the descriptions were tightened instead.
  // MAX_PROPERTIES_OVER_TARGET was deliberately NOT raised — `waitUntilIdle`'s
  // `terminalId` description was kept under the 160 B target instead.
  //
  // 52_500 → 54_100 for #12340's `terminal.setClientMetadata` plus the two
  // arguments it adds to `terminal.list`, measured at 54_039 B. The writer is
  // 1_126 B of the measured 1_634 — 370 B description, 542 B input schema,
  // 214 B output — and the rest
  // is the read: `includeClientMetadata` and `terminalId` on the existing
  // listing, plus the row field they return. Carrying the read there rather
  // than as a second tool is what holds the feature to one allowlist slot;
  // those two arguments are what make it opt-in and narrowable instead of
  // making every discovery call pay for records up to 2 KB each.
  //
  // Trimmed before raising, so the spend is the tool and not its prose: both
  // new property descriptions were brought under the 160 B one-clause target,
  // leaving MAX_PROPERTIES_OVER_TARGET untouched at 49.
  //
  // 54_100 → 55_900 for #12337's submission correlation, split across both
  // tools it takes to answer one question:
  //   - `terminal.sendCommand` gains an output schema it never had, so the
  //     `submissionToken` it now returns lands in validated `structuredContent`
  //     rather than only in the text body. A correlator a client has to scrape
  //     back out of prose is not a contract, and correlation is the entire
  //     point of the issue.
  //   - `terminal.getStatus` gains the `submissionToken` input and the
  //     `submission` record. Most of that record is the `phase` enum's
  //     description, and the length is load-bearing: `pty_written` is the
  //     strongest thing observable at this boundary, and a model that reads it
  //     as "the agent got it" would draw exactly the false conclusion this
  //     tracking exists to prevent.
  // Deliberately NOT funded by trimming the neighbouring `exitCode`,
  // `lastCheckResult` and `error` descriptions, which is where the ~1_500 B
  // would have to come from. Those are honesty caveats guarded by
  // `schemaDescriptions.test.ts`; spending them to buy room for a new caveat
  // trades one safeguard for another and nets nothing.
  // Re-measured at 55_850 B after #12346 landed `terminal.setClientMetadata`
  // on develop under this branch. This PR's own spend is unchanged at 1_811 B
  // over whatever develop measures; the step from 54_100 is that constant plus
  // #12346's inherited baseline, not a wider spend here.
  //
  // 55_900 → 56_400 for #12428, measured at 56_400 B. `lastOutputChangeAt` lands
  // on `terminal.getStatus` and both wait tools: 567 B, three copies of one
  // 126 B description plus the `unavailableFields` enum member. The field is the
  // whole fix. A spinner redraws for as long as a frozen turn sits there, so
  // `agentState` and `lastTransitionAt` never change, and without this a caller
  // can only tell a stalled agent from a busy one by pulling scrollback every
  // round. The description stays on all three because the name alone reads as
  // raw output time, and spinner redraws are exactly what it leaves out. It was
  // trimmed from 152 B before raising.
  //
  // 56_400 → 56_450, measured at 56_449 B. The `waitingReason` enum's `"prompt"`
  // arm used to read "empty input prompt (safe to auto-drive)". It is also the
  // classifier's fallback when nothing more specific matched
  // (`WaitingReasonClassifier`'s default branch), so a model that took the old
  // wording at face value would drive a wait it had not identified. Same
  // argument as the `pty_written` spend above: the length is the fix, because
  // the short version is the one that reads as a reassurance. Trimmed from
  // 144 B to 99 B before raising, for a net 49 B.
  //
  // 56_450 → 56_700 for #12478, measured at 56_662 B: 213 B for
  // `submission.outputChangeAfterWriteAt` on `terminal.getStatus`, most of it the
  // field's 151 B description. A submission can reach `pty_written` and be
  // dropped by an agent that has not finished starting, and a caller holding the
  // token had no way to see that the screen never moved after the Enter short of
  // pulling scrollback. The description has to say the value is an ordering and
  // not attribution, or a startup repaint reads as the agent taking the turn.
  // The tool description, at 383 of its 400 B, is untouched; what a caller
  // should do with an absent value lives in the help partials instead.
  // 56_700 → 59_650 for #12479's `terminal.readLastMessageOwned`, measured at
  // 59_609 B. Nearly all of it is the output schema, and that is the contract a
  // main-process tool has no other check on: nothing between the reader and the
  // client validates the result, so the client's AJV pass against these two
  // closed arms is what catches an `ok` missing its fields or an `unavailable`
  // carrying them. What the prose carries is what a caller would otherwise get
  // wrong — that `stopReason` is raw, that an unanswered tool call is not proof
  // the agent is waiting on it, and that `search-cap-reached` withholds an older
  // reply rather than passing it off as current. The reason and question-input
  // descriptions were trimmed before raising.
  // 59_650 → 61_350 for #12488's handback, measured at 61_306 B: a `handback`
  // argument on `terminal.sendCommandOwned` and `agent.launch`, and
  // `lastHandback` on the status entry and both wait results. The wait schemas carry only the
  // shared field description, never the per-message one, and every new
  // description sits under the 160-byte target. What stays is what a caller
  // would otherwise get wrong: that the marker is an observation rather than a
  // finish verdict, that its message is the agent's own lossy claim, that its
  // absence never means the agent is still working, and where it is refused.
  // 61_350 → 61_950 for #12496, measured at 61_940 B: `maxBytes`, `messageIndex`
  // and `cursor` on `terminal.readLastMessageOwned`, `message.nextCursor` on its
  // result, and the `message-not-found` reason. Without them an orchestrator
  // cannot reach the head of a long report or the report before a short reply,
  // and falls back to asking the agent to re-print it. The bounds are in the
  // descriptions because the wire strips `minimum`/`maximum`, and a caller that
  // misses them is refused rather than clamped. The tool description is
  // untouched.
  // 61_950 → 62_200 for #12535, measured at 62_181 B: `agentIncarnation` on
  // `terminal.getStatus`'s output. It is the only field that moves when an agent
  // exits and another is launched in the shell it left behind — `spawnedAt` is
  // the pty generation and holds, as do the pid and the restart count. A caller
  // holding an earlier reading has nothing else to tell that session from its
  // successor, and would otherwise go on addressing a conversation that ended.
  // Its description was written under the property target rather than over it.
  // 62_200 → 63_300 for #12717's `worktree.waitForPullRequest`, measured at
  // 63_298 B on top of #12745's `lastTypedInputAt`, which landed first and
  // took 285 B of the headroom — the tool's prose was cut again to absorb it
  // rather than raise past 63_300. The spend is its description, the
  // `worktreeIds`/`timeoutMs` arguments, and the output schema, since the per-worktree rows are read back as structured
  // content. `timedOut` names that detection pauses while the project is in
  // the background — without it a supervisor reads a string of expired waits
  // on a backgrounded project as "no PR yet". The property descriptions were
  // cut to the target before measuring.
  // 63_300 → 63_400 for `waitForReply`, measured at 63_355 B. An api-key
  // client has no pane to notify, so a send or launch that holds its call
  // until the agent answers and returns the reply is the only way it gets one
  // without polling; the argument pair and the `reply` output field are what
  // the external surface pays for that.
  // 63_400 → 53_100 after description trim, measured at 53_083 B.
  // 53_100 → 53_150: `agent.launch`'s `reply` is nullable and always emitted,
  // like its other fields, so a strict client never sees a missing key
  // (measured at 53_119 B).
  // 53_150 → 53_300 for #12980, measured at 53_292 B: the external hand-over
  // tools name the context-menu path a user hands a terminal over by.
  // 53_300 → 53_400 for #13045, measured at 53_361 B: `agent.launch`'s `model`
  // and `agentLaunchFlags` say they are per launch and show Codex's effort
  // flag, and the preset listing says a launch sets both without a preset.
  // Without them an empty preset list read as "no per-launch control".
  // 53_400 → 53_450 for #13130, measured at 53_431 B: the undescribed
  // `cwdOutsideWorktree` field on `agent.launch`'s result, which tells a caller
  // its cwd sits outside the worktree the pane was filed under.
  // 53_450 → 54_400 for #13382, measured at 54_387 B: `agent.launch`'s
  // `spawnStatus` names why a launch was declined and `panelLimit` carries the
  // count and limits a hard-limit refusal was judged on, and `terminal.list`
  // returns the same snapshot so an orchestrator can stay under the limit.
  // Output schemas are a hard contract; trimmed before measuring (plain
  // numbers, not `.int()`'s safe-integer bounds on every field).
  // 54_400 → 54_700 for #13496, measured at 54_686 B: the `observed` arm of
  // `terminal.readLastMessageOwned`'s output schema, which every client
  // validates a result against, so it is paid on the external surface too
  // though only an assistant ever reads another assistant's screen. Trimmed
  // to its source, text and truncation before measuring; the `generation`
  // argument on the owned send is withheld from external clients.
  // 54_700 → 55_500 for #13662's `terminal.placeOwned`: one owned tool for
  // parking a panel and bringing it back, with the three-field receipt its
  // output schema advertises so a caller can tell a move from a no-op.
  // 55_500 → 56_010 for #14017, measured at 56_005 B: the optional `restored`
  // object on each `terminal.list` row, saying when restore rebuilt the pane,
  // whether it resumed, restarted or held it, and the agent state saved before
  // the restart, so an orchestrator can tell a finished, restored session from
  // live work. Output only; its description trimmed before measuring.
  // 56_010 → 56_210 for #14122, measured at 56_205 B: `frontendAttached` on
  // each `workspace.list` row, whether a call that needs a frontend reaches one
  // there, a remote Shell's driving view included, which `hasLiveView` cannot
  // say. Output only; `slashCommands.list`'s description gave back the clause
  // its host-side form made untrue, and the field's own was trimmed first.
  // 56_210 → 57_200 for #14369's `terminal.restartOnPresetOwned`, measured at
  // 57_189 B (+984). Most of it is the tool's own contract rather than prose:
  // two required ids and a three-field result, whose `agentSessionIdCleared`
  // is what tells a caller the agent no longer has its brief.
  // 57_200 → 57_700 for #14474, measured at 57_689 B: `processes` on
  // `terminal.closeOwned`'s result, what the host saw of each closed panel's
  // process. A close trashes the panel and its agent runs on through the grace,
  // so `closedIds` alone told a cancelling caller the work had stopped. The
  // result schema is closed, so the field must be advertised or a client's
  // validator refuses the answer; its descriptions were trimmed first.
  // 57_700 → 57_850 for #16040, measured at 57_828 B (+134 over develop's
  // 57_694): `agent.launch` takes `accountId`, so a caller can launch on one of
  // the agent's accounts, chosen apart from its preset, or explicitly on the
  // CLI's default login.
  // 57_850 → 59_000 for #16189, measured at 58_949 B (+1_132 over develop's
  // 57_817): `inputLine` on `terminal.getStatus` and `terminal.getOutput`
  // results, so a caller can tell the CLI's own suggested prompt from text
  // someone typed, with the `truncated` flag its bounded text needs. Both
  // result schemas are closed, so the field must be advertised on each; its
  // descriptions were trimmed first.
  // 59_000 → 60_000 for #16187, measured at 59_928 B (+979 over develop's
  // 58_949): the owned send's receipt and the status read advertise a send held
  // for a busy worker's next prompt (its token, expiry and what became of it).
  // Both result schemas are closed, so the fields must be listed for a client's
  // validator to accept the answer, though only the global Assistant can hold
  // one; the arguments that hold and read one are withheld from this tier.
  // Descriptions were trimmed to a clause or dropped first.
  // 60_000 → 60_400 for #16210, measured at 60_367 B (+439 over develop's
  // 59_928): `output` on `terminal.getStatus`'s submission record, what
  // rendered after the caller's own send, so its answer can be read once the
  // agent has printed past it. The result schema is closed, so the field must
  // be advertised; the token argument's description was left as it was and
  // the field's own were trimmed first.
  // 60_400 → 60_600 for #16765, measured at 60_555 B (+180 over develop's
  // 60_375): `role` on `mcp.surface`'s answer, the kind of session the server
  // took the caller for, so a client that reached it under another credential
  // can see so. The result schema is closed, so the field must be advertised;
  // its description was trimmed and the tool's own left as it was.
  // 60_600 → 63_200 for #17079, measured at 63_123 B (+2_568 over develop's
  // 60_555): `agent.listAccounts` and `terminal.restartOnAccountOwned`. Most of
  // it is the listing's closed output schema, whose worktree answer names the
  // account, the step that chose it and whether presets were still loading; the
  // field descriptions were cut to a clause or dropped first.
  // 63_200 → 63_500 for #17905, measured at 63_413 B (+290 over develop's
  // 63_123): `updateInstalled` on `terminal.getStatus`, so an assistant can see
  // that a Claude Code pane drew its "Update installed" footer without reading
  // the screen. The result schema is closed, so the field must be advertised;
  // its one description was cut to a clause first.
  // 63_500 → 63_900 for #18151, measured at 63_870 B (+457 over develop's
  // 63_413): `worktree` on the close result, what git showed of a finished
  // agent's worktree when the user was asked about closing it, so the
  // assistant can report unpushed commits and uncommitted paths. The result
  // schema is closed, so the field must be advertised; it went from a
  // three-way union with per-field descriptions to one flat object with a
  // single description first.
  // 63_900 → 64_400 for #18171, measured at 64_377 B (+507 over develop's
  // 63_870): `restored` on `terminal.getStatus`, so a watcher can tell a pane
  // restore held, which has no process yet, from a missing or idle one. The
  // result schema is closed, so the field must be advertised; it reuses
  // `terminal.list`'s schema and description, and the neighbouring descriptions
  // that name the held case (`hasPty`, `exitCode`, `error`) net to 3 B less.
  // 64_400 → 64_500 for #18178, measured at 64_497 B (+120 over develop's
  // 64_377): `holdOnRestart` on `agent.launch`, so a one-shot worker can be
  // launched already held on restart instead of resuming into its finished
  // conversation. Its description was cut to a clause first.
  // 64_500 → 64_700 for #18170, measured at 64_606 B (+109 over develop's
  // 64_497): `approvalKind` on `terminal.getStatus`, so a caller can tell a
  // CLI's folder-trust prompt from a tool approval without reading the screen.
  // The result schema is closed, so the field must be advertised; its one
  // description was cut to a clause first.
  // 64_700 → 65_500 for #18407, measured at 65_445 B (+746 over develop's
  // 64_699): `creationHeldBy` on `terminal.list` and `terminal.getStatus`,
  // whose Assistant conversation holds each pane's creation record, so the
  // global Assistant can route a close to the lane that can make it. Main adds
  // it only for Assistant callers, but the result schemas are closed and shared
  // across tiers, so it is advertised on both; it is one flat object rather than
  // a union, its kinds were shortened and its description cut to a sentence.
  // 65_500 → 65_900 for #18463, measured at 65_815 B (+370 over develop's
  // 65_445): `worktree.list`'s `branch`, `offset`, `limit` and
  // `setFingerprint`, so a caller can page a project whose worktrees overflow
  // one response and prove a branch has none in one call. Its description was
  // cut by 4 B while gaining how to continue.
  // 65_900 → 66_200 for #18466, measured at 66_103 B (+288 over develop's
  // 65_815): `agent.listAvailable` says when the CLI check it reports ran
  // (`checkedAt`) and takes `recheck`, which waits for a new check after an
  // install, with `recheckError` when that fails. Two views of one host could
  // otherwise report opposite results, both complete, with nothing to tell which
  // was current. The result schema is closed, so both fields are advertised; a
  // `done`/`failed` enum was dropped and the descriptions cut first.
  // 66_200 → 66_300 for #18511, measured at 66_226 (+123 over 66_103):
  // `usageLimitObservedAt` on `terminal.getStatus` and both idle waits, with
  // no field description.
  const MAX_EXTERNAL_PAYLOAD_BYTES = 66_300;
  // 190_000 → 192_700 for the same 2_048 B the external half above pays for.
  // Every byte #11909 spends sits on an externally advertised tool, so both
  // totals moved by the identical amount. Only this one needed the ratchet
  // raised: #11908's seven in-app tools had already taken the cohort to
  // 189_743, leaving 257 B of headroom that #11909 could not fit under.
  // 192_700 → 193_100 for #12091's `git.fetch`. In-app only — it is deliberately
  // absent from the external tier, which is why the external ceiling above did
  // not move. Its 151 B description sits well under the per-tool ceiling; the
  // rest is the `withWorktreeLocation` schema every git tool already carries.
  // 193_100 → 195_000 for #12123's `terminal.killBatch`. In-app only, so the
  // external ceiling again does not move. Most of its cost is the output schema:
  // the tool exists to tell five per-target outcomes apart — destroyed,
  // deselected by the approver, already gone, newly busy, teardown errored — and
  // a caller that cannot distinguish them will retry the ones a human just
  // refused, or the irreversible kills it was never told about. Naming them is
  // the tool, not decoration on it.
  // 195_000 → 202_700 for the forge read contracts and worktree readiness. Three
  // spends, all output schemas:
  //   - `forge.getPRs`, the plural lookup that removes the observed one-call-per-
  //     number fan-out. Its cost is per-number `status`, which is the whole
  //     point: `not_found` and `unresolved` are different answers, and a caller
  //     that conflates them closes work that exists.
  //   - `forge.getPR`, which now wraps its result as `{ pr }` so it can advertise
  //     an output schema at all — a top-level nullable emitted `anyOf`, which
  //     `buildToolOutputSchema` drops, so the tool advertised nothing.
  //   - `worktree.waitUntilReady` plus the `setupState` every worktree row now
  //     carries. Creation returns when git does, and nothing on this surface
  //     could previously say whether setup had finished.
  // In-app only — none of the three is on the external tier, which is why the
  // external ceiling above moves for a different reason and by a different
  // amount.
  // 202_700 → 203_000 for `worktree.create`'s output schema. Its result was a
  // bare `z.string()` worktree id, which `buildToolOutputSchema` drops for not
  // being object-rooted — so the tool advertised nothing at all. It is now
  // `{ worktreeId, branch }`, which is also what lets a caller learn the branch
  // the host actually landed on after collision recovery instead of assuming
  // the one it asked for.
  // 203_000 → 204_400 for the same closed union arms, plus the `forge.getPRs`
  // output schema becoming a discriminated union. That one repeats `number` and
  // `status` across three branches, and the repetition is the contract: with
  // `pr` and `reason` as independent optionals the advertised schema accepted
  // `{status:"found"}` with no PR and `{status:"not_found"}` carrying one —
  // contradictions a strict client would have validated as fine.
  // 204_400 → 204_685 for the same 285 B: `terminal.getStatus` sits on both
  // tiers, so the cohort total moved by the identical amount.
  // 204_685 → 207_900 for the same two output schemas as the external ceiling
  // above. Both wait tools are on the external tier, so both totals take the
  // identical spend; the two ceilings move by different amounts only because
  // they had different headroom to begin with, not because anything was trimmed
  // from one and not the other.
  // Measured at 207_890 B — the same 3_255 B on top of develop's 204_635.
  //
  // 207_900 → 209_600 for the same #12340 additions, measured at 209_524 B —
  // the identical 1_634 B, because every tool it touches is on both tiers. On
  // this branch alone the feature fitted under 204_400 with 5 B to spare, the
  // difference being one redundant word in the tool description. #12338,
  // #12342, #12343 and #12345 have all landed on develop since and spent that
  // window, so the cohort now carries the same additions as a raise rather
  // than absorbing them.
  //
  // 209_600 → 211_400 for #12337, measured at 211_335 B. Both tools are on the
  // external tier, so this total moves by the same 1_811 B as the external one
  // above and was re-measured over #12346's landing; it needs no separate
  // justification beyond the entry above.
  //
  // 211_400 → 212_000 for #12354's `forge.openRepo`, measured at 211_981 B. In-app
  // only — no forge tool is on the external tier — so the external ceiling above
  // does not move. The spend is its 168 B description plus the
  // `withProjectLocation` schema every project-scoped forge open action already
  // carries, and the tool is on this surface at all because every forge action has
  // to be reachable by the in-app assistant (`tierAuth.test.ts`).
  //
  // 212_000 → 214_000 for #12407's `terminal.sendCommandOwned` and
  // `terminal.injectOwned`, measured at 213_924 B — 1_943 B over the 211_981 B
  // before them. They sit on the action tier beside the unscoped pair, which the
  // assistant keeps, so this cohort carries both: 557 B of description, 659 B
  // of input schema and 727 B for the submission's output schema, repeated
  // rather than trimmed because the owned tool returns the delegate's receipt
  // and a client needs the `submissionToken` in validated structured content to
  // check delivery at all. The external ceiling above does not move — there the
  // owned pair replaced the unscoped one.
  //
  // 214_000 → 214_300 for #12450, measured at 214_286 B. Terminal tails are now
  // fitted under the 50 KiB response budget instead of being cut into unparseable
  // JSON, so fewer lines can come back than were asked for, and the only way a
  // caller can tell is the output schema: `terminal.getStatus` gains
  // `recentOutputTruncated` and both `truncated` flags say what cut the tail.
  // Without that a short answer reads as a quiet terminal, which is the
  // misreading the issue was filed over. Both tools are on the external tier,
  // which absorbed the same spend inside its existing headroom.
  //
  // 214_300 → 214_900 for #12428, measured at 214_853 B: the same 567 B as the
  // external ceiling above, since all three tools are on both surfaces.
  //
  // 214_900 → 214_950 for the `waitingReason` `"prompt"` rewording, measured at
  // 214_902 B: the same 49 B as the external ceiling above, on one tool.
  //
  // 214_950 → 215_150 for #12478, measured at 215_115 B: the same 213 B as the
  // external ceiling above, since `terminal.getStatus` is on both surfaces. Both
  // figures were re-measured on top of #12477's `waitingReason` rewording, which
  // landed on develop first and is included in them.
  // 215_150 → 218_100 for #12479, measured at 218_062 B: the same tool as the
  // external raise above, carried at the workbench floor for the subset
  // invariant — the external surface may not reach past the assistant's.
  // 218_100 → 219_950 for #12488, measured at 219_927 B: the external raise
  // above plus the same argument on `terminal.sendCommand`, which is in-app
  // only.
  // 219_950 → 220_600 for #12496, measured at 220_561 B: the same spend as the
  // external raise above, on a tool that is on both surfaces.
  // 220_600 → 226_350 for #12491's four terminal-watch tools, measured at
  // 226_301 B. In-app only — an api-key client has no pane to wake, so the
  // external ceiling above does not move. The spend is 1_101 B of description,
  // the watch arguments, and output schemas for all four: the observations and
  // the wake's standing are read back as structured content, and a client that
  // validates it needs the schema to accept it at all. Their property
  // descriptions were cut to the target before measuring.
  // 226_350 → 226_600 for #12535, measured at 226_541 B: the same spend as the
  // external raise above, on a tool that is on both surfaces.
  // 226_600 → 227_300 for #12611's `plugin.reloadPanel`, measured at 227_263 B.
  // In-app only, on the action tier, so the external ceiling above does not
  // move. The spend is its 257 B description, the `panelId` argument, and the
  // output schema: the scheduling outcome is read back as structured content.
  // 227_300 → 133_800 for the core/full split, measured at 133_792 B across 79
  // tools (227_075 B across 181 before it). The workbench/action/system ladder
  // became two tool sets, and every tool on neither — git, forge writes and the
  // `forge.open*` family, file reads, portal, theme and settings writes, session
  // bookmarks, the recipe editor, fleet arming and the bulk kills — is off MCP
  // entirely, so the cohort is the `full` set plus the owned twins an agent pane
  // is served in place of the unscoped ids. Lowered rather than left: 93 KB of
  // headroom would let the surface grow back to its old size without a single
  // raise having to be argued. The external ceiling above does not move — that
  // list is unchanged.
  // 133_800 → 129_800 for terminal notices, measured at 129_791 B across 76
  // tools. The four watch tools and their output schemas left MCP; in their
  // place are `terminal.notifyWhenIdle` on core and a `notify` argument on the
  // three submit paths. The external ceiling above does not move: an api-key
  // client has no pane to notify, so `notify` is not advertised to it.
  // 129_800 → 132_000 for the three batch tools, measured at 131_984 B. As
  // with the description total, `terminal.sendKeys(Owned)` and `replyLines`
  // were fitted under the old ceiling by trimming; the batch tools replace a
  // call per participant per round, so a four-agent vote costs 4 calls
  // instead of 12. They carry no output schema, which keeps each near 700 B.
  // The external ceiling does not move.
  // 132_000 → 135_000 for `waitForReply`, measured at 134_866 B: the argument
  // pair on the three single send/launch tools and the two batches, and the
  // `reply` field on three output schemas. It replaces the notice-then-read
  // round trip — or Codex sleeping and polling, as a live run did — with one
  // call that returns every reply, which is what makes a vote or a fan-out
  // two calls instead of a dozen.
  // 135_000 → 113_400 after description trim, measured at 113_320 B.
  // 113_400 → 113_900 for #12882's `diagnostics.openReview` on core, measured
  // at 113_882 B: its description and the `sections` field note that an
  // unlisted section starts unchecked, which a caller guessing keys needs.
  // 113_900 → 114_150 for #12980, measured at 114_105 B: the six hand-over
  // tools name the context-menu path a user hands a terminal over by.
  // 114_150 → 114_200 for #13045, measured at 114_174 B: the same launch and
  // preset prose as the external ceiling above.
  // 114_200 → 114_250 for #13070, measured at 114_205 B: the undescribed
  // `mergeState` field on the forge PR and linked-PR results.
  // 114_250 → 114_300 for #13130, measured at 114_275 B: the same
  // `cwdOutsideWorktree` field as the external ceiling above.
  // 114_300 → 114_600 for #13202, measured at 114_598 B: `notify` and
  // `replyLines` say a notice now carries the handback summary in place of the
  // screen, and that setting `replyLines` brings the screen back.
  // 114_600 → 116_300 for #11158's `host.switch` and `project.openOnHost` on
  // full, measured at 115_487 B: their trimmed descriptions and the `hostId`,
  // `newWindow`, `projectId` and `worktree` arguments. In-app only, so the
  // external ceiling above does not move.
  // 116_300 → 118_600 for #13335's `assistant.getInbox` and `assistant.reply`,
  // measured at 118_560 B: their descriptions, arguments and output schemas,
  // which are a hard contract for the provenance and fenced body each message
  // carries. Offered only to an enrolled lane's assistant, so the external
  // ceiling above does not move.
  // 118_600 → 130_500 for #13336's six `host.*` hub messaging tools, measured at
  // 130_478 B. Most of it is their output schemas, a hard contract: every
  // result names its outcome (opted out, disconnected, too old, ambiguous, ...)
  // beside nullable observations, and four carry the same task view. Trimmed
  // before measuring: no result repeats the hostId it was called with, and the
  // task view drops what its other fields imply. Offered only to this Shell's
  // enrolled hub while a host exists, so the external ceiling above does not move.
  // #13338: assistant.sendMessage and the inbox's sent view, for a lane a
  // remote Shell enrolled; also off the external surface.
  // 132_700 → 133_200 for the swarm manager (#13392), measured at 133_159 B:
  // `host.listAssistants` returns the host's projects, each with its
  // assistants' slot, agent, generation and availability, and `host.list`'s
  // lanes name their project and agent. Output schemas are a hard contract.
  // Offered only to this Shell's hub, so the external ceiling does not move.
  // 133_200 → 134_700 for `host.startAssistant` (#13392), measured at 134_648 B:
  // its description, the project, agent and startNew arguments, and an output
  // schema of the shared outcome fields beside the enrolled assistant's slot,
  // agent, generation, availability and whether it was opened. Hub only.
  // 134_700 → 136_850 for `host.readQuota` (#13392), measured at 136_786 B:
  // its description, the hostId argument, and an output schema of the shared
  // outcome fields beside the host's Codex reading as Codex reports it (each
  // window's percent used, length and reset, or why there is none) and when
  // this Shell received it. Hub only, so the external ceiling does not move.
  // 136_850 → 137_300 for `worktree.setLabelColor` (#13408), measured at
  // 137_269 B: its description, the worktreeId and color arguments, and no
  // output schema. Full tier only, so the external ceiling does not move.
  // 137_300 → 137_800 for `worktree.setCustomTitle` (#13409), measured at
  // 137_767 B: its description, the worktreeId and title arguments (the title's
  // field text carries the 80-character limit the wire schema cannot), and no
  // output schema. Full tier only, so the external ceiling does not move.
  // 137_800 → 138_200 for `plugin.capturePanel` (#13384), measured at
  // 138_143 B: its description, the panelId argument, and no output schema —
  // the image travels as an MCP image block, not structured content. Full tier
  // only, so the external ceiling does not move.
  // 138_200 → 139_100 for #13382, measured at 139_096 B: the same `agent.launch`
  // decline reason and `panelLimit` snapshot as the external ceiling above.
  // 139_100 → 139_850 for `agent.listModels` (#13437), measured at 139_845 B:
  // its description, the optional agentId, and the output schema — per-agent
  // rows of model id and name, nothing more. The assistant prompt no longer
  // names model ids, so this is how one the user names becomes an id. In-app
  // only, so the external ceiling does not move.
  // 139_850 → 141_100 for `project.runCommand` (#13495), measured at 141_068 B:
  // its description, the projectId, command, cwd and timeoutMs arguments, and
  // an output schema of exit code, signal, timing, termination flags and the
  // scrubbed output tail. Assistant at full only, so the external ceiling does
  // not move.
  // 141_100 → 142_800 for `host.call` (#13493), measured at 142_767 B: its
  // description, the host, project, tool, arguments and callId, and an output
  // schema of the shared outcome fields beside the callId and the host tool's
  // own answer, kept to whether it failed, its structured half and its text,
  // never a copy of each wrapped tool's schema. It is what lets one connection
  // reach every host's tools rather than a server entry or a `host` argument
  // per tool, each of which would cost the whole surface again. `host.list`
  // grows by the per-host control flag. Offered to this machine's assistant
  // only, so the external ceiling does not move.
  // 142_800 → 129_000 for #13496, measured at 128_980 B: the inbox goes —
  // `assistant.getInbox`, `assistant.reply`, `assistant.sendMessage` and the
  // seven `host.*` messaging tools — for `assistant.list`, `assistant.start`,
  // `agent.readQuota`, the `generation` on both sends and the `observed`
  // reply arm, with `host.list` naming each controlled host's projects
  // instead of its lanes.
  // 129_000 → 129_800 for #13662's `terminal.placeOwned`, the same cost the
  // external ceiling above pays; it carries no unscoped twin to remove.
  // 129_800 → 129_830 for #13742, measured at 129_814 B: the `ssh` target a
  // ready resource status may report, in `worktree.resource.status`'s output.
  // 129_830 → 130_130 for #13806, measured at 130_111 B: the `pluginChecks`
  // list in `worktree.reviewReadiness`'s output, a separate attributed array
  // so the closed item id set stays closed. Output only, so the external
  // ceiling does not move.
  // 130_130 → 130_630 for #14017, measured at 130_623 B: the same `restored`
  // object the external ceiling above pays for. The plugin-only hold action it
  // ships with is hidden from MCP and costs nothing here.
  // 130_630 → 131_000 for #14122, measured at 130_990 B: the same
  // `workspace.list` field the external ceiling above pays for, and its twin on
  // each project `host.list` names, null when a host doesn't say.
  // 131_000 → 134_500 for `host.ensureProject` (#14140), measured at
  // 134_486 B: its description, the host, worktree, worktreePath, copy and
  // accept arguments, and an output schema of the shared outcome fields beside
  // one answer: the project made ready (its ids, path, worktree, how it got
  // there, what stayed on this machine and which recipes weren't run), the
  // questions for the person with the copies they choose between, or that it
  // is still working. Offered to this machine's assistant only, so the
  // external ceiling does not move.
  // 134_500 → 137_400 for #14160, measured at 137_349 B: `host.list`'s optional
  // `includeAgents` / `projectId` arguments and the typed agent directory each
  // host entry may carry. The external ceiling does not move; `host.list` is
  // an assistant-only tool.
  // 137_400 → 137_600 for #14086, measured at 137_581 B: the raw Linux readings
  // (`memoryPressureSomeAvg10`, `temperatureCelsius` and its zone, `metricsScope`)
  // on each `host.list` load, which replace the invented bands a Linux host no
  // longer sends. Optional and output only; no external tool lists hosts.
  // 137_600 → 138_700 for #14168, measured at 138_586 B (+1_005): the capacity
  // facts `host.list` now carries per host (cores, memory, age, platform), each
  // flat and null when unmeasured, in place of a composite score.
  // 138_700 → 141_400 for `host.settings` (#14167), measured at 141_370 B
  // (+2_784): its description, the operation, hostIds, keys, patch and ticket
  // arguments (the patch one value per named setting, so nothing else can be
  // asked for), and an output schema of the shared outcome fields, the ticket,
  // and each host's outcome with the values read and proposed. Offered to this
  // machine's assistant only, so the external ceiling does not move.
  // 141_400 → 142_200 for #14165, measured at 142_191 B (+821): the Daintree
  // confirmations an assistant's calls wait on and its terminal notices, on
  // each live assistant `host.list` names, so the global assistant reads the
  // same decisions Canopy shows. Output only, and the notice delivery is its
  // status alone; no external tool lists hosts.
  // 142_200 → 142_350 for #14240, measured at 142_318 B (+127): `host.call`'s
  // optional `newCallId`, the caller's own id for a first send, so a write
  // whose whole answer was lost can still be resent under it. Assistant-only,
  // so the external ceiling does not move.
  // 142_350 → 143_330 for the same tool, measured at 143_314 B, carried
  // in-app for the external⊆in-app invariant.
  // 143_330 → 143_530 for #14444, measured at 143_512 B (+198): `host.call`'s
  // optional `throwaway` target, the second kind a call may name instead of a
  // projectId, with the six tools it takes. Assistant-only, so the external
  // ceiling does not move.
  // 143_530 → 145_830 for #14461, measured at 145_808 B (+2_296): each
  // `host.list` entry's observed link flags, the build its handshake named and
  // the CLIs its summary lists, so a host that is down says how. Output only,
  // and `host.list` is assistant-only, so the external ceiling does not move.
  // 145_830 → 146_860 for #14457, measured at 146_841 B (+1_033): `host.list`'s
  // optional `hostId`, `projectQuery` and `projectCursor` arguments and each
  // host's `projectInventory` (whether its page is the whole list, the total,
  // offset and omitted count, the next cursor and whether the list changed), so
  // a page of 50 can no longer pass for a whole list. Assistant-only, so the
  // external ceiling does not move.
  // 146_860 → 151_050 for `host.watch` (#14463), measured at 151_008 B
  // (+4_167): its description, the operation, hostId, link and capacity
  // conditions, expiry, note and watchId arguments, and an output schema of the
  // shared outcome fields, each watch's condition, status, timestamps and
  // notice delivery, and the host as observed (link, last seen, the sample's
  // time and the three figures a watch reads), so a notice is evidence rather
  // than a verdict. Assistant-only, so the external ceiling does not move.
  // 151_050 → 151_340 for #14462, measured at 151_316 B (+308): each host
  // load's `receivedAt` and `staleReason`, and `ageMs` now nullable, so a
  // sample's age is bounded without comparing clocks and an unbounded one
  // says so. Output only, and `host.list` is assistant-only, so the external
  // ceiling does not move.
  // 151_340 → 152_850 for #14474, measured at 152_839 B: the same
  // `processes` field on `terminal.close`, `terminal.closeOwned` and
  // `terminal.closeAll`, which share one result schema, and a clause on
  // `terminal.closeMany` saying its results carry it.
  // 152_850 → 152_910 for #14448, measured at 152_899 B (+60): `canopyModel`
  // joins the host settings an assistant may read and change, so its name sits
  // in the keys it reads, the patch it previews and the settings it gets back.
  // 152_910 → 152_980 for #14550, measured at 152_971 (+61): each
  // `terminal.sendCommandMany` item takes the `generation` an assistant send
  // needs, with a clause on `sends` saying so.
  // 152_980 → 153_235 for #14548, measured at 153_225 B (+254 over #14550's
  // 152_971): `generation` joins `terminal.sendKeys` and its owned twin, so an
  // assistant can press keys in another assistant's run.
  // 153_235 → 153_350 for #14551, measured at 153_339 B (+114 over #14548's
  // 153_225): `terminal.interruptOwned` takes `generation` too, so the global
  // Assistant interrupts the run it read; the shared description got shorter.
  // 153_350 → 153_540 for #14570, measured at 153_535 B (+193 over develop's
  // 153_342): `host.switch` takes `projectId` and `terminalId`, so another
  // host's waiting notice lands on the agent's terminal. In-app only, so the
  // external ceiling does not move.
  // 153_540 → 154_070 for #15270, measured at 154_060 B: `terminal.startHeld`
  // joins the full tier beside `terminal.restart`, so an assistant that finds a
  // held pane starts it in place instead of launching a replacement. In-app
  // only, so the external ceiling does not move.
  // 154_070 → 160_850 for #15399, measured at 160_846 B (+6_786):
  // `forge.listIssueComments` (1_145 B), `forge.getPRs` (3_816 B) and
  // `forge.getChecks` (1_825 B) join core with the five forge reads that moved
  // down from full, so the default assistant reads a whole issue thread,
  // several agents' PRs in one call, and which check failed. In-app only, so
  // the external ceiling does not move.
  // 160_850 → 162_140 for #15728, measured at 162_132 B: `terminal.waitForExit`
  // joins core beside the closes, so a caller waits, bounded, for its closed
  // panes' processes to exit (and can end their trash grace early) instead of
  // polling a status that forgets them when the trash lets them go. In-app
  // only, so the external ceiling does not move.
  // 162_140 → 168_780 for #15738, measured at 168_746 B (+6_614):
  // `agent.launchInNewWorktree` takes a managed worktree's source and every
  // argument `agent.launch` takes, with the same descriptions, plus its setup
  // budget, so one call starts a unit of work on a host with no window instead
  // of four. The launch fields are repeated rather than summarised because
  // they carry the warnings (credentials in `env`, what `excludeFromPersistence`
  // hides) a caller needs at the point of use. Core only, so the external
  // ceiling does not move.
  // 168_780 → 169_340 for #15737, measured at 169_306 B: `worktree.retireOwned`
  // joins core beside the owned delete, so retiring a finished worktree is one
  // call instead of a status read, two listings, a close, a wait and the
  // delete. No output schema, like the owned delete. In-app only, so the
  // external ceiling does not move.
  // 169_340 → 172_900 for #16047, measured at 172_872 B (+3_566): the user-preset
  // create, edit and remove join core, so an assistant asked to set a preset up
  // writes it the way Settings does instead of dropping files into a repository.
  // Most of it is the preset's own fields, each described once, which a caller
  // has to know to write one. No output schemas: each answers an id and a name,
  // and a removal whether the agent default went with it. In-app
  // only, so the external ceiling does not move.
  // 172_900 → 173_000 for #16096, measured at 172_992 B (+120 over develop's
  // 172_872): `terminal.revealOwned` takes `generation`, so the global
  // Assistant shows the person the run it read. Withheld from external
  // clients like the steer's, so the external ceiling does not move.
  // 173_000 → 174_200 for #15727, measured at 174_160 B (+1_168):
  // `agent.readQuota` answers the latest Claude Code usage-limit message per
  // limit beside Codex's reading, so an orchestrator holding a weekly-limit
  // policy reads it in one call instead of scraping a throwaway pane's
  // `/usage`. Nearly all of it is the output schema: each reading's printed
  // limit, what it said, its reset and the pane and time it showed, with the
  // label that it isn't a live account reading. Assistant-only, so the
  // external ceiling does not move.
  // 174_200 → 174_500 for #16040, measured at 174_433 B (+268 over develop's
  // 174_165): `agent.launch`'s `accountId`, carried in-app for the
  // external⊆in-app subset invariant.
  // 174_500 → 174_700 for #16133, measured at 174_599 B (+166 over develop's
  // 174_433): the user-preset create and edit take `accountId`, so an
  // assistant pins the account a preset launches on the way Settings does.
  // In-app only, so the external ceiling does not move.
  // 174_700 → 176_000 for #16170, measured at 175_922 B (+1_323 over develop's
  // 174_599): `host.bringBack`, so an assistant can try to bring back a host
  // whose link is down instead of only waiting for it. Nearly all of it is the
  // output schema, the host tools' outcome envelope plus what the attempt
  // observed (its end, the wake, whether ssh got in and a start went, ssh's
  // own words). Assistant-only, so the external ceiling does not move.
  // 176_000 → 177_900 for #16188, measured at 177_818 B (+1_852 over develop's
  // 175_966): `host.watch` on agents, so the global Assistant arms one watch
  // for an approval or question on any host instead of polling every project.
  // Most of it is the arm's answer: the agents already waiting, each with the
  // host, project, worktree, both run generations, reason and host-clock time,
  // and how each host is heard. Assistant-only, so the external ceiling does
  // not move.
  // 177_900 → 179_000 for #16189, measured at 178_950 B (+1_132 over
  // develop's 177_818): the same `inputLine` result field as the external
  // ceiling's raise, carried in-app for the external⊆in-app subset invariant.
  // 179_000 → 185_600 for #16191, measured at 185_534 B (+6_584 over develop's
  // 178_950): `host.status`, one read of agents' status across projects and
  // hosts in place of a `host.call` per project. 5_354 B of it is the output
  // schema, which carries a status entry's own field descriptions: the global
  // Assistant is never offered `terminal.getStatus`, so this is where it learns
  // what `lastTypedInputAt`, `agentIncarnation` or `inputLine` mean. The entry
  // leaves out `submission`, which no token here asks for. Assistant-only, so
  // the external ceiling does not move.
  // 185_600 → 188_300 for #16187, measured at 188_212 B (+2_678 over develop's
  // 185_534): the global Assistant can hold a send for a busy worker's next
  // prompt. `whenBusy` and `queueTtlSeconds` on the owned send,
  // `queuedSendToken` on the status read, the held fields on both results, and
  // `terminal.cancelQueuedSend` to withdraw one, whose answer is the held
  // record. The record is the larger part, listed on the status read and the
  // cancel because both results are closed. The external share is the raise
  // above.
  // 188_300 → 188_800 for #16210, measured at 188_716 B (+439 over develop's
  // 188_277): the same submission `output` field as the external ceiling's
  // raise, carried in-app for the external⊆in-app subset invariant.
  // 188_800 → 190_300 for #16341, measured at 190_238 B: the global Assistant can
  // reopen an exited agent after a restart instead of a person relaunching each
  // one. `agent.resumeOwned` and its refusal reasons, plus `closedBy` and
  // `terminal` on the session records, which is how it tells a session the person
  // closed from one that died. Off the external surface, so that ceiling doesn't
  // move.
  // 190_300 → 190_450 for #16335, measured at 190_417 B (+179 over develop's
  // 190_238): `canopy.openWindow`, so an assistant can open Canopy's own window.
  // It takes no arguments, so nearly all of it is the description. Assistant-only,
  // so the external ceiling does not move.
  // 190_450 → 190_950 for #16410, measured at 190_937 B (+520 over develop's
  // 190_417): `assistant.list` names this machine's global Assistant, so a
  // project's assistant can raise something with it. Nearly all of it is the
  // `global` entry on the listing's closed output schema: its terminal, run
  // generation and observed state. Assistant-only, so the external ceiling does
  // not move.
  // 190_950 → 193_000 for #16763, measured at 192_923 B (+1_986 over develop's
  // 190_937): `assistant.resume`, so an assistant can reopen a stopped lane's
  // kept conversation, with the same closed output schema `assistant.start`
  // answers with, and `keptSlots` on the listing's output schema so a kept slot
  // is never read as vacant. Assistant-only, so the external ceiling does not move.
  // 193_000 → 193_200 for #16765, measured at 193_103 B (+180 over develop's
  // 192_923): the same `role` the external half above pays for, on a tool both
  // surfaces list, so both totals moved by the identical amount.
  // 193_200 → 195_000 for #17091, measured at 194_985 B (+1_869 over develop's
  // 193_116): the four `project.links.*` tools, so the Assistant can keep a
  // project's launchpad links. Only the listing advertises an output schema;
  // the writes answer with the same link without advertising it, and their
  // argument descriptions were trimmed first. Assistant-only, so the external
  // ceiling does not move.
  // 195_000 → 199_400 for #17079, measured at 199_336 B (+4_357 over develop's
  // 194_979): the 2_568 B the external half above pays for, plus
  // `agent.addAccount`, in-app only, whose rows each carry an agent, a name and
  // a create-or-existing folder, and whose closed output schema reports every
  // row's outcome.
  // 199_400 → 200_000 for #17905, measured at 199_916 B (+580 over develop's
  // 199_336): the same `updateInstalled` the external half above pays for, on
  // `terminal.getStatus` and on the host status read, whose terminal rows
  // extend the same entry schema. Both are in-app; only the first is external.
  // 200_000 → 201_300 for #17908, measured at 201_212 B (+1_296 over develop's
  // 199_916): `terminal.applyClaudeUpdateOwned`, so an assistant can apply a
  // Claude Code update. Most of it is the closed output schema, which says
  // whether `/restart` went in, why not, and Claude's refusal line as drawn;
  // its descriptions were trimmed first. In-app only, so the external ceiling
  // does not move.
  // 201_300 → 202_700 for #18151, measured at 202_585 B (+1_371 over develop's
  // 201_214): the same `worktree` the external half above pays for, on each of
  // the three tools that answer with the close result (`terminal.close`,
  // `terminal.closeOwned` and `terminal.closeAll`).
  // 202_700 → 204_300 for #18154, measured at 204_229 B (+1_644 over develop's
  // 202_585): `host.watch` on plugins' notifications for an assistant. Most of
  // it is the closed output schema, which names each notification an arm hands
  // over and the one a read returns, with its text; the argument descriptions
  // were trimmed first. In-app only, so the external ceiling does not move.
  // 204_300 → 205_300 for #18171, measured at 205_243 B (+1_014 over
  // develop's 204_229): the same `restored` the external half above pays for,
  // on `terminal.getStatus` and on the host status read, whose terminal rows
  // extend the same entry schema.
  // 205_300 → 206_000 for #18178, measured at 205_931 B (+688 over develop's
  // 205_243): the same `holdOnRestart` the external half above pays for, on
  // `agent.launch` and on `agent.launchInNewWorktree`, whose arguments extend
  // the launch's, plus `terminal.setHoldOnRestartOwned`, in-app only, so an
  // Assistant can hold a worker it launched after the fact. Its descriptions
  // were trimmed first.
  // 206_000 → 206_500 for #18170, measured at 206_414 B (+483 over develop's
  // 205_931): the same `approvalKind` the external half above pays for, on
  // `terminal.getStatus` and the reads that extend its entry (the host status
  // read among them), `terminal.notifyWhenIdle`'s answer, and `host.watch`'s
  // agents and the agent directory it lists. Each
  // result schema is closed, so the field must be advertised; only the status
  // and notify fields carry the one short description.
  // 206_500 → 207_200 for #18197, measured at 207_198 B (+846 over develop's
  // 206_352): `host.startAgentSignIn`, in-app only. Half of it is the closed
  // outcome schema every host tool answers in; the description and the one
  // field description were trimmed twice first.
  // 207_200 → 210_100 for #18258, measured at 210_004 B (+2_806 over develop's
  // 207_198): `host.sshHostKeys`, in-app only. Most of it is the closed output
  // schema, which carries each sshd listener's keys, the gaps the Host named
  // and the trust behind the link; the Host's four no-keys answers share one
  // arm, output-only bounds and patterns were dropped, and the description was
  // trimmed first.
  // 210_100 → 210_200 for #18280, measured at 210_161 B (+63 over develop's
  // 210_098): `assistant.list`'s `self.role`, the side a global session is on.
  // A global caller's other session reuses the `global` field rather than a
  // schema of its own, and the field carries no description.
  // 210_200 → 210_500 for #18343, measured at 210_417 B (+220 over develop's
  // 210_197): `terminal.getStatus`'s `heardBy`, the Assistant that hears a
  // worker unasked, counted twice across the cohort. The result
  // schema is closed, so the field must be advertised; it is one nullable
  // string, and its description was cut to a clause to keep the third-party
  // surface inside its own budget.
  // 210_500 → 210_700 for #18355, measured at 210_648 B (+231 over develop's
  // 210_417): `host.list`'s `driver`, who has control of each project for the
  // Shell asking, so an Assistant can tell its own Shell's control from a
  // window on the host. In-app only. The result schema is closed, so the field
  // must be advertised; its description was cut to the five values first.
  // 210_700 → 211_400 for #18358, measured at 211_307 B: `assistant.forget`, a
  // tool of its own with closed args and result schemas, and `keptSlots`'
  // `hasConversationId` on `assistant.list`, which says why a kept slot's resume
  // is refused. In-app only; both descriptions were trimmed first.
  // 211_400 → 212_500 for #18407, measured at 212_426 B (+1_119 over develop's
  // 211_307): the same `creationHeldBy`, counted three times across the cohort
  // since `host.status` carries the status row too.
  // 212_500 → 213_100 for #18415, measured at 213_063 B (+637 over develop's
  // 212_426): `assistant.keepPreference`, a tool of its own with closed args and
  // result schemas, so an Assistant can keep what the person asked it to
  // remember for its later sessions. In-app only; its description and field
  // descriptions were trimmed first.
  // 213_100 → 213_700 for #18463 and #18475: #18463's `worktree.list` paging
  // arguments (+370 over 213_063, measured 213_433) plus #18475's `host.list`
  // `sampleLocalLoad` (+157 on its own base), so an Assistant can ask for one
  // bounded reading of this machine when nothing is sampling it, and the `load`
  // description saying a local null means exactly that. Expected near 213_590;
  // the ceiling leaves slack for the two not being exactly additive.
  // 213_700 → 214_000 for #18466: `agent.listAvailable` recheck fields, +288 B
  // measured on its own base (213_433 → 213_721); added to this ceiling's
  // expected ~213_590 that is ~213_880.
  // 214_000 → 215_100 for #18494, measured at 215_029: `host.reviewTrash`, a
  // global-only tool with closed args (each run's project, terminal and
  // incarnation, bounded) and the shared outcome result, so the global
  // Assistant can hand agents to the person's Trash review. In-app only; its
  // description and field descriptions were trimmed first.
  // 215_100 → 215_500 for #18511, measured at 215_439 (+410 over 215_029):
  // `usageLimitObservedAt` on `assistant.list`'s entries, self and global
  // pointer, `terminal.getStatus`, both idle waits, and `host.list` agent
  // entries, so an Assistant sees a pane stopped on a usage limit without
  // reading its screen. Advertised with no field description, which would
  // have cost ~700 more.
  const MAX_COHORT_PAYLOAD_BYTES = 215_500;

  const wireBytes = (t: WireTool) => t.descriptionBytes + t.paramsBytes + t.outputBytes;

  it("keeps the third-party client surface within budget", async () => {
    const tools = await surface();
    // Measured as an api-key client receives it: arguments that need a pane of
    // the caller's own are not advertised to that tier.
    const total = tools
      .filter((t) => t.external)
      .reduce((sum, t) => sum + t.descriptionBytes + t.externalParamsBytes + t.outputBytes, 0);

    expect(total).toBeLessThanOrEqual(MAX_EXTERNAL_PAYLOAD_BYTES);
  });

  it("keeps the full in-app surface within budget", async () => {
    const tools = await surface();
    const total = tools.reduce((sum, t) => sum + wireBytes(t), 0);

    expect(total).toBeLessThanOrEqual(MAX_COHORT_PAYLOAD_BYTES);
  });

  it("measures a surface that is actually there", async () => {
    // Guards the guard: a harness that silently returned nothing would satisfy
    // every ceiling above while proving the opposite of what it claims. The
    // floor is the `full` tool set, since the cohort is that set plus the owned
    // twins and the external roster, both of which may overlap it.
    const tools = await surface();
    const absent = await actionIdsAbsentOnThisPlatform();
    expect(tools.map((tool) => tool.id)).toEqual(
      expect.arrayContaining(HELP_TIER_CUMULATIVE.full.filter((id) => !absent.has(id)))
    );
    expect(tools.filter((t) => t.external).length).toBeGreaterThan(15);
  });
});
