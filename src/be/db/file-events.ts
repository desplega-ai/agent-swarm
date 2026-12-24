/**
 * What agent-fs says about a file, from its signed webhook: a link from the task that wrote it,
 * and events for the files that something in the swarm links to. Extra information: an error here
 * is one log line, never an error of the webhook.
 */
import { getCombServiceUserId } from "../../comb/agent-fs";
import { AGENT_FS_IDENTITY_KIND } from "../../comb/requester";
import { fileRef } from "../../links/refs";
import { scrubSecrets } from "../../utils/secret-scrubber";
import { isoTime } from "../../vcs/object-events";
import { getTaskById } from "../db";
import { isAgentFsAgent, isAgentFsUserOf } from "../seed/agent-fs-provision";
import { getStorage } from "../storage";
import { findUserByEmail, findUserByExternalId } from "../users";
import { linkTask } from "./links";
import { storeObjectEvents } from "./object-events";

/** What the swarm subscribes to. Comments with text stay in agent-fs: only the fact is stored. */
export const FILE_EVENT_TYPES = [
  "file.changed",
  "comment.created",
  "comment.resolved",
  "comment.reopened",
] as const;

const VERBS: Record<string, string> = {
  "file.changed": "changed",
  "comment.created": "commented",
  "comment.resolved": "resolved",
  "comment.reopened": "reopened",
};

type Values = Record<string, unknown>;
const asValues = (value: unknown): Values =>
  value && typeof value === "object" ? (value as Values) : {};
const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);

/**
 * The task that wrote the file, as the worker names it in AGENT_FS_SOURCE. agent-fs does not
 * check that text, so it counts only from the agent-fs user of the task's own agent.
 */
async function writerTask(data: Values): Promise<string | null> {
  const taskId = /^task:([\w-]{1,64})$/.exec(text(data.source) ?? "")?.[1];
  const task = taskId ? await getTaskById(taskId) : null;
  const email = text(asValues(data.author).email);
  if (!task?.agentId || !email) return null;
  return (await isAgentFsUserOf(task.agentId, email)) ? task.id : null;
}

/**
 * The person who commented: their user in the swarm, else the one in agent-fs. Null for an agent
 * and for the account of the swarm, or when the swarm can not tell.
 */
async function commenter(actor: Values): Promise<{ id: string; name?: string } | null> {
  const id = text(actor.id);
  const email = text(actor.email);
  const swarmId = id && email ? await getCombServiceUserId() : null;
  if (!id || !email || !swarmId || id === swarmId || (await isAgentFsAgent(email))) return null;
  const linked = await findUserByExternalId(AGENT_FS_IDENTITY_KIND, id);
  return linked ?? (await findUserByEmail(email)) ?? { id };
}

/** Call it for a verified delivery that the swarm has handled. */
export async function recordFileWebhook(
  hook: { orgId: string; driveId: string },
  envelope: unknown,
): Promise<void> {
  try {
    const { type, timestamp, data: raw } = asValues(envelope);
    const data = asValues(raw);
    const path = text(data.path);
    const eventId = text(data.eventId);
    const verb = Object.hasOwn(VERBS, String(type)) ? VERBS[String(type)] : undefined;
    const isOwnDrive = data.orgId === hook.orgId && data.driveId === hook.driveId;
    if (!verb || !path || !eventId || !isOwnDrive) return;

    const { url: _, ...object } = fileRef(hook.orgId, hook.driveId, path);
    const isChange = verb === "changed";
    const taskId = isChange ? await writerTask(data) : null;
    if (taskId) {
      const isNew = data.version === 1 && data.operation !== "delete";
      await linkTask(taskId, "rule:agent-fs", () => [
        { relation: isNew ? "made" : "changed", to: object },
      ]);
    }
    if (!(await getStorage().repos.links.isLinked(object.kind, object.ref))) return;
    const account = asValues(isChange ? data.author : data.actor);
    const person = isChange ? null : await commenter(account);
    const actor = text(account.displayName) ?? person?.name;
    await storeObjectEvents(
      [
        {
          object,
          verb,
          actor: actor ? scrubSecrets(actor) : null,
          occurredAt: isoTime(timestamp),
          data: isChange
            ? { version: data.version, operation: data.operation, ...(taskId ? { taskId } : {}) }
            : { commentId: text(asValues(data.comment).id), person: person?.id },
          dedupKey: `agent-fs|${scrubSecrets(eventId)}`,
        },
      ],
      "webhook",
    );
  } catch (error) {
    console.error(`[object-events] agent-fs webhook failed: ${scrubSecrets(String(error))}`);
  }
}
