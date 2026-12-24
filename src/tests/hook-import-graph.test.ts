import { afterAll, beforeAll, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { CHILD_PROCESS_TEST_BUDGET_MS, expectChildOk, runChild } from "./test-proc";

/**
 * The worker image runs PreToolUse and PostToolUse from a split bundle of
 * `src/hooks/hook.ts`, twice per tool call. Start-up time is what the entry
 * chunk and its static imports cost, so this holds that set small. A module that
 * only one event needs belongs behind `await import(...)` in the hook.
 */

const root = `${import.meta.dir}/../..`;
const out = `/tmp/hook-import-graph-${crypto.randomUUID()}`;

// About 265 KB today; most of it is the secret scrubber's rules.
const MAX_STATIC_BYTES = 350_000;
const HEAVY = [
  "node_modules/zod/",
  "node_modules/@earendil-works/",
  "node_modules/@anthropic-ai/",
  "node_modules/openai/",
  "node_modules/@google/",
  "node_modules/@aws-sdk/",
  "src/be/",
  "src/types.ts",
  "src/commands/",
];

type Output = {
  bytes: number;
  entryPoint?: string;
  inputs: Record<string, unknown>;
  imports: Array<{ path: string; kind: string }>;
};

beforeAll(async () => {
  // Same flags as the hook build in Dockerfile.worker.
  expectChildOk(
    await runChild(
      [
        process.execPath,
        "build",
        "./src/hooks/hook.ts",
        "--target=bun",
        "--splitting",
        `--outdir=${out}`,
        `--metafile=${out}/meta.json`,
      ],
      { cwd: root, env: process.env },
    ),
    "hook bundle build",
  );
}, CHILD_PROCESS_TEST_BUDGET_MS);

afterAll(async () => {
  await rm(out, { recursive: true, force: true });
});

test("the slim hook loads no heavy module before it knows the event", async () => {
  const { outputs } = (await Bun.file(`${out}/meta.json`).json()) as {
    outputs: Record<string, Output>;
  };
  const entry = Object.keys(outputs).find((key) => outputs[key]!.entryPoint?.endsWith("hook.ts"));
  expect(entry).toBeDefined();

  const loaded = new Set([entry!]);
  for (const key of loaded) {
    for (const imported of outputs[key]!.imports) {
      if (imported.kind === "import-statement" && outputs[imported.path]) loaded.add(imported.path);
    }
  }
  const inputs = [...loaded].flatMap((key) => Object.keys(outputs[key]!.inputs));
  const bytes = [...loaded].reduce((total, key) => total + outputs[key]!.bytes, 0);

  expect(inputs.filter((input) => HEAVY.some((heavy) => input.includes(heavy)))).toEqual([]);
  expect(bytes).toBeLessThan(MAX_STATIC_BYTES);
});

test(
  "the built bundle still denies a cancelled task's tool call",
  async () => {
    const dir = `${out}/run`;
    const taskId = crypto.randomUUID();
    const agentId = crypto.randomUUID();
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/me") return Response.json({ id: agentId, isLead: false, status: "busy" });
        if (path === "/cancelled-tasks") return Response.json({ cancelled: [{ id: taskId }] });
        return Response.json({});
      },
    });
    try {
      await Bun.write(
        `${dir}/.mcp.json`,
        JSON.stringify({
          mcpServers: {
            "agent-swarm": {
              url: `http://localhost:${server.port}/mcp`,
              headers: { Authorization: "Bearer test-hook-key", "X-Agent-ID": agentId },
            },
          },
        }),
      );
      await Bun.write(`${dir}/task.json`, JSON.stringify({ taskId, agentId }));
      const result = await runChild([process.execPath, `${out}/hook.js`], {
        cwd: dir,
        env: {
          ...process.env,
          HOME: dir,
          CLAUDE_PROJECT_DIR: dir,
          HOOK_WORKSPACE_DIR: dir,
          SWARM_WORKSPACE_DIR: dir,
          TASK_FILE: `${dir}/task.json`,
        },
        stdin: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Read", cwd: dir }),
      });
      expectChildOk(result, "slim hook");
      expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
    } finally {
      server.stop(true);
    }
  },
  CHILD_PROCESS_TEST_BUDGET_MS,
);
