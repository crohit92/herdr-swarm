// /dev-pick: on its own interval, runs the pick script and reports its decision. Independent of
// /dev-build: its own timer, its own state file (pick.json), its own notices (pick-notices.json),
// all in the project's folder.
//
// The script writes pick-result.json. The pick check runs the script and reads its result in
// the same tick, so there is no waiting between the two.

import { READY_BUFFER } from "./limits";
import { errorMessage, loadProject, projectIo, recordProject } from "./loop";
import { tickTimes } from "./status";
import type { Io, Notice, Prims } from "./types";

export const PICK_SCRIPT = "dev-pick-work";
export const PICK_RESULT_FILE = "pick-result.json";

export type PickState = {
  running: boolean;
  lastTickAt?: string;
  lastOutcome?: string;
};

// What the pick script writes to pick-result.json.
export type PickResult = {
  at: string;
  dry: boolean;
  promoted: number | null;
  reason: string;
  eligible: number[];
  blocked: Array<{ id: number; reasons: string[] }>;
};

export type PickIo = Pick<Io, "readJson" | "writeJson" | "runScript" | "now" | "stateDir">;

export type PickTickResult = {
  outcome: string;
  stop: boolean;
  notices: Notice[];
  newNotices: Notice[];
  nextInSeconds?: number;
};

// A stable short key for a text, so the same "nothing found" answer raises the same notice.
export function textKey(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

// The notice for one decision. Pure.
export function noticeFor(result: PickResult): Notice {
  if (result.promoted !== null) {
    return { key: `promoted:${result.promoted}`, kind: "info", text: `#${result.promoted} moved to the ready state. ${result.reason}` };
  }
  return { key: `none:${textKey(result.reason)}`, kind: "info", text: result.reason };
}

function newOnly(previous: Notice[], current: Notice[]): Notice[] {
  const seen = new Set(previous.map((n) => n.key));
  return current.filter((n) => !seen.has(n.key));
}

// One pick check: run the script, read its result, and report it.
export async function pickTick(io: PickIo): Promise<PickTickResult> {
  const state = (await io.readJson<PickState>("pick.json")) ?? { running: false };
  const previous = (await io.readJson<Notice[]>("pick-notices.json")) ?? [];
  if (!state.running) return { outcome: "stopped", stop: true, notices: previous, newNotices: [] };

  const started = io.now();
  state.lastTickAt = new Date(started).toISOString();
  const ran = await io.runScript(PICK_SCRIPT);
  let notices: Notice[];
  let outcome: string;
  if (ran.exitCode === null || ran.timedOut) {
    notices = [{ key: "pick-timeout", kind: "error", text: "the pick check was stopped after 30 minutes" }];
    outcome = "pick check timed out";
  } else if (ran.exitCode !== 0) {
    notices = [{ key: "pick-error", kind: "error", text: `the pick check failed: ${(ran.stderr || ran.stdout).trim().slice(0, 800)}` }];
    outcome = "pick check failed";
  } else {
    const result = await io.readJson<PickResult>(PICK_RESULT_FILE);
    if (!result || Date.parse(result.at) < started) {
      notices = [{ key: "pick-missing", kind: "error", text: "the pick check finished but wrote no new result" }];
      outcome = "pick check wrote no result";
    } else {
      notices = [noticeFor(result)];
      outcome = result.promoted !== null ? `promoted #${result.promoted}` : result.reason;
    }
  }

  state.lastOutcome = outcome;
  await io.writeJson("pick.json", state);
  await io.writeJson("pick-notices.json", notices.slice(-10));
  return { outcome, stop: false, notices, newNotices: newOnly(previous, notices) };
}

// Module state for the pick timer. A reload loses it, and session.start re-arms it from pick.json.
let cancelPickTimer: (() => void) | undefined;
let pickBusy = false;

export function stopPickTimer(): void {
  cancelPickTimer?.();
  cancelPickTimer = undefined;
}

export function armPickTimer(prims: Prims, seconds: number, publish: (r: PickTickResult) => Promise<void>): void {
  stopPickTimer();
  cancelPickTimer = prims.every(seconds * 1000, () => {
    void runPickOnce(prims, publish);
  });
}

export async function runPickOnce(prims: Prims, publish: (r: PickTickResult) => Promise<void>): Promise<void> {
  if (pickBusy) return;
  pickBusy = true;
  try {
    const project = await loadProject(prims);
    if (!project) {
      stopPickTimer();
      return;
    }
    const result = await pickTick(projectIo(prims, project));
    await publish({ ...result, nextInSeconds: result.stop ? undefined : project.pickIntervalSeconds });
    if (result.stop) stopPickTimer();
  } catch (err) {
    const text = `the pick check failed: ${errorMessage(err)}`;
    const notice: Notice = { key: "pick-tick-error", kind: "error", text };
    await publish({ outcome: text, stop: false, notices: [notice], newNotices: [notice] });
  } finally {
    pickBusy = false;
  }
}

// /dev-pick start. Refuses when a pick loop for this project checked recently, which means
// another session is running it.
export async function startPick(prims: Prims, publish: (r: PickTickResult) => Promise<void>): Promise<string> {
  const { project } = await recordProject(prims);
  const io = projectIo(prims, project);
  const state = (await io.readJson<PickState>("pick.json")) ?? { running: false };
  if (state.running && state.lastTickAt) {
    const since = (Date.now() - Date.parse(state.lastTickAt)) / 1000;
    if (since < 3 * project.pickIntervalSeconds) {
      throw new Error(`dev-pick is already running for this project (last check ${Math.round(since)} s ago). Stop it in that session first, or wait ${3 * project.pickIntervalSeconds} s.`);
    }
  }
  await io.writeJson("pick.json", { ...state, running: true });
  armPickTimer(prims, project.pickIntervalSeconds, publish);
  void runPickOnce(prims, publish);
  return `dev-pick started: every ${project.pickIntervalSeconds}s for ${project.azureProject}. It moves at most ${READY_BUFFER} item to ${project.states.ready} at a time.`;
}

export async function stopPick(prims: Prims): Promise<string> {
  stopPickTimer();
  const project = await loadProject(prims);
  if (project) {
    const io = projectIo(prims, project);
    const state = (await io.readJson<PickState>("pick.json")) ?? { running: false };
    await io.writeJson("pick.json", { ...state, running: false });
  }
  return "dev-pick stopped. Items already moved to the ready state are unchanged.";
}

export async function pickStatusText(prims: Prims): Promise<string> {
  const project = await loadProject(prims);
  if (!project) return "dev-pick has not been started in this repo. Run /dev-pick start.";
  const io = projectIo(prims, project);
  const state = (await io.readJson<PickState>("pick.json")) ?? { running: false };
  const lines = [
    `running: ${state.running ? "yes" : "no"}, every ${project.pickIntervalSeconds}s, buffer ${READY_BUFFER}`,
    ...tickTimes(state.lastTickAt, project.pickIntervalSeconds, Date.now()),
    `outcome: ${state.lastOutcome ?? "none"}`,
  ];
  const result = await io.readJson<PickResult>(PICK_RESULT_FILE);
  if (result) lines.push(`last decision (${result.at}): ${result.reason}`);
  return lines.join("\n");
}
