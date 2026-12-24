/** Where an item comes from, and the thing it is about. */

import { AppWindow, Folder, Globe, type LucideIcon } from "lucide-react";
import { Link } from "react-router-dom";
import type { InboxItem } from "@/api/types";
import { BrandLogo } from "@/components/shared/brand-logo";
import { TaskSourceMark, taskSourceLabel } from "@/components/shared/task-source-mark";
import {
  TASK_STATUS_TEXT,
  TaskStatusIcon,
  type TaskStatusVariant,
} from "@/components/shared/task-status-icon";
import { cn } from "@/lib/utils";

type MainThing = NonNullable<InboxItem["main"]>;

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
  metric: "/usage/metrics",
  page: "/pages",
  schedule: "/schedules",
  script: "/scripts",
  skill: "/skills",
  workflow: "/workflows",
};

function pathOf({ kind, ref }: MainThing): string | null {
  // agent-fs|<org>/<drive>/<path>
  if (kind === "file") {
    const path = ref.slice(ref.indexOf("|") + 1);
    return `/file/~/${path.split("/").map(encodeURIComponent).join("/")}`;
  }
  const route = ROUTES[kind];
  return route ? `${route}/${encodeURIComponent(ref.split("/")[0] ?? "")}` : null;
}

/** "shop#482", or "shop!482" for a merge request on GitLab. Nothing for a thing without a number. */
export function shortRef({ kind, ref }: MainThing): string | null {
  if (kind !== "pull-request" && kind !== "issue") return null;
  const name = ref.slice(ref.lastIndexOf("/") + 1);
  return kind === "pull-request" && ref.startsWith("gitlab|") ? name.replace("#", "!") : name;
}

/** The thing the item is about. It opens on its own page, or at its provider in a new tab. */
export function MainLink({ main }: { main: MainThing }) {
  const ref = shortRef(main);
  const text = (
    <>
      {ref ? <span className={cn(main.title && "text-muted-foreground")}>{ref} </span> : null}
      {main.title ?? (ref ? null : taskSourceLabel(main.kind))}
    </>
  );
  const className =
    "min-w-0 truncate rounded-sm outline-none hover:underline hover:underline-offset-4 focus-visible:ring-2 focus-visible:ring-ring/60 max-md:h-11 max-md:leading-11";
  const path = pathOf(main);
  if (path) {
    return (
      <Link to={path} className={className}>
        {text}
      </Link>
    );
  }
  if (!main.url) return <span className="min-w-0 truncate">{text}</span>;
  return (
    <a href={main.url} target="_blank" rel="noopener noreferrer" className={className}>
      {text}
    </a>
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
