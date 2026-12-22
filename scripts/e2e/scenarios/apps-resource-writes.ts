import { type ApiClient, asRecord, asString, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { registerAgent } from "./knowledge-helpers";
import { userOf } from "./platform-helpers";
import { callToolOk, structured, withMcp } from "./script-helpers";

type Write = { label: string; method: string; path: string; body?: unknown };

const definition = (title: string) => ({
  models: { notes: { columns: { text: { kind: "string" } } } },
  queries: {},
  actions: {},
  pages: {
    main: { title, root: "root", elements: { root: { type: "Stack", props: {}, children: [] } } },
  },
  defaultPage: "main",
});

/** Every HTTP write of an app definition, against `appId`. */
function definitionWrites(appId: string, nonce: string): Write[] {
  return [
    {
      label: "create",
      method: "POST",
      path: "/api/apps",
      body: { name: `x-${nonce}`, definition: definition("X") },
    },
    {
      label: "replace",
      method: "PUT",
      path: `/api/apps/${appId}`,
      body: { definition: definition("X") },
    },
    { label: "patch", method: "PATCH", path: `/api/apps/${appId}`, body: { name: `x-${nonce}` } },
    {
      label: "rollback",
      method: "POST",
      path: `/api/apps/${appId}/rollback`,
      body: { version: 1 },
    },
    {
      label: "import",
      method: "POST",
      path: "/api/apps/import",
      body: {
        format: "swarm-app-bundle/v1",
        app: { id: crypto.randomUUID(), name: `x-${nonce}`, definition: definition("X") },
        rows: {},
        scripts: [],
      },
    },
    { label: "delete", method: "DELETE", path: `/api/apps/${appId}` },
  ];
}

async function readApp(ctx: ScenarioContext, appId: string) {
  const response = await ctx.api("GET", `/api/apps/${appId}`);
  expectStatus(response, [200], "read the app");
  return asRecord(asRecord(response.json).app);
}

async function appCount(ctx: ScenarioContext): Promise<number> {
  const response = await ctx.api("GET", "/api/apps?limit=500");
  expectStatus(response, [200], "list apps");
  return (asRecord(response.json).apps as unknown[]).length;
}

/** A user who holds only the viewer role: it reads and uses apps, it does not manage them. */
async function viewerToken(api: ApiClient, nonce: string): Promise<string> {
  // The first user of an empty swarm is its admin, and the last admin keeps that role.
  const admin = await api("POST", "/api/users", {
    body: { name: `App admin ${nonce}`, status: "active" },
  });
  expectStatus(admin, [200], "create a first user");
  const user = await api("POST", "/api/users", {
    body: { name: `App viewer ${nonce}`, status: "active" },
  });
  expectStatus(user, [200], "create a viewer user");
  const userId = userOf(user.json).id;
  expectStatus(
    await api("PUT", `/api/users/${userId}/roles`, { body: { roles: ["viewer"] } }),
    [200],
    "assign the viewer role",
  );
  const minted = await api("POST", `/api/users/${userId}/mcp-tokens`, { body: {} });
  expectStatus(minted, [200], "mint the viewer token");
  return asString(asRecord(minted.json).plaintext, "viewer token");
}

/** The headers of a guest session of a password page: the page proxy sends these to /api. */
async function guestHeaders(ctx: ScenarioContext, owner: string, pageIds: string[]) {
  const password = `pw-${ctx.nonce}`;
  const created = await ctx.api("POST", "/api/pages", {
    agentId: owner,
    body: {
      slug: `app-guest-${ctx.nonce}`,
      title: "App guest",
      contentType: "text/html",
      authMode: "password",
      password,
      body: "<p>guest</p>",
    },
  });
  expectStatus(created, [201], "create a password page");
  const pageId = asString(asRecord(created.json).id, "page id");
  pageIds.push(pageId);
  const opened = await ctx.api("GET", `/p/${pageId}?key=${encodeURIComponent(password)}`, {
    apiKey: null,
  });
  expectStatus(opened, [200], "open the password page as a guest");
  const cookie = opened.headers
    .getSetCookie()
    .map((value) => value.split(";")[0] ?? "")
    .find((pair) => pair.startsWith(`page_session_${pageId}=`));
  const token = decodeURIComponent(asString(cookie?.split("=").slice(1).join("="), "guest cookie"));
  return { "X-Page-Session": token, "X-Page-Id": pageId };
}

/**
 * Every app definition write goes through src/be/resources/apps.ts. With RBAC on, each HTTP
 * write refuses a user without `app.manage` (at route admission, before the handler) and a
 * guest page session (at the `app.manage` check of the handler), and changes nothing. An agent
 * writes through each MCP tool and over HTTP. `app.manage` admits every agent, so no MCP
 * caller can be refused.
 */
export const appsResourceWrites: Scenario = {
  name: "apps-resource-writes",
  order: 558.97,
  async run(ctx) {
    const owner = await registerAgent(ctx, "app-resource-owner");
    const appIds: string[] = [];
    const pageIds: string[] = [];
    try {
      const created = await ctx.api("POST", "/api/apps", {
        agentId: owner,
        body: { name: `Resource ${ctx.nonce}`, definition: definition("A") },
      });
      expectStatus(created, [201], "an agent creates an app over HTTP");
      const appId = asString(asRecord(asRecord(created.json).app).id, "app id");
      appIds.push(appId);
      expectStatus(
        await ctx.api("PATCH", `/api/apps/${appId}`, {
          agentId: owner,
          body: { definition: { pages: { main: { title: "B" } } } },
        }),
        [200],
        "an agent patches the app over HTTP (snapshot v1)",
      );
      const before = await readApp(ctx, appId);
      const countBefore = await appCount(ctx);

      // ── Refused HTTP callers: a user without app.manage and a guest page session ──
      const viewer = await viewerToken(ctx.api, ctx.nonce);
      const guest = await guestHeaders(ctx, owner, pageIds);
      for (const write of definitionWrites(appId, ctx.nonce)) {
        const byViewer = await ctx.api(write.method, write.path, {
          apiKey: viewer,
          body: write.body,
        });
        expectStatus(byViewer, [403], `route admission refuses a viewer user: ${write.label}`);
        expect(
          asRecord(byViewer.json).error === "Forbidden: admission: missing permission 'app.manage'",
          `the viewer refusal is route admission's (${write.label}): ${byViewer.text}`,
        );
        const byGuest = await ctx.api(write.method, write.path, {
          headers: guest,
          body: write.body,
        });
        expectStatus(byGuest, [403], `a guest page session is refused: ${write.label}`);
        expect(
          asRecord(byGuest.json).error === "requires an authenticated principal",
          `the guest refusal is the handler's app.manage check (${write.label}): ${byGuest.text}`,
        );
      }
      expect(
        JSON.stringify(await readApp(ctx, appId)) === JSON.stringify(before),
        "the refused writes changed nothing",
      );
      expect((await appCount(ctx)) === countBefore, "the refused writes created no app");

      // ── Allowed HTTP caller: the rest of the definition writes ──
      expectStatus(
        await ctx.api("PUT", `/api/apps/${appId}`, {
          agentId: owner,
          body: { name: `Replaced ${ctx.nonce}`, definition: definition("C") },
        }),
        [200],
        "an agent replaces the app over HTTP",
      );
      expectStatus(
        await ctx.api("POST", `/api/apps/${appId}/rollback`, {
          agentId: owner,
          body: { version: 1 },
        }),
        [200],
        "an agent rolls the app back over HTTP",
      );
      expect(
        asRecord(asRecord(asRecord(await readApp(ctx, appId)).definition).pages).main !== undefined,
        "the rollback stored a definition",
      );
      const exported = await ctx.api("GET", `/api/apps/${appId}/export`, { agentId: owner });
      expectStatus(exported, [200], "export the app");
      const imported = await ctx.api("POST", "/api/apps/import", {
        agentId: owner,
        body: asRecord(exported.json),
      });
      expectStatus(imported, [201], "an agent imports the bundle over HTTP");
      const importedId = asString(asRecord(asRecord(imported.json).app).id, "imported id");
      expectStatus(
        await ctx.api("DELETE", `/api/apps/${importedId}`, { agentId: owner }),
        [200],
        "an agent deletes the imported app over HTTP",
      );
      expectStatus(await ctx.api("GET", `/api/apps/${importedId}`), [404], "the app is gone");

      // ── Allowed MCP caller: each definition tool ──
      await withMcp(ctx, owner, async (mcp) => {
        const made = structured(
          await callToolOk(mcp, "app-upsert", {
            name: `Tool ${ctx.nonce}`,
            definition: definition("T1"),
          }),
        );
        const toolAppId = asString(made.appId, "tool app id");
        appIds.push(toolAppId);
        await callToolOk(mcp, "app-upsert", {
          appId: toolAppId,
          name: `Tool ${ctx.nonce}`,
          definition: definition("T2"),
        });
        await callToolOk(mcp, "app-patch", {
          appId: toolAppId,
          definition: { pages: { main: { title: "T3" } } },
        });
        await callToolOk(mcp, "app-patch-node", {
          appId: toolAppId,
          page: "main",
          nodeId: "root",
          props: { gap: "md" },
        });
        await callToolOk(mcp, "app-rollback", { appId: toolAppId, version: 1 });
        const stored = await readApp(ctx, toolAppId);
        const title = asRecord(asRecord(asRecord(stored.definition).pages).main).title;
        expect(title === "T1", `app-rollback restored v1 (title ${String(title)})`);
      });
    } finally {
      for (const id of appIds) await ctx.api("DELETE", `/api/apps/${id}`, { agentId: owner });
      for (const id of pageIds) await ctx.api("DELETE", `/api/pages/${id}`, { agentId: owner });
    }
  },
};
