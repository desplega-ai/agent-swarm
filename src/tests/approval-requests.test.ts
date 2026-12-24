import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { createServer as createHttpServer, type Server } from "node:http";
import {
  cancelApprovalRequestById,
  cancelPendingApprovalRequestsForRun,
  claimApprovalCancellationNotification,
  closeDb,
  completeApprovalCancellationNotificationClaim,
  createAgent,
  createApprovalRequest,
  createTaskExtended,
  createUser,
  createWorkflow,
  createWorkflowRun,
  createWorkflowRunStep,
  getAgentCurrentTask,
  getApprovalRequestById,
  getApprovalRequestByStepId,
  getDbClient,
  getTaskById,
  getWorkflowRun,
  getWorkflowRunStep,
  initDb,
  releaseApprovalCancellationNotificationClaim,
  resolveApprovalRequest,
  startTask,
  updateApprovalRequestNotifications,
  updateWorkflowRun,
  updateWorkflowRunStep,
} from "../be/db";
import {
  getWorkflowApprovalUnavailableReason,
  handleApprovalRequests,
} from "../http/approval-requests";
import type { ExecutorMeta } from "../types";
import { postApprovalCancellationUpdates } from "../workflows/approval-notifications";
import { checkpointStepWaiting } from "../workflows/checkpoint";
import type { ExecutorDependencies } from "../workflows/executors/base";
import { HumanInTheLoopExecutor } from "../workflows/executors/human-in-the-loop";
import { cancelWorkflowRunStep } from "../workflows/resume";
import { listenOnFreePort } from "./test-net";

const TEST_DB_PATH = "./test-approval-requests.sqlite";

// ─── Helpers ────────────────────────────────────────────────

function makeApprovalData(overrides?: Record<string, unknown>) {
  return {
    id: crypto.randomUUID(),
    title: "Approve deployment",
    questions: [{ id: "q1", type: "approval", label: "Approve?", required: true }],
    approvers: { policy: "any" as const },
    ...overrides,
  };
}

function createProductionApprovalServer(): Server {
  return createHttpServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const handled = await handleApprovalRequests(
      req,
      res,
      url.pathname.split("/").filter(Boolean),
      url.searchParams,
    );
    if (!handled) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    }
  });
}

// ─── Test Setup ─────────────────────────────────────────────

// SPIKE (ask-stop-resume): these cover the off switch path, a follow-up task per answer.
beforeAll(() => {
  process.env.ASK_STOP_RESUME = "false";
});
afterAll(() => {
  delete process.env.ASK_STOP_RESUME;
});

describe("Approval Requests", () => {
  let server: Server;
  let baseUrl = "";

  beforeAll(async () => {
    try {
      await unlink(TEST_DB_PATH);
    } catch {}
    initDb(TEST_DB_PATH);
    server = createProductionApprovalServer();
    const port = await listenOnFreePort(server);
    baseUrl = `http://localhost:${port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    closeDb();
    try {
      await unlink(TEST_DB_PATH);
      await unlink(`${TEST_DB_PATH}-wal`);
      await unlink(`${TEST_DB_PATH}-shm`);
    } catch {}
  });

  // ─── DB Functions ───────────────────────────────────────────

  describe("DB: createApprovalRequest", () => {
    test("creates request with timeout and computes expiresAt", async () => {
      const data = makeApprovalData({ timeoutSeconds: 3600 });
      const before = Date.now();
      const result = await createApprovalRequest(data);

      expect(result.expiresAt).toBeTruthy();
      const expiresMs = new Date(result.expiresAt!).getTime();
      // expiresAt should be roughly now + 3600s
      expect(expiresMs).toBeGreaterThanOrEqual(before + 3600 * 1000 - 5000);
      expect(expiresMs).toBeLessThanOrEqual(before + 3600 * 1000 + 5000);
    });

    test("stamps createdBy when provided, round-trips through getApprovalRequestById", async () => {
      const requester = await createUser({
        name: "Approval Provenance User",
        email: "approval-provenance@example.com",
      });
      const data = makeApprovalData({ createdBy: requester.id });
      const created = await createApprovalRequest(data);
      expect(created.createdBy).toBe(requester.id);

      const fetched = await getApprovalRequestById(created.id);
      expect(fetched?.createdBy).toBe(requester.id);
    });
  });

  describe("DB: getApprovalRequestByStepId", () => {
    test("returns the request linked to a step", async () => {
      const stepId = crypto.randomUUID();
      const data = makeApprovalData({
        workflowRunId: crypto.randomUUID(),
        workflowRunStepId: stepId,
      });
      await createApprovalRequest(data);
      const fetched = await getApprovalRequestByStepId(stepId);
      expect(fetched).not.toBeNull();
      expect(fetched!.id).toBe(data.id);
    });
  });

  describe("DB: resolveApprovalRequest", () => {
    test("resolves a pending request to approved", async () => {
      const data = makeApprovalData();
      await createApprovalRequest(data);

      const result = await resolveApprovalRequest(data.id, {
        status: "approved",
        responses: { q1: { approved: true } },
        resolvedBy: "user-1",
      });

      expect(result).not.toBeNull();
      expect(result!.status).toBe("approved");
      expect(result!.responses).toEqual({ q1: { approved: true } });
      expect(result!.resolvedBy).toBe("user-1");
      expect(result!.resolvedAt).toBeTruthy();
    });

    test("returns null when trying to resolve an already-resolved request", async () => {
      const data = makeApprovalData();
      await createApprovalRequest(data);
      await resolveApprovalRequest(data.id, { status: "approved" });

      // Second resolve should fail (idempotency guard)
      const result = await resolveApprovalRequest(data.id, { status: "rejected" });
      expect(result).toBeNull();
    });

    test("does not resolve a workflow approval after its run is cancelled", async () => {
      const workflow = await createWorkflow({
        name: `approval-cancel-${crypto.randomUUID()}`,
        definition: { nodes: [] },
      });
      const runId = crypto.randomUUID();
      const stepId = crypto.randomUUID();
      await createWorkflowRun({ id: runId, workflowId: workflow.id });
      await createWorkflowRunStep({
        id: stepId,
        runId,
        nodeId: "approval",
        nodeType: "human-in-the-loop",
      });
      // Asked while the run was live; the run was cancelled after, leaving
      // the request pending (a cancelled step's trigger would close it).
      const approval = await createApprovalRequest(
        makeApprovalData({ workflowRunId: runId, workflowRunStepId: stepId }),
      );
      await updateWorkflowRun(runId, { status: "cancelled" });

      const result = await resolveApprovalRequest(
        approval.id,
        { status: "approved", responses: { q1: { approved: true } } },
        { requireActionableWorkflow: true },
      );

      expect(result).toBeNull();
      expect(await getWorkflowApprovalUnavailableReason(approval)).toBe(
        "The workflow run is cancelled and this approval is no longer actionable",
      );
      expect((await getApprovalRequestById(approval.id))?.status).toBe("pending");
    });

    test("does not resolve an approval linked to a step from another run", async () => {
      const workflow = await createWorkflow({
        name: `approval-mismatched-run-${crypto.randomUUID()}`,
        definition: { nodes: [] },
      });
      const firstRunId = crypto.randomUUID();
      const secondRunId = crypto.randomUUID();
      const secondStepId = crypto.randomUUID();
      await createWorkflowRun({ id: firstRunId, workflowId: workflow.id });
      await createWorkflowRun({ id: secondRunId, workflowId: workflow.id });
      await createWorkflowRunStep({
        id: secondStepId,
        runId: secondRunId,
        nodeId: "approval",
        nodeType: "human-in-the-loop",
      });
      await updateWorkflowRunStep(secondStepId, { status: "waiting" });
      const approval = await createApprovalRequest(
        makeApprovalData({
          workflowRunId: firstRunId,
          workflowRunStepId: secondStepId,
        }),
      );

      expect(
        await resolveApprovalRequest(
          approval.id,
          { status: "approved", responses: { q1: { approved: true } } },
          { requireActionableWorkflow: true },
        ),
      ).toBeNull();
      expect(await getWorkflowApprovalUnavailableReason(approval)).toBe(
        "The human-in-the-loop step belongs to a different workflow run",
      );
    });
  });

  describe("DB: cancelPendingApprovalRequestsForRun", () => {
    test("records cancellation and posts one line to the stored Slack thread", async () => {
      const runId = crypto.randomUUID();
      const approval = await createApprovalRequest(
        makeApprovalData({
          workflowRunId: runId,
          workflowRunStepId: crypto.randomUUID(),
          notificationChannels: [
            { channel: "slack", target: "C123", messageTs: "1234567890.123456" },
          ],
        }),
      );

      const cancelled = await cancelPendingApprovalRequestsForRun(runId, "Superseded by v2");
      expect(cancelled).toHaveLength(1);
      expect(cancelled[0]?.status).toBe("cancelled");
      expect(cancelled[0]?.resolutionReason).toBe("Superseded by v2");
      expect(cancelled[0]?.resolvedAt).toBeTruthy();

      const postMessage = mock(async () => ({}));
      await postApprovalCancellationUpdates(cancelled, "Superseded by v2", {
        chat: { postMessage },
      });
      expect(postMessage).toHaveBeenCalledTimes(1);
      expect(postMessage.mock.calls[0]?.[0]).toEqual({
        channel: "C123",
        thread_ts: "1234567890.123456",
        text: "This approval is no longer actionable: Superseded by v2",
        unfurl_links: false,
        unfurl_media: false,
      });
      await postApprovalCancellationUpdates(cancelled, "Superseded by v2", {
        chat: { postMessage },
      });
      expect(postMessage).toHaveBeenCalledTimes(1);

      expect(await cancelPendingApprovalRequestsForRun(runId, "again")).toEqual([]);
      expect((await getApprovalRequestById(approval.id))?.resolutionReason).toBe(
        "Superseded by v2",
      );
    });

    test("posts after a late Slack timestamp is stored", async () => {
      const runId = crypto.randomUUID();
      const approval = await createApprovalRequest(
        makeApprovalData({
          workflowRunId: runId,
          workflowRunStepId: crypto.randomUUID(),
          notificationChannels: [{ channel: "slack", target: "C123" }],
        }),
      );
      const cancelled = await cancelPendingApprovalRequestsForRun(runId, "Superseded");
      const postMessage = mock(async () => ({}));

      await postApprovalCancellationUpdates(cancelled, "Superseded", {
        chat: { postMessage },
      });
      expect(postMessage).not.toHaveBeenCalled();

      await updateApprovalRequestNotifications(approval.id, [
        { channel: "slack", target: "C123", messageTs: "123.456" },
      ]);
      const latest = await getApprovalRequestById(approval.id);
      await postApprovalCancellationUpdates([latest!], "Superseded", {
        chat: { postMessage },
      });
      expect(postMessage).toHaveBeenCalledTimes(1);
    });

    test("retries only the Slack thread whose delivery failed", async () => {
      const runId = crypto.randomUUID();
      const approval = await createApprovalRequest(
        makeApprovalData({
          workflowRunId: runId,
          workflowRunStepId: crypto.randomUUID(),
          notificationChannels: [
            { channel: "slack", target: "C_OK", messageTs: "123.456" },
            { channel: "slack", target: "C_RETRY", messageTs: "789.012" },
          ],
        }),
      );
      const cancelled = await cancelPendingApprovalRequestsForRun(runId, "Superseded");
      let retryFailures = 0;
      const postMessage = mock(async ({ channel }: { channel: string }) => {
        if (channel === "C_RETRY" && retryFailures++ === 0) {
          throw new Error("temporary Slack outage");
        }
        return {};
      });

      await postApprovalCancellationUpdates(cancelled, "Superseded", {
        chat: { postMessage },
      });
      const latest = await getApprovalRequestById(approval.id);
      await postApprovalCancellationUpdates([latest!], "Superseded", {
        chat: { postMessage },
      });
      expect(postMessage.mock.calls.map(([input]) => input.channel)).toEqual([
        "C_OK",
        "C_RETRY",
        "C_RETRY",
      ]);
    });

    test("a stale lease owner cannot finalize or release a reclaimed notification", async () => {
      const runId = crypto.randomUUID();
      const approval = await createApprovalRequest(
        makeApprovalData({ workflowRunId: runId, workflowRunStepId: crypto.randomUUID() }),
      );
      await cancelPendingApprovalRequestsForRun(runId, "Superseded");
      const key = "C123:123.456";
      const first = await claimApprovalCancellationNotification(approval.id, key);
      expect(first).not.toBeNull();

      const staleAt = new Date(Date.now() - 61_000).toISOString();
      await getDbClient().run(
        "UPDATE approval_requests SET cancellationNotificationClaims = ? WHERE id = ?",
        [
          JSON.stringify({
            [key]: { claimedAt: staleAt, leaseToken: first!.leaseToken },
          }),
          approval.id,
        ],
      );
      const second = await claimApprovalCancellationNotification(approval.id, key);
      expect(second).not.toBeNull();
      expect(second!.leaseToken).not.toBe(first!.leaseToken);

      await releaseApprovalCancellationNotificationClaim(approval.id, key, first!.leaseToken);
      expect(await claimApprovalCancellationNotification(approval.id, key)).toBeNull();
      await completeApprovalCancellationNotificationClaim(approval.id, key, first!.leaseToken);
      expect(await claimApprovalCancellationNotification(approval.id, key)).toBeNull();

      await completeApprovalCancellationNotificationClaim(approval.id, key, second!.leaseToken);
      expect(await claimApprovalCancellationNotification(approval.id, key)).toBeNull();
    });

    test("a late waiting checkpoint cannot revive a cancelled run and step", async () => {
      const workflow = await createWorkflow({
        name: `approval-checkpoint-race-${crypto.randomUUID()}`,
        definition: { nodes: [] },
      });
      const runId = crypto.randomUUID();
      const stepId = crypto.randomUUID();
      await createWorkflowRun({ id: runId, workflowId: workflow.id });
      await createWorkflowRunStep({
        id: stepId,
        runId,
        nodeId: "approval",
        nodeType: "human-in-the-loop",
      });
      await updateWorkflowRun(runId, { status: "cancelled", error: "Superseded" });
      await updateWorkflowRunStep(stepId, { status: "cancelled", error: "Superseded" });

      expect(await checkpointStepWaiting(runId, stepId, {})).toBe(false);
      const approval = await createApprovalRequest(
        makeApprovalData({ workflowRunId: runId, workflowRunStepId: stepId }),
      );
      expect(await getWorkflowApprovalUnavailableReason(approval)).toContain(
        "workflow run is cancelled",
      );
    });

    test("direct HITL step cancellation terminalizes its pending approval", async () => {
      const workflow = await createWorkflow({
        name: `approval-step-cancel-${crypto.randomUUID()}`,
        definition: { nodes: [] },
      });
      const runId = crypto.randomUUID();
      const stepId = crypto.randomUUID();
      await createWorkflowRun({ id: runId, workflowId: workflow.id });
      await createWorkflowRunStep({
        id: stepId,
        runId,
        nodeId: "approval",
        nodeType: "human-in-the-loop",
      });
      const approval = await createApprovalRequest(
        makeApprovalData({
          workflowRunId: runId,
          workflowRunStepId: stepId,
          notificationChannels: [{ channel: "slack", target: "C123", messageTs: "123.456" }],
        }),
      );

      const postMessage = mock(async () => ({}));
      await cancelWorkflowRunStep(stepId, "Step superseded", {
        chat: { postMessage },
      });

      expect(await getApprovalRequestById(approval.id)).toMatchObject({
        status: "cancelled",
        resolutionReason: "Step superseded",
      });
      expect(postMessage).toHaveBeenCalledWith({
        channel: "C123",
        thread_ts: "123.456",
        text: "This approval is no longer actionable: Step superseded",
        unfurl_links: false,
        unfurl_media: false,
      });
    });

    test("retrying a cancelled HITL step reuses its persisted reason", async () => {
      const workflow = await createWorkflow({
        name: `approval-step-retry-${crypto.randomUUID()}`,
        definition: { nodes: [] },
      });
      const runId = crypto.randomUUID();
      const stepId = crypto.randomUUID();
      await createWorkflowRun({ id: runId, workflowId: workflow.id });
      await createWorkflowRunStep({
        id: stepId,
        runId,
        nodeId: "approval",
        nodeType: "human-in-the-loop",
      });
      await createApprovalRequest(
        makeApprovalData({
          workflowRunId: runId,
          workflowRunStepId: stepId,
          notificationChannels: [{ channel: "slack", target: "C123", messageTs: "123.456" }],
        }),
      );

      const failedPost = mock(async () => {
        throw new Error("temporary Slack outage");
      });
      await cancelWorkflowRunStep(stepId, "Original reason", {
        chat: { postMessage: failedPost },
      });

      const retryPost = mock(async () => ({}));
      await cancelWorkflowRunStep(stepId, "Different retry reason", {
        chat: { postMessage: retryPost },
      });
      expect(retryPost.mock.calls[0]?.[0].text).toBe(
        "This approval is no longer actionable: Original reason",
      );
    });
  });

  describe("DB: cancelApprovalRequestById", () => {
    test("a second call returns null and changes nothing", async () => {
      const data = makeApprovalData();
      await createApprovalRequest(data);
      const first = await cancelApprovalRequestById(data.id, { reason: "first", resolvedBy: null });

      const second = await cancelApprovalRequestById(data.id, {
        reason: "second",
        resolvedBy: "user-2",
      });
      expect(second).toBeNull();
      const row = await getApprovalRequestById(data.id);
      expect(row!.resolutionReason).toBe("first");
      expect(row!.resolvedBy).toBeNull();
      expect(row!.resolvedAt).toBe(first!.resolvedAt);
    });

    test("returns null for approved and timeout requests", async () => {
      const approved = makeApprovalData();
      await createApprovalRequest(approved);
      await resolveApprovalRequest(approved.id, { status: "approved" });
      const timedOut = makeApprovalData();
      await createApprovalRequest(timedOut);
      await resolveApprovalRequest(timedOut.id, { status: "timeout" });

      expect(
        await cancelApprovalRequestById(approved.id, { reason: "x", resolvedBy: null }),
      ).toBeNull();
      expect(
        await cancelApprovalRequestById(timedOut.id, { reason: "x", resolvedBy: null }),
      ).toBeNull();
      expect((await getApprovalRequestById(approved.id))!.status).toBe("approved");
      expect((await getApprovalRequestById(timedOut.id))!.status).toBe("timeout");
    });

    test("a cancelled row matches the Slack cancellation claim", async () => {
      const data = makeApprovalData();
      await createApprovalRequest(data);
      await cancelApprovalRequestById(data.id, { reason: "gone", resolvedBy: null });

      const claim = await claimApprovalCancellationNotification(data.id, "slack:C1:1.0");
      expect(claim).not.toBeNull();
    });
  });

  // ─── HTTP Endpoints ─────────────────────────────────────────

  describe("HTTP: POST /api/approval-requests", () => {
    test("creates an approval request and returns 201", async () => {
      const res = await fetch(`${baseUrl}/api/approval-requests`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Deploy to production?",
          questions: [{ id: "q1", type: "approval", label: "Approve?", required: true }],
          approvers: { policy: "any" },
        }),
      });

      expect(res.status).toBe(201);
      const data = (await res.json()) as {
        approvalRequest: { id: string; status: string; title: string };
      };
      expect(data.approvalRequest.id).toBeTruthy();
      expect(data.approvalRequest.status).toBe("pending");
      expect(data.approvalRequest.title).toBe("Deploy to production?");
    });
  });

  describe("HTTP: GET /api/approval-requests", () => {
    test("applies status before limiting newer rows", async () => {
      const pending = await createApprovalRequest(
        makeApprovalData({ title: "Older pending request" }),
      );
      await getDbClient().run("UPDATE approval_requests SET createdAt = ? WHERE id = ?", [
        "2099-01-01T00:00:00.000Z",
        pending.id,
      ]);

      for (const index of [1, 2]) {
        const resolved = await createApprovalRequest(
          makeApprovalData({ title: `Newer resolved request ${index}` }),
        );
        await resolveApprovalRequest(resolved.id, {
          status: "approved",
          responses: { q1: { approved: true } },
        });
        await getDbClient().run("UPDATE approval_requests SET createdAt = ? WHERE id = ?", [
          `2100-01-0${index}T00:00:00.000Z`,
          resolved.id,
        ]);
      }

      const unfiltered = await fetch(`${baseUrl}/api/approval-requests?limit=1`);
      const unfilteredData = (await unfiltered.json()) as {
        approvalRequests: Array<{ id: string }>;
      };
      expect(unfilteredData.approvalRequests[0]?.id).not.toBe(pending.id);

      const filtered = await fetch(`${baseUrl}/api/approval-requests?status=pending&limit=1`);
      expect(filtered.status).toBe(200);
      const filteredData = (await filtered.json()) as {
        approvalRequests: Array<{ id: string; status: string }>;
      };
      expect(filteredData.approvalRequests).toEqual([
        expect.objectContaining({ id: pending.id, status: "pending" }),
      ]);
    });

    test("filters by workflowRunId", async () => {
      const runId = crypto.randomUUID();
      // Create one with this runId
      await createApprovalRequest(makeApprovalData({ workflowRunId: runId }));

      const res = await fetch(`${baseUrl}/api/approval-requests?workflowRunId=${runId}`);
      expect(res.status).toBe(200);
      const data = (await res.json()) as { approvalRequests: Array<{ workflowRunId: string }> };
      expect(data.approvalRequests).toHaveLength(1);
      expect(data.approvalRequests[0].workflowRunId).toBe(runId);
    });
  });

  describe("HTTP: POST /api/approval-requests/:id/respond", () => {
    test("production route rejects a late response after workflow cancellation", async () => {
      const workflow = await createWorkflow({
        name: `approval-http-cancel-${crypto.randomUUID()}`,
        definition: { nodes: [] },
      });
      const runId = crypto.randomUUID();
      const stepId = crypto.randomUUID();
      await createWorkflowRun({ id: runId, workflowId: workflow.id });
      await createWorkflowRunStep({
        id: stepId,
        runId,
        nodeId: "approval",
        nodeType: "human-in-the-loop",
      });
      const approval = await createApprovalRequest(
        makeApprovalData({ workflowRunId: runId, workflowRunStepId: stepId }),
      );
      await updateWorkflowRun(runId, { status: "cancelled", error: "Superseded" });
      await updateWorkflowRunStep(stepId, { status: "cancelled", error: "Superseded" });

      const response = await fetch(`${baseUrl}/api/approval-requests/${approval.id}/respond`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ responses: { q1: { approved: true } } }),
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        error: "Approval request already resolved with status: cancelled: Superseded",
      });
      expect((await getApprovalRequestById(approval.id))?.status).toBe("cancelled");
    });

    test("approves a pending request as operator despite the display claim", async () => {
      const created = await createApprovalRequest(makeApprovalData());

      const res = await fetch(`${baseUrl}/api/approval-requests/${created.id}/respond`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          responses: { q1: { approved: true } },
          respondedBy: "tester",
        }),
      });

      expect(res.status).toBe(200);
      const data = (await res.json()) as {
        approvalRequest: { status: string; resolvedBy: string };
      };
      expect(data.approvalRequest.status).toBe("approved");
      expect(data.approvalRequest.resolvedBy).toBe("operator");
    });

    test("rejects when approval question has approved: false", async () => {
      const created = await createApprovalRequest(makeApprovalData());

      const res = await fetch(`${baseUrl}/api/approval-requests/${created.id}/respond`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          responses: { q1: { approved: false } },
        }),
      });

      expect(res.status).toBe(200);
      const data = (await res.json()) as { approvalRequest: { status: string } };
      expect(data.approvalRequest.status).toBe("rejected");
    });

    test("keeps the request pending when a required rejection reason is blank", async () => {
      const created = await createApprovalRequest(
        makeApprovalData({
          questions: [
            { id: "q1", type: "approval", label: "Approve?", required: true },
            { id: "reason", type: "text", label: "Reason", required: true },
          ],
        }),
      );

      const res = await fetch(`${baseUrl}/api/approval-requests/${created.id}/respond`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          responses: { q1: { approved: false }, reason: "   " },
        }),
      });

      expect(res.status).toBe(400);
      expect((await getApprovalRequestById(created.id))?.status).toBe("pending");
    });

    test("approves when there are no approval-type questions", async () => {
      const created = await createApprovalRequest(
        makeApprovalData({
          questions: [{ id: "q1", type: "text", label: "Comments" }],
        }),
      );

      const res = await fetch(`${baseUrl}/api/approval-requests/${created.id}/respond`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ responses: { q1: "Looks good" } }),
      });

      expect(res.status).toBe(200);
      const data = (await res.json()) as { approvalRequest: { status: string } };
      // No approval-type questions means default is "approved"
      expect(data.approvalRequest.status).toBe("approved");
    });

    test("production route defaults required to true and validates answered optional questions", async () => {
      const post = (path: string, body: unknown) =>
        fetch(`${baseUrl}${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
      const create = async (questions: unknown[]) => {
        const res = await post("/api/approval-requests", {
          title: "Defaults",
          questions,
          approvers: { policy: "any" },
        });
        expect(res.status).toBe(201);
        return ((await res.json()) as { approvalRequest: { id: string; questions: unknown[] } })
          .approvalRequest;
      };
      // A question that does not set `required` is stored as required: an empty answer is refused.
      const lax = await create([{ id: "go", type: "approval", label: "Go?" }]);
      expect(lax.questions).toEqual([{ id: "go", type: "approval", label: "Go?", required: true }]);
      const empty = await post(`/api/approval-requests/${lax.id}/respond`, { responses: {} });
      expect(empty.status).toBe(400);
      expect((await getApprovalRequestById(lax.id))?.status).toBe("pending");

      // An answered optional question is validated; an unanswered one is allowed.
      const optional = await create([
        { id: "go", type: "approval", label: "Go?" },
        {
          id: "color",
          type: "single-select",
          label: "Color",
          required: false,
          options: [{ value: "red", label: "Red" }],
        },
      ]);
      const outOfOptions = await post(`/api/approval-requests/${optional.id}/respond`, {
        responses: { go: { approved: true }, color: "green" },
      });
      expect(outOfOptions.status).toBe(400);
      expect(((await outOfOptions.json()) as { error: string }).error).toContain("color");
      expect((await getApprovalRequestById(optional.id))?.status).toBe("pending");
      const unanswered = await post(`/api/approval-requests/${optional.id}/respond`, {
        responses: { go: { approved: true }, color: "" },
      });
      expect(unanswered.status).toBe(200);
    });
  });

  // ─── HITL Executor ──────────────────────────────────────────

  describe("HumanInTheLoopExecutor", () => {
    const mockDeps: ExecutorDependencies = {
      db: {
        createApprovalRequest,
        getApprovalRequestByStepId,
      } as unknown as typeof import("../be/db"),
      eventBus: { emit: () => {}, on: () => {}, off: () => {} },
      interpolate: (template: string) => template,
    };

    const mockMeta: ExecutorMeta = {
      runId: "00000000-0000-0000-0000-000000000010",
      stepId: crypto.randomUUID(),
      nodeId: "hitl-node",
      workflowId: "00000000-0000-0000-0000-000000000012",
      dryRun: false,
    };

    async function liveMeta(): Promise<ExecutorMeta> {
      const workflow = await createWorkflow({
        name: `hitl-executor-${crypto.randomUUID()}`,
        definition: { nodes: [] },
      });
      const runId = crypto.randomUUID();
      const stepId = crypto.randomUUID();
      await createWorkflowRun({ id: runId, workflowId: workflow.id });
      await createWorkflowRunStep({
        id: stepId,
        runId,
        nodeId: mockMeta.nodeId,
        nodeType: "human-in-the-loop",
      });
      return { ...mockMeta, workflowId: workflow.id, runId, stepId };
    }

    test("creates approval request and returns async marker", async () => {
      const meta = await liveMeta();
      const { stepId } = meta;
      const executor = new HumanInTheLoopExecutor(mockDeps);
      expect(executor.type).toBe("human-in-the-loop");
      expect(executor.mode).toBe("async");

      const result = await executor.run({
        config: {
          title: "Deploy approval",
          questions: [{ id: "q1", type: "approval", label: "Approve?", required: true }],
          approvers: { policy: "any" },
        },
        context: {},
        meta,
      });

      expect(result.status).toBe("success");
      expect((result as any).async).toBe(true);
      expect((result as any).waitFor).toBe("approval.resolved");

      const created = await getApprovalRequestByStepId(stepId);
      expect(created?.status).toBe("pending");
      expect((result as any).correlationId).toBe(created!.id);
      expect(created!.workflowRunId).toBe(meta.runId);
      expect(created!.title).toBe("Deploy approval");
      expect(created!.workflowRunStepId).toBe(stepId);
    });

    test("creates a terminal approval when cancellation wins the creation race", async () => {
      const meta = await liveMeta();
      const { runId, stepId } = meta;
      await updateWorkflowRun(runId, { status: "cancelled", error: "Superseded" });
      await updateWorkflowRunStep(stepId, { status: "cancelled", error: "Superseded" });

      const executor = new HumanInTheLoopExecutor({
        ...mockDeps,
        db: (await import("../be/db")) as typeof import("../be/db"),
      });
      const result = await executor.run({
        config: {
          title: "Stale approval",
          questions: [{ id: "q1", type: "approval", label: "Approve?" }],
          approvers: { policy: "any" },
        },
        context: {},
        meta,
      });

      expect(result.status).toBe("success");
      expect((result as { async?: boolean }).async).toBe(true);
      expect((await getApprovalRequestByStepId(stepId))?.status).toBe("cancelled");
      expect((await getApprovalRequestByStepId(stepId))?.resolutionReason).toBe("Superseded");
    });

    test("stamps createdBy from meta.requestedByUserId (workflow-run provenance)", async () => {
      const requester = await createUser({
        name: "HITL Requester",
        email: "hitl-requester@example.com",
      });
      const meta = { ...(await liveMeta()), requestedByUserId: requester.id };
      const { stepId } = meta;
      const executor = new HumanInTheLoopExecutor(mockDeps);

      await executor.run({
        config: {
          title: "Deploy approval",
          questions: [{ id: "q1", type: "approval", label: "Approve?", required: true }],
          approvers: { policy: "any" },
        },
        context: {},
        meta,
      });

      const created = await getApprovalRequestByStepId(stepId);
      expect(created?.createdBy).toBe(requester.id);
    });

    test("idempotency: returns async marker for pending existing request", async () => {
      const meta = await liveMeta();
      const { stepId } = meta;
      // Pre-create an approval request for this step
      const existingId = crypto.randomUUID();
      await createApprovalRequest({
        id: existingId,
        title: "Pre-existing",
        questions: [{ id: "q1", type: "approval", label: "Approve?" }],
        approvers: { policy: "any" },
        workflowRunId: meta.runId,
        workflowRunStepId: stepId,
      });

      const executor = new HumanInTheLoopExecutor(mockDeps);
      const result = await executor.run({
        config: {
          title: "Deploy approval",
          questions: [{ id: "q1", type: "approval", label: "Approve?" }],
          approvers: { policy: "any" },
        },
        context: {},
        meta,
      });

      expect(result.status).toBe("success");
      expect((result as any).async).toBe(true);
      expect((result as any).waitFor).toBe("approval.resolved");
      expect((result as any).correlationId).toBe(existingId);
    });

    test("idempotency: returns resolved result for completed request", async () => {
      const meta = await liveMeta();
      const { stepId } = meta;
      const existingId = crypto.randomUUID();
      await createApprovalRequest({
        id: existingId,
        title: "Already resolved",
        questions: [{ id: "q1", type: "approval", label: "Approve?" }],
        approvers: { policy: "any" },
        workflowRunId: meta.runId,
        workflowRunStepId: stepId,
      });
      await resolveApprovalRequest(existingId, {
        status: "approved",
        responses: { q1: { approved: true } },
      });

      const executor = new HumanInTheLoopExecutor(mockDeps);
      const result = await executor.run({
        config: {
          title: "Deploy approval",
          questions: [{ id: "q1", type: "approval", label: "Approve?" }],
          approvers: { policy: "any" },
        },
        context: {},
        meta,
      });

      expect(result.status).toBe("success");
      expect((result as any).async).toBeUndefined();
      expect(result.output).toBeDefined();
      expect(result.output!.requestId).toBe(existingId);
      expect(result.output!.status).toBe("approved");
      expect(result.nextPort).toBe("approved");
    });

    test("idempotency: fails instead of routing a cancelled request as approved", async () => {
      const meta = await liveMeta();
      const { stepId } = meta;
      const existingId = crypto.randomUUID();
      await createApprovalRequest({
        id: existingId,
        title: "Cancelled request",
        questions: [{ id: "q1", type: "approval", label: "Approve?" }],
        approvers: { policy: "any" },
        workflowRunId: meta.runId,
        workflowRunStepId: stepId,
      });
      await cancelPendingApprovalRequestsForRun(meta.runId, "Run superseded");

      const executor = new HumanInTheLoopExecutor(mockDeps);
      const result = await executor.run({
        config: {
          title: "Deploy approval",
          questions: [{ id: "q1", type: "approval", label: "Approve?" }],
          approvers: { policy: "any" },
        },
        context: {},
        meta,
      });

      expect(result).toEqual({
        status: "failed",
        error: "Approval request was cancelled: Run superseded",
      });
    });

    test("idempotency: returns rejected result with correct nextPort", async () => {
      const meta = await liveMeta();
      const { stepId } = meta;
      const existingId = crypto.randomUUID();
      await createApprovalRequest({
        id: existingId,
        title: "Rejected request",
        questions: [{ id: "q1", type: "approval", label: "Approve?" }],
        approvers: { policy: "any" },
        workflowRunId: meta.runId,
        workflowRunStepId: stepId,
      });
      await resolveApprovalRequest(existingId, {
        status: "rejected",
        responses: { q1: { approved: false } },
      });

      const executor = new HumanInTheLoopExecutor(mockDeps);
      const result = await executor.run({
        config: {
          title: "Deploy approval",
          questions: [{ id: "q1", type: "approval", label: "Approve?" }],
          approvers: { policy: "any" },
        },
        context: {},
        meta,
      });

      expect(result.status).toBe("success");
      expect(result.output!.status).toBe("rejected");
      expect(result.nextPort).toBe("rejected");
    });

    test("stores timeout config in request", async () => {
      const meta = await liveMeta();
      const { stepId } = meta;
      const executor = new HumanInTheLoopExecutor(mockDeps);

      await executor.run({
        config: {
          title: "Timed approval",
          questions: [{ id: "q1", type: "approval", label: "Approve?" }],
          approvers: { policy: "any" },
          timeout: { seconds: 7200, action: "reject" },
        },
        context: {},
        meta,
      });

      const created = await getApprovalRequestByStepId(stepId);
      expect(created).not.toBeNull();
      expect(created!.timeoutSeconds).toBe(7200);
      expect(created!.expiresAt).toBeTruthy();
    });
  });

  // ─── Server-side sourceTaskId fallback ───────────────────────
  describe("getAgentCurrentTask fallback for sourceTaskId", () => {
    test("returns the most recent in-progress task for an agent", async () => {
      const agent = await createAgent({
        name: "test-current-task-agent",
        isLead: true,
        status: "idle",
      });

      // Create a task and set it to in_progress
      const task = await createTaskExtended("lead agent task", {
        agentId: agent.id,
        source: "mcp",
      });
      await startTask(task.id);

      const currentTask = await getAgentCurrentTask(agent.id);
      expect(currentTask).not.toBeNull();
      expect(currentTask!.id).toBe(task.id);
    });
  });

  describe("updateApprovalRequestNotifications", () => {
    test("stores messageTs back in notification channels", async () => {
      const channels = [
        { channel: "slack", target: "C12345" },
        { channel: "email", target: "user@example.com" },
      ];
      const approval = await createApprovalRequest(
        makeApprovalData({ notificationChannels: channels }),
      );
      expect(approval.notificationChannels).toEqual(channels);

      const updatedChannels = [
        { channel: "slack", target: "C12345", messageTs: "1234567890.123456" },
        { channel: "email", target: "user@example.com" },
      ];
      await updateApprovalRequestNotifications(approval.id, updatedChannels);

      const fetched = await getApprovalRequestById(approval.id);
      expect(fetched).not.toBeNull();
      expect(fetched!.notificationChannels).toEqual(updatedChannels);
    });
  });

  describe("HTTP (production handler): late answers and cancel", () => {
    let lead: { id: string };
    let owner: { id: string };
    let worker: { id: string };

    beforeAll(async () => {
      lead = await createAgent({ name: "cancel-lead", isLead: true, status: "idle" });
      owner = await createAgent({ name: "cancel-owner", isLead: false, status: "idle" });
      worker = await createAgent({ name: "cancel-other", isLead: false, status: "idle" });
    });

    async function post(path: string, body: unknown, agentId?: string) {
      const response = await fetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(agentId ? { "X-Agent-ID": agentId } : {}),
        },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: (await response.json()) as Record<string, any> };
    }

    async function sourceTask(status = "in_progress") {
      const task = await createTaskExtended(`approval source ${crypto.randomUUID()}`, {
        agentId: owner.id,
        source: "mcp",
      });
      await getDbClient().run("UPDATE agent_tasks SET status = ? WHERE id = ?", [status, task.id]);
      return task.id;
    }

    async function followUps(parentTaskId: string) {
      return getDbClient().query<{ id: string; task: string }>(
        "SELECT id, task FROM agent_tasks WHERE taskType = 'hitl-follow-up' AND parentTaskId = ?",
        [parentTaskId],
      );
    }

    async function setTimes(id: string, times: { expiresAt?: string | null; createdAt?: string }) {
      if (times.expiresAt !== undefined) {
        await getDbClient().run("UPDATE approval_requests SET expiresAt = ? WHERE id = ?", [
          times.expiresAt,
          id,
        ]);
      }
      if (times.createdAt) {
        await getDbClient().run("UPDATE approval_requests SET createdAt = ? WHERE id = ?", [
          times.createdAt,
          id,
        ]);
      }
    }

    const approve = { responses: { q1: { approved: true } } };

    async function followUpIds() {
      return getDbClient().query(
        "SELECT id FROM agent_tasks WHERE taskType = 'hitl-follow-up' ORDER BY id",
      );
    }

    test("no follow-up for workflow-linked requests (workflowRunId set)", async () => {
      const { approvalId } = await makeRun("waiting", await sourceTask());
      const before = await followUpIds();
      const res = await post(`/api/approval-requests/${approvalId}/respond`, approve);
      expect(res.status).toBe(200);
      expect(res.body.approvalRequest.status).toBe("approved");
      expect(await followUpIds()).toEqual(before);
    });

    test("no follow-up when sourceTaskId is missing", async () => {
      const approval = await createApprovalRequest(makeApprovalData());
      expect(approval.sourceTaskId).toBeNull();
      const before = await followUpIds();
      const res = await post(`/api/approval-requests/${approval.id}/respond`, approve);
      expect(res.status).toBe(200);
      expect(res.body.approvalRequest.status).toBe("approved");
      expect(await followUpIds()).toEqual(before);
    });

    test("a respond on a standalone request still creates the hitl.follow_up task", async () => {
      const taskId = await sourceTask();
      await getDbClient().run(
        "UPDATE agent_tasks SET slackChannelId = ?, slackThreadTs = ?, slackUserId = ? WHERE id = ?",
        ["C_FOLLOW_UP", "9999999999.000000", "U_FOLLOW_UP", taskId],
      );
      const data = makeApprovalData({ sourceTaskId: taskId });
      await createApprovalRequest(data);

      const res = await post(`/api/approval-requests/${data.id}/respond`, approve);

      expect(res.status).toBe(200);
      expect(res.body.approvalRequest.status).toBe("approved");
      const tasks = await followUps(taskId);
      expect(tasks).toHaveLength(1);
      expect(tasks[0]!.task).toContain("Human responded to your approval request");
      const followUp = (await getTaskById(tasks[0]!.id))!;
      expect(followUp.slackChannelId).toBe("C_FOLLOW_UP");
      expect(followUp.slackThreadTs).toBe("9999999999.000000");
      expect(followUp.slackUserId).toBe("U_FOLLOW_UP");
    });

    test("a respond still creates the hitl.follow_up task after the source task completes", async () => {
      const taskId = await sourceTask("completed");
      const data = makeApprovalData({ sourceTaskId: taskId });
      await createApprovalRequest(data);

      const res = await post(`/api/approval-requests/${data.id}/respond`, approve);

      expect(res.status).toBe(200);
      expect(res.body.approvalRequest.status).toBe("approved");
      const tasks = await followUps(taskId);
      expect(tasks).toHaveLength(1);
      expect(tasks[0]!.task).toContain("Human responded to your approval request");
    });

    test("a late answer gets 409 and the request becomes timeout", async () => {
      const taskId = await sourceTask();
      const data = makeApprovalData({ sourceTaskId: taskId });
      await createApprovalRequest(data);
      await setTimes(data.id, { expiresAt: new Date(Date.now() - 60_000).toISOString() });

      const res = await post(`/api/approval-requests/${data.id}/respond`, approve);

      expect(res.status).toBe(409);
      expect(res.body.error).toContain("Approval request expired at");
      const row = await getApprovalRequestById(data.id);
      expect(row!.status).toBe("timeout");
      expect(row!.responses).toBeNull();
      expect(row!.resolutionReason).toStartWith("Timed out: the answer arrived after the deadline");
      const tasks = await followUps(taskId);
      expect(tasks).toHaveLength(1);
      expect(tasks[0]!.task).toContain("timed out with no answer");
      expect(tasks[0]!.task).not.toContain("Human responded");

      const again = await post(`/api/approval-requests/${data.id}/respond`, approve);
      expect(again.status).toBe(409);
      expect(again.body.error).toContain("already resolved with status: timeout");
    });

    test("an answer before expiresAt is accepted", async () => {
      const data = makeApprovalData({ timeoutSeconds: 3600 });
      await createApprovalRequest(data);
      const res = await post(`/api/approval-requests/${data.id}/respond`, approve);
      expect(res.status).toBe(200);
      expect(res.body.approvalRequest.status).toBe("approved");
    });

    test("age alone never refuses an answer", async () => {
      const data = makeApprovalData();
      await createApprovalRequest(data);
      await setTimes(data.id, { createdAt: new Date(Date.now() - 100 * 86_400_000).toISOString() });
      const res = await post(`/api/approval-requests/${data.id}/respond`, approve);
      expect(res.status).toBe(200);
    });

    test("cancel sets cancelled with reason and caller, then is idempotent", async () => {
      const data = makeApprovalData();
      await createApprovalRequest(data);

      const first = await post(
        `/api/approval-requests/${data.id}/cancel`,
        { reason: "no longer needed" },
        lead.id,
      );
      expect(first.status).toBe(200);
      expect(first.body.approvalRequest.status).toBe("cancelled");
      expect(first.body.approvalRequest.resolutionReason).toBe("no longer needed");
      expect(first.body.approvalRequest.resolvedBy).toBe(lead.id);
      expect(first.body.alreadyCancelled).toBe(false);
      expect(first.body.runCancelled).toBe(false);

      const second = await post(`/api/approval-requests/${data.id}/cancel`, {}, lead.id);
      expect(second.status).toBe(200);
      expect(second.body.alreadyCancelled).toBe(true);
    });

    test("cancel on approved or timeout requests returns 409", async () => {
      for (const status of ["approved", "timeout"] as const) {
        const data = makeApprovalData();
        await createApprovalRequest(data);
        await resolveApprovalRequest(data.id, { status });
        const res = await post(`/api/approval-requests/${data.id}/cancel`, {}, lead.id);
        expect(res.status).toBe(409);
      }
    });

    test("only a lead or the source task owner agent may cancel", async () => {
      const taskId = await sourceTask();
      const denied = makeApprovalData({ sourceTaskId: taskId });
      await createApprovalRequest(denied);
      expect((await post(`/api/approval-requests/${denied.id}/cancel`, {}, worker.id)).status).toBe(
        403,
      );
      expect((await post(`/api/approval-requests/${denied.id}/cancel`, {}, owner.id)).status).toBe(
        200,
      );

      const byLead = makeApprovalData({ sourceTaskId: taskId });
      await createApprovalRequest(byLead);
      expect((await post(`/api/approval-requests/${byLead.id}/cancel`, {}, lead.id)).status).toBe(
        200,
      );
      expect(await followUps(taskId)).toHaveLength(0);
    });

    async function makeRun(status: "waiting" | "cancelled" | "completed", sourceTaskId?: string) {
      const workflow = await createWorkflow({
        name: `approval-cancel-${crypto.randomUUID()}`,
        definition: { nodes: [] },
      });
      const runId = crypto.randomUUID();
      const stepId = crypto.randomUUID();
      await createWorkflowRun({ id: runId, workflowId: workflow.id });
      await createWorkflowRunStep({
        id: stepId,
        runId,
        nodeId: "approval",
        nodeType: "human-in-the-loop",
      });
      const approval = await createApprovalRequest(
        makeApprovalData({
          workflowRunId: runId,
          workflowRunStepId: stepId,
          sourceTaskId,
          requireActionableWorkflow: true,
        }),
      );
      await updateWorkflowRunStep(stepId, { status: "waiting" });
      await updateWorkflowRun(runId, { status });
      return { runId, stepId, approvalId: approval.id };
    }

    test("cancel on a waiting run cancels the run, its step, and its task", async () => {
      const { runId, stepId, approvalId } = await makeRun("waiting");
      // Linked directly: the engine binds a step's task while the step is
      // still running, and this step is already parked.
      const task = await createTaskExtended("step task", {
        agentId: owner.id,
        source: "mcp",
        workflowRunId: runId,
      });
      await getDbClient().run(
        "UPDATE agent_tasks SET status = 'in_progress', workflowRunStepId = ? WHERE id = ?",
        [stepId, task.id],
      );

      const res = await post(
        `/api/approval-requests/${approvalId}/cancel`,
        { reason: "stop the run" },
        lead.id,
      );

      expect(res.status).toBe(200);
      expect(res.body.approvalRequest.status).toBe("cancelled");
      expect(res.body.approvalRequest.resolvedBy).toBe(lead.id);
      expect(res.body.runCancelled).toBe(true);
      const run = await getWorkflowRun(runId);
      expect(run!.status).toBe("cancelled");
      expect(run!.error).toBe("stop the run");
      expect((await getWorkflowRunStep(stepId))!.status).toBe("cancelled");
      expect((await getTaskById(task.id))!.status).toBe("cancelled");
    });

    test("cancel on an expired pending request returns 409 and times it out", async () => {
      const taskId = await sourceTask();
      const data = makeApprovalData({ sourceTaskId: taskId });
      await createApprovalRequest(data);
      await setTimes(data.id, { expiresAt: new Date(Date.now() - 60_000).toISOString() });

      const res = await post(`/api/approval-requests/${data.id}/cancel`, {}, lead.id);

      expect(res.status).toBe(409);
      expect(res.body.error).toContain("Approval request expired at");
      const row = await getApprovalRequestById(data.id);
      expect(row!.status).toBe("timeout");
      expect(row!.resolutionReason).toStartWith(
        "Timed out: the cancellation arrived after the deadline",
      );
      const tasks = await followUps(taskId);
      expect(tasks).toHaveLength(1);
      expect(tasks[0]!.task).toContain("timed out with no answer");
    });

    test("cancel on an expired request of a waiting run leaves the run for its timeout branch", async () => {
      const { runId, stepId, approvalId } = await makeRun("waiting");
      await setTimes(approvalId, { expiresAt: new Date(Date.now() - 60_000).toISOString() });

      const res = await post(`/api/approval-requests/${approvalId}/cancel`, {}, lead.id);

      expect(res.status).toBe(409);
      expect((await getApprovalRequestById(approvalId))!.status).toBe("timeout");
      expect((await getWorkflowRun(runId))!.status).toBe("waiting");
      expect((await getWorkflowRunStep(stepId))!.status).toBe("waiting");
    });

    test("cancel on a dead run leaves the run alone", async () => {
      for (const status of ["cancelled", "completed"] as const) {
        const { runId, approvalId } = await makeRun(status);
        const res = await post(`/api/approval-requests/${approvalId}/cancel`, {}, lead.id);
        expect(res.status).toBe(200);
        expect(res.body.runCancelled).toBe(false);
        expect((await getWorkflowRun(runId))!.status).toBe(status);
      }
    });
  });
});
