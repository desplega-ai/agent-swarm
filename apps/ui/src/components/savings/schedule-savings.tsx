import { PiggyBank } from "lucide-react";
import { Link } from "react-router-dom";
import { useScheduleSavings } from "@/api/hooks/use-savings";
import type { SavingsScheduleRow, SavingsTargetRow } from "@/api/types";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { formatUsd } from "@/pages/usage/usage-format";
import { calibrationNote } from "./workflow-savings";

const isModelled = (row: SavingsScheduleRow | undefined): row is SavingsTargetRow =>
  row?.basis === "modelled";

/**
 * The 30-day saved amount in the schedule header. Only a workflow or script
 * schedule has one; it links to the target's Savings tab. Shows nothing while
 * loading, on error, or when there is no saving.
 */
export function ScheduleSavingsHeaderAmount({
  scheduleId,
  targetHref,
}: {
  scheduleId: string;
  targetHref: string | undefined;
}) {
  const { data } = useScheduleSavings(scheduleId);
  const row = data?.valid ? data.rows[0] : undefined;
  if (!data || !isModelled(row)) return null;
  const chip = (
    <span className="inline-flex items-center gap-1.5 rounded-md border border-status-success/30 bg-status-success/5 px-2 py-0.5 text-xs">
      <PiggyBank className="size-3.5 text-status-success-strong" />
      <span className="font-mono font-semibold tabular-nums text-status-success-strong">
        {formatUsd(row.savingUsd.p50)}
      </span>
      <span className="text-muted-foreground">saved in {data.window.days} days</span>
    </span>
  );
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {targetHref ? (
          <Link to={targetHref} className="transition-opacity hover:opacity-80">
            {chip}
          </Link>
        ) : (
          chip
        )}
      </TooltipTrigger>
      <TooltipContent side="bottom" align="start" className="max-w-xs whitespace-normal">
        Likely {formatUsd(row.savingUsd.p10)} to {formatUsd(row.savingUsd.p90)}. This is the saving
        of the {row.kind === "workflow" ? "workflow" : "script"} it runs, shared with its other
        schedules. {calibrationNote(data)}
        {targetHref ? " Click for details." : ""}
      </TooltipContent>
    </Tooltip>
  );
}
