import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { fetchAgentFsDrive } from "../commands/runner";
import { type BasePromptArgs, getBasePrompt } from "../prompts/base-prompt";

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
] as const;
const originalEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

let server: ReturnType<typeof Bun.serve>;
let apiUrl: string;
/** The config rows the next `/api/config/resolved` answers with. */
let rows: { key: string; value: string }[] = [];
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
