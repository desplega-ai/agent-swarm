import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures";

interface Role {
  id: string;
  name: string;
}

/** A role write: a level per area and the pages. */
interface RoleAccess {
  areas: Record<string, string>;
  sections: string[];
}

/** One JSON-RPC message to `/mcp`. */
interface RpcMessage {
  jsonrpc: "2.0";
  id?: number;
  method: string;
  params?: Record<string, unknown>;
}

interface RolesResponse {
  roles: Role[];
  areas: { id: string; pages: string[] }[];
}

const PREFIX = "e2e-sections-";
/** whoami answers after the persisted copy, and a role write needs a refetch. */
const POLL_TIMEOUT = 15_000;

/** The page each section opens, for the walk over every visible page. */
const SECTION_PATHS: Record<string, string> = {
  home: "/",
  sessions: "/sessions",
  files: "/file",
  pages: "/pages",
  apps: "/apps",
  schedules: "/schedules",
  workflows: "/workflows",
  approvals: "/approval-requests",
  channels: "/integrations/channels",
  tools: "/integrations/tools",
  "ai-providers": "/integrations/ai",
  agents: "/agents",
  tasks: "/tasks",
  skills: "/skills",
  memory: "/memory",
  scripts: "/scripts",
  usage: "/usage",
  configuration: "/settings/configuration",
  extensions: "/settings/extensions",
  "runtime-pools": "/settings/runtime-pools",
  repos: "/settings/repos",
  debug: "/settings/debug",
  templates: "/templates",
  playground: "/settings/connection-playground",
  "fetch-credentials": "/settings/fetch-credentials",
};

const EVERYDAY = ["home", "sessions", "files", "pages", "apps", "approvals", "agents", "tasks"];
const REQUESTER = {
  "sessions-tasks": "manage",
  files: "manage",
  pages: "view",
  apps: "view",
  approvals: "view",
  "agents-runtime": "view",
};
const BUILDER = {
  ...REQUESTER,
  apps: "manage",
  automations: "manage",
  skills: "manage",
  scripts: "manage",
  memory: "manage",
};

/** The presets of the role editor. `sections: "all"` lists every page of every area. */
const PRESETS: { name: string; areas: Record<string, string>; sections: string[] | "all" }[] = [
  { name: "sessions-only", areas: { "sessions-tasks": "manage" }, sections: ["sessions"] },
  { name: "requester", areas: REQUESTER, sections: EVERYDAY },
  {
    name: "viewer",
    areas: { ...REQUESTER, "sessions-tasks": "view", files: "view" },
    sections: EVERYDAY,
  },
  {
    name: "builder",
    areas: BUILDER,
    sections: [...EVERYDAY, "schedules", "workflows", "skills", "scripts", "memory"],
  },
  {
    name: "operator",
    areas: {
      ...BUILDER,
      integrations: "manage",
      "agents-runtime": "manage",
      configuration: "manage",
      "usage-budgets": "manage",
    },
    sections: "all",
  },
  { name: "blank", areas: {}, sections: [] },
];

/**
 * Deletes a user. Only the lead's `manage-user` MCP tool deletes users, so
 * this speaks JSON-RPC to `/mcp` as the seeded lead.
 */
async function deleteUser(
  request: APIRequestContext,
  swarm: { apiUrl: string; apiKey: string },
  leadId: string,
  userId: string,
) {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${swarm.apiKey}`,
    "X-Agent-ID": leadId,
    Accept: "application/json, text/event-stream",
  };
  const rpc = (body: RpcMessage) => request.post(`${swarm.apiUrl}/mcp`, { headers, data: body });
  const init = await rpc({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "ui-e2e", version: "1" },
    },
  });
  expect(init.ok()).toBe(true);
  const session = init.headers()["mcp-session-id"];
  if (session) headers["mcp-session-id"] = session;
  await rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
  const call = await rpc({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "manage-user", arguments: { action: "delete", userId } },
  });
  expect(await call.text()).toContain(`User ${userId} deleted.`);
  if (session) await request.delete(`${swarm.apiUrl}/mcp`, { headers });
}

function sidebar(page: Page) {
  return page.locator('[data-slot="sidebar"]').first();
}

/** The product pages of a sidebar: the nav groups and the footer, without the brand row. */
function productLinks(nav: Locator) {
  return nav.locator('[data-sidebar="content"], [data-sidebar="footer"]').getByRole("link");
}

/** The person's own pages: Sessions, then Settings in the footer. */
const SESSIONS_ONLY_LINKS = [/^Sessions(\s*NEW)?$/, /^Settings$/];

/** The next successful whoami answer. */
function whoamiOk(page: Page) {
  return page.waitForResponse(
    (response) => response.url().endsWith("/api/whoami") && response.ok(),
  );
}

/** A Home element, and the breadcrumb leaf of every other page: the page rendered. */
function ready(page: Page, path: string) {
  if (path === "/") return page.getByRole("region", { name: "Needs you" });
  return page.locator("[data-crumb-leaf]").filter({ hasText: READY_CRUMBS[path] });
}

const READY_CRUMBS: Record<string, string> = {
  "/sessions": "Sessions",
  "/file": "Files",
  "/pages": "Pages",
  "/apps": "Apps",
  "/schedules": "Schedules",
  "/workflows": "Workflows",
  "/approval-requests": "Approvals",
  "/integrations/channels": "Channels",
  "/integrations/tools": "Tools",
  "/integrations/ai": "AI providers",
  "/agents": "Agents",
  "/tasks": "Tasks",
  "/skills": "Skills",
  "/memory": "Memory",
  "/scripts": "Scripts",
  "/usage": "Usage",
  "/settings/configuration": "Configuration",
  "/settings/extensions": "Extensions",
  "/settings/runtime-pools": "Runtime pools",
  "/settings/repos": "Repos",
  "/settings/debug": "Debug",
  "/templates": "Templates",
  "/settings/connection-playground": "Playground",
  "/settings/fetch-credentials": "Fetch credentials",
};

async function createSessionsOnlyRole(
  api: {
    post<T>(path: string, body: unknown): Promise<T>;
    put<T>(path: string, body: unknown): Promise<T>;
  },
  userId: string,
) {
  const name = `${PREFIX}sessions-only`;
  const role = await api.post<Role>("/api/rbac/roles", {
    name,
    areas: { "sessions-tasks": "manage" },
    sections: ["sessions"],
  });
  await api.put(`/api/users/${userId}/roles`, { roles: [name] });
  return role;
}

test.describe("role sections @local", () => {
  let userId = "";

  test.beforeEach(async ({ api, seed }) => {
    test.skip(!seed, "needs the seeded lead to delete the test user");
    const created = await api.post<{ user: { id: string } }>("/api/users", {
      name: "Sections person",
      email: `e2e-sections-${Date.now()}@example.com`,
    });
    userId = created.user.id;
  });

  test.afterEach(async ({ api, request, seed, swarm }) => {
    if (!seed || !userId) return;
    // A holder blocks the role delete.
    await api.put(`/api/users/${userId}/roles`, { roles: ["viewer"] });
    await deleteUser(request, swarm, seed.agents.lead, userId);
    userId = "";
    const { roles } = await api.get<RolesResponse>("/api/rbac/roles");
    for (const role of roles) {
      if (role.name.startsWith(PREFIX)) await api.delete(`/api/rbac/roles/${role.id}`);
    }
  });

  test("a Sessions only person sees Sessions, and a hidden page sends them there", async ({
    api,
    asUser,
    request,
    seed,
    swarm,
  }) => {
    const patchRole = async (id: string, data: RoleAccess) => {
      const response = await request.patch(`${swarm.apiUrl}/api/rbac/roles/${id}`, {
        headers: { Authorization: `Bearer ${swarm.apiKey}` },
        data,
      });
      expect(response.ok()).toBe(true);
    };
    const role = await createSessionsOnlyRole(api, userId);
    const page = await (await asUser(userId)).open();
    const nav = sidebar(page);

    await page.goto("/workflows");
    await expect(page).toHaveURL(/\/sessions$/, { timeout: POLL_TIMEOUT });
    await expect(productLinks(nav)).toHaveText(SESSIONS_ONLY_LINKS);
    // The brand link opens the first page the person sees.
    await expect(nav.locator('[data-sidebar="header"] a').first()).toHaveAttribute(
      "href",
      "/sessions",
    );

    await page.goto("/");
    await expect(page).toHaveURL(/\/sessions$/, { timeout: POLL_TIMEOUT });

    // A detail page follows its list page.
    await page.goto("/workflows/missing-workflow");
    await expect(page).toHaveURL(/\/sessions$/, { timeout: POLL_TIMEOUT });
    // Sessions links to tasks: a task page stays open.
    const taskPath = `/tasks/${seed?.tasks.completed}`;
    const taskWhoami = whoamiOk(page);
    await page.goto(taskPath);
    await taskWhoami;
    await expect(page.locator("[data-crumb-leaf]")).toBeVisible({ timeout: POLL_TIMEOUT });
    expect(new URL(page.url()).pathname).toBe(taskPath);
    // Its Tasks crumb is plain text: the Tasks list is hidden.
    const trail = page.getByRole("navigation", { name: "Breadcrumb" }).last();
    await expect(trail.getByText("Tasks", { exact: true })).toBeVisible();
    await expect(trail.getByRole("link", { name: "Tasks", exact: true })).toHaveCount(0);

    // The Settings rail keeps the pages that are open to everyone.
    await page.goto("/settings/configuration");
    await expect(page).toHaveURL(/\/sessions$/, { timeout: POLL_TIMEOUT });
    await page.goto("/settings/appearance");
    const rail = page.getByRole("navigation", { name: "Settings" }).first();
    await expect(rail.getByRole("link")).toHaveText(["Servers", "Appearance"]);

    // Cmd+K lists the same pages.
    await page.keyboard.press("ControlOrMeta+k");
    const palette = page.getByRole("dialog");
    await palette.getByRole("combobox").fill("work");
    await expect(palette.getByRole("option", { name: /Workflows/ })).toHaveCount(0);
    await palette.getByRole("combobox").fill("sess");
    await expect(palette.getByRole("option", { name: /Sessions/ }).first()).toBeVisible();
    await page.keyboard.press("Escape");

    // The phone sheet lists the same pages.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "Toggle Sidebar" }).first().click();
    const sheet = page.locator('[data-slot="sidebar"][data-mobile="true"]');
    await expect(productLinks(sheet)).toHaveText(SESSIONS_ONLY_LINKS);
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 1440, height: 900 });

    // A page added to the role: a reload on it keeps the person there, even
    // though the persisted grants are old until whoami answers.
    await patchRole(role.id, {
      areas: { "sessions-tasks": "manage", automations: "view" },
      sections: ["sessions", "workflows"],
    });
    const fresh = whoamiOk(page);
    await page.goto("/workflows");
    await fresh;
    await expect(nav.getByRole("link", { name: "Workflows", exact: true })).toBeVisible({
      timeout: POLL_TIMEOUT,
    });
    await expect(page).toHaveURL(/\/workflows$/);

    // Removed again: the page goes once whoami answers.
    await patchRole(role.id, {
      areas: { "sessions-tasks": "manage" },
      sections: ["sessions"],
    });
    await page.goto("/workflows");
    await expect(page).toHaveURL(/\/sessions$/, { timeout: POLL_TIMEOUT });
    await expect(nav.getByRole("link", { name: "Workflows", exact: true })).toHaveCount(0);
  });

  test("persisted grants apply first, and a failed whoami sends nobody away", async ({
    api,
    asUser,
  }) => {
    await createSessionsOnlyRole(api, userId);
    const page = await (await asUser(userId)).open();
    const nav = sidebar(page);
    const first = whoamiOk(page);
    await page.goto("/sessions");
    await first;
    await expect(productLinks(nav)).toHaveText(SESSIONS_ONLY_LINKS);
    // Let the persister write the answer.
    await page.waitForTimeout(1_500);

    await page.route("**/api/whoami", (route) => route.fulfill({ status: 500, body: "{}" }));
    const failed = page.waitForResponse(
      (response) => response.url().endsWith("/api/whoami") && response.status() === 500,
    );
    await page.goto("/workflows");
    await failed;
    // The restored grants hide the other pages at once.
    await expect(productLinks(nav)).toHaveText(SESSIONS_ONLY_LINKS);
    await page.waitForTimeout(2_000);
    expect(new URL(page.url()).pathname).toBe("/workflows");

    // A successful answer decides.
    await page.unroute("**/api/whoami");
    await page.reload();
    await expect(page).toHaveURL(/\/sessions$/, { timeout: POLL_TIMEOUT });
  });

  test("every page a preset lists loads with no 403", async ({ api, asUser }) => {
    test.setTimeout(360_000);
    // Open the runtime pools gate, so its page is part of the walk.
    await api.put("/api/config", { scope: "global", key: "RUNTIME_POOLS_ENABLED", value: "true" });
    try {
      await expect
        .poll(
          async () =>
            (await api.get<{ runtime_pools: { enabled: boolean } }>("/status")).runtime_pools
              .enabled,
        )
        .toBe(true);
      const { areas } = await api.get<RolesResponse>("/api/rbac/roles");
      const everyPage = areas.flatMap((area) => area.pages);
      const page = await (await asUser(userId)).open();
      const refused: string[] = [];
      page.on("response", (response) => {
        if (response.status() === 403 && new URL(response.url()).pathname.startsWith("/api")) {
          refused.push(`${response.request().method()} ${new URL(response.url()).pathname}`);
        }
      });

      for (const preset of PRESETS) {
        const name = `${PREFIX}${preset.name}`;
        const sections = preset.sections === "all" ? everyPage : preset.sections;
        await api.post<Role>("/api/rbac/roles", { name, areas: preset.areas, sections });
        await api.put(`/api/users/${userId}/roles`, { roles: [name] });

        if (sections.length === 0) {
          // Nothing listed: Appearance, which never redirects.
          refused.length = 0;
          const whoami = whoamiOk(page);
          await page.goto("/");
          await whoami;
          await expect(page).toHaveURL(/\/settings\/appearance$/, { timeout: POLL_TIMEOUT });
          await page.waitForTimeout(1_500);
          expect(new URL(page.url()).pathname).toBe("/settings/appearance");
          expect(refused, `${preset.name} on /`).toEqual([]);
        }
        for (const section of sections) {
          const path = SECTION_PATHS[section];
          expect(path, `a path for ${section}`).toBeDefined();
          refused.length = 0;
          const whoami = whoamiOk(page);
          await page.goto(path);
          await whoami;
          await expect(ready(page, path), `${preset.name} renders ${path}`).toBeVisible({
            timeout: POLL_TIMEOUT,
          });
          // Long enough for the page's first reads to land.
          await page.waitForTimeout(1_500);
          expect(new URL(page.url()).pathname, `${preset.name} stays on ${path}`).toBe(path);
          expect(refused, `${preset.name} on ${path}`).toEqual([]);
        }
      }
    } finally {
      const { configs } = await api.get<{ configs: { id: string; key: string }[] }>(
        "/api/config?scope=global",
      );
      const flag = configs.find((config) => config.key === "RUNTIME_POOLS_ENABLED");
      if (flag) await api.delete(`/api/config/${flag.id}`);
    }
  });
});
