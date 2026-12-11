/**
 * Warns when an outbound reply links a PR/MR or issue that is not the thing its
 * sentence talks about: a plan's "PR 1" written as `[#1](…/pull/1)` renders a
 * chip for the repo's real, long-merged PR #1.
 *
 * One rule, on the cached link state: the target merged or closed more than
 * 30 days ago, and its sentence either describes planned work or shares no
 * meaningful word with the target's title. Fresh, open and `unknown` targets
 * never flag, so recent status replies and swarms without a VCS token stay quiet.
 */
import { isGitHubUrl } from "../utils/github-host";
import { getCurrentRequestAuth } from "../utils/request-auth-context";
import {
  admitVcsLinkLookups,
  getVcsLinkStates,
  type lookupVcsLinkState,
  type VcsLinkRef,
  type VcsLinkState,
} from "./link-state";

export const LINK_WRITING_RULE =
  "Name planned or hypothetical work by its title, never `#N`; link only PRs/issues that exist and that you mean.";

const OLD_MS = 30 * 24 * 60 * 60_000;
// shortcut: the first 20 distinct links of a reply; raise it if long digests need more.
const MAX_LINKS = 20;
const TIMEOUT_MS = 3_000;

const URL_RE = /https?:\/\/[^\s<>()[\]|"'`]+/g;
const PLAN_RE =
  /\b(planned|upcoming|of the plan|plan(?:'s)? (?:pr|step|phase)|will (?:open|ship|file|add|land|raise)|to be opened|not (?:yet )?opened|(?:pr|step|phase) \d+ of \d+)\b/i;
// Function words and VCS boilerplate: sharing one of these says nothing about the topic.
const STOPWORDS = new Set(
  (
    "the and for with from that this these those into onto when then than will would should could can " +
    "not are was were has have had its our your their via per all any one two new old also only just now " +
    "still after before over under about what which who how why does did done use used using make makes " +
    "pr prs pull pulls request requests issue issues merge merged mr mrs fix fixes fixed feat chore docs " +
    "refactor test tests add adds added update updates updated remove removes removed open opened closed " +
    "draft see same here there http https github gitlab bitbucket azure com www"
  ).split(" "),
);

/** The PR/MR or issue a URL names, for the link-state lookup; null for anything else. */
export function vcsRefFromUrl(raw: string): VcsLinkRef | null {
  const url = URL.parse(raw);
  if (!url) return null;
  const host = url.host.toLowerCase();
  const path = url.pathname;
  // The configured host only: on GitHub Enterprise a github.com link is not ours to read.
  if (isGitHubUrl(url.href)) {
    const [owner, repo, section, id] = path.split("/").filter(Boolean);
    if (
      !owner ||
      !repo ||
      (section !== "pull" && section !== "issues") ||
      !/^\d{1,9}$/.test(id ?? "")
    )
      return null;
    const kind = section === "pull" ? "pull" : "issue";
    return { provider: "github", repo: `${owner}/${repo}`, kind, number: Number(id) };
  }
  const gitlab = /^\/(.+?)\/-\/(merge_requests|issues)\/(\d{1,9})(?:\/|$)/.exec(path);
  if (gitlab) {
    const [, project, section, id] = gitlab;
    const kind = section === "issues" ? "issue" : "pull";
    return { provider: "gitlab", repo: `${url.origin}/${project}`, kind, number: Number(id) };
  }
  if (host === "bitbucket.org") {
    const bb = /^\/([^/]+)\/([^/]+)\/(pull-requests|issues)\/(\d{1,9})(?:\/|$)/.exec(path);
    if (!bb) return null;
    const [, workspace, slug, section, id] = bb;
    const kind = section === "issues" ? "issue" : "pull";
    return { provider: "bitbucket", repo: `${workspace}/${slug}`, kind, number: Number(id) };
  }
  if (host === "dev.azure.com" || host.endsWith(".visualstudio.com")) {
    const az = /^(\/.*)?\/_git\/([^/]+)\/pullrequest\/(\d{1,9})(?:\/|$)/i.exec(path);
    if (!az) return null;
    const [, prefix = "", slug, id] = az;
    return {
      provider: "azure-devops",
      repo: `${url.origin}${prefix}/_git/${slug}`,
      kind: "pull",
      number: Number(id),
    };
  }
  return null;
}

/** The sentences of a line: a link is judged by its own sentence, not its neighbours. */
function sentences(line: string): string[] {
  return line.split(/(?<=[.!?])\s+(?=\S)/);
}

/** Crude stem, so "citations" meets "citation" and "rendered" meets "render". */
function stem(word: string): string {
  return word.replace(/(?:ies|es|s|ed|ing)$/, "") || word;
}

/** The topic words of a text: letters only, 3+ chars, no stopwords, stemmed. */
export function topicWords(text: string): Set<string> {
  const words = text.toLowerCase().match(/[a-z][a-z0-9]{2,}/g) ?? [];
  return new Set(words.filter((w) => !STOPWORDS.has(w)).map(stem));
}

function sharesWord(a: Set<string>, b: Set<string>): boolean {
  for (const x of a) {
    for (const y of b) {
      const [short, long] = x.length <= y.length ? [x, y] : [y, x];
      if (short === long || (short.length >= 4 && long.startsWith(short))) return true;
    }
  }
  return false;
}

/** Why a link in `line` (its sentence) does not match its target, or null when it plausibly does. */
export function mismatchReason(line: string, target: VcsLinkState, now: number): string | null {
  if (target.state !== "merged" && target.state !== "closed") return null;
  if (!target.title || !target.closedAt) return null;
  const closed = Date.parse(target.closedAt);
  if (!Number.isFinite(closed) || now - closed < OLD_MS) return null;
  const words = line.replace(URL_RE, " ");
  if (PLAN_RE.test(words)) return "its sentence describes planned work";
  const context = topicWords(words);
  if (context.size < 2 || sharesWord(context, topicWords(target.title))) return null;
  return "its sentence shares no topic word with that title";
}

const label = (ref: VcsLinkRef) =>
  `${ref.repo.replace(/^https?:\/\//, "")}${ref.provider === "gitlab" && ref.kind === "pull" ? "!" : "#"}${ref.number}`;

/**
 * One warning per link in `text` whose target does not match its sentence.
 * Never throws and never blocks: on a spent lookup budget or a slow provider it
 * answers no warnings.
 */
export async function vcsLinkMismatchWarnings(
  text: string,
  caller: string,
  opts: { lookup?: typeof lookupVcsLinkState; now?: number; timeoutMs?: number } = {},
): Promise<string[]> {
  try {
    // Task tokens may not read anything on the swarm's VCS tokens, cached titles included
    // (the /api/vcs/link-states route refuses them the same way).
    const auth = getCurrentRequestAuth();
    if (auth?.kind === "agent" && auth.tokenKind === "task") return [];
    const links = new Map<string, { url: string; ref: VcsLinkRef; line: string }>();
    for (const line of text.split("\n").flatMap(sentences)) {
      for (const raw of line.match(URL_RE) ?? []) {
        const url = raw.replace(/[.,;:!?]+$/, "");
        const ref = vcsRefFromUrl(url);
        const key = ref && `${ref.provider}|${ref.repo}|${ref.kind}|${ref.number}`;
        if (key && !links.has(key) && links.size < MAX_LINKS) links.set(key, { url, ref, line });
      }
    }
    if (links.size === 0) return [];
    const items = [...links.values()];
    const refs = items.map((item) => item.ref);
    if (!admitVcsLinkLookups(caller, refs)) return [];
    const timeout = new Promise<null>((resolve) =>
      setTimeout(resolve, opts.timeoutMs ?? TIMEOUT_MS, null).unref?.(),
    );
    const states = await Promise.race([getVcsLinkStates(refs, opts.lookup), timeout]);
    if (!states) return [];
    const now = opts.now ?? Date.now();
    return items.flatMap(({ url, ref, line }, i) => {
      const target = states[i]!;
      const reason = mismatchReason(line, target, now);
      if (!reason) return [];
      const when = target.closedAt!.slice(0, 10);
      return [
        `Link check: ${url} points at ${label(ref)} "${target.title}" (${target.state} ${when}), but ${reason}. ${LINK_WRITING_RULE}`,
      ];
    });
  } catch {
    return [];
  }
}
