import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { editDbFixture, loadDbFixture, sql } from "../db";
import { type ApiClient, asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario } from "../run";
import { userOf } from "./platform-helpers";
import { toolText } from "./script-helpers";

const EXEC_ONLY_ROLE_ID = "rbac-role-exec-only-e2e";
const EXEC_ONLY_ROLE_NAME = "exec-only-e2e";

async function createUserWithToken(api: ApiClient, name: string, roles: string[]) {
  const created = await api("POST", "/api/users", { body: { name, status: "active" } });
  expectStatus(created, [200], `create ${name}`);
  const id = userOf(created.json).id;
  expectStatus(
    await api("PUT", `/api/users/${id}/roles`, { body: { roles } }),
    [200],
    `assign roles ${roles.join(", ")} to ${name}`,
  );
  const minted = await api("POST", `/api/users/${id}/mcp-tokens`, { body: {} });
  expectStatus(minted, [200], `mint user token for ${name}`);
  return { id, apiKey: asString(asRecord(minted.json).plaintext, "user token") };
}

async function callUserGetTaskDetails(baseUrl: string, apiKey: string, taskId: string) {
  const client = new Client({ name: "agent-swarm-e2e-rbac-can", version: "1.0.0" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp-user", baseUrl), {
        requestInit: { headers: { Authorization: `Bearer ${apiKey}` } },
      }),
    );
    return await client.callTool({ name: "get-task-details", arguments: { taskId } });
  } finally {
    await client.close();
  }
}

export const rbacCanUserRoles: Scenario = {
  name: "rbac-can-user-roles",
  order: 609.8,
  async run(ctx) {
    // Seed a custom role with repo.exec-config.write (admits PUT /api/repos/{id} via alsoAdmits)
    // but without repo.merge-policy.write, so only the handler's can() check can refuse a merge
    // policy change.
    const { fixture } = editDbFixture(
      await loadDbFixture("base-db"),
      "rbac-can-user-roles",
      (db) => {
        db.run('INSERT INTO roles (id, name, "isBuiltin", "grantsAll") VALUES (?, ?, 0, 0)', [
          EXEC_ONLY_ROLE_ID,
          EXEC_ONLY_ROLE_NAME,
        ]);
        db.run('INSERT INTO role_permissions ("roleId", verb) VALUES (?, ?)', [
          EXEC_ONLY_ROLE_ID,
          "repo.exec-config.write",
        ]);
      },
      { migrate: true },
    );

    const enabled = await ctx.startFixtureSut(fixture, {
      RBAC_ENABLED: "true",
      RBAC_DEFAULT_ROLE: "admin",
      RBAC_AUDIT_DISABLED: "false",
    });
    try {
      const { api, baseUrl, db } = enabled;
      const filesRole = `files-only-${ctx.nonce}`;
      const tasksRole = `tasks-view-${ctx.nonce}`;
      const configRole = `config-manage-${ctx.nonce}`;
      expectStatus(
        await api("POST", "/api/rbac/roles", {
          body: { name: filesRole, areas: { files: "view" } },
        }),
        [201],
        "create custom role without task.read.own",
      );
      expectStatus(
        await api("POST", "/api/rbac/roles", {
          body: { name: tasksRole, areas: { "sessions-tasks": "view" } },
        }),
        [201],
        "create custom role with task.read.own",
      );
      expectStatus(
        await api("POST", "/api/rbac/roles", {
          body: { name: configRole, areas: { configuration: "manage" } },
        }),
        [201],
        "create custom role with repo.merge-policy.write",
      );

      // Keep one active admin so test users can freely switch roles without hitting last_admin.
      await createUserWithToken(api, `Admin ${ctx.nonce}`, ["admin"]);

      // 1. MCP handler-level can(): get-task-details is readOnly with no admission verb,
      // so assertOwnsTask -> can("task.read.own") is the only verb gate.
      const alice = await createUserWithToken(api, `Alice ${ctx.nonce}`, ["requester"]);
      const bob = await createUserWithToken(api, `Bob ${ctx.nonce}`, ["requester"]);

      const aliceTaskRes = await api("POST", "/api/tasks", {
        apiKey: alice.apiKey,
        body: { task: `Alice task ${ctx.nonce}` },
      });
      expectStatus(aliceTaskRes, [201], "create Alice's task");
      const aliceTaskId = asString(asRecord(aliceTaskRes.json).id, "Alice task id");

      const bobTaskRes = await api("POST", "/api/tasks", {
        apiKey: bob.apiKey,
        body: { task: `Bob task ${ctx.nonce}` },
      });
      expectStatus(bobTaskRes, [201], "create Bob's task");
      const bobTaskId = asString(asRecord(bobTaskRes.json).id, "Bob task id");

      // Move Alice to a custom role that lacks task.read.own.
      expectStatus(
        await api("PUT", `/api/users/${alice.id}/roles`, { body: { roles: [filesRole] } }),
        [200],
        "move Alice to files-only role",
      );
      const deniedOwn = await callUserGetTaskDetails(baseUrl, alice.apiKey, aliceTaskId);
      expect(
        deniedOwn.isError === true && toolText(deniedOwn).includes("missing permission"),
        `expected can() to refuse get-task-details without task.read.own, got: ${toolText(deniedOwn)}`,
      );

      // Move Alice to a custom role that holds task.read.own: own task passes, Bob's task stays denied.
      expectStatus(
        await api("PUT", `/api/users/${alice.id}/roles`, { body: { roles: [tasksRole] } }),
        [200],
        "move Alice to tasks-view role",
      );
      const allowedOwn = await callUserGetTaskDetails(baseUrl, alice.apiKey, aliceTaskId);
      expect(
        allowedOwn.isError !== true,
        `expected get-task-details to admit role with task.read.own, got: ${toolText(allowedOwn)}`,
      );
      const deniedForeign = await callUserGetTaskDetails(baseUrl, alice.apiKey, bobTaskId);
      expect(
        deniedForeign.isError === true && toolText(deniedForeign).includes("this task is not yours"),
        `expected ownership rule to refuse Bob's task, got: ${toolText(deniedForeign)}`,
      );

      // 2. HTTP handler-level can(): PUT /api/repos/{id} admits repo.exec-config.write via
      // alsoAdmits, then allowMergeRefusal calls can("repo.merge-policy.write").
      const repoRes = await api("POST", "/api/repos", {
        body: {
          name: `rbac-can-repo-${ctx.nonce}`,
          url: `https://example.com/desplega/rbac-can-${ctx.nonce}.git`,
          guidelines: { prChecks: [], mergeChecks: [], review: [], allowMerge: false },
        },
      });
      expectStatus(repoRes, [201], "create repo fixture");
      const repoId = asString(asRecord(repoRes.json).id, "repo id");

      const execOnlyUser = await createUserWithToken(api, `ExecOnly ${ctx.nonce}`, [
        EXEC_ONLY_ROLE_NAME,
      ]);
      const deniedMerge = await api("PUT", `/api/repos/${repoId}`, {
        apiKey: execOnlyUser.apiKey,
        body: { guidelines: { prChecks: [], mergeChecks: [], review: [], allowMerge: true } },
      });
      expectStatus(deniedMerge, [403], "handler can() refuses merge-policy change without verb");
      expect(
        deniedMerge.text.includes("missing permission 'repo.merge-policy.write'"),
        `expected missing permission denial, got: ${deniedMerge.text}`,
      );

      const configUser = await createUserWithToken(api, `ConfigUser ${ctx.nonce}`, [configRole]);
      const allowedMerge = await api("PUT", `/api/repos/${repoId}`, {
        apiKey: configUser.apiKey,
        body: { guidelines: { prChecks: [], mergeChecks: [], review: [], allowMerge: true } },
      });
      expectStatus(allowedMerge, [200], "handler can() admits role holding repo.merge-policy.write");

      // Verify handler-level can() decisions were audited.
      await pollUntil(() => {
        const mcpDeny = db.get<{ total: number | string }>(
          sql`SELECT COUNT(*) AS total FROM permission_audit
              WHERE "principalId" = ${alice.id} AND verb = 'task.read.own' AND decision = 'deny'
                AND source = 'mcp' AND "resourceType" = 'task'`,
        );
        const httpDeny = db.get<{ total: number | string }>(
          sql`SELECT COUNT(*) AS total FROM permission_audit
              WHERE "principalId" = ${execOnlyUser.id} AND verb = 'repo.merge-policy.write' AND decision = 'deny'
                AND source = 'http'`,
        );
        return Number(mcpDeny?.total ?? 0) >= 1 && Number(httpDeny?.total ?? 0) >= 1;
      }, 5_000);
    } finally {
      await enabled.stop();
    }

    // 3. RBAC_ENABLED=false keeps legacy behavior: a user lacking task.read.own still reads
    // their own task, while another user's task remains denied by ownership.
    const disabled = await ctx.startFixtureSut("base-db", {
      RBAC_ENABLED: "false",
      RBAC_DEFAULT_ROLE: "admin",
    });
    try {
      const { api, baseUrl } = disabled;
      const filesRole = `files-only-off-${ctx.nonce}`;
      expectStatus(
        await api("POST", "/api/rbac/roles", {
          body: { name: filesRole, areas: { files: "view" } },
        }),
        [201],
        "create files-only role with RBAC off",
      );
      await createUserWithToken(api, `AdminOff ${ctx.nonce}`, ["admin"]);
      const alice = await createUserWithToken(api, `AliceOff ${ctx.nonce}`, [filesRole]);
      const bob = await createUserWithToken(api, `BobOff ${ctx.nonce}`, ["requester"]);

      const aliceTaskRes = await api("POST", "/api/tasks", {
        apiKey: alice.apiKey,
        body: { task: `Alice legacy task ${ctx.nonce}` },
      });
      expectStatus(aliceTaskRes, [201], "create Alice's task with RBAC off");
      const aliceTaskId = asString(asRecord(aliceTaskRes.json).id, "Alice task id");

      const bobTaskRes = await api("POST", "/api/tasks", {
        apiKey: bob.apiKey,
        body: { task: `Bob legacy task ${ctx.nonce}` },
      });
      expectStatus(bobTaskRes, [201], "create Bob's task with RBAC off");
      const bobTaskId = asString(asRecord(bobTaskRes.json).id, "Bob task id");

      const allowedOwn = await callUserGetTaskDetails(baseUrl, alice.apiKey, aliceTaskId);
      expect(
        allowedOwn.isError !== true,
        `expected RBAC_ENABLED=false to keep legacy allow on own task, got: ${toolText(allowedOwn)}`,
      );
      const deniedForeign = await callUserGetTaskDetails(baseUrl, alice.apiKey, bobTaskId);
      expect(
        deniedForeign.isError === true && toolText(deniedForeign).includes("this task is not yours"),
        `expected RBAC_ENABLED=false to keep ownership denial, got: ${toolText(deniedForeign)}`,
      );
    } finally {
      await disabled.stop();
    }
  },
};
