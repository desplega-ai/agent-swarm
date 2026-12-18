/**
 * `swarm:task.updated`: one event per task status change. The storage
 * repository calls the listener after every status write, inside the write's
 * transaction, so the snapshot sees the committed row and a rollback drops it.
 * Independent of the task log and of the per-status bus events.
 */
import { randomUUID } from "node:crypto";
import { setTaskTransitionListener, type TaskRow } from "@desplega/storage";
import { parseOriginChain } from "../../../utils/origin-chain";
import { scrubSecrets } from "../../../utils/secret-scrubber";
import { dispatchOntologyEventAfterCommit } from "../../../workflows/ontology-dispatch";

function parseTags(raw: string | null): string[] {
  try {
    const value: unknown = JSON.parse(raw ?? "[]");
    return Array.isArray(value) ? value.filter((t): t is string => typeof t === "string") : [];
  } catch {
    return [];
  }
}

/** The fields a trigger's `where` can test; no task text or output. */
export function taskEventSummary(row: TaskRow): Record<string, unknown> {
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    statusKind: row.statusKind,
    failureReason: row.failureReason ? scrubSecrets(row.failureReason) : null,
    agentId: row.agentId,
    creatorAgentId: row.creatorAgentId,
    requestedByUserId: row.requestedByUserId,
    taskType: row.taskType,
    tags: parseTags(row.tags),
    parentTaskId: row.parentTaskId,
    workflowRunId: row.workflowRunId,
    lastUpdatedAt: row.lastUpdatedAt,
  };
}

export function queueTaskUpdatedEvent(beforeStatus: string | null, row: TaskRow): void {
  dispatchOntologyEventAfterCommit(
    "swarm:task.updated",
    {
      model: "swarm:task",
      rowId: row.id,
      op: "updated",
      before: { status: beforeStatus },
      after: taskEventSummary(row),
      changed: ["status"],
      delivery_id: randomUUID(),
    },
    // Who: the writing request's identity (none for a background sweep), not the assignee.
    { rowChain: parseOriginChain(row.originChain) },
  );
}

export function installTaskTransitionEvents(): void {
  setTaskTransitionListener(queueTaskUpdatedEvent);
}
