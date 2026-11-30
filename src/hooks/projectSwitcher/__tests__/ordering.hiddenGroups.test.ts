import { describe, expect, it } from "vitest";
import type { ProjectGroup } from "@shared/types/project";
import type { SearchableProject } from "../types";
import { buildBandRanks, buildBrowseBands } from "../ordering";

const group = (id: string, position: number, hidden?: boolean): ProjectGroup => ({
  id,
  name: id.toUpperCase(),
  position,
  sortMode: "mostUsed",
  createdAt: position,
  ...(hidden ? { hidden } : {}),
});

function row(id: string, section: SearchableProject["section"], groupId?: string) {
  return { id, section, groupId, activeAgentCount: 0 } as SearchableProject;
}

function bandKeys(projects: SearchableProject[], groups: ProjectGroup[]): string[] {
  return buildBrowseBands(
    projects,
    {},
    new Map(groups.map((g) => [g.id, g])),
    groups,
    buildBandRanks(groups)
  ).map((band) => band.key);
}

describe("browse bands and hidden groups", () => {
  it("draws no empty band for a hidden group, and every other group keeps its slot", () => {
    const groups = [group("a", 0), group("h", 1, true), group("b", 2)];
    expect(bandKeys([row("loose", "other")], groups)).toEqual(["group:a", "group:b", "other"]);
  });

  it("draws a hidden group's band in its own slot once a project lands in it", () => {
    const groups = [group("a", 0), group("h", 1, true), group("b", 2)];
    expect(bandKeys([row("p", "group:h", "h"), row("loose", "other")], groups)).toEqual([
      "group:a",
      "group:h",
      "group:b",
      "other",
    ]);
  });
});
