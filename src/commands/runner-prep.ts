/**
 * Guards for preparing claimed tasks in parallel (`RUNNER_PREP_CONCURRENCY`).
 * Prep is the work between a claim and the provider spawn: memories, parent
 * context, repo refresh, skills, prompt.
 */

/** How many claimed tasks the runner prepares at once. 1, the default, keeps prep sequential. */
export function resolvePrepConcurrency(env: Record<string, string | undefined>): number {
  const value = Number(env.RUNNER_PREP_CONCURRENCY?.trim());
  return Number.isSafeInteger(value) && value > 1 ? value : 1;
}

/**
 * Runs each call after every earlier call with the same key has settled.
 * Calls with different keys, or no key, run at once. A rejected call does not
 * stop the ones queued behind it.
 */
export function createKeyedQueue() {
  const tails = new Map<string, Promise<void>>();
  return <T>(key: string | undefined, fn: () => Promise<T>): Promise<T> => {
    if (!key) return fn();
    const result = (tails.get(key) ?? Promise.resolve()).then(fn);
    const tail = result.then(
      () => {},
      () => {},
    );
    tails.set(key, tail);
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return result;
  };
}
