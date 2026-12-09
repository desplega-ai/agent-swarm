import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { parseAppDefinition } from "../apps/definition";
import { closeDb, createAgent, getDbClient, initDb } from "../be/db";
import { handleApps } from "../http/apps";
import { getPathSegments, parseQueryParams } from "../http/utils";

const TEST_DB_PATH = "./test-apps-spike4.sqlite";
const AGENT_ID = crypto.randomUUID();
const nativeFetch = globalThis.fetch;

const rootElement = { type: "Container", props: {} };
const issueDefinition = {
  models: {
    issue: {
      columns: {
        issueId: { kind: "number" },
        title: { kind: "string" },
      },
    },
  },
  queries: { allIssues: { model: "issue" } },
  pages: { main: { root: "root", elements: { root: rootElement } } },
  defaultPage: "main",
};

function page(
  elements: Record<string, unknown> = { root: rootElement },
  params?: Record<string, unknown>,
) {
  return {
    root: "root",
    elements,
    ...(params ? { params } : {}),
  };
}

function pagesDefinition() {
  return {
    models: structuredClone(issueDefinition.models),
    queries: structuredClone(issueDefinition.queries),
    pages: {
      main: page(),
      detail: page({ root: rootElement }, { issueId: { kind: "number", required: true } }),
    },
    defaultPage: "main",
  };
}

async function parseIssues(definition: unknown): Promise<Array<{ path: string; message: string }>> {
  const result = await parseAppDefinition(definition);
  expect(result.success).toBe(false);
  return result.success ? [] : result.issues;
}

async function expectIssue(definition: unknown, path: string, message?: string): Promise<void> {
  expect(await parseIssues(definition)).toContainEqual({
    path,
    message: message === undefined ? expect.any(String) : message,
  });
}

let server: Server;
let base = "";

function createTestServer(): Server {
  return createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("Content-Type", "application/json");
    const pathSegments = getPathSegments(req.url || "");
    const queryParams = parseQueryParams(req.url || "");
    const myAgentId = req.headers["x-agent-id"] as string | undefined;
    if (await handleApps(req, res, pathSegments, queryParams, myAgentId)) return;
    res.writeHead(404);
    res.end(JSON.stringify({ error: "not found" }));
  });
}

async function request<T>(
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: T }> {
  const response = await nativeFetch(`${base}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      "X-Agent-ID": AGENT_ID,
      ...init.headers,
    },
  });
  return { status: response.status, body: (await response.json()) as T };
}

async function createApp(definition: unknown, name = "Spike 4"): Promise<string> {
  const result = await request<{ app: { id: string } }>("/api/apps", {
    method: "POST",
    body: JSON.stringify({ name, definition }),
  });
  expect(result.status).toBe(201);
  return result.body.app.id;
}

beforeAll(async () => {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(`${TEST_DB_PATH}${suffix}`);
    } catch {}
  }
  initDb(TEST_DB_PATH);
  await createAgent({ id: AGENT_ID, name: "apps-spike4-worker", isLead: false, status: "idle" });
  server = createTestServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test server did not bind a port");
  base = `http://127.0.0.1:${address.port}`;
});

beforeEach(async () => {
  await getDbClient().run("DELETE FROM kv_entries WHERE namespace LIKE 'apps:%'");
  await getDbClient().run("DELETE FROM apps");
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDb();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(`${TEST_DB_PATH}${suffix}`);
    } catch {}
  }
});

describe("Spike 4 definition normalization", () => {
  test("rejects reserved page param names", async () => {
    for (const name of ["mode", "apiUrl", "apiKey", "email", "name"]) {
      const definition = pagesDefinition();
      definition.pages.main.params = { [name]: { kind: "string" } };
      await expectIssue(definition, `pages.main.params.${name}`, "reserved param name");
    }
  });
});

describe("Spike 4 parameterized named queries", () => {
  const queryDefinition = {
    models: {
      record: {
        columns: {
          quantity: { kind: "number" },
          active: { kind: "boolean" },
          happenedAt: { kind: "date" },
          slug: { kind: "string" },
        },
      },
    },
    queries: {
      byParams: {
        model: "record",
        filter: {
          quantity: { $param: "quantity" },
          active: { $param: "active" },
          happenedAt: { $param: "happenedAt" },
          slug: { $param: "slug" },
        },
      },
    },
    pages: { main: page() },
    defaultPage: "main",
  };

  async function createParameterizedApp(): Promise<string> {
    const appId = await createApp(queryDefinition, "Parameterized query");
    const created = await request(`/api/apps/${appId}/models/record/rows`, {
      method: "POST",
      body: JSON.stringify({
        values: {
          quantity: 42,
          active: true,
          happenedAt: "2026-08-03T10:00:00.000Z",
          slug: "matched",
        },
      }),
    });
    expect(created.status).toBe(201);
    return appId;
  }

  test("passes HTTP param.<name> values and coerces them by target column kind", async () => {
    const appId = await createParameterizedApp();
    const params = new URLSearchParams({
      "param.quantity": "42",
      "param.active": "true",
      "param.happenedAt": "2026-08-03T10:00:00.000Z",
      "param.slug": "matched",
    });
    const result = await request<{ rows: Array<Record<string, unknown>> }>(
      `/api/apps/${appId}/queries/byParams?${params}`,
    );
    expect(result.status).toBe(200);
    expect(result.body.rows).toEqual([
      expect.objectContaining({ quantity: 42, active: true, slug: "matched" }),
    ]);
  });
});
