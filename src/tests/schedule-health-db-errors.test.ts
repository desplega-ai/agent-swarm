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

describe("schedule-health db_query failures", () => {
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
});
