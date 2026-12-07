import { sql } from "../db";
import { asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import {
  asUser,
  cancelQuietly,
  claimTask,
  createUser,
  expectToolError,
  expectToolOk,
  registerLead,
  registerWorker,
  retireAgent,
  UUID,
  withMcp,
} from "./core-helpers";

/**
 * Atomic batch DAG task creation (`POST /api/tasks/batch` + `create-task-plan` MCP tool):
 *   1. Strict unknown-key refusal (item field, dep ref field, top-level field) leaves 0 rows.
 *   2. Duplicate key, unknown key, self-dependency, cycle, and failed external dep refusals leave 0 rows.
 *   3. All-or-nothing atomicity: a valid first task + invalid second task leaves 0 rows.
 *   4. Multi-task diamond DAG submitted out of topological order resolves symbolic refs and
 *      external UUID deps into real UUIDs in one transaction.
 *   5. Plan-level idempotency replay (HTTP header + body + concurrent 3-way race + MCP) returns
 *      identical tasks with zero duplicates; different payload under same key fails with 409 / error.
 *   6. Execution order proof: workers polling the pool only claim ready roots until prerequisites complete.
 */
export const taskBatchDagPlan: Scenario = {
  name: "task-batch-dag-plan",
  order: 697,
  async run(ctx) {
    const tag = `batch-dag-${ctx.nonce}`;
    const createdIds: string[] = [];
    const leadId = await registerLead(ctx, `batch-lead-${ctx.nonce}`);
    const workerA = await registerWorker(ctx, `batch-worker-a-${ctx.nonce}`);
    const workerB = await registerWorker(ctx, `batch-worker-b-${ctx.nonce}`);
    // Registration does not persist capabilities; profile update does.
    for (const id of [workerA, workerB]) {
      expectStatus(
        await ctx.api("PUT", `/api/agents/${id}/profile`, {
          body: { capabilities: [`cap-${tag}`] },
        }),
        [200],
        `set capability on worker ${id}`,
      );
    }

    const countTaggedTasks = (marker: string) =>
      Number(
        ctx.db.get<{ n: number }>(
          sql`SELECT COUNT(*) AS n FROM agent_tasks WHERE task LIKE ${`%${marker}%`}`,
        )?.n ?? 0,
      );

    const finishTask = async (
      agentId: string,
      taskId: string,
      status: "completed" | "failed",
      extra: { output?: string; failureReason?: string },
    ) => {
      expectStatus(
        await ctx.api("POST", `/api/tasks/${taskId}/finish`, {
          agentId,
          body: { status, ...extra },
        }),
        [200],
        `finish task ${taskId} as ${status}`,
      );
    };

    try {
      // 1. Strict unknown-key refusal on HTTP (must create 0 tasks)
      const strictMarker = `strict-refuse-${tag}`;
      expectStatus(
        await ctx.api("POST", "/api/tasks/batch", {
          body: {
            tasks: [{ key: "fix", task: `Bad field ${strictMarker}`, need: ["other"] }],
          },
        }),
        [400],
        "unknown field 'need' rejected",
      );
      expectStatus(
        await ctx.api("POST", "/api/tasks/batch", {
          body: {
            tasks: [
              { key: "a", task: `Good ${strictMarker}` },
              { key: "b", task: `Bad dep ${strictMarker}`, dependsOn: [{ key: "a", extra: 1 }] },
            ],
          },
        }),
        [400],
        "unknown field in dependsOn ref rejected",
      );
      expect(countTaggedTasks(strictMarker) === 0, "strict validation refusals created 0 tasks");

      // 2. Cycle, self-dependency, duplicate key, unknown key, and atomicity refusals
      const invalidMarker = `invalid-dag-${tag}`;
      const cycleRes = await ctx.api("POST", "/api/tasks/batch", {
        body: {
          tasks: [
            { key: "a", task: `Cycle A ${invalidMarker}`, dependsOn: [{ key: "b" }] },
            { key: "b", task: `Cycle B ${invalidMarker}`, dependsOn: [{ key: "a" }] },
          ],
        },
      });
      expectStatus(cycleRes, [400], "cycle rejected");
      expect(
        String(asRecord(cycleRes.json).error).toLowerCase().includes("cycle"),
        "cycle error names cycle",
      );

      expectStatus(
        await ctx.api("POST", "/api/tasks/batch", {
          body: {
            tasks: [{ key: "self", task: `Self ${invalidMarker}`, dependsOn: [{ key: "self" }] }],
          },
        }),
        [400],
        "self-dependency rejected",
      );

      expectStatus(
        await ctx.api("POST", "/api/tasks/batch", {
          body: {
            tasks: [
              { key: "dup", task: `Dup 1 ${invalidMarker}` },
              { key: "dup", task: `Dup 2 ${invalidMarker}` },
            ],
          },
        }),
        [400],
        "duplicate key rejected",
      );

      expectStatus(
        await ctx.api("POST", "/api/tasks/batch", {
          body: {
            tasks: [
              { key: "x", task: `Unknown ref ${invalidMarker}`, dependsOn: [{ key: "nope" }] },
            ],
          },
        }),
        [400],
        "unknown symbolic key rejected",
      );

      // All-or-nothing atomicity: valid item 0 + unknown agent on item 1 -> 0 rows
      expectStatus(
        await ctx.api("POST", "/api/tasks/batch", {
          body: {
            tasks: [
              { key: "ok", task: `Valid first ${invalidMarker}` },
              {
                key: "bad",
                task: `Invalid second ${invalidMarker}`,
                dependsOn: [{ key: "ok" }],
                agentId: "nonexistent-worker-id",
                routingReason: "skill",
              },
            ],
          },
        }),
        [400],
        "invalid second item aborts entire batch",
      );

      // Failed, cancelled, and missing external dependencies rejected
      const failedExternal = await ctx.api("POST", "/api/tasks", {
        body: {
          task: `External failed prereq ${tag}`,
          agentId: workerA,
          routingReason: "skill",
        },
      });
      expectStatus(failedExternal, [201], "create external task to fail");
      const failedExternalId = asString(asRecord(failedExternal.json).id, "external task id");
      createdIds.push(failedExternalId);
      await claimTask(ctx, workerA, failedExternalId);
      await finishTask(workerA, failedExternalId, "failed", {
        failureReason: "intentional failure for batch dep check",
      });

      const cancelledExternal = await ctx.api("POST", "/api/tasks", {
        body: {
          task: `External cancelled prereq ${tag}`,
          agentId: workerA,
          routingReason: "skill",
        },
      });
      expectStatus(cancelledExternal, [201], "create external task to cancel");
      const cancelledExternalId = asString(
        asRecord(cancelledExternal.json).id,
        "external cancelled task id",
      );
      createdIds.push(cancelledExternalId);
      await cancelQuietly(ctx, cancelledExternalId);

      expectStatus(
        await ctx.api("POST", "/api/tasks/batch", {
          body: {
            tasks: [
              {
                key: "after-failed",
                task: `Depends on failed ${invalidMarker}`,
                dependsOn: [failedExternalId],
              },
            ],
          },
        }),
        [400],
        "failed external dependency rejected",
      );
      expectStatus(
        await ctx.api("POST", "/api/tasks/batch", {
          body: {
            tasks: [
              {
                key: "after-cancelled",
                task: `Depends on cancelled ${invalidMarker}`,
                dependsOn: [cancelledExternalId],
              },
            ],
          },
        }),
        [400],
        "cancelled external dependency rejected",
      );
      expectStatus(
        await ctx.api("POST", "/api/tasks/batch", {
          body: {
            tasks: [
              {
                key: "after-missing",
                task: `Depends on missing ${invalidMarker}`,
                dependsOn: [crypto.randomUUID()],
              },
            ],
          },
        }),
        [400],
        "missing external dependency rejected",
      );
      expectStatus(
        await ctx.api("POST", "/api/tasks/batch", {
          body: {
            tasks: Array.from({ length: 51 }, (_, i) => ({
              key: `k${i}`,
              task: `Oversized ${i} ${invalidMarker}`,
            })),
          },
        }),
        [400],
        "plan exceeding 50 tasks rejected",
      );
      const tooManyExtRes = await ctx.api("POST", "/api/tasks/batch", {
        body: {
          tasks: Array.from({ length: 3 }, (_, i) => ({
            key: `ext-cap-${i}`,
            task: `Too many total external deps ${i} ${invalidMarker}`,
            dependsOn: Array.from({ length: 70 }, () => crypto.randomUUID()),
          })),
        },
      });
      expectStatus(
        tooManyExtRes,
        [400],
        "plan exceeding 200 unique external dependency IDs rejected",
      );
      expect(
        String(asRecord(tooManyExtRes.json).error).includes(
          "more than 200 unique external dependency IDs",
        ),
        `expected 200 unique external dependency limit error, got ${JSON.stringify(tooManyExtRes.json)}`,
      );
      expect(countTaggedTasks(invalidMarker) === 0, "all invalid DAG submissions created 0 tasks");

      // 3. HTTP idempotent multi-task diamond DAG (submitted in non-topological order!)
      //    External prereq (already completed) + fix-a + fix-b -> review -> merge
      const extPrereq = await ctx.api("POST", "/api/tasks", {
        body: {
          task: `External completed prereq ${tag}`,
          agentId: workerA,
          routingReason: "skill",
        },
      });
      expectStatus(extPrereq, [201], "create external prereq");
      const extPrereqId = asString(asRecord(extPrereq.json).id, "external prereq id");
      createdIds.push(extPrereqId);
      await claimTask(ctx, workerA, extPrereqId);
      await finishTask(workerA, extPrereqId, "completed", { output: "prereq ready" });

      const httpIdemKey = `batch-http-idem-${ctx.nonce}`;
      const httpPlanBody = {
        tasks: [
          // Intentionally listed in reverse topological order: merge, review, fix-b, fix-a
          {
            key: "merge",
            task: `Merge step ${tag}`,
            dependsOn: [{ key: "review" }],
            requiredCapabilities: [`cap-${tag}`],
            priority: 40,
          },
          {
            key: "review",
            task: `Review step ${tag}`,
            dependsOn: [{ key: "fix-a" }, { key: "fix-b" }],
            requiredCapabilities: [`cap-${tag}`],
            priority: 50,
          },
          {
            key: "fix-b",
            task: `Fix B step ${tag}`,
            dependsOn: [extPrereqId],
            requiredCapabilities: [`cap-${tag}`],
            priority: 80,
          },
          {
            key: "fix-a",
            task: `Fix A step ${tag}`,
            requiredCapabilities: [`cap-${tag}`],
            priority: 90,
          },
        ],
      };

      const batchRes = await ctx.api("POST", "/api/tasks/batch", {
        headers: { "Idempotency-Key": httpIdemKey },
        body: httpPlanBody,
      });
      expectStatus(batchRes, [201], "HTTP batch DAG create");
      expect(batchRes.headers.get("idempotent-replayed") === null, "first batch is not a replay");

      const batchJson = asRecord(batchRes.json);
      expect(batchJson.replayed === false, "first response has replayed=false");
      const batchTasks = asRecords(batchJson, "tasks");
      const keyMap = asRecord(batchJson.keyMap);
      expect(batchTasks.length === 4, "batch created 4 tasks");

      const mergeId = asString(keyMap.merge, "merge id");
      const reviewId = asString(keyMap.review, "review id");
      const fixBId = asString(keyMap["fix-b"], "fix-b id");
      const fixAId = asString(keyMap["fix-a"], "fix-a id");
      for (const id of [mergeId, reviewId, fixBId, fixAId]) {
        expect(UUID.test(id), `task id ${id} is UUID`);
        createdIds.push(id);
      }

      // Submission order preserved: [merge, review, fix-b, fix-a]
      expect(
        batchTasks.map((t) => t.id).join(",") === [mergeId, reviewId, fixBId, fixAId].join(","),
        "response tasks preserve original submission order",
      );

      // Resolved dependencies verified
      const reviewDeps = batchTasks[1]?.dependsOn as string[];
      const mergeDeps = batchTasks[0]?.dependsOn as string[];
      const fixBDeps = batchTasks[2]?.dependsOn as string[];
      expect(
        Array.isArray(reviewDeps) &&
          reviewDeps.length === 2 &&
          reviewDeps.includes(fixAId) &&
          reviewDeps.includes(fixBId),
        `review dependsOn resolved to fix-a and fix-b: ${JSON.stringify(reviewDeps)}`,
      );
      expect(
        Array.isArray(mergeDeps) && mergeDeps.length === 1 && mergeDeps[0] === reviewId,
        `merge dependsOn resolved to review: ${JSON.stringify(mergeDeps)}`,
      );
      expect(
        Array.isArray(fixBDeps) && fixBDeps.length === 1 && fixBDeps[0] === extPrereqId,
        `fix-b kept external UUID dependency: ${JSON.stringify(fixBDeps)}`,
      );

      // 4. HTTP Idempotent replay (via body idempotencyKey matching header key!) & conflict (409)
      const replayRes = await ctx.api("POST", "/api/tasks/batch", {
        body: { ...httpPlanBody, idempotencyKey: httpIdemKey },
      });
      expectStatus(replayRes, [200], "HTTP batch replay");
      expect(replayRes.headers.get("idempotent-replayed") === "true", "replay header set");
      const replayJson = asRecord(replayRes.json);
      expect(replayJson.replayed === true, "replay response has replayed=true");
      expect(
        asRecords(replayJson, "tasks")
          .map((t) => t.id)
          .join(",") === [mergeId, reviewId, fixBId, fixAId].join(","),
        "replay returned exact same task IDs",
      );
      expect(countTaggedTasks(`step ${tag}`) === 4, "replay created zero duplicate tasks");

      // Conflict: same key, different payload -> 409
      expectStatus(
        await ctx.api("POST", "/api/tasks/batch", {
          headers: { "Idempotency-Key": httpIdemKey },
          body: { tasks: [{ task: `Different plan ${tag}` }] },
        }),
        [409],
        "same key with different body returns 409",
      );

      // Concurrent 3-way race on a fresh idempotency key creates exactly one batch
      const raceKey = `batch-race-${ctx.nonce}`;
      const raceMarker = `race-item-${tag}`;
      const raceBody = {
        tasks: [
          { key: "step1", task: `Step 1 ${raceMarker}` },
          { key: "step2", task: `Step 2 ${raceMarker}`, dependsOn: [{ key: "step1" }] },
        ],
      };
      const raceResponses = await Promise.all(
        [0, 1, 2].map(() =>
          ctx.api("POST", "/api/tasks/batch", {
            headers: { "Idempotency-Key": raceKey },
            body: raceBody,
          }),
        ),
      );
      const raceStep1Ids = new Set<string>();
      const raceTaskIds = new Set<string>();
      let raceCreatedCount = 0;
      let raceReplayedCount = 0;
      for (const res of raceResponses) {
        expectStatus(res, [200, 201], "concurrent batch race");
        if (res.status === 201) raceCreatedCount++;
        if (res.status === 200) raceReplayedCount++;
        const rJson = asRecord(res.json);
        const rTasks = asRecords(rJson, "tasks");
        expect(rTasks.length === 2, "race response has 2 tasks");
        for (const t of rTasks) {
          const id = asString(t.id, "race task id");
          createdIds.push(id);
          raceTaskIds.add(id);
        }
        raceStep1Ids.add(asString(asRecord(rJson.keyMap).step1, "race step1 id"));
      }
      expect(raceStep1Ids.size === 1, "3-way concurrent race produced 1 batch");
      expect(
        raceCreatedCount === 1 && raceReplayedCount === 2,
        "3-way race returned 1x 201 and 2x 200",
      );
      expect(countTaggedTasks(raceMarker) === 2, "3-way race left exactly 2 task rows");

      // Cap: dependsOn > 100 entries rejected at ingress
      expectStatus(
        await ctx.api("POST", "/api/tasks/batch", {
          body: {
            tasks: [
              {
                task: `Too many deps ${tag}`,
                dependsOn: Array.from({ length: 101 }, () => extPrereqId),
              },
            ],
          },
        }),
        [400],
        "dependsOn > 100 rejected",
      );
      // Cancel the race tasks before polling so workerA/workerB only see the diamond DAG below.
      for (const id of raceTaskIds) await cancelQuietly(ctx, id);

      // 5. Execution order verification on the diamond DAG:
      //    Only fix-a and fix-b are claimable initially; review stays blocked until BOTH finish;
      //    merge stays blocked until review finishes.
      const claim1 = await ctx.api("GET", "/api/poll", { agentId: workerA });
      expectStatus(claim1, [200], "workerA polls first ready task");
      const firstClaimed = asString(
        asRecord(asRecord(claim1.json).trigger).taskId,
        "first claimed task",
      );
      expect(
        firstClaimed === fixAId || firstClaimed === fixBId,
        `first claimed task must be a root (fix-a or fix-b), got ${firstClaimed}`,
      );

      const claim2 = await ctx.api("GET", "/api/poll", { agentId: workerB });
      expectStatus(claim2, [200], "workerB polls second ready task");
      const secondClaimed = asString(
        asRecord(asRecord(claim2.json).trigger).taskId,
        "second claimed task",
      );
      expect(
        (secondClaimed === fixAId || secondClaimed === fixBId) && secondClaimed !== firstClaimed,
        `second claimed task must be the other root, got ${secondClaimed}`,
      );

      // Complete first root only -> review must STILL be blocked!
      await finishTask(workerA, firstClaimed, "completed", { output: "root 1 done" });
      const stillBlocked = await ctx.api("GET", "/api/poll", { agentId: workerA });
      expectStatus(stillBlocked, [200], "poll while review is still blocked");
      expect(
        asRecord(stillBlocked.json).trigger === null,
        "review must stay blocked while second root is incomplete",
      );

      // Complete second root -> review unblocks!
      await finishTask(workerB, secondClaimed, "completed", { output: "root 2 done" });
      const reviewPoll = await ctx.api("GET", "/api/poll", { agentId: workerA });
      expectStatus(reviewPoll, [200], "workerA claims review once both roots finish");
      expect(
        asString(asRecord(asRecord(reviewPoll.json).trigger).taskId, "review task id") === reviewId,
        "review became claimable right after both roots completed",
      );

      // While review is in progress, merge must STILL be blocked!
      const mergeBlocked = await ctx.api("GET", "/api/poll", { agentId: workerB });
      expectStatus(mergeBlocked, [200], "poll while merge is still blocked");
      expect(
        asRecord(mergeBlocked.json).trigger === null,
        "merge must stay blocked while review is in progress",
      );

      // Complete review -> merge unblocks!
      await finishTask(workerA, reviewId, "completed", { output: "review passed" });
      const mergePoll = await ctx.api("GET", "/api/poll", { agentId: workerB });
      expectStatus(mergePoll, [200], "workerB claims merge after review completes");
      expect(
        asString(asRecord(asRecord(mergePoll.json).trigger).taskId, "merge task id") === mergeId,
        "merge became claimable after review completed",
      );
      await finishTask(workerB, mergeId, "completed", { output: "merged" });

      // 6. MCP `create-task-plan` tool: create, replay, conflict, strict refusal, cycle refusal
      await withMcp(ctx, leadId, async (leadMcp) => {
        const mcpIdemKey = `batch-mcp-idem-${ctx.nonce}`;
        const mcpPlan = {
          idempotencyKey: mcpIdemKey,
          tasks: [
            {
              key: "ship",
              task: `MCP Ship ${tag}`,
              dependsOn: [{ key: "build" }],
              assetKey: "shared/plans/",
            },
            {
              key: "build",
              task: `MCP Build ${tag}`,
              agentId: workerA,
              routingReason: "skill",
              routingNote: "workerA handles the MCP build step",
            },
          ],
        };

        const mcpFirst = await expectToolOk(leadMcp, "create-task-plan", mcpPlan);
        const mcpTasks = asRecords(mcpFirst.data, "tasks");
        const mcpKeyMap = asRecord(mcpFirst.data.keyMap);
        expect(mcpFirst.data.replayed === false, "MCP first create has replayed=false");
        expect(mcpTasks.length === 2, "MCP create-task-plan created 2 tasks");
        const mcpShipId = asString(mcpKeyMap.ship, "mcp ship id");
        const mcpBuildId = asString(mcpKeyMap.build, "mcp build id");
        createdIds.push(mcpShipId, mcpBuildId);
        expect(
          (mcpTasks[0]?.dependsOn as string[])?.[0] === mcpBuildId,
          "MCP ship task dependsOn resolved to build UUID",
        );
        expect(
          mcpTasks[0]?.key === "shared/plans/",
          `MCP ship assetKey mapped to AgentTask.key, got ${String(mcpTasks[0]?.key)}`,
        );

        // Replay returns same IDs
        const mcpReplay = await expectToolOk(leadMcp, "create-task-plan", mcpPlan);
        expect(mcpReplay.data.replayed === true, "MCP replay has replayed=true");
        expect(
          asRecords(mcpReplay.data, "tasks")
            .map((t) => t.id)
            .join(",") === [mcpShipId, mcpBuildId].join(","),
          "MCP replay returned identical task IDs",
        );

        // Conflict returns error
        await expectToolError(
          leadMcp,
          "create-task-plan",
          {
            idempotencyKey: mcpIdemKey,
            tasks: [{ task: `Different MCP plan ${tag}` }],
          },
          "conflict",
        );

        // Cycle refusal on MCP
        await expectToolError(
          leadMcp,
          "create-task-plan",
          {
            tasks: [
              { key: "c1", task: `MCP cycle 1 ${tag}`, dependsOn: [{ key: "c2" }] },
              { key: "c2", task: `MCP cycle 2 ${tag}`, dependsOn: [{ key: "c1" }] },
            ],
          },
          "cycle",
        );

        // Lead-only assigned to non-lead worker aborts entire MCP batch
        await expectToolError(
          leadMcp,
          "create-task-plan",
          {
            tasks: [
              { key: "ok", task: `MCP leadOnly ok ${tag}` },
              {
                key: "bad",
                task: `MCP leadOnly bad ${tag}`,
                leadOnly: true,
                agentId: workerA,
                routingReason: "skill",
                routingNote: "Attempting to assign lead-only task to worker",
              },
            ],
          },
          "Lead-only",
        );
        expect(
          countTaggedTasks(`MCP leadOnly ok ${tag}`) === 0,
          "leadOnly refusal on MCP wrote zero tasks",
        );
      });

      // 6. B5: Replay when the SECOND task becomes unreadable returns 403 with no partial task list or new rows.
      const shareOwner = await createUser(ctx, "batch-owner");
      const shareWriter = await createUser(ctx, "batch-writer");
      const ownerSessionRes = await ctx.api("POST", "/api/tasks", {
        body: {
          task: `Batch owner session root ${tag}`,
          requestedByUserId: shareOwner,
          agentId: workerA,
          routingReason: "human_pinned",
          source: "ui",
        },
      });
      expectStatus(ownerSessionRes, [201], "owner session root for batch replay 403");
      const ownerRootId = asString(asRecord(ownerSessionRes.json).id, "ownerRootId");
      createdIds.push(ownerRootId);
      expectStatus(
        await ctx.api("PUT", `/api/sessions/${ownerRootId}/shares`, {
          headers: asUser(shareOwner),
          body: { everyone: "none", users: [{ userId: shareWriter, access: "write" }] },
        }),
        [200],
        "share owner session with writer",
      );

      const replay403Key = `batch-replay-403-${ctx.nonce}`;
      const replay403Marker = `batch-replay-403-item-${ctx.nonce}`;
      const replay403Body = {
        tasks: [
          {
            key: "own-first",
            task: `First task stays readable ${replay403Marker}`,
            source: "ui",
          },
          {
            key: "shared-second",
            task: `Second task becomes unreadable ${replay403Marker}`,
            parentTaskId: ownerRootId,
            source: "ui",
          },
        ],
      };
      const first403Create = await ctx.api("POST", "/api/tasks/batch", {
        headers: { ...asUser(shareWriter), "Idempotency-Key": replay403Key },
        body: replay403Body,
      });
      expectStatus(first403Create, [201], "writer creates 2-task batch with shared 2nd task");
      const created403Tasks = asRecords(asRecord(first403Create.json), "tasks");
      for (const t of created403Tasks) createdIds.push(asString(t.id, "created403Task.id"));

      const ok403Replay = await ctx.api("POST", "/api/tasks/batch", {
        headers: { ...asUser(shareWriter), "Idempotency-Key": replay403Key },
        body: replay403Body,
      });
      expectStatus(ok403Replay, [200], "replay succeeds while 2nd task is still shared");

      // Revoke share on ownerRootId: tasks[0] stays readable by shareWriter, tasks[1] becomes unreadable.
      expectStatus(
        await ctx.api("PUT", `/api/sessions/${ownerRootId}/shares`, {
          headers: asUser(shareOwner),
          body: { everyone: "none", users: [] },
        }),
        [200],
        "revoke writer share on 2nd task session",
      );
      const denied403Replay = await ctx.api("POST", "/api/tasks/batch", {
        headers: { ...asUser(shareWriter), "Idempotency-Key": replay403Key },
        body: replay403Body,
      });
      expectStatus(denied403Replay, [403], "replay returns 403 when 2nd task is unreadable");
      expect(
        asRecord(denied403Replay.json).tasks === undefined &&
          denied403Replay.headers.get("idempotent-replayed") === null,
        "403 replay returns no partial task list and no replay header",
      );
      expect(countTaggedTasks(replay403Marker) === 2, "403 replay created zero new task rows");

      // 6b. B8: Unreadable terminal (failed) prerequisite returns 403 without leaking its failed status.
      const privateFailWorker = await registerWorker(ctx, `dag-private-fail-${ctx.nonce}`);
      try {
        const privateFailedRes = await ctx.api("POST", "/api/tasks", {
          body: {
            task: `Private failed prereq ${tag}`,
            requestedByUserId: shareOwner,
            agentId: privateFailWorker,
            routingReason: "human_pinned",
            source: "ui",
          },
        });
        expectStatus(privateFailedRes, [201], "create private task owned by shareOwner");
        const privateFailedId = asString(asRecord(privateFailedRes.json).id, "privateFailedId");
        createdIds.push(privateFailedId);
        await claimTask(ctx, privateFailWorker, privateFailedId);
        expectStatus(
          await ctx.api("POST", `/api/tasks/${privateFailedId}/finish`, {
            agentId: privateFailWorker,
            body: { status: "failed", failureReason: "private failure" },
          }),
          [200],
          "fail private prerequisite",
        );
        const privateTerminalBatchRes = await ctx.api("POST", "/api/tasks/batch", {
          headers: asUser(shareWriter),
          body: {
            tasks: [
              {
                key: "depends-on-private-failed",
                task: `Depends on private failed ${tag}`,
                dependsOn: [privateFailedId],
                source: "ui",
              },
            ],
          },
        });
        expectStatus(
          privateTerminalBatchRes,
          [403],
          "unreadable failed prerequisite must return 403 instead of leaking failed status",
        );
        expect(
          !String(asRecord(privateTerminalBatchRes.json).error).toLowerCase().includes("failed"),
          `403 error leaked terminal status: ${JSON.stringify(privateTerminalBatchRes.json)}`,
        );
      } finally {
        await retireAgent(ctx, privateFailWorker);
      }

      // 7. B1: Linear tracker dedup preserves DAG edges under a parent lineage and rolls back unparented conflicts.
      const trackerKey = `task:trackers:linear:BATCH-${ctx.nonce}`;
      const trackerRootRes = await ctx.api("POST", "/api/tasks", {
        body: {
          task: `Linear tracker root ${tag}`,
          contextKey: trackerKey,
          agentId: leadId,
          routingReason: "skill",
        },
      });
      expectStatus(trackerRootRes, [201], "create active linear tracker root");
      const trackerRootId = asString(asRecord(trackerRootRes.json).id, "trackerRootId");
      createdIds.push(trackerRootId);

      // Unparented batch targeting the same active Linear tracker key fails with 409 and creates 0 rows.
      const trackerConflictMarker = `tracker-conflict-${ctx.nonce}`;
      expectStatus(
        await ctx.api("POST", "/api/tasks/batch", {
          body: {
            tasks: [
              {
                key: "s1",
                task: `Conflict step 1 ${trackerConflictMarker}`,
                contextKey: trackerKey,
              },
              {
                key: "s2",
                task: `Conflict step 2 ${trackerConflictMarker}`,
                contextKey: trackerKey,
                dependsOn: [{ key: "s1" }],
              },
            ],
          },
        }),
        [409],
        "unparented batch conflicting with active linear tracker task returns 409",
      );
      expect(
        countTaggedTasks(trackerConflictMarker) === 0,
        "conflicting linear tracker batch rolled back completely",
      );

      // Parented batch delegating under the tracker root creates distinct child tasks with edge intact.
      const trackerLineageRes = await ctx.api("POST", "/api/tasks/batch", {
        body: {
          parentTaskId: trackerRootId,
          tasks: [
            { key: "l1", task: `Lineage step 1 ${tag}` },
            { key: "l2", task: `Lineage step 2 ${tag}`, dependsOn: [{ key: "l1" }] },
          ],
        },
      });
      expectStatus(
        trackerLineageRes,
        [201],
        "lineage-parented batch under active linear tracker succeeds",
      );
      const lineageBody = asRecord(trackerLineageRes.json);
      const lineageTasks = asRecords(lineageBody, "tasks");
      const l1Id = asString(lineageTasks[0]?.id, "l1Id");
      const l2Id = asString(lineageTasks[1]?.id, "l2Id");
      createdIds.push(l1Id, l2Id);
      expect(
        l1Id !== l2Id && l1Id !== trackerRootId && l2Id !== trackerRootId,
        "lineage-parented batch created distinct task IDs",
      );
      expect(
        JSON.stringify(lineageTasks[1]?.dependsOn) === JSON.stringify([l1Id]),
        "lineage-parented batch preserved edge l2 -> l1",
      );
      for (const id of [
        l1Id,
        l2Id,
        trackerRootId,
        ...created403Tasks.map((t) => String(t.id)),
        ownerRootId,
      ]) {
        await cancelQuietly(ctx, id);
      }

      // 8. B6: 27 high-priority blocked children must not hide a ready lower-priority root from pool polling.
      const starveBatchRes = await ctx.api("POST", "/api/tasks/batch", {
        body: {
          tasks: [
            {
              key: "low-root",
              task: `Ready low-priority root ${tag}`,
              priority: 10,
            },
            ...Array.from({ length: 27 }, (_, i) => ({
              key: `blocked-${i}`,
              task: `Blocked high-priority child ${i} ${tag}`,
              priority: 100,
              dependsOn: [{ key: "low-root" }],
            })),
          ],
        },
      });
      expectStatus(
        starveBatchRes,
        [201],
        "create 1 low-priority root + 27 high-priority blocked children",
      );
      const starveTasks = asRecords(asRecord(starveBatchRes.json), "tasks");
      const lowRootId = asString(starveTasks[0]?.id, "lowRootId");
      for (const t of starveTasks) createdIds.push(asString(t.id, "starveTask.id"));

      const starveWorker = await registerWorker(ctx, `dag-starve-worker-${ctx.nonce}`);
      try {
        const pollRes = await ctx.api("GET", "/api/poll", { agentId: starveWorker });
        expectStatus(
          pollRes,
          [200],
          "poll with 27 blocked high-priority children ahead of ready root",
        );
        const pollTrigger = asRecord(pollRes.json).trigger as Record<string, unknown> | undefined;
        expect(
          pollTrigger?.type === "task_assigned" && pollTrigger?.taskId === lowRootId,
          `expected poll to assign ready low-priority root ${lowRootId}, got ${JSON.stringify(pollTrigger)}`,
        );
      } finally {
        await retireAgent(ctx, starveWorker);
        for (const t of starveTasks) await cancelQuietly(ctx, asString(t.id, "starveTask.id"));
      }

      // 9. onDependencyFailed: "hold" supported on both POST /api/tasks/batch and MCP create-task-plan.
      const holdWorkerA = await registerWorker(ctx, `dag-hold-worker-a-${ctx.nonce}`);
      const holdWorkerB = await registerWorker(ctx, `dag-hold-worker-b-${ctx.nonce}`);
      try {
        const holdBatchRes = await ctx.api("POST", "/api/tasks/batch", {
          body: {
            tasks: [
              {
                key: "hold-root",
                task: `Batch hold root ${tag}`,
                agentId: holdWorkerA,
                routingReason: "skill",
              },
              {
                key: "hold-child",
                task: `Batch hold child ${tag}`,
                agentId: holdWorkerB,
                routingReason: "skill",
                dependsOn: [{ key: "hold-root" }],
                onDependencyFailed: "hold",
              },
            ],
          },
        });
        expectStatus(holdBatchRes, [201], "batch plan with onDependencyFailed=hold succeeds");
        const holdBatchTasks = asRecords(asRecord(holdBatchRes.json), "tasks");
        const holdRootId = asString(holdBatchTasks[0]?.id, "holdRootId");
        const holdChildId = asString(holdBatchTasks[1]?.id, "holdChildId");
        createdIds.push(holdRootId, holdChildId);
        expect(
          holdBatchTasks[1]?.onDependencyFailed === "hold",
          `expected batch child onDependencyFailed="hold", got ${JSON.stringify(holdBatchTasks[1]?.onDependencyFailed)}`,
        );

        // Fail hold-root -> hold-child stays pending instead of cascade-failing.
        const holdRootPoll = await ctx.api("GET", "/api/poll", { agentId: holdWorkerA });
        expectStatus(holdRootPoll, [200], "holdWorkerA claims batch hold-root");
        expect(
          asRecord(asRecord(holdRootPoll.json).trigger).taskId === holdRootId,
          "holdWorkerA received hold-root",
        );
        await finishTask(holdWorkerA, holdRootId, "failed", {
          failureReason: "transient root error",
        });

        const holdChildAfterFail = await ctx.api("GET", `/api/tasks/${holdChildId}`);
        expectStatus(holdChildAfterFail, [200], "read batch hold-child after root failure");
        expect(
          asRecord(holdChildAfterFail.json).status === "pending",
          `expected hold-child to stay pending, got ${JSON.stringify(asRecord(holdChildAfterFail.json).status)}`,
        );

        // Reopen and complete hold-root -> hold-child unblocks.
        expectStatus(
          await ctx.api("POST", `/api/tasks/${holdRootId}/reopen`, {
            agentId: leadId,
            body: { reason: "retry batch hold-root" },
          }),
          [200],
          "reopen batch hold-root",
        );
        const holdRootRetry = await ctx.api("GET", "/api/poll", { agentId: holdWorkerA });
        expectStatus(holdRootRetry, [200], "holdWorkerA reclaims batch hold-root");
        const retryEpoch = Number(
          asRecord(asRecord(asRecord(holdRootRetry.json).trigger).task).claimEpoch,
        );
        expectStatus(
          await ctx.api("POST", `/api/tasks/${holdRootId}/finish`, {
            agentId: holdWorkerA,
            body: { status: "completed", output: "root recovered", claimEpoch: retryEpoch },
          }),
          [200],
          "complete reopened batch hold-root",
        );

        const holdChildPoll = await ctx.api("GET", "/api/poll", { agentId: holdWorkerB });
        expectStatus(holdChildPoll, [200], "holdWorkerB claims unblocked batch hold-child");
        expect(
          asRecord(asRecord(holdChildPoll.json).trigger).taskId === holdChildId,
          "hold-child unblocked right after reopened hold-root completed",
        );
      } finally {
        await retireAgent(ctx, holdWorkerA);
        await retireAgent(ctx, holdWorkerB);
      }

      // MCP create-task-plan also accepts and persists onDependencyFailed="hold".
      await withMcp(ctx, leadId, async (holdLeadConn) => {
        const mcpHoldRes = await expectToolOk(holdLeadConn, "create-task-plan", {
          tasks: [
            { key: "m-root", task: `MCP hold root ${tag}` },
            {
              key: "m-child",
              task: `MCP hold child ${tag}`,
              dependsOn: [{ key: "m-root" }],
              onDependencyFailed: "hold",
            },
          ],
        });
        const mcpHoldTasks = asRecords(mcpHoldRes.data, "tasks");
        for (const t of mcpHoldTasks) createdIds.push(asString(t.id, "mcpHoldTask.id"));
        expect(
          mcpHoldTasks[1]?.onDependencyFailed === "hold",
          `expected MCP create-task-plan child onDependencyFailed="hold", got ${JSON.stringify(mcpHoldTasks[1]?.onDependencyFailed)}`,
        );
      });
    } finally {
      for (const id of new Set(createdIds)) {
        await cancelQuietly(ctx, id);
      }
      await retireAgent(ctx, workerA);
      await retireAgent(ctx, workerB);
      await retireAgent(ctx, leadId);
    }
  },
};
