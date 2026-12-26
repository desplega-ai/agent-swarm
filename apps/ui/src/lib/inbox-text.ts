import {
  renderTaskCitations,
  stripInvalidTaskCitations,
  type TaskCitation,
} from "../../../../src/utils/task-citations";
import {
  formatSlackMentions,
  formatSlackReply,
  linkSlackPeople,
  type SlackPersonLookup,
} from "./slack-text";
import { linkLabel, parseSwarmLink, type SwarmLinkOrigins } from "./swarm-links";

/** A citation marker or a Slack token that the length limit of the API cut in two. */
const CUT_TOKEN =
  /\s*(?:\[(?:citation:\d*|citation|citatio|citati|citat|cita|cit|ci|c)?|<(?:[@#]|![a-z]|https?:|mailto:)[^<>\n…]*)(…?)$/;

const withoutCutToken = (text: string) => text.replace(CUT_TOKEN, "$1");

/** The space before a check or a source: the mark stays on the line of its claim. */
const SPACE_BEFORE_MARK = / (?=\[(?:✓\]\(#verified|\d+\]\(#source)-)/g;

/** The Markdown of a text of the inbox. The page draws its checks and its sources. */
export function inboxMarkdown(
  text: string,
  citations: readonly TaskCitation[],
  personOf: SlackPersonLookup,
): string {
  const people = linkSlackPeople(withoutCutToken(text), personOf);
  const readable = formatSlackReply(people, (slackId) => personOf(slackId)?.name);
  const drawn = renderTaskCitations(readable, citations, "drawn", false, true);
  return drawn.replace(SPACE_BEFORE_MARK, "\u00a0").trim();
}

/** A result is Markdown. In one line of a row, its marks are noise. */
export function plainText(markdown: string) {
  return markdown
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(#+|>|[-*+]|\d+\.)\s+/gm, "")
    .replace(/[*`]+/g, "");
}

const sentencesOf = (markdown: string) =>
  plainText(markdown)
    .split(/(?<=[.!?])\s+|\n+/)
    .map((sentence) => sentence.trim().replace(/[.:]$/, ""))
    .filter(Boolean);

/** The reason has each sentence of the question, alone or after a heading such as "What happened:". */
export function saysTheSame(reason: string, question: string): boolean {
  const said = sentencesOf(reason);
  return sentencesOf(question).every((asked) =>
    said.some((sentence) => sentence === asked || sentence.endsWith(`: ${asked}`)),
  );
}

/** A short question can be bold. A long one, or one with a link, is a text to read. */
export const isShortQuestion = (question: string) =>
  question.length <= 120 && !/https?:\/\/|\]\(|\n/.test(question.trim());

/** The same text for a place that draws no links: it has no markers, and links are short names. */
export function inboxPlainText(
  text: string,
  personOf: SlackPersonLookup,
  origins: SwarmLinkOrigins,
): string {
  const unmarked = stripInvalidTaskCitations(withoutCutToken(text), []);
  const readable = formatSlackMentions(unmarked, (slackId) => personOf(slackId)?.name);
  // The dot after an address ends the sentence.
  return readable
    .replace(/https?:\/\/[^\s<>()[\]]*[^\s<>()[\].,;:!?*_~`]/g, (address) => {
      const link = parseSwarmLink(address, origins);
      return link ? linkLabel(link) : address;
    })
    .trim();
}
