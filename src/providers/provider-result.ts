/**
 * Typed outcome of a provider call at the adapter boundary, plus one
 * retry/timeout helper. A dependency-free stand-in for Effect: adapters map
 * thrown errors into `ProviderError` here, and callers outside src/providers
 * keep their Promise-based interfaces.
 */

export type Result<T, E> = { ok: true; value: T } | { ok: false; error: E };

export const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });
export const err = <E>(error: E): Result<never, E> => ({ ok: false, error });

/**
 * `transient` is worth retrying, `permanent` is not (the same request fails the
 * same way), and `cancelled` means the caller or a shutdown stopped the call.
 */
export type ProviderError =
  | {
      kind: "transient";
      reason: "rate_limit" | "server" | "timeout" | "unknown";
      message: string;
      status?: number;
      cause: unknown;
    }
  | {
      kind: "permanent";
      reason: "auth" | "bad_request";
      message: string;
      status: number;
      cause: unknown;
    }
  | { kind: "cancelled"; message: string; cause: unknown };

/** Thrown by provider HTTP clients so the status survives to `toProviderError`. */
export class HttpStatusError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "HttpStatusError";
  }
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Maps a thrown error into the taxonomy. Call it at the adapter boundary only. */
export function toProviderError(error: unknown): ProviderError {
  const message = messageOf(error);
  const name = (error as { name?: unknown } | null)?.name;
  if (name === "AbortError") return { kind: "cancelled", message, cause: error };
  if (name === "TimeoutError")
    return { kind: "transient", reason: "timeout", message, cause: error };
  // Any thrown error with an HTTP status counts (HttpStatusError, the MCP client's errors).
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === "number" && status >= 400) {
    if (status === 401 || status === 403) {
      return { kind: "permanent", reason: "auth", message, status, cause: error };
    }
    if (status === 429)
      return { kind: "transient", reason: "rate_limit", message, status, cause: error };
    if (status === 408)
      return { kind: "transient", reason: "timeout", message, status, cause: error };
    if (status >= 400 && status < 500) {
      return { kind: "permanent", reason: "bad_request", message, status, cause: error };
    }
    return { kind: "transient", reason: "server", message, status, cause: error };
  }
  // Network failures and untyped errors stay retryable: the retry loops this
  // replaces retried every error.
  return { kind: "transient", reason: "unknown", message, cause: error };
}

/** Runs `fn` and returns its outcome as a `Result` instead of throwing. */
export async function toResult<T>(fn: () => Promise<T>): Promise<Result<T, ProviderError>> {
  try {
    return ok(await fn());
  } catch (error) {
    return err(toProviderError(error));
  }
}

/** Settles with `fn`, or rejects with `signal.reason` as soon as `signal` aborts (even if `fn` ignores it). */
function raceAbort<T>(fn: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    fn(signal)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * Rejects with a `TimeoutError` after `ms`, or with the abort reason when
 * `signal` aborts first. `fn` gets the combined signal so it can stop its work.
 */
export function withTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  ms: number,
  signal?: AbortSignal,
): Promise<T> {
  const timeout = AbortSignal.timeout(ms);
  return raceAbort(fn, signal ? AbortSignal.any([signal, timeout]) : timeout);
}

export interface RetryOptions {
  maxAttempts: number;
  /** First backoff; doubles per attempt, then gets equal jitter (half fixed, half random). */
  baseDelayMs: number;
  maxDelayMs?: number;
  /** Per-attempt timeout; a timed-out attempt is transient and retried. */
  timeoutMs?: number;
  /** Aborting before or during an attempt, or during a backoff, returns `cancelled` at once. */
  signal?: AbortSignal;
  onRetry?: (error: ProviderError, attempt: number, delayMs: number) => void;
}

/** Abort-aware sleep: resolves false when `signal` aborts first. */
function sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const cancelled = (signal: AbortSignal): ProviderError => ({
  kind: "cancelled",
  message: messageOf(signal.reason ?? "aborted"),
  cause: signal.reason,
});

/** Retries `fn` on transient errors with exponential backoff and jitter. */
export async function withRetry<T>(
  fn: (signal?: AbortSignal) => Promise<T>,
  options: RetryOptions,
): Promise<Result<T, ProviderError>> {
  const { signal, timeoutMs } = options;
  for (let attempt = 1; ; attempt++) {
    if (signal?.aborted) return err(cancelled(signal));
    const result = await toResult(() =>
      timeoutMs !== undefined
        ? withTimeout(fn, timeoutMs, signal)
        : signal
          ? raceAbort(fn, signal)
          : fn(),
    );
    if (result.ok) return result;
    if (signal?.aborted) return err(cancelled(signal));
    if (result.error.kind !== "transient" || attempt >= options.maxAttempts) return result;
    const cap = Math.min(options.baseDelayMs * 2 ** (attempt - 1), options.maxDelayMs ?? Infinity);
    const delayMs = Math.round(cap / 2 + (Math.random() * cap) / 2);
    options.onRetry?.(result.error, attempt, delayMs);
    if (!(await sleep(delayMs, signal))) return err(cancelled(signal as AbortSignal));
  }
}
