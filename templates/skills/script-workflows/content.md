Use this skill when a user asks to launch, monitor, inspect, or debug a durable script workflow run. This is for the Script Workflows v1 runtime: one-off TypeScript workflow source with journaled `swarm-script`, `raw-llm`, and `agent-task` steps.

## Tool Flow

Load the script workflow tools with ToolSearch when they are not already visible:

```text
launch-script-run
get-script-run
list-script-runs
```

Use `launch-script-run` to start a one-off run. It calls the same `/api/script-runs` API as the dashboard, preserves the invoking agent identity, and starts the run in the background.

Use `get-script-run` to read terminal status and journal entries. Poll it when needed, but keep polling bounded and report progress for long runs.

Use `list-script-runs` to find recent runs or filter by `status` / `agentId`.

Do not hand-roll raw HTTP for this flow unless the tool itself is broken and you are explicitly debugging the API. The tool handles auth and `X-Agent-ID` like the existing inline `script-run` tool family.

## Source Shape

Author TypeScript workflow source as a default export. The runtime provides `args` and `ctx`.

```ts
export default async function main(args, ctx) {
  const lookup = await ctx.step.swarmScript("lookup-data", {
    scriptName: "fetch-readable",
    args: { url: args.url },
  });

  const summary = await ctx.step.rawLlm("summarize", {
    prompt: `Summarize this for an operator:\n${JSON.stringify(lookup)}`,
  });

  const task = await ctx.step.agentTask("operator-review", {
    task: `Review this summary and flag risks:\n${JSON.stringify(summary)}`,
    tags: ["script-run"],
    priority: 50,
  });

  return { lookup, summary, task };
}
```

`ctx.step.agentTask` blocks until the dispatched task reaches a terminal status (default `waitForCompletion: true`, default `timeoutMs` 2h) and journals its real output — a sequential `plan → implement → review` chain will not fan out. Pass `failOnTaskFailure: false` to receive `{taskId, status: "failed", error}` instead of a throw when the task fails/is cancelled. Pass `secretEnv: { GIT_TOKEN: "<config key>" }` to put a swarm config value in that task's env only: the journal keeps the reference, never the value, and the step is refused unless the run's requester and agent both hold `config.read.secrets`.

A run launched from a `follow-up` task in a Slack thread passes the same re-delegation guard as `send-task`, decided once for the whole run at its first new step: a step that repeats completed thread work, or a run past the thread's dispatch cap (a run counts once), throws with the rule's message, and every later new step of that run throws too. Pass `allowRedelegation: true` on a step only for a deliberate re-run. Do not wrap a single dispatch in a durable run; use `send-task`.

`waitForCompletion: false` does not return right after dispatch. The first call still waits up to ~30s while the server polls the task, then returns one of three shapes:

- The task finished in that window: its output string or `null`, as on success.
- The task failed or was cancelled in that window: a throw, or `{taskId, status: "failed", error}` with `failOnTaskFailure: false`.
- The task is still running: `{taskId, status}`.

On success, `ctx.step.agentTask` resolves to the worker's output string (JSON text under `outputSchema`, so parse it yourself; `null` when the task stored none), not a task record. On a string, `step.taskId` and `step.status` are undefined, so a guard such as `step.status !== "completed"` or `step?.taskId ?? "unknown"` silently misfires. On `null`, `step.taskId` throws a TypeError. Only `failOnTaskFailure: false` with a failed or cancelled task returns `{taskId, status: "failed", error}`, and only `waitForCompletion: false` on a task still running returns `{taskId, status}`. To get a step's task id, query by its context key (the label is the step label you passed):

```sql
SELECT id, status, output FROM agent_tasks
WHERE "contextKey" = 'script-run:<runId>:<label>' AND "taskType" = 'script-run-step'
<!-- dialect:sqlite -->
ORDER BY "createdAt" DESC, rowid DESC LIMIT 1
<!-- /dialect -->
<!-- dialect:postgres -->
ORDER BY "createdAt" DESC, "_rowid" DESC LIMIT 1
<!-- /dialect -->
```

Inside the run, `<runId>` is `ctx.run.id`.

## Label Rules

Step labels are durability keys. They must be stable and unique for each logical step. Do not reuse the same literal label inside a loop; launch will fail with `label_lint_violation`.

For looped work, include an item identifier in the label:

```ts
for (const item of args.items) {
  await ctx.step.agentTask(`review-${item.id}`, { task: item.prompt });
}
```

## Statuses

Terminal statuses to surface clearly:

- `completed` — run finished and `output` may be present.
- `failed` — run ended with `error`.
- `cancelled` — run was cancelled before completion.
- `aborted_limit` — runtime guardrail stopped the run, usually step count, agent-task count, or wall-clock cap.
- `label_lint_violation` — launch-time rejection, not a persisted run status.

When a run is not terminal, report the current status, journal count, and latest heartbeat if present.
