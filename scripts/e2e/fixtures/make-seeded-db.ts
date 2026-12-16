#!/usr/bin/env bun
// Capture native databases through released HTTP servers and their actual seeders.
// Usage: bun --no-env-file scripts/e2e/fixtures/make-seeded-db.ts <v2.19.4 archive> [sqlite|postgres|both]
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  checkpointSqliteFixture,
  createPostgresDatabase,
  type DbTarget,
  dropPostgresDatabase,
  dumpPostgresFixture,
  type Engine,
  openReadOnlyDb,
  type ReadOnlyDb,
  type SqlQuery,
  seedOfflineDb,
  sql,
  sqlIdent,
} from "../db";
import { asRecord, asString, expect } from "../http";
import { ALL_CAPABILITIES, reservedPort } from "../sut";

const RELEASE = "95416efb85a19423772b095a3410f6c10d58c741";
const BEFORE = "d358f26313";
const AFTER = "2243eefc4d5704ddc6ff93ce35899ada8c950029";
const tables = {
  script: "scripts",
  skill: "skills",
  workflow: "workflows",
  schedule: "scheduled_tasks",
} as const;
type Row = Record<string, unknown>;
type Kind = keyof typeof tables;

// Keep exact case snapshots below. The rest of the catalog needs only identities,
// operator settings and target bindings, without duplicating every script and file.
function originalRows(kind: Kind, rows: Row[]): Row[] {
  const keys = new Set(["id", "name"]);
  if (kind === "workflow" || kind === "schedule") {
    const fields =
      kind === "workflow"
        ? ["enabled", "input", "params", "triggers", "cooldown"]
        : [
            "enabled",
            "cronExpression",
            "intervalMs",
            "timezone",
            "params",
            "targetType",
            "workflowId",
            "scriptId",
            "scriptName",
            "scriptArgs",
            "nextRunAt",
          ];
    for (const field of fields) keys.add(field);
  }
  return rows.map((row) =>
    Object.fromEntries(Object.entries(row).filter(([key]) => keys.has(key))),
  );
}
export type SeededCase = {
  kind: Kind;
  id: string;
  name: string;
  expected: "managed" | "replaced" | "independent";
  preserve: string[];
  row: Row;
  files?: Row[];
};
export type SeededMeta = {
  release: string;
  engine: Engine;
  synthetic: true;
  sourceHashes: Record<string, string>;
  historical: { before: Historical; after: Historical };
  original: Record<Kind, Row[]>;
  seedState: Row[];
  cases: Record<string, SeededCase>;
  worker: string;
  installer: string;
};
type Historical = {
  revision: string;
  script: Row;
  skill: Row;
  files: Row[];
  seedState: Row[];
  sourceHashes: Record<string, string>;
};

const hash = (value: string | Uint8Array) =>
  new Bun.CryptoHasher("sha256").update(value).digest("hex");
async function gitText(object: string): Promise<string> {
  const child = Bun.spawn(["git", "show", object], { stdout: "pipe", stderr: "pipe" });
  const [out, error, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(code === 0, `Cannot read historical object ${object}: ${error.slice(-400)}`);
  return out;
}
async function verifyArchive(checkout: string, revision: string) {
  const hashes: Record<string, string> = {};
  for (const path of [
    "src/http/index.ts",
    "src/be/seed/runner.ts",
    "src/be/seed-scripts/index.ts",
    "src/be/seed-skills/index.ts",
    "src/be/seed-skills/render.ts",
    "src/be/seed-skills/bundled-files.generated.json",
    "src/be/seed/workflows-seeder.ts",
    "src/be/seed/schedules-seeder.ts",
    "src/be/seed-scripts/catalog/wait-for-task.ts",
    "templates/skills/swarm-scripts/content.md",
    "templates/skills/swarm-scripts/config.json",
    "bun.lock",
  ]) {
    const expected = await gitText(`${revision}:${path}`);
    const actual = await Bun.file(join(checkout, path)).text();
    expect(hash(actual) === hash(expected), `Archive differs from ${revision}: ${path}`);
    hashes[path] = hash(actual);
  }
  return hashes;
}
function read(db: ReadOnlyDb, kind: Kind, name: string, privateOwner?: string): Row {
  const scope =
    kind === "script"
      ? sql`scope = 'global'`
      : kind === "skill"
        ? privateOwner
          ? sql`scope = 'agent' AND "ownerAgentId" = ${privateOwner}`
          : sql`scope = 'swarm' AND "ownerAgentId" IS NULL`
        : sql`1 = 1`;
  const rows = db.query<Row>(
    sql`SELECT * FROM ${sqlIdent(tables[kind])} WHERE name = ${name} AND ${scope}`,
  );
  expect(rows.length === 1, `Expected one ${kind}/${name}, found ${rows.length}`);
  return rows[0]!;
}

async function server(checkout: string, engine: Engine, dir: string, allKinds: boolean) {
  await mkdir(dir, { recursive: true });
  const dbPath = join(dir, "swarm.sqlite");
  const url =
    engine === "postgres"
      ? await createPostgresDatabase(`seeded_legacy_${crypto.randomUUID()}`)
      : undefined;
  const target: DbTarget = url ? { engine: "postgres", url } : { engine: "sqlite", path: dbPath };
  const secretsKey = randomBytes(32).toString("base64");
  const apiKey = randomBytes(24).toString("hex");
  const port = await reservedPort();
  await Bun.write(join(dir, "key"), secretsKey);
  const writer = Bun.file(join(dir, "api.log")).writer();
  const child = Bun.spawn(
    [
      "bun",
      "--no-env-file",
      "--no-orphans",
      "run",
      ...(process.platform === "darwin"
        ? [`--preload=${resolve(import.meta.dir, "../../test-sqlite.ts")}`]
        : []),
      "src/http.ts",
    ],
    {
      cwd: checkout,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: dir,
        NODE_ENV: "test",
        PORT: String(port),
        DATABASE_PATH: dbPath,
        ...(url ? { DATABASE_URL: url } : {}),
        API_KEY: apiKey,
        AGENT_SWARM_API_KEY: apiKey,
        SECRETS_ENCRYPTION_KEY_FILE: join(dir, "key"),
        AGENT_FS_LOCAL_DIR: join(dir, "fs"),
        SWARM_WORKSPACE_DIR: join(dir, "workspace"),
        DESPLEGA_TELEMETRY_ENV: "test",
        ANONYMIZED_TELEMETRY: "false",
        MULTI_RUNTIME_ENABLED: "false",
        CAPABILITIES: ALL_CAPABILITIES.filter((kind) => kind !== "scheduling").join(","),
        SEED_AUTOMATIONS_ENABLED: "true",
        SEED_SCRIPTS_ENABLED: "true",
        SEED_SKILLS_ENABLED: "true",
        SEED_WORKFLOWS_ENABLED: String(allKinds),
        SEED_SCHEDULES_ENABLED: String(allKinds),
        SLACK_DISABLE: "true",
        GITHUB_DISABLE: "true",
        GITLAB_DISABLE: "true",
        LINEAR_DISABLE: "true",
        JIRA_DISABLE: "true",
        AGENTMAIL_DISABLE: "true",
        HEARTBEAT_DISABLE: "true",
        HEARTBEAT_CHECKLIST_DISABLE: "true",
        OAUTH_KEEPALIVE_DISABLE: "true",
        OAUTH_REFRESH_SWEEP_DISABLE: "true",
        CHAT_SDK_ENABLED: "false",
        MCP_USER_EVENTS_ENABLED: "false",
        AZURE_DEVOPS_DISABLE: "true",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const drain = async (stream: ReadableStream<Uint8Array>) => {
    for await (const chunk of stream) writer.write(chunk);
  };
  const drains = Promise.all([drain(child.stdout), drain(child.stderr)]).finally(() =>
    writer.end(),
  );
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    let timer: Timer | undefined;
    try {
      if (child.exitCode === null) child.kill("SIGTERM");
      await Promise.race([
        child.exited,
        new Promise((done) => {
          timer = setTimeout(done, 5000);
        }),
      ]);
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
      await drains;
    } finally {
      clearTimeout(timer);
    }
  };
  const cleanup = async () => {
    await stop();
    if (url) await dropPostgresDatabase(url);
  };
  const api = async (
    method: string,
    path: string,
    body?: unknown,
    agentId?: string,
  ): Promise<Row> => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        ...(agentId ? { "X-Agent-ID": agentId } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    expect(response.ok, `Released ${method} ${path}: ${response.status} ${text.slice(0, 1000)}`);
    return text ? asRecord(JSON.parse(text)) : {};
  };
  try {
    let healthy = false;
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline && child.exitCode === null) {
      healthy = await fetch(`http://127.0.0.1:${port}/health`)
        .then((r) => r.ok)
        .catch(() => false);
      if (healthy) break;
      await Bun.sleep(250);
    }
    if (!healthy) {
      writer.flush();
      const log = (await Bun.file(join(dir, "api.log")).text())
        .replaceAll(apiKey, "<key>")
        .replaceAll(secretsKey, "<key>")
        .replaceAll(url ?? "not-a-url", "<database>");
      throw new Error(`Released ${engine} server did not start: ${log.slice(-3500)}`);
    }
    const db = openReadOnlyDb(target);
    expect(db.engine === engine, "Capture reader uses another engine");
    expect(
      db.get(
        engine === "sqlite"
          ? "SELECT sqlite_version() AS version"
          : "SELECT current_database() AS name",
      ),
      "Capture did not use its native database",
    );
    expect(
      !db.get(
        "SELECT 1 FROM seed_state WHERE kind = 'maintenance' AND key IN ('extension-asset-hash-v2', 'builtin-extensions-adopted-v1')",
      ),
      "Candidate marker exists in a released capture",
    );
    expect(
      !db.get("SELECT id FROM extensions LIMIT 1"),
      "A released capture contains an extension",
    );
    return {
      api,
      db,
      stop,
      cleanup,
      target,
      dbPath,
      url,
      secretsKey,
      log: async () => {
        writer.flush();
        return Bun.file(join(dir, "api.log")).text();
      },
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

async function captureHistory(
  release: string,
  engine: Engine,
  dir: string,
  dependencies: string,
): Promise<Historical> {
  const checkout = join(dir, "source");
  await mkdir(checkout, { recursive: true });
  await Bun.$`git archive ${release} | tar -x -C ${checkout}`.quiet();
  await symlink(join(dependencies, "node_modules"), join(checkout, "node_modules"));
  const sourceHashes = await verifyArchive(checkout, release);
  const revision = (await Bun.$`git rev-parse ${release}`.text()).trim();
  const old = await server(checkout, engine, join(dir, "home"), false);
  try {
    const script = read(old.db, "script", "wait-for-task");
    const skill = read(old.db, "skill", "swarm-scripts");
    const files = old.db.query<Row>(
      sql`SELECT * FROM skill_files WHERE "skillId" = ${skill.id} ORDER BY path`,
    );
    const seedState = old.db.query<Row>(
      "SELECT * FROM seed_state WHERE (kind = 'script' AND key = 'wait-for-task') OR (kind = 'skill' AND key = 'swarm-scripts') ORDER BY kind",
    );
    expect(seedState.length === 2, "Historical seed records are missing");
    expect(
      seedState.find((row) => row.kind === "script")?.seededHash ===
        hash(asString(script.source, "Historical script source")),
      "Historical script digest differs from its seeder write",
    );
    expect(
      asString(script.source, "Historical script source") ===
        (await gitText(`${release}:src/be/seed-scripts/catalog/wait-for-task.ts`)),
      "Historical source differs from its immutable object",
    );
    return { revision, script, skill, files, seedState, sourceHashes };
  } finally {
    old.db.close();
    await old.cleanup();
  }
}

async function build(checkout: string, engine: Engine) {
  const dir = await mkdtemp(join(tmpdir(), "1b-4-legacy-capture-"));
  let live: Awaited<ReturnType<typeof server>> | undefined;
  try {
    const sourceHashes = await verifyArchive(checkout, RELEASE);
    const before = await captureHistory(BEFORE, engine, join(dir, "before"), checkout);
    const after = await captureHistory(AFTER, engine, join(dir, "after"), checkout);
    expect(
      before.script.source !== after.script.source &&
        before.script.description !== after.script.description,
      "Historical script pair has no source and metadata change",
    );
    expect(
      before.skill.content !== after.skill.content,
      "Historical skill pair has no content change",
    );
    live = await server(checkout, engine, join(dir, "release"), true);
    const { api, db } = live;
    const original = Object.fromEntries(
      Object.entries(tables).map(([kind, table]) => [
        kind,
        originalRows(kind as Kind, db.query<Row>(`SELECT * FROM ${table} ORDER BY name, id`)),
      ]),
    ) as SeededMeta["original"];
    const installer = asString(
      (
        await api("POST", "/api/agents", {
          name: "legacy-fixture-installer",
          isLead: true,
          role: "lead",
          status: "offline",
        })
      ).id,
      "Installer ID",
    );
    const worker = asString(
      (
        await api("POST", "/api/agents", {
          name: "legacy-fixture-worker",
          role: "worker",
          status: "offline",
        })
      ).id,
      "Worker ID",
    );
    const cases: Record<string, SeededCase> = {};
    const add = (
      label: string,
      kind: Kind,
      name: string,
      expected: SeededCase["expected"],
      preserve: string[] = [],
      row = read(db, kind, name),
    ) => {
      cases[label] = { kind, id: asString(row.id, "Case asset ID"), name, expected, preserve, row };
    };
    const schedule = async (name: string, body: Row) =>
      api("PATCH", `/api/schedules/${read(db, "schedule", name).id}`, body);
    const workflow = async (name: string, body: Row) =>
      api("PUT", `/api/workflows/${read(db, "workflow", name).id}`, body);
    await schedule("weekly-dora-metrics", {
      params: { REPO_URL: "https://example.invalid/operator-repository", BRANCH: "fixture-main" },
      enabled: true,
    });
    add("schedule-placeholder", "schedule", "weekly-dora-metrics", "managed", [
      "params",
      "enabled",
    ]);
    await schedule("daily-status-report", {
      cronExpression: "17 6 * * *",
      timezone: "Europe/Madrid",
      enabled: false,
    });
    add("schedule-cron", "schedule", "daily-status-report", "managed", [
      "cronExpression",
      "timezone",
      "enabled",
    ]);
    await schedule("daily-blocker-digest", {
      taskTemplate: "Operator-authored blocker task. Preserve this exact text.",
    });
    add("schedule-task", "schedule", "daily-blocker-digest", "replaced");
    await schedule("daily-compounding-reflection", {
      params: { fixture: "configured-and-edited" },
      cronExpression: "23 8 * * *",
      enabled: true,
      taskTemplate: "Operator-configured reflection with an edited task.",
    });
    add("schedule-configured-edited", "schedule", "daily-compounding-reflection", "replaced");
    await workflow("ralph-loop", {
      params: { REPO_URL: "https://example.invalid/operator-repository" },
      input: { fixtureInput: "operator input" },
      description: "Operator workflow description",
      triggers: [],
      cooldown: { hours: 7 },
      enabled: true,
    });
    add("workflow-input", "workflow", "ralph-loop", "managed", [
      "params",
      "input",
      "description",
      "triggers",
      "cooldown",
      "enabled",
    ]);
    for (const [label, name, configured] of [
      ["workflow-definition", "linear-drain-loop", false],
      ["workflow-configured-edited", "autopilot", true],
    ] as const) {
      const definition = asRecord(
        JSON.parse(asString(read(db, "workflow", name).definition, "Workflow definition")),
      );
      definition.onNodeFailure = definition.onNodeFailure === "continue" ? "fail" : "continue";
      await workflow(name, {
        definition,
        ...(configured
          ? {
              params: { REPO_URL: "https://example.invalid/edited" },
              input: { fixtureInput: "edited input" },
              enabled: false,
            }
          : {}),
      });
      add(label, "workflow", name, "replaced");
    }
    const customSource =
      'export default async function run() { return { operator: "preserved" }; }\n';
    for (const [label, name, source, description] of [
      ["script-source", "text-diff", customSource, read(db, "script", "text-diff").description],
      [
        "script-metadata",
        "json-query",
        read(db, "script", "json-query").source,
        "Operator script description",
      ],
      ["script-configured-edited", "group-count", customSource, "Configured operator script"],
    ] as const) {
      const old = read(db, "script", name);
      await api(
        "POST",
        "/api/scripts/upsert",
        {
          name,
          scope: "global",
          source,
          description,
          intent: old.intent,
          fsMode: "none",
          ...(label === "script-configured-edited" ? { executor: "quickjs" } : {}),
        },
        installer,
      );
      add(label, "script", name, "replaced");
    }
    await api("PUT", `/api/skills/${read(db, "skill", "taste-minimalist-skill").id}`, {
      description: "Operator skill metadata",
      model: "fixture-model",
    });
    add("skill-metadata", "skill", "taste-minimalist-skill", "replaced");
    await api("PUT", `/api/skills/${read(db, "skill", "agent-browser").id}`, { isEnabled: false });
    add("skill-disabled", "skill", "agent-browser", "managed", ["isEnabled"]);
    const planning = read(db, "skill", "chat-sdk");
    await api("PUT", `/api/skills/${planning.id}`, {
      content: `${planning.content}\nOperator planning instructions.\n`,
      isEnabled: false,
    });
    add("skill-configured-edited", "skill", "chat-sdk", "replaced");
    const bundled = read(db, "skill", "brainstorming");
    const file = db.query<Row>(
      sql`SELECT * FROM skill_files WHERE "skillId" = ${bundled.id} ORDER BY path`,
    )[0];
    expect(file, "The bundled skill has no files");
    const privateSkill = asRecord(
      (
        await api("POST", "/api/skills", {
          content:
            "---\nname: swarm-scripts\ndescription: Private operator skill\n---\n\nPrivate content.\n",
          scope: "agent",
          ownerAgentId: worker,
        })
      ).skill,
    );
    add(
      "skill-private",
      "skill",
      "swarm-scripts",
      "independent",
      [],
      db.get<Row>(sql`SELECT * FROM skills WHERE id = ${privateSkill.id}`)!,
    );
    await api(
      "POST",
      "/api/scripts/upsert",
      {
        name: "wait-for-task",
        scope: "agent",
        source: customSource,
        description: "Private operator script",
      },
      worker,
    );
    const privateScript = db.get<Row>(
      sql`SELECT * FROM scripts WHERE name = 'wait-for-task' AND scope = 'agent' AND "scopeId" = ${worker}`,
    )!;
    add("script-private", "script", "wait-for-task", "independent", [], privateScript);
    await api("POST", "/api/workflows", {
      name: "fixture-manual-workflow",
      definition: {
        nodes: [
          {
            id: "finish",
            type: "property-match",
            config: { mode: "all", conditions: [{ field: "fixture", op: "eq", value: true }] },
          },
        ],
      },
      enabled: false,
      input: { fixture: "manual input" },
    });
    add("workflow-manual", "workflow", "fixture-manual-workflow", "independent");
    await api("POST", "/api/skills", {
      content:
        "---\nname: artifacts\ndescription: Edited retired skill without verifiable history\n---\n\nOperator retained retired instructions.\n",
      scope: "swarm",
      systemDefault: false,
    });
    add("skill-retired", "skill", "artifacts", "independent");
    await live.stop();
    // These are synthetic historical states. Their values come from separate real seeder boots.
    // No digest of an edited live row becomes provenance.
    const edits: SqlQuery[] = [];
    // System-default file writes already have a lock in the released API.
    // Model a pre-existing edit offline, without changing its genuine seed record.
    edits.push(
      sql`UPDATE skill_files SET content = ${`${file.content}\nOperator bundled-file edit.\n`} WHERE id = ${file.id}`,
    );
    for (const kind of ["script", "skill"] as const) {
      const historical = before[kind];
      const id = read(db, kind, String(historical.name)).id;
      const fields =
        kind === "script"
          ? [
              "source",
              "description",
              "intent",
              "signatureJson",
              "argsJsonSchema",
              "fsMode",
              "contentHash",
            ]
          : ["content", "description", "systemDefault", "userInvocable", "isComplex"];
      for (const field of fields) {
        const value =
          engine === "postgres" && ["systemDefault", "userInvocable", "isComplex"].includes(field)
            ? historical[field] === 1
            : historical[field];
        edits.push(
          sql`UPDATE ${sqlIdent(tables[kind])} SET ${sqlIdent(field)} = ${value} WHERE id = ${id}`,
        );
      }
      const state = before.seedState.find((row) => row.kind === kind)!;
      edits.push(
        sql`UPDATE seed_state SET "seededHash" = ${state.seededHash}, "seededAt" = ${state.seededAt} WHERE kind = ${kind} AND key = ${state.key}`,
      );
      if (kind === "skill") {
        edits.push(sql`DELETE FROM skill_files WHERE "skillId" = ${id}`);
        for (const item of before.files)
          edits.push(
            sql`INSERT INTO skill_files (id, "skillId", path, content, "mimeType", "isBinary", size, "createdAt", "lastUpdatedAt") VALUES (${crypto.randomUUID()}, ${id}, ${item.path}, ${item.content}, ${item.mimeType}, ${engine === "postgres" ? item.isBinary === 1 : item.isBinary}, ${item.size}, ${item.createdAt}, ${item.lastUpdatedAt})`,
          );
      }
    }
    edits.push(sql`DELETE FROM seed_state WHERE kind = 'script' AND key = 'fetch-readable'`);
    await seedOfflineDb(live.target, edits);
    add("script-historical", "script", "wait-for-task", "managed");
    add("skill-historical", "skill", "swarm-scripts", "managed");
    add("script-missing-baseline", "script", "fetch-readable", "replaced");
    add("skill-file", "skill", "brainstorming", "replaced");
    for (const item of Object.values(cases)) {
      item.row = db.get<Row>(
        sql`SELECT * FROM ${sqlIdent(tables[item.kind])} WHERE id = ${item.id}`,
      )!;
      if (item.kind === "skill")
        item.files = db.query<Row>(
          sql`SELECT * FROM skill_files WHERE "skillId" = ${item.id} ORDER BY path`,
        );
    }
    expect(
      !db.get(
        "SELECT 1 FROM seed_state WHERE kind = 'maintenance' AND key IN ('extension-asset-hash-v2', 'builtin-extensions-adopted-v1')",
      ),
      "Capture contains a candidate migration marker",
    );
    expect(
      !db.get("SELECT id FROM agent_tasks LIMIT 1") &&
        !db.get("SELECT id FROM workflow_runs LIMIT 1") &&
        !db.get("SELECT id FROM script_runs LIMIT 1"),
      "Capture dispatched background work",
    );
    expect(
      !db.get('SELECT id FROM swarm_config WHERE encrypted OR "isSecret"'),
      "Capture contains a secret configuration row",
    );
    const log = await live.log();
    for (const kind of Object.keys(tables))
      expect(log.includes(`[seed:${kind}] created=`), `Released ${kind} seeder did not run`);
    const meta: SeededMeta & { note: string } = {
      release: RELEASE,
      engine,
      synthetic: true,
      sourceHashes,
      historical: { before, after },
      original,
      seedState: db.query<Row>(
        "SELECT * FROM seed_state WHERE kind IN ('script', 'skill', 'workflow', 'schedule') ORDER BY kind, key",
      ),
      cases,
      worker,
      installer,
      note: "Synthetic local fixture. v2.19.4 seeders wrote the original rows. Released HTTP APIs wrote permitted operator edits. Offline preparation restored the recorded d358f26313 seeder values and hashes for wait-for-task and swarm-scripts, changed one locked system-default bundled file, and removed one seed record. No production data or credentials. The retired skill deliberately has no historical provenance.",
    };
    db.close();
    const out = join(import.meta.dir, "seeded-db");
    if (engine === "sqlite") {
      checkpointSqliteFixture(live.dbPath);
      await Bun.write(
        `${out}.sqlite.gz`,
        Bun.gzipSync(new Uint8Array(await Bun.file(live.dbPath).arrayBuffer()), { level: 9 }),
      );
    } else
      await Bun.write(
        `${out}.postgres.sql.gz`,
        Bun.gzipSync(new Uint8Array(await dumpPostgresFixture(live.url!)), { level: 9 }),
      );
    await Bun.write(
      `${out}${engine === "postgres" ? ".postgres" : ""}.json`,
      `${JSON.stringify(meta, null, 2).replaceAll("\u2014", "\\u2014")}\n`,
    );
    console.log(
      `Captured ${engine}: ${Object.keys(cases).length} cases, native release writes, independent historical pair, both markers absent`,
    );
  } finally {
    live?.db.close();
    await live?.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const checkout = resolve(process.argv[2] ?? "");
  const selected = process.argv[3] ?? "both";
  expect(
    process.argv[2] && ["sqlite", "postgres", "both"].includes(selected),
    "Usage: make-seeded-db.ts <v2.19.4 archive> [sqlite|postgres|both]",
  );
  for (const engine of selected === "both"
    ? (["sqlite", "postgres"] as const)
    : [selected as Engine])
    await build(checkout, engine);
}
