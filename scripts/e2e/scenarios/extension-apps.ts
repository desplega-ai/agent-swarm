import { sql } from "../db";
import {
  type ApiClient,
  type ApiResponse,
  asRecord,
  asRecords,
  asString,
  expect,
  expectStatus,
  pollUntil,
} from "../http";
import type { FixtureSut, Scenario } from "../run";
import { adminToken, grantActiveVersion, legacyExtensionsFixture } from "./extension-helpers";
import { callTool } from "./platformb-helpers";

/**
 * Swarm Apps as an extension asset (`assets.apps`, a `swarm-app-bundle/v1` file with empty rows).
 * On one fixture API (inline installs on) that also holds a legacy installation:
 *
 * - Principal install: the script and the apps are created, and the app action is bound to the
 *   package script by its name (not to an agent's script with the same name). The action runs the
 *   package script as the extension (HTTP and MCP). A sync of a user's app bound to the package
 *   script, and that app's sync action, are refused with 400 `extension_script_not_runnable` and
 *   run nothing: package code runs only as its extension, from its own apps.
 *   A user's older app renamed to a managed name does not hide the managed app.
 * - Run as the extension: a package app's action, sync route, sync action, `app-action-run` and
 *   `app-sync` run the package script with the extension as the actor and only its grants (a
 *   read without the grant is denied, with it the read works), writing the extension's own state.
 *   A disabled installation refuses them.
 * - The managed lock: every definition write (HTTP PUT, PATCH, rollback, DELETE; MCP app-upsert,
 *   app-patch, app-patch-node, app-rollback) gets `managed_by_extension` and changes nothing. Row
 *   writes still work.
 * - Upgrade: an added column keeps the rows, and a reorder of pages is an update. An activation
 *   of the older version that would drop a column with values, and a version that would drop row
 *   data, fail before they change anything. A version without an app releases the app that holds
 *   rows, a user config or a favorite, and deletes the empty one. A detached app edits freely and
 *   upgrades skip it. Uninstall keeps the apps with user data. A detached package script fails
 *   an upgrade of the app that uses it, and the app stays as it was.
 * - Refused installs: a bundle script that the package does not ship, an action that names a
 *   script the bundle does not list, bundle rows, a name that another app holds, and (principal
 *   mode) a sync source with a connection change nothing.
 * - Legacy install: its `ext:` agent owns the package script, so the bound action runs it, and a
 *   sync source with a connection syncs. After an upgrade moves it to principal mode, the same
 *   action runs it as the extension, and that unchanged sync source fails before any run: an
 *   extension holds no connection. A detached package app cannot run the package script.
 */

type Json = Record<string, unknown>;

/** The bundle script ID that each package app action names. Any UUID: install binds it by name. */
const SCRIPT_REF = "8c1d4a8e-2f4b-4c35-9a51-6f7d2a1b9c00";
const OTHER_REF = "4f0b9c0e-7f61-4a7e-8d3c-2b6e5a1c9d11";

/** Echoes an action's value. A sync pass (it gets \`model\`) pulls one row. */
const ECHO = `export default async function echo(args: { value?: string; model?: string }) {
  if (args.model) return [{ key: "echo-row", fields: {} }];
  return { echoed: args.value ?? null };
}
`;

const markOf = (nonce: string) => nonce.toLowerCase().replace(/[^a-z0-9]/g, "");

function definition(columns: Json, actions: Json = {}): Json {
  return {
    models: { notes: { columns } },
    queries: {},
    actions,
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

function appFile(
  name: string,
  appDefinition: Json,
  scripts: Array<{ id: string; name: string }> = [],
  rows: Json = {},
): string {
  return JSON.stringify({
    format: "swarm-app-bundle/v1",
    app: { id: crypto.randomUUID(), name, definition: appDefinition },
    rows,
    scripts: scripts.map((script) => ({
      ...script,
      description: "Echo",
      intent: "Echo",
      source: "the package ships the source",
    })),
  });
}

/** A package with the echo script and `apps` (file name to bundle text). */
function bundle(name: string, version: string, apps: Record<string, string>) {
  return {
    manifest: {
      name,
      description: "App asset probe",
      version,
      runtime: "api",
      assets: {
        scripts: [{ name: `${name}-echo`, file: "scripts/echo.ts", description: "Echo" }],
        apps: Object.keys(apps).map((file) => ({ file })),
      },
    },
    files: { "scripts/echo.ts": ECHO, ...apps },
  };
}

/**
 * A model fed by a script sync source, a sync action for it, and (`withTasks`) a second model fed
 * by the swarm-tasks connector, which runs no script.
 */
function feedDefinition(scriptId: string, withTasks = false, connection?: string): Json {
  return {
    ...definition({ text: { kind: "string" } }),
    models: {
      notes: { columns: { text: { kind: "string" } } },
      feed: {
        columns: { key: { kind: "string" } },
        sources: {
          pull: {
            connector: "script",
            scriptId,
            joinKey: "key",
            ...(connection ? { connection } : {}),
          },
        },
      },
      ...(withTasks
        ? {
            tasks: {
              columns: { taskKey: { kind: "string" } },
              sources: {
                list: { connector: "swarm-tasks", joinKey: "taskKey", config: { limit: 5 } },
              },
            },
          }
        : {}),
    },
    actions: { refresh: { kind: "sync", model: "feed" } },
  };
}

/** An app whose pages are listed in `order` (the sidebar order). */
function pagesApp(name: string, order: string[]): string {
  const page = (title: string) => ({
    title,
    root: "root",
    elements: { root: { type: "Stack", props: {}, children: [] } },
  });
  return appFile(`${name}-pages`, {
    ...definition({ text: { kind: "string" } }),
    pages: Object.fromEntries(order.map((key) => [key, page(key)])),
  });
}

const notesApp = (name: string, columns: Json) =>
  appFile(
    `${name}-notes`,
    definition(columns, { echo: { kind: "script", scriptId: SCRIPT_REF } }),
    [{ id: SCRIPT_REF, name: `${name}-echo` }],
  );
const plainApp = (name: string, app: string) =>
  appFile(`${name}-${app}`, definition({ text: { kind: "string" } }));

async function install(api: ApiClient, body: Json, label: string, status = 200) {
  const response = await api("POST", "/api/extensions/install", { body });
  expectStatus(response, [status], label);
  return asRecord(response.json);
}

function refs(assets: unknown, key: string): string[] {
  expect(assets && typeof assets === "object", `no asset result: ${JSON.stringify(assets)}`);
  return asRecords(assets, key).map((ref) => `${String(ref.kind)}:${String(ref.name)}`);
}

async function readApp(api: ApiClient, appId: string): Promise<Json> {
  const response = await api("GET", `/api/apps/${appId}`);
  expectStatus(response, [200], `read app ${appId}`);
  return asRecord(asRecord(response.json).app);
}

async function rowsOf(api: ApiClient, appId: string): Promise<Json[]> {
  const response = await api("GET", `/api/apps/${appId}/models/notes/rows`);
  expectStatus(response, [200], `list rows of ${appId}`);
  return asRecords(asRecord(response.json), "rows");
}

async function addRow(api: ApiClient, appId: string, values: Json): Promise<string> {
  const response = await api("POST", `/api/apps/${appId}/models/notes/rows`, { body: { values } });
  expectStatus(response, [201], `add a row to ${appId}`);
  return asString(asRecord(asRecord(response.json).row).id, "row id");
}

function expectNotRunnable(response: ApiResponse, label: string) {
  expectStatus(response, [400], label);
  expect(
    asRecord(response.json).code === "extension_script_not_runnable",
    `${label}: ${response.text.slice(0, 300)}`,
  );
}

function expectManagedRefusal(response: ApiResponse, label: string) {
  expectStatus(response, [409], label);
  expect(
    asRecord(response.json).code === "managed_by_extension" &&
      asRecord(response.json).kind === "app",
    `${label}: ${response.text.slice(0, 300)}`,
  );
}

async function principalPackage(sut: FixtureSut, mark: string, log: (line: string) => void) {
  const { api, db } = sut;
  const name = `e2e-apps-${mark}`;
  const appIdOf = (app: string) =>
    db.get<{ id: string }>(sql`SELECT id FROM apps WHERE name = ${`${name}-${app}`}`)?.id;
  const worker = await api("POST", "/api/agents", {
    body: { name: `e2e-apps-worker-${mark}`, role: "worker" },
  });
  expectStatus(worker, [201], "register a worker agent");
  const workerId = asString(asRecord(worker.json).id, "worker id");
  // An agent's own script with the package script's name: the install must not bind to it.
  expectStatus(
    await api("POST", "/api/scripts/upsert", {
      agentId: workerId,
      body: {
        name: `${name}-echo`,
        scope: "agent",
        description: "Same name, other owner",
        intent: "Same name, other owner",
        source: ECHO,
      },
    }),
    [200],
    "an agent saves a script with the package script name",
  );

  // A user's app, older than every package app. Renamed to a managed name below.
  const older = await api("POST", "/api/apps", {
    body: { name: `${name}-older`, definition: definition({ text: { kind: "string" } }) },
  });
  expectStatus(older, [201], "a user creates an app");
  const olderId = asString(asRecord(asRecord(older.json).app).id, "older app id");

  // ---------------------------------------------------------------- install
  const v1Apps = {
    "apps/notes.json": notesApp(name, { text: { kind: "string" } }),
    "apps/empty.json": plainApp(name, "empty"),
    "apps/board.json": plainApp(name, "board"),
    "apps/memo.json": plainApp(name, "memo"),
    "apps/pages.json": pagesApp(name, ["main", "alpha", "beta"]),
    // User data without rows: a user config, or a favorite. Dropped by version 4, or kept to the
    // uninstall.
    "apps/prefs.json": plainApp(name, "prefs"),
    "apps/starred.json": plainApp(name, "starred"),
    "apps/keepprefs.json": plainApp(name, "keepprefs"),
    "apps/keepstar.json": plainApp(name, "keepstar"),
  };
  const installed = await install(api, bundle(name, "1.0.0", v1Apps), "install version 1");
  const extensionId = asString(asRecord(installed.extension).id, "extension id");
  // Enabled, so each later install of a new version activates it at once.
  expectStatus(await api("POST", `/api/extensions/${extensionId}/enable`), [200], "enable");
  expect(
    JSON.stringify(refs(installed.assets, "created").sort()) ===
      JSON.stringify(
        [
          ...Object.keys(v1Apps).map((file) => `app:${name}-${file.slice(5, -5)}`),
          `script:${name}-echo`,
        ].sort(),
      ),
    `install result: ${JSON.stringify(installed.assets)}`,
  );
  const notesId = asString(appIdOf("notes"), "notes app id");
  const boardId = asString(appIdOf("board"), "board app id");
  const memoId = asString(appIdOf("memo"), "memo app id");
  const emptyId = asString(appIdOf("empty"), "empty app id");
  const pagesId = asString(appIdOf("pages"), "pages app id");
  const userDataIds = Object.fromEntries(
    ["prefs", "starred", "keepprefs", "keepstar"].map((app) => [
      app,
      asString(appIdOf(app), `${app} app id`),
    ]),
  );
  for (const app of ["prefs", "keepprefs"]) {
    expectStatus(
      await api("PUT", `/api/apps/${userDataIds[app]}/user-config`, {
        body: { values: { $theme: "meadow" } },
      }),
      [200],
      `save a user config on ${app}`,
    );
  }
  for (const app of ["starred", "keepstar"]) {
    expectStatus(
      await api("PUT", "/api/favorites", {
        body: { itemType: "app", itemId: userDataIds[app], favorite: true },
      }),
      [200],
      `favorite ${app}`,
    );
  }
  // The older app takes the name of a managed app: names are not unique.
  expectStatus(
    await api("PATCH", `/api/apps/${olderId}`, { body: { name: `${name}-board` } }),
    [200],
    "rename the user's older app to a managed app name",
  );
  const packageScriptId = db.get<{ assetId: string }>(
    sql`SELECT "assetId" FROM extension_assets WHERE "extensionId" = ${extensionId} AND kind = 'script'`,
  )?.assetId;
  const agentScriptId = db.get<{ id: string }>(
    sql`SELECT id FROM scripts WHERE name = ${`${name}-echo`} AND scope = 'agent'`,
  )?.id;
  const notes = await readApp(api, notesId);
  const boundId = asRecord(asRecord(asRecord(notes.definition).actions).echo).scriptId;
  expect(
    typeof packageScriptId === "string" && boundId === packageScriptId && boundId !== agentScriptId,
    `the action is bound to the package script ${packageScriptId}, not ${agentScriptId}: ${String(boundId)}`,
  );
  expect(
    JSON.stringify(notes.managedBy) ===
      JSON.stringify({ extensionId, extensionName: name, state: "managed" }),
    `managedBy on GET /api/apps/{id}: ${JSON.stringify(notes.managedBy)}`,
  );

  // ---------------------------------------------------------------- principal action run
  const runsOf = () =>
    Number(
      db.get<{ n: number | string }>(
        sql`SELECT count(*) AS n FROM script_runs WHERE "scriptName" = ${`${name}-echo`}`,
      )?.n,
    );
  const actor = `extension:${extensionId}@1`;
  const ran = await api("POST", `/api/apps/${notesId}/actions/echo`, {
    body: { input: { value: "principal" } },
  });
  expectStatus(ran, [200], "a principal package script action runs as the extension");
  const ranRun = db.get<{ agentId: string }>(
    sql`SELECT "agentId" FROM script_runs WHERE id = ${asString(asRecord(asRecord(ran.json).run).id, "run id")}`,
  );
  expect(
    asRecord(asRecord(ran.json).result).echoed === "principal" && ranRun?.agentId === actor,
    `principal action run: ${ran.text.slice(0, 300)} ${JSON.stringify(ranRun)}`,
  );
  expect(runsOf() === 1, `the action recorded ${runsOf()} script runs`);
  // A user's app whose sync source names the package script: the sync and its sync action refuse.
  const feed = await api("POST", "/api/apps", {
    body: { name: `${name}-mine-feed`, definition: feedDefinition(packageScriptId!, true) },
  });
  expectStatus(feed, [201], "an operator wires the package script into a sync source");
  const feedId = asString(asRecord(asRecord(feed.json).app).id, "feed app id");
  expectNotRunnable(
    await api("POST", `/api/apps/${feedId}/sync`, { body: { model: "feed" } }),
    "sync route on the package script source",
  );
  expectNotRunnable(
    await api("POST", `/api/apps/${feedId}/actions/refresh`, { body: { input: {} } }),
    "sync action",
  );
  // A whole-app sync still syncs the other source; the package script source fails its pass.
  const whole = await api("POST", `/api/apps/${feedId}/sync`, { body: {} });
  expectStatus(whole, [200], "a whole-app sync runs the other sources");
  const passes = asRecords(asRecord(whole.json), "passes");
  const passOf = (model: string) => passes.find((pass) => pass.model === model);
  expect(
    asRecord(whole.json).ok === false &&
      String(passOf("feed")?.error).startsWith("extension_script_not_runnable: ") &&
      passOf("tasks") !== undefined &&
      passOf("tasks")?.error === undefined,
    `whole-app sync passes: ${JSON.stringify(passes)}`,
  );
  // Export and import copy the apps; the import warns that their package script never runs.
  const imported: string[] = [];
  for (const [label, id, path] of [
    ["notes", notesId, "actions.echo"],
    ["feed", feedId, "models.feed.sources.pull"],
  ] as const) {
    const exported = await api("GET", `/api/apps/${id}/export`);
    expectStatus(exported, [200], `export the ${label} app`);
    const copy = await api("POST", "/api/apps/import", { body: asRecord(exported.json) });
    expectStatus(copy, [201], `import the ${label} app`);
    imported.push(asString(asRecord(asRecord(copy.json).app).id, "imported app id"));
    const warnings = (asRecord(copy.json).warnings as unknown[]).map(String);
    expect(
      warnings.some(
        (warning) =>
          warning.startsWith(`${path}: `) &&
          warning.includes("only in an app that the same extension manages"),
      ),
      `import warnings of the ${label} app: ${JSON.stringify(warnings)}`,
    );
  }
  for (const id of imported) {
    expectStatus(await api("DELETE", `/api/apps/${id}`), [200], "delete an imported copy");
  }

  // ---------------------------------------------------------------- the managed lock
  const boardRow = await addRow(api, boardId, { text: "board row" });
  const notesRow = await addRow(api, notesId, { text: "keep me" });
  expectStatus(
    await api("PATCH", `/api/apps/${boardId}/models/notes/rows/${boardRow}`, {
      body: { values: { text: "board row, edited" } },
    }),
    [200],
    "row writes stay open on a managed app",
  );
  const boardBefore = await readApp(api, boardId);
  const newDefinition = definition({ text: { kind: "string" }, extra: { kind: "string" } });
  expectManagedRefusal(
    await api("PUT", `/api/apps/${boardId}`, { body: { definition: newDefinition } }),
    "PUT",
  );
  const renamed = await api("PATCH", `/api/apps/${boardId}`, { body: { name: "renamed" } });
  expectManagedRefusal(renamed, "PATCH");
  expect(
    JSON.stringify(asRecord(renamed.json).fields) === '["name"]' &&
      !String(asRecord(renamed.json).error).includes("operator settings"),
    `a rename-only refusal names the name only: ${renamed.text.slice(0, 300)}`,
  );
  expectManagedRefusal(
    await api("POST", `/api/apps/${boardId}/rollback`, { body: { version: 1 } }),
    "rollback",
  );
  const deleted = await api("DELETE", `/api/apps/${boardId}`);
  expectManagedRefusal(deleted, "DELETE");
  expect(
    JSON.stringify(asRecord(deleted.json).fields) === "[]",
    `delete refusal fields: ${deleted.text}`,
  );
  const mcp = await sut.connectMcp(workerId);
  try {
    const tools: Array<[string, Json]> = [
      ["app-upsert", { appId: boardId, name: `${name}-board`, definition: newDefinition }],
      ["app-patch", { appId: boardId, definition: { pages: { main: { title: "X" } } } }],
      ["app-patch-node", { appId: boardId, page: "main", nodeId: "root", props: { gap: "md" } }],
      ["app-rollback", { appId: boardId, version: 1 }],
    ];
    for (const [tool, args] of tools) {
      const outcome = await callTool(mcp, tool, args);
      expect(
        outcome.isError && outcome.data.reason === "managed_by_extension",
        `${tool} on a managed app: ${outcome.text.slice(0, 300)}`,
      );
    }
    const viaTool = await callTool(mcp, "app-action-run", { appId: notesId, action: "echo" });
    expect(
      !viaTool.isError && runsOf() === 2,
      `app-action-run of a principal package script: ${viaTool.text.slice(0, 300)}`,
    );
    const syncTool = await callTool(mcp, "app-sync", { appId: feedId, model: "feed" });
    expect(
      syncTool.isError && syncTool.data.code === "extension_script_not_runnable",
      `app-sync of a principal package script source: ${syncTool.text.slice(0, 300)}`,
    );
  } finally {
    await mcp.close();
  }
  expect(
    JSON.stringify(await readApp(api, boardId)) === JSON.stringify(boardBefore),
    "a refused definition write changed the app",
  );

  // ---------------------------------------------------------------- upgrades
  const v2Apps = {
    ...v1Apps,
    "apps/notes.json": notesApp(name, { text: { kind: "string" }, tag: { kind: "string" } }),
    "apps/pages.json": pagesApp(name, ["main", "beta", "alpha"]),
  };
  const v2 = await install(api, bundle(name, "1.1.0", v2Apps), "upgrade with an added column");
  expect(
    JSON.stringify(refs(v2.assets, "updated").sort()) ===
      JSON.stringify([`app:${name}-notes`, `app:${name}-pages`]),
    `only the changed apps are updated: ${JSON.stringify(v2.assets)}`,
  );
  // PostgreSQL stores definitions as jsonb, which keeps no key order for any app: only SQLite
  // shows the package order. Both report the reorder-only version as an update (above).
  if (db.engine !== "postgres") {
    const pageOrder = Object.keys(
      asRecord(asRecord((await readApp(api, pagesId)).definition).pages),
    );
    expect(
      JSON.stringify(pageOrder) === JSON.stringify(["main", "beta", "alpha"]),
      `a reorder-only upgrade stores the new page order: ${JSON.stringify(pageOrder)}`,
    );
  }
  const upgraded = await readApp(api, notesId);
  const columns = asRecord(asRecord(asRecord(asRecord(upgraded.definition).models).notes).columns);
  expect("tag" in columns && "text" in columns, `upgraded columns: ${JSON.stringify(columns)}`);
  const keptRows = await rowsOf(api, notesId);
  expect(
    keptRows.length === 1 && keptRows[0]!.id === notesRow && keptRows[0]!.text === "keep me",
    `the upgrade kept the rows: ${JSON.stringify(keptRows)}`,
  );
  // Version 1 has no tag column: activating it would drop the value, so it is refused.
  expectStatus(
    await api("PATCH", `/api/apps/${notesId}/models/notes/rows/${notesRow}`, {
      body: { values: { tag: "v2 only" } },
    }),
    [200],
    "fill the column that only version 2 has",
  );
  const rollback = await api("POST", `/api/extensions/${extensionId}/activate-version`, {
    body: { version: 1 },
  });
  expectStatus(rollback, [400], "activating version 1 would drop a column with values");
  expect(
    asRecord(rollback.json).error === "extension_validation_failed" &&
      rollback.text.includes("holds values"),
    `activation refusal: ${rollback.text.slice(0, 300)}`,
  );
  const afterRollback = asRecord(
    asRecord((await api("GET", `/api/extensions/${extensionId}`)).json).extension,
  );
  const tagged = await rowsOf(api, notesId);
  expect(
    afterRollback.activeVersion === 2 &&
      afterRollback.enabled === true &&
      tagged.length === 1 &&
      tagged[0]!.tag === "v2 only",
    `the refused activation changed something: ${JSON.stringify({ afterRollback, tagged })}`,
  );

  const lossy = await install(
    api,
    bundle(name, "1.2.0", {
      ...v2Apps,
      "apps/notes.json": notesApp(name, { tag: { kind: "string" } }),
    }),
    "an upgrade that would drop row data",
    400,
  );
  expect(
    lossy.error === "extension_validation_failed" &&
      JSON.stringify(lossy.diagnostics).includes(`app \\"${name}-notes\\"`) &&
      JSON.stringify(lossy.diagnostics).includes("holds values"),
    `lossy upgrade refusal: ${JSON.stringify(lossy)}`,
  );
  const afterLossy = await api("GET", `/api/extensions/${extensionId}`);
  expectStatus(afterLossy, [200], "read the extension");
  expect(
    asRecord(asRecord(afterLossy.json).extension).activeVersion === 2,
    `the failed upgrade changed the active version: ${afterLossy.text.slice(0, 300)}`,
  );
  expect(
    JSON.stringify(await readApp(api, notesId)) === JSON.stringify(upgraded) &&
      (await rowsOf(api, notesId)).length === 1,
    "the failed upgrade changed the app or its rows",
  );

  // Detach: the app becomes the user's, edits freely, and upgrades skip it.
  const detached = await api("POST", `/api/assets/app/${memoId}/detach`);
  expectStatus(detached, [200], "detach the memo app");
  expect(asRecord(detached.json).detached === true, `detach: ${detached.text}`);
  expectStatus(
    await api("PUT", `/api/apps/${memoId}`, { body: { definition: newDefinition } }),
    [200],
    "a detached app edits freely",
  );

  // A version without notes (a row), prefs (a user config), starred (a favorite) and empty.
  const v4Apps = {
    "apps/board.json": v1Apps["apps/board.json"],
    "apps/memo.json": v1Apps["apps/memo.json"],
    "apps/pages.json": v2Apps["apps/pages.json"],
    "apps/keepprefs.json": v1Apps["apps/keepprefs.json"],
    "apps/keepstar.json": v1Apps["apps/keepstar.json"],
  };
  const v4 = await install(api, bundle(name, "1.3.0", v4Apps), "a version that drops four apps");
  expect(
    JSON.stringify(refs(v4.assets, "deleted")) === JSON.stringify([`app:${name}-empty`]) &&
      JSON.stringify(refs(v4.assets, "detached").sort()) ===
        JSON.stringify([`app:${name}-notes`, `app:${name}-prefs`, `app:${name}-starred`]) &&
      refs(v4.assets, "skipped").includes(`app:${name}-memo`),
    `drop result: ${JSON.stringify(v4.assets)}`,
  );
  for (const app of ["prefs", "starred"]) {
    expect(
      (await readApp(api, userDataIds[app]!)).managedBy === undefined,
      `the dropped ${app} app is released, not deleted`,
    );
  }
  expectStatus(await api("GET", `/api/apps/${emptyId}`), [404], "the empty app is deleted");
  const released = await readApp(api, notesId);
  expect(
    released.managedBy === undefined,
    `the released app is the user's: ${JSON.stringify(released.managedBy)}`,
  );
  expect((await rowsOf(api, notesId)).length === 1, "the release kept the rows");
  expectStatus(
    await api("PATCH", `/api/apps/${notesId}`, { body: { name: `${name}-notes-mine` } }),
    [200],
    "a released app edits freely",
  );

  // ---------------------------------------------------------------- uninstall
  expectStatus(await api("POST", `/api/extensions/${extensionId}/disable`), [200], "disable");
  const removed = await api("DELETE", `/api/extensions/${extensionId}`);
  expectStatus(removed, [200], "uninstall");
  const removedAssets = asRecord(removed.json).assets;
  expect(
    refs(removedAssets, "detached").sort().join() ===
      [
        `app:${name}-board`,
        `app:${name}-keepprefs`,
        `app:${name}-keepstar`,
        `app:${name}-memo`,
      ].join() &&
      refs(removedAssets, "deleted").sort().join() ===
        [`app:${name}-pages`, `script:${name}-echo`].join(),
    `uninstall result: ${JSON.stringify(removedAssets)}`,
  );
  for (const app of ["keepprefs", "keepstar"]) {
    expect(
      (await readApp(api, userDataIds[app]!)).managedBy === undefined,
      `the uninstall kept ${app}`,
    );
  }
  expect(
    (await readApp(api, olderId)).name === `${name}-board`,
    "the uninstall touched the user's app with the same name",
  );
  const board = await readApp(api, boardId);
  const boardRows = await rowsOf(api, boardId);
  expect(
    board.managedBy === undefined &&
      boardRows.length === 1 &&
      boardRows[0]!.text === "board row, edited",
    `the uninstall kept the board app and its row: ${JSON.stringify(boardRows)}`,
  );
  log("extension-apps: principal package apps install, lock, migrate, release and uninstall");
  return workerId;
}

async function invalidPackages(sut: FixtureSut, mark: string) {
  const { api, db } = sut;
  const name = `e2e-appsbad-${mark}`;
  const taken = await api("POST", "/api/apps", {
    body: { name: `${name}-taken`, definition: definition({ text: { kind: "string" } }) },
  });
  expectStatus(taken, [201], "a user creates an app with a package app name");
  const takenId = asString(asRecord(asRecord(taken.json).app).id, "taken app id");
  const takenBefore = await readApp(api, takenId);
  const appCount = () =>
    Number(db.get<{ n: number | string }>(sql`SELECT count(*) AS n FROM apps`)?.n);
  const before = appCount();
  const cases: Array<[string, Record<string, string>, string]> = [
    [
      "a bundle script the package does not ship",
      {
        "apps/a.json": appFile(
          `${name}-a`,
          definition(
            { text: { kind: "string" } },
            { echo: { kind: "script", scriptId: SCRIPT_REF } },
          ),
          [{ id: SCRIPT_REF, name: "someone-elses-script" }],
        ),
      },
      "is not a script of assets.scripts",
    ],
    [
      "an action that names a script the bundle does not list",
      {
        "apps/a.json": appFile(
          `${name}-a`,
          definition(
            { text: { kind: "string" } },
            { echo: { kind: "script", scriptId: OTHER_REF } },
          ),
          [{ id: SCRIPT_REF, name: `${name}-echo` }],
        ),
      },
      "is not one of the bundle's scripts",
    ],
    [
      "bundle rows",
      {
        "apps/a.json": appFile(`${name}-a`, definition({ text: { kind: "string" } }), [], {
          notes: [{ id: "r1", text: "user data" }],
        }),
      },
      "ships no rows",
    ],
    [
      "a name without the prefix",
      { "apps/a.json": appFile("other-a", definition({})) },
      "must start with",
    ],
    [
      "a name another app holds",
      { "apps/a.json": plainApp(name, "taken") },
      "already exists and does not belong to this extension",
    ],
    [
      "a sync source with a connection",
      {
        "apps/a.json": appFile(`${name}-a`, feedDefinition(SCRIPT_REF, false, "github"), [
          { id: SCRIPT_REF, name: `${name}-echo` },
        ]),
      },
      "which holds no script connection",
    ],
  ];
  for (const [label, apps, reason] of cases) {
    const refused = await install(api, bundle(name, "1.0.0", apps), label, 400);
    expect(
      JSON.stringify(refused).includes(reason),
      `${label}: ${JSON.stringify(refused).slice(0, 400)}`,
    );
  }
  expect(
    !db.get(sql`SELECT id FROM extensions WHERE name = ${name}`) && appCount() === before,
    "an invalid package was installed or wrote an app",
  );
  expect(
    JSON.stringify(await readApp(api, takenId)) === JSON.stringify(takenBefore),
    "the colliding install changed the user's app",
  );
}

async function legacyPackage(
  sut: FixtureSut,
  legacy: { id: string; name: string; body: Json; feed: string; connection: string },
) {
  const { api } = sut;
  // A connection that every agent reaches, so the legacy `ext:` agent may sync with it.
  const connection = await api("POST", "/api/script-connections", {
    body: {
      kind: "openapi",
      slug: legacy.connection,
      displayName: "E2E apps connection",
      openapiSpecJson: JSON.stringify({
        openapi: "3.0.0",
        info: { title: "E2E apps", version: "1.0.0" },
        servers: [{ url: "https://api.example.com/v1" }],
        paths: {
          "/ping": { get: { operationId: "ping", responses: { "200": { description: "ok" } } } },
        },
      }),
    },
  });
  expectStatus(connection, [200], "create a script connection");
  expect(
    asRecord(asRecord(connection.json).connection).slug === legacy.connection,
    `connection slug: ${connection.text.slice(0, 300)}`,
  );
  const record = await api("GET", `/api/extensions/${legacy.id}`);
  expectStatus(record, [200], "read the legacy installation");
  expect(
    asRecord(asRecord(record.json).extension).identityMode === "legacy",
    `the fixture install is not legacy: ${record.text.slice(0, 300)}`,
  );
  const installed = await install(api, legacy.body, "install the legacy package's assets");
  expect(installed.assets, `legacy install: ${JSON.stringify(installed).slice(0, 600)}`);
  expect(
    refs(installed.assets, "created").includes(`app:${legacy.name}-notes`),
    `legacy install result: ${JSON.stringify(installed.assets)}`,
  );
  const appId = asString(
    sut.db.get<{ id: string }>(sql`SELECT id FROM apps WHERE name = ${`${legacy.name}-notes`}`)?.id,
    "legacy app id",
  );
  const ran = await api("POST", `/api/apps/${appId}/actions/echo`, {
    body: { input: { value: "legacy" } },
  });
  expectStatus(ran, [200], "the legacy app action runs the package script");
  const body = asRecord(ran.json);
  expect(
    body.ok === true && asRecord(body.result).echoed === "legacy",
    `legacy action result: ${ran.text.slice(0, 300)}`,
  );
  const feedId = asString(
    sut.db.get<{ id: string }>(sql`SELECT id FROM apps WHERE name = ${`${legacy.name}-feed`}`)?.id,
    "legacy feed app id",
  );
  const syncFeed = async (label: string) => {
    const synced = await api("POST", `/api/apps/${feedId}/sync`, { body: { model: "feed" } });
    expectStatus(synced, [200], label);
    return asRecord(synced.json);
  };
  const legacySync = await syncFeed("sync the legacy source with a connection");
  expect(legacySync.ok === true, `legacy sync: ${JSON.stringify(legacySync).slice(0, 400)}`);

  // A new version moves the installation to principal mode. The script keeps its `ext:` creator.
  const runs = () =>
    Number(
      sut.db.get<{ n: number | string }>(
        sql`SELECT count(*) AS n FROM script_runs WHERE "scriptName" = ${`${legacy.name}-echo`}`,
      )?.n,
    );
  const before = runs();
  const upgraded = await install(
    api,
    bundle(legacy.name, "1.1.0", {
      "apps/notes.json": notesApp(legacy.name, {
        text: { kind: "string" },
        tag: { kind: "string" },
      }),
      // Unchanged, so the upgrade does not write it again: its connection stays.
      "apps/feed.json": legacy.feed,
    }),
    "upgrade the legacy package to principal mode",
  );
  expect(
    asRecord(upgraded.extension).identityMode === "principal",
    `the upgrade did not move to principal mode: ${JSON.stringify(upgraded.extension)}`,
  );
  const moved = await api("POST", `/api/apps/${appId}/actions/echo`, {
    body: { input: { value: "moved" } },
  });
  expectStatus(moved, [200], "the moved package's action runs as the extension");
  const movedRun = sut.db.get<{ agentId: string }>(
    sql`SELECT "agentId" FROM script_runs WHERE id = ${asString(asRecord(asRecord(moved.json).run).id, "run id")}`,
  );
  const version = asRecord(upgraded.extension).activeVersion;
  expect(
    asRecord(asRecord(moved.json).result).echoed === "moved" &&
      movedRun?.agentId === `extension:${legacy.id}@${String(version)}` &&
      runs() === before + 1,
    `the moved package's action run: ${moved.text.slice(0, 300)} ${JSON.stringify(movedRun)}`,
  );
  // The extension holds no connection: the source fails before its script starts.
  const movedSync = await syncFeed("sync the moved source with a connection");
  const pass = asRecords(movedSync, "passes")[0];
  expect(
    movedSync.ok === false &&
      String(pass?.error).includes(`connection "${legacy.connection}"`) &&
      runs() === before + 1,
    `the moved sync with a connection: ${JSON.stringify(movedSync).slice(0, 400)}`,
  );
}

/** Reads the swarm database with its grant, and writes its own state (no grant needed). */
const PROBE = `import type { ScriptContext } from "swarm-sdk";

export default async function probe(
  args: { value?: string; model?: string; holdMs?: number },
  ctx: ScriptContext,
) {
  // Hold the run slot: mark the start, then wait for the release key, at most holdMs.
  if (args.holdMs) {
    await ctx.swarm.kv_set({ key: \`started-\${args.value}\`, value: true });
    const deadline = Date.now() + args.holdMs;
    while (Date.now() < deadline && !(await ctx.swarm.kv_getOrNull({ key: "release" }))) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return { held: args.value ?? null };
  }
  let read = false;
  try {
    const result = (await ctx.swarm.db_query({ sql: "SELECT 1 AS one" })) as { success?: boolean };
    read = result?.success === true;
  } catch {
    read = false;
  }
  await ctx.swarm.kv_set({ key: "last", value: args.model ?? args.value ?? "none" });
  if (args.model) return [{ key: \`read-\${read}\`, fields: {} }];
  return { read, value: args.value ?? null };
}
`;

/**
 * A package app whose script action, sync action and sync source run the package script as the
 * extension, with its grants only. Another installation's app cannot name the script: no API
 * writes such a definition (bundle references and the managed lock), so a unit test covers it.
 */
async function appScripts(sut: FixtureSut, mark: string, workerId: string) {
  const { api, db } = sut;
  const name = `e2e-appsrun-${mark}`;
  const installed = await install(
    api,
    {
      manifest: {
        name,
        description: "App script runs",
        version: "1.0.0",
        runtime: "api",
        assets: {
          scripts: [{ name: `${name}-probe`, file: "scripts/probe.ts", description: "Probe" }],
          apps: [{ file: "apps/feed.json" }],
        },
      },
      files: {
        "scripts/probe.ts": PROBE,
        "apps/feed.json": appFile(
          `${name}-feed`,
          {
            ...feedDefinition(SCRIPT_REF),
            actions: {
              refresh: { kind: "sync", model: "feed" },
              probe: { kind: "script", scriptId: SCRIPT_REF },
            },
          },
          [{ id: SCRIPT_REF, name: `${name}-probe` }],
        ),
      },
    },
    "install a package whose app runs its script",
  );
  const extensionId = asString(asRecord(installed.extension).id, "extension id");
  expectStatus(await api("POST", `/api/extensions/${extensionId}/enable`), [200], "enable");
  const actor = `extension:${extensionId}@1`;
  const appId = asString(
    db.get<{ id: string }>(sql`SELECT id FROM apps WHERE name = ${`${name}-feed`}`)?.id,
    "app id",
  );
  const actors = () =>
    db.query<{ agentId: string }>(
      sql`SELECT "agentId" FROM script_runs WHERE "scriptName" = ${`${name}-probe`}`,
    );
  const lastState = async () => {
    const last = await api(
      "GET",
      `/api/kv/_/${encodeURIComponent(`extension:${extensionId}`)}/${encodeURIComponent("last")}`,
    );
    expectStatus(last, [200], "read the extension's own state");
    return asRecord(last.json).value;
  };
  const probe = async (value: string) => {
    const ran = await api("POST", `/api/apps/${appId}/actions/probe`, {
      body: { input: { value } },
    });
    expectStatus(ran, [200], `the probe action (${value})`);
    const body = asRecord(ran.json);
    const run = db.get<{ agentId: string; status: string }>(
      sql`SELECT "agentId", status FROM script_runs WHERE id = ${asString(asRecord(body.run).id, "run id")}`,
    );
    expect(
      body.ok === true && run?.agentId === actor && run.status === "completed",
      `the probe action (${value}): ${ran.text.slice(0, 300)} ${JSON.stringify(run)}`,
    );
    expect((await lastState()) === value, `the action did not write the extension's state`);
    return asRecord(body.result);
  };

  // With RBAC on, the operator key is no consent: the install granted nothing.
  expect((await probe("denied")).read === false, "the read ran without its grant");
  const admin = await adminToken(api, `Apps admin ${mark}`);
  try {
    await grantActiveVersion(api, admin, extensionId, ["db-query"]);
  } finally {
    // People cannot be deleted: leave the extra admin without admin rights.
    await api("PUT", `/api/users/${admin.userId}/roles`, { body: { roles: ["viewer"] } });
  }
  expect((await probe("granted")).read === true, "the read failed with its grant");

  // The sync route, the sync action and app-sync run the same script as the extension.
  const synced = await api("POST", `/api/apps/${appId}/sync`, { body: { model: "feed" } });
  expectStatus(synced, [200], "sync the package app");
  expect(asRecord(synced.json).ok === true, `sync passes: ${synced.text.slice(0, 400)}`);
  const feedRows = await api("GET", `/api/apps/${appId}/models/feed/rows`);
  expectStatus(feedRows, [200], "list the synced rows");
  expect(
    JSON.stringify(asRecords(asRecord(feedRows.json), "rows").map((row) => row.key)) ===
      '["read-true"]',
    `synced rows: ${feedRows.text.slice(0, 300)}`,
  );
  expect((await lastState()) === "feed", "the sync did not write the extension's state");
  const refresh = await api("POST", `/api/apps/${appId}/actions/refresh`, { body: { input: {} } });
  expectStatus(refresh, [200], "the sync action");
  expect(asRecord(refresh.json).ok === true, `sync action: ${refresh.text.slice(0, 300)}`);
  const mcp = await sut.connectMcp(workerId);
  try {
    const viaTool = await callTool(mcp, "app-sync", { appId, model: "feed" });
    expect(!viaTool.isError, `app-sync of a package app: ${viaTool.text.slice(0, 300)}`);
    const action = await callTool(mcp, "app-action-run", { appId, action: "probe" });
    expect(!action.isError, `app-action-run of a package app: ${action.text.slice(0, 300)}`);
  } finally {
    await mcp.close();
  }
  const recorded = actors();
  expect(
    recorded.length === 6 && recorded.every((row) => row.agentId === actor),
    `the runs record the extension as their actor: ${JSON.stringify(recorded)}`,
  );

  // App runs hold at most 4 of the 8 run slots and never wait. Four held actions take them.
  const namespace = encodeURIComponent(`extension:${extensionId}`);
  const lead = await api("POST", "/api/agents", {
    body: { name: `e2e-appsrun-lead-${mark}`, role: "lead", isLead: true, status: "online" },
  });
  expectStatus(lead, [201], "register a lead");
  const leadId = asString(asRecord(lead.json).id, "lead id");
  const held = [1, 2, 3, 4].map((n) =>
    api("POST", `/api/apps/${appId}/actions/probe`, {
      body: { input: { value: `held-${n}`, holdMs: 25_000 } },
    }),
  );
  const started = async () => {
    for (const n of [1, 2, 3, 4]) {
      const marker = await api(
        "GET",
        `/api/kv/_/${namespace}/${encodeURIComponent(`started-held-${n}`)}`,
      );
      if (marker.status !== 200) return false;
    }
    return true;
  };
  try {
    expect(await pollUntil(started, 20_000, 200), "the four held actions did not start");
    const heldRows = actors().length;
    // A fifth action is refused at once with 429, and writes no run row.
    const busy = await api("POST", `/api/apps/${appId}/actions/probe`, {
      body: { input: { value: "busy" } },
    });
    expectStatus(busy, [429], "an action while the app slots are taken");
    expect(
      asRecord(busy.json).code === "too_many_runs" && actors().length === heldRows,
      `busy action: ${busy.text.slice(0, 300)} rows ${actors().length}`,
    );
    // A sync pass fails at once with the code, and does not wait for a slot.
    const syncStart = Date.now();
    const busySync = await api("POST", `/api/apps/${appId}/sync`, { body: { model: "feed" } });
    expectStatus(busySync, [200], "a sync while the app slots are taken");
    const busyPass = asRecords(asRecord(busySync.json), "passes")[0];
    expect(
      busyPass?.code === "too_many_runs" &&
        String(busyPass.error).startsWith("too_many_runs: ") &&
        Date.now() - syncStart < 5_000,
      `busy sync: ${busySync.text.slice(0, 400)}`,
    );
    // A timer fire of an app-sync-run schedule skips: no count toward auto-disable.
    const scheduled = await api("POST", "/api/schedules", {
      agentId: workerId,
      body: {
        name: `${name}-busy-sync`,
        intervalMs: 1_000,
        targetType: "script",
        scriptName: "app-sync-run",
        scriptArgs: { appId, model: "feed" },
      },
    });
    expectStatus(scheduled, [201], "create a scheduled sync");
    const scheduleId = asString(asRecord(scheduled.json).id, "schedule id");
    try {
      const fired = () =>
        db.get<{ error: string | null }>(
          sql`SELECT error FROM script_runs WHERE "scheduleId" = ${scheduleId} AND status = 'failed'`,
        );
      expect(await pollUntil(() => fired() !== undefined, 15_000, 200), "the schedule never fired");
      // The scheduler records the outcome after the fire's run row: wait for it.
      const readSchedule = async () => {
        const read = asRecord((await api("GET", `/api/schedules/${scheduleId}`)).json);
        return asRecord(read.schedule ?? read);
      };
      expect(
        await pollUntil(async () => Boolean((await readSchedule()).lastErrorAt), 10_000, 200),
        "the schedule recorded no outcome of its fire",
      );
      const row = await readSchedule();
      const shown = { ...row, scriptArgs: undefined, key: undefined };
      expect(
        String(fired()?.error).includes("too_many_runs") &&
          row.enabled === true &&
          (row.consecutiveErrors ?? 0) === 0 &&
          String(row.lastErrorMessage).includes("too_many_runs"),
        `the busy scheduled sync counted as an error: ${fired()?.error} ${JSON.stringify(shown)}`,
      );
    } finally {
      await api("DELETE", `/api/schedules/${scheduleId}`);
    }
  } finally {
    // Ends the holds. Only the Lead may write the extension's own namespace.
    const released = await api("PUT", `/api/kv/_/${namespace}/release`, {
      agentId: leadId,
      body: { value: true },
    });
    expectStatus(released, [200], "release the held actions");
  }
  const releasedAt = Date.now();
  const done = await Promise.all(held);
  expect(
    done.every((response) => response.status === 200) &&
      actors().length === 10 &&
      Date.now() - releasedAt < 5_000,
    `the held actions: ${done.map((response) => response.status).join(",")} rows ${actors().length}`,
  );

  // A disabled installation runs nothing.
  expectStatus(await api("POST", `/api/extensions/${extensionId}/disable`), [200], "disable");
  const disabled = await api("POST", `/api/apps/${appId}/actions/probe`, { body: { input: {} } });
  expectNotRunnable(disabled, "the action of a disabled installation");
  expect(
    disabled.text.includes("the extension is disabled") && actors().length === 10,
    `disabled refusal: ${disabled.text.slice(0, 300)}`,
  );
  expectStatus(await api("POST", `/api/extensions/${extensionId}/enable`), [200], "enable again");

  // A detached app is the user's: it cannot run the package script.
  expectStatus(await api("POST", `/api/assets/app/${appId}/detach`), [200], "detach the app");
  expectNotRunnable(
    await api("POST", `/api/apps/${appId}/actions/probe`, { body: { input: {} } }),
    "the action of a detached package app",
  );
  expectNotRunnable(
    await api("POST", `/api/apps/${appId}/sync`, { body: { model: "feed" } }),
    "a sync of a detached package app",
  );
  expect(actors().length === 10, `the detached app ran the script: ${JSON.stringify(actors())}`);
  expectStatus(await api("POST", `/api/extensions/${extensionId}/disable`), [200], "disable");
  expectStatus(await api("DELETE", `/api/extensions/${extensionId}`), [200], "uninstall");
}

/** A detached package script fails the upgrade of an app that uses it, and the app stays. */
async function detachedScript(sut: FixtureSut, mark: string) {
  const { api, db } = sut;
  const name = `e2e-appsdet-${mark}`;
  const installed = await install(
    api,
    bundle(name, "1.0.0", { "apps/notes.json": notesApp(name, { text: { kind: "string" } }) }),
    "install the detach probe",
  );
  const extensionId = asString(asRecord(installed.extension).id, "extension id");
  expectStatus(await api("POST", `/api/extensions/${extensionId}/enable`), [200], "enable");
  const scriptId = asString(
    db.get<{ assetId: string }>(
      sql`SELECT "assetId" FROM extension_assets WHERE "extensionId" = ${extensionId} AND kind = 'script'`,
    )?.assetId,
    "package script id",
  );
  const appId = asString(
    db.get<{ id: string }>(sql`SELECT id FROM apps WHERE name = ${`${name}-notes`}`)?.id,
    "app id",
  );
  expectStatus(
    await api("POST", `/api/assets/script/${scriptId}/detach`),
    [200],
    "detach the package script",
  );
  const before = await readApp(api, appId);
  const refused = await install(
    api,
    bundle(name, "1.1.0", {
      "apps/notes.json": notesApp(name, { text: { kind: "string" }, tag: { kind: "string" } }),
    }),
    "an upgrade of an app whose package script is detached",
    400,
  );
  expect(
    JSON.stringify(refused).includes("is detached from the extension"),
    `detached script refusal: ${JSON.stringify(refused).slice(0, 400)}`,
  );
  expect(
    JSON.stringify(await readApp(api, appId)) === JSON.stringify(before),
    "the refused upgrade changed the app",
  );
}

export const extensionApps: Scenario = {
  name: "extension-apps",
  order: 669,
  async run(ctx) {
    const mark = markOf(ctx.nonce);
    const legacyName = `e2e-appslegacy-${mark}`;
    // Lowercase letters and digits: the slug a connection keeps as it is.
    const connection = `appsfeed${mark}`;
    const feed = appFile(`${legacyName}-feed`, feedDefinition(SCRIPT_REF, false, connection), [
      { id: SCRIPT_REF, name: `${legacyName}-echo` },
    ]);
    const legacyBundle = bundle(legacyName, "1.0.0", {
      "apps/notes.json": notesApp(legacyName, { text: { kind: "string" } }),
      "apps/feed.json": feed,
    });
    const legacy = {
      id: `apps-legacy-${mark}`,
      name: legacyName,
      body: legacyBundle,
      feed,
      connection,
    };
    const fixture = await legacyExtensionsFixture(`extension-apps-${mark}`, [
      { id: legacy.id, name: legacyName, ...legacyBundle, enabled: true },
    ]);
    // A 1 s scheduler tick, so a schedule fires while four actions hold the app slots.
    const sut = await ctx.startFixtureSut(fixture, {
      EXTENSION_ALLOW_INLINE_INSTALL: "true",
      SCHEDULER_INTERVAL_MS: "1000",
    });
    try {
      await legacyPackage(sut, legacy);
      await invalidPackages(sut, mark);
      await detachedScript(sut, mark);
      const workerId = await principalPackage(sut, mark, ctx.log);
      await appScripts(sut, mark, workerId);
    } finally {
      await sut.stop();
    }
  },
};
