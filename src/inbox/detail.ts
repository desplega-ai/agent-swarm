/**
 * One inbox item with its story: what happened in its sessions and to the things they worked on,
 * and what else is around it. Only what the person may read is in it.
 */
import type { InboxObject, ObjectEventRow, SessionLinkRow } from "@desplega/storage";
import { normalizeDateRequired } from "../be/date-utils";
import { getApprovalRequestById } from "../be/db";
import { getAgentNamesByIds } from "../be/db/agents";
import {
  canOpenApps,
  describeThings,
  isOfApp,
  JOINING,
  mainObjectsOf,
  personNames,
} from "../be/db/inbox";
import { listSessionPageRows, type SessionPageRow } from "../be/db/session-tree";
import { rowToAgentTaskSummary } from "../be/db/tasks/read";
import {
  getSessionRoot,
  getSessionRoots,
  hasSessionAccess,
  sessionAccessForRoot,
} from "../be/session-shares";
import { getStorage } from "../be/storage";
import { type ApproversShape, approvalProgress } from "../http/approval-requests";
import { type ObjectKind, RELATION_NAMES, type Relation } from "../links/refs";
import { AgentTaskStatusSchema } from "../types";
import { z } from "../utils/zod-openapi";
import {
  approvalEvents,
  approvalObject,
  EVENT_VERBS,
  linkEvents,
  loginKey,
  type Names,
  objectEvents,
  restartEvents,
  type StoryEvent,
  sessionObject,
  taskEvents,
  votesOf,
  wasOpenedBy,
} from "./events";
import { leftItemWith } from "./history";
import {
  type InboxItem,
  InboxItemSchema,
  InboxThingSchema,
  type InboxViewer,
  inboxItemWith,
  sectionsOf,
} from "./items";
import { isVcsObject, objectKey } from "./threads";

/** Sessions about the same thing that one answer looks at, and how many of them tell the story. */
const CANDIDATE_LIMIT = 100;
const SESSION_LIMIT = 20;
const TASK_LIMIT = 200;
const APPROVAL_LIMIT = 50;
const LINK_LIMIT = 200;
const EVENT_LIMIT = 100;
const THING_LIMIT = 50;

/** The kinds with a name or an address to show. Memories have no access rule for people. */
const KINDS = [
  "file",
  "issue",
  "page",
  "pull-request",
  "schedule",
  "script",
  "task",
  "url",
  "workflow",
];
const APP_KINDS = ["app", "app-query", "app-row"];
/** Records of the swarm: one without a name does not exist any more. */
const RECORDS = new Set(["app", "page", "schedule", "script", "workflow"]);

const InboxEventSchema = z
  .object({
    id: z.string(),
    at: z.string(),
    approximate: z.boolean().describe("The swarm asked for it later: the time can be too late"),
    source: z
      .string()
      .describe('Where it happened: a provider, "file", "page", a task source or "swarm"'),
    who: z
      .string()
      .nullable()
      .describe('A person, an agent or a login. "You" is the person of the request.'),
    verb: z.enum(EVENT_VERBS),
    thing: InboxThingSchema,
    tone: z.enum(["good", "bad"]).nullable(),
    detail: z
      .string()
      .nullable()
      .describe("The start of a message, a reason, or the part of the work that ended"),
  })
  .openapi("InboxEvent");

export const InboxDetailKindSchema = z.enum(["task", "approval", "agent", "workflow"]);

export const InboxDetailSchema = InboxItemSchema.extend({
  events: z.array(InboxEventSchema).describe("The newest 100, the oldest first"),
  eventsTruncated: z.boolean().describe("True when older events can exist"),
  things: z
    .array(InboxThingSchema.extend({ relation: z.enum(RELATION_NAMES) }))
    .describe("What else the sessions worked on, made, changed or named. At most 50."),
  sessions: z
    .array(
      z.object({
        rootId: z.string(),
        title: z.string(),
        status: AgentTaskStatusSchema,
        at: z.string().describe("Its last activity"),
      }),
    )
    .describe("At most 20 sessions about the main thing: the ones of the item, then the newest"),
  next: z.array(z.string()).describe("What comes after the answer"),
}).openapi("InboxDetail");

type InboxDetail = z.infer<typeof InboxDetailSchema>;
type Thing = z.infer<typeof InboxThingSchema>;

const TONES: Partial<Record<StoryEvent["verb"], "good" | "bad">> = {
  finished: "good",
  merged: "good",
  approved: "good",
  "checks-passed": "good",
  failed: "bad",
  "checks-failed": "bad",
};
/** At the same time, a start comes first and an end last. */
const ORDER: Partial<Record<StoryEvent["verb"], number>> = {
  started: -1,
  finished: 1,
  failed: 1,
  merged: 1,
};

/**
 * The item with the need `<kind>:<id>`. Null when it is not in the inbox of this person. With
 * `ended`, it can be in their history too.
 */
export async function inboxDetail(
  viewer: InboxViewer,
  { kind, id }: { kind: z.infer<typeof InboxDetailKindSchema>; id: string },
  ended: boolean,
): Promise<InboxDetail | null> {
  const { userId } = viewer;
  const shows = await sectionsOf(userId);
  const ofApproval = kind === "approval" && (await getApprovalRequestById(id))?.sourceTaskId;
  const taskId = ofApproval || (kind === "task" ? id : null);
  const root = taskId && shows("sessions") ? await getSessionRoot(taskId) : null;
  const rootIds =
    root && hasSessionAccess(await sessionAccessForRoot(userId, root), "read")
      ? await sessionsAround(userId, root.id)
      : [];
  const item =
    (ended && (await leftItemWith(viewer, { kind, id }, rootIds))) ||
    (await inboxItemWith(viewer, `${kind}:${id}`, rootIds));
  if (!item) return null;
  const story = await storyOf(userId, item, rootIds, shows("approvals"));
  return { ...item, ...story, next: await nextOf(item) };
}

/** What follows. Nothing, when nobody waits for the answer or when other people must answer too. */
async function nextOf(item: InboxItem): Promise<string[]> {
  const { lane, approval, asker, agent, failedTaskId } = item;
  if (!lane) return [];
  if (lane !== "blocking") return [failedTaskId ? "Starts again" : "Moves to Done"];
  const request = approval && (await getApprovalRequestById(approval.id));
  if (request) {
    const { approvers, approvals } = request;
    const votes = await approvalProgress(approvers as ApproversShape, approvals ?? []);
    if (votes.required - votes.approved > 1) return [];
  }
  if (asker) return [`${asker.name ?? "Workflow"} continues`];
  return agent ? ["Agent continues"] : [];
}

/** The session, then the others that this person can read with the same main object, newest first. */
async function sessionsAround(userId: string, rootId: string): Promise<string[]> {
  const main = (await mainObjectsOf(userId, [rootId])).get(rootId);
  if (!main) return [rootId];
  const { inbox } = getStorage().repos;
  const found = await inbox.listObjectSessions([main], JOINING, userId, CANDIDATE_LIMIT);
  const rootIds = [...new Set([rootId, ...found])];
  const mains = await mainObjectsOf(userId, rootIds);
  return rootIds.filter((id) => {
    const other = mains.get(id);
    return other && objectKey(other) === objectKey(main);
  });
}

/** Rows of the sessions among `rootIds` that this person can read, the last active one first. */
const readableSessions = (userId: string, rootIds: string[], limit: number) =>
  listSessionPageRows({ rootIds, viewer: { userId, scope: "all" }, slim: true, limit });

async function storyOf(
  userId: string,
  item: InboxItem,
  candidates: string[],
  showsApprovals: boolean,
): Promise<Pick<InboxDetail, "events" | "eventsTruncated" | "things" | "sessions">> {
  const { inbox } = getStorage().repos;
  const { main } = item;
  const isMain = (object: InboxObject) => main !== null && objectKey(object) === objectKey(main);

  // The sessions that need the person come first: older ones than the newest 20 can be among them.
  const own = item.seeds.flatMap((seed) => (seed.startsWith("task:") ? seed.slice(5) : []));
  const picked = [...new Set([...own, ...candidates])].slice(0, SESSION_LIMIT);
  const sessions = await readableSessions(userId, picked, SESSION_LIMIT);
  const rootIds = sessions.map((row) => row.id);
  const linkKinds = (await canOpenApps(userId)) ? [...KINDS, ...APP_KINDS] : KINDS;
  const [taskRows, asks, linkRows] = await Promise.all([
    inbox.listSessionTasks(rootIds, TASK_LIMIT),
    showsApprovals ? inbox.listSessionApprovals(rootIds, APPROVAL_LIMIT) : [],
    inbox.listSessionLinks(rootIds, linkKinds, LINK_LIMIT),
  ]);
  const tasks = new Map(taskRows.map((task) => [task.id, task]));
  // What still waits for this person is the item itself, and not a part of its history.
  const approvals = asks.filter(({ id }) => item.ended || !item.seeds.includes(`approval:${id}`));
  const { links, others } = await namedSessions(userId, rootIds, joinApps(linkRows, main));

  const worked = links.filter(({ relation }) => JOINING.includes(relation as Relation));
  const tracked = [...(main ? [main] : []), ...worked].filter(
    (object) => isVcsObject(object) || object.kind === "file",
  );
  const [restarts, eventRows, described] = await Promise.all([
    inbox.listTaskRestarts([...tasks.keys()], TASK_LIMIT),
    inbox.listNewestEventsOf(uniqueObjects(tracked), EVENT_LIMIT),
    describeThings(
      uniqueObjects(links).map(({ kind, ref, url }) => ({ kind: kind as ObjectKind, ref, url })),
    ),
  ]);

  const things = new Map<string, Thing>();
  for (const [key, { kind, ref, title, url, state }] of described) {
    if (title || !RECORDS.has(kind)) things.set(key, { kind, ref, title, url, state });
  }
  for (const row of [...sessions, ...others]) {
    things.set(objectKey(sessionObject(row.id)), inSwarm("task", row.id, titleOf(row)));
  }
  for (const { id, title } of approvals) {
    things.set(objectKey(approvalObject(id)), inSwarm("approval", id, title));
  }
  if (main) things.set(objectKey(main), main);

  const names = await namesOf(
    userId,
    [
      ...sessions.map((row) => row.requestedByUserId),
      ...taskRows.flatMap((task) => [task.agentId, task.askedBy]),
      ...restarts.map((row) => row.agentId),
      ...approvals.flatMap((row) => [row.createdByAgentId, row.resolvedBy]),
      ...approvals.flatMap(votesOf).map((vote) => vote.claimedRespondedBy),
    ],
    eventRows,
  );
  const began = sessions.map((row) => normalizeDateRequired(row.createdAt)).toSorted()[0] ?? "";
  const events = [
    ...taskEvents(sessions, tasks, names),
    ...restartEvents(restarts, tasks, names),
    ...approvalEvents(approvals, tasks, names),
    ...linkEvents(links, eventRows, tasks, names),
    // What happened to the other things before the work began is not a part of it.
    ...objectEvents(eventRows, tasks, names).filter(({ on, at }) => isMain(on) || at >= began),
  ]
    .flatMap(({ on, ...event }) => {
      const thing = things.get(objectKey(on));
      // The card shows the reason of an open failure already.
      const detail = event.detail === item.why ? null : event.detail;
      return thing ? { ...event, thing, tone: TONES[event.verb] ?? null, detail } : [];
    })
    .toSorted((a, b) => a.at.localeCompare(b.at) || (ORDER[a.verb] ?? 0) - (ORDER[b.verb] ?? 0));

  const isCut =
    sessions.length >= SESSION_LIMIT ||
    taskRows.length >= TASK_LIMIT ||
    restarts.length >= TASK_LIMIT ||
    asks.length >= APPROVAL_LIMIT ||
    linkRows.length >= LINK_LIMIT ||
    eventRows.length >= EVENT_LIMIT;
  const related = links
    .filter((link) => !isMain(link))
    .map((link) => (wasOpenedBy(link, eventRows, tasks) ? { ...link, relation: "made" } : link))
    .toSorted((a, b) => rankOf(a) - rankOf(b));
  return {
    events: events.slice(-EVENT_LIMIT),
    eventsTruncated: isCut || events.length > EVENT_LIMIT,
    things: uniqueObjects(related)
      .flatMap((link) => {
        const thing = things.get(objectKey(link));
        return thing ? { ...thing, relation: link.relation as Relation } : [];
      })
      .slice(0, THING_LIMIT),
    sessions: sessions.map((row) => ({
      rootId: row.id,
      title: titleOf(row),
      status: row.__latestStatus,
      at: normalizeDateRequired(row.__lastActivityAt),
    })),
  };
}

const rankOf = ({ relation }: SessionLinkRow) => RELATION_NAMES.indexOf(relation as Relation);

/** Each object once: the first of its rows. */
function uniqueObjects<T extends InboxObject>(objects: readonly T[]): T[] {
  const first = new Map<string, T>();
  for (const object of objects) {
    const key = objectKey(object);
    if (!first.has(key)) first.set(key, object);
  }
  return [...first.values()];
}

const inSwarm = (kind: ObjectKind, ref: string, title: string): Thing => ({
  kind,
  ref,
  title,
  url: null,
  state: null,
});

function titleOf(row: SessionPageRow): string {
  const { title, task } = rowToAgentTaskSummary(row);
  return title?.trim() || task;
}

/**
 * A row or a query of an app counts as the app: to make 100 rows is one change of it. Per task,
 * the first change stays.
 */
function joinApps(links: readonly SessionLinkRow[], main: InboxItem["main"]): SessionLinkRow[] {
  const appOf = ({ ref }: InboxObject) => ref.split("/")[0]!;
  const joined = new Map<string, SessionLinkRow>();
  for (const link of links) {
    let own = link;
    if (isOfApp(link)) {
      const isOfMain = main && isOfApp(main) && appOf(main) === appOf(link);
      const app = isOfMain ? main : { kind: "app", ref: appOf(link) };
      const relation = link.kind !== "app" && link.relation === "made" ? "changed" : link.relation;
      own = { ...link, kind: app.kind, ref: app.ref, relation };
    }
    // The rows come newest first, so the oldest one is written last.
    joined.set(`${own.taskId} ${own.relation} ${objectKey(own)}`, own);
  }
  return [...joined.values()];
}

/** Links to tasks become links to their sessions, when this person can read them. */
async function namedSessions(userId: string, own: string[], links: SessionLinkRow[]) {
  const taskIds = links.flatMap(({ kind, ref }) => (kind === "task" ? ref : []));
  const roots = await getSessionRoots(taskIds);
  const rootIds = [...new Set([...roots.values()].map((root) => root.id))]
    .filter((id) => !own.includes(id))
    .slice(0, THING_LIMIT);
  const others = rootIds.length ? await readableSessions(userId, rootIds, THING_LIMIT) : [];
  const readable = new Set(others.map((row) => row.id));
  const kept = links.flatMap((link) => {
    if (link.kind !== "task") return link;
    const rootId = roots.get(link.ref)?.id;
    return rootId && readable.has(rootId) ? { ...link, ref: rootId } : [];
  });
  return { links: kept, others };
}

async function namesOf(
  userId: string,
  ids: (string | null | undefined)[],
  events: readonly ObjectEventRow[],
): Promise<Names> {
  const { inbox } = getStorage().repos;
  const wanted = [...new Set(ids.flatMap((id) => id ?? []))];
  const logins = Map.groupBy(
    events.filter((row) => isVcsObject(row) && row.actor),
    (row) => row.ref.split("|")[0]!,
  );
  const [agents, people, ...accounts] = await Promise.all([
    getAgentNamesByIds(wanted),
    personNames(userId, wanted),
    ...[...logins].map(async ([provider, rows]) => {
      const found = await inbox.listPeopleByLogin(provider, [
        ...new Set(rows.map((r) => r.actor!)),
      ]);
      return found.map((row) => ({ ...row, key: loginKey(provider, row.login) }));
    }),
  ]);
  return {
    byId: new Map([...agents, ...people]),
    byLogin: new Map(
      accounts.flat().map((row) => [row.key, row.userId === userId ? "You" : row.name]),
    ),
  };
}
