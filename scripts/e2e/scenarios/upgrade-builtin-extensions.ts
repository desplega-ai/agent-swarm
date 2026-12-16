import { loadDbFixture, type ReadOnlyDb, sql, sqlIdent } from "../db";
import { canonical, inventoryEnv } from "../fixtures/builtin-inventory";
import type { SeededCase, SeededMeta } from "../fixtures/make-seeded-db";
import { asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { FixtureSut, Scenario } from "../run";

const MARKER = "builtin-extensions-adopted-v1";
const RELEASE = "95416efb85a19423772b095a3410f6c10d58c741";
const tables = {
  script: "scripts",
  skill: "skills",
  workflow: "workflows",
  schedule: "scheduled_tasks",
} as const;
type Kind = keyof typeof tables;
type Row = Record<string, unknown>;
const kinds = Object.keys(tables) as Kind[];
const env = {
  ...inventoryEnv,
  SLACK_DISABLE: "true",
  GITHUB_DISABLE: "true",
  GITLAB_DISABLE: "true",
  LINEAR_DISABLE: "true",
  JIRA_DISABLE: "true",
  AGENTMAIL_DISABLE: "true",
  CHAT_SDK_ENABLED: "false",
  MCP_USER_EVENTS_ENABLED: "false",
};
const marker = (db: ReadOnlyDb, key = MARKER) =>
  db.get<Row>(sql`SELECT "seededHash" FROM seed_state WHERE kind = 'maintenance' AND key = ${key}`)
    ?.seededHash;
const row = (db: ReadOnlyDb, item: { kind: Kind; id: string }) =>
  db.get<Row>(sql`SELECT * FROM ${sqlIdent(tables[item.kind])} WHERE id = ${item.id}`);
const tracking = (db: ReadOnlyDb, item: { kind: Kind; id: string }) =>
  db.query<Row>(
    sql`SELECT * FROM extension_assets WHERE kind = ${item.kind} AND "assetId" = ${item.id}`,
  );
const contentHash = (value: unknown) =>
  new Bun.CryptoHasher("sha256").update(asString(value, "Script source")).digest("hex");
const on = (value: unknown) => value === true || value === 1;
// The declared external script `claude-code-changelog-check` is not seeded.
const DEFERRED = ["swarm-reports:workflow:claude-code-changelog-watch"];

/** Each deferred count names its assets. The count repeats on each boot. */
function deferredAssets(log: string): string[] {
  const names: string[] = [];
  for (const match of log.matchAll(
    /^\[builtin:([^:\]]+):(\w+)\] created=\d+ updated=\d+ unchanged=\d+ replaced=\d+ retired=\d+ deferred=(\d+) failed=\d+(?: deferredAssets=(\S+))?$/gm,
  )) {
    const listed = match[4]?.split(",") ?? [];
    expect(
      listed.length === Number(match[3]),
      `${match[1]}:${match[2]} did not name its deferred assets`,
    );
    names.push(...listed.map((name) => `${match[1]}:${match[2]}:${name}`));
  }
  return names;
}

function parsed(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}
function equalFields(actual: Row, expected: Row, fields: string[], label: string) {
  for (const field of fields)
    expect(
      canonical(parsed(actual[field])) === canonical(parsed(expected[field])),
      `${label}: ${field} changed`,
    );
}
function stableRow(value: Row): Row {
  return Object.fromEntries(
    Object.entries(value).filter(
      ([key]) => !["_rowid", "lastInvokedAt", "invocationCount", "lastFetchedAt"].includes(key),
    ),
  );
}
function files(db: ReadOnlyDb, id: string): Row[] {
  return db.query<Row>(
    sql`SELECT path, content, "mimeType", "isBinary", size FROM skill_files WHERE "skillId" = ${id} ORDER BY path`,
  );
}
function expectedFiles(item: SeededCase): Row[] {
  return (item.files ?? []).map(({ path, content, mimeType, isBinary, size }) => ({
    path,
    content,
    mimeType,
    isBinary,
    size,
  }));
}
function idle(db: ReadOnlyDb) {
  for (const table of ["agent_tasks", "workflow_runs", "script_runs"])
    expect(!db.get(`SELECT id FROM ${table} LIMIT 1`), `Upgrade dispatched unexpected ${table}`);
}
async function detail(fixture: FixtureSut, item: { kind: Kind; id: string }): Promise<Row> {
  const path = `/api/${item.kind === "schedule" ? "schedules" : `${item.kind}s`}/${item.id}`;
  const response = await fixture.api("GET", path);
  expectStatus(response, [200], `Read upgraded ${item.kind}`);
  const body = asRecord(response.json);
  return item.kind === "script" ? asRecord(body.script) : body;
}
function retainedSeedRecords(db: ReadOnlyDb, meta: SeededMeta) {
  equalFields(
    {
      rows: db.query(
        "SELECT kind, key, \"seededHash\", \"seededAt\" FROM seed_state WHERE kind IN ('script', 'skill', 'workflow', 'schedule') ORDER BY kind, key",
      ),
    },
    {
      rows: meta.seedState.map(({ kind, key, seededHash, seededAt }) => ({
        kind,
        key,
        seededHash,
        seededAt,
      })),
    },
    ["rows"],
    "Rollback seed records",
  );
}
async function assertCases(fixture: FixtureSut, meta: SeededMeta, workflowsSelected: boolean) {
  for (const [label, item] of Object.entries(meta.cases)) {
    const live = row(fixture.db, item);
    expect(live?.id === item.id && live.name === item.name, `${label}: original identity changed`);
    const expected = item.kind === "workflow" && !workflowsSelected ? "independent" : item.expected;
    const owners = tracking(fixture.db, item);
    expect(
      owners.length === (expected === "independent" ? 0 : 1),
      `${label}: incorrect ownership count`,
    );
    if (expected !== "independent")
      expect(
        owners[0]?.state === expected,
        `${label}: expected ${expected}, found ${owners[0]?.state}`,
      );
    const visible = await detail(fixture, item);
    expect(
      Boolean(visible.managedBy) === (expected === "managed"),
      `${label}: incorrect managedBy`,
    );
    expect(Boolean(visible.replaces) === (expected === "replaced"), `${label}: incorrect replaces`);
    if (expected === "managed") {
      expect(
        asRecord(visible.managedBy).extensionId === owners[0]?.extensionId,
        `${label}: API identifies another owner`,
      );
      equalFields(live, item.row, item.preserve, label);
    } else equalFields(live, item.row, Object.keys(stableRow(item.row)), label);
    if (item.kind === "skill" && expected !== "managed")
      expect(
        canonical(files(fixture.db, item.id)) === canonical(expectedFiles(item)),
        `${label}: bundled files changed`,
      );
  }
  const history = meta.cases["script-historical"]!;
  const skill = meta.cases["skill-historical"]!;
  equalFields(
    row(fixture.db, history)!,
    meta.historical.after.script,
    ["source", "description", "intent", "fsMode"],
    "Historical script update",
  );
  equalFields(
    row(fixture.db, skill)!,
    meta.historical.after.skill,
    ["content", "description", "systemDefault", "userInvocable"],
    "Historical skill update",
  );
  expect(
    contentHash(row(fixture.db, history)!.source) ===
      contentHash(meta.historical.after.script.source),
    "Historical source did not receive the independently captured update",
  );
  expect(
    canonical(files(fixture.db, skill.id)) ===
      canonical(
        meta.historical.after.files.map(({ path, content, mimeType, isBinary, size }) => ({
          path,
          content,
          mimeType,
          isBinary,
          size,
        })),
      ),
    "Historical skill files differ from the new seeder capture",
  );
  retainedSeedRecords(fixture.db, meta);
  idle(fixture.db);
}
function assertAllIds(
  fixture: FixtureSut,
  meta: SeededMeta,
  workflowsSelected: boolean,
  afterToggle = false,
) {
  for (const kind of kinds) {
    const expectedIds = [
      ...new Set([
        ...meta.original[kind].map((item) => item.id),
        ...Object.values(meta.cases)
          .filter((item) => item.kind === kind)
          .map((item) => item.id),
      ]),
    ].sort();
    const actualIds = fixture.db
      .query<Row>(`SELECT id FROM ${tables[kind]} ORDER BY id`)
      .map((item) => item.id);
    expect(canonical(actualIds) === canonical(expectedIds), `The exact ${kind} ID set changed`);
    for (const original of meta.original[kind]) {
      const item = { kind, id: asString(original.id, "Original asset ID") };
      const current = row(fixture.db, item);
      expect(
        current?.name === original.name,
        `${kind}/${original.name}: lost its original ID or name`,
      );
      const special = Object.values(meta.cases).find(
        (candidate) => candidate.kind === kind && candidate.id === original.id,
      );
      const expected =
        kind === "workflow" && !workflowsSelected
          ? "independent"
          : (special?.expected ?? "managed");
      const owners = tracking(fixture.db, item);
      expect(
        owners.length === (expected === "independent" ? 0 : 1) &&
          (expected === "independent" || owners[0]?.state === expected),
        `${kind}/${original.name}: unexpected classification`,
      );
    }
    if (kind === "schedule" || kind === "workflow") {
      const expected = meta.original[kind].map(
        (original) =>
          Object.values(meta.cases).find((item) => item.kind === kind && item.id === original.id)
            ?.row ?? original,
      );
      const expectedEnabled = expected
        .filter((item) => on(item.enabled))
        .map((item) => item.id)
        .sort();
      const actualEnabled = fixture.db
        .query<Row>(`SELECT id, enabled FROM ${tables[kind]}`)
        .filter((item) => on(item.enabled))
        .map((item) => item.id)
        .sort();
      expect(
        canonical(actualEnabled) === canonical(expectedEnabled),
        `The exact enabled ${kind} IDs changed`,
      );
      for (const original of expected) {
        const current = row(fixture.db, { kind, id: asString(original.id, "Original asset ID") })!;
        equalFields(
          current,
          original,
          kind === "schedule"
            ? [
                "cronExpression",
                "intervalMs",
                ...(afterToggle ? [] : ["nextRunAt"]),
                "timezone",
                "params",
                "targetType",
                "workflowId",
                "scriptId",
                "scriptName",
                "scriptArgs",
              ]
            : ["input", "params", "triggers", "cooldown"],
          `${kind}/${original.name}`,
        );
      }
    }
  }
  const schedules = fixture.db.query<Row>(
    'SELECT id, name, "workflowId", "targetType", "scriptName" FROM scheduled_tasks',
  );
  expect(
    new Set(schedules.map((item) => item.name)).size === schedules.length,
    "Upgrade duplicated a schedule name",
  );
  const workflowTarget = schedules.find((item) => item.name === "dreaming-daily")!;
  const scriptTarget = schedules.find((item) => item.name === "daily-swarm-update-check")!;
  expect(
    workflowTarget.targetType === "workflow" &&
      workflowTarget.workflowId ===
        meta.original.workflow.find((item) => item.name === "dreaming")?.id,
    "Managed schedule targets another workflow",
  );
  expect(
    scriptTarget.targetType === "script" && scriptTarget.scriptName === "swarm-update-check",
    "Managed schedule targets another script",
  );
}
function snapshot(db: ReadOnlyDb): string {
  return canonical({
    assets: kinds.map((kind) =>
      db.query<Row>(`SELECT * FROM ${tables[kind]} ORDER BY id`).map(stableRow),
    ),
    owners: db.query("SELECT * FROM extension_assets ORDER BY id"),
    parents: db.query(
      'SELECT id, name, enabled, version, "activeVersion", source, "agentId" FROM extensions ORDER BY id',
    ),
    versions: db.query(
      'SELECT "extensionId", version, "contentHash" FROM extension_versions ORDER BY "extensionId", version',
    ),
    files: db.query(
      'SELECT "skillId", path, content, "mimeType", "isBinary", size FROM skill_files ORDER BY "skillId", path',
    ),
  });
}
async function checkLocks(fixture: FixtureSut, meta: SeededMeta) {
  const managed = meta.cases["script-historical"]!;
  const before = canonical(row(fixture.db, managed));
  const response = await fixture.api("POST", "/api/scripts/upsert", {
    agentId: meta.installer,
    body: {
      name: managed.name,
      scope: "global",
      source: 'export default async function run() { return "forbidden"; }',
      description: "Forbidden package change",
    },
  });
  expectStatus(response, [403], "Refuse adopted script edit");
  expect(
    asRecord(response.json).code === "managed_by_extension",
    "Adopted script failed for another permission",
  );
  expect(canonical(row(fixture.db, managed)) === before, "Refused edit changed the adopted script");
  const configured = meta.cases["schedule-cron"]!;
  expectStatus(
    await fixture.api("PATCH", `/api/schedules/${configured.id}`, {
      body: { taskTemplate: "forbidden" },
    }),
    [403],
    "Refuse adopted schedule task edit",
  );
  const flow = meta.cases["workflow-input"]!;
  const definition = asRecord(parsed(flow.row.definition));
  definition.onNodeFailure = definition.onNodeFailure === "continue" ? "fail" : "continue";
  const workflowWrite = await fixture.api("PUT", `/api/workflows/${flow.id}`, {
    body: { definition },
  });
  expectStatus(workflowWrite, [403], "Refuse adopted workflow definition edit");
  expect(
    asRecord(workflowWrite.json).code === "managed_by_extension",
    "Adopted workflow edit failed for another permission",
  );
  const system = meta.cases["skill-configured-edited"]!;
  const copy = meta.cases["script-source"]!;
  const copyRow = row(fixture.db, copy)!;
  expectStatus(
    await fixture.api("POST", "/api/scripts/upsert", {
      agentId: meta.installer,
      body: {
        name: copy.name,
        scope: "global",
        source: copyRow.source,
        description: "Writable independent replacement",
        intent: copyRow.intent,
        fsMode: "none",
      },
    }),
    [200],
    "Edit the operator script replacement",
  );
  expect(
    row(fixture.db, copy)?.description === "Writable independent replacement" &&
      tracking(fixture.db, copy)[0]?.state === "replaced",
    "Operator edit reclaimed managed ownership",
  );
  const skill = meta.cases["skill-metadata"]!;
  expectStatus(
    await fixture.api("PUT", `/api/skills/${skill.id}`, {
      body: { description: "Writable skill replacement" },
    }),
    [200],
    "Edit the operator skill replacement",
  );
  expect(
    row(fixture.db, skill)?.description === "Writable skill replacement",
    "Skill replacement edit disappeared",
  );
  const locked = meta.cases["skill-file"]!;
  const lockedResponse = await fixture.api("PUT", `/api/skills/${locked.id}`, {
    body: { content: `${locked.row.content}\nForbidden system-default edit.\n` },
  });
  expectStatus(lockedResponse, [403], "Preserve the existing system-default skill lock");
  expect(
    row(fixture.db, locked)?.content === locked.row.content,
    "The system-default lock allowed an edit",
  );
  expect(!on(row(fixture.db, system)?.isEnabled), "Replacement lost its disabled setting");
}

export const upgradeBuiltinExtensions: Scenario = {
  name: "upgrade-builtin-extensions",
  order: 174.99,
  async run(ctx) {
    const source = await loadDbFixture("seeded-db");
    expect(
      ctx.db.engine !== "postgres" || source.postgres,
      "Native PostgreSQL seeder fixture is missing",
    );
    const meta = (ctx.db.engine === "postgres"
      ? source.postgres!.meta
      : source.meta) as unknown as SeededMeta;
    expect(
      meta.release === RELEASE && meta.engine === ctx.db.engine && meta.synthetic === true,
      "The native seeder fixture has invalid provenance",
    );
    expect(
      meta.historical.before.revision.startsWith("d358f26313") &&
        meta.historical.after.revision.startsWith("2243eefc4d"),
      "The historical pair uses another revision",
    );
    expect(
      meta.historical.before.script.source !== meta.historical.after.script.source &&
        meta.historical.before.script.description !== meta.historical.after.script.description &&
        meta.historical.before.skill.content !== meta.historical.after.skill.content,
      "Historical control lacks independent source and metadata changes",
    );
    let inspected = false;
    const fixture = await ctx.startFixtureSut(
      source,
      { ...env, SEED_WORKFLOWS_ENABLED: "false" },
      {
        beforeStart(db) {
          inspected = true;
          expect(db.engine === meta.engine, "Candidate did not receive the native fixture first");
          expect(
            !marker(db) && !marker(db, "extension-asset-hash-v2"),
            "Direct upgrade already has a candidate marker",
          );
          expect(
            !db.get("SELECT id FROM extensions LIMIT 1"),
            "Direct upgrade already has an extension parent",
          );
          for (const item of Object.values(meta.cases))
            equalFields(
              row(db, item)!,
              item.row,
              Object.keys(stableRow(item.row)),
              `Before upgrade ${item.name}`,
            );
          retainedSeedRecords(db, meta);
          idle(db);
        },
      },
    );
    try {
      expect(inspected, "Candidate skipped native fixture inspection");
      expect(
        fixture.db.get(
          fixture.db.engine === "sqlite"
            ? "SELECT sqlite_version() AS version"
            : "SELECT current_database() AS name",
        ),
        "The candidate did not open its native database",
      );
      if (fixture.db.engine === "postgres")
        expect(
          (await fixture.log()).includes("[db] Postgres engine selected"),
          "Candidate log identifies another engine",
        );
      ctx.log(
        `Native ${meta.engine} fixture reached partial adoption with both historical controls`,
      );
      expect(!marker(fixture.db), "Partial selection completed the global adoption marker");
      expect(
        (await fixture.log()).includes(`preserved user copy ${meta.cases["script-source"]!.name}`),
        "Missing replacement identifier after adoption",
      );
      await assertCases(fixture, meta, false);
      assertAllIds(fixture, meta, false);
      const parents = asRecords((await fixture.api("GET", "/api/extensions")).json, "extensions");
      expect(
        parents.length === 6 &&
          parents.every((parent) => parent.source === "builtin" && parent.agentId === null),
        "Adoption created incorrect parents or synthetic agents",
      );
      for (const parent of parents) {
        const completed = String(marker(fixture.db, `${MARKER}:${parent.id}`) ?? "").split(",");
        expect(!completed.includes("workflow"), "A filtered workflow kind became complete");
      }
      const partial = snapshot(fixture.db);
      await fixture.restart();
      expect(
        !marker(fixture.db) && snapshot(fixture.db) === partial,
        "Partial restart changed assets or completed skipped work",
      );
      await fixture.restart({ env: { SEED_WORKFLOWS_ENABLED: "true" } });
      expect(marker(fixture.db) === "complete", "Returning workflows did not complete adoption");
      expect(
        canonical(deferredAssets(await fixture.log())) === canonical(DEFERRED),
        "The adoption log did not identify the deferred workflow",
      );
      ctx.log("Returning the workflow kind completed adoption");
      await assertCases(fixture, meta, true);
      assertAllIds(fixture, meta, true);
      const full = snapshot(fixture.db);
      await fixture.restart({ env: { SEED_WORKFLOWS_ENABLED: "true" } });
      expect(
        snapshot(fixture.db) === full && marker(fixture.db) === "complete",
        "Second complete boot repeated writes or changed ownership",
      );
      expect(
        !(await fixture.log()).includes("preserved user copy"),
        "Repeat boot reported a new replacement",
      );
      expect(
        canonical(deferredAssets(await fixture.log())) === canonical(DEFERRED),
        "The repeat boot did not identify the deferred workflow",
      );
      const script = meta.cases["script-historical"]!;
      const owner = asRecord((await detail(fixture, script)).managedBy);
      expectStatus(
        await fixture.api("POST", `/api/extensions/${owner.extensionId}/disable`),
        [409],
        "Refuse required core disable",
      );
      const optional = parents.find((parent) => parent.name === "swarm-reports")!;
      expectStatus(
        await fixture.api("POST", `/api/extensions/${optional.id}/disable`),
        [200],
        "Disable adopted optional extension",
      );
      for (const item of Object.values(meta.cases).filter((item) => item.expected === "replaced"))
        equalFields(
          row(fixture.db, item)!,
          item.row,
          Object.keys(stableRow(item.row)),
          "Disable preserves replacement",
        );
      expectStatus(
        await fixture.api("POST", `/api/extensions/${optional.id}/enable`),
        [200],
        "Enable adopted optional extension",
      );
      assertAllIds(fixture, meta, true, true);
      await checkLocks(fixture, meta);
      const edited = snapshot(fixture.db);
      await fixture.restart({ env: { SEED_WORKFLOWS_ENABLED: "true" } });
      expect(snapshot(fixture.db) === edited, "Restart overwrote an operator replacement edit");
      retainedSeedRecords(fixture.db, meta);
      idle(fixture.db);
      const log = await fixture.log();
      expect(
        !/\[seed:(script|skill|workflow|schedule)\]/.test(log),
        "Built-in boot invoked legacy seeders",
      );
      expect(log.includes("[builtin:"), "Adoption omitted operator diagnostics");
    } finally {
      await fixture.stop();
    }

    // Keep the genuine old digest. Only metadata changes in this independent control.
    const old = meta.cases["script-historical"]!;
    const customDescription = "Operator description on the genuine older script";
    const edited = await ctx.startFixtureSut(source, env, {
      offline: () => [
        sql`UPDATE scripts SET description = ${customDescription} WHERE id = ${old.id}`,
      ],
      beforeStart(db) {
        expect(
          !marker(db) && !marker(db, "extension-asset-hash-v2"),
          "Metadata control already has migration markers",
        );
        expect(
          row(db, old)?.source === meta.historical.before.script.source &&
            row(db, old)?.description === customDescription,
          "Metadata control lacks the original source and independent edit",
        );
      },
    });
    try {
      for (let boot = 0; boot < 2; boot++) {
        const live = await detail(edited, old);
        expect(
          live.managedBy === null &&
            live.replaces &&
            live.source === meta.historical.before.script.source &&
            live.description === customDescription,
          "Historical metadata edit allowed an upstream overwrite",
        );
        expect(
          tracking(edited.db, old).length === 1 &&
            tracking(edited.db, old)[0]?.state === "replaced",
          "Historical metadata edit lost its replacement reservation",
        );
        const skill = meta.cases["skill-historical"]!;
        expect(
          row(edited.db, skill)?.content === meta.historical.after.skill.content,
          "Script metadata edit blocked the independent skill update",
        );
        retainedSeedRecords(edited.db, meta);
        idle(edited.db);
        if (boot === 0) await edited.restart();
      }
    } finally {
      await edited.stop();
    }
  },
};
