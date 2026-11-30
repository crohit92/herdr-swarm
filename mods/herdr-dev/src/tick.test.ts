// Tests for the tick logic, using an in-memory Io. No Herdr, Azure or filesystem.

import { describe, expect, test } from "bun:test";
import { tick, worktreesRoot, GRACE_MS, CLAIM_TIMEOUT_MS, buildPrompt } from "./tick";
import type { ActiveProject, AgentStatus, Flag, Io, LoopState, RunResult, StartResult, WorkItem, WorkItems } from "./types";

const PROJECT: ActiveProject = {
  repoRoot: "/code/herdr-swarm",
  azureProject: "Automation",
  intervalSeconds: 60,
  baseBranch: "main",
  maxAttempts: 3,
  maxItems: 1,
  states: { notReady: "To Do", ready: "To Do", inProgress: "Doing", completed: "Done" },
  stateDir: "/state",
  startedAt: "2026-11-26T09:00:00Z",
};

const T0 = Date.parse("2026-11-26T10:00:00Z");
const OLD = "2000-01-01T00:00:00.000Z";

class FakeIo implements Io {
  readonly stateDir = "/state";
  clock = T0;
  files = new Map<string, unknown>();
  invalid = new Set<string>();
  runs = new Map<string, RunResult>();
  invoked: string[] = [];
  requests = new Map<string, unknown>();
  agents = new Map<string, AgentStatus>();
  panes: string[] = [];
  closedPanes: string[] = [];
  trusted: string[] = [];
  prompts: Array<{ agent: string; text: string }> = [];
  startResult: StartResult = { ok: true };
  promptError: string | undefined;
  private seq = 0;

  now() {
    return this.clock;
  }
  async readJson<T>(rel: string): Promise<T | undefined> {
    if (this.invalid.has(rel)) throw new Error(`unreadable file: ${rel}`);
    return this.files.get(rel) as T | undefined;
  }
  async writeJson(rel: string, value: unknown) {
    this.files.set(rel, structuredClone(value));
  }
  async listFlagIds() {
    return [...new Set([...this.files.keys(), ...this.invalid])]
      .filter((k) => /^flags\/wi-\d+\.json$/.test(k))
      .map((k) => Number(k.match(/wi-(\d+)/)![1]))
      .sort((a, b) => a - b);
  }
  async countArchives(id: number) {
    return [...this.files.keys()].filter((k) => k.startsWith(`archive/wi-${id}-`)).length;
  }
  async writeRequest(action: string, value: unknown) {
    this.requests.set(action, value);
  }
  async invokeAction(action: string) {
    this.invoked.push(action);
    const logId = `log-${++this.seq}`;
    this.runs.set(logId, { status: "running", stdout: "", stderr: "" });
    return logId;
  }
  async runStatus(logId: string) {
    return this.runs.get(logId);
  }
  finishRun(logId: string, exitCode: number, stdout = "", stderr = "") {
    this.runs.set(logId, { status: exitCode === 0 ? "succeeded" : "failed", exitCode, stdout, stderr });
  }
  async agentStatus(name: string) {
    return this.agents.get(name);
  }
  async sendPrompt(agent: string, text: string) {
    if (this.promptError) return this.promptError;
    this.prompts.push({ agent, text });
    return undefined;
  }
  async startPane(_worktree: string) {
    const id = `w2:p${this.panes.length + 1}`;
    this.panes.push(id);
    return id;
  }
  async closePane(paneId: string) {
    this.closedPanes.push(paneId);
  }
  async startAgent(name: string, _paneId: string): Promise<StartResult> {
    if (this.startResult.ok || this.startResult.notReady) this.agents.set(name, "idle");
    return this.startResult;
  }
  async trustFolder(worktree: string, allowedRoot: string) {
    if (!worktree.startsWith(allowedRoot + "/")) throw new Error("outside the worktree folder");
    this.trusted.push(worktree);
  }

  setQueue(items: WorkItem[], fetchedAt = new Date(this.clock).toISOString(), inProgress: WorkItem[] = []) {
    this.files.set("work-items.json", { fetchedAt, project: "Automation", items, inProgress } satisfies WorkItems);
  }
  setLoop(loop: Partial<LoopState>) {
    this.files.set("loop.json", { running: true, ...loop });
  }
  setFlag(flag: Flag) {
    this.files.set(`flags/wi-${flag.workItemId}.json`, flag);
  }
  flag(id: number): Flag | undefined {
    return this.files.get(`flags/wi-${id}.json`) as Flag | undefined;
  }
  notices(): Array<{ key: string; kind: string; text: string }> {
    return (this.files.get("notices.json") as Array<{ key: string; kind: string; text: string }>) ?? [];
  }
  loop(): LoopState {
    return this.files.get("loop.json") as LoopState;
  }
}

const todo = (id: number, extra: Partial<WorkItem> = {}): WorkItem => ({
  id,
  title: `Item ${id}`,
  type: "Task",
  state: "To Do",
  tags: [],
  description: "",
  ...extra,
});

const flagAt = (id: number, status: Flag["status"], updatedAt: number, extra: Partial<Flag> = {}): Flag => ({
  workItemId: id,
  status,
  attempt: 1,
  branch: `feature/wi-${id}-item-${id}`,
  worktree: `/code/herdr-swarm-worktrees/wi-${id}`,
  startedAt: new Date(updatedAt).toISOString(),
  updatedAt: new Date(updatedAt).toISOString(),
  ...extra,
});

describe("loop control", () => {
  test("a stopped loop does nothing and says so", async () => {
    const io = new FakeIo();
    io.files.set("loop.json", { running: false });
    const r = await tick(io, PROJECT);
    expect(r.stop).toBe(true);
    expect(io.invoked).toEqual([]);
  });

  test("the first tick refreshes the queue and waits for it", async () => {
    const io = new FakeIo();
    io.setLoop({});
    const r = await tick(io, PROJECT);
    expect(io.invoked).toEqual(["dev-fetch-work-items"]);
    expect(r.outcome).toBe("refreshing the queue");
    expect(io.loop().pending?.kind).toBe("fetch");
  });

  test("with a limit of two, a second item starts while one is in progress", async () => {
    const io = new FakeIo();
    io.setQueue([todo(3)]);
    io.setFlag(flagAt(9, "doing", T0));
    io.files.set("agents/wi-9.json", { workItemId: 9, agentName: "wi-9", paneId: "p", worktree: "/x", startedAt: T0, sawWorking: true, promptSent: true });
    io.agents.set("wi-9", "working");
    io.setLoop({ lastJudgedFetchedAt: OLD });
    const r = await tick(io, { ...PROJECT, maxItems: 2 });
    expect(io.requests.get("claim")).toEqual({ workItemId: 3 });
    expect(r.outcome).toBe("claiming #3");
  });

  test("the limit is a hard cap: with as many unfinished items as the limit, nothing more starts", async () => {
    const io = new FakeIo();
    io.setQueue([todo(3)]);
    io.setFlag(flagAt(9, "doing", T0));
    io.setFlag(flagAt(8, "doing", T0));
    io.files.set("agents/wi-9.json", { workItemId: 9, agentName: "wi-9", paneId: "p", worktree: "/x", startedAt: T0, sawWorking: true, promptSent: true });
    io.files.set("agents/wi-8.json", { workItemId: 8, agentName: "wi-8", paneId: "q", worktree: "/y", startedAt: T0, sawWorking: true, promptSent: true });
    io.agents.set("wi-9", "working");
    io.agents.set("wi-8", "working");
    io.setLoop({ lastJudgedFetchedAt: OLD });
    const r = await tick(io, { ...PROJECT, maxItems: 2 });
    expect(io.invoked).toEqual([]);
    expect(r.outcome.startsWith("waiting:")).toBe(true);
  });

  test("only items in the configured ready state are started", async () => {
    const io = new FakeIo();
    io.setQueue([todo(3, { state: "To Do" }), todo(4, { state: "Ready" })]);
    io.setLoop({ lastJudgedFetchedAt: OLD });
    await tick(io, { ...PROJECT, states: { ...PROJECT.states, ready: "Ready" } });
    expect(io.requests.get("claim")).toEqual({ workItemId: 4 });
  });

  test("the loop reads one To Do item and starts only that one, even when more are waiting", async () => {
    const io = new FakeIo();
    io.setQueue([todo(3, { priority: 1 })]);
    io.setLoop({ lastJudgedFetchedAt: OLD });
    await tick(io, PROJECT);
    expect(io.invoked).toEqual(["dev-claim-work-item"]);
    expect(io.requests.get("claim")).toEqual({ workItemId: 3 });
  });

  test("a queue older than 60 seconds is refetched; a recent one is judged without a fetch", async () => {
    const stale = new FakeIo();
    stale.setQueue([todo(3)], new Date(T0 - 120_000).toISOString());
    stale.setLoop({ lastJudgedFetchedAt: OLD });
    await tick(stale, PROJECT);
    expect(stale.invoked).toEqual(["dev-fetch-work-items"]);

    const recent = new FakeIo();
    recent.setQueue([todo(3)], new Date(T0 - 20_000).toISOString());
    recent.setLoop({ lastJudgedFetchedAt: OLD });
    await tick(recent, PROJECT);
    expect(recent.invoked).toEqual(["dev-claim-work-item"]);
  });

  test("a pending run or a starting agent asks for a check soon; an idle loop does not", async () => {
    const io = new FakeIo();
    io.setQueue([todo(3)]);
    io.setLoop({ lastJudgedFetchedAt: OLD });
    const claim = await tick(io, PROJECT);
    expect(claim.followUp).toBe(true);

    const idle = new FakeIo();
    idle.setQueue([]);
    idle.setLoop({ lastJudgedFetchedAt: OLD });
    const none = await tick(idle, PROJECT);
    expect(none.followUp).toBe(false);
  });

  test("a run still running after 15 minutes is given up, and the loop carries on", async () => {
    const io = new FakeIo();
    io.setQueue([todo(3)]);
    io.setLoop({ lastJudgedFetchedAt: OLD, pending: { kind: "fetch", logId: "L-stuck", startedAt: T0 } });
    io.runs.set("L-stuck", { status: "running", stdout: "", stderr: "" });
    io.clock = T0 + 16 * 60_000;
    await tick(io, PROJECT);
    expect(io.notices().some((n) => n.key === "stalled-run:L-stuck" && n.kind === "error")).toBe(true);
    expect(io.loop().pending?.logId).not.toBe("L-stuck");
  });

  test("a run that is still running within 15 minutes is waited for", async () => {
    const io = new FakeIo();
    io.setLoop({ lastJudgedFetchedAt: OLD, pending: { kind: "fetch", logId: "L-slow", startedAt: T0 } });
    io.runs.set("L-slow", { status: "running", stdout: "", stderr: "" });
    io.clock = T0 + 5 * 60_000;
    const r = await tick(io, PROJECT);
    expect(r.outcome).toBe("waiting for fetch");
    expect(io.invoked).toEqual([]);
  });

  test("a fresh queue is judged on the first run, without fetching again", async () => {
    const io = new FakeIo();
    io.setQueue([todo(3)]);
    io.setLoop({});
    const r = await tick(io, PROJECT);
    expect(io.invoked).toEqual(["dev-claim-work-item"]);
    expect(r.outcome).toBe("claiming #3");
  });

  test("a loop that keeps refreshing never starts work if the queue is judged every other tick", async () => {
    const io = new FakeIo();
    io.setLoop({});
    await tick(io, PROJECT); // fetch starts
    io.setQueue([todo(3)], new Date(T0 + 1000).toISOString());
    io.finishRun(io.loop().pending!.logId, 0, JSON.stringify({ ok: true, stateDir: "/state" }));
    await tick(io, PROJECT); // fetch finishes
    await tick(io, PROJECT); // judge: claims the top item
    expect(io.invoked.at(-1)).toBe("dev-claim-work-item");
    expect(io.invoked.filter((a) => a === "dev-fetch-work-items")).toHaveLength(1);
  });

  test("while a run is still running, the tick only waits", async () => {
    const io = new FakeIo();
    io.setLoop({});
    await tick(io, PROJECT);
    const r = await tick(io, PROJECT);
    expect(r.outcome).toBe("waiting for fetch");
    expect(io.invoked).toEqual(["dev-fetch-work-items"]);
  });

  test("a fetch that reports a different state directory stops the loop", async () => {
    const io = new FakeIo();
    io.setLoop({});
    await tick(io, PROJECT);
    const logId = io.loop().pending!.logId;
    io.setQueue([]);
    io.finishRun(logId, 0, JSON.stringify({ ok: true, stateDir: "/elsewhere" }));
    const r = await tick(io, PROJECT);
    expect(r.stop).toBe(true);
    expect(io.notices().some((n) => n.key === "state-dir" && n.kind === "conflict")).toBe(true);
  });

  test("a run missing from the plugin log is given up after the timeout", async () => {
    const io = new FakeIo();
    io.setLoop({ pending: { kind: "claim", logId: "missing", workItemId: 1, startedAt: T0 } });
    io.clock = T0 + 3 * 60_000;
    await tick(io, PROJECT);
    expect(io.notices().some((n) => n.key === "lost-run:missing")).toBe(true);
    expect(io.loop().pending?.logId).not.toBe("missing");
  });
});

describe("picking and claiming", () => {
  test("claims the top To Do item by priority, then by id", async () => {
    const io = new FakeIo();
    io.setQueue([todo(3, { priority: 2 }), todo(4, { priority: 1 }), todo(2)]);
    io.setLoop({ lastJudgedFetchedAt: OLD });
    await tick(io, PROJECT);
    expect(io.flag(4)?.status).toBe("claiming");
    expect(io.requests.get("claim")).toEqual({ workItemId: 4 });
    expect(io.invoked.at(-1)).toBe("dev-claim-work-item");
  });

  test("only one item starts at a time", async () => {
    const io = new FakeIo();
    io.setQueue([todo(1), todo(2)]);
    io.setLoop({ lastJudgedFetchedAt: OLD });
    io.setFlag(flagAt(9, "doing", T0));
    io.files.set("agents/wi-9.json", { workItemId: 9, agentName: "wi-9", paneId: "p", worktree: "/x", startedAt: T0, sawWorking: true, promptSent: true });
    io.agents.set("wi-9", "working");
    const r = await tick(io, PROJECT);
    expect(io.invoked).toEqual([]);
    expect(r.outcome).toBe("waiting: #9 doing");
  });

  test("a top item that already has a flag is reported and nothing below it starts", async () => {
    const io = new FakeIo();
    io.setQueue([todo(1), todo(2)]);
    io.setLoop({ lastJudgedFetchedAt: OLD });
    io.setFlag(flagAt(1, "done", T0));
    const r = await tick(io, PROJECT);
    expect(io.invoked).toEqual([]);
    expect(r.outcome).toBe("blocked: #1 already has a flag");
  });

  test("an item at the attempt limit is reported, not claimed", async () => {
    const io = new FakeIo();
    io.setQueue([todo(7)]);
    io.setLoop({ lastJudgedFetchedAt: OLD });
    for (let i = 0; i < 3; i++) io.files.set(`archive/wi-7-${i}.json`, { reason: "x" });
    const r = await tick(io, PROJECT);
    expect(io.invoked).toEqual([]);
    expect(io.notices().some((n) => n.key === "cap:7" && n.kind === "conflict")).toBe(true);
    expect(r.outcome).toBe("blocked: #7 reached the attempt limit");
  });

  test("with no To Do items the tick says so and does nothing", async () => {
    const io = new FakeIo();
    io.setQueue([todo(1, { state: "Done" })]);
    io.setFlag(flagAt(1, "done", T0));
    io.setLoop({ lastJudgedFetchedAt: OLD });
    const r = await tick(io, PROJECT);
    expect(io.invoked).toEqual([]);
    expect(r.outcome).toBe("skipped: no To Do items");
  });

  test("a flagged item whose Azure state disagrees is reported, and blocks any new start", async () => {
    const io = new FakeIo();
    io.setQueue([todo(2)], undefined, [todo(1, { state: "To Do" })]);
    io.setFlag(flagAt(1, "doing", T0));
    io.setLoop({ lastJudgedFetchedAt: OLD });
    await tick(io, PROJECT);
    expect(io.notices().some((n) => n.key === "mismatch:1" && n.kind === "mismatch")).toBe(true);
    expect(io.flag(2)).toBeUndefined();
    expect(io.invoked).toEqual([]);
  });

  test("an unreadable flag blocks the queue and is reported", async () => {
    const io = new FakeIo();
    io.setQueue([todo(1)]);
    io.setLoop({ lastJudgedFetchedAt: OLD });
    io.invalid.add("flags/wi-5.json");
    const r = await tick(io, PROJECT);
    expect(io.invoked).toEqual([]);
    expect(r.outcome).toBe("blocked: unreadable flag for #5");
  });
});

describe("claim, agent start and completion", () => {
  test("a finished claim starts the agent, trusts the worktree and sends the prompt once idle", async () => {
    const io = new FakeIo();
    io.setQueue([todo(5, { title: "Fix login", description: "Redirect after login." })]);
    io.setLoop({ lastJudgedFetchedAt: OLD });
    await tick(io, PROJECT); // judge: claim invoked
    const claimLog = io.loop().pending!.logId;
    expect(io.invoked.at(-1)).toBe("dev-claim-work-item");

    // The claim action's effect: flag moves to doing, Azure to Doing.
    io.setFlag(flagAt(5, "doing", T0, { worktree: "/code/herdr-swarm-worktrees/wi-5" }));
    io.setQueue([todo(5, { title: "Fix login", description: "Redirect after login.", state: "Doing" })], new Date(T0 + 1000).toISOString());
    io.finishRun(claimLog, 0, '{"ok":true}');

    // A finished claim continues into the next step in the same tick: the agent starts.
    const r = await tick(io, PROJECT);
    expect(io.notices().some((n) => n.key === "claim:5")).toBe(false);
    expect(r.outcome).toBe("started the agent for #5");
    expect(io.trusted).toEqual(["/code/herdr-swarm-worktrees/wi-5"]);
    expect(io.panes.length).toBe(1);
    expect((io.files.get("agents/wi-5.json") as { agentName: string }).agentName).toBe("wi-5");
  });

  test("an agent that is not ready yet is still recorded, and its prompt waits until it is idle", async () => {
    const io = new FakeIo();
    io.setQueue([todo(5)]);
    io.setFlag(flagAt(5, "doing", T0));
    io.setLoop({ lastJudgedFetchedAt: OLD });
    io.startResult = { ok: false, notReady: true, message: "blocked during startup" };
    await tick(io, PROJECT);
    expect(io.files.get("agents/wi-5.json")).toBeDefined();
    expect(io.prompts.length).toBe(0);
  });

  test("the prompt is sent once the agent is idle, and only once", async () => {
    const io = new FakeIo();
    io.setQueue([todo(5)]);
    io.setFlag(flagAt(5, "doing", T0));
    io.files.set("agents/wi-5.json", { workItemId: 5, agentName: "wi-5", paneId: "p1", worktree: "/code/herdr-swarm-worktrees/wi-5", startedAt: T0, sawWorking: false, promptSent: false });
    io.agents.set("wi-5", "idle");
    io.setLoop({ lastJudgedFetchedAt: OLD });
    await tick(io, PROJECT);
    expect(io.prompts.length).toBe(1);
    expect(io.prompts[0]!.text).toContain("#5");
    expect(io.prompts[0]!.text).toContain("Do not push");
    expect((io.files.get("agents/wi-5.json") as { promptSent: boolean }).promptSent).toBe(true);
  });

  test("a working agent is never hanging, however long it runs", async () => {
    const io = new FakeIo();
    io.setQueue([todo(5, { state: "Doing" })]);
    io.setFlag(flagAt(5, "doing", T0 - 10 * 3600_000));
    io.files.set("agents/wi-5.json", { workItemId: 5, agentName: "wi-5", paneId: "p1", worktree: "/x", startedAt: T0 - 10 * 3600_000, sawWorking: true, promptSent: true });
    io.agents.set("wi-5", "working");
    io.setLoop({ lastJudgedFetchedAt: OLD });
    const r = await tick(io, PROJECT);
    expect(io.invoked).toEqual([]);
    expect(r.outcome).toBe("waiting: #5 doing");
  });

  test("a successful result moves the flag to finishing and runs the finish action", async () => {
    const io = new FakeIo();
    io.setQueue([todo(5, { state: "Doing" })]);
    io.setFlag(flagAt(5, "doing", T0));
    io.files.set("agents/wi-5.json", { workItemId: 5, agentName: "wi-5", paneId: "p1", worktree: "/x", startedAt: T0, sawWorking: true, promptSent: true });
    io.files.set("results/wi-5.json", { status: "success", summary: "ok", commit: "abc" });
    io.agents.set("wi-5", "idle");
    io.setLoop({ lastJudgedFetchedAt: OLD });
    await tick(io, PROJECT);
    expect(io.flag(5)?.status).toBe("finishing");
    expect(io.invoked.at(-1)).toBe("dev-finish-work-item");
  });

  test("a finish that succeeds closes the pane and marks the item Done", async () => {
    const io = new FakeIo();
    io.setQueue([todo(5, { state: "Done" })]);
    io.setFlag(flagAt(5, "finishing", T0));
    io.files.set("agents/wi-5.json", { workItemId: 5, agentName: "wi-5", paneId: "w2:p3", worktree: "/x", startedAt: T0, sawWorking: true, promptSent: true });
    io.setLoop({ lastJudgedFetchedAt: OLD, pending: { kind: "finish", logId: "L1", workItemId: 5, startedAt: T0 } });
    io.runs.set("L1", { status: "succeeded", exitCode: 0, stdout: '{"ok":true,"workItemId":5,"prUrl":"https://pr/1"}\n', stderr: "" });
    await tick(io, PROJECT);
    expect(io.closedPanes).toEqual(["w2:p3"]);
    expect(io.notices().find((n) => n.key === "done:5")?.text).toContain("https://pr/1");
  });

  test("a failed action notice carries its full stderr and stdout, not just the last line", async () => {
    const io = new FakeIo();
    io.setQueue([todo(3)]);
    io.setFlag(flagAt(3, "claiming", T0));
    io.setLoop({ lastJudgedFetchedAt: OLD, pending: { kind: "claim", logId: "L9", workItemId: 3, startedAt: T0 } });
    io.runs.set("L9", { status: "failed", exitCode: 1, stdout: '{"ok":false}', stderr: "ERROR: az could not read work item 3\nHINT: run az login" });
    await tick(io, PROJECT);
    const text = io.notices().find((n) => n.key === "claim:3")?.text ?? "";
    expect(text).toContain("az could not read work item 3");
    expect(text).toContain("HINT: run az login");
    expect(text).toContain('{"ok":false}');
  });

  test("a failed action with no output says so", async () => {
    const io = new FakeIo();
    io.setQueue([todo(3)]);
    io.setLoop({ lastJudgedFetchedAt: OLD, pending: { kind: "reset", logId: "L8", workItemId: 3, startedAt: T0 } });
    io.runs.set("L8", { status: "failed", exitCode: 1, stdout: "", stderr: "" });
    await tick(io, PROJECT);
    expect(io.notices().find((n) => n.key === "reset:3")?.text).toContain("the action printed nothing");
  });

  test("a failed finish keeps the flag finishing and reports the error", async () => {
    const io = new FakeIo();
    io.setQueue([todo(5, { state: "Doing" })]);
    io.setFlag(flagAt(5, "finishing", T0));
    io.setLoop({ lastJudgedFetchedAt: OLD, pending: { kind: "finish", logId: "L1", workItemId: 5, startedAt: T0 } });
    io.runs.set("L1", { status: "failed", exitCode: 1, stdout: "", stderr: "ERROR: git push failed" });
    await tick(io, PROJECT);
    expect(io.flag(5)?.status).toBe("finishing");
    expect(io.notices().find((n) => n.key === "finish:5")?.text).toContain("git push failed");
  });
});

describe("hanging work", () => {
  test("a claim that never finishes is reset after 5 minutes", async () => {
    const io = new FakeIo();
    io.setQueue([todo(5)]);
    io.setFlag(flagAt(5, "claiming", T0 - CLAIM_TIMEOUT_MS - 1000));
    io.setLoop({ lastJudgedFetchedAt: OLD });
    await tick(io, PROJECT);
    expect(io.invoked.at(-1)).toBe("dev-reset-work-item");
    expect((io.requests.get("reset") as { reason: string }).reason).toContain("5 minutes");
  });

  test("an agent that disappeared is reset, and its pane is closed", async () => {
    const io = new FakeIo();
    io.setQueue([todo(5, { state: "Doing" })]);
    io.setFlag(flagAt(5, "doing", T0 - 10 * 60_000));
    io.files.set("agents/wi-5.json", { workItemId: 5, agentName: "wi-5", paneId: "w2:p4", worktree: "/x", startedAt: T0 - 10 * 60_000, sawWorking: true, promptSent: true });
    io.setLoop({ lastJudgedFetchedAt: OLD });
    await tick(io, PROJECT);
    expect(io.invoked.at(-1)).toBe("dev-reset-work-item");
    expect(io.closedPanes).toEqual(["w2:p4"]);
  });

  test("an idle agent with no result after working is reset as stopped without a result", async () => {
    const io = new FakeIo();
    io.setQueue([todo(5, { state: "Doing" })]);
    io.setFlag(flagAt(5, "doing", T0));
    io.files.set("agents/wi-5.json", { workItemId: 5, agentName: "wi-5", paneId: "p1", worktree: "/x", startedAt: T0, sawWorking: true, promptSent: true });
    io.agents.set("wi-5", "idle");
    io.setLoop({ lastJudgedFetchedAt: OLD });
    await tick(io, PROJECT);
    expect((io.requests.get("reset") as { reason: string }).reason).toBe("the agent stopped without writing a result");
  });

  test("an agent that never started working gets the grace period before it counts as stopped", async () => {
    const io = new FakeIo();
    io.setQueue([todo(5, { state: "Doing" })]);
    io.setFlag(flagAt(5, "doing", T0));
    io.files.set("agents/wi-5.json", { workItemId: 5, agentName: "wi-5", paneId: "p1", worktree: "/x", startedAt: T0, sawWorking: false, promptSent: true });
    io.agents.set("wi-5", "idle");
    io.setLoop({ lastJudgedFetchedAt: OLD });
    io.clock = T0 + GRACE_MS - 1000;
    io.setQueue([todo(5, { state: "Doing" })], new Date(io.clock).toISOString());
    const early = await tick(io, PROJECT);
    expect(io.invoked).toEqual([]);
    expect(early.outcome).toBe("waiting: #5 doing");

    io.setLoop({ lastJudgedFetchedAt: OLD });
    io.clock = T0 + GRACE_MS + 60_000;
    io.setQueue([todo(5, { state: "Doing" })], new Date(io.clock).toISOString());
    await tick(io, PROJECT);
    expect((io.requests.get("reset") as { reason: string }).reason).toBe("the agent stopped before starting work");
  });

  test("a blocked agent is reported and never reset", async () => {
    const io = new FakeIo();
    io.setQueue([todo(5, { state: "Doing" })]);
    io.setFlag(flagAt(5, "doing", T0 - 20 * 60_000));
    io.files.set("agents/wi-5.json", { workItemId: 5, agentName: "wi-5", paneId: "p1", worktree: "/x", startedAt: T0, sawWorking: true, promptSent: true });
    io.agents.set("wi-5", "blocked");
    io.setLoop({ lastJudgedFetchedAt: OLD });
    await tick(io, PROJECT);
    expect(io.invoked).toEqual([]);
    expect(io.notices().some((n) => n.key === "blocked:5" && n.kind === "conflict")).toBe(true);
  });

  test("a failed result is reported and not reset", async () => {
    const io = new FakeIo();
    io.setQueue([todo(5, { state: "Doing" })]);
    io.setFlag(flagAt(5, "doing", T0));
    io.files.set("agents/wi-5.json", { workItemId: 5, agentName: "wi-5", paneId: "p1", worktree: "/x", startedAt: T0, sawWorking: true, promptSent: true });
    io.files.set("results/wi-5.json", { status: "failed", summary: "tests fail" });
    io.agents.set("wi-5", "done");
    io.setLoop({ lastJudgedFetchedAt: OLD });
    await tick(io, PROJECT);
    expect(io.invoked).toEqual([]);
    expect(io.notices().find((n) => n.key === "failed:5")?.text).toContain("tests fail");
  });

  test("a worktree outside the worktree folder is never trusted; the item is reset", async () => {
    const io = new FakeIo();
    io.setQueue([todo(5)]);
    io.setFlag(flagAt(5, "doing", T0, { worktree: "/home/somewhere/else" }));
    io.setLoop({ lastJudgedFetchedAt: OLD });
    await tick(io, PROJECT);
    expect(io.trusted).toEqual([]);
    expect((io.requests.get("reset") as { reason: string }).reason).toContain("not trusted");
  });
});

describe("mismatches", () => {
  test("a done flag is not re-checked against Azure, so no mismatch is raised for it", async () => {
    const io = new FakeIo();
    io.setQueue([todo(5, { state: "To Do" })]);
    io.setFlag(flagAt(5, "done", T0));
    io.setLoop({ lastJudgedFetchedAt: OLD });
    await tick(io, PROJECT);
    expect(io.notices().some((n) => n.key === "mismatch:5")).toBe(false);
  });

  test("a flag whose item was not read from Azure is reported", async () => {
    const io = new FakeIo();
    io.setQueue([]);
    io.setFlag(flagAt(5, "doing", T0));
    io.setLoop({ lastJudgedFetchedAt: OLD });
    await tick(io, PROJECT);
    expect(io.notices().find((x) => x.key === "mismatch:5")?.text).toContain("was not read from Azure");
  });

  test("an unflagged item past To Do is not read, so it is not reported", async () => {
    const io = new FakeIo();
    io.setQueue([]);
    io.setLoop({ lastJudgedFetchedAt: OLD });
    await tick(io, PROJECT);
    expect(io.notices().some((x) => x.key.startsWith("mismatch:"))).toBe(false);
  });

  test("newly raised notices are returned so the UI can toast them once", async () => {
    const io = new FakeIo();
    io.setQueue([], undefined, [todo(5, { state: "To Do" })]);
    io.setFlag(flagAt(5, "doing", T0));
    io.setLoop({ lastJudgedFetchedAt: OLD });
    const first = await tick(io, PROJECT);
    expect(first.newNotices.map((n) => n.key)).toContain("mismatch:5");
    io.setLoop({ lastJudgedFetchedAt: OLD });
    io.setQueue([], new Date(T0 + 1).toISOString(), [todo(5, { state: "To Do" })]);
    const second = await tick(io, PROJECT);
    expect(second.newNotices.map((n) => n.key)).not.toContain("mismatch:5");
  });
});

describe("helpers", () => {
  test("worktrees live beside the repository", () => {
    expect(worktreesRoot("/code/herdr-swarm")).toBe("/code/herdr-swarm-worktrees");
    expect(worktreesRoot("/herdr")).toBe("/herdr-worktrees");
  });

  test("the prompt carries the task, the rules and the result path, and marks a resumed attempt", () => {
    const item = todo(9, { title: "Add export", description: "CSV export." });
    const flag = flagAt(9, "doing", T0, { branch: "feature/wi-9-add-export", worktree: "/w/wi-9" });
    const text = buildPrompt(item, flag, "/state/results/wi-9.json", true);
    expect(text).toContain("#9");
    expect(text).toContain("CSV export.");
    expect(text).toContain("Do not push");
    expect(text).toContain("docs/");
    expect(text).toContain("/state/results/wi-9.json");
    expect(text).toContain("previous attempt");
  });
});
