import type { Page } from "@playwright/test";
import { test } from "../fixtures";
import { deleteUser } from "../fixtures/delete-user";

export interface Role {
  id: string;
  name: string;
}

export interface RolesResponse {
  roles: Role[];
  areas: { id: string; pages: string[] }[];
}

export const PREFIX = "e2e-sections-";
/** whoami answers after the persisted copy, and a role write needs a refetch. */
export const POLL_TIMEOUT = 15_000;

/** The page each section opens, for the walk over every visible page. */
export const SECTION_PATHS: Record<string, string> = {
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

export const EVERYDAY = [
  "home",
  "sessions",
  "files",
  "pages",
  "apps",
  "approvals",
  "agents",
  "tasks",
];

/** The next successful whoami answer. */
export function whoamiOk(page: Page) {
  return page.waitForResponse(
    (response) => response.url().endsWith("/api/whoami") && response.ok(),
  );
}

/** A Home element, and the breadcrumb leaf of every other page: the page rendered. */
export function ready(page: Page, path: string) {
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

/** Each test gets its own "Sections person"; the person and the test's roles are deleted after it. */
export function sectionsPerson(onUser: (userId: string) => void) {
  let userId = "";

  test.beforeEach(async ({ api, seed }) => {
    test.skip(!seed, "needs the seeded lead to delete the test user");
    const created = await api.post<{ user: { id: string } }>("/api/users", {
      name: "Sections person",
      email: `e2e-sections-${Date.now()}@example.com`,
    });
    userId = created.user.id;
    onUser(userId);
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
}
