/** Webhooks of code hosts and of agent-fs, for the scenarios of the inbox. */
import { createHmac } from "node:crypto";
import { expectStatus } from "../http";
import type { ScenarioContext } from "../run";
import { hmacSignature } from "./platform-helpers";
import { startStub } from "./script-helpers";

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

export const FILES_ORG = "org-files";
export const FILES_DRIVE = "drive-files";
const FILES_SECRET = `whsec_${Buffer.from("0123456789abcdef0123456789abcdef").toString("base64")}`;
/** The account of the swarm in agent-fs. */
export const FILES_ACCOUNT = "swarm-account";

type Hook = { id: string; url: string; eventTypes: string[] };

/**
 * agent-fs, as far as its account and its webhook ops go. An update of a webhook keeps the secret
 * and does not return it.
 */
export function startAgentFs() {
  const hooks: Hook[] = [];
  const ops: Record<string, unknown>[] = [];
  const state = { refuseUpdates: false };
  const stub = startStub((request, body) => {
    const { pathname } = new URL(request.url);
    if (pathname === "/auth/me") return Response.json({ userId: FILES_ACCOUNT });
    if (pathname !== `/orgs/${FILES_ORG}/ops`) return Response.json({});
    const op = JSON.parse(body) as Record<string, unknown>;
    ops.push(op);
    if (op.op === "webhook-list") return Response.json({ webhooks: hooks });
    if (op.op === "webhook-create") {
      const hook = { id: "hook", url: String(op.url), eventTypes: op.eventTypes as string[] };
      hooks.push(hook);
      return Response.json({ ...hook, secret: FILES_SECRET });
    }
    const hook = hooks.find(({ id }) => id === op.id);
    if (op.op !== "webhook-update" || !hook) return new Response("unsupported", { status: 400 });
    if (state.refuseUpdates) return new Response("unavailable", { status: 503 });
    hook.eventTypes = op.eventTypes as string[];
    return Response.json(hook);
  });
  /** One signed delivery to the first webhook. */
  const deliver = async (
    ctx: ScenarioContext,
    type: string,
    data: Record<string, unknown>,
    timestamp = new Date().toISOString(),
  ) => {
    const body = JSON.stringify({
      type,
      timestamp,
      data: {
        eventId: crypto.randomUUID(),
        orgId: FILES_ORG,
        driveId: FILES_DRIVE,
        ...data,
      },
    });
    const id = crypto.randomUUID();
    const time = String(Math.floor(Date.now() / 1000));
    const key = Buffer.from(FILES_SECRET.slice("whsec_".length), "base64");
    const signature = createHmac("sha256", key).update(`${id}.${time}.${body}`).digest("base64");
    const response = await ctx.api("POST", new URL(hooks[0]!.url).pathname, {
      apiKey: null,
      rawBody: body,
      headers: {
        "webhook-id": id,
        "webhook-timestamp": time,
        "webhook-signature": `v1,${signature}`,
      },
    });
    expectStatus(response, [200], `${type} of ${String(data.path)}`);
  };
  const env = {
    AGENT_FS_API_URL: stub.origin,
    API_AGENT_FS_API_KEY: "af_service_files",
    AGENT_FS_DEFAULT_ORG_ID: FILES_ORG,
    AGENT_FS_DEFAULT_DRIVE_ID: FILES_DRIVE,
  };
  return { ...stub, hooks, ops, state, env, deliver };
}
