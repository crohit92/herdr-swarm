// Herdr action: dev-pick-work
//
// Looks at my not-ready items and moves at most one of them to the ready state, when
// every predecessor is satisfied (completed, and its PR merged). Reads:
//   - my items, in one query;
//   - every dependency link in the project, in one call;
//   - the state of any predecessor outside my items;
//   - the PR state of each completed predecessor that the loop finished.
// Writes at most one state change: the chosen item, only if it is still not ready.
// Pass --dry to see the decision without writing anything.
// Writes pick-result.json in the state directory and prints one JSON line.

import { join } from "node:path";
import { DevError, azure, fail, listFlags, loadActiveProject, paths, report, stateDir, writeJson } from "./dev-lib";
import { decidePick, type PickFlag } from "./pick-lib";

const dir = stateDir();
const dry = process.argv.includes("--dry");

try {
  const project = await loadActiveProject(dir);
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

  const prState = new Map<string, string | undefined>();
  for (const flag of flags.values()) {
    if (flag.prUrl && !prState.has(flag.prUrl)) prState.set(flag.prUrl, await azure.prState(flag.prUrl));
  }

  const decision = decidePick({
    items,
    links,
    externalStates,
    flags,
    prState,
    states: project.states,
    buffer: project.readyBuffer,
  });

  let promoted: number | null = null;
  let reason = decision.reason;
  if (decision.promote !== undefined && !dry) {
    const current = await azure.state(decision.promote);
    if (current === project.states.notReady) {
      await azure.setState(decision.promote, project.states.ready);
      promoted = decision.promote;
    } else {
      reason = `#${decision.promote} changed to "${current}" before it could be promoted; nothing was written`;
    }
  } else if (decision.promote !== undefined && dry) {
    reason = `dry run: would ${decision.reason}`;
  }

  const result = {
    at: new Date().toISOString(),
    dry,
    promoted,
    reason,
    eligible: decision.eligible,
    unverified: decision.unverified,
    blocked: decision.blocked,
  };
  await writeJson(join(dir, "pick-result.json"), result);
  report({ ok: true, ...result });
} catch (err) {
  fail(err instanceof DevError ? err.message : String(err));
}
