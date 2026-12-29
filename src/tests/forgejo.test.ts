import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listArtifacts } from "../be/artifacts";
import {
  closeDb,
  createAgent,
  createUser,
  getDb,
  getTaskById,
  initDb,
  insertTaskAttachment,
} from "../be/db";
import { ensureRbacSeedsSynced, setUserRoles } from "../be/rbac-roles";
import { isReservedConfigKey } from "../be/swarm-config-guard";
import { mintToken } from "../be/users";
import { forgejoConfig } from "../forgejo/api";
import { handleConfig } from "../http/config";
import { handleCore } from "../http/core";
import { handleForgejo } from "../http/forgejo";
import { getPathSegments, parseQueryParams } from "../http/utils";
import { isEnvExportRestrictedKey } from "../utils/config-env-export";
import { detectVcsProvider } from "../vcs";
import { listenOnFreePort } from "./test-net";

const origin = "https://code.example.test:8443";
const repo = "team/app";
const token = "synthetic-forgejo-pat";
const secret = "distinct-synthetic-signing-secret";
const operator = "example-operator";
const env = {
  FORGEJO_ALLOWED_ORIGIN: origin,
  FORGEJO_URL: origin,
  FORGEJO_REPO: repo,
  FORGEJO_TOKEN: token,
  FORGEJO_WEBHOOK_SECRET: secret,
  FORGEJO_WEBHOOK_OWNER_ID: "",
  FORGEJO_WEBHOOK_ACTOR_ID: "43",
  FORGEJO_DISABLE: "false",
};
const old = new Map(Object.keys(env).map((k) => [k, process.env[k]]));
let owner: string, admin: string, viewer: string, base: string, agentId: string;
const request = globalThis.fetch;
const server = createServer(async (req, res) => {
  try {
    if (await handleCore(req, res, undefined, operator)) return;
    const path = getPathSegments(req.url ?? ""),
      query = parseQueryParams(req.url ?? "");
    if (await handleForgejo(req, res, path, query)) return;
    if (await handleConfig(req, res, path, query)) return;
    res.writeHead(404).end();
  } catch {
    res.writeHead(500).end();
  }
});
const repository = { full_name: repo, id: 1, html_url: `${origin}/${repo}` };
const calls: string[] = [];
beforeAll(async () => {
  Object.assign(process.env, env);
  initDb(":memory:");
  await ensureRbacSeedsSynced({ quiet: true });
  owner = (await createUser({ name: "Forgejo admin" })).id;
  await setUserRoles(owner, ["admin"], null);
  agentId = (await createAgent({ name: "lead", isLead: true, status: "idle" })).id;
  process.env.FORGEJO_WEBHOOK_OWNER_ID = owner;
  const user = (await createUser({ name: "Viewer" })).id;
  await setUserRoles(user, ["viewer"], null);
  const actor = { kind: "operator" as const, id: "test" };
  admin = (await mintToken(owner, "admin", actor)).plaintext;
  viewer = (await mintToken(user, "viewer", actor)).plaintext;
  base = `http://127.0.0.1:${await listenOnFreePort(server)}`;
  globalThis.fetch = Object.assign(async (url: RequestInfo | URL, options?: RequestInit) => {
    if (!String(url).startsWith(`${origin}/api/v1/`)) throw new Error("unexpected destination");
    expect(options?.redirect).toBe("error");
    expect(new Headers(options?.headers).get("authorization")).toBe(`token ${token}`);
    const path = new URL(String(url)).pathname;
    calls.push(path);
    if (path === "/api/v1/user") return Response.json({ login: "alice" });
    if (path === "/api/v1/repos/team/app") return Response.json(repository);
    if (path.endsWith("/99")) return new Response(token, { status: 403 });
    const kind = path.includes("/issues/") ? "issues" : "pulls";
    const number = Number(path.split("/").at(-1));
    return Response.json({
      number,
      title: "Synthetic task",
      html_url: `${origin}/${repo}/${kind}/${number}`,
      state: "open",
      user: { id: 43 },
    });
  }, request);
});
afterAll(() => {
  globalThis.fetch = request;
  server.closeAllConnections();
  server.close();
  closeDb();
  for (const [key, val] of old)
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
});
const post = (action: string, body: unknown = {}, bearer = admin) =>
  request(`${base}/api/forgejo/${action}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
test("only pinned HTTPS repositories, without credentials, redirects, ambiguous paths or host overlap", () => {
  expect(detectVcsProvider(`${origin}/${repo}.git`)).toBe("forgejo");
  for (const url of [
    "http://code.example.test:8443/team/app",
    "https://code.example.test/team/app",
    `${origin}/a/../b`,
    `${origin}/a/%2e`,
    `${origin}/a/b?token=x`,
    "https://x@code.example.test:8443/team/app",
    "https://code.example.test.evil:8443/team/app",
  ])
    expect(detectVcsProvider(url)).not.toBe("forgejo");
  expect(isReservedConfigKey("FORGEJO_ALLOWED_ORIGIN")).toBe(true);
  expect(isEnvExportRestrictedKey("FORGEJO_TOKEN")).toBe(true);
  process.env.FORGEJO_URL = "https://other.example.test";
  expect(forgejoConfig()).toBeNull();
  process.env.FORGEJO_URL = origin;
});
test("connection and imports are human-admin only, responses omit secrets", async () => {
  for (const key of [viewer, operator]) expect((await post("check", {}, key)).status).toBe(403);
  expect(calls).toHaveLength(0);
  expect(await (await post("check")).json()).toEqual({
    login: "alice",
    repo,
    url: repository.html_url,
  });
  expect((await post("import", { kind: "issues", number: -1 })).status).toBe(400);
  const denied = await post("import", { kind: "pulls", number: 99 });
  expect(denied.status).toBe(502);
  expect(await denied.text()).not.toContain(token);
  const response = await post("import", { kind: "pulls", number: 2 });
  expect(response.status).toBe(200);
  const result = await response.json();
  expect(result.created).toBe(true);
  const task = await getTaskById(result.taskId);
  expect(task?.vcsUrl).toBe(`${origin}/${repo}/pulls/2`);
  expect(task?.requestedByUserId).toBe(owner);
  expect(task?.source).toBe("forgejo");
  await insertTaskAttachment({
    taskId: result.taskId,
    agentId,
    kind: "agent-fs",
    name: "report.txt",
    path: "reports/report.txt",
  });
  const list = (userId: string) => listArtifacts({ limit: 30, offset: 0 }, "agent-fs", { userId });
  expect((await list(owner)).items[0]?.project?.url).toBe(repository.html_url);
  expect((await list(crypto.randomUUID())).total).toBe(0);
  expect(await (await post("import", { kind: "pulls", number: 2 })).json()).toEqual({
    created: false,
  });
});
test("webhooks require signature, trusted sender and repository, deduplicate across delivery IDs", async () => {
  const send = (sender = 43, key = secret, full_name = repo) => {
    const body = JSON.stringify({
      action: "opened",
      repository: { ...repository, full_name },
      sender: { id: sender },
      issue: { number: 7 },
    });
    return request(`${base}/api/forgejo/webhook`, {
      method: "POST",
      body,
      headers: {
        "Content-Type": "application/json",
        "X-Forgejo-Signature": createHmac("sha256", key).update(body).digest("hex"),
        "X-Forgejo-Delivery": crypto.randomUUID(),
        "X-Forgejo-Event": "issues",
      },
    });
  };
  expect((await send(43, "wrong")).status).toBe(401);
  expect(await (await send(41)).json()).toEqual({ created: false });
  expect(await (await send(43, secret, "team/other")).json()).toEqual({ created: false });
  expect(await (await send()).json()).toEqual({ created: true });
  expect(await (await send()).json()).toEqual({ created: false });
  expect(
    getDb()
      .query("SELECT count(*) n FROM agent_tasks WHERE vcsProvider='forgejo' AND vcsNumber=7")
      .get(),
  ).toEqual({ n: 1 });
});
test("worker helper supplies only the pinned HTTPS repo and stores no credential", () => {
  const home = mkdtempSync(join(tmpdir(), "forgejo-helper-"));
  const file = join(home, "token");
  writeFileSync(file, "synthetic-worker-secret");
  const part = readFileSync("docker-entrypoint.sh", "utf8")
    .split("# BEGIN forgejo_git")[1]!
    .split("# END forgejo_git")[0]!
    .replace("/run/secrets/forgejo_git_token", file);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    FORGEJO_ALLOWED_ORIGIN: origin,
    FORGEJO_GIT_USER: "worker",
    FORGEJO_GIT_REPO: repo,
  };
  expect(spawnSync("bash", ["-ec", part], { env }).status).toBe(0);
  const fill = (url: string) =>
    spawnSync("git", ["credential", "fill"], {
      env,
      input: `url=${url}\n\n`,
      encoding: "utf8",
    }).stdout;
  expect(fill(`${origin}/${repo}.git`)).toContain("password=synthetic-worker-secret");
  for (const url of [
    `${origin}/team/other`,
    "https://github.com/team/app",
    "https://code.example.test/team/app",
    "http://code.example.test:8443/team/app",
  ])
    expect(fill(url)).not.toContain("synthetic-worker-secret");
  expect(readFileSync(join(home, ".gitconfig"), "utf8")).not.toContain("synthetic-worker-secret");
});
test("only admins can save the API token and even an explicit reveal returns no plaintext", async () => {
  const put = (bearer: string) =>
    request(`${base}/api/config?includeSecrets=true`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        key: "FORGEJO_TOKEN",
        value: token,
        scope: "global",
        isSecret: false,
      }),
    });
  for (const key of [operator, viewer]) expect((await put(key)).status).toBe(403);
  const saved = await put(admin);
  expect(saved.status).toBe(200);
  expect(await saved.text()).not.toContain(token);
  const get = await request(`${base}/api/config?includeSecrets=true`, {
    headers: { Authorization: `Bearer ${admin}` },
  });
  expect(get.status).toBe(200);
  expect(await get.text()).not.toContain(token);
  const row = getDb()
    .query("SELECT value,encrypted,exportToEnv FROM swarm_config WHERE key='FORGEJO_TOKEN'")
    .get() as { value: string; encrypted: number; exportToEnv: number };
  expect(row.encrypted).toBe(1);
  expect(row.exportToEnv).toBe(0);
  expect(row.value).not.toContain(token);
});
