/**
 * /agentfs/* pass-through proxy: spawns a real agent-fs server (from source,
 * local-disk storage, embeddings off) and a real `src/http.ts`, then drives
 * agent-fs only through the proxy. Timings print as `[proxy-timing] {...}` lines.
 *
 * agent-fs source: AGENT_FS_SRC (default ../agent-fs next to the swarm checkout).
 * That suite is skipped when the checkout or its node_modules is missing (CI has none). The suites after it
 * use an in-process fake agent-fs and always run.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { closeDb, createUser, initDb } from "../be/db";
import { mintToken } from "../be/users";
import { _resetAgentFsRegisterRateLimitForTests, handleAgentFsProxy } from "../http/agentfs-proxy";
import { setCorsHeaders } from "../http/utils";
import {
  listenOnFreePort,
  PORT_IN_USE_LOG,
  PortInUseError,
  SERVER_BOOT_HOOK_TIMEOUT_MS,
  startOnFreePort,
  waitForServer,
} from "./test-net";

const ORIGIN = "http://localhost:5274";
const MB = 1024 * 1024;

const SWARM_KEY = "example-agentfs-proxy-swarm-key";

// ─── CI-safe tests: a fake agent-fs (Bun.serve on port 0), no checkout needed ───

interface FakeAgentFs {
  url: string;
  /** Headers and URL of the last request the fake saw. */
  last: { url: string; headers: Headers; method: string } | null;
  /** The body of the last POST /auth/register. */
  registerBody: string | null;
  hits: number;
  /** performance.now() when the fake wrote the last byte of /big. */
  bigDoneAt: number;
  /** Set when an /events stream was closed from the proxy side. */
  sseClosed: boolean;
  stop(): void;
}

const FAKE_SHARE_TOKEN = "tok_fake_share_secret_0123456789";
/** The swarm key in the fake-agent-fs suites (register through the proxy needs one). */
const FAKE_SWARM_KEY = "example-agentfs-proxy-fake-swarm-key";

function startFakeAgentFs(): FakeAgentFs {
  const fake: FakeAgentFs = {
    url: "",
    last: null,
    registerBody: null,
    hits: 0,
    bigDoneAt: 0,
    sseClosed: false,
    stop: () => {},
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    fetch(request) {
      const url = new URL(request.url);
      fake.hits++;
      fake.last = {
        url: url.pathname + url.search,
        headers: new Headers(request.headers),
        method: request.method,
      };
      if (url.pathname === "/auth/register" && request.method === "POST") {
        return request.text().then((text) => {
          fake.registerBody = text;
          return Response.json({ apiKey: "af_new", orgId: "org-1" });
        });
      }
      if (url.pathname === "/big") {
        // 20 x 1 MB chunks, 15 ms apart: the upstream needs about 300 ms to finish.
        const total = Number(url.searchParams.get("mb") ?? "20");
        let sent = 0;
        const chunk = new Uint8Array(MB).fill(5);
        return new Response(
          new ReadableStream({
            async pull(controller) {
              if (sent >= total) {
                fake.bigDoneAt = performance.now();
                controller.close();
                return;
              }
              if (sent > 0) await Bun.sleep(15);
              controller.enqueue(chunk);
              sent++;
            },
          }),
          { headers: { "Content-Type": "application/octet-stream" } },
        );
      }
      if (url.pathname === "/events") {
        const interval = Number(url.searchParams.get("interval") ?? "200");
        let timer: ReturnType<typeof setInterval> | undefined;
        const close = () => {
          if (timer) clearInterval(timer);
          fake.sseClosed = true;
        };
        request.signal.addEventListener("abort", close);
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(": ping\n\n"));
              timer = setInterval(() => {
                try {
                  controller.enqueue(new TextEncoder().encode(": ping\n\n"));
                } catch {
                  close();
                }
              }, interval);
            },
            cancel: close,
          }),
          { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } },
        );
      }
      if (url.pathname.startsWith("/share/") || url.pathname.startsWith("/site/")) {
        return new Response("<html>shared</html>", {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Access-Control-Allow-Origin": "*",
            "Content-Security-Policy": "sandbox allow-scripts; frame-ancestors *",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }
      return new Response("ok", {
        headers: {
          "Content-Type": "text/plain",
          "Access-Control-Allow-Origin": "*",
          "X-Agent-FS-Version": "9",
          "Set-Cookie": "af=1",
          "X-Upstream-Internal": "secret",
        },
      });
    },
  });
  fake.url = `http://127.0.0.1:${server.port}`;
  fake.stop = () => server.stop(true);
  return fake;
}

async function rawStatus(base: string, path: string): Promise<number> {
  const { port, hostname } = new URL(base);
  return new Promise<number>((resolve, reject) => {
    // node:http sends the path untouched, unlike fetch which normalises dot segments.
    const r = httpRequest({ host: hostname, port, path }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    r.on("error", reject);
    r.end();
  });
}

/** A POST with the path sent byte for byte (fetch would resolve `.` and `\\`), with the operator key. */
async function rawPostStatus(base: string, path: string, ip: string): Promise<number> {
  const { port, hostname } = new URL(base);
  const body = JSON.stringify({ email: "a@example.test" });
  return new Promise<number>((resolve, reject) => {
    const r = httpRequest(
      {
        host: hostname,
        port,
        path,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          "X-Forwarded-For": ip,
          Authorization: `Bearer ${FAKE_SWARM_KEY}`,
        },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    r.on("error", reject);
    r.end(body);
  });
}

describe("handleAgentFsProxy against a fake agent-fs", () => {
  let fake: FakeAgentFs;
  let server: Server;
  let proxyUrl = "";
  const saved = {
    proxy: process.env.AGENT_FS_PROXY,
    url: process.env.AGENT_FS_API_URL,
    key: process.env.AGENT_SWARM_API_KEY,
  };

  beforeAll(async () => {
    process.env.AGENT_SWARM_API_KEY = FAKE_SWARM_KEY;
    fake = startFakeAgentFs();
    process.env.AGENT_FS_API_URL = `${fake.url}/`;
    // Same order as the real pipeline: the swarm's CORS first, then the proxy.
    server = createServer(async (req, res) => {
      setCorsHeaders(req, res);
      if (!(await handleAgentFsProxy(req, res))) {
        res.writeHead(404);
        res.end("Not Found");
      }
    });
    proxyUrl = `http://127.0.0.1:${await listenOnFreePort(server, "127.0.0.1")}`;
  });

  beforeEach(() => {
    process.env.AGENT_FS_PROXY = "true";
    process.env.AGENT_FS_API_URL = `${fake.url}/`;
    _resetAgentFsRegisterRateLimitForTests();
  });

  afterAll(() => {
    server.close();
    fake.stop();
    for (const [k, v] of [
      ["AGENT_FS_PROXY", saved.proxy],
      ["AGENT_FS_API_URL", saved.url],
      ["AGENT_SWARM_API_KEY", saved.key],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  test("flag off: the handler declines on every prefix", async () => {
    for (const value of ["false", "0"]) {
      process.env.AGENT_FS_PROXY = value;
      const before = fake.hits;
      for (const path of ["/agentfs/health", "/share/x", "/site/x"]) {
        expect((await fetch(`${proxyUrl}${path}`)).status).toBe(404);
      }
      expect(fake.hits).toBe(before);
    }
  });

  test("strips the prefix, keeps %2F, forwards only allowlisted headers", async () => {
    const res = await fetch(`${proxyUrl}/agentfs/orgs/o/files/a%2Fb.md/raw?x=1`, {
      headers: {
        Authorization: "Bearer af_example",
        Cookie: "session=secret",
        "X-Agent-ID": "agent",
        "X-Agent-FS-Message": "m",
        "X-Agent-FS-Message-Encoding": "base64",
        "If-Match": '"v1"',
        Range: "bytes=0-1",
        "X-Swarm-User-Id": "user",
      },
    });
    expect(res.status).toBe(200);
    expect(fake.last?.url).toBe("/orgs/o/files/a%2Fb.md/raw?x=1");
    const seen = fake.last?.headers ?? new Headers();
    expect(seen.get("authorization")).toBe("Bearer af_example");
    expect(seen.get("x-agent-fs-message")).toBe("m");
    expect(seen.get("x-agent-fs-message-encoding")).toBe("base64");
    expect(seen.get("if-match")).toBe('"v1"');
    expect(seen.get("range")).toBe("bytes=0-1");
    expect(seen.get("cookie")).toBeNull();
    expect(seen.get("x-agent-id")).toBeNull();
    expect(seen.get("x-swarm-user-id")).toBeNull();
    // Response: upstream CORS, Set-Cookie and unknown headers dropped; x-agent-fs-* kept.
    expect(res.headers.get("access-control-allow-origin")).toBe("*"); // the swarm's own no-Origin answer
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("x-upstream-internal")).toBeNull();
    expect(res.headers.get("x-agent-fs-version")).toBe("9");
  });

  test("a swarm API key or an aswt_ token never reaches agent-fs", async () => {
    for (const value of ["Bearer aswt_example-user-token", "Bearer 123123", "Basic YTpi", "af_x"]) {
      const res = await fetch(`${proxyUrl}/agentfs/auth/me`, {
        headers: { Authorization: value },
      });
      expect(res.status).toBe(200);
      expect(fake.last?.headers.get("authorization")).toBeNull();
    }
  });

  test("upstream CORS is replaced by the swarm's on /agentfs", async () => {
    const res = await fetch(`${proxyUrl}/agentfs/auth/me`, {
      headers: { Origin: ORIGIN, Authorization: "Bearer af_example" },
    });
    expect(res.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(res.headers.get("access-control-expose-headers")?.toLowerCase()).toContain(
      "x-agent-fs-version",
    );
  });

  test("a 20 MB body streams: the first chunk arrives before the upstream finishes", async () => {
    fake.bigDoneAt = 0;
    const res = await fetch(`${proxyUrl}/agentfs/big?mb=20`);
    expect(res.status).toBe(200);
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const first = await reader.read();
    const firstAt = performance.now();
    expect(first.value?.byteLength).toBeGreaterThan(0);
    let bytes = first.value?.byteLength ?? 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
    }
    expect(bytes).toBe(20 * MB);
    expect(fake.bigDoneAt).toBeGreaterThan(0);
    expect(firstAt).toBeLessThan(fake.bigDoneAt);
  }, 30_000);

  test("SSE pings keep the stream open for 2 s, and a client abort closes the upstream", async () => {
    fake.sseClosed = false;
    const ac = new AbortController();
    const res = await fetch(`${proxyUrl}/agentfs/events?interval=200`, { signal: ac.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let text = "";
    const deadline = performance.now() + 2000;
    while (performance.now() < deadline) {
      const next = await Promise.race([
        reader.read(),
        Bun.sleep(Math.max(0, deadline - performance.now())).then(() => null),
      ]);
      if (next === null) break;
      if (next.done) throw new Error("SSE stream closed before 2 s passed");
      text += decoder.decode(next.value);
    }
    expect((text.match(/: ping/g) ?? []).length).toBeGreaterThanOrEqual(5);
    expect(fake.sseClosed).toBe(false);
    ac.abort();
    const closeDeadline = performance.now() + 3000;
    while (!fake.sseClosed && performance.now() < closeDeadline) await Bun.sleep(25);
    expect(fake.sseClosed).toBe(true);
  }, 15_000);

  test("/share/<token>/raw from an allowlisted origin still gets agent-fs's CORS, not the swarm's", async () => {
    const res = await fetch(`${proxyUrl}/share/${FAKE_SHARE_TOKEN}/raw`, {
      headers: { Origin: ORIGIN },
    });
    expect(res.status).toBe(200);
    expect(fake.last?.url).toBe(`/share/${FAKE_SHARE_TOKEN}/raw`);
    expect(await res.text()).toContain("shared");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
  });

  test("/share and /site accept GET only", async () => {
    const res = await fetch(`${proxyUrl}/share/${FAKE_SHARE_TOKEN}`, { method: "POST" });
    expect(res.status).toBe(404);
  });

  test("encoded and doubled-slash register paths share the same per-IP limit", async () => {
    const paths = [
      "/agentfs/auth/%72egister",
      "/agentfs//auth/register",
      "/agentfs/auth/register/",
      "/agentfs/auth%2Fregister",
      "/agentfs/auth/register",
    ];
    for (const path of paths) {
      const res = await fetch(`${proxyUrl}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": "203.0.113.9",
          Authorization: `Bearer ${FAKE_SWARM_KEY}`,
        },
        body: JSON.stringify({ email: "a@example.test" }),
      });
      expect({ path, limited: res.status === 429 }).toEqual({ path, limited: false });
    }
    const sixth = await fetch(`${proxyUrl}/agentfs/auth/%72egister`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "203.0.113.9",
        Authorization: `Bearer ${FAKE_SWARM_KEY}`,
      },
      body: JSON.stringify({ email: "a@example.test" }),
    });
    expect(sixth.status).toBe(429);
  });

  test("dot-segment and backslash register paths are rejected, not passed upstream", async () => {
    const ip = "203.0.113.10";
    for (const path of [
      "/agentfs/./auth/register",
      "/agentfs/auth/./register",
      "/agentfs/%2e/auth/register",
      "/agentfs/auth%2F.%2Fregister",
      "/agentfs/auth\\register",
      "/agentfs/auth%5Cregister",
    ]) {
      fake.last = null;
      // Seven tries: on the old code each one reached upstream /auth/register unlimited.
      for (let i = 0; i < 7; i++) {
        expect({ path, status: await rawPostStatus(proxyUrl, path, ip) }).toEqual({
          path,
          status: 400,
        });
      }
      expect(fake.last).toBeNull();
    }
    // The canonical path still has its full bucket of five.
    for (let i = 0; i < 5; i++) {
      expect(await rawPostStatus(proxyUrl, "/agentfs/auth/register", ip)).toBe(200);
    }
    expect(await rawPostStatus(proxyUrl, "/agentfs/auth/register", ip)).toBe(429);
  });

  test("a raw #fragment on the register path still hits the register limit", async () => {
    for (const [path, ip] of [
      ["/agentfs/auth/register#x", "203.0.113.11"],
      ["/agentfs/auth/register?a=1#x", "203.0.113.12"],
    ] as const) {
      // fetch() drops the fragment, so these reach upstream /auth/register.
      for (let i = 0; i < 5; i++) {
        expect({ path, status: await rawPostStatus(proxyUrl, path, ip) }).toEqual({
          path,
          status: 200,
        });
        expect(fake.last?.url.split("?")[0]).toBe("/auth/register");
      }
      for (let i = 0; i < 2; i++) {
        fake.last = null;
        expect({ path, status: await rawPostStatus(proxyUrl, path, ip) }).toEqual({
          path,
          status: 429,
        });
        expect(fake.last).toBeNull();
      }
    }
  });

  test("the sixth POST /agentfs/auth/register from one IP within a minute gets 429", async () => {
    const register = (ip: string) =>
      fetch(`${proxyUrl}/agentfs/auth/register`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": ip,
          Authorization: `Bearer ${FAKE_SWARM_KEY}`,
        },
        body: JSON.stringify({ email: "a@example.test" }),
      });
    for (let i = 0; i < 5; i++) expect((await register("203.0.113.7")).status).toBe(200);
    const sixth = await register("203.0.113.7");
    expect(sixth.status).toBe(429);
    expect(sixth.headers.get("retry-after")).toBeTruthy();
    // Another IP has its own bucket, and other agent-fs routes are not limited.
    expect((await register("203.0.113.8")).status).toBe(200);
    expect(
      (
        await fetch(`${proxyUrl}/agentfs/auth/me`, {
          headers: { "X-Forwarded-For": "203.0.113.7" },
        })
      ).status,
    ).toBe(200);
  });

  test("path traversal is rejected on every prefix", async () => {
    for (const path of [
      "/agentfs/a/../../etc",
      "/agentfs/a/%2e%2E/etc",
      "/share/t/../../etc",
      "/site/t/%2E%2e/x",
      "/agentfs/auth/%2e./register",
      "/share/t/./raw",
      "/site/t\\x",
    ]) {
      expect(await rawStatus(proxyUrl, path)).toBe(400);
    }
  });
});

// ─── The real API (src/http.ts) in front of the fake agent-fs ───

interface SwarmChild {
  url: string;
  proc: Subprocess;
  log: () => string;
}

async function startSwarm(env: Record<string, string>, dbDir: string): Promise<SwarmChild> {
  return startOnFreePort(async (port) => {
    const url = `http://127.0.0.1:${port}`;
    const proc = Bun.spawn(["bun", "src/http.ts"], {
      cwd: `${import.meta.dir}/../..`,
      env: {
        ...process.env,
        PORT: String(port),
        DATABASE_PATH: join(dbDir, "swarm.sqlite"),
        API_KEY: SWARM_KEY,
        AGENT_SWARM_API_KEY: SWARM_KEY,
        MCP_BASE_URL: url,
        DESPLEGA_TELEMETRY_ENV: "test",
        SLACK_DISABLE: "true",
        GITHUB_DISABLE: "true",
        JIRA_DISABLE: "true",
        LINEAR_DISABLE: "true",
        ...env,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    let out = "";
    const drain = async (stream: ReadableStream<Uint8Array>) => {
      const decoder = new TextDecoder();
      for await (const chunk of stream) out += decoder.decode(chunk);
    };
    void drain(proc.stdout as ReadableStream<Uint8Array>);
    void drain(proc.stderr as ReadableStream<Uint8Array>);
    try {
      await waitForServer(`${url}/health`);
    } catch (error) {
      proc.kill();
      if (PORT_IN_USE_LOG.test(out)) throw new PortInUseError(out);
      throw error;
    }
    return { url, proc, log: () => out };
  });
}

describe("the API in front of a fake agent-fs", () => {
  let fake: FakeAgentFs;
  let on: SwarmChild;
  let off: SwarmChild;
  let tmp = "";

  beforeAll(async () => {
    fake = startFakeAgentFs();
    tmp = join(tmpdir(), `afo-proxy-fake-${Date.now()}-${process.pid}`);
    await mkdir(join(tmp, "on"), { recursive: true });
    await mkdir(join(tmp, "off"), { recursive: true });
    [on, off] = await Promise.all([
      startSwarm({ AGENT_FS_API_URL: fake.url, AGENT_FS_PROXY: "true" }, join(tmp, "on")),
      startSwarm({ AGENT_FS_API_URL: fake.url, AGENT_FS_PROXY: "false" }, join(tmp, "off")),
    ]);
  }, SERVER_BOOT_HOOK_TIMEOUT_MS * 2);

  afterAll(async () => {
    on?.proc.kill();
    off?.proc.kill();
    await on?.proc.exited;
    await off?.proc.exited;
    fake.stop();
    if (tmp) await rm(tmp, { recursive: true, force: true });
  });

  test("CORS preflight from the dashboard origin returns 204 with one ACAO", async () => {
    const pre = await fetch(`${on.url}/agentfs/orgs/o/ops`, {
      method: "OPTIONS",
      headers: {
        Origin: ORIGIN,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization,content-type,x-agent-fs-message",
      },
    });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(pre.headers.get("access-control-allow-headers")).toContain("x-agent-fs-message");

    const get = await fetch(`${on.url}/agentfs/auth/me`, {
      headers: { Origin: ORIGIN, Authorization: "Bearer af_example" },
    });
    expect(get.status).toBe(200);
    expect(get.headers.get("access-control-allow-origin")).toBe(ORIGIN);
  });

  test("/share/<token>/raw forwards, and the access log line does not contain the token", async () => {
    const res = await fetch(`${on.url}/share/${FAKE_SHARE_TOKEN}/raw`);
    expect(res.status).toBe(200);
    expect(fake.last?.url).toBe(`/share/${FAKE_SHARE_TOKEN}/raw`);
    const deadline = performance.now() + 5000;
    while (!on.log().includes("/share/[REDACTED]/raw") && performance.now() < deadline) {
      await Bun.sleep(25);
    }
    expect(on.log()).toContain("GET /share/[REDACTED]/raw → 200");
    expect(on.log()).not.toContain(FAKE_SHARE_TOKEN);
  });

  test("flag off: authenticated /agentfs, /share and /site keep today's 404", async () => {
    const before = fake.hits;
    for (const path of ["/agentfs/x", "/agentfs/health", "/share/x", "/site/x"]) {
      const res = await fetch(`${off.url}${path}`, {
        headers: { Authorization: `Bearer ${SWARM_KEY}` },
      });
      expect(res.status).toBe(404);
    }
    expect(fake.hits).toBe(before);
  });
});

describe("POST /agentfs/auth/register needs a swarm credential", () => {
  let fake: FakeAgentFs;
  let server: Server;
  let proxyUrl = "";
  let userToken = "";
  const saved = {
    proxy: process.env.AGENT_FS_PROXY,
    url: process.env.AGENT_FS_API_URL,
    key: process.env.AGENT_SWARM_API_KEY,
  };

  beforeAll(async () => {
    process.env.AGENT_SWARM_API_KEY = FAKE_SWARM_KEY;
    initDb(":memory:");
    const user = await createUser({
      name: "Proxy teammate",
      email: "Mate@Example.test",
      emailAliases: ["mate.alias@example.test"],
    });
    const actor = { kind: "operator", id: "agentfs-proxy-test" } as const;
    userToken = (await mintToken(user.id, "agentfs-proxy-test", actor)).plaintext;
    fake = startFakeAgentFs();
    server = createServer(async (req, res) => {
      if (!(await handleAgentFsProxy(req, res))) {
        res.writeHead(404);
        res.end("Not Found");
      }
    });
    proxyUrl = `http://127.0.0.1:${await listenOnFreePort(server, "127.0.0.1")}`;
  });

  beforeEach(() => {
    process.env.AGENT_FS_PROXY = "true";
    process.env.AGENT_FS_API_URL = fake.url;
    _resetAgentFsRegisterRateLimitForTests();
    fake.registerBody = null;
  });

  afterAll(() => {
    server.close();
    fake.stop();
    closeDb();
    for (const [k, v] of [
      ["AGENT_FS_PROXY", saved.proxy],
      ["AGENT_FS_API_URL", saved.url],
      ["AGENT_SWARM_API_KEY", saved.key],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const register = (body: unknown, authorization?: string) =>
    fetch(`${proxyUrl}/agentfs/auth/register`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(authorization ? { Authorization: authorization } : {}),
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  test("no credential, an af_ key, a wrong key or an unknown user token: 401, never upstream", async () => {
    for (const authorization of [
      undefined,
      "Bearer af_someone",
      "Bearer not-the-swarm-key",
      "Bearer aswt_unknown",
    ]) {
      const res = await register({ email: "mate@example.test" }, authorization);
      expect({ authorization, status: res.status }).toEqual({ authorization, status: 401 });
    }
    expect(fake.registerBody).toBeNull();
  });

  test("the operator key registers any email, and no swarm bearer goes upstream", async () => {
    const res = await register({ email: "someone@example.test" }, `Bearer ${FAKE_SWARM_KEY}`);
    expect(res.status).toBe(200);
    expect(JSON.parse(fake.registerBody ?? "null")).toEqual({ email: "someone@example.test" });
    expect(fake.last?.headers.get("authorization")).toBeNull();
  });

  test("a swarm key shaped like an agent-fs key never goes upstream", async () => {
    const afShaped = "af_example-swarm-operator-key"; // gitleaks:allow (test fixture, not a real key)
    process.env.AGENT_SWARM_API_KEY = afShaped;
    try {
      const res = await register({ email: "someone@example.test" }, `Bearer ${afShaped}`);
      expect(res.status).toBe(200);
      expect(fake.last?.headers.get("authorization")).toBeNull();

      await fetch(`${proxyUrl}/agentfs/auth/me`, {
        headers: { Authorization: `Bearer ${afShaped}` },
      });
      expect(fake.last?.url).toBe("/auth/me");
      expect(fake.last?.headers.get("authorization")).toBeNull();

      // A teammate's own agent-fs key still goes upstream.
      await fetch(`${proxyUrl}/agentfs/auth/me`, { headers: { Authorization: "Bearer af_mate" } });
      expect(fake.last?.headers.get("authorization")).toBe("Bearer af_mate");
    } finally {
      process.env.AGENT_SWARM_API_KEY = FAKE_SWARM_KEY;
    }
  });

  test("a user token registers its own email or an alias, not a teammate's", async () => {
    for (const email of ["MATE@example.test", "mate.alias@example.test"]) {
      const res = await register({ email }, `Bearer ${userToken}`);
      expect({ email, status: res.status }).toEqual({ email, status: 200 });
    }
    fake.registerBody = null;
    const other = await register({ email: "lead@example.test" }, `Bearer ${userToken}`);
    expect(other.status).toBe(403);
    const noEmail = await register({}, `Bearer ${userToken}`);
    expect(noEmail.status).toBe(403);
    expect(fake.registerBody).toBeNull();
  });

  test("agent-fs reads the same email the proxy checked, even with a repeated key", async () => {
    // JSON.parse keeps the last key. The proxy sends the parsed body again.
    const taken = await register(
      '{"email":"mate@example.test","email":"lead@example.test"}',
      `Bearer ${userToken}`,
    );
    expect(taken.status).toBe(403);
    const own = await register(
      '{"email":"lead@example.test","email":"mate@example.test"}',
      `Bearer ${userToken}`,
    );
    expect(own.status).toBe(200);
    expect(JSON.parse(fake.registerBody ?? "null")).toEqual({ email: "mate@example.test" });
  });
});
