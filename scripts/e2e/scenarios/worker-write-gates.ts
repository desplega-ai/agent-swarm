import { asRecord, asString, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import {
  claimTask,
  createAssignedTask,
  expectToolOk,
  registerLead,
  registerWorker,
  retireAgent,
} from "./core-helpers";

export const workerWriteGates: Scenario = {
  name: "worker-write-gates",
  order: 353,
  async run(ctx) {
    const worker = await registerWorker(ctx, "write-worker");
    const lead = await registerLead(ctx, "write-lead");
    const mint = async (agentId: string) => {
      const res = await ctx.api("POST", `/api/agents/${agentId}/token`, { body: {} });
      expectStatus(res, [200], "mint agent token");
      return asString(asRecord(res.json).plaintext, "token");
    };
    const definition = {
      nodes: [{ id: "done", type: "notify", config: { channel: "swarm", template: "done" } }],
    };
    const workflow = { definition, name: `gate-${ctx.nonce}` };
    const schedule = {
      name: `gate-${ctx.nonce}`,
      cronExpression: "0 3 1 1 *",
      taskTemplate: "check",
    };
    const make = async (path: string, body: Record<string, unknown>) => {
      const res = await ctx.api("POST", path, { body });
      expectStatus(res, [201], "operator creates target");
      return asString(asRecord(res.json).id, "target id");
    };
    const wf = await make("/api/workflows", workflow);
    const sc = await make("/api/schedules", schedule);
    try {
      for (const apiKey of [await mint(worker), undefined]) {
        const conn = await ctx.connectMcp(worker, { apiKey });
        try {
          for (const [method, path, body, tool, args] of [
            ["POST", "/api/workflows", workflow, "create-workflow", workflow],
            [
              "PUT",
              `/api/workflows/${wf}`,
              { name: "edited" },
              "update-workflow",
              { id: wf, name: "edited" },
            ],
            [
              "PATCH",
              `/api/workflows/${wf}`,
              { update: [] },
              "patch-workflow",
              { id: wf, update: [] },
            ],
            [
              "PATCH",
              `/api/workflows/${wf}/nodes/done`,
              { label: "edited" },
              "patch-workflow-node",
              { id: wf, nodeId: "done", label: "edited" },
            ],
            ["DELETE", `/api/workflows/${wf}`, undefined, "delete-workflow", { id: wf }],
            ["POST", "/api/schedules", schedule, "create-schedule", schedule],
            [
              "PUT",
              `/api/schedules/${sc}`,
              { enabled: false },
              "update-schedule",
              { scheduleId: sc, enabled: false },
            ],
            [
              "PATCH",
              `/api/schedules/${sc}`,
              { enabled: false },
              "patch-schedule",
              { scheduleId: sc, enabled: false },
            ],
            ["DELETE", `/api/schedules/${sc}`, undefined, "delete-schedule", { scheduleId: sc }],
          ] as const) {
            expectStatus(
              await ctx.api(method, path, { agentId: worker, apiKey, body }),
              [403],
              tool,
            );
            const result = await conn.callTool(tool, args);
            expect(
              result.isError === true && JSON.stringify(result.content).includes("requires"),
              `worker denial for ${tool}: ${JSON.stringify(result.content)}`,
            );
          }
        } finally {
          await conn.close();
        }
      }
      for (const agentId of [lead, undefined, crypto.randomUUID()]) {
        for (const [path, tool, body, field] of [
          ["/api/workflows", "create-workflow", workflow, "workflow"],
          ["/api/schedules", "create-schedule", schedule, "schedule"],
        ] as const) {
          const args = { ...body, name: crypto.randomUUID() };
          const res = await ctx.api("POST", path, { agentId, body: args });
          expectStatus(res, [201], `HTTP ${tool}`);
          await ctx.api("DELETE", `${path}/${asString(asRecord(res.json).id, "id")}`);
          // The SDK bridge invokes the MCP tool for system runs without a registered agent.
          const bridge = await ctx.api("POST", "/api/mcp-bridge", {
            agentId,
            body: { tool, args },
          });
          expectStatus(bridge, [200], tool);
          const data = asRecord(bridge.json);
          expect(data.success === true, `${tool}: ${bridge.text}`);
          await ctx.api("DELETE", `${path}/${asString(asRecord(data[field]).id, "MCP id")}`);
        }
      }
      const taskId = await createAssignedTask(ctx, worker, "Check the next run");
      await claimTask(ctx, worker, taskId);
      const conn = await ctx.connectMcp(worker);
      try {
        const result = await expectToolOk(conn, "defer-task", {
          taskId,
          summary: "Waiting",
          note: "Check again",
          delayMs: 600000,
        });
        const scheduleId = asString(result.data.scheduleId, "deferral id");
        expectStatus(
          await ctx.api("PUT", `/api/schedules/${scheduleId}`, {
            agentId: worker,
            body: { description: "later" },
          }),
          [200],
          "owner edits deferral",
        );
        expectStatus(
          await ctx.api("PATCH", `/api/schedules/${scheduleId}`, {
            agentId: worker,
            body: { targetType: "workflow", workflowId: wf },
          }),
          [403],
          "owner cannot convert a deferral to a workflow schedule",
        );
        const conversion = await conn.callTool("update-schedule", { scheduleId, taskType: "work" });
        expect(conversion.isError === true, "owner cannot convert a deferral to an ordinary task");
        await expectToolOk(conn, "patch-schedule", { scheduleId, description: "updated" });
        await expectToolOk(conn, "delete-schedule", { scheduleId });
      } finally {
        await conn.close();
      }
    } finally {
      await ctx.api("DELETE", `/api/workflows/${wf}`);
      await ctx.api("DELETE", `/api/schedules/${sc}`);
      await retireAgent(ctx, lead);
      await retireAgent(ctx, worker);
    }
  },
};
