import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import {
  DEFAULT_JSON_COLUMN_MAX_BYTES,
  type ModelDef,
  parseAppDefinition,
} from "../apps/definition";
import { AppRowValidationError, createAppRow, getAppRow, patchAppRow } from "../apps/row-store";
import { createApp, getApp } from "../apps/store";
import { closeDb, initDb } from "../be/db";
import { handleApps } from "../http/apps";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { listenOnFreePort } from "./test-net";

const TEST_DB_PATH = `/private/tmp/test-apps-json-column-${process.pid}.sqlite`;
const AGENT_ID = crypto.randomUUID();
let server: Server;
let base = "";

function createTestServer(): Server {
  return createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("Content-Type", "application/json");
    const pathSegments = getPathSegments(req.url || "");
    const queryParams = parseQueryParams(req.url || "");
    const myAgentId = req.headers["x-agent-id"] as string | undefined;
    const handled = await handleApps(req, res, pathSegments, queryParams, myAgentId);
    if (!handled) {
      res.writeHead(404);
      res.end(JSON.stringify({ error: "not found" }));
    }
  });
}

async function request<T>(
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: T }> {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      "X-Agent-ID": AGENT_ID,
      ...init.headers,
    },
  });
  return { status: response.status, body: (await response.json()) as T };
}

beforeAll(async () => {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(`${TEST_DB_PATH}${suffix}`);
    } catch {}
  }
  initDb(TEST_DB_PATH);
  server = createTestServer();
  const port = await listenOnFreePort(server, "127.0.0.1");
  base = `http://127.0.0.1:${port}`;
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

// Minimal valid definition wrapper — mirrors the shape used in apps-spike.test.ts.
function defWith(models: Record<string, unknown>): Record<string, unknown> {
  return {
    models,
    pages: {
      main: {
        root: "root",
        elements: {
          root: { type: "Container", props: {} },
        },
      },
    },
    defaultPage: "main",
  };
}

const NOTE_COLUMNS = {
  title: { kind: "string", required: true },
  payload: { kind: "json", required: true },
};

/**
 * `{"s":"<ascii>"}` serializes to (body length + 8) bytes, so the boundary can
 * be pinned to the byte: `jsonOfSerializedBytes(DEFAULT_JSON_COLUMN_MAX_BYTES)` is the
 * largest value a json column accepts.
 */
function jsonOfSerializedBytes(bytes: number): { s: string } {
  return { s: "x".repeat(bytes - 8) };
}

describe("json column kind — definition schema", () => {
  test("accepts kind: json with required and object default", async () => {
    const result = await parseAppDefinition(
      defWith({
        note: {
          columns: {
            title: { kind: "string", required: true },
            payload: { kind: "json", required: true, default: { tags: [], pinned: false } },
          },
        },
      }),
      { writerIsUser: true },
    );
    expect(result.success).toBe(true);
  });
});

async function createNoteApp(
  columns: Record<string, unknown> = NOTE_COLUMNS,
): Promise<{ appId: string; model: ModelDef }> {
  const parsed = await parseAppDefinition(defWith({ note: { columns } }), {
    writerIsUser: true,
  });
  if (!parsed.success) {
    throw new Error(`test definition failed validation: ${JSON.stringify(parsed.issues)}`);
  }
  const app = await createApp({
    name: `Json notes ${crypto.randomUUID()}`,
    definition: parsed.definition,
  });
  const model = parsed.definition.models.note;
  if (!model) throw new Error("note model missing from parsed definition");
  return { appId: app.id, model };
}

async function expectRowValidationError(promise: Promise<unknown>): Promise<AppRowValidationError> {
  let error: unknown;
  try {
    await promise;
  } catch (caught) {
    error = caught;
  }
  if (!(error instanceof AppRowValidationError)) {
    throw new Error("expected the row write to reject with AppRowValidationError");
  }
  return error;
}

describe("json column kind — row mutations", () => {
  test("createAppRow accepts a nested object and returns it intact", async () => {
    const { appId, model } = await createNoteApp();
    const payload = { tags: ["a", "b"], meta: { depth: { n: 1, ok: true, none: null } } };
    const created = await createAppRow(appId, "note", model, { title: "n1", payload });
    const fetched = await getAppRow(appId, "note", created.id);
    if (!fetched) throw new Error("row missing after create");
    expect(fetched.payload).toEqual(payload);
  });

  test("patchAppRow replaces a json value and can clear a non-required one", async () => {
    const { appId, model } = await createNoteApp({
      title: { kind: "string", required: true },
      payload: { kind: "json" },
    });
    const created = await createAppRow(appId, "note", model, { title: "n", payload: { v: 1 } });
    await patchAppRow(appId, "note", model, created.id, { payload: [{ v: 2 }] });
    expect((await getAppRow(appId, "note", created.id))?.payload).toEqual([{ v: 2 }]);
    await patchAppRow(appId, "note", model, created.id, { payload: null });
    expect((await getAppRow(appId, "note", created.id))?.payload).toBeUndefined();
    const error = await expectRowValidationError(
      patchAppRow(appId, "note", model, created.id, {
        payload: jsonOfSerializedBytes(DEFAULT_JSON_COLUMN_MAX_BYTES + 1),
      }),
    );
    expect(error.issues).toContainEqual({
      path: "values.payload",
      message: "json value exceeds the 256KB size limit",
    });
  });

  test("row value: exactly 256KB serialized passes, one byte more fails", async () => {
    const { appId, model } = await createNoteApp();
    const exact = jsonOfSerializedBytes(DEFAULT_JSON_COLUMN_MAX_BYTES);
    const created = await createAppRow(appId, "note", model, { title: "n1", payload: exact });
    expect((await getAppRow(appId, "note", created.id))?.payload).toEqual(exact);

    const error = await expectRowValidationError(
      createAppRow(appId, "note", model, {
        title: "n1",
        payload: jsonOfSerializedBytes(DEFAULT_JSON_COLUMN_MAX_BYTES + 1),
      }),
    );
    expect(error.issues).toContainEqual({
      path: "values.payload",
      message: "json value exceeds the 256KB size limit",
    });
  });
});

describe("json column kind — REST runtime", () => {
  async function createNoteAppViaApi(): Promise<string> {
    const result = await request<{ app: { id: string } }>("/api/apps", {
      method: "POST",
      body: JSON.stringify({
        name: "Json notes",
        definition: defWith({ note: { columns: NOTE_COLUMNS } }),
      }),
    });
    expect(result.status).toBe(201);
    return result.body.app.id;
  }

  test("filter.<col> on a json column is rejected", async () => {
    const appId = await createNoteAppViaApi();
    const result = await request<{ error: string; issues: unknown[] }>(
      `/api/apps/${appId}/models/note/rows?filter.payload=x`,
    );
    expect(result.status).toBe(400);
    expect(result.body.error).toBe("invalid row query");
    expect(result.body.issues).toContainEqual({
      path: "filter.payload",
      message: "json columns cannot be filtered",
    });
  });

  // Bodies are sent as raw text: `JSON.parse("1e400")` is `Infinity`, which
  // `JSON.stringify` would otherwise persist as `null`, even on a required column.
  test("a row value with a non-finite number is rejected, top-level and nested", async () => {
    const appId = await createNoteAppViaApi();
    for (const body of [
      '{"values":{"title":"top","payload":1e400}}',
      '{"values":{"title":"nested","payload":{"n":[1,{"deep":-1e400}]}}}',
    ]) {
      const result = await request<{ error: string; issues: unknown[] }>(
        `/api/apps/${appId}/models/note/rows`,
        { method: "POST", body },
      );
      expect(result.status).toBe(400);
      expect(result.body.issues).toContainEqual({
        path: "values.payload",
        message: "json value contains a non-finite number",
      });
    }
    const listed = await request<{ rows: unknown[] }>(`/api/apps/${appId}/models/note/rows`);
    expect(listed.status).toBe(200);
    expect(listed.body.rows).toEqual([]);
  });

  test("migration.<col>.set backfills an object into a new json column", async () => {
    const appId = await createNoteAppViaApi();
    const app = await getApp(appId);
    const model = app?.definition.models.note;
    if (!model) throw new Error("note model missing");
    const row = await createAppRow(appId, "note", model, { title: "n1", payload: { v: 1 } });

    const meta = { tags: ["x"], nested: { n: 1 } };
    const applied = await request<{ migration: { backfilled: number } }>(`/api/apps/${appId}`, {
      method: "PATCH",
      body: JSON.stringify({
        definition: { models: { note: { columns: { meta: { kind: "json", required: true } } } } },
        migration: { meta: { set: meta } },
      }),
    });
    expect(applied).toMatchObject({ status: 200, body: { migration: { backfilled: 1 } } });
    expect((await getAppRow(appId, "note", row.id))?.meta).toEqual(meta);
  });
});

describe("json column kind — configurable size limit", () => {
  const original = process.env.APPS_JSON_COLUMN_MAX_BYTES;
  afterEach(() => {
    if (original === undefined) delete process.env.APPS_JSON_COLUMN_MAX_BYTES;
    else process.env.APPS_JSON_COLUMN_MAX_BYTES = original;
  });

  // The cap is an upsert-time constraint: lowering it must not turn an app
  // saved under the higher cap into one that "needs repair" on every read.
  test("lowering the cap keeps an app saved under the higher cap readable", async () => {
    process.env.APPS_JSON_COLUMN_MAX_BYTES = "4096";
    const definition = defWith({
      note: {
        columns: {
          title: { kind: "string", required: true },
          payload: { kind: "json", required: true, default: jsonOfSerializedBytes(2048) },
        },
      },
    });
    const created = await request<{ app: { id: string } }>("/api/apps", {
      method: "POST",
      body: JSON.stringify({ name: "Json cap", definition }),
    });
    expect(created.status).toBe(201);
    const appId = created.body.app.id;
    const stored = { s: "y".repeat(2048 - 8) };
    const createdRow = await request<{ row: { id: string } }>(
      `/api/apps/${appId}/models/note/rows`,
      { method: "POST", body: JSON.stringify({ values: { title: "big", payload: stored } }) },
    );
    expect(createdRow.status).toBe(201);

    process.env.APPS_JSON_COLUMN_MAX_BYTES = "1024";
    const app = await request<{ app: { definitionError?: unknown } }>(`/api/apps/${appId}`);
    expect(app.status).toBe(200);
    expect(app.body.app.definitionError).toBeUndefined();
    const rows = await request<{ rows: Array<{ payload: unknown }> }>(
      `/api/apps/${appId}/models/note/rows`,
    );
    expect(rows.status).toBe(200);
    expect(rows.body.rows.map((row) => row.payload)).toEqual([stored]);
    expect((await getAppRow(appId, "note", createdRow.body.row.id))?.payload).toEqual(stored);

    // Writing the same definition again under the lower cap is still refused.
    const rewritten = await request<{ error: string; issues: unknown[] }>(`/api/apps/${appId}`, {
      method: "PUT",
      body: JSON.stringify({ definition }),
    });
    expect(rewritten.status).toBe(400);
    expect(rewritten.body.issues).toContainEqual({
      path: "models.note.columns.payload.default",
      message: "json column default exceeds the 1KB size limit",
    });
  });
});
