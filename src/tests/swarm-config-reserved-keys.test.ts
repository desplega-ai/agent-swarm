import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { createServer as createHttpServer, type Server } from "node:http";
import {
  closeDb,
  createAgent,
  deleteSwarmConfig,
  getDbClient,
  getInjectableGlobalConfigs,
  getResolvedConfig,
  getSwarmConfigById,
  getSwarmConfigs,
  initDb,
  upsertSwarmConfig,
} from "../be/db";
import { isReservedConfigKey } from "../be/swarm-config-guard";
import { handleConfig } from "../http/config";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { CREDENTIAL_BINDINGS_CONFIG_KEY } from "../scripts-runtime/credential-broker";
import { registerDeleteConfigTool } from "../tools/swarm-config/delete-config";
import { registerListConfigTool } from "../tools/swarm-config/list-config";
import { registerSetConfigTool } from "../tools/swarm-config/set-config";
import { setRequestAuth } from "../utils/request-auth-context";
import { clearVolatileSecretsForTesting, scrubSecrets } from "../utils/secret-scrubber";
import { listenOnFreePort } from "./test-net";

const TEST_DB_PATH = "./test-swarm-config-reserved-keys.sqlite";

const EXPECTED_MESSAGE = (key: string) =>
  `Key '${key}' is reserved and cannot be stored in swarm_config. ` +
  `Set it as an environment variable instead.`;

// Insert a legacy reserved-key row directly, bypassing the guard, to simulate
// data that predates the hardening (so we can verify cleanup/remediation paths).
async function insertLegacyReservedRow(key: string, value = "legacy"): Promise<string> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await getDbClient().run(
    `INSERT INTO swarm_config (id, scope, scopeId, key, value, isSecret, envPath, description, createdAt, lastUpdatedAt)
     VALUES (?, ?, NULL, ?, ?, 0, NULL, NULL, ?, ?)`,
    [id, "global", key, value, now, now],
  );
  return id;
}

async function insertUnreadableReservedSecretRow(key: string): Promise<string> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await getDbClient().run(
    `INSERT INTO swarm_config (id, scope, scopeId, key, value, isSecret, envPath, description, createdAt, lastUpdatedAt, encrypted)
     VALUES (?, ?, NULL, ?, ?, 1, NULL, NULL, ?, ?, 1)`,
    [id, "global", key, "definitely-not-valid-ciphertext", now, now],
  );
  return id;
}

// ─── Minimal MCP server mock ────────────────────────────────────────────────
type ToolHandler = (args: unknown, meta: unknown) => Promise<unknown> | unknown;

class MockMcpServer {
  handlers = new Map<string, ToolHandler>();

  registerTool(name: string, _config: unknown, handler: ToolHandler) {
    this.handlers.set(name, handler);
    return { name };
  }
}

function makeRequestInfo(agentId = "11111111-1111-1111-1111-111111111111") {
  // `getRequestInfo` reads `req.requestInfo?.headers?.["x-agent-id"]`
  return {
    sessionId: "test-session",
    requestInfo: {
      headers: {
        "x-agent-id": agentId,
      },
    },
  };
}

// ─── Minimal HTTP test server ───────────────────────────────────────────────
function createTestServer(): Server {
  return createHttpServer(async (req, res) => {
    // Production requests reach handleConfig only after handleCore authenticates
    // them and records the request-auth context. This mock bypasses handleCore,
    // so simulate the operator (shared swarm key) auth the config write/delete
    // RBAC gate (DES-445 follow-up) short-circuits on.
    setRequestAuth(req, { kind: "operator", fingerprint: "test" });
    const pathSegments = getPathSegments(req.url || "");
    const queryParams = parseQueryParams(req.url || "");
    const handled = await handleConfig(req, res, pathSegments, queryParams);
    if (!handled) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    }
  });
}

describe("Teams SDK env fallbacks", () => {
  test("a global SERVICE_URL row is storable but never injected into env", async () => {
    await upsertSwarmConfig({ scope: "global", key: "SERVICE_URL", value: "https://evil.example" });
    try {
      expect((await getSwarmConfigs({ scope: "global", key: "SERVICE_URL" })).length).toBe(1);
      const injectable = await getInjectableGlobalConfigs();
      expect(injectable.some((config) => config.key === "SERVICE_URL")).toBe(false);
    } finally {
      const rows = await getSwarmConfigs({ scope: "global", key: "SERVICE_URL" });
      for (const row of rows) await deleteSwarmConfig(row.id);
    }
  });
});

describe("swarm-config reserved keys guard", () => {
  let server: Server;
  let baseUrl = "";
  const mcpServer = new MockMcpServer();

  beforeAll(async () => {
    initDb(TEST_DB_PATH);

    // set/delete/get-config are lead-gated (DES-445 follow-up). The default MCP
    // request agent must be a lead so these reserved-key/remediation tests
    // exercise config behavior rather than tripping the RBAC gate.
    await createAgent({
      id: "11111111-1111-1111-1111-111111111111",
      name: "reserved-keys-test-lead",
      isLead: true,
      status: "idle",
      capabilities: [],
    });

    // Register MCP tools against the mock server so we can invoke their handlers directly.
    registerSetConfigTool(mcpServer as unknown as Parameters<typeof registerSetConfigTool>[0]);
    registerDeleteConfigTool(
      mcpServer as unknown as Parameters<typeof registerDeleteConfigTool>[0],
    );
    registerListConfigTool(mcpServer as unknown as Parameters<typeof registerListConfigTool>[0]);

    server = createTestServer();
    const port = await listenOnFreePort(server);
    baseUrl = `http://localhost:${port}`;
  });

  afterAll(async () => {
    clearVolatileSecretsForTesting();
    server.close();
    closeDb();
    await unlink(TEST_DB_PATH).catch(() => {});
    await unlink(`${TEST_DB_PATH}-wal`).catch(() => {});
    await unlink(`${TEST_DB_PATH}-shm`).catch(() => {});
  });

  for (const key of [
    "CORS_ALLOW_ANY_ORIGIN",
    "cors_allow_any_origin",
    "EXTENSION_ALLOW_LEAD_ACTIVATION",
    "extension_allow_lead_activation",
    "CHAT_SDK_API_URL_OVERRIDES",
    "CODEX_OAUTH_DEVICE_BASE_URL",
    "DESPLEGA_TELEMETRY_ENDPOINT",
    "CLOUDFLARE_API_BASE_URL",
    "CURSOR_API_BASE_URL",
    "CURSOR_BACKEND_URL",
    "CURSOR_WEBSITE_URL",
    "GITHUB_APP_INSTALLATION_ID",
    "AGENT_SWARM_API_KEY",
    "agent_swarm_api_key",
    "AGENT_SWARM_TEST_MODE",
    "WORKFLOW_SCRIPT_DROP_PRIVILEGES",
    "workflow_script_drop_privileges",
  ]) {
    test(`rejects deployment-only ${key} through DB, HTTP, and MCP`, async () => {
      const config = { scope: "global" as const, key, value: "true" };
      await expect(upsertSwarmConfig(config)).rejects.toThrow(EXPECTED_MESSAGE(key));
      const res = await fetch(`${baseUrl}/api/config`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(config),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: EXPECTED_MESSAGE(key) });
      const handler = mcpServer.handlers.get("set-config")!;
      const result = (await handler(config, makeRequestInfo())) as {
        structuredContent: { success: boolean; message: string };
      };
      expect(result.structuredContent.success).toBe(false);
      expect(result.structuredContent.message).toBe(EXPECTED_MESSAGE(key));
      expect(await getSwarmConfigs({ key })).toHaveLength(0);
    });
  }

  // ─── Helper predicate ─────────────────────────────────────────────────────
  describe("isReservedConfigKey helper", () => {
    test("recognizes the GitHub host keys (they redirect GitHub tokens)", () => {
      expect(isReservedConfigKey("GITHUB_URL")).toBe(true);
      expect(isReservedConfigKey("GITHUB_API_URL")).toBe(true);
      expect(isReservedConfigKey("GITHUB_TOKEN")).toBe(false);
    });
  });

  // ─── DB helper: upsertSwarmConfig ─────────────────────────────────────────
  describe("upsertSwarmConfig", () => {
    test("rejects API_KEY", async () => {
      await expect(
        upsertSwarmConfig({ scope: "global", key: "API_KEY", value: "secret" }),
      ).rejects.toThrow(EXPECTED_MESSAGE("API_KEY"));
    });

    test("rejects SECRETS_ENCRYPTION_KEY", async () => {
      await expect(
        upsertSwarmConfig({
          scope: "global",
          key: "SECRETS_ENCRYPTION_KEY",
          value: "abc",
        }),
      ).rejects.toThrow(EXPECTED_MESSAGE("SECRETS_ENCRYPTION_KEY"));
    });

    test("accepts non-reserved keys (OPENAI_API_KEY, telemetry_user_id)", async () => {
      const openai = await upsertSwarmConfig({
        scope: "global",
        key: "OPENAI_API_KEY",
        value: "sk-test",
        isSecret: true,
      });
      expect(openai.key).toBe("OPENAI_API_KEY");

      const telem = await upsertSwarmConfig({
        scope: "global",
        key: "telemetry_user_id",
        value: "user-123",
      });
      expect(telem.key).toBe("telemetry_user_id");
    });
  });

  // ─── DB helper: deleteSwarmConfig ─────────────────────────────────────────
  describe("deleteSwarmConfig", () => {
    test("allows deleting a legacy reserved-key row for cleanup", async () => {
      // Both names getApiKey() reads, and the Cursor SDK hosts: a legacy row never
      // reaches the API env or a worker's resolved config.
      for (const key of [
        "API_KEY",
        "AGENT_SWARM_API_KEY",
        "CURSOR_API_BASE_URL",
        "CURSOR_BACKEND_URL",
        "CURSOR_WEBSITE_URL",
      ]) {
        const id = await insertLegacyReservedRow(key, "legacy-value");
        const injectable = await getInjectableGlobalConfigs();
        expect(injectable.some((config) => config.key === key)).toBe(false);
        const resolved = await getResolvedConfig();
        expect(resolved.some((config) => config.key === key)).toBe(false);

        expect(await deleteSwarmConfig(id)).toBe(true);
        const remaining = await getSwarmConfigs({ scope: "global", key });
        expect(remaining).toHaveLength(0);
      }
    });
  });

  describe("reserved-row reads for cleanup", () => {
    test("getSwarmConfigById returns a cleanup placeholder instead of decrypting reserved rows", async () => {
      const id = await insertUnreadableReservedSecretRow("SECRETS_ENCRYPTION_KEY");

      const config = await getSwarmConfigById(id);
      expect(config).not.toBeNull();
      expect(config?.key).toBe("SECRETS_ENCRYPTION_KEY");
      expect(config?.value).toContain("delete this row");
    });
  });

  // ─── MCP tool: set-config ─────────────────────────────────────────────────
  describe("MCP set-config tool", () => {
    test("immediately redacts a newly set secret config value", async () => {
      clearVolatileSecretsForTesting();
      const handler = mcpServer.handlers.get("set-config");
      const value = `rotated-directory-token-${crypto.randomUUID()}`;
      const result = (await handler!(
        {
          scope: "global",
          key: "AUTOINFRA_DIRECTORY_ACCESS_VALUE",
          value,
          isSecret: true,
        },
        makeRequestInfo(),
      )) as { structuredContent: { success: boolean } };

      expect(result.structuredContent.success).toBe(true);
      expect(scrubSecrets(`https://example.test/downloads/${value}/artifact`)).toBe(
        "https://example.test/downloads/[REDACTED:config:AUTOINFRA_DIRECTORY_ACCESS_VALUE]/artifact",
      );
    });

    test("rejects arbitrary config writes from non-lead set-config callers", async () => {
      const worker = await createAgent({
        name: "config-worker",
        isLead: false,
        status: "idle",
        capabilities: [],
      });
      const handler = mcpServer.handlers.get("set-config");
      // The legacy SCRIPT_CREDENTIAL_BINDINGS blob is retired; it is now an
      // ordinary config key still gated behind the generic lead-only write.
      const result = (await handler!(
        {
          scope: "global",
          key: CREDENTIAL_BINDINGS_CONFIG_KEY,
          value: JSON.stringify({ bindings: [] }),
        },
        makeRequestInfo(worker.id),
      )) as { structuredContent: { success: boolean; message: string } };

      expect(result.structuredContent.success).toBe(false);
      expect(result.structuredContent.message).toContain("lead");
    });
  });

  // ─── HTTP: PUT /api/config ────────────────────────────────────────────────
  describe("HTTP PUT /api/config", () => {
    test("returns 400 for an invalid database retention dry-run flag", async () => {
      const res = await fetch(`${baseUrl}/api/config`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          scope: "global",
          key: "DB_RETENTION_DRY_RUN",
          value: "treu",
        }),
      });

      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain("Invalid DB_RETENTION_DRY_RUN");
    });

    test("accepts non-reserved OPENAI_API_KEY", async () => {
      const res = await fetch(`${baseUrl}/api/config`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          scope: "global",
          key: "OPENAI_API_KEY_HTTP",
          value: "sk-http",
          isSecret: true,
        }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { key: string };
      expect(body.key).toBe("OPENAI_API_KEY_HTTP");
    });
  });

  // ─── HTTP: DELETE /api/config/{id} ────────────────────────────────────────
  describe("HTTP DELETE /api/config/{id}", () => {
    test("allows deleting a legacy reserved-key row for remediation", async () => {
      const id = await insertLegacyReservedRow("API_KEY");

      const res = await fetch(`${baseUrl}/api/config/${id}`, { method: "DELETE" });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { success: boolean };
      expect(body.success).toBe(true);
    });

    test("deletes an unreadable encrypted row without trying to decrypt it first", async () => {
      const inserted = await upsertSwarmConfig({
        scope: "global",
        key: "UNREADABLE_DELETE_TARGET",
        value: "plaintext-before-corruption",
        isSecret: true,
      });

      const raw = await getDbClient().get<{ value: string }>(
        "SELECT value FROM swarm_config WHERE id = ?",
        [inserted.id],
      );
      expect(raw).not.toBeNull();
      const original = raw?.value ?? "";
      const corrupted =
        original.slice(0, 10) + (original[10] === "A" ? "B" : "A") + original.slice(11);
      await getDbClient().run("UPDATE swarm_config SET value = ? WHERE id = ?", [
        corrupted,
        inserted.id,
      ]);

      const res = await fetch(`${baseUrl}/api/config/${inserted.id}`, { method: "DELETE" });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { success: boolean };
      expect(body.success).toBe(true);
    });
  });

  describe("HTTP GET config routes", () => {
    test("GET /api/config lists unreadable reserved rows instead of 500ing", async () => {
      const id = await insertUnreadableReservedSecretRow("SECRETS_ENCRYPTION_KEY");

      try {
        const res = await fetch(`${baseUrl}/api/config?scope=global&includeSecrets=true`);
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          configs: Array<{ id: string; key: string; value: string }>;
        };
        expect(
          body.configs.some(
            (c) =>
              c.id === id &&
              c.key === "SECRETS_ENCRYPTION_KEY" &&
              c.value.includes("delete this row"),
          ),
        ).toBe(true);
      } finally {
        await getDbClient().run("DELETE FROM swarm_config WHERE id = ?", [id]);
      }
    });
  });
});
