/**
 * TV mode (`/activity/tv`): the swarm activity alone, full viewport, for a
 * wall screen. Outside the app shell (no sidebar, header or footer). The
 * controls (view switch, zoom, full screen, exit) fade out after a few idle
 * seconds and come back on any pointer or key input; the Detail timeline
 * returns to live on its own after a longer idle stretch.
 */

import { Maximize, Minimize, X } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useSyncExternalStore } from "react";
import { Link, Navigate, useLocation } from "react-router-dom";
import { StatusProvider } from "@/app/status-context";
import { AgentActivityTimeline } from "@/components/dashboard/agent-activity-timeline";
import { ActivityDensity } from "@/components/home/activity-density";
import { useActivityView } from "@/components/home/activity-view";
import { AccessEndedScreen } from "@/components/layout/access-ended-screen";
import { SectionRoute } from "@/components/layout/section-route";
import { useAccessCheck } from "@/components/layout/use-access-check";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useConfig } from "@/hooks/use-config";
import { useIdle } from "@/hooks/use-idle";
import { cn } from "@/lib/utils";

const CONTROLS_IDLE_MS = 3_000;
const RESUME_LIVE_IDLE_MS = 30_000;

function subscribeFullscreen(onChange: () => void) {
  document.addEventListener("fullscreenchange", onChange);
  return () => document.removeEventListener("fullscreenchange", onChange);
}

function toggleFullscreen() {
  if (document.fullscreenElement) void document.exitFullscreen();
  else void document.documentElement.requestFullscreen().catch(() => {});
}

function TvButton({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Tooltip delayDuration={300}>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}

function ActivityTv() {
  const { view, toggle } = useActivityView();
  const controlsHidden = useIdle(CONTROLS_IDLE_MS);
  const resumeLive = useIdle(RESUME_LIVE_IDLE_MS);
  const fullscreen = useSyncExternalStore(subscribeFullscreen, () => !!document.fullscreenElement);
  // Leaving TV mode leaves full screen too: an SPA navigation would keep it.
  useEffect(
    () => () => {
      if (document.fullscreenElement) void document.exitFullscreen();
    },
    [],
  );

  const actions = (
    <>
      {toggle}
      {document.fullscreenEnabled ? (
        <TvButton label={fullscreen ? "Exit full screen" : "Full screen"}>
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            onClick={toggleFullscreen}
            aria-label={fullscreen ? "Exit full screen" : "Full screen"}
          >
            {fullscreen ? <Minimize className="size-3.5" /> : <Maximize className="size-3.5" />}
          </Button>
        </TvButton>
      ) : null}
      <TvButton label="Exit TV mode">
        <Button asChild variant="outline" size="icon-sm">
          <Link to="/" aria-label="Exit TV mode">
            <X className="size-3.5" aria-hidden />
          </Link>
        </Button>
      </TvButton>
    </>
  );

  return (
    <div
      className={cn("flex h-dvh flex-col bg-canvas p-2 md:p-3", controlsHidden && "cursor-none")}
    >
      {view === "density" ? (
        <ActivityDensity viewToggle={actions} tv={{ controlsHidden }} className="min-h-0 flex-1" />
      ) : (
        <div className="min-h-0 flex-1">
          <AgentActivityTimeline viewToggle={actions} tv={{ controlsHidden, resumeLive }} />
        </div>
      )}
    </div>
  );
}

export default function ActivityTvPage() {
  const { isConfigured } = useConfig();
  const { pathname } = useLocation();
  const access = useAccessCheck();
  if (!isConfigured) return <Navigate to="/setup" replace state={{ from: pathname }} />;
  // As in the app shell: once the API rejects the key, no cached activity stays on the wall.
  if (access.ended) {
    return <AccessEndedScreen checking={access.checking} onRetry={access.retry} />;
  }
  // The app shell owns `StatusProvider`; the role guard reads it.
  return (
    <StatusProvider pollIntervalMs={30_000}>
      <SectionRoute section="home">
        <ActivityTv />
      </SectionRoute>
    </StatusProvider>
  );
}
