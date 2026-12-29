/**
 * What a verified provider webhook says about a PR or an issue. Pure: no network and no database.
 * Comment text is never read into an event.
 */
import { type ObjectRef, vcsObjectRef } from "../links/refs";
import { scrubSecrets } from "../utils/secret-scrubber";
import { at, webhookLinkTarget } from "./link-state";
import type { VcsProvider } from "./types";

export type ObjectVerb =
  | "opened"
  | "ready"
  | "reopened"
  | "closed"
  | "merged"
  | "commented"
  | "approved"
  | "changes-requested"
  | "checks-passed"
  | "checks-failed";

export type VcsObjectEvent = {
  object: ObjectRef;
  verb: ObjectVerb;
  actor: string | null;
  occurredAt: string;
  data: { title?: string; url?: string; sha?: string };
  dedupKey: string;
};

type Found = {
  kind: "pull" | "issue";
  verb: ObjectVerb;
  actor?: unknown;
  at?: unknown;
  title?: unknown;
  url?: unknown;
  sha?: unknown;
};

const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);

/** The provider's time, or now when the payload has none that can be read. */
export function isoTime(value: unknown): string {
  const time = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return new Date(Number.isNaN(time) ? Date.now() : time).toISOString();
}

export const checksKey = (object: ObjectRef, verb: ObjectVerb, sha: string) =>
  `${object.kind}|${object.ref}|${verb}|${sha}`;

/** For what happens once to a PR: it opens, it merges. */
export const onceKey = (object: ObjectRef, verb: ObjectVerb) =>
  `${object.kind}|${object.ref}|${verb}`;

/**
 * A PR opens and merges once. A check result counts once per commit. Any other event can happen
 * again, and a redelivery repeats the body, so its hash tells them apart.
 */
function dedupKey(object: ObjectRef, { verb, sha }: Found, bodyHash: string): string {
  if (verb === "opened" || verb === "merged") return onceKey(object, verb);
  return checksKey(object, verb, text(sha) ?? bodyHash);
}

const GITHUB_ACTIONS: Record<string, ObjectVerb> = {
  opened: "opened",
  ready_for_review: "ready",
  reopened: "reopened",
  closed: "closed",
};
const verbOf = (verbs: Record<string, ObjectVerb>, action: unknown) =>
  typeof action === "string" && Object.hasOwn(verbs, action) ? verbs[action] : undefined;

function githubEvents(eventType: string | undefined, body: unknown): Found[] {
  const actor = at(body, "sender", "login");
  const action = at(body, "action");
  const isPull = Boolean(at(body, "pull_request") ?? at(body, "issue", "pull_request"));
  const kind = isPull ? "pull" : "issue";
  const item = at(body, "pull_request") ?? at(body, "issue");
  const about = { kind, actor, title: at(item, "title") } as const;
  switch (eventType) {
    case "pull_request":
    case "issues": {
      const verb = verbOf(GITHUB_ACTIONS, action);
      if (!verb) return [];
      const merged = verb === "closed" && at(item, "merged") === true;
      const times = { opened: "created_at", closed: "closed_at" } as Record<string, string>;
      return [
        {
          ...about,
          verb: merged ? "merged" : verb,
          at: at(item, times[verb] ?? "updated_at"),
          url: at(item, "html_url"),
        },
      ];
    }
    case "issue_comment":
    case "pull_request_review_comment":
      if (action !== "created") return [];
      return [
        {
          ...about,
          verb: "commented",
          at: at(body, "comment", "created_at"),
          url: at(body, "comment", "html_url"),
        },
      ];
    case "pull_request_review": {
      if (action !== "submitted") return [];
      const review = {
        ...about,
        at: at(body, "review", "submitted_at"),
        url: at(body, "review", "html_url"),
      };
      const state = at(body, "review", "state");
      const found: Found[] = [];
      if (state === "approved") found.push({ ...review, verb: "approved" });
      if (state === "changes_requested") found.push({ ...review, verb: "changes-requested" });
      // The comments on lines come as events of their own.
      if (text(at(body, "review", "body"))) found.push({ ...review, verb: "commented" });
      return found;
    }
    default:
      return [];
  }
}

const GITLAB_ACTIONS: Record<string, ObjectVerb> = {
  open: "opened",
  reopen: "reopened",
  close: "closed",
  merge: "merged",
  // `approval` is one of several needed approvals, `approved` the last one.
  approval: "approved",
  approved: "approved",
};
const GITLAB_PIPELINE: Record<string, ObjectVerb> = {
  success: "checks-passed",
  failed: "checks-failed",
};

function gitlabEvents(body: unknown): Found[] {
  const item = at(body, "object_attributes");
  const actor = at(body, "user", "username");
  const objectKind = at(body, "object_kind");
  if (objectKind === "merge_request" || objectKind === "issue") {
    const verb = verbOf(GITLAB_ACTIONS, at(item, "action"));
    if (!verb) return [];
    const kind = objectKind === "issue" ? "issue" : "pull";
    const time = verb === "opened" ? "created_at" : "updated_at";
    return [
      {
        kind,
        verb,
        actor,
        at: at(item, time),
        title: at(item, "title"),
        url: at(item, "url"),
      },
    ];
  }
  const pull = at(body, "merge_request");
  if (objectKind === "note") {
    const parent = pull ?? at(body, "issue");
    // `action` is absent before GitLab 16. A system note repeats what another event says.
    const isNew = (at(item, "action") ?? "create") === "create" && at(item, "system") !== true;
    if (!parent || !isNew) return [];
    return [
      {
        kind: pull ? "pull" : "issue",
        verb: "commented",
        actor,
        at: at(item, "created_at"),
        title: at(parent, "title"),
        url: at(item, "url"),
      },
    ];
  }
  const verb = verbOf(GITLAB_PIPELINE, at(item, "status"));
  if (objectKind !== "pipeline" || !pull || !verb) return [];
  return [
    {
      kind: "pull",
      verb,
      at: at(item, "finished_at"),
      title: at(pull, "title"),
      url: at(pull, "url"),
      sha: at(item, "sha"),
    },
  ];
}

const BITBUCKET_EVENTS: Record<string, ObjectVerb> = {
  "pullrequest:created": "opened",
  "pullrequest:fulfilled": "merged",
  "pullrequest:rejected": "closed",
  "pullrequest:approved": "approved",
  "pullrequest:changes_request_created": "changes-requested",
  "pullrequest:comment_created": "commented",
};

function bitbucketEvents(eventType: string | undefined, body: unknown): Found[] {
  const verb = verbOf(BITBUCKET_EVENTS, eventType);
  if (!verb) return [];
  const pull = at(body, "pullrequest");
  const times: Partial<Record<ObjectVerb, unknown>> = {
    opened: at(pull, "created_on"),
    approved: at(body, "approval", "date"),
    "changes-requested": at(body, "changes_request", "date"),
    commented: at(body, "comment", "created_on"),
  };
  return [
    {
      kind: "pull",
      verb,
      actor: at(body, "actor", "nickname") ?? at(body, "actor", "display_name"),
      at: times[verb] ?? at(pull, "updated_on"),
      title: at(pull, "title"),
      url:
        (verb === "commented" ? at(body, "comment", "links", "html", "href") : undefined) ??
        at(pull, "links", "html", "href"),
    },
  ];
}

function azureDevOpsEvents(eventType: string | undefined, body: unknown): Found[] {
  const resource = at(body, "resource");
  if (eventType === "git.pullrequest.created") {
    return [
      {
        kind: "pull",
        verb: "opened",
        // `uniqueName` is the sign-in email.
        actor: at(resource, "createdBy", "displayName"),
        at: at(resource, "creationDate") ?? at(body, "createdDate"),
        title: at(resource, "title"),
        url: at(resource, "_links", "web", "href"),
      },
    ];
  }
  const comment = at(resource, "comment");
  if (eventType !== "ms.vss-code.git-pullrequest-comment-event" || !comment) return [];
  if (at(comment, "commentType") === "system" || at(comment, "isDeleted") === true) return [];
  return [
    {
      kind: "pull",
      verb: "commented",
      actor: at(comment, "author", "displayName"),
      at: at(comment, "publishedDate"),
      title: at(resource, "pullRequest", "title"),
      url: at(resource, "pullRequest", "_links", "web", "href"),
    },
  ];
}

const EVENTS: Record<VcsProvider, (eventType: string | undefined, body: unknown) => Found[]> = {
  github: githubEvents,
  gitlab: (_eventType, body) => gitlabEvents(body),
  forgejo: () => [],
  bitbucket: bitbucketEvents,
  "azure-devops": azureDevOpsEvents,
};

/** The events in one delivery: none for a push, a label, an assignment or an edit. */
export function vcsObjectEvents(
  provider: VcsProvider,
  eventType: string | undefined,
  body: unknown,
  bodyHash: string,
): VcsObjectEvent[] {
  const target = webhookLinkTarget(provider, body);
  const number = target?.number;
  if (!target || number === undefined) return [];
  return EVENTS[provider](eventType, body).map((found) => {
    const { url, ...object } = vcsObjectRef(
      { provider, repo: target.repo, kind: found.kind, number },
      text(found.url),
    );
    const title = text(found.title);
    const actor = text(found.actor);
    return {
      object,
      verb: found.verb,
      actor: actor ? scrubSecrets(actor) : null,
      occurredAt: isoTime(found.at),
      data: {
        title: title && scrubSecrets(title),
        url,
        sha: text(found.sha),
      },
      dedupKey: dedupKey(object, found, bodyHash),
    };
  });
}

/** A finished GitHub check suite: its commit, whether it failed, and the PRs at that commit. */
export type CheckSuiteResult = {
  repo: string;
  sha: string;
  failed: boolean;
  at: string;
  pulls: number[];
};

const SUITE_FAILED = new Set(["failure", "timed_out", "startup_failure"]);
const SUITE_PASSED = new Set(["success", "neutral", "skipped"]);

/** Null for a suite that has not finished, or that nobody can call green or red. */
export function checkSuiteResult(body: unknown): CheckSuiteResult | null {
  const suite = at(body, "check_suite");
  const conclusion = text(at(suite, "conclusion")) ?? "";
  const failed = SUITE_FAILED.has(conclusion);
  if (at(body, "action") !== "completed" || !(failed || SUITE_PASSED.has(conclusion))) return null;
  const repo = text(at(body, "repository", "full_name"));
  const sha = text(at(suite, "head_sha"));
  const listed = at(suite, "pull_requests");
  if (!repo || !sha || !Array.isArray(listed)) return null;
  // A PR that moved on since is still listed, with its new commit.
  const pulls = listed
    .filter((pull) => at(pull, "head", "sha") === sha)
    .map((pull) => at(pull, "number"))
    .filter((number) => typeof number === "number");
  return { repo, sha, failed, at: isoTime(at(suite, "updated_at")), pulls };
}
