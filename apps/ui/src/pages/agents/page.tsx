import type { ColDef, RowClickedEvent } from "ag-grid-community";
import { Search } from "lucide-react";
import { useCallback, useMemo } from "react";
import { useNavigate } from "react-router-dom";
import { useAgents } from "@/api/hooks/use-agents";
import { useConfigs } from "@/api/hooks/use-config-api";
import { useFeatureGate } from "@/api/hooks/use-feature-gate";
import { useModelProfiles } from "@/api/hooks/use-model-profiles";
import { useModelsCatalog } from "@/api/hooks/use-models-catalog";
import type { AgentWithTasks } from "@/api/types";
import { AgentAvatar } from "@/components/shared/agent-avatar";
import { AgentModelCell } from "@/components/shared/agent-model-cell";
import { AgentStatusBadge } from "@/components/shared/agent-status-badge";
import { DataGridColumnsMenu } from "@/components/shared/columns-menu";
import { DataGrid, HIDE_WHEN_COMPACT, useDataGridColumns } from "@/components/shared/data-grid";
import { HarnessCell, harnessLabel } from "@/components/shared/harness-cell";
import { MobileList, MobileListRow } from "@/components/shared/mobile-list";
import { Input } from "@/components/ui/input";
import { PageHeader } from "@/components/ui/page-header";
import { SegmentedControl } from "@/components/ui/segmented-control";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { useIsMobile } from "@/hooks/use-mobile";
import { readStringParam, useUrlSearchState } from "@/hooks/use-url-search-state";
import { savedRuntimeByAgent } from "@/lib/agent-saved-runtime";
import { getAgentModelDisplay, getAgentModelPresentation } from "@/lib/agents-list-model-display";
import { agentSearchText, matchesSearchTerms } from "@/lib/list-search";
import { MANAGED_ASSETS_MIN_VERSION } from "@/lib/managed-assets";
import { useCanRequest } from "@/lib/use-can";
import { formatSmartTime } from "@/lib/utils";
import { ProfilesView } from "./profiles-view";

type AgentsView = "workers" | "profiles";

const VIEW_OPTIONS = [
  { value: "workers", label: "Workers" },
  { value: "profiles", label: "Profiles" },
] as const satisfies ReadonlyArray<{ value: AgentsView; label: string }>;

export default function AgentsPage() {
  const navigate = useNavigate();
  const { searchParams, setParam } = useUrlSearchState();
  const { data: agents, isLoading } = useAgents();
  const { data: agentConfigs } = useConfigs({ scope: "agent" });
  const { data: modelsCatalog } = useModelsCatalog();
  const { data: modelProfiles } = useModelProfiles();
  const search = readStringParam(searchParams, "search");
  const statusFilter = readStringParam(searchParams, "status", "all");

  const modelColumnGate = useFeatureGate("1.77.2");
  const profilesGate = useFeatureGate(MANAGED_ASSETS_MIN_VERSION);
  // The server lists profiles only for `agent_profile.read`.
  const canReadProfiles = useCanRequest("agent_profile.read");
  const profilesShown = profilesGate.supported && canReadProfiles;
  const isMobile = useIsMobile();
  const wantsProfiles = readStringParam(searchParams, "view") === "profiles";
  const view: AgentsView = wantsProfiles && profilesShown ? "profiles" : "workers";
  // A deep link to Profiles waits for the version check instead of flashing workers.
  const gatePending =
    wantsProfiles &&
    canReadProfiles &&
    !profilesGate.supported &&
    !profilesGate.currentVersion &&
    !profilesGate.isError;
  const profileId = view === "profiles" ? readStringParam(searchParams, "profile") || null : null;

  const filteredAgents = useMemo(() => {
    if (!agents) return [];
    const filtered =
      statusFilter === "all" ? [...agents] : agents.filter((a) => a.status === statusFilter);
    return filtered.sort((a, b) => (b.isLead ? 1 : 0) - (a.isLead ? 1 : 0));
  }, [agents, statusFilter]);

  const savedByAgentId = useMemo(
    () => savedRuntimeByAgent(agentConfigs, filteredAgents, modelProfiles),
    [agentConfigs, filteredAgents, modelProfiles],
  );

  const modelDisplay = useCallback(
    (agent: AgentWithTasks) => {
      const saved = savedByAgentId.get(agent.id);
      const latest = agent.credStatus?.latestModel;
      const pi = agent.harnessProvider === "pi";
      const lastUsed = pi && latest?.harnessProvider !== "pi" ? null : latest;
      return getAgentModelDisplay(
        saved?.model,
        lastUsed?.model,
        pi && lastUsed ? lastUsed.reasoningEffort : (saved?.effort ?? lastUsed?.reasoningEffort),
        lastUsed?.source,
        pi,
      );
    },
    [savedByAgentId],
  );

  const modelSearchText = useCallback(
    (agent: AgentWithTasks) => {
      const display = modelDisplay(agent);
      const primary = getAgentModelPresentation(display.primary, modelsCatalog?.providers);
      return [primary?.label, primary?.raw, primary?.provider, display.configured, display.lastUsed]
        .filter(Boolean)
        .join(" ");
    },
    [modelDisplay, modelsCatalog?.providers],
  );

  const gridColumns = useDataGridColumns("agents");
  const columnDefs = useMemo<ColDef<AgentWithTasks>[]>(() => {
    const modelColumn: ColDef<AgentWithTasks> = {
      colId: "model",
      headerName: "Model",
      context: { ...HIDE_WHEN_COMPACT, compactHidePriority: 4 },
      width: 320,
      minWidth: 260,
      valueGetter: (params) => (params.data ? modelSearchText(params.data) : ""),
      cellRenderer: (params: { data: AgentWithTasks | undefined }) => {
        const agent = params.data;
        if (!agent) return null;
        return (
          <AgentModelCell display={modelDisplay(agent)} liveCatalog={modelsCatalog?.providers} />
        );
      },
    };
    return [
      {
        field: "name",
        headerName: "Name",
        width: 250,
        minWidth: 180,
        cellRenderer: (params: { value: string; data: AgentWithTasks | undefined }) => (
          <span className="flex items-center gap-2 font-semibold">
            <AgentAvatar
              agentId={params.data?.id}
              agentName={params.data?.name ?? params.value}
              size="sm"
              className="shrink-0"
            />
            {params.value}
          </span>
        ),
      },
      {
        field: "role",
        headerName: "Role",
        width: 150,
        context: { ...HIDE_WHEN_COMPACT, compactHidePriority: 1 },
      },
      {
        field: "harnessProvider",
        headerName: "Harness",
        context: { ...HIDE_WHEN_COMPACT, compactHidePriority: 3 },
        width: 200,
        cellRenderer: (params: { data: AgentWithTasks | undefined }) => (
          <HarnessCell
            harnessProvider={params.data?.harnessProvider}
            credStatus={params.data?.credStatus}
            claudeTransport={params.data?.claudeTransport}
          />
        ),
      },
      {
        field: "status",
        headerName: "Status",
        width: 120,
        cellRenderer: (params: { data: AgentWithTasks | undefined }) =>
          params.data ? <AgentStatusBadge agent={params.data} /> : null,
      },
      {
        colId: "capacity",
        headerName: "Capacity",
        context: { ...HIDE_WHEN_COMPACT, compactHidePriority: 2 },
        width: 110,
        valueGetter: (params) => {
          const agent = params.data;
          if (!agent) return "";
          const max = agent.capacity?.max ?? agent.maxTasks ?? null;
          const current = agent.capacity?.current ?? null;
          if (max == null && current == null) return "–";
          return `${current ?? "–"}/${max ?? "∞"}`;
        },
        cellRenderer: (params: { data: AgentWithTasks | undefined }) => {
          const agent = params.data;
          if (!agent) return null;
          const max = agent.capacity?.max ?? agent.maxTasks ?? null;
          const current = agent.capacity?.current ?? null;
          const atCapacity = agent.capacity?.available === 0;
          if (max == null && current == null) {
            return <span className="text-muted-foreground">—</span>;
          }
          return (
            <span className="inline-flex items-baseline gap-1 tabular-nums">
              <span className={atCapacity ? "text-status-error-strong" : "text-muted-foreground"}>
                {current ?? "–"}
              </span>
              <span className="text-muted-foreground/60">/</span>
              <span className="font-medium text-foreground">{max ?? "∞"}</span>
            </span>
          );
        },
      },
      ...(modelColumnGate.supported ? [modelColumn] : []),
      {
        field: "lastUpdatedAt",
        headerName: "Last Updated",
        flex: 1,
        minWidth: 150,
        valueFormatter: (params) => (params.value ? formatSmartTime(params.value) : ""),
      },
    ];
  }, [modelDisplay, modelColumnGate.supported, modelSearchText, modelsCatalog?.providers]);

  // One search for both widths, so a phone finds the same agents as the grid.
  const searchedAgents = useMemo(() => {
    if (!search.trim()) return filteredAgents;
    return filteredAgents.filter((agent) =>
      matchesSearchTerms(
        agentSearchText(agent, [
          agent.harnessProvider ? harnessLabel(agent.harnessProvider) : null,
          modelColumnGate.supported ? modelSearchText(agent) : null,
        ]),
        search,
      ),
    );
  }, [filteredAgents, modelColumnGate.supported, modelSearchText, search]);

  const onRowClicked = useCallback(
    (event: RowClickedEvent<AgentWithTasks>) => {
      if (event.data) void navigate(`/agents/${event.data.id}`);
    },
    [navigate],
  );

  const header = (
    <PageHeader
      title="Agents"
      action={
        profilesShown ? (
          <SegmentedControl
            aria-label="Agents view"
            size="sm"
            value={view}
            options={VIEW_OPTIONS}
            onValueChange={(next) =>
              setParam("view", next, {
                defaultValue: "workers",
                reset: ["profile", "search", "agentsPage", "agentProfilesPage"],
              })
            }
          />
        ) : undefined
      }
    />
  );

  if (gatePending) {
    return (
      <div className="flex flex-col flex-1 min-h-0 gap-4">
        {header}
        <Skeleton className="h-64 rounded-xl" />
      </div>
    );
  }

  if (view === "profiles") {
    return (
      <div className="flex flex-col flex-1 min-h-0 gap-4">
        {header}
        <div className="flex items-center gap-3">
          <div className="relative flex-1 max-w-sm">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              placeholder="Search profiles..."
              aria-label="Search profiles"
              value={search}
              onChange={(e) => setParam("search", e.target.value, { reset: ["agentProfilesPage"] })}
              className="pl-9"
            />
          </div>
        </div>
        <ProfilesView
          search={search}
          profileId={profileId}
          onOpenProfile={(id) => setParam("profile", id ?? "", { replace: false })}
        />
      </div>
    );
  }

  return (
    <div className="flex flex-col flex-1 min-h-0 gap-4">
      {header}

      <div className="flex items-center gap-3">
        <div className="relative flex-1 max-w-sm">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            placeholder="Search agents..."
            value={search}
            onChange={(e) => setParam("search", e.target.value, { reset: ["agentsPage"] })}
            className="pl-9"
          />
        </div>
        <Select
          value={statusFilter}
          onValueChange={(value) =>
            setParam("status", value, { defaultValue: "all", reset: ["agentsPage"] })
          }
        >
          <SelectTrigger className="w-[140px]">
            <SelectValue placeholder="Status" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All Statuses</SelectItem>
            <SelectItem value="idle">Idle</SelectItem>
            <SelectItem value="busy">Busy</SelectItem>
            <SelectItem value="offline">Offline</SelectItem>
            <SelectItem value="waiting_for_credentials">Waiting for credentials</SelectItem>
          </SelectContent>
        </Select>
        {isMobile ? null : (
          <div className="ml-auto">
            <DataGridColumnsMenu state={gridColumns} />
          </div>
        )}
      </div>

      {isMobile ? (
        <MobileList label="Agents" loading={isLoading} emptyMessage="No agents found">
          {searchedAgents.map((agent) => {
            const model = getAgentModelPresentation(
              modelDisplay(agent).primary,
              modelsCatalog?.providers,
            );
            return (
              <MobileListRow
                key={agent.id}
                to={`/agents/${agent.id}`}
                live={agent.status === "busy"}
                leading={<AgentAvatar agentId={agent.id} agentName={agent.name} size="sm" />}
                title={agent.name}
                status={<AgentStatusBadge agent={agent} />}
                meta={[
                  agent.role,
                  agent.harnessProvider ? harnessLabel(agent.harnessProvider) : null,
                  model?.label,
                ]}
              />
            );
          })}
        </MobileList>
      ) : (
        <DataGrid
          rowData={searchedAgents}
          columnDefs={columnDefs}
          columns={gridColumns}
          onRowClicked={onRowClicked}
          loading={isLoading}
          emptyMessage="No agents found"
          paginationQueryKey="agents"
        />
      )}
    </div>
  );
}
