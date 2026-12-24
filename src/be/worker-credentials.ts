/**
 * Which credential each worker registered with, for `agent-swarm worker-token status`.
 *
 * Two records, because each one alone hides a worker. The last registration of an agent
 * lives in the reserved `worker-credential` KV namespace, so a stopped worker keeps its
 * answer. Each worker process also stores its own in `runtime_instances.metadata`, so a
 * second process of the same agent shows, but that row is pruned minutes after it stops.
 */
import {
  type RegistrationCredential,
  RegistrationCredentialSchema,
  type WorkerCredential,
} from "../types";
import type { HttpRequestAuth } from "../utils/request-auth-context";
import { getKv, upsertKv } from "./db";
import { listRuntimeInstancesForAgent } from "./multi-runtime";
import { isScriptRunToken } from "./users";

const NAMESPACE = "worker-credential";

/**
 * The credential a registration authenticated with. Null for a caller that is not a worker
 * process: a user, a task token, or a script run (its token has the worker token's shape).
 */
export async function registrationCredential(
  auth: HttpRequestAuth | null,
): Promise<RegistrationCredential | null> {
  if (auth?.kind === "operator") return "shared_key";
  if (auth?.kind !== "agent" || auth.tokenKind === "task") return null;
  if (auth.tokenKind === "runtime") return "runtime_token";
  return (await isScriptRunToken(auth.tokenId)) ? null : "worker_token";
}

/**
 * Whether the caller may use what the server reads with its own VCS tokens. An agent may only
 * with a worker's credential: an ACP task token gets none of it, and a script that the token
 * starts has a token of its own, so no script gets it either.
 */
export async function mayUseVcsTokens(auth: HttpRequestAuth | null): Promise<boolean> {
  if (auth?.kind !== "agent") return auth?.kind !== "guest";
  return (await registrationCredential(auth)) !== null;
}

export async function recordRegistrationCredential(
  agentId: string,
  credential: RegistrationCredential,
): Promise<void> {
  await upsertKv({
    namespace: NAMESPACE,
    key: agentId,
    value: { credential, registeredAt: new Date().toISOString() },
    valueType: "json",
  });
}

function parseCredential(value: unknown): WorkerCredential["kind"] {
  const parsed = RegistrationCredentialSchema.safeParse(value);
  return parsed.success ? parsed.data : "unknown";
}

/**
 * The credential to report for an agent. Its last registration and its live processes can
 * differ, so the one that needs the operator's attention wins: the shared key, then unknown.
 */
export async function getWorkerCredential(agentId: string): Promise<WorkerCredential> {
  const [entry, runtimes] = await Promise.all([
    getKv(NAMESPACE, agentId),
    listRuntimeInstancesForAgent(agentId),
  ]);
  const last = entry?.value as { credential?: unknown; registeredAt?: string } | undefined;
  const lastKind = parseCredential(last?.credential);
  const kinds = [
    lastKind,
    ...runtimes.filter((r) => r.isLive).map((r) => parseCredential(r.metadata?.credential)),
  ];
  const kind = (["shared_key", "unknown"] as const).find((k) => kinds.includes(k)) ?? lastKind;
  return { kind, registeredAt: last?.registeredAt ?? null };
}
