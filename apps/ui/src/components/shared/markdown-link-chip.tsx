import { skipToken, useQuery } from "@tanstack/react-query";
import {
  BookOpen,
  Cable,
  ClipboardCheck,
  Clock,
  Contact,
  FileClock,
  FileText,
  FolderGit,
  Globe,
  LayoutGrid,
  Link2,
  ListTodo,
  type LucideIcon,
  MessageSquare,
  Users,
  Workflow,
} from "lucide-react";
import { type MouseEvent, type ReactNode, useMemo } from "react";
import { defaultRehypePlugins, type ExtraProps, type StreamdownProps } from "streamdown";
import { api } from "@/api/client";
import type { AgentTask, ScriptRunWithJournal, VcsLinkState } from "@/api/types";
import { useOptionalStatusContext } from "@/app/status-context";
import { FileKindIcon } from "@/components/comb/file-icon";
import { useLinkPreviewClick } from "@/components/link-preview/link-preview-state";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { useOptionalAgentFs } from "@/contexts/agent-fs-context";
import { useCombLinks } from "@/hooks/use-comb-links";
import { useVcsLinkState } from "@/hooks/use-vcs-link-state";
import { appTitle } from "@/lib/app-title";
import {
  approvalChipStatus,
  type ChipStatus,
  plain,
  scheduleChipStatus,
  taskChipStatus,
} from "@/lib/chip-status";
import { shortId } from "@/lib/short-id";
import { VCS_CI_LOOKS, VCS_STATE_LOOKS, WaitMark } from "@/lib/status-marks";
import {
  DASHBOARD_ROUTES,
  type DashboardRoute,
  type ExternalProvider,
  githubLabel,
  parseSwarmLink,
  type SwarmLink,
  type SwarmLinkOrigins,
  vcsRefOf,
} from "@/lib/swarm-links";
import { taskListTitle } from "@/lib/task-title";
import { cn } from "@/lib/utils";
import { BrandLogo } from "./brand-logo";
import { InAppOrExternalLink } from "./in-app-or-external-link";
import { LinkHoverBody } from "./link-hover-card";
import { PersonMention } from "./person-mention";
import { TaskStatusIcon } from "./task-status-icon";

/** The sidebar's icon for each route. */
const ROUTE_ICONS: Record<DashboardRoute, LucideIcon> = {
  pages: Globe,
  tasks: ListTodo,
  sessions: MessageSquare,
  apps: LayoutGrid,
  workflows: Workflow,
  "workflow-runs": Workflow,
  agents: Users,
  schedules: Clock,
  scripts: FileClock,
  "script-runs": FileClock,
  "approval-requests": ClipboardCheck,
  skills: BookOpen,
  "mcp-servers": Cable,
  templates: FileText,
  repos: FolderGit,
  people: Contact,
};

interface Entity {
  /** The entity's own hook's query key, so the chip shares its cache entry. */
  key: (id: string) => readonly unknown[];
  /** Null: read the cache only. */
  fetch: ((id: string) => Promise<unknown>) | null;
  name: (data: unknown) => string | undefined;
  status?: (data: unknown) => ChipStatus | undefined;
  /** True while the fetched entity can still change state: the chip polls it. */
  live?: (data: unknown) => boolean;
}

function entity<T>(
  key: (id: string) => readonly unknown[],
  fetch: ((id: string) => Promise<T>) | null,
  name: (data: T) => string | undefined,
  status?: (data: T) => ChipStatus | undefined,
  live?: (data: T) => boolean,
): Entity {
  return {
    key,
    fetch,
    name: (data) => name(data as T),
    status: status && ((data) => status(data as T)),
    live: live && ((data) => live(data as T)),
  };
}

const byId = (key: string) => (id: string) => [key, id] as const;

/**
 * Where a chip finds a name and a status. A task can carry its whole log and a
 * script run its journal, so tasks, sessions (a root task) and script runs read
 * only the cache. Each key matches the entity's own hook (`useTask`,
 * `useWorkflowRunSlim`, `useScriptRun`, `useScheduledTask`, `useApprovalRequest`).
 */
const ENTITIES: Partial<Record<DashboardRoute, Entity>> = {
  pages: entity(
    byId("page"),
    (id) => api.getPage(id),
    (page) => page.title,
  ),
  apps: entity(
    byId("app"),
    (id) => api.getApp(id),
    (data) => appTitle(data.app),
  ),
  workflows: entity(
    byId("workflow"),
    (id) => api.fetchWorkflow(id),
    (workflow) => workflow.name,
  ),
  agents: entity(
    byId("agent"),
    (id) => api.fetchAgent(id, false),
    (agent) => agent.name,
  ),
  tasks: entity<AgentTask>(byId("task"), null, taskListTitle, taskChipStatus),
  sessions: entity<AgentTask>(byId("task"), null, taskListTitle, taskChipStatus),
  "workflow-runs": entity(
    (id) => ["workflow-run", id, "slim"],
    (id) => api.fetchWorkflowRunSlim(id),
    () => undefined,
    (run) => plain(run.status),
    // A failed run can be retried under the same id; only completed and skipped are final.
    (run) => run.status !== "completed" && run.status !== "skipped",
  ),
  "script-runs": entity<ScriptRunWithJournal>(
    byId("script-run"),
    null,
    (data) => data.run.scriptName,
    (data) => plain(data.run.status),
  ),
  schedules: entity(
    byId("scheduled-task"),
    (id) => api.fetchSchedule(id),
    (schedule) => schedule.name,
    scheduleChipStatus,
    // Enabled and paused each flip to the other at any time.
    () => true,
  ),
  "approval-requests": entity(
    byId("approval-request"),
    (id) => api.fetchApprovalRequest(id),
    (data) => data.approvalRequest.title,
    (data) => approvalChipStatus(data.approvalRequest),
    // Only a pending request gets resolved; a resolved one stays as it is.
    (data) => data.approvalRequest.status === "pending",
  ),
};

/**
 * Poll a fetched entity while it can still change (`Entity.live`). Cache-only
 * entities (tasks, sessions, script runs) never poll: their own pages refresh
 * the shared cache entry.
 */
export const LIVE_STATUS_POLL_MS = 30_000;

/**
 * The resolved name and live status of a dashboard link. Each is undefined
 * until known, or when the swarm has no such thing.
 */
function useLinkLook(link: SwarmLink | null): { name?: string; status?: ChipStatus } {
  const entry = link?.type === "dashboard" ? ENTITIES[link.route] : undefined;
  const id = link?.type === "dashboard" ? link.id : "";
  const fetchEntity = entry?.fetch;
  const { data } = useQuery({
    queryKey: entry ? entry.key(id) : ["swarm-link", id],
    queryFn: fetchEntity ? () => fetchEntity(id) : skipToken,
    select: (value: unknown) =>
      entry && value
        ? { name: entry.name(value)?.trim() || undefined, status: entry.status?.(value) }
        : undefined,
    staleTime: 5 * 60_000,
    refetchInterval: (query) =>
      fetchEntity && query.state.data && entry?.live?.(query.state.data)
        ? LIVE_STATUS_POLL_MS
        : false,
    retry: false,
  });
  return data ?? {};
}

// Module-level caches so every `Streamdown` mounted across a conversation shares
// one referentially identical `origins` + `rehypePlugins` tuple, letting
// Streamdown's WeakMap processor cache hit across all turns in a session.
const originsCache = new Map<string, SwarmLinkOrigins>();
const pluginsCache = new WeakMap<SwarmLinkOrigins, RehypePlugins>();

/** The origins this dashboard knows: its own, the swarm's configured dashboard, and agent-fs. */
export function useSwarmLinkOrigins(): SwarmLinkOrigins {
  const status = useOptionalStatusContext()?.data;
  const configuredDashboard = status?.identity.dashboard_url ?? null;
  const github = status?.github?.web_url ?? null;
  const agentFs = useOptionalAgentFs();
  const agentFsLive = agentFs?.liveUrl ?? null;
  const agentFsApi = agentFs?.endpoint ?? null;
  const dashboard = window.location.origin;
  return useMemo(() => {
    const key = JSON.stringify([dashboard, configuredDashboard, agentFsLive, agentFsApi, github]);
    let cached = originsCache.get(key);
    if (!cached) {
      if (originsCache.size >= 16) originsCache.clear();
      cached = { dashboard, configuredDashboard, agentFsLive, agentFsApi, github };
      originsCache.set(key, cached);
    }
    return cached;
  }, [dashboard, configuredDashboard, agentFsLive, agentFsApi, github]);
}

interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

/** Renames each `a` that names a swarm thing to `swarm-link`, which `SwarmLinkChip` renders. */
function rehypeSwarmLinks(origins: SwarmLinkOrigins) {
  return (tree: HastNode) => {
    const walk = (node: HastNode) => {
      for (const child of node.children ?? []) {
        const href = child.tagName === "a" ? child.properties?.href : undefined;
        if (typeof href === "string" && parseSwarmLink(href, origins)) child.tagName = "swarm-link";
        else walk(child);
      }
    };
    walk(tree);
  };
}

type RehypePlugins = NonNullable<StreamdownProps["rehypePlugins"]>;

/**
 * Streamdown's own rehype plugins, then the swarm-link one. Pass it with
 * `"swarm-link": SwarmLinkChip` in `components`. Other links keep Streamdown's
 * handling, the external-link check included.
 */
export function useSwarmLinkPlugins(): RehypePlugins {
  const origins = useSwarmLinkOrigins();
  return useMemo(() => {
    let cached = pluginsCache.get(origins);
    if (!cached) {
      cached = [
        ...Object.values(defaultRehypePlugins),
        [rehypeSwarmLinks, origins] as unknown as RehypePlugins[number],
      ];
      pluginsCache.set(origins, cached);
    }
    return cached;
  }, [origins]);
}

function textOf(node: HastNode | undefined): string {
  if (!node) return "";
  return node.type === "text" ? (node.value ?? "") : (node.children ?? []).map(textOf).join("");
}

const withoutScheme = (value: string) => value.replace(/^https?:\/\//i, "").replace(/\/$/, "");

/** The provider mark in front of an external chip (a file in `public/integration-logos/`). */
const PROVIDER_LOGOS: Record<ExternalProvider | "github", string> = {
  github: "/integration-logos/github.svg",
  gitlab: "/integration-logos/gitlab.svg",
  bitbucket: "/integration-logos/bitbucket.svg",
  "azure-devops": "/integration-logos/microsoft.svg",
  linear: "/integration-logos/linear.svg",
  jira: "/integration-logos/jira.svg",
  slack: "/integration-logos/slack.svg",
};

/** The state icon and CI dot of a PR/MR or issue chip, or nothing while the state is unknown. */
function vcsStateMarks({ state, noun }: { state: VcsLinkState | undefined; noun: string }) {
  const look =
    state && state.kind !== "unknown" ? VCS_STATE_LOOKS[state.kind][state.state] : undefined;
  if (!state || !look) return { icon: null, dot: null };
  const Icon = look.icon;
  const ci = VCS_CI_LOOKS[state.ci];
  return {
    icon: (
      <Icon
        role="img"
        aria-label={state.kind === "pull" ? `${look.label} ${noun}` : look.label}
        data-slot="vcs-state"
        data-state={state.state}
        className={cn("size-3.5 shrink-0 self-center", look.tone)}
      />
    ),
    dot: ci ? (
      <span
        role="img"
        aria-label={ci.label}
        title={ci.label}
        data-slot="vcs-ci"
        data-ci={state.ci}
        className={cn("size-1.5 shrink-0 self-center rounded-full", ci.tone)}
      />
    ) : null,
  };
}

/**
 * One parsed link as a chip: an icon and a short label, with a hover card
 * (`LinkHoverBody`). A dashboard link reads as its name when the dashboard
 * has it ("Page cfd9bc4b" otherwise) and opens in the same tab. Its icon is
 * the live status (`TaskStatusIcon`) when the entity has one (task, session,
 * workflow or script run, paused schedule, approval request), else the
 * route's icon. A drive file reads as its name and opens in Comb while Comb
 * is connected, else in a new tab. A share link reads "Shared file". GitHub,
 * GitLab, Bitbucket, Azure Repos, Linear, Jira and Slack links show the
 * provider's logo and read `repo#N`, `repo!N`, `repo@sha`, `ENG-42` or "Slack
 * thread", and open in a new tab. A PR/MR or issue also shows its live state
 * (`/api/vcs/link-states`) after the logo and a CI dot after the label; an
 * unknown state keeps the plain chip. `label` replaces the derived text (a cell that shows
 * `agent-swarm#2605` over a PR URL, or markdown link text that is not the URL).
 */
export function SwarmLinkView({
  link,
  label: override,
  className,
  onClick,
  noTip = false,
}: {
  link: SwarmLink;
  label?: ReactNode;
  className?: string;
  /** Skip the hover card, for a chip inside something that already explains it. */
  noTip?: boolean;
  onClick?: (event: MouseEvent<HTMLElement>) => void;
}) {
  const { name, status } = useLinkLook(link);
  const vcsState = useVcsLinkState(vcsRefOf(link));
  const combTo = useCombLinks()(link.type === "file" ? link.href : null);
  // On the task and session pages a file or page link opens the preview panel.
  const previewClick = useLinkPreviewClick(link.href, useSwarmLinkOrigins());
  let icon: ReactNode;
  let label: ReactNode;
  let marks: { icon: ReactNode; dot: ReactNode } = { icon: null, dot: null };
  let to: string | null = null;
  const iconClass = "size-3.5 shrink-0 self-center text-muted-foreground";
  if (link.type === "dashboard") {
    const Icon = ROUTE_ICONS[link.route];
    icon = status?.wait ? (
      <WaitMark kind={status.wait} phase="deferred" label={status.label} className="self-center" />
    ) : status ? (
      <TaskStatusIcon
        status={status.status}
        label={status.label}
        className="size-3.5 self-center"
      />
    ) : (
      <Icon aria-hidden className={iconClass} />
    );
    label = name ?? `${DASHBOARD_ROUTES[link.route]} ${shortId(link.id)}`;
    to = link.path;
  } else if (link.type === "file") {
    icon = <FileKindIcon name={link.name} isFolder={link.folder} className={iconClass} />;
    label = link.name;
    to = combTo;
  } else if (link.type === "github" || link.type === "external") {
    icon = (
      <BrandLogo
        src={PROVIDER_LOGOS[link.type === "github" ? "github" : link.provider]}
        className={iconClass}
      />
    );
    label = link.type === "github" ? githubLabel(link) : link.label;
    marks = vcsStateMarks({
      state: vcsState,
      noun: link.type === "external" && link.provider === "gitlab" ? "MR" : "PR",
    });
  } else {
    icon = <Link2 aria-hidden className={iconClass} />;
    label = link.name ?? "Shared file";
  }
  const chip = (
    <InAppOrExternalLink
      to={to}
      href={link.href}
      data-slot="swarm-link"
      onClick={(event) => {
        onClick?.(event);
        previewClick?.(event);
      }}
      // `!`: the unlayered `.prose-chat a` rules would underline it on hover.
      className={cn(
        "hover-linger inline-flex max-w-full items-baseline gap-1 rounded-md bg-muted px-1.5 font-medium text-primary no-underline! transition-colors outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/60",
        // A touch screen: a 40 px tap area around the one-line chip.
        "hit-area",
        className,
      )}
    >
      {icon}
      {marks.icon}
      <span className="min-w-0 overflow-x-clip text-ellipsis whitespace-nowrap">
        {override ?? label}
      </span>
      {marks.dot}
    </InAppOrExternalLink>
  );
  if (noTip) return chip;
  return (
    <HoverCard openDelay={400} closeDelay={100}>
      <HoverCardTrigger asChild>{chip}</HoverCardTrigger>
      <HoverCardContent
        align="start"
        collisionPadding={8}
        className="w-80 max-w-[calc(100vw-1rem)] overflow-hidden p-0"
      >
        <LinkHoverBody link={link} name={name} />
      </HoverCardContent>
    </HoverCard>
  );
}

/**
 * A markdown link to something of this swarm or GitHub as a chip
 * (`SwarmLinkView`). Link text that is not the URL stays as written. A person
 * mention, `[@Name](/people/<id>)`, is a `PersonMention`.
 */
export function SwarmLinkChip({ href, children, node }: Record<string, unknown> & ExtraProps) {
  const origins = useSwarmLinkOrigins();
  const link = typeof href === "string" ? parseSwarmLink(href, origins) : null;
  if (!link) return <>{children as ReactNode}</>;

  const written = textOf(node as HastNode | undefined).trim();
  if (link.type === "dashboard" && link.route === "people" && written.startsWith("@")) {
    return <PersonMention userId={link.id}>{children as ReactNode}</PersonMention>;
  }
  const isUrl = !written || written === href || withoutScheme(written) === withoutScheme(link.href);
  return <SwarmLinkView link={link} label={isUrl ? undefined : (children as ReactNode)} />;
}
