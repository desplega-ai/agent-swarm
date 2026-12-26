import { cancelApprovalRequestAndRun } from "../workflows/approval-cancel";
import { createApprovalFollowUpTask } from "../workflows/approval-notifications";
import {
  type ApprovalRequest,
  getExpiredPendingApprovals,
  getStaleApprovalRequests,
  resolveApprovalRequest,
} from "./db";
import { getStorage } from "./storage";

export const DEFAULT_APPROVAL_REQUEST_AUTO_CANCELLATION_DAYS = 7;
/** The start of the reason when the sweep cancels a request. The history of the inbox reads it. */
export const AUTO_CANCELLED = "Auto-cancelled by the approval sweep";
/** A thousand years. Far more days give no valid date. */
const MAX_AUTO_CANCELLATION_DAYS = 365_000;

// Days a pending approval request with no explicit expiresAt may wait before
// the heartbeat sweep cancels it. 0 turns auto-cancellation off.
//
// Read DYNAMICALLY, not captured at module load: this module is imported by
// the heartbeat before `loadGlobalConfigsIntoEnv()` hydrates swarm_config
// into `process.env`, so a module-level capture would leave a
// dashboard-saved override permanently inert (even across restarts).
export function approvalRequestAutoCancellationDays(): number {
  const raw = process.env.APPROVAL_REQUEST_AUTO_CANCELLATION_DAYS;
  if (raw != null && /^\d+$/.test(raw.trim())) {
    return Math.min(Number.parseInt(raw.trim(), 10), MAX_AUTO_CANCELLATION_DAYS);
  }
  return DEFAULT_APPROVAL_REQUEST_AUTO_CANCELLATION_DAYS;
}

/**
 * Cancel every pending request with no explicit expiresAt that is older than
 * APPROVAL_REQUEST_AUTO_CANCELLATION_DAYS. A request that gates a live
 * workflow run cancels that run too. Creates no follow-up task and emits no
 * workflow event.
 */
export async function autoCancelStaleApprovalRequests(
  now = new Date(),
): Promise<{ cancelled: ApprovalRequest[]; runsCancelled: string[] }> {
  const days = approvalRequestAutoCancellationDays();
  if (days === 0) return { cancelled: [], runsCancelled: [] };

  const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();
  const stale = await getStaleApprovalRequests({ cutoff });
  const reason = `${AUTO_CANCELLED} after ${days} days with no response`;

  // Each request and its live run cancel in 1 transaction. A failed row
  // rolls back alone and the next tick retries it.
  const cancelled: ApprovalRequest[] = [];
  const runsCancelled: string[] = [];
  for (const row of stale) {
    try {
      const result = await cancelApprovalRequestAndRun(row.id, {
        reason,
        resolvedBy: null,
        slackReason: "auto-cancelled with no response",
      });
      if (!result || "timedOut" in result) continue;
      cancelled.push(result.request);
      if (result.runCancelled && result.request.workflowRunId) {
        runsCancelled.push(result.request.workflowRunId);
      }
    } catch (err) {
      console.error(
        `[approval-sweep] could not cancel approval request ${row.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (cancelled.length > 0) {
    console.log(
      `[approval-sweep] auto-cancelled ${cancelled.length} stale approval requests and ${runsCancelled.length} workflow runs`,
    );
  }
  return { cancelled, runsCancelled };
}

/**
 * Set `timeout` on every pending request whose explicit expiresAt passed,
 * whatever the state of its workflow run. A standalone request whose source
 * task is still active gets a `hitl.timeout` follow-up task.
 */
export async function timeoutExpiredApprovalRequests(
  now = new Date(),
): Promise<{ timedOut: ApprovalRequest[] }> {
  const expired = await getExpiredPendingApprovals({ now: now.toISOString() });
  const timedOut: ApprovalRequest[] = [];
  for (const row of expired) {
    // The status change and the follow-up task commit together: a crash
    // between them cannot leave a timeout with no follow-up task.
    try {
      const updated = await getStorage().transaction(async () => {
        const request = await resolveApprovalRequest(row.id, {
          status: "timeout",
          resolutionReason: `Timed out by the approval sweep: no answer before ${row.expiresAt}`,
        });
        if (request) await createApprovalFollowUpTask(request, "hitl.timeout");
        return request;
      });
      if (updated) timedOut.push(updated);
    } catch (err) {
      console.error(
        `[approval-sweep] could not time out approval request ${row.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (timedOut.length > 0) {
    console.log(`[approval-sweep] timed out ${timedOut.length} expired approval requests`);
  }
  return { timedOut };
}
