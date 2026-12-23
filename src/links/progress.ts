/** What `store-progress` does with links, after its own write has committed. */

import type { LinkRow } from "@desplega/storage";
import { resolveCallerTask, resolveTaskAuditUserId } from "../be/audit-user";
import { getAgentById, getKv, upsertKv } from "../be/db";
import { linkTask, linkTaskCitations, REQUEST_RULE } from "../be/db/links";
import { getStorage } from "../be/storage";
import { isExtensionAgentId } from "../extensions/dispatcher";
import { scrubSecrets } from "../utils/secret-scrubber";
import { LINK_END_HELP, LinkEndError, LinkEndSchema, label, resolveEnd } from "./ends";
import type { ObjectRef } from "./refs";

const MAX_LISTED = 10;
const MAX_ABOUT = 10;

export type ProgressLinks = {
  linked?: { total: number; links: string[] };
  aboutRejected?: string[];
  nothingLinked?: boolean;
};

/**
 * Links the task to `about` and to its sources, and says what is linked. Extra information for
 * the agent: an error is one log line and never the tool's error.
 */
export async function linkProgress(call: {
  taskId: string;
  agentId: string;
  auditSourceTaskId: string | undefined;
  /** Unchecked input: `linkAbout` reports each bad entry. */
  about: unknown;
  hasCitations: boolean;
  completed: boolean;
  /** An update of a live task that a person asked for. */
  mayNudge: boolean;
}): Promise<ProgressLinks> {
  const { taskId, agentId } = call;
  const about = call.about === undefined ? [] : [call.about].flat();
  const answer: ProgressLinks = {};
  if (about.length === 0 && !call.hasCitations && !call.completed && !call.mayNudge) return answer;
  try {
    // A lead may update another agent's task, but only its own agent says what it is about.
    const isOwner = (await resolveCallerTask(taskId, agentId)) !== null;
    if (about.length > 0) {
      const rejected = await linkAbout(call, about, isOwner);
      if (rejected.length > 0) answer.aboutRejected = rejected;
    }
    // After the completion, so a PR that the output names is known by then.
    if (call.hasCitations && isOwner) await linkTaskCitations(taskId, agentId);
    if (call.completed && isOwner) {
      // Its own agent only: a link can name a memory that is private to that agent.
      const links = await getStorage().repos.links.listLinksFrom("task", taskId);
      if (links.length > 0) answer.linked = summary(links);
    } else if (call.mayNudge && isOwner && about.length === 0 && (await isFirstUpdate(taskId))) {
      const links = await getStorage().repos.links.listLinksFrom("task", taskId);
      // What the request names is no answer yet: "reply to Acme about <PR>" is also about Acme.
      if (links.every((row) => row.writer === REQUEST_RULE)) answer.nothingLinked = true;
    }
  } catch (error) {
    logFailure(taskId, error);
  }
  return answer;
}

const logFailure = (taskId: string, error: unknown) =>
  console.error(`[links] progress of task ${taskId} failed: ${scrubSecrets(String(error))}`);

const summary = (links: LinkRow[]) => ({
  total: links.length,
  links: links
    .slice(0, MAX_LISTED)
    .map((row) => `${row.relation} ${row.toKind} ${row.toUrl ?? row.toRef}`),
});

const NUDGE_NAMESPACE = "links:first-update";
const NUDGE_TTL_MS = 30 * 24 * 60 * 60_000;

/**
 * True once per task. The worker writes `agent_tasks.progress` itself before the agent's first
 * call, so that column cannot tell.
 */
async function isFirstUpdate(taskId: string): Promise<boolean> {
  if (await getKv(NUDGE_NAMESPACE, taskId)) return false;
  await upsertKv({
    namespace: NUDGE_NAMESPACE,
    key: taskId,
    value: 1,
    valueType: "integer",
    expiresAt: Date.now() + NUDGE_TTL_MS,
  });
  return true;
}

/** Links the good entries and returns why each other entry was not linked. */
async function linkAbout(
  call: { taskId: string; agentId: string; auditSourceTaskId: string | undefined },
  about: unknown[],
  isOwner: boolean,
): Promise<string[]> {
  // The same rule as link-add: no extension writes links, also through its own agent.
  if (isExtensionAgentId(call.agentId)) return ["Extensions cannot use links."];
  const agent = await getAgentById(call.agentId);
  if (!isOwner || !agent) return ["Only the agent of the task can say what it is about."];
  const rejected: string[] = [];
  const found: ObjectRef[] = [];
  for (const entry of about.slice(0, MAX_ABOUT)) {
    try {
      const end = LinkEndSchema.safeParse(typeof entry === "string" ? { url: entry } : entry);
      if (!end.success) {
        throw new LinkEndError(`Not a link: ${JSON.stringify(entry)}. ${LINK_END_HELP}`);
      }
      const ref = await resolveEnd(end.data, agent);
      if (ref.kind === "task" && ref.ref === call.taskId) {
        throw new LinkEndError(`${label(ref)} is this task.`);
      }
      found.push(ref);
    } catch (error) {
      if (error instanceof LinkEndError) rejected.push(error.message);
      else {
        logFailure(call.taskId, error);
        rejected.push(`Could not check ${JSON.stringify(entry)}.`);
      }
    }
  }
  if (about.length > MAX_ABOUT) rejected.push(`Only the first ${MAX_ABOUT} entries were read.`);
  if (found.length > 0) {
    const person = await resolveTaskAuditUserId(call.auditSourceTaskId ?? call.taskId, agent.id);
    const links = found.map((to) => ({ relation: "about" as const, to }));
    await linkTask(call.taskId, `agent:${agent.id}`, () => links, person);
  }
  return rejected;
}
