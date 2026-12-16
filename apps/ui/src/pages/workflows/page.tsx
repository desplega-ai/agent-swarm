import type { ColDef, ICellRendererParams, RowClickedEvent } from "ag-grid-community";
import { Star, Workflow as WorkflowIcon } from "lucide-react";
import { useCallback, useMemo } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { ALL_WORKFLOW_RUNS_PER_WORKFLOW } from "@/api/client";
import { useAgents } from "@/api/hooks/use-agents";
import { useFavoriteToggle } from "@/api/hooks/use-favorites";
import { useFeatureGate } from "@/api/hooks/use-feature-gate";
import { useWorkflowsSavings } from "@/api/hooks/use-savings";
import { useAllWorkflowRuns, useUpdateWorkflow, useWorkflows } from "@/api/hooks/use-workflows";
import type {
  SavingsJobRow,
  WorkflowRunStatus,
  WorkflowRunSummary,
  WorkflowSummary,
} from "@/api/types";
import { useStatusContext } from "@/app/status-context";
import { findAutomation, NeedsSetupBadge } from "@/components/automations/needs-setup-badge";
import { DataGridColumnsMenu } from "@/components/shared/columns-menu";
import { DataGrid, HIDE_WHEN_COMPACT, useDataGridColumns } from "@/components/shared/data-grid";
import { EmptyState } from "@/components/shared/empty-state";
import { FavoriteButton } from "@/components/shared/favorite-button";
import { FAVORITE_COLUMN } from "@/components/shared/favorite-column";
import { ListFilterBar } from "@/components/shared/list-filter-bar";
import { MobileList, MobileListRow } from "@/components/shared/mobile-list";
import { StatusBadge } from "@/components/shared/status-badge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { SearchableSelect } from "@/components/ui/searchable-select";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useIsMobile } from "@/hooks/use-mobile";
import { readBooleanParam, readStringParam, useUrlSearchState } from "@/hooks/use-url-search-state";
import { automationErrorText, isAutomationSetupError } from "@/lib/automation-setup";
import { isRowNavigationSuppressed } from "@/lib/grid-row-click";
import { matchesSearchTerms, searchText } from "@/lib/list-search";
import { cn, formatElapsed, formatSmartTime } from "@/lib/utils";
import { formatUsd } from "@/pages/usage/usage-format";
import { ManagedByBadge } from "../../components/shared/managed-by-badge";
import { MANAGED_ASSETS_MIN_VERSION } from "../../lib/managed-assets";

function formatDuration(startedAt: string, finishedAt?: string): string {
  if (!finishedAt) return "—";
  return formatElapsed(startedAt, finishedAt);
}

const ENABLED_FILTERS = ["all", "enabled", "disabled"] as const;

export default function WorkflowsPage() {
  const navigate = useNavigate();
  const { searchParams, setParam, setParams } = useUrlSearchState();
  const activeTab =
    readStringParam(searchParams, "tab", "workflows") === "runs" ? "runs" : "workflows";
  const search = readStringParam(searchParams, "search");
  const enabledParam = readStringParam(searchParams, "enabled", "all");
  const enabledFilter = ENABLED_FILTERS.includes(enabledParam as (typeof ENABLED_FILTERS)[number])
    ? (enabledParam as (typeof ENABLED_FILTERS)[number])
    : "all";
  const creatorFilter = readStringParam(searchParams, "creator", "all");
  const favoritesOnly = readBooleanParam(searchParams, "favorites");
  const statusFilter = readStringParam(searchParams, "runStatus", "all");
  const workflowFilter = readStringParam(searchParams, "workflow", "all");

  const { data: workflows, isLoading: wfLoading } = useWorkflows();
  const { data: savings } = useWorkflowsSavings();
  // One request for the whole list, joined by workflow id.
  const savingsById = useMemo(() => {
    const m = new Map<string, SavingsJobRow>();
    if (savings?.valid)
      for (const row of savings.rows) if (row.workflowId) m.set(row.workflowId, row);
    return m;
  }, [savings]);
  const { data: status } = useStatusContext();
  const { data: agents } = useAgents();
  const { data: allRunsData, isLoading: runsLoading } = useAllWorkflowRuns({
    enabled: activeTab === "runs",
  });
  const allRuns = allRunsData?.runs;
  const updateWorkflow = useUpdateWorkflow();
  const favoriteToggle = useFavoriteToggle("workflow");
  const showOwnership = useFeatureGate(MANAGED_ASSETS_MIN_VERSION).supported;
  const workflowRows = useMemo(() => {
    return [...(workflows ?? [])].sort((a, b) => {
      if (a.favorite !== b.favorite) return a.favorite ? -1 : 1;
      return new Date(b.lastUpdatedAt).getTime() - new Date(a.lastUpdatedAt).getTime();
    });
  }, [workflows]);
  const filteredWorkflowRows = useMemo(
    () =>
      workflowRows.filter((workflow) => {
        if (enabledFilter === "enabled" && !workflow.enabled) return false;
        if (enabledFilter === "disabled" && workflow.enabled) return false;
        if (creatorFilter !== "all" && workflow.createdByAgentId !== creatorFilter) return false;
        if (favoritesOnly && !workflow.favorite) return false;
        // One search for both widths, so a phone finds the same rows as the grid.
        if (search.trim()) {
          return matchesSearchTerms(searchText([workflow.name, workflow.description]), search);
        }
        return true;
      }),
    [creatorFilter, enabledFilter, favoritesOnly, search, workflowRows],
  );
  const isMobile = useIsMobile();
  const needsSetup = useCallback(
    (workflow: WorkflowSummary) =>
      findAutomation(status?.automations, "workflow", workflow.key, workflow.name)?.state ===
      "needs_setup",
    [status?.automations],
  );
  // The Setup column only earns its 190px when some workflow needs setup.
  const anyNeedsSetup = useMemo(() => workflowRows.some(needsSetup), [needsSetup, workflowRows]);

  const workflowMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const w of workflows ?? []) m.set(w.id, w.name);
    return m;
  }, [workflows]);

  const handleToggleEnabled = useCallback(
    (workflow: WorkflowSummary, enabled: boolean) => {
      updateWorkflow.mutate(
        { id: workflow.id, data: { enabled } },
        // The switch stays put on a refusal, so say why (for example a fork caller lock).
        {
          onError: (error) => toast.error(automationErrorText(error.message, "workflow")),
        },
      );
    },
    [updateWorkflow],
  );

  // Workflows tab columns
  const gridColumns = useDataGridColumns("workflows");
  const runGridColumns = useDataGridColumns("workflow-runs");
  const workflowColumns = useMemo<ColDef<WorkflowSummary>[]>(
    () => [
      {
        ...FAVORITE_COLUMN,
        cellRenderer: (params: ICellRendererParams<WorkflowSummary>) => {
          const workflow = params.data;
          if (!workflow) return null;
          return (
            <FavoriteButton
              favorite={workflow.favorite}
              disabled={
                favoriteToggle.isPending && favoriteToggle.variables?.itemId === workflow.id
              }
              onToggle={() =>
                favoriteToggle.mutate({
                  itemId: workflow.id,
                  favorite: !workflow.favorite,
                })
              }
            />
          );
        },
      },
      {
        field: "name",
        headerName: "Name",
        flex: 1,
        minWidth: 200,
        cellRenderer: (params: ICellRendererParams<WorkflowSummary>) => (
          <span className="flex min-w-0 items-center gap-2">
            <span className="max-w-full shrink-0 truncate font-semibold" title={params.value}>
              {params.value}
            </span>
            {showOwnership && <ManagedByBadge managedBy={params.data?.managedBy} />}
          </span>
        ),
      },
      {
        field: "description",
        headerName: "Description",
        context: HIDE_WHEN_COMPACT,
        flex: 1,
        minWidth: 200,
        cellRenderer: (params: { value?: string }) => (
          <span className="text-muted-foreground truncate">{params.value || "—"}</span>
        ),
      },
      ...(anyNeedsSetup
        ? [
            {
              colId: "setup",
              headerName: "Setup",
              context: HIDE_WHEN_COMPACT,
              width: 190,
              minWidth: 190,
              cellRenderer: (params: ICellRendererParams<WorkflowSummary>) => {
                const workflow = params.data;
                if (!workflow) return null;
                return (
                  <NeedsSetupBadge
                    automation={findAutomation(
                      status?.automations,
                      "workflow",
                      workflow.key,
                      workflow.name,
                    )}
                  />
                );
              },
            } satisfies ColDef<WorkflowSummary>,
          ]
        : []),
      {
        colId: "nodes",
        headerName: "Nodes",
        context: HIDE_WHEN_COMPACT,
        width: 100,
        valueGetter: (params) => params.data?.nodeCount ?? 0,
      },
      {
        colId: "saved30d",
        headerName: "Saved (30d)",
        context: HIDE_WHEN_COMPACT,
        width: 130,
        // Sorts by the p50; workflows without a saving sort below every amount.
        valueGetter: (params) =>
          params.data ? (savingsById.get(params.data.id)?.savingUsd.p50 ?? null) : null,
        cellRenderer: (params: ICellRendererParams<WorkflowSummary>) => {
          const row = params.data ? savingsById.get(params.data.id) : undefined;
          if (!row) return <span className="text-muted-foreground">—</span>;
          const range = `${formatUsd(row.savingUsd.p10)} to ${formatUsd(row.savingUsd.p90)} (80% range), ${row.substitutedRuns.toLocaleString("en-US")} of ${row.runs.toLocaleString("en-US")} runs${row.capApplied ? ", capped at 24 a day" : ""}${row.enabledOnlyRule ? ", only runs with an effect count" : ""}`;
          return (
            <span className="font-mono tabular-nums" title={range}>
              {formatUsd(row.savingUsd.p50)}
            </span>
          );
        },
      },
      {
        field: "enabled",
        headerName: "Enabled",
        width: 100,
        cellRenderer: (params: ICellRendererParams<WorkflowSummary>) => {
          const wf = params.data;
          if (!wf) return null;
          return (
            <div onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
              <Switch
                size="sm"
                checked={wf.enabled}
                onCheckedChange={(checked) => handleToggleEnabled(wf, checked)}
              />
            </div>
          );
        },
      },
      {
        field: "createdAt",
        headerName: "Created",
        context: HIDE_WHEN_COMPACT,
        width: 150,
        valueFormatter: (params) => (params.value ? formatSmartTime(params.value) : ""),
      },
    ],
    [
      anyNeedsSetup,
      favoriteToggle,
      handleToggleEnabled,
      savingsById,
      showOwnership,
      status?.automations,
    ],
  );

  const onWorkflowRowClicked = useCallback(
    (event: RowClickedEvent<WorkflowSummary>) => {
      if (isRowNavigationSuppressed(event.event?.target)) return;
      if (event.data) void navigate(`/workflows/${event.data.id}`);
    },
    [navigate],
  );

  // Runs tab - filtered data
  const filteredRuns = useMemo(() => {
    if (!allRuns) return [];
    return allRuns.filter((r) => {
      if (statusFilter !== "all" && r.status !== statusFilter) return false;
      if (workflowFilter !== "all" && r.workflowId !== workflowFilter) return false;
      return true;
    });
  }, [allRuns, statusFilter, workflowFilter]);

  const runColumns = useMemo<ColDef<WorkflowRunSummary>[]>(
    () => [
      {
        headerName: "Workflow",
        width: 200,
        valueGetter: (params) =>
          params.data ? (workflowMap.get(params.data.workflowId) ?? "Unknown") : "",
        cellRenderer: (params: { value: string }) => (
          <span className="font-semibold">{params.value}</span>
        ),
      },
      {
        field: "status",
        headerName: "Status",
        width: 130,
        cellRenderer: (params: { value: WorkflowRunStatus; data?: WorkflowRunSummary }) =>
          isAutomationSetupError(params.data?.error) ? (
            <Badge
              variant="outline"
              size="tag"
              className="border-status-pending/30 text-status-pending-strong"
            >
              Needs setup
            </Badge>
          ) : (
            <StatusBadge status={params.value} />
          ),
      },
      {
        field: "startedAt",
        headerName: "Started",
        width: 150,
        valueFormatter: (params) => (params.value ? formatSmartTime(params.value) : ""),
      },
      {
        colId: "duration",
        headerName: "Duration",
        context: HIDE_WHEN_COMPACT,
        width: 120,
        valueGetter: (params) =>
          params.data ? formatDuration(params.data.startedAt, params.data.finishedAt) : "—",
      },
      {
        field: "error",
        headerName: "Error",
        context: HIDE_WHEN_COMPACT,
        flex: 1,
        cellRenderer: (params: { value?: string }) =>
          params.value ? (
            <span className="text-status-error-strong truncate text-xs">{params.value}</span>
          ) : null,
      },
    ],
    [workflowMap],
  );

  const onRunRowClicked = useCallback(
    (event: RowClickedEvent<WorkflowRunSummary>) => {
      if (event.data) void navigate(`/workflow-runs/${event.data.id}`);
    },
    [navigate],
  );

  const isEmpty = !wfLoading && workflowRows.length === 0;
  const hasActiveWorkflowFilters =
    search !== "" || enabledFilter !== "all" || creatorFilter !== "all" || favoritesOnly;

  const clearWorkflowFilters = useCallback(() => {
    setParams(
      { search: "", enabled: "all", creator: "all", favorites: "" },
      {
        defaultValues: { enabled: "all", creator: "all" },
        replace: false,
        reset: ["workflowsPage"],
      },
    );
  }, [setParams]);

  if (isEmpty) {
    return (
      <div className="flex flex-col flex-1 min-h-0 gap-4">
        <PageHeader title="Workflows" />
        <EmptyState
          icon={WorkflowIcon}
          title="No workflows configured"
          description="Workflows chain agent tasks, scripts, and triggers into repeatable runs."
          entity="workflow"
          fullPage
        />
      </div>
    );
  }

  return (
    <div className="flex flex-col flex-1 min-h-0 gap-4">
      <PageHeader title="Workflows" />

      <Tabs
        value={activeTab}
        onValueChange={(value) => setParam("tab", value, { defaultValue: "workflows" })}
        className="flex flex-col flex-1 min-h-0"
      >
        {/* Shared toolbar (People pattern): the active tab's filters on the
            left, tabs pinned to the right. */}
        <div className="flex flex-wrap items-center gap-3">
          {activeTab === "workflows" ? (
            <div className="flex-1 min-w-0">
              <ListFilterBar
                searchValue={search}
                onSearchChange={(value) =>
                  setParam("search", value, {
                    replace: false,
                    reset: ["workflowsPage"],
                  })
                }
                searchPlaceholder="Search workflows…"
                hasActiveFilters={hasActiveWorkflowFilters}
                onClear={clearWorkflowFilters}
              >
                <Select
                  value={enabledFilter}
                  onValueChange={(value) =>
                    setParam("enabled", value, {
                      defaultValue: "all",
                      replace: false,
                      reset: ["workflowsPage"],
                    })
                  }
                >
                  <SelectTrigger className="w-[150px]">
                    <SelectValue placeholder="Enabled" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All states</SelectItem>
                    <SelectItem value="enabled">Enabled</SelectItem>
                    <SelectItem value="disabled">Disabled</SelectItem>
                  </SelectContent>
                </Select>
                <SearchableSelect
                  value={creatorFilter}
                  onChange={(value) =>
                    setParam("creator", value, {
                      defaultValue: "all",
                      replace: false,
                      reset: ["workflowsPage"],
                    })
                  }
                  triggerClassName="w-[200px]"
                  placeholder="Creator agent"
                  searchPlaceholder="Search creator agents…"
                  options={[
                    { value: "all", label: "All creator agents" },
                    ...(agents ?? []).map((agent) => ({
                      value: agent.id,
                      label: agent.name,
                    })),
                  ]}
                />
                <Select
                  value={favoritesOnly ? "favorites" : "all"}
                  onValueChange={(value) =>
                    setParam("favorites", value === "favorites" ? "true" : "", {
                      replace: false,
                      reset: ["workflowsPage"],
                    })
                  }
                >
                  <SelectTrigger className="w-[150px]">
                    <SelectValue placeholder="Favorites" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All workflows</SelectItem>
                    <SelectItem value="favorites">Favorites only</SelectItem>
                  </SelectContent>
                </Select>
              </ListFilterBar>
            </div>
          ) : (
            <div className="flex flex-1 min-w-0 items-center gap-2 flex-wrap">
              <Select
                value={statusFilter}
                onValueChange={(value) =>
                  setParam("runStatus", value, {
                    defaultValue: "all",
                    reset: ["workflowRunsPage"],
                  })
                }
              >
                <SelectTrigger className="w-[140px]">
                  <SelectValue placeholder="Status" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All statuses</SelectItem>
                  <SelectItem value="running">Running</SelectItem>
                  <SelectItem value="waiting">Waiting</SelectItem>
                  <SelectItem value="completed">Completed</SelectItem>
                  <SelectItem value="failed">Failed</SelectItem>
                  <SelectItem value="skipped">Skipped</SelectItem>
                </SelectContent>
              </Select>
              <Select
                value={workflowFilter}
                onValueChange={(value) =>
                  setParam("workflow", value, {
                    defaultValue: "all",
                    reset: ["workflowRunsPage"],
                  })
                }
              >
                <SelectTrigger className="w-[200px]">
                  <SelectValue placeholder="Workflow" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All workflows</SelectItem>
                  {workflows?.map((w) => (
                    <SelectItem key={w.id} value={w.id}>
                      {w.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {(statusFilter !== "all" || workflowFilter !== "all") && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() =>
                    setParams(
                      { runStatus: "all", workflow: "all" },
                      {
                        defaultValues: { runStatus: "all", workflow: "all" },
                        reset: ["workflowRunsPage"],
                      },
                    )
                  }
                >
                  Clear filters
                </Button>
              )}
            </div>
          )}
          {isMobile ? null : (
            <div className="ml-auto">
              <DataGridColumnsMenu
                state={activeTab === "workflows" ? gridColumns : runGridColumns}
              />
            </div>
          )}
          <TabsList className={cn("shrink-0", isMobile && "ml-auto")}>
            <TabsTrigger value="workflows">Workflows</TabsTrigger>
            <TabsTrigger value="runs">Runs</TabsTrigger>
          </TabsList>
        </div>

        <TabsContent value="workflows" className="flex flex-col flex-1 min-h-0 mt-2 gap-3">
          {isMobile ? (
            <MobileList
              label="Workflows"
              loading={wfLoading}
              emptyMessage="No workflows match the current filters"
            >
              {filteredWorkflowRows.map((workflow) => (
                <MobileListRow
                  key={workflow.id}
                  to={`/workflows/${workflow.id}`}
                  title={
                    <>
                      {workflow.favorite ? (
                        <Star
                          className="mr-1 inline size-3 -translate-y-px fill-current text-muted-foreground"
                          role="img"
                          aria-label="Favorite"
                        />
                      ) : null}
                      {workflow.name}
                    </>
                  }
                  status={
                    !workflow.enabled ? (
                      <Badge variant="outline" size="tag">
                        Disabled
                      </Badge>
                    ) : needsSetup(workflow) ? (
                      <Badge
                        variant="outline"
                        size="tag"
                        className="border-status-pending/30 text-status-pending-strong"
                      >
                        Needs setup
                      </Badge>
                    ) : null
                  }
                  meta={[
                    workflow.description,
                    `${workflow.nodeCount ?? 0} ${workflow.nodeCount === 1 ? "node" : "nodes"}`,
                    showOwnership && workflow.managedBy ? (
                      <ManagedByBadge key="managed" managedBy={workflow.managedBy} asLink={false} />
                    ) : null,
                  ]}
                />
              ))}
            </MobileList>
          ) : (
            <DataGrid
              rowData={filteredWorkflowRows}
              columnDefs={workflowColumns}
              columns={gridColumns}
              onRowClicked={onWorkflowRowClicked}
              loading={wfLoading}
              emptyMessage="No workflows match the current filters"
              paginationQueryKey="workflows"
            />
          )}
        </TabsContent>

        <TabsContent value="runs" className="flex flex-col flex-1 min-h-0 mt-2 gap-3">
          {allRunsData?.capped && (
            <p className="text-xs text-muted-foreground">
              Showing the latest {ALL_WORKFLOW_RUNS_PER_WORKFLOW} runs of each workflow. Open a
              workflow for its full run history.
            </p>
          )}
          {isMobile ? (
            <MobileList label="Workflow runs" loading={runsLoading} emptyMessage="No workflow runs">
              {filteredRuns.map((run) => (
                <MobileListRow
                  key={run.id}
                  to={`/workflow-runs/${run.id}`}
                  live={run.status === "running"}
                  title={workflowMap.get(run.workflowId) ?? "Unknown"}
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
                    run.startedAt ? formatSmartTime(run.startedAt) : null,
                    run.finishedAt ? formatDuration(run.startedAt, run.finishedAt) : null,
                  ]}
                />
              ))}
            </MobileList>
          ) : (
            <DataGrid
              rowData={filteredRuns}
              columnDefs={runColumns}
              columns={runGridColumns}
              onRowClicked={onRunRowClicked}
              loading={runsLoading}
              emptyMessage="No workflow runs"
              paginationQueryKey="workflowRuns"
            />
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}
