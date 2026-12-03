import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENV_EXPORT_RESTRICTED_KEYS } from "../utils/config-env-export";
import { CHILD_PROCESS_TEST_BUDGET_MS, expectChildOk, runChild } from "./test-proc";

/**
 * A Helm pool pod reads the same auth Secret as the API (envFrom in
 * pool-statefulset.yaml), so API-only keys reach the worker container env.
 * This runs the worker entrypoint's boot prefix (everything before the API
 * readiness gate) and its swarm_config_env block against an
 * /api/config/resolved reply with no rows for those keys, then reads the env
 * the runner and harness inherit.
 */

const entrypoint = readFileSync("docker-entrypoint.sh", "utf8");
const bootPrefix = entrypoint.slice(0, entrypoint.indexOf("# ─── API readiness gate"));
const configBlock = entrypoint.slice(
  entrypoint.indexOf("# BEGIN swarm_config_env"),
  entrypoint.indexOf("# END swarm_config_env"),
);

// Dummy values only.
const API_ONLY = {
  SECRETS_ENCRYPTION_KEY: "dummy-encryption-key",
  SLACK_SIGNING_SECRET: "dummy-signing",
  SLACK_APP_TOKEN: "xapp-dummy",
  GITHUB_WEBHOOK_SECRET: "dummy-webhook",
};
const SHARED = { API_KEY: "dummy-api-key", GITHUB_TOKEN: "dummy-gh" };

async function workerEnv(containerEnv: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "entrypoint-api-only-"));
  try {
    const fixture = join(dir, "config.json");
    writeFileSync(
      fixture,
      JSON.stringify({
        configs: [
          { key: "VERCEL_TOKEN", value: "row", isSecret: true, exportToEnv: false },
          { key: "OTHER", value: "row-other", isSecret: false, exportToEnv: true },
        ],
      }),
    );
    const script = `${bootPrefix}
${configBlock}
swarm_config_env_lines "$1" > "$1.env"
set -a; . "$1.env"; set +a
for withheld_key in $(swarm_config_withheld_keys "$1"); do unset "$withheld_key"; done
env
`;
    const result = await runChild(["bash", "-c", script, "bash", fixture], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...containerEnv },
      timeoutMs: CHILD_PROCESS_TEST_BUDGET_MS,
    });
    expectChildOk(result, "entrypoint boot env");
    return Object.fromEntries(
      result.stdout
        .split("\n")
        .filter((line) => line.includes("="))
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("worker entrypoint env: API-only keys from a shared Secret", () => {
  test("control: shared keys survive, withheld rows and their container copies are dropped", async () => {
    const env = await workerEnv({ ...SHARED, VERCEL_TOKEN: "container" });
    expect(env.API_KEY).toBe(SHARED.API_KEY);
    expect(env.GITHUB_TOKEN).toBe(SHARED.GITHUB_TOKEN);
    expect(env.OTHER).toBe("row-other");
    expect("VERCEL_TOKEN" in env).toBe(false);
  });

  test("API-only keys never reach the worker process env", async () => {
    const env = await workerEnv({ ...SHARED, ...API_ONLY });
    expect(env.API_KEY).toBe(SHARED.API_KEY);
    for (const key of Object.keys(API_ONLY)) {
      expect({ key, present: key in env }).toEqual({ key, present: false });
    }
  });

  test("every restricted key is dropped", async () => {
    const restricted = Object.fromEntries([...ENV_EXPORT_RESTRICTED_KEYS].map((key) => [key, "x"]));
    const env = await workerEnv({ ...SHARED, ...restricted });
    expect([...ENV_EXPORT_RESTRICTED_KEYS].filter((key) => key in env)).toEqual([]);
  });
});
