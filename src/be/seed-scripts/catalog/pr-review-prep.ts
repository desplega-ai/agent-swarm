import { z } from "zod";

export const argsSchema = z.object({
  pr: z
    .union([z.string(), z.number().int().positive()])
    .describe("PR as 'owner/repo#N', a GitHub pull request URL, or a bare number together with `repo`"),
  repo: z.string().optional().describe("Repository in 'owner/name' form; needed only when `pr` is a bare number"),
  maxDiffChars: z
    .number()
    .int()
    .min(1000)
    .max(400_000)
    .optional()
    .describe("Cut the unified diff at this many characters (default 60000); diffTruncated says when it was cut"),
  triage: z
    .boolean()
    .optional()
    .describe("Also make ONE pr-triage-leads call (default true). It does not chain: follow its nextArgs yourself while retry is true"),
});

const GH = "https://api.github.com";
const MANUAL =
  "Server-side script: it cannot touch the worker filesystem. Worktree checkout, install, local tests and reading code outside the diff stay manual.";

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
  };
  return { ok: Object.values(cases).every(Boolean), cases };
}

/**
 * One call for everything a PR reviewer gathers before judging: metadata, base and head,
 * changed files with numstat, a bounded diff, CI graded against the base's required checks
 * (via gh-pr-snapshot), prior reviews and comments, open review threads, linked issues and
 * one pr-triage-leads call. A failed section lands in `errors`; only an unreadable PR fails
 * the whole call.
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

  const [files, diffText, reviews, comments, snap, linked, triage] = await Promise.all([
    soft("files", paged(ctx, `${prUrl}/files`, 10)),
    soft("diff", gh(ctx, prUrl, { accept: "application/vnd.github.diff" })),
    soft("reviews", paged(ctx, `${prUrl}/reviews`, 3)),
    soft("comments", paged(ctx, `${api}/issues/${ref.number}/comments`, 5)),
    soft("ci", runScript(ctx, "gh-pr-snapshot", { repo: ref.repo, number: ref.number, includeThreads: true })),
    soft(
      "linkedIssues",
      gh(ctx, `${GH}/graphql`, { body: { query: LINKED_ISSUES, variables: { owner, repo: name, number: ref.number } } }),
    ),
    a.triage === false
      ? Promise.resolve(null)
      : soft("triage", runScript(ctx, "pr-triage-leads", { pr: ref.number, repo: ref.repo, head: headSha })),
  ]);

  const bounded = typeof diffText === "string" ? boundDiff(diffText, a.maxDiffChars ?? 60_000) : null;
  const snapErr = snap && typeof snap === "object" && "error" in snap ? String((snap as any).error) : null;
  if (snapErr) errors.push("ci: " + snapErr.slice(0, 300));
  const ci: any = snap && !snapErr ? snap : null;

  return {
    pr: `${ref.repo}#${ref.number}`,
    url: pr.html_url,
    title: pr.title,
    author: pr.user?.login ?? null,
    state: pr.merged_at ? "merged" : pr.state,
    draft: Boolean(pr.draft),
    body: clip(pr.body, 6000),
    labels: (pr.labels ?? []).map((l: any) => l?.name),
    base: { ref: pr.base?.ref ?? null, sha: pr.base?.sha ?? null },
    head: { ref: pr.head?.ref ?? null, sha: headSha || null, repo: pr.head?.repo?.full_name ?? null },
    isFork: Boolean(pr.head?.repo && pr.base?.repo && pr.head.repo.full_name !== pr.base.repo.full_name),
    size: { additions: pr.additions, deletions: pr.deletions, changedFiles: pr.changed_files },
    files: files
      ? files.items.map((f: any) => ({
          path: f.filename,
          status: f.status,
          additions: f.additions,
          deletions: f.deletions,
          ...(f.previous_filename ? { previousPath: f.previous_filename } : {}),
        }))
      : null,
    filesComplete: files ? files.complete && files.items.length === pr.changed_files : false,
    diff: bounded?.diff ?? null,
    diffChars: typeof diffText === "string" ? diffText.length : null,
    diffTruncated: bounded?.truncated ?? null,
    ci: ci
      ? {
          ciGreen: ci.ciGreen,
          checks: ci.checks,
          checksSummary: ci.checksSummary,
          requiredChecks: ci.requiredChecks,
          requiredChecksError: ci.requiredChecksError,
          mergeable: ci.mergeable,
          mergeableState: ci.mergeableState,
          conflictCandidateFiles: ci.conflictCandidateFiles,
        }
      : null,
    reviews: reviews
      ? reviews.items
          .filter((r: any) => r?.state && r.state !== "PENDING")
          .map((r: any) => ({
            author: r.user?.login ?? null,
            state: r.state,
            commitId: r.commit_id ?? null,
            onHead: r.commit_id === headSha,
            submittedAt: r.submitted_at ?? null,
            url: r.html_url ?? null,
            body: clip(r.body, 3000),
          }))
      : null,
    latestReview: ci?.latestReview ?? null,
    // shortcut: keeps the last 30 issue comments of at most 500, upgrade to `since` paging if PRs outgrow that.
    comments: comments
      ? comments.items.slice(-30).map((c: any) => ({
          author: c.user?.login ?? null,
          createdAt: c.created_at,
          url: c.html_url,
          body: clip(c.body, 1500),
        }))
      : null,
    commentsTotal: pr.comments ?? null,
    openThreads: ci?.unresolvedThreads ?? null,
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
  };
}
