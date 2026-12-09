import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import type { Subprocess } from "bun";
import { fetchProfileSyncRejectionBanner } from "../commands/profile-sync";
import { getFreePort, SERVER_BOOT_HOOK_TIMEOUT_MS } from "./test-net";

let TEST_PORT = 0;
const TEST_DB_PATH = `/tmp/test-events-http-${Date.now()}.sqlite`;
let BASE = "";
const TEST_API_KEY = "example-test-events-http-key";

let serverProc: Subprocess;

/**
 * Poll the child until the authenticated events route answers.
 *
 * A refused connection means the child is still booting: keep waiting. The
 * ceiling matches waitForServer() in test-net.ts because a boot under
 * --parallel load on a shared runner takes far longer than the ~1 s it takes
 * idle, and restarting a slow child only resets its progress.
 *
 * Any HTTP response that is not a 200 events list comes from another server:
 * a parallel test claimed the released getFreePort() socket first and the
 * child's own listen failed with EADDRINUSE. Report "foreign" so the caller
 * retries on a fresh port right away.
 */
async function waitForEventsApi(timeoutMs = 60_000): Promise<"ready" | "foreign"> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${BASE}/api/events`, {
        headers: { Authorization: `Bearer ${TEST_API_KEY}` },
      });
      const body = (await response.json().catch(() => null)) as { events?: unknown } | null;
      return response.status === 200 && Array.isArray(body?.events) ? "ready" : "foreign";
    } catch {
      // Connection refused: the child has not bound the port yet.
    }
    await Bun.sleep(50);
  }
  throw new Error(`Events API did not become ready on ${BASE} within ${timeoutMs}ms`);
}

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

const PORT_CLAIM_ATTEMPTS = 3;

beforeAll(async () => {
  for (let attempt = 1; attempt <= PORT_CLAIM_ATTEMPTS; attempt++) {
    TEST_PORT = await getFreePort();
    BASE = `http://localhost:${TEST_PORT}`;
    await cleanupTestDb();

    serverProc = Bun.spawn(["bun", "src/http.ts"], {
      cwd: `${import.meta.dir}/../..`,
      env: {
        ...process.env,
        PORT: String(TEST_PORT),
        DATABASE_PATH: TEST_DB_PATH,
        API_KEY: TEST_API_KEY,
        CAPABILITIES: "core",
        SLACK_BOT_TOKEN: "",
        GITHUB_WEBHOOK_SECRET: "",
        AGENTMAIL_API_KEY: "",
      },
      stdout: "ignore",
      stderr: "ignore",
    });

    // A slow boot throws here and fails the suite: afterAll still kills the child.
    if ((await waitForEventsApi()) === "ready") return;

    // Another server owns this port. Drop the child and try a fresh port.
    serverProc.kill();
    await serverProc.exited.catch(() => {});
  }
  throw new Error(
    `another server claimed the events-http port on ${PORT_CLAIM_ATTEMPTS} consecutive attempts`,
  );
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
