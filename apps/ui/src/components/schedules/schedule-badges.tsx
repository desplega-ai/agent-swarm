import { Bot, FileCode2, Repeat, Timer, Workflow } from "lucide-react";
import type { ScheduledTaskTargetType } from "@/api/types";
import { Badge } from "@/components/ui/badge";

export function scheduleTargetLabel(targetType: ScheduledTaskTargetType | undefined): string {
  return targetType === "workflow" ? "Workflow" : targetType === "script" ? "Script" : "Agent Task";
}

export function ScheduleTypeBadge({ scheduleType }: { scheduleType?: string }) {
  const isOneTime = scheduleType === "one_time";
  return (
    <Badge
      variant="outline"
      size="tag"
      className={
        isOneTime
          ? "border-status-active/30 bg-status-active/10 text-status-active-strong"
          : "border-status-success/30 bg-status-success/10 text-status-success-strong"
      }
    >
      {isOneTime ? <Timer aria-hidden="true" /> : <Repeat aria-hidden="true" />}
      {isOneTime ? "One-time" : "Recurring"}
    </Badge>
  );
}

export function ScheduleTargetBadge({ targetType }: { targetType?: ScheduledTaskTargetType }) {
  if (targetType === "workflow") {
    return (
      <Badge
        variant="outline"
        size="tag"
        className="border-status-paused/30 bg-status-paused/10 text-status-paused-strong"
      >
        <Workflow aria-hidden="true" />
        Workflow
      </Badge>
    );
  }

  if (targetType === "script") {
    return (
      <Badge
        variant="outline"
        size="tag"
        className="border-status-info/30 bg-status-info/10 text-status-info-strong"
      >
        <FileCode2 aria-hidden="true" />
        Script
      </Badge>
    );
  }

  return (
    <Badge
      variant="outline"
      size="tag"
      className="border-status-warning/30 bg-status-warning/10 text-status-warning-strong"
    >
      <Bot aria-hidden="true" />
      Agent Task
    </Badge>
  );
}
