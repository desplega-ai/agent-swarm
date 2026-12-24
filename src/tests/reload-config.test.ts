import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { createServer as createHttpServer, type Server } from "node:http";
import { initAgentMail, resetAgentMail } from "../agentmail";
import {
  closeDb,
  deleteSwarmConfig,
  getDbClient,
  getResolvedConfig,
  initDb,
  upsertSwarmConfig,
} from "../be/db";
import { getEmbeddingProvider, resetEmbeddingProvider } from "../be/memory";
import { initGitHub, resetGitHub } from "../github";
import {
  __resetInjectedEnvTracking,
  _autoReloadStatsForTests,
  _resetAutoReloadForTests,
  flushPendingIntegrationsReload,
  loadGlobalConfigsIntoEnv,
  reloadGlobalConfigsAndIntegrations,
  scheduleIntegrationsReload,
} from "../http/core";
import { isOriginAllowedForCredentials } from "../http/utils";

const TEST_DB_PATH = "./test-reload-config.sqlite";
const INTEGRATION_DISABLE_KEYS = [
  "AGENTMAIL_DISABLE",
  "GITHUB_DISABLE",
  "JIRA_DISABLE",
  "LINEAR_DISABLE",
  "SLACK_DISABLE",
] as const;
const originalIntegrationDisableValues = new Map<
  (typeof INTEGRATION_DISABLE_KEYS)[number],
  string | undefined
>();

beforeAll(() => {
  for (const key of INTEGRATION_DISABLE_KEYS) {
    originalIntegrationDisableValues.set(key, process.env[key]);
    process.env[key] = "true";
  }
  _resetAutoReloadForTests();
});

afterAll(() => {
  for (const key of INTEGRATION_DISABLE_KEYS) {
    const originalValue = originalIntegrationDisableValues.get(key);
    if (originalValue === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = originalValue;
    }
  }
  originalIntegrationDisableValues.clear();
});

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

// Minimal HTTP handler for the reload-config endpoint
function createTestServer(): Server {
  return createHttpServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/internal/reload-config") {
      try {
        const updated = await loadGlobalConfigsIntoEnv(true);

        const integrations: string[] = [];

        resetAgentMail();
        if (initAgentMail()) integrations.push("agentmail");

        resetGitHub();
        if (initGitHub()) integrations.push("github");

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            success: true,
            configsLoaded: updated.length,
            keysUpdated: updated,
            integrationsReinitialized: integrations,
          }),
        );
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Failed to reload config", details: message }));
      }
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });
}

describe("reload-config", () => {
  let server: Server;

  // Track env keys we set so we can clean them up
  const envKeysToClean: string[] = [];

  beforeAll(async () => {
    initDb(TEST_DB_PATH);

    server = createTestServer();
  });

  afterAll(async () => {
    server.close();
    closeDb();
    // Clean up env vars we set
    for (const key of envKeysToClean) {
      delete process.env[key];
    }
    await unlink(TEST_DB_PATH).catch(() => {});
  });

  test("loadGlobalConfigsIntoEnv loads DB configs into process.env", async () => {
    const testKey = `__TEST_RELOAD_KEY_${Date.now()}`;
    envKeysToClean.push(testKey);

    await upsertSwarmConfig({
      scope: "global",
      key: testKey,
      value: "test-value-123",
    });

    const updated = await loadGlobalConfigsIntoEnv(false);
    expect(updated).toContain(testKey);
    expect(process.env[testKey]).toBe("test-value-123");
  });

  test("loadGlobalConfigsIntoEnv does not override existing env vars when override=false", async () => {
    const testKey = `__TEST_NO_OVERRIDE_${Date.now()}`;
    envKeysToClean.push(testKey);

    process.env[testKey] = "original-value";

    await upsertSwarmConfig({
      scope: "global",
      key: testKey,
      value: "db-value",
    });

    const updated = await loadGlobalConfigsIntoEnv(false);
    expect(updated).not.toContain(testKey);
    expect(process.env[testKey]).toBe("original-value");
  });

  test("loadGlobalConfigsIntoEnv skips legacy reserved keys instead of injecting them", async () => {
    for (const [key, stored, deployed] of [
      ["API_KEY", "legacy-api-key", undefined],
      ["AGENT_SWARM_TEST_MODE", "false", "true"],
    ] as const) {
      const original = process.env[key];
      const rowId = await insertLegacyReservedRow(key, stored);
      try {
        if (deployed === undefined) delete process.env[key];
        else process.env[key] = deployed;

        expect(await loadGlobalConfigsIntoEnv(true)).not.toContain(key);
        expect(process.env[key]).toBe(deployed);

        if (key === "AGENT_SWARM_TEST_MODE") {
          // The worker entrypoint exports rows from /api/config/resolved at boot.
          expect((await getResolvedConfig()).map((config) => config.key)).not.toContain(key);
        }
      } finally {
        if (original === undefined) delete process.env[key];
        else process.env[key] = original;
        await deleteSwarmConfig(rowId);
      }
    }
  });

  test("stored CORS bypass cannot enable or override deployment CORS at boot or reload", async () => {
    const key = "CORS_ALLOW_ANY_ORIGIN";
    const original = process.env[key];
    const rowId = await insertLegacyReservedRow(key, "true");
    try {
      for (const override of [false, true]) {
        delete process.env[key];
        expect(await loadGlobalConfigsIntoEnv(override)).not.toContain(key);
        expect(process.env[key]).toBeUndefined();
        expect(isOriginAllowedForCredentials("https://attacker.invalid")).toBe(false);
        process.env[key] = "false";
        await loadGlobalConfigsIntoEnv(override);
        expect(process.env[key]).toBe("false");
        process.env[key] = "true";
        await loadGlobalConfigsIntoEnv(override);
        expect(process.env[key]).toBe("true");
        expect(isOriginAllowedForCredentials("https://attacker.invalid")).toBe(false);
      }
    } finally {
      await deleteSwarmConfig(rowId);
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    }
  });

  test("stored lead activation gate cannot override the deployment at boot or reload", async () => {
    const key = "EXTENSION_ALLOW_LEAD_ACTIVATION";
    const original = process.env[key];
    const rowId = await insertLegacyReservedRow(key, "true");
    try {
      process.env[key] = "false";
      for (const override of [false, true]) {
        expect(await loadGlobalConfigsIntoEnv(override)).not.toContain(key);
        expect(process.env[key]).toBe("false");
      }
    } finally {
      await deleteSwarmConfig(rowId);
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    }
  });

  test("loadGlobalConfigsIntoEnv skips unreadable reserved secret rows before decrypting them", async () => {
    const id = await insertUnreadableReservedSecretRow("SECRETS_ENCRYPTION_KEY");

    try {
      delete process.env.SECRETS_ENCRYPTION_KEY;
      const updated = await loadGlobalConfigsIntoEnv(true);
      expect(updated).not.toContain("SECRETS_ENCRYPTION_KEY");
      expect(process.env.SECRETS_ENCRYPTION_KEY).toBeUndefined();
    } finally {
      await getDbClient().run("DELETE FROM swarm_config WHERE id = ?", [id]);
    }
  });

  // Regression: EMBEDDING_API_KEY / OPENAI_API_KEY used to be read once at
  // OpenAIEmbeddingProvider construction and never revisited, so a key set
  // (or rotated) via the dashboard/API stayed inert until the API process
  // restarted (customer-reported, Jan Carbonell 2026-09-16: valid key,
  // reload reported it loaded, embeddings still stayed off). Assert the
  // full path: no key -> provider unconfigured -> config write + reload ->
  // provider live, without a restart.
  test("reload turns embeddings on without a restart once a key lands via config", async () => {
    const originalEmbeddingKey = process.env.EMBEDDING_API_KEY;
    const originalOpenAiKey = process.env.OPENAI_API_KEY;
    delete process.env.EMBEDDING_API_KEY;
    delete process.env.OPENAI_API_KEY;
    resetEmbeddingProvider();
    expect(getEmbeddingProvider().isConfigured()).toBe(false);

    const config = await upsertSwarmConfig({
      scope: "global",
      key: "EMBEDDING_API_KEY",
      value: "sk-test-not-a-real-key",
      isSecret: true,
    });

    try {
      const result = await reloadGlobalConfigsAndIntegrations();
      expect(result.keysUpdated).toContain("EMBEDDING_API_KEY");
      expect(result.integrationsReinitialized).toContain("embeddings");
      expect(getEmbeddingProvider().isConfigured()).toBe(true);
    } finally {
      await deleteSwarmConfig(config.id);
      delete process.env.EMBEDDING_API_KEY;
      if (originalOpenAiKey === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = originalOpenAiKey;
      }
      resetEmbeddingProvider();
      if (originalEmbeddingKey !== undefined) {
        process.env.EMBEDDING_API_KEY = originalEmbeddingKey;
      }
    }
  });

  // Regression: injection used to be one-way. Deleting a global row left the
  // previously-injected value live in process.env until the process restarted,
  // so "reset to default" in the dashboard silently did nothing.
  test("deleting a global row un-injects it from process.env on reload", async () => {
    const testKey = `__TEST_UNINJECT_${Date.now()}`;
    envKeysToClean.push(testKey);
    __resetInjectedEnvTracking();
    delete process.env[testKey];

    const config = await upsertSwarmConfig({
      scope: "global",
      key: testKey,
      value: "from-db",
      isSecret: false,
    });
    await loadGlobalConfigsIntoEnv(true);
    expect(process.env[testKey]).toBe("from-db");

    await deleteSwarmConfig(config.id);
    const updated = await loadGlobalConfigsIntoEnv(true);

    // Key was absent before injection → it must be absent again, and the
    // un-injection must be reported so the UI can show what changed.
    expect(process.env[testKey]).toBeUndefined();
    expect(updated).toContain(testKey);
  });

  test("un-injection restores the pre-existing deployment env value", async () => {
    const testKey = `__TEST_UNINJECT_RESTORE_${Date.now()}`;
    envKeysToClean.push(testKey);
    __resetInjectedEnvTracking();
    process.env[testKey] = "from-deploy-env";

    const config = await upsertSwarmConfig({
      scope: "global",
      key: testKey,
      value: "from-db",
      isSecret: false,
    });
    // override=true mirrors the reload path, where the DB wins over env.
    await loadGlobalConfigsIntoEnv(true);
    expect(process.env[testKey]).toBe("from-db");

    await deleteSwarmConfig(config.id);
    await loadGlobalConfigsIntoEnv(true);

    expect(process.env[testKey]).toBe("from-deploy-env");
  });

  test("repeated reloads keep the original pre-injection value, not the injected one", async () => {
    const testKey = `__TEST_UNINJECT_STABLE_${Date.now()}`;
    envKeysToClean.push(testKey);
    __resetInjectedEnvTracking();
    process.env[testKey] = "original";

    const config = await upsertSwarmConfig({
      scope: "global",
      key: testKey,
      value: "v1",
      isSecret: false,
    });
    await loadGlobalConfigsIntoEnv(true);
    await upsertSwarmConfig({ scope: "global", key: testKey, value: "v2", isSecret: false });
    await loadGlobalConfigsIntoEnv(true);
    expect(process.env[testKey]).toBe("v2");

    await deleteSwarmConfig(config.id);
    await loadGlobalConfigsIntoEnv(true);

    // Must fall back to "original", NOT to the intermediate injected "v1".
    expect(process.env[testKey]).toBe("original");
  });
});

describe("auto-reload debouncer", () => {
  // The reload path reinitializes every integration. Keep these tests focused
  // on debounce semantics rather than local .env / CI credential side effects.

  beforeEach(async () => {
    // Drain any reload state that leaked from earlier test files in the full
    // suite (e.g. swarm-config-reserved-keys.test.ts does global PUT/DELETE on
    // /api/config, which schedules a 250ms reload). If we reset() while a
    // prior timer was still mid-flight, the leaked .finally() can race against
    // our test body and stomp the module state — first symptom is
    // `expect(pending).toBe(true)` failing because `inFlightReload` was still
    // truthy when `scheduleIntegrationsReload` ran. Flush first, then reset.
    await flushPendingIntegrationsReload();
    _resetAutoReloadForTests();
  });

  test("scheduleIntegrationsReload runs reload after the debounce window", async () => {
    const testKey = `__TEST_AUTO_RELOAD_RUNS_${Date.now()}`;
    await upsertSwarmConfig({ scope: "global", key: testKey, value: "fresh" });
    delete process.env[testKey];

    scheduleIntegrationsReload(50);
    expect(_autoReloadStatsForTests().pending).toBe(true);

    await flushPendingIntegrationsReload();

    expect(_autoReloadStatsForTests().invocations).toBe(1);
    expect(process.env[testKey]).toBe("fresh");

    delete process.env[testKey];
  });

  test("rapid scheduleIntegrationsReload calls coalesce into one reload", async () => {
    const testKey = `__TEST_COALESCE_${Date.now()}`;
    await upsertSwarmConfig({ scope: "global", key: testKey, value: "v1" });

    scheduleIntegrationsReload(100);
    scheduleIntegrationsReload(100);
    scheduleIntegrationsReload(100);
    scheduleIntegrationsReload(100);

    expect(_autoReloadStatsForTests().invocations).toBe(0);

    await flushPendingIntegrationsReload();

    expect(_autoReloadStatsForTests().invocations).toBe(1);

    delete process.env[testKey];
  });

  test("schedule during in-flight reload triggers exactly one rerun", async () => {
    const testKey = `__TEST_RERUN_${Date.now()}`;
    await upsertSwarmConfig({ scope: "global", key: testKey, value: "first" });

    scheduleIntegrationsReload(20);
    // Wait just past the debounce so the first reload is in-flight, then
    // schedule again. The second call should defer to a rerun, not a parallel
    // reload.
    await new Promise((r) => setTimeout(r, 25));
    scheduleIntegrationsReload(20);
    scheduleIntegrationsReload(20); // collapses with the rerun-pending flag

    await flushPendingIntegrationsReload();

    // First run + one rerun = 2 invocations total.
    expect(_autoReloadStatsForTests().invocations).toBe(2);

    delete process.env[testKey];
  });

  test("an explicit reload replaces the pending debounced one", async () => {
    const testKey = `__TEST_EXPLICIT_${Date.now()}`;
    await upsertSwarmConfig({ scope: "global", key: testKey, value: "saved" });
    scheduleIntegrationsReload(20);

    await reloadGlobalConfigsAndIntegrations();

    expect(process.env[testKey]).toBe("saved");
    expect(_autoReloadStatsForTests()).toEqual({ invocations: 0, pending: false });

    delete process.env[testKey];
  });

  test("auto-reload reflects an updated value (override semantics)", async () => {
    const testKey = `__TEST_OVERRIDE_LIVE_${Date.now()}`;
    process.env[testKey] = "shipped-by-deploy";

    // Pre-existing env set manually here; reload (and boot) use override=true.
    await upsertSwarmConfig({ scope: "global", key: testKey, value: "from-config" });
    scheduleIntegrationsReload(20);

    await flushPendingIntegrationsReload();

    expect(process.env[testKey]).toBe("from-config");
    delete process.env[testKey];
  });
});
