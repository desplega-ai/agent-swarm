import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exchangeWorkerToken } from "../commands/entrypoint-worker-token";
import { CHILD_PROCESS_TEST_BUDGET_MS, runChild } from "./test-proc";

/**
 * The WORKER_TOKEN_EXCHANGE boot step of docker-entrypoint.sh. Injected fetch
 * and clock cover the retry and stop rules. The deployed Bash block then runs
 * with the real helper against a stub API: key handoff, environment cleanup
 * and the restart of the script are the real ones.
 */

// Invented values. The trailing "=" checks that a base64 key is compared whole.
const SHARED = "shared-key-for-tests==";
const TOKEN = "aseph_testtoken000000000000000";
const HAND_MADE = "aseph_handmade0000000000000000";
const AGENT_ID = "0b5f6a52-58a5-4f0e-9d8c-2f3b7c1d9e10";

type Call = { method: string; path: string; body: unknown; headers: Record<string, string> };
type Reply = { status: number; body?: unknown } | Error;

function json(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status });
}

/** Run the helper against scripted replies; the last one repeats. */
async function exchange(
  replies: Record<string, Reply[]>,
  env: Record<string, string | undefined> = { AGENT_ID },
  operatorKey = SHARED,
) {
  const calls: Call[] = [];
  const logs: string[] = [];
  let clock = 0;
  const token = await exchangeWorkerToken(
    { operatorKey, mcpUrl: "http://api.test/" },
    {
      env,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      log: (message) => logs.push(message),
      fetch: async (url, init) => {
        const path = new URL(url).pathname.replace(`/api/agents/${AGENT_ID}`, "");
        const method = init.method ?? "GET";
        calls.push({
          method,
          path,
          body: init.body ? JSON.parse(String(init.body)) : undefined,
          headers: init.headers as Record<string, string>,
        });
        const queue = replies[`${method} ${path}`] ?? [{ status: 404 }];
        const reply = queue.length > 1 ? queue.shift()! : queue[0]!;
        if (reply instanceof Error) throw reply;
        return json(reply.status, reply.body);
      },
    },
  );
  const log = logs.join("\n");
  expect(log).not.toContain(SHARED);
  expect(log).not.toContain(TOKEN);
  return { token, calls, log, elapsed: clock };
}

const minted = { status: 200, body: { plaintext: TOKEN } };

describe("exchangeWorkerToken", () => {
  test("creates the token as the operator, with the role of the container", async () => {
    for (const role of ["lead", "worker"]) {
      const { token, calls } = await exchange(
        { "POST /token": [minted] },
        { AGENT_ID, AGENT_ROLE: role },
      );
      expect(token).toBe(TOKEN);
      const create = calls.at(-1)!;
      expect(create.body).toEqual({ name: `${role}-0b5f6a52`, isLead: role === "lead" });
      expect(create.headers.Authorization).toBe(`Bearer ${SHARED}`);
      expect(Object.keys(create.headers).map((h) => h.toLowerCase())).not.toContain("x-agent-id");
    }
  });

  test("rotates an active token, and creates one when it expired in between", async () => {
    const active = await exchange({
      "GET ": [{ status: 200, body: { isLead: false, status: "offline" } }],
      "POST /token": [{ status: 409 }],
      "POST /token/rotate": [minted],
    });
    expect(active.token).toBe(TOKEN);

    const expired = await exchange({
      "POST /token": [{ status: 409 }, minted],
      "POST /token/rotate": [{ status: 404 }],
    });
    expect(expired.token).toBe(TOKEN);
  });

  test("retries transient errors, then stops after five minutes", async () => {
    const recovered = await exchange({
      "POST /token": [
        new Error("connection refused"),
        { status: 503 },
        { status: 400, body: { error: "database is locked" } },
        minted,
      ],
    });
    expect(recovered.token).toBe(TOKEN);

    const dead = await exchange({ "POST /token": [{ status: 503 }] });
    expect(dead.token).toBeNull();
    expect(dead.elapsed).toBeLessThanOrEqual(5 * 60_000);
    expect(dead.log).toContain("Gave up");
  });

  test.each([
    [401, "does not accept this API_KEY"],
    [403, "may not manage worker tokens"],
    [410, "Restore it"],
    [400, "Upgrade the API"],
    [404, "Upgrade the API"],
    [302, "redirect"],
  ])("HTTP %d stops at once and says what to do", async (status, hint) => {
    const { token, calls, log } = await exchange({ "POST /token": [{ status }] });
    expect(token).toBeNull();
    expect(calls).toHaveLength(2);
    expect(log).toContain("FATAL: WORKER_TOKEN_EXCHANGE is on");
    expect(log).toContain(hint);
  });

  test("stops without AGENT_ID, without a shared key, and for a worker that names a lead", async () => {
    const noId = await exchange({ "POST /token": [minted] }, {});
    expect(noId.token).toBeNull();
    expect(noId.calls).toHaveLength(0);
    expect(noId.log).toContain("AGENT_ID is not set");

    expect((await exchange({ "POST /token": [minted] }, { AGENT_ID }, "")).token).toBeNull();

    const lead = await exchange({
      "GET ": [{ status: 200, body: { isLead: true, status: "offline" } }],
      "POST /token": [minted],
    });
    expect(lead.token).toBeNull();
    expect(lead.calls).toHaveLength(1);
    expect(lead.log).toContain("Set AGENT_ROLE=lead");
  });
});

describe("docker-entrypoint.sh exchange_worker_token block", () => {
  const source = readFileSync(`${import.meta.dir}/../../docker-entrypoint.sh`, "utf8");
  const begin = source.indexOf("# BEGIN exchange_worker_token");
  const end = source.indexOf("# END exchange_worker_token");
  const helper = `${import.meta.dir}/../commands/entrypoint-worker-token.ts`;
  let dir: string;
  let script: string;
  let api: ReturnType<typeof Bun.serve>;
  let requests: string[] = [];
  let createStatus = 200;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "entrypoint-worker-token-"));
    script = join(dir, "entrypoint.sh");
    const block = source
      .slice(begin, end)
      .replace("/usr/local/bin/bun", process.execPath)
      .replace("/usr/local/lib/agent-swarm/entrypoint-worker-token.ts", helper)
      .replaceAll("/workspace/.mcp.json", join(dir, ".mcp.json"));
    await writeFile(
      script,
      `#!/bin/bash\nset -e\nWORKER_PATH="$PATH"\nMCP_URL="$MCP_BASE_URL"\necho "start pid=$$ args=$*"\n${block}\necho BOOTED\nenv\n`,
    );
    await chmod(script, 0o755);
    api = Bun.serve({
      port: 0,
      fetch: (req) => {
        requests.push(`${req.method} ${new URL(req.url).pathname}`);
        if (req.method === "GET") return json(404);
        return json(createStatus, { plaintext: TOKEN });
      },
    });
  });

  beforeEach(async () => {
    requests = [];
    createStatus = 200;
    await writeFile(join(dir, ".mcp.json"), `{"old":"${SHARED}"}`);
  });

  afterAll(async () => {
    await api.stop(true);
    await rm(dir, { recursive: true, force: true });
  });

  async function boot(env: Record<string, string>) {
    const result = await runChild([script, "worker"], {
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        MCP_BASE_URL: `http://127.0.0.1:${api.port}`,
        AGENT_ID,
        ...env,
      },
      timeoutMs: CHILD_PROCESS_TEST_BUDGET_MS,
    });
    return { ...result, starts: result.stdout.match(/^start .*$/gm) ?? [] };
  }

  test("sits between the readiness gate and the first use of the key", () => {
    expect(begin).toBeGreaterThan(source.indexOf('\nwait_for_api_ready "$MCP_URL"\n'));
    expect(end).toBeLessThan(source.indexOf("Authorization: Bearer $"));
  });

  test(
    "replaces the shared key everywhere and starts the script again",
    async () => {
      const result = await boot({
        WORKER_TOKEN_EXCHANGE: "true",
        API_KEY: SHARED,
        AGENT_SWARM_API_KEY: SHARED,
        SOME_COPY: SHARED,
        SOME_URL: `http://user:${SHARED}@host`,
        OTHER: "kept",
      });
      expect(result.exitCode).toBe(0);
      expect(result.starts).toHaveLength(2);
      // exec keeps the pid, so tini and signals still reach the same process.
      expect(new Set(result.starts).size).toBe(1);
      expect(result.starts[0]).toContain("args=worker");
      const lines = result.stdout.split("\n");
      expect(lines).toContain(`API_KEY=${TOKEN}`);
      expect(lines).toContain("OTHER=kept");
      expect(lines.some((l) => /^(AGENT_SWARM_API_KEY|SOME_COPY)=/.test(l))).toBe(false);
      expect(result.stdout).toContain("WARNING: SOME_URL contains the shared swarm key");
      expect(existsSync(join(dir, ".mcp.json"))).toBe(false);
      expect(requests).toEqual([
        `GET /api/agents/${AGENT_ID}`,
        `POST /api/agents/${AGENT_ID}/token`,
      ]);
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "switch off, or a token set by hand: no exchange",
    async () => {
      for (const env of [
        { API_KEY: SHARED },
        { API_KEY: SHARED, WORKER_TOKEN_EXCHANGE: "false" },
        { API_KEY: HAND_MADE, WORKER_TOKEN_EXCHANGE: "false" },
        { API_KEY: HAND_MADE, WORKER_TOKEN_EXCHANGE: "true" },
      ]) {
        const result = await boot(env);
        expect(result.exitCode).toBe(0);
        expect(result.starts).toHaveLength(1);
        expect(result.stdout.split("\n")).toContain(`API_KEY=${env.API_KEY}`);
      }
      expect(requests).toEqual([]);
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "a token set by hand wins over a leftover shared key",
    async () => {
      const result = await boot({
        WORKER_TOKEN_EXCHANGE: "1",
        API_KEY: HAND_MADE,
        AGENT_SWARM_API_KEY: SHARED,
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout.split("\n")).toContain(`API_KEY=${HAND_MADE}`);
      expect(result.stdout).not.toContain(SHARED);
      expect(requests).toEqual([]);
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  test(
    "a failed exchange or an unknown switch value stops the boot",
    async () => {
      createStatus = 401;
      const refused = await boot({ WORKER_TOKEN_EXCHANGE: "true", API_KEY: SHARED });
      expect(refused.exitCode).toBe(1);
      expect(refused.stdout).not.toContain("BOOTED");
      expect(refused.stderr).toContain("FATAL: WORKER_TOKEN_EXCHANGE is on");
      expect(refused.stdout + refused.stderr).not.toContain(SHARED);

      const typo = await boot({ WORKER_TOKEN_EXCHANGE: "treu", API_KEY: SHARED });
      expect(typo.exitCode).toBe(1);
      expect(typo.stdout).toContain("must be true or false");
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );
});
