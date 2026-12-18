import { RatelimitedLinearError } from "@linear/sdk";

/**
 * Linear answers a rate-limited request with HTTP 429, a `RATELIMITED` GraphQL error and a
 * `Retry-After` header in seconds (https://linear.app/developers/rate-limiting). We wait that
 * long and retry a couple of times; a wait longer than `MAX_WAIT_MS` is not worth blocking
 * an event handler for, so the caller gets the 429 back and logs it as before.
 */
const MAX_RETRIES = 2;
const MAX_WAIT_MS = 60_000;

let sleep = (ms: number) => Bun.sleep(ms);

/** Exported for testing: replace the wait so a test does not sleep for real. */
export function _setLinearRetrySleep(fn: (ms: number) => Promise<void>): void {
  sleep = fn;
}

/** `Retry-After` as delay seconds or an HTTP date, in ms; null when absent or unreadable. */
export function retryAfterMs(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined || value === "") return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(String(value));
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
}

async function waitBeforeRetry(attempt: number, retryAfter: number | null): Promise<boolean> {
  const wait = retryAfter ?? 1000 * 2 ** attempt;
  if (attempt >= MAX_RETRIES || wait > MAX_WAIT_MS) return false;
  console.warn(`[Linear] Rate limited, retrying in ${wait}ms (attempt ${attempt + 1})`);
  await sleep(wait);
  return true;
}

/**
 * `fetch` against Linear's GraphQL API that honours 429 + `Retry-After`. With `isStale`, the
 * request is dropped (null) when it turns true before an attempt: a progress activity whose
 * retry wait outlived its session must not land after the session's final response.
 */
export async function fetchLinear(url: string, init: RequestInit): Promise<Response>;
export async function fetchLinear(
  url: string,
  init: RequestInit,
  isStale: (() => boolean) | undefined,
): Promise<Response | null>;
export async function fetchLinear(
  url: string,
  init: RequestInit,
  isStale?: () => boolean,
): Promise<Response | null> {
  for (let attempt = 0; ; attempt++) {
    if (isStale?.()) return null;
    const res = await fetch(url, init);
    if (res.status !== 429) return res;
    if (!(await waitBeforeRetry(attempt, retryAfterMs(res.headers.get("retry-after"))))) {
      return res;
    }
  }
}

/** The same retry for `@linear/sdk` calls, which throw `RatelimitedLinearError` on a 429. */
export async function withLinearRetry<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      if (!(error instanceof RatelimitedLinearError)) throw error;
      if (!(await waitBeforeRetry(attempt, retryAfterMs(error.retryAfter)))) throw error;
    }
  }
}

/**
 * Progress activities a session may post per minute. Linear turns each activity into an
 * issue comment and caps comments per issue per minute (200, per the integration brief; the
 * public docs do not state it), so progress stays well under that and leaves room for the
 * response, error and elicitation activities, which are never throttled.
 */
export const PROGRESS_ACTIVITIES_PER_MINUTE = 120;
const WINDOW_MS = 60_000;
const sessionActivityTimes = new Map<string, number[]>();

/** Take a progress-activity slot for this session; false when the minute's budget is spent. */
export function takeProgressActivitySlot(sessionId: string, now = Date.now()): boolean {
  const recent = (sessionActivityTimes.get(sessionId) ?? []).filter((t) => now - t < WINDOW_MS);
  if (recent.length >= PROGRESS_ACTIVITIES_PER_MINUTE) {
    sessionActivityTimes.set(sessionId, recent);
    return false;
  }
  recent.push(now);
  sessionActivityTimes.set(sessionId, recent);
  return true;
}

/** Forget a session's budget once it ends. */
export function releaseProgressActivitySlots(sessionId: string): void {
  sessionActivityTimes.delete(sessionId);
}
