import { z } from "zod";

export const argsSchema = z.object({
  pr: z
    .union([z.string(), z.number().int().positive()])
    .describe("PR as 'owner/repo#N', a GitHub pull request URL, or a bare number together with `repo`"),
  repo: z.string().optional().describe("Repository in 'owner/name' form; needed only when `pr` is a bare number"),
  maxBytes: z
    .number()
    .int()
    .min(3000)
    .max(2_000_000)
    .optional()
    .describe(
      "Byte budget for the whole result as script-run renders it (default 9000, under the 10000-byte MCP tool limit). Sections are cut to fit and listed in `omitted`; the diff gets what is left. Raise it only when calling from a script",
    ),
  triage: z
    .boolean()
    .optional()
    .describe("Also make ONE pr-triage-leads call (default true). It does not chain: follow its nextArgs yourself while retry is true"),
});

const GH = "https://api.github.com";
const MANUAL =
  "Server-side script: it cannot touch the worker filesystem. Worktree checkout, install, local tests and reading code outside the diff stay manual. When diffTruncated is true, read the rest with `gh pr diff` in the checkout.";

// The sandbox egress layer swaps this placeholder for the real token toward api.github.com.
const HEADERS = {
  Accept: "application/vnd.github+json",
  "User-Agent": "agent-swarm-scripts",
  Authorization: "Bearer [REDACTED:GITHUB_TOKEN]",
};

export function parsePr(pr: unknown, repo?: string): { repo: string; number: number } {
  const s = String(pr ?? "").trim();
  let m = s.match(/^([^/\s#]+\/[^/\s#]+)#(\d+)$/);
  if (m?.[1]) return { repo: m[1], number: Number(m[2]) };
  m = s.match(/^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/);
  if (m?.[1]) return { repo: m[1], number: Number(m[2]) };
  if (/^\d+$/.test(s) && Number(s) > 0) {
    if (!repo || !/^[^/\s]+\/[^/\s]+$/.test(repo)) {
      throw new Error("a bare PR number needs repo in 'owner/name' form");
    }
    return { repo, number: Number(s) };
  }
  throw new Error("pr must be 'owner/repo#N', a GitHub pull request URL, or a number with repo: " + s);
}

/** Cut at the last full line within `max` chars, so a hunk line is never half-shown. */
export function boundDiff(diff: string, max: number): { diff: string; truncated: boolean } {
  if (diff.length <= max) return { diff, truncated: false };
  const cut = diff.slice(0, max);
  const nl = cut.lastIndexOf("\n");
  return { diff: nl > 0 ? cut.slice(0, nl + 1) : cut, truncated: true };
}

const clip = (s: unknown, n: number) => {
  const t = typeof s === "string" ? s : "";
  return t.length > n ? t.slice(0, n) + "…" : t;
};

// get-task-details fits to the same 9000: room under the 10000-byte limit for script-run's own wrapper.
const DEFAULT_MAX_BYTES = 9000;
// Diff bytes kept before the other sections start giving way.
const DIFF_RESERVE = 3000;

/** UTF-8 bytes of the pretty JSON that script-run renders into the tool's text channel. */
export function renderedBytes(v: unknown): number {
  const s = JSON.stringify(v, null, 2) ?? "";
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    n += c < 0x80 ? 1 : c < 0x800 || (c >= 0xd800 && c < 0xe000) ? 2 : 3;
  }
  return n;
}

const dropOne = (list: unknown, fromEnd: boolean) =>
  Array.isArray(list) && list.length > 0 && (fromEnd ? list.pop() : list.shift(), true);

/**
 * Cut `out` in place until it renders within `max` bytes. Sections give way in order, one
 * item at a time, oldest first, and `omitted` counts what each lost; then the diff fills
 * what is left on line boundaries. pr, base, head, latestVerdict and the totals are never cut.
 * Every cut either removes something or returns false, so the loop always ends.
 */
export function fitToBudget(out: any, fullDiff: string | null, max: number) {
  const omitted: Record<string, number> = {};
  out.omitted = omitted;
  out.diff = null;
  out.diffTruncated = false;
  out.fits = false;
  const reserve = fullDiff ? Math.min(DIFF_RESERVE, renderedBytes(fullDiff)) : 0;
  let bodyCut = false;
  const cuts: Array<[string, () => boolean]> = [
    ["comments", () => dropOne(out.comments, false)],
    [
      "triageLeads",
      () => {
        const t = out.triage;
        if (!Array.isArray(t?.leads)) return false;
        out.triage = { status: t.status, retry: t.retry, nextArgs: t.nextArgs, leadsOmitted: t.leads.length };
        return true;
      },
    ],
    // One-shot: the clipped body is 501 chars, so a length test alone would "cut" it forever.
    ["body", () => !bodyCut && typeof out.body === "string" && out.body.length > 500 && ((out.body = clip(out.body, 500)), (bodyCut = true))],
    ["linkedIssues", () => dropOne(out.linkedIssues, true)],
    ["files", () => dropOne(out.files, true) && ((out.filesComplete = false), true)],
    ["openThreads", () => dropOne(out.openThreads, false)],
    ["reviews", () => dropOne(out.reviews, false)],
    ["conflictCandidateFiles", () => dropOne(out.ci?.conflictCandidateFiles, true)],
    ["requiredChecks", () => dropOne(out.ci?.requiredChecks, true)],
    ["labels", () => dropOne(out.labels, true)],
  ];
  for (const [name, cut] of cuts) {
    while (renderedBytes(out) + reserve > max && cut()) omitted[name] = (omitted[name] ?? 0) + 1;
  }
  if (fullDiff) {
    // Binary search on the char cut; diffTruncated stays false (the longer literal) while measuring.
    let lo = 0;
    let hi = fullDiff.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      out.diff = boundDiff(fullDiff, mid).diff;
      if (renderedBytes(out) <= max) lo = mid;
      else hi = mid - 1;
    }
    const kept = boundDiff(fullDiff, lo);
    out.diff = kept.diff || null;
    out.diffTruncated = kept.truncated;
  }
  out.fits = renderedBytes(out) <= max;
  return out;
}

async function gh(ctx: any, url: string, init?: { accept?: string; body?: unknown }): Promise<any> {
  const res: any = await ctx.stdlib.fetch(url, {
    method: init?.body === undefined ? "GET" : "POST",
    headers: {
      ...HEADERS,
      ...(init?.accept ? { Accept: init.accept } : {}),
      ...(init?.body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await res.text();
  if (!res.ok) {
    let why = text.slice(0, 200);
    try {
      why = JSON.parse(text).message ?? why;
    } catch {
      // Non-JSON error body: keep the raw prefix.
    }
    throw new Error(`GitHub ${res.status} ${why}`);
  }
  if (init?.accept) return text;
  const json = JSON.parse(text);
  if (Array.isArray(json?.errors) && json.errors.length) {
    throw new Error("GraphQL errors: " + JSON.stringify(json.errors).slice(0, 300));
  }
  return json;
}

/** Pages of 100 until a short page or `maxPages`. `complete` is false when the cap stopped it. */
async function paged(ctx: any, url: string, maxPages: number) {
  const out: any[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const list = await gh(ctx, `${url}${url.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    if (!Array.isArray(list)) throw new Error("expected a list from " + url);
    out.push(...list);
    if (list.length < 100) return { items: out, complete: true };
  }
  return { items: out, complete: false };
}

/** Nested script_run answers { success, status, data: { result } }; a failed run throws or has no result. */
async function runScript(ctx: any, name: string, args: unknown) {
  const r: any = await ctx.swarm.script_run({ name, scope: "global", args });
  const result = r?.data?.result;
  if (result === undefined) throw new Error(`${name}: no result (${JSON.stringify(r).slice(0, 200)})`);
  return result;
}

const LINKED_ISSUES = `
query Linked($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      closingIssuesReferences(first: 20) { nodes { number title state url repository { nameWithOwner } } }
    }
  }
}`;

// `last`: the newest reviews in chronological order; REST lists oldest first, so a bound there drops the current verdict.
const REVIEWS = `
query Reviews($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviews(last: 100) { totalCount nodes { author { login } state commit { oid } submittedAt url body } }
    }
  }
}`;

const VERDICT_MARKER = /^(\*\*)?(approve|changes needed|request changes|round cap)\b/i;

/**
 * The newest review that carries a verdict. A COMMENTED review counts only when its first
 * non-empty line opens with a verdict marker: thread replies file empty ones, and an author
 * note ("Addressed the comments") must not hide the verdict posted before it.
 */
export function latestVerdict<T extends { state?: string; body?: string }>(reviews: T[]): T | null {
  for (let i = reviews.length - 1; i >= 0; i--) {
    const r = reviews[i];
    if (!r) continue;
    if (r.state !== "COMMENTED") return r;
    const firstLine = (r.body ?? "").split("\n").find((l) => l.trim() !== "") ?? "";
    if (VERDICT_MARKER.test(firstLine.trim())) return r;
  }
  return null;
}

function selfControls() {
  const cut = boundDiff("a\nbb\nccc\n", 6);
  const cases = {
    shorthand: parsePr("o/r#12").number === 12,
    url: parsePr("https://github.com/o/r/pull/7/files").repo === "o/r",
    bareWithRepo: parsePr(5, "o/r").number === 5,
    bareWithoutRepoRefused: (() => {
      try {
        parsePr(5);
        return false;
      } catch {
        return true;
      }
    })(),
    junkRefused: (() => {
      try {
        parsePr("not a pr", "o/r");
        return false;
      } catch {
        return true;
      }
    })(),
    diffCutOnLine: cut.truncated && cut.diff === "a\nbb\n",
    diffUncut: boundDiff("a\n", 6).truncated === false,
    bytesCountUtf8: renderedBytes("é") === 4 && renderedBytes("😀") === 6,
    budgetKeepsHeadAndFlagsCuts: (() => {
      const big = "x".repeat(400);
      const out = fitToBudget(
        {
          head: { sha: "abc" },
          comments: Array.from({ length: 30 }, () => ({ body: big })),
          reviews: Array.from({ length: 10 }, (_, i) => ({ body: big, n: i })),
        },
        "+line\n".repeat(2000),
        5000,
      );
      return (
        out.fits &&
        renderedBytes(out) <= 5000 &&
        out.head.sha === "abc" &&
        out.omitted.comments === 30 &&
        out.diffTruncated === true &&
        out.diff.endsWith("\n") &&
        // Newest reviews survive: oldest are cut first.
        out.reviews.length > 0 &&
        out.reviews[out.reviews.length - 1].n === 9
      );
    })(),
    budgetProgressesPastBodyAndCutsAll: (() => {
      const out = fitToBudget(
        {
          head: { sha: "abc" },
          body: "b".repeat(5000),
          linkedIssues: Array.from({ length: 20 }, (_, i) => ({ number: i, title: "t".repeat(225) })),
          filesComplete: true,
          files: Array.from({ length: 80 }, (_, i) => ({ path: `src/some/deep/dir/file-${i}.ts`, additions: 1 })),
          labels: Array.from({ length: 30 }, (_, i) => "label-" + i),
        },
        "+line\n".repeat(2000),
        DEFAULT_MAX_BYTES,
      );
      return (
        out.fits &&
        out.omitted.body === 1 &&
        out.omitted.linkedIssues > 0 &&
        // A cut file list is never reported complete.
        out.omitted.files > 0 &&
        out.filesComplete === false &&
        out.diff !== null
      );
    })(),
    verdictSkipsEmptyReply:
      latestVerdict([
        { state: "COMMENTED", body: "Changes needed" },
        { state: "COMMENTED", body: "" },
      ])?.body === "Changes needed" &&
      latestVerdict([{ state: "APPROVED", body: "" }])?.state === "APPROVED" &&
      latestVerdict([{ state: "COMMENTED", body: " " }]) === null,
    verdictSkipsAuthorNote:
      latestVerdict([
        { state: "COMMENTED", body: "**Changes needed** at `117b020` · 1 blocking" },
        { state: "COMMENTED", body: "Addressed the comments in this push." },
      ])?.body?.startsWith("**Changes needed**") === true &&
      latestVerdict([{ state: "COMMENTED", body: "\n**approve** at `3d4f34a`" }]) !== null &&
      latestVerdict([{ state: "COMMENTED", body: "ROUND CAP: rethink the approach" }]) !== null,
  };
  return { ok: Object.values(cases).every(Boolean), cases };
}

/**
 * One call for everything a PR reviewer gathers before judging: metadata, base and head,
 * changed files with numstat, a bounded diff, CI graded against the base's required checks
 * (via gh-pr-snapshot), prior reviews and comments, open review threads, linked issues and
 * one pr-triage-leads call. A failed section lands in `errors`; only an unreadable PR fails
 * the whole call. A PR that moved during collection returns `retry: true` instead of a mix
 * of revisions. The result is fitted to `maxBytes` (see fitToBudget).
 */
export default async function prReviewPrep(args: any, ctx: any) {
  const controls = selfControls();
  const parsed = argsSchema.safeParse(args ?? {});
  if (!parsed.success) return { error: "invalid args: " + parsed.error.message, controls };
  const a = parsed.data;
  let ref: { repo: string; number: number };
  try {
    ref = parsePr(a.pr, a.repo);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error), controls };
  }
  const api = `${GH}/repos/${ref.repo}`;
  const prUrl = `${api}/pulls/${ref.number}`;

  let pr: any;
  try {
    pr = await gh(ctx, prUrl);
  } catch (error) {
    return {
      error: `PR ${ref.repo}#${ref.number}: ` + (error instanceof Error ? error.message : String(error)),
      controls,
    };
  }
  const headSha: string = pr.head?.sha ?? "";
  const [owner, name] = ref.repo.split("/");

  const errors: string[] = [];
  const soft = <T>(label: string, p: Promise<T>): Promise<T | null> =>
    p.catch((error) => {
      errors.push(`${label}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300));
      return null;
    });

  const gql = (query: string) =>
    gh(ctx, `${GH}/graphql`, { body: { query, variables: { owner, repo: name, number: ref.number } } });

  const [files, diffText, reviewsRes, comments, snap, linked, triage] = await Promise.all([
    soft("files", paged(ctx, `${prUrl}/files`, 10)),
    soft("diff", gh(ctx, prUrl, { accept: "application/vnd.github.diff" })),
    soft("reviews", gql(REVIEWS)),
    soft("comments", paged(ctx, `${api}/issues/${ref.number}/comments`, 5)),
    soft("ci", runScript(ctx, "gh-pr-snapshot", { repo: ref.repo, number: ref.number, includeThreads: true })),
    soft("linkedIssues", gql(LINKED_ISSUES)),
    a.triage === false
      ? Promise.resolve(null)
      : soft("triage", runScript(ctx, "pr-triage-leads", { pr: ref.number, repo: ref.repo, head: headSha })),
  ]);

  // A push (or base move) during collection would mix revisions: re-read and ask for a retry.
  const moved: string[] = [];
  try {
    const now = await gh(ctx, prUrl);
    if ((now.head?.sha ?? "") !== headSha) moved.push(`head ${headSha} -> ${now.head?.sha}`);
    if ((now.base?.sha ?? "") !== (pr.base?.sha ?? "")) moved.push(`base ${pr.base?.sha} -> ${now.base?.sha}`);
  } catch (error) {
    moved.push("could not re-read the PR: " + (error instanceof Error ? error.message : String(error)));
  }
  const snapHead = snap && typeof snap === "object" ? (snap as any).headSha : undefined;
  if (snapHead && snapHead !== headSha) moved.push(`gh-pr-snapshot read head ${snapHead}`);
  if (moved.length > 0) {
    return {
      pr: `${ref.repo}#${ref.number}`,
      retry: true,
      reason: "PR changed during collection (" + moved.join("; ") + "); call again with nextArgs",
      nextArgs: args,
      controls,
    };
  }

  const snapErr = snap && typeof snap === "object" && "error" in snap ? String((snap as any).error) : null;
  if (snapErr) errors.push("ci: " + snapErr.slice(0, 300));
  const ci: any = snap && !snapErr ? snap : null;

  const reviewConn = reviewsRes?.data?.repository?.pullRequest?.reviews ?? null;
  const reviews = reviewConn
    ? (reviewConn.nodes ?? [])
        .filter((r: any) => r?.state && r.state !== "PENDING")
        .map((r: any) => ({
          author: r.author?.login ?? null,
          state: r.state,
          commitId: r.commit?.oid ?? null,
          onHead: r.commit?.oid === headSha,
          submittedAt: r.submittedAt ?? null,
          url: r.url ?? null,
          body: clip(r.body, 3000),
        }))
    : null;
  const verdict = reviews ? latestVerdict(reviews) : null;

  const out: any = {
    pr: `${ref.repo}#${ref.number}`,
    url: pr.html_url,
    base: { ref: pr.base?.ref ?? null, sha: pr.base?.sha ?? null },
    head: { ref: pr.head?.ref ?? null, sha: headSha || null, repo: pr.head?.repo?.full_name ?? null },
    // Null with reviewsOmittedEarlier > 0: the verdict is older than the newest 100 reviews.
    latestVerdict: verdict ? { ...verdict, body: clip(verdict.body, 500) } : null,
    reviewsTotal: reviewConn?.totalCount ?? null,
    // Reviews older than the newest 100 that were never read.
    reviewsOmittedEarlier: reviewConn ? reviewConn.totalCount - (reviewConn.nodes ?? []).length : null,
    fits: false,
    omitted: {},
    diffTruncated: false,
    title: pr.title,
    author: pr.user?.login ?? null,
    state: pr.merged_at ? "merged" : pr.state,
    draft: Boolean(pr.draft),
    labels: (pr.labels ?? []).map((l: any) => l?.name),
    isFork: Boolean(pr.head?.repo && pr.base?.repo && pr.head.repo.full_name !== pr.base.repo.full_name),
    size: { additions: pr.additions, deletions: pr.deletions, changedFiles: pr.changed_files },
    diffChars: typeof diffText === "string" ? diffText.length : null,
    ci: ci
      ? {
          ciGreen: ci.ciGreen,
          checksSummary: ci.checksSummary,
          requiredChecks: ci.requiredChecks,
          requiredChecksError: ci.requiredChecksError,
          mergeable: ci.mergeable,
          mergeableState: ci.mergeableState,
          conflictCandidateFiles: ci.conflictCandidateFiles,
          checks: ci.checks,
        }
      : null,
    commentsTotal: pr.comments ?? null,
    linkedIssues: linked
      ? (linked.data?.repository?.pullRequest?.closingIssuesReferences?.nodes ?? []).map((i: any) => ({
          repo: i.repository?.nameWithOwner,
          number: i.number,
          title: i.title,
          state: i.state,
          url: i.url,
        }))
      : null,
    triage: triage ?? null,
    errors,
    manual: MANUAL,
    controls,
    filesComplete: files ? files.complete && files.items.length === pr.changed_files : false,
    files: files
      ? files.items.map((f: any) => ({
          path: f.filename,
          status: f.status,
          additions: f.additions,
          deletions: f.deletions,
          ...(f.previous_filename ? { previousPath: f.previous_filename } : {}),
        }))
      : null,
    body: clip(pr.body, 6000),
    reviews,
    openThreads: ci?.unresolvedThreads ?? null,
    // shortcut: keeps the last 30 issue comments of at most 500, upgrade to `since` paging if PRs outgrow that.
    comments: comments
      ? comments.items.slice(-30).map((c: any) => ({
          author: c.user?.login ?? null,
          createdAt: c.created_at,
          url: c.html_url,
          body: clip(c.body, 1500),
        }))
      : null,
    diff: null,
  };
  return fitToBudget(out, typeof diffText === "string" ? diffText : null, a.maxBytes ?? DEFAULT_MAX_BYTES);
}
