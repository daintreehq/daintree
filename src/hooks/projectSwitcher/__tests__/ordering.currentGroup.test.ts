import { describe, expect, it } from "vitest";
import type { Project } from "@shared/types";
import type { ProjectGroup } from "@shared/types/project";
import type { ProjectStatusMap } from "@shared/types/ipc/project";
import {
  buildBandRanks,
  buildBrowseBands,
  buildSearchableProjects,
  makeSortModeFor,
  resolveCurrentGroupId,
  sortBrowseOrder,
} from "../ordering";
import {
  bandTopAfterResort,
  captureLayout,
  filingOf,
  isStatsSensitive,
  resortBand,
} from "../frozenLayout";
import { liftScratches, scratchLiftBand } from "../scratchLift";
import type { SearchableScratch } from "../types";

const group = (id: string, position: number): ProjectGroup => ({
  id,
  name: id.toUpperCase(),
  position,
  sortMode: "alphabetical",
  createdAt: position,
});

const project = (id: string, overrides: Partial<Project> = {}): Project => ({
  id,
  name: id,
  path: `/repo/${id}`,
  emoji: "🌲",
  lastOpened: 0,
  status: "closed",
  ...overrides,
});

type Stats = ProjectStatusMap[string];
const stats = (overrides: Partial<Stats> = {}): Stats =>
  ({
    activeAgentCount: 0,
    waitingAgentCount: 0,
    blockedAgentCount: 0,
    completedAgentCount: 0,
    unacknowledgedCompletedAgentCount: 0,
    snoozedAgentCount: 0,
    processCount: 0,
    ...overrides,
  }) as Stats;

function browse(
  projects: Project[],
  statsById: ProjectStatusMap,
  groups: ProjectGroup[],
  currentProjectId: string | undefined
) {
  const groupsById = new Map(groups.map((g) => [g.id, g]));
  const currentGroupId = resolveCurrentGroupId(projects, currentProjectId, groupsById);
  const rows = buildSearchableProjects(projects, statsById, {
    currentProjectId,
    displayPathById: new Map(),
    presenceByProjectId: { otherWindows: new Map(), thisWindow: new Map() },
    frecencyNow: 0,
    groupsById,
    currentGroupId,
  });
  const ranks = buildBandRanks(groups, currentGroupId);
  const ordered = sortBrowseOrder(rows, makeSortModeFor("mostUsed", groupsById), ranks);
  const bands = buildBrowseBands(ordered, {}, groupsById, groups, ranks);
  return { ordered, bands, ranks };
}

const layout = (ordered: ReturnType<typeof browse>["ordered"]) =>
  ordered.map((row) => `${row.section}:${row.id}`);

describe("browse with the current project in a group (#18437)", () => {
  const groups = [group("first", 0), group("site", 1), group("last", 2)];

  const projects = [
    project("current", { groupId: "site", status: "active" }),
    project("sib-waiting", { groupId: "site" }),
    project("sib-unread", { groupId: "site" }),
    project("sib-pinned", { groupId: "site", pinned: true }),
    project("sib-running", { groupId: "site" }),
    project("sib-archived", { groupId: "site", archivedAt: 1 }),
    project("sib-missing", { groupId: "site", status: "missing" }),
    project("asking", {}),
    project("unread-only", {}),
    project("unread-grouped", { groupId: "first" }),
    project("pinned", { pinned: true }),
    project("running", {}),
    project("snoozed", {}),
    project("in-first", { groupId: "first" }),
    project("in-last", { groupId: "last" }),
    project("loose", {}),
  ];
  const statsById: ProjectStatusMap = {
    "sib-waiting": stats({ waitingAgentCount: 1 }),
    "sib-unread": stats({ completedAgentCount: 2, unacknowledgedCompletedAgentCount: 2 }),
    "sib-running": stats({ activeAgentCount: 1 }),
    asking: stats({ blockedAgentCount: 1 }),
    "unread-only": stats({ completedAgentCount: 1, unacknowledgedCompletedAgentCount: 1 }),
    "unread-grouped": stats({ completedAgentCount: 1, unacknowledgedCompletedAgentCount: 1 }),
    running: stats({ activeAgentCount: 2 }),
    snoozed: stats({ snoozedAgentCount: 1 }),
  };

  it("draws the current group first, headed by the current project, then the usual bands", () => {
    const { ordered, bands } = browse(projects, statsById, groups, "current");

    expect(layout(ordered)).toEqual([
      "group:site:current",
      "group:site:sib-pinned",
      "group:site:sib-running",
      "group:site:sib-unread",
      "group:site:sib-waiting",
      "attention:asking",
      "pinned:pinned",
      "running:running",
      "snoozed:snoozed",
      "group:first:in-first",
      "group:first:unread-grouped",
      "group:last:in-last",
      "other:loose",
      "other:unread-only",
      "archived:sib-archived",
      "unavailable:sib-missing",
    ]);
    expect(bands.map((band) => band.key)).toEqual([
      "group:site",
      "attention",
      "pinned",
      "running",
      "snoozed",
      "group:first",
      "group:last",
      "other",
      "archived",
      "unavailable",
    ]);
    expect(bands.find((band) => band.key === "group:site")?.isCurrentGroup).toBe(true);
    expect(bands.filter((band) => band.isCurrentGroup)).toHaveLength(1);
    expect(new Set(ordered.map((row) => row.id)).size).toBe(ordered.length);
  });

  it("keeps the current project at the head of its group whatever the group's order", () => {
    const zFirst = [
      project("a-sib", { groupId: "site" }),
      project("z-current", { groupId: "site" }),
    ];
    const { ordered } = browse(zFirst, {}, groups, "z-current");
    expect(ordered.map((row) => row.id)).toEqual(["z-current", "a-sib"]);
  });

  it("keeps today's layout for an ungrouped current project, completions aside", () => {
    const ungrouped = projects.map((p) => (p.id === "current" ? { ...p, groupId: undefined } : p));
    const { ordered } = browse(ungrouped, statsById, groups, "current");

    expect(layout(ordered)).toEqual([
      "current:current",
      "attention:asking",
      "attention:sib-waiting",
      "pinned:pinned",
      "pinned:sib-pinned",
      "running:running",
      "snoozed:snoozed",
      "group:first:in-first",
      "group:first:unread-grouped",
      "group:site:sib-running",
      "group:site:sib-unread",
      "group:last:in-last",
      "other:loose",
      "other:unread-only",
      "archived:sib-archived",
      "unavailable:sib-missing",
    ]);
  });

  it("files a project with only unread completions by its other state", () => {
    const { ordered } = browse(
      [
        project("current", { status: "active" }),
        project("unread-pinned", { pinned: true }),
        project("unread-running", {}),
        project("unread-loose", {}),
      ],
      {
        "unread-pinned": stats({ unacknowledgedCompletedAgentCount: 1 }),
        "unread-running": stats({ activeAgentCount: 1, unacknowledgedCompletedAgentCount: 1 }),
        "unread-loose": stats({ unacknowledgedCompletedAgentCount: 3 }),
      },
      [],
      "current"
    );
    expect(layout(ordered)).toEqual([
      "current:current",
      "pinned:unread-pinned",
      "running:unread-running",
      "other:unread-loose",
    ]);
    expect(
      ordered.find((row) => row.id === "unread-loose")?.unacknowledgedCompletedAgentCount
    ).toBe(3);
  });

  it("falls back to the plain layout when the current project's group no longer exists", () => {
    const orphan = [project("current", { groupId: "gone" }), project("sib", { groupId: "gone" })];
    const { ordered, ranks } = browse(orphan, {}, groups, "current");
    expect(layout(ordered)).toEqual(["current:current", "other:sib"]);
    expect(ranks.get("current")).toBe(0);
    expect(ranks.get("attention")).toBe(1);
  });

  it("ranks the current group between Current and Needs attention, others unmoved", () => {
    const ranks = buildBandRanks(groups, "site");
    const keys = [...ranks.entries()].sort((a, b) => a[1] - b[1]).map(([key]) => key);
    expect(keys).toEqual([
      "current",
      "group:site",
      "attention",
      "pinned",
      "running",
      "snoozed",
      "group:first",
      "group:last",
      "other",
      "archived",
      "unavailable",
    ]);
  });
});

describe("freeze and scratch lift with a current group", () => {
  const groups = [group("site", 0)];
  const projects = [
    project("current", { groupId: "site", status: "active" }),
    project("b-sib", { groupId: "site" }),
    project("c-sib", { groupId: "site", status: "missing" }),
    project("loose", {}),
  ];

  it("treats a sibling's band as settled without stats, and its membership as filing", () => {
    const { ordered } = browse(projects, {}, groups, "current");
    const sib = ordered.find((row) => row.id === "b-sib")!;
    const loose = ordered.find((row) => row.id === "loose")!;
    expect(isStatsSensitive(sib)).toBe(false);
    expect(isStatsSensitive(loose)).toBe(true);
    expect(filingOf(sib)).not.toBe(filingOf({ ...sib, isInCurrentGroup: false }));
  });

  it("keeps a sibling's filing when only its folder goes missing", () => {
    const { ordered } = browse(projects, {}, groups, "current");
    const sib = ordered.find((row) => row.id === "b-sib")!;
    const missing = browse(
      projects.map((p) => (p.id === "b-sib" ? { ...p, status: "missing" as const } : p)),
      {},
      groups,
      "current"
    ).ordered.find((row) => row.id === "b-sib")!;
    expect(missing.section).toBe("unavailable");
    expect(filingOf(missing)).toBe(filingOf(sib));
  });

  it("re-sorts a current group with the current project first and restarts on a sibling", () => {
    const resortable = [
      project("z-current", { groupId: "site", status: "active", lastOpened: 1 }),
      project("a-sib", { groupId: "site", lastOpened: 100 }),
      project("b-sib", { groupId: "site", lastOpened: 900 }),
    ];
    const { ordered } = browse(resortable, {}, groups, "z-current");
    expect(ordered.map((row) => row.id)).toEqual(["z-current", "a-sib", "b-sib"]);
    const live = new Map(ordered.map((row) => [row.id, row]));
    const frozen = captureLayout(ordered);
    const modes = new Map([["group:site" as const, "recent" as const]]);

    expect(resortBand(frozen, live, "group:site", "recent")?.ids).toEqual([
      "z-current",
      "b-sib",
      "a-sib",
    ]);
    // Parked on the sibling that drops to last, the reset goes to the new top
    // sibling — not to the current project, which heads the band.
    expect(bandTopAfterResort(frozen, live, "a-sib", ["group:site"], modes)).toBe("b-sib");
  });

  it("leaves a scratch with only unread completions in the Scratch section", () => {
    expect(
      scratchLiftBand({
        id: "s-done",
        name: "Done",
        path: "/scratch/done",
        createdAt: 0,
        lastOpened: 0,
        isActive: false,
        activeAgentCount: 0,
        waitingAgentCount: 0,
        blockedAgentCount: 0,
        completedAgentCount: 2,
        unacknowledgedCompletedAgentCount: 2,
        snoozedAgentCount: 0,
        processCount: 0,
      })
    ).toBeNull();
  });

  it("declares a scratch-only Needs attention band below the current group", () => {
    const { ordered, bands } = browse(projects, {}, groups, "current");
    const scratch = {
      id: "scratch-1",
      name: "Scratch",
      path: "/scratch/1",
      createdAt: 0,
      lastOpened: 0,
      isActive: false,
      activeAgentCount: 0,
      waitingAgentCount: 1,
      blockedAgentCount: 0,
      completedAgentCount: 0,
      unacknowledgedCompletedAgentCount: 0,
      snoozedAgentCount: 0,
      processCount: 0,
    } as SearchableScratch;
    const results = ordered.map((row) => ({ kind: "project" as const, ...row }));
    const lifted = liftScratches(
      results,
      bands,
      [scratch],
      () => ({ band: "attention", tier: 1 }),
      {}
    );
    expect(lifted.bands.map((band) => band.key)).toEqual([
      "group:site",
      "attention",
      "other",
      "unavailable",
    ]);
    expect(lifted.results.map((row) => row.id)).toEqual([
      "current",
      "b-sib",
      "scratch-1",
      "loose",
      "c-sib",
    ]);
  });
});
