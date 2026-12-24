import { expect, test } from "bun:test";
import { scanRuntimeOperations } from "./runtime-scan";

test("the scan needs no data from outside the package", () => {
  const hooks = `export default (api) => {
    api.on("post.task.completed", async (event, ctx) => {
      await ctx.swarm.slack_post({ channelId: "C1", message: event.task.output });
      await ctx.swarm.kv_get({ key: "mode", namespace: "ext:gate" });
      await ctx.swarm.task_cancel({ taskId: event.task.id });
      await ctx.sheets.list({});
    });
  };`;
  const scan = scanRuntimeOperations({ "hooks.txt": hooks, "README.md": hooks }, "hooks.txt");
  expect(scan.used).toEqual(["kv-namespace:ext:gate", "slack-post", "task-content-read"]);
  expect(scan.unsupported).toEqual(["cancel-task"]);
  expect(scan.unmapped).toEqual([
    "ctx.sheets.list (hooks.txt:6, no grant is known for this use of ctx)",
  ]);
});
