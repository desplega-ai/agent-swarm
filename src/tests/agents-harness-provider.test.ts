/**
 * Phase 1.5 (cloud-personalization): per-agent harness_provider column +
 * worker registration push + PATCH /api/agents/:id/harness-provider.
 *
 * Coverage:
 *   - Migration applies cleanly (the test bootstrap runs `initDb` which
 *     applies all migrations forward-only; existence of the column is
 *     verified via PRAGMA below).
 *   - Worker registration with `harness_provider` writes the column.
 *   - Re-registration updates the column when the value changes.
 *   - `PATCH /api/agents/:id/harness-provider` updates the column.
 *   - Invalid provider names rejected with 400.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { createServer as createHttpServer, type Server } from "node:http";
import {
  closeDb,
  createAgent,
  deleteSwarmConfigByKey,
  getAgentById,
  getDbClient,
  getSwarmConfigs,
  initDb,
  upsertSwarmConfig,
} from "../be/db";
import { handleAgentRegister, handleAgentsRest } from "../http/agents";
import { listenOnFreePort } from "./test-net";

const TEST_DB_PATH = "./test-agents-harness-provider.sqlite";

async function removeDbFiles(path: string): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(path + suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

function makeTestServer(): Server {
  return createHttpServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const pathSegments = url.pathname.split("/").filter(Boolean);
    const queryParams = url.searchParams;
    const myAgentId = (req.headers["x-agent-id"] as string | undefined) ?? undefined;

    try {
      if (await handleAgentRegister(req, res, pathSegments, myAgentId)) return;
      if (await handleAgentsRest(req, res, pathSegments, queryParams, myAgentId)) return;
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: (err as Error).message }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });
}

let server: Server;
let baseUrl = "";

beforeAll(async () => {
  await removeDbFiles(TEST_DB_PATH);
  initDb(TEST_DB_PATH);
  server = makeTestServer();
  const port = await listenOnFreePort(server);
  baseUrl = `http://localhost:${port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  closeDb();
  await removeDbFiles(TEST_DB_PATH);
});

beforeEach(async () => {
  // Each test starts on an empty agents table.
  await getDbClient().run("DELETE FROM agents");
  await getDbClient().run("DELETE FROM swarm_config");
});

// ─── Worker registration: HTTP path ──────────────────────────────────────────

describe("POST /api/agents — worker registration pushes harness_provider", () => {
  test("first-time register persists harness_provider", async () => {
    const agentId = "agent-register-1";
    const res = await fetch(`${baseUrl}/api/agents`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agent-ID": agentId },
      body: JSON.stringify({
        name: "worker-fresh",
        isLead: false,
        harness_provider: "claude",
      }),
    });
    expect(res.status).toBe(201);

    const row = await getAgentById(agentId);
    expect(row?.harnessProvider).toBe("claude");
  });

  test("re-register with a different harness_provider updates the column", async () => {
    const agentId = "agent-register-2";
    // First register with claude.
    await fetch(`${baseUrl}/api/agents`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agent-ID": agentId },
      body: JSON.stringify({ name: "worker-rotating", isLead: false, harness_provider: "claude" }),
    });

    // Re-register with codex.
    const res = await fetch(`${baseUrl}/api/agents`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agent-ID": agentId },
      body: JSON.stringify({ name: "worker-rotating", isLead: false, harness_provider: "codex" }),
    });
    expect(res.status).toBe(200);

    const row = await getAgentById(agentId);
    expect(row?.harnessProvider).toBe("codex");
  });

  test("registration WITHOUT harness_provider leaves an existing column value untouched", async () => {
    const agentId = "agent-register-3";
    // First register with claude.
    await fetch(`${baseUrl}/api/agents`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agent-ID": agentId },
      body: JSON.stringify({ name: "worker-quiet", isLead: false, harness_provider: "claude" }),
    });

    // Re-register without harness_provider (older worker).
    const res = await fetch(`${baseUrl}/api/agents`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agent-ID": agentId },
      body: JSON.stringify({ name: "worker-quiet", isLead: false }),
    });
    expect(res.status).toBe(200);

    // Existing value preserved (so PATCH overrides aren't clobbered by
    // older workers re-registering without the field).
    const row = await getAgentById(agentId);
    expect(row?.harnessProvider).toBe("claude");
  });
});

describe("PATCH /api/agents/:id/runtime", () => {
  test("persists OpenCode ACP target and protocol options with the model override", async () => {
    const a = await createAgent({
      name: "runtime-acp-opencode",
      isLead: false,
      status: "idle",
      capabilities: [],
    });

    const res = await fetch(`${baseUrl}/api/agents/${a.id}/runtime`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        harness_provider: "acp",
        model: "opencode/big-pickle",
        reasoning_effort: null,
        acp: {
          target: "opencode",
          options: { thought: "high", autoApprove: true },
        },
      }),
    });
    expect(res.status).toBe(200);

    const rows = await getSwarmConfigs({ scope: "agent", scopeId: a.id });
    expect(rows.find((config) => config.key === "ACP_TARGET")?.value).toBe("opencode");
    expect(rows.find((config) => config.key === "MODEL_OVERRIDE")?.value).toBe(
      "opencode/big-pickle",
    );
    expect(JSON.parse(rows.find((config) => config.key === "ACP_CONFIG_OPTIONS")!.value)).toEqual({
      thought: "high",
      autoApprove: true,
    });
  });

  test("persists custom ACP launch settings and rejects them for another harness", async () => {
    const a = await createAgent({
      name: "runtime-acp-custom",
      isLead: false,
      status: "idle",
      capabilities: [],
    });
    const acp = {
      target: "custom",
      command: "my-agent",
      args: ["--acp"],
      envKeys: ["MY_AGENT_TOKEN"],
      modelEnvKey: "MY_AGENT_MODEL",
    };

    const res = await fetch(`${baseUrl}/api/agents/${a.id}/runtime`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ harness_provider: "acp", model: "model-1", acp }),
    });
    expect(res.status).toBe(200);
    const rows = await getSwarmConfigs({ scope: "agent", scopeId: a.id });
    expect(rows.find((config) => config.key === "ACP_TARGET_COMMAND")?.value).toBe("my-agent");
    expect(rows.find((config) => config.key === "ACP_TARGET_ARGS")?.value).toBe('["--acp"]');
    expect(rows.find((config) => config.key === "ACP_TARGET_ENV_KEYS")?.value).toBe(
      '["MY_AGENT_TOKEN"]',
    );
    expect(rows.find((config) => config.key === "ACP_MODEL_ENV_KEY")?.value).toBe("MY_AGENT_MODEL");

    const invalid = await fetch(`${baseUrl}/api/agents/${a.id}/runtime`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ harness_provider: "codex", model: "gpt-5.4", acp }),
    });
    expect(invalid.status).toBe(400);
  });

  test("reports explicit, effective, and inherited Claude transports without credentials", async () => {
    const a = await createAgent({
      name: "runtime-claude-metadata",
      isLead: false,
      status: "idle",
      capabilities: [],
    });
    await upsertSwarmConfig({ scope: "global", key: "CLAUDE_TRANSPORT", value: "sdk" });
    await upsertSwarmConfig({
      scope: "global",
      key: "CLAUDE_CODE_OAUTH_TOKEN",
      value: "secret-test-token",
      isSecret: true,
    });

    const inheritedRes = await fetch(`${baseUrl}/api/agents/${a.id}/runtime`);
    expect(inheritedRes.status).toBe(200);
    const inheritedBody = await inheritedRes.json();
    expect(inheritedBody).toEqual({
      claude: {
        transport: null,
        effectiveTransport: "sdk",
        inheritedTransport: "sdk",
        bridgeEffective: false,
      },
    });
    expect(JSON.stringify(inheritedBody)).not.toContain("secret-test-token");

    const setRes = await fetch(`${baseUrl}/api/agents/${a.id}/runtime`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ harness_provider: "claude", claude: { transport: "cli" } }),
    });
    expect(setRes.status).toBe(200);

    const explicitRes = await fetch(`${baseUrl}/api/agents/${a.id}/runtime`);
    expect(await explicitRes.json()).toEqual({
      claude: {
        transport: "cli",
        effectiveTransport: "cli",
        inheritedTransport: "sdk",
        bridgeEffective: false,
      },
    });
  });

  test("rejects SDK when configured Claude Bridge is effective and rolls back the PATCH", async () => {
    const a = await createAgent({
      name: "runtime-claude-bridge-conflict",
      isLead: false,
      status: "idle",
      capabilities: [],
    });
    await upsertSwarmConfig({ scope: "global", key: "SWARM_USE_CLAUDE_BRIDGE", value: "true" });
    await upsertSwarmConfig({
      scope: "global",
      key: "CLAUDE_CODE_OAUTH_TOKEN",
      value: "secret-test-token",
      isSecret: true,
    });

    const res = await fetch(`${baseUrl}/api/agents/${a.id}/runtime`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ harness_provider: "claude", claude: { transport: "sdk" } }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error:
        "SDK transport cannot run while Claude Bridge is active. Choose CLI, or disable the bridge configuration.",
    });
    expect((await getAgentById(a.id))?.harnessProvider).toBeNull();
    expect(await getSwarmConfigs({ scope: "agent", scopeId: a.id })).toHaveLength(0);
  });

  test("uses repository scope when validating an inherited Claude transport", async () => {
    const a = await createAgent({
      name: "runtime-claude-repo-conflict",
      isLead: false,
      status: "idle",
      capabilities: [],
    });
    await upsertSwarmConfig({ scope: "global", key: "CLAUDE_TRANSPORT", value: "cli" });
    await upsertSwarmConfig({
      scope: "repo",
      scopeId: "repo-runtime",
      key: "CLAUDE_TRANSPORT",
      value: "sdk",
    });
    await upsertSwarmConfig({
      scope: "repo",
      scopeId: "repo-runtime",
      key: "CLAUDE_BINARY",
      value: "claude-bridge",
    });

    const res = await fetch(`${baseUrl}/api/agents/${a.id}/runtime?repoId=repo-runtime`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ harness_provider: "claude", claude: { transport: null } }),
    });
    expect(res.status).toBe(400);
    expect((await getAgentById(a.id))?.harnessProvider).toBeNull();
    expect(await getSwarmConfigs({ scope: "agent", scopeId: a.id })).toHaveLength(0);
  });
});

// ─── PATCH /api/agents/:id/runtime — reasoning_effort (Phase 2) ─────────────

describe("PATCH /api/agents/:id/runtime — reasoning_effort", () => {
  test("omitted reasoning_effort leaves an existing override untouched", async () => {
    const a = await createAgent({
      name: "reasoning-target-5",
      isLead: false,
      status: "idle",
      capabilities: [],
    });

    await fetch(`${baseUrl}/api/agents/${a.id}/runtime`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        harness_provider: "claude",
        model: "claude-opus-4-8",
        reasoning_effort: "low",
      }),
    });

    // Re-PATCH without reasoning_effort at all (e.g. only changing the model).
    const res = await fetch(`${baseUrl}/api/agents/${a.id}/runtime`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ harness_provider: "claude", model: "claude-opus-4-8" }),
    });
    expect(res.status).toBe(200);

    const rows = await getSwarmConfigs({ scope: "agent", scopeId: a.id });
    expect(rows.find((r) => r.key === "REASONING_EFFORT_OVERRIDE")?.value).toBe("low");
  });
});

// ─── deleteSwarmConfigByKey helper (Phase 2) ────────────────────────────────

describe("deleteSwarmConfigByKey", () => {
  test("global scope: removes a row looked up with scopeId ignored (NULL-safe)", async () => {
    await upsertSwarmConfig({
      scope: "global",
      key: "GLOBAL_TEST_DELETE_BY_KEY",
      value: "x",
      description: "test setup",
    });
    const result = await deleteSwarmConfigByKey(
      "global",
      "irrelevant",
      "GLOBAL_TEST_DELETE_BY_KEY",
    );
    expect(result).toBe(true);
    expect(
      (await getSwarmConfigs({ scope: "global" })).find(
        (r) => r.key === "GLOBAL_TEST_DELETE_BY_KEY",
      ),
    ).toBeUndefined();
  });
});

// ─── GET /api/agents — effective Claude transport on list rows ───────────────

describe("GET /api/agents claudeTransport", () => {
  test("an invalid stored transport omits the field instead of failing the list", async () => {
    const a = await createAgent({
      name: "transport-claude-invalid",
      isLead: false,
      status: "idle",
      capabilities: [],
      harnessProvider: "claude",
    });
    await upsertSwarmConfig({
      scope: "agent",
      scopeId: a.id,
      key: "CLAUDE_TRANSPORT",
      value: "bogus",
    });

    const res = await fetch(`${baseUrl}/api/agents`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { agents: { id: string; claudeTransport?: string }[] };
    expect(body.agents.find((agent) => agent.id === a.id)?.claudeTransport).toBeUndefined();
  });
});
