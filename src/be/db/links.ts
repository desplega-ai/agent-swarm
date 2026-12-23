/**
 * Writes `links`: which task made, changed, works on, attached, cites or mentions an object.
 * A link is extra information: an error here is one log line, never the caller's error. Only a
 * Postgres conflict that the client retries reaches the caller, as a retry of its transaction.
 */
import {
  fileRef,
  type ObjectRef,
  objectRefFromUrl,
  objectRefsInText,
  type Relation,
  vcsRefOfUrl,
} from "../../links/refs";
import { SERVER_GENERATED_ATTACHMENT_CAPABILITY, type TaskAttachment } from "../../types";
import { scrubSecrets } from "../../utils/secret-scrubber";
import { getResolvedConfig } from "../db";
import { getStorage } from "../storage";
import { githubCitationUrl } from "../task-citations";

const MAX_OUTPUT_LINKS = 50;

export type TaskLink = { relation: Relation; to: ObjectRef };

/** Store the links a task has, computed by `find`, under the rule that found them. */
export async function linkTask(
  taskId: string,
  writer: string,
  find: () => TaskLink[] | Promise<TaskLink[]>,
): Promise<void> {
  try {
    // Nested inside a caller's transaction this is a SAVEPOINT: on Postgres a failed
    // statement aborts the whole transaction unless it ran inside one.
    await getStorage().transaction(async () => {
      const links = await find();
      if (links.length === 0) return;
      const createdAt = new Date().toISOString();
      await getStorage().repos.links.insertLinks(
        links.map(({ relation, to }) => ({
          id: crypto.randomUUID(),
          fromKind: "task",
          fromRef: taskId,
          relation,
          toKind: to.kind,
          toRef: to.ref,
          toUrl: to.url ?? null,
          writer,
          createdAt,
        })),
      );
    });
  } catch (error) {
    console.error(`[links] ${writer} for task ${taskId} failed: ${scrubSecrets(String(error))}`);
  }
}

/** The PR or issue in the task's VCS columns. */
export async function linkTaskVcs(taskId: string, vcsUrl: string | null | undefined) {
  if (!vcsUrl) return;
  await linkTask(taskId, "rule:task-vcs", () => {
    const to = vcsRefOfUrl(vcsUrl);
    return to ? [{ relation: "works-on", to }] : [];
  });
}

/** PRs and issues that the task's final output names. */
export async function linkTaskOutput(taskId: string, output: string | null | undefined) {
  if (!output?.includes("://")) return;
  await linkTask(taskId, "rule:output", () => {
    const refs = objectRefsInText(output);
    if (refs.length > MAX_OUTPUT_LINKS) {
      console.log(`[links] task ${taskId} names ${refs.length} items; kept ${MAX_OUTPUT_LINKS}`);
    }
    return refs.slice(0, MAX_OUTPUT_LINKS).map((to) => ({ relation: "mentions", to }));
  });
}

export async function linkTaskAttachment(taskId: string, attachment: TaskAttachment) {
  await linkTask(taskId, "rule:attachment", async () => {
    const to = await attachmentTarget(attachment);
    // The server makes these rows from the output, so they only mention the PR.
    const generated = attachment.capabilities?.[SERVER_GENERATED_ATTACHMENT_CAPABILITY];
    return to ? [{ relation: generated ? "mentions" : "attached", to }] : [];
  });
}

/** The sources of a claim in the task's output. */
export async function linkTaskCitations(
  taskId: string,
  agentId: string | null,
  citations: Citation[],
) {
  if (citations.length === 0) return;
  await linkTask(taskId, "rule:citation", async () => {
    const targets = await Promise.all(citations.map((entry) => citationTarget(entry, agentId)));
    return targets.filter((to) => to !== null).map((to) => ({ relation: "cites", to }));
  });
}

type Citation = { kind: string; ref: string };

export async function citationTarget(
  { kind, ref }: Citation,
  agentId: string | null,
): Promise<ObjectRef | null> {
  if (kind === "task" || kind === "memory" || kind === "page" || kind === "script-run") {
    return { kind, ref: scrubSecrets(ref) };
  }
  if (kind === "agent-fs") return defaultDriveFile(ref, agentId);
  if (kind === "url") return objectRefFromUrl(ref);
  if (kind !== "github") return null;
  const url = githubCitationUrl(ref);
  const to = url ? objectRefFromUrl(url) : null;
  // `owner/repo#N` does not say if it is a PR. It is one when a task already worked on it.
  if (to?.kind !== "issue" || ref.includes("://")) return to;
  const known = await getStorage().repos.links.listLinksTo("pull-request", to.ref);
  return known.length > 0 ? { ...to, kind: "pull-request", url: undefined } : to;
}

export async function attachmentTarget(
  attachment: Pick<
    TaskAttachment,
    "kind" | "url" | "pageId" | "path" | "orgId" | "driveId" | "agentId"
  >,
): Promise<ObjectRef | null> {
  if (attachment.kind === "url") return attachment.url ? objectRefFromUrl(attachment.url) : null;
  if (attachment.kind === "page") {
    return attachment.pageId ? { kind: "page", ref: attachment.pageId } : null;
  }
  if (attachment.kind !== "agent-fs" || !attachment.path) return null;
  return attachment.orgId && attachment.driveId
    ? fileRef(attachment.orgId, attachment.driveId, attachment.path)
    : defaultDriveFile(attachment.path, attachment.agentId ?? null);
}

/** A file on the agent's default agent-fs drive, else the swarm's. Null when none is set. */
async function defaultDriveFile(path: string, agentId: string | null): Promise<ObjectRef | null> {
  const configs = await getResolvedConfig(agentId ?? undefined);
  const setting = (key: string) =>
    configs.find((config) => config.key === key)?.value.trim() || process.env[key]?.trim();
  const orgId = setting("AGENT_FS_DEFAULT_ORG_ID");
  const driveId = setting("AGENT_FS_DEFAULT_DRIVE_ID");
  return orgId && driveId ? fileRef(orgId, driveId, path) : null;
}
