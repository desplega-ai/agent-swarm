import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "../db";
import { asRecord, asRecords, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario } from "../run";
import { createWorkflow, deleteWorkflowQuietly, waitForRun } from "./workflow-helpers";

const HOUR_MS = 3_600_000;

/** A schedule whose workflow is still inside a script node does not hold the next due schedule. */
export const workflowScheduleSlowTarget: Scenario = {
  name: "workflow-schedule-slow-target",
  order: 351.5,
  async run(ctx) {
    // The script node runs until this file exists, so the slow run cannot end by itself first.
    const gate = join(tmpdir(), `e2e-slow-schedule-${ctx.nonce}`);
    const workflowId = await createWorkflow(ctx, "slow-schedule", {
      nodes: [
        {
          id: "slow",
          type: "script",
          config: {
            runtime: "bash",
            script: `until [ -f '${gate}' ]; do sleep 0.2; done`,
            timeout: 55_000,
          },
        },
      ],
    });
    const scheduleIds: string[] = [];
    const createDue = async (name: string, dueMs: number, target: Record<string, unknown>) => {
      const created = await ctx.api("POST", "/api/schedules", {
        body: { name: `${name}-${ctx.nonce}`, intervalMs: HOUR_MS, ...target },
      });
      expectStatus(created, [201], `create ${name}`);
      const id = asString(asRecord(created.json).id, `${name} id`);
      scheduleIds.push(id);
      const due = await ctx.api("PATCH", `/api/schedules/${id}`, {
        body: { nextRunAt: new Date(Date.now() - dueMs).toISOString() },
      });
      expectStatus(due, [200], `make ${name} due`);
      return id;
    };
    const slowRuns = async () => {
      const response = await ctx.api("GET", `/api/workflows/${workflowId}/runs`);
      expectStatus(response, [200], "list slow runs");
      return asRecords(response.json, "runs");
    };

    try {
      await createDue("slow-target", 2_000, { targetType: "workflow", workflowId });
      expect(
        await pollUntil(async () => (await slowRuns()).length === 1, 30_000),
        "the slow workflow schedule never fired",
      );
      const otherId = await createDue("other-target", 1_000, {
        taskTemplate: `Runs beside the slow workflow ${ctx.nonce}`,
      });
      const fired = await pollUntil(
        () => Boolean(ctx.db.get(sql`SELECT id FROM agent_tasks WHERE "scheduleId" = ${otherId}`)),
        25_000,
      );
      const [run] = await slowRuns();
      expect(fired, `the second schedule waited for the slow workflow (${run?.status})`);
      expect(run?.status === "running", `the slow run ended early: ${run?.status}`);
      // The gate holds the run here, so strict coverage sees `running` every time and not only
      // when a final read races another scenario's run.
      ctx.captureStateSurface("workflow-run-statuses");

      await Bun.write(gate, "");
      await waitForRun(ctx, asString(run.id, "slow run id"), "completed");
      expect((await slowRuns()).length === 1, "the slow occurrence fired more than once");
    } finally {
      await Bun.write(gate, "");
      for (const id of scheduleIds) await ctx.api("DELETE", `/api/schedules/${id}`);
      await deleteWorkflowQuietly(ctx, workflowId);
      await unlink(gate).catch(() => {});
    }
  },
};
