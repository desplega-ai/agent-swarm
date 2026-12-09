import { useQuery } from "@tanstack/react-query";
import type { ScriptRunStatus } from "@/api/types";
import { api } from "../client";
import { LIVE_POLL_MS } from "./live-poll";

export function useScriptRuns(
  filters?: {
    status?: ScriptRunStatus | "all";
    agentId?: string;
    scriptName?: string;
    objectScriptId?: string;
    objectId?: string;
    scheduleId?: string;
    limit?: number;
    offset?: number;
  },
  options?: { enabled?: boolean },
) {
  return useQuery({
    queryKey: ["script-runs", filters],
    queryFn: () => api.fetchScriptRuns(filters),
    enabled: options?.enabled ?? true,
    refetchInterval: LIVE_POLL_MS,
  });
}

export function useScriptRun(id: string) {
  return useQuery({
    queryKey: ["script-run", id],
    queryFn: () => api.fetchScriptRun(id),
    enabled: !!id,
    refetchInterval: (query) => {
      const status = query.state.data?.run.status;
      return status === "running" || status === "paused" ? 3000 : false;
    },
  });
}
