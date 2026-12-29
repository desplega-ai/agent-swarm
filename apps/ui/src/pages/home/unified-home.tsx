/**
 * Unified Home: the `/` landing page and the command center. This is the only
 * home surface; there is no `/old-home` or `/old-dashboard`. To change what
 * `/` shows, change this file.
 *
 * The admin nudge banner and the metrics strip on top, then two columns. The
 * main column: Needs you (up to half the height, scrolling inside; one quiet
 * line when nothing waits) over the swarm activity, which takes the rest. The
 * side column: "One quick question" (admins, after setup, until the acquisition source is set), "Add me to ranking" (admins, until ranked), Favorites, then "Getting started" (Set up, then Get the swarm
 * working). Once setup is complete, "Getting started" leaves and Favorites
 * lists every favorite. Breakpoints follow the page's own width (container `home`), so a
 * wide side panel narrows Home like a narrow window: from `@5xl` the strip
 * stays put and the columns scroll on their own; below it the page scrolls as
 * one column.
 *
 * The page owns its scroll: from `lg` the layout's `main` does not scroll.
 *
 * The activity is feature-gated on API ≥1.76.0. The gate is evaluated against
 * the *resolved* version: while the version query is pending we render a
 * skeleton, never the "requires 1.76+" notice. That only shows on a confirmed
 * unsupported version.
 */

import { AlertTriangle } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useFeatureGate } from "@/api/hooks/use-feature-gate";
import {
  PostOnboardingChecklistCard,
  useSetupComplete,
} from "@/components/checklist/post-onboarding-checklist-card";
import { AddToRankingButton } from "@/components/dashboard/add-to-ranking-button";
import { AgentActivityTimeline } from "@/components/dashboard/agent-activity-timeline";
import { DashboardNudges } from "@/components/dashboard/dashboard-nudges";
import { AcquisitionSourceCard } from "@/components/home/acquisition-source-card";
import { ActivityDensity } from "@/components/home/activity-density";
import { ActivityTvLink, useActivityView } from "@/components/home/activity-view";
import { Favorites } from "@/components/home/favorites";
import { HomeMetrics } from "@/components/home/home-metrics";
import { useHomeCollapsed } from "@/components/home/home-widget";
import { NeedsYou } from "@/components/home/needs-you";
import { LocalNetworkHelp } from "@/components/shared/local-network-help";
import { AlertCallout } from "@/components/ui/alert-callout";
import { Skeleton } from "@/components/ui/skeleton";
import { useConfig } from "@/hooks/use-config";
import { cn } from "@/lib/utils";
import { isAgentPreview } from "../../lib/deployment-config";

/** The side column from `@5xl` (container `home`): it scrolls on its own under the fixed strip. */
const SIDE_COLUMN_BASE =
  "flex min-w-0 flex-col gap-4 @5xl/home:min-h-0 @5xl/home:pb-6 [&>*]:shrink-0";
/** The main column from `@5xl` (container `home`): Needs you and the activity share its height. */
const MAIN_COLUMN = "flex min-w-0 flex-col gap-4 @5xl/home:min-h-0 @5xl/home:pb-6";

export function UnifiedHome() {
  const { supported, currentVersion, isError, error } = useFeatureGate("1.76.0");
  const { config, pendingConnection } = useConfig();
  // Setup done: the checklist card hides itself and Favorites lists everything.
  const setupComplete = useSetupComplete();
  const favoritesCollapse = useHomeCollapsed("favorites");
  const sideColumnRef = useRef<HTMLDivElement | null>(null);
  const [hasOtherSideCards, setHasOtherSideCards] = useState(false);

  // Track whether any non-Favorites card (onboarding, ranking, acquisition) is
  // currently rendered in the side column so collapsing Favorites alone can
  // hand the column width back to Needs you and Swarm activity.
  useLayoutEffect(() => {
    const el = sideColumnRef.current;
    if (!el) return;
    const sync = () => {
      const hasOther = Array.from(el.children).some(
        (child) => !child.hasAttribute("data-home-favorites"),
      );
      setHasOtherSideCards(hasOther);
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(el, { childList: true });
    return () => observer.disconnect();
  }, []);

  const compactFavoritesRail = favoritesCollapse.collapsed && !hasOtherSideCards;

  // The greeting lives in the top bar's breadcrumb slot (Breadcrumbs renders
  // it on `/`).

  // Gate on the *resolved* version: `supported` is `false` while the version
  // query is pending, so distinguish "still resolving" from "confirmed too old".
  const versionResolved = currentVersion !== null;

  return (
    <div className="@container/home flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="flex flex-col gap-4 px-4 pb-4 pt-4 md:px-6 md:pb-6 @5xl/home:min-h-0 @5xl/home:flex-1 @5xl/home:pb-0">
        {!isAgentPreview && <DashboardNudges />}
        <HomeMetrics className="shrink-0" />
        <div
          className={cn(
            "grid grid-cols-1 gap-4 @5xl/home:min-h-0 @5xl/home:flex-1 @5xl/home:grid-rows-[minmax(0,1fr)]",
            compactFavoritesRail
              ? "@5xl/home:grid-cols-[minmax(0,1fr)_auto]"
              : "@5xl/home:grid-cols-[minmax(0,1fr)_minmax(320px,380px)]",
          )}
        >
          <div className={MAIN_COLUMN}>
            <NeedsYou className="shrink-0 @5xl/home:max-h-[50%] @5xl/home:min-h-0" />
            <div className="flex min-h-0 flex-col @5xl/home:flex-1">
              <TimelineRegion
                versionResolved={versionResolved}
                supported={supported}
                // A connection from URL params is not stored until the naming
                // dialog saves it: no attempt has failed yet.
                isError={isError && !pendingConnection}
                error={error}
                apiUrl={config.apiUrl}
              />
            </div>
          </div>
          <div
            ref={sideColumnRef}
            className={cn(
              SIDE_COLUMN_BASE,
              !compactFavoritesRail &&
                // The gutter (8px) sits in the page padding, so the cards end on the same edge.
                "@5xl/home:-mr-2 @5xl/home:overflow-y-auto @5xl/home:[scrollbar-gutter:stable]",
            )}
          >
            <AcquisitionSourceCard />
            <AddToRankingButton />
            <Favorites
              showAll={setupComplete}
              collapsed={favoritesCollapse.collapsed}
              onToggleCollapse={favoritesCollapse.toggle}
              compactRail={compactFavoritesRail}
            />
            <PostOnboardingChecklistCard />
          </div>
        </div>
      </div>
    </div>
  );
}

/** Density by default; Detail is the full task timeline. TV mode opens either one full screen. */
function HomeActivity() {
  const { view, toggle } = useActivityView();
  const actions = (
    <>
      <ActivityTvLink />
      {toggle}
    </>
  );
  return view === "density" ? (
    <ActivityDensity viewToggle={actions} className="@5xl/home:min-h-0 @5xl/home:flex-1" />
  ) : (
    <div className="h-80 shrink-0 md:h-[28rem] @5xl/home:h-auto @5xl/home:min-h-[20rem] @5xl/home:flex-1">
      <AgentActivityTimeline viewToggle={actions} />
    </div>
  );
}

function TimelineRegion({
  versionResolved,
  supported,
  isError,
  error,
  apiUrl,
}: {
  versionResolved: boolean;
  supported: boolean;
  isError: boolean;
  error: Error | null;
  apiUrl: string;
}) {
  // The version probe failed outright (dead apiUrl, bad key, CORS, network):
  // stop spinning a skeleton forever and tell the user why, with a way out.
  if (!versionResolved && isError) {
    return (
      <AlertCallout tone="error" icon={AlertTriangle} title="Can't reach the API server">
        {error?.message ? `${error.message}.` : "The health check failed."} Check your connection
        under{" "}
        <Link to="/settings/connections" className="underline underline-offset-2">
          Settings → Servers
        </Link>
        .{/* `fetch` rejects with a TypeError when no response came back. */}
        {error instanceof TypeError ? <LocalNetworkHelp apiUrl={apiUrl} /> : null}
      </AlertCallout>
    );
  }

  // Version query still in flight: placeholder, no premature notice.
  if (!versionResolved) {
    return <Skeleton className="h-64 w-full shrink-0 rounded-xl" />;
  }

  // Confirmed older API server: the timeline surface isn't available.
  if (!supported) {
    return (
      <AlertCallout tone="info">Swarm activity needs Agent Swarm API 1.76 or newer.</AlertCallout>
    );
  }

  return <HomeActivity />;
}

export default UnifiedHome;
