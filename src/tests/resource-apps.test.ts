/**
 * The app definition pre-check and operations (src/be/resources/apps.ts).
 *
 * The authorization table runs `assertCanManageApp` and every operation without the
 * pre-check for each principal kind, with RBAC on and off, on SQLite. It proves that each
 * operation checks `app.manage` itself. The audit cases pin one row per request: the
 * pre-check audits its decision, allow or deny, and an operation audits only a refusal.
 * The operations do not run in one transaction (see the module comment), so Postgres
 * replay adds nothing here.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { APP_BUNDLE_FORMAT } from "../apps/bundle";
import { createApp, getApp } from "../apps/store";
import { snapshotApp } from "../apps/version";
import {
  assertCanManageApp,
  createAppFor,
  deleteAppFor,
  importAppFor,
  patchAppFor,
  replaceAppFor,
  rollbackAppFor,
} from "../be/resources/apps";
import { ResourceNotFoundError } from "../be/resources/errors";
import { clearAuditSink, type RbacPrincipal } from "../rbac";
import {
  ALL_OK,
  audited,
  createAgents,
  type Expected,
  outcome,
  principalsFor,
  recordAudits,
  saveEnv,
  sqlite,
  WHO,
  type Who,
} from "./resource-test-helpers";

const definition = (title = "Main") => ({
  models: {},
  queries: {},
  actions: {},
  pages: {
    main: { title, root: "root", elements: { root: { type: "Stack", props: {}, children: [] } } },
  },
  defaultPage: "main",
});

const seedApp = async () => {
  const app = await createApp({ name: `app-${crypto.randomUUID()}`, definition: definition() });
  await snapshotApp(app.id);
  return app.id;
};

const ctx = { source: "http", writer: { agentId: undefined, isUser: true } } as const;

/** Each operation, run once against a fresh app where it needs one. */
const OPERATIONS: Record<string, (principal: RbacPrincipal) => Promise<unknown>> = {
  create: (principal) =>
    createAppFor(principal, { name: "created", definition: definition() }, ctx),
  replace: async (principal) =>
    replaceAppFor(principal, await seedApp(), { definition: { value: definition("B") } }, ctx),
  patch: async (principal) =>
    patchAppFor(
      principal,
      {
        appId: await seedApp(),
        nextDefinition: () => ({ success: true, definition: definition("C") }),
      },
      ctx,
    ),
  rollback: async (principal) =>
    rollbackAppFor(principal, { appId: await seedApp(), version: 1 }, ctx),
  delete: async (principal) => deleteAppFor(principal, await seedApp(), ctx),
  import: (principal) =>
    importAppFor(
      principal,
      {
        format: APP_BUNDLE_FORMAT,
        app: { id: crypto.randomUUID(), name: "imported", definition: definition() },
        rows: {},
        scripts: [],
      },
      { source: "http", keepId: false, writer: { kind: "operator" } },
    ),
};

const refusedWithRbac: Expected = { ...ALL_OK, userNoGrant: "app.manage", guest: "app.manage" };
const refusedWithoutRbac: Expected = { ...ALL_OK, guest: "app.manage" };

describe("app definition write authorization", () => {
  const engine = sqlite();
  const restore = saveEnv("RBAC_ENABLED");
  let principals: Record<Who, RbacPrincipal>;

  beforeAll(async () => {
    await engine.open();
    principals = principalsFor(await createAgents());
  });

  afterAll(async () => {
    restore();
    await engine.close();
  });

  for (const [rbac, expected] of [
    ["true", refusedWithRbac],
    ["false", refusedWithoutRbac],
  ] as const) {
    test(`the pre-check with RBAC_ENABLED=${rbac}`, async () => {
      process.env.RBAC_ENABLED = rbac;
      for (const who of WHO) {
        const got = await outcome(() => assertCanManageApp(principals[who], undefined, "http"));
        expect(`${who}: ${got}`).toBe(`${who}: ${expected[who]}`);
      }
    });

    for (const [name, run] of Object.entries(OPERATIONS)) {
      test(`${name} checks app.manage itself with RBAC_ENABLED=${rbac}`, async () => {
        process.env.RBAC_ENABLED = rbac;
        for (const who of WHO) {
          const got = await outcome(() => run(principals[who]));
          expect(`${who}: ${got}`).toBe(`${who}: ${expected[who]}`);
        }
      });
    }
  }
});

describe("app definition operations", () => {
  const engine = sqlite();
  const operator: RbacPrincipal = { kind: "operator" };
  const guest: RbacPrincipal = { kind: "guest" };

  beforeAll(async () => {
    await engine.open();
    recordAudits();
  });

  afterAll(async () => {
    clearAuditSink();
    await engine.close();
  });

  test("one audit row per request: the pre-check decides, the operation audits only a refusal", async () => {
    const allowed = await audited(async () => {
      assertCanManageApp(operator, undefined, "http");
      return createAppFor(operator, { name: "audited", definition: definition() }, ctx);
    });
    expect(allowed.error).toBeUndefined();
    expect(allowed.rows).toEqual([{ verb: "app.manage", allow: true }]);

    const refused = await audited(() => assertCanManageApp(guest, undefined, "http"));
    expect(refused.rows).toEqual([{ verb: "app.manage", allow: false }]);

    const opRefused = await audited(() =>
      createAppFor(guest, { name: "refused", definition: definition() }, ctx),
    );
    expect(opRefused.rows).toEqual([{ verb: "app.manage", allow: false }]);
  });

  test("a refused operation writes nothing", async () => {
    const appId = await seedApp();
    await outcome(() => deleteAppFor(guest, appId, ctx));
    await outcome(() =>
      replaceAppFor(guest, appId, { name: "renamed", definition: { value: definition("X") } }, ctx),
    );
    const app = await getApp(appId);
    expect(app?.name.startsWith("app-")).toBe(true);
    expect(app?.definition.pages.main?.title).toBe("Main");
  });

  test("each operation writes for an allowed caller", async () => {
    const created = await createAppFor(operator, { name: "made", definition: definition() }, ctx);
    if (!created.ok) throw new Error("create failed");
    const appId = created.app.id;

    const replaced = await replaceAppFor(
      operator,
      appId,
      { name: "replaced", definition: { value: definition("R") } },
      ctx,
    );
    expect(replaced.ok && replaced.app?.name).toBe("replaced");

    const patched = await patchAppFor(
      operator,
      { appId, nextDefinition: () => ({ success: true, definition: definition("P") }) },
      ctx,
    );
    expect(patched.ok && patched.app?.definition.pages.main?.title).toBe("P");

    const rolledBack = await rollbackAppFor(operator, { appId, version: 1 }, ctx);
    expect(rolledBack.app.definition.pages.main?.title).toBe("Main");

    await deleteAppFor(operator, appId, ctx);
    expect(await getApp(appId)).toBeNull();
    await expect(deleteAppFor(operator, appId, ctx)).rejects.toBeInstanceOf(ResourceNotFoundError);
  });

  test("a missing app, a refused request and an invalid definition keep their failure reasons", async () => {
    const missing = crypto.randomUUID();
    expect(await replaceAppFor(operator, missing, {}, ctx)).toEqual({
      ok: false,
      reason: "not-found",
    });
    const patched = await patchAppFor(
      operator,
      { appId: await seedApp(), nextDefinition: () => ({ success: false, error: "both" }) },
      ctx,
    );
    expect(patched.ok === false && [patched.reason, patched.message]).toEqual(["rejected", "both"]);
    const invalid = await replaceAppFor(
      operator,
      await seedApp(),
      { definition: { value: { pages: "nope" } } },
      ctx,
    );
    expect(invalid.ok === false && invalid.reason).toBe("invalid-definition");
  });
});
