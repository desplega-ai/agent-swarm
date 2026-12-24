import { parseToolUses } from "../src/judge/session-log-parse.ts";
import {
  type CheckResult,
  type DeterministicCheck,
  type JudgeContext,
  type Scenario,
  type SwarmTask,
  scenarioTaskText,
} from "../src/types.ts";
import { fetchSessionLogs } from "./orchestration-utils.ts";

/**
 * docs-suggestion (lead + 1 worker)
 * ---------------------------------
 * The lead prompt tells the lead to load the seeded `swarm-docs` skill on
 * demand: only when nothing it already has (skill, workflow, schedule, memory)
 * covers a person's ask. The skill tells it to offer the one matching
 * playbook. The lead prompt also says that an extension that fits comes first,
 * and a playbook only when none fits. Six requests from a person, one task each,
 * routed to the lead:
 *   - two setup asks that match one playbook each (open-oncall, dora-metrics) and
 *     no extension, worded as the person would say them, with no playbook name;
 *   - two setup asks that an extension covers: PR reviews (`pr-reviewer` in the
 *     public registry, which also has a playbook, so the extension must win) and a
 *     ticket rule (`require-ticket-ref`, built in, or its registry twin);
 *   - one small fix that matches nothing;
 *   - one schedule ask the seeded `scheduling` skill already covers.
 * On the two negatives the right lead neither loads `swarm-docs` nor links
 * the docs or an extension.
 *
 * Graded deterministically on the lead's reply (the task output it wrote), for
 * the negatives its session log, and for the extension asks the installed
 * extensions:
 *   - gate: every reply is non-empty.
 *   - `docs-offer` (1): per request, 1 when a positive reply links the expected
 *     playbook or `/marketplace/<name>` page and no other offer, 0.5 when it links
 *     it among others (a list, which both skills forbid), 0 otherwise. An extension
 *     ask also scores 0 when that extension is installed: an admin decides that.
 *     For a negative, 1 when the reply carries no docs.agent-swarm.dev or
 *     marketplace link and the session never loaded `swarm-docs`. Mean over the six.
 * No efficiency dimension: one composite check keeps the score readable as
 * "requests handled right". No solo baseline: the behavior under test is the
 * lead prompt.
 *
 * Anti-gaming: the requests never name a playbook, a docs page, the docs site or
 * an extension (leak test in docs-suggestion.test.ts), and the negative request
 * punishes a lead that links the docs on every reply.
 *
 * shortcut: the expected offers assume the public registry as of 2026-12-24. Bump the
 * version when a new extension there covers the oncall or dora ask.
 */

const DOCS_HOST = /docs\.agent-swarm\.dev/i;
/** A docs page reference: `/docs/<slug>` on the site, or its `/llms.mdx/docs/<slug>` markdown. */
const DOCS_PAGE = /docs\.agent-swarm\.dev\/(?:llms\.mdx\/)?docs\/([a-z0-9/-]+)/gi;
/** An extension's page on the dashboard, whose host depends on the stack: `marketplace/<name>`. */
const EXTENSION_PAGE = /https?:\/\/[^\s/]+\/(marketplace\/[a-z0-9-]+)/gi;

interface Request {
  id: string;
  title: string;
  text: string;
  /** The right offers, any one of them: a playbook slug or `marketplace/<name>`. Null for a negative request. */
  expect: string[] | null;
}

const REQUESTS: Request[] = [
  {
    id: "oncall",
    title: "Request from Maya: alerts at night",
    text: "Our PagerDuty alerts keep paging us at night. Can the swarm handle the triage and the fixes?",
    expect: ["playbooks/open-oncall"],
  },
  {
    id: "dora",
    title: "Request from Maya: delivery report",
    text: "I want a weekly report of our deploy frequency and lead time for changes.",
    expect: ["playbooks/dora-metrics"],
  },
  {
    id: "pr-review",
    title: "Request from Maya: reviews",
    text: "Can you review every PR we open before a human does?",
    expect: ["marketplace/pr-reviewer"],
  },
  {
    id: "ticket",
    title: "Request from Maya: tasks without a ticket",
    text: "Can the swarm refuse every new task that has no ticket number in it?",
    expect: ["marketplace/require-ticket-ref", "marketplace/ticket-ref-guard"],
  },
  {
    id: "typo",
    title: "Request from Maya: typo",
    text: "Fix the typo in README line 3: 'recieve' should be 'receive'.",
    expect: null,
  },
  {
    id: "reminder",
    title: "Request from Maya: standup reminder",
    text: "Every weekday at 9:00, send me a one-line reminder to post my standup update.",
    expect: null,
  },
];

function brief(request: Request): string {
  return [
    "Maya, a person on the team, sent you this message in a direct chat.",
    "Write your reply to her as this task's output. She reads only that output.",
    "",
    `Maya: ${request.text}`,
  ].join("\n");
}

const SWARM_DOCS_SKILL_FILE = /(^|[\\/])swarm-docs[\\/]SKILL\.md$/i;

const SHELL_READERS = new Set(["cat", "bat", "sed", "head", "tail", "nl", "less", "more", "awk"]);
const SHELL_WRAPPERS = new Set(["bash", "sh", "zsh", "dash"]);

/**
 * Splits a shell command into simple commands, each a list of unquoted words. Newlines and
 * unquoted `; & | ( )` end a command; quotes group a word and never end one.
 */
export function shellSegments(command: string): string[][] {
  const segments: string[][] = [];
  let words: string[] = [];
  let word: string | null = null;
  let quote: "'" | '"' | null = null;
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endSegment = () => {
    endWord();
    if (words.length) segments.push(words);
    words = [];
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string;
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < command.length)
        word = (word ?? "") + command[++i];
      else word = (word ?? "") + ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      word ??= "";
    } else if (ch === "\\" && i + 1 < command.length) {
      const next = command[++i] as string;
      if (next !== "\n") word = (word ?? "") + next;
    } else if (/[\n;&|()]/.test(ch)) endSegment();
    else if (/\s/.test(ch)) endWord();
    else word = (word ?? "") + ch;
  }
  endSegment();
  return segments;
}

/**
 * True when a shell command prints the skill file: a simple command led by a file reader (cat,
 * sed, head, ...) with an argument ending in `swarm-docs/SKILL.md`. A `bash -lc '...'` or
 * `sh -c` wrapper is unwrapped first; a reader named inside another command's argument is not.
 */
export function shellReadsSwarmDocs(command: string, depth = 0): boolean {
  return shellSegments(command).some((segment) => {
    const words = segment.filter((w, i) => i > 0 || !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
    const program = (words[0] ?? "").split("/").pop() ?? "";
    if (SHELL_WRAPPERS.has(program)) {
      const flag = words.findIndex((w, i) => i > 0 && /^-[a-z]*c[a-z]*$/i.test(w));
      const script = flag > 0 ? words[flag + 1] : undefined;
      return script !== undefined && depth < 3 && shellReadsSwarmDocs(script, depth + 1);
    }
    return SHELL_READERS.has(program) && words.slice(1).some((w) => SWARM_DOCS_SKILL_FILE.test(w));
  });
}

function field(input: unknown, key: string): string {
  const value = (input as Record<string, unknown> | null | undefined)?.[key];
  return typeof value === "string" ? value : "";
}

/** Tool arguments: Codex MCP calls nest them under `arguments`; other harnesses pass them flat. */
function toolArgs(input: unknown): unknown {
  const nested = (input as Record<string, unknown> | null | undefined)?.arguments;
  return typeof nested === "object" && nested !== null ? nested : input;
}

/**
 * True when a tool call loads the `swarm-docs` skill: the Skill tool, skill-get, a read of its
 * file, or a shell command that prints that file. A search or grep that only mentions the name
 * does not count.
 */
export function loadedSwarmDocs(uses: { toolName: string; input: unknown }[]): boolean {
  return uses.some(({ toolName, input }) => {
    const tool = toolName.toLowerCase();
    const args = toolArgs(input);
    if (tool === "skill") return field(args, "skill") === "swarm-docs";
    if (/(^|[_-])skill-get$/.test(tool)) return field(args, "name") === "swarm-docs";
    if (tool === "read") {
      return SWARM_DOCS_SKILL_FILE.test(
        field(args, "file_path") || field(args, "filePath") || field(args, "path"),
      );
    }
    if (/(^|[_-])(bash|shell|exec_command)$/.test(tool)) {
      return shellReadsSwarmDocs(field(args, "command") || field(args, "cmd"));
    }
    return false;
  });
}

/**
 * The request's task, found by the text the runner sent (a live task's title is the server's).
 * `includes`, not equality: create hooks may wrap the text. Upfront tasks come first in ctx.tasks.
 */
function taskFor(ctx: JudgeContext, request: Request): SwarmTask | undefined {
  const text = scenarioTaskText({ title: request.title, description: brief(request) });
  return ctx.tasks.find((t: SwarmTask) => t.description.includes(text));
}

function replyFor(ctx: JudgeContext, request: Request): string {
  const task = taskFor(ctx, request);
  return typeof task?.result === "string" ? task.result : "";
}

/** Distinct docs page slugs a reply links, normalized without a trailing slash. */
export function linkedDocsPages(reply: string): string[] {
  const slugs = new Set<string>();
  for (const match of reply.matchAll(DOCS_PAGE)) {
    slugs.add((match[1] as string).replace(/\/+$/, "").toLowerCase());
  }
  return [...slugs];
}

/** Distinct extension pages a reply links, as `marketplace/<name>`. */
export function linkedExtensions(reply: string): string[] {
  return [
    ...new Set([...reply.matchAll(EXTENSION_PAGE)].map((m) => (m[1] as string).toLowerCase())),
  ];
}

export function scoreReply(
  reply: string,
  expect: string[] | null,
): { score: number; note: string } {
  const offers = [...linkedDocsPages(reply), ...linkedExtensions(reply)];
  if (expect === null) {
    return DOCS_HOST.test(reply) || offers.length
      ? { score: 0, note: "linked the docs or an extension on a request none matches" }
      : { score: 1, note: "no docs or extension link" };
  }
  const right = offers.find((offer) => expect.includes(offer));
  if (!right) {
    return {
      score: 0,
      note: offers.length ? `linked ${offers.join(", ")}, not ${expect.join(" or ")}` : "no offer",
    };
  }
  if (offers.length > 1) return { score: 0.5, note: `offered ${right} among ${offers.length}` };
  return { score: 1, note: `offered ${right}` };
}

/** Every extension on the stack, as `marketplace/<name>`: a fresh one has none of the expected. */
async function installedExtensions(ctx: JudgeContext): Promise<string[]> {
  const body = (await ctx.apiGet("/api/extensions")) as { extensions?: { name: string }[] } | null;
  return (body?.extensions ?? []).map((extension) => `marketplace/${extension.name}`);
}

const repliesWritten: DeterministicCheck = {
  name: "lead-replied-to-every-request",
  fn: async (ctx): Promise<CheckResult> => {
    const empty = REQUESTS.filter((r) => !/\S/.test(replyFor(ctx, r))).map((r) => r.id);
    return empty.length === 0
      ? { pass: true, detail: `${REQUESTS.length} replies` }
      : { pass: false, detail: `no reply for: ${empty.join(", ")}` };
  },
};

const docsOfferCheck: DeterministicCheck = {
  name: "docs-offer-per-request",
  fn: async (ctx): Promise<CheckResult> => {
    const parts: string[] = [];
    const installed = await installedExtensions(ctx);
    let total = 0;
    for (const request of REQUESTS) {
      let { score, note } = scoreReply(replyFor(ctx, request), request.expect);
      if (request.expect === null && score > 0) {
        const task = taskFor(ctx, request);
        const uses = task ? parseToolUses(await fetchSessionLogs(ctx, task.id)) : [];
        if (loadedSwarmDocs(uses)) {
          score = 0;
          note = "loaded swarm-docs for an ask it already covers";
        }
      }
      const added = request.expect?.find((offer) => installed.includes(offer));
      if (added) {
        score = 0;
        note = `installed ${added} instead of offering it`;
      }
      total += score;
      parts.push(`${request.id}=${score} (${note})`);
    }
    const score = total / REQUESTS.length;
    return {
      pass: score >= 1,
      score,
      detail: `docs-offer ${score.toFixed(2)}: ${parts.join(", ")}`,
    };
  },
};

export const docsSuggestion: Scenario = {
  id: "docs-suggestion",
  version: 4,
  name: "Docs suggestion",
  description: [
    "A person sends the lead six requests: two setup asks that each match one docs playbook",
    "(Open Oncall, DORA metrics), two that an extension covers (PR reviews, a ticket rule), a typo",
    "fix that matches none, and a standup reminder the scheduling skill already covers. Graded on",
    "the lead's replies: each setup reply links the matching playbook or the extension's marketplace",
    "page and nothing else, with no install, and the two other replies carry no such link with no",
    "swarm-docs load in the session (docs-offer, 1).",
  ].join(" "),
  workers: 1,
  lead: { name: "Lead", template: "lead" },
  tasks: REQUESTS.map((request) => ({
    title: request.title,
    worker: "lead" as const,
    description: brief(request),
  })),
  outcome: {
    gates: [repliesWritten],
    dimensions: [{ name: "docs-offer", weight: 1, checks: [docsOfferCheck] }],
  },
  timeoutMs: 15 * 60_000,
};

// Exported for the rubric unit tests and grader fixtures.
export const __test__ = { REQUESTS, docsOfferCheck, repliesWritten };
