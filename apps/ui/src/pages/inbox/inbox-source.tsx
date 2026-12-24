/** Where an item comes from, the thing it is about, and the things around it. */

import {
  AppWindow,
  CalendarClock,
  CircleDot,
  FileCode,
  FileText,
  Folder,
  GitPullRequest,
  Globe,
  LinkIcon,
  type LucideIcon,
  MessageCircleQuestion,
  MessageSquare,
  Workflow,
} from "lucide-react";
import { createContext, type MouseEvent, type ReactNode, useContext, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import type { InboxThing } from "@/api/types";
import { BrandLogo } from "@/components/shared/brand-logo";
import { TaskSourceMark, taskSourceLabel } from "@/components/shared/task-source-mark";
import {
  TASK_STATUS_TEXT,
  TaskStatusIcon,
  type TaskStatusVariant,
} from "@/components/shared/task-status-icon";
import { isPlainClick } from "@/lib/link-preview";
import { cn } from "@/lib/utils";

/** The places that are no task source, or that the task lists show without a name of their own. */
const PLACES: Record<string, { label: string; icon?: LucideIcon; logo?: string }> = {
  app: { label: "Apps", icon: AppWindow },
  "azure-devops": { label: "Azure DevOps", logo: "/integration-logos/microsoft.svg" },
  file: { label: "Files", icon: Folder },
  page: { label: "Pages", icon: Globe },
};

export function sourceLabel(source: string): string {
  return PLACES[source]?.label ?? taskSourceLabel(source);
}

export function SourceMark({ source, className }: { source: string; className?: string }) {
  const { logo, icon: Icon } = PLACES[source] ?? {};
  if (logo) return <BrandLogo src={logo} className={cn("size-3.5", className)} />;
  if (Icon) return <Icon aria-hidden className={cn("size-3.5 shrink-0", className)} />;
  return <TaskSourceMark source={source} className={className} />;
}

/** The provider's logo on a tile. */
export function SourceTile({ source }: { source: string }) {
  return (
    <span
      role="img"
      aria-label={sourceLabel(source)}
      className="flex size-6 shrink-0 items-center justify-center rounded-md border bg-card text-foreground"
    >
      <SourceMark source={source} />
    </span>
  );
}

/** The dashboard page of each kind that the swarm stores itself. */
const ROUTES: Record<string, string> = {
  app: "/apps",
  "app-query": "/apps",
  "app-row": "/apps",
  approval: "/approval-requests",
  metric: "/usage/metrics",
  page: "/pages",
  schedule: "/schedules",
  script: "/scripts",
  skill: "/skills",
  task: "/sessions",
  workflow: "/workflows",
  "workflow-run": "/workflow-runs",
};

type ThingId = Pick<InboxThing, "kind" | "ref">;

export function pathOf({ kind, ref }: ThingId): string | null {
  // agent-fs|<org>/<drive>/<path>
  if (kind === "file") {
    const path = ref.slice(ref.indexOf("|") + 1);
    return `/file/~/${path.split("/").map(encodeURIComponent).join("/")}`;
  }
  const route = ROUTES[kind];
  return route ? `${route}/${encodeURIComponent(ref.split("/")[0] ?? "")}` : null;
}

/** "shop#482", or "shop!482" for a merge request on GitLab. Nothing for a thing without a number. */
export function shortRef({ kind, ref }: InboxThing): string | null {
  if (kind !== "pull-request" && kind !== "issue") return null;
  // github|acme/shop#482, linear|SHOP-218
  const name = ref.slice(Math.max(ref.lastIndexOf("/"), ref.indexOf("|")) + 1);
  return kind === "pull-request" && ref.startsWith("gitlab|") ? name.replace("#", "!") : name;
}

const APP = { label: "App", icon: AppWindow };
const KINDS: Record<string, { label: string; icon: LucideIcon }> = {
  app: APP,
  "app-query": APP,
  "app-row": APP,
  approval: { label: "Question", icon: MessageCircleQuestion },
  file: { label: "File", icon: FileText },
  issue: { label: "Issue", icon: CircleDot },
  page: { label: "Page", icon: Globe },
  "pull-request": { label: "Pull request", icon: GitPullRequest },
  schedule: { label: "Schedule", icon: CalendarClock },
  script: { label: "Script", icon: FileCode },
  task: { label: "Session", icon: MessageSquare },
  url: { label: "Link", icon: LinkIcon },
  workflow: { label: "Workflow", icon: Workflow },
};
const kindOf = (kind: string) => KINDS[kind] ?? { label: taskSourceLabel(kind), icon: LinkIcon };

/** What to call a thing without a number. */
function titleOf({ kind, title, url }: InboxThing): string {
  if (title) return title;
  return (kind === "url" && url?.replace(/^https?:\/\/(www\.)?/, "")) || kindOf(kind).label;
}

export const thingName = (thing: InboxThing) => shortRef(thing) ?? titleOf(thing);

/** "shop#482 Fix the cart". */
export function ThingText({ thing }: { thing: InboxThing }) {
  const ref = shortRef(thing);
  if (!ref) return titleOf(thing);
  return (
    <>
      <span className={cn(thing.title && "text-muted-foreground")}>{ref} </span>
      {thing.title}
    </>
  );
}

/**
 * How a thing opens in the side panel. Undefined when it has no tab there: its link goes to its
 * own page. `write` puts the focus in the composer of a session.
 */
export const OpenThing = createContext<
  (thing: ThingId, options?: { write?: boolean }) => (() => void) | undefined
>(() => undefined);

/** The address of a thing, its plain click, and the same for a key. */
export function useOpenThing(
  thing: (ThingId & Partial<Pick<InboxThing, "url">>) | undefined,
  options?: { write?: boolean },
) {
  const openIn = useContext(OpenThing);
  const navigate = useNavigate();
  const to = (thing && pathOf(thing)) ?? "";
  const inPanel = thing && openIn(thing, options);
  const open = () => {
    if (inPanel) inPanel();
    else if (to) void navigate(to);
    else if (thing?.url) window.open(thing.url, "_blank", "noopener");
  };
  return {
    /** Empty for a thing without a page in the swarm. */
    to,
    open,
    // Another click keeps the link: a new tab, or a new window.
    onClick: (event: MouseEvent) => {
      if (!inPanel || !isPlainClick(event)) return;
      event.preventDefault();
      inPanel();
    },
  };
}

/**
 * Opens a thing in the side panel, on its own page, or at its provider in a new tab. Plain text
 * without an address.
 */
export function ThingLink({
  thing,
  className,
  children,
  ...props
}: {
  thing: InboxThing;
  className?: string;
  children: ReactNode;
  "aria-keyshortcuts"?: string;
}) {
  const { to, onClick } = useOpenThing(thing);
  const look = cn(
    "rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
    className,
  );
  if (to) {
    return (
      <Link to={to} onClick={onClick} className={look} {...props}>
        {children}
      </Link>
    );
  }
  if (!thing.url) return <span className={cn(look, "no-underline")}>{children}</span>;
  return (
    <a href={thing.url} target="_blank" rel="noopener noreferrer" className={look} {...props}>
      {children}
    </a>
  );
}

/** The thing the item is about. */
export function MainLink({ main }: { main: InboxThing }) {
  return (
    <ThingLink
      thing={main}
      className="min-w-0 truncate max-md:h-11 max-md:leading-11 [&:is(a):hover]:underline [&:is(a):hover]:underline-offset-4"
    >
      <ThingText thing={main} />
    </ThingLink>
  );
}

/** What a thing is, its name, and its state. */
export function ThingChip({
  thing,
  className,
  children,
}: {
  thing: InboxThing;
  className: string;
  children?: ReactNode;
}) {
  const { icon: Icon, label } = kindOf(thing.kind);
  const state = STATES[thing.state ?? ""];
  return (
    <ThingLink thing={thing} className={cn(className, "[&:is(a):hover]:bg-accent/60")}>
      <Icon role="img" aria-label={label} className="size-4 shrink-0 text-muted-foreground" />
      <span className="truncate">
        <ThingText thing={thing} />
      </span>
      {state ? <TaskStatusIcon {...state} className="size-3.5 shrink-0" /> : null}
      {children}
    </ThingLink>
  );
}

/** The line of things shows this many at first. */
const SHOWN = 6;

/** The other things around the item, under its question. */
export function RelatedThings({ things }: { things: InboxThing[] }) {
  const [all, setAll] = useState(false);
  const hidden = all ? 0 : things.length - SHOWN;
  const chip = "flex h-8 max-w-full items-center gap-2 px-2 text-sm max-md:h-11";
  return (
    <ul aria-label="Related" className="flex flex-wrap gap-x-1 px-3 py-2.5">
      {(hidden > 0 ? things.slice(0, SHOWN) : things).map((thing) => (
        <li key={`${thing.kind}:${thing.ref}`} className="min-w-0">
          <ThingChip thing={thing} className={chip} />
        </li>
      ))}
      {hidden > 0 ? (
        <li>
          <button
            type="button"
            onClick={() => setAll(true)}
            className={cn(
              chip,
              "cursor-pointer rounded-md text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60",
            )}
          >
            {hidden} more
          </button>
        </li>
      ) : null}
    </ul>
  );
}

const STATES: Record<string, { variant: TaskStatusVariant; label: string }> = {
  open: { variant: "pending", label: "Open" },
  merged: { variant: "done", label: "Merged" },
  closed: { variant: "cancelled", label: "Closed" },
  failed: { variant: "failed", label: "Failed" },
};

export function StateLabel({
  state,
  compact,
}: {
  state: string | null | undefined;
  /** Only the icon on a phone. */
  compact: boolean;
}) {
  const look = state && STATES[state];
  if (!look) return null;
  return (
    <span
      className={cn("flex shrink-0 items-center gap-1.5 text-xs", TASK_STATUS_TEXT[look.variant])}
    >
      <TaskStatusIcon variant={look.variant} className="size-3.5" />
      <span className={cn(compact && "max-md:sr-only")}>{look.label}</span>
    </span>
  );
}
