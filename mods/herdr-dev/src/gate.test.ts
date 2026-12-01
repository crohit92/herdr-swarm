import { describe, expect, test } from "bun:test";
import { buildGate } from "./gate";
import type { Flag } from "./types";

const flag = (id: number, prUrl?: string): Flag => ({ workItemId: id, status: "done", attempt: 1, startedAt: "t", updatedAt: "t", prUrl });

describe("buildGate", () => {
  test("no PRs: nothing waits", () => {
    expect(buildGate([], [])).toEqual({ waiting: [], unknown: [] });
  });

  test("all merged: nothing waits", () => {
    const g = buildGate([{ workItemId: 1, prUrl: "u1", state: "MERGED" }], [flag(1, "u1")]);
    expect(g.waiting).toEqual([]);
    expect(g.unknown).toEqual([]);
  });

  test("an open PR waits, and so does a closed one or one that cannot be read", () => {
    const g = buildGate(
      [
        { workItemId: 1, prUrl: "u1", state: "OPEN" },
        { workItemId: 2, prUrl: "u2", state: "CLOSED" },
        { workItemId: 3, prUrl: "u3", state: "unknown" },
      ],
      [],
    );
    expect(g.waiting.map((p) => p.workItemId)).toEqual([1, 2, 3]);
  });

  test("a flag whose PR the snapshot does not list is unknown", () => {
    const g = buildGate([], [flag(4, "u4")]);
    expect(g.unknown).toEqual([{ workItemId: 4, prUrl: "u4" }]);
  });

  test("a flag without a PR is never unknown", () => {
    expect(buildGate(undefined, [flag(5)]).unknown).toEqual([]);
  });
});
