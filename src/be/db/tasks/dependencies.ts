import { TaskDependencyValidationError } from "../../../tasks/errors";
import { findContinuationTask } from "../../ask-pause";
import { getStorage } from "../../storage";

function parseDependsOn(raw: string | null | undefined): string[] {
  if (!raw || raw === "[]") return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
  } catch {
    return [];
  }
}

/** Maximum number of direct prerequisites a single task may declare. */
const MAX_TASK_DEPENDS_ON = 100;

/** Maximum transitive depth walked during create-time dependency validation. */
export const MAX_DEPENDENCY_GRAPH_DEPTH = 50;

/** Maximum total transitive prerequisite nodes walked during validation. */
export const MAX_DEPENDENCY_GRAPH_NODES = 500;

export const UNUSABLE_DEPENDENCY_STATUSES: ReadonlySet<string> = new Set([
  "failed",
  "cancelled",
  "superseded",
]);

/**
 * Validates `dependsOn` prerequisites for a task being created (or updated):
 * 1. Enforces a maximum unique prerequisite count (`MAX_TASK_DEPENDS_ON`).
 * 2. Rejects self-dependencies.
 * 3. Locks direct prerequisites in stable ID order (`FOR UPDATE` on Postgres)
 *    through the caller's transaction so concurrent status changes cannot race the insert.
 * 4. Rejects missing, failed, cancelled or superseded prerequisites.
 * 5. Loads the transitive prerequisite subgraph via batched level-by-level queries
 *    bounded by `MAX_DEPENDENCY_GRAPH_DEPTH` and `MAX_DEPENDENCY_GRAPH_NODES`,
 *    then rejects dependency cycles via in-memory 3-color DFS.
 *
 * Returns the deduplicated dependency ID list when valid.
 */
export async function validateTaskDependencies(
  taskId: string,
  dependsOn: readonly string[] | undefined,
): Promise<string[]> {
  if (!dependsOn || dependsOn.length === 0) return [];

  const unique = [...new Set(dependsOn)];
  if (unique.length > MAX_TASK_DEPENDS_ON) {
    throw new TaskDependencyValidationError(
      `Task cannot declare more than ${MAX_TASK_DEPENDS_ON} dependencies (received ${unique.length}).`,
    );
  }

  for (const depId of unique) {
    if (depId === taskId) {
      throw new TaskDependencyValidationError(`Task cannot depend on itself ("${depId}").`);
    }
  }

  const tasks = getStorage().repos.tasks;
  const lockedRows = await tasks.lockTasksForDependencyCheck(unique);
  const lockedById = new Map(lockedRows.map((row) => [row.id, row]));
  const adjacency = new Map<string, string[]>();

  for (const depId of unique) {
    const depRow = lockedById.get(depId);
    if (!depRow) {
      throw new TaskDependencyValidationError(`Dependency task "${depId}" not found.`);
    }
    // A task paused on a question is superseded but not replaced yet: the
    // dependent waits, and moves to the continuation with the others.
    if (
      UNUSABLE_DEPENDENCY_STATUSES.has(depRow.status) &&
      (depRow.statusKind !== "awaiting_human" || !!(await findContinuationTask(depId)))
    ) {
      throw new TaskDependencyValidationError(`Cannot depend on ${depRow.status} task "${depId}".`);
    }
    adjacency.set(depId, parseDependsOn(depRow.dependsOn));
  }

  // Batched level-by-level BFS to load the bounded transitive subgraph without
  // issuing per-node findTaskById queries inside the create transaction.
  const seen = new Set<string>(unique);
  let frontier: string[] = [];
  for (const deps of adjacency.values()) {
    for (const nextId of deps) {
      if (nextId === taskId) {
        throw new TaskDependencyValidationError(
          `Dependency cycle detected involving task "${taskId}".`,
        );
      }
      if (!seen.has(nextId)) {
        seen.add(nextId);
        if (seen.size > MAX_DEPENDENCY_GRAPH_NODES) {
          throw new TaskDependencyValidationError(
            `Dependency graph exceeds maximum of ${MAX_DEPENDENCY_GRAPH_NODES} transitive prerequisites.`,
          );
        }
        frontier.push(nextId);
      }
    }
  }

  let depth = 1;
  while (frontier.length > 0) {
    depth += 1;
    if (depth > MAX_DEPENDENCY_GRAPH_DEPTH) {
      throw new TaskDependencyValidationError(
        `Dependency graph exceeds maximum depth of ${MAX_DEPENDENCY_GRAPH_DEPTH}.`,
      );
    }

    const fetched = await tasks.findTaskDependenciesByIds(frontier);
    const nextFrontier: string[] = [];
    for (const nodeId of frontier) {
      const deps = parseDependsOn(fetched.get(nodeId));
      adjacency.set(nodeId, deps);
      for (const nextId of deps) {
        if (nextId === taskId) {
          throw new TaskDependencyValidationError(
            `Dependency cycle detected involving task "${taskId}".`,
          );
        }
        if (!seen.has(nextId)) {
          seen.add(nextId);
          if (seen.size > MAX_DEPENDENCY_GRAPH_NODES) {
            throw new TaskDependencyValidationError(
              `Dependency graph exceeds maximum of ${MAX_DEPENDENCY_GRAPH_NODES} transitive prerequisites.`,
            );
          }
          nextFrontier.push(nextId);
        }
      }
    }
    frontier = nextFrontier;
  }

  // In-memory 3-color DFS (visiting = active stack, visited = settled) over the
  // bounded adjacency map so cycles are rejected with zero extra DB queries.
  const visiting = new Set<string>([taskId]);
  const visited = new Set<string>();

  const walk = (nodeId: string): void => {
    visiting.add(nodeId);
    const nodeDeps = adjacency.get(nodeId) ?? [];
    for (const nextId of nodeDeps) {
      if (nextId === taskId) {
        throw new TaskDependencyValidationError(
          `Dependency cycle detected involving task "${taskId}".`,
        );
      }
      if (visiting.has(nextId)) {
        throw new TaskDependencyValidationError(
          `Dependency cycle detected involving task "${nextId}".`,
        );
      }
      if (!visited.has(nextId)) {
        walk(nextId);
      }
    }
    visiting.delete(nodeId);
    visited.add(nodeId);
  };

  for (const depId of unique) {
    if (!visited.has(depId)) {
      walk(depId);
    }
  }

  return unique;
}
