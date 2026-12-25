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

/** The same text for a place that draws no links: it has no markers. */
export function inboxPlainText(text: string, personOf: SlackPersonLookup): string {
  const unmarked = stripInvalidTaskCitations(withoutCutToken(text), []);
  return formatSlackMentions(unmarked, (slackId) => personOf(slackId)?.name).trim();
}
