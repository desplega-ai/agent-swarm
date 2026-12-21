import { sql } from "../db";
import { type ApiClient, asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { FixtureSut, Scenario } from "../run";
import { legacyExtensionsFixture } from "./extension-helpers";
import { callTool } from "./platformb-helpers";

/**
 * Swarm Apps as an extension asset (`assets.apps`, a `swarm-app-bundle/v1` file with empty rows).
 * On one fixture API (inline installs on) that also holds a legacy installation:
 *
 * - Principal install: the script and four apps are created, and the app action is bound to the
 *   package script by its name (not to an agent's script with the same name). The action run is
 *   refused with a clear 400 and records no script run: package code runs only as its extension.
 * - The managed lock: every definition write (HTTP PUT, PATCH, rollback, DELETE; MCP app-upsert,
 *   app-patch, app-patch-node, app-rollback) gets `managed_by_extension` and changes nothing. Row
 *   writes still work.
 * - Upgrade: an added column keeps the rows. A version that would drop row data fails before it
 *   changes anything. A version without an app releases the app that holds rows and deletes the
 *   empty one. A detached app edits freely and upgrades skip it. Uninstall keeps the rows.
 * - Preflight: a bundle script that the package does not ship, an action that names a script the
 *   bundle does not list, bundle rows and a name that another app holds change nothing.
 * - Legacy install: its `ext:` agent owns the package script, so the bound action runs it.
 */

type Json = Record<string, unknown>;

/** The bundle script ID that each package app action names. Any UUID: install binds it by name. */
const SCRIPT_REF = "8c1d4a8e-2f4b-4c35-9a51-6f7d2a1b9c00";
const OTHER_REF = "4f0b9c0e-7f61-4a7e-8d3c-2b6e5a1c9d11";

const ECHO = `export default async function echo(args: { value?: string }) {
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

function expectManagedRefusal(
  response: { status: number; json: unknown; text: string },
  label: string,
) {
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

  // ---------------------------------------------------------------- install
  const v1Apps = {
    "apps/notes.json": notesApp(name, { text: { kind: "string" } }),
    "apps/empty.json": plainApp(name, "empty"),
    "apps/board.json": plainApp(name, "board"),
    "apps/memo.json": plainApp(name, "memo"),
  };
  const installed = await install(api, bundle(name, "1.0.0", v1Apps), "install version 1");
  const extensionId = asString(asRecord(installed.extension).id, "extension id");
  // Enabled, so each later install of a new version activates it at once.
  expectStatus(await api("POST", `/api/extensions/${extensionId}/enable`), [200], "enable");
  expect(
    JSON.stringify(refs(installed.assets, "created").sort()) ===
      JSON.stringify(
        [
          `app:${name}-board`,
          `app:${name}-empty`,
          `app:${name}-memo`,
          `app:${name}-notes`,
          `script:${name}-echo`,
        ].sort(),
      ),
    `install result: ${JSON.stringify(installed.assets)}`,
  );
  const notesId = asString(appIdOf("notes"), "notes app id");
  const boardId = asString(appIdOf("board"), "board app id");
  const memoId = asString(appIdOf("memo"), "memo app id");
  const emptyId = asString(appIdOf("empty"), "empty app id");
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
  const ran = await api("POST", `/api/apps/${notesId}/actions/echo`, { body: { input: {} } });
  expectStatus(ran, [400], "a principal package script action is refused");
  expect(
    asRecord(ran.json).code === "extension_script_not_runnable" &&
      String(asRecord(ran.json).error).includes(
        "an app action cannot run a package script of a principal-mode extension yet",
      ),
    `principal action refusal: ${ran.text}`,
  );
  expect(runsOf() === 0, "the refused action recorded a script run");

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
  expectManagedRefusal(
    await api("PATCH", `/api/apps/${boardId}`, { body: { name: "renamed" } }),
    "PATCH",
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
      viaTool.isError && viaTool.text.includes("principal-mode extension yet"),
      `app-action-run of a principal package script: ${viaTool.text.slice(0, 300)}`,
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
  };
  const v2 = await install(api, bundle(name, "1.1.0", v2Apps), "upgrade with an added column");
  expect(
    JSON.stringify(refs(v2.assets, "updated")) === JSON.stringify([`app:${name}-notes`]),
    `only the changed app is updated: ${JSON.stringify(v2.assets)}`,
  );
  const upgraded = await readApp(api, notesId);
  const columns = asRecord(asRecord(asRecord(asRecord(upgraded.definition).models).notes).columns);
  expect("tag" in columns && "text" in columns, `upgraded columns: ${JSON.stringify(columns)}`);
  const keptRows = await rowsOf(api, notesId);
  expect(
    keptRows.length === 1 && keptRows[0]!.id === notesRow && keptRows[0]!.text === "keep me",
    `the upgrade kept the rows: ${JSON.stringify(keptRows)}`,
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

  // A version without notes (holds a row) and empty (no row).
  const v4Apps = {
    "apps/board.json": v1Apps["apps/board.json"],
    "apps/memo.json": v1Apps["apps/memo.json"],
  };
  const v4 = await install(api, bundle(name, "1.3.0", v4Apps), "a version that drops two apps");
  expect(
    JSON.stringify(refs(v4.assets, "deleted")) === JSON.stringify([`app:${name}-empty`]) &&
      JSON.stringify(refs(v4.assets, "detached")) === JSON.stringify([`app:${name}-notes`]) &&
      refs(v4.assets, "skipped").includes(`app:${name}-memo`),
    `drop result: ${JSON.stringify(v4.assets)}`,
  );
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
      [`app:${name}-board`, `app:${name}-memo`].sort().join() &&
      refs(removedAssets, "deleted").join() === `script:${name}-echo`,
    `uninstall result: ${JSON.stringify(removedAssets)}`,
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

async function legacyPackage(sut: FixtureSut, legacy: { id: string; name: string; body: Json }) {
  const { api } = sut;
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
}

export const extensionApps: Scenario = {
  name: "extension-apps",
  order: 669,
  async run(ctx) {
    const mark = markOf(ctx.nonce);
    const legacyName = `e2e-appslegacy-${mark}`;
    const legacyBundle = bundle(legacyName, "1.0.0", {
      "apps/notes.json": notesApp(legacyName, { text: { kind: "string" } }),
    });
    const legacy = { id: `apps-legacy-${mark}`, name: legacyName, body: legacyBundle };
    const fixture = await legacyExtensionsFixture(`extension-apps-${mark}`, [
      { id: legacy.id, name: legacyName, ...legacyBundle, enabled: true },
    ]);
    const sut = await ctx.startFixtureSut(fixture, { EXTENSION_ALLOW_INLINE_INSTALL: "true" });
    try {
      await legacyPackage(sut, legacy);
      await invalidPackages(sut, mark);
      await principalPackage(sut, mark, ctx.log);
    } finally {
      await sut.stop();
    }
  },
};
