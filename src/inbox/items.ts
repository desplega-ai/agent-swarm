import { SESSION_TEXT_CHARS, type SessionNewestTaskRow } from "@desplega/storage";
import { type ApprovalRequest, listApprovalRequests, listInboxState } from "../be/db";
import { getAgentNamesByIds, listCredentialWaits } from "../be/db/agents";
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
import { InboxItemTypeSchema } from "../types";
import { z } from "../utils/zod-openapi";

/** The most rows one read of the inbox loads per kind of need. */
const READ_LIMIT = 200;
/** Missing keys an item names. The others are a number, as on Home. */
const NAMED_KEYS = 3;
/** A failed session that the person looked at stays a problem for this long. */
const PROBLEM_DAYS = 7;

export const InboxShelfSchema = z.enum(["queue", "working", "later", "closed"]);

const InboxThingSchema = z
  .object({
    kind: z.enum(OBJECT_KINDS),
    ref: z.string(),
    title: z.string().nullable(),
    url: z.string().nullable(),
    state: z.string().nullable(),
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
      .describe('Where the need comes from: "slack", "schedule", "workflow", "swarm" and others'),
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
        "When the need started. For a session: its last activity. For an agent without credentials: its last report.",
      ),
    main: InboxThingSchema.nullable(),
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
type InboxItem = z.infer<typeof InboxItemSchema>;
type Needs = { items: InboxItem[]; truncated: boolean };
type SessionRows = { rows: SessionPageRow[]; truncated: boolean };
type SessionNeed = { lane: InboxItem["lane"]; row: SessionPageRow };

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

const NO_NEEDS: Needs = { items: [], truncated: false };
const NO_ROWS: SessionRows = { rows: [], truncated: false };

/**
 * What waits for one person: approvals to answer (oldest first), agents without
 * credentials, then failed and finished sessions (newest first). An approval and
 * its session are one item. Done and Later are the rows that Sessions uses too.
 */
export async function inboxFor(
  viewer: InboxViewer,
  { shelf, limit }: { shelf: Shelf; limit: number },
): Promise<z.infer<typeof InboxSchema>> {
  const sections = isRbacEnabled() ? await getUserSections(viewer.userId) : null;
  const shows = (section: DashboardSectionId) => !sections || sections.includes(section);
  const sessions = (filter: SessionFilters) =>
    shows("sessions") ? sessionRows(viewer.userId, filter) : NO_ROWS;
  const [approvals, credentials, mine, failed, snoozed] = await Promise.all([
    shows("approvals") ? approvalNeeds(viewer, shows("sessions")) : NO_NEEDS,
    shows("agents") ? credentialNeeds() : NO_NEEDS,
    sessions({ tree: true, mine: true, triage: "open" }),
    sessions({ status: "failed", triage: "open" }),
    sessions({ triage: "later" }),
  ]);
  const needs = await splitLater(viewer.userId, [...approvals.items, ...credentials.items]);

  // A session with an approval to answer is in the queue through that approval.
  const asked = new Set(approvals.items.flatMap((item) => item.seeds));
  const pick = (
    lane: InboxItem["lane"],
    rows: SessionRows,
    belongs: (r: SessionPageRow) => boolean,
  ) =>
    rows.rows
      .filter((row) => !asked.has(`task:${row.id}`) && belongs(row))
      .map((row): SessionNeed => ({ lane, row }));
  const freshSince = new Date(Date.now() - PROBLEM_DAYS * 86_400_000).toISOString();
  const problems = pick(
    "problem",
    failed,
    (row) =>
      !isWorking(row) &&
      (!row.requestedByUserId || row.requestedByUserId === viewer.userId) &&
      (row.__readState === "unread" || row.__lastActivityAt > freshSince),
  );
  const results = pick(
    "review",
    mine,
    (row) => !isWorking(row) && row.__latestStatus === "completed",
  );

  const shelves = {
    queue: {
      needs: needs.open,
      sessions: [...problems, ...results],
      truncated: [approvals, credentials, mine, failed].some((read) => read.truncated),
    },
    working: { needs: [], sessions: pick(null, mine, isWorking), truncated: mine.truncated },
    later: {
      needs: needs.later,
      sessions: pick(null, snoozed, () => true),
      truncated: [approvals, credentials, snoozed].some((read) => read.truncated),
    },
    // Items that leave through a merged or closed pull request come with the threads.
    closed: { needs: [], sessions: [], truncated: false },
  } satisfies Record<Shelf, { needs: InboxItem[]; sessions: SessionNeed[]; truncated: boolean }>;
  const count = (name: Shelf) => shelves[name].needs.length + shelves[name].sessions.length;

  const shown = shelves[shelf];
  const items = shown.needs.slice(0, limit);
  items.push(...(await sessionItems(viewer, shown.sessions.slice(0, limit - items.length))));
  if (shelf === "later") {
    items.sort((a, b) => (a.snoozeUntil ?? "").localeCompare(b.snoozeUntil ?? ""));
  }
  return {
    items,
    counts: {
      queue: count("queue"),
      working: count("working"),
      later: count("later"),
      closed: count("closed"),
    },
    truncated: shown.truncated || items.length < count(shelf),
  };
}

/** A task still runs, or the session waits for the answer of somebody else. */
function isWorking(row: SessionPageRow): boolean {
  return row.__openTasks > 0 || row.__pendingApproval > 0;
}

async function sessionRows(userId: string, filter: SessionFilters): Promise<SessionRows> {
  const rows = await listSessionPageRows({
    ...filter,
    viewer: { userId, scope: "all" },
    slim: true,
    limit: READ_LIMIT + 1,
  });
  return { rows: rows.slice(0, READ_LIMIT), truncated: rows.length > READ_LIMIT };
}

async function sessionItems(viewer: InboxViewer, needs: SessionNeed[]): Promise<InboxItem[]> {
  if (!needs.length) return [];
  const newest = await getStorage().repos.sessions.listSessionNewestTasks(
    needs.map(({ row }) => row.id),
  );
  const tasks = new Map(newest.map((task) => [task.root_id, task]));
  const names = await getAgentNamesByIds(newest.flatMap((task) => task.agentId ?? []));

  return needs.map(({ lane, row }): InboxItem => {
    const root = rowToAgentTaskSummary(row);
    const task = tasks.get(row.id);
    const agentName = task?.agentId ? names.get(task.agentId) : undefined;
    const failed = row.__latestStatus === "failed" && !isWorking(row);
    const mayRetry = row.requestedByUserId === viewer.userId || viewer.changesOwnerless;
    return {
      ...BASE_ITEM,
      id: `task:${row.id}`,
      seeds: [`task:${row.id}`],
      lane,
      source: row.source,
      title: root.title?.trim() || root.task,
      why: sessionWhy(row, task) ?? null,
      agent: task?.agentId && agentName ? { id: task.agentId, name: agentName } : null,
      at: row.__lastActivityAt,
      failedTaskId: failed && mayRetry ? (task?.id ?? null) : null,
      sessionCount: 1,
      marks: [{ itemType: "to_read", itemId: row.id }],
      snoozeUntil: row.__readState === "later" ? row.__snoozeUntil : null,
    };
  });
}

/** The line under the title: the step of a running session, a reason, or the start of the result. */
function sessionWhy(row: SessionPageRow, task: SessionNewestTaskRow | undefined) {
  if (row.__openTasks > 0) return task?.progress?.split("\n")[0];
  if (row.__pendingApproval > 0) return "Waits for the answer of another person";
  if (row.__latestStatus === "failed") return task?.failureReason?.split("\n")[0];
  const { output } = task ?? {};
  return output && output.length >= SESSION_TEXT_CHARS ? `${output}…` : output;
}

/** Takes the needs out that this person put in Later, until their time comes. */
async function splitLater(userId: string, items: InboxItem[]) {
  const idsByType = Map.groupBy(
    items.flatMap((item) => item.marks),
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
  const open: InboxItem[] = [];
  const later: InboxItem[] = [];
  for (const item of items) {
    const [mark] = item.marks;
    const snoozeUntil = wakes.get(`${mark?.itemType}/${mark?.itemId}`);
    if (snoozeUntil && snoozeUntil > now) later.push({ ...item, lane: null, snoozeUntil });
    else open.push(item);
  }
  return { open, later };
}

async function approvalNeeds(viewer: InboxViewer, showsSessions: boolean): Promise<Needs> {
  const person = await userApprovalResponder(viewer.userId);
  if (!person.ok) return { items: [], truncated: false };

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
  const items = [...groups].map(([key, requests]): InboxItem => {
    const request = requests[0]!;
    const root = readableRoot(request);
    const session = key === root ? root : undefined;
    const startedIn = root ? tasks.get(root)?.source : undefined;
    const agentId = tasks.get(request.sourceTaskId ?? "")?.agentId;
    const agentName = agentId ? names.get(agentId) : undefined;
    const [firstQuestion] = request.questions as { description?: string }[];
    return {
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
      marks: [
        session
          ? { itemType: "to_read", itemId: session }
          : { itemType: "approval", itemId: request.id },
      ],
    };
  });
  return { items, truncated: rows.length > READ_LIMIT };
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

async function credentialNeeds(): Promise<Needs> {
  const waits = await listCredentialWaits(READ_LIMIT + 1);
  const items = waits
    .slice(0, READ_LIMIT)
    .map(({ id, name, missing, lastUpdatedAt }): InboxItem => {
      const more = missing.length - NAMED_KEYS;
      return {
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
    });
  return { items, truncated: waits.length > READ_LIMIT };
}
