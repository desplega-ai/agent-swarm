import { z } from "zod";
import { type AccessPerson, commonAccess, commonAccessText } from "../be/access-summary";
import { getUserById } from "../be/db";
import { renderIdentity, resolveIdentity } from "../be/identity";
import { getUserAccess, type UserAccess } from "../be/rbac-roles";
import { listSessionPeople } from "../be/session-shares";
import { isRbacEnabled } from "../rbac";
import {
  SlackParticipantTrustSchema,
  type TaskSlackParticipants,
  UserCommsPrefsSchema,
  UserSchema,
} from "../types";
import { getUserCommsPrefs } from "../utils/requester-comms";

// Requester projection sent with a task to the worker that runs it (poll
// triggers, paused-task resume) — either the resolved user's identity fields,
// or (when no `requestedByUserId` is recorded) just a rendered `name` for the
// UNKNOWN-identity sentinel.
export const TaskRequestedBySchema = UserSchema.pick({
  id: true,
  name: true,
  email: true,
  title: true,
  role: true,
  notes: true,
}).extend({
  // Absent for the UNKNOWN-identity sentinel (Slack-only requester, no users row).
  id: z.string().optional(),
  // Structured communication preferences from `users.metadata.comms`.
  comms: UserCommsPrefsSchema.optional(),
  // RBAC role names of the person. Absent when RBAC is off; empty when they hold none.
  accessRoles: z.array(z.string()).optional(),
});

/** A user's access, or undefined when RBAC is off: the prompt then says nothing about roles. */
async function accessOf(userId: string): Promise<UserAccess | undefined> {
  return isRbacEnabled() ? getUserAccess(userId) : undefined;
}

function getRequesterNotes(notes: string | undefined): string | undefined {
  return typeof notes === "string" && notes.trim().length > 0 ? notes : undefined;
}

const isUntrusted = (trust: string) => trust === "external" || trust === "unknown";

/**
 * Resolve the requester projection for a task. If the task carries a
 * machine-recorded external id (today: the Slack user field) but no
 * requestedByUserId, render the explicit UNKNOWN sentinel instead of silently
 * omitting the section: never a substituted human (Rule 33 /
 * provenance-or-silence).
 */
export async function buildTaskRequestedBy(task: {
  requestedByUserId?: string | null;
  slackUserId?: string | null;
  slackParticipants?: TaskSlackParticipants;
}): Promise<z.infer<typeof TaskRequestedBySchema> | undefined> {
  const user = task.requestedByUserId ? await getUserById(task.requestedByUserId) : undefined;
  if (user) {
    // An external or unknown trigger sender never gets a full profile.
    const newest = task.slackParticipants?.people.find((person) => person.newest);
    if (newest && isUntrusted(newest.trust)) {
      return { id: user.id, name: user.name, email: user.email };
    }
    const access = await accessOf(user.id);
    return {
      id: user.id,
      name: user.name,
      email: user.email,
      title: user.title,
      role: user.role,
      notes: getRequesterNotes(user.notes),
      comms: getUserCommsPrefs(user),
      ...(access && { accessRoles: access.roles }),
    };
  }
  if (task.slackUserId) {
    return { name: renderIdentity(await resolveIdentity("slack", task.slackUserId)) };
  }
  return undefined;
}

const MAX_NOTE_CHARS = 60;
const cut = (value: string | undefined) =>
  value?.trim() ? value.trim().slice(0, MAX_NOTE_CHARS) : undefined;

// Participants projection for a multi-person Slack thread or a shared session,
// resolved at claim like the requester profile so comms and role edits apply
// to queued tasks.
export const TaskThreadParticipantsSchema = z.object({
  /** Where the people come from. Absent means a Slack thread. */
  source: z.enum(["slack", "session"]).optional(),
  /** Humans in the thread, including those past the cap. */
  total: z.number().int(),
  /** Humans past the cap, rendered as `<N more...>`. */
  more: z.number().int(),
  people: z.array(
    z.object({
      /** `<@U…|Name> (role)`, with `(external, untrusted)` / `(unknown user, untrusted)` tags. */
      label: z.string(),
      trust: SlackParticipantTrustSchema,
      starter: z.boolean().optional(),
      newest: z.boolean().optional(),
      asked: z.boolean().optional(),
      /** Notes for a non-primary internal person; never tone or notes. */
      language: z.string().optional(),
      verbosity: z.string().optional(),
      /** RBAC role names. Absent when RBAC is off; empty for an untrusted person. */
      roles: z.array(z.string()).optional(),
      /** What the person may do in a shared session. */
      access: z.enum(["owner", "write", "read"]).optional(),
    }),
  ),
  /** A shared session open to every user, past the listed people. */
  everyone: z.enum(["read", "write"]).optional(),
  /** What every listed person may do, as the text after `Common access: `. RBAC only. */
  commonAccess: z.string().optional(),
  /** Full profile of the internal person who started the work, when not the newest sender. */
  starterProfile: TaskRequestedBySchema.optional(),
});
export type TaskThreadParticipants = z.infer<typeof TaskThreadParticipantsSchema>;

/**
 * Participants block for a task: the people of its Slack thread, else (with
 * RBAC on) the people of its shared session. Undefined unless there are two or
 * more humans or any untrusted participant, so a single internal person costs
 * no tokens.
 */
export async function buildTaskThreadParticipants(task: {
  id?: string;
  requestedByUserId?: string | null;
  slackParticipants?: TaskSlackParticipants;
}): Promise<TaskThreadParticipants | undefined> {
  return (await buildSlackParticipants(task)) ?? (await buildSessionParticipants(task));
}

/** The people of a shared session. RBAC only: without roles the block adds nothing. */
async function buildSessionParticipants(task: {
  id?: string;
  requestedByUserId?: string | null;
}): Promise<TaskThreadParticipants | undefined> {
  // No requester, no lookup: agent-made tasks with no person stay at zero extra queries.
  if (!task.id || !task.requestedByUserId || !isRbacEnabled()) return undefined;
  const session = await listSessionPeople({
    id: task.id,
    requestedByUserId: task.requestedByUserId,
  });
  if (!session) return undefined;
  const accessPeople: AccessPerson[] = [];
  const people: TaskThreadParticipants["people"] = [];
  for (const person of session.people) {
    const user = await getUserById(person.userId);
    if (!user) continue;
    const access = await getUserAccess(user.id);
    const comms = getUserCommsPrefs(user);
    accessPeople.push({ name: user.name, access });
    people.push({
      label: user.title ? `${user.name} (${user.title})` : user.name,
      trust: "internal",
      ...(person.newest && { newest: true }),
      ...(!person.newest && cut(comms?.language) && { language: cut(comms?.language) }),
      ...(!person.newest && cut(comms?.verbosity) && { verbosity: cut(comms?.verbosity) }),
      roles: access.roles,
      ...(person.access && { access: person.access }),
    });
  }
  if (people.length < 2) return undefined;
  const open = session.more > 0 || !!session.everyone;
  return {
    source: "session",
    total: people.length + session.more,
    more: session.more,
    people,
    ...(session.everyone && { everyone: session.everyone }),
    commonAccess: commonAccessText(commonAccess(accessPeople, { open })),
  };
}

async function buildSlackParticipants(task: {
  slackParticipants?: TaskSlackParticipants;
}): Promise<TaskThreadParticipants | undefined> {
  const stored = task.slackParticipants;
  if (!stored || stored.people.length === 0) return undefined;
  const total = stored.people.length + stored.more;
  if (total < 2 && !stored.people.some((person) => isUntrusted(person.trust))) return undefined;

  const rbac = isRbacEnabled();
  const accessPeople: AccessPerson[] = [];
  let starterProfile: TaskThreadParticipants["starterProfile"];
  const people = await Promise.all(
    stored.people.map(async (person, index) => {
      const user = person.userId ? await getUserById(person.userId) : undefined;
      const identity = await resolveIdentity("slack", person.slackUserId);
      const untrusted = isUntrusted(person.trust);
      const tags = [
        identity.status === "resolved" ? undefined : "unknown user",
        untrusted && identity.status === "resolved" ? person.trust : undefined,
        !untrusted ? user?.title : undefined,
        untrusted ? "untrusted" : undefined,
      ].filter(Boolean);
      const mention =
        identity.status === "resolved"
          ? `<@${person.slackUserId}|${identity.name}>`
          : `<@${person.slackUserId}>`;
      const comms = user && !untrusted ? getUserCommsPrefs(user) : undefined;
      const access = rbac && user && !untrusted ? await getUserAccess(user.id) : undefined;
      // By index: the lookups above finish in any order.
      accessPeople[index] = {
        name: identity.status === "resolved" ? identity.name : (user?.name ?? "a person"),
        untrusted,
        access,
      };
      if (person.starter && !person.newest && !untrusted && user) {
        starterProfile = {
          id: user.id,
          name: user.name,
          title: user.title,
          role: user.role,
          notes: getRequesterNotes(user.notes),
          comms,
          ...(access && { accessRoles: access.roles }),
        };
      }
      const primary = person.starter || person.newest;
      return {
        label: tags.length > 0 ? `${mention} (${tags.join(", ")})` : mention,
        trust: person.trust,
        ...(person.starter && { starter: true }),
        ...(person.newest && { newest: true }),
        ...(person.asked && { asked: true }),
        ...(!primary && cut(comms?.language) && { language: cut(comms?.language) }),
        ...(!primary && cut(comms?.verbosity) && { verbosity: cut(comms?.verbosity) }),
        ...(rbac && { roles: access?.roles ?? [] }),
      };
    }),
  );
  return {
    total,
    more: stored.more,
    people,
    ...(rbac && {
      commonAccess: commonAccessText(commonAccess(accessPeople, { open: stored.more > 0 })),
    }),
    ...(starterProfile && { starterProfile }),
  };
}
