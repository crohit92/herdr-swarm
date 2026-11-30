import { describe, expect, test } from "bun:test";
import { decidePick, type PickInput, type PickItem } from "./pick-lib";

const STATES = { notReady: "To Do", ready: "Committed", inProgress: "Doing", completed: "Done" };

function input(overrides: Partial<PickInput> & { items: PickItem[] }): PickInput {
  return {
    links: [],
    externalStates: new Map(),
    flags: new Map(),
    prState: new Map(),
    states: STATES,
    buffer: 1,
    ...overrides,
  };
}

const item = (id: number, state: string, priority = 1): PickItem => ({ id, title: `Item ${id}`, state, priority });

describe("decidePick", () => {
  test("an item with no predecessors is eligible and promoted", () => {
    const d = decidePick(input({ items: [item(5, "To Do")] }));
    expect(d.promote).toBe(5);
    expect(d.eligible).toEqual([5]);
  });

  test("a successor is blocked while a predecessor is still in progress", () => {
    const d = decidePick(
      input({
        items: [item(1, "Doing"), item(2, "To Do")],
        links: [{ pred: 1, succ: 2 }],
      }),
    );
    expect(d.promote).toBeUndefined();
    expect(d.blocked).toEqual([{ id: 2, reasons: ["waiting on predecessor #1 (Doing)"] }]);
  });

  test("a predecessor that is Done with an open PR blocks its successor", () => {
    const d = decidePick(
      input({
        items: [item(1, "Done"), item(2, "To Do")],
        links: [{ pred: 1, succ: 2 }],
        flags: new Map([[1, { status: "done", prUrl: "https://pr/1" }]]),
        prState: new Map([["https://pr/1", "OPEN"]]),
      }),
    );
    expect(d.promote).toBeUndefined();
    expect(d.blocked[0]?.reasons[0]).toContain("its PR is open, not merged");
  });

  test("the successor is eligible once the predecessor's PR is merged", () => {
    const d = decidePick(
      input({
        items: [item(1, "Done"), item(2, "To Do")],
        links: [{ pred: 1, succ: 2 }],
        flags: new Map([[1, { status: "done", prUrl: "https://pr/1" }]]),
        prState: new Map([["https://pr/1", "MERGED"]]),
      }),
    );
    expect(d.promote).toBe(2);
  });

  test("a completed predecessor with no recorded PR blocks its successor", () => {
    const d = decidePick(
      input({
        items: [item(1, "Done"), item(2, "To Do")],
        links: [{ pred: 1, succ: 2 }],
      }),
    );
    expect(d.promote).toBeUndefined();
    expect(d.blocked[0]?.reasons[0]).toContain("has no recorded PR");
  });

  test("a predecessor whose PR state cannot be read blocks the successor", () => {
    const d = decidePick(
      input({
        items: [item(1, "Done"), item(2, "To Do")],
        links: [{ pred: 1, succ: 2 }],
        flags: new Map([[1, { status: "done", prUrl: "https://pr/1" }]]),
        prState: new Map([["https://pr/1", undefined]]),
      }),
    );
    expect(d.promote).toBeUndefined();
    expect(d.blocked[0]?.reasons[0]).toContain("PR state of predecessor #1 is unknown");
  });

  test("a predecessor outside my items is read from the external states", () => {
    const d = decidePick(
      input({
        items: [item(2, "To Do")],
        links: [{ pred: 9, succ: 2 }],
        externalStates: new Map([[9, "Doing"]]),
      }),
    );
    expect(d.blocked[0]?.reasons).toEqual(["waiting on predecessor #9 (Doing)"]);
  });

  test("a full ready buffer promotes nothing and says so", () => {
    const d = decidePick(input({ items: [item(1, "Committed"), item(2, "To Do")], buffer: 1 }));
    expect(d.promote).toBeUndefined();
    expect(d.reason).toContain("the ready buffer is full: 1 item(s) already in Committed (limit 1)");
  });

  test("with nothing in the not-ready state the reason says nothing is left to pick", () => {
    const d = decidePick(input({ items: [item(1, "Done")] }));
    expect(d.promote).toBeUndefined();
    expect(d.reason).toContain("nothing to pick");
  });

  test("the candidate that unblocks the most not-ready successors is chosen first", () => {
    const d = decidePick(
      input({
        items: [item(1, "To Do", 2), item(2, "To Do", 2), item(3, "To Do", 2), item(4, "To Do", 2)],
        links: [
          { pred: 2, succ: 3 },
          { pred: 2, succ: 4 },
        ],
        buffer: 2,
      }),
    );
    expect(d.promote).toBe(2);
  });

  test("ties are broken by the smaller priority number, then the smaller id", () => {
    const byPriority = decidePick(input({ items: [item(7, "To Do", 2), item(3, "To Do", 1)] }));
    expect(byPriority.promote).toBe(3);
    const byId = decidePick(input({ items: [item(7, "To Do", 1), item(3, "To Do", 1)] }));
    expect(byId.promote).toBe(3);
  });

  test("an item that already has a loop flag is not promoted again", () => {
    const d = decidePick(
      input({
        items: [item(5, "To Do")],
        flags: new Map([[5, { status: "doing" }]]),
      }),
    );
    expect(d.promote).toBeUndefined();
    expect(d.blocked[0]?.reasons).toEqual(["already has a loop flag (doing)"]);
  });
});

import { unmergedPrs } from "./pick-lib";

describe("unmergedPrs (the pick gate)", () => {
  test("a merged PR does not block", () => {
    const b = unmergedPrs([{ workItemId: 1, prUrl: "u1" }], new Map([["u1", "MERGED"]]));
    expect(b).toEqual([]);
  });

  test("an open PR blocks, and names the item", () => {
    const b = unmergedPrs([{ workItemId: 91, prUrl: "u91" }], new Map([["u91", "OPEN"]]));
    expect(b).toEqual([{ workItemId: 91, prUrl: "u91", state: "OPEN" }]);
  });

  test("a closed PR that was not merged blocks", () => {
    const b = unmergedPrs([{ workItemId: 5, prUrl: "u5" }], new Map([["u5", "CLOSED"]]));
    expect(b[0]?.state).toBe("CLOSED");
  });

  test("a PR whose state cannot be read blocks as unknown", () => {
    const b = unmergedPrs([{ workItemId: 5, prUrl: "u5" }], new Map([["u5", undefined]]));
    expect(b[0]?.state).toBe("unknown");
  });
});
