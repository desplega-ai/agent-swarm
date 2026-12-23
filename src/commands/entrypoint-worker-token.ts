/**
 * Worker boot step: trade the shared swarm key for this agent's own worker
 * token. Deliberately standalone so both worker images can run it before setup.
 * The key comes in on stdin and the token goes out on stdout. Everything else
 * goes to stderr, and no message contains either value.
 */
export interface WorkerTokenInputs {
  /** Shared swarm key, piped on stdin by the shell shim so it never reaches argv. */
  operatorKey: string;
  /** Resolved control-plane base URL; the entrypoint keeps it shell-local, so it is an argument. */
  mcpUrl: string;
}

export interface WorkerTokenDependencies {
  env: Record<string, string | undefined>;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  log: (message: string) => void;
}

const defaults: WorkerTokenDependencies = {
  env: process.env,
  fetch: (url, init) => fetch(url, init),
  now: () => performance.now(),
  sleep: (ms) => Bun.sleep(ms),
  log: (message) => console.error(message),
};

const TOKEN_PREFIX = "aseph_";
const REQUEST_TIMEOUT_MS = 30_000;
// Same budget and backoff as the runner's boot registration (registerAgentWithRetry).
const RETRY_BUDGET_MS = 5 * 60_000;
const RETRY_BASE_DELAY_MS = 2_000;
const RETRY_MAX_DELAY_MS = 30_000;

const UPGRADE_HINT = "Upgrade the API to the version of this image or later.";

/** A failure that a retry does not fix. The message tells the operator what to do. */
class FatalExchangeError extends Error {}

type Answer = { status: number; body: Record<string, unknown> };

/** What the operator must do about a status that no retry fixes. */
function hintFor(status: number): string {
  if (status === 401) {
    return "The API does not accept this API_KEY. Set the current shared swarm key, or a worker token.";
  }
  if (status === 403) {
    return "This API_KEY may not manage worker tokens. Set the shared swarm key, or a worker token.";
  }
  if (status === 410) {
    return "An operator deleted this agent. Restore it, or give the container a new AGENT_ID.";
  }
  if (status >= 300 && status < 400) {
    return "The API answered with a redirect. Set MCP_BASE_URL to the final URL of the API.";
  }
  return UPGRADE_HINT;
}

function isRetryable(status: number, error: string): boolean {
  return status >= 500 || status === 408 || status === 429 || /database is locked/i.test(error);
}

/** Create the agent's token, or rotate it when one is active. Returns the new token. */
async function requestToken(
  inputs: WorkerTokenInputs,
  agentId: string,
  isLead: boolean,
  { fetch: send, log }: WorkerTokenDependencies,
): Promise<string> {
  const agentUrl = `${inputs.mcpUrl.replace(/\/+$/, "")}/api/agents/${encodeURIComponent(agentId)}`;
  // No X-Agent-ID: with it the shared key acts as that agent, which may not manage tokens.
  const call = async (method: string, path: string, body?: unknown): Promise<Answer> => {
    const response = await send(`${agentUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${inputs.operatorKey}`,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const parsed: unknown = await response.json().catch(() => null);
    return {
      status: response.status,
      body: typeof parsed === "object" && parsed !== null ? (parsed as Answer["body"]) : {},
    };
  };
  const expectStatus = (answer: Answer, allowed: number[], action: string) => {
    if (allowed.includes(answer.status)) return;
    const error = typeof answer.body.error === "string" ? answer.body.error : "";
    const message = `${action} failed with HTTP ${answer.status}${error ? ` (${error})` : ""}`;
    if (isRetryable(answer.status, error)) throw new Error(message);
    throw new FatalExchangeError(`${message}. ${hintFor(answer.status)}`);
  };

  // AGENT_ID can come from a file on the worker's own volume, so a worker
  // container must not get the Lead's token by naming the Lead.
  const agent = await call("GET", "");
  expectStatus(agent, [200, 404], "Reading the agent");
  if (agent.status === 200 && agent.body.isLead === true && !isLead) {
    throw new FatalExchangeError(
      `Agent ${agentId} is a Lead, but this container has another role. Set AGENT_ROLE=lead, or give the container its own AGENT_ID.`,
    );
  }
  if (agent.status === 200 && agent.body.status !== "offline") {
    log(
      `[entrypoint] Agent ${agentId} still shows as online. If another container uses the same AGENT_ID, its token stops in 5 minutes.`,
    );
  }

  // The name only holds the place until the first registration sets the real one
  // (isPlaceholderAgentName in src/be/db/agents.ts).
  const name = `${isLead ? "lead" : "worker"}-${agentId.slice(0, 8)}`;
  let answer = await call("POST", "/token", { name, isLead });
  expectStatus(answer, [200, 409], "Creating the worker token");
  if (answer.status === 409) {
    answer = await call("POST", "/token/rotate", {});
    // 404: the active token expired between the two calls. The next attempt creates one.
    if (answer.status === 404) throw new Error("The active worker token just expired");
    expectStatus(answer, [200], "Rotating the worker token");
  }
  const token = answer.body.plaintext;
  if (typeof token !== "string" || !/^aseph_[A-Za-z0-9_-]+$/.test(token)) {
    throw new FatalExchangeError(`The API did not return a worker token. ${UPGRADE_HINT}`);
  }
  return token;
}

/** The new worker token, or null after a FATAL message. */
export async function exchangeWorkerToken(
  inputs: WorkerTokenInputs,
  dependencies: Partial<WorkerTokenDependencies> = {},
): Promise<string | null> {
  const deps = { ...defaults, ...dependencies };
  const { env, now, sleep, log } = deps;
  const fatal = (reason: string) => {
    log(
      `[entrypoint] FATAL: WORKER_TOKEN_EXCHANGE is on, but this container could not get its own token. ${reason} To start on the shared key again, set WORKER_TOKEN_EXCHANGE=false.`,
    );
    return null;
  };

  const agentId = env.AGENT_ID;
  if (!agentId) {
    return fatal(
      "AGENT_ID is not set, and a token belongs to one agent. Set AGENT_ID to a fixed UUID for this container.",
    );
  }
  if (!inputs.operatorKey || inputs.operatorKey.startsWith(TOKEN_PREFIX)) {
    return fatal("API_KEY does not hold the shared swarm key.");
  }

  const isLead = env.AGENT_ROLE === "lead";
  const startedAt = now();
  for (let attempt = 1; ; attempt++) {
    try {
      const token = await requestToken(inputs, agentId, isLead, deps);
      log(
        `[entrypoint] Got a worker token for agent ${agentId}. The shared key leaves this container.`,
      );
      return token;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (error instanceof FatalExchangeError) return fatal(reason);
      const backoff = Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** (attempt - 1));
      const delay = Math.round(backoff * (0.8 + Math.random() * 0.4));
      if (now() - startedAt + delay > RETRY_BUDGET_MS) {
        return fatal(`${reason}. Gave up after ${attempt} attempts. Check the API logs.`);
      }
      log(
        `[entrypoint] Worker token attempt ${attempt} failed (${reason}); retrying in ${Math.round(delay / 1000)}s`,
      );
      await sleep(delay);
    }
  }
}

if (import.meta.main) {
  const token = await exchangeWorkerToken({
    operatorKey: await Bun.stdin.text(),
    mcpUrl: Bun.argv[2] ?? "",
  });
  if (token) process.stdout.write(token);
  process.exitCode = token ? 0 : 1;
}
