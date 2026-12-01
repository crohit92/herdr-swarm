// The build gate: a new item is claimed only when every PR the build loop opened is merged.
// Pure. The snapshot comes from work-items.json, and the flags from the state folder.

import type { Flag, PrSnapshot } from "./types";

export type Gate = {
  // PRs in the snapshot that are not merged. Any one of them holds back a new claim.
  waiting: PrSnapshot[];
  // Flags with a PR that the snapshot does not list. The queue must be refreshed to decide.
  unknown: Array<{ workItemId: number; prUrl: string }>;
};

export function buildGate(prs: PrSnapshot[] | undefined, flags: Flag[]): Gate {
  const snapshot = prs ?? [];
  const listed = new Set(snapshot.map((p) => p.prUrl));
  const unknown = flags
    .filter((f): f is Flag & { prUrl: string } => typeof f.prUrl === "string" && f.prUrl !== "" && !listed.has(f.prUrl))
    .map((f) => ({ workItemId: f.workItemId, prUrl: f.prUrl }));
  return { waiting: snapshot.filter((p) => p.state !== "MERGED"), unknown };
}
