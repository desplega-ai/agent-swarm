import { parseOpencodeAgentAllowlist } from "../tasks/opencode-agent";

/** Refresh from authoritative task/config APIs; task env is not policy. */
export async function authorizeNativeOpencodeAgent(
  input: {
    apiUrl: string;
    apiKey: string;
    agentId: string;
    taskId: string;
    opencodeAgent: string;
    claimEpoch?: number;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const headers = { Authorization: `Bearer ${input.apiKey}`, "X-Agent-ID": input.agentId };
  const response = await fetchImpl(`${input.apiUrl}/api/tasks/${input.taskId}`, { headers });
  if (!response.ok) throw new Error("Native OpenCode task admission failed");
  const task = (await response.json()) as {
    status?: string;
    agentId?: string;
    opencodeAgent?: string;
    claimEpoch?: number;
  };
  if (
    task.status !== "in_progress" ||
    task.agentId !== input.agentId ||
    task.opencodeAgent !== input.opencodeAgent ||
    (input.claimEpoch !== undefined && task.claimEpoch !== input.claimEpoch)
  ) {
    throw new Error("Native OpenCode task selection changed before execution");
  }
  const assignee = await fetchImpl(`${input.apiUrl}/api/agents/${input.agentId}`, { headers });
  if (!assignee.ok) throw new Error("Native OpenCode assignee admission failed");
  const agent = (await assignee.json()) as { harnessProvider?: string; provider?: string };
  if ((agent.harnessProvider ?? agent.provider) !== "opencode") {
    throw new Error("Native OpenCode selection requires an OpenCode worker");
  }
  const policy = await fetchImpl(
    `${input.apiUrl}/api/config?scope=agent&scopeId=${encodeURIComponent(input.agentId)}&key=OPENCODE_ALLOWED_AGENTS`,
    { headers },
  );
  if (!policy.ok) throw new Error("Native OpenCode policy admission failed");
  const body = (await policy.json()) as {
    configs: Array<{ key: string; scope: string; scopeId: string; value: string }>;
  };
  const rows = body.configs.filter(
    (row) =>
      row.scope === "agent" &&
      row.scopeId === input.agentId &&
      row.key === "OPENCODE_ALLOWED_AGENTS",
  );
  let fingerprint: string | undefined;
  try {
    if (rows.length === 1) {
      fingerprint = parseOpencodeAgentAllowlist(rows[0]?.value).find(
        (entry) => entry.id === input.opencodeAgent,
      )?.fingerprint;
    }
  } catch {
    // Parser diagnostics can quote policy input. Keep execution errors bounded.
  }
  if (!fingerprint) {
    throw new Error("Native OpenCode agent is not permitted by the worker policy");
  }
  return fingerprint;
}
