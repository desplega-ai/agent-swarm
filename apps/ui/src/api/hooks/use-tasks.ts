import {
  keepPreviousData,
  type Query,
  type QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { toast } from "sonner";
import { useAllUsersScopeChanges, useWithinAllUsersScope } from "../../lib/all-users-scope";
import { allTasksTerminal } from "../../lib/task-activity";
import { buildRetryInput } from "../../lib/task-retry";
import { randomUUID } from "../../lib/uuid";
import { api } from "../client";
import type {
  AgentTask,
  AgentTaskSource,
  AgentTaskStatus,
  RoutingReason,
  SteeringSource,
  SteerMode,
  SteerResult,
  TaskWithLogs,
} from "../types";
import { LIVE_POLL_MS } from "./live-poll";
import {
  type RequestCompositionQueryInput,
  requestCompositionQuery,
} from "./request-composition-query";

export interface TaskFilters {
  status?: string;
  agentId?: string;
  scheduleId?: string;
  search?: string;
  includeHeartbeat?: boolean;
  limit?: number;
  offset?: number;
  /** Phase 2 (≥1.76.0): ISO 8601 timestamp; backend filters createdAt >= value. */
  createdAfter?: string;
  /** Timeline paging: ISO 8601 timestamp; backend filters createdAt < value. */
  createdBefore?: string;
  /** Timeline paging can request stable created-time ordering. */
  orderBy?: "lastUpdatedAt" | "createdAt";
  /** Filter to tasks whose `source` is in this list. Empty/undefined → all. */
  source?: string[];
  /** Exact requester user id, or the sentinel `none` for unattributed (NULL) rows. */
  requestedByUserId?: string;
  /** Row projection; `timeline` is the narrow shape the dashboard timeline draws. */
  fields?: "full" | "slim" | "timeline";
  /** Ask for the filtered `total` (an extra COUNT(*)); only pagers need it. */
  includeTotal?: boolean;
}

export interface UseTasksOptions {
  /**
   * Keep serving the previous key's data while a new key resolves, instead of
   * dropping to `undefined`. Callers whose filters are time-derived (and so
   * mint a fresh query key on a timer) need this, otherwise every key change
   * flashes their whole view back to its loading state.
   */
  keepPreviousData?: boolean;
  /** Poll interval in ms. Defaults to `LIVE_POLL_MS`. */
  refetchInterval?: number;
  /** Disable the query when the caller does not need task rows. */
  enabled?: boolean;
}

export function useTasks(filters?: TaskFilters, opts?: UseTasksOptions) {
  // Never across a scope change: the kept page could hold all-users rows.
  const keepPrevious = useWithinAllUsersScope(keepPreviousData);
  return useQuery({
    queryKey: ["tasks", filters],
    queryFn: () => api.fetchTasks(filters),
    select: (data) => ({ tasks: data.tasks, total: data.total }),
    enabled: opts?.enabled ?? true,
    ...(opts?.keepPreviousData ? { placeholderData: keepPrevious } : {}),
    refetchInterval: opts?.refetchInterval ?? LIVE_POLL_MS,
  });
}

export function useTask(
  id: string,
  opts?: {
    enabled?: boolean;
    refetchInterval?: number | false | ((query: Query<TaskWithLogs>) => number | false);
  },
) {
  return useQuery({
    queryKey: ["task", id],
    queryFn: () => api.fetchTask(id),
    enabled: !!id && (opts?.enabled ?? true),
    // A 403 (not shared) or 404 does not change on a retry. Other errors keep
    // the dashboard's two retries.
    retry: (failureCount, error) =>
      (error as { status?: number } | null)?.status !== 403 &&
      (error as { status?: number } | null)?.status !== 404 &&
      failureCount < 2,
    // Live task status and output; an explicit `false` or number overrides.
    refetchInterval: opts?.refetchInterval ?? LIVE_POLL_MS,
  });
}

/**
 * The tree `id` belongs to (`GET /api/tasks/{id}/lineage`). Polls every 5s
 * while any task in it is still live, then stops.
 */
export function useTaskLineage(id: string | undefined) {
  return useQuery({
    queryKey: ["task-lineage", id],
    queryFn: () => api.fetchTaskLineage(id!),
    enabled: !!id,
    retry: (failureCount, error) =>
      (error as { status?: number } | null)?.status !== 403 &&
      (error as { status?: number } | null)?.status !== 404 &&
      failureCount < 3,
    refetchInterval: (query) =>
      query.state.data && allTasksTerminal(query.state.data.tasks) ? false : 5000,
  });
}

/**
 * How often a task's live data refetches. A caller that knows the task is
 * finished passes `refetchInterval: false` and `staleTime: Infinity`: the data
 * is frozen, so it is read once, with no refetch on window focus or
 * reconnect. An invalidation still refetches it. An omitted (or `undefined`)
 * value keeps the hook's default.
 */
interface TaskLiveReadOptions {
  refetchInterval?: number | false;
  staleTime?: number;
}

/** Session log lines, polled every 5 s. One read is about 300 KB. */
export function useTaskSessionLogs(
  taskId: string,
  opts?: TaskLiveReadOptions & { enabled?: boolean },
) {
  return useQuery({
    queryKey: ["task", taskId, "session-logs"],
    queryFn: () => api.fetchTaskSessionLogs(taskId),
    enabled: !!taskId && (opts?.enabled ?? true),
    refetchInterval: opts?.refetchInterval ?? 5000,
    ...(opts?.staleTime !== undefined ? { staleTime: opts.staleTime } : {}),
  });
}

/**
 * Steering lifecycle readout (≥1.122.1). Polls on the same 5s cadence as
 * `useTaskSessionLogs`, steering status moves `pending → delivered → handled`
 * on the worker, and there is no websocket/SSE channel for it by design.
 */
export function useTaskSteeringMessages(
  taskId: string,
  opts?: TaskLiveReadOptions & { enabled?: boolean },
) {
  return useQuery({
    queryKey: ["task", taskId, "steering-messages"],
    queryFn: () => api.fetchTaskSteeringMessages(taskId),
    enabled: !!taskId && (opts?.enabled ?? true),
    // Callers rendering many tasks at once (the sessions timeline) pass
    // `false` for finished tasks, their steering rows are frozen history, so
    // there is nothing to poll for.
    refetchInterval: opts?.refetchInterval ?? 5000,
    ...(opts?.staleTime !== undefined ? { staleTime: opts.staleTime } : {}),
  });
}

/** Context-window snapshots, polled every 10 s. */
export function useTaskContext(taskId: string, opts?: TaskLiveReadOptions) {
  return useQuery({
    queryKey: ["task", taskId, "context"],
    queryFn: () => api.fetchTaskContext(taskId),
    enabled: !!taskId,
    refetchInterval: opts?.refetchInterval ?? 10000,
    ...(opts?.staleTime !== undefined ? { staleTime: opts.staleTime } : {}),
  });
}

/**
 * The task's request composition manifests: polled while a session has none
 * or a harness hook may still post a later seq, and read once more when the
 * task ends. Policy in `request-composition-query.ts`.
 */
export function useRequestComposition(taskId: string, opts: RequestCompositionQueryInput) {
  const queryClient = useQueryClient();
  const wasLive = useRef(opts.live);
  useEffect(() => {
    if (wasLive.current && !opts.live) {
      void queryClient.invalidateQueries({ queryKey: ["task", taskId, "request-composition"] });
    }
    wasLive.current = opts.live;
  }, [opts.live, queryClient, taskId]);
  // The query keeps the previous sessions' manifests only within one scope.
  useAllUsersScopeChanges();
  return useQuery(
    requestCompositionQuery(taskId, opts, (id) => api.fetchTaskRequestComposition(id)),
  );
}

interface CreateTaskInput {
  task: string;
  key?: string;
  agentId?: string;
  routingReason?: RoutingReason;
  routingNote?: string;
  taskType?: string;
  tags?: string[];
  priority?: number;
  dependsOn?: string[];
  /** Phase 3 (≥1.76.0): parent task for grouped/parallel sub-tasks. */
  parentTaskId?: string;
  /** Phase 3 (≥1.76.0): override the wire `source` ("api"|"mcp"|"slack"). */
  source?: string;
  /** Phase 3 (≥1.76.0): identity of the requesting user. */
  requestedByUserId?: string;
  /** Phase 3 (≥1.76.0): cross-ingress conversation/thread context key. */
  contextKey?: string;
  model?: string;
  modelTier?: string;
  effort?: string;
}

interface TasksCache {
  tasks: AgentTask[];
  total?: number;
}

interface TaskMutationContext {
  snapshots: Array<{ key: ReadonlyArray<unknown>; previous: unknown }>;
}

function matchesTaskFilters(task: AgentTask, filters?: TaskFilters): boolean {
  if (!filters) return true;
  if (filters.status && task.status !== filters.status) return false;
  if (filters.agentId && task.agentId !== filters.agentId) return false;
  if (filters.scheduleId && task.scheduleId !== filters.scheduleId) return false;
  if (filters.createdAfter && task.createdAt < filters.createdAfter) return false;
  if (filters.createdBefore && task.createdAt >= filters.createdBefore) return false;
  if (filters.source && filters.source.length > 0 && !filters.source.includes(task.source)) {
    return false;
  }
  if (filters.requestedByUserId) {
    if (filters.requestedByUserId === "none") {
      if (task.requestedByUserId) return false;
    } else if (task.requestedByUserId !== filters.requestedByUserId) {
      return false;
    }
  }
  if (filters.search) {
    const needle = filters.search.toLowerCase();
    const haystack = [
      task.id,
      task.task,
      task.status,
      task.agentId,
      task.taskType,
      task.output,
      task.progress,
      ...(task.tags ?? []),
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    if (!haystack.includes(needle)) return false;
  }
  return true;
}

function sortTasksByUpdatedAt(tasks: AgentTask[]): AgentTask[] {
  return [...tasks].sort(
    (a, b) => new Date(b.lastUpdatedAt).getTime() - new Date(a.lastUpdatedAt).getTime(),
  );
}

function applyTaskToTaskLists(queryClient: QueryClient, task: AgentTask) {
  const matches = queryClient.getQueriesData<TasksCache>({ queryKey: ["tasks"] });
  for (const [key] of matches) {
    const filters = (key as ReadonlyArray<unknown>)[1] as TaskFilters | undefined;
    queryClient.setQueryData<TasksCache>(key, (prev) => {
      if (!prev) return prev;
      const previousIndex = prev.tasks.findIndex((row) => row.id === task.id);
      const existed = previousIndex >= 0;
      const nextRows = existed
        ? prev.tasks.map((row) => (row.id === task.id ? task : row))
        : prev.tasks;
      const filteredRows = nextRows.filter((row) => matchesTaskFilters(row, filters));
      const shouldAdd = !existed && matchesTaskFilters(task, filters);
      const rows = shouldAdd ? [task, ...filteredRows] : filteredRows;
      const limitedRows = filters?.limit ? rows.slice(0, filters.limit) : rows;
      // Lists fetched without `includeTotal` carry no total to adjust.
      const total =
        prev.total === undefined
          ? undefined
          : Math.max(
              0,
              prev.total +
                (shouldAdd ? 1 : 0) -
                (existed && filteredRows.length < nextRows.length ? 1 : 0),
            );
      return { tasks: sortTasksByUpdatedAt(limitedRows), total };
    });
  }
}

function applyTaskDetail(queryClient: QueryClient, task: AgentTask) {
  queryClient.setQueryData<TaskWithLogs>(["task", task.id], (prev) =>
    prev ? { ...prev, ...task } : prev,
  );
}

function replaceTaskInLists(queryClient: QueryClient, optimisticId: string, task: AgentTask) {
  const matches = queryClient.getQueriesData<TasksCache>({ queryKey: ["tasks"] });
  for (const [key] of matches) {
    const filters = (key as ReadonlyArray<unknown>)[1] as TaskFilters | undefined;
    queryClient.setQueryData<TasksCache>(key, (prev) => {
      if (!prev) return prev;
      const withoutOptimistic = prev.tasks.filter(
        (row) => row.id !== optimisticId && row.id !== task.id,
      );
      const shouldAdd = matchesTaskFilters(task, filters);
      const rows = shouldAdd ? [task, ...withoutOptimistic] : withoutOptimistic;
      const limitedRows = filters?.limit ? rows.slice(0, filters.limit) : rows;
      return { tasks: sortTasksByUpdatedAt(limitedRows), total: prev.total };
    });
  }
}

function snapshotTaskQueries(queryClient: QueryClient, taskId?: string): TaskMutationContext {
  const snapshots: TaskMutationContext["snapshots"] = queryClient
    .getQueriesData<TasksCache>({ queryKey: ["tasks"] })
    .map(([key, previous]) => ({ key, previous }));
  if (taskId) {
    snapshots.push({ key: ["task", taskId], previous: queryClient.getQueryData(["task", taskId]) });
  }
  return { snapshots };
}

function rollbackTaskQueries(queryClient: QueryClient, context?: TaskMutationContext) {
  if (!context) return;
  for (const { key, previous } of context.snapshots) {
    queryClient.setQueryData(key, previous);
  }
}

function optimisticCreatedTask(input: CreateTaskInput): TaskWithLogs {
  const now = new Date().toISOString();
  const id = `optimistic:${randomUUID()}`;
  return {
    id,
    agentId: input.agentId ?? null,
    task: input.task,
    status: input.agentId ? "pending" : "unassigned",
    source: (input.source as AgentTaskSource | undefined) ?? "ui",
    routingReason: input.routingReason,
    routingNote: input.routingNote,
    key: input.key ?? `shared/task:${id}/`,
    taskType: input.taskType,
    tags: input.tags ?? [],
    priority: input.priority ?? 50,
    dependsOn: input.dependsOn ?? [],
    createdAt: now,
    lastUpdatedAt: now,
    model: input.model,
    modelTier: input.modelTier as TaskWithLogs["modelTier"],
    effort: input.effort as TaskWithLogs["effort"],
    parentTaskId: input.parentTaskId,
    requestedByUserId: input.requestedByUserId,
    contextKey: input.contextKey,
    logs: [],
    attachments: [],
  };
}

function patchTaskStatus(task: AgentTask, status: AgentTaskStatus): AgentTask {
  const now = new Date().toISOString();
  return {
    ...task,
    status,
    lastUpdatedAt: now,
    ...(status === "cancelled" ? { finishedAt: now } : {}),
  };
}

export function useCreateTask() {
  const queryClient = useQueryClient();
  return useMutation<
    TaskWithLogs,
    Error,
    CreateTaskInput,
    TaskMutationContext & { optimisticId: string }
  >({
    mutationFn: (data) => api.createTask(data),
    onMutate: async (input) => {
      await queryClient.cancelQueries({ queryKey: ["tasks"] });
      const optimistic = optimisticCreatedTask(input);
      const context = snapshotTaskQueries(queryClient);
      applyTaskToTaskLists(queryClient, optimistic);
      return { ...context, optimisticId: optimistic.id };
    },
    onError: (err, _input, context) => {
      rollbackTaskQueries(queryClient, context);
      toast.error(err.message || "Failed to create task");
    },
    onSuccess: (task, _input, context) => {
      replaceTaskInLists(queryClient, context.optimisticId, task);
      queryClient.setQueryData(["task", task.id], task);
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["tasks"] });
    },
  });
}

/**
 * Retry: a copy of the task as a new child (`buildRetryInput`), created with
 * `POST /api/tasks`. Nothing is destroyed, so there is no confirm step. The
 * caller moves to the new task (`mutate`'s `onSuccess`).
 */
export function useRetryTask() {
  const queryClient = useQueryClient();
  return useMutation<TaskWithLogs, Error, { task: AgentTask; userId: string | null }>({
    mutationFn: async ({ task, userId }) => {
      // Home supplies a slim list row: its prompt can be truncated and it omits
      // session provenance needed to distinguish a reported model from a pin.
      const fullTask = await api.fetchTask(task.id);
      return api.createTask(buildRetryInput(fullTask, userId));
    },
    onSuccess: (created, { task }) => {
      queryClient.setQueryData(["task", created.id], created);
      queryClient.invalidateQueries({ queryKey: ["tasks"] });
      queryClient.invalidateQueries({ queryKey: ["session", task.id] });
    },
    onError: (err) => {
      toast.error(err.message || "Failed to retry task");
    },
  });
}

/** The tag that hides a failed task from Home's Needs you. */
export const DISMISSED_TAG = "ui:dismissed";

/**
 * Add and remove task tags. The cached task lists change at once (a dismissed
 * failure leaves Needs you on the click) and roll back when the write fails.
 */
export function useUpdateTaskTags() {
  const queryClient = useQueryClient();
  return useMutation<
    AgentTask,
    Error,
    { id: string; add?: string[]; remove?: string[] },
    TaskMutationContext
  >({
    mutationFn: ({ id, add, remove }) => api.updateTaskTags(id, { add, remove }),
    onMutate: async ({ id, add = [], remove = [] }) => {
      await queryClient.cancelQueries({ queryKey: ["tasks"] });
      const context = snapshotTaskQueries(queryClient, id);
      const removed = new Set(remove);
      const retag = (tags: string[] | undefined) =>
        Array.from(new Set([...(tags ?? []), ...add])).filter((tag) => !removed.has(tag));
      for (const [key] of queryClient.getQueriesData<TasksCache>({ queryKey: ["tasks"] })) {
        queryClient.setQueryData<TasksCache>(key, (prev) =>
          prev
            ? {
                ...prev,
                tasks: prev.tasks.map((row) =>
                  row.id === id ? { ...row, tags: retag(row.tags) } : row,
                ),
              }
            : prev,
        );
      }
      return context;
    },
    onError: (err, _vars, context) => {
      rollbackTaskQueries(queryClient, context);
      toast.error(err.message || "Failed to update the task tags");
    },
    onSettled: (_data, _err, { id }) => {
      queryClient.invalidateQueries({ queryKey: ["tasks"] });
      queryClient.invalidateQueries({ queryKey: ["task", id] });
    },
  });
}

export function useCancelTask() {
  const queryClient = useQueryClient();
  return useMutation<
    { success: boolean; task: TaskWithLogs },
    Error,
    { id: string; reason?: string },
    TaskMutationContext
  >({
    mutationFn: ({ id, reason }: { id: string; reason?: string }) => api.cancelTask(id, reason),
    onMutate: async ({ id }) => {
      await Promise.all([
        queryClient.cancelQueries({ queryKey: ["tasks"] }),
        queryClient.cancelQueries({ queryKey: ["task", id] }),
      ]);
      const context = snapshotTaskQueries(queryClient, id);
      const cachedTask = queryClient.getQueryData<TaskWithLogs>(["task", id]);
      if (cachedTask) {
        const optimistic = patchTaskStatus(cachedTask, "cancelled");
        applyTaskToTaskLists(queryClient, optimistic);
        applyTaskDetail(queryClient, optimistic);
      } else {
        for (const [, cache] of queryClient.getQueriesData<TasksCache>({ queryKey: ["tasks"] })) {
          const row = cache?.tasks.find((task) => task.id === id);
          if (row) applyTaskToTaskLists(queryClient, patchTaskStatus(row, "cancelled"));
        }
      }
      return context;
    },
    onError: (err, _input, context) => {
      rollbackTaskQueries(queryClient, context);
      toast.error(err.message || "Failed to cancel task");
    },
    onSuccess: ({ task }) => {
      applyTaskToTaskLists(queryClient, task);
      queryClient.setQueryData(["task", task.id], task);
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["tasks"] });
      queryClient.invalidateQueries({ queryKey: ["task"] });
      queryClient.invalidateQueries({ queryKey: ["stats"] });
    },
  });
}

export function usePauseTask() {
  const queryClient = useQueryClient();
  return useMutation<{ success: boolean; task: TaskWithLogs }, Error, string, TaskMutationContext>({
    mutationFn: (id: string) => api.pauseTask(id),
    onMutate: async (id) => {
      await Promise.all([
        queryClient.cancelQueries({ queryKey: ["tasks"] }),
        queryClient.cancelQueries({ queryKey: ["task", id] }),
      ]);
      const context = snapshotTaskQueries(queryClient, id);
      const cachedTask = queryClient.getQueryData<TaskWithLogs>(["task", id]);
      if (cachedTask) {
        const optimistic = patchTaskStatus(cachedTask, "paused");
        applyTaskToTaskLists(queryClient, optimistic);
        applyTaskDetail(queryClient, optimistic);
      } else {
        for (const [, cache] of queryClient.getQueriesData<TasksCache>({ queryKey: ["tasks"] })) {
          const row = cache?.tasks.find((task) => task.id === id);
          if (row) applyTaskToTaskLists(queryClient, patchTaskStatus(row, "paused"));
        }
      }
      return context;
    },
    onError: (err, _input, context) => {
      rollbackTaskQueries(queryClient, context);
      toast.error(err.message || "Failed to pause task");
    },
    onSuccess: ({ task }) => {
      applyTaskToTaskLists(queryClient, task);
      queryClient.setQueryData(["task", task.id], task);
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["tasks"] });
      queryClient.invalidateQueries({ queryKey: ["task"] });
    },
  });
}

export interface SteerTaskInput {
  id: string;
  message: string;
  mode: SteerMode;
  requestedByUserId?: string;
  /** Originating surface; the client defaults to "ui". App pages send "app-page". */
  source?: SteeringSource;
  /** Attachments already uploaded to the task; the worker gets a fetch command for each. */
  attachmentIds?: string[];
  /** People who get edit access to the session with this message (≥2.24.1). */
  shareWithUserIds?: string[];
}

/**
 * Steering (≥1.122.1). Modelled on `usePauseTask`, minus the optimistic status
 * patch: steering never changes the task's status, so there is nothing to
 * transition. The snapshot/rollback pair is kept so a failed steer can't leave
 * a half-invalidated cache behind.
 */
export function useSteerTask() {
  const queryClient = useQueryClient();
  return useMutation<SteerResult, Error, SteerTaskInput, TaskMutationContext>({
    mutationFn: ({
      id,
      message,
      mode,
      requestedByUserId,
      source,
      attachmentIds,
      shareWithUserIds,
    }) =>
      api.steerTask(id, {
        message,
        mode,
        requestedByUserId,
        source,
        ...(attachmentIds?.length ? { attachmentIds } : {}),
        ...(shareWithUserIds?.length ? { shareWithUserIds } : {}),
      }),
    onMutate: async ({ id }) => {
      await queryClient.cancelQueries({ queryKey: ["task", id, "steering-messages"] });
      return snapshotTaskQueries(queryClient, id);
    },
    onError: (err, _input, context) => {
      rollbackTaskQueries(queryClient, context);
      toast.error(err.message || "Failed to steer task");
    },
    onSuccess: (result, { id, shareWithUserIds }) => {
      // The session detail carries its shares.
      if (shareWithUserIds?.length) queryClient.invalidateQueries({ queryKey: ["session"] });
      if (result.outcome === "promoted") {
        // The message became a follow-up task, the chain/list views changed.
        queryClient.invalidateQueries({ queryKey: ["tasks"] });
        queryClient.invalidateQueries({ queryKey: ["sessions"] });
        queryClient.invalidateQueries({ queryKey: ["session"] });
      }
      queryClient.invalidateQueries({ queryKey: ["task", id, "steering-messages"] });
    },
    onSettled: (_result, _err, { id }) => {
      queryClient.invalidateQueries({ queryKey: ["task", id, "steering-messages"] });
    },
  });
}

export function useResumeTask() {
  const queryClient = useQueryClient();
  return useMutation<{ success: boolean; task: TaskWithLogs }, Error, string, TaskMutationContext>({
    mutationFn: (id: string) => api.resumeTask(id),
    onMutate: async (id) => {
      await Promise.all([
        queryClient.cancelQueries({ queryKey: ["tasks"] }),
        queryClient.cancelQueries({ queryKey: ["task", id] }),
      ]);
      const context = snapshotTaskQueries(queryClient, id);
      const cachedTask = queryClient.getQueryData<TaskWithLogs>(["task", id]);
      if (cachedTask) {
        const optimistic = patchTaskStatus(cachedTask, "in_progress");
        applyTaskToTaskLists(queryClient, optimistic);
        applyTaskDetail(queryClient, optimistic);
      } else {
        for (const [, cache] of queryClient.getQueriesData<TasksCache>({ queryKey: ["tasks"] })) {
          const row = cache?.tasks.find((task) => task.id === id);
          if (row) applyTaskToTaskLists(queryClient, patchTaskStatus(row, "in_progress"));
        }
      }
      return context;
    },
    onError: (err, _input, context) => {
      rollbackTaskQueries(queryClient, context);
      toast.error(err.message || "Failed to resume task");
    },
    onSuccess: ({ task }) => {
      applyTaskToTaskLists(queryClient, task);
      queryClient.setQueryData(["task", task.id], task);
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["tasks"] });
      queryClient.invalidateQueries({ queryKey: ["task"] });
    },
  });
}
