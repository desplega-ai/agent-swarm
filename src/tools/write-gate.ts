import {
  allowsLegacyCatalogWrites,
  workerCatalogWritesAllowed,
} from "@/be/catalog-write-permission";
import { catalogWritePrincipal } from "@/http/request-principal";
import { can } from "@/rbac";
import { getCurrentRequestAuth } from "@/utils/request-auth-context";
import { type RequestInfo, toolErr } from "./utils";

export async function denyUnless(
  requestInfo: RequestInfo,
  verb: "workflow.write.any" | "schedule.write.any",
  message: string,
) {
  const principal = await catalogWritePrincipal(
    getCurrentRequestAuth(),
    requestInfo.agentId,
    "anonymous-agent",
  );
  if (allowsLegacyCatalogWrites(principal)) return null;
  if (can({ principal, verb, resource: { kind: "none" }, source: "mcp" }).allow) return null;
  return toolErr(message, {
    data: {
      yourAgentId: requestInfo.agentId,
      ...(workerCatalogWritesAllowed() ? {} : { reason: "catalog_write_denied" }),
    },
  });
}
