import { type Engine, loadDbFixture, type ReadOnlyDb, sql, sqlIdent } from "../db";
import { asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario } from "../run";

const MARKER = "extension-asset-hash-v2";
const RELEASE = "95416efb85a19423772b095a3410f6c10d58c741";
const CONVERSION_FAILURE = "e2e_conversion_after_skill_owner_write";
const CLEANUP_FAILURE = "e2e_cleanup_after_archive_write";
type Row = Record<string, unknown>;
type LegacyCase = { extensionId: string | null; agentId: string; expected: string };
type Meta = {
  release: string;
  engine: string;
  synthetic: boolean;
  installer: string;
  worker: string;
  cases: Record<string, LegacyCase>;
  legacyAssets: Row[];
  digest: {
    id: string;
    agentId: string;
    assets: Row[];
    manifest: Row;
    files: Record<string, string>;
    editedSource: string;
  };
  controlId: string;
  oldRun: string;
  pendingRun: string;
  pendingEvent: string;
  messageId: string;
  contextId: string;
  sessionId: string;
  historyId: string;
  auditId: string;
  mcpId: string;
  inboxId: string;
  actorTaskId: string;
  blockerScheduleId: string;
  neverEnabled: { extensionId: string; agentId: string; assets: Row[] };
  rollback: { extensionId: string; agentId: string; assets: Row[]; cron: string };
};
const marker = (db: ReadOnlyDb) =>
  db.get<{ seededHash: string }>(
    sql`SELECT "seededHash" FROM seed_state WHERE kind = 'maintenance' AND key = ${MARKER}`,
  )?.seededHash;
const identity = (db: ReadOnlyDb, id: string) =>
  db.get<Row>(sql`SELECT * FROM agents WHERE id = ${id}`);
const tracked = (db: ReadOnlyDb, extensionId: string) =>
  db.query<Row>(
    sql`SELECT * FROM extension_assets WHERE "extensionId" = ${extensionId} ORDER BY kind, name`,
  );
const archives = (db: ReadOnlyDb, id: string) =>
  db.query<Row>(
    sql`SELECT * FROM agent_history WHERE agent_id = ${id} AND actor_ref = 'system:extension-migration' AND event = 'deleted'`,
  );
const links = (db: ReadOnlyDb, id: string) =>
  db.query<Row>(sql`SELECT * FROM agent_skills WHERE "agentId" = ${id} ORDER BY id`);
const originalHashRows = (db: ReadOnlyDb) =>
  db.query<Row>(
    'SELECT id, "extensionId", kind, "assetId", name, "seededHash", "enabledBefore" FROM extension_assets ORDER BY id',
  );
const stable = (value: unknown): string => JSON.stringify(normalize(value));
function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => [key, normalize(item)]),
  );
}
// These released installs stay outside the generic retire and block lists.
const legacyAgentIds = (meta: Meta) =>
  new Set([
    ...Object.values(meta.cases).map((row) => row.agentId),
    meta.neverEnabled.agentId,
    meta.rollback.agentId,
  ]);
const trackedAsset = (rows: Row[], kind: string) =>
  asString(rows.find((row) => row.kind === kind)?.assetId, `tracked ${kind}`);
function assetId(meta: Meta, kind: string): string {
  return asString(
    meta.digest.assets.find((row) => row.kind === kind)?.assetId,
    `legacy ${kind} asset`,
  );
}

function conversionFailureTrigger(engine: Engine) {
  const target = sql`OLD.id = (SELECT extension_id FROM e2e_ext_upgrade_fault)
    AND OLD."agentId" = (SELECT agent_id FROM e2e_ext_upgrade_fault)
    AND NEW."agentId" IS NULL`;
  const priorWrite = sql`EXISTS (SELECT 1 FROM skills
    WHERE id = (SELECT skill_id FROM e2e_ext_upgrade_fault) AND "ownerAgentId" IS NULL)`;
  // The legacy link changes after asset conversion and the skill ownership write.
  // These tables survive the released schema migrations on both engines.
  if (engine === "sqlite")
    return [
      sql`CREATE TRIGGER e2e_ext_conversion_failure AFTER UPDATE OF "agentId" ON extensions
      WHEN ${target} BEGIN
        SELECT RAISE(ABORT, 'e2e_conversion_after_skill_owner_write') WHERE ${priorWrite};
        SELECT RAISE(ABORT, 'e2e_conversion_missing_prior_skill_write');
      END`,
    ];
  return [
    sql`CREATE FUNCTION e2e_ext_conversion_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF ${target} THEN
          IF ${priorWrite} THEN
            RAISE EXCEPTION 'e2e_conversion_after_skill_owner_write';
          END IF;
          RAISE EXCEPTION 'e2e_conversion_missing_prior_skill_write';
        END IF;
        RETURN NEW;
      END $$`,
    sql`CREATE TRIGGER e2e_ext_conversion_failure AFTER UPDATE OF "agentId" ON extensions
      FOR EACH ROW EXECUTE FUNCTION e2e_ext_conversion_failure()`,
  ];
}

function cleanupFailureTrigger(engine: Engine) {
  const target = sql`NEW.id = (SELECT cleanup_agent_id FROM e2e_ext_upgrade_fault)
    AND NEW."defaultLinks" <> '[]'`;
  const priorWrite = sql`EXISTS (SELECT 1 FROM agent_history
    WHERE agent_id = NEW.id AND actor_ref = 'system:extension-migration' AND event = 'deleted')`;
  if (engine === "sqlite")
    return [
      sql`CREATE TRIGGER e2e_ext_cleanup_failure AFTER UPDATE OF "defaultLinks"
      ON extension_identity_retirements WHEN ${target} BEGIN
        SELECT RAISE(ABORT, 'e2e_cleanup_after_archive_write') WHERE ${priorWrite};
        SELECT RAISE(ABORT, 'e2e_cleanup_missing_prior_archive_write');
      END`,
    ];
  return [
    sql`CREATE FUNCTION e2e_ext_cleanup_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF ${target} THEN
          IF ${priorWrite} THEN
            RAISE EXCEPTION 'e2e_cleanup_after_archive_write';
          END IF;
          RAISE EXCEPTION 'e2e_cleanup_missing_prior_archive_write';
        END IF;
        RETURN NEW;
      END $$`,
    sql`CREATE TRIGGER e2e_ext_cleanup_failure AFTER UPDATE OF "defaultLinks"
      ON extension_identity_retirements FOR EACH ROW EXECUTE FUNCTION e2e_ext_cleanup_failure()`,
  ];
}

function removeFailureTrigger(engine: Engine, phase: "conversion" | "cleanup") {
  const name = sqlIdent(`e2e_ext_${phase}_failure`);
  if (engine === "sqlite") return [sql`DROP TRIGGER ${name}`];
  const table = sqlIdent(phase === "conversion" ? "extensions" : "extension_identity_retirements");
  return [sql`DROP TRIGGER ${name} ON ${table}`, sql`DROP FUNCTION ${name}()`];
}

export const upgradeExtensionAssetHashes: Scenario = {
  name: "upgrade-extension-asset-hashes",
  order: 174.4,
  async run(ctx) {
    const source = await loadDbFixture("ext-assets-db");
    expect(source.postgres, "native PostgreSQL fixture is missing");
    const meta = (ctx.db.engine === "postgres"
      ? source.postgres.meta
      : source.meta) as unknown as Meta;
    expect(
      meta.release === RELEASE && meta.engine === ctx.db.engine && meta.synthetic,
      "fixture provenance does not match the target engine",
    );
    const failures: string[] = [];
    const check = async (label: string, run: () => void | Promise<void>) => {
      try {
        await run();
        ctx.log(`fixture PASS: ${label}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failures.push(`${label}: ${message}`);
        ctx.log(`fixture FAIL: ${label}: ${message}`);
      }
    };
    const before: {
      hashes?: string;
      snapshots?: string;
      subscriptions: Record<string, Row[]>;
      agents: Record<string, Row>;
      defaults?: Row[];
      otherLinks?: Row[];
      inventory?: Row[];
      schedule?: Row;
      workflow?: Row;
      oldRun?: Row;
      conversion: Record<string, Row[]>;
    } = { subscriptions: {}, agents: {}, conversion: {} };
    let inspected = 0;
    const fixture = await ctx.startFixtureSut(
      source,
      {
        ...ctx.llm.env,
        SEED_SCRIPTS_ENABLED: "false",
        SEED_SCHEDULES_ENABLED: "false",
        SEED_WORKFLOWS_ENABLED: "false",
        EXTENSION_ALLOW_INLINE_INSTALL: "true",
      },
      {
        allowBootFailure: true,
        offline: () => [
          sql`CREATE TABLE e2e_ext_upgrade_fault (extension_id TEXT, agent_id TEXT, skill_id TEXT, cleanup_agent_id TEXT)`,
          sql`INSERT INTO e2e_ext_upgrade_fault VALUES (${meta.digest.id}, ${meta.digest.agentId}, ${assetId(meta, "skill")}, ${meta.cases["cleanup-failure"]!.agentId})`,
          ...conversionFailureTrigger(ctx.db.engine),
        ],
        beforeStart(db) {
          inspected++;
          expect(db.engine === meta.engine, "pre-boot assertions used the wrong engine");
          expect(!marker(db), "asset conversion marker exists before candidate startup");
          expect(
            !db.get(
              "SELECT 1 FROM seed_state WHERE kind = 'maintenance' AND key = 'builtin-extensions-adopted-v1'",
            ),
            "builtin marker exists before direct upgrade",
          );
          before.hashes = stable(originalHashRows(db));
          expect(
            db.get<Row>(sql`SELECT "ownerAgentId" FROM skills WHERE id = ${assetId(meta, "skill")}`)
              ?.ownerAgentId === meta.digest.agentId,
            "conversion trigger lacks its original skill ownership",
          );
          for (const table of [
            "extensions",
            "extension_assets",
            "skills",
            "scheduled_tasks",
            "workflows",
            "workflow_runs",
            "kv_entries",
            "agents",
            "agent_skills",
            "session_tokens",
            "agent_history",
          ]) {
            before.conversion[table] = db.query<Row>(sql`SELECT * FROM ${sqlIdent(table)}`);
          }
          expect(
            originalHashRows(db).every((row) =>
              meta.legacyAssets.some(
                (old) => old.id === row.id && old.seededHash === row.seededHash,
              ),
            ),
            "target engine lost a released asset hash",
          );
          before.snapshots = stable(db.query("SELECT * FROM extension_versions ORDER BY id"));
          for (const [label, row] of Object.entries(meta.cases)) {
            before.subscriptions[label] = links(db, row.agentId);
            before.agents[label] = identity(db, row.agentId)!;
          }
          before.defaults = db.query(
            'SELECT id, name, "systemDefault", scope, "ownerAgentId" FROM skills ORDER BY id',
          );
          const legacyIds = legacyAgentIds(meta);
          before.otherLinks = db
            .query<Row>("SELECT * FROM agent_skills ORDER BY id")
            .filter((row) => !legacyIds.has(String(row.agentId)));
          before.inventory = db.query(
            'SELECT id, name, role, "isLead", "maxTasks" FROM agents ORDER BY id',
          );
          before.schedule = db.get<Row>(
            sql`SELECT * FROM scheduled_tasks WHERE id = ${assetId(meta, "schedule")}`,
          )!;
          before.workflow = db.get<Row>(
            sql`SELECT * FROM workflows WHERE id = ${assetId(meta, "workflow")}`,
          )!;
          before.oldRun = db.get<Row>(sql`SELECT * FROM workflow_runs WHERE id = ${meta.oldRun}`)!;
          expect(
            tracked(db, meta.controlId).length === 4,
            "released control lacks an original asset kind",
          );
          const neverEnabled = db.get<Row>(
            sql`SELECT "agentId", enabled FROM extensions WHERE id = ${meta.neverEnabled.extensionId}`,
          );
          const neverEnabledSkill = db.get<Row>(
            sql`SELECT "ownerAgentId", "isEnabled" FROM skills WHERE id = ${trackedAsset(meta.neverEnabled.assets, "skill")}`,
          );
          expect(
            neverEnabled?.agentId === null &&
              neverEnabled.enabled === 0 &&
              neverEnabledSkill?.ownerAgentId === meta.neverEnabled.agentId &&
              neverEnabledSkill.isEnabled === 0,
            "never-enabled install lost its released state before startup",
          );
          const rollbackSchedule = db.get<Row>(
            sql`SELECT "scriptArgs", "cronExpression" FROM scheduled_tasks WHERE id = ${trackedAsset(meta.rollback.assets, "schedule")}`,
          )!;
          expect(
            db.get<Row>(
              sql`SELECT "activeVersion" FROM extensions WHERE id = ${meta.rollback.extensionId}`,
            )?.activeVersion === 1 &&
              asRecord(JSON.parse(asString(rollbackSchedule.scriptArgs, "rollback arguments")))
                .hours === 48 &&
              rollbackSchedule.cronExpression === meta.rollback.cron,
            "rollback install lost its released version 2 schedule before startup",
          );
          for (const label of ["eligible", "cleanup-failure", "orphan", "control", "state"]) {
            expect(
              before.subscriptions[label]!.length === 50 &&
                before.subscriptions[label]!.every((row) => row.isActive === 1),
              `${label}: original default links changed before startup`,
            );
          }
        },
      },
    );
    const f = fixture;
    try {
      await check("conversion failure is atomic on the actual fixture", async () => {
        expect(
          inspected === 1 && f.startupError?.includes(CONVERSION_FAILURE),
          "conversion trigger did not fail after the prior skill ownership write",
        );
        expect(
          !marker(f.db) && stable(originalHashRows(f.db)) === before.hashes,
          "failed conversion committed a marker or asset change",
        );
        expect(
          !f.db.get("SELECT 1 FROM extension_identity_retirements LIMIT 1"),
          "failed conversion committed identity evidence",
        );
        expect(
          !f.db.get("SELECT 1 FROM extension_origins LIMIT 1"),
          "failed conversion committed an origin record",
        );
        expect(
          !f.db.get("SELECT 1 FROM extension_permissions LIMIT 1"),
          "failed conversion committed a permission record",
        );
        for (const [table, rows] of Object.entries(before.conversion)) {
          const columns = Object.keys(rows[0] ?? {});
          const current = f.db.query<Row>(sql`SELECT * FROM ${sqlIdent(table)}`);
          const sort = (items: Row[]) => items.map(stable).sort();
          expect(
            stable(
              sort(current.map((row) => Object.fromEntries(columns.map((key) => [key, row[key]])))),
            ) === stable(sort(rows)),
            `failed conversion changed released rows in ${table}`,
          );
        }
        expect(
          !(await f.log()).includes("[extensions] Asset hash upgrade: managed="),
          "failed transaction published committed counts",
        );
        for (const row of Object.values(meta.cases).filter((row) => row.extensionId)) {
          expect(
            f.db.get<{ agentId: string }>(
              sql`SELECT "agentId" FROM extensions WHERE id = ${row.extensionId}`,
            )?.agentId === row.agentId,
            "failed conversion cleared a legacy link",
          );
        }
      });
      await f.restart({
        offline: [
          ...removeFailureTrigger(f.db.engine, "conversion"),
          ...cleanupFailureTrigger(f.db.engine),
        ],
      });

      await check("active snapshot and ownership decisions", async () => {
        expect(marker(f.db) === "complete", "conversion marker did not commit");
        const inventory = f.db.query<Row>(
          'SELECT id, name, role, "isLead", "maxTasks" FROM agents ORDER BY id',
        );
        expect(
          inventory.every((row) => before.inventory!.some((old) => stable(old) === stable(row))),
          "conversion created an agent or changed role, capacity or Lead authority",
        );
        expect(
          stable(
            f.db.query(`SELECT v.* FROM extension_versions v
            WHERE NOT EXISTS (SELECT 1 FROM extensions e
              WHERE e.id = v."extensionId" AND e.source = 'builtin') ORDER BY v.id`),
          ) === before.snapshots,
          "conversion changed immutable snapshots",
        );
        const extension = f.db.get<Row>(
          sql`SELECT * FROM extensions WHERE id = ${meta.digest.id}`,
        )!;
        expect(
          extension.activeVersion === 1 &&
            extension.version === 2 &&
            extension.agentId === null &&
            extension.createdByAgentId === meta.installer,
          "conversion changed the active revision or installer",
        );
        const rows = tracked(f.db, meta.digest.id);
        expect(
          rows.length === 4 &&
            rows.every(
              (row) =>
                row.assetId === meta.digest.assets.find((old) => old.kind === row.kind)?.assetId,
            ),
          "conversion changed an original asset ID",
        );
        expect(
          rows.find((row) => row.kind === "script")?.state === "replaced",
          "operator script did not become a replacement",
        );
        expect(
          rows.filter((row) => row.kind !== "script").every((row) => row.state === "managed"),
          "cron-only change or unchanged content lost ownership",
        );
        const schedule = f.db.get<Row>(
          sql`SELECT * FROM scheduled_tasks WHERE id = ${assetId(meta, "schedule")}`,
        )!;
        expect(
          schedule.cronExpression === "17 6 * * *" &&
            schedule.timezone === "Europe/Madrid" &&
            schedule.nextRunAt === before.schedule!.nextRunAt,
          "conversion changed operator timing",
        );
        expect(
          tracked(f.db, meta.controlId).every((row) => row.state === "managed"),
          "untouched released control became a replacement",
        );
        const unverified = meta.cases.unverified!;
        const unverifiedWorkflow = tracked(f.db, unverified.extensionId!).find(
          (row) => row.kind === "workflow",
        );
        expect(
          unverifiedWorkflow?.state === "replaced",
          "unverified historical baseline acquired ownership",
        );
        const log = await f.log();
        expect(
          log.includes(
            `extensionId=${meta.digest.id} extensionName=task-digest kind=script assetId=${assetId(meta, "script")} name=task-digest-collect state=replaced reason=package_content_changed`,
          ) &&
            log.includes(
              `extensionId=${unverified.extensionId} extensionName=legacy-unverified kind=workflow assetId=${unverifiedWorkflow?.assetId} name=legacy-unverified-report state=replaced reason=unverified_baseline`,
            ),
          "conversion omitted replacement identities, names or reasons",
        );
        expect(
          (log.match(/\[extensions\] Asset hash upgrade: managed=/g) ?? []).length === 1,
          "conversion or replay published duplicate summaries",
        );
        expect(
          log.includes(
            `[extensions] Legacy cleanup deferred: live references require review (scheduled_tasks.targetAgentId) agentId=${meta.cases["disabled-schedule"]!.agentId} extensionName=legacy-disabled-schedule`,
          ) &&
            log.includes(
              `[extensions] Legacy cleanup deferred: subscription provenance requires review agentId=${meta.cases["imported-subscription"]!.agentId} extensionName=legacy-imported-subscription`,
            ),
          "deferred cleanup omitted agent, extension name or live blockers",
        );
      });

      await check("cleanup interruption rolls back one candidate", async () => {
        const id = meta.cases["cleanup-failure"]!.agentId;
        expect(
          (await f.log()).includes(`[extensions] Legacy cleanup deferred: ${CLEANUP_FAILURE}`),
          "cleanup trigger did not fail after the archive write",
        );
        expect(
          identity(f.db, id) && archives(f.db, id).length === 0,
          "cleanup failure left a partial archive or removal",
        );
        expect(
          f.db.get<Row>(
            sql`SELECT "defaultLinks" FROM extension_identity_retirements WHERE id = ${id}`,
          )?.defaultLinks === "[]",
          "cleanup failure committed archived default links",
        );
        expect(
          stable(links(f.db, id)) === stable(before.subscriptions["cleanup-failure"]),
          "cleanup failure removed original links",
        );
        expect(
          f.db.get(
            sql`SELECT id FROM session_tokens WHERE "agentId" = ${id} AND "revokedAt" IS NULL`,
          ),
          "cleanup failure revoked a token before rollback",
        );
      });
      await check("verified cleanup and original default evidence", async () => {
        for (const label of ["eligible", "orphan", "control", "actor", "state"]) {
          const id = meta.cases[label]!.agentId;
          expect(!identity(f.db, id), `${label}: eligible historical identity survived`);
          const archive = archives(f.db, id);
          expect(archive.length === 1, `${label}: cleanup did not create exactly one archive`);
          const snapshot = asRecord(
            JSON.parse(asString(archive[0]!.snapshot_json, "archive snapshot")),
          );
          const original = Object.fromEntries(
            Object.entries(before.agents[label]!).filter(([key]) => key !== "_rowid"),
          );
          expect(
            stable(Object.fromEntries(Object.keys(original).map((key) => [key, snapshot[key]]))) ===
              stable(original),
            `${label}: archive changed the original identity`,
          );
          const evidence = f.db.get<Row>(
            sql`SELECT * FROM extension_identity_retirements WHERE id = ${id}`,
          )!;
          const archivedLinks = JSON.parse(
            asString(evidence.defaultLinks, "archived default links"),
          ) as Row[];
          const portableLinks = (rows: Row[]) => rows.map(({ _rowid: _ignored, ...row }) => row);
          expect(
            stable(portableLinks(archivedLinks)) ===
              stable(portableLinks(before.subscriptions[label]!)),
            `${label}: original links were not archived`,
          );
          expect(links(f.db, id).length === 0, `${label}: cleanup left subscriptions`);
        }
        expect(
          !f.db.get(
            sql`SELECT id FROM session_tokens WHERE "agentId" = ${meta.cases.eligible!.agentId} AND "revokedAt" IS NULL`,
          ),
          "cleanup left an active legacy session token",
        );
        for (const row of before.defaults!) {
          const current = f.db.get<Row>(
            sql`SELECT id, name, "systemDefault", scope FROM skills WHERE id = ${row.id}`,
          );
          const { ownerAgentId: _owner, ...visible } = row;
          expect(
            stable(current) === stable(visible),
            "cleanup deleted an original skill or changed its visibility",
          );
        }
        const legacyIds = legacyAgentIds(meta);
        expect(
          stable(
            f.db
              .query<Row>("SELECT * FROM agent_skills ORDER BY id")
              .filter((row) => !legacyIds.has(String(row.agentId))),
          ) === stable(before.otherLinks),
          "cleanup changed another subscriber",
        );
        expect(
          identity(f.db, meta.worker)?.role === "worker" &&
            identity(f.db, meta.worker)?.name === before.agents.eligible!.name &&
            identity(f.db, meta.worker)?.maxTasks === 2,
          "cleanup modified the same-name real worker",
        );
        const uncertainId = meta.cases["ambiguous-orphan"]!.agentId;
        const uncertain = identity(f.db, uncertainId)!;
        expect(
          Object.entries(before.agents["ambiguous-orphan"]!).every(
            ([key, value]) => stable(uncertain[key]) === stable(value),
          ),
          "cleanup changed the ambiguous orphan",
        );
        expect(
          !f.db.get(sql`SELECT id FROM extension_identity_retirements WHERE id = ${uncertainId}`),
          "ambiguous orphan acquired retirement evidence",
        );
        const restore = await f.api("POST", `/api/agents/${meta.cases.eligible!.agentId}/restore`, {
          body: { reason: "Check retired identity restore" },
        });
        expectStatus(restore, [409], "refuse retired extension restore");
        expect(
          asRecord(restore.json).code === "extension_retired",
          "restore did not identify a retired extension",
        );
      });
      await check("never-enabled install converts through its tracked identity", async () => {
        const { extensionId, agentId, assets } = meta.neverEnabled;
        const rows = tracked(f.db, extensionId);
        expect(
          rows.length === 4 &&
            rows.every(
              (row) =>
                row.state === "managed" && row.assetId === trackedAsset(assets, String(row.kind)),
            ),
          "pristine assets of a never-enabled install lost ownership",
        );
        expect(
          !(await f.log()).includes("extensionName=legacy-never-enabled kind="),
          "conversion reported a pristine never-enabled asset as a replacement",
        );
        const evidence = f.db.get<Row>(
          sql`SELECT "extensionId", "convertedAt" FROM extension_identity_retirements WHERE id = ${agentId}`,
        );
        expect(
          evidence?.extensionId === extensionId && !!evidence.convertedAt,
          "tracked identity was not converted for its own installation",
        );
        const skillId = trackedAsset(assets, "skill");
        const scheduleId = trackedAsset(assets, "schedule");
        expect(
          f.db.get<Row>(sql`SELECT "ownerAgentId" FROM skills WHERE id = ${skillId}`)
            ?.ownerAgentId === null &&
            f.db.get<Row>(
              sql`SELECT "createdByAgentId" FROM scheduled_tasks WHERE id = ${scheduleId}`,
            )?.createdByAgentId === null,
          "package runtime references still name the legacy identity",
        );
        expect(
          !identity(f.db, agentId) && archives(f.db, agentId).length === 1,
          "converted never-enabled identity was not retired exactly once",
        );
        expectStatus(
          await f.api("POST", `/api/extensions/${extensionId}/enable`),
          [200],
          "first enable after upgrade",
        );
        expect(
          f.db.get<Row>(sql`SELECT "isEnabled" FROM skills WHERE id = ${skillId}`)?.isEnabled ===
            1 &&
            f.db.get<Row>(sql`SELECT enabled FROM scheduled_tasks WHERE id = ${scheduleId}`)
              ?.enabled === 1,
          "first enable left a pristine asset off",
        );
      });
      await check("rolled-back cron edit keeps its verified newer baseline", async () => {
        const { extensionId, assets, cron } = meta.rollback;
        const scheduleId = trackedAsset(assets, "schedule");
        const row = () =>
          tracked(f.db, extensionId).find(
            (item) => item.kind === "schedule" && item.assetId === scheduleId,
          );
        const schedule = () => {
          const live = f.db.get<Row>(
            sql`SELECT "scriptArgs", "cronExpression" FROM scheduled_tasks WHERE id = ${scheduleId}`,
          )!;
          return {
            hours: asRecord(JSON.parse(asString(live.scriptArgs, "schedule arguments"))).hours,
            cron: live.cronExpression,
          };
        };
        expect(row()?.state === "managed", "rolled-back cron edit lost ownership");
        expect(
          !(await f.log()).includes("extensionName=legacy-rollback kind=schedule"),
          "conversion reported the rolled-back schedule as a replacement",
        );
        expect(
          schedule().hours === 48 && schedule().cron === cron,
          "conversion rewrote the schedule before review",
        );
        expectStatus(
          await f.api("POST", `/api/extensions/${extensionId}/activate-version`, {
            body: { version: 1 },
          }),
          [200],
          "reactivate the rolled-back version",
        );
        expect(
          schedule().hours === 24 && schedule().cron === cron && row()?.state === "managed",
          "reactivation kept version 2 arguments or lost the operator cron",
        );
      });
      await check("blocked identities retain dependencies and stay inert", async () => {
        for (const label of [
          "disabled-schedule",
          "message",
          "context",
          "active-session",
          "pending-run",
          "mcp",
          "mcp-binding",
          "inbox",
          "runtime-binding",
          "owned-skill",
          "open-task",
          "imported-subscription",
          "disabled-subscription",
          "uncertain-subscription",
          "reseeded-subscription",
          "unverified",
        ]) {
          const id = meta.cases[label]!.agentId;
          expect(identity(f.db, id), `${label}: cleanup removed a blocked identity`);
          expect(archives(f.db, id).length === 0, `${label}: cleanup archived a blocked identity`);
          expect(
            stable(links(f.db, id)) === stable(before.subscriptions[label]),
            `${label}: cleanup changed uncertain subscriptions`,
          );
          expectStatus(
            await f.api("GET", "/api/poll", { agentId: id }),
            [403],
            "deny retired identity dispatch",
          );
        }
        for (const [table, id] of [
          ["channel_messages", meta.messageId],
          ["context_versions", meta.contextId],
          ["mcp_servers", meta.mcpId],
          ["agentmail_inbox_mappings", meta.inboxId],
        ] as const) {
          expect(
            f.db.get(sql`SELECT id FROM ${sqlIdent(table)} WHERE id = ${id}`),
            `cleanup removed ${table} evidence`,
          );
        }
        expectStatus(
          await f.api("POST", `/api/agents/${meta.cases.message!.agentId}/delete`, {
            body: { reason: "Check the public extension guard" },
          }),
          [409],
          "preserve public extension deletion guard",
        );
      });
      await check("legacy state preserves types, expiry and timestamps", () => {
        const row = meta.cases.state!;
        const key = "ext:legacy-state:count";
        const migrated = f.db.get<Row>(
          sql`SELECT * FROM kv_entries WHERE namespace = ${`extension:${row.extensionId}`} AND key = ${key}`,
        )!;
        expect(
          migrated?.value === "7" &&
            migrated.value_type === "integer" &&
            migrated.expires_at === 4070908800000 &&
            migrated.created_at === 1234567000 &&
            migrated.updated_at === 1234567999,
          "state relocation changed the stored value or metadata",
        );
        expect(
          !f.db.get(
            sql`SELECT key FROM kv_entries WHERE namespace = ${`task:agent:${row.agentId}`} AND key = ${key}`,
          ),
          "successful relocation left the old namespace",
        );
      });
      await check("historical actors and old workflow identity remain readable", () => {
        expect(
          f.db.get<{ principalId: string }>(
            sql`SELECT "principalId" FROM permission_audit WHERE id = ${meta.auditId}`,
          )?.principalId === meta.cases.actor!.agentId,
          "permission history changed the actor",
        );
        expect(
          f.db.get<{ creatorAgentId: string }>(
            sql`SELECT "creatorAgentId" FROM agent_tasks WHERE id = ${meta.actorTaskId}`,
          )?.creatorAgentId === meta.cases.actor!.agentId,
          "task history changed the creator",
        );
        expect(
          f.db.get<{ actor_ref: string }>(
            sql`SELECT actor_ref FROM agent_history WHERE id = ${meta.historyId}`,
          )?.actor_ref === `agent:${meta.cases.actor!.agentId}`,
          "agent history changed the actor",
        );
        expect(
          stable(f.db.get(sql`SELECT * FROM workflow_runs WHERE id = ${meta.oldRun}`)) ===
            stable(before.oldRun),
          "conversion rewrote an old completed workflow run",
        );
        const pending = f.db.get<Row>(
          sql`SELECT * FROM workflow_runs WHERE id = ${meta.pendingRun}`,
        )!;
        expect(
          String(pending.principal).includes(meta.cases["pending-run"]!.agentId),
          "conversion erased a pending legacy caller",
        );
      });
      await check("pending legacy wait pauses before dispatch", async () => {
        const principal = f.db.get<Row>(
          sql`SELECT principal FROM workflow_runs WHERE id = ${meta.pendingRun}`,
        )!.principal;
        expectStatus(
          await f.api("POST", `/api/workflow-runs/${meta.pendingRun}/events`, {
            body: { name: meta.pendingEvent },
          }),
          [200],
          "resume historical wait",
        );
        expect(
          await pollUntil(
            () =>
              String(
                f.db.get<Row>(sql`SELECT error FROM workflow_runs WHERE id = ${meta.pendingRun}`)
                  ?.error,
              ).includes("caller review"),
            10_000,
          ),
          "historical wait did not pause for caller review",
        );
        const run = f.db.get<Row>(
          sql`SELECT status, principal FROM workflow_runs WHERE id = ${meta.pendingRun}`,
        )!;
        expect(
          run.status === "waiting" && run.principal === principal,
          "pending wait changed its caller or failed instead of pausing",
        );
        expect(
          !f.db.get(sql`SELECT id FROM agent_tasks WHERE "workflowRunId" = ${meta.pendingRun}`),
          "pending legacy caller dispatched a task",
        );
      });
      await check("replacement workflow retains its caller and pauses", async () => {
        const owner = meta.cases.unverified!;
        const workflowId = tracked(f.db, owner.extensionId!).find(
          (row) => row.kind === "workflow",
        )!.assetId;
        const workflow = f.db.get<Row>(
          sql`SELECT "createdByAgentId", "updatedByAgentId" FROM workflows WHERE id = ${workflowId}`,
        )!;
        expect(
          workflow.createdByAgentId === owner.agentId &&
            workflow.updatedByAgentId === owner.agentId,
          "replacement workflow lost its historical caller",
        );
        const response = await f.api("POST", `/api/workflows/${workflowId}/trigger?wait=false`, {
          body: {},
        });
        expectStatus(response, [201], "trigger historical replacement workflow");
        const runId = asString(asRecord(response.json).runId, "replacement run");
        expect(
          await pollUntil(
            () =>
              String(
                f.db.get<Row>(sql`SELECT error FROM workflow_runs WHERE id = ${runId}`)?.error,
              ).includes("caller review"),
            10_000,
          ),
          "replacement workflow did not pause for caller review",
        );
        const run = f.db.get<Row>(
          sql`SELECT status, principal FROM workflow_runs WHERE id = ${runId}`,
        )!;
        expect(
          run.status === "waiting" && !String(run.principal).includes('"kind":"extension"'),
          "replacement acquired extension execution authority",
        );
        expect(
          !f.db.get(sql`SELECT id FROM agent_tasks WHERE "workflowRunId" = ${runId}`),
          "replacement dispatched a task through its old caller",
        );
      });

      await f.restart({
        offline: [
          ...removeFailureTrigger(f.db.engine, "cleanup"),
          sql`DROP TABLE e2e_ext_upgrade_fault`,
        ],
      });
      await check("restart retries cleanup after the marker", async () => {
        const id = meta.cases["cleanup-failure"]!.agentId;
        expect(
          !identity(f.db, id) && archives(f.db, id).length === 1,
          "restart did not complete interrupted cleanup exactly once",
        );
        expect(
          !(await f.log()).includes("[extensions] Asset hash upgrade: managed="),
          "restart repeated completed ownership conversion",
        );
        const hashes = stable(originalHashRows(f.db));
        const archiveIds = stable(
          f.db.query(
            "SELECT id FROM agent_history WHERE actor_ref = 'system:extension-migration' ORDER BY id",
          ),
        );
        await f.restart();
        expect(
          stable(originalHashRows(f.db)) === hashes &&
            stable(
              f.db.query(
                "SELECT id FROM agent_history WHERE actor_ref = 'system:extension-migration' ORDER BY id",
              ),
            ) === archiveIds,
          "repeat boot changed ownership or duplicated an archive",
        );
      });
      if (f.db.engine === "postgres")
        await check("PostgreSQL database exclusivity", async () => {
          const result = await f.probeExclusivity();
          expect(
            result.exitCode !== 0 &&
              result.log.includes("another API process holds this Postgres database"),
            "second API did not refuse the fixture database",
          );
          expectStatus(await f.api("GET", "/health"), [200], "original fixture remains available");
        });
      await check("delayed task origin survives restart", async () => {
        const origin = meta.cases.actor!.extensionId!;
        expect(
          f.db.get<{ extensionId: string }>(
            sql`SELECT "extensionId" FROM extension_origins WHERE kind = 'task' AND "entityId" = ${meta.actorTaskId}`,
          )?.extensionId === origin,
          "historical task origin was not recorded",
        );
        await f.restart({
          offline: [
            sql`UPDATE agent_tasks SET "agentId" = ${meta.worker}, status = 'in_progress' WHERE id = ${meta.actorTaskId}`,
          ],
        });
        const counter = (extensionId: string) =>
          f.db.get<Row>(
            sql`SELECT value FROM kv_entries WHERE namespace = ${`extension:${extensionId}`} AND key = ${`ext:${extensionId === origin ? "legacy-actor" : "legacy-state"}:delivered`}`,
          )?.value;
        const ownBefore = counter(origin);
        const observer = meta.cases.state!.extensionId!;
        const seenBefore = Number(counter(observer) ?? "0");
        expectStatus(
          await f.api("POST", `/api/tasks/${meta.actorTaskId}/finish`, {
            agentId: meta.worker,
            body: { status: "completed", output: "Delayed historical fixture event" },
          }),
          [200],
          "complete delayed task",
        );
        expect(
          await pollUntil(() => Number(counter(observer) ?? "0") === seenBefore + 1, 10_000),
          "other extension did not receive the delayed event",
        );
        expect(
          counter(origin) === ownBefore,
          "originating extension received its own delayed event",
        );
      });
      await check("Coder remains inert on an upgraded database", async () => {
        const inventory = stable(f.db.query("SELECT id, name, role FROM agents ORDER BY id"));
        const previous = stable(originalHashRows(f.db));
        expectStatus(
          await f.api("POST", "/api/extensions/install", { body: { template: "worker-profiles" } }),
          [200],
          "install Coder on upgraded database",
        );
        expect(
          stable(f.db.query("SELECT id, name, role FROM agents ORDER BY id")) === inventory,
          "Coder installation created an agent",
        );
        expect(
          stable(originalHashRows(f.db).filter((row) => row.kind !== "agent-profile")) === previous,
          "profile installation changed a previous asset kind",
        );
        const profile = f.db.get<Row>(
          "SELECT * FROM agent_profiles WHERE name = 'worker-profiles-coder'",
        )!;
        const payload = asRecord(JSON.parse(asString(profile.payload, "Coder payload")));
        expect(
          asRecord(payload.files).heartbeatMd === "" &&
            String(asRecord(payload.files).setupScript).length > 0,
          "Coder file normalization or inert setup changed",
        );
      });
      await check("package updates preserve operator settings and replacements", async () => {
        const manifest = structuredClone(meta.digest.manifest);
        manifest.version = "2.0.0";
        const assets = asRecord(manifest.assets);
        const schedules = assets.schedules as Row[];
        schedules[0]!.description = "Changed package schedule description";
        const files: Record<string, string> = {
          ...meta.digest.files,
          "hooks.ts": meta.digest.files["hooks.ts"]!.replace(
            'version: "1.0.0"',
            'version: "2.0.0"',
          ),
          "scripts/collect.ts":
            "export default async function run() { return { packageUpdate: true }; }",
        };
        const workflowId = assetId(meta, "workflow");
        expectStatus(
          await f.api("PUT", `/api/workflows/${workflowId}`, {
            body: { input: { operator: "preserved", override: "operator" } },
          }),
          [200],
          "configure workflow input",
        );
        const workflow = f.db.get<Row>(sql`SELECT * FROM workflows WHERE id = ${workflowId}`)!;
        expect(
          stable(JSON.parse(asString(workflow.input, "operator workflow input"))) ===
            stable({ operator: "preserved", override: "operator" }),
          "operator workflow input did not persist before activation",
        );
        const definition = JSON.parse(asString(workflow.definition, "workflow definition"));
        files["workflows/report.yaml"] = JSON.stringify({
          name: "task-digest-report",
          description: "Package workflow",
          definition,
          input: { override: "package", added: "first-default" },
        });
        const installed = await f.api("POST", "/api/extensions/install", {
          body: { manifest, files },
        });
        expectStatus(installed, [200], "install changed package");
        const version = asRecord(asRecord(installed.json).extension).version;
        expectStatus(
          await f.api("POST", `/api/extensions/${meta.digest.id}/activate-version`, {
            body: { version },
          }),
          [200],
          "activate changed package",
        );
        const schedule = f.db.get<Row>(
          sql`SELECT * FROM scheduled_tasks WHERE id = ${assetId(meta, "schedule")}`,
        )!;
        expect(
          schedule.description === schedules[0]!.description &&
            schedule.cronExpression === "17 6 * * *" &&
            schedule.timezone === "Europe/Madrid",
          "package update changed operator timing or missed content",
        );
        const input = () =>
          JSON.parse(
            asString(
              f.db.get<Row>(sql`SELECT input FROM workflows WHERE id = ${workflowId}`)?.input,
              "workflow input",
            ),
          );
        expect(
          stable(input()) ===
            stable({ operator: "preserved", override: "operator", added: "first-default" }),
          "workflow update lost operator input or omitted a new default",
        );
        const secondFiles = {
          ...files,
          "hooks.ts": files["hooks.ts"]!.replace('version: "2.0.0"', 'version: "2.1.0"'),
          "workflows/report.yaml": JSON.stringify({
            name: "task-digest-report",
            description: "Package workflow",
            definition,
            input: {
              override: "another-package-default",
              added: "changed-package-default",
              second: "second-default",
            },
          }),
        };
        const second = await f.api("POST", "/api/extensions/install", {
          body: { manifest: { ...manifest, version: "2.1.0" }, files: secondFiles },
        });
        expectStatus(second, [200], "install input-only default change");
        expectStatus(
          await f.api("POST", `/api/extensions/${meta.digest.id}/activate-version`, {
            body: { version: asRecord(asRecord(second.json).extension).version },
          }),
          [200],
          "activate input-only default change",
        );
        expect(
          stable(input()) ===
            stable({
              operator: "preserved",
              override: "operator",
              added: "first-default",
              second: "second-default",
            }),
          "input-only update lost existing keys or omitted a new key",
        );
        expect(
          stable(
            JSON.parse(
              asString(
                f.db.get<Row>(sql`SELECT definition FROM workflows WHERE id = ${workflowId}`)
                  ?.definition,
                "workflow definition",
              ),
            ),
          ) === stable(definition),
          "input-only update changed the definition",
        );
        for (const action of ["disable", "enable"]) {
          expectStatus(
            await f.api("POST", `/api/extensions/${meta.digest.id}/${action}`),
            [200],
            `${action} upgraded package`,
          );
          expect(
            f.db.get<{ source: string }>(
              sql`SELECT source FROM scripts WHERE id = ${assetId(meta, "script")}`,
            )?.source === meta.digest.editedSource,
            "package lifecycle rewrote the replacement",
          );
        }
        expectStatus(
          await f.api("POST", `/api/extensions/${meta.digest.id}/disable`),
          [200],
          "disable upgraded package before uninstall",
        );
        expectStatus(
          await f.api("DELETE", `/api/extensions/${meta.digest.id}`),
          [200],
          "uninstall upgraded package",
        );
        expect(
          f.db.get<{ source: string }>(
            sql`SELECT source FROM scripts WHERE id = ${assetId(meta, "script")}`,
          )?.source === meta.digest.editedSource,
          "uninstall deleted the replacement",
        );
        expect(
          !f.db.get(sql`SELECT id FROM extension_assets WHERE "extensionId" = ${meta.digest.id}`),
          "uninstall retained replacement tracking",
        );
      });
      await check("replacement rename, deletion and same-name recreation", async () => {
        const extensionId = meta.cases.unverified!.extensionId!;
        const replacement = tracked(f.db, extensionId).find((row) => row.kind === "workflow")!;
        const id = asString(replacement.assetId, "replacement workflow");
        const originalName = asString(replacement.name, "replacement reservation");
        await f.restart({
          offline: [sql`UPDATE workflows SET name = 'renamed-historical-copy' WHERE id = ${id}`],
        });
        const detail = await f.api("GET", `/api/extensions/${extensionId}`);
        const install = async (version: string, drop = false) => {
          const manifest = structuredClone(asRecord(asRecord(detail.json).manifest));
          manifest.version = version;
          const files = { ...asRecord(asRecord(detail.json).files) } as Record<string, string>;
          files["hooks.ts"] = files["hooks.ts"]!.replace(
            'version: "1.0.0"',
            `version: "${version}"`,
          );
          if (drop) {
            delete asRecord(manifest.assets).workflows;
            delete files["workflows/report.yaml"];
          }
          const response = await f.api("POST", "/api/extensions/install", {
            body: { manifest, files },
          });
          expectStatus(response, [200], "upgrade replacement reservation");
          expectStatus(
            await f.api("POST", `/api/extensions/${extensionId}/activate-version`, {
              body: { version: asRecord(asRecord(response.json).extension).version },
            }),
            [200],
            "activate replacement reservation upgrade",
          );
        };
        await install("1.1.0");
        expect(
          tracked(f.db, extensionId).some(
            (row) => row.assetId === id && row.name === originalName && row.state === "replaced",
          ),
          "rename discarded the original reservation",
        );
        expect(
          !f.db.get(sql`SELECT id FROM workflows WHERE name = ${originalName}`),
          "upgrade recreated a renamed replacement",
        );
        expectStatus(
          await f.api("DELETE", `/api/workflows/${id}`),
          [204],
          "delete independent replacement",
        );
        await install("1.2.0");
        expect(
          !f.db.get(sql`SELECT id FROM workflows WHERE name = ${originalName}`),
          "upgrade recreated a deleted replacement",
        );
        const created = await f.api("POST", "/api/workflows", {
          body: {
            name: originalName,
            description: "Independent same-name workflow",
            definition: {
              nodes: [{ id: "wait", type: "wait", config: { mode: "time", durationMs: 1 } }],
            },
            enabled: false,
          },
        });
        expectStatus(created, [201], "create independent same-name replacement");
        const newId = asString(
          asRecord(created.json).id ?? asRecord(asRecord(created.json).workflow).id,
          "recreated workflow",
        );
        await install("1.3.0");
        expect(
          newId !== id &&
            tracked(f.db, extensionId).find((row) => row.kind === "workflow")?.assetId === id,
          "same-name row inherited replacement ownership",
        );
        await install("1.4.0", true);
        expect(
          !tracked(f.db, extensionId).some((row) => row.kind === "workflow"),
          "dropped package name retained a replacement reservation",
        );
        expect(
          f.db.get(sql`SELECT id FROM workflows WHERE id = ${newId}`),
          "dropping a replacement deleted the user row",
        );
      });
      await check("later content drift becomes an independent replacement", async () => {
        const row = tracked(f.db, meta.controlId).find((item) => item.kind === "script")!;
        const drift = "export default async function run() { return { unexpectedDrift: true }; }";
        await f.restart({
          offline: [sql`UPDATE scripts SET source = ${drift} WHERE id = ${row.assetId}`],
        });
        const detail = asRecord((await f.api("GET", `/api/extensions/${meta.controlId}`)).json);
        const manifest = { ...asRecord(detail.manifest), version: "1.1.0" };
        const files = { ...asRecord(detail.files) } as Record<string, string>;
        files["hooks.ts"] = files["hooks.ts"]!.replace('version: "1.0.0"', 'version: "1.1.0"');
        const installed = await f.api("POST", "/api/extensions/install", {
          body: { manifest, files },
        });
        expectStatus(installed, [200], "install after unexpected drift");
        expectStatus(
          await f.api("POST", `/api/extensions/${meta.controlId}/activate-version`, {
            body: { version: asRecord(asRecord(installed.json).extension).version },
          }),
          [200],
          "activate after unexpected drift",
        );
        expect(
          f.db.get<Row>(sql`SELECT source FROM scripts WHERE id = ${row.assetId}`)?.source ===
            drift,
          "automatic update overwrote unexpected content drift",
        );
        expect(
          f.db.get<Row>(sql`SELECT state FROM extension_assets WHERE id = ${row.id}`)?.state ===
            "replaced",
          "unexpected drift retained managed ownership",
        );
      });
      await check("temporary blocker cleanup retry", async () => {
        const id = meta.cases["disabled-schedule"]!.agentId;
        expect(identity(f.db, id), "temporary blocker disappeared before removal");
        expectStatus(
          await f.api("DELETE", `/api/schedules/${meta.blockerScheduleId}`),
          [200],
          "remove temporary disabled schedule",
        );
        await f.restart();
        expect(
          !identity(f.db, id) && archives(f.db, id).length === 1 && marker(f.db) === "complete",
          "marker suppressed cleanup after blocker removal",
        );
      });
    } finally {
      await f.stop();
    }

    await check("edited legacy identity preserves the whole extension until repair", async () => {
      const skill = assetId(meta, "skill");
      const editedDescription = "Operator-edited historical extension description";
      let hashes = "";
      let description = "";
      const review = await ctx.startFixtureSut(
        source,
        {
          ...ctx.llm.env,
          SEED_SCRIPTS_ENABLED: "false",
          SEED_SCHEDULES_ENABLED: "false",
          SEED_WORKFLOWS_ENABLED: "false",
        },
        {
          offline: () => [
            sql`CREATE TABLE e2e_ext_identity_restore (id TEXT PRIMARY KEY, description TEXT)`,
            sql`INSERT INTO e2e_ext_identity_restore SELECT id, description FROM agents WHERE id = ${meta.digest.agentId}`,
            sql`UPDATE agents SET description = ${editedDescription} WHERE id = ${meta.digest.agentId}`,
          ],
          beforeStart(db) {
            hashes = stable(
              originalHashRows(db).filter((row) => row.extensionId === meta.digest.id),
            );
            description = asString(
              db.get<Row>("SELECT description FROM e2e_ext_identity_restore")?.description,
              "released legacy description",
            );
            expect(
              !marker(db) && identity(db, meta.digest.agentId)?.description === editedDescription,
              "edited legacy fixture did not preserve the pre-conversion boundary",
            );
            expect(
              db.get<Row>(sql`SELECT "ownerAgentId" FROM skills WHERE id = ${skill}`)
                ?.ownerAgentId === meta.digest.agentId,
              "edited legacy fixture lacks its original skill owner",
            );
          },
        },
      );
      try {
        expect(marker(review.db) === "complete", "review case did not complete the global marker");
        expect(
          stable(
            originalHashRows(review.db).filter((row) => row.extensionId === meta.digest.id),
          ) === hashes,
          "identity review changed a tracking hash or tracking relationship",
        );
        expect(
          review.db.get<Row>(sql`SELECT "ownerAgentId" FROM skills WHERE id = ${skill}`)
            ?.ownerAgentId === meta.digest.agentId &&
            review.db.get<Row>(sql`SELECT "agentId" FROM extensions WHERE id = ${meta.digest.id}`)
              ?.agentId === meta.digest.agentId &&
            identity(review.db, meta.digest.agentId)?.description === editedDescription,
          "identity review changed the skill owner, legacy link or edited description",
        );
        expect(
          !review.db.get(
            sql`SELECT id FROM extension_identity_retirements WHERE id = ${meta.digest.agentId}`,
          ),
          "edited identity acquired retirement evidence",
        );
        expect(
          (await review.log()).includes(
            `extensionId=${meta.digest.id} reason=legacy_identity_requires_review extensionName=task-digest`,
          ),
          "committed identity review reason or extension name is missing",
        );
        await review.restart({
          offline: [
            sql`UPDATE agents SET description = (SELECT description FROM e2e_ext_identity_restore WHERE id = ${meta.digest.agentId}) WHERE id = ${meta.digest.agentId}`,
            sql`DROP TABLE e2e_ext_identity_restore`,
          ],
        });
        expect(
          marker(review.db) === "complete" &&
            review.db.get<Row>(sql`SELECT "agentId" FROM extensions WHERE id = ${meta.digest.id}`)
              ?.agentId === null &&
            review.db.get<Row>(sql`SELECT "ownerAgentId" FROM skills WHERE id = ${skill}`)
              ?.ownerAgentId === null,
          "repair did not retry identity conversion through the completed marker",
        );
        const rows = tracked(review.db, meta.digest.id);
        expect(
          rows.length === meta.digest.assets.length &&
            rows.every(
              (row) =>
                row.assetId === meta.digest.assets.find((old) => old.kind === row.kind)?.assetId &&
                row.state === (row.kind === "script" ? "replaced" : "managed"),
            ) &&
            stable(
              originalHashRows(review.db).filter((row) => row.extensionId === meta.digest.id),
            ) !== hashes,
          "repair did not convert every asset with its original ID and ownership decision",
        );
        expect(
          (await review.log()).includes("[extensions] Asset hash upgrade: managed=") &&
            !(await review.log()).includes(
              `extensionId=${meta.digest.id} reason=legacy_identity_requires_review`,
            ),
          "repair did not publish a committed conversion",
        );
        const agent = identity(review.db, meta.digest.agentId);
        expect(
          agent?.description === description ||
            archives(review.db, meta.digest.agentId).some((row) =>
              String(row.snapshot_json).includes(description),
            ),
          "repair lost the restored released description",
        );
      } finally {
        await review.stop();
      }
    });

    // Simulate v2.19.4 skipping a schedule update after a cron edit. Keep the
    // original tracking row and its v1 hash while the older API selects v2.
    for (const invalidWorkflow of [false, true]) {
      const label = invalidWorkflow
        ? "isolate failed asset preflight"
        : "recover missed cron update";
      await check(label, async () => {
        const { id } = meta.digest;
        const manifest = structuredClone(meta.digest.manifest);
        const schedules = asRecord(manifest.assets).schedules as Row[];
        schedules[0]!.args = { hours: 48 };
        const files = { ...meta.digest.files };
        if (invalidWorkflow) {
          files["workflows/report.yaml"] = JSON.stringify({
            name: "task-digest-report",
            definition: { nodes: [{ id: "unsupported", type: "notify", config: {} }] },
          });
        }
        // Recreate the released writer's digest, before PostgreSQL reorders keys.
        const sortedFiles = Object.fromEntries(
          Object.entries(files).sort(([a], [b]) => a.localeCompare(b)),
        );
        const digest = new Bun.CryptoHasher("sha256")
          .update(JSON.stringify({ manifest, files: sortedFiles }))
          .digest("hex");
        // A text parameter sent directly to JSONB becomes a JSON string in Bun.SQL.
        const jsonColumn = (value: Row) =>
          ctx.db.engine === "postgres"
            ? sql`${JSON.stringify(value)}::text::jsonb`
            : sql`${JSON.stringify(value)}`;
        const variant = await ctx.startFixtureSut(
          source,
          {
            ...ctx.llm.env,
            SEED_SCRIPTS_ENABLED: "false",
            SEED_SCHEDULES_ENABLED: "false",
            SEED_WORKFLOWS_ENABLED: "false",
          },
          {
            offline: () => [
              sql`UPDATE extension_versions SET "manifestJson" = ${jsonColumn(manifest)}, "filesJson" = ${jsonColumn(files)}, "contentHash" = ${digest} WHERE "extensionId" = ${id} AND version = 2`,
              sql`UPDATE extensions SET "activeVersion" = 2, "manifestJson" = ${jsonColumn(manifest)}, "contentHash" = ${digest} WHERE id = ${id}`,
            ],
          },
        );
        try {
          const rows = tracked(variant.db, id);
          const state = (kind: string) => rows.find((row) => row.kind === kind)?.state;
          expect(
            state("schedule") === "managed" && state("skill") === "managed",
            "old schedule baseline or unrelated skill lost ownership",
          );
          expect(
            state("workflow") === (invalidWorkflow ? "replaced" : "managed"),
            "historical workflow ownership is incorrect",
          );
          expect(
            variant.db.get<Row>(sql`SELECT "agentId" FROM extensions WHERE id = ${id}`)?.agentId ===
              null,
            "failed preflight blocked the entire installation",
          );
          if (invalidWorkflow) {
            const variantLog = await variant.log();
            expect(
              variantLog.includes(
                `extensionId=${id} reason=legacy_preflight_requires_review extensionName=task-digest`,
              ) &&
                variantLog.includes(
                  `extensionId=${id} extensionName=task-digest kind=workflow assetId=${assetId(meta, "workflow")} name=task-digest-report state=replaced reason=unverified_baseline`,
                ),
              "missing preflight diagnostic or preserved workflow name",
            );
            expectStatus(
              await variant.api("POST", `/api/extensions/${id}/activate-version`, {
                body: { version: 2 },
              }),
              [400],
              "invalid package remains ineligible for activation",
            );
            return;
          }
          const scheduleId = assetId(meta, "schedule");
          const schedule = () =>
            variant.db.get<Row>(
              sql`SELECT "scriptArgs", "cronExpression" FROM scheduled_tasks WHERE id = ${scheduleId}`,
            )!;
          const hours = () =>
            asRecord(JSON.parse(asString(schedule().scriptArgs, "stored schedule arguments")))
              .hours;
          expect(hours() === 24, "conversion silently rewrote the frozen target");
          expectStatus(
            await variant.api("POST", `/api/extensions/${id}/activate-version`, {
              body: { version: 2 },
            }),
            [200],
            "reapply the active version after review",
          );
          expect(
            hours() === 48 && schedule().cronExpression === "17 6 * * *",
            "recovery must update arguments and preserve the original schedule ID and cron",
          );
        } finally {
          await variant.stop();
        }
      });
    }

    await check("conflicting state values remain in both namespaces", async () => {
      const state = meta.cases.state!;
      const conflict = await ctx.startFixtureSut(
        source,
        {
          ...ctx.llm.env,
          SEED_SCRIPTS_ENABLED: "false",
          SEED_SCHEDULES_ENABLED: "false",
          SEED_WORKFLOWS_ENABLED: "false",
        },
        {
          offline: () => [
            sql`INSERT INTO kv_entries (namespace, key, value, value_type, expires_at, created_at, updated_at) VALUES (${`extension:${state.extensionId}`}, 'ext:legacy-state:count', '99', 'integer', 4070908800001, 1234567001, 1234567998)`,
          ],
        },
      );
      try {
        const old = conflict.db.get<Row>(
          sql`SELECT * FROM kv_entries WHERE namespace = ${`task:agent:${state.agentId}`} AND key = 'ext:legacy-state:count'`,
        )!;
        const current = conflict.db.get<Row>(
          sql`SELECT * FROM kv_entries WHERE namespace = ${`extension:${state.extensionId}`} AND key = 'ext:legacy-state:count'`,
        )!;
        expect(
          old?.value === "7" &&
            current?.value === "99" &&
            old.updated_at === 1234567999 &&
            current.updated_at === 1234567998,
          "state conflict overwrote a value or timestamp",
        );
        const conflictLog = await conflict.log();
        expect(
          conflictLog.includes("stateConflicts=1") &&
            conflictLog.includes(
              `extensionId=${state.extensionId} extensionName=legacy-state stateConflicts=1 reason=legacy_state_conflict`,
            ),
          "state conflict diagnostic is missing extension details",
        );
      } finally {
        await conflict.stop();
      }
    });
    await check("missing originals never claim a reused name", async () => {
      const free = meta.legacyAssets.find(
        (row) => row.extensionId === meta.controlId && row.kind === "script",
      )!;
      const reused = meta.legacyAssets.find(
        (row) => row.extensionId === meta.cases.unverified!.extensionId && row.kind === "script",
      )!;
      const userId = crypto.randomUUID();
      const missing = await ctx.startFixtureSut(
        source,
        {
          ...ctx.llm.env,
          SEED_SCRIPTS_ENABLED: "false",
          SEED_SCHEDULES_ENABLED: "false",
          SEED_WORKFLOWS_ENABLED: "false",
        },
        {
          offline: () => [
            sql`DELETE FROM scripts WHERE id = ${free.assetId}`,
            sql`INSERT INTO scripts (id, name, scope, "scopeId", source, description, intent, "signatureJson", "contentHash", "fsMode") SELECT ${userId}, name || '-independent', scope, "scopeId", source, description, intent, "signatureJson", "contentHash", "fsMode" FROM scripts WHERE id = ${reused.assetId}`,
            sql`DELETE FROM scripts WHERE id = ${reused.assetId}`,
            sql`UPDATE scripts SET name = ${reused.name} WHERE id = ${userId}`,
          ],
          beforeStart(db) {
            expect(
              !marker(db) && !db.get(sql`SELECT id FROM scripts WHERE id = ${free.assetId}`),
              "missing-original fixture was already converted",
            );
            expect(
              db.get(sql`SELECT id FROM scripts WHERE id = ${userId} AND name = ${reused.name}`),
              "reused name does not identify a different live row",
            );
          },
        },
      );
      try {
        expect(
          !missing.db.get(sql`SELECT id FROM extension_assets WHERE id = ${free.id}`),
          "conversion retained a missing original with a free name",
        );
        const reservation = missing.db.get<Row>(
          sql`SELECT * FROM extension_assets WHERE id = ${reused.id}`,
        )!;
        expect(
          reservation.state === "replaced" && reservation.assetId === reused.assetId,
          "conversion claimed a reused name or changed its reservation",
        );
        expect(
          (await missing.log()).includes(
            `extensionId=${meta.cases.unverified!.extensionId} extensionName=legacy-unverified kind=script assetId=${reused.assetId} name=${reused.name} state=replaced reason=identity_or_scope_changed`,
          ),
          "reused-name replacement diagnostic omitted name or reason",
        );
        expectStatus(
          await missing.api(
            "POST",
            `/api/extensions/${meta.cases.unverified!.extensionId}/disable`,
          ),
          [200],
          "disable package with reused name",
        );
        expectStatus(
          await missing.api("DELETE", `/api/extensions/${meta.cases.unverified!.extensionId}`),
          [200],
          "uninstall package with reused name",
        );
        expect(
          missing.db.get(sql`SELECT id FROM scripts WHERE id = ${userId}`),
          "uninstall removed the independent same-name script",
        );
      } finally {
        await missing.stop();
      }
    });
    await check("imported unchanged asset reports imported_entity", async () => {
      const imported = meta.legacyAssets.find(
        (row) => row.extensionId === meta.controlId && row.kind === "script",
      )!;
      const at = "2026-12-01T10:00:00.000Z";
      const sut = await ctx.startFixtureSut(
        source,
        {
          ...ctx.llm.env,
          SEED_SCRIPTS_ENABLED: "false",
          SEED_SCHEDULES_ENABLED: "false",
          SEED_WORKFLOWS_ENABLED: "false",
        },
        {
          offline: () => [
            sql`INSERT INTO import_items ("sourceId", kind, "itemKey", "entityId", "createdAt", "updatedAt") VALUES ('historical-fixture-import', 'script', ${imported.name}, ${imported.assetId}, ${at}, ${at})`,
          ],
          beforeStart(db) {
            expect(!marker(db), "imported-entity fixture was already converted");
          },
        },
      );
      try {
        expect(
          tracked(sut.db, meta.controlId).find((row) => row.kind === "script")?.state ===
            "replaced",
          "imported entity retained managed ownership",
        );
        const log = await sut.log();
        expect(
          log.includes(
            `extensionId=${meta.controlId} extensionName=legacy-control kind=script assetId=${imported.assetId} name=${imported.name} state=replaced reason=imported_entity`,
          ),
          "imported entity did not report reason=imported_entity",
        );
        expect(
          !log.includes(
            `assetId=${imported.assetId} name=${imported.name} state=replaced reason=package_content_changed`,
          ),
          "imported unchanged entity misreported package_content_changed",
        );
      } finally {
        await sut.stop();
      }
    });
    await check(
      "conflicting tracked identities keep a never-enabled install for review until repair",
      async () => {
        const { extensionId, agentId, assets } = meta.neverEnabled;
        const twin = meta.cases.orphan!.agentId;
        const skillId = trackedAsset(assets, "skill");
        const scheduleId = trackedAsset(assets, "schedule");
        const sut = await ctx.startFixtureSut(
          source,
          {
            ...ctx.llm.env,
            SEED_SCRIPTS_ENABLED: "false",
            SEED_SCHEDULES_ENABLED: "false",
            SEED_WORKFLOWS_ENABLED: "false",
          },
          {
            // A second exact identity for the same name makes the tracked creator ambiguous.
            offline: () => [
              sql`UPDATE agents SET name = 'ext:legacy-never-enabled', description = 'System agent for extension legacy-never-enabled' WHERE id = ${twin}`,
              sql`UPDATE scheduled_tasks SET "createdByAgentId" = ${twin} WHERE id = ${scheduleId}`,
            ],
            beforeStart(db) {
              expect(!marker(db), "ambiguous identity fixture was already converted");
            },
          },
        );
        const retirement = (id: string) =>
          sut.db.get<Row>(
            sql`SELECT "extensionId", "convertedAt" FROM extension_identity_retirements WHERE id = ${id}`,
          );
        // Everything outside this installation and its two candidates.
        const others = () =>
          stable({
            agents: sut.db
              .query<Row>("SELECT id FROM agents ORDER BY id")
              .filter((row) => row.id !== agentId && row.id !== twin),
            evidence: sut.db
              .query<Row>(
                'SELECT id, "extensionId", "convertedAt", "defaultLinks" FROM extension_identity_retirements ORDER BY id',
              )
              .filter((row) => row.id !== agentId && row.id !== twin),
            extensions: sut.db.query<Row>(
              sql`SELECT id, "agentId", "activeVersion", enabled FROM extensions WHERE id <> ${extensionId} ORDER BY id`,
            ),
            assets: sut.db.query<Row>(
              sql`SELECT id, "assetId", "seededHash", state FROM extension_assets WHERE "extensionId" <> ${extensionId} ORDER BY id`,
            ),
          });
        const installation = () =>
          stable({
            extension: sut.db.get<Row>(
              sql`SELECT "agentId", "activeVersion", enabled FROM extensions WHERE id = ${extensionId}`,
            ),
            assets: tracked(sut.db, extensionId),
            skill: sut.db.get<Row>(
              sql`SELECT "ownerAgentId", "isEnabled" FROM skills WHERE id = ${skillId}`,
            ),
            schedule: sut.db.get<Row>(
              sql`SELECT "createdByAgentId", enabled FROM scheduled_tasks WHERE id = ${scheduleId}`,
            ),
            candidates: [agentId, twin].map((id) => [
              !!identity(sut.db, id),
              retirement(id),
              archives(sut.db, id).length,
            ]),
          });
        try {
          expect(
            (await sut.log()).includes(
              `extensionId=${extensionId} reason=legacy_identity_requires_review extensionName=legacy-never-enabled`,
            ),
            "ambiguous tracked identities did not require review",
          );
          expect(
            !sut.db.get(
              sql`SELECT id FROM extension_identity_retirements WHERE "extensionId" = ${extensionId}`,
            ),
            "ambiguous tracked identities converted an identity",
          );
          expect(
            stable(
              tracked(sut.db, extensionId).map((row) => [row.id, row.seededHash, row.state]),
            ) === stable(assets.map((row) => [row.id, row.seededHash, "managed"])) &&
              sut.db.get<Row>(sql`SELECT "ownerAgentId" FROM skills WHERE id = ${skillId}`)
                ?.ownerAgentId === agentId,
            "ambiguous tracked identities changed the installation",
          );
          expect(
            marker(sut.db) === "complete",
            "a blocked install held back the conversion marker",
          );
          expect(
            [agentId, twin].every((id) => !!identity(sut.db, id) && !retirement(id)),
            "a tracked candidate of a blocked install became a cleanup orphan",
          );
          // Execution and asset changes wait for the conversion, as for a linked legacy install.
          const blocked = installation();
          for (const [method, path] of [
            ["DELETE", `/api/extensions/${extensionId}`],
            ["POST", `/api/extensions/${extensionId}/enable`],
          ] as const) {
            const refused = await sut.api(method, path);
            expectStatus(refused, [400], `refuse ${method} ${path} before repair`);
            expect(
              String(asRecord(refused.json).error).includes("requires ownership conversion"),
              `${method} ${path} failed for another reason: ${refused.text.slice(0, 300)}`,
            );
          }
          expectStatus(
            await sut.api("POST", `/api/extensions/${extensionId}/disable`),
            [200],
            "disable a blocked install",
          );
          expect(installation() === blocked, "a lifecycle request changed the blocked install");
          const outside = others();
          // The documented repair: correct the evidence, then restart.
          await sut.restart({
            offline: [
              sql`UPDATE scheduled_tasks SET "createdByAgentId" = ${agentId} WHERE id = ${scheduleId}`,
            ],
          });
          const repaired = await sut.log();
          expect(
            !repaired.includes(
              `extensionId=${extensionId} reason=legacy_identity_requires_review`,
            ) && !repaired.includes("extensionName=legacy-never-enabled kind="),
            "the repaired install still required review or lost a pristine asset",
          );
          const evidence = retirement(agentId);
          expect(
            evidence?.extensionId === extensionId && !!evidence.convertedAt,
            "the restart after repair did not convert the tracked identity",
          );
          const rows = tracked(sut.db, extensionId);
          expect(
            rows.length === assets.length &&
              rows.every(
                (row) =>
                  row.state === "managed" && row.assetId === trackedAsset(assets, String(row.kind)),
              ) &&
              sut.db.get<Row>(sql`SELECT "ownerAgentId" FROM skills WHERE id = ${skillId}`)
                ?.ownerAgentId === null &&
              sut.db.get<Row>(
                sql`SELECT "createdByAgentId" FROM scheduled_tasks WHERE id = ${scheduleId}`,
              )?.createdByAgentId === null,
            "the converted install lost an asset or kept a legacy runtime reference",
          );
          // The twin no longer names a tracked asset. It is an ordinary uninstalled orphan.
          expect(
            retirement(twin)?.extensionId === null,
            "the untracked twin did not become an uninstalled orphan",
          );
          expect(
            others() === outside,
            "the restart after repair changed another identity or install",
          );
          const converted = installation();
          await sut.restart();
          expect(
            !(await sut.log()).includes(`extensionId=${extensionId}`),
            "an ordinary boot after the conversion reported the install again",
          );
          expect(
            installation() === converted && others() === outside,
            "an ordinary boot after the conversion changed state",
          );
        } finally {
          await sut.stop();
        }
      },
    );
    await check("diagnostic names are scrubbed and kept single-line", async () => {
      const disabled = meta.cases["disabled-schedule"]!;
      const unverified = meta.cases.unverified!;
      const unverifiedWorkflow = meta.legacyAssets.find(
        (row) => row.extensionId === unverified.extensionId && row.kind === "workflow",
      )!;
      const extSecret = "e2e-synthetic-ext-val-1234";
      const assetSecret = "e2e-synthetic-asset-val-5678";
      const unsafeExtName = `bad\nline\u2028\u009b31m API_KEY=${extSecret}`;
      const unsafeAssetName = `asset\u2029api_key='${assetSecret}'`;
      const sut = await ctx.startFixtureSut(
        source,
        {
          ...ctx.llm.env,
          SEED_SCRIPTS_ENABLED: "false",
          SEED_SCHEDULES_ENABLED: "false",
          SEED_WORKFLOWS_ENABLED: "false",
        },
        {
          offline: () => [
            sql`UPDATE extensions SET name = ${unsafeExtName} WHERE id = ${disabled.extensionId}`,
            sql`UPDATE agents SET name = ${`ext:${unsafeExtName}`}, description = ${`System agent for extension ${unsafeExtName}`} WHERE id = ${disabled.agentId}`,
            sql`UPDATE extension_assets SET name = ${unsafeAssetName} WHERE id = ${unverifiedWorkflow.id}`,
            // Make the startup load fail, so the loader warning must render the unsafe name.
            sql`UPDATE extension_versions SET "contentHash" = 'e2e-unverifiable-digest' WHERE "extensionId" = ${disabled.extensionId}`,
          ],
          beforeStart(db) {
            expect(!marker(db), "log-safety fixture was already converted");
          },
        },
      );
      try {
        const log = await sut.log();
        expect(
          !log.includes(extSecret) && !log.includes(assetSecret),
          "diagnostic log leaked a secret embedded in an extension or asset name",
        );
        const lines = log.split("\n");
        const replacedLine = lines.find(
          (line) =>
            line.includes("[extensions] Asset hash upgrade:") &&
            line.includes(`assetId=${unverifiedWorkflow.assetId}`),
        );
        const deferredLine = lines.find(
          (line) =>
            line.includes("[extensions] Legacy cleanup deferred:") &&
            line.includes(`agentId=${disabled.agentId}`),
        );
        const hasUnsafeControl = (line: string) => /[\p{Cc}\u2028\u2029]/u.test(line);
        expect(
          Boolean(replacedLine) &&
            !hasUnsafeControl(replacedLine!) &&
            replacedLine!.includes(
              `name="asset\\u2029api_key='[REDACTED:api_key]'" state=replaced reason=identity_or_scope_changed`,
            ),
          `replaced asset diagnostic was multiline or unredacted: ${replacedLine ?? "missing"}`,
        );
        expect(
          Boolean(deferredLine) &&
            !hasUnsafeControl(deferredLine!) &&
            deferredLine!.includes(
              `[extensions] Legacy cleanup deferred: live references require review (scheduled_tasks.targetAgentId) agentId=${disabled.agentId} extensionName="bad\\nline\\u2028\\u009b31m API_KEY=[REDACTED:API_KEY]"`,
            ),
          `deferred cleanup warning was multiline or unredacted: ${deferredLine ?? "missing"}`,
        );
        const loaderLine = lines.find((line) => line.includes('[extensions] Load failed for "bad'));
        expect(
          !log.includes("bad\nline") &&
            Boolean(loaderLine) &&
            !hasUnsafeControl(loaderLine!) &&
            loaderLine!.includes(
              `[extensions] Load failed for "bad\\nline\\u2028\\u009b31m API_KEY=[REDACTED:API_KEY]": The extension snapshot digest cannot be verified`,
            ),
          `extension loader warning was multiline or unredacted: ${loaderLine ?? "missing"}`,
        );
      } finally {
        await sut.stop();
      }
    });
    await check("conflicting managed owners abort the whole conversion", async () => {
      const original = meta.legacyAssets.find(
        (row) => row.extensionId === meta.controlId && row.kind === "script",
      )!;
      const duplicateId = crypto.randomUUID();
      let hashes = "";
      const conflict = await ctx.startFixtureSut(
        source,
        {
          ...ctx.llm.env,
          SEED_SCRIPTS_ENABLED: "false",
          SEED_SCHEDULES_ENABLED: "false",
          SEED_WORKFLOWS_ENABLED: "false",
        },
        {
          allowBootFailure: true,
          offline: () => [
            sql`UPDATE extensions SET priority = -100 WHERE id = ${meta.controlId}`,
            sql`INSERT INTO extension_assets (id, "extensionId", kind, "assetId", name, "seededHash") VALUES (${duplicateId}, ${meta.cases.eligible!.extensionId}, 'script', ${original.assetId}, 'conflicting-historical-owner', ${original.seededHash})`,
          ],
          beforeStart(db) {
            hashes = stable(originalHashRows(db));
            expect(!marker(db), "conflicting-owner fixture already has a marker");
          },
        },
      );
      try {
        expect(
          conflict.startupError?.includes("conflicting managed owners"),
          "conflicting ownership did not abort startup",
        );
        expect(
          !marker(conflict.db) && stable(originalHashRows(conflict.db)) === hashes,
          "conflicting ownership committed a partial conversion",
        );
        expect(
          !conflict.db.get("SELECT 1 FROM extension_identity_retirements LIMIT 1"),
          "conflicting ownership committed identity evidence",
        );
        expect(
          !(await conflict.log()).includes("[extensions] Asset hash upgrade: managed="),
          "conflicting ownership published committed counts",
        );
        await conflict.restart({
          offline: [sql`DELETE FROM extension_assets WHERE id = ${duplicateId}`],
        });
        expect(
          marker(conflict.db) === "complete" &&
            tracked(conflict.db, meta.controlId).every((row) => row.state === "managed"),
          "repair did not permit a complete conversion",
        );
      } finally {
        await conflict.stop();
      }
    });
    if (failures.length) throw new Error(`Upgrade fixture checks failed:\n${failures.join("\n")}`);
  },
};
