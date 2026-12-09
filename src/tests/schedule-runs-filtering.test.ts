/**
 * Boundary tests for schedule-scoped run persistence and HTTP filtering:
 * - Migration 424 backfills historical schedule-triggered workflow_runs rows from
 *   triggerData.scheduleId while ignoring spoofed api/manual triggerData.
 * - Scheduled script runs persist scheduleId and filter cleanly via GET /api/script-runs?scheduleId=...
 * - Scheduled workflow runs (explicit targetType="workflow", implicit schedule trigger,
 *   and preflight setup failure) persist scheduleId and filter cleanly with accurate
 *   pagination and totals via GET /api/workflows/{id}/runs?scheduleId=...
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { unlink } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { z } from "zod";
import { recordWorkflowPreflightFailure } from "../be/automation-preflight";
import * as dbModule from "../be/db";
import {
  closeDb,
  createAgent,
  createScheduledTask,
  createWorkflow,
  initDb,
  recordInlineScriptRun,
} from "../be/db";
import { runMigrations } from "../be/migrations/runner";
import { upsertScriptByName } from "../be/scripts/db";
import { setScriptEmbeddingProviderForTests } from "../be/scripts/embeddings";
import { handleScriptRuns } from "../http/script-runs";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { handleWorkflows } from "../http/workflows";
import { dispatchScheduleTarget, startScheduler, stopScheduler } from "../scheduler/scheduler";
import * as scriptLoader from "../scripts-runtime/loader";
import type { WorkflowDefinition } from "../types";
import { startWorkflowExecution } from "../workflows/engine";
import { InProcessEventBus } from "../workflows/event-bus";
import { BaseExecutor, type ExecutorResult } from "../workflows/executors/base";
import { ExecutorRegistry } from "../workflows/executors/registry";
import { interpolate } from "../workflows/template";

const TEST_DB_PATH = "./test-schedule-runs-filtering.sqlite";

const noOpEmbeddingProvider = {
  name: "test/noop-schedule-runs-filtering-embedding",
  dimensions: 1,
  async embed() {
    return null;
  },
  async embedBatch(texts: string[]) {
    return texts.map(() => null);
  },
};

class InstantOkExecutor extends BaseExecutor<
  typeof InstantOkExecutor.schema,
  typeof InstantOkExecutor.outSchema
> {
  static readonly schema = z.object({});
  static readonly outSchema = z.object({ ok: z.boolean() });
  readonly type = "instant-ok";
  readonly mode = "instant" as const;
  readonly configSchema = InstantOkExecutor.schema;
  readonly outputSchema = InstantOkExecutor.outSchema;

  protected async execute(): Promise<ExecutorResult<{ ok: boolean }>> {
    return { status: "success", output: { ok: true } };
  }
}

async function removeDbFiles(path: string): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(path + suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

function mockGetRequest(path: string): IncomingMessage {
  const req = Readable.from([]) as unknown as IncomingMessage;
  req.method = "GET";
  req.url = path;
  req.headers = { host: "localhost:3013" };
  return req;
}

function mockResponse(): {
  res: ServerResponse;
  status: () => number;
  json: <T = unknown>() => T;
} {
  let code = 200;
  let body = "";
  const res = {
    writeHead(statusCode: number) {
      code = statusCode;
      return res;
    },
    end(chunk?: string) {
      if (chunk) body += chunk;
    },
    setHeader() {},
  } as unknown as ServerResponse;
  return {
    res,
    status: () => code,
    json: <T = unknown>() => JSON.parse(body) as T,
  };
}

async function httpGet<T>(
  handler: (
    req: IncomingMessage,
    res: ServerResponse,
    pathSegments: string[],
    queryParams: URLSearchParams,
    agentId: string | undefined,
  ) => Promise<boolean>,
  url: string,
  agentId?: string,
): Promise<{ status: number; body: T }> {
  const req = mockGetRequest(url);
  const { res, status, json } = mockResponse();
  const parsed = new URL(url, "http://localhost:3013");
  const handled = await handler(
    req,
    res,
    getPathSegments(parsed.pathname),
    parseQueryParams(parsed.search),
    agentId,
  );
  expect(handled).toBe(true);
  return { status: status(), body: json<T>() };
}

describe("migration 424 backfill and indexes", () => {
  test("backfills scheduleId only for schedule-triggered workflow_runs and adds both partial indexes", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-swarm-m424-"));
    try {
      const db = new Database(join(dir, "pre424.sqlite"), { create: true });
      const migrationsDir = resolve(import.meta.dir, "../be/migrations");
      const files = readdirSync(migrationsDir)
        .filter((name) => /^\d+_.+\.sql$/.test(name))
        .sort();
      const pre424 = files.filter((name) => Number.parseInt(name.slice(0, 3), 10) < 424);
      db.run(
        `CREATE TABLE IF NOT EXISTS _migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL DEFAULT (datetime('now')),
          checksum TEXT NOT NULL DEFAULT ''
        )`,
      );
      for (const file of pre424) {
        const version = Number.parseInt(file.slice(0, 3), 10);
        const sqlText = readFileSync(join(migrationsDir, file), "utf8");
        const checksum = new Bun.CryptoHasher("sha256").update(sqlText).digest("hex");
        db.exec(sqlText);
        db.run("INSERT INTO _migrations (version, name, checksum) VALUES (?, ?, ?)", [
          version,
          file.replace(/\.sql$/, ""),
          checksum,
        ]);
      }

      const now = "2026-12-08T10:00:00.000Z";
      db.run(
        `INSERT INTO workflows (id, name, definition, triggers, enabled, "createdAt", "lastUpdatedAt")
         VALUES ('wf-1', 'legacy-wf', '{"nodes":[]}', '[]', 1, ?, ?)`,
        [now, now],
      );
      db.run(
        `INSERT INTO workflow_runs (id, "workflowId", status, "triggerType", "triggerData", context, "startedAt", "lastUpdatedAt")
         VALUES
           ('run-sched', 'wf-1', 'completed', 'schedule', '{"scheduleId":"sched-legacy","scheduleName":"Nightly"}', '{}', ?, ?),
           ('run-spoof', 'wf-1', 'completed', 'api', '{"scheduleId":"sched-legacy"}', '{}', ?, ?),
           ('run-null', 'wf-1', 'completed', 'schedule', NULL, '{}', ?, ?)`,
        [now, now, now, now, now, now],
      );

      runMigrations(db);

      const rows = db
        .query<{ id: string; scheduleId: string | null }, []>(
          `SELECT id, "scheduleId" FROM workflow_runs ORDER BY id`,
        )
        .all();
      expect(rows).toEqual([
        { id: "run-null", scheduleId: null },
        { id: "run-sched", scheduleId: "sched-legacy" },
        { id: "run-spoof", scheduleId: null },
      ]);

      const indexes = db
        .query<{ name: string }, []>(
          `SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (
            'idx_script_runs_schedule_started',
            'idx_workflow_runs_workflow_schedule_started'
          ) ORDER BY name`,
        )
        .all()
        .map((r) => r.name);
      expect(indexes).toEqual([
        "idx_script_runs_schedule_started",
        "idx_workflow_runs_workflow_schedule_started",
      ]);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("schedule-scoped script runs and workflow runs HTTP filtering", () => {
  let agentId: string;
  let registry: ExecutorRegistry;

  beforeAll(async () => {
    await removeDbFiles(TEST_DB_PATH);
    initDb(TEST_DB_PATH);
    setScriptEmbeddingProviderForTests(noOpEmbeddingProvider);
    agentId = (await createAgent({ name: "sched-runs-agent", isLead: true, status: "idle" })).id;
    registry = new ExecutorRegistry();
    registry.register(
      new InstantOkExecutor({
        db: dbModule,
        eventBus: new InProcessEventBus(),
        interpolate: (template, ctx) => interpolate(template, ctx).result,
      }),
    );
    startScheduler(registry, 60_000);
  });

  afterAll(async () => {
    stopScheduler();
    closeDb();
    await removeDbFiles(TEST_DB_PATH);
  });

  test("scheduled script runs store scheduleId and GET /api/script-runs?scheduleId filters accurately", async () => {
    const scriptName = `sched-filter-script-${crypto.randomUUID().slice(0, 8)}`;
    await upsertScriptByName({
      name: scriptName,
      scope: "global",
      source: `export default async () => ({ ok: true });`,
      description: "Scheduled filter test script",
      intent: "Verify scheduleId storage and HTTP filtering",
      signatureJson: "{}",
      agentId,
      typeChecked: true,
    });

    const schedA = await createScheduledTask({
      name: `script-sched-a-${crypto.randomUUID().slice(0, 8)}`,
      intervalMs: 60_000,
      targetType: "script",
      scriptName,
      createdByAgentId: agentId,
    });
    const schedB = await createScheduledTask({
      name: `script-sched-b-${crypto.randomUUID().slice(0, 8)}`,
      intervalMs: 60_000,
      targetType: "script",
      scriptName,
      createdByAgentId: agentId,
    });

    const runSpy = spyOn(scriptLoader, "runScript")
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: "",
        stderr: "",
        result: { run: 1 },
        durationMs: 12,
      })
      .mockResolvedValueOnce({
        exitCode: 1,
        stdout: "",
        stderr: "script boom",
        result: undefined,
        durationMs: 9,
      })
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: "",
        stderr: "",
        result: { run: 3 },
        durationMs: 15,
      });

    try {
      await dispatchScheduleTarget(schedA);
      await expect(dispatchScheduleTarget(schedA)).rejects.toThrow("script boom");
      await dispatchScheduleTarget(schedB);
    } finally {
      runSpy.mockRestore();
    }

    // Unscheduled inline run of the same script must not appear under schedA.
    await recordInlineScriptRun({
      id: crypto.randomUUID(),
      agentId,
      scriptName,
      source: "export default async () => 1;",
      args: {},
      status: "completed",
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
    });

    const resA = await httpGet<{
      runs: Array<{ id: string; status: string; scheduleId?: string }>;
      total: number;
    }>(handleScriptRuns, `/api/script-runs?scheduleId=${schedA.id}`);
    expect(resA.status).toBe(200);
    expect(resA.body.total).toBe(2);
    expect(resA.body.runs).toHaveLength(2);
    expect(resA.body.runs.every((r) => r.scheduleId === schedA.id)).toBe(true);
    expect(new Set(resA.body.runs.map((r) => r.status))).toEqual(new Set(["completed", "failed"]));

    const resAFailed = await httpGet<{
      runs: Array<{ id: string; status: string }>;
      total: number;
    }>(handleScriptRuns, `/api/script-runs?scheduleId=${schedA.id}&status=failed`);
    expect(resAFailed.status).toBe(200);
    expect(resAFailed.body.total).toBe(1);
    expect(resAFailed.body.runs[0]?.status).toBe("failed");

    const resB = await httpGet<{ runs: Array<{ scheduleId?: string }>; total: number }>(
      handleScriptRuns,
      `/api/script-runs?scheduleId=${schedB.id}`,
    );
    expect(resB.status).toBe(200);
    expect(resB.body.total).toBe(1);
    expect(resB.body.runs[0]?.scheduleId).toBe(schedB.id);
  });

  test("GET /api/workflows/{id}/runs?scheduleId filters scheduled runs, preserves pagination, and rejects spoofed api triggerData", async () => {
    const def: WorkflowDefinition = {
      nodes: [{ id: "n1", type: "instant-ok", config: {} }],
    };
    const wf = await createWorkflow({
      name: `sched-wf-${crypto.randomUUID().slice(0, 8)}`,
      definition: def,
      createdByAgentId: agentId,
    });

    const schedA = await createScheduledTask({
      name: `wf-sched-a-${crypto.randomUUID().slice(0, 8)}`,
      intervalMs: 60_000,
      targetType: "workflow",
      workflowId: wf.id,
      createdByAgentId: agentId,
    });
    const schedB = await createScheduledTask({
      name: `wf-sched-b-${crypto.randomUUID().slice(0, 8)}`,
      intervalMs: 60_000,
      targetType: "workflow",
      workflowId: wf.id,
      createdByAgentId: agentId,
    });

    const r1 = await dispatchScheduleTarget(schedA);
    const r2 = await dispatchScheduleTarget(schedA);
    const r3 = await dispatchScheduleTarget(schedB);
    expect(r1.workflowRunIds).toHaveLength(1);
    expect(r2.workflowRunIds).toHaveLength(1);
    expect(r3.workflowRunIds).toHaveLength(1);

    // A preflight setup failure triggered by schedA also records scheduleId.
    const preflight = await recordWorkflowPreflightFailure({
      workflowId: wf.id,
      triggerType: "schedule",
      triggerData: { scheduleId: schedA.id, scheduleName: schedA.name },
      failureReason: "needs_setup: slack",
      scheduleId: schedA.id,
    });
    expect(preflight.recorded).toBe(true);

    // An API trigger carrying spoofed scheduleId in triggerData must NOT match schedA.
    await startWorkflowExecution(wf, { scheduleId: schedA.id }, registry, {
      triggerType: "api",
      triggeredByAgentId: agentId,
    });

    const page0 = await httpGet<{
      runs: Array<{ id: string; status: string; scheduleId?: string }>;
      page: { limit: number; offset: number; total: number; hasMore: boolean; nextOffset?: number };
    }>(handleWorkflows, `/api/workflows/${wf.id}/runs?scheduleId=${schedA.id}&limit=2&offset=0`);
    expect(page0.status).toBe(200);
    expect(page0.body.page).toEqual({
      limit: 2,
      offset: 0,
      total: 3,
      hasMore: true,
      nextOffset: 2,
    });
    expect(page0.body.runs).toHaveLength(2);
    expect(page0.body.runs.every((r) => r.scheduleId === schedA.id)).toBe(true);

    const page1 = await httpGet<{
      runs: Array<{ id: string; status: string; scheduleId?: string }>;
      page: { limit: number; offset: number; total: number; hasMore: boolean; nextOffset?: number };
    }>(handleWorkflows, `/api/workflows/${wf.id}/runs?scheduleId=${schedA.id}&limit=2&offset=2`);
    expect(page1.status).toBe(200);
    expect(page1.body.page).toEqual({
      limit: 2,
      offset: 2,
      total: 3,
      hasMore: false,
    });
    expect(page1.body.runs).toHaveLength(1);

    const allSchedAIds = [...page0.body.runs, ...page1.body.runs].map((r) => r.id).sort();
    expect(allSchedAIds).toEqual(
      [r1.workflowRunIds![0]!, r2.workflowRunIds![0]!, preflight.runId].sort(),
    );

    // Combined status + scheduleId filter returns only failed run for schedA.
    const failedA = await httpGet<{
      runs: Array<{ id: string; status: string }>;
      page: { total: number };
    }>(handleWorkflows, `/api/workflows/${wf.id}/runs?scheduleId=${schedA.id}&status=failed`);
    expect(failedA.status).toBe(200);
    expect(failedA.body.page.total).toBe(1);
    expect(failedA.body.runs[0]?.id).toBe(preflight.runId);

    // Legacy implicit workflow schedule binding (`workflows.triggers[].scheduleId`) also records scheduleId.
    const implicitSchedule = await createScheduledTask({
      name: `wf-implicit-${crypto.randomUUID().slice(0, 8)}`,
      intervalMs: 60_000,
      taskTemplate: "fallback task",
      createdByAgentId: agentId,
    });
    const boundWf = await createWorkflow({
      name: `sched-bound-wf-${crypto.randomUUID().slice(0, 8)}`,
      definition: def,
      triggers: [{ type: "schedule", scheduleId: implicitSchedule.id }],
      createdByAgentId: agentId,
    });
    const implicitResult = await dispatchScheduleTarget(implicitSchedule);
    expect(implicitResult.triggeredWorkflows).toBe(true);
    expect(implicitResult.workflowRunIds).toHaveLength(1);
    const implicitPage = await httpGet<{
      runs: Array<{ id: string; scheduleId?: string }>;
      page: { total: number };
    }>(handleWorkflows, `/api/workflows/${boundWf.id}/runs?scheduleId=${implicitSchedule.id}`);
    expect(implicitPage.status).toBe(200);
    expect(implicitPage.body.page.total).toBe(1);
    expect(implicitPage.body.runs[0]).toMatchObject({
      id: implicitResult.workflowRunIds![0],
      scheduleId: implicitSchedule.id,
    });
  });
});
