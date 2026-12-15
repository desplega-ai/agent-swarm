import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { editDbFixture, loadDbFixture } from "../db";
import { type ApiClient, asRecord, asString, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import { toolText } from "./script-helpers";

type Probe = [
  verb: string,
  method: string,
  path: string,
  status: number,
  body?: unknown,
  error?: string,
];
type AreaProbe = Probe | [verb: "script.run", method: "MCP"];

const prerequisiteAreas: Record<string, Record<string, "view" | "manage">> = {
  integrations: { "sessions-tasks": "manage" }, // Thread binding follows task creation admission.
  memory: { pages: "view" }, // The memory editor needs a signed-in page session.
};

// Pin the view and baseline grants independently of the server's registry.
const viewVerbs: Record<string, string[]> = {
  "sessions-tasks": ["task.read.own", "session.presence"],
  files: ["fs.join.own", "comb.presence", "objects.read"],
  pages: ["page.launch"],
  apps: ["app.read", "app.use"],
  scripts: ["script.search"],
  "agents-runtime": ["agent_profile.read"],
};
const baselineVerbs = ["favorite.write.own", "checklist.write.own"];

const bindingErrors: Partial<Record<string, string>> = {
  "integration.chat.post": "only a lead or an admin can bind a task to a chat thread",
  "task.slack.thread.bind": "binding a task to a Slack thread needs task.slack.thread.bind",
};

async function userToken(api: ApiClient, userId: string, role: string): Promise<string> {
  const minted = await api("POST", `/api/users/${userId}/mcp-tokens`, { body: {} });
  expectStatus(minted, [200], "mint user token");
  const token = asRecord(minted.json).plaintext;
  expect(typeof token === "string" && token.startsWith("aswt_"), "expected a user token");
  const whoami = await api("GET", "/api/whoami", { apiKey: token });
  expectStatus(whoami, [200], "resolve user token");
  const principal = asRecord(whoami.json);
  const grants = asRecord(principal.grants);
  expect(
    principal.kind === "user" && asRecord(principal.user).id === userId,
    "expected fixture user",
  );
  expect(
    grants.grantsAll === false && JSON.stringify(grants.roles) === JSON.stringify([role]),
    `expected only the ${role} role`,
  );
  return token;
}

async function launchPage(api: ApiClient, pageId: string, apiKey: string) {
  const launch = await api("POST", `/api/pages/${pageId}/launch`, { apiKey });
  expectStatus(launch, [204], "launch a signed-in page session");
  const cookie = asString(launch.headers.getSetCookie()[0]?.split(";")[0], "page session cookie");
  return { apiKey: null, headers: { Cookie: cookie, "X-Swarm-Page-Id": pageId } };
}

async function runMissingScript(baseUrl: string, apiKey: string, name: string) {
  const client = new Client({ name: "agent-swarm-e2e-rbac-areas", version: "1.0.0" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp-user", baseUrl), {
        requestInit: { headers: { Authorization: `Bearer ${apiKey}` } },
      }),
    );
    return await client.callTool({ name: "script-run", arguments: { name } });
  } finally {
    await client.close();
  }
}

// The runner cannot import server code. These cases pin the Manage grants and public routes.
function areaProbes(missing: string, agentId: string, nonce: string): Record<string, AreaProbe[]> {
  return {
    "sessions-tasks": [
      ["task.create.own", "POST", "/api/tasks", 201, { task: "RBAC area admission probe" }],
      ["task.steer.own", "POST", "/api/tasks/:task/steer", 400, {}],
      ["task.action.own", "PATCH", "/api/tasks/:task/title", 200, { title: "RBAC area test" }],
      ["task.fs.mutate", "POST", "/api/session-moves", 400, {}],
      ["session.share", "PUT", "/api/sessions/:task/shares", 200, { everyone: "none", users: [] }],
      [
        "task.progress.write",
        "POST",
        "/api/tasks/:task/progress",
        200,
        { progress: "RBAC area test" },
      ],
      ["task.cancel.own", "POST", "/api/tasks/:task/cancel", 200],
    ],
    files: [["objects.write", "POST", `/api/objects/${missing}/sheet-ops`, 400, {}]],
    apps: [["app.manage", "DELETE", `/api/apps/${missing}`, 404]],
    automations: [
      ["workflow.trigger", "POST", `/api/workflows/${missing}/trigger`, 404, {}],
      ["workflow.run.event", "POST", `/api/workflow-runs/${missing}/events`, 400, {}],
      ["schedule.run.any", "POST", `/api/schedules/${missing}/run`, 404],
    ],
    approvals: [
      ["approval.respond", "POST", `/api/approval-requests/${missing}/respond`, 400, {}],
      ["approval.cancel.any", "POST", `/api/approval-requests/${missing}/cancel`, 404, {}],
      ["improvement.submit", "POST", "/api/improvements", 400, {}],
      [
        "improvement.approve",
        "POST",
        `/api/improvements/${missing}/approve`,
        404,
        { email: "approver@example.com" },
      ],
    ],
    integrations: [
      [
        "integration.chat.manage",
        "POST",
        "/api/integrations/chat/telegram/register-webhook",
        400,
        {},
      ],
      [
        "integration.chat.post",
        "POST",
        "/api/tasks",
        201,
        { task: "RBAC chat binding", contextKey: `task:chat-sdk:telegram:rbac-${nonce}` },
      ],
      [
        "task.slack.thread.bind",
        "POST",
        "/api/tasks",
        201,
        {
          task: "RBAC Slack binding",
          slackChannelId: `C0E2E${nonce}`,
          slackThreadTs: "1700000000.000100",
        },
      ],
      ["mcp-server.delete.any", "DELETE", `/api/mcp-servers/${missing}`, 404],
      ["mcp-server.install.any", "POST", `/api/mcp-servers/${missing}/install`, 404, { agentId }],
      ["mcp-server.uninstall.any", "DELETE", `/api/mcp-servers/${missing}/install/${agentId}`, 200],
      ["mcp-oauth.authorize.any", "GET", `/api/mcp-oauth/${missing}/authorize-url`, 404],
      ["mcp-oauth.manage", "POST", `/api/mcp-oauth/${missing}/refresh`, 404, {}],
      ["script-connection.manage", "DELETE", `/api/script-connections/${missing}`, 404],
      ["oauth-app.manage", "POST", "/api/oauth-apps", 400, {}],
      ["oauth-authorization.manage", "DELETE", `/api/oauth-authorizations/${missing}`, 404],
    ],
    "agents-runtime": [
      ["agent_profile.write", "PATCH", `/api/agent-profiles/${missing}`, 404, { revision: 1 }],
      [
        "agent.profile.update.any",
        "PUT",
        `/api/agents/${missing}/name`,
        404,
        { name: "RBAC area test" },
      ],
      [
        "agent.lifecycle.manage",
        "POST",
        `/api/agents/${missing}/delete`,
        404,
        { reason: "RBAC area test" },
      ],
      ["runtime_pool.write", "DELETE", `/api/runtime-pools/${missing}`, 404],
      [
        "runtime_pool.bind",
        "POST",
        `/api/runtime-pools/${missing}/agents`,
        404,
        { name: "RBAC area test" },
      ],
      ["runtime_controller.write", "DELETE", `/api/runtime-controllers/${missing}`, 404],
    ],
    skills: [
      ["skill.create.swarm", "POST", "/api/skills", 400, {}],
      ["skill.install.any", "POST", `/api/skills/${missing}/install`, 404, { agentId }],
      ["skill.install.global", "POST", "/api/skills/install-remote", 400, {}],
      ["skill.uninstall.any", "DELETE", `/api/skills/${missing}/install/${agentId}`, 200],
      ["skill.update.any", "PUT", `/api/skills/${missing}`, 404, {}],
      ["skill.delete.any", "DELETE", `/api/skills/${missing}`, 404],
    ],
    scripts: [
      ["script.run", "MCP"],
      ["script.run.durable", "POST", "/api/script-runs", 400, {}],
      ["script.run.cancel", "DELETE", `/api/script-runs/${missing}`, 404],
      ["script.api.create", "POST", `/api/scripts/${missing}/apis`, 404, {}],
      ["script.api.update", "PATCH", `/api/scripts/${missing}/apis/${missing}`, 404, {}],
      ["script.api.rotate", "POST", `/api/scripts/${missing}/apis/${missing}/rotate`, 404],
      ["script.api.delete", "DELETE", `/api/scripts/${missing}/apis/${missing}`, 404],
    ],
    memory: [
      ["memory.delete.any", "DELETE", `/api/memory/${missing}`, 404],
      ["memory.reembed", "POST", "/api/memory/re-embed", 202, { agentId: missing }],
      [
        "memory.write.consolidated",
        "POST",
        "/api/memory/index",
        202,
        {
          agentId,
          content: "RBAC area test",
          name: "RBAC area test",
          scope: "agent",
          source: "manual",
          sourcePath: `/workspace/rbac-${nonce}/notes.md`,
        },
      ],
      [
        "memory.edit.any",
        "POST",
        "/@swarm/api/memory/edit",
        200,
        { content: "Updated RBAC area test", intent: "test user admission" },
      ],
    ],
    // Run after the memory role uses the page session.
    pages: [
      ["page.delete.any", "DELETE", "/api/pages/:page", 204],
      ["design-system.write", "PUT", "/api/design-system", 200, {}],
    ],
    configuration: [
      ["heartbeat.trigger", "POST", "/api/heartbeat/checklist", 200],
      ["prompt-template.write", "PUT", "/api/prompt-templates", 400, {}],
      ["repo.merge-policy.write", "POST", "/api/repos", 400, {}],
      ["repo.delete", "DELETE", `/api/repos/${missing}`, 404],
    ],
    "usage-budgets": [["budget.write", "DELETE", `/api/budgets/user/${missing}`, 404]],
  };
}

export const rbacAreaLevels: Scenario = {
  name: "rbac-area-levels",
  order: 606,
  async run(ctx) {
    const base = await loadDbFixture("base-db");
    const agentId = String(base.meta.agentId);
    const missing = crypto.randomUUID();
    const probesByArea = areaProbes(missing, agentId, ctx.nonce);
    const deniedProbes: Probe[] = [
      [
        "models.catalog.write",
        "POST",
        "/api/models-catalog/refresh",
        403,
        {},
        "requires the lead agent or an operator",
      ],
      [
        "models.harness-support.write",
        "PUT",
        "/api/models-catalog/harness-support",
        403,
        { harness: "codex", cliVersion: "0.0.1", modelId: "rbac-area-test", status: "ok" },
        "requires a registered agent or an operator",
      ],
      [
        "models.profiles.write",
        "POST",
        "/api/model-profiles",
        403,
        { name: "rbac-area-test", harness: "codex", model: "rbac-area-test" },
        "requires the operator",
      ],
      [
        "mcp-server.create.swarm",
        "POST",
        "/api/mcp-servers",
        403,
        {
          name: `rbac-denied-${ctx.nonce}`,
          transport: "stdio",
          command: "true",
        },
        "requires lead agent",
      ],
      [
        "mcp-server.update.any",
        "PUT",
        "/api/mcp-servers/:mcp",
        403,
        { description: "probe" },
        "requires lead agent or resource owner",
      ],
      [
        "mcp-server.stdio.write",
        "PUT",
        "/api/mcp-servers/:mcp",
        403,
        { command: "true" },
        "requires lead agent or resource owner",
      ],
      [
        "script-connection.invoke",
        "POST",
        `/api/script-connections/${missing}/sql-query`,
        400,
        { sql: "SELECT 1" },
        "X-Agent-ID required for script connection MCP proxy",
      ],
      [
        "script.global.write",
        "POST",
        "/api/scripts/upsert",
        400,
        {
          name: "rbac-area-test",
          source: "export default () => null",
          scope: "global",
        },
        "X-Agent-ID required for scripts API",
      ],
      [
        "script.global.delete",
        "DELETE",
        `/api/scripts/${missing}?scope=global`,
        400,
        undefined,
        "X-Agent-ID required for scripts API",
      ],
    ];
    // Admin only now: no area grants it. A role stored with it before migration 406 loses it
    // on upgrade, so the route (which also admits it) refuses that role at admission.
    const repoExec: Probe = [
      "repo.exec-config.write",
      "PUT",
      `/api/repos/${missing}`,
      403,
      { clonePath: "/repo" },
      "missing permission 'repo.merge-policy.write'",
    ];
    const specialRoles: [string, AreaProbe[], string[]?][] = [
      // Stored before the upgrade with only the now admin-only verb.
      ["repo-exec-config-upgraded", [repoExec]],
      ["handler-denials", deniedProbes],
      ["task-creator", [], ["task.create.own"]],
    ];
    const { fixture: db, result: users } = editDbFixture(base, "rbac-area-levels", (db) => {
      const now = new Date().toISOString();
      return specialRoles.map(([area, probes, extraVerbs = []]) => {
        const role = `e2e-${area}-${ctx.nonce}`;
        const userId: string = crypto.randomUUID();
        db.run("INSERT INTO roles (id, name) VALUES (?, ?)", [role, role]);
        for (const verb of [...probes.map(([verb]) => verb), ...extraVerbs]) {
          db.run('INSERT INTO role_permissions ("roleId", verb) VALUES (?, ?)', [role, verb]);
        }
        db.run('INSERT INTO users (id, name, "createdAt", "lastUpdatedAt") VALUES (?, ?, ?, ?)', [
          userId,
          role,
          now,
          now,
        ]);
        db.run('DELETE FROM principal_roles WHERE "principalType" = ? AND "principalId" = ?', [
          "user",
          userId,
        ]);
        db.run(
          'INSERT INTO principal_roles ("principalType", "principalId", "roleId") VALUES (?, ?, ?)',
          ["user", userId, role],
        );
        return { area, role, userId, probes };
      });
    });
    const fixture = await ctx.startFixtureSut(db, {
      ...ctx.llm.env,
      RBAC_ENABLED: "true",
      RUNTIME_POOLS_ENABLED: "true",
    });
    const { api, baseUrl } = fixture;
    try {
      expectStatus(
        await api("POST", "/api/users", { body: { name: `Admin ${ctx.nonce}` } }),
        [200],
        "keep an admin in the fixture",
      );
      const viewer = await api("POST", "/api/users", { body: { name: `Viewer ${ctx.nonce}` } });
      expectStatus(viewer, [200], "create viewer user");
      const viewerId = String(asRecord(asRecord(viewer.json).user).id);
      expectStatus(
        await api("PUT", `/api/users/${viewerId}/roles`, { body: { roles: ["viewer"] } }),
        [200],
        "assign viewer role",
      );
      const viewerToken = await userToken(api, viewerId, "viewer");
      const taskCreator = users.find(({ area }) => area === "task-creator");
      expect(taskCreator, "expected the thread binding control user");
      const taskCreatorToken = await userToken(api, taskCreator.userId, taskCreator.role);

      const page = await api("POST", "/api/pages", {
        agentId,
        body: {
          title: "RBAC area test",
          contentType: "text/html",
          body: "<p>RBAC area test</p>",
          authMode: "authed",
        },
      });
      expectStatus(page, [201], "create an agent-owned page");
      const pageId = String(asRecord(page.json).id);

      const mcp = await api("POST", "/api/mcp-servers", {
        body: { name: `rbac-stdio-${ctx.nonce}`, transport: "stdio", command: "true" },
      });
      expectStatus(mcp, [201], "create an MCP server to test owner checks");
      const mcpId = String(asRecord(asRecord(mcp.json).server).id);

      for (const [area, probes] of Object.entries(probesByArea)) {
        const role = `e2e-${area}-${ctx.nonce}`;
        const prerequisites = prerequisiteAreas[area] ?? {};
        const created = await api("POST", "/api/rbac/roles", {
          body: { name: role, areas: { [area]: "manage", ...prerequisites } },
        });
        expectStatus(created, [201], `create ${area} role from levels`);
        const expected = new Set([
          ...baselineVerbs,
          ...(viewVerbs[area] ?? []),
          ...probes.map(([verb]) => verb),
        ]);
        for (const [requiredArea, level] of Object.entries(prerequisites)) {
          for (const verb of viewVerbs[requiredArea] ?? []) expected.add(verb);
          if (level === "manage") {
            for (const [verb] of probesByArea[requiredArea] ?? []) expected.add(verb);
          }
        }
        const verbs = asRecord(created.json).verbs;
        if (area === "configuration") {
          const sections = asRecord(created.json).sections;
          expect(
            Array.isArray(sections) &&
              sections.includes("configuration") &&
              !sections.includes("debug"),
            `Configuration lists no Debug page: ${JSON.stringify(sections)}`,
          );
          expect(
            Array.isArray(verbs) &&
              !verbs.includes("config.write.any") &&
              !verbs.includes("config.delete.any"),
            "Configuration Manage excludes both swarm config write verbs",
          );
          for (const verb of ["repo.exec-config.write", "extension.write", "extension.activate"]) {
            expect(
              Array.isArray(verbs) && !verbs.includes(verb),
              `Configuration Manage excludes ${verb}: it runs code on workers or in the API`,
            );
          }
          expect(
            Array.isArray(verbs) && !verbs.includes("models.groups.write"),
            "Configuration Manage excludes models.groups.write: Settings > Models is admin only",
          );
        }
        if (area === "agents-runtime") {
          expect(
            Array.isArray(verbs) && !verbs.includes("agent.setup-script.write"),
            "Agents Manage excludes the setup script write verb",
          );
        }
        expect(
          Array.isArray(verbs) &&
            JSON.stringify([...verbs].sort()) === JSON.stringify([...expected].sort()),
          `${area} grants differ from the expected area and prerequisite verbs: ${JSON.stringify(verbs)}`,
        );
        const user = await api("POST", "/api/users", { body: { name: role } });
        expectStatus(user, [200], `create ${area} role holder`);
        const userId = String(asRecord(asRecord(user.json).user).id);
        expectStatus(
          await api("PUT", `/api/users/${userId}/roles`, { body: { roles: [role] } }),
          [200],
          `assign ${area} role`,
        );
        users.push({ area, role, userId, probes });
      }

      for (const { area, role, userId, probes } of users) {
        if (probes.length === 0) continue;
        const apiKey = await userToken(api, userId, role);
        if (area === "configuration") {
          const body = { scope: "global", key: "RBAC_ENABLED", value: "true", exportToEnv: false };
          const config = await api("PUT", "/api/config", { body });
          expectStatus(config, [200], "operator stores the RBAC setting");
          const configId = asString(asRecord(config.json).id, "RBAC config id");
          const disabled = await api("PUT", "/api/config", {
            apiKey,
            body: { ...body, value: "false" },
          });
          expectStatus(disabled, [403], "Configuration Manage cannot disable RBAC");
          expect(
            asRecord(disabled.json).error ===
              "Forbidden: admission: missing permission 'config.write.any'",
            "the RBAC config write fails at admission",
          );
          const deleted = await api("DELETE", `/api/config/${configId}`, { apiKey });
          expectStatus(deleted, [403], "Configuration Manage cannot delete the RBAC setting");
          expect(
            asRecord(deleted.json).error ===
              "Forbidden: admission: missing permission 'config.delete.any'",
            "the RBAC config delete fails at admission",
          );
          const group = await api("POST", "/api/model-groups", { apiKey, body: {} });
          expectStatus(group, [403], "Configuration Manage cannot write model groups");
          expect(
            asRecord(group.json).error ===
              "Forbidden: admission: missing permission 'models.groups.write'",
            "the model group write fails at admission",
          );
          const scoped = await api("POST", "/api/tasks", {
            apiKey,
            body: { task: "RBAC control" },
          });
          expectStatus(scoped, [403], "RBAC still refuses a scoped request");
          expect(
            asRecord(scoped.json).error ===
              "Forbidden: admission: missing permission 'task.create.own'",
            "task creation still fails at RBAC admission",
          );

          // The merge policy admits the repo routes, but a url, clonePath or hooks change
          // needs the admin-only verb: workers clone the url and run the hook install.
          const repo = await api("POST", "/api/repos", {
            body: {
              url: `https://github.com/rbac-area/${ctx.nonce}`,
              name: `rbac-area-${ctx.nonce}`,
            },
          });
          expectStatus(repo, [201], "the operator creates a repo");
          const repoPath = `/api/repos/${asString(asRecord(repo.json).id, "repo id")}`;
          // An unchanged value passes: flip the stored hooks setting.
          const hooksOn = asRecord(asRecord(repo.json).hooks).enabled === true;
          const execMessage =
            "Forbidden: changing a repo's url, clonePath or hooks needs 'repo.exec-config.write'.";
          for (const [label, change] of [
            ["url", { url: `https://github.com/rbac-area/${ctx.nonce}-other` }],
            ["clonePath", { clonePath: `/tmp/rbac-area-${ctx.nonce}` }],
            ["hooks", { hooks: { enabled: !hooksOn } }],
          ] as const) {
            const refused = await api("PUT", repoPath, { apiKey, body: change });
            expectStatus(refused, [403], `Configuration Manage cannot change the repo ${label}`);
            expect(asRecord(refused.json).error === execMessage, `repo ${label}: ${refused.text}`);
          }
          const hooked = await api("POST", "/api/repos", {
            apiKey,
            body: {
              url: `https://github.com/rbac-area/${ctx.nonce}-hooked`,
              name: `rbac-area-${ctx.nonce}-hooked`,
              hooks: { enabled: true },
            },
          });
          expectStatus(hooked, [403], "Configuration Manage cannot create a repo with hooks");
          const plain = await api("POST", "/api/repos", {
            apiKey,
            body: {
              url: `https://github.com/rbac-area/${ctx.nonce}-plain`,
              name: `rbac-area-${ctx.nonce}-plain`,
            },
          });
          expectStatus(plain, [403], "Configuration Manage cannot pick a url and clone path");
          expect(asRecord(plain.json).error === execMessage, `repo create: ${plain.text}`);
          expectStatus(await api("DELETE", repoPath), [200], "remove the test repo");

          for (const [verb, method, path, body] of [
            ["extension.write", "POST", "/api/extensions/install", { template: "rbac-area" }],
            ["extension.activate", "POST", `/api/extensions/${missing}/disable`, undefined],
          ] as const) {
            const refused = await api(method, path, { apiKey, body });
            expectStatus(refused, [403], `Configuration Manage cannot use ${verb}`);
            expect(
              asRecord(refused.json).error === `Forbidden: admission: missing permission '${verb}'`,
              `${verb} fails at admission: ${refused.text}`,
            );
          }
        }
        if (area === "agents-runtime") {
          expectStatus(
            await api("GET", "/api/agent-profiles", { apiKey }),
            [200],
            "Agents Manage includes access to reusable profiles",
          );
          // A worker runs the setup script as bash at boot: Agents Manage edits the
          // profile, but only an admin changes the script.
          const profile = `/api/agents/${agentId}/profile`;
          const setupScript = async () => {
            const agent = await api("GET", `/api/agents/${agentId}`);
            expectStatus(agent, [200], "read the agent setup script");
            return asRecord(agent.json).setupScript ?? null;
          };
          const original = await setupScript();
          const stored = `echo rbac-stored-${ctx.nonce}`;
          expectStatus(
            await api("PUT", profile, { body: { setupScript: stored } }),
            [200],
            "the operator writes a setup script",
          );
          const denied = await api("PUT", profile, {
            apiKey,
            body: { setupScript: `echo rbac-denied-${ctx.nonce}` },
          });
          expectStatus(denied, [403], "Agents Manage cannot change the setup script");
          expect(
            asRecord(denied.json).error ===
              "Forbidden: writing a setup script needs 'agent.setup-script.write'",
            `setup script refusal names the verb: ${denied.text}`,
          );
          const unchanged = await api("PUT", profile, {
            apiKey,
            body: { setupScript: stored, description: `RBAC area test ${ctx.nonce}` },
          });
          expectStatus(unchanged, [200], "Agents Manage resends the same setup script");
          expect((await setupScript()) === stored, "the refused write left the script as it was");
          // A resent script is not written, so it cannot undo an admin edit made in between.
          for (let round = 0; round < 5; round++) {
            const edited = `echo rbac-race-${round}-${ctx.nonce}`;
            const before = await setupScript();
            const [byOperator, resent] = await Promise.all([
              api("PUT", profile, { body: { setupScript: edited } }),
              api("PUT", profile, {
                apiKey,
                body: { setupScript: before ?? "", description: `RBAC race ${round}` },
              }),
            ]);
            expectStatus(byOperator, [200], `round ${round}: the operator edits the script`);
            expectStatus(resent, [200, 403], `round ${round}: the resent script`);
            expect((await setupScript()) === edited, `round ${round}: the operator edit stays`);
          }

          const admin = await api("POST", "/api/users", {
            body: { name: `Setup script admin ${ctx.nonce}` },
          });
          expectStatus(admin, [200], "create an admin for the setup script write");
          const adminId = String(asRecord(asRecord(admin.json).user).id);
          expectStatus(
            await api("PUT", `/api/users/${adminId}/roles`, { body: { roles: ["admin"] } }),
            [200],
            "assign the admin role",
          );
          const adminToken = await api("POST", `/api/users/${adminId}/mcp-tokens`, { body: {} });
          expectStatus(adminToken, [200], "mint an admin token");
          const adminKey = asString(asRecord(adminToken.json).plaintext, "admin token");
          const byAdmin = `echo rbac-admin-${ctx.nonce}`;
          expectStatus(
            await api("PUT", profile, { apiKey: adminKey, body: { setupScript: byAdmin } }),
            [200],
            "an admin changes the setup script",
          );
          expect((await setupScript()) === byAdmin, "the admin write landed");
          expectStatus(
            await api("PUT", profile, { body: { setupScript: original ?? "" } }),
            [200],
            "restore the setup script",
          );
          // People cannot be deleted: leave the extra admin without admin rights.
          expectStatus(
            await api("PUT", `/api/users/${adminId}/roles`, { body: { roles: ["viewer"] } }),
            [200],
            "demote the setup script admin",
          );
        }
        let taskId: string = missing;
        let memoryId: string = missing;
        for (const probe of probes) {
          if (probe.length === 2) {
            const name = `rbac-missing-${ctx.nonce}`;
            const missingPermission = "missing permission 'script.run'";
            const result = await runMissingScript(baseUrl, apiKey, name);
            const resultText = toolText(result);
            expect(
              result.isError &&
                resultText.includes("Script not found") &&
                !resultText.includes(missingPermission),
              `script manager must reach the missing script lookup: ${resultText}`,
            );
            const denied = await runMissingScript(baseUrl, viewerToken, name);
            const deniedText = toolText(denied);
            expect(
              denied.isError && deniedText.includes(missingPermission),
              `viewer script-run must fail at admission: ${deniedText}`,
            );
            continue;
          }
          const [verb, method, pattern, status, probeBody, error] = probe;
          const path = pattern
            .replace(":task", taskId)
            .replace(":page", pageId)
            .replace(":mcp", mcpId);
          const label = `${area} (${verb}) ${method} ${path}`;
          const pageEdit = verb === "memory.edit.any";
          const body = pageEdit ? { ...asRecord(probeBody), memoryId } : probeBody;
          const caller = pageEdit ? await launchPage(api, pageId, apiKey) : { apiKey };
          const response = await api(method, path, { ...caller, body });
          expectStatus(response, [status], label);
          if (verb === "task.create.own") taskId = String(asRecord(response.json).id);
          if (verb === "task.progress.write") {
            expect(asRecord(response.json).success === true, "task progress update succeeded");
          }
          if (verb === "memory.write.consolidated") {
            const indexed = asRecord(response.json);
            const ids = indexed.memoryIds;
            expect(
              indexed.queued === true && Array.isArray(ids) && ids.length === 1,
              "indexed one memory",
            );
            memoryId = asString(ids[0], "indexed memory id");
            const consolidated = await api(method, path, {
              apiKey,
              body: { ...asRecord(body), sourcePath: `/longterm/company-story/rbac-${ctx.nonce}` },
            });
            expectStatus(consolidated, [403], "memory manager cannot write a consolidated key");
            expect(
              consolidated.text.includes("under a lead-only path"),
              "expected the key guard's refusal",
            );
          }
          if (pageEdit) {
            const edit = asRecord(response.json);
            const memory = asRecord(edit.memory);
            expect(
              edit.changed === true &&
                memory.id === memoryId &&
                memory.agentId === agentId &&
                memory.content === asRecord(body).content,
              "the signed-in memory manager edited the page agent's memory",
            );
          }

          if (error) {
            const message = asRecord(response.json).error;
            expect(
              typeof message === "string" && message.includes(error),
              `${label} must refuse the user with "${error}"`,
            );
            continue;
          }

          const bindingError = bindingErrors[verb];
          if (bindingError) {
            const task = asRecord(response.json);
            for (const [field, value] of Object.entries(asRecord(body))) {
              expect(task[field] === value, `${label} must store ${field}`);
            }
            const denied = await api(method, path, { apiKey: taskCreatorToken, body });
            expectStatus(denied, [403], `task creator control for ${label}`);
            expect(
              denied.text.includes(bindingError),
              `${label} must fail the binding check: ${denied.text}`,
            );
            continue;
          }

          const viewerCaller = pageEdit
            ? await launchPage(api, pageId, viewerToken)
            : { apiKey: viewerToken };
          const denied = await api(method, path, { ...viewerCaller, body });
          expectStatus(denied, [403], `viewer control for ${label}`);
          expect(
            asRecord(denied.json).error === `Forbidden: admission: missing permission '${verb}'`,
            `viewer control for ${label} must fail at admission`,
          );
          if (verb === "page.delete.any") {
            expectStatus(await api("GET", path), [404], "the manager deleted the agent-owned page");
          }
        }
      }
    } finally {
      await fixture.stop();
    }

    // Debug is admin-only. A Configuration role stored while the area still
    // listed Debug loses the page when it is served, without a migration.
    const debugRole = `e2e-config-debug-${ctx.nonce}`;
    // Configuration Manage whose only page was Debug: no page is left.
    const debugOnlyRole = `e2e-config-debug-only-${ctx.nonce}`;
    const debugUserId: string = crypto.randomUUID();
    const { fixture: debugDb } = editDbFixture(
      base,
      "rbac-area-levels-debug",
      (db) => {
        const now = new Date().toISOString();
        db.run("INSERT INTO roles (id, name, sections) VALUES (?, ?, ?)", [
          debugRole,
          debugRole,
          JSON.stringify(["configuration", "debug"]),
        ]);
        db.run("INSERT INTO roles (id, name, sections) VALUES (?, ?, ?)", [
          debugOnlyRole,
          debugOnlyRole,
          JSON.stringify(["debug"]),
        ]);
        db.run('INSERT INTO role_permissions ("roleId", verb) VALUES (?, ?)', [
          debugOnlyRole,
          "heartbeat.trigger",
        ]);
        db.run('INSERT INTO users (id, name, "createdAt", "lastUpdatedAt") VALUES (?, ?, ?, ?)', [
          debugUserId,
          debugRole,
          now,
          now,
        ]);
        db.run('DELETE FROM principal_roles WHERE "principalType" = ? AND "principalId" = ?', [
          "user",
          debugUserId,
        ]);
        db.run(
          'INSERT INTO principal_roles ("principalType", "principalId", "roleId") VALUES (?, ?, ?)',
          ["user", debugUserId, debugRole],
        );
      },
      { migrate: true },
    );
    const debugSut = await ctx.startFixtureSut(debugDb, { RBAC_ENABLED: "true" });
    try {
      const { api } = debugSut;
      const debugToken = await userToken(api, debugUserId, debugRole);
      const debugGrants = asRecord(
        asRecord((await api("GET", "/api/whoami", { apiKey: debugToken })).json).grants,
      );
      expect(
        JSON.stringify(debugGrants.sections) === JSON.stringify(["configuration"]),
        `whoami drops the stored Debug page: ${JSON.stringify(debugGrants.sections)}`,
      );
      const catalog = await api("GET", "/api/rbac/roles");
      expectStatus(catalog, [200], "list roles");
      const catalogRoles = asRecord(catalog.json).roles;
      const storedDebug = Array.isArray(catalogRoles)
        ? catalogRoles.map(asRecord).find((role) => role.name === debugRole)
        : undefined;
      expect(
        JSON.stringify(storedDebug?.sections) === JSON.stringify(["configuration"]),
        `the role catalog drops the stored Debug page: ${JSON.stringify(storedDebug?.sections)}`,
      );
      const catalogAreas = asRecord(catalog.json).areas;
      expect(
        Array.isArray(catalogAreas) &&
          catalogAreas.every((area) => !JSON.stringify(asRecord(area).pages).includes('"debug"')),
        "no area lists the Debug page",
      );

      // A fresh read of the Debug-only role is what an editor sends back as
      // `expected`: a description save with it must not answer 409.
      const debugOnly = Array.isArray(catalogRoles)
        ? catalogRoles.map(asRecord).find((role) => role.name === debugOnlyRole)
        : undefined;
      expect(
        JSON.stringify(debugOnly?.sections) === "[]" &&
          asRecord(debugOnly?.areas).configuration === "manage",
        `the Debug-only role keeps Configuration Manage with no page: ${JSON.stringify(debugOnly)}`,
      );
      const described = await api("PATCH", `/api/rbac/roles/${debugOnlyRole}`, {
        body: {
          description: "Kept after Debug became admin-only",
          expected: { areas: debugOnly?.areas, sections: debugOnly?.sections },
        },
      });
      expectStatus(described, [200], "save a description against a fresh read");
      expect(
        asRecord(described.json).description === "Kept after Debug became admin-only",
        "the description is stored",
      );
    } finally {
      await debugSut.stop();
    }
  },
};
