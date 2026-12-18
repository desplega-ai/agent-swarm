/**
 * `app.row.created|updated|deleted`, queued by the row store's write paths
 * inside their transaction and dispatched after commit. Import, migration,
 * index rebuild and purge write rows without calling these.
 */
import { dispatchOntologyEventAfterCommit } from "../workflows/ontology-dispatch";
import type { ModelDef } from "./definition";
import type { AppRow } from "./row-store";

/** Model columns whose value differs; envelope fields (`updatedAt`, `stale`, ...) never count. */
export function changedColumns(
  definition: ModelDef,
  before: AppRow | null,
  after: AppRow | null,
): string[] {
  return Object.keys(definition.columns).filter(
    (column) => JSON.stringify(before?.[column]) !== JSON.stringify(after?.[column]),
  );
}

/** Queue one event for a row write; an update that changed no model column queues nothing. */
export function queueRowEvent(
  appId: string,
  model: string,
  definition: ModelDef,
  before: AppRow | null,
  after: AppRow | null,
  actor?: string,
): void {
  const row = after ?? before;
  if (!row) return;
  const op = !before ? "created" : !after ? "deleted" : "updated";
  const changed = changedColumns(definition, before, after);
  if (op === "updated" && changed.length === 0) return;
  dispatchOntologyEventAfterCommit(
    `app.row.${op}`,
    {
      appId,
      model,
      rowId: row.id,
      op,
      before,
      after,
      changed,
      delivery_id: `${appId}:${model}:${row.id}:${after?.updatedAt ?? new Date().toISOString()}:${op}`,
    },
    actor === undefined ? {} : { actor },
  );
}
