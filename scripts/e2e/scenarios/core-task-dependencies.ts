import { asRecord, asRecords, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import {
  cancelQuietly,
  claimTask,
  createAssignedTask,
  expectToolError,
  expectToolOk,
  listOf,
  readTask,
  registerWorker,
  retireAgent,
  withMcp,
} from "./core-helpers";

const GHOST_TASK_ID = "00000000-0000-4000-8000-00000000deed";

async function pollOnce(
  ctx: ScenarioContext,
  agentId: string,
): Promise<Record<string, unknown> | null> {
  const response = await ctx.api("GET", "/api/poll", { agentId });
  expectStatus(response, [200], `poll as ${agentId}`);
  const trigger = asRecord(response.json).trigger;
  return trigger && typeof trigger === "object" ? asRecord(trigger) : null;
}

export const coreTaskDependencies: Scenario = {
  name: "core-task-dependencies",
  order: 226,
  async run(ctx) {
    const creatorId = await registerWorker(ctx, "dep-creator", { maxTasks: 4 });
    const holderId = await registerWorker(ctx, "dep-holder", { maxTasks: 4 });
    const workerId = await registerWorker(ctx, "dep-worker", { maxTasks: 2 });
    const cleanup: string[] = [];

    const createPoolTask = async (
      conn: Parameters<typeof expectToolOk>[0],
      task: string,
      extra: Record<string, unknown> = {},
    ): Promise<string> => {
      const outcome = await expectToolOk(conn, "task-action", {
        action: "create",
        task,
        ...extra,
      });
      const id = String(asRecord(outcome.data.task).id);
      cleanup.push(id);
      return id;
    };

    try {
      await withMcp(ctx, creatorId, async (creator) => {
        await withMcp(ctx, holderId, async (holder) => {
          await withMcp(ctx, workerId, async (worker) => {
            // 1. Creation-time dependsOn validation across REST, send-task, and task-action.
            const restMissing = await ctx.api("POST", "/api/tasks", {
              body: {
                task: `rest missing dep ${ctx.nonce}`,
                agentId: holderId,
                routingReason: "human_pinned",
                dependsOn: [GHOST_TASK_ID],
              },
            });
            expectStatus(restMissing, [400], "POST /api/tasks rejects unknown dependsOn");
            expect(
              String(asRecord(restMissing.json).error).includes("not found"),
              `unexpected REST error: ${restMissing.text}`,
            );

            await expectToolError(
              creator,
              "send-task",
              {
                agentId: holderId,
                routingReason: "skill",
                routingNote: "testing missing dep validation",
                task: `send-task missing dep ${ctx.nonce}`,
                dependsOn: [GHOST_TASK_ID],
              },
              "not found",
            );

            await expectToolError(
              creator,
              "task-action",
              {
                action: "create",
                task: `task-action missing dep ${ctx.nonce}`,
                dependsOn: [GHOST_TASK_ID],
              },
              "not found",
            );

            // Reject already-failed prerequisites at creation time.
            const failedPrereq = await createAssignedTask(
              ctx,
              holderId,
              `failed prereq ${ctx.nonce}`,
            );
            cleanup.push(failedPrereq);
            await claimTask(ctx, holderId, failedPrereq);
            await expectToolOk(holder, "store-progress", {
              taskId: failedPrereq,
              status: "failed",
              failureReason: `intentional failure ${ctx.nonce}`,
            });

            const restFailedDep = await ctx.api("POST", "/api/tasks", {
              body: {
                task: `rest failed dep ${ctx.nonce}`,
                agentId: holderId,
                routingReason: "human_pinned",
                dependsOn: [failedPrereq],
              },
            });
            expectStatus(restFailedDep, [400], "POST /api/tasks rejects failed dependsOn");
            expect(
              String(asRecord(restFailedDep.json).error).includes("Cannot depend on failed task"),
              `unexpected REST failed-dep error: ${restFailedDep.text}`,
            );

            await expectToolError(
              creator,
              "send-task",
              {
                agentId: holderId,
                routingReason: "skill",
                routingNote: "testing failed dep validation",
                task: `send-task failed dep ${ctx.nonce}`,
                dependsOn: [failedPrereq],
              },
              "Cannot depend on failed task",
            );

            await expectToolError(
              creator,
              "task-action",
              {
                action: "create",
                task: `task-action failed dep ${ctx.nonce}`,
                dependsOn: [failedPrereq],
              },
              "Cannot depend on failed task",
            );

            // Reject already-cancelled prerequisites at creation time.
            const cancelledPrereq = await createAssignedTask(
              ctx,
              holderId,
              `cancelled prereq ${ctx.nonce}`,
            );
            cleanup.push(cancelledPrereq);
            expectStatus(
              await ctx.api("POST", `/api/tasks/${cancelledPrereq}/cancel`, {
                body: { reason: "cancelled for dep test" },
              }),
              [200],
              "cancel prerequisite",
            );

            const restCancelledDep = await ctx.api("POST", "/api/tasks", {
              body: {
                task: `rest cancelled dep ${ctx.nonce}`,
                agentId: holderId,
                routingReason: "human_pinned",
                dependsOn: [cancelledPrereq],
              },
            });
            expectStatus(restCancelledDep, [400], "POST /api/tasks rejects cancelled dependsOn");
            expect(
              String(asRecord(restCancelledDep.json).error).includes(
                "Cannot depend on cancelled task",
              ),
              `unexpected REST cancelled-dep error: ${restCancelledDep.text}`,
            );

            await expectToolError(
              creator,
              "task-action",
              {
                action: "create",
                task: `task-action cancelled dep ${ctx.nonce}`,
                dependsOn: [cancelledPrereq],
              },
              "Cannot depend on cancelled task",
            );

            // 2. Pool auto-claim skips blocked unassigned tasks and claims ready work first.
            const openPrereq = await createAssignedTask(ctx, holderId, `open prereq ${ctx.nonce}`);
            cleanup.push(openPrereq);

            const blockedPoolId = await createPoolTask(creator, `blocked pool task ${ctx.nonce}`, {
              priority: 99,
              dependsOn: [openPrereq],
            });
            const readyPoolId = await createPoolTask(creator, `ready pool task ${ctx.nonce}`, {
              priority: 50,
            });

            // Direct task-action claim on blocked pool task is rejected.
            await expectToolError(
              worker,
              "task-action",
              { action: "claim", taskId: blockedPoolId },
              "unmet dependencies",
            );

            // Poll auto-claim skips higher-priority blockedPoolId and takes readyPoolId.
            const firstClaim = await pollOnce(ctx, workerId);
            expect(
              firstClaim?.type === "task_assigned" && firstClaim.taskId === readyPoolId,
              `expected poll auto-claim to take readyPoolId (${readyPoolId}), got ${JSON.stringify(firstClaim)}`,
            );
            expect(
              (await readTask(ctx, blockedPoolId)).status === "unassigned",
              "blockedPoolId must stay unassigned while prerequisite is open",
            );

            // Finish readyPoolId; next poll must return null while openPrereq is still unfinished.
            await expectToolOk(worker, "store-progress", {
              taskId: readyPoolId,
              status: "completed",
              output: `finished ${ctx.nonce}`,
            });
            const idlePoll = await pollOnce(ctx, workerId);
            expect(
              idlePoll === null,
              `expected idle poll while only blocked pool task remains, got ${JSON.stringify(idlePoll)}`,
            );
            expect(
              (await readTask(ctx, blockedPoolId)).status === "unassigned",
              "blockedPoolId must remain unassigned after idle poll",
            );

            // Mark openPrereq as skipped: skipped satisfies dependsOn, unblocking pool auto-claim.
            await claimTask(ctx, holderId, openPrereq);
            await expectToolOk(holder, "store-progress", {
              taskId: openPrereq,
              status: "skipped",
              failureReason: `skipped prereq ${ctx.nonce}`,
            });

            const unblockedClaim = await pollOnce(ctx, workerId);
            expect(
              unblockedClaim?.type === "task_assigned" && unblockedClaim.taskId === blockedPoolId,
              `expected poll auto-claim to take unblocked ${blockedPoolId} after skipped prereq, got ${JSON.stringify(unblockedClaim)}`,
            );
            await expectToolOk(worker, "store-progress", {
              taskId: blockedPoolId,
              status: "completed",
              output: `unblocked finished ${ctx.nonce}`,
            });

            // 3. readyOnly SQL pagination and total count accuracy (REST + MCP get-tasks).
            const pageTag = `ready-page-${ctx.nonce}`;
            const pageBlocker = await createAssignedTask(
              ctx,
              holderId,
              `ready page blocker ${ctx.nonce}`,
            );
            cleanup.push(pageBlocker);

            const readyItem1 = await createPoolTask(creator, `ready item 1 ${ctx.nonce}`, {
              tags: [pageTag],
              priority: 60,
            });
            // Skipped prerequisite is already satisfied at creation time and counts as ready.
            const readyItem2 = await createPoolTask(creator, `ready item 2 ${ctx.nonce}`, {
              tags: [pageTag],
              priority: 50,
              dependsOn: [openPrereq],
            });
            // Highest priority + newest lastUpdatedAt so unfiltered page 1 would pick it first.
            const blockedItem = await createPoolTask(creator, `blocked item ${ctx.nonce}`, {
              tags: [pageTag],
              priority: 100,
              dependsOn: [pageBlocker],
            });

            const page0Res = await ctx.api(
              "GET",
              `/api/tasks?tags=${encodeURIComponent(pageTag)}&readyOnly=true&includeTotal=true&limit=1&offset=0`,
            );
            expectStatus(page0Res, [200], "readyOnly REST page 0");
            const page0Body = asRecord(page0Res.json);
            const page0Tasks = listOf(page0Body, "tasks");
            expect(
              page0Tasks.length === 1 && page0Body.total === 2,
              `expected 1 task and total=2 on page 0, got ${JSON.stringify(page0Body)}`,
            );
            expect(
              page0Tasks[0]?.id !== blockedItem,
              `blocked task ${blockedItem} leaked into readyOnly page 0`,
            );

            const page1Res = await ctx.api(
              "GET",
              `/api/tasks?tags=${encodeURIComponent(pageTag)}&readyOnly=true&includeTotal=true&limit=1&offset=1`,
            );
            expectStatus(page1Res, [200], "readyOnly REST page 1");
            const page1Body = asRecord(page1Res.json);
            const page1Tasks = listOf(page1Body, "tasks");
            expect(
              page1Tasks.length === 1 && page1Body.total === 2,
              `expected 1 task and total=2 on page 1, got ${JSON.stringify(page1Body)}`,
            );
            const pagedIds = new Set([String(page0Tasks[0]?.id), String(page1Tasks[0]?.id)]);
            expect(
              pagedIds.size === 2 && pagedIds.has(readyItem1) && pagedIds.has(readyItem2),
              `readyOnly pages should cover [${readyItem1}, ${readyItem2}], got ${JSON.stringify([...pagedIds])}`,
            );

            // MCP get-tasks with readyOnly: true and limit: 1 must skip blockedItem before LIMIT.
            const mcpReady = await expectToolOk(creator, "get-tasks", {
              tags: [pageTag],
              readyOnly: true,
              limit: 1,
            });
            const mcpTasks = asRecords(mcpReady.data, "tasks");
            expect(
              mcpTasks.length === 1 &&
                (mcpTasks[0]?.id === readyItem1 || mcpTasks[0]?.id === readyItem2),
              `get-tasks readyOnly limit=1 returned ${JSON.stringify(mcpTasks)}`,
            );

            // Clean up pool items before testing offers so pool auto-claim cannot interfere.
            for (const id of [readyItem1, readyItem2, blockedItem, pageBlocker]) {
              await cancelQuietly(ctx, id);
            }

            // 4. task-action accept and reject work on reviewing offers transitioned by /api/poll.
            const offerAcceptRes = await expectToolOk(creator, "send-task", {
              agentId: workerId,
              routingReason: "skill",
              routingNote: "offer accept after poll reviewing",
              task: `offer accept ${ctx.nonce}`,
              offerMode: true,
            });
            const offerAcceptId = String(asRecord(offerAcceptRes.data.task).id);
            cleanup.push(offerAcceptId);

            const acceptTrigger = await pollOnce(ctx, workerId);
            expect(
              acceptTrigger?.type === "task_offered" && acceptTrigger.taskId === offerAcceptId,
              `expected task_offered for ${offerAcceptId}, got ${JSON.stringify(acceptTrigger)}`,
            );
            expect(
              (await readTask(ctx, offerAcceptId)).status === "reviewing",
              "poll should transition offered task to reviewing",
            );

            await expectToolOk(worker, "task-action", {
              action: "accept",
              taskId: offerAcceptId,
            });
            const accepted = await readTask(ctx, offerAcceptId);
            expect(
              accepted.status === "pending" && accepted.agentId === workerId,
              `expected accepted reviewing offer to be pending for worker, got ${JSON.stringify(accepted)}`,
            );
            await cancelQuietly(ctx, offerAcceptId);

            const offerRejectRes = await expectToolOk(creator, "send-task", {
              agentId: workerId,
              routingReason: "skill",
              routingNote: "offer reject after poll reviewing",
              task: `offer reject ${ctx.nonce}`,
              offerMode: true,
            });
            const offerRejectId = String(asRecord(offerRejectRes.data.task).id);
            cleanup.push(offerRejectId);

            const rejectTrigger = await pollOnce(ctx, workerId);
            expect(
              rejectTrigger?.type === "task_offered" && rejectTrigger.taskId === offerRejectId,
              `expected task_offered for ${offerRejectId}, got ${JSON.stringify(rejectTrigger)}`,
            );
            expect(
              (await readTask(ctx, offerRejectId)).status === "reviewing",
              "poll should transition second offered task to reviewing",
            );

            await expectToolOk(worker, "task-action", {
              action: "reject",
              taskId: offerRejectId,
              reason: "outside my focus",
            });
            const rejected = await readTask(ctx, offerRejectId);
            expect(
              rejected.status === "unassigned" &&
                !rejected.offeredTo &&
                rejected.rejectionReason === "outside my focus",
              `expected rejected reviewing offer to return to pool, got ${JSON.stringify(rejected)}`,
            );

            // 5. Transitive dependency depth cap (MAX_DEPENDENCY_GRAPH_DEPTH = 50):
            // a chain of depth 50 succeeds, while depth 51 is rejected cleanly with 400.
            let prevId = await createPoolTask(creator, `dep chain root ${ctx.nonce}`);
            cleanup.push(prevId);
            for (let hop = 1; hop <= 50; hop += 1) {
              const nextRes = await ctx.api("POST", "/api/tasks", {
                body: {
                  task: `dep chain hop ${hop} ${ctx.nonce}`,
                  dependsOn: [prevId],
                },
              });
              expectStatus(nextRes, [201], `dep chain hop ${hop}`);
              prevId = String(asRecord(nextRes.json).id);
              cleanup.push(prevId);
            }
            const tooDeepRes = await ctx.api("POST", "/api/tasks", {
              body: {
                task: `dep chain hop 51 ${ctx.nonce}`,
                dependsOn: [prevId],
              },
            });
            expectStatus(tooDeepRes, [400], "dep chain hop 51 should be rejected");
            expect(
              String(asRecord(tooDeepRes.json).error).toLowerCase().includes("maximum depth"),
              `expected maximum depth error, got ${JSON.stringify(tooDeepRes.json)}`,
            );

            // 6. B2: 101 repeated copies of 1 valid prerequisite are deduplicated and accepted
            // across POST /api/tasks, MCP send-task, and MCP task-action create, while 101 unique IDs are rejected.
            const dedupPrereq = await createPoolTask(creator, `dedup prereq ${ctx.nonce}`);
            cleanup.push(dedupPrereq);
            const repeated101 = Array.from({ length: 101 }, () => dedupPrereq);
            const unique101 = Array.from({ length: 101 }, () => crypto.randomUUID());

            const restRepeated = await ctx.api("POST", "/api/tasks", {
              body: { task: `rest repeated 101 ${ctx.nonce}`, dependsOn: repeated101 },
            });
            expectStatus(restRepeated, [201], "POST /api/tasks accepts 101 copies of 1 valid ID");
            const restRepeatedId = String(asRecord(restRepeated.json).id);
            cleanup.push(restRepeatedId);
            expect(
              JSON.stringify((await readTask(ctx, restRepeatedId)).dependsOn) ===
                JSON.stringify([dedupPrereq]),
              "POST /api/tasks deduplicated 101 repeated copies to 1 entry",
            );
            expectStatus(
              await ctx.api("POST", "/api/tasks", {
                body: { task: `rest unique 101 ${ctx.nonce}`, dependsOn: unique101 },
              }),
              [400],
              "POST /api/tasks rejects 101 unique IDs",
            );

            const sendTaskRepeated = await expectToolOk(creator, "send-task", {
              task: `send-task repeated 101 ${ctx.nonce}`,
              dependsOn: repeated101,
            });
            const sendTaskRepeatedId = String(asRecord(sendTaskRepeated.data.task).id);
            cleanup.push(sendTaskRepeatedId);
            expect(
              JSON.stringify((await readTask(ctx, sendTaskRepeatedId)).dependsOn) ===
                JSON.stringify([dedupPrereq]),
              "send-task deduplicated 101 repeated copies to 1 entry",
            );
            const sendTaskUnique101 = await creator.callTool("send-task", {
              task: `send-task unique 101 ${ctx.nonce}`,
              dependsOn: unique101,
            });
            expect(sendTaskUnique101.isError === true, "send-task rejects 101 unique IDs");

            const taskActionRepeated = await expectToolOk(creator, "task-action", {
              action: "create",
              task: `task-action repeated 101 ${ctx.nonce}`,
              dependsOn: repeated101,
            });
            const taskActionRepeatedId = String(asRecord(taskActionRepeated.data.task).id);
            cleanup.push(taskActionRepeatedId);
            expect(
              JSON.stringify((await readTask(ctx, taskActionRepeatedId)).dependsOn) ===
                JSON.stringify([dedupPrereq]),
              "task-action create deduplicated 101 repeated copies to 1 entry",
            );
            const taskActionUnique101 = await creator.callTool("task-action", {
              action: "create",
              task: `task-action unique 101 ${ctx.nonce}`,
              dependsOn: unique101,
            });
            expect(taskActionUnique101.isError === true, "task-action rejects 101 unique IDs");
          });
        });
      });
    } finally {
      for (const id of cleanup) await cancelQuietly(ctx, id);
      await retireAgent(ctx, creatorId);
      await retireAgent(ctx, holderId);
      await retireAgent(ctx, workerId);
    }
  },
};
