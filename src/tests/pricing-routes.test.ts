// Phase 6: REST CRUD + audit-log + auth tests for /api/pricing/*.
//
// The pricing surface is append-only — operators add a new row with a later
// `effective_from` rather than mutating an existing one. `POST` collisions
// on the same `(provider, model, token_class, effective_from)` PK return 409.

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { closeDb, getDbClient, getLogsByEventType, initDb } from "../be/db";
import { seedPricingFromModelsDev } from "../be/seed-pricing";
import { handleCore } from "../http/core";
import { handlePricing } from "../http/pricing";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { listenOnFreePort } from "./test-net";

const TEST_DB_PATH = "./test-pricing-routes.sqlite";
const API_KEY = "example-test-pricing-secret-key";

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
    const ok = await handlePricing(req, res, pathSegments, queryParams, myAgentId);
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
  await seedPricingFromModelsDev({ quiet: true });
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
  // Remove every non-seed pricing row so each test starts from the migration
  // seed rows (effective_from=0). The seed uses literal 0 for effective_from.
  await client.run("DELETE FROM pricing WHERE effective_from > 0");
  await client.run("DELETE FROM agent_log WHERE eventType LIKE 'pricing.%'");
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

describe("Phase 6 — /api/pricing REST surface", () => {
  describe("auth", () => {
    test("401 when Authorization header is missing", async () => {
      const res = await fetch(`http://localhost:${port}/api/pricing`);
      expect(res.status).toBe(401);
    });
  });

  describe("read endpoints", () => {
    test("GET /api/pricing/.../active returns the largest effective_from <= now", async () => {
      const past = Date.now() - 10_000;
      await authedFetch(`/api/pricing/codex/gpt-5.3-codex/input`, {
        method: "POST",
        body: JSON.stringify({ pricePerMillionUsd: 99.0, effectiveFrom: past }),
      });
      const res = await authedFetch(`/api/pricing/codex/gpt-5.3-codex/input/active`);
      expect(res.status).toBe(200);
      const row = await res.json();
      expect(row.effectiveFrom).toBe(past);
      expect(row.pricePerMillionUsd).toBe(99.0);
    });
  });

  describe("write endpoints", () => {
    test("POST inserts a new row, returns 201, body matches", async () => {
      const res = await authedFetch(`/api/pricing/codex/gpt-5.3-codex/input`, {
        method: "POST",
        body: JSON.stringify({ pricePerMillionUsd: 1.5, effectiveFrom: 12_345 }),
      });
      expect(res.status).toBe(201);
      const row = await res.json();
      expect(row.provider).toBe("codex");
      expect(row.model).toBe("gpt-5.3-codex");
      expect(row.tokenClass).toBe("input");
      expect(row.effectiveFrom).toBe(12_345);
      expect(row.pricePerMillionUsd).toBe(1.5);
    });

    test("POST 409 on duplicate (provider, model, tokenClass, effectiveFrom)", async () => {
      await authedFetch(`/api/pricing/codex/gpt-5.3-codex/input`, {
        method: "POST",
        body: JSON.stringify({ pricePerMillionUsd: 1.5, effectiveFrom: 99_999 }),
      });
      const res = await authedFetch(`/api/pricing/codex/gpt-5.3-codex/input`, {
        method: "POST",
        body: JSON.stringify({ pricePerMillionUsd: 2.0, effectiveFrom: 99_999 }),
      });
      expect(res.status).toBe(409);
    });

    test("POST 400 on invalid body (negative price)", async () => {
      const res = await authedFetch(`/api/pricing/codex/gpt-5.3-codex/input`, {
        method: "POST",
        body: JSON.stringify({ pricePerMillionUsd: -1 }),
      });
      expect(res.status).toBe(400);
    });

    test("DELETE removes a row, returns 204, GET reflects removal", async () => {
      await authedFetch(`/api/pricing/codex/gpt-5.3-codex/input`, {
        method: "POST",
        body: JSON.stringify({ pricePerMillionUsd: 1.5, effectiveFrom: 42 }),
      });
      const delRes = await authedFetch(`/api/pricing/codex/gpt-5.3-codex/input/42`, {
        method: "DELETE",
      });
      expect(delRes.status).toBe(204);

      const listRes = await authedFetch(`/api/pricing/codex/gpt-5.3-codex/input`);
      const body = await listRes.json();
      const found = body.rows.find((r: { effectiveFrom: number }) => r.effectiveFrom === 42);
      expect(found).toBeUndefined();
    });
  });

  describe("audit logging", () => {
    test("POST writes a pricing.inserted log row with key fingerprint", async () => {
      await authedFetch(`/api/pricing/codex/gpt-5.3-codex/input`, {
        method: "POST",
        body: JSON.stringify({ pricePerMillionUsd: 1.5, effectiveFrom: 100 }),
      });

      const logs = await getLogsByEventType("pricing.inserted");
      expect(logs.length).toBe(1);
      const meta = JSON.parse(logs[0].metadata!);
      expect(meta.provider).toBe("codex");
      expect(meta.model).toBe("gpt-5.3-codex");
      expect(meta.tokenClass).toBe("input");
      expect(meta.effectiveFrom).toBe(100);
      expect(meta.pricePerMillionUsd).toBe(1.5);
      expect(meta.apiKeyFingerprint).toMatch(/^[a-f0-9]{8}$/);
      expect(logs[0].metadata).not.toContain(API_KEY);
    });
  });
});
