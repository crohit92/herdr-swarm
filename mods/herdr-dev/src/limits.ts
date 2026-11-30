// Fixed limits. One item at a time: parallel items branch from the same main, and their PRs
// conflict. The ready buffer is one for the same reason: a queued item goes stale.
export const MAX_ITEMS = 1;
export const READY_BUFFER = 1;
