import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { type AppDefinition, parseAppDefinition } from "../apps/definition";
import { attachRowLinks, taskReadCheck } from "../apps/row-links";
import {
  type AppRow,
  AppRowValidationError,
  appIndexKey,
  appsNamespace,
  createAppRow,
} from "../apps/row-store";
import { createApp } from "../apps/store";
import { closeDb, createTaskExtended, createUser, initDb, upsertKv } from "../be/db";
import { handleApps } from "../http/apps";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { listenOnFreePort } from "./test-net";

const TEST_DB_PATH = `/tmp/test-app-query-expand-${process.pid}.sqlite`;
const AGENT_ID = crypto.randomUUID();
let server: Server;
let base = "";

async function removeDbFiles(): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(`${TEST_DB_PATH}${suffix}`);
    } catch {}
  }
}

beforeAll(async () => {
  await removeDbFiles();
  initDb(TEST_DB_PATH);
  server = createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("Content-Type", "application/json");
    const handled = await handleApps(
      req,
      res,
      getPathSegments(req.url || ""),
      parseQueryParams(req.url || ""),
      req.headers["x-agent-id"] as string | undefined,
    );
    if (!handled) {
      res.writeHead(404);
      res.end(JSON.stringify({ error: "not found" }));
    }
  });
  base = `http://127.0.0.1:${await listenOnFreePort(server, "127.0.0.1")}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDb();
  await removeDbFiles();
});

async function get<T>(path: string): Promise<{ status: number; body: T }> {
  const response = await fetch(`${base}${path}`, { headers: { "X-Agent-ID": AGENT_ID } });
  return { status: response.status, body: (await response.json()) as T };
}

const AGENT = taskReadCheck({ kind: "agent", agentId: AGENT_ID, isLead: false }, "mcp");

async function makeApp(): Promise<{ appId: string; definition: AppDefinition }> {
  const parsed = await parseAppDefinition(
    {
      models: {
        customers: { columns: { name: { kind: "string" } } },
        invoices: {
          columns: {
            amount: { kind: "number" },
            customer: { kind: "ref", to: "customers" },
            task: { kind: "ref", to: "swarm:task" },
          },
        },
      },
      queries: {
        withInvoices: {
          model: "customers",
          backlinks: [{ model: "invoices", via: "customer", limit: 1 }],
        },
      },
      pages: { main: { root: "root", elements: { root: { type: "Container", props: {} } } } },
      defaultPage: "main",
    },
    { writerIsUser: true },
  );
  if (!parsed.success) throw new Error(JSON.stringify(parsed.issues));
  const app = await createApp({
    name: `Links ${crypto.randomUUID()}`,
    definition: parsed.definition,
  });
  return { appId: app.id, definition: parsed.definition };
}

function create(
  app: { appId: string; definition: AppDefinition },
  model: string,
  values: Record<string, unknown>,
): Promise<AppRow> {
  return createAppRow(app.appId, model, app.definition.models[model]!, values);
}

type Backlinks = { rows: AppRow[]; hasMore: boolean };

describe("expand and backlinks", () => {
  test("expand attaches the target row, or null", async () => {
    const app = await makeApp();
    const customer = await create(app, "customers", { name: "Acme" });
    const linked = await create(app, "invoices", { customer: customer.id });
    const unlinked = await create(app, "invoices", { amount: 1 });
    const rows = await attachRowLinks(
      app.appId,
      app.definition.models,
      "invoices",
      [linked, unlinked],
      { expand: ["customer"] },
      AGENT,
    );
    expect((rows[0]!.$expand as Record<string, AppRow>).customer?.name).toBe("Acme");
    expect((rows[1]!.$expand as Record<string, unknown>).customer).toBeNull();
  });

  test("backlinks honour the per-parent limit and hasMore", async () => {
    const app = await makeApp();
    const busy = await create(app, "customers", { name: "Busy" });
    const quiet = await create(app, "customers", { name: "Quiet" });
    for (let i = 0; i < 3; i++) await create(app, "invoices", { amount: i, customer: busy.id });
    await create(app, "invoices", { amount: 9, customer: quiet.id });
    const backlinksOf = async (limit: number) =>
      (
        await attachRowLinks(
          app.appId,
          app.definition.models,
          "customers",
          [busy, quiet],
          { backlinks: [{ model: "invoices", via: "customer", limit }] },
          AGENT,
        )
      ).map((row) => (row.$backlinks as Record<string, Backlinks>)["invoices.customer"]!);
    const [busyTwo, quietTwo] = await backlinksOf(2);
    expect(busyTwo!.rows).toHaveLength(2);
    expect(busyTwo!.hasMore).toBe(true);
    expect(quietTwo!.rows.map((row) => row.amount)).toEqual([9]);
    expect(quietTwo!.hasMore).toBe(false);
    const [busyThree] = await backlinksOf(3);
    expect(busyThree!.rows).toHaveLength(3);
    expect(busyThree!.hasMore).toBe(false);
  });

  test("false-positive index rows count toward neither limit nor hasMore", async () => {
    const app = await makeApp();
    const customer = await create(app, "customers", { name: "Acme" });
    const other = await create(app, "customers", { name: "Other" });
    const real = [
      await create(app, "invoices", { customer: customer.id }),
      await create(app, "invoices", { customer: customer.id }),
    ];
    for (let index = 0; index < 5; index++) {
      const id = `-fp-${index}`; // sorts ahead of every UUID
      const now = new Date().toISOString();
      await upsertKv({
        namespace: appsNamespace(app.appId),
        key: `invoices/row/${id}`,
        value: { id, createdAt: now, updatedAt: now, customer: other.id },
        valueType: "json",
      });
      await upsertKv({
        namespace: appsNamespace(app.appId),
        key: appIndexKey("invoices", "customer", customer.id, id),
        value: "1",
        valueType: "json",
      });
    }
    const [linked] = await attachRowLinks(
      app.appId,
      app.definition.models,
      "customers",
      [customer],
      { backlinks: [{ model: "invoices", via: "customer", limit: 2 }] },
      AGENT,
    );
    const backlinks = (linked!.$backlinks as Record<string, Backlinks>)["invoices.customer"]!;
    expect(backlinks.rows.map((row) => row.id).sort()).toEqual(real.map((row) => row.id).sort());
    expect(backlinks.hasMore).toBe(false);
  });

  test("a swarm:task expansion is hidden from a caller without task read", async () => {
    const app = await makeApp();
    const owner = await createUser({ name: "Task owner" });
    const task = await createTaskExtended("Linked task", { requestedByUserId: owner.id });
    const invoice = await create(app, "invoices", { task: task.id });
    const expandWith = async (check: ReturnType<typeof taskReadCheck>) =>
      (
        (
          await attachRowLinks(
            app.appId,
            app.definition.models,
            "invoices",
            [invoice],
            { expand: ["task"] },
            check,
          )
        )[0]!.$expand as Record<string, Record<string, unknown>>
      ).task;
    expect(
      await expandWith(
        taskReadCheck(
          { kind: "user", userId: "someone-else", grant: { grantsAll: true, verbs: new Set() } },
          "http",
        ),
      ),
    ).toEqual({ id: task.id });
    expect(
      await expandWith(
        taskReadCheck(
          { kind: "user", userId: owner.id, grant: { grantsAll: true, verbs: new Set() } },
          "http",
        ),
      ),
    ).toEqual({
      id: task.id,
      title: "Linked task",
      status: task.status,
      agentId: task.agentId,
      updatedAt: task.lastUpdatedAt,
    });
  });

  test("a bad option is refused", async () => {
    const app = await makeApp();
    for (const links of [
      { expand: ["amount"] },
      { backlinks: [{ model: "invoices", via: "amount" }] },
      { backlinks: [{ model: "customers", via: "name" }] },
    ]) {
      await expect(
        attachRowLinks(app.appId, app.definition.models, "customers", [], links, AGENT),
      ).rejects.toBeInstanceOf(AppRowValidationError);
    }
    const parsed = await parseAppDefinition(
      {
        ...app.definition,
        queries: { bad: { model: "customers", expand: ["name"] } },
      },
      { writerIsUser: true },
    );
    expect(parsed.success).toBe(false);
  });

  test("the HTTP list and named-query routes attach links", async () => {
    const app = await makeApp();
    const customer = await create(app, "customers", { name: "Acme" });
    await create(app, "invoices", { amount: 1, customer: customer.id });
    await create(app, "invoices", { amount: 2, customer: customer.id });

    const listed = await get<{ rows: AppRow[] }>(
      `/api/apps/${app.appId}/models/invoices/rows?expand=customer&sort=amount:asc`,
    );
    expect(listed.status).toBe(200);
    expect(
      listed.body.rows.map((row) => (row.$expand as Record<string, AppRow>).customer?.id),
    ).toEqual([customer.id, customer.id]);

    const backlinked = await get<{ rows: AppRow[] }>(
      `/api/apps/${app.appId}/models/customers/rows?backlinks=invoices.customer:5`,
    );
    const all = (backlinked.body.rows[0]!.$backlinks as Record<string, Backlinks>)[
      "invoices.customer"
    ]!;
    expect(all.rows).toHaveLength(2);
    expect(all.hasMore).toBe(false);

    const bad = await get<{ error: string }>(
      `/api/apps/${app.appId}/models/customers/rows?backlinks=invoices.nope`,
    );
    expect(bad.status).toBe(400);

    const queried = await get<{ rows: AppRow[] }>(`/api/apps/${app.appId}/queries/withInvoices`);
    expect(queried.status).toBe(200);
    const one = (queried.body.rows[0]!.$backlinks as Record<string, Backlinks>)[
      "invoices.customer"
    ]!;
    expect(one.rows).toHaveLength(1);
    expect(one.hasMore).toBe(true);
  });
});
