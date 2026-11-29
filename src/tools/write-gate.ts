import { catalogWritePrincipal } from "@/http/request-principal";
import { can, type PermissionVerb } from "@/rbac";
import { getCurrentRequestAuth } from "@/utils/request-auth-context";
import { type RequestInfo, toolErr } from "./utils";

export async function denyUnless(requestInfo: RequestInfo, verb: PermissionVerb, message: string) {
  const principal = await catalogWritePrincipal(
    getCurrentRequestAuth(),
    requestInfo.agentId,
    "anonymous-agent",
  );
  if (can({ principal, verb, resource: { kind: "none" }, source: "mcp" }).allow) return null;
  return toolErr(message, { data: { yourAgentId: requestInfo.agentId } });
}
