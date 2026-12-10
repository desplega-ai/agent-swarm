import { oneLine } from "@/be/access-summary";
import type { TaskChatParticipant, TaskChatParticipants } from "@/types";
import { scrubSecrets } from "@/utils/secret-scrubber";
import type { ChatBufferedMessage } from "./thread-buffer";

/** People listed in the prompt; the rest render as `<N more...>`. */
export const CHAT_PARTICIPANT_CAP = 10;

type ParticipantInput = Pick<ChatBufferedMessage, "userId" | "userName" | "facts">;
type BatchMessageInput = Pick<ChatBufferedMessage, "userId" | "userName" | "text" | "facts">;

function isSkippedSender(userId: string | undefined, botUserId?: string): boolean {
  if (!userId) return true;
  if (userId.startsWith("chat:")) return true;
  if (botUserId !== undefined && userId === botUserId) return true;
  return false;
}

/**
 * Display label of one chat sender: one line of at most 60 characters. The
 * sender sets this text, and it is stored, so it passes through `scrubSecrets`.
 */
export function chatSenderLabel(item: ParticipantInput): string {
  return (
    oneLine(scrubSecrets(item.facts.from || item.userName || item.userId)) ||
    oneLine(item.userId) ||
    "Unknown"
  );
}

/**
 * `label: text` with every continuation line indented. Sender labels start at
 * column 0 and message lines never do, so a multi-line message cannot forge
 * another person's label line.
 */
export function formatChatAuthoredMessage(label: string, text: string): string {
  return `${oneLine(label)}: ${text.split(/\r\n|[\n\r\u2028\u2029]/).join("\n  ")}`;
}

/** A label that names the sender's id: for two people who show the same name. */
function labelWithId(label: string, externalId: string): string {
  return `${label} [id ${oneLine(externalId)}]`;
}

/**
 * Format a multi-sender batch with one sender label per non-empty message.
 * Callers use this only when the batch has more than one sender. A sender in
 * `people` gets the label stored there, so the task text and the participants
 * block name each person with the same string. Any other sender (an anonymous
 * admin, a sender past the cap) gets their display label with their id.
 */
export function formatChatBatchBody(
  items: readonly BatchMessageInput[],
  transformText: (text: string) => string = (text) => text,
  people: readonly TaskChatParticipant[] = [],
): string {
  const stored = new Map(people.map((person) => [person.externalId, person.label]));
  return items
    .flatMap((item) => {
      const text = transformText(item.text);
      if (!text) return [];
      const label = stored.get(item.userId) ?? labelWithId(chatSenderLabel(item), item.userId);
      return [formatChatAuthoredMessage(label, text)];
    })
    .join("\n---\n");
}

/**
 * Pure builder for the people list stored on a chat task at ingestion.
 * People are the senders of the batch plus the parent task's starter.
 * `newest` is the sender of the last valid message. `asked` is each sender of
 * the batch. `starter` is the sender of the first task of the conversation when
 * a parent task carries a list. Skips `chat:` ids and the bot, caps at 10
 * people, and counts the rest in `more`.
 */
export function buildChatParticipants(opts: {
  adapter: string;
  items: readonly ParticipantInput[];
  parent?: TaskChatParticipants;
  botUserId?: string;
  /** A one-to-one chat: nobody else reads the replies. */
  direct?: boolean;
}): TaskChatParticipants | undefined {
  const { adapter, items, parent, botUserId } = opts;
  const valid = items.filter((item) => !isSkippedSender(item.userId, botUserId));

  const labels = new Map<string, string>();
  const askers = new Set<string>();
  for (const item of valid) {
    labels.set(item.userId, chatSenderLabel(item));
    askers.add(item.userId);
  }

  const newestId = valid.at(-1)?.userId;

  const rawStarter =
    parent && parent.people.length > 0
      ? (parent.people.find((person) => person.starter) ??
        parent.people.find((person) => person.newest) ??
        parent.people[0])
      : undefined;
  const starter =
    rawStarter && !isSkippedSender(rawStarter.externalId, botUserId) ? rawStarter : undefined;

  const keyOf = (personAdapter: string, externalId: string) => `${personAdapter}\0${externalId}`;
  const seen = new Set<string>();
  const ordered: TaskChatParticipant[] = [];

  const push = (personAdapter: string, externalId: string, fallbackLabel?: string) => {
    const key = keyOf(personAdapter, externalId);
    if (seen.has(key)) return;
    seen.add(key);
    const sameAdapter = personAdapter === adapter;
    const isStarter =
      starter !== undefined &&
      starter.adapter === personAdapter &&
      starter.externalId === externalId;
    const isNewest = sameAdapter && newestId !== undefined && externalId === newestId;
    const isAsked = sameAdapter && askers.has(externalId);
    const rawLabel =
      (sameAdapter ? labels.get(externalId) : undefined) ?? fallbackLabel ?? externalId;
    const label = oneLine(rawLabel) || oneLine(externalId);
    ordered.push({
      adapter: personAdapter,
      externalId,
      label,
      ...(isStarter && { starter: true }),
      ...(isNewest && { newest: true }),
      ...(isAsked && { asked: true }),
    });
  };

  if (newestId !== undefined) push(adapter, newestId);
  if (starter !== undefined) push(starter.adapter, starter.externalId, starter.label);
  for (let i = valid.length - 1; i >= 0; i--) {
    push(adapter, valid[i]!.userId);
  }

  if (ordered.length === 0) return undefined;
  const listed = ordered.slice(0, CHAT_PARTICIPANT_CAP);
  // A display name is the sender's own text. Two people with the same name carry their
  // id, so a copied name cannot pass as another person's messages or roles.
  const count = new Map<string, number>();
  for (const person of listed) count.set(person.label, (count.get(person.label) ?? 0) + 1);
  return {
    ...(opts.direct && { direct: true }),
    people: listed.map((person) =>
      (count.get(person.label) ?? 0) > 1
        ? { ...person, label: labelWithId(person.label, person.externalId) }
        : person,
    ),
    more: ordered.length - listed.length,
  };
}
