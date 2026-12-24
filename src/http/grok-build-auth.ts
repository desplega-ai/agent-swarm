/**
 * Browser sign-in for a Grok Build plan. `Cursor.auth.login()` polls the
 * provider from here, so the user approves in their own browser and no
 * callback, code or key passes through the dashboard. The minted key goes
 * straight into the `GROK_BUILD_API_KEY` pool and never into a response.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { registerEnvSecrets, scrubSecrets } from "../utils/secret-scrubber";
import { ensureConfigAdmin } from "./config";
import { appendPoolKeys, checkPoolKey, ENV_POOL_ERROR, readPool } from "./pool-keys";
import { route } from "./route-def";
import { jsonError } from "./utils";

const POOL_VAR = "GROK_BUILD_API_KEY";
const FLOW_TTL_MS = 10 * 60 * 1_000;
const MAX_PENDING_FLOWS = 8;

const FlowStatusSchema = z.enum(["pending", "complete", "failed", "expired", "cancelled"]);

const startAuthFlow = route({
  method: "post",
  path: "/api/grok-build/auth",
  pattern: ["api", "grok-build", "auth"],
  summary: "Start a Grok Build browser sign-in",
  tags: ["Grok Build"],
  rbac: { permission: "config.write.any" },
  body: z.object({}).optional(),
  responses: {
    200: {
      description: "Sign-in started. Open the URL in a browser and approve it.",
      schema: z.object({
        flowId: z.string().uuid(),
        authorizationUrl: z.string().url(),
        expiresAt: z.string().datetime(),
      }),
    },
    403: { description: "Config administration required" },
    409: { description: "The pool comes from the deployment env" },
    429: { description: "Too many sign-ins are pending" },
    502: { description: "Grok Build did not start the sign-in" },
  },
});

const getAuthFlow = route({
  method: "get",
  path: "/api/grok-build/auth/{flowId}",
  pattern: ["api", "grok-build", "auth", null],
  summary: "Read the status of a Grok Build browser sign-in",
  tags: ["Grok Build"],
  params: z.object({ flowId: z.string().uuid() }),
  responses: {
    200: {
      description: "Sign-in status. An unknown sign-in reads as expired.",
      schema: z.object({
        status: FlowStatusSchema,
        email: z.string().nullable(),
        keyExpiresAt: z.string().nullable(),
        error: z.string().nullable(),
      }),
    },
    403: { description: "Config administration required" },
  },
});

const cancelAuthFlow = route({
  method: "delete",
  path: "/api/grok-build/auth/{flowId}",
  pattern: ["api", "grok-build", "auth", null],
  summary: "Cancel a pending Grok Build browser sign-in",
  tags: ["Grok Build"],
  rbac: { permission: "config.write.any" },
  params: z.object({ flowId: z.string().uuid() }),
  responses: {
    200: {
      description: "False when the sign-in had already ended or was being saved",
      schema: z.object({ cancelled: z.boolean() }),
    },
    403: { description: "Config administration required" },
  },
});

interface Flow {
  status: z.infer<typeof FlowStatusSchema>;
  /** The key is being written: a cancel no longer stops it. */
  saving: boolean;
  expiresAt: number;
  abort: AbortController;
  email: string | null;
  keyExpiresAt: string | null;
  error: string | null;
}

// shortcut: in memory, one API process, move to a table like codex_oauth_device_flows when the
// API runs replicas. A restart reads as "expired", and the user starts again.
const flows = new Map<string, Flow>();

function settle(flow: Flow, status: Flow["status"], error: string | null = null): boolean {
  if (flow.status !== "pending" || (flow.saving && status !== "complete" && status !== "failed")) {
    return false;
  }
  flow.status = status;
  flow.error = error && scrubSecrets(error).slice(0, 300);
  flow.abort.abort();
  return true;
}

/** The SDK has no code for these failures, only fixed message prefixes. */
function loginFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (message.startsWith("Login succeeded, but creating an SDK API key failed")) {
    return "Grok Build signed you in but did not create an API key. Your team may restrict API keys: ask a team admin, or paste a key.";
  }
  return "Grok Build sign-in failed. Start sign-in again.";
}

async function runLogin(flow: Flow, onLoginUrl: (url: string) => void): Promise<void> {
  try {
    const { Cursor } = await import("@cursor/sdk");
    const login = await Cursor.auth.login({
      openBrowser: false,
      store: null,
      signal: flow.abort.signal,
      apiKeyName: "Agent Swarm",
      onLoginUrl,
    });
    registerEnvSecrets({ [POOL_VAR]: login.apiKey });
    // A login that ends after a cancel or a timeout is not saved.
    if (flow.status !== "pending") return;
    const check = await checkPoolKey(POOL_VAR, login.apiKey);
    if (flow.status !== "pending") return;
    if (check.result !== "verified") {
      settle(flow, "failed", `${check.error ?? "Grok Build did not accept the key."} Not saved.`);
      return;
    }
    flow.saving = true;
    const keyExpiresAt = login.apiKeyExpiresAtMs
      ? new Date(login.apiKeyExpiresAtMs).toISOString()
      : undefined;
    const failure = await appendPoolKeys(POOL_VAR, [login.apiKey], [check], keyExpiresAt);
    if (failure) {
      settle(flow, "failed", failure.error);
      return;
    }
    flow.email = login.email ?? null;
    flow.keyExpiresAt = keyExpiresAt ?? null;
    settle(flow, "complete");
  } catch (error) {
    if (settle(flow, "failed", loginFailure(error))) {
      console.error(
        "[grok-build] Sign-in failed:",
        scrubSecrets(error instanceof Error ? error.message : String(error)),
      );
    }
  }
}

export async function handleGrokBuildAuth(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
): Promise<boolean> {
  if (startAuthFlow.match(req.method, pathSegments)) {
    const parsed = await startAuthFlow.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await ensureConfigAdmin(req, res, "config.write.any"))) return true;
    if ((await readPool(POOL_VAR)).source === "env") {
      jsonError(res, ENV_POOL_ERROR, 409);
      return true;
    }
    for (const [id, old] of flows) {
      if (old.status !== "pending" && old.expiresAt <= Date.now()) flows.delete(id);
    }
    if ([...flows.values()].filter((f) => f.status === "pending").length >= MAX_PENDING_FLOWS) {
      jsonError(res, "Too many Grok Build sign-ins are pending. Try again in 10 minutes.", 429);
      return true;
    }

    const flowId = crypto.randomUUID();
    const flow: Flow = {
      status: "pending",
      saving: false,
      expiresAt: Date.now() + FLOW_TTL_MS,
      abort: new AbortController(),
      email: null,
      keyExpiresAt: null,
      error: null,
    };
    flows.set(flowId, flow);
    setTimeout(() => settle(flow, "expired"), FLOW_TTL_MS).unref();
    const authorizationUrl = await new Promise<string | null>((resolve) => {
      void runLogin(flow, resolve).then(() => resolve(null));
    });
    if (!authorizationUrl) {
      flows.delete(flowId);
      jsonError(res, flow.error ?? "Grok Build did not start the sign-in.", 502);
      return true;
    }
    startAuthFlow.respond(res, 200, {
      flowId,
      authorizationUrl,
      expiresAt: new Date(flow.expiresAt).toISOString(),
    });
    return true;
  }

  if (getAuthFlow.match(req.method, pathSegments)) {
    const parsed = await getAuthFlow.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await ensureConfigAdmin(req, res, "config.write.any"))) return true;
    const flow = flows.get(parsed.params.flowId);
    getAuthFlow.respond(res, 200, {
      status: flow?.status ?? "expired",
      email: flow?.email ?? null,
      keyExpiresAt: flow?.keyExpiresAt ?? null,
      error: flow?.error ?? null,
    });
    return true;
  }

  if (cancelAuthFlow.match(req.method, pathSegments)) {
    const parsed = await cancelAuthFlow.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (!(await ensureConfigAdmin(req, res, "config.write.any"))) return true;
    const flow = flows.get(parsed.params.flowId);
    cancelAuthFlow.respond(res, 200, { cancelled: !!flow && settle(flow, "cancelled") });
    return true;
  }
  return false;
}
