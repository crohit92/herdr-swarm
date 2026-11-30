// The tick times shown in each pane and in each command's output. Pure: the caller passes the clock.

export function clockTime(ms: number): string {
  return new Date(ms).toLocaleTimeString("en-GB", { hour12: false });
}

// The status text after a tick: its outcome, when it ran, and when the next one runs.
export function tickStatus(outcome: string, nowMs: number, nextInSeconds?: number): string {
  const lines = [outcome, `last tick: ${clockTime(nowMs)}`];
  if (nextInSeconds !== undefined) {
    lines.push(`next tick: in ${nextInSeconds} s (about ${clockTime(nowMs + nextInSeconds * 1000)})`);
  }
  return lines.join("\n");
}

// The same two lines for a command's output, from the last recorded tick and the interval.
export function tickTimes(lastTickAt: string | undefined, intervalSeconds: number, nowMs: number): string[] {
  if (!lastTickAt) return ["last tick: never", `next tick: after the first check, every ${intervalSeconds} s`];
  const last = Date.parse(lastTickAt);
  const nextAt = last + intervalSeconds * 1000;
  const inSeconds = Math.max(0, Math.round((nextAt - nowMs) / 1000));
  return [`last tick: ${clockTime(last)}`, `next tick: in ${inSeconds} s (about ${clockTime(nextAt)}), every ${intervalSeconds} s`];
}
