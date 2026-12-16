import { recoveryContentMatches } from "@desplega/extensions/replacement-policy";
import type { ReplacedAssetKind } from "@desplega/extensions/schemas";
import { parseSkillContent } from "@desplega/extensions/skill-parser";
import { isConstraintViolation } from "@desplega/storage";
import { can, type PermissionVerb, type RbacPrincipal, type RbacResource } from "../../rbac";
import {
  type AssetForkInput,
  AssetForkInputSchema,
  type AssetForkResult,
  type ScheduledTask,
  type ScriptRecord,
  type Skill,
  type Workflow,
} from "../../types";
import { isActiveUser } from "../access-summary";
import { parseStoredAgentProfile } from "../agent-profiles";
import {
  createScheduledTask,
  createSkill,
  createWorkflow,
  getAgentHeader,
  getScheduledTaskById,
  getSkillById,
  getSkillFiles,
  getUserById,
  getWorkflow,
  upsertSkillFiles,
} from "../db";
import { isRetiredExtensionAgent } from "../db/agents";
import { recordReplacementCopy, replacementContent } from "../extensions/assets";
import { getScriptById, insertScript } from "../scripts/db";
import { embedScript } from "../scripts/embeddings";
import { getStorage } from "../storage";
import { ForkDependencyError, recordForkDependencies } from "./fork-dependencies";

export class AssetForkError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 422,
  ) {
    super(message);
  }
}

export type AssetForkCaller = {
  source: "http" | "mcp";
  resolve: () => Promise<{ principal: RbacPrincipal | null; actor: string | null }>;
};

function authorize(
  principal: RbacPrincipal,
  source: AssetForkCaller["source"],
  verb: PermissionVerb,
  resource: RbacResource = { kind: "none" },
) {
  const decision = can({ principal, source, verb, resource });
  if (!decision.allow) throw new AssetForkError(decision.reason, 403);
}

function requireOwnScope(principal: RbacPrincipal, ownerId: string | null) {
  if (principal.kind !== "agent" || principal.agentId !== ownerId) {
    throw new AssetForkError("The source belongs to another agent's private scope", 403);
  }
}

function requireSource<T>(source: T | null): T {
  if (!source) throw new AssetForkError("Asset not found", 404);
  return source;
}

function requireNewName(source: { name: string }, name: string) {
  if (source.name === name) {
    throw new AssetForkError("Choose a new asset name", 409);
  }
}

export function renamedSkillContent(source: string, name: string): string {
  const content = source.trimStart();
  const frontmatter = /^---[^\S\r\n]*\r?\n([\s\S]*?)\r?\n---[^\S\r\n]*(?:\r?\n|$)/.exec(content);
  if (!frontmatter) throw new AssetForkError("The stored skill frontmatter is invalid", 422);
  const lines = frontmatter[1]!.split(/\r?\n/);
  const index = lines.findIndex((line) => /^name\s*:/.test(line));
  if (index < 0) throw new AssetForkError("The stored skill name is invalid", 422);
  // Remove the old name's block scalar before writing its quoted replacement.
  let end = index + 1;
  while (end < lines.length && (/^\s+\S/.test(lines[end]!) || !lines[end]!.trim())) end++;
  lines.splice(index, end - index, `name: ${JSON.stringify(name)}`);
  const renamed = `---\n${lines.join("\n")}\n---\n${content.slice(frontmatter[0].length)}`;
  try {
    if (parseSkillContent(renamed).name !== name) throw new Error("Name mismatch");
  } catch {
    throw new AssetForkError("The stored skill frontmatter is invalid", 422);
  }
  return renamed;
}

type CopyCreator = { agentId?: string; userId?: string; auditUserId?: string };

async function insertScriptCopy(
  source: ScriptRecord,
  name: string,
  creator: CopyCreator,
  changeReason: string,
) {
  const script = await insertScript({
    name,
    scope: source.scope,
    scopeId: source.scopeId,
    source: source.source,
    description: source.description,
    intent: source.intent,
    signatureJson: source.signatureJson,
    argsJsonSchema: source.argsJsonSchema,
    fsMode: source.fsMode,
    executor: source.executor,
    isScratch: source.isScratch,
    typeChecked: source.typeChecked,
    agentId: creator.agentId,
    createdBy: creator.auditUserId,
    changeReason,
    embeddingMode: "skip",
  });
  if (!script.isScratch)
    getStorage().afterCommit(async () => {
      await embedScript(script);
    });
  return script;
}

/** Every automation copy starts disabled. */
async function insertScheduleCopy(source: ScheduledTask, name: string, creator: CopyCreator) {
  if (name.length > 100)
    throw new AssetForkError("Schedule names allow at most 100 characters", 400);
  return createScheduledTask({
    name,
    description: source.description,
    cronExpression: source.cronExpression,
    intervalMs: source.intervalMs,
    taskTemplate: source.taskTemplate,
    taskType: source.taskType,
    tags: source.tags,
    priority: source.priority,
    targetAgentId: source.targetAgentId,
    timezone: source.timezone,
    model: source.model,
    modelTier: source.modelTier,
    profile: source.profile,
    modelGroup: source.modelGroup,
    scheduleType: source.scheduleType,
    targetType: source.targetType,
    workflowId: source.workflowId,
    scriptName: source.scriptName,
    scriptArgs: source.scriptArgs,
    params: source.params,
    requiredParams: source.requiredParams,
    requires: source.requires,
    enabled: false,
    createdByAgentId: creator.agentId,
    createdBy: creator.auditUserId,
  });
}

async function insertWorkflowCopy(
  source: Workflow,
  name: string,
  creator: CopyCreator,
  origin: AssetForkCaller["source"],
) {
  return createWorkflow(
    {
      name,
      description: source.description,
      definition: source.definition,
      triggers: source.triggers,
      cooldown: source.cooldown,
      input: source.input,
      triggerSchema: source.triggerSchema,
      params: source.params,
      requiredParams: source.requiredParams,
      requires: source.requires,
      dir: source.dir,
      vcsRepo: source.vcsRepo,
      enabled: false,
      createdByAgentId: creator.agentId,
      createdBy: creator.auditUserId,
    },
    origin === "http" ? "api" : "mcp",
  );
}

async function insertSkillCopy(
  source: Skill,
  name: string,
  creator: CopyCreator,
  isEnabled: boolean,
) {
  // A shared copy must resolve by name for everyone, even when two Leads fork concurrently.
  if (
    source.scope !== "agent" &&
    (await getStorage().repos.skills.listSharedSkillsByName(name, source.scope)).length > 0
  ) {
    throw new AssetForkError("A skill with that name already exists in this scope", 409);
  }
  const files = await getSkillFiles(source.id);
  const copy = await createSkill({
    name,
    description: source.description,
    content: renamedSkillContent(source.content, name),
    type: "personal",
    scope: source.scope,
    ownerAgentId: creator.agentId,
    isComplex: source.isComplex,
    allowedTools: source.allowedTools ?? undefined,
    model: source.model ?? undefined,
    effort: source.effort ?? undefined,
    context: source.context ?? undefined,
    agent: source.agent ?? undefined,
    disableModelInvocation: source.disableModelInvocation,
    userInvocable: source.userInvocable,
    isEnabled,
    systemDefault: false,
    createdByAgentId: creator.agentId,
    createdBy: creator.auditUserId,
  });
  await upsertSkillFiles(
    copy.id,
    files.map(({ path, content, mimeType, isBinary, size }) => ({
      path,
      content,
      mimeType,
      isBinary,
      size: size ?? undefined,
    })),
  );
  return copy;
}

/** The authenticated identity that restore authorization verified. */
export type RecoveryCopyActor =
  | { kind: "user"; userId: string }
  | { kind: "agent"; agentId: string }
  | { kind: "operator" };

async function recoveryCreator(actor: RecoveryCopyActor): Promise<CopyCreator> {
  if (actor.kind === "user") {
    const user = await getUserById(actor.userId);
    if (!user || !isActiveUser(user))
      throw new AssetForkError("An active authenticated person is required", 403);
    return { userId: user.id, auditUserId: user.id };
  }
  if (actor.kind === "agent") {
    const agent = await getAgentHeader(actor.agentId);
    if (!agent || (await isRetiredExtensionAgent(agent.id, agent)))
      throw new AssetForkError("A registered real agent is required", 403);
    return { agentId: agent.id };
  }
  return {};
}

/**
 * The trusted restore branch. Call it only inside the restore transaction, after
 * restore authorization. Ordinary fork authorization stays unchanged. The copy is
 * disabled and verified against the source. An authenticated person or agent becomes
 * the fork caller. An operator copy of an automation has no caller: a durable caller
 * review blocks each run, so operator rights never run it.
 */
export async function createRecoveryCopy(
  input: {
    kind: ReplacedAssetKind;
    id: string;
    name: string;
    extensionId: string;
    version: number;
  },
  actor: RecoveryCopyActor,
  origin: AssetForkCaller["source"],
): Promise<{ id: string; name: string }> {
  const storage = getStorage();
  if (!storage.inTransaction()) throw new Error("A recovery copy requires the restore transaction");
  const parsed = AssetForkInputSchema.safeParse({
    kind: input.kind,
    id: input.id,
    name: input.name,
  });
  if (!parsed.success) throw new AssetForkError(parsed.error.message, 400);
  const { id, name } = parsed.data;
  const kind = input.kind;
  const creator = await recoveryCreator(actor);
  const before = await replacementContent(kind, id);
  if (!before) throw new AssetForkError("Asset not found", 404);
  let copy: { id: string; name: string };
  switch (kind) {
    case "script": {
      const source = requireSource(await getScriptById(id));
      requireNewName(source, name);
      copy = await insertScriptCopy(source, name, creator, "Recovery copy before restore");
      break;
    }
    case "schedule": {
      const source = requireSource(await getScheduledTaskById(id));
      requireNewName(source, name);
      copy = await insertScheduleCopy(source, name, creator);
      break;
    }
    case "workflow": {
      const source = requireSource(await getWorkflow(id));
      requireNewName(source, name);
      copy = await insertWorkflowCopy(source, name, creator, origin);
      break;
    }
    case "skill": {
      const source = requireSource(await getSkillById(id));
      requireNewName(source, name);
      copy = await insertSkillCopy(source, name, creator, false);
      break;
    }
  }
  if (kind === "schedule" || kind === "workflow") {
    if (creator.agentId || creator.userId) {
      await recordForkDependencies(kind, copy.id, creator, id);
    } else {
      await storage.repos.extensions.recordOrigin(`extension-caller-review:${kind}`, copy.id, {
        extensionId: input.extensionId,
        version: input.version,
      });
    }
  }
  const after = await replacementContent(kind, copy.id);
  if (!after || !recoveryContentMatches(kind, before, after, renamedSkillContent))
    throw new AssetForkError("The recovery copy does not preserve the asset", 422);
  return { id: copy.id, name: copy.name };
}

/** Copy an exact source ID with caller authorization and insert-only writes in one transaction. */
export async function forkAsset(
  input: AssetForkInput,
  caller: AssetForkCaller,
): Promise<AssetForkResult> {
  const storage = getStorage();
  try {
    return await storage.transaction(async () => {
      const parsed = AssetForkInputSchema.safeParse(input);
      if (!parsed.success) throw new AssetForkError(parsed.error.message, 400);
      const { kind, id, name } = parsed.data;
      const resolved = await caller.resolve();
      let principal = resolved.principal;
      if (!principal || principal.kind === "guest" || principal.kind === "extension") {
        throw new AssetForkError("A person, operator, or real agent must create the copy", 403);
      }
      if (principal.kind === "agent") {
        const agent = await getAgentHeader(principal.agentId);
        if (!agent || (await isRetiredExtensionAgent(agent.id, agent))) {
          throw new AssetForkError("A registered real agent is required", 403);
        }
        principal = { kind: "agent", agentId: agent.id, isLead: agent.isLead };
      }
      if (principal.kind === "user") {
        const user = await getUserById(principal.userId);
        if (!user || !isActiveUser(user))
          throw new AssetForkError("An active authenticated person is required", 403);
      }
      const agentId = principal.kind === "agent" ? principal.agentId : undefined;
      const userId = principal.kind === "user" ? principal.userId : undefined;
      const creator: CopyCreator = {
        agentId,
        userId,
        auditUserId: userId ?? resolved.actor ?? undefined,
      };
      let copy: { id: string; name: string };
      let dependencies: AssetForkResult["dependencies"] = [];

      switch (kind) {
        case "script": {
          const source = requireSource(await getScriptById(id));
          if (source.scope === "agent") requireOwnScope(principal, source.scopeId);
          authorize(principal, caller.source, "script.search");
          if (source.scope === "global") {
            authorize(principal, caller.source, "script.global.write", {
              kind: "owned",
              scope: "global",
            });
          }
          requireNewName(source, name);
          copy = await insertScriptCopy(source, name, creator, "Asset fork");
          break;
        }
        case "schedule": {
          authorize(principal, caller.source, "schedule.write.any");
          if (!agentId && !userId) {
            throw new AssetForkError(
              "An authenticated person or real agent must create the automation copy",
              403,
            );
          }
          if (name.length > 100)
            throw new AssetForkError("Schedule names allow at most 100 characters", 400);
          const source = requireSource(await getScheduledTaskById(id));
          requireNewName(source, name);
          copy = await insertScheduleCopy(source, name, creator);
          dependencies = await recordForkDependencies(kind, copy.id, creator, source.id);
          break;
        }
        case "workflow": {
          authorize(principal, caller.source, "workflow.write.any");
          if (!agentId && !userId) {
            throw new AssetForkError(
              "An authenticated person or real agent must create the automation copy",
              403,
            );
          }
          const source = requireSource(await getWorkflow(id));
          requireNewName(source, name);
          copy = await insertWorkflowCopy(source, name, creator, caller.source);
          dependencies = await recordForkDependencies(kind, copy.id, creator, source.id);
          break;
        }
        case "skill": {
          const source = requireSource(await getSkillById(id));
          if (source.scope === "agent") requireOwnScope(principal, source.ownerAgentId);
          else authorize(principal, caller.source, "skill.create.swarm");
          requireNewName(source, name);
          copy = await insertSkillCopy(source, name, creator, source.isEnabled);
          break;
        }
        case "agent-profile": {
          authorize(principal, caller.source, "agent_profile.read");
          authorize(principal, caller.source, "agent_profile.write");
          const source = requireSource(await storage.repos.agentProfiles.findById(id));
          requireNewName(source, name);
          const payload = parseStoredAgentProfile(source);
          if (!payload) throw new AssetForkError("The stored profile content is invalid", 422);
          const row = await storage.repos.agentProfiles.insert(crypto.randomUUID(), {
            name,
            description: source.description,
            payload: JSON.stringify(payload),
            createdByAgentId: agentId,
            actor: creator.auditUserId ?? null,
            now: new Date().toISOString(),
          });
          if (!row) throw new Error("Failed to create profile copy");
          copy = row;
          break;
        }
      }
      // A copy of a live built-in replacement can later serve as its recovery copy.
      if (kind !== "agent-profile") await recordReplacementCopy(kind, id, copy.id);
      return { kind, id: copy.id, name: copy.name, dependencies };
    });
  } catch (error) {
    if (error instanceof ForkDependencyError) throw new AssetForkError(error.message, 422);
    // Catch after rollback, because PostgreSQL refuses further statements after a constraint failure.
    if (
      isConstraintViolation(error, "unique") ||
      (error instanceof Error &&
        /UNIQUE constraint failed|SQLITE_CONSTRAINT_UNIQUE/.test(error.message))
    ) {
      throw new AssetForkError("An asset with that name already exists in this scope", 409);
    }
    throw error;
  }
}
