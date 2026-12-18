/**
 * Every task repository method that writes `agent_tasks.status` must report
 * the transition (`onTaskTransition`), or `swarm:task.updated` misses it. A
 * source scan, so a new status write fails here until it reports.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../..");
const REPOS = [
  "packages/storage/src/repositories/tasks.ts",
  "packages/storage-sqlite/src/repositories/tasks.ts",
  "packages/storage-postgres/src/repositories/tasks.ts",
];

/** Class methods at two-space indentation, each with its body up to the next one. */
function methods(source: string): Array<{ name: string; body: string }> {
  const starts = [
    ...source.matchAll(
      /^ {2}(?:(?:protected|private|public|override|async|static)\s+)*(\w+)\s*[(<]/gm,
    ),
  ];
  return starts.map((match, i) => ({
    name: match[1]!,
    body: source.slice(match.index, starts[i + 1]?.index ?? source.length),
  }));
}

/** True when an UPDATE of agent_tasks assigns `status` in its SET clause. */
function setsTaskStatus(body: string): boolean {
  for (const update of body.matchAll(
    /UPDATE\s+agent_tasks\b[\s\S]*?\bSET\b([\s\S]*?)(?:\bWHERE\b|$)/g,
  )) {
    if (/(?:^|[\s,(])"?status"?\s*=/.test(update[1]!)) return true;
  }
  return false;
}

describe("task status writes", () => {
  test("the scan finds the known status writers", () => {
    const base = methods(readFileSync(join(ROOT, REPOS[0]!), "utf8"));
    const writers = base.filter((m) => setsTaskStatus(m.body)).map((m) => m.name);
    for (const known of ["startTask", "finishTask", "claimUnassignedTask", "reopenFailedTask"]) {
      expect(writers).toContain(known);
    }
  });

  for (const file of REPOS) {
    test(`${file}: every status write reports its transition`, () => {
      const missing = methods(readFileSync(join(ROOT, file), "utf8"))
        .filter((m) => setsTaskStatus(m.body) && !m.body.includes("this.onTaskTransition("))
        .map((m) => m.name);
      expect(missing).toEqual([]);
    });
  }
});
