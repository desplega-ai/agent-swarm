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
 * the `post_llm` hook from the session's hooks.toml, answers, runs it again for the answer, then
 * waits for the file `end`. With `post_agent` in that file it runs that hook before the turn ends
 * and writes what the hook handed over to `received-at-end`. Hooks run as in Vibe 3.2.9: payload
 * on stdin; a deny becomes a user message, a record in the session's journal and a hook notice.
 */
const VIBE_STUB = `#!/usr/bin/env bun
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
const home = process.env.VIBE_HOME;
const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
const chunk = (sessionUpdate, messageId, text) =>
  send({ method: "session/update", params: { sessionId: "stub", update: { sessionUpdate, messageId, content: { type: "text", text } } } });
const file = async (name) => { while (!existsSync(name)) await Bun.sleep(50); };
const transcript = home + "/session";
async function runHook(type) {
  const hook = Bun.TOML.parse(readFileSync(home + "/hooks.toml", "utf8")).hooks.find((h) => h.type === type);
  const payload = JSON.stringify({ hook_event_name: type, turn_id: "turn-1", parent_session_id: null, transcript_path: transcript });
  const run = Bun.spawn(["sh", "-c", hook.command], { stdin: new Blob([payload]), stdout: "pipe" });
  const output = await new Response(run.stdout).text();
  if (!output) return "";
  const decision = JSON.parse(output);
  mkdirSync(transcript + "/journal", { recursive: true });
  appendFileSync(transcript + "/journal/1.jsonl", JSON.stringify({ type: "retry", feedback: [{ text: decision.reason }] }) + "\\n");
  chunk("agent_thought_chunk", "hook-notice-1", "[" + hook.name + "] " + decision.system_message);
  return decision.reason;
}
async function turn() {
  chunk("agent_message_chunk", "assistant-1", "draft");
  writeFileSync("vibe-home", home);
  await file("go");
  writeFileSync("received", await runHook("post_llm"));
  chunk("agent_message_chunk", "assistant-2", "answer");
  await runHook("post_llm");
  await file("end");
  if (readFileSync("end", "utf8") === "post_agent") writeFileSync("received-at-end", await runHook("post_agent"));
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
 * waits when the turn ends becomes a follow-up task. When the agent completes its task with a
 * message waiting, the follow-up gets the message and the session that is still running does not.
 */
export const workerVibeSteering: Scenario = {
  name: "worker-vibe-steering",
  order: 706,
  async run(ctx) {
    const root = `/tmp/e2e-vibe-steering-${ctx.nonce}`;
    const dir = `${root}/task`;
    const doneDir = `${root}/done`;
    const home = `${root}/home`;
    const log = `${root}/worker.log`;
    await Bun.$`mkdir -p ${dir} ${doneDir} ${home}/workspace`.quiet();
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
        // The runner must not abort the session of the completed task before its last hook runs.
        RUNNER_TASK_RECONCILE_INTERVAL_MS: "600000",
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
    /** Waits for the session in `cwd`, then returns a wait for `count` messages in its inbox. */
    const sessionInbox = async (cwd: string) => {
      const homeFile = Bun.file(`${cwd}/vibe-home`);
      expect(await pollUntil(() => homeFile.exists(), 60_000), "the vibe session did not start");
      const inbox = `${(await homeFile.text()).trim()}/swarm-steering`;
      return (count: number) =>
        pollUntil(
          async () => readdirSync(inbox).filter((name) => name.endsWith(".json")).length === count,
          30_000,
        );
    };
    let taskId = "";
    let promoted = "";
    let doneId = "";
    let doneFollowUp = "";
    try {
      taskId = await createAssignedTask(ctx, agentId, `vibe steering ${ctx.nonce}`, { dir });
      const waiting = await sessionInbox(dir);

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

      // The agent completes its task while a message waits; only then does the turn end.
      await cancelQuietly(ctx, promoted);
      await Bun.write(`${doneDir}/go`, "");
      doneId = await createAssignedTask(ctx, agentId, `vibe done ${ctx.nonce}`, { dir: doneDir });
      const doneWaiting = await sessionInbox(doneDir);
      expect(
        await pollUntil(() => Bun.file(`${doneDir}/received`).exists(), 30_000),
        "the first hook run did not finish",
      );
      const last = await steer(doneId, `last ${ctx.nonce}`);
      expect(await doneWaiting(1), "the last message did not reach the session's inbox");
      await withMcp(ctx, agentId, (mcp) =>
        expectToolOk(mcp, "store-progress", {
          taskId: doneId,
          status: "completed",
          output: "done",
        }),
      );
      doneFollowUp = row(last)?.promoted_task_id ?? "";
      expect(doneFollowUp !== "", `completion did not promote: ${JSON.stringify(row(last))}`);
      await Bun.write(`${doneDir}/end`, "post_agent");
      const atEnd = Bun.file(`${doneDir}/received-at-end`);
      expect(await pollUntil(() => atEnd.exists(), 30_000), "the post_agent hook did not run");
      expect((await atEnd.text()) === "", `the session got it too: ${await atEnd.text()}`);
      const followUps = ctx.db.query<{ id: string }>(
        sql`SELECT id FROM agent_tasks WHERE "parentTaskId" = ${doneId}`,
      );
      expect(
        followUps.length === 1 && row(last)?.promoted_task_id === doneFollowUp,
        `the message has ${followUps.length} follow-ups: ${JSON.stringify(row(last))}`,
      );
    } catch (error) {
      ctx.log(`Last lines of ${log}:\n${await tailLog(log, 40)}`);
      throw error;
    } finally {
      worker.kill("SIGTERM");
      await Promise.race([worker.exited, Bun.sleep(10_000)]);
      if (worker.exitCode === null) worker.kill("SIGKILL");
      for (const id of [taskId, promoted, doneId, doneFollowUp])
        if (id) await cancelQuietly(ctx, id);
      await Bun.$`rm -rf ${root}`.quiet().catch(() => {});
    }
  },
};
