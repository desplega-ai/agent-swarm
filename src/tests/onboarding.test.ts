import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { closeDb, getDbClient, getSwarmConfigs, initDb, upsertSwarmConfig } from "../be/db";
import { resetEmbeddingProvider } from "../be/memory";
import type { OnboardingState } from "../be/onboarding";
import {
  __resetInjectedEnvTracking,
  _resetAutoReloadForTests,
  handleCore,
  loadGlobalConfigsIntoEnv,
} from "../http/core";
import { handleOnboarding } from "../http/onboarding";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { telemetry } from "../telemetry";
import { listenOnFreePort } from "./test-net";

const API_KEY = "example-onboarding-test-key";
const ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "EMBEDDING_API_KEY",
  "EMBEDDING_API_BASE_URL",
  "EMBEDDING_MODEL",
  "EMBEDDING_QUERY_PREFIX",
  "EMBEDDING_DOCUMENT_PREFIX",
  "GITHUB_TOKEN",
  "GITLAB_TOKEN",
  "BITBUCKET_TOKEN",
  "SLACK_BOT_TOKEN",
  "SLACK_APP_TOKEN",
  "SLACK_MODE",
  "COMB_ENABLED",
  "AGENT_FS_API_URL",
];

let server: Server;
let baseUrl: string;
const savedEnv = new Map<string, string | undefined>();
const capturedTelemetry: Array<{
  event: string;
  properties: Record<string, string | boolean | number>;
}> = [];
const originalOnboardingTelemetry = telemetry.onboarding;

beforeAll(async () => {
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
  telemetry.onboarding = (event, properties) => capturedTelemetry.push({ event, properties });
  initDb(":memory:");
  server = createServer(async (req, res) => {
    if (await handleCore(req, res, req.headers["x-agent-id"] as string | undefined, API_KEY)) {
      return;
    }
    const segments = getPathSegments(req.url || "");
    const query = parseQueryParams(req.url || "");
    if (await handleOnboarding(req, res, segments, query)) return;
    res.writeHead(404).end();
  });
  baseUrl = `http://127.0.0.1:${await listenOnFreePort(server)}`;
});

afterAll(async () => {
  _resetAutoReloadForTests();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDb();
  telemetry.onboarding = originalOnboardingTelemetry;
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

beforeEach(async () => {
  await Bun.sleep(0);
  const client = getDbClient();
  await client.run("DELETE FROM scheduled_tasks");
  await client.run("DELETE FROM agent_tasks");
  await client.run("DELETE FROM agents");
  await client.run("DELETE FROM users");
  await client.run("DELETE FROM oauth_authorizations");
  await client.run("DELETE FROM oauth_apps");
  await client.run("DELETE FROM swarm_config");
  for (const key of ENV_KEYS) delete process.env[key];
  capturedTelemetry.length = 0;
  resetEmbeddingProvider();
  _resetAutoReloadForTests();
});

function headers(): Record<string, string> {
  return { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" };
}

async function request(
  path: string,
  init?: { method?: string; body?: Record<string, unknown> },
): Promise<Response> {
  return await fetch(`${baseUrl}${path}`, {
    method: init?.method,
    headers: headers(),
    ...(init?.body ? { body: JSON.stringify(init.body) } : {}),
  });
}

async function put(action: Record<string, unknown>): Promise<Response> {
  return await request("/api/onboarding", { method: "PUT", body: action });
}

async function getState(): Promise<OnboardingState> {
  const rows = await getSwarmConfigs({ scope: "global", key: "onboarding_state" });
  return JSON.parse(rows[0]!.value) as OnboardingState;
}

async function insertTask(options: {
  id: string;
  status?: string;
  taskType?: string | null;
  requestedByUserId?: string | null;
  parentTaskId?: string | null;
  finishedAt?: string | null;
}): Promise<void> {
  const now = new Date().toISOString();
  await getDbClient().run(
    `INSERT INTO agent_tasks (
       id, task, status, source, taskType, requestedByUserId, parentTaskId, finishedAt,
       swarmVersion, createdAt, lastUpdatedAt
     ) VALUES (?, ?, ?, 'ui', ?, ?, ?, ?, '1.0.0', ?, ?)`,
    [
      options.id,
      `Task ${options.id}`,
      options.status ?? "in_progress",
      options.taskType ?? null,
      options.requestedByUserId ?? null,
      options.parentTaskId ?? null,
      options.finishedAt ?? null,
      now,
      now,
    ],
  );
}

/** A finish time before the follow-up window of the first task step, so only the tree decides. */
function longAgo(): string {
  return new Date(Date.now() - 60_000).toISOString();
}

function startEmbeddingServer(response: () => Response): {
  server: ReturnType<typeof Bun.serve>;
  baseUrl: string;
} {
  const fake = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return response();
    },
  });
  return { server: fake, baseUrl: `http://127.0.0.1:${fake.port}/v1` };
}

function embeddingResponse(dimensions: number): Response {
  return Response.json({
    object: "list",
    data: [{ object: "embedding", index: 0, embedding: Array(dimensions).fill(0.1) }],
    model: "test-embedding-model",
    usage: { prompt_tokens: 1, total_tokens: 1 },
  });
}

describe("onboarding state", () => {
  test("a row stored before the agents step keeps its progress", async () => {
    const state = (await (await request("/api/onboarding")).json()) as {
      state: OnboardingState;
    };
    const stored = structuredClone(state.state) as unknown as {
      startedAt: string;
      steps: Record<string, unknown>;
    };
    stored.steps.name = {
      status: "done",
      at: stored.startedAt,
      method: "custom_name",
      errorClass: null,
    };
    delete stored.steps.agents;
    await upsertSwarmConfig({
      scope: "global",
      key: "onboarding_state",
      value: JSON.stringify(stored),
    });
    capturedTelemetry.length = 0;

    const body = (await (await request("/api/onboarding")).json()) as { state: OnboardingState };
    expect(body.state.startedAt).toBe(stored.startedAt);
    expect(body.state.steps.name).toMatchObject({ status: "done", method: "custom_name" });
    expect(body.state.steps.agents).toEqual({
      status: "todo",
      at: null,
      method: null,
      errorClass: null,
    });
    await Bun.sleep(10);
    expect(capturedTelemetry.filter((entry) => entry.event === "started")).toHaveLength(0);
  });

  test("embedding signals name the model and say whether the endpoint is local", async () => {
    const cases: Array<[string | undefined, boolean, string]> = [
      ["http://tei:80/v1", true, "local"],
      ["http://localhost:8080/v1", true, "local"],
      ["http://127.0.0.1:8091/v1", true, "local"],
      ["http://10.0.4.2/v1", true, "local"],
      ["http://[::1]:8080/v1", true, "local"],
      ["https://api.openai.com/v1", false, "openai"],
      ["https://openrouter.ai/api/v1", false, "openrouter"],
      ["https://ai-gateway.vercel.sh/v1", false, "vercel"],
      ["https://my-resource.services.ai.azure.com/openai/v1", false, "azure"],
      ["http://[2001:db8::1]/v1", false, "custom"],
      [undefined, false, "openai"],
    ];
    process.env.EMBEDDING_API_KEY = "local-tei";
    process.env.EMBEDDING_MODEL = "nomic-ai/nomic-embed-text-v1.5";
    for (const [baseUrl, local, provider] of cases) {
      if (baseUrl === undefined) delete process.env.EMBEDDING_API_BASE_URL;
      else process.env.EMBEDDING_API_BASE_URL = baseUrl;
      const body = (await (await request("/api/onboarding")).json()) as {
        signals: { embeddings: Record<string, unknown> };
      };
      expect({ baseUrl, embeddings: body.signals.embeddings }).toEqual({
        baseUrl,
        embeddings: {
          configured: true,
          dimensions: 512,
          model: "nomic-ai/nomic-embed-text-v1.5",
          local,
          provider,
          // The environment is the deployment's: a local endpoint is its local default.
          localDefault: local ? { model: "nomic-ai/nomic-embed-text-v1.5" } : null,
        },
      });
      // The signal never carries the key or the URL.
      expect(JSON.stringify(body.signals.embeddings)).not.toContain("local-tei");
      if (baseUrl) expect(JSON.stringify(body.signals.embeddings)).not.toContain(baseUrl);
    }

    // No model set: the provider's default model.
    delete process.env.EMBEDDING_MODEL;
    const fallback = (await (await request("/api/onboarding")).json()) as {
      signals: { embeddings: { model: string | null } };
    };
    expect(fallback.signals.embeddings.model).toBe("text-embedding-3-small");
  });

  describe("first task tree", () => {
    async function selectFirstTask(taskId: string): Promise<OnboardingState> {
      const response = await put({ action: "first_task", taskId, method: "free_form" });
      expect(response.status).toBe(200);
      return ((await response.json()) as { state: OnboardingState }).state;
    }

    async function readState(): Promise<OnboardingState> {
      return ((await (await request("/api/onboarding")).json()) as { state: OnboardingState })
        .state;
    }

    async function firstTaskEvents(): Promise<string[]> {
      await Bun.sleep(10);
      return capturedTelemetry
        .map((entry) => entry.event)
        .filter((event) => event === "first_task_completed" || event === "completed");
    }

    test("a completed root with an open task under it is not done, until the tree settles", async () => {
      await request("/api/onboarding");
      // The lead completes the root task when it delegates. The worker's
      // result goes to a lead follow-up, a grandchild of the root.
      await insertTask({ id: "root", status: "completed", finishedAt: longAgo() });
      await insertTask({
        id: "worker",
        status: "completed",
        parentTaskId: "root",
        finishedAt: longAgo(),
      });
      await insertTask({ id: "lead-follow-up", status: "pending", parentTaskId: "worker" });

      let state = await selectFirstTask("root");
      expect(state.steps.first_task.status).toBe("todo");
      expect(state.completedAt).toBeNull();
      await getDbClient().run("UPDATE agent_tasks SET status = 'in_progress' WHERE id = ?", [
        "lead-follow-up",
      ]);
      state = await readState();
      expect(state.steps.first_task.status).toBe("todo");
      expect(await firstTaskEvents()).toEqual([]);

      await getDbClient().run(
        "UPDATE agent_tasks SET status = 'completed', finishedAt = ? WHERE id = ?",
        [longAgo(), "lead-follow-up"],
      );
      state = await readState();
      expect(state.steps.first_task).toMatchObject({ status: "done", method: "free_form" });
      expect(state.completedAt).not.toBeNull();
      expect(await firstTaskEvents()).toEqual(["first_task_completed", "completed"]);
    });
  });
});

describe("onboarding memory probe", () => {
  test("saves a successful probe through a local embeddings server", async () => {
    const fake = startEmbeddingServer(() => embeddingResponse(512));
    try {
      const response = await request("/api/onboarding/memory", {
        method: "POST",
        body: {
          preset: "custom",
          baseUrl: fake.baseUrl,
          model: "test-embedding-model",
          apiKey: "example-openai-key",
        },
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ok: true, dimensions: 512 });
    } finally {
      fake.server.stop(true);
    }

    const configs = await getSwarmConfigs({ scope: "global" });
    expect(Object.fromEntries(configs.map((config) => [config.key, config.value]))).toMatchObject({
      EMBEDDING_API_BASE_URL: fake.baseUrl,
      EMBEDDING_MODEL: "test-embedding-model",
      EMBEDDING_API_KEY: "example-openai-key",
    });
    expect((await getState()).steps.memory).toMatchObject({
      status: "done",
      method: "custom",
      errorClass: null,
    });
  });

  test("probes and saves the first member of a reused OpenAI pool", async () => {
    const originalFetch = globalThis.fetch;
    let authorization: string | null = null;
    process.env.OPENAI_API_KEY = "example-first, example-second";
    globalThis.fetch = (async (input, init) => {
      const req = new Request(input, init);
      if (new URL(req.url).hostname !== "api.openai.com") return originalFetch(input, init);
      authorization = req.headers.get("authorization");
      return embeddingResponse(512);
    }) as typeof fetch;
    try {
      const response = await request("/api/onboarding/memory", {
        method: "POST",
        body: { preset: "openai", reuseKey: "OPENAI_API_KEY" },
      });
      expect(await response.json()).toMatchObject({ ok: true, dimensions: 512 });
      expect(authorization).toBe("Bearer example-first");
      const configs = await getSwarmConfigs({ scope: "global", key: "EMBEDDING_API_KEY" });
      expect(configs[0]?.value).toBe("example-first");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  for (const keyVar of ["EMBEDDING_API_KEY", "OPENAI_API_KEY"]) {
    test(`existing memory probes the first member of ${keyVar}`, async () => {
      const originalFetch = globalThis.fetch;
      let authorization: string | null = null;
      process.env[keyVar] = "example-first, example-second";
      process.env.EMBEDDING_API_BASE_URL = "https://api.openai.com/v1";
      globalThis.fetch = (async (input, init) => {
        const req = new Request(input, init);
        if (new URL(req.url).hostname !== "api.openai.com") return originalFetch(input, init);
        authorization = req.headers.get("authorization");
        return embeddingResponse(512);
      }) as typeof fetch;
      try {
        const response = await request("/api/onboarding/memory", {
          method: "POST",
          body: { preset: "existing" },
        });
        expect(await response.json()).toMatchObject({ ok: true, dimensions: 512 });
        expect(authorization).toBe("Bearer example-first");
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  }

  test("does not send a reused OpenAI key to another host", async () => {
    let hits = 0;
    const fake = startEmbeddingServer(() => {
      hits += 1;
      return embeddingResponse(512);
    });
    process.env.OPENAI_API_KEY = "server-held-openai-key";
    try {
      const response = await request("/api/onboarding/memory", {
        method: "POST",
        body: {
          preset: "custom",
          baseUrl: fake.baseUrl,
          model: "test-embedding-model",
          reuseKey: "OPENAI_API_KEY",
        },
      });
      expect(await response.json()).toMatchObject({
        ok: false,
        errorClass: "auth",
        error: "Enter an API key for this endpoint.",
      });
      expect(hits).toBe(0);
    } finally {
      fake.server.stop(true);
    }
  });

  test("only existing preset uses the implicit embedding key", async () => {
    let hits = 0;
    const fake = startEmbeddingServer(() => {
      hits += 1;
      return embeddingResponse(512);
    });
    process.env.EMBEDDING_API_BASE_URL = fake.baseUrl;
    process.env.EMBEDDING_MODEL = "test-embedding-model";
    process.env.EMBEDDING_API_KEY = "existing-endpoint-key";
    try {
      const custom = await request("/api/onboarding/memory", {
        method: "POST",
        body: {
          preset: "custom",
          baseUrl: fake.baseUrl,
          model: "test-embedding-model",
        },
      });
      expect(await custom.json()).toMatchObject({ ok: false, errorClass: "auth" });
      expect(hits).toBe(0);

      const existing = await request("/api/onboarding/memory", {
        method: "POST",
        body: { preset: "existing" },
      });
      expect(await existing.json()).toMatchObject({ ok: true, dimensions: 512 });
      expect(hits).toBe(1);
    } finally {
      fake.server.stop(true);
    }
  });

  test("blocks private embedding endpoints outside local development", async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const response = await request("/api/onboarding/memory", {
        method: "POST",
        body: {
          preset: "custom",
          baseUrl: "http://127.0.0.1:9/v1",
          model: "test-embedding-model",
          apiKey: "example-openai-key",
        },
      });
      expect(await response.json()).toMatchObject({
        ok: false,
        errorClass: "network",
        error: "The endpoint URL is not allowed.",
      });
    } finally {
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
    }
  });

  test("existing preset probes a private configured endpoint outside local development", async () => {
    let hits = 0;
    const fake = startEmbeddingServer(() => {
      hits += 1;
      return embeddingResponse(512);
    });
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    process.env.EMBEDDING_API_BASE_URL = fake.baseUrl;
    process.env.EMBEDDING_MODEL = "test-embedding-model";
    process.env.EMBEDDING_API_KEY = "local-tei";
    try {
      const existing = await request("/api/onboarding/memory", {
        method: "POST",
        body: { preset: "existing" },
      });
      expect(await existing.json()).toMatchObject({ ok: true, dimensions: 512 });
      expect(hits).toBe(1);

      // The same private URL from the request body is still blocked.
      const custom = await request("/api/onboarding/memory", {
        method: "POST",
        body: {
          preset: "custom",
          baseUrl: fake.baseUrl,
          model: "test-embedding-model",
          apiKey: "local-tei",
        },
      });
      expect(await custom.json()).toMatchObject({
        ok: false,
        errorClass: "network",
        error: "The endpoint URL is not allowed.",
      });
      expect(hits).toBe(1);
    } finally {
      fake.server.stop(true);
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
    }
  });

  test("existing preset with no configured endpoint keeps the SSRF check", async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    process.env.EMBEDDING_API_KEY = "local-tei";
    try {
      const response = await request("/api/onboarding/memory", {
        method: "POST",
        body: { preset: "existing", baseUrl: "http://127.0.0.1:9/v1" },
      });
      expect(await response.json()).toMatchObject({
        ok: false,
        errorClass: "network",
        error: "The endpoint URL is not allowed.",
      });
    } finally {
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
    }
  });
});

describe("onboarding memory: the deployment's local setup", () => {
  const NOMIC = "nomic-ai/nomic-embed-text-v1.5";

  /** The bundled install: a local endpoint, its model, a key, and nomic's task prefixes. */
  function setDeploymentEnv(localUrl: string) {
    process.env.EMBEDDING_API_BASE_URL = localUrl;
    process.env.EMBEDDING_MODEL = NOMIC;
    process.env.EMBEDDING_API_KEY = "local-tei";
    process.env.EMBEDDING_QUERY_PREFIX = "search_query: ";
    process.env.EMBEDDING_DOCUMENT_PREFIX = "search_document: ";
  }

  async function storedEmbeddingRows(): Promise<Record<string, string>> {
    const rows = await getSwarmConfigs({ scope: "global" });
    return Object.fromEntries(
      rows.filter((row) => row.key.startsWith("EMBEDDING_")).map((row) => [row.key, row.value]),
    );
  }

  async function embeddingSignals(): Promise<Record<string, unknown>> {
    const body = (await (await request("/api/onboarding")).json()) as {
      signals: { embeddings: Record<string, unknown> };
    };
    return body.signals.embeddings;
  }

  test("a hosted save stores empty prefixes over the local model's prefixes", async () => {
    const hosted = startEmbeddingServer(() => embeddingResponse(512));
    setDeploymentEnv("http://tei:80/v1");
    try {
      const response = await request("/api/onboarding/memory", {
        method: "POST",
        body: {
          preset: "custom",
          baseUrl: hosted.baseUrl,
          model: "test-embedding-model",
          apiKey: "example-hosted-key",
        },
      });
      expect(await response.json()).toMatchObject({ ok: true });
      expect(await storedEmbeddingRows()).toEqual({
        EMBEDDING_API_BASE_URL: hosted.baseUrl,
        EMBEDDING_MODEL: "test-embedding-model",
        EMBEDDING_API_KEY: "example-hosted-key",
        EMBEDDING_QUERY_PREFIX: "",
        EMBEDDING_DOCUMENT_PREFIX: "",
      });

      // The deployment's own model keeps its prefixes: the empty rows go.
      const same = await request("/api/onboarding/memory", {
        method: "POST",
        body: { preset: "custom", baseUrl: hosted.baseUrl, model: NOMIC, apiKey: "example-key" },
      });
      expect(await same.json()).toMatchObject({ ok: true });
      const rows = await storedEmbeddingRows();
      expect(rows.EMBEDDING_QUERY_PREFIX).toBeUndefined();
      expect(rows.EMBEDDING_DOCUMENT_PREFIX).toBeUndefined();
    } finally {
      hosted.server.stop(true);
    }
  });

  test("a stored hosted setup keeps the local default, and restore brings it back", async () => {
    let localHits = 0;
    const local = startEmbeddingServer(() => {
      localHits += 1;
      return embeddingResponse(512);
    });
    setDeploymentEnv(local.baseUrl);
    try {
      // A hosted setup stored earlier, applied as the boot or a reload does.
      await upsertSwarmConfig({
        scope: "global",
        key: "EMBEDDING_API_BASE_URL",
        value: "https://openrouter.ai/api/v1",
      });
      await upsertSwarmConfig({
        scope: "global",
        key: "EMBEDDING_MODEL",
        value: "google/gemini-embedding-2",
      });
      await upsertSwarmConfig({
        scope: "global",
        key: "EMBEDDING_API_KEY",
        value: "example-openrouter-key",
        isSecret: true,
      });
      await upsertSwarmConfig({ scope: "global", key: "EMBEDDING_QUERY_PREFIX", value: "" });
      await upsertSwarmConfig({ scope: "global", key: "EMBEDDING_DOCUMENT_PREFIX", value: "" });
      await loadGlobalConfigsIntoEnv(true);
      resetEmbeddingProvider();

      expect(await embeddingSignals()).toEqual({
        configured: true,
        dimensions: 512,
        model: "google/gemini-embedding-2",
        local: false,
        provider: "openrouter",
        localDefault: { model: NOMIC },
      });

      const response = await request("/api/onboarding/memory", {
        method: "POST",
        body: { preset: "existing", restoreDefault: true },
      });
      expect(await response.json()).toMatchObject({ ok: true, dimensions: 512 });
      // It tested the deployment's endpoint, not the stored one.
      expect(localHits).toBe(1);
      expect(await storedEmbeddingRows()).toEqual({});
      expect(process.env.EMBEDDING_API_BASE_URL).toBe(local.baseUrl);
      expect(process.env.EMBEDDING_QUERY_PREFIX).toBe("search_query: ");
      expect(await embeddingSignals()).toMatchObject({
        model: NOMIC,
        local: true,
        provider: "local",
        localDefault: { model: NOMIC },
      });
      expect((await getState()).steps.memory).toMatchObject({ status: "done", method: "existing" });
    } finally {
      local.server.stop(true);
      __resetInjectedEnvTracking();
    }
  });

  test("a stored private endpoint keeps the SSRF check", async () => {
    let hits = 0;
    const stored = startEmbeddingServer(() => {
      hits += 1;
      return embeddingResponse(512);
    });
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    setDeploymentEnv("https://embeddings.example.com/v1");
    try {
      // A config writer stores a loopback URL over the deployment's endpoint.
      await upsertSwarmConfig({
        scope: "global",
        key: "EMBEDDING_API_BASE_URL",
        value: stored.baseUrl,
      });
      await loadGlobalConfigsIntoEnv(true);
      expect(process.env.EMBEDDING_API_BASE_URL).toBe(stored.baseUrl);
      const response = await request("/api/onboarding/memory", {
        method: "POST",
        body: { preset: "existing" },
      });
      expect(await response.json()).toMatchObject({
        ok: false,
        errorClass: "network",
        error: "The endpoint URL is not allowed.",
      });
      expect(hits).toBe(0);
    } finally {
      stored.server.stop(true);
      __resetInjectedEnvTracking();
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
    }
  });

  test("a failed restore test keeps the stored setup", async () => {
    const local = startEmbeddingServer(() => new Response("model loading", { status: 503 }));
    setDeploymentEnv(local.baseUrl);
    try {
      await upsertSwarmConfig({ scope: "global", key: "EMBEDDING_MODEL", value: "stored-model" });
      await loadGlobalConfigsIntoEnv(true);
      const response = await request("/api/onboarding/memory", {
        method: "POST",
        body: { preset: "existing", restoreDefault: true },
      });
      expect(await response.json()).toMatchObject({ ok: false });
      expect(await storedEmbeddingRows()).toEqual({ EMBEDDING_MODEL: "stored-model" });
      expect(process.env.EMBEDDING_MODEL).toBe("stored-model");
    } finally {
      local.server.stop(true);
      __resetInjectedEnvTracking();
    }
  });
});
