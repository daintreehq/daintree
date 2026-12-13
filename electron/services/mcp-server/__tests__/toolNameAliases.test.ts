import { describe, expect, it } from "vitest";
import { BUILT_IN_ACTION_IDS } from "../../../../shared/config/actionIds.js";
import { ToolNameAliases, UNDERSCORE_TOOL_NAME_MAX_LENGTH } from "../toolNameAliases.js";

// What agy 1.5.30 holds `mcp_<server>_<tool>` to (#18461).
const AGY_TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;
const agyName = (alias: string) => `mcp_daintree_${alias}`;

const PROJECT_PLUGIN_ACTION = `project__${"a".repeat(64)}__acme.ledger.stages.run`;

describe("ToolNameAliases", () => {
  it("names every built-in action within agy's pattern, readably and uniquely", () => {
    const names = new ToolNameAliases();
    names.assign(BUILT_IN_ACTION_IDS);
    const aliases = BUILT_IN_ACTION_IDS.map((id) => names.aliasOf(id));
    for (const alias of aliases) expect(agyName(alias)).toMatch(AGY_TOOL_NAME);
    expect(new Set(aliases).size).toBe(BUILT_IN_ACTION_IDS.length);
    expect(names.aliasOf("host.list")).toBe("host_list");
    expect(names.aliasOf("terminal.sendCommandOwned")).toBe("terminal_sendCommandOwned");
    for (const id of BUILT_IN_ACTION_IDS) expect(names.idOf(names.aliasOf(id))).toBe(id);
  });

  it("shortens a project plugin action to fit, keeping its own end", () => {
    const names = new ToolNameAliases();
    names.assign([PROJECT_PLUGIN_ACTION]);
    const alias = names.aliasOf(PROJECT_PLUGIN_ACTION);
    expect(alias.length).toBe(UNDERSCORE_TOOL_NAME_MAX_LENGTH);
    expect(agyName(alias)).toMatch(AGY_TOOL_NAME);
    expect(alias).toContain("acme_ledger_stages_run");
    expect(names.idOf(alias)).toBe(PROJECT_PLUGIN_ACTION);
  });

  it("keeps an id at the budget as it is and shortens one a character past it", () => {
    const atBudget = `acme.${"x".repeat(UNDERSCORE_TOOL_NAME_MAX_LENGTH - 5)}`;
    const pastBudget = `acme.${"y".repeat(UNDERSCORE_TOOL_NAME_MAX_LENGTH - 4)}`;
    const names = new ToolNameAliases();
    names.assign([atBudget, pastBudget]);
    expect(names.aliasOf(atBudget)).toBe(atBudget.replace(".", "_"));
    expect(names.aliasOf(pastBudget).length).toBe(UNDERSCORE_TOOL_NAME_MAX_LENGTH);
    expect(names.aliasOf(pastBudget)).not.toBe(pastBudget.replace(".", "_"));
    expect(agyName(names.aliasOf(pastBudget))).toMatch(AGY_TOOL_NAME);
  });

  it("gives the same names to two rewritten ids that want one spelling, whatever their order", () => {
    const ids = ["acme.ops.run", "acme.ops_run"];
    const forward = new ToolNameAliases();
    forward.assign(ids);
    const backward = new ToolNameAliases();
    backward.assign([...ids].reverse());
    for (const id of ids) expect(forward.aliasOf(id)).toBe(backward.aliasOf(id));
    expect(new Set(ids.map((id) => forward.aliasOf(id))).size).toBe(2);
  });

  it("gives the same names whatever order the ids come in", () => {
    const ids = ["acme.ops.stage.run", "acme.ops.stage_run", "acme_ops_stage_run", "host.list"];
    const forward = new ToolNameAliases();
    forward.assign(ids);
    const backward = new ToolNameAliases();
    backward.assign([...ids].reverse());
    for (const id of ids) expect(forward.aliasOf(id)).toBe(backward.aliasOf(id));
  });

  it("lets an id already in the alphabet keep its spelling, and moves the rewritten ones aside", () => {
    const names = new ToolNameAliases();
    names.assign(["acme.ops.run", "acme_ops_run", "acme.ops_run"]);
    expect(names.aliasOf("acme_ops_run")).toBe("acme_ops_run");
    const moved = [names.aliasOf("acme.ops.run"), names.aliasOf("acme.ops_run")];
    expect(new Set([...moved, "acme_ops_run"]).size).toBe(3);
    for (const alias of moved) expect(agyName(alias)).toMatch(AGY_TOOL_NAME);
    expect(names.idOf(moved[0]!)).toBe("acme.ops.run");
    expect(names.idOf(moved[1]!)).toBe("acme.ops_run");
  });

  it("never hands a name already given out to another id, even after its own id leaves", () => {
    const names = new ToolNameAliases();
    names.assign(["acme.ops.stage.run"]);
    expect(names.aliasOf("acme.ops.stage.run")).toBe("acme_ops_stage_run");
    // A later listing without it, and with an id that would want its name.
    names.assign(["acme.ops.stage_run"]);
    expect(names.idOf("acme_ops_stage_run")).toBe("acme.ops.stage.run");
    expect(names.aliasOf("acme.ops.stage_run")).not.toBe("acme_ops_stage_run");
    expect(names.idOf(names.aliasOf("acme.ops.stage_run"))).toBe("acme.ops.stage_run");
  });

  it("keeps a name for the session once given", () => {
    const names = new ToolNameAliases();
    names.assign(["host.list"]);
    names.assign(["host_list", "host.list"]);
    expect(names.aliasOf("host.list")).toBe("host_list");
    expect(names.idOf("host_list")).toBe("host.list");
    expect(names.aliasOf("host_list")).not.toBe("host_list");
  });

  it("answers nothing for a name it never gave", () => {
    const names = new ToolNameAliases();
    expect(names.idOf("host_list")).toBeUndefined();
    expect(names.aliasOf("host.list")).toBe("host.list");
  });
});
