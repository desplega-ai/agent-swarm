import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import type { Subprocess } from "bun";
import WebSocket from "ws";
import { getFreePort, SERVER_BOOT_HOOK_TIMEOUT_MS, waitForServer } from "./test-net";

type Frame = Record<string, any>;

const dbPath = `/tmp/test-realtime-user-token-${Date.now()}-${randomUUID()}.sqlite`;
const apiKey = `realtime-user-token-${randomUUID()}`;
let baseUrl = "";
let socketUrl = "";
let server: Subprocess;
const sockets = new Set<WebSocket>();

async function api(method: string, path: string, body?: unknown, token = apiKey) {
  return await fetch(`${baseUrl}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function createUserToken(): Promise<{ userId: string; tokenId: string; token: string }> {
  const created = await api("POST", "/api/users", { name: `Realtime ${randomUUID().slice(0, 6)}` });
  expect(created.status).toBe(200);
  const userId = ((await created.json()) as { user: { id: string } }).user.id;
  const promoted = await api("PUT", `/api/users/${userId}/roles`, { roles: ["admin"] });
  expect(promoted.status).toBe(200);
  const minted = await api("POST", `/api/users/${userId}/mcp-tokens`, { label: "realtime" });
  expect(minted.status).toBe(200);
  const body = (await minted.json()) as { plaintext: string; token: { id: string } };
  return { userId, tokenId: body.token.id, token: body.plaintext };
}

async function revoke(user: { userId: string; tokenId: string }): Promise<void> {
  const response = await api("DELETE", `/api/users/${user.userId}/mcp-tokens/${user.tokenId}`);
  expect(response.status).toBe(200);
}

async function issueTicket(token: string): Promise<string> {
  const response = await api("POST", "/api/realtime/ticket", undefined, token);
  expect(response.status).toBe(200);
  return ((await response.json()) as { ticket: string }).ticket;
}

type Client = {
  ws: WebSocket;
  closed: Promise<number>;
  request: (message: Record<string, unknown>, timeoutMs?: number) => Promise<Frame | "closed">;
};

function openSocket(target: string, headers: Record<string, string> = {}): Promise<Client> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(target, { headers });
    sockets.add(ws);
    const waiters = new Map<number, (frame: Frame | "closed") => void>();
    const closed = new Promise<number>((done) =>
      ws.once("close", (code) => {
        sockets.delete(ws);
        for (const waiter of waiters.values()) waiter("closed");
        done(code);
      }),
    );
    ws.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as Frame;
      if (typeof frame.seq === "number" && ws.readyState === WebSocket.OPEN)
        ws.send(JSON.stringify({ ack: frame.seq }));
      if (typeof frame.id === "number") waiters.get(frame.id)?.(frame);
    });
    ws.on("error", () => {});
    ws.once("unexpected-response", (_req, res) => reject(new Error(`rejected ${res.statusCode}`)));
    ws.once("open", () =>
      resolve({
        ws,
        closed,
        request: (message, timeoutMs = 3_000) =>
          new Promise((done) => {
            if (ws.readyState !== WebSocket.OPEN) return done("closed");
            const timer = setTimeout(() => done({ type: "timeout" }), timeoutMs);
            waiters.set(message.id as number, (frame) => {
              clearTimeout(timer);
              done(frame);
            });
            ws.send(JSON.stringify(message));
          }),
      }),
    );
  });
}

async function accepted(target: string): Promise<boolean> {
  try {
    const client = await openSocket(target);
    client.ws.close();
    return true;
  } catch {
    return false;
  }
}

function joinMessage(id: number) {
  return {
    id,
    op: "join",
    name: "default",
    namespace: `task:test:${randomUUID()}`,
    schemaVersion: 1,
  };
}

beforeAll(async () => {
  const port = await getFreePort();
  baseUrl = `http://127.0.0.1:${port}`;
  socketUrl = `ws://127.0.0.1:${port}/api/realtime`;
  server = Bun.spawn(["bun", "src/http.ts"], {
    cwd: `${import.meta.dir}/../..`,
    env: {
      ...process.env,
      PORT: String(port),
      API_KEY: apiKey,
      AGENT_SWARM_API_KEY: apiKey,
      DATABASE_PATH: dbPath,
      MCP_BASE_URL: baseUrl,
      NODE_ENV: "test",
      CAPABILITIES: "core,task-pool,messaging,profiles,services,scheduling,memory,pages",
      SLACK_DISABLE: "true",
      GITHUB_DISABLE: "true",
      LINEAR_DISABLE: "true",
      JIRA_DISABLE: "true",
      AGENTMAIL_DISABLE: "true",
      OAUTH_KEEPALIVE_DISABLE: "true",
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  await waitForServer(`${baseUrl}/health`);
}, SERVER_BOOT_HOOK_TIMEOUT_MS);

afterAll(async () => {
  for (const ws of [...sockets]) ws.terminate();
  if (server?.exitCode === null) server.kill("SIGTERM");
  await server?.exited.catch(() => {});
  for (const suffix of ["", "-wal", "-shm"]) await unlink(`${dbPath}${suffix}`).catch(() => {});
});

describe("realtime user token lifetime", () => {
  test("control: a live user token opens a socket, joins rooms, and redeems a ticket", async () => {
    const user = await createUserToken();
    const client = await openSocket(socketUrl, { Authorization: `Bearer ${user.token}` });
    expect(await client.request(joinMessage(1))).toMatchObject({ type: "result", id: 1 });
    expect(await client.request(joinMessage(2))).toMatchObject({ type: "result", id: 2 });
    client.ws.close();
    expect(await accepted(`${socketUrl}?ticket=${await issueTicket(user.token)}`)).toBe(true);
  });

  test("revoking the user token ends the socket it opened", async () => {
    const user = await createUserToken();
    const client = await openSocket(socketUrl, { Authorization: `Bearer ${user.token}` });
    expect(await client.request(joinMessage(1))).toMatchObject({ type: "result", id: 1 });

    await revoke(user);

    const after = await client.request(joinMessage(2));
    expect(after === "closed" || after.type === "error").toBe(true);
    expect(await Promise.race([client.closed, Bun.sleep(3_000).then(() => -1)])).toBe(1008);
  });

  test("a ticket minted before revocation no longer opens a socket", async () => {
    const user = await createUserToken();
    const ticket = await issueTicket(user.token);
    await revoke(user);
    expect(await accepted(`${socketUrl}?ticket=${ticket}`)).toBe(false);
  });
});
