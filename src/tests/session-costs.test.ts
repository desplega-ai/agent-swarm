import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { createServer as createHttpServer, type Server } from "node:http";
import {
  closeDb,
  completeTask,
  createAgent,
  createScheduledTask,
  createSessionCost,
  createTaskExtended,
  createUser,
  createWorkflow,
  createWorkflowRun,
  deleteScheduledTask,
  getAllSessionCosts,
  getAttributionByPerson,
  getDashboardCostSummary,
  getDbClient,
  getSessionCostSummary,
  getSessionCostsByAgentId,
  getSessionCostsByTaskId,
  getSessionCostsFiltered,
  initDb,
  insertTaskAttachment,
  recordKeyRateLimitWindows,
  recordKeyUsage,
  setApiKeyPlan,
  UNATTRIBUTED_USER_ID,
} from "../be/db";
import type { SessionCost } from "../types";
import { listenOnFreePort } from "./test-net";

const TEST_DB_PATH = "./test-session-costs.sqlite";

// Helper to parse path segments
function getPathSegments(url: string): string[] {
  const pathEnd = url.indexOf("?");
  const path = pathEnd === -1 ? url : url.slice(0, pathEnd);
  return path.split("/").filter(Boolean);
}

function parseQueryParams(url: string): URLSearchParams {
  const queryIndex = url.indexOf("?");
  if (queryIndex === -1) return new URLSearchParams();
  return new URLSearchParams(url.slice(queryIndex + 1));
}

// Minimal HTTP handler for session costs endpoints
async function handleRequest(
  req: { method: string; url: string },
  body: string,
): Promise<{ status: number; body: unknown }> {
  const pathSegments = getPathSegments(req.url || "");
  const queryParams = parseQueryParams(req.url || "");

  // POST /api/session-costs - Store session cost record
  if (req.method === "POST" && pathSegments[0] === "api" && pathSegments[1] === "session-costs") {
    const parsedBody = JSON.parse(body);

    // Validate required fields
    if (!parsedBody.sessionId || typeof parsedBody.sessionId !== "string") {
      return { status: 400, body: { error: "Missing or invalid 'sessionId' field" } };
    }

    if (!parsedBody.agentId || typeof parsedBody.agentId !== "string") {
      return { status: 400, body: { error: "Missing or invalid 'agentId' field" } };
    }

    if (typeof parsedBody.totalCostUsd !== "number") {
      return { status: 400, body: { error: "Missing or invalid 'totalCostUsd' field" } };
    }

    try {
      const cost = await createSessionCost({
        sessionId: parsedBody.sessionId,
        taskId: parsedBody.taskId || undefined,
        agentId: parsedBody.agentId,
        totalCostUsd: parsedBody.totalCostUsd,
        inputTokens: parsedBody.inputTokens ?? 0,
        outputTokens: parsedBody.outputTokens ?? 0,
        cacheReadTokens: parsedBody.cacheReadTokens ?? 0,
        cacheWriteTokens: parsedBody.cacheWriteTokens ?? 0,
        durationMs: parsedBody.durationMs ?? 0,
        numTurns: parsedBody.numTurns ?? 1,
        model: parsedBody.model || "opus",
        isError: parsedBody.isError ?? false,
      });

      return { status: 201, body: { success: true, cost } };
    } catch (error) {
      console.error("[TEST] Failed to create session cost:", error);
      return { status: 500, body: { error: "Failed to store session cost" } };
    }
  }

  // GET /api/session-costs/summary - Aggregated usage summary
  if (
    req.method === "GET" &&
    pathSegments[0] === "api" &&
    pathSegments[1] === "session-costs" &&
    pathSegments[2] === "summary"
  ) {
    const rawGroupBy = queryParams.get("groupBy");
    const validGroupBy = ["day", "agent", "both"] as const;
    if (rawGroupBy && !validGroupBy.includes(rawGroupBy as (typeof validGroupBy)[number])) {
      return {
        status: 400,
        body: {
          error: `Invalid groupBy value '${rawGroupBy}'. Must be one of: ${validGroupBy.join(", ")}`,
        },
      };
    }
    const summary = await getSessionCostSummary({
      startDate: queryParams.get("startDate") || undefined,
      endDate: queryParams.get("endDate") || undefined,
      agentId: queryParams.get("agentId") || undefined,
      groupBy: (rawGroupBy as "day" | "agent" | "both") || "both",
    });
    return { status: 200, body: summary };
  }

  // GET /api/session-costs/dashboard - Cost today and MTD
  if (
    req.method === "GET" &&
    pathSegments[0] === "api" &&
    pathSegments[1] === "session-costs" &&
    pathSegments[2] === "dashboard"
  ) {
    const dashboardCosts = await getDashboardCostSummary();
    return { status: 200, body: dashboardCosts };
  }

  // GET /api/session-costs - Query session costs with filters
  if (
    req.method === "GET" &&
    pathSegments[0] === "api" &&
    pathSegments[1] === "session-costs" &&
    !pathSegments[2]
  ) {
    const agentId = queryParams.get("agentId");
    const taskId = queryParams.get("taskId");
    const startDate = queryParams.get("startDate");
    const endDate = queryParams.get("endDate");
    const limitParam = queryParams.get("limit");
    const limit = limitParam ? parseInt(limitParam, 10) : 100;

    let costs: SessionCost[];
    if (taskId) {
      costs = await getSessionCostsByTaskId(taskId, limit);
    } else if (startDate || endDate) {
      costs = await getSessionCostsFiltered({
        agentId: agentId || undefined,
        startDate: startDate || undefined,
        endDate: endDate || undefined,
        limit,
      });
    } else if (agentId) {
      costs = await getSessionCostsByAgentId(agentId, limit);
    } else {
      costs = await getAllSessionCosts(limit);
    }

    return { status: 200, body: { costs } };
  }

  return { status: 404, body: { error: "Not found" } };
}

// Create test HTTP server
function createTestServer(): Server {
  return createHttpServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");

    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks).toString();

    const result = await handleRequest({ method: req.method || "GET", url: req.url || "/" }, body);

    res.writeHead(result.status);
    res.end(JSON.stringify(result.body));
  });
}

describe("Session Costs API", () => {
  let server: Server;
  let testAgent: { id: string };

  beforeAll(async () => {
    // Clean up any existing test database
    try {
      await unlink(TEST_DB_PATH);
    } catch {
      // File doesn't exist, that's fine
    }

    // Initialize test database
    initDb(TEST_DB_PATH);

    // Create a test agent
    testAgent = await createAgent({
      name: "Test Cost Agent",
      isLead: false,
      status: "idle",
    });

    // Start test server
    server = createTestServer();
    const port = await listenOnFreePort(server);
    console.log(`Test server listening on port ${port}`);
  });

  afterAll(async () => {
    // Close server
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });

    // Close database
    closeDb();

    // Clean up test database file
    try {
      await unlink(TEST_DB_PATH);
      await unlink(`${TEST_DB_PATH}-wal`);
      await unlink(`${TEST_DB_PATH}-shm`);
    } catch {
      // Files may not exist
    }
  });

  describe("Database Functions", () => {
    test("should create and retrieve session cost by agentId", async () => {
      const cost = await createSessionCost({
        sessionId: "db-test-session-1",
        agentId: testAgent.id,
        totalCostUsd: 0.05,
        durationMs: 5000,
        numTurns: 3,
        model: "opus",
      });

      expect(cost.id).toBeDefined();
      expect(cost.sessionId).toBe("db-test-session-1");
      expect(cost.agentId).toBe(testAgent.id);
      expect(cost.totalCostUsd).toBe(0.05);
      expect(cost.durationMs).toBe(5000);
      expect(cost.numTurns).toBe(3);
      expect(cost.model).toBe("opus");
      expect(cost.isError).toBe(false);
      expect(cost.inputTokens).toBe(0);
      expect(cost.outputTokens).toBe(0);
      expect(cost.cacheReadTokens).toBeNull();
      expect(cost.cacheWriteTokens).toBeNull();

      // Retrieve by agentId
      const costs = await getSessionCostsByAgentId(testAgent.id);
      expect(costs.length).toBeGreaterThanOrEqual(1);
      expect(costs.find((c) => c.id === cost.id)).toBeDefined();
    });

    test("should create session cost with taskId", async () => {
      const task = await createTaskExtended("Test task for session cost");

      const cost = await createSessionCost({
        sessionId: "db-test-session-2",
        taskId: task.id,
        agentId: testAgent.id,
        totalCostUsd: 0.1,
        durationMs: 10000,
        numTurns: 5,
        model: "sonnet",
      });

      expect(cost.taskId).toBe(task.id);

      // Retrieve by taskId
      const costs = await getSessionCostsByTaskId(task.id);
      expect(costs.length).toBe(1);
      expect(costs[0]?.sessionId).toBe("db-test-session-2");
      expect(costs[0]?.totalCostUsd).toBe(0.1);
    });
  });

  describe("Database: getSessionCostSummary", () => {
    test("byUser splits requester spend from unattributed spend", async () => {
      const agent = await createAgent({ name: "ByUser Agent", isLead: false, status: "idle" });
      const user = await createUser({ name: "ByUser Requester" });
      const attributed = await createTaskExtended("Requested task", { requestedByUserId: user.id });
      const autonomous = await createTaskExtended("Heartbeat task");

      await createSessionCost({
        sessionId: "by-user-attributed",
        taskId: attributed.id,
        agentId: agent.id,
        totalCostUsd: 0.75,
        durationMs: 1000,
        numTurns: 1,
        model: "opus",
      });
      await createSessionCost({
        sessionId: "by-user-unattributed",
        taskId: autonomous.id,
        agentId: agent.id,
        totalCostUsd: 0.25,
        durationMs: 1000,
        numTurns: 1,
        model: "opus",
      });

      const summary = await getSessionCostSummary({ agentId: agent.id, groupBy: "user" });

      expect(summary.daily.length).toBe(0);
      expect(summary.byAgent.length).toBe(0);
      // The unattributed bucket is a row of its own, never folded into a person.
      const byUser = new Map(summary.byUser.map((r) => [r.userId, r]));
      expect(byUser.get(user.id)?.costUsd).toBeCloseTo(0.75, 5);
      expect(byUser.get(user.id)?.tasks).toBe(1);
      expect(byUser.get(null)?.costUsd).toBeCloseTo(0.25, 5);
      // Coverage stat: 0.75 of 1.00 carries a named requester.
      expect(summary.totals.attributedCostUsd).toBeCloseTo(0.75, 5);
      expect(summary.totals.totalCostUsd).toBeCloseTo(1.0, 5);
    });

    test("userId filter selects one requester, and `unattributed` selects the rest", async () => {
      const agent = await createAgent({ name: "UserFilter Agent", isLead: false, status: "idle" });
      const user = await createUser({ name: "UserFilter Requester" });
      const attributed = await createTaskExtended("Requested task", { requestedByUserId: user.id });
      const autonomous = await createTaskExtended("Autonomous task");

      await createSessionCost({
        sessionId: "user-filter-attributed",
        taskId: attributed.id,
        agentId: agent.id,
        totalCostUsd: 0.4,
        durationMs: 1000,
        numTurns: 1,
        model: "opus",
      });
      await createSessionCost({
        sessionId: "user-filter-unattributed",
        taskId: autonomous.id,
        agentId: agent.id,
        totalCostUsd: 0.6,
        durationMs: 1000,
        numTurns: 1,
        model: "opus",
      });

      const mine = await getSessionCostSummary({
        agentId: agent.id,
        userId: user.id,
        groupBy: "user",
      });
      expect(mine.totals.totalCostUsd).toBeCloseTo(0.4, 5);
      expect(mine.byUser.length).toBe(1);
      expect(mine.byUser[0]?.userId).toBe(user.id);

      const none = await getSessionCostSummary({
        agentId: agent.id,
        userId: UNATTRIBUTED_USER_ID,
        groupBy: "user",
      });
      expect(none.totals.totalCostUsd).toBeCloseTo(0.6, 5);
      expect(none.totals.attributedCostUsd).toBe(0);
      expect(none.byUser.length).toBe(1);
      expect(none.byUser[0]?.userId).toBe(null);
    });

    test("attributableCostUsd excludes structurally-human-free cost from the coverage denominator", async () => {
      const agent = await createAgent({ name: "Denominator Agent", isLead: false, status: "idle" });
      const user = await createUser({ name: "Denominator Requester" });
      const workflowUser = await createUser({ name: "Workflow Schedule Requester" });
      const humanWork = await createTaskExtended("Human-requested work", {
        requestedByUserId: user.id,
      });
      // Structurally human-free: no human requester belongs on a heartbeat-checklist
      // task by construction, even though this row carries one (a stale/inherited
      // id) — it must be excluded from BOTH sides of the coverage ratio.
      const heartbeat = await createTaskExtended("Heartbeat checklist", {
        taskType: "heartbeat-checklist",
        requestedByUserId: user.id,
      });
      const legacyHeartbeat = await createTaskExtended("Legacy heartbeat", {
        taskType: "heartbeat",
        requestedByUserId: user.id,
      });
      const tagOnlyHeartbeat = await createTaskExtended("Tag-only heartbeat", {
        tags: ["heartbeat"],
        requestedByUserId: user.id,
      });
      const scheduled = await createTaskExtended("Scheduled run", { source: "schedule" });
      const scheduledChild = await createTaskExtended("Autonomous schedule child", {
        parentTaskId: scheduled.id,
      });
      const scheduledGrandchild = await createTaskExtended("Autonomous schedule grandchild", {
        parentTaskId: scheduledChild.id,
      });
      const scheduledHumanHandoff = await createTaskExtended("Schedule handed to a human", {
        parentTaskId: scheduled.id,
        requestedByUserId: user.id,
      });
      const humanScheduled = await createTaskExtended("Human-created scheduled run", {
        source: "schedule",
        requestedByUserId: user.id,
      });
      const workflow = await createWorkflow({
        name: `denominator-workflow-${crypto.randomUUID()}`,
        definition: { nodes: [] },
      });
      const autonomousWorkflowSchedule = await createScheduledTask({
        name: `denominator-autonomous-workflow-schedule-${crypto.randomUUID()}`,
        intervalMs: 60_000,
        targetType: "workflow",
        workflowId: workflow.id,
      });
      const autonomousWorkflowRun = await createWorkflowRun({
        id: crypto.randomUUID(),
        workflowId: workflow.id,
        triggerType: "schedule",
        triggerData: { scheduleId: autonomousWorkflowSchedule.id },
      });
      const autonomousWorkflowRoot = await createTaskExtended(
        "Autonomous scheduled workflow root",
        {
          source: "workflow",
          workflowRunId: autonomousWorkflowRun.id,
        },
      );
      const humanWorkflowSchedule = await createScheduledTask({
        name: `denominator-human-workflow-schedule-${crypto.randomUUID()}`,
        intervalMs: 60_000,
        targetType: "workflow",
        workflowId: workflow.id,
        createdBy: workflowUser.id,
      });
      const humanWorkflowRun = await createWorkflowRun({
        id: crypto.randomUUID(),
        workflowId: workflow.id,
        triggerType: "schedule",
        triggerData: { scheduleId: humanWorkflowSchedule.id },
        createdBy: workflowUser.id,
      });
      const humanWorkflowRoot = await createTaskExtended("Human-created scheduled workflow root", {
        source: "workflow",
        workflowRunId: humanWorkflowRun.id,
        requestedByUserId: workflowUser.id,
      });
      const manualWorkflowRun = await createWorkflowRun({
        id: crypto.randomUUID(),
        workflowId: workflow.id,
        // Caller-controlled trigger data can mimic the scheduled payload; the
        // server-owned workflow_runs.triggerType must remain authoritative.
        triggerData: {
          triggerType: "schedule",
          scheduleId: autonomousWorkflowSchedule.id,
          scheduleName: autonomousWorkflowSchedule.name,
          scheduleCreatedBy: null,
          firedAt: new Date().toISOString(),
        },
      });
      const manualWorkflowRoot = await createTaskExtended("Requester-less manual workflow root", {
        source: "workflow",
        workflowRunId: manualWorkflowRun.id,
      });
      // Historical classification must not depend on the live schedule row.
      expect(await deleteScheduledTask(autonomousWorkflowSchedule.id)).toBe(true);

      await createSessionCost({
        sessionId: "denom-human",
        taskId: humanWork.id,
        agentId: agent.id,
        totalCostUsd: 1.0,
        durationMs: 1000,
        numTurns: 1,
        model: "opus",
      });
      await createSessionCost({
        sessionId: "denom-heartbeat",
        taskId: heartbeat.id,
        agentId: agent.id,
        totalCostUsd: 2.0,
        durationMs: 1000,
        numTurns: 1,
        model: "opus",
      });
      await createSessionCost({
        sessionId: "denom-legacy-heartbeat",
        taskId: legacyHeartbeat.id,
        agentId: agent.id,
        totalCostUsd: 4.0,
        durationMs: 1000,
        numTurns: 1,
        model: "opus",
      });
      await createSessionCost({
        sessionId: "denom-scheduled",
        taskId: scheduled.id,
        agentId: agent.id,
        totalCostUsd: 3.0,
        durationMs: 1000,
        numTurns: 1,
        model: "opus",
      });
      await createSessionCost({
        sessionId: "denom-tag-only-heartbeat",
        taskId: tagOnlyHeartbeat.id,
        agentId: agent.id,
        totalCostUsd: 5.0,
        durationMs: 1000,
        numTurns: 1,
        model: "opus",
      });
      await createSessionCost({
        sessionId: "denom-human-scheduled",
        taskId: humanScheduled.id,
        agentId: agent.id,
        totalCostUsd: 6.0,
        durationMs: 1000,
        numTurns: 1,
        model: "opus",
      });
      await createSessionCost({
        sessionId: "denom-scheduled-grandchild",
        taskId: scheduledGrandchild.id,
        agentId: agent.id,
        totalCostUsd: 8.0,
        durationMs: 1000,
        numTurns: 1,
        model: "opus",
      });
      await createSessionCost({
        sessionId: "denom-scheduled-human-handoff",
        taskId: scheduledHumanHandoff.id,
        agentId: agent.id,
        totalCostUsd: 9.0,
        durationMs: 1000,
        numTurns: 1,
        model: "opus",
      });
      await createSessionCost({
        sessionId: "denom-autonomous-workflow-root",
        taskId: autonomousWorkflowRoot.id,
        agentId: agent.id,
        totalCostUsd: 10.0,
        durationMs: 1000,
        numTurns: 1,
        model: "opus",
      });
      await createSessionCost({
        sessionId: "denom-human-workflow-root",
        taskId: humanWorkflowRoot.id,
        agentId: agent.id,
        totalCostUsd: 11.0,
        durationMs: 1000,
        numTurns: 1,
        model: "opus",
      });
      await createSessionCost({
        sessionId: "denom-manual-workflow-root",
        taskId: manualWorkflowRoot.id,
        agentId: agent.id,
        totalCostUsd: 12.0,
        durationMs: 1000,
        numTurns: 1,
        model: "opus",
      });

      const summary = await getSessionCostSummary({ agentId: agent.id, groupBy: "both" });

      expect(summary.totals.totalCostUsd).toBeCloseTo(71.0, 5);
      // Direct human work, a human-created schedule, and an explicitly
      // attributed handoff stay attributed, including a workflow root launched
      // by a human-created schedule. Stale heartbeat requesters, autonomous
      // schedule descendants, and creatorless scheduled workflow roots do not.
      expect(summary.totals.attributedCostUsd).toBeCloseTo(27.0, 5);
      // Denominator drops both heartbeat task types, the tag-only legacy
      // representation, autonomous scheduled cost and its grandchild, and the
      // creatorless scheduled workflow root (2.0 + 4.0 + 5.0 + 3.0 + 8.0 +
      // 10.0), leaving the human work plus the requester-less manual workflow
      // run in the population that could carry a human requester.
      expect(summary.totals.attributableCostUsd).toBeCloseTo(39.0, 5);
      expect(summary.totals.excludedCostUsd).toBeCloseTo(32.0, 5);
      expect(summary.totals.excludedTaskCount).toBe(6);

      expect(summary.byUser.find((row) => row.userId === user.id)?.costUsd).toBeCloseTo(16.0, 5);
      expect(summary.byUser.find((row) => row.userId === workflowUser.id)?.costUsd).toBeCloseTo(
        11.0,
        5,
      );
      expect(summary.byUser.find((row) => row.userId === null)?.costUsd).toBeCloseTo(44.0, 5);

      const mine = await getSessionCostSummary({
        agentId: agent.id,
        userId: user.id,
        groupBy: "user",
      });
      expect(mine.totals.totalCostUsd).toBeCloseTo(16.0, 5);
      expect(mine.byUser).toHaveLength(1);
      expect(mine.byUser[0]?.userId).toBe(user.id);

      const autonomous = await getSessionCostSummary({
        agentId: agent.id,
        userId: UNATTRIBUTED_USER_ID,
        groupBy: "user",
      });
      expect(autonomous.totals.totalCostUsd).toBeCloseTo(44.0, 5);
      expect(autonomous.byUser).toHaveLength(1);
      expect(autonomous.byUser[0]?.userId).toBe(null);

      const attribution = await getAttributionByPerson({});
      const workflowPerson = attribution.find((row) => row.userId === workflowUser.id);
      // Of the two workflow roots above, only the one launched by the
      // human-created schedule belongs in the per-person report.
      expect(workflowPerson?.problemsInitiated).toBe(1);
    });

    test("inherited requesters do not end human-free propagation", async () => {
      const agent = await createAgent({
        name: "Inherited Requester Agent",
        isLead: false,
        status: "idle",
      });
      const user = await createUser({ name: "Inherited Requester" });
      const heartbeat = await createTaskExtended("Stale attributed heartbeat", {
        taskType: "heartbeat-checklist",
        requestedByUserId: user.id,
      });
      const inheritedChild = await createTaskExtended("Autonomous heartbeat child", {
        parentTaskId: heartbeat.id,
      });
      const explicitHandoff = await createTaskExtended("Explicit human handoff", {
        parentTaskId: heartbeat.id,
        requestedByUserId: user.id,
      });

      await createSessionCost({
        sessionId: "inherited-requester-child",
        taskId: inheritedChild.id,
        agentId: agent.id,
        totalCostUsd: 2,
        durationMs: 1000,
        numTurns: 1,
        model: "opus",
      });
      await createSessionCost({
        sessionId: "explicit-requester-handoff",
        taskId: explicitHandoff.id,
        agentId: agent.id,
        totalCostUsd: 3,
        durationMs: 1000,
        numTurns: 1,
        model: "opus",
      });

      const summary = await getSessionCostSummary({ agentId: agent.id, groupBy: "user" });
      expect(summary.totals.totalCostUsd).toBe(5);
      expect(summary.totals.attributedCostUsd).toBe(3);
      expect(summary.totals.attributableCostUsd).toBe(3);
      expect(summary.totals.excludedCostUsd).toBe(2);
      expect(summary.byUser.find((row) => row.userId === user.id)?.costUsd).toBe(3);
      expect(summary.byUser.find((row) => row.userId === null)?.costUsd).toBe(2);
    });

    test("byCredential splits subscription and API-key spend, with the plan of each credential", async () => {
      const agent = await createAgent({ name: "Credential Agent", isLead: false, status: "idle" });
      const claudeTask = await createTaskExtended("On a Claude subscription");
      const codexTask = await createTaskExtended("On a ChatGPT subscription");
      const keyTask = await createTaskExtended("On an API key");
      await recordKeyUsage("CLAUDE_CODE_OAUTH_TOKEN", "cl4ud", 0, claudeTask.id);
      await recordKeyUsage("CODEX_OAUTH", "c0dex", 0, codexTask.id, "global", null, "chatgpt_pro");
      await recordKeyUsage("OPENROUTER_API_KEY", "0rkey", 0, keyTask.id);
      await setApiKeyPlan("CLAUDE_CODE_OAUTH_TOKEN", "cl4ud", "claude_max_5x");
      for (const [task, cost] of [
        [claudeTask, 4],
        [codexTask, 2],
        [keyTask, 1],
      ] as const) {
        await createSessionCost({
          credentialKeyType:
            task.id === claudeTask.id
              ? "CLAUDE_CODE_OAUTH_TOKEN"
              : task.id === codexTask.id
                ? "CODEX_OAUTH"
                : "OPENROUTER_API_KEY",
          credentialKeySuffix:
            task.id === claudeTask.id ? "cl4ud" : task.id === codexTask.id ? "c0dex" : "0rkey",
          sessionId: `credential-${task.id}`,
          taskId: task.id,
          agentId: agent.id,
          totalCostUsd: cost,
          durationMs: 1000,
          numTurns: 1,
          model: "opus",
        });
      }

      const summary = await getSessionCostSummary({ agentId: agent.id, groupBy: "both" });
      expect(summary.totals.subscriptionCostUsd).toBe(6);
      expect(summary.daily.reduce((sum, day) => sum + day.subscriptionCostUsd, 0)).toBe(6);
      const byKey = new Map(summary.byCredential.map((row) => [row.keySuffix, row]));
      expect(byKey.get("cl4ud")).toMatchObject({
        subscription: true,
        plan: "claude_max_5x",
        planSource: "manual",
        costUsd: 4,
        sessions: 1,
      });
      expect(byKey.get("c0dex")).toMatchObject({
        subscription: true,
        plan: null,
        planSource: "detected",
        costUsd: 2,
      });
      expect(byKey.get("0rkey")).toMatchObject({ subscription: false, plan: null, costUsd: 1 });
    });

    test("a detected plan never replaces a manual one, and clearing the manual plan lets detection apply", async () => {
      const task = await createTaskExtended("Codex plan precedence");
      await recordKeyUsage("CODEX_OAUTH", "pr3c3", 0, task.id, "global", null, "chatgpt_plus");
      expect(await setApiKeyPlan("CODEX_OAUTH", "pr3c3", "chatgpt_business")).toBe(true);
      await recordKeyUsage("CODEX_OAUTH", "pr3c3", 0, task.id, "global", null, "chatgpt_pro");
      const planOf = async () =>
        getDbClient().get<{ plan: string | null; planSource: string | null }>(
          "SELECT plan, planSource FROM api_key_status WHERE keySuffix = 'pr3c3'",
        );
      expect(await planOf()).toEqual({ plan: "chatgpt_business", planSource: "manual" });

      await setApiKeyPlan("CODEX_OAUTH", "pr3c3", null);
      expect(await planOf()).toEqual({ plan: null, planSource: null });
      await recordKeyUsage("CODEX_OAUTH", "pr3c3", 0, task.id, "global", null, "chatgpt_pro");
      expect(await planOf()).toEqual({ plan: null, planSource: "detected" });
      expect(await setApiKeyPlan("CODEX_OAUTH", "n0key", "chatgpt_pro")).toBe(false);
    });

    test("a Claude window report does not create an unsupported estimate", async () => {
      const agent = await createAgent({ name: "Estimate Agent", isLead: false, status: "idle" });
      const task = await createTaskExtended("Weekly Claude usage");
      await recordKeyUsage("CLAUDE_CODE_OAUTH_TOKEN", "3stim", 0, task.id);
      await createSessionCost({
        sessionId: "estimate-weekly",
        taskId: task.id,
        agentId: agent.id,
        totalCostUsd: 250,
        durationMs: 1000,
        numTurns: 1,
        model: "opus",
      });
      const resetsAt = Math.floor(Date.now() / 1000) + 3 * 24 * 3600;
      const report = (utilization: number) =>
        recordKeyRateLimitWindows("CLAUDE_CODE_OAUTH_TOKEN", "3stim", 0, {
          seven_day: {
            status: "allowed",
            utilization,
            resetsAt,
            lastSeenAt: new Date().toISOString(),
          },
        });
      const planOf = async () =>
        getDbClient().get<{ plan: string | null; planSource: string | null }>(
          "SELECT plan, planSource FROM api_key_status WHERE keySuffix = '3stim'",
        );

      await report(0.1);
      expect(await planOf()).toEqual({ plan: null, planSource: null });
      await report(0.5);
      expect(await planOf()).toEqual({ plan: null, planSource: null });
      await setApiKeyPlan("CLAUDE_CODE_OAUTH_TOKEN", "3stim", "claude_team_premium");
      await report(0.125);
      await report(0.5);
      expect(await planOf()).toEqual({ plan: "claude_team_premium", planSource: "manual" });
    });
  });

  describe("Database: getAttributionByPerson", () => {
    test("counts root tasks only, and reach across the full task tree", async () => {
      const agentA = await createAgent({
        name: "Attribution Agent A",
        isLead: false,
        status: "idle",
      });
      const agentB = await createAgent({
        name: "Attribution Agent B",
        isLead: false,
        status: "idle",
      });
      const user = await createUser({ name: "Attribution Requester" });

      const root = await createTaskExtended("Root problem", {
        requestedByUserId: user.id,
        vcsRepo: "desplega-ai/agent-swarm",
        agentId: agentA.id,
      });
      // Fan-out child of the same root — must NOT inflate problemsInitiated,
      // but DOES count toward reach (a second agent engaged).
      await createTaskExtended("Fan-out child", {
        requestedByUserId: user.id,
        parentTaskId: root.id,
        agentId: agentB.id,
        vcsRepo: "desplega-ai/agent-swarm",
      });
      // Structurally human-free despite a (stale) requester — excluded from
      // both problemsInitiated and reach.
      await createTaskExtended("Heartbeat noise", {
        requestedByUserId: user.id,
        taskType: "heartbeat-checklist",
      });
      await createTaskExtended("Legacy heartbeat noise", {
        requestedByUserId: user.id,
        taskType: "heartbeat",
      });
      await createTaskExtended("Tag-only heartbeat noise", {
        requestedByUserId: user.id,
        tags: ["heartbeat"],
      });
      await createTaskExtended("Human-created schedule", {
        requestedByUserId: user.id,
        source: "schedule",
        agentId: agentA.id,
        vcsRepo: "desplega-ai/agent-swarm",
      });

      const rows = await getAttributionByPerson({});
      const mine = rows.find((r) => r.userId === user.id);
      expect(mine).toBeDefined();
      expect(mine?.problemsInitiated).toBe(2);
      expect(mine?.agentsReached).toBe(2);
      expect(mine?.reposReached).toBe(1);
      expect(mine?.firstPassYield).toBe(null);
    });

    test("counts GitHub PR and GitLab MR evidence as shipped", async () => {
      const agent = await createAgent({ name: "Shipped Agent", isLead: false, status: "idle" });
      const user = await createUser({ name: "Shipped Requester" });

      const shippedViaAttachment = await createTaskExtended("Shipped via attachment", {
        requestedByUserId: user.id,
      });
      const attachmentChild = await createTaskExtended("Child with shipping evidence", {
        parentTaskId: shippedViaAttachment.id,
        requestedByUserId: user.id,
      });
      await insertTaskAttachment({
        taskId: attachmentChild.id,
        agentId: agent.id,
        name: "PR",
        kind: "url",
        url: "https://github.com/desplega-ai/agent-swarm/pull/1234",
      });
      await completeTask(shippedViaAttachment.id);

      const shippedViaOutput = await createTaskExtended("Shipped via output fallback", {
        requestedByUserId: user.id,
      });
      await completeTask(
        shippedViaOutput.id,
        "Opened https://github.com/desplega-ai/agent-swarm/pull/5678",
      );

      const shippedViaGitLabAttachment = await createTaskExtended("Shipped via GitLab attachment", {
        requestedByUserId: user.id,
        vcsProvider: "gitlab",
      });
      const gitLabAttachmentChild = await createTaskExtended(
        "Child with GitLab shipping evidence",
        {
          parentTaskId: shippedViaGitLabAttachment.id,
          requestedByUserId: user.id,
        },
      );
      await insertTaskAttachment({
        taskId: gitLabAttachmentChild.id,
        agentId: agent.id,
        name: "MR",
        kind: "url",
        url: "https://gitlab.example.com/group/project/-/merge_requests/1234",
      });
      await completeTask(shippedViaGitLabAttachment.id);

      const shippedViaGitLabOutput = await createTaskExtended("Shipped via GitLab output", {
        requestedByUserId: user.id,
        vcsProvider: "gitlab",
      });
      await completeTask(
        shippedViaGitLabOutput.id,
        "Opened https://gitlab.internal/group/project/-/merge_requests/5678",
      );

      const notShipped = await createTaskExtended("Not shipped", { requestedByUserId: user.id });
      await completeTask(notShipped.id, "Just some notes, no PR");

      const rows = await getAttributionByPerson({});
      const mine = rows.find((r) => r.userId === user.id);
      expect(mine?.problemsInitiated).toBe(5);
      expect(mine?.problemsShipped).toBe(4);
    });

    test("respects the date range filter", async () => {
      const user = await createUser({ name: "Date Range Requester" });
      const inRange = await createTaskExtended("In range", { requestedByUserId: user.id });
      await getDbClient().run("UPDATE agent_tasks SET createdAt = ? WHERE id = ?", [
        "2026-08-19T23:59:59.000Z",
        inRange.id,
      ]);

      const past = await getAttributionByPerson({ endDate: "2026-08-18" });
      expect(past.find((r) => r.userId === user.id)).toBeUndefined();

      const present = await getAttributionByPerson({
        startDate: "2026-08-19",
        endDate: "2026-08-19",
      });
      expect(present.find((r) => r.userId === user.id)?.problemsInitiated).toBe(1);
    });
  });

  describe("Database: getAttributionByPerson — old/new SQL parity", () => {
    // Test-only copy of the pre-rewrite `rootRows` statement (src/be/db.ts,
    // the "Old" SQL in the perf plan). ROOT_HUMAN_FREE_SQL is inlined verbatim
    // because the production constant is module-private. Kept here so this
    // suite pins the OLD semantics as an independent oracle: it must agree
    // with `getAttributionByPerson` both before the GROUP BY rewrite (where
    // the two are byte-identical) and after (where they must stay
    // equivalent), so a future edit that drifts the SQL's meaning fails here.
    function oldRootRowsSql(extraCondition?: string): string {
      return `WITH RECURSIVE selected_roots(id, requestedByUserId, status, output) AS (
    SELECT t.id, t.requestedByUserId, t.status, t.output
    FROM agent_tasks t
    WHERE t.requestedByUserId IS NOT NULL${extraCondition ? ` ${extraCondition}` : ""} AND t.parentTaskId IS NULL AND NOT (
        COALESCE(t.taskType, '') IN ('heartbeat', 'heartbeat-checklist', 'boot-triage')
        OR COALESCE(t.tags, '[]') LIKE '%"heartbeat"%'
        OR (COALESCE(t.source, '') = 'schedule' AND t.requestedByUserId IS NULL)
        OR (
          COALESCE(t.source, '') = 'workflow'
          AND t.requestedByUserId IS NULL
          AND EXISTS (
            SELECT 1
            FROM workflow_runs run
            WHERE run.id = t.workflowRunId
              AND run.triggerType = 'schedule'
              AND run.created_by IS NULL
          )
        )
      )
  ),
  task_tree(rootId, taskId, output) AS (
    SELECT id, id, output
    FROM selected_roots

    UNION ALL

    SELECT tree.rootId, child.id, child.output
    FROM agent_tasks child
    JOIN task_tree tree ON child.parentTaskId = tree.taskId
  )
  SELECT
    t.requestedByUserId as userId,
    COUNT(*) as initiated,
    SUM(CASE WHEN t.status = 'completed' AND (
      EXISTS (
        SELECT 1
        FROM task_tree tree
        JOIN task_attachments ta ON ta.task_id = tree.taskId
        WHERE tree.rootId = t.id
          AND ta.kind = 'url'
          AND (
            ta.url LIKE '%github.com/%/pull/%'
            OR ta.url LIKE '%/-/merge_requests/%'
          )
      )
      OR EXISTS (
        SELECT 1 FROM task_attachments ta
        JOIN task_tree tree ON tree.taskId = ta.task_id
        WHERE tree.rootId = t.id AND ta.kind = 'page'
      )
      OR EXISTS (
        SELECT 1 FROM task_tree tree
        WHERE tree.rootId = t.id
          AND (
            tree.output LIKE '%github.com/%/pull/%'
            OR tree.output LIKE '%/-/merge_requests/%'
          )
      )
    ) THEN 1 ELSE 0 END) as shipped
  FROM selected_roots t
  GROUP BY t.requestedByUserId`;
    }

    type OldRootRow = { userId: string; initiated: number; shipped: number };

    async function oldRowForUser(
      userId: string,
      extraCondition?: string,
      extraParams: string[] = [],
    ): Promise<OldRootRow | undefined> {
      const rows = await getDbClient().query<OldRootRow>(
        oldRootRowsSql(extraCondition),
        extraParams,
      );
      return rows.find((r) => r.userId === userId);
    }

    test("case 7: qualifying evidence on two different descendants of one root keeps problemsInitiated at 1", async () => {
      const agent = await createAgent({ name: "Parity Agent 7", isLead: false, status: "idle" });
      const user = await createUser({ name: "Parity Case 7" });
      const root = await createTaskExtended("Root", { requestedByUserId: user.id });
      const childA = await createTaskExtended("Child A", {
        parentTaskId: root.id,
        requestedByUserId: user.id,
      });
      const childB = await createTaskExtended("Child B", {
        parentTaskId: root.id,
        requestedByUserId: user.id,
      });
      await insertTaskAttachment({
        taskId: childA.id,
        agentId: agent.id,
        name: "PR",
        kind: "url",
        url: "https://github.com/desplega-ai/agent-swarm/pull/9004",
      });
      await completeTask(childB.id, "Opened https://github.com/desplega-ai/agent-swarm/pull/9005");
      await completeTask(root.id);

      const oldRow = await oldRowForUser(user.id);
      const newRow = (await getAttributionByPerson({})).find((r) => r.userId === user.id);

      expect(oldRow?.initiated).toBe(1);
      expect(oldRow?.shipped).toBe(1);
      expect(newRow?.problemsInitiated).toBe(1);
      expect(newRow?.problemsShipped).toBe(1);
    });
  });
});
