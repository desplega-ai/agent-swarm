import { editDbFixture, loadDbFixture, sql } from "../db";
import { asRecord, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { createAssignedTask, registerWorker } from "./core-helpers";
import { hmacSignature } from "./platform-helpers";
import { startStub } from "./script-helpers";

type EventRow = {
  verb: string;
  actor: string | null;
  occurredAt: string;
  data: string;
};

const SECRET = "object-events-secret";
const BASIC = `Basic ${Buffer.from(`hook:${SECRET}`).toString("base64")}`;
const DAY_MS = 24 * 60 * 60_000;
const at = (minute: number) => `2026-12-20T10:${String(minute).padStart(2, "0")}:00Z`;

/** The CI of every PR in the stand-in for GitHub, and how long an answer takes. */
function startGitHub() {
  const state = { reads: 0, pending: true, delayMs: 0 };
  const stub = startStub(async (request) => {
    state.reads += 1;
    if (state.delayMs) await Bun.sleep(state.delayMs);
    const path = new URL(request.url).pathname;
    if (path.endsWith("/check-runs")) {
      const done = { status: "completed", conclusion: "success" };
      return Response.json({ check_runs: [done, state.pending ? { status: "queued" } : done] });
    }
    if (path.endsWith("/status")) return Response.json({ statuses: [] });
    return Response.json({ state: "open", title: "Fix the export", head: { sha: "sha-1" } });
  });
  return { ...stub, state };
}

/**
 * `object_events` keeps what happens to PRs and issues, from verified provider webhooks. Nothing
 * reads the table over HTTP yet.
 */
export const objectEventsVcs: Scenario = {
  name: "object-events-vcs",
  order: 702,
  async run(shared) {
    const github = startGitHub();
    const { fixture } = editDbFixture(
      await loadDbFixture("base-db"),
      "object-events",
      (db) => {
        const old = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString();
        for (const [id, days] of [
          ["linked", 8],
          ["unlinked", 8],
          ["fresh", 6],
        ] as const) {
          db.run(
            `INSERT INTO object_events (id, kind, ref, verb, occurredAt, source, dedupKey, createdAt)
             VALUES (?, 'pull-request', ?, 'opened', ?, 'webhook', ?, ?)`,
            [id, `github|acme/old#${id}`, old(days), id, old(days)],
          );
        }
        db.run(
          `INSERT INTO links (id, fromKind, fromRef, relation, toKind, toRef, writer, createdAt)
           VALUES ('l', 'task', 't', 'works-on', 'pull-request', 'github|acme/old#linked', 'rule:task-vcs', ?)`,
          [old(8)],
        );
      },
      { migrate: true },
    );
    const sut = await shared.startFixtureSut(fixture, {
      GITHUB_DISABLE: "false",
      GITHUB_WEBHOOK_SECRET: SECRET,
      GITHUB_TOKEN: "stand-in",
      GITHUB_API_URL: github.origin,
      GITLAB_WEBHOOK_SECRET: SECRET,
      BITBUCKET_WEBHOOK_SECRET: SECRET,
      AZURE_DEVOPS_WEBHOOK_SECRET: SECRET,
    });
    const { db } = sut;
    const ctx: ScenarioContext = { ...shared, ...sut };
    const eventsOf = (kind: string, ref: string) =>
      db.query<EventRow>(
        sql`SELECT verb, actor, "occurredAt", data FROM object_events WHERE kind = ${kind} AND ref = ${ref} ORDER BY "occurredAt", verb`,
      );
    const verbs = (kind: string, ref: string) =>
      eventsOf(kind, ref)
        .map((row) => row.verb)
        .join();
    const send = async (path: string, headers: Record<string, string>, body: object) => {
      const response = await ctx.api("POST", path, {
        apiKey: null,
        headers,
        rawBody: JSON.stringify(body),
      });
      expectStatus(response, [200], `delivery to ${path}`);
      return asRecord(response.json);
    };
    try {
      // ── The cleanup at boot needs no retention key and spares what a link names. ──
      const old = () =>
        db
          .query<{ id: string }>(sql`SELECT id FROM object_events ORDER BY id`)
          .map((row) => row.id)
          .join();
      await pollUntil(() => old() === "fresh,linked", 15_000);
      expect(old() === "fresh,linked", `events after the cleanup: ${old()}`);

      // ── GitHub ──
      const repo = `Acme/events-${ctx.nonce}`;
      const ref = (n: number) => `github|${repo.toLowerCase()}#${n}`;
      const web = `https://github.com/${repo}`;
      const gh = (event: string, body: object) => {
        const full = { repository: { full_name: repo }, sender: { login: "octocat" }, ...body };
        return send(
          "/api/github/webhook",
          {
            "X-GitHub-Event": event,
            "X-Hub-Signature-256": hmacSignature(SECRET, JSON.stringify(full)),
          },
          full,
        );
      };
      const token = `ghp_${"a1B2".repeat(9)}`;
      const pull = (n: number, over: object = {}) => ({
        number: n,
        title: `Fix the export ${token}`,
        body: "",
        html_url: `${web}/pull/${n}`,
        user: { login: "octocat" },
        head: { ref: "fix", sha: "sha-1" },
        base: { ref: "main" },
        created_at: at(1),
        updated_at: at(2),
        ...over,
      });
      await gh("pull_request", { action: "opened", pull_request: pull(1) });
      await gh("pull_request", { action: "labeled", pull_request: pull(1) });
      await gh("pull_request", { action: "ready_for_review", pull_request: pull(1) });
      const issue = {
        number: 1,
        title: "Fix the export",
        body: "",
        html_url: `${web}/pull/1`,
        user: { login: "octocat" },
      };
      const comment = (id: number, minute: number) => ({
        action: "created",
        issue: { ...issue, pull_request: { url: `${web}/pull/1` } },
        comment: {
          id,
          body: "private words",
          html_url: `${web}/pull/1#issuecomment-${id}`,
          user: { login: "octocat" },
          created_at: at(minute),
        },
      });
      for (const delivery of [comment(1, 3), comment(1, 3), comment(2, 4)]) {
        await gh("issue_comment", delivery);
      }
      await gh("pull_request_review", {
        action: "submitted",
        pull_request: pull(1),
        review: {
          id: 5,
          state: "approved",
          body: "private words",
          html_url: `${web}/pull/1#pullrequestreview-5`,
          user: { login: "octocat" },
          submitted_at: at(5),
        },
      });
      const story = "opened,ready,commented,commented,approved,commented";
      expect(
        verbs("pull-request", ref(1)) === story,
        `PR events: ${verbs("pull-request", ref(1))}`,
      );
      // An issue and a PR share GitHub's numbers, but this comment was on the PR.
      expect(verbs("issue", ref(1)) === "", "a comment on a PR is stored for an issue");
      const [opened, , commented] = eventsOf("pull-request", ref(1));
      const title = String(asRecord(JSON.parse(opened!.data)).title);
      expect(
        opened!.actor === "octocat" &&
          new Date(opened!.occurredAt).getTime() === Date.parse(at(1)) &&
          title.startsWith("Fix the export") &&
          !title.includes(token),
        `the opened event: ${JSON.stringify(opened)}`,
      );
      expect(
        asRecord(JSON.parse(commented!.data)).url === `${web}/pull/1#issuecomment-1`,
        `the comment's address: ${commented!.data}`,
      );
      expect(
        !eventsOf("pull-request", ref(1)).some((row) => row.data.includes("private words")),
        "the text of a comment is stored",
      );
      await gh("issues", {
        action: "opened",
        issue: { ...issue, number: 9, html_url: `${web}/issues/9`, created_at: at(1) },
      });
      expect(verbs("issue", ref(9)) === "opened", "the issue's event");

      // ── Checks: only of linked PRs, green only when the whole CI is green. ──
      const suite = (n: number, conclusion: string, over: object = {}) =>
        gh("check_suite", {
          action: "completed",
          check_suite: {
            id: 1,
            status: "completed",
            conclusion,
            head_sha: "sha-1",
            head_branch: "fix",
            updated_at: at(6),
            pull_requests: [{ number: n, head: { sha: "sha-1" }, ...over }],
          },
        });
      const worker = await registerWorker(ctx, "object-events");
      const taskId = await createAssignedTask(ctx, worker, "object events");
      const link = async (vcs: Record<string, unknown>) =>
        expectStatus(
          await ctx.api("PATCH", `/api/tasks/${taskId}/vcs`, { body: vcs }),
          [200],
          "link the PR",
        );
      await link({
        vcsProvider: "github",
        vcsRepo: repo,
        vcsNumber: 1,
        vcsUrl: `${web}/pull/1`,
      });
      expect(verbs("pull-request", ref(1)) === story, "the events from before the link are kept");
      const readsBefore = github.state.reads;
      await suite(2, "failure");
      await suite(2, "success");
      await suite(1, "failure", { head: { sha: "sha-2" } });
      await suite(1, "cancelled");
      await suite(1, "failure");
      const has = (verb: string) =>
        pollUntil(() => verbs("pull-request", ref(1)).includes(verb), 10_000);
      expect(await has("checks-failed"), "no checks-failed for a red suite");
      expect(
        verbs("pull-request", ref(2)) === "" && github.state.reads === readsBefore,
        "an unlinked PR left a row or a read of GitHub",
      );
      // One suite is green and another check still runs.
      await suite(1, "success");
      expect(
        await pollUntil(() => github.state.reads >= readsBefore + 3, 10_000),
        "the CI of the PR was not read",
      );
      expect(!verbs("pull-request", ref(1)).includes("checks-passed"), "green before the end");
      github.state.pending = false;
      github.state.delayMs = 1_500;
      const started = performance.now();
      await suite(1, "success");
      const answered = performance.now() - started;
      expect(answered < 1_000, `the webhook waited for GitHub: ${Math.round(answered)} ms`);
      expect(await has("checks-passed"), "no checks-passed when all checks are green");
      const reads = github.state.reads;
      await suite(1, "success");
      await suite(1, "failure");
      await gh("pull_request", {
        action: "closed",
        pull_request: pull(1, { merged: true, state: "closed", closed_at: at(9) }),
      });
      const full = `${story},checks-failed,checks-passed,merged`;
      expect(
        verbs("pull-request", ref(1)) === full && github.state.reads === reads,
        `one row per result and commit: ${verbs("pull-request", ref(1))}`,
      );

      // ── GitLab: an issue and an MR with one number stay apart. ──
      const project = {
        id: 1,
        name: "app",
        path_with_namespace: `acme/${ctx.nonce}`,
        web_url: `https://gitlab.com/acme/${ctx.nonce}`,
        default_branch: "main",
      };
      const gitlabRef = `gitlab|https://gitlab.com/acme/${ctx.nonce}`.toLowerCase();
      const user = { id: 1, name: "Robin", username: "robin", avatar_url: "" };
      const gl = (kind: string, item: object, over: object = {}) =>
        send(
          "/api/gitlab/webhook",
          { "X-Gitlab-Token": SECRET },
          { object_kind: kind, event_type: kind, user, project, object_attributes: item, ...over },
        );
      const mr = {
        id: 1,
        iid: 7,
        title: "MR",
        description: "",
        state: "opened",
        source_branch: "fix",
        target_branch: "main",
        url: `${project.web_url}/-/merge_requests/7`,
        last_commit: null,
        author_id: 1,
        created_at: "2026-12-20 10:01:00 UTC",
        updated_at: "2026-12-20 10:02:00 UTC",
      };
      await gl("issue", {
        ...mr,
        action: "open",
        url: `${project.web_url}/-/issues/7`,
      });
      await gl("merge_request", { ...mr, action: "open" });
      await gl("merge_request", { ...mr, action: "update" });
      await gl("merge_request", { ...mr, action: "approved" });
      const pipeline = {
        id: 1,
        ref: "fix",
        sha: "sha-1",
        status: "success",
        source: "push",
        detailed_status: "passed",
        finished_at: "2026-12-20 10:03:00 UTC",
      };
      await gl("pipeline", pipeline, { merge_request: mr });
      expect(
        verbs("pull-request", `${gitlabRef}#7`) === "opened,approved" &&
          verbs("issue", `${gitlabRef}#7`) === "opened",
        `GitLab events: ${verbs("pull-request", `${gitlabRef}#7`)}`,
      );
      const [glOpened] = eventsOf("pull-request", `${gitlabRef}#7`);
      expect(
        new Date(glOpened!.occurredAt).getTime() === Date.parse(at(1)),
        `GitLab's time: ${glOpened!.occurredAt}`,
      );
      await link({
        vcsProvider: "gitlab",
        vcsRepo: project.path_with_namespace,
        vcsNumber: 7,
        vcsUrl: mr.url,
      });
      await gl("pipeline", pipeline, { merge_request: mr });
      expect(
        verbs("pull-request", `${gitlabRef}#7`) === "opened,approved,checks-passed",
        "the pipeline of a linked MR",
      );

      // ── Bitbucket and Azure DevOps ──
      const bitbucketBody = {
        actor: { nickname: "robin", account_id: "1" },
        repository: { uuid: "{r}", full_name: `acme/${ctx.nonce}` },
        pullrequest: {
          id: 3,
          title: "PR",
          state: "MERGED",
          created_on: at(1),
          updated_on: at(4),
          links: { html: { href: `https://bitbucket.org/acme/${ctx.nonce}/pull-requests/3` } },
        },
      };
      for (const event of ["created", "approved", "fulfilled", "updated"]) {
        await send(
          "/api/bitbucket/webhook",
          {
            "X-Event-Key": `pullrequest:${event}`,
            "X-Request-UUID": crypto.randomUUID(),
            "X-Hub-Signature": hmacSignature(SECRET, JSON.stringify(bitbucketBody)),
          },
          bitbucketBody,
        );
      }
      const bitbucketVerbs = verbs("pull-request", `bitbucket|acme/${ctx.nonce}#3`.toLowerCase());
      expect(bitbucketVerbs === "opened,approved,merged", `Bitbucket events: ${bitbucketVerbs}`);
      const person = { id: "p", displayName: "Robin", uniqueName: "robin@example.test" };
      const azurePull = {
        repository: {
          id: "r",
          name: "app",
          url: "",
          project: { id: "p", name: "shop" },
          remoteUrl: `https://acme@dev.azure.com/acme/shop/_git/${ctx.nonce}`,
        },
        pullRequestId: 4,
        status: "active",
        createdBy: person,
        title: "PR",
        sourceRefName: "refs/heads/fix",
        targetRefName: "refs/heads/main",
        url: "",
        creationDate: at(1),
      };
      const azure = (eventType: string, resource: object) =>
        send(
          "/api/azure-devops/webhook",
          { Authorization: BASIC },
          { id: "1", eventType, publisherId: "tfs", resource },
        );
      await azure("git.pullrequest.created", azurePull);
      await azure("ms.vss-code.git-pullrequest-comment-event", {
        pullRequest: azurePull,
        comment: {
          id: 1,
          parentCommentId: 0,
          author: person,
          content: "private words",
          publishedDate: at(2),
          commentType: "text",
        },
      });
      const azureEvents = eventsOf(
        "pull-request",
        `azure-devops|https://dev.azure.com/acme/shop/_git/${ctx.nonce}#4`.toLowerCase(),
      );
      expect(
        azureEvents.map((row) => `${row.verb} ${row.actor}`).join() ===
          "opened Robin,commented Robin",
        `Azure DevOps events: ${JSON.stringify(azureEvents)}`,
      );
    } finally {
      await sut.stop();
      github.stop();
    }
  },
};
