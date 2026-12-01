// Herdr action: dev-fetch-work-items
//
// Reads the work the loop needs from Azure and writes work-items.json:
//   items:      the next item in the ready state (HERDR_DEV_STATE_READY), one at a time.
//   inProgress: each item that has a flag which is not done, read by id.
// Done items are not read. Prints one JSON line with the state directory this action
// ran with, so the mod can check it against its own.

import { readdir } from "node:fs/promises";
import {
  DevError,
  azure,
  fail,
  MAX_ITEMS,
  loadActiveProject,
  paths,
  prStates,
  readFlag,
  report,
  stateDir,
  writeJson,
} from "./dev-lib";
import type { WorkItem } from "./dev-lib";

const dir = stateDir();

async function flaggedIds(): Promise<number[]> {
  const names = await readdir(paths.flagsDir(dir)).catch(() => [] as string[]);
  return names
    .map((n) => n.match(/^wi-(\d+)\.json$/))
    .filter((m): m is RegExpMatchArray => m !== null)
    .map((m) => Number(m[1]));
}

try {
  const project = await loadActiveProject(dir);
  const ready = await azure.readyItems(project.azureProject, project.states.ready, MAX_ITEMS);
  const inProgress: WorkItem[] = [];
  for (const id of await flaggedIds()) {
    const flag = await readFlag(dir, id);
    if (!flag || flag.status === "done") continue;
    inProgress.push(await azure.show(id));
  }
  const prs = await prStates(dir);
  const fetchedAt = new Date().toISOString();
  await writeJson(paths.workItems(dir), {
    fetchedAt,
    project: project.azureProject,
    items: ready,
    inProgress,
    prs,
  });
  report({ ok: true, stateDir: dir, fetchedAt, ready: ready.map((i) => i.id), inProgress: inProgress.map((i) => i.id) });
} catch (err) {
  fail(err instanceof DevError ? err.message : String(err));
}
