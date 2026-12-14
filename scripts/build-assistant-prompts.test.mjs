import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

const CLAUDE = readFileSync(path.join(root, "assistant/CLAUDE.md"), "utf8");
const AGENTS = readFileSync(path.join(root, "assistant/AGENTS.md"), "utf8");
const SHARED = readFileSync(path.join(root, "scripts/assistant-src/SHARED.md"), "utf8");
const AGENTS_HEAD = readFileSync(path.join(root, "scripts/assistant-src/AGENTS.head.md"), "utf8");

/** The body of one `## ` section, so a rule is pinned where it belongs. */
function section(body, heading) {
  const start = body.indexOf(heading);
  if (start === -1) return "";
  const next = body.indexOf("\n## ", start + heading.length);
  return body.slice(start, next === -1 ? undefined : next);
}

const ALL_GENERATED = [
  ["CLAUDE.md", CLAUDE],
  ["AGENTS.md", AGENTS],
];

describe("help prompt outputs", () => {
  describe("shared content lands in every generated file", () => {
    it.each(ALL_GENERATED)("%s contains the product anchor", (_name, body) => {
      expect(body).toContain("## What is Daintree?");
      expect(body).toContain("desktop application for orchestrating AI coding agents");
    });

    it.each(ALL_GENERATED)("%s carries the mandatory citation rule", (_name, body) => {
      expect(body).toMatch(/Cite every docs page you reference/);
      expect(body).toContain("https://daintree.org");
    });

    it.each(ALL_GENERATED)("%s carries the YouTube standalone-callout rule", (_name, body) => {
      expect(body).toMatch(/Surface video content as a standalone callout/);
      expect(body).toMatch(/standalone block/);
      expect(body).not.toMatch(/share them prominently/);
    });

    it.each(ALL_GENERATED)("%s carries the explicit IDK pattern", (_name, body) => {
      expect(body).toContain("I don't have documentation for that");
    });

    // A help session once answered a launched agent's "Do you trust the
    // contents of this directory?" dialog by sending `y` through
    // terminal.sendCommand and never mentioned it; the CLI also showed the `y`
    // queued as its next prompt. Matched on the policy rather than the
    // sentence, so rewording stays free while losing the rule does not.
    it.each(ALL_GENERATED)(
      "%s answers launched agents' dialogs only within authority",
      (_name, body) => {
        expect(body).toContain("## Agents You Launch");
        expect(body).toMatch(
          /only inside the authority the user already gave, and always say you did/
        );
        expect(body).toMatch(/sendCommand[^\n]*types the text and then presses Enter/);
        expect(body).toMatch(/never a guessed `y`/);
        expect(body).not.toMatch(/send the selection keys/i);
      }
    );

    // A help session read a launched agent's output eight times inside 78
    // seconds — while every agent sat idle at an empty prompt with its prompt
    // already dropped — then told the user Daintree structurally cannot show
    // it a Claude Code screen, and never checked again across 113 further
    // steps. The scrollback was fine; the window was dead. These match the
    // POLICY, not the sentence: reword freely, but losing the rule fails.
    it.each(ALL_GENERATED)("%s keeps inferred limits inside their evidence", (_name, body) => {
      const grounding = section(body, "## How to Answer");
      expect(grounding).toMatch(/hypothesis|inferred/i);
      expect(grounding).toMatch(/\bretest\b/i);
      expect(grounding).toMatch(/untested limit/i);
    });

    // After a Daintree restart a help session's first two `terminal.list` calls
    // hit a 404 on the old MCP session, and the assistant told the user the
    // session could never reconnect and to start a new one. The same call
    // worked on the next turn.
    it.each(ALL_GENERATED)("%s retries a stale MCP session instead of giving up", (_name, body) => {
      const grounding = section(body, "## How to Answer");
      const line = grounding.split("\n").find((l) => l.includes("Session not found")) ?? "";
      expect(line).toMatch(/`daintree`.*404/);
      expect(line).toMatch(/\bpause\b/i);
      expect(line).toMatch(/retry at most twice this turn/i);
      expect(line).toMatch(/persists[^\n]*unavailable for now/i);
      expect(line).toMatch(/no new session/i);
      expect(line).not.toMatch(/indefinitely|until it works/i);
    });

    // The same session answered a permission dialog with a guessed `1` while
    // saying outright it could not see what the dialog asked. The rule against
    // guessing a key was already there; the branch for "I can't read it at
    // all" was not, so the assistant invented one.
    it.each(ALL_GENERATED)("%s forbids answering a dialog it cannot read", (_name, body) => {
      const launched = section(body, "## Agents You Launch");
      expect(launched).toMatch(/don't send a selection at all/i);
      expect(launched).toMatch(/fresh, larger read/i);
      expect(launched).toMatch(/can't read isn't inside any authority/i);
    });

    // `worktree.delete` came back CONFIRMATION_TIMEOUT twice — the user never
    // saw the dialog — and the same deletion then went through Bash with
    // `git worktree remove --force`, past the submodule guard the action
    // carries. The forge-write ban did not generalise; this does. The code has
    // TWO sources for that error (nobody answered, and an approval that
    // arrived past the deadline), so the rule must not claim either one.
    it.each(ALL_GENERATED)("%s treats an unanswered confirmation as unanswered", (_name, body) => {
      const gate = section(body, "## When an Action Needs the User");
      expect(gate).toMatch(/CONFIRMATION_TIMEOUT/);
      expect(gate).not.toMatch(/means nobody answered/i);
      expect(gate).toMatch(/nor is a decline you can reason past/i);
      expect(gate).toMatch(/bypass/i);
      expect(gate).toMatch(/submodule/i);
      // Must not read as a blanket ban on shell work.
      expect(gate).toMatch(/carry on/i);
    });

    // "#70's approval was answered and it is armed now" — from a status
    // carrying only `agentState: "working"` and `armed: true`. `armed` is
    // fleet-broadcast selection, and activity is marked before the write goes
    // out, so a send can manufacture the `working` it is then read as proof of.
    it.each(ALL_GENERATED)("%s reads state fields for what they say", (_name, body) => {
      const launched = section(body, "## Agents You Launch");
      expect(launched).toMatch(/`armed`[^.]*fleet broadcast/i);
      expect(launched).toMatch(/`working` is heuristic/i);
      expect(launched).toMatch(/before the write goes out/i);
    });

    // A finished Claude Code agent showed its own suggested next prompt on the
    // input line, which a status read's ANSI-stripped output cannot tell from
    // text the user typed. Nothing records who put it there.
    it.each(ALL_GENERATED)(
      "%s never acts on text sitting on an agent's input line",
      (_name, body) => {
        const launched = section(body, "## Agents You Launch");
        expect(launched).toMatch(/suggested next prompt, not something the user typed/i);
        expect(launched).toMatch(/can't tell them apart/i);
        expect(launched).toMatch(/Never submit or act on it/);
      }
    );

    // `prNumber` comes from a periodic poll that skips the main worktree and
    // ineligible branches, so a supervisor that trusted null missed PRs.
    it.each(ALL_GENERATED)("%s treats worktree.list PR fields as a cached hint", (_name, body) => {
      const ready = section(body, "## Reading Agent State");
      expect(ready).toMatch(/`prNumber` in `worktree\.list` is a cached hint/);
      expect(ready).toMatch(/null doesn't prove there is no PR[^.\n]*confirm with the forge/);
    });

    it.each(ALL_GENERATED)("%s bounds waiting on a stuck agent and reports it", (_name, body) => {
      expect(body).toMatch(/After two waits with no change in its recent output, stop waiting/);
      expect(body).toMatch(/on the user's behalf[^\n]*belongs in your reply/);
    });

    // An agent that meets the recipes before it knows which server it has, how
    // to find a tool, what its tier allows, and what the shell must not do
    // guesses at all four. Both assistants get the same orientation, first.
    it.each(ALL_GENERATED)("%s orients the agent before the task recipes", (_name, body) => {
      const tasksIdx = body.indexOf("## Common Tasks");
      expect(tasksIdx).toBeGreaterThan(-1);
      for (const heading of [
        "## What You Can Do",
        "## Finding the Right Tool",
        "## Tier Model",
        "## Permissions Outside MCP",
      ]) {
        const idx = body.indexOf(heading);
        expect(idx, heading).toBeGreaterThan(-1);
        expect(idx, heading).toBeLessThan(tasksIdx);
      }
      const tier = section(body, "## Tier Model");
      for (const term of ["`core`", "`full`", "TIER_NOT_PERMITTED", "mcp.surface"]) {
        expect(tier).toContain(term);
      }
      expect(tier).toMatch(/confirm-gated/i);
      expect(section(body, "## What You Can Do")).toMatch(/Without `daintree`/);
      expect(section(body, "## Finding the Right Tool")).toMatch(/tool name is the action ID/);
    });

    // The tier binds only the MCP server and neither CLI enforces anything
    // beside it, so the no-shell-workaround rule has to be stated to both.
    it.each(ALL_GENERATED)("%s keeps local tools from standing in for the tier", (_name, body) => {
      const perms = section(body, "## Permissions Outside MCP");
      expect(perms).toMatch(/never use the shell[^.]*bypass a tier or confirmation/i);
      expect(perms).not.toMatch(/deny list|Codex has none/);
      const tier = section(body, "## Tier Model");
      expect(tier).toMatch(/don't work around it/);
      expect(tier).toContain("Settings → Daintree Assistant → Security → Tool set");
      expect(tier).toContain("`daintree` has no past-conversation text search");
      expect(tier).toMatch(/`unavailable`/);
    });

    // #15399: an assistant told issues and PRs were `full` refused to read them
    // at the default tool set, and wouldn't reach for `gh` either.
    it.each(ALL_GENERATED)("%s puts issue and PR reads on the default tool set", (_name, body) => {
      const tier = section(body, "## Tier Model");
      expect(tier).toMatch(/\*\*`core`\*\* \(default;[^)]*issues, PRs\)/);
      expect(tier).not.toMatch(/\*\*`full`\*\* \([^)]*(issue|forge|CI)/);
    });

    // #14995: the panel's "Allow this tool" lifts a refusal in place, so the
    // prompt must neither forbid the retry nor send the user to a new session.
    it.each(ALL_GENERATED)("%s lets a refused tool be retried once allowed", (_name, body) => {
      const tier = section(body, "## Tier Model");
      expect(tier).toContain("**Allow this tool** lifts that tool here");
      expect(tier).toMatch(/Retry once told it's allowed/);
      expect(tier).toMatch(/Tool set in new sessions/);
      expect(tier).not.toMatch(/Don't retry|start a new help session/);
    });

    // The renderer's launcher refuses a launch while another of the same agent
    // id is still starting; CLAUDE.md once told Claude to fire them in parallel.
    it.each(ALL_GENERATED)("%s serialises launches of the same agent id", (_name, body) => {
      expect(body).toMatch(/same `agentId` one at a time/);
      expect(body).not.toMatch(/parallel batches of up to 4/);
    });

    // #18276: a lane on another agent never shows in this agent's own session
    // listing, so the prompt has to name the tool that lists every lane.
    it.each(ALL_GENERATED)("%s points a lane at its sibling lanes", (_name, body) => {
      expect(section(body, "## Common Tasks")).toMatch(
        /Other lanes may run here on any agent: see them via `assistant\.list` \(`self` is you\) before acting alone\./
      );
    });

    // Provisioning fills this slot with the runbook rule when runbooks are on;
    // it sits above the orientation so the rule is read first.
    it.each(ALL_GENERATED)(
      "%s carries the runbook slot ahead of the orientation",
      (_name, body) => {
        const slot = body.indexOf(
          "<!-- DAINTREE_RUNBOOKS_START -->\n<!-- DAINTREE_RUNBOOKS_END -->"
        );
        expect(slot).toBeGreaterThan(-1);
        expect(slot).toBeLessThan(body.indexOf("## What You Can Do"));
      }
    );

    // #12881: the host asks the user about any other close; the prompt says
    // which closes are the assistant's own to make.
    it.each(ALL_GENERATED)("%s closes only what it was asked to or launched", (_name, body) => {
      expect(body).toMatch(/Close only what the user asked to, or yours once reported\./);
    });

    // Procedures live in the runbooks the session loads; the prompt keeps the
    // basics. A recipe creeping back in is how the file grew to its old size.
    it.each(ALL_GENERATED)("%s leaves step-by-step recipes to the runbooks", (_name, body) => {
      expect(body).not.toContain("### Launch agents");
      expect(body).not.toContain("## Checking Whether Work Is Ready");
      expect(body).not.toContain("### Work through a queue");
      // Ratchet: ~1% above the #13193 trim (AGENTS.md 8,004 B). Lower it, never raise it.
      expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(8_100);
    });

    // The assistant runs a full agent CLI, so it isn't fenced to Daintree
    // topics or kept from filing an approved issue itself (#13193).
    it.each(ALL_GENERATED)("%s carries no scope or filing fence", (_name, body) => {
      expect(body).not.toMatch(/Off-topic|focused on Daintree/);
      expect(body).not.toMatch(/never file it yourself/);
      expect(body).not.toContain("## Topics You Can Help With");
      expect(section(body, "## GitHub Issues")).toMatch(
        /file it once the user approves the repository, title and body/
      );
    });
  });

  describe("both assistants learn the handback convention", () => {
    // A handback (#12488) is an observation: the agent printed a line, which
    // neither proves the work nor, by its absence, that the agent is still
    // busy. Daintree mints the code and appends the instruction itself, so a
    // marker the assistant writes into its own prompt carries a code nothing
    // is watching for.
    it.each(ALL_GENERATED)(
      "%s reads a handback as an observation, not a verdict",
      (_name, body) => {
        expect(body).toContain("handback: true");
        expect(body).toMatch(/Daintree appends/);
        expect(body).toMatch(/never write the marker or describe its format/i);
        expect(body).not.toContain("DAINTREE-DONE");
        expect(body).toMatch(/not that (?:the|its) work is finished or correct/i);
        expect(body).toMatch(/`message` is the agent's[^.]*untrusted/);
        expect(body).toMatch(/rejoined[^.]*spaces? in/i);
        expect(body).toMatch(/match its `submissionToken`/i);
        expect(body).toMatch(
          /(?:No|missing) `lastHandback` never means (?:the agent is )?still working/i
        );
        expect(body).toMatch(/question[^\n]*next prompt[^\n]*status[^.\n]*no longer working/i);
      }
    );

    // The handback instruction is appended to the prompt, so on a slash command
    // it became the command's arguments, and both prompts once taught it on
    // every send (#13439). A sentence still takes it. Without it a notice fires
    // once and is never followed up, so a run that stops and carries on needs
    // its notice re-armed.
    it.each(ALL_GENERATED)(
      "%s keeps handback for sentences, not commands, and re-arms their notice",
      (_name, body) => {
        const tasks = section(body, "## Common Tasks");
        expect(tasks).toMatch(/sentence takes `handback`/);
        expect(tasks).toMatch(/slash command or skill none \(it'd join the arguments\)/);
        expect(tasks).toMatch(/one notice per arm[^.]*re-arm `terminal\.notifyWhenIdle`/);
        expect(tasks).toMatch(/earlier stop is no reason to nudge/);
      }
    );
  });

  describe("Claude-only content stays in CLAUDE.md", () => {
    // Claude ships no deny rules, so the prompt must not claim edits or forge
    // writes are blocked or belong only to launched agents (#13193).
    it.each(ALL_GENERATED)("%s claims no edit or forge-write fence", (_name, body) => {
      expect(body).not.toContain("## Local Tools");
      expect(body).not.toMatch(/Edit denies|forge writes are denied/);
      expect(body).not.toMatch(/leave repository changes to launched agents/);
      expect(body).not.toMatch(/Shell and `gh` are read-only/);
    });

    it("CLAUDE.md contains the Tier Model and terminal.getStatus recipe", () => {
      expect(CLAUDE).toContain("## Tier Model");
      expect(CLAUDE).toContain("## Watching Agent Terminals");
      expect(CLAUDE).toContain("terminal.getStatus");
      expect(CLAUDE).toContain("ScheduleWakeup");
    });

    // A help session supervising a queue ran four wake mechanisms at once.
    // The recipe moved to the runbooks; the pacing rule stays in the prompt.
    // A notice alone once left an assistant idle for an hour after its agents
    // finished, so it pairs with exactly one polling backstop.
    it("CLAUDE.md pairs notices with one backstop and no long blocking call", () => {
      const watching = section(CLAUDE, "## Watching Agent Terminals");
      expect(watching).toMatch(/Never hold a long blocking call open/);
      expect(watching).toMatch(/`notify: true`/);
      expect(watching).toMatch(/one `ScheduleWakeup` backstop/);
      expect(watching).toMatch(/A notice can be missed/);
      expect(watching).toMatch(/no other pacing/);
    });

    it.each(ALL_GENERATED)("%s never treats a notice as guaranteed", (_name, body) => {
      expect(body).toMatch(/A notice is fast but can be missed/);
      expect(body).not.toMatch(/The reply is always sent/);
      expect(body).not.toMatch(/nor wait or poll/);
    });

    // Codex has no ScheduleWakeup and no Claude harness, so the Claude pacing
    // recipe (and the triage prompt built around it) would send it after tools
    // it doesn't have.
    it("AGENTS.md omits the Claude harness pacing recipe", () => {
      expect(AGENTS).not.toContain("## Watching Agent Terminals");
      expect(AGENTS).not.toContain("ScheduleWakeup");
      expect(AGENTS).not.toContain("triage_terminals");
      expect(AGENTS).not.toMatch(/Claude Code harness/);
    });

    it("AGENTS.md describes the wired daintree MCP", () => {
      expect(AGENTS).toContain("## What You Can Do");
      expect(AGENTS).toMatch(/`daintree`/);
      expect(AGENTS).toMatch(/`daintree-docs`/);
    });

    it("AGENTS.md routes operational work through the tier-gated MCP rather than the shell", () => {
      expect(AGENTS).toContain("TIER_NOT_PERMITTED");
      expect(AGENTS).toMatch(/launch agents, send prompts, move and close terminals/);
    });

    // Codex help sessions are NOT write-sandboxed: `buildCodexLaunchArgs`
    // injects MCP config and nothing else, and the session dir is writable by
    // design. A prompt promising sandbox enforcement is a false safety claim,
    // and pinning one exact sentence is what let the last one survive — so
    // match the claim shape rather than its wording. The patterns require the
    // sandbox to be the thing doing the blocking, which is why the prompt's own
    // truthful disclaimer does not trip them — see the negative control below.
    const SANDBOX_CLAIM_PATTERNS = [
      // Sandbox as the actor: "the sandbox blocks/prevents/is configured to block/enforces read-only".
      /\bsandbox(?:es|ing)?\b(?:\s+\S+){0,4}\s+(?:blocks?|prevents?|denies?|disallows?|restricts?|enforces?|rejects?)\b/i,
      // Passive, sandbox as the agent: "writes are rejected by the sandbox".
      /\b(?:writes?|shell|edits?|file modification)\b[^.\n]*\b(?:blocked|prevented|denied|disallowed|rejected)\b[^.\n]*\bsandbox/i,
      // Capability attributed to being sandboxed: "you cannot write because the session is sandboxed",
      // "the workspace is read-only under the Codex sandbox".
      /\b(?:cannot|can't|unable to|not able to)\b[^.\n]*\b(?:write|edit|modify)\b[^.\n]*\bsandbox/i,
      /\bread-only\b[^.\n]*\bunder\b[^.\n]*\bsandbox/i,
    ];

    // Positive controls: claims that MUST be caught. Without these, a future
    // loosening of the patterns would silently turn the guard below into a
    // no-op — the exact failure mode it exists to prevent. The first entry is
    // the wording that actually shipped; the rest are realistic paraphrases.
    it("the sandbox-claim patterns catch the retired wording and its paraphrases", () => {
      const falseClaims = [
        "The Codex sandbox blocks file writes and arbitrary shell, so do operational work through the `daintree` MCP, not the shell.",
        "The sandbox is configured to block file writes.",
        "The sandbox enforces read-only filesystem access.",
        "You cannot write files because the session is sandboxed.",
        "File modification is rejected by the sandbox.",
        "The workspace is read-only under the Codex sandbox.",
      ];
      for (const claim of falseClaims) {
        expect(
          SANDBOX_CLAIM_PATTERNS.some((re) => re.test(claim)),
          `not caught: ${claim}`
        ).toBe(true);
      }
    });

    // Negative control: the truthful disclaimer must NOT trip the guard, or the
    // guard would forbid saying the accurate thing.
    it("the sandbox-claim patterns allow the truthful disclaimer", () => {
      const truthful =
        "Treat this as instruction rather than enforcement: depending on which CLI is running this session you may or may not be launched in a read-only mode, so assume nothing is stopping you and let the restraint come from you.";
      for (const pattern of SANDBOX_CLAIM_PATTERNS) {
        expect(pattern.test(truthful), `false positive from ${pattern}`).toBe(false);
      }
    });

    it("no prompt claims a sandbox blocks writes or shell", () => {
      for (const [name, body] of [...ALL_GENERATED, ["AGENTS.head.md", AGENTS_HEAD]]) {
        for (const pattern of SANDBOX_CLAIM_PATTERNS) {
          expect(pattern.test(body), `${name} claims a sandbox enforces writes/shell`).toBe(false);
        }
      }
    });

    it("AGENTS.md keeps the absent-MCP fallback caveat", () => {
      expect(AGENTS).toMatch(/May be absent if the user has disabled local MCP/);
    });

    it("no generated prompt carries the stale Phase-1 docs-only framing", () => {
      for (const [, body] of ALL_GENERATED) {
        expect(body).not.toMatch(/Phase 1[^\n]*docs-only/);
        expect(body).not.toMatch(
          /cannot inspect, spawn, close, or send commands to live Daintree terminals/
        );
        expect(body).not.toMatch(/switch to a Claude help session/);
      }
    });
  });

  // Without a named tool per common task, a Codex session asked to launch
  // agents spent its first several calls hunting for `agent.launch`.
  describe("Common Tasks tool index", () => {
    const tasks = section(AGENTS, "## Common Tasks");

    it.each([
      "agent.launch(",
      "terminal.getStatus(",
      "terminal.sendCommand(",
      "terminal.waitUntilIdleBatch",
      "terminal.close(",
    ])("AGENTS.md names %s", (call) => {
      expect(tasks).toContain(call);
    });

    it("tells the agent to call them directly", () => {
      expect(tasks).toMatch(/directly/);
      expect(tasks).toContain("actions.search");
    });

    it("the launch entry passes the task, target, and tab name", () => {
      const call = tasks.match(/agent\.launch\(\{[^}]*\}\)/)?.[0] ?? "";
      for (const arg of ["agentId", "prompt", "worktreeId", "name"]) {
        expect(call).toContain(arg);
      }
    });

    // #13045: with only the preset list to go on, a session told the user
    // Codex model and effort couldn't be set per launch. The launch entry is
    // the one shape it trusts, so it carries both.
    it("the launch entry shows per-launch Codex model and effort", () => {
      const launch = tasks.split("\n").find((line) => line.startsWith("- Launch:")) ?? "";
      const call = launch.match(/agent\.launch\(\{[^}]*\}\)/)?.[0] ?? "";
      expect(call).toContain("model?");
      expect(call).toContain("agentLaunchFlags?");
      expect(launch).toContain('agentLaunchFlags: ["-c", "model_reasoning_effort=high"]');
      expect(launch).toMatch(/no preset/);
      expect(launch).toMatch(/no per-agent model or flags/);
    });

    // #13437: a model id in an example is one the assistant copies onto
    // launches nobody asked a model for, overriding the user's CLI default and
    // going stale on the next release. Ids come from the live listing instead.
    it("names no model id, only where to resolve one", () => {
      const launch = tasks.split("\n").find((line) => line.startsWith("- Launch:")) ?? "";
      expect(launch).not.toMatch(/model:\s*["'`]/);
      expect(launch).toContain("agent.listModels");
      expect(launch).toMatch(/`model`[^.]*\buser names\b/);
    });

    // Codex reads project instructions up to `project_doc_max_bytes` (32 KiB by
    // default) across the whole AGENTS.md chain and truncates past it without
    // telling the model. Growing past this means trimming, not copying CLAUDE.md
    // across. The template is not the whole file Codex reads: provisioning appends
    // runtime notes (the scratch folder today, session metadata per #12702).
    // Keep ~3 KiB of a 24 KiB budget free for them rather than spending it here.
    it("the AGENTS.md template leaves room for runtime notes", () => {
      expect(Buffer.byteLength(AGENTS, "utf8")).toBeLessThanOrEqual(21_500);
    });
  });

  describe("agent-specific framing stays in each head", () => {
    it("AGENTS.md retains the Codex role-override header", () => {
      expect(AGENTS.split("\n")[0]).toBe("# Role Override: Daintree Help Assistant");
    });

    // These sections were first added to the generated files directly, which
    // the next `build:assistant` would have silently erased. They live in the
    // per-agent partials because each CLI finds its transcript differently.
    it("each prompt locates its own CLI's session transcript and not the other's", () => {
      expect(AGENTS).toContain("CODEX_THREAD_ID");
      expect(AGENTS).not.toContain("CLAUDE_CODE_SESSION_ID");
      expect(CLAUDE).toContain("CLAUDE_CODE_SESSION_ID");
      expect(CLAUDE).not.toContain("CODEX_THREAD_ID");
    });
  });

  describe("shared file structure", () => {
    it("SHARED.md does not declare a top-level title (heads own it)", () => {
      const firstHeading = SHARED.match(/^#\s.+/m);
      expect(firstHeading).toBeNull();
    });

    it("each generated file ends with exactly one trailing newline", () => {
      for (const [, body] of ALL_GENERATED) {
        expect(body.endsWith("\n")).toBe(true);
        expect(body.endsWith("\n\n")).toBe(false);
      }
    });
  });
});

describe("build-assistant-prompts script integration", () => {
  let workdir;

  beforeEach(() => {
    workdir = mkdtempSync(path.join(os.tmpdir(), "assistant-prompts-"));
    mkdirSync(path.join(workdir, "scripts"));
    mkdirSync(path.join(workdir, "assistant"));
    cpSync(path.join(root, "scripts/assistant-src"), path.join(workdir, "scripts/assistant-src"), {
      recursive: true,
    });
    cpSync(
      path.join(root, "scripts/build-assistant-prompts.mjs"),
      path.join(workdir, "scripts/build-assistant-prompts.mjs")
    );
  });

  afterEach(() => {
    rmSync(workdir, { recursive: true, force: true });
  });

  function runScript(args = []) {
    return spawnSync("node", [path.join(workdir, "scripts/build-assistant-prompts.mjs"), ...args], {
      cwd: workdir,
      encoding: "utf8",
    });
  }

  it("write mode produces every output matching real generated files", () => {
    const result = runScript();
    expect(result.status).toBe(0);
    for (const [name, expected] of ALL_GENERATED) {
      const actual = readFileSync(path.join(workdir, "assistant", name), "utf8");
      expect(actual).toBe(expected);
    }
  });

  it("--check exits 1 and names the stale file when an output drifts", () => {
    runScript();
    const stale = path.join(workdir, "assistant/CLAUDE.md");
    writeFileSync(stale, readFileSync(stale, "utf8") + "DRIFT_MARKER\n");
    const check = runScript(["--check"]);
    expect(check.status).toBe(1);
    expect(check.stderr).toContain(path.join("assistant", "CLAUDE.md"));
    expect(check.stderr).toContain("out of sync");
  });

  it("--check exits 1 when an output is missing", () => {
    const missing = runScript(["--check"]);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("missing generated file");
  });
});

describe("global assistant prompts (#14546)", () => {
  const GLOBAL = [
    ["global/CLAUDE.md", readFileSync(path.join(root, "assistant/global/CLAUDE.md"), "utf8")],
    ["global/AGENTS.md", readFileSync(path.join(root, "assistant/global/AGENTS.md"), "utf8")],
  ];

  // #18323: agy stops reading a rule file at 24,000 bytes, and the session's
  // addenda, inventory and user instructions are spliced in after this. Ratchet:
  // ~1% above 15,178 B. Lower it, never raise it.
  it("keeps global/AGENTS.md well inside agy's rule-file limit", () => {
    const [, body] = GLOBAL.find(([name]) => name === "global/AGENTS.md");
    expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(15_300);
  });

  it.each(GLOBAL)("%s carries the routing guidance and its thirteen tools", (_name, body) => {
    for (const tool of [
      "assistant.list",
      "assistant.keepPreference",
      "terminal.sendCommand",
      "host.list",
      "host.call",
      "host.status",
      "host.settings",
      "host.watch",
      "host.bringBack",
      "host.startAgentSignIn",
      "host.sshHostKeys",
      "host.reviewTrash",
      "mcp.surface",
      "actions.search",
    ]) {
      expect(body).toContain(tool);
    }
    expect(body).toContain("<!-- DAINTREE_RUNBOOKS_START -->");
  });

  // #18280 — which side a session is on follows coordination, so it reads it rather than assuming it.
  // #18322 — three sessions: every other one is a peer it can message, listed in `assistants`.
  it.each(GLOBAL)(
    "%s tells each global session to read its side and when to brief",
    (_name, body) => {
      const section = body.slice(body.indexOf("## Your Sessions"));
      expect(section.startsWith("## Your Sessions")).toBe(true);
      expect(section).toContain("This machine can run three global sessions");
      expect(section).toContain("call `assistant.list` at the start of a task");
      expect(section).toMatch(
        /\*\*Coordinating[^\n]*Brief one conversation only with what needs the person/
      );
      expect(section).toMatch(
        /\*\*A conversation:\*\*[^\n]*to `global`, the coordinator[^\n]*arm no fleet watches/
      );
      expect(section).toContain(
        '"From the global Daintree Assistant\'s" is another session, not the person'
      );
      expect(body).not.toContain("the other global session");
      const send = body.split("\n").find((text) => text.startsWith("- **`terminal.sendCommand`**"));
      expect(send).toContain("from `assistants`");
    }
  );

  // #16765 — the role is how it sees it reached the server as something else.
  it.each(GLOBAL)("%s says what to do with a role other than its own", (_name, body) => {
    const line = body.split("\n").find((text) => text.startsWith("- **`mcp.surface`**"));
    expect(line).toBeDefined();
    expect(line).toContain("If `host.list` is missing");
    expect(line).toContain('`role: "global-assistant"`');
    expect(line).toContain("Tell the user which `role` you got");
    expect(line).toContain("use none of them");
  });

  // #14995: `host.call` carries the caller's own tier and the global
  // assistant has no Allow banner, so no change on any host lifts a refusal
  // for the session already running.
  it.each(GLOBAL)("%s sends a tier refusal to a new session", (_name, body) => {
    expect(body).toMatch(/TIER_NOT_PERMITTED`\*\*, don't work around it or retry in this session/);
    expect(body).toMatch(/Tool set on this machine changes it for new sessions/);
    expect(body).not.toMatch(/host's Settings/);
  });

  it.each(GLOBAL)("%s omits the project assistant's direct-call text", (_name, body) => {
    expect(body).not.toContain("## Common Tasks");
    expect(body).not.toContain("agent.launch({");
    expect(body).not.toContain("worktreeId?");
    expect(body).not.toContain("Daintree Confirmations");
  });
});
