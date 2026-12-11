import { asRecord, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { cancelQuietly, createAssignedTask, registerWorker } from "./core-helpers";
import { cleanupStack, putConfig } from "./platform-helpers";

/**
 * `GET /api/agents/{id}/prompt-cache-ttl`: the main-thread prompt cache TTL a worker asks for
 * when a Claude session starts. Off without `CLAUDE_PROMPT_CACHE_TTL_DYNAMIC`. With it: 1h for
 * a cold agent, 5m after tool activity or beside another live session of the same agent, and
 * no answer when an explicit `CLAUDE_CODE_PROMPT_CACHE_TTL` row exists.
 */

async function ttlOf(ctx: ScenarioContext, agentId: string, taskId?: string): Promise<string> {
  const query = taskId ? `?taskId=${taskId}` : "";
  const response = await ctx.api("GET", `/api/agents/${agentId}/prompt-cache-ttl${query}`);
  expectStatus(response, [200], "read prompt cache ttl");
  const body = asRecord(response.json);
  return `${String(body.ttl)}/${String(body.reason)}`;
}

function expectTtl(actual: string, expected: string, when: string): void {
  expect(actual === expected, `${when}: expected ${expected}, got ${actual}`);
}

export const corePromptCacheTtl: Scenario = {
  name: "core-prompt-cache-ttl",
  order: 267,
  async run(ctx) {
    const cleanup = cleanupStack(ctx);
    const workerId = await registerWorker(ctx, "cache-ttl");
    const otherWorkerId = await registerWorker(ctx, "cache-ttl-other");
    const agentRow = (key: string, value: string) =>
      putConfig(ctx, { scope: "agent", scopeId: workerId, key, value });
    const dropRow = (row: Record<string, unknown>) =>
      ctx.api("DELETE", `/api/config/${String(row.id)}`);
    const openSession = async (agentId: string, taskId: string) => {
      const response = await ctx.api("POST", "/api/active-sessions", {
        body: { agentId, taskId, triggerType: "task_assigned" },
      });
      expectStatus(response, [201], `open a session for task ${taskId}`);
      cleanup.add(`close session of ${taskId}`, async () => {
        await ctx.api("DELETE", `/api/active-sessions/by-task/${taskId}`);
      });
    };

    try {
      const missing = await ctx.api("GET", `/api/agents/${crypto.randomUUID()}/prompt-cache-ttl`);
      expectStatus(missing, [404], "prompt cache ttl of an unknown agent");

      const ownTask = await createAssignedTask(ctx, workerId, `Cache ttl own ${ctx.nonce}`);
      cleanup.add("cancel own task", () => cancelQuietly(ctx, ownTask));
      const otherTask = await createAssignedTask(ctx, workerId, `Cache ttl other ${ctx.nonce}`);
      cleanup.add("cancel other task", () => cancelQuietly(ctx, otherTask));
      const foreignTask = await createAssignedTask(
        ctx,
        otherWorkerId,
        `Cache ttl far ${ctx.nonce}`,
      );
      cleanup.add("cancel foreign task", () => cancelQuietly(ctx, foreignTask));

      // --- Off by default, also for an agent with a live session.
      await openSession(workerId, ownTask);
      expectTtl(await ttlOf(ctx, workerId, ownTask), "null/disabled", "no opt-in row");

      // --- Opt-in for this agent only.
      const optIn = await agentRow("CLAUDE_PROMPT_CACHE_TTL_DYNAMIC", "true");
      cleanup.add("delete the opt-in row", async () => {
        await dropRow(optIn);
      });
      expectTtl(await ttlOf(ctx, otherWorkerId), "null/disabled", "agent without the row");

      // Cold: the session's own row and another agent's session do not count.
      await openSession(otherWorkerId, foreignTask);
      expectTtl(await ttlOf(ctx, workerId, ownTask), "1h/cold", "cold agent");

      // Another live session of the same agent keeps the prefix warm.
      await openSession(workerId, otherTask);
      expectTtl(await ttlOf(ctx, workerId, ownTask), "5m/live-session", "second live session");
      expectStatus(
        await ctx.api("DELETE", `/api/active-sessions/by-task/${otherTask}`),
        [200],
        "close the second session",
      );
      expectTtl(await ttlOf(ctx, workerId, ownTask), "1h/cold", "second session closed");

      // Tool activity of the agent in the last 4 minutes.
      expectStatus(
        await ctx.api("PUT", `/api/agents/${workerId}/activity`),
        [204],
        "report agent activity",
      );
      expectTtl(await ttlOf(ctx, workerId, ownTask), "5m/recent-activity", "recent activity");

      // --- An explicit row beats the rule.
      const explicit = await agentRow("CLAUDE_CODE_PROMPT_CACHE_TTL", "1h");
      cleanup.add("delete the explicit row", async () => {
        await dropRow(explicit);
      });
      expectTtl(await ttlOf(ctx, workerId, ownTask), "null/explicit", "explicit TTL row");

      // --- An invalid opt-in value is refused.
      const invalid = await ctx.api("PUT", "/api/config", {
        body: {
          scope: "agent",
          scopeId: workerId,
          key: "CLAUDE_PROMPT_CACHE_TTL_DYNAMIC",
          value: "sometimes",
        },
      });
      expectStatus(invalid, [400], "a non-boolean opt-in value");
    } finally {
      await cleanup.run();
    }
  },
};
