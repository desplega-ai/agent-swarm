/**
 * Favorites on Home: every starred use case (a Sessions group key), page,
 * workflow, schedule, app and agent-fs path of the picked user, newest star first.
 * The first 3 show; "Show all" opens the rest, with a search past 6. The
 * header's "New use case" starts a session that asks the Lead to plan one.
 * A star can outlive its item: a deleted group, page or schedule still lists,
 * with a muted note, so the user can open it or unstar it where it lived.
 */

import type { LucideIcon } from "lucide-react";
import {
  ChevronLeft,
  ChevronRight,
  Clock,
  File,
  FolderOpen,
  Globe,
  LayoutGrid,
  Plus,
  Search,
  Star,
  Workflow,
} from "lucide-react";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Link } from "react-router-dom";
import { useApp } from "@/api/hooks/use-apps";
import { useFavorites } from "@/api/hooks/use-favorites";
import { usePageMeta } from "@/api/hooks/use-pages";
import { useScheduledTask } from "@/api/hooks/use-schedules";
import { useSessionTree } from "@/api/hooks/use-session-tree";
import { useWorkflow } from "@/api/hooks/use-workflows";
import type { UserFavorite } from "@/api/types";
import { TaskStatusIcon } from "@/components/shared/task-status-icon";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useCurrentUser } from "@/contexts/current-user-context";
import { appTitle } from "@/lib/app-title";
import { useCanSeeHref } from "@/lib/command-palette/routes-context";
import { favoriteHref, favoriteKind, mergeFavorites } from "@/lib/home-favorites";
import { groupLabel } from "@/lib/session-groups";
import { cn, formatRelativeTime, formatSmartTime } from "@/lib/utils";
import { HomeWidget, HomeWidgetCount, HomeWidgetEmpty } from "./home-widget";
import { SectionBody, type SectionQuery } from "./section-state";

export function Favorites({
  className,
  showAll = false,
  collapsed,
  onToggleCollapse,
  compactRail = false,
}: {
  className?: string;
  /** Start with every favorite listed (Home does this once setup is complete). */
  showAll?: boolean;
  /** Controlled collapsed state from Home, which resizes the right column. */
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  /**
   * When true (Favorites is collapsed and no other side card needs the right
   * column), render a slim vertical expand bar from `@5xl/home` up while
   * keeping the horizontal collapsed header below `@5xl/home`.
   */
  compactRail?: boolean;
}) {
  const queries = [
    useFavorites("key"),
    useFavorites("page"),
    useFavorites("workflow"),
    useFavorites("schedule"),
    useFavorites("app"),
    useFavorites("agent-fs-path"),
  ];
  const favorites = mergeFavorites(queries.map((query) => query.data?.favorites));
  // One read state for the whole list: the first failed type stands for all.
  const failed = queries.find((query) => query.isError) ?? queries[0];
  const state: SectionQuery<unknown> = {
    data: queries.every((query) => query.data) ? favorites : undefined,
    isLoading: queries.some((query) => query.isLoading),
    isError: queries.some((query) => query.isError),
    errorUpdateCount: Math.max(...queries.map((query) => query.errorUpdateCount)),
    refetch: () => failed.refetch(),
  };
  return (
    <FavoritesView
      className={className}
      favorites={favorites}
      state={state}
      showAll={showAll}
      collapsed={collapsed}
      onToggleCollapse={onToggleCollapse}
      compactRail={compactRail}
    />
  );
}

/** Rows before "Show all". */
const FAVORITES_SHOWN = 3;
/** Past this many, the open list gets a search field. */
const SEARCH_FROM = 6;

/** Each row reports the name it shows, so the search matches what the user reads. */
const ReportLabel = createContext<((key: string, label: string) => void) | null>(null);
const RowKey = createContext("");

/** The seeded prompt of "New use case": the Lead plans it with you. */
export const NEW_USE_CASE_HREF = `/sessions?seed=${encodeURIComponent(
  "Help me set up a new use case: what it should do, how often it runs, and where its outputs go.",
)}`;

function isElementVisible(el: HTMLButtonElement | null): el is HTMLButtonElement {
  if (!el) return false;
  let node: HTMLElement | null = el;
  while (node) {
    const style = window.getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden") return false;
    node = node.parentElement;
  }
  return true;
}

export function FavoritesView({
  className,
  favorites,
  state,
  initialLimit = FAVORITES_SHOWN,
  showAll = false,
  collapsed,
  onToggleCollapse,
  compactRail = false,
}: {
  className?: string;
  favorites: UserFavorite[];
  state: SectionQuery<unknown>;
  /** Rows shown before "Show all". */
  initialLimit?: number;
  /** Open by default; the user's own toggle wins. */
  showAll?: boolean;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  compactRail?: boolean;
}) {
  const railTitleId = useId();
  const widgetToggleRef = useRef<HTMLButtonElement | null>(null);
  const compactHeaderToggleRef = useRef<HTMLButtonElement | null>(null);
  const railToggleRef = useRef<HTMLButtonElement | null>(null);
  const restoreFocusRef = useRef(false);
  const handleToggleCollapse = useCallback(() => {
    restoreFocusRef.current = true;
    onToggleCollapse?.();
  }, [onToggleCollapse]);

  // Preserve keyboard focus when collapsing or expanding swaps between HomeWidget
  // and the slim vertical rail.
  useLayoutEffect(() => {
    if (!restoreFocusRef.current) return;
    restoreFocusRef.current = false;
    const target =
      compactRail && collapsed
        ? isElementVisible(railToggleRef.current)
          ? railToggleRef.current
          : isElementVisible(compactHeaderToggleRef.current)
            ? compactHeaderToggleRef.current
            : (railToggleRef.current ?? compactHeaderToggleRef.current)
        : widgetToggleRef.current;
    target?.focus({ preventScroll: true });
  }, [compactRail, collapsed]);
  // `null` until the user toggles: `showAll` can resolve after the first render.
  const [toggled, setOpen] = useState<boolean | null>(null);
  const open = toggled ?? showAll;
  const [query, setQuery] = useState("");
  // The names the rows resolved (page titles, workflow and schedule names, group labels).
  const [labels, setLabels] = useState<Record<string, string>>({});
  const reportLabel = useCallback(
    (key: string, label: string) =>
      setLabels((prev) => (prev[key] === label ? prev : { ...prev, [key]: label })),
    [],
  );
  const q = query.trim().toLowerCase();
  const matching = q
    ? favorites.filter((favorite) => {
        const key = `${favorite.itemType}:${favorite.itemId}`;
        return `${labels[key] ?? ""} ${favorite.itemId} ${favoriteKind(favorite.itemType, favorite.itemId)}`
          .toLowerCase()
          .includes(q);
      })
    : favorites;
  const shown = open ? matching : favorites.slice(0, initialLimit);
  const hidden = favorites.length - initialLimit;
  // No action that only opens a page the caller's role hides.
  const canSeeHref = useCanSeeHref();
  const newUseCaseLink = canSeeHref(NEW_USE_CASE_HREF) ? (
    <Link
      to={NEW_USE_CASE_HREF}
      className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
    >
      <Plus className="size-3.5" aria-hidden />
      New use case
    </Link>
  ) : null;

  if (compactRail && collapsed) {
    return (
      <section
        data-home-favorites=""
        aria-labelledby={railTitleId}
        className={cn(
          "flex min-w-0 flex-col overflow-hidden rounded-xl border border-border bg-card shadow-sm @5xl/home:w-11 @5xl/home:flex-1",
          className,
        )}
      >
        <header className="flex h-11 shrink-0 items-center gap-2 pl-2 pr-3 @5xl/home:hidden">
          <button
            ref={compactHeaderToggleRef}
            type="button"
            onClick={handleToggleCollapse}
            aria-expanded={false}
            aria-labelledby={railTitleId}
            data-slot="button"
            className="grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 active:scale-[0.97] motion-reduce:active:scale-100"
          >
            <ChevronRight aria-hidden className="size-4" />
          </button>
          <Star className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <h2 id={railTitleId} className="min-w-0 truncate text-sm font-semibold">
            Favorites
          </h2>
          {favorites.length > 0 ? <HomeWidgetCount>{favorites.length}</HomeWidgetCount> : null}
          {newUseCaseLink ? (
            <div className="ml-auto flex shrink-0 items-center">{newUseCaseLink}</div>
          ) : null}
        </header>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              ref={railToggleRef}
              type="button"
              onClick={handleToggleCollapse}
              aria-expanded={false}
              aria-label={
                favorites.length > 0 ? `Expand Favorites (${favorites.length})` : "Expand Favorites"
              }
              data-slot="button"
              className="hidden h-full w-full flex-col items-center gap-2.5 py-3 text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset @5xl/home:flex"
            >
              <ChevronLeft aria-hidden className="size-4 shrink-0" />
              <Star aria-hidden className="size-4 shrink-0" />
              <span
                aria-hidden
                className="rotate-180 text-xs font-semibold [writing-mode:vertical-rl]"
              >
                Favorites
              </span>
              {favorites.length > 0 ? (
                <span className="font-mono text-[11px] tabular-nums">{favorites.length}</span>
              ) : null}
            </button>
          </TooltipTrigger>
          <TooltipContent side="left">Expand Favorites</TooltipContent>
        </Tooltip>
      </section>
    );
  }

  return (
    <div data-home-favorites="" className={className}>
      <HomeWidget
        title="Favorites"
        icon={<Star className="size-4 shrink-0 text-muted-foreground" aria-hidden />}
        meta={favorites.length > 0 ? <HomeWidgetCount>{favorites.length}</HomeWidgetCount> : null}
        collapse={{
          id: "favorites",
          collapsed,
          onToggle: onToggleCollapse ? handleToggleCollapse : undefined,
          toggleRef: widgetToggleRef,
        }}
        action={newUseCaseLink}
        footer={
          hidden > 0 ? (
            <button
              type="button"
              aria-expanded={open}
              onClick={() => {
                setOpen(!open);
                setQuery("");
              }}
              className="rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
            >
              {open ? "Show fewer" : "Show all"}
            </button>
          ) : null
        }
      >
        <SectionBody query={state} what="favorites">
          {favorites.length === 0 ? (
            state.isLoading ? (
              <LoadingRows />
            ) : (
              <HomeWidgetEmpty>
                Star a use case, page, workflow, schedule, app or file to list it here.
              </HomeWidgetEmpty>
            )
          ) : (
            <ul className="divide-y divide-border-subtle">
              {open && favorites.length > SEARCH_FROM ? (
                <li className="flex items-center gap-2 px-4 py-2">
                  <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                  <input
                    type="search"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="Search favorites"
                    aria-label="Search favorites"
                    className="h-7 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
                  />
                </li>
              ) : null}
              {open && shown.length === 0 ? (
                <li className="px-4 py-3 text-sm text-muted-foreground">No favorite matches.</li>
              ) : null}
              <ReportLabel.Provider value={reportLabel}>
                {shown.map((favorite) => (
                  <li key={`${favorite.itemType}:${favorite.itemId}`}>
                    <RowKey.Provider value={`${favorite.itemType}:${favorite.itemId}`}>
                      <FavoriteRow favorite={favorite} />
                    </RowKey.Provider>
                  </li>
                ))}
              </ReportLabel.Provider>
            </ul>
          )}
        </SectionBody>
      </HomeWidget>
    </div>
  );
}

function LoadingRows() {
  return (
    <div className="divide-y divide-border-subtle" aria-busy="true">
      {["w-1/2", "w-2/3", "w-2/5"].map((width) => (
        <div key={width} className="flex h-12 items-center gap-3 px-4">
          <Skeleton className="size-4 shrink-0 rounded" />
          <Skeleton className={cn("h-4", width)} />
        </div>
      ))}
    </div>
  );
}

function FavoriteRow({ favorite }: { favorite: UserFavorite }) {
  switch (favorite.itemType) {
    case "key":
      return <KeyRow id={favorite.itemId} />;
    case "page":
      return <PageRow id={favorite.itemId} />;
    case "workflow":
      return <WorkflowRow id={favorite.itemId} />;
    case "schedule":
      return <ScheduleRow id={favorite.itemId} />;
    case "app":
      return <AppRow id={favorite.itemId} />;
    case "agent-fs-path":
      return <PathRow id={favorite.itemId} />;
    // Home does not list these: the Sessions sidebar reads them.
    case "session":
    case "hidden-key":
      return null;
  }
}

/** A starred use case. Its group can be gone (deleted, or only schedules and pages left). */
function KeyRow({ id }: { id: string }) {
  const { userId } = useCurrentUser();
  const { data: tree } = useSessionTree();
  const group = tree?.groups.find((g) => g.key === id);
  const meta = !tree ? null : group ? (
    group.running > 0 ? (
      <>
        <TaskStatusIcon status="in_progress" className="size-3.5" />
        {group.running} running
      </>
    ) : (
      `${group.total} ${group.total === 1 ? "session" : "sessions"}`
    )
  ) : (
    "No sessions"
  );
  return (
    <Row
      icon={FolderOpen}
      title={groupLabel(id, userId ?? null, tree?.labels) || id}
      meta={meta}
      kind={favoriteKind("key", id)}
      to={favoriteHref("key", id)}
    />
  );
}

function PageRow({ id }: { id: string }) {
  const { data, isError } = usePageMeta(id);
  return (
    <Row
      icon={Globe}
      title={data?.title || (isError ? "Page not found" : "Page")}
      muted={isError}
      meta={data ? `Updated ${formatRelativeTime(data.updatedAt)}` : null}
      kind={favoriteKind("page", id)}
      to={favoriteHref("page", id)}
    />
  );
}

function WorkflowRow({ id }: { id: string }) {
  const { data, isError } = useWorkflow(id);
  return (
    <Row
      icon={Workflow}
      title={data?.name || (isError ? "Workflow not found" : "Workflow")}
      muted={isError}
      meta={
        data ? (data.enabled ? `Updated ${formatRelativeTime(data.lastUpdatedAt)}` : "Off") : null
      }
      kind={favoriteKind("workflow", id)}
      to={favoriteHref("workflow", id)}
    />
  );
}

function ScheduleRow({ id }: { id: string }) {
  const { data, isError } = useScheduledTask(id);
  return (
    <Row
      icon={Clock}
      title={data?.name || (isError ? "Schedule not found" : "Schedule")}
      muted={isError}
      meta={
        data
          ? data.enabled && data.nextRunAt
            ? `Next ${formatSmartTime(data.nextRunAt)}`
            : "Paused"
          : null
      }
      kind={favoriteKind("schedule", id)}
      to={favoriteHref("schedule", id)}
    />
  );
}

function AppRow({ id }: { id: string }) {
  const { data, isError } = useApp(id);
  return (
    <Row
      icon={LayoutGrid}
      title={data ? appTitle(data.app) : isError ? "App not found" : "App"}
      muted={isError}
      meta={data ? `Updated ${formatRelativeTime(data.app.updatedAt)}` : null}
      kind={favoriteKind("app", id)}
      to={favoriteHref("app", id)}
    />
  );
}

/** An agent-fs pin id is `<org>/<drive>/<path>`: show the path. */
function PathRow({ id }: { id: string }) {
  const path = id.split("/").slice(2).join("/");
  const folder = path.endsWith("/");
  return (
    <Row
      icon={folder ? FolderOpen : File}
      title={path || id}
      mono
      kind={favoriteKind("agent-fs-path", id)}
      to={favoriteHref("agent-fs-path", id)}
    />
  );
}

function Row({
  icon: Icon,
  title,
  meta,
  kind,
  to,
  mono = false,
  muted = false,
}: {
  icon: LucideIcon;
  title: string;
  meta?: ReactNode;
  kind: string;
  to: string | null;
  mono?: boolean;
  muted?: boolean;
}) {
  const report = useContext(ReportLabel);
  const rowKey = useContext(RowKey);
  useEffect(() => {
    if (report && rowKey) report(rowKey, title);
  }, [report, rowKey, title]);
  const body = (
    <>
      <span className="shrink-0" title={kind}>
        <Icon className="size-4 text-muted-foreground" aria-hidden />
        <span className="sr-only">{kind}</span>
      </span>
      <span
        className={cn(
          "min-w-0 flex-1 truncate",
          mono ? "font-mono text-xs" : "text-sm",
          muted && "text-muted-foreground",
        )}
      >
        {title}
      </span>
      {meta ? (
        <span className="flex shrink-0 items-center gap-1.5 whitespace-nowrap text-xs text-muted-foreground">
          {meta}
        </span>
      ) : null}
    </>
  );
  const className = "flex h-12 items-center gap-3 px-4";
  // A favorite on a page that the caller's role hides keeps its row, with no link.
  const canSeeHref = useCanSeeHref();
  if (!to || !canSeeHref(to)) return <div className={className}>{body}</div>;
  return (
    <Link
      to={to}
      className={cn(
        className,
        "outline-none transition-colors hover:bg-accent focus-visible:bg-accent",
      )}
    >
      {body}
    </Link>
  );
}
