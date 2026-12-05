import { createHash } from "node:crypto";
import type { ProfileSyncReceiptRow } from "@desplega/storage";
import type { Agent, ProfileSyncReceipt } from "../../types";
import { getStorage } from "../storage";

/** The profile fields a worker syncs back from its workspace files. */
export const SYNCED_PROFILE_FIELDS = [
  "soulMd",
  "identityMd",
  "toolsMd",
  "heartbeatMd",
  "claudeMd",
  "setupScript",
] as const;

/** sha256 over the synced profile fields, in a fixed order; a missing field counts as null. */
export function profileDigest(agent: Pick<Agent, (typeof SYNCED_PROFILE_FIELDS)[number]>): string {
  const values = SYNCED_PROFILE_FIELDS.map((field) => agent[field] ?? null);
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

function rowToReceipt(row: ProfileSyncReceiptRow): ProfileSyncReceipt {
  return {
    ...row,
    fieldDigests: row.fieldDigests ? (JSON.parse(row.fieldDigests) as Record<string, string>) : {},
  };
}

/** One receipt per task, all stamped with the digest of the profile the API holds now. */
export async function recordProfileSyncReceipts(input: {
  agent: Agent;
  taskIds: readonly string[];
  runtimeInstanceId: string | null;
  status: ProfileSyncReceipt["status"];
  error: string | null;
  fieldDigests: Record<string, string>;
}): Promise<ProfileSyncReceipt[]> {
  const createdAt = new Date().toISOString();
  const digest = profileDigest(input.agent);
  const rows: ProfileSyncReceiptRow[] = input.taskIds.map((taskId) => ({
    id: crypto.randomUUID(),
    agentId: input.agent.id,
    taskId,
    runtimeInstanceId: input.runtimeInstanceId,
    status: input.status,
    error: input.error,
    fieldDigests: JSON.stringify(input.fieldDigests),
    profileDigest: digest,
    createdAt,
  }));
  await getStorage().repos.agents.insertProfileSyncReceipts(rows);
  return rows.map(rowToReceipt);
}

export async function listProfileSyncReceipts(
  agentId: string,
  taskId: string | undefined,
  limit: number,
): Promise<ProfileSyncReceipt[]> {
  return (await getStorage().repos.agents.listProfileSyncReceipts(agentId, taskId, limit)).map(
    rowToReceipt,
  );
}
