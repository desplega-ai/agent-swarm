import { useId } from "react";
import { useScripts } from "@/api/hooks/use-scripts";
import { useWorkflows } from "@/api/hooks/use-workflows";
import type { ScheduledTaskTargetType } from "@/api/types";
import { scheduleTargetLabel } from "@/components/schedules/schedule-target-label";
import { Label } from "@/components/ui/label";
import { SegmentedControl } from "@/components/ui/segmented-control";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";

export interface ScheduleTargetFormValue {
  targetType: ScheduledTaskTargetType;
  taskTemplate: string;
  workflowId: string;
  scriptName: string;
  scriptArgsText: string;
}

export const EMPTY_SCHEDULE_TARGET: ScheduleTargetFormValue = {
  targetType: "agent-task",
  taskTemplate: "",
  workflowId: "",
  scriptName: "",
  scriptArgsText: "{}",
};

const TARGET_TYPE_OPTIONS: { value: ScheduledTaskTargetType; label: string }[] = [
  { value: "agent-task", label: scheduleTargetLabel("agent-task") },
  { value: "workflow", label: scheduleTargetLabel("workflow") },
  { value: "script", label: scheduleTargetLabel("script") },
];

const SCHEDULE_TYPE_OPTIONS: { value: "cron" | "interval"; label: string }[] = [
  { value: "cron", label: "Cron" },
  { value: "interval", label: "Interval" },
];

/** Cron or interval, shared by the schedule create and edit dialogs. */
export function ScheduleTypeField({
  value,
  onChange,
}: {
  value: "cron" | "interval";
  onChange: (next: "cron" | "interval") => void;
}) {
  const labelId = useId();
  return (
    <div className="space-y-2">
      <Label id={labelId}>Schedule type</Label>
      <SegmentedControl
        aria-labelledby={labelId}
        className="flex w-fit"
        value={value}
        onValueChange={onChange}
        options={SCHEDULE_TYPE_OPTIONS}
      />
    </div>
  );
}

/** Returns null for blank input or a JSON object, and an error otherwise. */
function validateScriptArgsText(text: string): string | null {
  if (!text.trim()) return null;
  try {
    const args: unknown = JSON.parse(text);
    if (args === null || typeof args !== "object" || Array.isArray(args)) {
      return "Script args must be a JSON object (or left empty).";
    }
  } catch {
    return "Script args must be valid JSON (or left empty).";
  }
  return null;
}

/**
 * Target-type selector + conditional target fields, shared by the schedule
 * create and edit dialogs. Owns targetType, taskTemplate (agent-task),
 * workflowId (workflow), and scriptName/scriptArgs (script) — the parent form
 * keeps everything else (model, priority, timezone, ...).
 */
export function ScheduleTargetFields({
  value,
  onChange,
}: {
  value: ScheduleTargetFormValue;
  onChange: (next: ScheduleTargetFormValue) => void;
}) {
  const { data: workflows } = useWorkflows();
  const { data: scripts } = useScripts({ scope: "global" });
  const targetTypeId = useId();
  const scriptArgsId = useId();
  const scriptArgsErrorId = `${scriptArgsId}-error`;
  const scriptArgsError =
    value.targetType === "script" ? validateScriptArgsText(value.scriptArgsText) : null;

  return (
    <>
      <div className="space-y-2">
        <Label id={targetTypeId}>Target</Label>
        <SegmentedControl
          aria-labelledby={targetTypeId}
          className="flex w-fit"
          value={value.targetType}
          onValueChange={(targetType) => onChange({ ...value, targetType })}
          options={TARGET_TYPE_OPTIONS}
        />
      </div>

      {value.targetType === "agent-task" && (
        <div className="space-y-2">
          <Label>Task template *</Label>
          <Textarea
            placeholder="What the agent should do"
            value={value.taskTemplate}
            onChange={(e) => onChange({ ...value, taskTemplate: e.target.value })}
            required
            rows={3}
          />
        </div>
      )}

      {value.targetType === "workflow" && (
        <div className="space-y-2">
          <Label>Workflow *</Label>
          <Select
            value={value.workflowId}
            onValueChange={(v) => onChange({ ...value, workflowId: v })}
          >
            <SelectTrigger>
              <SelectValue placeholder="Select a workflow" />
            </SelectTrigger>
            <SelectContent>
              {workflows?.map((w) => (
                <SelectItem key={w.id} value={w.id}>
                  {w.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}

      {value.targetType === "script" && (
        <>
          <div className="space-y-2">
            <Label>Script *</Label>
            <Select
              value={value.scriptName}
              onValueChange={(v) => onChange({ ...value, scriptName: v })}
            >
              <SelectTrigger>
                <SelectValue placeholder="Select a global script" />
              </SelectTrigger>
              <SelectContent>
                {scripts?.map((s) => (
                  <SelectItem key={s.id} value={s.name}>
                    {s.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-2">
            <Label htmlFor={scriptArgsId}>Script args (JSON)</Label>
            <Textarea
              id={scriptArgsId}
              aria-invalid={!!scriptArgsError}
              aria-describedby={scriptArgsError ? scriptArgsErrorId : undefined}
              placeholder="{}"
              value={value.scriptArgsText}
              onChange={(e) => onChange({ ...value, scriptArgsText: e.target.value })}
              rows={3}
              className="font-mono text-xs"
            />
            {scriptArgsError && (
              <p id={scriptArgsErrorId} className="text-xs text-destructive">
                {scriptArgsError}
              </p>
            )}
          </div>
        </>
      )}
    </>
  );
}

/** Shared submit-disable check across the create + edit dialogs. */
export function isScheduleTargetInvalid(value: ScheduleTargetFormValue): boolean {
  switch (value.targetType) {
    case "agent-task":
      return !value.taskTemplate.trim();
    case "workflow":
      return !value.workflowId;
    case "script":
      return !value.scriptName || !!validateScriptArgsText(value.scriptArgsText);
    default:
      return false;
  }
}
