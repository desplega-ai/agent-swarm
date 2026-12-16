import { assetForkPrincipal } from "../../http/request-principal";
import { can } from "../../rbac";
import type { RestoreAssetInput } from "../../types";
import type { HttpRequestAuth } from "../../utils/request-auth-context";
import { isActiveUser } from "../access-summary";
import type { AssetForkCaller } from "../assets/fork";
import { getUserById } from "../db";
import { getAgentHeader, isRetiredExtensionAgent } from "../db/agents";
import { ADMIN_ROLE_ID } from "../rbac-roles";
import { getStorage } from "../storage";
import { ReplacedAssetError } from "./replacement-error";

type RestoreAuthorization = {
  actorKind: "user" | "agent" | "operator";
  actorId: string;
  approverId: string | null;
  approvedVersion: number | null;
};

function refuseRestore(): never {
  throw new ReplacedAssetError(
    "Only an admin, the operator or a Lead with admin approval can restore an asset.",
    403,
  );
}

/** Resolve credentials again inside the restore transaction, including on replay. */
export function restoreCaller(
  auth: HttpRequestAuth | null,
  transportAgentId: string | undefined,
  source: AssetForkCaller["source"],
): AssetForkCaller {
  return {
    source,
    resolve: async () => {
      if (
        !auth ||
        auth.page ||
        (auth.kind === "agent" && (auth.sourceScriptRunId || auth.sourceStepId))
      ) {
        refuseRestore();
      }
      if (auth.kind === "agent") {
        const live = await getStorage().repos.sessions.isLiveNonScriptSession(
          auth.tokenId,
          auth.agentId,
          new Date().toISOString(),
        );
        if (!live) refuseRestore();
      }
      if (auth.kind === "user" && auth.tokenId) {
        const users = getStorage().repos.users;
        const token = await users.findUserTokenSummary(auth.tokenId);
        if (
          token?.userId !== auth.userId ||
          token.label === "script-run" ||
          !(await users.isLiveUserToken(auth.tokenId, auth.userId, new Date().toISOString()))
        )
          refuseRestore();
      }
      return {
        principal: await assetForkPrincipal(auth, transportAgentId),
        actor: auth.kind === "user" ? auth.userId : null,
      };
    },
  };
}

export async function authorizeAssetRestore(
  input: RestoreAssetInput,
  caller: AssetForkCaller,
): Promise<RestoreAuthorization> {
  const { principal } = await caller.resolve();
  if (
    !principal ||
    !can({
      principal,
      source: caller.source,
      verb: "extension.write",
      resource: { kind: "extension", extensionId: input.extensionId, createdByAgentId: null },
    }).allow
  )
    refuseRestore();

  if (principal.kind === "agent") {
    const lead = await getAgentHeader(principal.agentId);
    if (
      !lead?.isLead ||
      (await isRetiredExtensionAgent(principal.agentId, lead)) ||
      !input.approvalRequestId
    )
      refuseRestore();
    const { assertApprovedRestore } = await import("./replaced-review-task");
    const approval = await assertApprovedRestore(
      { ...input, approvalRequestId: input.approvalRequestId },
      principal.agentId,
    );
    return {
      actorKind: "agent",
      actorId: principal.agentId,
      approverId: approval.approverId,
      approvedVersion: approval.version,
    };
  }
  if (input.approvalRequestId) refuseRestore();
  if (principal.kind === "user") {
    const user = await getUserById(principal.userId);
    if (!user || !isActiveUser(user)) refuseRestore();
    const roles = await getStorage().repos.rbac.listUserRoles(user.id);
    if (!roles.some((role) => role.id === ADMIN_ROLE_ID)) refuseRestore();
    return { actorKind: "user", actorId: user.id, approverId: null, approvedVersion: null };
  }
  if (principal.kind !== "operator") refuseRestore();
  return { actorKind: "operator", actorId: "operator", approverId: null, approvedVersion: null };
}
