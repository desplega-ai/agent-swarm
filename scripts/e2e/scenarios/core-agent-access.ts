import { sql } from "../db";
import { asRecord, asRecords, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import {
  cancelQuietly,
  claimTask,
  createAssignedTask,
  expectToolOk,
  readTask,
  registerWorker,
  retireAgent,
  UUID,
} from "./core-helpers";

const GHOST = "00000000-0000-4000-8000-00000000dead";

async function readAgent(ctx: ScenarioContext, agentId: string): Promise<Record<string, unknown>> {
  const response = await ctx.api("GET", `/api/agents/${agentId}`);
  expectStatus(response, [200], `read agent ${agentId}`);
  return asRecord(response.json);
}

/** Worker-reported credential readiness, the roll-up behind /status/test-connection. */
async function credentialStatus(ctx: ScenarioContext): Promise<void> {
  // "grok" keeps this scenario's credential reports apart from every other harness.
  const agentId = await registerWorker(ctx, "creds", { harness_provider: "grok" });
  expect((await readAgent(ctx, agentId)).harnessProvider === "grok", "Agent is not on grok");

  let response = await ctx.api("PUT", `/api/agents/${agentId}/credential-status`, {
    body: { ready: false, missing: ["GROK_API_KEY"] },
  });
  expectStatus(response, [200], "report missing credentials");
  let agent = asRecord(response.json);
  expect(agent.status === "waiting_for_credentials", `Status is ${String(agent.status)}`);
  expect(
    JSON.stringify(agent.credentialMissing) === JSON.stringify(["GROK_API_KEY"]),
    "credentialMissing not stored",
  );

  response = await ctx.api("GET", `/api/agents/${agentId}/credential-status`);
  expectStatus(response, [200], "single credential status");
  let entry = asRecord(response.json);
  expect(
    entry.agentId === agentId &&
      entry.status === "waiting_for_credentials" &&
      entry.harnessProvider === "grok" &&
      JSON.stringify(entry.missing) === JSON.stringify(["GROK_API_KEY"]) &&
      entry.credStatus === null,
    `Unexpected credential status ${JSON.stringify(entry)}`,
  );
  response = await ctx.api("GET", "/api/agents/credential-status?status=waiting_for_credentials");
  expectStatus(response, [200], "bulk credential status, waiting filter");
  expect(
    asRecords(response.json, "agents").some((row) => row.agentId === agentId),
    "Bulk filter omitted the waiting agent",
  );
  response = await ctx.api("GET", "/api/agents/credential-status?status=busy");
  expectStatus(response, [200], "bulk credential status, busy filter");
  expect(
    !asRecords(response.json, "agents").some((row) => row.agentId === agentId),
    "Bulk busy filter returned the waiting agent",
  );
  expectStatus(
    await ctx.api("GET", "/api/agents/credential-status?status=nonsense"),
    [400],
    "bulk filter with an unknown status",
  );
  expectStatus(
    await ctx.api("GET", `/api/agents/${GHOST}/credential-status`),
    [404],
    "credential status of an unknown agent",
  );
  expectStatus(
    await ctx.api("PUT", `/api/agents/${GHOST}/credential-status`, { body: { ready: true } }),
    [404],
    "report credentials of an unknown agent",
  );
  expectStatus(
    await ctx.api("PUT", `/api/agents/${agentId}/credential-status`, { body: { ready: "yes" } }),
    [400],
    "malformed credential report",
  );

  // No live test yet: test-connection explains instead of failing the request.
  response = await ctx.api("POST", "/status/test-connection", { body: { provider: "grok" } });
  expectStatus(response, [200], "test-connection before any live test");
  expect(
    asRecord(response.json).ok === false && typeof asRecord(response.json).error === "string",
    "test-connection should report ok:false with an error before a live test",
  );

  const testedAt = Date.now();
  response = await ctx.api("PUT", `/api/agents/${agentId}/credential-status`, {
    body: {
      ready: true,
      missing: [],
      cred_status: {
        ready: true,
        missing: [],
        satisfiedBy: "env",
        reportedAt: testedAt,
        reportKind: "boot",
        liveTest: { ok: true, latency_ms: 123, testedAt },
      },
    },
  });
  expectStatus(response, [200], "report a passing live test");
  agent = asRecord(response.json);
  expect(agent.status === "idle", `Agent is ${String(agent.status)} after credentials arrived`);
  expect(agent.credentialMissing === null, "credentialMissing survived ready:true");
  entry = asRecord(
    asRecord((await ctx.api("GET", `/api/agents/${agentId}/credential-status`)).json).credStatus,
  );
  expect(
    entry.ready === true && asRecord(entry.liveTest).latency_ms === 123,
    "credStatus snapshot is not exposed",
  );
  response = await ctx.api("POST", "/status/test-connection", { body: { provider: "grok" } });
  expectStatus(response, [200], "test-connection after a passing live test");
  expect(
    asRecord(response.json).ok === true && asRecord(response.json).latency_ms === 123,
    `test-connection does not echo the reported live test: ${response.text}`,
  );

  response = await ctx.api("PUT", `/api/agents/${agentId}/credential-status`, {
    body: {
      cred_status: {
        ready: false,
        missing: ["GROK_API_KEY"],
        reportedAt: testedAt + 1000,
        liveTest: {
          ok: false,
          error: `bad key ${ctx.nonce}`,
          latency_ms: 9,
          testedAt: testedAt + 1000,
        },
      },
    },
  });
  expectStatus(response, [200], "report a failing live test");
  response = await ctx.api("POST", "/status/test-connection", { body: { provider: "grok" } });
  expect(
    asRecord(response.json).ok === false &&
      String(asRecord(response.json).error).includes(ctx.nonce),
    `test-connection did not surface the newest failing live test: ${response.text}`,
  );
  expectStatus(
    await ctx.api("POST", "/status/test-connection", { body: { provider: "not-a-harness" } }),
    [400],
    "test-connection with an unknown provider",
  );
  expectStatus(
    await ctx.api("POST", "/status/test-connection", { apiKey: null, body: { provider: "grok" } }),
    [401],
    "test-connection without credentials",
  );
  // The roll-up ignores offline agents.
  expectStatus(
    await ctx.api("POST", "/close", { agentId, body: {} }),
    [204],
    "close the credentials agent",
  );

  const piAgentId = await registerWorker(ctx, "pi-catalog", { harness_provider: "pi" });
  const piModelIds = ["openrouter/google/gemini-3-flash-preview"];
  expectStatus(
    await ctx.api("PUT", `/api/agents/${piAgentId}/credential-status`, {
      agentId: piAgentId,
      body: { cred_status: { ready: true, reportedAt: Date.now(), piModelIds } },
    }),
    [200],
    "report the Pi worker's model catalog",
  );
  const piAgent = await readAgent(ctx, piAgentId);
  expect(
    JSON.stringify(asRecord(piAgent.credStatus).piModelIds) === JSON.stringify(piModelIds),
    "Pi worker model IDs did not reach the dashboard agent payload",
  );
  await ctx.api("POST", "/close", { agentId: piAgentId, body: {} });
}

/** Agent-bound worker tokens: mint, act as the agent, rotate, revoke. */
async function workerTokens(ctx: ScenarioContext): Promise<void> {
  const agentId = await registerWorker(ctx, "token");

  let response = await ctx.api("POST", `/api/agents/${agentId}/token`, { body: {} });
  expectStatus(response, [200], "mint worker token");
  let minted = asRecord(response.json);
  expect(
    minted.agentId === agentId && minted.agentCreated === false && minted.expiresAt === null,
    `Unexpected mint response ${JSON.stringify({ ...minted, plaintext: "<hidden>" })}`,
  );
  expect(
    typeof minted.plaintext === "string" && minted.plaintext.startsWith("aseph_"),
    "Minted plaintext has no aseph_ prefix",
  );
  expect(response.headers.get("cache-control") === "no-store", "Token response is cacheable");
  const firstTokenId = String(minted.tokenId);
  const firstToken = String(minted.plaintext);
  expect(
    ctx.db.get<{ n: number }>(
      sql`SELECT COUNT(*) AS n FROM session_tokens WHERE id = ${firstTokenId}`,
    )?.n === 1,
    "Minted token has no session_tokens row",
  );

  expectStatus(
    await ctx.api("POST", `/api/agents/${agentId}/token`, { body: {} }),
    [409],
    "second token while one is active",
  );
  expectStatus(
    await ctx.api("POST", `/api/agents/${GHOST}/token`, { body: {} }),
    [404],
    "mint for an unknown agent without a name",
  );
  response = await ctx.api("POST", `/api/agents/core-created-${ctx.nonce}/token`, {
    body: { name: `core-token-created-${ctx.nonce}` },
  });
  expectStatus(response, [200], "mint creates the agent when a name is given");
  minted = asRecord(response.json);
  expect(minted.agentCreated === true, "agentCreated is false for a new agent");
  const createdId = `core-created-${ctx.nonce}`;
  expect(
    ctx.db.get<{ status: string }>(sql`SELECT status FROM agents WHERE id = ${createdId}`)
      ?.status === "offline",
    "Agent created by the token route is not offline",
  );
  expectStatus(
    await ctx.api("DELETE", `/api/agents/${createdId}/token`),
    [200],
    "revoke the created agent's token",
  );

  // The token authenticates as the agent, with no X-Agent-ID header.
  response = await ctx.api("GET", "/api/poll", { apiKey: firstToken });
  expectStatus(response, [200], "poll with the worker token");
  expect(asRecord(response.json).trigger === null, "Idle token agent received a trigger");
  response = await ctx.api("GET", `/api/agents/${agentId}`, { apiKey: firstToken });
  expectStatus(response, [200], "read self with the worker token");

  // A token cannot manage tokens.
  response = await ctx.api("POST", `/api/agents/${agentId}/token/rotate`, {
    apiKey: firstToken,
    body: {},
  });
  expectStatus(response, [403], "rotate with a worker token");
  expect(
    String(asRecord(response.json).error).includes("operator or user credentials"),
    "Token-managed 403 lacks reason",
  );

  response = await ctx.api("POST", `/api/agents/${agentId}/token/rotate`, {
    body: { graceSec: 0 },
  });
  expectStatus(response, [200], "rotate worker token");
  const rotated = asRecord(response.json);
  expect(rotated.tokenId !== firstTokenId, "Rotation reused the token id");
  expect(
    typeof rotated.plaintext === "string" && rotated.plaintext !== firstToken,
    "Rotation returned the old plaintext",
  );
  expect(typeof rotated.previousExpiresAt === "string", "Rotation lacks previousExpiresAt");
  const secondToken = String(rotated.plaintext);
  expectStatus(
    await ctx.api("GET", "/api/poll", { apiKey: secondToken }),
    [200],
    "poll with the rotated token",
  );
  const oldTokenGone = await pollUntil(
    async () => (await ctx.api("GET", "/api/poll", { apiKey: firstToken })).status === 401,
    10_000,
    250,
  );
  expect(oldTokenGone, "The previous token still works after graceSec 0");

  response = await ctx.api("DELETE", `/api/agents/${agentId}/token`);
  expectStatus(response, [200], "revoke worker tokens");
  expect(Number(asRecord(response.json).revoked) >= 1, "Revoke reported nothing revoked");
  expectStatus(
    await ctx.api("GET", "/api/poll", { apiKey: secondToken }),
    [401],
    "poll with the revoked token",
  );
  response = await ctx.api("DELETE", `/api/agents/${agentId}/token`);
  expectStatus(response, [200], "revoke again");
  expect(asRecord(response.json).revoked === 0, "A second revoke revoked something");
  expectStatus(
    await ctx.api("POST", `/api/agents/${agentId}/token/rotate`, { body: {} }),
    [404],
    "rotate without an active token",
  );
}

/** A container with WORKER_TOKEN_EXCHANGE creates its agent with the token, then registers on it. */
async function agentCreatedWithToken(ctx: ScenarioContext): Promise<void> {
  const register = (id: string, apiKey: string | undefined, isLead: boolean) =>
    ctx.api("POST", "/api/agents", {
      ...(apiKey ? { apiKey } : { agentId: id }),
      body: {
        name: `core-boot-${isLead ? "lead" : "worker"}-${ctx.nonce}`,
        role: isLead ? "lead" : "worker",
        isLead,
        capabilities: ["core"],
        maxTasks: isLead ? 2 : 1,
        provider: "claude",
        harness_provider: "claude",
        runtimeInstanceId: crypto.randomUUID(),
      },
    });
  const profile = async (id: string) => {
    const { name, role, isLead, capabilities, maxTasks, provider, harnessProvider, status } =
      await readAgent(ctx, id);
    return JSON.stringify({
      name,
      role,
      isLead,
      capabilities,
      maxTasks,
      provider,
      harnessProvider,
      status,
    });
  };

  for (const isLead of [true, false]) {
    const sharedId = crypto.randomUUID();
    const tokenId = crypto.randomUUID();
    expectStatus(await register(sharedId, undefined, isLead), [201], "register on the shared key");
    let response = await ctx.api("POST", `/api/agents/${tokenId}/token`, {
      body: { name: `${isLead ? "lead" : "worker"}-${tokenId.slice(0, 8)}`, isLead },
    });
    expectStatus(response, [200], "create the agent with its token");
    const token = String(asRecord(response.json).plaintext);
    expectStatus(await register(tokenId, token, isLead), [201], "first registration on the token");
    const [viaToken, viaKey] = [await profile(tokenId), await profile(sharedId)];
    expect(viaToken === viaKey, `Agents differ: ${viaToken} and ${viaKey}`);
    expectStatus(await register(tokenId, token, isLead), [200], "second registration");

    // Restarts replace the token and do not pile up rows.
    for (let i = 0; i < 4; i++) {
      response = await ctx.api("POST", `/api/agents/${tokenId}/token/rotate`, {
        body: { graceSec: 0 },
      });
      expectStatus(response, [200], "rotate at a restart");
    }
    const rows = ctx.db.get<{ n: number }>(
      sql`SELECT COUNT(*) AS n FROM session_tokens WHERE "agentId" = ${tokenId}`,
    )?.n;
    expect(Number(rows) <= 2, `Dead worker tokens pile up: ${String(rows)} rows`);
    await retireAgent(ctx, sharedId);
    await retireAgent(ctx, tokenId);
  }

  // A name that an operator chose stays, and a worker token cannot make its agent a lead.
  const chosenId = crypto.randomUUID();
  const chosen = await ctx.api("POST", `/api/agents/${chosenId}/token`, {
    body: { name: `core-chosen-${ctx.nonce}` },
  });
  expectStatus(chosen, [200], "create a named agent with its token");
  const token = String(asRecord(chosen.json).plaintext);
  expectStatus(await register(chosenId, token, true), [201], "register as a lead on the token");
  const agent = await readAgent(ctx, chosenId);
  expect(agent.name === `core-chosen-${ctx.nonce}`, `Name changed to ${String(agent.name)}`);
  expect(agent.isLead === false, "A worker token made its agent a lead");
  await retireAgent(ctx, chosenId);
}

/** Ephemeral task and runtime tokens. */
async function sessionTokens(ctx: ScenarioContext): Promise<void> {
  const agentId = await registerWorker(ctx, "session-token");
  const taskId = await createAssignedTask(ctx, agentId, `session token task ${ctx.nonce}`);
  await claimTask(ctx, agentId, taskId);

  let response = await ctx.api("POST", "/api/sessions/tokens", {
    body: { agentId, taskId, ttlMs: 120_000 },
  });
  expectStatus(response, [200], "mint task token");
  const minted = asRecord(response.json);
  expect(
    typeof minted.tokenId === "string" &&
      typeof minted.plaintext === "string" &&
      minted.plaintext.startsWith("aseph_"),
    "Task token response is malformed",
  );
  const token = String(minted.plaintext);
  const tokenId = String(minted.tokenId);

  // The task token acts on its own task.
  response = await ctx.api("POST", `/api/tasks/${taskId}/progress`, {
    apiKey: token,
    body: { progress: `via task token ${ctx.nonce}` },
  });
  expectStatus(response, [200], "progress with a task token");
  expect(
    String((await readTask(ctx, taskId)).progress).includes(ctx.nonce),
    "Progress written with the task token was not stored",
  );

  // Validation and authorization.
  expectStatus(
    await ctx.api("POST", "/api/sessions/tokens", { body: { agentId, taskId } }),
    [400],
    "task token without ttlMs",
  );
  expectStatus(
    await ctx.api("POST", "/api/sessions/tokens", { body: { agentId } }),
    [400],
    "token without taskId or runtimeId",
  );
  expectStatus(
    await ctx.api("POST", "/api/sessions/tokens", {
      body: { agentId, taskId, runtimeId: "rt", ttlMs: 1000 },
    }),
    [400],
    "token with both taskId and runtimeId",
  );
  expectStatus(
    await ctx.api("POST", "/api/sessions/tokens", {
      apiKey: null,
      body: { agentId, taskId, ttlMs: 1000 },
    }),
    [401],
    "mint without credentials",
  );
  expectStatus(
    await ctx.api("POST", "/api/sessions/tokens", {
      apiKey: token,
      body: { agentId, taskId, ttlMs: 1000 },
    }),
    [401],
    "a task token cannot mint",
  );
  expectStatus(
    await ctx.api("DELETE", `/api/sessions/tokens/${tokenId}`, { apiKey: null }),
    [401],
    "revoke without credentials",
  );

  // A runtime token is minted by the operator and revoked the same way.
  response = await ctx.api("POST", "/api/sessions/tokens", {
    body: { agentId, runtimeId: `core-runtime-${ctx.nonce}` },
  });
  expectStatus(response, [200], "mint runtime token");
  const runtimeTokenId = String(asRecord(response.json).tokenId);
  expectStatus(
    await ctx.api("DELETE", `/api/sessions/tokens/${runtimeTokenId}`),
    [204],
    "revoke runtime token",
  );

  expectStatus(
    await ctx.api("DELETE", `/api/sessions/tokens/${tokenId}`),
    [204],
    "revoke task token",
  );
  expectStatus(
    await ctx.api("DELETE", `/api/sessions/tokens/${tokenId}`),
    [204],
    "revoke the task token again",
  );
  expectStatus(
    await ctx.api("GET", `/api/tasks/${taskId}`, { apiKey: token }),
    [401],
    "read with the revoked task token",
  );
  await cancelQuietly(ctx, taskId);
  expect(UUID.test(taskId), "Task id is not a UUID");
}

/**
 * A runtime token's own-scope config read and poll log no config.read.secrets deny:
 * the read still returns the agent's secrets, so the deny refused nothing. Pooled
 * runtimes repeat both every 30 s. A refused read is still audited (the control).
 */
async function runtimeSecretProbeAudit(ctx: ScenarioContext): Promise<void> {
  const agentId = await registerWorker(ctx, "secret-probe");
  const key = `E2E_PROBE_SECRET_${ctx.nonce.toUpperCase()}`;
  const value = `probe-value-${ctx.nonce}`;
  let response = await ctx.api("PUT", "/api/config", {
    body: { key, value, scope: "agent", scopeId: agentId, isSecret: true },
  });
  expectStatus(response, [200], "store the agent-scoped secret");
  const configId = String(asRecord(response.json).id);
  response = await ctx.api("POST", "/api/sessions/tokens", {
    body: { agentId, runtimeId: `probe-runtime-${ctx.nonce}` },
  });
  expectStatus(response, [200], "mint runtime token");
  const token = String(asRecord(response.json).plaintext);
  const tokenId = String(asRecord(response.json).tokenId);
  const denies = () =>
    Number(
      ctx.db.get<{ n: number | string }>(
        sql`SELECT COUNT(*) AS n FROM permission_audit WHERE "principalId" = ${agentId}
            AND verb = 'config.read.secrets' AND decision = 'deny'`,
      )?.n ?? 0,
    );

  // What the runner's env reload sends: the worker gets its own secret unmasked.
  response = await ctx.api(
    "GET",
    `/api/config/resolved?agentId=${agentId}&includeSecrets=true&key=${key}`,
    { apiKey: token },
  );
  expectStatus(response, [200], "own-scope resolved read with a runtime token");
  expect(
    asRecords(response.json, "configs").some((row) => row.key === key && row.value === value),
    "Runtime token no longer reads its own secret",
  );
  expectStatus(await ctx.api("GET", "/api/poll", { apiKey: token }), [200], "runtime poll");

  // Control: a list read is not own-scope, so it is refused, masked and audited.
  response = await ctx.api("GET", `/api/config?key=${key}&includeSecrets=true`, {
    apiKey: token,
  });
  expectStatus(response, [200], "list read with a runtime token");
  expect(!response.text.includes(value), "List read revealed the secret");
  expect(await pollUntil(() => denies() >= 1, 10_000), "The refused list read was not audited");
  expect(denies() === 1, `Own-scope read or poll logged ${denies() - 1} extra deny row(s)`);

  expectStatus(await ctx.api("DELETE", `/api/sessions/tokens/${tokenId}`), [204], "revoke");
  expectStatus(await ctx.api("DELETE", `/api/config/${configId}`), [200, 204], "delete secret");
}

/** A scoped runner can inspect an offer before making the explicit acceptance decision. */
async function reviewingOfferBootstrap(ctx: ScenarioContext): Promise<void> {
  const agentId = await registerWorker(ctx, "review-bootstrap");
  const otherId = await registerWorker(ctx, "review-bootstrap-other");
  const mint = async (id: string) => {
    const response = await ctx.api("POST", "/api/sessions/tokens", {
      body: { agentId: id, runtimeId: `review-runtime-${id}` },
    });
    expectStatus(response, [200], "mint a reviewing worker's runtime token");
    const result = asRecord(response.json);
    return { apiKey: String(result.plaintext), tokenId: String(result.tokenId) };
  };
  const worker = await mint(agentId);
  const other = await mint(otherId);
  const key = `E2E_REVIEW_SECRET_${ctx.nonce.toUpperCase()}`;
  const value = `review-value-${ctx.nonce}`;
  const stored = await ctx.api("PUT", "/api/config", {
    body: { key, value, scope: "agent", scopeId: agentId, isSecret: true },
  });
  expectStatus(stored, [200], "store agent-scoped configuration");
  const configId = String(asRecord(stored.json).id);
  const offered = await ctx.api("POST", "/api/tasks", {
    body: {
      task: `review bootstrap ${ctx.nonce}`,
      offeredTo: agentId,
      routingReason: "human_pinned",
      source: "api",
    },
  });
  expectStatus(offered, [201], "offer a task");
  const taskId = String(asRecord(offered.json).id);
  const headers = { "X-Source-Task-Id": taskId };
  const configPath = `/api/config/resolved?agentId=${agentId}&includeSecrets=true&key=${key}`;
  const refuseMcpBootstrap = async (apiKey: string, label: string) => {
    const response = await ctx.api("POST", "/mcp", {
      apiKey,
      headers: { ...headers, Accept: "application/json, text/event-stream" },
      body: {
        jsonrpc: "2.0",
        method: "initialize",
        id: 1,
        params: {
          protocolVersion: "2025-03-26",
          clientInfo: { name: "offer-review", version: "1" },
          capabilities: {},
        },
      },
    });
    expectStatus(response, [403], label);
    expect(
      asRecord(response.json).error === "X-Source-Task-Id does not belong to token agent",
      `${label}: refused for a reason other than the source-task binding`,
    );
  };
  // An offer that the runner has not yet polled cannot bootstrap a review.
  expectStatus(
    await ctx.api("GET", configPath, { apiKey: worker.apiKey, headers }),
    [403],
    "bootstrap an unpolled offer",
  );
  await refuseMcpBootstrap(worker.apiKey, "unpolled offer cannot initialize MCP");
  const poll = await ctx.api("GET", "/api/poll", { apiKey: worker.apiKey });
  expectStatus(poll, [200], "poll with the runtime token");
  const trigger = asRecord(asRecord(poll.json).trigger);
  expect(
    trigger.type === "task_offered" && trigger.taskId === taskId,
    "The runner did not receive its offer",
  );
  const original = await readTask(ctx, taskId);
  expect(original.status === "reviewing" && original.agentId == null, "Offer was not in review");

  const config = await ctx.api("GET", configPath, { apiKey: worker.apiKey, headers });
  expectStatus(config, [200], "load the reviewing worker's own resolved configuration");
  const withoutOffer = await ctx.api("GET", configPath, { apiKey: worker.apiKey });
  expectStatus(withoutOffer, [200], "load the worker's unbound configuration");
  expect(
    asRecords(config.json, "configs").some((row) => row.key === key && row.value === value),
    "Review bootstrap cannot read the worker's own configuration",
  );
  expect(
    JSON.stringify(asRecord(config.json).configs) ===
      JSON.stringify(asRecord(withoutOffer.json).configs),
    "Review bootstrap changed the worker's config scope",
  );
  expectStatus(
    await ctx.api("GET", configPath, { apiKey: other.apiKey, headers }),
    [403],
    "another worker cannot bootstrap this review",
  );
  await refuseMcpBootstrap(other.apiKey, "another worker cannot initialize this review");
  expectStatus(
    await ctx.api("GET", `/api/config/resolved?agentId=${otherId}`, {
      apiKey: worker.apiKey,
      headers,
    }),
    [403],
    "review cannot bootstrap another worker's configuration",
  );
  expectStatus(
    await ctx.api("GET", "/api/config", { apiKey: worker.apiKey, headers }),
    [403],
    "review is not a source task on ordinary HTTP routes",
  );

  const review = await ctx.connectMcp(agentId, { apiKey: worker.apiKey, headers });
  try {
    // A non-chat task-owned MCP session excludes chat-reply; the review must be
    // unbound until acceptance, so its general worker tool surface stays intact.
    expect(
      (await review.listTools()).some((tool) => tool.name === "chat-reply"),
      "The reviewing session was incorrectly bound to the offer",
    );
    await expectToolOk(review, "get-task-details", { taskId });
    // The runner reports every tool call as progress. Losing `reviewing` here
    // would refuse the session's next MCP call and its accept.
    expectStatus(
      await ctx.api("POST", `/api/tasks/${taskId}/progress`, {
        apiKey: worker.apiKey,
        body: { progress: "Reviewing task details" },
      }),
      [200],
      "report progress during the review",
    );
    const stillReviewing = await readTask(ctx, taskId);
    expect(
      stillReviewing.status === "reviewing" && stillReviewing.agentId == null,
      "Initializing, inspecting or reporting progress on the offer implicitly accepted it",
    );
    await expectToolOk(review, "task-action", { action: "accept", taskId });
  } finally {
    await review.close();
  }
  const accepted = await readTask(ctx, taskId);
  expect(
    accepted.status === "pending" && accepted.agentId === agentId,
    "Explicit acceptance did not assign the task",
  );
  expectStatus(
    await ctx.api("GET", configPath, { apiKey: worker.apiKey, headers }),
    [200],
    "load configuration after acceptance",
  );
  const assigned = await ctx.connectMcp(agentId, { apiKey: worker.apiKey, headers });
  try {
    expect(
      !(await assigned.listTools()).some((tool) => tool.name === "chat-reply"),
      "The accepted, non-chat task lost its source-task binding",
    );
  } finally {
    await assigned.close();
  }

  await cancelQuietly(ctx, taskId);
  expectStatus(await ctx.api("DELETE", `/api/config/${configId}`), [200, 204], "delete config");
  for (const token of [worker, other]) {
    expectStatus(await ctx.api("DELETE", `/api/sessions/tokens/${token.tokenId}`), [204], "revoke");
  }
  await retireAgent(ctx, agentId);
  await retireAgent(ctx, otherId);
}

export const coreAgentAccess: Scenario = {
  name: "core-agent-access",
  order: 205,
  async run(ctx) {
    await credentialStatus(ctx);
    await workerTokens(ctx);
    await agentCreatedWithToken(ctx);
    await sessionTokens(ctx);
    await runtimeSecretProbeAudit(ctx);
    await reviewingOfferBootstrap(ctx);
  },
};
