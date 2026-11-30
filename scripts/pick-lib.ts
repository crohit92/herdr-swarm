// Decides which not-ready item may move to ready. Pure: no I/O.
//
// A candidate is eligible only when every predecessor is satisfied:
//   - a predecessor in the completed state is satisfied only when its PR is merged;
//   - a completed predecessor with no recorded PR (finished outside the loop, or
//     the PR was never recorded) is a block: its PR must be merged first;
//   - any other state is a block, and so is a PR whose state is unknown.
// Among eligible candidates the one that unblocks the most not-ready successors
// is chosen, then the smaller priority number, then the smaller id.

export type PickItem = {
  id: number;
  title: string;
  state: string;
  priority?: number;
};

// A predecessor -> successor link.
export type PickLink = { pred: number; succ: number };

export type PickFlag = { status: string; prUrl?: string };

export type PickStates = {
  notReady: string;
  ready: string;
  inProgress: string;
  completed: string;
};

export type PickInput = {
  items: PickItem[]; // my items in the project
  links: PickLink[]; // every dependency link in the project
  externalStates: Map<number, string>; // states of predecessors that are not in items
  flags: Map<number, PickFlag>; // loop flags by item id
  prState: Map<string, string | undefined>; // PR URL -> state (MERGED, OPEN, ...)
  states: PickStates;
  buffer: number;
};

export type PickDecision = {
  promote?: number;
  eligible: number[];
  blocked: Array<{ id: number; reasons: string[] }>;
  reason: string;
};

export function decidePick(input: PickInput): PickDecision {
  const { items, links, externalStates, flags, prState, states, buffer } = input;
  const stateOf = new Map(items.map((i) => [i.id, i.state]));
  const readyCount = items.filter((i) => i.state === states.ready).length;

  if (readyCount >= buffer) {
    return {
      eligible: [],
      blocked: [],
      reason: `the ready buffer is full: ${readyCount} item(s) already in ${states.ready} (limit ${buffer})`,
    };
  }

  const candidates = items.filter((i) => i.state === states.notReady);
  if (candidates.length === 0) {
    return { eligible: [], blocked: [], reason: `nothing to pick: no items in ${states.notReady} are assigned to you` };
  }

  const eligible: PickItem[] = [];
  const blocked: Array<{ id: number; reasons: string[] }> = [];

  for (const candidate of candidates) {
    const reasons: string[] = [];
    const flag = flags.get(candidate.id);
    if (flag && flag.status !== "done") reasons.push(`already has a loop flag (${flag.status})`);

    for (const link of links.filter((l) => l.succ === candidate.id)) {
      const predState = stateOf.get(link.pred) ?? externalStates.get(link.pred);
      if (predState === undefined) {
        reasons.push(`predecessor #${link.pred} state is unknown`);
        continue;
      }
      if (predState !== states.completed) {
        reasons.push(`waiting on predecessor #${link.pred} (${predState})`);
        continue;
      }
      const predFlag = flags.get(link.pred);
      if (!predFlag || !predFlag.prUrl) {
        reasons.push(`predecessor #${link.pred} is ${states.completed} but has no recorded PR; its PR must be merged first`);
        continue;
      }
      const pr = prState.get(predFlag.prUrl);
      if (pr === undefined) reasons.push(`PR state of predecessor #${link.pred} is unknown`);
      else if (pr !== "MERGED") reasons.push(`predecessor #${link.pred} is ${states.completed} but its PR is ${pr.toLowerCase()}, not merged`);
    }

    if (reasons.length > 0) blocked.push({ id: candidate.id, reasons });
    else eligible.push(candidate);
  }

  if (eligible.length === 0) {
    const first = blocked.slice(0, 3).map((b) => `#${b.id}: ${b.reasons.join("; ")}`).join(" | ");
    return { eligible: [], blocked, reason: `nothing can start yet. ${first}` };
  }

  const unblocks = (id: number) => links.filter((l) => l.pred === id && stateOf.get(l.succ) === states.notReady).length;
  eligible.sort((a, b) => {
    const byUnblocks = unblocks(b.id) - unblocks(a.id);
    if (byUnblocks !== 0) return byUnblocks;
    const pa = a.priority ?? Number.POSITIVE_INFINITY;
    const pb = b.priority ?? Number.POSITIVE_INFINITY;
    if (pa !== pb) return pa - pb;
    return a.id - b.id;
  });

  const promote = eligible[0]!.id;
  return {
    promote,
    eligible: eligible.map((i) => i.id),
    blocked,
    reason: `promote #${promote} to ${states.ready}`,
  };
}

// The pick gate: every PR the build loop opened must be merged before anything new is
// promoted. A PR that is open, closed without merging, or whose state cannot be read
// blocks. Returns the PRs that are not merged.
export function unmergedPrs(
  prs: Array<{ workItemId: number; prUrl: string }>,
  prStates: Map<string, string | undefined>,
): Array<{ workItemId: number; prUrl: string; state: string }> {
  const blockers: Array<{ workItemId: number; prUrl: string; state: string }> = [];
  for (const pr of prs) {
    const state = prStates.get(pr.prUrl);
    if (state !== "MERGED") blockers.push({ workItemId: pr.workItemId, prUrl: pr.prUrl, state: state ?? "unknown" });
  }
  return blockers;
}
