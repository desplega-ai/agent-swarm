import { SESSION_TEXT_CHARS, type SessionNewestTaskRow } from "@desplega/storage";
import { type ApprovalRequest, listApprovalRequests, listInboxState } from "../be/db";
import { getAgentNamesByIds, listCredentialWaits } from "../be/db/agents";
import { type MainObject, mainObjectsOf } from "../be/db/inbox";
import {
  listSessionPageRows,
  type SessionFilters,
  type SessionPageRow,
} from "../be/db/session-tree";
import { rowToAgentTaskSummary } from "../be/db/tasks/read";
import { getUserSections } from "../be/rbac-roles";
import {
  getSessionRoots,
  hasSessionAccess,
  type SessionRoot,
  sessionAccessForRoot,
} from "../be/session-shares";
import { getStorage } from "../be/storage";
import {
  type ApproversShape,
  approverRoleNames,
  isListedApprover,
} from "../http/approval-requests";
import { userApprovalResponder } from "../http/person-responder";
import { OBJECT_KINDS } from "../links/refs";
import { isRbacEnabled } from "../rbac";
import type { DashboardSectionId } from "../rbac/sections";
import { type InboxItemState, InboxItemTypeSchema } from "../types";
import { z } from "../utils/zod-openapi";
import { groupByMain, objectKey, sourceOfObject } from "./threads";

/** The most rows one read of the inbox loads per kind of need. */
const READ_LIMIT = 200;
/** Missing keys an item names. The others are a number, as on Home. */
const NAMED_KEYS = 3;
/** A failed session that the person looked at stays a problem for this long. */
const PROBLEM_DAYS = 7;
/** Merged and closed things stay on the Closed shelf for this long. */
const CLOSED_DAYS = 14;

export const InboxShelfSchema = z.enum(["queue", "working", "later", "closed"]);

export const InboxThingSchema = z
  .object({
    kind: z.enum(OBJECT_KINDS),
    ref: z.string(),
    title: z.string().nullable(),
    url: z.string().nullable().describe("Only for things outside the swarm"),
    state: z
      .enum(["open", "merged", "closed"])
      .nullable()
      .describe("Of a pull request or an issue, when the swarm knows it"),
  })
  .openapi("InboxThing");

export const InboxItemSchema = z
  .object({
    id: z.string().describe('"<kind>:<id>" of the newest need, for example "approval:<id>"'),
    seeds: z.array(z.string()).describe("The ids of all needs in this item"),
    lane: z
      .enum(["blocking", "problem", "review", "outside"])
      .nullable()
      .describe("Null on a shelf other than the queue"),
    source: z
      .string()
      .describe(
        'The provider of the main thing, for example "github", "file" or "page". Without one, where the work started: "slack", "schedule", "workflow", "swarm" and others.',
      ),
    title: z
      .string()
      .describe("The question. For a session without a title: the start of its first prompt."),
    why: z
      .string()
      .nullable()
      .describe("One or two lines: a question, a reason, the start of a result, or a step"),
    agent: z.object({ id: z.string(), name: z.string() }).nullable(),
    at: z
      .string()
      .describe(
        "When the need started. For a session: its last activity. For an agent without credentials: its last report. For a closed thing: when it closed.",
      ),
    main: InboxThingSchema.nullable().describe(
      "What the sessions of this item are about. Sessions with the same main thing are one item.",
    ),
    approval: z.object({ id: z.string(), workflowRunId: z.string().nullable() }).nullable(),
    failedTaskId: z
      .string()
      .nullable()
      .describe("The failed task of a session, when the person may start it again"),
    sessionCount: z.number().int(),
    marks: z
      .array(z.object({ itemType: InboxItemTypeSchema, itemId: z.string() }))
      .describe("The inbox-state rows that belong to this item"),
    snoozeUntil: z.string().nullable(),
    closedReason: z.enum(["merged", "closed"]).nullable(),
  })
  .openapi("InboxItem");

export const InboxSchema = z.object({
  items: z.array(InboxItemSchema),
  counts: z.object({
    queue: z.number().int(),
    working: z.number().int(),
    later: z.number().int(),
    closed: z.number().int(),
  }),
  truncated: z.boolean().describe("True when more needs exist than this answer counts or lists"),
});

type Shelf = z.infer<typeof InboxShelfSchema>;
export type InboxItem = z.infer<typeof InboxItemSchema>;
type SessionRows = { rows: SessionPageRow[]; truncated: boolean };

/** One thing that can need the person: a session, an approval without one, or an agent. */
type Need = {
  /** The root task of a session. For the others, the id of their item. */
  id: string;
  /** `quiet`: Sessions moved it to Done by itself, so it shows only among the closed things. */
  state: "open" | "later" | "quiet";
  row?: SessionPageRow;
  /** The item of an approval or of missing credentials. */
  ask?: InboxItem;
};
type Asks = { asks: { id: string; item: InboxItem }[]; truncated: boolean };

/** What belongs together, and where it shows. */
type Thread = {
  shelf: Shelf;
  lane: InboxItem["lane"];
  /** The need that gives the item its text. */
  lead: Need;
  needs: Need[];
  main: MainObject | undefined;
  at: string;
  /** The text of a thread that is not about its lead. */
  text?: Pick<InboxItem, "title" | "why" | "failedTaskId">;
};

export type InboxViewer = {
  userId: string;
  /** The names under which approvals store an answer of this request. */
  voteKeys: readonly string[];
  /** Whether the request may start a task again in a session that nobody owns. */
  changesOwnerless: boolean;
};

/** The fields that approvals and credentials share or do not use. */
const BASE_ITEM = {
  lane: "blocking",
  main: null,
  approval: null,
  failedTaskId: null,
  sessionCount: 0,
  snoozeUntil: null,
  closedReason: null,
} as const;

const NO_ASKS: Asks = { asks: [], truncated: false };
const NO_ROWS: SessionRows = { rows: [], truncated: false };

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

/** Tells which sections of the dashboard the role of this person has. */
export async function sectionsOf(userId: string) {
  const sections = isRbacEnabled() ? await getUserSections(userId) : null;
  return (section: DashboardSectionId) => !sections || sections.includes(section);
}

/** All threads of one person. With `rootIds`, only these sessions are read. */
async function readThreads(viewer: InboxViewer, rootIds?: string[]) {
  const { userId } = viewer;
  const shows = await sectionsOf(userId);
  const sessions = (filter: SessionFilters) =>
    shows("sessions") ? sessionRows(userId, { ...filter, rootIds }) : NO_ROWS;
  const [approvals, credentials, mine, failed, snoozed, done] = await Promise.all([
    shows("approvals") ? approvalAsks(viewer, shows("sessions")) : NO_ASKS,
    shows("agents") ? credentialAsks() : NO_ASKS,
    sessions({ tree: true, mine: true, triage: "open" }),
    sessions({ status: "failed", triage: "open" }),
    sessions({ triage: "later" }),
    sessions({ tree: true, mine: true, triage: "done" }),
  ]);

  const needs = new Map<string, Need>();
  for (const ask of await withSnoozes(userId, [...approvals.asks, ...credentials.asks])) {
    needs.set(ask.id, {
      id: ask.id,
      state: ask.item.snoozeUntil ? "later" : "open",
      ask: ask.item,
    });
  }
  const addRows = (rows: SessionPageRow[], state: Need["state"]) => {
    for (const row of rows) needs.set(row.id, { id: row.id, state, ...needs.get(row.id), row });
  };
  addRows(newestFirst([...mine.rows, ...failed.rows.filter((r) => isProblem(r, userId))]), "open");
  addRows(newestFirst(snoozed.rows), "later");
  addRows(newestFirst(done.rows.filter(isFinished)), "quiet");

  const mains = await mainObjectsOf(userId, [...needs.keys()]);
  const marks = await closedMarks(userId, [...needs.values()], mains);
  for (const { id, state } of needs.values()) {
    const { status } = marks.get(id) ?? {};
    // Done by hand: it left the inbox before its thing closed.
    if (state === "quiet" && (status === "done" || status === "dismissed")) needs.delete(id);
  }
  const threads = groupByMain([...needs.values()], mains).flatMap(
    (group) => threadOf(group, mains.get(group[0]!.id), marks, userId) ?? [],
  );
  return { threads, approvals, credentials, mine, failed, snoozed, done };
}

/**
 * What waits for one person: approvals to answer (oldest first), agents without
 * credentials, then problems and results (newest first). Sessions about the same
 * thing are one item, together with their approvals. Done and Later are the rows
 * that Sessions uses too.
 */
export async function inboxFor(
  viewer: InboxViewer,
  { shelf, limit }: { shelf: Shelf; limit: number },
): Promise<z.infer<typeof InboxSchema>> {
  const { threads, approvals, credentials, mine, failed, snoozed, done } =
    await readThreads(viewer);
  const onShelf = (name: Shelf) => threads.filter((thread) => thread.shelf === name);

  const shown = inOrder(onShelf(shelf), shelf);
  const items = await threadItems(viewer, shown.slice(0, limit));
  // The oldest Done session that was read: older ones can only be on things that closed long ago.
  const oldestDone = done.rows.at(-1)?.__lastActivityAt ?? "";
  const cut = {
    queue: [approvals, credentials, mine, failed].some((read) => read.truncated),
    working: mine.truncated,
    later: [approvals, credentials, snoozed].some((read) => read.truncated),
    closed: mine.truncated || (done.truncated && oldestDone > daysAgo(CLOSED_DAYS)),
  } satisfies Record<Shelf, boolean>;
  return {
    items,
    counts: {
      queue: onShelf("queue").length,
      working: onShelf("working").length,
      later: onShelf("later").length,
      closed: onShelf("closed").length,
    },
    truncated: cut[shelf] || items.length < shown.length,
  };
}

/** The item with the need `seed`, as in the list, when it is about one of these sessions or none. */
export async function inboxItemWith(
  viewer: InboxViewer,
  seed: string,
  rootIds: string[],
): Promise<InboxItem | undefined> {
  const { threads } = await readThreads(viewer, rootIds);
  const thread = threads.find(({ needs }) => needs.some((need) => seedsOf(need).includes(seed)));
  return thread && (await threadItems(viewer, [thread]))[0];
}

const seedsOf = ({ id, ask }: Need) => ask?.seeds ?? [`task:${id}`];

const newestFirst = (rows: SessionPageRow[]) =>
  rows.toSorted((a, b) => b.__lastActivityAt.localeCompare(a.__lastActivityAt));

/**
 * What the person said about closed things, by the id of the row: a session that they marked Done,
 * and a thing that they took back from the Closed shelf.
 */
async function closedMarks(userId: string, needs: Need[], mains: ReadonlyMap<string, MainObject>) {
  const ids = new Set<string>();
  for (const { id, state } of needs) {
    const main = mains.get(id);
    if (!main || !closedAt(main)) continue;
    ids.add(objectKey(main));
    if (state === "quiet") ids.add(id);
  }
  if (ids.size === 0) return new Map<string, InboxItemState>();
  const rows = await listInboxState({ userId, itemType: "to_read", itemIds: [...ids] });
  return new Map(rows.map((row) => [row.itemId, row]));
}

const closedAt = ({ state, stateAt }: MainObject) =>
  state === "merged" || state === "closed" ? stateAt : null;

/** Where a thread shows, or null when nothing in it needs the person or tells them something. */
function threadOf(
  group: Need[],
  main: MainObject | undefined,
  marks: ReadonlyMap<string, InboxItemState>,
  userId: string,
): Thread | null {
  const open = group.filter(({ state }) => state === "open");
  const later = group.filter(({ state }) => state === "later");
  const thread = (shelf: Shelf, lane: InboxItem["lane"], lead: Need, at?: string): Thread => ({
    shelf,
    lane,
    lead,
    needs: group.filter(({ state }) => state !== "quiet" || shelf === "closed"),
    main,
    at: at ?? lead.row?.__lastActivityAt ?? lead.ask?.at ?? "",
  });

  const ask = open.find((need) => need.ask);
  if (ask) return thread("queue", "blocking", ask, ask.ask?.at);
  const working = open.find(({ row }) => row && isWorking(row));
  if (working) return thread("working", null, working);
  const failed = open.find(({ row }) => row && isProblem(row, userId));
  if (failed) return thread("queue", "problem", failed);

  const finished = open.find(({ row }) => row && isFinished(row));
  const closed = main && closedAt(main);
  if (closed) {
    const back = marks.get(objectKey(main));
    const takenBack = back?.status === "open" && back.lastUpdatedAt > closed;
    if (finished && takenBack) return thread("queue", "review", finished);
    const left = finished ?? group.find(({ state }) => state === "quiet");
    if (left && closed > daysAgo(CLOSED_DAYS)) return thread("closed", null, left, closed);
  } else {
    const own = open.find(({ row }) => row && isFinished(row) && isOwn(row, userId));
    if (own && main?.checksFailedAt) {
      const title = `Checks failed on ${shortRef(main)}`;
      const text = { title, why: main.title, failedTaskId: null };
      return { ...thread("queue", "problem", own, main.checksFailedAt), text };
    }
    if (finished) return thread("queue", "review", finished);
  }
  return later[0] ? thread("later", null, later[0]) : null;
}

/** "shop#482", or "shop!482" for a merge request on GitLab. */
function shortRef({ kind, ref }: MainObject): string {
  const name = ref.split("/").at(-1)!;
  return kind === "pull-request" && ref.startsWith("gitlab|") ? name.replace("#", "!") : name;
}

const LANES: InboxItem["lane"][] = ["blocking", "problem", "review"];

/** Questions keep their order, the oldest first. All others come newest first, or by wake time. */
function inOrder(threads: Thread[], shelf: Shelf): Thread[] {
  if (shelf === "later") return threads.toSorted((a, b) => wakeOf(a).localeCompare(wakeOf(b)));
  return threads.toSorted(
    (a, b) =>
      LANES.indexOf(a.lane) - LANES.indexOf(b.lane) ||
      (a.lane === "blocking" ? 0 : b.at.localeCompare(a.at)),
  );
}

/** When the first part of a snoozed thread comes back. */
function wakeOf({ needs }: Thread): string {
  const wakes = needs.flatMap(({ row, ask }) => ask?.snoozeUntil ?? row?.__snoozeUntil ?? []);
  return wakes.toSorted()[0] ?? "";
}

/** A task still runs, or the session waits for the answer of somebody else. */
function isWorking(row: SessionPageRow): boolean {
  return row.__openTasks > 0 || row.__pendingApproval > 0;
}

const isFinished = (row: SessionPageRow) => !isWorking(row) && row.__latestStatus === "completed";

/** The session of this person, or of nobody. */
const isOwn = ({ requestedByUserId }: SessionPageRow, userId: string) =>
  !requestedByUserId || requestedByUserId === userId;

const isProblem = (row: SessionPageRow, userId: string) =>
  !isWorking(row) &&
  row.__latestStatus === "failed" &&
  isOwn(row, userId) &&
  (row.__readState === "unread" || row.__lastActivityAt > daysAgo(PROBLEM_DAYS));

async function sessionRows(userId: string, filter: SessionFilters): Promise<SessionRows> {
  const rows = await listSessionPageRows({
    ...filter,
    viewer: { userId, scope: "all" },
    slim: true,
    limit: READ_LIMIT + 1,
  });
  return { rows: rows.slice(0, READ_LIMIT), truncated: rows.length > READ_LIMIT };
}

async function threadItems(viewer: InboxViewer, threads: Thread[]): Promise<InboxItem[]> {
  const roots = threads.flatMap(({ lead }) => (lead.ask ? [] : [lead.id]));
  const newest = roots.length
    ? await getStorage().repos.sessions.listSessionNewestTasks(roots)
    : [];
  const tasks = new Map(newest.map((task) => [task.root_id, task]));
  const names = await getAgentNamesByIds(newest.flatMap((task) => task.agentId ?? []));

  return threads.map((thread): InboxItem => {
    const { shelf, lane, lead, main, at, text } = thread;
    const item = lead.ask ?? sessionItem(viewer, lead.row!, tasks.get(lead.id), names);
    const needs = [lead, ...thread.needs.filter((need) => need !== lead)];
    const marks = needs.flatMap((need) => need.ask?.marks ?? [sessionMark(need.id)]);
    // "Back" from the Closed shelf also marks the thing: its sessions alone do not say why.
    if (shelf === "closed" && main) marks.push(sessionMark(objectKey(main)));
    return {
      ...item,
      ...text,
      lane,
      at,
      source: (main && sourceOfObject(main)) ?? item.source,
      seeds: needs.flatMap(seedsOf),
      main: main
        ? { kind: main.kind, ref: main.ref, title: main.title, url: main.url, state: main.state }
        : null,
      sessionCount: needs.reduce((sum, need) => sum + (need.ask?.sessionCount ?? 1), 0),
      marks,
      snoozeUntil: shelf === "later" ? wakeOf(thread) : null,
      closedReason: shelf === "closed" && main?.state !== "open" ? (main?.state ?? null) : null,
    };
  });
}

const sessionMark = (itemId: string): InboxItem["marks"][number] => ({
  itemType: "to_read",
  itemId,
});

function sessionItem(
  viewer: InboxViewer,
  row: SessionPageRow,
  task: SessionNewestTaskRow | undefined,
  names: ReadonlyMap<string, string>,
): Omit<InboxItem, "seeds" | "marks" | "at"> {
  const root = rowToAgentTaskSummary(row);
  const agentName = task?.agentId ? names.get(task.agentId) : undefined;
  const failed = row.__latestStatus === "failed" && !isWorking(row);
  const mayRetry = row.requestedByUserId === viewer.userId || viewer.changesOwnerless;
  return {
    ...BASE_ITEM,
    id: `task:${row.id}`,
    source: row.source,
    title: root.title?.trim() || root.task,
    why: sessionWhy(row, task) ?? null,
    agent: task?.agentId && agentName ? { id: task.agentId, name: agentName } : null,
    failedTaskId: failed && mayRetry ? (task?.id ?? null) : null,
  };
}

/** The line under the title: the step of a running session, a reason, or the start of the result. */
function sessionWhy(row: SessionPageRow, task: SessionNewestTaskRow | undefined) {
  if (row.__openTasks > 0) return task?.progress?.split("\n")[0];
  if (row.__pendingApproval > 0) return "Waits for the answer of another person";
  if (row.__latestStatus === "failed") return task?.failureReason?.split("\n")[0];
  const { output } = task ?? {};
  return output && output.length >= SESSION_TEXT_CHARS ? `${output}…` : output;
}

/** Adds the wake time to the asks that this person put in Later. */
async function withSnoozes(userId: string, asks: Asks["asks"]): Promise<Asks["asks"]> {
  const idsByType = Map.groupBy(
    asks.flatMap(({ item }) => item.marks),
    (mark) => mark.itemType,
  );
  const states = await Promise.all(
    [...idsByType].map(([itemType, marks]) =>
      listInboxState({
        userId,
        itemType,
        status: "snoozed",
        itemIds: marks.map((mark) => mark.itemId),
      }),
    ),
  );
  const now = new Date().toISOString();
  const wakes = new Map(
    states.flat().map((state) => [`${state.itemType}/${state.itemId}`, state.snoozeUntil]),
  );
  return asks.map((ask) => {
    const [mark] = ask.item.marks;
    const snoozeUntil = wakes.get(`${mark?.itemType}/${mark?.itemId}`);
    return snoozeUntil && snoozeUntil > now ? { ...ask, item: { ...ask.item, snoozeUntil } } : ask;
  });
}

async function approvalAsks(viewer: InboxViewer, showsSessions: boolean): Promise<Asks> {
  const person = await userApprovalResponder(viewer.userId);
  if (!person.ok) return NO_ASKS;

  const rows = await listApprovalRequests({ status: "pending", limit: READ_LIMIT + 1 });
  const pending = rows.slice(0, READ_LIMIT);
  const roles = await approverRoleNames(person.responder, pending);
  const now = new Date();
  const answerable = pending.filter(
    (request) =>
      (!request.expiresAt || new Date(request.expiresAt) > now) &&
      !request.approvals?.some((vote) => viewer.voteKeys.includes(vote.responder)) &&
      isListedApprover(request.approvers as ApproversShape, person.responder, roles),
  );

  const { tasks, roots, readableRoots } = await sourceSessions(
    viewer.userId,
    answerable.flatMap((request) => request.sourceTaskId ?? []),
  );
  const mine = answerable.filter((request) => {
    const { users, roles: listedRoles } = request.approvers as ApproversShape;
    if (users?.length || listedRoles?.length) return true;
    // Nobody is named: the people of the session answer. Without a session, everybody can.
    const root = request.sourceTaskId ? roots.get(request.sourceTaskId) : undefined;
    return !root || readableRoots.has(root.id);
  });
  const names = await getAgentNamesByIds(
    mine.flatMap((request) => tasks.get(request.sourceTaskId ?? "")?.agentId ?? []),
  );

  const readableRoot = (request: ApprovalRequest) => {
    const root = request.sourceTaskId ? roots.get(request.sourceTaskId) : undefined;
    return root && readableRoots.has(root.id) ? root.id : undefined;
  };
  // Oldest first. The rows come newest first with ties in insertion order, which a stable sort keeps.
  const oldestFirst = mine.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
  // One item per session: it shows the oldest question, then the next one.
  const groups = Map.groupBy(
    oldestFirst,
    (request) => (showsSessions && readableRoot(request)) || request.id,
  );
  const asks = [...groups].map(([key, requests]) => {
    const request = requests[0]!;
    const root = readableRoot(request);
    const session = key === root ? root : undefined;
    const startedIn = root ? tasks.get(root)?.source : undefined;
    const agentId = tasks.get(request.sourceTaskId ?? "")?.agentId;
    const agentName = agentId ? names.get(agentId) : undefined;
    const [firstQuestion] = request.questions as { description?: string }[];
    const item: InboxItem = {
      ...BASE_ITEM,
      id: `approval:${request.id}`,
      seeds: [
        ...requests.map(({ id }) => `approval:${id}`),
        ...(session ? [`task:${session}`] : []),
      ],
      source: startedIn ?? (request.workflowRunId ? "workflow" : "swarm"),
      title: request.title,
      why: firstQuestion?.description ?? null,
      agent: agentId && agentName ? { id: agentId, name: agentName } : null,
      at: request.createdAt,
      approval: { id: request.id, workflowRunId: request.workflowRunId },
      sessionCount: session ? 1 : 0,
      marks: [session ? sessionMark(session) : { itemType: "approval", itemId: request.id }],
    };
    return { id: key, item };
  });
  return { asks, truncated: rows.length > READ_LIMIT };
}

/** The given tasks and their session roots, with the roots that `userId` may read. */
async function sourceSessions(userId: string, taskIds: string[]) {
  const roots = await getSessionRoots(taskIds);
  const uniqueRoots = new Map<string, SessionRoot>(
    [...roots.values()].map((root) => [root.id, root]),
  );
  const [rows, access] = await Promise.all([
    getStorage().repos.tasks.listTaskLinkRows([...new Set([...taskIds, ...uniqueRoots.keys()])]),
    Promise.all([...uniqueRoots.values()].map((root) => sessionAccessForRoot(userId, root))),
  ]);
  const readable = [...uniqueRoots.keys()].filter((_, i) => hasSessionAccess(access[i]!, "read"));
  return {
    tasks: new Map(rows.map((row) => [row.id, row])),
    roots,
    readableRoots: new Set(readable),
  };
}

async function credentialAsks(): Promise<Asks> {
  const waits = await listCredentialWaits(READ_LIMIT + 1);
  const asks = waits.slice(0, READ_LIMIT).map(({ id, name, missing, lastUpdatedAt }) => {
    const more = missing.length - NAMED_KEYS;
    const item: InboxItem = {
      ...BASE_ITEM,
      id: `agent:${id}`,
      seeds: [`agent:${id}`],
      source: "swarm",
      title: `${name} waits for credentials`,
      why: missing.length
        ? `Missing ${missing.slice(0, NAMED_KEYS).join(", ")}${more > 0 ? `, +${more}` : ""}`
        : null,
      agent: { id, name },
      at: lastUpdatedAt,
      marks: [{ itemType: "credential_missing", itemId: id }],
    };
    return { id: item.id, item };
  });
  return { asks, truncated: waits.length > READ_LIMIT };
}
