import { Tv } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { readStringParam, useUrlSearchState } from "@/hooks/use-url-search-state";

export type ActivityView = "density" | "detail";
const VIEW_KEY = "agent-swarm:home:activity-view";
/** The search param that opens one view from a link. */
const VIEW_PARAM = "activity";
const VIEW_OPTIONS = [
  { value: "density", label: "Density", tooltip: "Task counts over time, per agent" },
  { value: "detail", label: "Detail", tooltip: "Every task as a bar, with zoom" },
] as const;

function readStoredView(): ActivityView {
  try {
    return window.localStorage.getItem(VIEW_KEY) === "detail" ? "detail" : "density";
  } catch {
    return "density";
  }
}

/**
 * The swarm activity view (Density by default, Detail is the full task
 * timeline) and its switch. `?activity=detail` in the URL wins; without it the
 * last pick in this browser applies, shared by Home and the TV mode page.
 */
export function useActivityView() {
  const { searchParams, setParam } = useUrlSearchState();
  const [stored, setStored] = useState<ActivityView>(readStoredView);
  const linked = readStringParam(searchParams, VIEW_PARAM);
  const view: ActivityView = linked === "detail" || linked === "density" ? linked : stored;
  const pick = (next: ActivityView) => {
    setStored(next);
    setParam(VIEW_PARAM, next, { defaultValue: "density" });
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
      <TooltipContent side="bottom">TV mode, for a wall display</TooltipContent>
    </Tooltip>
  );
}
