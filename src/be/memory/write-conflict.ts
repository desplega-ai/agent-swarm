// Kept apart from write-gate.ts so the storage store can import it without the extension dispatcher.

/**
 * The row and version a `pre.memory.write` handler judged. The write's
 * transaction refuses when the row it resolves is no longer this one, so a
 * write committed while the handler ran cannot slip an unjudged result in.
 */
export interface JudgedMemoryRow {
  id: string;
  version: number;
}

/** Thrown inside an edit or delete transaction when the judged row changed. */
export class MemoryWriteConflictError extends Error {
  constructor() {
    super(
      "the memory changed while a pre.memory.write extension judged this write; read it again and retry",
    );
    this.name = "MemoryWriteConflictError";
  }
}

export function assertJudgedRow(
  judged: JudgedMemoryRow | undefined,
  row: { id: string; version?: number | null },
): void {
  if (judged && (row.id !== judged.id || (row.version ?? 1) !== judged.version)) {
    throw new MemoryWriteConflictError();
  }
}
