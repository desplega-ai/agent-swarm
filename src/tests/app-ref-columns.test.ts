import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { importAppBundle } from "../apps/bundle";
import { type AppDefinition, parseAppDefinition } from "../apps/definition";
import {
  APP_ROW_LIST_LIMITS,
  type AppRow,
  AppRowValidationError,
  appIndexKey,
  appsNamespace,
  createAppRow,
  createAppRows,
  deleteAppRow,
  getAppRow,
  listAppRows,
  ONDELETE_LIMITS,
} from "../apps/row-store";
import { AppSchemaMigrationError, migrateAppSchema } from "../apps/schema-migrate";
import { createApp, getApp, updateApp } from "../apps/store";
import { closeDb, createTaskExtended, getDbClient, initDb, upsertKv } from "../be/db";
import { getStorage } from "../be/storage";

const TEST_DB_PATH = `/tmp/test-app-ref-columns-${process.pid}.sqlite`;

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
});

afterAll(async () => {
  closeDb();
  await removeDbFiles();
});

function defWith(models: Record<string, unknown>): Record<string, unknown> {
  return {
    models,
    pages: { main: { root: "root", elements: { root: { type: "Container", props: {} } } } },
    defaultPage: "main",
  };
}

async function parse(models: Record<string, unknown>) {
  return parseAppDefinition(defWith(models), { writerIsUser: true });
}

async function makeApp(
  models: Record<string, unknown>,
): Promise<{ appId: string; definition: AppDefinition }> {
  const parsed = await parse(models);
  if (!parsed.success) throw new Error(JSON.stringify(parsed.issues));
  const app = await createApp({
    name: `Refs ${crypto.randomUUID()}`,
    definition: parsed.definition,
  });
  return { appId: app.id, definition: parsed.definition };
}

function billing(onDelete?: "restrict" | "nullify") {
  return {
    customers: { columns: { name: { kind: "string" } } },
    invoices: {
      columns: {
        amount: { kind: "number" },
        customer: { kind: "ref", to: "customers", ...(onDelete ? { onDelete } : {}) },
      },
    },
  };
}

async function row(
  app: { appId: string; definition: AppDefinition },
  model: string,
  values: Record<string, unknown>,
): Promise<AppRow> {
  return createAppRow(app.appId, model, app.definition.models[model]!, values);
}

async function deleteRow(
  app: { appId: string; definition: AppDefinition },
  model: string,
  rowId: string,
): Promise<boolean> {
  return deleteAppRow(app.appId, model, app.definition.models[model]!, rowId);
}

/**
 * Index rows for `customerId` that sort ahead of every real row id ('-' < '0'),
 * each pointing at a stored invoice that holds another customer.
 */
async function insertFalsePositives(
  appId: string,
  customerId: string,
  otherCustomerId: string,
  count: number,
): Promise<void> {
  for (let index = 0; index < count; index++) {
    const id = `-fp-${String(index).padStart(3, "0")}`;
    const now = new Date().toISOString();
    await upsertKv({
      namespace: appsNamespace(appId),
      key: `invoices/row/${id}`,
      value: { id, createdAt: now, updatedAt: now, customer: otherCustomerId },
      valueType: "json",
    });
    await upsertKv({
      namespace: appsNamespace(appId),
      key: appIndexKey("invoices", "customer", customerId, id),
      value: "1",
      valueType: "json",
    });
  }
}

/** Migrate `app` to `models` and store the new definition, as an app write does. */
async function migrateTo(
  app: { appId: string; definition: AppDefinition },
  models: Record<string, unknown>,
  migration?: Record<string, unknown>,
): Promise<AppDefinition> {
  const next = await parse(models);
  if (!next.success) throw new Error(JSON.stringify(next.issues));
  await migrateAppSchema({
    appId: app.appId,
    previousDefinition: app.definition,
    nextDefinition: next.definition,
    migration: migration as never,
    snapshot: () => {},
    writeDefinition: () => updateApp(app.appId, { definition: next.definition }),
  });
  app.definition = next.definition;
  return next.definition;
}

async function expectMigrationRefused(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AppSchemaMigrationError);
    return JSON.stringify((error as AppSchemaMigrationError).issues);
  }
  throw new Error("expected AppSchemaMigrationError");
}

async function expectRefused(promise: Promise<unknown>): Promise<AppRowValidationError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AppRowValidationError);
    return error as AppRowValidationError;
  }
  throw new Error("expected AppRowValidationError");
}

describe("ref columns: schema", () => {
  test("to must name a model of the app or swarm:task", async () => {
    const result = await parse({
      invoices: { columns: { customer: { kind: "ref", to: "nope" } } },
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.issues).toContainEqual({
      path: "models.invoices.columns.customer.to",
      message: 'unknown model "nope"',
    });
    expect((await parse(billing())).success).toBe(true);
    expect(
      (await parse({ notes: { columns: { task: { kind: "ref", to: "swarm:task" } } } })).success,
    ).toBe(true);
  });

  test("a ref column needs to; to and onDelete only fit ref columns", async () => {
    expect((await parse({ a: { columns: { b: { kind: "ref" } } } })).success).toBe(false);
    expect((await parse({ a: { columns: { b: { kind: "string", to: "a" } } } })).success).toBe(
      false,
    );
  });

  test("onDelete is refused on a swarm:task ref", async () => {
    const result = await parse({
      notes: { columns: { task: { kind: "ref", to: "swarm:task", onDelete: "nullify" } } },
    });
    expect(result.success).toBe(false);
  });

  test("nullify is refused on a required ref", async () => {
    const models = billing("nullify");
    (models.invoices.columns.customer as Record<string, unknown>).required = true;
    const result = await parse(models);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.issues.map((issue) => issue.message)).toContain(
      "onDelete nullify is not allowed on a required ref",
    );
  });

  test("nullify is refused on a source-bound ref, in a definition and in a bundle", async () => {
    const models = {
      customers: { columns: { name: { kind: "string" } } },
      invoices: {
        sources: { pool: { connector: "swarm-tasks", joinKey: "taskKey" } },
        columns: {
          taskKey: { kind: "string" },
          customer: {
            kind: "ref",
            to: "customers",
            onDelete: "nullify",
            source: { of: "pool", field: "customerId" },
          },
        },
      },
    };
    const result = await parse(models);
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.issues).toContainEqual({
      path: "models.invoices.columns.customer.onDelete",
      message: "onDelete nullify is not allowed on a source-bound ref; use restrict",
    });
    // The same model with restrict is fine: a delete refuses, it never writes.
    (models.invoices.columns.customer as Record<string, unknown>).onDelete = "restrict";
    const restrict = await parse(models);
    expect(restrict.success).toBe(true);
    if (!restrict.success) return;

    const id = `bundle-${crypto.randomUUID()}`;
    const definition = structuredClone(restrict.definition);
    definition.models.invoices!.columns.customer!.onDelete = "nullify";
    const imported = await importAppBundle(
      {
        format: "swarm-app-bundle/v1",
        app: { id, name: `Bundle ${id}`, definition },
        rows: { customers: [{ id: "c1", name: "Acme" }] },
        scripts: [],
      },
      { keepId: true, writer: { kind: "operator" } },
    );
    expect(imported.ok).toBe(false);
    expect(await getApp(id)).toBeNull();
  });

  test("a dangling ref is refused on write", async () => {
    const app = await makeApp(billing());
    const error = await expectRefused(row(app, "invoices", { customer: "missing" }));
    expect(error.issues[0]?.message).toBe('no "customers" row with id "missing"');
    const customer = await row(app, "customers", { name: "Acme" });
    expect((await row(app, "invoices", { customer: customer.id })).customer).toBe(customer.id);
  });

  test("bulk writes batch task checks across columns and reject oversized batches before lookup", async () => {
    const names = ["a", "b", "c", "d", "e"];
    const columns = Object.fromEntries(
      names.map((name) => [name, { kind: "ref", to: "swarm:task" }]),
    );
    const app = await makeApp({ notes: { columns } });
    const write = (distinct: boolean) =>
      createAppRows(
        app.appId,
        "notes",
        app.definition.models.notes!,
        Array.from({ length: 500 }, (_, i) =>
          Object.fromEntries(names.map((name) => [name, distinct ? name + i : String(i)])),
        ),
      );
    const client = getDbClient();
    const reads = [spyOn(client, "query"), spyOn(client, "get")];
    const taskReads = () =>
      reads.flatMap((read) => read.mock.calls).filter(([sql]) => sql.includes("agent_tasks"));
    try {
      const error = await expectRefused(write(false));
      expect(error.issues[0]?.message).toContain("no task");
      expect(taskReads()).toHaveLength(1);
      const oversized = await expectRefused(write(true));
      expect(oversized.issues[0]?.message).toContain("distinct");
      expect(taskReads()).toHaveLength(1);
      expect(await listAppRows(app.appId, "notes")).toHaveLength(0);
    } finally {
      for (const read of reads) read.mockRestore();
    }
  });

  test("a swarm:task ref must name a task", async () => {
    const app = await makeApp({ notes: { columns: { task: { kind: "ref", to: "swarm:task" } } } });
    await expectRefused(row(app, "notes", { task: crypto.randomUUID() }));
    const task = await createTaskExtended("ref target", {});
    expect((await row(app, "notes", { task: task.id })).task).toBe(task.id);
  });

  test("a ref over 128 characters or outside [A-Za-z0-9_-] is refused", async () => {
    const app = await makeApp(billing());
    for (const value of ["a".repeat(129), "a/b", "a b", ""]) {
      const error = await expectRefused(row(app, "invoices", { customer: value }));
      expect(error.issues[0]?.message).toBe("must be a valid ref value");
    }
  });

  test("a bundle import with a dangling app ref returns 400 and creates no app", async () => {
    const parsed = await parse(billing());
    if (!parsed.success) throw new Error("bad definition");
    const id = `bundle-${crypto.randomUUID()}`;
    const result = await importAppBundle(
      {
        format: "swarm-app-bundle/v1",
        app: { id, name: `Bundle ${id}`, definition: parsed.definition },
        rows: {
          customers: [{ id: "c1", name: "Acme" }],
          invoices: [
            { id: "i1", customer: "c1" },
            { id: "i2", customer: "c2" },
          ],
        },
        scripts: [],
      },
      { keepId: true, writer: { kind: "operator" } },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.status).toBe(400);
    expect(result.error).toBe("invalid bundle rows");
    expect(result.issues).toEqual([
      {
        path: "rows.invoices.1.customer",
        message: 'no "customers" row with id "c2" in the bundle',
      },
    ]);
    expect(await getApp(id)).toBeNull();
  });

  test("an imported swarm:task ref to a missing task imports with a warning", async () => {
    const parsed = await parse({
      notes: { columns: { task: { kind: "ref", to: "swarm:task" } } },
    });
    if (!parsed.success) throw new Error("bad definition");
    const id = `bundle-${crypto.randomUUID()}`;
    const result = await importAppBundle(
      {
        format: "swarm-app-bundle/v1",
        app: { id, name: `Bundle ${id}`, definition: parsed.definition },
        rows: { notes: [{ id: "n1", task: "task-from-elsewhere" }] },
        scripts: [],
      },
      { keepId: true, writer: { kind: "operator" } },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.warnings).toContain(
      "1 swarm:task ref value(s) name tasks that do not exist here",
    );
    expect((await getAppRow(id, "notes", "n1"))?.task).toBe("task-from-elsewhere");
  });
});

describe("ref columns: onDelete", () => {
  test("restrict (the default) blocks the delete", async () => {
    const app = await makeApp(billing());
    const customer = await row(app, "customers", { name: "Acme" });
    const invoice = await row(app, "invoices", { customer: customer.id });
    const error = await expectRefused(deleteRow(app, "customers", customer.id));
    expect(error.issues[0]?.message).toContain(`invoices.customer on row "${invoice.id}"`);
    expect(await getAppRow(app.appId, "customers", customer.id)).not.toBeNull();
    await deleteRow(app, "invoices", invoice.id);
    expect(await deleteRow(app, "customers", customer.id)).toBe(true);
  });

  test("nullify clears the ref and keeps the row", async () => {
    const app = await makeApp(billing("nullify"));
    const customer = await row(app, "customers", { name: "Acme" });
    const invoice = await row(app, "invoices", { amount: 5, customer: customer.id });
    expect(await deleteRow(app, "customers", customer.id)).toBe(true);
    const after = await getAppRow(app.appId, "invoices", invoice.id);
    expect(after?.amount).toBe(5);
    expect(after && Object.hasOwn(after, "customer")).toBe(false);
    expect(await getAppRow(app.appId, "customers", customer.id)).toBeNull();
  });

  // Needs the row-events step (Phase 1) on main; un-skip there.
  test.skip("nullify emits app.row.updated through the row-events emitter", () => {});

  test("a self-ref between rows of one delete does not block it", async () => {
    const app = await makeApp({
      nodes: { columns: { parent: { kind: "ref", to: "nodes" } } },
    });
    const root = await row(app, "nodes", {});
    const child = await row(app, "nodes", { parent: root.id });
    const { deleteAppRows } = await import("../apps/row-store");
    expect(
      await deleteAppRows(app.appId, "nodes", app.definition.models.nodes!, [root.id, child.id]),
    ).toBe(2);
  });

  test("two concurrent cross-deletes finish", async () => {
    const app = await makeApp({
      alphas: { columns: { beta: { kind: "ref", to: "betas", onDelete: "nullify" } } },
      betas: { columns: { alpha: { kind: "ref", to: "alphas", onDelete: "nullify" } } },
    });
    const alpha = await row(app, "alphas", {});
    const beta = await row(app, "betas", { alpha: alpha.id });
    const { patchAppRow } = await import("../apps/row-store");
    await patchAppRow(app.appId, "alphas", app.definition.models.alphas!, alpha.id, {
      beta: beta.id,
    });
    const results = await Promise.race([
      Promise.all([deleteRow(app, "alphas", alpha.id), deleteRow(app, "betas", beta.id)]),
      new Promise<string>((resolve) => setTimeout(() => resolve("deadlock"), 5000)),
    ]);
    expect(results).toEqual([true, true]);
  });

  test("a nullify over the cap aborts and changes nothing", async () => {
    const app = await makeApp(billing("nullify"));
    const customer = await row(app, "customers", { name: "Acme" });
    const invoices = [];
    for (let i = 0; i < 4; i++)
      invoices.push(await row(app, "invoices", { customer: customer.id }));
    ONDELETE_LIMITS.nullifyMax = 3;
    try {
      const error = await expectRefused(deleteRow(app, "customers", customer.id));
      expect(error.issues[0]?.message).toContain("more than 3 referencing rows");
    } finally {
      ONDELETE_LIMITS.nullifyMax = 10000;
    }
    expect(await getAppRow(app.appId, "customers", customer.id)).not.toBeNull();
    for (const invoice of invoices) {
      expect((await getAppRow(app.appId, "invoices", invoice.id))?.customer).toBe(customer.id);
    }
  });

  test("restrict finds a dependent past the listAppRows caps", async () => {
    const app = await makeApp(billing());
    const customer = await row(app, "customers", { name: "Acme" });
    await row(app, "invoices", { customer: customer.id });
    const saved = { ...APP_ROW_LIST_LIMITS };
    APP_ROW_LIST_LIMITS.rowCap = 0;
    APP_ROW_LIST_LIMITS.indexMaxKeys = 0;
    try {
      expect(
        await listAppRows(app.appId, "invoices", [{ column: "customer", value: customer.id }]),
      ).toEqual([]);
      await expectRefused(deleteRow(app, "customers", customer.id));
    } finally {
      Object.assign(APP_ROW_LIST_LIMITS, saved);
    }
  });

  test("21 colliding false positives ahead of one real dependent do not hide it", async () => {
    for (const onDelete of ["restrict", "nullify"] as const) {
      const app = await makeApp(billing(onDelete));
      const customer = await row(app, "customers", { name: "Acme" });
      const other = await row(app, "customers", { name: "Other" });
      const invoice = await row(app, "invoices", { customer: customer.id });
      await insertFalsePositives(app.appId, customer.id, other.id, 21);
      if (onDelete === "restrict") {
        const error = await expectRefused(deleteRow(app, "customers", customer.id));
        expect(error.issues[0]?.message).toContain(`on row "${invoice.id}"`);
        expect(error.issues[0]?.message).not.toContain("-fp-");
      } else {
        expect(await deleteRow(app, "customers", customer.id)).toBe(true);
        const after = await getAppRow(app.appId, "invoices", invoice.id);
        expect(after && Object.hasOwn(after, "customer")).toBe(false);
        expect((await getAppRow(app.appId, "invoices", "-fp-000"))?.customer).toBe(other.id);
      }
    }
  });

  test("false positives do not count toward the nullify cap", async () => {
    const app = await makeApp(billing("nullify"));
    const customer = await row(app, "customers", { name: "Acme" });
    const other = await row(app, "customers", { name: "Other" });
    const invoices = [];
    for (let i = 0; i < 3; i++)
      invoices.push(await row(app, "invoices", { customer: customer.id }));
    await insertFalsePositives(app.appId, customer.id, other.id, 5);
    ONDELETE_LIMITS.nullifyMax = 3;
    try {
      expect(await deleteRow(app, "customers", customer.id)).toBe(true);
    } finally {
      ONDELETE_LIMITS.nullifyMax = 10000;
    }
    for (const invoice of invoices) {
      const after = await getAppRow(app.appId, "invoices", invoice.id);
      expect(after && Object.hasOwn(after, "customer")).toBe(false);
    }
  });
});

describe("ref columns: onDelete nullify cap counts rows", () => {
  test("two rows that ref the target through two columns each are two rows", async () => {
    const app = await makeApp({
      customers: { columns: { name: { kind: "string" } } },
      invoices: {
        columns: {
          billTo: { kind: "ref", to: "customers", onDelete: "nullify" },
          shipTo: { kind: "ref", to: "customers", onDelete: "nullify" },
        },
      },
    });
    const customer = await row(app, "customers", { name: "Acme" });
    const invoices = [];
    for (let i = 0; i < 2; i++)
      invoices.push(await row(app, "invoices", { billTo: customer.id, shipTo: customer.id }));
    ONDELETE_LIMITS.nullifyMax = 3;
    try {
      expect(await deleteRow(app, "customers", customer.id)).toBe(true);
    } finally {
      ONDELETE_LIMITS.nullifyMax = 10000;
    }
    for (const invoice of invoices) {
      const after = await getAppRow(app.appId, "invoices", invoice.id);
      expect(after).not.toBeNull();
      expect(after && Object.hasOwn(after, "billTo")).toBe(false);
      expect(after && Object.hasOwn(after, "shipTo")).toBe(false);
    }
  });
});

describe("ref columns: schema migration", () => {
  test("string -> ref keeps values that resolve and reports the rest", async () => {
    const before = await makeApp({
      customers: { columns: { name: { kind: "string" } } },
      invoices: { columns: { customer: { kind: "string" } } },
    });
    const customer = await row(before, "customers", { name: "Acme" });
    const good = await row(before, "invoices", { customer: customer.id });
    const bad = await row(before, "invoices", { customer: "gone" });
    const next = await parse(billing());
    if (!next.success) throw new Error("bad definition");
    const { AppSchemaMigrationError, migrateAppSchema } = await import("../apps/schema-migrate");
    const migrate = (migration?: Record<string, unknown>) =>
      migrateAppSchema({
        appId: before.appId,
        previousDefinition: before.definition,
        nextDefinition: next.definition,
        migration: migration as never,
        snapshot: () => {},
        writeDefinition: () => true,
      });

    let refused: unknown;
    try {
      await migrate();
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(AppSchemaMigrationError);
    expect(
      JSON.stringify((refused as InstanceType<typeof AppSchemaMigrationError>).issues),
    ).toContain('1 row holds \\"gone\\"');

    await migrate({ customer: { coerce: true, else: null } });
    expect((await getAppRow(before.appId, "invoices", good.id))?.customer).toBe(customer.id);
    const cleared = await getAppRow(before.appId, "invoices", bad.id);
    expect(cleared && Object.hasOwn(cleared, "customer")).toBe(false);
    // The ref column is indexed now: the rebuilt index finds the dependent.
    const { referencingRows } = await import("../apps/row-store");
    const found = [];
    for await (const dependent of referencingRows(
      before.appId,
      "invoices",
      "customer",
      customer.id,
    ))
      found.push(dependent.id);
    expect(found).toEqual([good.id]);
  });
  test("a target delete during a string -> ref migration waits for the commit", async () => {
    const app = await makeApp({
      customers: { columns: { name: { kind: "string" } } },
      invoices: { columns: { customer: { kind: "string" } } },
    });
    const customer = await row(app, "customers", { name: "Acme" });
    const invoice = await row(app, "invoices", { customer: customer.id });

    // Pause the migration right after its ref check read the customer row.
    const kv = getStorage().repos.kv;
    const findEntries = kv.findEntries;
    let reached!: () => void;
    const paused = new Promise<void>((resolve) => (reached = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let armed = true;
    kv.findEntries = (async (...args: Parameters<typeof findEntries>) => {
      const found = await findEntries.apply(kv, args);
      if (armed && args[1].includes(`customers/row/${customer.id}`)) {
        armed = false;
        reached();
        await gate;
      }
      return found;
    }) as typeof findEntries;
    let outcome: PromiseSettledResult<unknown>[];
    try {
      const migration = migrateTo(app, billing());
      await paused;
      const deletion = deleteRow(app, "customers", customer.id);
      await Bun.sleep(50);
      release();
      outcome = await Promise.race([
        Promise.allSettled([migration, deletion]),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("deadlock")), 5000)),
      ]);
    } finally {
      kv.findEntries = findEntries;
      release();
    }
    expect(outcome.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
    expect((outcome[1] as PromiseRejectedResult).reason).toBeInstanceOf(AppRowValidationError);
    const stored = await getAppRow(app.appId, "invoices", invoice.id);
    expect(stored?.customer).toBe(customer.id);
    expect(await getAppRow(app.appId, "customers", customer.id)).not.toBeNull();
  });

  test("a set directive on a ref whose target stays the same must name a row", async () => {
    const app = await makeApp(billing());
    const invoice = await row(app, "invoices", { amount: 1 });
    const required = billing();
    (required.invoices.columns.customer as Record<string, unknown>).required = true;
    const issues = await expectMigrationRefused(
      migrateTo(app, required, { customer: { set: "missing" } }),
    );
    expect(issues).toContain('value \\"missing\\" is not valid');
    expect(await getAppRow(app.appId, "invoices", invoice.id)).not.toHaveProperty("customer");

    const customer = await row(app, "customers", { name: "Acme" });
    await migrateTo(app, required, { customer: { set: customer.id } });
    expect((await getAppRow(app.appId, "invoices", invoice.id))?.customer).toBe(customer.id);
  });

  test("unhiding a ref whose target was deleted while hidden is refused", async () => {
    const app = await makeApp(billing());
    const customer = await row(app, "customers", { name: "Acme" });
    const kept = await row(app, "customers", { name: "Kept" });
    const invoice = await row(app, "invoices", { customer: customer.id });
    const other = await row(app, "invoices", { customer: kept.id });
    const hidden = billing();
    (hidden.invoices.columns.customer as Record<string, unknown>).hidden = true;
    await migrateTo(app, hidden);
    expect(await deleteRow(app, "customers", customer.id)).toBe(true);

    const issues = await expectMigrationRefused(migrateTo(app, billing()));
    expect(issues).toContain(`1 row holds \\"${customer.id}\\"`);
    expect(app.definition.models.invoices!.columns.customer!.hidden).toBe(true);

    await migrateTo(app, billing(), { customer: { coerce: true, else: null } });
    const cleared = await getAppRow(app.appId, "invoices", invoice.id);
    expect(cleared && Object.hasOwn(cleared, "customer")).toBe(false);
    expect((await getAppRow(app.appId, "invoices", other.id))?.customer).toBe(kept.id);
    // Visible again, the kept ref restricts its target once more.
    await expectRefused(deleteRow(app, "customers", kept.id));
  });

  /** billing() plus a model whose hidden `customer` column a purge can target. */
  function withArchive(models: Record<string, unknown>): Record<string, unknown> {
    return {
      ...models,
      archived: { columns: { customer: { kind: "string", hidden: true } } },
    };
  }

  test("a purge for another model's hidden column does not waive an unhidden ref's check", async () => {
    const app = await makeApp(withArchive(billing()));
    const customer = await row(app, "customers", { name: "Acme" });
    const invoice = await row(app, "invoices", { customer: customer.id });
    const hidden = billing();
    (hidden.invoices.columns.customer as Record<string, unknown>).hidden = true;
    await migrateTo(app, withArchive(hidden));
    expect(await deleteRow(app, "customers", customer.id)).toBe(true);

    const issues = await expectMigrationRefused(
      migrateTo(app, withArchive(billing()), { customer: { purge: true } }),
    );
    expect(issues).toContain(`1 row holds \\"${customer.id}\\"`);
    expect(app.definition.models.invoices!.columns.customer!.hidden).toBe(true);
    expect((await getAppRow(app.appId, "invoices", invoice.id))?.customer).toBe(customer.id);

    // A directive that does apply to the visible column still repairs it.
    await migrateTo(app, withArchive(billing()), { customer: { coerce: true, else: null } });
    const cleared = await getAppRow(app.appId, "invoices", invoice.id);
    expect(cleared && Object.hasOwn(cleared, "customer")).toBe(false);
  });

  test("a purge for another model's hidden column does not waive a string -> ref check", async () => {
    const app = await makeApp(
      withArchive({
        customers: { columns: { name: { kind: "string" } } },
        invoices: { columns: { amount: { kind: "number" }, customer: { kind: "string" } } },
      }),
    );
    const customer = await row(app, "customers", { name: "Acme" });
    const invoice = await row(app, "invoices", { customer: customer.id });
    const archived = await row(app, "archived", {});
    await upsertKv({
      namespace: appsNamespace(app.appId),
      key: `archived/row/${archived.id}`,
      value: { ...archived, customer: "old" },
      valueType: "json",
    });
    expect(await deleteRow(app, "customers", customer.id)).toBe(true);

    const issues = await expectMigrationRefused(
      migrateTo(app, withArchive(billing()), { customer: { purge: true } }),
    );
    expect(issues).toContain(`1 row holds \\"${customer.id}\\"`);
    expect(app.definition.models.invoices!.columns.customer!.kind).toBe("string");
    expect((await getAppRow(app.appId, "archived", archived.id))?.customer).toBe("old");

    // The purge still removes the hidden values it does target.
    await migrateTo(app, app.definition.models, { customer: { purge: true } });
    const purged = await getAppRow(app.appId, "archived", archived.id);
    expect(purged && Object.hasOwn(purged, "customer")).toBe(false);
    expect((await getAppRow(app.appId, "invoices", invoice.id))?.customer).toBe(customer.id);
  });

  test("a purge still waives the checks of a column it hides while changing its kind", async () => {
    const app = await makeApp({
      customers: { columns: { name: { kind: "string" } } },
      invoices: { columns: { amount: { kind: "number" }, customer: { kind: "string" } } },
    });
    const invoice = await row(app, "invoices", { customer: "not-a-row" });
    const hidden = billing();
    (hidden.invoices.columns.customer as Record<string, unknown>).hidden = true;
    await migrateTo(app, hidden, { customer: { purge: true } });
    const purged = await getAppRow(app.appId, "invoices", invoice.id);
    expect(purged && Object.hasOwn(purged, "customer")).toBe(false);
    expect(app.definition.models.invoices!.columns.customer!.kind).toBe("ref");
  });
});
