import { createHash } from "node:crypto";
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

/** Creates a role with the test prefix and gives it to the user as their only role. */
async function giveRole(
  api: {
    post<T>(path: string, body: unknown): Promise<T>;
    put<T>(path: string, body: unknown): Promise<T>;
  },
  userId: string,
  name: string,
  access: { areas: Record<string, string>; sections?: string[] },
) {
  await api.post<Role>("/api/rbac/roles", { name: `${PREFIX}${name}`, ...access });
  await api.put(`/api/users/${userId}/roles`, { roles: [`${PREFIX}${name}`] });
}

/** Fills the Create task box once its rich editor replaced the loading textarea. */
async function fillTaskDescription(dialog: Locator, text: string) {
  await expect(dialog.locator(".ProseMirror")).toBeVisible({ timeout: POLL_TIMEOUT });
  const box = dialog.getByRole("textbox", { name: "Task description" });
  await box.fill(text);
  await expect(box.locator("p")).toHaveText(text);
}

/** An onboarding answer that is open: not finished, not dismissed. */
async function openOnboarding(
  page: Page,
  edit: (state: Record<string, unknown>) => void = () => {},
) {
  await page.route("**/api/onboarding", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    const data = await response.json();
    Object.assign(data.state, {
      completedAt: null,
      autoCompleted: false,
      dismissedAt: null,
      minimizedAt: null,
    });
    edit(data.state);
    await route.fulfill({ response, json: data });
  });
}

/** whoami as an older API sends it: no grants. */
async function whoamiWithoutGrants(page: Page) {
  await page.route("**/api/whoami", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as Record<string, unknown>;
    await route.fulfill({ response, json: { ...body, grants: undefined } });
  });
}

/** The one-way credential id the dashboard keys whoami by. */
function credentialDigest(apiKey: string): string {
  return createHash("sha256").update(apiKey).digest("hex").slice(0, 32);
}

/** The user id each persisted whoami entry holds, by its credential id. */
function persistedWhoami(page: Page): Promise<Record<string, string | null>> {
  return page.evaluate(() => {
    const raw = localStorage.getItem("agent-swarm-query-cache-v1");
    const queries =
      (
        JSON.parse(raw ?? "{}") as {
          clientState?: {
            queries: { queryKey: unknown[]; state: { data?: { user?: { id: string } } } }[];
          };
        }
      ).clientState?.queries ?? [];
    return Object.fromEntries(
      queries
        .filter(({ queryKey }) => queryKey[0] === "whoami" && queryKey.length === 3)
        .map(({ queryKey, state }) => [String(queryKey[2]), state.data?.user?.id ?? null]),
    );
  });
}

/** The active connection's key, as the tab stored it. */
function storedKey(page: Page): Promise<string> {
  return page.evaluate(
    () =>
      (
        JSON.parse(localStorage.getItem("agent-swarm-connections") ?? "{}") as {
          connections: { apiKey: string }[];
        }
      ).connections[0].apiKey,
  );
}

/** Opens the Improvements surface: the header popover, or the phone menu sheet. */
async function openImprovements(page: Page, phone: boolean) {
  if (phone) {
    await page.getByRole("button", { name: /^Menu/ }).click();
    await page.getByText("Improvements", { exact: true }).click();
    return;
  }
  // The header can render again right after a reload: click until it opens.
  const popover = page.getByRole("dialog", { name: "Improvements" });
  await expect(async () => {
    if (!(await popover.isVisible())) {
      await page.getByRole("button", { name: "Improvements" }).click();
    }
    await expect(popover).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: POLL_TIMEOUT });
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

  test("an admission 403 refetches whoami, and a demoted tab follows without a reload", async ({
    api,
    asUser,
  }) => {
    await giveRole(api, userId, "tasks", {
      areas: { "sessions-tasks": "manage" },
      sections: ["sessions", "tasks"],
    });
    const page = await (await asUser(userId)).open();
    const first = whoamiOk(page);
    await page.goto("/tasks?new=true");
    await first;
    const dialog = page.getByRole("dialog", { name: "Create task" });
    await fillTaskDescription(dialog, "e2e demoted create");

    await giveRole(api, userId, "zero", { areas: {}, sections: [] });
    const refused = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/tasks" &&
        response.request().method() === "POST" &&
        response.status() === 403,
    );
    // A reload would drop this marker.
    await page.evaluate(() => {
      document.documentElement.dataset.e2eSameDocument = "1";
    });
    await dialog.getByRole("button", { name: "Create task", exact: true }).click();
    await refused;
    // No page is left: the tab lands on Appearance, without a reload.
    await expect(page).toHaveURL(/\/settings\/appearance$/, { timeout: 5_000 });
    await expect(sidebar(page).getByRole("link", { name: "Tasks", exact: true })).toHaveCount(0);
    await expect(page.locator("html")).toHaveAttribute("data-e2e-same-document", "1");
  });

  for (const phone of [false, true]) {
    test(`New improvement shows only for a role that can submit one${phone ? " (phone)" : ""}`, async ({
      api,
      asUser,
    }) => {
      await api.put(`/api/users/${userId}/roles`, { roles: ["requester"] });
      const tab = await (await asUser(userId)).open();
      if (phone) await tab.setViewportSize({ width: 390, height: 844 });
      await tab.route("**/api/improvements", (route) =>
        route.request().method() === "GET"
          ? route.fulfill({ json: { enabled: true, improvements: [] } })
          : route.continue(),
      );
      let whoami = whoamiOk(tab);
      await tab.goto("/sessions");
      await whoami;
      await openImprovements(tab, phone);
      await expect(tab.getByText("New improvement")).toHaveCount(0);

      // A role with Approvals Manage holds improvement.submit.
      await giveRole(api, userId, "approvals", {
        areas: { "sessions-tasks": "manage", approvals: "manage" },
      });
      whoami = whoamiOk(tab);
      await tab.reload();
      await whoami;
      await openImprovements(tab, phone);
      await expect(tab.getByText("New improvement")).toBeVisible();
    });
  }

  test("a task you cannot read or that is gone gets one request, and nothing more", async ({
    api,
    asUser,
    seed,
  }) => {
    await createSessionsOnlyRole(api, userId);
    const page = await (await asUser(userId)).open();
    const sent: string[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (
        request.method() === "GET" &&
        /^\/api\/(tasks|sessions|session-costs)\b/.test(url.pathname)
      ) {
        sent.push(`${url.pathname}${url.search}`);
      }
    });
    const count = (pattern: RegExp) => sent.filter((path) => pattern.test(path)).length;

    const root = seed?.sessionChain.root ?? "";
    await page.goto(`/tasks/${root}`);
    await expect(page.getByText("You don't have access")).toBeVisible({ timeout: POLL_TIMEOUT });
    await expect(page.getByText("Ask the owner to share it.")).toBeVisible();
    await expect(page.getByText("Task not found.")).toHaveCount(0);
    // Longer than a retry and a 4 s session poll.
    await page.waitForTimeout(6_000);
    expect(count(new RegExp(`^/api/tasks/${root}$`)), "task reads").toBe(1);
    const follow = new RegExp(
      `^/api/(sessions/${root}|tasks/${root}/(context|session-logs|steering-messages))`,
    );
    expect(
      sent.filter((path) => follow.test(path)),
      "reads that follow the task",
    ).toEqual([]);
    expect(count(new RegExp(`^/api/session-costs\\?.*taskId=${root}`)), "cost reads").toBe(0);
    // The breadcrumb asks once, with no retry.
    expect(count(new RegExp(`^/api/tasks/${root}/lineage`)), "lineage reads").toBeLessThanOrEqual(
      1,
    );

    const missing = crypto.randomUUID();
    sent.length = 0;
    await page.goto(`/tasks/${missing}`);
    await expect(page.getByText("Task not found.")).toBeVisible({ timeout: POLL_TIMEOUT });
    await page.waitForTimeout(4_000);
    expect(count(new RegExp(`^/api/tasks/${missing}$`)), "missing task reads").toBe(1);
  });

  test("a role with no pages is told it cannot start sessions", async ({ api, asUser }) => {
    await giveRole(api, userId, "zero", { areas: {}, sections: [] });
    const page = await (await asUser(userId)).open();
    const whoami = whoamiOk(page);
    await page.goto("/settings/appearance");
    await whoami;
    await page.getByRole("button", { name: "Session about this page" }).click();
    await expect(page.getByText("Your role cannot start sessions.")).toBeVisible();
    await expect(page.getByText(/can read sessions/)).toHaveCount(0);
    // No session picker either: there is nothing to pick or start.
    await expect(page.getByRole("combobox", { name: "Sessions for this page" })).toHaveCount(0);
  });

  test("a listed approver whose role cannot answer is told why", async ({ api, asUser, seed }) => {
    await api.put(`/api/users/${userId}/roles`, { roles: ["requester"] });
    const { approvalRequest } = await api.post<{ approvalRequest: { id: string } }>(
      "/api/approval-requests",
      {
        title: "e2e listed approver",
        questions: [{ id: "go", type: "approval", label: "Go?", required: true }],
        approvers: { users: [userId, seed?.user.id ?? ""], policy: "any" },
      },
    );
    try {
      const page = await (await asUser(userId)).open();
      await page.goto(`/approval-requests/${approvalRequest.id}`);
      await expect(
        page.getByText(
          "You are listed as an approver, but your role cannot answer approval requests.",
        ),
      ).toBeVisible({ timeout: POLL_TIMEOUT });
      await expect(page.getByText("An admin or an approver can.")).toHaveCount(0);
      // The quorum line names the approvers without saying that they can answer.
      await expect(page.getByText("Needs an answer from one of:")).toBeVisible();
      await expect(page.getByText(/can answer/)).toHaveCount(0);
    } finally {
      await api.post(`/api/approval-requests/${approvalRequest.id}/cancel`, {});
    }
  });

  test("Files is off links to Configuration only for a role that sees it", async ({
    api,
    asUser,
  }) => {
    await api.put(`/api/users/${userId}/roles`, { roles: ["viewer"] });
    const tab = await (await asUser(userId)).open();
    let whoami = whoamiOk(tab);
    await tab.goto("/file");
    await whoami;
    await expect(tab.getByText("Files is off")).toBeVisible({ timeout: POLL_TIMEOUT });
    await expect(tab.getByRole("link", { name: "Open Configuration" })).toHaveCount(0);

    // A role that sees Configuration gets the link.
    await giveRole(api, userId, "files-config", {
      areas: { files: "view", configuration: "view" },
    });
    whoami = whoamiOk(tab);
    await tab.reload();
    await whoami;
    await expect(tab.getByRole("link", { name: "Open Configuration" })).toBeVisible({
      timeout: POLL_TIMEOUT,
    });
  });

  test("the role form drops a stale server error when the name changes", async ({ api, page }) => {
    await api.post("/api/rbac/roles", { name: `${PREFIX}taken`, areas: {}, sections: [] });
    await page.goto("/settings/roles");
    await page.getByRole("button", { name: "New role", exact: true }).click();
    const name = page.getByRole("textbox", { name: "Name" });
    await name.fill(`${PREFIX}taken`);
    await page.getByRole("button", { name: "Create role", exact: true }).click();
    await expect(page.getByText("Role name already exists")).toBeVisible();
    await name.fill(`${PREFIX}fresh`);
    await expect(page.getByText("Role name already exists")).toHaveCount(0);
    // The editor says what Approvals Manage allows, and which reads stay open.
    await expect(page.getByText("Manage can also cancel any approval request.")).toBeVisible();
    await expect(
      page.getByText("Some reads stay open to every signed-in person", { exact: false }),
    ).toBeVisible();
  });

  test("an older API without grants sends no admin to /setup", async ({ api, asUser }) => {
    await api.put(`/api/users/${userId}/roles`, { roles: ["admin"] });
    const page = await (await asUser(userId)).open();
    await openOnboarding(page);
    await whoamiWithoutGrants(page);
    const onboarding = page.waitForResponse((response) =>
      response.url().endsWith("/api/onboarding"),
    );
    const whoami = whoamiOk(page);
    await page.goto("/tasks");
    await onboarding;
    await whoami;
    await page.waitForTimeout(2_000);
    expect(new URL(page.url()).pathname).toBe("/tasks");
  });

  for (const olderApi of [false, true]) {
    test(`${olderApi ? "an older API without grants opens no" : "a fresh admin gets the"} invite prompt after the first task`, async ({
      api,
      asUser,
      swarm,
    }) => {
      test.setTimeout(60_000);
      await api.put(`/api/users/${userId}/roles`, { roles: ["admin"] });
      const page = await (await asUser(userId)).open();
      // No feedback dialog and no organization dialog: the prompt waits while
      // another dialog is open.
      await page.addInitScript(
        ([key]) =>
          localStorage.setItem(
            key,
            JSON.stringify({
              version: 1,
              lastSubmittedAt: null,
              lastDismissedAt: new Date().toISOString(),
              submissionCount: 0,
            }),
          ),
        [`swarm:feedback-popup:v1:${swarm.apiUrl}:${userId}`],
      );
      await page.route("**/api/config/env-presence?**", (route) => route.fulfill({ status: 404 }));
      // Minimized: no redirect to /setup. The test moves the first task.
      let firstTask = "todo";
      await openOnboarding(page, (state) => {
        state.minimizedAt = new Date().toISOString();
        (state.steps as Record<string, { status: string }>).first_task.status = firstTask;
      });
      if (olderApi) await whoamiWithoutGrants(page);
      const onboarding = () =>
        page.waitForResponse((response) => response.url().endsWith("/api/onboarding"));
      const pending = onboarding();
      const whoami = whoamiOk(page);
      await page.goto("/tasks");
      await pending;
      await whoami;

      // "done" arrives through a focus refetch, not the prompt's own poll.
      firstTask = "done";
      await page.waitForTimeout(2_500);
      const done = onboarding();
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await done;
      const prompt = page.getByRole("dialog", { name: "Your first task is done" });
      if (olderApi) {
        // It opens 2 s after "done" when it opens at all.
        await page.waitForTimeout(4_000);
        await expect(prompt).toHaveCount(0);
      } else {
        await expect(prompt).toBeVisible({ timeout: 6_000 });
      }
    });
  }

  test("the access card says so when whoami keeps failing", async ({ api, asUser }) => {
    test.setTimeout(60_000);
    await api.put(`/api/users/${userId}/roles`, { roles: ["admin"] });
    const page = await (await asUser(userId)).open();
    await page.route("**/api/whoami", (route) => route.fulfill({ status: 500, json: {} }));
    await page.goto(`/people/${userId}`);
    await expect(page.getByText("Could not check your account. Reload to try again.")).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByText("Checking your account…")).toHaveCount(0);
  });

  test("a persisted whoami never answers for another token with the same last characters", async ({
    api,
    asUser,
    seed,
  }) => {
    test.skip(!seed, "needs the seeded user as the second person");
    await createSessionsOnlyRole(api, userId);
    const page = await (await asUser(userId)).open();
    const first = whoamiOk(page);
    await page.goto("/sessions");
    await first;
    await expect(page.getByText("Signed in as Sections person")).toBeAttached();
    const firstKey = await storedKey(page);
    // The persister wrote this person's answer under the key's digest.
    await expect
      .poll(async () => (await persistedWhoami(page))[credentialDigest(firstKey)])
      .toBe(userId);

    // A second token, stored under a key that ends like the first one.
    const path = `/api/users/${seed?.user.id}/mcp-tokens`;
    const minted = await api.post<{ plaintext: string; token: { id: string } }>(path, {
      label: "ui-e2e-twin",
    });
    try {
      const twinKey = `aswt_twin${"0".repeat(24)}${firstKey.slice(-4)}`;
      // Every request goes out as the second person. whoami never answers.
      await page.route("**/api/**", (route) => {
        if (new URL(route.request().url()).pathname === "/api/whoami") return;
        return route.continue({
          headers: { ...route.request().headers(), authorization: `Bearer ${minted.plaintext}` },
        });
      });
      await page.evaluate((key) => {
        const stored = JSON.parse(localStorage.getItem("agent-swarm-connections") ?? "{}") as {
          connections: { apiKey: string }[];
        };
        stored.connections[0].apiKey = key;
        localStorage.setItem("agent-swarm-connections", JSON.stringify(stored));
      }, twinKey);
      await page.reload();
      await expect(sidebar(page)).toBeVisible();
      await page.waitForTimeout(2_000);
      await expect(page.getByText("Signed in as Sections person")).toHaveCount(0);
    } finally {
      await api.delete(`${path}/${minted.token.id}`);
    }
  });

  test("whoami of a pending connection is asked and cached with that connection's key", async ({
    api,
    asUser,
    seed,
    swarm,
  }) => {
    test.skip(!seed, "needs the seeded user as the second person");
    await createSessionsOnlyRole(api, userId);
    const page = await (await asUser(userId)).open();
    const first = whoamiOk(page);
    await page.goto("/sessions");
    await first;
    const firstKey = await storedKey(page);
    await expect
      .poll(async () => (await persistedWhoami(page))[credentialDigest(firstKey)])
      .toBe(userId);

    const path = `/api/users/${seed?.user.id}/mcp-tokens`;
    const minted = await api.post<{ plaintext: string; token: { id: string } }>(path, {
      label: "ui-e2e-switch",
    });
    try {
      // A link with another key opens it as a pending connection, live.
      const params = new URLSearchParams({ apiUrl: swarm.apiUrl, apiKey: minted.plaintext });
      await page.goto(`/sessions?${params}`);
      // Both identities stay cached, each under its own key.
      await expect
        .poll(async () => (await persistedWhoami(page))[credentialDigest(minted.plaintext)], {
          timeout: POLL_TIMEOUT,
        })
        .toBe(seed?.user.id);
      expect((await persistedWhoami(page))[credentialDigest(firstKey)]).toBe(userId);
    } finally {
      await api.delete(`${path}/${minted.token.id}`);
    }
  });

  test("a Sessions only person can open a task's lineage", async ({ api, asUser, seed }) => {
    await createSessionsOnlyRole(api, userId);
    const id = seed?.tasks.completed ?? "";
    const task = await api.get<{ task: string }>(`/api/tasks/${id}`);
    const page = await (await asUser(userId)).open();
    const path = `/tasks/${id}/lineage`;
    const whoami = whoamiOk(page);
    await page.goto(path);
    await whoami;
    // The seeded task's card renders: not an error state at the right URL.
    await expect(page.getByText(task.task.slice(0, 24)).first()).toBeVisible({
      timeout: POLL_TIMEOUT,
    });
    await expect(page.getByText("Task not found")).toHaveCount(0);
    await expect(page.getByText("No access to this session")).toHaveCount(0);
    expect(new URL(page.url()).pathname).toBe(path);
  });

  test("a role whose only page was Debug still saves its description", async ({ api, page }) => {
    const name = `${PREFIX}legacy-debug`;
    const role = await api.post<Role>("/api/rbac/roles", {
      name,
      areas: { configuration: "manage" },
    });
    // What the API serves for a role stored with only Debug: Manage, no page.
    await page.route("**/api/rbac/roles", async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as { roles: (Role & { sections: string[] })[] };
      for (const entry of body.roles) if (entry.id === role.id) entry.sections = [];
      await route.fulfill({ response, json: body });
    });
    await page.goto(`/settings/roles/${role.id}`);
    await page.getByRole("textbox", { name: "Description" }).fill("Kept after Debug left");
    const saved = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/api/rbac/roles/${role.id}`) &&
        response.request().method() === "PATCH",
    );
    await page.getByRole("button", { name: "Save role" }).click();
    const response = await saved;
    expect(response.status()).toBe(200);
    expect(response.request().postDataJSON()).toEqual({ description: "Kept after Debug left" });
    await expect(page.getByText(`Saved ${name}`)).toBeVisible();
  });

  test("a demoted admin on Setup follows the first refused write", async ({ api, asUser }) => {
    await api.put(`/api/users/${userId}/roles`, { roles: ["admin"] });
    const page = await (await asUser(userId)).open();
    const whoami = whoamiOk(page);
    await page.goto("/setup?step=name");
    await whoami;
    const field = page.getByRole("textbox", { name: "Swarm name" });
    await expect(field).toBeVisible({ timeout: POLL_TIMEOUT });

    await api.put(`/api/users/${userId}/roles`, { roles: ["requester"] });
    const refused = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname.startsWith("/api/") && response.status() === 403,
    );
    await field.fill(`e2e demoted ${Date.now()}`);
    await refused;
    await expect(page.getByText("Setup is for admins.", { exact: false }).first()).toBeVisible({
      timeout: 5_000,
    });
  });

  test("Debug is admin-only: a Configuration role does not see it", async ({ api, asUser }) => {
    await giveRole(api, userId, "configuration", { areas: { configuration: "manage" } });
    const page = await (await asUser(userId)).open();
    const whoami = whoamiOk(page);
    await page.goto("/settings/configuration");
    await whoami;
    const rail = page.getByRole("navigation", { name: "Settings" }).first();
    await expect(rail.getByRole("link", { name: "Configuration", exact: true })).toBeVisible({
      timeout: POLL_TIMEOUT,
    });
    await expect(rail.getByRole("link", { name: "Debug", exact: true })).toHaveCount(0);
    await page.goto("/settings/debug");
    await expect(page).not.toHaveURL(/\/settings\/debug$/, { timeout: POLL_TIMEOUT });
  });
});
