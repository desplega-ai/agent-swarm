import { asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import {
  claimTask,
  createAssignedTask,
  createUser,
  expectToolOk,
  registerLead,
  registerWorker,
  retireAgent,
} from "./core-helpers";

async function checkLeadDeferrals(ctx: ScenarioContext, lead: string, worker: string) {
  const leadMcp = await ctx.connectMcp(lead);
  try {
    for (const owner of [lead, worker]) {
      const ownerMcp = owner === lead ? leadMcp : await ctx.connectMcp(owner);
      try {
        for (const transport of ["http", "mcp"]) {
          // Claim this fixture before the lead's pending worker follow-ups.
          const taskId = await createAssignedTask(ctx, owner, "Check lead deferral management", {
            priority: owner === lead ? 100 : 50,
          });
          await claimTask(ctx, owner, taskId);
          const deferred = await expectToolOk(ownerMcp, "defer-task", {
            taskId,
            summary: "Waiting",
            note: "Check again",
            delayMs: 600000,
          });
          const scheduleId = asString(deferred.data.scheduleId, "deferral id");
          const path = `/api/schedules/${scheduleId}`;
          const changes =
            owner === lead
              ? [
                  { description: "deferred by lead" },
                  { targetAgentId: worker },
                  { targetAgentId: null },
                  { targetAgentId: lead },
                ]
              : [{ description: "worker deferral edited by lead" }];
          for (const change of changes) {
            if (transport === "http") {
              expectStatus(
                await ctx.api("PATCH", path, { agentId: lead, body: change }),
                [200],
                "lead edits deferral",
              );
            } else {
              await expectToolOk(leadMcp, "patch-schedule", { scheduleId, ...change });
            }
            const read = await ctx.api("GET", path);
            expectStatus(read, [200], "read edited deferral");
            const row = asRecord(read.json);
            for (const [field, value] of Object.entries(change)) {
              expect((row[field] ?? null) === value, `lead's ${transport} edit persisted ${field}`);
            }
          }
          if (transport === "http") {
            expectStatus(
              await ctx.api("DELETE", path, { agentId: lead }),
              [200],
              "lead deletes deferral",
            );
          } else {
            await expectToolOk(leadMcp, "delete-schedule", { scheduleId });
          }
          expectStatus(await ctx.api("GET", path), [404], "deleted deferral is gone");
        }
      } finally {
        if (owner !== lead) await ownerMcp.close();
      }
    }
  } finally {
    await leadMcp.close();
  }
}

async function checkRestrictedScheduleTargets(
  ctx: ScenarioContext,
  owner: string,
  otherWorker: string,
) {
  // With RESTRICT_WORKER_WRITES on, HTTP schedule updates resolve the caller through
  // writePrincipal for both the restricted-write gate and the target-owner check.
  // The operator key with an unregistered X-Agent-ID stays the operator and may
  // retarget another agent's schedule, while a registered worker is refused.
  const initialTemplate = "owner-initial-template";
  const cases = [
    {
      label: "unregistered X-Agent-ID with operator key",
      agentId: crypto.randomUUID(),
      nextTemplate: "unregistered-operator-edit",
      expectedStatus: 200,
      expectedTemplate: "unregistered-operator-edit",
    },
    {
      label: "registered worker X-Agent-ID with operator key",
      agentId: otherWorker,
      nextTemplate: "registered-worker-edit",
      expectedStatus: 403,
      expectedTemplate: initialTemplate,
    },
    {
      label: "operator key with no X-Agent-ID",
      agentId: undefined,
      nextTemplate: "operator-baseline-edit",
      expectedStatus: 200,
      expectedTemplate: "operator-baseline-edit",
    },
  ] as const;

  for (const item of cases) {
    const created = await ctx.api("POST", "/api/schedules", {
      agentId: owner,
      body: {
        name: `target-gate-${crypto.randomUUID()}`,
        cronExpression: "0 3 1 1 *",
        taskTemplate: initialTemplate,
      },
    });
    expectStatus(created, [201], `owner creates schedule for ${item.label}`);
    const createdRow = asRecord(created.json);
    expect(createdRow.createdByAgentId === owner, "schedule is owned by registered agent A");
    const scheduleId = asString(createdRow.id, "schedule id");
    const path = `/api/schedules/${scheduleId}`;
    try {
      expectStatus(
        await ctx.api("PUT", path, {
          agentId: item.agentId,
          body: { taskTemplate: item.nextTemplate },
        }),
        [item.expectedStatus],
        `PUT schedule target with ${item.label}`,
      );
      const read = await ctx.api("GET", path);
      expectStatus(read, [200], `read schedule after ${item.label}`);
      const stored = asRecord(read.json).taskTemplate;
      expect(
        stored === item.expectedTemplate,
        `${item.label}: expected stored taskTemplate "${item.expectedTemplate}", got "${String(stored)}"`,
      );
    } finally {
      await ctx.api("DELETE", path);
    }
  }
}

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
    const other = await registerWorker(ctx, "other-write-worker");
    const admin = await createUser(ctx, "write-settings-admin");
    const token = await ctx.api("POST", `/api/users/${admin}/mcp-tokens`, {
      body: { label: "worker write restrictions" },
    });
    expectStatus(token, [200], "mint configuration admin token");
    const apiKey = asString(asRecord(token.json).plaintext, "admin token");
    const key = "RESTRICT_WORKER_WRITES";
    const setRestriction = async (restricted: boolean) => {
      const write = await ctx.api("PUT", "/api/config", {
        apiKey,
        body: { scope: "global", key, value: String(restricted) },
      });
      expectStatus(write, [200], `set ${key} to ${restricted}`);
      const ready = await pollUntil(
        async () => {
          const probe = await ctx.api("PUT", `/api/workflows/${wf}`, {
            agentId: worker,
            body: { description: "worker mode probe" },
          });
          return probe.status === (restricted ? 403 : 200);
        },
        10000,
        100,
      );
      expect(ready, `the debounced reload applied ${restricted}`);
      return asString(asRecord(write.json).id, "setting id");
    };
    try {
      expectStatus(
        await ctx.api("PUT", "/api/config", {
          apiKey,
          body: { scope: "global", key, value: "invalid" },
        }),
        [400],
        "the setting accepts only boolean values",
      );
      // `taskType` is free text. A recurring schedule that a worker labels "deferred" while
      // unrestricted is not a deferral, and gets no exception once the restriction is on.
      const labelled = await ctx.api("POST", "/api/schedules", {
        agentId: worker,
        body: {
          ...schedule,
          name: `labelled-${ctx.nonce}`,
          taskType: "deferred",
          targetAgentId: worker,
        },
      });
      expectStatus(labelled, [201], "a worker creates a schedule while unrestricted");
      const labelledId = asString(asRecord(labelled.json).id, "labelled schedule id");
      const settingId = await setRestriction(true);
      await checkLeadDeferrals(ctx, lead, worker);
      expectStatus(
        await ctx.api("PATCH", `/api/schedules/${labelledId}`, {
          agentId: worker,
          body: { description: "still mine" },
        }),
        [403],
        "a recurring schedule labelled deferred is not a deferral",
      );
      expectStatus(await ctx.api("DELETE", `/api/schedules/${labelledId}`), [200, 204], "cleanup");
      // An extension install creates a workflow, a schedule and a skill.
      expectStatus(
        await ctx.api("POST", "/api/extensions/install", {
          agentId: worker,
          body: { template: "task-digest" },
        }),
        [403],
        "a worker cannot install an extension",
      );
      // A page is agent-authored code. Its writes count as its owner's, whoever views it.
      const page = await ctx.api("POST", "/api/pages", {
        agentId: worker,
        body: {
          slug: `gate-page-${ctx.nonce}`,
          title: "Gate page",
          body: "<p>hi</p>",
          contentType: "text/html",
          authMode: "authed",
        },
      });
      expectStatus(page, [201], "a worker creates a page");
      const pageId = asString(asRecord(page.json).id, "page id");
      try {
        const launch = await ctx.api("POST", `/api/pages/${pageId}/launch`, { agentId: worker });
        expectStatus(launch, [204], "an operator viewer launches the page");
        const cookie =
          (launch.headers.getSetCookie?.()[0] ?? launch.headers.get("set-cookie") ?? "").split(
            ";",
          )[0] ?? "";
        const pageSession = {
          apiKey: null,
          headers: { Cookie: cookie, "X-Swarm-Page-Id": pageId },
        } as const;
        for (const [path, body] of [
          ["/@swarm/api/workflows", { ...workflow, name: `gate-page-${ctx.nonce}` }],
          ["/@swarm/api/schedules", { ...schedule, name: `gate-page-${ctx.nonce}` }],
        ] as const) {
          expectStatus(
            await ctx.api("POST", path, { ...pageSession, body }),
            [403],
            `a worker's page cannot write through its viewer: ${path}`,
          );
        }
      } finally {
        await ctx.api("DELETE", `/api/pages/${pageId}`, { agentId: worker });
      }
      expectStatus(
        await ctx.api("POST", "/api/memory/index", {
          agentId: worker,
          body: {
            agentId: other,
            content: "Ownership check",
            scope: "agent",
            source: "manual",
            name: "ownership",
          },
        }),
        [403],
        "memory indexing checks the target owner",
      );
      const skillBody = (ownerAgentId: string) => ({
        ownerAgentId,
        content: `---\nname: gate-${ownerAgentId}\ndescription: Ownership check\n---\nCheck ownership.`,
      });
      expectStatus(
        await ctx.api("POST", "/api/skills", { agentId: worker, body: skillBody(other) }),
        [403],
        "a worker cannot create a skill for another owner",
      );
      const skillIds: string[] = [];
      try {
        for (const agentId of [worker, other]) {
          const created = await ctx.api("POST", "/api/skills", {
            agentId,
            body: skillBody(agentId),
          });
          expectStatus(created, [201], "the owner creates a skill");
          const skillId = asString(asRecord(asRecord(created.json).skill).id, "skill id");
          skillIds.push(skillId);
          const body = agentId === worker ? { scope: "swarm" } : { description: "foreign edit" };
          expectStatus(
            await ctx.api("PUT", `/api/skills/${skillId}`, { agentId: worker, body }),
            [403],
            "skill owner and promotion rules apply",
          );
        }
        expectStatus(
          await ctx.api("PUT", `/api/skills/${skillIds[0]}`, {
            agentId: worker,
            body: { systemDefault: 0 },
          }),
          [400],
          "restricted skill updates validate systemDefault as a boolean",
        );
        const foreign = `/api/skills/${skillIds[1]}`;
        for (const [method, path, body] of [
          ["DELETE", foreign, undefined],
          ["PUT", `${foreign}/files/readme.md`, { content: "checked" }],
          ["POST", "/api/skills/sync-remote", { skillId: skillIds[1] }],
          ["POST", "/api/skills/sync-remote", {}],
          // A worker manages skill installs for itself only.
          ["POST", `/api/skills/${skillIds[0]}/install`, { agentId: other }],
          ["DELETE", `/api/skills/${skillIds[0]}/install/${other}`, undefined],
        ] as const) {
          expectStatus(await ctx.api(method, path, { agentId: worker, body }), [403], path);
        }
        expectStatus(
          await ctx.api("POST", `/api/skills/${skillIds[0]}/install`, {
            agentId: worker,
            body: { agentId: worker },
          }),
          [200],
          "a worker installs its own skill for itself",
        );
        expectStatus(
          await ctx.api("DELETE", `/api/skills/${skillIds[0]}/install/${worker}`, {
            agentId: worker,
          }),
          [200, 204],
          "a worker uninstalls its own skill from itself",
        );
        expectStatus(
          await ctx.api("DELETE", `/api/schedules/${crypto.randomUUID()}`, { agentId: worker }),
          [404],
          "a restricted delete of a missing schedule is a 404, not a 403",
        );
        const connection = await ctx.connectMcp(worker);
        try {
          for (const args of [{ skillId: skillIds[1] }, {}]) {
            const result = await connection.callTool("skill-sync-remote", args);
            expect(
              result.isError === true && asRecord(result.structuredContent).success === false,
              "foreign and bulk remote sync require a lead",
            );
          }
        } finally {
          await connection.close();
        }
      } finally {
        for (const skillId of skillIds) await ctx.api("DELETE", `/api/skills/${skillId}`);
      }
      for (const agentId of [worker, lead]) {
        const change = { scope: "global", key, value: "false" };
        expectStatus(
          await ctx.api("PUT", "/api/config", { agentId, body: change }),
          [403],
          "agent sets mode",
        );
        expectStatus(
          await ctx.api("DELETE", `/api/config/${settingId}`, { agentId }),
          [403],
          "agent deletes mode",
        );
        const config = await ctx.connectMcp(agentId);
        try {
          expect(
            (await config.callTool("set-config", change)).isError === true,
            "agent cannot set mode through MCP",
          );
          expect(
            (await config.callTool("delete-config", { id: settingId })).isError === true,
            "agent cannot delete mode through MCP",
          );
        } finally {
          await config.close();
        }
      }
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
              result.isError === true &&
                asRecord(result.structuredContent).nudge?.toString().includes("exact tool call"),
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
          const httpId = asString(asRecord(res.json).id, "HTTP id");
          expectStatus(
            await ctx.api("PUT", `${path}/${httpId}`, { agentId, body: { description: "edited" } }),
            [200],
            "authorized HTTP update",
          );
          expectStatus(
            await ctx.api("DELETE", `${path}/${httpId}`, { agentId }),
            [field === "workflow" ? 204 : 200],
            "authorized HTTP delete",
          );
          // The SDK bridge invokes the MCP tool for system runs without a registered agent.
          const bridge = await ctx.api("POST", "/api/mcp-bridge", {
            agentId,
            body: { tool, args },
          });
          expectStatus(bridge, [200], tool);
          const data = asRecord(bridge.json);
          expect(data.success === true, `${tool}: ${bridge.text}`);
          const id = asString(asRecord(data[field]).id, "MCP id");
          const target = field === "workflow" ? { id } : { scheduleId: id };
          for (const action of ["update", "delete"]) {
            const result = await ctx.api("POST", "/api/mcp-bridge", {
              agentId,
              body: {
                tool: `${action}-${field}`,
                args: action === "update" ? { ...target, description: "edited" } : target,
              },
            });
            expectStatus(result, [200], `authorized MCP ${action}`);
            expect(
              asRecord(result.json).success === true,
              `authorized ${action}-${field} succeeded: ${result.text}`,
            );
          }
        }
      }
      await checkRestrictedScheduleTargets(ctx, lead, other);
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
        // A deferral must keep waking the worker that deferred: no reassignment, no clearing.
        for (const targetAgentId of [other, null]) {
          expectStatus(
            await ctx.api("PATCH", `/api/schedules/${scheduleId}`, {
              agentId: worker,
              body: { targetAgentId },
            }),
            [403],
            `owner cannot ${targetAgentId ? "reassign" : "clear"} the deferral's assignee over HTTP`,
          );
          const moved = await conn.callTool("patch-schedule", { scheduleId, targetAgentId });
          expect(
            moved.isError === true,
            `owner cannot ${targetAgentId ? "reassign" : "clear"} the deferral's assignee over MCP`,
          );
        }
        expectStatus(
          await ctx.api("PATCH", `/api/schedules/${scheduleId}`, {
            agentId: worker,
            body: { targetAgentId: worker },
          }),
          [200],
          "owner may restate itself as the deferral's assignee",
        );
        const stranger = await ctx.connectMcp(other);
        try {
          for (const method of ["PATCH", "DELETE"]) {
            const body = method === "PATCH" ? { description: "foreign edit" } : undefined;
            expectStatus(
              await ctx.api(method, `/api/schedules/${scheduleId}`, { agentId: other, body }),
              [403],
              "another worker cannot manage the deferral",
            );
            const result = await stranger.callTool(
              method === "PATCH" ? "patch-schedule" : "delete-schedule",
              { scheduleId, ...body },
            );
            expect(result.isError === true, "MCP refuses another worker's deferral write");
          }
        } finally {
          await stranger.close();
        }
        await expectToolOk(conn, "patch-schedule", { scheduleId, description: "updated" });
        await expectToolOk(conn, "delete-schedule", { scheduleId });
      } finally {
        await conn.close();
      }
    } finally {
      await setRestriction(false);
      await checkLeadDeferrals(ctx, lead, worker);
      for (const [tool, args] of [
        ["create-workflow", workflow],
        ["create-schedule", schedule],
        ["patch-schedule", { scheduleId: sc, enabled: false }],
        ["update-schedule", { scheduleId: sc, enabled: false }],
        ["delete-schedule", { scheduleId: sc }],
      ] as const) {
        const res = await ctx.api("POST", "/api/mcp-bridge", { body: { tool, args } });
        const result = asRecord(res.json);
        const message =
          tool === "create-workflow"
            ? "Agent ID required."
            : 'Agent ID not found. Set the "X-Agent-ID" header.';
        expect(
          result.success === false && result.message === message,
          `legacy missing ID error for ${tool}`,
        );
      }
      const allowed = await ctx.connectMcp(worker);
      try {
        await expectToolOk(allowed, "update-workflow", { id: wf, description: "worker edit" });
        await expectToolOk(allowed, "update-schedule", {
          scheduleId: sc,
          description: "worker edit",
        });
      } finally {
        await allowed.close();
      }
      await retireAgent(ctx, other);
      await ctx.api("DELETE", `/api/workflows/${wf}`);
      await ctx.api("DELETE", `/api/schedules/${sc}`);
      await retireAgent(ctx, lead);
      await retireAgent(ctx, worker);
    }
  },
};
