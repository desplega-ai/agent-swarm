/**
 * Reads what the sessions of an inbox are about (the PR, the issue, the page and so on), and what
 * people said about it.
 */
import { type FailedWorkflowRow, TASK_FTS_COMPLETE } from "@desplega/storage";
import {
  isVcsObject,
  mainObjectOf,
  objectKey,
  type SessionObject,
  sourceOfObject,
  THREAD_LIMIT,
} from "../../inbox/threads";
import { type ObjectKind, RELATION_NAMES, RELATIONS } from "../../links/refs";
import { isRbacEnabled } from "../../rbac";
import { swarmNamesAt } from "../../vcs/bot-names";
import type { VcsProvider } from "../../vcs/types";
import { getUserGrant } from "../rbac-roles";
import { getStorage } from "../storage";
import { getUserIdentities } from "../users";
import { UNREAD_CURSOR } from "./session-tree";

/** The relations that say what a session worked on. */
export const JOINING = RELATION_NAMES.filter((name) => RELATIONS[name].joins);
const STATE_VERBS = ["opened", "ready", "reopened", "closed", "merged"];
const CHECK_VERBS = ["checks-passed", "checks-failed"];
const PERSON_VERBS = ["commented", "approved", "changes-requested"];
/** The most sessions that a search takes from the index. */
const SEARCH_HITS = 5000;
/** The most words that a search asks the index for: each one is a read of it. */
const INDEXED_WORDS = 6;
/** The kinds with a name that the session groups can look up too. */
const NAMED_KINDS = ["app", "page", "schedule", "script", "workflow"] as const;

export type MainObject = {
  kind: ObjectKind;
  ref: string;
  /** Only for things outside the swarm. The dashboard builds the others from the ref. */
  url: string | null;
  title: string | null;
  /** A PR or an issue without an event has none. */
  state: "open" | "merged" | "closed" | null;
  /** When it got this state. */
  stateAt: string | null;
  /** When the checks failed, if the newest result of a PR is a failure. */
  checksFailedAt: string | null;
};

/** What another person did last on a thing. */
export type PersonEvent = {
  who: string;
  verb: string;
  /** The comment or the review itself, when the provider tells it. */
  url: string | null;
  at: string;
  /** When the swarm heard of it: a delivery can come hours later. */
  storedAt: string;
};

/** `person`: who commented on a file. A code host has only the name of the account. */
type PersonEventData = { url?: string; person?: string };

/** The main object of each session that has one. All sessions must be ones that `userId` can read. */
export async function mainObjectsOf(
  userId: string,
  rootIds: string[],
): Promise<Map<string, MainObject>> {
  const { inbox } = getStorage().repos;
  const rows = await inbox.listSessionObjects(rootIds, JOINING);
  const mayOpenApps = !rows.some(isOfApp) || (await canOpenApps(userId));
  const linked = rows
    .filter((row) => mayOpenApps || !isOfApp(row))
    .map((row) => ({ ...row, kind: row.kind as ObjectKind }));
  const bySession = Map.groupBy(linked, (row) => row.rootId);

  // A PR or an issue wins without a count.
  const shareable = [...bySession.values()].filter((objects) => !objects.some(isVcsObject)).flat();
  const counts = await inbox.countObjectSessions(
    unique(shareable),
    JOINING,
    userId,
    THREAD_LIMIT + 1,
  );
  const sessions = new Map(counts.map((row) => [objectKey(row), row.sessions]));
  const mains = [...bySession].flatMap(([rootId, objects]) => {
    const main = mainObjectOf(objects, sessions);
    return main ? [{ ...main, rootId }] : [];
  });

  const things = await describeThings(unique(mains));
  return new Map(
    mains.map(({ rootId, url, ...main }) => [rootId, { ...things.get(objectKey(main))!, url }]),
  );
}

/**
 * When a newer run repaired each failure, by the id of the failed session or run. What `userId`
 * brought back is not in it.
 */
export async function repairsOf(
  userId: string,
  rootIds: string[],
  mains: ReadonlyMap<string, SessionObject>,
  runs: FailedWorkflowRow[] = [],
): Promise<Map<string, string>> {
  const failures = [
    ...rootIds.map((id) => ({ id, thing: mains.get(id) ?? null })),
    ...runs.map(({ runId, rootId }) => ({ id: runId, thing: mains.get(rootId ?? "") ?? null })),
  ];
  const mine = { userId, back: UNREAD_CURSOR };
  const rows = await getStorage().repos.inbox.listRepairs(failures, JOINING, mine);
  return new Map(rows.map(({ id, at }) => [id, at]));
}

/** The things with their title and state, by `objectKey`. */
export async function describeThings(things: SessionObject[]): Promise<Map<string, MainObject>> {
  const { inbox } = getStorage().repos;
  const tracked = things.filter(isVcsObject);
  const [states, checks, names] = await Promise.all([
    inbox.listNewestEvents(tracked, STATE_VERBS),
    inbox.listNewestEvents(tracked, CHECK_VERBS),
    namesOf(things),
  ]);
  const stateOf = new Map(states.map((event) => [objectKey(event), event]));
  const checksOf = new Map(checks.map((event) => [objectKey(event), event]));
  return new Map(
    things.map(({ kind, ref, url }) => {
      const key = objectKey({ kind, ref });
      const state = stateOf.get(key);
      const check = checksOf.get(key);
      return [
        key,
        {
          kind,
          ref,
          url,
          title: titleOf(state?.data) ?? titleOf(check?.data) ?? names.get(key) ?? null,
          state: state ? stateName(state.verb) : null,
          stateAt: state?.occurredAt ?? null,
          checksFailedAt: check?.verb === "checks-failed" ? check.occurredAt : null,
        },
      ];
    }),
  );
}

/**
 * The names of people, by their id, their email or their name: an answer over the shared key tells
 * only one of the last two. `userId` is "You".
 */
export async function personNames(userId: string, keys: string[]): Promise<Map<string, string>> {
  const people = await getStorage().repos.inbox.listPersonNames(keys);
  return new Map(
    keys.flatMap((key) => {
      const person =
        people.find(({ id }) => id === key) ??
        people.find(({ email }) => email === key) ??
        people.find(({ name }) => name === key);
      return person ? [[key, person.id === userId ? "You" : person.name]] : [];
    }),
  );
}

/**
 * What another person said last on each of the things since `since`. A thing on which `userId`
 * was the last one to say something is not in it: they answered already.
 */
export async function newestPersonEvents(
  userId: string,
  things: Iterable<SessionObject>,
  since: string,
): Promise<Map<string, PersonEvent>> {
  const { inbox } = getStorage().repos;
  const heard = unique([...things]).filter((thing) => isVcsObject(thing) || thing.kind === "file");
  if (heard.length === 0) return new Map();
  const [identities, [viewer]] = await Promise.all([
    getUserIdentities(userId),
    inbox.listPersonNames([userId]),
  ]);
  const found = await Promise.all(
    [...Map.groupBy(heard, (thing) => sourceOfObject(thing)!)].map(async ([source, some]) => {
      // Bitbucket and Azure DevOps name a person by the display name, and not by the account.
      const accounts = identities.filter(({ kind }) => kind === source);
      const own = [viewer?.name ?? "", ...accounts.map(({ externalId }) => externalId)].map(
        (name) => name.toLowerCase(),
      );
      const isVcs = isVcsObject(some[0]!);
      const newest = await inbox.listNewestPersonEvents(some, PERSON_VERBS, {
        since,
        exceptActors: isVcs
          ? swarmNamesAt(source as VcsProvider).map((name) => name.toLowerCase())
          : [],
      });
      const rows = newest
        .map((row) => ({ ...row, data: JSON.parse(row.data ?? "{}") as PersonEventData }))
        .filter(({ actor, data }) =>
          isVcs ? !own.includes(actor.toLowerCase()) : data.person !== userId,
        );
      const people = await inbox.listPeopleByLogin(source, [
        ...new Set(rows.map((row) => row.actor)),
      ]);
      const nameOf = new Map(people.map(({ login, name }) => [login, name]));
      return rows.map((row): [string, PersonEvent] => [
        objectKey(row),
        {
          who: nameOf.get(row.actor) ?? row.actor,
          verb: row.verb,
          url: row.data.url ?? null,
          at: row.occurredAt,
          storedAt: row.createdAt,
        },
      ]);
    }),
  );
  return new Map(found.flat());
}

/**
 * `hits`: the newest sessions that can have all the words, or nothing when the index can not tell.
 * The caller compares the texts. `refs`: the pull requests and issues with one of the words as
 * their number, by session. `truncated`: more can exist, also while the index is not complete.
 */
export async function findSessions(words: string[]) {
  const { inbox, tasks } = getStorage().repos;
  const limit = SEARCH_HITS + 1;
  // The index is slow for one letter, because too many words start with it.
  const indexed = words
    .filter((word) => word.length > 1)
    .toSorted((a, b) => b.length - a.length)
    .slice(0, INDEXED_WORDS);
  const numbers = words.filter((word) => /^\d+$/.test(word));
  const [hits, linked, indexedThrough] = await Promise.all([
    indexed.length > 0 ? tasks.searchRootTasks(indexed, limit) : undefined,
    inbox.listNumberedSessions(numbers, JOINING, limit),
    tasks.getTaskFtsIndexedThrough(),
  ]);
  const refs = new Map<string, string[]>();
  for (const { id, ref } of linked) refs.set(id, [...(refs.get(id) ?? []), ref]);
  return {
    hits,
    refs,
    truncated:
      hits?.length === limit || linked.length === limit || indexedThrough !== TASK_FTS_COMPLETE,
  };
}

const unique = <T extends { kind: string; ref: string }>(objects: T[]) => [
  ...new Map(objects.map((object) => [objectKey(object), object])).values(),
];

const stateName = (verb: string) => (verb === "merged" || verb === "closed" ? verb : "open");

function titleOf(data: string | null | undefined): string | undefined {
  return data ? (JSON.parse(data) as { title?: string }).title : undefined;
}

export const isOfApp = ({ kind }: { kind: string }) =>
  kind === "app" || kind === "app-row" || kind === "app-query";

/** The rule of `GET /api/apps/{id}` for a person. */
export async function canOpenApps(userId: string): Promise<boolean> {
  if (!isRbacEnabled()) return true;
  const { grantsAll, verbs } = await getUserGrant(userId);
  return grantsAll || verbs.has("app.use") || verbs.has("app.read");
}

/** Names by `objectKey`: a row of an app has the name of its app, and a file its last part. */
async function namesOf(things: { kind: string; ref: string }[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  for (const thing of things) {
    if (thing.kind === "file") names.set(objectKey(thing), thing.ref.split("/").at(-1)!);
  }
  await Promise.all(
    NAMED_KINDS.map(async (kind) => {
      const wanted = things.filter((thing) => (isOfApp(thing) ? "app" : thing.kind) === kind);
      if (wanted.length === 0) return;
      const idOf = ({ ref }: { ref: string }) => ref.split("/")[0]!;
      const ids = [...new Set(wanted.map(idOf))];
      const rows = await getStorage().repos.sessions.listResourceNames(kind, ids);
      const nameOf = new Map(rows.map((row) => [row.id, row.name]));
      for (const thing of wanted) {
        const name = nameOf.get(idOf(thing).toLowerCase());
        if (name) names.set(objectKey(thing), name);
      }
    }),
  );
  return names;
}
