import { describe, expect, test } from "bun:test";
import { matchText, rankResults } from "./match";
import { taskResult } from "./task-result";

describe("matchText", () => {
  test("every word must match; each word is highlighted", () => {
    expect(matchText("Provider keys", "key prov")?.ranges).toEqual([
      [0, 4],
      [9, 12],
    ]);
    expect(matchText("Provider keys", "key secret")).toBeNull();
  });
});

describe("task search hits", () => {
  const task = taskResult({
    id: "task-1",
    title: "Deploy",
    task: "Investigate database",
    status: "in_progress",
  });

  test("keep a server hit past the prompt preview, ranked below client matches", () => {
    const other = taskResult({ id: "task-2", task: "Plan the migration", status: "pending" });
    // The API matched "migration" deep in task-1's prompt; its slim row has only the preview.
    const rows = rankResults([task, other], "migration", true);
    expect(rows.map((row) => row.result.id)).toEqual(["task-2", "task-1"]);
    expect(rows[1]?.match).toEqual({ score: 0, ranges: [] });
  });
});
