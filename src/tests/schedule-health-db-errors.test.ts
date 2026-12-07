import { describe, expect, test } from "bun:test";
import scheduleHealth from "../be/seed-scripts/catalog/schedule-health";
import { createScriptDb } from "../scripts-runtime/script-db";

const schedules = [
  { id: "sched-task", name: "Task schedule", enabled: true, targetType: "agent-task" },
  { id: "sched-a", name: "Script A", enabled: true, targetType: "script", scriptName: "a" },
  { id: "sched-b", name: "Script B", enabled: true, targetType: "script", scriptName: "b" },
];

/** A ctx whose db_query answers every query with `reply(params)`; records other swarm calls. */
function stubCtx(reply: (params: unknown[]) => unknown) {
  const otherCalls: string[] = [];
  const swarm = new Proxy(
    {
      async schedule_list() {
        return { schedules };
      },
    } as Record<string, unknown>,
    {
      get(target, prop: string) {
        if (prop in target) return target[prop];
        return async () => {
          otherCalls.push(prop);
          return { success: true, data: {} };
        };
      },
    },
  );
  const db = createScriptDb("sqlite", async (args) => reply(args.params ?? []));
  return { ctx: { swarm, db }, otherCalls };
}

/** One zero-or-more row per key: the params are the keys, then the window start. */
const rowsFor = (params: unknown[], total = 3) =>
  params.slice(0, -1).map((k) => ({ k, total, failed: 1, completed: total - 1 }));

describe("schedule-health db_query failures", () => {
  test("control: one row per key counts every schedule", async () => {
    const { ctx } = stubCtx((params) => ({ success: true, data: { rows: rowsFor(params) } }));
    const report = await scheduleHealth({ days: 1, publishPage: false }, ctx);
    expect(report.schedules.map((s: { runs: number }) => s.runs)).toEqual([3, 3, 3]);
    expect(report.flaggedCount).toBe(3);
  });

  test("a failed query (HTTP 408) throws instead of reporting zero runs", async () => {
    const { ctx, otherCalls } = stubCtx(() => ({
      success: false,
      status: 408,
      data: { error: "db_query_timeout" },
    }));
    await expect(scheduleHealth({ days: 1 }, ctx)).rejects.toThrow("408");
    // The report page is never published from a failed read.
    expect(otherCalls).toEqual([]);
  });

  test("a result cut by the row cap throws an incomplete-report error", async () => {
    // DB_QUERY_HTTP_MAX_ROWS=1 with two script names: only the first row comes back.
    const { ctx, otherCalls } = stubCtx((params) => ({
      success: true,
      data: { rows: rowsFor(params).slice(0, 1) },
    }));
    await expect(scheduleHealth({ days: 1 }, ctx)).rejects.toThrow("incomplete report");
    expect(otherCalls).toEqual([]);
  });
});
