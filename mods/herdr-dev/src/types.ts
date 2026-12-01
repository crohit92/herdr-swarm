// Data shapes shared by the mod's logic and its I/O.
// They match the files the herdr-dev actions write in the state directory.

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

// items: at most one To Do item, the next to start. inProgress: flagged items that are not done.
// The state of one PR the build loop opened, as of the snapshot. state is OPEN, MERGED, CLOSED or unknown.
export type PrSnapshot = { workItemId: number; prUrl: string; state: string };

export type WorkItems = {
  fetchedAt: string;
  project: string;
  items: WorkItem[];
  inProgress: WorkItem[];
  // Written by the fetch script. Absent in a queue written before the build gate existed.
  prs?: PrSnapshot[];
};

// The Azure state names for the four logical states, from the project's .env.
export type States = {
  notReady: string;
  ready: string;
  inProgress: string;
  completed: string;
};

export type ActiveProject = {
  repoRoot: string;
  azureProject: string;
  intervalSeconds: number;
  baseBranch: string;
  maxAttempts: number;
  states: States;
  azureOrg: string;
  pickIntervalSeconds: number;
  autoMerge: boolean;
  stateDir: string;
  startedAt: string;
};

export type LoopState = {
  running: boolean;
  lastJudgedFetchedAt?: string;
  lastTickAt?: string;
  lastOutcome?: string;
};

// The mod's record of the agent for one item. closedAt is set when its pane is closed.
export type AgentRecord = {
  workItemId: number;
  agentName: string;
  paneId: string;
  worktree: string;
  startedAt: number;
  sawWorking: boolean;
  promptSent: boolean;
  closedAt?: number;
};

// What the agent writes to results/wi-<id>.json when it finishes.
export type AgentResult = {
  status: "success" | "failed";
  summary?: string;
  commit?: string;
};

export type AgentStatus = "idle" | "working" | "blocked" | "done" | "unknown";

export type NoticeKind = "conflict" | "mismatch" | "error" | "info";

// A line for the user. Each has a stable key so the pane updates in place and a toast fires once.
export type Notice = {
  key: string;
  kind: NoticeKind;
  text: string;
};

// The outcome of one script run. exitCode is null when the run was stopped by the watchdog.
export type ScriptResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
};

export type StartResult = { ok: true } | { ok: false; notReady: boolean; message: string };

export type TickResult = {
  outcome: string;
  stop: boolean;
  notices: Notice[];
  newNotices: Notice[];
  // True when the loop is waiting on a run or an agent step that needs a check soon,
  // so the timer checks again shortly instead of waiting for the full interval.
  followUp: boolean;
  // Seconds until the next tick, when there is one. Shown in the pane.
  nextInSeconds?: number;
};

// Everything the tick logic needs from the outside world. The real implementation
// calls Herdr, the filesystem and ~/.claude.json; tests supply a fake.
export interface Io {
  readonly stateDir: string;
  now(): number;
  // Paths are relative to the state directory. Returns undefined when the file is missing;
  // throws when the file exists but is not valid JSON.
  readJson<T>(relPath: string): Promise<T | undefined>;
  writeJson(relPath: string, value: unknown): Promise<void>;
  listFlagIds(): Promise<number[]>;
  countArchives(workItemId: number): Promise<number>;
  writeRequest(action: string, value: unknown): Promise<void>;
  // Runs one of the scripts that ship with the mod, in the project's folder, and waits for it.
  runScript(name: string): Promise<ScriptResult>;
  agentStatus(agentName: string): Promise<AgentStatus | undefined>;
  sendPrompt(agentName: string, text: string): Promise<string | undefined>;
  startPane(worktree: string): Promise<string>;
  closePane(paneId: string): Promise<void>;
  startAgent(agentName: string, paneId: string): Promise<StartResult>;
  // Marks a worktree as trusted in Claude's settings. Throws when the path is not allowed.
  trustFolder(worktree: string, allowedRoot: string): Promise<void>;
}

// Plain functions for the engine calls the mod makes. Each hook builds these from its
// own $ (the engine rule does not allow passing $ or its nouns to helpers), and the
// shared code receives only these functions.
export type Prims = {
  exists(path: string): Promise<boolean>;
  read(path: string): Promise<string>;
  write(path: string, text: string): Promise<void>;
  list(path: string): Promise<Array<{ name: string }>>;
  // One thunk per variable, so each $.env.get call names its variable literally.
  env: {
    devStateDir(): Promise<string | undefined>;
    xdgStateHome(): Promise<string | undefined>;
    home(): Promise<string | undefined>;
    panePane(): Promise<string | undefined>;
  };
  run(argv: string[], timeoutMs: number): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  // Runs a command to the end, however long it takes. The watchdog stops it after timeoutMs.
  spawn(argv: string[], opts: { cwd: string; env: Record<string, string>; timeoutMs: number }): Promise<ScriptResult>;
  // The folder the mod is installed in, which holds scripts/.
  pluginRoot(): string;
  every(ms: number, fn: () => void): () => void;
  after(ms: number, fn: () => void): () => void;
};
