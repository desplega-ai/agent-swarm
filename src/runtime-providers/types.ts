/**
 * Runtime providers: one adapter per infrastructure kind (docker, e2b, k8s, ...)
 * that starts and stops worker runtimes on demand. Mirrors the harness-provider
 * shape in `src/providers/types.ts` (adapter + traits + lazy factory).
 *
 * DB-free by design: the same adapters run inside the API (built-in controller)
 * and inside a remote `swarm-controller` process. The API-side supervisor owns
 * the DB rows; adapters only talk to infrastructure.
 */

import type { RuntimeProviderKind } from "../types";

export type { RuntimeProviderKind } from "../types";

export interface RuntimeProviderTraits {
  /** false for "static": operator-managed workers the swarm never starts. */
  canProvision: boolean;
  /** Workspace is lost when the runtime exits. */
  ephemeralDisk: boolean;
  /** Provider can pause and resume a runtime. */
  supportsPause: boolean;
  /** Can mount a persistent cache shared by all runtimes of one pool. */
  persistentCache?: boolean;
  /** Can mount a persistent per-agent workspace at WORKSPACE_MOUNT_PATH. */
  persistentWorkspace?: boolean;
  /** Can run a pool's runtimes as the workload identity the pool names. */
  workloadIdentity?: boolean;
  /** Provider hard cap on runtime lifetime, if any. */
  maxTtlSec?: number;
  /** Continuous runtime limit for the configured infrastructure tier. */
  maxContinuousSec?: number;
}

/** Credentials and location of one infrastructure target (one controller). */
export type RuntimeTargetConfig = Record<string, string | undefined>;

export interface ConfigStatus {
  ready: boolean;
  missing: string[];
  hint?: string;
}

export interface ProvisionRequest {
  /** Pre-allocated runtime id (the runtime_instances row in the full design). */
  runtimeId: string;
  agentId: string;
  poolId: string;
  ownerId: string;
  /** Docker image, E2B template, or k8s image. */
  image: string;
  /** Worker env: MCP_BASE_URL, AGENT_ID, API key or scoped token, pool env. */
  env: Record<string, string>;
  resources?: { cpu?: number; memoryMb?: number };
  /** Provider-neutral cache identity, allocated by the API rather than the operator. */
  cache?: { key: string; mountPath: string };
  /**
   * Persistent workspace mounted at WORKSPACE_MOUNT_PATH. The adapter must echo
   * `meta.workspaceKey` on the handle, or the supervisor terminates the runtime.
   */
  workspace?: { key: string; sizeGb?: number };
  /** Workload identity to run as; the adapter maps it (k8s: the pod's ServiceAccount). */
  identity?: string;
  ttlSec?: number;
  /** Ownership labels, used by list() to find runtimes this swarm started. */
  labels: Record<string, string>;
}

export interface RuntimeCacheReference {
  key: string;
  poolId: string;
  ownerId: string;
}

export function poolCacheKey(poolId: string, generation?: string): string {
  return `swarm-cache-${poolId}${generation ? `-${generation}` : ""}`;
}

export const WORKSPACE_MOUNT_PATH = "/workspace/personal";

/** No pool and no generation: the volume outlives the pool and survives a rebind. */
export function workspaceVolumeKey(agentId: string, slot: number): string {
  return `swarm-ws-${agentId.toLowerCase()}-${slot}`;
}

export interface RuntimeHandle {
  kind: RuntimeProviderKind;
  /** Container id, sandbox id, or pod name. */
  externalId: string;
  /** Infrastructure creation time in ISO format, when available. */
  createdAt?: string;
  /** Set by the controller, never by the adapter. */
  controllerId?: string;
  meta?: Record<string, string>;
}

export type RuntimeStatus = "starting" | "running" | "paused" | "exited" | "failed" | "unknown";

export interface RuntimeProvider {
  readonly kind: RuntimeProviderKind;
  readonly traits: RuntimeProviderTraits;
  /** Validate the target config before use (like a harness checkCredentials). */
  checkConfig(target: RuntimeTargetConfig): ConfigStatus;
  /** Start one runtime. Resolves when the infra accepted it, not when the worker registered. */
  provision(target: RuntimeTargetConfig, req: ProvisionRequest): Promise<RuntimeHandle>;
  terminate(target: RuntimeTargetConfig, handle: RuntimeHandle, reason: string): Promise<void>;
  status(target: RuntimeTargetConfig, handle: RuntimeHandle): Promise<RuntimeStatus>;
  /** Every runtime this swarm owns on the target, found by labels. Used to reap orphans. */
  list(target: RuntimeTargetConfig, ownerId: string): Promise<RuntimeHandle[]>;
  /** Remove an owned pool cache after its runtimes stop; never force detach. */
  releaseCache?(target: RuntimeTargetConfig, cache: RuntimeCacheReference): Promise<void>;
  renew?(
    target: RuntimeTargetConfig,
    handle: RuntimeHandle,
    ttlSec: number,
  ): Promise<{ endAt: string }>;
  pause?(target: RuntimeTargetConfig, handle: RuntimeHandle): Promise<void>;
  resume?(target: RuntimeTargetConfig, handle: RuntimeHandle): Promise<void>;
}

/** Label keys every provider stamps on the runtimes it starts. */
export const RUNTIME_LABELS = {
  owner: "swarm.owner",
  runtimeId: "swarm.runtime-id",
  poolId: "swarm.pool-id",
  agentId: "swarm.agent-id",
} as const;

/** Marks a persistent workspace volume; releaseCache refuses anything carrying it. */
export const WORKSPACE_LABEL = "swarm.workspace";
