/**
 * Dashboard adapter for <SessionPanel>: derives the page key and footer from
 * the current route and docks the panel on the right from `xl` up. Below
 * that, docking would leave the page too narrow (at 1024 px with the nav
 * open, about 270 px), so the panel opens as a sheet over the page instead:
 * up to 420 px wide on tablets, full screen on phones. From 1280 to 1439 px
 * the docked panel collapses the nav to icons while it is open, so the page
 * keeps about 850 px instead of 640, and gives the nav back on close.
 * Everything else lives in `components/session-panel`.
 */

import { MessageSquarePlus } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useLocation } from "react-router-dom";
import { SessionPanel } from "@/components/session-panel";
import { AnimatedReveal } from "@/components/shared/animated-reveal";
import { ResizeHandle } from "@/components/shared/resize-handle";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useCollapseNavWhile } from "@/hooks/use-collapse-nav-while";
import { useConfig } from "@/hooks/use-config";
import {
  buildPageContextFooter,
  getPageContext,
  type PageContext,
  pageContextLabel,
} from "@/lib/page-context";
import { cn } from "@/lib/utils";
import { useContextPanel } from "./context-panel-state";

const DOCK_QUERY = "(min-width: 1280px)";
const WIDE_QUERY = "(min-width: 1440px)";

/** The docked panel's width: from its original 380 px up to half the window, kept per browser. */
const PANEL_MIN = 380;
const PANEL_STEP = 16;
const PANEL_WIDTH_KEY = "agent-swarm:context-panel-width";

function panelMax(): number {
  return typeof window === "undefined"
    ? PANEL_MIN
    : Math.max(PANEL_MIN, Math.floor(window.innerWidth / 2));
}

function readPanelWidth(): number {
  try {
    const stored = Number(window.localStorage.getItem(PANEL_WIDTH_KEY));
    return Number.isFinite(stored) && stored > 0 ? stored : PANEL_MIN;
  } catch {
    return PANEL_MIN;
  }
}

function usePanelWidth() {
  const [width, setWidthState] = useState(readPanelWidth);
  const [max, setMax] = useState(panelMax);
  useEffect(() => {
    const onResize = () => setMax(panelMax());
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const setWidth = useCallback((next: number, save: boolean) => {
    const clamped = Math.min(panelMax(), Math.max(PANEL_MIN, Math.round(next)));
    setWidthState(clamped);
    if (!save) return;
    try {
      window.localStorage.setItem(PANEL_WIDTH_KEY, String(clamped));
    } catch {
      /* best-effort */
    }
  }, []);
  // A narrower window clamps the stored width without forgetting it.
  return { width: Math.min(width, max), max, setWidth };
}

/** The page column (header, route content, footer): what "Add screenshot" captures. */
const pageColumn = () => document.querySelector<HTMLElement>('[data-slot="sidebar-inset"]');

function usePageContext(): PageContext | null {
  const { pathname, search, hash } = useLocation();
  // biome-ignore lint/correctness/useExhaustiveDependencies: search/hash feed window.location.href
  return useMemo(
    () => getPageContext({ pathname, url: window.location.href, title: document.title }),
    [pathname, search, hash],
  );
}

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mql = window.matchMedia(query);
    const onChange = () => setMatches(mql.matches);
    onChange();
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}

/** True where the page offers a session about itself: the phone header menu shows the row. */
export function useContextPanelOffered(): boolean {
  const { supported } = useContextPanel();
  const pageCtx = usePageContext();
  return supported && pageCtx !== null;
}

/** Header button next to the notification bell. Hidden where the panel is not offered. */
export function ContextPanelToggle({ className }: { className?: string } = {}) {
  const { supported, open, toggle } = useContextPanel();
  const pageCtx = usePageContext();
  if (!supported || !pageCtx) return null;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant={open ? "secondary" : "ghost"}
          size="icon"
          className={cn("size-8", className)}
          onClick={toggle}
          aria-label="Session about this page"
          aria-pressed={open}
        >
          <MessageSquarePlus className="size-4" />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">Session about this page (⌘I)</TooltipContent>
    </Tooltip>
  );
}

export function ContextSessionPanel() {
  const { open, setOpen, focusedSession } = useContextPanel();
  const pageCtx = usePageContext();
  const canDock = useMediaQuery(DOCK_QUERY);
  const isWide = useMediaQuery(WIDE_QUERY);
  const { config } = useConfig();
  const docked = open && !!pageCtx && canDock;
  useCollapseNavWhile(docked && !isWide);
  const panelWidth = usePanelWidth();

  const panel = pageCtx ? (
    <SessionPanel
      pageKey={pageCtx.pageKey}
      contextLabel={pageContextLabel(pageCtx)}
      contextFooter={buildPageContextFooter(pageCtx)}
      storageNamespace={config.apiUrl}
      screenshotTarget={pageColumn}
      onClose={() => setOpen(false)}
      initialSelection={
        focusedSession?.pageKey === pageCtx.pageKey ? focusedSession.rootTaskId : undefined
      }
    />
  ) : null;

  if (canDock) {
    // Width reveal on open and close (the settings-rail pattern). The inner
    // aside carries the width, so a resize never animates.
    return (
      <AnimatedReveal open={docked} axis="x" className="shrink-0">
        <aside
          aria-label="Session about this page"
          // A floating panel on the canvas, like the sidebar and the page: 8px
          // apart, rounded, bordered.
          className="relative my-2 mr-2 flex h-[calc(100svh-1rem)] flex-col overflow-hidden rounded-xl border border-border bg-background shadow-xs"
          style={{ width: panelWidth.width }}
        >
          <ResizeHandle
            edge="left"
            width={panelWidth.width}
            min={PANEL_MIN}
            max={panelWidth.max}
            defaultWidth={PANEL_MIN}
            step={PANEL_STEP}
            onResize={panelWidth.setWidth}
            label="Resize the session panel"
          />
          {panel}
        </aside>
      </AnimatedReveal>
    );
  }
  if (!open || !panel) return null;
  return (
    <Sheet open onOpenChange={setOpen}>
      <SheetContent
        side="right"
        showCloseButton={false}
        // Focusing the first control would ring the close button and, on a
        // phone, could pop the keyboard before the user chose to type.
        onOpenAutoFocus={(e) => e.preventDefault()}
        className="w-full gap-0 p-0 pb-[env(safe-area-inset-bottom)] sm:max-w-[420px]"
      >
        <SheetTitle className="sr-only">Session about this page</SheetTitle>
        <SheetDescription className="sr-only">
          Start or continue a swarm session with this page's context attached.
        </SheetDescription>
        {panel}
      </SheetContent>
    </Sheet>
  );
}
