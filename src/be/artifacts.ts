import { z } from "zod";
import { parseAssetKey } from "../assets/key";
import { normalizeStoredKey } from "../fs/provider";
import type { TaskAttachment } from "../types";
import { isAzureDevOpsUrl, parseAzureDevOpsRepoUrl } from "../vcs/azure-devops";
import { forgejoOrigin, forgejoRepo } from "../vcs/forgejo";
import { getSessionGroupKey } from "./db/session-tree";
import { getStorage } from "./storage";

export const artifactQuery = z.object({
  q: z.string().trim().max(200).optional(),
  session: z.uuid().optional(),
  group: z.string().min(1).max(1024).optional(),
  project: z.string().min(1).max(1024).optional(),
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

const idSchema = z.uuid();
const projectSchema = z.object({ url: z.string(), name: z.string() });
const sessionSchema = z.object({ id: z.uuid(), title: z.string().nullable() });
const artifactSchema = z.object({
  id: z.uuid(),
  taskId: z.uuid(),
  agentId: z.string(),
  name: z.string(),
  mimeType: z.string().nullable(),
  sizeBytes: z.number().nullable(),
  createdAt: z.string(),
  session: sessionSchema,
  group: z.string().nullable(),
  project: projectSchema.nullable(),
  downloadable: z.boolean(),
});
export const artifactPage = z.object({
  items: z.array(artifactSchema),
  total: z.number(),
  groups: z.array(z.string()),
  projects: z.array(projectSchema),
  sessions: z.array(sessionSchema),
});

// Only integrations with a project identity. A GitHub repository, cwd or
// arbitrary group label isn't evidence of a project.
function projectFor(provider: string | null, repo: string | null) {
  if (!repo) return null;
  if (provider === "forgejo") {
    const name = forgejoRepo(repo);
    return name && name === process.env.FORGEJO_REPO && repo === `${forgejoOrigin()}/${name}`
      ? { name, url: repo }
      : null;
  }
  if (provider === "gitlab" && /^[\w-][\w.-]*(\/[\w-][\w.-]*)+$/.test(repo)) {
    const base = URL.parse(process.env.GITLAB_URL || "https://gitlab.com");
    if (base?.protocol === "https:") return { name: repo, url: `${base.origin}/${repo}` };
  }
  if (
    provider === "azure-devops" &&
    isAzureDevOpsUrl(repo) &&
    repo.startsWith("https://") &&
    repo.includes("/_git/")
  ) {
    const parts = parseAzureDevOpsRepoUrl(repo);
    if (parts && !/^\.{1,2}$/.test(parts.project))
      return { name: parts.project, url: `${parts.orgUrl}/${encodeURIComponent(parts.project)}` };
  }
  return null;
}

// Check the stored address, never an address supplied in a download request.
// A worker-volume pointer must not masquerade as a different task's upload.
export function safeAttachmentAddress(
  a: Pick<
    TaskAttachment,
    "path" | "providerKey" | "taskId" | "kind" | "providerId" | "orgId" | "driveId"
  >,
) {
  try {
    const key = normalizeStoredKey(a.providerKey ?? a.path ?? "");
    if (a.path && normalizeStoredKey(a.path) !== key) return false;
    if (a.kind === "agent-fs" && a.providerId && a.providerId !== "agent-fs") return false;
    if (Boolean(a.orgId) !== Boolean(a.driveId)) return false;
    if (a.providerId === "local-fs" && a.kind !== "shared-fs") return false;
    if ([a.orgId, a.driveId].some((id) => id != null && !/^[\w-]+$/.test(id))) return false;
    const parts = key.split("/").map(decodeURIComponent);
    if (parts.some((p) => p === "." || p === ".." || /[\\/\p{Cc}]|%[0-9a-f]{2}/iu.test(p)))
      return false;
    return parts[0] !== "tasks" || parts[1] === a.taskId;
  } catch {
    return false;
  }
}

const excluded =
  /^(?:\..*|config(?:\..*)?|(?:secrets?|credentials?|passwords?|tokens?|id_rsa|id_ed25519)(?:\..*)?|memory|private|cache|tmp|temp|node_modules|system|etc|proc|sys|dev|root|var|usr|__pycache__|.*\.(?:pem|key|p12|pfx|env|sqlite|db|lock|tmp)|(?:memory|soul|identity|agents|claude)\.md)$/i;
export function privatePath(value: string) {
  try {
    return value.split(/[\\/]/).some((part) => excluded.test(decodeURIComponent(part).trim()));
  } catch {
    return true;
  }
}

export async function listArtifacts(
  query: z.infer<typeof artifactQuery>,
  activeProvider: string,
  viewer?: { userId: string | null },
): Promise<z.infer<typeof artifactPage>> {
  const rows = await getStorage().repos.tasks.listArtifactRows(viewer);
  const groups = new Set<string>();
  const projects = new Map<string, z.infer<typeof projectSchema>>();
  const sessions = new Map<string, z.infer<typeof sessionSchema>>();
  const groupByRoot = new Map<string, string | null>();
  const items: z.infer<typeof artifactSchema>[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const row of rows) {
    const key = row.provider_key ?? row.path;
    if (![row.id, row.task_id, row.root_id].every((id) => idSchema.safeParse(id).success)) continue;
    if (
      !key ||
      !row.agent_id ||
      !row.name.trim() ||
      /^(?:input|user-upload|slack-file|intermediate|internal|private|cache|memory|config|secret|system|temp)(?:$|[\s:-])/i.test(
        row.intent?.trim() ?? "",
      )
    )
      continue;
    if (
      !safeAttachmentAddress({
        taskId: row.task_id,
        kind: row.kind as TaskAttachment["kind"],
        providerKey: key,
        path: row.path ?? undefined,
        providerId: row.provider_id ?? undefined,
        orgId: row.agent_fs_org_id ?? undefined,
        driveId: row.agent_fs_drive_id ?? undefined,
      })
    )
      continue;
    if (privatePath(key) || privatePath(row.name)) continue;
    const identity = JSON.stringify([
      row.task_id,
      row.provider_id ?? row.kind,
      row.agent_fs_org_id,
      row.agent_fs_drive_id,
      normalizeStoredKey(key),
    ]);
    if (seen.has(identity)) continue;
    seen.add(identity);
    const session = { id: row.root_id, title: row.root_title };
    sessions.set(session.id, session);
    if (!groupByRoot.has(session.id)) {
      const groupKey = await getSessionGroupKey({ id: session.id, key: row.root_key });
      groupByRoot.set(
        session.id,
        parseAssetKey(groupKey).relativeSegments.length ? groupKey : null,
      );
    }
    const group = groupByRoot.get(session.id) ?? null;
    if (group) groups.add(group);
    const project = projectFor(row.vcs_provider, row.vcs_repo);
    if (project) projects.set(project.url, project);
    if (
      (query.group && query.group !== (group ?? "none")) ||
      (query.project && query.project !== (project?.url ?? "none")) ||
      (query.session && query.session !== session.id) ||
      (query.q && !row.name.toLowerCase().includes(query.q.toLowerCase()))
    )
      continue;
    if (total++ < query.offset || items.length >= query.limit) continue;
    items.push({
      id: row.id,
      taskId: row.task_id,
      agentId: row.agent_id,
      name: row.name,
      mimeType: row.mime_type,
      sizeBytes: row.size_bytes,
      createdAt: row.created_at,
      session,
      group,
      project,
      downloadable:
        row.kind === "agent-fs"
          ? activeProvider === "agent-fs"
          : row.provider_id === "local-fs" && activeProvider === "local-fs",
    });
  }
  return {
    items,
    total,
    groups: [...groups].sort(),
    projects: [...projects.values()],
    sessions: [...sessions.values()],
  };
}
