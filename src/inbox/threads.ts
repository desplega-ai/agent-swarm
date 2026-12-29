/** Which sessions belong together: those with the same main object. Pure: no database. */
import type { ObjectKind } from "../links/refs";

/**
 * A PR or an issue always holds a thread. Anything else only while at most this many sessions made
 * or changed it. One swarm has a page that 53 sessions changed: that is a shared page, and not one
 * piece of work.
 */
export const THREAD_LIMIT = 8;

export type SessionObject = { kind: ObjectKind; ref: string; url: string | null };

export const objectKey = ({ kind, ref }: { kind: string; ref: string }) => `${kind} ${ref}`;

/** Things at a VCS provider. They open and close, and each is one piece of work. */
export const isVcsObject = ({ kind }: { kind: string }) =>
  kind === "pull-request" || kind === "issue";

/** Where a thing lives. Null for the kinds that say less than where the work started. */
export function sourceOfObject({ kind, ref }: { kind: string; ref: string }): string | null {
  if (isVcsObject({ kind })) return ref.split("|")[0]!;
  if (kind === "app-row" || kind === "app-query") return "app";
  return kind === "file" || kind === "page" || kind === "app" ? kind : null;
}

/**
 * The one thing that a session is about: its newest PR, else its newest issue, else the newest
 * other thing that not too many sessions share. `objects` come newest first. `sessions` counts the
 * sessions per `objectKey`.
 */
export function mainObjectOf<T extends SessionObject>(
  objects: readonly T[],
  sessions: ReadonlyMap<string, number>,
): T | undefined {
  return (
    objects.find(({ kind }) => kind === "pull-request") ??
    objects.find(({ kind }) => kind === "issue") ??
    objects.find((object) => (sessions.get(objectKey(object)) ?? 0) <= THREAD_LIMIT)
  );
}

/**
 * Groups what has the same main object, by its id. What has none stays alone. It stops there: the
 * other things that a session touched do not pull in more sessions.
 */
export function groupByMain<T extends { id: string }>(
  needs: readonly T[],
  mains: ReadonlyMap<string, SessionObject>,
): T[][] {
  const groups = Map.groupBy(needs, ({ id }) => {
    const main = mains.get(id);
    return main ? objectKey(main) : id;
  });
  return [...groups.values()];
}
