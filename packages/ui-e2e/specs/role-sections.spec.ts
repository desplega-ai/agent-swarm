import { createHash } from "node:crypto";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures";
import { deleteUser } from "../fixtures/delete-user";

interface Role {
  id: string;
  name: string;
}

/** A role write: a level per area and the pages. */
interface RoleAccess {
  areas: Record<string, string>;
  sections: string[];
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

function sidebar(page: Page) {
  return page.locator('[data-slot="sidebar"]').first();
}

/** The product pages of a sidebar: the nav groups and the footer, without the brand row. */
function productLinks(nav: Locator) {
  return nav.locator('[data-sidebar="content"], [data-sidebar="footer"]').getByRole("link");
}

/** The Giveaway, which every role sees, then the person's own pages: Sessions and Settings. */
const SESSIONS_ONLY_LINKS = [/^Giveaway/, /^Sessions$/, /^Settings$/];

/** The next successful whoami answer. */
function whoamiOk(page: Page) {
  return page.waitForResponse(
    (response) => response.url().endsWith("/api/whoami") && response.ok(),
  );
}

/**
 * Waits for the new-session composer to focus itself. Its lazy editor takes
 * focus once loaded; on a slow runner that lands after the palette opens and
 * pulls a fill out of the palette's search box.
 */
function composerFocused(page: Page) {
  return expect(page.locator('[contenteditable="true"]')).toBeFocused({ timeout: POLL_TIMEOUT });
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
  "/people": "People",
  "/settings/roles": "Roles",
  "/settings/secrets": "Secrets",
};

/** The pages that only a grants-all role sees: no area lists them. */
const ADMIN_PATHS = ["/people", "/settings/roles", "/settings/secrets", "/settings/debug"];

/** Every 403 from the API that `page` gets from now on. */
function collect403s(page: Page): string[] {
  const refused: string[] = [];
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (response.status() === 403 && url.pathname.startsWith("/api")) {
      refused.push(`${response.request().method()} ${url.pathname}`);
    }
  });
  return refused;
}

/** Opens every collapsed sidebar group (Build starts collapsed), so its links render. */
async function expandGroups(nav: Locator) {
  const collapsed = nav.locator('[data-sidebar="content"] button[aria-expanded="false"]');
  for (let i = 0; i < 10 && (await collapsed.count()) > 0; i++) await collapsed.first().click();
}

/** A `visibilitychange` on window: what react-query reads as a window focus. */
function focusTab(page: Page) {
  return page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
}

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
    const response = await route.fetch({ maxRetries: 2 });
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
    const response = await route.fetch({ maxRetries: 2 });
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

/** A phone on a swarm with no worker online: the health sheet offers worker commands. */
async function noWorkerOnPhone(tab: Page, apiUrl: string) {
  await tab.setViewportSize({ width: 390, height: 844 });
  await tab.route(`${apiUrl}/status`, async (route) => {
    const response = await route.fetch({ maxRetries: 2 });
    const body = await response.json();
    await route.fulfill({
      response,
      json: {
        ...body,
        health: "broken",
        activity: { ...body.activity, agents_online: 1, leads_online: 1 },
      },
    });
  });
}

/** Menu, then its Swarm health row: the phone's health sheet. */
async function openPhoneHealth(tab: Page) {
  await tab.getByRole("button", { name: /^Menu/ }).click();
  const row = tab.getByRole("dialog").getByRole("button", { name: "Swarm health: Setup required" });
  await row.click();
  const health = tab.getByRole("dialog", { name: "Swarm health" });
  await expect(health.getByText("Setup required").first()).toBeVisible();
  return health;
}

/** The worker setup block: its heading, a start command and its Copy button. */
async function expectWorkerCommand(health: Locator) {
  await expect(health.getByText("Start a worker", { exact: true })).toBeVisible();
  await expect(health.locator("pre")).toContainText(/docker/i);
  await expect(health.getByRole("button", { name: "Copy command" })).toBeVisible();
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
    // Let the persister write the answer (it writes at most every 5 s).
    await expect
      .poll(async () => Object.values(await persistedWhoami(page)), { timeout: POLL_TIMEOUT })
      .toContain(userId);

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

  // A test per preset, so the walks spread over the workers.
  for (const preset of PRESETS) {
    test(`every page the ${preset.name} preset lists loads with no 403`, async ({
      api,
      asUser,
    }) => {
      test.setTimeout(360_000);
      // Open the runtime pools gate, so its page is part of the walk.
      await api.put("/api/config", {
        scope: "global",
        key: "RUNTIME_POOLS_ENABLED",
        value: "true",
      });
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
      } finally {
        const { configs } = await api.get<{ configs: { id: string; key: string }[] }>(
          "/api/config?scope=global",
        );
        const flag = configs.find((config) => config.key === "RUNTIME_POOLS_ENABLED");
        if (flag) await api.delete(`/api/config/${flag.id}`);
      }
    });
  }

  test("an admission 403 refetches whoami, and a demoted tab follows without a reload", async ({
    api,
    asUser,
  }) => {
    await giveRole(api, userId, "tasks", {
      areas: { "sessions-tasks": "manage" },
      sections: ["sessions", "tasks"],
    });
    const page = await (await asUser(userId)).open();
    const nav = sidebar(page);
    // By href, not by role: the open dialog hides the sidebar from role queries.
    const tasksLink = nav.locator('a[href="/tasks"]:visible');
    const first = whoamiOk(page);
    await page.goto("/tasks");
    await first;
    // Tasks sits in the Build group, which starts collapsed.
    await expandGroups(nav);
    await expect(tasksLink).toBeVisible();
    await page.getByRole("button", { name: "New task" }).click();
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
    await expandGroups(nav);
    await expect(tasksLink).toHaveCount(0);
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

  test("a Viewer keeps their page sessions in the panel, and a role with no pages is told it cannot start sessions", async ({
    api,
    asUser,
  }) => {
    // As a Requester, the person starts a session about Appearance.
    await api.put(`/api/users/${userId}/roles`, { roles: ["requester"] });
    const user = await asUser(userId);
    const root = await user.api.post<{ id: string }>("/api/tasks", {
      task: "e2e viewer panel session",
      source: "ui",
      contextKey: `task:ui:route:settings.appearance:${crypto.randomUUID()}`,
      requestedByUserId: userId,
    });
    await api.post(`/api/tasks/${root.id}/cancel`, {});

    // A Viewer reads Sessions: the panel keeps the session and the picker, with no create control.
    await api.put(`/api/users/${userId}/roles`, { roles: ["viewer"] });
    const page = await user.open();
    let whoami = whoamiOk(page);
    await page.goto("/settings/appearance");
    await whoami;
    await page.getByRole("button", { name: "Session about this page" }).click();
    const panel = page.getByTestId("session-panel");
    await panel.getByRole("combobox", { name: "Sessions for this page" }).click();
    const list = page.locator('ul[aria-label="Sessions"]');
    await expect(list.getByRole("button", { name: /e2e viewer panel session/ })).toBeVisible({
      timeout: POLL_TIMEOUT,
    });
    await expect(list.getByRole("button", { name: "New session" })).toHaveCount(0);
    await list.getByRole("button", { name: /e2e viewer panel session/ }).click();
    await expect(panel.getByRole("link", { name: "Open in Sessions" })).toBeVisible();
    await expect(panel.getByText("e2e viewer panel session").first()).toBeVisible({
      timeout: POLL_TIMEOUT,
    });
    await expect(panel.getByRole("button", { name: "Start session" })).toHaveCount(0);

    // No pages: the notice only, even with that session stored as the last pick.
    await giveRole(api, userId, "zero", { areas: {}, sections: [] });
    whoami = whoamiOk(page);
    await page.reload();
    await whoami;
    // The panel stays open across the reload; a click here would close it.
    await expect(page.getByText("Your role cannot start sessions.")).toBeVisible();
    await expect(page.getByText(/can read sessions/)).toHaveCount(0);
    // No session picker either: there is nothing to pick or start.
    await expect(page.getByRole("combobox", { name: "Sessions for this page" })).toHaveCount(0);
  });

  test("a demoted admin on Configuration follows the refused Reload config", async ({
    api,
    asUser,
  }) => {
    await api.put(`/api/users/${userId}/roles`, { roles: ["admin"] });
    const page = await (await asUser(userId)).open();
    const first = whoamiOk(page);
    await page.goto("/settings/configuration");
    await first;
    const reload = page.getByRole("button", { name: "Reload config" });
    await expect(reload).toBeVisible({ timeout: POLL_TIMEOUT });
    // A reload would drop this marker.
    await page.evaluate(() => {
      document.documentElement.dataset.e2eSameDocument = "1";
    });

    await api.put(`/api/users/${userId}/roles`, { roles: ["viewer"] });
    const refused = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/config/reload" &&
        response.request().method() === "POST" &&
        response.status() === 403,
    );
    await reload.click();
    await refused;
    // A Viewer does not see Configuration: the tab leaves it, without a reload.
    await expect(page).not.toHaveURL(/\/settings\/configuration$/, { timeout: 5_000 });
    await expect(page.locator("html")).toHaveAttribute("data-e2e-same-document", "1");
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
      await focusTab(page);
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
      .poll(async () => (await persistedWhoami(page))[credentialDigest(firstKey)], {
        timeout: POLL_TIMEOUT,
      })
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
      .poll(async () => (await persistedWhoami(page))[credentialDigest(firstKey)], {
        timeout: POLL_TIMEOUT,
      })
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
      const response = await route.fetch({ maxRetries: 2 });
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

  test("a Configuration Manage role sees no admin page: Debug, People, Roles, Secrets", async ({
    api,
    asUser,
  }) => {
    await giveRole(api, userId, "configuration", { areas: { configuration: "manage" } });
    const page = await (await asUser(userId)).open();
    const whoami = whoamiOk(page);
    await page.goto("/settings/configuration");
    await whoami;
    const rail = page.getByRole("navigation", { name: "Settings" }).first();
    await expect(rail.getByRole("link", { name: "Configuration", exact: true })).toBeVisible({
      timeout: POLL_TIMEOUT,
    });
    await expandGroups(sidebar(page));
    for (const name of ["Debug", "People", "Roles", "Secrets"]) {
      await expect(rail.getByRole("link", { name, exact: true }), name).toHaveCount(0);
      await expect(sidebar(page).getByRole("link", { name, exact: true }), name).toHaveCount(0);
    }
    for (const path of ADMIN_PATHS) {
      await page.goto(path);
      await expect(page, path).not.toHaveURL(new RegExp(`${path}$`), { timeout: POLL_TIMEOUT });
    }
  });

  test("T9: an open tab follows a demotion at the first refusal and a promotion on focus", async ({
    api,
    asUser,
  }) => {
    await giveRole(api, userId, "t9-tasks", {
      areas: { "sessions-tasks": "manage" },
      sections: ["sessions", "tasks"],
    });
    await api.post("/api/rbac/roles", {
      name: `${PREFIX}t9-reader`,
      areas: { "sessions-tasks": "view" },
      sections: ["sessions"],
    });
    const page = await (await asUser(userId)).open();
    // A fake clock that runs in real time, so the test can pass whoami's
    // one-minute freshness without waiting for it.
    await page.clock.install();
    const nav = sidebar(page);
    const tasksLink = nav.getByRole("link", { name: "Tasks", exact: true });
    const first = whoamiOk(page);
    await page.goto("/tasks");
    await first;
    await expandGroups(nav);
    await expect(tasksLink).toBeVisible();
    await page.getByRole("button", { name: "New task" }).click();
    const dialog = page.getByRole("dialog", { name: "Create task" });
    await fillTaskDescription(dialog, "e2e t9 demoted");
    // A reload would drop this marker.
    await page.evaluate(() => {
      document.documentElement.dataset.e2eSameDocument = "1";
    });

    // Demote: the next gated click is refused, and the tab follows at once.
    await api.put(`/api/users/${userId}/roles`, { roles: [`${PREFIX}t9-reader`] });
    const refused = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/tasks" &&
        response.request().method() === "POST" &&
        response.status() === 403,
    );
    await dialog.getByRole("button", { name: "Create task", exact: true }).click();
    await refused;
    await expect(page).toHaveURL(/\/sessions$/, { timeout: 5_000 });
    await expect(productLinks(nav)).toHaveText(SESSIONS_ONLY_LINKS);

    // Age whoami past its minute while still demoted, and let the reads that
    // the jump starts finish, so no earlier answer can pass for the next one.
    await page.clock.fastForward(61_000);
    await page.waitForLoadState("networkidle");
    await expect(productLinks(nav)).toHaveText(SESSIONS_ONLY_LINKS);

    // Promote: a return to the tab sends a new whoami, and it shows the page.
    await api.put(`/api/users/${userId}/roles`, { roles: [`${PREFIX}t9-tasks`] });
    const refetch = page.waitForRequest(
      (request) => new URL(request.url()).pathname === "/api/whoami",
    );
    await focusTab(page);
    const refetched = await (await refetch).response();
    expect(refetched?.ok()).toBe(true);
    // Tasks sits in the Build group: open it once the group is back.
    await expect
      .poll(
        async () => {
          await expandGroups(nav);
          return tasksLink.count();
        },
        { timeout: 5_000 },
      )
      .toBe(1);
    await expect(page.locator("html")).toHaveAttribute("data-e2e-same-document", "1");
  });

  test("T10: an admin user token walks People, Roles, Secrets and Debug with no 403", async ({
    api,
    asUser,
  }) => {
    await api.put(`/api/users/${userId}/roles`, { roles: ["admin"] });
    const page = await (await asUser(userId)).open();
    const refused = collect403s(page);
    // Content each page renders from its own reads.
    const owned: Record<string, Locator> = {
      "/people": page.getByRole("row").filter({ hasText: "Sections person" }).first(),
      "/settings/roles": page.getByRole("gridcell", { name: /^admin/ }),
      "/settings/secrets": page
        .getByRole("gridcell")
        .first()
        .or(page.getByText("No configuration entries")),
      // The explorer's table list, read from the database.
      "/settings/debug": page.getByText("agent_tasks", { exact: true }),
    };
    for (const path of ADMIN_PATHS) {
      const whoami = whoamiOk(page);
      await page.goto(path);
      await whoami;
      await expect(owned[path], `renders ${path}`).toBeVisible({ timeout: POLL_TIMEOUT });
      expect(new URL(page.url()).pathname, `stays on ${path}`).toBe(path);
    }
    expect(refused).toEqual([]);
  });

  test("T11: a requester's Home links to no page the role hides", async ({
    api,
    asUser,
    page,
    swarm,
  }) => {
    // The requester's pages: an internal link must open one of them.
    const allowed = EVERYDAY.map((section) => SECTION_PATHS[section]).filter(
      (path) => path !== "/",
    );
    const allowedHref = (href: string) => {
      const path = href.split(/[?#]/)[0];
      return (
        path === "/" ||
        // TV mode sits outside the app shell, guarded by `<SectionRoute section="home">`.
        path === "/activity/tv" ||
        allowed.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))
      );
    };
    // A GitHub check that needs attention: its Fix link opens the integration's page.
    const githubCheck = (tab: Page) =>
      tab.route(`${swarm.apiUrl}/status`, async (route) => {
        const response = await route.fetch({ maxRetries: 2 });
        const body = (await response.json()) as { setup: { id: string }[] };
        const github = {
          id: "github",
          label: "E2E GitHub needs attention",
          state: "configured",
          action_url: "/integrations/github",
        };
        const setup = [...body.setup.filter((milestone) => milestone.id !== "github"), github];
        await route.fulfill({ response, json: { ...body, setup } });
      });
    const internalLinks = (tab: Page) =>
      tab
        .locator("main a[href^='/']")
        .evaluateAll((links) => links.map((link) => link.getAttribute("href") ?? ""));

    // The operator's Home links to the integration, so the check has teeth.
    await githubCheck(page);
    await page.goto("/");
    await expect(page.locator('main a[href="/integrations/github"]')).toBeVisible({
      timeout: POLL_TIMEOUT,
    });

    await api.put(`/api/users/${userId}/roles`, { roles: ["requester"] });
    const person = await asUser(userId);
    // An item of the person's own, on a page the role lists.
    await person.api.post("/api/checklist/items", {
      kind: "custom",
      label: "E2E open my tasks",
      scope: "user",
      href: "/tasks",
    });
    const tab = await person.open();
    await githubCheck(tab);
    const whoami = whoamiOk(tab);
    await tab.goto("/");
    await whoami;
    const main = tab.locator("main");
    await expect(main.getByText("E2E open my tasks")).toBeVisible({ timeout: POLL_TIMEOUT });
    await expect(main.locator('a[href="/tasks"]').first()).toBeVisible();
    await expect(main.getByText("E2E GitHub needs attention")).toBeVisible();
    expect((await internalLinks(tab)).filter((href) => !allowedHref(href))).toEqual([]);
  });

  test("T12: whoami without sections shows the pages every role saw before roles listed pages", async ({
    api,
    asUser,
    swarm,
  }) => {
    await createSessionsOnlyRole(api, userId);
    const page = await (await asUser(userId)).open();
    // Files is on, so its page can show.
    await page.route(`${swarm.apiUrl}/status`, async (route) => {
      const response = await route.fetch({ maxRetries: 2 });
      const body = (await response.json()) as { agent_fs?: { comb?: Record<string, unknown> } };
      const comb = { ...body.agent_fs?.comb, enabled: true, api_url: `${swarm.apiUrl}/agentfs` };
      await route.fulfill({ response, json: { ...body, agent_fs: { ...body.agent_fs, comb } } });
    });
    await page.route("**/api/whoami", async (route) => {
      const response = await route.fetch({ maxRetries: 2 });
      const body = (await response.json()) as { grants?: Record<string, unknown> };
      const { sections: _sections, ...grants } = body.grants ?? {};
      await route.fulfill({ response, json: { ...body, grants } });
    });
    const whoami = whoamiOk(page);
    await page.goto("/tasks");
    await whoami;
    const nav = sidebar(page);
    await expect(nav.getByRole("link", { name: "Home", exact: true })).toBeVisible();
    await expandGroups(nav);
    // The Giveaway, every page of LEGACY_OPEN_SECTIONS (src/rbac/sections.ts), then Settings.
    await expect(productLinks(nav)).toHaveText([
      /^Giveaway/,
      /^Home$/,
      /^Sessions$/,
      /^Files$/,
      /^Pages$/,
      /^Apps$/,
      /^Approvals$/,
      /^Agents$/,
      /^Tasks$/,
      /^Settings$/,
    ]);
    expect(new URL(page.url()).pathname).toBe("/tasks");
  });

  test("T13: after a demotion, the palette offers no hidden page and nothing is refused", async ({
    api,
    asUser,
  }) => {
    await giveRole(api, userId, "builder", {
      areas: { "sessions-tasks": "manage", automations: "manage", "agents-runtime": "view" },
      sections: ["sessions", "tasks", "workflows", "schedules", "agents"],
    });
    const page = await (await asUser(userId)).open();
    // A fake clock that runs in real time: it ages whoami and runs the
    // palette's debounce.
    await page.clock.install();
    const whoami = whoamiOk(page);
    await page.goto("/sessions");
    await whoami;
    await composerFocused(page);
    const palette = page.getByRole("dialog");
    const search = palette.getByRole("combobox");
    // Two picks: a page, and one more, so Recent has both.
    for (const name of ["Workflows", "Schedules"]) {
      await page.keyboard.press("ControlOrMeta+k");
      await search.fill(name);
      await palette
        .getByRole("option", { name: new RegExp(`^${name}`) })
        .first()
        .click();
      await expect(page).toHaveURL(new RegExp(`/${name.toLowerCase()}$`));
    }
    await page.keyboard.press("ControlOrMeta+k");
    const recent = palette.getByRole("group", { name: "Recent" });
    await expect(recent.getByRole("option", { name: /Workflows/ })).toBeVisible();
    await page.keyboard.press("Escape");
    // A reload would drop this marker.
    await page.evaluate(() => {
      document.documentElement.dataset.e2eSameDocument = "1";
    });

    // Demote to Sessions and Tasks. The tab learns it in the same document:
    // a return to the tab once whoami is a minute old.
    await giveRole(api, userId, "reader", {
      areas: { "sessions-tasks": "manage" },
      sections: ["sessions", "tasks"],
    });
    await page.clock.fastForward(61_000);
    const fresh = whoamiOk(page);
    await focusTab(page);
    await fresh;
    // Schedules is hidden now: the tab lands on Sessions, without a reload.
    await expect(page).toHaveURL(/\/sessions$/, { timeout: POLL_TIMEOUT });
    await expect(sidebar(page).locator('a[href="/workflows"]')).toHaveCount(0);
    await expect(page.locator("html")).toHaveAttribute("data-e2e-same-document", "1");
    await composerFocused(page);
    const refused = collect403s(page);
    // Every request that carries the search text, by path.
    const query = "zqxe2et13";
    const searched: string[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if ([...url.searchParams.values()].includes(query)) searched.push(url.pathname);
    });

    await page.keyboard.press("ControlOrMeta+k");
    await expect(search).toBeVisible();
    await expect(palette.getByRole("option", { name: /Workflows|Schedules/ })).toHaveCount(0);
    // Tasks still searches, so the providers ran for this text.
    const tasksSearch = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/tasks" &&
        new URL(response.url()).searchParams.get("search") === query,
    );
    await search.fill(query);
    await page.clock.runFor(200);
    expect((await tasksSearch).ok()).toBe(true);
    // Search providers of hidden pages send nothing.
    expect(searched).toContain("/api/tasks");
    expect(
      searched.filter((path) =>
        ["/api/workflows", "/api/scheduled-tasks", "/api/agents"].includes(path),
      ),
    ).toEqual([]);
    await page.keyboard.press("Escape");
    expect(refused).toEqual([]);
  });

  test("T16: a suspended person's open tab shows the access screen, not the dashboard", async ({
    api,
    asUser,
  }) => {
    await createSessionsOnlyRole(api, userId);
    const page = await (await asUser(userId)).open();
    const whoami = whoamiOk(page);
    await page.goto("/sessions");
    await whoami;
    const nav = sidebar(page);
    await expect(productLinks(nav)).toHaveText(SESSIONS_ONLY_LINKS);
    await api.patch(`/api/users/${userId}`, { status: "suspended" });
    try {
      // The next poll answers 401, and the shell checks once.
      await expect(page.getByText(/^Your access to .+ ended$/)).toBeVisible({ timeout: 30_000 });
      await expect(
        page.getByText("An admin suspended your user or revoked your token.", { exact: false }),
      ).toBeVisible();
      await expect(productLinks(nav)).toHaveCount(0);
      // No page opens behind it.
      await page.goto("/workflows");
      await expect(page.getByText(/^Your access to .+ ended$/)).toBeVisible({ timeout: 30_000 });
      await expect(page.locator('[data-sidebar="content"]')).toHaveCount(0);
    } finally {
      await api.patch(`/api/users/${userId}`, { status: "active" });
    }
  });

  test("T17: a Sessions only person on a phone sees no worker setup in Setup required", async ({
    api,
    asUser,
    page: operator,
    swarm,
  }) => {
    // The operator key gets the worker commands.
    await noWorkerOnPhone(operator, swarm.apiUrl);
    await operator.goto("/sessions");
    await expectWorkerCommand(await openPhoneHealth(operator));

    await createSessionsOnlyRole(api, userId);
    const page = await (await asUser(userId)).open();
    await noWorkerOnPhone(page, swarm.apiUrl);
    const whoami = whoamiOk(page);
    await page.goto("/sessions");
    await whoami;
    // The sheet lists only the person's pages, with every group open.
    await page.getByRole("button", { name: "Toggle Sidebar" }).first().click();
    const sheet = page.locator('[data-slot="sidebar"][data-mobile="true"]');
    await expect(productLinks(sheet).first()).toBeVisible();
    await expandGroups(sheet);
    await expect(productLinks(sheet)).toHaveText(SESSIONS_ONLY_LINKS);
    const fresh = whoamiOk(page);
    await page.reload();
    await fresh;

    const health = await openPhoneHealth(page);
    await expect(health.getByText("Start a worker", { exact: true })).toHaveCount(0);
    await expect(health.getByText(/docker|kubectl|helm/i)).toHaveCount(0);
    await expect(health.getByText("Ask an admin to start a worker.")).toBeVisible();
  });

  test("T17: the worker commands wait for whoami, then show for an admin", async ({
    api,
    asUser,
    swarm,
  }) => {
    await api.put(`/api/users/${userId}/roles`, { roles: ["admin"] });
    const page = await (await asUser(userId)).open();
    await noWorkerOnPhone(page, swarm.apiUrl);
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/whoami", async (route) => {
      await held;
      await route.continue();
    });
    await page.goto("/sessions");

    // Grants unknown: neither the commands nor the note for other roles.
    const health = await openPhoneHealth(page);
    await expect(health.getByText("Start a worker", { exact: true })).toHaveCount(0);
    await expect(health.getByText("Ask an admin to start a worker.")).toHaveCount(0);

    const whoami = whoamiOk(page);
    release();
    await whoami;
    await expectWorkerCommand(health);
  });
});
