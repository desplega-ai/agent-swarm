import { loadDbFixture, type ReadOnlyDb, sql, sqlIdent } from "../db";
import { asRecord, asRecords, expect, expectStatus } from "../http";
import type { FixtureSut, Scenario } from "../run";

const RELEASE = "3628c27f28c8041ac11e6c91ab49773d2b7b9c10";
type Row = Record<string, unknown>;
type Meta = {
  release: string;
  engine: string;
  synthetic: boolean;
  extensionId: string;
  profileId: string;
  forkId: string;
  workerId: string;
  poolId: string;
  controllerId: string;
  rows: Record<string, Row[]>;
  seeds: Array<{ kind: string; id: string; name: string }>;
  views: { profile: Row; fork: Row; worker: Row };
};

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

// Added schema fields do not invalidate historical rows. Every original field must survive.
function unchanged(actual: Row | null, expected: Row, label: string) {
  expect(actual, `${label} disappeared`);
  for (const [field, value] of Object.entries(expected))
    expect(stable(actual[field]) === stable(value), `${label} changed ${field}`);
}

function checkOriginalRows(db: ReadOnlyDb, meta: Meta, afterBoot = false) {
  const tables = {
    extensions: "extensions",
    versions: "extension_versions",
    files: "extension_files",
    assets: "extension_assets",
    profiles: "agent_profiles",
    agents: "agents",
    context: "context_versions",
    subscriptions: "agent_skills",
    pools: "runtime_pools",
    controllers: "runtime_controllers",
  };
  for (const [key, table] of Object.entries(tables)) {
    // Both names come from this fixed table map, never from fixture data.
    const rows = db.query<Row>(`SELECT * FROM ${table} ORDER BY id`);
    for (const original of meta.rows[key]!) {
      // Ordinary extension activation updates its timestamp on each boot.
      const expected = { ...original };
      if (afterBoot && key === "extensions") delete expected.updatedAt;
      // Boot refreshes the built-in controller catalog independently of profile adoption.
      if (afterBoot && key === "controllers" && original.placement === "builtin")
        delete expected.updated_at;
      unchanged(
        rows.find((row) => row.id === original.id) ?? null,
        expected,
        `${key} ${original.id}`,
      );
    }
    if (["profiles", "agents", "context", "subscriptions", "pools", "controllers"].includes(key))
      expect(rows.length === meta.rows[key]!.length, `the upgrade added duplicate ${key}`);
    if (["versions", "files", "assets"].includes(key))
      expect(
        rows.filter((row) => row.extensionId === meta.extensionId).length ===
          meta.rows[key]!.length,
        `the upgrade changed optional package ${key}`,
      );
  }
  const seedTables: Record<string, string> = {
    script: "scripts",
    skill: "skills",
    workflow: "workflows",
    schedule: "scheduled_tasks",
  };
  for (const seed of meta.seeds) {
    const table = seedTables[seed.kind];
    expect(table, `unknown historical seed kind ${seed.kind}`);
    const row = db.get<Row>(sql`SELECT id, name FROM ${sqlIdent(table)} WHERE id = ${seed.id}`);
    expect(row?.name === seed.name, `the upgrade lost original ${seed.kind} ${seed.name}`);
  }
}

async function checkOptionalPackage(fixture: FixtureSut, meta: Meta) {
  const { api, db } = fixture;
  checkOriginalRows(db, meta, true);
  for (const [id, original] of [
    [meta.profileId, meta.views.profile],
    [meta.forkId, meta.views.fork],
  ] as const) {
    const response = await api("GET", `/api/agent-profiles/${id}`);
    expectStatus(response, [200], "read the original profile after adoption");
    unchanged(asRecord(response.json), original, `profile API ${id}`);
    expect(
      asRecord(response.json).replaces == null,
      "a profile entered the built-in replacement inventory",
    );
  }
  const response = await api("GET", `/api/agents/${meta.workerId}`);
  expectStatus(response, [200], "read the original worker after adoption");
  const worker = asRecord(response.json);
  unchanged(worker, meta.views.worker, "worker API");
  expect(
    worker.sourceAgentProfileId === meta.forkId &&
      worker.sourceAgentProfileRevision === 2 &&
      worker.runtimePoolId === meta.poolId &&
      worker.status === "offline" &&
      worker.managedBy == null &&
      worker.replaces == null,
    "the upgrade changed worker provenance, binding or ownership",
  );
  const profiles = await api("GET", "/api/agent-profiles");
  expectStatus(profiles, [200], "list profiles after adoption");
  const listed = asRecords(profiles.json, "profiles");
  expect(
    listed.length === 2 &&
      listed.some(
        (row) =>
          row.id === meta.profileId &&
          row.revision === 1 &&
          row.canEdit === false &&
          row.available === true,
      ) &&
      listed.some(
        (row) =>
          row.id === meta.forkId &&
          row.revision === 3 &&
          row.canEdit === true &&
          row.managedBy == null,
      ),
    "the optional package or independent fork changed availability or revision",
  );
  const extension = await api("GET", `/api/extensions/${meta.extensionId}`);
  expectStatus(extension, [200], "read optional extension state after adoption");
  const packageState = asRecord(asRecord(extension.json).extension);
  expect(
    packageState.name === "worker-profiles" &&
      packageState.enabled === true &&
      packageState.activeVersion === 1 &&
      packageState.version === 1 &&
      packageState.source === "legacy",
    "the optional extension changed state or became built-in",
  );
  const builtin = db.query<Row>("SELECT * FROM extensions WHERE source = 'builtin' ORDER BY id");
  expect(builtin.length > 0, "the profile preservation check did not perform built-in adoption");
  expect(
    !builtin.some((row) => row.id === meta.extensionId || row.name === "worker-profiles"),
    "worker-profiles entered the built-in inventory",
  );
  const inventory = db.query<Row>(
    `SELECT a.* FROM extension_assets a JOIN extensions e ON e.id = a."extensionId" WHERE e.source = 'builtin'`,
  );
  expect(
    inventory.every(
      (row) =>
        row.kind !== "agent-profile" &&
        ![meta.profileId, meta.forkId, meta.workerId].includes(String(row.assetId)),
    ),
    "a profile or worker entered built-in ownership or replacement tracking",
  );
  expect(
    inventory.some(
      (row) =>
        row.name === "wait-for-task" &&
        row.state === "managed" &&
        meta.seeds.some(
          (seed) => seed.kind === "script" && seed.id === row.assetId && seed.name === row.name,
        ),
    ),
    "the candidate did not adopt an original seeded asset",
  );
  expect(
    db.get(
      "SELECT 1 FROM seed_state WHERE kind = 'maintenance' AND key = 'builtin-extensions-adopted-v1'",
    ),
    "the candidate did not complete adoption",
  );
  expect(
    !db.get(
      sql`SELECT 1 FROM extension_assets WHERE "assetId" IN (${meta.forkId}, ${meta.workerId})`,
    ) &&
      !db.get("SELECT 1 FROM runtime_instances") &&
      !db.get(sql`SELECT 1 FROM scheduled_tasks WHERE enabled = ${true}`),
    "the upgrade claimed a local identity or enabled execution",
  );
}

export const upgradeBuiltinProfiles: Scenario = {
  name: "upgrade-builtin-profiles",
  order: 174.992,
  async run(ctx) {
    const source = await loadDbFixture("profile-upgrade-db");
    expect(
      ctx.db.engine !== "postgres" || source.postgres,
      "PostgreSQL requires its native 1a profile fixture",
    );
    const fixture = await ctx.startFixtureSut(
      source,
      {
        RUNTIME_POOLS_ENABLED: "true",
        CAPABILITIES: "core,task-pool,scripts,config,profiles,workflows,skills,memory,kv,pages",
        SEED_AUTOMATIONS_ENABLED: "false",
        HEARTBEAT_DISABLE: "true",
        HEARTBEAT_CHECKLIST_DISABLE: "true",
        OAUTH_KEEPALIVE_DISABLE: "true",
        OAUTH_REFRESH_SWEEP_DISABLE: "true",
        CHAT_SDK_ENABLED: "false",
        SLACK_DISABLE: "true",
        GITHUB_DISABLE: "true",
        GITLAB_DISABLE: "true",
        LINEAR_DISABLE: "true",
        JIRA_DISABLE: "true",
        AGENTMAIL_DISABLE: "true",
        KAPSO_DISABLE: "true",
      },
      {
        beforeStart(db, raw) {
          const meta = raw as unknown as Meta;
          expect(
            meta.release === RELEASE && meta.synthetic && meta.engine === db.engine,
            "the fixture is not a native completed 1a baseline",
          );
          checkOriginalRows(db, meta);
          expect(
            !db.get(
              "SELECT 1 FROM seed_state WHERE kind = 'maintenance' AND key = 'builtin-extensions-adopted-v1'",
            ),
            "the fixture already performed adoption",
          );
        },
      },
    );
    try {
      const meta = fixture.meta as unknown as Meta;
      await checkOptionalPackage(fixture, meta);
      await fixture.restart();
      await checkOptionalPackage(fixture, meta);
      ctx.log(
        "native 1a upgrade and second boot preserved package, Coder, local fork, complete worker instructions and all original IDs",
      );
    } finally {
      await fixture.stop();
    }
  },
};
