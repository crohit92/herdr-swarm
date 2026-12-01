// The build loop around one tick: the timer, start and stop, and the status text.
// Takes plain functions (Prims) and a publish callback from the hook; it never sees $.
//
// Everything is scoped to one repo: the one the session runs in. Its state lives in its own
// folder (see projectStateDir), so two repos can run their loops at the same time.

import { parseEnv, readProjectSettings } from "./config";
import { baseStateDir, makeIo, projectStateDir } from "./io";
import { tickTimes } from "./status";
import { tick } from "./tick";
import type { ActiveProject, Io, LoopState, Notice, Prims, TickResult, WorkItems } from "./types";

// Shows a tick's result: the status line, the notices, and toasts for new ones.
export type Publish = (result: TickResult) => Promise<void>;

let cancelTimer: (() => void) | undefined;
let busy = false;
// The repo this session's commands act on, remembered after the first lookup.
let activeRepo: string | undefined;

// How soon to check again while an agent step is waiting on something.
const FOLLOW_UP_MS = 5_000;

export function stopTimer(): void {
  cancelTimer?.();
  cancelTimer = undefined;
}

export function armTimer(prims: Prims, seconds: number, publish: Publish): void {
  stopTimer();
  cancelTimer = prims.every(seconds * 1000, () => {
    void runOnce(prims, publish);
  });
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function gitRoot(prims: Prims): Promise<string> {
  const r = await prims.run(["git", "rev-parse", "--show-toplevel"], 30_000);
  if (r.exitCode !== 0) throw new Error("not inside a git repository. Run /dev-build start from the target project.");
  return r.stdout.trim();
}

// The repo this session acts on: the one it was started in, or the one it is running in now.
async function repoOf(prims: Prims): Promise<string> {
  if (activeRepo === undefined) activeRepo = await gitRoot(prims);
  return activeRepo;
}

// The project recorded for this session's repo, or undefined when it has not been started.
export async function loadProject(prims: Prims): Promise<ActiveProject | undefined> {
  const repo = await repoOf(prims);
  const io = makeIo(prims, await projectStateDir(prims, repo), repo);
  return io.readJson<ActiveProject>("active-project.json");
}

// The I/O for one project: its folder, and its repo as the scripts' working directory.
export function projectIo(prims: Prims, project: ActiveProject): Io {
  return makeIo(prims, project.stateDir, project.repoRoot);
}

export async function loadLoop(io: Io): Promise<LoopState> {
  return (await io.readJson<LoopState>("loop.json")) ?? { running: false };
}

// One iteration. A timer that fires during a running tick is skipped.
export async function runOnce(prims: Prims, publish: Publish): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    const project = await loadProject(prims);
    if (!project) {
      stopTimer();
      return;
    }
    const result = await tick(projectIo(prims, project), project);
    await publish({ ...result, nextInSeconds: result.stop ? undefined : project.intervalSeconds });
    if (result.stop) stopTimer();
    else if (result.followUp) prims.after(FOLLOW_UP_MS, () => void runOnce(prims, publish));
  } catch (err) {
    const text = `the tick failed: ${errorMessage(err)}`;
    const notice: Notice = { key: "tick-error", kind: "error", text };
    await publish({ outcome: text, stop: false, notices: [notice], newNotices: [notice], followUp: false });
  } finally {
    busy = false;
  }
}

// Copies state from the shared folder of the first version into this project's folder, when
// that old state belongs to this repo. Files are copied, never deleted, and only when missing.
async function migrateLegacyState(prims: Prims, base: string, dir: string, repo: string): Promise<void> {
  if (await prims.exists(`${dir}/active-project.json`)) return;
  if (!(await prims.exists(`${base}/active-project.json`))) return;
  const legacy = JSON.parse(await prims.read(`${base}/active-project.json`)) as { repoRoot?: string };
  if (legacy.repoRoot !== repo) return;

  const copy = async (from: string, to: string) => {
    if (await prims.exists(to)) return;
    await prims.write(to, await prims.read(from));
  };
  for (const name of ["active-project.json", "loop.json", "notices.json", "work-items.json", "pick.json", "pick-result.json", "opened-prs.json"]) {
    if (await prims.exists(`${base}/${name}`)) await copy(`${base}/${name}`, `${dir}/${name}`);
  }
  for (const folder of ["flags", "archive", "requests", "agents", "results"]) {
    if (!(await prims.exists(`${base}/${folder}`))) continue;
    for (const entry of await prims.list(`${base}/${folder}`)) {
      await copy(`${base}/${folder}/${entry.name}`, `${dir}/${folder}/${entry.name}`);
    }
  }
}

// Reads the target project's .env, checks it, and records the project in its own folder.
// Shared by /dev-build start and /dev-pick start, so both record the same project.
export async function recordProject(prims: Prims): Promise<{ project: ActiveProject; repo: string }> {
  const repo = await repoOf(prims);
  const envPath = `${repo}/.env`;
  if (!(await prims.exists(envPath))) {
    throw new Error(`no .env in ${repo}. Add AZURE_DEVOPS_ORG, AZURE_DEVOPS_PROJECT and HERDR_DEV_INTERVAL_SECONDS.`);
  }
  const env = parseEnv(await prims.read(envPath));
  const settings = readProjectSettings(env);
  if (!env.AZURE_DEVOPS_PROJECT) throw new Error("AZURE_DEVOPS_PROJECT is required");

  const dir = await projectStateDir(prims, repo);
  await migrateLegacyState(prims, await baseStateDir(prims), dir, repo);
  const project: ActiveProject = {
    repoRoot: repo,
    azureProject: env.AZURE_DEVOPS_PROJECT,
    intervalSeconds: settings.intervalSeconds,
    baseBranch: settings.baseBranch,
    maxAttempts: settings.maxAttempts,
    states: settings.states,
    azureOrg: settings.azureOrg,
    pickIntervalSeconds: settings.pickIntervalSeconds,
    autoMerge: settings.autoMerge,
    stateDir: dir,
    startedAt: new Date().toISOString(),
  };
  await makeIo(prims, dir, repo).writeJson("active-project.json", project);
  return { project, repo };
}

// /dev-build start. Refuses when a loop for this project checked recently, which means another
// session is running it, so two sessions cannot drive the same project.
export async function startLoop(prims: Prims, publish: Publish): Promise<string> {
  const { project, repo } = await recordProject(prims);
  const io = projectIo(prims, project);
  const loop = await loadLoop(io);
  if (loop.running && loop.lastTickAt) {
    const since = (Date.now() - Date.parse(loop.lastTickAt)) / 1000;
    if (since < 3 * project.intervalSeconds) {
      throw new Error(`the build loop for ${project.azureProject} is already running (last check ${Math.round(since)} s ago). Stop it in that session first, or wait ${3 * project.intervalSeconds} s.`);
    }
  }
  await io.writeJson("loop.json", { ...loop, running: true });

  armTimer(prims, project.intervalSeconds, publish);
  void runOnce(prims, publish);
  return `dev-build started: every ${project.intervalSeconds}s for ${project.azureProject} (${repo}).`;
}

export async function stopLoop(prims: Prims): Promise<string> {
  stopTimer();
  const project = await loadProject(prims);
  if (project) {
    const io = projectIo(prims, project);
    const loop = await loadLoop(io);
    await io.writeJson("loop.json", { ...loop, running: false });
  }
  return "dev-build stopped. Agents already running were not stopped; their panes stay open.";
}

export async function statusText(prims: Prims): Promise<string> {
  const project = await loadProject(prims);
  if (!project) return "dev-build has not been started in this repo. Run /dev-build start.";
  const io = projectIo(prims, project);
  const loop = await loadLoop(io);
  const items = await io.readJson<WorkItems>("work-items.json");
  const lines = [
    `running: ${loop.running ? "yes" : "no"}, every ${project.intervalSeconds}s for ${project.azureProject}`,
    `repo: ${project.repoRoot}`,
    `state: ${project.stateDir}`,
    ...tickTimes(loop.lastTickAt, project.intervalSeconds, Date.now()),
    `outcome: ${loop.lastOutcome ?? "none"}`,
  ];
  if (items) {
    lines.push(`queue (fetched ${items.fetchedAt}):`);
    for (const item of items.items.slice(0, 10)) lines.push(`  #${item.id} ${item.state} ${item.title}`);
  }
  return lines.join("\n");
}
