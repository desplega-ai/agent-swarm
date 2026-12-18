// `status: "backlog"` on create (REST `POST /api/tasks` and MCP `send-task`) parks an ownerless
// task that no pool claimer can take until `from_backlog` moves it to the pool.
import { asRecord, expect, expectStatus } from "../http";
import type { McpConnection } from "../mcp";
import type { Scenario } from "../run";
import {
  cancelQuietly,
  createAssignedTask,
  expectToolError,
  expectToolOk,
  readTask,
  registerLead,
  registerWorker,
  retireAgent,
} from "./core-helpers";

export const taskCreateBacklog: Scenario = {
  name: "task-create-backlog",
  order: 236,
  async run(ctx) {
    // A live lead proves REST skips its Lead default and MCP skips the parent auto-route.
    const leadId = await registerLead(ctx, "backlog");
    const workerId = await registerWorker(ctx, "backlog-claimer");
    const cleanup: string[] = [];
    const conns: McpConnection[] = [];
    let configId: string | undefined;
    let extensionId: string | undefined;
    let targetId: string | undefined;
    try {
      const rest = await ctx.api("POST", "/api/tasks", {
        body: { task: `rest backlog ${ctx.nonce}`, status: "backlog", source: "api" },
      });
      expectStatus(rest, [201], "create a backlog task over REST");
      const restTask = asRecord(rest.json);
      cleanup.push(String(restTask.id));
      expect(restTask.status === "backlog", `REST task status is ${String(restTask.status)}`);
      expect(!restTask.agentId, `REST backlog task got owner ${String(restTask.agentId)}`);

      expectStatus(
        await ctx.api("POST", "/api/tasks", {
          body: {
            task: `rest owned backlog ${ctx.nonce}`,
            status: "backlog",
            agentId: workerId,
            routingReason: "human_pinned",
          },
        }),
        [400],
        "reject a backlog task with an owner over REST",
      );

      // Sent from the lead's own task: without backlog, send-task routes the child to the lead.
      const leadTaskId = await createAssignedTask(ctx, leadId, `backlog parent ${ctx.nonce}`);
      cleanup.push(leadTaskId);
      const leadConn = await ctx.connectMcp(leadId, {
        headers: { "X-Source-Task-ID": leadTaskId },
      });
      conns.push(leadConn);
      const sent = await expectToolOk(leadConn, "send-task", {
        task: `mcp backlog ${ctx.nonce}`,
        status: "backlog",
      });
      const mcpTask = asRecord(sent.data.task);
      const mcpTaskId = String(mcpTask.id);
      cleanup.push(mcpTaskId);
      expect(mcpTask.status === "backlog", `MCP task status is ${String(mcpTask.status)}`);
      expect(!mcpTask.agentId, `MCP backlog task got owner ${String(mcpTask.agentId)}`);
      expect(mcpTask.parentTaskId === leadTaskId, "MCP backlog task lost its parent");

      await expectToolError(
        leadConn,
        "send-task",
        {
          task: `mcp owned backlog ${ctx.nonce}`,
          status: "backlog",
          agentId: workerId,
          routingReason: "skill",
          routingNote: "backlog owner must be rejected",
        },
        "status 'backlog'",
      );

      // Pool claimers never get a backlog task.
      const workerConn = await ctx.connectMcp(workerId);
      conns.push(workerConn);
      for (const taskId of [String(restTask.id), mcpTaskId]) {
        await expectToolError(
          workerConn,
          "task-action",
          { action: "claim", taskId },
          "is not unassigned (status: backlog)",
        );
        const after = await readTask(ctx, taskId);
        expect(after.status === "backlog", `Task ${taskId} left backlog: ${String(after.status)}`);
      }

      // Moved to the pool, the same task is claimable.
      await expectToolOk(leadConn, "task-action", { action: "from_backlog", taskId: mcpTaskId });
      await expectToolOk(workerConn, "task-action", { action: "claim", taskId: mcpTaskId });
      expect(
        (await readTask(ctx, mcpTaskId)).agentId === workerId,
        "Worker did not claim the task after from_backlog",
      );

      // A pre.task.create rewrite cannot give a backlog task an owner or an offer on either API;
      // a harmless rewrite still lands in the backlog.
      const ownerTag = `backlog-owner-${ctx.nonce}`;
      const offerTag = `backlog-offer-${ctx.nonce}`;
      const tagsTag = `backlog-tags-${ctx.nonce}`;
      // In-place edits of event.options with no modify() must not reach the created task.
      const inPlaceOwnerTag = `backlog-inplace-owner-${ctx.nonce}`;
      const inPlaceOfferTag = `backlog-inplace-offer-${ctx.nonce}`;
      // An idle target, so a leaked rewrite saves instead of tripping the claimer's capacity.
      targetId = await registerWorker(ctx, "backlog-rewrite-target");
      const flag = await ctx.api("PUT", "/api/config", {
        body: {
          scope: "global",
          key: "EXTENSION_ALLOW_INLINE_INSTALL",
          value: "true",
          isSecret: false,
        },
      });
      expectStatus(flag, [200, 201], "allow inline extension install");
      configId = String(asRecord(flag.json).id ?? "");
      const hooks = `import { modify, type SwarmExtension } from "swarm-extension";
const extension: SwarmExtension = (api) => {
  api.on("pre.task.create", (event) => {
    if (event.description.includes(${JSON.stringify(ownerTag)})) {
      return modify({ agentId: ${JSON.stringify(targetId)} });
    }
    if (event.description.includes(${JSON.stringify(offerTag)})) {
      return modify({ offeredTo: ${JSON.stringify(targetId)} });
    }
    if (event.description.includes(${JSON.stringify(tagsTag)})) {
      return modify({ tags: [${JSON.stringify(tagsTag)}] });
    }
    const options = event.options as { agentId?: string; offeredTo?: string };
    if (event.description.includes(${JSON.stringify(inPlaceOwnerTag)})) {
      options.agentId = ${JSON.stringify(targetId)};
    }
    if (event.description.includes(${JSON.stringify(inPlaceOfferTag)})) {
      options.offeredTo = ${JSON.stringify(targetId)};
    }
  });
};
export default extension;
`;
      const installBody = {
        manifest: {
          name: `e2e-backlog-owner-${ctx.nonce}`.toLowerCase().replace(/[^a-z0-9-]/g, ""),
          description: "Backlog owner rewrite probe",
          version: "1.0.0",
          runtime: "api",
          assets: { hooks: "hooks.ts" },
        },
        files: { "hooks.ts": hooks },
      };
      let installed = await ctx.api("POST", "/api/extensions/install", { body: installBody });
      const installDeadline = Date.now() + 15_000;
      while (installed.status === 400 && Date.now() < installDeadline) {
        await Bun.sleep(500);
        installed = await ctx.api("POST", "/api/extensions/install", { body: installBody });
      }
      expectStatus(installed, [200], "install backlog owner extension");
      extensionId = String(asRecord(asRecord(installed.json).extension).id);
      expectStatus(
        await ctx.api("POST", `/api/extensions/${extensionId}/enable`),
        [200],
        "enable extension",
      );

      for (const tag of [ownerTag, offerTag]) {
        const restRewrite = await ctx.api("POST", "/api/tasks", {
          body: { task: `rest ${tag}`, status: "backlog", source: "api" },
        });
        if (restRewrite.status === 201) cleanup.push(String(asRecord(restRewrite.json).id));
        expectStatus(restRewrite, [422], `REST rejects a backlog owner rewrite (${tag})`);
        expect(
          String(asRecord(restRewrite.json).error).includes("backlog task cannot get"),
          `REST rewrite error: ${JSON.stringify(restRewrite.json)}`,
        );

        await expectToolError(
          leadConn,
          "send-task",
          // allowDuplicate: an owner rewrite would otherwise trip dedup against the claimed task.
          { task: `mcp ${tag}`, status: "backlog", allowDuplicate: true },
          "backlog task cannot get",
        );
      }

      const restTags = await ctx.api("POST", "/api/tasks", {
        body: { task: `rest ${tagsTag}`, status: "backlog", source: "api" },
      });
      expectStatus(restTags, [201], "REST keeps a harmless rewrite of a backlog task");
      const restTagged = asRecord(restTags.json);
      cleanup.push(String(restTagged.id));
      const mcpTags = await expectToolOk(leadConn, "send-task", {
        task: `mcp ${tagsTag}`,
        status: "backlog",
      });
      const mcpTagged = asRecord(mcpTags.data.task);
      cleanup.push(String(mcpTagged.id));
      for (const tagged of [restTagged, mcpTagged]) {
        const stored = await readTask(ctx, String(tagged.id));
        expect(
          stored.status === "backlog" &&
            !stored.agentId &&
            Array.isArray(stored.tags) &&
            stored.tags.includes(tagsTag),
          `harmless rewrite lost the backlog: ${JSON.stringify(stored)}`,
        );
      }

      for (const tag of [inPlaceOwnerTag, inPlaceOfferTag]) {
        const restInPlace = await ctx.api("POST", "/api/tasks", {
          body: { task: `rest ${tag}`, status: "backlog", source: "api" },
        });
        expectStatus(restInPlace, [201], `REST create with an in-place hook edit (${tag})`);
        const restCreated = asRecord(restInPlace.json);
        cleanup.push(String(restCreated.id));
        const mcpInPlace = await expectToolOk(leadConn, "send-task", {
          task: `mcp ${tag}`,
          status: "backlog",
          allowDuplicate: true,
        });
        const mcpCreated = asRecord(mcpInPlace.data.task);
        cleanup.push(String(mcpCreated.id));
        for (const created of [restCreated, mcpCreated]) {
          const stored = await readTask(ctx, String(created.id));
          expect(
            stored.status === "backlog" && !stored.agentId && !stored.offeredTo,
            `in-place hook edit leaked into a backlog task: ${JSON.stringify(stored)}`,
          );
        }
      }
    } finally {
      if (extensionId) {
        await ctx.api("POST", `/api/extensions/${extensionId}/disable`);
        await ctx.api("DELETE", `/api/extensions/${extensionId}`);
      }
      if (configId) await ctx.api("DELETE", `/api/config/${configId}`);
      for (const conn of conns) await conn.close();
      for (const taskId of cleanup) await cancelQuietly(ctx, taskId);
      await retireAgent(ctx, leadId);
      if (targetId) await retireAgent(ctx, targetId);
    }
  },
};
