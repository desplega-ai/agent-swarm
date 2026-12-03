import { expect, test } from "bun:test";
import {
  busiestDay,
  castAwards,
  growthMultiple,
  longestStreak,
  monthTotals,
  summarizeHours,
  wrappedWindow,
} from "./series";

test("the window is the local calendar year, cut at now", () => {
  const now = Date.parse("2026-12-03T19:00:00Z");
  expect(wrappedWindow(2026, 60, now)).toEqual({
    year: 2026,
    from: "2025-12-31T23:00:00.000Z",
    to: "2026-12-03T19:00:00.000Z",
  });
  expect(wrappedWindow(2026, -300, Date.parse("2027-01-05T00:00:00Z")).to).toBe(
    "2027-01-01T05:00:00.000Z",
  );
});

test("month totals put each day in its month", () => {
  const months = monthTotals([
    { date: "2026-01-31", tasks: 2 },
    { date: "2026-02-01", tasks: 3 },
    { date: "2026-12-31", tasks: 4 },
  ]);
  expect(months).toEqual([2, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4]);
});

test("the busiest day is the earliest of the top days", () => {
  expect(busiestDay([])).toBeNull();
  expect(
    busiestDay([
      { date: "2026-03-02", tasks: 9 },
      { date: "2026-03-01", tasks: 9 },
      { date: "2026-02-01", tasks: 4 },
    ]),
  ).toEqual({ date: "2026-03-01", tasks: 9 });
});

test("the streak counts consecutive days across month and year ends", () => {
  expect(longestStreak([])).toBe(0);
  expect(longestStreak(["2026-03-05"])).toBe(1);
  expect(
    longestStreak(["2026-02-27", "2026-02-28", "2026-03-01", "2026-03-03", "2026-03-04"]),
  ).toBe(3);
  expect(longestStreak(["2026-12-31", "2025-12-30", "2025-12-31", "2026-01-01"])).toBe(3);
});

test("growth needs 2 months with tasks and divides by the first one", () => {
  expect(growthMultiple([0, 10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])).toBeNull();
  expect(growthMultiple([0, 10, 5, 40, 0, 0, 0, 0, 0, 0, 0, 0])).toBe(4);
});

test("hours give the peak, a Monday-first weekday, and the night and weekend shares", () => {
  const s = summarizeHours([
    { weekday: 0, hour: 3, tasks: 2 }, // Sunday night
    { weekday: 3, hour: 15, tasks: 5 }, // Wednesday afternoon
    { weekday: 1, hour: 15, tasks: 3 }, // Monday afternoon
  ]);
  expect(s.total).toBe(10);
  expect(s.byHour[15]).toBe(8);
  expect(s.peakHour).toBe(15);
  expect(s.busiestWeekday).toBe(2);
  expect(s.nightPct).toBe(20);
  expect(s.weekendPct).toBe(20);
  expect(summarizeHours([]).peakHour).toBeNull();
  expect(summarizeHours([]).nightPct).toBeNull();
});

test("awards: one per agent, cost awards above the 5% floor with a known cost", () => {
  const awards = castAwards([
    { tasks: 1000, costPerTaskUsd: 0.01 },
    { tasks: 300, costPerTaskUsd: 2.5 },
    { tasks: 200, costPerTaskUsd: 0.08 },
    { tasks: 100, costPerTaskUsd: null },
    { tasks: 40, costPerTaskUsd: 9 },
  ]);
  expect(awards).toEqual(["workhorse", "deep-thinker", "frugal", null, null]);
  expect(castAwards([{ tasks: 10, costPerTaskUsd: 1 }])).toEqual(["workhorse"]);
});
