import { describe, expect, test } from "bun:test";
import type {
  AgentTask,
  SavingsMeasuredRow,
  SavingsTargetRow,
  ScriptRunListItem,
  WorkflowRunSummary,
} from "../../../api/types";
import {
  computeScheduleStats,
  formatAvgDurationSublabel,
  formatAvgRunDuration,
  formatSuccessRateSublabel,
} from "./schedule-stats";

function makeWorkflowRun(
  status: WorkflowRunSummary["status"],
  startedAt: string,
  finishedAt?: string,
): WorkflowRunSummary {
  return {
    id: crypto.randomUUID(),
    workflowId: "wf-1",
    status,
    startedAt,
    lastUpdatedAt: finishedAt ?? startedAt,
    finishedAt,
  };
}

function makeScriptRun(
  status: ScriptRunListItem["status"],
  startedAt: string,
  finishedAt?: string,
): ScriptRunListItem {
  return {
    id: crypto.randomUUID(),
    agentId: "agent-1",
    kind: "inline",
    status,
    startedAt,
    finishedAt,
  };
}

function makeTask(
  status: AgentTask["status"],
  createdAt: string,
  finishedAt?: string,
  totalCostUsd?: number,
): AgentTask {
  return {
    id: crypto.randomUUID(),
    key: "shared/task:1/",
    agentId: "agent-1",
    task: "Run triage",
    status,
    source: "schedule",
    tags: [],
    priority: 50,
    dependsOn: [],
    createdAt,
    lastUpdatedAt: finishedAt ?? createdAt,
    finishedAt,
    totalCostUsd,
  };
}

describe("computeScheduleStats", () => {
  test("computes workflow stats excluding live/skipped runs from success rate and using modelled target cost", () => {
    const runs = [
      makeWorkflowRun("completed", "2026-12-08T10:00:00.000Z", "2026-12-08T10:00:20.000Z"),
      makeWorkflowRun("completed", "2026-12-08T11:00:00.000Z", "2026-12-08T11:00:40.000Z"),
      makeWorkflowRun("failed", "2026-12-08T12:00:00.000Z", "2026-12-08T12:00:30.000Z"),
      makeWorkflowRun("skipped", "2026-12-08T13:00:00.000Z", "2026-12-08T13:00:00.000Z"),
      makeWorkflowRun("running", "2026-12-08T14:00:00.000Z"),
    ];
    const savingsRow: SavingsTargetRow = {
      kind: "workflow",
      workflowId: "wf-1",
      name: "Nightly",
      basis: "modelled",
      enabledOnlyRule: false,
      runs: 10,
      substitutedRuns: 10,
      effectRuns: 10,
      enabledOnlyRuns: 0,
      capApplied: false,
      opsPerRun: 2,
      measuredUsd: 1.5,
      estimatedLlmUsd: 0.5,
      actualUsd: 2.0,
      agentOnlyUsd: { p10: 5, p50: 10, p90: 15 },
      savingUsd: { p10: 3, p50: 8, p90: 13 },
      actualHours: 0.1,
      agentOnlyHours: { p10: 1, p50: 2, p90: 3 },
      hoursSaved: { p10: 0.9, p50: 1.9, p90: 2.9 },
      agentOnlyUsdPerRun: 1.0,
      scheduleId: "sched-1",
      scheduleName: "Nightly",
      scheduleEnabled: true,
      scope: "target-job",
    };

    const stats = computeScheduleStats({
      targetType: "workflow",
      workflowRuns: runs,
      workflowRunsTotal: 12,
      savingsRow,
    });

    expect(stats.runCount).toBe(12);
    expect(stats.sampledCount).toBe(5);
    expect(stats.sampleCapped).toBe(true);
    expect(stats.successRate).toEqual({ percent: 67, completed: 2, terminal: 3 });
    expect(stats.avgDurationMs).toBe(22_500);
    expect(stats.avgCostUsd).toEqual({ amount: 0.2, basis: "target-30d" });
    expect(formatSuccessRateSublabel(stats)).toBe("2/3 (latest 5)");
    expect(formatAvgDurationSublabel(stats)).toBe("Latest 5 runs");
  });

  test("computes script stats treating aborted_limit as terminal failure", () => {
    const runs = [
      makeScriptRun("completed", "2026-12-08T10:00:00.000Z", "2026-12-08T10:00:00.400Z"),
      makeScriptRun("aborted_limit", "2026-12-08T11:00:00.000Z", "2026-12-08T11:00:00.600Z"),
    ];
    const stats = computeScheduleStats({
      targetType: "script",
      scriptRuns: runs,
      scriptRunsTotal: 2,
    });
    expect(stats.runCount).toBe(2);
    expect(stats.successRate).toEqual({ percent: 50, completed: 1, terminal: 2 });
    expect(stats.avgDurationMs).toBe(500);
    expect(stats.avgCostUsd).toBeNull();
  });

  test("computes agent-task stats from measured savings or falls back to recent task costs", () => {
    const tasks = [
      makeTask("completed", "2026-12-08T10:00:00.000Z", "2026-12-08T10:01:30.000Z", 0.4),
      makeTask("failed", "2026-12-08T11:00:00.000Z", "2026-12-08T11:00:30.000Z", 0.2),
    ];

    const fallbackStats = computeScheduleStats({
      targetType: "agent-task",
      tasks,
      tasksTotal: 2,
    });
    expect(fallbackStats.runCount).toBe(2);
    expect(fallbackStats.successRate).toEqual({ percent: 50, completed: 1, terminal: 2 });
    expect(fallbackStats.avgDurationMs).toBe(60_000);
    expect(fallbackStats.avgCostUsd?.basis).toBe("tasks");
    expect(fallbackStats.avgCostUsd?.amount).toBeCloseTo(0.3, 6);

    const measuredRow: SavingsMeasuredRow = {
      kind: "agent-task-schedule",
      name: "Weekly",
      basis: "measured",
      runs: 4,
      actualUsd: 2.0,
      actualHours: 0.2,
      savingUsd: null,
      scheduleId: "sched-task",
      scheduleName: "Weekly",
      scheduleEnabled: true,
    };
    const measuredStats = computeScheduleStats({
      targetType: "agent-task",
      tasks,
      tasksTotal: 4,
      savingsRow: measuredRow,
    });
    expect(measuredStats.avgCostUsd).toEqual({ amount: 0.5, basis: "tasks-30d" });
  });

  test("includes implicit bound workflow runs in KPIs for agent-task schedules", () => {
    const boundRuns = [
      {
        ...makeWorkflowRun("completed", "2026-12-08T10:00:00.000Z", "2026-12-08T10:00:10.000Z"),
        workflowId: "wf-alpha",
      },
      {
        ...makeWorkflowRun("completed", "2026-12-08T11:00:00.000Z", "2026-12-08T11:00:20.000Z"),
        workflowId: "wf-beta",
      },
      {
        ...makeWorkflowRun("failed", "2026-12-08T12:00:00.000Z", "2026-12-08T12:00:30.000Z"),
        workflowId: "wf-beta",
      },
    ];

    const implicitStats = computeScheduleStats({
      targetType: "agent-task",
      boundWorkflowRuns: boundRuns,
      boundWorkflowRunsTotal: 3,
      boundWorkflowCount: 2,
      tasks: [],
      tasksTotal: 0,
    });

    expect(implicitStats.runCount).toBe(3);
    expect(implicitStats.sampledCount).toBe(3);
    expect(implicitStats.sampleCapped).toBe(false);
    expect(implicitStats.successRate).toEqual({ percent: 67, completed: 2, terminal: 3 });
    expect(implicitStats.avgDurationMs).toBe(20_000);
    expect(formatSuccessRateSublabel(implicitStats)).toBe("2/3 (last 3)");
    expect(formatAvgDurationSublabel(implicitStats)).toBe("Last 3 runs");

    // Hybrid schedule with historical tasks alongside bound workflow runs keeps both in totals and rates.
    const historicalTask = makeTask(
      "completed",
      "2026-12-07T09:00:00.000Z",
      "2026-12-07T09:00:40.000Z",
      0.5,
    );
    const hybridStats = computeScheduleStats({
      targetType: "agent-task",
      boundWorkflowRuns: boundRuns,
      boundWorkflowRunsTotal: 3,
      boundWorkflowCount: 2,
      tasks: [historicalTask],
      tasksTotal: 1,
    });
    expect(hybridStats.runCount).toBe(4);
    expect(hybridStats.successRate).toEqual({ percent: 75, completed: 3, terminal: 4 });
    expect(hybridStats.avgDurationMs).toBe(25_000);
  });
});

describe("formatAvgRunDuration", () => {
  test("formats sub-second, short seconds, whole seconds, and minutes cleanly", () => {
    expect(formatAvgRunDuration(240)).toBe("240ms");
    expect(formatAvgRunDuration(2_450)).toBe("2.5s");
    expect(formatAvgRunDuration(27_000)).toBe("27s");
    expect(formatAvgRunDuration(95_000)).toBe("1m 35s");
  });
});
