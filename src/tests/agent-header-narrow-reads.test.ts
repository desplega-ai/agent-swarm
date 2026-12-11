/**
 * Verifies that hot auth/poll/KV/ping/close routes use the narrow
 * `findAgentHeaderById` projection (0 `findAgentById` / `SELECT *` calls)
 * while preserving exact response shapes — including keeping full profile
 * markdown fields on default `GET /me`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "../../package.json";
import {
  closeDb,
  createAgent,
  createTaskExtended,
  getAgentHeader,
  initDb,
  updateAgentProfile,
  upsertKv,
} from "../be/db";
import { withRequestMemo } from "../be/request-memo";
import { getStorage } from "../be/storage";
import { handleCore } from "../http/core";
import { handleKv } from "../http/kv";
import { handlePoll } from "../http/poll";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { listenOnFreePort } from "./test-net";
import { CHILD_PROCESS_TEST_BUDGET_MS, expectChildOk, runChild } from "./test-proc";

const API_KEY = "test-narrow-read-key";

function createTestServer(): Server {
  return createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
    await withRequestMemo(async () => {
      const myAgentId = req.headers["x-agent-id"] as string | undefined;
      if (await handleCore(req, res, myAgentId, API_KEY)) return;
      const pathSegments = getPathSegments(req.url || "");
      const queryParams = parseQueryParams(req.url || "");
      if (await handleKv(req, res, pathSegments, queryParams)) return;
      if (await handlePoll(req, res, pathSegments, queryParams, myAgentId)) return;
      res.writeHead(404);
      res.end("Not Found");
    });
  });
}

function spyAgentReads() {
  const full = spyOn(getStorage().repos.agents, "findAgentById");
  const header = spyOn(getStorage().repos.agents, "findAgentHeaderById");
  return {
    full: () => full.mock.calls.length,
    header: () => header.mock.calls.length,
    restore: () => {
      full.mockRestore();
      header.mockRestore();
    },
  };
}

let server: Server;
let port: number;
let workerId: string;
let leadId: string;
let reads: ReturnType<typeof spyAgentReads> | undefined;

const PROFILE_FIELDS = {
  claudeMd: "x".repeat(4_096),
  soulMd: "y".repeat(2_048),
  identityMd: "z".repeat(1_024),
  toolsMd: "t".repeat(2_048),
  heartbeatMd: "h".repeat(1_024),
  setupScript: "#!/usr/bin/env bash\necho hi\n",
};

beforeAll(async () => {
  initDb(":memory:");
  server = createTestServer();
  port = await listenOnFreePort(server);

  const worker = await createAgent({
    name: "narrow-worker",
    isLead: false,
    status: "idle",
    role: "worker",
    maxTasks: 3,
    capabilities: ["typescript"],
  });
  workerId = worker.id;
  await updateAgentProfile(workerId, PROFILE_FIELDS);

  const lead = await createAgent({
    name: "narrow-lead",
    isLead: true,
    status: "idle",
    role: "lead",
    maxTasks: 5,
  });
  leadId = lead.id;
  await updateAgentProfile(leadId, PROFILE_FIELDS);

  await upsertKv({
    namespace: "shared:test",
    key: "k1",
    value: JSON.stringify({ ok: true }),
    valueType: "json",
  });
  await upsertKv({
    namespace: "slack-feedback:test",
    key: "vote1",
    value: JSON.stringify({ hidden: 1 }),
    valueType: "json",
  });
});

afterEach(() => {
  reads?.restore();
  reads = undefined;
});

afterAll(() => {
  server.closeAllConnections?.();
  server.close();
  closeDb();
});

async function api(path: string, opts: { method?: string; agentId?: string } = {}) {
  const headers: Record<string, string> = { Authorization: `Bearer ${API_KEY}` };
  if (opts.agentId) headers["X-Agent-ID"] = opts.agentId;
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: opts.method ?? "GET",
    headers,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

describe("agent-row narrow reads on hot routes", () => {
  test("GET /me and GET /me?include=inbox keep the full response shape including profile markdown", async () => {
    reads = spyAgentReads();
    const res = await api("/me?include=inbox", { agentId: workerId });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: workerId,
      name: "narrow-worker",
      isLead: false,
      status: "idle",
      role: "worker",
      capabilities: ["typescript"],
      maxTasks: 3,
      emptyPollCount: 0,
      shouldBlockPolling: false,
      capacity: { current: 0, max: 3, available: 3 },
      ...PROFILE_FIELDS,
    });
    expect(res.body.inbox).toBeDefined();
    // Single full read, no duplicate header read from shouldBlockPolling.
    expect(reads.full()).toBe(1);
    expect(reads.header()).toBe(0);
  });

  test("GET /me?fields=header uses findAgentHeaderById and preserves header + inbox parity", async () => {
    const fullRes = await api("/me?include=inbox", { agentId: workerId });
    reads = spyAgentReads();
    const headerRes = await api("/me?include=inbox&fields=header", { agentId: workerId });

    expect(headerRes.status).toBe(200);
    expect(reads.full()).toBe(0);
    expect(reads.header()).toBe(1);
    expect(headerRes.body).toEqual({
      id: fullRes.body.id,
      name: fullRes.body.name,
      isLead: fullRes.body.isLead,
      status: fullRes.body.status,
      role: fullRes.body.role,
      capabilities: fullRes.body.capabilities,
      maxTasks: fullRes.body.maxTasks,
      emptyPollCount: fullRes.body.emptyPollCount,
      harnessProvider: fullRes.body.harnessProvider,
      lastUpdatedAt: fullRes.body.lastUpdatedAt,
      shouldBlockPolling: fullRes.body.shouldBlockPolling,
      inbox: fullRes.body.inbox,
    });
    expect(headerRes.body).not.toHaveProperty("claudeMd");
    expect(headerRes.body).not.toHaveProperty("soulMd");
  });

  test("GET /api/kv/_/{namespace}/{key} narrows auth lookup and preserves lead/worker parity", async () => {
    reads = spyAgentReads();
    const shared = await api("/api/kv/_/shared:test/k1", { agentId: workerId });
    const workerPrivate = await api("/api/kv/_/slack-feedback:test/vote1", { agentId: workerId });
    const leadPrivate = await api("/api/kv/_/slack-feedback:test/vote1", { agentId: leadId });

    expect(shared.status).toBe(200);
    expect(shared.body.value).toBe(JSON.stringify({ ok: true }));
    expect(workerPrivate.status).toBe(403);
    expect(leadPrivate.status).toBe(200);
    expect(leadPrivate.body.value).toBe(JSON.stringify({ hidden: 1 }));
    expect(reads.full()).toBe(0);
    expect(reads.header()).toBe(3);
  });

  test("POST /ping and POST /close use findAgentHeaderById with exact status parity", async () => {
    reads = spyAgentReads();
    const closeRes = await api("/close", { method: "POST", agentId: workerId });
    expect(closeRes.status).toBe(204);
    expect((await getAgentHeader(workerId))?.status).toBe("offline");

    const pingRes = await api("/ping", { method: "POST", agentId: workerId });
    expect(pingRes.status).toBe(204);
    expect((await getAgentHeader(workerId))?.status).toBe("idle");

    expect(reads.full()).toBe(0);
    expect(reads.header()).toBeGreaterThanOrEqual(2);
  });

  test("GET /api/poll uses findAgentHeaderById on both idle poll and task claim", async () => {
    reads = spyAgentReads();
    const idleRes = await api("/api/poll", { agentId: workerId });
    expect(idleRes.status).toBe(200);
    expect(idleRes.body).toEqual({ trigger: null });
    expect(reads.full()).toBe(0);
    expect(reads.header()).toBeGreaterThan(0);

    reads.restore();
    const task = await createTaskExtended("poll narrow read test", {
      agentId: workerId,
      source: "api",
    });

    reads = spyAgentReads();
    const claimRes = await api("/api/poll", { agentId: workerId });
    expect(claimRes.status).toBe(200);
    expect(claimRes.body.trigger?.type).toBe("task_assigned");
    expect(claimRes.body.trigger?.taskId).toBe(task.id);
    expect(reads.full()).toBe(0);
    expect(reads.header()).toBeGreaterThan(0);
  });

  test(
    "hook.ts requests /me?fields=header on PreToolUse and full /me?include=inbox on SessionStart",
    async () => {
      const seenMeUrls: string[] = [];
      const fake = Bun.serve({
        port: 0,
        fetch(req) {
          const url = new URL(req.url);
          if (url.pathname === "/me") {
            seenMeUrls.push(url.pathname + url.search);
            return Response.json({
              id: workerId,
              name: "narrow-worker",
              isLead: false,
              status: "idle",
              shouldBlockPolling: false,
            });
          }
          if (url.pathname === "/ping") return new Response(null, { status: 204 });
          return Response.json({ ok: true });
        },
      });
      const dir = await mkdtemp(join(tmpdir(), "hook-me-narrow-"));
      try {
        await Bun.write(
          join(dir, ".mcp.json"),
          JSON.stringify({
            mcpServers: {
              [pkg.config?.name ?? "agent-swarm"]: {
                url: `http://127.0.0.1:${fake.port}/mcp`,
                headers: { Authorization: `Bearer ${API_KEY}`, "X-Agent-ID": workerId },
              },
            },
          }),
        );
        const hookPath = join(import.meta.dir, "..", "hooks", "hook.ts");
        const baseEnv = {
          ...process.env,
          CLAUDE_PROJECT_DIR: dir,
          HOME: dir,
          SWARM_WORKSPACE_DIR: dir,
          ANONYMIZED_TELEMETRY: "false",
        };
        expectChildOk(
          await runChild([process.execPath, hookPath], {
            cwd: dir,
            env: baseEnv,
            stdin: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Read", cwd: dir }),
          }),
          "PreToolUse hook",
        );
        expectChildOk(
          await runChild([process.execPath, hookPath], {
            cwd: dir,
            env: baseEnv,
            stdin: JSON.stringify({ hook_event_name: "SessionStart", cwd: dir }),
          }),
          "SessionStart hook",
        );
        expect(seenMeUrls).toEqual(["/me?fields=header", "/me?include=inbox"]);
      } finally {
        fake.stop(true);
        await rm(dir, { recursive: true, force: true });
      }
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );
});
