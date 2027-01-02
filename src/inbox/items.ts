import {
  type FailedWorkflowRow,
  SESSION_ANSWER_CHARS,
  SESSION_TEXT_CHARS,
  type SessionNewestTaskRow,
} from "@desplega/storage";
import { effectiveSource } from "../assets/source-key";
import { approvalRequestAutoCancellationDays } from "../be/approval-sweeps";
import { type ApprovalRequest, listApprovalRequests, listInboxState } from "../be/db";
import { getAgentNamesByIds, listCredentialWaits } from "../be/db/agents";
import {
  describeThings,
  type MainObject,
  mainObjectsOf,
  newestPersonEvents,
  type PersonEvent,
  repairsOf,
} from "../be/db/inbox";
import {
  listSessionPageRows,
  type SessionFilters,
  type SessionPageRow,
} from "../be/db/session-tree";
import { rowToAgentTaskSummary } from "../be/db/tasks/read";
import { getWorkflowRunSummary } from "../be/db/workflow-runs";
import { getUserSections } from "../be/rbac-roles";
import {
  getSessionRoots,
  hasSessionAccess,
  type SessionRoot,
  sessionAccessForRoot,
} from "../be/session-shares";
import { getStorage } from "../be/storage";
import { getTaskCitationsForTasks, TaskCitationSchema } from "../be/task-citations";
import {
  type ApprovalQuestion,
  type ApproversShape,
  approverRoleNames,
  isListedApprover,
} from "../http/approval-requests";
import { type ApprovalResponder, userApprovalResponder } from "../http/person-responder";
import { OBJECT_KINDS, objectRefsInText, RELATION_NAMES } from "../links/refs";
import { decide, isRbacEnabled } from "../rbac";
import type { DashboardSectionId } from "../rbac/sections";
import type { RbacPrincipal } from "../rbac/types";
import { type InboxItemState, InboxItemTypeSchema } from "../types";
import { citedIndices, type TaskCitation } from "../utils/task-citations";
import { z } from "../utils/zod-openapi";
import { ontologyRunReadError } from "../workflows/ontology-access";
import { asksOf } from "./asks";
import { groupByMain, isVcsObject, objectKey, sourceOfObject } from "./threads";

/** The most rows one read of the inbox loads per kind of need. */
export const READ_LIMIT = 200;
/** Missing keys an item names. The others are a number, as on Home. */
const NAMED_KEYS = 3;
/** A failed session that the person looked at stays a problem for this long. */
const PROBLEM_DAYS = 7;
/** Merged and closed things stay on the Closed shelf for this long. */
const CLOSED_DAYS = 14;
/** What people said before that does not come to the inbox. */
const SAID_DAYS = 14;
/** A failed run of a workflow is a problem for this long. */
const FAILED_RUN_DAYS = 3;
const FAILED_RUN_LIMIT = 200;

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
      .describe("A question, a reason, a step, or a result: its first 2,000 characters"),
    citations: z
      .array(TaskCitationSchema)
      .optional()
      .describe(
        "What the `[citation:N]` markers in `why` cite. Only there when it cites something.",
      ),
    ask: z
      .object({
        needs: z.boolean(),
        text: z.string().nullable().describe("One line of at most 90 characters"),
      })
      .optional()
      .describe(
        "What the finished result in `why` needs from the person, as a small model read it. Only in the lane `review`, and only when the swarm knows it: treat an item without it as one that needs something.",
      ),
    agent: z.object({ id: z.string(), name: z.string() }).nullable(),
    asker: z
      .object({
        kind: z.enum(["workflow", "tool", "agent"]),
        id: z.string().nullable(),
        name: z.string().nullable(),
      })
      .nullable()
      .describe(
        "Who asked for it: a workflow, another tool of this person (over MCP), or an agent in the name of this person. Null for all others. A workflow has no name for a person who does not see Workflows.",
      ),
    question: z.string().nullable().describe("The start of the first question that waits"),
    choice: z
      .object({
        questionId: z.string(),
        type: z.enum(["single-select", "boolean", "approval"]),
        options: z
          .array(z.object({ value: z.string(), label: z.string() }))
          .describe("Empty for `boolean` and `approval`"),
      })
      .nullable()
      .describe("The answers to pick from, when one pick of one person answers all of it"),
    endsAt: z
      .string()
      .nullable()
      .describe("When the question ends without an answer. Null when it waits forever."),
    at: z
      .string()
      .describe(
        "When the need started. For a session: its last activity. For an agent without credentials: its last report. For a closed thing: when it closed. For something a person said: when they said it.",
      ),
    main: InboxThingSchema.nullable().describe(
      "What the sessions of this item are about. Sessions with the same main thing are one item.",
    ),
    about: InboxThingSchema.nullable().describe(
      "The one pull request or issue that the text of a question names. Only for a question without a session. It has a title only when this person can read a session about it.",
    ),
    approval: z.object({ id: z.string(), workflowRunId: z.string().nullable() }).nullable(),
    failedTaskId: z
      .string()
      .nullable()
      .describe("The failed task of a session, when the person may start it again"),
    sessionCount: z.number().int(),
    marks: z
      .array(z.object({ itemType: InboxItemTypeSchema, itemId: z.string() }))
      .describe(
        "The inbox-state rows that belong to this item. Empty in the history when it can not come back.",
      ),
    snoozeUntil: z.string().nullable(),
    closedReason: z.enum(["merged", "closed"]).nullable(),
    ended: z
      .object({
        how: z
          .enum([
            "done",
            "answered",
            "discarded",
            "withdrawn",
            "expired",
            "merged",
            "closed",
            "quiet",
          ])
          .describe(
            "`withdrawn`: the workflow or the agent that asked ended it. `quiet`: it left by itself after some quiet time.",
          ),
        at: z
          .string()
          .describe(
            "When it ended. With `repaired`: when the newer run ended. For all other `quiet` ones, and for some things that closed more than 14 days ago: the last activity.",
          ),
        by: z.string().nullable().describe('"You", a name, or null when nobody is known'),
        answer: z
          .string()
          .nullable()
          .describe("The label of the picked answer, or the text, when it was one question"),
        repaired: z
          .boolean()
          .optional()
          .describe(
            "True for a failure whose work a newer run of the workflow did, or a retry in the same run. `how` is then `quiet`.",
          ),
      })
      .optional()
      .describe("How it left the inbox. Only in the history, and with `ended=true`."),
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
  queueTruncated: z
    .boolean()
    .describe(
      "True when a read of the queue was cut, or when `limit` cut its list. What people said on older Done work does not count.",
    ),
  muted: z
    .array(z.object({ id: z.string(), name: z.string().nullable() }))
    .describe(
      "The workflows that this person muted, the last one first. Their questions stay in the queue and in its count. Mute one with `PATCH /api/inbox-state`, the type `workflow` and the status `dismissed`. The status `open` ends it.",
    ),
});

type Shelf = z.infer<typeof InboxShelfSchema>;
export type InboxItem = z.infer<typeof InboxItemSchema>;
export type Ended = NonNullable<InboxItem["ended"]>;
type SessionRows = { rows: SessionPageRow[]; truncated: boolean };

/** One thing that can need the person: a session, an approval without one, an agent, a workflow. */
export type Need = {
  /** The root task of a session. For the others, the id of their item. */
  id: string;
  /** `done`: by hand, by itself after some quiet hours, or because a newer run repaired it. */
  state: "open" | "later" | "done";
  row?: SessionPageRow;
  /** The item of everything that is not a session. */
  ask?: InboxItem;
};
type Asks = { asks: { id: string; item: InboxItem }[]; truncated: boolean };
/** `mark`: what the person did with it. */
type FailedRun = FailedWorkflowRow & { mark?: InboxItemState };

/** What belongs together, and where it shows. */
export type Thread = {
  /** `done` is only for the history: such a thread is on no shelf. */
  shelf: Shelf | "done";
  lane: InboxItem["lane"];
  /** The need that gives the item its text. */
  lead: Need;
  needs: Need[];
  main: MainObject | undefined;
  at: string;
  /** The text of a thread that is not about its lead. */
  text?: Pick<InboxItem, "title" | "why" | "failedTaskId">;
  /** What a person said about `main`. Done and Later are then on `main`, and not on its sessions. */
  said?: PersonEvent;
  /** Its lead is a finished result, and no person wrote about `main` since the viewer looked. */
  mayAsk?: boolean;
  /** When the thread comes back, if its own needs do not tell it. */
  wakesAt?: string;
  ended?: Ended;
};

type Marks = ReadonlyMap<string, InboxItemState>;

export type InboxViewer = {
  userId: string;
  /** Who the request is for the access checks of workflow runs: the person, or the shared key. */
  principal: RbacPrincipal;
  /** The names under which approvals store an answer of this request. */
  voteKeys: readonly string[];
  /** Whether the request may start a task again in a session that nobody owns. */
  changesOwnerless: boolean;
};

/** The fields that approvals, credentials and workflows share or do not use. */
const BASE_ITEM = {
  lane: "blocking",
  asker: null,
  about: null,
  question: null,
  choice: null,
  endsAt: null,
  main: null,
  approval: null,
  failedTaskId: null,
  sessionCount: 0,
  snoozeUntil: null,
  closedReason: null,
} as const;

const NO_ASKS: Asks = { asks: [], truncated: false };
const NO_ROWS: SessionRows = { rows: [], truncated: false };
const NO_RUNS: { rows: FailedRun[]; truncated: boolean } = { rows: [], truncated: false };

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

/** Tells which sections of the dashboard the role of this person has. */
export async function sectionsOf(userId: string) {
  const sections = isRbacEnabled() ? await getUserSections(userId) : null;
  return (section: DashboardSectionId) => !sections || sections.includes(section);
}

export type Shows = Awaited<ReturnType<typeof sectionsOf>>;

export type Inbox = Awaited<ReturnType<typeof readThreads>>;

/** All threads of one person, and the repaired failures. With `rootIds`, of these sessions only. */
export async function readThreads(viewer: InboxViewer, rootIds?: string[]) {
  const { userId } = viewer;
  const shows = await sectionsOf(userId);
  const sessions = (filter: SessionFilters) =>
    shows("sessions") ? sessionRows(userId, { ...filter, rootIds }) : NO_ROWS;
  const [approvals, credentials, workflows, mine, failed, snoozed, done] = await Promise.all([
    shows("approvals") ? approvalAsks(viewer, shows) : NO_ASKS,
    shows("agents") ? credentialAsks() : NO_ASKS,
    shows("workflows") ? failedRuns(userId) : NO_RUNS,
    sessions({ tree: true, mine: true, triage: "open" }),
    sessions({ status: "failed", triage: "open" }),
    sessions({ triage: "later" }),
    sessions({ tree: true, mine: true, triage: "done" }),
  ]);

  const needs = new Map<string, Need>();
  const addAsks = (asks: Asks["asks"]) => {
    for (const { id, item } of asks) {
      needs.set(id, { id, state: item.snoozeUntil ? "later" : "open", ask: item });
    }
  };
  addAsks(await withSnoozes(userId, [...approvals.asks, ...credentials.asks]));
  const addRows = (rows: SessionPageRow[], state: Need["state"]) => {
    for (const row of rows) needs.set(row.id, { id: row.id, state, ...needs.get(row.id), row });
  };
  addRows(newestFirst([...mine.rows, ...failed.rows.filter((r) => isProblem(r, userId))]), "open");
  addRows(newestFirst(snoozed.rows), "later");
  addRows(newestFirst(done.rows), "done");

  // The session of a failed run only tells what the run was about: nothing of it shows.
  const ofRuns = workflows.rows.flatMap(({ rootId }) => rootId ?? []);
  const abouts = await mainObjectsOf(userId, [...new Set([...needs.keys(), ...ofRuns])]);
  const mains = new Map([...abouts].filter(([id]) => needs.has(id)));
  const problems = [...needs.values()].filter(
    ({ state, row }) => state === "open" && row && isProblem(row, userId),
  );
  const failedIds = problems.map(({ id }) => id);
  const repairs = await repairsOf(userId, failedIds, abouts, workflows.rows);
  for (const need of problems) if (repairs.has(need.id)) need.state = "done";
  const sorted = sortRuns(workflows.rows, repairs);
  addAsks(await failureAsks(viewer.principal, sorted.shown));

  const people = await peopleOn(userId, [...mains.values()]);
  const marks = await marksOf(userId, mains, people);
  const threads = groupByMain([...needs.values()], mains).flatMap((group) => {
    const main = mains.get(group[0]!.id);
    return threadOf(group, main, main && people.get(objectKey(main)), marks, userId) ?? [];
  });
  // What a person said on its thing can bring it back.
  const inThreads = new Set(threads.flatMap((thread) => thread.needs.map(({ id }) => id)));
  const ofSessions = problems.flatMap(({ id, row }) => {
    const at = repairs.get(id);
    return at && row && !inThreads.has(id) ? { id, at, row } : [];
  });
  const fixed = { sessions: ofSessions, runs: sorted.repaired };
  return { threads, fixed, approvals, credentials, workflows, mine, failed, snoozed, done, shows };
}

/**
 * What waits for one person: approvals to answer (oldest first), agents without
 * credentials, then problems, results and what people said (newest first). Sessions
 * about the same thing are one item, together with their approvals. Done and Later
 * are the rows that Sessions uses too.
 */
export async function inboxFor(
  viewer: InboxViewer,
  { shelf, limit }: { shelf: Shelf; limit: number },
): Promise<z.infer<typeof InboxSchema>> {
  const { threads, approvals, credentials, workflows, mine, failed, snoozed, done, shows } =
    await readThreads(viewer);
  const onShelf = (name: Shelf) => threads.filter((thread) => thread.shelf === name);

  const shown = inOrder(onShelf(shelf), shelf);
  const items = await threadItems(viewer, shown.slice(0, limit));
  // An older Done session is on something that closed long ago, and an older failure is no problem.
  const cutsDone = leavesOut(done, CLOSED_DAYS);
  const asks = [approvals, credentials, workflows];
  const cutsQueue =
    leavesOut(failed, PROBLEM_DAYS) || [...asks, mine].some((read) => read.truncated);
  const cutsList = items.length < shown.length;
  const cut = {
    queue: cutsDone || cutsQueue,
    working: mine.truncated,
    later: cutsDone || [...asks, snoozed].some((read) => read.truncated),
    closed: cutsDone || mine.truncated,
  } satisfies Record<Shelf, boolean>;
  return {
    items,
    counts: {
      queue: onShelf("queue").length,
      working: onShelf("working").length,
      later: onShelf("later").length,
      closed: onShelf("closed").length,
    },
    truncated: cut[shelf] || cutsList,
    queueTruncated: cutsQueue || (shelf === "queue" && cutsList),
    muted: await mutedWorkflows(viewer.userId, shows("workflows")),
  };
}

/** Whether the read, newest first, left out sessions of the last days. */
const leavesOut = ({ rows, truncated }: SessionRows, days: number) =>
  truncated && rows.at(-1)!.__lastActivityAt > daysAgo(days);

/** What this person muted, without the workflows that do not exist any more. */
async function mutedWorkflows(userId: string, showsNames: boolean) {
  const marks = await listInboxState({ userId, itemType: "workflow", status: "dismissed" });
  const names = await workflowNames(marks.map((mark) => mark.itemId));
  return marks.flatMap(({ itemId: id }) => {
    const name = names.get(id);
    return name === undefined ? [] : { id, name: showsNames ? name : null };
  });
}

async function workflowNames(ids: string[]): Promise<ReadonlyMap<string, string | null>> {
  if (ids.length === 0) return new Map();
  const rows = await getStorage().repos.sessions.listResourceNames("workflow", ids);
  return new Map(rows.map(({ id, name }) => [id, name]));
}

/** The item with the need `seed`, as in the list, when it is about one of these sessions or none. */
export async function inboxItemWith(
  viewer: InboxViewer,
  seed: string,
  rootIds: string[],
): Promise<InboxItem | undefined> {
  const { threads } = await readThreads(viewer, rootIds);
  const thread = threads.find(
    ({ shelf, needs }) => shelf !== "done" && needs.some((need) => seedsOf(need).includes(seed)),
  );
  return thread && (await threadItems(viewer, [thread]))[0];
}

export const seedsOf = ({ id, ask }: Need) => ask?.seeds ?? [`task:${id}`];

const newestFirst = (rows: SessionPageRow[]) =>
  rows.toSorted((a, b) => b.__lastActivityAt.localeCompare(a.__lastActivityAt));

/** What people said on the things in the last days, and before that on the ones in Later. */
async function peopleOn(
  userId: string,
  things: MainObject[],
): Promise<ReadonlyMap<string, PersonEvent>> {
  const [recent, inLater] = await Promise.all([
    newestPersonEvents(userId, things, daysAgo(SAID_DAYS)),
    laterIds(userId, "to_read", SAID_DAYS, [...new Set(things.map(objectKey))]),
  ]);
  const older = things.filter((thing) => {
    const key = objectKey(thing);
    return inLater.includes(key) && !recent.has(key);
  });
  const everything = new Date(0).toISOString();
  return new Map([...(await newestPersonEvents(userId, older, everything)), ...recent]);
}

/**
 * What this person put in Later, until some days after it came back, by itself or by hand: a
 * thing that gets old in Later must not disappear.
 */
async function laterIds(
  userId: string,
  itemType: InboxItemState["itemType"],
  days: number,
  itemIds?: string[],
): Promise<string[]> {
  if (itemIds?.length === 0) return [];
  const [snoozed, open] = await Promise.all(
    (["snoozed", "open"] as const).map((status) =>
      listInboxState({ userId, itemType, status, itemIds }),
    ),
  );
  const since = daysAgo(days);
  return [
    ...snoozed!.filter((mark) => (mark.snoozeUntil ?? "") > since),
    ...open!.filter((mark) => mark.lastUpdatedAt > since),
  ].map((mark) => mark.itemId);
}

/**
 * What the person did with the things that closed or that people talk about, and with the sessions
 * on them, by the id of the row.
 */
async function marksOf(
  userId: string,
  mains: ReadonlyMap<string, MainObject>,
  people: ReadonlyMap<string, PersonEvent>,
): Promise<Marks> {
  const ids = new Set<string>();
  for (const [rootId, main] of mains) {
    const key = objectKey(main);
    if (closedAt(main) || people.has(key)) ids.add(key).add(rootId);
  }
  if (ids.size === 0) return new Map();
  const rows = await listInboxState({ userId, itemType: "to_read", itemIds: [...ids] });
  return new Map(rows.map((row) => [row.itemId, row]));
}

export const closedAt = ({ state, stateAt }: MainObject) =>
  state === "merged" || state === "closed" ? stateAt : null;

const isPutAway = (mark: InboxItemState | undefined) =>
  mark?.status === "done" || mark?.status === "dismissed";

const isAsleep = (mark: InboxItemState | undefined) =>
  mark?.status === "snoozed" && (mark.snoozeUntil ?? "") > new Date().toISOString();

/** The last time that the person looked at it or put it away. A Later that ended does not count. */
function lastMarkAt(mark: InboxItemState | undefined): string {
  if (!mark) return "";
  return isPutAway(mark) || isAsleep(mark) ? mark.lastUpdatedAt : (mark.lastReadAt ?? "");
}

/** What a person said, when it is news: the viewer did nothing with the thing or its sessions since. */
function saidThread(
  group: Need[],
  main: MainObject,
  said: PersonEvent,
  marks: Marks,
): Thread | null {
  const lead = group.find((need) => need.row && !need.ask);
  const mark = marks.get(objectKey(main));
  const seenAt = group.flatMap(({ id, row }) => [
    row?.__lastActivityAt ?? "",
    lastMarkAt(marks.get(id)),
  ]);
  if (!lead || said.at <= (closedAt(main) ?? "") || seenAt.some((at) => at >= said.storedAt)) {
    return null;
  }
  const isNews = lastMarkAt(mark) < said.storedAt;
  if (!isNews && !isAsleep(mark)) return null;
  const title = `${said.who} ${SAID[said.verb]} ${shortRef(main)}`;
  return {
    ...(isNews
      ? { shelf: "queue", lane: "outside" }
      : { shelf: "later", lane: null, wakesAt: mark?.snoozeUntil }),
    lead,
    needs: group,
    main,
    at: said.at,
    text: { title, why: main.title, failedTaskId: null },
    said,
  };
}

/** Where a thread shows, or null when nothing in it needs the person or tells them something. */
function threadOf(
  group: Need[],
  main: MainObject | undefined,
  said: PersonEvent | undefined,
  marks: Marks,
  userId: string,
): Thread | null {
  const open = group.filter(({ state }) => state === "open");
  const later = group.filter(({ state }) => state === "later");
  const closed = main && closedAt(main);
  // Done by hand: it left the inbox before its thing closed.
  const isQuiet = ({ id, state, row }: Need) =>
    state === "done" && row && isFinished(row) && !isPutAway(marks.get(id));
  const thread = (
    shelf: Thread["shelf"],
    lane: InboxItem["lane"],
    lead: Need,
    at?: string,
  ): Thread => ({
    shelf,
    lane,
    lead,
    // Later and Done must also mark the quiet ones, or those take the item to Closed.
    needs: group.filter((need) => need.state !== "done" || (closed && isQuiet(need))),
    main,
    at: at ?? lead.row?.__lastActivityAt ?? lead.ask?.at ?? "",
  });

  const ask = open.find((need) => need.ask);
  if (ask?.ask) return thread("queue", ask.ask.lane, ask, ask.ask.at);
  const working = open.find(({ row }) => row && isWorking(row));
  if (working) return thread("working", null, working);
  const failed = open.find(({ row }) => row && isProblem(row, userId));
  if (failed) return thread("queue", "problem", failed);

  const finished = open.find(({ row }) => row && isFinished(row));
  const news = main && said ? saidThread(group, main, said, marks) : null;
  // What a person wrote can answer what the result asks.
  const review = (lead: Need): Thread => ({
    ...thread("queue", "review", lead),
    mayAsk: news?.lane !== "outside",
  });
  if (closed) {
    const back = marks.get(objectKey(main));
    const takenBack = back?.status === "open" && back.lastUpdatedAt > closed;
    // A person wrote in it after the close, so its result is an answer. It can be an older session.
    const answer = open.find(
      ({ row }) => row && isFinished(row) && (row.__lastHumanAt ?? "") > closed,
    );
    const shown = answer ?? (takenBack ? finished : undefined);
    if (shown) return review(shown);
    if (news) return news;
    const left = finished ?? group.find(isQuiet);
    if (left && closed > daysAgo(CLOSED_DAYS)) return thread("closed", null, left, closed);
  } else {
    const own = open.find(({ row }) => row && isFinished(row) && isOwn(row, userId));
    if (own && main?.checksFailedAt) {
      const title = `Checks failed on ${shortRef(main)}`;
      const text = { title, why: main.title, failedTaskId: null };
      return { ...thread("queue", "problem", own, main.checksFailedAt), text };
    }
    if (finished) return review(finished);
  }
  if (news) return news;
  if (later[0]) return thread("later", null, later[0]);
  // Its thing closed long ago, but Sessions does not count it as Done: only the history has it.
  return closed && finished ? thread("done", null, finished, closed) : null;
}

const SAID: Record<string, string> = {
  commented: "commented on",
  approved: "approved",
  "changes-requested": "asked for changes on",
};

/** "shop#482", or "shop!482" for a merge request on GitLab. */
export function shortRef({ kind, ref }: MainObject): string {
  const name = ref.split("/").at(-1)!;
  return kind === "pull-request" && ref.startsWith("gitlab|") ? name.replace("#", "!") : name;
}

const LANES: InboxItem["lane"][] = ["blocking", "problem", "review", "outside"];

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
function wakeOf({ needs, wakesAt }: Thread): string {
  if (wakesAt) return wakesAt;
  const wakes = needs.flatMap(({ row, ask }) => ask?.snoozeUntil ?? row?.__snoozeUntil ?? []);
  return wakes.toSorted()[0] ?? "";
}

/** A task still runs, or the session waits for the answer of somebody else. */
function isWorking(row: SessionPageRow): boolean {
  return row.__openTasks > 0 || row.__pendingApproval > 0;
}

/** Whether the inbox can show the session. A cancelled one waits for nobody. */
export const canWait = (row: SessionPageRow, userId: string) =>
  isWorking(row) || isFinished(row) || (row.__latestStatus === "failed" && isOwn(row, userId));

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

export async function threadItems(viewer: InboxViewer, threads: Thread[]): Promise<InboxItem[]> {
  const roots = threads.flatMap(({ lead }) => (lead.ask ? [] : [lead.id]));
  const newest = roots.length
    ? await getStorage().repos.sessions.listSessionNewestTasks(roots)
    : [];
  const tasks = new Map(newest.map((task) => [task.root_id, task]));
  const citing = threads.flatMap(({ lead: { id, row }, text }) => {
    const { output, outputTaskId } = tasks.get(id) ?? {};
    const cites = !text && row && showsOutput(row) && citedIndices(output ?? "").size > 0;
    return (cites && outputTaskId) || [];
  });
  const askers = threads.flatMap(({ lead }) => lead.row?.creatorAgentId ?? []);
  const askTaskOf = ({ mayAsk, lead }: Thread) =>
    (mayAsk && tasks.get(lead.id)?.outputTaskId) || undefined;
  const [names, citations, asks] = await Promise.all([
    getAgentNamesByIds([...newest.flatMap((task) => task.agentId ?? []), ...askers]),
    getTaskCitationsForTasks(citing),
    asksOf(threads.flatMap((thread) => askTaskOf(thread) ?? [])),
  ]);

  return threads.map((thread): InboxItem => {
    const { shelf, lane, lead, main, at, text, said, ended } = thread;
    const item = lead.ask ?? sessionItem(viewer, lead.row!, tasks.get(lead.id), names, citations);
    const needs = [lead, ...thread.needs.filter((need) => need !== lead)];
    const marks = said ? [] : needs.flatMap((need) => need.ask?.marks ?? [sessionMark(need.id)]);
    // "Back" also marks a thing that closed, or that a person talked about: its sessions alone do
    // not say why. Any other thing would bring its old comments back too.
    const isBack = shelf === "closed" || (shelf === "done" && !lead.ask);
    if (main && (said || (isBack && (text || closedAt(main))))) {
      marks.push(sessionMark(objectKey(main)));
    }
    const ask = asks.get(askTaskOf(thread) ?? "");
    return {
      ...item,
      ...text,
      ...(ask ? { ask } : {}),
      lane,
      at,
      source: (main && sourceOfObject(main)) ?? item.source,
      seeds: needs.flatMap(seedsOf),
      main: main ? thingOf(main, said?.url ?? main.url) : null,
      sessionCount: needs.reduce((sum, need) => sum + (need.ask?.sessionCount ?? 1), 0),
      marks,
      snoozeUntil: shelf === "later" ? wakeOf(thread) : null,
      closedReason: shelf === "closed" && main?.state !== "open" ? (main?.state ?? null) : null,
      ...(ended ? { ended } : {}),
    };
  });
}

const thingOf = ({ kind, ref, title, state }: MainObject, url: string | null) => ({
  kind,
  ref,
  title,
  url,
  state,
});

const sessionMark = (itemId: string): InboxItem["marks"][number] => ({
  itemType: "to_read",
  itemId,
});

function sessionItem(
  viewer: InboxViewer,
  row: SessionPageRow,
  task: SessionNewestTaskRow | undefined,
  names: ReadonlyMap<string, string>,
  citations: ReadonlyMap<string, TaskCitation[]>,
): Omit<InboxItem, "seeds" | "marks" | "at"> {
  const root = rowToAgentTaskSummary(row);
  const why = sessionWhy(row, task) ?? null;
  const used = citedIndices(why ?? "");
  const cited = citations.get(task?.outputTaskId ?? "")?.filter(({ index }) => used.has(index));
  const agentName = task?.agentId ? names.get(task.agentId) : undefined;
  const failed = row.__latestStatus === "failed" && !isWorking(row);
  const isMine = row.requestedByUserId === viewer.userId;
  const mayRetry =
    (isMine || viewer.changesOwnerless) &&
    decide({ principal: viewer.principal, verb: "task.create.own", source: "http" }).allow;
  const source = effectiveSource(row.key, row.source, row.taskType);
  return {
    ...BASE_ITEM,
    id: `task:${row.id}`,
    source,
    title: root.title?.trim() || root.task,
    why,
    ...(cited?.length ? { citations: cited } : {}),
    agent: task?.agentId && agentName ? { id: task.agentId, name: agentName } : null,
    asker: isMine && source === "mcp" ? mcpAsker(row.creatorAgentId, names) : null,
    failedTaskId: failed && mayRetry ? (task?.id ?? null) : null,
  };
}

/** Agents and the other tools of a person both start work over MCP. Only an agent has an id. */
const mcpAsker = (agentId: string | null, names: ReadonlyMap<string, string>) => ({
  kind: agentId ? ("agent" as const) : ("tool" as const),
  id: agentId,
  name: names.get(agentId ?? "") ?? null,
});

/** The `why` of the session is its result, and not a step or a reason. */
const showsOutput = (row: SessionPageRow) => !isWorking(row) && row.__latestStatus !== "failed";

/** The text under the title: the step of a running session, a reason, or the result. */
function sessionWhy(row: SessionPageRow, task: SessionNewestTaskRow | undefined) {
  if (row.__openTasks > 0) return task?.progress?.split("\n")[0];
  if (row.__pendingApproval > 0) return "Waits for the answer of another person";
  if (row.__latestStatus === "failed") return task?.failureReason?.split("\n")[0];
  const { output } = task ?? {};
  return output && output.length >= SESSION_ANSWER_CHARS ? `${output}…` : output;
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

async function approvalAsks(viewer: InboxViewer, shows: Shows): Promise<Asks> {
  const person = await userApprovalResponder(viewer.userId);
  if (!person.ok) return NO_ASKS;

  const rows = await listApprovalRequests({ status: "pending", limit: READ_LIMIT + 1 });
  const now = new Date();
  const pending = rows.slice(0, READ_LIMIT);
  const open = pending.filter(
    (request) =>
      (!request.expiresAt || new Date(request.expiresAt) > now) &&
      !request.approvals?.some((vote) => viewer.voteKeys.includes(vote.responder)),
  );
  const found = await questionAsks(viewer.userId, person.responder, shows, open);
  // One item per session: it shows the oldest question, then the next one.
  const groups = Map.groupBy(found, ({ id, rootId }) => rootId ?? id);
  const asks = [...groups].map(([id, group]) => {
    const { item, rootId } = group[0]!;
    if (!rootId) return { id, item };
    const seeds = [...group.flatMap((ask) => ask.item.seeds), `task:${rootId}`];
    return { id, item: { ...item, seeds, sessionCount: 1, marks: [sessionMark(rootId)] } };
  });
  return { asks, truncated: rows.length > READ_LIMIT };
}

/** Those of the requests that the person may answer, the oldest first. `rootId`: who asked. */
export async function questionAsks(
  userId: string,
  responder: ApprovalResponder,
  shows: Shows,
  asked: ApprovalRequest[],
): Promise<{ id: string; item: InboxItem; rootId?: string }[]> {
  const roles = await approverRoleNames(responder, asked);
  const answerable = asked.filter(({ approvers }) =>
    isListedApprover(approvers as ApproversShape, responder, roles),
  );

  const { tasks, roots, readableRoots } = await sourceSessions(
    userId,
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
  const sessionOf = (request: ApprovalRequest) =>
    shows("sessions") ? readableRoot(request) : undefined;
  // Oldest first. The rows come newest first with ties in insertion order, which a stable sort keeps.
  const oldestFirst = mine.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
  const [askers, abouts] = await Promise.all([
    askingWorkflows(mine, shows("workflows")),
    // A question of a session is about the main thing of the session.
    thingsInText(
      userId,
      mine.filter((request) => !sessionOf(request)),
      shows("sessions"),
    ),
  ]);
  return oldestFirst.map((request) => {
    const root = readableRoot(request);
    const started = root ? tasks.get(root) : undefined;
    const agentId = tasks.get(request.sourceTaskId ?? "")?.agentId;
    const agentName = agentId ? names.get(agentId) : undefined;
    const [firstQuestion] = questionsOf(request);
    const item: InboxItem = {
      ...BASE_ITEM,
      id: `approval:${request.id}`,
      seeds: [`approval:${request.id}`],
      source: started
        ? effectiveSource(started.key, started.source, started.taskType)
        : request.workflowRunId
          ? "workflow"
          : "swarm",
      title: request.title,
      why: firstQuestion?.description ?? null,
      agent: agentId && agentName ? { id: agentId, name: agentName } : null,
      asker: askers.get(request.workflowRunId ?? "") ?? null,
      about: abouts.get(request.id) ?? null,
      question: firstQuestion?.label.slice(0, SESSION_TEXT_CHARS) ?? null,
      choice: choiceOf(request),
      endsAt: endOf(request),
      at: request.createdAt,
      approval: { id: request.id, workflowRunId: request.workflowRunId },
      marks: [{ itemType: "approval", itemId: request.id }],
    };
    return { id: request.id, item, rootId: sessionOf(request) };
  });
}

export const questionsOf = (request: ApprovalRequest) => request.questions as ApprovalQuestion[];

/** The workflows whose runs ask the questions, by the id of the run. */
async function askingWorkflows(
  requests: ApprovalRequest[],
  showsNames: boolean,
): Promise<ReadonlyMap<string, InboxItem["asker"]>> {
  const runIds = requests.flatMap(({ workflowRunId }) => workflowRunId ?? []);
  if (runIds.length === 0) return new Map();
  const runs = await getStorage().repos.workflows.listRunSummariesByIds(runIds);
  const names = showsNames ? await workflowNames(runs.map((run) => run.workflowId)) : new Map();
  return new Map(
    runs.map(({ id, workflowId }) => [
      id,
      { kind: "workflow", id: workflowId, name: names.get(workflowId) ?? null },
    ]),
  );
}

/**
 * The one pull request or issue that the text of each question names, by the id of the request. Its
 * title is only for a person who can read a session about it. Its state is for everybody, as in
 * `POST /api/vcs/link-states`.
 */
async function thingsInText(
  userId: string,
  requests: ApprovalRequest[],
  showsSessions: boolean,
): Promise<ReadonlyMap<string, InboxItem["about"]>> {
  const named = requests.flatMap((request) => {
    const texts = questionsOf(request).flatMap(({ label, description }) => [label, description]);
    const [ref, ...others] = objectRefsInText([request.title, ...texts].join("\n")).filter(
      isVcsObject,
    );
    return ref && others.length === 0 ? { ...ref, url: ref.url ?? null, id: request.id } : [];
  });
  const { inbox } = getStorage().repos;
  const [things, sessions] = await Promise.all([
    describeThings(named),
    showsSessions ? inbox.countObjectSessions(named, RELATION_NAMES, userId, 1) : [],
  ]);
  const known = new Set(sessions.filter((row) => row.sessions > 0).map(objectKey));
  return new Map(
    named.map((ref) => {
      const thing = thingOf(things.get(objectKey(ref))!, ref.url);
      return [ref.id, known.has(objectKey(ref)) ? thing : { ...thing, title: null }];
    }),
  );
}

function choiceOf(request: ApprovalRequest): InboxItem["choice"] {
  const [question, ...others] = questionsOf(request);
  const { policy } = request.approvers as ApproversShape;
  if (!question || others.length > 0 || policy !== "any") return null;
  const { id: questionId, type, options = [] } = question;
  if (type === "boolean" || type === "approval") return { questionId, type, options: [] };
  if (type !== "single-select") return null;
  return { questionId, type, options: options.map(({ value, label }) => ({ value, label })) };
}

/** Its own time limit, else the day on which the sweep cancels it. */
function endOf({ expiresAt, createdAt }: ApprovalRequest): string | null {
  if (expiresAt) return expiresAt;
  const days = approvalRequestAutoCancellationDays();
  return days ? new Date(Date.parse(createdAt) + days * 86_400_000).toISOString() : null;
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

/** The runs that failed in the last days, and older ones from Later. The newest of a workflow first. */
async function failedRuns(userId: string): Promise<typeof NO_RUNS> {
  const { inbox } = getStorage().repos;
  const [recent, fromLater] = await Promise.all([
    inbox.listFailedRuns(daysAgo(FAILED_RUN_DAYS), FAILED_RUN_LIMIT + 1),
    laterIds(userId, "workflow_run", FAILED_RUN_DAYS).then((runIds) =>
      inbox.listFailures(runIds.slice(0, FAILED_RUN_LIMIT)),
    ),
  ]);
  const standing = fromLater.filter(({ stands }) => stands === 1);
  const shown = [...recent.slice(0, FAILED_RUN_LIMIT), ...standing];
  const rows = [...new Map(shown.map((row) => [row.runId, row])).values()];
  if (rows.length === 0) return NO_RUNS;
  const itemIds = rows.map((row) => row.runId);
  const marks = await listInboxState({ userId, itemType: "workflow_run", itemIds });
  const markOf = new Map(marks.map((mark) => [mark.itemId, mark]));
  return {
    rows: rows.map((row) => ({ ...row, mark: markOf.get(row.runId) })),
    truncated: recent.length > FAILED_RUN_LIMIT,
  };
}

/**
 * The one failure that each workflow shows, and the ones that newer runs repaired. When one run
 * repaired many, only the newest of them was in the queue. Done, Later and Back win: only a person
 * writes the status `open` for a run.
 */
function sortRuns(rows: FailedRun[], repairs: ReadonlyMap<string, string>) {
  const shown: FailedRun[] = [];
  // `comesBack`: no newer failure has its place in the queue.
  const repaired: (FailedRun & { at: string; comesBack: boolean })[] = [];
  const isKept = (mark: FailedRun["mark"]) =>
    isPutAway(mark) || isAsleep(mark) || mark?.status === "open";
  for (const runs of Map.groupBy(rows, (run) => run.id).values()) {
    const place = runs.findIndex(({ runId, mark }) => !repairs.has(runId) || isKept(mark));
    const stands = runs[place];
    if (stands && !isPutAway(stands.mark)) shown.push(stands);
    for (const [i, run] of runs.entries()) {
      const at = repairs.get(run.runId);
      const isNewest = runs.findIndex(({ runId }) => repairs.get(runId) === at) === i;
      if (!at || !isNewest || isKept(run.mark)) continue;
      repaired.push({ ...run, at, comesBack: !stands || i < place });
    }
  }
  return { shown, repaired };
}

export const failureTitle = (workflow: string) => `${workflow} failed`;

/** The items of failed runs, in the order of the runs. */
export function failureAsks(principal: RbacPrincipal, failures: FailedRun[]) {
  return Promise.all(
    failures.map(async ({ id, name, runId, error, failedAt, mark }) => {
      const item: InboxItem = {
        ...BASE_ITEM,
        lane: "problem",
        id: `workflow:${id}`,
        // The history names a failure by its run.
        seeds: [`workflow:${id}`, `workflow:${runId}`],
        source: "workflow",
        title: failureTitle(name),
        why: error && (await readsRun(principal, runId)) ? error.split("\n")[0]! : null,
        agent: null,
        asker: { kind: "workflow", id, name },
        at: failedAt,
        marks: [{ itemType: "workflow_run", itemId: runId }],
        snoozeUntil: (isAsleep(mark) && mark?.snoozeUntil) || null,
      };
      return { id: item.id, item };
    }),
  );
}

/** An error can repeat the row or task that started the run, so it has the access rule of the run. */
async function readsRun(principal: RbacPrincipal, runId: string) {
  const run = await getWorkflowRunSummary(runId);
  return !!run && !(await ontologyRunReadError(principal, run));
}
