import { generateKeyPairSync } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { workerCommand } from "../harness";
import { asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario } from "../run";
import { minimalEnv, repoRoot, tailLog } from "../sut";
import {
  cancelQuietly,
  createAssignedTask,
  readTask,
  registerWorker,
  retireAgent,
} from "./core-helpers";

const OWNER = "e2e-vibe";
const OWN_REPO = `${OWNER}/app`;
const OTHER_REPO = `${OWNER}/other`;
const INSTALLATION = 88;

/**
 * A real Vibe worker receives only its ACP task token. The stub uses the shared
 * swarm-github-token helper, proves the resulting installation token is limited
 * to the task repo, and checks that secret-reading routes stay closed. The
 * scenario then reuses the same token after session completion to prove revocation.
 */
export const workerVibeGithubAuth: Scenario = {
  name: "worker-vibe-github-auth",
  order: 707,
  async run(ctx) {
    const root = `/tmp/e2e-vibe-github-${ctx.nonce}`;
    const dir = `${root}/task`;
    const home = `${root}/home`;
    const log = `${root}/worker.log`;
    const mints: Array<{ id: number; body: { repositories?: string[] } | null }> = [];
    const tokenScopes = new Map<string, string[] | null>();
    const mintCount = () => mints.length;
    let mintSequence = 0;
    let taskToken = "";
    let configResponse = "";
    let workerId = "";
    let taskId = "";
    let manualAgentId = "";
    let manualTaskId = "";
    let configId = "";
    const repoIds: string[] = [];
    const secretKey = "E2E_VIBE_GITHUB_SECRET";
    const secretValue = `e2e-vibe-secret-${ctx.nonce}`;

    const github = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const path = new URL(req.url).pathname;
        const lookup = path.match(/^\/api\/v3\/repos\/([^/]+\/[^/]+)\/installation$/);
        if (lookup) {
          const repo = lookup[1]!;
          if (repo !== OWN_REPO && repo !== OTHER_REPO) {
            return new Response("no installation", { status: 404 });
          }
          return Response.json({ id: INSTALLATION, account: { login: OWNER } });
        }
        const mint = path.match(/^\/api\/v3\/app\/installations\/(\d+)\/access_tokens$/);
        if (mint && req.method === "POST") {
          const body = (await req.json().catch(() => null)) as {
            repositories?: string[];
          } | null;
          const id = Number(mint[1]);
          const token = `e2e-vibe-installation-${id}-${++mintSequence}`;
          mints.push({ id, body });
          tokenScopes.set(token, body?.repositories ?? null);
          return Response.json(
            { token, expires_at: new Date(Date.now() + 3_600_000).toISOString() },
            { status: 201 },
          );
        }
        const issue = path.match(/^\/api\/v3\/repos\/([^/]+\/[^/]+)\/issues$/);
        if (issue && req.method === "POST") {
          const token = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "");
          const scope = tokenScopes.get(token);
          const repoName = issue[1]!.split("/")[1];
          if (!token || (scope && !scope.includes(repoName!))) {
            return new Response("forbidden", { status: 403 });
          }
          return Response.json({ id: 1 }, { status: 201 });
        }
        return new Response("not found", { status: 404 });
      },
    });
    // The stub returns the task token over loopback instead of writing a credential file.
    const receiver = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        if (req.method !== "POST") return new Response("not found", { status: 404 });
        const body = (await req.json()) as { token?: unknown; configResponse?: unknown };
        if (typeof body.token === "string") taskToken = body.token;
        if (typeof body.configResponse === "string") configResponse = body.configResponse;
        return new Response(null, { status: 204 });
      },
    });
    const host = `127.0.0.1:${github.port}`;
    const githubUrl = `http://${host}`;
    const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();
    const helper = `${repoRoot}/scripts/swarm-github-token.sh`;
    const stub = `#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
const helper = ${JSON.stringify(helper)};
const githubUrl = ${JSON.stringify(githubUrl)};
const receiver = ${JSON.stringify(`http://127.0.0.1:${receiver.port}`)};
const ownRepo = ${JSON.stringify(OWN_REPO)};
const otherRepo = ${JSON.stringify(OTHER_REPO)};
const secretKey = ${JSON.stringify(secretKey)};
async function appToken(repo) {
  const proc = Bun.spawn(["bash", helper, "--app-only"], {
    env: { ...process.env, SWARM_GITHUB_TOKEN_REPO: repo },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, , exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { token: stdout.trim(), exitCode };
}
async function writeIssue(repo, token) {
  const response = await fetch(githubUrl + "/api/v3/repos/" + repo + "/issues", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ title: "e2e" }),
  });
  return response.status;
}
async function secretResponse(path) {
  const response = await fetch(process.env.MCP_BASE_URL + path, {
    headers: {
      Authorization: "Bearer " + process.env.AGENT_SWARM_API_KEY,
      "X-Agent-ID": process.env.AGENT_ID,
    },
  });
  return { status: response.status, text: await response.text() };
}
async function check() {
  const own = await appToken(ownRepo);
  const other = await appToken(otherRepo);
  const configSecret = await secretResponse("/api/config/resolved?includeSecrets=true");
  const mcpSecret = await secretResponse("/api/agents/" + process.env.AGENT_ID + "/mcp-servers?resolveSecrets=true");
  const capture = {
    ownHelperExit: own.exitCode,
    otherHelperExit: other.exitCode,
    ownWriteStatus: own.token ? await writeIssue(ownRepo, own.token) : 0,
    crossWriteStatus: own.token ? await writeIssue(otherRepo, own.token) : 0,
    configSecretStatus: configSecret.status,
    mcpSecretStatus: mcpSecret.status,
    configSecretPresent: Boolean(process.env[secretKey]),
    apiKeyPresent: Boolean(process.env.API_KEY),
    githubTokenPresent: Boolean(process.env.GITHUB_TOKEN || process.env.GH_TOKEN),
    appPrivateKeyPresent: Boolean(process.env.GITHUB_APP_PRIVATE_KEY),
    taskTokenPrefix: Boolean(process.env.AGENT_SWARM_API_KEY?.startsWith("aseph_")),
    agentId: process.env.AGENT_ID,
    mcpBaseUrl: process.env.MCP_BASE_URL,
  };
  await fetch(receiver, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: process.env.AGENT_SWARM_API_KEY, configResponse: configSecret.text }),
  });
  writeFileSync("capture.json", JSON.stringify(capture));
  send({ method: "session/update", params: { sessionId: "stub", update: { sessionUpdate: "agent_message_chunk", messageId: "done", content: { type: "text", text: "GitHub auth checks complete" } } } });
}
const results = {
  initialize: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { version: "e2e" } },
  "session/new": { sessionId: "stub" },
  "session/prompt": { stopReason: "end_turn" },
};
for await (const line of console) {
  const { id, method } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === "session/prompt") {
    void check().then(
      () => send({ id, result: results[method] }),
      (error) => send({ id, error: { code: -1, message: String(error) } }),
    );
  } else send({ id, result: results[method] ?? {} });
}
`;
    await Bun.$`mkdir -p ${dir} ${home}/workspace`.quiet();
    await Bun.write(`${root}/vibe-acp`, stub);
    await Bun.$`chmod +x ${root}/vibe-acp`.quiet();
    const output = openSync(log, "a");
    let worker: Bun.Subprocess | undefined;
    try {
      await ctx.restartSut({
        env: {
          GITHUB_DISABLE: "false",
          GITHUB_URL: githubUrl,
          GITHUB_API_URL: `${githubUrl}/api/v3`,
          GITHUB_APP_ID: "424242",
          GITHUB_APP_PRIVATE_KEY: privateKey,
          GITHUB_APP_INSTALLATION_ID: String(INSTALLATION),
          GITHUB_APP_REPO_OWNERS: OWNER,
        },
      });
      const secret = await ctx.api("PUT", "/api/config", {
        body: { scope: "global", key: secretKey, value: secretValue, isSecret: true },
      });
      expectStatus(secret, [200], "store a secret the task token must not read");
      configId = asString(asRecord(secret.json).id, "secret config id");
      for (const [repo, name] of [
        [OWN_REPO, "app"],
        [OTHER_REPO, "other"],
      ] as const) {
        const response = await ctx.api("POST", "/api/repos", {
          body: {
            url: `${githubUrl}/${repo}`,
            name: `vibe-${name}-${ctx.nonce}`,
            clonePath: `/tmp/e2e-vibe-${name}-${ctx.nonce}`,
          },
        });
        expectStatus(response, [201], `register ${repo}`);
        repoIds.push(asString(asRecord(response.json).id, "repo id"));
      }
      workerId = await registerWorker(ctx, "vibe-github-auth", { harness_provider: "vibe" });
      if (process.getuid?.() === 0 && Bun.which("gosu")) {
        await Bun.$`chown -R worker:worker ${root}`.quiet();
      }
      worker = Bun.spawn(workerCommand(home), {
        cwd: repoRoot,
        env: {
          ...minimalEnv(),
          HOME: home,
          SWARM_WORKSPACE_DIR: `${home}/workspace`,
          AGENT_ID: workerId,
          AGENT_ROLE: "worker",
          MCP_BASE_URL: ctx.baseUrl,
          API_KEY: ctx.apiKey,
          AGENT_SWARM_API_KEY: ctx.apiKey,
          HARNESS_PROVIDER: "vibe",
          VIBE_BINARY: `${root}/vibe-acp`,
          MISTRAL_API_KEY: "stub",
          CRED_CHECK_DISABLE: "1",
          STARTUP_SCRIPT_STRICT: "false",
          SKIP_SESSION_SUMMARY: "1",
          RUNNER_TASK_RECONCILE_INTERVAL_MS: "600000",
          ANONYMIZED_TELEMETRY: "false",
        },
        stdout: output,
        stderr: output,
      });
      closeSync(output);
      taskId = await createAssignedTask(ctx, workerId, `vibe GitHub auth ${ctx.nonce}`, {
        dir,
        vcsRepo: `${githubUrl}/${OWN_REPO}`,
      });
      const completed = await pollUntil(async () => {
        const task = await readTask(ctx, taskId);
        return task.status === "completed" || task.status === "failed";
      }, 60_000);
      expect(completed, "the Vibe GitHub auth task did not settle");
      expect((await readTask(ctx, taskId)).status === "completed", await tailLog(log, 30));
      const capture = asRecord(JSON.parse(await Bun.file(`${dir}/capture.json`).text()));
      expect(capture.ownHelperExit === 0, `own repo helper failed: ${JSON.stringify(capture)}`);
      expect(capture.otherHelperExit !== 0, "another repo received a token");
      expect(capture.ownWriteStatus === 201, "the task repo write failed");
      expect(capture.crossWriteStatus === 403, "the repo-scoped token wrote another repo");
      expect(
        capture.configSecretStatus === 200 &&
          configResponse.includes("secret values masked") &&
          !configResponse.includes(secretValue),
        `the task token read config secrets: ${JSON.stringify(capture)}`,
      );
      expect(
        capture.mcpSecretStatus === 403,
        `the task token read MCP secrets: ${JSON.stringify(capture)}`,
      );
      expect(
        capture.configSecretPresent === false &&
          capture.apiKeyPresent === false &&
          capture.githubTokenPresent === false &&
          capture.appPrivateKeyPresent === false,
        `durable credentials reached the Vibe shell: ${JSON.stringify(capture)}`,
      );
      expect(
        capture.taskTokenPrefix === true &&
          capture.agentId === workerId &&
          capture.mcpBaseUrl === ctx.baseUrl,
        `the Vibe shell lacked task identity: ${JSON.stringify(capture)}`,
      );
      expect(
        taskToken.startsWith("aseph_") && taskToken !== ctx.apiKey,
        "the shell sent the durable key",
      );
      expect(
        mintCount() === 1 && mints[0]!.body?.repositories?.[0] === "app",
        "the installation token was not repo-scoped",
      );

      const revoked = await pollUntil(async () => {
        const response = await ctx.api("POST", "/api/github/installation-token", {
          apiKey: taskToken,
          body: { repo: OWN_REPO },
        });
        return response.status === 401;
      }, 10_000);
      expect(revoked, "the completed session's task token still mints GitHub tokens");

      const broad = await ctx.api("POST", "/api/github/installation-token", {
        agentId: workerId,
        body: {},
      });
      expectStatus(broad, [200], "mint the installation-wide worker token");
      expect(
        mintCount() === 2 && mints[1]!.body === null,
        "the worker reused the task's repo-scoped cache entry",
      );

      manualAgentId = await registerWorker(ctx, "vibe-github-manual");
      manualTaskId = await createAssignedTask(
        ctx,
        manualAgentId,
        `manual repo scope ${ctx.nonce}`,
        {
          vcsRepo: `${githubUrl}/${OTHER_REPO}`,
        },
      );
      const manualSession = await ctx.api("POST", "/api/sessions/tokens", {
        body: { agentId: manualAgentId, taskId: manualTaskId, ttlMs: 60_000 },
      });
      expectStatus(manualSession, [200, 201], "mint the second repo task token");
      const manualToken = asString(asRecord(manualSession.json).plaintext, "manual task token");
      expectStatus(
        await ctx.api("POST", "/api/github/installation-token", {
          apiKey: manualToken,
          body: { repo: OTHER_REPO },
        }),
        [200],
        "mint a different repo scope after the worker token",
      );
      expect(
        JSON.stringify(mints.map((mint) => mint.body)) ===
          JSON.stringify([{ repositories: ["app"] }, null, { repositories: ["other"] }]),
        `installation and repo cache scopes contaminated each other: ${JSON.stringify(mints)}`,
      );

      const expired = await ctx.api("POST", "/api/sessions/tokens", {
        body: { agentId: workerId, taskId, ttlMs: 1 },
      });
      expectStatus(expired, [200, 201], "mint an expiring task token");
      const expiredToken = asString(asRecord(expired.json).plaintext, "expired task token");
      await Bun.sleep(20);
      expectStatus(
        await ctx.api("POST", "/api/github/installation-token", {
          apiKey: expiredToken,
          body: { repo: OWN_REPO },
        }),
        [401],
        "an expired task token mints a GitHub token",
      );
    } catch (error) {
      ctx.log(`Last lines of ${log}:\n${await tailLog(log, 40)}`);
      throw error;
    } finally {
      worker?.kill("SIGTERM");
      if (worker) await Promise.race([worker.exited, Bun.sleep(10_000)]);
      if (worker?.exitCode === null) worker.kill("SIGKILL");
      if (taskId) await cancelQuietly(ctx, taskId);
      if (manualTaskId) await cancelQuietly(ctx, manualTaskId);
      for (const id of repoIds) await ctx.api("DELETE", `/api/repos/${id}`);
      if (configId) await ctx.api("DELETE", `/api/config/${configId}`);
      if (manualAgentId) await retireAgent(ctx, manualAgentId);
      if (workerId) await retireAgent(ctx, workerId);
      await ctx.restartSut();
      github.stop(true);
      receiver.stop(true);
      await Bun.$`rm -rf ${root}`.quiet().catch(() => {});
    }
  },
};
