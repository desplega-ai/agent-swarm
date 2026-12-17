import { getStorage } from "../be/storage";
import { decide, type RbacPrincipal } from "../rbac";
import {
  type AppRowLinks,
  appRowLinkIssues,
  BACKLINKS_DEFAULT_LIMIT,
  type ModelDef,
  SWARM_TASK_REF,
} from "./definition";
import { type AppRow, AppRowValidationError, getAppRowsByIds, referencingRows } from "./row-store";

const MAX_EXPANDED_TASKS = 1000;
const MAX_ATTACHED_ROWS = 2000;
const MAX_BACKLINK_PAGES = 250;

function overLimit(path: string, message: string): never {
  throw new AppRowValidationError([{ path, message: `${message}, request fewer rows` }]);
}

/** Whether the caller may see a task's summary in a `swarm:task` expansion. */
export type TaskReadCheck = (task: { id: string; requestedByUserId: string | null }) => boolean;

export function taskReadCheck(principal: RbacPrincipal, source: "http" | "mcp"): TaskReadCheck {
  return (task) =>
    decide({
      principal,
      verb: "task.read.own",
      resource: {
        kind: "task",
        taskId: task.id,
        requestedByUserId: task.requestedByUserId ?? undefined,
      },
      source,
    }).allow;
}

async function taskSummaries(
  ids: Set<string>,
  canRead: TaskReadCheck,
): Promise<Map<string, Record<string, unknown>>> {
  const summaries = new Map<string, Record<string, unknown>>();
  if (ids.size > MAX_EXPANDED_TASKS)
    overLimit("expand", `at most ${MAX_EXPANDED_TASKS} distinct tasks`);
  if (!ids.size) return summaries;
  for (const task of await getStorage().repos.tasks.listTaskLinkRows([...ids])) {
    const { id } = task;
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
  const backlinks = new Map((links.backlinks ?? []).map((b) => [`${b.model}.${b.via}`, b]));
  if (backlinks.size * rows.length > MAX_BACKLINK_PAGES) {
    overLimit("backlinks", `at most ${MAX_BACKLINK_PAGES} backlink scans`);
  }
  const expand = new Set(links.expand);
  const taskIds = new Set<string>();
  let remaining = MAX_ATTACHED_ROWS;
  for (const column of expand) {
    const to = models[modelName]!.columns[column]!.to!;
    for (const row of rows) {
      const value = row[column];
      if (typeof value !== "string") continue;
      if (--remaining < 0) overLimit("expand", `at most ${MAX_ATTACHED_ROWS} linked rows`);
      if (to === SWARM_TASK_REF) taskIds.add(value);
    }
  }
  const tasks = await taskSummaries(taskIds, canReadTask);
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

  for (const column of expand) {
    const to = models[modelName]!.columns[column]!.to!;
    const targets =
      to === SWARM_TASK_REF
        ? tasks
        : await getAppRowsByIds(
            appId,
            to,
            rows.flatMap((row) => (typeof row[column] === "string" ? [row[column]] : [])),
          );
    for (const row of linked) {
      const value = row[column];
      row.$expand![column] = typeof value === "string" ? (targets.get(value) ?? null) : null;
    }
  }

  // Count every index page, including pages of stale or colliding keys.
  const scan = { pagesLeft: MAX_BACKLINK_PAGES, pageSize: 0 };
  for (const [key, backlink] of backlinks) {
    const limit = backlink.limit ?? BACKLINKS_DEFAULT_LIMIT;
    scan.pageSize = limit + 1;
    for (const row of linked) {
      const found: AppRow[] = [];
      // One row past the limit tells `hasMore`.
      for await (const child of referencingRows(
        appId,
        backlink.model,
        backlink.via,
        row.id,
        scan,
      )) {
        found.push(child);
        if (found.length > limit) break;
      }
      remaining -= Math.min(found.length, limit);
      if (remaining < 0) overLimit("backlinks", `at most ${MAX_ATTACHED_ROWS} linked rows`);
      row.$backlinks![key] = {
        rows: found.slice(0, limit),
        hasMore: found.length > limit,
      };
    }
  }
  return linked;
}
