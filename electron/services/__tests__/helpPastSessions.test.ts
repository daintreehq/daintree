import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "fs/promises";
import os from "os";
import path from "path";
import { pathToFileURL } from "url";
import {
  antigravityHelpSessionsFrom,
  claudeProjectSlug,
  codexHelpSessionsFrom,
  listClaudeHelpSessions,
  listHelpPastSessions,
  normalizePromptTitle,
  parseAntigravityTime,
  summarizeClaudeTranscript,
} from "../helpPastSessions.js";
import {
  HELP_ASSISTANT_GREETING,
  HUB_STARTED_ASSISTANT_GREETING,
} from "../../../shared/config/helpAssistantGreeting.js";
import { HELP_PAST_SESSIONS_LIMIT } from "../../../shared/types/ipc/help.js";
import type { AntigravitySummaryRow } from "../antigravitySummaryStore.js";

// Pass-through, so a test can fix the order a folder lists in and see which
// transcripts were opened.
const fsHooks = vi.hoisted(() => ({
  reorder: null as ((names: string[]) => string[]) | null,
  opened: [] as string[],
  beforeOpen: null as ((file: string) => Promise<void>) | null,
}));
vi.mock("fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs/promises")>();
  const readdir = async (...args: unknown[]): Promise<unknown> => {
    const names = await (actual.readdir as (...a: unknown[]) => Promise<unknown>)(...args);
    return fsHooks.reorder && Array.isArray(names) ? fsHooks.reorder(names as string[]) : names;
  };
  const open = async (...args: Parameters<typeof actual.open>) => {
    fsHooks.opened.push(String(args[0]));
    await fsHooks.beforeOpen?.(String(args[0]));
    return actual.open(...args);
  };
  return { ...actual, readdir, open };
});

beforeEach(() => {
  fsHooks.reorder = null;
  fsHooks.opened.length = 0;
  fsHooks.beforeOpen = null;
});

// No Antigravity lane folder is listed in these, so agy's store is never read.
const noAntigravity = async () => null;

const A = "006fdfc0-67bf-4df0-ad82-48ebfe4df184";
const B = "1ad2578c-b710-4302-90c1-b222c4c29aa2";
const C = "2bd2578c-b710-4302-90c1-b222c4c29aa3";

const line = (entry: unknown) => JSON.stringify(entry);
const prompt = (content: unknown, extra: Record<string, unknown> = {}) =>
  line({ type: "user", message: { role: "user", content }, ...extra });
const toolResult = () =>
  line({
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", content: "ok" }] },
    toolUseResult: { stdout: "ok" },
  });
const reply = () =>
  line({
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text: "Hi" }] },
  });
const transcript = (...lines: string[]) => `${lines.join("\n")}\n`;

describe("claudeProjectSlug", () => {
  it("replaces every non-alphanumeric character, spaces included", () => {
    expect(
      claudeProjectSlug("/Users/x/Library/Application Support/Daintree/help-sessions/0259afb3")
    ).toBe("-Users-x-Library-Application-Support-Daintree-help-sessions-0259afb3");
  });
});

describe("normalizePromptTitle", () => {
  it("unwraps pasted content and keeps the first line", () => {
    expect(
      normalizePromptTitle(
        '\n\n<pasted_content id="f19b">\n  Fix   the build\nmore\n</pasted_content>'
      )
    ).toBe("Fix the build");
  });

  it("caps long titles with an ellipsis", () => {
    const title = normalizePromptTitle("x".repeat(500));
    expect(title.length).toBe(120);
    expect(title.endsWith("…")).toBe(true);
  });
});

describe("summarizeClaudeTranscript", () => {
  it("filters a transcript holding only the launch greeting", () => {
    const text = transcript(
      prompt(HELP_ASSISTANT_GREETING),
      reply(),
      line({ type: "ai-title", aiTitle: "Daintree help offer" })
    );
    expect(summarizeClaudeTranscript(text, text)).toBeNull();
  });

  it("filters a transcript holding only a hub-started assistant's opening (#13392)", () => {
    const text = transcript(prompt(HUB_STARTED_ASSISTANT_GREETING), reply());
    expect(summarizeClaudeTranscript(text, text)).toBeNull();
  });

  it("ignores tool results and meta turns when looking for a real prompt", () => {
    const text = transcript(
      prompt(HELP_ASSISTANT_GREETING),
      toolResult(),
      prompt("Automated check-in", { isMeta: true }),
      reply()
    );
    expect(summarizeClaudeTranscript(text, text)).toBeNull();
  });

  it("keeps a greeting followed by a real prompt and titles it by the real prompt", () => {
    const text = transcript(
      prompt(HELP_ASSISTANT_GREETING),
      reply(),
      prompt("How do I add a worktree?")
    );
    expect(summarizeClaudeTranscript(text, text)).toEqual({ title: "How do I add a worktree?" });
  });

  it("prefers the newest custom title, then the newest ai-title, over the first prompt", () => {
    const withAi = transcript(
      prompt("first question"),
      line({ type: "ai-title", aiTitle: "Old title" }),
      line({ type: "ai-title", aiTitle: "New title" })
    );
    expect(summarizeClaudeTranscript(withAi, withAi)?.title).toBe("New title");

    const withCustom = transcript(
      prompt("first question"),
      line({ type: "custom-title", customTitle: "My name" }),
      line({ type: "ai-title", aiTitle: "Later ai title" })
    );
    expect(summarizeClaudeTranscript(withCustom, withCustom)?.title).toBe("My name");
  });

  it("reads prompts sent as text blocks", () => {
    const text = transcript(prompt([{ type: "text", text: "Block prompt" }]));
    expect(summarizeClaudeTranscript(text, text)?.title).toBe("Block prompt");
  });

  it("skips a partially written final line", () => {
    const text = `${transcript(prompt("Real question"))}{"type":"ai-title","aiTi`;
    expect(summarizeClaudeTranscript(text, text)).toEqual({ title: "Real question" });
  });

  it("takes the title from the tail and the first prompt from the head", () => {
    const head = `${transcript(prompt("Opening question"))}{"type":"assis`;
    const tail = `t":"x"}\n${transcript(line({ type: "ai-title", aiTitle: "Tail title" }))}`;
    expect(summarizeClaudeTranscript(head, tail, false)?.title).toBe("Tail title");
  });

  it("keeps a partially read transcript even when its edges show no real prompt", () => {
    const head = transcript(prompt(HELP_ASSISTANT_GREETING), reply());
    const tail = transcript(toolResult(), line({ type: "ai-title", aiTitle: "Long session" }));
    expect(summarizeClaudeTranscript(head, tail, false)).toEqual({ title: "Long session" });
  });

  it("counts a real last-prompt record as a real prompt", () => {
    const text = transcript(
      prompt(HELP_ASSISTANT_GREETING),
      line({ type: "last-prompt", lastPrompt: "Something real" }),
      line({ type: "ai-title", aiTitle: "Titled" })
    );
    expect(summarizeClaudeTranscript(text, text)?.title).toBe("Titled");
  });
});

describe("listClaudeHelpSessions", () => {
  let root: string;
  let projectsRoot: string;
  let sessionPath: string;
  let slugDir: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "help-past-sessions-"));
    projectsRoot = path.join(root, "projects");
    sessionPath = path.join(root, "Application Support", "help-sessions", "abc");
    await mkdir(sessionPath, { recursive: true });
    slugDir = path.join(projectsRoot, claudeProjectSlug(sessionPath));
    await mkdir(slugDir, { recursive: true });
  });

  /** A transcript last written `seconds` after the epoch. */
  async function writeTranscriptAt(
    sessionId: string,
    content: string,
    seconds: number,
    dir = slugDir
  ) {
    const filePath = path.join(dir, `${sessionId}.jsonl`);
    await writeFile(filePath, content);
    await utimes(filePath, seconds, seconds);
  }

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("lists real conversations with their mtime and drops greeting-only and foreign files", async () => {
    await writeFile(path.join(slugDir, `${A}.jsonl`), transcript(prompt("Real question")));
    await writeFile(path.join(slugDir, `${B}.jsonl`), transcript(prompt(HELP_ASSISTANT_GREETING)));
    await writeFile(path.join(slugDir, "not-a-session.jsonl"), transcript(prompt("Nope")));
    await writeFile(path.join(slugDir, `${C}.txt`), transcript(prompt("Nope")));
    const when = new Date("2026-01-02T03:04:05Z");
    await utimes(path.join(slugDir, `${A}.jsonl`), when, when);

    expect(await listClaudeHelpSessions(sessionPath, projectsRoot)).toEqual({
      sessions: [
        { agentId: "claude", sessionId: A, title: "Real question", updatedAt: when.getTime() },
      ],
      complete: true,
    });
  });

  it("does not follow a symlinked transcript", async () => {
    const outside = path.join(root, "outside.jsonl");
    await writeFile(outside, transcript(prompt("Planted")));
    await symlink(outside, path.join(slugDir, `${A}.jsonl`));
    expect(await listClaudeHelpSessions(sessionPath, projectsRoot)).toEqual({
      sessions: [],
      complete: true,
    });
  });

  it("does not follow a symlinked project folder", async () => {
    const elsewhere = path.join(root, "elsewhere");
    await mkdir(elsewhere);
    await writeFile(path.join(elsewhere, `${A}.jsonl`), transcript(prompt("Foreign")));
    await rm(slugDir, { recursive: true });
    await symlink(elsewhere, slugDir);
    expect(await listClaudeHelpSessions(sessionPath, projectsRoot)).toEqual({
      sessions: [],
      complete: true,
    });
  });

  it("returns nothing, and calls that the whole history, when the project folder does not exist", async () => {
    expect(await listClaudeHelpSessions(path.join(root, "missing"), projectsRoot)).toEqual({
      sessions: [],
      complete: true,
    });
  });

  describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("permissions", () => {
    afterEach(async () => {
      await chmod(slugDir, 0o755).catch(() => {});
      await chmod(path.join(slugDir, `${B}.jsonl`), 0o644).catch(() => {});
    });

    it("reports a project folder it can't read as incomplete rather than empty", async () => {
      await writeFile(path.join(slugDir, `${A}.jsonl`), transcript(prompt("Hidden")));
      await chmod(slugDir, 0o000);
      expect(await listClaudeHelpSessions(sessionPath, projectsRoot)).toEqual({
        sessions: [],
        complete: false,
      });
    });

    it("keeps the transcripts it could read when one can't be opened", async () => {
      await writeFile(path.join(slugDir, `${A}.jsonl`), transcript(prompt("Readable")));
      await writeFile(path.join(slugDir, `${B}.jsonl`), transcript(prompt("Locked")));
      await chmod(path.join(slugDir, `${B}.jsonl`), 0o000);
      const read = await listClaudeHelpSessions(sessionPath, projectsRoot);
      expect(read.sessions.map((s) => s.title)).toEqual(["Readable"]);
      expect(read.complete).toBe(false);
    });

    it("never opens a transcript older than the rows the cap keeps", async () => {
      await writeTranscriptAt(A, transcript(prompt("Newest")), 3);
      await writeTranscriptAt(C, transcript(prompt("Middle")), 2);
      await writeTranscriptAt(B, transcript(prompt("Locked")), 1);
      await chmod(path.join(slugDir, `${B}.jsonl`), 0o000);

      // An unreadable file the listing had to open would mark it incomplete.
      expect(await listClaudeHelpSessions(sessionPath, projectsRoot, 2)).toEqual({
        sessions: [
          { agentId: "claude", sessionId: A, title: "Newest", updatedAt: 3_000 },
          { agentId: "claude", sessionId: C, title: "Middle", updatedAt: 2_000 },
        ],
        complete: true,
      });
    });

    it("opens past the cap when a newer transcript can't be read", async () => {
      await writeTranscriptAt(A, transcript(prompt("Locked")), 3);
      await writeTranscriptAt(B, transcript(prompt("Older")), 1);
      await chmod(path.join(slugDir, `${A}.jsonl`), 0o000);
      // The afterEach above restores B only.
      try {
        const read = await listClaudeHelpSessions(sessionPath, projectsRoot, 1);
        expect(read.sessions.map((s) => s.title)).toEqual(["Older"]);
        expect(read.complete).toBe(false);
      } finally {
        await chmod(path.join(slugDir, `${A}.jsonl`), 0o644);
      }
    });
  });

  it("reads a transcript as long as it is when opened, not when the folder was listed", async () => {
    const filePath = path.join(slugDir, `${A}.jsonl`);
    await writeFile(filePath, transcript(prompt("Opening question")));
    // The live conversation names itself between the listing and the read.
    fsHooks.beforeOpen = async (file) => {
      if (file === filePath) {
        await appendFile(filePath, transcript(line({ type: "ai-title", aiTitle: "Named later" })));
      }
    };

    const read = await listClaudeHelpSessions(sessionPath, projectsRoot);
    expect(read.sessions.map((s) => s.title)).toEqual(["Named later"]);
  });

  it("lists newest first and keeps only the newest rows the cap allows", async () => {
    await writeTranscriptAt(A, transcript(prompt("Oldest")), 1);
    await writeTranscriptAt(B, transcript(prompt("Newest")), 3);
    await writeTranscriptAt(C, transcript(prompt("Middle")), 2);

    expect(
      (await listClaudeHelpSessions(sessionPath, projectsRoot)).sessions.map((s) => s.title)
    ).toEqual(["Newest", "Middle", "Oldest"]);
    expect(
      (await listClaudeHelpSessions(sessionPath, projectsRoot, 2)).sessions.map((s) => s.title)
    ).toEqual(["Newest", "Middle"]);
  });

  it("fills the cap from older conversations when newer ones were never used", async () => {
    await writeTranscriptAt(A, transcript(prompt(HELP_ASSISTANT_GREETING)), 4);
    await writeTranscriptAt(B, transcript(prompt(HELP_ASSISTANT_GREETING)), 3);
    await writeTranscriptAt(C, transcript(prompt("Real question")), 1);

    expect(await listClaudeHelpSessions(sessionPath, projectsRoot, 1)).toEqual({
      sessions: [{ agentId: "claude", sessionId: C, title: "Real question", updatedAt: 1_000 }],
      complete: true,
    });
  });

  it("orders equal times by session id, as the merged listing does", async () => {
    await writeTranscriptAt(C, transcript(prompt("Third id")), 5);
    await writeTranscriptAt(A, transcript(prompt("First id")), 5);
    await writeTranscriptAt(B, transcript(prompt("Second id")), 5);
    // Listed in the opposite order, so only the id can put A first.
    fsHooks.reorder = (names) => [...names].sort().reverse();

    const read = await listClaudeHelpSessions(sessionPath, projectsRoot, 2);
    expect(read.sessions.map((s) => s.sessionId)).toEqual([A, B]);
  });

  describe.skipIf(process.platform === "win32")("a session path with two spellings", () => {
    let linkPath: string;
    let linkSlugDir: string;
    let resolvedSlugDir: string;

    beforeEach(async () => {
      linkPath = path.join(root, "linked-session");
      await symlink(sessionPath, linkPath, "dir");
      linkSlugDir = path.join(projectsRoot, claudeProjectSlug(linkPath));
      await mkdir(linkSlugDir, { recursive: true });
      resolvedSlugDir = path.join(projectsRoot, claudeProjectSlug(await realpath(sessionPath)));
      await mkdir(resolvedSlugDir, { recursive: true });
    });

    it("lists a conversation once, from the first spelling that holds a real one", async () => {
      // The path as given comes first, so its copy is the row even though the
      // resolved spelling's copy is newer.
      await writeTranscriptAt(A, transcript(prompt("As given")), 1, linkSlugDir);
      await writeTranscriptAt(A, transcript(prompt("Resolved")), 9, resolvedSlugDir);
      await writeTranscriptAt(B, transcript(prompt("Between")), 5, resolvedSlugDir);

      const read = await listClaudeHelpSessions(linkPath, projectsRoot, 1);
      expect(read.sessions).toEqual([
        { agentId: "claude", sessionId: B, title: "Between", updatedAt: 5_000 },
      ]);
      const all = await listClaudeHelpSessions(linkPath, projectsRoot);
      expect(all.sessions.map((s) => s.title)).toEqual(["Between", "As given"]);
    });

    it("falls back to the other spelling when the first holds only the greeting", async () => {
      await writeTranscriptAt(A, transcript(prompt(HELP_ASSISTANT_GREETING)), 1, linkSlugDir);
      await writeTranscriptAt(A, transcript(prompt("Resolved")), 9, resolvedSlugDir);
      // Newer than A's first copy, older than the one that becomes its row.
      await writeTranscriptAt(B, transcript(prompt("Between")), 5, resolvedSlugDir);

      const read = await listClaudeHelpSessions(linkPath, projectsRoot, 1);
      expect(read.sessions).toEqual([
        { agentId: "claude", sessionId: A, title: "Resolved", updatedAt: 9_000 },
      ]);
    });
  });

  it("reads only the edges of a large transcript", async () => {
    const filler = toolResult();
    const middle = Array.from({ length: 4000 }, () => filler);
    await writeFile(
      path.join(slugDir, `${A}.jsonl`),
      transcript(
        prompt("Opening question"),
        ...middle,
        line({ type: "ai-title", aiTitle: "Final title" })
      )
    );
    const {
      sessions: [session],
    } = await listClaudeHelpSessions(sessionPath, projectsRoot);
    expect(session?.title).toBe("Final title");
  });
});

describe("codexHelpSessionsFrom", () => {
  it("prefers the thread name, falls back to the preview, and never names a row after the greeting", () => {
    expect(
      codexHelpSessionsFrom({
        status: "ok",
        sessions: [
          { id: "t1", preview: "Question one", name: "Named thread", updatedAt: 3 },
          { id: "t2", preview: "Question two", updatedAt: 2 },
          // Codex reports only the first message, so a session that opened with
          // the greeting may have run long after it: kept, but not titled by it.
          { id: "t3", preview: HELP_ASSISTANT_GREETING, updatedAt: 1 },
          { id: "t4", preview: "", updatedAt: 0 },
        ],
      })
    ).toEqual([
      { agentId: "codex", sessionId: "t1", title: "Named thread", updatedAt: 3 },
      { agentId: "codex", sessionId: "t2", title: "Question two", updatedAt: 2 },
      { agentId: "codex", sessionId: "t3", title: "Untitled conversation", updatedAt: 1 },
    ]);
  });

  it("returns nothing when Codex is unavailable", () => {
    expect(codexHelpSessionsFrom({ status: "unavailable", reason: "cli-missing" })).toEqual([]);
  });
});

describe("listHelpPastSessions", () => {
  const NO_PATHS = {
    claude: "/nonexistent/help-sessions/x",
    codex: ["/nonexistent/help-sessions/x"],
    antigravity: [],
  };

  it("reads Codex history from each of its directories and lists a conversation once", async () => {
    const listCodexSessions = vi.fn(async (cwd: string) =>
      cwd === "/sessions/h.codex"
        ? {
            status: "ok" as const,
            sessions: [
              { id: "resumed", preview: "Picked back up", updatedAt: 40 },
              { id: "fresh", preview: "Started here", updatedAt: 30 },
            ],
          }
        : {
            status: "ok" as const,
            sessions: [
              { id: "resumed", preview: "Picked back up", updatedAt: 10 },
              { id: "legacy", preview: "From the shared folder", updatedAt: 20 },
            ],
          }
    );
    const merged = await listHelpPastSessions(
      {
        claude: "/nonexistent/help-sessions/h",
        codex: ["/sessions/h.codex", "/sessions/h"],
        antigravity: [],
      },
      {
        claudeProjectsRoot: "/nonexistent/projects",
        readAntigravitySummaries: noAntigravity,
        listCodexSessions,
      }
    );
    expect(listCodexSessions.mock.calls.map(([cwd]) => cwd)).toEqual([
      "/sessions/h.codex",
      "/sessions/h",
    ]);
    expect(merged.sessions.map((s) => [s.sessionId, s.updatedAt])).toEqual([
      ["resumed", 40],
      ["fresh", 30],
      ["legacy", 20],
    ]);
  });

  it("keeps the newest copy of a conversation whichever directory reports it first, and survives one failing", async () => {
    const merged = await listHelpPastSessions(
      {
        claude: "/nonexistent/help-sessions/h",
        codex: ["/sessions/h.codex", "/sessions/h", "/gone"],
        antigravity: [],
      },
      {
        claudeProjectsRoot: "/nonexistent/projects",
        readAntigravitySummaries: noAntigravity,
        listCodexSessions: async (cwd) => {
          if (cwd === "/gone") throw new Error("unreadable");
          return {
            status: "ok",
            sessions:
              cwd === "/sessions/h.codex"
                ? [{ id: "resumed", preview: "Older copy", updatedAt: 10 }]
                : [{ id: "resumed", preview: "Newer copy", updatedAt: 50 }],
          };
        },
      }
    );
    expect(merged.sessions.map((s) => [s.sessionId, s.title, s.updatedAt])).toEqual([
      ["resumed", "Newer copy", 50],
    ]);
    expect(merged.unreadable).toEqual(["codex"]);
  });

  it("caps after merging the directories, so duplicates never cost a row", async () => {
    const shared = Array.from({ length: HELP_PAST_SESSIONS_LIMIT }, (_, i) => ({
      id: `t${i}`,
      preview: `Question ${i}`,
      updatedAt: i,
    }));
    const merged = await listHelpPastSessions(
      {
        claude: "/nonexistent/help-sessions/h",
        codex: ["/sessions/h.codex", "/sessions/h"],
        antigravity: [],
      },
      {
        claudeProjectsRoot: "/nonexistent/projects",
        readAntigravitySummaries: noAntigravity,
        listCodexSessions: async (cwd) => ({
          status: "ok",
          sessions:
            cwd === "/sessions/h"
              ? [...shared, { id: "extra", preview: "Extra", updatedAt: -1 }]
              : shared,
        }),
      }
    );
    expect(merged.sessions).toHaveLength(HELP_PAST_SESSIONS_LIMIT);
    expect(new Set(merged.sessions.map((s) => s.sessionId)).size).toBe(HELP_PAST_SESSIONS_LIMIT);
    expect(merged.truncated).toBe(true);
  });

  it("merges both stores newest first and survives one failing", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "help-past-merge-"));
    try {
      const sessionPath = path.join(root, "s");
      await mkdir(sessionPath);
      const slugDir = path.join(root, "projects", claudeProjectSlug(sessionPath));
      await mkdir(slugDir, { recursive: true });
      await writeFile(path.join(slugDir, `${A}.jsonl`), transcript(prompt("Claude one")));
      const when = new Date(2000);
      await utimes(path.join(slugDir, `${A}.jsonl`), when, when);

      const merged = await listHelpPastSessions(
        { claude: sessionPath, codex: [sessionPath], antigravity: [] },
        {
          claudeProjectsRoot: path.join(root, "projects"),
          readAntigravitySummaries: noAntigravity,
          listCodexSessions: async () => ({
            status: "ok",
            sessions: [
              { id: "newer", preview: "Codex newer", updatedAt: 3000 },
              { id: "older", preview: "Codex older", updatedAt: 1000 },
            ],
          }),
        }
      );
      expect(merged).toEqual({
        sessions: expect.any(Array),
        unreadable: [],
        truncated: false,
      });
      expect(merged.sessions.map((s) => s.sessionId)).toEqual(["newer", A, "older"]);

      const claudeOnly = await listHelpPastSessions(
        { claude: sessionPath, codex: [sessionPath], antigravity: [] },
        {
          claudeProjectsRoot: path.join(root, "projects"),
          readAntigravitySummaries: noAntigravity,
          listCodexSessions: () => Promise.reject(new Error("boom")),
        }
      );
      expect(claudeOnly.sessions.map((s) => s.sessionId)).toEqual([A]);
      expect(claudeOnly.unreadable).toEqual(["codex"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("opens only the newest transcripts a long Claude history needs, and knows it was cut", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "help-past-claude-cap-"));
    try {
      const sessionPath = path.join(root, "s");
      await mkdir(sessionPath);
      const slugDir = path.join(root, "projects", claudeProjectSlug(sessionPath));
      await mkdir(slugDir, { recursive: true });
      const extra = 6;
      const ids = Array.from(
        { length: HELP_PAST_SESSIONS_LIMIT + extra },
        (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`
      );
      for (const [i, id] of ids.entries()) {
        const filePath = path.join(slugDir, `${id}.jsonl`);
        await writeFile(filePath, transcript(prompt(`Question ${i}`)));
        await utimes(filePath, i + 1, i + 1);
      }
      const list = () =>
        listHelpPastSessions(
          { claude: sessionPath, codex: [], antigravity: [] },
          {
            claudeProjectsRoot: path.join(root, "projects"),
            readAntigravitySummaries: noAntigravity,
            listCodexSessions: async () => ({ status: "ok", sessions: [] }),
          }
        );

      const cut = await list();
      expect(cut.sessions).toHaveLength(HELP_PAST_SESSIONS_LIMIT);
      expect(cut.sessions[0]?.title).toBe(`Question ${ids.length - 1}`);
      expect(cut.sessions.at(-1)?.title).toBe(`Question ${extra}`);
      expect(cut.truncated).toBe(true);
      // The cap's rows and one more to prove the cut; none of the older ones.
      expect([...fsHooks.opened].sort()).toEqual(
        ids.slice(extra - 1).map((id) => path.join(slugDir, `${id}.jsonl`))
      );

      for (const id of ids.slice(0, extra)) await rm(path.join(slugDir, `${id}.jsonl`));
      const whole = await list();
      expect(whole.sessions).toHaveLength(HELP_PAST_SESSIONS_LIMIT);
      expect(whole.truncated).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  describe("narrowed to one assistant (#18169)", () => {
    const codexPage = (count: number) => ({
      status: "ok" as const,
      sessions: Array.from({ length: count }, (_, i) => ({
        id: `t${i}`,
        preview: `Question ${i}`,
        updatedAt: 1_000 + i,
      })),
    });

    it("reads only the agent asked for, so the other's rows never take the cap", async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "help-past-narrow-"));
      try {
        const sessionPath = path.join(root, "help-sessions", "g");
        await mkdir(sessionPath, { recursive: true });
        const dir = path.join(root, "projects", claudeProjectSlug(await realpath(sessionPath)));
        await mkdir(dir, { recursive: true });
        await writeFile(path.join(dir, `${A}.jsonl`), transcript(prompt("An old Claude talk")));
        const listCodexSessions = vi.fn(async () => codexPage(HELP_PAST_SESSIONS_LIMIT));
        const paths = { claude: sessionPath, codex: ["/sessions/g.codex"], antigravity: [] };
        const deps = {
          claudeProjectsRoot: path.join(root, "projects"),
          readAntigravitySummaries: noAntigravity,
          listCodexSessions,
        };

        const claudeOnly = await listHelpPastSessions(paths, deps, { agentId: "claude" });
        expect(claudeOnly.sessions.map((row) => [row.agentId, row.sessionId])).toEqual([
          ["claude", A],
        ]);
        expect(listCodexSessions).not.toHaveBeenCalled();

        const codexOnly = await listHelpPastSessions(paths, deps, { agentId: "codex" });
        expect(codexOnly.sessions).toHaveLength(HELP_PAST_SESSIONS_LIMIT);
        expect(codexOnly.sessions.every((row) => row.agentId === "codex")).toBe(true);
        expect(fsHooks.opened.filter((file) => file.includes(A))).toHaveLength(1);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it("leaves out the conversations an assistant holds before the cap, whatever their case", async () => {
      const merged = await listHelpPastSessions(
        NO_PATHS,
        {
          claudeProjectsRoot: "/nonexistent/projects",
          readAntigravitySummaries: noAntigravity,
          listCodexSessions: async () => codexPage(HELP_PAST_SESSIONS_LIMIT + 1),
        },
        { agentId: "codex", exclude: new Set([`T${HELP_PAST_SESSIONS_LIMIT}`, "t3"]) }
      );
      const ids = merged.sessions.map((row) => row.sessionId);
      expect(ids).not.toContain(`t${HELP_PAST_SESSIONS_LIMIT}`);
      expect(ids).not.toContain("t3");
      // Two left out of one more than the cap: what remains fits, and is whole.
      expect(ids).toHaveLength(HELP_PAST_SESSIONS_LIMIT - 1);
      expect(merged.truncated).toBe(false);
    });

    it("says only the store it read came up short", async () => {
      const merged = await listHelpPastSessions(
        NO_PATHS,
        {
          claudeProjectsRoot: "/nonexistent/projects",
          readAntigravitySummaries: noAntigravity,
          listCodexSessions: async () => {
            throw new Error("unreadable");
          },
        },
        { agentId: "claude" }
      );
      expect(merged.unreadable).toEqual([]);
    });
  });

  it("orders equal times by identity so the list is stable", async () => {
    const merged = await listHelpPastSessions(NO_PATHS, {
      claudeProjectsRoot: "/nonexistent/projects",
      readAntigravitySummaries: noAntigravity,
      listCodexSessions: async () => ({
        status: "ok",
        sessions: [
          { id: "b", preview: "B", updatedAt: 5 },
          { id: "a", preview: "A", updatedAt: 5 },
        ],
      }),
    });
    expect(merged.sessions.map((s) => s.sessionId)).toEqual(["a", "b"]);
  });

  it("caps the merged list", async () => {
    const sessions = Array.from({ length: HELP_PAST_SESSIONS_LIMIT + 5 }, (_, i) => ({
      id: `t${i}`,
      preview: `Question ${i}`,
      updatedAt: i,
    }));
    const merged = await listHelpPastSessions(NO_PATHS, {
      claudeProjectsRoot: "/nonexistent/projects",
      readAntigravitySummaries: noAntigravity,
      listCodexSessions: async () => ({ status: "ok", sessions }),
    });
    expect(merged.sessions).toHaveLength(HELP_PAST_SESSIONS_LIMIT);
    expect(merged.sessions[0]?.sessionId).toBe(`t${HELP_PAST_SESSIONS_LIMIT + 4}`);
    expect(merged.truncated).toBe(true);
  });

  it("calls a list that fits under the cap whole", async () => {
    const sessions = Array.from({ length: HELP_PAST_SESSIONS_LIMIT }, (_, i) => ({
      id: `t${i}`,
      preview: `Question ${i}`,
      updatedAt: i,
    }));
    const merged = await listHelpPastSessions(NO_PATHS, {
      claudeProjectsRoot: "/nonexistent/projects",
      readAntigravitySummaries: noAntigravity,
      listCodexSessions: async () => ({ status: "ok", sessions }),
    });
    expect(merged.sessions).toHaveLength(HELP_PAST_SESSIONS_LIMIT);
    expect(merged.truncated).toBe(false);
  });

  it("calls the list cut when Codex left older threads off its page, however few came back", async () => {
    const merged = await listHelpPastSessions(NO_PATHS, {
      claudeProjectsRoot: "/nonexistent/projects",
      readAntigravitySummaries: noAntigravity,
      listCodexSessions: async () => ({
        status: "ok",
        sessions: [{ id: "t1", preview: "Question", updatedAt: 1 }],
        more: true,
      }),
    });
    expect(merged.sessions).toHaveLength(1);
    expect(merged.truncated).toBe(true);
  });

  it("names Codex unreadable when its app server fails, and keeps Claude's rows", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "help-past-codex-down-"));
    try {
      const sessionPath = path.join(root, "s");
      await mkdir(sessionPath);
      const slugDir = path.join(root, "projects", claudeProjectSlug(sessionPath));
      await mkdir(slugDir, { recursive: true });
      await writeFile(path.join(slugDir, `${A}.jsonl`), transcript(prompt("Claude one")));
      for (const reason of ["timeout", "protocol-error"] as const) {
        const merged = await listHelpPastSessions(
          { claude: sessionPath, codex: [`${sessionPath}.codex`, sessionPath], antigravity: [] },
          {
            claudeProjectsRoot: path.join(root, "projects"),
            readAntigravitySummaries: noAntigravity,
            listCodexSessions: async () => ({ status: "unavailable", reason }),
          }
        );
        expect(merged.sessions.map((s) => s.sessionId)).toEqual([A]);
        expect(merged.unreadable).toEqual(["codex"]);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("treats a missing Codex CLI as no history unless Codex's own directory shows it ran", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "help-past-cli-missing-"));
    try {
      const claudePath = path.join(root, "h");
      const codexPath = path.join(root, "h.codex");
      // The shared pre-split directory is Claude's, so it exists for every Claude user.
      await mkdir(claudePath);
      const deps = {
        claudeProjectsRoot: path.join(root, "projects"),
        readAntigravitySummaries: noAntigravity,
        listCodexSessions: async () => ({
          status: "unavailable" as const,
          reason: "cli-missing" as const,
        }),
      };
      const paths = { claude: claudePath, codex: [codexPath, claudePath], antigravity: [] };

      expect(await listHelpPastSessions(paths, deps)).toEqual({
        sessions: [],
        unreadable: [],
        truncated: false,
      });

      await mkdir(codexPath);
      expect((await listHelpPastSessions(paths, deps)).unreadable).toEqual(["codex"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "counts a missing Codex CLI when Codex's own directory can't be inspected",
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "help-past-cli-locked-"));
      const locked = path.join(root, "help-sessions");
      try {
        await mkdir(path.join(locked, "h.codex"), { recursive: true });
        await chmod(locked, 0o000);
        const merged = await listHelpPastSessions(
          {
            claude: path.join(locked, "h"),
            codex: [path.join(locked, "h.codex")],
            antigravity: [],
          },
          {
            claudeProjectsRoot: path.join(root, "projects"),
            readAntigravitySummaries: noAntigravity,
            listCodexSessions: async () => ({ status: "unavailable", reason: "cli-missing" }),
          }
        );
        expect(merged.unreadable).toContain("codex");
      } finally {
        await chmod(locked, 0o755);
        await rm(root, { recursive: true, force: true });
      }
    }
  );

  it("names Claude unreadable when its session path can't be resolved, and keeps Codex's rows", async () => {
    const merged = await listHelpPastSessions(
      // A NUL byte fails `realpath` with something other than "not there".
      { claude: "/bad\0path", codex: ["/sessions/h.codex"], antigravity: [] },
      {
        claudeProjectsRoot: "/nonexistent/projects",
        readAntigravitySummaries: noAntigravity,
        listCodexSessions: async () => ({
          status: "ok",
          sessions: [{ id: "t1", preview: "Codex one", updatedAt: 1 }],
        }),
      }
    );
    expect(merged.sessions.map((s) => s.sessionId)).toEqual(["t1"]);
    expect(merged.unreadable).toEqual(["claude"]);
  });

  it("names both stores when both fail", async () => {
    const merged = await listHelpPastSessions(
      { claude: "/bad\0path", codex: ["/sessions/h.codex"], antigravity: [] },
      {
        claudeProjectsRoot: "/nonexistent/projects",
        readAntigravitySummaries: noAntigravity,
        listCodexSessions: async () => ({ status: "unavailable", reason: "timeout" }),
      }
    );
    expect(merged).toEqual({ sessions: [], unreadable: ["claude", "codex"], truncated: false });
  });

  it("counts after merging the directories, so one conversation seen twice never cuts the list", async () => {
    const page = Array.from({ length: HELP_PAST_SESSIONS_LIMIT }, (_, i) => ({
      id: `t${i}`,
      preview: `Question ${i}`,
      updatedAt: i,
    }));
    const merged = await listHelpPastSessions(
      {
        claude: "/nonexistent/help-sessions/h",
        codex: ["/sessions/h.codex", "/sessions/h"],
        antigravity: [],
      },
      {
        claudeProjectsRoot: "/nonexistent/projects",
        readAntigravitySummaries: noAntigravity,
        listCodexSessions: async () => ({ status: "ok", sessions: page }),
      }
    );
    expect(merged.sessions).toHaveLength(HELP_PAST_SESSIONS_LIMIT);
    expect(merged.truncated).toBe(false);
  });

  it("keeps a cut legacy page's news when Codex's own directory failed", async () => {
    const merged = await listHelpPastSessions(
      {
        claude: "/nonexistent/help-sessions/h",
        codex: ["/sessions/h.codex", "/sessions/h"],
        antigravity: [],
      },
      {
        claudeProjectsRoot: "/nonexistent/projects",
        readAntigravitySummaries: noAntigravity,
        listCodexSessions: async (cwd) =>
          cwd === "/sessions/h.codex"
            ? { status: "unavailable", reason: "timeout" }
            : {
                status: "ok",
                sessions: [{ id: "legacy", preview: "Older", updatedAt: 1 }],
                more: true,
              },
      }
    );
    expect(merged).toEqual({
      sessions: [expect.objectContaining({ sessionId: "legacy" })],
      unreadable: ["codex"],
      truncated: true,
    });
  });
});

describe("Antigravity past sessions (#18327)", () => {
  const uris = (...folders: string[]) =>
    JSON.stringify(folders.map((folder) => pathToFileURL(folder).href));
  const summaries = (rows: AntigravitySummaryRow[], more = false) => ({ rows, more });

  it("reads agy's UTC times to the millisecond", () => {
    expect(parseAntigravityTime("2026-12-03 18:43:20.934033+00:00")).toBe(
      Date.UTC(2026, 11, 3, 18, 43, 20, 934)
    );
    expect(parseAntigravityTime("2026-12-03 18:43:20.9+00:00")).toBe(
      Date.UTC(2026, 11, 3, 18, 43, 20, 900)
    );
    expect(parseAntigravityTime("2026-12-03 20:43:20+0200")).toBe(
      Date.UTC(2026, 11, 3, 18, 43, 20)
    );
    expect(parseAntigravityTime("yesterday")).toBeNull();
    expect(parseAntigravityTime(42)).toBeNull();
  });

  it("keeps only top-level conversations that started in one of the lane folders", () => {
    const lane5 = "/data/help-sessions/has space ü%#.antigravity.s5";
    const rows = antigravityHelpSessionsFrom(
      [
        {
          conversation_id: "in-lane",
          title: "  Fix the build\nand more ",
          last_modified_time: "2026-12-03 18:43:20.000+00:00",
          workspace_uris: uris(lane5),
        },
        { conversation_id: "foreign", workspace_uris: uris("/work/other-repo") },
        { conversation_id: "no-folder", workspace_uris: "[]" },
        { conversation_id: "garbled", workspace_uris: "not json" },
        {
          conversation_id: "subagent",
          parent_conversation_id: "in-lane",
          workspace_uris: uris(lane5),
        },
        {
          conversation_id: "blob-parent",
          parent_conversation_id: Buffer.from("in-lane"),
          workspace_uris: uris(lane5),
        },
        { conversation_id: "nested", nesting_depth: 1, workspace_uris: uris(lane5) },
        { conversation_id: "nested-text", nesting_depth: "2", workspace_uris: uris(lane5) },
        { conversation_id: "bad id; rm", workspace_uris: uris(lane5) },
        { conversation_id: "untitled", title: "", workspace_uris: uris("/elsewhere", lane5) },
      ],
      [lane5]
    );
    expect(rows).toEqual([
      {
        agentId: "antigravity",
        sessionId: "in-lane",
        title: "Fix the build",
        updatedAt: Date.UTC(2026, 11, 3, 18, 43, 20),
      },
      {
        agentId: "antigravity",
        sessionId: "untitled",
        title: "Untitled conversation",
        updatedAt: 0,
      },
    ]);
  });

  it("lists a conversation agy reports twice once, at its newest", () => {
    const lane = "/data/help-sessions/h.antigravity.s0";
    const rows = antigravityHelpSessionsFrom(
      [
        {
          conversation_id: "twice",
          title: "Older copy",
          last_modified_time: "2026-12-03 10:00:00+00:00",
          workspace_uris: uris(lane),
        },
        {
          conversation_id: "twice",
          title: "Newer copy",
          last_modified_time: "2026-12-03 11:00:00+00:00",
          workspace_uris: uris(lane),
        },
      ],
      [lane]
    );
    expect(rows.map((row) => row.title)).toEqual(["Newer copy"]);
  });

  describe("in a listing", () => {
    let root: string;
    let lanes: string[];
    beforeEach(async () => {
      root = await mkdtemp(path.join(os.tmpdir(), "help-past-agy-"));
      lanes = [0, 1, 2].map((slot) => path.join(root, "help-sessions", `h.antigravity.s${slot}`));
    });
    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });
    const paths = (codex: string[] = []) => ({
      claude: path.join(root, "help-sessions", "h"),
      codex,
      antigravity: lanes,
    });
    const noCodex = async () => ({ status: "ok" as const, sessions: [] });

    it("never opens agy's store for a project whose lanes never ran it", async () => {
      const readAntigravitySummaries = vi.fn(async () => summaries([]));
      const listed = await listHelpPastSessions(paths(), {
        claudeProjectsRoot: path.join(root, "projects"),
        listCodexSessions: noCodex,
        readAntigravitySummaries,
      });
      expect(readAntigravitySummaries).not.toHaveBeenCalled();
      expect(listed).toEqual({ sessions: [], unreadable: [], truncated: false });
    });

    it("lists a conversation from any lane it began in, as agy recorded the folder", async () => {
      await mkdir(lanes[1]!, { recursive: true });
      await mkdir(lanes[2]!, { recursive: true });
      const real1 = await realpath(lanes[1]!);
      const real2 = await realpath(lanes[2]!);
      const readAntigravitySummaries = vi.fn(async () =>
        summaries([
          {
            conversation_id: "older",
            title: "Started in lane one",
            last_modified_time: "2026-12-03 10:00:00+00:00",
            workspace_uris: uris(real1),
          },
          {
            conversation_id: "newer",
            title: "Started in lane two",
            last_modified_time: "2026-12-03 11:00:00+00:00",
            workspace_uris: uris(real2),
          },
          { conversation_id: "foreign", workspace_uris: uris(path.join(root, "elsewhere")) },
        ])
      );
      const listed = await listHelpPastSessions(paths(), {
        claudeProjectsRoot: path.join(root, "projects"),
        listCodexSessions: noCodex,
        readAntigravitySummaries,
      });
      expect(listed.sessions.map((row) => [row.agentId, row.sessionId])).toEqual([
        ["antigravity", "newer"],
        ["antigravity", "older"],
      ]);
      // Only lanes that exist are asked about, each by its folder name.
      const [terms] = readAntigravitySummaries.mock.calls[0] as unknown as [string[]];
      expect([...terms].sort()).toEqual(["h.antigravity.s1", "h.antigravity.s2"]);
      expect(listed).toMatchObject({ unreadable: [], truncated: false });
    });

    it("calls the list cut when agy's store had older rows past the ones read", async () => {
      await mkdir(lanes[0]!, { recursive: true });
      const real0 = await realpath(lanes[0]!);
      const listed = await listHelpPastSessions(paths(), {
        claudeProjectsRoot: path.join(root, "projects"),
        listCodexSessions: noCodex,
        readAntigravitySummaries: async () =>
          summaries([{ conversation_id: "only", workspace_uris: uris(real0) }], true),
      });
      expect(listed.sessions.map((row) => row.sessionId)).toEqual(["only"]);
      expect(listed.truncated).toBe(true);
    });

    it("names Antigravity unreadable when its store fails, and keeps the other agents' rows", async () => {
      await mkdir(lanes[1]!, { recursive: true });
      const listed = await listHelpPastSessions(paths([path.join(root, "h.codex")]), {
        claudeProjectsRoot: path.join(root, "projects"),
        listCodexSessions: async () => ({
          status: "ok",
          sessions: [{ id: "codex-1", preview: "A Codex talk", updatedAt: 1 }],
        }),
        readAntigravitySummaries: async () => {
          throw new Error("locked");
        },
      });
      expect(listed.unreadable).toEqual(["antigravity"]);
      expect(listed.sessions.map((row) => [row.agentId, row.sessionId])).toEqual([
        ["codex", "codex-1"],
      ]);
    });

    it("reads only agy when narrowed to it, and leaves out held conversations", async () => {
      await mkdir(lanes[0]!, { recursive: true });
      const listCodexSessions = vi.fn(noCodex);
      const real0 = await realpath(lanes[0]!);
      const listed = await listHelpPastSessions(
        paths([path.join(root, "h.codex")]),
        {
          claudeProjectsRoot: path.join(root, "projects"),
          listCodexSessions,
          readAntigravitySummaries: async () =>
            summaries([
              { conversation_id: "held-ID", workspace_uris: uris(real0) },
              { conversation_id: "free", workspace_uris: uris(real0) },
            ]),
        },
        { agentId: "antigravity", exclude: new Set(["HELD-id"]) }
      );
      expect(listed.sessions.map((row) => row.sessionId)).toEqual(["free"]);
      expect(listCodexSessions).not.toHaveBeenCalled();
    });
  });
});
