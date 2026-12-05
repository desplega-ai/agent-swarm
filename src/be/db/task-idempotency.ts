import { ConstraintViolationError } from "@desplega/storage";
import { getCurrentRequestUserId } from "../../utils/request-auth-context";
import { getStorage } from "../storage";
import { IdempotencyKeyTakenError, sha256 } from "./workflow-idempotency";

function isUniqueViolationError(err: unknown): boolean {
  if (err instanceof ConstraintViolationError && err.kind === "unique") return true;
  if (!(err instanceof Error)) return false;
  if (err.message.includes("UNIQUE constraint failed")) return true;
  const coded = err as Error & { code?: string; sqlstate?: string; errno?: string };
  return coded.code === "23505" || coded.sqlstate === "23505" || coded.errno === "23505";
}

/**
 * Server-side `Idempotency-Key` records for `POST /api/tasks`. A record is
 * written in the transaction that inserts the task, so it exists if and only
 * if the task committed. A retry under the same key gets that task back.
 */

/** One caller's key, plus the fingerprint of the request it was sent with. */
export interface TaskIdempotencyClaim {
  /** Stable caller identity, e.g. `user:<id>`; never a credential value. */
  principal: string;
  /** The client's `Idempotency-Key` value. Stored only as a hash. */
  key: string;
  fingerprint: string;
}

export async function findAcceptedTaskCreate(
  claim: TaskIdempotencyClaim,
): Promise<{ fingerprint: string; taskId: string } | null> {
  const row = await getStorage().repos.tasks.findTaskIdempotencyKey(
    claim.principal,
    sha256(claim.key),
  );
  return row ? { fingerprint: row.requestFingerprint, taskId: row.taskId } : null;
}

/**
 * Record the created task. Call it inside the transaction that inserts the
 * task: a rollback drops both. Throws `IdempotencyKeyTakenError` when a
 * concurrent request with the same key committed first (the unique index backs
 * this across processes).
 */
export async function recordAcceptedTaskCreate(
  claim: TaskIdempotencyClaim,
  taskId: string,
): Promise<void> {
  const actor = getCurrentRequestUserId() ?? null;
  try {
    await getStorage().repos.tasks.insertTaskIdempotencyKey({
      id: crypto.randomUUID(),
      principal: claim.principal,
      keyHash: sha256(claim.key),
      requestFingerprint: claim.fingerprint,
      taskId,
      createdAt: new Date().toISOString(),
      created_by: actor,
      updated_by: actor,
    });
  } catch (err) {
    if (isUniqueViolationError(err)) {
      throw new IdempotencyKeyTakenError();
    }
    throw err;
  }
}

/** One created task recorded under a batch DAG idempotency key, in submission order. */
export interface TaskBatchIdempotencyEntry {
  taskId: string;
  key?: string;
}

export async function findAcceptedTaskBatchCreate(
  claim: TaskIdempotencyClaim,
): Promise<{ fingerprint: string; entries: TaskBatchIdempotencyEntry[] } | null> {
  const row = await getStorage().repos.tasks.findTaskBatchIdempotencyKey(
    claim.principal,
    sha256(claim.key),
  );
  if (!row) return null;
  const entries = JSON.parse(row.entriesJson) as TaskBatchIdempotencyEntry[];
  return { fingerprint: row.requestFingerprint, entries };
}

/**
 * Record the created tasks of an atomic batch plan. Call it inside the same
 * transaction that inserts all tasks: a rollback drops every task and this
 * record together. Throws `IdempotencyKeyTakenError` on concurrent winner.
 */
export async function recordAcceptedTaskBatchCreate(
  claim: TaskIdempotencyClaim,
  entries: TaskBatchIdempotencyEntry[],
): Promise<void> {
  const actor = getCurrentRequestUserId() ?? null;
  try {
    await getStorage().repos.tasks.insertTaskBatchIdempotencyKey({
      id: crypto.randomUUID(),
      principal: claim.principal,
      keyHash: sha256(claim.key),
      requestFingerprint: claim.fingerprint,
      entriesJson: JSON.stringify(entries),
      createdAt: new Date().toISOString(),
      created_by: actor,
      updated_by: actor,
    });
  } catch (err) {
    if (isUniqueViolationError(err)) {
      throw new IdempotencyKeyTakenError();
    }
    throw err;
  }
}
