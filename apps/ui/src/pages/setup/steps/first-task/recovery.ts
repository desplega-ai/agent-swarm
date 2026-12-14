import type { AgentTaskStatus, OnboardingResponse } from "@/api/types";
import { TERMINAL_STATUSES } from "@/lib/task-activity";

export function canRetryFirstTask(onboarding: OnboardingResponse): boolean {
  const { state, signals } = onboarding;
  const stepStatus = state.steps.first_task.status;
  const taskStatus = signals.firstTask?.status as AgentTaskStatus | undefined;
  return (
    Boolean(state.firstTaskId) &&
    stepStatus !== "done" &&
    stepStatus !== "skipped" &&
    taskStatus !== undefined &&
    taskStatus !== "completed" &&
    TERMINAL_STATUSES.has(taskStatus)
  );
}
