import type { ColDef, ICellRendererParams, RowClickedEvent } from "ag-grid-community";
import { FolderTree, RefreshCw } from "lucide-react";
import { useCallback, useMemo } from "react";
import { useNavigate } from "react-router-dom";

import { useSkills, useSkillUsage, useSyncRemoteSkills } from "@/api/hooks";
import type { Skill } from "@/api/types";
import { DataGrid } from "@/components/shared/data-grid";
import { ManagedByBadge } from "@/components/shared/managed-by-badge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PageHeader } from "@/components/ui/page-header";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { readStringParam, useUrlSearchState } from "@/hooks/use-url-search-state";
import { isRowNavigationSuppressed } from "@/lib/grid-row-click";
import { formatSmartTime } from "@/lib/utils";
import { AdoptionView } from "./components/adoption-view";
import {
  compareIsoNullsLast,
  formatCount,
  formatLocalDateTime,
  readUsageWindow,
  SKILL_SCOPE_LABEL,
  SKILL_TYPE_LABEL,
  UsageWindowControl,
} from "./components/usage-shared";

/** A skill row plus its load count in the selected window. */
type SkillRow = Skill & { uses: number };

export default function SkillsPage() {
  const navigate = useNavigate();
  const { searchParams, setParam } = useUrlSearchState();
  const search = readStringParam(searchParams, "search");
  const typeFilter = readStringParam(searchParams, "type", "all");
  const scopeFilter = readStringParam(searchParams, "scope", "all");
  const usageFilter = readStringParam(searchParams, "usage", "all");
  const activeTab =
    readStringParam(searchParams, "tab", "skills") === "adoption" ? "adoption" : "skills";
  const usageWindow = readUsageWindow(searchParams);
  const syncRemote = useSyncRemoteSkills();

  const filters = useMemo(() => {
    const f: Record<string, string> = {};
    if (typeFilter !== "all") f.type = typeFilter;
    if (scopeFilter !== "all") f.scope = scopeFilter;
    return Object.keys(f).length > 0 ? f : undefined;
  }, [typeFilter, scopeFilter]);

  const { data, isLoading } = useSkills(filters);
  const { data: usage, isLoading: usageLoading } = useSkillUsage(usageWindow);

  const rows = useMemo<SkillRow[]>(() => {
    const uses = new Map<string, number>();
    for (const row of usage?.bySkill ?? []) {
      if (row.skillId) uses.set(row.skillId, row.invocations);
    }
    const all = (data?.skills ?? []).map((skill) => ({ ...skill, uses: uses.get(skill.id) ?? 0 }));
    if (usageFilter === "used") return all.filter((row) => row.uses > 0);
    if (usageFilter === "unused") return all.filter((row) => row.uses === 0);
    return all;
  }, [data, usage, usageFilter]);

  const columnDefs = useMemo<ColDef<SkillRow>[]>(
    () => [
      {
        field: "name",
        headerName: "Name",
        flex: 1,
        minWidth: 150,
        cellRenderer: (params: ICellRendererParams<SkillRow>) => (
          <span className="inline-flex min-w-0 items-center gap-1.5 font-medium">
            <span title={params.value} className="truncate">
              {params.value}
            </span>
            {params.data?.isComplex && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <FolderTree
                    className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                    aria-label="Has extra files"
                  />
                </TooltipTrigger>
                <TooltipContent side="right">Has extra files next to SKILL.md</TooltipContent>
              </Tooltip>
            )}
            <ManagedByBadge managedBy={params.data?.managedBy} />
          </span>
        ),
      },
      {
        field: "type",
        headerName: "Type",
        width: 100,
        valueFormatter: (params) => SKILL_TYPE_LABEL[params.value] ?? params.value ?? "",
      },
      {
        field: "scope",
        headerName: "Scope",
        width: 90,
        valueFormatter: (params) => SKILL_SCOPE_LABEL[params.value] ?? params.value ?? "",
      },
      {
        field: "systemDefault",
        headerName: "System",
        headerTooltip: "Comes with the swarm and is reset on each start",
        width: 90,
        // Without this the grid draws a checkbox for a boolean.
        cellDataType: false,
        cellRenderer: (params: ICellRendererParams<SkillRow>) =>
          params.value ? "Yes" : <span className="text-muted-foreground">No</span>,
      },
      {
        field: "description",
        headerName: "Description",
        flex: 2,
        minWidth: 150,
        cellRenderer: (params: ICellRendererParams<SkillRow>) => (
          <span title={params.value} className="truncate">
            {params.value}
          </span>
        ),
      },
      {
        field: "version",
        headerName: "Version",
        width: 96,
        type: "numericColumn",
        cellClass: "ag-right-aligned-cell font-mono tabular-nums",
      },
      {
        field: "isEnabled",
        headerName: "Status",
        width: 100,
        cellRenderer: (params: ICellRendererParams<SkillRow>) =>
          params.value ? (
            <span className="text-muted-foreground">Enabled</span>
          ) : (
            <Badge variant="outline" size="tag">
              Disabled
            </Badge>
          ),
      },
      {
        field: "uses",
        headerName: "Uses",
        headerTooltip: "How many sessions loaded the skill in this period",
        width: 100,
        type: "numericColumn",
        cellClass: "ag-right-aligned-cell font-mono tabular-nums",
        valueFormatter: (params) => formatCount(params.value ?? 0),
      },
      {
        field: "lastInvokedAt",
        headerName: "Last used",
        width: 120,
        comparator: compareIsoNullsLast,
        cellRenderer: (params: ICellRendererParams<SkillRow>) =>
          params.value ? (
            <span title={formatLocalDateTime(params.value)}>{formatSmartTime(params.value)}</span>
          ) : (
            <span className="text-muted-foreground">Never</span>
          ),
      },
      {
        field: "lastUpdatedAt",
        headerName: "Updated",
        width: 130,
        valueFormatter: (params) => (params.value ? formatSmartTime(params.value) : "—"),
      },
    ],
    [],
  );

  const onRowClicked = useCallback(
    (event: RowClickedEvent<SkillRow>) => {
      // The owner badge is a link of its own.
      if (isRowNavigationSuppressed(event.event?.target)) return;
      if (event.data) void navigate(`/skills/${event.data.id}`);
    },
    [navigate],
  );

  return (
    <div className="flex flex-col flex-1 min-h-0 gap-4">
      <PageHeader className="shrink-0" title="Skills" />

      <Tabs
        value={activeTab}
        onValueChange={(value) => setParam("tab", value, { defaultValue: "skills" })}
        className="flex flex-col flex-1 min-h-0"
      >
        {/* Shared toolbar: the list filters on the left (Skills tab only), the
            usage window and tabs pinned to the right. */}
        <div className="flex flex-wrap items-center gap-3 shrink-0">
          {activeTab === "skills" ? (
            <>
              <Input
                placeholder="Search skills…"
                value={search}
                onChange={(e) => setParam("search", e.target.value, { reset: ["skillsPage"] })}
                className="max-w-xs"
              />
              <Select
                value={typeFilter}
                onValueChange={(value) =>
                  setParam("type", value, { defaultValue: "all", reset: ["skillsPage"] })
                }
              >
                <SelectTrigger className="w-[130px]">
                  <SelectValue placeholder="Type" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All types</SelectItem>
                  <SelectItem value="personal">Personal</SelectItem>
                  <SelectItem value="remote">Remote</SelectItem>
                </SelectContent>
              </Select>
              <Select
                value={scopeFilter}
                onValueChange={(value) =>
                  setParam("scope", value, { defaultValue: "all", reset: ["skillsPage"] })
                }
              >
                <SelectTrigger className="w-[130px]">
                  <SelectValue placeholder="Scope" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All scopes</SelectItem>
                  <SelectItem value="global">Global</SelectItem>
                  <SelectItem value="swarm">Swarm</SelectItem>
                  <SelectItem value="agent">Agent</SelectItem>
                </SelectContent>
              </Select>
              <Select
                value={usageFilter}
                onValueChange={(value) =>
                  setParam("usage", value, { defaultValue: "all", reset: ["skillsPage"] })
                }
              >
                <SelectTrigger className="w-[160px]" aria-label="Usage">
                  <SelectValue placeholder="Usage" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All usage</SelectItem>
                  <SelectItem value="used">Used</SelectItem>
                  <SelectItem value="unused">Unused in this period</SelectItem>
                </SelectContent>
              </Select>
            </>
          ) : null}
          <div className="ml-auto flex items-center gap-3">
            <UsageWindowControl
              value={usageWindow}
              onChange={(value) =>
                setParam("window", value, { defaultValue: "30d", reset: ["skillsPage"] })
              }
            />
            {activeTab === "skills" ? (
              // Sync lives in the toolbar as a bare icon, no lone header action row.
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="outline"
                    size="icon"
                    className="size-8"
                    onClick={() => syncRemote.mutate({})}
                    disabled={syncRemote.isPending}
                    aria-label="Sync remote skills"
                  >
                    <RefreshCw
                      className={`h-4 w-4 ${syncRemote.isPending ? "animate-spin" : ""}`}
                    />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Sync remote skills</TooltipContent>
              </Tooltip>
            ) : null}
            <TabsList className="shrink-0">
              <TabsTrigger value="skills">Skills</TabsTrigger>
              <TabsTrigger value="adoption">Adoption</TabsTrigger>
            </TabsList>
          </div>
        </div>

        <TabsContent value="skills" className="flex flex-col flex-1 min-h-0 mt-2">
          <DataGrid
            rowData={rows}
            columnDefs={columnDefs}
            quickFilterText={search}
            onRowClicked={onRowClicked}
            loading={isLoading || (usageFilter !== "all" && usageLoading)}
            emptyMessage={
              usageFilter === "unused" ? "Every skill was used in this period" : "No skills found"
            }
            paginationQueryKey="skills"
          />
        </TabsContent>

        <TabsContent value="adoption" className="flex-1 min-h-0 overflow-y-auto mt-2">
          <AdoptionView summary={usage} isLoading={usageLoading} window={usageWindow} />
        </TabsContent>
      </Tabs>
    </div>
  );
}
