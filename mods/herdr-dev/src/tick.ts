// One iteration of the build loop. See docs/herdr-dev-design.html, sections 8 and 9.
//
// A tick refreshes the queue when it is stale, judges the queue and flags, and runs at most
// one step. Each step runs one of the scripts that ship with the mod and waits for it to
// finish, so a step's result is known in the same tick.

import { buildGate } from "./gate";
import { MAX_ITEMS } from "./limits";
import type {
  ActiveProject,
  AgentRecord,
  AgentResult,
  AgentStatus,
  Flag,
  Io,
  LoopState,
  Notice,
  TickResult,
  States,
  WorkItem,
  WorkItems,
} from "./types";

export const GRACE_MS = 2 * 60_000; // a new agent may take this long to start working
export const CLAIM_TIMEOUT_MS = 5 * 60_000; // a claim that has not finished is hanging
export const FINISH_RETRY_MS = 10 * 60_000; // a finish that has not finished is retried
export const QUEUE_MAX_AGE_MS = 60_000; // the queue is refetched only when older than this

export const ACTIONS = {
  fetch: "dev-fetch-work-items",
  claim: "dev-claim-work-item",
  finish: "dev-finish-work-item",
  reset: "dev-reset-work-item",
} as const;

type Ctx = {
  io: Io;
  project: ActiveProject;
  loop: LoopState;
  notices: Notice[];
  previous: Notice[];
  now: number;
  // Set when an agent step is waiting on something that should be checked soon.
  followUp: boolean;
};

// How many notices the pane keeps. Older info lines drop off first.
const MAX_NOTICES = 20;

// Where worktrees go: <repo-parent>/<repo>-worktrees. The only folder the mod trusts.
export function worktreesRoot(repoRoot: string): string {
  const slash = repoRoot.lastIndexOf("/");
  const parent = slash <= 0 ? "/" : repoRoot.slice(0, slash);
  const name = repoRoot.slice(slash + 1);
  return `${parent === "/" ? "" : parent}/${name}-worktrees`;
}

export function isUnder(path: string, root: string): boolean {
  return path.startsWith(root + "/");
}

// Prompt for the agent. The description is the task; the rules come after it.
export function buildPrompt(item: WorkItem, flag: Flag, resultPath: string, resumed: boolean): string {
  const lines = [
    `You are working on Azure Boards work item #${item.id} (${item.type}): ${item.title}.`,
    "",
    "Task description (the work to do, as written on the board):",
    "<<<TASK",
    item.description || "(no description)",
    "TASK>>>",
    "",
    `Work only inside this worktree: ${flag.worktree}`,
    `Branch: ${flag.branch}`,
    "",
    "Before coding, read the project's README and any docs/ folder in this worktree. The specification is there.",
    "Keep .env files and dependency folders (such as node_modules) out of git.",
    "Do this:",
    "1. Implement the work item in this worktree.",
    "2. Run the project's tests and fix any failures you caused.",
    `3. Commit your changes on this branch. Mention #${item.id} in the commit message.`,
    "4. Do not push and do not open a pull request. The mod does that.",
    `5. Last, write ${resultPath} as JSON: {"status": "success" or "failed", "summary": "...", "commit": "<commit id>"}.`,
    "   Write the file only after your commit is made.",
  ];
  if (resumed) {
    lines.push(
      "",
      "A previous attempt on this item ended without a result. Check the commits already in this worktree and continue from there.",
    );
  }
  return lines.join("\n");
}

// Runs one tick. `project` comes from active-project.json, read by the caller.
export async function tick(io: Io, project: ActiveProject): Promise<TickResult> {
  const loop: LoopState = (await io.readJson<LoopState>("loop.json")) ?? { running: false };
  const previous = (await io.readJson<Notice[]>("notices.json")) ?? [];
  const now = io.now();
  loop.lastTickAt = new Date(now).toISOString();

  if (!loop.running) {
    return { outcome: "stopped", stop: true, notices: previous, newNotices: [], followUp: false };
  }

  const ctx: Ctx = { io, project, loop, notices: previous, previous, now, followUp: false };

  // Refresh the queue when it is missing or older than QUEUE_MAX_AGE_MS, then judge it now.
  let items = await io.readJson<WorkItems>("work-items.json");
  const age = items ? now - Date.parse(items.fetchedAt) : Number.POSITIVE_INFINITY;
  if (!items || !(age <= QUEUE_MAX_AGE_MS)) {
    const fresh = await refreshQueue(ctx);
    if (!fresh.ok) return save(ctx, fresh.outcome);
    items = fresh.items;
  }

  return judge(ctx, items);
}

// Runs the fetch script and reads the queue it wrote. Reports a failure as a notice.
async function refreshQueue(ctx: Ctx): Promise<{ ok: true; items: WorkItems } | { ok: false; outcome: string }> {
  const fetched = await ctx.io.runScript(ACTIONS.fetch);
  if (fetched.exitCode !== 0) {
    ctx.notices = withNotice(ctx.notices, { key: "fetch", kind: "error", text: `could not refresh the queue: ${runOutput(fetched)}` });
    return { ok: false, outcome: "fetch failed" };
  }
  ctx.notices = withoutKey(ctx.notices, "fetch");
  const items = await ctx.io.readJson<WorkItems>("work-items.json");
  if (!items) return { ok: false, outcome: "no queue yet" };
  return { ok: true, items };
}

// The full output of a failed action run, on one line for the notice. Stderr comes
// first, since the actions print their errors there; stdout follows. Capped so a long
// log cannot fill the pane.
const OUTPUT_CAP = 800;

export function runOutput(run: { stdout: string; stderr: string }): string {
  const text = [run.stderr.trim(), run.stdout.trim()]
    .filter((part) => part !== "")
    .join(" | ")
    .replace(/\s*\n\s*/g, " | ");
  if (text === "") return "the action printed nothing";
  return text.length > OUTPUT_CAP ? `${text.slice(0, OUTPUT_CAP)}...` : text;
}

// The outcome of a finish run: closes the agent's pane and reports the pull request.
async function afterFinish(ctx: Ctx, id: number, finished: { exitCode: number | null; stdout: string; stderr: string }): Promise<string> {
  if (finished.exitCode === 0) {
    const record = await ctx.io.readJson<AgentRecord>(`agents/wi-${id}.json`);
    if (record && record.closedAt === undefined) {
      await ctx.io.closePane(record.paneId);
      await ctx.io.writeJson(`agents/wi-${id}.json`, { ...record, closedAt: ctx.now });
    }
    const reported = lastJson(finished.stdout);
    const prUrl = typeof reported?.prUrl === "string" ? reported.prUrl : "";
    ctx.notices = withoutKey(ctx.notices, `finish:${id}`);
    ctx.notices = withNotice(ctx.notices, { key: `done:${id}`, kind: "info", text: `#${id} is Done${prUrl ? `: ${prUrl}` : ""}` });
    if (typeof reported?.mergeError === "string") {
      ctx.notices = withNotice(ctx.notices, { key: `merge:${id}`, kind: "error", text: `#${id}: the pull request is open but was not merged: ${reported.mergeError}` });
    } else {
      ctx.notices = withoutKey(ctx.notices, `merge:${id}`);
    }
    return `#${id} done`;
  }
  ctx.notices = withNotice(ctx.notices, { key: `finish:${id}`, kind: "error", text: `could not finish #${id}: ${runOutput(finished)}` });
  return `finish of #${id} failed`;
}

// Judges the flags and the queue, then starts at most one step. refreshed is set when the queue
// was just fetched for this tick, so the judge does not fetch twice.
async function judge(ctx: Ctx, items: WorkItems, refreshed = false): Promise<TickResult> {
  const { io, loop } = ctx;
  loop.lastJudgedFetchedAt = items.fetchedAt;
  // Conflicts and mismatches are recomputed on every judge; errors and info stay until replaced.
  ctx.notices = ctx.notices.filter((n) => n.kind === "error" || n.kind === "info");

  const flags = new Map<number, Flag>();
  for (const id of await io.listFlagIds()) {
    let flag: Flag | undefined;
    try {
      flag = await io.readJson<Flag>(`flags/wi-${id}.json`);
    } catch {
      ctx.notices = withNotice(ctx.notices, {
        key: `unreadable:${id}`,
        kind: "conflict",
        text: `the flag for #${id} is not valid JSON. Fix or remove flags/wi-${id}.json.`,
      });
      return save(ctx, `blocked: unreadable flag for #${id}`);
    }
    if (flag) flags.set(id, flag);
  }

  // Mismatches: report only. Only flagged items that are not done are read from Azure,
  // so a done flag is not re-checked, and an unflagged item past To Do is not seen.
  const byId = new Map([...items.items, ...(items.inProgress ?? [])].map((i) => [i.id, i]));
  for (const flag of flags.values()) {
    if (flag.status === "done") continue;
    const item = byId.get(flag.workItemId);
    if (!item) {
      mismatch(ctx, flag.workItemId, `the flag is ${flag.status} but #${flag.workItemId} was not read from Azure`);
      continue;
    }
    const expected = expectedStates(flag.status, ctx.project.states);
    if (!expected.includes(item.state)) {
      mismatch(ctx, flag.workItemId, `the flag is ${flag.status} but Azure says "${item.state}" (expected ${expected.join(" or ")})`);
    }
  }

  // Unfinished flags block new work. Each tick runs at most one step.
  const inProgress = [...flags.values()].filter((f) => f.status !== "done").sort((a, b) => a.workItemId - b.workItemId);
  for (const flag of inProgress) {
    const step = await handleInProgress(ctx, flag, byId);
    if (step) return save(ctx, step);
  }

  // The hard limit: no more items start while the unfinished ones fill the limit.
  if (inProgress.length >= MAX_ITEMS) {
    return save(ctx, `waiting: ${inProgress.map((f) => `#${f.workItemId} ${f.status}`).join(", ")}`);
  }

  // Pick the next ready item. Smaller priority number wins, then smaller id.
  const ready = items.items.filter((i) => i.state === ctx.project.states.ready).sort(byPriority);
  if (ready.length === 0) return save(ctx, `skipped: no ${ctx.project.states.ready} items`);

  // The first ready item decides: if it already has a flag, nothing below it starts.
  const top = ready[0]!;
  if (flags.has(top.id)) {
    const flag = flags.get(top.id)!;
    ctx.notices = withNotice(ctx.notices, {
      key: `top-flagged:${top.id}`,
      kind: "conflict",
      text: `#${top.id} is first in the queue but already has a flag (${flag.status}). Nothing else starts until you decide.`,
    });
    return save(ctx, `blocked: #${top.id} already has a flag`);
  }

  // The build gate: a new item starts only when every PR the loop opened is merged.
  const gate = buildGate(items.prs, [...flags.values()]);
  if (gate.unknown.length > 0) {
    if (refreshed) return save(ctx, `waiting: the PR for #${gate.unknown[0]!.workItemId} is not in the queue`);
    const fresh = await refreshQueue(ctx);
    if (!fresh.ok) return save(ctx, fresh.outcome);
    return judge(ctx, fresh.items, true);
  }
  if (gate.waiting.length > 0) {
    for (const pr of gate.waiting) {
      if (pr.state !== "CLOSED" && pr.state !== "unknown") continue;
      ctx.notices = withNotice(ctx.notices, {
        key: `pr-gate:${pr.workItemId}`,
        kind: "conflict",
        text: `the PR for #${pr.workItemId} (${pr.prUrl}) is ${pr.state === "CLOSED" ? "closed without merging" : "unreadable"}. No new item starts until it is merged, or its entry is removed from opened-prs.json in the state folder.`,
      });
    }
    const list = gate.waiting.map((p) => `#${p.workItemId} (${p.state})`).join(", ");
    return save(ctx, `waiting for the PR of ${list} to be merged`);
  }

  const attempts = await io.countArchives(top.id);
  if (attempts >= ctx.project.maxAttempts) {
    ctx.notices = withNotice(ctx.notices, {
      key: `cap:${top.id}`,
      kind: "conflict",
      text: `#${top.id} has been ended ${attempts} times, the limit is ${ctx.project.maxAttempts}. It is not started again; check the archive in the state directory.`,
    });
    return save(ctx, `blocked: #${top.id} reached the attempt limit`);
  }

  const started = new Date(ctx.now).toISOString();
  await io.writeJson(`flags/wi-${top.id}.json`, {
    workItemId: top.id,
    status: "claiming",
    attempt: attempts + 1,
    startedAt: started,
    updatedAt: started,
  } satisfies Flag);
  await io.writeRequest("claim", { workItemId: top.id });
  const claimed = await io.runScript(ACTIONS.claim);
  if (claimed.exitCode !== 0) {
    ctx.notices = withNotice(ctx.notices, { key: `claim:${top.id}`, kind: "error", text: `could not claim #${top.id}: ${runOutput(claimed)}` });
    return save(ctx, `claim of #${top.id} failed`);
  }
  ctx.notices = withoutKey(ctx.notices, `claim:${top.id}`);
  const flag = await io.readJson<Flag>(`flags/wi-${top.id}.json`);
  if (!flag || flag.status !== "doing") return save(ctx, `claim of #${top.id} left no doing flag`);
  const agentOutcome = await startAgent(ctx, flag, top);
  return save(ctx, agentOutcome ?? `claimed #${top.id}`);
}

// Returns the outcome when this flag caused a step, or undefined when it only waits.
async function handleInProgress(ctx: Ctx, flag: Flag, byId: Map<number, WorkItem>): Promise<string | undefined> {
  const id = flag.workItemId;
  const age = ctx.now - Date.parse(flag.updatedAt);

  if (flag.status === "claiming") {
    if (age > CLAIM_TIMEOUT_MS) return reset(ctx, flag, "the claim did not finish within 5 minutes");
    return undefined;
  }

  if (flag.status === "finishing") {
    if (age > FINISH_RETRY_MS) {
      return startFinish(ctx, flag);
    }
    return undefined;
  }

  // doing
  const item = byId.get(id);
  return handleDoing(ctx, flag, item);
}

async function handleDoing(ctx: Ctx, flag: Flag, item: WorkItem | undefined): Promise<string | undefined> {
  const { io } = ctx;
  const id = flag.workItemId;
  const recordRead = await io.readJson<AgentRecord>(`agents/wi-${id}.json`);
  const record = recordRead && recordRead.closedAt === undefined ? recordRead : undefined;

  if (!record) return startAgent(ctx, flag, item);
  // Until the prompt is in, the agent is starting: check again soon.
  if (!record.promptSent) ctx.followUp = true;

  const status: AgentStatus | undefined = await io.agentStatus(record.agentName);
  const result = await io.readJson<AgentResult>(`results/wi-${id}.json`);
  const sinceStart = ctx.now - record.startedAt;

  if (status === "working") {
    if (!record.sawWorking) await io.writeJson(`agents/wi-${id}.json`, { ...record, sawWorking: true });
    return undefined;
  }

  if (status === "blocked") {
    ctx.notices = withNotice(ctx.notices, {
      key: `blocked:${id}`,
      kind: "conflict",
      text: `#${id}: the agent is waiting for input in its pane. Answer it there.`,
    });
    return undefined;
  }

  if (status === "idle" || status === "done") {
    if (result) {
      if (result.status === "success") {
        return startFinish(ctx, flag);
      }
      ctx.notices = withNotice(ctx.notices, {
        key: `failed:${id}`,
        kind: "conflict",
        text: `#${id}: the agent reported failure${result.summary ? `: ${result.summary}` : ""}. Decide: fix it by hand, or reset the item.`,
      });
      return undefined;
    }
    if (!record.promptSent && status === "idle") {
      const error = await io.sendPrompt(record.agentName, buildPrompt(item ?? emptyItem(id), flag, `${io.stateDir}/results/wi-${id}.json`, flag.attempt > 1));
      if (error) {
        ctx.notices = withNotice(ctx.notices, { key: `prompt:${id}`, kind: "error", text: `#${id}: could not send the prompt: ${error}` });
        return undefined;
      }
      await io.writeJson(`agents/wi-${id}.json`, { ...record, promptSent: true });
      return `sent the prompt to the agent for #${id}`;
    }
    if (!record.sawWorking && sinceStart <= GRACE_MS) return undefined;
    return reset(ctx, flag, record.sawWorking ? "the agent stopped without writing a result" : "the agent stopped before starting work");
  }

  // The agent is not known to Herdr (undefined or unknown).
  if (record.sawWorking || sinceStart > GRACE_MS) return reset(ctx, flag, "the agent is no longer running");
  return undefined;
}

// Starts the agent for a freshly claimed item: trust the worktree, open a pane, start Claude.
async function startAgent(ctx: Ctx, flag: Flag, item: WorkItem | undefined): Promise<string | undefined> {
  const { io, project } = ctx;
  const id = flag.workItemId;
  const root = worktreesRoot(project.repoRoot);

  if (!flag.worktree || !isUnder(flag.worktree, root)) {
    return reset(ctx, flag, "the worktree is not under the worktree folder, so it is not trusted");
  }
  if (!item) return reset(ctx, flag, "the item is not in the queue");

  const name = `wi-${id}`;
  if ((await io.agentStatus(name)) !== undefined) {
    ctx.notices = withNotice(ctx.notices, {
      key: `name-in-use:${id}`,
      kind: "conflict",
      text: `#${id}: an agent named ${name} is already running. Close it, then reset the item.`,
    });
    return undefined;
  }

  try {
    await io.trustFolder(flag.worktree, root);
  } catch (err) {
    return reset(ctx, flag, `could not trust the worktree: ${message(err)}`);
  }

  let paneId: string;
  try {
    paneId = await io.startPane(flag.worktree);
  } catch (err) {
    return reset(ctx, flag, `could not open a pane: ${message(err)}`);
  }

  const started = await io.startAgent(name, paneId);
  if (!started.ok && !started.notReady) {
    await io.closePane(paneId);
    return reset(ctx, flag, `the agent could not start: ${started.message}`);
  }

  await io.writeJson(`agents/wi-${id}.json`, {
    workItemId: id,
    agentName: name,
    paneId,
    worktree: flag.worktree,
    startedAt: ctx.now,
    sawWorking: false,
    promptSent: false,
  } satisfies AgentRecord);
  await io.writeJson(`flags/wi-${id}.json`, { ...flag, agentName: name, updatedAt: new Date(ctx.now).toISOString() });
  ctx.followUp = true;
  return `started the agent for #${id}`;
}

// Moves the flag to finishing, runs the finish script, and waits for its result.
async function startFinish(ctx: Ctx, flag: Flag): Promise<string> {
  const id = flag.workItemId;
  const updated: Flag = { ...flag, status: "finishing", updatedAt: new Date(ctx.now).toISOString() };
  await ctx.io.writeJson(`flags/wi-${id}.json`, updated);
  await ctx.io.writeRequest("finish", { workItemId: id });
  return afterFinish(ctx, id, await ctx.io.runScript(ACTIONS.finish));
}

// Ends a flag: closes the agent's pane, then has the reset action archive the flag and set To Do.
async function reset(ctx: Ctx, flag: Flag, reason: string): Promise<string> {
  const { io } = ctx;
  const id = flag.workItemId;
  const record = await io.readJson<AgentRecord>(`agents/wi-${id}.json`);
  if (record && record.closedAt === undefined) {
    await io.closePane(record.paneId);
    await io.writeJson(`agents/wi-${id}.json`, { ...record, closedAt: ctx.now });
  }
  await io.writeRequest("reset", { workItemId: id, reason });
  const reset = await io.runScript(ACTIONS.reset);
  if (reset.exitCode !== 0) {
    ctx.notices = withNotice(ctx.notices, { key: `reset:${id}`, kind: "error", text: `could not reset #${id}: ${runOutput(reset)}` });
    return `reset of #${id} failed`;
  }
  ctx.notices = withNotice(ctx.notices, { key: `reset-reason:${id}`, kind: "info", text: `#${id} was reset: ${reason}` });
  return `resetting #${id}: ${reason}`;
}

// The Azure states a flag's item may be in, for each flag status.
function expectedStates(status: Flag["status"], states: States): string[] {
  switch (status) {
    case "claiming":
      return [states.ready, states.inProgress];
    case "doing":
      return [states.inProgress];
    case "finishing":
      return [states.inProgress, states.completed];
    case "done":
      return [states.completed];
  }
}

function mismatch(ctx: Ctx, id: number, text: string): void {
  ctx.notices = withNotice(ctx.notices, { key: `mismatch:${id}`, kind: "mismatch", text: `#${id}: ${text}` });
}

function byPriority(a: WorkItem, b: WorkItem): number {
  const pa = a.priority ?? Number.POSITIVE_INFINITY;
  const pb = b.priority ?? Number.POSITIVE_INFINITY;
  if (pa !== pb) return pa - pb;
  return a.id - b.id;
}

function emptyItem(id: number): WorkItem {
  return { id, title: `work item ${id}`, type: "Task", state: "", tags: [], description: "" };
}

function withNotice(list: Notice[], notice: Notice): Notice[] {
  return [...list.filter((n) => n.key !== notice.key), notice];
}

function withoutKey(list: Notice[], key: string): Notice[] {
  return list.filter((n) => n.key !== key);
}

function lastJson(text: string): Record<string, unknown> | undefined {
  const lines = text.trim().split("\n").filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const value = JSON.parse(lines[i]!);
      if (value && typeof value === "object") return value as Record<string, unknown>;
    } catch {
      // not JSON; keep looking
    }
  }
  return undefined;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function save(ctx: Ctx, outcome: string): Promise<TickResult> {
  ctx.loop.lastOutcome = outcome;
  const current = ctx.notices.slice(-MAX_NOTICES);
  await ctx.io.writeJson("loop.json", ctx.loop);
  await ctx.io.writeJson("notices.json", current);
  const seen = new Set(ctx.previous.map((n) => n.key));
  return {
    outcome,
    stop: !ctx.loop.running,
    notices: current,
    newNotices: current.filter((n) => !seen.has(n.key)),
    followUp: ctx.followUp,
  };
}
