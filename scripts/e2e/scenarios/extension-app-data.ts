import { createHash } from "node:crypto";
import { editDbFixture, sql } from "../db";
import {
  type ApiClient,
  asRecord,
  asRecords,
  asString,
  expect,
  expectStatus,
  pollUntil,
} from "../http";
import type { Scenario } from "../run";
import {
  adminToken,
  grantActiveVersion,
  installInline,
  legacyExtensionsFixture,
} from "./extension-helpers";
import { callTool, expectToolError, expectToolOk, type McpSession } from "./knowledge-helpers";

/**
 * App data tools (`app-list`, `app-get`, `app-query`, `app-rows-list`, `app-row-get`,
 * `app-row-create`, `app-rows-create`, `app-row-patch`, `app-row-delete`, `app-rows-delete`)
 * for an extension that runs as itself, on an isolated fixture API.
 *
 * - Without grants, every app data call from a hook or from an app action script is refused (403)
 *   with the grant API in the reason. The install scan lists the 10 grantable tools under `used`
 *   and ungrantable app tools under `unsupported`. The grant API refuses denied and ungrantable
 *   app tools with 400.
 * - After an admin grants them:
 *   - `app-list` returns only the apps that the extension's own package currently manages;
 *   - `app-get` reads its own app (whole, outline and path) without listing agent-fs `sourceFiles`;
 *   - `app-query`, `app-rows-list`, `app-row-get`, `app-row-create`, `app-rows-create`,
 *     `app-row-patch`, `app-row-delete` and `app-rows-delete` work on its own managed app, record
 *     `extension:<id>@<version>` in `createdBy` / `updatedBy`, and never leak task details on a
 *     `swarm:task` ref expansion (`$expand.<col>` holds only `{ id }`);
 *   - an app action script running as the extension creates a row in its own managed app;
 *   - another package's app, a person's app and an unknown app ID all get the same `forbidden`
 *     refusal without mutating foreign rows;
 *   - detaching a managed app removes it from `app-list` and causes every app data tool on it to
 *     fail with `forbidden`;
 *   - ungrantable and denied app tools (`app-action-run`, `app-sync`, `app-upsert`, `app-history`)
 *     stay refused even with a forced row in `extension_permissions`;
 *   - non-extension agents keep reading and writing apps as before, recording `agent:<id>`.
 */

type Json = Record<string, unknown>;

const SCRIPT_REF = "8c1d4a8e-2f4b-4c35-9a51-6f7d2a1b9c00";

const OPENED = [
  "app-get",
  "app-list",
  "app-query",
  "app-row-create",
  "app-row-delete",
  "app-row-get",
  "app-row-patch",
  "app-rows-create",
  "app-rows-delete",
  "app-rows-list",
];

const UNGRANTABLE_IN_HOOK = ["app-action-run", "app-history", "app-sync", "app-upsert"];

function appDataHooks(mark: string): string {
  return `
import { block, type SwarmExtension } from "swarm-extension";

type Answer = { success?: boolean; status?: number; message?: string; data?: Record<string, any> };

function summary(result: unknown) {
  const answer = (result ?? {}) as Answer;
  const data = answer.data ?? {};
  return {
    success: answer.success,
    status: answer.status,
    message: answer.message ?? data.message ?? data.error,
    code: data.code,
    appIds: Array.isArray(data.apps) ? data.apps.map((a: { id: string }) => a.id) : undefined,
    appId: data.app?.id ?? data.appId,
    sourceFiles: data.sourceFiles,
    outline: data.outline ? { name: data.outline.name } : undefined,
    value: data.value,
    row: data.row,
    rows: data.rows,
    count: data.count,
    total: data.total,
    ok: data.ok,
    deleted: data.deleted,
  };
}

const extension: SwarmExtension = (api) => {
  api.on("pre.tool.call", async (event, ctx) => {
    const args = (event.args ?? {}) as { key?: unknown };
    if (event.tool !== "kv-get" || typeof args.key !== "string") return;
    if (!args.key.startsWith("${mark}-")) return;
    const [op, first, second, third] = args.key.slice(${mark.length + 1}).split("/");
    let result: unknown;
    try {
      if (op === "list") {
        result = await ctx.swarm.app_list({});
      } else if (op === "get") {
        result = await ctx.swarm.app_get({ appId: first });
      } else if (op === "getoutline") {
        result = await ctx.swarm.app_get({ appId: first, outline: true });
      } else if (op === "getpath") {
        result = await ctx.swarm.app_get({ appId: first, path: "models.notes" });
      } else if (op === "query") {
        result = await ctx.swarm.app_query({ appId: first, query: "byTag", params: { tag: second } });
      } else if (op === "rowslist") {
        result = await ctx.swarm.app_rows_list({
          appId: first,
          model: "notes",
          ...(second ? { equals: { tag: second } } : {}),
        });
      } else if (op === "rowget") {
        result = await ctx.swarm.app_row_get({ appId: first, model: "notes", rowId: second });
      } else if (op === "rowcreate") {
        result = await ctx.swarm.app_row_create({
          appId: first,
          model: "notes",
          values: {
            text: "from-hook",
            tag: second || "alpha",
            ...(third ? { taskRef: third } : {}),
          },
        });
      } else if (op === "rowscreate") {
        result = await ctx.swarm.app_rows_create({
          appId: first,
          model: "notes",
          rows: [
            { text: "bulk-1", tag: second || "bulk" },
            { text: "bulk-2", tag: second || "bulk" },
          ],
        });
      } else if (op === "rowpatch") {
        result = await ctx.swarm.app_row_patch({
          appId: first,
          model: "notes",
          rowId: second,
          values: { text: third || "patched" },
        });
      } else if (op === "rowdelete") {
        result = await ctx.swarm.app_row_delete({ appId: first, model: "notes", rowId: second });
      } else if (op === "rowsdelete") {
        result = await ctx.swarm.app_rows_delete({
          appId: first,
          model: "notes",
          equals: { tag: second || "bulk" },
        });
      } else if (op === "actionrun") {
        result = await ctx.swarm.app_actionRun({ appId: first, action: "writeNote" });
      } else if (op === "sync") {
        result = await ctx.swarm.app_sync({ appId: first });
      } else if (op === "upsert") {
        result = await ctx.swarm.app_upsert({ name: "forbidden", definition: {} });
      } else if (op === "history") {
        result = await ctx.swarm.app_history({ appId: first });
      } else {
        return;
      }
    } catch (error) {
      return block(JSON.stringify({ threw: error instanceof Error ? error.message : String(error) }));
    }
    return block(JSON.stringify(summary(result)));
  });
};

export default extension;
`;
}

const WRITE_ACTION_SCRIPT = `import type { ScriptContext } from "swarm-sdk";

export default async function writeNote(
  args: { app?: { id: string }; text?: string },
  ctx: ScriptContext,
) {
  try {
    const res = (await ctx.swarm.app_row_create({
      appId: args.app!.id,
      model: "notes",
      values: { text: args.text ?? "from-action", tag: "action" },
    })) as { success?: boolean; status?: number; data?: Record<string, any> };
    return {
      success: res.success,
      status: res.status,
      row: res.data?.row,
      error: res.data?.error ?? res.data?.message,
    };
  } catch (error) {
    const err = error as { status?: number; message?: string };
    return {
      success: false,
      status: err.status ?? null,
      error: err.message ?? String(error),
    };
  }
}
`;

const NO_HOOKS = `import type { SwarmExtension } from "swarm-extension";

const extension: SwarmExtension = () => {};

export default extension;
`;

function notesDefinition(withAction = false): Json {
  return {
    models: {
      notes: {
        columns: {
          text: { kind: "string" },
          tag: { kind: "string" },
          taskRef: { kind: "ref", to: "swarm:task" },
        },
      },
    },
    queries: {
      byTag: {
        model: "notes",
        filter: { tag: { $param: "tag" } },
        expand: ["taskRef"],
      },
    },
    actions: withAction ? { writeNote: { kind: "script", scriptId: SCRIPT_REF } } : {},
    pages: {
      main: {
        title: "Main",
        root: "root",
        elements: { root: { type: "Stack", props: {}, children: [] } },
      },
    },
    defaultPage: "main",
  };
}

function appBundle(name: string, withAction = false, scriptName?: string): string {
  return JSON.stringify({
    format: "swarm-app-bundle/v1",
    app: { id: crypto.randomUUID(), name, definition: notesDefinition(withAction) },
    rows: {},
    scripts:
      withAction && scriptName
        ? [
            {
              id: SCRIPT_REF,
              name: scriptName,
              description: "Write a note row",
              intent: "Write a note row",
              source: "shipped in assets.scripts",
            },
          ]
        : [],
  });
}

type Report = {
  success?: unknown;
  status?: unknown;
  message?: unknown;
  code?: unknown;
  threw?: unknown;
  appIds?: string[];
  appId?: string;
  sourceFiles?: unknown;
  outline?: { name?: string };
  value?: unknown;
  row?: Record<string, unknown>;
  rows?: Array<Record<string, unknown>>;
  count?: number;
  total?: number;
  ok?: boolean;
  deleted?: number;
};

async function probe(mcp: McpSession, key: string): Promise<Report> {
  const outcome = expectToolError(await callTool(mcp, "kv-get", { key }), `probe ${key}`);
  const raw = outcome.message.trim();
  const start = raw.indexOf("{");
  expect(start >= 0, `probe ${key} did not return a JSON report: ${raw.slice(0, 400)}`);
  return JSON.parse(raw.slice(start)) as Report;
}

async function seedRow(api: ApiClient, appId: string, text: string, tag: string): Promise<string> {
  const res = await api("POST", `/api/apps/${appId}/models/notes/rows`, {
    body: { values: { text, tag } },
  });
  expectStatus(res, [201], `seed row on ${appId}`);
  return asString(asRecord(asRecord(res.json).row).id, "seeded row id");
}

async function listRowsHttp(api: ApiClient, appId: string): Promise<Json[]> {
  const res = await api("GET", `/api/apps/${appId}/models/notes/rows`);
  expectStatus(res, [200], `list rows of ${appId}`);
  return asRecords(asRecord(res.json), "rows");
}

function expectOutOfScope(report: Report, appId: string, label: string): void {
  expect(
    report.success === false &&
      report.code === "forbidden" &&
      String(report.message).includes(`app "${appId}" is not one that this extension manages`),
    `${label}: ${JSON.stringify(report)}`,
  );
}

const FORCED_CONTROL = "app-list";
const FORCED_DENIED = ["app-upsert", "app-patch", "app-patch-node", "app-rollback"] as const;
const FORCED_OUTSIDE = [
  "app-action-run",
  "app-sync",
  "app-action-status",
  "app-history",
  "app-diff",
  "app-catalog",
] as const;

/**
 * Base fixture plus one principal-mode extension with forced grant rows in `extension_permissions`
 * (direct DB writes, bypassing the grant API) and a live extension credential, so the test proves
 * that no DB row can open denied or ungrantable app tools while a grantable control row works.
 */
async function seededAppDataFixture(mark: string) {
  const forcedId = `forced-appdata-${mark}`;
  const forcedName = `e2e-forced-appdata-${mark}`;
  const token = `aseext_${createHash("sha256").update(forcedId).digest("hex")}`;
  const base = await legacyExtensionsFixture(`extension-app-data-base-${mark}`, [
    {
      id: forcedId,
      name: forcedName,
      manifest: {
        name: forcedName,
        description: "Forced app grants",
        version: "1.0.0",
        runtime: "api",
        assets: { hooks: "hooks.ts" },
      },
      files: { "hooks.ts": NO_HOOKS },
      enabled: true,
    },
  ]);
  const now = new Date().toISOString();
  const edited = editDbFixture(base, `extension-app-data-${mark}`, (db) => {
    db.run("UPDATE extensions SET identityMode = 'principal' WHERE id = ?", [forcedId]);
    db.run("UPDATE extension_versions SET identityMode = 'principal' WHERE extensionId = ?", [
      forcedId,
    ]);
    const contentHash = db.get<{ contentHash: string }>(
      "SELECT contentHash FROM extension_versions WHERE extensionId = ? AND version = 1",
      [forcedId],
    )?.contentHash;
    if (!contentHash) throw new Error("forced fixture: version 1 is missing");
    for (const op of [FORCED_CONTROL, ...FORCED_DENIED, ...FORCED_OUTSIDE]) {
      db.run(
        `INSERT INTO extension_permissions (extensionId, version, operation, contentHash, createdAt)
         VALUES (?, 1, ?, ?, ?)`,
        [forcedId, op, contentHash, now],
      );
    }
    db.run(
      `INSERT INTO extension_run_credentials (id, tokenHash, extensionId, version, contentHash, expiresAt, createdAt)
       VALUES (?, ?, ?, 1, ?, ?, ?)`,
      [
        `${forcedId}-cred`,
        createHash("sha256").update(token).digest("hex"),
        forcedId,
        contentHash,
        new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        now,
      ],
    );
  });
  return { fixture: edited.fixture, forcedToken: token };
}

export const extensionAppData: Scenario = {
  name: "extension-app-data",
  order: 669.5,
  async run(ctx) {
    const mark = `appops${ctx.nonce}`.toLowerCase().replace(/[^a-z0-9]/g, "");
    const a = `e2e-appdata-a-${mark}`;
    const b = `e2e-appdata-b-${mark}`;
    const { fixture, forcedToken } = await seededAppDataFixture(mark);
    const sut = await ctx.startFixtureSut(fixture, {
      EXTENSION_ALLOW_INLINE_INSTALL: "true",
      EXTENSION_HANDLER_TIMEOUT_MS: "30000",
    });
    let mcp: McpSession | undefined;
    try {
      const { api, db } = sut;
      const admin = await adminToken(api, `e2e-appdata-admin-${mark}`);
      const workerRes = await api("POST", "/api/agents", {
        body: { name: `e2e-appdata-worker-${mark}`, role: "worker" },
      });
      expectStatus(workerRes, [201], "register worker");
      const workerId = asString(asRecord(workerRes.json).id, "worker id");
      mcp = await sut.connectMcp(workerId);

      // A swarm task whose title/prompt must never leak through app ref expansion.
      const taskRes = await api("POST", "/api/tasks", {
        body: { task: `Confidential task text ${mark}` },
      });
      expectStatus(taskRes, [201], "create reference task");
      const secretTaskId = asString(asRecord(taskRes.json).id, "secret task id");

      // A person's app with a seeded row.
      const personAppRes = await api("POST", "/api/apps", {
        body: { name: `e2e-appdata-person-${mark}`, definition: notesDefinition() },
      });
      expectStatus(personAppRes, [201], "create person app");
      const personAppId = asString(asRecord(asRecord(personAppRes.json).app).id, "person app id");
      const personRowId = await seedRow(api, personAppId, "person-only", "alpha");

      // Another extension's package with its own app and seeded row.
      const installedB = await installInline(api, {
        manifest: {
          name: b,
          description: "Other package",
          version: "1.0.0",
          runtime: "api",
          assets: {
            hooks: "hooks.ts",
            apps: [{ file: "apps/other.json" }],
          },
        },
        files: {
          "hooks.ts": NO_HOOKS,
          "apps/other.json": appBundle(`${b}-other`),
        },
      });
      const extBId = asString(asRecord(installedB.extension).id, "ext B id");
      expectStatus(await api("POST", `/api/extensions/${extBId}/enable`), [200], "enable B");
      const appBId = asString(
        db.get<{ assetId: string }>(
          sql`SELECT "assetId" FROM extension_assets WHERE "extensionId" = ${extBId} AND kind = 'app'`,
        )?.assetId,
        "app B id",
      );
      const appBRowId = await seedRow(api, appBId, "other-package-only", "alpha");

      // Package A under test: two managed apps (board + detach) and a script action.
      const installedA = await installInline(api, {
        manifest: {
          name: a,
          description: "App data ops probe",
          version: "1.0.0",
          runtime: "api",
          assets: {
            hooks: "hooks.ts",
            scripts: [
              { name: `${a}-write`, file: "scripts/write.ts", description: "Write note row" },
            ],
            apps: [{ file: "apps/board.json" }, { file: "apps/detach.json" }],
          },
        },
        files: {
          "hooks.ts": appDataHooks(mark),
          "scripts/write.ts": WRITE_ACTION_SCRIPT,
          "apps/board.json": appBundle(`${a}-board`, true, `${a}-write`),
          "apps/detach.json": appBundle(`${a}-detach`),
        },
      });
      const extAId = asString(asRecord(installedA.extension).id, "ext A id");
      const extAHash = asString(asRecord(installedA.extension).contentHash, "ext A hash");
      const actor = `extension:${extAId}@1`;
      const ops = asRecord(installedA.runtimeOperations);
      expect(
        JSON.stringify(ops.used) === JSON.stringify(OPENED),
        `install scan used: ${JSON.stringify(ops.used)}`,
      );
      expect(
        JSON.stringify(ops.unsupported) === JSON.stringify(UNGRANTABLE_IN_HOOK),
        `install scan unsupported: ${JSON.stringify(ops.unsupported)}`,
      );
      expectStatus(await api("POST", `/api/extensions/${extAId}/enable`), [200], "enable A");

      const appIdByName = (name: string) =>
        asString(
          db.get<{ assetId: string }>(
            sql`SELECT "assetId" FROM extension_assets WHERE "extensionId" = ${extAId} AND kind = 'app' AND name = ${name}`,
          )?.assetId,
          `app ${name}`,
        );
      const appAId = appIdByName(`${a}-board`);
      const detachAppId = appIdByName(`${a}-detach`);
      const seededAId = await seedRow(api, appAId, "seed-a", "seed");

      // ---------------------------------------------------------------- grant API refuses closed tools
      for (const closed of [
        "app-upsert",
        "app-patch",
        "app-patch-node",
        "app-rollback",
        "app-action-run",
        "app-action-status",
        "app-sync",
        "app-catalog",
        "app-history",
        "app-diff",
      ]) {
        const res = await api("PUT", `/api/extensions/${extAId}/runtime-grants`, {
          apiKey: admin.token,
          body: { version: 1, contentHash: extAHash, operations: [closed] },
        });
        expectStatus(res, [400], `grant API refuses ${closed}`);
      }

      // ---------------------------------------------------------------- 1. no grant -> refused
      const noGrantCalls = [
        `${mark}-list`,
        `${mark}-get/${appAId}`,
        `${mark}-query/${appAId}/seed`,
        `${mark}-rowslist/${appAId}/seed`,
        `${mark}-rowget/${appAId}/${seededAId}`,
        `${mark}-rowcreate/${appAId}/alpha`,
        `${mark}-rowscreate/${appAId}/bulk`,
        `${mark}-rowpatch/${appAId}/${seededAId}/nope`,
        `${mark}-rowdelete/${appAId}/${seededAId}`,
        `${mark}-rowsdelete/${appAId}/seed`,
      ];
      for (const key of noGrantCalls) {
        const report = await probe(mcp, key);
        expect(
          report.success === false &&
            report.status === 403 &&
            String(report.message).includes(`/api/extensions/${extAId}/runtime-grants`),
          `no-grant refusal for ${key}: ${JSON.stringify(report)}`,
        );
      }

      // App action script running as the extension is also refused without app-row-create.
      const ungrantedAction = await api("POST", `/api/apps/${appAId}/actions/writeNote`, {
        body: { input: { text: "denied-action" } },
      });
      expectStatus(ungrantedAction, [200], "ungranted action returns script result");
      const ungrantedActionBody = asRecord(ungrantedAction.json);
      const ungrantedResult = asRecord(ungrantedActionBody.result);
      expect(
        ungrantedResult.success === false &&
          (ungrantedResult.status === 403 || String(ungrantedResult.error).includes("403")),
        `ungranted action script refusal: ${JSON.stringify(ungrantedActionBody)}`,
      );
      expect(
        (await listRowsHttp(api, appAId)).length === 1,
        "ungranted calls wrote no rows to appA",
      );

      // ---------------------------------------------------------------- 2. grant -> own app works
      await grantActiveVersion(api, admin, extAId, OPENED);

      // Subscribe a workflow to app.row.created on appAId to verify the event's origin payload.
      const rowEventWfRes = await api("POST", "/api/workflows", {
        body: {
          name: `e2e-appdata-on-create-${mark}`,
          definition: {
            nodes: [
              {
                id: "seen",
                type: "property-match",
                config: { conditions: [{ field: "trigger.rowId", op: "exists" }] },
              },
            ],
          },
          triggers: [
            {
              type: "event",
              eventName: "app.row.created",
              match: { appId: appAId, model: "notes" },
            },
          ],
        },
      });
      expectStatus(rowEventWfRes, [201], "create app.row.created subscriber workflow");
      const rowEventWfId = asString(asRecord(rowEventWfRes.json).id, "row event workflow id");

      const findEventRunForRow = async (rowId: string): Promise<Record<string, unknown>> => {
        let matched: Record<string, unknown> | undefined;
        const found = await pollUntil(
          async () => {
            const runsRes = await api("GET", `/api/workflows/${rowEventWfId}/runs?limit=20`);
            if (runsRes.status !== 200) return false;
            const runs = asRecords(asRecord(runsRes.json), "runs");
            for (const summary of runs) {
              const runId = asString(summary.id, "workflow run id");
              const detailRes = await api("GET", `/api/workflow-runs/${runId}`);
              if (detailRes.status !== 200) continue;
              const run = asRecord(asRecord(detailRes.json).run);
              const triggerData = asRecord(run.triggerData);
              if (triggerData.rowId === rowId) {
                matched = triggerData;
                return true;
              }
            }
            return false;
          },
          10_000,
          200,
        );
        expect(found && matched !== undefined, `no app.row.created run found for row ${rowId}`);
        return matched!;
      };

      const listed = await probe(mcp, `${mark}-list`);
      expect(
        listed.success === true &&
          JSON.stringify([...(listed.appIds ?? [])].sort()) ===
            JSON.stringify([appAId, detachAppId].sort()),
        `app-list returns only own managed apps: ${JSON.stringify(listed)}`,
      );

      const got = await probe(mcp, `${mark}-get/${appAId}`);
      expect(
        got.success === true && got.appId === appAId && got.sourceFiles === undefined,
        `app-get whole on own app skips sourceFiles: ${JSON.stringify(got)}`,
      );
      const gotOutline = await probe(mcp, `${mark}-getoutline/${appAId}`);
      expect(
        gotOutline.success === true && gotOutline.outline?.name === `${a}-board`,
        `app-get outline: ${JSON.stringify(gotOutline)}`,
      );
      const gotPath = await probe(mcp, `${mark}-getpath/${appAId}`);
      expect(
        gotPath.success === true && typeof gotPath.value === "object" && gotPath.value !== null,
        `app-get path: ${JSON.stringify(gotPath)}`,
      );

      // Create one row referencing secretTaskId and verify actor + read + query expansion.
      const created = await probe(mcp, `${mark}-rowcreate/${appAId}/alpha/${secretTaskId}`);
      expect(
        created.success === true &&
          created.row?.createdBy === actor &&
          created.row?.updatedBy === actor &&
          created.row?.text === "from-hook",
        `app-row-create records extension actor: ${JSON.stringify(created)}`,
      );
      const createdRowId = asString(created.row?.id, "created row id");

      // The app.row.created workflow trigger receives an extension origin, not system.
      const hookEvent = await findEventRunForRow(createdRowId);
      // Compare field by field: PostgreSQL jsonb does not keep the key order.
      const hookOrigin = asRecord(hookEvent.origin);
      expect(
        Object.keys(hookOrigin).length === 4 &&
          hookOrigin.kind === "extension" &&
          hookOrigin.extensionId === extAId &&
          hookOrigin.extensionVersion === 1 &&
          Array.isArray(hookOrigin.chain) &&
          hookOrigin.chain.length === 0,
        `hook app-row-create emits extension origin: ${JSON.stringify(hookEvent.origin)}`,
      );

      const rowGot = await probe(mcp, `${mark}-rowget/${appAId}/${createdRowId}`);
      expect(
        rowGot.success === true &&
          rowGot.row?.id === createdRowId &&
          rowGot.row?.createdBy === actor,
        `app-row-get: ${JSON.stringify(rowGot)}`,
      );

      const rowsListed = await probe(mcp, `${mark}-rowslist/${appAId}/alpha`);
      expect(
        rowsListed.success === true &&
          rowsListed.total === 1 &&
          rowsListed.rows?.[0]?.id === createdRowId,
        `app-rows-list: ${JSON.stringify(rowsListed)}`,
      );

      const queried = await probe(mcp, `${mark}-query/${appAId}/alpha`);
      expect(
        queried.success === true && queried.count === 1 && queried.rows?.length === 1,
        `app-query on own app: ${JSON.stringify(queried)}`,
      );
      const expandedTask = asRecord(asRecord(queried.rows![0]?.$expand).taskRef);
      expect(
        JSON.stringify(Object.keys(expandedTask)) === JSON.stringify(["id"]) &&
          expandedTask.id === secretTaskId,
        `app-query expands swarm:task ref to id only: ${JSON.stringify(queried)}`,
      );

      const patched = await probe(mcp, `${mark}-rowpatch/${appAId}/${createdRowId}/updated-text`);
      expect(
        patched.success === true &&
          patched.row?.text === "updated-text" &&
          patched.row?.createdBy === actor &&
          patched.row?.updatedBy === actor,
        `app-row-patch records updatedBy: ${JSON.stringify(patched)}`,
      );

      // Bulk create + single delete + filtered bulk delete.
      const bulk = await probe(mcp, `${mark}-rowscreate/${appAId}/bulk`);
      expect(
        bulk.success === true &&
          bulk.rows?.length === 2 &&
          bulk.rows.every((r) => r.createdBy === actor && r.updatedBy === actor),
        `app-rows-create records extension actor: ${JSON.stringify(bulk)}`,
      );

      const delOne = await probe(mcp, `${mark}-rowdelete/${appAId}/${createdRowId}`);
      expect(
        delOne.success === true && delOne.ok === true,
        `app-row-delete: ${JSON.stringify(delOne)}`,
      );

      const delMany = await probe(mcp, `${mark}-rowsdelete/${appAId}/bulk`);
      expect(
        delMany.success === true && delMany.deleted === 2,
        `app-rows-delete: ${JSON.stringify(delMany)}`,
      );

      // App action script running as the extension can now write a row with the grant.
      const grantedAction = await api("POST", `/api/apps/${appAId}/actions/writeNote`, {
        body: { input: { text: "allowed-action" } },
      });
      expectStatus(grantedAction, [200], "granted action runs");
      const grantedActionBody = asRecord(grantedAction.json);
      const grantedResult = asRecord(grantedActionBody.result);
      expect(
        grantedResult.success === true &&
          asRecord(grantedResult.row).createdBy === actor &&
          asRecord(grantedResult.row).text === "allowed-action",
        `granted action created row as extension: ${JSON.stringify(grantedActionBody)}`,
      );
      const actionRowId = asString(asRecord(grantedResult.row).id, "action row id");
      const actionEvent = await findEventRunForRow(actionRowId);
      const actionOrigin = asRecord(actionEvent.origin);
      expect(
        actionOrigin.kind === "script" &&
          typeof actionOrigin.runId === "string" &&
          actionOrigin.extensionId === extAId &&
          actionOrigin.extensionVersion === 1 &&
          JSON.stringify(actionOrigin.chain) === JSON.stringify([`action:${appAId}/writeNote`]),
        `app action script row write carries script origin with extension identity: ${JSON.stringify(actionOrigin)}`,
      );

      // ---------------------------------------------------------------- 3. foreign apps refused
      const unknownAppId = crypto.randomUUID();
      for (const [label, targetId, rowId] of [
        ["other package app", appBId, appBRowId],
        ["person app", personAppId, personRowId],
        ["unknown app", unknownAppId, crypto.randomUUID()],
      ] as const) {
        for (const [op, key] of [
          ["app-get", `${mark}-get/${targetId}`],
          ["app-query", `${mark}-query/${targetId}/alpha`],
          ["app-rows-list", `${mark}-rowslist/${targetId}/alpha`],
          ["app-row-get", `${mark}-rowget/${targetId}/${rowId}`],
          ["app-row-create", `${mark}-rowcreate/${targetId}/alpha`],
          ["app-rows-create", `${mark}-rowscreate/${targetId}/bulk`],
          ["app-row-patch", `${mark}-rowpatch/${targetId}/${rowId}/hijack`],
          ["app-row-delete", `${mark}-rowdelete/${targetId}/${rowId}`],
          ["app-rows-delete", `${mark}-rowsdelete/${targetId}/alpha`],
        ] as const) {
          const report = await probe(mcp, key);
          expectOutOfScope(report, targetId, `${op} on ${label}`);
        }
      }
      expect(
        (await listRowsHttp(api, appBId)).length === 1 &&
          (await listRowsHttp(api, appBId))[0]?.text === "other-package-only",
        "other package app rows untouched",
      );
      expect(
        (await listRowsHttp(api, personAppId)).length === 1 &&
          (await listRowsHttp(api, personAppId))[0]?.text === "person-only",
        "person app rows untouched",
      );

      // ---------------------------------------------------------------- 4. detached app refused
      const preDetachCreate = await probe(mcp, `${mark}-rowcreate/${detachAppId}/before`);
      expect(
        preDetachCreate.success === true && preDetachCreate.row?.createdBy === actor,
        `detach app writable before detach: ${JSON.stringify(preDetachCreate)}`,
      );
      const preDetachRowId = asString(preDetachCreate.row?.id, "pre-detach row id");

      expectStatus(
        await api("POST", `/api/assets/app/${detachAppId}/detach`),
        [200],
        "detach second managed app",
      );

      const listedAfterDetach = await probe(mcp, `${mark}-list`);
      expect(
        listedAfterDetach.success === true &&
          JSON.stringify(listedAfterDetach.appIds) === JSON.stringify([appAId]),
        `detached app disappears from app-list: ${JSON.stringify(listedAfterDetach)}`,
      );

      for (const [op, key] of [
        ["app-get", `${mark}-get/${detachAppId}`],
        ["app-query", `${mark}-query/${detachAppId}/before`],
        ["app-rows-list", `${mark}-rowslist/${detachAppId}/before`],
        ["app-row-get", `${mark}-rowget/${detachAppId}/${preDetachRowId}`],
        ["app-row-create", `${mark}-rowcreate/${detachAppId}/after`],
        ["app-rows-create", `${mark}-rowscreate/${detachAppId}/after`],
        ["app-row-patch", `${mark}-rowpatch/${detachAppId}/${preDetachRowId}/hijack`],
        ["app-row-delete", `${mark}-rowdelete/${detachAppId}/${preDetachRowId}`],
        ["app-rows-delete", `${mark}-rowsdelete/${detachAppId}/before`],
      ] as const) {
        const report = await probe(mcp, key);
        expectOutOfScope(report, detachAppId, `${op} on detached app`);
      }
      expect(
        (await listRowsHttp(api, detachAppId)).length === 1 &&
          (await listRowsHttp(api, detachAppId))[0]?.text === "from-hook",
        "detached app row untouched after detach",
      );

      // ---------------------------------------------------------------- 5. closed tools stay refused
      for (const [label, key] of [
        ["app-action-run", `${mark}-actionrun/${appAId}`],
        ["app-sync", `${mark}-sync/${appAId}`],
        ["app-upsert", `${mark}-upsert`],
        ["app-history", `${mark}-history/${appAId}`],
      ] as const) {
        const report = await probe(mcp, key);
        expect(
          report.success === false && report.status === 403,
          `closed tool ${label} stays refused: ${JSON.stringify(report)}`,
        );
      }

      // Direct DB grant rows in extension_permissions must open neither denied nor closed app tools.
      const bridge = (tool: string) =>
        api("POST", "/api/mcp-bridge", { apiKey: forcedToken, body: { tool, args: {} } });
      const control = await bridge(FORCED_CONTROL);
      expect(
        control.status === 200 && asRecord(control.json).success === true,
        `forced control ${FORCED_CONTROL} works: HTTP ${control.status} ${control.text.slice(0, 300)}`,
      );
      for (const tool of FORCED_DENIED) {
        const called = await bridge(tool);
        expect(
          called.status === 403 &&
            String(asRecord(called.json).error).includes(
              `no grant can give an extension "${tool}"`,
            ),
          `forced denied ${tool}: HTTP ${called.status} ${called.text.slice(0, 300)}`,
        );
      }
      for (const tool of FORCED_OUTSIDE) {
        const called = await bridge(tool);
        expect(
          called.status === 403 &&
            String(asRecord(called.json).error).includes(`no runtime grant for "${tool}"`),
          `forced outside ${tool}: HTTP ${called.status} ${called.text.slice(0, 300)}`,
        );
      }

      // ---------------------------------------------------------------- 6. agent calls unchanged
      const agentList = expectToolOk(await callTool(mcp, "app-list", {}), "agent app-list");
      const agentAppIds = (agentList.data.apps as Array<{ id: string }>).map((entry) => entry.id);
      expect(
        agentAppIds.includes(appAId) &&
          agentAppIds.includes(appBId) &&
          agentAppIds.includes(personAppId) &&
          agentAppIds.includes(detachAppId),
        `agent still sees all apps: ${JSON.stringify(agentAppIds)}`,
      );
      const agentCreate = expectToolOk(
        await callTool(mcp, "app-row-create", {
          appId: personAppId,
          model: "notes",
          values: { text: "by-worker", tag: "worker" },
        }),
        "agent app-row-create",
      );
      expect(
        asRecord(agentCreate.data.row).createdBy === `agent:${workerId}`,
        `agent row records agent actor: ${JSON.stringify(agentCreate.data)}`,
      );
    } finally {
      await mcp?.close().catch(() => {});
      await sut.stop();
    }
  },
};
