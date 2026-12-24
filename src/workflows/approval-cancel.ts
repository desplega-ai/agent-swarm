import {
  type ApprovalRequest,
  cancelApprovalRequestById,
  getApprovalRequestById,
  getTaskById,
  resolveApprovalRequest,
} from "../be/db";
import { getWorkflowRunStatus } from "../be/db/workflow-runs";
import { getStorage } from "../be/storage";
import { can, type RbacPrincipal } from "../rbac";
import { askStopTag } from "../utils/ask-mode";
import {
  createApprovalFollowUpTask,
  postApprovalCancellationUpdates,
} from "./approval-notifications";
import { cancelWorkflowRunRows, postTreeApprovalCancellations } from "./resume";
import { resolveWorkflowRunPrincipal } from "./run-principal";

export type CancelApprovalRequestResult =
  | { ok: true; request: ApprovalRequest; alreadyCancelled: boolean; runCancelled: boolean }
  | { ok: false; status: 403 | 404 | 409; message: string };

const LIVE_RUN_STATUSES = new Set(["running", "waiting"]);

/**
 * Cancel 1 pending approval request. Shared by the HTTP route, the MCP tool,
 * and the dashboard Discard button. A request that gates a live workflow run
 * cancels that run too.
 */
export async function cancelApprovalRequest(input: {
  id: string;
  reason?: string;
  principal: RbacPrincipal;
  resolvedBy: string | null;
  source?: "http" | "mcp";
}): Promise<CancelApprovalRequestResult> {
  const finalReason = input.reason ?? "Cancelled through the API";
  let authorized = false;

  // A null write means a concurrent change; re-read and apply the rules again.
  for (let attempt = 0; attempt < 3; attempt++) {
    const existing = await getApprovalRequestById(input.id);
    if (!existing) return { ok: false, status: 404, message: "Approval request not found" };
    if (existing.status === "cancelled") {
      return { ok: true, request: existing, alreadyCancelled: true, runCancelled: false };
    }
    if (existing.status !== "pending") {
      return {
        ok: false,
        status: 409,
        message: `Approval request already resolved with status: ${existing.status}`,
      };
    }

    if (!authorized) {
      const ownerAgentId = await approvalOwnerAgentId(existing);
      const decision = can({
        principal: input.principal,
        verb: "approval.cancel.any",
        resource: { kind: "owned", ownerAgentId },
        source: input.source ?? "http",
      });
      if (!decision.allow) return { ok: false, status: 403, message: decision.reason };
      authorized = true;
    }

    const result = await cancelApprovalRequestAndRun(input.id, {
      reason: finalReason,
      resolvedBy: input.resolvedBy,
    });
    if (!result) continue;
    if ("timedOut" in result) {
      return {
        ok: false,
        status: 409,
        message: `Approval request expired at ${result.timedOut.expiresAt}`,
      };
    }
    return {
      ok: true,
      request: result.request,
      alreadyCancelled: false,
      runCancelled: result.runCancelled,
    };
  }

  return { ok: false, status: 409, message: "Approval request changed during cancellation" };
}

/**
 * The agent that owns a request: its source task's agent, else the agent its
 * workflow run acts as. A workflow approval node has no source task, so
 * without the run fallback only a lead or a person could cancel it.
 */
async function approvalOwnerAgentId(request: ApprovalRequest): Promise<string | null> {
  if (request.sourceTaskId) return (await getTaskById(request.sourceTaskId))?.agentId ?? null;
  if (request.workflowRunId) {
    const principal = await resolveWorkflowRunPrincipal(null, request.workflowRunId);
    return principal.ok === true ? (principal.agentId ?? null) : null;
  }
  return request.createdByAgentId ?? null;
}

/**
 * Cancel 1 pending request and its live workflow run in 1 transaction: both
 * commit, or neither does. The Slack thread updates run after COMMIT.
 * Returns null when the request was not pending. A pending request whose
 * explicit expiresAt passed becomes timeout instead, in the same transaction.
 */
export async function cancelApprovalRequestAndRun(
  id: string,
  data: { reason: string; resolvedBy: string | null; slackReason?: string },
): Promise<
  { request: ApprovalRequest; runCancelled: boolean } | { timedOut: ApprovalRequest } | null
> {
  const storage = getStorage();
  return await storage.transaction(async () => {
    // An elapsed explicit deadline wins over the cancel. A workflow run then
    // routes on its timeout port through getStuckApprovalRuns, as for a late answer.
    const current = await getApprovalRequestById(id);
    if (
      current?.status === "pending" &&
      current.expiresAt &&
      new Date(current.expiresAt) < new Date()
    ) {
      const timedOut = await resolveApprovalRequest(id, {
        status: "timeout",
        resolutionReason: `Timed out: the cancellation arrived after the deadline ${current.expiresAt}`,
      });
      if (!timedOut) return null;
      await createApprovalFollowUpTask(timedOut, "hitl.timeout");
      return { timedOut };
    }

    const request = await cancelApprovalRequestById(id, {
      reason: data.reason,
      resolvedBy: data.resolvedBy,
    });
    if (!request) return null;

    // The request is cancelled first so it keeps this reason; the run cancel
    // then skips it because it is no longer pending. The run's child tree is
    // cancelled with it.
    let runCancelled = false;
    let treeRunIds: string[] = [];
    const runId = request.workflowRunId;
    if (runId) {
      const status = await getWorkflowRunStatus(runId);
      if (status && LIVE_RUN_STATUSES.has(status)) {
        const result = await cancelWorkflowRunRows(runId, data.reason);
        runCancelled = result.cancelled;
        treeRunIds = result.runIds;
      }
    }

    // A task that stopped to ask still has to hear that no answer is coming.
    const source = request.sourceTaskId ? await getTaskById(request.sourceTaskId) : null;
    if (source?.tags?.includes(askStopTag(request.id))) {
      await createApprovalFollowUpTask(request, "hitl.follow_up");
    }

    const slackReason = data.slackReason ?? data.reason;
    storage.afterCommit(async () => {
      await postApprovalCancellationUpdates([request], slackReason);
      if (runCancelled) {
        // Other requests the tree cancel closed get the run's reason.
        await postTreeApprovalCancellations(treeRunIds, data.reason, {
          exceptRequestId: request.id,
        });
      }
    });
    return { request, runCancelled };
  });
}
