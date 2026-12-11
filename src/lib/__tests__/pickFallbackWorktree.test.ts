import { describe, expect, it } from "vitest";
import type { WorktreeSnapshot } from "@shared/types";
import { getNormalizedWorktreeList } from "@/hooks/useWorktrees";
import { pickFallbackWorktreeId } from "../pickFallbackWorktree";

const snapshot = (fields: Partial<WorktreeSnapshot> & { id: string }) =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only the fields the order reads
  ({ name: fields.id, path: `/repo/${fields.id}`, ...fields }) as WorktreeSnapshot;
const map = (...worktrees: WorktreeSnapshot[]) => new Map(worktrees.map((w) => [w.id, w]));

describe("pickFallbackWorktreeId", () => {
  it("takes main wherever it sits", () => {
    expect(
      pickFallbackWorktreeId(
        map(
          snapshot({ id: "a", lastActivityTimestamp: 2 }),
          snapshot({ id: "m", isMainWorktree: true })
        )
      )
    ).toBe("m");
  });

  it("names nothing for an empty list", () => {
    expect(pickFallbackWorktreeId(new Map())).toBeNull();
  });

  it("agrees with the sidebar's first worktree when there's no main", () => {
    const cases = [
      map(
        snapshot({ id: "b", lastActivityTimestamp: 1 }),
        snapshot({ id: "a", lastActivityTimestamp: 5 })
      ),
      map(snapshot({ id: "b" }), snapshot({ id: "a" })),
      map(snapshot({ id: "x", name: "feature-10" }), snapshot({ id: "y", name: "feature-9" })),
      // A future timestamp isn't activity, so it ranks with none.
      map(
        snapshot({ id: "z", lastActivityTimestamp: Date.now() + 60_000 }),
        snapshot({ id: "c", lastActivityTimestamp: 3 })
      ),
    ];
    for (const worktrees of cases) {
      expect(pickFallbackWorktreeId(worktrees)).toBe(getNormalizedWorktreeList(worktrees)[0]?.id);
    }
  });
});
