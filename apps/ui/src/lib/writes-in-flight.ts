/**
 * Counts the dashboard's write requests (anything but GET, HEAD and OPTIONS)
 * that have not answered yet: the swarm API client and the agent-fs client
 * report through `trackWrite`. The update watcher reads it so a pending
 * dashboard update never full-loads the page under a running send
 * (`components/shared/app-update-prompt.tsx`).
 */

let inFlight = 0;

export function writesInFlight(): number {
  return inFlight;
}

export function isWriteMethod(method: string | undefined): boolean {
  const upper = (method ?? "GET").toUpperCase();
  return upper !== "GET" && upper !== "HEAD" && upper !== "OPTIONS";
}

/** Runs `request`, counted as in flight until it settles when `method` writes. */
export async function trackWrite<T>(method: string | undefined, request: () => Promise<T>) {
  if (!isWriteMethod(method)) return request();
  inFlight += 1;
  try {
    return await request();
  } finally {
    inFlight -= 1;
  }
}
