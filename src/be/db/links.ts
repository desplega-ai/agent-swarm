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
import { getCurrentRequestAuth } from "../../utils/request-auth-context";
import { scrubSecrets } from "../../utils/secret-scrubber";
import { getSwarmConfigs } from "../db";
import { getStorage } from "../storage";
import { githubCitationUrl } from "../task-citations";
import { registrationCredential } from "../worker-credentials";

const MAX_TEXT_LINKS = 50;

/** The writer of the links that the text of a task gives. */
export const REQUEST_RULE = "rule:request";

const VCS_RULE = "rule:task-vcs";
/**
 * The writer of a PR that an ACP task token or a script named. A task token may not spend the
 * swarm's VCS tokens, and it can start a script, so the poll in vcs-link-poll.ts does not read
 * these PRs.
 */
export const UNTRUSTED_VCS_RULE = "rule:task-vcs:untrusted";

const PAGE_ID_RE = /\b[0-9a-f]{32}\b/g;

export type TaskLink = {
  relation: Relation;
  to: ObjectRef;
  /** In place of the writer of the whole call. */
  writer?: string;
};

/** Store the links a task has, computed by `find`, under the rule that found them. */
export async function linkTask(
  taskId: string,
  writer: string,
  find: () => TaskLink[] | Promise<TaskLink[]>,
  createdBy: string | null = null,
): Promise<void> {
  try {
    // Nested inside a caller's transaction this is a SAVEPOINT: on Postgres a failed
    // statement aborts the whole transaction unless it ran inside one.
    await getStorage().transaction(async () => {
      const links = await find();
      if (links.length === 0) return;
      const createdAt = new Date().toISOString();
      await getStorage().repos.links.insertLinks(
        links.map(({ relation, to, writer: own }) => ({
          id: crypto.randomUUID(),
          fromKind: "task",
          fromRef: taskId,
          relation,
          toKind: to.kind,
          toRef: to.ref,
          toUrl: to.url ?? null,
          writer: own ?? writer,
          createdAt,
          created_by: createdBy,
        })),
      );
    });
  } catch (error) {
    console.error(`[links] ${writer} for task ${taskId} failed: ${scrubSecrets(String(error))}`);
  }
}

/** The PR or issue in the task's VCS columns. */
export async function linkTaskVcs(
  taskId: string,
  vcsUrl: string | null | undefined,
  parentTaskId: string | null,
) {
  if (!vcsUrl) return;
  await linkTask(taskId, VCS_RULE, async () => {
    const to = vcsRefOfUrl(vcsUrl);
    if (!to) return [];
    const link = { relation: "works-on" as const, to };
    // A child has the PR from its parent, whoever creates the child.
    const inherited =
      parentTaskId &&
      (await getStorage().repos.links.findEdge({
        fromKind: "task",
        fromRef: parentTaskId,
        relation: link.relation,
        toKind: to.kind,
        toRef: to.ref,
      }));
    const isTrusted = inherited ? inherited.writer !== UNTRUSTED_VCS_RULE : await isTrustedCaller();
    return [{ ...link, writer: isTrusted ? VCS_RULE : UNTRUSTED_VCS_RULE }];
  });
}

/** The server itself, a person, the shared key or a worker: not a task token, and no script. */
async function isTrustedCaller(): Promise<boolean> {
  const auth = getCurrentRequestAuth();
  if (auth?.kind !== "agent") return auth?.kind !== "guest";
  return (await registrationCredential(auth)) !== null;
}

/** Not the task itself, and a record that exists: `/workflows/new` is a form. */
async function isOther(taskId: string, { kind, ref }: ObjectRef): Promise<boolean> {
  if (kind === "pull-request" || kind === "issue" || kind === "file") return true;
  if (kind === "task" && ref === taskId) return false;
  return getStorage().repos.links.recordExists(kind, ref);
}

/** The things in `named` that exist and are not the task, as mentions. */
async function mentionsOf(taskId: string, named: ObjectRef[]): Promise<TaskLink[]> {
  if (named.length > MAX_TEXT_LINKS) {
    console.log(`[links] task ${taskId} names ${named.length} items; read ${MAX_TEXT_LINKS}`);
  }
  const mentions: TaskLink[] = [];
  // The cap comes first: each record of the swarm costs one lookup.
  for (const to of named.slice(0, MAX_TEXT_LINKS)) {
    if (await isOther(taskId, to)) mentions.push({ relation: "mentions", to });
  }
  return mentions;
}

/** PRs, issues and things in the dashboard that the task's final output names. */
export async function linkTaskOutput(taskId: string, output: string | null | undefined) {
  if (!output?.includes("://")) return;
  await linkTask(taskId, "rule:output", () => mentionsOf(taskId, objectRefsInText(output)));
}

/**
 * The same for the text of a new task, and the pages that it names by id. Not for a text that
 * the swarm wrote itself: a follow-up or a heartbeat repeats what other tasks already say.
 */
export async function linkTaskRequest(taskId: string, source: string, request: string) {
  if (source === "system") return;
  const pages = new Set<string>(request.match(PAGE_ID_RE));
  if (pages.size === 0 && !request.includes("://")) return;
  await linkTask(taskId, REQUEST_RULE, () => {
    const named = objectRefsInText(request);
    for (const { kind, ref } of named) if (kind === "page") pages.delete(ref);
    return mentionsOf(taskId, [
      ...named,
      ...[...pages].map((ref) => ({ kind: "page" as const, ref })),
    ]);
  });
}

export async function linkTaskAttachment(taskId: string, attachment: TaskAttachment) {
  await linkTask(taskId, "rule:attachment", async () => {
    const to = await attachmentTarget(attachment, driveLookup());
    // The server makes these rows from the output, so they only mention the PR.
    const generated = attachment.capabilities?.[SERVER_GENERATED_ATTACHMENT_CAPABILITY];
    return to ? [{ relation: generated ? "mentions" : "attached", to }] : [];
  });
}

/** The sources that the task's output cites now. A corrected source replaces the old one. */
export async function linkTaskCitations(taskId: string, agentId: string | null) {
  await linkTask(taskId, "rule:citation", async () => {
    const { links, tasks } = getStorage().repos;
    const citations = await tasks.listTaskCitations(taskId);
    await links.deleteTaskCitationLinks(taskId);
    const driveOf = driveLookup();
    const targets: ObjectRef[] = [];
    for (const citation of citations) {
      const to = await citationTarget(citation, agentId, driveOf);
      if (to) targets.push(to);
    }
    return targets.map((to) => ({ relation: "cites", to }));
  });
}

export async function citationTarget(
  { kind, ref }: { kind: string; ref: string },
  agentId: string | null,
  driveOf: DriveLookup,
): Promise<ObjectRef | null> {
  if (kind === "task" || kind === "memory" || kind === "page" || kind === "script-run") {
    return { kind, ref: scrubSecrets(ref) };
  }
  if (kind === "agent-fs") return fileOnDrive(await driveOf(agentId), ref);
  if (kind === "url") return objectRefFromUrl(ref);
  if (kind !== "github") return null;
  const url = githubCitationUrl(ref);
  const to = url ? objectRefFromUrl(url) : null;
  // `owner/repo#N` does not say if it is a PR. It is one when a task has a link to that PR.
  if (to?.kind !== "issue" || ref.includes("://")) return to;
  return (await getStorage().repos.links.hasTaskLinkTo("pull-request", to.ref))
    ? { ...to, kind: "pull-request", url: undefined }
    : to;
}

export async function attachmentTarget(
  attachment: Pick<
    TaskAttachment,
    "kind" | "url" | "pageId" | "path" | "orgId" | "driveId" | "agentId"
  >,
  driveOf: DriveLookup,
): Promise<ObjectRef | null> {
  if (attachment.kind === "url") return attachment.url ? objectRefFromUrl(attachment.url) : null;
  if (attachment.kind === "page") {
    return attachment.pageId ? { kind: "page", ref: attachment.pageId } : null;
  }
  if (attachment.kind !== "agent-fs" || !attachment.path) return null;
  return attachment.orgId && attachment.driveId
    ? fileRef(attachment.orgId, attachment.driveId, attachment.path)
    : fileOnDrive(await driveOf(attachment.agentId ?? null), attachment.path);
}

type Drive = { orgId: string; driveId: string } | null;
export type DriveLookup = (agentId: string | null) => Promise<Drive>;

export const fileOnDrive = (drive: Drive, path: string) =>
  drive && fileRef(drive.orgId, drive.driveId, path);

/** The agent's default agent-fs drive, else the swarm's. Reads each agent's setting once. */
export function driveLookup(): DriveLookup {
  const known = new Map<string | null, Promise<Drive>>();
  return (agentId) => {
    const drive = known.get(agentId) ?? defaultDrive(agentId);
    known.set(agentId, drive);
    return drive;
  };
}

async function defaultDrive(agentId: string | null): Promise<Drive> {
  const setting = async (key: string) => {
    const [own] = agentId ? await getSwarmConfigs({ scope: "agent", scopeId: agentId, key }) : [];
    const config = own ?? (await getSwarmConfigs({ scope: "global", key }))[0];
    return config?.value.trim() || process.env[key]?.trim();
  };
  const orgId = await setting("AGENT_FS_DEFAULT_ORG_ID");
  const driveId = await setting("AGENT_FS_DEFAULT_DRIVE_ID");
  return orgId && driveId ? { orgId, driveId } : null;
}
