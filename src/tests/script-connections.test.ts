import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createAgent, deleteSwarmConfig, getDbClient, upsertSwarmConfig } from "../be/db";
import { runMigrations } from "../be/migrations/runner";
import {
  fetchOpenapiSpec,
  getScriptApiConnectionDescriptors,
  refreshScriptConnection,
  setOpenapiSpecFetchForTesting,
  upsertCredentialBinding,
  upsertScriptConnection,
} from "../be/script-connections";
import { buildScriptCredentialBindings } from "../be/script-credential-broker";
import { typecheckScript } from "../be/scripts/typecheck";
import { runScript } from "../scripts-runtime/loader";
import { registerScriptConnectionsTool } from "../tools/script-connections";
import { SKIP_SANDBOX_SPAWN_TESTS } from "./sandbox-spawn-test-helpers";

const skip = test.skipIf(SKIP_SANDBOX_SPAWN_TESTS);

const createdBindingIds: string[] = [];
const createdConnectionIds: string[] = [];
const createdConfigIds: string[] = [];
const originalFetch = globalThis.fetch;
const savedEnv = { ...process.env };
const resources = { memoryMb: 2048, cpuTimeSec: 20, maxStdoutBytes: 1_048_576 };
const MIGRATION_REBUILD_DB_PATH = "./test-script-connections-graphql-migration.sqlite";

type RegisteredTool = {
  handler: (args: unknown, extra: unknown) => Promise<unknown>;
};

function scriptConnectionsTool() {
  const server = new McpServer({ name: "script-connections-test", version: "1.0.0" });
  registerScriptConnectionsTool(server);
  const registered = (server as unknown as { _registeredTools: Record<string, RegisteredTool> })
    ._registeredTools;
  const tool = registered["script-connections"];
  if (!tool) throw new Error("script-connections tool not registered");
  return tool;
}

function removeDbFiles(path: string) {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      unlinkSync(path + suffix);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
}

function migrationsDir() {
  return fileURLToPath(new URL("../be/migrations", import.meta.url));
}

function migrationSql(file: string) {
  return readFileSync(join(migrationsDir(), file), "utf-8");
}

function markMigrationsAppliedThrough(database: Database, throughVersion: number) {
  database.run(`
    CREATE TABLE IF NOT EXISTS _migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL,
      checksum TEXT NOT NULL
    )
  `);
  const files = readdirSync(migrationsDir())
    .filter((file) => file.endsWith(".sql"))
    .sort();
  const insert = database.prepare(
    "INSERT INTO _migrations (version, name, applied_at, checksum) VALUES (?, ?, ?, ?)",
  );
  for (const file of files) {
    const version = Number.parseInt(file.split("_")[0] ?? "0", 10);
    if (!version || version > throughVersion) continue;
    const sql = migrationSql(file);
    const checksum = createHash("sha256").update(sql).digest("hex");
    insert.run(version, file.replace(".sql", ""), new Date().toISOString(), checksum);
  }
}

function markMigrationApplied(database: Database, file: string) {
  const sql = migrationSql(file);
  const version = Number.parseInt(file.split("_")[0] ?? "0", 10);
  database
    .prepare("INSERT INTO _migrations (version, name, applied_at, checksum) VALUES (?, ?, ?, ?)")
    .run(
      version,
      file.replace(".sql", ""),
      new Date().toISOString(),
      createHash("sha256").update(sql).digest("hex"),
    );
}

function meta(agentId: string) {
  return {
    sessionId: "script-connections-test-session",
    requestInfo: { headers: { "x-agent-id": agentId } },
  };
}

type OpenapiSpecFixture = {
  body: string;
  etag: string;
  requests: Array<{ accept: string | null; ifNoneMatch: string | null }>;
};

const openapiSpecFixtures = new Map<string, OpenapiSpecFixture>();

const fixtureOpenapiFetch: typeof fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const fixture = openapiSpecFixtures.get(url.toString());
  if (!fixture) return new Response("not found", { status: 404 });
  const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
  const ifNoneMatch = headers.get("if-none-match");
  fixture.requests.push({
    accept: headers.get("accept"),
    ifNoneMatch,
  });
  if (ifNoneMatch === fixture.etag) {
    return new Response(null, { status: 304, headers: { ETag: fixture.etag } });
  }
  return new Response(fixture.body, {
    headers: { "Content-Type": "application/json", ETag: fixture.etag },
  });
};

const openapiSpec = JSON.stringify({
  openapi: "3.1.0",
  info: { title: "Vendor", version: "1.0.0" },
  paths: {
    "/repos/{owner}/{repo}": {
      get: {
        operationId: "getRepo",
        parameters: [
          { name: "owner", in: "path", required: true, schema: { type: "string" } },
          { name: "repo", in: "path", required: true, schema: { type: "string" } },
          { name: "include", in: "query", schema: { type: "string" } },
        ],
        responses: {
          "200": {
            description: "repo",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["full_name"],
                  properties: {
                    full_name: { type: "string" },
                    private: { type: "boolean" },
                  },
                },
              },
            },
          },
        },
      },
    },
    "/repos": {
      post: {
        operationId: "createRepo",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["name"],
                properties: {
                  name: { type: "string" },
                  private: { type: "boolean" },
                },
              },
            },
          },
        },
        responses: {
          "201": {
            description: "created repo",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["full_name"],
                  properties: {
                    full_name: { type: "string" },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
});

function specWithExtraOperation(operationId: string) {
  const spec = JSON.parse(openapiSpec) as {
    paths: Record<string, Record<string, unknown>>;
  };
  spec.paths["/orgs/{org}/repos"] = {
    get: {
      operationId,
      parameters: [{ name: "org", in: "path", required: true, schema: { type: "string" } }],
      responses: {
        "200": {
          description: "repos",
          content: {
            "application/json": {
              schema: {
                type: "array",
                items: {
                  type: "object",
                  required: ["name"],
                  properties: { name: { type: "string" } },
                },
              },
            },
          },
        },
      },
    },
  };
  return JSON.stringify(spec);
}

function serveOpenapiSpec(initialBody: string, initialEtag = '"v1"') {
  const fixtureUrl = `http://script-openapi.test/${crypto.randomUUID()}/openapi.json`;
  const fixture: OpenapiSpecFixture = {
    body: initialBody,
    etag: initialEtag,
    requests: [],
  };
  openapiSpecFixtures.set(fixtureUrl, fixture);
  return {
    requests: fixture.requests,
    url: fixtureUrl,
    baseUrl: new URL(fixtureUrl).origin,
    setBody(nextBody: string, nextEtag: string) {
      fixture.body = nextBody;
      fixture.etag = nextEtag;
    },
    stop() {
      openapiSpecFixtures.delete(fixtureUrl);
    },
  };
}

beforeEach(() => {
  process.env.AGENT_SWARM_API_KEY = "example-script-connections-test-key";
  delete process.env.API_KEY;
  process.env.MCP_BASE_URL = "http://localhost:3013";
  setOpenapiSpecFetchForTesting(fixtureOpenapiFetch);
});

afterEach(async () => {
  setOpenapiSpecFetchForTesting(null);
  openapiSpecFixtures.clear();
  globalThis.fetch = originalFetch;
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const dbClient = getDbClient();
  for (const id of createdConnectionIds.splice(0)) {
    await dbClient.run("DELETE FROM script_connections WHERE id = ?", [id]);
  }
  for (const id of createdBindingIds.splice(0)) {
    await dbClient.run("DELETE FROM script_credential_bindings WHERE id = ?", [id]);
  }
  for (const id of createdConfigIds.splice(0)) {
    await deleteSwarmConfig(id);
  }
  removeDbFiles(MIGRATION_REBUILD_DB_PATH);
});

describe("script connections", () => {
  test("relational credential bindings are resolved before legacy JSON config", async () => {
    const binding = await upsertCredentialBinding({
      configKey: "REL_VENDOR_KEY",
      allowedHosts: ["api.vendor.test"],
      headerTemplate: "Authorization: Bearer [REDACTED:REL_VENDOR_KEY]",
    });
    createdBindingIds.push(binding.id);
    const secretConfig = await upsertSwarmConfig({
      scope: "global",
      key: "REL_VENDOR_KEY",
      value: "rel-secret",
      isSecret: true,
    });
    createdConfigIds.push(secretConfig.id);

    const egressSecrets = await buildScriptCredentialBindings({});

    expect(egressSecrets).toContainEqual(
      expect.objectContaining({
        configKey: "REL_VENDOR_KEY",
        allowedHosts: ["api.vendor.test"],
        value: "rel-secret",
      }),
    );
  });

  test("credential binding upsert is idempotent by binding identity", async () => {
    const first = await upsertCredentialBinding({
      configKey: "IDEMPOTENT_VENDOR_KEY",
      allowedHosts: ["old.vendor.test"],
      headerTemplate: "Authorization: Bearer [REDACTED:IDEMPOTENT_VENDOR_KEY]",
    });
    createdBindingIds.push(first.id);

    const second = await upsertCredentialBinding({
      configKey: "IDEMPOTENT_VENDOR_KEY",
      allowedHosts: ["new.vendor.test"],
      headerTemplate: "Authorization: Bearer [REDACTED:IDEMPOTENT_VENDOR_KEY]",
    });

    expect(second.id).toBe(first.id);
    expect(second.allowedHosts).toEqual(["new.vendor.test"]);
  });

  test("OpenAPI connections generate full ctx.api method, args, and response types", async () => {
    const binding = await upsertCredentialBinding({
      configKey: "TYPE_VENDOR_KEY",
      allowedHosts: ["api.vendor.test"],
      headerTemplate: "Authorization: Bearer [REDACTED:TYPE_VENDOR_KEY]",
    });
    createdBindingIds.push(binding.id);
    const connection = await upsertScriptConnection({
      slug: "vendorApi",
      kind: "openapi",
      baseUrl: "https://api.vendor.test",
      credentialBindingId: binding.id,
      openapiSpecJson: openapiSpec,
    });
    createdConnectionIds.push(connection.id);

    expect(connection.generationError).toBeNull();
    const source = `
      import type { ScriptMain } from "swarm-sdk";
      const main: ScriptMain = async (_args, ctx) => {
        const repo = await ctx.api.vendorApi.getRepo({
          path: { owner: "desplega-ai", repo: "agent-swarm" },
          query: { include: "stats" },
        });
        const created = await ctx.api.vendorApi.createRepo({
          body: { name: "agent-swarm", private: false },
        });
        const raw = await ctx.api.vendorApi.getRepo({
          path: { owner: "desplega-ai", repo: "agent-swarm" },
        }, { raw: true });
        const name: string = repo.full_name;
        const createdName: string = created.full_name;
        const isPrivate: boolean | undefined = repo.private;
        const rawStatus: number = raw.status;
        const rawBody: ArrayBuffer = await raw.response.arrayBuffer();
        return { name, createdName, isPrivate, rawStatus, rawBody };
      };
      export default main;
    `;

    expect(await typecheckScript(source)).toEqual({ ok: true });
    expect(connection.generatedTypes).toContain(
      "getRepo(args: VendorApiGetRepoArgs, options: ScriptApiRawOptions): Promise<ScriptApiRawResult>;",
    );
    const descriptor = (await getScriptApiConnectionDescriptors()).find(
      (candidate) => candidate.slug === "vendorApi",
    );
    const getRepo = descriptor?.operations.find((operation) => operation.name === "getRepo");
    expect(getRepo?.parameters).toContainEqual({
      name: "owner",
      in: "path",
      required: true,
      schema: { type: "string" },
    });
    expect(getRepo?.responseSchema).toEqual({
      type: "object",
      required: ["full_name"],
      properties: {
        full_name: { type: "string" },
        private: { type: "boolean" },
      },
    });
    const createRepo = descriptor?.operations.find((operation) => operation.name === "createRepo");
    expect(createRepo?.requestBodySchema).toEqual({
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string" },
        private: { type: "boolean" },
      },
    });
  });

  test("GET operations never generate a body even when the spec declares one", async () => {
    // readme.io-exported specs (e.g. Notion on apis.guru) declare form-encoded
    // requestBody on GET operations; fetch() rejects GET bodies.
    const spec = JSON.stringify({
      openapi: "3.0.0",
      info: { title: "Readmeio", version: "1.0.0" },
      paths: {
        "/v1/users/{id}": {
          get: {
            operationId: "retrieveAUser",
            parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
            requestBody: {
              content: {
                "application/x-www-form-urlencoded": { schema: { type: "object" } },
              },
            },
            responses: { "200": { description: "ok" } },
          },
          post: {
            operationId: "updateAUser",
            parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
            requestBody: {
              content: { "application/json": { schema: { type: "object" } } },
            },
            responses: { "200": { description: "ok" } },
          },
        },
      },
    });
    const connection = await upsertScriptConnection({
      slug: "readmeio",
      kind: "openapi",
      baseUrl: "https://api.readmeio.test",
      openapiSpecJson: spec,
    });
    createdConnectionIds.push(connection.id);

    expect(connection.generationError).toBeNull();
    const runtime = JSON.parse(connection.generatedRuntimeJson ?? "{}") as {
      operations: Array<{ name: string; hasBody: boolean }>;
    };
    const byName = new Map(runtime.operations.map((op) => [op.name, op]));
    expect(byName.get("retrieveAUser")?.hasBody).toBe(false);
    expect(byName.get("updateAUser")?.hasBody).toBe(true);
    // the generated GET args type must not demand a body either
    expect(connection.generatedTypes).not.toMatch(/RetrieveAUserArgs = \{[^}]*body/);
  });

  test("GraphQL connections generate ctx.api descriptor and graphql method types", async () => {
    const binding = await upsertCredentialBinding({
      configKey: "GRAPHQL_VENDOR_KEY",
      allowedHosts: ["countries.vendor.test"],
      headerTemplate: "Authorization: Bearer [REDACTED:GRAPHQL_VENDOR_KEY]",
    });
    createdBindingIds.push(binding.id);

    const connection = await upsertScriptConnection({
      slug: "countries",
      kind: "graphql",
      baseUrl: "https://countries.vendor.test/graphql",
      allowedHosts: ["countries.vendor.test"],
      credentialBindingId: binding.id,
    });
    createdConnectionIds.push(connection.id);

    expect(connection.generationError).toBeNull();
    expect(connection.generatedRuntimeJson).toBe(
      JSON.stringify({
        slug: "countries",
        kind: "graphql",
        baseUrl: "https://countries.vendor.test/graphql",
        credential: {
          configKey: "GRAPHQL_VENDOR_KEY",
          headerTemplate: "Authorization: Bearer [REDACTED:GRAPHQL_VENDOR_KEY]",
        },
      }),
    );
    expect(connection.generatedTypes).toContain("interface CountriesApi");
    expect(connection.generatedTypes).toContain(
      "graphql<T = JsonValue>(query: string, variables?: Record<string, JsonValue>): Promise<T>;",
    );

    const descriptor = (await getScriptApiConnectionDescriptors()).find(
      (candidate) => candidate.slug === "countries",
    );
    expect(descriptor).toEqual({
      slug: "countries",
      kind: "graphql",
      baseUrl: "https://countries.vendor.test/graphql",
      credential: {
        configKey: "GRAPHQL_VENDOR_KEY",
        headerTemplate: "Authorization: Bearer [REDACTED:GRAPHQL_VENDOR_KEY]",
      },
    });

    const source = `
      import type { ScriptMain } from "swarm-sdk";
      const main: ScriptMain = async (_args, ctx) => {
        const result = await ctx.api.countries.graphql<{ country: { name: string; capital: string } }>(
          "query Country($code: ID!) { country(code: $code) { name capital } }",
          { code: "UA" },
        );
        const name: string = result.country.name;
        const capital: string = result.country.capital;
        return { name, capital };
      };
      export default main;
    `;

    expect(await typecheckScript(source)).toEqual({ ok: true });
  });

  test("migration 112 rebuild preserves existing script connection rows", () => {
    removeDbFiles(MIGRATION_REBUILD_DB_PATH);
    const database = new Database(MIGRATION_REBUILD_DB_PATH, { create: true });
    try {
      database.run("CREATE TABLE users (id TEXT PRIMARY KEY)");
      database.run("CREATE TABLE mcp_servers (id TEXT PRIMARY KEY)");
      database.run("CREATE TABLE agent_tasks (id TEXT PRIMARY KEY)");
      database.exec(migrationSql("101_script_connections.sql"));
      database.exec(migrationSql("111_oauth_credential_bindings.sql"));
      markMigrationsAppliedThrough(database, 111);
      // This fixture intentionally starts from a partial schema to exercise the
      // 112 rebuild only; unrelated later migrations may depend on tables that
      // do not exist in the fixture.
      markMigrationApplied(database, "114_backfill_gpt_5_6_pricing.sql");
      markMigrationApplied(database, "115_asset_namespace_keys.sql");
      markMigrationApplied(database, "116_favorite_principal_scope.sql");
      // The consolidated connections-redesign migration depends on OAuth tables
      // and binding columns this intentionally partial fixture does not create.
      markMigrationApplied(database, "117_unified_oauth.sql");
      markMigrationApplied(database, "119_agent_avatar.sql");
      markMigrationApplied(database, "127_backfill_user_attribution.sql");
      // 128 alters session_costs, which this partial fixture does not create.
      markMigrationApplied(database, "128_session_costs_accuracy.sql");
      // 129 and 130 alter scripts (and 129 rebuilds asset_key_history), none of
      // which this migration-112-only fixture creates.
      markMigrationApplied(database, "129_asset_keys_apps_scripts.sql");
      markMigrationApplied(database, "130_scratch_script_retention_grace.sql");
      // 131 indexes session_logs, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "131_session_logs_created_at_index.sql");
      // 132 alters active_sessions, which this partial fixture does not create.
      markMigrationApplied(database, "132_multi_runtime_instances.sql");
      // 133 alters workflow_runs, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "133_workflow_run_trigger_type.sql");
      // 135 backfills task_attachments, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "135_backfill_task_pull_request_attachments.sql");
      // 136 alters agent_tasks, which this migration-112-only fixture only creates partially.
      markMigrationApplied(database, "136_task_requester_provenance.sql");
      markMigrationApplied(database, "137_memory_retrieval_composite_index.sql");
      // 140 rebuilds approval_requests, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "140_approval_request_cancelled_status.sql");
      // 141 alters scheduled_tasks and 142 alters workflows, neither of which
      // this migration-112-only fixture creates.
      markMigrationApplied(database, "141_scheduled_task_automation_preflight.sql");
      markMigrationApplied(database, "142_workflow_automation_preflight.sql");
      // 143 backfills pricing, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "143_backfill_gpt_6_astra_pricing.sql");
      // 147 alters scheduled_tasks, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "147_scheduled_tasks_parent_task.sql");
      // 148 rebuilds pages, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "148_pages_svg.sql");
      // 151 repairs scheduled_tasks, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "151_repair_scheduled_task_required_params.sql");
      // 152 indexes task routing context absent from this migration-112-only fixture.
      markMigrationApplied(database, "152_routing_decisions.sql");
      // 153 drops a column, so SQLite revalidates 144's agent_tasks triggers
      // against this fixture's id-only agent_tasks (Bun < 1.4.4 hid the error).
      markMigrationApplied(database, "153_deferred_task_wait_members.sql");
      // 156 alters inbox_item_state, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "156_inbox_item_state_read_at.sql");
      // 157 alters scheduled_tasks and slack_messages, neither of which this
      // migration-112-only fixture creates.
      markMigrationApplied(database, "157_defer_provenance_and_marker.sql");
      // 164 indexes agent_tasks columns and alters api_key_status, neither of
      // which this migration-112-only fixture creates.
      markMigrationApplied(database, "164_usage_cover_index_and_key_plans.sql");
      markMigrationApplied(database, "166_approval_request_auto_cancellation.sql");
      // 171 alters memory_retrieval, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "171_memory_retrieval_relevance.sql");
      // 175 indexes workflow_runs, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "175_workflow_runs_list_index.sql");
      // 177 indexes events, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "177_events_event_agent_created_index.sql");
      // 182 alters agent_tasks, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "182_task_human_free_flag.sql");
      // 184 alters agents and agent_tasks, which this migration-112-only fixture
      // does not create.
      markMigrationApplied(database, "184_model_catalog.sql");
      // 186 alters api_key_status, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "186_api_key_seat_mismatch.sql");
      // 185 alters api_key_status, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "185_api_key_auth_failures.sql");
      // 190 alters memory_rating, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "190_memory_rating_model.sql");
      // 194 cleans agent_memory, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "194_memory_orphan_chunks.sql");
      // 191 indexes context_versions, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "191_context_versions_previous_index.sql");
      // 192 rebuilds user_favorites, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "192_favorites_agent_fs_path.sql");
      // 195 alters approval_requests, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "195_approval_request_approvals.sql");
      // 196 alters skills, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "196_skill_invocations.sql");
      // 198 rebuilds permission_audit, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "198_permission_audit_guest.sql");
      // 200 backfills agent_memory, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "200_backfill_auto_memory_expiry.sql");
      // 201 alters workflow_runs and workflow_run_steps, which this
      // migration-112-only fixture does not create.
      markMigrationApplied(database, "201_workflow_replay_columns.sql");
      // 202 moves rows out of kv_entries, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "202_codex_oauth_device_flows.sql");
      // 203 alters workflow_runs, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "203_workflow_run_parent_step.sql");
      // 205 copies user_favorites rows, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "205_favorites_per_dashboard_user.sql");
      // 206 alters agents, agent_tasks and runtime_instances, which this
      // migration-112-only fixture does not create.
      markMigrationApplied(database, "206_runtime_pools.sql");
      // 207 rebuilds session_tokens, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "207_runtime_session_tokens.sql");
      // 213 rebuilds script_connections with the post-117 columns this fixture skips.
      markMigrationApplied(database, "213_script_connections_sql.sql");
      // 215 alters swarm_config, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "215_swarm_config_export_to_env.sql");
      // 219 rewrites task_context_snapshots, which this fixture does not create.
      markMigrationApplied(database, "219_relabel_pi_context_compactions.sql");
      // 220 reads agents and swarm_config, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "220_model_profiles.sql");
      // 227 alters inbox_item_state, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "227_inbox_item_state_last_read_at.sql");
      // 231 indexes agent_tasks columns that this fixture's id-only agent_tasks lacks.
      markMigrationApplied(database, "231_slack_tasks_last_updated_index.sql");
      // 232 rebuilds session_tokens with the 207 columns, which this fixture skipped.
      markMigrationApplied(database, "232_agent_session_tokens.sql");
      // 235 reads agent_tasks.deferredAt, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "235_chat_relay_defer.sql");
      // 237 reads approval_requests and inbox_item_state, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "237_session_inbox_cleanup.sql");
      // 239 indexes skills, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "239_skills_fts.sql");
      // 240 alters workflow_runs, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "240_workflow_run_parent_step_attempt.sql");
      // 241 indexes skills, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "241_skills_meta_fts.sql");
      // 244 alters api_key_status, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "244_api_key_validation.sql");
      // 245 alters scripts, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "245_script_executor.sql");
      // 247 alters workflow_runs, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "247_workflow_run_triggered_by_agent.sql");
      // 250 indexes workflow_run_steps, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "250_workflow_run_steps_runid_status_index.sql");
      // 253 adds triggers on agent_tasks columns and approval_requests, which this fixture lacks.
      markMigrationApplied(database, "253_session_summaries.sql");
      // 254 indexes agent_tasks columns that this fixture's id-only agent_tasks lacks.
      markMigrationApplied(database, "254_query_audit_indexes.sql");
      // 256 alters agents, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "256_agent_slack_icon.sql");
      // 259 alters session_summaries, which 253 (skipped above) creates.
      markMigrationApplied(database, "259_session_summaries_open_tasks.sql");
      // 260 alters runtime_pools and creates runtime_cache_releases. This
      // migration-112-only fixture has neither runtime_pools nor runtime_controllers.
      markMigrationApplied(database, "260_runtime_pool_cache.sql");
      // 262 indexes agent_tasks columns that this fixture's id-only agent_tasks lacks.
      markMigrationApplied(database, "262_session_visibility_indexes.sql");
      // 263 indexes agent_tasks columns that this fixture's id-only agent_tasks lacks.
      markMigrationApplied(database, "263_task_list_filter_index.sql");
      // 264 indexes agent_tasks columns that this fixture's id-only agent_tasks lacks.
      markMigrationApplied(database, "264_slack_thread_cover_index.sql");
      // 266 alters script_runs, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "266_script_runs_source_task.sql");
      // 269 alters pages, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "269_pages_design_system.sql");
      // 271 normalizes session_costs, which this migration-112-only fixture lacks.
      markMigrationApplied(database, "271_subscription_usage_model.sql");
      // 278 indexes agent_tasks columns and alters slack_messages, neither of
      // which this fixture's partial schema has.
      markMigrationApplied(database, "278_slack_render_v2_reconcile.sql");
      // 279 backfills agent_memory, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "279_backfill_learning_expiry.sql");
      // 281 alters model_profiles (made by the skipped 220) and scheduled_tasks.
      markMigrationApplied(database, "281_model_profiles_pr2.sql");
      // 283 alters workflow_runs, which this fixture does not create.
      markMigrationApplied(database, "283_workflow_run_definitions.sql");
      // 284 alters model_profiles (made by the skipped 220) and agent_tasks.
      markMigrationApplied(database, "284_model_profile_fallbacks.sql");
      // 301 rebuilds user_favorites, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "301_favorites_key_type.sql");
      // 293 alters agent_tasks, workflow_runs, script_runs and session_tokens.
      markMigrationApplied(database, "293_savings_component_links.sql");
      // These migrations alter api_key_status and session_costs, which this fixture lacks.
      markMigrationApplied(database, "306_provider_account_telemetry.sql");
      markMigrationApplied(database, "307_session_cost_credential_attribution.sql");
      // This one alters session_logs, which this fixture lacks.
      markMigrationApplied(database, "310_session_logs_reasoning.sql");
      // 314 references model_profiles (made by the skipped 220) and alters
      // scheduled_tasks, which this fixture does not create.
      markMigrationApplied(database, "314_model_groups.sql");
      // 318 updates agent_tasks.status, which this fixture's id-only
      // agent_tasks lacks.
      markMigrationApplied(database, "318_superseded_workflow_cut_backfill.sql");
      // 319 indexes user FK columns on tables this fixture does not create.
      markMigrationApplied(database, "319_user_fk_indexes.sql");
      // 320 alters session_costs, which this fixture lacks.
      markMigrationApplied(database, "320_session_costs_kind.sql");
      // 322 alters runtime_pools and runtime_instances, which this fixture lacks.
      markMigrationApplied(database, "322_runtime_pool_workspace.sql");
      // 323 indexes Slack task columns absent from this migration-112-only fixture.
      markMigrationApplied(database, "323_slack_task_tree_visibility.sql");
      // 326 indexes task columns absent from this migration-112-only fixture.
      markMigrationApplied(database, "326_slack_reconcile_pages.sql");
      // 329 indexes workflow_runs and approval_requests, absent from this fixture.
      markMigrationApplied(database, "329_workflow_run_retention.sql");
      // 337 rebuilds user_favorites, which this fixture does not create (see 301).
      markMigrationApplied(database, "337_favorites_session_hidden_key.sql");
      // 338 alters scripts, workflows, scheduled_tasks and skills, none of which this fixture creates.
      markMigrationApplied(database, "338_audit_agent_columns.sql");
      // 340 alters api_key_status, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "340_api_key_spend_cap.sql");
      // 341 alters user_tokens, which this fixture does not create.
      markMigrationApplied(database, "341_user_token_expiry.sql");
      // 342 alters script_runs, which this migration-112-only fixture does not create.
      markMigrationApplied(database, "342_script_run_sources.sql");
      // 354 alters session_tokens and script_runs, which this fixture does not create.
      markMigrationApplied(database, "354_durable_objects.sql");
      // 356 alters slack_messages, which this fixture does not create.
      markMigrationApplied(database, "356_slack_outcome_card_groups.sql");
      // 362 rebuilds user_favorites, which this fixture does not create (see 301).
      markMigrationApplied(database, "362_favorites_app.sql");
      // 367 alters workflow_runs, which this fixture does not create.
      markMigrationApplied(database, "367_workflow_run_principal.sql");
      // The UTC backfill needs scheduled_tasks, which this fixture does not create.
      markMigrationApplied(database, "374_schedule_next_run_at_utc.sql");
      // 385 indexes script_runs, which this fixture does not create.
      markMigrationApplied(database, "385_script_runs_parent_started_index.sql");
      // 388 indexes workflow_runs, which this fixture does not create.
      markMigrationApplied(database, "388_workflow_runs_retention_order.sql");
      // 399 alters roles, which this fixture does not create.
      markMigrationApplied(database, "399_role_sections.sql");
      // 406 deletes from role_permissions, which this fixture does not create.
      markMigrationApplied(database, "406_custom_roles_drop_code_running_verbs.sql");
      // 418 deletes from role_permissions too.
      markMigrationApplied(database, "418_custom_roles_drop_model_group_write.sql");
      // 411 alters script_runs, which this fixture does not create.
      markMigrationApplied(database, "411_script_runs_workflow_run.sql");
      // 421 alters runtime_instances, which this fixture does not create.
      markMigrationApplied(database, "421_profile_sync_receipts.sql");

      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      database.run(
        `INSERT INTO script_connections (
          id, slug, display_name, kind, scope, scope_id, base_url, allowed_hosts_json,
          credential_binding_id, openapi_spec_source_kind, openapi_spec_source,
          openapi_spec_json, openapi_spec_etag, openapi_spec_fetched_at, mcp_server_id,
          generated_types, generated_runtime_json, generated_at, generation_error, enabled,
          version, created_at, updated_at, created_by, updated_by
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          "preGraphql",
          "Pre GraphQL",
          "raw",
          "global",
          null,
          "https://api.vendor.test",
          JSON.stringify(["api.vendor.test"]),
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          "export interface PreGraphqlApi {}",
          JSON.stringify({ slug: "preGraphql", baseUrl: "https://api.vendor.test" }),
          now,
          null,
          1,
          7,
          now,
          now,
          null,
          null,
        ],
      );

      runMigrations(database);

      const preserved = database
        .prepare<
          {
            slug: string;
            kind: string;
            allowed_hosts_json: string;
            generated_runtime_json: string | null;
            version: number;
          },
          [string]
        >(
          `SELECT slug, kind, allowed_hosts_json, generated_runtime_json, version
           FROM script_connections WHERE id = ?`,
        )
        .get(id);
      expect(preserved).toEqual({
        slug: "preGraphql",
        kind: "raw",
        allowed_hosts_json: JSON.stringify(["api.vendor.test"]),
        generated_runtime_json: JSON.stringify({
          slug: "preGraphql",
          baseUrl: "https://api.vendor.test",
        }),
        version: 7,
      });

      const indexes = database
        .prepare<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'script_connections'",
        )
        .all()
        .map((row) => row.name);
      expect(indexes).toContain("idx_script_connections_slug_scope");
      expect(indexes).toContain("idx_script_connections_kind_enabled");

      expect(() => {
        database.run(
          `INSERT INTO script_connections (
            id, slug, kind, scope, base_url, allowed_hosts_json, generated_types,
            generated_runtime_json, generated_at, created_at, updated_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            crypto.randomUUID(),
            "postGraphql",
            "graphql",
            "global",
            "https://graphql.vendor.test",
            JSON.stringify(["graphql.vendor.test"]),
            "export interface PostGraphqlApi {}",
            JSON.stringify({ slug: "postGraphql", kind: "graphql" }),
            now,
            now,
            now,
          ],
        );
      }).not.toThrow();
    } finally {
      database.close();
    }
  });

  test("migration 117 keeps a user-attached shared binding standalone (adopts only derived-key bindings)", () => {
    // In-memory scratch DB on purpose: this fixture replays the whole migration
    // chain, and the runner commits each migration in its own transaction. On a
    // file-backed DB that is one fsync per migration (~1.9s locally, >13s on a
    // contended CI runner — it blew the 10s default timeout); in memory the same
    // chain is ~0.3s. Nothing asserted here needs on-disk durability.
    const database = new Database(":memory:");
    try {
      // Materialize the pre-redesign schema through 116 by temporarily marking
      // the consolidated migration as applied.
      database.run(`
        CREATE TABLE IF NOT EXISTS _migrations (
          version INTEGER PRIMARY KEY, name TEXT NOT NULL,
          applied_at TEXT NOT NULL, checksum TEXT NOT NULL
        )
      `);
      const migration117 = "117_unified_oauth.sql";
      const sql117 = migrationSql(migration117);
      database
        .prepare(
          "INSERT INTO _migrations (version, name, applied_at, checksum) VALUES (?, ?, ?, ?)",
        )
        .run(
          117,
          migration117.replace(".sql", ""),
          new Date().toISOString(),
          createHash("sha256").update(sql117).digest("hex"),
        );
      // 213 rebuilds script_connections with the post-117 columns; skip it with 117.
      markMigrationApplied(database, "213_script_connections_sql.sql");
      // 319 indexes the oauth tables that 117 creates; skip it with 117.
      markMigrationApplied(database, "319_user_fk_indexes.sql");
      runMigrations(database); // applies every migration except 117, 213 and 319

      const now = new Date().toISOString();
      // A user-created STANDALONE binding: source='user', arbitrary config_key
      // (the shape a real pre-redesign inline OR attached binding has — they are
      // indistinguishable by source/key, so neither the loose adopt-any-single-
      // referencer rule nor a source check is safe here).
      const bindingId = crypto.randomUUID();
      database.run(
        `INSERT INTO script_credential_bindings
          (id, config_key, allowed_hosts_json, header_template, scope, active, source,
           created_at, updated_at)
         VALUES (?, ?, ?, ?, 'global', 1, 'user', ?, ?)`,
        [
          bindingId,
          "SHARED_USER_KEY",
          JSON.stringify(["api.vendor.test"]),
          "Authorization: Bearer [REDACTED:SHARED_USER_KEY]",
          now,
          now,
        ],
      );
      // Exactly ONE connection references it — the loose COUNT=1 predicate would
      // wrongly adopt (hide + CASCADE-arm) this shared binding.
      const connectionId = crypto.randomUUID();
      database.run(
        `INSERT INTO script_connections (
          id, slug, kind, scope, base_url, allowed_hosts_json, credential_binding_id,
          generated_types, generated_runtime_json, generated_at, created_at, updated_at
        )
        VALUES (?, ?, 'graphql', 'global', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          connectionId,
          "attachVendor",
          "https://api.vendor.test",
          JSON.stringify(["api.vendor.test"]),
          bindingId,
          "export interface AttachVendorApi {}",
          JSON.stringify({ slug: "attachVendor", baseUrl: "https://api.vendor.test" }),
          now,
          now,
          now,
        ],
      );

      // Now run the consolidated migration for real (FKs off, mirroring the
      // runner's pass — the rebuild DROPs + RENAMEs a table in a reference cycle).
      database.run("PRAGMA foreign_keys = OFF");
      database.exec(sql117);
      database.run("PRAGMA foreign_keys = ON");

      const migrated = database
        .prepare<{ source: string; managed_by_connection_id: string | null }, [string]>(
          "SELECT source, managed_by_connection_id FROM script_credential_bindings WHERE id = ?",
        )
        .get(bindingId);
      // Stays standalone: not adopted, not reclassified.
      expect(migrated?.managed_by_connection_id).toBeNull();
      expect(migrated?.source).toBe("user");

      // And the connection does NOT get embedded auth backfilled off it.
      const conn = database
        .prepare<{ auth_type: string }, [string]>(
          "SELECT auth_type FROM script_connections WHERE id = ?",
        )
        .get(connectionId);
      expect(conn?.auth_type).toBe("none");
    } finally {
      database.close();
    }
  });

  test("OpenAPI connections can be registered from a spec URL", async () => {
    const server = serveOpenapiSpec(openapiSpec);
    try {
      const suffix = crypto.randomUUID().replace(/-/g, "");
      const connection = await upsertScriptConnection({
        slug: `urlVendor${suffix}`,
        kind: "openapi",
        baseUrl: server.baseUrl,
        openapiSpecUrl: server.url,
      });
      createdConnectionIds.push(connection.id);

      expect(connection.generationError).toBeNull();
      expect(connection.openapiSpecSourceKind).toBe("url");
      expect(connection.openapiSpecSource).toBe(server.url);
      expect(connection.openapiSpecJson).toBe(JSON.stringify(JSON.parse(openapiSpec)));
      expect(connection.openapiSpecEtag).toBe('"v1"');
      expect(connection.openapiSpecFetchedAt).toBeString();
      expect(server.requests).toEqual([
        {
          accept: "application/json, application/yaml;q=0.9, text/yaml;q=0.8, */*;q=0.5",
          ifNoneMatch: null,
        },
      ]);
      expect(connection.generatedTypes).toContain("getRepo");
    } finally {
      server.stop();
    }
  });

  test("OpenAPI spec fetch rejects redirects to unsafe hosts in production", async () => {
    process.env.NODE_ENV = "production";
    const requests: Array<{ url: string; redirect?: RequestRedirect }> = [];
    setOpenapiSpecFetchForTesting((async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      requests.push({ url, redirect: init?.redirect });
      if (url === "https://spec.vendor.test/openapi.json") {
        return new Response(null, {
          status: 302,
          headers: { location: "http://127.0.0.1/spec.json" },
        });
      }
      return new Response(openapiSpec, { status: 200 });
    }) as typeof fetch);

    await expect(fetchOpenapiSpec("https://spec.vendor.test/openapi.json")).rejects.toThrow(
      /private IPv4|insecure/,
    );
    expect(requests).toEqual([
      { url: "https://spec.vendor.test/openapi.json", redirect: "manual" },
    ]);
  });

  test("OpenAPI spec fetch fails closed when NODE_ENV is unset", async () => {
    // Production images often run with NODE_ENV undefined — the SSRF guard
    // must NOT treat that as development.
    delete process.env.NODE_ENV;
    delete process.env.ALLOW_PRIVATE_NETWORK_URLS;
    setOpenapiSpecFetchForTesting((async () => {
      throw new Error("fetch should not be reached for unsafe URLs");
    }) as unknown as typeof fetch);

    await expect(fetchOpenapiSpec("http://127.0.0.1/openapi.json")).rejects.toThrow(
      /private IPv4|insecure/,
    );

    // ...and the explicit override re-enables local fetches for dev setups.
    process.env.ALLOW_PRIVATE_NETWORK_URLS = "true";
    setOpenapiSpecFetchForTesting(
      (async () => new Response(openapiSpec, { status: 200 })) as unknown as typeof fetch,
    );
    const fetched = await fetchOpenapiSpec("http://127.0.0.1/openapi.json");
    expect(fetched.status).toBe("fetched");
  });

  test("YAML specs are accepted from a URL and canonicalized to JSON", async () => {
    const yamlSpec = [
      "openapi: 3.0.0",
      "info:",
      "  title: YamlVendor",
      "  version: 1.0.0",
      "paths:",
      "  /things/{id}:",
      "    get:",
      "      operationId: getThing",
      "      parameters:",
      "        - name: id",
      "          in: path",
      "          required: true",
      "          schema:",
      "            type: string",
      "      responses:",
      '        "200":',
      "          description: ok",
      "",
    ].join("\n");
    const server = serveOpenapiSpec(yamlSpec);
    try {
      const suffix = crypto.randomUUID().replace(/-/g, "");
      const connection = await upsertScriptConnection({
        slug: `yamlVendor${suffix}`,
        kind: "openapi",
        baseUrl: server.baseUrl,
        openapiSpecUrl: server.url,
      });
      createdConnectionIds.push(connection.id);

      expect(connection.generationError).toBeNull();
      // stored canonically as JSON regardless of the fetched format
      expect(JSON.parse(connection.openapiSpecJson ?? "{}")).toMatchObject({
        openapi: "3.0.0",
        info: { title: "YamlVendor" },
      });
      expect(connection.generatedTypes).toContain("getThing");
    } finally {
      server.stop();
    }
  });

  test("inline YAML specs are accepted and canonicalized to JSON", async () => {
    const suffix = crypto.randomUUID().replace(/-/g, "");
    const connection = await upsertScriptConnection({
      slug: `yamlInline${suffix}`,
      kind: "openapi",
      baseUrl: "https://api.yaml-inline.test",
      openapiSpecJson: [
        "openapi: 3.0.0",
        "info: { title: InlineYaml, version: 1.0.0 }",
        "paths:",
        "  /ping:",
        "    get:",
        "      operationId: ping",
        "      responses:",
        '        "200": { description: ok }',
      ].join("\n"),
    });
    createdConnectionIds.push(connection.id);

    expect(connection.generationError).toBeNull();
    expect(JSON.parse(connection.openapiSpecJson ?? "{}")).toMatchObject({
      info: { title: "InlineYaml" },
    });
    expect(connection.generatedTypes).toContain("ping");
  });

  test("refresh sends If-None-Match and only bumps fetched_at on 304", async () => {
    const server = serveOpenapiSpec(openapiSpec);
    try {
      const suffix = crypto.randomUUID().replace(/-/g, "");
      const connection = await upsertScriptConnection({
        slug: `etagVendor${suffix}`,
        kind: "openapi",
        baseUrl: server.baseUrl,
        openapiSpecUrl: server.url,
      });
      createdConnectionIds.push(connection.id);
      await Bun.sleep(5);

      const refreshed = await refreshScriptConnection(connection.id);

      expect(refreshed).toBeDefined();
      expect(refreshed?.version).toBe(connection.version);
      expect(refreshed?.openapiSpecEtag).toBe('"v1"');
      expect(refreshed?.generatedRuntimeJson).toBe(connection.generatedRuntimeJson);
      expect(refreshed?.openapiSpecFetchedAt).not.toBe(connection.openapiSpecFetchedAt);
      const specAccept = "application/json, application/yaml;q=0.9, text/yaml;q=0.8, */*;q=0.5";
      expect(server.requests).toEqual([
        { accept: specAccept, ifNoneMatch: null },
        { accept: specAccept, ifNoneMatch: '"v1"' },
      ]);
    } finally {
      server.stop();
    }
  });

  test("refresh updates changed URL specs and regenerates types", async () => {
    const server = serveOpenapiSpec(openapiSpec);
    try {
      const suffix = crypto.randomUUID().replace(/-/g, "");
      const connection = await upsertScriptConnection({
        slug: `changedVendor${suffix}`,
        kind: "openapi",
        baseUrl: server.baseUrl,
        openapiSpecUrl: server.url,
      });
      createdConnectionIds.push(connection.id);
      expect(connection.generatedTypes).not.toContain("listOrgRepos");

      server.setBody(specWithExtraOperation("listOrgRepos"), '"v2"');
      const refreshed = await refreshScriptConnection(connection.id);

      expect(refreshed?.version).toBe(connection.version + 1);
      expect(refreshed?.openapiSpecEtag).toBe('"v2"');
      expect(refreshed?.generationError).toBeNull();
      expect(refreshed?.generatedTypes).toContain("listOrgRepos");
      const descriptor = (await getScriptApiConnectionDescriptors()).find(
        (candidate) => candidate.slug === connection.slug,
      );
      expect(descriptor?.operations.some((operation) => operation.name === "listOrgRepos")).toBe(
        true,
      );
    } finally {
      server.stop();
    }
  });

  test("invalid fetched OpenAPI specs are stored with generation_error", async () => {
    const invalidSpec = JSON.stringify({
      openapi: "3.1.0",
      info: { title: "Invalid", version: "1.0.0" },
      paths: {},
    });
    const server = serveOpenapiSpec(invalidSpec);
    try {
      const suffix = crypto.randomUUID().replace(/-/g, "");
      const connection = await upsertScriptConnection({
        slug: `invalidVendor${suffix}`,
        kind: "openapi",
        baseUrl: server.baseUrl,
        openapiSpecUrl: server.url,
      });
      createdConnectionIds.push(connection.id);

      expect(connection.openapiSpecSourceKind).toBe("url");
      expect(connection.generationError).toContain("supported operations");
      expect(connection.generatedTypes).toBeNull();
    } finally {
      server.stop();
    }
  });

  test("invalid fetched spec content is rejected before storing a connection", async () => {
    const server = serveOpenapiSpec("{not-valid-json");
    try {
      const suffix = crypto.randomUUID().replace(/-/g, "");

      await expect(
        upsertScriptConnection({
          slug: `badContentVendor${suffix}`,
          kind: "openapi",
          baseUrl: server.baseUrl,
          openapiSpecUrl: server.url,
        }),
      ).rejects.toThrow(/valid JSON|valid YAML|JSON specs only/);

      const stored = await getDbClient().get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM script_connections WHERE slug = ?",
        [`badContentVendor${suffix}`],
      );
      expect(stored?.count).toBe(0);
    } finally {
      server.stop();
    }
  });

  test("script-connections tool registers OpenAPI connections from an agent header without FK failures", async () => {
    const suffix = crypto.randomUUID().replace(/-/g, "");
    const slug = `agentHeaderVendor${suffix}`;
    const configKey = `AGENT_HEADER_VENDOR_KEY_${suffix}`;
    const lead = await createAgent({
      name: `script-connections-lead-${crypto.randomUUID()}`,
      isLead: true,
      status: "idle",
    });
    const tool = scriptConnectionsTool();

    const result = (await tool.handler(
      {
        action: "upsert-openapi",
        slug,
        displayName: "Agent Header Vendor",
        baseUrl: "https://api.vendor.test",
        allowedHosts: ["api.vendor.test"],
        configKey,
        openapiSpecJson: openapiSpec,
      },
      meta(lead.id),
    )) as {
      structuredContent: { success: boolean; message: string; connections: Array<{ id: string }> };
    };

    expect(result.structuredContent.success).toBe(true);

    const dbClient = getDbClient();
    const connectionRow = await dbClient.get<{
      id: string;
      credential_binding_id: string | null;
      created_by: string | null;
      updated_by: string | null;
    }>(
      "SELECT id, credential_binding_id, created_by, updated_by FROM script_connections WHERE slug = ?",
      [slug],
    );
    expect(connectionRow).toBeDefined();
    expect(connectionRow?.created_by).toBeNull();
    expect(connectionRow?.updated_by).toBeNull();
    createdConnectionIds.push(connectionRow!.id);

    const bindingRow = await dbClient.get<{
      id: string;
      created_by: string | null;
      updated_by: string | null;
    }>("SELECT id, created_by, updated_by FROM script_credential_bindings WHERE config_key = ?", [
      configKey,
    ]);
    expect(bindingRow).toBeDefined();
    expect(bindingRow?.id).toBe(connectionRow?.credential_binding_id);
    expect(bindingRow?.created_by).toBeNull();
    expect(bindingRow?.updated_by).toBeNull();
    createdBindingIds.push(bindingRow!.id);
  });

  test("script-connections tool can upsert OpenAPI connections by URL and refresh them", async () => {
    const server = serveOpenapiSpec(openapiSpec);
    try {
      const suffix = crypto.randomUUID().replace(/-/g, "");
      const slug = `toolUrlVendor${suffix}`;
      const lead = await createAgent({
        name: `script-connections-tool-url-lead-${crypto.randomUUID()}`,
        isLead: true,
        status: "idle",
      });
      const tool = scriptConnectionsTool();

      const upsertResult = (await tool.handler(
        {
          action: "upsert-openapi",
          slug,
          displayName: "Tool URL Vendor",
          baseUrl: server.baseUrl,
          openapiSpecUrl: server.url,
        },
        meta(lead.id),
      )) as {
        structuredContent: { success: boolean; message: string };
      };

      expect(upsertResult.structuredContent.success).toBe(true);
      const row = await getDbClient().get<{ id: string }>(
        "SELECT id FROM script_connections WHERE slug = ?",
        [slug],
      );
      expect(row).toBeDefined();
      createdConnectionIds.push(row!.id);

      server.setBody(specWithExtraOperation("toolListOrgRepos"), '"v2"');
      const refreshResult = (await tool.handler(
        { action: "refresh", id: row!.id },
        meta(lead.id),
      )) as {
        structuredContent: { success: boolean; message: string };
      };

      expect(refreshResult.structuredContent.success).toBe(true);
      const refreshed = await getDbClient().get<{
        openapi_spec_etag: string | null;
        generated_types: string | null;
      }>("SELECT openapi_spec_etag, generated_types FROM script_connections WHERE id = ?", [
        row!.id,
      ]);
      expect(refreshed?.openapi_spec_etag).toBe('"v2"');
      expect(refreshed?.generated_types).toContain("toolListOrgRepos");
    } finally {
      server.stop();
    }
  });

  test("script-connections tool can upsert GraphQL connections", async () => {
    const suffix = crypto.randomUUID().replace(/-/g, "");
    const slug = `toolGraphql${suffix}`;
    const configKey = `TOOL_GRAPHQL_KEY_${suffix}`;
    const lead = await createAgent({
      name: `script-connections-tool-graphql-lead-${crypto.randomUUID()}`,
      isLead: true,
      status: "idle",
    });
    const tool = scriptConnectionsTool();

    const result = (await tool.handler(
      {
        action: "upsert-graphql",
        slug,
        displayName: "Tool GraphQL",
        baseUrl: "https://graphql.vendor.test/query",
        allowedHosts: ["graphql.vendor.test"],
        configKey,
      },
      meta(lead.id),
    )) as {
      structuredContent: { success: boolean; message: string };
    };

    expect(result.structuredContent.success).toBe(true);
    const row = await getDbClient().get<{
      id: string;
      kind: string;
      credential_binding_id: string | null;
      generated_types: string | null;
    }>(
      `SELECT id, kind, credential_binding_id, generated_types
         FROM script_connections WHERE slug = ?`,
      [slug],
    );
    expect(row?.kind).toBe("graphql");
    expect(row?.generated_types).toContain("graphql<T = JsonValue>");
    createdConnectionIds.push(row!.id);

    const bindingRow = await getDbClient().get<{ id: string; allowed_hosts_json: string }>(
      "SELECT id, allowed_hosts_json FROM script_credential_bindings WHERE config_key = ?",
      [configKey],
    );
    expect(bindingRow?.id).toBe(row?.credential_binding_id);
    expect(bindingRow?.allowed_hosts_json).toBe(JSON.stringify(["graphql.vendor.test"]));
    createdBindingIds.push(bindingRow!.id);
  });

  skip("ctx.api runtime emits plain fetch with credential placeholders", async () => {
    let observed: { url: string; authorization: string | null } | null = null;
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        observed = {
          url: req.url,
          authorization: req.headers.get("authorization"),
        };
        return Response.json({ full_name: "desplega-ai/agent-swarm", private: false });
      },
    });
    const binding = await upsertCredentialBinding({
      configKey: "RUNTIME_VENDOR_KEY",
      allowedHosts: ["127.0.0.1"],
      headerTemplate: "Authorization: Bearer [REDACTED:RUNTIME_VENDOR_KEY]",
    });
    createdBindingIds.push(binding.id);
    const secretConfig = await upsertSwarmConfig({
      scope: "global",
      key: "RUNTIME_VENDOR_KEY",
      value: "runtime-vendor-secret",
      isSecret: true,
    });
    createdConfigIds.push(secretConfig.id);
    const connection = await upsertScriptConnection({
      slug: "runtimeVendor",
      kind: "openapi",
      baseUrl: `http://127.0.0.1:${server.port}`,
      credentialBindingId: binding.id,
      openapiSpecJson: openapiSpec,
    });
    createdConnectionIds.push(connection.id);

    try {
      const output = await runScript({
        agentId: "agent-1",
        resources,
        egressSecrets: await buildScriptCredentialBindings({ agentId: "agent-1" }),
        apiConnections: await getScriptApiConnectionDescriptors(),
        source: `
          export default async (_args, ctx) => {
            return await ctx.api.runtimeVendor.getRepo({
              path: { owner: "desplega-ai", repo: "agent-swarm" },
              query: { include: "stats" },
            });
          };
        `,
      });

      expect(output.error).toBeUndefined();
      expect(output.result).toEqual({ full_name: "desplega-ai/agent-swarm", private: false });
      expect(observed).toEqual({
        url: `http://127.0.0.1:${server.port}/repos/desplega-ai/agent-swarm?include=stats`,
        authorization: "Bearer runtime-vendor-secret",
      });
    } finally {
      server.stop(true);
    }
  });
});
