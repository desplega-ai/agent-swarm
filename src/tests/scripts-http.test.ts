import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { createApp } from "../apps/store";
import { closeDb, createAgent, getDbClient, initDb, upsertSwarmConfig } from "../be/db";
import { getScript, listScripts } from "../be/scripts/db";
import { setScriptEmbeddingProviderForTests } from "../be/scripts/embeddings";
import { configSecretName, registerStoredSecret } from "../be/secret-registry";
import { mintScriptRunToken } from "../be/users";
import { handleCore } from "../http/core";
import { handleScripts } from "../http/scripts";
import { getPathSegments, parseQueryParams } from "../http/utils";
import {
  clearVolatileSecretsForTesting,
  refreshSecretScrubberCache,
} from "../utils/secret-scrubber";
import { SKIP_SANDBOX_SPAWN_TESTS } from "./sandbox-spawn-test-helpers";
import { randomToken } from "./synthetic-secret-helpers";
import { CHILD_PROCESS_TEST_BUDGET_MS } from "./test-proc";

const skip = test.skipIf(SKIP_SANDBOX_SPAWN_TESTS);

const TEST_DB_PATH = "./test-scripts-http.sqlite";
const API_KEY = "example-test-scripts-http-key-1234567890";

function fakeEmbedding(text: string): Float32Array {
  const lower = text.toLowerCase();
  return new Float32Array([
    lower.includes("lookup") ? 1 : 0,
    lower.includes("multiply") ? 1 : 0,
    lower.includes("linear") ? 1 : 0,
    lower.includes("github") ? 1 : 0,
  ]);
}

const fakeEmbeddingProvider = {
  name: "test/fake-script-embedding",
  dimensions: 4,
  async embed(text: string) {
    return fakeEmbedding(text);
  },
  async embedBatch(texts: string[]) {
    return Promise.all(texts.map(fakeEmbedding));
  },
};

async function removeDbFiles(path: string): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(path + suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

function validSource(multiplier: number) {
  return `export default async (args: { value: number }): Promise<{ result: number }> => ({ result: args.value * ${multiplier} });`;
}

let workerId: string;
let leadId: string;
let savedEnv: NodeJS.ProcessEnv;

beforeAll(async () => {
  savedEnv = { ...process.env };
  await removeDbFiles(TEST_DB_PATH);
  initDb(TEST_DB_PATH);
  process.env.AGENT_SWARM_API_KEY = API_KEY;
  delete process.env.API_KEY;
  refreshSecretScrubberCache();
  setScriptEmbeddingProviderForTests(fakeEmbeddingProvider);

  const worker = await createAgent({ name: "scripts-worker", isLead: false, status: "idle" });
  const lead = await createAgent({ name: "scripts-lead", isLead: true, status: "idle" });
  workerId = worker.id;
  leadId = lead.id;
});

afterAll(async () => {
  closeDb();
  setScriptEmbeddingProviderForTests(null);
  await removeDbFiles(TEST_DB_PATH);
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  refreshSecretScrubberCache();
});

beforeEach(async () => {
  const db = getDbClient();
  await db.run("DELETE FROM scripts");
  await db.run("DELETE FROM apps");
  await db.run("DELETE FROM events WHERE event = 'script.global_upsert'");
});

type TestResponse = {
  status: number;
  text: string;
  json: () => Promise<unknown>;
};

async function dispatch(
  path: string,
  init: RequestInit & { agentId?: string } = {},
): Promise<TestResponse> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${API_KEY}`,
    "Content-Type": "application/json",
    ...((init.headers as Record<string, string>) ?? {}),
  };
  if (init.agentId !== undefined) headers["X-Agent-ID"] = init.agentId;
  const req = Readable.from(init.body ? [Buffer.from(String(init.body))] : []) as IncomingMessage;
  req.method = init.method ?? "GET";
  req.url = path;
  req.headers = Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
  );

  let status = 200;
  let text = "";
  const res = {
    headersSent: false,
    writableEnded: false,
    setHeader() {},
    writeHead(code: number) {
      status = code;
      this.headersSent = true;
      return this;
    },
    end(chunk?: unknown) {
      if (chunk !== undefined) text += String(chunk);
      this.writableEnded = true;
      return this;
    },
  } as unknown as ServerResponse;

  const agentId = req.headers["x-agent-id"] as string | undefined;
  if (!(await handleCore(req, res, agentId, API_KEY))) {
    const pathSegments = getPathSegments(req.url || "");
    const queryParams = parseQueryParams(req.url || "");
    if (!(await handleScripts(req, res, pathSegments, queryParams, agentId))) {
      res.writeHead(404);
      res.end("Not Found");
    }
  }

  return {
    status,
    text,
    json: async () => JSON.parse(text),
  };
}

async function upsert(body: Record<string, unknown>, agentId = workerId): Promise<TestResponse> {
  return dispatch("/api/scripts/upsert", {
    method: "POST",
    agentId,
    body: JSON.stringify(body),
  });
}

describe("/api/scripts HTTP", () => {
  test("type definitions include per-app types in both blobs only after an app exists", async () => {
    const before = (await dispatch("/api/scripts/type-defs").then((response) =>
      response.json(),
    )) as {
      sdkTypes: string;
      stdlibTypes: string;
    };
    expect(before.sdkTypes).not.toContain("namespace App_PmInbox");
    expect(before.stdlibTypes).not.toContain("namespace App_PmInbox");

    await createApp({
      name: "PM Inbox",
      definition: {
        models: { issue: { columns: { title: { kind: "string" } } } },
        pages: { main: { root: "root", elements: { root: { type: "Container", props: {} } } } },
        defaultPage: "main",
      } as never,
    });

    const after = (await dispatch("/api/scripts/type-defs").then((response) =>
      response.json(),
    )) as {
      sdkTypes: string;
      stdlibTypes: string;
    };
    expect(after.sdkTypes).toContain("namespace App_PmInbox");
    expect(after.stdlibTypes).toContain("namespace App_PmInbox");
  });

  test("requires X-Agent-ID", async () => {
    const res = await dispatch("/api/scripts/upsert", {
      method: "POST",
      body: JSON.stringify({ name: "missing-agent", source: validSource(2) }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("X-Agent-ID");
  });

  test("upsert round-trips body and bumps version on source change", async () => {
    const first = await upsert({
      name: "double",
      source: validSource(2),
      description: "Double values",
      intent: "Arithmetic reuse",
    });
    expect(first.status).toBe(200);
    const saved = await getScript({ name: "double", scope: "agent", scopeId: workerId });
    const id = saved?.id;
    expect(id).toBeString();
    expect(await first.json()).toEqual({ id, name: "double", version: 1, contentDeduped: false });

    const second = await upsert({
      name: "double",
      source: validSource(3),
      description: "Triple values",
      intent: "Arithmetic reuse",
    });
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ id, name: "double", version: 2, contentDeduped: false });
  });

  test("upsert typecheck failures return diagnostics and do not write rows", async () => {
    const res = await upsert({
      name: "bad-types",
      source: `const x: number = "nope"; export default async () => x;`,
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("typecheck_failed");
    expect(body.diagnostics.length).toBeGreaterThan(0);
    expect(await getScript({ name: "bad-types", scope: "agent", scopeId: workerId })).toBeNull();
  });

  test("upsert accepts runtime-shaped TypeScript: Promise<T>, Array<T>, Error, fetch, JSON, Date", async () => {
    // Litmus from #gtm `daily-growth-snapshot` thread — these patterns all
    // failed against the old typecheck and forced authors into `any`-everywhere
    // contortions. They MUST all pass now without any escape hatches.
    const source = `
      export default async function main(args: { url: string }): Promise<{ count: number; titles: string[]; when: string }> {
        if (typeof args.url !== "string") throw new Error("url required");
        const res = await fetch(args.url);
        const body = await res.json() as { items: Array<{ title: string }> };
        const titles: string[] = body.items.map((item) => item.title);
        const payload = { count: titles.length, titles, when: new Date().toISOString() };
        const _serialized: string = JSON.stringify(payload);
        const _all: number[] = await Promise.all([Promise.resolve(1), Promise.resolve(2)]);
        return payload;
      }
    `;
    const res = await upsert({ name: "runtime-shaped-clean", source });
    expect(res.status).toBe(200);
    expect((await res.json()).version).toBe(1);
  });

  // Intentional characterization change (DES-445 slice 1, plan Phase 5): the
  // routes' OpenAPI has always documented a 403 for non-lead global
  // write/delete; the gate is now actually enforced via can().
  test("non-lead agents cannot upsert global scripts (403)", async () => {
    const denied = await upsert(
      { name: "global-worker-denied", scope: "global", source: validSource(2) },
      workerId,
    );
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: "Global write requires lead agent" });
    expect(
      await getScript({ name: "global-worker-denied", scope: "global", scopeId: null }),
    ).toBeNull();

    const event = await getDbClient().get<{ data: string }>(
      "SELECT data FROM events WHERE event = 'script.global_upsert' LIMIT 1",
    );
    expect(event).toBeFalsy();
  });

  test("non-lead agents cannot delete global scripts (403)", async () => {
    const created = await upsert(
      { name: "global-lead-owned", scope: "global", source: validSource(2) },
      leadId,
    );
    expect(created.status).toBe(200);

    const del = await dispatch("/api/scripts/global-lead-owned?scope=global", {
      method: "DELETE",
      agentId: workerId,
    });
    expect(del.status).toBe(403);
    expect(await del.json()).toEqual({ error: "Global delete requires lead agent" });
    expect(
      await getScript({ name: "global-lead-owned", scope: "global", scopeId: null }),
    ).toBeTruthy();
  });

  test("lead agents can upsert and delete global scripts", async () => {
    const allowed = await upsert(
      { name: "global-lead-ok", scope: "global", source: validSource(2) },
      leadId,
    );
    expect(allowed.status).toBe(200);
    expect(
      await getScript({ name: "global-lead-ok", scope: "global", scopeId: null }),
    ).toBeTruthy();

    const event = await getDbClient().get<{ data: string }>(
      "SELECT data FROM events WHERE event = 'script.global_upsert' LIMIT 1",
    );
    expect(event).toBeTruthy();
    expect(JSON.parse(event!.data)).toMatchObject({
      isNew: true,
      changedByAgentId: leadId,
    });

    const del = await dispatch("/api/scripts/global-lead-ok?scope=global", {
      method: "DELETE",
      agentId: leadId,
    });
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ deleted: true });
    expect(await getScript({ name: "global-lead-ok", scope: "global", scopeId: null })).toBeNull();
  });

  skip("run named scripts and inline scripts, auto-saving only successful inline source", async () => {
    await upsert({ name: "named-runner", source: validSource(4) });
    const named = await dispatch("/api/scripts/run", {
      method: "POST",
      agentId: workerId,
      body: JSON.stringify({ name: "named-runner", args: { value: 3 }, intent: "run named" }),
    });
    expect(named.status).toBe(200);
    expect((await named.json()).result).toEqual({ result: 12 });

    const inline = await dispatch("/api/scripts/run", {
      method: "POST",
      agentId: workerId,
      body: JSON.stringify({
        source: `const x: number = "not typechecked"; export default async () => ({ ok: x });`,
        intent: "inline type error still runs",
      }),
    });
    expect(inline.status).toBe(200);
    const inlineBody = await inline.json();
    expect(inlineBody.result).toEqual({ ok: "not typechecked" });
    expect(inlineBody.autoSaved.slug).toContain("scratch-inline-type-error-still-runs");
    await getDbClient().run("UPDATE scripts SET updatedAt = ? WHERE name = ? AND scopeId = ?", [
      "2026-07-01T00:00:00.000Z",
      inlineBody.autoSaved.slug,
      workerId,
    ]);
    const reusedScratch = await dispatch("/api/scripts/run", {
      method: "POST",
      agentId: workerId,
      body: JSON.stringify({ name: inlineBody.autoSaved.slug }),
    });
    expect(reusedScratch.status).toBe(200);
    expect(
      (
        await getScript({
          name: inlineBody.autoSaved.slug,
          scope: "agent",
          scopeId: workerId,
        })
      )?.updatedAt,
    ).not.toBe("2026-07-01T00:00:00.000Z");

    const beforeFailed = (
      await listScripts({
        scope: "agent",
        scopeId: workerId,
        includeScratch: true,
      })
    ).length;
    const failed = await dispatch("/api/scripts/run", {
      method: "POST",
      agentId: workerId,
      body: JSON.stringify({
        source: `export default async () => { throw new Error("boom"); };`,
        intent: "failing inline",
      }),
    });
    expect(failed.status).toBe(200);
    expect((await failed.json()).autoSaved).toBeUndefined();
    expect(
      (await listScripts({ scope: "agent", scopeId: workerId, includeScratch: true })).length,
    ).toBe(beforeFailed);
  });

  skip("a run mints a per-run token for its agent and revokes it when the run ends", async () => {
    const tokens = () =>
      getDbClient().query<{ revokedAt: string | null }>(
        "SELECT revokedAt FROM session_tokens WHERE agentId = ? AND scriptRun = 1",
        [workerId],
      );
    const before = (await tokens()).length;
    const res = await dispatch("/api/scripts/run", {
      method: "POST",
      agentId: workerId,
      body: JSON.stringify({ source: validSource(2), args: { value: 2 }, intent: "token" }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).result).toEqual({ result: 4 });
    const minted = (await tokens()).slice(before);
    expect(minted).toHaveLength(1);
    expect(minted[0]?.revokedAt).not.toBeNull();
  });

  test("search, types, and delete routes work", async () => {
    await upsert({
      name: "lookup-helper",
      source: validSource(2),
      description: "Find lookup rows",
    });

    const search = await dispatch("/api/scripts/search", {
      method: "POST",
      agentId: workerId,
      body: JSON.stringify({ query: "lookup", limit: 5 }),
    });
    expect(search.status).toBe(200);
    expect((await search.json()).results[0].name).toBe("lookup-helper");

    const types = await dispatch("/api/scripts/lookup-helper/types", { agentId: workerId });
    expect(types.status).toBe(200);
    const typesBody = await types.json();
    expect(typesBody.sdkTypes).toContain("SwarmSdk");
    expect(typesBody.stdlibTypes).toContain('module "stdlib"');
    expect(typesBody.signature.argsType).toContain("value");

    const del = await dispatch("/api/scripts/lookup-helper", {
      method: "DELETE",
      agentId: workerId,
    });
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ deleted: true });
    expect(
      await getScript({ name: "lookup-helper", scope: "agent", scopeId: workerId }),
    ).toBeNull();
  });

  for (const [moduleName, limit] of [
    ["zod", "z.number().default(10)"],
    ["zod/mini", "z._default(z.number(), 10)"],
  ]) {
    test(`upsert typechecks ${moduleName} and exposes its argsSchema`, async () => {
      const source = `
      import * as z from "${moduleName}";
      export const argsSchema = z.object({
        repo: z.string(),
        limit: ${limit},
      });
      export default async (args: z.infer<typeof argsSchema>) => ({ repo: args.repo });
    `;
      const saved = await upsert({ name: "schema-script", source });
      expect(saved.status).toBe(200);

      const types = await dispatch("/api/scripts/schema-script/types", { agentId: workerId });
      expect(types.status).toBe(200);
      const body = (await types.json()) as { argsJsonSchema: unknown };
      expect(body.argsJsonSchema).not.toBeNull();
      expect(typeof body.argsJsonSchema).toBe("object");
      // JSON Schema should describe the repo and limit properties
      const schema = body.argsJsonSchema as { properties?: Record<string, unknown> };
      expect(schema.properties).toMatchObject({
        repo: { type: "string" },
        limit: { type: "number", default: 10 },
      });
    });
  }

  skip(
    "a nested run takes its step and parent run from the token only",
    async () => {
      const forged = {
        "X-Source-Step-Id": "forged-step",
        "X-Source-Script-Run-Id": "forged-run",
      };
      const body = (marker: string) =>
        JSON.stringify({
          source: `export default async () => "${marker}";`,
          intent: "provenance",
          sourceStepId: "forged-step",
          parentScriptRunId: "forged-run",
          sourceScriptRunId: "forged-run",
        });
      const row = async (marker: string) =>
        await getDbClient().get<{ sourceStepId: string | null; parentScriptRunId: string | null }>(
          `SELECT r.sourceStepId, r.parentScriptRunId FROM script_runs r
           LEFT JOIN script_run_sources s ON s.hash = r.sourceHash
           WHERE COALESCE(s.source, r.source) LIKE ?`,
          [`%${marker}%`],
        );

      // The caller's per-run token carries the step and its run id.
      const token = await mintScriptRunToken(workerId, 60_000, {
        sourceStepId: "step-from-token",
        sourceScriptRunId: "run-from-token",
      });
      const nested = await dispatch("/api/scripts/run", {
        method: "POST",
        agentId: workerId,
        headers: { Authorization: `Bearer ${token.plaintext}`, ...forged },
        body: body("nested-provenance"),
      });
      expect(nested.status).toBe(200);
      expect(await row("nested-provenance")).toEqual({
        sourceStepId: "step-from-token",
        parentScriptRunId: "run-from-token",
      });

      // The operator key with an agent header and the same forged fields stamps nothing.
      const { parentScriptRunId: _parent, ...forgedFields } = JSON.parse(body("plain-provenance"));
      const plain = await dispatch("/api/scripts/run", {
        method: "POST",
        agentId: workerId,
        headers: forged,
        body: JSON.stringify(forgedFields),
      });
      expect(plain.status).toBe(200);
      expect(await row("plain-provenance")).toEqual({
        sourceStepId: null,
        parentScriptRunId: null,
      });

      // A body-named parent that is no running run of the agent is refused before it runs.
      const forgedParent = await dispatch("/api/scripts/run", {
        method: "POST",
        agentId: workerId,
        headers: forged,
        body: body("forged-parent-provenance"),
      });
      expect(forgedParent.status).toBe(404);
      expect(await row("forged-parent-provenance")).toBeNull();
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );
});

describe("script source with an embedded secret is refused at write", () => {
  const sourceWith = (literal: string) =>
    `export default async () => ({ auth: ${JSON.stringify(literal)} });`;

  async function storedSourceRows(): Promise<number> {
    const row = await getDbClient().get<{ n: number }>(
      `SELECT (SELECT COUNT(*) FROM scripts) + (SELECT COUNT(*) FROM script_versions)
            + (SELECT COUNT(*) FROM script_runs) AS n`,
    );
    return row?.n ?? 0;
  }

  type Refusal = { error: string; message: string; findings: { kind: string; id: string }[] };

  async function expectRefused(
    response: TestResponse,
    secretValue: string,
    finding: { kind: string; id: string },
  ): Promise<void> {
    expect(response.status).toBe(400);
    expect(response.text).not.toContain(secretValue);
    const body = (await response.json()) as Refusal;
    expect(body.error).toBe("source_contains_secret");
    expect(body.findings).toContainEqual(finding);
    expect(body.message).toContain(finding.id);
    expect(body.message).toContain("ctx.swarm.config.get");
    expect(body.message).toContain("credential binding");
  }

  afterAll(() => clearVolatileSecretsForTesting());

  test("script-upsert refuses a registered secret in every encoded form, and persists nothing", async () => {
    const value = `upsert-${randomToken(32)}`;
    const name = configSecretName("UPSTREAM_TOKEN");
    registerStoredSecret(value, name);
    const before = await storedSourceRows();
    for (const form of [
      value,
      Buffer.from(value).toString("base64"),
      Buffer.from(value).toString("base64url"),
    ]) {
      const response = await upsert({ name: "leaky-upsert", source: sourceWith(form) });
      await expectRefused(response, value, { kind: "registered-secret", id: name });
      expect(response.text).not.toContain(form);
    }
    expect(await storedSourceRows()).toBe(before);
  });

  test("script-upsert refuses a gitleaks token shape and names the rule", async () => {
    const token = `ghp_${randomToken(36)}`;
    const before = await storedSourceRows();
    const response = await upsert({ name: "leaky-gitleaks", source: sourceWith(token) });
    await expectRefused(response, token, { kind: "gitleaks-rule", id: "github-pat" });
    expect(await storedSourceRows()).toBe(before);
  });

  test("inline script-run refuses before running, saving a scratch script or recording the run", async () => {
    const value = `inline-${randomToken(32)}`;
    const name = configSecretName("INLINE_TOKEN");
    registerStoredSecret(value, name);
    const before = await storedSourceRows();
    const response = await dispatch("/api/scripts/run", {
      method: "POST",
      agentId: workerId,
      body: JSON.stringify({ source: sourceWith(value), intent: "leaky inline" }),
    });
    await expectRefused(response, value, { kind: "registered-secret", id: name });
    expect(await storedSourceRows()).toBe(before);
  });
});

// Regression: ctx.swarm.config.get used to return undefined for every key,
// because no run entry point filled the payload's user config. These go
// through the real POST /api/scripts/run route, not an injected payload.
describe("ctx.swarm.config.get through POST /api/scripts/run", () => {
  const secretValue = `cfg-secret-${randomToken(32)}`;
  // Under the global scrubber's 12-char floor, so only the run's own
  // output boundary can redact it.
  const shortSecretValue = randomToken(10);
  const readerSource = `
    import type { ScriptContext } from "swarm-sdk";
    export default async (_args: unknown, ctx: ScriptContext) => {
      const read = (key: string) => {
        const value = ctx.swarm.config.get(key);
        return value === undefined ? null : ctx.stdlib.Redacted.value(value);
      };
      const secret = ctx.swarm.config.get("SCRIPT_CFG_SECRET");
      console.log("secret:", secret === undefined ? "missing" : ctx.stdlib.Redacted.value(secret));
      return {
        plain: read("SCRIPT_CFG_PLAIN"),
        override: read("SCRIPT_CFG_OVERRIDE"),
        // Compare by shape: the literal value in source would be refused at write.
        secretMatches:
          secret !== undefined &&
          ctx.stdlib.Redacted.value(secret).startsWith("cfg-secret-") &&
          ctx.stdlib.Redacted.value(secret).length === ${secretValue.length},
        secretIsSecret: secret !== undefined && ctx.stdlib.Redacted.isSecret(secret),
        secretStringified: String(secret),
        missingIsUndefined: ctx.swarm.config.get("SCRIPT_CFG_NOT_SET") === undefined,
        fallback: read("SCRIPT_CFG_NOT_SET") ?? "fallback",
        apiOnly: read("SLACK_SIGNING_SECRET"),
        transcriptionKey: read("TRANSCRIPTION_API_KEY"),
        proto: read("__proto__"),
      };
    };`;

  type Reader = {
    plain: string | null;
    override: string | null;
    secretMatches: boolean;
    secretIsSecret: boolean;
    secretStringified: string;
    missingIsUndefined: boolean;
    fallback: string;
    apiOnly: string | null;
    transcriptionKey: string | null;
    proto: string | null;
  };

  beforeAll(async () => {
    await upsertSwarmConfig({ scope: "global", key: "SCRIPT_CFG_PLAIN", value: "plain-global" });
    await upsertSwarmConfig({ scope: "global", key: "SCRIPT_CFG_OVERRIDE", value: "from-global" });
    await upsertSwarmConfig({
      scope: "agent",
      scopeId: workerId,
      key: "SCRIPT_CFG_OVERRIDE",
      value: "from-worker",
    });
    await upsertSwarmConfig({
      scope: "global",
      key: "SCRIPT_CFG_SECRET",
      value: secretValue,
      isSecret: true,
    });
    await upsertSwarmConfig({
      scope: "global",
      key: "SCRIPT_CFG_SHORT_SECRET",
      value: shortSecretValue,
      isSecret: true,
    });
    await upsertSwarmConfig({ scope: "global", key: "__proto__", value: "proto-global" });
    await upsertSwarmConfig({
      scope: "global",
      key: "SLACK_SIGNING_SECRET",
      value: `signing-${randomToken(24)}`,
      isSecret: true,
    });
    await upsertSwarmConfig({
      scope: "global",
      key: "TRANSCRIPTION_API_KEY",
      value: `stt-${randomToken(24)}`,
      isSecret: true,
    });
  });

  afterAll(async () => {
    await getDbClient().run(
      "DELETE FROM swarm_config WHERE key LIKE 'SCRIPT_CFG_%' OR key IN ('SLACK_SIGNING_SECRET', 'TRANSCRIPTION_API_KEY', '__proto__')",
    );
    clearVolatileSecretsForTesting();
  });

  async function run(body: Record<string, unknown>, agentId: string) {
    const response = await dispatch("/api/scripts/run", {
      method: "POST",
      agentId,
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(200);
    return (await response.json()) as { result: Reader; stdout: string; error?: string };
  }

  skip(
    "inline run reads existing keys, agent scope over global, and undefined for a missing key",
    async () => {
      const out = await run({ source: readerSource, intent: "config get regression" }, workerId);
      expect(out.error).toBeUndefined();
      expect(out.result).toEqual({
        plain: "plain-global",
        override: "from-worker",
        secretMatches: true,
        secretIsSecret: true,
        secretStringified: "<redacted>",
        missingIsUndefined: true,
        fallback: "fallback",
        apiOnly: null,
        transcriptionKey: null,
        proto: "proto-global",
      });
      // The unwrapped secret is scrubbed from everything the run returns.
      expect(out.stdout).toContain("secret:");
      expect(JSON.stringify(out)).not.toContain(secretValue);
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  skip(
    "named run resolves config for the invoking agent",
    async () => {
      expect((await upsert({ name: "config-reader", source: readerSource }, leadId)).status).toBe(
        200,
      );
      const out = await run({ name: "config-reader" }, leadId);
      expect(out.error).toBeUndefined();
      // The worker's agent-scope override does not leak to another agent.
      expect(out.result.override).toBe("from-global");
      expect(out.result.plain).toBe("plain-global");
      expect(out.result.secretMatches).toBe(true);
      expect(out.result.missingIsUndefined).toBe(true);
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  skip(
    "a short secret the run read stays out of stdout, result and the stored run row",
    async () => {
      // No `secret:` label in the log line: that prefix triggers structural
      // masking and would hide a missing value-level redaction.
      const source = `
      import type { ScriptContext } from "swarm-sdk";
      export default async (_args: unknown, ctx: ScriptContext) => {
        const raw = ctx.stdlib.Redacted.value(ctx.swarm.config.get("SCRIPT_CFG_SHORT_SECRET")!);
        console.log("read:", raw);
        return { leaked: raw, length: raw.length, [raw]: "as-key" };
      };`;
      const response = await dispatch("/api/scripts/run", {
        method: "POST",
        agentId: workerId,
        body: JSON.stringify({ source, intent: "short config secret redaction" }),
      });
      expect(response.status).toBe(200);
      const out = (await response.json()) as {
        result: Record<string, unknown>;
        stdout: string;
        error?: string;
      };
      expect(out.error).toBeUndefined();
      // The script really read the value: only its rendering is redacted.
      expect(out.result.length).toBe(shortSecretValue.length);
      expect(out.stdout).toContain("read: [REDACTED:config:SCRIPT_CFG_SHORT_SECRET]");
      expect(out.stdout).not.toContain(shortSecretValue);
      expect(out.result.leaked).toBe("[REDACTED:config:SCRIPT_CFG_SHORT_SECRET]");
      expect(JSON.stringify(out.result)).not.toContain(shortSecretValue);

      const row = await getDbClient().get<{ output: string | null }>(
        `SELECT r.output FROM script_runs r
         LEFT JOIN script_run_sources s ON s.hash = r.sourceHash
         WHERE r.agentId = ? AND COALESCE(s.source, r.source) = ?`,
        [workerId, source],
      );
      expect(row?.output).toBeTruthy();
      expect(row?.output).toContain("[REDACTED:config:SCRIPT_CFG_SHORT_SECRET]");
      expect(row?.output).not.toContain(shortSecretValue);
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test("an import rejection quoting a short secret stays out of stderr and the stored run row", async () => {
    // The import check returns before any process spawns, so its diagnostic
    // needs the run-local scrub too.
    const source = `import nope from "${shortSecretValue}"; export default async () => nope;`;
    const response = await dispatch("/api/scripts/run", {
      method: "POST",
      agentId: workerId,
      body: JSON.stringify({ source, intent: "short config secret in import diagnostic" }),
    });
    expect(response.status).toBe(200);
    const out = (await response.json()) as { stderr: string; error?: string };
    expect(out.error).toBe("import_violation");
    expect(out.stderr).toContain("[REDACTED:config:SCRIPT_CFG_SHORT_SECRET]");
    expect(out.stderr).not.toContain(shortSecretValue);

    const row = await getDbClient().get<{ error: string | null }>(
      `SELECT r.error FROM script_runs r
       LEFT JOIN script_run_sources s ON s.hash = r.sourceHash
       WHERE r.agentId = ? AND COALESCE(s.source, r.source) = ?`,
      [workerId, source],
    );
    expect(row?.error).toBeTruthy();
    expect(row?.error).not.toContain(shortSecretValue);
  });
});
