import { describe, expect, test } from "bun:test";
import type { AgentTask, TaskLineageResponse } from "@/api/types";
import { taskPathFrom } from "./task-trail";

function row(id: string, parentTaskId?: string): AgentTask {
  return { id, parentTaskId, task: `Task ${id}`, status: "completed" } as AgentTask;
}

function lineage(tasks: AgentTask[]): TaskLineageResponse {
  return { rootTaskId: tasks[0]?.id ?? "", tasks, truncated: false };
}

const ids = (tasks: AgentTask[]) => tasks.map((task) => task.id);

describe("taskPathFrom", () => {
  test("lists the ancestors root first, ignoring siblings and children", () => {
    const tasks = [row("r"), row("a", "r"), row("sib", "r"), row("b", "a"), row("t", "b")];
    const path = taskPathFrom(lineage([...tasks, row("child", "t")]), "t");
    expect(path && ids(path.ancestors)).toEqual(["r", "a", "b"]);
    expect(path?.task.id).toBe("t");
    expect(path?.sessionRoot?.id).toBe("r");
  });

  test("a parentTaskId cycle stops instead of looping", () => {
    const path = taskPathFrom(lineage([row("a", "t"), row("t", "a")]), "t");
    expect(path && ids(path.ancestors)).toEqual(["a"]);
    expect(path?.sessionRoot).toBeNull();
  });
});
