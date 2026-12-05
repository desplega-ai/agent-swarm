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

/** Prefix of the `preparingTasks` key of a trigger with no task (a pool or mention trigger). */
export const UNTRACKED_PREP_KEY = "untracked:";

export type KeyedQueue = ReturnType<typeof createKeyedQueue>;
/** Runs `fn` while no other provider startup runs. */
export type SerializeStart = <T>(fn: () => Promise<T>) => Promise<T>;

/**
 * Takes one claimed task from claim to spawn. `claim` runs before any wait, so
 * the claim-time values it returns (adapter, provider, iteration) and the
 * session row orphan recovery reads exist from the claim on. `claim` returns
 * null when the runner could not confirm it owns the task: nothing prepares or
 * starts it, at any concurrency. At concurrency 1
 * `run` finishes inline; above 1 it runs in the background, after the earlier
 * follow-ups of the same parent. `run` gets `start`, which lets one provider
 * startup run at a time: harnesses write shared files when a session starts
 * (fx `settings.json`, the Codex pool's `auth.json`).
 */
/** Maximum task high-water epochs kept in memory to fence late-finishing preps after a retry completes. */
export const MAX_TRACKED_TASK_EPOCHS = 2_000;

/**
 * Record the highest claim epoch observed for `taskId` on this runner.
 * Kept past `activeTasks` / `preparingTaskEpochs` cleanup so a paused older prep
 * stays invalid even after a newer reopened retry has already completed.
 */
export function recordTaskClaimEpoch(
  state: { latestTaskEpochs?: Map<string, number> },
  taskId: string | undefined,
  claimEpoch: number | undefined,
): void {
  if (!taskId || claimEpoch === undefined) return;
  state.latestTaskEpochs ??= new Map();
  const prev = state.latestTaskEpochs.get(taskId);
  if (prev !== undefined && claimEpoch <= prev) return;
  state.latestTaskEpochs.delete(taskId);
  state.latestTaskEpochs.set(taskId, claimEpoch);
  if (state.latestTaskEpochs.size > MAX_TRACKED_TASK_EPOCHS) {
    const oldest = state.latestTaskEpochs.keys().next().value;
    if (oldest !== undefined) state.latestTaskEpochs.delete(oldest);
  }
}

export async function dispatchPrep<C>(opts: {
  state: {
    prepConcurrency?: number;
    preparingTasks?: Map<string, Promise<void>>;
    preparingTaskEpochs?: Map<string, number>;
    latestTaskEpochs?: Map<string, number>;
  };
  locks: KeyedQueue;
  taskId?: string;
  parentTaskId?: string;
  claimEpoch?: number;
  claim: () => Promise<C | null>;
  run: (claimed: C, start: SerializeStart) => Promise<void>;
  /** A throw from `run` in background prep. Inline, the throw propagates. */
  fail: (claimed: C, err: unknown) => Promise<void>;
  /** Background prep ended, with `key` already out of `preparingTasks`. */
  settled: (key: string) => void;
}): Promise<void> {
  const { state, locks } = opts;
  const claimed = await opts.claim();
  if (claimed === null) return;
  recordTaskClaimEpoch(state, opts.taskId, opts.claimEpoch);
  const start: SerializeStart = (fn) => locks("provider-start", fn);
  if ((state.prepConcurrency ?? 1) <= 1) return opts.run(claimed, start);
  const key = opts.taskId ?? `${UNTRACKED_PREP_KEY}${crypto.randomUUID()}`;
  const prep = locks(opts.parentTaskId && `parent:${opts.parentTaskId}`, () =>
    opts.run(claimed, start),
  )
    .catch((err) => opts.fail(claimed, err))
    .finally(() => {
      if (state.preparingTasks?.get(key) === prep) {
        state.preparingTasks.delete(key);
        state.preparingTaskEpochs?.delete(key);
      }
      opts.settled(key);
    });
  const existingPrepEpoch = opts.taskId ? state.preparingTaskEpochs?.get(opts.taskId) : undefined;
  const isNewerOrEqualPrep =
    existingPrepEpoch === undefined ||
    (opts.claimEpoch !== undefined && opts.claimEpoch >= existingPrepEpoch);
  if (isNewerOrEqualPrep) {
    if (opts.taskId && opts.claimEpoch !== undefined) {
      state.preparingTaskEpochs?.set(opts.taskId, opts.claimEpoch);
    }
    state.preparingTasks?.set(key, prep);
  }
}
