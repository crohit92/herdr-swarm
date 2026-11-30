// Herdr action: dev-fetch-work-items
//
// Reads the work the loop needs from Azure and writes work-items.json:
//   items:      the next To Do item only. The loop starts at most one item at a time,
//               so only this one is read in full.
//   inProgress: each item that has a flag which is not done, read by id.
// Done items are not read. Prints one JSON line with the state directory this action
// ran with, so the mod can check it against its own.

import { readdir } from "node:fs/promises";
import {
  DevError,
  azure,
  fail,
  loadActiveProject,
  paths,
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
  const next = await azure.nextToDo(project.azureProject);
  const inProgress: WorkItem[] = [];
  for (const id of await flaggedIds()) {
    const flag = await readFlag(dir, id);
    if (!flag || flag.status === "done") continue;
    inProgress.push(await azure.show(id));
  }
  const fetchedAt = new Date().toISOString();
  await writeJson(paths.workItems(dir), {
    fetchedAt,
    project: project.azureProject,
    items: next ? [next] : [],
    inProgress,
  });
  report({ ok: true, stateDir: dir, fetchedAt, next: next?.id ?? null, inProgress: inProgress.map((i) => i.id) });
} catch (err) {
  fail(err instanceof DevError ? err.message : String(err));
}
