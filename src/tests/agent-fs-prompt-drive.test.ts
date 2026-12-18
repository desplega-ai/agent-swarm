import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fetchAgentFsDrive, fetchResolvedEnv } from "../commands/runner";
import { type BasePromptArgs, getBasePrompt } from "../prompts/base-prompt";
import { CHILD_PROCESS_TEST_BUDGET_MS, expectChildOk, runChild } from "./test-proc";

// The file-link line renders the task's own agent-fs ids. The system prompt is
// built before the spawn resolves the env, so the runner reads them per task.

const AGENT_ID = "11111111-2222-3333-4444-555555555555";
const ENV_KEYS = [
  "AGENT_FS_API_URL",
  "AGENT_FS_LINK_TARGET",
  "AGENT_FS_LIVE_URL",
  "AGENT_FS_PUBLIC_URL",
  "AGENT_FS_DEFAULT_ORG_ID",
  "AGENT_FS_DEFAULT_DRIVE_ID",
  "APP_URL",
  "DASHBOARD_URL",
  "SWARM_DEPLOYMENT_KEYS",
  "SWARM_DEPLOYMENT_AGENT_FS_DEFAULT_ORG_ID",
  "SWARM_DEPLOYMENT_AGENT_FS_DEFAULT_DRIVE_ID",
] as const;
const originalEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

let server: ReturnType<typeof Bun.serve>;
let apiUrl: string;
/** The config rows the next `/api/config/resolved` answers with. */
let rows: { key: string; value: string; exportToEnv?: boolean }[] = [];
let requestedRepoId: string | null = null;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== "/api/config/resolved") return new Response("nope", { status: 404 });
      requestedRepoId = url.searchParams.get("repoId");
      return Response.json({ configs: rows });
    },
  });
  apiUrl = `http://localhost:${server.port}`;
});

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.AGENT_FS_API_URL = "http://localhost:8787";
  // An empty key list resets the runner's private copy of the deployment ids.
  process.env.SWARM_DEPLOYMENT_KEYS = "";
  rows = [];
});

afterAll(() => {
  server.stop(true);
  for (const key of ENV_KEYS) {
    const value = originalEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const ids = (orgId: string, driveId: string) => [
  { key: "AGENT_FS_DEFAULT_ORG_ID", value: orgId },
  { key: "AGENT_FS_DEFAULT_DRIVE_ID", value: driveId },
];

/** The prompt one task gets: its ids are read right before the build, as in the runner. */
async function taskPrompt(repoId?: string): Promise<string> {
  const args: BasePromptArgs = {
    role: "worker",
    agentId: AGENT_ID,
    traits: { hasMcp: true, hasLocalEnvironment: true },
    agentFsDrive: await fetchAgentFsDrive(apiUrl, "key", AGENT_ID, repoId),
  };
  return getBasePrompt(args);
}

describe("file-link ids across consecutive tasks", () => {
  test("a changed drive and a cleared drive reach the next task's prompt", async () => {
    rows = ids("org-1", "drive-1");
    expect(await taskPrompt("repo-1")).toContain("/file/~/org-1/drive-1/<path>");
    expect(requestedRepoId).toBe("repo-1");

    rows = ids("org-1", "drive-2");
    const changed = await taskPrompt();
    expect(changed).toContain("/file/~/org-1/drive-2/<path>");
    expect(changed).not.toContain("drive-1");

    rows = [];
    const cleared = await taskPrompt();
    expect(cleared).toContain("/file/~/<org>/<drive>/<path>");
    expect(cleared).not.toContain("org-1");
  });

  test("a cleared row falls back to the container env, a blank row is no id", async () => {
    process.env.AGENT_FS_DEFAULT_ORG_ID = "org-boot";
    process.env.AGENT_FS_DEFAULT_DRIVE_ID = "drive-boot";
    expect(await fetchAgentFsDrive(apiUrl, "key", AGENT_ID)).toEqual({
      orgId: "org-boot",
      driveId: "drive-boot",
    });
    rows = ids(" ", "drive-1");
    expect(await fetchAgentFsDrive(apiUrl, "key", AGENT_ID)).toEqual({
      orgId: undefined,
      driveId: "drive-1",
    });
  });

  test("the task's ids win over stale process.env ids", async () => {
    process.env.AGENT_FS_DEFAULT_ORG_ID = "org-stale";
    process.env.AGENT_FS_DEFAULT_DRIVE_ID = "drive-stale";
    const prompt = await getBasePrompt({
      role: "worker",
      agentId: AGENT_ID,
      traits: { hasMcp: true, hasLocalEnvironment: true },
      agentFsDrive: {},
    });
    expect(prompt).toContain("/file/~/<org>/<drive>/<path>");
    expect(prompt).not.toContain("stale");
  });

  test("an unreachable API keeps the container env", async () => {
    process.env.AGENT_FS_DEFAULT_ORG_ID = "org-boot";
    expect(await fetchAgentFsDrive("http://127.0.0.1:1", "key", AGENT_ID)).toEqual({
      orgId: "org-boot",
      driveId: undefined,
    });
  });
});

// The entrypoint's real config fetch and export, from `# BEGIN swarm_config_env`
// to the end of the fetch, run against this test's /api/config/resolved.
const entrypoint = readFileSync("docker-entrypoint.sh", "utf8");
const bootBlock = entrypoint.slice(
  entrypoint.indexOf("# BEGIN swarm_config_env"),
  entrypoint.indexOf("# ---- End swarm config fetch ----"),
);

/** Boot the entrypoint's export with `deploymentEnv`, then load its env as the runner's. */
async function bootWorker(deploymentEnv: Record<string, string>) {
  const result = await runChild(["bash", "-c", `${bootBlock}\necho __ENV__\nenv`], {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      AGENT_ID,
      API_KEY: "key",
      MCP_URL: apiUrl,
      ...deploymentEnv,
    },
    timeoutMs: CHILD_PROCESS_TEST_BUDGET_MS,
  });
  expectChildOk(result, "entrypoint config export");
  const env = result.stdout.slice(result.stdout.indexOf("__ENV__"));
  for (const line of env.split("\n")) {
    const key = line.slice(0, line.indexOf("="));
    if ((ENV_KEYS as readonly string[]).includes(key)) {
      process.env[key] = line.slice(line.indexOf("=") + 1);
    }
  }
}

/** The agent-fs id names in a task's harness env, built as `{ ...process.env, ...config.env }`. */
async function childEnvIdKeys(): Promise<string[]> {
  const { env } = await fetchResolvedEnv(apiUrl, "key", AGENT_ID);
  return Object.keys({ ...process.env, ...env }).filter(
    (key) => key.includes("AGENT_FS_DEFAULT_") || key.startsWith("SWARM_DEPLOYMENT_"),
  );
}

describe("a drive row deleted after boot", () => {
  test("falls back to the deployment ids, never to the boot copy of the row", async () => {
    rows = ids("org-row", "drive-row");
    await bootWorker({
      AGENT_FS_DEFAULT_ORG_ID: "org-deploy",
      AGENT_FS_DEFAULT_DRIVE_ID: "drive-deploy",
    });
    // The boot export overwrote the deployment value in the runner's env.
    expect(process.env.AGENT_FS_DEFAULT_ORG_ID).toBe("org-row");
    expect(await taskPrompt()).toContain("/file/~/org-row/drive-row/<path>");

    rows = [];
    const prompt = await taskPrompt();
    expect(prompt).toContain("/file/~/org-deploy/drive-deploy/<path>");
    expect(prompt).not.toContain("org-row");
    // The fallback stays private to the runner.
    expect((await childEnvIdKeys()).filter((key) => key.startsWith("SWARM_DEPLOYMENT_"))).toEqual(
      [],
    );
  });

  test("with no deployment ids, the prompt shows no ids", async () => {
    rows = ids("org-row", "drive-row");
    await bootWorker({});
    expect(process.env.AGENT_FS_DEFAULT_DRIVE_ID).toBe("drive-row");

    rows = [];
    const prompt = await taskPrompt();
    expect(prompt).toContain("/file/~/<org>/<drive>/<path>");
    expect(prompt).not.toContain("drive-row");
  });
});

describe("exportToEnv=false", () => {
  test("keeps the ids out of the prompt, container value included", async () => {
    process.env.AGENT_FS_DEFAULT_ORG_ID = "org-container";
    process.env.AGENT_FS_DEFAULT_DRIVE_ID = "drive-container";
    rows = ids("org-row", "drive-row").map((row) => ({ ...row, exportToEnv: false }));
    const prompt = await taskPrompt();
    expect(prompt).toContain("/file/~/<org>/<drive>/<path>");
    expect(prompt).not.toContain("org-row");
    expect(prompt).not.toContain("drive-container");
  });

  test("keeps the ids out of the child env, deployment names included", async () => {
    rows = ids("org-row", "drive-row").map((row) => ({ ...row, exportToEnv: false }));
    await bootWorker({
      AGENT_FS_DEFAULT_ORG_ID: "org-deploy",
      AGENT_FS_DEFAULT_DRIVE_ID: "drive-deploy",
    });
    // The startup script runs on the boot env, before the runner starts.
    expect(
      Object.keys(process.env).filter((key) => key.startsWith("SWARM_DEPLOYMENT_AGENT")),
    ).toEqual([]);
    expect(await taskPrompt()).toContain("/file/~/<org>/<drive>/<path>");
    expect(await childEnvIdKeys()).toEqual([]);
  });
});
