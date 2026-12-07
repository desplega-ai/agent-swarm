import { expect, test } from "bun:test";
import { resolveWorkerBudgetBackoffMs, resolveWorkerPollIntervalMs } from "../commands/runner";

test.each([
  [{}, 2000],
  [{ AGENT_SWARM_TEST_MODE: "true" }, 50],
  [{ AGENT_SWARM_TEST_MODE: "1" }, 50],
  [{ AGENT_SWARM_TEST_MODE: "false" }, 2000],
])("test mode resolves the worker poll interval without a busy loop", (env, expected) => {
  expect(resolveWorkerPollIntervalMs(env)).toBe(expected);
});

test("test mode shortens the worker budget-refusal backoff with the poll interval", () => {
  expect(resolveWorkerBudgetBackoffMs(1, { AGENT_SWARM_TEST_MODE: "true" })).toBe(50);
  expect(resolveWorkerBudgetBackoffMs(2, { AGENT_SWARM_TEST_MODE: "true" })).toBe(100);
  expect(resolveWorkerBudgetBackoffMs(1, {})).toBe(2000);
  expect(resolveWorkerBudgetBackoffMs(2, {})).toBe(4000);
});
