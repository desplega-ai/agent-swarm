import type { ScriptTypecheckResult, TypecheckJob } from "./typecheck-compile";
import type { TypecheckWorkerMessage, TypecheckWorkerRequest } from "./typecheck-worker";

/**
 * Runs script typechecks in one long-lived worker thread, so the compile does
 * not freeze the API event loop. Checks run one at a time, in call order.
 *
 * There is no inline fallback on purpose: a worker that cannot start must fail
 * the request, not bring the freeze back.
 */

// Covers worker boot plus a cold compile. It only catches a worker that stopped answering.
const JOB_TIMEOUT_MS = 60_000;

/** In the compiled binary the worker lives at its path relative to `src/`. See the Dockerfile. */
function workerSpecifier(): string {
  if (import.meta.url.includes("/$bunfs/")) return "./be/scripts/typecheck-worker.ts";
  return new URL("./typecheck-worker.ts", import.meta.url).href;
}

type RefableWorker = Worker & { ref?: () => void; unref?: () => void };

let worker: RefableWorker | undefined;
let queue: Promise<unknown> = Promise.resolve();
let pending = 0;
let requestSeq = 0;

function spawn(): RefableWorker {
  const spawned: RefableWorker = new Worker(workerSpecifier());
  // A worker that dies between jobs must not receive the next one.
  spawned.addEventListener("error", () => discard(spawned));
  spawned.addEventListener("close", () => discard(spawned));
  return spawned;
}

function discard(target: RefableWorker): void {
  if (worker === target) worker = undefined;
  target.terminate();
}

/** Terminate the current worker. A running check rejects; the next one gets a new worker. */
export function terminateTypecheckWorker(): void {
  if (worker) discard(worker);
}

function runJob(job: TypecheckJob, timeoutMs: number): Promise<ScriptTypecheckResult> {
  worker ??= spawn();
  const current = worker;
  // A process that only waits on this check (a CLI script) must not exit early.
  current.ref?.();
  const id = ++requestSeq;

  return new Promise<ScriptTypecheckResult>((resolve, reject) => {
    const settle = () => {
      clearTimeout(timer);
      current.removeEventListener("message", onMessage);
      current.removeEventListener("error", onError);
      current.removeEventListener("close", onClose);
    };
    const fail = (reason: string) => {
      settle();
      discard(current);
      reject(new Error(`script typecheck worker ${reason}`));
    };
    const onMessage = (event: MessageEvent<TypecheckWorkerMessage>) => {
      const message = event.data;
      if (message.type === "ready" || message.id !== id) return;
      settle();
      if (message.type === "result") resolve(message.result);
      else reject(new Error(`script typecheck failed: ${message.message}`));
    };
    const onError = (event: ErrorEvent) => fail(`failed: ${event.message}`);
    const onClose = () => fail("exited before it answered");
    const timer = setTimeout(() => fail(`timed out after ${timeoutMs} ms`), timeoutMs);

    current.addEventListener("message", onMessage);
    current.addEventListener("error", onError);
    current.addEventListener("close", onClose);
    // Bun queues messages posted before the worker finished booting.
    current.postMessage({ id, job } satisfies TypecheckWorkerRequest);
  });
}

export function compileInWorker(
  job: TypecheckJob,
  { timeoutMs = JOB_TIMEOUT_MS }: { timeoutMs?: number } = {},
): Promise<ScriptTypecheckResult> {
  pending++;
  const run = queue.then(() => runJob(job, timeoutMs));
  queue = run
    .catch(() => {})
    .then(() => {
      // An idle worker must not keep the API process (or a test run) alive.
      if (--pending === 0) worker?.unref?.();
    });
  return run;
}
