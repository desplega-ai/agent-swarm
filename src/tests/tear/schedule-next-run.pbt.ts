// Property tests for calculateNextRun (src/scheduler/scheduler.ts), the function the
// scheduler, create-schedule and update-schedule use to pick a cron schedule's next run.
// Start times cluster around 2026 DST transitions in zones with odd offsets.
// Run: bun test ./src/tests/tear/schedule-next-run.pbt.ts
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { calculateNextRun } from "../../scheduler/scheduler";
import type { ScheduledTask } from "../../types";

const ZONES = [
  "UTC",
  "America/New_York",
  "Europe/Madrid",
  "Australia/Lord_Howe",
  "Asia/Kathmandu",
  "America/Santiago",
  "Pacific/Chatham",
];
// 2026 DST transitions (UTC instants, minute-rounded) plus one quiet day.
const ANCHORS = [
  Date.UTC(2026, 2, 8, 7, 0), // US spring forward
  Date.UTC(2026, 10, 1, 6, 0), // US fall back
  Date.UTC(2026, 2, 29, 1, 0), // EU spring forward
  Date.UTC(2026, 9, 25, 1, 0), // EU fall back
  Date.UTC(2026, 3, 4, 15, 0), // Lord Howe fall back (30 min)
  Date.UTC(2026, 9, 3, 15, 30), // Lord Howe spring forward (30 min)
  Date.UTC(2026, 3, 5, 3, 0), // Santiago fall back
  Date.UTC(2026, 8, 6, 4, 0), // Santiago spring forward
  Date.UTC(2026, 5, 15, 12, 0),
];

const cron = gen
  .tuple(
    gen.constantFrom("0", "15", "30", "45", "*/20"),
    gen.constantFrom("0", "1", "2", "3", "12", "23", "*", "*/6"),
  )
  .map(([m, h]) => `${m} ${h} * * *`);
// Offsets up to +-2 days in whole minutes plus a sub-minute part.
const from = gen
  .tuple(
    gen.constantFrom(...ANCHORS),
    gen.int({ min: -2 * 24 * 60, max: 2 * 24 * 60 }),
    gen.int({ min: 0, max: 59_999 }),
  )
  .map(([a, min, ms]) => a + min * 60_000 + ms);

function next(cronExpression: string, timezone: string, at: number): number {
  return Date.parse(calculateNextRun({ cronExpression, timezone } as ScheduledTask, new Date(at)));
}

function localHM(t: number, tz: string): { h: number; m: number } {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(new Date(t))
      .map((x) => [x.type, x.value]),
  );
  return { h: Number(p.hour), m: Number(p.minute) };
}

function fieldMatches(field: string, v: number): boolean {
  if (field === "*") return true;
  if (field.startsWith("*/")) return v % Number(field.slice(2)) === 0;
  return Number(field) === v;
}

propTest(
  "the next cron run is strictly later, at most 48h away, and on a matching local minute",
  property(cron, gen.constantFrom(...ZONES), from, (c, tz, at) => {
    const n = next(c, tz, at);
    expect(n, "strictly after").toBeGreaterThan(at);
    expect(n - at, "within 48h").toBeLessThanOrEqual(48 * 3600_000);
    expect(n % 60_000, "whole minute").toBe(0);
    const [mField] = c.split(" ");
    expect(
      fieldMatches(mField!, localHM(n, tz).m),
      `minute field ${mField} at ${new Date(n).toISOString()} ${tz}`,
    ).toBe(true);
  }),
);

propTest(
  "no cron occurrence is skipped: next(next(t) - 1ms) is next(t) and next is monotone",
  property(
    cron,
    gen.constantFrom(...ZONES),
    from,
    gen.int({ min: 1, max: 6 * 60 }),
    (c, tz, at, laterMin) => {
      const n = next(c, tz, at);
      expect(next(c, tz, n - 1), "re-asking just before the run returns it").toBe(n);
      const later = at + laterMin * 60_000;
      if (later < n)
        expect(next(c, tz, later), "a later start before the run returns the same run").toBe(n);
      else expect(next(c, tz, later), "monotone").toBeGreaterThanOrEqual(n);
    },
  ),
);

propTest(
  "every local wall-clock minute matching the cron between t and next(t) is absent",
  property(cron, gen.constantFrom(...ZONES), from, (c, tz, at) => {
    const n = next(c, tz, at);
    const [mField, hField] = c.split(" ");
    // Walk real minutes strictly between `at` and `n`; none may match the cron locally.
    for (let t = Math.floor(at / 60_000) * 60_000 + 60_000; t < n; t += 60_000) {
      const { h, m } = localHM(t, tz);
      const hit = fieldMatches(mField!, m) && fieldMatches(hField!, h);
      expect(
        hit,
        `missed run at ${new Date(t).toISOString()} (${tz} ${h}:${m}) before ${new Date(n).toISOString()}`,
      ).toBe(false);
    }
  }),
);
