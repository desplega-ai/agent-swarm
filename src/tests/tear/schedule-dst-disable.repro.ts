// Replays the cron counterexample from schedule-next-run.pbt.ts through the real
// scheduler path (executeSchedule), with the system clock pinned to each poll time.
// Run: bun test ./src/tests/tear/schedule-dst-disable.repro.ts
import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";
import { createScheduledTask, getScheduledTaskById, getTasksCount } from "../../be/db";
import { executeSchedule } from "../../scheduler/scheduler";
import { bootDb } from "./boot";

beforeAll(async () => {
  await bootDb();
});
afterAll(() => {
  setSystemTime();
});

test("a daily 02:00 Australia/Lord_Howe schedule due on 2026-04-04 (local) fires and stays enabled", async () => {
  const due = "2026-04-03T15:00:00.000Z"; // 2026-04-04 02:00 local (+11), the day before DST ends
  setSystemTime(new Date(due));
  const schedule = await createScheduledTask({
    name: `tear-lord-howe-${crypto.randomUUID().slice(0, 8)}`,
    cronExpression: "0 2 * * *",
    timezone: "Australia/Lord_Howe",
    taskTemplate: "daily lord howe job",
    enabled: true,
    nextRunAt: due,
  } as never);
  const tasksBefore = await getTasksCount();
  // One poll at the due time, then one at each backoff deadline the scheduler writes.
  const seen: string[] = [];
  for (let poll = 0; poll < 6; poll++) {
    const current = (await getScheduledTaskById(schedule.id))!;
    if (!current.enabled || !current.nextRunAt) break;
    setSystemTime(new Date(Date.parse(current.nextRunAt) + 1_000));
    await executeSchedule(current);
    const after = (await getScheduledTaskById(schedule.id))!;
    seen.push(
      `${after.enabled ? "enabled" : "DISABLED"} errors=${after.consecutiveErrors} next=${after.nextRunAt} last=${after.lastErrorMessage}`,
    );
    if ((await getTasksCount()) > tasksBefore) break;
  }
  console.log(seen.join("\n"));
  const final = (await getScheduledTaskById(schedule.id))!;
  expect(final.enabled, seen.join("\n")).toBe(true);
  expect(await getTasksCount(), "the 02:00 occurrence created its task").toBeGreaterThan(
    tasksBefore,
  );
});
