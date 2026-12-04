import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHILD_PROCESS_TEST_BUDGET_MS, runChild } from "./test-proc";

/**
 * docker-entrypoint.sh runs as root and drops to `worker` only at its final exec.
 * The image PATH starts with directories the worker owns (~/.local/bin, ~/.bun/bin),
 * so the root part of the script must not resolve commands through them, and the
 * script root runs must not be owned by the worker.
 */
const entrypoint = readFileSync("docker-entrypoint.sh", "utf8");
const dockerfile = readFileSync("Dockerfile.worker", "utf8");
// Everything the script runs before its first external command.
const head = entrypoint.slice(0, entrypoint.indexOf("# ─── API readiness gate"));
const ROOT_COMMANDS = ["tini", "gosu", "curl", "jq", "chown"];

let workerBin = "";
beforeAll(() => {
  workerBin = realpathSync(mkdtempSync(join(tmpdir(), "entrypoint-path-")));
  for (const name of ROOT_COMMANDS) {
    const stub = join(workerBin, name);
    writeFileSync(stub, "#!/bin/sh\necho planted\n");
    chmodSync(stub, 0o755);
  }
});
afterAll(() => {
  rmSync(workerBin, { recursive: true, force: true });
});

/** Run the script head with a worker-owned directory first on PATH, then `body`. */
function runHead(body: string, env: Record<string, string>) {
  return runChild(["bash", "-c", `${head}\n${body}`], {
    env: { PATH: `${workerBin}:/usr/local/bin:/usr/bin:/bin`, ...env },
    timeoutMs: CHILD_PROCESS_TEST_BUDGET_MS,
  });
}

describe("docker-entrypoint.sh root PATH", () => {
  test("control: the script head runs and a planted command is resolvable", async () => {
    const missingKey = await runHead("", {});
    expect(missingKey.exitCode).toBe(1);
    expect(missingKey.stdout).toContain("API_KEY environment variable is required");
    const plain = await runChild(["bash", "-c", "command -v tini"], {
      env: { PATH: `${workerBin}:/usr/bin:/bin` },
      timeoutMs: CHILD_PROCESS_TEST_BUDGET_MS,
    });
    expect(plain.stdout.trim()).toBe(join(workerBin, "tini"));
  });

  test("root resolves commands from system directories only", async () => {
    const script = ROOT_COMMANDS.map((name) => `echo "${name}=$(command -v ${name} || true)"`).join(
      "\n",
    );
    const result = await runHead(script, { API_KEY: "dummy" });
    expect(result.exitCode).toBe(0);
    for (const name of ROOT_COMMANDS) {
      const line = result.stdout.split("\n").find((l) => l.startsWith(`${name}=`)) ?? "";
      expect(line.startsWith(`${name}=${workerBin}`)).toBe(false);
    }
  });

  test("the final exec hands the image PATH back to the worker", async () => {
    const exec = entrypoint.match(/^exec tini .*$/m)?.[0] ?? "";
    expect(exec).not.toBe("");
    // tini and gosu stubs pass their command line through, as the real ones do after the drop.
    const stubs = realpathSync(mkdtempSync(join(tmpdir(), "entrypoint-exec-")));
    writeFileSync(join(stubs, "tini"), '#!/bin/sh\nshift\nexec "$@"\n');
    writeFileSync(join(stubs, "gosu"), '#!/bin/sh\nshift\nexec "$@"\n');
    writeFileSync(join(stubs, "bootstrap"), '#!/bin/sh\nprintf %s "$PATH"\n');
    for (const name of ["tini", "gosu", "bootstrap"]) chmodSync(join(stubs, name), 0o755);
    try {
      const imagePath = `${workerBin}:/usr/bin:/bin`;
      const result = await runChild(["bash", "-c", exec], {
        env: {
          PATH: `${stubs}:/usr/bin:/bin`,
          WORKER_PATH: imagePath,
          WORKER_BOOTSTRAP: join(stubs, "bootstrap"),
        },
        timeoutMs: CHILD_PROCESS_TEST_BUDGET_MS,
      });
      expect(result.stdout).toBe(imagePath);
    } finally {
      rmSync(stubs, { recursive: true, force: true });
    }
  });
});

describe("Dockerfile.worker entrypoint ownership", () => {
  const copies = dockerfile
    .split("\n")
    .filter((line) => /^COPY\b.*\sdocker-entrypoint\.sh\s+\/docker-entrypoint\.sh\s*$/.test(line));

  test("control: both leaf stages copy the entrypoint", () => {
    expect(copies).toHaveLength(2);
  });

  test("the root entrypoint is not owned by the worker", () => {
    for (const line of copies) expect(line).not.toContain("--chown=worker");
  });
});
