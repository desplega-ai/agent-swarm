// Phase 6: REST CRUD + audit-log + auth tests for /api/budgets/*.
//
// Spins up a real HTTP server using `handleCore` (auth gate) → `handleBudgets`
// so we exercise the full request lifecycle including the API-key bearer
// check. Direct invocation of `handleBudgets` would bypass auth.

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { closeDb, getDbClient, getLogsByEventType, initDb } from "../be/db";
import { handleBudgets } from "../http/budgets";
import { handleCore } from "../http/core";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { listenOnFreePort } from "./test-net";

const TEST_DB_PATH = "./test-budgets-routes.sqlite";
const API_KEY = "example-test-budget-secret-key";

async function removeDbFiles(path: string): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(path + suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

function createTestServer(apiKey: string): Server {
  return createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
    const myAgentId = req.headers["x-agent-id"] as string | undefined;
    const handled = await handleCore(req, res, myAgentId, apiKey);
    if (handled) return;
    const pathSegments = getPathSegments(req.url || "");
    const queryParams = parseQueryParams(req.url || "");
    const ok = await handleBudgets(req, res, pathSegments, queryParams, myAgentId);
    if (!ok) {
      res.writeHead(404);
      res.end("Not Found");
    }
  });
}

let server: Server;
let port: number;

beforeAll(async () => {
  await removeDbFiles(TEST_DB_PATH);
  initDb(TEST_DB_PATH);
  server = createTestServer(API_KEY);
  port = await listenOnFreePort(server);
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDb();
  await removeDbFiles(TEST_DB_PATH);
});

afterEach(async () => {
  const client = getDbClient();
  await client.run("DELETE FROM budgets");
  await client.run("DELETE FROM agent_log WHERE eventType LIKE 'budget.%'");
  await client.run("DELETE FROM budget_refusal_notifications");
});

function authedFetch(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`http://localhost:${port}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
}

describe("Phase 6 — /api/budgets REST surface", () => {
  describe("auth", () => {
    test("401 when bearer is wrong", async () => {
      const res = await fetch(`http://localhost:${port}/api/budgets`, {
        headers: { Authorization: "Bearer WRONG" },
      });
      expect(res.status).toBe(401);
    });
  });

  describe("CRUD round-trip", () => {
    test("PUT for the global scope uses '_global' wire placeholder", async () => {
      const putRes = await authedFetch(`/api/budgets/global/_global`, {
        method: "PUT",
        body: JSON.stringify({ dailyBudgetUsd: 100 }),
      });
      expect(putRes.status).toBe(200);
      const created = await putRes.json();
      expect(created.scope).toBe("global");
      expect(created.scopeId).toBe("");

      const getRes = await authedFetch(`/api/budgets/global/_global`);
      expect(getRes.status).toBe(200);
      const fetched = await getRes.json();
      expect(fetched.scopeId).toBe("");
      expect(fetched.dailyBudgetUsd).toBe(100);
    });
  });

  describe("audit logging", () => {
    test("PUT writes a budget.upserted log row with key fingerprint and before/after", async () => {
      const agentId = "audit-agent-1";
      await authedFetch(`/api/budgets/agent/${agentId}`, {
        method: "PUT",
        body: JSON.stringify({ dailyBudgetUsd: 3 }),
      });
      // Update — should produce a SECOND audit row with before set.
      await authedFetch(`/api/budgets/agent/${agentId}`, {
        method: "PUT",
        body: JSON.stringify({ dailyBudgetUsd: 7 }),
      });

      const logs = await getLogsByEventType("budget.upserted");
      expect(logs.length).toBe(2);

      // Logs land within the same millisecond so the DESC-by-createdAt order
      // is non-deterministic between the two. Identify them by payload shape:
      // the insert log has `before === null`; the update log has the previous
      // dailyBudgetUsd in `before`.
      const metas = logs.map((l) => JSON.parse(l.metadata!));
      const insertMeta = metas.find((m) => m.before === null)!;
      const updateMeta = metas.find((m) => m.before !== null)!;

      expect(insertMeta.scope).toBe("agent");
      expect(insertMeta.scopeId).toBe(agentId);
      expect(insertMeta.before).toBeNull();
      expect(insertMeta.after.dailyBudgetUsd).toBe(3);
      expect(insertMeta.apiKeyFingerprint).toMatch(/^[a-f0-9]{8}$/);
      // Raw key MUST NEVER appear in the metadata payload.
      for (const log of logs) {
        expect(log.metadata).not.toContain(API_KEY);
      }

      expect(updateMeta.before.dailyBudgetUsd).toBe(3);
      expect(updateMeta.after.dailyBudgetUsd).toBe(7);
      expect(updateMeta.apiKeyFingerprint).toMatch(/^[a-f0-9]{8}$/);
    });

    test("DELETE writes a budget.deleted log row with key fingerprint", async () => {
      const agentId = "audit-agent-2";
      await authedFetch(`/api/budgets/agent/${agentId}`, {
        method: "PUT",
        body: JSON.stringify({ dailyBudgetUsd: 4 }),
      });
      await authedFetch(`/api/budgets/agent/${agentId}`, { method: "DELETE" });

      const logs = await getLogsByEventType("budget.deleted");
      expect(logs.length).toBe(1);
      const meta = JSON.parse(logs[0].metadata!);
      expect(meta.scope).toBe("agent");
      expect(meta.scopeId).toBe(agentId);
      expect(meta.before.dailyBudgetUsd).toBe(4);
      expect(meta.apiKeyFingerprint).toMatch(/^[a-f0-9]{8}$/);
      expect(logs[0].metadata).not.toContain(API_KEY);
    });
  });
});
