/**
 * App shell for `layout: "sidebar"` swarm apps: a left sidebar (app name, the
 * app's pages, an optional footer element) and a one-line page header (title
 * or crumbs, description, page and app actions) over the scrolling page body. Below `md` the sidebar folds into a menu
 * button in the header; from `md` up a header toggle collapses it (per app, in
 * localStorage). The runtime (`app-surface.tsx`) owns routing; this
 * file is layout only.
 */

import { LayoutGrid, Menu, PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { type ReactNode, type Ref, useRef, useState } from "react";
import type { AppPageDef } from "@/api/types";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { catalogIcon } from "@/lib/json-render/icons";
import { useJsonRenderThemeAttr } from "@/lib/json-render/theme-scope";
import { OverflowTip } from "@/lib/json-render/tip";
import { cn } from "@/lib/utils";

export interface ShellNavItem {
  name: string;
  title: string;
  icon?: string;
  href: string;
}

/**
 * Pages the sidebar lists: every page except `nav: false` ones and pages with a
 * required param (they cannot open without one). The default page comes first,
 * then the rest in definition order: a page added late to the definition must
 * not push the app's landing page to the bottom of the list.
 */
export function shellNavItems(
  pages: Record<string, AppPageDef>,
  hrefFor: (page: string) => string,
  defaultPage?: string,
): ShellNavItem[] {
  const entries = Object.entries(pages);
  const ordered = defaultPage
    ? [
        ...entries.filter(([name]) => name === defaultPage),
        ...entries.filter(([name]) => name !== defaultPage),
      ]
    : entries;
  return ordered
    .filter(
      ([, page]) =>
        page.nav !== false && !Object.values(page.params ?? {}).some((param) => param.required),
    )
    .map(([name, page]) => ({
      name,
      title: page.title ?? name,
      icon: page.icon,
      href: hrefFor(name),
    }));
}

const collapsedKey = (appId: string) => `agent-swarm:app-sidebar-collapsed:${appId}`;

function readCollapsed(appId: string): boolean {
  try {
    return window.localStorage.getItem(collapsedKey(appId)) === "1";
  } catch {
    return false;
  }
}

function isPlainLeftClick(event: React.MouseEvent): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

export function AppShell({
  appId,
  items,
  activePage,
  onNavigate,
  appName,
  appDescription,
  appActions,
  title,
  description,
  crumbs,
  actions,
  footer,
  surfaceClass,
  scrollRef,
  children,
}: {
  /** Keys the desktop sidebar's collapsed state in localStorage. */
  appId: string;
  items: ShellNavItem[];
  activePage: string;
  onNavigate: (href: string) => void;
  /** Named atop the sidebar (and above the page title on phones, where the sidebar folds). */
  appName: string;
  appDescription?: string;
  /** App-level controls (open full, copy link, refresh, settings), right of the page actions. */
  appActions?: ReactNode;
  title: string;
  description?: string;
  /** Crumbs for a page the sidebar does not list; they end with the page title and replace it. */
  crumbs?: ReactNode;
  actions?: ReactNode;
  /** The page's `sidebarFooter` element, pinned to the bottom of the sidebar. */
  footer?: ReactNode;
  /** Background of the canvas, repeated on the header. */
  surfaceClass: string;
  scrollRef?: Ref<HTMLDivElement>;
  children: ReactNode;
}) {
  const themeAttr = useJsonRenderThemeAttr();
  const [collapsed, setCollapsed] = useState(() => readCollapsed(appId));
  const toggleCollapsed = () => {
    const next = !collapsed;
    setCollapsed(next);
    try {
      window.localStorage.setItem(collapsedKey(appId), next ? "1" : "0");
    } catch {
      // Storage blocked (private mode): the toggle still works for this visit.
    }
  };
  // A page the sidebar does not list (a detail page) keeps the item the viewer
  // came from highlighted, else the first item, so the sidebar never goes blank.
  const lastListed = useRef<string | undefined>(undefined);
  if (items.some((item) => item.name === activePage)) lastListed.current = activePage;
  const highlighted = items.some((item) => item.name === activePage)
    ? activePage
    : (lastListed.current ?? items[0]?.name);
  const link = (item: ShellNavItem, className: string) => {
    const Icon = catalogIcon(item.icon) ?? LayoutGrid;
    const active = item.name === highlighted;
    return (
      <a
        key={item.name}
        href={item.href}
        aria-current={item.name === activePage ? "page" : undefined}
        onClick={(event) => {
          // Plain click routes in-app; modified clicks keep the browser's new-tab behavior.
          if (!isPlainLeftClick(event)) return;
          event.preventDefault();
          onNavigate(item.href);
        }}
        className={cn(
          className,
          active
            ? "bg-accent font-medium text-foreground shadow-[inset_2px_0_0_var(--color-primary)]"
            : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
        )}
      >
        <Icon aria-hidden className="size-4 shrink-0" />
        <span className="truncate">{item.title}</span>
      </a>
    );
  };

  return (
    // A two-row grid: the sidebar's app block and the page header share row 1
    // (subgrid), so their bottom borders stay one line even when the header's
    // actions wrap to more rows. Below `md` the sidebar is hidden and the
    // header keeps its own wrapping height.
    <div
      className={cn(
        "app-density grid min-h-0 min-w-0 flex-1 grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)] [--app-shell-header-h:3rem]",
        !collapsed && "md:grid-cols-[15rem_minmax(0,1fr)]",
      )}
      data-testid="app-shell"
    >
      <nav
        id={`app-shell-sidebar-${appId}`}
        aria-label="App pages"
        className={cn(
          "row-span-2 hidden min-h-0 grid-rows-subgrid border-r border-border",
          !collapsed && "md:grid",
        )}
        data-testid="app-shell-sidebar"
      >
        <div className="min-w-0 border-b border-border px-4" data-testid="app-shell-app">
          {/* One header row tall at the top (minus the border, so a one-row header
              is not pushed 1px taller), so the name lines up with the page title. */}
          <div className="flex h-[calc(var(--app-shell-header-h)-1px)] flex-col justify-center">
            <p className="truncate text-sm font-semibold">{appName}</p>
            {appDescription ? (
              <OverflowTip
                content={appDescription}
                className="block truncate text-xs text-muted-foreground"
              >
                {appDescription}
              </OverflowTip>
            ) : null}
          </div>
        </div>
        <div className="flex min-h-0 flex-col">
          <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-2">
            {items.map((item) =>
              link(
                item,
                "flex items-center gap-2 rounded-md px-2 py-1.5 text-sm transition-colors",
              ),
            )}
          </div>
          {footer ? (
            <div className="border-t border-border p-3" data-testid="app-shell-sidebar-footer">
              {footer}
            </div>
          ) : null}
        </div>
      </nav>
      <div className="row-span-2 grid min-h-0 min-w-0 grid-cols-[minmax(0,1fr)] grid-rows-subgrid">
        <header
          className={cn(
            // When title and actions do not fit one line, the actions wrap to their
            // own row instead of squeezing the title to 0px or leaving the screen.
            "flex min-h-[var(--app-shell-header-h)] shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-border px-4 py-2",
            // A phone keeps one row: the caller moves page actions and the description
            // into the More actions sheet, so nothing is left to wrap.
            "max-md:flex-nowrap max-md:gap-x-1 max-md:py-1 max-md:pr-1 max-md:pl-3",
            surfaceClass,
          )}
          data-testid="app-shell-header"
        >
          <div className="flex min-w-[min(12rem,100%)] flex-1 items-center gap-2 max-md:min-w-0">
            {items.length > 0 ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="outline"
                    size="icon"
                    className="size-8 shrink-0 md:hidden"
                    aria-label="App pages"
                  >
                    <Menu className="size-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="min-w-48" {...themeAttr}>
                  {items.map((item) => {
                    const Icon = catalogIcon(item.icon) ?? LayoutGrid;
                    return (
                      <DropdownMenuItem
                        key={item.name}
                        onSelect={() => onNavigate(item.href)}
                        className={cn(item.name === highlighted && "bg-muted font-medium")}
                        aria-current={item.name === activePage ? "page" : undefined}
                      >
                        <Icon aria-hidden className="size-4" />
                        {item.title}
                      </DropdownMenuItem>
                    );
                  })}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
            <Button
              variant="ghost"
              size="icon"
              className="hidden size-8 shrink-0 md:inline-flex"
              aria-label={collapsed ? "Expand app sidebar" : "Collapse app sidebar"}
              aria-expanded={!collapsed}
              aria-controls={`app-shell-sidebar-${appId}`}
              onClick={toggleCollapsed}
              data-testid="app-shell-sidebar-toggle"
            >
              {collapsed ? (
                <PanelLeftOpen className="size-4" />
              ) : (
                <PanelLeftClose className="size-4" />
              )}
            </Button>
            <div className="flex min-w-0 flex-col gap-x-3 md:flex-row md:items-baseline">
              {/* The sidebar names the app; while it is folded or collapsed the header does. */}
              <p
                className={cn("truncate text-xs text-muted-foreground", !collapsed && "md:hidden")}
              >
                {appName}
              </p>
              {crumbs ?? <h2 className="shrink-0 truncate text-sm font-semibold">{title}</h2>}
              {description ? (
                <p
                  className="truncate text-xs text-muted-foreground max-md:hidden"
                  title={description}
                >
                  {description}
                </p>
              ) : null}
            </div>
          </div>
          {actions || appActions ? (
            <div
              // The page-action Stack lays out as one centered row (a column Stack would
              // stack "Updated …" over its button); it wraps and a too-long label
              // ellipsizes, so every control stays on screen.
              className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2 [&>*]:max-w-full [&>*]:flex-row! [&>*]:flex-wrap [&>*]:items-center! [&>*]:justify-end [&_button]:max-w-full [&_button]:overflow-hidden [&_button]:text-ellipsis"
              data-testid="app-shell-actions"
            >
              {actions}
              {actions && appActions ? (
                <span aria-hidden className="hidden h-5 w-px bg-border md:block" />
              ) : null}
              {appActions}
            </div>
          ) : null}
        </header>
        {/* The body is the scroll container, with the same classes as the plain
            canvas: a bounded height lets a `fill` Stack take the remaining space
            and scroll its own panes, while ordinary content scrolls the body. */}
        <div
          ref={scrollRef}
          className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-3 md:p-4"
          data-testid="app-shell-body"
        >
          {children}
        </div>
      </div>
    </div>
  );
}
