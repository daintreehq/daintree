import { describe, expect, it } from "vitest";
import {
  CORE_TIER_TOOLS,
  OWNED_TWIN_TOOLS,
  toNonRendererOwnedTools,
} from "../../../../shared/config/helpAssistantTierAllowlists.js";
import { MCP_EXTERNAL_TIER_TOOLS } from "../../../../shared/config/mcpExternalTierAllowlist.js";
import { BUILT_IN_ACTION_IDS } from "../../../../shared/config/actionIds.js";
import { HOST_DISPATCHABLE_ACTION_IDS } from "../hostDispatchableActions.js";

/**
 * The default tool sets' tools a host's session goes without while a Shell
 * drives its project, each for a reason that is about this machine. A tool
 * joining either set lands here or in the allowlist by decision, rather than
 * quietly dropping out of every Shell-driven session (#13350).
 */
const WITHHELD_FROM_HOSTS: Record<string, string> = {
  "diagnostics.openReview": "collects this Shell's diagnostics, not the host's",
  "copyTree.generateAndCopyFile": "writes this Shell's clipboard",
  // #13493: an assistant a Shell's window runs on its host relaying through
  // that Shell could reach every machine the Shell reaches.
  "host.call":
    "runs only for this machine's own assistants, never one a Shell's window runs on a host",
  "host.ensureProject":
    "brings this machine's own project for its own assistants, never one a Shell's window runs on a host",
  "host.settings":
    "changes hosts' settings for this machine's own assistants, never one a Shell's window runs on a host",
  "host.watch":
    "watches hosts for this machine's own assistants, never one a Shell's window runs on a host",
  "host.bringBack":
    "wakes and starts hosts for this machine's own assistants, never one a Shell's window runs on a host",
  "host.status":
    "reads hosts' projects for this machine's own assistants, never one a Shell's window runs on a host",
  "host.startAgentSignIn":
    "opens sign-ins on hosts in this machine's windows for its own assistants, never one a Shell's window runs on a host",
  "host.sshHostKeys":
    "reads hosts' SSH keys over this machine's links for its own assistants, never one a Shell's window runs on a host",
  // #18494: the review opens in this machine's Canopy window, for its own runs.
  "host.reviewTrash":
    "shows this machine's runs in its own Canopy window for its global Assistant, never one a Shell's window runs on a host",
  // #18358: its approval is asked in the window the session is pinned to, which
  // a Shell-driven host session has none of, so it would only ever be refused.
  "assistant.forget": "asks the person in a window on the machine the assistant runs on",
  // #18415: kept where this machine's own assistant reads it at its next launch.
  "assistant.keepPreference": "keeps preferences for this machine's own assistants",
  // #17091: the view ignores a host session's origin, so it is never this
  // Shell's assistant, the only caller these keep a project's links for.
  "project.links.list": "keeps a project's own links for this Shell's own assistant",
  "project.links.add": "keeps a project's own links for this Shell's own assistant",
  "project.links.update": "keeps a project's own links for this Shell's own assistant",
  "project.links.remove": "keeps a project's own links for this Shell's own assistant",
};

const DEFAULT_SURFACE = [
  ...new Set<string>([
    ...CORE_TIER_TOOLS,
    ...toNonRendererOwnedTools(CORE_TIER_TOOLS),
    ...MCP_EXTERNAL_TIER_TOOLS,
  ]),
];

describe("HOST_DISPATCHABLE_ACTION_IDS against the default MCP surface", () => {
  it.each(DEFAULT_SURFACE)("decides %s for a Shell-driven host session", (id) => {
    const allowed = HOST_DISPATCHABLE_ACTION_IDS.has(id);
    const withheld = id in WITHHELD_FROM_HOSTS;
    expect({ id, decided: allowed !== withheld }).toEqual({ id, decided: true });
  });

  it("withholds nothing that is no longer on the default surface", () => {
    for (const id of Object.keys(WITHHELD_FROM_HOSTS)) {
      expect(DEFAULT_SURFACE).toContain(id);
    }
  });

  it.each(Object.entries(OWNED_TWIN_TOOLS))(
    "carries %s's delegate whenever it carries the owned twin %s",
    (unscoped, owned) => {
      if (!HOST_DISPATCHABLE_ACTION_IDS.has(owned)) return;
      // The host checks ownership and then dispatches the unscoped action, so a
      // twin without its delegate is shown to the host and refused here.
      expect(HOST_DISPATCHABLE_ACTION_IDS.has(unscoped)).toBe(true);
    }
  );
});

describe("terminal settings a host's agent reaches through a Shell's view", () => {
  // Every terminalConfig setter in a remote window writes this machine's store:
  // its display and input settings, or the views it keeps cached. An agent on
  // the host is refused rather than reaching into the person's own screen
  // (#14697); one in the host's own window sets the host's values as before.
  const setters = BUILT_IN_ACTION_IDS.filter((id) => id.startsWith("terminalConfig.set"));

  it("covers the input, scrollback and performance setters", () => {
    expect(setters).toEqual(
      expect.arrayContaining([
        "terminalConfig.setScrollback",
        "terminalConfig.setPerformanceMode",
        "terminalConfig.setHybridInputEnabled",
        "terminalConfig.setHybridInputAutoFocus",
      ])
    );
  });

  it.each(setters)("refuses %s", (id) => {
    expect(HOST_DISPATCHABLE_ACTION_IDS.has(id)).toBe(false);
  });
});
