import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import { unlink } from "node:fs/promises";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import {
  closeDb,
  createAgent,
  createUser,
  getDbClient,
  getWorkflowRun,
  getWorkflowVersions,
  initDb,
  listWorkflowRuns,
} from "../be/db";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { handleWorkflows } from "../http/workflows";
import type { Workflow, WorkflowDefinition, WorkflowRun } from "../types";
import { initWorkflows, stopRetryPoller, workflowEventBus } from "../workflows";
import { listenOnFreePort } from "./test-net";
import { waitForRunStatus } from "./workflow-wait";

const TEST_DB_PATH = "./test-workflow-http-v2.sqlite";

// ─── Test Server ─────────────────────────────────────────────

function createTestServer(): Server {
  return createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("Content-Type", "application/json");
    const pathSegments = getPathSegments(req.url || "");
    const queryParams = parseQueryParams(req.url || "");
    const myAgentId = req.headers["x-agent-id"] as string | undefined;

    const handled = await handleWorkflows(req, res, pathSegments, queryParams, myAgentId);
    if (!handled) {
      res.writeHead(404);
      res.end(JSON.stringify({ error: "Not found" }));
    }
  });
}

// ─── Helpers ────────────────────────────────────────────────

let baseUrl = "";
const headers = {
  "Content-Type": "application/json",
  "X-Agent-ID": crypto.randomUUID(),
};

function simpleDefinition(): WorkflowDefinition {
  return {
    nodes: [
      {
        id: "n1",
        type: "notify",
        config: { channel: "swarm", template: "test" },
      },
    ],
  };
}

async function createTestWorkflow(overrides?: Record<string, unknown>): Promise<Workflow> {
  const res = await fetch(`${baseUrl}/api/workflows`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: `test-wf-${crypto.randomUUID().slice(0, 8)}`,
      definition: simpleDefinition(),
      ...overrides,
    }),
  });
  return (await res.json()) as Workflow;
}

async function waitForWorkflowRuns(workflowId: string, count: number): Promise<WorkflowRun[]> {
  const deadline = Date.now() + 1_000;
  do {
    const runs = await listWorkflowRuns(workflowId);
    if (runs.length === count) return runs;
    await new Promise((resolve) => setTimeout(resolve, 10));
  } while (Date.now() < deadline);
  return listWorkflowRuns(workflowId);
}

// ─── Setup / Teardown ────────────────────────────────────────

describe("Workflow HTTP API v2", () => {
  let server: Server;

  beforeAll(async () => {
    try {
      await unlink(TEST_DB_PATH);
    } catch {
      // ignore
    }
    initDb(TEST_DB_PATH);
    await createAgent({ id: headers["X-Agent-ID"], name: "workflow-http", status: "idle" });
    await initWorkflows();

    server = createTestServer();
    const port = await listenOnFreePort(server);
    baseUrl = `http://localhost:${port}`;
  });

  afterAll(async () => {
    stopRetryPoller();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDb();
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        await unlink(`${TEST_DB_PATH}${suffix}`);
      } catch {
        // ignore
      }
    }
  });

  // ─── UPDATE ──────────────────────────────────────────────

  describe("PUT /api/workflows/:id (update)", () => {
    test("creates version snapshot on update", async () => {
      const workflow = await createTestWorkflow({
        params: { REPO_URL: "acme/widgets" },
        requiredParams: ["REPO_URL"],
        requires: ["github"],
      });

      // First update
      const res1 = await fetch(`${baseUrl}/api/workflows/${workflow.id}`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ description: "updated once" }),
      });
      expect(res1.status).toBe(200);

      // Second update
      const res2 = await fetch(`${baseUrl}/api/workflows/${workflow.id}`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ description: "updated twice" }),
      });
      expect(res2.status).toBe(200);

      // Verify versions were created
      const versions = await getWorkflowVersions(workflow.id);
      expect(versions.length).toBe(2);
      // Version 1 should have original description (undefined)
      expect(versions.find((v) => v.version === 1)?.snapshot.description).toBeUndefined();
      // Version 2 should have "updated once"
      expect(versions.find((v) => v.version === 2)?.snapshot.description).toBe("updated once");
      expect(versions.find((v) => v.version === 1)?.snapshot.params).toEqual({
        REPO_URL: "acme/widgets",
      });
      expect(versions.find((v) => v.version === 1)?.snapshot.requiredParams).toEqual(["REPO_URL"]);
      expect(versions.find((v) => v.version === 1)?.snapshot.requires).toEqual(["github"]);
    });

    test("accepts new fields (triggers, cooldown, input, automation setup)", async () => {
      const workflow = await createTestWorkflow();

      const res = await fetch(`${baseUrl}/api/workflows/${workflow.id}`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          triggers: [{ type: "webhook", hmacSecret: "example-new-secret" }],
          cooldown: { seconds: 30 },
          input: { key: "value" },
          params: { REPO_URL: "acme/widgets" },
          requiredParams: ["REPO_URL"],
          requires: ["github"],
        }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as Workflow;
      expect(body.triggers).toHaveLength(1);
      expect(body.triggers[0]!.type).toBe("webhook");
      expect(body.cooldown).toEqual({ seconds: 30 });
      expect(body.input).toEqual({ key: "value" });
      expect(body.params).toEqual({ REPO_URL: "acme/widgets" });
      expect(body.requiredParams).toEqual(["REPO_URL"]);
      expect(body.requires).toEqual(["github"]);
    });

    test("PATCH persists automation setup fields", async () => {
      const workflow = await createTestWorkflow();

      const res = await fetch(`${baseUrl}/api/workflows/${workflow.id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          params: { SLACK_CHANNEL_ID: "C123" },
          requiredParams: ["SLACK_CHANNEL_ID"],
          requires: ["slack"],
        }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as Workflow;
      expect(body.params).toEqual({ SLACK_CHANNEL_ID: "C123" });
      expect(body.requiredParams).toEqual(["SLACK_CHANNEL_ID"]);
      expect(body.requires).toEqual(["slack"]);
    });

    test("rejects oversized timeoutMs before updating or snapshotting", async () => {
      const workflow = await createTestWorkflow({
        definition: {
          nodes: [
            {
              id: "run-report",
              type: "swarm-script",
              config: { scriptName: "report", timeoutMs: 300_000 },
            },
          ],
        },
      });

      const res = await fetch(`${baseUrl}/api/workflows/${workflow.id}`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          definition: {
            nodes: [
              {
                id: "run-report",
                type: "swarm-script",
                config: { scriptName: "report", timeoutMs: 300_001 },
              },
            ],
          },
        }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain("config.timeoutMs");
      expect(body.error).toContain("300001");
      expect(body.error).toContain("300000");
      expect(await getWorkflowVersions(workflow.id)).toHaveLength(0);

      const storedRes = await fetch(`${baseUrl}/api/workflows/${workflow.id}`, { headers });
      const stored = (await storedRes.json()) as Workflow;
      expect(stored.definition.nodes[0]!.config.timeoutMs).toBe(300_000);
    });

    test("rejects oversized timeoutMs in single-node patches before snapshotting", async () => {
      const workflow = await createTestWorkflow({
        definition: {
          nodes: [
            {
              id: "run-report",
              type: "swarm-script",
              config: { scriptName: "report", timeoutMs: 300_000 },
            },
          ],
        },
      });

      const res = await fetch(`${baseUrl}/api/workflows/${workflow.id}/nodes/run-report`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ config: { scriptName: "report", timeoutMs: 300_001 } }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain("config.timeoutMs");
      expect(body.error).toContain("300001");
      expect(body.error).toContain("300000");
      expect(await getWorkflowVersions(workflow.id)).toHaveLength(0);
    });
  });

  // ─── TRIGGER ─────────────────────────────────────────────

  describe("POST /api/workflows/:id/trigger", () => {
    test("does not attribute a trigger with no user auth to the workflow author", async () => {
      const author = await createUser({
        name: "Workflow Author",
        email: `workflow-author-${crypto.randomUUID()}@example.com`,
      });
      const workflow = await createTestWorkflow();
      await getDbClient().run("UPDATE workflows SET created_by = ? WHERE id = ?", [
        author.id,
        workflow.id,
      ]);

      const res = await fetch(`${baseUrl}/api/workflows/${workflow.id}/trigger`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(201);
      const { runId } = (await res.json()) as { runId: string };
      expect((await getWorkflowRun(runId))?.createdBy).toBeUndefined();
      expect((await getWorkflowRun(runId))?.context?.swarm).toBeUndefined();
    });
  });

  describe("workflow event triggers", () => {
    test("init registers one slack.message listener across repeated calls", async () => {
      const workflow = await createTestWorkflow({
        triggers: [{ type: "event", eventName: "slack.message" }],
      });

      await initWorkflows();
      await initWorkflows();
      workflowEventBus.emit("slack.message", {
        channel: "C123",
        text: "service is down",
        ts: "123.456",
      });

      const runs = await waitForWorkflowRuns(workflow.id, 1);
      expect(runs).toHaveLength(1);
      expect(runs[0]?.triggerData).toEqual({
        channel: "C123",
        text: "service is down",
        ts: "123.456",
      });
    });
  });

  // ─── LIST RUNS ────────────────────────────────────────────

  describe("GET /api/workflows/:id/runs", () => {
    test("a run page and its count read from the workflow indexes without a sort or cross-workflow scan", async () => {
      const explain = async (sql: string, params: string[]) =>
        (await getDbClient().query<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, params))
          .map((row) => row.detail)
          .join("\n");
      const workflowId = crypto.randomUUID();

      const page = await explain(
        "SELECT id FROM workflow_runs WHERE workflowId = ? ORDER BY startedAt DESC, id DESC LIMIT 50",
        [workflowId],
      );
      expect(page).toContain("idx_workflow_runs_workflow_started");
      expect(page).not.toContain("USE TEMP B-TREE");

      const filtered = await explain(
        "SELECT id FROM workflow_runs WHERE workflowId = ? AND status = ? ORDER BY startedAt DESC, id DESC LIMIT 50",
        [workflowId, "failed"],
      );
      expect(filtered).toContain("idx_workflow_runs_workflow_status_started");
      expect(filtered).not.toContain("USE TEMP B-TREE");

      const count = await explain(
        "SELECT COUNT(*) FROM workflow_runs WHERE workflowId = ? AND status = ?",
        [workflowId, "failed"],
      );
      expect(count).toContain("COVERING INDEX idx_workflow_runs_workflow_status_started");
    });
  });

  // ─── WEBHOOK ──────────────────────────────────────────────

  describe("POST /api/webhooks/:workflowId", () => {
    test("invalid HMAC returns 401", async () => {
      const workflow = await createTestWorkflow({
        triggers: [{ type: "webhook", hmacSecret: "example-test-secret" }],
      });

      const res = await fetch(`${baseUrl}/api/webhooks/${workflow.id}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Hub-Signature-256": "sha256=invalid",
        },
        body: '{"event":"test"}',
      });
      expect(res.status).toBe(401);
    });

    test("header and body filter skips with 200 and writes no run", async () => {
      const created = await fetch(`${baseUrl}/api/workflows`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: `filter-wf-${crypto.randomUUID().slice(0, 8)}`,
          definition: simpleDefinition(),
          triggers: [
            {
              type: "webhook",
              hmacSecret: "example-test-secret",
              preset: "github",
              filter: {
                headers: { "x-github-event": ["pull_request"] },
                body: {
                  action: ["opened", "reopened", "ready_for_review", "synchronize"],
                },
              },
            },
          ],
        }),
      });
      expect(created.status).toBe(201);
      const workflow = (await created.json()) as Workflow;
      expect(workflow.triggers[0]).toMatchObject({
        preset: "github",
        filter: {
          headers: { "x-github-event": ["pull_request"] },
          body: { action: ["opened", "reopened", "ready_for_review", "synchronize"] },
        },
      });

      const body = JSON.stringify({ action: "closed" });
      const sig = `sha256=${crypto.createHmac("sha256", "example-test-secret").update(body).digest("hex")}`;
      const res = await fetch(`${baseUrl}/api/webhooks/${workflow.id}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Hub-Signature-256": sig,
          "X-GitHub-Event": "pull_request",
        },
        body,
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        skipped: true,
        reason: "filter-not-matched",
        match: { source: "body", path: "action" },
      });
      expect(await listWorkflowRuns(workflow.id)).toHaveLength(0);

      const opened = JSON.stringify({ action: "opened" });
      const openedSig = `sha256=${crypto.createHmac("sha256", "example-test-secret").update(opened).digest("hex")}`;
      const allowed = await fetch(`${baseUrl}/api/webhooks/${workflow.id}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Hub-Signature-256": openedSig,
          "X-GitHub-Event": "pull_request",
        },
        body: opened,
      });
      expect(allowed.status).toBe(201);
      expect(await listWorkflowRuns(workflow.id)).toHaveLength(1);
    });
  });

  // ─── CANCEL RUN ──────────────────────────────────────────

  describe("POST /api/workflow-runs/:id/cancel", () => {
    test("returns 400 for already completed run", async () => {
      const workflow = await createTestWorkflow();

      // Trigger a run (notify executor completes synchronously)
      const triggerRes = await fetch(`${baseUrl}/api/workflows/${workflow.id}/trigger`, {
        method: "POST",
        headers,
        body: JSON.stringify({}),
      });
      const { runId } = (await triggerRes.json()) as { runId: string };

      await waitForRunStatus(runId, "completed");

      // Try to cancel — should fail
      const cancelRes = await fetch(`${baseUrl}/api/workflow-runs/${runId}/cancel`, {
        method: "POST",
        headers,
        body: JSON.stringify({}),
      });
      expect(cancelRes.status).toBe(400);
    });
  });
});
