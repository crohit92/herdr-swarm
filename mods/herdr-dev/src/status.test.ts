import { describe, expect, test } from "bun:test";
import { tickStatus, tickTimes } from "./status";

describe("tick status", () => {
  test("the status shows the outcome, the last tick, and the next tick with its delay", () => {
    const now = Date.parse("2026-11-30T14:00:00Z");
    const text = tickStatus("checking for work", now, 60);
    expect(text.split("\n")[0]).toBe("checking for work");
    expect(text).toContain("last tick:");
    expect(text).toContain("next tick: in 60 s");
  });

  test("without a delay, only the outcome and the last tick are shown", () => {
    expect(tickStatus("stopped", Date.now()).split("\n").length).toBe(2);
  });

  test("the command lines count down from the last recorded tick", () => {
    const last = Date.parse("2026-11-30T14:00:00Z");
    const lines = tickTimes(new Date(last).toISOString(), 60, last + 20_000);
    expect(lines[1]).toContain("next tick: in 40 s");
    expect(lines[1]).toContain("every 60 s");
  });

  test("the delay never goes negative when a tick is overdue", () => {
    const last = Date.parse("2026-11-30T14:00:00Z");
    expect(tickTimes(new Date(last).toISOString(), 60, last + 300_000)[1]).toContain("next tick: in 0 s");
  });

  test("before any tick the lines say so", () => {
    expect(tickTimes(undefined, 60, Date.now())[0]).toBe("last tick: never");
  });
});
