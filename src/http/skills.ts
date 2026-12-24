import type { IncomingMessage, ServerResponse } from "node:http";
import { parseSkillContent } from "@desplega/extensions/skill-parser";
import { z } from "zod";
import { resolveHttpAuditActor, resolveHttpAuditUserId } from "../be/audit-user";
import {
  getAgentSkills,
  getSkillById,
  getSkillFile,
  getSkillFiles,
  listSkillFileManifest,
  listSkills,
  searchSkills,
} from "../be/db";
import { oneWithManagedBy, withManagedBy } from "../be/extensions/ownership";
import {
  assertCanCreateSkill,
  assertCanInstallRemoteSkill,
  assertCanSyncRemoteSkills,
  assertCanUpdateSkill,
  assertCanWriteSkillFiles,
  createSkillFor,
  deleteSkillFileFor,
  deleteSkillFor,
  installRemoteSkillFor,
  installSkillFor,
  type SkillUpdateData,
  syncRemoteSkillsFor,
  uninstallSkillFor,
  updateSkillFor,
  upsertSkillFileFor,
  upsertSkillFilesFor,
} from "../be/resources/skills";
import {
  buildSkillsBundle,
  computeAgentSkillsSignature,
  syncSkillsToFilesystem,
} from "../be/skill-sync";
import { getSkillUsageDetail, getSkillUsageSummary, SKILL_USAGE_WINDOWS } from "../be/skill-usage";
import { workerWritesRestricted } from "../be/worker-write-restriction";
import { fetchRemoteSkillFile } from "../github/skill-file";
import type { RbacPrincipal } from "../rbac";
import {
  AgentSkillSchema,
  ManagedBySchema,
  SkillFileSchema,
  SkillSchema,
  SkillWithInstallInfoSchema,
} from "../types";
import { getRequestAuth } from "../utils/request-auth-context";
import { resolvePrincipalFromAuth, writePrincipal } from "./request-principal";
import { route } from "./route-def";
import { jsonError, MANAGED_ASSET_CONFLICT, respondResourceError } from "./utils";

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

/** A skill read: `managedBy` names the extension that owns it. */
const SkillWithManagedBySchema = SkillSchema.extend({ managedBy: ManagedBySchema.optional() });

const skillsListResponseSchema = z.object({
  skills: z.array(SkillWithManagedBySchema),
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
    200: { description: "Skill details", schema: SkillWithManagedBySchema },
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
    200: { description: "Skill files upserted", schema: bulkUpsertSkillFilesResponseSchema },
    400: { description: "Validation error" },
    404: { description: "Skill not found" },
    409: { description: MANAGED_ASSET_CONFLICT },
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
    200: { description: "Skill file upserted", schema: skillFileWithSkillResponseSchema },
    400: { description: "Validation error" },
    404: { description: "Skill not found" },
    409: { description: MANAGED_ASSET_CONFLICT },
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
    200: { description: "Skill file deleted", schema: deleteSkillFileResponseSchema },
    404: { description: "Skill or file not found" },
    409: { description: MANAGED_ASSET_CONFLICT },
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
    200: {
      description: "Skill updated",
      schema: z.object({ skill: SkillWithManagedBySchema }),
    },
    403: { description: "System-managed skills cannot be edited" },
    404: { description: "Skill not found" },
    409: { description: MANAGED_ASSET_CONFLICT },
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
    403: { description: "System-managed skills cannot be deleted" },
    404: { description: "Skill not found" },
    409: { description: MANAGED_ASSET_CONFLICT },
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
 * The caller of a skill write. With RESTRICT_WORKER_WRITES on, every agent caller is
 * checked, including a worker that sends the shared key with its agent id. Off, only
 * an agent session token (aseph_) is checked: the shared key stays the operator even
 * with an X-Agent-ID, as before the checks moved to src/be/resources/skills.ts.
 */
async function skillWriter(
  req: IncomingMessage,
  myAgentId: string | undefined,
): Promise<RbacPrincipal> {
  const auth = getRequestAuth(req);
  if (workerWritesRestricted()) return writePrincipal(auth, myAgentId, "anonymous-agent");
  return (await resolvePrincipalFromAuth(auth, undefined)) ?? { kind: "operator" };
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
    getAgentSkillsBundleRoute.respond(res, 200, bundle);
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
    getAgentSkillsRoute.respond(res, 200, { skills, total: skills.length, signature });
    return true;
  }

  // POST /api/skills/install-remote (must be before /api/skills/:id)
  if (installRemoteRoute.match(req.method, pathSegments)) {
    const parsed = await installRemoteRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const writer = await skillWriter(req, myAgentId);
    try {
      assertCanInstallRemoteSkill(writer, "http");
    } catch (err) {
      if (respondResourceError(res, err)) return true;
      throw err;
    }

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

      const skill = await installRemoteSkillFor(
        writer,
        {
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
        },
        { source: "http" },
      );

      installRemoteRoute.respond(res, 201, { skill });
    } catch (err) {
      if (respondResourceError(res, err)) return true;
      jsonError(res, err instanceof Error ? err.message : "Unknown error", 400);
    }
    return true;
  }

  // POST /api/skills/sync-remote
  if (syncRemoteRoute.match(req.method, pathSegments)) {
    const parsed = await syncRemoteRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const writer = await skillWriter(req, myAgentId);
    const target = parsed.body.skillId ? await getSkillById(parsed.body.skillId) : null;
    try {
      assertCanSyncRemoteSkills(writer, target, "http");
    } catch (err) {
      if (respondResourceError(res, err)) return true;
      throw err;
    }
    const remoteSkills = parsed.body.skillId
      ? target && target.type === "remote"
        ? [target]
        : []
      : await listSkills({ type: "remote" });

    let updated = 0;
    const errors: string[] = [];
    // `edit` marks a content change, which counts as updated once it commits.
    const writes: { id: string; name: string; edit: boolean; changes: SkillUpdateData }[] = [];
    // A content change is attributed to the caller; a lastFetchedAt-only
    // touch is a fetch, not an edit, and leaves the audit pair alone.
    const actor = await resolveHttpAuditActor(req, myAgentId);

    for (const skill of remoteSkills) {
      if (skill.isComplex || !skill.sourceRepo) continue;
      try {
        const fetched = await fetchRemoteSkillFile(
          skill.sourceRepo,
          skill.sourceBranch,
          skill.sourcePath,
        );
        if (!fetched.ok) {
          errors.push(`${skill.name}: ${fetched.error}`);
          continue;
        }
        const newContent = fetched.content;
        const newHash = new Bun.CryptoHasher("sha256").update(newContent).digest("hex");
        const now = new Date().toISOString();

        if (parsed.body.force || newHash !== skill.sourceHash) {
          const pm = parseSkillContent(newContent);
          writes.push({
            id: skill.id,
            name: skill.name,
            edit: true,
            changes: {
              content: newContent,
              name: pm.name,
              description: pm.description,
              allowedTools: pm.allowedTools,
              model: pm.model,
              effort: pm.effort,
              context: pm.context,
              agent: pm.agent,
              disableModelInvocation: pm.disableModelInvocation,
              userInvocable: pm.userInvocable,
              sourceHash: newHash,
              lastFetchedAt: now,
              updatedBy: actor.userId,
              updatedByAgentId: actor.agentId,
            },
          });
        } else {
          // Content unchanged: still update lastFetchedAt
          writes.push({
            id: skill.id,
            name: skill.name,
            edit: false,
            changes: { lastFetchedAt: now },
          });
        }
      } catch (err) {
        errors.push(`${skill.name}: ${err instanceof Error ? err.message : "Unknown"}`);
      }
    }
    // The fetches stay outside the transaction: one operation writes what they returned.
    try {
      const { failed } = await syncRemoteSkillsFor(writer, parsed.body.skillId ?? null, writes, {
        source: "http",
      });
      for (const write of writes) {
        const failure = failed.find((f) => f.id === write.id);
        if (failure) errors.push(`${write.name}: ${failure.message}`);
        else if (write.edit) updated++;
      }
    } catch (err) {
      if (respondResourceError(res, err)) return true;
      throw err;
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

    const writer = await skillWriter(req, myAgentId);
    try {
      const agentSkill = await installSkillFor(writer, parsed.params.id, parsed.body.agentId, {
        source: "http",
      });
      installSkillRoute.respond(res, 200, { agentSkill });
    } catch (err) {
      if (respondResourceError(res, err)) return true;
      jsonError(res, err instanceof Error ? err.message : "Install failed", 400);
    }
    return true;
  }

  // DELETE /api/skills/:id/install/:agentId
  if (uninstallSkillRoute.match(req.method, pathSegments)) {
    const parsed = await uninstallSkillRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const writer = await skillWriter(req, myAgentId);
    try {
      const removed = await uninstallSkillFor(writer, parsed.params.id, parsed.params.agentId, {
        source: "http",
      });
      uninstallSkillRoute.respond(res, 200, { success: removed });
    } catch (err) {
      if (respondResourceError(res, err)) return true;
      throw err;
    }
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

    const writer = await skillWriter(req, myAgentId);
    try {
      const actor = await resolveHttpAuditActor(req, myAgentId);
      const { files, skill } = await upsertSkillFilesFor(
        writer,
        parsed.params.id,
        parsed.body.files,
        actor,
        { source: "http" },
      );
      bulkUpsertSkillFilesRoute.respond(res, 200, {
        files,
        total: files.length,
        skill,
      });
    } catch (err) {
      if (respondResourceError(res, err)) return true;
      jsonError(res, err instanceof Error ? err.message : "Failed to upsert files", 400);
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

    const existing = await getSkillById(parsed.params.id);
    if (!existing) {
      jsonError(res, "Skill not found", 404);
      return true;
    }
    const writer = await skillWriter(req, myAgentId);
    try {
      assertCanWriteSkillFiles(writer, existing, "http");
    } catch (err) {
      if (respondResourceError(res, err)) return true;
      throw err;
    }

    try {
      const actor = await resolveHttpAuditActor(req, myAgentId);
      const { file, skill } = await upsertSkillFileFor(
        writer,
        parsed.params.id,
        { path: decodeSkillFilePath(pathSegments), ...parsed.body },
        actor,
        { source: "http" },
      );
      upsertSkillFileRoute.respond(res, 200, { file, skill });
    } catch (err) {
      if (respondResourceError(res, err)) return true;
      jsonError(res, err instanceof Error ? err.message : "Failed to upsert file", 400);
    }
    return true;
  }

  // DELETE /api/skills/:id/files/:path
  if (deleteSkillFileRoute.match(req.method, pathSegments)) {
    const parsed = await deleteSkillFileRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const existing = await getSkillById(parsed.params.id);
    if (!existing) {
      jsonError(res, "Skill not found", 404);
      return true;
    }
    const writer = await skillWriter(req, myAgentId);
    try {
      assertCanWriteSkillFiles(writer, existing, "http");
    } catch (err) {
      if (respondResourceError(res, err)) return true;
      throw err;
    }

    try {
      const actor = await resolveHttpAuditActor(req, myAgentId);
      const skill = await deleteSkillFileFor(
        writer,
        parsed.params.id,
        decodeSkillFilePath(pathSegments),
        actor,
        { source: "http" },
      );
      deleteSkillFileRoute.respond(res, 200, { success: true, skill });
    } catch (err) {
      if (respondResourceError(res, err)) return true;
      jsonError(res, err instanceof Error ? err.message : "Invalid file path", 400);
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
    getSkillRoute.respond(res, 200, await oneWithManagedBy("skill", skill));
    return true;
  }

  // POST /api/skills
  if (createSkillRoute.match(req.method, pathSegments)) {
    const parsed = await createSkillRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const writer = await skillWriter(req, myAgentId);
    try {
      assertCanCreateSkill(writer, parsed.body, "http");
    } catch (err) {
      if (respondResourceError(res, err)) return true;
      throw err;
    }

    try {
      const pm = parseSkillContent(parsed.body.content);
      const skill = await createSkillFor(
        writer,
        {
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
        },
        { source: "http" },
      );
      createSkillRoute.respond(res, 201, { skill });
    } catch (err) {
      if (respondResourceError(res, err)) return true;
      jsonError(res, err instanceof Error ? err.message : "Create failed", 400);
    }
    return true;
  }

  // PUT /api/skills/:id
  if (updateSkillRoute.match(req.method, pathSegments)) {
    const parsed = await updateSkillRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    if (workerWritesRestricted()) {
      const field = z.boolean().optional().safeParse(parsed.body.systemDefault);
      if (!field.success) {
        jsonError(res, `Validation error: systemDefault: ${field.error.issues[0]!.message}`, 400);
        return true;
      }
    }

    const existing = await getSkillById(parsed.params.id);
    if (!existing) {
      jsonError(res, "Skill not found", 404);
      return true;
    }
    const writer = await skillWriter(req, myAgentId);
    try {
      assertCanUpdateSkill(writer, existing, parsed.body, "http");
    } catch (err) {
      if (respondResourceError(res, err)) return true;
      throw err;
    }

    const updates: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(parsed.body)) {
      updates[key] = value;
    }

    // If content is being updated, re-parse frontmatter
    if (typeof updates.content === "string") {
      const pm = parseSkillContent(updates.content as string);
      updates.name = pm.name;
      updates.description = pm.description;
      updates.allowedTools = pm.allowedTools;
      updates.model = pm.model;
      updates.effort = pm.effort;
      updates.context = pm.context;
      updates.agent = pm.agent;
      updates.disableModelInvocation = pm.disableModelInvocation;
      updates.userInvocable = pm.userInvocable;
    }
    const actor = await resolveHttpAuditActor(req, myAgentId);
    updates.updatedBy = actor.userId;
    updates.updatedByAgentId = actor.agentId;

    try {
      const skill = await updateSkillFor(writer, parsed.params.id, updates as SkillUpdateData, {
        source: "http",
      });
      updateSkillRoute.respond(res, 200, { skill: await oneWithManagedBy("skill", skill) });
    } catch (err) {
      if (respondResourceError(res, err)) return true;
      throw err;
    }
    return true;
  }

  // DELETE /api/skills/:id
  if (deleteSkillRoute.match(req.method, pathSegments)) {
    const parsed = await deleteSkillRoute.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;

    const writer = await skillWriter(req, myAgentId);
    try {
      await deleteSkillFor(writer, parsed.params.id, { source: "http" });
      deleteSkillRoute.respond(res, 200, { success: true });
    } catch (err) {
      if (respondResourceError(res, err)) return true;
      throw err;
    }
    return true;
  }

  return false;
}
