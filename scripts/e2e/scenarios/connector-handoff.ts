import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { reloadConfig } from "./platform-helpers";

// Mirrors the agent-swarm.dev connector's handoff from the swarm side:
// discovery → mint a code as the operator → exchange it without auth → the
// same /health + /mcp-user checks the connector runs before it stores a link.
const CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export const connectorHandoff: Scenario = {
  name: "connector-handoff",
  order: 75,
  async run(ctx) {
    const discovery = await ctx.api("GET", "/api/connector/discovery", { apiKey: null });
    expectStatus(discovery, [200], "discovery without auth");
    const discovered = discovery.json as { apiUrl?: unknown; connectUrl?: unknown };
    expect(typeof discovered.apiUrl === "string", "discovery reports apiUrl");
    expect(
      discovered.connectUrl === "https://mcp.agent-swarm.dev/connections",
      `discovery reports the default connect URL, got ${String(discovered.connectUrl)}`,
    );

    const created = await ctx.api("POST", "/api/users", {
      body: { name: `Connector E2E ${ctx.nonce}` },
    });
    expectStatus(created, [200], "create user");
    const userId = (created.json as { user: { id: string } }).user.id;

    expectStatus(
      await ctx.api("POST", `/api/users/${userId}/connector-codes`, { apiKey: null, body: {} }),
      [401],
      "minting a code needs the operator key",
    );
    expectStatus(
      await ctx.api("POST", "/api/users/no-such-user/connector-codes", { body: {} }),
      [404],
      "minting a code for an unknown user",
    );

    // The SUT's own origin is loopback http, which passes for local stacks.
    expectStatus(
      await ctx.api("POST", `/api/users/${userId}/connector-codes`, { body: {} }),
      [201],
      "minting a code for a loopback http swarm",
    );

    let configId: string | undefined;
    const setPublicOrigin = async (value: string) => {
      const config = await ctx.api("PUT", "/api/config", {
        body: { scope: "global", key: "PUBLIC_MCP_BASE_URL", value, isSecret: false },
      });
      expectStatus(config, [200, 201], `set PUBLIC_MCP_BASE_URL=${value}`);
      configId = (config.json as { id?: string }).id;
    };
    try {
      // A non-loopback http origin is one the connector refuses.
      await setPublicOrigin(`http://swarm-${ctx.nonce}.example.com`);
      const refused = await ctx.api("POST", `/api/users/${userId}/connector-codes`, { body: {} });
      expectStatus(refused, [400], "minting a code for a non-https swarm");
      expect(
        String((refused.json as { error?: string }).error).includes("PUBLIC_MCP_BASE_URL"),
        "the non-https error names PUBLIC_MCP_BASE_URL",
      );

      const publicOrigin = `https://swarm-${ctx.nonce}.example.com`;
      await setPublicOrigin(publicOrigin);
      await handoff(ctx, userId, publicOrigin);
    } finally {
      if (configId) {
        expectStatus(
          await ctx.api("DELETE", `/api/config/${configId}`),
          [200],
          "delete public origin",
        );
        // Settle env un-injection before the next scenario reads the origin.
        await reloadConfig(ctx);
      }
    }
  },
};

async function handoff(ctx: ScenarioContext, userId: string, publicOrigin: string) {
  const rediscovered = await ctx.api("GET", "/api/connector/discovery", { apiKey: null });
  expect(
    (rediscovered.json as { apiUrl?: string }).apiUrl === publicOrigin,
    "discovery reports the configured public origin",
  );
  const minted = await ctx.api("POST", `/api/users/${userId}/connector-codes`, {
    body: { label: "ChatGPT connector" },
  });
  expectStatus(minted, [201], "mint connector code");
  const { code, connectUrl, expiresAt } = minted.json as {
    code: string;
    connectUrl: string;
    expiresAt: string;
  };
  expect(CODE_PATTERN.test(code), "code is 43 base64url chars");
  expect(Date.parse(expiresAt) > Date.now(), "code expires in the future");
  const issued = new URL(connectUrl);
  expect(
    issued.origin + issued.pathname === "https://mcp.agent-swarm.dev/connections",
    `connectUrl base, got ${connectUrl}`,
  );
  expect(issued.searchParams.get("code") === code, "connectUrl carries the code");
  expect(
    issued.searchParams.get("swarm") === publicOrigin,
    `connectUrl swarm matches discovery apiUrl, got ${issued.searchParams.get("swarm")}`,
  );

  // The connector posts with no Authorization header.
  const exchanged = await ctx.api("POST", "/api/connector/exchange", {
    apiKey: null,
    body: { code },
  });
  expectStatus(exchanged, [200], "exchange code");
  const result = exchanged.json as { token: string; userId: string; version: string };
  expect(result.token.startsWith("aswt_"), "exchange returns an aswt_ token");
  expect(result.userId === userId, "exchange returns the code's user");
  expect(typeof result.version === "string" && result.version.length > 0, "exchange version");

  const replay = await ctx.api("POST", "/api/connector/exchange", {
    apiKey: null,
    body: { code },
  });
  expectStatus(replay, [404], "replayed code");
  expect(
    (replay.json as { error?: string }).error === "code_invalid",
    "replay answers code_invalid",
  );
  const malformed = await ctx.api("POST", "/api/connector/exchange", {
    apiKey: null,
    body: { code: "not-a-code" },
  });
  expectStatus(malformed, [404], "malformed code");
  expect(
    (malformed.json as { error?: string }).error === "code_invalid",
    "malformed answers code_invalid",
  );

  // The checks the connector's validateLink runs with the new token.
  const health = await ctx.api("GET", "/health", { apiKey: null });
  expectStatus(health, [200], "health");
  expect(
    (health.json as { version?: string }).version === result.version,
    "health and exchange report the same version",
  );
  const whoami = await ctx.api("GET", "/api/whoami", { apiKey: result.token });
  expectStatus(whoami, [200], "whoami with the exchanged token");
  const principal = whoami.json as { kind: string; user: { id: string } | null };
  expect(principal.kind === "user" && principal.user?.id === userId, "token resolves to the user");

  const viewer = await ctx.api("POST", "/api/users", { body: { name: "Studio viewer" } });
  const viewerId = (viewer.json as { user: { id: string } }).user.id;
  expectStatus(
    await ctx.api("PUT", `/api/users/${viewerId}/roles`, { body: { roles: ["viewer"] } }),
    [200],
    "limited pilot user",
  );
  const personal = await ctx.api("POST", `/api/users/${viewerId}/mcp-tokens`, {
    body: { label: "Dashboard sign-in" },
  });
  await checkStudio(ctx, viewerId, (personal.json as { plaintext: string }).plaintext);
  await checkIssuanceBlocked(ctx);

  const client = new Client({ name: "agent-swarm-e2e-connector", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${ctx.baseUrl}/mcp-user`), {
      requestInit: { headers: { Authorization: `Bearer ${result.token}` } },
    }),
  );
  try {
    const { tools } = await client.listTools();
    expect(tools.length > 0, "/mcp-user lists tools for the exchanged token");
    ctx.log(`/mcp-user listed ${tools.length} tools`);
  } finally {
    await client.close();
  }

  // Last: the per-IP exchange limiter (capacity 10) answers 429 with Retry-After.
  let limited = false;
  for (let attempt = 0; attempt < 15 && !limited; attempt++) {
    const response = await ctx.api("POST", "/api/connector/exchange", {
      apiKey: null,
      body: { code: "x".repeat(43) },
    });
    expectStatus(response, [404, 429], "exchange under rate limit");
    limited = response.status === 429;
  }
  expect(limited, "exchange is rate limited per IP");
}

// A Studio session lasts 8 hours. It cannot give itself a longer credential, with full
// grants and with RBAC off.
async function checkIssuanceBlocked(ctx: ScenarioContext) {
  const created = await ctx.api("POST", "/api/users", { body: { name: "Studio admin" } });
  const adminId = (created.json as { user: { id: string } }).user.id;
  expectStatus(
    await ctx.api("PUT", `/api/users/${adminId}/roles`, { body: { roles: ["admin"] } }),
    [200],
    "full-grant pilot user",
  );
  const personal = await ctx.api("POST", `/api/users/${adminId}/mcp-tokens`, {
    body: { label: "Dashboard sign-in" },
  });
  const personalToken = (personal.json as { plaintext: string }).plaintext;
  const code = await ctx.api("POST", "/api/me/connector-codes", {
    apiKey: personalToken,
    body: { client: "hexy" },
  });
  expectStatus(code, [201], "admin authorizes the studio");
  const exchange = await ctx.api("POST", "/api/connector/exchange", {
    apiKey: null,
    body: {
      code: new URL((code.json as { connectUrl: string }).connectUrl).searchParams.get("code"),
    },
  });
  expectStatus(exchange, [200], "exchange the admin studio code");
  const studioToken = (exchange.json as { token: string }).token;

  const issuing: [string, object][] = [
    [`/api/users/${adminId}/mcp-tokens`, { label: "Longer than the session" }],
    [`/api/users/${adminId}/connector-codes`, {}],
    ["/api/invites", { email: `studio-${ctx.nonce}@example.com` }],
    [`/api/agents/${crypto.randomUUID()}/token`, {}],
    ["/api/sessions/tokens", {}],
    ["/api/fs/keys", {}],
    ["/api/fs/continue", {}],
  ];
  const expectBlocked = async (when: string) => {
    for (const [path, body] of issuing) {
      expectStatus(
        await ctx.api("POST", path, { apiKey: studioToken, body }),
        [403],
        `${when}: a studio session cannot call ${path}`,
      );
    }
  };
  await expectBlocked("full grants");
  expectStatus(
    await ctx.api("POST", `/api/users/${adminId}/mcp-tokens`, {
      apiKey: personalToken,
      body: { label: "Control" },
    }),
    [200],
    "the admin's own token can still mint",
  );

  const rbacOff = await ctx.api("PUT", "/api/config", {
    body: { scope: "global", key: "RBAC_ENABLED", value: "false", isSecret: false },
  });
  expectStatus(rbacOff, [200, 201], "turn RBAC off");
  try {
    await reloadConfig(ctx);
    await expectBlocked("RBAC off");
  } finally {
    await ctx.api("DELETE", "/api/config/" + (rbacOff.json as { id: string }).id);
    await reloadConfig(ctx);
  }
}

async function checkStudio(ctx: ScenarioContext, userId: string, token: string) {
  const origin = "https://studio.example";
  const avatar = { type: "url", url: origin + "/h/portrait.png" };
  const before = await ctx.api("GET", "/api/whoami", { apiKey: token });
  expect((before.json as { selfAvatar?: boolean }).selfAvatar === true, "self avatar capability");
  expectStatus(
    await ctx.api("PATCH", "/api/me/avatar", { body: { avatar } }),
    [403],
    "self avatar requires a user bearer",
  );
  expectStatus(
    await ctx.api("PATCH", "/api/me/avatar", {
      apiKey: token,
      body: { avatar, userId: "another" },
    }),
    [400],
    "self avatar rejects identity fields",
  );
  expectStatus(
    await ctx.api("PATCH", "/api/me/avatar", { apiKey: token, body: { avatar } }),
    [200],
    "set own avatar",
  );
  const after = await ctx.api("GET", "/api/whoami", { apiKey: token });
  expect(
    (after.json as { user: { avatar: { url: string } } }).user.avatar.url === avatar.url,
    "own avatar persisted",
  );

  const byDefault = await ctx.api("GET", "/api/connector/discovery", { apiKey: null });
  expect(
    (byDefault.json as { appConnectUrls?: { hexy?: string } }).appConnectUrls?.hexy ===
      "https://hexy.agent-swarm.dev/studio/callback",
    "the hosted studio is the default",
  );

  for (const [key, value] of [
    ["HEXY_STUDIO_URL", "https://hexy.example/path"],
    ["HEXY_STUDIO_URL", "http://hexy.example"],
    ["SWARM_BIND_HOST", "not an address"],
  ]) {
    expectStatus(
      await ctx.api("PUT", "/api/config", {
        body: { scope: "global", key, value, isSecret: false },
      }),
      [400],
      `config rejects ${key}=${value}`,
    );
  }

  const config = await ctx.api("PUT", "/api/config", {
    body: { scope: "global", key: "HEXY_STUDIO_URL", value: origin, isSecret: false },
  });
  expectStatus(config, [200, 201], "configure Hexy Studio");
  try {
    await reloadConfig(ctx);
    const discovery = await ctx.api("GET", "/api/connector/discovery", { apiKey: null });
    const callback = origin + "/studio/callback";
    expect(
      (discovery.json as { appConnectUrls?: { hexy?: string } }).appConnectUrls?.hexy === callback,
      "studio callback advertised",
    );
    expectStatus(
      await ctx.api("POST", "/api/me/connector-codes", {
        apiKey: token,
        body: { client: "hexy", userId: "another" },
      }),
      [400],
      "reject alternate identity",
    );
    const code = await ctx.api("POST", "/api/me/connector-codes", {
      apiKey: token,
      body: { client: "hexy" },
    });
    expectStatus(code, [201], "authorize studio as self");
    const issued = new URL((code.json as { connectUrl: string }).connectUrl);
    expect(issued.origin + issued.pathname === callback, "bound callback");
    const beforeExchange = Date.now();
    const exchange = await ctx.api("POST", "/api/connector/exchange", {
      apiKey: null,
      body: { code: issued.searchParams.get("code") },
    });
    const afterExchange = Date.now();
    expectStatus(exchange, [200], "exchange studio code");
    const studioToken = (exchange.json as { token: string }).token;

    // The session lasts 8 hours from the exchange, and the audit trail names the app.
    const session = await ctx.api("GET", "/api/whoami", { apiKey: studioToken });
    const expiry = Date.parse((session.json as { tokenExpiresAt?: string }).tokenExpiresAt ?? "");
    const eightHours = 8 * 60 * 60_000;
    expect(
      expiry >= beforeExchange + eightHours && expiry <= afterExchange + eightHours,
      `studio token expires 8 hours after the exchange, got ${new Date(expiry).toISOString()}`,
    );
    const events = await ctx.api("GET", `/api/users/${userId}/events?limit=20`);
    expectStatus(events, [200], "read identity events");
    const minted = (
      events.json as { events: { eventType: string; after: { source?: string } | null }[] }
    ).events.filter((event) => event.eventType === "token_minted");
    expect(
      minted[0]?.after?.source === "hexy_studio",
      `the newest token_minted event names hexy_studio, got ${minted[0]?.after?.source}`,
    );
    expectStatus(
      await ctx.api("PATCH", "/api/me/avatar", { apiKey: studioToken, body: { avatar } }),
      [200],
      "studio user can update own avatar",
    );
    expectStatus(
      await ctx.api("POST", "/api/me/connector-codes", {
        apiKey: studioToken,
        body: { client: "hexy" },
      }),
      [403],
      "studio tokens cannot extend their session",
    );
    expectStatus(
      await ctx.api("PATCH", `/api/users/${userId}`, {
        apiKey: studioToken,
        body: { role: "operator" },
      }),
      [403],
      "studio viewer cannot edit administrative fields",
    );

    expect(
      (exchange.json as { userId: string }).userId === userId,
      "token belongs to original user",
    );
  } finally {
    await ctx.api("DELETE", "/api/config/" + (config.json as { id: string }).id);
    await reloadConfig(ctx);
  }
}
