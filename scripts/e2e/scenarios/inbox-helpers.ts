/** Webhooks of code hosts, for the scenarios of the inbox. */
import { expectStatus } from "../http";
import type { ScenarioContext } from "../run";
import { hmacSignature } from "./platform-helpers";

export const SECRET = "inbox-threads-secret";
export const REPO = "acme/shop";

export const pr = (n: number) => ({
  vcsProvider: "github",
  vcsRepo: REPO,
  vcsNumber: n,
  vcsUrl: `https://github.com/${REPO}/pull/${n}`,
});

export function codeHosts(ctx: ScenarioContext) {
  const send = async (path: string, headers: Record<string, string>, rawBody: string) =>
    expectStatus(await ctx.api("POST", path, { apiKey: null, headers, rawBody }), [200], path);
  const github = (type: string, event: Record<string, unknown>) => {
    const body = JSON.stringify({
      repository: { full_name: REPO },
      sender: { login: "octocat" },
      ...event,
    });
    const headers = {
      "X-GitHub-Event": type,
      "X-Hub-Signature-256": hmacSignature(SECRET, body),
    };
    return send("/api/github/webhook", headers, body);
  };
  /** A pull request of octocat, with `over` in place of its own fields. */
  const pull = (n: number, over: Record<string, unknown> = {}) => {
    const now = new Date().toISOString();
    return {
      number: n,
      title: `Fix the checkout, part ${n}`,
      body: "",
      html_url: pr(n).vcsUrl,
      user: { login: "octocat" },
      head: { ref: "fix", sha: "sha-1" },
      base: { ref: "main" },
      created_at: now,
      updated_at: now,
      closed_at: now,
      ...over,
    };
  };
  return { send, github, pull };
}
