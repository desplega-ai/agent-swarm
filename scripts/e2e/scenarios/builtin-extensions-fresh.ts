import { realpathSync } from "node:fs";
import { type ReadOnlyDb, sql } from "../db";
import {
  type BuiltinInventory,
  canonical,
  captureBuiltinInventory,
  compareInventory,
  digest,
  inventoryEnv,
  inventoryKinds,
  loadBuiltinReference,
  registerInventoryAgent,
} from "../fixtures/builtin-inventory";
import { asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { FixtureSut, Scenario, ScenarioContext } from "../run";

const kinds = {
  script: { flag: "SEED_SCRIPTS_ENABLED", table: "scripts" },
  skill: { flag: "SEED_SKILLS_ENABLED", table: "skills" },
  workflow: { flag: "SEED_WORKFLOWS_ENABLED", table: "workflows" },
  schedule: { flag: "SEED_SCHEDULES_ENABLED", table: "scheduled_tasks" },
} as const;
const allOff = Object.fromEntries(Object.values(kinds).map(({ flag }) => [flag, "false"]));
const groupNames = [
  "swarm-core",
  "swarm-dev-workflow",
  "swarm-dreaming",
  "swarm-reports",
  "swarm-github",
  "swarm-integrations",
];

function count(db: ReadOnlyDb, table: string): number {
  return Number(db.get<{ n: number }>(`SELECT count(*) AS n FROM ${table}`)?.n);
}

async function emptyFixture(
  ctx: ScenarioContext,
  env: Record<string, string> = {},
): Promise<FixtureSut> {
  let inspected = false;
  const fixture = await ctx.startFixtureSut(
    "empty",
    { ...inventoryEnv, ...env },
    {
      beforeStart(db) {
        inspected = true;
        expect(db.engine === ctx.db.engine, "The empty fixture uses another database engine");
        const existing =
          db.engine === "sqlite"
            ? db.query(
                "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
              )
            : db.query(
                "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
              );
        expect(
          existing.length === 0,
          "The fresh installer received an existing schema or base fixture",
        );
      },
    },
  );
  expect(inspected, "The fixture did not inspect its empty target before boot");
  if (fixture.db.engine === "sqlite") {
    const main = fixture.db
      .query<{ name: string; file: string }>("PRAGMA database_list")
      .find((row) => row.name === "main");
    expect(
      main && /\/(?:private\/)?tmp\/e2e-[^/]+\.sqlite$/.test(main.file),
      "The SUT did not use an isolated SQLite file",
    );
    const loggedPath = /Database initialized at (.+)/.exec(await fixture.log())?.[1];
    expect(
      loggedPath && realpathSync(loggedPath) === realpathSync(main.file),
      "The log names another SQLite target",
    );
    expect(fixture.db.get("SELECT sqlite_version() AS version"), "The fixture is not SQLite");
  } else {
    const name = fixture.db.get<{ name: string }>("SELECT current_database() AS name")?.name;
    const main = ctx.db.get<{ name: string }>("SELECT current_database() AS name")?.name;
    expect(
      name && name !== main && /^e2e_/.test(name),
      "The fixture did not use an independent native PostgreSQL database",
    );
    expect(
      (await fixture.log()).includes("[db] Postgres engine selected"),
      "The SUT log does not confirm PostgreSQL",
    );
  }
  return fixture;
}

function noSyntheticAgents(fixture: FixtureSut, expectedAgents = 0): void {
  expect(
    count(fixture.db, "agents") === expectedAgents,
    "Boot created an unexpected or hidden agent",
  );
  expect(
    !fixture.db.get("SELECT id FROM agents WHERE role = 'extension' OR name LIKE 'ext:%' LIMIT 1"),
    "Boot created a synthetic extension agent",
  );
  expect(
    !fixture.db.get('SELECT id FROM extensions WHERE "agentId" IS NOT NULL LIMIT 1'),
    "A built-in installation acquired an agent identity",
  );
  expect(count(fixture.db, "agent_profiles") === 0, "Boot installed an agent profile");
}

async function parents(fixture: FixtureSut): Promise<Record<string, unknown>[]> {
  const response = await fixture.api("GET", "/api/extensions");
  expectStatus(response, [200], "Read built-in installations");
  const rows = asRecords(response.json, "extensions");
  expect(
    canonical(rows.map((row) => row.name).sort()) === canonical([...groupNames].sort()),
    `The built-in installation set differs: ${rows.map((row) => row.name).join(", ")}`,
  );
  for (const row of rows) {
    expect(
      row.source === "builtin" && row.agentId === null,
      `${row.name} has an untrusted source or synthetic identity`,
    );
    expect(
      row.required === (row.name === "swarm-core"),
      `${row.name} has the wrong required state`,
    );
    expect(
      row.version === row.activeVersion && row.activeVersion === 1,
      `${row.name} did not activate its first snapshot`,
    );
  }
  return rows;
}

async function bootLog(fixture: FixtureSut, repeat = false): Promise<void> {
  const log = await fixture.log();
  expect(
    (log.match(/\[seed:agent-fs-provision\]/g) ?? []).length === 1,
    "Storage provisioning did not run exactly once",
  );
  expect(
    !/\[seed:(script|skill|workflow|schedule)\]/.test(log),
    "Legacy content seeders ran with the built-in installer",
  );
  const lines = [
    ...log.matchAll(
      /\[builtin:([^:\]]+):(script|skill|workflow|schedule)\] created=(\d+) updated=(\d+) unchanged=(\d+) replaced=(\d+) retired=(\d+) deferred=(\d+) failed=(\d+)/g,
    ),
  ];
  expect(
    lines.length === groupNames.length * inventoryKinds.length,
    "The boot log omitted per-kind installation counts",
  );
  expect(
    new Set(lines.map((line) => `${line[1]}:${line[2]}`)).size === lines.length,
    "The boot log repeated an installation result",
  );
  for (const line of lines) {
    expect(groupNames.includes(line[1]!), "The boot log contains an unknown built-in group");
    expect(line[9] === "0", `${line[1]} failed during a healthy boot`);
    if (repeat)
      expect(
        line[3] === "0" && line[4] === "0",
        `${line[1]} created or updated assets on repeat boot`,
      );
  }
  const listen = log.indexOf("MCP HTTP server running");
  expect(listen >= 0, "The boot log has no listen boundary");
  expect(
    !/boot-reembed|embedding-space|embedScript/.test(log.slice(0, listen)),
    "Embedding started before the API listened",
  );
  if (repeat)
    expect(
      !/typecheck.*(?:start|check)|checking.*script/i.test(log),
      "The repeat boot typechecked scripts",
    );
}

/** Retain live IDs, timestamps, timers, snapshots, history and completion markers. */
function durableSnapshot(fixture: FixtureSut, includePolicyState = true): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const table of [
    "scripts",
    "script_versions",
    "skills",
    "skill_files",
    "workflows",
    "scheduled_tasks",
    "extensions",
    "extension_assets",
    "extension_files",
    "extension_versions",
  ]) {
    const rows = fixture.db
      .query<Record<string, unknown>>(`SELECT * FROM ${table} ORDER BY id`)
      .map(({ _rowid: _row, ...row }) => {
        if (!includePolicyState && table === "extensions") delete row.updatedAt;
        return row;
      });
    result[table] = digest(canonical(rows));
  }
  if (includePolicyState)
    result.markers = fixture.db.query(
      "SELECT * FROM seed_state WHERE key LIKE 'builtin-install%' OR key LIKE 'builtin-extensions-adopted%' ORDER BY kind, key",
    );
  return result;
}

function stable(actual: unknown, expected: unknown, label: string): void {
  const changed =
    actual && expected && typeof actual === "object" && typeof expected === "object"
      ? Object.keys(expected).filter(
          (key) =>
            canonical((actual as Record<string, unknown>)[key]) !==
            canonical((expected as Record<string, unknown>)[key]),
        )
      : [];
  expect(
    canonical(actual) === canonical(expected),
    `${label}: IDs, versions, timestamps, timers, files, or completion markers changed (${changed.join(", ")})`,
  );
}

function verifyGates(inventory: BuiltinInventory, operatorEnabled: boolean): void {
  const workflow = (name: string) => inventory.workflow.find((row) => row.name === name);
  const schedule = (name: string) => inventory.schedule.find((row) => row.name === name);
  expect(
    workflow("dreaming")?.enabled === operatorEnabled,
    "The operator gate did not control a zero-config workflow",
  );
  expect(
    schedule("dreaming-daily")?.enabled === operatorEnabled,
    "The operator gate did not control a zero-config schedule",
  );
  expect(
    workflow("autopilot")?.enabled === false,
    "A workflow requiring parameters and GitHub was enabled",
  );
  expect(
    schedule("weekly-dora-metrics")?.enabled === false,
    "A schedule requiring a parameter was enabled",
  );
  expect(
    schedule("gtm-weekly-review")?.enabled === false,
    "A schedule requiring integrations was enabled",
  );
  expect(
    schedule("daily-hn-briefing")?.enabled === false,
    "A schedule without explicit auto-enable consent was enabled",
  );
  expect(
    schedule("daily-compounding-reflection")?.enabled === false,
    "The template's disabled recommendation was ignored",
  );
  for (const name of ["claude-code-changelog-watch", "pr-review-status-sweep"])
    expect(
      workflow(name)?.enabled === false,
      `${name} acquired execution rights without its external prerequisite`,
    );
}

/** A disabled workflow is not a missing target. Boot keeps the operator's timer unchanged. */
async function disabledWorkflowTarget(fixture: FixtureSut): Promise<void> {
  const id = (query: string) => asString(fixture.db.get<{ id: string }>(query)?.id, query);
  const workflow = `/api/workflows/${id("SELECT id FROM workflows WHERE name = 'dreaming'")}`;
  const timer = `/api/schedules/${id("SELECT id FROM scheduled_tasks WHERE name = 'dreaming-daily'")}`;
  const read = async () => asRecord((await fixture.api("GET", timer)).json);
  const armed = await read();
  expect(armed.enabled === true && armed.nextRunAt, "The zero-config timer is not armed");
  const toggle = async (enabled: boolean) =>
    expectStatus(
      await fixture.api("PUT", workflow, { body: { enabled } }),
      [200],
      `Set the timer's workflow enabled=${enabled}`,
    );
  await toggle(false);
  const before = durableSnapshot(fixture);
  await fixture.restart();
  stable(durableSnapshot(fixture), before, "Restart with an operator-disabled workflow target");
  await toggle(true);
  const resumed = await read();
  expect(
    resumed.enabled === true && resumed.nextRunAt === armed.nextRunAt,
    `Enabling the workflow did not resume its timer without a restart: ${JSON.stringify(resumed)}`,
  );
}

async function optionalDisable(fixture: FixtureSut): Promise<void> {
  const parent = (await parents(fixture)).find((row) => row.name === "swarm-dreaming")!;
  const id = asString(parent.id, "Dreaming installation ID");
  const schedule = fixture.db.get<{ id: string }>(
    "SELECT id FROM scheduled_tasks WHERE name = 'dreaming-daily'",
  )!;
  expectStatus(
    await fixture.api("PATCH", `/api/schedules/${schedule.id}`, { body: { enabled: false } }),
    [200],
    "Preserve an operator-disabled schedule",
  );
  expectStatus(
    await fixture.api("POST", `/api/extensions/${id}/disable`),
    [200],
    "Disable the optional dreaming package",
  );
  const before = durableSnapshot(fixture);
  await fixture.restart();
  stable(durableSnapshot(fixture), before, "Disabled optional package restart");
  const disabled = (await parents(fixture)).find((row) => row.id === id)!;
  expect(disabled.enabled === false, "Restart re-enabled an optional package");
  expectStatus(
    await fixture.api("POST", `/api/extensions/${id}/enable`),
    [200],
    "Re-enable the optional package",
  );
  expect(
    Number(
      fixture.db.get<{ enabled: number }>(
        sql`SELECT enabled FROM scheduled_tasks WHERE id = ${schedule.id}`,
      )?.enabled,
    ) === 0,
    "Re-enable discarded the operator's disabled schedule setting",
  );
  noSyntheticAgents(fixture, 1);
}

async function flagMatrix(ctx: ScenarioContext, reference: BuiltinInventory): Promise<void> {
  // Each flag first acts on a missing target. Later it acts on that same live target.
  for (const kind of inventoryKinds) {
    const fixture = await emptyFixture(ctx, { [kinds[kind].flag]: "false" });
    try {
      expect(
        count(fixture.db, kinds[kind].table) === 0,
        `The ${kind} switch created missing content`,
      );
      noSyntheticAgents(fixture);
      if (kind === "workflow") {
        expect(
          !fixture.db.get("SELECT id FROM scheduled_tasks WHERE name = 'dreaming-daily'"),
          "A schedule installed with a missing workflow target",
        );
        expect(
          (await fixture.log()).includes("deferred=1"),
          "A missing workflow target did not produce deferred work",
        );
      }
      if (kind === "script") {
        expect(
          Number(
            fixture.db.get<{ enabled: number }>(
              "SELECT enabled FROM workflows WHERE name = 'dreaming'",
            )?.enabled,
          ) === 0,
          "A workflow with missing script targets was enabled",
        );
        expect(
          Number(
            fixture.db.get<{ enabled: number }>(
              "SELECT enabled FROM scheduled_tasks WHERE name = 'dreaming-daily'",
            )?.enabled,
          ) === 0,
          "A schedule with an incomplete workflow target was enabled",
        );
      }
      await fixture.restart({ env: { [kinds[kind].flag]: "true" } });
      expect(
        count(fixture.db, kinds[kind].table) === reference[kind].length,
        `The ${kind} switch did not restore missing content`,
      );
      stable(
        (await captureBuiltinInventory(fixture))[kind],
        reference[kind],
        `Restored ${kind} inventory`,
      );
      const completed = durableSnapshot(fixture, false);
      await fixture.restart({ env: { [kinds[kind].flag]: "false" } });
      if (kind === "schedule") {
        const existing = fixture.db.get<{ id: string }>(
          "SELECT id FROM scheduled_tasks WHERE name='dreaming-daily'",
        )!;
        const edit = await fixture.api("PATCH", `/api/schedules/${existing.id}`, {
          body: { name: "filtered-rename" },
        });
        expectStatus(edit, [403], "Preserve managed content while installation is off");
        expect(
          asRecord(edit.json).code === "managed_by_extension",
          "A different guard refused the edit",
        );
      }
      stable(durableSnapshot(fixture, false), completed, `Filtered existing ${kind}`);
      await fixture.restart({ env: { [kinds[kind].flag]: "true" } });
      stable(durableSnapshot(fixture, false), completed, `Restored existing ${kind}`);
      await bootLog(fixture, true);
      noSyntheticAgents(fixture);
    } finally {
      await fixture.stop();
    }
  }
}

async function allKindsOffAndFailure(
  ctx: ScenarioContext,
  reference: BuiltinInventory,
): Promise<void> {
  const fixture = await emptyFixture(ctx, allOff);
  try {
    for (const { table } of Object.values(kinds))
      expect(count(fixture.db, table) === 0, "All-off boot installed content");
    expect(count(fixture.db, "skill_files") === 0, "All-off boot installed bundled skill files");
    expect(count(fixture.db, "extensions") === 0, "All-off boot installed empty parent packages");
    expect(
      !fixture.db.get(
        "SELECT key FROM seed_state WHERE kind = 'maintenance' AND key LIKE 'builtin-extensions-adopted%'",
      ),
      "All-off boot must not record adoption for a skipped kind",
    );
    await bootLog(fixture, true);
    noSyntheticAgents(fixture);
    const before = durableSnapshot(fixture);
    await fixture.restart();
    stable(durableSnapshot(fixture), before, "All-off restart");
    const on = Object.fromEntries(Object.values(kinds).map(({ flag }) => [flag, "true"]));
    // Fail an actual bundled-file insert while the API and read connection are stopped.
    const installFailure =
      fixture.db.engine === "sqlite"
        ? [
            sql`CREATE TRIGGER builtin_inventory_file_failure BEFORE INSERT ON skill_files
          WHEN (SELECT name FROM skills WHERE id = NEW."skillId") = 'planning'
          BEGIN SELECT RAISE(ABORT, 'builtin inventory bundled-file failure'); END`,
          ]
        : [
            sql`CREATE FUNCTION builtin_inventory_file_failure() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN IF (SELECT name FROM skills WHERE id = NEW."skillId") = 'planning' THEN
          RAISE EXCEPTION 'builtin inventory bundled-file failure'; END IF; RETURN NEW; END $$`,
            sql`CREATE TRIGGER builtin_inventory_file_failure BEFORE INSERT ON skill_files FOR EACH ROW EXECUTE FUNCTION builtin_inventory_file_failure()`,
          ];
    await fixture.restart({ env: on, offline: installFailure });
    expect(
      (await fixture.log()).includes("[builtin:swarm-core] FAILED:"),
      "The offline trigger did not reach the core installer",
    );
    expect(
      !fixture.db.get("SELECT id FROM scripts WHERE name = 'delegate'"),
      "The failed package retained an earlier script write",
    );
    expect(
      !fixture.db.get("SELECT id FROM skills WHERE name = 'planning'"),
      "The failed package retained its skill row",
    );
    expect(
      !fixture.db.get("SELECT id FROM extensions WHERE name = 'swarm-core'"),
      "The failed package retained a partial parent installation",
    );
    expect(
      !fixture.db.get("SELECT id FROM extension_assets WHERE name = 'planning'"),
      "The failed package retained ownership for an absent skill",
    );
    expect(
      fixture.db.get("SELECT id FROM skills WHERE name = 'agent-browser'"),
      "The failure prevented a healthy independent package",
    );
    const status = await fixture.api("GET", "/api/stats");
    expectStatus(status, [200], "Read degraded built-in readiness");
    const readiness = asRecord(asRecord(status.json).builtinExtensions);
    expect(
      readiness.enabled === true && readiness.degraded === true,
      "A required bundled-file failure did not degrade readiness",
    );
    stable(readiness.requiredFailures, ["swarm-core"], "Required failure attribution");
    noSyntheticAgents(fixture);
    const removeFailure =
      fixture.db.engine === "sqlite"
        ? [sql`DROP TRIGGER builtin_inventory_file_failure`]
        : [
            sql`DROP TRIGGER builtin_inventory_file_failure ON skill_files`,
            sql`DROP FUNCTION builtin_inventory_file_failure()`,
          ];
    await fixture.restart({ env: on, offline: removeFailure });
    const agentId = await registerInventoryAgent(fixture.api);
    compareInventory(
      await captureBuiltinInventory(fixture, agentId),
      reference,
      "Bundled-file failure retry",
    );
    const retried = durableSnapshot(fixture);
    await fixture.restart({ env: on });
    stable(durableSnapshot(fixture), retried, "Successful retry restart");
    await bootLog(fixture, true);
    noSyntheticAgents(fixture, 1);
    const healthy = await fixture.api("GET", "/api/stats");
    expectStatus(healthy, [200], "Read recovered built-in readiness");
    expect(
      asRecord(asRecord(healthy.json).builtinExtensions).degraded === false,
      "Readiness did not recover after retry",
    );
    const installed = durableSnapshot(fixture, false);
    await fixture.restart({ env: allOff });
    stable(durableSnapshot(fixture, false), installed, "All-off preserves existing targets");
    await fixture.restart({ env: on });
    stable(durableSnapshot(fixture, false), installed, "All-on preserves existing targets");
    compareInventory(
      await captureBuiltinInventory(fixture, agentId),
      reference,
      "All-off and back inventory",
    );
    noSyntheticAgents(fixture, 1);
  } finally {
    await fixture.stop();
  }
}

export const builtinExtensionsFresh: Scenario = {
  name: "builtin-extensions-fresh",
  order: 174.97,
  async run(ctx) {
    const reference = (await loadBuiltinReference(ctx.db.engine)).inventory;
    // The scan now reads built-in ownership in both queries. Keep the legacy capture intact.
    const scan = reference.script.find((row) => row.name === "workflow-suggest-scan");
    expect(
      scan &&
        scan.contentHash === "027471e0d9b7f7b176e3ab470d0e4ffcc8e1e733bed988b811cbccc84405a94d",
      "Unexpected legacy scan version",
    );
    scan.contentHash = "0182a377409fba44defe035675ac5b49045621f3971eca19b6b4add269ba790b";
    scan.source = { bytes: 14835, sha256: scan.contentHash };
    // The operator guide ships as an updated skill after the switch to built-ins.
    const guide = reference.skill.find((row) => row.name === "swarm-extensions");
    expect(
      guide &&
        asRecord(guide.content).sha256 ===
          "550b1e6751eda163051cb61645c6bace1296eceeb64890db5d784ac4d74e6e50",
      "Unexpected legacy extension guide",
    );
    guide.content = {
      bytes: 28727,
      sha256: "b03017b4d33b1e9e71cc7ba29f73a5439bb7450fe0015649b802c326f9549bf7",
    };
    const fixture = await emptyFixture(ctx);
    try {
      noSyntheticAgents(fixture);
      const installed = await parents(fixture);
      expect(
        installed.every((row) => row.enabled === true),
        "Fresh installation did not enable its parent packages",
      );
      const agentId = await registerInventoryAgent(fixture.api);
      const inventory = await captureBuiltinInventory(fixture, agentId);
      compareInventory(inventory, reference, "Fresh built-in inventory against legacy output");
      verifyGates(inventory, true);
      noSyntheticAgents(fixture, 1);
      await bootLog(fixture);
      expect(
        count(fixture.db, "script_embeddings") === 0,
        "Provider-free boot wrote script embeddings",
      );
      expect(
        count(fixture.db, "script_runs") === 0 && count(fixture.db, "workflow_runs") === 0,
        "Catalog installation executed automation",
      );
      const before = durableSnapshot(fixture);
      const started = performance.now();
      await fixture.restart();
      ctx.log(
        `Built-in repeat boot: ${Math.round(performance.now() - started)} ms (${fixture.db.engine})`,
      );
      stable(durableSnapshot(fixture), before, "Unchanged built-in restart");
      compareInventory(
        await captureBuiltinInventory(fixture, agentId),
        reference,
        "Restarted built-in inventory",
      );
      await bootLog(fixture, true);
      noSyntheticAgents(fixture, 1);
      await disabledWorkflowTarget(fixture);
      await optionalDisable(fixture);
    } finally {
      await fixture.stop();
    }

    const operatorOff = await emptyFixture(ctx, { SEED_AUTOMATIONS_ENABLED: "false" });
    try {
      verifyGates(await captureBuiltinInventory(operatorOff), false);
      const before = durableSnapshot(operatorOff, false);
      await operatorOff.restart({ env: { SEED_AUTOMATIONS_ENABLED: "true" } });
      stable(
        durableSnapshot(operatorOff, false),
        before,
        "Operator gate retained existing disabled automations",
      );
      verifyGates(await captureBuiltinInventory(operatorOff), false);
      noSyntheticAgents(operatorOff);
    } finally {
      await operatorOff.stop();
    }

    await flagMatrix(ctx, reference);
    await allKindsOffAndFailure(ctx, reference);
  },
};
