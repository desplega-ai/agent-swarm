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
import { mkdtempSync, rmSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeDb,
  createAgent,
  createScheduledTask,
  createWorkflow,
  getDbClient,
  initDb,
  setAgentHarnessProvider,
  updateAgentActivity,
  updateAgentCredStatus,
} from "../be/db";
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

// ─── GitHub web base ─────────────────────────────────────────────────────────

describe("buildStatusPayload — github", () => {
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

  test("codex with malformed CODEX_OAUTH falls back to OPENAI_API_KEY", async () => {
    delete process.env.CODEX_OAUTH_POOL_SLOTS;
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
});

// ─── Phase 2: aggregate health rollup ────────────────────────────────────────

describe("computeHealth (Phase 2)", () => {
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

  test("no ready lead degrades an otherwise `ok` rollup", () => {
    const synthetic: SetupMilestone[] = [
      { id: "harness", label: "Harness", state: "verified" },
      { id: "workers", label: "Workers", state: "verified" },
    ];
    expect(computeHealth(synthetic, 1)).toBe("ok");
    expect(computeHealth(synthetic, 0)).toBe("degraded");
  });
});
