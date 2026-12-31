/** Where an item comes from, the thing it is about, and the things around it. */

import {
  Bell,
  CalendarClock,
  FileCode,
  FileText,
  Globe,
  KeyRound,
  LayoutGrid,
  LinkIcon,
  ListChecks,
  type LucideIcon,
  MessageCircleQuestion,
  MessageSquare,
  Terminal,
  Workflow,
} from "lucide-react";
import { createContext, type MouseEvent, type ReactNode, useContext, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import type { InboxItem, InboxThing } from "@/api/types";
import { FileKindIcon } from "@/components/comb/file-icon";
import { BrandLogo } from "@/components/shared/brand-logo";
import { TaskSourceMark, taskSourceLabel } from "@/components/shared/task-source-mark";
import { TASK_STATUS_TEXT, TaskStatusIcon } from "@/components/shared/task-status-icon";
import { markOf, needOf, providerOf, shelfOf, shortRef, thingOf } from "@/lib/inbox-names";
import { type Card, isStack } from "@/lib/inbox-stacks";
import { isPlainClick } from "@/lib/link-preview";
import { VCS_STATE_LOOKS } from "@/lib/status-marks";
import { cn } from "@/lib/utils";

/** What has another name or mark here than in the task lists, or is no task source. */
const PLACES: Record<string, { label: string; icon?: LucideIcon; logo?: string }> = {
  alert: { label: "Alert", icon: Bell },
  app: { label: "Apps", icon: LayoutGrid },
  "azure-devops": { label: "Azure DevOps", logo: "/integration-logos/microsoft.svg" },
  credentials: { label: "Credentials", icon: KeyRound },
  file: { label: "Files", icon: FileText },
  mcp: { label: "Other tools", icon: Terminal },
  page: { label: "Pages", icon: Globe },
  question: { label: "Question", icon: MessageCircleQuestion },
  results: { label: "Results", icon: ListChecks },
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

const markOfCard = (card: Card) => (isStack(card) ? card.mark : markOf(card));

/** What the item is about, without its tile. */
export function ItemMark({ item }: { item: Card }) {
  if (item.main?.kind !== "file") return <SourceMark source={markOfCard(item)} />;
  return <FileKindIcon name={item.main.ref} isFolder={false} className="size-3.5 text-current" />;
}

/**
 * Its border says whether it needs you, or has a thing to look at. A plain answer has none. A stack
 * has a second edge behind it.
 */
export function ItemTile({ item }: { item: Card }) {
  const isPlain = needOf(item) === "review" && !item.main;
  return (
    <span
      role="img"
      aria-label={sourceLabel(markOfCard(item))}
      className={cn(
        "relative flex size-6 shrink-0 items-center justify-center rounded-md",
        isPlain ? "text-muted-foreground" : "border bg-card text-foreground",
        item.lane === "blocking" && "border-primary/60",
        isStack(item) &&
          "border before:absolute before:-top-1 before:-right-1 before:bottom-1 before:left-1 before:rounded-md before:border-t before:border-r before:border-inherit",
      )}
    >
      <ItemMark item={item} />
    </span>
  );
}

/** The dashboard page of each kind that the swarm stores itself. */
const ROUTES: Record<string, string> = {
  agent: "/agents",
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

const APP = { label: "App", icon: LayoutGrid };
/** Without an icon: a file shows its type, and the others show the logo of their provider. */
const KINDS: Record<string, { label: string; icon?: LucideIcon }> = {
  app: APP,
  "app-query": APP,
  "app-row": APP,
  approval: { label: "Question", icon: MessageCircleQuestion },
  file: { label: "File" },
  issue: { label: "Issue" },
  page: { label: "Page", icon: Globe },
  "pull-request": { label: "Pull request" },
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

/** Who asks, or the thing the item is about. */
export function MainLink({ thing, className }: { thing: InboxThing; className?: string }) {
  return (
    <ThingLink
      thing={thing}
      className={cn(
        "min-w-0 truncate max-md:h-11 max-md:leading-11 [&:is(a):hover]:underline [&:is(a):hover]:underline-offset-4",
        className,
      )}
    >
      <ThingText thing={thing} />
    </ThingLink>
  );
}

function ThingIcon({ thing }: { thing: InboxThing }) {
  const { icon: Icon, label } = kindOf(thing.kind);
  return (
    <span role="img" aria-label={label} className="flex shrink-0 text-muted-foreground">
      {Icon ? (
        <Icon aria-hidden className="size-4" />
      ) : thing.kind === "file" ? (
        <FileKindIcon name={thing.ref} isFolder={false} />
      ) : (
        <SourceMark source={providerOf(thing)} className="size-4" />
      )}
    </span>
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
  return (
    <ThingLink thing={thing} className={cn(className, "[&:is(a):hover]:bg-accent/60")}>
      <ThingIcon thing={thing} />
      <span className="truncate">
        <ThingText thing={thing} />
      </span>
      <ThingState thing={thing} />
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

/** Open, merged or closed, when the swarm knows it. */
function stateLook({ kind, state }: InboxThing) {
  const looks = VCS_STATE_LOOKS[kind === "issue" ? "issue" : "pull"];
  return state ? looks[state as keyof typeof looks] : undefined;
}

function ThingState({ thing }: { thing: InboxThing }) {
  const look = stateLook(thing);
  if (!look) return null;
  const { icon: Icon, label, tone } = look;
  return <Icon role="img" aria-label={label} className={cn("size-3.5 shrink-0", tone)} />;
}

/** A problem, or something that works now. For the others, their pull request or issue says it. */
function ownState(item: InboxItem) {
  if (needOf(item) === "problem")
    return { label: "Failed", variant: "failed", tone: TASK_STATUS_TEXT.failed } as const;
  if (shelfOf(item) === "working")
    return { label: "Working", variant: "active", tone: TASK_STATUS_TEXT.active } as const;
  return null;
}

/** The state of an item, with its name and its color. */
export function stateOf(item: InboxItem) {
  const thing = thingOf(item);
  return ownState(item) ?? (thing && stateLook(thing));
}

export function StateMark({ item }: { item: InboxItem }) {
  const thing = thingOf(item);
  const own = ownState(item);
  if (own) return <TaskStatusIcon variant={own.variant} label={own.label} className="size-3.5" />;
  return thing ? <ThingState thing={thing} /> : null;
}

/** The same with its name. Next to a thing, a narrow card has room for the icon only. */
export function StateLabel({ item }: { item: InboxItem }) {
  const look = stateOf(item);
  if (!look) return null;
  return (
    <span className={cn("flex shrink-0 items-center gap-1.5 text-xs", look.tone)}>
      <span aria-hidden>
        <StateMark item={item} />
      </span>
      <span className={cn(thingOf(item) && "@max-2xl/item:sr-only")}>{look.label}</span>
    </span>
  );
}
