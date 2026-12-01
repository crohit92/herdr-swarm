// Tests for the build tick, using an in-memory Io. No Herdr, Azure or filesystem. Each script run
// is answered by a handler the test sets; the handler can play the script's effect on the files.

import { describe, expect, test } from "bun:test";
import { tick, worktreesRoot, GRACE_MS, CLAIM_TIMEOUT_MS, buildPrompt } from "./tick";
import type { ActiveProject, AgentStatus, Flag, Io, LoopState, ScriptResult, StartResult, WorkItem, WorkItems } from "./types";

const PROJECT: ActiveProject = {
  repoRoot: "/code/herdr-swarm",
  azureOrg: "https://dev.azure.com/o",
  azureProject: "Automation",
  intervalSeconds: 60,
  baseBranch: "main",
  maxAttempts: 3,
  states: { notReady: "To Do", ready: "To Do", inProgress: "Doing", completed: "Done" },
  pickIntervalSeconds: 60,
  autoMerge: false,
  stateDir: "/state",
  startedAt: "2026-11-26T09:00:00Z",
};

const T0 = Date.parse("2026-11-26T10:00:00Z");
const OLD = "2000-01-01T00:00:00.000Z";

const ok = (stdout = '{"ok":true}'): ScriptResult => ({ exitCode: 0, stdout, stderr: "", timedOut: false });
const fail = (stderr: string): ScriptResult => ({ exitCode: 1, stdout: "", stderr, timedOut: false });

type Handler = (io: FakeIo) => ScriptResult | Promise<ScriptResult>;

class FakeIo implements Io {
  readonly stateDir = "/state";
  clock = T0;
  files = new Map<string, unknown>();
  invalid = new Set<string>();
  ran: string[] = [];
  handlers = new Map<string, Handler>();
  requests = new Map<string, unknown>();
  agents = new Map<string, AgentStatus>();
  panes: string[] = [];
  closedPanes: string[] = [];
  trusted: string[] = [];
  prompts: Array<{ agent: string; text: string }> = [];
  startResult: StartResult = { ok: true };
  promptError: string | undefined;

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
  async runScript(name: string): Promise<ScriptResult> {
    this.ran.push(name);
    const handler = this.handlers.get(name);
    return handler ? handler(this) : ok();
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

  // Test helpers.
  on(name: string, handler: Handler) {
    this.handlers.set(name, handler);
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

// A claim script that does what the real one does on success: Azure to Doing, the flag to doing.
const claimOk = (io: FakeIo) => {
  const id = (io.requests.get("claim") as { workItemId: number }).workItemId;
  io.setFlag(flagAt(id, "doing", io.clock, { worktree: `/code/herdr-swarm-worktrees/wi-${id}` }));
  return ok();
};

describe("loop control", () => {
  test("a stopped loop does nothing and says so", async () => {
    const io = new FakeIo();
    io.files.set("loop.json", { running: false });
    const r = await tick(io, PROJECT);
    expect(r.stop).toBe(true);
    expect(io.ran).toEqual([]);
  });

  test("a missing queue is fetched, then judged in the same tick", async () => {
    const io = new FakeIo();
    io.setLoop({});
    io.on("dev-fetch-work-items", (f) => {
      f.setQueue([todo(3)]);
      return ok();
    });
    io.on("dev-claim-work-item", claimOk);
    const r = await tick(io, PROJECT);
    expect(io.ran).toEqual(["dev-fetch-work-items", "dev-claim-work-item"]);
    expect(r.outcome).toBe("started the agent for #3");
  });

  test("a failed fetch is reported and nothing starts", async () => {
    const io = new FakeIo();
    io.setLoop({});
    io.on("dev-fetch-work-items", () => fail("ERROR: az could not reach the board"));
    const r = await tick(io, PROJECT);
    expect(r.outcome).toBe("fetch failed");
    expect(io.notices().find((n) => n.key === "fetch")?.text).toContain("az could not reach the board");
    expect(io.ran).toEqual(["dev-fetch-work-items"]);
  });

  test("a queue fetched within 60 seconds is judged without a fetch", async () => {
    const io = new FakeIo();
    io.setQueue([todo(3)], new Date(T0 - 20_000).toISOString());
    io.setLoop({ lastJudgedFetchedAt: OLD });
    io.on("dev-claim-work-item", claimOk);
    await tick(io, PROJECT);
    expect(io.ran).toEqual(["dev-claim-work-item"]);
  });

  test("a queue older than 60 seconds is refetched first", async () => {
    const io = new FakeIo();
    io.setQueue([todo(3)], new Date(T0 - 120_000).toISOString());
    io.setLoop({ lastJudgedFetchedAt: OLD });
    io.on("dev-fetch-work-items", (f) => {
      f.setQueue([todo(3)]);
      return ok();
    });
    io.on("dev-claim-work-item", claimOk);
    await tick(io, PROJECT);
    expect(io.ran[0]).toBe("dev-fetch-work-items");
  });
});

describe("picking and claiming", () => {
  test("claims the top ready item by priority, then by id", async () => {
    const io = new FakeIo();
    io.setQueue([todo(3, { priority: 2 }), todo(4, { priority: 1 }), todo(2)]);
    io.setLoop({ lastJudgedFetchedAt: OLD });
    io.on("dev-claim-work-item", claimOk);
    await tick(io, PROJECT);
    expect(io.requests.get("claim")).toEqual({ workItemId: 4 });
  });

  test("only one item is in progress at a time", async () => {
    const io = new FakeIo();
    io.setQueue([todo(1), todo(2)]);
    io.setLoop({ lastJudgedFetchedAt: OLD });
    io.setFlag(flagAt(9, "doing", T0));
    io.files.set("agents/wi-9.json", { workItemId: 9, agentName: "wi-9", paneId: "p", worktree: "/x", startedAt: T0, sawWorking: true, promptSent: true });
    io.agents.set("wi-9", "working");
    const r = await tick(io, PROJECT);
    expect(io.ran).toEqual([]);
    expect(r.outcome).toBe("waiting: #9 doing");
  });

  test("a top item that already has a flag is reported and nothing below it starts", async () => {
    const io = new FakeIo();
    io.setQueue([todo(1), todo(2)]);
    io.setLoop({ lastJudgedFetchedAt: OLD });
    io.setFlag(flagAt(1, "done", T0));
    const r = await tick(io, PROJECT);
    expect(io.ran).toEqual([]);
    expect(r.outcome).toBe("blocked: #1 already has a flag");
  });

  test("an item at the attempt limit is reported, not claimed", async () => {
    const io = new FakeIo();
    io.setQueue([todo(7)]);
    io.setLoop({ lastJudgedFetchedAt: OLD });
    for (let i = 0; i < 3; i++) io.files.set(`archive/wi-7-${i}.json`, { reason: "x" });
    const r = await tick(io, PROJECT);
    expect(io.ran).toEqual([]);
    expect(io.notices().some((n) => n.key === "cap:7" && n.kind === "conflict")).toBe(true);
    expect(r.outcome).toBe("blocked: #7 reached the attempt limit");
  });

  test("with no ready items the tick says so and does nothing", async () => {
    const io = new FakeIo();
    io.setQueue([todo(1, { state: "Done" })]);
    io.setFlag(flagAt(1, "done", T0));
    io.setLoop({ lastJudgedFetchedAt: OLD });
    const r = await tick(io, PROJECT);
    expect(io.ran).toEqual([]);
    expect(r.outcome).toBe("skipped: no To Do items");
  });

  test("a mismatch on a flagged item is reported and blocks a new start", async () => {
    const io = new FakeIo();
    io.setQueue([todo(2)], undefined, [todo(1, { state: "To Do" })]);
    io.setFlag(flagAt(1, "doing", T0));
    io.setLoop({ lastJudgedFetchedAt: OLD });
    await tick(io, PROJECT);
    expect(io.notices().some((n) => n.key === "mismatch:1" && n.kind === "mismatch")).toBe(true);
    expect(io.flag(2)).toBeUndefined();
    expect(io.ran).toEqual([]);
  });

  test("an unreadable flag blocks the queue and is reported", async () => {
    const io = new FakeIo();
    io.setQueue([todo(1)]);
    io.setLoop({ lastJudgedFetchedAt: OLD });
    io.invalid.add("flags/wi-5.json");
    const r = await tick(io, PROJECT);
    expect(io.ran).toEqual([]);
    expect(r.outcome).toBe("blocked: unreadable flag for #5");
  });

  test("the claim reads the item from the ready state only", async () => {
    const io = new FakeIo();
    io.setQueue([todo(3, { state: "Committed" })]);
    io.setLoop({ lastJudgedFetchedAt: OLD });
    io.on("dev-claim-work-item", claimOk);
    const r = await tick(io, { ...PROJECT, states: { ...PROJECT.states, ready: "Committed" } });
    expect(io.requests.get("claim")).toEqual({ workItemId: 3 });
    expect(r.outcome).toBe("started the agent for #3");
  });
});

describe("claim, agent start and completion", () => {
  test("a successful claim starts the agent in the same tick, trusting the worktree and recording it", async () => {
    const io = new FakeIo();
    io.setQueue([todo(5, { title: "Fix login", description: "Redirect after login." })]);
    io.setLoop({ lastJudgedFetchedAt: OLD });
    io.on("dev-claim-work-item", claimOk);
    const r = await tick(io, PROJECT);
    expect(r.outcome).toBe("started the agent for #5");
    expect(io.trusted).toEqual(["/code/herdr-swarm-worktrees/wi-5"]);
    expect(io.panes.length).toBe(1);
    expect((io.files.get("agents/wi-5.json") as { agentName: string }).agentName).toBe("wi-5");
  });

  test("a failed claim is reported with the script's output, and no agent starts", async () => {
    const io = new FakeIo();
    io.setQueue([todo(5)]);
    io.setLoop({ lastJudgedFetchedAt: OLD });
    io.on("dev-claim-work-item", () => fail("ERROR: work item 5 is Doing in Azure, not To Do"));
    const r = await tick(io, PROJECT);
    expect(r.outcome).toBe("claim of #5 failed");
    expect(io.notices().find((n) => n.key === "claim:5")?.text).toContain("not To Do");
    expect(io.panes).toEqual([]);
  });

  test("an agent that is not ready yet is still recorded, and its prompt waits until it is idle", async () => {
    const io = new FakeIo();
    io.setQueue([todo(5)]);
    io.setFlag(flagAt(5, "doing", T0));
    io.setLoop({ lastJudgedFetchedAt: OLD });
    io.startResult = { ok: false, notReady: true, message: "blocked during startup" };
    io.on("dev-claim-work-item", claimOk);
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
    expect(io.ran).toEqual([]);
    expect(r.outcome).toBe("waiting: #5 doing");
  });

  test("a successful result runs the finish script, which opens the PR and sets Done", async () => {
    const io = new FakeIo();
    io.setQueue([todo(5, { state: "Doing" })]);
    io.setFlag(flagAt(5, "doing", T0));
    io.files.set("agents/wi-5.json", { workItemId: 5, agentName: "wi-5", paneId: "w2:p3", worktree: "/x", startedAt: T0, sawWorking: true, promptSent: true });
    io.files.set("results/wi-5.json", { status: "success", summary: "ok", commit: "abc" });
    io.agents.set("wi-5", "idle");
    io.setLoop({ lastJudgedFetchedAt: OLD });
    io.on("dev-finish-work-item", (f) => {
      f.setFlag({ ...f.flag(5)!, status: "done", prUrl: "https://pr/5" });
      return ok('{"ok":true,"workItemId":5,"prUrl":"https://pr/5"}');
    });
    const r = await tick(io, PROJECT);
    expect(r.outcome).toBe("#5 done");
    expect(io.closedPanes).toEqual(["w2:p3"]);
    expect(io.notices().find((n) => n.key === "done:5")?.text).toContain("https://pr/5");
  });

  test("a failed finish keeps the flag finishing and reports the output", async () => {
    const io = new FakeIo();
    io.setQueue([todo(5, { state: "Doing" })]);
    io.setFlag(flagAt(5, "doing", T0));
    io.files.set("agents/wi-5.json", { workItemId: 5, agentName: "wi-5", paneId: "p1", worktree: "/x", startedAt: T0, sawWorking: true, promptSent: true });
    io.files.set("results/wi-5.json", { status: "success" });
    io.agents.set("wi-5", "idle");
    io.setLoop({ lastJudgedFetchedAt: OLD });
    io.on("dev-finish-work-item", () => fail("ERROR: git push failed"));
    await tick(io, PROJECT);
    expect(io.flag(5)?.status).toBe("finishing");
    expect(io.notices().find((n) => n.key === "finish:5")?.text).toContain("git push failed");
  });
});

describe("hanging work", () => {
  test("a claim left unfinished for more than 5 minutes is reset", async () => {
    const io = new FakeIo();
    io.setQueue([todo(5)]);
    io.setFlag(flagAt(5, "claiming", T0 - CLAIM_TIMEOUT_MS - 1000));
    io.setLoop({ lastJudgedFetchedAt: OLD });
    await tick(io, PROJECT);
    expect(io.ran.at(-1)).toBe("dev-reset-work-item");
    expect((io.requests.get("reset") as { reason: string }).reason).toContain("5 minutes");
  });

  test("an agent that disappeared is reset, and its pane is closed", async () => {
    const io = new FakeIo();
    io.setQueue([todo(5, { state: "Doing" })]);
    io.setFlag(flagAt(5, "doing", T0 - 10 * 60_000));
    io.files.set("agents/wi-5.json", { workItemId: 5, agentName: "wi-5", paneId: "w2:p4", worktree: "/x", startedAt: T0 - 10 * 60_000, sawWorking: true, promptSent: true });
    io.setLoop({ lastJudgedFetchedAt: OLD });
    await tick(io, PROJECT);
    expect(io.ran.at(-1)).toBe("dev-reset-work-item");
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
    expect(io.ran).toEqual([]);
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
    expect(io.ran).toEqual([]);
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
    expect(io.ran).toEqual([]);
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

  test("a reset that the script refuses is reported", async () => {
    const io = new FakeIo();
    io.setQueue([todo(5, { state: "Doing" })]);
    io.setFlag(flagAt(5, "claiming", T0 - CLAIM_TIMEOUT_MS - 1000));
    io.setLoop({ lastJudgedFetchedAt: OLD });
    io.on("dev-reset-work-item", () => fail("ERROR: refusing to reset a flag in finishing state"));
    const r = await tick(io, PROJECT);
    expect(r.outcome).toBe("reset of #5 failed");
    expect(io.notices().find((n) => n.key === "reset:5")?.text).toContain("refusing");
  });
});

describe("mismatches", () => {
  test("a done flag is not re-checked against Azure", async () => {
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

  test("a flag whose Azure state disagrees is reported", async () => {
    const io = new FakeIo();
    io.setQueue([], undefined, [todo(5, { state: "To Do" })]);
    io.setFlag(flagAt(5, "doing", T0));
    io.setLoop({ lastJudgedFetchedAt: OLD });
    await tick(io, PROJECT);
    expect(io.notices().find((x) => x.key === "mismatch:5")?.text).toContain('Azure says "To Do"');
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

describe("follow-up and helpers", () => {
  test("a starting agent asks for a check soon; an idle loop does not", async () => {
    const io = new FakeIo();
    io.setQueue([todo(3)]);
    io.setLoop({ lastJudgedFetchedAt: OLD });
    io.on("dev-claim-work-item", claimOk);
    const started = await tick(io, PROJECT);
    expect(started.followUp).toBe(true);

    const idle = new FakeIo();
    idle.setQueue([]);
    idle.setLoop({ lastJudgedFetchedAt: OLD });
    const none = await tick(idle, PROJECT);
    expect(none.followUp).toBe(false);
  });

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
    expect(text).toContain("/state/results/wi-9.json");
    expect(text).toContain("previous attempt");
  });
});

describe("build gate", () => {
  const doneWithPr = (id: number, prUrl: string) => flagAt(id, "done", T0, { prUrl });

  test("an item whose PR is open holds back the next claim, and the outcome names the PR", async () => {
    const io = new FakeIo();
    io.setQueue([todo(3)], undefined);
    io.files.set("work-items.json", { fetchedAt: new Date(T0).toISOString(), project: "A", items: [todo(3)], inProgress: [], prs: [{ workItemId: 1, prUrl: "u1", state: "OPEN" }] });
    io.setFlag(doneWithPr(1, "u1"));
    io.setLoop({ lastJudgedFetchedAt: OLD });
    const r = await tick(io, PROJECT);
    expect(io.ran).toEqual([]);
    expect(r.outcome).toBe("waiting for the PR of #1 (OPEN) to be merged");
  });

  test("once the snapshot says the PR is merged, the next item is claimed", async () => {
    const io = new FakeIo();
    io.files.set("work-items.json", { fetchedAt: new Date(T0).toISOString(), project: "A", items: [todo(3)], inProgress: [], prs: [{ workItemId: 1, prUrl: "u1", state: "MERGED" }] });
    io.setFlag(doneWithPr(1, "u1"));
    io.setLoop({ lastJudgedFetchedAt: OLD });
    io.on("dev-claim-work-item", claimOk);
    const r = await tick(io, PROJECT);
    expect(io.requests.get("claim")).toEqual({ workItemId: 3 });
    expect(r.outcome).toBe("started the agent for #3");
  });

  test("a PR the snapshot does not list triggers one queue refresh, then decides", async () => {
    const io = new FakeIo();
    io.files.set("work-items.json", { fetchedAt: new Date(T0).toISOString(), project: "A", items: [todo(3)], inProgress: [], prs: [] });
    io.setFlag(doneWithPr(1, "u1"));
    io.setLoop({ lastJudgedFetchedAt: OLD });
    io.on("dev-fetch-work-items", (f) => {
      f.files.set("work-items.json", { fetchedAt: new Date(f.clock).toISOString(), project: "A", items: [todo(3)], inProgress: [], prs: [{ workItemId: 1, prUrl: "u1", state: "MERGED" }] });
      return ok();
    });
    io.on("dev-claim-work-item", claimOk);
    await tick(io, PROJECT);
    expect(io.ran).toEqual(["dev-fetch-work-items", "dev-claim-work-item"]);
  });

  test("a closed PR holds back new work and raises a notice that says how to release it", async () => {
    const io = new FakeIo();
    io.files.set("work-items.json", { fetchedAt: new Date(T0).toISOString(), project: "A", items: [todo(3)], inProgress: [], prs: [{ workItemId: 1, prUrl: "u1", state: "CLOSED" }] });
    io.setFlag(doneWithPr(1, "u1"));
    io.setLoop({ lastJudgedFetchedAt: OLD });
    await tick(io, PROJECT);
    expect(io.ran).toEqual([]);
    const notice = io.notices().find((n) => n.key === "pr-gate:1");
    expect(notice?.kind).toBe("conflict");
    expect(notice?.text).toContain("closed without merging");
  });

  test("without any build PR the gate does not hold a claim", async () => {
    const io = new FakeIo();
    io.setQueue([todo(3)], new Date(T0).toISOString());
    io.setLoop({ lastJudgedFetchedAt: OLD });
    io.on("dev-claim-work-item", claimOk);
    await tick(io, PROJECT);
    expect(io.requests.get("claim")).toEqual({ workItemId: 3 });
  });
});
