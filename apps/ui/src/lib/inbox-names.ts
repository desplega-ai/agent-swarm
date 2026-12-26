import type { InboxItem, InboxShelf, InboxThing } from "../api/types";
import { wakePhrase } from "../components/sessions-v2/sidebar/snooze-times";
import { plainText } from "./inbox-text";
import { formatRelative } from "./relative-time";

/** "shop#482", or "shop!482" for a merge request on GitLab. Nothing for a thing without a number. */
export function shortRef({ kind, ref }: InboxThing): string | null {
  if (kind !== "pull-request" && kind !== "issue") return null;
  // github|acme/shop#482, linear|SHOP-218
  const name = ref.slice(Math.max(ref.lastIndexOf("/"), ref.indexOf("|")) + 1);
  return kind === "pull-request" && ref.startsWith("gitlab|") ? name.replace("#", "!") : name;
}

/** The provider of a pull request or an issue: "github|acme/shop#482" is on "github". */
export const providerOf = ({ ref }: Pick<InboxThing, "ref">) => ref.slice(0, ref.indexOf("|"));

/** The thing of an item: its main one, else what its question is about. */
export const thingOf = ({ main, about }: InboxItem) => main ?? about ?? null;

/** Where the thing is. Only what waits has a lane. */
export function shelfOf({ lane, snoozeUntil, closedReason }: InboxItem): InboxShelf {
  if (lane) return "queue";
  if (snoozeUntil) return "later";
  return closedReason ? "closed" : "working";
}

/** What it asks for. In Later the server sends no lane. */
export function needOf(item: InboxItem): NonNullable<InboxItem["lane"]> {
  if (item.lane) return item.lane;
  if (item.approval || !hasTime(item)) return "blocking";
  return item.failedTaskId || runOf(item) ? "problem" : "review";
}

/** The failed run of a workflow. */
export const runOf = ({ marks }: InboxItem) =>
  marks.find(({ itemType }) => itemType === "workflow_run")?.itemId;

const TIME_LABEL = {
  blocking: "Asked",
  problem: "Failed",
  review: "Finished",
  outside: "Happened",
};
const ENDS = { merged: "Merged", closed: "Closed" };

/** What happened at the time of an item. */
export const timeLabel = ({ lane, closedReason }: InboxItem) =>
  lane ? TIME_LABEL[lane] : closedReason ? ENDS[closedReason] : "Last activity";

/** The step under a card that does not wait. Null for one that does: the server tells its steps. */
export function stepOf(item: InboxItem): string | null {
  const shelf = shelfOf(item);
  if (shelf === "later") return `Back ${wakePhrase(item.snoozeUntil ?? "", new Date())}`;
  if (shelf === "closed") return `${timeLabel(item)}, ${formatRelative(item.at)}`;
  return shelf === "working" ? "It comes back when it ends" : null;
}

/** An agent without credentials has no start: its time is only its last report. */
export const hasTime = ({ id }: InboxItem) => !id.startsWith("agent:");

/** Who asks, when it has a page of its own: a workflow, or an agent that waits for its keys. */
export function askerOf(item: InboxItem): InboxThing | null {
  const { asker, agent } = item;
  const page = { url: null, state: null };
  if (asker?.kind === "workflow" && asker.id && asker.name)
    return { kind: "workflow", ref: asker.id, title: asker.name, ...page };
  return agent && !hasTime(item)
    ? { kind: "agent", ref: agent.id, title: agent.name, ...page }
    : null;
}

/** The place of an item, as the filter names it: a provider, a chat, "mcp" for another tool. */
export function sourceOf({ source, asker, about }: InboxItem): string {
  if (about) return providerOf(about);
  // Agents and the other tools of a person both start work over MCP.
  return source === "mcp" && asker?.kind === "agent" ? "swarm" : source;
}

const CHATS = new Set(["agentmail", "discord", "slack", "telegram"]);

/** What its tile shows: a real place or a thing, then what is asked, then where the work began. */
export function markOf(item: InboxItem): string {
  if (!hasTime(item)) return "credentials";
  const source = sourceOf(item);
  const isPlace = thingOf(item) || CHATS.has(source);
  return needOf(item) === "blocking" && !isPlace ? "question" : source;
}

/** The title without the reference, which differs in each question: "PR stalled". */
export function titleWithoutRef({ title, about }: InboxItem): string {
  const ref = (about && shortRef(about)) ?? "";
  const rest = title.replace(/https?:\/\/\S+|\S*[#!]\d+/g, "").replace(ref, "");
  if (rest === title) return title;
  return rest.replace(/^[\s:,()-]+|[\s:,()-]+$|\s[?!.]+$/g, "").replace(/\s+(?=[\s:,?!.])/g, "");
}

/** A name for little room. It starts with what differs: "shop#212 PR stalled". */
export function shortName(item: InboxItem): string {
  const ref = item.about && shortRef(item.about);
  // A goal can be about a pull request that its title does not name.
  if (!ref || !item.title.includes(ref)) return item.title;
  return `${ref} ${titleWithoutRef(item)}`.trim();
}

/**
 * What a row says after the title: the name of the thing, and the reason or the question. For what
 * does not wait: the step that runs, when it comes back, or how it ended.
 */
export function reasonOf(item: InboxItem, readable: (text: string | null) => string): string {
  const { lane, main, about, why, question, agent } = item;
  const text = plainText(readable(why || question || null));
  const shelf = shelfOf(item);
  if (shelf === "working") return [agent?.name, text].filter(Boolean).join(": ") || "Starts soon";
  if (shelf === "later") return stepOf(item) ?? "";
  if (shelf === "closed")
    return [timeLabel(item), main && shortRef(main)].filter(Boolean).join(", ");
  const named = lane === "review" && main ? (shortRef(main) ?? main.title) : null;
  const name = lane === "blocking" ? about?.title : named;
  if (!name || text.startsWith(name)) return text;
  return text ? `${name}: ${text}` : name;
}

/** "ends in 5h", in the last 24 hours of a question. */
export function endsSoon({ endsAt }: InboxItem, now: number): string | null {
  if (!endsAt) return null;
  const minutes = Math.floor((Date.parse(endsAt) - now) / 60_000);
  if (minutes >= 24 * 60) return null;
  if (minutes < 1) return "ends now";
  return `ends in ${minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h`}`;
}
