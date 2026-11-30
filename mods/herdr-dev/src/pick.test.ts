import { describe, expect, test } from "bun:test";
import { PICK_RESULT_FILE, pickTick, noticeFor, textKey, type PickIo, type PickResult, type PickState } from "./pick";
import type { ScriptResult } from "./types";

const T0 = Date.parse("2026-11-30T14:00:00Z");

const ok = (): ScriptResult => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false });

class FakePickIo implements PickIo {
  readonly stateDir = "/state";
  clock = T0;
  files = new Map<string, unknown>();
  handler: (io: FakePickIo) => ScriptResult | Promise<ScriptResult> = () => ok();
  ran: string[] = [];
  now() {
    return this.clock;
  }
  async readJson<T>(rel: string): Promise<T | undefined> {
    return this.files.get(rel) as T | undefined;
  }
  async writeJson(rel: string, value: unknown) {
    this.files.set(rel, structuredClone(value));
  }
  async runScript(name: string): Promise<ScriptResult> {
    this.ran.push(name);
    return this.handler(this);
  }
  setState(state: PickState) {
    this.files.set("pick.json", state);
  }
  setResult(result: PickResult) {
    this.files.set(PICK_RESULT_FILE, result);
  }
}

const result = (over: Partial<PickResult> = {}): PickResult => ({
  at: new Date(T0 + 1000).toISOString(),
  dry: false,
  promoted: null,
  reason: "nothing can start yet. #5: waiting on predecessor #4 (Doing)",
  eligible: [],
  blocked: [],
  ...over,
});

describe("pickTick", () => {
  test("a stopped picker does nothing and says so", async () => {
    const io = new FakePickIo();
    io.setState({ running: false });
    const r = await pickTick(io);
    expect(r.stop).toBe(true);
    expect(io.ran).toEqual([]);
  });

  test("a running picker runs the script and reports the promotion", async () => {
    const io = new FakePickIo();
    io.setState({ running: true });
    io.handler = (f) => {
      f.setResult(result({ promoted: 7, reason: "promote #7 to Committed" }));
      return ok();
    };
    const r = await pickTick(io);
    expect(io.ran).toEqual(["dev-pick-work"]);
    expect(r.outcome).toBe("promoted #7");
    expect(r.notices[0]?.key).toBe("promoted:7");
    expect(r.newNotices.map((n) => n.key)).toEqual(["promoted:7"]);
  });

  test("the same 'nothing found' answer does not raise a new notice each minute", async () => {
    const io = new FakePickIo();
    io.setState({ running: true });
    io.handler = (f) => {
      f.setResult(result({ at: new Date(f.clock + 1000).toISOString() }));
      return ok();
    };
    const first = await pickTick(io);
    expect(first.newNotices.length).toBe(1);
    io.clock = T0 + 60_000;
    io.handler = (f) => {
      f.setResult(result({ at: new Date(f.clock + 1000).toISOString() }));
      return ok();
    };
    const second = await pickTick(io);
    expect(second.newNotices).toEqual([]);
  });

  test("a failed script shows its output as an error", async () => {
    const io = new FakePickIo();
    io.setState({ running: true });
    io.handler = () => ({ exitCode: 1, stdout: "", stderr: "ERROR: az could not read the links", timedOut: false });
    const r = await pickTick(io);
    expect(r.notices[0]?.kind).toBe("error");
    expect(r.notices[0]?.text).toContain("az could not read the links");
  });

  test("a script stopped by the watchdog is reported as timed out", async () => {
    const io = new FakePickIo();
    io.setState({ running: true });
    io.handler = () => ({ exitCode: null, stdout: "", stderr: "", timedOut: true });
    const r = await pickTick(io);
    expect(r.outcome).toBe("pick check timed out");
  });

  test("a result older than this check is not used", async () => {
    const io = new FakePickIo();
    io.setState({ running: true });
    io.handler = (f) => {
      f.setResult(result({ at: new Date(T0 - 60_000).toISOString() }));
      return ok();
    };
    const r = await pickTick(io);
    expect(r.outcome).toBe("pick check wrote no result");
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
