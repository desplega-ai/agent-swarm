import type {
  AgentTask,
  SavingsScheduleRow,
  ScheduledTaskTargetType,
  ScriptRunListItem,
  WorkflowRunSummary,
} from "../../../api/types";
import { formatDuration, parseUTCDate } from "../../../lib/utils";

export interface ScheduleSuccessRate {
  percent: number;
  completed: number;
  terminal: number;
}

export interface ScheduleAvgCost {
  amount: number;
  basis: "target-30d" | "tasks-30d" | "tasks";
}

export interface ScheduleRunStats {
  runCount: number | undefined;
  successRate: ScheduleSuccessRate | null;
  avgDurationMs: number | null;
  avgCostUsd: ScheduleAvgCost | null;
}

const WORKFLOW_TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled"]);
const SCRIPT_TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled", "aborted_limit"]);
const TASK_TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled"]);

function averageDurationMs(
  items: ReadonlyArray<{ startedAt: string; finishedAt?: string }>,
): number | null {
  let totalMs = 0;
  let count = 0;
  for (const item of items) {
    if (!item.finishedAt) continue;
    const startMs = parseUTCDate(item.startedAt).getTime();
    const endMs = parseUTCDate(item.finishedAt).getTime();
    if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs < startMs) continue;
    totalMs += endMs - startMs;
    count += 1;
  }
  return count > 0 ? totalMs / count : null;
}

function computeSuccessRate(
  statuses: ReadonlyArray<string>,
  terminalStatuses: ReadonlySet<string>,
): ScheduleSuccessRate | null {
  let terminal = 0;
  let completed = 0;
  for (const status of statuses) {
    if (!terminalStatuses.has(status)) continue;
    terminal += 1;
    if (status === "completed") completed += 1;
  }
  if (terminal === 0) return null;
  return {
    percent: Math.round((completed / terminal) * 100),
    completed,
    terminal,
  };
}

export function formatAvgRunDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  return formatDuration(ms);
}

export function computeScheduleStats(input: {
  targetType: ScheduledTaskTargetType | undefined;
  workflowRuns?: ReadonlyArray<WorkflowRunSummary>;
  workflowRunsTotal?: number;
  scriptRuns?: ReadonlyArray<ScriptRunListItem>;
  scriptRunsTotal?: number;
  tasks?: ReadonlyArray<AgentTask>;
  tasksTotal?: number;
  savingsRow?: SavingsScheduleRow;
}): ScheduleRunStats {
  const { targetType, savingsRow } = input;

  if (targetType === "workflow") {
    const runs = input.workflowRuns ?? [];
    const avgCostUsd: ScheduleAvgCost | null =
      savingsRow && savingsRow.basis === "modelled" && savingsRow.runs > 0
        ? {
            amount: (savingsRow.measuredUsd + savingsRow.estimatedLlmUsd) / savingsRow.runs,
            basis: "target-30d",
          }
        : null;
    return {
      runCount: input.workflowRunsTotal,
      successRate: computeSuccessRate(
        runs.map((r) => r.status),
        WORKFLOW_TERMINAL_STATUSES,
      ),
      avgDurationMs: averageDurationMs(runs),
      avgCostUsd,
    };
  }

  if (targetType === "script") {
    const runs = input.scriptRuns ?? [];
    const avgCostUsd: ScheduleAvgCost | null =
      savingsRow && savingsRow.basis === "modelled" && savingsRow.runs > 0
        ? {
            amount: (savingsRow.measuredUsd + savingsRow.estimatedLlmUsd) / savingsRow.runs,
            basis: "target-30d",
          }
        : null;
    return {
      runCount: input.scriptRunsTotal,
      successRate: computeSuccessRate(
        runs.map((r) => r.status),
        SCRIPT_TERMINAL_STATUSES,
      ),
      avgDurationMs: averageDurationMs(runs),
      avgCostUsd,
    };
  }

  const tasks = input.tasks ?? [];
  let avgCostUsd: ScheduleAvgCost | null = null;
  if (savingsRow && savingsRow.basis === "measured" && savingsRow.runs > 0) {
    avgCostUsd = {
      amount: savingsRow.actualUsd / savingsRow.runs,
      basis: "tasks-30d",
    };
  } else {
    let costSum = 0;
    let costCount = 0;
    for (const task of tasks) {
      if (typeof task.totalCostUsd === "number" && Number.isFinite(task.totalCostUsd)) {
        costSum += task.totalCostUsd;
        costCount += 1;
      }
    }
    if (costCount > 0) {
      avgCostUsd = { amount: costSum / costCount, basis: "tasks" };
    }
  }

  return {
    runCount: input.tasksTotal ?? (input.tasks !== undefined ? tasks.length : undefined),
    successRate: computeSuccessRate(
      tasks.map((t) => t.status),
      TASK_TERMINAL_STATUSES,
    ),
    avgDurationMs: averageDurationMs(
      tasks.map((t) => ({ startedAt: t.createdAt, finishedAt: t.finishedAt })),
    ),
    avgCostUsd,
  };
}
