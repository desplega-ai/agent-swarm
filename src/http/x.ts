import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { recordInlineScriptRun } from "../be/db";
import {
  getScriptApiConnectionDescriptors,
  getScriptMcpConnectionDescriptors,
  loadScriptConnectionCatalog,
} from "../be/script-connections";
import { buildScriptCredentialBindingsWithFailures } from "../be/script-credential-broker";
import {
  getScriptApiById,
  getScriptApiSecret,
  getScriptById,
  recordScriptApiUsage,
  restoreScratchScriptLastUsedIfUnchanged,
  touchScratchScriptLastUsed,
} from "../be/scripts/db";
import { runScriptWithRunCredential } from "../be/scripts/run-credential";
import { principalScriptRefusal } from "../extensions/principal";
import {
  MAX_SCRIPT_WALL_CLOCK_MS,
  MIN_SCRIPT_WALL_CLOCK_MS,
} from "../scripts-runtime/executors/types";
import { HOST_VALIDATED_ARGS } from "../scripts-runtime/host-validated-args";
import type { RunScriptOutput } from "../scripts-runtime/loader";
import { scrubObjectWithSweep, scrubSecrets } from "../utils/secret-scrubber";
import { validateJsonSchema } from "../workflows/json-schema-validator";
import { route } from "./route-def";
import {
  BODY_TOO_LARGE,
  enforceContentLengthCap,
  json,
  jsonError,
  parseBody,
  RequestBodyTooLargeError,
} from "./utils";

// ─────────────────────────────────────────────────────────────────────────────
// `/api/x/*` — externally-exposed swarm-created assets. v1 ships exactly one:
// `POST /api/x/script/<endpointId>`, which runs a script bound to a public
// endpoint (see `script_apis`). Future external asset types live under the same
// `x` prefix.
//
// CORS: this namespace intentionally allows ANY origin by default. CORS is
// applied globally in `src/http/index.ts` (`setCorsHeaders`) — the request
// Origin is echoed (credentialed) or `*` is sent when absent, and OPTIONS
// preflight is answered with 204 in `src/http/core.ts`. So nothing origin-
// specific is needed here.
// FUTURE: to allow per-endpoint origin control, add an `allowedOrigins` column
// to `script_apis` and, when set for the matched endpoint, override
// `Access-Control-Allow-Origin` to that allowlist instead of inheriting the
// permissive global default.
// ─────────────────────────────────────────────────────────────────────────────

const DEFAULT_TIMEOUT_MS = 60_000;
const TIMEOUT_HEADER = "x-swarm-timeout-ms";
// Args are a JSON payload, not a file upload — 1MB matches the sandbox's own
// stdout cap. Applies even to authMode: 'none' endpoints, where the caller is
// otherwise fully unauthenticated.
const MAX_BODY_BYTES = 1 * 1024 * 1024;

// Mirrors the local `ExternalError` type below — kept as a separate schema
// since that type is TS-only and not exported for reuse.
const XScriptErrorSchema = z.object({
  type: z.string(),
  message: z.string(),
  details: z.array(z.string()).optional(),
});

// `result` is `unknown | undefined` on `RunScriptOutput` — when `undefined`,
// `JSON.stringify` drops the key entirely, so callers may see it absent as
// well as present-with-any-value (including `null` on the failure paths).
const XScriptResponseSchema = z.object({
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: XScriptErrorSchema.nullable(),
  durationMs: z.number(),
});

const scriptApiRoute = route({
  method: "post",
  path: "/api/x/script/{endpointId}",
  pattern: ["api", "x", "script", null],
  operationId: "x_script_run",
  summary: "Invoke an externally-exposed swarm script",
  description:
    "Runs the script bound to this endpoint and returns a JSON envelope " +
    "`{ ok, result, error, durationMs }` (HTTP 200) once execution is reached. " +
    "Auth/routing failures use 401 (bad/missing bearer) and 404 (unknown or " +
    "disabled endpoint). Optional `X-Swarm-Timeout-Ms` header (default 60000, " +
    "clamped 1000–300000) sets the wall-clock timeout.",
  tags: ["External APIs"],
  params: z.object({ endpointId: z.string() }),
  auth: { apiKey: false },
  responses: {
    200: {
      description: "Script executed — see `ok` in the envelope",
      schema: XScriptResponseSchema,
    },
    // This surface uses a NESTED error envelope `{error: {type, message}}`
    // (public API, richer machine-readable type) — declare it explicitly so
    // the standard flat ErrorResponse fallback doesn't misdocument it.
    401: {
      description: "Missing or invalid bearer token",
      schema: z.object({ error: XScriptErrorSchema }),
    },
    404: {
      description: "Endpoint not found or disabled",
      schema: z.object({ error: XScriptErrorSchema }),
    },
    501: { description: "workspace-rw scripts are not supported" },
  },
  rbac: {
    ungated:
      "external script endpoint: its per-endpoint bearer is the credential; script.api.* gates who exposes it",
  },
});

function extractBearer(req: IncomingMessage): string | null {
  const raw = req.headers.authorization;
  const header = Array.isArray(raw) ? raw[0] : raw;
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function resolveTimeoutMs(req: IncomingMessage): number {
  const raw = req.headers[TIMEOUT_HEADER];
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (!val) return DEFAULT_TIMEOUT_MS;
  const n = Number(val);
  if (!Number.isFinite(n)) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_SCRIPT_WALL_CLOCK_MS, Math.max(MIN_SCRIPT_WALL_CLOCK_MS, Math.floor(n)));
}

type ExternalError = { type: string; message: string; details?: string[] };

function buildExecutionError(output: RunScriptOutput): ExternalError {
  if (output.runtimeError) {
    return {
      type: "runtime_error",
      message: `${output.runtimeError.name}: ${output.runtimeError.message}`,
    };
  }
  switch (output.error) {
    case "timeout":
      return { type: "timeout", message: "Script timed out" };
    case "import_violation":
      return { type: "import_violation", message: output.stderr || "Disallowed import" };
    case "capacity_exceeded":
      return {
        type: "capacity_exceeded",
        message: "Sandbox was at capacity; retries were exhausted. Try again.",
      };
    default:
      return {
        type: "runtime_error",
        message: output.error
          ? `Script failed: ${output.error}`
          : `Script exited with code ${output.exitCode}`,
      };
  }
}

export async function handleX(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
): Promise<boolean> {
  if (!scriptApiRoute.match(req.method, pathSegments)) return false;

  const endpointId = pathSegments[3] ?? "";
  const endpoint = await getScriptApiById(endpointId);
  // Treat disabled endpoints as not-found so we don't leak their existence.
  if (!endpoint || !endpoint.enabled) {
    json(res, { error: { type: "not_found", message: "Endpoint not found" } }, 404);
    return true;
  }

  if (endpoint.authMode === "bearer") {
    const provided = extractBearer(req);
    const expected = await getScriptApiSecret(endpointId);
    if (!provided || !expected || !timingSafeEqualStr(provided, expected)) {
      json(
        res,
        { error: { type: "unauthorized", message: "Invalid or missing bearer token" } },
        401,
      );
      return true;
    }
  }

  if (enforceContentLengthCap(req, res, MAX_BODY_BYTES) === BODY_TOO_LARGE) return true;

  // The whole JSON body is the script's `args`.
  let args: unknown;
  try {
    // The header check above misses a chunked body; this bounds the stream too.
    args = await parseBody(req, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof RequestBodyTooLargeError) {
      jsonError(res, `Payload too large (max ${MAX_BODY_BYTES} bytes)`, 413);
      return true;
    }
    scriptApiRoute.respond(res, 200, {
      ok: false,
      result: null,
      error: { type: "invalid_json", message: "Request body must be valid JSON" },
      durationMs: 0,
    });
    return true;
  }

  const script = await getScriptById(endpoint.scriptId);
  if (!script) {
    json(res, { error: { type: "not_found", message: "Script not found" } }, 404);
    return true;
  }
  if (script.fsMode === "workspace-rw") {
    jsonError(res, "workspace-rw scripts are not supported", 501);
    return true;
  }
  // An external call runs as the endpoint's agent, never as the extension that owns the script.
  const refusal = await principalScriptRefusal(script);
  if (refusal) {
    scriptApiRoute.respond(res, 200, {
      ok: false,
      result: null,
      error: { type: "extension_script", message: refusal },
      durationMs: 0,
    });
    return true;
  }

  // Typed input validation against the stored args JSON schema (when present).
  // Scripts predating the schema column, or where extraction failed, have a
  // null schema — we skip and let the in-subprocess Zod check surface as a
  // runtime_error instead.
  let hostValidatedArgs = false;
  if (script.argsJsonSchema) {
    try {
      const schema = JSON.parse(script.argsJsonSchema) as Record<string, unknown>;
      const errors = validateJsonSchema(schema, args ?? null);
      if (errors.length > 0) {
        scriptApiRoute.respond(res, 200, {
          ok: false,
          result: null,
          error: { type: "args_validation", message: errors.join("; "), details: errors },
          durationMs: 0,
        });
        return true;
      }
      hostValidatedArgs = true;
    } catch {
      // Malformed stored schema — don't block execution on it.
    }
  }

  const timeoutMs = resolveTimeoutMs(req);
  const startedAt = new Date().toISOString();

  // Touch before executing so an already-stale scratch script isn't reaped by
  // the retention sweep while this run is still in flight.
  const runStartTouch = script.isScratch ? await touchScratchScriptLastUsed(script.id) : null;

  const credentials = await buildScriptCredentialBindingsWithFailures({
    agentId: endpoint.agentId,
  });
  const connectionCatalog = await loadScriptConnectionCatalog();
  const output = await runScriptWithRunCredential({
    source: script.source,
    args: args ?? null,
    [HOST_VALIDATED_ARGS]: hostValidatedArgs,
    fsMode: "none",
    executor: script.executor,
    agentId: endpoint.agentId,
    // timeoutMs only raises the wall-clock limit (network-bound scripts can use
    // the full window); the CPU ulimit (`ulimit -t`) is intentionally left at
    // the runtime default rather than scaled with the caller-controlled
    // timeout, so an external caller can't use a long X-Swarm-Timeout-Ms to
    // burn proportionally more CPU per request.
    timeoutMs,
    egressSecrets: credentials.egressSecrets,
    failedBindings: credentials.failedBindings,
    userConfig: credentials.userConfig,
    agentFs: credentials.agentFs,
    apiConnections: await getScriptApiConnectionDescriptors(
      { agentId: endpoint.agentId },
      connectionCatalog,
    ),
    mcpConnections: await getScriptMcpConnectionDescriptors(
      { agentId: endpoint.agentId },
      connectionCatalog,
    ),
  });

  const ok = output.exitCode === 0 && !output.error && !output.runtimeError;
  const error = ok ? null : buildExecutionError(output);
  if (ok) {
    await touchScratchScriptLastUsed(script.id);
  } else if (script.isScratch && runStartTouch) {
    // Failed run — restore the pre-run timestamp so it doesn't buy the
    // script another retention window, unless a concurrent run already
    // touched it since.
    await restoreScratchScriptLastUsedIfUnchanged(script.id, script.updatedAt, runStartTouch);
  }

  // Usage + observability — best-effort, must never fail the response.
  try {
    await recordScriptApiUsage(endpointId);
  } catch {
    // ignore
  }
  try {
    await recordInlineScriptRun({
      id: crypto.randomUUID(),
      agentId: endpoint.agentId,
      source: script.source,
      args: scrubObjectWithSweep(args ?? null),
      scriptName: script.name,
      status: ok ? "completed" : "failed",
      output: scrubObjectWithSweep(output.result),
      error: ok ? undefined : scrubSecrets(error?.message ?? "Script failed"),
      startedAt,
      finishedAt: new Date().toISOString(),
      apiEndpointId: endpointId,
    });
  } catch {
    // ignore — the run already executed; persistence is observability only.
  }

  // Never expose stdout/stderr to external callers.
  scriptApiRoute.respond(
    res,
    200,
    scrubObjectWithSweep({
      ok,
      result: ok ? output.result : null,
      error,
      durationMs: output.durationMs,
    }),
  );
  return true;
}
