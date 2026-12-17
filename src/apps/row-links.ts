import { getTaskById } from "../be/db";
import { decide, type RbacPrincipal } from "../rbac";
import type { AgentTask } from "../types";
import {
  type AppRowLinks,
  appRowLinkIssues,
  BACKLINKS_DEFAULT_LIMIT,
  type ModelDef,
  SWARM_TASK_REF,
} from "./definition";
import { type AppRow, AppRowValidationError, getAppRowsByIds, referencingRows } from "./row-store";

/** Whether the caller may see a task's summary in a `swarm:task` expansion. */
export type TaskReadCheck = (task: AgentTask) => boolean;

export function taskReadCheck(principal: RbacPrincipal, source: "http" | "mcp"): TaskReadCheck {
  return (task) =>
    decide({
      principal,
      verb: "task.read.own",
      resource: { kind: "task", taskId: task.id, requestedByUserId: task.requestedByUserId },
      source,
    }).allow;
}

async function taskSummaries(
  ids: readonly string[],
  canRead: TaskReadCheck,
): Promise<Map<string, Record<string, unknown>>> {
  const summaries = new Map<string, Record<string, unknown>>();
  for (const id of new Set(ids)) {
    const task = await getTaskById(id);
    if (!task) continue;
    summaries.set(
      id,
      canRead(task)
        ? {
            id,
            title: task.title ?? task.task.slice(0, 200),
            status: task.status,
            agentId: task.agentId,
            updatedAt: task.lastUpdatedAt,
          }
        : { id },
    );
  }
  return summaries;
}

/**
 * Copies of `rows` with `$expand.<column>` (the target row, a task summary, or
 * null) and `$backlinks["<model>.<via>"]` (`{rows, hasMore}`, at most `limit`
 * verified rows per parent). Throws `AppRowValidationError` on a bad option.
 */
export async function attachRowLinks(
  appId: string,
  models: Record<string, ModelDef>,
  modelName: string,
  rows: readonly AppRow[],
  links: AppRowLinks,
  canReadTask: TaskReadCheck,
): Promise<AppRow[]> {
  if (!links.expand?.length && !links.backlinks?.length) return [...rows];
  const issues = appRowLinkIssues(models, modelName, links);
  if (issues.length > 0) throw new AppRowValidationError(issues);
  type LinkedRow = AppRow & {
    $expand?: Record<string, unknown>;
    $backlinks?: Record<string, unknown>;
  };
  const linked = rows.map(
    (row): LinkedRow => ({
      ...row,
      ...(links.expand?.length ? { $expand: {} as Record<string, unknown> } : {}),
      ...(links.backlinks?.length ? { $backlinks: {} as Record<string, unknown> } : {}),
    }),
  );

  for (const column of links.expand ?? []) {
    const to = models[modelName]!.columns[column]!.to!;
    const values = linked.flatMap((row) =>
      typeof row[column] === "string" ? [row[column] as string] : [],
    );
    const targets: Map<string, unknown> =
      to === SWARM_TASK_REF
        ? await taskSummaries(values, canReadTask)
        : await getAppRowsByIds(appId, to, values);
    for (const row of linked) {
      const value = row[column];
      row.$expand![column] = typeof value === "string" ? (targets.get(value) ?? null) : null;
    }
  }

  for (const backlink of links.backlinks ?? []) {
    const limit = backlink.limit ?? BACKLINKS_DEFAULT_LIMIT;
    for (const row of linked) {
      const found: AppRow[] = [];
      // One row past the limit tells `hasMore`.
      for await (const child of referencingRows(appId, backlink.model, backlink.via, row.id)) {
        found.push(child);
        if (found.length > limit) break;
      }
      row.$backlinks![`${backlink.model}.${backlink.via}`] = {
        rows: found.slice(0, limit),
        hasMore: found.length > limit,
      };
    }
  }
  return linked;
}
