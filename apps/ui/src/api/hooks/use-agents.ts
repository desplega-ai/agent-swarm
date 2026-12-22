import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "../client";
import type {
  AcpRuntimeConfig,
  AgentAvatar,
  AgentSlackIcon,
  AgentWithTasks,
  ClaudeRuntimeConfig,
  ProviderName,
  ReasoningEffortLevel,
} from "../types";
import { LIVE_POLL_MS } from "./live-poll";

export function useAgents(includeTasks = false) {
  return useQuery({
    queryKey: ["agents", includeTasks],
    queryFn: () => api.fetchAgents(includeTasks),
    select: (data) => data.agents as AgentWithTasks[],
    staleTime: LIVE_POLL_MS,
    refetchInterval: LIVE_POLL_MS,
  });
}

/** The full agent row (identity markdown included), polled: the agent page. */
export function useAgent(id: string, options?: { enabled?: boolean; poll?: boolean }) {
  return useQuery({
    queryKey: ["agent", id],
    queryFn: () => api.fetchAgent(id, false),
    enabled: !!id && (options?.enabled ?? true),
    refetchInterval: options?.poll === false ? false : LIVE_POLL_MS,
  });
}

/**
 * An agent's list row (name, avatar, role, lead flag) for avatars, links and
 * cards: one shared `/api/agents` read, not one `/api/agents/:id` per agent
 * on screen. An agent the list leaves out (an extension identity) is read
 * once by id, unpolled.
 */
export function useAgentSummary(id: string): AgentWithTasks | undefined {
  const list = useAgents();
  const listed = id ? list.data?.find((agent) => agent.id === id) : undefined;
  const single = useAgent(id, { enabled: !list.isPending && !listed, poll: false });
  return listed ?? single.data;
}

export function useAgentRuntimeInstances(id: string, enabled = true) {
  return useQuery({
    queryKey: ["agent-runtime-instances", id],
    queryFn: () => api.fetchAgentRuntimeInstances(id),
    enabled: !!id && enabled,
    refetchInterval: 5000,
  });
}

export function useAgentTaskActivity(id: string, days = 365) {
  return useQuery({
    queryKey: ["agent-task-activity", id, days],
    queryFn: () => api.fetchAgentTaskActivity(id, days),
    enabled: !!id,
    staleTime: 5 * 60_000,
  });
}

export function useAgentRuntime(id: string, repoId?: string) {
  return useQuery({
    queryKey: ["agent-runtime", id, repoId],
    queryFn: () => api.fetchAgentRuntime(id, repoId),
    enabled: !!id,
  });
}

export function useUpdateAgentMaxTasks() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ agentId, maxTasks }: { agentId: string; maxTasks: number }) =>
      api.upsertConfig({
        scope: "agent",
        scopeId: agentId,
        key: "AGENT_MAX_TASKS",
        value: String(maxTasks),
        description: "Set from the agent detail page",
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["agents"] });
      queryClient.invalidateQueries({ queryKey: ["agent"] });
      queryClient.invalidateQueries({ queryKey: ["configs"] });
      toast.success("Logical task limit updated");
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "Failed to update the task limit");
    },
  });
}

export function useUpdateAgentName() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ id, name }: { id: string; name: string }) => api.updateAgentName(id, name),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["agents"] });
      queryClient.invalidateQueries({ queryKey: ["agent"] });
    },
  });
}

export function useUpdateAgentProfile() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      id,
      profile,
    }: {
      id: string;
      profile: {
        role?: string;
        description?: string;
        capabilities?: string[];
        claudeMd?: string;
        soulMd?: string;
        identityMd?: string;
        toolsMd?: string;
        setupScript?: string;
        heartbeatMd?: string;
        /** `null` resets to the deterministic fallback; omit to leave untouched. */
        avatar?: AgentAvatar | null;
        slackIcon?: AgentSlackIcon | null;
      };
    }) => api.updateAgentProfile(id, profile),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["agents"] });
      queryClient.invalidateQueries({ queryKey: ["agent"] });
    },
  });
}

/** Switches only the harness (PATCH /harness-provider); for harnesses the runtime editor cannot configure. */
export function useSetAgentHarnessProvider() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (data: { id: string; harnessProvider: ProviderName }) =>
      api.setAgentHarnessProvider(data.id, data.harnessProvider),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["agents"] });
      queryClient.invalidateQueries({ queryKey: ["agent"] });
      queryClient.invalidateQueries({ queryKey: ["configs"] });
    },
  });
}

export function useUpdateAgentRuntime() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (data: {
      id: string;
      repoId?: string;
      harnessProvider:
        | "claude"
        | "codex"
        | "pi"
        | "opencode"
        | "acp"
        | "dsh"
        | "cursor"
        | "amp"
        | "grok"
        | "fx"
        | "antigravity"
        | "vibe";
      model?: string | null;
      allowCustomModel?: boolean;
      reasoningEffort?: ReasoningEffortLevel | null;
      profile?: string;
      acp?: AcpRuntimeConfig;
      claude?: ClaudeRuntimeConfig;
    }) => api.updateAgentRuntime(data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["agents"] });
      queryClient.invalidateQueries({ queryKey: ["agent"] });
      queryClient.invalidateQueries({ queryKey: ["configs"] });
      queryClient.invalidateQueries({ queryKey: ["agent-runtime"] });
      queryClient.invalidateQueries({ queryKey: ["model-profiles"] });
    },
  });
}
