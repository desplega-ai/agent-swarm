import { sql } from "../db";
import { asRecord, asRecords, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { createUser } from "./core-helpers";
import { callTool, expectToolError, expectToolOk, registerAgent } from "./knowledge-helpers";

const setting = "MEMORY_PROJECT_VISIBILITY";

async function projectTask(
  ctx: ScenarioContext,
  projectId: string,
  repoName: string,
  query: string,
  existingAgentId?: string,
) {
  const agentId = existingAgentId ?? (await registerAgent(ctx, repoName));
  const url = `https://github.com/example/${repoName}-${ctx.nonce}`;
  const repo = await ctx.api("POST", "/api/repos", {
    body: { name: `${repoName}-${ctx.nonce}`, url, autoClone: false },
  });
  expectStatus(repo, [201], "register project repository");
  const task = await ctx.api("POST", "/api/tasks", {
    body: {
      task: query,
      agentId,
      routingReason: "human_pinned",
      vcsRepo: url,
      memoryProjectId: projectId,
    },
  });
  expectStatus(task, [201], "assign project task");
  const taskId = asString(asRecord(task.json).id, "task ID");
  const token = await ctx.api("POST", "/api/sessions/tokens", {
    body: { agentId, taskId, ttlMs: 300_000 },
  });
  expectStatus(token, [200], "mint task token");
  return {
    agentId,
    taskId,
    tokenId: asString(asRecord(token.json).tokenId, "token ID"),
    apiKey: asString(asRecord(token.json).plaintext, "task token"),
    repoId: asString(asRecord(repo.json).id, "repo ID"),
    headers: { "X-Source-Task-ID": taskId },
  };
}

type ProjectTask = Awaited<ReturnType<typeof projectTask>>;

function memoryId(payload: unknown): string {
  const ids = asRecord(payload).memoryIds;
  expect(Array.isArray(ids) && ids.length === 1, "write stored one memory");
  return asString(ids[0], "memory ID");
}

export const memoryProjectVisibility: Scenario = {
  name: "memory-project-visibility",
  order: 511,
  async run(ctx) {
    const marker = `octopus-habitat-${ctx.nonce}`;
    const query = `${marker} includes cool sheltered rocky crevices.`;
    const projectA = `a-${ctx.nonce}`;
    const projectB = `b-${ctx.nonce}`;
    const a = await projectTask(ctx, projectA, "habitat-a", query);
    const aPeer = await projectTask(ctx, projectA, "habitat-a-peer", query);
    const b = await projectTask(ctx, projectB, "habitat-b", query);
    const bSameWorker = await projectTask(ctx, projectB, "habitat-b-dual", query, a.agentId);
    const admin = await createUser(ctx, "project-memory-admin");
    const token = await ctx.api("POST", `/api/users/${admin}/mcp-tokens`, {
      body: { label: "project memory settings" },
    });
    expectStatus(token, [200], "mint configuration admin token");
    const adminKey = asString(asRecord(token.json).plaintext, "admin token");
    const noteIds: string[] = [];
    const mcp = await ctx.connectMcp(a.agentId, { apiKey: a.apiKey, headers: a.headers });
    let settingId: string | undefined;
    let workerTokenId: string | undefined;
    let other: string | undefined;
    const legacyOverflow = `mcp:overflow:${a.agentId}`;
    const overflowKey = `v1/memory-search/${ctx.nonce}`;
    const overflowPath = `/api/kv/_/${encodeURIComponent(legacyOverflow)}/${encodeURIComponent(overflowKey)}`;
    const index = async (body: Record<string, unknown>, task?: ProjectTask) => {
      const response = await ctx.api("POST", "/api/memory/index", {
        ...task,
        body: task ? { ...body, agentId: task.agentId } : body,
      });
      expectStatus(response, [202], "index memory fixture");
      const id = memoryId(response.json);
      noteIds.push(id);
      return id;
    };
    const get = (id: string, task?: ProjectTask) => ctx.api("GET", `/api/memory/${id}`, task);
    const classify = (id: string, body: Record<string, string>, task?: ProjectTask) =>
      ctx.api("POST", `/api/memory/${id}/visibility`, { ...task, body });
    const search = async (task: ProjectTask, body: Record<string, unknown>, prompt = false) => {
      const response = await ctx.api("POST", "/api/memory/search", {
        ...task,
        headers: prompt ? { ...task.headers, "X-Memory-Consumption": "prompt" } : task.headers,
        body: { query, limit: 5, ...body },
      });
      expectStatus(response, [200], "search for project memory");
      return asRecords(response.json, "results");
    };
    try {
      const otherName = `Other habitat ${ctx.nonce}`;
      const otherId = await index(
        { name: otherName, content: query, scope: "swarm", source: "manual" },
        b,
      );
      other = otherId;
      const linker = await index(
        {
          name: `Habitat links ${ctx.nonce}`,
          content: `${query} Compare [[${otherName}]] for the study.`,
          scope: "swarm",
          source: "manual",
        },
        a,
      );
      const legacy = await index(
        { name: `Legacy habitat ${ctx.nonce}`, content: query, scope: "swarm", source: "manual" },
        a,
      );

      expectStatus(
        await ctx.api("PUT", overflowPath, { ...a, body: { value: { memoryId: otherId } } }),
        [200],
        "seed a legacy memory response spilled under the agent-wide namespace",
      );
      expectStatus(await ctx.api("GET", overflowPath, a), [200], "mode off allows existing spills");

      const externalSource = "github:example/tracker#1";
      const references = [otherId, `memory:${otherId}`, externalSource];
      expectStatus(
        await ctx.api("POST", "/api/memory/rate", {
          ...a,
          body: {
            events: references.map((referencesSource) => ({
              memoryId: legacy,
              source: "llm",
              signal: 1,
              weight: 0.5,
              referencesSource,
            })),
          },
        }),
        [200],
        "store legacy source references",
      );
      const referenceTargets = async (task: ProjectTask) => {
        const response = await ctx.api("GET", `/api/memory/edges?memoryId=${legacy}`, task);
        expectStatus(response, [200], "list memory source references");
        return asRecords(response.json, "edges").map((edge) => edge.to);
      };
      const originalTargets = await referenceTargets(a);
      expect(
        references.every((reference) => originalTargets.includes(reference)),
        "legacy edges contain all source references",
      );

      const before = await get(linker, a);
      expectStatus(before, [200], "mode off keeps swarm reads available");
      expect(
        asRecords(before.json, "links").some((row) => asRecord(row.target).id === otherId),
        "mode-off control must contain the cross-project link",
      );
      expectStatus(await get(otherId, a), [200], "mode off sees other repo memory by ID");

      expectStatus(
        await classify(otherId, { visibility: "project", projectId: projectB }),
        [200],
        "classify B",
      );
      expectStatus(
        await classify(linker, { visibility: "project", projectId: projectA }),
        [200],
        "classify A link",
      );
      const config = await ctx.api("PUT", "/api/config", {
        apiKey: adminKey,
        body: { scope: "global", key: setting, value: "true" },
      });
      expectStatus(config, [200], "enable project memory visibility");
      settingId = asString(asRecord(config.json).id, "configuration ID");
      expect(
        await pollUntil(async () => (await get(legacy, a)).status === 404, 10_000, 100),
        "enabled mode hides a legacy row even from its previous owner",
      );
      expectStatus(await ctx.api("GET", overflowPath, a), [403], "HTTP hides pre-mode overflow");
      expectToolError(
        await callTool(mcp, "kv-get", { namespace: legacyOverflow, key: overflowKey }),
        "MCP hides pre-mode overflow",
        /project visibility/i,
      );

      expectStatus(
        await classify(legacy, { visibility: "shared" }, a),
        [403],
        "worker cannot classify legacy rows",
      );
      expectStatus(
        await classify(legacy, { visibility: "shared" }),
        [200],
        "operator shares legacy row",
      );
      const shared = legacy;
      const visibleTargets = await referenceTargets(a);
      expect(
        visibleTargets.length === 1 && visibleTargets.includes(externalSource),
        "a shared anchor returns external sources while hiding references to B",
      );
      const projectBTargets = await referenceTargets(b);
      expect(
        references.every((reference) => projectBTargets.includes(reference)),
        "B can see its own references from the shared anchor",
      );
      const manual = expectToolOk(
        await callTool(mcp, "memory-store", { name: `A habitat ${ctx.nonce}`, content: query }),
        "store with default project visibility",
      );
      const own = memoryId(manual.data);
      noteIds.push(own);
      expectToolError(
        await callTool(mcp, "memory-store", {
          name: `Forbidden ${ctx.nonce}`,
          content: query,
          visibility: "shared",
        }),
        "worker cannot publish shared memory",
      );

      const explicitlyShared = await index({
        name: `Common tank notes ${ctx.nonce}`,
        content: "The supply cabinet holds the universal water salinity chart.",
        scope: "swarm",
        source: "manual",
        visibility: "shared",
      });
      expectStatus(await get(explicitlyShared, b), [200], "authorized publisher shares new memory");

      const learningText =
        "Tank seal check " +
        ctx.nonce +
        "\nWhen changing the saltwater bath, mark the valve before opening it to preserve the tank's pressure calibration.";
      expectToolOk(
        await callTool(mcp, "store-progress", { learning: learningText }),
        "store task learning",
      );
      expect(
        await pollUntil(
          () =>
            ctx.db.get<{ visibility: string }>(
              sql`SELECT visibility FROM agent_memory WHERE "sourceTaskId" = ${a.taskId} AND content = ${learningText}`,
            )?.visibility === `project:${projectA}`,
          5_000,
          100,
        ),
        "the server persisted the automatic learning in project A",
      );

      expect(
        await pollUntil(
          () =>
            ctx.db.get<{ n: number }>(
              sql`SELECT count(*) AS n FROM agent_memory WHERE id IN (${own}, ${otherId}, ${shared}, ${linker}) AND "embeddingModel" IS NOT NULL`,
            )?.n === 4,
          15_000,
          100,
        ),
        "search fixtures are embedded before recall",
      );
      for (const results of [
        await search(a, {}),
        (await search(a, { intent: "pre-task memory recall" }, true)).filter(
          (row) => Number(row.rawSimilarity ?? row.similarity) > 0.55,
        ),
        asRecords(
          expectToolOk(await callTool(mcp, "memory-search", { query, limit: 5 }), "MCP search")
            .data,
          "results",
        ),
      ]) {
        const ids = results.map((row) => row.id);
        expect(
          ids.includes(own) && ids.includes(shared) && !ids.includes(otherId),
          "recall returns A and shared without B",
        );
      }
      const bridge = (
        task: ProjectTask,
        key: string,
        tool: string,
        args: Record<string, unknown>,
      ) =>
        ctx.api("POST", "/api/mcp-bridge", {
          ...task,
          headers: { ...task.headers, "Idempotency-Key": key },
          body: { tool, args },
        });
      const searchKey = `project-search-${ctx.nonce}`;
      const bridgedB = await bridge(bSameWorker, searchKey, "memory-search", { query, limit: 5 });
      expectStatus(bridgedB, [200], "B searches via the script bridge");
      expect(
        asRecords(bridgedB.json, "results").some((row) => row.id === otherId),
        "bridge control finds B",
      );
      const bridgedA = await bridge(a, searchKey, "memory-search", { query, limit: 5 });
      expectStatus(bridgedA, [200], "A searches via the script bridge with the same key");
      const bridgedIds = asRecords(bridgedA.json, "results").map((row) => row.id);
      expect(
        bridgedIds.includes(own) && !bridgedIds.includes(otherId),
        "a bridge retry cannot reuse another task's recall",
      );

      const writeKey = `project-store-${ctx.nonce}`;
      const bridgedWrite = {
        name: `Unique bridge note ${ctx.nonce}`,
        content: "Pool salinity is recorded next to the air valve each shift.",
      };
      const created = await bridge(a, writeKey, "memory-store", bridgedWrite);
      expectStatus(created, [200], "first bridge write");
      noteIds.push(memoryId(created.json));
      const replay = await bridge(a, writeKey, "memory-store", bridgedWrite);
      expectStatus(replay, [200], "bridge retries a completed store");
      expect(
        replay.headers.get("Idempotent-Replayed") === "true" &&
          asRecord(replay.json).idempotentReplay === true &&
          asRecord(replay.json).memoryIds === undefined,
        "bridge acknowledges a retry without replaying the memory result",
      );

      expectStatus(await get(otherId, b), [200], "B can see its own project memory");
      const forgedContext = await search({ ...a, headers: bSameWorker.headers }, {});
      expect(
        !forgedContext.some((row) => row.id === otherId),
        "a task token cannot select project B through a header",
      );
      expectToolError(
        await callTool(mcp, "store-progress", {
          taskId: bSameWorker.taskId,
          status: "completed",
          output: `${query} This would write output to another project.`,
        }),
        "an A task token cannot create completion memory in B through a different task",
      );
      expectStatus(
        await get(own, aPeer),
        [200],
        "another worker in A can read through a different repository",
      );
      expectStatus(await get(own, b), [404], "B cannot read newly written A memory");
      expectStatus(
        await ctx.api("POST", `/api/tasks/${aPeer.taskId}/finish`, {
          ...aPeer,
          body: { status: "completed", output: "Saved the new tank calibration." },
        }),
        [200],
        "finish the peer task before its stop hook posts a summary",
      );
      const workerToken = await ctx.api("POST", `/api/agents/${aPeer.agentId}/token`, { body: {} });
      expectStatus(workerToken, [200], "mint an agent-level worker token");
      workerTokenId = asString(asRecord(workerToken.json).tokenId, "worker token ID");
      const summary = await ctx.api("POST", "/api/memory/index", {
        agentId: aPeer.agentId,
        apiKey: asString(asRecord(workerToken.json).plaintext, "worker token"),
        body: {
          source: "session_summary",
          sourceTaskId: aPeer.taskId,
          name: "Tank calibration summary",
          content: "Changing the tank gauge requires recording the original needle reading.",
          scope: "agent",
        },
      });
      expectStatus(summary, [202], "worker can index a summary after completing its own task");
      const summaryId = memoryId(summary.json);
      noteIds.push(summaryId);
      expectStatus(
        await get(summaryId, aPeer),
        [200],
        "completed task can read its project summary",
      );
      expectStatus(await get(summaryId, a), [403], "the summary keeps agent-only ownership");

      expectStatus(await get(otherId, a), [404], "A cannot read B by ID");
      expectToolError(
        await callTool(mcp, "memory-get", { memoryId: otherId }),
        "MCP denies B by ID",
      );
      const after = await get(linker, a);
      expectStatus(after, [200], "A can read its linker");
      expect(
        !asRecords(after.json, "links").some(
          (row) => row.target && asRecord(row.target).id === otherId,
        ),
        "resolved related memory in B is hidden",
      );
      expect(
        !(await search(a, { keyPrefix: "swarm/" })).some((row) => row.id === otherId),
        "a caller filter cannot widen project visibility",
      );

      expectStatus(
        await ctx.api("POST", "/api/tasks", {
          ...a,
          body: {
            task: "try other project",
            agentId: a.agentId,
            routingReason: "human_pinned",
            memoryProjectId: projectB,
          },
        }),
        [403],
        "worker cannot self-assign a project",
      );
      expectStatus(
        await ctx.api("POST", "/api/db-query", { ...a, body: { sql: "SELECT 1" } }),
        [403],
        "worker SQL cannot bypass project visibility",
      );
      expectToolError(
        await callTool(mcp, "db-query", { sql: "SELECT 1" }),
        "MCP SQL uses the same project mode restriction",
        /project memory visibility/i,
      );
    } finally {
      await mcp.close();
      if (settingId && other) {
        const otherId = other;
        expectStatus(
          await ctx.api("DELETE", `/api/config/${settingId}`, { apiKey: adminKey }),
          [200],
          "reset project memory visibility",
        );
        expect(
          await pollUntil(async () => (await get(otherId, a)).status === 200, 10_000, 100),
          "mode off restores prior swarm recall",
        );
      }
      await ctx.api("DELETE", overflowPath, a);
      for (const id of noteIds) await ctx.api("DELETE", `/api/memory/${id}`);
      if (workerTokenId) await ctx.api("DELETE", `/api/sessions/tokens/${workerTokenId}`);
      for (const task of [a, aPeer, b, bSameWorker]) {
        await ctx.api("DELETE", `/api/sessions/tokens/${task.tokenId}`);
        await ctx.api("POST", `/api/tasks/${task.taskId}/cancel`, {
          body: { reason: "memory isolation fixture" },
        });
        await ctx.api("DELETE", `/api/repos/${task.repoId}`);
      }
    }
  },
};
