import { afterEach, describe, expect, mock, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import type {
  AgentTask,
  ScheduledTask,
  ScriptRunListItem,
  WorkflowRunSummary,
  WorkflowRunsPage,
  WorkflowSummary,
} from "../../../api/types";

interface MockState {
  schedule: ScheduledTask | undefined;
  workflows: WorkflowSummary[];
  boundWorkflows: WorkflowSummary[];
  wfRuns: WorkflowRunsPage | undefined;
  multiWfRuns: { runs: WorkflowRunSummary[]; total: number; capped: boolean } | undefined;
  scriptRuns: { runs: ScriptRunListItem[]; total: number } | undefined;
  tasks: { tasks: AgentTask[]; total: number } | undefined;
}

const state: MockState = {
  schedule: undefined,
  workflows: [],
  boundWorkflows: [],
  wfRuns: undefined,
  multiWfRuns: undefined,
  scriptRuns: undefined,
  tasks: undefined,
};

const noopMutation = () => ({ mutate: () => {}, mutateAsync: async () => {}, isPending: false });
const passthrough = ({ children }: { children?: ReactNode }) => <div>{children}</div>;

// Root-level `bun test` cannot resolve apps/ui's `@/` path alias, so wire each imported module explicitly.
mock.module("@/lib/utils", () => require("../../../lib/utils"));
mock.module("@/lib/relative-time", () => require("../../../lib/relative-time"));
mock.module("@/lib/automation-setup", () => require("../../../lib/automation-setup"));
mock.module("@/lib/cost-format", () => require("../../../lib/cost-format"));
mock.module("@/lib/model-pick", () => require("../../../lib/model-pick"));
mock.module("@/lib/model-tiers", () => require("../../../lib/model-tiers"));
mock.module("@/lib/schedule-format", () => require("../../../lib/schedule-format"));
mock.module("@/lib/task-title", () => require("../../../lib/task-title"));
mock.module("@/lib/agent-runtime-models", () => ({
  findModelOption: () => undefined,
  modelGroupsForSchedule: () => [],
}));
mock.module("@/pages/usage/usage-format", () => require("../../usage/usage-format"));
mock.module("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

mock.module("@/api/hooks/use-agents", () => ({
  useAgents: () => ({ data: [] }),
}));
mock.module("@/api/hooks/use-favorites", () => ({
  useFavoriteToggle: noopMutation,
}));
mock.module("@/api/hooks/use-feature-gate", () => ({
  useFeatureGate: () => ({ supported: true }),
}));
mock.module("../../../components/shared/managed-by-badge", () => ({
  ManagedByBadge: ({ managedBy }: { managedBy?: { extensionName: string } | null }) =>
    managedBy ? <span data-testid="managed-by-badge">{managedBy.extensionName}</span> : null,
}));
mock.module("../../../components/shared/managed-notice", () => ({
  ManagedNotice: ({ managedBy }: { managedBy?: { extensionName: string } | null }) =>
    managedBy ? <div data-testid="managed-notice">Managed by {managedBy.extensionName}</div> : null,
  useForkAccess: () => ({ mayCopy: false, bareKey: false, canFork: false }),
}));
mock.module("../../../components/shared/fork-asset-dialog", () => ({
  ForkAssetDialog: () => null,
}));
mock.module("@/api/hooks/use-models-catalog", () => ({
  useModelsCatalog: () => ({ data: undefined }),
}));
mock.module("@/api/hooks/use-savings", () => ({
  useScheduleSavings: () => ({ data: undefined }),
}));
mock.module("@/api/hooks/use-schedules", () => ({
  useScheduledTask: () => ({ data: state.schedule, isLoading: false }),
  useUpdateSchedule: noopMutation,
  useDeleteSchedule: noopMutation,
  useRunScheduleNow: noopMutation,
}));
mock.module("@/api/hooks/use-script-runs", () => ({
  useScriptRuns: () => ({ data: state.scriptRuns, isLoading: false }),
}));
mock.module("@/api/hooks/use-scripts", () => ({
  useScripts: () => ({ data: [] }),
}));
mock.module("@/api/hooks/use-tasks", () => ({
  useTasks: () => ({ data: state.tasks, isLoading: false }),
}));
mock.module("@/api/hooks/use-workflows", () => ({
  useWorkflows: () => ({ data: state.workflows }),
  useScheduleBoundWorkflows: () => ({ data: state.boundWorkflows }),
  useWorkflowRuns: () => ({ data: state.wfRuns, isLoading: false }),
  useMultiWorkflowRuns: () => ({ data: state.multiWfRuns, isLoading: false }),
}));

mock.module("@/components/automations/automation-params-fields", () => ({
  AutomationParamsFields: () => null,
}));
mock.module("@/components/savings/schedule-savings", () => ({
  ScheduleSavingsHeaderAmount: () => null,
}));
mock.module("@/components/schedules/model-pick-select", () => ({
  ModelPickSelect: () => null,
}));
mock.module("@/components/schedules/schedule-badges", () => ({
  ScheduleTargetBadge: ({ targetType }: { targetType?: string }) => (
    <span>{targetType ?? "agent-task"}</span>
  ),
  ScheduleTypeBadge: ({ scheduleType }: { scheduleType?: string }) => (
    <span>{scheduleType ?? "recurring"}</span>
  ),
}));
mock.module("@/components/schedules/schedule-target-fields", () => ({
  EMPTY_SCHEDULE_TARGET: {
    targetType: "agent-task",
    taskTemplate: "",
    workflowId: "",
    scriptName: "",
    scriptArgsText: "",
  },
  isScheduleTargetInvalid: () => false,
  ScheduleTargetFields: () => null,
}));
mock.module("@/components/shared/favorite-button", () => ({ FavoriteButton: () => null }));
mock.module("@/components/shared/list-pager", () => ({
  ListPager: () => null,
  resolveListPage: (page: number) => ({ page, stale: false }),
}));
mock.module("@/components/shared/markdown-view", () => ({
  MarkdownView: ({ text }: { text: string }) => <div>{text}</div>,
}));
mock.module("@/components/shared/mobile-list", () => ({
  MobileList: passthrough,
  MobileListRow: () => null,
}));
mock.module("@/components/shared/model-combobox", () => ({ ModelCombobox: () => null }));
mock.module("@/components/shared/model-logo", () => ({
  ModelLabel: ({ model }: { model: string }) => <span>{model}</span>,
}));
mock.module("@/components/shared/script-run-kind-badge", () => ({
  ScriptRunKindBadge: () => null,
  scriptRunOriginLabel: () => "",
}));
mock.module("@/components/shared/status-badge", () => ({
  StatusBadge: ({ status }: { status: string }) => <span>{status}</span>,
}));
mock.module("@/components/shared/tasks-table", () => ({
  ignoreRowClickFromInteractives: () => () => {},
  TasksColumnsMenu: () => null,
  useTasksColumns: () => [],
  TasksTable: ({
    rowData = [],
    emptyMessage,
  }: {
    rowData?: AgentTask[];
    emptyMessage?: string;
  }) => (
    <div data-testid="tasks-table">
      {rowData.length === 0 ? emptyMessage : rowData.map((t) => <div key={t.id}>{t.task}</div>)}
    </div>
  ),
}));
mock.module("@/components/shared/data-grid", () => ({
  DataGrid: ({
    rowData,
    columnDefs,
    emptyMessage,
  }: {
    rowData?: Record<string, unknown>[];
    columnDefs?: Array<{
      field?: string;
      headerName?: string;
      cellRenderer?: (params: { value?: unknown; data?: Record<string, unknown> }) => ReactNode;
    }>;
    emptyMessage?: string;
  }) => {
    const rows = rowData ?? [];
    if (rows.length === 0) return <div data-testid="data-grid-empty">{emptyMessage}</div>;
    return (
      <table data-testid="data-grid">
        <tbody>
          {rows.map((row, rIdx) => (
            <tr key={String(row.id ?? rIdx)}>
              {(columnDefs ?? []).map((col, cIdx) => {
                const value = col.field ? row[col.field] : undefined;
                return (
                  <td key={col.headerName ?? col.field ?? cIdx}>
                    {col.cellRenderer
                      ? col.cellRenderer({ value, data: row })
                      : String(value ?? "")}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    );
  },
}));

mock.module("@/components/ui/alert-dialog", () => ({
  AlertDialog: () => null,
  AlertDialogAction: () => null,
  AlertDialogCancel: () => null,
  AlertDialogContent: () => null,
  AlertDialogDescription: () => null,
  AlertDialogFooter: () => null,
  AlertDialogHeader: () => null,
  AlertDialogTitle: () => null,
}));
mock.module("@/components/ui/alert-callout", () => ({
  AlertCallout: ({ title, children }: { title?: ReactNode; children?: ReactNode }) => (
    <div role="note">
      {title}
      {children}
    </div>
  ),
}));
mock.module("@/components/ui/textarea", () => ({ Textarea: () => null }));
mock.module("@/components/ui/badge", () => ({
  Badge: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
mock.module("@/components/ui/button", () => ({
  Button: ({ children }: { children?: ReactNode }) => <button type="button">{children}</button>,
}));
mock.module("@/components/ui/card", () => ({
  Card: passthrough,
  CardContent: passthrough,
  CardHeader: passthrough,
  CardTitle: passthrough,
}));
mock.module("@/components/ui/dialog", () => ({
  Dialog: () => null,
  DialogContent: () => null,
  DialogDescription: () => null,
  DialogFooter: () => null,
  DialogHeader: () => null,
  DialogTitle: () => null,
}));
mock.module("@/components/ui/info-row", () => ({
  InfoRow: ({ label, children }: { label: string; children?: ReactNode }) => (
    <div>
      <span>{label}</span>
      <div>{children}</div>
    </div>
  ),
}));
mock.module("@/components/ui/input", () => ({ Input: () => null }));
mock.module("@/components/ui/label", () => ({ Label: passthrough }));
mock.module("@/components/ui/select", () => ({
  Select: passthrough,
  SelectContent: passthrough,
  SelectItem: passthrough,
  SelectTrigger: passthrough,
  SelectValue: () => null,
}));
mock.module("@/components/ui/skeleton", () => ({ Skeleton: () => null }));
mock.module("@/components/ui/switch", () => ({ Switch: () => null }));
mock.module("@/components/ui/tooltip", () => ({
  Tooltip: passthrough,
  TooltipContent: () => null,
  TooltipTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
mock.module("@/components/ui/tabs", () => ({
  Tabs: ({ value, children }: { value: string; children?: ReactNode }) => (
    <div data-active-tab={value}>{children}</div>
  ),
  TabsList: passthrough,
  TabsTrigger: ({ value, children }: { value: string; children?: ReactNode }) => (
    <button type="button" data-tab-trigger={value}>
      {children}
    </button>
  ),
  TabsContent: ({ value, children }: { value: string; children?: ReactNode }) => (
    <section data-tab-content={value}>{children}</section>
  ),
}));
mock.module("../../skills/components/phone-detail", () => ({
  ClampedDescription: ({ text }: { text: string }) => <p>{text}</p>,
}));
mock.module("../../templates/components/phone-detail-header", () => ({
  PhoneDetailHeader: () => null,
}));

const { default: ScheduleDetailPage } = await import("./page");

function makeSchedule(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: "sched-implicit",
    key: "shared/schedules/implicit/",
    name: "Daily Ops Pulse",
    taskTemplate: "Fallback task",
    targetType: "agent-task",
    scheduleType: "recurring",
    cronExpression: "0 9 * * *",
    timezone: "UTC",
    tags: [],
    priority: 50,
    enabled: true,
    createdAt: "2026-12-01T00:00:00.000Z",
    lastUpdatedAt: "2026-12-08T00:00:00.000Z",
    nextRunAt: "2026-12-10T09:00:00.000Z",
    lastRunAt: "2026-12-09T09:00:00.000Z",
    ...overrides,
  };
}

function makeWorkflowSummary(id: string, name: string): WorkflowSummary {
  return {
    id,
    key: `shared/workflows/${id}/`,
    name,
    enabled: true,
    nodeCount: 3,
    createdAt: "2026-12-01T00:00:00.000Z",
    lastUpdatedAt: "2026-12-08T00:00:00.000Z",
  };
}

function renderSchedulePage(url: string): string {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/schedules/:id" element={<ScheduleDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  state.schedule = undefined;
  state.workflows = [];
  state.boundWorkflows = [];
  state.wfRuns = undefined;
  state.multiWfRuns = undefined;
  state.scriptRuns = undefined;
  state.tasks = undefined;
});

describe("ScheduleDetailPage", () => {
  test("a managed schedule hides Delete", () => {
    state.schedule = makeSchedule({
      id: "sched-managed",
      managedBy: {
        extensionId: "ext-1",
        extensionName: "task-digest",
        operatorFields: ["enabled", "cronExpression", "intervalMs"],
      },
    });
    state.tasks = { tasks: [], total: 0 };

    const html = renderSchedulePage("/schedules/sched-managed");
    expect(html).not.toContain(" Delete</button>");
  });

  test("an independent copy keeps Delete and shows a broken dependency", () => {
    state.schedule = makeSchedule({
      id: "sched-copy",
      managedBy: null,
      enabled: false,
      dependencyError: 'Script "task-digest-run" is missing.',
    });
    state.tasks = { tasks: [], total: 0 };

    const html = renderSchedulePage("/schedules/sched-copy");
    expect(html).toContain(" Delete</button>");
    expect(html).toContain("Paused: a dependency needs repair");
    expect(html).toContain("task-digest-run");
  });

  test("includes all implicitly bound workflows in KPIs, links, and Runs table when targetType is agent-task", () => {
    state.schedule = makeSchedule();
    state.boundWorkflows = [
      makeWorkflowSummary("wf-alpha", "Alpha Triage"),
      makeWorkflowSummary("wf-beta", "Beta Digest"),
    ];
    state.tasks = { tasks: [], total: 0 };
    state.multiWfRuns = {
      total: 3,
      capped: false,
      runs: [
        {
          id: "run-alpha-1111",
          workflowId: "wf-alpha",
          scheduleId: "sched-implicit",
          status: "completed",
          startedAt: "2026-12-09T09:00:00.000Z",
          lastUpdatedAt: "2026-12-09T09:00:10.000Z",
          finishedAt: "2026-12-09T09:00:10.000Z",
        },
        {
          id: "run-beta-2222",
          workflowId: "wf-beta",
          scheduleId: "sched-implicit",
          status: "completed",
          startedAt: "2026-12-09T08:00:00.000Z",
          lastUpdatedAt: "2026-12-09T08:00:20.000Z",
          finishedAt: "2026-12-09T08:00:20.000Z",
        },
        {
          id: "run-beta-3333",
          workflowId: "wf-beta",
          scheduleId: "sched-implicit",
          status: "failed",
          startedAt: "2026-12-09T07:00:00.000Z",
          lastUpdatedAt: "2026-12-09T07:00:30.000Z",
          finishedAt: "2026-12-09T07:00:30.000Z",
          error: "timeout",
        },
      ],
    };

    const html = renderSchedulePage("/schedules/sched-implicit?tab=runs");

    // KPIs reflect the 3 bound workflow runs instead of 0 tasks, with sample window labels.
    expect(html).toContain("67%");
    expect(html).toContain("2/3 (last 3)");
    expect(html).toContain("20s");
    expect(html).toContain("Last 3 runs");
    expect(html).toContain("Workflow runs (2 workflows)");

    // Bound workflow links are prominent on the Schedule tab.
    expect(html).toContain('href="/workflows/wf-alpha"');
    expect(html).toContain("Alpha Triage");
    expect(html).toContain('href="/workflows/wf-beta"');
    expect(html).toContain("Beta Digest");

    // Runs tab renders runs from BOTH bound workflows with links to /workflow-runs/:id.
    expect(html).toContain('href="/workflow-runs/run-alpha-1111"');
    expect(html).toContain('href="/workflow-runs/run-beta-2222"');
    expect(html).toContain('href="/workflow-runs/run-beta-3333"');
    expect(html).not.toContain("No tasks created by this schedule yet");
  });

  test("labels Success Rate and Avg Run Duration with latest sample window when total exceeds fetched window", () => {
    state.schedule = makeSchedule({
      id: "sched-wf",
      targetType: "workflow",
      workflowId: "wf-1",
    });
    state.workflows = [makeWorkflowSummary("wf-1", "Nightly Sync")];
    state.wfRuns = {
      runs: [
        {
          id: "run-1",
          workflowId: "wf-1",
          scheduleId: "sched-wf",
          status: "completed",
          startedAt: "2026-12-09T09:00:00.000Z",
          lastUpdatedAt: "2026-12-09T09:00:12.000Z",
          finishedAt: "2026-12-09T09:00:12.000Z",
        },
        {
          id: "run-2",
          workflowId: "wf-1",
          scheduleId: "sched-wf",
          status: "failed",
          startedAt: "2026-12-09T08:00:00.000Z",
          lastUpdatedAt: "2026-12-09T08:00:18.000Z",
          finishedAt: "2026-12-09T08:00:18.000Z",
        },
      ],
      page: { limit: 50, offset: 0, total: 120, hasMore: true, nextOffset: 50 },
    };

    const html = renderSchedulePage("/schedules/sched-wf");
    expect(html).toContain("120");
    expect(html).toContain("1/2 (latest 2)");
    expect(html).toContain("Latest 2 runs");
  });

  test("falls back to task runs when an agent-task schedule has no implicitly bound workflows", () => {
    state.schedule = makeSchedule({ id: "sched-plain-task" });
    state.boundWorkflows = [];
    state.tasks = { tasks: [], total: 0 };

    const html = renderSchedulePage("/schedules/sched-plain-task?tab=runs");
    expect(html).toContain("No tasks created by this schedule yet");
  });

  test("shows single implicitly bound workflow runs alongside historical agent tasks", () => {
    state.schedule = makeSchedule({ id: "sched-hybrid" });
    state.boundWorkflows = [makeWorkflowSummary("wf-only", "Solo Subscriber")];
    state.wfRuns = {
      runs: [
        {
          id: "run-solo-9999",
          workflowId: "wf-only",
          scheduleId: "sched-hybrid",
          status: "completed",
          startedAt: "2026-12-09T09:00:00.000Z",
          lastUpdatedAt: "2026-12-09T09:00:15.000Z",
          finishedAt: "2026-12-09T09:00:15.000Z",
        },
      ],
      page: { limit: 50, offset: 0, total: 1, hasMore: false },
    };
    state.multiWfRuns = {
      runs: state.wfRuns.runs,
      total: 1,
      capped: false,
    };
    state.tasks = {
      total: 1,
      tasks: [
        {
          id: "task-old-1",
          key: "shared/task:old/",
          agentId: "agent-1",
          task: "Legacy task before workflow binding",
          status: "completed",
          source: "schedule",
          tags: [],
          priority: 50,
          dependsOn: [],
          createdAt: "2026-12-01T09:00:00.000Z",
          lastUpdatedAt: "2026-12-01T09:00:30.000Z",
          finishedAt: "2026-12-01T09:00:30.000Z",
        },
      ],
    };

    const html = renderSchedulePage("/schedules/sched-hybrid?tab=runs");
    expect(html).toContain('href="/workflow-runs/run-solo-9999"');
    expect(html).toContain("Historical Agent Tasks");
    expect(html).toContain("Legacy task before workflow binding");
    expect(html).toContain("Workflow runs &amp; tasks");
  });
});
