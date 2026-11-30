// /pick-work: on its own interval, asks the pick action whether one not-ready item may
// move to ready, and reports the answer. Independent of /herdr-dev: its own timer, its
// own state file (pick.json), its own notices (pick-notices.json).
//
// One action run at a time. The action writes pick-result.json; this file reads it once
// the plugin log shows the run has finished.

import { READY_BUFFER } from "./limits";
import type { Io, Notice, Prims, RunResult } from "./types";
import { makeIo } from "./io";
import { runOutput } from "./tick";
import { errorMessage, loadProject, recordProject } from "./loop";

export const PICK_ACTION = "dev-pick-work";
export const PICK_STALL_MS = 10 * 60_000; // a check still running after this long is given up
export const PICK_RESULT_FILE = "pick-result.json";

export type PickState = {
  running: boolean;
  pending?: { logId: string; startedAt: number };
  lastTickAt?: string;
  lastOutcome?: string;
};

// What the action writes to pick-result.json.
export type PickResult = {
  at: string;
  dry: boolean;
  promoted: number | null;
  reason: string;
  eligible: number[];
  blocked: Array<{ id: number; reasons: string[] }>;
};

export type PickIo = Pick<Io, "readJson" | "writeJson" | "invokeAction" | "runStatus" | "now" | "stateDir">;

export type PickTickResult = {
  outcome: string;
  stop: boolean;
  notices: Notice[];
  newNotices: Notice[];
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

// Turns a finished check into the notice to show. Pure: takes the result and the run.
export function noticeFor(result: PickResult): Notice {
  if (result.promoted !== null) {
    return { key: `promoted:${result.promoted}`, kind: "info", text: `#${result.promoted} moved to the ready state. ${result.reason}` };
  }
  return { key: `none:${textKey(result.reason)}`, kind: "info", text: result.reason };
}

export async function pickTick(io: PickIo): Promise<PickTickResult> {
  const state = (await io.readJson<PickState>("pick.json")) ?? { running: false };
  const previous = (await io.readJson<Notice[]>("pick-notices.json")) ?? [];
  if (!state.running) return { outcome: "stopped", stop: true, notices: previous, newNotices: [] };

  const now = io.now();
  state.lastTickAt = new Date(now).toISOString();
  let notices = previous;
  let outcome: string;

  if (state.pending) {
    const pending = state.pending;
    const run: RunResult | undefined = await io.runStatus(pending.logId);
    const age = now - pending.startedAt;
    if (run?.status === "running" && age > PICK_STALL_MS) {
      notices = [{ key: `stalled:${pending.logId}`, kind: "error", text: `the pick check ${pending.logId} has been running for over 10 minutes and was given up` }];
      state.pending = undefined;
      outcome = "pick check stalled";
    } else if (!run || run.status === "running") {
      await io.writeJson("pick.json", state);
      return { outcome: "checking for work", stop: false, notices, newNotices: newOnly(previous, notices) };
    } else {
      state.pending = undefined;
      if (run.exitCode !== 0) {
        notices = [{ key: `pick-error:${pending.logId}`, kind: "error", text: `the pick check failed: ${runOutput(run)}` }];
        outcome = "pick check failed";
      } else {
        const result = await io.readJson<PickResult>(PICK_RESULT_FILE);
        if (!result || Date.parse(result.at) < pending.startedAt) {
          notices = [{ key: `pick-missing:${pending.logId}`, kind: "error", text: "the pick check finished but wrote no new result" }];
          outcome = "pick check wrote no result";
        } else {
          notices = [noticeFor(result)];
          outcome = result.promoted !== null ? `promoted #${result.promoted}` : result.reason;
        }
      }
    }
  } else {
    state.pending = { logId: await io.invokeAction(PICK_ACTION), startedAt: now };
    outcome = "checking for work";
  }

  state.lastOutcome = outcome;
  await io.writeJson("pick.json", state);
  await io.writeJson("pick-notices.json", notices.slice(-10));
  return { outcome, stop: false, notices, newNotices: newOnly(previous, notices) };
}

function newOnly(previous: Notice[], current: Notice[]): Notice[] {
  const seen = new Set(previous.map((n) => n.key));
  return current.filter((n) => !seen.has(n.key));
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
    const result = await pickTick(makeIo(prims, project.stateDir));
    await publish(result);
    if (result.stop) stopPickTimer();
  } catch (err) {
    const text = `the pick check failed: ${errorMessage(err)}`;
    const notice: Notice = { key: "pick-tick-error", kind: "error", text };
    await publish({ outcome: text, stop: false, notices: [notice], newNotices: [notice] });
  } finally {
    pickBusy = false;
  }
}

// /pick-work start. Refuses when a pick loop was checking recently, which is the case when
// another session is already running it. Its own state says so, so this works across sessions.
export async function startPick(prims: Prims, publish: (r: PickTickResult) => Promise<void>): Promise<string> {
  const { project } = await recordProject(prims);
  const io = makeIo(prims, project.stateDir);
  const state = (await io.readJson<PickState>("pick.json")) ?? { running: false };
  if (state.running && state.lastTickAt) {
    const since = (Date.now() - Date.parse(state.lastTickAt)) / 1000;
    if (since < 3 * project.pickIntervalSeconds) {
      throw new Error(`pick-work is already running (last check ${Math.round(since)} s ago). Stop it in that session first, or wait ${3 * project.pickIntervalSeconds} s.`);
    }
  }
  await io.writeJson("pick.json", { ...state, running: true, pending: undefined });
  armPickTimer(prims, project.pickIntervalSeconds, publish);
  void runPickOnce(prims, publish);
  return `pick-work started: every ${project.pickIntervalSeconds}s for ${project.azureProject}. It moves at most ${READY_BUFFER} item(s) to ${project.states.ready} at a time.`;
}

export async function stopPick(prims: Prims): Promise<string> {
  stopPickTimer();
  const project = await loadProject(prims);
  if (project) {
    const io = makeIo(prims, project.stateDir);
    const state = (await io.readJson<PickState>("pick.json")) ?? { running: false };
    await io.writeJson("pick.json", { ...state, running: false });
  }
  return "pick-work stopped. Items already moved to the ready state are unchanged.";
}

export async function pickStatusText(prims: Prims): Promise<string> {
  const project = await loadProject(prims);
  if (!project) return "pick-work has not been started in this project. Run /pick-work start.";
  const io = makeIo(prims, project.stateDir);
  const state = (await io.readJson<PickState>("pick.json")) ?? { running: false };
  const lines = [
    `running: ${state.running ? "yes" : "no"}, every ${project.pickIntervalSeconds}s, buffer ${READY_BUFFER}`,
    `last check: ${state.lastTickAt ?? "never"}, outcome: ${state.lastOutcome ?? "none"}`,
  ];
  const result = await io.readJson<PickResult>(PICK_RESULT_FILE);
  if (result) lines.push(`last decision (${result.at}): ${result.reason}`);
  return lines.join("\n");
}
