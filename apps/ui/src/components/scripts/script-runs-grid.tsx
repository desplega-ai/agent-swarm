import type { ColDef, RowClickedEvent } from "ag-grid-community";
import { useCallback, useMemo } from "react";
import { useNavigate } from "react-router-dom";
import type { ScriptRunListItem, ScriptRunStatus } from "@/api/types";
import { AgentLink } from "@/components/shared/agent-link";
import { DataGrid } from "@/components/shared/data-grid";
import { MobileList, MobileListRow } from "@/components/shared/mobile-list";
import { StatusBadge } from "@/components/shared/status-badge";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useIsPhone } from "@/hooks/use-mobile";
import { readStringParam, useUrlSearchState } from "@/hooks/use-url-search-state";
import { scriptRunOriginLabel } from "@/lib/script-run-origin";
import { formatElapsed, formatSmartTime } from "@/lib/utils";

const STATUS_OPTIONS: Array<ScriptRunStatus | "all"> = [
  "all",
  "running",
  "paused",
  "completed",
  "failed",
  "cancelled",
  "aborted_limit",
];

function sentenceCase(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function formatDuration(startedAt: string, finishedAt?: string): string {
  if (!finishedAt) return "—";
  return formatElapsed(startedAt, finishedAt);
}

interface ScriptRunsGridProps {
  rows: ScriptRunListItem[];
  loading: boolean;
  /** Hide the script-name column (per-script Runs tab already scopes by name). */
  hideNameColumn?: boolean;
  /** URL search-param key backing the status filter (default `status`). */
  statusParamKey?: string;
  /** Forwarded to DataGrid — keeps the grid page index in the URL. */
  paginationQueryKey?: string;
  /** Skip the built-in status-filter row — the page renders
   * <ScriptRunsStatusFilter> in its own toolbar instead. */
  hideToolbar?: boolean;
  /** Runs of one durable object: a Method column replaces Run ID, Type and Agent. */
  objectRuns?: boolean;
}

/**
 * Standalone status filter for script runs. Reads/writes the same URL param
 * the grid filters by, so a page can mount it in a shared toolbar away from
 * the grid (e.g. the /scripts tabs row) with zero prop plumbing.
 */
export function ScriptRunsStatusFilter({
  statusParamKey = "status",
  paginationQueryKey,
}: {
  statusParamKey?: string;
  paginationQueryKey?: string;
}) {
  const { searchParams, setParam } = useUrlSearchState();
  const statusParam = readStringParam(searchParams, statusParamKey, "all");
  const statusFilter = STATUS_OPTIONS.includes(statusParam as ScriptRunStatus | "all")
    ? (statusParam as ScriptRunStatus | "all")
    : "all";

  const setStatusFilter = useCallback(
    (value: string) =>
      setParam(statusParamKey, value, {
        defaultValue: "all",
        reset: paginationQueryKey ? [`${paginationQueryKey}Page`] : [],
      }),
    [paginationQueryKey, setParam, statusParamKey],
  );

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Select value={statusFilter} onValueChange={setStatusFilter}>
        <SelectTrigger className="w-[170px]">
          <SelectValue placeholder="Status" />
        </SelectTrigger>
        <SelectContent>
          {STATUS_OPTIONS.map((status) => (
            <SelectItem key={status} value={status}>
              {status === "all" ? "All statuses" : sentenceCase(status.replace("_", " "))}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {statusFilter !== "all" && (
        <Button variant="ghost" size="sm" onClick={() => setStatusFilter("all")}>
          Clear filters
        </Button>
      )}
    </div>
  );
}

/**
 * Reusable script-runs list: status filter toolbar + DataGrid.
 * Used by the global Runs tab on /scripts and the per-script Runs tab
 * on /scripts/:id. Row click navigates to /script-runs/:id.
 */
export function ScriptRunsGrid({
  rows,
  loading,
  hideNameColumn = false,
  statusParamKey = "status",
  paginationQueryKey,
  hideToolbar = false,
  objectRuns = false,
}: ScriptRunsGridProps) {
  const navigate = useNavigate();
  const isPhone = useIsPhone();
  const { searchParams } = useUrlSearchState();
  const statusParam = readStringParam(searchParams, statusParamKey, "all");
  const statusFilter = STATUS_OPTIONS.includes(statusParam as ScriptRunStatus | "all")
    ? (statusParam as ScriptRunStatus | "all")
    : "all";

  const filteredRows = useMemo(
    () => (statusFilter === "all" ? rows : rows.filter((r) => r.status === statusFilter)),
    [rows, statusFilter],
  );

  const columns = useMemo<ColDef<ScriptRunListItem>[]>(() => {
    const nameColumn: ColDef<ScriptRunListItem> = {
      field: "scriptName",
      headerName: "Name",
      minWidth: 200,
      flex: 1,
      cellRenderer: (params: { value?: string }) => (
        <span className="truncate font-medium">{params.value || "One-off script"}</span>
      ),
    };
    const baseColumns: ColDef<ScriptRunListItem>[] = [
      {
        field: "id",
        headerName: "Run ID",
        width: 170,
        cellRenderer: (params: { value?: string }) =>
          params.value ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="block truncate font-mono text-xs text-muted-foreground">
                  {params.value}
                </span>
              </TooltipTrigger>
              <TooltipContent className="font-mono text-xs">{params.value}</TooltipContent>
            </Tooltip>
          ) : null,
      },
      {
        field: "kind",
        headerName: "Type",
        width: 150,
        valueGetter: (params) => (params.data ? scriptRunOriginLabel(params.data) : ""),
      },
      {
        field: "status",
        headerName: "Status",
        width: 150,
        cellRenderer: (params: { value?: ScriptRunStatus }) =>
          params.value ? <StatusBadge status={params.value} /> : null,
      },
      {
        field: "agentId",
        headerName: "Agent",
        width: 230,
        cellRenderer: (params: { value?: string }) =>
          params.value ? (
            <AgentLink
              agentId={params.value}
              className="font-sans"
              onClick={(e) => e.stopPropagation()}
            />
          ) : (
            <span className="text-xs text-muted-foreground">—</span>
          ),
      },
      {
        field: "startedAt",
        headerName: "Started",
        width: 150,
        valueFormatter: (params) => (params.value ? formatSmartTime(params.value) : ""),
      },
      {
        headerName: "Duration",
        width: 120,
        cellClass: "font-mono tabular-nums",
        valueGetter: (params) =>
          params.data ? formatDuration(params.data.startedAt, params.data.finishedAt) : "—",
      },
      {
        field: "error",
        headerName: "Error",
        flex: 1,
        minWidth: 220,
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
    ];
    if (objectRuns) {
      const methodColumn: ColDef<ScriptRunListItem> = {
        field: "objectMethod",
        headerName: "Method",
        minWidth: 120,
        flex: 1,
        cellRenderer: (params: { value?: string }) => (
          <span className="truncate font-mono text-sm">
            {params.value ? `${params.value}()` : ""}
          </span>
        ),
      };
      // Narrower widths: this grid shares the row with the object's state.
      const widths: Record<string, Partial<ColDef<ScriptRunListItem>>> = {
        status: { width: 140 },
        startedAt: { width: 110 },
        Duration: { width: 100 },
        error: { minWidth: 120 },
      };
      return [
        methodColumn,
        ...baseColumns
          .map((column) => ({ column, key: column.field ?? column.headerName ?? "" }))
          .filter(({ key }) => key in widths)
          .map(({ column, key }) => ({ ...column, ...widths[key] })),
      ];
    }
    return hideNameColumn ? baseColumns : [nameColumn, ...baseColumns];
  }, [hideNameColumn, objectRuns]);

  const onRowClicked = useCallback(
    (event: RowClickedEvent<ScriptRunListItem>) => {
      // Don't hijack clicks on interactive cell content (e.g. the agent link) —
      // AG Grid's native row listener fires before React's stopPropagation, so
      // guard on the click target instead.
      const target = event.event?.target as HTMLElement | null;
      if (target?.closest("a, button")) return;
      if (event.data) void navigate(`/script-runs/${event.data.id}`);
    },
    [navigate],
  );

  return (
    <>
      {!hideToolbar && (
        <ScriptRunsStatusFilter
          statusParamKey={statusParamKey}
          paginationQueryKey={paginationQueryKey}
        />
      )}
      {isPhone ? (
        // Phone rows instead of a clipped grid.
        // Title = script name (or run id), status on the title line, the
        // facts that the grid spreads over 7 columns on one meta line.
        <MobileList
          label="Script runs"
          loading={loading}
          emptyMessage="No script runs"
          // The page scrolls on a phone: no scroll box inside it.
          className="flex-none overflow-visible"
        >
          {filteredRows.map((run) => (
            <MobileListRow
              key={run.id}
              to={`/script-runs/${run.id}`}
              title={
                objectRuns ? (
                  <span className="font-mono text-sm">{run.objectMethod ?? "?"}()</span>
                ) : hideNameColumn ? (
                  <span className="font-mono text-xs">{run.id.slice(0, 8)}</span>
                ) : (
                  run.scriptName || "One-off script"
                )
              }
              titleLines={1}
              status={<StatusBadge status={run.status} />}
              meta={[
                scriptRunOriginLabel(run),
                formatSmartTime(run.startedAt),
                run.finishedAt ? (
                  <span key="duration" className="font-mono tabular-nums">
                    {formatDuration(run.startedAt, run.finishedAt)}
                  </span>
                ) : null,
                run.error ? (
                  <span key="err" className="text-status-error-strong">
                    {run.error}
                  </span>
                ) : null,
              ]}
            />
          ))}
        </MobileList>
      ) : (
        <DataGrid
          rowData={filteredRows}
          columnDefs={columns}
          onRowClicked={onRowClicked}
          loading={loading}
          emptyMessage="No script runs"
          paginationQueryKey={paginationQueryKey}
        />
      )}
    </>
  );
}
