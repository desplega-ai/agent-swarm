import { listApprovalRequests } from "../be/db";
import { getAgentNamesByIds, listCredentialWaits } from "../be/db/agents";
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
import { InboxItemTypeSchema } from "../types";
import { z } from "../utils/zod-openapi";

/** The most rows one read of the inbox loads per kind of need. */
const READ_LIMIT = 200;
/** Missing keys an item names. The others are a number, as on Home. */
const NAMED_KEYS = 3;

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
    title: z.string(),
    why: z.string().nullable(),
    agent: z.object({ id: z.string(), name: z.string() }).nullable(),
    at: z
      .string()
      .describe("When the need started. For an agent without credentials: its last report."),
    main: InboxThingSchema.nullable(),
    approval: z.object({ id: z.string(), workflowRunId: z.string().nullable() }).nullable(),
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

type InboxItem = z.infer<typeof InboxItemSchema>;
type Needs = { items: InboxItem[]; truncated: boolean };

export type InboxViewer = {
  userId: string;
  /** The names under which approvals store an answer of this request. */
  voteKeys: readonly string[];
};

/** The fields that approvals and credentials share or do not use. */
const BASE_ITEM = {
  lane: "blocking",
  main: null,
  approval: null,
  sessionCount: 0,
  snoozeUntil: null,
  closedReason: null,
} as const;

/** What waits for one person: first their approvals, oldest first, then agents without credentials. */
export async function inboxFor(
  viewer: InboxViewer,
  { shelf, limit }: { shelf: z.infer<typeof InboxShelfSchema>; limit: number },
): Promise<z.infer<typeof InboxSchema>> {
  const sections = isRbacEnabled() ? await getUserSections(viewer.userId) : null;
  const none: Needs = { items: [], truncated: false };
  const [approvals, credentials] = await Promise.all([
    !sections || sections.includes("approvals") ? approvalNeeds(viewer) : none,
    !sections || sections.includes("agents") ? credentialNeeds() : none,
  ]);
  const queue = [...approvals.items, ...credentials.items];
  // Nothing goes to the other shelves yet: they need Later, Done and running sessions.
  const items = shelf === "queue" ? queue.slice(0, limit) : [];
  return {
    items,
    counts: { queue: queue.length, working: 0, later: 0, closed: 0 },
    truncated:
      approvals.truncated ||
      credentials.truncated ||
      (shelf === "queue" && items.length < queue.length),
  };
}

async function approvalNeeds(viewer: InboxViewer): Promise<Needs> {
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

  // Oldest first. The rows come newest first with ties in insertion order, which a stable sort keeps.
  const oldestFirst = mine.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
  const items = oldestFirst.map((request): InboxItem => {
    const root = request.sourceTaskId ? roots.get(request.sourceTaskId) : undefined;
    const startedIn = root && readableRoots.has(root.id) ? tasks.get(root.id)?.source : undefined;
    const agentId = tasks.get(request.sourceTaskId ?? "")?.agentId;
    const agentName = agentId ? names.get(agentId) : undefined;
    const [firstQuestion] = request.questions as { description?: string }[];
    return {
      ...BASE_ITEM,
      id: `approval:${request.id}`,
      seeds: [`approval:${request.id}`],
      source: startedIn ?? (request.workflowRunId ? "workflow" : "swarm"),
      title: request.title,
      why: firstQuestion?.description ?? null,
      agent: agentId && agentName ? { id: agentId, name: agentName } : null,
      at: request.createdAt,
      approval: { id: request.id, workflowRunId: request.workflowRunId },
      marks: [{ itemType: "approval", itemId: request.id }],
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
