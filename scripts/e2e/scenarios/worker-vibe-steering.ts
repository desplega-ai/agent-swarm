import { closeSync, openSync, readdirSync } from "node:fs";
import { sql } from "../db";
import { workerCommand } from "../harness";
import { asRecord, asString, expect, expectStatus, pollUntil } from "../http";
import type { Scenario } from "../run";
import { minimalEnv, repoRoot, tailLog } from "../sut";
import {
  cancelQuietly,
  createAssignedTask,
  expectToolOk,
  readTask,
  registerWorker,
  withMcp,
} from "./core-helpers";

/**
 * A stub `vibe-acp`: ACP over JSON lines. Its turn streams a draft, waits for the file `go`, runs
 * the `post_llm` hook from the session's hooks.toml as Vibe 3.2.9 does (payload on stdin, a deny
 * becomes a user message and a hook notice), answers, then waits for the file `end`.
 */
const VIBE_STUB = `#!/usr/bin/env bun
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const home = process.env.VIBE_HOME;
const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
const chunk = (sessionUpdate, messageId, text) =>
  send({ method: "session/update", params: { sessionId: "stub", update: { sessionUpdate, messageId, content: { type: "text", text } } } });
const file = async (name) => { while (!existsSync(name)) await Bun.sleep(50); };
async function turn() {
  chunk("agent_message_chunk", "assistant-1", "draft");
  writeFileSync("vibe-home", home);
  await file("go");
  const hook = Bun.TOML.parse(readFileSync(home + "/hooks.toml", "utf8")).hooks.find((h) => h.type === "post_llm");
  const payload = JSON.stringify({ hook_event_name: "post_llm", turn_id: "turn-1", parent_session_id: null });
  const run = Bun.spawn(["sh", "-c", hook.command], { stdin: new Blob([payload]), stdout: "pipe" });
  const decision = JSON.parse(await new Response(run.stdout).text());
  writeFileSync("received", decision.reason);
  chunk("agent_thought_chunk", "hook-notice-1", "[" + hook.name + "] " + decision.system_message);
  chunk("agent_message_chunk", "assistant-2", "answer");
  await file("end");
}
const results = {
  initialize: { protocolVersion: 1, agentCapabilities: {} },
  "session/new": { sessionId: "stub" },
  "session/prompt": { stopReason: "end_turn" },
};
for await (const line of console) {
  const { id, method } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === "session/prompt") void turn().then(() => send({ id, result: results[method] }));
  else send({ id, result: results[method] ?? {} });
}
`;

type SteerRow = { status: string; delivered_mode: string | null; promoted_task_id: string | null };

/**
 * A real worker on the vibe harness: two messages sent mid-turn reach the model together and in
 * order, count as delivered only after the model answers, and can be acknowledged; one that still
 * waits when the turn ends becomes a follow-up task.
 */
export const workerVibeSteering: Scenario = {
  name: "worker-vibe-steering",
  order: 706,
  async run(ctx) {
    const root = `/tmp/e2e-vibe-steering-${ctx.nonce}`;
    const dir = `${root}/task`;
    const home = `${root}/home`;
    const log = `${root}/worker.log`;
    await Bun.$`mkdir -p ${dir} ${home}/workspace`.quiet();
    await Bun.write(`${root}/vibe-acp`, VIBE_STUB);
    await Bun.$`chmod +x ${root}/vibe-acp`.quiet();
    const agentId = await registerWorker(ctx, "vibe-steering", { harness_provider: "vibe" });
    if (process.getuid?.() === 0 && Bun.which("gosu")) {
      await Bun.$`chown -R worker:worker ${root}`.quiet();
    }
    const output = openSync(log, "a");
    const worker = Bun.spawn(workerCommand(home), {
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
        HARNESS_PROVIDER: "vibe",
        VIBE_BINARY: `${root}/vibe-acp`,
        MISTRAL_API_KEY: "stub",
        CRED_CHECK_DISABLE: "1",
        STARTUP_SCRIPT_STRICT: "false",
        SKIP_SESSION_SUMMARY: "1",
        ANONYMIZED_TELEMETRY: "false",
      },
      stdout: output,
      stderr: output,
    });
    closeSync(output);

    const steer = async (taskId: string, message: string) => {
      const response = await ctx.api("POST", `/api/tasks/${taskId}/steer`, {
        body: { message, mode: "steer" },
      });
      expectStatus(response, [200], `steer ${message}`);
      return asString(asRecord(response.json).steeringMessageId, "steeringMessageId");
    };
    const row = (id: string) =>
      ctx.db.get<SteerRow>(
        sql`SELECT status, delivered_mode, promoted_task_id FROM task_steering_messages WHERE id = ${id}`,
      );
    let taskId = "";
    let promoted = "";
    try {
      taskId = await createAssignedTask(ctx, agentId, `vibe steering ${ctx.nonce}`, { dir });
      const homeFile = Bun.file(`${dir}/vibe-home`);
      expect(await pollUntil(() => homeFile.exists(), 60_000), "the vibe session did not start");
      const inbox = `${(await homeFile.text()).trim()}/swarm-steering`;
      const waiting = (count: number) =>
        pollUntil(
          async () => readdirSync(inbox).filter((name) => name.endsWith(".json")).length === count,
          30_000,
        );

      const first = await steer(taskId, `first ${ctx.nonce}`);
      const second = await steer(taskId, `second ${ctx.nonce}`);
      expect(await waiting(2), "the messages did not reach the session's inbox");
      expect(row(first)?.status === "pending", "a waiting message already counts as delivered");
      await Bun.write(`${dir}/go`, "");
      const delivered = await pollUntil(
        async () => [first, second].every((id) => row(id)?.status === "delivered"),
        30_000,
      );
      expect(delivered, `not delivered: ${JSON.stringify([row(first), row(second)])}`);
      expect(row(first)?.delivered_mode === "steer", "the delivered mode is not steer");
      const received = await Bun.file(`${dir}/received`).text();
      const at = [received.indexOf(`first ${ctx.nonce}`), received.indexOf(`second ${ctx.nonce}`)];
      expect(at[0]! >= 0 && at[1]! > at[0]!, `the model received: ${received}`);
      await withMcp(ctx, agentId, (mcp) =>
        expectToolOk(mcp, "accept-steer", { steeringMessageId: first }),
      );

      const late = await steer(taskId, `late ${ctx.nonce}`);
      expect(await waiting(1), "the late message did not reach the session's inbox");
      await Bun.write(`${dir}/end`, "");
      const settled = await pollUntil(async () => {
        promoted = row(late)?.promoted_task_id ?? "";
        return promoted !== "" && (await readTask(ctx, taskId)).status === "completed";
      }, 30_000);
      expect(settled, `the late message was not promoted: ${JSON.stringify(row(late))}`);
      expect(
        row(first)?.status === "handled" &&
          row(second)?.status === "delivered" &&
          !row(first)?.promoted_task_id &&
          !row(second)?.promoted_task_id,
        "a delivered message was promoted too",
      );
    } catch (error) {
      ctx.log(`Last lines of ${log}:\n${await tailLog(log, 40)}`);
      throw error;
    } finally {
      worker.kill("SIGTERM");
      await Promise.race([worker.exited, Bun.sleep(10_000)]);
      if (worker.exitCode === null) worker.kill("SIGKILL");
      for (const id of [taskId, promoted]) if (id) await cancelQuietly(ctx, id);
      await Bun.$`rm -rf ${root}`.quiet().catch(() => {});
    }
  },
};
