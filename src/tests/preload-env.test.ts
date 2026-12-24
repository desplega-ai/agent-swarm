import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHILD_PROCESS_TEST_BUDGET_MS, expectChildOk, runChild } from "./test-proc";

test(
  "preload clears inherited worker configuration before test files load",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "swarm-preload-env-"));
    const fixture = join(directory, "worker-env.test.ts");
    const keys = [
      "SLACK_RENDER_V2",
      "SLACK_STATUS_ICON_COMPLETED",
      "SLACK_FUTURE_SETTING",
      "COMB_ENABLED",
      "SYSTEM_ONE_DEFAULT_PROVIDER",
      "SYSTEM_ONE_EXTRACT_DEFAULT_PROVIDER",
      "APP_URL",
      "AGENT_FS_API_URL",
      "AGENT_FS_PROXY",
      "AGENT_FS_LIVE_URL",
      "AGENT_FS_LINK_TARGET",
      "AGENT_FS_DEFAULT_ORG_ID",
      "AGENT_FS_DEFAULT_DRIVE_ID",
      "SWARM_ORG_NAME",
      "SWARM_ORG_WEBSITE",
      "EMBEDDING_QUERY_PREFIX",
      "EMBEDDING_DOCUMENT_PREFIX",
    ];
    try {
      await Bun.write(
        fixture,
        `import { expect, test } from "bun:test";
const inherited = ${JSON.stringify(keys)}.filter(key => process.env[key] !== undefined);
test("worker defaults are cleared before module evaluation", () => {
  expect(inherited).toEqual([]);
  expect(process.env.PRELOAD_ENV_CONTROL).toBe("preserved");
  process.env.SLACK_STATUS_ICON_COMPLETED = "test-icon";
});
test("suite configuration survives between tests", () => {
  expect(process.env.SLACK_STATUS_ICON_COMPLETED).toBe("test-icon");
});
`,
      );
      const result = expectChildOk(
        await runChild([process.execPath, "test", fixture], {
          cwd: join(import.meta.dir, "../.."),
          env: {
            ...process.env,
            ...Object.fromEntries(keys.map((key) => [key, "inherited-worker-setting"])),
            PRELOAD_ENV_CONTROL: "preserved",
          },
        }),
        "test runner with inherited worker env",
      );
      expect(result.stderr).toContain("2 pass");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  CHILD_PROCESS_TEST_BUDGET_MS,
);

test(
  "preload keeps a worker's identity, API and credentials from tests and their children",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "swarm-preload-worker-"));
    const fixture = join(directory, "worker-shell.test.ts");
    const inherited = {
      AGENT_ID: "dummy-agent",
      AGENT_SWARM_TASK_ID: "dummy-task",
      API_KEY: "dummy-key",
      MCP_BASE_URL: "http://127.0.0.1:9",
      GROK_BUILD_API_KEY: "dummy-key",
      FUTURE_WORKER_SETTING: "dummy",
    };
    try {
      await Bun.write(
        fixture,
        `import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const keys = ${JSON.stringify(Object.keys(inherited))};
const probe = [process.execPath, "-e", \`console.log(JSON.stringify(\${JSON.stringify(keys)}.filter((key) => process.env[key] !== undefined)))\`];
test("the test process and every kind of child start without them", async () => {
  expect(keys.filter((key) => process.env[key] !== undefined)).toEqual([]);
  expect(await new Response(Bun.spawn(probe).stdout).json()).toEqual([]);
  expect(await new Response(Bun.spawn({ cmd: probe }).stdout).json()).toEqual([]);
  expect(JSON.parse((await promisify(execFile)(probe[0], probe.slice(1))).stdout)).toEqual([]);
  const home = (await new Response(Bun.spawn(["sh", "-c", 'echo "$HOME"']).stdout).text()).trim();
  expect(home).toEndWith("agent-swarm-test-home");
});
`,
      );
      const result = expectChildOk(
        await runChild([process.execPath, "test", fixture], {
          cwd: join(import.meta.dir, "../.."),
          env: { ...process.env, ...inherited, HOME: directory },
        }),
        "test runner in a worker shell",
      );
      expect(result.stderr).toContain("1 pass");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  CHILD_PROCESS_TEST_BUDGET_MS,
);
