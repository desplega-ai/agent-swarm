#!/usr/bin/env bun
// Capture the completed 1a API on each native engine before the candidate opens the database.
// Usage: bun --no-env-file scripts/e2e/fixtures/make-profile-upgrade-db.ts <1a archive> [sqlite|postgres|both]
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
  sql,
} from "../db";
import { asRecord, asRecords, asString, expect } from "../http";
import { minimalEnv, reservedPort } from "../sut";

const RELEASE = "3628c27f28c8041ac11e6c91ab49773d2b7b9c10";
const checkout = resolve(process.argv[2] ?? "");
const selected = process.argv[3] ?? "both";
if (!process.argv[2] || !["sqlite", "postgres", "both"].includes(selected))
  throw new Error("usage: make-profile-upgrade-db.ts <1a archive> [sqlite|postgres|both]");

// Check immutable commit objects because an archive has no Git metadata.
const sourceHashes: Record<string, string> = {};
for (const path of [
  "src/extensions/lifecycle.ts",
  "src/be/extensions/assets.ts",
  "src/be/agent-profiles.ts",
  "src/http/agent-profiles.ts",
  "src/http/runtime-pools.ts",
  "src/be/seed/registry.ts",
  "bun.lock",
]) {
  const expected = await Bun.$`git show ${`${RELEASE}:${path}`}`.arrayBuffer();
  const actual = await Bun.file(join(checkout, path)).arrayBuffer();
  const digest = (data: ArrayBuffer) => new Bun.CryptoHasher("sha256").update(data).digest("hex");
  expect(digest(actual) === digest(expected), `1a source differs from the commit: ${path}`);
  sourceHashes[path] = digest(actual);
}

async function build(engine: Engine) {
  const dir = await mkdtemp(join(tmpdir(), "1b-4-profiles-capture-"));
  const dbPath = join(dir, "profile.sqlite");
  const url =
    engine === "postgres"
      ? await createPostgresDatabase(`profile_upgrade_${crypto.randomUUID()}`)
      : undefined;
  const target: DbTarget = url ? { engine: "postgres", url } : { engine: "sqlite", path: dbPath };
  const apiKey = randomBytes(24).toString("hex");
  const secretsKey = randomBytes(32).toString("base64");
  await Bun.write(join(dir, "key"), secretsKey);
  const port = await reservedPort();
  const logPath = join(dir, "capture.log");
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
      RUNTIME_POOLS_ENABLED: "true",
      CAPABILITIES: "core,task-pool,scripts,config,profiles,workflows,skills,memory,kv,pages",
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
      SEED_AUTOMATIONS_ENABLED: "false",
      SEED_SCRIPTS_ENABLED: "true",
      SEED_SKILLS_ENABLED: "true",
      SEED_WORKFLOWS_ENABLED: "true",
      SEED_SCHEDULES_ENABLED: "true",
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
  const scrub = (value: string) =>
    value
      .replaceAll(apiKey, "<key>")
      .replaceAll(secretsKey, "<key>")
      .replaceAll(url ?? "not-a-url", "<database>");
  const base = `http://127.0.0.1:${port}`;
  const api = async (method: string, path: string, body?: unknown, agentId?: string) => {
    const response = await fetch(`${base}${path}`, {
      method,
      signal: AbortSignal.timeout(30_000),
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        ...(agentId ? { "X-Agent-ID": agentId } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    expect(response.ok, scrub(`1a ${method} ${path}: ${response.status} ${text.slice(0, 1000)}`));
    return text ? asRecord(JSON.parse(text)) : {};
  };
  const db = openReadOnlyDb(target);
  try {
    let healthy = false;
    for (let attempt = 0; attempt < 480 && child.exitCode === null; attempt++) {
      healthy = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) })
        .then((response) => response.ok)
        .catch(() => false);
      if (healthy) break;
      await Bun.sleep(250);
    }
    if (!healthy) {
      writer.flush();
      throw new Error(`1a ${engine} failed: ${scrub(await Bun.file(logPath).text()).slice(-3000)}`);
    }
    const installer = asString(
      (await api("POST", "/api/agents", { name: "profile-fixture-installer", isLead: true })).id,
      "fixture installer ID",
    );
    const extension = asRecord(
      (await api("POST", "/api/extensions/install", { template: "worker-profiles" }, installer))
        .extension,
    );
    const extensionId = asString(extension.id, "worker-profiles ID");
    await api("POST", `/api/extensions/${extensionId}/enable`);
    const profiles = asRecords(await api("GET", "/api/agent-profiles"), "profiles");
    const source = profiles.find(
      (profile) => asRecord(profile.managedBy).extensionId === extensionId,
    );
    expect(source, "worker-profiles did not create its Coder profile");
    const profileId = asString(source.id, "Coder profile ID");
    const fork = await api(
      "POST",
      `/api/assets/agent-profile/${profileId}/fork`,
      { name: "profile-fixture-local-coder" },
      installer,
    );
    const forkId = asString(fork.id, "fork ID");
    const files = {
      claudeMd:
        "Local Coder instructions for {{agent.name}}.\nKeep this complete instruction text.\n",
      soulMd: "Local Coder values.\nPreserve this second line.\n",
      identityMd: "Local Coder identity for {{agent.name}}.\n",
      toolsMd: "Local Coder tools.\nUse only the disabled fixture pool.\n",
      heartbeatMd: "Local Coder heartbeat.\nNo external work.\n",
      setupScript: "echo synthetic-profile-setup-never-executed\n",
    };
    const edited = await api("PATCH", `/api/agent-profiles/${forkId}`, {
      revision: 1,
      description: "Synthetic local profile with complete independent instructions",
      agentDefaults: { role: "local-coder", capabilities: ["code", "fixture"], maxTasks: 2 },
      files,
    });
    expect(edited.revision === 2, "the fork edit did not advance revision");
    const controllerId = asString(
      asRecord(
        (
          await api("POST", "/api/runtime-controllers", {
            name: "profile-fixture-controller",
            kind: "docker",
            placement: "remote",
          })
        ).controller,
      ).id,
      "controller ID",
    );
    const poolId = asString(
      asRecord(
        (
          await api("POST", "/api/runtime-pools", {
            name: "profile-fixture-pool",
            kind: "docker",
            placements: [controllerId],
            image: "synthetic-never-launched",
            lifecycle: "per-task",
            enabled: false,
            maxRuntimes: 1,
          })
        ).pool,
      ).id,
      "disabled pool ID",
    );
    const worker = asRecord(
      (
        await api("POST", `/api/runtime-pools/${poolId}/agents`, {
          name: "profile-fixture-worker",
          agentProfile: { id: forkId, revision: 2 },
        })
      ).agent,
    );
    const workerId = asString(worker.id, "worker ID");
    for (const [field, content] of Object.entries(files)) {
      const expected =
        field === "setupScript" ? "" : content.replaceAll("{{agent.name}}", String(worker.name));
      expect(worker[field] === expected, `worker did not copy complete ${field}`);
    }
    expect(
      worker.runtimePoolId === poolId &&
        worker.sourceAgentProfileId === forkId &&
        worker.sourceAgentProfileRevision === 2 &&
        worker.status === "offline",
      "worker lost its binding or revision provenance",
    );
    // A later profile revision must not alter the already created worker.
    const later = await api("PATCH", `/api/agent-profiles/${forkId}`, {
      revision: 2,
      files: { claudeMd: "Instructions for future workers only.\n" },
    });
    expect(later.revision === 3, "the later profile edit did not advance revision");
    const views = {
      profile: await api("GET", `/api/agent-profiles/${profileId}`),
      fork: await api("GET", `/api/agent-profiles/${forkId}`),
      worker: await api("GET", `/api/agents/${workerId}`),
    };

    if (child.exitCode === null) child.kill("SIGTERM");
    await child.exited;
    await drains;
    const rows = {
      extensions: db.query("SELECT * FROM extensions ORDER BY id"),
      versions: db.query("SELECT * FROM extension_versions ORDER BY id"),
      files: db.query("SELECT * FROM extension_files ORDER BY id"),
      assets: db.query("SELECT * FROM extension_assets ORDER BY id"),
      profiles: db.query("SELECT * FROM agent_profiles ORDER BY id"),
      agents: db.query("SELECT * FROM agents ORDER BY id"),
      context: db.query("SELECT * FROM context_versions ORDER BY id"),
      subscriptions: db.query("SELECT * FROM agent_skills ORDER BY id"),
      pools: db.query("SELECT * FROM runtime_pools ORDER BY id"),
      controllers: db.query("SELECT * FROM runtime_controllers ORDER BY id"),
    };
    const seeds = db.query<Record<string, unknown>>(
      `SELECT 'script' AS kind, id, name FROM scripts WHERE scope = 'global'
       UNION ALL SELECT 'skill', id, name FROM skills WHERE scope = 'swarm' AND "ownerAgentId" IS NULL
       UNION ALL SELECT 'workflow', id, name FROM workflows
       UNION ALL SELECT 'schedule', id, name FROM scheduled_tasks ORDER BY kind, name`,
    );
    expect(seeds.length > 100, "the 1a fixture lacks seeded content for adoption");
    expect(
      !db.get(
        "SELECT 1 FROM seed_state WHERE kind = 'maintenance' AND key = 'builtin-extensions-adopted-v1'",
      ),
      "the 1a fixture already contains the adoption marker",
    );
    expect(
      db.get(
        "SELECT 1 FROM seed_state WHERE kind = 'maintenance' AND key = 'extension-asset-hash-v2'",
      ),
      "the 1a fixture lacks the completed profile migration",
    );
    expect(
      !db.get(sql`SELECT 1 FROM swarm_config WHERE encrypted = ${true} OR "isSecret" = ${true}`) &&
        !db.get("SELECT 1 FROM session_tokens") &&
        !db.get("SELECT 1 FROM runtime_instances"),
      "the fixture contains secret configuration, session credentials or a launched runtime",
    );
    expect(
      !db.get(sql`SELECT 1 FROM scheduled_tasks WHERE enabled = ${true}`) &&
        !db.get(sql`SELECT 1 FROM workflows WHERE enabled = ${true}`),
      "the fixture contains an enabled automation",
    );
    const meta = {
      release: RELEASE,
      engine,
      synthetic: true,
      note: "Synthetic API-created profiles and a worker in a disabled pool. No credentials, external integrations or production data.",
      sourceHashes,
      installer,
      extensionId,
      profileId,
      forkId,
      workerId,
      poolId,
      controllerId,
      rows,
      seeds,
      views,
    };
    db.close();
    const out = join(import.meta.dir, "profile-upgrade-db");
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
      `Captured native ${engine}: optional package, Coder, revision-3 fork, revision-2 worker, ${seeds.length} seeded assets`,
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
