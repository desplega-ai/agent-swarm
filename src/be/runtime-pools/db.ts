import type { RuntimeControllerRow, RuntimePoolRow } from "@desplega/storage";
import type { z } from "zod";
import { can, isRbacEnabled, type RbacPrincipal } from "../../rbac";
import {
  type ConfigStatus,
  createRuntimeProvider,
  type RuntimeTargetConfig,
} from "../../runtime-providers";
import { poolCacheKey } from "../../runtime-providers/types";
import type { Agent, DeliveryMode, RuntimeController, RuntimePool } from "../../types";
import {
  AgentProfilePayloadSchema,
  RuntimeControllerCreateSchema,
  RuntimeControllerUpdateSchema,
  RuntimePoolCreateAgentSchema,
  RuntimePoolCreateSchema,
  RuntimePoolUpdateSchema,
} from "../../types";
import { HeartbeatExpiryError } from "../../utils/heartbeat-expiry";
import { IdentityFieldBudgetError } from "../../utils/identity-field-budget";
import { registerVolatileSecret, scrubSecrets } from "../../utils/secret-scrubber";
import { interpolate } from "../../utils/template";
import { parseStoredAgentProfile } from "../agent-profiles";
import { decryptSecret, encryptSecret, getEncryptionKey } from "../crypto";
import {
  createAgent,
  getAgentById,
  getAllAgents,
  updateAgentProfile,
  upsertSwarmConfig,
} from "../db";
import { type AgentRow, rowToAgent } from "../db/agents";
import { canUserWriteSetupScript, getUserGrant } from "../rbac-roles";
import { registerStoredSecret } from "../secret-registry";
import { getStorage } from "../storage";
import { getPoolCache, queuePoolCacheRelease } from "./cache-cleanup";
import { RuntimePoolError } from "./errors";
import { revokeControllerTokens } from "./tokens";

export { RuntimePoolError } from "./errors";

type ControllerRow = RuntimeControllerRow;
type PoolRow = RuntimePoolRow;
const repo = () => getStorage().repos.runtimePools;

function controllerSecrets(row: ControllerRow): Record<string, string> {
  return row.secretConfig ? JSON.parse(decryptSecret(row.secretConfig, getEncryptionKey())) : {};
}
function rowToController(row: ControllerRow): RuntimeController {
  const { secretConfig: _, ...publicRow } = row;
  let secretConfigKeys: string[] = [];
  let secretConfigError: boolean | undefined;
  try {
    secretConfigKeys = Object.keys(controllerSecrets(row)).sort();
  } catch {
    secretConfigError = true;
  }
  return {
    ...(publicRow as Omit<RuntimeController, "config" | "secretConfigKeys" | "secretConfigError">),
    config: JSON.parse(row.config),
    secretConfigKeys,
    ...(secretConfigError ? { secretConfigError } : {}),
  };
}
function rowToPool(row: PoolRow): RuntimePool {
  const cache = row.cache ? JSON.parse(row.cache) : null;
  return {
    ...row,
    placements: JSON.parse(row.placements),
    env: JSON.parse(row.env),
    resources: row.resources ? JSON.parse(row.resources) : null,
    cache: cache ? { mountPath: cache.mountPath } : null,
    workspace: row.workspace ? JSON.parse(row.workspace) : null,
    enabled: row.enabled === 1,
  } as RuntimePool;
}
function parseInput<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input);
  if (!result.success)
    throw new RuntimePoolError(result.error.issues.map((issue) => issue.message).join(". "));
  return result.data;
}
function validateRuntimeController(controller: {
  kind: string;
  placement: string;
  config: Record<string, string>;
  secretConfig?: Record<string, string | null>;
}): void {
  if (controller.kind !== "k8s") return;
  if (controller.placement !== "builtin")
    throw new RuntimePoolError("Kubernetes controllers require builtin placement");
  for (const key of ["K8S_TOKEN_FILE", "K8S_CA_FILE"])
    if (key in controller.config || typeof controller.secretConfig?.[key] === "string")
      throw new RuntimePoolError("Kubernetes controller file paths are not supported.");
  if (
    "KUBERNETES_SERVICE_HOST" in controller.config ||
    typeof controller.secretConfig?.KUBERNETES_SERVICE_HOST === "string"
  )
    throw new RuntimePoolError("Kubernetes deployment detection overrides are not supported.");
}

export async function listRuntimeControllers(): Promise<RuntimeController[]> {
  return (await repo().listControllers()).map(rowToController);
}
export async function getRuntimeController(id: string): Promise<RuntimeController | null> {
  const row = await repo().findController(id);
  return row ? rowToController(row) : null;
}
export async function getRuntimeControllerSecrets(id: string): Promise<Record<string, string>> {
  const row = await repo().findController(id);
  if (!row) throw new RuntimePoolError("Controller not found", 404);
  return controllerSecrets(row);
}

export async function getRuntimeControllerTarget(
  controller: RuntimeController,
  env: NodeJS.ProcessEnv = process.env,
): Promise<RuntimeTargetConfig> {
  const secrets = await getRuntimeControllerSecrets(controller.id);
  for (const [key, value] of Object.entries(secrets))
    registerVolatileSecret(value, `runtime-controller:${controller.id}:${key}`);
  return {
    DOCKER_HOST: env.DOCKER_HOST,
    DOCKER_NETWORK: env.DOCKER_NETWORK,
    DOCKER_EXTRA_HOSTS: env.DOCKER_EXTRA_HOSTS,
    DOCKER_RUNTIME: env.DOCKER_RUNTIME,
    DOCKER_HARDENED: env.DOCKER_HARDENED,
    DOCKER_PIDS_LIMIT: env.DOCKER_PIDS_LIMIT,
    E2B_API_BASE: env.E2B_API_BASE,
    E2B_MAX_CONTINUOUS_SEC: env.E2B_MAX_CONTINUOUS_SEC,
    RUNTIME_WORKER_API_URL: env.RUNTIME_WORKER_API_URL,
    PUBLIC_MCP_BASE_URL: env.PUBLIC_MCP_BASE_URL,
    ...(controller.kind === "boxd" && controller.placement === "builtin"
      ? {
          BOXD_ORG: env.BOXD_ORG,
          BOXD_BASE_URL: env.BOXD_BASE_URL,
          BOXD_SNAPSHOT: env.BOXD_SNAPSHOT,
          BOXD_DELETE_AFTER_SEC: env.BOXD_DELETE_AFTER_SEC,
          BOXD_START_TIMEOUT_SEC: env.BOXD_START_TIMEOUT_SEC,
          BOXD_STATUS_TIMEOUT_SEC: env.BOXD_STATUS_TIMEOUT_SEC,
          BOXD_TEARDOWN_TIMEOUT_SEC: env.BOXD_TEARDOWN_TIMEOUT_SEC,
        }
      : {}),
    ...controller.config,
    ...secrets,
    KUBERNETES_SERVICE_HOST: env.KUBERNETES_SERVICE_HOST,
  };
}

export async function checkE2bControllerConfig(
  controller: RuntimeController,
  target?: RuntimeTargetConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ConfigStatus> {
  let config: ConfigStatus;
  try {
    const resolved = target ?? (await getRuntimeControllerTarget(controller, env));
    config = (await createRuntimeProvider("e2b", resolved)).checkConfig(resolved);
  } catch (error) {
    config = { ready: false, missing: [], hint: scrubSecrets(String(error)) };
  }
  const status = config.ready ? "online" : "offline";
  const prefix = "E2B configuration: ";
  const error = config.ready
    ? null
    : prefix + scrubSecrets(config.hint ?? `Missing configuration: ${config.missing.join(", ")}`);
  if (
    controller.status === status &&
    (controller.lastError === error ||
      (controller.lastError !== null && !controller.lastError.startsWith(prefix)))
  )
    return config;
  const now = new Date().toISOString();
  await repo().setControllerConfigStatus(controller.id, {
    status,
    prefix,
    error,
    errorAt: error ? now : null,
    now,
  });
  return config;
}

export async function createRuntimeController(
  input: z.input<typeof RuntimeControllerCreateSchema>,
  actor: string | null = null,
  id: string = crypto.randomUUID(),
): Promise<RuntimeController> {
  const data = parseInput(RuntimeControllerCreateSchema, input);
  validateRuntimeController(data);
  const storage = getStorage();
  return await storage.transaction(async () => {
    if (await repo().findControllerIdByNameOrId(data.name, id))
      throw new RuntimePoolError("Controller already exists", 409);
    const secrets = Object.fromEntries(
      Object.entries(data.secretConfig ?? {}).filter(
        (entry): entry is [string, string] => entry[1] !== null,
      ),
    );
    const encrypted = Object.keys(secrets).length
      ? encryptSecret(JSON.stringify(secrets), getEncryptionKey())
      : null;
    storage.afterCommit(() => {
      for (const [key, value] of Object.entries(secrets))
        registerStoredSecret(value, `runtime-controller:${id}:${key}`);
    });
    await repo().insertController({
      id,
      name: data.name,
      kind: data.kind,
      placement: data.placement,
      configJson: JSON.stringify(data.config),
      secretConfig: encrypted,
      actor,
    });
    return (await getRuntimeController(id))!;
  });
}
export async function updateRuntimeController(
  id: string,
  input: z.input<typeof RuntimeControllerUpdateSchema>,
  actor: string | null = null,
): Promise<RuntimeController> {
  const patch = parseInput(RuntimeControllerUpdateSchema, input);
  const storage = getStorage();
  return await storage.transaction(async () => {
    const row = await repo().findController(id);
    if (!row) throw new RuntimePoolError("Controller not found", 404);
    const data = { ...rowToController(row), ...patch };
    validateRuntimeController(data);
    if (await repo().controllerNameTaken(data.name, id))
      throw new RuntimePoolError("Controller name already exists", 409);
    const pools = await listRuntimePools();
    const oldConfig: Record<string, string> = JSON.parse(row.config);
    const configChanged =
      Object.keys(data.config).length !== Object.keys(oldConfig).length ||
      Object.entries(data.config).some(([key, value]) => oldConfig[key] !== value);
    const secrets = patch.secretConfig !== undefined ? controllerSecrets(row) : {};
    const secretsChanged = Object.entries(patch.secretConfig ?? {}).some(([key, value]) =>
      value === null ? key in secrets : secrets[key] !== value,
    );
    if (
      (data.kind !== row.kind ||
        data.placement !== row.placement ||
        configChanged ||
        secretsChanged) &&
      (pools.some((pool) => pool.cache && pool.placements.includes(id)) ||
        (await repo().hasCacheReleaseForController(id)))
    )
      throw new RuntimePoolError(
        "Disable pool caches and wait for cleanup before changing controller configuration or placement",
        409,
      );
    if (pools.some((pool) => pool.placements.includes(id) && pool.kind !== data.kind))
      throw new RuntimePoolError("Pool kind must equal controller kind");
    let encrypted = row.secretConfig;
    if (patch.secretConfig !== undefined) {
      for (const [key, value] of Object.entries(patch.secretConfig)) {
        if (value === null) delete secrets[key];
        else secrets[key] = value;
      }
      encrypted = Object.keys(secrets).length
        ? encryptSecret(JSON.stringify(secrets), getEncryptionKey())
        : null;
      storage.afterCommit(() => {
        for (const [key, value] of Object.entries(secrets))
          registerStoredSecret(value, `runtime-controller:${id}:${key}`);
      });
    }
    await repo().updateController(id, {
      name: data.name,
      kind: data.kind,
      placement: data.placement,
      configJson: JSON.stringify(data.config),
      secretConfig: encrypted,
      actor,
      now: new Date().toISOString(),
    });
    return (await getRuntimeController(id))!;
  });
}
export async function deleteRuntimeController(id: string): Promise<void> {
  await getStorage().transaction(async () => {
    if (!(await getRuntimeController(id))) throw new RuntimePoolError("Controller not found", 404);
    if ((await listRuntimePools()).some((pool) => pool.placements.includes(id)))
      throw new RuntimePoolError("Controller has runtime pools", 409);
    if (await repo().hasCacheReleaseForController(id))
      throw new RuntimePoolError("Controller has pending cache cleanup", 409);
    await revokeControllerTokens(id);
    await repo().deleteController(id);
  });
}

export async function listRuntimePools(): Promise<RuntimePool[]> {
  return (await repo().listPools()).map(rowToPool);
}
export async function getRuntimePool(id: string): Promise<RuntimePool | null> {
  const row = await repo().findPool(id);
  return row ? rowToPool(row) : null;
}
async function validatePool(data: z.output<typeof RuntimePoolCreateSchema>): Promise<void> {
  if (data.cache && !(await createRuntimeProvider(data.kind)).traits.persistentCache) {
    throw new RuntimePoolError(`${data.kind} does not support persistent pool caches`);
  }
  if (data.workspace && !(await createRuntimeProvider(data.kind)).traits.persistentWorkspace) {
    throw new RuntimePoolError(`${data.kind} does not support persistent workspaces`);
  }
  const controller = await getRuntimeController(data.placements[0]!);
  if (!controller) throw new RuntimePoolError("Controller not found");
  if (data.kind !== controller.kind)
    throw new RuntimePoolError("Pool kind must equal controller kind");
  if (data.maxRuntimes !== null && data.minRuntimes > data.maxRuntimes)
    throw new RuntimePoolError("minRuntimes must not exceed maxRuntimes");
  // The supervisor cannot start a runtime without an image, so reject the pool here.
  if (data.kind !== "static" && !data.image?.trim())
    throw new RuntimePoolError(`${data.kind} pools require an image`);
  if (data.kind === "static") {
    data.lifecycle = "idle";
    data.idleMinutes = null;
  }
}
export async function createRuntimePool(
  input: z.input<typeof RuntimePoolCreateSchema>,
  actor: string | null = null,
  id: string = crypto.randomUUID(),
): Promise<RuntimePool> {
  const data = parseInput(RuntimePoolCreateSchema, input);
  return await getStorage().transaction(async () => {
    await validatePool(data);
    if (await repo().findPoolIdByNameOrId(data.name, id))
      throw new RuntimePoolError("Pool already exists", 409);
    await repo().insertPool({
      id,
      name: data.name,
      kind: data.kind,
      placementsJson: JSON.stringify(data.placements),
      image: data.image ?? null,
      lifecycle: data.lifecycle,
      idleMinutes: data.idleMinutes,
      slotsPerRuntime: data.slotsPerRuntime,
      maxRuntimes: data.maxRuntimes,
      minRuntimes: data.minRuntimes,
      delivery: data.delivery,
      envJson: JSON.stringify(data.env),
      resourcesJson: data.resources ? JSON.stringify(data.resources) : null,
      cacheJson: data.cache
        ? JSON.stringify({ ...data.cache, key: poolCacheKey(id, crypto.randomUUID()) })
        : null,
      workspaceJson: data.workspace ? JSON.stringify(data.workspace) : null,
      ttlSec: data.ttlSec,
      enabled: data.enabled,
      actor,
    });
    return (await getRuntimePool(id))!;
  });
}
export async function updateRuntimePool(
  id: string,
  input: z.input<typeof RuntimePoolUpdateSchema>,
  actor: string | null = null,
): Promise<RuntimePool> {
  const patch = parseInput(RuntimePoolUpdateSchema, input);
  return await getStorage().transaction(async () => {
    const existing = await getRuntimePool(id);
    if (!existing) throw new RuntimePoolError("Pool not found", 404);
    const data = { ...existing, ...patch };
    if (
      (data.kind !== existing.kind || data.placements[0] !== existing.placements[0]) &&
      (await repo().hasNonOfflinePoolRuntime(id))
    )
      throw new RuntimePoolError(
        "Pool has non-offline runtimes. Disable the pool and wait for teardown before changing its placement or provider kind.",
        409,
      );
    await validatePool(data);
    if (await repo().poolNameTaken(data.name, id))
      throw new RuntimePoolError("Pool name already exists", 409);
    const cache = data.cache
      ? {
          ...data.cache,
          key:
            existing.cache && data.placements[0] === existing.placements[0]
              ? (await getPoolCache(id))!.key
              : poolCacheKey(id, crypto.randomUUID()),
        }
      : null;
    if (existing.cache && (!data.cache || data.placements[0] !== existing.placements[0]))
      await queuePoolCacheRelease(existing, actor);
    await repo().updatePool(id, {
      name: data.name,
      kind: data.kind,
      placementsJson: JSON.stringify(data.placements),
      image: data.image ?? null,
      resolvedImage:
        data.image !== existing.image ||
        (data.resources?.cpu ?? 4) !== (existing.resources?.cpu ?? 4) ||
        (data.resources?.memoryMb ?? 8192) !== (existing.resources?.memoryMb ?? 8192)
          ? null
          : existing.resolvedImage,
      lifecycle: data.lifecycle,
      idleMinutes: data.idleMinutes,
      slotsPerRuntime: data.slotsPerRuntime,
      maxRuntimes: data.maxRuntimes,
      minRuntimes: data.minRuntimes,
      delivery: data.delivery,
      envJson: JSON.stringify(data.env),
      resourcesJson: data.resources ? JSON.stringify(data.resources) : null,
      cacheJson: cache ? JSON.stringify(cache) : null,
      workspaceJson: data.workspace ? JSON.stringify(data.workspace) : null,
      ttlSec: data.ttlSec,
      enabled: data.enabled,
      actor,
      now: new Date().toISOString(),
    });
    return (await getRuntimePool(id))!;
  });
}
export async function deleteRuntimePool(
  id: string,
  force = false,
  actor: string | null = null,
): Promise<void> {
  await getStorage().transaction(async () => {
    const pool = await getRuntimePool(id);
    if (!pool) throw new RuntimePoolError("Pool not found", 404);
    if (await repo().hasNonOfflinePoolRuntime(id))
      throw new RuntimePoolError(
        "Pool has non-offline runtimes. Scale to zero or disable the pool and wait for teardown before deletion.",
        409,
      );
    if (!force && (await listAgentsForPool(id)).length)
      throw new RuntimePoolError("Pool has bound agents", 409);
    if (force) await repo().unbindPoolAgents(id, actor, new Date().toISOString());
    await queuePoolCacheRelease(pool, actor);
    // Workspace volumes are keyed by agent, not pool, and are never released here.
    await repo().deletePool(id);
  });
}
export async function bindAgentToPool(
  agentId: string,
  poolId: string | null,
  actor: string | null = null,
): Promise<Agent> {
  return await getStorage().transaction(async () => {
    if (poolId !== null && !(await getRuntimePool(poolId)))
      throw new RuntimePoolError("Pool not found", 404);
    const agent = await getAgentById(agentId);
    if (!agent) throw new RuntimePoolError("Agent not found", 404);
    if (agent.runtimePoolId !== poolId && (await repo().hasNonOfflineAgentPoolRuntime(agentId)))
      throw new RuntimePoolError(
        "Agent has non-offline pool runtimes. Disable its pool and wait for teardown before changing its binding.",
        409,
      );
    const row = await repo().bindAgent<AgentRow>(agentId, poolId, actor, new Date().toISOString());
    if (!row) throw new RuntimePoolError("Agent not found", 404);
    return rowToAgent(row);
  });
}
export async function listAgentsForPool(poolId: string): Promise<Agent[]> {
  return (await repo().listAgentsForPool<AgentRow>(poolId)).map((row) => rowToAgent(row));
}
export async function getPoolForAgent(agentId: string): Promise<RuntimePool | null> {
  const agent = await getAgentById(agentId);
  return agent?.runtimePoolId ? getRuntimePool(agent.runtimePoolId) : null;
}
export function resolvePoolDelivery(
  pool: Pick<RuntimePool, "delivery">,
  env: NodeJS.ProcessEnv = process.env,
): DeliveryMode {
  return pool.delivery ?? (env.RUNTIME_DEFAULT_DELIVERY === "push" ? "push" : "poll");
}
export async function createPoolAgent(
  poolId: string,
  input: z.input<typeof RuntimePoolCreateAgentSchema>,
  actor: string | null = null,
  caller?: RbacPrincipal,
): Promise<Agent> {
  const data = parseInput(RuntimePoolCreateAgentSchema, input);
  const storage = getStorage();
  return await storage.transaction(async () => {
    let principal = caller;
    if (principal?.kind === "user" && isRbacEnabled()) {
      principal = { ...principal, grant: await getUserGrant(principal.userId) };
    } else if (principal?.kind === "agent") {
      const current = await getAgentById(principal.agentId);
      if (!current) throw new RuntimePoolError("Caller agent not found", 403);
      principal = { ...principal, isLead: current.isLead === true };
    }
    if (
      principal &&
      !can({
        principal,
        verb: "runtime_pool.bind",
        resource: { kind: "runtime_pool", poolId },
        source: "http",
      }).allow
    )
      throw new RuntimePoolError("Permission denied: runtime_pool.bind", 403);
    if (!(await getRuntimePool(poolId))) throw new RuntimePoolError("Pool not found", 404);
    const selection = data.agentProfile;
    let profile: ReturnType<typeof parseStoredAgentProfile> | undefined;
    if (selection) {
      if (!principal || !can({ principal, verb: "agent_profile.read", source: "http" }).allow)
        throw new RuntimePoolError("Permission denied: agent_profile.read", 403);
      const row = await storage.repos.agentProfiles.findById(selection.id);
      if (
        !row ||
        row.revision !== selection.revision ||
        !(await storage.repos.agentProfiles.isAvailable(row.id))
      )
        throw new RuntimePoolError("The profile changed or is unavailable. Preview it again.", 409);
      profile = parseStoredAgentProfile(row);
      if (!profile) throw new RuntimePoolError("The profile content is invalid", 400);
      if (
        selection.includeSetupScript &&
        principal.kind === "user" &&
        isRbacEnabled() &&
        !canUserWriteSetupScript(principal.grant)
      )
        throw new RuntimePoolError("Permission denied: agent.setup-script.write", 403);
    }
    const agents = await getAllAgents({ includeExtensions: true });
    if (agents.some((agent) => agent.name === data.name))
      throw new RuntimePoolError("Agent name already exists", 409);
    if (data.isLead && agents.some((agent) => agent.isLead))
      throw new RuntimePoolError("Only one lead agent is allowed", 409);
    const agentId = crypto.randomUUID();
    if (selection) {
      // Registration applies pending imported instructions to IDENTITY.md and records import
      // ownership. The reviewed copy would then replace them, and keeping them would change
      // the reviewed copy. Refuse before registration consumes the pending import.
      const pending = await storage.repos.assets.listPendingAssignmentsForAgent(agentId, data.name);
      const instructionSources = [
        ...new Set(
          pending
            .filter((row) => row.instructions !== null && row.instructionsHash !== null)
            .map((row) => row.sourceId),
        ),
      ];
      if (instructionSources.length > 0) {
        throw new RuntimePoolError(
          `Pending imported instructions from ${instructionSources.join(", ")} target "${data.name}". Create this worker without an agent profile, or choose another name.`,
          409,
        );
      }
    }
    const agent = await createAgent({
      id: agentId,
      name: data.name,
      isLead: data.isLead ?? false,
      status: "offline",
      description: data.description ?? profile?.description,
      role: data.role ?? profile?.agentDefaults.role,
      capabilities: data.capabilities ?? profile?.agentDefaults.capabilities ?? [],
      maxTasks: data.maxTasks ?? profile?.agentDefaults.maxTasks,
      harnessProvider: data.harnessProvider,
    });
    if (profile && selection) {
      const context = {
        agent: {
          id: agent.id,
          name: agent.name,
          role: agent.role ?? "worker",
          description: agent.description ?? "",
          capabilities: (agent.capabilities ?? []).join(", "),
          maxTasks: agent.maxTasks,
          isLead: agent.isLead === true,
        },
      };
      const files = Object.fromEntries(
        Object.entries(profile.files).map(([field, content]) => [
          field,
          field === "setupScript" && !selection.includeSetupScript
            ? ""
            : interpolate(content, context).result,
        ]),
      ) as typeof profile.files;
      if (!AgentProfilePayloadSchema.shape.files.safeParse(files).success)
        throw new RuntimePoolError("The rendered profile exceeds the worker file size limit", 400);
      try {
        await updateAgentProfile(agent.id, files, {
          changeSource: "api",
          changedByAgentId: principal?.kind === "agent" ? principal.agentId : null,
          changeReason: `Created from agent profile ${selection.id} revision ${selection.revision}`,
        });
      } catch (error) {
        if (error instanceof HeartbeatExpiryError || error instanceof IdentityFieldBudgetError)
          throw new RuntimePoolError(error.message, 400);
        throw error;
      }
      await storage.repos.agents.recordWorkerSource(agent.id, selection.id, selection.revision);
    }
    if (data.templateId)
      await upsertSwarmConfig({
        scope: "agent",
        scopeId: agent.id,
        key: "TEMPLATE_ID",
        value: data.templateId,
      });
    await repo().setAgentCreatedBy(agent.id, actor);
    return await bindAgentToPool(agent.id, poolId, actor);
  });
}

export async function loadRuntimeControllerSecrets(): Promise<{ count: number; failed: number }> {
  const rows = await repo().listControllersWithSecrets();
  let count = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      for (const [key, value] of Object.entries(controllerSecrets(row))) {
        registerStoredSecret(value, `runtime-controller:${row.id}:${key}`);
        count++;
      }
    } catch {
      failed++;
    }
  }
  return { count, failed };
}
