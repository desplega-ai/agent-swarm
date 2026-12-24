import { editDbFixture, loadDbFixture, sql } from "../db";
import { asRecord, expect, expectStatus, pollUntil } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import { createAssignedTask, registerWorker } from "./core-helpers";
import { hmacSignature } from "./platform-helpers";
import { startStub } from "./script-helpers";

type EventRow = { verb: string; source: string; occurredAt: string; data: string };
type Pull = { sha: string; checks: string | null; mergedAt?: string; closedAt?: string };

const SECRET = "poll-secret";
/** About one second: the setting itself takes whole minutes. */
const FAST = "0.02";
const OPENED = "2026-12-01T09:00:00Z";

/** GitHub and GitLab in one: the state of each PR by `<repo>#<number>`, and what was asked. */
function startProvider() {
  const pulls = new Map<string, Pull>();
  const reads: string[] = [];
  const stub = startStub((request) => {
    const path = decodeURIComponent(new URL(request.url).pathname);
    const mr = /\/projects\/(.+)\/merge_requests\/(\d+)$/.exec(path);
    const pr = /^\/repos\/(.+)\/pulls\/(\d+)$/.exec(path);
    const named = mr ?? pr;
    if (named) {
      const key = `${named[1]}#${named[2]}`;
      reads.push(key);
      const pull = pulls.get(key);
      if (!pull) return new Response("not found", { status: 404 });
      const common = { title: `PR ${key}`, created_at: OPENED };
      if (mr) {
        const head_pipeline = { status: "failed" };
        return Response.json({ ...common, state: "opened", sha: pull.sha, head_pipeline });
      }
      return Response.json({
        ...common,
        state: pull.mergedAt || pull.closedAt ? "closed" : "open",
        merged: Boolean(pull.mergedAt),
        merged_at: pull.mergedAt ?? null,
        closed_at: pull.closedAt ?? pull.mergedAt ?? null,
        head: { sha: pull.sha },
      });
    }
    const sha = /\/commits\/([^/]+)\/check-runs$/.exec(path)?.[1];
    if (sha) {
      const checks = [...pulls.values()].find((pull) => pull.sha === sha)?.checks;
      const run = checks ? { status: "completed", conclusion: checks } : { status: "queued" };
      return Response.json({ check_runs: [run] });
    }
    return Response.json({ statuses: [] });
  });
  return { ...stub, pulls, reads };
}

/**
 * A swarm that no webhook reaches still learns what happens to the PRs of its tasks: it reads
 * them from the provider every VCS_LINK_POLL_MINUTES.
 */
export const objectEventsPoll: Scenario = {
  name: "object-events-poll",
  order: 703,
  async run(shared) {
    const provider = startProvider();
    const env = {
      GITHUB_TOKEN: "stand-in",
      GITHUB_API_URL: provider.origin,
      VCS_LINK_POLL_MINUTES: FAST,
    };
    const main = await shared.startFixtureSut("base-db", {
      ...env,
      GITHUB_DISABLE: "false",
      GITHUB_WEBHOOK_SECRET: SECRET,
      GITLAB_URL: provider.origin,
      GITLAB_TOKEN: "stand-in",
      GITLAB_WEBHOOK_SECRET: SECRET,
    });
    const ctx: ScenarioContext = { ...shared, ...main };
    const eventsOf = (ref: string) =>
      main.db.query<EventRow>(
        sql`SELECT verb, source, "occurredAt", data FROM object_events WHERE kind = 'pull-request' AND ref = ${ref} ORDER BY "createdAt", verb DESC`,
      );
    const verbs = (ref: string) =>
      eventsOf(ref)
        .map((row) => row.verb)
        .sort()
        .join();
    const settles = async (ref: string, expected: string) => {
      await pollUntil(() => verbs(ref) === expected, 15_000);
      expect(verbs(ref) === expected, `events of ${ref}: ${verbs(ref)}, expected ${expected}`);
    };
    const readsOf = (key: string) => provider.reads.filter((read) => read === key).length;
    /** Waits until two more runs read `key`, so whatever else they would read was read too. */
    const twoMoreRuns = async (key: string) => {
      const before = readsOf(key);
      expect(await pollUntil(() => readsOf(key) >= before + 2, 15_000), `no more reads of ${key}`);
    };
    try {
      const worker = await registerWorker(ctx, "object-events-poll");
      const taskId = await createAssignedTask(ctx, worker, "poll");
      const link = async (repo: string, number: number, provide: "github" | "gitlab" = "github") =>
        expectStatus(
          await ctx.api("PATCH", `/api/tasks/${taskId}/vcs`, {
            body: {
              vcsProvider: provide,
              vcsRepo: repo,
              vcsNumber: number,
              vcsUrl:
                provide === "github"
                  ? `https://github.com/${repo}/pull/${number}`
                  : `${provider.origin}/${repo}/-/merge_requests/${number}`,
            },
          }),
          [200],
          `link ${repo}#${number}`,
        );

      // ── Open, green, a new commit, merged ──
      provider.pulls.set("acme/app#1", { sha: "a1", checks: "success" });
      provider.pulls.set("acme/app#2", { sha: "b1", checks: null });
      provider.pulls.set("acme/app#3", { sha: "c1", checks: "success" });
      provider.pulls.set("group/app#7", { sha: "d1", checks: null });
      await link("acme/app", 1);
      await link("acme/app", 2);
      await link("group/app", 7, "gitlab");
      // Only named in a text: not a PR that the swarm works on.
      await createAssignedTask(ctx, worker, "See https://github.com/acme/app/pull/3");
      const one = "github|acme/app#1";
      await settles(one, "checks-passed,opened");
      await settles("github|acme/app#2", "opened");
      await settles(`gitlab|${provider.origin}/group/app#7`, "checks-failed,opened");
      const opened = eventsOf(one).find((row) => row.verb === "opened");
      expect(
        opened?.source === "poll" &&
          new Date(opened.occurredAt).getTime() === Date.parse(OPENED) &&
          asRecord(JSON.parse(opened.data)).title === "PR acme/app#1" &&
          asRecord(JSON.parse(opened.data)).url === "https://github.com/acme/app/pull/1",
        `the opened event: ${JSON.stringify(opened)}`,
      );
      provider.pulls.set("acme/app#1", { sha: "a2", checks: "success" });
      await settles(one, "checks-passed,checks-passed,opened");
      const mergedAt = "2026-12-02T09:00:00Z";
      provider.pulls.set("acme/app#1", { sha: "a2", checks: "success", mergedAt });
      await settles(one, "checks-passed,checks-passed,merged,opened");
      const merged = eventsOf(one).find((row) => row.verb === "merged");
      expect(
        new Date(merged!.occurredAt).getTime() === Date.parse(mergedAt),
        `the time of the merge: ${merged!.occurredAt}`,
      );
      const readsAtMerge = readsOf("acme/app#1");
      await twoMoreRuns("acme/app#2");
      expect(readsOf("acme/app#1") === readsAtMerge, "a merged PR is still read");
      expect(readsOf("acme/app#3") === 0, "a PR that a text only names was read");

      // ── A PR that a task token names is not read: that token may not spend the swarm's. ──
      for (const n of [9, 10])
        provider.pulls.set(`acme/secret#${n}`, { sha: `g${n}`, checks: "success" });
      const tokenTask = await createAssignedTask(ctx, worker, "poll by token");
      const minted = await ctx.api("POST", "/api/sessions/tokens", {
        body: { agentId: worker, taskId: tokenTask, ttlMs: 600_000 },
      });
      expectStatus(minted, [200, 201], "mint a task token");
      const token = String(asRecord(minted.json).plaintext);
      const secretPull = (n: number) => ({
        vcsProvider: "github",
        vcsRepo: "acme/secret",
        vcsNumber: n,
        vcsUrl: `https://github.com/acme/secret/pull/${n}`,
      });
      expectStatus(
        await ctx.api("PATCH", `/api/tasks/${tokenTask}/vcs`, {
          apiKey: token,
          body: secretPull(9),
        }),
        [200],
        "a task token names a PR",
      );
      // The child gets the PR of its parent, also when a trusted caller creates it.
      await createAssignedTask(ctx, worker, "child", { parentTaskId: tokenTask });
      // A script that the token starts has a credential of its own.
      const viaScript = await ctx.api("POST", "/api/scripts/run", {
        apiKey: token,
        body: {
          args: { taskId: tokenTask, body: secretPull(10) },
          source: `export default async function ({ taskId, body }: any, ctx: any) {
            const { value } = ctx.stdlib.Redacted;
            const response = await fetch(value(ctx.swarm.config.mcpBaseUrl) + "/api/tasks/" + taskId + "/vcs", {
              method: "PATCH",
              headers: { "Content-Type": "application/json", Authorization: "Bearer " + value(ctx.swarm.config.apiKey) },
              body: JSON.stringify(body),
            });
            return response.status;
          }`,
        },
      });
      expectStatus(viaScript, [200], "the token runs a script");
      expect(viaScript.text.includes("200"), `the script named a PR: ${viaScript.text}`);
      const writers = (n: number) =>
        main.db
          .query<{ writer: string }>(
            sql`SELECT writer FROM links WHERE "toRef" = ${`github|acme/secret#${n}`} AND relation = 'works-on'`,
          )
          .map((row) => row.writer)
          .join();
      const untrusted = "rule:task-vcs:untrusted";
      expect(
        writers(9) === `${untrusted},${untrusted}` && writers(10) === untrusted,
        `links of the PRs: ${writers(9)} and ${writers(10)}`,
      );
      await twoMoreRuns("acme/app#2");
      expect(
        readsOf("acme/secret#9") + readsOf("acme/secret#10") === 0,
        "the poll read a PR that a task token named",
      );
      // A person or a worker that names the same PR makes it one of the swarm's.
      await link("acme/secret", 9);
      await settles("github|acme/secret#9", "checks-passed,opened");

      // ── A webhook that comes later adds no second row for the same fact. ──
      const send = async (event: string, body: object) =>
        expectStatus(
          await ctx.api("POST", "/api/github/webhook", {
            apiKey: null,
            rawBody: JSON.stringify(body),
            headers: {
              "X-GitHub-Event": event,
              "X-Hub-Signature-256": hmacSignature(SECRET, JSON.stringify(body)),
            },
          }),
          [200],
          `a ${event} webhook`,
        );
      await send("pull_request", {
        action: "closed",
        repository: { full_name: "acme/app" },
        sender: { login: "octocat" },
        pull_request: {
          number: 1,
          title: "PR",
          body: "",
          html_url: "https://github.com/acme/app/pull/1",
          user: { login: "octocat" },
          head: { ref: "fix", sha: "a2" },
          base: { ref: "main" },
          merged: true,
          state: "closed",
          closed_at: mergedAt,
        },
      });
      expect(
        verbs(one) === "checks-passed,checks-passed,merged,opened",
        `a webhook after the poll: ${verbs(one)}`,
      );

      // ── A repo whose webhooks send check results: only PRs from before them are read. ──
      provider.pulls.set("acme/hooked#5", { sha: "e1", checks: null });
      await link("acme/hooked", 5);
      await settles("github|acme/hooked#5", "opened");
      await send("check_suite", {
        action: "completed",
        repository: { full_name: "acme/hooked" },
        sender: { login: "octocat" },
        check_suite: {
          id: 1,
          status: "completed",
          conclusion: "failure",
          head_sha: "e1",
          head_branch: "fix",
          pull_requests: [{ number: 5, head: { sha: "e1" } }],
        },
      });
      await settles("github|acme/hooked#5", "checks-failed,opened");
      await twoMoreRuns("acme/app#2");
      const readsWithWebhook = readsOf("acme/hooked#5");
      const closedAt = "2026-12-03T09:00:00Z";
      provider.pulls.set("acme/hooked#6", { sha: "f1", checks: null, closedAt });
      await link("acme/hooked", 6);
      await settles("github|acme/hooked#6", "closed,opened");
      await twoMoreRuns("acme/app#2");
      expect(
        readsOf("acme/hooked#5") === readsWithWebhook,
        "a PR whose webhooks are complete is read",
      );

      // ── 0 turns it off without a restart. ──
      const set = (value: string) =>
        ctx.api("PUT", "/api/config", {
          body: { scope: "global", key: "VCS_LINK_POLL_MINUTES", value },
        });
      expectStatus(await set("-1"), [400], "a negative interval");
      expectStatus(await set("0"), [200], "turn the poll off");
      const quiet = async () => {
        const before = provider.reads.length;
        await Bun.sleep(3_000);
        return provider.reads.length === before;
      };
      expect(await pollUntil(quiet, 20_000), "the poll still reads after it was turned off");
    } finally {
      await main.stop();
    }

    // ── 60 open PRs: 50 per run, and the 10 that waited come first. ──
    const count = 60;
    const { fixture } = editDbFixture(
      await loadDbFixture("base-db"),
      "object-events-poll",
      (db) => {
        for (let n = 1; n <= count; n++) {
          const at = new Date(Date.now() - n * 60_000).toISOString();
          db.run(
            `INSERT INTO links (id, fromKind, fromRef, relation, toKind, toRef, toUrl, writer, createdAt)
           VALUES (?, 'task', 't', 'works-on', 'pull-request', ?, ?, 'rule:task-vcs', ?)`,
            [`p${n}`, `github|acme/many#${n}`, `https://github.com/acme/many/pull/${n}`, at],
          );
        }
      },
      { migrate: true },
    );
    for (let n = 1; n <= count; n++) {
      provider.pulls.set(`acme/many#${n}`, { sha: `m${n}`, checks: null });
    }
    provider.reads.length = 0;
    const many = await shared.startFixtureSut(fixture, env);
    try {
      expect(await pollUntil(() => provider.reads.length >= count, 30_000), "two runs");
      const first = provider.reads.slice(0, count);
      expect(new Set(first).size === count, `a PR was read twice before another: ${first}`);
    } finally {
      await many.stop();
      provider.stop();
    }
  },
};
