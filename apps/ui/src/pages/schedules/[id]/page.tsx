import type { ColDef, RowClickedEvent } from "ag-grid-community";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  Bot,
  Clock,
  FileCode2,
  GitFork,
  History,
  Pencil,
  Play,
  Timer,
  Trash2,
  Workflow,
} from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { useAgents } from "@/api/hooks/use-agents";
import { useFavoriteToggle } from "@/api/hooks/use-favorites";
import { useFeatureGate } from "@/api/hooks/use-feature-gate";
import { useModelsCatalog } from "@/api/hooks/use-models-catalog";
import { useScheduleSavings } from "@/api/hooks/use-savings";
import {
  useDeleteSchedule,
  useRunScheduleNow,
  useScheduledTask,
  useUpdateSchedule,
} from "@/api/hooks/use-schedules";
import { useScriptRuns } from "@/api/hooks/use-script-runs";
import { useScripts } from "@/api/hooks/use-scripts";
import { useTasks } from "@/api/hooks/use-tasks";
import {
  useMultiWorkflowRuns,
  useScheduleBoundWorkflows,
  useWorkflowRuns,
  useWorkflows,
} from "@/api/hooks/use-workflows";
import type {
  AgentTask,
  ScheduledTask,
  ScriptRunKind,
  ScriptRunListItem,
  ScriptRunStatus,
  WorkflowRunStatus,
  WorkflowRunSummary,
  WorkflowSummary,
} from "@/api/types";
import { AutomationParamsFields } from "@/components/automations/automation-params-fields";
import { ScheduleSavingsHeaderAmount } from "@/components/savings/schedule-savings";
import { type ModelPick, ModelPickSelect } from "@/components/schedules/model-pick-select";
import { ScheduleTargetBadge, ScheduleTypeBadge } from "@/components/schedules/schedule-badges";
import {
  EMPTY_SCHEDULE_TARGET,
  isScheduleTargetInvalid,
  ScheduleTargetFields,
  type ScheduleTargetFormValue,
} from "@/components/schedules/schedule-target-fields";
import { DataGrid } from "@/components/shared/data-grid";
import { FavoriteButton } from "@/components/shared/favorite-button";
import { ListPager, resolveListPage } from "@/components/shared/list-pager";
import { MarkdownView } from "@/components/shared/markdown-view";
import { MobileList, MobileListRow } from "@/components/shared/mobile-list";
import { ModelCombobox } from "@/components/shared/model-combobox";
import { ModelLabel } from "@/components/shared/model-logo";
import {
  ScriptRunKindBadge,
  scriptRunOriginLabel,
} from "@/components/shared/script-run-kind-badge";
import { StatusBadge } from "@/components/shared/status-badge";
import {
  ignoreRowClickFromInteractives,
  TasksColumnsMenu,
  TasksTable,
  useTasksColumns,
} from "@/components/shared/tasks-table";
import { AlertCallout } from "@/components/ui/alert-callout";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { InfoRow } from "@/components/ui/info-row";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useIsMobile } from "@/hooks/use-mobile";
import { findModelOption, modelGroupsForSchedule } from "@/lib/agent-runtime-models";
import { automationErrorText, isAutomationSetupError } from "@/lib/automation-setup";
import { formatCost } from "@/lib/cost-format";
import { modelPickPatch, NO_MODEL_PICK } from "@/lib/model-pick";
import { MODEL_TIER_OPTIONS, modelTierLabel } from "@/lib/model-tiers";
import { cronTimezone, describeCron, formatInterval } from "@/lib/schedule-format";
import { taskListTitle } from "@/lib/task-title";
import { cn, formatElapsed, formatRelativeTime, formatSmartTime, formatUTCTime } from "@/lib/utils";
import { formatCount } from "@/pages/usage/usage-format";
import { ForkAssetDialog } from "../../../components/shared/fork-asset-dialog";
import { ManagedByBadge } from "../../../components/shared/managed-by-badge";
import { ManagedNotice, useForkAccess } from "../../../components/shared/managed-notice";
import {
  BUILTIN_EXTENSIONS_MIN_VERSION,
  canEditField,
  MANAGED_ASSETS_MIN_VERSION,
} from "../../../lib/managed-assets";
import { ClampedDescription } from "../../skills/components/phone-detail";
import { PhoneDetailHeader } from "../../templates/components/phone-detail-header";
import {
  computeScheduleStats,
  formatAvgDurationSublabel,
  formatAvgRunDuration,
  formatSuccessRateSublabel,
} from "./schedule-stats";

const RUNS_PAGE_SIZE_OPTIONS = [20, 50, 100] as const;
const DEFAULT_RUNS_PAGE_SIZE = 50;

function readIntParam(params: URLSearchParams, key: string, fallback: number): number {
  const raw = params.get(key);
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function ScheduleWorkflowRuns({
  scheduleId,
  workflowId,
}: {
  scheduleId: string;
  workflowId: string | undefined;
}) {
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  const [searchParams, setSearchParams] = useSearchParams();
  const rawPageSize = readIntParam(searchParams, "runsPageSize", DEFAULT_RUNS_PAGE_SIZE);
  const pageSize = RUNS_PAGE_SIZE_OPTIONS.includes(
    rawPageSize as (typeof RUNS_PAGE_SIZE_OPTIONS)[number],
  )
    ? rawPageSize
    : DEFAULT_RUNS_PAGE_SIZE;
  const requestedPage = readIntParam(searchParams, "runsPage", 0);

  const { data: runsData, isLoading } = useWorkflowRuns(
    workflowId ?? "",
    { limit: pageSize, offset: requestedPage * pageSize, scheduleId },
    { enabled: !!workflowId },
  );

  const { page: resolvedPage, stale: pageStale } = resolveListPage(
    requestedPage,
    pageSize,
    runsData?.page.total,
  );

  useEffect(() => {
    if (!pageStale) return;
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (resolvedPage === 0) next.delete("runsPage");
        else next.set("runsPage", String(resolvedPage));
        return next;
      },
      { replace: true },
    );
  }, [pageStale, resolvedPage, setSearchParams]);

  const columns = useMemo<ColDef<WorkflowRunSummary>[]>(
    () => [
      {
        field: "id",
        headerName: "Run ID",
        width: 140,
        cellRenderer: (params: { value?: string }) =>
          params.value ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <Link
                  to={`/workflow-runs/${params.value}`}
                  onClick={(e) => e.stopPropagation()}
                  className="font-mono text-xs text-primary hover:underline"
                >
                  {params.value.slice(0, 8)}
                </Link>
              </TooltipTrigger>
              <TooltipContent className="font-mono text-xs">{params.value}</TooltipContent>
            </Tooltip>
          ) : null,
      },
      {
        field: "status",
        headerName: "Status",
        width: 140,
        cellRenderer: (params: { value?: WorkflowRunStatus; data?: WorkflowRunSummary }) =>
          isAutomationSetupError(params.data?.error) ? (
            <Badge
              variant="outline"
              size="tag"
              className="border-status-pending/30 text-status-pending-strong"
            >
              Needs setup
            </Badge>
          ) : params.value ? (
            <StatusBadge status={params.value} />
          ) : null,
      },
      {
        field: "startedAt",
        headerName: "Started",
        width: 170,
        cellRenderer: (params: { value?: string }) =>
          params.value ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="text-sm">{formatSmartTime(params.value)}</span>
              </TooltipTrigger>
              <TooltipContent className="font-mono text-xs">
                {formatUTCTime(params.value)}
              </TooltipContent>
            </Tooltip>
          ) : null,
      },
      {
        headerName: "Duration",
        width: 120,
        cellRenderer: (params: { data?: WorkflowRunSummary }) => (
          <span className="font-mono text-xs tabular-nums text-muted-foreground">
            {params.data?.finishedAt
              ? formatElapsed(params.data.startedAt, params.data.finishedAt)
              : "-"}
          </span>
        ),
      },
      {
        field: "error",
        headerName: "Error",
        flex: 1,
        minWidth: 200,
        cellRenderer: (params: { value?: string }) =>
          params.value ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="block truncate text-xs text-status-error-strong">
                  {params.value}
                </span>
              </TooltipTrigger>
              <TooltipContent className="max-w-md">{params.value}</TooltipContent>
            </Tooltip>
          ) : null,
      },
    ],
    [],
  );

  const onRowClicked = useCallback(
    (event: RowClickedEvent<WorkflowRunSummary>) => {
      const target = event.event?.target as HTMLElement | null;
      if (target?.closest("a, button")) return;
      if (event.data) void navigate(`/workflow-runs/${event.data.id}`);
    },
    [navigate],
  );

  if (!workflowId) {
    return (
      <p className="py-8 text-center text-sm text-muted-foreground">
        No workflow linked to this schedule.
      </p>
    );
  }

  const runs = runsData?.runs ?? [];
  const total = runsData?.page.total ?? 0;

  return (
    <div className="flex flex-col gap-3">
      {isMobile ? (
        <MobileList
          label="Workflow runs triggered by this schedule"
          loading={isLoading || pageStale}
          emptyMessage="No workflow runs triggered by this schedule yet"
        >
          {runs.map((run) => (
            <MobileListRow
              key={run.id}
              to={`/workflow-runs/${run.id}`}
              live={run.status === "running" || run.status === "waiting"}
              title={formatSmartTime(run.startedAt)}
              titleLines={1}
              status={
                isAutomationSetupError(run.error) ? (
                  <Badge
                    variant="outline"
                    size="tag"
                    className="border-status-pending/30 text-status-pending-strong"
                  >
                    Needs setup
                  </Badge>
                ) : (
                  <StatusBadge status={run.status} />
                )
              }
              meta={[
                <span key="id" className="font-mono">
                  {run.id.slice(0, 8)}
                </span>,
                run.finishedAt ? formatElapsed(run.startedAt, run.finishedAt) : null,
                run.error ? (
                  <span key="error" className="text-status-error-strong">
                    {run.error}
                  </span>
                ) : null,
              ]}
            />
          ))}
        </MobileList>
      ) : (
        <DataGrid
          rowData={runs}
          columnDefs={columns}
          onRowClicked={onRowClicked}
          loading={isLoading || pageStale}
          emptyMessage="No workflow runs triggered by this schedule yet"
          getRowId={(p) => p.data.id}
          domLayout="autoHeight"
          pagination={false}
        />
      )}
      {total > 0 && (
        <ListPager
          page={resolvedPage}
          pageSize={pageSize}
          total={total}
          pageSizeOptions={RUNS_PAGE_SIZE_OPTIONS}
          onPageChange={(next) => {
            setSearchParams(
              (prev) => {
                const copy = new URLSearchParams(prev);
                if (next === 0) copy.delete("runsPage");
                else copy.set("runsPage", String(next));
                return copy;
              },
              { replace: true },
            );
          }}
          onPageSizeChange={(size) => {
            setSearchParams(
              (prev) => {
                const copy = new URLSearchParams(prev);
                if (size === DEFAULT_RUNS_PAGE_SIZE) copy.delete("runsPageSize");
                else copy.set("runsPageSize", String(size));
                copy.delete("runsPage");
                return copy;
              },
              { replace: true },
            );
          }}
          emptyLabel="0 runs"
          touch={isMobile}
        />
      )}
    </div>
  );
}

function ScheduleMultiWorkflowRuns({
  workflows,
  runsData,
  isLoading,
}: {
  workflows: WorkflowSummary[];
  runsData: { runs: WorkflowRunSummary[]; total: number; capped: boolean } | undefined;
  isLoading: boolean;
}) {
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  const [searchParams, setSearchParams] = useSearchParams();
  const rawPageSize = readIntParam(searchParams, "runsPageSize", DEFAULT_RUNS_PAGE_SIZE);
  const pageSize = RUNS_PAGE_SIZE_OPTIONS.includes(
    rawPageSize as (typeof RUNS_PAGE_SIZE_OPTIONS)[number],
  )
    ? rawPageSize
    : DEFAULT_RUNS_PAGE_SIZE;
  const requestedPage = readIntParam(searchParams, "runsPage", 0);

  const workflowNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const wf of workflows) map.set(wf.id, wf.name);
    return map;
  }, [workflows]);

  const allRuns = runsData?.runs ?? [];
  const { page: resolvedPage, stale: pageStale } = resolveListPage(
    requestedPage,
    pageSize,
    allRuns.length,
  );

  useEffect(() => {
    if (!pageStale) return;
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (resolvedPage === 0) next.delete("runsPage");
        else next.set("runsPage", String(resolvedPage));
        return next;
      },
      { replace: true },
    );
  }, [pageStale, resolvedPage, setSearchParams]);

  const pageRuns = useMemo(
    () => allRuns.slice(resolvedPage * pageSize, (resolvedPage + 1) * pageSize),
    [allRuns, resolvedPage, pageSize],
  );

  const columns = useMemo<ColDef<WorkflowRunSummary>[]>(
    () => [
      {
        field: "id",
        headerName: "Run ID",
        width: 140,
        cellRenderer: (params: { value?: string }) =>
          params.value ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <Link
                  to={`/workflow-runs/${params.value}`}
                  onClick={(e) => e.stopPropagation()}
                  className="font-mono text-xs text-primary hover:underline"
                >
                  {params.value.slice(0, 8)}
                </Link>
              </TooltipTrigger>
              <TooltipContent className="font-mono text-xs">{params.value}</TooltipContent>
            </Tooltip>
          ) : null,
      },
      {
        field: "workflowId",
        headerName: "Workflow",
        width: 210,
        cellRenderer: (params: { value?: string }) =>
          params.value ? (
            <Link
              to={`/workflows/${params.value}`}
              onClick={(e) => e.stopPropagation()}
              className="block truncate text-sm text-primary hover:underline"
            >
              {workflowNameById.get(params.value) ?? `${params.value.slice(0, 8)}...`}
            </Link>
          ) : null,
      },
      {
        field: "status",
        headerName: "Status",
        width: 140,
        cellRenderer: (params: { value?: WorkflowRunStatus; data?: WorkflowRunSummary }) =>
          isAutomationSetupError(params.data?.error) ? (
            <Badge
              variant="outline"
              size="tag"
              className="border-status-pending/30 text-status-pending-strong"
            >
              Needs setup
            </Badge>
          ) : params.value ? (
            <StatusBadge status={params.value} />
          ) : null,
      },
      {
        field: "startedAt",
        headerName: "Started",
        width: 170,
        cellRenderer: (params: { value?: string }) =>
          params.value ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="text-sm">{formatSmartTime(params.value)}</span>
              </TooltipTrigger>
              <TooltipContent className="font-mono text-xs">
                {formatUTCTime(params.value)}
              </TooltipContent>
            </Tooltip>
          ) : null,
      },
      {
        headerName: "Duration",
        width: 120,
        cellRenderer: (params: { data?: WorkflowRunSummary }) => (
          <span className="font-mono text-xs tabular-nums text-muted-foreground">
            {params.data?.finishedAt
              ? formatElapsed(params.data.startedAt, params.data.finishedAt)
              : "-"}
          </span>
        ),
      },
      {
        field: "error",
        headerName: "Error",
        flex: 1,
        minWidth: 180,
        cellRenderer: (params: { value?: string }) =>
          params.value ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="block truncate text-xs text-status-error-strong">
                  {params.value}
                </span>
              </TooltipTrigger>
              <TooltipContent className="max-w-md">{params.value}</TooltipContent>
            </Tooltip>
          ) : null,
      },
    ],
    [workflowNameById],
  );

  const onRowClicked = useCallback(
    (event: RowClickedEvent<WorkflowRunSummary>) => {
      const target = event.event?.target as HTMLElement | null;
      if (target?.closest("a, button")) return;
      if (event.data) void navigate(`/workflow-runs/${event.data.id}`);
    },
    [navigate],
  );

  return (
    <div className="flex flex-col gap-3">
      {runsData?.capped && (
        <p className="text-xs text-muted-foreground">
          Showing the latest {DEFAULT_RUNS_PAGE_SIZE} runs per bound workflow ({allRuns.length} of{" "}
          {formatCount(runsData.total)} total). Open a workflow for its complete history.
        </p>
      )}
      {isMobile ? (
        <MobileList
          label="Workflow runs triggered by this schedule"
          loading={isLoading || pageStale}
          emptyMessage="No workflow runs triggered by this schedule yet"
        >
          {pageRuns.map((run) => (
            <MobileListRow
              key={run.id}
              to={`/workflow-runs/${run.id}`}
              live={run.status === "running" || run.status === "waiting"}
              title={workflowNameById.get(run.workflowId) ?? formatSmartTime(run.startedAt)}
              titleLines={1}
              status={
                isAutomationSetupError(run.error) ? (
                  <Badge
                    variant="outline"
                    size="tag"
                    className="border-status-pending/30 text-status-pending-strong"
                  >
                    Needs setup
                  </Badge>
                ) : (
                  <StatusBadge status={run.status} />
                )
              }
              meta={[
                <span key="id" className="font-mono">
                  {run.id.slice(0, 8)}
                </span>,
                formatSmartTime(run.startedAt),
                run.finishedAt ? formatElapsed(run.startedAt, run.finishedAt) : null,
                run.error ? (
                  <span key="error" className="text-status-error-strong">
                    {run.error}
                  </span>
                ) : null,
              ]}
            />
          ))}
        </MobileList>
      ) : (
        <DataGrid
          rowData={pageRuns}
          columnDefs={columns}
          onRowClicked={onRowClicked}
          loading={isLoading || pageStale}
          emptyMessage="No workflow runs triggered by this schedule yet"
          getRowId={(p) => p.data.id}
          domLayout="autoHeight"
          pagination={false}
        />
      )}
      {allRuns.length > 0 && (
        <ListPager
          page={resolvedPage}
          pageSize={pageSize}
          total={allRuns.length}
          pageSizeOptions={RUNS_PAGE_SIZE_OPTIONS}
          onPageChange={(next) => {
            setSearchParams(
              (prev) => {
                const copy = new URLSearchParams(prev);
                if (next === 0) copy.delete("runsPage");
                else copy.set("runsPage", String(next));
                return copy;
              },
              { replace: true },
            );
          }}
          onPageSizeChange={(size) => {
            setSearchParams(
              (prev) => {
                const copy = new URLSearchParams(prev);
                if (size === DEFAULT_RUNS_PAGE_SIZE) copy.delete("runsPageSize");
                else copy.set("runsPageSize", String(size));
                copy.delete("runsPage");
                return copy;
              },
              { replace: true },
            );
          }}
          emptyLabel="0 runs"
          touch={isMobile}
        />
      )}
    </div>
  );
}

function ScheduleScriptRuns({ scheduleId }: { scheduleId: string }) {
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  const [searchParams, setSearchParams] = useSearchParams();
  const rawPageSize = readIntParam(searchParams, "runsPageSize", DEFAULT_RUNS_PAGE_SIZE);
  const pageSize = RUNS_PAGE_SIZE_OPTIONS.includes(
    rawPageSize as (typeof RUNS_PAGE_SIZE_OPTIONS)[number],
  )
    ? rawPageSize
    : DEFAULT_RUNS_PAGE_SIZE;
  const requestedPage = readIntParam(searchParams, "runsPage", 0);

  const { data: runsData, isLoading } = useScriptRuns({
    scheduleId,
    limit: pageSize,
    offset: requestedPage * pageSize,
  });

  const { page: resolvedPage, stale: pageStale } = resolveListPage(
    requestedPage,
    pageSize,
    runsData?.total,
  );

  useEffect(() => {
    if (!pageStale) return;
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (resolvedPage === 0) next.delete("runsPage");
        else next.set("runsPage", String(resolvedPage));
        return next;
      },
      { replace: true },
    );
  }, [pageStale, resolvedPage, setSearchParams]);

  const columns = useMemo<ColDef<ScriptRunListItem>[]>(
    () => [
      {
        field: "id",
        headerName: "Run ID",
        width: 140,
        cellRenderer: (params: { value?: string }) =>
          params.value ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <Link
                  to={`/script-runs/${params.value}`}
                  onClick={(e) => e.stopPropagation()}
                  className="font-mono text-xs text-primary hover:underline"
                >
                  {params.value.slice(0, 8)}
                </Link>
              </TooltipTrigger>
              <TooltipContent className="font-mono text-xs">{params.value}</TooltipContent>
            </Tooltip>
          ) : null,
      },
      {
        field: "kind",
        headerName: "Type",
        width: 130,
        cellRenderer: (params: { value?: ScriptRunKind; data?: ScriptRunListItem }) =>
          params.value ? (
            <ScriptRunKindBadge
              kind={params.value}
              object={!!params.data?.objectId}
              step={!!params.data?.workflowRunId}
            />
          ) : null,
      },
      {
        field: "status",
        headerName: "Status",
        width: 140,
        cellRenderer: (params: { value?: ScriptRunStatus }) =>
          params.value ? <StatusBadge status={params.value} /> : null,
      },
      {
        field: "startedAt",
        headerName: "Started",
        width: 170,
        cellRenderer: (params: { value?: string }) =>
          params.value ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="text-sm">{formatSmartTime(params.value)}</span>
              </TooltipTrigger>
              <TooltipContent className="font-mono text-xs">
                {formatUTCTime(params.value)}
              </TooltipContent>
            </Tooltip>
          ) : null,
      },
      {
        headerName: "Duration",
        width: 120,
        cellRenderer: (params: { data?: ScriptRunListItem }) => (
          <span className="font-mono text-xs tabular-nums text-muted-foreground">
            {params.data?.finishedAt
              ? formatElapsed(params.data.startedAt, params.data.finishedAt)
              : "-"}
          </span>
        ),
      },
      {
        field: "error",
        headerName: "Exit / Error",
        flex: 1,
        minWidth: 200,
        cellRenderer: (params: { value?: string; data?: ScriptRunListItem }) => {
          if (params.value) {
            return (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="block truncate text-xs text-status-error-strong">
                    {params.value}
                  </span>
                </TooltipTrigger>
                <TooltipContent className="max-w-md">{params.value}</TooltipContent>
              </Tooltip>
            );
          }
          if (params.data?.status === "completed") {
            return <span className="font-mono text-xs text-muted-foreground">Exit 0</span>;
          }
          return <span className="text-xs text-muted-foreground">-</span>;
        },
      },
    ],
    [],
  );

  const onRowClicked = useCallback(
    (event: RowClickedEvent<ScriptRunListItem>) => {
      const target = event.event?.target as HTMLElement | null;
      if (target?.closest("a, button")) return;
      if (event.data) void navigate(`/script-runs/${event.data.id}`);
    },
    [navigate],
  );

  const runs = runsData?.runs ?? [];
  const total = runsData?.total ?? 0;

  return (
    <div className="flex flex-col gap-3">
      {isMobile ? (
        <MobileList
          label="Script runs triggered by this schedule"
          loading={isLoading || pageStale}
          emptyMessage="No script runs triggered by this schedule yet"
        >
          {runs.map((run) => (
            <MobileListRow
              key={run.id}
              to={`/script-runs/${run.id}`}
              live={run.status === "running"}
              title={formatSmartTime(run.startedAt)}
              titleLines={1}
              status={<StatusBadge status={run.status} />}
              meta={[
                <span key="id" className="font-mono">
                  {run.id.slice(0, 8)}
                </span>,
                scriptRunOriginLabel(run),
                run.finishedAt ? formatElapsed(run.startedAt, run.finishedAt) : "running",
                run.error ? (
                  <span key="err" className="text-status-error-strong">
                    {run.error}
                  </span>
                ) : run.status === "completed" ? (
                  "Exit 0"
                ) : null,
              ]}
            />
          ))}
        </MobileList>
      ) : (
        <DataGrid
          rowData={runs}
          columnDefs={columns}
          onRowClicked={onRowClicked}
          loading={isLoading || pageStale}
          emptyMessage="No script runs triggered by this schedule yet"
          getRowId={(p) => p.data.id}
          domLayout="autoHeight"
          pagination={false}
        />
      )}
      {total > 0 && (
        <ListPager
          page={resolvedPage}
          pageSize={pageSize}
          total={total}
          pageSizeOptions={RUNS_PAGE_SIZE_OPTIONS}
          onPageChange={(next) => {
            setSearchParams(
              (prev) => {
                const copy = new URLSearchParams(prev);
                if (next === 0) copy.delete("runsPage");
                else copy.set("runsPage", String(next));
                return copy;
              },
              { replace: true },
            );
          }}
          onPageSizeChange={(size) => {
            setSearchParams(
              (prev) => {
                const copy = new URLSearchParams(prev);
                if (size === DEFAULT_RUNS_PAGE_SIZE) copy.delete("runsPageSize");
                else copy.set("runsPageSize", String(size));
                copy.delete("runsPage");
                return copy;
              },
              { replace: true },
            );
          }}
          emptyLabel="0 runs"
          touch={isMobile}
        />
      )}
    </div>
  );
}

function ScheduleTaskRuns({
  scheduleId,
  agentMap,
}: {
  scheduleId: string;
  agentMap: Map<string, string>;
}) {
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  const { data: tasksData, isLoading } = useTasks({ scheduleId, limit: 100, includeTotal: true });

  const columns = useTasksColumns({
    storageKey: "schedule-tasks",
    defaultHiddenColumns: ["cost", "deps", "tags"],
    defaultHiddenForNewColumns: ["cost"],
  });

  const onRowClicked = useMemo(
    () =>
      ignoreRowClickFromInteractives<AgentTask>((event) => {
        if (event.data) void navigate(`/tasks/${event.data.id}`);
      }),
    [navigate],
  );

  if (isMobile) {
    // Rows instead of a grid: the grid showed only the description column on a phone.
    return (
      <MobileList
        label="Tasks created by this schedule"
        loading={isLoading}
        emptyMessage="No tasks created by this schedule yet"
      >
        {(tasksData?.tasks ?? []).map((task) => (
          <MobileListRow
            key={task.id}
            to={`/tasks/${task.id}`}
            live={task.status === "in_progress"}
            title={taskListTitle(task)}
            status={<StatusBadge status={task.status} />}
            meta={[
              task.agentId ? (agentMap.get(task.agentId) ?? "Unknown agent") : "Pool",
              formatRelativeTime(task.createdAt),
            ]}
          />
        ))}
      </MobileList>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-end">
        <TasksColumnsMenu state={columns} />
      </div>
      <TasksTable
        rowData={tasksData?.tasks ?? []}
        loading={isLoading}
        onRowClicked={onRowClicked}
        agentNameById={agentMap}
        columns={columns}
        emptyMessage="No tasks created by this schedule yet"
        domLayout="autoHeight"
        paginationQueryKey="scheduleTasks"
      />
    </div>
  );
}

function StatCell({
  label,
  value,
  sublabel,
  valueClassName,
  tooltip,
}: {
  label: string;
  value: string;
  sublabel: string;
  valueClassName?: string;
  tooltip?: string;
}) {
  const inner = (
    <div className="flex min-w-0 flex-col bg-card px-4 py-3">
      <span className="text-meta font-medium uppercase tracking-wide text-muted-foreground">
        {label}
      </span>
      <span
        className={cn(
          "mt-1 truncate font-mono text-base font-semibold tabular-nums text-foreground",
          valueClassName,
        )}
      >
        {value}
      </span>
      <span className="mt-0.5 truncate text-meta text-muted-foreground">{sublabel}</span>
    </div>
  );

  if (!tooltip) return inner;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{inner}</TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-xs whitespace-normal">
        {tooltip}
      </TooltipContent>
    </Tooltip>
  );
}

export default function ScheduleDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  const { data: schedule, isLoading } = useScheduledTask(id!);
  const { data: agents } = useAgents();
  const { data: workflows } = useWorkflows();
  const { data: scripts } = useScripts({ scope: "global" });
  const { data: savingsData } = useScheduleSavings(schedule?.id);
  const updateSchedule = useUpdateSchedule();
  const deleteSchedule = useDeleteSchedule();
  const runNow = useRunScheduleNow();
  const favoriteToggle = useFavoriteToggle("schedule");
  const managedGate = useFeatureGate(MANAGED_ASSETS_MIN_VERSION);
  const builtinsGate = useFeatureGate(BUILTIN_EXTENSIONS_MIN_VERSION);

  const [editOpen, setEditOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [forkOpen, setForkOpen] = useState(false);
  const forkAccess = useForkAccess("schedule");

  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get("tab");
  const activeTab = tabParam === "runs" || tabParam === "tasks" ? "runs" : "schedule";
  const focusedParam = searchParams.get("param") ?? undefined;
  const autoOpenedParam = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!focusedParam || !schedule?.requiredParams?.includes(focusedParam)) return;
    if (autoOpenedParam.current === focusedParam) return;
    autoOpenedParam.current = focusedParam;
    setEditOpen(true);
  }, [focusedParam, schedule?.requiredParams]);

  const targetType = schedule?.targetType ?? "agent-task";

  // Discover workflows bound implicitly via triggers: [{ type: "schedule", scheduleId }].
  const { data: implicitBoundWorkflows } = useScheduleBoundWorkflows(schedule?.id, {
    enabled: !!schedule && targetType === "agent-task",
  });
  const boundWorkflows = useMemo(
    () => (targetType === "agent-task" ? (implicitBoundWorkflows ?? []) : []),
    [targetType, implicitBoundWorkflows],
  );
  const boundWorkflowIds = useMemo(() => boundWorkflows.map((w) => w.id), [boundWorkflows]);

  // Target-specific runs queries power both the KPI stats strip and the Runs tab badge.
  const { data: wfRunsSummary } = useWorkflowRuns(
    schedule?.workflowId ?? "",
    { limit: DEFAULT_RUNS_PAGE_SIZE, offset: 0, scheduleId: schedule?.id },
    { enabled: !!schedule && targetType === "workflow" && !!schedule.workflowId },
  );
  const { data: multiWfRunsSummary, isLoading: multiWfRunsLoading } = useMultiWorkflowRuns(
    boundWorkflowIds,
    {
      scheduleId: schedule?.id,
      limit: DEFAULT_RUNS_PAGE_SIZE,
      enabled: !!schedule && targetType === "agent-task" && boundWorkflowIds.length > 0,
    },
  );
  const { data: scriptRunsSummary } = useScriptRuns(
    { scheduleId: schedule?.id, limit: DEFAULT_RUNS_PAGE_SIZE, offset: 0 },
    { enabled: !!schedule && targetType === "script" },
  );
  const { data: taskRunsSummary } = useTasks(
    { scheduleId: schedule?.id, limit: 100, includeTotal: true },
    { enabled: !!schedule && targetType === "agent-task" },
  );

  const agentMap = useMemo(() => {
    const m = new Map<string, string>();
    agents?.forEach((a) => {
      m.set(a.id, a.name);
    });
    return m;
  }, [agents]);

  const linkedWorkflow = useMemo(
    () => workflows?.find((w) => w.id === schedule?.workflowId),
    [workflows, schedule?.workflowId],
  );
  const linkedScript = useMemo(
    () => scripts?.find((s) => s.name === schedule?.scriptName),
    [scripts, schedule?.scriptName],
  );

  const savingsRow = savingsData?.valid ? savingsData.rows[0] : undefined;
  const stats = useMemo(
    () =>
      computeScheduleStats({
        targetType,
        workflowRuns: wfRunsSummary?.runs,
        workflowRunsTotal: wfRunsSummary?.page.total,
        boundWorkflowRuns: multiWfRunsSummary?.runs,
        boundWorkflowRunsTotal: multiWfRunsSummary?.total,
        boundWorkflowCount: boundWorkflowIds.length,
        scriptRuns: scriptRunsSummary?.runs,
        scriptRunsTotal: scriptRunsSummary?.total,
        tasks: taskRunsSummary?.tasks,
        tasksTotal: taskRunsSummary?.total,
        savingsRow,
      }),
    [
      targetType,
      wfRunsSummary,
      multiWfRunsSummary,
      boundWorkflowIds.length,
      scriptRunsSummary,
      taskRunsSummary,
      savingsRow,
    ],
  );

  if (isLoading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-20 w-full" />
        <Skeleton className="h-48 w-full" />
      </div>
    );
  }

  if (!schedule) {
    return <p className="text-muted-foreground">Schedule not found.</p>;
  }

  const headerBadges = (
    <>
      <ScheduleTypeBadge scheduleType={schedule.scheduleType} />
      <ScheduleTargetBadge targetType={schedule.targetType} />
      {schedule.taskType && (
        <Badge variant="outline" size="tag">
          {schedule.taskType}
        </Badge>
      )}
    </>
  );
  const savingsChip = (
    <ScheduleSavingsHeaderAmount
      scheduleId={schedule.id}
      targetHref={
        schedule.targetType === "workflow"
          ? `/workflows/${schedule.workflowId}?tab=savings`
          : linkedScript
            ? `/scripts/${linkedScript.id}?tab=savings`
            : undefined
      }
    />
  );

  const hasHistoricalTasks = (taskRunsSummary?.total ?? taskRunsSummary?.tasks.length ?? 0) > 0;
  const runUnitLabel =
    targetType === "workflow"
      ? "Workflow runs"
      : targetType === "script"
        ? "Script runs"
        : boundWorkflows.length > 0
          ? hasHistoricalTasks
            ? "Workflow runs & tasks"
            : boundWorkflows.length === 1
              ? "Workflow runs"
              : `Workflow runs (${boundWorkflows.length} workflows)`
          : "Agent tasks";

  const successRateClassName =
    stats.successRate == null
      ? "text-muted-foreground"
      : stats.successRate.percent >= 90
        ? "text-status-success-strong"
        : stats.successRate.percent >= 50
          ? "text-status-warning-strong"
          : "text-status-error-strong";

  const avgCostSublabel =
    stats.avgCostUsd == null
      ? "No cost data"
      : stats.avgCostUsd.basis === "target-30d"
        ? `${savingsData?.window.days ?? 30}d target avg`
        : stats.avgCostUsd.basis === "tasks-30d"
          ? `${savingsData?.window.days ?? 30}d task avg`
          : "Recent tasks";

  const avgCostTooltip =
    stats.avgCostUsd?.basis === "target-30d"
      ? `Average measured and estimated LLM cost per run of the target ${targetType} over the last ${savingsData?.window.days ?? 30} days.`
      : stats.avgCostUsd?.basis === "tasks-30d"
        ? `Average recorded task cost over the last ${savingsData?.window.days ?? 30} days.`
        : stats.avgCostUsd?.basis === "tasks"
          ? "Average recorded session cost across recent tasks created by this schedule."
          : undefined;

  const hasParams = !!schedule.params && Object.keys(schedule.params).length > 0;
  const hasModelConfig = !!(
    schedule.model ||
    schedule.modelTier ||
    schedule.profile ||
    schedule.modelGroup
  );
  const consecutiveErrors = schedule.consecutiveErrors ?? 0;
  // The server sends `managedBy` only from the managed-assets release on, so the
  // lock follows the data. The gate holds back the badge, notice and Fork.
  const managedBy = schedule.managedBy ?? null;
  const ownership = managedGate.supported ? managedBy : null;
  const replaces = builtinsGate.supported && !managedBy ? (schedule.replaces ?? null) : null;
  // ManagedNotice forks a managed schedule. An independent one, such as a recovery copy
  // that only its creator can change, forks from the header.
  const canForkCopy = managedGate.supported && !managedBy && forkAccess.canFork;
  // A refused run starts nothing, so say why (for example a pause for caller review).
  const runScheduleNow = () =>
    runNow.mutate(schedule.id, {
      onError: (error) => toast.error(automationErrorText(error.message, "schedule")),
    });

  return (
    <div className="flex-1 min-h-0 overflow-y-auto space-y-4">
      {isMobile ? (
        <PhoneDetailHeader
          backTo="/schedules"
          backLabel="Back to Schedules"
          title={schedule.name}
          menuTitle={schedule.name}
          actions={
            <>
              <FavoriteButton
                className="size-9"
                favorite={schedule.favorite}
                disabled={favoriteToggle.isPending}
                onToggle={() =>
                  favoriteToggle.mutate({ itemId: schedule.id, favorite: !schedule.favorite })
                }
              />
              <Button
                variant="outline"
                size="icon"
                className="shrink-0"
                aria-label="Run now"
                onClick={runScheduleNow}
                disabled={!schedule.enabled || runNow.isPending}
              >
                <Play />
              </Button>
            </>
          }
          menu={[
            {
              key: "edit",
              label: "Edit schedule",
              icon: Pencil,
              onSelect: () => setEditOpen(true),
            },
            ...(canForkCopy
              ? [
                  {
                    key: "fork",
                    label: "Fork schedule",
                    icon: GitFork,
                    onSelect: () => setForkOpen(true),
                  },
                ]
              : []),
            ...(managedBy
              ? []
              : [
                  {
                    key: "delete",
                    label: "Delete schedule",
                    icon: Trash2,
                    destructive: true,
                    onSelect: () => setDeleteOpen(true),
                  },
                ]),
          ]}
          badges={
            <>
              <ManagedByBadge managedBy={ownership} />
              <label className="flex min-h-7 items-center gap-1.5 text-xs text-muted-foreground">
                <Switch
                  checked={schedule.enabled}
                  onCheckedChange={(checked) =>
                    updateSchedule.mutate(
                      { id: schedule.id, data: { enabled: checked } },
                      {
                        onError: (error) =>
                          toast.error(automationErrorText(error.message, "schedule")),
                      },
                    )
                  }
                />
                {schedule.enabled ? "Enabled" : "Disabled"}
              </label>
              {headerBadges}
              {savingsChip}
            </>
          }
        />
      ) : (
        <div className="space-y-1.5">
          <div className="flex items-center gap-2.5 flex-wrap">
            <div className="flex items-center gap-1 min-w-0">
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="-ml-1.5 shrink-0 text-muted-foreground hover:text-foreground"
                    onClick={() => navigate("/schedules")}
                    aria-label="Back to Schedules"
                  >
                    <ArrowLeft className="h-4 w-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">Back to Schedules</TooltipContent>
              </Tooltip>
              <h1 className="min-w-0 text-xl font-semibold break-words">{schedule.name}</h1>
              <ManagedByBadge managedBy={ownership} />
            </div>
            <div className="flex items-center gap-2">
              <Switch
                checked={schedule.enabled}
                aria-label={schedule.enabled ? "Disable schedule" : "Enable schedule"}
                onCheckedChange={(checked) =>
                  updateSchedule.mutate(
                    { id: schedule.id, data: { enabled: checked } },
                    // The switch stays put on a refusal, so say why (for example a fork caller lock).
                    {
                      onError: (error) =>
                        toast.error(automationErrorText(error.message, "schedule")),
                    },
                  )
                }
              />
              <span className="text-xs text-muted-foreground">
                {schedule.enabled ? "Enabled" : "Disabled"}
              </span>
            </div>
            {headerBadges}
            {savingsChip}
            <div className="flex flex-wrap items-center gap-1.5 sm:ml-auto sm:shrink-0">
              <FavoriteButton
                favorite={schedule.favorite}
                disabled={favoriteToggle.isPending}
                onToggle={() =>
                  favoriteToggle.mutate({ itemId: schedule.id, favorite: !schedule.favorite })
                }
              />
              <Button
                variant="outline"
                size="sm"
                onClick={runScheduleNow}
                disabled={!schedule.enabled || runNow.isPending}
              >
                <Play className="h-3 w-3 mr-1" /> Run Now
              </Button>
              <Button variant="outline" size="sm" onClick={() => setEditOpen(true)}>
                <Pencil className="h-3 w-3 mr-1" /> Edit
              </Button>
              {canForkCopy && (
                <Button variant="outline" size="sm" onClick={() => setForkOpen(true)}>
                  <GitFork className="h-3 w-3 mr-1" /> Fork
                </Button>
              )}
              {!managedBy && (
                <Button variant="destructive-outline" size="sm" onClick={() => setDeleteOpen(true)}>
                  <Trash2 className="h-3 w-3 mr-1" /> Delete
                </Button>
              )}
            </div>
          </div>
        </div>
      )}

      <ManagedNotice
        managedBy={ownership}
        replaces={replaces}
        kind="schedule"
        id={schedule.id}
        name={schedule.name}
      />
      {schedule.dependencyError && (
        <AlertCallout
          tone="warning"
          icon={AlertTriangle}
          role="note"
          title="Paused: a dependency needs repair"
        >
          <span data-testid="schedule-dependency-error">{schedule.dependencyError}</span>
        </AlertCallout>
      )}

      {schedule.description &&
        (isMobile ? (
          <ClampedDescription text={schedule.description} lines={2} />
        ) : (
          <p className="text-sm text-muted-foreground">{schedule.description}</p>
        ))}

      <Tabs
        value={activeTab}
        onValueChange={(value) => {
          setSearchParams(
            (prev) => {
              const next = new URLSearchParams(prev);
              if (value === "schedule") next.delete("tab");
              else next.set("tab", value);
              return next;
            },
            { replace: true },
          );
        }}
        className="space-y-4"
      >
        <TabsList>
          <TabsTrigger value="schedule">
            <Clock className="h-3.5 w-3.5" />
            Schedule
          </TabsTrigger>
          <TabsTrigger value="runs">
            <History className="h-3.5 w-3.5" />
            Runs
            {stats.runCount !== undefined && (
              <Badge variant="secondary" size="tag" className="ml-1 font-mono tabular-nums">
                {formatCount(stats.runCount)}
              </Badge>
            )}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="schedule" className="space-y-4">
          {/* Compact 6-stat KPI strip */}
          <div className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-border bg-border-subtle shadow-sm sm:grid-cols-3 lg:grid-cols-6">
            <StatCell
              label="Run Count"
              value={stats.runCount !== undefined ? formatCount(stats.runCount) : "-"}
              sublabel={runUnitLabel}
            />
            <StatCell
              label="Success Rate"
              value={stats.successRate ? `${stats.successRate.percent}%` : "-"}
              sublabel={formatSuccessRateSublabel(stats)}
              valueClassName={successRateClassName}
            />
            <StatCell
              label="Avg Run Duration"
              value={stats.avgDurationMs !== null ? formatAvgRunDuration(stats.avgDurationMs) : "-"}
              sublabel={formatAvgDurationSublabel(stats)}
              valueClassName={stats.avgDurationMs === null ? "text-muted-foreground" : undefined}
            />
            <StatCell
              label="Avg Cost / Run"
              value={
                stats.avgCostUsd !== null
                  ? formatCost(stats.avgCostUsd.amount, {
                      precision: stats.avgCostUsd.amount >= 0.01 ? 2 : "compact",
                    })
                  : "-"
              }
              sublabel={avgCostSublabel}
              valueClassName={stats.avgCostUsd === null ? "text-muted-foreground" : undefined}
              tooltip={avgCostTooltip}
            />
            <StatCell
              label="Next Run"
              value={
                schedule.nextRunAt
                  ? formatSmartTime(schedule.nextRunAt)
                  : schedule.enabled
                    ? "-"
                    : "Paused"
              }
              sublabel={
                schedule.nextRunAt
                  ? formatUTCTime(schedule.nextRunAt)
                  : schedule.scheduleType === "one_time" && schedule.lastRunAt
                    ? "One-time finished"
                    : "Schedule disabled"
              }
              valueClassName={!schedule.nextRunAt ? "text-muted-foreground" : undefined}
            />
            <StatCell
              label="Last Run"
              value={schedule.lastRunAt ? formatSmartTime(schedule.lastRunAt) : "Never"}
              sublabel={schedule.lastRunAt ? formatUTCTime(schedule.lastRunAt) : "Not run yet"}
              valueClassName={!schedule.lastRunAt ? "text-muted-foreground" : undefined}
            />
          </div>

          {consecutiveErrors > 0 && schedule.lastErrorMessage && (
            <div className="flex items-start gap-3 rounded-xl border border-status-error/30 bg-status-error/5 px-4 py-3 text-sm">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-status-error-strong" />
              <div className="min-w-0 space-y-1">
                <p className="font-medium text-status-error-strong">
                  {consecutiveErrors} consecutive error{consecutiveErrors === 1 ? "" : "s"}
                  {schedule.lastErrorAt ? ` (last ${formatSmartTime(schedule.lastErrorAt)})` : ""}
                </p>
                <p className="break-words text-xs text-muted-foreground">
                  {schedule.lastErrorMessage}
                </p>
              </div>
            </div>
          )}

          {/* Main 2-column details: Target + Schedule Configuration */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            {targetType === "workflow" ? (
              <Card className="gap-3">
                <CardHeader className="pb-0">
                  <CardTitle className="text-sm text-muted-foreground">Linked Workflow</CardTitle>
                </CardHeader>
                <CardContent className="space-y-4">
                  {schedule.workflowId ? (
                    <Link
                      to={`/workflows/${schedule.workflowId}`}
                      className="group flex items-start justify-between gap-3 rounded-lg border border-border bg-surface px-3.5 py-3 transition-colors hover:border-primary/40 hover:bg-accent"
                    >
                      <div className="flex min-w-0 items-start gap-2.5">
                        <Workflow className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                        <div className="min-w-0 space-y-0.5">
                          <p className="truncate text-sm font-medium text-foreground group-hover:text-primary">
                            {linkedWorkflow?.name ?? `${schedule.workflowId.slice(0, 8)}...`}
                          </p>
                          {linkedWorkflow?.description && (
                            <p className="line-clamp-2 text-xs text-muted-foreground">
                              {linkedWorkflow.description}
                            </p>
                          )}
                          {linkedWorkflow && (
                            <div className="flex flex-wrap items-center gap-1.5 pt-1">
                              <Badge variant="outline" size="tag">
                                {linkedWorkflow.enabled ? "Enabled" : "Disabled"}
                              </Badge>
                              <Badge
                                variant="outline"
                                size="tag"
                                className="font-mono tabular-nums"
                              >
                                {linkedWorkflow.nodeCount}{" "}
                                {linkedWorkflow.nodeCount === 1 ? "node" : "nodes"}
                              </Badge>
                            </div>
                          )}
                        </div>
                      </div>
                      <ArrowUpRight className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground transition-colors group-hover:text-primary" />
                    </Link>
                  ) : (
                    <p className="text-sm text-muted-foreground">No workflow linked.</p>
                  )}

                  {schedule.targetAgentId && (
                    <InfoRow label="Target Agent">
                      <Link
                        to={`/agents/${schedule.targetAgentId}`}
                        className="text-sm text-primary hover:underline"
                      >
                        {agentMap.get(schedule.targetAgentId) ??
                          `${schedule.targetAgentId.slice(0, 8)}...`}
                      </Link>
                    </InfoRow>
                  )}

                  {hasParams && (
                    <InfoRow label="Parameters">
                      <pre className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md border border-border bg-surface p-3 font-mono text-xs leading-relaxed text-foreground">
                        {JSON.stringify(schedule.params, null, 2)}
                      </pre>
                    </InfoRow>
                  )}
                </CardContent>
              </Card>
            ) : targetType === "script" ? (
              <Card className="gap-3">
                <CardHeader className="pb-0">
                  <CardTitle className="text-sm text-muted-foreground">Linked Script</CardTitle>
                </CardHeader>
                <CardContent className="space-y-4">
                  {linkedScript ? (
                    <Link
                      to={`/scripts/${linkedScript.id}`}
                      className="group flex items-start justify-between gap-3 rounded-lg border border-border bg-surface px-3.5 py-3 transition-colors hover:border-primary/40 hover:bg-accent"
                    >
                      <div className="flex min-w-0 items-start gap-2.5">
                        <FileCode2 className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                        <div className="min-w-0 space-y-0.5">
                          <p className="truncate font-mono text-sm font-medium text-foreground group-hover:text-primary">
                            {schedule.scriptName ?? linkedScript.name}
                          </p>
                          {linkedScript.description && (
                            <p className="line-clamp-2 text-xs text-muted-foreground">
                              {linkedScript.description}
                            </p>
                          )}
                          <div className="flex flex-wrap items-center gap-1.5 pt-1">
                            <Badge variant="outline" size="tag">
                              {linkedScript.scope}
                            </Badge>
                            <Badge variant="outline" size="tag" className="font-mono tabular-nums">
                              v{linkedScript.version}
                            </Badge>
                          </div>
                        </div>
                      </div>
                      <ArrowUpRight className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground transition-colors group-hover:text-primary" />
                    </Link>
                  ) : schedule.scriptName ? (
                    <div className="flex items-center gap-2 rounded-lg border border-border bg-surface px-3.5 py-3">
                      <FileCode2 className="h-4 w-4 shrink-0 text-muted-foreground" />
                      <span className="font-mono text-sm text-foreground">
                        {schedule.scriptName}
                      </span>
                    </div>
                  ) : (
                    <p className="text-sm text-muted-foreground">No script linked.</p>
                  )}

                  {schedule.scriptArgs && Object.keys(schedule.scriptArgs).length > 0 && (
                    <InfoRow label="Script Arguments">
                      <pre className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md border border-border bg-surface p-3 font-mono text-xs leading-relaxed text-foreground">
                        {JSON.stringify(schedule.scriptArgs, null, 2)}
                      </pre>
                    </InfoRow>
                  )}

                  {schedule.targetAgentId && (
                    <InfoRow label="Target Agent">
                      <Link
                        to={`/agents/${schedule.targetAgentId}`}
                        className="text-sm text-primary hover:underline"
                      >
                        {agentMap.get(schedule.targetAgentId) ??
                          `${schedule.targetAgentId.slice(0, 8)}...`}
                      </Link>
                    </InfoRow>
                  )}

                  {hasParams && (
                    <InfoRow label="Parameters">
                      <pre className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md border border-border bg-surface p-3 font-mono text-xs leading-relaxed text-foreground">
                        {JSON.stringify(schedule.params, null, 2)}
                      </pre>
                    </InfoRow>
                  )}
                </CardContent>
              </Card>
            ) : (
              <Card className="gap-3">
                <CardHeader className="pb-0">
                  <CardTitle className="text-sm text-muted-foreground">
                    {boundWorkflows.length > 0 ? "Bound Workflows & Task Fallback" : "Task Target"}
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-4">
                  {boundWorkflows.length > 0 && (
                    <div className="space-y-2">
                      <p className="text-xs text-muted-foreground">
                        Workflows subscribed to this schedule run when it fires instead of creating
                        a standalone task.
                      </p>
                      <div className="space-y-2">
                        {boundWorkflows.map((wf) => (
                          <Link
                            key={wf.id}
                            to={`/workflows/${wf.id}`}
                            className="group flex items-start justify-between gap-3 rounded-lg border border-border bg-surface px-3.5 py-2.5 transition-colors hover:border-primary/40 hover:bg-accent"
                          >
                            <div className="flex min-w-0 items-start gap-2.5">
                              <Workflow className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                              <div className="min-w-0 space-y-0.5">
                                <p className="truncate text-sm font-medium text-foreground group-hover:text-primary">
                                  {wf.name}
                                </p>
                                <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                                  <Badge variant="outline" size="tag">
                                    {wf.enabled ? "Enabled" : "Disabled"}
                                  </Badge>
                                  <Badge
                                    variant="outline"
                                    size="tag"
                                    className="font-mono tabular-nums"
                                  >
                                    {wf.nodeCount} {wf.nodeCount === 1 ? "node" : "nodes"}
                                  </Badge>
                                </div>
                              </div>
                            </div>
                            <ArrowUpRight className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground transition-colors group-hover:text-primary" />
                          </Link>
                        ))}
                      </div>
                    </div>
                  )}
                  {schedule.targetAgentId ? (
                    <Link
                      to={`/agents/${schedule.targetAgentId}`}
                      className="group flex items-center justify-between gap-3 rounded-lg border border-border bg-surface px-3.5 py-3 transition-colors hover:border-primary/40 hover:bg-accent"
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <Bot className="h-4 w-4 shrink-0 text-primary" />
                        <div className="min-w-0">
                          <p className="text-meta uppercase tracking-wide text-muted-foreground">
                            Target Agent
                          </p>
                          <p className="truncate text-sm font-medium text-foreground group-hover:text-primary">
                            {agentMap.get(schedule.targetAgentId) ??
                              `${schedule.targetAgentId.slice(0, 8)}...`}
                          </p>
                        </div>
                      </div>
                      <ArrowUpRight className="h-4 w-4 shrink-0 text-muted-foreground transition-colors group-hover:text-primary" />
                    </Link>
                  ) : (
                    <InfoRow label="Target Agent">Task Pool (any available agent)</InfoRow>
                  )}

                  <div className="grid grid-cols-2 gap-4">
                    <InfoRow label="Priority">
                      <span className="font-mono text-sm tabular-nums">{schedule.priority}</span>
                    </InfoRow>

                    {hasModelConfig && (
                      <InfoRow label="Model">
                        {schedule.modelGroup ? (
                          <span className="text-sm">group: {schedule.modelGroup}</span>
                        ) : schedule.profile ? (
                          <span className="text-sm">profile: {schedule.profile}</span>
                        ) : schedule.model ? (
                          <span title={schedule.model}>
                            <ModelLabel model={schedule.model} />
                          </span>
                        ) : (
                          <span className="text-sm">
                            tier: {modelTierLabel(schedule.modelTier)}
                          </span>
                        )}
                      </InfoRow>
                    )}
                  </div>

                  {hasParams && (
                    <InfoRow label="Parameters">
                      <pre className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md border border-border bg-surface p-3 font-mono text-xs leading-relaxed text-foreground">
                        {JSON.stringify(schedule.params, null, 2)}
                      </pre>
                    </InfoRow>
                  )}
                </CardContent>
              </Card>
            )}

            <Card className="gap-3">
              <CardHeader className="pb-0">
                <CardTitle className="text-sm text-muted-foreground">
                  Schedule Configuration
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-3.5">
                <InfoRow
                  label={
                    schedule.scheduleType === "one_time"
                      ? schedule.lastRunAt
                        ? "Executed At"
                        : "Runs At"
                      : schedule.cronExpression
                        ? "Cron Expression"
                        : "Interval"
                  }
                >
                  <div className="mt-0.5 flex items-start gap-2">
                    {schedule.scheduleType === "one_time" ? (
                      <>
                        <Timer className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                        <span className="font-mono text-sm">
                          {schedule.lastRunAt
                            ? formatUTCTime(schedule.lastRunAt)
                            : schedule.nextRunAt
                              ? formatUTCTime(schedule.nextRunAt)
                              : "-"}
                        </span>
                      </>
                    ) : schedule.cronExpression ? (
                      <>
                        <Clock className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                        <div className="space-y-0.5">
                          <code className="font-mono text-sm">{schedule.cronExpression}</code>
                          <p className="text-xs text-muted-foreground">
                            {describeCron(schedule.cronExpression)} (
                            {cronTimezone(schedule.timezone)})
                          </p>
                        </div>
                      </>
                    ) : schedule.intervalMs ? (
                      <>
                        <Timer className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                        <span className="text-sm">Every {formatInterval(schedule.intervalMs)}</span>
                      </>
                    ) : (
                      <span className="text-sm text-muted-foreground">Not set</span>
                    )}
                  </div>
                </InfoRow>

                <InfoRow label="Key">
                  <span className="block truncate font-mono text-data text-muted-foreground">
                    {schedule.key}
                  </span>
                </InfoRow>

                {schedule.tags.length > 0 && (
                  <InfoRow label="Tags">
                    <div className="mt-1 flex flex-wrap gap-1.5">
                      {schedule.tags.map((tag) => (
                        <Badge key={tag} variant="outline" size="tag">
                          {tag}
                        </Badge>
                      ))}
                    </div>
                  </InfoRow>
                )}

                <div className="grid grid-cols-2 gap-4 border-t border-border-subtle pt-3">
                  <InfoRow label="Created">{formatSmartTime(schedule.createdAt)}</InfoRow>
                  <InfoRow label="Last Updated">{formatSmartTime(schedule.lastUpdatedAt)}</InfoRow>
                </div>
              </CardContent>
            </Card>
          </div>

          {targetType === "agent-task" && (
            <Card className="gap-3">
              <CardHeader className="pb-0">
                <CardTitle className="text-sm text-muted-foreground">Task Template</CardTitle>
              </CardHeader>
              <CardContent>
                {schedule.taskTemplate ? (
                  <div className="prose-doc max-h-[60vh] overflow-auto rounded-md border border-border bg-surface px-4 py-3">
                    <MarkdownView text={schedule.taskTemplate} normalizeSoftBreaks={false} />
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">No task template.</p>
                )}
              </CardContent>
            </Card>
          )}
        </TabsContent>

        <TabsContent value="runs">
          {id &&
            (targetType === "workflow" ? (
              <ScheduleWorkflowRuns scheduleId={id} workflowId={schedule.workflowId} />
            ) : targetType === "script" ? (
              <ScheduleScriptRuns scheduleId={id} />
            ) : boundWorkflows.length > 0 ? (
              <div className="space-y-6">
                {boundWorkflows.length === 1 ? (
                  <ScheduleWorkflowRuns scheduleId={id} workflowId={boundWorkflows[0].id} />
                ) : (
                  <ScheduleMultiWorkflowRuns
                    workflows={boundWorkflows}
                    runsData={multiWfRunsSummary}
                    isLoading={multiWfRunsLoading}
                  />
                )}
                {hasHistoricalTasks && (
                  <div className="space-y-2">
                    <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                      Historical Agent Tasks
                    </h3>
                    <ScheduleTaskRuns scheduleId={id} agentMap={agentMap} />
                  </div>
                )}
              </div>
            ) : (
              <ScheduleTaskRuns scheduleId={id} agentMap={agentMap} />
            ))}
        </TabsContent>
      </Tabs>

      {/* Edit Dialog */}
      {editOpen && (
        <EditScheduleDialog
          schedule={schedule}
          agents={agents}
          open={editOpen}
          focusParam={focusedParam}
          onOpenChange={setEditOpen}
          onSubmit={async (data) => {
            await updateSchedule.mutateAsync({ id: schedule.id, data });
            setEditOpen(false);
          }}
        />
      )}

      {/* Delete Confirmation. A managed schedule has no Delete. */}
      {canForkCopy && (
        <ForkAssetDialog
          kind="schedule"
          id={schedule.id}
          name={schedule.name}
          open={forkOpen}
          onOpenChange={setForkOpen}
        />
      )}
      <AlertDialog open={deleteOpen && !managedBy} onOpenChange={setDeleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Schedule</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to delete <strong>{schedule.name}</strong>? This action cannot
              be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                deleteSchedule.mutate(schedule.id, { onSuccess: () => navigate("/schedules") });
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

export function EditScheduleDialog({
  schedule,
  agents,
  open,
  focusParam,
  onOpenChange,
  onSubmit,
}: {
  schedule: ScheduledTask;
  agents: { id: string; name: string; isLead?: boolean }[] | undefined;
  open: boolean;
  focusParam?: string;
  onOpenChange: (open: boolean) => void;
  /** Rejects to keep the dialog open, showing the error with the values kept. */
  onSubmit: (data: Record<string, unknown>) => Promise<unknown>;
}) {
  const [name, setName] = useState(schedule.name);
  const [target, setTarget] = useState<ScheduleTargetFormValue>({
    targetType: schedule.targetType ?? "agent-task",
    taskTemplate: schedule.taskTemplate ?? EMPTY_SCHEDULE_TARGET.taskTemplate,
    workflowId: schedule.workflowId ?? EMPTY_SCHEDULE_TARGET.workflowId,
    scriptName: schedule.scriptName ?? EMPTY_SCHEDULE_TARGET.scriptName,
    scriptArgsText: schedule.scriptArgs
      ? JSON.stringify(schedule.scriptArgs, null, 2)
      : EMPTY_SCHEDULE_TARGET.scriptArgsText,
  });
  const [cronExpression, setCronExpression] = useState(schedule.cronExpression ?? "");
  const [intervalMinutes, setIntervalMinutes] = useState(
    schedule.intervalMs ? schedule.intervalMs / 60000 : 60,
  );
  const [scheduleType, setScheduleType] = useState<"cron" | "interval">(
    schedule.cronExpression ? "cron" : "interval",
  );
  const [description, setDescription] = useState(schedule.description ?? "");
  const [taskType, setTaskType] = useState(schedule.taskType ?? "");
  const [tags, setTags] = useState(schedule.tags.join(", "));
  const [priority, setPriority] = useState(schedule.priority);
  const [targetAgentId, setTargetAgentId] = useState(schedule.targetAgentId ?? "");
  const [timezone, setTimezone] = useState(schedule.timezone);
  const [model, setModel] = useState(schedule.model ?? "");
  const { data: modelsCatalog } = useModelsCatalog();
  const modelGroups = useMemo(
    () => modelGroupsForSchedule(modelsCatalog?.providers),
    [modelsCatalog?.providers],
  );
  const [modelTier, setModelTier] = useState(schedule.modelTier ?? "");
  const storedPick: ModelPick = {
    profile: schedule.profile ?? "",
    modelGroup: schedule.modelGroup ?? "",
  };
  const [pick, setPick] = useState<ModelPick>(storedPick);
  const clearPick = () => setPick(NO_MODEL_PICK);
  const [params, setParams] = useState<Record<string, unknown>>(schedule.params ?? {});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // An extension owns a managed schedule: only its operator fields stay editable.
  const managedBy = schedule.managedBy ?? null;
  const canEdit = (field: string) => canEditField(managedBy, field);
  const timingEditable = canEdit("cronExpression") && canEdit("intervalMs");
  const inputIdPrefix = useId();

  async function submit(data: Record<string, unknown>) {
    setSaving(true);
    setSaveError(null);
    try {
      await onSubmit(data);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (managedBy) {
      // Send only the operator fields the user changed. The server refuses any other field.
      const changes = managedScheduleChanges(schedule, {
        scheduleType,
        cronExpression,
        intervalMs: intervalMinutes * 60000,
        timezone,
        params,
        priority,
        targetAgentId,
        model,
        modelTier,
        pick,
      });
      const allowed = Object.fromEntries(
        Object.entries(changes).filter(([field]) => canEdit(field)),
      );
      if (Object.keys(allowed).length === 0) {
        onOpenChange(false);
        return;
      }
      await submit(allowed);
      return;
    }
    const tagList = tags
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    const data = {
      name,
      targetType: target.targetType,
      // The update API takes no null template; "" clears it off a workflow or script.
      taskTemplate: target.targetType === "agent-task" ? target.taskTemplate : "",
      workflowId: target.targetType === "workflow" ? target.workflowId : null,
      scriptName: target.targetType === "script" ? target.scriptName : null,
      scriptArgs:
        target.targetType === "script" && target.scriptArgsText.trim()
          ? JSON.parse(target.scriptArgsText)
          : null,
      ...(scheduleType === "cron"
        ? { cronExpression, intervalMs: null }
        : { intervalMs: intervalMinutes * 60000, cronExpression: null }),
      // The update API takes no null here; "" clears them.
      description,
      taskType,
      tags: tagList,
      priority,
      targetAgentId: targetAgentId || null,
      timezone,
      model: model || null,
      modelTier: modelTier || null,
      // Only an agent task uses a pick; another target clears a stored one.
      ...modelPickPatch(storedPick, target.targetType === "agent-task" ? pick : NO_MODEL_PICK),
      params,
    };
    await submit(data);
  }

  // A save in flight holds the dialog open and its fields read-only: its completion
  // closes the dialog, so it must never land on a draft typed after it was sent.
  function close(next: boolean) {
    if (!saving) onOpenChange(next);
  }

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
        <form onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle>Edit Schedule</DialogTitle>
            <DialogDescription>
              {managedBy
                ? `Extension ${managedBy.extensionName} manages this schedule. You can change only the operator settings.`
                : "Update schedule configuration."}
            </DialogDescription>
          </DialogHeader>
          {/* inert too: Radix Select, Combobox and Switch ignore a disabled fieldset. */}
          <fieldset disabled={saving} inert={saving} className="min-w-0 space-y-4 py-4">
            <div className="space-y-2">
              <Label htmlFor={`${inputIdPrefix}-name`}>Name *</Label>
              <Input
                id={`${inputIdPrefix}-name`}
                value={name}
                onChange={(e) => setName(e.target.value)}
                readOnly={!canEdit("name")}
                className={cn(!canEdit("name") && "text-muted-foreground")}
                required
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="schedule-key">Key</Label>
              <Input
                id="schedule-key"
                value={schedule.key}
                readOnly
                className="font-mono text-muted-foreground"
              />
              <p className="text-xs text-muted-foreground">
                Its runs show in this Sessions group. This dialog cannot change it.
              </p>
            </div>
            {canEdit("params") && (
              <AutomationParamsFields
                requiredParams={schedule.requiredParams}
                params={params}
                focusParam={focusParam}
                onChange={setParams}
              />
            )}
            {managedBy ? (
              <ReadOnlyScheduleTarget schedule={schedule} />
            ) : (
              <ScheduleTargetFields value={target} onChange={setTarget} />
            )}
            {timingEditable && (
              <div className="space-y-2">
                <Label>Schedule Type</Label>
                <div className="flex gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant={scheduleType === "cron" ? "default" : "outline"}
                    aria-pressed={scheduleType === "cron"}
                    onClick={() => setScheduleType("cron")}
                  >
                    Cron
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={scheduleType === "interval" ? "default" : "outline"}
                    aria-pressed={scheduleType === "interval"}
                    onClick={() => setScheduleType("interval")}
                  >
                    Interval
                  </Button>
                </div>
              </div>
            )}
            {scheduleType === "cron" ? (
              <div className="space-y-2">
                <Label htmlFor={`${inputIdPrefix}-cron`}>Cron Expression *</Label>
                <Input
                  id={`${inputIdPrefix}-cron`}
                  value={cronExpression}
                  onChange={(e) => setCronExpression(e.target.value)}
                  readOnly={!timingEditable}
                  className={cn("font-mono", !timingEditable && "text-muted-foreground")}
                  required
                />
              </div>
            ) : (
              <div className="space-y-2">
                <Label htmlFor={`${inputIdPrefix}-interval`}>Interval (minutes)</Label>
                <Input
                  id={`${inputIdPrefix}-interval`}
                  type="number"
                  min={1}
                  value={intervalMinutes}
                  onChange={(e) => setIntervalMinutes(Number(e.target.value))}
                  readOnly={!timingEditable}
                  className={cn(!timingEditable && "text-muted-foreground")}
                />
              </div>
            )}
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor={`${inputIdPrefix}-agent`}>Target Agent</Label>
                <Select
                  value={targetAgentId}
                  onValueChange={(v) => setTargetAgentId(v === "_none" ? "" : v)}
                  disabled={!canEdit("targetAgentId")}
                >
                  <SelectTrigger id={`${inputIdPrefix}-agent`}>
                    <SelectValue placeholder="Task Pool" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="_none">Task Pool</SelectItem>
                    {agents?.map((a) => (
                      <SelectItem key={a.id} value={a.id}>
                        {a.name}
                        {a.isLead ? " (Lead)" : ""}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label htmlFor={`${inputIdPrefix}-priority`}>Priority (0–100)</Label>
                <Input
                  id={`${inputIdPrefix}-priority`}
                  type="number"
                  min={0}
                  max={100}
                  value={priority}
                  onChange={(e) => setPriority(Number(e.target.value))}
                  readOnly={!canEdit("priority")}
                  className={cn(!canEdit("priority") && "text-muted-foreground")}
                />
              </div>
            </div>
            {target.targetType === "agent-task" && canEdit("profile") && canEdit("modelGroup") && (
              <div className="space-y-2">
                <Label>Model group or profile</Label>
                <ModelPickSelect
                  value={pick}
                  onChange={(next) => {
                    setPick(next);
                    if (next.profile || next.modelGroup) {
                      setModel("");
                      setModelTier("");
                    }
                  }}
                />
              </div>
            )}
            <div className="space-y-2">
              <Label>Model Tier</Label>
              <Select
                value={modelTier}
                onValueChange={(v) => {
                  setModelTier(v === "_none" ? "" : v);
                  if (v !== "_none") clearPick();
                }}
                disabled={!canEdit("modelTier")}
              >
                <SelectTrigger>
                  <SelectValue placeholder="Default" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="_none">Default</SelectItem>
                  {MODEL_TIER_OPTIONS.map((tier) => (
                    <SelectItem key={tier.value} value={tier.value}>
                      {tier.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor={`${inputIdPrefix}-task-type`}>Task Type</Label>
                <Input
                  id={`${inputIdPrefix}-task-type`}
                  value={taskType}
                  onChange={(e) => setTaskType(e.target.value)}
                  readOnly={!canEdit("taskType")}
                  className={cn(!canEdit("taskType") && "text-muted-foreground")}
                />
              </div>
              <div className="space-y-2">
                <Label>Model</Label>
                <ModelCombobox
                  value={model}
                  onChange={(next) => {
                    setModel(next);
                    if (next) clearPick();
                  }}
                  groups={modelGroups}
                  selected={findModelOption(model, modelGroups)}
                  placeholder="Default"
                  clearLabel="Default"
                  creatable
                  disabled={!canEdit("model")}
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor={`${inputIdPrefix}-timezone`}>Timezone</Label>
                <Input
                  id={`${inputIdPrefix}-timezone`}
                  value={timezone}
                  onChange={(e) => setTimezone(e.target.value)}
                  readOnly={!canEdit("timezone")}
                  className={cn(!canEdit("timezone") && "text-muted-foreground")}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor={`${inputIdPrefix}-tags`}>Tags (comma-separated)</Label>
                <Input
                  id={`${inputIdPrefix}-tags`}
                  value={tags}
                  onChange={(e) => setTags(e.target.value)}
                  readOnly={!canEdit("tags")}
                  className={cn(!canEdit("tags") && "text-muted-foreground")}
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor={`${inputIdPrefix}-description`}>Description</Label>
              <Input
                id={`${inputIdPrefix}-description`}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                readOnly={!canEdit("description")}
                className={cn(!canEdit("description") && "text-muted-foreground")}
              />
            </div>
          </fieldset>
          {saveError && (
            <p role="alert" className="pb-4 text-sm text-destructive">
              {saveError}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => close(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              className="bg-primary hover:bg-primary/90"
              disabled={saving || !name.trim() || (!managedBy && isScheduleTargetInvalid(target))}
            >
              Update
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Draft values of the operator fields in `EditScheduleDialog`. */
interface ScheduleOperatorDraft {
  scheduleType: "cron" | "interval";
  cronExpression: string;
  intervalMs: number;
  timezone: string;
  params: Record<string, unknown>;
  priority: number;
  targetAgentId: string;
  model: string;
  modelTier: string;
  pick: ModelPick;
}

/** JSON with sorted object keys, so key order never counts as a change. */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
        )
      : item,
  );
}

/**
 * The operator fields of a managed schedule that differ from the stored row.
 * Cron and interval travel as a pair: the one in use, and null for the other.
 */
function managedScheduleChanges(
  schedule: ScheduledTask,
  draft: ScheduleOperatorDraft,
): Record<string, unknown> {
  const changes: Record<string, unknown> = {};
  const storedType = schedule.cronExpression ? "cron" : "interval";
  if (draft.scheduleType === "cron") {
    if (storedType !== "cron" || draft.cronExpression !== schedule.cronExpression) {
      changes.cronExpression = draft.cronExpression;
      changes.intervalMs = null;
    }
  } else if (storedType !== "interval" || draft.intervalMs !== schedule.intervalMs) {
    changes.intervalMs = draft.intervalMs;
    changes.cronExpression = null;
  }
  if (draft.timezone !== schedule.timezone) changes.timezone = draft.timezone;
  if (stableJson(draft.params) !== stableJson(schedule.params ?? {})) changes.params = draft.params;
  if (draft.priority !== schedule.priority) changes.priority = draft.priority;
  if ((draft.targetAgentId || null) !== (schedule.targetAgentId ?? null)) {
    changes.targetAgentId = draft.targetAgentId || null;
  }
  if ((draft.model || null) !== (schedule.model ?? null)) changes.model = draft.model || null;
  if ((draft.modelTier || null) !== (schedule.modelTier ?? null)) {
    changes.modelTier = draft.modelTier || null;
  }
  Object.assign(
    changes,
    modelPickPatch(
      { profile: schedule.profile ?? "", modelGroup: schedule.modelGroup ?? "" },
      draft.pick,
    ),
  );
  return changes;
}

/** The target of a managed schedule. The extension owns it, so the dialog only shows it. */
function ReadOnlyScheduleTarget({ schedule }: { schedule: ScheduledTask }) {
  const id = useId();
  const { data: workflows } = useWorkflows();
  const targetType = schedule.targetType ?? "agent-task";
  const workflowName =
    workflows?.find((workflow) => workflow.id === schedule.workflowId)?.name ??
    schedule.workflowId ??
    "";
  const typeLabel =
    targetType === "workflow" ? "Workflow" : targetType === "script" ? "Script" : "Agent Task";
  return (
    <div className="space-y-4" data-testid="managed-schedule-target">
      <div className="space-y-2">
        <Label htmlFor={`${id}-type`}>Execution Type</Label>
        <Input id={`${id}-type`} value={typeLabel} readOnly className="text-muted-foreground" />
      </div>
      {targetType === "agent-task" && (
        <div className="space-y-2">
          <Label htmlFor={`${id}-template`}>Task Template</Label>
          <Textarea
            id={`${id}-template`}
            value={schedule.taskTemplate ?? ""}
            readOnly
            rows={4}
            className="font-mono text-xs text-muted-foreground"
          />
        </div>
      )}
      {targetType === "workflow" && (
        <div className="space-y-2">
          <Label htmlFor={`${id}-workflow`}>Workflow</Label>
          <Input
            id={`${id}-workflow`}
            value={workflowName}
            readOnly
            className="text-muted-foreground"
          />
        </div>
      )}
      {targetType === "script" && (
        <>
          <div className="space-y-2">
            <Label htmlFor={`${id}-script`}>Script</Label>
            <Input
              id={`${id}-script`}
              value={schedule.scriptName ?? ""}
              readOnly
              className="font-mono text-muted-foreground"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${id}-args`}>Script Args (JSON)</Label>
            <Textarea
              id={`${id}-args`}
              value={schedule.scriptArgs ? JSON.stringify(schedule.scriptArgs, null, 2) : ""}
              readOnly
              rows={4}
              className="font-mono text-xs text-muted-foreground"
            />
          </div>
        </>
      )}
    </div>
  );
}
