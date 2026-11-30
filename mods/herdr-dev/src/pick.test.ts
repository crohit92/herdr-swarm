import { describe, expect, test } from "bun:test";
import { PICK_RESULT_FILE, pickTick, noticeFor, textKey, type PickIo, type PickResult, type PickState } from "./pick";
import type { RunResult } from "./types";

const T0 = Date.parse("2026-11-30T14:00:00Z");

class FakePickIo implements PickIo {
  readonly stateDir = "/state";
  clock = T0;
  files = new Map<string, unknown>();
  runs = new Map<string, RunResult>();
  invoked: string[] = [];
  private seq = 0;
  now() {
    return this.clock;
  }
  async readJson<T>(rel: string): Promise<T | undefined> {
    return this.files.get(rel) as T | undefined;
  }
  async writeJson(rel: string, value: unknown) {
    this.files.set(rel, structuredClone(value));
  }
  async invokeAction(action: string) {
    this.invoked.push(action);
    const id = `pick-${++this.seq}`;
    this.runs.set(id, { status: "running", stdout: "", stderr: "" });
    return id;
  }
  async runStatus(id: string) {
    return this.runs.get(id);
  }
  setState(state: PickState) {
    this.files.set("pick.json", state);
  }
  setResult(result: PickResult) {
    this.files.set(PICK_RESULT_FILE, result);
  }
  finish(id: string, exitCode: number, stderr = "") {
    this.runs.set(id, { status: exitCode === 0 ? "succeeded" : "failed", exitCode, stdout: "", stderr });
  }
}

const result = (over: Partial<PickResult> = {}): PickResult => ({
  at: new Date(T0 + 1000).toISOString(),
  dry: false,
  promoted: null,
  reason: "nothing can start yet. #5: waiting on predecessor #4 (Doing)",
  eligible: [],
  unverified: [],
  blocked: [],
  ...over,
});

describe("pickTick", () => {
  test("a stopped pick loop does nothing", async () => {
    const io = new FakePickIo();
    io.setState({ running: false });
    const r = await pickTick(io);
    expect(r.stop).toBe(true);
    expect(io.invoked).toEqual([]);
  });

  test("a running loop starts a check, then waits for it", async () => {
    const io = new FakePickIo();
    io.setState({ running: true });
    const first = await pickTick(io);
    expect(io.invoked).toEqual(["dev-pick-work"]);
    expect(first.outcome).toBe("checking for work");
    const second = await pickTick(io);
    expect(second.outcome).toBe("checking for work");
    expect(io.invoked.length).toBe(1);
  });

  test("a finished promotion is reported once as a notice", async () => {
    const io = new FakePickIo();
    io.setState({ running: true });
    await pickTick(io);
    const id = (io.files.get("pick.json") as PickState).pending!.logId;
    io.setResult(result({ promoted: 7, reason: "promote #7 to Committed" }));
    io.finish(id, 0);
    const r = await pickTick(io);
    expect(r.outcome).toBe("promoted #7");
    expect(r.notices[0]?.key).toBe("promoted:7");
    expect(r.newNotices.map((n) => n.key)).toEqual(["promoted:7"]);
  });

  test("the same 'nothing found' answer does not raise a new notice each minute", async () => {
    const io = new FakePickIo();
    io.setState({ running: true });
    await pickTick(io);
    const first = (io.files.get("pick.json") as PickState).pending!.logId;
    io.setResult(result());
    io.finish(first, 0);
    const a = await pickTick(io);
    expect(a.newNotices.length).toBe(1);

    io.setState({ ...(io.files.get("pick.json") as PickState), running: true });
    await pickTick(io);
    const second = (io.files.get("pick.json") as PickState).pending!.logId;
    io.clock = T0 + 60_000;
    io.setResult(result({ at: new Date(T0 + 61_000).toISOString() }));
    io.finish(second, 0);
    const b = await pickTick(io);
    expect(b.newNotices).toEqual([]);
  });

  test("a failed check shows its output as an error", async () => {
    const io = new FakePickIo();
    io.setState({ running: true });
    await pickTick(io);
    const id = (io.files.get("pick.json") as PickState).pending!.logId;
    io.finish(id, 1, "ERROR: az could not read the links");
    const r = await pickTick(io);
    expect(r.notices[0]?.kind).toBe("error");
    expect(r.notices[0]?.text).toContain("az could not read the links");
  });

  test("a result older than the check it belongs to is not used", async () => {
    const io = new FakePickIo();
    io.setState({ running: true });
    await pickTick(io);
    const id = (io.files.get("pick.json") as PickState).pending!.logId;
    io.setResult(result({ at: new Date(T0 - 60_000).toISOString() }));
    io.finish(id, 0);
    const r = await pickTick(io);
    expect(r.outcome).toBe("pick check wrote no result");
  });

  test("a check still running after 10 minutes is given up", async () => {
    const io = new FakePickIo();
    io.setState({ running: true, pending: { logId: "stuck", startedAt: T0 } });
    io.runs.set("stuck", { status: "running", stdout: "", stderr: "" });
    io.clock = T0 + 11 * 60_000;
    const r = await pickTick(io);
    expect(r.outcome).toBe("pick check stalled");
  });
});

describe("notices", () => {
  test("a promotion and a 'nothing found' answer have different keys", () => {
    expect(noticeFor(result({ promoted: 3 })).key).toBe("promoted:3");
    expect(noticeFor(result()).key.startsWith("none:")).toBe(true);
  });

  test("the same text always gives the same key", () => {
    expect(textKey("waiting on #4")).toBe(textKey("waiting on #4"));
    expect(textKey("waiting on #4")).not.toBe(textKey("waiting on #5"));
  });
});
