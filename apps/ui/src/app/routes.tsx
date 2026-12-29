import {
  BarChart3,
  Blocks,
  BookOpen,
  Boxes,
  Brain,
  Bug,
  Cable,
  ClipboardCheck,
  Clock,
  Contact,
  Cpu,
  FileClock,
  FileText,
  FlaskConical,
  FolderGit2,
  FolderOpen,
  Gift,
  Globe,
  Inbox,
  Key,
  KeyRound,
  Layers,
  LayoutDashboard,
  LayoutGrid,
  LineChart,
  Link2,
  ListTodo,
  MessageSquare,
  MessagesSquare,
  Network,
  Palette,
  PartyPopper,
  PiggyBank,
  Plus,
  ShieldCheck,
  SlidersHorizontal,
  Store,
  UserSearch,
  Users,
  Wallet,
  Workflow,
  Wrench,
} from "lucide-react";
import { type ReactNode, Suspense } from "react";
import { Navigate, type Params, type RouteObject } from "react-router-dom";
import { RootLayout } from "@/components/layout/root-layout";
import { SectionRoute } from "@/components/layout/section-route";
import { LinkPreviewScope } from "@/components/link-preview/link-preview-state";
import { lazyRoute } from "@/components/shared/app-update-prompt";
import { HiveLoadingScreen } from "@/components/shared/hive-loading-screen";
import { SettingsLayout } from "@/pages/settings/settings-layout";
import { UsageLayout } from "@/pages/usage/usage-layout";
// Relative, not `@/`: `routes.test.ts` loads this file under `bun test`.
import {
  nav,
  type PageSections,
  type RouteSection,
  unlisted,
} from "../lib/command-palette/route-meta";
import {
  connectPagePath,
  INTEGRATIONS,
  type IntegrationCategory,
} from "../lib/integrations-catalog";
import { MARKETPLACE_NAME } from "../lib/marketplace-name";
import { loadModelsSnapshot } from "../lib/models-snapshot";
import { RBAC_ROLES_MIN_VERSION } from "../lib/rbac-roles";
import { SESSIONS_V2_MIN_VERSION } from "../lib/sessions-v2";
import { ADMIN_ONLY_PAGE } from "../lib/use-can";
import { RouteRedirect } from "./route-redirect";
import { SessionsRoute as SessionsPage } from "./sessions-route";

/**
 * A page whose model pickers pick defaults on their first render also waits
 * for the lazily loaded models.dev snapshot (`lib/models-snapshot.ts`), as it
 * did when the snapshot sat in the entry chunk. A failed load does not block it.
 */
function withModelsSnapshot<T>(load: () => Promise<T>): () => Promise<T> {
  return () => Promise.all([load(), loadModelsSnapshot().catch(() => null)]).then(([mod]) => mod);
}

const UnifiedHome = lazyRoute(() => import("@/pages/home/unified-home"));
// List pages without a picker that picks on mount skip the wait: their model labels fill in late.
const AgentsPage = lazyRoute(() => import("@/pages/agents/page"));
const AgentDetailPage = lazyRoute(withModelsSnapshot(() => import("@/pages/agents/[id]/page")));
// `?new=true` opens the create dialog, with its effort picker, on first render.
const ArtifactsPage = lazyRoute(() => import("@/pages/artifacts/page"));
const TasksPage = lazyRoute(withModelsSnapshot(() => import("@/pages/tasks/page")));
const TaskDetailPage = lazyRoute(withModelsSnapshot(() => import("@/pages/tasks/[id]/page")));
const TaskLineagePage = lazyRoute(() => import("@/pages/tasks/[id]/lineage/page"));
const SchedulesPage = lazyRoute(() => import("@/pages/schedules/page"));
const ScheduleDetailPage = lazyRoute(
  withModelsSnapshot(() => import("@/pages/schedules/[id]/page")),
);
const UsageContent = lazyRoute(() =>
  import("@/pages/usage/usage-content").then((m) => ({ default: m.UsageContent })),
);
const BudgetsPage = lazyRoute(() => import("@/pages/budgets/page"));
const SavingsPage = lazyRoute(() =>
  import("@/pages/usage/savings-page").then((m) => ({ default: m.SavingsPage })),
);
const ConnectionsPage = lazyRoute(() => import("@/pages/settings/connections-page"));
const AppearancePage = lazyRoute(() => import("@/pages/settings/appearance-page"));
const SecretsPage = lazyRoute(() => import("@/pages/settings/secrets-page"));
const ConfigurationPage = lazyRoute(() => import("@/pages/settings/configuration-page"));
const ModelsSettingsPage = lazyRoute(
  withModelsSnapshot(() => import("@/pages/settings/models-page")),
);
const ExtensionsPage = lazyRoute(() => import("@/pages/settings/extensions-page"));
const InboxPage = lazyRoute(() => import("@/pages/inbox/page"));
const MarketplacePage = lazyRoute(() => import("@/pages/marketplace/marketplace-page"));
const MarketplacePackagePage = lazyRoute(() => import("@/pages/marketplace/package-page"));
const ExtensionCatalogPage = lazyRoute(() => import("@/pages/settings/extension-catalog-page"));
const RolesPage = lazyRoute(() => import("@/pages/settings/roles-page"));
const RoleDetailPage = lazyRoute(() => import("@/pages/settings/role-detail-page"));
const RuntimePoolsPage = lazyRoute(() => import("@/pages/settings/runtime-pools-page"));
const RuntimePoolDetailPage = lazyRoute(() => import("@/pages/settings/runtime-pool-detail-page"));
const RuntimeControllersPage = lazyRoute(() => import("@/pages/settings/runtime-controllers-page"));
const IntegrationDetailPage = lazyRoute(() => import("@/pages/integrations/[id]/page"));
const ReposPage = lazyRoute(() => import("@/pages/repos/page"));
const RepoDetailPage = lazyRoute(() => import("@/pages/repos/[id]/page"));
const WorkflowsPage = lazyRoute(() => import("@/pages/workflows/page"));
const WorkflowDetailPage = lazyRoute(() => import("@/pages/workflows/[id]/page"));
const WorkflowRunDetailPage = lazyRoute(() => import("@/pages/workflow-runs/[id]/page"));
const ScriptConnectionDetailPage = lazyRoute(() => import("@/pages/connections/[id]/page"));
const OAuthAppDetailPage = lazyRoute(() => import("@/pages/connections/oauth-apps/[id]/page"));
const ScriptsPage = lazyRoute(() => import("@/pages/scripts/page"));
const ScriptDetailPage = lazyRoute(() => import("@/pages/scripts/[id]/page"));
const ScriptRunDetailPage = lazyRoute(() => import("@/pages/script-runs/[id]/page"));
const TemplatesPage = lazyRoute(() => import("@/pages/templates/page"));
const TemplateDetailPage = lazyRoute(() => import("@/pages/templates/[id]/page"));
const TemplateVersionDetailPage = lazyRoute(
  () => import("@/pages/templates/[id]/history/[version]/page"),
);
const ApprovalRequestsPage = lazyRoute(() => import("@/pages/approval-requests/page"));
const ApprovalRequestDetailPage = lazyRoute(() => import("@/pages/approval-requests/[id]/page"));
const McpServerDetailPage = lazyRoute(() => import("@/pages/mcp-servers/[id]/page"));
const SkillsPage = lazyRoute(() => import("@/pages/skills/page"));
const SkillDetailPage = lazyRoute(() => import("@/pages/skills/[id]/page"));
const ChannelsPage = lazyRoute(() => import("@/pages/connect-pages/channels-page"));
const ToolsPage = lazyRoute(() => import("@/pages/connect-pages/tools-page"));
const AiProvidersPage = lazyRoute(() => import("@/pages/connect-pages/ai-page"));
const ConnectionPlaygroundPage = lazyRoute(
  () => import("@/pages/settings/connection-playground-page"),
);
const FetchCredentialsPage = lazyRoute(() => import("@/pages/settings/fetch-credentials-page"));
const PeoplePage = lazyRoute(() => import("@/pages/people/page"));
const PersonDetailPage = lazyRoute(() => import("@/pages/people/[id]/page"));
const DebugPage = lazyRoute(() => import("@/pages/debug/page"));
const MemoryPage = lazyRoute(() => import("@/pages/memory/page"));
const MetricsPage = lazyRoute(() => import("@/pages/metrics/page"));
const PageDetailPage = lazyRoute(() => import("@/pages/pages/[id]/page"));
const PagesListingPage = lazyRoute(() => import("@/pages/pages/page"));
const AppsListingPage = lazyRoute(() => import("@/pages/apps/page"));
const AppDetailPage = lazyRoute(() => import("@/pages/apps/[id]/page"));
const CombPage = lazyRoute(() => import("@/pages/comb/page"));
const NotFoundPage = lazyRoute(() => import("@/pages/not-found/page"));
/**
 * A page that a role can hide (`SectionRoute`). Its palette entry names the
 * same section, and a detail page takes the section of its list (both
 * checked in `routes.test.tsx`).
 */
const guard = (section: RouteSection, element: ReactNode) => (
  <SectionRoute section={section}>{element}</SectionRoute>
);

const CONNECT_SECTIONS = ["channels", "tools", "ai-providers"] as const;

/** An integration sits under the Connect page that lists it; an unknown id under any of them. */
function integrationSection({ id }: Params): PageSections {
  const def = INTEGRATIONS.find((item) => item.id === id);
  if (!def) return CONNECT_SECTIONS;
  if (def.category === "comm") return "channels";
  return def.category === "llm" ? "ai-providers" : "tools";
}

const SetupPage = lazyRoute(withModelsSnapshot(() => import("@/pages/setup/page")));
const ConnectPage = lazyRoute(() => import("@/pages/connect/page"));
const FsContinuePage = lazyRoute(() => import("@/pages/fs-continue/page"));
const JoinPage = lazyRoute(() => import("@/pages/join/page"));
const WrappedPage = lazyRoute(() => import("@/pages/wrapped/page"));
const FunStuffPage = lazyRoute(() => import("@/pages/settings/fun-stuff-page"));
const ActivityTvPage = lazyRoute(() => import("@/pages/activity-tv/page"));

/**
 * Dev-only routes. `/dev/embed-test` mounts an `<AppSurface>` outside the
 * `/apps` tier — the standing proof that the app runtime is embeddable
 * anywhere in the dashboard.
 *
 * The `lazyRoute(() => import(…))` lives INSIDE the `import.meta.env.DEV` branch on
 * purpose: at module scope it would be an unconditional dynamic import, and
 * the dev page would be emitted as a (dead but shipped) chunk in production
 * builds. Behind the constant-folded flag the whole branch is dropped.
 */
function devRouteTable(): RouteObject[] {
  if (!import.meta.env.DEV) return [];
  const DevEmbedTestPage = lazyRoute(() => import("@/pages/dev/embed-test/page"));
  return [
    { path: "dev/embed-test", element: <DevEmbedTestPage />, handle: unlisted("dev-only page") },
  ];
}

const devRoutes: RouteObject[] = devRouteTable();

/**
 * Backward-compat redirect table: every old URL that moved maps to its new
 * location, so no old link 404s. `RouteRedirect` keeps the query and the
 * hash. Routes nested under a layout (`settings/*`) carry their own redirect
 * entries next to their siblings.
 */
const REDIRECTS: Record<string, string> = {
  dashboard: "/",
  budgets: "/usage/budgets",
  config: "/settings/connections",
  keys: "/integrations/ai",
  repos: "/settings/repos",
  debug: "/settings/debug",
  metrics: "/usage/metrics",
  // The standalone script-runs list folded into the Scripts page's Runs tab.
  "script-runs": "/scripts?tab=runs",
  // Connect owns `/integrations`; its first page is Tools.
  integrations: "/integrations/tools",
  "mcp-servers": "/integrations/tools?tab=mcp",
};

const REDIRECT = unlisted("redirect", { searchOptOut: "redirect" });

/** Old `/connections?tab=` values: two moved to Settings › Advanced. */
function connectionsRedirect(_params: unknown, location: { search: string }): string {
  const tab = new URLSearchParams(location.search).get("tab");
  if (tab === "playground") return "/settings/connection-playground";
  if (tab === "bindings") return "/settings/fetch-credentials";
  return `/integrations/tools?tab=${tab === "oauth-apps" ? "oauth-apps" : "connections"}`;
}

/** Old `/settings/integrations?category=`: channels and AI providers have their own pages. */
function integrationsRedirect(_params: unknown, location: { search: string }): string {
  const category = new URLSearchParams(location.search).get("category") ?? "";
  return connectPagePath(category as IntegrationCategory);
}

const redirectRoutes: RouteObject[] = [
  ...Object.entries(REDIRECTS).map(([from, to]) => ({
    path: from,
    element: <RouteRedirect to={to} />,
    handle: REDIRECT,
  })),
  {
    path: "connections",
    element: <RouteRedirect to={connectionsRedirect} drop={["tab"]} />,
    handle: REDIRECT,
  },
  {
    path: "connections/:id",
    element: <RouteRedirect to={({ id }) => `/integrations/tools/connections/${id}`} />,
  },
  {
    path: "connections/oauth-apps/:id",
    element: <RouteRedirect to={({ id }) => `/integrations/tools/oauth-apps/${id}`} />,
  },
  {
    path: "mcp-servers/:id",
    element: <RouteRedirect to={({ id }) => `/integrations/tools/mcp-servers/${id}`} />,
  },
];

/** Redirects for the Settings pages that moved to Connect. */
const settingsRedirectRoutes: RouteObject[] = [
  { path: "api-keys", element: <RouteRedirect to="/integrations/ai" />, handle: REDIRECT },
  {
    path: "integrations",
    element: <RouteRedirect to={integrationsRedirect} drop={["category"]} />,
    handle: REDIRECT,
  },
  {
    path: "integrations/:id",
    element: <RouteRedirect to={({ id }) => `/integrations/${id}`} />,
  },
];

/**
 * Every route the dashboard serves. A static route's `handle` lists it in
 * Cmd+K (`nav`) or says why not (`unlisted`); an entity list names its search
 * providers or says why it has none. `routes.test.ts` fails on a route that
 * does neither, so a new page cannot ship missing from the palette.
 */
export const appRoutes: RouteObject[] = [
  // First-run onboarding: full page, outside the app shell (no sidebar/header).
  {
    path: "/setup",
    element: (
      <Suspense fallback={<HiveLoadingScreen fullPage />}>
        <SetupPage />
      </Suspense>
    ),
    handle: unlisted("first-run flow outside the app shell"),
  },
  // Inbound handoff from the agent-swarm.dev connector. Also outside the app
  // shell: it opens as a fresh tab and must work with no connection yet.
  {
    path: "/connect",
    element: (
      <Suspense fallback={<HiveLoadingScreen fullPage />}>
        <ConnectPage />
      </Suspense>
    ),
    handle: unlisted("connector handoff outside the app shell"),
  },
  // A teammate's invite link. Outside the app shell: it saves the connection
  // the shell then uses, so it must work with no connection yet.
  {
    path: "/join",
    element: (
      <Suspense fallback={<HiveLoadingScreen fullPage />}>
        <JoinPage />
      </Suspense>
    ),
    handle: unlisted("invite link outside the app shell"),
  },
  // Swarm Wrapped, the year in review: full screen, outside the app shell.
  // `/wrapped` (no year) redirects to this season's year inside the page, and
  // the page checks access itself.
  {
    path: "/wrapped/:year?",
    element: (
      <Suspense fallback={<HiveLoadingScreen fullPage />}>
        <WrappedPage />
      </Suspense>
    ),
    handle: unlisted("year in review outside the app shell, opened from its own entry points", {
      searchOptOut: "one page per year, not an entity list",
    }),
  },
  // TV mode: the swarm activity alone, full viewport, for a wall screen.
  {
    path: "/activity/tv",
    element: (
      <Suspense fallback={<HiveLoadingScreen fullPage />}>
        <ActivityTvPage />
      </Suspense>
    ),
    handle: unlisted("wall-screen view outside the app shell, opened from Home"),
  },
  {
    path: "/",
    element: <RootLayout />,
    children: [
      // `/` is served by `UnifiedHome` (pages/home/unified-home.tsx) — the sole
      // home surface. The former `/old-home` and `/old-dashboard` pages are gone.
      {
        index: true,
        element: guard("home", <UnifiedHome />),
        handle: nav({
          title: "Home",
          icon: LayoutDashboard,
          keywords: ["dashboard"],
          section: "home",
        }),
      },
      {
        path: "agents",
        element: guard("agents", <AgentsPage />),
        handle: nav({ title: "Agents", icon: Users, section: "agents" }, { search: ["agents"] }),
      },
      { path: "agents/:id", element: guard("agents", <AgentDetailPage />) },
      {
        path: "tasks",
        element: guard("tasks", <TasksPage />),
        handle: nav({ title: "Tasks", icon: ListTodo, section: "tasks" }, { search: ["tasks"] }),
      },
      {
        path: "tasks/:id",
        // Sessions links to a task: either page opens it.
        element: guard(
          ["tasks", "sessions"],
          <LinkPreviewScope>
            <TaskDetailPage />
          </LinkPreviewScope>,
        ),
      },
      // The task page links here, so it follows the task page's guard.
      {
        path: "tasks/:id/lineage",
        element: guard(["tasks", "sessions"], <TaskLineagePage />),
      },
      {
        path: "artifacts",
        element: guard("sessions", <ArtifactsPage />),
        handle: nav({ title: "Artefatos", icon: FileText, section: "sessions" }),
      },
      // One page for both paths (as chat does), so the sessions shell stays
      // mounted when the focused session changes.
      {
        path: "sessions",
        element: guard(
          "sessions",
          <LinkPreviewScope>
            <SessionsPage />
          </LinkPreviewScope>,
        ),
        handle: nav(
          {
            title: "Sessions",
            icon: MessageSquare,
            minVersion: SESSIONS_V2_MIN_VERSION,
            section: "sessions",
          },
          { searchOptOut: "the sessions page adds its own palette group" },
        ),
      },
      {
        path: "sessions/:rootTaskId",
        element: guard(
          "sessions",
          <LinkPreviewScope>
            <SessionsPage />
          </LinkPreviewScope>,
        ),
      },
      {
        path: "schedules",
        element: guard("schedules", <SchedulesPage />),
        handle: nav(
          { title: "Schedules", icon: Clock, keywords: ["cron"], section: "schedules" },
          { search: ["schedules"] },
        ),
      },
      { path: "schedules/:id", element: guard("schedules", <ScheduleDetailPage />) },
      {
        path: "workflows",
        element: guard("workflows", <WorkflowsPage />),
        handle: nav(
          { title: "Workflows", icon: Workflow, section: "workflows" },
          { search: ["workflows"] },
        ),
      },
      { path: "workflows/:id", element: guard("workflows", <WorkflowDetailPage />) },
      { path: "workflow-runs/:id", element: guard("workflows", <WorkflowRunDetailPage />) },
      // Connect: three pages. `/integrations` itself redirects to Tools.
      {
        path: "integrations/channels",
        element: guard("channels", <ChannelsPage />),
        handle: nav({
          title: "Channels",
          icon: MessagesSquare,
          parent: "Connect",
          keywords: ["slack", "telegram", "discord", "chat sdk"],
          section: "channels",
        }),
      },
      {
        path: "integrations/tools",
        element: guard("tools", <ToolsPage />),
        handle: nav({
          title: "Tools",
          icon: Wrench,
          parent: "Connect",
          keywords: ["integrations", "github", "linear", "jira", "oauth"],
          section: "tools",
        }),
      },
      {
        path: "integrations/ai",
        element: guard("ai-providers", <AiProvidersPage />),
        handle: nav({
          title: "AI providers",
          icon: Cpu,
          parent: "Connect",
          keywords: ["llm", "provider keys", "api keys", "anthropic", "openai"],
          section: "ai-providers",
        }),
      },
      // The Tools tabs as static paths, so Cmd+K and the breadcrumbs can name them.
      {
        path: "integrations/tools/connections",
        element: guard("tools", <RouteRedirect to="/integrations/tools?tab=connections" />),
        handle: nav(
          {
            title: "Script connections",
            icon: Link2,
            parent: "Connect",
            keywords: ["connections", "openapi", "graphql"],
            section: "tools",
          },
          { searchOptOut: "the script-connections API has no search yet" },
        ),
      },
      {
        path: "integrations/tools/oauth-apps",
        element: guard("tools", <RouteRedirect to="/integrations/tools?tab=oauth-apps" />),
        handle: nav(
          { title: "OAuth apps", icon: KeyRound, parent: "Connect", section: "tools" },
          { searchOptOut: "OAuth apps are few and listed on the page" },
        ),
      },
      {
        path: "integrations/tools/mcp-servers",
        element: guard("tools", <RouteRedirect to="/integrations/tools?tab=mcp" />),
        handle: nav(
          { title: "MCP servers", icon: Cable, parent: "Connect", section: "tools" },
          { search: ["mcp-servers"] },
        ),
      },
      // Static segments (`channels`, `tools`, `ai`) rank above `:id`.
      { path: "integrations/:id", element: guard(integrationSection, <IntegrationDetailPage />) },
      {
        path: "integrations/tools/connections/:id",
        element: guard("tools", <ScriptConnectionDetailPage />),
      },
      {
        path: "integrations/tools/oauth-apps/:id",
        element: guard("tools", <OAuthAppDetailPage />),
      },
      {
        path: "integrations/tools/mcp-servers/:id",
        element: guard("tools", <McpServerDetailPage />),
      },
      {
        path: "scripts",
        element: guard("scripts", <ScriptsPage />),
        handle: nav(
          { title: "Scripts", icon: FileClock, keywords: ["runs"], section: "scripts" },
          { searchOptOut: "the scripts API has no search yet" },
        ),
      },
      { path: "scripts/:id", element: guard("scripts", <ScriptDetailPage />) },
      { path: "script-runs/:id", element: guard("scripts", <ScriptRunDetailPage />) },
      {
        path: "approval-requests",
        element: guard("approvals", <ApprovalRequestsPage />),
        handle: nav(
          {
            title: "Approvals",
            icon: ClipboardCheck,
            keywords: ["approval requests", "review"],
            section: "approvals",
          },
          { searchOptOut: "a short queue, filtered by status on the page" },
        ),
      },
      { path: "approval-requests/:id", element: guard("approvals", <ApprovalRequestDetailPage />) },
      {
        path: "usage",
        element: <UsageLayout />,
        children: [
          {
            index: true,
            element: guard("usage", <UsageContent />),
            handle: nav({
              title: "Usage",
              icon: BarChart3,
              keywords: ["cost", "spend"],
              section: "usage",
            }),
          },
          {
            path: "budgets",
            element: guard("usage", <BudgetsPage />),
            handle: nav({ title: "Budgets", icon: Wallet, parent: "Usage", section: "usage" }),
          },
          {
            path: "metrics",
            element: guard("usage", <MetricsPage />),
            handle: nav(
              { title: "Metrics", icon: LineChart, parent: "Usage", section: "usage" },
              { searchOptOut: "metric definitions are listed on the page" },
            ),
          },
          // The same page as `metrics`: the same wrapper keeps it mounted.
          { path: "metrics/:id", element: guard("usage", <MetricsPage />) },
          {
            path: "savings",
            element: guard("usage", <SavingsPage />),
            handle: nav({
              title: "Savings",
              icon: PiggyBank,
              parent: "Usage",
              keywords: ["automation", "saved"],
              section: "usage",
            }),
          },
        ],
      },
      {
        path: "settings",
        element: <SettingsLayout />,
        children: [
          {
            index: true,
            element: <Navigate to="/settings/connections" replace />,
            handle: REDIRECT,
          },
          {
            path: "config",
            element: <Navigate to="/settings/connections" replace />,
            handle: REDIRECT,
          },
          {
            path: "connections",
            element: <ConnectionsPage />,
            handle: nav({
              title: "Servers",
              icon: Network,
              parent: "Settings",
              keywords: ["swarm connections", "api url"],
            }),
          },
          {
            path: "appearance",
            element: <AppearancePage />,
            handle: nav({
              title: "Appearance",
              icon: Palette,
              parent: "Settings",
              keywords: ["theme"],
            }),
          },
          {
            path: "secrets",
            element: guard("secrets", <SecretsPage />),
            handle: nav({
              title: "Secrets",
              icon: KeyRound,
              parent: "Settings",
              section: "secrets",
            }),
          },
          ...settingsRedirectRoutes,
          {
            path: "connection-playground",
            element: guard("playground", <ConnectionPlaygroundPage />),
            handle: nav({
              title: "Playground",
              icon: FlaskConical,
              parent: "Settings",
              keywords: ["connection playground", "script connections", "try"],
              section: "playground",
            }),
          },
          {
            path: "fetch-credentials",
            element: guard("fetch-credentials", <FetchCredentialsPage />),
            handle: nav({
              title: "Fetch credentials",
              icon: Key,
              parent: "Settings",
              keywords: ["raw fetch credentials", "credential bindings", "fetch"],
              section: "fetch-credentials",
            }),
          },
          {
            path: "configuration",
            element: guard("configuration", <ConfigurationPage />),
            handle: nav({
              title: "Configuration",
              icon: SlidersHorizontal,
              parent: "Settings",
              keywords: ["env", "flags"],
              section: "configuration",
            }),
          },
          {
            path: "models",
            element: guard(ADMIN_ONLY_PAGE, <ModelsSettingsPage />),
            handle: nav({
              title: "Models",
              icon: Layers,
              parent: "Settings",
              keywords: ["profile", "group", "tier", "model"],
              section: ADMIN_ONLY_PAGE,
            }),
          },
          {
            path: "extensions/new",
            element: guard("extensions", <ExtensionCatalogPage />),
            handle: nav({
              title: "Extension catalog",
              icon: Store,
              parent: "Settings",
              keywords: ["install extension"],
              section: "extensions",
            }),
          },
          // One route for the grid and its detail sheet, so opening and closing
          // the sheet keeps the page mounted.
          {
            path: "extensions/:id?",
            element: guard("extensions", <ExtensionsPage />),
            handle: nav(
              { title: "Extensions", icon: Blocks, parent: "Settings", section: "extensions" },
              { searchOptOut: "installed extensions are few and shown as a grid" },
            ),
          },
          {
            path: "runtime-pools",
            element: guard("runtime-pools", <RuntimePoolsPage />),
            handle: nav(
              {
                title: "Runtime pools",
                icon: Boxes,
                parent: "Settings",
                keywords: ["docker", "e2b"],
                section: "runtime-pools",
                requires: "runtime-pools",
              },
              { searchOptOut: "pools are few and listed on the page" },
            ),
          },
          {
            path: "runtime-pools/new",
            element: guard("runtime-pools", <RuntimePoolDetailPage />),
            handle: nav({
              title: "New runtime pool",
              icon: Plus,
              parent: "Settings",
              section: "runtime-pools",
              requires: "runtime-pools",
            }),
          },
          {
            path: "runtime-pools/controllers",
            element: guard("runtime-pools", <RuntimeControllersPage />),
            handle: nav({
              title: "Runtime controllers",
              icon: Boxes,
              parent: "Settings",
              section: "runtime-pools",
              requires: "runtime-pools",
            }),
          },
          { path: "runtime-pools/:id", element: guard("runtime-pools", <RuntimePoolDetailPage />) },
          {
            path: "roles",
            element: guard("roles", <RolesPage />),
            handle: nav(
              {
                title: "Roles",
                icon: ShieldCheck,
                parent: "Settings",
                keywords: ["rbac", "permissions", "access"],
                minVersion: RBAC_ROLES_MIN_VERSION,
                section: "roles",
              },
              { searchOptOut: "roles are few and listed on the page" },
            ),
          },
          {
            path: "roles/new",
            element: guard("roles", <RoleDetailPage />),
            handle: nav({
              title: "New role",
              icon: Plus,
              parent: "Settings",
              minVersion: RBAC_ROLES_MIN_VERSION,
              section: "roles",
            }),
          },
          { path: "roles/:id", element: guard("roles", <RoleDetailPage />) },
          {
            path: "repos",
            element: guard("repos", <ReposPage />),
            handle: nav({
              title: "Repos",
              icon: FolderGit2,
              parent: "Settings",
              keywords: ["repositories", "github"],
              section: "repos",
            }),
          },
          {
            path: "debug",
            element: guard("debug", <DebugPage />),
            handle: nav({
              title: "Debug",
              icon: Bug,
              parent: "Settings",
              keywords: ["sql"],
              section: "debug",
            }),
          },
          // Swarm Wrapped reads with SQL, which needs a grants-all role: the
          // same gate as Models. The page explains an install without SQL.
          {
            path: "fun-stuff",
            element: guard(ADMIN_ONLY_PAGE, <FunStuffPage />),
            handle: nav({
              title: "Fun stuff",
              icon: PartyPopper,
              parent: "Settings",
              keywords: ["wrapped", "year in review"],
              section: ADMIN_ONLY_PAGE,
            }),
          },
        ],
      },
      {
        path: "skills",
        element: guard("skills", <SkillsPage />),
        handle: nav({ title: "Skills", icon: BookOpen, section: "skills" }, { search: ["skills"] }),
      },
      { path: "skills/:id", element: guard("skills", <SkillDetailPage />) },
      // Settings-rail pages that keep their own URLs: the rail stays beside them.
      {
        element: <SettingsLayout />,
        children: [
          {
            path: "templates",
            element: guard("templates", <TemplatesPage />),
            handle: nav(
              {
                title: "Templates",
                icon: FileText,
                keywords: ["prompt templates"],
                section: "templates",
              },
              { searchOptOut: "the prompt-templates API has no search yet" },
            ),
          },
          { path: "templates/:id", element: guard("templates", <TemplateDetailPage />) },
          {
            path: "templates/:id/history/:version",
            element: guard("templates", <TemplateVersionDetailPage />),
          },
          { path: "repos/:id", element: guard("repos", <RepoDetailPage />) },
          {
            path: "people",
            element: guard("people", <PeoplePage />),
            handle: nav(
              {
                title: "People",
                icon: Contact,
                keywords: ["users"],
                minVersion: "1.80.0",
                section: "people",
              },
              { searchOptOut: "the users API has no search yet" },
            ),
          },
          {
            path: "people/unmapped",
            element: guard("people", <PeoplePage />),
            handle: nav({
              title: "Unmapped identities",
              icon: UserSearch,
              parent: "People",
              minVersion: "1.80.0",
              section: "people",
            }),
          },
          { path: "people/:id", element: guard("people", <PersonDetailPage />) },
        ],
      },
      {
        path: "memory",
        element: guard("memory", <MemoryPage />),
        handle: nav({ title: "Memory", icon: Brain, keywords: ["memories"], section: "memory" }),
      },
      {
        path: "pages",
        element: guard("pages", <PagesListingPage />),
        handle: nav(
          { title: "Pages", icon: Globe, minVersion: "1.79.0", section: "pages" },
          { search: ["pages"] },
        ),
      },
      { path: "pages/:id", element: guard("pages", <PageDetailPage />) },
      {
        path: "apps",
        element: guard("apps", <AppsListingPage />),
        handle: nav({ title: "Apps", icon: LayoutGrid, section: "apps" }, { search: ["apps"] }),
      },
      {
        path: "inbox",
        element: <InboxPage />,
        handle: nav({
          title: "Inbox",
          icon: Inbox,
          keywords: ["waiting", "approvals", "needs you"],
          requires: "new-inbox",
        }),
      },
      {
        path: "marketplace",
        element: <MarketplacePage />,
        handle: nav(
          {
            title: MARKETPLACE_NAME,
            icon: Gift,
            keywords: ["marketplace", "packages", "extensions", "install", "store"],
            requires: "marketplace",
          },
          { searchOptOut: "extensions are few and the page has its own search" },
        ),
      },
      {
        path: "marketplace/:name",
        element: <MarketplacePackagePage />,
      },
      { path: "apps/:id", element: guard("apps", <AppDetailPage />) },
      // A named page of a multi-page app. Same component as `apps/:id` (which
      // renders the app's `defaultPage`) — both URLs stay valid, no redirect.
      { path: "apps/:id/p/:page", element: guard("apps", <AppDetailPage />) },
      // Comb. `/file` redirects to the swarm drive once `/status` names it.
      {
        path: "file",
        element: guard("files", <CombPage />),
        handle: nav(
          {
            title: "Files",
            icon: FolderOpen,
            keywords: ["comb", "drive"],
            requires: "comb",
            section: "files",
          },
          { search: ["files-name", "files-content"] },
        ),
      },
      // The same page as `file`: the same wrapper keeps it mounted.
      { path: "file/~/:orgId/:driveId/*", element: guard("files", <CombPage />) },
      {
        path: "fs/continue",
        element: <FsContinuePage />,
        handle: unlisted("agent-fs continue handoff"),
      },
      ...devRoutes,
      ...redirectRoutes,
      { path: "*", element: <NotFoundPage /> },
    ],
  },
];
