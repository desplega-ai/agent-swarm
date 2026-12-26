import type { ColDef, ICellRendererParams, RowClickedEvent } from "ag-grid-community";
import { useCallback, useMemo } from "react";
import { useNavigate } from "react-router-dom";

import type {
  SkillUsageAgentRow,
  SkillUsageSummary,
  SkillUsageUnusedRow,
  SkillUsageWindow,
} from "@/api/types";
import { DataGrid } from "@/components/shared/data-grid";
import { harnessLabel } from "@/components/shared/harness-cell";
import { Skeleton } from "@/components/ui/skeleton";
import { StatPanel } from "@/components/ui/stat-panel";
import { formatSmartTime } from "@/lib/utils";
import {
  compareIsoNullsLast,
  DailyUsageChart,
  formatCount,
  formatLocalDateTime,
  formatPercent,
  RankedCountCard,
  SKILL_SCOPE_LABEL,
} from "./usage-shared";

const WINDOW_LABEL: Record<SkillUsageWindow, string> = {
  "7d": "last 7 days",
  "30d": "last 30 days",
  all: "since tracking began",
};

function LastUsedCell({ value }: { value: string | null | undefined }) {
  if (!value) return <span className="text-muted-foreground">Never</span>;
  return <span title={formatLocalDateTime(value)}>{formatSmartTime(value)}</span>;
}

export function AdoptionView({
  summary,
  isLoading,
  window,
}: {
  summary: SkillUsageSummary | undefined;
  isLoading: boolean;
  window: SkillUsageWindow;
}) {
  const navigate = useNavigate();

  const agentColumns = useMemo<ColDef<SkillUsageAgentRow>[]>(
    () => [
      {
        field: "agentName",
        headerName: "Agent",
        flex: 1,
        minWidth: 160,
        cellRenderer: (params: ICellRendererParams<SkillUsageAgentRow>) => (
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <span className="truncate font-medium">{params.value}</span>
            {params.data?.isLead ? <span className="text-muted-foreground">Lead</span> : null}
          </span>
        ),
      },
      {
        colId: "adoption",
        headerName: "Installed skills used",
        width: 170,
        valueGetter: (params) =>
          params.data && params.data.installed > 0
            ? params.data.installedUsed / params.data.installed
            : 0,
        cellRenderer: (params: ICellRendererParams<SkillUsageAgentRow>) =>
          params.data ? (
            <span className="font-mono text-xs tabular-nums">
              {params.data.installedUsed} of {params.data.installed}
            </span>
          ) : null,
      },
      {
        field: "skillsUsed",
        headerName: "Skills used",
        headerTooltip: "Includes skills that come with the harness",
        width: 120,
        type: "numericColumn",
        cellClass: "ag-right-aligned-cell font-mono tabular-nums",
      },
      {
        field: "invocations",
        headerName: "Loads",
        width: 100,
        type: "numericColumn",
        cellClass: "ag-right-aligned-cell font-mono tabular-nums",
        sort: "desc",
        valueFormatter: (params) => formatCount(params.value ?? 0),
      },
      {
        field: "lastInvokedAt",
        headerName: "Last used",
        width: 140,
        comparator: compareIsoNullsLast,
        cellRenderer: (params: ICellRendererParams<SkillUsageAgentRow>) => (
          <LastUsedCell value={params.value} />
        ),
      },
    ],
    [],
  );

  const unusedColumns = useMemo<ColDef<SkillUsageUnusedRow>[]>(
    () => [
      { field: "name", headerName: "Skill", flex: 1, minWidth: 180, cellClass: "font-medium" },
      {
        field: "scope",
        headerName: "Scope",
        width: 100,
        valueFormatter: (params) => SKILL_SCOPE_LABEL[params.value] ?? params.value ?? "",
      },
      {
        colId: "installedOn",
        headerName: "Installed on",
        width: 140,
        valueGetter: (params) =>
          params.data?.installedEverywhere
            ? Number.POSITIVE_INFINITY
            : params.data?.installedAgents,
        valueFormatter: (params) =>
          params.data?.installedEverywhere
            ? "All agents"
            : `${params.data?.installedAgents ?? 0} agent${params.data?.installedAgents === 1 ? "" : "s"}`,
      },
      {
        field: "invocationCount",
        headerName: "Loads ever",
        width: 110,
        type: "numericColumn",
        cellClass: "ag-right-aligned-cell font-mono tabular-nums",
      },
      {
        field: "lastInvokedAt",
        headerName: "Last used",
        width: 140,
        comparator: compareIsoNullsLast,
        cellRenderer: (params: ICellRendererParams<SkillUsageUnusedRow>) => (
          <LastUsedCell value={params.value} />
        ),
      },
    ],
    [],
  );

  const onAgentClicked = useCallback(
    (event: RowClickedEvent<SkillUsageAgentRow>) => {
      if (event.data) void navigate(`/agents/${event.data.agentId}`);
    },
    [navigate],
  );
  const onUnusedClicked = useCallback(
    (event: RowClickedEvent<SkillUsageUnusedRow>) => {
      if (event.data) void navigate(`/skills/${event.data.id}`);
    },
    [navigate],
  );

  if (isLoading && !summary) {
    return (
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-24" />
          ))}
        </div>
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }
  if (!summary) {
    return <p className="py-8 text-center text-sm text-muted-foreground">Could not load usage.</p>;
  }

  const { totals, taskAdoption } = summary;
  const activeAgents = summary.agents.filter((agent) => agent.invocations > 0).length;
  const windowLabel = WINDOW_LABEL[window];

  const topSkills = summary.bySkill.map((row) => ({
    key: row.skillId ?? `name:${row.skillName}`,
    name: row.skillName,
    href: row.skillId ? `/skills/${row.skillId}` : undefined,
    count: row.invocations,
    muted: !row.skillId,
    hint: row.skillId
      ? `${row.skillName}: ${formatCount(row.agents)} agent${row.agents === 1 ? "" : "s"}`
      : `${row.skillName}: comes with the harness, not the swarm`,
  }));
  const harnesses = summary.byHarness.map((row) => ({
    key: row.key,
    name: harnessLabel(row.key),
    count: row.invocations,
    muted: row.key === "unknown",
  }));

  return (
    <div className="flex flex-col gap-4 pb-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatPanel
          label="Skill loads"
          value={formatCount(totals.invocations)}
          detail={windowLabel}
          info="Each skill counts at most once per session."
        />
        <StatPanel
          label="Skills used"
          value={formatCount(totals.distinctSkills)}
          detail={`${formatCount(summary.unused.length)} installed and unused`}
          info="Includes skills that come with the harness."
        />
        <StatPanel
          label="Tasks with a skill"
          value={formatPercent(taskAdoption.tasksWithSkill, taskAdoption.tasks)}
          detail={`${formatCount(taskAdoption.tasksWithSkill)} of ${formatCount(taskAdoption.tasks)} started tasks`}
          info={
            taskAdoption.since
              ? `Tasks since ${formatLocalDateTime(taskAdoption.since)}, when tracking began.`
              : "No skill loads recorded yet."
          }
        />
        <StatPanel
          label="Agents using skills"
          value={formatCount(activeAgents)}
          detail={`of ${formatCount(summary.agents.length)} agents`}
          info="Offline agents that loaded no skill are not counted."
        />
      </div>

      {summary.trackingSince === null ? (
        <p className="text-sm text-muted-foreground">
          No skill loads recorded yet. A load is recorded each time a session reads a skill.
        </p>
      ) : null}

      {totals.invocations > 0 ? (
        <>
          <DailyUsageChart
            title="Skill loads per day"
            daily={summary.daily}
            since={summary.since ?? summary.trackingSince}
            showSkills
          />

          <div className="grid gap-4 lg:grid-cols-2">
            <RankedCountCard
              title="Top skills"
              nameLabel="Skill"
              countLabel="Loads"
              rows={topSkills}
            />
            <RankedCountCard
              title="By harness"
              nameLabel="Harness"
              countLabel="Loads"
              rows={harnesses}
            />
          </div>
        </>
      ) : null}

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-semibold">Adoption by agent</h2>
        <DataGrid
          rowData={summary.agents}
          columnDefs={agentColumns}
          onRowClicked={onAgentClicked}
          getRowId={(params) => params.data.agentId}
          domLayout="autoHeight"
          columnSizing="flex"
          pagination={false}
          emptyMessage="No agents"
        />
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-semibold">Installed and unused</h2>
        <DataGrid
          rowData={summary.unused}
          columnDefs={unusedColumns}
          onRowClicked={onUnusedClicked}
          getRowId={(params) => params.data.id}
          domLayout="autoHeight"
          columnSizing="flex"
          paginationQueryKey="unusedSkills"
          emptyMessage="Every installed skill was used in this period"
        />
      </section>
    </div>
  );
}
