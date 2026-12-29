/** What happened in the sessions of an item and to the things they worked on. Pure: no database. */
import type {
  InboxObject,
  ObjectEventRow,
  SessionApprovalRow,
  SessionLinkRow,
  SessionTaskRow,
  TaskRestartRow,
} from "@desplega/storage";
import { normalizeDateRequired } from "../be/date-utils";
import type { ApprovalVote } from "../be/db/approvals";
import type { SessionPageRow } from "../be/db/session-tree";
import { MACHINE_SESSION_SOURCES } from "../be/db/session-visibility";
import { isVcsObject, objectKey, sourceOfObject } from "./threads";

export const EVENT_VERBS = [
  "started",
  "wrote",
  "restarted",
  "finished",
  "failed",
  "cancelled",
  "asked",
  "answered",
  "timed-out",
  "made",
  "changed",
  "deleted",
  "opened",
  "ready",
  "reopened",
  "closed",
  "merged",
  "commented",
  "resolved",
  "approved",
  "changes-requested",
  "checks-passed",
  "checks-failed",
] as const;
type Verb = (typeof EVENT_VERBS)[number];

/** An event, with the thing that it happened to. */
export type StoryEvent = {
  id: string;
  at: string;
  /** The swarm saw it later, and does not know the time. */
  approximate: boolean;
  source: string;
  who: string | null;
  verb: Verb;
  on: InboxObject;
  detail: string | null;
};

export type Names = {
  /** People and agents. People also by the name that came with an answer over the shared key. */
  byId: ReadonlyMap<string, string>;
  /** People by `loginKey`. */
  byLogin: ReadonlyMap<string, string>;
};

export const loginKey = (provider: string, login: string) => `${provider} ${login}`;
export const sessionObject = (rootId: string): InboxObject => ({ kind: "task", ref: rootId });
export const approvalObject = (id: string): InboxObject => ({ kind: "approval", ref: id });

const ENDS: Partial<Record<string, Verb>> = {
  completed: "finished",
  failed: "failed",
  cancelled: "cancelled",
};
const ANSWERS: Partial<Record<string, Verb>> = {
  approved: "answered",
  rejected: "answered",
  timeout: "timed-out",
  cancelled: "cancelled",
};
/** Two reports of one close can differ by some seconds. */
const SAME_CLOSE_MS = 60_000;

type Tasks = ReadonlyMap<string, SessionTaskRow>;

const event = (
  fields: Pick<StoryEvent, "id" | "at" | "verb" | "on"> & Partial<StoryEvent>,
): StoryEvent => ({
  approximate: false,
  source: "swarm",
  who: null,
  detail: null,
  ...fields,
  at: normalizeDateRequired(fields.at),
});

const firstLine = (text: string | null | undefined) => text?.trim().split("\n")[0] || null;
const isMachine = (source: string) =>
  (MACHINE_SESSION_SOURCES as readonly string[]).includes(source);
/** The swarm tells the lead that a worker finished: a step inside the work, and not a part of it. */
const isInternal = ({ source, taskType }: SessionTaskRow) =>
  source === "system" && (taskType === "follow-up" || taskType === "reroute-decision");

/** The sessions start, people write in them, and tasks end. */
export function taskEvents(
  sessions: readonly SessionPageRow[],
  tasks: Tasks,
  { byId }: Names,
): StoryEvent[] {
  const starts = sessions.map(({ id, createdAt, source, requestedByUserId }) =>
    event({
      id: `${id}:started`,
      at: createdAt,
      source,
      who: (!isMachine(source) && byId.get(requestedByUserId ?? "")) || null,
      verb: "started",
      on: sessionObject(id),
    }),
  );
  const steps = [...tasks.values()].flatMap((task) => {
    const on = sessionObject(task.rootId);
    // An agent that hands work to another one uses the source "mcp".
    const isMessage =
      task.id !== task.rootId && task.askedBy && !isMachine(task.source) && task.source !== "mcp";
    const isRetry = task.isRetry === 1;
    const found: StoryEvent[] = [];
    if (isMessage) {
      found.push(
        event({
          id: `${task.id}:asked`,
          at: task.createdAt,
          source: task.source,
          who: byId.get(task.askedBy ?? "") ?? null,
          verb: isRetry ? "restarted" : "wrote",
          on,
          detail: isRetry ? null : task.task.trim(),
        }),
      );
    }
    const verb = ENDS[task.status];
    if (task.finishedAt && verb && task.statusKind !== "deferred") {
      if (verb === "failed" || !isInternal(task)) {
        const part = task.id === task.rootId || isMessage ? null : task.title;
        found.push(
          event({
            id: `${task.id}:${verb}`,
            at: task.finishedAt,
            who: verb === "cancelled" ? null : (byId.get(task.agentId ?? "") ?? null),
            verb,
            on,
            detail: verb === "failed" ? firstLine(task.failureReason) : part,
          }),
        );
      }
    }
    return found;
  });
  return [...starts, ...steps];
}

/** Failures of tasks that started again. `rows` come newest first. */
export function restartEvents(
  rows: readonly TaskRestartRow[],
  tasks: Tasks,
  { byId }: Names,
): StoryEvent[] {
  return [...Map.groupBy(rows, ({ taskId }) => taskId)].flatMap(([taskId, ofTask]) => {
    const on = sessionObject(tasks.get(taskId)!.rootId);
    return ofTask.flatMap((row, index) => {
      if (row.newValue === "failed") return [];
      const failure = ofTask[index + 1];
      const again = event({ id: row.id, at: row.createdAt, verb: "restarted", on });
      if (failure?.newValue !== "failed") return [again];
      const { previousFailureReason } = JSON.parse(row.metadata ?? "{}");
      const failed = event({
        id: failure.id,
        at: failure.createdAt,
        who: byId.get(failure.agentId ?? "") ?? null,
        verb: "failed",
        on,
        detail: firstLine(previousFailureReason),
      });
      return [failed, again];
    });
  });
}

export const votesOf = ({ approvals }: SessionApprovalRow) =>
  JSON.parse(approvals ?? "[]") as ApprovalVote[];

/** Questions of the sessions. The caller leaves out the ones that still wait for this person. */
export function approvalEvents(
  approvals: readonly SessionApprovalRow[],
  tasks: Tasks,
  { byId }: Names,
): StoryEvent[] {
  return approvals.flatMap((approval) => {
    const { id, status, resolvedAt, resolvedBy } = approval;
    const on = approvalObject(id);
    const agent = approval.createdByAgentId ?? tasks.get(approval.sourceTaskId)?.agentId;
    const asked = event({
      id: `${id}:asked`,
      at: approval.createdAt,
      who: byId.get(agent ?? "") ?? null,
      verb: "asked",
      on,
    });
    const verb = ANSWERS[status];
    if (!verb || !resolvedAt) return [asked];
    const vote = votesOf(approval).findLast(({ responder }) => responder === resolvedBy);
    const claim = vote?.claimedRespondedBy ?? null;
    const end = event({ id: `${id}:${status}`, at: resolvedAt, verb, on });
    if (verb !== "answered") return [asked, end];
    const answer = {
      source: vote?.via?.channel ?? "swarm",
      who: byId.get(resolvedBy ?? "") ?? byId.get(claim ?? "") ?? claim,
      detail: status === "rejected" ? "Rejected" : null,
    };
    return [asked, { ...end, ...answer }];
  });
}

type EventData = { taskId?: string; version?: number; operation?: string };
const dataOf = ({ data }: ObjectEventRow) => JSON.parse(data ?? "{}") as EventData;

/** Things that the sessions made or changed, when no event of the thing says so. */
export function linkEvents(
  links: readonly SessionLinkRow[],
  rows: readonly ObjectEventRow[],
  tasks: Tasks,
  { byId }: Names,
): StoryEvent[] {
  const told = new Set(rows.map((row) => `${dataOf(row).taskId} ${objectKey(row)}`));
  return links.flatMap(({ taskId, relation, kind, ref, linkedAt }) => {
    const on = { kind, ref };
    if (relation !== "made" && relation !== "changed") return [];
    if (isVcsObject(on) || told.has(`${taskId} ${objectKey(on)}`)) return [];
    return event({
      id: `${taskId}:${relation}:${objectKey(on)}`,
      at: linkedAt,
      source: sourceOfObject(on) ?? "swarm",
      who: byId.get(tasks.get(taskId)?.agentId ?? "") ?? null,
      verb: relation,
      on,
    });
  });
}

const isCheck = ({ verb }: ObjectEventRow) => verb.startsWith("checks-");

/**
 * One fact, told a second time: a close that both the webhook and the poll reported, or the text
 * of a review next to its result.
 */
function isRepeat(row: ObjectEventRow, rows: readonly ObjectEventRow[]): boolean {
  const others = rows.filter((other) => objectKey(other) === objectKey(row));
  if (row.verb === "closed" && row.source === "poll") {
    return others.some(
      ({ verb, source, occurredAt }) =>
        verb === "closed" &&
        source === "webhook" &&
        Math.abs(Date.parse(occurredAt) - Date.parse(row.occurredAt)) < SAME_CLOSE_MS,
    );
  }
  return (
    row.verb === "commented" &&
    others.some(
      ({ verb, actor, occurredAt }) =>
        (verb === "approved" || verb === "changes-requested") &&
        actor === row.actor &&
        occurredAt === row.occurredAt,
    )
  );
}

function verbOf(row: ObjectEventRow): Verb | undefined {
  const { operation, version } = dataOf(row);
  if (row.verb === "changed" && operation === "delete") return "deleted";
  if (row.verb === "changed" && version === 1) return "made";
  // A newer version of the swarm can store verbs that this one does not know.
  return EVENT_VERBS.find((verb) => verb === row.verb);
}

/** What the providers and agent-fs told about the things. */
export function objectEvents(
  rows: readonly ObjectEventRow[],
  tasks: Tasks,
  { byId, byLogin }: Names,
): StoryEvent[] {
  return rows.flatMap((row) => {
    const { taskId } = dataOf(row);
    const verb = verbOf(row);
    // A change by a session that is not in this story: the person may not be able to read it.
    if (!verb || (taskId && !tasks.has(taskId)) || isRepeat(row, rows)) return [];
    const on = { kind: row.kind, ref: row.ref };
    const approximate = row.source === "poll";
    // The poll sees the checks at its own time, which can be after the merge.
    const merge = rows.find(
      (other) => other.verb === "merged" && objectKey(other) === objectKey(row),
    );
    const isLate = approximate && isCheck(row) && merge && merge.occurredAt < row.occurredAt;
    const login = isCheck(row) ? null : row.actor;
    const provider = row.ref.split("|")[0]!;
    return event({
      id: row.id,
      at: isLate ? merge.occurredAt : row.occurredAt,
      approximate,
      source: sourceOfObject(on) ?? "swarm",
      who:
        byId.get(tasks.get(taskId ?? "")?.agentId ?? "") ??
        byLogin.get(loginKey(provider, login ?? "")) ??
        login?.replace(/\[bot\]$/, "") ??
        null,
      verb,
      on,
    });
  });
}

/** A PR that opened while the task ran, by a report with the real time: the task made it. */
export function wasOpenedBy(
  link: SessionLinkRow,
  rows: readonly ObjectEventRow[],
  tasks: Tasks,
): boolean {
  const task = tasks.get(link.taskId);
  const opened = rows.find((row) => row.verb === "opened" && objectKey(row) === objectKey(link));
  if (!task || !opened || opened.source === "poll") return false;
  const [from, to] = [task.createdAt, task.finishedAt ?? opened.occurredAt];
  return (
    normalizeDateRequired(from) <= opened.occurredAt &&
    opened.occurredAt <= normalizeDateRequired(to)
  );
}
