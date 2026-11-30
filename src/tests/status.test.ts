/**
 * Unit tests for the Phase 1 `/status` endpoint and its DB helpers.
 *
 * Coverage:
 *   - Identity: defaults vs. all-envs-set.
 *   - Setup state machine: per-milestone permutations (env presence,
 *     OAuth row presence, Jira cloudId, agent activity, completed task).
 *   - DB helpers: `getLiveAgentCounts`, `getInstanceActivity`,
 *     `hasFirstCompletedTask`.
 *   - `validateProviderCredentials` error sanitization (mocked fetch).
 *   - Test-connection cache flips harness.state to `verified`.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeDb,
  createAgent,
  createScheduledTask,
  createWorkflow,
  getDbClient,
  getInstanceActivity,
  getLiveAgentCounts,
  hasFirstCompletedTask,
  initDb,
  setAgentHarnessProvider,
  updateAgentActivity,
  updateAgentCredStatus,
} from "../be/db";
import { storeOAuthTokens, upsertOAuthApp } from "../be/db-queries/oauth";
import { resetEmbeddingProvider } from "../be/memory";
import { validateProviderCredentials } from "../commands/provider-credentials";
import {
  _resetTestConnectionCache,
  buildStatusPayload,
  computeHealth,
  rollupCredStatusForProvider,
  type SetupMilestone,
} from "../http/status";
import { setSlackConnectionState } from "../slack/connection-state";
import type { AgentCredStatus } from "../types";

// Helper for tests: stamp an agent row with a cred_status snapshot so the
// `/status` endpoint sees it. Mirrors what the worker boot loop does via
// `PUT /api/agents/:id/credential-status` after migration 055.
async function seedCredStatus(
  agentId: string,
  harnessProvider: "claude" | "codex" | "pi" | "devin" | "claude-managed" | "opencode",
  partial: Partial<AgentCredStatus> = {},
): Promise<void> {
  await setAgentHarnessProvider(agentId, harnessProvider);
  const now = Date.now();
  await updateAgentCredStatus(agentId, {
    ready: true,
    missing: [],
    satisfiedBy: "env",
    hint: null,
    liveTest: null,
    reportedAt: now,
    reportKind: "boot",
    ...partial,
  });
}

const TEST_DB_PATH = "./test-status.sqlite";

async function removeDbFiles(path: string): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(path + suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

// All tests share a fresh DB. Per-test isolation comes from `clearTables` +
// process.env reset in `beforeEach`.
const ENV_KEYS_TO_RESET = [
  "SWARM_CLOUD",
  "SWARM_ORG_NAME",
  "SWARM_ORG_WEBSITE",
  "SWARM_ORG_ID",
  "SWARM_ORG_LOGO_URL",
  "SWARM_BRAND_COLOR",
  "SWARM_MARKETING_URL",
  "SWARM_HIDE_CLOUD_PROMO",
  "APP_URL",
  "DASHBOARD_URL",
  "HARNESS_PROVIDER",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "EMBEDDING_API_KEY",
  "OPENROUTER_API_KEY",
  "CODEX_OAUTH",
  "DEVIN_API_KEY",
  "DEVIN_ORG_ID",
  "SLACK_BOT_TOKEN",
  "SLACK_APP_TOKEN",
  "SLACK_SIGNING_SECRET",
  "SLACK_MODE",
  "SLACK_DISABLE",
  "GITHUB_WEBHOOK_SECRET",
  "GITHUB_APP_ID",
  "GITHUB_APP_PRIVATE_KEY",
  "GITHUB_URL",
  "GITHUB_API_URL",
  "AGENT_FS_API_URL",
  "API_AGENT_FS_API_KEY",
  "AGENT_FS_API_KEY",
  "AGENT_FS_DEFAULT_ORG_ID",
  "AGENT_FS_SHARED_ORG_ID",
  "AGENT_FS_DEFAULT_DRIVE_ID",
  "GSC_SERVICE_ACCOUNT_BASE64",
  "GSC_SERVICE_ACCOUNT_JSON",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "AGENTMAIL_API_KEY",
  "AGENTMAIL_DISABLE",
  "ANONYMIZED_TELEMETRY",
];

const savedEnv = new Map<string, string | undefined>();

function snapshotEnv() {
  for (const k of ENV_KEYS_TO_RESET) savedEnv.set(k, process.env[k]);
}

function clearEnv() {
  for (const k of ENV_KEYS_TO_RESET) {
    delete process.env[k];
  }
  // The embedding provider memoizes its API key at construction (see
  // OpenAIEmbeddingProvider); reset the singleton so embeddingsMilestone()
  // (which now reads the live provider, not process.env directly) reflects
  // whatever this test just set/cleared instead of a stale prior test's key.
  resetEmbeddingProvider();
}

function restoreEnv() {
  for (const k of ENV_KEYS_TO_RESET) {
    const v = savedEnv.get(k);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

async function clearTables() {
  const client = getDbClient();
  await client.run("DELETE FROM workflow_run_steps");
  await client.run("DELETE FROM workflow_runs");
  await client.run("DELETE FROM workflows");
  await client.run("DELETE FROM scheduled_tasks");
  await client.run("DELETE FROM agent_tasks");
  await client.run("DELETE FROM agents");
  await client.run("DELETE FROM oauth_authorizations");
  await client.run("DELETE FROM oauth_apps");
}

beforeAll(async () => {
  snapshotEnv();
  await removeDbFiles(TEST_DB_PATH);
  initDb(TEST_DB_PATH);
});

afterAll(async () => {
  closeDb();
  await removeDbFiles(TEST_DB_PATH);
  restoreEnv();
});

beforeEach(async () => {
  clearEnv();
  await clearTables();
  _resetTestConnectionCache();
  setSlackConnectionState("disconnected");
});

afterEach(() => {
  clearEnv();
});

// ─── Identity ────────────────────────────────────────────────────────────────

describe("buildStatusPayload — identity", () => {
  test("defaults when no SWARM_* envs set", async () => {
    const payload = await buildStatusPayload();
    expect(payload.identity).toEqual({
      name: "Swarm",
      logo_url: null,
      brand_color: null,
      is_cloud: false,
      marketing_url: null,
      hide_cloud_promo: false,
      org_id: null,
      dashboard_url: null,
    });
  });

  test("reflects SWARM_* envs when all set", async () => {
    process.env.SWARM_CLOUD = "true";
    process.env.SWARM_ORG_NAME = "Acme";
    process.env.SWARM_ORG_WEBSITE = "https://www.acme.example/hello";
    process.env.SWARM_ORG_ID = "org_acme_123";
    process.env.SWARM_ORG_LOGO_URL = "https://acme.example/logo.png";
    process.env.SWARM_BRAND_COLOR = "#ff5500";
    process.env.SWARM_MARKETING_URL = "https://swarm.acme.example";
    process.env.SWARM_HIDE_CLOUD_PROMO = "true";

    const payload = await buildStatusPayload();
    expect(payload.identity).toEqual({
      name: "Acme",
      website: "acme.example",
      logo_url: "https://acme.example/logo.png",
      brand_color: "#ff5500",
      is_cloud: true,
      marketing_url: "https://swarm.acme.example",
      hide_cloud_promo: true,
      org_id: "org_acme_123",
      dashboard_url: null,
    });
  });

  test("reports the configured dashboard URL: the first APP_URL entry, else DASHBOARD_URL", async () => {
    process.env.DASHBOARD_URL = "https://old.example.com";
    expect((await buildStatusPayload()).identity.dashboard_url).toBe("https://old.example.com");
    process.env.APP_URL = "https://swarm.example.com/, https://other.example.com";
    expect((await buildStatusPayload()).identity.dashboard_url).toBe("https://swarm.example.com");
  });

  test("treats SWARM_CLOUD=1 the same as 'true'", async () => {
    process.env.SWARM_CLOUD = "1";
    const payload = await buildStatusPayload();
    expect(payload.identity.is_cloud).toBe(true);
  });
});

// ─── Telemetry opt-out state ─────────────────────────────────────────────────

describe("buildStatusPayload — telemetry", () => {
  test("reports enabled by default (opt-out model)", async () => {
    const payload = await buildStatusPayload();
    expect(payload.telemetry).toEqual({ enabled: true });
  });

  test.each(["false", "0"])("reports disabled when ANONYMIZED_TELEMETRY=%s", async (value) => {
    process.env.ANONYMIZED_TELEMETRY = value;
    const payload = await buildStatusPayload();
    expect(payload.telemetry).toEqual({ enabled: false });
  });

  test("reports enabled when ANONYMIZED_TELEMETRY=true", async () => {
    process.env.ANONYMIZED_TELEMETRY = "true";
    const payload = await buildStatusPayload();
    expect(payload.telemetry).toEqual({ enabled: true });
  });

  test("follows the env at call time, matching the flag track() reads", async () => {
    process.env.ANONYMIZED_TELEMETRY = "false";
    expect((await buildStatusPayload()).telemetry?.enabled).toBe(false);
    process.env.ANONYMIZED_TELEMETRY = "true";
    expect((await buildStatusPayload()).telemetry?.enabled).toBe(true);
  });
});

// ─── GitHub web base ─────────────────────────────────────────────────────────

describe("buildStatusPayload — github", () => {
  test("defaults to github.com", async () => {
    expect((await buildStatusPayload()).github).toEqual({
      web_url: "https://github.com",
      enterprise: false,
    });
  });

  test("reports the GITHUB_URL web base for GitHub Enterprise Server", async () => {
    process.env.GITHUB_URL = "https://ghe.test/";
    expect((await buildStatusPayload()).github).toEqual({
      web_url: "https://ghe.test",
      enterprise: true,
    });
  });

  test("leaves the field out on an invalid GITHUB_URL instead of failing /status", async () => {
    process.env.GITHUB_URL = "https://ghe.test/sub/path";
    expect((await buildStatusPayload()).github).toBeUndefined();
  });
});

// ─── Setup state machine ─────────────────────────────────────────────────────

function getMilestone(payload: Awaited<ReturnType<typeof buildStatusPayload>>, id: string) {
  const m = payload.setup.find((row) => row.id === id);
  if (!m) throw new Error(`Milestone "${id}" missing from payload`);
  return m;
}

describe("setup milestones", () => {
  test("all unverified on a clean swarm", async () => {
    const payload = await buildStatusPayload();
    expect(payload.setup).toHaveLength(11);
    for (const m of payload.setup) {
      expect(m.state).toBe("unverified");
    }
  });

  test("harness becomes `configured` when a worker reports ready creds (no live test yet)", async () => {
    const a = await createAgent({ name: "w-cfg", isLead: false, status: "idle", capabilities: [] });
    await seedCredStatus(a.id, "claude", { ready: true, satisfiedBy: "env", liveTest: null });

    const payload = await buildStatusPayload();
    expect(getMilestone(payload, "harness").state).toBe("configured");
  });

  test("embeddings: configured with either supported key and otherwise shows a non-blocking hint", async () => {
    const missing = getMilestone(await buildStatusPayload(), "embeddings");
    expect(missing).toEqual({
      id: "embeddings",
      label: "Memory search",
      state: "unverified",
      hint: "Memory search is off. Set OPENAI_API_KEY (or EMBEDDING_API_KEY) on the API server to enable it; it is cheap.",
    });

    // The provider memoizes its API key at construction; in production a
    // config reload resets it (see resetEmbeddingProvider in src/http/core.ts).
    // Mirror that here after each direct env mutation.
    process.env.OPENAI_API_KEY = "example-openai-embedding-key";
    resetEmbeddingProvider();
    expect(getMilestone(await buildStatusPayload(), "embeddings").state).toBe("configured");

    process.env.EMBEDDING_API_KEY = "";
    resetEmbeddingProvider();
    expect(getMilestone(await buildStatusPayload(), "embeddings").state).toBe("unverified");

    process.env.EMBEDDING_API_KEY = "example-dedicated-embedding-key";
    delete process.env.OPENAI_API_KEY;
    resetEmbeddingProvider();
    expect(getMilestone(await buildStatusPayload(), "embeddings").state).toBe("configured");
  });

  test("harness flips to `verified` when a worker's recent live test passed", async () => {
    const a = await createAgent({ name: "w-vfd", isLead: false, status: "idle", capabilities: [] });
    await seedCredStatus(a.id, "claude", {
      ready: true,
      satisfiedBy: "env",
      liveTest: { ok: true, error: null, latency_ms: 42, testedAt: Date.now() },
    });

    const payload = await buildStatusPayload();
    expect(getMilestone(payload, "harness").state).toBe("verified");
  });

  test("provider rollup counts every agent with a passing report in verifiedWorkers", async () => {
    const verified = await createAgent({
      name: "w-verified",
      isLead: false,
      status: "idle",
      capabilities: [],
    });
    const configured = await createAgent({
      name: "w-configured",
      isLead: false,
      status: "idle",
      capabilities: [],
    });
    const lead = await createAgent({
      name: "lead-verified",
      isLead: true,
      status: "idle",
      capabilities: [],
    });
    await seedCredStatus(verified.id, "claude", {
      liveTest: { ok: true, error: null, latency_ms: 10, testedAt: Date.now() },
    });
    await seedCredStatus(configured.id, "claude", { liveTest: null });
    await seedCredStatus(lead.id, "claude", {
      liveTest: { ok: true, error: null, latency_ms: 10, testedAt: Date.now() },
    });

    expect(await rollupCredStatusForProvider("claude")).toMatchObject({
      state: "verified",
      workers: 3,
      verifiedWorkers: 2,
      reports: 3,
    });
  });

  test("harness stays `unverified` on an empty fleet (no agents registered)", async () => {
    const m = getMilestone(await buildStatusPayload(), "harness");
    expect(m.state).toBe("unverified");
    expect(m.hint).toContain("No worker agents registered");
  });

  test("harness stays `unverified` when worker reports missing credentials", async () => {
    const a = await createAgent({
      name: "w-miss",
      isLead: false,
      status: "idle",
      capabilities: [],
    });
    await seedCredStatus(a.id, "claude", {
      ready: false,
      missing: ["ANTHROPIC_API_KEY"],
      satisfiedBy: null,
    });

    const payload = await buildStatusPayload();
    const m = getMilestone(payload, "harness");
    expect(m.state).toBe("unverified");
    expect(m.hint).toContain("ANTHROPIC_API_KEY");
  });

  // ─── Multi-provider fleet rollup ─────────────────────────────────────────
  describe("harness — multi-provider fleet aggregate", () => {
    test("`verified` when every provider in the fleet has a passing live test", async () => {
      const a = await createAgent({
        name: "claude-w",
        isLead: false,
        status: "idle",
        capabilities: [],
      });
      const b = await createAgent({
        name: "codex-w",
        isLead: false,
        status: "idle",
        capabilities: [],
      });
      const fresh = { ok: true, error: null, latency_ms: 12, testedAt: Date.now() };
      await seedCredStatus(a.id, "claude", { ready: true, satisfiedBy: "env", liveTest: fresh });
      await seedCredStatus(b.id, "codex", { ready: true, satisfiedBy: "file", liveTest: fresh });

      const m = getMilestone(await buildStatusPayload(), "harness");
      expect(m.state).toBe("verified");
      // Multi-provider fleet → `provider` is undefined; `providers[]` lists both.
      expect(m.provider).toBeUndefined();
      const providerNames = (m.providers ?? []).map((p) => p.provider).sort();
      expect(providerNames).toEqual(["claude", "codex"]);
    });

    test("`configured` when one provider is verified and another is presence-only", async () => {
      const a = await createAgent({
        name: "claude-w",
        isLead: false,
        status: "idle",
        capabilities: [],
      });
      const b = await createAgent({
        name: "codex-w",
        isLead: false,
        status: "idle",
        capabilities: [],
      });
      await seedCredStatus(a.id, "claude", {
        ready: true,
        satisfiedBy: "env",
        liveTest: { ok: true, error: null, latency_ms: 11, testedAt: Date.now() },
      });
      await seedCredStatus(b.id, "codex", { ready: true, satisfiedBy: "file", liveTest: null });

      const m = getMilestone(await buildStatusPayload(), "harness");
      expect(m.state).toBe("configured");
      // Only the provider that needs attention is listed.
      expect(m.hint).toBe("codex: not live-tested");
    });

    test("an all-verified fleet carries no hint, however old the passing tests are", async () => {
      const a = await createAgent({
        name: "claude-w",
        isLead: false,
        status: "idle",
        capabilities: [],
      });
      const b = await createAgent({
        name: "codex-w",
        isLead: false,
        status: "idle",
        capabilities: [],
      });
      const old = { ok: true, error: null, latency_ms: 12, testedAt: Date.now() - 6 * 3_600_000 };
      await seedCredStatus(a.id, "claude", { ready: true, satisfiedBy: "env", liveTest: old });
      await seedCredStatus(b.id, "codex", { ready: true, satisfiedBy: "file", liveTest: old });

      const m = getMilestone(await buildStatusPayload(), "harness");
      expect(m.state).toBe("verified");
      expect(m.hint).toBeUndefined();
    });

    test("`unverified` when any provider in the fleet reports blocked credentials", async () => {
      const a = await createAgent({
        name: "claude-w",
        isLead: false,
        status: "idle",
        capabilities: [],
      });
      const b = await createAgent({
        name: "pi-w",
        isLead: false,
        status: "idle",
        capabilities: [],
      });
      await seedCredStatus(a.id, "claude", {
        ready: true,
        satisfiedBy: "env",
        liveTest: { ok: true, error: null, latency_ms: 11, testedAt: Date.now() },
      });
      await seedCredStatus(b.id, "pi", {
        ready: false,
        missing: ["OPENROUTER_API_KEY"],
        satisfiedBy: null,
      });

      const m = getMilestone(await buildStatusPayload(), "harness");
      expect(m.state).toBe("unverified");
      expect(m.hint).toContain("pi");
      expect(m.hint).toContain("OPENROUTER_API_KEY");
    });

    test("`provider` populated only on single-provider fleets", async () => {
      const a = await createAgent({
        name: "lone",
        isLead: false,
        status: "idle",
        capabilities: [],
      });
      await seedCredStatus(a.id, "claude", { ready: true, satisfiedBy: "env", liveTest: null });
      expect(getMilestone(await buildStatusPayload(), "harness").provider).toBe("claude");
    });

    test("API process.env.HARNESS_PROVIDER is ignored — fleet wins", async () => {
      // Set a misleading env var on the API process. The milestone should
      // still be derived from the (empty) agent fleet.
      process.env.HARNESS_PROVIDER = "claude";
      const m = getMilestone(await buildStatusPayload(), "harness");
      expect(m.state).toBe("unverified");
      expect(m.hint).toContain("No worker agents registered");
    });
  });

  test("slack: reports mode-aware credentials as configured, not live-verified", async () => {
    process.env.SLACK_BOT_TOKEN = "xoxb-test";
    const a = await buildStatusPayload();
    expect(getMilestone(a, "slack").state).toBe("unverified");

    process.env.SLACK_APP_TOKEN = "xapp-test";
    const b = await buildStatusPayload();
    expect(getMilestone(b, "slack").state).toBe("configured");
    expect(getMilestone(b, "slack").hint).toContain("not connected");

    process.env.SLACK_MODE = "http";
    delete process.env.SLACK_APP_TOKEN;
    process.env.SLACK_SIGNING_SECRET = "synthetic-signing-secret";
    const http = await buildStatusPayload();
    expect(getMilestone(http, "slack").state).toBe("configured");
    expect(getMilestone(http, "slack").hint).toContain("receiver is not ready");

    process.env.SLACK_DISABLE = "true";
    const c = await buildStatusPayload();
    expect(getMilestone(c, "slack").state).toBe("unverified");
  });

  test("slack: a live Socket Mode connection reports verified; a dropped one does not", async () => {
    process.env.SLACK_BOT_TOKEN = "xoxb-test";
    process.env.SLACK_APP_TOKEN = "xapp-test";

    setSlackConnectionState("connected");
    const live = getMilestone(await buildStatusPayload(), "slack");
    expect(live.state).toBe("verified");
    expect(live.hint).toBeUndefined();

    setSlackConnectionState("connecting");
    const reconnecting = getMilestone(await buildStatusPayload(), "slack");
    expect(reconnecting.state).toBe("configured");
    expect(reconnecting.hint).toContain("not connected");

    // A stale "connected" never verifies credentials that are now missing.
    setSlackConnectionState("connected");
    delete process.env.SLACK_APP_TOKEN;
    expect(getMilestone(await buildStatusPayload(), "slack").state).toBe("unverified");
  });

  test("slack: invalid mode fails closed with a specific hint", async () => {
    process.env.SLACK_MODE = "webhook";
    process.env.SLACK_BOT_TOKEN = "xoxb-test";
    process.env.SLACK_APP_TOKEN = "xapp-test";

    const milestone = getMilestone(await buildStatusPayload(), "slack");
    expect(milestone.state).toBe("unverified");
    expect(milestone.hint).toContain("Invalid SLACK_MODE");
  });

  test("github: needs webhook secret + app id + private key", async () => {
    process.env.GITHUB_WEBHOOK_SECRET = "secret";
    process.env.GITHUB_APP_ID = "12345";
    const a = await buildStatusPayload();
    expect(getMilestone(a, "github").state).toBe("unverified");

    process.env.GITHUB_APP_PRIVATE_KEY = "[REDACTED:github_app_private_key]";
    const b = await buildStatusPayload();
    expect(getMilestone(b, "github").state).toBe("verified");
  });

  test("gsc, agentmail, and agentfs reflect their required configuration", async () => {
    const empty = await buildStatusPayload();
    expect(getMilestone(empty, "gsc").state).toBe("unverified");
    expect(getMilestone(empty, "agentmail").state).toBe("unverified");
    expect(getMilestone(empty, "agentfs").state).toBe("unverified");
    expect(getMilestone(empty, "gsc").action_url).toBe("/integrations/gsc");
    expect(getMilestone(empty, "agentmail").action_url).toBe("/integrations/agentmail");
    expect(getMilestone(empty, "agentfs").action_url).toBe("/integrations/agentfs");

    process.env.GSC_SERVICE_ACCOUNT_BASE64 = "encoded-service-account";
    process.env.AGENTMAIL_API_KEY = "am_test";
    process.env.AGENT_FS_API_URL = "https://agent-fs.example.test";
    process.env.API_AGENT_FS_API_KEY = "af_test";
    process.env.AGENT_FS_DEFAULT_ORG_ID = "org-1";
    process.env.AGENT_FS_DEFAULT_DRIVE_ID = "drive-1";

    const configured = await buildStatusPayload();
    expect(getMilestone(configured, "gsc").state).toBe("verified");
    expect(getMilestone(configured, "agentmail").state).toBe("verified");
    expect(getMilestone(configured, "agentfs").state).toBe("verified");
  });

  test("linear: authorization row flips to verified", async () => {
    expect(getMilestone(await buildStatusPayload(), "linear").state).toBe("unverified");

    await upsertOAuthApp("linear", {
      clientId: "cid",
      clientSecret: "csec",
      authorizeUrl: "https://linear.app/oauth/authorize",
      tokenUrl: "https://api.linear.app/oauth/token",
      redirectUri: "https://app.example/callback",
      scopes: "read",
    });
    await storeOAuthTokens("linear", {
      accessToken: "example-lin-tok-xyz",
      refreshToken: "ref",
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      scope: "read",
    });
    expect(getMilestone(await buildStatusPayload(), "linear").state).toBe("verified");
  });

  test("jira: requires both an authorization row and oauth_apps.metadata.cloudId", async () => {
    await upsertOAuthApp("jira", {
      clientId: "cid",
      clientSecret: "csec",
      authorizeUrl: "https://auth.atlassian.com/authorize",
      tokenUrl: "https://auth.atlassian.com/oauth/token",
      redirectUri: "https://app.example/callback",
      scopes: "read:jira-work",
      // metadata intentionally omitted on first upsert
    });
    await storeOAuthTokens("jira", {
      accessToken: "example-jira-tok",
      refreshToken: null,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      scope: null,
    });
    // Without cloudId yet — still unverified.
    expect(getMilestone(await buildStatusPayload(), "jira").state).toBe("unverified");

    await upsertOAuthApp("jira", {
      clientId: "cid",
      clientSecret: "csec",
      authorizeUrl: "https://auth.atlassian.com/authorize",
      tokenUrl: "https://auth.atlassian.com/oauth/token",
      redirectUri: "https://app.example/callback",
      scopes: "read:jira-work",
      metadata: JSON.stringify({ cloudId: "abc-123" }),
    });
    expect(getMilestone(await buildStatusPayload(), "jira").state).toBe("verified");
  });

  test("workers: configured when agents exist; verified when lead+worker recently active", async () => {
    expect(getMilestone(await buildStatusPayload(), "workers").state).toBe("unverified");

    const lead = await createAgent({
      name: "lead-1",
      isLead: true,
      status: "idle",
      capabilities: [],
    });
    expect(getMilestone(await buildStatusPayload(), "workers").state).toBe("configured");

    const worker = await createAgent({
      name: "worker-1",
      isLead: false,
      status: "idle",
      capabilities: [],
    });
    // Still configured — neither has lastActivityAt yet.
    expect(getMilestone(await buildStatusPayload(), "workers").state).toBe("configured");

    await updateAgentActivity(lead.id);
    await updateAgentActivity(worker.id);
    expect(getMilestone(await buildStatusPayload(), "workers").state).toBe("verified");
  });

  test("first_task: unverified by default; verified after a completed task", async () => {
    expect(getMilestone(await buildStatusPayload(), "first_task").state).toBe("unverified");

    await getDbClient().run(
      `INSERT INTO agent_tasks (id, task, status, source, swarmVersion, createdAt, lastUpdatedAt)
       VALUES (?, ?, 'completed', 'mcp', '1.0.0',
               strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
               strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
      ["task-completed-1", "first task"],
    );
    expect(getMilestone(await buildStatusPayload(), "first_task").state).toBe("verified");
  });
});

describe("automation setup status", () => {
  test("uses runtime preflight for deterministic missing items and fix URLs", async () => {
    const schedule = await createScheduledTask({
      name: "Weekly Dependency Triage",
      intervalMs: 86_400_000,
      taskTemplate: "Inspect {{REPO_URL}}",
      params: {},
      requiredParams: ["REPO_URL"],
      requires: ["github"],
    });
    const workflow = await createWorkflow({
      name: "Daily Workflow Health",
      definition: { nodes: [{ id: "start", type: "echo", config: {} }] },
    });
    await getDbClient().run("UPDATE workflows SET definition = ? WHERE id = ?", [
      "malformed-definition-that-status-must-not-load",
      workflow.id,
    ]);

    const payload = await buildStatusPayload();
    expect(payload.automations).toEqual([
      {
        id: workflow.id,
        name: "Daily Workflow Health",
        kind: "workflow",
        state: "running",
        missing: { params: [], integrations: [] },
        fixes: [],
        fixUrl: `/workflows/${workflow.id}`,
      },
      {
        id: schedule.id,
        name: "Weekly Dependency Triage",
        kind: "schedule",
        state: "needs_setup",
        missing: { params: ["REPO_URL"], integrations: ["github"] },
        fixes: [
          { type: "param", key: "REPO_URL", url: `/schedules/${schedule.id}?param=REPO_URL` },
          { type: "integration", key: "github", url: "/integrations/github" },
        ],
        fixUrl: `/schedules/${schedule.id}?param=REPO_URL`,
      },
    ]);
  });
});

// ─── DB helpers ──────────────────────────────────────────────────────────────

describe("getLiveAgentCounts", () => {
  test("0/0 on empty DB", async () => {
    expect(await getLiveAgentCounts(5)).toEqual({ leads_alive: 0, workers_alive: 0 });
  });

  test("counts agents with recent activity, excludes offline", async () => {
    const lead = await createAgent({
      name: "lead-a",
      isLead: true,
      status: "idle",
      capabilities: [],
    });
    const w1 = await createAgent({
      name: "worker-a",
      isLead: false,
      status: "busy",
      capabilities: [],
    });
    const w2 = await createAgent({
      name: "worker-b",
      isLead: false,
      status: "offline",
      capabilities: [],
    });
    await updateAgentActivity(lead.id);
    await updateAgentActivity(w1.id);
    await updateAgentActivity(w2.id);
    expect(await getLiveAgentCounts(5)).toEqual({ leads_alive: 1, workers_alive: 1 });
  });

  test("excludes agents with stale lastActivityAt", async () => {
    const w1 = await createAgent({
      name: "stale-w",
      isLead: false,
      status: "idle",
      capabilities: [],
    });
    // Backdate to 1h ago (well outside the 5min window).
    const past = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    await getDbClient().run(`UPDATE agents SET lastActivityAt = ? WHERE id = ?`, [past, w1.id]);
    expect((await getLiveAgentCounts(5)).workers_alive).toBe(0);
  });
});

describe("getInstanceActivity", () => {
  test("empty DB returns zeroes", async () => {
    expect(await getInstanceActivity()).toEqual({
      agents_online: 0,
      leads_online: 0,
      recent_tasks_count: 0,
    });
  });

  test("counts agents online + tasks created in 24h", async () => {
    const lead = await createAgent({
      name: "lead-c",
      isLead: true,
      status: "idle",
      capabilities: [],
    });
    const worker = await createAgent({
      name: "worker-c",
      isLead: false,
      status: "idle",
      capabilities: [],
    });
    await updateAgentActivity(lead.id);
    await updateAgentActivity(worker.id);

    await getDbClient().run(
      `INSERT INTO agent_tasks (id, task, status, source, swarmVersion, createdAt, lastUpdatedAt)
       VALUES (?, ?, 'pending', 'mcp', '1.0.0',
               strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
               strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
      ["task-recent-1", "fresh task"],
    );

    const a = await getInstanceActivity();
    expect(a.agents_online).toBe(2);
    expect(a.leads_online).toBe(1);
    expect(a.recent_tasks_count).toBe(1);
  });
});

describe("hasFirstCompletedTask", () => {
  test("false on empty DB", async () => {
    expect(await hasFirstCompletedTask()).toBe(false);
  });

  test("flips on first completed task", async () => {
    await getDbClient().run(
      `INSERT INTO agent_tasks (id, task, status, source, swarmVersion, createdAt, lastUpdatedAt)
       VALUES (?, ?, 'pending', 'mcp', '1.0.0',
               strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
               strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
      ["task-pend-1", "pending task"],
    );
    expect(await hasFirstCompletedTask()).toBe(false);

    await getDbClient().run(
      `INSERT INTO agent_tasks (id, task, status, source, swarmVersion, createdAt, lastUpdatedAt)
       VALUES (?, ?, 'completed', 'mcp', '1.0.0',
               strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
               strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
      ["task-done-1", "done task"],
    );
    expect(await hasFirstCompletedTask()).toBe(true);
  });
});

// ─── Live test dispatcher (mocked fetch) ─────────────────────────────────────

describe("validateProviderCredentials — error scrubbing", () => {
  const realFetch = globalThis.fetch;
  const realHome = process.env.HOME;
  // Isolate HOME for the whole suite so a dev's real `~/.codex/auth.json`
  // doesn't accidentally satisfy the codex presence check during tests that
  // expect to exercise the env-credential path.
  let homeSandbox = "";

  beforeEach(() => {
    homeSandbox = mkdtempSync(join(tmpdir(), "swarm-cred-test-home-"));
    process.env.HOME = homeSandbox;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    if (realHome === undefined) delete process.env.HOME;
    else process.env.HOME = realHome;
    if (homeSandbox) rmSync(homeSandbox, { recursive: true, force: true });
  });

  test("returns ok:false when neither OAuth nor API key is set for claude", async () => {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    const result = await validateProviderCredentials("claude");
    expect(result.ok).toBe(false);
    // Error names BOTH accepted credentials so OAuth users know they have a path.
    expect(result.error).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(result.error).toContain("ANTHROPIC_API_KEY");
  });

  test("claude with CLAUDE_CODE_OAUTH_TOKEN checks the token against the OAuth profile", async () => {
    delete process.env.ANTHROPIC_API_KEY;
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-fake-oauth-token";
    const urls: string[] = [];
    globalThis.fetch = (async (url: string | URL | Request) => {
      urls.push(String(url));
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const result = await validateProviderCredentials("claude");
    expect(result.ok).toBe(true);
    expect(urls).toEqual(["https://api.anthropic.com/api/oauth/profile"]);
  });

  test("claude prefers the OAuth check over the API-key check when both are set", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-api-fake-1234";
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "sk-ant-oat01-fake-oauth";
    const urls: string[] = [];
    globalThis.fetch = (async (url: string | URL | Request) => {
      urls.push(String(url));
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const result = await validateProviderCredentials("claude");
    expect(result.ok).toBe(true);
    expect(urls).toEqual(["https://api.anthropic.com/api/oauth/profile"]);
  });

  test("codex with valid CODEX_OAUTH JSON passes via presence check (no upstream call)", async () => {
    delete process.env.OPENAI_API_KEY;
    process.env.CODEX_OAUTH = JSON.stringify({
      access: "oai-access-token-from-oauth",
      refresh: "oai-refresh",
      expires: Date.now() + 3600_000,
      accountId: "acct_123",
    });
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const result = await validateProviderCredentials("codex");
    expect(result.ok).toBe(true);
    expect(fetchCalled).toBe(false);
  });

  test("codex with a codex_oauth_<N> pool slot passes via presence check (no upstream call)", async () => {
    // The dashboard device login stores slots, not CODEX_OAUTH. The presence
    // check (`checkCodexCredentials`) already accepts them; the live test must
    // too, or the provider stays `configured` and onboarding never verifies.
    // The slots never reach env; the resolved-env loader records their count.
    delete process.env.CODEX_OAUTH;
    delete process.env.OPENAI_API_KEY;
    process.env.CODEX_OAUTH_POOL_SLOTS = "1";
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    try {
      const result = await validateProviderCredentials("codex");
      expect(result.ok).toBe(true);
      expect(fetchCalled).toBe(false);
    } finally {
      delete process.env.CODEX_OAUTH_POOL_SLOTS;
    }
  });

  test("codex with ~/.codex/auth.json on disk passes via presence check (no env creds)", async () => {
    // Reproduces the prod scenario: agent boots from a credential pool that
    // pre-materialised auth.json (or ran `codex login` in a prior boot), so
    // CODEX_OAUTH and OPENAI_API_KEY are NOT in env at live-test time. Before
    // this fix the check returned `ok:false` with "Set either CODEX_OAUTH or
    // OPENAI_API_KEY" even though the agent was happily running tasks.
    mkdirSync(join(homeSandbox, ".codex"), { recursive: true });
    writeFileSync(
      join(homeSandbox, ".codex/auth.json"),
      JSON.stringify({ tokens: { id_token: "x" } }),
    );
    delete process.env.CODEX_OAUTH;
    delete process.env.OPENAI_API_KEY;
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const result = await validateProviderCredentials("codex");
    expect(result.ok).toBe(true);
    expect(fetchCalled).toBe(false);
  });

  test("codex with no auth.json and no env creds reports the new error", async () => {
    delete process.env.CODEX_OAUTH;
    delete process.env.OPENAI_API_KEY;
    const result = await validateProviderCredentials("codex");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("auth.json");
    expect(result.error).toContain("CODEX_OAUTH");
    expect(result.error).toContain("OPENAI_API_KEY");
  });

  test("codex with malformed CODEX_OAUTH falls back to OPENAI_API_KEY", async () => {
    process.env.CODEX_OAUTH = "not-json";
    process.env.OPENAI_API_KEY = "sk-fallback-1234";
    let capturedAuth: string | null = null;
    globalThis.fetch = (async (_url, init) => {
      const headers = new Headers((init as RequestInit | undefined)?.headers);
      capturedAuth = headers.get("authorization");
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const result = await validateProviderCredentials("codex");
    expect(result.ok).toBe(true);
    expect(capturedAuth).toBe("Bearer sk-fallback-1234");
  });

  test("opencode resolves OPENROUTER → ANTHROPIC → OPENAI (matching pi)", async () => {
    delete process.env.OPENAI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    process.env.OPENROUTER_API_KEY = "sk-or-1234";
    let capturedUrl = "";
    globalThis.fetch = (async (url) => {
      capturedUrl = String(url);
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const result = await validateProviderCredentials("opencode");
    expect(result.ok).toBe(true);
    // Should hit OpenRouter, NOT OpenAI.
    expect(capturedUrl).toContain("openrouter.ai");
  });

  test("devin hits v3/self (not the deprecated v1 endpoint) and passes on 2xx", async () => {
    process.env.DEVIN_API_KEY = "example-cog_fake-devin-key-1234";
    let capturedUrl = "";
    globalThis.fetch = (async (url) => {
      capturedUrl = String(url);
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const result = await validateProviderCredentials("devin");
    expect(result.ok).toBe(true);
    expect(capturedUrl).toContain("/v3/self");
    expect(capturedUrl).not.toContain("/v1/sessions");
  });

  test("devin returns ok:false when DEVIN_API_KEY is not set", async () => {
    delete process.env.DEVIN_API_KEY;
    const result = await validateProviderCredentials("devin");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("DEVIN_API_KEY");
  });

  test("scrubs api key from error message on 401 response", async () => {
    const fakeKey = "example-anthropic-key-do-not-leak";
    process.env.ANTHROPIC_API_KEY = fakeKey;
    globalThis.fetch = (async () =>
      new Response(`Unauthorized: invalid key ${fakeKey}`, {
        status: 401,
      })) as typeof fetch;
    const result = await validateProviderCredentials("claude");
    expect(result.ok).toBe(false);
    expect(result.error ?? "").not.toContain(fakeKey);
    // The structural anthropic_key regex *or* env-value substitution should
    // catch it. Either way the literal key must not survive.
    expect(result.error).toMatch(/REDACTED|HTTP 401/);
  });

  test("returns ok:true on 2xx response", async () => {
    process.env.OPENAI_API_KEY = "sk-test-1234567890";
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ data: [] }), { status: 200 })) as typeof fetch;
    const result = await validateProviderCredentials("codex");
    expect(result.ok).toBe(true);
    expect(typeof result.latency_ms).toBe("number");
  });

  test("rejects unknown provider", async () => {
    const result = await validateProviderCredentials("unknown-provider");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("Unknown provider");
  });
});

// ─── Phase 2: aggregate health rollup ────────────────────────────────────────

describe("computeHealth (Phase 2)", () => {
  test("`broken` on a clean swarm — harness + workers both unverified", async () => {
    const payload = await buildStatusPayload();
    expect(payload.health).toBe("broken");
  });

  test("`broken` when no agents ever joined (harness fleet is empty)", async () => {
    const payload = await buildStatusPayload();
    // Both harness and workers are `unverified` on a clean swarm → broken.
    expect(payload.health).toBe("broken");
    expect(getMilestone(payload, "harness").state).toBe("unverified");
  });

  test("`degraded` when harness is `configured` (worker reported ready, no live test) and workers verified", async () => {
    const lead = await createAgent({
      name: "lead-h",
      isLead: true,
      status: "idle",
      capabilities: [],
    });
    const worker = await createAgent({
      name: "worker-h",
      isLead: false,
      status: "idle",
      capabilities: [],
    });
    await updateAgentActivity(lead.id);
    await updateAgentActivity(worker.id);
    // Both report presence-ok with no live test → harness rollup is `configured`.
    await seedCredStatus(lead.id, "claude", { ready: true, satisfiedBy: "env", liveTest: null });
    await seedCredStatus(worker.id, "claude", { ready: true, satisfiedBy: "env", liveTest: null });

    const payload = await buildStatusPayload();
    expect(getMilestone(payload, "workers").state).toBe("verified");
    expect(getMilestone(payload, "harness").state).toBe("configured");
    expect(payload.health).toBe("degraded");
  });

  test("`ok` when live workers' last passing live test is hours old", async () => {
    const lead = await createAgent({
      name: "lead-old",
      isLead: true,
      status: "idle",
      capabilities: [],
    });
    const worker = await createAgent({
      name: "worker-old",
      isLead: false,
      status: "idle",
      capabilities: [],
    });
    await updateAgentActivity(lead.id);
    await updateAgentActivity(worker.id);
    const oldPass = { ok: true, error: null, latency_ms: 12, testedAt: Date.now() - 6 * 3_600_000 };
    await seedCredStatus(lead.id, "claude", { ready: true, satisfiedBy: "env", liveTest: oldPass });
    await seedCredStatus(worker.id, "claude", {
      ready: true,
      satisfiedBy: "env",
      liveTest: oldPass,
    });

    const payload = await buildStatusPayload();
    expect(getMilestone(payload, "workers").state).toBe("verified");
    expect(getMilestone(payload, "harness").state).toBe("verified");
    expect(payload.health).toBe("ok");
  });

  test("`degraded` when the provider's latest live test failed, even after an older pass", async () => {
    const passed = await createAgent({
      name: "worker-pass",
      isLead: false,
      status: "idle",
      capabilities: [],
    });
    const failed = await createAgent({
      name: "worker-fail",
      isLead: false,
      status: "idle",
      capabilities: [],
    });
    await updateAgentActivity(passed.id);
    await updateAgentActivity(failed.id);
    await seedCredStatus(passed.id, "claude", {
      ready: true,
      satisfiedBy: "env",
      liveTest: { ok: true, error: null, latency_ms: 12, testedAt: Date.now() - 60_000 },
    });
    await seedCredStatus(failed.id, "claude", {
      ready: true,
      satisfiedBy: "env",
      liveTest: { ok: false, error: "HTTP 401", latency_ms: 12, testedAt: Date.now() },
    });

    const payload = await buildStatusPayload();
    const harness = getMilestone(payload, "harness");
    expect(harness.state).toBe("configured");
    expect(harness.hint).toBe("claude: live test failed");
    expect(payload.health).toBe("degraded");
  });

  test("an offline agent's newer failed live test does not override an online pass", async () => {
    const online = await createAgent({
      name: "worker-online",
      isLead: false,
      status: "idle",
      capabilities: [],
    });
    const offline = await createAgent({
      name: "worker-offline",
      isLead: false,
      status: "offline",
      capabilities: [],
    });
    await updateAgentActivity(online.id);
    await seedCredStatus(online.id, "claude", {
      ready: true,
      satisfiedBy: "env",
      liveTest: { ok: true, error: null, latency_ms: 12, testedAt: Date.now() - 6 * 3_600_000 },
    });
    await seedCredStatus(offline.id, "claude", {
      ready: true,
      satisfiedBy: "env",
      liveTest: { ok: false, error: "HTTP 401", latency_ms: 12, testedAt: Date.now() },
    });

    expect(await rollupCredStatusForProvider("claude")).toMatchObject({
      state: "verified",
      workers: 1,
      reports: 1,
    });
    const harness = getMilestone(await buildStatusPayload(), "harness");
    expect(harness.state).toBe("verified");
    expect(harness.hint).toBeUndefined();
  });

  test("a provider reported only by offline agents does not degrade the harness", async () => {
    const online = await createAgent({
      name: "claude-online",
      isLead: false,
      status: "idle",
      capabilities: [],
    });
    const offline = await createAgent({
      name: "codex-offline",
      isLead: false,
      status: "offline",
      capabilities: [],
    });
    await updateAgentActivity(online.id);
    await seedCredStatus(online.id, "claude", {
      ready: true,
      satisfiedBy: "env",
      liveTest: { ok: true, error: null, latency_ms: 12, testedAt: Date.now() },
    });
    await seedCredStatus(offline.id, "codex", {
      ready: false,
      missing: ["OPENAI_API_KEY"],
      satisfiedBy: null,
      liveTest: { ok: false, error: "HTTP 401", latency_ms: 12, testedAt: Date.now() },
    });

    const harness = getMilestone(await buildStatusPayload(), "harness");
    expect(harness.state).toBe("verified");
    expect(harness.hint).toBeUndefined();
    expect((harness.providers ?? []).map((p) => p.provider)).toEqual(["claude"]);
  });

  test("`ok` when workers are `configured` and the seeded lead is `idle`", async () => {
    // Workers in `configured` state means agents exist but haven't posted a
    // heartbeat in the last 5 minutes. Health reads the lead's status, not
    // its heartbeat: this lead is `idle`, so it can take work.
    const lead = await createAgent({
      name: "lead-d",
      isLead: true,
      status: "idle",
      capabilities: [],
    });
    await seedCredStatus(lead.id, "claude", {
      ready: true,
      satisfiedBy: "env",
      liveTest: { ok: true, error: null, latency_ms: 12, testedAt: Date.now() },
    });
    const payload = await buildStatusPayload();
    expect(getMilestone(payload, "workers").state).toBe("configured");
    expect(payload.activity.leads_ready).toBe(1);
    expect(payload.health).toBe("ok");
  });

  test("`ok` for an idle lead with a stale heartbeat and no worker heartbeat", async () => {
    const lead = await createAgent({
      name: "lead-idle",
      isLead: true,
      status: "idle",
      capabilities: [],
    });
    const worker = await createAgent({
      name: "worker-quiet",
      isLead: false,
      status: "idle",
      capabilities: [],
    });
    // The lead last ran a session an hour ago. The worker never heartbeated.
    const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
    await getDbClient().run(`UPDATE agents SET lastActivityAt = ? WHERE id = ?`, [
      hourAgo,
      lead.id,
    ]);
    const pass = { ok: true, error: null, latency_ms: 12, testedAt: Date.now() };
    await seedCredStatus(lead.id, "claude", { ready: true, satisfiedBy: "env", liveTest: pass });
    await seedCredStatus(worker.id, "claude", { ready: true, satisfiedBy: "env", liveTest: pass });

    const payload = await buildStatusPayload();
    expect(payload.activity.leads_online).toBe(0);
    expect(payload.activity.leads_ready).toBe(1);
    expect(payload.health).toBe("ok");
  });

  test("`degraded` when no lead row exists", async () => {
    const worker = await createAgent({
      name: "worker-alone",
      isLead: false,
      status: "idle",
      capabilities: [],
    });
    await updateAgentActivity(worker.id);
    await seedCredStatus(worker.id, "claude", {
      ready: true,
      satisfiedBy: "env",
      liveTest: { ok: true, error: null, latency_ms: 12, testedAt: Date.now() },
    });

    const payload = await buildStatusPayload();
    expect(getMilestone(payload, "harness").state).toBe("verified");
    expect(payload.activity.leads_ready).toBe(0);
    expect(payload.health).toBe("degraded");
  });

  test("`degraded` when the only lead is offline", async () => {
    const lead = await createAgent({
      name: "lead-gone",
      isLead: true,
      status: "offline",
      capabilities: [],
    });
    const worker = await createAgent({
      name: "worker-left",
      isLead: false,
      status: "idle",
      capabilities: [],
    });
    await updateAgentActivity(worker.id);
    const pass = { ok: true, error: null, latency_ms: 12, testedAt: Date.now() };
    await seedCredStatus(lead.id, "claude", { ready: true, satisfiedBy: "env", liveTest: pass });
    await seedCredStatus(worker.id, "claude", { ready: true, satisfiedBy: "env", liveTest: pass });

    const payload = await buildStatusPayload();
    expect(getMilestone(payload, "harness").state).toBe("verified");
    expect(payload.activity.leads_ready).toBe(0);
    expect(payload.health).toBe("degraded");
  });

  test("no ready lead degrades an otherwise `ok` rollup", () => {
    const synthetic: SetupMilestone[] = [
      { id: "harness", label: "Harness", state: "verified" },
      { id: "workers", label: "Workers", state: "verified" },
    ];
    expect(computeHealth(synthetic, 1)).toBe("ok");
    expect(computeHealth(synthetic, 0)).toBe("degraded");
  });

  test("`ok` when harness verified and workers verified (no other integration is `configured`)", () => {
    // We can't reach the in-memory cache from here, so simulate by directly
    // checking the helper: build a synthetic milestone array.
    // (computeHealth is exported.)
    const synthetic: SetupMilestone[] = [
      { id: "harness", label: "Harness", state: "verified" },
      { id: "slack", label: "Slack", state: "unverified" },
      { id: "github", label: "GitHub", state: "unverified" },
      { id: "linear", label: "Linear", state: "unverified" },
      { id: "jira", label: "Jira", state: "unverified" },
      { id: "workers", label: "Workers", state: "verified" },
      { id: "first_task", label: "First task", state: "verified" },
    ];
    expect(computeHealth(synthetic, 1)).toBe("ok");
  });

  test("`degraded` when an integration is `configured`", () => {
    const synthetic: SetupMilestone[] = [
      { id: "harness", label: "Harness", state: "verified" },
      { id: "slack", label: "Slack", state: "configured" },
      { id: "github", label: "GitHub", state: "unverified" },
      { id: "linear", label: "Linear", state: "unverified" },
      { id: "jira", label: "Jira", state: "unverified" },
      { id: "workers", label: "Workers", state: "verified" },
      { id: "first_task", label: "First task", state: "verified" },
    ];
    expect(computeHealth(synthetic, 1)).toBe("degraded");
  });

  test("`ok` when a connected Slack reports `verified` next to other connected integrations", () => {
    const synthetic: SetupMilestone[] = [
      { id: "harness", label: "Harness", state: "verified" },
      { id: "slack", label: "Slack", state: "verified" },
      { id: "github", label: "GitHub", state: "verified" },
      { id: "linear", label: "Linear", state: "verified" },
      { id: "jira", label: "Jira", state: "unverified" },
      { id: "workers", label: "Workers", state: "verified" },
      { id: "first_task", label: "First task", state: "verified" },
    ];
    expect(computeHealth(synthetic, 1)).toBe("ok");
  });

  test("integrations in `unverified` alone do NOT degrade health", () => {
    // No integrations are connected — that's the common shape, not a
    // problem. Health should be `ok` as long as harness + workers verified.
    const synthetic: SetupMilestone[] = [
      { id: "harness", label: "Harness", state: "verified" },
      { id: "slack", label: "Slack", state: "unverified" },
      { id: "github", label: "GitHub", state: "unverified" },
      { id: "linear", label: "Linear", state: "unverified" },
      { id: "jira", label: "Jira", state: "unverified" },
      { id: "workers", label: "Workers", state: "verified" },
      { id: "first_task", label: "First task", state: "unverified" },
    ];
    expect(computeHealth(synthetic, 1)).toBe("ok");
  });

  test("an unverified embedding key never blocks boot or degrades health", () => {
    const synthetic: SetupMilestone[] = [
      { id: "harness", label: "Harness", state: "verified" },
      { id: "embeddings", label: "Memory search", state: "unverified" },
      { id: "workers", label: "Workers", state: "verified" },
    ];
    expect(computeHealth(synthetic, 1)).toBe("ok");
  });
});

// ─── Worker-reported live test drives harness.state ──────────────────────────
//
// The pre-refactor in-memory cache is gone — `harness.state` now derives from
// `agents.cred_status.liveTest` (migration 055) read across all agents whose
// `harness_provider` matches. These tests cover the new rollup paths.

describe("worker-reported live test drives harness.state", () => {
  test("a passing recent live test flips harness to `verified`", async () => {
    process.env.HARNESS_PROVIDER = "claude";
    const a = await createAgent({ name: "w-lt", isLead: false, status: "idle", capabilities: [] });
    await seedCredStatus(a.id, "claude", {
      ready: true,
      liveTest: { ok: true, error: null, latency_ms: 80, testedAt: Date.now() },
    });
    expect(getMilestone(await buildStatusPayload(), "harness").state).toBe("verified");
  });

  test("an old passing live test keeps harness `verified`", async () => {
    process.env.HARNESS_PROVIDER = "claude";
    const a = await createAgent({ name: "w-stl", isLead: false, status: "idle", capabilities: [] });
    await seedCredStatus(a.id, "claude", {
      ready: true,
      liveTest: {
        ok: true,
        error: null,
        latency_ms: 80,
        testedAt: Date.now() - 24 * 3_600_000, // a day ago: workers only re-test on change
      },
    });
    expect(getMilestone(await buildStatusPayload(), "harness").state).toBe("verified");
  });

  test("a failed live test still leaves harness `configured` if presence is ready", async () => {
    process.env.HARNESS_PROVIDER = "claude";
    const a = await createAgent({
      name: "w-fail",
      isLead: false,
      status: "idle",
      capabilities: [],
    });
    await seedCredStatus(a.id, "claude", {
      ready: true,
      liveTest: {
        ok: false,
        error: "HTTP 401: invalid_api_key",
        latency_ms: 30,
        testedAt: Date.now(),
      },
    });
    // Presence is OK; live test failed → not verified, but still configured.
    expect(getMilestone(await buildStatusPayload(), "harness").state).toBe("configured");
  });
});
