import { describe, expect, it } from "vitest";
import { getPluginManifestSchema } from "../plugin.js";
import type { PluginOrigin } from "../../../shared/types/plugin.js";

/**
 * The top-level `application` descriptor (#14097): a project plugin names its
 * application and points at contributions it already declares. Every reference
 * must resolve in the same manifest before anything loads.
 */

const panel = { id: "overview", name: "Overview", iconId: "puzzle", color: "#ffffff" };
const VIEWS = [
  { id: "overview", componentPath: "dist/overview.js", location: "panel" },
  { id: "books", componentPath: "dist/books.js", location: "sidebar", name: "Books" },
  { id: "prefs", componentPath: "dist/prefs.js", location: "settings" },
];
const tour = {
  id: "welcome",
  title: "Welcome",
  componentPath: "dist/tours/welcome.js",
  chapters: [{ id: "intro", duration: 10, audioUrl: null, narrationHash: "0a1b2c3d" }],
};
const command = (id: string, kind: "command" | "query" = "command") => ({
  id,
  title: "Record a transaction",
  description: "Records one transaction",
  category: "Ledger",
  kind,
  danger: "safe",
});

const FULL_APPLICATION = {
  name: "Ledger",
  iconId: "puzzle",
  destination: "home",
  sidebarViewId: "books",
  settingsViewId: "prefs",
  welcomeTour: { id: "welcome", version: 2 },
  firstWorkflow: "record",
  requiredTools: ["data"],
  presentation: { forgeStats: "hidden", resumeSessions: "demoted" },
};

function manifest(application: unknown, overrides: Record<string, unknown> = {}) {
  return {
    name: "acme.ledger",
    version: "1.0.0",
    scope: "project",
    engines: { daintree: ">=0.1.0" },
    capabilities: ["mcp:expose"],
    application,
    contributes: {
      panels: [panel],
      views: VIEWS,
      tours: [tour],
      commands: [command("record"), command("balance", "query")],
      agentMcp: [{ id: "data", name: "Ledger data", mode: "tools" }],
      surfaces: { projectHome: { viewId: "overview" } },
    },
    ...overrides,
  };
}

function parse(value: unknown, origin: PluginOrigin = "project") {
  return getPluginManifestSchema(origin).safeParse(value);
}

function issues(result: ReturnType<typeof parse>) {
  if (result.success) return [];
  return result.error.issues.map((issue) => ({
    code: (issue as { params?: { errorCode?: string } }).params?.errorCode ?? issue.code,
    path: issue.path.join("."),
  }));
}

function withApplication(patch: Record<string, unknown>) {
  return manifest({ ...FULL_APPLICATION, ...patch });
}

describe("manifest application descriptor (#14097)", () => {
  it("accepts a descriptor whose every reference resolves", () => {
    const result = parse(manifest(FULL_APPLICATION));
    expect(issues(result)).toEqual([]);
    if (!result.success) return;
    expect(result.data.application).toEqual(FULL_APPLICATION);
  });

  it("still accepts a manifest naming the retired copyTree feature (#18514)", () => {
    // Its toolbar button moved into the file browser; a manifest published
    // while it existed must keep loading, and the key does nothing now.
    const result = parse(
      manifest({ ...FULL_APPLICATION, presentation: { forgeStats: "hidden", copyTree: "demoted" } })
    );
    expect(issues(result)).toEqual([]);
  });

  it("leaves a manifest without one exactly as it was", () => {
    const result = parse(manifest(undefined));
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.application).toBeUndefined();
  });

  it("accepts the minimum: a name and a grid destination", () => {
    const result = parse(
      manifest(
        { name: "Ledger", destination: "grid" },
        {
          contributes: {},
        }
      )
    );
    expect(issues(result)).toEqual([]);
  });

  it("rejects an unknown property, so nothing undeclared can ride along", () => {
    expect(issues(parse(withApplication({ token: "secret" })))).toEqual([
      { code: "unrecognized_keys", path: "application" },
    ]);
  });

  it("rejects a destination outside the host's Home/Grid vocabulary", () => {
    expect(issues(parse(withApplication({ destination: "dashboard" })))).toEqual([
      { code: "invalid_value", path: "application.destination" },
    ]);
  });

  it.each(["full", "beside-grid"])("accepts a Home arranged %s (#14107)", (arrangement) => {
    const result = parse(withApplication({ arrangement }));
    expect(issues(result)).toEqual([]);
    expect(result.success && result.data.application?.arrangement).toBe(arrangement);
  });

  it("rejects an arrangement outside the host's vocabulary", () => {
    expect(issues(parse(withApplication({ arrangement: "tabs" })))).toEqual([
      { code: "invalid_value", path: "application.arrangement" },
    ]);
  });

  it("rejects an arrangement on a grid destination, which has no Home to arrange", () => {
    expect(
      issues(parse(withApplication({ destination: "grid", arrangement: "beside-grid" })))
    ).toEqual([{ code: "application_arrangement_needs_home", path: "application.arrangement" }]);
  });

  it("is available to project plugins only", () => {
    const { scope: _scope, ...installed } = manifest({ name: "Ledger", destination: "grid" });
    void _scope;
    expect(issues(parse({ ...installed, contributes: {} }, "user"))).toEqual([
      { code: "application_project_scope_only", path: "application" },
    ]);
  });

  it("requires an engine range, so compatibility can be checked before it is put in force", () => {
    expect(issues(parse(manifest(FULL_APPLICATION, { engines: undefined })))).toEqual([
      { code: "application_engine_required", path: "application" },
    ]);
  });

  it("requires a claimed Home to open on Home", () => {
    const value = manifest(FULL_APPLICATION);
    const result = parse({ ...value, contributes: { ...value.contributes, surfaces: {} } });
    expect(issues(result)).toEqual([
      { code: "application_home_unclaimed", path: "application.destination" },
    ]);
  });

  it.each([
    [{ sidebarViewId: "missing" }, "application_sidebar_view_unknown", "application.sidebarViewId"],
    [{ sidebarViewId: "prefs" }, "application_sidebar_view_unknown", "application.sidebarViewId"],
    [
      { settingsViewId: "books" },
      "application_settings_view_unknown",
      "application.settingsViewId",
    ],
    [
      { welcomeTour: { id: "missing", version: 1 } },
      "application_tour_unknown",
      "application.welcomeTour.id",
    ],
    [{ firstWorkflow: "missing" }, "application_command_unknown", "application.firstWorkflow"],
    [{ firstWorkflow: "balance" }, "application_command_query", "application.firstWorkflow"],
    [{ requiredTools: ["other"] }, "application_tool_unknown", "application.requiredTools.0"],
    [{ requiredTools: ["data", "data"] }, "too_big", "application.requiredTools"],
    [
      { presentation: { noSuchFeature: "hidden" } },
      "application_presentation_unknown",
      "application.presentation.noSuchFeature",
    ],
    [
      { presentation: { resumeSessions: "hidden" } },
      "application_presentation_level",
      "application.presentation.resumeSessions",
    ],
  ])("rejects %j with %s", (patch, code, path) => {
    expect(issues(parse(withApplication(patch)))).toEqual([{ code, path }]);
  });

  it("rejects a welcome tour scoped to one panel", () => {
    const value = manifest(FULL_APPLICATION);
    const result = parse({
      ...value,
      contributes: { ...value.contributes, tours: [{ ...tour, panelKind: "overview" }] },
    });
    expect(issues(result)).toEqual([
      { code: "application_tour_panel_scoped", path: "application.welcomeTour.id" },
    ]);
  });

  it.each([0, 1.5, -1])("rejects welcome tour version %s", (version) => {
    expect(issues(parse(withApplication({ welcomeTour: { id: "welcome", version } })))).toEqual([
      { code: expect.any(String), path: "application.welcomeTour.version" },
    ]);
  });

  it("trims the name it keeps", () => {
    const result = parse(withApplication({ name: "  Ledger  " }));
    expect(result.success && result.data.application?.name).toBe("Ledger");
  });

  it("rejects unknown welcome tour keys", () => {
    expect(
      issues(parse(withApplication({ welcomeTour: { id: "welcome", version: 1, autoplay: true } })))
    ).toEqual([{ code: "unrecognized_keys", path: "application.welcomeTour" }]);
  });

  it("rejects a blank name", () => {
    expect(issues(parse(withApplication({ name: "   " })))).toEqual([
      { code: "too_small", path: "application.name" },
    ]);
  });
});

describe("manifest application navigation (#14108)", () => {
  const NAVIGATION = {
    version: 1,
    defaultSectionId: "overview",
    sections: [
      { id: "overview", title: "Overview" },
      {
        id: "record",
        title: "Record",
        params: {
          recordId: { type: "string", required: true, persist: true, maxLength: 64 },
          tab: { type: "integer" },
          pinned: { type: "boolean", persist: true },
        },
      },
    ],
  };

  function withNavigation(navigation: unknown) {
    return withApplication({ navigation });
  }

  it("accepts declared sections and parameters", () => {
    const result = parse(withNavigation(NAVIGATION));
    expect(issues(result)).toEqual([]);
    expect(result.success && result.data.application?.navigation).toEqual(NAVIGATION);
  });

  it("rejects a default section the navigation does not declare", () => {
    expect(issues(parse(withNavigation({ ...NAVIGATION, defaultSectionId: "inbox" })))).toEqual([
      {
        code: "application_navigation_default_unknown",
        path: "application.navigation.defaultSectionId",
      },
    ]);
  });

  it("rejects a default section that requires parameters", () => {
    expect(issues(parse(withNavigation({ ...NAVIGATION, defaultSectionId: "record" })))).toEqual([
      {
        code: "application_navigation_default_requires_params",
        path: "application.navigation.defaultSectionId",
      },
    ]);
  });

  it("rejects a section declared twice", () => {
    const sections = [...NAVIGATION.sections, { id: "overview", title: "Again" }];
    expect(issues(parse(withNavigation({ ...NAVIGATION, sections })))).toEqual([
      {
        code: "application_navigation_section_duplicate",
        path: "application.navigation.sections.2.id",
      },
    ]);
  });

  it("rejects a parameter type outside the primitive vocabulary", () => {
    const sections = [{ id: "overview", title: "Overview", params: { blob: { type: "object" } } }];
    expect(issues(parse(withNavigation({ ...NAVIGATION, sections })))).toEqual([
      { code: expect.any(String), path: "application.navigation.sections.0.params.blob.type" },
    ]);
  });

  it("rejects maxLength on a parameter that is not a string", () => {
    const sections = [
      { id: "overview", title: "Overview", params: { flag: { type: "boolean", maxLength: 4 } } },
    ];
    expect(issues(parse(withNavigation({ ...NAVIGATION, sections })))).toEqual([
      { code: "unrecognized_keys", path: "application.navigation.sections.0.params.flag" },
    ]);
  });

  it("rejects a string maxLength above the host's cap", () => {
    const sections = [
      { id: "overview", title: "Overview", params: { id: { type: "string", maxLength: 4096 } } },
    ];
    expect(issues(parse(withNavigation({ ...NAVIGATION, sections })))).toEqual([
      { code: "too_big", path: "application.navigation.sections.0.params.id.maxLength" },
    ]);
  });

  it.each(["__proto__", "constructor", "prototype"])("rejects a parameter named %s", (name) => {
    const params = JSON.parse(`{"${name}":{"type":"string"}}`) as unknown;
    const sections = [{ id: "overview", title: "Overview", params }];
    const result = parse(withNavigation({ ...NAVIGATION, sections }));
    // Refused, or (for `__proto__`, which the record parser never copies)
    // dropped: either way the declaration can't carry it.
    if (result.success) {
      const declared = result.data.application?.navigation?.sections[0]?.params ?? {};
      expect(Object.hasOwn(declared, name)).toBe(false);
      expect(Object.getPrototypeOf(declared)).toBe(Object.prototype);
    } else {
      expect(result.success).toBe(false);
    }
  });

  it("rejects more parameters than a section may declare", () => {
    const params = Object.fromEntries(
      Array.from({ length: 9 }, (_, i) => [`p${i}`, { type: "integer" }])
    );
    const sections = [{ id: "overview", title: "Overview", params }];
    expect(issues(parse(withNavigation({ ...NAVIGATION, sections })))).toEqual([
      { code: expect.any(String), path: "application.navigation.sections.0.params" },
    ]);
  });

  it("rejects more sections than an application may declare", () => {
    const sections = Array.from({ length: 25 }, (_, i) => ({ id: `s${i}`, title: `S${i}` }));
    expect(
      issues(parse(withNavigation({ ...NAVIGATION, defaultSectionId: "s0", sections })))
    ).toEqual([{ code: "too_big", path: "application.navigation.sections" }]);
  });

  it("rejects an unknown navigation key, so no route or action can ride along", () => {
    expect(issues(parse(withNavigation({ ...NAVIGATION, url: "daintree://x" })))).toEqual([
      { code: "unrecognized_keys", path: "application.navigation" },
    ]);
  });
});
