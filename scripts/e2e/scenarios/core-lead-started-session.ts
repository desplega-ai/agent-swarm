import { asRecord, asRecords, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import {
  asUser,
  cancelQuietly,
  claimTask,
  createAssignedTask,
  createUser,
  expectToolError,
  expectToolOk,
  registerLead,
  registerWorker,
  retireAgent,
} from "./core-helpers";

export const coreLeadStartedSession: Scenario = {
  name: "core-lead-started-session",
  order: 243,
  async run(ctx) {
    const owner = await createUser(ctx, "lead-session-owner");
    const stranger = await createUser(ctx, "lead-session-stranger");
    const leadId = await registerLead(ctx, "start-session");
    const workerId = await registerWorker(ctx, "start-session");
    const key = `shared/lead-session-${ctx.nonce}/`;
    const output = "Here are two directions for the voice.";
    const cleanup: string[] = [];
    try {
      const callerId = await createAssignedTask(ctx, leadId, `Discuss the voice ${ctx.nonce}`, {
        source: "ui",
        key,
        requestedByUserId: owner,
      });
      cleanup.push(callerId);
      await claimTask(ctx, leadId, callerId);
      const args = { task: `Explore the voice ${ctx.nonce}`, key, leadOnly: true, startSession: true };
      const lead = await ctx.connectMcp(leadId, { headers: { "X-Source-Task-Id": callerId } });
      let rootId: string;
      try {
        const started = await expectToolOk(lead, "send-task", args);
        rootId = String(asRecord(started.data.task).id);
        cleanup.push(rootId);
        const delegation = await expectToolOk(lead, "send-task", {
          key,
          task: `Research voice examples ${ctx.nonce}`,
          agentId: workerId,
          routingReason: "skill",
          routingNote: "Research worker for voice examples.",
        });
        const child = asRecord(delegation.data.task);
        cleanup.push(String(child.id));
        expect(child.parentTaskId === callerId, "Ordinary send-task stopped inheriting its parent");
        await expectToolOk(lead, "store-progress", {
          taskId: callerId,
          status: "completed",
          output: "I started the new thread.",
        });
      } finally {
        await lead.close();
      }
      const worker = await ctx.connectMcp(workerId);
      try {
        await expectToolError(worker, "send-task", args, "Only Lead agents");
      } finally {
        await worker.close();
      }

      await claimTask(ctx, leadId, rootId);
      expectStatus(
        await ctx.api("POST", `/api/tasks/${rootId}/finish`, {
          agentId: leadId,
          body: { status: "completed", output },
        }),
        [200],
        "complete the Lead-started session",
      );

      const headers = asUser(owner);
      const listed = await ctx.api(
        "GET",
        `/api/sessions?scope=tree&groupKey=${encodeURIComponent(key)}&showSource=comb,ui`,
        { headers },
      );
      expectStatus(listed, [200], "list the use-case sessions with dashboard defaults");
      const item = asRecords(listed.json, "sessions").find(
        (entry) => asRecord(entry.root).id === rootId,
      );
      expect(item !== undefined, "The Lead-started thread is missing from the use-case list");
      const root = asRecord(item.root);
      expect(
        root.creatorAgentId === leadId && root.agentId === leadId && root.source === "mcp",
        "The root lost its Lead attribution or its MCP provenance",
      );
      expect(root.requestedByUserId === owner, "The Lead-started thread lost its session owner");

      const tree = await ctx.api("GET", "/api/session-tree?showSource=comb,ui", { headers });
      expectStatus(tree, [200], "read the use-case tree");
      expect(
        asRecords(tree.json, "groups").some((group) => group.key === key && group.total === 2),
        "The tree does not count both sessions in the use case",
      );
      expectStatus(
        await ctx.api("GET", `/api/sessions/${rootId}`, { headers: asUser(stranger) }),
        [403],
        "keep the Lead-started thread private to its requester",
      );

      const reply = await ctx.api("POST", "/api/tasks", {
        headers,
        body: {
          task: `Let's use the first direction ${ctx.nonce}`,
          source: "ui",
          parentTaskId: rootId,
        },
      });
      expectStatus(reply, [201], "reply to the Lead-started thread");
      const replyId = String(asRecord(reply.json).id);
      cleanup.push(replyId);
      const detail = await ctx.api("GET", `/api/sessions/${rootId}`, { headers });
      expectStatus(detail, [200], "read the Lead-started session and reply");
      expect(
        asRecord(asRecord(detail.json).root).output === output,
        "The Lead's output is missing",
      );
      expect(
        asRecords(detail.json, "chain").some(
          (task) => task.id === replyId && task.parentTaskId === rootId,
        ),
        "The human reply did not continue the Lead-started thread",
      );
    } finally {
      for (const id of cleanup.reverse()) await cancelQuietly(ctx, id);
      await retireAgent(ctx, leadId);
      await retireAgent(ctx, workerId);
    }
  },
};
