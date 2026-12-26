import Editor from "@monaco-editor/react";
import type { ColDef, RowClickedEvent } from "ag-grid-community";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Maximize2,
  MoreHorizontal,
  PanelRightClose,
  PanelRightOpen,
  Play,
  Star,
  Trash2,
  X,
} from "lucide-react";
import { Fragment, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { toast } from "sonner";
import { api, ManagedAssetError, TriggerSchemaApiError } from "@/api/client";
import { LIVE_POLL_MS } from "@/api/hooks/live-poll";
import { useFavoriteToggle } from "@/api/hooks/use-favorites";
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
import { MetaItems } from "@/components/shared/meta-items";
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
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { InfoTip } from "@/components/ui/info-tip";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { nodeTypeLabel, subWorkflowTargetId } from "@/components/workflows/node-summary";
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
import { isAutomationSetupError } from "@/lib/automation-setup";
import { getConfig } from "@/lib/config";
import { modelTierLabel } from "@/lib/model-tiers";
import { defineGithubThemes, MONACO_GITHUB_THEME } from "@/lib/monaco-themes";
import { cn, formatElapsed, formatSmartTime } from "@/lib/utils";
import { ManagedByBadge } from "../../../components/shared/managed-by-badge";
import { ManagedNotice } from "../../../components/shared/managed-notice";
import { canEditField, isManaged } from "../../../lib/managed-assets";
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
  // A write that the managed lock refused: the notice shows it with Detach.
  const [refusal, setRefusal] = useState<ManagedAssetError | null>(null);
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
        cellClass: "font-mono text-xs tabular-nums",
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
      <div className="flex min-h-0 flex-1 flex-col gap-4">
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-9 w-full max-w-md" />
        <Skeleton className="min-h-[300px] w-full flex-1" />
      </div>
    );
  }

  if (!workflow) {
    return <p className="text-muted-foreground">Workflow not found.</p>;
  }

  // An extension manages it: no Delete, and the trigger schema is read-only.
  const managed = isManaged(workflow.managedBy);
  const onWriteError = (error: Error) => {
    if (error instanceof ManagedAssetError) setRefusal(error);
    else toast.error(error.message);
  };
  const toggleEnabled = (checked: boolean) =>
    updateWorkflow.mutate(
      { id: workflow.id, data: { enabled: checked } },
      { onError: onWriteError },
    );

  const tabTriggers = (
    <>
      <TabsTrigger value="definition">Definition</TabsTrigger>
      {/* Only a workflow with required parameters has something to set up. */}
      {(Boolean(workflow.requiredParams?.length) || activeTab === "setup") && (
        <TabsTrigger value="setup">Setup</TabsTrigger>
      )}
      <TabsTrigger value="triggers">
        Triggers
        <TabCount count={workflow.triggers.length} />
      </TabsTrigger>
      <TabsTrigger value="runs">
        Runs
        <TabCount count={runsData?.page.total} />
      </TabsTrigger>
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
                aria-label="Back to workflows"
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
                  {!managed && (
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
                onCheckedChange={toggleEnabled}
              />
              <span className="text-xs text-muted-foreground">
                {workflow.enabled ? "Enabled" : "Disabled"}
              </span>
              <ManagedByBadge managedBy={workflow.managedBy} />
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
                    aria-label="Back to workflows"
                  >
                    <ArrowLeft className="h-4 w-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">Back to workflows</TooltipContent>
              </Tooltip>
              <h1 className="text-xl font-semibold min-w-0 truncate">{workflow.name}</h1>
              <ManagedByBadge managedBy={workflow.managedBy} />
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
                onCheckedChange={toggleEnabled}
              />
              <span className="text-xs text-muted-foreground">
                {workflow.enabled ? "Enabled" : "Disabled"}
              </span>
            </div>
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
              {!managed && (
                <Button variant="destructive-outline" size="sm" onClick={() => setDeleteOpen(true)}>
                  <Trash2 className="h-3 w-3 mr-1" /> Delete
                </Button>
              )}
            </div>
          </div>
        )}
        <ManagedNotice
          className="mt-3"
          kind="workflow"
          id={workflow.id}
          name={workflow.name}
          managedBy={workflow.managedBy}
          refusal={refusal}
          onDetached={() => setRefusal(null)}
        />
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
                <WorkflowMetaSummary triggers={workflow.triggers} cooldown={workflow.cooldown} />
              }
            />
          ) : (
            <>
              {/* Single-line summary; full detail lives in the Triggers tab */}
              <WorkflowMetaSummary triggers={workflow.triggers} cooldown={workflow.cooldown} />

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
                        <h2 className="min-w-0 truncate text-sm font-semibold">
                          {selectedNode ? (selectedNode.label ?? selectedNode.id) : "Inspector"}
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
                            Select a node to see its configuration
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
            onWriteError={onWriteError}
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
            schemaEditable={canEditField("workflow", workflow.managedBy, "triggerSchema")}
            onWriteError={onWriteError}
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
      <AlertDialog open={deleteOpen && !managed} onOpenChange={setDeleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete workflow?</AlertDialogTitle>
            <AlertDialogDescription>
              This deletes <strong>{workflow.name}</strong>. You cannot undo it.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                deleteWorkflow.mutate(workflow.id, {
                  onSuccess: () => navigate("/workflows"),
                  onError: onWriteError,
                });
              }}
            >
              Delete workflow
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
  onWriteError,
}: {
  workflow: {
    id: string;
    requiredParams?: string[];
    params?: Record<string, unknown>;
  };
  focusParam?: string;
  onDraftChange?: (dirty: boolean) => void;
  /** A refused save: the page shows a managed-lock refusal as its notice. */
  onWriteError: (error: Error) => void;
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
                  onError: onWriteError,
                },
              )
            }
          >
            Save parameters
          </Button>
        ) : (
          <p className="text-sm text-muted-foreground">This workflow needs no setup.</p>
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
        {/* The name is the panel's title. */}
        <ConfigFacts
          facts={{
            Type: nodeTypeLabel(node.type),
            ID: <span className="font-mono">{node.id}</span>,
            Mode: executorInfo?.mode,
          }}
        />

        {node.inputs != null && Object.keys(node.inputs).length > 0 && (
          <InspectorSection label="Inputs">
            <div className="rounded-md bg-muted p-3">
              <ConfigFacts className="font-mono" facts={node.inputs} />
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
          <InspectorSection label="Input schema">
            <JsonTree data={node.inputSchema} defaultExpandDepth={1} maxHeight="200px" />
          </InspectorSection>
        )}
        {node.outputSchema != null && Object.keys(node.outputSchema).length > 0 && (
          <InspectorSection label="Output schema">
            <JsonTree data={node.outputSchema} defaultExpandDepth={1} maxHeight="200px" />
          </InspectorSection>
        )}

        {/* Raw configuration (collapsed) */}
        <div className="space-y-1.5">
          <button
            type="button"
            onClick={() => setParam("rawConfig", rawConfigOpen ? "" : "true")}
            aria-expanded={rawConfigOpen}
            className="flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground transition-colors"
          >
            {rawConfigOpen ? (
              <ChevronDown className="h-3 w-3" />
            ) : (
              <ChevronRight className="h-3 w-3" />
            )}
            Raw configuration
          </button>
          {rawConfigOpen && (
            <JsonTree data={node.config} defaultExpandDepth={2} maxHeight="250px" />
          )}
        </div>

        {/* Connections */}
        {node.next != null && (
          <InspectorSection label="Next">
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
          <span key={i} className="text-status-info-strong">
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

        <ConfigFacts
          facts={{
            Agent: agentId && <AgentLink agentId={agentId} />,
            Model: model && <span className="font-mono">{model}</span>,
            "Model tier": modelTier && modelTierLabel(modelTier),
            "Model profile": profile,
            "Model group": modelGroup,
            Priority: priority != null && <span className="font-mono">{priority}</span>,
            "Agent can decline": offerMode != null && (offerMode ? "Yes" : "No"),
            Tags: tags?.join(", "),
            Directory: dir && <span className="font-mono">{dir}</span>,
            Repository: vcsRepo && <span className="font-mono">{vcsRepo}</span>,
          }}
        />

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
              Output schema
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
              <span className="text-xs font-mono">{runtime ?? language}</span>
              <CopyIconButton value={code} />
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
        <ConfigFacts
          facts={{
            // With code, the runtime names the editor above.
            Runtime: !code && runtime && <span className="font-mono">{runtime}</span>,
            Timeout: timeout != null && <span className="font-mono">{timeout}ms</span>,
            Directory: cwd && <span className="font-mono">{cwd}</span>,
            Args: args?.length ? <span className="font-mono">{args.join(" ")}</span> : null,
          }}
        />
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
          <ConfigFacts
            facts={{
              "Runs workflow": (
                <Link
                  to={`/workflows/${workflowId}`}
                  className="text-primary hover:underline"
                  title={workflowId}
                >
                  {target?.name ?? (isLoading ? "…" : `Unknown workflow ${workflowId.slice(0, 8)}`)}
                </Link>
              ),
            }}
          />
        )}
        {inputs && Object.keys(inputs).length > 0 && (
          <div className="space-y-1">
            <span className="text-xs text-muted-foreground">Child inputs</span>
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
        <ConfigFacts facts={{ Model: model && <span className="font-mono">{model}</span> }} />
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
            <span className="text-xs text-muted-foreground">Request</span>
            <div className="bg-muted rounded-md p-3 text-xs">{title}</div>
          </div>
        )}
        {questions && questions.length > 0 && (
          <div className="space-y-1.5">
            <span className="text-xs text-muted-foreground">Questions</span>
            <div className="space-y-1.5">
              {questions.map((q, i) => (
                <div key={q.id ?? i} className="rounded-md bg-muted px-3 py-2 space-y-1">
                  <p className="text-xs font-medium">{q.label ?? q.id ?? `Question ${i + 1}`}</p>
                  {q.description && (
                    <p className="text-xs text-muted-foreground">{q.description}</p>
                  )}
                  {/* A question with options shows them; any other type is named. */}
                  <p className="text-xs text-muted-foreground">
                    {q.options?.length
                      ? `Options: ${q.options.join(", ")}`
                      : `Answer: ${q.type ?? "unknown"}`}
                  </p>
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

  return (
    <InspectorSection label="Configuration">
      <div className="space-y-3">
        {template && <HighlightedTemplate text={template} />}

        <ConfigFacts
          facts={{
            Channel: channel,
            Target: target && <span className="font-mono">{target}</span>,
          }}
        />
      </div>
    </InspectorSection>
  );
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
        <p className="text-xs text-muted-foreground">
          {mode === "any"
            ? "Passes when any condition matches"
            : "Passes when all conditions match"}
        </p>
        {conditions && conditions.length > 0 && (
          <div className="space-y-1.5">
            {conditions.map((cond, i) => (
              <div
                key={i}
                className="rounded-md bg-muted px-3 py-2 font-mono text-xs flex items-center gap-2 flex-wrap"
              >
                <span className="text-foreground">{cond.field ?? "?"}</span>
                <span className="text-status-info-strong">{cond.op ?? "?"}</span>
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
  if (typeof next === "string" || Array.isArray(next)) {
    const nodeIds = typeof next === "string" ? [next] : next;
    return (
      <ul className="space-y-1 text-xs">
        {nodeIds.map((nodeId) => (
          <li key={nodeId}>{resolveLabel(nodeId)}</li>
        ))}
      </ul>
    );
  }

  // Record<string, string>: one next node per branch
  return (
    <ConfigFacts
      facts={Object.fromEntries(
        Object.entries(next).map(([port, nodeId]) => [
          port === "default" ? "Otherwise" : `If ${port}`,
          resolveLabel(nodeId),
        ]),
      )}
    />
  );
}

/** Label and value rows. A row without a value is left out. */
function ConfigFacts({
  facts,
  className,
}: {
  facts: Record<string, ReactNode>;
  className?: string;
}) {
  const rows = Object.entries(facts).filter(
    ([, value]) => value != null && value !== false && value !== "",
  );
  if (rows.length === 0) return null;
  return (
    <dl className={cn("grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-xs", className)}>
      {rows.map(([label, value]) => (
        <Fragment key={label}>
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="[overflow-wrap:anywhere]">{value}</dd>
        </Fragment>
      ))}
    </dl>
  );
}

/** The count next to a tab's name. Nothing until the count is known. */
function TabCount({ count }: { count: number | undefined }) {
  if (count === undefined) return null;
  return <span className="font-mono text-xs tabular-nums text-muted-foreground">{count}</span>;
}

function InspectorSection({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <h3 className="text-xs font-medium text-muted-foreground">{label}</h3>
      {children}
    </div>
  );
}

// --- Workflow Metadata ---

/**
 * What starts the workflow, on one line at the top of the Definition tab. The
 * details (URLs, secrets, input variables, trigger schema) are in the Triggers tab.
 */
function WorkflowMetaSummary({
  triggers,
  cooldown,
}: {
  triggers: TriggerConfig[];
  cooldown?: CooldownConfig;
}) {
  if (triggers.length === 0 && cooldown == null) return null;
  const kinds = [...new Set(triggers.map((t) => t.type))];
  return (
    <MetaItems
      className="shrink-0 text-xs text-muted-foreground"
      items={[
        kinds.length > 0 && `Started by: ${kinds.join(", ")}`,
        cooldown != null && (
          <>
            Cooldown: <span className="font-mono">{formatCooldown(cooldown)}</span>
          </>
        ),
      ]}
    />
  );
}

/**
 * Top-bar Trigger button.
 *
 * If the workflow has a `triggerSchema` with `required` fields, sending the
 * default `{}` payload is guaranteed to fail the validator → 400. We disable
 * the button and surface a tooltip pointing the user at the Triggers tab,
 * where the payload editor lets them write a matching object.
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
            This workflow needs a payload with {required.join(", ")}. Write it in the Triggers tab.
          </p>
        </TooltipContent>
      </Tooltip>
    );
  }

  return (
    <Button
      variant="outline"
      size="sm"
      onClick={() => triggerWorkflow.mutate({ id: workflowId })}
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
      <h3 className="text-sm font-semibold">Schedules</h3>
      <div className="divide-y overflow-hidden rounded-lg border bg-card">
        {schedules.map((s) => (
          <Link
            key={s.id}
            to={`/schedules/${s.id}`}
            className="flex items-center gap-2 p-3 text-sm hover:bg-accent/50 transition-colors"
          >
            <span className="min-w-0 flex-1 truncate font-medium">{s.name}</span>
            <span className="shrink-0 text-xs text-muted-foreground">
              {!s.enabled
                ? "Disabled"
                : s.nextRunAt
                  ? `Next run ${formatSmartTime(s.nextRunAt)}`
                  : null}
            </span>
            <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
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
  schemaEditable,
  onWriteError,
}: {
  workflowId: string;
  triggers: TriggerConfig[];
  cooldown?: CooldownConfig;
  input?: Record<string, string>;
  triggerSchema?: Record<string, unknown>;
  /** False on a managed workflow: the extension owns the schema. */
  schemaEditable: boolean;
  onWriteError: (error: Error) => void;
}) {
  return (
    <ScrollArea className="flex-1 min-h-0">
      <div className="p-4 space-y-4">
        <section className="space-y-2">
          <h3 className="text-sm font-semibold">Triggers</h3>
          {triggers.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No triggers. Start this workflow by hand or with a schedule.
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
            <p className="text-sm text-muted-foreground">
              At least <span className="font-mono text-foreground">{formatCooldown(cooldown)}</span>{" "}
              between runs
            </p>
          </section>
        )}

        {input != null && Object.keys(input).length > 0 && (
          <section className="space-y-2">
            <h3 className="text-sm font-semibold">Input variables</h3>
            <JsonTree data={input} defaultExpandDepth={2} maxHeight="200px" />
          </section>
        )}

        <TriggerSchemaSection
          workflowId={workflowId}
          triggerSchema={triggerSchema}
          editable={schemaEditable}
          onWriteError={onWriteError}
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
  editable,
  onWriteError,
}: {
  workflowId: string;
  triggerSchema?: Record<string, unknown>;
  /** False shows the schema read-only, with no Edit and no Clear schema. */
  editable: boolean;
  onWriteError: (error: Error) => void;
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
      setParseError("The schema must be a JSON object. To remove it, use Clear schema.");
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
        onError: onWriteError,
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
          setConfirmClear(false);
          onWriteError(err);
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
      setTestParseError("The payload must be a JSON object.");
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
            setTestGenericError(err instanceof Error ? err.message : String(err));
          }
        },
      },
    );
  }

  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-sm font-semibold">
          Trigger schema
          <InfoTip content="The payload of a trigger must match this JSON schema, or no run starts." />
        </h3>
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
      {editing && editable ? (
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">
            Only these keywords are checked: <code className="font-mono">type</code>,{" "}
            <code className="font-mono">required</code>,{" "}
            <code className="font-mono">properties</code>, <code className="font-mono">enum</code>,{" "}
            <code className="font-mono">const</code>, <code className="font-mono">items</code>.
          </p>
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
              {updateWorkflow.isPending ? "Saving…" : "Save schema"}
            </Button>
            <Button variant="outline" size="sm" onClick={cancelEdit}>
              Cancel
            </Button>
          </div>
        </div>
      ) : triggerSchema != null ? (
        <JsonTree data={triggerSchema} defaultExpandDepth={2} maxHeight="400px" />
      ) : (
        <p className="text-sm text-muted-foreground">
          No schema. This workflow accepts any payload.
        </p>
      )}

      {/* Payload tester — only meaningful when a schema is set. */}
      {triggerSchema != null && !editing && (
        <div
          className="space-y-2 rounded-lg border bg-card p-3"
          data-testid="trigger-schema-tester"
        >
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-sm font-medium">Payload</h4>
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
            className="rounded-md bg-status-active/10 px-3 py-2 text-xs text-status-active-strong"
            data-testid="trigger-schema-real-run-warning"
          >
            Send trigger starts a <strong className="font-semibold">real run</strong> with this
            payload. Its nodes send Slack messages, call GitHub and create agent tasks.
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
            <p className="text-xs text-destructive" data-testid="trigger-schema-live-syntax-error">
              This is not valid JSON
            </p>
          )}
          {liveStatus === "validating" && (
            <p
              className="text-xs text-muted-foreground"
              data-testid="trigger-schema-live-validating"
            >
              Checking the payload…
            </p>
          )}
          {liveStatus === "valid" && (
            <p
              className="text-xs text-status-success-strong flex items-center gap-1"
              data-testid="trigger-schema-live-valid"
            >
              <Check className="h-3 w-3" /> The payload matches the schema
            </p>
          )}
          {liveStatus === "invalid" && liveDetails.length > 0 && (
            <div
              className="rounded-md bg-destructive/5 p-2"
              data-testid="trigger-schema-live-invalid"
            >
              <p className="text-xs font-semibold text-destructive mb-1">
                The payload does not match the schema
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
              className="rounded-md bg-destructive/5 p-2"
              data-testid="trigger-schema-test-validation-error"
            >
              <p className="text-xs font-semibold text-destructive mb-1">
                The payload does not match the schema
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
            <div className="text-xs" data-testid="trigger-schema-test-success">
              <span className="text-muted-foreground">Run started: </span>
              <Link
                className="font-mono text-primary hover:underline"
                to={`/workflow-runs/${testSuccessRunId}`}
              >
                {testSuccessRunId}
              </Link>
            </div>
          )}
        </div>
      )}

      <AlertDialog open={confirmClear} onOpenChange={setConfirmClear}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Clear trigger schema?</AlertDialogTitle>
            <AlertDialogDescription>
              The workflow then accepts any payload. Your triggers stay as they are.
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
        <h4 className="text-sm font-medium">Webhook</h4>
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
              <p className="text-xs text-muted-foreground leading-relaxed">{verification.hint}</p>
            </>
          ) : (
            <p className="text-xs text-muted-foreground">
              {trigger.verification
                ? "No secret is set, so every request is refused."
                : "No secret is set: anyone with this URL can start a run."}
            </p>
          )}
        </div>
      </div>
    );
  }

  if (trigger.type === "schedule") {
    return (
      <div className="rounded-lg border bg-card p-4 space-y-1">
        <h4 className="text-sm font-medium">Schedule</h4>
        {trigger.scheduleId ? (
          <Link
            to={`/schedules/${trigger.scheduleId}`}
            className="font-mono text-xs text-primary hover:underline"
          >
            {trigger.scheduleId}
          </Link>
        ) : (
          <p className="text-xs text-muted-foreground">
            No schedule is linked, so this trigger never starts a run.
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="rounded-lg border bg-card p-4">
      <h4 className="text-sm font-medium">{(trigger as TriggerConfig).type}</h4>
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
        <p className="text-sm text-muted-foreground">No earlier versions</p>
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
        <span className="shrink-0 font-mono text-sm tabular-nums">v{version.version}</span>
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
