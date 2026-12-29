import type { SeedManifest } from "../boot/manifest";

export interface Route {
  path: string;
  name: string;
  needs?: "agent" | "task" | "page" | "workflowRun";
  skip?: string;
  tag?: "@local";
  /** The feature flag of the page. Without it, the page does not exist. */
  flag?: string;
}

export const routes: Route[] = [
  { path: "/", name: "home" },
  { path: "/inbox", name: "inbox", flag: "AS_FF_NEW_INBOX", tag: "@local" },
  { path: "/agents", name: "agents" },
  { path: "/tasks", name: "tasks" },
  { path: "/sessions", name: "sessions" },
  { path: "/schedules", name: "schedules" },
  { path: "/workflows", name: "workflows" },
  { path: "/scripts", name: "scripts" },
  { path: "/approval-requests", name: "approval-requests" },
  { path: "/usage", name: "usage" },
  { path: "/usage/budgets", name: "usage-budgets" },
  { path: "/usage/metrics", name: "usage-metrics" },
  { path: "/settings/connections", name: "settings-connections" },
  { path: "/settings/appearance", name: "settings-appearance" },
  { path: "/settings/secrets", name: "settings-secrets" },
  { path: "/settings/connection-playground", name: "settings-connection-playground" },
  { path: "/settings/fetch-credentials", name: "settings-fetch-credentials" },
  { path: "/integrations/channels", name: "integrations-channels" },
  { path: "/integrations/tools", name: "integrations-tools" },
  { path: "/integrations/tools?tab=connections", name: "integrations-tools-connections" },
  { path: "/integrations/tools?tab=oauth-apps", name: "integrations-tools-oauth-apps" },
  { path: "/integrations/tools?tab=mcp", name: "integrations-tools-mcp" },
  { path: "/integrations/ai", name: "integrations-ai" },
  { path: "/settings/configuration", name: "settings-configuration" },
  { path: "/settings/models", name: "settings-models" },
  { path: "/settings/roles", name: "settings-roles" },
  { path: "/settings/roles/new", name: "settings-roles-new" },
  { path: "/settings/repos", name: "settings-repos" },
  { path: "/settings/debug", name: "settings-debug" },
  { path: "/settings/fun-stuff", name: "settings-fun-stuff" },
  { path: "/templates", name: "templates" },
  { path: "/skills", name: "skills" },
  { path: "/people", name: "people" },
  { path: "/people/unmapped", name: "people-unmapped" },
  { path: "/memory", name: "memory" },
  { path: "/pages", name: "pages" },
  { path: "/apps", name: "apps" },
  // The E2E API has no agent-fs, so Comb renders its "Files is off" state.
  { path: "/file", name: "comb" },
  { path: "/agents/:id", name: "agents-id", needs: "agent" },
  { path: "/tasks/:id", name: "tasks-id", needs: "task" },
  { path: "/sessions/:rootTaskId", name: "sessions-root-task-id", needs: "task" },
  { path: "/pages/:id", name: "pages-id", needs: "page" },
  { path: "/workflows/:id", name: "workflows-id", skip: "no seed entity yet" },
  { path: "/schedules/:id", name: "schedules-id", skip: "no seed entity yet" },
  { path: "/scripts/:id", name: "scripts-id", skip: "no seed entity yet" },
  { path: "/apps/:id", name: "apps-id", skip: "no seed entity yet" },
  { path: "/skills/:id", name: "skills-id", skip: "no seed entity yet" },
  {
    path: "/integrations/tools/mcp-servers/:id",
    name: "integrations-tools-mcp-servers-id",
    skip: "no seed entity yet",
  },
  { path: "/repos/:id", name: "repos-id", skip: "no seed entity yet" },
  { path: "/people/:id", name: "people-id", skip: "no seed entity yet" },
  { path: "/templates/:id", name: "templates-id", skip: "no seed entity yet" },
  {
    path: "/integrations/:id",
    name: "integrations-id",
    skip: "no seed entity yet",
  },
  {
    path: "/approval-requests/:id",
    name: "approval-requests-id",
    skip: "no seed entity yet",
  },
  {
    path: "/integrations/tools/connections/:id",
    name: "integrations-tools-connections-id",
    skip: "no seed entity yet",
  },
  {
    path: "/integrations/tools/oauth-apps/:id",
    name: "integrations-tools-oauth-apps-id",
    skip: "no seed entity yet",
  },
  { path: "/workflow-runs/:id", name: "workflow-runs-id", needs: "workflowRun" },
  { path: "/script-runs/:id", name: "script-runs-id", skip: "no seed entity yet" },
  { path: "/usage/metrics/:id", name: "usage-metrics-id", skip: "no seed entity yet" },
];

/** The route with its id filled from the seed, or null when the seed has no such entity. */
export function resolveRoute(route: Route, seed: SeedManifest): string | null {
  if (!route.needs) return route.path;
  const id =
    route.needs === "agent"
      ? seed.agents.workerA
      : route.needs === "task"
        ? seed.tasks.inProgress
        : route.needs === "workflowRun"
          ? seed.workflowRuns?.foreach
          : seed.pages.public.id;
  return id ? route.path.replace(/:[^/]+/, id) : null;
}
