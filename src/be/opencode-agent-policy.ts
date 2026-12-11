import {
  OPENCODE_ALLOWED_AGENTS,
  OpencodeAgentIdSchema,
  parseOpencodeAgentAllowlist,
} from "../tasks/opencode-agent";
import { getAgentById, getSwarmConfigs } from "./db";

/** No filesystem discovery here: policy admission precedes all native config. */
export async function opencodeAgentSelectionError(input: {
  opencodeAgent?: string;
  agentId?: string | null;
  offeredTo?: string | null;
}): Promise<string | null> {
  if (input.opencodeAgent === undefined) return null;
  if (!OpencodeAgentIdSchema.safeParse(input.opencodeAgent).success)
    return "Invalid native OpenCode agent selector";
  if (!input.agentId || input.offeredTo)
    return "Native OpenCode selection requires an explicitly assigned worker (offers and pool tasks are unsupported)";
  const agent = await getAgentById(input.agentId);
  if (!agent || (agent.harnessProvider ?? agent.provider) !== "opencode")
    return "Native OpenCode selection requires an OpenCode worker";
  const rows = await getSwarmConfigs({
    scope: "agent",
    scopeId: input.agentId,
    key: OPENCODE_ALLOWED_AGENTS,
  });
  if (rows.some((row) => row.isSecret)) {
    return "OPENCODE_ALLOWED_AGENTS must not be secret";
  }
  try {
    if (
      rows.length !== 1 ||
      !parseOpencodeAgentAllowlist(rows[0]?.value).some((entry) => entry.id === input.opencodeAgent)
    ) {
      return "Native OpenCode agent is not permitted by the worker policy";
    }
  } catch {
    return "Native OpenCode worker policy requires approved {id, fingerprint} entries; obtain a fingerprint and ask an administrator to reapprove";
  }
  return null;
}
