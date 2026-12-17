import { Github, Search } from "lucide-react";
import { useHealth, useStats } from "@/api/hooks/use-stats";
import { useStatusContext } from "@/app/status-context";
import { ContextPanelToggle } from "@/components/context-panel/context-session-panel";
import { MoonIcon } from "@/components/icons/moon";
import { SunIcon } from "@/components/icons/sun";
import { ImprovementHeaderButton } from "@/components/improvements/improvement-header-button";
import { NotificationBell } from "@/components/notifications/notification-bell";
import { SetupPill } from "@/components/onboarding/setup-pill";
import { usePendingAppUpdate } from "@/components/shared/app-update-prompt";
import { useOpenCommandMenu } from "@/components/shared/command-menu";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Separator } from "@/components/ui/separator";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useConfig } from "@/hooks/use-config";
import { useIsPhone } from "@/hooks/use-mobile";
import { useTheme } from "@/hooks/use-theme";
import { modKeyLabel } from "@/lib/approval-shortcuts";
import { isDemoMode } from "@/lib/deployment-config";
import { cn } from "@/lib/utils";
import { Breadcrumbs } from "./breadcrumbs";
import { AppUpdateBadge, HealthBadge } from "./health-badge";
import { PhoneHeaderMenu } from "./phone-header-menu";
import { WrappedHeaderButton } from "./wrapped-header-button";

/** Phones (below `md`) get their own three-zone bar; `md` and up the full one. */
export function AppHeader() {
  return useIsPhone() ? <PhoneHeader /> : <DesktopHeader />;
}

/**
 * The phone bar, laid out like a native navigation bar: the menu leads, the
 * page name owns the middle, search, the bell and one "more" sheet trail.
 * Every control is a 44 px ghost icon button. Health shows here only when it
 * needs a person (unhealthy, or the API unreachable); the rest of the desktop
 * cluster, healthy details included, lives in the sheet
 * (`PhoneHeaderMenu`). The safe-area padding keeps it clear of the notch
 * when the page runs edge to edge (an installed web app).
 */
function PhoneHeader() {
  const { data: status, error: statusError } = useStatusContext();
  const { isError: healthFailed, error: healthError } = useHealth();
  const openCommandMenu = useOpenCommandMenu();
  // A failed probe means the API is unreachable. Say so in the bar, as the
  // desktop red dot does, instead of waiting for someone to open the menu. It
  // wins over a `/status` snapshot, which may be stale from before the outage.
  const disconnected = healthFailed || (!status && Boolean(statusError));
  const connectionErrorMessage = statusError?.message || healthError?.message || null;
  // A pending dashboard update also needs a person: the dot offers the reload.
  const updatePending = usePendingAppUpdate() !== null;

  return (
    <header className="flex h-[calc(3.5rem+env(safe-area-inset-top))] shrink-0 items-center gap-0.5 bg-background pt-[env(safe-area-inset-top)] pr-[max(0.25rem,env(safe-area-inset-right))] pl-[max(0.25rem,env(safe-area-inset-left))]">
      <SidebarTrigger className="size-11 [&_svg]:size-5" />
      {isDemoMode ? (
        <span className="rounded-sm bg-status-info px-1.5 py-0.5 text-[10px] font-medium text-status-info-foreground">
          Demo
        </span>
      ) : null}
      <div className="flex min-w-0 flex-1 items-center">
        <Breadcrumbs />
      </div>
      {disconnected ? (
        <PhoneDisconnected message={connectionErrorMessage} />
      ) : status && (status.health !== "ok" || updatePending) ? (
        <HealthBadge status={status} className="h-11 min-w-11 justify-center" />
      ) : !status && updatePending ? (
        // `/status` 404 (older API): no health badge, so the update gets its own.
        <AppUpdateBadge className="h-11 min-w-11 justify-center" />
      ) : null}
      <Button
        variant="ghost"
        size="icon"
        onClick={openCommandMenu}
        aria-label="Search"
        aria-keyshortcuts="Meta+K Control+K"
        className="size-11"
      >
        <Search className="size-5" />
      </Button>
      <NotificationBell className="size-11 [&_svg]:size-5 [&_[data-slot=badge]]:top-1.5 [&_[data-slot=badge]]:right-1" />
      <PhoneHeaderMenu />
    </header>
  );
}

/** The phone bar's red dot while the API is unreachable; a tap says why. */
function PhoneDisconnected({ message }: { message: string | null }) {
  const { activeConnection } = useConfig();
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="size-11"
          aria-label="Swarm health: Disconnected"
        >
          <span aria-hidden="true" className="size-2.5 rounded-full bg-status-error" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" aria-label="Connection" className="w-72 space-y-1 text-sm">
        <p className="font-medium">Disconnected</p>
        <p className="text-xs text-muted-foreground text-balance">
          {message
            ? `Connection failed: ${message}${activeConnection ? ` (${activeConnection.apiUrl})` : ""}`
            : "Connecting…"}
        </p>
      </PopoverContent>
    </Popover>
  );
}

/**
 * The desktop bar: the trail on the left, a wide search in the centre, then
 * health (a dot, its label on hover) and the icon buttons in one bordered
 * group on the right.
 */
function DesktopHeader() {
  const { data: health, isError, error: healthError } = useHealth();
  const stats = useStats();
  const { data: status, error: statusError } = useStatusContext();
  const { activeConnection } = useConfig();
  const openCommandMenu = useOpenCommandMenu();
  const update = usePendingAppUpdate();

  const isHealthy = health && !isError;
  const devMode = Boolean(isHealthy && !stats.isError && stats.data?.devMode === true);
  // Both `/status` and `/health` share the same failure (unreachable host, bad
  // key, CORS, ...) — prefer the `/status` error since it's the richer probe,
  // fall back to `/health`'s. `null` here means "still loading", not "ok".
  const connectionErrorMessage = statusError?.message || healthError?.message || null;

  // Aggregate health (components/layout/health-badge.tsx), seated inside the
  // right-hand utility group so there is no loose floating dot next to DEV.
  // `/status` 404 (older API) falls back to the binary /health probe, and a
  // pending dashboard update to its own orange dot with the Reload.
  const healthEl = status ? (
    <HealthBadge status={status} compact className="size-7 justify-center px-0" />
  ) : isHealthy && update ? (
    <AppUpdateBadge className="size-7 justify-center" />
  ) : (
    <Tooltip>
      <TooltipTrigger asChild>
        <output
          className="flex size-7 cursor-default items-center justify-center rounded-md text-muted-foreground"
          aria-label={isHealthy ? "Swarm health: API online" : "Swarm health: Disconnected"}
        >
          <span
            className={cn(
              "size-2 rounded-full",
              isHealthy ? "bg-status-success" : "bg-status-error",
            )}
          />
        </output>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-xs text-balance">
        {isHealthy
          ? "API online"
          : connectionErrorMessage
            ? `Connection failed: ${connectionErrorMessage}${activeConnection ? ` (${activeConnection.apiUrl})` : ""}`
            : "Connecting…"}
      </TooltipContent>
    </Tooltip>
  );

  const devBadge = devMode ? (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className="inline-flex h-8 shrink-0 cursor-default items-center rounded-lg border border-border bg-card px-2.5 font-mono text-[11px] font-medium uppercase tracking-wide text-muted-foreground shadow-xs"
          title="Dev mode: UI version checks are bypassed"
        >
          Dev
        </span>
      </TooltipTrigger>
      <TooltipContent side="bottom">Dev mode: UI version checks are bypassed</TooltipContent>
    </Tooltip>
  ) : null;

  const icons = (
    <>
      <ImprovementHeaderButton className="size-7" />
      <NotificationBell className="size-7 [&_[data-slot=badge]]:-top-0.5 [&_[data-slot=badge]]:-right-0.5" />
      <ContextPanelToggle className="size-7" />
      <GitHubLink />
      <ThemeToggle />
    </>
  );

  // Cmd+K's visible door.
  const search = (
    <Button
      variant="outline"
      size="sm"
      onClick={openCommandMenu}
      aria-label="Search"
      aria-keyshortcuts="Meta+K Control+K"
      className="h-8 w-full max-w-md gap-2 px-2 text-muted-foreground max-sm:size-8 sm:justify-start"
    >
      <Search className="size-4" />
      <span className="truncate max-sm:hidden">Search tasks, sessions, pages…</span>
      <Kbd aria-hidden className="ml-auto max-sm:hidden">
        {modKeyLabel()}K
      </Kbd>
    </Button>
  );

  const lead = (
    <>
      <SidebarTrigger className="md:hidden" />
      <Separator orientation="vertical" className="mr-2 h-4 md:hidden" />
      {isDemoMode ? (
        <span className="rounded-sm bg-status-info px-1.5 py-0.5 text-[10px] font-medium text-status-info-foreground md:hidden">
          Demo
        </span>
      ) : null}
      {/* The trail owns the free space, so long names truncate only when the
          width runs out. */}
      <div className="flex min-w-0 flex-1 items-center">
        <Breadcrumbs />
      </div>
    </>
  );

  return (
    <header className="grid h-14 grid-cols-[minmax(10rem,1fr)_minmax(0,28rem)_minmax(max-content,1fr)] items-center gap-3 px-4">
      <div className="flex min-w-0 items-center gap-2">{lead}</div>
      <div className="flex justify-center">{search}</div>
      <div className="flex items-center justify-end gap-2">
        <WrappedHeaderButton />
        <SetupPill />
        {devBadge}
        <div className="flex h-8 items-center gap-0.5 rounded-lg border border-border bg-card p-px shadow-xs">
          {healthEl}
          <span aria-hidden="true" className="mx-0.5 h-3.5 w-px bg-border-subtle" />
          {icons}
        </div>
      </div>
    </header>
  );
}

/** The GitHub repo link. Hidden below sm: a phone needs the room for the trail. */
function GitHubLink() {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          asChild
          variant="ghost"
          size="icon"
          className="size-7 max-sm:hidden"
          aria-label="Open agent-swarm on GitHub"
        >
          <a
            href="https://github.com/desplega-ai/agent-swarm"
            target="_blank"
            rel="noopener noreferrer"
          >
            <Github className="size-4" />
            <span className="sr-only">GitHub repository</span>
          </a>
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">View on GitHub</TooltipContent>
    </Tooltip>
  );
}

function ThemeToggle() {
  const { theme, toggleTheme } = useTheme();
  const label = theme === "dark" ? "Switch to light mode" : "Switch to dark mode";
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          onClick={toggleTheme}
          className="size-7"
          aria-label={label}
        >
          {/* Animated icons (lucide-animated): rays fade in / moon tilts on hover. */}
          {theme === "dark" ? <SunIcon size={16} /> : <MoonIcon size={16} />}
          <span className="sr-only">Toggle theme</span>
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}
