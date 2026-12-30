import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { createSwarmRepo, deleteSwarmRepo, getSwarmRepoById, getSwarmRepos } from "../be/db";
import { execConfigRefusal, updateSwarmRepoChecked } from "../be/repo-checked-update";
import { clonePathRefusal, defaultClonePath } from "../be/repo-clone-path";
import { changesMergePolicy } from "../be/repo-merge-policy";
import { can } from "../rbac";
import { emitIntegrationConnected } from "../telemetry";
import { RepoGuidelinesInputSchema, RepoHooksSchema, SwarmRepoSchema } from "../types";
import { getRequestAuth } from "../utils/request-auth-context";
import { agentFirstPrincipal, refuseAgentTokenWithout } from "./request-principal";
import { route } from "./route-def";
import { json, jsonError } from "./utils";

// ─── Route Definitions ───────────────────────────────────────────────────────

/** Workers pass `url`, `clonePath` and `defaultBranch` to git as arguments, so none may read as an option. */
const notOptionLike = (schema: z.ZodString, field: string) =>
  schema.refine((value) => !value.startsWith("-"), `${field} must not start with "-"`);

const getRepo = route({
  method: "get",
  path: "/api/repos/{id}",
  pattern: ["api", "repos", null],
  summary: "Get a repo by ID",
  tags: ["Repos"],
  params: z.object({ id: z.string().uuid() }),
  responses: {
    200: { description: "Repo details", schema: SwarmRepoSchema },
    404: { description: "Repo not found", schema: z.object({ error: z.string() }) },
  },
});

const listRepos = route({
  method: "get",
  path: "/api/repos",
  pattern: ["api", "repos"],
  summary: "List repos with optional filters",
  tags: ["Repos"],
  query: z.object({
    autoClone: z
      .enum(["true", "false"])
      .optional()
      .transform((v) => (v === undefined ? undefined : v === "true")),
    name: z.string().optional(),
  }),
  responses: {
    200: { description: "List of repos", schema: z.object({ repos: z.array(SwarmRepoSchema) }) },
  },
});

const createRepo = route({
  method: "post",
  path: "/api/repos",
  pattern: ["api", "repos"],
  summary: "Create a new repo",
  tags: ["Repos"],
  body: z.object({
    url: notOptionLike(z.string().min(1), "url"),
    name: z.string().min(1),
    clonePath: notOptionLike(z.string(), "clonePath").optional(),
    defaultBranch: notOptionLike(z.string(), "defaultBranch").optional(),
    autoClone: z.boolean().optional(),
    hooks: RepoHooksSchema.optional(),
    guidelines: RepoGuidelinesInputSchema.nullable().optional(),
  }),
  responses: {
    201: { description: "Repo created", schema: SwarmRepoSchema },
    400: { description: "Validation error", schema: z.object({ error: z.string() }) },
    403: {
      description:
        "Only the lead, the operator or a user can turn allowMerge on or set a mergePolicy. A person needs admin to create a repo, and an agent needs the lead to enable hooks or to use a clonePath that is not a folder directly under /workspace/personal/repos",
      schema: z.object({ error: z.string() }),
    },
    409: { description: "Duplicate repo", schema: z.object({ error: z.string() }) },
  },
  rbac: { permission: "repo.merge-policy.write" },
});

const updateRepo = route({
  method: "put",
  path: "/api/repos/{id}",
  pattern: ["api", "repos", null],
  summary: "Update a repo",
  tags: ["Repos"],
  params: z.object({ id: z.string().uuid() }),
  body: z.object({
    url: notOptionLike(z.string(), "url").optional(),
    name: z.string().optional(),
    clonePath: notOptionLike(z.string(), "clonePath").optional(),
    defaultBranch: notOptionLike(z.string(), "defaultBranch").optional(),
    autoClone: z.boolean().optional(),
    hooks: RepoHooksSchema.nullable().optional(),
    guidelines: RepoGuidelinesInputSchema.nullable().optional(),
  }),
  responses: {
    200: { description: "Repo updated", schema: SwarmRepoSchema },
    403: {
      description:
        "Only the lead, the operator or a user can change allowMerge or mergePolicy. A url, clonePath or hooks change needs the lead, the operator or an admin",
      schema: z.object({ error: z.string() }),
    },
    404: { description: "Repo not found", schema: z.object({ error: z.string() }) },
    409: { description: "Duplicate repo", schema: z.object({ error: z.string() }) },
  },
  // `url`, `clonePath` and `hooks` changes gate on `repo.exec-config.write` instead; the
  // handler decides per changed field inside the update transaction.
  rbac: { permission: "repo.merge-policy.write", alsoAdmits: ["repo.exec-config.write"] },
});

const deleteRepo = route({
  method: "delete",
  path: "/api/repos/{id}",
  pattern: ["api", "repos", null],
  summary: "Delete a repo",
  tags: ["Repos"],
  params: z.object({ id: z.string().uuid() }),
  responses: {
    200: { description: "Repo deleted", schema: z.object({ success: z.boolean() }) },
    404: { description: "Repo not found", schema: z.object({ error: z.string() }) },
  },
  rbac: { permission: "repo.delete" },
});

// ─── Handler ─────────────────────────────────────────────────────────────────

/** The refusal text when the caller may not change the merge policy, or null when they may. */
async function allowMergeRefusal(
  req: IncomingMessage,
  myAgentId: string | undefined,
): Promise<string | null> {
  const decision = can({
    principal: await agentFirstPrincipal(req, myAgentId),
    verb: "repo.merge-policy.write",
    resource: { kind: "none" },
    source: "http",
  });
  return decision.allow ? null : `Forbidden: ${decision.reason}`;
}

export async function handleRepos(
  req: IncomingMessage,
  res: ServerResponse,
  pathSegments: string[],
  queryParams: URLSearchParams,
  myAgentId: string | undefined,
): Promise<boolean> {
  if (getRepo.match(req.method, pathSegments)) {
    const parsed = await getRepo.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const repo = await getSwarmRepoById(parsed.params.id);
    if (!repo) {
      jsonError(res, "Repo not found", 404);
      return true;
    }
    json(res, repo);
    return true;
  }

  if (listRepos.match(req.method, pathSegments)) {
    const parsed = await listRepos.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    const filters: { autoClone?: boolean; name?: string } = {};
    if (parsed.query.autoClone !== undefined) filters.autoClone = parsed.query.autoClone;
    if (parsed.query.name) filters.name = parsed.query.name;
    const repos = await getSwarmRepos(Object.keys(filters).length > 0 ? filters : undefined);
    json(res, { repos });
    return true;
  }

  if (createRepo.match(req.method, pathSegments)) {
    const parsed = await createRepo.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (changesMergePolicy(null, parsed.body.guidelines)) {
      const refusal = await allowMergeRefusal(req, myAgentId);
      if (refusal) {
        jsonError(res, refusal, 403);
        return true;
      }
    }
    // A non-lead agent token may create a repo, but not one with hooks enabled: an explicit
    // `hooks: { enabled: true }` is refused and an omitted `hooks` stores it disabled. A
    // person always sets the url and the clone path here, so a person needs the exec verb.
    const auth = getRequestAuth(req);
    const execRefusal = await execConfigRefusal(auth, "http");
    if (execRefusal && (parsed.body.hooks?.enabled === true || auth?.kind === "user")) {
      jsonError(res, execRefusal, 403);
      return true;
    }
    const clonePath = parsed.body.clonePath || defaultClonePath(parsed.body.name);
    // Every worker clones into this path at boot, so the same callers get only a plain folder
    // under the repos root. The default path is checked too, because it contains the name.
    const pathRefusal = execRefusal ? clonePathRefusal(clonePath, await getSwarmRepos()) : null;
    if (pathRefusal) {
      jsonError(res, pathRefusal, 403);
      return true;
    }
    try {
      const repo = await createSwarmRepo({
        url: parsed.body.url,
        name: parsed.body.name,
        clonePath,
        defaultBranch: parsed.body.defaultBranch,
        autoClone: parsed.body.autoClone,
        hooks: parsed.body.hooks ?? (execRefusal ? { enabled: false } : undefined),
        guidelines: parsed.body.guidelines,
      });
      try {
        emitIntegrationConnected("code_repo", repo.url, (await getSwarmRepos()).length === 1);
      } catch {
        // Telemetry must never break repo creation.
      }
      json(res, repo, 201);
    } catch (error) {
      const msg = (error as Error).message;
      if (msg.includes("UNIQUE constraint")) {
        jsonError(res, "Repo with that url, name, or clonePath already exists", 409);
      } else {
        jsonError(res, "Failed to create repo", 500);
      }
    }
    return true;
  }

  if (updateRepo.match(req.method, pathSegments)) {
    const parsed = await updateRepo.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    try {
      // The comparison with the stored merge policy, the decision and the write share one
      // transaction, so a stale edit cannot overwrite a merge-policy change committed after it.
      const result = await updateSwarmRepoChecked(
        parsed.params.id,
        {
          url: parsed.body.url,
          name: parsed.body.name,
          clonePath: parsed.body.clonePath,
          defaultBranch: parsed.body.defaultBranch,
          autoClone: parsed.body.autoClone,
          hooks: parsed.body.hooks,
          guidelines: parsed.body.guidelines,
        },
        () => allowMergeRefusal(req, myAgentId),
        () => execConfigRefusal(getRequestAuth(req), "http"),
      );
      if (result.kind === "refused") {
        jsonError(res, result.refusal, 403);
        return true;
      }
      if (result.kind === "not-found") {
        jsonError(res, "Repo not found", 404);
        return true;
      }
      json(res, result.repo);
    } catch (error) {
      const msg = (error as Error).message;
      if (msg.includes("UNIQUE constraint")) {
        jsonError(res, "Repo with that url, name, or clonePath already exists", 409);
      } else {
        jsonError(res, "Failed to update repo", 500);
      }
    }
    return true;
  }

  if (deleteRepo.match(req.method, pathSegments)) {
    const parsed = await deleteRepo.parse(req, res, pathSegments, queryParams);
    if (!parsed) return true;
    if (await refuseAgentTokenWithout(req, res, "repo.delete")) return true;
    const deleted = await deleteSwarmRepo(parsed.params.id);
    if (!deleted) {
      jsonError(res, "Repo not found", 404);
      return true;
    }
    json(res, { success: true });
    return true;
  }

  return false;
}
