import type { IncomingMessage, ServerResponse } from "node:http";
import { parseSkillContent } from "@desplega/extensions/skill-parser";
import { ConflictingAssetOwnersError } from "@desplega/storage";
import { z } from "zod";
import { resolveHttpAuditActor, resolveHttpAuditUserId } from "../be/audit-user";
import {
  createSkill,
  deleteSkill,
  deleteSkillFile,
  getAgentSkills,
  getSkillById,
  getSkillFile,
  getSkillFiles,
  installSkill,
  listSkillFileManifest,
  listSkills,
  searchSkills,
  setSkillUpdatedBy,
  uninstallSkill,
  updateSkill,
  upsertSkillFile,
  upsertSkillFiles,
} from "../be/db";
import { checkManagedWrite, ManagedAssetError } from "../be/extensions/managed-lock";
import { withAssetOwner, withManagedBy } from "../be/extensions/ownership";
import {
  buildSkillsBundle,
  computeAgentSkillsSignature,
  syncSkillsToFilesystem,
} from "../be/skill-sync";
import { getSkillUsageDetail, getSkillUsageSummary, SKILL_USAGE_WINDOWS } from "../be/skill-usage";
import {
  applyRemoteSkillContent,
  checkSkillFilesUpdate,
  checkSkillUpdate,
  prepareRemoteSkillSync,
  SkillWriteError,
  SYSTEM_DEFAULT_SKILL_LOCKED_MESSAGE,
  skillContentUpdates,
  withSkillWrite,
} from "../be/skill-write";
import { workerWritesRestricted } from "../be/worker-write-restriction";
import { fetchRemoteSkillFile } from "../github/skill-file";
import { can, type PermissionVerb, type RbacResource } from "../rbac";
import {
  AgentSkillSchema,
  type Skill,
  SkillFileSchema,
  SkillSchema,
  SkillWithInstallInfoSchema,
} from "../types";
import { getRequestAuth } from "../utils/request-auth-context";
import { refuseAgentTokenWithout, writePrincipal } from "./request-principal";
import { route } from "./route-def";
import { jsonError } from "./utils";

const skillFileBodySchema = z.object({
  content: z.string(),
  mimeType: z.string().optional(),
  isBinary: z.boolean().optional(),
  size: z.number().int().nonnegative().optional(),
});

const skillFileWithPathSchema = skillFileBodySchema.extend({
  path: z.string().min(1),
});

// ─── Response Schemas ────────────────────────────────────────────────────────

/** Bundled-file manifest entry — `SkillFile` minus the heavy `content` field. */
const skillFileManifestEntrySchema = SkillFileSchema.omit({ content: true });

const skillsListResponseSchema = z.object({
  skills: z.array(SkillSchema),
  total: z.number(),
});

const skillFileManifestResponseSchema = z.object({
  files: z.array(skillFileManifestEntrySchema),
  total: z.number(),
});

const bulkUpsertSkillFilesResponseSchema = z.object({
  files: z.array(SkillFileSchema),
  total: z.number(),
  skill: SkillSchema.nullable(),
});

const skillFileResponseSchema = z.object({ file: SkillFileSchema });

const skillFileWithSkillResponseSchema = z.object({
  file: SkillFileSchema,
  skill: SkillSchema.nullable(),
});

const deleteSkillFileResponseSchema = z.object({
  success: z.literal(true),
  skill: SkillSchema.nullable(),
});

const skillWrapperResponseSchema = z.object({ skill: SkillSchema });

const deleteSuccessResponseSchema = z.object({ success: z.literal(true) });

const installSkillResponseSchema = z.object({ agentSkill: AgentSkillSchema });

const uninstallSkillResponseSchema = z.object({ success: z.boolean() });

const syncRemoteResponseSchema = z.object({
  updated: z.number(),
  checked: z.number(),
  errors: z.array(z.string()),
});

const syncFilesystemResponseSchema = z.object({
  synced: z.number(),
  removed: z.number(),
  errors: z.array(z.string()),
  message: z.string(),
});

const agentSkillsListResponseSchema = z.object({
  skills: z.array(SkillWithInstallInfoSchema),
  total: z.number(),
  signature: z.string(),
});

/**
 * Boot payload for workers: every installed-and-enabled skill together with
 * the full content of its bundled files. Replaces the list call plus the
 * per-skill, per-file fan-out a worker used to make while booting.
 */
const agentSkillsBundleResponseSchema = z.object({
  skills: z.array(
    SkillWithInstallInfoSchema.extend({
      files: z.array(SkillFileSchema),
    }),
  ),
  total: z.number(),
  signature: z.string(),
});

const agentSkillsSignatureResponseSchema = z.object({
  hash: z.string(),
  count: z.number(),
  generatedAt: z.string(),
});

const skillUsageQuerySchema = z.object({
  window: z.enum(SKILL_USAGE_WINDOWS).optional(),
  /** Minutes east of UTC (`-new Date().getTimezoneOffset()`), so days are the viewer's local days. */
  tzOffset: z.coerce.number().int().min(-840).max(840).optional(),
});

const skillUsageDailyRowSchema = z.object({
  date: z.string().describe("Local day (YYYY-MM-DD) after applying tzOffset"),
  invocations: z.number(),
  skills: z.number(),
  tasks: z.number(),
});

const skillUsageCountRowSchema = z.object({ key: z.string(), invocations: z.number() });

const skillUsageSummaryResponseSchema = z.object({
  window: z.enum(SKILL_USAGE_WINDOWS),
  since: z.string().nullable(),
  trackingSince: z.string().nullable(),
  generatedAt: z.string(),
  totals: z.object({
    invocations: z.number(),
    distinctSkills: z.number(),
    distinctAgents: z.number(),
    distinctTasks: z.number(),
    unresolved: z.number(),
    tokens: z.number(),
  }),
  taskAdoption: z.object({
    tasks: z.number(),
    tasksWithSkill: z.number(),
    since: z.string().nullable(),
  }),
  daily: z.array(skillUsageDailyRowSchema),
  byHarness: z.array(skillUsageCountRowSchema),
  bySkill: z.array(
    z.object({
      skillId: z.string().nullable(),
      skillName: z.string(),
      invocations: z.number(),
      agents: z.number(),
      tokens: z.number(),
      lastInvokedAt: z.string(),
    }),
  ),
  agents: z.array(
    z.object({
      agentId: z.string(),
      agentName: z.string(),
      isLead: z.boolean(),
      installed: z.number(),
      installedUsed: z.number(),
      skillsUsed: z.number(),
      invocations: z.number(),
      lastInvokedAt: z.string().nullable(),
    }),
  ),
  unused: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      scope: z.string(),
      type: z.string(),
      systemDefault: z.boolean(),
      installedEverywhere: z.boolean(),
      installedAgents: z.number(),
      invocationCount: z.number(),
      lastInvokedAt: z.string().nullable(),
    }),
  ),
});

const skillUsageDetailResponseSchema = z.object({
  skillId: z.string(),
  window: z.enum(SKILL_USAGE_WINDOWS),
  since: z.string().nullable(),
  generatedAt: z.string(),
  totals: z.object({
    invocations: z.number(),
    distinctAgents: z.number(),
    distinctTasks: z.number(),
    tokens: z.number(),
  }),
  daily: z.array(skillUsageDailyRowSchema),
  byAgent: z.array(
    z.object({
      agentId: z.string(),
      agentName: z.string().nullable(),
      invocations: z.number(),
      lastInvokedAt: z.string(),
    }),
  ),
  byHarness: z.array(skillUsageCountRowSchema),
  byVia: z.array(skillUsageCountRowSchema),
  recent: z.array(
    z.object({
      id: z.string(),
      agentId: z.string().nullable(),
      agentName: z.string().nullable(),
      taskId: z.string().nullable(),
      taskTitle: z.string().nullable(),
      harness: z.string().nullable(),
      via: z.string().nullable(),
      skillVersion: z.number().nullable(),
      tokenCount: z.number().nullable(),
      createdAt: z.string(),
    }),
  ),
});

function decodeSkillFilePath(pathSegments: string[]): string {
  return pathSegments
    .slice(4)
    .map((segment) => decodeURIComponent(segment))
    .join("/");
}

// ─── Route Definitions ───────────────────────────────────────────────────────

const listSkillsRoute = route({
  method: "get",
  path: "/api/skills",
  pattern: ["api", "skills"],
  summary: "List skills with optional filters",
  description:
    "Returns skills WITHOUT the heavy `content` (full SKILL.md) by default — list views never render it. Pass `fields=full` to include `content` (e.g. for SDK consumers that read it from the list).",
  tags: ["Skills"],
  auth: { apiKey: true },
  query: z.object({
    type: z.string().optional(),
    scope: z.string().optional(),
    agentId: z.string().optional(),
    enabled: z.string().optional(),
    search: z.string().optional(),
    /** `full` restores the legacy shape (includes `content`); default is slim. */
    fields: z.enum(["full", "slim"]).optional(),
  }),
  responses: {
    200: { description: "Skill list", schema: skillsListResponseSchema },
  },
});

const skillUsageSummaryRoute = route({
  method: "get",
  path: "/api/skills/usage",
  pattern: ["api", "skills", "usage"],
  summary: "Swarm-wide skill usage and adoption",
  description:
    "Aggregates `skill_invocations` over a rolling window (7d, 30d or all; default 30d): totals, daily counts, per-harness and per-skill counts, task adoption, per-agent adoption, and installed skills with no use in the window.",
  tags: ["Skills"],
  auth: { apiKey: true },
  query: skillUsageQuerySchema,
  responses: {
    200: { description: "Skill usage summary", schema: skillUsageSummaryResponseSchema },
  },
});

const skillUsageDetailRoute = route({
  method: "get",
  path: "/api/skills/{id}/usage",
  pattern: ["api", "skills", null, "usage"],
  summary: "Usage of one skill",
  description:
    "Aggregates the skill's `skill_invocations` over a rolling window (7d, 30d or all; default 30d): totals, daily counts, breakdowns by agent, harness and load path, and the most recent invocations.",
  tags: ["Skills"],
  auth: { apiKey: true },
  params: z.object({ id: z.string() }),
  query: skillUsageQuerySchema,
  responses: {
    200: { description: "Skill usage", schema: skillUsageDetailResponseSchema },
    404: { description: "Skill not found" },
  },
});

const getSkillRoute = route({
  method: "get",
  path: "/api/skills/{id}",
  pattern: ["api", "skills", null],
  summary: "Get skill by ID",
  tags: ["Skills"],
  auth: { apiKey: true },
  params: z.object({ id: z.string() }),
  responses: {
    200: { description: "Skill details", schema: SkillSchema },
    404: { description: "Skill not found" },
  },
});

const listSkillFilesRoute = route({
  method: "get",
  path: "/api/skills/{id}/files",
  pattern: ["api", "skills", null, "files"],
  summary: "List bundled files for a skill",
  description: "Returns a manifest of bundled skill files without file content.",
  tags: ["Skills"],
  auth: { apiKey: true },
  params: z.object({ id: z.string() }),
  responses: {
    200: { description: "Skill file manifest", schema: skillFileManifestResponseSchema },
    404: { description: "Skill not found" },
  },
});

const bulkUpsertSkillFilesRoute = route({
  method: "post",
  path: "/api/skills/{id}/files",
  pattern: ["api", "skills", null, "files"],
  summary: "Bulk upsert bundled files for a skill",
  tags: ["Skills"],
  auth: { apiKey: true },
  rbac: { permission: "skill.update.any" },
  params: z.object({ id: z.string() }),
  body: z.object({
    files: z.array(skillFileWithPathSchema).max(100),
  }),
  responses: {
    403: { description: "Skill write forbidden" },
    200: { description: "Skill files upserted", schema: bulkUpsertSkillFilesResponseSchema },
    400: { description: "Validation error" },
    404: { description: "Skill not found" },
  },
});

const getSkillFileRoute = route({
  method: "get",
  path: "/api/skills/{id}/files/{path}",
  pattern: ["api", "skills", null, "files", null],
  exact: false,
  summary: "Get a bundled skill file",
  tags: ["Skills"],
  auth: { apiKey: true },
  params: z.object({ id: z.string(), path: z.string() }),
  responses: {
    200: { description: "Skill file", schema: skillFileResponseSchema },
    404: { description: "Skill or file not found" },
  },
});

const upsertSkillFileRoute = route({
  method: "put",
  path: "/api/skills/{id}/files/{path}",
  pattern: ["api", "skills", null, "files", null],
  exact: false,
  summary: "Upsert a bundled skill file",
  tags: ["Skills"],
  auth: { apiKey: true },
  rbac: { permission: "skill.update.any" },
  params: z.object({ id: z.string(), path: z.string() }),
  body: skillFileBodySchema,
  responses: {
    403: { description: "Skill write forbidden" },
    200: { description: "Skill file upserted", schema: skillFileWithSkillResponseSchema },
    400: { description: "Validation error" },
    404: { description: "Skill not found" },
  },
});

const deleteSkillFileRoute = route({
  method: "delete",
  path: "/api/skills/{id}/files/{path}",
  pattern: ["api", "skills", null, "files", null],
  exact: false,
  summary: "Delete a bundled skill file",
  tags: ["Skills"],
  auth: { apiKey: true },
  rbac: { permission: "skill.update.any" },
  params: z.object({ id: z.string(), path: z.string() }),
  responses: {
    403: { description: "Skill write forbidden" },
    200: { description: "Skill file deleted", schema: deleteSkillFileResponseSchema },
    404: { description: "Skill or file not found" },
  },
});

const createSkillRoute = route({
  method: "post",
  path: "/api/skills",
  pattern: ["api", "skills"],
  summary: "Create a new skill",
  tags: ["Skills"],
  auth: { apiKey: true },
  rbac: { permission: "skill.create.swarm" },
  body: z.object({
    content: z.string().min(1),
    type: z.string().optional(),
    scope: z.string().optional(),
    ownerAgentId: z.string().optional(),
    systemDefault: z.boolean().optional(),
  }),
  responses: {
    201: { description: "Skill created", schema: skillWrapperResponseSchema },
    400: { description: "Validation error" },
  },
});

const updateSkillRoute = route({
  method: "put",
  path: "/api/skills/{id}",
  pattern: ["api", "skills", null],
  summary: "Update a skill",
  tags: ["Skills"],
  auth: { apiKey: true },
  rbac: { permission: "skill.update.any" },
  params: z.object({ id: z.string() }),
  body: z.record(z.string(), z.unknown()),
  responses: {
    200: { description: "Skill updated", schema: skillWrapperResponseSchema },
    400: { description: "Validation error" },
    403: { description: "Skill write forbidden" },
    404: { description: "Skill not found" },
  },
});

const deleteSkillRoute = route({
  method: "delete",
  path: "/api/skills/{id}",
  pattern: ["api", "skills", null],
  summary: "Delete a skill",
  tags: ["Skills"],
  auth: { apiKey: true },
  rbac: { permission: "skill.delete.any" },
  params: z.object({ id: z.string() }),
  responses: {
    200: { description: "Skill deleted", schema: deleteSuccessResponseSchema },
    403: { description: "Skill deletion forbidden" },
    404: { description: "Skill not found" },
  },
});

const installSkillRoute = route({
  method: "post",
  path: "/api/skills/{id}/install",
  pattern: ["api", "skills", null, "install"],
  summary: "Install skill for an agent",
  tags: ["Skills"],
  auth: { apiKey: true },
  rbac: { permission: "skill.install.any" },
  params: z.object({ id: z.string() }),
  body: z.object({
    agentId: z.string(),
  }),
  responses: {
    200: { description: "Skill installed", schema: installSkillResponseSchema },
    404: { description: "Skill not found" },
  },
});

const uninstallSkillRoute = route({
  method: "delete",
  path: "/api/skills/{id}/install/{agentId}",
  pattern: ["api", "skills", null, "install", null],
  summary: "Uninstall skill for an agent",
  tags: ["Skills"],
  auth: { apiKey: true },
  rbac: { permission: "skill.uninstall.any" },
  params: z.object({ id: z.string(), agentId: z.string() }),
  responses: {
    200: { description: "Skill uninstalled", schema: uninstallSkillResponseSchema },
  },
});

const installRemoteRoute = route({
  method: "post",
  path: "/api/skills/install-remote",
  pattern: ["api", "skills", "install-remote"],
  summary: "Install a remote skill from GitHub",
  tags: ["Skills"],
  auth: { apiKey: true },
  rbac: { permission: "skill.install.global" },
  body: z.object({
    sourceRepo: z.string(),
    sourcePath: z.string().optional(),
    scope: z.string().optional(),
    isComplex: z.boolean().optional(),
  }),
  responses: {
    201: { description: "Remote skill installed", schema: skillWrapperResponseSchema },
    400: { description: "Fetch failed" },
  },
});

const syncRemoteRoute = route({
  method: "post",
  path: "/api/skills/sync-remote",
  pattern: ["api", "skills", "sync-remote"],
  summary: "Trigger remote skill sync",
  tags: ["Skills"],
  auth: { apiKey: true },
  rbac: { permission: "skill.update.any" },
  body: z.object({
    skillId: z.string().optional(),
    force: z.boolean().optional(),
  }),
  responses: {
    403: { description: "Skill write forbidden" },
    200: { description: "Sync results", schema: syncRemoteResponseSchema },
  },
});

const syncFilesystemRoute = route({
  method: "post",
  path: "/api/skills/sync-filesystem",
  pattern: ["api", "skills", "sync-filesystem"],
  summary: "Sync installed skills to agent filesystem",
  tags: ["Skills"],
  auth: { apiKey: true, agentId: true },
  rbac: { ungated: "self-scoped: syncs the caller's own agent FS" },
  responses: {
    200: { description: "Filesystem sync results", schema: syncFilesystemResponseSchema },
  },
});

const getAgentSkillsRoute = route({
  method: "get",
  path: "/api/agents/{id}/skills",
  pattern: ["api", "agents", null, "skills"],
  summary: "Get all skills installed for an agent",
  tags: ["Skills"],
  auth: { apiKey: true },
  params: z.object({ id: z.string() }),
  responses: {
    200: { description: "Agent skills list", schema: agentSkillsListResponseSchema },
  },
});

const getAgentSkillsSignatureRoute = route({
  method: "get",
  path: "/api/agents/{id}/skills/signature",
  pattern: ["api", "agents", null, "skills", "signature"],
  summary: "Compute a stable signature over an agent's installed skills",
  description:
    "Returns a sha256 hash over per-row mutation fields of the agent's active+enabled skill set. Workers poll this to detect skill changes cheaply without fetching the full list.",
  tags: ["Skills"],
  auth: { apiKey: true },
  params: z.object({ id: z.string() }),
  responses: {
    200: { description: "Skills signature", schema: agentSkillsSignatureResponseSchema },
  },
});

const getAgentSkillsBundleRoute = route({
  method: "get",
  path: "/api/agents/{id}/skills/bundle",
  pattern: ["api", "agents", null, "skills", "bundle"],
  summary: "Get an agent's installed skills together with their bundled files",
  description:
    "Single-request boot payload: every installed-and-enabled skill with the full content of its bundled files, plus the same signature the cheap probe returns. Lets a worker sync its local skill tree without an N+1 file fan-out.",
  tags: ["Skills"],
  auth: { apiKey: true },
  params: z.object({ id: z.string() }),
  responses: {
    200: { description: "Agent skills bundle", schema: agentSkillsBundleResponseSchema },
  },
});

// ─── Handler ─────────────────────────────────────────────────────────────────

/**
 * Skill write check for RESTRICT_WORKER_WRITES. It judges every agent caller, including
 * a worker that sends the shared key with its agent id. A user and the operator pass:
 * admission checks a user's role.
 */
async function refuseRestrictedSkillWrite(
  req: IncomingMessage,
  res: ServerResponse,
  agentId: string | undefined,
  verb: PermissionVerb,
  resource: RbacResource = { kind: "none" },
): Promise<boolean> {
  const error = await skillWriteDenial(req, agentId, verb, resource, true);
  if (!error) return false;
  jsonError(res, error, 403);
  return true;
}

async function skillWriteDenial(
  req: IncomingMessage,
  agentId: string | undefined,
  verb: PermissionVerb,
  resource: RbacResource = { kind: "none" },
  restricted = workerWritesRestricted(),
): Promise<string | null> {
  if (!restricted && getRequestAuth(req)?.kind !== "agent") return null;
  const principal = await writePrincipal(getRequestAuth(req), agentId, "anonymous-agent");
  if (principal.kind === "user" || principal.kind === "operator") return null;
  if (
    resource.kind === "agent" &&
    principal.kind === "agent" &&
    principal.agentId &&
    principal.agentId === resource.agentId
  )
    return null;
  const decision = can({ principal, verb, resource, source: "http" });
  if (decision.allow) return null;
  return restricted
    ? "Forbidden: this skill change requires the lead agent or the skill owner."
    : `Forbidden: ${decision.reason}`;
}

async function authorizeSkillWrite(
  req: IncomingMessage,
  agentId: string | undefined,
  skill: Skill,
  verb: PermissionVerb = "skill.update.any",
): Promise<void> {
  const error = await skillWriteDenial(req, agentId, verb, {
    kind: "owned",
    ownerAgentId: skill.ownerAgentId,
  });
  if (error) throw new SkillWriteError(error, 403);
}

function respondSkillWriteError(res: ServerResponse, error: unknown, fallback: string): void {
  if (error instanceof ManagedAssetError) throw error;
  jsonError(
    res,
    error instanceof Error ? error.message : fallback,
    error instanceof SkillWriteError ? error.status : 400,
  );
}

/**
 * The same check in both modes, for the call sites whose condition does not change:
 * the restricted check when RESTRICT_WORKER_WRITES is on, else the agent-token check.
 */
async function refuseSkillWrite(
  req: IncomingMessage,
  res: ServerResponse,
  agentId: string | undefined,
  verb: PermissionVerb,
  resource?: RbacResource,
): Promise<boolean> {
  return workerWritesRestricted()
    ? refuseRestrictedSkillWrite(req, res, agentId, verb, resource)
    : refuseAgentTokenWithout(req, res, verb, resource);
}

// Worker sync needs existing subscriptions even when an owner needs repair.
// Omit the optional metadata on conflict. Never label ambiguous skills as independent.
async function installedSkillsWithOwners<T extends { id: string }>(skills: T[]) {
  try {
    return await withManagedBy("skill", skills);
  } catch (error) {
    if (!(error instanceof ConflictingAssetOwnersError)) throw error;
    console.warn("[skills] Conflicting package owners. Worker sync omitted ownership metadata.");
    return skills;
  }
}

export async function handleSkills(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
  myAgentId: string | undefined,
): Promise<boolean> {
  // GET /api/agents/:id/skills/bundle (must come before the shorter patterns)
  if (getAgentSkillsBundleRoute.match(req.method, pathSegments)) {
    const parsed = await getAgentSkillsBundleRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const bundle = await buildSkillsBundle(
      () => getAgentSkills(parsed.params.id),
      (skillId) => getSkillFiles(skillId),
    );
    getAgentSkillsBundleRoute.respond(res, 200, {
      ...bundle,
      skills: await installedSkillsWithOwners(bundle.skills),
    });
    return true;
  }

  // GET /api/agents/:id/skills/signature (must come before the shorter pattern)
  if (getAgentSkillsSignatureRoute.match(req.method, pathSegments)) {
    const parsed = await getAgentSkillsSignatureRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const sig = await computeAgentSkillsSignature(parsed.params.id);
    getAgentSkillsSignatureRoute.respond(res, 200, {
      hash: sig.hash,
      count: sig.count,
      generatedAt: new Date().toISOString(),
    });
    return true;
  }

  // GET /api/agents/:id/skills (must be before /api/skills routes)
  if (getAgentSkillsRoute.match(req.method, pathSegments)) {
    const parsed = await getAgentSkillsRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const skills = await getAgentSkills(parsed.params.id);
    const signature = (await computeAgentSkillsSignature(parsed.params.id)).hash;
    getAgentSkillsRoute.respond(res, 200, {
      skills: await installedSkillsWithOwners(skills),
      total: skills.length,
      signature,
    });
    return true;
  }

  // POST /api/skills/install-remote (must be before /api/skills/:id)
  if (installRemoteRoute.match(req.method, pathSegments)) {
    const parsed = await installRemoteRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (await refuseSkillWrite(req, res, myAgentId, "skill.install.global")) return true;

    try {
      const branch = "main";
      const filePath = parsed.body.sourcePath ? `${parsed.body.sourcePath}/SKILL.md` : "SKILL.md";
      const rawUrl = `https://raw.githubusercontent.com/${parsed.body.sourceRepo}/${branch}/${filePath}`;

      let content = "";
      if (!parsed.body.isComplex) {
        const fetched = await fetchRemoteSkillFile(
          parsed.body.sourceRepo,
          branch,
          parsed.body.sourcePath,
        );
        if (!fetched.ok) {
          jsonError(res, `Failed to fetch SKILL.md: ${fetched.error}`, 400);
          return true;
        }
        content = fetched.content;
      }

      let name: string;
      let description: string;
      if (content) {
        const pm = parseSkillContent(content);
        name = pm.name;
        description = pm.description;
      } else {
        name = parsed.body.sourcePath?.split("/").pop() || parsed.body.sourceRepo;
        description = `Complex skill from ${parsed.body.sourceRepo}`;
      }

      const skill = await createSkill({
        name,
        description,
        content,
        type: "remote",
        scope: (parsed.body.scope as "global" | "swarm") ?? "global",
        sourceUrl: rawUrl,
        sourceRepo: parsed.body.sourceRepo,
        sourcePath: parsed.body.sourcePath,
        sourceBranch: branch,
        isComplex: parsed.body.isComplex ?? false,
        createdByAgentId: myAgentId ?? null,
        createdBy: await resolveHttpAuditUserId(req, myAgentId),
      });

      installRemoteRoute.respond(res, 201, { skill: await withAssetOwner("skill", skill) });
    } catch (err) {
      jsonError(res, err instanceof Error ? err.message : "Unknown error", 400);
    }
    return true;
  }

  // POST /api/skills/sync-remote
  if (syncRemoteRoute.match(req.method, pathSegments)) {
    const parsed = await syncRemoteRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    if (workerWritesRestricted()) {
      const target = parsed.body.skillId ? await getSkillById(parsed.body.skillId) : null;
      if (
        await refuseRestrictedSkillWrite(req, res, myAgentId, "skill.update.any", {
          kind: "owned",
          ownerAgentId: target?.ownerAgentId ?? null,
        })
      )
        return true;
    }
    let remoteSkills: Skill[];
    try {
      remoteSkills = parsed.body.skillId
        ? await (async () => {
            const s = await getSkillById(parsed.body.skillId!);
            if (!s) return [];
            const live = await prepareRemoteSkillSync(s.id, (skill) =>
              authorizeSkillWrite(req, myAgentId, skill),
            );
            return live.type === "remote" ? [live] : [];
          })()
        : await listSkills({ type: "remote" });

      // Check the whole selection before fetching or updating an independent skill.
      if (!parsed.body.skillId) {
        for (const skill of remoteSkills) {
          await prepareRemoteSkillSync(skill.id, (live) =>
            authorizeSkillWrite(req, myAgentId, live),
          );
        }
      }
    } catch (error) {
      respondSkillWriteError(res, error, "Failed to prepare remote sync");
      return true;
    }

    let updated = 0;
    const errors: string[] = [];
    const actor = await resolveHttpAuditActor(req, myAgentId);

    for (const skill of remoteSkills) {
      if (skill.isComplex || !skill.sourceRepo) continue;
      try {
        // Authorize before a fetch and again against the live row before the write.
        await authorizeSkillWrite(req, myAgentId, skill);
        const fetched = await fetchRemoteSkillFile(
          skill.sourceRepo,
          skill.sourceBranch,
          skill.sourcePath,
        );
        if (!fetched.ok) {
          errors.push(`${skill.name}: ${fetched.error}`);
          continue;
        }
        if (
          await applyRemoteSkillContent(skill, fetched.content, parsed.body.force, actor, (live) =>
            authorizeSkillWrite(req, myAgentId, live),
          )
        )
          updated++;
      } catch (err) {
        if (err instanceof ManagedAssetError) throw err;
        if (err instanceof SkillWriteError && err.status === 403) {
          jsonError(res, err.message, 403);
          return true;
        }
        errors.push(`${skill.name}: ${err instanceof Error ? err.message : "Unknown"}`);
      }
    }

    syncRemoteRoute.respond(res, 200, { updated, checked: remoteSkills.length, errors });
    return true;
  }

  // POST /api/skills/sync-filesystem
  if (syncFilesystemRoute.match(req.method, pathSegments)) {
    // This endpoint is called by the runner to sync skills to the filesystem
    const agentId = myAgentId;
    if (!agentId) {
      jsonError(res, "X-Agent-ID required", 400);
      return true;
    }

    const result = await syncSkillsToFilesystem(agentId);
    syncFilesystemRoute.respond(res, 200, {
      synced: result.synced,
      removed: result.removed,
      errors: result.errors,
      message: `Synced ${result.synced} skills, removed ${result.removed} stale entries`,
    });
    return true;
  }

  // POST /api/skills/:id/install
  if (installSkillRoute.match(req.method, pathSegments)) {
    const parsed = await installSkillRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const skill = await getSkillById(parsed.params.id);
    if (!skill) {
      jsonError(res, "Skill not found", 404);
      return true;
    }
    const installTarget = { kind: "agent", agentId: parsed.body.agentId } as const;
    if (
      workerWritesRestricted()
        ? await refuseRestrictedSkillWrite(req, res, myAgentId, "skill.install.any", installTarget)
        : parsed.body.agentId !== myAgentId &&
          (await refuseAgentTokenWithout(req, res, "skill.install.any", installTarget))
    ) {
      return true;
    }

    try {
      const agentSkill = await installSkill(parsed.body.agentId, parsed.params.id);
      installSkillRoute.respond(res, 200, { agentSkill });
    } catch (err) {
      jsonError(res, err instanceof Error ? err.message : "Install failed", 400);
    }
    return true;
  }

  // DELETE /api/skills/:id/install/:agentId
  if (uninstallSkillRoute.match(req.method, pathSegments)) {
    const parsed = await uninstallSkillRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const uninstallTarget = { kind: "agent", agentId: parsed.params.agentId } as const;
    if (
      workerWritesRestricted()
        ? await refuseRestrictedSkillWrite(
            req,
            res,
            myAgentId,
            "skill.uninstall.any",
            uninstallTarget,
          )
        : parsed.params.agentId !== myAgentId &&
          (await refuseAgentTokenWithout(req, res, "skill.uninstall.any", uninstallTarget))
    ) {
      return true;
    }

    const removed = await uninstallSkill(parsed.params.agentId, parsed.params.id);
    uninstallSkillRoute.respond(res, 200, { success: removed });
    return true;
  }

  // GET /api/skills/usage (must be before /api/skills/:id)
  if (skillUsageSummaryRoute.match(req.method, pathSegments)) {
    const parsed = await skillUsageSummaryRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const summary = await getSkillUsageSummary(
      parsed.query.window ?? "30d",
      parsed.query.tzOffset ?? 0,
    );
    skillUsageSummaryRoute.respond(res, 200, summary);
    return true;
  }

  // GET /api/skills/:id/usage
  if (skillUsageDetailRoute.match(req.method, pathSegments)) {
    const parsed = await skillUsageDetailRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const skill = await getSkillById(parsed.params.id);
    if (!skill) {
      jsonError(res, "Skill not found", 404);
      return true;
    }
    const detail = await getSkillUsageDetail(
      skill.id,
      parsed.query.window ?? "30d",
      parsed.query.tzOffset ?? 0,
    );
    skillUsageDetailRoute.respond(res, 200, detail);
    return true;
  }

  // GET /api/skills
  if (listSkillsRoute.match(req.method, pathSegments)) {
    const parsed = await listSkillsRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    // List responses default to slim (no `content`); `?fields=full` restores it.
    const includeContent = parsed.query.fields === "full";
    const skills = parsed.query.search
      ? await searchSkills(parsed.query.search, 20, includeContent)
      : await listSkills({
          type: parsed.query.type as "remote" | "personal" | undefined,
          scope: parsed.query.scope as "global" | "swarm" | "agent" | undefined,
          ownerAgentId: parsed.query.agentId,
          isEnabled:
            parsed.query.enabled !== undefined ? parsed.query.enabled === "true" : undefined,
          includeContent,
        });

    listSkillsRoute.respond(res, 200, {
      skills: await withManagedBy("skill", skills),
      total: skills.length,
    });
    return true;
  }

  // GET /api/skills/:id/files
  if (listSkillFilesRoute.match(req.method, pathSegments)) {
    const parsed = await listSkillFilesRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const skill = await getSkillById(parsed.params.id);
    if (!skill) {
      jsonError(res, "Skill not found", 404);
      return true;
    }

    const files = await listSkillFileManifest(parsed.params.id);
    listSkillFilesRoute.respond(res, 200, { files, total: files.length });
    return true;
  }

  // POST /api/skills/:id/files
  if (bulkUpsertSkillFilesRoute.match(req.method, pathSegments)) {
    const parsed = await bulkUpsertSkillFilesRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const actor = await resolveHttpAuditActor(req, myAgentId);
    try {
      const result = await withSkillWrite(
        parsed.params.id,
        (skill) => authorizeSkillWrite(req, myAgentId, skill),
        async (skill) => {
          if (skill.systemDefault)
            throw new SkillWriteError(SYSTEM_DEFAULT_SKILL_LOCKED_MESSAGE, 403);
          await checkSkillFilesUpdate(skill, parsed.body.files);
          const files = await upsertSkillFiles(skill.id, parsed.body.files);
          await setSkillUpdatedBy(skill.id, actor);
          return { files, skill: await getSkillById(skill.id) };
        },
      );
      bulkUpsertSkillFilesRoute.respond(res, 200, {
        files: result.files,
        total: result.files.length,
        skill: result.skill ? await withAssetOwner("skill", result.skill) : null,
      });
    } catch (err) {
      respondSkillWriteError(res, err, "Failed to upsert files");
    }
    return true;
  }

  // GET /api/skills/:id/files/:path
  if (getSkillFileRoute.match(req.method, pathSegments)) {
    const parsed = await getSkillFileRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const skill = await getSkillById(parsed.params.id);
    if (!skill) {
      jsonError(res, "Skill not found", 404);
      return true;
    }

    try {
      const file = await getSkillFile(parsed.params.id, decodeSkillFilePath(pathSegments));
      if (!file) {
        jsonError(res, "Skill file not found", 404);
        return true;
      }
      getSkillFileRoute.respond(res, 200, { file });
    } catch (err) {
      jsonError(res, err instanceof Error ? err.message : "Invalid file path", 400);
    }
    return true;
  }

  // PUT /api/skills/:id/files/:path
  if (upsertSkillFileRoute.match(req.method, pathSegments)) {
    const parsed = await upsertSkillFileRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const actor = await resolveHttpAuditActor(req, myAgentId);
    try {
      const result = await withSkillWrite(
        parsed.params.id,
        (skill) => authorizeSkillWrite(req, myAgentId, skill),
        async (skill) => {
          if (skill.systemDefault)
            throw new SkillWriteError(SYSTEM_DEFAULT_SKILL_LOCKED_MESSAGE, 403);
          const input = { path: decodeSkillFilePath(pathSegments), ...parsed.body };
          await checkSkillFilesUpdate(skill, [input]);
          const file = await upsertSkillFile(skill.id, input);
          await setSkillUpdatedBy(skill.id, actor);
          return { file, skill: await getSkillById(skill.id) };
        },
      );
      upsertSkillFileRoute.respond(res, 200, {
        file: result.file,
        skill: result.skill ? await withAssetOwner("skill", result.skill) : null,
      });
    } catch (err) {
      respondSkillWriteError(res, err, "Failed to upsert file");
    }
    return true;
  }

  // DELETE /api/skills/:id/files/:path
  if (deleteSkillFileRoute.match(req.method, pathSegments)) {
    const parsed = await deleteSkillFileRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const actor = await resolveHttpAuditActor(req, myAgentId);
    try {
      const skill = await withSkillWrite(
        parsed.params.id,
        (live) => authorizeSkillWrite(req, myAgentId, live),
        async (live) => {
          if (live.systemDefault)
            throw new SkillWriteError(SYSTEM_DEFAULT_SKILL_LOCKED_MESSAGE, 403);
          const path = decodeSkillFilePath(pathSegments);
          const file = await getSkillFile(live.id, path);
          await checkManagedWrite("skill", live.id, file ? ["files"] : []);
          if (!file || !(await deleteSkillFile(live.id, path))) {
            throw new SkillWriteError("Skill file not found", 404);
          }
          await setSkillUpdatedBy(live.id, actor);
          return getSkillById(live.id);
        },
      );
      deleteSkillFileRoute.respond(res, 200, {
        success: true,
        skill: skill ? await withAssetOwner("skill", skill) : null,
      });
    } catch (err) {
      respondSkillWriteError(res, err, "Invalid file path");
    }
    return true;
  }

  // GET /api/skills/:id
  if (getSkillRoute.match(req.method, pathSegments)) {
    const parsed = await getSkillRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const skill = await getSkillById(parsed.params.id);
    if (!skill) {
      jsonError(res, "Skill not found", 404);
      return true;
    }
    getSkillRoute.respond(res, 200, await withAssetOwner("skill", skill));
    return true;
  }

  // POST /api/skills
  if (createSkillRoute.match(req.method, pathSegments)) {
    const parsed = await createSkillRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (workerWritesRestricted()) {
      const { ownerAgentId, scope, systemDefault } = parsed.body;
      const selfScoped = ownerAgentId && (scope ?? "agent") === "agent" && !systemDefault;
      if (
        await refuseRestrictedSkillWrite(
          req,
          res,
          myAgentId,
          "skill.create.swarm",
          selfScoped ? { kind: "agent", agentId: ownerAgentId } : { kind: "none" },
        )
      )
        return true;
    } else if (
      ((parsed.body.scope ?? "agent") !== "agent" || parsed.body.systemDefault === true) &&
      (await refuseAgentTokenWithout(req, res, "skill.create.swarm"))
    ) {
      return true;
    }

    try {
      const pm = parseSkillContent(parsed.body.content);
      const skill = await createSkill({
        name: pm.name,
        description: pm.description,
        content: parsed.body.content,
        type: (parsed.body.type as "remote" | "personal") ?? "personal",
        scope: (parsed.body.scope as "global" | "swarm" | "agent") ?? "agent",
        ownerAgentId: parsed.body.ownerAgentId,
        allowedTools: pm.allowedTools,
        model: pm.model,
        effort: pm.effort,
        context: pm.context,
        agent: pm.agent,
        disableModelInvocation: pm.disableModelInvocation,
        userInvocable: pm.userInvocable,
        systemDefault: parsed.body.systemDefault,
        createdByAgentId: myAgentId ?? null,
        createdBy: await resolveHttpAuditUserId(req, myAgentId),
      });
      createSkillRoute.respond(res, 201, { skill: await withAssetOwner("skill", skill) });
    } catch (err) {
      jsonError(res, err instanceof Error ? err.message : "Create failed", 400);
    }
    return true;
  }

  // PUT /api/skills/:id
  if (updateSkillRoute.match(req.method, pathSegments)) {
    const parsed = await updateSkillRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const actor = await resolveHttpAuditActor(req, myAgentId);
    try {
      const skill = await withSkillWrite(
        parsed.params.id,
        (live) => authorizeSkillWrite(req, myAgentId, live),
        async (existing) => {
          const protectedFields = [
            "content",
            "name",
            "description",
            "type",
            "scope",
            "ownerAgentId",
            "sourceUrl",
            "sourceRepo",
            "sourcePath",
            "sourceBranch",
            "sourceHash",
            "isComplex",
            "allowedTools",
            "model",
            "effort",
            "context",
            "agent",
            "disableModelInvocation",
            "userInvocable",
            "systemDefault",
          ];
          const allowed = new Set([...protectedFields, "isEnabled"]);
          const unknown = Object.keys(parsed.body).find((key) => !allowed.has(key));
          if (unknown) throw new SkillWriteError(`Unknown skill update field: ${unknown}`, 400);
          if (workerWritesRestricted()) {
            const field = z.boolean().optional().safeParse(parsed.body.systemDefault);
            if (!field.success) {
              throw new SkillWriteError(
                `Validation error: systemDefault: ${field.error.issues[0]!.message}`,
                400,
              );
            }
          }
          const { scope, systemDefault, ownerAgentId } = parsed.body;
          if (
            (scope !== undefined && scope !== existing.scope && scope !== "agent") ||
            systemDefault === true ||
            (Object.hasOwn(parsed.body, "ownerAgentId") && ownerAgentId !== existing.ownerAgentId)
          ) {
            await authorizeSkillWrite(req, myAgentId, existing, "skill.promote.swarm");
          }
          if (
            existing.systemDefault &&
            protectedFields.some((field) => Object.hasOwn(parsed.body, field))
          ) {
            throw new SkillWriteError(SYSTEM_DEFAULT_SKILL_LOCKED_MESSAGE, 403);
          }
          const updates = { ...parsed.body } as Parameters<typeof updateSkill>[1];
          if (typeof updates.content === "string")
            Object.assign(updates, skillContentUpdates(updates.content));
          await checkSkillUpdate(existing, updates);
          return updateSkill(existing.id, {
            ...updates,
            updatedBy: actor.userId,
            updatedByAgentId: actor.agentId,
          });
        },
      );
      if (!skill) throw new SkillWriteError("Skill not found", 404);
      updateSkillRoute.respond(res, 200, { skill: await withAssetOwner("skill", skill) });
    } catch (err) {
      if (!(err instanceof SkillWriteError)) throw err;
      jsonError(res, err.message, err.status);
    }
    return true;
  }

  // DELETE /api/skills/:id
  if (deleteSkillRoute.match(req.method, pathSegments)) {
    const parsed = await deleteSkillRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    try {
      await withSkillWrite(
        parsed.params.id,
        (skill) => authorizeSkillWrite(req, myAgentId, skill, "skill.delete.any"),
        async (skill) => {
          if (skill.systemDefault)
            throw new SkillWriteError(SYSTEM_DEFAULT_SKILL_LOCKED_MESSAGE, 403);
          await checkManagedWrite("skill", skill.id, "delete");
          if (!(await deleteSkill(skill.id))) throw new SkillWriteError("Skill not found", 404);
        },
      );
      deleteSkillRoute.respond(res, 200, { success: true });
    } catch (err) {
      respondSkillWriteError(res, err, "Failed to delete skill");
    }
    return true;
  }

  return false;
}
