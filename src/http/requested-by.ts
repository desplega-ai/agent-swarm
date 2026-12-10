import { z } from "zod";
import {
  type AccessPerson,
  commonAccess,
  commonAccessText,
  describeAccess,
  identityRowUser,
  isExternalAudience,
  oneLine,
} from "../be/access-summary";
import { getUserById } from "../be/db";
import { renderIdentity, resolveIdentity } from "../be/identity";
import { listSessionPeople } from "../be/session-shares";
import { isRbacEnabled } from "../rbac";
import {
  SlackParticipantTrustSchema,
  type TaskChatParticipants,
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
  // The roles are assigned, but the person cannot sign in (suspended, invited or merged).
  accessInactive: z.boolean().optional(),
});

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
    // RBAC off: the prompt says nothing about roles.
    const described = isRbacEnabled() ? await describeAccess(user) : undefined;
    // With roles the block renders for every requester: keep what people set to one line.
    const line = (text: string | undefined) => (described && text ? oneLine(text) : text);
    return {
      id: user.id,
      name: line(user.name) ?? user.name,
      email: user.email,
      title: line(user.title),
      role: line(user.role),
      notes: getRequesterNotes(user.notes),
      comms: getUserCommsPrefs(user),
      ...(described?.access && { accessRoles: described.access.roles }),
      ...(described?.inactive && { accessInactive: true }),
    };
  }
  if (task.slackUserId) {
    return { name: renderIdentity(await resolveIdentity("slack", task.slackUserId)) };
  }
  return undefined;
}

/** People listed in the participants block of a group chat. */
const CHAT_PARTICIPANT_DISPLAY_CAP = 10;
const MAX_NOTE_CHARS = 60;
const cut = (value: string | undefined) =>
  value?.trim() ? value.trim().slice(0, MAX_NOTE_CHARS) : undefined;

// Participants projection for a multi-person Slack thread, a group chat, or a
// shared session, resolved at claim like the requester profile so comms and
// role edits apply to queued tasks.
export const TaskThreadParticipantsSchema = z.object({
  /** Where the people come from. Absent means a Slack thread. */
  source: z.enum(["slack", "chat", "session"]).optional(),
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
      /**
       * The newest sender is not the task's requester (an inherited list, a changed
       * identity link): the Requester Profile does not describe this row.
       */
      noProfile: z.boolean().optional(),
      /** RBAC role names. Absent when RBAC is off; empty for an untrusted person. */
      roles: z.array(z.string()).optional(),
      /** The roles are assigned, but the person cannot sign in. */
      inactive: z.boolean().optional(),
      /**
       * What the person may do in a shared session. `none`: the sender of this
       * task has no access to the session now, and is not part of the audience.
       */
      access: z.enum(["owner", "write", "read", "none"]).optional(),
    }),
  ),
  /** An untrusted person wrote in this conversation and is past the listed people. */
  untrustedMore: z.boolean().optional(),
  /** A shared session open to every user, past the listed people. */
  everyone: z.enum(["read", "write"]).optional(),
  /** What every listed person may do, as the text after `Common access: `. RBAC only. */
  commonAccess: z.string().optional(),
  /** Full profile of the internal person who started the work, when not the newest sender. */
  starterProfile: TaskRequestedBySchema.optional(),
});
export type TaskThreadParticipants = z.infer<typeof TaskThreadParticipantsSchema>;

/**
 * Participants block for a task: the people of its Slack thread, else its chat
 * channel, else (with RBAC on) its shared session. Undefined unless there are
 * two or more humans (or any untrusted Slack participant), so a single internal
 * person costs no tokens.
 */
export async function buildTaskThreadParticipants(task: {
  id?: string;
  requestedByUserId?: string | null;
  slackParticipants?: TaskSlackParticipants;
  chatParticipants?: TaskChatParticipants;
}): Promise<TaskThreadParticipants | undefined> {
  return (
    (await buildSlackParticipants(task)) ??
    (await buildChatThreadParticipants(task)) ??
    (await buildSessionParticipants(task))
  );
}

/**
 * The people of a multi-person chat channel conversation, resolved at claim.
 * A person the operator marked as external (`users.metadata.audience`) is
 * untrusted, as in Slack: no roles, and the untrusted rules render. A sender
 * with no link keeps the authority that chat senders have today, and is
 * tagged `not linked` with no roles. No person's notes are added here: a
 * group chat has readers past the list.
 */
async function buildChatThreadParticipants(task: {
  requestedByUserId?: string | null;
  chatParticipants?: TaskChatParticipants;
}): Promise<TaskThreadParticipants | undefined> {
  const stored = task.chatParticipants;
  if (!stored || stored.people.length === 0) return undefined;
  const total = stored.people.length + stored.more;
  if (total < 2) return undefined;

  const rbac = isRbacEnabled();
  const accessPeople: AccessPerson[] = [];
  const rows = await Promise.all(
    stored.people.map(async (person, index) => {
      const identity = await resolveIdentity(person.adapter, person.externalId);
      // The sender who became the requester stays the requester of record, the user the
      // Requester Profile describes, also when the identity link changed before the claim.
      const requester =
        person.userId && person.userId === task.requestedByUserId
          ? await getUserById(person.userId)
          : undefined;
      const { user } = await identityRowUser({ identity, stored: undefined, requester });
      const untrusted = isExternalAudience(user);
      // The row starts with the label that the task text uses for this person's messages,
      // then names the linked user, so the agent can tie a message to its roles.
      const name = oneLine(person.label) || oneLine(person.externalId);
      const title = user?.title ? oneLine(user.title) : "";
      const linked = untrusted
        ? "external, untrusted"
        : user
          ? `${oneLine(user.name)}${title ? `, ${title}` : ""}`
          : "not linked";
      const comms = user && !untrusted ? getUserCommsPrefs(user) : undefined;
      const { access, inactive } = rbac
        ? await describeAccess(user, untrusted)
        : { access: undefined, inactive: false };
      // By index: the lookups above finish in any order.
      accessPeople[index] = { name, untrusted, inactive, access };
      // The Requester Profile describes this row only when the row is the requester.
      const isRequester = !untrusted && !!user && user.id === task.requestedByUserId;
      return {
        label: `${name} (${linked})`,
        trust: untrusted ? ("external" as const) : ("internal" as const),
        ...(person.starter && { starter: true }),
        ...(person.newest && { newest: true }),
        ...(person.newest && !isRequester && { noProfile: true }),
        ...(person.asked && { asked: true }),
        ...(!isRequester && cut(comms?.language) && { language: cut(comms?.language) }),
        ...(!isRequester && cut(comms?.verbosity) && { verbosity: cut(comms?.verbosity) }),
        ...(rbac && { roles: access?.roles ?? [] }),
        ...(rbac && inactive && { inactive: true }),
      };
    }),
  );
  // Every stored sender counts for trust and for the common access. The prompt lists ten.
  const people = rows.slice(0, CHAT_PARTICIPANT_DISPLAY_CAP);
  const hidden = rows.slice(CHAT_PARTICIPANT_DISPLAY_CAP);
  // Senders past the storage cap wrote text too, and only their count is known. Their
  // trust cannot be read, so they count as untrusted.
  const unknownSenders = stored.more > 0;
  if (unknownSenders) accessPeople.push({ name: "a sender past the list", untrusted: true });
  return {
    source: "chat",
    total,
    more: stored.more + hidden.length,
    people,
    ...((unknownSenders || hidden.some((row) => row.trust !== "internal")) && {
      untrustedMore: true,
    }),
    // The list holds the people who wrote. Other members of the group read the replies
    // too, so what all of them may do is not known.
    ...(rbac && { commonAccess: commonAccessText(commonAccess(accessPeople, { open: true })) }),
  };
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
  // The audience: the people who can read the session now.
  const audience: AccessPerson[] = [];
  const people: TaskThreadParticipants["people"] = [];
  for (const person of session.people) {
    const user = await getUserById(person.userId);
    if (!user) continue;
    const { access, inactive } = await describeAccess(user);
    const comms = getUserCommsPrefs(user);
    // People set their name and title: keep each to one bounded line.
    const name = oneLine(user.name);
    const title = user.title ? oneLine(user.title) : "";
    if (person.access !== "none") audience.push({ name, access, inactive });
    people.push({
      label: title ? `${name} (${title})` : name,
      trust: "internal",
      ...(person.newest && { newest: true }),
      ...(!person.newest && cut(comms?.language) && { language: cut(comms?.language) }),
      ...(!person.newest && cut(comms?.verbosity) && { verbosity: cut(comms?.verbosity) }),
      roles: access?.roles ?? [],
      ...(inactive && { inactive: true }),
      access: person.access,
    });
  }
  if (people.length < 2 && !session.everyone) return undefined;
  const open = session.more > 0 || !!session.everyone;
  return {
    source: "session",
    total: people.length + session.more,
    more: session.more,
    people,
    ...(session.everyone && { everyone: session.everyone }),
    commonAccess: commonAccessText(commonAccess(audience, { open })),
  };
}

async function buildSlackParticipants(task: {
  requestedByUserId?: string | null;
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
      // RBAC: the roles and the name come from one person, also after a relink. The row
      // then carries roles, so the name is kept to one line.
      // Only when the stored sender is the requester: a dashboard follow-up inherits
      // these rows with another person as its requester.
      const requester =
        rbac && person.newest && !untrusted && user && user.id === task.requestedByUserId
          ? user
          : undefined;
      const row = rbac ? await identityRowUser({ identity, stored: user, requester }) : {};
      const mention =
        identity.status === "resolved"
          ? `<@${person.slackUserId}|${row.name ? oneLine(row.name) : identity.name}>`
          : `<@${person.slackUserId}>`;
      const comms = user && !untrusted ? getUserCommsPrefs(user) : undefined;
      const named = row.user;
      const { access, inactive } = await describeAccess(named, untrusted);
      // By index: the lookups above finish in any order.
      accessPeople[index] = { name: row.name ?? "a person", untrusted, inactive, access };
      if (person.starter && !person.newest && !untrusted && user) {
        // With roles: the same one-line rule as the Requester Profile.
        const sameUser = named?.id === user.id;
        const line = (text: string | undefined) =>
          access && sameUser && text ? oneLine(text) : text;
        starterProfile = {
          id: user.id,
          name: line(user.name) ?? user.name,
          title: line(user.title),
          role: line(user.role),
          notes: getRequesterNotes(user.notes),
          comms,
          ...(access && sameUser && { accessRoles: access.roles }),
          ...(inactive && sameUser && { accessInactive: true }),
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
        ...(inactive && { inactive: true }),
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
