/**
 * What left the inbox of one person, and how it ended. Nothing is stored for it: each page reads
 * the Done marks, the sessions that got quiet or whose thing closed, the failures that a newer run
 * repaired, and the settled questions.
 */
import type { HistoryPage, HistoryPlace } from "@desplega/storage";
import { AUTO_CANCELLED } from "../be/approval-sweeps";
import {
  type ApprovalRequest,
  getApprovalRequestById,
  listInboxState,
  listSettledApprovalRequests,
} from "../be/db";
import { getAgentNamesByIds } from "../be/db/agents";
import {
  describeThings,
  findSessions,
  JOINING,
  type MainObject,
  mainObjectsOf,
  personNames,
  repairsOf,
} from "../be/db/inbox";
import {
  listDoneSessions,
  listSessionPageRows,
  type SessionFilters,
  type SessionPageRow,
} from "../be/db/session-tree";
import { getStorage } from "../be/storage";
import { userApprovalResponder } from "../http/person-responder";
import type { ObjectKind } from "../links/refs";
import { hasWords, searchWords } from "../utils/search-words";
import { z } from "../utils/zod-openapi";
import {
  canWait,
  closedAt,
  type Ended,
  failureAsks,
  failureTitle,
  type Inbox,
  type InboxItem,
  InboxItemSchema,
  type InboxViewer,
  type Need,
  questionAsks,
  questionsOf,
  READ_LIMIT,
  readThreads,
  type Shows,
  sectionsOf,
  seedsOf,
  shortRef,
  type Thread,
  threadItems,
} from "./items";
import { groupByMain, objectKey, type SessionObject } from "./threads";

/** The most sessions about the things of one page. */
const SESSION_LIMIT = 2_000;
/** The most items that a search gives. */
const SEARCH_LIMIT = 30;
/** What a search reads of the things and the failed runs that the person marked Done. */
const SEARCHED_MARKS: HistoryPage = { before: null, limit: 1_000 };
/** The most characters of an answer that the person wrote. */
const ANSWER_CHARS = 400;

export const InboxHistorySchema = z.object({
  items: z
    .array(InboxItemSchema)
    .describe(
      "Each with `ended`, the last one that left first. A failed workflow has the id of its run.",
    ),
  nextCursor: z
    .string()
    .nullable()
    .describe("Null at the end. A page can have fewer items than `limit`, also none."),
  truncated: z
    .boolean()
    .describe(
      "True when unread work on something that closed can be missing. With `q`: when more can match.",
    ),
});
type InboxHistory = z.infer<typeof InboxHistorySchema>;

/** The rows of one read, the last one that left first. When more exist, it stops at `end`. */
type Read<T> = { rows: T[]; end?: HistoryPlace };
type SessionEnd = HistoryPlace & { byHand: boolean; repaired?: boolean; row: SessionPageRow };
/** The end of a failed run or of a question. `rootId`: the session that asked it. */
type AskEnd = HistoryPlace & { ask: InboxItem; ended: Ended; rootId?: string };
type Left = HistoryPlace & { thread: Thread };
type RunFilter = { runIds?: string[]; words?: string[] };

const NOTHING = { rows: [] };
const NEWEST: HistoryPage = { before: null, limit: READ_LIMIT };

const compare = (a: string, b: string) => (a === b ? 0 : a < b ? -1 : 1);
const lastFirst = (a: HistoryPlace, b: HistoryPlace) => compare(b.at, a.at) || compare(b.id, a.id);

const cut = <T extends HistoryPlace>(rows: T[], limit: number): Read<T> =>
  rows.length > limit ? { rows: rows.slice(0, limit), end: rows[limit - 1] } : { rows };

/** Where the reads stop together: down to there, each of them has all its rows. */
const endOf = (reads: Read<HistoryPlace>[]): HistoryPlace | undefined =>
  reads.flatMap(({ end }) => end ?? []).toSorted(lastFirst)[0];

const cursorOf = ({ at, id }: HistoryPlace) => Buffer.from(`${at}|${id}`).toString("base64url");

/** The place that a cursor names, or null when it is not one of ours. */
export function placeOf(cursor: string): HistoryPlace | null {
  const text = Buffer.from(cursor, "base64url").toString();
  const [, at, id] = text.match(/^(\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d[^|]*)\|(.+)$/) ?? [];
  return at && id && !Number.isNaN(Date.parse(at)) ? { at, id } : null;
}

/**
 * One page of the history. What waits, runs or is in Later is not in it. With words in `search`, it
 * is the only page.
 */
export async function inboxHistory(
  viewer: InboxViewer,
  page: HistoryPage,
  search = "",
): Promise<InboxHistory> {
  const { userId } = viewer;
  const { before, limit } = page;
  const words = searchWords(search);
  if (words.length > 0) return searchHistory(viewer, words, Math.min(limit, SEARCH_LIMIT));
  const shows = await sectionsOf(userId);
  const [inbox, sessions, things, runs, questions] = await Promise.all([
    readThreads(viewer),
    shows("sessions") ? doneSessions(userId, {}, page) : NOTHING,
    shows("sessions") ? doneMarks(userId, "to_read", page) : NOTHING,
    shows("workflows") ? doneRuns(viewer, page) : NOTHING,
    shows("approvals") ? settledQuestions(userId, shows, before) : NOTHING,
  ]);
  const closed = closedSessions(inbox);
  const left: HistoryPlace[] = [
    ...sessions.rows.filter(({ id }) => !closed.has(id)),
    ...[...closed.values()].filter((end) => !before || lastFirst(before, end) < 0),
  ];
  const repaired = await repairedRuns(viewer, inbox, page);
  const asks: AskEnd[] = [...runs.rows, ...repaired.rows, ...questions.rows];

  const end = endOf([sessions, things, runs, repaired, questions]);
  const places = [...left, ...things.rows, ...asks]
    .filter((place) => !end || lastFirst(place, end) <= 0)
    .toSorted(lastFirst);
  const ids = new Set(places.slice(0, limit).map(({ id }) => id));
  const isHere = ({ id }: HistoryPlace) => ids.has(id);
  const next = places.length > limit ? places[limit - 1] : end;

  const rootIds = left.filter(isHere).map(({ id }) => id);
  const about = await sessionsAbout(userId, rootIds, things.rows.filter(isHere).map(thingOfMark));
  const threads = await Promise.all([
    leftThings(userId, about, inbox),
    leftAsks(userId, asks.filter(isHere)),
  ]);
  // A thing is on the page of its last end, and on no other one.
  const shown = threads.flat().filter(isHere).toSorted(lastFirst);
  return {
    items: await threadItems(
      viewer,
      shown.map(({ thread }) => thread),
    ),
    nextCursor: next ? cursorOf(next) : null,
    truncated: inbox.mine.truncated,
  };
}

/** The items with all the words, the last one that left first. */
async function searchHistory(
  viewer: InboxViewer,
  words: string[],
  limit: number,
): Promise<InboxHistory> {
  const { userId } = viewer;
  const shows = await sectionsOf(userId);
  const inbox = await readThreads(viewer);
  const [sessions, things, runs, questions] = await Promise.all([
    shows("sessions")
      ? searchSessions(userId, words, closedSessions(inbox))
      : { rows: [], truncated: false },
    shows("sessions") ? searchThings(userId, words) : NOTHING,
    shows("workflows") ? doneRuns(viewer, SEARCHED_MARKS, { words }) : NOTHING,
    shows("approvals") ? settledQuestions(userId, shows, null, words) : NOTHING,
  ]);
  const repaired = await repairedRuns(viewer, inbox, SEARCHED_MARKS, { words });
  const found = new Set([...sessions.rows, ...things.rows].map(({ id }) => id));
  const rootIds = sessions.rows.map(({ id }) => id);
  const about = await sessionsAbout(userId, rootIds, things.rows.map(thingOfMark));
  const left = [
    // The other sessions about one thing are in its item, also without the words.
    ...(await leftThings(userId, about, inbox)).filter(
      ({ thread: { needs, main, text } }) =>
        needs.some(({ id }) => found.has(id)) || (text && main && found.has(objectKey(main))),
    ),
    ...(await leftAsks(userId, [...runs.rows, ...repaired.rows, ...questions.rows])),
  ].toSorted(lastFirst);
  return {
    items: await threadItems(
      viewer,
      left.slice(0, limit).map(({ thread }) => thread),
    ),
    nextCursor: null,
    truncated:
      inbox.mine.truncated ||
      sessions.truncated ||
      left.length > limit ||
      [things, runs, questions].some(({ end }: Read<HistoryPlace>) => end),
  };
}

/** The newest sessions that left and have all the words. */
async function searchSessions(
  userId: string,
  words: string[],
  closed: Map<string, SessionEnd>,
): Promise<{ rows: HistoryPlace[]; truncated: boolean }> {
  const { hits, refs, truncated } = await findSessions(words);
  // Many newer texts have a number too, in a date or an id. So the sessions on it are read apart.
  const [done, numbered] = await Promise.all([
    doneSessions(userId, { rootIds: hits }, NEWEST),
    doneSessions(userId, { rootIds: [...refs.keys()] }, NEWEST),
  ]);
  const all = [...done.rows, ...numbered.rows, ...closed.values()];
  const ends = new Map(all.map((end) => [end.id, end]));
  // The index tells only which sessions can have the words: their texts decide.
  const texts = await getStorage().repos.inbox.listSessionRequests([...ends.keys()]);
  const { rows, end } = cut(
    texts
      .filter(({ id, title, request }) => hasWords(words, [title, request], refs.get(id)))
      .map(({ id }) => ends.get(id)!)
      .toSorted(lastFirst),
    READ_LIMIT,
  );
  return { rows, truncated: truncated || Boolean(done.end ?? numbered.end ?? end) };
}

/** The newest marks on things that have all the words in their title. */
async function searchThings(userId: string, words: string[]): Promise<Read<HistoryPlace>> {
  const { rows, end } = await doneMarks(userId, "to_read", SEARCHED_MARKS);
  const things = await describeThings(rows.map(thingOfMark));
  const named = rows.filter(({ id }) => hasWords(words, [titleOf(things.get(id)!)], [id]));
  return { end, ...cut(named, READ_LIMIT) };
}

/** The item with the need `<kind>:<id>` after it left, as in the history. */
export async function leftItemWith(
  viewer: InboxViewer,
  { kind, id }: { kind: string; id: string },
  rootIds: string[],
): Promise<InboxItem | undefined> {
  const { userId } = viewer;
  const shows = await sectionsOf(userId);
  let left: Left[] = [];
  if (kind === "task" && rootIds.length > 0) {
    left = await leftThings(userId, rootIds, await readThreads(viewer, rootIds));
  } else if (kind === "approval" && shows("approvals")) {
    const request = await getApprovalRequestById(id);
    const settled = request?.resolvedAt ? [request] : [];
    left = await leftAsks(userId, await questionEnds(userId, shows, settled));
  } else if (kind === "workflow" && shows("workflows")) {
    const only = { runIds: [id] };
    const done = await doneRuns(viewer, NEWEST, only);
    const repaired = await repairedRuns(viewer, await readThreads(viewer, []), NEWEST, only);
    left = await leftAsks(userId, [...done.rows, ...repaired.rows]);
  }
  const found = left.find(({ thread }) =>
    thread.needs.some((need) => seedsOf(need).includes(`${kind}:${id}`)),
  );
  return found && (await threadItems(viewer, [found.thread]))[0];
}

/** The Done sessions that the inbox can show: of the same two kinds as in its queue. */
async function doneSessions(
  userId: string,
  filter: SessionFilters,
  { before, limit }: HistoryPage,
): Promise<Read<SessionEnd>> {
  const viewer = { userId, scope: "all" } as const;
  const kinds: SessionFilters[] = [{ tree: true, mine: true }, { status: "failed" }];
  const found = await Promise.all(
    kinds.map((kind) =>
      listDoneSessions({ ...filter, ...kind, viewer }, { before, limit: limit + 1 }),
    ),
  );
  const reads = found.map((rows) => cut(rows, limit));
  const ends = new Map(reads.flatMap(({ rows }) => rows).map((end) => [end.id, end]));
  const rootIds = [...ends.keys()];
  const rows = await listSessionPageRows({ rootIds, viewer, slim: true, limit: rootIds.length });
  return {
    rows: rows
      .filter((row) => canWait(row, userId))
      .map((row) => {
        const { id, at, byHand } = ends.get(row.id)!;
        return { id, at, byHand: byHand === 1, row };
      }),
    end: endOf(reads),
  };
}

/** The sessions on things that closed, and the repaired ones. Work after a close ends it later. */
function closedSessions({ threads, repaired }: Inbox): Map<string, SessionEnd> {
  const ends: SessionEnd[] = threads
    .filter(({ shelf }) => shelf === "closed" || shelf === "done")
    .flatMap(({ needs, at }) =>
      needs.flatMap(({ id, row }) =>
        row ? [{ id, at: [at, row.__lastActivityAt].toSorted()[1]!, byHand: false, row }] : [],
      ),
    );
  for (const end of repaired.sessions) ends.push({ ...end, byHand: false, repaired: true });
  return new Map(ends.map((end) => [end.id, end]));
}

/** The things or the failed runs that the person marked Done. With `ids`, only these. */
async function doneMarks(
  userId: string,
  itemType: "to_read" | "workflow_run",
  { before, limit }: HistoryPage,
  ids?: string[],
): Promise<Read<HistoryPlace>> {
  const { inbox } = getStorage().repos;
  const page = { before, limit: limit + 1 };
  return cut(await inbox.listDoneMarks(userId, itemType, page, ids), limit);
}

/** The id of a mark on a thing is its `objectKey`. */
function thingOfMark({ id }: HistoryPlace): SessionObject {
  const space = id.indexOf(" ");
  return { kind: id.slice(0, space) as ObjectKind, ref: id.slice(space + 1), url: null };
}

/** The title of an item that is about the thing itself. */
const titleOf = (thing: MainObject) => thing.title ?? shortRef(thing);

/** The sessions, and all others about the same things or about one of `things`. */
async function sessionsAbout(userId: string, rootIds: string[], things: SessionObject[]) {
  const mains = await mainObjectsOf(userId, rootIds);
  const { inbox } = getStorage().repos;
  const all = [...mains.values(), ...things];
  const found = await inbox.listObjectSessions(all, JOINING, userId, SESSION_LIMIT);
  return [...new Set([...rootIds, ...found])];
}

/** The sessions that left, those about one thing together. `inbox`: what it shows now. */
async function leftThings(userId: string, rootIds: string[], inbox: Inbox): Promise<Left[]> {
  if (rootIds.length === 0) return [];
  const [done, mains] = await Promise.all([
    doneSessions(userId, { rootIds }, { before: null, limit: rootIds.length }),
    mainObjectsOf(userId, rootIds),
  ]);
  const keys = [...new Set([...mains.values()].map(objectKey))];
  const marks = await doneMarks(userId, "to_read", { before: null, limit: keys.length }, keys);
  const markOf = new Map(marks.rows.map((mark) => [mark.id, mark]));
  const closed = closedSessions(inbox);
  const inInbox = new Set(inbox.threads.flatMap(({ needs }) => needs.map(({ id }) => id)));
  // A repaired failure gets quiet too after some days, and keeps its reason.
  const failures = done.rows.filter(
    ({ byHand, row }) => !byHand && row.__latestStatus === "failed",
  );
  const repairs = await repairsOf(
    userId,
    failures.map(({ id }) => ({ id, rootId: id })),
    mains,
  );
  const ends: SessionEnd[] = [
    ...done.rows
      .filter(({ id }) => !inInbox.has(id))
      .map((end) => (repairs.has(end.id) ? { ...end, repaired: true } : end)),
    ...rootIds.flatMap((id) => closed.get(id) ?? []).filter(({ row }) => canWait(row, userId)),
  ];
  return groupByMain(ends, mains).map((group) => {
    const main = mains.get(group[0]!.id);
    return leftThing(group, main, main && markOf.get(objectKey(main)));
  });
}

/** `mark`: when the person put the thing itself away, and not only its sessions. */
function leftThing(group: SessionEnd[], main?: MainObject, mark?: HistoryPlace): Left {
  const sorted = group.toSorted(
    (a, b) => compare(b.at, a.at) || compare(b.row.__lastActivityAt, a.row.__lastActivityAt),
  );
  const [last] = sorted as [SessionEnd];
  // Only the thing was put away: then it was about what a person said.
  const said = main && mark && mark.at > last.at;
  const byHand = said || last.byHand;
  const closed = main && closedAt(main) && (main.state === "merged" ? "merged" : "closed");
  const needs = sorted.map(({ id, row }): Need => ({ id, state: "done", row }));
  const { id, at } = [...group, ...(mark ? [mark] : [])].toSorted(lastFirst)[0]!;
  const thread: Thread = {
    shelf: "done",
    lane: null,
    lead: needs[0]!,
    needs,
    main,
    at: last.row.__lastActivityAt,
    ...(said && { text: { title: titleOf(main), why: null, failedTaskId: null } }),
    ended: {
      how: byHand ? "done" : (!last.repaired && closed) || "quiet",
      at,
      by: byHand ? "You" : null,
      answer: null,
      ...(!byHand && last.repaired && { repaired: true }),
    },
  };
  return { id, at, thread };
}

/** The failed runs and the questions. A question is about the thing of its session. */
async function leftAsks(userId: string, asks: AskEnd[]): Promise<Left[]> {
  const mains = await mainObjectsOf(
    userId,
    asks.flatMap(({ rootId }) => rootId ?? []),
  );
  return asks.map(({ id, at, ask, ended, rootId }) => {
    const lead: Need = { id: ask.id, state: "done", ask };
    const main = mains.get(rootId ?? "");
    return {
      id,
      at,
      thread: { shelf: "done", lane: null, lead, needs: [lead], main, at: ask.at, ended },
    };
  });
}

/** The failures that the person marked Done. */
async function doneRuns(
  { userId, principal }: InboxViewer,
  page: HistoryPage,
  { runIds, words = [] }: RunFilter = {},
): Promise<Read<AskEnd>> {
  const { rows, end } = await doneMarks(userId, "workflow_run", page, runIds);
  const runs = await getStorage().repos.inbox.listFailures(rows.map(({ id }) => id));
  const failures = runs.filter(({ name }) => hasWords(words, [failureTitle(name)]));
  const asks = await failureAsks(principal, failures);
  return {
    rows: failures.map(({ runId, stands }, i) => {
      const { at } = rows.find(({ id }) => id === runId)!;
      const ended: Ended = { how: "done", at, by: "You", answer: null };
      // It does not come back when a newer failure has its place.
      return runEnd(runId, asks[i]!.item, stands === 1, ended);
    }),
    end,
  };
}

/** The failures that a newer run repaired, and that the person did not mark. */
async function repairedRuns(
  { principal }: InboxViewer,
  inbox: Inbox,
  { before, limit }: HistoryPage,
  { runIds, words = [] }: RunFilter = {},
): Promise<Read<AskEnd>> {
  const { rows, end } = cut(
    inbox.repaired.runs
      .map((run) => ({ id: run.runId, at: run.at, run }))
      .filter(
        (end) =>
          (runIds?.includes(end.id) ?? true) &&
          hasWords(words, [failureTitle(end.run.name)]) &&
          (!before || lastFirst(before, end) < 0),
      )
      .toSorted(lastFirst),
    limit,
  );
  const asks = await failureAsks(
    principal,
    rows.map(({ run }) => run),
  );
  return {
    rows: rows.map(({ id, at, run }, i) => {
      const ended: Ended = { how: "quiet", at, by: null, answer: null, repaired: true };
      return runEnd(id, asks[i]!.item, run.comesBack, ended);
    }),
    end,
  };
}

/** Two failures can be of one workflow, so the run names each. */
function runEnd(runId: string, item: InboxItem, comesBack: boolean, ended: Ended): AskEnd {
  const id = `workflow:${runId}`;
  const ask = { ...item, id, seeds: [id], marks: comesBack ? item.marks : [] };
  return { id: runId, at: ended.at, ask, ended };
}

/**
 * Questions of a muted workflow are only in it when the person ended them. A Discard with the shared
 * key does not say who it was, so it stays out.
 */
async function settledQuestions(
  userId: string,
  shows: Shows,
  before: HistoryPlace | null,
  words: string[] = [],
): Promise<Read<AskEnd>> {
  const requests = await listSettledApprovalRequests({ before, limit: READ_LIMIT + 1 }, words);
  const { end } = cut(
    requests.map(({ id, resolvedAt }) => ({ id, at: resolvedAt! })),
    READ_LIMIT,
  );
  // The query finds a word also in the middle of another one.
  const matching = requests
    .slice(0, READ_LIMIT)
    .filter((request) => hasWords(words, [request.title, questionsOf(request)[0]?.label]));
  const [ends, muted] = await Promise.all([
    questionEnds(userId, shows, matching),
    listInboxState({ userId, itemType: "workflow", status: "dismissed" }),
  ]);
  const mutedIds = new Set(muted.map(({ itemId }) => itemId));
  const rows = ends.filter(
    ({ ask, ended }) => ended.by === "You" || !mutedIds.has(ask.asker?.id ?? ""),
  );
  return { rows, end };
}

/** Those of the settled questions that waited for this person. */
async function questionEnds(
  userId: string,
  shows: Shows,
  requests: ApprovalRequest[],
): Promise<AskEnd[]> {
  const person = await userApprovalResponder(userId);
  if (!person.ok || person.responder.kind !== "user") return [];
  const actors = requests.flatMap(({ resolvedBy }) => resolvedBy ?? []);
  const claims = requests.flatMap((request) => claimOf(request) ?? []);
  const [asks, people, agents] = await Promise.all([
    questionAsks(userId, person.responder, shows, requests),
    personNames(userId, [...actors, ...claims]),
    getAgentNamesByIds(actors),
  ]);
  const requestOf = new Map(requests.map((request) => [request.id, request]));
  return asks.map(({ id, item, rootId }) => {
    const ended = endOfQuestion(requestOf.get(id)!, item, people, agents);
    return { id, at: ended.at, ask: { ...item, endsAt: null, marks: [] }, ended, rootId };
  });
}

/** The name that came with the last answer. The shared key itself stores only "operator". */
const claimOf = ({ approvals }: ApprovalRequest) => approvals?.at(-1)?.claimedRespondedBy ?? null;

function endOfQuestion(
  request: ApprovalRequest,
  { asker, agent }: InboxItem,
  people: ReadonlyMap<string, string>,
  agents: ReadonlyMap<string, string>,
): Ended {
  const { status, resolvedBy, resolutionReason } = request;
  const person = people.get(resolvedBy ?? "") ?? null;
  const end = (how: Ended["how"], by: string | null = null, answer: string | null = null) => ({
    how,
    at: request.resolvedAt!,
    by,
    answer,
  });
  if (status === "timeout") return end("expired");
  if (status !== "cancelled") {
    const claim = claimOf(request);
    return end("answered", person ?? people.get(claim ?? "") ?? claim, answerOf(request));
  }
  if (person || resolvedBy === "operator") return end("discarded", person);
  if (resolutionReason?.startsWith(AUTO_CANCELLED)) return end("expired");
  return end("withdrawn", agents.get(resolvedBy ?? "") ?? asker?.name ?? agent?.name ?? null);
}

/** The answer in words, when the request was one question. */
function answerOf(request: ApprovalRequest): string | null {
  const [question, ...others] = questionsOf(request);
  const answer = (request.responses as Record<string, unknown> | null)?.[question?.id ?? ""];
  if (!question || others.length > 0 || answer == null || question.type === "config") return null;
  if (question.type === "approval") {
    return (answer as { approved: boolean }).approved ? "Approve" : "Reject";
  }
  if (typeof answer === "boolean") return answer ? "Yes" : "No";
  const labelOf = (value: unknown) =>
    question.options?.find((option) => option.value === value)?.label ?? String(value);
  return [answer].flat().map(labelOf).join(", ").slice(0, ANSWER_CHARS);
}
