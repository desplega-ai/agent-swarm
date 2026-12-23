/**
 * Writes `links`: which task made, changed, works on, attached or mentions an object.
 * A link is extra information: an error here is one log line, never the caller's error. Only a
 * Postgres conflict that the client retries reaches the caller, as a retry of its transaction.
 */
import {
  fileRef,
  type ObjectRef,
  objectRefFromUrl,
  objectRefsInText,
  type Relation,
} from "../../links/refs";
import { SERVER_GENERATED_ATTACHMENT_CAPABILITY, type TaskAttachment } from "../../types";
import { scrubSecrets } from "../../utils/secret-scrubber";
import { getSwarmConfigs } from "../db";
import { getStorage } from "../storage";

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
    const to = objectRefFromUrl(vcsUrl);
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

export async function attachmentTarget(
  attachment: Pick<TaskAttachment, "kind" | "url" | "pageId" | "path" | "orgId" | "driveId">,
): Promise<ObjectRef | null> {
  if (attachment.kind === "url") return attachment.url ? objectRefFromUrl(attachment.url) : null;
  if (attachment.kind === "page") {
    return attachment.pageId ? { kind: "page", ref: attachment.pageId } : null;
  }
  if (attachment.kind !== "agent-fs" || !attachment.path) return null;
  return attachment.orgId && attachment.driveId
    ? fileRef(attachment.orgId, attachment.driveId, attachment.path)
    : defaultDriveFile(attachment.path);
}

/** A file on the swarm's default agent-fs drive, or null when none is configured. */
async function defaultDriveFile(path: string): Promise<ObjectRef | null> {
  const orgId = await globalSetting("AGENT_FS_DEFAULT_ORG_ID");
  const driveId = await globalSetting("AGENT_FS_DEFAULT_DRIVE_ID");
  return orgId && driveId ? fileRef(orgId, driveId, path) : null;
}

async function globalSetting(key: string): Promise<string | undefined> {
  const [config] = await getSwarmConfigs({ scope: "global", key });
  return config?.value.trim() || process.env[key]?.trim();
}
