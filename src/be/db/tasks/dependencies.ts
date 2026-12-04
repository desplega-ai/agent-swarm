import { TaskDependencyValidationError } from "../../../tasks/errors";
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
export const MAX_TASK_DEPENDS_ON = 100;

/**
 * Validates `dependsOn` prerequisites for a task being created (or updated):
 * 1. Enforces a maximum prerequisite count (`MAX_TASK_DEPENDS_ON`).
 * 2. Rejects self-dependencies.
 * 3. Locks direct prerequisites in stable ID order (`FOR UPDATE` on Postgres)
 *    through the caller's transaction so concurrent fail/cancel cannot race the insert.
 * 4. Rejects unknown / nonexistent and already-failed or cancelled prerequisites.
 * 5. Rejects dependency cycles across the transitive prerequisite graph.
 *
 * Returns the deduplicated dependency ID list when valid.
 */
export async function validateTaskDependencies(
  taskId: string,
  dependsOn: readonly string[] | undefined,
): Promise<string[]> {
  if (!dependsOn || dependsOn.length === 0) return [];

  if (dependsOn.length > MAX_TASK_DEPENDS_ON) {
    throw new TaskDependencyValidationError(
      `Task cannot declare more than ${MAX_TASK_DEPENDS_ON} dependencies (received ${dependsOn.length}).`,
    );
  }

  const unique = [...new Set(dependsOn)];
  for (const depId of unique) {
    if (depId === taskId) {
      throw new TaskDependencyValidationError(`Task cannot depend on itself ("${depId}").`);
    }
  }

  const tasks = getStorage().repos.tasks;
  const lockedRows = await tasks.lockTasksForDependencyCheck(unique);
  const lockedById = new Map(lockedRows.map((row) => [row.id, row]));
  const directDeps = new Map<string, string[]>();

  for (const depId of unique) {
    const depRow = lockedById.get(depId);
    if (!depRow) {
      throw new TaskDependencyValidationError(`Dependency task "${depId}" not found.`);
    }
    if (depRow.status === "failed" || depRow.status === "cancelled") {
      throw new TaskDependencyValidationError(`Cannot depend on ${depRow.status} task "${depId}".`);
    }
    directDeps.set(depId, parseDependsOn(depRow.dependsOn));
  }

  // Transitive cycle detection via 3-color DFS (visiting = active stack, visited = settled).
  const visiting = new Set<string>([taskId]);
  const visited = new Set<string>();

  const walk = async (nodeId: string, nodeDeps: readonly string[]): Promise<void> => {
    visiting.add(nodeId);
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
      if (visited.has(nextId)) continue;
      let nextDeps = directDeps.get(nextId);
      if (nextDeps === undefined) {
        const nextRow = await tasks.findTaskById(nextId);
        nextDeps = parseDependsOn(nextRow?.dependsOn);
      }
      if (nextDeps.length > 0) {
        await walk(nextId, nextDeps);
      } else {
        visited.add(nextId);
      }
    }
    visiting.delete(nodeId);
    visited.add(nodeId);
  };

  for (const [depId, depDeps] of directDeps) {
    if (!visited.has(depId)) {
      await walk(depId, depDeps);
    }
  }

  return unique;
}
