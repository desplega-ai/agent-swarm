import type { TaskAttachmentRow, TaskSteeringMessageRow } from "@desplega/storage";
import {
  type SteeringAttachment,
  SteeringAttachmentsSchema,
  type SteeringMessage,
  type SteeringSource,
  type SteeringStatus,
  type SteerMode,
  type TaskAttachment,
} from "../../../types";
import { getStorage } from "../../storage";

/**
 * The stored JSON snapshot of a steering message's files (migration 394).
 * NULL, an empty list or unreadable JSON reads as none.
 */
export function parseSteeringAttachments(
  raw: string | null | undefined,
): SteeringAttachment[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = SteeringAttachmentsSchema.safeParse(JSON.parse(raw));
    return parsed.success && parsed.data.length > 0 ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function parseAttachmentCapabilities(
  value: string | null,
): Record<string, unknown> | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function rowToTaskAttachment(row: TaskAttachmentRow): TaskAttachment {
  return {
    id: row.id,
    taskId: row.task_id,
    agentId: row.agent_id,
    name: row.name,
    kind: row.kind as TaskAttachment["kind"],
    url: row.url ?? undefined,
    path: row.path ?? undefined,
    pageId: row.page_id ?? undefined,
    providerId: row.provider_id ?? undefined,
    providerKey: row.provider_key ?? undefined,
    capabilities: parseAttachmentCapabilities(row.capabilities),
    orgId: row.agent_fs_org_id ?? undefined,
    driveId: row.agent_fs_drive_id ?? undefined,
    mimeType: row.mime_type ?? undefined,
    sizeBytes: row.size_bytes ?? undefined,
    sha256: row.sha256 ?? undefined,
    intent: row.intent ?? undefined,
    description: row.description ?? undefined,
    isPrimary: !!row.is_primary,
    createdAt: row.created_at,
    createdBy: row.created_by ?? undefined,
    updatedBy: row.updated_by ?? undefined,
  };
}

export function rowToSteeringMessage(row: TaskSteeringMessageRow): SteeringMessage {
  const senderId =
    row.created_by_kind === "user" ? row.created_by_user_id : row.created_by_agent_id;
  const senderLabel =
    row.created_by_kind === "system"
      ? "system"
      : `${row.sender_name?.trim() || senderId || "Unknown"} (${row.created_by_kind})`;
  return {
    id: row.id,
    taskId: row.task_id,
    body: row.body,
    mode: row.mode as SteerMode,
    status: row.status as SteeringStatus,
    deliveredMode: (row.delivered_mode as SteerMode | null) ?? undefined,
    source: row.source as SteeringSource,
    senderLabel,
    createdByKind: row.created_by_kind as SteeringMessage["createdByKind"],
    createdByUserId: row.created_by_user_id ?? undefined,
    createdByAgentId: row.created_by_agent_id ?? undefined,
    promotedTaskId: row.promoted_task_id ?? undefined,
    createdAt: row.created_at,
    deliveredAt: row.delivered_at ?? undefined,
    handledAt: row.handled_at ?? undefined,
    handledNote: row.handled_note ?? undefined,
    attachments: parseSteeringAttachments(row.attachments),
  };
}

/**
 * Batched attachment loader: one query per 500 task ids instead of one per
 * task on session load. Keyed by task id, ordered by `created_at` then
 * insertion order.
 */
export async function getTaskAttachmentsForTasks(
  taskIds: readonly string[],
): Promise<Map<string, TaskAttachment[]>> {
  const result = new Map<string, TaskAttachment[]>();
  const unique = [...new Set(taskIds)];
  for (const id of unique) result.set(id, []);
  for (let i = 0; i < unique.length; i += 500) {
    const rows = await getStorage().repos.tasks.listTaskAttachmentsForTasks(
      unique.slice(i, i + 500),
    );
    for (const row of rows) {
      result.get(row.task_id)?.push(rowToTaskAttachment(row));
    }
  }
  return result;
}

/**
 * Batched steering-message loader: one query per 500 task ids instead of one
 * per task on session load. Keyed by task id, ordered by `created_at` then
 * insertion order.
 */
export async function getSteeringMessagesForTasks(
  taskIds: readonly string[],
): Promise<Map<string, SteeringMessage[]>> {
  const result = new Map<string, SteeringMessage[]>();
  const unique = [...new Set(taskIds)];
  for (const id of unique) result.set(id, []);
  for (let i = 0; i < unique.length; i += 500) {
    const rows = await getStorage().repos.tasks.listSteeringMessagesForTasks(
      unique.slice(i, i + 500),
    );
    for (const row of rows) {
      result.get(row.task_id)?.push(rowToSteeringMessage(row));
    }
  }
  return result;
}
