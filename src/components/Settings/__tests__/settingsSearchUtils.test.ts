import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import {
  filterSettings,
  countMatchesPerTab,
  HighlightText,
  parseQuery,
} from "../settingsSearchUtils";
import { SETTINGS_SEARCH_INDEX, type SettingsSearchEntry } from "../settingsSearchIndex";
import type { SettingsTab } from "../SettingsDialog";

// Golden query regression test dataset
const GOLDEN_QUERIES = [
  { query: "theme", expectedTopResults: ["appearance-theme"] },
  { query: "font", expectedTopResults: ["appearance-font-size", "appearance-font-family"] },
  { query: "dark", expectedTopResults: ["appearance-theme"] },
  { query: "shortcut", expectedTopResults: ["keyboard-shortcuts"] },
  { query: "keybinding", expectedTopResults: ["keyboard-shortcuts"] },
  { query: "keyboard", expectedTopResults: ["keyboard-shortcuts"] },
  {
    query: "notification",
    expectedTopResults: ["notifications-sound", "notifications-completed", "tab-nav-notifications"],
  },
  {
    query: "notifications",
    expectedTopResults: ["tab-nav-notifications", "notifications-sound", "notifications-completed"],
  },
  { query: "sound", expectedTopResults: ["notifications-sound"] },
  { query: "agent", expectedTopResults: ["agents-default-agent"] },
  { query: "scrollback", expectedTopResults: ["terminal-scrollback"] },
  { query: "telemetry", expectedTopResults: ["privacy-telemetry-level", "tab-nav-privacy"] },
  { query: "env", expectedTopResults: ["tab-nav-environment", "environment-variables"] },
  { query: "environment", expectedTopResults: ["tab-nav-environment"] },
  { query: "worktree", expectedTopResults: ["tab-nav-worktree", "worktree-path-pattern"] },
  { query: "update", expectedTopResults: ["general-update-channel"] },
  { query: "voice", expectedTopResults: ["tab-nav-voice", "voice-enable"] },
  { query: "microphone", expectedTopResults: ["tab-nav-voice", "voice-enable"] },
  { query: "appearance", expectedTopResults: ["tab-nav-terminalAppearance", "appearance-theme"] },
  { query: "reclaim", expectedTopResults: ["general-idle-background-auto-close"] },
  { query: "github", expectedTopResults: ["forge-access-token", "tab-nav-code-forge"] },
  { query: "remote resources", expectedTopResults: ["tab-nav-project:environments"] },
  { query: "docker akash", expectedTopResults: ["tab-nav-project:environments"] },
  { query: "droplet", expectedTopResults: ["hosts-cloud-providers"] },
  { query: "digital ocean", expectedTopResults: ["hosts-cloud-providers"] },
] as const;

describe("filterSettings", () => {
  it("returns empty array for empty query", () => {
    expect(filterSettings(SETTINGS_SEARCH_INDEX, "")).toHaveLength(0);
    expect(filterSettings(SETTINGS_SEARCH_INDEX, "   ")).toHaveLength(0);
  });

  it("drops fuzzy-only rows when something matches the query literally", () => {
    // Fuse's fuzziness is what makes a typo still find a setting, but on a
    // well-spelled query it also returned rows containing the term nowhere at
    // all — "theme" surfaced the MCP server port, with nothing on the row to
    // explain why. The invariant is about the READER: every row in a result
    // set contains the thing that was searched for, whenever any row does.
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "theme");
    expect(results.length).toBeGreaterThan(0);
    for (const entry of results) {
      const haystack = [
        entry.title,
        entry.tabLabel,
        entry.description ?? "",
        entry.section ?? "",
        entry.subtabLabel ?? "",
        ...(entry.keywords ?? []),
      ]
        .join(" ")
        .toLowerCase();
      expect(haystack).toContain("theme");
    }
  });

  it("decides on literal matches only among rows that are eligible to be shown", () => {
    // A literal hit that a hard filter is about to remove must not evict the
    // eligible fuzzy rows first — that returned an empty list.
    const base = {
      scope: "global" as const,
      kind: "section" as const,
      section: "S",
      description: "",
    };
    const index = [
      { ...base, id: "g", tab: "general" as const, tabLabel: "General", title: "Theme" },
      {
        ...base,
        id: "p",
        scope: "project" as const,
        tab: "project:general" as const,
        tabLabel: "Project",
        title: "Themes",
      },
    ] as unknown as Parameters<typeof filterSettings>[0];

    const noProject = filterSettings(index, "themes", { hasProject: false });
    expect(noProject.map((r) => r.id)).toEqual(["g"]);

    const modifiedOnly = filterSettings(index, "themes @modified", {
      modifiedTabs: new Set(["general"]) as never,
    });
    expect(modifiedOnly.map((r) => r.id)).toEqual(["g"]);
  });

  it.each(["folder", "project", "window", "Dock", "Finder", "Explorer", "file manager"])(
    "finds the window opening setting by %s, with or without a project open",
    (query) => {
      for (const hasProject of [true, false]) {
        const hit = filterSettings(SETTINGS_SEARCH_INDEX, query, { hasProject }).find(
          (entry) => entry.id === "general-window-opening"
        );
        expect(hit?.tab).toBe("general");
        expect(hit?.subtab).toBe("overview");
      }
    }
  );

  it.each(["links", "bookmarks", "custom links", "global links", "launcher", "portal links"])(
    "finds the person's own links on the Links page by %s, with or without a project open",
    (query) => {
      for (const hasProject of [true, false]) {
        const hit = filterSettings(SETTINGS_SEARCH_INDEX, query, { hasProject }).find(
          (entry) => entry.id === "global-links"
        );
        expect(hit?.tab).toBe("links");
      }
    }
  );

  it.each(["group", "folder", "project group"])(
    "finds the project's group row by %s while a project is open",
    (query) => {
      const hit = filterSettings(SETTINGS_SEARCH_INDEX, query, { hasProject: true }).find(
        (entry) => entry.id === "project-group"
      );
      expect(hit?.tab).toBe("project:general");
    }
  );

  it("still answers a misspelling, where fuzzy matching is the whole point", () => {
    // The gate only fires when a literal match exists, so typo tolerance has
    // to survive it untouched.
    expect(filterSettings(SETTINGS_SEARCH_INDEX, "thme").length).toBeGreaterThan(0);
  });

  it("matches by title text", () => {
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "Scrollback History");
    expect(results.length).toBeGreaterThan(0);
    // All results must have "scrollback" in some field — presence check, not exclusivity
    expect(results.some((r) => r.id === "terminal-scrollback")).toBe(true);
  });

  it("matches by description text", () => {
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "JetBrains");
    expect(results.length).toBeGreaterThan(0);
    expect(results.some((r) => r.tab === "terminalAppearance")).toBe(true);
  });

  it("matches by keyword", () => {
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "caffeinate");
    expect(results.length).toBeGreaterThan(0);
    // "caffeinate" is only ever a keyword, on a general entry
    expect(results.some((r) => r.tab === "general")).toBe(true);
  });

  it("matches by tab label", () => {
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "Notifications");
    expect(results.some((r) => r.tab === "notifications")).toBe(true);
  });

  it("is case-insensitive", () => {
    const lower = filterSettings(SETTINGS_SEARCH_INDEX, "scrollback");
    const upper = filterSettings(SETTINGS_SEARCH_INDEX, "SCROLLBACK");
    expect(lower).toEqual(upper);
  });

  it("trims whitespace from query", () => {
    const trimmed = filterSettings(SETTINGS_SEARCH_INDEX, "font");
    const padded = filterSettings(SETTINGS_SEARCH_INDEX, "  font  ");
    expect(trimmed).toEqual(padded);
  });

  it("handles special regex characters without throwing", () => {
    expect(() => filterSettings(SETTINGS_SEARCH_INDEX, "(")).not.toThrow();
    expect(() => filterSettings(SETTINGS_SEARCH_INDEX, ".*+?^${}|[]\\")).not.toThrow();
    expect(() => filterSettings(SETTINGS_SEARCH_INDEX, "[invalid")).not.toThrow();
  });

  it("returns no results for unmatched query", () => {
    expect(filterSettings(SETTINGS_SEARCH_INDEX, "zzznomatch999")).toHaveLength(0);
  });

  it("no longer surfaces the About entry for a 'beta' search (#11121)", () => {
    // The stale "beta" keyword was removed from the general-about metadata so
    // stable builds don't advertise a Beta identity through settings search.
    expect(
      filterSettings(SETTINGS_SEARCH_INDEX, "beta").some((r) => r.id === "general-about")
    ).toBe(false);
    // Control: the About entry is still discoverable by its real keywords, so
    // the assertion above can't pass vacuously by the entry dropping out entirely.
    expect(
      filterSettings(SETTINGS_SEARCH_INDEX, "about").some((r) => r.id === "general-about")
    ).toBe(true);
  });

  it("matches the external editor entry for an antigravity query", () => {
    for (const query of ["antigravity", "Antigravity IDE"]) {
      const results = filterSettings(SETTINGS_SEARCH_INDEX, query);
      expect(results.some((r) => r.id === "editor-external")).toBe(true);
    }
  });

  it("matches the external editor entry for each JetBrains IDE", () => {
    for (const query of [
      "JetBrains",
      "WebStorm",
      "IntelliJ IDEA",
      "PhpStorm",
      "PyCharm",
      "GoLand",
      "Rider",
      "CLion",
      "DataGrip",
      "RubyMine",
    ]) {
      const results = filterSettings(SETTINGS_SEARCH_INDEX, query);
      expect(
        results.some((r) => r.id === "editor-external"),
        query
      ).toBe(true);
    }
  });

  it("finds the dictation cleanup model by either model's name", () => {
    for (const query of ["cleanup model", "terra", "luna"]) {
      const results = filterSettings(SETTINGS_SEARCH_INDEX, query);
      expect(results.some((r) => r.id === "voice-cleanup-model")).toBe(true);
    }
  });

  it("matches the forge access-token entry for a github token query", () => {
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "github token");
    expect(results.some((r) => r.id === "forge-access-token")).toBe(true);
  });
});

describe("countMatchesPerTab", () => {
  it("returns empty object for empty results", () => {
    expect(countMatchesPerTab([])).toEqual({});
  });

  it("aggregates counts — total equals result count", () => {
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "default");
    const counts = countMatchesPerTab(results);
    const total = Object.values(counts).reduce((a, b) => (a ?? 0) + (b ?? 0), 0);
    expect(total).toBe(results.length);
  });

  it("only includes tabs that have matches", () => {
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "github token");
    const counts = countMatchesPerTab(results);
    // All results should be github tab — relaxed: every key has count > 0
    for (const count of Object.values(counts)) {
      expect(count).toBeGreaterThan(0);
    }
    // And code-forge should be one of the tabs with matches
    expect(counts["code-forge"]).toBeGreaterThanOrEqual(1);
  });
});

/**
 * The class the match wrapper carries. Named once so these tests assert the
 * BEHAVIOUR — matched runs are wrapped, unmatched ones are not, casing and full
 * text survive — rather than pinning a colour decision that has already changed
 * twice. Two properties are load-bearing and asserted separately below: the
 * treatment must not be the accent token (accent is not for membership), and it
 * must not change text metrics (the row must not reflow as the user types).
 */
const HIGHLIGHT_CLASS = "bg-overlay-medium";

describe("HighlightText", () => {
  it("does not spend the accent budget on matches", () => {
    const html = renderToStaticMarkup(HighlightText({ text: "Font size", query: "font" }));
    expect(html).not.toContain("text-search-highlight-text");
    expect(html).not.toContain("accent");
  });

  it("renders plain text when query is empty", () => {
    const html = renderToStaticMarkup(HighlightText({ text: "Hello World", query: "" }));
    expect(html).not.toContain(HIGHLIGHT_CLASS);
    expect(html).toContain("Hello World");
  });

  it("wraps matching text in a highlight span", () => {
    const html = renderToStaticMarkup(HighlightText({ text: "Font size setting", query: "font" }));
    expect(html).toContain(HIGHLIGHT_CLASS);
    // No weight change: bolding reflows the row as the user types. Whatever
    // the highlight treatment becomes, it must not alter text metrics.
    expect(html).not.toContain("font-semibold");
    expect(html).not.toContain("font-bold");
    // The matched portion should be inside the highlight span
    expect(html.toLowerCase()).toContain(">font<");
  });

  it("is case-insensitive in highlighting", () => {
    const html = renderToStaticMarkup(HighlightText({ text: "GitHub Token", query: "github" }));
    expect(html).toContain(HIGHLIGHT_CLASS);
    // Original casing preserved
    expect(html).toContain("GitHub");
  });

  it("highlights multiple occurrences", () => {
    const html = renderToStaticMarkup(
      HighlightText({ text: "font family font size", query: "font" })
    );
    const highlightCount = (html.match(new RegExp(HIGHLIGHT_CLASS, "g")) ?? []).length;
    expect(highlightCount).toBeGreaterThanOrEqual(2);
  });

  it("preserves full text content after highlighting", () => {
    const text = "Reduce scrollback and disable animations";
    const html = renderToStaticMarkup(HighlightText({ text, query: "scrollback" }));
    // Strip tags to get text content
    const textContent = html.replace(/<[^>]+>/g, "");
    expect(textContent).toBe(text);
  });

  it("handles regex metacharacters safely", () => {
    expect(() =>
      renderToStaticMarkup(HighlightText({ text: "Some (text) here", query: "(" }))
    ).not.toThrow();
    expect(() =>
      renderToStaticMarkup(HighlightText({ text: "Star * match", query: "*" }))
    ).not.toThrow();
  });
});

describe("subtab-aware search", () => {
  it("includes subtabLabel in searchable haystack", () => {
    const index = [
      {
        id: "test-entry",
        tab: "agents" as const,
        scope: "global" as const,
        kind: "section" as const,
        tabLabel: "CLI agents",
        section: "Settings",
        title: "Some Setting",
        description: "Some description",
        subtab: "gemini",
        subtabLabel: "Gemini",
      },
    ];
    const results = filterSettings(index, "gemini");
    expect(results).toHaveLength(1);
    expect(results[0]!.id).toBe("test-entry");
  });

  it("countMatchesPerTab is unaffected by subtab presence", () => {
    const index = [
      {
        id: "a",
        tab: "agents" as const,
        scope: "global" as const,
        kind: "section" as const,
        tabLabel: "CLI agents",
        section: "S",
        title: "Enable",
        description: "d",
        subtab: "claude",
      },
      {
        id: "b",
        tab: "agents" as const,
        scope: "global" as const,
        kind: "section" as const,
        tabLabel: "CLI agents",
        section: "S",
        title: "Enable Gemini",
        description: "d",
        subtab: "gemini",
      },
    ];
    const results = filterSettings(index, "enable");
    const counts = countMatchesPerTab(results);
    expect(counts.agents).toBe(2);
  });
});

describe("SETTINGS_SEARCH_INDEX", () => {
  it("has no duplicate ids", () => {
    const ids = SETTINGS_SEARCH_INDEX.map((e) => e.id);
    const unique = new Set(ids);
    expect(unique.size).toBe(ids.length);
  });

  it("every entry has required fields", () => {
    for (const entry of SETTINGS_SEARCH_INDEX) {
      expect(entry.id, "id should be defined").toBeTruthy();
      expect(entry.tab, "tab should be defined").toBeTruthy();
      expect(entry.tabLabel, "tabLabel should be defined").toBeTruthy();
      expect(entry.section, "section should be defined").toBeTruthy();
      expect(entry.title, "title should be defined").toBeTruthy();
      expect(entry.description, "description should be defined").toBeTruthy();
      expect(
        ["tab-nav", "section"],
        `entry "${entry.id}" kind should be a valid discriminator`
      ).toContain(entry.kind);
    }
  });

  it("has a tab-nav entry for every tab", () => {
    const tabTitles: Record<string, string> = {
      general: "General",
      keyboard: "Keyboard shortcuts",
      terminal: "Panel grid",
      terminalAppearance: "Appearance",
      worktree: "Worktree paths",
      agents: "CLI agents",
      "code-forge": "Code forge",
      toolbar: "Toolbar customization",
      notifications: "Notifications",
      links: "Links",
      integrations: "Integrations",
      voice: "Voice input",
      canopy: "Canopy",
      decisions: "Decisions",
      assistant: "Daintree Assistant",

      mcp: "MCP server",
      plugins: "Plugins",
      "plugin-actions": "Plugin actions",
      "run-history": "Run history",
      environment: "Environment variables",
      privacy: "Privacy & data",
      "import-export": "Import & export",
      troubleshooting: "Troubleshooting",
      "project:general": "General",
      "project:context": "Context",
      "project:variables": "Variables",
      "project:automation": "Worktree setup",
      "project:recipes": "Recipes",
      "project:schedules": "Schedules",
      "project:notifications": "Notifications",
      "project:code-forge": "Code forge",
      "project:plugins": "Plugins",
    };
    for (const tabKey of Object.keys(tabTitles)) {
      const navEntry = SETTINGS_SEARCH_INDEX.find((e) => e.id === `tab-nav-${tabKey}`);
      expect(navEntry, `tab-nav entry should exist for "${tabKey}"`).toBeDefined();
    }
  });
});

describe("Appearance tab search index subtab metadata", () => {
  const APPEARANCE_SUBTAB_IDS = ["app", "terminal"];
  const appearanceFieldEntries = SETTINGS_SEARCH_INDEX.filter(
    (e) => e.tab === "terminalAppearance" && e.kind === "section"
  );

  it("all Appearance field entries have valid subtab metadata", () => {
    const validSubtabs = new Set(APPEARANCE_SUBTAB_IDS);
    const validLabels = new Set(["App", "Terminal"]);
    for (const entry of appearanceFieldEntries) {
      expect(
        validSubtabs.has(entry.subtab!),
        `entry "${entry.id}" subtab "${entry.subtab}" should be a known subtab id`
      ).toBe(true);
      expect(
        validLabels.has(entry.subtabLabel!),
        `entry "${entry.id}" subtabLabel "${entry.subtabLabel}" should be a known label`
      ).toBe(true);
    }
  });
});

describe("voice tab coverage", () => {
  it.each(["deepgram", "push to talk", "input device", "recording mode"])(
    "returns a voice result for '%s'",
    (query) => {
      const results = filterSettings(SETTINGS_SEARCH_INDEX, query);
      expect(results.some((r) => r.tab === "voice")).toBe(true);
    }
  );

  it("no longer matches the retired 'whisper' model name", () => {
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "whisper");
    expect(results.some((r) => r.tab === "voice")).toBe(false);
  });

  it("returns results for 'speech' query", () => {
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "speech");
    expect(results.some((r) => r.tab === "voice")).toBe(true);
  });

  it("returns results for 'transcription' query", () => {
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "transcription");
    expect(results.some((r) => r.tab === "voice")).toBe(true);
  });
});

function entry(overrides: Partial<SettingsSearchEntry> & { id: string }): SettingsSearchEntry {
  return {
    tab: "code-forge",
    tabLabel: "Code forge",
    scope: "global",
    kind: "section",
    section: "Forge",
    title: overrides.id,
    description: "",
    ...overrides,
  };
}

describe("subtab pages", () => {
  // The same row twice, once as a page of its own and once as a section, the section
  // listed first so nothing but the page bonus can put the page ahead.
  const fields = { title: "Acme", keywords: ["Acme"], subtab: "acme", subtabLabel: "Acme" };
  const index = [
    entry({ id: "acme-section", ...fields }),
    entry({ id: "acme-page", kind: "tab-nav", ...fields }),
  ];

  it("ranks a subtab shown as a page first for its exact name", () => {
    expect(filterSettings(index, "acme")[0]?.id).toBe("acme-page");
  });

  it("gives the parent page's name to the parent page, not to its subtab pages", () => {
    const withParent = [
      ...index,
      entry({ id: "parent-page", kind: "tab-nav", title: "Code forge" }),
    ];
    expect(filterSettings(withParent, "code forge")[0]?.id).toBe("parent-page");
  });

  it("leaves a row that only shares the subtab's label without the page bonus", () => {
    const rows = [
      entry({ id: "under-acme", title: "Token", subtab: "acme", subtabLabel: "Acme" }),
      entry({ id: "named-acme", title: "Acme sync" }),
    ];
    expect(filterSettings(rows, "acme")[0]?.id).toBe("named-acme");
  });
});

describe("one-letter words beside longer ones", () => {
  const index = [
    entry({ id: "generic", title: "Token", keywords: ["token"] }),
    entry({ id: "x-token", title: "X token", keywords: ["token"] }),
    entry({ id: "get-token", title: "Get a token", keywords: ["token"] }),
  ];

  it("no longer fail every row", () => {
    expect(filterSettings(index, "get a token").map((e) => e.id)).toEqual(["get-token"]);
  });

  it("rank first the row with a word they start", () => {
    expect(filterSettings(index, "x token")[0]?.id).toBe("x-token");
    // Without the letter, the row named just "Token" is ahead.
    expect(filterSettings(index, "token")[0]?.id).toBe("generic");
    expect(filterSettings(index, "a token")[0]?.id).toBe("get-token");
  });

  it("never drop a row, since a lone letter is as often half a word", () => {
    const typing = [
      entry({
        id: "dictation",
        title: "Dictating answers",
        description: "Voice that isn't sent",
      }),
      entry({ id: "transcription", title: "Voice transcription", keywords: ["voice"] }),
      entry({ id: "voice-other", title: "Voice input", keywords: ["voice"] }),
    ];
    const results = filterSettings(typing, "voice t").map((e) => e.id);
    expect(results[0]).toBe("transcription");
    expect(results).toContain("voice-other");
    expect(filterSettings(index, "2 token").map((e) => e.id)).toHaveLength(3);
  });

  it("are marked only where they start a word", () => {
    const html = renderToStaticMarkup(HighlightText({ text: "Get a token", query: "get a token" }));
    expect(html.match(/bg-overlay-medium/g)).toHaveLength(3);
    // The "a" inside "Stand" is no word's start.
    const other = renderToStaticMarkup(HighlightText({ text: "Stand by", query: "a by" }));
    expect(other.match(/bg-overlay-medium/g)).toHaveLength(1);
    // The longer word wins where both start, and a letter may start a word.
    const longer = renderToStaticMarkup(
      HighlightText({ text: "Keyboard shortcuts", query: "s shortcuts" })
    );
    expect(longer).toContain(">shortcuts</span>");
    const start = renderToStaticMarkup(HighlightText({ text: "Set token", query: "s token" }));
    expect(start).toContain(">S</span>");
  });
});

describe("tab-name ranking", () => {
  it("tab-nav entry ranks first for exact tab name queries", () => {
    const queries = ["Panel grid", "Keyboard", "Code forge"];
    for (const query of queries) {
      const results = filterSettings(SETTINGS_SEARCH_INDEX, query);
      expect(
        results[0]?.kind === "tab-nav",
        `"${query}" should return a tab-nav entry first, got "${results[0]?.id}"`
      ).toBe(true);
    }
  });

  it("compound queries rank field entries above tab-nav entries", () => {
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "notifications sound");
    expect(results.length).toBeGreaterThan(0);
    expect(
      results[0]?.id,
      `"notifications sound" should rank field entry first, got "${results[0]?.id}"`
    ).toBe("notifications-sound");
  });

  it("nav group label queries return tab-nav results", () => {
    const groups = ["general", "terminal", "integrations", "support"];
    for (const group of groups) {
      const results = filterSettings(SETTINGS_SEARCH_INDEX, group);
      expect(
        results.some((r) => r.kind === "tab-nav"),
        `"${group}" should return at least one tab-nav result`
      ).toBe(true);
    }
  });
});

describe("fuzzy matching", () => {
  it("matches prefix queries — 'notif' finds notifications", () => {
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "notif");
    expect(results.some((r) => r.tab === "notifications")).toBe(true);
  });

  it("matches prefix queries — 'keybind' finds keyboard", () => {
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "keybind");
    expect(results.some((r) => r.tab === "keyboard")).toBe(true);
  });

  it("matches 'perf' to performance mode", () => {
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "perf");
    expect(results.some((r) => r.id === "terminal-performance-mode")).toBe(true);
  });

  it("matches 'dark mode' to appearance theme", () => {
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "dark mode");
    expect(results.some((r) => r.id === "appearance-theme")).toBe(true);
  });

  it("does not return garbage for unrelated short queries", () => {
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "zzz");
    expect(results).toHaveLength(0);
  });

  it("does not interpret Fuse extended search operators like '!'", () => {
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "!font");
    // Should not return inverse/all results — should treat "!font" as literal
    expect(results.length).toBeLessThan(5);
  });

  it("multi-token query requires all tokens to match (AND semantics)", () => {
    const index = [
      {
        id: "a",
        tab: "general" as const,
        scope: "global" as const,
        kind: "section" as const,
        tabLabel: "General",
        section: "S",
        title: "Font Size",
        description: "d",
      },
      {
        id: "b",
        tab: "general" as const,
        scope: "global" as const,
        kind: "section" as const,
        tabLabel: "General",
        section: "S",
        title: "Color Scheme",
        description: "d",
      },
    ];
    const results = filterSettings(index, "font size");
    expect(results.some((r) => r.id === "a")).toBe(true);
    expect(results.some((r) => r.id === "b")).toBe(false);
  });
});

describe("parseQuery", () => {
  it("extracts @modified token", () => {
    const result = parseQuery("@modified");
    expect(result.filterModified).toBe(true);
    expect(result.cleanQuery).toBe("");
    expect(result.tokens).toHaveLength(0);
  });

  it("extracts @mod shorthand", () => {
    const result = parseQuery("@mod");
    expect(result.filterModified).toBe(true);
    expect(result.cleanQuery).toBe("");
  });

  it("strips @modified from compound query", () => {
    const result = parseQuery("font @modified");
    expect(result.filterModified).toBe(true);
    expect(result.cleanQuery).toBe("font");
    expect(result.tokens).toEqual(["font"]);
  });

  it("strips @mod from compound query", () => {
    const result = parseQuery("@mod font size");
    expect(result.filterModified).toBe(true);
    expect(result.cleanQuery).toBe("font size");
    expect(result.tokens).toEqual(["font", "size"]);
  });

  it("returns filterModified=false for normal queries", () => {
    const result = parseQuery("font size");
    expect(result.filterModified).toBe(false);
    expect(result.cleanQuery).toBe("font size");
    expect(result.tokens).toEqual(["font", "size"]);
  });

  it("does not match embedded @modified (e.g., foo@modified)", () => {
    const result = parseQuery("foo@modified");
    expect(result.filterModified).toBe(false);
    expect(result.tokens).toEqual(["foo@modified"]);
  });

  it("handles repeated @modified tokens", () => {
    const result = parseQuery("@modified @modified font");
    expect(result.filterModified).toBe(true);
    expect(result.tokens).toEqual(["font"]);
  });
});

describe("@modified filter", () => {
  it("returns empty when @modified with no modifiedTabs", () => {
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "@modified");
    expect(results).toHaveLength(0);
  });

  it("returns empty when @modified with empty modifiedTabs set", () => {
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "@modified", {
      modifiedTabs: new Set<SettingsTab>(),
    });
    expect(results).toHaveLength(0);
  });

  it("returns all general entries when @modified with general in modifiedTabs", () => {
    const modifiedTabs = new Set<SettingsTab>(["general"]);
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "@modified", { modifiedTabs });
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((r) => r.tab === "general")).toBe(true);
  });

  it("filters fuzzy results by modifiedTabs with compound query", () => {
    const modifiedTabs = new Set<SettingsTab>(["terminalAppearance"]);
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "font @modified", { modifiedTabs });
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((r) => r.tab === "terminalAppearance")).toBe(true);
  });

  it("@mod shorthand works the same as @modified", () => {
    const modifiedTabs = new Set<SettingsTab>(["general"]);
    const full = filterSettings(SETTINGS_SEARCH_INDEX, "@modified", { modifiedTabs });
    const short = filterSettings(SETTINGS_SEARCH_INDEX, "@mod", { modifiedTabs });
    expect(full).toEqual(short);
  });

  it("compound @modified query returns empty when no modified tabs match", () => {
    const modifiedTabs = new Set<SettingsTab>(["code-forge"]);
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "font @modified", { modifiedTabs });
    expect(results).toHaveLength(0);
  });
});

describe("cross-scope search merging", () => {
  it("returns cross-scope results when active scope is global", () => {
    // Issue #8235: searching "branch prefix" from the global scope used to
    // return zero results because the project entry was filtered out. The
    // merged search must surface it.
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "branch prefix", { scope: "global" });
    expect(results.some((r) => r.id === "project-branch-prefix")).toBe(true);
  });

  it("returns cross-scope results when active scope is project", () => {
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "telemetry", { scope: "project" });
    expect(results.some((r) => r.scope === "global")).toBe(true);
  });

  it("same-scope tab-nav ranks strictly above the cross-scope tab-nav for the same label", () => {
    // The central invariant of the merge: when both scopes own an
    // identically-labeled tab (e.g. "Notifications"), the user's active
    // scope's tab-nav must come first — otherwise the project entry
    // appears at #1 when the user is browsing global settings.
    const globalResults = filterSettings(SETTINGS_SEARCH_INDEX, "notifications", {
      scope: "global",
    });
    const globalIdx = globalResults.findIndex((r) => r.id === "tab-nav-notifications");
    const projectIdx = globalResults.findIndex((r) => r.id === "tab-nav-project:notifications");
    expect(globalIdx).toBeGreaterThanOrEqual(0);
    expect(projectIdx).toBeGreaterThanOrEqual(0);
    expect(globalIdx).toBeLessThan(projectIdx);

    const projectResults = filterSettings(SETTINGS_SEARCH_INDEX, "notifications", {
      scope: "project",
    });
    const projectIdx2 = projectResults.findIndex((r) => r.id === "tab-nav-project:notifications");
    const globalIdx2 = projectResults.findIndex((r) => r.id === "tab-nav-notifications");
    expect(projectIdx2).toBeGreaterThanOrEqual(0);
    expect(globalIdx2).toBeGreaterThanOrEqual(0);
    expect(projectIdx2).toBeLessThan(globalIdx2);
  });

  it("padded query still earns the tab-label exact-match bonus", () => {
    // Pre-fix, cleanQuery = raw was returned untrimmed for non-@modified
    // queries, which caused the exact tab-label match path to silently
    // miss when input had stray whitespace.
    const tight = filterSettings(SETTINGS_SEARCH_INDEX, "notifications", { scope: "global" });
    const padded = filterSettings(SETTINGS_SEARCH_INDEX, "  notifications  ", { scope: "global" });
    expect(padded[0]?.id).toBe(tight[0]?.id);
  });

  it("merges scopes by default when no scope is set", () => {
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "notifications");
    const scopes = new Set(results.map((r) => r.scope));
    expect(scopes.has("global")).toBe(true);
    expect(scopes.has("project")).toBe(true);
  });

  it("hides project-scope results when hasProject is false", () => {
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "branch prefix", {
      scope: "global",
      hasProject: false,
    });
    expect(results.every((r) => r.scope !== "project")).toBe(true);
    expect(results.some((r) => r.id === "project-branch-prefix")).toBe(false);
  });

  it("keeps project-scope results when hasProject is true", () => {
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "branch prefix", {
      scope: "global",
      hasProject: true,
    });
    expect(results.some((r) => r.scope === "project")).toBe(true);
  });

  it("@modified-only keeps the hard scope filter (empty-state copy is scope-specific)", () => {
    const modifiedTabs = new Set<SettingsTab>(["general"]);
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "@modified", {
      modifiedTabs,
      scope: "global",
    });
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((r) => r.scope === "global")).toBe(true);
  });

  it("@modified + text query naturally excludes cross-scope when modifiedTabs is scope-bounded", () => {
    const modifiedTabs = new Set<SettingsTab>(["general"]);
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "general @modified", {
      modifiedTabs,
      scope: "global",
    });
    expect(results.every((r) => r.tab === "general")).toBe(true);
  });
});

describe("requiresEnabled metadata", () => {
  it("every requiresEnabled.settingId references an existing entry", () => {
    const allIds = new Set(SETTINGS_SEARCH_INDEX.map((e) => e.id));
    for (const entry of SETTINGS_SEARCH_INDEX) {
      if (entry.requiresEnabled) {
        expect(
          allIds.has(entry.requiresEnabled.settingId),
          `${entry.id} references non-existent entry "${entry.requiresEnabled.settingId}"`
        ).toBe(true);
      }
    }
  });

  it("hidden settings still appear in search results", () => {
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "MCP port");
    expect(results.some((r) => r.id === "mcp-server-port")).toBe(true);
  });
});

describe("help dock discoverability", () => {
  it("finds default agent entry when searching for 'help dock'", () => {
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "help dock");
    expect(results.some((r) => r.id === "agents-default-agent")).toBe(true);
  });

  it("finds default agent entry when searching for 'keyboard shortcut'", () => {
    const results = filterSettings(SETTINGS_SEARCH_INDEX, "keyboard shortcut");
    expect(results.some((r) => r.id === "agents-default-agent")).toBe(true);
  });
});

describe("golden-query ranking", () => {
  it.each(GOLDEN_QUERIES)(
    '"$query" returns expected entries in top 3',
    ({ query, expectedTopResults }) => {
      const results = filterSettings(SETTINGS_SEARCH_INDEX, query, { scope: "global" });
      const top3Ids = results.slice(0, 3).map((r) => r.id);

      for (const expectedId of expectedTopResults) {
        expect(
          top3Ids.includes(expectedId),
          `query "${query}" should return "${expectedId}" in top 3, got: ${top3Ids.join(", ")}`
        ).toBe(true);
      }
    }
  );
});

describe("Resources section ranking (#10044)", () => {
  // The Resources section keeps a historical id of "tab-nav-project:environments"
  // for deep-link backward compat (see settingsTabRegistry.tsx). Pre-fix, the
  // post-scoring pass classified entries by `id.startsWith("tab-nav-")` and
  // applied a -3 penalty to multi-token queries, so the Resources section was
  // wrongly demoted in favor of any matching tab-nav row. With `kind: "section"`
  // on the Resources entry, the ranker now correctly classifies it as a
  // content section and applies no penalty.
  //
  // The fixtures below are constructed to be byte-identical in EVERY indexed
  // field (title, description, keywords, tab, tabLabel, section) and in
  // `scope` — so the only differentiator in the ranker is the -3 penalty
  // applied to `kind: "tab-nav"`. The tab-nav entry is listed first in the
  // array so that under the broken `id.startsWith` discriminator (which
  // penalises both), input-order tie-breaking would put the tab-nav first
  // and the assertion would fail. Under the fixed `kind` discriminator, only
  // the tab-nav entry is penalised, so the section outranks it and the
  // assertion passes.
  const sectionFixture = {
    id: "tab-nav-project:environments",
    tab: "project:automation" as const,
    scope: "project" as const,
    kind: "section" as const,
    tabLabel: "Worktree setup",
    section: "Resource Environments",
    title: "Resource Environments",
    description: "Remote resource definitions and default worktree mode",
    keywords: ["resources", "remote", "docker", "akash"],
  };

  const tabNavFixture = {
    id: "tab-nav-project:automation",
    tab: "project:automation" as const,
    scope: "project" as const,
    kind: "tab-nav" as const,
    tabLabel: "Worktree setup",
    section: "Resource Environments",
    title: "Resource Environments",
    description: "Remote resource definitions and default worktree mode",
    keywords: ["resources", "remote", "docker", "akash"],
  };

  // Use `as never` to satisfy the strict SettingsTab union without importing
  // the full SettingsTab enum at this test site — the ranker only reads
  // tab/tabLabel/scope/kind/id, not exhaustive tab constraints.
  const fixtureIndex = [tabNavFixture, sectionFixture] as never;

  for (const query of ["remote resources", "docker akash", "remote docker"]) {
    it(`"${query}" ranks Resources content section above a byte-identical tab-nav row`, () => {
      // Under the fixed `kind` discriminator: section wins (no -3 penalty).
      // Under the broken `id.startsWith` discriminator: both get -3, so they
      // tie on score; stable sort preserves input order and the tab-nav
      // (listed first) wins — assertion fails. This is the discriminator
      // isolation test.
      const results = filterSettings(fixtureIndex, query);
      const sectionIdx = results.findIndex((r) => r.id === "tab-nav-project:environments");
      const tabNavIdx = results.findIndex((r) => r.id === "tab-nav-project:automation");
      expect(
        sectionIdx,
        `section entry must be present in results for "${query}"`
      ).toBeGreaterThanOrEqual(0);
      expect(
        tabNavIdx,
        `tab-nav entry must be present in results for "${query}"`
      ).toBeGreaterThanOrEqual(0);
      expect(
        sectionIdx,
        `section (kind="section") should outrank byte-identical tab-nav (kind="tab-nav") for "${query}"`
      ).toBeLessThan(tabNavIdx);
    });
  }
});
