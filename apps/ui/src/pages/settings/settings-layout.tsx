import {
  Blocks,
  Boxes,
  Bug,
  ChevronLeft,
  ChevronRight,
  Contact,
  FileText,
  FlaskConical,
  Key,
  KeyRound,
  Layers,
  ListChecks,
  type LucideIcon,
  Palette,
  PanelLeftClose,
  PanelLeftOpen,
  PartyPopper,
  Server,
  Settings as SettingsIcon,
  ShieldCheck,
  SlidersHorizontal,
} from "lucide-react";
import { Fragment, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { NavLink, Outlet, useLocation } from "react-router-dom";
import { useFeatureGate } from "@/api/hooks/use-feature-gate";
import { useOnboarding } from "@/api/hooks/use-onboarding";
import { AnimatedReveal } from "@/components/shared/animated-reveal";
import { BetaTag } from "@/components/shared/beta-tag";
import { SectionTabs } from "@/components/shared/section-tabs";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { readStringParam, useUrlSearchState } from "@/hooks/use-url-search-state";
import { isDemoMode } from "@/lib/deployment-config";
import { useRuntimePoolsGate } from "@/lib/runtime-pools";
import {
  ADMIN_ONLY_PAGE,
  canSeeWithGrants,
  type PageId,
  useCan,
  useGrantsState,
} from "@/lib/use-can";
import { cn } from "@/lib/utils";
import { RBAC_ROLES_MIN_VERSION, ROLES_PATH } from "../../lib/rbac-roles";
import { scrollBehavior } from "../../lib/scroll-behavior";

interface SettingsNavItem {
  title: string;
  path: string;
  icon: LucideIcon;
  /** Experimental surface: renders a BETA chip after the label. */
  beta?: { tooltip: string };
  /** The page id: hidden when the caller's role does not list it. Absent: shown to everyone. */
  section?: PageId;
  /** Listed under the rail's "Advanced" label, after the other entries. */
  advanced?: boolean;
  /** Another path prefix that marks this entry active (a detail page outside `path`). */
  alsoActiveOn?: string;
}

// The first-run stepper lives outside the settings shell; the rail links to
// it only when the API serves `/api/onboarding`.
const SETUP_PATH = "/setup";
// Shown only while `useRuntimePoolsGate()` is open.
const RUNTIME_POOLS_NAV_PATH = "/settings/runtime-pools";
// Hidden on the live demo build where Swarm Wrapped is disabled.
const FUN_STUFF_PATH = "/settings/fun-stuff";

// Keep in step with the Settings flyout in `components/layout/app-sidebar.tsx`.
// People, Templates and a repo's detail page keep their own URLs, but the
// router renders them inside this shell too (`app/routes.tsx`).
const SETTINGS_NAV: SettingsNavItem[] = [
  { title: "Servers", path: "/settings/connections", icon: Server },
  { title: "Setup", path: SETUP_PATH, icon: ListChecks },
  { title: "People", path: "/people", icon: Contact, section: "people" },
  { title: "Roles", path: ROLES_PATH, icon: ShieldCheck, section: "roles" },
  { title: "Appearance", path: "/settings/appearance", icon: Palette },
  {
    title: "Configuration",
    path: "/settings/configuration",
    icon: SlidersHorizontal,
    section: "configuration",
  },
  { title: "Models", path: "/settings/models", icon: Layers, section: ADMIN_ONLY_PAGE },
  { title: "Extensions", path: "/settings/extensions", icon: Blocks, section: "extensions" },
  {
    title: "Runtime pools",
    path: RUNTIME_POOLS_NAV_PATH,
    icon: Boxes,
    section: "runtime-pools",
    beta: { tooltip: "Run agents on Docker or E2B runtimes" },
  },
  {
    title: "Repos",
    path: "/settings/repos",
    icon: SettingsIcon,
    section: "repos",
    alsoActiveOn: "/repos/",
  },
  { title: "Debug", path: "/settings/debug", icon: Bug, section: "debug" },
  // Swarm Wrapped reads with SQL: a grants-all role, like Models.
  { title: "Fun stuff", path: "/settings/fun-stuff", icon: PartyPopper, section: ADMIN_ONLY_PAGE },
  {
    title: "Secrets",
    path: "/settings/secrets",
    icon: KeyRound,
    section: "secrets",
    advanced: true,
  },
  {
    title: "Templates",
    path: "/templates",
    icon: FileText,
    section: "templates",
    advanced: true,
  },
  {
    title: "Playground",
    path: "/settings/connection-playground",
    icon: FlaskConical,
    section: "playground",
    advanced: true,
  },
  {
    title: "Fetch credentials",
    path: "/settings/fetch-credentials",
    icon: Key,
    section: "fetch-credentials",
    advanced: true,
  },
];

const RAIL_COLLAPSED_KEY = "agent-swarm:settings-rail-collapsed";

function readCollapsed(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(RAIL_COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * Two-column shell for the admin section. A left rail of NavLinks (a tab strip
 * below `md`) drives nested routes that render into the `<Outlet/>`.
 * The desktop rail itself is collapsible — state persists in localStorage,
 * mirroring the Sessions panel pattern. The shell renders no PageHeader of its
 * own — each embedded page keeps its own header as the section title.
 */
export function SettingsLayout() {
  const location = useLocation();
  const { searchParams, setParam } = useUrlSearchState();
  const railParam = readStringParam(searchParams, "rail");
  const collapsed =
    railParam === "expanded" ? false : railParam === "collapsed" ? true : readCollapsed();
  const setCollapsed = useCallback(
    (value: boolean) => setParam("rail", value ? "collapsed" : "expanded"),
    [setParam],
  );

  useEffect(() => {
    try {
      window.localStorage.setItem(RAIL_COLLAPSED_KEY, collapsed ? "1" : "0");
    } catch {
      /* best-effort */
    }
  }, [collapsed]);

  const onboarding = useOnboarding();
  const runtimePools = useRuntimePoolsGate();
  const roles = useFeatureGate(RBAC_ROLES_MIN_VERSION);
  // The rail lists the pages the caller's role lists; `SectionRoute` sends a
  // deep link to the rest away. Setup is for the people who can set up.
  const grants = useGrantsState();
  const canSetup = useCan("config.write.any");
  const navItems = SETTINGS_NAV.filter(
    (item) =>
      canSeeWithGrants(grants.grants, item.section, grants) &&
      (item.path !== SETUP_PATH || (onboarding.data && canSetup)) &&
      (item.path !== RUNTIME_POOLS_NAV_PATH || runtimePools.open) &&
      (item.path !== ROLES_PATH || roles.supported) &&
      (item.path !== FUN_STUFF_PATH || !isDemoMode),
  );

  // Match the active rail item by path prefix so deep links (e.g.
  // /settings/extensions/<id>) keep their entry highlighted.
  const matchedItem = navItems.find(
    (item) =>
      location.pathname.startsWith(item.path) ||
      (item.alsoActiveOn !== undefined && location.pathname.startsWith(item.alsoActiveOn)),
  );
  const activeItem = matchedItem ?? navItems[0];

  return (
    <div className="flex flex-col flex-1 min-h-0 lg:flex-row lg:gap-6">
      {/* Mobile: a tab strip above the content (no select repeating the page name). */}
      {/* Settings tab strip hid 7 of 10 sections, add edge fade + chevrons */}
      <OverflowCue className="lg:hidden shrink-0 mb-1">
        <SectionTabs label="Settings" tabs={navItems} activePath={activeItem.path} />
      </OverflowCue>

      {/* Desktop: left rail. Width + fade on collapse/expand (DESIGN.md
          § Motion collapse pattern). */}
      <AnimatedReveal open={!collapsed} axis="x" className="hidden lg:block shrink-0">
        <nav aria-label="Settings" className="flex flex-col gap-0.5 w-48">
          <div className="flex items-center justify-between px-3 pb-1">
            <span className="text-xs font-medium text-muted-foreground">Settings</span>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  size="icon"
                  variant="ghost"
                  onClick={() => setCollapsed(true)}
                  className="h-6 w-6"
                  aria-label="Collapse settings rail"
                >
                  <PanelLeftClose className="h-3.5 w-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="right">Collapse rail</TooltipContent>
            </Tooltip>
          </div>
          {navItems.map((item, index) => (
            <Fragment key={item.path}>
              {item.advanced && !navItems[index - 1]?.advanced ? (
                <span className="mt-3 px-3 pb-1 text-xs font-medium text-muted-foreground">
                  Advanced
                </span>
              ) : null}
              <NavLink
                to={item.path}
                className={({ isActive }) =>
                  cn(
                    "flex items-center gap-2 whitespace-nowrap rounded-md px-3 py-2 text-sm font-medium transition-colors",
                    isActive || item === matchedItem
                      ? "bg-accent text-accent-foreground"
                      : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                  )
                }
              >
                <item.icon className="size-4 shrink-0" />
                <span className="min-w-0 truncate">{item.title}</span>
                {item.beta ? <BetaTag tooltip={item.beta.tooltip} className="ml-auto" /> : null}
              </NavLink>
            </Fragment>
          ))}
        </nav>
      </AnimatedReveal>

      {/* Content area owns the scroll container. Its top padding on small screens leaves room for
          the header action, which `PageHeader` lifts by 12px there. */}
      <div
        className={cn(
          "flex flex-col flex-1 min-h-0 overflow-y-auto relative max-lg:pt-3",
          collapsed && "lg:pl-10",
        )}
      >
        {collapsed ? (
          <div className="hidden lg:flex absolute top-0 left-0 z-10">
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  size="icon"
                  variant="ghost"
                  onClick={() => setCollapsed(false)}
                  className="h-7 w-7"
                  aria-label="Expand settings rail"
                >
                  <PanelLeftOpen className="h-3.5 w-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="right">Expand rail</TooltipContent>
            </Tooltip>
          </div>
        ) : null}
        <Outlet />
      </div>
    </div>
  );
}

/**
 * Wraps the shared `SectionTabs` strip (whose scrollbar is hidden) with an
 * edge fade and a chevron on each side that still has hidden tabs, so a phone
 * shows that more sections exist past the screen edge. Page-local: it finds
 * the strip's scroller in the DOM instead of changing the shared component.
 * The scroller gets an inline scroll padding as wide as a chevron, so the
 * active tab that `SectionTabs` scrolls into view never sits under one.
 */
function OverflowCue({ children, className }: { children: ReactNode; className?: string }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });

  useEffect(() => {
    const scroller = rootRef.current?.querySelector<HTMLElement>("nav > div");
    if (!scroller) return;
    const update = () => {
      const max = scroller.scrollWidth - scroller.clientWidth;
      setEdges({ left: scroller.scrollLeft > 4, right: scroller.scrollLeft < max - 4 });
    };
    update();
    scroller.addEventListener("scroll", update, { passive: true });
    const observer = new ResizeObserver(update);
    observer.observe(scroller);
    return () => {
      scroller.removeEventListener("scroll", update);
      observer.disconnect();
    };
  }, []);

  const scrollBy = (direction: 1 | -1) => {
    const scroller = rootRef.current?.querySelector<HTMLElement>("nav > div");
    scroller?.scrollBy({
      left: direction * scroller.clientWidth * 0.7,
      behavior: scrollBehavior(),
    });
  };

  return (
    <div ref={rootRef} className={cn("relative [&_nav>div]:scroll-px-10", className)}>
      {children}
      {edges.left ? (
        <button
          type="button"
          onClick={() => scrollBy(-1)}
          aria-label="Show earlier settings sections"
          className="absolute top-0 bottom-[3px] left-0 flex w-10 items-center justify-start bg-gradient-to-r from-background from-40% to-transparent pl-0.5 text-foreground"
        >
          <ChevronLeft className="size-4" />
        </button>
      ) : null}
      {edges.right ? (
        <button
          type="button"
          onClick={() => scrollBy(1)}
          aria-label="Show more settings sections"
          className="absolute top-0 bottom-[3px] right-0 flex w-10 items-center justify-end bg-gradient-to-l from-background from-40% to-transparent pr-0.5 text-foreground"
        >
          <ChevronRight className="size-4" />
        </button>
      ) : null}
    </div>
  );
}
