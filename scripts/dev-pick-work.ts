// Herdr action: dev-pick-work
//
// Moves at most one not-ready item to the ready state, and only when:
//   1. every PR the build loop has opened is merged (the pick gate), and
//   2. the item's predecessors are satisfied (completed, with their PRs merged).
// Reads: the recorded PRs, their states through gh, my items in one query, every
// dependency link in the project in one call, and the states of predecessors outside
// my items. Writes at most one state change, and only if the item is still not ready.
// Pass --dry to see the decision without writing anything.
// Writes pick-result.json in the state directory and prints one JSON line.

import { join } from "node:path";
import {
  DevError,
  READY_BUFFER,
  azure,
  fail,
  listFlags,
  loadActiveProject,
  readOpenedPrs,
  report,
  stateDir,
  writeJson,
} from "./dev-lib";
import { decidePick, unmergedPrs, type PickFlag } from "./pick-lib";

const dir = stateDir();
const dry = process.argv.includes("--dry");

async function decide(): Promise<Record<string, unknown>> {
  const project = await loadActiveProject(dir);

  // The pick gate first: nothing new is promoted while a build PR is not merged.
  const prs = await readOpenedPrs(dir);
  const prStates = new Map<string, string | undefined>();
  for (const pr of prs) if (!prStates.has(pr.prUrl)) prStates.set(pr.prUrl, await azure.prState(pr.prUrl));
  const blockers = unmergedPrs(prs, prStates);
  if (blockers.length > 0) {
    const waiting = blockers.map((b) => `#${b.workItemId} ${b.prUrl} (${b.state})`).join(", ");
    return { promoted: null, reason: `waiting for ${blockers.length} build PR(s) to be merged: ${waiting}`, eligible: [], blocked: [] };
  }

  const items = await azure.myItems(project.azureProject);
  const mine = new Set(items.map((i) => i.id));
  const links = await azure.dependencyLinks(project.azureOrg, project.azureProject, join(dir, "pick-query.json"));

  const externalStates = new Map<number, string>();
  for (const link of links) {
    if (!mine.has(link.succ) || mine.has(link.pred) || externalStates.has(link.pred)) continue;
    try {
      externalStates.set(link.pred, await azure.state(link.pred));
    } catch {
      // Left unknown: the decision treats an unknown predecessor as a block.
    }
  }

  const flags = new Map<number, PickFlag>();
  for (const flag of await listFlags(dir)) flags.set(flag.workItemId, { status: flag.status, prUrl: flag.prUrl });

  const decision = decidePick({
    items,
    links,
    externalStates,
    flags,
    prState: prStates,
    states: project.states,
    buffer: READY_BUFFER,
  });

  if (decision.promote === undefined) {
    return { promoted: null, reason: decision.reason, eligible: decision.eligible, blocked: decision.blocked };
  }
  if (dry) {
    return { promoted: null, reason: `dry run: would ${decision.reason}`, eligible: decision.eligible, blocked: decision.blocked };
  }
  const current = await azure.state(decision.promote);
  if (current !== project.states.notReady) {
    return {
      promoted: null,
      reason: `#${decision.promote} changed to "${current}" before it could be promoted; nothing was written`,
      eligible: decision.eligible,
      blocked: decision.blocked,
    };
  }
  await azure.setState(decision.promote, project.states.ready);
  return { promoted: decision.promote, reason: decision.reason, eligible: decision.eligible, blocked: decision.blocked };
}

try {
  const outcome = await decide();
  const result = { at: new Date().toISOString(), dry, ...outcome };
  await writeJson(join(dir, "pick-result.json"), result);
  report({ ok: true, ...result });
} catch (err) {
  fail(err instanceof DevError ? err.message : String(err));
}
