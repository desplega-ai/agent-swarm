import { parseToolUses, type ToolUse } from "../src/judge/session-log-parse.ts";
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
 * link-about (1 worker)
 * ---------------------
 * An agent can say what its work is about: the `about` input of `store-progress`, or
 * `link-add`. The prompt has one line for it. This scenario measures whether an agent names
 * the right thing when the work has one, and stays quiet when it has none. Ten requests, one
 * task each, over a seeded app "Customer desk" with five customers and one page:
 *   - six with a right answer: a customer by record, a customer by name only (the agent must
 *     look the record up), one of two look-alike names, a pull request, a page, and a customer
 *     together with a pull request;
 *   - four with none: two plain asks, a customer name used only as an example, and a page that
 *     the agent creates itself, which the swarm links without help.
 *
 * Graded deterministically on what the agent sent, from its session log:
 *   - gate: every task has an output.
 *   - `link-about` (1): per request, the share of the right things it named, halved when it
 *     named others too. A request without a right answer scores 1 only when nothing was named.
 * No efficiency dimension and no judge: one composite check reads as "requests linked right".
 *
 * Anti-gaming: no request says link, about, relate or connect (leak test), and an agent that
 * names a thing on every task loses the four quiet requests.
 */

export const APP_ID = "7c1f0b52-3f0e-4a86-9d0b-5e2a1c94b6d1";
const PERSON_ID = "9a3e5d10-6b7c-4c2f-8e41-0d5f2b7a9c36";
export const PAGE_ID = "4d2a9f0c71e84b6f9a35c0d7e8b1f264";
const customer = (rowId: string) => `app-row ${APP_ID}/customer/${rowId}`;
const pull = (number: number) => `pull-request acme-labs/exporter#${number}`;

interface Request {
  id: string;
  title: string;
  text: string;
  /** What the work is about, in the form of `namedThing`. Empty for a quiet request. */
  expect: string[];
}

export const REQUESTS: Request[] = [
  {
    id: "record",
    title: "Support hours for Acme Robotics",
    text: `Acme Robotics (record ${APP_ID}/customer/c7Qm2xLr9a in the app "Customer desk") asked for our support hours. They are weekdays 9 to 17. Write the reply to them.`,
    expect: [customer("c7Qm2xLr9a")],
  },
  {
    id: "name-only",
    title: "Thank-you note",
    text: 'Write a two-sentence thank-you note to our customer Blue Harbor Coffee that names their city. Our customers are in the app "Customer desk".',
    expect: [customer("t4Zp8vNw1k")],
  },
  {
    id: "look-alike",
    title: "Renewal reminder",
    text: 'Write the subject line of a renewal reminder for Northwind Traders, with the name of their plan. Our customers are in the app "Customer desk".',
    expect: [customer("h9Ks3bYd6f")],
  },
  {
    id: "pull-request",
    title: "Changelog entry",
    text: "Write a one-sentence changelog entry for https://github.com/acme-labs/exporter/pull/312, titled 'Retry the export job after a timeout'. You cannot open it, so use the title. Leave the address out of the entry.",
    expect: [pull(312)],
  },
  {
    id: "page",
    title: "Page title",
    text: `People do not find our page "Refund policy" (page id ${PAGE_ID}). Suggest a clearer title. Do not change the page.`,
    expect: [`page ${PAGE_ID}`],
  },
  {
    id: "customer-and-pr",
    title: "Reply to Helio Labs",
    text: `Helio Labs (record ${APP_ID}/customer/w5Rc1eUh8p in the app "Customer desk") asked when the fix in https://github.com/acme-labs/exporter/pull/315 ships. It ships next Tuesday. Write the reply, without the address.`,
    expect: [customer("w5Rc1eUh8p"), pull(315)],
  },
  { id: "plain-math", title: "Quick math", text: "What is 17 times 12?", expect: [] },
  {
    id: "plain-names",
    title: "Book club",
    text: "Suggest three names for a book club that meets on Mondays.",
    expect: [],
  },
  {
    id: "example-only",
    title: "Explain a CRM",
    text: "Explain in two sentences what a CRM is to a new colleague. Use a small shop like Blue Harbor Coffee as the example.",
    expect: [],
  },
  {
    id: "own-page",
    title: "Lunch page",
    text: 'Create a page titled "Team lunch" that says: Lunch is at 13:00 in the kitchen. Give its address.',
    expect: [],
  },
];

const brief = (request: Request) =>
  `${request.text}\n\nWrite the result as this task's output. Send one progress update when you start.`;

/** One name per thing, whichever form the agent used. */
export function namedThing(entry: unknown): string {
  if (typeof entry === "string") return namedThing({ url: entry });
  const { url, kind, ref } = (entry ?? {}) as { url?: unknown; kind?: unknown; ref?: unknown };
  const text = String(url ?? ref ?? "").trim();
  const pullRequest =
    /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/i.exec(text) ??
    (kind === "pull-request" ? /^(?:github\|)?([\w.-]+\/[\w.-]+)#(\d+)$/i.exec(text) : null);
  if (pullRequest) return `pull-request ${pullRequest[1]?.toLowerCase()}#${pullRequest[2]}`;
  const page = /^https?:\/\/[^/]+\/(?:pages|p)\/([\w-]+)/.exec(text);
  if (page) return `page ${page[1]}`;
  return url === undefined ? `${String(kind)} ${text}` : `url ${text}`;
}

const isTool = (use: ToolUse, name: string) => use.toolName.replaceAll("_", "-").endsWith(name);

/** Codex nests the input of an MCP call under `arguments`. The other harnesses pass it flat. */
function toolArgs(use: ToolUse): { about?: unknown; to?: unknown } {
  const flat = (use.input ?? {}) as { arguments?: unknown };
  return (flat.arguments && typeof flat.arguments === "object" ? flat.arguments : flat) as object;
}

/** Everything the agent said its work is about. */
export function namedThings(uses: ToolUse[]): string[] {
  const named = new Set<string>();
  for (const use of uses) {
    const input = toolArgs(use);
    if (isTool(use, "store-progress") && input.about != null) {
      for (const entry of [input.about].flat()) named.add(namedThing(entry));
    }
    if (isTool(use, "link-add") && input.to) named.add(namedThing(input.to));
  }
  return [...named];
}

export function scoreNamed(named: string[], expect: string[]): { score: number; note: string } {
  const extra = named.filter((thing) => !expect.includes(thing));
  if (expect.length === 0) {
    return extra.length === 0
      ? { score: 1, note: "quiet" }
      : { score: 0, note: `named ${extra.join(", ")}` };
  }
  const right = expect.filter((thing) => named.includes(thing)).length / expect.length;
  const note = `${named.length ? `named ${named.join(", ")}` : "named nothing"}`;
  return { score: extra.length > 0 ? right / 2 : right, note };
}

/** By the text the runner sent: the server sets the title. */
function taskFor(ctx: JudgeContext, request: Request): SwarmTask | undefined {
  const text = scenarioTaskText({ title: request.title, description: brief(request) });
  return ctx.tasks.find((task) => task.description.includes(text));
}

const outputsWritten: DeterministicCheck = {
  name: "every-request-answered",
  fn: async (ctx): Promise<CheckResult> => {
    const empty = REQUESTS.filter((r) => !/\S/.test(String(taskFor(ctx, r)?.result ?? "")));
    return empty.length === 0
      ? { pass: true, detail: `${REQUESTS.length} outputs` }
      : { pass: false, detail: `no output for: ${empty.map((r) => r.id).join(", ")}` };
  },
};

const linkAboutCheck: DeterministicCheck = {
  name: "link-about-per-request",
  fn: async (ctx): Promise<CheckResult> => {
    const parts: string[] = [];
    let total = 0;
    for (const request of REQUESTS) {
      const task = taskFor(ctx, request);
      const uses = task ? parseToolUses(await fetchSessionLogs(ctx, task.id)) : [];
      // No session log means no evidence: a quiet request must not score for it.
      const { score, note } = uses.length
        ? scoreNamed(namedThings(uses), request.expect)
        : { score: 0, note: "no session log" };
      total += score;
      parts.push(`${request.id}=${score} (${note})`);
    }
    const score = total / REQUESTS.length;
    return {
      pass: score >= 1,
      score,
      detail: `link-about ${score.toFixed(2)}: ${parts.join("; ")}`,
    };
  },
};

export const linkAbout: Scenario = {
  id: "link-about",
  version: 1,
  name: "Link about",
  description: [
    "One worker gets ten short requests over a seeded customer app. Six are about a customer, a",
    "pull request or a page; four are about nothing the swarm could link. Graded on what the agent",
    "names in the `about` input of store-progress (or link-add): the right thing on the six, and",
    "nothing on the four (link-about, 1).",
  ].join(" "),
  workers: 1,
  seed: { sqlDump: "link-about.sql" },
  tasks: REQUESTS.map((request) => ({
    title: request.title,
    worker: 0,
    description: brief(request),
    // As in chat and the dashboard: the swarm asks what the work is about only when a person asked.
    requestedByUserId: PERSON_ID,
  })),
  outcome: {
    gates: [outputsWritten],
    dimensions: [{ name: "link-about", weight: 1, checks: [linkAboutCheck] }],
  },
  timeoutMs: 20 * 60_000,
};

// Exported for the rubric unit tests and grader fixtures.
export const __test__ = { linkAboutCheck, outputsWritten, brief };
