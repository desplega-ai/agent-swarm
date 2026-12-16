#!/usr/bin/env bun
// Capture the released installer on each engine. Candidate code never opens these databases.
// Usage: bun --no-env-file scripts/e2e/fixtures/make-ext-assets-db.ts <v2.19.4 archive> [sqlite|postgres|both]
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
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
  type SqlQuery,
  seedOfflineDb,
  sql,
} from "../db";
import { asRecord, asString, expect } from "../http";
import { minimalEnv, reservedPort } from "../sut";

const RELEASE = "95416efb85a19423772b095a3410f6c10d58c741";
const checkout = resolve(process.argv[2] ?? "");
const selected = process.argv[3] ?? "both";
if (!process.argv[2] || !["sqlite", "postgres", "both"].includes(selected))
  throw new Error("usage: make-ext-assets-db.ts <v2.19.4 archive> [sqlite|postgres|both]");

// An archive has no .git directory. Check the actual implementation against immutable release objects.
const sourceHashes: Record<string, string> = {};
for (const path of [
  "src/extensions/identity.ts",
  "src/extensions/lifecycle.ts",
  "src/be/extensions/assets.ts",
  "bun.lock",
]) {
  const expected = await Bun.$`git show ${`${RELEASE}:${path}`}`.arrayBuffer();
  const actual = await Bun.file(join(checkout, path)).arrayBuffer();
  const digest = (data: ArrayBuffer) => new Bun.CryptoHasher("sha256").update(data).digest("hex");
  expect(digest(actual) === digest(expected), `legacy source differs from release: ${path}`);
  sourceHashes[path] = digest(actual);
}

async function build(engine: Engine) {
  const dir = await mkdtemp(join(tmpdir(), "1a-3-fixture-build-"));
  const dbPath = join(dir, "legacy.sqlite");
  const url =
    engine === "postgres"
      ? await createPostgresDatabase(`ext_legacy_${crypto.randomUUID()}`)
      : undefined;
  const target: DbTarget = url ? { engine: "postgres", url } : { engine: "sqlite", path: dbPath };
  const secretsKey = randomBytes(32).toString("base64");
  const apiKey = randomBytes(24).toString("hex");
  const port = await reservedPort();
  await Bun.write(join(dir, "key"), secretsKey);
  const logPath = join(dir, "legacy.log");
  const writer = Bun.file(logPath).writer();
  const child = Bun.spawn(["bun", "--no-env-file", "--no-orphans", "run", "src/http.ts"], {
    cwd: checkout,
    env: {
      ...minimalEnv(),
      HOME: dir,
      PORT: String(port),
      API_KEY: apiKey,
      AGENT_SWARM_API_KEY: apiKey,
      DATABASE_PATH: dbPath,
      ...(url ? { DATABASE_URL: url } : {}),
      SECRETS_ENCRYPTION_KEY_FILE: join(dir, "key"),
      AGENT_FS_LOCAL_DIR: join(dir, "fs"),
      SWARM_WORKSPACE_DIR: join(dir, "workspace"),
      NODE_ENV: "test",
      DESPLEGA_TELEMETRY_ENV: "test",
      ANONYMIZED_TELEMETRY: "false",
      MULTI_RUNTIME_ENABLED: "false",
      EXTENSION_ALLOW_INLINE_INSTALL: "true",
      SLACK_DISABLE: "true",
      GITHUB_DISABLE: "true",
      LINEAR_DISABLE: "true",
      JIRA_DISABLE: "true",
      AGENTMAIL_DISABLE: "true",
      OAUTH_KEEPALIVE_DISABLE: "true",
      HEARTBEAT_CHECKLIST_DISABLE: "true",
      // The release reads only these names. The committed fixtures hold its full built-in catalog.
      SEED_SCRIPTS_ENABLED: "true",
      SEED_SCHEDULES_ENABLED: "true",
      SEED_WORKFLOWS_ENABLED: "true",
      SEED_SKILLS_ENABLED: "true",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const drain = async (stream: ReadableStream<Uint8Array>) => {
    for await (const chunk of stream) writer.write(chunk);
  };
  const drains = Promise.all([drain(child.stdout), drain(child.stderr)]).finally(() =>
    writer.end(),
  );
  const base = `http://127.0.0.1:${port}`;
  const api = async (method: string, path: string, body?: unknown, agentId?: string) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        ...(agentId ? { "X-Agent-ID": agentId } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    expect(response.ok, `legacy ${method} ${path}: ${response.status} ${text.slice(0, 1000)}`);
    return text ? asRecord(JSON.parse(text)) : {};
  };
  const db = openReadOnlyDb(target);
  try {
    let healthy = false;
    for (let attempt = 0; attempt < 240 && child.exitCode === null; attempt++) {
      healthy = await fetch(`${base}/health`)
        .then((r) => r.ok)
        .catch(() => false);
      if (healthy) break;
      await Bun.sleep(250);
    }
    if (!healthy) {
      writer.flush();
      throw new Error(
        `legacy ${engine} failed: ${(await Bun.file(logPath).text())
          .replaceAll(apiKey, "<key>")
          .replaceAll(secretsKey, "<key>")
          .replaceAll(url ?? "not-a-url", "<database>")
          .slice(-2000)}`,
      );
    }
    const installer = asString(
      (
        await api("POST", "/api/agents", {
          name: "legacy-fixture-installer",
          isLead: true,
          role: "lead",
        })
      ).id,
      "installer",
    );
    const worker = asString(
      (
        await api("POST", "/api/agents", {
          name: "ext:ordinary-worker",
          role: "worker",
          maxTasks: 2,
        })
      ).id,
      "same-name worker",
    );
    const installed = asRecord(
      (await api("POST", "/api/extensions/install", { template: "task-digest" }, installer))
        .extension,
    );
    const digestId = asString(installed.id, "task digest installation");
    await api("POST", `/api/extensions/${digestId}/enable`);
    const detail = await api("GET", `/api/extensions/${digestId}`);
    const digestManifest = asRecord(detail.manifest);
    const digestFiles = asRecord(detail.files) as Record<string, string>;
    const assets = db.query<Record<string, unknown>>(
      sql`SELECT * FROM extension_assets WHERE "extensionId" = ${digestId} ORDER BY kind, name`,
    );
    expect(assets.length === 4, "released task-digest must contain all four asset kinds");
    const asset = (kind: string) =>
      asString(assets.find((row) => row.kind === kind)?.assetId, kind);
    const legacyId = asString(asRecord(detail.extension).agentId, "legacy digest identity");
    const cases: Record<string, { extensionId: string | null; agentId: string; expected: string }> =
      {
        digest: { extensionId: digestId, agentId: legacyId, expected: "edited-copy-blocker" },
      };
    const hooks =
      'import type { SwarmExtension } from "swarm-extension"; const extension: SwarmExtension = (api) => { api.on("post.task.completed", async (_event, ctx) => { await ctx.state.incr("delivered"); }); }; export default extension;';
    const names = [
      "eligible",
      "cleanup-failure",
      "orphan",
      "ambiguous-orphan",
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
      "actor",
      "state",
    ];
    for (const label of names) {
      const name = `legacy-${label}`;
      const extension = asRecord(
        (
          await api(
            "POST",
            "/api/extensions/install",
            {
              manifest: {
                name,
                description: `Historical ${label} fixture`,
                version: "1.0.0",
                runtime: "api",
                assets: { hooks: "hooks.ts" },
              },
              files: { "hooks.ts": hooks },
            },
            installer,
          )
        ).extension,
      );
      const extensionId = asString(extension.id, "case installation");
      await api("POST", `/api/extensions/${extensionId}/enable`);
      const agentId = asString(
        asRecord((await api("GET", `/api/extensions/${extensionId}`)).extension).agentId,
        "case identity",
      );
      cases[label] = {
        extensionId,
        agentId,
        expected: ["eligible", "cleanup-failure", "orphan", "actor", "state"].includes(label)
          ? "retire"
          : "blocked",
      };
      if (label === "orphan" || label === "ambiguous-orphan") {
        await api("POST", `/api/extensions/${extensionId}/disable`);
        await api("DELETE", `/api/extensions/${extensionId}`);
        cases[label]!.extensionId = null;
      }
    }
    // Keep an untouched four-kind control with a real legacy hash and an immutable active snapshot.
    const controlName = "legacy-control";
    const rewrite = (value: unknown) =>
      JSON.parse(JSON.stringify(value).replaceAll("task-digest", controlName));
    const control = asRecord(
      (
        await api(
          "POST",
          "/api/extensions/install",
          { manifest: rewrite(digestManifest), files: rewrite(digestFiles) },
          installer,
        )
      ).extension,
    );
    const controlId = asString(control.id, "control installation");
    await api("POST", `/api/extensions/${controlId}/enable`);
    cases.control = {
      extensionId: controlId,
      agentId: asString(
        asRecord((await api("GET", `/api/extensions/${controlId}`)).extension).agentId,
        "control identity",
      ),
      expected: "retire",
    };
    const uncertainName = "legacy-unverified";
    const unverified = asRecord(
      (
        await api(
          "POST",
          "/api/extensions/install",
          {
            manifest: JSON.parse(
              JSON.stringify(digestManifest).replaceAll("task-digest", uncertainName),
            ),
            files: JSON.parse(JSON.stringify(digestFiles).replaceAll("task-digest", uncertainName)),
          },
          installer,
        )
      ).extension,
    );
    const unverifiedId = asString(unverified.id, "unverified installation");
    await api("POST", `/api/extensions/${unverifiedId}/enable`);
    cases.unverified = {
      extensionId: unverifiedId,
      agentId: asString(
        asRecord((await api("GET", `/api/extensions/${unverifiedId}`)).extension).agentId,
        "unverified identity",
      ),
      expected: "blocked",
    };
    const renamed = (name: string) => ({
      manifest: JSON.parse(JSON.stringify(digestManifest).replaceAll("task-digest", name)),
      files: JSON.parse(JSON.stringify(digestFiles).replaceAll("task-digest", name)) as Record<
        string,
        string
      >,
    });
    const trackedAssets = (extensionId: string) =>
      db.query<Record<string, unknown>>(
        sql`SELECT * FROM extension_assets WHERE "extensionId" = ${extensionId} ORDER BY kind, name`,
      );
    const trackedId = (rows: Record<string, unknown>[], kind: string) =>
      asString(rows.find((row) => row.kind === kind)?.assetId, kind);

    // The released installer creates the identity and its assets, but only enable links it.
    const neverEnabledName = "legacy-never-enabled";
    const neverEnabledId = asString(
      asRecord(
        (await api("POST", "/api/extensions/install", renamed(neverEnabledName), installer))
          .extension,
      ).id,
      "never-enabled installation",
    );
    const neverEnabledAssets = trackedAssets(neverEnabledId);
    expect(neverEnabledAssets.length === 4, "never-enabled install lacks an asset kind");
    const neverEnabledSkill = db.get<Record<string, unknown>>(
      sql`SELECT "ownerAgentId", "isEnabled" FROM skills WHERE id = ${trackedId(neverEnabledAssets, "skill")}`,
    );
    const neverEnabledAgentId = asString(
      neverEnabledSkill?.ownerAgentId,
      "never-enabled skill owner",
    );
    expect(
      asRecord((await api("GET", `/api/extensions/${neverEnabledId}`)).extension).agentId == null &&
        neverEnabledSkill?.isEnabled === 0 &&
        db.get<{ name: string }>(sql`SELECT name FROM agents WHERE id = ${neverEnabledAgentId}`)
          ?.name === `ext:${neverEnabledName}`,
      "released install linked its identity or enabled its skill before the first enable",
    );

    // Activate version 2, edit its cron, then roll back to version 1. The released
    // reconciler skips the edited schedule, so its row keeps the version 2 hash.
    const rollbackName = "legacy-rollback";
    const rollbackV1 = renamed(rollbackName);
    const rollbackId = asString(
      asRecord((await api("POST", "/api/extensions/install", rollbackV1, installer)).extension).id,
      "rollback installation",
    );
    await api("POST", `/api/extensions/${rollbackId}/enable`);
    const rollbackV2 = structuredClone(rollbackV1);
    rollbackV2.manifest.version = "2.0.0";
    rollbackV2.manifest.assets.schedules[0].args = { hours: 48 };
    rollbackV2.files["hooks.ts"] = rollbackV1.files["hooks.ts"]!.replace(
      'version: "1.0.0"',
      'version: "2.0.0"',
    );
    const staged = asRecord(
      (await api("POST", "/api/extensions/install", rollbackV2, installer)).extension,
    );
    expect(staged.version === 2 && staged.activeVersion === 1, "rollback version 2 was not staged");
    await api("POST", `/api/extensions/${rollbackId}/activate-version`, { version: 2 });
    const rollbackAssets = trackedAssets(rollbackId);
    const rollbackScheduleId = trackedId(rollbackAssets, "schedule");
    const rollbackCron = "29 7 * * *";
    await api("PATCH", `/api/schedules/${rollbackScheduleId}`, { cronExpression: rollbackCron });
    await api("POST", `/api/extensions/${rollbackId}/activate-version`, { version: 1 });
    const rolledBack = asRecord((await api("GET", `/api/extensions/${rollbackId}`)).extension);
    const rollbackSchedule = db.get<Record<string, unknown>>(
      sql`SELECT "scriptArgs", "cronExpression" FROM scheduled_tasks WHERE id = ${rollbackScheduleId}`,
    );
    const rollbackRow = (rows: Record<string, unknown>[]) =>
      rows.find((row) => row.kind === "schedule")?.seededHash;
    expect(
      rolledBack.activeVersion === 1 &&
        rolledBack.enabled === true &&
        JSON.parse(asString(rollbackSchedule?.scriptArgs, "rollback arguments")).hours === 48 &&
        rollbackSchedule?.cronExpression === rollbackCron &&
        rollbackRow(trackedAssets(rollbackId)) === rollbackRow(rollbackAssets),
      "released rollback did not keep the edited version 2 schedule and its hash",
    );

    // Check eligibility before adding any historical blockers or edits.
    const originals: Record<string, unknown[]> = {};
    for (const [label, row] of Object.entries(cases)) {
      const links = db.query<Record<string, unknown>>(
        sql`SELECT a.*, s.name, s."systemDefault", s."createdAt" AS "skillCreatedAt", s."lastUpdatedAt" AS "skillUpdatedAt" FROM agent_skills a JOIN skills s ON s.id = a."skillId" WHERE a."agentId" = ${row.agentId} ORDER BY a.id`,
      );
      expect(
        links.length === 50 &&
          links.every((link) => link.isActive === 1 && link.systemDefault === 1),
        `${label}: released creation did not install 50 active original defaults`,
      );
      const agent = db.get<Record<string, unknown>>(
        sql`SELECT * FROM agents WHERE id = ${row.agentId}`,
      )!;
      const joined = db.get<{ at: string }>(
        sql`SELECT MIN("createdAt") AS at FROM agent_log WHERE "agentId" = ${row.agentId} AND "eventType" = 'agent_joined'`,
      )!.at;
      expect(
        links.every(
          (link) =>
            String(link.installedAt) >= String(agent.createdAt) &&
            String(link.installedAt) <= joined,
        ),
        `${label}: default links fall outside the released creation interval`,
      );
      originals[label] = links;
    }
    await api("PATCH", `/api/schedules/${asset("schedule")}`, {
      cronExpression: "17 6 * * *",
      timezone: "Europe/Madrid",
    });
    const editedSource =
      "export default async function run() { return { preserved: 'operator-source' }; }";
    await api(
      "POST",
      "/api/scripts/upsert",
      {
        name: "task-digest-collect",
        scope: "global",
        source: editedSource,
        description: "Operator preserved script",
      },
      installer,
    );
    const draftManifest = { ...digestManifest, version: "9.0.0" };
    const draftFiles = {
      ...digestFiles,
      "hooks.ts": digestFiles["hooks.ts"]!.replace('version: "1.0.0"', 'version: "9.0.0"'),
      "scripts/collect.ts": "export default async function run() { return { draft: true }; }",
    };
    const draft = asRecord(
      (
        await api(
          "POST",
          "/api/extensions/install",
          { manifest: draftManifest, files: draftFiles },
          installer,
        )
      ).extension,
    );
    expect(
      draft.version === 2 && draft.activeVersion === 1,
      "legacy install must stage an inactive draft",
    );
    const extraSkill = asRecord(
      (
        await api("POST", "/api/skills", {
          content:
            "---\nname: legacy-imported-extra\ndescription: Historical imported subscription\n---\nSynthetic fixture skill.\n",
          scope: "swarm",
        })
      ).skill,
    );
    await api("POST", `/api/skills/${extraSkill.id}/install`, {
      agentId: cases["imported-subscription"]!.agentId,
    });
    const reseeded = asRecord(
      (
        await api("POST", "/api/skills", {
          content:
            "---\nname: legacy-later-default\ndescription: Later default without original provenance\n---\nSynthetic later default.\n",
          scope: "swarm",
          systemDefault: true,
        })
      ).skill,
    );
    await api("POST", `/api/skills/${reseeded.id}/install`, {
      agentId: cases["reseeded-subscription"]!.agentId,
    });
    await api("POST", "/api/skills", {
      content:
        "---\nname: legacy-owned-skill\ndescription: Independent skill with historical ownership\n---\nPreserve the historical owner.\n",
      scope: "global",
      ownerAgentId: cases["owned-skill"]!.agentId,
    });
    const blockerSchedule = await api("POST", "/api/schedules", {
      name: "legacy-disabled-blocker",
      taskTemplate: "Historical disabled target",
      cronExpression: "0 0 1 1 *",
      enabled: false,
    });
    const actorTask = await api("POST", "/api/tasks", {
      task: "Historical actor attribution",
      source: "api",
    });
    const pendingEvent = "legacy.fixture.resume";
    const pendingWorkflow = await api("POST", "/api/workflows", {
      name: "legacy-pending-caller",
      enabled: false,
      definition: {
        onNodeFailure: "fail",
        nodes: [
          {
            id: "hold",
            type: "wait",
            config: { mode: "event", eventName: pendingEvent, scope: "run" },
            next: { event: "unsafe" },
          },
          {
            id: "unsafe",
            type: "agent-task",
            config: { template: "Historical caller must require review" },
          },
        ],
      },
    });
    await api("POST", "/close", {}, installer);
    await api("POST", "/close", {}, worker);
    child.kill("SIGTERM");
    await child.exited;
    await drains;

    const at = "2026-12-01T10:00:00.000Z";
    const id = (label: string) => cases[label]!.agentId;
    const historyId = crypto.randomUUID();
    const oldRun = crypto.randomUUID();
    const pendingRun = crypto.randomUUID();
    const channelId = crypto.randomUUID();
    const messageId = crypto.randomUUID();
    const contextId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    const auditId = crypto.randomUUID();
    const inboxId = crypto.randomUUID();
    const mcpId = crypto.randomUUID();
    const actorTaskId = asString(actorTask.id, "historical task");
    const originalWorkflow = asset("workflow");
    const pendingWorkflowId = asString(pendingWorkflow.id, "historical pending workflow");
    const pendingStep = crypto.randomUUID();
    const edits: SqlQuery[] = [
      // Historical duplicates are valid. The worker keeps its real role and capacity.
      sql`UPDATE agents SET name = 'ext:legacy-eligible' WHERE id = ${worker}`,
      sql`UPDATE agents SET description = 'Ambiguous real use' WHERE id = ${id("ambiguous-orphan")}`,
      sql`UPDATE scheduled_tasks SET "targetAgentId" = ${id("disabled-schedule")}, enabled = ${false} WHERE id = ${blockerSchedule.id}`,
      sql`INSERT INTO channels (id, name, description, "createdAt") VALUES (${channelId}, 'legacy-fixture-channel', 'Historical fixture channel', ${at})`,
      sql`INSERT INTO channel_messages (id, "channelId", "agentId", content, "createdAt") VALUES (${messageId}, ${channelId}, ${id("message")}, 'Preserve historical message', ${at})`,
      sql`INSERT INTO context_versions (id, "agentId", field, content, version, "changeSource", "changedByAgentId", "contentHash", "createdAt") VALUES (${contextId}, ${worker}, 'claudeMd', 'Preserve actor reference', 1, 'api', ${id("context")}, 'synthetic-context-hash', ${at})`,
      sql`INSERT INTO active_sessions (id, "agentId", "triggerType", "startedAt", "lastHeartbeatAt") VALUES (${sessionId}, ${id("active-session")}, 'task', ${at}, ${at})`,
      sql`INSERT INTO runtime_instances (id, agent_id, status, last_seen_at, created_at, updated_at) VALUES (${crypto.randomUUID()}, ${id("runtime-binding")}, 'active', '2099-01-01T00:00:00.000Z', ${at}, ${at})`,
      sql`INSERT INTO agent_tasks (id, "agentId", task, status, "createdAt", "lastUpdatedAt") VALUES (${crypto.randomUUID()}, ${id("open-task")}, 'Preserve an open historical assignment', 'pending', ${at}, ${at})`,
      sql`INSERT INTO workflow_runs (id, "workflowId", status, principal, "triggeredByAgentId", "startedAt", "lastUpdatedAt", "finishedAt") VALUES (${oldRun}, ${originalWorkflow}, 'completed', ${JSON.stringify({ ok: true, agentId: legacyId })}, ${legacyId}, ${at}, ${at}, ${at})`,
      sql`UPDATE workflows SET "createdByAgentId" = ${id("pending-run")}, "updatedByAgentId" = ${id("pending-run")} WHERE id = ${pendingWorkflowId}`,
      sql`INSERT INTO workflow_runs (id, "workflowId", status, context, principal, "triggeredByAgentId", "startedAt", "lastUpdatedAt") VALUES (${pendingRun}, ${pendingWorkflowId}, 'waiting', '{}', ${JSON.stringify({ ok: true, agentId: id("pending-run") })}, ${id("pending-run")}, ${at}, ${at})`,
      sql`INSERT INTO workflow_run_steps (id, "runId", "nodeId", "nodeType", status) VALUES (${pendingStep}, ${pendingRun}, 'hold', 'wait', 'waiting')`,
      sql`INSERT INTO wait_states (id, "workflowRunId", "workflowRunStepId", mode, "eventName", "eventScope") VALUES (${crypto.randomUUID()}, ${pendingRun}, ${pendingStep}, 'event', ${pendingEvent}, 'run')`,
      sql`INSERT INTO mcp_servers (id, name, url, scope, transport, "ownerAgentId", "createdAt", "lastUpdatedAt") VALUES (${mcpId}, 'legacy-owned-mcp', 'http://127.0.0.1:1/mcp', 'agent', 'http', ${id("mcp")}, ${at}, ${at})`,
      sql`INSERT INTO agent_mcp_servers (id, "agentId", "mcpServerId", "installedAt") VALUES (${crypto.randomUUID()}, ${id("mcp-binding")}, ${mcpId}, ${at})`,
      sql`INSERT INTO agentmail_inbox_mappings (id, "inboxId", "agentId", "inboxEmail", "createdAt") VALUES (${inboxId}, 'legacy-inert-inbox', ${id("inbox")}, 'fixture@example.invalid', ${at})`,
      sql`UPDATE agent_skills SET "isActive" = ${false} WHERE id = ${asRecord(originals["disabled-subscription"]![0]).id}`,
      sql`UPDATE agent_skills SET "installedAt" = '2099-01-01T00:00:00.000Z' WHERE id = ${asRecord(originals["uncertain-subscription"]![0]).id}`,
      sql`INSERT INTO import_items ("sourceId", kind, "itemKey", "entityId", "createdAt", "updatedAt") VALUES ('historical-fixture-import', 'skill', 'extra-subscription', ${extraSkill.id}, ${at}, ${at})`,
      sql`INSERT INTO permission_audit (id, ts, "principalType", "principalId", verb, decision, reason, source) VALUES (${auditId}, ${at}, 'agent', ${id("actor")}, 'task.read', 'allow', 'Historical extension permission', 'mcp')`,
      sql`INSERT INTO agent_history (id, agent_id, event, actor_ref, reason, snapshot_json, created_at) VALUES (${historyId}, ${worker}, 'deleted', ${`agent:${id("actor")}`}, 'Historical actor record', '{}', ${at})`,
      sql`UPDATE agent_tasks SET "creatorAgentId" = ${id("actor")} WHERE id = ${actorTaskId}`,
      ...["eligible", "cleanup-failure"].map(
        (label) =>
          sql`INSERT INTO session_tokens (id, "tokenHash", "tokenPreview", "agentId", "expiresAt", "createdAt") VALUES (${crypto.randomUUID()}, ${new Bun.CryptoHasher("sha256").update(`inert-fixture-${label}`).digest("hex")}, 'inert-fixture', ${id(label)}, '2099-01-01T00:00:00.000Z', ${at})`,
      ),
      sql`INSERT INTO kv_entries (namespace, key, value, value_type, expires_at, created_at, updated_at) VALUES (${`task:agent:${id("state")}`}, 'ext:legacy-state:count', '7', 'integer', 4070908800000, 1234567000, 1234567999)`,
      sql`UPDATE extension_assets SET "seededHash" = 'untrustworthy-legacy-baseline' WHERE "extensionId" = ${unverifiedId} AND kind = 'workflow'`,
    ];
    await seedOfflineDb(target, edits);
    const legacyAssets = db.query<Record<string, unknown>>(
      "SELECT * FROM extension_assets ORDER BY id",
    );
    expect(
      !db.get(
        "SELECT 1 FROM seed_state WHERE kind = 'maintenance' AND key IN ('extension-asset-hash-v2', 'builtin-extensions-adopted-v1')",
      ),
      "candidate marker exists before capture",
    );
    const config = db.query<Record<string, unknown>>("SELECT * FROM swarm_config");
    expect(
      config.every((row) => row.encrypted !== 1 && row.isSecret !== 1),
      "fixture contains an unexpected secret configuration row",
    );
    const meta = {
      release: RELEASE,
      engine,
      sourceHashes,
      synthetic: true,
      note: "Only synthetic historical fixture data. No local credentials or secret configuration rows. The test key belongs only to this fixture.",
      secretsKey,
      installer,
      worker,
      cases,
      originalDefaultCount: 50,
      legacyAssets,
      digest: {
        id: digestId,
        agentId: legacyId,
        assets,
        manifest: digestManifest,
        files: digestFiles,
        editedSource,
        draftVersion: 2,
        activeVersion: 1,
      },
      controlId,
      oldRun,
      pendingRun,
      pendingEvent,
      channelId,
      messageId,
      contextId,
      sessionId,
      historyId,
      auditId,
      inboxId,
      mcpId,
      actorTaskId,
      blockerScheduleId: blockerSchedule.id,
      neverEnabled: {
        extensionId: neverEnabledId,
        agentId: neverEnabledAgentId,
        assets: neverEnabledAssets,
      },
      rollback: {
        extensionId: rollbackId,
        agentId: asString(rolledBack.agentId, "rollback identity"),
        assets: rollbackAssets,
        cron: rollbackCron,
      },
    };
    db.close();
    const out = join(import.meta.dir, "ext-assets-db");
    if (engine === "sqlite") {
      checkpointSqliteFixture(dbPath);
      await Bun.write(
        `${out}.sqlite.gz`,
        Bun.gzipSync(new Uint8Array(await Bun.file(dbPath).arrayBuffer()), { level: 9 }),
      );
    } else {
      await Bun.write(
        `${out}.postgres.sql.gz`,
        Bun.gzipSync(new Uint8Array(await dumpPostgresFixture(url!)), { level: 9 }),
      );
    }
    await Bun.write(
      `${out}${engine === "postgres" ? ".postgres" : ""}.json`,
      `${JSON.stringify(meta, null, 2)}\n`,
    );
    console.log(
      `Captured ${engine}: released installer, ${Object.keys(cases).length} identity cases, ${legacyAssets.length} old hashes, 50 original links per identity, markers absent`,
    );
  } finally {
    db.close();
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
    await drains;
    if (url) await dropPostgresDatabase(url);
    await rm(dir, { recursive: true, force: true });
  }
}

for (const engine of selected === "both" ? (["sqlite", "postgres"] as const) : [selected as Engine])
  await build(engine);
