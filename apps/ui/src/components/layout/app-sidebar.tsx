import { PanelLeftClose, PanelLeftOpen } from "lucide-react";
import type { ForwardRefExoticComponent, MouseEvent, ReactNode, RefAttributes } from "react";
import { Fragment, memo, useEffect, useRef, useState } from "react";
import { NavLink, useLocation } from "react-router-dom";
import { useAntigravityAccounts } from "@/api/hooks/use-antigravity-accounts";
import { useApiKeyStatuses } from "@/api/hooks/use-api-keys";
import { useCodexAccounts } from "@/api/hooks/use-codex-accounts";
import { useDashboardCosts } from "@/api/hooks/use-costs";
import { useFeatureGate } from "@/api/hooks/use-feature-gate";
import { useMetrics } from "@/api/hooks/use-metrics";
import { useUsers } from "@/api/hooks/use-users";
import { useStatusContext } from "@/app/status-context";
import { BookOpenIcon } from "@/components/icons/book-open";
import { BrainIcon } from "@/components/icons/brain";
import { ChartColumnIcon } from "@/components/icons/chart-column";
import { ClipboardCheckIcon } from "@/components/icons/clipboard-check";
import { ClockIcon } from "@/components/icons/clock";
import { CpuIcon } from "@/components/icons/cpu";
import { FileClockIcon } from "@/components/icons/file-clock";
import { FolderOpenIcon } from "@/components/icons/folder-open";
import { GiftIcon } from "@/components/icons/gift";
import { GlobeIcon } from "@/components/icons/globe";
import { HomeIcon } from "@/components/icons/home";
import { InboxIcon } from "@/components/icons/inbox";
import { LayoutGridIcon } from "@/components/icons/layout-grid";
import { ListTodoIcon } from "@/components/icons/list-todo";
import { MessageCircleIcon } from "@/components/icons/message-circle";
import { MessageSquareIcon } from "@/components/icons/message-square";
import { SettingsIcon } from "@/components/icons/settings";
import { UsersIcon } from "@/components/icons/users";
import { WorkflowIcon } from "@/components/icons/workflow";
import { WrenchIcon } from "@/components/icons/wrench";
import { UserSwitcher } from "@/components/identity/user-switcher";
import { AlphaTag, BetaTag, NewTag } from "@/components/shared/beta-tag";
import { CollapsibleSection } from "@/components/shared/collapsible-section";
import { Button } from "@/components/ui/button";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import {
  SIDEBAR_KEYBOARD_SHORTCUT,
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
  useSidebar,
} from "@/components/ui/sidebar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useNeedsYou } from "@/hooks/use-needs-you";
import { navRequirementMet } from "@/lib/agent-fs/state";
import { unhealthyCredentialCount } from "@/lib/ai-providers";
import { modKeyLabel } from "@/lib/approval-shortcuts";
import { formatCost } from "@/lib/cost-format";
import { isDemoMode } from "@/lib/deployment-config";
import { useFeatureFlag } from "@/lib/feature-flags";
import { navActivePath } from "@/lib/integrations-catalog";
import { MARKETPLACE_NAME } from "@/lib/marketplace-name";
import { needsYouBadgePoll } from "@/lib/needs-you";
import { RBAC_ROLES_MIN_VERSION, ROLES_PATH } from "@/lib/rbac-roles";
import { useRuntimePoolsGate } from "@/lib/runtime-pools";
import { SESSIONS_V2_MIN_VERSION } from "@/lib/sessions-v2";
import { ADMIN_ONLY_PAGE, canSeeWithGrants, type PageId, useGrantsState } from "@/lib/use-can";
import { cn, formatCompactNumber } from "@/lib/utils";
import { SwarmSwitcher } from "./swarm-switcher";

/** The imperative surface every vendored animated icon exposes. */
interface AnimatedIconHandle {
  startAnimation: () => void;
  stopAnimation: () => void;
}

/** A vendored animated icon from `components/icons/` (see docs/motion.md). */
type AnimatedIconComponent = ForwardRefExoticComponent<
  { size?: number; className?: string } & RefAttributes<AnimatedIconHandle>
>;

interface NavItem {
  title: string;
  path: string;
  icon: AnimatedIconComponent;
  /** When set, item is shown as disabled with this tooltip when condition fails. */
  gate?: { minVersion: string };
  /**
   * Experimental surface: renders a "BETA" tag chip next to the label (with
   * an explanatory tooltip). Expanded sidebar only; the icon-collapsed mirror
   * keeps its plain icon + tooltip.
   */
  beta?: { tooltip: string };
  /** A surface behind a feature flag: an "ALPHA" tag chip. Expanded sidebar only, like `beta`. */
  alpha?: { tooltip: string };
  /**
   * New or rebuilt surface: renders a "NEW" tag chip next to the label once
   * the API reaches `minVersion`. Expanded sidebar only, like `beta`.
   */
  newTag?: { tooltip: string; minVersion: string };
  /**
   * Runtime switch: the item renders only when the named feature is on.
   * `comb` reads `/status` `agent_fs.comb.enabled` (AGENT_FS_API_URL set, COMB_ENABLED not false).
   * `marketplace` reads the `AS_FF_MARKETPLACE` feature flag of the global configuration.
   * `new-inbox` reads `AS_FF_NEW_INBOX`.
   */
  requires?: "comb" | "marketplace" | "new-inbox";
  /**
   * The page id. Hidden when the caller's role does not list it
   * (`canSeeWithGrants`). The server still gates the routes. Unknown grants
   * (operator key, older API) show it.
   */
  section?: PageId;
}

interface NavGroup {
  /** Stable identifier: used to build the localStorage collapse-state key. */
  id: string;
  label: string;
  items: NavItem[];
  /** Open on a first visit (no stored state). Defaults to true. */
  defaultOpen?: boolean;
}

/** A sub-route entry surfaced in a footer item's hover flyout. */
interface FlyoutEntry {
  title: string;
  path: string;
  /** Match the path exactly (index routes) rather than by prefix. */
  end?: boolean;
  /** See `NavItem.section`. */
  section?: PageId;
  /** Listed under the flyout's "Advanced" label, after the other entries. */
  advanced?: boolean;
  /** Hidden on an older API; see `NavItem.gate`. */
  gate?: NavItem["gate"];
  /** Shown only while `useRuntimePoolsGate()` is open. */
  requires?: "runtime-pools";
}

/** Footer destination: optionally carrying a hover flyout of sub-routes. */
interface FooterItem extends NavItem {
  flyout?: FlyoutEntry[];
}

/**
 * Rows above the first group, with no section title: a new surface that must stand out. Not a
 * landing page: `useFirstVisiblePath` reads only the groups and the footer.
 */
const topNav: NavItem[] = [
  {
    title: "Inbox",
    path: "/inbox",
    icon: InboxIcon,
    // No section: every person has an inbox. The API leaves out what the role cannot see.
    requires: "new-inbox",
    alpha: { tooltip: "What waits for you, one thing at a time. This page is still changing." },
  },
  {
    title: MARKETPLACE_NAME,
    path: "/marketplace",
    icon: GiftIcon,
    // No section: every role may browse. Installs and switches check their own permission.
    requires: "marketplace",
    newTag: {
      tooltip: "Find and install extensions: hooks, scripts, workflows, skills, agents and apps",
      minVersion: "1.82.0",
    },
  },
];

const navGroups: NavGroup[] = [
  {
    id: "work",
    label: "Work",
    items: [
      { title: "Home", path: "/", icon: HomeIcon, section: "home" },
      {
        title: "Sessions",
        path: "/sessions",
        icon: MessageSquareIcon,
        section: "sessions",
        gate: { minVersion: SESSIONS_V2_MIN_VERSION },
      },
      {
        title: "Artefatos",
        path: "/artifacts",
        icon: FileClockIcon,
        section: "sessions",
      },
      {
        title: "Files",
        path: "/file",
        icon: FolderOpenIcon,
        section: "files",
        requires: "comb",
      },
      {
        title: "Pages",
        path: "/pages",
        icon: GlobeIcon,
        section: "pages",
        gate: { minVersion: "1.79.0" },
      },
      // The page gates create and edit, and the server RBAC is the real gate.
      { title: "Apps", path: "/apps", icon: LayoutGridIcon, section: "apps" },
    ],
  },
  {
    id: "automate",
    label: "Automate",
    items: [
      { title: "Schedules", path: "/schedules", icon: ClockIcon, section: "schedules" },
      { title: "Workflows", path: "/workflows", icon: WorkflowIcon, section: "workflows" },
      {
        title: "Approvals",
        path: "/approval-requests",
        icon: ClipboardCheckIcon,
        section: "approvals",
      },
    ],
  },
  {
    id: "connect",
    label: "Connect",
    items: [
      {
        title: "Channels",
        path: "/integrations/channels",
        icon: MessageCircleIcon,
        section: "channels",
      },
      { title: "Tools", path: "/integrations/tools", icon: WrenchIcon, section: "tools" },
      {
        title: "AI providers",
        path: "/integrations/ai",
        icon: CpuIcon,
        section: "ai-providers",
      },
    ],
  },
  {
    // Collapsed on a first visit. A new id, so a stored state from the old
    // groups cannot pin it open.
    id: "build",
    label: "Build",
    defaultOpen: false,
    items: [
      { title: "Agents", path: "/agents", icon: UsersIcon, section: "agents" },
      { title: "Tasks", path: "/tasks", icon: ListTodoIcon, section: "tasks" },
      { title: "Skills", path: "/skills", icon: BookOpenIcon, section: "skills" },
      { title: "Memory", path: "/memory", icon: BrainIcon, section: "memory" },
      { title: "Scripts", path: "/scripts", icon: FileClockIcon, section: "scripts" },
    ],
  },
];

/**
 * Account-area destinations pinned to the sidebar footer (bottom-aligned).
 * Settings and Usage carry a hover flyout listing their sub-routes; clicking
 * the item itself still navigates to its default route. The collapse and
 * expand buttons live in the header (`SidebarBrandRow`); the SidebarRail
 * divider and the keyboard shortcut toggle the sidebar too.
 * Keep the Settings entries in step with `SETTINGS_NAV` in
 * `pages/settings/settings-layout.tsx`.
 */
const footerNav: FooterItem[] = [
  {
    title: "Settings",
    path: "/settings",
    icon: SettingsIcon,
    flyout: [
      { title: "Servers", path: "/settings/connections" },
      { title: "People", path: "/people", section: "people" },
      {
        title: "Roles",
        path: ROLES_PATH,
        section: "roles",
        gate: { minVersion: RBAC_ROLES_MIN_VERSION },
      },
      { title: "Appearance", path: "/settings/appearance" },
      { title: "Configuration", path: "/settings/configuration", section: "configuration" },
      { title: "Models", path: "/settings/models", section: ADMIN_ONLY_PAGE },
      { title: "Extensions", path: "/settings/extensions", section: "extensions" },
      {
        title: "Runtime pools",
        path: "/settings/runtime-pools",
        section: "runtime-pools",
        requires: "runtime-pools",
      },
      { title: "Repos", path: "/settings/repos", section: "repos" },
      { title: "Debug", path: "/settings/debug", section: "debug" },
      { title: "Fun stuff", path: "/settings/fun-stuff", section: ADMIN_ONLY_PAGE },
      { title: "Secrets", path: "/settings/secrets", section: "secrets", advanced: true },
      { title: "Templates", path: "/templates", section: "templates", advanced: true },
      {
        title: "Playground",
        path: "/settings/connection-playground",
        section: "playground",
        advanced: true,
      },
      {
        title: "Fetch credentials",
        path: "/settings/fetch-credentials",
        section: "fetch-credentials",
        advanced: true,
      },
    ],
  },
  {
    title: "Usage",
    path: "/usage",
    icon: ChartColumnIcon,
    section: "usage",
    flyout: [
      { title: "Usage", path: "/usage", end: true },
      { title: "Budgets", path: "/usage/budgets" },
      { title: "Metrics", path: "/usage/metrics" },
      { title: "Savings", path: "/usage/savings" },
    ],
  },
];

/**
 * Every gate of a nav entry: the caller's pages, the API version, Comb and
 * runtime pools. `pending` while the version or `/status` is still unknown.
 */
function useNavGates() {
  const status = useStatusContext();
  // Feature-gate lookups for nav items whose backing routes need a min API
  // version. Add a new entry here when introducing another gated surface.
  const gates: Record<string, ReturnType<typeof useFeatureGate>> = {
    "1.76.0": useFeatureGate("1.76.0"), // Version load for nav pending
    "1.79.0": useFeatureGate("1.79.0"), // Pages
    "1.80.0": useFeatureGate("1.80.0"), // People (users count)
    "1.82.0": useFeatureGate("1.82.0"), // Live nav-item counts
    [SESSIONS_V2_MIN_VERSION]: useFeatureGate(SESSIONS_V2_MIN_VERSION), // Sessions
    [RBAC_ROLES_MIN_VERSION]: useFeatureGate(RBAC_ROLES_MIN_VERSION), // Roles
  };
  const grants = useGrantsState();
  const runtimePools = useRuntimePoolsGate();
  const marketplace = useFeatureFlag("MARKETPLACE");
  const newInbox = useFeatureFlag("NEW_INBOX");
  const canSee = (section: PageId | undefined) => canSeeWithGrants(grants.grants, section, grants);
  const isGated = (item: Pick<NavItem, "gate" | "section">) =>
    (!!item.gate && gates[item.gate.minVersion]?.supported === false) || !canSee(item.section);
  const version = gates["1.76.0"];
  return {
    status: status.data,
    gates,
    grants,
    canSee,
    isGated,
    isHidden: (item: NavItem) =>
      isGated(item) ||
      (item.requires === "comb" && !navRequirementMet("comb", status.data?.agent_fs?.comb)) ||
      (item.requires === "marketplace" && !marketplace.open) ||
      (item.requires === "new-inbox" && !newInbox.open),
    isFlyoutHidden: (entry: FlyoutEntry) =>
      isGated(entry) ||
      (entry.requires === "runtime-pools" && !runtimePools.open) ||
      (entry.path === "/settings/fun-stuff" && isDemoMode),
    pending:
      (version.currentVersion === null && !version.isError) ||
      status.isLoading ||
      runtimePools.loading,
  };
}

/**
 * The first page in sidebar order that passes every nav gate, else
 * Appearance (open to everyone). `SectionRoute` sends a hidden page here, so
 * the target never redirects again. Null while a gate is still unknown.
 */
export function useFirstVisiblePath(): string | null {
  const nav = useNavGates();
  if (nav.pending) return null;
  const entries = [
    ...navGroups.flatMap((group) => group.items.filter((item) => !nav.isHidden(item))),
    ...footerNav.flatMap((item) =>
      nav.isGated(item)
        ? []
        : [item, ...(item.flyout ?? []).filter((entry) => !nav.isFlyoutHidden(entry))],
    ),
  ];
  return entries.find((entry) => entry.section)?.path ?? "/settings/appearance";
}

/**
 * One nav row: SidebarMenuButton + NavLink + animated icon + label. The ROW
 * drives the icon: hovering anywhere on the button plays the icon's
 * animation through its imperative handle (attaching the ref disables the
 * icon's own 16px-wide hover zone), so the affordance matches the actual
 * click target.
 */
function NavIconLink({
  item,
  isActive,
  end,
  tooltip,
  showBeta,
  showNew,
}: {
  item: NavItem;
  isActive: boolean;
  end?: boolean;
  tooltip?: string;
  showBeta?: boolean;
  /** The item's `newTag`: its API version gate passed. */
  showNew?: boolean;
}) {
  const iconRef = useRef<AnimatedIconHandle>(null);
  return (
    <SidebarMenuButton asChild isActive={isActive} tooltip={tooltip}>
      <NavLink
        to={item.path}
        end={end}
        onMouseEnter={() => iconRef.current?.startAnimation()}
        onMouseLeave={() => iconRef.current?.stopAnimation()}
      >
        <item.icon ref={iconRef} size={16} className="shrink-0" />
        <span>{item.title}</span>
        {showBeta && item.beta && <BetaTag tooltip={item.beta.tooltip} className="ml-auto" />}
        {showBeta && item.alpha && <AlphaTag tooltip={item.alpha.tooltip} className="ml-auto" />}
        {showNew && item.newTag && <NewTag tooltip={item.newTag.tooltip} className="ml-auto" />}
      </NavLink>
    </SidebarMenuButton>
  );
}

/** Delay (ms) before a flyout closes on mouse-leave: lets the cursor cross
 * the gap between trigger and flyout content without it snapping shut. */
const FLYOUT_CLOSE_DELAY = 120;

interface FooterNavItemProps {
  item: FooterItem;
  isActive: boolean;
  /**
   * Optional right-aligned count rendered as a `SidebarMenuBadge`. Only set
   * when the live-counts feature (API ≥1.82) is enabled and the value is
   * resolved; `undefined` means render no badge.
   */
  badge?: ReactNode;
  /** Live counts on flyout entries, keyed by entry path (People's user count). */
  entryBadges?: Record<string, ReactNode>;
}

/**
 * A single footer destination. Items with a `flyout` render a hover-driven
 * Popover (open on enter, close after a short delay on leave) anchored to the
 * right of the sidebar; the trigger itself remains a NavLink so a click still
 * navigates. Items without a flyout render a plain link.
 */
function FooterNavItem({ item, isActive, badge, entryBadges = {} }: FooterNavItemProps) {
  const [open, setOpen] = useState(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  function cancelClose() {
    if (closeTimer.current) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }

  function scheduleClose() {
    cancelClose();
    closeTimer.current = setTimeout(() => setOpen(false), FLYOUT_CLOSE_DELAY);
  }

  const link = <NavIconLink item={item} isActive={isActive} tooltip={item.title} />;

  // Right-aligned live count: auto-hidden in icon-collapsed mode by the
  // primitive's own `group-data-[collapsible=icon]:hidden`. With a flyout the
  // link sits in a wrapper, so the primitive's `peer-*` top offsets never
  // match: centre the badge on the row instead.
  const badgeEl =
    badge != null ? (
      <SidebarMenuBadge className={item.flyout ? "top-1/2 -translate-y-1/2" : undefined}>
        {badge}
      </SidebarMenuBadge>
    ) : null;

  if (!item.flyout) {
    return (
      <SidebarMenuItem>
        {link}
        {badgeEl}
      </SidebarMenuItem>
    );
  }

  return (
    <SidebarMenuItem>
      {badgeEl}
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverAnchor asChild>
          <div
            onMouseEnter={() => {
              cancelClose();
              setOpen(true);
            }}
            onMouseLeave={scheduleClose}
          >
            {link}
          </div>
        </PopoverAnchor>
        <PopoverContent
          side="right"
          align="start"
          sideOffset={8}
          className="w-56 p-1"
          onMouseEnter={cancelClose}
          onMouseLeave={scheduleClose}
          // Hover-driven: don't steal focus from the page on open.
          onOpenAutoFocus={(e) => e.preventDefault()}
        >
          <div className="flex flex-col gap-0.5">
            {item.flyout.map((entry, index) => (
              <Fragment key={entry.path}>
                {entry.advanced && !item.flyout?.[index - 1]?.advanced ? (
                  <div className="mt-1 border-t border-border px-2 pt-2 pb-1 text-xs text-muted-foreground">
                    Advanced
                  </div>
                ) : null}
                <NavLink
                  to={entry.path}
                  end={entry.end}
                  onClick={() => setOpen(false)}
                  className={({ isActive: entryActive }) =>
                    cn(
                      "flex items-center gap-2 rounded-sm px-2 py-1.5 text-sm transition-colors hover-linger",
                      entryActive
                        ? "bg-accent text-accent-foreground"
                        : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                    )
                  }
                >
                  <span className="min-w-0 flex-1 truncate">{entry.title}</span>
                  {entryBadges[entry.path] != null ? (
                    <span className="font-mono text-xs tabular-nums text-muted-foreground">
                      {entryBadges[entry.path]}
                    </span>
                  ) : null}
                </NavLink>
              </Fragment>
            ))}
          </div>
        </PopoverContent>
      </Popover>
    </SidebarMenuItem>
  );
}

const TOGGLE_KEY = SIDEBAR_KEYBOARD_SHORTCUT.toUpperCase();
/** The provider binds Cmd and Ctrl on every platform, so both are listed. */
const TOGGLE_ARIA_KEYS = `Meta+${TOGGLE_KEY} Control+${TOGGLE_KEY}`;
const TOGGLE_HINT = modKeyLabel() === "⌘" ? `⌘${TOGGLE_KEY}` : `Ctrl+${TOGGLE_KEY}`;

interface TrimmedLogo {
  src: string;
  /** The content is much wider than tall (a wordmark). */
  wide: boolean;
}

const trimmedLogos = new Map<string, Promise<TrimmedLogo | null>>();

/** Larger images are not scanned. */
const TRIM_MAX_PIXELS = 1024 * 1024;

/**
 * The logo with its transparent padding cut off. The website logo proxy can
 * return a wordmark centered in a padded square (desplega.ai), which shows as
 * a thin line in a 32 px slot. Null when nothing needs a cut, or when the
 * pixels cannot be read (the image host sends no CORS header): the logo then
 * shows as it is.
 */
function trimLogo(src: string): Promise<TrimmedLogo | null> {
  let pending = trimmedLogos.get(src);
  if (!pending) {
    pending = new Promise((resolve) => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => resolve(cropPadding(img));
      img.onerror = () => resolve(null);
      img.src = src;
    });
    trimmedLogos.set(src, pending);
  }
  return pending;
}

function cropPadding(img: HTMLImageElement): TrimmedLogo | null {
  const { naturalWidth: w, naturalHeight: h } = img;
  if (!w || !h || w * h > TRIM_MAX_PIXELS) return null;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0);
  let pixels: Uint8ClampedArray;
  try {
    pixels = ctx.getImageData(0, 0, w, h).data;
  } catch {
    return null; // A cross-origin image without CORS taints the canvas.
  }
  let [left, top, right, bottom] = [w, h, -1, -1];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (pixels[(y * w + x) * 4 + 3] <= 8) continue; // Transparent.
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
  }
  if (right < 0) return null;
  const cw = right - left + 1;
  const ch = bottom - top + 1;
  if (cw > w * 0.9 && ch > h * 0.9) return null;
  canvas.width = cw;
  canvas.height = ch;
  ctx.drawImage(img, left, top, cw, ch, 0, 0, cw, ch);
  return { src: canvas.toDataURL("image/png"), wide: cw > ch * 1.5 };
}

function useTrimmedLogo(src: string): TrimmedLogo | null {
  const [trimmed, setTrimmed] = useState<{ from: string; logo: TrimmedLogo | null } | null>(null);
  useEffect(() => {
    let current = true;
    void trimLogo(src).then((logo) => {
      if (current) setTrimmed({ from: src, logo });
    });
    return () => {
      current = false;
    };
  }, [src]);
  return trimmed?.from === src ? trimmed.logo : null;
}

function SidebarLogo({
  src,
  alt,
  className,
  allowWide = false,
}: {
  src: string;
  alt: string;
  className?: string;
  /**
   * A wordmark may grow wider than the square slot (the expanded row).
   * Otherwise the square shows its left end, where most wordmarks put their mark.
   */
  allowWide?: boolean;
}) {
  const trimmed = useTrimmedLogo(src);
  return (
    <img
      src={trimmed?.src ?? src}
      alt={alt}
      className={cn(
        "h-8 w-8 min-h-[32px] min-w-[32px] shrink-0 rounded object-contain",
        trimmed?.wide && (allowWide ? "w-auto max-w-24" : "object-cover object-left"),
        className,
      )}
      onError={(e) => {
        // Fall back to bundled logo if the configured logo URL fails.
        const img = e.currentTarget;
        if (img.src !== `${window.location.origin}/logo.png`) {
          img.src = "/logo.png";
        }
      }}
    />
  );
}

/**
 * The header's logo row. Expanded: the logo and name link home, and a ghost
 * button at the right end collapses the sidebar. Collapsed: the logo slot is
 * the expand button, and its icon replaces the logo on hover or keyboard
 * focus (the Claude.ai pattern). Both buttons stay mounted and CSS picks one
 * from the sidebar's `data-collapsible`, so the logo never reloads. The
 * mobile sheet has no collapsed state and no collapse button.
 */
function SidebarBrandRow({
  name,
  logo,
  brandColor,
  homePath,
}: {
  name: string;
  logo: string;
  brandColor: string | null;
  /** The first page the caller sees: Home unless the role hides it. */
  homePath: string;
}) {
  const { isMobile, state, toggleSidebar } = useSidebar();
  const collapseRef = useRef<HTMLButtonElement>(null);
  const expandRef = useRef<HTMLButtonElement>(null);
  const refocusAfterToggle = useRef(false);

  // A keyboard toggle hides the focused button, so focus goes to the button
  // that takes its place. A pointer click leaves focus alone: a programmatic
  // focus would open the other button's tooltip under nobody's cursor.
  useEffect(() => {
    if (!refocusAfterToggle.current) return;
    refocusAfterToggle.current = false;
    (state === "collapsed" ? expandRef : collapseRef).current?.focus();
  }, [state]);

  function toggle(event: MouseEvent<HTMLButtonElement>) {
    // `detail` is 0 when Enter or Space fired the click.
    refocusAfterToggle.current = event.detail === 0;
    toggleSidebar();
  }

  return (
    // Collapsed, the row is as wide as the logo slot (w-8). The slot then
    // holds still through the rail's width transition, like the nav icons.
    // Centered in the full header width, it slid with the shrinking center.
    <div
      className={cn(
        "flex h-10 items-center gap-2 group-data-[collapsible=icon]:w-8 group-data-[collapsible=icon]:justify-center",
        isDemoMode && "pl-20 group-data-[collapsible=icon]:pl-0",
      )}
    >
      <NavLink
        to={homePath}
        className="flex min-w-0 flex-1 items-center gap-2 group-data-[collapsible=icon]:hidden"
      >
        <SidebarLogo src={logo} alt={`${name} logo`} allowWide />
        <span
          className="text-lg font-semibold tracking-tight text-sidebar-foreground truncate"
          style={brandColor ? { color: brandColor } : undefined}
        >
          {name}
        </span>
      </NavLink>
      {isMobile ? null : (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              ref={collapseRef}
              variant="ghost"
              size="icon-sm"
              onClick={toggle}
              aria-label="Collapse sidebar"
              aria-keyshortcuts={TOGGLE_ARIA_KEYS}
              className="size-7 text-muted-foreground group-data-[collapsible=icon]:hidden"
            >
              <PanelLeftClose />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="right">Collapse sidebar ({TOGGLE_HINT})</TooltipContent>
        </Tooltip>
      )}
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            ref={expandRef}
            type="button"
            onClick={toggle}
            aria-label="Expand sidebar"
            aria-keyshortcuts={TOGGLE_ARIA_KEYS}
            data-slot="button"
            className="group/expand relative hidden size-8 shrink-0 items-center justify-center rounded-md text-sidebar-foreground outline-hidden ring-sidebar-ring transition-colors hover-linger hover:bg-sidebar-accent focus-visible:ring-2 group-data-[collapsible=icon]:flex active:scale-[0.97] motion-reduce:active:scale-100"
          >
            <SidebarLogo
              src={logo}
              alt=""
              className="group-hover/expand:opacity-0 group-focus-visible/expand:opacity-0"
            />
            <PanelLeftOpen
              aria-hidden
              className="absolute size-4 opacity-0 group-hover/expand:opacity-100 group-focus-visible/expand:opacity-100"
            />
          </button>
        </TooltipTrigger>
        <TooltipContent side="right">Expand sidebar ({TOGGLE_HINT})</TooltipContent>
      </Tooltip>
    </div>
  );
}

function isNavPathActive(activePath: string, itemPath: string): boolean {
  if (itemPath === "/") return activePath === "/";
  return activePath === itemPath || activePath.startsWith(`${itemPath}/`);
}

export function AppSidebar() {
  const location = useLocation();
  // An integration page highlights the Connect page that lists it.
  const rawActivePath = navActivePath(location.pathname);
  // All session detail URLs highlight the same `/sessions` nav item; collapsing
  // them lets `AppSidebarBody` bail out on session switches.
  const activePath = rawActivePath.startsWith("/sessions/") ? "/sessions" : rawActivePath;
  const badgePoll = needsYouBadgePoll(location.pathname);
  return <AppSidebarBody activePath={activePath} badgePoll={badgePoll} />;
}

const AppSidebarBody = memo(function AppSidebarBody({
  activePath,
  badgePoll,
}: {
  activePath: string;
  badgePoll: number | undefined;
}) {
  const { status, gates, grants, canSee, isGated, isHidden, isFlyoutHidden } = useNavGates();
  const homePath = useFirstVisiblePath() ?? "/";

  // Live counts surfaced as right-aligned badges on existing nav items.
  // Gated entirely on API ≥1.82: the backing queries don't even fire on
  // older servers, and `badges` stays empty so nav items render unchanged.
  const countsEnabled = gates["1.82.0"].supported;
  const { data: metrics } = useMetrics({ enabled: countsEnabled });
  const { data: dashboardCosts } = useDashboardCosts({ enabled: countsEnabled });
  const { data: users } = useUsers();
  // The AI providers dot: any pooled key rate-limited or rejected.
  // Only once whoami answered: a pending answer shows every page.
  // `useCodexAccounts` also needs secret reads.
  const showAiDot = countsEnabled && !grants.pending && canSee("ai-providers");
  const { data: apiKeys } = useApiKeyStatuses(undefined, { enabled: showAiDot });
  const { data: codexAccounts } = useCodexAccounts({ enabled: showAiDot });
  const { data: antigravityAccounts } = useAntigravityAccounts({ enabled: showAiDot });
  // The Home badge: the Needs-you count of Home (same reads, same caches).
  // Off Home it polls slower, since only the badge reads it there.
  const needsYou = useNeedsYou({
    enabled: countsEnabled,
    refetchInterval: badgePoll,
  });

  // Map of `nav path -> resolved badge string`. An entry is present only when
  // the value is loaded and worth showing; absence means "no badge".
  const badges: Record<string, ReactNode> = {};
  if (countsEnabled) {
    const runningTasks = metrics?.tasks?.by_status?.in_progress;
    // Show running tasks only when there's at least one: skip a "0" chip.
    if (typeof runningTasks === "number" && runningTasks > 0) {
      badges["/tasks"] = formatCompactNumber(runningTasks);
    }
    if (Array.isArray(users) && gates["1.80.0"].supported) {
      badges["/people"] = formatCompactNumber(users.length);
    }
    if (needsYou.count > 0) {
      // A filled pill, not a muted count: this one asks for action.
      badges["/"] = (
        <span className="grid h-[18px] min-w-[18px] place-items-center rounded-full bg-primary px-1.5 font-mono text-[11px] font-bold tabular-nums text-primary-foreground">
          {formatCompactNumber(needsYou.count)}
        </span>
      );
    }
    // The same rule as the LLMs tab dot on Connect › AI providers.
    const failingKeys = unhealthyCredentialCount(apiKeys, codexAccounts, antigravityAccounts);
    if (failingKeys > 0) {
      badges["/integrations/ai"] = (
        <span
          role="img"
          aria-label={`${failingKeys} provider ${failingKeys === 1 ? "key is" : "keys are"} rate limited or failing`}
          className="size-1.5 rounded-full bg-status-warning"
        />
      );
    }
    const costToday = dashboardCosts?.costToday;
    if (typeof costToday === "number") {
      // Today's spend, labelled: next to a 30-day page total, a bare "$448"
      // read as the same number.
      badges["/usage"] = (
        <>
          {formatCost(costToday, { precision: "compact" })}
          <span className="ml-1 font-normal text-muted-foreground">today</span>
        </>
      );
    }
  }

  const identityName = status?.identity.name ?? "Agent Swarm";
  const identityLogo = status?.identity.logo_url ?? "/logo.png";
  const brandColor = status?.identity.brand_color ?? null;

  return (
    <Sidebar collapsible="icon" variant="floating">
      <SidebarHeader className="border-b border-sidebar-border">
        <SidebarBrandRow
          name={identityName}
          logo={identityLogo}
          brandColor={brandColor}
          homePath={homePath}
        />
        <div className="group-data-[collapsible=icon]:hidden">
          <SwarmSwitcher />
        </div>
      </SidebarHeader>

      <SidebarContent>
        {topNav.some((item) => !isHidden(item)) ? (
          <SidebarGroup className="pr-0 pb-0 group-data-[collapsible=icon]:pr-2">
            <SidebarGroupContent>
              <SidebarMenu>
                {topNav
                  .filter((item) => !isHidden(item))
                  .map((item) => {
                    const isActive = isNavPathActive(activePath, item.path);
                    const showNew =
                      !!item.newTag && gates[item.newTag.minVersion]?.supported === true;
                    return (
                      <SidebarMenuItem key={item.path}>
                        <div className="group-data-[collapsible=icon]:hidden">
                          <NavIconLink item={item} isActive={isActive} showBeta showNew={showNew} />
                        </div>
                        <div className="hidden group-data-[collapsible=icon]:block">
                          <NavIconLink item={item} isActive={isActive} tooltip={item.title} />
                        </div>
                      </SidebarMenuItem>
                    );
                  })}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        ) : null}
        {navGroups.map((group) => {
          // A Viewer has no RESOURCES items: drop the empty section header too.
          const items = group.items.filter((item) => !isHidden(item));
          if (items.length === 0) return null;
          return (
            // No right padding: the content keeps an 8px scrollbar gutter
            // (`scrollbar-gutter: stable`), and that gutter is the right
            // inset, so a row keeps its width when the scrollbar shows. The
            // icon rail hides its scrollbar, so it keeps the padding.
            <SidebarGroup key={group.id} className="pr-0 group-data-[collapsible=icon]:pr-2">
              {/* Section title is hidden in icon-collapsed mode: the items
                  themselves stay so you still get the navigation, just
                  without the truncated "Wor / Aut / Con…" labels. */}
              <div className="group-data-[collapsible=icon]:hidden">
                <CollapsibleSection
                  title={group.label}
                  defaultOpen={group.defaultOpen ?? true}
                  persistKey={`agent-swarm:sidebar-group:${group.id}`}
                >
                  <SidebarGroupContent>
                    <SidebarMenu>
                      {items.map((item) => {
                        const isActive = isNavPathActive(activePath, item.path);
                        if (isHidden(item)) return null;
                        const badge = badges[item.path];
                        return (
                          <SidebarMenuItem key={item.path}>
                            <NavIconLink
                              item={item}
                              isActive={isActive}
                              end={item.path === "/"}
                              showBeta
                              showNew={
                                !!item.newTag && gates[item.newTag.minVersion]?.supported === true
                              }
                            />
                            {/* Live count: auto-hidden when icon-collapsed. */}
                            {badge != null && <SidebarMenuBadge>{badge}</SidebarMenuBadge>}
                          </SidebarMenuItem>
                        );
                      })}
                    </SidebarMenu>
                  </SidebarGroupContent>
                </CollapsibleSection>
              </div>
              {/* Icon-only mirror: rendered only when sidebar is collapsed.
                  Same items, no section header chrome. */}
              <div className="hidden group-data-[collapsible=icon]:block">
                <SidebarGroupContent>
                  <SidebarMenu>
                    {items.map((item) => {
                      const isActive = isNavPathActive(activePath, item.path);
                      if (isHidden(item)) return null;
                      return (
                        <SidebarMenuItem key={item.path}>
                          <NavIconLink
                            item={item}
                            isActive={isActive}
                            end={item.path === "/"}
                            tooltip={item.title}
                          />
                        </SidebarMenuItem>
                      );
                    })}
                  </SidebarMenu>
                </SidebarGroupContent>
              </div>
            </SidebarGroup>
          );
        })}
      </SidebarContent>

      <SidebarFooter className="border-t border-sidebar-border">
        <SidebarMenu>
          {footerNav.map((item) => {
            if (isGated(item)) return null;
            const flyout = item.flyout?.filter((entry) => !isFlyoutHidden(entry));
            return (
              <FooterNavItem
                key={item.path}
                item={{ ...item, flyout }}
                isActive={isNavPathActive(activePath, item.path)}
                badge={badges[item.path]}
                entryBadges={{ "/people": badges["/people"] }}
              />
            );
          })}
        </SidebarMenu>
        {/* Identity switcher: current user + change/create. Pinned to the
            very bottom of the sidebar, below the account footer items. */}
        <UserSwitcher />
      </SidebarFooter>

      <SidebarRail />
    </Sidebar>
  );
});
