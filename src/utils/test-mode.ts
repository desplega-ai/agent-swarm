import { isEnvFlagEnabled } from "./env-flag.ts";

export const TEST_MODE_ENV_KEY = "AGENT_SWARM_TEST_MODE";
const TEST_MODE_POLL_INTERVAL_MS = 50;

/**
 * Resolve a polling cadence for a disposable e2e stack.
 *
 * The worker passes its normal 2000 ms interval, and the API workflow pollers
 * pass 5000 ms. AGENT_SWARM_TEST_MODE=true/1 selects 50 ms instead. The interval
 * never becomes zero, so an idle stack cannot turn into a busy loop.
 *
 * Workflow durations, retry backoffs and timeouts still mean exactly what
 * their callers requested. The worker budget-refusal backoff follows the
 * selected worker poll interval, including the accelerated test cadence.
 */
export function resolveTestModePollIntervalMs(
  productionIntervalMs: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const testMode = isEnvFlagEnabled(TEST_MODE_ENV_KEY, false, env);
  return testMode ? TEST_MODE_POLL_INTERVAL_MS : productionIntervalMs;
}
