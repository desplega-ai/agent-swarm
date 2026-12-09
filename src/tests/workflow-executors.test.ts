import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { unlink } from "node:fs/promises";
import * as db from "../be/db";
import { closeDb, initDb } from "../be/db";

// Mock slack/app to avoid dynamic import issues in parallel test execution
mock.module("../slack/app", () => ({
  getSlackApp: () => null,
}));

import type { ExecutorMeta } from "../types";
import { startWorkflowExecution } from "../workflows/engine";
import { InProcessEventBus } from "../workflows/event-bus";
import type { ExecutorDependencies, ExecutorInput } from "../workflows/executors/base";
import { CodeMatchExecutor } from "../workflows/executors/code-match";
import { NotifyExecutor } from "../workflows/executors/notify";
import { PropertyMatchExecutor } from "../workflows/executors/property-match";
import { RawLlmExecutor } from "../workflows/executors/raw-llm";
import { createExecutorRegistry, ExecutorRegistry } from "../workflows/executors/registry";
import { ScriptExecutor } from "../workflows/executors/script";
import { ValidateExecutor } from "../workflows/executors/validate";
import { REDACTED_SECRET_VALUE } from "../workflows/input";
import { interpolate } from "../workflows/template";
import { SKIP_SANDBOX_SPAWN_TESTS } from "./sandbox-spawn-test-helpers";
import { CHILD_PROCESS_TEST_BUDGET_MS } from "./test-proc";

const skip = test.skipIf(SKIP_SANDBOX_SPAWN_TESTS);

const TEST_DB_PATH = "./test-workflow-executors.sqlite";

// ─── Mock Dependencies ───────────────────────────────────────

const postedMessages: { channelId: string; content: string }[] = [];

const mockDeps: ExecutorDependencies = {
  db: {
    postMessage: (channelId: string, _agentId: string | null, content: string) => {
      const msg = { id: `msg-${Date.now()}`, channelId, content };
      postedMessages.push({ channelId, content });
      return msg;
    },
  } as unknown as typeof import("../be/db"),
  eventBus: { emit: () => {}, on: () => {}, off: () => {} },
  interpolate: (template: string, ctx: Record<string, unknown>) => {
    return template.replace(/\{\{([^}]+)\}\}/g, (_match, path: string) => {
      const keys = path.trim().split(".");
      let value: unknown = ctx;
      for (const key of keys) {
        if (value == null || typeof value !== "object") return "";
        value = (value as Record<string, unknown>)[key];
      }
      if (value == null) return "";
      return typeof value === "object" ? JSON.stringify(value) : String(value);
    });
  },
};

const mockMeta: ExecutorMeta = {
  runId: "00000000-0000-0000-0000-000000000001",
  stepId: "00000000-0000-0000-0000-000000000002",
  nodeId: "test-node",
  workflowId: "00000000-0000-0000-0000-000000000003",
  dryRun: false,
};

function input(
  config: Record<string, unknown>,
  context: Record<string, unknown> = {},
): ExecutorInput {
  return { config, context, meta: mockMeta };
}

// ─── Setup / Teardown ────────────────────────────────────────

beforeAll(async () => {
  try {
    await unlink(TEST_DB_PATH);
  } catch {
    // File doesn't exist
  }
  initDb(TEST_DB_PATH);
});

afterAll(async () => {
  closeDb();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      await unlink(`${TEST_DB_PATH}${suffix}`);
    } catch {
      // File may not exist
    }
  }
});

// ─── PropertyMatch Executor ──────────────────────────────────

describe("PropertyMatchExecutor", () => {
  const executor = new PropertyMatchExecutor(mockDeps);

  test("returns true port when all conditions pass (mode=all)", async () => {
    const result = await executor.run(
      input(
        {
          conditions: [
            { field: "a", op: "eq", value: 1 },
            { field: "b", op: "gt", value: 0 },
          ],
        },
        { a: 1, b: 5 },
      ),
    );
    expect(result.status).toBe("success");
    expect(result.nextPort).toBe("true");
    const out = result.output as { passed: boolean };
    expect(out.passed).toBe(true);
  });

  test("returns false port when one condition fails (mode=all)", async () => {
    const result = await executor.run(
      input(
        {
          conditions: [
            { field: "a", op: "eq", value: 1 },
            { field: "b", op: "eq", value: 999 },
          ],
        },
        { a: 1, b: 5 },
      ),
    );
    expect(result.nextPort).toBe("false");
  });

  test("returns true port when one condition passes (mode=any)", async () => {
    const result = await executor.run(
      input(
        {
          conditions: [
            { field: "a", op: "eq", value: 999 },
            { field: "b", op: "eq", value: 5 },
          ],
          mode: "any",
        },
        { a: 1, b: 5 },
      ),
    );
    expect(result.nextPort).toBe("true");
  });

  test("resolves nested dot-path fields", async () => {
    const result = await executor.run(
      input(
        { conditions: [{ field: "data.nested.value", op: "eq", value: "hello" }] },
        { data: { nested: { value: "hello" } } },
      ),
    );
    expect(result.nextPort).toBe("true");
  });

  test("contains operator works on strings", async () => {
    const result = await executor.run(
      input(
        { conditions: [{ field: "msg", op: "contains", value: "world" }] },
        { msg: "hello world" },
      ),
    );
    expect(result.nextPort).toBe("true");
  });

  test("exists operator returns true for defined value", async () => {
    const result = await executor.run(
      input({ conditions: [{ field: "x", op: "exists" }] }, { x: 0 }),
    );
    expect(result.nextPort).toBe("true");
  });

  test("exists operator returns false for undefined value", async () => {
    const result = await executor.run(
      input({ conditions: [{ field: "missing", op: "exists" }] }, {}),
    );
    expect(result.nextPort).toBe("false");
  });
});

// ─── CodeMatch Executor ──────────────────────────────────────

describe("CodeMatchExecutor", () => {
  const executor = new CodeMatchExecutor(mockDeps);

  test("executes code and returns port", async () => {
    const result = await executor.run(
      input(
        { code: "(input) => input.value > 10 ? 'high' : 'low'", outputPorts: ["high", "low"] },
        { value: 42 },
      ),
    );
    expect(result.status).toBe("success");
    expect(result.nextPort).toBe("high");
    const out = result.output as { port: string };
    expect(out.port).toBe("high");
  });

  test("maps boolean result to true/false port", async () => {
    const result = await executor.run(
      input({ code: "(input) => input.x === 1", outputPorts: ["true", "false"] }, { x: 1 }),
    );
    expect(result.nextPort).toBe("true");
  });

  test("fails when returned port not in outputPorts", async () => {
    const result = await executor.run(
      input({ code: "(input) => 'unknown'", outputPorts: ["a", "b"] }, {}),
    );
    expect(result.status).toBe("failed");
    expect(result.error).toContain("not in outputPorts");
  });

  test("fails on code execution error", async () => {
    const result = await executor.run(
      input({ code: "(input) => { throw new Error('boom') }", outputPorts: ["a"] }, {}),
    );
    expect(result.status).toBe("failed");
    expect(result.error).toContain("boom");
  });

  test("sandboxes dangerous globals: process is undefined", async () => {
    const result = await executor.run(
      input(
        {
          code: "(input) => typeof process === 'undefined' ? 'safe' : 'unsafe'",
          outputPorts: ["safe", "unsafe"],
        },
        {},
      ),
    );
    expect(result.nextPort).toBe("safe");
  });

  test("sandboxes dangerous globals: fetch is undefined", async () => {
    const result = await executor.run(
      input(
        {
          code: "(input) => typeof fetch === 'undefined' ? 'safe' : 'unsafe'",
          outputPorts: ["safe", "unsafe"],
        },
        {},
      ),
    );
    expect(result.nextPort).toBe("safe");
  });
});

// ─── Notify Executor ─────────────────────────────────────────

describe("NotifyExecutor", () => {
  const executor = new NotifyExecutor(mockDeps);

  test("swarm channel posts message when target is set", async () => {
    postedMessages.length = 0;
    const result = await executor.run(
      input({ channel: "swarm", target: "channel-1", template: "Hello {{who}}" }, { who: "world" }),
    );
    expect(result.status).toBe("success");
    const out = result.output as { sent: boolean; message: string };
    expect(out.sent).toBe(true);
    expect(out.message).toBe("Hello world");
    expect(postedMessages).toHaveLength(1);
    expect(postedMessages[0].channelId).toBe("channel-1");
  });
});

// ─── RawLlm Executor ────────────────────────────────────────

describe("RawLlmExecutor", () => {
  const executor = new RawLlmExecutor(mockDeps);

  // LLM integration tests — behavior depends on whether OPENROUTER_API_KEY is set
  test("handles LLM call (success or fallback)", async () => {
    const result = await executor.run(input({ prompt: "Say hello", fallbackPort: "error" }, {}));
    // Either the LLM call succeeds or falls back
    expect(result.status).toBe("success");
    if (result.nextPort === "error") {
      // Fallback path — LLM call failed (no API key or network error)
      expect(result.error).toContain("fallback");
    } else {
      // Success path — LLM returned a result
      const out = result.output as { result: unknown; model: string };
      expect(out.model).toBeDefined();
      expect(out.result).toBeDefined();
    }
  });

  test("handles LLM call without fallback (success or failure)", async () => {
    const result = await executor.run(input({ prompt: "Say hello" }, {}));
    // Either the LLM call succeeds or fails
    if (result.status === "failed") {
      expect(result.error).toContain("LLM call failed");
    } else {
      expect(result.status).toBe("success");
      const out = result.output as { result: unknown; model: string };
      expect(out.result).toBeDefined();
    }
  });
});

// ─── Script Executor ─────────────────────────────────────────

describe("ScriptExecutor", () => {
  const executor = new ScriptExecutor(mockDeps);

  test.each([
    "PATH",
    "pwd",
  ])("config schema rejects overriding reserved env variable %s", (name) => {
    expect(
      executor.configSchema.safeParse({
        runtime: "bash",
        script: "true",
        env: { [name]: "override" },
      }).success,
    ).toBe(false);
  });

  test.each([
    "LD_PRELOAD",
    "LD_FUTURE_HOOK",
    "DYLD_INSERT_LIBRARIES",
    "DYLD_FUTURE_HOOK",
    "ld_preload",
    "DyLd_Insert_Libraries",
    "GCONV_PATH",
    "BASH_ENV",
    "BASH_FUTURE_OPTION",
    "ENV",
    "SHELLOPTS",
    "IFS",
    "PS4",
  ])("config schema rejects loader and shell control variable %s", (name) => {
    expect(
      executor.configSchema.safeParse({
        runtime: "python",
        script: "pass",
        env: { [name]: "value" },
      }).success,
    ).toBe(false);
  });

  test.each([
    "bash",
  ])("%s rejects loader variables before trying to start a process", async (runtime) => {
    const result = await executor.run(
      input({
        runtime,
        script: "",
        cwd: `${process.env.TMPDIR ?? "/tmp"}/missing-script-cwd-${crypto.randomUUID()}`,
        env: { LD_PRELOAD: "example-reserved-secret-value" },
      }),
    );
    expect(result.status).toBe("failed");
    expect(result.error).toContain("Input validation failed");
    expect(result.error).toContain("reserved script environment variable");
    expect(result.error).not.toContain("example-reserved-secret-value");
    expect(result.output).toBeUndefined();
  });

  test.each(["BAD=NAME", "BAD\u0000NAME"])("config schema rejects invalid env name %j", (name) => {
    expect(
      executor.configSchema.safeParse({
        runtime: "bash",
        script: "true",
        env: { [name]: "value" },
      }).success,
    ).toBe(false);
  });

  test.each([42, "before\u0000after"])("config schema rejects invalid env value %j", (value) => {
    expect(
      executor.configSchema.safeParse({
        runtime: "bash",
        script: "true",
        env: { CUSTOM_SETTING: value },
      }).success,
    ).toBe(false);
  });

  for (const [runtime, script] of [
    ["bash", 'printf \'[%s][%s][%s]\' "$CUSTOM_SETTING" "$EMPTY" "$0"'],
    [
      "python",
      'import os, sys; print("[" + os.environ["CUSTOM_SETTING"] + "][" + os.environ["EMPTY"] + "][" + sys.argv[1] + "]")',
    ],
    [
      "ts",
      'console.log("[" + process.env.CUSTOM_SETTING + "][" + process.env.EMPTY + "][" + Bun.argv[1] + "]")',
    ],
  ]) {
    skip(
      `${runtime} receives custom env values verbatim without changing positional args`,
      async () => {
        const result = await executor.run(
          input({
            runtime,
            script,
            args: ["ordinary-arg"],
            env: { CUSTOM_SETTING: "quotes'\" $HOME $(printf injected)\nsecond line", EMPTY: "" },
          }),
        );
        expect(result.status).toBe("success");
        expect(result.output).toMatchObject({
          exitCode: 0,
          stdout: "[quotes'\" $HOME $(printf injected)\nsecond line][][ordinary-arg]",
        });
      },
      CHILD_PROCESS_TEST_BUDGET_MS,
    );
  }

  skip(
    "custom env does not inherit unrelated server secrets",
    async () => {
      const saved = process.env.WORKFLOW_ENV_UNRELATED_SECRET;
      process.env.WORKFLOW_ENV_UNRELATED_SECRET = "example-server-only-value";
      try {
        const result = await executor.run(
          input({
            runtime: "bash",
            script: 'printf \'[%s][%s]\' "$CUSTOM_SETTING" "$WORKFLOW_ENV_UNRELATED_SECRET"',
            env: { CUSTOM_SETTING: "explicit-value" },
          }),
        );
        expect(result.status).toBe("success");
        expect(result.output).toMatchObject({ stdout: "[explicit-value][]" });
      } finally {
        if (saved === undefined) delete process.env.WORKFLOW_ENV_UNRELATED_SECRET;
        else process.env.WORKFLOW_ENV_UNRELATED_SECRET = saved;
      }
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  skip(
    "workflow env interpolation delivers secrets while persisted step input stays redacted",
    async () => {
      const secretValue = "example-workflow-env-secret-value";
      const envSecretValue = "example-workflow-env-second-secret";
      const saved = process.env.WORKFLOW_ENV_TEST_TOKEN;
      process.env.WORKFLOW_ENV_TEST_TOKEN = envSecretValue;
      let workflowId: string | undefined;
      try {
        await db.upsertSwarmConfig({
          scope: "global",
          key: "WORKFLOW_ENV_TEST_SECRET",
          value: secretValue,
          isSecret: true,
        });
        const workflow = await db.createWorkflow({
          name: `script-env-${crypto.randomUUID()}`,
          input: {
            apiKey: "secret.WORKFLOW_ENV_TEST_SECRET",
            // biome-ignore lint/suspicious/noTemplateCurlyInString: workflow env reference
            gitlabToken: "${WORKFLOW_ENV_TEST_TOKEN}",
            projectId: "42",
          },
          definition: {
            nodes: [
              {
                id: "check-env",
                type: "script",
                config: {
                  runtime: "python",
                  env: {
                    CUSTOM_CREDENTIAL: "{{input.apiKey}}",
                    GITLAB_TOKEN: "{{input.gitlabToken}}",
                    PROJECT_ID: "project-{{input.projectId}}",
                  },
                  script:
                    'import hashlib, os; print(hashlib.sha256("|".join(os.environ[k] for k in ["CUSTOM_CREDENTIAL", "GITLAB_TOKEN", "PROJECT_ID"]).encode()).hexdigest())',
                },
              },
            ],
          },
        });
        workflowId = workflow.id;
        const registry = new ExecutorRegistry();
        registry.register(
          new ScriptExecutor({
            db,
            eventBus: new InProcessEventBus(),
            interpolate: (template, ctx) => interpolate(template, ctx).result,
          }),
        );

        const runId = await startWorkflowExecution(workflow, {}, registry);
        const steps = await db.getWorkflowRunStepsByRunId(runId);
        expect(steps).toHaveLength(1);
        expect(steps[0]?.status).toBe("completed");
        const expectedDigest = new Bun.CryptoHasher("sha256")
          .update(`${secretValue}|${envSecretValue}|project-42`)
          .digest("hex");
        expect(steps[0]?.output).toMatchObject({ stdout: expectedDigest });
        expect(steps[0]?.input).toMatchObject({
          input: {
            apiKey: REDACTED_SECRET_VALUE,
            gitlabToken: REDACTED_SECRET_VALUE,
            projectId: "42",
          },
        });
        expect(JSON.stringify(steps[0])).not.toContain(secretValue);
        expect(JSON.stringify(steps[0])).not.toContain(envSecretValue);
      } finally {
        if (workflowId) await db.deleteWorkflow(workflowId);
        if (saved === undefined) delete process.env.WORKFLOW_ENV_TEST_TOKEN;
        else process.env.WORKFLOW_ENV_TEST_TOKEN = saved;
      }
    },
    CHILD_PROCESS_TEST_BUDGET_MS,
  );

  skip("runs bash script and captures stdout", async () => {
    const result = await executor.run(input({ runtime: "bash", script: "echo 'hello world'" }, {}));
    expect(result.status).toBe("success");
    const out = result.output as { exitCode: number; stdout: string; stderr: string };
    expect(out.exitCode).toBe(0);
    expect(out.stdout).toBe("hello world");
    expect(out.stderr).toBe("");
    expect(result.nextPort).toBe("success");
  });

  skip("marks step failed and captures stderr on non-zero exit", async () => {
    const result = await executor.run(
      input({ runtime: "bash", script: "echo err >&2; exit 1" }, {}),
    );
    expect(result.status).toBe("failed");
    expect(result.error).toBe("err");
    const out = result.output as { exitCode: number; stdout: string; stderr: string };
    expect(out.exitCode).toBe(1);
    expect(out.stderr).toBe("err");
  });

  skip("marks step failed with exit code in error when no stderr (exit 42)", async () => {
    const result = await executor.run(input({ runtime: "bash", script: "exit 42" }, {}));
    expect(result.status).toBe("failed");
    expect(result.error).toBe("Script exited with code 42");
    const out = result.output as { exitCode: number };
    expect(out?.exitCode).toBe(42);
  });

  skip("keeps raw {exitCode, stdout, stderr} when stdout is not valid JSON", async () => {
    const result = await executor.run(
      input({ runtime: "bash", script: "echo 'not-json {at all'" }, {}),
    );
    expect(result.status).toBe("success");
    const out = result.output as { exitCode: number; stdout: string; stderr: string } & {
      parsed?: unknown;
    };
    expect(out.exitCode).toBe(0);
    expect(out.stdout).toBe("not-json {at all");
    expect(out.stderr).toBe("");
    // No parsed key merged in — only the raw three fields are present.
    expect(Object.keys(out).sort()).toEqual(["exitCode", "stderr", "stdout"]);
  });

  skip("populates structured output on timeout instead of leaving it null", async () => {
    const result = await executor.run(
      input({ runtime: "bash", script: "sleep 5", timeout: 1000 }, {}),
    );
    expect(result.status).toBe("failed");
    expect(result.error).toContain("Script timed out after 1000ms");
    const out = result.output as { exitCode: number; stdout: string; stderr: string };
    expect(out).toBeDefined();
    expect(out.exitCode).toBe(-1);
    expect(out.stdout).toBe("");
    expect(out.stderr).toContain("Script timed out after 1000ms");
  });

  skip("a timed-out script is TERMINATED, not just abandoned (Promise.race regression)", async () => {
    // A `sleep` is not bounded by the CPU ulimit, so before this fix the
    // wall-clock timeout only abandoned the promise and the child kept
    // running — long enough to finish its side effect after the step failed.
    const dir = `${process.env.TMPDIR ?? "/tmp"}/script-kill-${crypto.randomUUID()}`;
    await Bun.$`mkdir -p ${dir}`;
    const marker = `${dir}/still-alive`;
    try {
      const startedAt = Date.now();
      const result = await executor.run(
        input({ runtime: "bash", script: `sleep 6; touch ${marker}`, timeout: 1000, cwd: dir }, {}),
      );
      expect(result.status).toBe("failed");
      expect(result.error).toContain("Script timed out after 1000ms");
      // The executor must not return until the child has actually been reaped.
      expect(Date.now() - startedAt).toBeLessThan(6_000);

      // Wait past when the abandoned child would have created its marker.
      await Bun.sleep(6_500);
      expect(await Bun.file(marker).exists()).toBe(false);
    } finally {
      await Bun.$`rm -rf ${dir}`.catch(() => {});
    }
  }, 20_000);

  // ─── Sandbox regression tests (superagent.sh c27edfd7, finding b132d7c5) ──

  skip("child process never inherits the server's secrets — env is scrubbed, not passed through", async () => {
    const savedKey = process.env.AGENT_SWARM_API_KEY;
    process.env.AGENT_SWARM_API_KEY = "example-super-secret-operator-bearer";
    process.env.SOME_OTHER_SERVER_SECRET = "example-also-should-not-leak";
    try {
      const result = await executor.run(
        input(
          {
            runtime: "bash",
            script: 'printf \'[%s][%s]\' "$AGENT_SWARM_API_KEY" "$SOME_OTHER_SERVER_SECRET"',
          },
          {},
        ),
      );
      expect(result.status).toBe("success");
      const out = result.output as { stdout: string };
      // Neither var exists in the child's env at all — bash prints empty strings.
      expect(out.stdout).toBe("[][]");
    } finally {
      if (savedKey === undefined) delete process.env.AGENT_SWARM_API_KEY;
      else process.env.AGENT_SWARM_API_KEY = savedKey;
      delete process.env.SOME_OTHER_SERVER_SECRET;
    }
  });

  // macOS cannot enforce the executor's ulimit sandbox preamble (no usable
  // RLIMIT_AS); the spawned script fails before the behavior under test runs.
  // Linux CI is the enforcing environment for these paths; the skips only
  // unblock local macOS pushes now that pre-push tests are blocking (#1216).
  const spawnTestUnlessMacOS = test.skipIf(
    process.platform === "darwin" || SKIP_SANDBOX_SPAWN_TESTS,
  );

  spawnTestUnlessMacOS(
    "resource ulimits actually apply to the spawned process (not just documented)",
    async () => {
      const result = await executor.run(input({ runtime: "bash", script: "ulimit -v" }, {}));
      expect(result.status).toBe("success");
      const out = result.output as { stdout: string };
      // "unlimited" means no cap took effect; any other value is a real (finite) ulimit.
      expect(out.stdout).not.toBe("unlimited");
      expect(Number(out.stdout)).toBeGreaterThan(0);
    },
  );

  skip("no explicit cwd: runs in a scoped tmpdir, not the server's working directory", async () => {
    const result = await executor.run(input({ runtime: "bash", script: "pwd" }, {}));
    expect(result.status).toBe("success");
    const out = result.output as { stdout: string };
    expect(out.stdout).not.toBe(process.cwd());
    expect(out.stdout).toContain("workflow-script-");
  });

  // ─── Codex review follow-ups (PR #1112, review 4876200033) ──────────────

  spawnTestUnlessMacOS(
    "truncated stdout carries an explicit marker instead of silently presenting a partial result as complete (PRRT_kwDOQr3Tmc6XCRu1)",
    async () => {
      const result = await executor.run(
        input({ runtime: "bash", script: "head -c 2000000 /dev/zero | tr '\\0' 'a'" }, {}),
      );
      expect(result.status).toBe("success");
      const out = result.output as { exitCode: number; stdout: string };
      expect(out.exitCode).toBe(0);
      expect(out.stdout).toContain("…[stdout truncated]");
      // Capped at MAX_OUTPUT_BYTES (1 MiB), well short of the 2,000,000 'a's emitted.
      expect(out.stdout.length).toBeGreaterThan(1_000_000);
      expect(out.stdout.length).toBeLessThan(1_100_000);
    },
  );

  spawnTestUnlessMacOS(
    "process-group teardown closes stdout inherited by a background descendant",
    async () => {
      // The direct child prints known output, backgrounds a descendant that
      // inherits its stdout pipe, then exits. The process-group exit watcher
      // terminates that descendant, so stream draining finishes without the
      // old five-second deadline fallback.
      const result = await executor.run(
        input({ runtime: "bash", script: "printf 'kept-output'; sleep 8 & disown; exit 0" }, {}),
      );
      expect(result.status).toBe("success");
      const out = result.output as { exitCode: number; stdout: string };
      expect(out.exitCode).toBe(0);
      expect(out.stdout).toBe("kept-output");
    },
    10_000,
  );

  // ─── argv-injection regression (Codex review, PR #1112 comment 3732205426,
  // thread PRRT_kwDOQr3Tmc6XH7VS) ───────────────────────────────────────
  //
  // engine.ts's interpolateNodeConfig deliberately routes dynamic/untrusted
  // per-run values (webhook trigger.*, upstream node stdout) into `args`
  // rather than the script body, on the stated assumption that args are
  // "passed as separate argv elements (data), not spliced into source text."
  // That assumption held for bash -c and python3 -c (both stop option
  // parsing after the -c operand — confirmed empirically below) but NOT for
  // `bun -e`, which kept parsing recognized flags out of trailing argv and
  // running them: an interpolated arg literally named `--eval=<code>` was a
  // second, attacker-controlled script.

  skip("bun runtime: an arg shaped like --eval=<code> is inert data, not executed", async () => {
    const result = await executor.run(
      input(
        {
          runtime: "ts",
          script: "console.log(JSON.stringify(process.argv.slice(1)))",
          args: ["--eval=console.log('INJECTED')"],
        },
        {},
      ),
    );
    expect(result.status).toBe("success");
    const out = result.output as { exitCode: number; stdout: string };
    expect(out.exitCode).toBe(0);
    // If `--eval=...` had executed as a second script, its own console.log
    // would print "INJECTED" on its own line BEFORE the JSON.stringify line
    // below runs, making stdout two lines and JSON.parse fail outright.
    // A single clean JSON array — the literal string, unexecuted — is proof.
    expect(JSON.parse(out.stdout)).toEqual(["--eval=console.log('INJECTED')"]);
  });

  skip("bun runtime: normal args keep their previous argv indexing after the -- fix", async () => {
    const result = await executor.run(
      input(
        {
          runtime: "ts",
          script: "console.log(JSON.stringify(process.argv.slice(1)))",
          args: ["hello", "world"],
        },
        {},
      ),
    );
    expect(result.status).toBe("success");
    const out = result.output as { exitCode: number; stdout: string };
    expect(out.exitCode).toBe(0);
    expect(JSON.parse(out.stdout)).toEqual(["hello", "world"]);
  });

  skip("bash runtime: an arg shaped like --eval=<code> was already inert (documents why -- is not added)", async () => {
    // bash -c script [$0 [$1 ...]] binds the first trailing arg to $0, not to
    // an option — there is no flag-reparsing surface to close here, and
    // adding `--` would shift $0 into args[0], breaking existing workflows.
    const result = await executor.run(
      input(
        {
          runtime: "bash",
          script: 'printf \'[%s][%s]\' "$0" "$1"',
          args: ["--eval=INJECTED", "second"],
        },
        {},
      ),
    );
    expect(result.status).toBe("success");
    const out = result.output as { exitCode: number; stdout: string };
    expect(out.stdout).toBe("[--eval=INJECTED][second]");
  });
});

// ─── Validate Executor ───────────────────────────────────────

describe("ValidateExecutor", () => {
  const executor = new ValidateExecutor(mockDeps);

  test("fails when target node has no output", async () => {
    const result = await executor.run(input({ targetNodeId: "missing" }, {}));
    expect(result.status).toBe("success");
    expect(result.nextPort).toBe("fail");
    const out = result.output as { pass: boolean; reasoning: string };
    expect(out.pass).toBe(false);
    expect(out.reasoning).toContain("no output");
  });

  test("passes when target node exists and no criteria given", async () => {
    const result = await executor.run(
      input({ targetNodeId: "step1" }, { step1: { data: "something" } }),
    );
    expect(result.status).toBe("success");
    expect(result.nextPort).toBe("pass");
  });

  test("schema validation passes for matching data", async () => {
    const result = await executor.run(
      input(
        {
          targetNodeId: "step1",
          schema: {
            type: "object",
            properties: { stdout: { const: "good-data" } },
          },
        },
        { step1: { stdout: "good-data" } },
      ),
    );
    expect(result.nextPort).toBe("pass");
  });

  test("schema validation fails for non-matching data", async () => {
    const result = await executor.run(
      input(
        {
          targetNodeId: "step1",
          schema: {
            type: "object",
            properties: { stdout: { const: "good-data" } },
          },
        },
        { step1: { stdout: "bad-data" } },
      ),
    );
    expect(result.nextPort).toBe("fail");
    const out = result.output as { pass: boolean; reasoning: string };
    expect(out.pass).toBe(false);
    expect(out.reasoning).toContain("Schema validation failed");
  });
});

// ─── Registry Wiring ─────────────────────────────────────────

describe("createExecutorRegistry", () => {
  test("registers all 15 executors (10 instant + 5 async)", () => {
    const registry = createExecutorRegistry(mockDeps);
    const types = registry.types();

    expect(types).toContain("property-match");
    expect(types).toContain("code-match");
    expect(types).toContain("notify");
    expect(types).toContain("raw-llm");
    expect(types).toContain("system-one-decision");
    expect(types).toContain("system-one-extraction");
    expect(types).toContain("script");
    expect(types).toContain("swarm-script");
    expect(types).toContain("vcs");
    expect(types).toContain("validate");
    expect(types).toContain("agent-task");
    expect(types).toContain("foreach");
    expect(types).toContain("human-in-the-loop");
    expect(types).toContain("wait");
    expect(types).toContain("sub-workflow");
    expect(types).toHaveLength(15);
  });

  test("instant executors have mode instant, async executors have mode async", () => {
    const registry = createExecutorRegistry(mockDeps);
    const instantTypes = [
      "property-match",
      "code-match",
      "notify",
      "raw-llm",
      "system-one-extraction",
      "script",
      "swarm-script",
      "vcs",
      "validate",
    ];
    for (const type of instantTypes) {
      expect(registry.get(type).mode).toBe("instant");
    }
    expect(registry.get("agent-task").mode).toBe("async");
    expect(registry.get("foreach").mode).toBe("async");
    expect(registry.get("human-in-the-loop").mode).toBe("async");
    expect(registry.get("wait").mode).toBe("async");
    // Answers at once, but waits when `humanReview` sends an answer to a person.
    expect(registry.get("system-one-decision").mode).toBe("async");
  });
});
