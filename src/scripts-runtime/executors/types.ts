import type { EgressPolicy } from "../../utils/egress-guard";
import type { ScriptApiConnectionDescriptor, ScriptMcpConnectionDescriptor } from "../api-types";
import type { FailedCredentialBinding, ResolvedCredentialBinding } from "../credential-broker";
import type { ScriptDbDialect } from "../script-db";

export type ScriptFsMode = "none" | "workspace-rw";
export type ScriptExecutorName = "native" | "quickjs";

export type EgressSecretEntry = ResolvedCredentialBinding;

/**
 * The invoking agent's default agent-fs drive, mounted by `ctx.fs` / `ctx.sh`.
 * Carries no secret: the agent's key rides as a credential-broker placeholder.
 */
export type ScriptAgentFsDescriptor = {
  apiUrl: string;
  orgId: string;
  driveId: string;
  /**
   * The origin of the deployment environment's `AGENT_FS_API_URL`, present
   * only when `apiUrl` has that origin. Stored config never sets it, so only
   * the operator does. The quickjs egress guard lets drive requests reach this
   * one origin when it is a private address.
   */
  operatorOrigin?: string;
  /** W3C trace context of the run, sent on its requests to the origin of `apiUrl` only. */
  traceHeaders?: Record<string, string>;
};

/** The invoking agent, or the saved script that made a nested call. */
export type ScriptCaller =
  | { kind: "agent"; agentId: string }
  | { kind: "script"; agentId: string; scriptId?: string; objectId?: string }
  | null;

/** Host-owned snapshot and call target for one DurableObject method invocation. */
export type DurableInvocation = {
  id: string;
  method: string;
  state?: unknown;
  codeVersion: number;
  storedCodeVersion: number;
  caller?: ScriptCaller;
};

export type SwarmConfigPayload = {
  system: {
    apiKey: { value: string; isSecret: true };
    agentId: { value: string; isSecret: false };
    mcpBaseUrl: { value: string; isSecret: false };
    /**
     * Where `ctx.swarm` and `ctx.mcp` send their requests, when it differs from
     * `mcpBaseUrl` (API-side runs: this server's loopback address). Script code
     * sees only `mcpBaseUrl`.
     */
    sdkBaseUrl?: { value: string; isSecret: false };
    /**
     * Per-boot runtime identity of the invoking worker process. System
     * context like the agent identity — scripts never supply or override it.
     */
    runtimeInstanceId?: { value: string; isSecret: false };
    /**
     * Task the run acts for; sent as `X-Audit-Source-Task-Id`, read only by the
     * audit resolvers. Never `X-Source-Task-Id`, which rescopes kv and send-task.
     */
    auditSourceTaskId?: { value: string; isSecret: false };
    /**
     * Base of the per-call idempotency keys of a run started with an
     * `idempotencyKey`; derived by the api from that key, never script input.
     */
    toolCallKeyPrefix?: { value: string; isSecret: false };
    /**
     * Per-process secret set only by the in-process extension `ctx.swarm` SDK. The
     * bridge requires it to grant the `extension` call origin. Never sent to scripts.
     */
    extensionToken?: { value: string; isSecret: true };
  };
  user: Record<string, { value: string; isSecret: boolean }>;
  egressSecrets?: EgressSecretEntry[];
  failedBindings?: FailedCredentialBinding[];
  apiConnections?: ScriptApiConnectionDescriptor[];
  mcpConnections?: ScriptMcpConnectionDescriptor[];
  agentFs?: ScriptAgentFsDescriptor;
  /** The swarm database, as `ctx.db` exposes it. Absent: `ctx.db.dialect` is "sqlite". */
  db?: { dialect: ScriptDbDialect };
  caller?: ScriptCaller;
  durable?: DurableInvocation;
};

export type ScriptResourcePolicy = {
  memoryMb: number;
  cpuTimeSec: number;
  wallClockMs: number;
  maxProcs: number;
  maxFdCount: number;
  maxFileBytes: number;
  maxStdoutBytes: number;
};

export type ExecutorInput = {
  source: string;
  args: unknown;
  /**
   * Trusted host-only flag indicating `args` already passed host JSON Schema
   * validation for this run. Executors may skip `argsSchema.parse(args)` only
   * when this flag is true AND the runtime `argsSchema` is purely structural.
   */
  hostValidatedArgs?: boolean;
  configPayload: SwarmConfigPayload;
  resources: ScriptResourcePolicy;
  fsMode: ScriptFsMode;
  /**
   * Egress policy for the run's outbound fetches. Only the quickjs executor
   * enforces it today; native ignores it (see the scripts-runtime guide).
   */
  network: "open" | EgressPolicy;
  signal?: AbortSignal;
};

export type ScriptExecutorError =
  | "timeout"
  | "oom"
  | "killed"
  | "import_violation"
  | "eval_error"
  | "executor_error"
  /**
   * The sandboxed process aborted (SIGABRT / exit 134) before user-authored
   * code got control, because the host-wide RLIMIT_NPROC budget it shares
   * with every other process running under the same UID was already
   * exhausted — not because the script itself is broken. A SIGABRT that
   * happens AFTER user code starts running is classified `eval_error`
   * instead (see `classifyExit` in `./native.ts`), since the script may
   * already have caused a side effect that a retry must not replay.
   * Transient and independent of any concurrency limiter this process
   * holds; `runScript` in `../loader.ts` retries it a bounded number of
   * times before giving up.
   */
  | "capacity_exceeded";

export type ScriptStackFrame = {
  file: string;
  line: number;
  column: number;
  raw: string;
};

export type ScriptRuntimeError = {
  name: string;
  message: string;
  stack: string;
  userFrames: ScriptStackFrame[];
  userScriptLine?: number;
  userScriptColumn?: number;
};

export type ExecutorOutput = {
  result: unknown | undefined;
  /** State stays separate from the result so the loader does not scrub it. */
  durable?: { state: unknown; destroyed: boolean; idleTtlSec: number | null };
  stdout: string;
  stderr: string;
  truncated: { stdout: boolean; stderr: boolean };
  durationMs: number;
  exitCode: number;
  error?: ScriptExecutorError;
  runtimeError?: ScriptRuntimeError;
};

export interface ScriptExecutor {
  readonly name: string;
  run(input: ExecutorInput): Promise<ExecutorOutput>;
}

export const MIN_SCRIPT_WALL_CLOCK_MS = 1_000;
// native: how long calls a script did not await may keep running after its
// default export resolves, before the harness exits (see eval-harness.ts).
export const UNAWAITED_WORK_DRAIN_MS = 2_000;
// Above 2m, steer authors toward durable journaled steps before they reach the
// 5m hard cap and keep a blocking workflow node open for several minutes.
export const SCRIPT_LONG_TIMEOUT_HINT_MS = 120_000;
export const MAX_SCRIPT_WALL_CLOCK_MS = 300_000;

export const DEFAULT_SCRIPT_RESOURCES: ScriptResourcePolicy = {
  memoryMb: 512,
  // Keep CPU time lower than the wall-clock ceiling so waiting/network scripts
  // can run for 5m without allowing a hot loop to consume 5m of CPU.
  cpuTimeSec: 60,
  wallClockMs: 30_000,
  maxProcs: 32,
  maxFdCount: 64,
  maxFileBytes: 64_000_000,
  maxStdoutBytes: 1_048_576,
};
