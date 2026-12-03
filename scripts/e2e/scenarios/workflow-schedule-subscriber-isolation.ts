import { sql } from "../db";
import { asRecord, asRecords, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario } from "../run";
import { createWorkflow, deleteWorkflowQuietly } from "./workflow-helpers";

const DAY_MS = 24 * 60 * 60 * 1_000;

export const workflowScheduleSubscriberIsolation: Scenario = {
  name: "workflow-schedule-subscriber-isolation",
  order: 351,
  async run(ctx) {
    const created = await ctx.api("POST", "/api/schedules", {
      body: {
        name: `daily-subscribers-${ctx.nonce}`,
        intervalMs: DAY_MS,
        taskTemplate: "Fallback for a schedule without subscribers",
      },
    });
    expectStatus(created, [201], "create daily schedule");
    const scheduleId = asString(asRecord(created.json).id, "schedule id");
    const path = `/api/schedules/${scheduleId}`;
    const subscribers: string[] = [];

    // The claim advances nextRunAt before dispatch. Wait for the error count to
    // change so the assertions see the outcome of dispatch as well.
    async function fireOccurrence(previousErrors: number) {
      const due = await ctx.api("PATCH", path, { body: { nextRunAt: new Date().toISOString() } });
      expectStatus(due, [200], "make the daily occurrence due");
      let schedule = asRecord(due.json);
      const settled = await pollUntil(async () => {
        const response = await ctx.api("GET", path);
        expectStatus(response, [200], "read daily schedule");
        schedule = asRecord(response.json);
        return schedule.consecutiveErrors !== previousErrors;
      }, 30_000);
      expect(settled, `daily dispatch never settled: ${JSON.stringify(schedule)}`);
      return schedule;
    }

    try {
      for (const name of ["first", "middle", "last"]) {
        const id = await createWorkflow(
          ctx,
          `schedule-subscriber-${name}`,
          {
            nodes: [
              { id: "done", type: "script", config: { runtime: "bash", script: "echo done" } },
            ],
          },
          {
            triggers: [{ type: "schedule", scheduleId }],
            triggerSchema: { type: "object", required: ["ticket"] },
          },
        );
        subscribers.push(id);
      }

      const failed = await fireOccurrence(0);
      expect(failed.consecutiveErrors === 1, "all subscribers rejecting records a schedule error");
      const errorAt = Date.parse(asString(failed.lastErrorAt, "last error time"));
      const retryAt = Date.parse(asString(failed.nextRunAt, "retry time"));
      expect(
        retryAt - errorAt === 60_000,
        "all subscribers rejecting schedules a one-minute retry",
      );

      // Leave the middle binding incompatible so dispatch must continue past it.
      for (const id of [subscribers[0], subscribers[2]]) {
        const updated = await ctx.api("PATCH", `/api/workflows/${id}`, {
          body: { triggerSchema: null },
        });
        expectStatus(updated, [200], "allow a sibling to accept schedule triggers");
      }
      const recovered = await fireOccurrence(1);
      for (const [index, id] of subscribers.entries()) {
        const response = await ctx.api("GET", `/api/workflows/${id}/runs`);
        expectStatus(response, [200], "list subscriber runs");
        const count = asRecords(response.json, "runs").length;
        expect(count === (index === 1 ? 0 : 1), `subscriber ${index + 1} produced ${count} runs`);
      }
      expect(
        recovered.enabled === true && recovered.consecutiveErrors === 0,
        "partial success clears backoff",
      );
      const lastRunAt = Date.parse(asString(recovered.lastRunAt, "last occurrence"));
      const nextRunAt = Date.parse(asString(recovered.nextRunAt, "next occurrence"));
      expect(nextRunAt - lastRunAt === DAY_MS, "partial success keeps the daily cadence");
      const fallback = ctx.db.get(
        sql`SELECT id FROM agent_tasks WHERE "scheduleId" = ${scheduleId}`,
      );
      expect(!fallback, "bound schedules never create a fallback task");
    } finally {
      await ctx.api("DELETE", path);
      for (const id of subscribers) await deleteWorkflowQuietly(ctx, id);
    }
  },
};
