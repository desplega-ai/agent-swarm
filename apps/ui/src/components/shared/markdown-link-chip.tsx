import { skipToken, useQuery } from "@tanstack/react-query";
import {
  BookOpen,
  Cable,
  CircleCheck,
  CircleDot,
  ClipboardCheck,
  Clock,
  Contact,
  FileClock,
  FileText,
  FolderGit,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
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
import type { AgentTask, VcsLinkState } from "@/api/types";
import { useOptionalStatusContext } from "@/app/status-context";
import { FileKindIcon } from "@/components/comb/file-icon";
import { useLinkPreviewClick } from "@/components/link-preview/link-preview-state";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { useOptionalAgentFs } from "@/contexts/agent-fs-context";
import { useCombLinks } from "@/hooks/use-comb-links";
import { useVcsLinkState } from "@/hooks/use-vcs-link-state";
import { shortId } from "@/lib/short-id";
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

interface Named {
  /** The query key's first part, shared with the entity's own hook. */
  key: string;
  /** Null: read the cache only. */
  fetch: ((id: string) => Promise<unknown>) | null;
  name: (data: unknown) => string | undefined;
}

function named<T>(
  key: string,
  fetch: ((id: string) => Promise<T>) | null,
  name: (data: T) => string | undefined,
): Named {
  return { key, fetch, name: (data) => name(data as T) };
}

/** Where a chip finds a name. A task can carry its whole log, so tasks and sessions (a root task) read only the cache. */
const NAMED: Partial<Record<DashboardRoute, Named>> = {
  pages: named(
    "page",
    (id) => api.getPage(id),
    (page) => page.title,
  ),
  apps: named(
    "app",
    (id) => api.getApp(id),
    (data) => data.app.name,
  ),
  workflows: named(
    "workflow",
    (id) => api.fetchWorkflow(id),
    (workflow) => workflow.name,
  ),
  agents: named(
    "agent",
    (id) => api.fetchAgent(id, false),
    (agent) => agent.name,
  ),
  tasks: named<AgentTask>("task", null, taskListTitle),
  sessions: named<AgentTask>("task", null, taskListTitle),
};

/** The resolved name of a dashboard link. Undefined until known, or when the swarm has no such thing. */
function useLinkName(link: SwarmLink | null): string | undefined {
  const entry = link?.type === "dashboard" ? NAMED[link.route] : undefined;
  const id = link?.type === "dashboard" ? link.id : "";
  const fetchEntity = entry?.fetch;
  const { data } = useQuery({
    queryKey: [entry?.key ?? "swarm-link", id],
    queryFn: fetchEntity ? () => fetchEntity(id) : skipToken,
    select: (value: unknown) => (entry && value ? entry.name(value) : undefined),
    staleTime: 5 * 60_000,
    refetchInterval: false,
    retry: false,
  });
  return data?.trim() || undefined;
}

/** The origins this dashboard knows: its own, the swarm's configured dashboard, and agent-fs. */
export function useSwarmLinkOrigins(): SwarmLinkOrigins {
  const status = useOptionalStatusContext()?.data;
  const configuredDashboard = status?.identity.dashboard_url ?? null;
  const github = status?.github?.web_url ?? null;
  const agentFs = useOptionalAgentFs();
  const agentFsLive = agentFs?.liveUrl ?? null;
  const agentFsApi = agentFs?.endpoint ?? null;
  return useMemo(
    () => ({
      dashboard: window.location.origin,
      configuredDashboard,
      agentFsLive,
      agentFsApi,
      github,
    }),
    [configuredDashboard, agentFsLive, agentFsApi, github],
  );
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
  return useMemo(
    () => [
      ...Object.values(defaultRehypePlugins),
      [rehypeSwarmLinks, origins] as unknown as RehypePlugins[number],
    ],
    [origins],
  );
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

type StateLook = { icon: LucideIcon; tone: string; label: string };

/** A PR/MR or issue state as an icon and color; merged uses the deferral line's `GitMerge`. */
const STATE_LOOKS: Record<"pull" | "issue", Partial<Record<VcsLinkState["state"], StateLook>>> = {
  pull: {
    open: { icon: GitPullRequest, tone: "text-status-success-strong", label: "Open" },
    draft: { icon: GitPullRequestDraft, tone: "text-status-neutral-strong", label: "Draft" },
    merged: { icon: GitMerge, tone: "text-status-paused-strong", label: "Merged" },
    closed: { icon: GitPullRequestClosed, tone: "text-status-error-strong", label: "Closed" },
  },
  issue: {
    open: { icon: CircleDot, tone: "text-status-success-strong", label: "Open issue" },
    closed: { icon: CircleCheck, tone: "text-status-paused-strong", label: "Closed issue" },
  },
};

const CI_LOOKS: Partial<Record<VcsLinkState["ci"], { tone: string; label: string }>> = {
  pending: { tone: "bg-status-active-solid motion-safe:animate-pulse", label: "CI running" },
  pass: { tone: "bg-status-success-solid", label: "CI passed" },
  fail: { tone: "bg-status-error-strong", label: "CI failed" },
};

/** The state icon and CI dot of a PR/MR or issue chip, or nothing while the state is unknown. */
function vcsStateMarks({ state, noun }: { state: VcsLinkState | undefined; noun: string }) {
  const look = state && state.kind !== "unknown" ? STATE_LOOKS[state.kind][state.state] : undefined;
  if (!state || !look) return { icon: null, dot: null };
  const Icon = look.icon;
  const ci = CI_LOOKS[state.ci];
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
 * has it ("Page cfd9bc4b" otherwise), shows its route's icon and opens in
 * the same tab. A drive file reads as its name and opens in Comb while Comb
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
  const name = useLinkName(link);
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
    icon = <Icon aria-hidden className={iconClass} />;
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
 * (`SwarmLinkView`). Link text that is not the URL stays as written.
 */
export function SwarmLinkChip({ href, children, node }: Record<string, unknown> & ExtraProps) {
  const origins = useSwarmLinkOrigins();
  const link = typeof href === "string" ? parseSwarmLink(href, origins) : null;
  if (!link) return <>{children as ReactNode}</>;

  const written = textOf(node as HastNode | undefined).trim();
  const isUrl = !written || written === href || withoutScheme(written) === withoutScheme(link.href);
  return <SwarmLinkView link={link} label={isUrl ? undefined : (children as ReactNode)} />;
}
