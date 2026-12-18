import { registerSensitiveKeyName, registerVolatileSecret } from "../utils/secret-scrubber.ts";

/**
 * Worker side of per-task secret injection. The task carries references only
 * (`secretEnv`: env var name to config key); the values come from
 * `GET /api/tasks/{id}/secret-env`, which only the assigned worker may call
 * while the task is `in_progress`. Every failure here fails the task: there is
 * no fallback to the global env and no partial injection.
 */

export class TaskSecretEnvFetchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskSecretEnvFetchError";
  }
}

const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 500;

type FetchTaskSecretEnvArgs = {
  apiUrl: string;
  apiKey: string;
  agentId: string;
  taskId: string;
  /** The epoch this worker started under; the server refuses it once the task was claimed again. */
  claimEpoch?: number;
  /** Test seam. */
  fetchImpl?: typeof fetch;
  retryDelayMs?: number;
};

/**
 * Fetches the task's secret values. Only a network error or a 5xx is retried
 * (the server has not decided yet); any 4xx is a decision and is final.
 */
export async function fetchTaskSecretEnv(
  args: FetchTaskSecretEnvArgs,
): Promise<Record<string, string>> {
  const doFetch = args.fetchImpl ?? fetch;
  const headers: Record<string, string> = {
    "X-Agent-ID": args.agentId,
    "X-Source-Task-Id": args.taskId,
  };
  if (args.apiKey) headers.Authorization = `Bearer ${args.apiKey}`;
  const query = args.claimEpoch === undefined ? "" : `?claimEpoch=${args.claimEpoch}`;
  const url = `${args.apiUrl}/api/tasks/${encodeURIComponent(args.taskId)}/secret-env${query}`;

  let lastError = "no attempt was made";
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const response = await doFetch(url, { headers });
      if (response.ok) return parseSecretEnv(await response.json());
      const detail = await errorDetail(response);
      if (response.status < 500) {
        throw new TaskSecretEnvFetchError(`the server refused (${response.status}): ${detail}`);
      }
      lastError = `server error ${response.status}: ${detail}`;
    } catch (error) {
      if (error instanceof TaskSecretEnvFetchError) throw error;
      lastError = error instanceof Error ? error.message : String(error);
    }
    if (attempt < MAX_ATTEMPTS) {
      await Bun.sleep(args.retryDelayMs ?? RETRY_DELAY_MS);
    }
  }
  throw new TaskSecretEnvFetchError(`could not fetch the task's secrets: ${lastError}`);
}

function parseSecretEnv(body: unknown): Record<string, string> {
  const env = (body as { env?: unknown } | null)?.env;
  if (typeof env !== "object" || env === null || Array.isArray(env)) {
    throw new TaskSecretEnvFetchError("the server answered with no secret env");
  }
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== "string" || value.length === 0) {
      throw new TaskSecretEnvFetchError(`the server sent no value for ${name}`);
    }
    out[name] = value;
  }
  return out;
}

async function errorDetail(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown };
    return typeof body.error === "string" ? body.error : "no detail";
  } catch {
    return "no detail";
  }
}

/**
 * Checks the server sent exactly the bindings the task declared: no missing
 * name, no extra one. A short answer would start the task without a secret it
 * was told it has.
 */
export function assertSecretEnvComplete(
  declared: Record<string, string>,
  fetched: Record<string, string>,
): void {
  const missing = Object.keys(declared).filter((name) => !(name in fetched));
  const extra = Object.keys(fetched).filter((name) => !(name in declared));
  if (missing.length > 0 || extra.length > 0) {
    throw new TaskSecretEnvFetchError(
      `the server's secret env does not match the task's secretEnv (missing: ${missing.join(", ") || "none"}; unexpected: ${extra.join(", ") || "none"})`,
    );
  }
}

/** Registers the values with the worker's scrubber so no log, telemetry or session log echoes them. */
export function registerTaskSecretEnv(env: Record<string, string>): void {
  for (const [name, value] of Object.entries(env)) {
    registerSensitiveKeyName(name);
    registerVolatileSecret(value, name);
    const trimmed = value.trim();
    if (trimmed !== value) registerVolatileSecret(trimmed, name);
  }
}
