import { asRecord, asString, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import {
  cancelQuietly,
  claimTask,
  createAssignedTask,
  registerWorker,
  retireAgent,
} from "./core-helpers";
import { callTool, ensureLead, expectToolError, expectToolOk } from "./knowledge-helpers";

// Remote skill install from a private GitHub repo. The API restarts with GITHUB_URL and
// GITHUB_API_URL pointed at a loopback stand-in (Enterprise mode, so every read goes to the
// stand-in and none to raw.githubusercontent.com). The stand-in serves SKILL.md only to the
// configured token, and answers 404 without it, as GitHub does for a private repo. The token
// must never reach an error message or the stored skill.

const TOKEN = "e2e-private-skill-token";
const REPO = "e2e-org/private-skills";

export const skillInstallRemotePrivate: Scenario = {
  name: "skill-install-remote-private",
  order: 659,
  async run(ctx) {
    const skillName = `private-skill-${ctx.nonce}`;
    const auths: string[] = [];
    let revoked = false;
    const github = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        // Not a skill read: each boot re-reads the PR waits that earlier scenarios left pending.
        if (url.pathname.includes("/pulls/")) return new Response("Not Found", { status: 404 });
        const auth = req.headers.get("authorization") ?? "";
        auths.push(auth);
        const file = `/api/v3/repos/${REPO}/contents/skills/private/SKILL.md`;
        if (url.pathname !== file || url.searchParams.get("ref") !== "main") {
          return new Response("Not Found", { status: 404 });
        }
        if (auth && revoked) return new Response("Bad credentials", { status: 401 });
        if (auth !== `Bearer ${TOKEN}`) return new Response("Not Found", { status: 404 });
        return new Response(`---\nname: ${skillName}\ndescription: Private skill\n---\n\nBody\n`);
      },
    });
    const host = `127.0.0.1:${github.port}`;
    const githubEnv = {
      GITHUB_URL: `http://${host}`,
      GITHUB_API_URL: `http://${host}/api/v3`,
    };
    const cleanupSkills: string[] = [];
    const noToken = (text: string, label: string) =>
      expect(!text.includes(TOKEN), `${label} must not carry the token: ${text.slice(0, 300)}`);
    try {
      await ctx.restartSut({ env: { ...githubEnv, GITHUB_TOKEN: TOKEN } });
      const lead = await ensureLead(ctx);
      const sessionLead = await ctx.connectMcp(lead);

      // Token configured: the read authenticates and the private skill installs.
      const outcome = expectToolOk(
        await callTool(sessionLead, "skill-install-remote", {
          sourceRepo: REPO,
          sourcePath: "skills/private",
          scope: "swarm",
        }),
        "skill-install-remote from a private repo",
      );
      expect(auths.at(-1) === `Bearer ${TOKEN}`, `the read sends the token, got ${auths.at(-1)}`);
      const skill = asRecord(outcome.data.skill);
      const skillId = asString(skill.id, "private skill id");
      cleanupSkills.push(skillId);
      expect(
        skill.name === skillName && String(skill.content).includes("Body"),
        `private skill fields: ${JSON.stringify(skill).slice(0, 300)}`,
      );
      noToken(JSON.stringify(skill), "the stored skill");
      noToken(outcome.text, "the tool result");

      // The token-carrying URL takes no dot or empty segment from any input: `../orgs` would
      // turn /repos/../orgs/contents/... into /orgs/contents/... on the API host.
      const sent = auths.length;
      const badInputs = [
        { sourceRepo: "../orgs", sourcePath: "skills/private" },
        { sourceRepo: `${REPO.split("/")[0]}/..`, sourcePath: "skills/private" },
        { sourceRepo: "./private-skills", sourcePath: "skills/private" },
        { sourceRepo: `${REPO}/extra`, sourcePath: "skills/private" },
        { sourceRepo: REPO, sourcePath: "../private" },
        { sourceRepo: REPO, sourcePath: "skills//private" },
      ];
      for (const input of badInputs) {
        expectToolError(
          await callTool(sessionLead, "skill-install-remote", input),
          `skill-install-remote of ${JSON.stringify(input)}`,
          /invalid sourceRepo, branch or sourcePath/i,
        );
        const http = await ctx.api("POST", "/api/skills/install-remote", { body: input });
        expectStatus(http, [400], `install-remote of ${JSON.stringify(input)}`);
      }
      // The stored branch is validated too: sync refuses a dot segment instead of reading.
      const badBranch = await ctx.api("PUT", `/api/skills/${skillId}`, {
        body: { sourceBranch: "../../orgs" },
      });
      expectStatus(badBranch, [200], "set a dot-segment sourceBranch");
      const branchSync = await ctx.api("POST", "/api/skills/sync-remote", { body: { skillId } });
      expectStatus(branchSync, [200], "sync with a dot-segment sourceBranch");
      expect(
        /invalid sourceRepo, branch or sourcePath/i.test(JSON.stringify(branchSync.json)),
        `sync refuses the branch: ${JSON.stringify(branchSync.json)}`,
      );
      const restored = await ctx.api("PUT", `/api/skills/${skillId}`, {
        body: { sourceBranch: "main" },
      });
      expectStatus(restored, [200], "restore sourceBranch");
      expect(
        auths.length === sent,
        `invalid input sends no request, got ${JSON.stringify(auths.slice(sent))}`,
      );

      // An ACP task token never reads with the server's token: its sync of the private skill
      // is unauthenticated, so GitHub answers 404.
      // A worker of its own: the shared lead's poll queue holds earlier scenarios' tasks on a
      // shared DB, so it would not be dispatched this task within the poll window.
      const worker = await registerWorker(ctx, "skill-sync");
      const tokenTask = await createAssignedTask(ctx, worker, `Private skill sync ${ctx.nonce}`);
      await claimTask(ctx, worker, tokenTask);
      const minted = await ctx.api("POST", "/api/sessions/tokens", {
        body: { agentId: worker, taskId: tokenTask, ttlMs: 600_000 },
      });
      expectStatus(minted, [200, 201], "mint task-scoped token");
      const scoped = await ctx.connectMcp(worker, {
        apiKey: String(asRecord(minted.json).plaintext),
        headers: { "X-Source-Task-Id": tokenTask },
      });
      const beforeScoped = auths.length;
      try {
        const scopedSync = await callTool(scoped, "skill-sync-remote", { skillId, force: true });
        const scopedErrors = JSON.stringify(scopedSync.data.errors ?? []);
        expect(
          /not found \(HTTP 404\)/i.test(scopedErrors),
          `task-token sync reads unauthenticated: ${scopedErrors.slice(0, 300)}`,
        );
      } finally {
        await scoped.close();
      }
      const scopedAuths = auths.slice(beforeScoped);
      expect(
        scopedAuths.length === 1 && scopedAuths[0] === "",
        `task-token sync sends no token, got ${JSON.stringify(scopedAuths)}`,
      );

      // A script that a task token starts has a token of its own, and reads the same way. The
      // lead's: another agent may not install a skill for the swarm at all.
      const leadTask = await createAssignedTask(ctx, lead, `Private skill script ${ctx.nonce}`);
      const leadToken = await ctx.api("POST", "/api/sessions/tokens", {
        body: { agentId: lead, taskId: leadTask, ttlMs: 600_000 },
      });
      expectStatus(leadToken, [200, 201], "mint the lead's task token");
      const beforeScript = auths.length;
      const script = await ctx.api("POST", "/api/scripts/run", {
        apiKey: String(asRecord(leadToken.json).plaintext),
        body: {
          args: { sourceRepo: REPO, sourcePath: "skills/private", scope: "swarm" },
          source: `export default async function (args: any, ctx: any) {
            const { value } = ctx.stdlib.Redacted;
            const response = await fetch(value(ctx.swarm.config.mcpBaseUrl) + "/api/skills/install-remote", {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: "Bearer " + value(ctx.swarm.config.apiKey) },
              body: JSON.stringify(args),
            });
            return response.status + " " + (await response.text());
          }`,
        },
      });
      expectStatus(script, [200], "the task token runs a script");
      const scriptAuths = auths.slice(beforeScript);
      expect(
        /not found \(HTTP 404\)/i.test(script.text) && scriptAuths.every((sent) => sent === ""),
        `the script's install sends no token, got ${JSON.stringify(scriptAuths)}: ${script.text.slice(0, 300)}`,
      );
      await cancelQuietly(ctx, leadTask);
      await cancelQuietly(ctx, tokenTask);
      await retireAgent(ctx, worker);

      // A missing file is a 404, and its error says so, not "auth failed".
      const missing = await callTool(sessionLead, "skill-install-remote", {
        sourceRepo: REPO,
        sourcePath: "skills/missing",
      });
      expectToolError(missing, "skill-install-remote of a missing file", /not found \(HTTP 404\)/i);
      expect(!/refused/i.test(missing.message), `404 is not an auth failure: ${missing.message}`);

      // The token is revoked: the error names the auth failure, never the token.
      revoked = true;
      const refused = await callTool(sessionLead, "skill-install-remote", {
        sourceRepo: REPO,
        sourcePath: "skills/private",
      });
      expectToolError(refused, "skill-install-remote with a revoked token", /refused.*HTTP 401/i);
      noToken(`${refused.message}\n${refused.text}`, "the auth error");
      const sync = await ctx.api("POST", "/api/skills/sync-remote", { body: { skillId } });
      expectStatus(sync, [200], "sync the private skill with a revoked token");
      const syncText = JSON.stringify(sync.json);
      expect(/refused.*HTTP 401/i.test(syncText), `sync reports the auth failure: ${syncText}`);
      noToken(syncText, "the sync errors");
      revoked = false;

      // No token configured: the read is unauthenticated and the private repo is a 404.
      await ctx.restartSut({ env: githubEnv });
      auths.length = 0;
      const anon = await ctx.api("POST", "/api/skills/install-remote", {
        body: { sourceRepo: REPO, sourcePath: "skills/private" },
      });
      expectStatus(anon, [400], "install-remote from a private repo without a token");
      expect(
        /not found \(HTTP 404\).*configure a GitHub token/i.test(anon.text),
        `the 404 hints at a missing token: ${anon.text}`,
      );
      expect(
        auths.length === 1 && auths[0] === "",
        `one unauthenticated read, got ${JSON.stringify(auths)}`,
      );
    } finally {
      for (const id of cleanupSkills) await ctx.api("DELETE", `/api/skills/${id}`);
      await ctx.restartSut();
      github.stop(true);
    }
  },
};
