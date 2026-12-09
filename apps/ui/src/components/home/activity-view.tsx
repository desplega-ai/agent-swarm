import { Tv } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

export type ActivityView = "density" | "detail";
const VIEW_KEY = "agent-swarm:home:activity-view";
const VIEW_OPTIONS = [
  { value: "density", label: "Density", tooltip: "Counts per 15 minutes: calm at any volume" },
  { value: "detail", label: "Detail", tooltip: "Every task as a bar, with zoom and history" },
] as const;

function readView(): ActivityView {
  try {
    return window.localStorage.getItem(VIEW_KEY) === "detail" ? "detail" : "density";
  } catch {
    return "density";
  }
}

/**
 * The swarm activity view (Density by default, Detail is the full task
 * timeline) and its switch. The pick is kept per browser, shared by Home and
 * the TV mode page.
 */
export function useActivityView() {
  const [view, setView] = useState<ActivityView>(readView);
  const pick = (next: ActivityView) => {
    setView(next);
    try {
      window.localStorage.setItem(VIEW_KEY, next);
    } catch {
      /* best-effort */
    }
  };
  const toggle = (
    <SegmentedControl
      size="sm"
      className="h-8"
      aria-label="Activity view"
      value={view}
      onValueChange={pick}
      options={VIEW_OPTIONS}
    />
  );
  return { view, toggle };
}

/** Header button that opens the activity in TV mode (`/activity/tv`). */
export function ActivityTvLink() {
  return (
    <Tooltip delayDuration={300}>
      <TooltipTrigger asChild>
        {/* Below lg the header is already full; a wall display opens it from a desktop. */}
        <Button asChild variant="outline" size="icon-sm" className="max-lg:hidden">
          <Link to="/activity/tv" aria-label="Open TV mode">
            <Tv className="size-3.5" aria-hidden />
          </Link>
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">
        TV mode: full screen and live, for a wall display
      </TooltipContent>
    </Tooltip>
  );
}
