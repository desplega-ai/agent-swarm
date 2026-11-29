import { workerWritesRestricted } from "@/be/worker-write-restriction";
import { writePrincipal } from "@/http/request-principal";
import { can } from "@/rbac";
import { getCurrentRequestAuth } from "@/utils/request-auth-context";
import { type RequestInfo, toolErr } from "./utils";

/**
 * The MCP gate for RESTRICT_WORKER_WRITES. With the setting off it returns null at once:
 * no principal is resolved and no audit row is written.
 */
export async function denyUnless(
  requestInfo: RequestInfo,
  verb: "workflow.write.any" | "schedule.write.any",
  message: string,
) {
  if (!workerWritesRestricted()) return null;
  const principal = await writePrincipal(
    getCurrentRequestAuth(),
    requestInfo.agentId,
    "anonymous-agent",
  );
  if (can({ principal, verb, resource: { kind: "none" }, source: "mcp" }).allow) return null;
  return toolErr(message, {
    data: { yourAgentId: requestInfo.agentId, reason: "worker_write_restricted" },
  });
}
