import { randomBytes } from "node:crypto";
import { type CliResult, runCli } from "../cli";
import { asRecord, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import {
  callTool,
  cancelQuietly,
  claimTask,
  createAssignedTask,
  expectToolOk,
  readTask,
  registerWorker,
  withMcp,
} from "./core-helpers";

/**
 * The real Claude Code `hook` command on PostToolUse, fed the result of a real closing call.
 * A successful `store-progress` (completed or failed) or `defer-task` on the session's own task
 * prints `{"continue": false}`, so Claude Code makes no model call after the close. The Stop
 * hook does not run after that, so the same event also does the Stop work (setup script sync,
 * session close). Every other call prints no stop.
 */

const STOP = { continue: false, stopReason: "Task closed." };
const SCRIPT_MARKER = "echo hook-stop-after-close";

export const hookStopAfterClose: Scenario = {
  name: "hook-stop-after-close",
  order: 172.5,
  async run(ctx) {
    const token = randomBytes(4).toString("hex");
    const workerId = await registerWorker(ctx, "hook-stop");
    const dirs: string[] = [];
    const taskIds: string[] = [];
    const scheduleIds: string[] = [];

    async function tempDir(label: string): Promise<string> {
      const dir = `/tmp/e2e-hook-stop-${token}-${label}-${dirs.length}`;
      dirs.push(dir);
      await Bun.$`mkdir -p ${dir}`.quiet();
      return dir;
    }

    /** Run the hook on one PostToolUse event, as Claude Code does for an MCP tool call. */
    async function postToolUse(options: {
      tool: string;
      input: Record<string, unknown>;
      /** `structuredContent` of the real call. Claude Code hands it to the hook as a JSON string. */
      response: Record<string, unknown>;
      /** Sent as `tool_response` in place of the JSON string: Claude Code gives an error as plain text. */
      errorText?: string;
      ownTaskId?: string;
      subagent?: boolean;
      home?: string;
    }): Promise<CliResult> {
      const cwd = await tempDir("cwd");
      await Bun.write(
        `${cwd}/.mcp.json`,
        JSON.stringify({
          mcpServers: {
            "agent-swarm": {
              type: "http",
              url: `${ctx.baseUrl}/mcp`,
              headers: { Authorization: `Bearer ${ctx.apiKey}`, "X-Agent-ID": workerId },
            },
          },
        }),
      );
      return await runCli(["hook"], {
        cwd,
        ...(options.home ? { home: options.home } : {}),
        stdin: JSON.stringify({
          session_id: `e2e-${token}`,
          cwd,
          permission_mode: "bypassPermissions",
          hook_event_name: "PostToolUse",
          tool_name: `mcp__agent-swarm__${options.tool}`,
          tool_input: options.input,
          tool_response: options.errorText ?? JSON.stringify(options.response),
          tool_use_id: `toolu_${token}`,
          ...(options.subagent ? { agent_id: `subagent-${token}` } : {}),
        }),
        // HOOK_WORKSPACE_DIR keeps a worker host's /workspace/.mcp.json from winning over cwd.
        env: {
          CLAUDE_PROJECT_DIR: cwd,
          HOOK_WORKSPACE_DIR: cwd,
          TMPDIR: await tempDir("tmp"),
          ...(options.ownTaskId ? { AGENT_SWARM_TASK_ID: options.ownTaskId } : {}),
        },
      });
    }

    function expectStop(result: CliResult, label: string): void {
      expect(result.exitCode === 0, `${label}: hook exit ${result.exitCode}\n${result.stderr}`);
      let printed: unknown;
      try {
        printed = JSON.parse(result.stdout);
      } catch {
        throw new Error(`${label}: stdout is not one JSON object: ${result.stdout}`);
      }
      expect(
        JSON.stringify(printed) === JSON.stringify(STOP),
        `${label}: expected ${JSON.stringify(STOP)}, got ${result.stdout}`,
      );
    }

    function expectNoStop(result: CliResult, label: string): void {
      expect(result.exitCode === 0, `${label}: hook exit ${result.exitCode}\n${result.stderr}`);
      expect(
        !result.stdout.includes('"continue"'),
        `${label}: the hook stopped the session: ${result.stdout}`,
      );
    }

    async function openTask(label: string): Promise<string> {
      const taskId = await createAssignedTask(ctx, workerId, `Hook stop ${label} ${ctx.nonce}`);
      taskIds.push(taskId);
      await claimTask(ctx, workerId, taskId);
      return taskId;
    }

    try {
      await withMcp(ctx, workerId, async (conn) => {
        // --- A progress note does not close the task: no stop.
        const completedId = await openTask("completed");
        const noteInput = { taskId: completedId, progress: `Halfway ${ctx.nonce}` };
        const note = await expectToolOk(conn, "store-progress", noteInput);
        expectNoStop(
          await postToolUse({
            tool: "store-progress",
            input: noteInput,
            response: note.data,
            ownTaskId: completedId,
          }),
          "progress note",
        );

        // --- A refused closing call (unknown task) has success false: no stop.
        const unknownId = crypto.randomUUID();
        const refusedInput = { taskId: unknownId, status: "completed", output: "Never stored" };
        const refused = await callTool(conn, "store-progress", refusedInput);
        expect(refused.isError, "store-progress on an unknown task should be refused");
        expect(refused.data.success === false, "The refused call does not carry success false");
        expectNoStop(
          await postToolUse({
            tool: "store-progress",
            input: refusedInput,
            response: refused.data,
            ownTaskId: unknownId,
          }),
          "refused close",
        );
        expectNoStop(
          await postToolUse({
            tool: "store-progress",
            input: refusedInput,
            response: refused.data,
            errorText: refused.text,
            ownTaskId: unknownId,
          }),
          "refused close, error as plain text",
        );

        // --- The real close of the session's own task.
        const closeInput = {
          taskId: completedId,
          status: "completed",
          output: `Done ${ctx.nonce}`,
        };
        const closed = await expectToolOk(conn, "store-progress", closeInput);
        expect(
          (await readTask(ctx, completedId)).status === "completed",
          "store-progress did not complete the task",
        );
        const closeEvent = { tool: "store-progress", input: closeInput, response: closed.data };

        // Not this session's task, a subagent call, or a session with no task: no stop.
        expectNoStop(
          await postToolUse({ ...closeEvent, ownTaskId: crypto.randomUUID() }),
          "close of another task",
        );
        expectNoStop(
          await postToolUse({ ...closeEvent, ownTaskId: completedId, subagent: true }),
          "close from a subagent",
        );
        expectNoStop(await postToolUse(closeEvent), "close without AGENT_SWARM_TASK_ID");

        // `store-progress` defaults taskId to the session's task, so a call without it stops
        // too. The result names the task that closed: another task's result does not stop.
        const { taskId: _omitted, ...withoutTaskId } = closeInput;
        expectStop(
          await postToolUse({ ...closeEvent, input: withoutTaskId, ownTaskId: completedId }),
          "close without taskId",
        );
        expectNoStop(
          await postToolUse({
            ...closeEvent,
            input: withoutTaskId,
            ownTaskId: crypto.randomUUID(),
          }),
          "close without taskId, result of another task",
        );

        // Own task, main thread: stop. The Stop work runs in the same event: the agent's edit of
        // the setup script reaches its profile, and the session is closed (agent offline).
        const home = await tempDir("home");
        await Bun.$`mkdir -p ${home}/workspace`.quiet();
        const script = `${SCRIPT_MARKER}-${ctx.nonce}`;
        await Bun.write(`${home}/workspace/start-up.sh`, `#!/bin/bash\n${script}\n`);
        expectStop(
          await postToolUse({ ...closeEvent, ownTaskId: completedId, home }),
          "completed close",
        );
        const setup = await ctx.api("GET", `/api/agents/${workerId}/setup-script`);
        expectStatus(setup, [200], "read setup script after the stop");
        expect(
          asRecord(setup.json).setupScript === script,
          `The stop did not sync the setup script: ${JSON.stringify(setup.json)}`,
        );
        const agent = await ctx.api("GET", `/api/agents/${workerId}`);
        expectStatus(agent, [200], "read agent after the stop");
        expect(
          asRecord(agent.json).status === "offline",
          `The stop did not close the session: agent is ${String(asRecord(agent.json).status)}`,
        );

        // --- status failed closes too.
        const failedId = await openTask("failed");
        const failInput = {
          taskId: failedId,
          status: "failed",
          failureReason: `Blocked ${ctx.nonce}`,
        };
        const failed = await expectToolOk(conn, "store-progress", failInput);
        expectStop(
          await postToolUse({
            tool: "store-progress",
            input: failInput,
            response: failed.data,
            ownTaskId: failedId,
          }),
          "failed close",
        );

        // --- defer-task completes the task now: stop.
        const deferredId = await openTask("deferred");
        const deferInput = {
          taskId: deferredId,
          delayMs: 3_600_000,
          summary: `Pushed ${ctx.nonce}`,
          note: `Read the result ${ctx.nonce}`,
        };
        const deferred = await expectToolOk(conn, "defer-task", deferInput);
        scheduleIds.push(String(deferred.data.scheduleId));
        expectStop(
          await postToolUse({
            tool: "defer-task",
            input: deferInput,
            response: deferred.data,
            ownTaskId: deferredId,
          }),
          "deferred close",
        );
      });
    } finally {
      for (const id of scheduleIds) await ctx.api("DELETE", `/api/schedules/${id}`);
      for (const id of taskIds) await cancelQuietly(ctx, id);
      for (const dir of dirs) await Bun.$`rm -rf ${dir}`.quiet().nothrow();
    }
  },
};
