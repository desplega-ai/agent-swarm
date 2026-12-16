import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../client";
import type { ScheduledTask } from "../types";
import { SESSION_TREE_KEY } from "./session-query-keys";
import { invalidateStatusQuery } from "./status-query";

export interface ScheduledTaskFilters {
  enabled?: boolean;
  name?: string;
  /** An exact asset key; `key`/`keyPrefix` switch to the full rows of `/api/schedules`. */
  key?: string;
  keyPrefix?: string;
  targetType?: ScheduledTask["targetType"];
  workflowId?: string;
  scriptName?: string;
}

export function useScheduledTasks(filters?: ScheduledTaskFilters) {
  return useQuery({
    queryKey: ["scheduled-tasks", filters],
    queryFn: () => api.fetchScheduledTasks(filters),
    select: (data) => data.scheduledTasks,
  });
}

export function useScheduledTask(id: string) {
  return useQuery({
    queryKey: ["scheduled-task", id],
    queryFn: () => api.fetchSchedule(id),
    enabled: !!id,
  });
}

export function useCreateSchedule() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: {
      /** The asset key (a Sessions group). Omitted: the server default `shared/schedule:<id>/`. */
      key?: string;
      name: string;
      taskTemplate?: string;
      targetType?: ScheduledTask["targetType"];
      workflowId?: string;
      scriptName?: string;
      scriptArgs?: Record<string, unknown>;
      cronExpression?: string;
      intervalMs?: number;
      description?: string;
      taskType?: string;
      tags?: string[];
      priority?: number;
      targetAgentId?: string;
      timezone?: string;
      model?: string;
      modelTier?: string;
      profile?: string;
      modelGroup?: string;
      enabled?: boolean;
    }) => api.createSchedule(data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["scheduled-tasks"] });
      void invalidateStatusQuery(queryClient);
    },
  });
}

export function useUpdateSchedule() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, data }: { id: string; data: Partial<ScheduledTask> }) =>
      api.updateSchedule(id, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["scheduled-tasks"] });
      queryClient.invalidateQueries({ queryKey: ["scheduled-task"] });
      void queryClient.invalidateQueries({ queryKey: ["extension"] });
      void queryClient.invalidateQueries({ queryKey: ["extension-replaced-assets"] });
      void invalidateStatusQuery(queryClient);
    },
  });
}

export function useDeleteSchedule() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.deleteSchedule(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["scheduled-tasks"] });
      void queryClient.invalidateQueries({ queryKey: ["extension"] });
      void queryClient.invalidateQueries({ queryKey: ["extension-replaced-assets"] });
      void invalidateStatusQuery(queryClient);
    },
  });
}

export function useRunScheduleNow() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.runScheduleNow(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["scheduled-tasks"] });
      queryClient.invalidateQueries({ queryKey: ["scheduled-task"] });
      queryClient.invalidateQueries({ queryKey: ["tasks"] });
      queryClient.invalidateQueries({ queryKey: ["workflow-runs"] });
      queryClient.invalidateQueries({ queryKey: ["script-runs"] });
      // The run is a new session in the schedule's Sessions group.
      queryClient.invalidateQueries({ queryKey: ["sessions"] });
      queryClient.invalidateQueries({ queryKey: SESSION_TREE_KEY });
    },
  });
}
