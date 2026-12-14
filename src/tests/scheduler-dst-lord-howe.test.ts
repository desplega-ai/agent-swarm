import { expect, test } from "bun:test";
import { calculateNextRun } from "../scheduler";
import type { ScheduledTask } from "../types";

// Clocks go from 02:00 +11 back to 01:30 +10:30 on 2026-04-05 local. cron-parser
// hits its loop limit from starts on the day before, and the scheduler counted
// each throw as an error until it disabled the schedule.
const lordHowe = (cronExpression: string) =>
  ({ cronExpression, timezone: "Australia/Lord_Howe" }) as ScheduledTask;

test("daily cron in Australia/Lord_Howe the day before its 30-minute fall-back", () => {
  // Due 2026-04-04 02:00 +11: the next run is 2026-04-05 02:00 +10:30.
  expect(calculateNextRun(lordHowe("0 2 * * *"), new Date("2026-04-03T15:00:00Z"))).toBe(
    "2026-04-04T15:30:00.000Z",
  );
  // 2026-04-05 01:29 +11: the next 01:00 is 2026-04-06 01:00 +10:30.
  expect(calculateNextRun(lordHowe("0 1 * * *"), new Date("2026-04-04T14:29:00Z"))).toBe(
    "2026-04-05T14:30:00.000Z",
  );
});
