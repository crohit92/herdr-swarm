// Shared code for the herdr-dev actions and the mod.
//
// The mod and the actions share one state directory. Actions write the work
// item list and the flags; the mod reads them and decides what runs next.
// See docs/herdr-dev-design.html for the full design.

import { mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

export const PLUGIN_ID = "dev.automation";

// Fixed limits. One item at a time: parallel items branch from the same main, and their PRs
// conflict. The ready buffer is one for the same reason: a queued item goes stale.
export const MAX_ITEMS = 1;
export const READY_BUFFER = 1;

export type FlagStatus = "claiming" | "doing" | "finishing" | "done";

export type Flag = {
  workItemId: number;
  status: FlagStatus;
  attempt: number;
  branch?: string;
  worktree?: string;
  agentName?: string;
  prUrl?: string;
  startedAt: string;
  updatedAt: string;
};

export type WorkItem = {
  id: number;
  title: string;
  type: string;
  state: string;
  priority?: number;
  tags: string[];
  description: string;
};

// items: at most one To Do item, the next one to start.
// inProgress: the items that have a flag which is not done, read one by one by id.
export type WorkItems = {
  fetchedAt: string;
  project: string;
  items: WorkItem[];
  inProgress: WorkItem[];
  // The state of each PR the build loop opened, as of fetchedAt. The build loop waits for these.
  prs?: PrSnapshot[];
};

// The Azure state names for the four logical states. Each comes from the project's .env.
export type States = {
  notReady: string;
  ready: string;
  inProgress: string;
  completed: string;
};

export type ActiveProject = {
  repoRoot: string;
  azureOrg: string;
  azureProject: string;
  intervalSeconds: number;
  baseBranch: string;
  maxAttempts: number;
  states: States;
  pickIntervalSeconds: number;
  autoMerge: boolean;
  stateDir: string;
  startedAt: string;
};

export class DevError extends Error {}

// The state directory. Herdr sets HERDR_PLUGIN_STATE_DIR for actions. An explicit
// HERDR_DEV_STATE_DIR (from the target project's .env, read by the mod) wins.
export function stateDir(env: Record<string, string | undefined> = process.env): string {
  if (env.HERDR_DEV_STATE_DIR) return env.HERDR_DEV_STATE_DIR;
  if (env.HERDR_PLUGIN_STATE_DIR) return env.HERDR_PLUGIN_STATE_DIR;
  const xdg = env.XDG_STATE_HOME || join(homedir(), ".local/state");
  return join(xdg, "herdr/plugins", PLUGIN_ID);
}

export const paths = {
  activeProject: (dir: string) => join(dir, "active-project.json"),
  workItems: (dir: string) => join(dir, "work-items.json"),
  flag: (dir: string, id: number) => join(dir, "flags", `wi-${id}.json`),
  flagsDir: (dir: string) => join(dir, "flags"),
  archiveDir: (dir: string) => join(dir, "archive"),
  requestsDir: (dir: string) => join(dir, "requests"),
  request: (dir: string, action: string) => join(dir, "requests", `${action}.json`),
  result: (dir: string, id: number) => join(dir, "results", `wi-${id}.json`),
};

// Reads JSON. Returns undefined when the file is missing; throws DevError when it is unreadable.
export async function readJson<T>(path: string): Promise<T | undefined> {
  const file = Bun.file(path);
  if (!(await file.exists())) return undefined;
  try {
    return (await file.json()) as T;
  } catch {
    throw new DevError(`unreadable file: ${path}`);
  }
}

// Every PR the build loop has opened, for the pick gate. Recorded by the finish step, and
// also taken from any flag that has a PR, so PRs opened before this file existed count too.
export type OpenedPr = { workItemId: number; prUrl: string; openedAt?: string };

export async function readOpenedPrs(dir: string): Promise<OpenedPr[]> {
  const recorded = (await readJson<OpenedPr[]>(join(dir, "opened-prs.json"))) ?? [];
  const seen = new Set(recorded.map((p) => p.prUrl));
  for (const flag of await listFlags(dir)) {
    if (flag.prUrl && !seen.has(flag.prUrl)) {
      recorded.push({ workItemId: flag.workItemId, prUrl: flag.prUrl });
      seen.add(flag.prUrl);
    }
  }
  return recorded;
}

export async function recordOpenedPr(dir: string, pr: OpenedPr): Promise<void> {
  const recorded = await readOpenedPrs(dir);
  if (recorded.some((p) => p.prUrl === pr.prUrl)) return;
  recorded.push(pr);
  await writeJson(join(dir, "opened-prs.json"), recorded);
}

// The state of every PR the build loop opened, read through gh. "unknown" when gh cannot read one.
// A PR seen MERGED is kept in merged-prs.json and not asked again: a merge does not undo.
export type PrSnapshot = { workItemId: number; prUrl: string; state: string };

export async function prStates(dir: string): Promise<PrSnapshot[]> {
  const cached = new Set((await readJson<string[]>(join(dir, "merged-prs.json"))) ?? []);
  const snapshot: PrSnapshot[] = [];
  const newlyMerged: string[] = [];
  for (const pr of await readOpenedPrs(dir)) {
    if (cached.has(pr.prUrl)) {
      snapshot.push({ workItemId: pr.workItemId, prUrl: pr.prUrl, state: "MERGED" });
      continue;
    }
    const state = (await azure.prState(pr.prUrl)) ?? "unknown";
    if (state === "MERGED") newlyMerged.push(pr.prUrl);
    snapshot.push({ workItemId: pr.workItemId, prUrl: pr.prUrl, state });
  }
  if (newlyMerged.length > 0) await writeJson(join(dir, "merged-prs.json"), [...cached, ...newlyMerged]);
  return snapshot;
}

// Writes JSON through a temporary file, so a reader never sees half a file.
export async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2) + "\n");
  await rename(tmp, path);
}

export async function listJsonFiles(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return [];
  }
}

export async function removeFile(path: string): Promise<void> {
  await rm(path, { force: true });
}

// Reads the flag for a work item and fails loudly if the file is corrupt.
export async function readFlag(dir: string, id: number): Promise<Flag | undefined> {
  return readJson<Flag>(paths.flag(dir, id));
}

// How many flags were ended for an item. Each archived flag is one attempt.
export async function attemptsSoFar(dir: string, id: number): Promise<number> {
  const names = await listJsonFiles(paths.archiveDir(dir));
  return names.filter((n) => n.startsWith(`wi-${id}-`)).length;
}

// Moves a flag into archive/ with a reason. The reason is kept for the user to read.
export async function archiveFlag(dir: string, id: number, reason: string): Promise<void> {
  const flag = await readFlag(dir, id);
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  await writeJson(join(paths.archiveDir(dir), `wi-${id}-${ts}.json`), {
    reason,
    previousFlag: flag ?? null,
    archivedAt: new Date().toISOString(),
  });
  await removeFile(paths.flag(dir, id));
}

// Reads the request file an action was given, then deletes it.
export async function takeRequest<T>(dir: string, action: string): Promise<T> {
  const request = await readJson<T>(paths.request(dir, action));
  if (request === undefined) throw new DevError(`no request file for ${action}`);
  await removeFile(paths.request(dir, action));
  return request;
}

// .env parser: KEY=VALUE per line, comments and blank lines skipped, optional quotes removed.
export function parseEnv(text: string): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
    vars[key] = value;
  }
  return vars;
}

// Settings the mod needs from the target project's .env, with their rules.
export function readProjectSettings(env: Record<string, string>): Omit<ActiveProject, "repoRoot" | "azureProject" | "stateDir" | "startedAt"> & { pickIntervalSeconds: number } {
  const errors: string[] = [];
  const interval = Number(env.HERDR_DEV_INTERVAL_SECONDS);
  if (!env.HERDR_DEV_INTERVAL_SECONDS) errors.push("HERDR_DEV_INTERVAL_SECONDS is required");
  else if (!Number.isInteger(interval) || interval < 30) errors.push("HERDR_DEV_INTERVAL_SECONDS must be an integer of at least 30");

  const maxAttempts = env.HERDR_DEV_MAX_ATTEMPTS ? Number(env.HERDR_DEV_MAX_ATTEMPTS) : 3;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) errors.push("HERDR_DEV_MAX_ATTEMPTS must be a positive integer");

  if (!env.AZURE_DEVOPS_ORG) errors.push("AZURE_DEVOPS_ORG is required");
  if (!env.AZURE_DEVOPS_PROJECT) errors.push("AZURE_DEVOPS_PROJECT is required");

  // Each logical state needs the name of the Azure state it maps to. No defaults.
  const stateKeys: Array<[keyof States, string]> = [
    ["notReady", "HERDR_DEV_STATE_NOT_READY"],
    ["ready", "HERDR_DEV_STATE_READY"],
    ["inProgress", "HERDR_DEV_STATE_IN_PROGRESS"],
    ["completed", "HERDR_DEV_STATE_COMPLETED"],
  ];
  const states = {} as States;
  for (const [logical, key] of stateKeys) {
    if (!env[key]) errors.push(`${key} is required (the Azure state name for ${logical})`);
    else states[logical] = env[key];
  }

  const pickIntervalSeconds = env.HERDR_DEV_PICK_INTERVAL_SECONDS ? Number(env.HERDR_DEV_PICK_INTERVAL_SECONDS) : 60;
  if (!Number.isInteger(pickIntervalSeconds) || pickIntervalSeconds < 30) {
    errors.push("HERDR_DEV_PICK_INTERVAL_SECONDS must be an integer of at least 30");
  }

  // Whether the finish step merges the pull request it opened. Off unless set to true.
  const autoMergeRaw = (env.HERDR_DEV_AUTO_MERGE || "false").toLowerCase();
  if (autoMergeRaw !== "true" && autoMergeRaw !== "false") errors.push("HERDR_DEV_AUTO_MERGE must be true or false");
  const autoMerge = autoMergeRaw === "true";

  if (errors.length > 0) throw new DevError(errors.join("; "));
  return {
    azureOrg: env.AZURE_DEVOPS_ORG,
    intervalSeconds: interval,
    baseBranch: env.HERDR_DEV_BASE_BRANCH || "main",
    maxAttempts,
    states,
    pickIntervalSeconds,
    autoMerge,
  };
}

export async function loadActiveProject(dir: string): Promise<ActiveProject> {
  const project = await readJson<ActiveProject>(paths.activeProject(dir));
  if (!project) throw new DevError("no active project. Run /herdr-dev start first.");
  return project;
}

// Branch and worktree names for an item. The slug keeps branch names readable and safe.
export function slugify(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return slug || "work";
}

export function branchName(id: number, title: string): string {
  return `feature/wi-${id}-${slugify(title)}`;
}

export function worktreePath(repoRoot: string, id: number): string {
  return join(dirname(repoRoot), `${basename(repoRoot)}-worktrees`, `wi-${id}`);
}

// Azure WIQL for the mod's queue: my items in this project, in the three states.
// IDs of the items in the ready state, in start order: smallest priority number, then smallest id.
// Azure's query returns every match, so the caller keeps only the first few and reads those.
export function readyWiql(project: string, state: string): string {
  const literal = `'${project.replace(/'/g, "''")}'`;
  const stateLiteral = `'${state.replace(/'/g, "''")}'`;
  return (
    "SELECT [System.Id] FROM WorkItems " +
    `WHERE [System.AssignedTo] = @Me AND [System.TeamProject] = ${literal} AND [System.State] = ${stateLiteral} ` +
    "ORDER BY [Microsoft.VSTS.Common.Priority] ASC, [System.Id] ASC"
  );
}

export function htmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .trim();
}

// Runs a command with no shell and returns its output. Never throws on a non-zero exit.
// A command still running after timeoutMs is killed, so a stalled network call cannot
// hold a plugin action forever.
export async function run(argv: string[], cwd?: string, timeoutMs = 120_000) {
  const proc = Bun.spawn(argv, { cwd, stdout: "pipe", stderr: "pipe", timeout: timeoutMs });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const exitCode = await proc.exited;
  return {
    exitCode,
    stdout,
    stderr: proc.killed ? `${stderr}timed out after ${timeoutMs / 1000} seconds\n` : stderr,
  };
}

// Azure CLI helpers. Each one is a single call, so the caller decides what a failure means.
export const azure = {
  async state(id: number): Promise<string> {
    const r = await run(["az", "boards", "work-item", "show", "--id", String(id), "--query", 'fields."System.State"', "-o", "tsv"]);
    if (r.exitCode !== 0) throw new DevError(`az could not read work item ${id}: ${r.stderr.trim()}`);
    return r.stdout.trim();
  },
  async setState(id: number, state: string): Promise<void> {
    const r = await run(["az", "boards", "work-item", "update", "--id", String(id), "--state", state, "-o", "none"]);
    if (r.exitCode !== 0) throw new DevError(`az could not set work item ${id} to ${state}: ${r.stderr.trim()}`);
  },
  // The next ready items, up to count, read by id, in start order. Empty when none is waiting.
  async readyItems(project: string, state: string, count: number): Promise<WorkItem[]> {
    const r = await run(["az", "boards", "query", "--wiql", readyWiql(project, state), "--project", project, "-o", "json"]);
    if (r.exitCode !== 0) throw new DevError(`az boards query failed: ${r.stderr.trim()}`);
    const rows = JSON.parse(r.stdout || "[]") as Array<{ id: number }>;
    const items: WorkItem[] = [];
    for (const row of rows.slice(0, count)) items.push(await azure.show(row.id));
    return items;
  },
  // My items in the project, in one query, with the fields the pick decision needs.
  async myItems(project: string): Promise<Array<{ id: number; title: string; state: string; priority?: number }>> {
    const wiql =
      "SELECT [System.Id], [System.Title], [System.State], [Microsoft.VSTS.Common.Priority] FROM WorkItems " +
      `WHERE [System.AssignedTo] = @Me AND [System.TeamProject] = '${project.replace(/'/g, "''")}' ORDER BY [System.Id] ASC`;
    const r = await run(["az", "boards", "query", "--wiql", wiql, "--project", project, "-o", "json"]);
    if (r.exitCode !== 0) throw new DevError(`az boards query failed: ${r.stderr.trim()}`);
    const rows = JSON.parse(r.stdout || "[]") as Array<{ id: number; fields: Record<string, unknown> }>;
    return rows.map((row) => ({
      id: row.id,
      title: String(row.fields["System.Title"] ?? ""),
      state: String(row.fields["System.State"] ?? ""),
      priority: typeof row.fields["Microsoft.VSTS.Common.Priority"] === "number" ? (row.fields["Microsoft.VSTS.Common.Priority"] as number) : undefined,
    }));
  },
  // Every predecessor -> successor link in the project, in one call to the work item query API.
  // Azure returns the links as workItemRelations; a root row has no source and is skipped.
  async dependencyLinks(org: string, project: string, scratchFile: string): Promise<Array<{ pred: number; succ: number }>> {
    const body = {
      query:
        "SELECT [System.Id] FROM WorkItemLinks WHERE ([Source].[System.TeamProject] = '" +
        project.replace(/'/g, "''") +
        "') AND ([System.Links.LinkType] = 'System.LinkTypes.Dependency-Forward') MODE (MustContain)",
    };
    await writeJson(scratchFile, body);
    const r = await run([
      "az", "devops", "invoke", "--area", "wit", "--resource", "wiql", "--http-method", "POST",
      "--route-parameters", `project=${project}`, "--api-version", "7.1", "--in-file", scratchFile,
      "--org", org, "-o", "json",
    ]);
    await removeFile(scratchFile);
    if (r.exitCode !== 0) throw new DevError(`az devops invoke (dependency links) failed: ${r.stderr.trim()}`);
    const data = JSON.parse(r.stdout) as { workItemRelations?: Array<{ source?: { id: number } | null; target?: { id: number }; rel?: string }> };
    const links: Array<{ pred: number; succ: number }> = [];
    for (const rel of data.workItemRelations ?? []) {
      if (!rel.source || !rel.target || rel.rel !== "System.LinkTypes.Dependency-Forward") continue;
      links.push({ pred: rel.source.id, succ: rel.target.id });
    }
    return links;
  },
  // The state of the PR at a URL, through gh. Undefined when gh cannot read it.
  async prState(url: string): Promise<string | undefined> {
    const r = await run(["gh", "pr", "view", url, "--json", "state", "-q", ".state"]);
    return r.exitCode === 0 ? r.stdout.trim() || undefined : undefined;
  },
  // One work item by id, with the fields the loop uses.
  async show(id: number): Promise<WorkItem> {
    const r = await run(["az", "boards", "work-item", "show", "--id", String(id), "-o", "json"]);
    if (r.exitCode !== 0) throw new DevError(`az could not read work item ${id}: ${r.stderr.trim()}`);
    const row = JSON.parse(r.stdout) as { id: number; fields: Record<string, unknown> };
    return {
      id: row.id,
      title: String(row.fields["System.Title"] ?? ""),
      type: String(row.fields["System.WorkItemType"] ?? ""),
      state: String(row.fields["System.State"] ?? ""),
      priority: typeof row.fields["Microsoft.VSTS.Common.Priority"] === "number" ? (row.fields["Microsoft.VSTS.Common.Priority"] as number) : undefined,
      tags: String(row.fields["System.Tags"] ?? "").split(";").map((t) => t.trim()).filter(Boolean),
      description: htmlToText(String(row.fields["System.Description"] ?? "")),
    };
  },
};

// Writes a line of output for the mod to read from the plugin log.
export function report(obj: Record<string, unknown>): void {
  console.log(JSON.stringify(obj));
}

export function fail(message: string): never {
  console.error(`ERROR: ${message}`);
  process.exit(1);
}


// Brings the main checkout up to date with the base branch before a new item starts.
// Refuses when tracked files have changes, so nothing in the checkout is lost.
// Untracked files (such as a local .env) do not block it.
export async function syncBase(repoRoot: string, base: string): Promise<void> {
  const status = await run(["git", "status", "--porcelain", "--untracked-files=no"], repoRoot);
  if (status.exitCode !== 0) throw new DevError(`git status failed in ${repoRoot}: ${status.stderr.trim()}`);
  if (status.stdout.trim() !== "") {
    throw new DevError(`the checkout at ${repoRoot} has uncommitted changes; commit or discard them before the next item starts`);
  }
  const checkout = await run(["git", "checkout", base], repoRoot);
  if (checkout.exitCode !== 0) throw new DevError(`git checkout ${base} failed: ${checkout.stderr.trim()}`);
  const pull = await run(["git", "pull", "--ff-only", "origin", base], repoRoot);
  if (pull.exitCode !== 0) throw new DevError(`git pull --ff-only origin ${base} failed: ${(pull.stderr || pull.stdout).trim()}`);
}

// Every flag in the state directory.
export async function listFlags(dir: string): Promise<Flag[]> {
  const names = await listJsonFiles(paths.flagsDir(dir));
  const flags: Flag[] = [];
  for (const name of names) {
    const flag = await readJson<Flag>(join(paths.flagsDir(dir), name));
    if (flag) flags.push(flag);
  }
  return flags;
}

// Removes the worktrees and local branches of completed items. A worktree is removed only
// when git reports it clean; a branch is deleted only when merged into the checked-out base.
// Anything else is kept and reported. Returns one line per action, for the output.
export async function removeCompleted(repoRoot: string, flags: Flag[]): Promise<string[]> {
  const notes: string[] = [];
  for (const flag of flags.filter((f) => f.status === "done")) {
    if (flag.worktree && (await Bun.file(join(flag.worktree, ".git")).exists())) {
      const removed = await run(["git", "worktree", "remove", flag.worktree], repoRoot);
      notes.push(
        removed.exitCode === 0
          ? `removed worktree ${flag.worktree}`
          : `kept worktree ${flag.worktree}: ${(removed.stderr || removed.stdout).trim()}`,
      );
    }
    if (flag.branch) {
      const deleted = await run(["git", "branch", "-d", flag.branch], repoRoot);
      notes.push(
        deleted.exitCode === 0
          ? `deleted branch ${flag.branch}`
          : `kept branch ${flag.branch}: not merged or still in use`,
      );
    }
  }
  return notes;
}
