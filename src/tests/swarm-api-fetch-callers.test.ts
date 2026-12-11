/**
 * The commands that send AGENT_SWARM_API_HEADERS, against a local API server that acts
 * like an identity proxy: it redirects or rejects a request, and it can quote the
 * proxy header back in its error body.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { runClaudeManagedSetupFlow } from "../commands/claude-managed-setup";
import { runCodexLogin } from "../commands/codex-login";
import { prepareUiDev, UsageError } from "../commands/ui-dev";
import { runWorkerToken } from "../commands/worker-token";
import { storeAntigravityOAuth } from "../providers/antigravity-oauth/storage";
import {
  quarantineCodexOAuthSlot,
  storeCodexOAuth,
  storeRefreshedCodexOAuth,
} from "../providers/codex-oauth/storage";
import type { CodexOAuthCredentials } from "../providers/codex-oauth/types";
import { API_HEADERS_ENV } from "../utils/swarm-api-fetch";

// A quote and a slash: the server's JSON body escapes the quote, a URL encodes both.
const DUMMY = 'dummy-proxy-"value"/1';
const HEADERS = JSON.stringify({ "x-idp-token": DUMMY });

type Mode = "ok" | "redirect" | "unauthorized" | "reflect";
let mode: Mode = "ok";
const requests: { method: string; path: string }[] = [];
let server: ReturnType<typeof Bun.serve>;
let apiUrl = "";
let savedEnv: string | undefined;

const codexCreds: CodexOAuthCredentials = {
  access: "access-token-value",
  refresh: "refresh-token-value",
  expires: Date.now() + 3_600_000,
  accountId: "acct-1",
};

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      requests.push({ method: req.method, path: url.pathname });
      const token = req.headers.get("x-idp-token") ?? "";
      if (mode === "redirect") {
        return new Response(null, { status: 302, headers: { Location: "/login" } });
      }
      if (mode === "unauthorized" && req.method === "GET") {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      if (mode === "reflect") {
        const body = {
          error: `proxy rejected x-idp-token=${token}`,
          raw: token,
          url: `/login?token=${encodeURIComponent(token)}`,
        };
        return Response.json(body, { status: 403 });
      }
      if (url.pathname === "/api/config/resolved") {
        return Response.json({
          configs: [{ id: "c0", key: "codex_oauth_0", value: JSON.stringify(codexCreds) }],
        });
      }
      return Response.json({ ok: true });
    },
  });
  apiUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server.stop(true);
});

beforeEach(() => {
  savedEnv = process.env[API_HEADERS_ENV];
  process.env[API_HEADERS_ENV] = HEADERS;
  mode = "ok";
  requests.length = 0;
});

afterEach(() => {
  if (savedEnv === undefined) delete process.env[API_HEADERS_ENV];
  else process.env[API_HEADERS_ENV] = savedEnv;
});

const writes = () => requests.filter((r) => r.method !== "GET");

/** Every form of the dummy value that a proxy body or a parsed body can hold. */
function expectNoDummy(text: string) {
  expect(text).not.toContain(DUMMY);
  expect(text).not.toContain(JSON.stringify(DUMMY).slice(1, -1));
  expect(text).not.toContain(encodeURIComponent(DUMMY));
}

async function messageOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("expected a rejection");
}

describe("codex-login automatic slot selection", () => {
  async function runLogin() {
    let logins = 0;
    const errors: string[] = [];
    const exits: number[] = [];
    await runCodexLogin([], {
      resolveConfig: async () => ({ apiUrl, apiKey: "k", slot: undefined }),
      login: async () => {
        logins++;
        return codexCreds;
      },
      readAuthFence: async () => 1,
      clearAuthBench: async () => false,
      log: () => {},
      error: (message) => errors.push(message),
      exit: (code) => exits.push(code),
    });
    return { logins, errors, exits };
  }

  test("a redirected slot lookup aborts before login and writes nothing", async () => {
    mode = "redirect";
    const { logins, errors, exits } = await runLogin();
    expect(exits).toEqual([1]);
    expect(logins).toBe(0);
    expect(writes()).toEqual([]);
    expect(errors.join("\n")).toContain("redirect");
  });

  test("a rejected slot lookup aborts before login and writes nothing", async () => {
    mode = "unauthorized";
    const { logins, exits } = await runLogin();
    expect(exits).toEqual([1]);
    expect(logins).toBe(0);
    expect(writes()).toEqual([]);
  });

  test("a successful lookup still skips the occupied slot", async () => {
    const { logins, exits } = await runLogin();
    expect(exits).toEqual([]);
    expect(logins).toBe(1);
    expect(writes()).toEqual([{ method: "PUT", path: "/api/config" }]);
  });
});

describe("claude-managed-setup existing-agent check", () => {
  function fakeClient() {
    const calls: string[] = [];
    const client = {
      beta: {
        environments: {
          create: async () => {
            calls.push("environments.create");
            return { id: "env-1" };
          },
        },
        skills: {
          list: async function* () {},
        },
        agents: {
          create: async () => {
            calls.push("agents.create");
            return { id: "agent-1" };
          },
        },
      },
    };
    return { calls, client };
  }

  const config = {
    apiUrl: "",
    apiKey: "k",
    anthropicApiKey: "ak",
    mcpBaseUrl: "http://127.0.0.1:1",
    agentModel: "claude-sonnet-4-5",
    force: false,
    disableMcp: true,
  };

  for (const failing of ["redirect", "unauthorized"] as const) {
    test(`a ${failing} config read aborts with zero provider calls`, async () => {
      mode = failing;
      const { calls, client } = fakeClient();
      const message = await messageOf(
        runClaudeManagedSetupFlow(
          { ...config, apiUrl },
          {
            client: client as never,
            loadSkills: async () => [],
            loadSeededSkills: async () => [],
            log: () => {},
          },
        ),
      );
      expect(message).toContain(failing === "redirect" ? "redirect" : "HTTP 401");
      expect(calls).toEqual([]);
      expect(writes()).toEqual([]);
    });
  }

  test("an upstream error that quotes the proxy header shows no part of it", async () => {
    const { client } = fakeClient();
    // The config reads pass; the PUT that persists the IDs gets the reflecting proxy.
    const flow = runClaudeManagedSetupFlow(
      { ...config, apiUrl, force: true },
      {
        client: client as never,
        loadSkills: async () => [],
        loadSeededSkills: async () => [],
        log: () => {
          mode = "reflect";
        },
      },
    );
    const message = await messageOf(flow);
    expect(message).toContain("HTTP 403");
    expectNoDummy(message);
  });
});

describe("ui-dev target check", () => {
  test("a redirected lookup is a usage error that names the proxy", async () => {
    mode = "redirect";
    const error = await prepareUiDev(["--app", "a1", "--api-url", apiUrl], {
      ...process.env,
      AGENT_SWARM_API_KEY: "k",
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UsageError);
    expect((error as Error).message).toContain("redirect");
    expectNoDummy((error as Error).message);
  });
});

describe("upstream error bodies that quote the proxy header", () => {
  test("worker-token, agent lookup", async () => {
    mode = "reflect";
    const stderr: string[] = [];
    const code = await runWorkerToken(["create", "--name", "w1", "--api-url", apiUrl], {
      env: { [API_HEADERS_ENV]: HEADERS },
      stdout: () => {},
      stderr: (line) => stderr.push(line),
    });
    expect(code).toBe(1);
    expect(stderr.join("\n")).toContain("403");
    expectNoDummy(stderr.join("\n"));
  });

  test("worker-token, token request", async () => {
    mode = "reflect";
    const stderr: string[] = [];
    const code = await runWorkerToken(["rotate", "--agent-id", "a1", "--api-url", apiUrl], {
      env: { [API_HEADERS_ENV]: HEADERS },
      stdout: () => {},
      stderr: (line) => stderr.push(line),
    });
    expect(code).toBe(1);
    expect(stderr.join("\n")).toContain("403");
    expectNoDummy(stderr.join("\n"));
  });

  test("codex-login credential store", async () => {
    mode = "reflect";
    const message = await messageOf(storeCodexOAuth(apiUrl, "k", codexCreds, 0));
    expect(message).toContain("HTTP 403");
    expectNoDummy(message);
  });

  test("codex refreshed-credential store and quarantine", async () => {
    mode = "reflect";
    for (const promise of [
      storeRefreshedCodexOAuth(apiUrl, "k", codexCreds, 0, "owner"),
      quarantineCodexOAuthSlot(apiUrl, "k", 0, "owner"),
    ]) {
      const message = await messageOf(promise);
      expect(message).toContain("HTTP 403");
      expectNoDummy(message);
    }
  });

  test("antigravity credential store", async () => {
    mode = "reflect";
    const creds = {
      token: { access_token: "at", refresh_token: "rt", expiry: "2099-01-01T00:00:00Z" },
    };
    const message = await messageOf(storeAntigravityOAuth(apiUrl, "k", creds as never, 0));
    expect(message).toContain("HTTP 403");
    expectNoDummy(message);
  });
});
