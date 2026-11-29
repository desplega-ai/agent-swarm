import { allowsUnrestrictedWrite, workerWritesRestricted } from "@/be/worker-write-restriction";
import { writePrincipal } from "@/http/request-principal";
import { can } from "@/rbac";
import { getCurrentRequestAuth } from "@/utils/request-auth-context";
import { type RequestInfo, toolErr } from "./utils";

export async function denyUnless(
  requestInfo: RequestInfo,
  verb: "workflow.write.any" | "schedule.write.any",
  message: string,
) {
  const principal = await writePrincipal(
    getCurrentRequestAuth(),
    requestInfo.agentId,
    "anonymous-agent",
  );
  if (allowsUnrestrictedWrite(principal)) return null;
  if (can({ principal, verb, resource: { kind: "none" }, source: "mcp" }).allow) return null;
  return toolErr(message, {
    data: {
      yourAgentId: requestInfo.agentId,
      ...(workerWritesRestricted() ? { reason: "worker_write_restricted" } : {}),
    },
  });
}
