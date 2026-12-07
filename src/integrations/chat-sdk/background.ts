import { scrubSecrets } from "@/utils/secret-scrubber";

/**
 * In-process `waitUntil` for Chat SDK webhooks. The SDK hands handler work to
 * `waitUntil` and answers the platform immediately; this tracker keeps that
 * work visible so shutdown can drain it before the DB closes.
 */
const inFlight = new Set<Promise<unknown>>();
const optional = new Set<Promise<unknown>>();

/** Track and scrub-log rejections. Optional receipts may outlive shutdown; they
 * must not consume the ingress drain budget needed to persist buffered work.
 */
export function trackBackground(task: Promise<unknown>, options?: { optional?: boolean }): void {
  const tracked = task.then(
    () => undefined,
    (error: unknown) => {
      const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      console.error("[chat-sdk] Background handler failed:", scrubSecrets(message));
    },
  );
  const tasks = options?.optional ? optional : inFlight;
  tasks.add(tracked);
  void tracked.finally(() => tasks.delete(tracked));
}

/** Await a snapshot of in-flight work, bounded by `timeoutMs`, not work spawned
 * later. Shutdown excludes optional receipts; test/default drains include them.
 */
export async function drainBackground(timeoutMs: number, includeOptional = true): Promise<boolean> {
  const tasks = includeOptional ? [...inFlight, ...optional] : [...inFlight];
  if (tasks.length === 0) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  const drained = Promise.all(tasks).then(() => true as const);
  try {
    return await Promise.race([drained, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
