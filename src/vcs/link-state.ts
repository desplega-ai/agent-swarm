/**
 * What a VCS link in the dashboard points at and its live state: a PR/MR or an
 * issue, open, draft, merged or closed, and the CI of an open PR/MR. One
 * lookup per provider, behind one cache that the provider webhooks invalidate,
 * so a session full of link chips does not spend the API rate limit.
 *
 * A provider without a token, a host the token may not go to, or a failed read
 * answers `unknown`; the chip then keeps its plain look.
 */
import { getAzureDevOpsToken, isTrustedOrgUrl } from "../azure-devops/auth";
import { BITBUCKET_API } from "../bitbucket/api";
import { getBitbucketToken } from "../bitbucket/auth";
import { getWorkerInstallationToken } from "../github/app";
import { fetchPullRequestState, githubGet } from "../github/pull-request-state";
import { getGitLabToken, getGitLabUrl } from "../gitlab/auth";
import { createIpRateLimiter } from "../http/ip-rate-limit";
import { parseAzureDevOpsRepoUrl } from "./azure-devops";
import { repoKey, type VcsLinkRef } from "./refs";
import type { VcsProvider } from "./types";

export type { VcsLinkRef } from "./refs";

export type VcsItemState = "open" | "draft" | "merged" | "closed" | "unknown";
export type VcsCiState = "pending" | "pass" | "fail" | "none" | "unknown";

export interface VcsLinkState {
  kind: "pull" | "issue" | "unknown";
  state: VcsItemState;
  /** Set for an open or draft PR/MR; `unknown` for anything else. */
  ci: VcsCiState;
  /** The item's title. Server-side only: the HTTP route does not return it. */
  title?: string;
  /** When a merged or closed item closed, ISO 8601. Server-side only. */
  closedAt?: string;
  /** When a PR/MR opened, ISO 8601. Server-side only. */
  openedAt?: string;
  /** The last commit of an open PR/MR, which `ci` is about. Server-side only. */
  headSha?: string;
}

/** The title and close time a provider returned, keeping only strings. */
function described(title: unknown, closedAt: unknown): Pick<VcsLinkState, "title" | "closedAt"> {
  return {
    ...(typeof title === "string" && title ? { title } : {}),
    ...(typeof closedAt === "string" && closedAt ? { closedAt } : {}),
  };
}

/** What only a PR/MR has, keeping only strings. */
function pullDetails(openedAt: unknown, headSha?: unknown) {
  return {
    ...(typeof openedAt === "string" && openedAt ? { openedAt } : {}),
    ...(typeof headSha === "string" && headSha ? { headSha } : {}),
  } satisfies Pick<VcsLinkState, "openedAt" | "headSha">;
}

export const UNKNOWN_LINK_STATE: VcsLinkState = {
  kind: "unknown",
  state: "unknown",
  ci: "unknown",
};

type CiVote = "pending" | "pass" | "fail" | "skip";

/** One CI answer from many checks: any failure wins, then anything still running. */
export function summarizeCi(votes: CiVote[]): VcsCiState {
  if (votes.includes("fail")) return "fail";
  if (votes.includes("pending")) return "pending";
  return votes.includes("pass") ? "pass" : "none";
}

/** A GitHub check run. */
export function githubCheckRunVote(run: { status?: string; conclusion?: string | null }): CiVote {
  if (run.status !== "completed") return "pending";
  if (run.conclusion === "success" || run.conclusion === "neutral") return "pass";
  return run.conclusion === "skipped" ? "skip" : "fail";
}

/** A GitHub commit status `state`: pending, success, failure or error. */
export function githubStatusVote(state: string): CiVote {
  if (state === "success") return "pass";
  return state === "pending" ? "pending" : "fail";
}

const GITLAB_PIPELINE: Record<string, CiVote> = {
  success: "pass",
  failed: "fail",
  canceled: "skip",
  skipped: "skip",
  manual: "skip",
};

/** A GitLab pipeline status; every status not named is still running. */
export function gitlabCiVote(status: string): CiVote {
  return GITLAB_PIPELINE[status] ?? "pending";
}

const BITBUCKET_STATUS: Record<string, CiVote> = {
  SUCCESSFUL: "pass",
  FAILED: "fail",
  STOPPED: "skip",
  INPROGRESS: "pending",
};

function pullState(merged: boolean, closed: boolean, draft: boolean): VcsItemState {
  if (merged) return "merged";
  if (closed) return "closed";
  return draft ? "draft" : "open";
}

/** GitLab MR `state` (`opened`, `closed`, `locked`, `merged`) and draft flag. */
export function gitlabMergeRequestState(state: string, draft: boolean): VcsItemState {
  return pullState(state === "merged", state === "closed", draft);
}

/** Bitbucket PR `state`: OPEN, MERGED, DECLINED, SUPERSEDED. */
export function bitbucketPullState(state: string, draft: boolean): VcsItemState {
  return pullState(state === "MERGED", state !== "OPEN" && state !== "MERGED", draft);
}

/** Azure Repos PR `status`: active, completed, abandoned. */
export function azurePullState(status: string, isDraft: boolean): VcsItemState {
  return pullState(status === "completed", status === "abandoned", isDraft);
}

const BITBUCKET_OPEN_ISSUE = new Set(["new", "open", "on hold"]);

async function getJson<T>(url: string, headers: Record<string, string>, what: string): Promise<T> {
  // No redirects: a token never follows a response to another host.
  const response = await fetch(url, {
    headers: { Accept: "application/json", ...headers },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`${what}: ${response.status}`);
  return (await response.json()) as T;
}

const isOpen = (state: VcsItemState) => state === "open" || state === "draft";

/** `owner/repo` with no `.` or `..` part, safe to splice into an API path. */
function isRepoName(repo: string): boolean {
  return /^[\w.-]+\/[\w.-]+$/.test(repo) && !repo.split("/").some((part) => /^\.+$/.test(part));
}

async function githubState(ref: VcsLinkRef): Promise<VcsLinkState | null> {
  const { repo, number } = ref;
  if (!isRepoName(repo)) return null;
  // Unauthenticated reads share 60/hour with PR event waits; chips must not spend them.
  const auth = await getWorkerInstallationToken();
  if (auth.status !== "ok" && !process.env.GITHUB_TOKEN?.trim()) return null;
  if (ref.kind !== "pull") {
    const issue = await githubGet<{
      state?: string;
      pull_request?: unknown;
      title?: string;
      closed_at?: string | null;
    }>(`/repos/${repo}/issues/${number}`, `${repo}#${number}`);
    if (!issue.pull_request) {
      return {
        kind: "issue",
        state: issue.state === "open" ? "open" : "closed",
        ci: "unknown",
        ...described(issue.title, issue.closed_at),
      };
    }
  }
  const pr = await fetchPullRequestState(repo, number);
  const state = pullState(pr.merged, pr.state === "closed", pr.draft);
  const about = { ...described(pr.title, pr.closedAt), ...pullDetails(pr.openedAt) };
  if (!isOpen(state) || !pr.headSha) return { kind: "pull", state, ci: "unknown", ...about };
  // shortcut: the first 100 check runs and statuses; a PR with more reads its first page only.
  const [runs, combined] = await Promise.all([
    githubGet<{ check_runs?: Array<{ status?: string; conclusion?: string | null }> }>(
      `/repos/${repo}/commits/${pr.headSha}/check-runs?filter=latest&per_page=100`,
      `${repo} check runs`,
    ),
    githubGet<{ statuses?: Array<{ state: string }> }>(
      `/repos/${repo}/commits/${pr.headSha}/status?per_page=100`,
      `${repo} statuses`,
    ),
  ]);
  const votes = [
    ...(runs.check_runs ?? []).map(githubCheckRunVote),
    ...(combined.statuses ?? []).map((s) => githubStatusVote(s.state)),
  ];
  return { kind: "pull", state, ci: summarizeCi(votes), ...about, headSha: pr.headSha };
}

async function gitlabState(ref: VcsLinkRef): Promise<VcsLinkState | null> {
  const token = getGitLabToken();
  const base = URL.parse(getGitLabUrl());
  const project = URL.parse(ref.repo);
  // The token goes only to the configured GitLab host.
  if (!token || !base || !project || project.host !== base.host) return null;
  const basePath = base.pathname.replace(/\/+$/, "");
  if (!project.pathname.startsWith(`${basePath}/`)) return null;
  const path = project.pathname.slice(basePath.length + 1).replace(/\/+$/, "");
  const api = `${base.origin}${basePath}/api/v4/projects/${encodeURIComponent(path)}`;
  const headers = { "PRIVATE-TOKEN": token };
  if (ref.kind === "issue") {
    const issue = await getJson<{ state?: string; title?: string; closed_at?: string | null }>(
      `${api}/issues/${ref.number}`,
      headers,
      "GitLab issue",
    );
    return {
      kind: "issue",
      state: issue.state === "opened" ? "open" : "closed",
      ci: "unknown",
      ...described(issue.title, issue.closed_at),
    };
  }
  const mr = await getJson<{
    state?: string;
    title?: string;
    merged_at?: string | null;
    closed_at?: string | null;
    draft?: boolean;
    work_in_progress?: boolean;
    created_at?: string;
    sha?: string;
    head_pipeline?: { status?: string } | null;
  }>(`${api}/merge_requests/${ref.number}`, headers, "GitLab MR");
  const state = gitlabMergeRequestState(mr.state ?? "", !!(mr.draft ?? mr.work_in_progress));
  const pipeline = mr.head_pipeline?.status;
  const ci = !isOpen(state) ? "unknown" : pipeline ? summarizeCi([gitlabCiVote(pipeline)]) : "none";
  return {
    kind: "pull",
    state,
    ci,
    ...described(mr.title, mr.merged_at ?? mr.closed_at),
    ...pullDetails(mr.created_at, isOpen(state) ? mr.sha : undefined),
  };
}

async function bitbucketState(ref: VcsLinkRef): Promise<VcsLinkState | null> {
  const token = getBitbucketToken();
  if (!token || !isRepoName(ref.repo)) return null;
  const api = `${BITBUCKET_API}/repositories/${ref.repo}`;
  const headers = { Authorization: `Bearer ${token}` };
  if (ref.kind === "issue") {
    const issue = await getJson<{ state?: string; title?: string; updated_on?: string }>(
      `${api}/issues/${ref.number}`,
      headers,
      "Bitbucket issue",
    );
    const open = BITBUCKET_OPEN_ISSUE.has(issue.state ?? "");
    // shortcut: Bitbucket has no close time; the last update stands in for it.
    const about = described(issue.title, open ? undefined : issue.updated_on);
    return { kind: "issue", state: open ? "open" : "closed", ci: "unknown", ...about };
  }
  const pr = await getJson<{
    state?: string;
    draft?: boolean;
    title?: string;
    created_on?: string;
    updated_on?: string;
    source?: { commit?: { hash?: string } | null };
  }>(`${api}/pullrequests/${ref.number}`, headers, "Bitbucket PR");
  const state = bitbucketPullState(pr.state ?? "", pr.draft === true);
  const about = {
    ...described(pr.title, isOpen(state) ? undefined : pr.updated_on),
    ...pullDetails(pr.created_on, isOpen(state) ? pr.source?.commit?.hash : undefined),
  };
  if (!isOpen(state)) return { kind: "pull", state, ci: "unknown", ...about };
  const statuses = await getJson<{ values?: Array<{ state?: string }> }>(
    `${api}/pullrequests/${ref.number}/statuses?pagelen=100`,
    headers,
    "Bitbucket PR statuses",
  );
  const votes = (statuses.values ?? []).map((s) => BITBUCKET_STATUS[s.state ?? ""] ?? "pending");
  return { kind: "pull", state, ci: summarizeCi(votes), ...about };
}

async function azureState(ref: VcsLinkRef): Promise<VcsLinkState | null> {
  const token = getAzureDevOpsToken();
  const repo = parseAzureDevOpsRepoUrl(ref.repo);
  // Azure Boards work items do not live under a repo URL, so only PRs resolve.
  if (!token || !repo || ref.kind !== "pull" || !isTrustedOrgUrl(repo.orgUrl)) return null;
  const pr = await getJson<{
    status?: string;
    isDraft?: boolean;
    title?: string;
    creationDate?: string;
    closedDate?: string;
  }>(
    `${repo.orgUrl}/${encodeURIComponent(repo.project)}/_apis/git/repositories/` +
      `${encodeURIComponent(repo.repository)}/pullrequests/${ref.number}?api-version=7.1`,
    { Authorization: `Basic ${Buffer.from(`:${token}`).toString("base64")}` },
    "Azure DevOps PR",
  );
  // shortcut: Azure CI lives in branch policy evaluations, not read here; CI stays unknown until a user asks for it.
  return {
    kind: "pull",
    state: azurePullState(pr.status ?? "", pr.isDraft === true),
    ci: "unknown",
    ...described(pr.title, pr.closedDate),
    ...pullDetails(pr.creationDate),
  };
}

const LOOKUPS: Record<VcsProvider, (ref: VcsLinkRef) => Promise<VcsLinkState | null>> = {
  github: githubState,
  gitlab: gitlabState,
  forgejo: async () => null,
  bitbucket: bitbucketState,
  "azure-devops": azureState,
};

/** Read one ref from its provider: null when the provider has no token or support for it. */
export async function lookupVcsLinkState(ref: VcsLinkRef): Promise<VcsLinkState | null> {
  return LOOKUPS[ref.provider](ref);
}

const MINUTE = 60_000;
// Webhooks invalidate; the TTL bounds staleness when a webhook is not set up.
function ttlOf(value: VcsLinkState): number {
  if (value.state === "unknown") return 2 * MINUTE;
  if (!isOpen(value.state)) return 60 * MINUTE;
  return value.ci === "pending" ? MINUTE : 5 * MINUTE;
}

// shortcut: a per-process Map, not shared across API replicas; move to KV if chips get hot.
const MAX_ENTRIES = 2000;
const cache = new Map<string, { at: number; ttl: number; value: VcsLinkState }>();
const inFlight = new Map<string, Promise<VcsLinkState>>();

export function clearVcsLinkStateCache(): void {
  cache.clear();
  inFlight.clear();
  lookupBudget.reset();
}

/**
 * Provider lookups running at once, across all requests. A GitHub lookup makes
 * up to 4 reads on the swarm installation token, which PR waits and merges
 * share; 100 uncached refs at once would pass GitHub's concurrent-request limit.
 */
export const MAX_LOOKUPS_IN_FLIGHT = 6;
let lookupsRunning = 0;
const lookupQueue: Array<() => void> = [];

async function withLookupSlot<T>(run: () => Promise<T>): Promise<T> {
  if (lookupsRunning < MAX_LOOKUPS_IN_FLIGHT) lookupsRunning++;
  else await new Promise<void>((resolve) => lookupQueue.push(resolve));
  try {
    return await run();
  } finally {
    // Hand the slot straight to the next waiter, so the count never dips and refills.
    const next = lookupQueue.shift();
    if (next) next();
    else lookupsRunning--;
  }
}

const cacheKey = (ref: VcsLinkRef) =>
  `${repoKey(ref.provider, ref.repo)}|${ref.number}|${ref.kind}`;

function freshHit(key: string) {
  const hit = cache.get(key);
  return hit && Date.now() - hit.at < hit.ttl ? hit : undefined;
}

/**
 * Provider lookups each caller may start: cache hits and joins on a running
 * lookup are free, so only refs no one asked for lately spend it. With up to
 * 3 GitHub reads per lookup, one caller spends at most ~2,400 of the
 * installation's 5,000 reads an hour.
 */
const lookupBudget = createIpRateLimiter({ capacity: 200, refillPerMs: 200 / (15 * MINUTE) });
/** Lookups waiting for a slot, across all callers, before new ones are refused. */
export const MAX_QUEUED_LOOKUPS = 300;

/** Whether `caller` may start the lookups `refs` need now. Spends the caller's budget when it may. */
export function admitVcsLinkLookups(caller: string, refs: VcsLinkRef[]): boolean {
  const misses = new Set(refs.map(cacheKey).filter((key) => !freshHit(key) && !inFlight.has(key)))
    .size;
  if (misses === 0) return true;
  if (lookupQueue.length + misses > MAX_QUEUED_LOOKUPS) return false;
  return lookupBudget.take(caller, Date.now(), misses);
}

async function cachedState(
  ref: VcsLinkRef,
  lookup: typeof lookupVcsLinkState,
): Promise<VcsLinkState> {
  const key = cacheKey(ref);
  const hit = freshHit(key);
  if (hit) return hit.value;
  const running = inFlight.get(key);
  if (running) return running;
  const promise = withLookupSlot(() => lookup(ref))
    .then((value) => value ?? UNKNOWN_LINK_STATE)
    .catch(() => UNKNOWN_LINK_STATE)
    .then((value) => {
      if (inFlight.get(key) === promise) {
        cache.delete(key);
        if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value as string);
        cache.set(key, { at: Date.now(), ttl: ttlOf(value), value });
        inFlight.delete(key);
      }
      return value;
    });
  inFlight.set(key, promise);
  return promise;
}

/** The state of each ref, in order, from the cache or the provider. Never throws. */
export function getVcsLinkStates(
  refs: VcsLinkRef[],
  lookup: typeof lookupVcsLinkState = lookupVcsLinkState,
): Promise<VcsLinkState[]> {
  return Promise.all(refs.map((ref) => cachedState(ref, lookup)));
}

/** Drop the cached state of one PR/issue number, or of the whole repo when `number` is unknown. */
export function invalidateVcsLinkState(provider: VcsProvider, repo: string, number?: number): void {
  const prefix = `${repoKey(provider, repo)}|${number === undefined ? "" : `${number}|`}`;
  for (const key of [...cache.keys(), ...inFlight.keys()]) {
    if (!key.startsWith(prefix)) continue;
    cache.delete(key);
    inFlight.delete(key);
  }
}

/** The value at `path` inside a parsed JSON payload. */
export function at(value: unknown, ...path: string[]): unknown {
  return path.reduce<unknown>(
    (node, key) =>
      node && typeof node === "object" ? (node as Record<string, unknown>)[key] : undefined,
    value,
  );
}

function num(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

/** The repo and number a verified webhook payload is about, or null when it names no repo. */
export function webhookLinkTarget(
  provider: VcsProvider,
  body: unknown,
): { repo: string; number?: number } | null {
  let repo: unknown;
  let number: number | undefined;
  switch (provider) {
    case "github":
      repo = at(body, "repository", "full_name");
      number = num(at(body, "pull_request", "number")) ?? num(at(body, "issue", "number"));
      break;
    case "gitlab": {
      repo = at(body, "project", "web_url");
      const kind = at(body, "object_kind");
      number =
        kind === "merge_request" || kind === "issue"
          ? num(at(body, "object_attributes", "iid"))
          : (num(at(body, "merge_request", "iid")) ?? num(at(body, "issue", "iid")));
      break;
    }
    case "azure-devops":
      repo =
        at(body, "resource", "repository", "remoteUrl") ??
        at(body, "resource", "pullRequest", "repository", "remoteUrl");
      number =
        num(at(body, "resource", "pullRequestId")) ??
        num(at(body, "resource", "pullRequest", "pullRequestId"));
      break;
    case "bitbucket":
      repo = at(body, "repository", "full_name");
      number = num(at(body, "pullrequest", "id")) ?? num(at(body, "issue", "id"));
      break;
  }
  return typeof repo === "string" && repo ? { repo, number } : null;
}

/** Called by each provider's webhook route after it verified and parsed a delivery. */
export function invalidateVcsLinkStateFromWebhook(provider: VcsProvider, body: unknown): void {
  const target = webhookLinkTarget(provider, body);
  if (target) invalidateVcsLinkState(provider, target.repo, target.number);
}
