import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { editDbFixture, loadDbFixture } from "../db";
import {
  type ApiClient,
  asRecord,
  asRecords,
  asString,
  expect,
  expectStatus,
  pollUntil,
} from "../http";
import type { FixtureSut, Scenario } from "../run";
import { userOf } from "./platform-helpers";
import { expectRunOk, structured, toolText } from "./script-helpers";

const configReaderRole = "fixture-config-reader";
const kvWriterRole = "fixture-kv-writer";

async function createUser(api: ApiClient, name: string, title?: string) {
  const created = await api("POST", "/api/users", { body: { name, title, status: "active" } });
  expectStatus(created, [200], `create ${name}`);
  return userOf(created.json);
}

async function mintUserToken(api: ApiClient, id: string) {
  const minted = await api("POST", `/api/users/${id}/mcp-tokens`, { body: {} });
  expect(minted.status === 200, `mint user token: ${minted.status}`);
  const body = asRecord(minted.json);
  return {
    apiKey: asString(body.plaintext, "user token"),
    tokenId: asString(asRecord(body.token).id, "user token id"),
  };
}

async function connect(baseUrl: string, apiKey: string) {
  const client = new Client({ name: "rbac-open-transports", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp-user", baseUrl), {
      requestInit: { headers: { Authorization: `Bearer ${apiKey}` } },
    }),
  );
  return client;
}

async function checkRevocation(sut: FixtureSut, targetId: string) {
  const { api, baseUrl } = sut;
  for (const change of ["suspend", "merge", "revoke", "auditor"] as const) {
    const { id } = await createUser(api, `Credential lifecycle: ${change}`);
    const { apiKey, tokenId } = await mintUserToken(api, id);
    const client = await connect(baseUrl, apiKey);
    const call = () => client.callTool({ name: "get-tasks", arguments: {} });
    try {
      const who = await api("GET", "/api/whoami", { apiKey });
      expectStatus(who, [200], `${change}: REST token works before change`);
      expect(asRecord(asRecord(who.json).user).id === id, "REST resolves the token owner");
      const before = await call();
      expect(!before.isError, `${change}: MCP call works before change: ${toolText(before)}`);

      switch (change) {
        case "suspend":
          expectStatus(
            await api("PATCH", `/api/users/${id}`, { body: { status: "suspended" } }),
            [200],
            "suspend the token owner",
          );
          break;
        case "merge":
          expectStatus(
            await api("POST", `/api/users/${targetId}/merge`, { body: { sourceUserId: id } }),
            [202],
            "merge the token owner into another user",
          );
          break;
        case "revoke":
          expectStatus(
            await api("DELETE", `/api/users/${id}/mcp-tokens/${tokenId}`),
            [200],
            "revoke the open connection's token",
          );
          break;
        case "auditor":
          expectStatus(
            await api("PUT", `/api/users/${id}/roles`, { body: { roles: ["viewer", "auditor"] } }),
            [200],
            "grant auditor with the operator key",
          );
          break;
      }

      expectStatus(
        await api("GET", "/api/whoami", { apiKey }),
        [401],
        `${change}: REST refuses the same token`,
      );
      const error: unknown = await call().then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(
        error instanceof StreamableHTTPError && error.code === 401,
        `${change}: the open MCP session receives 401, got ${String(error)}`,
      );
    } finally {
      await client.close();
    }
  }
}

async function checkScriptDemotion(sut: FixtureSut, nonce: string) {
  const { api, baseUrl } = sut;
  const { id } = await createUser(api, "Admin running a script");
  const rolesPath = `/api/users/${id}/roles`;
  expectStatus(await api("PUT", rolesPath, { body: { roles: ["admin"] } }), [200], "grant admin");
  const { apiKey } = await mintUserToken(api, id);
  const namespace = `e2e-rbac-${nonce}`;
  const kv = `/api/kv/_/${namespace}`;
  const source = `export default async function ({ namespace }, ctx) {
    const first = await ctx.swarm.kv_set({ namespace, key: "ready", value: true });
    if (first.status !== 200) throw new Error("ready write refused: " + first.status);
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const signal = await ctx.swarm.kv_get({ namespace, key: "continue" });
      if (signal.status === 200) {
        try {
          await ctx.swarm.script_run({ source: "export default () => 1;" });
          return { admitted: true };
        } catch (error) {
          return { status: error.status, message: error.message };
        }
      }
      if (signal.status !== 404) throw new Error("gate read failed: " + signal.status);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("test never released the script gate");
  }`;

  const client = await connect(baseUrl, apiKey);
  try {
    let completed = "";
    const run = client
      .callTool({ name: "script-run", arguments: { source, args: { namespace } } })
      .then((result) => {
        completed = toolText(result);
        return result;
      });
    const [result] = await Promise.all([
      run,
      (async () => {
        expect(
          await pollUntil(
            async () => {
              expect(!completed, `script completed before the gate: ${completed}`);
              return (await api("GET", `${kv}/ready`)).status === 200;
            },
            10_000,
            50,
          ),
          `running script wrote the ready marker with its admin grant: ${completed}`,
        );
        expectStatus(
          await api("PUT", rolesPath, { body: { roles: ["viewer"], expected: ["admin"] } }),
          [200],
          "remove script.run from the running user",
        );
        expectStatus(
          await api("PUT", `${kv}/continue`, { body: { value: true } }),
          [200],
          "release the running script after demotion",
        );
      })(),
    ]);
    expect(!result.isError, `script call failed: ${toolText(result)}`);
    const output = asRecord(structured(result).data);
    expectRunOk(output, "script reaches the nested run after demotion");
    const nested = asRecord(output.result);
    expect(
      nested.status === 403 &&
        nested.message ===
          "swarm-sdk: script_run failed with 403: Forbidden: admission: missing permission 'script.run'",
      `nested script run refused with current grants: ${JSON.stringify(nested)}`,
    );
  } finally {
    await client.close();
  }
}

async function checkConfigMasking(api: ApiClient, readerId: string, apiKey: string, nonce: string) {
  const key = `E2E_RBAC_SECRET_${nonce.toUpperCase()}`;
  const value = `fixture-value-${nonce}`;
  const saved = await api("PUT", "/api/config", {
    body: { key, value, scope: "global", isSecret: true },
  });
  expect(saved.status === 200, `store the fixture config secret: ${saved.status}`);
  const id = asString(asRecord(saved.json).id, "config id");
  const check = async (reveal: boolean) => {
    for (const path of [
      `/api/config?key=${key}&includeSecrets=true`,
      `/api/config/${id}?includeSecrets=true`,
      `/api/config/resolved?key=${key}&includeSecrets=true`,
    ]) {
      const response = await api("GET", path, { apiKey });
      expect(response.status === 200, `read config at ${path}: ${response.status}`);
      const body = asRecord(response.json);
      const config = Array.isArray(body.configs)
        ? asRecords(body, "configs").find((row) => row.id === id)
        : body;
      expect(
        config?.id === id &&
          config.key === key &&
          config.isSecret === true &&
          config.value === (reveal ? value : "********") &&
          (reveal || !response.text.includes(value)),
        `config at ${path} should be ${reveal ? "visible" : "masked"}`,
      );
    }
  };
  await check(true);
  expectStatus(
    await api("PUT", `/api/users/${readerId}/roles`, {
      body: { roles: ["viewer"], expected: [configReaderRole] },
    }),
    [200],
    "remove config.read.secrets",
  );
  await check(false);
}

async function checkAppKvWrites(api: ApiClient, apiKey: string, writerKey: string, nonce: string) {
  expectStatus(
    await api("PUT", `/api/kv/_/e2e-rbac-${nonce}/ordinary`, {
      apiKey: writerKey,
      body: { value: true },
    }),
    [200],
    "the scoped caller can write ordinary KV",
  );
  const app = await api("POST", "/api/apps", {
    body: {
      name: `App KV writes ${nonce}`,
      definition: {
        models: { note: { columns: { title: { kind: "string" } } } },
        defaultPage: "home",
        pages: { home: { root: "root", elements: { root: { type: "Container", props: {} } } } },
      },
    },
  });
  expectStatus(app, [201], "create an app for KV writes");
  const appId = asString(asRecord(asRecord(app.json).app).id, "app id");
  const rows = `/api/apps/${appId}/models/note/rows`;
  const saved = await api("POST", rows, { body: { values: { title: "Original" } } });
  expectStatus(saved, [201], "create the stored app row");
  const id = asString(asRecord(asRecord(saved.json).row).id, "app row id");
  const namespace = `apps:${appId}`;
  const key = encodeURIComponent(`note/row/${id}`);
  const source = await api("POST", "/api/tasks", {
    body: { task: "App KV namespace fixture", contextKey: namespace, draft: true },
  });
  expectStatus(source, [201], "create a task context for header-based KV resolution");
  const taskId = asString(asRecord(source.json).id, "source task id");
  for (const [path, headers] of [
    [`/api/kv/_/${encodeURIComponent(namespace)}/${key}`, undefined],
    [`/api/kv/${key}`, { "X-Source-Task-ID": taskId }],
  ] as const) {
    const before = await api("GET", path, { apiKey, headers });
    expectStatus(before, [200], "the viewer can read the stored app KV row");
    expect(before.text.includes("Original"), "KV returns the original app row");
    for (const [method, suffix, body] of [
      ["PUT", "", { value: { title: "Refused" } }],
      ["DELETE", "", undefined],
      ["POST", "/incr", { by: 1 }],
    ] as const) {
      const denied = await api(method, path + suffix, { apiKey, headers, body });
      expectStatus(denied, [403], `viewer cannot ${method} ${path}`);
      const reserved = await api(method, path + suffix, { apiKey: writerKey, headers, body });
      expectStatus(reserved, [403], `KV writer cannot ${method} ${path}`);
      expect(
        asRecord(reserved.json).error ===
          "namespace is reserved for swarm apps; use the app row endpoints",
        `expected the app namespace guard for ${method} ${path}: ${reserved.text}`,
      );
    }
    const after = await api("GET", path, { apiKey, headers });
    expectStatus(after, [200], "app KV row remains readable");
    expect(Bun.deepEquals(after.json, before.json), "the refused writes left the KV row intact");
  }
}

async function checkTitle(sut: FixtureSut, adminId: string, nonce: string) {
  const { api, baseUrl } = sut;
  const viewer = await createUser(api, "Viewer with an admin title", "admin");
  const { apiKey } = await mintUserToken(api, viewer.id);
  const who = await api("GET", "/api/whoami", { apiKey });
  expectStatus(who, [200], "resolve the titled viewer");
  const grants = asRecord(asRecord(who.json).grants);
  expect(
    viewer.title === "admin" &&
      grants.grantsAll === false &&
      Bun.deepEquals(grants.roles, ["viewer"]),
    "the profile title is admin and the RBAC grant is viewer",
  );
  for (const [method, path, body] of [
    ["POST", "/api/rbac/roles", { name: `title-${nonce}` }],
    ["POST", "/api/users", { name: "Refused titled viewer create" }],
    ["PUT", `/api/users/${viewer.id}/roles`, { roles: ["admin"] }],
    ["PUT", "/api/config", { scope: "global", key: "E2E_TITLE_WRITE", value: "refused" }],
  ] as const) {
    expectStatus(
      await api(method, path, { apiKey, body }),
      [403],
      `title grants no ${method} ${path} access`,
    );
  }
  const client = await connect(baseUrl, apiKey);
  try {
    const admin = await connect(baseUrl, (await mintUserToken(api, adminId)).apiKey);
    try {
      for (const [name, verb, args] of [
        ["script-search", "script.search", { query: "", limit: 1 }],
        ["script-run", "script.run", { source: "export default () => 1;" }],
      ] as const) {
        const call = { name, arguments: args };
        const allowed = await admin.callTool(call);
        expect(
          !allowed.isError && structured(allowed).success === true,
          `admin can invoke ${name}: ${toolText(allowed)}`,
        );
        if (name === "script-run") {
          expectRunOk(asRecord(structured(allowed).data), "admin script run");
        }
        const denied = await client.callTool(call);
        expect(
          denied.isError &&
            structured(denied).message === `Forbidden: admission: missing permission '${verb}'`,
          `title grants no user MCP ${name} access: ${toolText(denied)}`,
        );
      }
    } finally {
      await admin.close();
    }
  } finally {
    await client.close();
  }
}

export const rbacOpenTransports: Scenario = {
  name: "rbac-open-transports",
  order: 618,
  async run(ctx) {
    const { fixture } = editDbFixture(
      await loadDbFixture("base-db"),
      "scoped-transport-roles",
      (db) => {
        for (const [role, verb] of [
          [configReaderRole, "config.read.secrets"],
          [kvWriterRole, "kv.write.any"],
        ] as const) {
          db.run('INSERT INTO roles (id, name, "isBuiltin", "grantsAll") VALUES (?, ?, 0, 0)', [
            role,
            role,
          ]);
          db.run('INSERT INTO role_permissions ("roleId", verb) VALUES (?, ?)', [role, verb]);
        }
      },
      { migrate: true },
    );
    const sut = await ctx.startFixtureSut(fixture, {
      RBAC_ENABLED: "true",
      RBAC_DEFAULT_ROLE: "viewer",
      SCRIPT_RUN_USER_TOKEN_TTL_MS: "30000",
    });
    try {
      const admin = await createUser(sut.api, "Bootstrap admin");
      const reader = await createUser(sut.api, "Config reader");
      const writer = await createUser(sut.api, "KV writer without app access");
      await checkRevocation(sut, admin.id);
      await checkScriptDemotion(sut, ctx.nonce);
      const scopedToken = async (id: string, role: string, verb: string) => {
        expectStatus(
          await sut.api("PUT", `/api/users/${id}/roles`, { body: { roles: [role] } }),
          [200],
          `assign ${role}`,
        );
        const { apiKey } = await mintUserToken(sut.api, id);
        const who = await sut.api("GET", "/api/whoami", { apiKey });
        expectStatus(who, [200], `resolve ${role}`);
        const grants = asRecord(asRecord(who.json).grants);
        expect(
          grants.grantsAll === false && Bun.deepEquals(grants.verbs, [verb]),
          `${role} only grants ${verb}`,
        );
        return apiKey;
      };
      const readerKey = await scopedToken(reader.id, configReaderRole, "config.read.secrets");
      await checkConfigMasking(sut.api, reader.id, readerKey, ctx.nonce);
      const writerKey = await scopedToken(writer.id, kvWriterRole, "kv.write.any");
      await checkAppKvWrites(sut.api, readerKey, writerKey, ctx.nonce);
      await checkTitle(sut, admin.id, ctx.nonce);
    } finally {
      await sut.stop();
    }
  },
};
