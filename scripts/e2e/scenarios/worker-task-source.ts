import { closeSync, openSync } from "node:fs";
import { workerCommand } from "../harness";
import { expect, pollUntil } from "../http";
import type { Scenario } from "../run";
import { minimalEnv, repoRoot, tailLog } from "../sut";
import { createAssignedTask, readTask, registerWorker } from "./core-helpers";

/**
 * Writes the source it got to its working directory, which is the `dir` of its task. It ends only
 * when the other task's session runs too, so the two tasks always share the worker process.
 */
const CLAUDE_STUB = `#!/bin/sh
for last; do :; done
[ "$last" = --version ] && exit 0
echo "$AGENT_FS_SOURCE" > source
until [ -e ../claude-1/source ] && [ -e ../claude-2/source ]; do
  [ -e source ] || exit 1
  sleep 0.1
done
echo '{"type":"result","subtype":"success","is_error":false,"result":"done","session_id":"stub"}'
`;

/** The three ACP requests of a session, over JSON lines on stdio. */
const ACP_STUB = `
await Bun.write("source", (process.env.AGENT_FS_SOURCE ?? "") + "\\n");
const results = {
  initialize: { protocolVersion: 1, agentCapabilities: {} },
  "session/new": { sessionId: "stub" },
  "session/prompt": { stopReason: "end_turn" },
};
for await (const line of console) {
  const { id, method } = JSON.parse(line);
  if (id !== undefined) console.log(JSON.stringify({ jsonrpc: "2.0", id, result: results[method] }));
}
`;

/**
 * Real workers (`agent-swarm worker`) with stub harnesses: each session gets AGENT_FS_SOURCE with
 * the id of its own task, also when one worker runs two tasks, and through the short list of
 * variables that an ACP agent gets. The agent-fs CLI sends it with each write
 * (`object-events-files` has the other half).
 */
export const workerTaskSource: Scenario = {
  name: "worker-task-source",
  order: 705,
  async run(ctx) {
    const root = `/tmp/e2e-worker-source-${ctx.nonce}`;
    const claude = `${root}/claude-stub`;
    const acp = `${root}/acp-stub.ts`;
    await Bun.$`mkdir -p ${root}/claude-1 ${root}/claude-2 ${root}/acp-1`.quiet();
    await Bun.write(claude, CLAUDE_STUB);
    await Bun.write(acp, ACP_STUB);
    await Bun.$`chmod +x ${claude}`.quiet();

    const workers: { log: string; process: Bun.Subprocess }[] = [];
    const startWorker = async (provider: string, env: Record<string, string>) => {
      const agentId = await registerWorker(ctx, `source-${provider}`, {
        harness_provider: provider,
      });
      const home = `${root}/home-${provider}`;
      await Bun.$`mkdir -p ${home}/workspace`.quiet();
      if (process.getuid?.() === 0 && Bun.which("gosu")) {
        await Bun.$`chown -R worker:worker ${root}`.quiet();
      }
      const log = `${root}/${provider}.log`;
      const output = openSync(log, "a");
      const child = Bun.spawn(workerCommand(home), {
        cwd: repoRoot,
        env: {
          ...minimalEnv(),
          HOME: home,
          SWARM_WORKSPACE_DIR: `${home}/workspace`,
          AGENT_ID: agentId,
          AGENT_ROLE: "worker",
          MCP_BASE_URL: ctx.baseUrl,
          API_KEY: ctx.apiKey,
          AGENT_SWARM_API_KEY: ctx.apiKey,
          HARNESS_PROVIDER: provider,
          STARTUP_SCRIPT_STRICT: "false",
          SKIP_SESSION_SUMMARY: "1",
          ANONYMIZED_TELEMETRY: "false",
          // A worker that a task session starts has the source of that task. Its own tasks win.
          AGENT_FS_SOURCE: "task:outer",
          ...env,
        },
        stdout: output,
        stderr: output,
      });
      closeSync(output);
      workers.push({ log, process: child });
      return agentId;
    };

    try {
      const [claudeAgent, acpAgent] = await Promise.all([
        startWorker("claude", {
          CLAUDE_BINARY: claude,
          MAX_CONCURRENT_TASKS: "2",
          // The worker checks its key at boot: the mock answers, not the real API.
          ANTHROPIC_BASE_URL: ctx.llm.origin,
          ANTHROPIC_AUTH_TOKEN: ctx.llm.apiKey,
        }),
        startWorker("acp", {
          ACP_TARGET: "custom",
          ACP_TARGET_COMMAND: "bun",
          ACP_TARGET_ARGS: JSON.stringify([acp]),
        }),
      ]);
      const start = async (agentId: string, name: string) => {
        const dir = `${root}/${name}`;
        return { name, dir, id: await createAssignedTask(ctx, agentId, `source ${name}`, { dir }) };
      };
      const tasks = await Promise.all([
        start(claudeAgent, "claude-1"),
        start(claudeAgent, "claude-2"),
        start(acpAgent, "acp-1"),
      ]);

      let states = "";
      const done = await pollUntil(async () => {
        const read = await Promise.all(tasks.map(({ id }) => readTask(ctx, id)));
        states = read.map((task, i) => `${tasks[i]!.name} ${String(task.status)}`).join(", ");
        return read.every((task) => task.status === "completed");
      }, 90_000);
      expect(done, `the tasks did not complete: ${states}`);
      for (const { name, dir, id } of tasks) {
        const source = (await Bun.file(`${dir}/source`).text()).trim();
        expect(
          source === `task:${id}`,
          `the ${name} harness got AGENT_FS_SOURCE="${source}", expected "task:${id}"`,
        );
      }
    } catch (error) {
      for (const { log } of workers) ctx.log(`Last lines of ${log}:\n${await tailLog(log, 40)}`);
      throw error;
    } finally {
      await Promise.all(
        workers.map(async ({ process: child }) => {
          child.kill("SIGTERM");
          await Promise.race([child.exited, Bun.sleep(10_000)]);
          if (child.exitCode === null) child.kill("SIGKILL");
        }),
      );
      await Bun.$`rm -rf ${root}`.quiet().catch(() => {});
    }
  },
};
