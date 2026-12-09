import { ArrowLeft, Clock, ListTodo, Pencil, Play, Timer, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useAgents } from "@/api/hooks/use-agents";
import { useFavoriteToggle } from "@/api/hooks/use-favorites";
import { useModelsCatalog } from "@/api/hooks/use-models-catalog";
import {
  useDeleteSchedule,
  useRunScheduleNow,
  useScheduledTask,
  useUpdateSchedule,
} from "@/api/hooks/use-schedules";
import { useScripts } from "@/api/hooks/use-scripts";
import { useTasks } from "@/api/hooks/use-tasks";
import { useWorkflows } from "@/api/hooks/use-workflows";
import type { AgentTask, ScheduledTask } from "@/api/types";
import { AutomationParamsFields } from "@/components/automations/automation-params-fields";
import {
  ScheduleSavingsHeaderAmount,
  ScheduleSavingsStats,
} from "@/components/savings/schedule-savings";
import { type ModelPick, ModelPickSelect } from "@/components/schedules/model-pick-select";
import { ScheduleTargetBadge, ScheduleTypeBadge } from "@/components/schedules/schedule-badges";
import {
  EMPTY_SCHEDULE_TARGET,
  isScheduleTargetInvalid,
  ScheduleTargetFields,
  type ScheduleTargetFormValue,
} from "@/components/schedules/schedule-target-fields";
import { FavoriteButton } from "@/components/shared/favorite-button";
import { MarkdownView } from "@/components/shared/markdown-view";
import { MobileList, MobileListRow } from "@/components/shared/mobile-list";
import { ModelCombobox } from "@/components/shared/model-combobox";
import { ModelLabel } from "@/components/shared/model-logo";
import { StatusBadge } from "@/components/shared/status-badge";
import {
  ignoreRowClickFromInteractives,
  TasksColumnsMenu,
  TasksTable,
  useTasksColumns,
} from "@/components/shared/tasks-table";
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
  DetailPageBody,
  DetailPageRail,
  QuickStat,
  QuickStats,
  Relationship,
  Relationships,
} from "@/components/ui/detail-page-layout";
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
import { useIsMobile } from "@/hooks/use-mobile";
import { findModelOption, modelGroupsForSchedule } from "@/lib/agent-runtime-models";
import { modelPickPatch, NO_MODEL_PICK } from "@/lib/model-pick";
import { MODEL_TIER_OPTIONS, modelTierLabel } from "@/lib/model-tiers";
import { cronTimezone, describeCron, formatInterval } from "@/lib/schedule-format";
import { taskListTitle } from "@/lib/task-title";
import { formatRelativeTime, formatSmartTime, formatUTCTime } from "@/lib/utils";
import { ClampedDescription } from "../../skills/components/phone-detail";
import { PhoneDetailHeader } from "../../templates/components/phone-detail-header";

function ScheduleTasks({ scheduleId }: { scheduleId: string }) {
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  const { data: agents } = useAgents();
  const { data: tasksData, isLoading } = useTasks({ scheduleId, limit: 100 });

  const agentMap = useMemo(() => {
    const m = new Map<string, string>();
    agents?.forEach((a) => {
      m.set(a.id, a.name);
    });
    return m;
  }, [agents]);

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
        emptyMessage="No tasks created by this schedule"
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
        emptyMessage="No tasks created by this schedule"
        domLayout="autoHeight"
        paginationQueryKey="scheduleTasks"
      />
    </div>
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
  const updateSchedule = useUpdateSchedule();
  const deleteSchedule = useDeleteSchedule();
  const runNow = useRunScheduleNow();
  const favoriteToggle = useFavoriteToggle("schedule");

  const [editOpen, setEditOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = searchParams.get("tab") === "tasks" ? "tasks" : "schedule";
  const focusedParam = searchParams.get("param") ?? undefined;
  const autoOpenedParam = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!focusedParam || !schedule?.requiredParams?.includes(focusedParam)) return;
    if (autoOpenedParam.current === focusedParam) return;
    autoOpenedParam.current = focusedParam;
    setEditOpen(true);
  }, [focusedParam, schedule?.requiredParams]);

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

  if (isLoading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-8 w-64" />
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
                onClick={() => runNow.mutate(schedule.id)}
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
            {
              key: "delete",
              label: "Delete schedule",
              icon: Trash2,
              destructive: true,
              onSelect: () => setDeleteOpen(true),
            },
          ]}
          badges={
            <>
              <label className="flex min-h-7 items-center gap-1.5 text-xs text-muted-foreground">
                <Switch
                  checked={schedule.enabled}
                  onCheckedChange={(checked) =>
                    updateSchedule.mutate({ id: schedule.id, data: { enabled: checked } })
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
        <>
          <button
            type="button"
            onClick={() => navigate("/schedules")}
            className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground transition-colors"
          >
            <ArrowLeft className="h-4 w-4" /> Back to Schedules
          </button>

          <div className="flex items-center gap-3 flex-wrap">
            <h1 className="min-w-0 text-xl font-semibold break-words">{schedule.name}</h1>
            <div className="flex items-center gap-2">
              <Switch
                checked={schedule.enabled}
                onCheckedChange={(checked) =>
                  updateSchedule.mutate({ id: schedule.id, data: { enabled: checked } })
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
                onClick={() => runNow.mutate(schedule.id)}
                disabled={!schedule.enabled || runNow.isPending}
              >
                <Play className="h-3 w-3 mr-1" /> Run Now
              </Button>
              <Button variant="outline" size="sm" onClick={() => setEditOpen(true)}>
                <Pencil className="h-3 w-3 mr-1" /> Edit
              </Button>
              <Button variant="destructive-outline" size="sm" onClick={() => setDeleteOpen(true)}>
                <Trash2 className="h-3 w-3 mr-1" /> Delete
              </Button>
            </div>
          </div>
        </>
      )}

      {schedule.description &&
        (isMobile ? (
          <ClampedDescription text={schedule.description} lines={2} />
        ) : (
          <p className="text-sm text-muted-foreground">{schedule.description}</p>
        ))}

      <DetailPageBody
        main={
          <Tabs
            value={activeTab}
            onValueChange={(value) => {
              setSearchParams(
                (prev) => {
                  const next = new URLSearchParams(prev);
                  next.set("tab", value);
                  return next;
                },
                { replace: true },
              );
            }}
          >
            <TabsList>
              <TabsTrigger value="schedule">
                <Clock className="h-3.5 w-3.5" />
                Schedule
              </TabsTrigger>
              <TabsTrigger value="tasks">
                <ListTodo className="h-3.5 w-3.5" />
                Tasks
              </TabsTrigger>
            </TabsList>

            <TabsContent value="schedule" className="space-y-4">
              <div className="grid gap-4 md:grid-cols-2">
                <Card className="gap-2">
                  <CardHeader className="pb-2">
                    <CardTitle className="text-sm text-muted-foreground">Schedule Info</CardTitle>
                  </CardHeader>
                  <CardContent className="grid grid-cols-2 gap-x-4 gap-y-3 md:flex md:flex-col">
                    <InfoRow
                      className="col-span-2 md:col-span-1"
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
                      <div className="flex items-center gap-1.5 mt-0.5">
                        {schedule.scheduleType === "one_time" ? (
                          <>
                            <Timer className="h-4 w-4 text-muted-foreground" />
                            <span className="text-sm">
                              {schedule.lastRunAt
                                ? formatUTCTime(schedule.lastRunAt)
                                : schedule.nextRunAt
                                  ? formatUTCTime(schedule.nextRunAt)
                                  : "—"}
                            </span>
                          </>
                        ) : schedule.cronExpression ? (
                          <>
                            <Clock className="h-4 w-4 text-muted-foreground" />
                            <div className="space-y-0.5">
                              <code className="text-sm font-mono">{schedule.cronExpression}</code>
                              <p className="text-xs text-muted-foreground">
                                {describeCron(schedule.cronExpression)}
                                <span className="ml-1 opacity-60">
                                  ({cronTimezone(schedule.timezone)})
                                </span>
                              </p>
                            </div>
                          </>
                        ) : schedule.intervalMs ? (
                          <>
                            <Timer className="h-4 w-4 text-muted-foreground" />
                            <span className="text-sm">
                              Every {formatInterval(schedule.intervalMs)}
                            </span>
                          </>
                        ) : (
                          <span className="text-sm text-muted-foreground">Not set</span>
                        )}
                      </div>
                    </InfoRow>

                    {schedule.cronExpression && (
                      <InfoRow label="Timezone">{cronTimezone(schedule.timezone)}</InfoRow>
                    )}

                    <InfoRow label="Target Agent">
                      {schedule.targetAgentId ? (
                        <Link
                          to={`/agents/${schedule.targetAgentId}`}
                          className="text-primary hover:underline"
                        >
                          {agentMap.get(schedule.targetAgentId) ??
                            `${schedule.targetAgentId.slice(0, 8)}...`}
                        </Link>
                      ) : (
                        "Task Pool"
                      )}
                    </InfoRow>

                    <InfoRow label="Priority">
                      <p className="text-sm font-mono">{schedule.priority}</p>
                    </InfoRow>

                    {schedule.tags.length > 0 && (
                      <InfoRow label="Tags" className="col-span-2 md:col-span-1">
                        <div className="flex flex-wrap gap-1 mt-1">
                          {schedule.tags.map((tag) => (
                            <Badge key={tag} variant="outline" size="tag">
                              {tag}
                            </Badge>
                          ))}
                        </div>
                      </InfoRow>
                    )}
                  </CardContent>
                </Card>

                <Card className="gap-2">
                  <CardHeader className="pb-2">
                    <CardTitle className="text-sm text-muted-foreground">Timing</CardTitle>
                  </CardHeader>
                  <CardContent className="grid grid-cols-2 gap-x-4 gap-y-3 md:flex md:flex-col">
                    <InfoRow label="Next Run">
                      {schedule.nextRunAt ? (
                        <div>
                          <p className="text-sm">{formatSmartTime(schedule.nextRunAt)}</p>
                          <p className="text-xs text-muted-foreground">
                            {formatUTCTime(schedule.nextRunAt)}
                          </p>
                        </div>
                      ) : (
                        <p className="text-sm">—</p>
                      )}
                    </InfoRow>
                    <InfoRow label="Last Run">
                      {schedule.lastRunAt ? (
                        <div>
                          <p className="text-sm">{formatSmartTime(schedule.lastRunAt)}</p>
                          <p className="text-xs text-muted-foreground">
                            {formatUTCTime(schedule.lastRunAt)}
                          </p>
                        </div>
                      ) : (
                        <p className="text-sm">Never</p>
                      )}
                    </InfoRow>
                    <InfoRow label="Created">{formatSmartTime(schedule.createdAt)}</InfoRow>
                    <InfoRow label="Last Updated">
                      {formatSmartTime(schedule.lastUpdatedAt)}
                    </InfoRow>
                  </CardContent>
                </Card>
              </div>

              {schedule.targetType === "workflow" ? (
                <Card className="gap-2">
                  <CardHeader className="pb-2">
                    <CardTitle className="text-sm text-muted-foreground">Linked Workflow</CardTitle>
                  </CardHeader>
                  <CardContent>
                    {schedule.workflowId ? (
                      <Link
                        to={`/workflows/${schedule.workflowId}`}
                        className="text-sm text-primary hover:underline"
                      >
                        {linkedWorkflow?.name ?? `${schedule.workflowId.slice(0, 8)}…`}
                      </Link>
                    ) : (
                      <p className="text-sm text-muted-foreground">No workflow linked.</p>
                    )}
                  </CardContent>
                </Card>
              ) : schedule.targetType === "script" ? (
                <Card className="gap-2">
                  <CardHeader className="pb-2">
                    <CardTitle className="text-sm text-muted-foreground">Linked Script</CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-2">
                    {linkedScript ? (
                      <Link
                        to={`/scripts/${linkedScript.id}`}
                        className="inline-block text-sm font-mono text-primary hover:underline"
                      >
                        {schedule.scriptName ?? linkedScript.name}
                      </Link>
                    ) : schedule.scriptName ? (
                      <p className="text-sm font-mono">{schedule.scriptName}</p>
                    ) : (
                      <p className="text-sm text-muted-foreground">No script linked.</p>
                    )}
                    {schedule.scriptArgs && Object.keys(schedule.scriptArgs).length > 0 && (
                      <pre className="whitespace-pre-wrap text-xs font-mono leading-relaxed rounded-md bg-muted p-3 text-muted-foreground">
                        {JSON.stringify(schedule.scriptArgs, null, 2)}
                      </pre>
                    )}
                  </CardContent>
                </Card>
              ) : (
                <Card className="gap-2">
                  <CardHeader className="pb-2">
                    <CardTitle className="text-sm text-muted-foreground">Task Template</CardTitle>
                  </CardHeader>
                  <CardContent>
                    {schedule.taskTemplate ? (
                      <div className="prose-doc max-h-[60vh] overflow-auto rounded-md border bg-background px-4 py-3">
                        <MarkdownView text={schedule.taskTemplate} normalizeSoftBreaks={false} />
                      </div>
                    ) : (
                      <p className="text-sm text-muted-foreground">No task template.</p>
                    )}
                  </CardContent>
                </Card>
              )}
            </TabsContent>

            <TabsContent value="tasks">{id && <ScheduleTasks scheduleId={id} />}</TabsContent>
          </Tabs>
        }
        rail={
          <DetailPageRail>
            <QuickStats>
              <QuickStat
                label="Type"
                value={schedule.scheduleType === "one_time" ? "One-time" : "Recurring"}
              />
              <QuickStat label="Enabled" value={schedule.enabled ? "Yes" : "No"} />
              <QuickStat label="Priority" value={schedule.priority} mono />
              <QuickStat
                label="Next Run"
                value={schedule.nextRunAt ? formatSmartTime(schedule.nextRunAt) : "—"}
              />
              <QuickStat
                label="Last Run"
                value={schedule.lastRunAt ? formatSmartTime(schedule.lastRunAt) : "Never"}
              />
              <ScheduleSavingsStats scheduleId={schedule.id} />
              {(schedule.model ||
                schedule.modelTier ||
                schedule.profile ||
                schedule.modelGroup) && (
                <QuickStat
                  label="Model"
                  value={
                    schedule.modelGroup ? (
                      `group: ${schedule.modelGroup}`
                    ) : schedule.profile ? (
                      `profile: ${schedule.profile}`
                    ) : schedule.model ? (
                      <span title={schedule.model}>
                        <ModelLabel model={schedule.model} />
                      </span>
                    ) : (
                      `tier: ${modelTierLabel(schedule.modelTier)}`
                    )
                  }
                />
              )}
              <QuickStat label="Created" value={formatSmartTime(schedule.createdAt)} />
            </QuickStats>

            {(schedule.targetAgentId || schedule.workflowId || schedule.scriptName) && (
              <Relationships>
                {schedule.targetAgentId && (
                  <Relationship label="Target Agent" to={`/agents/${schedule.targetAgentId}`}>
                    {agentMap.get(schedule.targetAgentId) ??
                      `${schedule.targetAgentId.slice(0, 8)}…`}
                  </Relationship>
                )}
                {schedule.workflowId && (
                  <Relationship label="Workflow" to={`/workflows/${schedule.workflowId}`}>
                    {linkedWorkflow?.name ?? `${schedule.workflowId.slice(0, 8)}…`}
                  </Relationship>
                )}
                {schedule.scriptName && (
                  <Relationship
                    label="Script"
                    to={linkedScript ? `/scripts/${linkedScript.id}` : undefined}
                  >
                    {schedule.scriptName}
                  </Relationship>
                )}
              </Relationships>
            )}
          </DetailPageRail>
        }
      />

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

      {/* Delete Confirmation */}
      <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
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

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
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
            <DialogDescription>Update schedule configuration.</DialogDescription>
          </DialogHeader>
          {/* inert too: Radix Select, Combobox and Switch ignore a disabled fieldset. */}
          <fieldset disabled={saving} inert={saving} className="min-w-0 space-y-4 py-4">
            <div className="space-y-2">
              <Label>Name *</Label>
              <Input value={name} onChange={(e) => setName(e.target.value)} required />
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
            <AutomationParamsFields
              requiredParams={schedule.requiredParams}
              params={params}
              focusParam={focusParam}
              onChange={setParams}
            />
            <ScheduleTargetFields value={target} onChange={setTarget} />
            <div className="space-y-2">
              <Label>Schedule Type</Label>
              <div className="flex gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant={scheduleType === "cron" ? "default" : "outline"}
                  onClick={() => setScheduleType("cron")}
                >
                  Cron
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={scheduleType === "interval" ? "default" : "outline"}
                  onClick={() => setScheduleType("interval")}
                >
                  Interval
                </Button>
              </div>
            </div>
            {scheduleType === "cron" ? (
              <div className="space-y-2">
                <Label>Cron Expression *</Label>
                <Input
                  value={cronExpression}
                  onChange={(e) => setCronExpression(e.target.value)}
                  className="font-mono"
                  required
                />
              </div>
            ) : (
              <div className="space-y-2">
                <Label>Interval (minutes)</Label>
                <Input
                  type="number"
                  min={1}
                  value={intervalMinutes}
                  onChange={(e) => setIntervalMinutes(Number(e.target.value))}
                />
              </div>
            )}
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label>Target Agent</Label>
                <Select
                  value={targetAgentId}
                  onValueChange={(v) => setTargetAgentId(v === "_none" ? "" : v)}
                >
                  <SelectTrigger>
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
                <Label>Priority (0–100)</Label>
                <Input
                  type="number"
                  min={0}
                  max={100}
                  value={priority}
                  onChange={(e) => setPriority(Number(e.target.value))}
                />
              </div>
            </div>
            {target.targetType === "agent-task" && (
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
                <Label>Task Type</Label>
                <Input value={taskType} onChange={(e) => setTaskType(e.target.value)} />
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
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label>Timezone</Label>
                <Input value={timezone} onChange={(e) => setTimezone(e.target.value)} />
              </div>
              <div className="space-y-2">
                <Label>Tags (comma-separated)</Label>
                <Input value={tags} onChange={(e) => setTags(e.target.value)} />
              </div>
            </div>
            <div className="space-y-2">
              <Label>Description</Label>
              <Input value={description} onChange={(e) => setDescription(e.target.value)} />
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
              disabled={saving || !name.trim() || isScheduleTargetInvalid(target)}
            >
              Update
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
