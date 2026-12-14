/**
 * The commands that send AGENT_SWARM_API_HEADERS, against a local API server that acts
 * like an identity proxy: it redirects or rejects a request, and it can quote the
 * proxy header back in its error body.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { runClaudeManagedSetupFlow } from "../commands/claude-managed-setup";
import { runCodexLogin } from "../commands/codex-login";
import { createUiDevProxy, prepareUiDev, UsageError } from "../commands/ui-dev";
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
// A Bearer credential: a proxy can echo it normalized, or only its token.
const TOKEN = "Dummy7QxToken9";
const BEARER = `Bearer ${TOKEN}`;
const HEADERS = JSON.stringify({ "x-idp-token": DUMMY, "x-idp-authorization": BEARER });

/** Echo forms a proxy can use that substring redaction of the configured value misses. */
const ECHO_FORMS = {
  // Header name and value with changed case and whitespace.
  normalized: (token: string, bearer: string) =>
    `X-IDP-TOKEN: ${token.toUpperCase()} x-idp-authorization:  ${bearer.toLowerCase().replace(" ", "   ")}`,
  // Only the token of the Bearer value.
  "token-only": (_token: string, bearer: string) => `invalid token ${bearer.split(" ")[1]}`,
  // The token split, with other text in between.
  split: (_token: string, bearer: string) => {
    const value = bearer.split(" ")[1] ?? "";
    return `token starts <b>${value.slice(0, 7)}</b> and ends <b>${value.slice(7)}</b>`;
  },
} as const;
type EchoForm = keyof typeof ECHO_FORMS;

type Mode = "ok" | "redirect" | "unauthorized" | "reflect" | `echo-${EchoForm}`;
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
      if (mode.startsWith("echo-")) {
        const echo = ECHO_FORMS[mode.slice(5) as EchoForm](
          token,
          req.headers.get("x-idp-authorization") ?? "",
        );
        return Response.json({ error: `proxy rejected the request: ${echo}` }, { status: 403 });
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

/** Every form of the Bearer credential: raw, case, token-only, encoded, and token halves. */
function expectNoCredential(text: string) {
  expectNoDummy(text);
  const lower = text.toLowerCase();
  for (const form of [
    BEARER,
    TOKEN,
    encodeURIComponent(BEARER),
    DUMMY.toLowerCase(),
    TOKEN.slice(0, 7),
    TOKEN.slice(7),
  ]) {
    expect(lower).not.toContain(form.toLowerCase());
  }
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

/** Each path that shows an upstream error, run against one echoing proxy mode. */
const ERROR_PATHS: Record<string, () => Promise<string>> = {
  "worker-token agent lookup": async () => {
    const out: string[] = [];
    const code = await runWorkerToken(["create", "--name", "w1", "--api-url", apiUrl], {
      env: process.env,
      stdout: (line) => out.push(line),
      stderr: (line) => out.push(line),
    });
    expect(code).toBe(1);
    return out.join("\n");
  },
  "worker-token token request": async () => {
    const out: string[] = [];
    const code = await runWorkerToken(["rotate", "--agent-id", "a1", "--api-url", apiUrl], {
      env: process.env,
      stdout: (line) => out.push(line),
      stderr: (line) => out.push(line),
    });
    expect(code).toBe(1);
    return out.join("\n");
  },
  "codex credential store": () => messageOf(storeCodexOAuth(apiUrl, "k", codexCreds, 0)),
  "codex refreshed-credential store": () =>
    messageOf(storeRefreshedCodexOAuth(apiUrl, "k", codexCreds, 0, "owner")),
  "codex quarantine": () => messageOf(quarantineCodexOAuthSlot(apiUrl, "k", 0, "owner")),
  "antigravity credential store": () =>
    messageOf(
      storeAntigravityOAuth(
        apiUrl,
        "k",
        {
          token: { access_token: "at", refresh_token: "rt", expiry: "2099-01-01T00:00:00Z" },
        } as never,
        0,
      ),
    ),
  "claude-managed-setup config write": () =>
    messageOf(
      runClaudeManagedSetupFlow(
        {
          apiUrl,
          apiKey: "k",
          anthropicApiKey: "ak",
          mcpBaseUrl: "http://127.0.0.1:1",
          agentModel: "claude-sonnet-4-5",
          force: true,
          disableMcp: true,
        },
        {
          client: {
            beta: {
              environments: { create: async () => ({ id: "env-1" }) },
              skills: { list: async function* () {} },
              agents: { create: async () => ({ id: "agent-1" }) },
            },
          } as never,
          loadSkills: async () => [],
          loadSeededSkills: async () => [],
          // The reads pass; the write that stores the IDs gets the echoing proxy.
          log: () => {
            if (mode === "ok") mode = pendingEcho;
          },
        },
      ),
    ),
};
let pendingEcho: Mode = "ok";

describe("status-only errors when the extra headers were sent", () => {
  for (const form of Object.keys(ECHO_FORMS) as EchoForm[]) {
    for (const [path, run] of Object.entries(ERROR_PATHS)) {
      test(`${path}: a proxy echo (${form}) shows only the status`, async () => {
        pendingEcho = `echo-${form}`;
        if (!path.startsWith("claude-managed-setup")) mode = pendingEcho;
        const output = await run();
        expect(output).toContain("403");
        expectNoCredential(output);
      });
    }
  }
});

describe("variable not set: upstream errors are shown as before", () => {
  test("worker-token prints the API error message", async () => {
    delete process.env[API_HEADERS_ENV];
    mode = "unauthorized";
    const out: string[] = [];
    const code = await runWorkerToken(["create", "--name", "w1", "--api-url", apiUrl], {
      env: {},
      stdout: (line) => out.push(line),
      stderr: (line) => out.push(line),
    });
    expect(code).toBe(1);
    expect(out.join("\n")).toBe("Listing agents failed (401): unauthorized");
  });

  test("a store error keeps the upstream body", async () => {
    delete process.env[API_HEADERS_ENV];
    mode = "echo-token-only";
    const message = await messageOf(storeCodexOAuth(apiUrl, "k", codexCreds, 0));
    // No credential was sent, so the proxy has nothing to echo: the body is the API's own.
    expect(message).toBe(
      'Failed to store codex_oauth_0 config: HTTP 403 {"error":"proxy rejected the request: invalid token undefined"}',
    );
  });
});

describe("ui-dev browser proxy", () => {
  const port = 5999;
  function proxy(env: Record<string, string | undefined>) {
    return createUiDevProxy({ apiUrl, uiUrl: "http://127.0.0.1:1", port, config: {}, env });
  }
  const browserRequest = (path: string) =>
    new Request(`http://127.0.0.1:${port}${path}`, {
      headers: { host: `127.0.0.1:${port}`, authorization: "Bearer k" },
    });

  for (const form of Object.keys(ECHO_FORMS) as EchoForm[]) {
    test(`an API error with a proxy echo (${form}) reaches the browser as status only`, async () => {
      mode = `echo-${form}`;
      const res = await proxy(process.env)(browserRequest("/api/agents"));
      expect(res.status).toBe(403);
      const text = await res.text();
      expectNoCredential(text);
      expectNoCredential(JSON.stringify([...res.headers]));
    });
  }

  test("a proxy redirect reaches the browser as status only, without its Location", async () => {
    mode = "redirect";
    const res = await proxy(process.env)(browserRequest("/api/agents"));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBeNull();
  });

  test("a success answer is passed on unchanged", async () => {
    const res = await proxy(process.env)(browserRequest("/api/agents"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  test("variable not set: the API error and the redirect pass through as before", async () => {
    mode = "unauthorized";
    const res = await proxy({})(browserRequest("/api/agents"));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
    mode = "redirect";
    const redirect = await proxy({})(browserRequest("/api/agents"));
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toBe("/login");
  });
});
