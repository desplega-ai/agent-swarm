import { asRecord, asString, expect, expectStatus } from "../http";
import type { Scenario } from "../run";

/** App rows in `apps:<appId>` read through /api/kv need `app.use`, as on the app row routes. */
export const kvAppNamespaceRead: Scenario = {
  name: "kv-app-namespace-read",
  order: 559,
  async run(ctx) {
    let response = await ctx.api("POST", "/api/apps", {
      body: {
        name: `E2E kv app read ${ctx.nonce}`,
        definition: {
          models: { note: { columns: { title: { kind: "string" } } } },
          queries: { notes: { model: "note" } },
          defaultPage: "home",
          pages: { home: { root: "root", elements: { root: { type: "Container", props: {} } } } },
        },
      },
    });
    expectStatus(response, [201], "create the app");
    const appId = String(asRecord(asRecord(response.json).app).id);
    const roleName = `kv-no-apps-${ctx.nonce}`.toLowerCase();
    let cleanUp = async () => {};
    try {
      response = await ctx.api("POST", `/api/apps/${appId}/models/note/rows`, {
        body: { values: { title: `kv row ${ctx.nonce}` } },
      });
      expectStatus(response, [201], "create a row");
      const rowId = asString(asRecord(asRecord(response.json).row).id, "row id");
      const ns = encodeURIComponent(`apps:${appId}`);
      const listPath = `/api/kv/_/${ns}?prefix=${encodeURIComponent("note/row/")}`;
      const getPath = `/api/kv/_/${ns}/${encodeURIComponent(`note/row/${rowId}`)}`;

      // The operator still reads app rows through KV.
      response = await ctx.api("GET", listPath);
      expectStatus(response, [200], "operator lists the app namespace");
      expect(response.text.includes(`kv row ${ctx.nonce}`), "operator sees the row");
      expectStatus(await ctx.api("GET", getPath), [200], "operator gets the row");

      response = await ctx.api("POST", "/api/rbac/roles", {
        body: { name: roleName, areas: { files: "view" } },
      });
      expectStatus(response, [201], "create a role without apps");
      const rolePath = `/api/rbac/roles/${asString(asRecord(response.json).id, "role id")}`;

      // The first user is the last admin: create one to keep, then the app user.
      await ctx.api("POST", "/api/users", {
        body: { name: `kv admin ${ctx.nonce}`, status: "active" },
      });
      const created = await ctx.api("POST", "/api/users", {
        body: { name: `kv app user ${ctx.nonce}`, status: "active" },
      });
      expectStatus(created, [200], "create the app user");
      const userId = asString(asRecord(asRecord(created.json).user).id, "user id");
      const setRole = async (role: string) =>
        expectStatus(
          await ctx.api("PUT", `/api/users/${userId}/roles`, { body: { roles: [role] } }),
          [200],
          `give the user ${role}`,
        );
      cleanUp = async () => {
        await setRole("viewer");
        expectStatus(await ctx.api("DELETE", rolePath), [200], "delete the role without apps");
      };
      response = await ctx.api("POST", `/api/users/${userId}/mcp-tokens`, {
        body: { label: "kv" },
      });
      expectStatus(response, [200], "mint the user token");
      const token = asString(asRecord(response.json).plaintext, "token");
      const rowsPath = `/api/apps/${appId}/models/note/rows`;

      const readPaths = [
        `/api/apps/${appId}`,
        `/api/apps/${appId}/user-config`,
        rowsPath,
        `${rowsPath}/${rowId}`,
        `/api/apps/${appId}/queries/notes`,
      ];
      const values = { title: "role row" };
      const writes: [method: string, path: string, body?: unknown][] = [
        ["POST", rowsPath, { values }],
        ["POST", `${rowsPath}/bulk`, { rows: [] }],
        ["PATCH", `${rowsPath}/${rowId}`, { values }],
        ["DELETE", `${rowsPath}/${rowId}`],
        ["PUT", `/api/apps/${appId}/user-config`, { values: {} }],
        ["POST", `/api/apps/${appId}/sync`, {}],
        ["POST", `/api/apps/${appId}/actions/missing`, { input: {} }],
      ];
      for (const role of ["viewer", "requester"]) {
        await setRole(role);
        for (const path of readPaths) {
          expectStatus(await ctx.api("GET", path, { apiKey: token }), [200], `${role} GET ${path}`);
        }
        response = await ctx.api("GET", listPath, { apiKey: token });
        expectStatus(response, [200], `${role} lists the app namespace`);
        expect(response.text.includes(`kv row ${ctx.nonce}`), `${role} sees the row`);
        expectStatus(
          await ctx.api("DELETE", `/api/apps/${appId}`, { apiKey: token }),
          [403],
          `${role} cannot manage the app`,
        );
        for (const [method, path, body] of writes) {
          response = await ctx.api(method, path, { apiKey: token, body });
          const refused = response.text.includes("missing permission 'app.use'");
          expect(
            role === "viewer" ? response.status === 403 && refused : response.status !== 403,
            `${role} ${method} ${path}: ${response.status} ${response.text}`,
          );
        }
      }

      await setRole(roleName);
      expectStatus(
        await ctx.api("GET", rowsPath, { apiKey: token }),
        [403],
        "a role without apps cannot list rows on the app route",
      );
      response = await ctx.api("GET", listPath, { apiKey: token });
      expectStatus(response, [403], "a role without apps cannot list the app namespace");
      expect(!response.text.includes(`kv row ${ctx.nonce}`), "the denial carries no row");
      expectStatus(
        await ctx.api("GET", getPath, { apiKey: token }),
        [403],
        "a role without apps cannot get an app row",
      );
    } finally {
      await cleanUp();
      await ctx.api("DELETE", `/api/apps/${appId}`);
    }
  },
};
