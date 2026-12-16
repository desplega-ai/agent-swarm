import Editor from "@monaco-editor/react";
import type { ColDef, RowClickedEvent } from "ag-grid-community";
import {
  AlertTriangle,
  ArrowLeft,
  Bell,
  Check,
  ChevronDown,
  ChevronRight,
  GitFork,
  Mail,
  Maximize2,
  MessageSquare,
  MoreHorizontal,
  PanelRightClose,
  PanelRightOpen,
  Play,
  Star,
  Trash2,
  Webhook,
  X,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { toast } from "sonner";
import { api, TriggerSchemaApiError } from "@/api/client";
import { LIVE_POLL_MS } from "@/api/hooks/live-poll";
import { useFavoriteToggle } from "@/api/hooks/use-favorites";
import { useFeatureGate } from "@/api/hooks/use-feature-gate";
import { useScheduledTasks } from "@/api/hooks/use-schedules";
import {
  useDeleteWorkflow,
  useExecutorType,
  useTriggerWorkflow,
  useUpdateWorkflow,
  useWorkflow,
  useWorkflowRuns,
  useWorkflows,
  useWorkflowVersions,
} from "@/api/hooks/use-workflows";
import type {
  CooldownConfig,
  TriggerConfig,
  WebhookVerification,
  WorkflowNode,
  WorkflowRunStatus,
  WorkflowRunSummary,
  WorkflowVersion,
} from "@/api/types";
import { AutomationParamsFields } from "@/components/automations/automation-params-fields";
import {
  WorkflowSavingsHeaderAmount,
  WorkflowSavingsTab,
} from "@/components/savings/workflow-savings";
import { AgentLink } from "@/components/shared/agent-link";
import { AnimatedReveal } from "@/components/shared/animated-reveal";
import { CopyableField, CopyIconButton, SecretField } from "@/components/shared/copyable-fields";
import { DataGrid } from "@/components/shared/data-grid";
import { FavoriteButton } from "@/components/shared/favorite-button";
import { JsonTree } from "@/components/shared/json-tree";
import { ListPager, resolveListPage } from "@/components/shared/list-pager";
import { StatusBadge } from "@/components/shared/status-badge";
import {
  showVersionUpdatedToast,
  useVersionUpdateToast,
} from "@/components/shared/version-update-notice";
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
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { subWorkflowTargetId } from "@/components/workflows/node-summary";
import { WorkflowGraph } from "@/components/workflows/workflow-graph";
import { useLocalToggle } from "@/hooks/use-local-toggle";
import { useIsPhone } from "@/hooks/use-mobile";
import { useTheme } from "@/hooks/use-theme";
import {
  readBooleanParam,
  readNumberParam,
  readStringParam,
  useUrlSearchState,
} from "@/hooks/use-url-search-state";
import { useVersionedValue } from "@/hooks/use-versioned-value";
import { automationErrorText, isAutomationSetupError } from "@/lib/automation-setup";
import { getConfig } from "@/lib/config";
import { modelTierLabel } from "@/lib/model-tiers";
import { defineGithubThemes, MONACO_GITHUB_THEME } from "@/lib/monaco-themes";
import { formatElapsed, formatSmartTime } from "@/lib/utils";
import { ForkAssetDialog } from "../../../components/shared/fork-asset-dialog";
import { ManagedByBadge } from "../../../components/shared/managed-by-badge";
import { ManagedNotice, useForkAccess } from "../../../components/shared/managed-notice";
import {
  BUILTIN_EXTENSIONS_MIN_VERSION,
  canEditField,
  MANAGED_ASSETS_MIN_VERSION,
} from "../../../lib/managed-assets";
import { PhoneDefinition, PhoneGraphDialog, PhoneNodeSheet } from "./phone-definition";
import { PhoneRunsList } from "./phone-runs";
import { ScrollTabsList } from "./scroll-tabs-list";
import { WorkflowInfoPopover } from "./workflow-info-popover";

const RUNS_PAGE_SIZE_OPTIONS = [20, 50, 100] as const;
const DEFAULT_RUNS_PAGE_SIZE = 20;

export default function WorkflowDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const isPhone = useIsPhone();
  const { searchParams, setParam, setParams } = useUrlSearchState();
  const runsPage = readNumberParam(searchParams, "workflowRunsPage", 0, { min: 0 });
  const runsPageSize = readNumberParam(
    searchParams,
    "workflowRunsPageSize",
    DEFAULT_RUNS_PAGE_SIZE,
    {
      allowed: RUNS_PAGE_SIZE_OPTIONS,
    },
  );
  const { data: latestWorkflow, isLoading } = useWorkflow(id!, { refetchInterval: LIVE_POLL_MS });
  const [autoReload] = useLocalToggle("entity-auto-reload", false);
  const workflowRevision =
    latestWorkflow &&
    JSON.stringify([
      latestWorkflow.definition,
      latestWorkflow.triggers,
      latestWorkflow.cooldown,
      latestWorkflow.input,
      latestWorkflow.requiredParams,
      latestWorkflow.requires,
    ]);
  const [paramsDraft, setParamsDraft] = useState(false);
  const workflowVersion = useVersionedValue(id, latestWorkflow, workflowRevision, autoReload, {
    draft: paramsDraft,
    onAutoApply: () => showVersionUpdatedToast(),
  });
  useVersionUpdateToast({
    entityKey: `workflow:${id}`,
    latestRevision: workflowRevision,
    pending: workflowVersion.pending,
    editing: workflowVersion.editing,
    autoReload,
    canAutoReload: workflowVersion.canAutoReload,
    onLoad: workflowVersion.apply,
  });
  const workflow =
    latestWorkflow && workflowVersion.value
      ? {
          ...latestWorkflow,
          definition: workflowVersion.value.definition,
          triggers: workflowVersion.value.triggers,
          cooldown: workflowVersion.value.cooldown,
          input: workflowVersion.value.input,
          requiredParams: workflowVersion.value.requiredParams,
          requires: workflowVersion.value.requires,
        }
      : latestWorkflow;
  const { data: runsData, isLoading: runsLoading } = useWorkflowRuns(id!, {
    limit: runsPageSize,
    offset: runsPage * runsPageSize,
  });
  // A stale or hand-edited ?workflowRunsPage= past the last page moves back to
  // the last one once the total is known.
  const { page: runsListPage, stale: runsPageStale } = resolveListPage(
    runsPage,
    runsPageSize,
    runsData?.page.total,
  );
  useEffect(() => {
    if (runsPageStale) setParam("workflowRunsPage", runsListPage, { defaultValue: "0" });
  }, [runsListPage, runsPageStale, setParam]);
  const updateWorkflow = useUpdateWorkflow();
  const deleteWorkflow = useDeleteWorkflow();
  const triggerWorkflow = useTriggerWorkflow();
  const favoriteToggle = useFavoriteToggle("workflow");
  const managedGate = useFeatureGate(MANAGED_ASSETS_MIN_VERSION);
  const builtinsGate = useFeatureGate(BUILTIN_EXTENSIONS_MIN_VERSION);
  const activeTab = readStringParam(searchParams, "tab", "definition");
  const selectedNodeId = readStringParam(searchParams, "node") || null;
  const focusedParam = readStringParam(searchParams, "param") || undefined;
  const graphMaximized = readBooleanParam(searchParams, "graph");
  const setActiveTab = useCallback(
    (tab: string) => setParam("tab", tab, { defaultValue: "definition" }),
    [setParam],
  );
  const setSelectedNodeId = useCallback(
    (nodeId: string | null) => setParam("node", nodeId),
    [setParam],
  );
  const setGraphMaximized = useCallback(
    (open: boolean) => setParam("graph", open ? "true" : ""),
    [setParam],
  );
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [forkOpen, setForkOpen] = useState(false);
  const forkAccess = useForkAccess("workflow");
  const [inspectorOpen, setInspectorOpen] = useState(() => Boolean(selectedNodeId));
  const prevSelectedNodeIdRef = useRef(selectedNodeId);

  const selectedNode = useMemo(() => {
    if (!selectedNodeId || !workflow) return null;
    return workflow.definition.nodes.find((n) => n.id === selectedNodeId) ?? null;
  }, [selectedNodeId, workflow]);

  useEffect(() => {
    const prev = prevSelectedNodeIdRef.current;
    prevSelectedNodeIdRef.current = selectedNodeId;
    if (selectedNodeId && selectedNodeId !== prev) {
      setInspectorOpen(true);
    } else if (!selectedNodeId && prev) {
      setInspectorOpen(false);
    }
  }, [selectedNodeId]);

  const handleNodeClick = useCallback(
    (nodeId: string) => {
      if (selectedNodeId === nodeId && inspectorOpen) {
        setSelectedNodeId(null);
        setInspectorOpen(false);
        return;
      }
      setSelectedNodeId(nodeId);
      setInspectorOpen(true);
    },
    [inspectorOpen, selectedNodeId, setSelectedNodeId],
  );

  const closeInspector = useCallback(() => {
    setSelectedNodeId(null);
    setInspectorOpen(false);
  }, [setSelectedNodeId]);

  useEffect(() => {
    if (
      selectedNodeId &&
      workflow &&
      !workflow.definition.nodes.some((node) => node.id === selectedNodeId)
    ) {
      setSelectedNodeId(null);
    }
  }, [selectedNodeId, setSelectedNodeId, workflow]);

  useEffect(() => {
    if (!focusedParam || !workflow?.requiredParams?.includes(focusedParam)) return;
    if (activeTab !== "setup") setActiveTab("setup");
  }, [activeTab, focusedParam, setActiveTab, workflow?.requiredParams]);

  const runColumns = useMemo<ColDef<WorkflowRunSummary>[]>(
    () => [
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
        headerName: "Duration",
        width: 120,
        valueGetter: (params) =>
          params.data?.finishedAt
            ? formatElapsed(params.data.startedAt, params.data.finishedAt)
            : "\u2014",
      },
      {
        field: "error",
        headerName: "Error",
        flex: 1,
        cellRenderer: (params: { value?: string }) =>
          params.value ? (
            <span className="text-status-error-strong truncate text-xs">{params.value}</span>
          ) : null,
      },
    ],
    [],
  );

  const onRunRowClicked = useCallback(
    (event: RowClickedEvent<WorkflowRunSummary>) => {
      if (event.data) void navigate(`/workflow-runs/${event.data.id}`);
    },
    [navigate],
  );

  if (isLoading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-48 w-full" />
      </div>
    );
  }

  if (!workflow) {
    return <p className="text-muted-foreground">Workflow not found.</p>;
  }

  // The server sends `managedBy` only from the managed-assets release on, so the
  // lock follows the data. The gate holds back the badge, notice and Fork.
  const managedBy = workflow.managedBy ?? null;
  const ownership = managedGate.supported ? managedBy : null;
  const replaces = builtinsGate.supported && !managedBy ? (workflow.replaces ?? null) : null;
  // ManagedNotice forks a managed workflow. An independent one, such as a recovery copy
  // that only its creator can change, forks from the header.
  const canForkCopy = managedGate.supported && !managedBy && forkAccess.canFork;

  const tabTriggers = (
    <>
      <TabsTrigger value="definition">Definition</TabsTrigger>
      <TabsTrigger value="setup">Setup ({workflow.requiredParams?.length ?? 0})</TabsTrigger>
      <TabsTrigger value="triggers">Triggers ({workflow.triggers.length})</TabsTrigger>
      <TabsTrigger value="runs">Runs ({runsData?.page.total ?? 0})</TabsTrigger>
      <TabsTrigger value="savings">Savings</TabsTrigger>
      <TabsTrigger value="versions">Versions</TabsTrigger>
    </>
  );

  return (
    <div ref={workflowVersion.scopeRef} className="flex flex-col flex-1 min-h-0 gap-4">
      {/* Header */}
      <div className="shrink-0">
        {isPhone ? (
          // Phone: back, name, Trigger and one overflow menu on a single row
          // (star and Delete live in the menu), then one status row with the
          // info popover trigger.
          <div className="space-y-1.5">
            <div className="flex items-center gap-1">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="-ml-2 size-9 shrink-0"
                onClick={() => navigate("/workflows")}
                aria-label="Back to Workflows"
              >
                <ArrowLeft className="h-4 w-4" />
              </Button>
              <h1 className="min-w-0 flex-1 text-lg font-semibold leading-tight line-clamp-2 break-words">
                {workflow.name}
              </h1>
              <TopBarTriggerButton
                workflowId={workflow.id}
                enabled={workflow.enabled}
                triggerSchema={workflow.triggerSchema}
                triggerWorkflow={triggerWorkflow}
                onSchemaRequired={() => setActiveTab("triggers")}
              />
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    className="size-9 shrink-0"
                    aria-label="More actions"
                  >
                    <MoreHorizontal className="h-4 w-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem
                    disabled={favoriteToggle.isPending}
                    onSelect={() =>
                      favoriteToggle.mutate({
                        itemId: workflow.id,
                        favorite: !workflow.favorite,
                      })
                    }
                  >
                    <Star className={workflow.favorite ? "fill-current" : undefined} />
                    {workflow.favorite ? "Remove favorite" : "Add favorite"}
                  </DropdownMenuItem>
                  {canForkCopy && (
                    <DropdownMenuItem onSelect={() => setForkOpen(true)}>
                      <GitFork /> Fork workflow
                    </DropdownMenuItem>
                  )}
                  {!managedBy && (
                    <DropdownMenuItem variant="destructive" onSelect={() => setDeleteOpen(true)}>
                      <Trash2 className="h-4 w-4" /> Delete workflow
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <Switch
                checked={workflow.enabled}
                aria-label={workflow.enabled ? "Disable workflow" : "Enable workflow"}
                onCheckedChange={(checked) =>
                  updateWorkflow.mutate(
                    { id: workflow.id, data: { enabled: checked } },
                    // The switch stays put on a refusal, so say why (for example a fork caller lock).
                    {
                      onError: (error) =>
                        toast.error(automationErrorText(error.message, "workflow")),
                    },
                  )
                }
              />
              <span className="text-xs text-muted-foreground">
                {workflow.enabled ? "Enabled" : "Disabled"}
              </span>
              <ManagedByBadge managedBy={ownership} />
              <Badge variant="outline" size="tag">
                {workflow.definition.nodes.length} nodes · {workflow.definition.edges?.length ?? 0}{" "}
                edges
              </Badge>
              <WorkflowSavingsHeaderAmount
                workflowId={workflow.id}
                onOpen={() => setActiveTab("savings")}
              />
              <WorkflowInfoPopover
                description={workflow.description}
                createdByAgentId={workflow.createdByAgentId}
                dir={workflow.dir}
                vcsRepo={workflow.vcsRepo}
              />
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-2.5 flex-wrap">
            <div className="flex items-center gap-1 min-w-0">
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="-ml-1.5 shrink-0 text-muted-foreground hover:text-foreground"
                    onClick={() => navigate("/workflows")}
                    aria-label="Back to Workflows"
                  >
                    <ArrowLeft className="h-4 w-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">Back to Workflows</TooltipContent>
              </Tooltip>
              <h1 className="text-xl font-semibold min-w-0 truncate">{workflow.name}</h1>
              <ManagedByBadge managedBy={ownership} />
              <WorkflowInfoPopover
                description={workflow.description}
                createdByAgentId={workflow.createdByAgentId}
                dir={workflow.dir}
                vcsRepo={workflow.vcsRepo}
              />
            </div>
            <div className="flex items-center gap-2">
              <Switch
                checked={workflow.enabled}
                aria-label={workflow.enabled ? "Disable workflow" : "Enable workflow"}
                onCheckedChange={(checked) =>
                  updateWorkflow.mutate(
                    { id: workflow.id, data: { enabled: checked } },
                    // The switch stays put on a refusal, so say why (for example a fork caller lock).
                    {
                      onError: (error) =>
                        toast.error(automationErrorText(error.message, "workflow")),
                    },
                  )
                }
              />
              <span className="text-xs text-muted-foreground">
                {workflow.enabled ? "Enabled" : "Disabled"}
              </span>
            </div>
            <Badge variant="outline" size="tag">
              {workflow.definition.nodes.length} nodes
            </Badge>
            <Badge variant="outline" size="tag">
              {workflow.definition.edges?.length ?? 0} edges
            </Badge>
            <WorkflowSavingsHeaderAmount
              workflowId={workflow.id}
              onOpen={() => setActiveTab("savings")}
            />
            <div className="ml-auto flex items-center gap-1.5 shrink-0">
              <FavoriteButton
                favorite={workflow.favorite}
                disabled={favoriteToggle.isPending}
                onToggle={() =>
                  favoriteToggle.mutate({
                    itemId: workflow.id,
                    favorite: !workflow.favorite,
                  })
                }
              />
              <TopBarTriggerButton
                workflowId={workflow.id}
                enabled={workflow.enabled}
                triggerSchema={workflow.triggerSchema}
                triggerWorkflow={triggerWorkflow}
                onSchemaRequired={() => setActiveTab("triggers")}
              />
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
        )}
        {(ownership || replaces || workflow.dependencyError) && (
          <div className="mt-3 space-y-2">
            <ManagedNotice
              managedBy={ownership}
              replaces={replaces}
              kind="workflow"
              id={workflow.id}
              name={workflow.name}
            />
            {workflow.dependencyError && (
              <AlertCallout
                tone="warning"
                icon={AlertTriangle}
                role="note"
                title="Paused: a dependency needs repair"
              >
                <span data-testid="workflow-dependency-error">{workflow.dependencyError}</span>
              </AlertCallout>
            )}
          </div>
        )}
      </div>

      {/* Tabs */}
      <Tabs value={activeTab} onValueChange={setActiveTab} className="flex flex-col flex-1 min-h-0">
        {isPhone ? (
          <ScrollTabsList activeValue={activeTab}>{tabTriggers}</ScrollTabsList>
        ) : (
          <TabsList className="shrink-0">{tabTriggers}</TabsList>
        )}

        {/* Definition tab */}
        <TabsContent value="definition" className="flex flex-col flex-1 min-h-0 gap-4">
          {isPhone ? (
            // Phone: one card fills the screen (graph or step list); the node
            // inspector is a bottom sheet (see PhoneNodeSheet below).
            <PhoneDefinition
              definition={workflow.definition}
              selectedNodeId={selectedNodeId}
              onSelectNode={setSelectedNodeId}
              onExpand={() => setGraphMaximized(true)}
              footer={
                <WorkflowMetaSummary
                  triggers={workflow.triggers}
                  cooldown={workflow.cooldown}
                  input={workflow.input}
                  triggerSchema={workflow.triggerSchema}
                />
              }
            />
          ) : (
            <>
              {/* Single-line summary; full detail lives in the Triggers tab */}
              <WorkflowMetaSummary
                triggers={workflow.triggers}
                cooldown={workflow.cooldown}
                input={workflow.input}
                triggerSchema={workflow.triggerSchema}
              />

              {/* Split view: graph + collapsible inspector */}
              <div className="flex flex-row flex-1 min-h-0">
                {/* Graph panel */}
                <div className="relative flex-1 min-w-0 min-h-[300px] md:min-h-0">
                  <WorkflowGraph
                    definition={workflow.definition}
                    onNodeClick={handleNodeClick}
                    selectedNodeId={selectedNodeId}
                    fitViewTrigger={inspectorOpen}
                    className="h-full min-h-[300px]"
                  />
                  <div className="absolute top-2 right-2 flex items-center gap-1.5">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          onClick={() => setInspectorOpen((open) => !open)}
                          aria-label={inspectorOpen ? "Collapse inspector" : "Open inspector"}
                          aria-expanded={inspectorOpen}
                          data-testid="toggle-inspector-button"
                          className="h-7 gap-1.5 px-2 bg-background shadow-xs"
                        >
                          {inspectorOpen ? (
                            <PanelRightClose className="h-3.5 w-3.5" />
                          ) : (
                            <PanelRightOpen className="h-3.5 w-3.5" />
                          )}
                          <span>Inspector</span>
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent side="bottom">
                        {inspectorOpen ? "Collapse inspector" : "Open inspector"}
                      </TooltipContent>
                    </Tooltip>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          type="button"
                          variant="outline"
                          size="icon"
                          onClick={() => setGraphMaximized(true)}
                          aria-label="Expand graph"
                          className="h-7 w-7 bg-background shadow-xs"
                        >
                          <Maximize2 className="h-3.5 w-3.5" />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent side="bottom">Expand graph</TooltipContent>
                    </Tooltip>
                  </div>
                </div>

                {/* Collapsible node inspector panel */}
                <AnimatedReveal
                  open={inspectorOpen}
                  axis="x"
                  className="shrink-0 flex flex-col min-h-0"
                >
                  <aside
                    aria-label="Node inspector"
                    data-testid="workflow-inspector-panel"
                    className="pl-4 w-[356px] lg:w-[416px] xl:w-[456px] flex-1 min-h-0 flex flex-col"
                  >
                    <div className="flex-1 min-h-0 flex flex-col overflow-hidden rounded-lg border bg-card">
                      <div className="shrink-0 px-4 py-3 border-b flex items-center justify-between gap-2">
                        <h2 className="text-sm font-semibold">
                          {selectedNode ? "Node Inspector" : "Inspector"}
                        </h2>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          className="text-muted-foreground hover:text-foreground"
                          onClick={closeInspector}
                          aria-label="Close inspector"
                          title="Close inspector"
                          data-testid="close-inspector-button"
                        >
                          <X className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                      {selectedNode ? (
                        <NodeInspector node={selectedNode} allNodes={workflow.definition.nodes} />
                      ) : (
                        <div className="flex-1 flex items-center justify-center p-4">
                          <p className="text-sm text-muted-foreground">
                            Click a node to inspect its definition
                          </p>
                        </div>
                      )}
                    </div>
                  </aside>
                </AnimatedReveal>
              </div>
            </>
          )}
        </TabsContent>

        <TabsContent value="setup" className="flex flex-col flex-1 min-h-0">
          <WorkflowSetupPanel
            key={workflow.id}
            workflow={workflow}
            focusParam={focusedParam}
            onDraftChange={setParamsDraft}
          />
        </TabsContent>

        {/* Triggers tab */}
        <TabsContent value="triggers" className="flex flex-col flex-1 min-h-0">
          <TriggersDetailPanel
            workflowId={workflow.id}
            triggers={workflow.triggers}
            cooldown={workflow.cooldown}
            input={workflow.input}
            triggerSchema={workflow.triggerSchema}
            schemaEditable={canEditField(managedBy, "triggerSchema")}
          />
        </TabsContent>

        {/* Runs tab */}
        <TabsContent value="runs" className="flex flex-col flex-1 min-h-0 gap-3">
          {isPhone ? (
            <PhoneRunsList runs={runsData?.runs ?? []} loading={runsLoading || runsPageStale} />
          ) : (
            <DataGrid
              rowData={runsData?.runs ?? []}
              columnDefs={runColumns}
              onRowClicked={onRunRowClicked}
              loading={runsLoading || runsPageStale}
              emptyMessage="No runs yet"
              getRowId={(p) => p.data.id}
              pagination={false}
            />
          )}
          <ListPager
            page={runsListPage}
            pageSize={runsPageSize}
            total={runsData?.page.total ?? 0}
            pageSizeOptions={RUNS_PAGE_SIZE_OPTIONS}
            onPageChange={(next) => setParam("workflowRunsPage", next, { defaultValue: "0" })}
            onPageSizeChange={(size) =>
              setParam("workflowRunsPageSize", String(size), {
                defaultValue: String(DEFAULT_RUNS_PAGE_SIZE),
                reset: ["workflowRunsPage"],
              })
            }
            emptyLabel="0 runs"
          />
        </TabsContent>

        {/* Savings tab */}
        <TabsContent value="savings" className="flex flex-col flex-1 min-h-0">
          <WorkflowSavingsTab workflowId={workflow.id} />
        </TabsContent>

        {/* Versions tab */}
        <TabsContent value="versions" className="flex flex-col flex-1 min-h-0">
          <VersionHistory workflowId={workflow.id} />
        </TabsContent>
      </Tabs>

      {/* Delete dialog. A managed workflow has no Delete. */}
      {canForkCopy && (
        <ForkAssetDialog
          kind="workflow"
          id={workflow.id}
          name={workflow.name}
          open={forkOpen}
          onOpenChange={setForkOpen}
        />
      )}
      <AlertDialog open={deleteOpen && !managedBy} onOpenChange={setDeleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Workflow</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to delete <strong>{workflow.name}</strong>? This action cannot
              be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                deleteWorkflow.mutate(workflow.id, {
                  onSuccess: () => navigate("/workflows"),
                });
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Maximized graph dialog */}
      {isPhone ? (
        <PhoneGraphDialog
          open={graphMaximized}
          onOpenChange={setGraphMaximized}
          title={workflow.name}
          definition={workflow.definition}
          // A tap closes the dialog and shows that node in the inspector sheet.
          onSelectNode={(nodeId) => setParams({ node: nodeId, graph: "" })}
        />
      ) : (
        <Dialog open={graphMaximized} onOpenChange={setGraphMaximized}>
          <DialogContent className="max-w-[95vw] w-[95vw] sm:max-w-[95vw] h-[95vh] p-0 gap-0 flex flex-col">
            <DialogHeader className="shrink-0 px-4 py-3 border-b">
              <DialogTitle className="text-sm font-semibold">{workflow.name}</DialogTitle>
            </DialogHeader>
            <div className="flex-1 min-h-0 p-4">
              <WorkflowGraph
                definition={workflow.definition}
                onNodeClick={handleNodeClick}
                selectedNodeId={selectedNodeId}
                className="h-full border-0"
              />
            </div>
          </DialogContent>
        </Dialog>
      )}

      {/* Phone: the node inspector is a bottom sheet opened by tapping a node. */}
      {isPhone && (
        <PhoneNodeSheet
          open={selectedNode != null && !graphMaximized}
          onClose={() => setSelectedNodeId(null)}
          title={selectedNode ? (selectedNode.label ?? selectedNode.id) : ""}
        >
          {selectedNode && (
            <NodeInspector node={selectedNode} allNodes={workflow.definition.nodes} />
          )}
        </PhoneNodeSheet>
      )}
    </div>
  );
}

function WorkflowSetupPanel({
  workflow,
  focusParam,
  onDraftChange,
}: {
  workflow: {
    id: string;
    requiredParams?: string[];
    params?: Record<string, unknown>;
  };
  focusParam?: string;
  onDraftChange?: (dirty: boolean) => void;
}) {
  const updateWorkflow = useUpdateWorkflow();
  const [params, setParams] = useState<Record<string, unknown>>(workflow.params ?? {});
  const [dirty, setDirty] = useState(false);
  const [baseParams, setBaseParams] = useState(() => JSON.stringify(workflow.params ?? {}));
  const paramsRef = useRef(params);
  paramsRef.current = params;
  const paramsChangedRemotely = dirty && baseParams !== JSON.stringify(workflow.params ?? {});

  // A parameter draft holds new workflow versions until it is saved or reset.
  useEffect(() => {
    onDraftChange?.(dirty);
    return () => onDraftChange?.(false);
  }, [dirty, onDraftChange]);

  useEffect(() => {
    if (!dirty) {
      setParams(workflow.params ?? {});
      setBaseParams(JSON.stringify(workflow.params ?? {}));
    }
  }, [workflow.params, dirty]);

  return (
    <Card className="max-w-2xl">
      <CardHeader>
        <CardTitle>Automation setup</CardTitle>
        <CardDescription>
          These values are required before this workflow can create a run.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {paramsChangedRemotely && (
          <AlertCallout
            tone="warning"
            action={
              <Button size="sm" variant="outline" onClick={() => setDirty(false)}>
                Load saved parameters
              </Button>
            }
          >
            The saved parameters changed while you were editing. Load them before saving.
          </AlertCallout>
        )}
        <AutomationParamsFields
          requiredParams={workflow.requiredParams}
          params={params}
          focusParam={focusParam}
          onChange={(next) => {
            setParams(next);
            setDirty(true);
          }}
        />
        {workflow.requiredParams?.length ? (
          <Button
            type="button"
            size="sm"
            disabled={updateWorkflow.isPending || paramsChangedRemotely}
            onClick={() =>
              updateWorkflow.mutate(
                { id: workflow.id, data: { params } },
                {
                  onSuccess: () => {
                    if (JSON.stringify(paramsRef.current) === JSON.stringify(params))
                      setDirty(false);
                    toast.success("Workflow parameters saved");
                  },
                  onError: (error) =>
                    toast.error(
                      error instanceof Error ? error.message : "Failed to save parameters",
                    ),
                },
              )
            }
          >
            Save parameters
          </Button>
        ) : (
          <p className="text-sm text-muted-foreground">
            This workflow does not require setup parameters.
          </p>
        )}
      </CardContent>
    </Card>
  );
}

// --- Node Inspector ---

function NodeInspector({ node, allNodes }: { node: WorkflowNode; allNodes: WorkflowNode[] }) {
  const { data: executorInfo } = useExecutorType(node.type);
  const { searchParams, setParam } = useUrlSearchState();
  const rawConfigOpen = readBooleanParam(searchParams, "rawConfig");

  const resolveNodeLabel = useCallback(
    (nodeId: string) => {
      const target = allNodes.find((n) => n.id === nodeId);
      return target?.label ?? nodeId;
    },
    [allNodes],
  );

  return (
    <ScrollArea className="flex-1 min-h-0">
      <div className="p-4 space-y-4">
        {/* Header: ID + type + mode */}
        <div className="space-y-1.5">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-sm font-medium font-mono">{node.id}</span>
            <Badge variant="outline" size="tag">
              {node.type}
            </Badge>
            {executorInfo && (
              <Badge variant="outline" size="tag" className="text-status-info-strong">
                {executorInfo.mode}
              </Badge>
            )}
          </div>
          {node.label && <p className="text-xs text-muted-foreground">{node.label}</p>}
        </div>

        {/* Inputs Mapping */}
        {node.inputs != null && Object.keys(node.inputs).length > 0 && (
          <InspectorSection label="Inputs Mapping">
            <div className="rounded-md bg-muted p-3 space-y-1">
              {Object.entries(node.inputs).map(([key, value]) => (
                <div key={key} className="flex items-center gap-2 text-xs font-mono">
                  <span className="text-foreground">{key}</span>
                  <span className="text-muted-foreground">&rarr;</span>
                  <span className="text-status-active-strong">{value}</span>
                </div>
              ))}
            </div>
          </InspectorSection>
        )}

        {/* Type-specific configuration */}
        {node.type === "agent-task" ? (
          <AgentTaskConfig config={node.config} />
        ) : node.type === "script" ? (
          <ScriptConfig config={node.config} />
        ) : node.type === "raw-llm" ? (
          <RawLlmConfig config={node.config} />
        ) : node.type === "human-in-the-loop" ? (
          <HitlNodeConfig config={node.config} />
        ) : node.type === "notify" ? (
          <NotifyNodeConfig config={node.config} />
        ) : node.type === "property-match" ? (
          <PropertyMatchConfig config={node.config} />
        ) : node.type === "sub-workflow" ? (
          <SubWorkflowConfig config={node.config} />
        ) : Object.keys(node.config ?? {}).length > 0 ? (
          <InspectorSection label="Configuration">
            <JsonTree data={node.config} defaultExpandDepth={2} maxHeight="250px" />
          </InspectorSection>
        ) : null}

        {/* Node-level inputSchema / outputSchema */}
        {node.inputSchema != null && Object.keys(node.inputSchema).length > 0 && (
          <InspectorSection label="Input Schema">
            <JsonTree data={node.inputSchema} defaultExpandDepth={1} maxHeight="200px" />
          </InspectorSection>
        )}
        {node.outputSchema != null && Object.keys(node.outputSchema).length > 0 && (
          <InspectorSection label="Output Schema">
            <JsonTree data={node.outputSchema} defaultExpandDepth={1} maxHeight="200px" />
          </InspectorSection>
        )}

        {/* Raw Configuration (collapsed) */}
        <div className="space-y-1.5">
          <button
            type="button"
            onClick={() => setParam("rawConfig", rawConfigOpen ? "" : "true")}
            className="flex items-center gap-1 text-xs text-muted-foreground uppercase tracking-wide hover:text-foreground transition-colors"
          >
            {rawConfigOpen ? (
              <ChevronDown className="h-3 w-3" />
            ) : (
              <ChevronRight className="h-3 w-3" />
            )}
            Raw Configuration
          </button>
          {rawConfigOpen && (
            <JsonTree data={node.config} defaultExpandDepth={2} maxHeight="250px" />
          )}
        </div>

        {/* Connections */}
        {node.next != null && (
          <InspectorSection label="Connections">
            <ConnectionsDisplay next={node.next} resolveLabel={resolveNodeLabel} />
          </InspectorSection>
        )}

        {/* Validation */}
        {node.validation != null && (
          <InspectorSection label="Validation">
            <JsonTree data={node.validation} defaultExpandDepth={2} maxHeight="200px" />
          </InspectorSection>
        )}

        {/* Retry */}
        {node.retry != null && (
          <InspectorSection label="Retry">
            <JsonTree data={node.retry} defaultExpandDepth={2} maxHeight="150px" />
          </InspectorSection>
        )}
      </div>
    </ScrollArea>
  );
}

// --- Type-specific config renderers ---

/** Highlight {{interpolation}} tokens in a template string. */
function HighlightedTemplate({ text }: { text: string }) {
  const parts = text.split(/({{[^}]*}})/g);
  return (
    <div className="bg-muted rounded-md p-3 font-mono text-xs whitespace-pre-wrap">
      {parts.map((part, i) =>
        /^{{[^}]*}}$/.test(part) ? (
          <span key={i} className="text-status-active-strong">
            {part}
          </span>
        ) : (
          <span key={i}>{part}</span>
        ),
      )}
    </div>
  );
}

function AgentTaskConfig({ config }: { config: Record<string, unknown> }) {
  const { searchParams, setParam } = useUrlSearchState();
  const outputSchemaOpen = readBooleanParam(searchParams, "outputSchema");
  const template = typeof config.template === "string" ? config.template : null;
  const agentId = typeof config.agentId === "string" ? config.agentId : null;
  const outputSchema =
    config.outputSchema != null && typeof config.outputSchema === "object"
      ? config.outputSchema
      : null;
  const tags = Array.isArray(config.tags) ? (config.tags as string[]) : null;
  const priority = typeof config.priority === "number" ? config.priority : null;
  const offerMode = typeof config.offerMode === "boolean" ? config.offerMode : null;
  const dir = typeof config.dir === "string" ? config.dir : null;
  const vcsRepo = typeof config.vcsRepo === "string" ? config.vcsRepo : null;
  const model = typeof config.model === "string" ? config.model : null;
  const modelTier = typeof config.modelTier === "string" ? config.modelTier : null;
  const profile = typeof config.profile === "string" ? config.profile : null;
  const modelGroup = typeof config.modelGroup === "string" ? config.modelGroup : null;

  return (
    <InspectorSection label="Configuration">
      <div className="space-y-3">
        {template && <HighlightedTemplate text={template} />}

        {agentId && (
          <div className="text-xs">
            <span className="text-muted-foreground">Agent: </span>
            <AgentLink agentId={agentId} />
          </div>
        )}

        {(tags ||
          priority != null ||
          offerMode != null ||
          model ||
          modelTier ||
          profile ||
          modelGroup) && (
          <div className="flex flex-wrap gap-1.5">
            {tags?.map((tag) => (
              <Badge key={tag} variant="outline" size="tag">
                {tag}
              </Badge>
            ))}
            {priority != null && (
              <Badge variant="outline" size="tag">
                priority: {priority}
              </Badge>
            )}
            {offerMode != null && (
              <Badge variant="outline" size="tag">
                offer: {String(offerMode)}
              </Badge>
            )}
            {model && (
              <Badge variant="outline" size="tag">
                {model}
              </Badge>
            )}
            {modelTier && (
              <Badge variant="outline" size="tag">
                tier: {modelTierLabel(modelTier)}
              </Badge>
            )}
            {profile && (
              <Badge variant="outline" size="tag">
                profile: {profile}
              </Badge>
            )}
            {modelGroup && (
              <Badge variant="outline" size="tag">
                group: {modelGroup}
              </Badge>
            )}
          </div>
        )}

        {dir && (
          <div className="text-xs">
            <span className="text-muted-foreground">Dir: </span>
            <span className="font-mono">{dir}</span>
          </div>
        )}

        {vcsRepo && (
          <div className="text-xs">
            <span className="text-muted-foreground">Repo: </span>
            <span className="font-mono">{vcsRepo}</span>
          </div>
        )}

        {outputSchema && (
          <div className="space-y-1.5">
            <button
              type="button"
              onClick={() => setParam("outputSchema", outputSchemaOpen ? "" : "true")}
              className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
            >
              {outputSchemaOpen ? (
                <ChevronDown className="h-3 w-3" />
              ) : (
                <ChevronRight className="h-3 w-3" />
              )}
              Output Schema
            </button>
            {outputSchemaOpen && (
              <JsonTree data={outputSchema} defaultExpandDepth={2} maxHeight="200px" />
            )}
          </div>
        )}
      </div>
    </InspectorSection>
  );
}

function ScriptConfig({ config }: { config: Record<string, unknown> }) {
  const { theme } = useTheme();
  // Schema uses `script` (the code) + `runtime` ("bash" | "ts" | "python").
  // Tolerate `command` as a fallback for older/looser configs.
  const code =
    typeof config.script === "string"
      ? config.script
      : typeof config.command === "string"
        ? config.command
        : null;
  const runtime = typeof config.runtime === "string" ? config.runtime : null;
  const timeout = typeof config.timeout === "number" ? config.timeout : null;
  const cwd = typeof config.cwd === "string" ? config.cwd : null;
  const args = Array.isArray(config.args) ? (config.args as string[]) : null;
  const language = runtimeToLanguage(runtime, code ?? "");
  const lineCount = code ? code.split("\n").length : 0;
  const editorHeight = Math.min(Math.max(lineCount * 19 + 16, 100), 400);

  return (
    <InspectorSection label="Configuration">
      <div className="space-y-2">
        {code && (
          <div className="rounded-md border overflow-hidden bg-card">
            <div className="flex items-center justify-between px-3 py-1.5 border-b border-border bg-muted text-muted-foreground">
              <span className="text-[10px] font-mono uppercase tracking-wide">
                {runtime ?? language}
              </span>
              <div className="flex items-center gap-3">
                <span className="text-[10px] font-mono text-muted-foreground/70">
                  {lineCount} {lineCount === 1 ? "line" : "lines"}
                </span>
                <CopyIconButton value={code} />
              </div>
            </div>
            <Editor
              language={language}
              theme={MONACO_GITHUB_THEME[theme]}
              value={code}
              height={`${editorHeight}px`}
              beforeMount={(monaco) => {
                defineGithubThemes(monaco);
              }}
              options={{
                readOnly: true,
                minimap: { enabled: false },
                scrollBeyondLastLine: false,
                fontSize: 12,
                lineNumbers: "on",
                wordWrap: "on",
                automaticLayout: true,
                padding: { top: 8, bottom: 8 },
                folding: false,
                renderLineHighlight: "none",
                scrollbar: { vertical: "auto", horizontal: "auto" },
                overviewRulerLanes: 0,
              }}
            />
          </div>
        )}
        <div className="flex flex-wrap gap-1.5">
          {runtime && (
            <Badge variant="outline" size="tag" className="font-mono">
              runtime: {runtime}
            </Badge>
          )}
          {timeout != null && (
            <Badge variant="outline" size="tag">
              timeout: {timeout}ms
            </Badge>
          )}
          {cwd && (
            <Badge variant="outline" size="tag" className="font-mono">
              cwd: {cwd}
            </Badge>
          )}
        </div>
        {args && args.length > 0 && (
          <div className="text-xs">
            <span className="text-muted-foreground">Args: </span>
            <span className="font-mono">{args.join(" ")}</span>
          </div>
        )}
      </div>
    </InspectorSection>
  );
}

function runtimeToLanguage(runtime: string | null, code: string): string {
  if (runtime === "bash") return "shell";
  if (runtime === "python") return "python";
  if (runtime === "ts") return "typescript";
  // Fallback: shebang sniffing
  const trimmed = code.trimStart();
  if (trimmed.startsWith("#!/usr/bin/env python") || trimmed.startsWith("#!/usr/bin/python"))
    return "python";
  if (trimmed.startsWith("#!/usr/bin/env node") || trimmed.startsWith("#!/usr/bin/node"))
    return "javascript";
  if (trimmed.startsWith("#!/usr/bin/env bun") || trimmed.startsWith("#!/usr/bin/env ts"))
    return "typescript";
  return "shell";
}

function SubWorkflowConfig({ config }: { config: Record<string, unknown> }) {
  const workflowId = subWorkflowTargetId(config);
  const { data: workflows, isLoading } = useWorkflows();
  const target = workflowId ? workflows?.find((w) => w.id === workflowId) : undefined;
  const inputs = config.inputs != null && typeof config.inputs === "object" ? config.inputs : null;

  return (
    <InspectorSection label="Configuration">
      <div className="space-y-3">
        {workflowId && (
          <div className="text-xs space-y-0.5">
            <span className="text-muted-foreground">Runs workflow: </span>
            <Link to={`/workflows/${workflowId}`} className="text-primary hover:underline">
              {target?.name ?? (isLoading ? "…" : "Unknown workflow")}
            </Link>
            <div className="font-mono text-[10px] text-muted-foreground">{workflowId}</div>
          </div>
        )}
        {inputs && Object.keys(inputs).length > 0 && (
          <div className="space-y-1">
            <span className="text-[10px] text-muted-foreground uppercase tracking-wide">
              Child inputs
            </span>
            <JsonTree data={inputs} defaultExpandDepth={2} maxHeight="200px" />
          </div>
        )}
      </div>
    </InspectorSection>
  );
}

function RawLlmConfig({ config }: { config: Record<string, unknown> }) {
  const prompt = typeof config.prompt === "string" ? config.prompt : null;
  const model = typeof config.model === "string" ? config.model : null;

  return (
    <InspectorSection label="Configuration">
      <div className="space-y-3">
        {prompt && <HighlightedTemplate text={prompt} />}
        {model && (
          <Badge variant="outline" size="tag">
            {model}
          </Badge>
        )}
      </div>
    </InspectorSection>
  );
}

function HitlNodeConfig({ config }: { config: Record<string, unknown> }) {
  const title = typeof config.title === "string" ? config.title : null;
  const questions = Array.isArray(config.questions)
    ? (config.questions as Array<{
        id?: string;
        type?: string;
        label?: string;
        description?: string;
        options?: string[];
      }>)
    : null;

  return (
    <InspectorSection label="Configuration">
      <div className="space-y-3">
        {title && (
          <div className="space-y-1">
            <span className="text-[10px] text-muted-foreground uppercase tracking-wide">
              Approval Title
            </span>
            <div className="bg-muted rounded-md p-3 text-xs">{title}</div>
          </div>
        )}
        {questions && questions.length > 0 && (
          <div className="space-y-1.5">
            <span className="text-[10px] text-muted-foreground uppercase tracking-wide">
              Questions ({questions.length})
            </span>
            <div className="space-y-1.5">
              {questions.map((q, i) => (
                <div
                  key={q.id ?? i}
                  className="rounded-md border border-border/50 px-3 py-2 space-y-1"
                >
                  <div className="flex items-center gap-2">
                    <Badge variant="outline" size="tag" className="shrink-0">
                      {q.type ?? "unknown"}
                    </Badge>
                    <span className="text-xs font-medium">
                      {q.label ?? q.id ?? `Question ${i + 1}`}
                    </span>
                  </div>
                  {q.description && (
                    <p className="text-[10px] text-muted-foreground">{q.description}</p>
                  )}
                  {q.options && q.options.length > 0 && (
                    <div className="flex flex-wrap gap-1 pt-0.5">
                      {q.options.map((opt) => (
                        <Badge
                          key={opt}
                          variant="outline"
                          className="text-[8px] px-1 py-0 h-4 font-normal leading-none items-center text-muted-foreground"
                        >
                          {opt}
                        </Badge>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </InspectorSection>
  );
}

function NotifyNodeConfig({ config }: { config: Record<string, unknown> }) {
  const channel = typeof config.channel === "string" ? config.channel : null;
  // Schema field is `template`. Tolerate `message` as a legacy alias.
  const template =
    typeof config.template === "string"
      ? config.template
      : typeof config.message === "string"
        ? config.message
        : null;
  const target = typeof config.target === "string" ? config.target : null;
  const ChannelIcon = channelIcon(channel);

  return (
    <InspectorSection label="Configuration">
      <div className="space-y-3">
        {template && <HighlightedTemplate text={template} />}

        {(channel || target) && (
          <div className="flex items-center gap-2 text-xs flex-wrap">
            {ChannelIcon && <ChannelIcon className="h-3.5 w-3.5 text-action-notify shrink-0" />}
            {channel && (
              <>
                <span className="text-muted-foreground">Channel:</span>
                <Badge variant="outline" size="tag" className="font-mono">
                  {channel}
                </Badge>
              </>
            )}
            {target && (
              <span className="font-mono text-muted-foreground truncate" title={target}>
                {target}
              </span>
            )}
          </div>
        )}
      </div>
    </InspectorSection>
  );
}

function channelIcon(channel: string | null): React.ElementType | null {
  if (!channel) return null;
  const c = channel.toLowerCase();
  if (c === "slack") return MessageSquare;
  if (c === "email" || c === "mail") return Mail;
  if (c === "webhook" || c === "http") return Webhook;
  return Bell;
}

function PropertyMatchConfig({ config }: { config: Record<string, unknown> }) {
  const conditions = Array.isArray(config.conditions)
    ? (config.conditions as Array<{
        field?: string;
        op?: string;
        value?: unknown;
      }>)
    : null;
  const mode = typeof config.mode === "string" ? config.mode : "all";

  return (
    <InspectorSection label="Configuration">
      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <span className="text-xs text-muted-foreground">Mode:</span>
          <Badge variant="outline" size="tag">
            {mode.toUpperCase()}
          </Badge>
        </div>
        {conditions && conditions.length > 0 && (
          <div className="space-y-1.5">
            {conditions.map((cond, i) => (
              <div
                key={i}
                className="rounded-md bg-muted px-3 py-2 font-mono text-xs flex items-center gap-2 flex-wrap"
              >
                <span className="text-foreground">{cond.field ?? "?"}</span>
                <span className="text-status-active-strong">{cond.op ?? "?"}</span>
                {cond.value !== undefined && (
                  <span className="text-muted-foreground">{JSON.stringify(cond.value)}</span>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </InspectorSection>
  );
}

// --- Connections display ---

function ConnectionsDisplay({
  next,
  resolveLabel,
}: {
  next: string | string[] | Record<string, string>;
  resolveLabel: (id: string) => string;
}) {
  if (typeof next === "string") {
    return (
      <div className="text-xs flex items-center gap-2 font-mono">
        <span className="text-muted-foreground">Next:</span>
        <span className="text-muted-foreground">&rarr;</span>
        <span>{resolveLabel(next)}</span>
      </div>
    );
  }

  if (Array.isArray(next)) {
    return (
      <div className="space-y-1">
        {next.map((nodeId) => (
          <div key={nodeId} className="text-xs flex items-center gap-2 font-mono">
            <span className="text-muted-foreground">Next:</span>
            <span className="text-muted-foreground">&rarr;</span>
            <span>{resolveLabel(nodeId)}</span>
          </div>
        ))}
      </div>
    );
  }

  // Record<string, string> — port-based routing
  const entries = Object.entries(next);
  return (
    <div className="space-y-1">
      {entries.map(([port, nodeId]) => (
        <div key={port} className="text-xs flex items-center gap-2 font-mono">
          <span className="text-muted-foreground">Port &ldquo;{port}&rdquo;:</span>
          <span className="text-muted-foreground">&rarr;</span>
          <span>{resolveLabel(nodeId)}</span>
        </div>
      ))}
    </div>
  );
}

function InspectorSection({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <span className="text-xs text-muted-foreground uppercase tracking-wide">{label}</span>
      {children}
    </div>
  );
}

// --- Workflow Metadata ---

/**
 * Single-line metadata strip shown at the top of the Definition tab. Just a
 * pulse-check — full details (HMAC secrets, trigger schema, etc.) live in the
 * Triggers tab.
 */
function WorkflowMetaSummary({
  triggers,
  cooldown,
  input,
  triggerSchema,
}: {
  triggers: TriggerConfig[];
  cooldown?: CooldownConfig;
  input?: Record<string, string>;
  triggerSchema?: Record<string, unknown>;
}) {
  const hasAny =
    triggers.length > 0 ||
    cooldown != null ||
    (input != null && Object.keys(input).length > 0) ||
    triggerSchema != null;
  if (!hasAny) return null;

  const triggerSummary =
    triggers.length === 0
      ? null
      : triggers
          .map((t) => {
            if (t.type === "webhook") return "webhook";
            if (t.type === "schedule")
              return t.scheduleId ? `schedule ${t.scheduleId}` : "schedule";
            return t.type;
          })
          .join(", ");

  const inputCount = input != null ? Object.keys(input).length : 0;

  return (
    <div className="shrink-0 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      {triggerSummary && (
        <div className="flex items-center gap-1.5">
          <span className="uppercase tracking-wide text-[10px]">Triggers:</span>
          <span className="font-mono text-foreground">{triggerSummary}</span>
        </div>
      )}
      {cooldown != null && (
        <div className="flex items-center gap-1.5">
          <span className="uppercase tracking-wide text-[10px]">Cooldown:</span>
          <span className="font-mono text-foreground">{formatCooldown(cooldown)}</span>
        </div>
      )}
      {inputCount > 0 && (
        <div className="flex items-center gap-1.5">
          <span className="uppercase tracking-wide text-[10px]">Input:</span>
          <span className="font-mono text-foreground">
            {inputCount} {inputCount === 1 ? "variable" : "variables"}
          </span>
        </div>
      )}
      {triggerSchema != null && (
        <div className="flex items-center gap-1.5">
          <span className="uppercase tracking-wide text-[10px]">Schema:</span>
          <span className="font-mono text-foreground">defined</span>
        </div>
      )}
    </div>
  );
}

/**
 * Top-bar Trigger button.
 *
 * If the workflow has a `triggerSchema` with `required` fields, sending the
 * default `{}` payload is guaranteed to fail the validator → 400. We disable
 * the button and surface a tooltip pointing the user at the Triggers tab,
 * where the payload tester (Phase 5) lets them craft a matching object.
 *
 * If `triggerSchema == null` OR is present but has no `required` array, the
 * empty payload is accepted by the validator and the button keeps its
 * pre-existing one-click behavior.
 */
function TopBarTriggerButton({
  workflowId,
  enabled,
  triggerSchema,
  triggerWorkflow,
  onSchemaRequired,
}: {
  workflowId: string;
  enabled: boolean;
  triggerSchema?: Record<string, unknown>;
  triggerWorkflow: ReturnType<typeof useTriggerWorkflow>;
  onSchemaRequired: () => void;
}) {
  const required = useMemo<string[]>(() => {
    if (triggerSchema == null) return [];
    const r = (triggerSchema as { required?: unknown }).required;
    return Array.isArray(r) ? r.filter((x): x is string => typeof x === "string") : [];
  }, [triggerSchema]);
  const requiresPayload = required.length > 0;

  if (requiresPayload) {
    // Instead of disabling, route the click to the Triggers tab where the
    // payload tester lets the user craft a matching payload. Tooltip names
    // the required fields so the intent is visible without a click.
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="outline"
            size="sm"
            onClick={onSchemaRequired}
            data-testid="top-bar-trigger-button-guarded"
          >
            <Play className="h-3 w-3 mr-1" /> Trigger
          </Button>
        </TooltipTrigger>
        <TooltipContent>
          <p className="max-w-xs">
            Trigger schema requires {required.join(", ")}. Opens the Triggers tab so you can craft a
            matching payload.
          </p>
        </TooltipContent>
      </Tooltip>
    );
  }

  return (
    <Button
      variant="outline"
      size="sm"
      onClick={() =>
        triggerWorkflow.mutate(
          { id: workflowId },
          // A refused trigger starts nothing, so say why (for example a fork caller lock).
          {
            onError: (error) => toast.error(automationErrorText(error.message, "workflow")),
          },
        )
      }
      disabled={!enabled || triggerWorkflow.isPending}
      data-testid="top-bar-trigger-button"
    >
      <Play className="h-3 w-3 mr-1" /> Trigger
    </Button>
  );
}

/**
 * Full Triggers tab — one card per trigger plus cooldown, input variables, and
 * the trigger schema. Webhook triggers reuse the existing badge/modal so the
 * URL + HMAC secret remain copy-able.
 */
/**
 * Forward link: schedules with `targetType='workflow'` that natively target
 * this workflow. Complements the reverse link shown above (this workflow's
 * own `triggers[].scheduleId` bindings, which a schedule doesn't know about).
 */
function LinkedSchedulesSection({ workflowId }: { workflowId: string }) {
  const { data: schedules } = useScheduledTasks({
    targetType: "workflow",
    workflowId,
  });

  if (!schedules || schedules.length === 0) return null;

  return (
    <section className="space-y-2">
      <h3 className="text-sm font-semibold">Linked Schedules ({schedules.length})</h3>
      <div className="space-y-2">
        {schedules.map((s) => (
          <Link
            key={s.id}
            to={`/schedules/${s.id}`}
            className="flex items-center justify-between gap-2 rounded-lg border bg-card p-3 text-sm hover:bg-accent/50 transition-colors"
          >
            <span className="font-medium">{s.name}</span>
            <span className="text-xs text-muted-foreground">
              {s.nextRunAt ? `next: ${formatSmartTime(s.nextRunAt)}` : s.enabled ? "—" : "disabled"}
            </span>
          </Link>
        ))}
      </div>
    </section>
  );
}

function TriggersDetailPanel({
  workflowId,
  triggers,
  cooldown,
  input,
  triggerSchema,
  schemaEditable = true,
}: {
  workflowId: string;
  triggers: TriggerConfig[];
  cooldown?: CooldownConfig;
  input?: Record<string, string>;
  triggerSchema?: Record<string, unknown>;
  /** False on a managed workflow: the extension owns the schema. */
  schemaEditable?: boolean;
}) {
  return (
    <ScrollArea className="flex-1 min-h-0">
      <div className="p-4 space-y-4">
        <section className="space-y-2">
          <h3 className="text-sm font-semibold">Triggers ({triggers.length})</h3>
          {triggers.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No triggers configured. The workflow can only be invoked manually.
            </p>
          ) : (
            <div className="space-y-2">
              {triggers.map((t, i) => (
                <TriggerCard key={i} workflowId={workflowId} trigger={t} />
              ))}
            </div>
          )}
        </section>

        <LinkedSchedulesSection workflowId={workflowId} />

        {cooldown != null && (
          <section className="space-y-2">
            <h3 className="text-sm font-semibold">Cooldown</h3>
            <div className="rounded-lg border bg-card p-3 text-xs">
              <span className="text-muted-foreground">Minimum interval between runs: </span>
              <span className="font-mono font-medium">{formatCooldown(cooldown)}</span>
            </div>
          </section>
        )}

        {input != null && Object.keys(input).length > 0 && (
          <section className="space-y-2">
            <h3 className="text-sm font-semibold">Input variables</h3>
            <div className="rounded-lg border bg-card p-3">
              <JsonTree data={input} defaultExpandDepth={2} maxHeight="200px" />
            </div>
          </section>
        )}

        <TriggerSchemaSection
          workflowId={workflowId}
          triggerSchema={triggerSchema}
          editable={schemaEditable}
        />
      </div>
    </ScrollArea>
  );
}

/**
 * Editable Monaco JSON editor with the same theming as the read-only Editors
 * elsewhere in this file. Used by the trigger-schema editor and the payload
 * tester so both surfaces get JSON syntax highlighting + bracket matching.
 */
function JsonMonacoEditor({
  value,
  onChange,
  height,
  readOnly = false,
  testId,
}: {
  value: string;
  onChange: (next: string) => void;
  height: number;
  readOnly?: boolean;
  testId?: string;
}) {
  const { theme } = useTheme();
  return (
    <div className="rounded-md overflow-hidden border border-border" data-testid={testId}>
      <Editor
        language="json"
        theme={MONACO_GITHUB_THEME[theme]}
        value={value}
        height={`${height}px`}
        onChange={(v) => onChange(v ?? "")}
        beforeMount={(monaco) => {
          defineGithubThemes(monaco);
        }}
        options={{
          readOnly,
          minimap: { enabled: false },
          scrollBeyondLastLine: false,
          fontSize: 12,
          lineNumbers: "on",
          wordWrap: "on",
          automaticLayout: true,
          padding: { top: 8, bottom: 8 },
          folding: false,
          renderLineHighlight: "none",
          scrollbar: { vertical: "auto", horizontal: "auto" },
          overviewRulerLanes: 0,
        }}
      />
    </div>
  );
}

/**
 * Generate a placeholder JSON value that satisfies the supported subset of our
 * `triggerSchema` validator (`type`/`required`/`properties`/`enum`/`const`/`items`).
 * Honors `const` and the first `enum` value when present; otherwise picks a
 * type-appropriate default. Recurses into objects + arrays. Returns `null` for
 * unknown types so the user can spot what to fill in. This is a hint, not a
 * guarantee — the user is expected to edit before sending.
 */
function sampleFromSchema(schema: unknown): unknown {
  if (schema == null || typeof schema !== "object") return null;
  const s = schema as Record<string, unknown>;
  if ("const" in s) return s.const;
  if (Array.isArray(s.enum) && s.enum.length > 0) return s.enum[0];
  const type = typeof s.type === "string" ? s.type : "object";
  switch (type) {
    case "object": {
      const out: Record<string, unknown> = {};
      const props = (s.properties as Record<string, unknown> | undefined) ?? {};
      const required = Array.isArray(s.required)
        ? s.required.filter((k): k is string => typeof k === "string")
        : Object.keys(props);
      for (const key of required) {
        out[key] = sampleFromSchema(props[key]);
      }
      return out;
    }
    case "array":
      return [sampleFromSchema(s.items)];
    case "string":
      return "example";
    case "number":
    case "integer":
      return 0;
    case "boolean":
      return false;
    case "null":
      return null;
    default:
      return null;
  }
}

/**
 * Trigger-schema editor + payload tester for a workflow.
 *
 * Always rendered (so a schema-less workflow can have one added). Splits into:
 *   - Read view: `JsonTree` of the current schema, plus Edit / Clear buttons.
 *   - Edit view: Monaco JSON editor with Save / Cancel and inline parse errors.
 *   - Tester (only when a schema is set): Monaco JSON payload + debounced
 *     dry-run validation (calls `/trigger/validate`) + Send trigger button
 *     (creates a real run) + bulleted error list from `TriggerSchemaApiError`.
 */
function TriggerSchemaSection({
  workflowId,
  triggerSchema,
  editable = true,
}: {
  workflowId: string;
  triggerSchema?: Record<string, unknown>;
  /** False shows the schema read-only, with no Edit and no Clear schema. */
  editable?: boolean;
}) {
  const updateWorkflow = useUpdateWorkflow();
  const triggerWorkflow = useTriggerWorkflow();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [parseError, setParseError] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);

  // Tester state — only meaningful when a schema is set.
  const [testPayload, setTestPayload] = useState("{}");
  const [testParseError, setTestParseError] = useState<string | null>(null);
  const [testValidationDetails, setTestValidationDetails] = useState<string[] | null>(null);
  const [testGenericError, setTestGenericError] = useState<string | null>(null);
  const [testSuccessRunId, setTestSuccessRunId] = useState<string | null>(null);

  // Live (debounced) dry-run validation as the user edits the payload.
  type LiveStatus = "idle" | "syntax-error" | "validating" | "valid" | "invalid";
  const [liveStatus, setLiveStatus] = useState<LiveStatus>("idle");
  const [liveDetails, setLiveDetails] = useState<string[]>([]);
  const liveSeqRef = useRef(0);

  useEffect(() => {
    if (triggerSchema == null) {
      setLiveStatus("idle");
      setLiveDetails([]);
      return;
    }
    // Try to parse first — if invalid JSON, mark syntax-error without hitting the server.
    let parsed: unknown;
    try {
      parsed = JSON.parse(testPayload);
    } catch {
      setLiveStatus("syntax-error");
      setLiveDetails([]);
      return;
    }
    setLiveStatus("validating");
    const mySeq = ++liveSeqRef.current;
    const handle = setTimeout(() => {
      api
        .validateTriggerData(workflowId, parsed)
        .then(() => {
          if (mySeq === liveSeqRef.current) {
            setLiveStatus("valid");
            setLiveDetails([]);
          }
        })
        .catch((err) => {
          if (mySeq !== liveSeqRef.current) return;
          if (err instanceof TriggerSchemaApiError) {
            setLiveStatus("invalid");
            setLiveDetails(err.details.length > 0 ? err.details : [err.validationMessage]);
          } else {
            // Network or other error — don't block sending; clear live status.
            setLiveStatus("idle");
            setLiveDetails([]);
          }
        });
    }, 300);
    return () => clearTimeout(handle);
  }, [testPayload, triggerSchema, workflowId]);

  function startEdit() {
    setDraft(JSON.stringify(triggerSchema ?? {}, null, 2));
    setParseError(null);
    setEditing(true);
  }

  function cancelEdit() {
    setEditing(false);
    setParseError(null);
  }

  function saveEdit() {
    let parsed: unknown;
    try {
      parsed = JSON.parse(draft);
    } catch (e) {
      setParseError(e instanceof Error ? e.message : String(e));
      return;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      setParseError("triggerSchema must be a JSON object (use 'Clear schema' to remove it).");
      return;
    }
    setParseError(null);
    updateWorkflow.mutate(
      {
        id: workflowId,
        data: { triggerSchema: parsed as Record<string, unknown> },
      },
      {
        onSuccess: () => {
          toast.success("Trigger schema saved");
          setEditing(false);
        },
        onError: (err) => {
          toast.error(err instanceof Error ? err.message : "Failed to save trigger schema");
        },
      },
    );
  }

  function confirmClearSchema() {
    updateWorkflow.mutate(
      { id: workflowId, data: { triggerSchema: null } },
      {
        onSuccess: () => {
          toast.success("Trigger schema cleared");
          setConfirmClear(false);
          setEditing(false);
        },
        onError: (err) => {
          toast.error(err instanceof Error ? err.message : "Failed to clear trigger schema");
        },
      },
    );
  }

  function runTest() {
    setTestParseError(null);
    setTestValidationDetails(null);
    setTestGenericError(null);
    setTestSuccessRunId(null);
    let parsed: unknown;
    try {
      parsed = JSON.parse(testPayload);
    } catch (e) {
      setTestParseError(e instanceof Error ? e.message : String(e));
      return;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      setTestParseError("Payload must be a JSON object.");
      return;
    }
    triggerWorkflow.mutate(
      { id: workflowId, triggerData: parsed as Record<string, unknown> },
      {
        onSuccess: (data) => {
          setTestSuccessRunId(data.runId);
          toast.success("Workflow triggered");
        },
        onError: (err) => {
          if (err instanceof TriggerSchemaApiError) {
            setTestValidationDetails(
              err.details.length > 0 ? err.details : [err.validationMessage],
            );
          } else {
            setTestGenericError(
              err instanceof Error ? automationErrorText(err.message, "workflow") : String(err),
            );
          }
        },
      },
    );
  }

  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Trigger schema</h3>
        {!editing && editable && (
          <div className="flex items-center gap-1.5">
            <Button variant="outline" size="sm" onClick={startEdit}>
              Edit
            </Button>
            {triggerSchema != null && (
              <Button variant="destructive-outline" size="sm" onClick={() => setConfirmClear(true)}>
                Clear schema
              </Button>
            )}
          </div>
        )}
      </div>
      <p className="text-xs text-muted-foreground">
        Validates the payload sent to this workflow before any node runs. Validator supports{" "}
        <code className="font-mono">type</code>, <code className="font-mono">required</code>,{" "}
        <code className="font-mono">properties</code>, <code className="font-mono">enum</code>,{" "}
        <code className="font-mono">const</code>, <code className="font-mono">items</code>. Other
        JSON-Schema keywords are silently ignored.
      </p>

      {editing && editable ? (
        <div className="space-y-2">
          <JsonMonacoEditor
            value={draft}
            onChange={(v) => {
              setDraft(v);
              if (parseError) setParseError(null);
            }}
            height={280}
            testId="trigger-schema-editor"
          />
          {parseError && (
            <p
              className="text-xs text-destructive font-mono"
              data-testid="trigger-schema-parse-error"
            >
              {parseError}
            </p>
          )}
          <div className="flex items-center gap-1.5">
            <Button size="sm" onClick={saveEdit} disabled={updateWorkflow.isPending}>
              {updateWorkflow.isPending ? "Saving…" : "Save"}
            </Button>
            <Button variant="outline" size="sm" onClick={cancelEdit}>
              Cancel
            </Button>
          </div>
        </div>
      ) : triggerSchema != null ? (
        <div className="rounded-lg border bg-card p-3">
          <JsonTree data={triggerSchema} defaultExpandDepth={2} maxHeight="400px" />
        </div>
      ) : (
        <div className="rounded-lg border border-dashed bg-card p-3 text-xs text-muted-foreground">
          No trigger schema set. This workflow accepts any payload.
          {editable && (
            <>
              {" "}
              Click <span className="font-medium">Edit</span> to add one.
            </>
          )}
        </div>
      )}

      {/* Payload tester — only meaningful when a schema is set. */}
      {triggerSchema != null && !editing && (
        <div
          className="space-y-2 rounded-lg border bg-card p-3"
          data-testid="trigger-schema-tester"
        >
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Send trigger
            </h4>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                const sample = sampleFromSchema(triggerSchema);
                setTestPayload(JSON.stringify(sample, null, 2));
                setTestParseError(null);
              }}
              data-testid="trigger-schema-use-sample"
              title="Generate a sample payload that matches the current trigger schema"
            >
              Use sample
            </Button>
          </div>
          <div
            className="rounded-md border border-status-active/40 bg-status-active/10 px-2 py-1.5 text-xs text-status-active-strong"
            data-testid="trigger-schema-real-run-warning"
          >
            <strong className="font-semibold">Heads up:</strong> clicking <em>Send trigger</em>{" "}
            starts a <strong>real workflow run</strong> with this payload — any nodes (Slack
            messages, GitHub actions, agent tasks, etc.) will fire. Use the live validator below to
            check the payload before sending; nothing runs until you click the button.
          </div>
          <JsonMonacoEditor
            value={testPayload}
            onChange={(v) => {
              setTestPayload(v);
              if (testParseError) setTestParseError(null);
            }}
            height={200}
            testId="trigger-schema-test-payload"
          />
          {/* Live (debounced) dry-run validation result */}
          {liveStatus === "syntax-error" && (
            <p
              className="text-xs text-destructive font-mono"
              data-testid="trigger-schema-live-syntax-error"
            >
              Invalid JSON syntax — fix before sending.
            </p>
          )}
          {liveStatus === "validating" && (
            <p
              className="text-xs text-muted-foreground"
              data-testid="trigger-schema-live-validating"
            >
              Validating…
            </p>
          )}
          {liveStatus === "valid" && (
            <p
              className="text-xs text-status-success-strong flex items-center gap-1"
              data-testid="trigger-schema-live-valid"
            >
              <Check className="h-3 w-3" /> Payload matches the schema. Safe to send.
            </p>
          )}
          {liveStatus === "invalid" && liveDetails.length > 0 && (
            <div
              className="rounded-md border border-destructive/40 bg-destructive/5 p-2"
              data-testid="trigger-schema-live-invalid"
            >
              <p className="text-xs font-semibold text-destructive mb-1">
                Payload would be rejected:
              </p>
              <ul className="list-disc list-inside text-xs text-destructive font-mono space-y-0.5">
                {liveDetails.map((d, i) => (
                  <li key={`${i}-${d}`}>{d}</li>
                ))}
              </ul>
            </div>
          )}
          <div className="flex items-center gap-1.5">
            <Button
              size="sm"
              onClick={runTest}
              disabled={
                triggerWorkflow.isPending ||
                liveStatus === "syntax-error" ||
                liveStatus === "invalid"
              }
              data-testid="trigger-schema-send-button"
            >
              <Play className="h-3 w-3 mr-1" />
              {triggerWorkflow.isPending ? "Sending…" : "Send trigger"}
            </Button>
          </div>
          {testParseError && (
            <p
              className="text-xs text-destructive font-mono"
              data-testid="trigger-schema-test-parse-error"
            >
              {testParseError}
            </p>
          )}
          {testValidationDetails && (
            <div
              className="rounded-md border border-destructive/40 bg-destructive/5 p-2"
              data-testid="trigger-schema-test-validation-error"
            >
              <p className="text-xs font-semibold text-destructive mb-1">
                Trigger schema validation failed
              </p>
              <ul className="list-disc list-inside text-xs text-destructive font-mono space-y-0.5">
                {testValidationDetails.map((d, i) => (
                  <li key={`${i}-${d}`}>{d}</li>
                ))}
              </ul>
            </div>
          )}
          {testGenericError && (
            <p
              className="text-xs text-destructive font-mono"
              data-testid="trigger-schema-test-generic-error"
            >
              {testGenericError}
            </p>
          )}
          {testSuccessRunId && (
            <div
              className="rounded-md border border-status-success/30 bg-status-success/5 p-2 text-xs"
              data-testid="trigger-schema-test-success"
            >
              <span className="text-muted-foreground">Run started: </span>
              <a
                className="font-mono text-status-success-strong hover:underline"
                href={`/workflow-runs/${testSuccessRunId}`}
              >
                {testSuccessRunId}
              </a>
            </div>
          )}
        </div>
      )}

      <AlertDialog open={confirmClear} onOpenChange={setConfirmClear}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Clear trigger schema?</AlertDialogTitle>
            <AlertDialogDescription>
              The workflow will accept any payload until a new schema is set. Existing trigger
              configurations are unaffected.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={confirmClearSchema} disabled={updateWorkflow.isPending}>
              {updateWorkflow.isPending ? "Clearing…" : "Clear schema"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

function TriggerCard({ workflowId, trigger }: { workflowId: string; trigger: TriggerConfig }) {
  if (trigger.type === "webhook") {
    const apiUrl = getConfig().apiUrl.replace(/\/$/, "");
    const webhookUrl = `${apiUrl}/api/webhooks/${workflowId}`;
    const verification = getWebhookVerificationDisplay(trigger);
    return (
      <div className="rounded-lg border bg-card p-4 space-y-3">
        <div className="flex items-center gap-2">
          <Webhook className="h-4 w-4 text-status-success-strong" />
          <Badge variant="outline" size="tag" className="font-mono">
            webhook
          </Badge>
        </div>
        <div className="space-y-3">
          <CopyableField label="POST URL" value={webhookUrl} />
          {trigger.hmacSecret ? (
            <>
              <CopyableField label="Verification format" value={verification.formatLabel} />
              <CopyableField label="Verification header" value={verification.header} />
              {verification.toleranceSeconds !== undefined && (
                <CopyableField
                  label="Timestamp tolerance"
                  value={`${verification.toleranceSeconds}s`}
                />
              )}
              <SecretField label={verification.secretLabel} value={trigger.hmacSecret} />
              <p className="text-[11px] text-muted-foreground leading-relaxed">
                {verification.hint}
              </p>
            </>
          ) : (
            <p className="text-xs text-muted-foreground">
              No HMAC secret is configured for this trigger.
            </p>
          )}
        </div>
      </div>
    );
  }

  if (trigger.type === "schedule") {
    return (
      <div className="rounded-lg border bg-card p-4 space-y-2">
        <div className="flex items-center gap-2">
          <Badge variant="outline" size="tag" className="font-mono">
            schedule
          </Badge>
          {trigger.scheduleId && <span className="font-mono text-xs">{trigger.scheduleId}</span>}
        </div>
        <p className="text-xs text-muted-foreground">
          {trigger.scheduleId
            ? "Runs on the cron schedule defined by the linked schedule entry."
            : "Schedule trigger without a schedule ID — link a schedule to activate it."}
        </p>
      </div>
    );
  }

  return (
    <div className="rounded-lg border bg-card p-4">
      <Badge variant="outline" size="tag" className="font-mono">
        {(trigger as TriggerConfig).type}
      </Badge>
    </div>
  );
}

function getWebhookVerificationDisplay(trigger: TriggerConfig): {
  formatLabel: string;
  header: string;
  toleranceSeconds?: number;
  secretLabel: string;
  hint: ReactNode;
} {
  const verification: WebhookVerification | undefined = trigger.verification;

  if (!verification) {
    const header = trigger.hmacHeader ?? "X-Hub-Signature-256";
    return {
      formatLabel: "hmac-sha256 (legacy)",
      header,
      secretLabel: "HMAC secret",
      hint: (
        <>
          Sign the raw request body with HMAC-SHA256 using the secret, then send the digest as{" "}
          <code className="font-mono">{header}: sha256=&lt;hex&gt;</code>.
        </>
      ),
    };
  }

  if (verification.format === "timestamped-hmac-sha256") {
    const timestampKey = verification.timestampKey ?? "t";
    const signatureKey = verification.signatureKey ?? "v1";
    return {
      formatLabel: "timestamped-hmac-sha256",
      header: verification.header,
      toleranceSeconds: verification.toleranceSeconds ?? 300,
      secretLabel: "HMAC secret",
      hint: (
        <>
          Sign <code className="font-mono">&lt;timestamp&gt;.&lt;raw body&gt;</code> with
          HMAC-SHA256, then send{" "}
          <code className="font-mono">
            {verification.header}: {timestampKey}=&lt;timestamp&gt;,
            {signatureKey}=&lt;hex&gt;
          </code>
          .
        </>
      ),
    };
  }

  if (verification.format === "standard-webhooks") {
    return {
      formatLabel: "standard-webhooks",
      header: "webhook-signature",
      toleranceSeconds: verification.toleranceSeconds ?? 300,
      secretLabel: "Signing secret",
      hint: (
        <>
          Standard Webhooks sender: sign{" "}
          <code className="font-mono">
            &lt;webhook-id&gt;.&lt;webhook-timestamp&gt;.&lt;raw body&gt;
          </code>{" "}
          with HMAC-SHA256 keyed by the base64 secret (<code className="font-mono">whsec_</code>{" "}
          prefix optional), then send{" "}
          <code className="font-mono">webhook-signature: v1,&lt;base64&gt;</code> with the{" "}
          <code className="font-mono">webhook-id</code> and{" "}
          <code className="font-mono">webhook-timestamp</code> headers.
        </>
      ),
    };
  }

  if (verification.format === "hmac-sha1") {
    const header = verification.header ?? "X-Hub-Signature";
    return {
      formatLabel: "hmac-sha1",
      header,
      secretLabel: "HMAC secret",
      hint: (
        <>
          Sign the raw request body with HMAC-SHA1 using the secret, then send the digest as{" "}
          <code className="font-mono">{header}: sha1=&lt;hex&gt;</code> or bare hex.
        </>
      ),
    };
  }

  if (verification.format === "token-equality") {
    return {
      formatLabel: "token-equality",
      header: verification.header,
      secretLabel: "Shared token",
      hint: (
        <>
          Send the shared token in{" "}
          <code className="font-mono">{verification.header}: &lt;token&gt;</code>.
        </>
      ),
    };
  }

  const header = verification.header ?? "X-Hub-Signature-256";
  return {
    formatLabel: "hmac-sha256",
    header,
    secretLabel: "HMAC secret",
    hint: (
      <>
        Sign the raw request body with HMAC-SHA256 using the secret, then send the digest as{" "}
        <code className="font-mono">{header}: sha256=&lt;hex&gt;</code>.
      </>
    ),
  };
}

// --- Version History ---

function VersionHistory({ workflowId }: { workflowId: string }) {
  const { data: versions, isLoading } = useWorkflowVersions(workflowId);

  if (isLoading) {
    return (
      <div className="space-y-3 p-4">
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-12 w-full" />
      </div>
    );
  }

  if (!versions || versions.length === 0) {
    return (
      <div className="flex-1 flex items-center justify-center p-4">
        <p className="text-sm text-muted-foreground">No version history available</p>
      </div>
    );
  }

  return (
    <ScrollArea className="flex-1 min-h-0">
      <div className="p-4 space-y-2">
        {versions.map((v) => (
          <VersionEntry key={v.id} version={v} />
        ))}
      </div>
    </ScrollArea>
  );
}

function VersionEntry({ version }: { version: WorkflowVersion }) {
  const { searchParams, setParam } = useUrlSearchState();
  const expanded = readStringParam(searchParams, "version") === version.id;

  return (
    <div className="rounded-lg border bg-card">
      <button
        type="button"
        onClick={() => setParam("version", expanded ? "" : version.id)}
        className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-muted/50 transition-colors"
      >
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
        )}
        <Badge variant="outline" size="tag" className="font-mono shrink-0">
          v{version.version}
        </Badge>
        <span className="text-xs text-muted-foreground">{formatSmartTime(version.createdAt)}</span>
        {version.changedByAgentId && (
          <span className="text-xs text-muted-foreground">
            by <AgentLink agentId={version.changedByAgentId} onClick={(e) => e.stopPropagation()} />
          </span>
        )}
      </button>
      {expanded && (
        <div className="px-4 pb-4 pt-0">
          <JsonTree data={version.snapshot} defaultExpandDepth={1} maxHeight="400px" />
        </div>
      )}
    </div>
  );
}

function formatCooldown(c: CooldownConfig): string {
  const parts: string[] = [];
  if (c.hours) parts.push(`${c.hours}h`);
  if (c.minutes) parts.push(`${c.minutes}m`);
  if (c.seconds) parts.push(`${c.seconds}s`);
  return parts.length > 0 ? parts.join(" ") : "none";
}

// CopyIconButton / CopyableField / SecretField now live in
// @/components/shared/copyable-fields (shared with the script API tab).
