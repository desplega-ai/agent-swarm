/** What `store-progress` does with links, after its own write has committed. */
import { resolveCallerTask, resolveTaskAuditUserId } from "../be/audit-user";
import { getAgentById } from "../be/db";
import { linkTask, linkTaskCitations } from "../be/db/links";
import { getStorage } from "../be/storage";
import { scrubSecrets } from "../utils/secret-scrubber";
import { LINK_END_HELP, LinkEndError, LinkEndSchema, label, resolveEnd } from "./ends";
import type { ObjectKind, ObjectRef } from "./refs";

const MAX_LISTED = 10;
const MAX_ABOUT = 10;

export type ProgressLinks = {
  linked?: { total: number; links: string[] };
  aboutRejected?: string[];
  nothingLinked?: boolean;
};

/** Extra information for the agent, so an error is one log line and never the tool's error. */
export async function linkProgress(call: {
  taskId: string;
  agentId: string;
  auditSourceTaskId: string | undefined;
  about: unknown[] | undefined;
  hasCitations: boolean;
  completed: boolean;
  /** The first update of a task that a person asked for. */
  isFirstUpdate: boolean;
}): Promise<ProgressLinks> {
  const { taskId, agentId, about = [] } = call;
  if (about.length === 0 && !call.hasCitations && !call.completed && !call.isFirstUpdate) return {};
  try {
    // A lead may update another agent's task, but only its own agent says what it is about.
    const isOwner = (await resolveCallerTask(taskId, agentId)) !== null;
    const rejected: string[] = [];
    if (about.length > 0) {
      const agent = await getAgentById(agentId);
      if (!isOwner || !agent) rejected.push("Only the agent of the task can say what it is about.");
      else await linkAbout(call, about, agent, rejected);
    }
    // After the completion, so a PR that the output names is known by then.
    if (call.hasCitations && isOwner) await linkTaskCitations(taskId, agentId);
    const links =
      call.completed || call.isFirstUpdate
        ? await getStorage().repos.links.listLinksFrom("task", taskId)
        : [];
    return {
      ...(rejected.length > 0 ? { aboutRejected: rejected } : {}),
      ...(call.completed && links.length > 0
        ? {
            linked: {
              total: links.length,
              links: links
                .slice(0, MAX_LISTED)
                .map((row) => `${row.relation} ${row.toKind} ${row.toUrl ?? row.toRef}`),
            },
          }
        : {}),
      ...(call.isFirstUpdate && links.length === 0 && about.length === 0
        ? { nothingLinked: true }
        : {}),
    };
  } catch (error) {
    console.error(`[links] progress of task ${taskId} failed: ${scrubSecrets(String(error))}`);
    return {};
  }
}

async function linkAbout(
  call: { taskId: string; agentId: string; auditSourceTaskId: string | undefined },
  about: unknown[],
  agent: { id: string; isLead: boolean },
  rejected: string[],
): Promise<void> {
  const found: ObjectRef[] = [];
  for (const entry of about.slice(0, MAX_ABOUT)) {
    try {
      const end = LinkEndSchema.safeParse(entry);
      if (!end.success)
        throw new LinkEndError(`Not a link: ${JSON.stringify(entry)}. ${LINK_END_HELP}`);
      const ref = await resolveEnd(end.data, agent);
      if (ref.kind === ("task" satisfies ObjectKind) && ref.ref === call.taskId) {
        rejected.push(`${label(ref)} is this task.`);
      } else found.push(ref);
    } catch (error) {
      if (!(error instanceof LinkEndError)) throw error;
      rejected.push(error.message);
    }
  }
  if (about.length > MAX_ABOUT) rejected.push(`Only the first ${MAX_ABOUT} entries were read.`);
  if (found.length === 0) return;
  const person = await resolveTaskAuditUserId(call.auditSourceTaskId, agent.id);
  const links = found.map((to) => ({ relation: "about" as const, to }));
  await linkTask(call.taskId, `agent:${agent.id}`, () => links, person);
}
