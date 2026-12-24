import { useMutation, useQuery } from "@tanstack/react-query";
import type { Agent, WorkerCredential } from "@/api/types";
import { useCanRequest } from "@/lib/use-can";
import { api } from "../client";
import { useFeatureGate } from "./use-feature-gate";

/** The first API release with `include=credential` on the agent routes. */
const WORKER_CREDENTIAL_MIN_VERSION = "2.23.1";

/** A credential changes only when a worker registers, so this poll is slower than the live one. */
const CREDENTIAL_POLL_MS = 15_000;

/**
 * Whether to ask for worker credentials: the API serves them, and the viewer may manage
 * worker tokens. Everyone else sends no request.
 */
function useWorkerCredentialAccess(): boolean {
  const { supported } = useFeatureGate(WORKER_CREDENTIAL_MIN_VERSION);
  return useCanRequest("agent.token.manage") && supported;
}

/** A null answer means that this API does not serve credentials to this viewer: stop asking. */
function pollUnlessRefused(query: { state: { data?: unknown } }): number | false {
  return query.state.data === null ? false : CREDENTIAL_POLL_MS;
}

/** The credential that the agent's worker registered with. Undefined when the viewer gets none. */
export function useWorkerCredential(agentId: string): WorkerCredential | undefined {
  const allowed = useWorkerCredentialAccess();
  const { data } = useQuery({
    queryKey: ["worker-credential", agentId],
    queryFn: () => api.fetchAgentWithCredential(agentId),
    select: (agent) => agent?.workerCredential,
    enabled: allowed && !!agentId,
    refetchInterval: pollUnlessRefused,
  });
  // A disabled query still returns its cached answer.
  return allowed ? data : undefined;
}

/** Empty until one agent has its own token: a swarm that uses none sees nothing new. */
function sharedKeyAgentIds(agents: Agent[] | null): string[] {
  const idsOf = (kind: WorkerCredential["kind"]) =>
    (agents ?? []).filter((agent) => agent.workerCredential?.kind === kind).map(({ id }) => id);
  return idsOf("worker_token").length > 0 ? idsOf("shared_key") : [];
}

const NO_AGENTS: string[] = [];

/** The agents that the list marks with a `Shared key` chip. */
export function useSharedKeyAgentIds(): string[] {
  const allowed = useWorkerCredentialAccess();
  const { data } = useQuery({
    queryKey: ["worker-credentials"],
    queryFn: () => api.fetchAgentsWithCredential(),
    select: sharedKeyAgentIds,
    enabled: allowed,
    refetchInterval: pollUnlessRefused,
  });
  return (allowed ? data : undefined) ?? NO_AGENTS;
}

/**
 * Create or rotate the agent's own token. `gcTime: 0` drops the finished mutation from the
 * cache at once, so the plaintext lives only in the dialog that shows it.
 */
export function useIssueWorkerToken(agentId: string) {
  return useMutation({
    mutationFn: (action: "create" | "rotate") =>
      action === "create" ? api.createWorkerToken(agentId) : api.rotateWorkerToken(agentId),
    gcTime: 0,
  });
}

export function useRevokeWorkerToken(agentId: string) {
  return useMutation({ mutationFn: () => api.revokeWorkerToken(agentId) });
}
