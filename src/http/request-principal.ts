import type { IncomingMessage, ServerResponse } from "node:http";
import { getAgentHeader } from "../be/db";
import { getUserGrant } from "../be/rbac-roles";
import { workerWritesRestricted } from "../be/worker-write-restriction";
import {
  can,
  isRbacEnabled,
  type PermissionVerb,
  type RbacPrincipal,
  type RbacResource,
} from "../rbac";
import {
  authUser,
  authUserId,
  getRequestAuth,
  type HttpRequestAuth,
  isOperatorAuth,
} from "../utils/request-auth-context";
import { jsonError } from "./utils";

export { authUser, authUserId, isOperatorAuth };

function assertNever(value: never): never {
  throw new Error(`Unhandled request auth kind: ${JSON.stringify(value)}`);
}

export type ResolvePrincipalOptions = {
  /**
   * Whether an `operator` bearer wins over `myAgentId` ("operator-first") or
   * a supplied `myAgentId` acts as that agent on top of the shared key ("agent-first").
   */
  precedence?: "operator-first" | "agent-first";
  /**
   * Fallback principal when `getRequestAuth(req)` is null (e.g. direct handler unit tests)
   * and no agent id is present.
   */
  unauthenticatedFallback?: "operator" | "anonymous-agent" | null;
  /**
   * When true, an agent id that is not registered in `agents` resolves to `null`
   * instead of `{ kind: "agent", agentId, isLead: false }`.
   */
  requireRegisteredAgent?: boolean;
  /** For agent-first operator auth, an unknown agent ID retains operator access.
   * This takes precedence over requireRegisteredAgent for operator auth only. */
  unregisteredAgentIsOperator?: boolean;
};

async function resolveAgentPrincipal(
  agentId: string | undefined,
  fallback: "operator" | "anonymous-agent" | null,
  requireRegisteredAgent: boolean,
): Promise<RbacPrincipal | null> {
  if (!agentId) {
    if (fallback === "operator") return { kind: "operator" };
    if (fallback === "anonymous-agent") return { kind: "agent", agentId: "", isLead: false };
    return null;
  }
  const agent = await getAgentHeader(agentId);
  if (requireRegisteredAgent && !agent) return null;
  return { kind: "agent", agentId, isLead: agent?.isLead === true };
}

/** The principal of an MCP tool call by `agentId`. Its lead flag is read live. */
export async function agentPrincipal(agentId: string): Promise<RbacPrincipal> {
  // A non-empty id with no registration requirement always resolves.
  return (await resolveAgentPrincipal(agentId, null, false))!;
}

/**
 * Central resolver mapping `HttpRequestAuth` + `X-Agent-ID` to an `RbacPrincipal`
 * via an exhaustive `switch (auth.kind)`. Adding a new variant to `HttpRequestAuth`
 * is a compile error here until handled.
 */
export async function resolveRequestPrincipal(
  req: IncomingMessage,
  myAgentId: string | undefined,
  options?: ResolvePrincipalOptions,
): Promise<RbacPrincipal | null> {
  return resolvePrincipalFromAuth(getRequestAuth(req), myAgentId, options);
}

export async function resolvePrincipalFromAuth(
  auth: HttpRequestAuth | null | undefined,
  myAgentId: string | undefined,
  options?: ResolvePrincipalOptions,
): Promise<RbacPrincipal | null> {
  const precedence = options?.precedence ?? "operator-first";
  const fallback = options?.unauthenticatedFallback ?? null;
  const requireRegisteredAgent = options?.requireRegisteredAgent ?? false;
  if (!auth) {
    return resolveAgentPrincipal(myAgentId, fallback, requireRegisteredAgent);
  }
  switch (auth.kind) {
    case "operator":
      if (precedence === "agent-first" && myAgentId) {
        if (options?.unregisteredAgentIsOperator) {
          return (await resolveAgentPrincipal(myAgentId, null, true)) ?? { kind: "operator" };
        }
        return resolveAgentPrincipal(myAgentId, "operator", requireRegisteredAgent);
      }
      return { kind: "operator" };
    case "user":
      return {
        kind: "user",
        userId: auth.userId,
        grant: auth.grant ?? (isRbacEnabled() ? await getUserGrant(auth.userId) : undefined),
      };
    case "guest":
    case "controller":
      return { kind: "guest" };
    case "agent":
      return resolveAgentPrincipal(auth.agentId || myAgentId, fallback, requireRegisteredAgent);
    default:
      return assertNever(auth);
  }
}

/**
 * The RBAC principal of an HTTP request, for a handler-side `can()` check.
 * Operator and user request auth win over the X-Agent-ID header (an operator
 * bearer with any agent id stays the operator). An agent id that is not
 * registered is a non-lead agent (unless `requireRegisteredAgent` is set).
 * Null when the request has neither (unless `unauthenticatedFallback` is set).
 */
export async function requestPrincipal(
  req: IncomingMessage,
  myAgentId: string | undefined,
  options?: {
    unauthenticatedFallback: "operator" | "anonymous-agent";
    requireRegisteredAgent?: boolean;
  },
): Promise<RbacPrincipal>;
export async function requestPrincipal(
  req: IncomingMessage,
  myAgentId: string | undefined,
  options?: {
    unauthenticatedFallback?: "operator" | "anonymous-agent" | null;
    requireRegisteredAgent?: boolean;
  },
): Promise<RbacPrincipal | null>;
export async function requestPrincipal(
  req: IncomingMessage,
  myAgentId: string | undefined,
  options?: {
    unauthenticatedFallback?: "operator" | "anonymous-agent" | null;
    requireRegisteredAgent?: boolean;
  },
): Promise<RbacPrincipal | null> {
  return resolveRequestPrincipal(req, myAgentId, {
    precedence: "operator-first",
    unauthenticatedFallback: options?.unauthenticatedFallback ?? null,
    requireRegisteredAgent: options?.requireRegisteredAgent,
  });
}

/**
 * The principal of a keyed HTTP request that may act as an agent. Workers share the swarm API
 * key, so the key alone authenticates as the operator. An X-Agent-ID, or an `aseph_` session
 * token, names the agent on top of it, and its lead flag is read live. A user token stays the
 * user. A request with no agent identity is the operator, as for the dashboard and the runner.
 * Unlike `requestPrincipal`, an agent identity wins over the operator key.
 */
export async function agentFirstPrincipal(
  req: IncomingMessage,
  myAgentId: string | undefined,
  options?: { unauthenticatedFallback?: "operator" | "anonymous-agent" },
): Promise<RbacPrincipal> {
  return (await resolveRequestPrincipal(req, myAgentId, {
    precedence: "agent-first",
    unauthenticatedFallback: options?.unauthenticatedFallback ?? "operator",
  }))!;
}

/**
 * The caller of a resource write (src/be/resources). Workflow writes resolve it on
 * every request and pass it to the resource operation, which decides which checks
 * apply (today only RESTRICT_WORKER_WRITES). In-process MCP calls without an
 * identity use an anonymous agent.
 * A page session is the agent that owns the page, whoever views it: the page's code is
 * agent-authored, so a viewer's operator or user identity must not widen what it may write.
 */
export async function writePrincipal(
  auth: HttpRequestAuth | null | undefined,
  agentId: string | undefined,
  unauthenticatedFallback: "operator" | "anonymous-agent" = "operator",
): Promise<RbacPrincipal> {
  // A guest viewer stays a guest, which every check refuses.
  if (auth?.page && (auth.kind === "user" || auth.kind === "operator")) {
    const pageAgentId = auth.page.executionAgentId;
    const pageAgent = pageAgentId ? await getAgentHeader(pageAgentId) : null;
    return { kind: "agent", agentId: pageAgentId ?? "", isLead: pageAgent?.isLead === true };
  }
  return (await resolvePrincipalFromAuth(auth, agentId, {
    precedence: "agent-first",
    unauthenticatedFallback,
    unregisteredAgentIsOperator: true,
  }))!;
}

export async function refuseRestrictedWrite(
  req: IncomingMessage,
  res: ServerResponse,
  agentId: string | undefined,
  verb: "workflow.write.any",
): Promise<boolean> {
  if (!workerWritesRestricted()) return false;
  const principal = await writePrincipal(getRequestAuth(req), agentId);
  const decision = can({ principal, verb, resource: { kind: "none" }, source: "http" });
  if (decision.allow) return false;
  jsonError(res, `Forbidden: ${decision.reason}`, 403);
  return true;
}

/**
 * Require the request's `HttpRequestAuth` kind to be in `allowed`.
 * Writes a 403 and returns null when missing or not allowed; otherwise returns
 * the narrowed `HttpRequestAuth`.
 */
export function requireAuthKind<const K extends HttpRequestAuth["kind"]>(
  req: IncomingMessage,
  res: ServerResponse,
  allowed: readonly K[],
  message = "Forbidden",
): Extract<HttpRequestAuth, { kind: K }> | null {
  const auth = getRequestAuth(req);
  if (auth && (allowed as readonly string[]).includes(auth.kind)) {
    return auth as Extract<HttpRequestAuth, { kind: K }>;
  }
  jsonError(res, message, 403);
  return null;
}

/**
 * Require an operator key or a user with `agent.token.manage`, and return its auth. The
 * principal is agent-first: an operator key sent with X-Agent-ID acts as that agent and is
 * refused. Writes a 403 and returns null on refusal.
 */
export async function requireWorkerTokenManager(
  req: IncomingMessage,
  res: ServerResponse,
  resource: RbacResource,
): Promise<Extract<HttpRequestAuth, { kind: "operator" | "user" }> | null> {
  const auth = requireAuthKind(
    req,
    res,
    ["operator", "user"],
    "Worker tokens require operator or user credentials",
  );
  if (!auth) return null;
  const header = req.headers["x-agent-id"];
  const decision = can({
    principal: await agentFirstPrincipal(req, Array.isArray(header) ? header[0] : header),
    verb: "agent.token.manage",
    resource,
    source: "http",
  });
  if (decision.allow) return auth;
  jsonError(res, decision.reason, 403);
  return null;
}

/**
 * Refuse a guest page session on a handler that has no per-route guest rule.
 * Writes a 403 and returns true when the request is a guest's.
 */
export function rejectGuest(req: IncomingMessage, res: ServerResponse): boolean {
  if (getRequestAuth(req)?.kind !== "guest") return false;
  jsonError(res, "Forbidden", 403);
  return true;
}

/**
 * Refuse an agent-bound session token (`aseph_`) whose agent may not do `verb`
 * on `resource`. Only that credential is checked here: the shared API key,
 * user tokens and page sessions keep the route's other checks, so a worker on
 * the shared key behaves as before. Writes a 403 and returns true on refusal.
 */
export async function refuseAgentTokenWithout(
  req: IncomingMessage,
  res: ServerResponse,
  verb: PermissionVerb,
  resource: RbacResource = { kind: "none" },
): Promise<boolean> {
  const auth = getRequestAuth(req);
  if (auth?.kind !== "agent") return false;
  const agent = await getAgentHeader(auth.agentId);
  const decision = can({
    principal: { kind: "agent", agentId: auth.agentId, isLead: agent?.isLead === true },
    verb,
    resource,
    source: "http",
  });
  if (decision.allow) return false;
  jsonError(res, `Forbidden: ${decision.reason}`, 403);
  return true;
}
