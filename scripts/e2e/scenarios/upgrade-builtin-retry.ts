import { type Engine, type ReadOnlyDb, sql, sqlIdent } from "../db";
import { inventoryEnv } from "../fixtures/builtin-inventory";
import type { SeededMeta } from "../fixtures/make-seeded-db";
import { asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { FixtureSut, Scenario, ScenarioContext } from "../run";
import { createAssignedTask } from "./core-helpers";
import { expectRunOk, runScript } from "./script-helpers";

// Each trigger interrupts a different entry. A failed transaction must leave no progress marker.
const faults = [
  {
    name: "builtin_after_parent",
    table: "extensions",
    group: "swarm-reports",
    when: sql`NEW.name = 'swarm-reports'`,
  },
  {
    name: "builtin_after_first_link",
    table: "extension_assets",
    group: "swarm-dev-workflow",
    when: sql`NEW."extensionId" = (SELECT id FROM extensions WHERE name = 'swarm-dev-workflow')`,
  },
  {
    name: "builtin_before_commit",
    table: "seed_state",
    group: "swarm-core",
    when: sql`NEW.kind = 'maintenance'
      AND NEW.key = (SELECT 'builtin-install-v1:' || id FROM extensions WHERE name = 'swarm-core')
      AND EXISTS (SELECT 1 FROM scripts s JOIN seed_state old_seed ON old_seed.key = s.name
        WHERE s.name = 'wait-for-task' AND s.scope = 'global' AND old_seed.kind = 'script'
          AND s."contentHash" <> old_seed."seededHash")`,
  },
];
function faultTriggers(engine: Engine, drop = false) {
  return faults.flatMap((fault) => {
    const trigger = sqlIdent(fault.name);
    const table = sqlIdent(fault.table);
    if (engine === "sqlite")
      return drop
        ? [sql`DROP TRIGGER ${trigger}`]
        : [
            sql`CREATE TRIGGER ${trigger} AFTER INSERT ON ${table}
          WHEN ${fault.when} BEGIN SELECT RAISE(ABORT, 'interrupted built-in upgrade'); END`,
          ];
    return drop
      ? [sql`DROP TRIGGER ${trigger} ON ${table}`, sql`DROP FUNCTION ${trigger}()`]
      : [
          sql`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN IF ${fault.when} THEN RAISE EXCEPTION 'interrupted built-in upgrade';
            END IF; RETURN NEW; END $$`,
          sql`CREATE TRIGGER ${trigger} AFTER INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION ${trigger}()`,
        ];
  });
}

// Use the original legacy serialization for a skill with one bundled file.
const retiredFile = "fixtures/retired.txt";
function retiredSkills(meta: Record<string, unknown>) {
  const agentId = String(meta.worker);
  const date = "2026-01-02T00:00:00.000Z";
  return ["wts-expert", "questioning", "qa", "tdd-planning"].flatMap((name) => {
    const content = `---\nname: ${name}\ndescription: Retired fixture\n---\n\nOriginal instructions.\n`;
    const id = crypto.randomUUID();
    const hash = new Bun.CryptoHasher("sha256")
      .update(`${content}\n\n# seed:systemDefault=0\n# seed:files\n${retiredFile}\n${name}\n`)
      .digest("hex");
    return [
      sql`INSERT INTO skills (id,name,description,content,scope,"isComplex","isEnabled","createdAt","lastUpdatedAt")
        VALUES (${id},${name},${name === "questioning" ? "Operator description" : "Retired fixture"},
          ${name === "qa" ? `${content}Edited instructions.` : content}, 'swarm', TRUE, ${name !== "tdd-planning"},${date},${date})`,
      sql`INSERT INTO skill_files (id,"skillId",path,content,size,"createdAt","lastUpdatedAt")
        VALUES (${crypto.randomUUID()},${id},${retiredFile},${name},${name.length},${date},${date})`,
      sql`INSERT INTO agent_skills (id,"agentId","skillId","installedAt")
        VALUES (${crypto.randomUUID()},${agentId},${id},${date})`,
      sql`INSERT INTO seed_state (kind,key,"seededHash") VALUES ('skill',${name},${hash})`,
    ];
  });
}

function waitScript(db: ReadOnlyDb) {
  const row = db.get<{ id: string; source: string; description: string; version: number }>(
    "SELECT id,source,description,version FROM scripts WHERE name='wait-for-task' AND scope='global'",
  );
  expect(row, "historical script is missing");
  return row;
}
const marker = (db: ReadOnlyDb) =>
  db.get(
    "SELECT 1 FROM seed_state WHERE kind='maintenance' AND key='builtin-extensions-adopted-v1' AND \"seededHash\"='complete'",
  );
const snapshot = (db: ReadOnlyDb) =>
  JSON.stringify({
    parents: db.query(
      'SELECT id, name, version, "activeVersion", enabled, "updatedAt" FROM extensions WHERE source=\'builtin\' ORDER BY name',
    ),
    owners: db.query(
      'SELECT id, kind, name, "assetId", state, "seededHash" FROM extension_assets ORDER BY id',
    ),
    progress: db.query("SELECT * FROM seed_state WHERE key LIKE 'builtin-%' ORDER BY key"),
    script: waitScript(db),
  });

// A replacement keeps its identity after a rename. A new row that takes the
// legacy name is independent even while the old seed record remains for rollback.
async function checkWorkflowScan(
  parent: ScenarioContext,
  fixture: FixtureSut,
  env: Record<string, string>,
) {
  const meta = fixture.meta as unknown as SeededMeta;
  const managed = meta.cases["workflow-input"]!.id;
  const replacement = meta.cases["workflow-definition"]!.id;
  const independent = meta.cases["workflow-manual"]!.id;
  const at = new Date().toISOString();
  await fixture.restart({
    env,
    offline: [
      sql`UPDATE workflows SET name='local-drain-loop' WHERE id=${replacement}`,
      sql`UPDATE workflows SET name='linear-drain-loop' WHERE id=${independent}`,
      ...[managed, replacement, independent].map(
        (id) => sql`INSERT INTO workflow_runs (id,"workflowId",status,"startedAt","finishedAt")
      VALUES (${crypto.randomUUID()},${id},'completed',${at},${at})`,
      ),
    ],
  });
  const ctx = { ...parent, ...fixture };
  const taskId = await createAssignedTask(
    ctx,
    meta.worker,
    "Check ralph loop, operator workflow description, local drain loop and linear drain loop",
  );
  const run = await runScript(ctx, meta.installer, {
    name: "workflow-suggest-scan",
    scope: "global",
    args: { taskId },
  });
  expectRunOk(run, "Scan after built-in adoption");
  const matches = asRecords(run.result, "workflows");
  for (const id of [managed, replacement, independent]) {
    const match = matches.find((item) => item.id === id);
    expect(match?.seeded === (id !== independent), `Incorrect seeded flag for ${id}`);
  }
  const maturity = asRecord(asRecord(run.result).maturity);
  expect(
    maturity.userWorkflows7d === 1 && maturity.userRuns7d === 1,
    "Maturity must count only the independent workflow",
  );
}

type ExpectedDefaultLink = {
  id: string;
  agentId: string;
  skillId: string;
  installedAt: string;
  verified: boolean;
};

function expectCreationEvidence(
  raw: string,
  expectedAt: string,
  expectedLinks: readonly ExpectedDefaultLink[],
  label: string,
) {
  const evidence = asRecord(JSON.parse(asString(raw, `${label} creation evidence`)));
  expect(
    evidence.format === 1 &&
      evidence.agentCreatedAt === expectedAt &&
      evidence.joinedAt === expectedAt,
    `${label} creation evidence timestamps do not match`,
  );
  const links = asRecords(evidence, "links");
  expect(
    links.length === expectedLinks.length,
    `${label} creation evidence link count does not match`,
  );
  for (const expected of expectedLinks) {
    const link = links.find((row) => row.id === expected.id);
    expect(
      link &&
        link.agentId === expected.agentId &&
        link.skillId === expected.skillId &&
        link.installedAt === expected.installedAt &&
        Number(link.isActive) === 1 &&
        link.verified === expected.verified,
      `${label} creation evidence mismatch for skill ${expected.skillId}`,
    );
  }
}

// Emulate a rollback to v2.19.4 attaching legacy ext: agents to built-in
// extensions, changing one managed script, and deleting one managed swarm skill
// while an unrelated same-name personal skill exists. Restarting the current
// release must keep unaffected managed assets managed, preserve the changed
// copy as replaced, recreate the deleted swarm skill without touching the
// personal copy, clear parent agentId, retire the verified agent once (with
// real default links both with and without a legacy seed_state record), and
// leave a postdated-ownership control inert with unverified evidence.
async function checkRollbackLegacyIdentity(fixture: FixtureSut, env: Record<string, string>) {
  const { db } = fixture;
  const meta = fixture.meta as unknown as SeededMeta;
  const group = "swarm-github";
  const parent = db.get<{ id: string; agentId: string | null }>(
    sql`SELECT id, "agentId" FROM extensions WHERE name = ${group} AND source = 'builtin'`,
  );
  expect(parent && parent.agentId === null, `Missing clean built-in parent ${group}`);

  const controlGroup = "swarm-dev-workflow";
  const controlParent = db.get<{ id: string; agentId: string | null }>(
    sql`SELECT id, "agentId" FROM extensions WHERE name = ${controlGroup} AND source = 'builtin'`,
  );
  expect(
    controlParent && controlParent.agentId === null,
    `Missing clean built-in parent ${controlGroup}`,
  );

  const beforeAssets = db.query<{
    id: string;
    kind: string;
    name: string;
    assetId: string;
    state: string;
    seededHash: string;
  }>(
    sql`SELECT id, kind, name, "assetId", state, "seededHash" FROM extension_assets WHERE "extensionId" = ${parent.id} ORDER BY kind, name`,
  );
  const managed = beforeAssets.filter((row) => row.state === "managed");
  const preReplaced = beforeAssets.filter((row) => row.state === "replaced");
  const changed = managed.find((row) => row.kind === "script");
  const deletedSkill = managed.find((row) => row.kind === "skill");
  const unaffected = managed.filter((row) => row.id !== changed?.id && row.id !== deletedSkill?.id);
  expect(
    changed &&
      deletedSkill &&
      unaffected.length > 0 &&
      beforeAssets.length === managed.length + preReplaced.length &&
      ["script", "workflow", "schedule", "skill"].every((kind) =>
        unaffected.some((row) => row.kind === kind),
      ),
    `Expected ${group} to have a managed script, deleted skill target, and unaffected managed assets of all kinds`,
  );

  const originalSkill = db.get<{
    id: string;
    name: string;
    description: string;
    content: string;
    scope: string;
    ownerAgentId: string | null;
    isComplex: number | boolean;
    isEnabled: number | boolean;
    systemDefault: number | boolean;
    userInvocable: number | boolean;
  }>(
    sql`SELECT id, name, description, content, scope, "ownerAgentId", "isComplex", "isEnabled", "systemDefault", "userInvocable"
      FROM skills WHERE id = ${deletedSkill.assetId}`,
  );
  expect(
    originalSkill && originalSkill.scope === "swarm" && originalSkill.ownerAgentId === null,
    `Missing managed swarm skill ${deletedSkill.name} before rollback`,
  );
  const originalSkillFiles = db.query<{ path: string; content: string }>(
    sql`SELECT path, content FROM skill_files WHERE "skillId" = ${deletedSkill.assetId} ORDER BY path`,
  );

  const defaultSkills = db.query<{
    id: string;
    name: string;
    createdAt: string;
    lastUpdatedAt: string;
    assetCreatedAt: string;
    assetUpdatedAt: string;
  }>(
    sql`SELECT s.id, s.name, s."createdAt", s."lastUpdatedAt",
        a."createdAt" AS "assetCreatedAt", a."updatedAt" AS "assetUpdatedAt"
      FROM skills s
      JOIN extension_assets a ON a.kind = 'skill' AND a."assetId" = s.id AND a.state = 'managed'
      JOIN extensions e ON e.id = a."extensionId" AND e.source = 'builtin'
      WHERE s.name IN ('swarm-docs', 'swarm-extensions')
        AND s.scope = 'swarm'
        AND s."ownerAgentId" IS NULL
        AND s."systemDefault"
      ORDER BY s.name`,
  );
  const keptDefaultName = "swarm-docs";
  const freshDefaultName = "swarm-extensions";
  const freshSkill = defaultSkills.find((row) => row.name === freshDefaultName);
  expect(
    defaultSkills.length === 2 &&
      freshSkill &&
      defaultSkills.some((row) => row.name === keptDefaultName),
    "Missing managed default skills swarm-docs and swarm-extensions",
  );
  const defaultSeeds = db.query<{ key: string; seededAt: string }>(
    "SELECT key, \"seededAt\" FROM seed_state WHERE kind = 'skill' AND key IN ('swarm-docs', 'swarm-extensions') ORDER BY key",
  );
  expect(
    defaultSeeds.length === 2,
    "Expected legacy seed_state rows for swarm-docs and swarm-extensions",
  );

  const latestDefaultMs = Math.max(
    ...defaultSkills.flatMap((row) => [
      Date.parse(row.createdAt),
      Date.parse(row.lastUpdatedAt),
      Date.parse(row.assetCreatedAt),
      Date.parse(row.assetUpdatedAt),
    ]),
    ...defaultSeeds.map((row) => Date.parse(row.seededAt)),
  );
  expect(Number.isFinite(latestDefaultMs), "Invalid default skill timestamp");
  const at = new Date(Math.max(Date.now(), latestDefaultMs + 1_000)).toISOString();

  const ownershipAt = Math.min(
    Date.parse(freshSkill.assetCreatedAt),
    Date.parse(freshSkill.assetUpdatedAt),
  );
  const skillCreatedMs = Date.parse(freshSkill.createdAt);
  expect(
    Number.isFinite(skillCreatedMs) && Number.isFinite(ownershipAt) && skillCreatedMs < ownershipAt,
    `Expected ${freshDefaultName} creation to predate its built-in ownership`,
  );
  const postdatedAt = new Date(Math.max(skillCreatedMs, ownershipAt - 1_000)).toISOString();

  const legacyAgentId = crypto.randomUUID();
  const legacyName = `ext:${group}`;
  const legacyDescription = `System agent for extension ${group}`;
  const legacyLinks: ExpectedDefaultLink[] = defaultSkills.map((skill) => ({
    id: crypto.randomUUID(),
    agentId: legacyAgentId,
    skillId: skill.id,
    installedAt: at,
    verified: true,
  }));

  const postdatedAgentId = crypto.randomUUID();
  const postdatedName = `ext:${controlGroup}`;
  const postdatedDescription = `System agent for extension ${controlGroup}`;
  const postdatedLink: ExpectedDefaultLink = {
    id: crypto.randomUUID(),
    agentId: postdatedAgentId,
    skillId: freshSkill.id,
    installedAt: postdatedAt,
    verified: false,
  };

  const editedSource =
    'export default async function run() { return { rollbackEdit: "preserved" }; }\n';
  const editedHash = new Bun.CryptoHasher("sha256").update(editedSource).digest("hex");

  const personalSkillId = crypto.randomUUID();
  const personalDescription = "Personal skill preserved across rollback";
  const personalContent = `---\nname: ${deletedSkill.name}\ndescription: ${personalDescription}\n---\n\nPersonal instructions.\n`;

  await fixture.restart({
    env,
    offline: [
      sql`DELETE FROM seed_state WHERE kind = 'skill' AND key = ${freshDefaultName}`,
      sql`INSERT INTO agents (id, name, "isLead", status, description, role, "maxTasks", "createdAt", "lastUpdatedAt")
        VALUES (${legacyAgentId}, ${legacyName}, ${false}, 'offline', ${legacyDescription}, 'extension', 0, ${at}, ${at})`,
      sql`INSERT INTO agent_log (id, "eventType", "agentId", "newValue", "createdAt")
        VALUES (${crypto.randomUUID()}, 'agent_joined', ${legacyAgentId}, 'offline', ${at})`,
      ...legacyLinks.map(
        (link) =>
          sql`INSERT INTO agent_skills (id, "agentId", "skillId", "isActive", "installedAt")
            VALUES (${link.id}, ${link.agentId}, ${link.skillId}, ${true}, ${link.installedAt})`,
      ),
      sql`UPDATE extensions SET "agentId" = ${legacyAgentId} WHERE id = ${parent.id}`,
      sql`UPDATE scripts SET source = ${editedSource}, "contentHash" = ${editedHash} WHERE id = ${changed.assetId}`,
      sql`DELETE FROM agent_skills WHERE "skillId" = ${deletedSkill.assetId}`,
      sql`DELETE FROM skill_files WHERE "skillId" = ${deletedSkill.assetId}`,
      sql`DELETE FROM skills WHERE id = ${deletedSkill.assetId}`,
      sql`INSERT INTO skills (id, name, description, content, type, scope, "ownerAgentId", "isComplex", "isEnabled", "systemDefault", "createdAt", "lastUpdatedAt")
        VALUES (${personalSkillId}, ${deletedSkill.name}, ${personalDescription}, ${personalContent}, 'personal', 'agent', ${meta.worker}, ${false}, ${true}, ${false}, ${at}, ${at})`,
      sql`INSERT INTO agents (id, name, "isLead", status, description, role, "maxTasks", "createdAt", "lastUpdatedAt")
        VALUES (${postdatedAgentId}, ${postdatedName}, ${false}, 'offline', ${postdatedDescription}, 'extension', 0, ${postdatedAt}, ${postdatedAt})`,
      sql`INSERT INTO agent_log (id, "eventType", "agentId", "newValue", "createdAt")
        VALUES (${crypto.randomUUID()}, 'agent_joined', ${postdatedAgentId}, 'offline', ${postdatedAt})`,
      sql`INSERT INTO agent_skills (id, "agentId", "skillId", "isActive", "installedAt")
        VALUES (${postdatedLink.id}, ${postdatedLink.agentId}, ${postdatedLink.skillId}, ${true}, ${postdatedLink.installedAt})`,
      sql`UPDATE extensions SET "agentId" = ${postdatedAgentId} WHERE id = ${controlParent.id}`,
    ],
  });

  const verify = async () => {
    const currentParent = db.get<{
      agentId: string | null;
      enabled: number | boolean;
      status: string;
      source: string;
    }>(sql`SELECT "agentId", enabled, status, source FROM extensions WHERE id = ${parent.id}`);
    expect(
      currentParent &&
        currentParent.agentId === null &&
        Boolean(currentParent.enabled) &&
        currentParent.status === "enabled" &&
        currentParent.source === "builtin",
      `Rollback recovery left ${group} in an unexpected parent state`,
    );

    const currentControlParent = db.get<{
      agentId: string | null;
      enabled: number | boolean;
      status: string;
      source: string;
    }>(
      sql`SELECT "agentId", enabled, status, source FROM extensions WHERE id = ${controlParent.id}`,
    );
    expect(
      currentControlParent &&
        currentControlParent.agentId === null &&
        Boolean(currentControlParent.enabled) &&
        currentControlParent.status === "enabled" &&
        currentControlParent.source === "builtin",
      `Rollback recovery left ${controlGroup} in an unexpected parent state`,
    );

    const afterAssets = db.query<{
      id: string;
      kind: string;
      name: string;
      assetId: string;
      state: string;
      seededHash: string;
    }>(
      sql`SELECT id, kind, name, "assetId", state, "seededHash" FROM extension_assets WHERE "extensionId" = ${parent.id} ORDER BY kind, name`,
    );
    expect(
      afterAssets.length === beforeAssets.length,
      `Rollback recovery changed tracked asset count on ${group}`,
    );
    for (const prior of unaffected) {
      const current = afterAssets.find((row) => row.id === prior.id);
      expect(
        current &&
          current.state === "managed" &&
          current.assetId === prior.assetId &&
          current.seededHash === prior.seededHash,
        `Unaffected managed ${prior.kind}/${prior.name} lost managed state after rollback`,
      );
    }
    for (const prior of preReplaced) {
      const current = afterAssets.find((row) => row.id === prior.id);
      expect(
        current && current.state === "replaced" && current.assetId === prior.assetId,
        `Existing replaced ${prior.kind}/${prior.name} changed state after rollback`,
      );
    }
    const replacedRow = afterAssets.find((row) => row.id === changed.id);
    expect(
      replacedRow && replacedRow.state === "replaced" && replacedRow.assetId === changed.assetId,
      `Changed ${changed.kind}/${changed.name} did not become a replacement`,
    );

    const script = db.get<{ source: string; contentHash: string }>(
      sql`SELECT source, "contentHash" FROM scripts WHERE id = ${changed.assetId}`,
    );
    expect(
      script?.source === editedSource && script.contentHash === editedHash,
      `Changed script ${changed.name} content was not preserved`,
    );

    const recreatedRow = afterAssets.find(
      (row) => row.kind === "skill" && row.name === deletedSkill.name,
    );
    expect(
      recreatedRow &&
        recreatedRow.state === "managed" &&
        recreatedRow.assetId !== deletedSkill.assetId &&
        recreatedRow.assetId !== personalSkillId &&
        recreatedRow.seededHash === deletedSkill.seededHash,
      `Deleted managed skill ${deletedSkill.name} was not recreated as a managed swarm skill`,
    );
    expect(
      !db.get(sql`SELECT id FROM skills WHERE id = ${deletedSkill.assetId}`),
      `Deleted skill id ${deletedSkill.assetId} unexpectedly reappeared`,
    );
    const recreatedSkill = db.get<{
      id: string;
      name: string;
      description: string;
      content: string;
      scope: string;
      ownerAgentId: string | null;
      isComplex: number | boolean;
      isEnabled: number | boolean;
      systemDefault: number | boolean;
      userInvocable: number | boolean;
    }>(
      sql`SELECT id, name, description, content, scope, "ownerAgentId", "isComplex", "isEnabled", "systemDefault", "userInvocable"
        FROM skills WHERE id = ${recreatedRow.assetId}`,
    );
    expect(
      recreatedSkill &&
        recreatedSkill.name === deletedSkill.name &&
        recreatedSkill.scope === "swarm" &&
        recreatedSkill.ownerAgentId === null &&
        recreatedSkill.description === originalSkill.description &&
        recreatedSkill.content === originalSkill.content &&
        Boolean(recreatedSkill.isComplex) === Boolean(originalSkill.isComplex) &&
        Boolean(recreatedSkill.isEnabled) &&
        Boolean(recreatedSkill.systemDefault) === Boolean(originalSkill.systemDefault) &&
        Boolean(recreatedSkill.userInvocable) === Boolean(originalSkill.userInvocable),
      `Recreated swarm skill ${deletedSkill.name} lost expected fields`,
    );
    const recreatedSkillFiles = db.query<{ path: string; content: string }>(
      sql`SELECT path, content FROM skill_files WHERE "skillId" = ${recreatedRow.assetId} ORDER BY path`,
    );
    expect(
      JSON.stringify(recreatedSkillFiles) === JSON.stringify(originalSkillFiles),
      `Recreated swarm skill ${deletedSkill.name} lost bundled files`,
    );

    const personalSkill = db.get<{
      id: string;
      name: string;
      description: string;
      content: string;
      type: string;
      scope: string;
      ownerAgentId: string | null;
      isComplex: number | boolean;
      isEnabled: number | boolean;
      systemDefault: number | boolean;
    }>(
      sql`SELECT id, name, description, content, type, scope, "ownerAgentId", "isComplex", "isEnabled", "systemDefault"
        FROM skills WHERE id = ${personalSkillId}`,
    );
    expect(
      personalSkill &&
        personalSkill.name === deletedSkill.name &&
        personalSkill.description === personalDescription &&
        personalSkill.content === personalContent &&
        personalSkill.type === "personal" &&
        personalSkill.scope === "agent" &&
        personalSkill.ownerAgentId === meta.worker &&
        !personalSkill.isComplex &&
        Boolean(personalSkill.isEnabled) &&
        !personalSkill.systemDefault &&
        !db.get(
          sql`SELECT id FROM extension_assets WHERE kind = 'skill' AND "assetId" = ${personalSkillId}`,
        ),
      `Unrelated personal skill ${deletedSkill.name} was modified or adopted during rollback`,
    );

    expect(
      !db.get(sql`SELECT 1 FROM seed_state WHERE kind = 'skill' AND key = ${freshDefaultName}`) &&
        db.get(sql`SELECT 1 FROM seed_state WHERE kind = 'skill' AND key = ${keptDefaultName}`),
      "Rollback fixture lost the expected fresh vs legacy seed_state split",
    );

    expect(
      !db.get(sql`SELECT id FROM agents WHERE id = ${legacyAgentId}`),
      "Verified eligible legacy built-in agent survived retirement",
    );
    expect(
      db.query(sql`SELECT id FROM agent_skills WHERE "agentId" = ${legacyAgentId}`).length === 0,
      "Retired legacy built-in agent kept agent_skills links",
    );
    const retirement = db.get<{
      extensionId: string | null;
      extensionName: string;
      convertedAt: string | null;
      defaultLinks: string;
      defaultCreationEvidence: string;
    }>(
      sql`SELECT "extensionId", "extensionName", "convertedAt", "defaultLinks", "defaultCreationEvidence"
        FROM extension_identity_retirements WHERE id = ${legacyAgentId}`,
    );
    expect(
      retirement &&
        retirement.extensionId === parent.id &&
        retirement.extensionName === group &&
        Boolean(retirement.convertedAt),
      "Missing completed retirement evidence for legacy built-in agent",
    );
    expectCreationEvidence(
      retirement.defaultCreationEvidence,
      at,
      legacyLinks,
      "Verified legacy built-in agent",
    );
    const archivedLinks = JSON.parse(
      asString(retirement.defaultLinks, "Archived legacy default links"),
    );
    expect(
      Array.isArray(archivedLinks) && archivedLinks.length === legacyLinks.length,
      "Archived legacy default links count does not match",
    );
    const archivedLinkRows = archivedLinks.map(asRecord);
    for (const expected of legacyLinks) {
      const link = archivedLinkRows.find((row) => row.id === expected.id);
      expect(
        link &&
          link.agentId === expected.agentId &&
          link.skillId === expected.skillId &&
          link.installedAt === expected.installedAt &&
          Number(link.isActive) === 1,
        `Archived legacy default link mismatch for skill ${expected.skillId}`,
      );
    }

    const history = db.query<{ id: string; snapshot_json: string }>(
      sql`SELECT id, snapshot_json FROM agent_history WHERE agent_id = ${legacyAgentId} AND actor_ref = 'system:extension-migration' AND event = 'deleted' ORDER BY id`,
    );
    expect(history.length === 1, "Verified legacy built-in agent was not retired exactly once");
    const archived = asRecord(
      JSON.parse(asString(history[0]!.snapshot_json, "Archived legacy built-in snapshot")),
    );
    expect(
      archived.id === legacyAgentId &&
        archived.name === legacyName &&
        archived.role === "extension" &&
        archived.description === legacyDescription &&
        Number(archived.isLead) === 0 &&
        Number(archived.maxTasks) === 0,
      "Archived legacy built-in agent snapshot lost its identity fields",
    );

    const blockedAgent = db.get<{
      id: string;
      name: string;
      role: string;
      status: string;
      isLead: number | boolean;
      maxTasks: number;
    }>(
      sql`SELECT id, name, role, status, "isLead", "maxTasks" FROM agents WHERE id = ${postdatedAgentId}`,
    );
    expect(
      blockedAgent &&
        blockedAgent.name === postdatedName &&
        blockedAgent.role === "extension" &&
        blockedAgent.status === "offline" &&
        !blockedAgent.isLead &&
        Number(blockedAgent.maxTasks) === 0,
      "Postdated-ownership control agent did not remain in agents",
    );
    const blockedLinks = db.query<{
      id: string;
      agentId: string;
      skillId: string;
      installedAt: string;
      isActive: number | boolean;
    }>(
      sql`SELECT id, "agentId", "skillId", "installedAt", "isActive" FROM agent_skills WHERE "agentId" = ${postdatedAgentId} ORDER BY id`,
    );
    expect(
      blockedLinks.length === 1 &&
        blockedLinks[0]!.id === postdatedLink.id &&
        blockedLinks[0]!.skillId === postdatedLink.skillId &&
        blockedLinks[0]!.installedAt === postdatedLink.installedAt &&
        Boolean(blockedLinks[0]!.isActive),
      "Postdated-ownership control agent lost its original skill link",
    );
    const blockedRetirement = db.get<{
      extensionId: string | null;
      extensionName: string;
      convertedAt: string | null;
      defaultLinks: string;
      defaultCreationEvidence: string;
    }>(
      sql`SELECT "extensionId", "extensionName", "convertedAt", "defaultLinks", "defaultCreationEvidence"
        FROM extension_identity_retirements WHERE id = ${postdatedAgentId}`,
    );
    expect(
      blockedRetirement &&
        blockedRetirement.extensionId === controlParent.id &&
        blockedRetirement.extensionName === controlGroup &&
        Boolean(blockedRetirement.convertedAt) &&
        blockedRetirement.defaultLinks === "[]",
      "Postdated-ownership control retirement record has unexpected state",
    );
    expectCreationEvidence(
      blockedRetirement.defaultCreationEvidence,
      postdatedAt,
      [postdatedLink],
      "Postdated-ownership control agent",
    );
    expect(
      db.query(
        sql`SELECT id FROM agent_history WHERE agent_id = ${postdatedAgentId} AND actor_ref = 'system:extension-migration' AND event = 'deleted'`,
      ).length === 0,
      "Postdated-ownership control agent was unexpectedly archived as deleted",
    );
    expectStatus(
      await fixture.api("GET", "/api/poll", { agentId: postdatedAgentId }),
      [403],
      "Deny postdated legacy extension identity dispatch",
    );

    return {
      historyId: history[0]!.id,
      recreatedSkillId: recreatedRow.assetId,
      retiredEvidence: retirement.defaultCreationEvidence,
      retiredLinks: retirement.defaultLinks,
      blockedEvidence: blockedRetirement.defaultCreationEvidence,
    };
  };

  const first = await verify();
  const settled = snapshot(db);
  await fixture.restart({ env });
  const second = await verify();
  expect(
    JSON.stringify(second) === JSON.stringify(first),
    "Second boot changed legacy retirement or rollback recovery evidence",
  );
  expect(snapshot(db) === settled, "Second boot after rollback recovery changed state");
}

async function checkFilteredRetirement(ctx: ScenarioContext) {
  const fixture = await ctx.startFixtureSut(
    "seeded-db",
    {
      ...inventoryEnv,
      SEED_SKILLS_ENABLED: "false",
    },
    { offline: retiredSkills },
  );
  try {
    const { db } = fixture;
    expect(
      !marker(db) && db.get("SELECT id FROM extensions WHERE name='swarm-core'"),
      "Missing partial adoption",
    );
    expect(
      db.get("SELECT id FROM skills WHERE name='wts-expert'") &&
        !db.get("SELECT id FROM extension_assets WHERE kind='skill'"),
      "A filtered skill was retired or classified",
    );
    // The global marker is absent. Existing workflow reservations must still
    // prevent the scan from treating a reused name as proof of seed ownership.
    await checkWorkflowScan(ctx, fixture, { SEED_SKILLS_ENABLED: "false" });
    expect(!marker(db), "The scan completed a filtered adoption");
    await fixture.restart({ env: { SEED_SKILLS_ENABLED: "true" } });
    expect(
      marker(db) &&
        !db.get("SELECT id FROM skills WHERE name='wts-expert'") &&
        db.get(
          "SELECT id FROM extension_assets WHERE kind='skill' AND name='questioning' AND state='replaced'",
        ),
      "Returning skills did not distinguish retirement from a replacement",
    );
  } finally {
    await fixture.stop();
  }
}

export const upgradeBuiltinRetry: Scenario = {
  name: "upgrade-builtin-retry",
  order: 174.991,
  async run(ctx) {
    await checkFilteredRetirement(ctx);
    const engine = ctx.db.engine;
    let original: ReturnType<typeof waitScript> | undefined;
    // SQLite migration 450 rebuilds extension_assets. Install triggers after schema
    // migration, before any package or adoption marker exists on either engine.
    const allKinds = {
      SEED_SCRIPTS_ENABLED: "true",
      SEED_SKILLS_ENABLED: "true",
      SEED_WORKFLOWS_ENABLED: "true",
      SEED_SCHEDULES_ENABLED: "true",
    };
    const fixture = await ctx.startFixtureSut(
      "seeded-db",
      {
        ...inventoryEnv,
        ...Object.fromEntries(Object.keys(allKinds).map((key) => [key, "false"])),
      },
      {
        offline: retiredSkills,
        beforeStart(db) {
          expect(db.engine === engine && !marker(db), "the candidate already ran on this database");
          original = waitScript(db);
        },
      },
    );
    try {
      const { db } = fixture;
      expect(!marker(db) && !db.get("SELECT id FROM extensions LIMIT 1"), "premature adoption");
      await fixture.restart({ offline: faultTriggers(engine), env: allKinds });
      const log = await fixture.log();
      expect(original && !marker(db), "a partial boot recorded global completion");
      for (const { group } of faults) {
        expect(
          log.includes(`[builtin:${group}] FAILED:`) &&
            !db.get(sql`SELECT id FROM extensions WHERE name=${group}`),
          `${group} did not roll back its parent. Failures: ${log
            .split("\n")
            .filter((line) => line.includes("FAILED:"))
            .join(", ")}`,
        );
      }
      expect(
        log.match(/interrupted built-in upgrade/g)?.length === faults.length,
        "an unrelated error prevented the intended interruption",
      );
      expect(
        JSON.stringify(waitScript(db)) === JSON.stringify(original),
        "an interrupted content update leaked",
      );
      expect(
        db.get("SELECT id FROM skills WHERE name='wts-expert'"),
        "a rollback lost the retired skill",
      );
      const completed = db.query<{ id: string; name: string; updatedAt: string }>(
        "SELECT id,name,\"updatedAt\" FROM extensions WHERE source='builtin' ORDER BY id",
      );
      expect(completed.length === 3, "independent groups did not commit");
      await fixture.restart({ offline: faultTriggers(engine, true), env: allKinds });
      expect(marker(db), "the retry left adoption incomplete");
      expect(
        db.query("SELECT id FROM extensions WHERE source='builtin'").length === 6,
        "unexpected built-in parent count",
      );
      for (const row of completed) {
        const restored = db.get<{ updatedAt: string }>(
          sql`SELECT "updatedAt" FROM extensions WHERE id=${row.id}`,
        );
        expect(restored?.updatedAt === row.updatedAt, `the retry rewrote ${row.name}`);
      }
      const updated = waitScript(db);
      expect(
        updated.id === original.id &&
          updated.source !== original.source &&
          updated.description !== original.description &&
          Number(updated.version) === Number(original.version) + 1,
        "the historical upgrade did not run exactly once",
      );
      expect(
        !db.get("SELECT id FROM skills WHERE name='wts-expert'"),
        "the verified retired skill survived",
      );
      expect(
        db.get(
          "SELECT 1 FROM skills WHERE name='questioning' AND description='Operator description' AND \"isEnabled\"",
        ) &&
          db.get(
            "SELECT 1 FROM skills WHERE name='qa' AND content LIKE '%Edited instructions.' AND \"isEnabled\"",
          ),
        "retirement changed an edited skill",
      );
      expect(
        db.get(`SELECT 1 FROM skills s JOIN extension_assets a ON s.id=a."assetId"
                 WHERE s.name='tdd-planning' AND NOT s."isEnabled" AND a.kind='skill' AND a.state='replaced'`),
        "retirement removed or enabled a disabled skill",
      );
      expect(
        db.query(
          "SELECT key FROM seed_state WHERE kind='skill' AND key IN ('wts-expert','questioning','qa','tdd-planning')",
        ).length === 4,
        "retirement lost legacy evidence",
      );
      expect(
        !db.get(
          "SELECT 1 FROM extension_assets WHERE state='managed' GROUP BY kind,\"assetId\" HAVING COUNT(*) > 1",
        ),
        "duplicate managed owner",
      );
      expect(
        db
          .query<{ content: string }>(
            sql`SELECT f.content FROM skill_files f WHERE f.path=${retiredFile} ORDER BY f.content`,
          )
          .map((row) => row.content)
          .join(",") === "qa,questioning,tdd-planning",
        "Retirement removed the wrong bundled files",
      );
      expect(
        !db.get(
          `SELECT 1 FROM agent_skills a LEFT JOIN skills s ON s.id=a."skillId" WHERE s.id IS NULL`,
        ) &&
          db.query(
            `SELECT s.id FROM agent_skills a JOIN skills s ON a."skillId"=s.id WHERE s.name IN ('qa','questioning','tdd-planning')`,
          ).length === 3,
        "Retirement left an orphan or removed a preserved subscription",
      );
      const after = snapshot(db);
      await fixture.restart({ env: allKinds });
      expect(snapshot(db) === after, "a completed upgrade changed on restart");
      await checkWorkflowScan(ctx, fixture, allKinds);
      await checkRollbackLegacyIdentity(fixture, allKinds);
    } finally {
      await fixture.stop();
    }
  },
};
