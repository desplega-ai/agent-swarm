import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import type { Subprocess } from "bun";
import { fetchProfileSyncRejectionBanner } from "../commands/profile-sync";
import {
  PORT_IN_USE_LOG,
  PortInUseError,
  SERVER_BOOT_HOOK_TIMEOUT_MS,
  startOnFreePort,
} from "./test-net";

const TEST_DB_PATH = `/tmp/test-events-http-${Date.now()}.sqlite`;
let BASE = "";
const TEST_API_KEY = "example-test-events-http-key";

let serverProc: Subprocess;

async function cleanupTestDb(): Promise<void> {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(`${TEST_DB_PATH}${suffix}`);
    } catch {}
  }
}

async function api(
  method: string,
  path: string,
  opts: { body?: unknown } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${TEST_API_KEY}`,
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
}
const post = (p: string, body?: unknown) => api("POST", p, { body });

/**
 * Boot src/http.ts on a free port. getFreePort() releases the port before the
 * child binds it, and under `--parallel` another test's server can take it. An
 * HTTP probe would then reach that server, and one that never answers hangs the
 * hook. So send no request until this child logs that it bound the port.
 */
async function bootApi(port: number): Promise<void> {
  BASE = `http://localhost:${port}`;
  await cleanupTestDb();

  const proc = Bun.spawn(["bun", "src/http.ts"], {
    cwd: `${import.meta.dir}/../..`,
    env: {
      ...process.env,
      PORT: String(port),
      DATABASE_PATH: TEST_DB_PATH,
      API_KEY: TEST_API_KEY,
      CAPABILITIES: "core",
      SLACK_BOT_TOKEN: "",
      GITHUB_WEBHOOK_SECRET: "",
      AGENTMAIL_API_KEY: "",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  serverProc = proc;

  // Drain both pipes so a full buffer cannot stall the server.
  let log = "";
  for (const stream of [proc.stdout, proc.stderr]) {
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of stream) log += decoder.decode(chunk, { stream: true });
    })();
  }

  const bound = `MCP HTTP server running on http://localhost:${port}/mcp`;
  const deadline = Date.now() + 60_000;
  while (!log.includes(bound)) {
    const portLost = PORT_IN_USE_LOG.test(log);
    if (portLost || proc.exitCode !== null || Date.now() > deadline) {
      proc.kill("SIGKILL");
      await proc.exited;
      const message = `src/http.ts did not bind port ${port}:\n${log.slice(-2000)}`;
      throw portLost ? new PortInUseError(message) : new Error(message);
    }
    await Bun.sleep(50);
  }
}

beforeAll(async () => {
  await startOnFreePort(bootApi);
}, SERVER_BOOT_HOOK_TIMEOUT_MS);

afterAll(async () => {
  if (serverProc) {
    serverProc.kill();
    try {
      await serverProc.exited;
    } catch {}
  }
  await Bun.sleep(50);
  await cleanupTestDb();
});

describe("GET /api/events — latestPerDataField", () => {
  const AGENT = "profile-sync-latest-agent";
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    const seed: [string, string, string][] = [
      ["tools-old", "system.profile_sync_rejected", "toolsMd"],
      ["claude-rejected", "system.profile_sync_rejected", "claudeMd"],
      ["soul-reconciled", "system.profile_sync_reconciled", "soulMd"],
      ["tools-new", "system.profile_sync_rejected", "toolsMd"],
      ["claude-reconciled", "system.profile_sync_reconciled", "claudeMd"],
      ["soul-rejected", "system.profile_sync_rejected", "soulMd"],
    ];
    for (const [key, event, field] of seed) {
      const { body } = await post("/api/events", {
        category: "system",
        event,
        status: event.endsWith("rejected") ? "error" : "ok",
        source: "api",
        agentId: AGENT,
        data: { field, diskSize: 30_000, dbSize: 19_000, budget: 20_000, delta: 11_000 },
      });
      ids[key] = (body.event as { id: string }).id;
      // createdAt has millisecond precision: keep the seed strictly ordered.
      await Bun.sleep(5);
    }
    await post("/api/events", {
      category: "system",
      event: "system.profile_sync_conflict",
      source: "api",
      agentId: AGENT,
      data: { field: "toolsMd" },
    });
  });

  test("the profile-sync banner is identical through one batched call and 8 lookups", async () => {
    const config = { apiUrl: BASE, apiKey: TEST_API_KEY, agentId: AGENT };
    const eventRequests: string[] = [];
    const recording = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/events") eventRequests.push(url.search);
      return fetch(input, init);
    }) as typeof fetch;
    // Simulates an API that predates latestPerDataField: drop the confirmation.
    const legacy = (async (input: string | URL | Request, init?: RequestInit) => {
      const response = await recording(input, init);
      if (!new URL(String(input)).searchParams.has("latestPerDataField")) return response;
      const { latestPerDataField: _dropped, ...rest } = await response.json();
      return new Response(JSON.stringify(rest), { status: response.status });
    }) as typeof fetch;

    const batched = await fetchProfileSyncRejectionBanner(config, recording);
    const batchedCalls = eventRequests.length;
    eventRequests.length = 0;
    const perField = await fetchProfileSyncRejectionBanner(config, legacy);

    expect(batchedCalls).toBe(1);
    expect(eventRequests).toHaveLength(9);
    expect(batched).toContain(ids["tools-new"] ?? "missing");
    expect(batched).toContain(ids["soul-rejected"] ?? "missing");
    expect(batched).not.toContain(ids["claude-rejected"] ?? "missing");
    expect(batched).toBe(perField);
  });
});
