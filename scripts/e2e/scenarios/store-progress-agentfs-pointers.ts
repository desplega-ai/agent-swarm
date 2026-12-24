// store-progress checks agent-fs pointers against the drive before the task changes.
// Covers, against a local stand-in for agent-fs:
// - an agent-fs citation whose drive path exists is accepted and stored;
// - a missing one refuses the call with the upload hint, and the task row (status, output)
//   and its citations stay unchanged;
// - a shared-fs (worker-volume) attachment is stored with a warning, never verified;
// - the Slack outcome of a task with that shared-fs attachment carries no drive or raw-file
//   link for it, while the verified agent-fs citation in the same outcome still links to the drive.
import { sql } from "../db";
import { asRecord, asRecords, asString, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import {
  callTool,
  claimTask,
  createAssignedTask,
  readTask,
  registerWorker,
  withMcp,
} from "./core-helpers";
import { Cleanup } from "./platformb-helpers";
import {
  claim,
  enableSlackRenderV2Only,
  findSlackTask,
  registerLead,
  waitForEyes,
  waitForOutcome,
} from "./slack-helpers";

const UPLOAD_HINT = "agent-fs write <path> --file <local>";
const OTHER_DRIVE_HINT = 'use kind "url" with its full link';
const SHARED_FS_WARNING = "is a shared-fs path on the worker volume";

export const storeProgressAgentfsPointers: Scenario = {
  name: "store-progress-agentfs-pointers",
  // V2-only Slack outcome: next to slack-task-output-citations, before delegation is enabled.
  order: 136.8,
  async run(ctx) {
    await enableSlackRenderV2Only(ctx);
    const orgId = `org-${ctx.nonce}`;
    const driveId = `drive-${ctx.nonce}`;
    const foundPath = `/reports/found-${ctx.nonce}.md`;
    const missingPath = `/reports/missing-${ctx.nonce}.md`;
    const sharedPath = `/workspace/shared/misc/report-${ctx.nonce}.md`;
    const drivePrefix = `/orgs/${orgId}/drives/${driveId}/files/`;
    const lookups: string[] = [];
    const drive = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const { pathname } = new URL(request.url);
        if (
          request.method === "GET" &&
          pathname.startsWith(drivePrefix) &&
          pathname.endsWith("/raw")
        ) {
          const path = `/${decodeURIComponent(pathname.slice(drivePrefix.length, -"/raw".length))}`;
          lookups.push(path);
          if (path === foundPath) {
            return new Response("found", {
              headers: { "Content-Type": "text/markdown", "Content-Length": "5" },
            });
          }
        }
        return Response.json({ error: "NOT_FOUND", message: "not found" }, { status: 404 });
      },
    });
    const cleanup = new Cleanup();
    cleanup.add("stop fake agent-fs", () => drive.stop(true));
    // The citation link reads the deployment defaults; the verification reads the agent's config.
    // A restart, not global config rows, so no debounced reload outlives the scenario.
    await ctx.restartSut({
      env: { AGENT_FS_DEFAULT_ORG_ID: orgId, AGENT_FS_DEFAULT_DRIVE_ID: driveId },
    });
    cleanup.add("restart without the agent-fs defaults", () => ctx.restartSut());
    await ctx.slack.waitForConnection(60_000);

    const configureAgentFs = async (agentId: string) => {
      for (const [key, value] of [
        ["AGENT_FS_API_URL", `http://127.0.0.1:${drive.port}`],
        ["AGENT_FS_API_KEY", `af_${crypto.randomUUID().replaceAll("-", "")}`],
        ["AGENT_FS_DEFAULT_ORG_ID", orgId],
        ["AGENT_FS_DEFAULT_DRIVE_ID", driveId],
      ] as const) {
        const response = await ctx.api("PUT", "/api/config", {
          body: {
            scope: "agent",
            scopeId: agentId,
            key,
            value,
            isSecret: key === "AGENT_FS_API_KEY",
          },
        });
        expectStatus(response, [200], `set agent config ${key}`);
        const id = asString(asRecord(response.json).id, `${key} config id`);
        cleanup.add(`remove agent ${key}`, () => ctx.api("DELETE", `/api/config/${id}`));
      }
    };
    const citation = (ref: string) => ({ index: 1, kind: "agent-fs", ref, label: "Report" });
    const sharedAttachment = {
      kind: "shared-fs",
      name: `report-${ctx.nonce}.md`,
      path: sharedPath,
    };

    await cleanup.around(async () => {
      // ── plain API task: refusal leaves the row alone, the found path is accepted ──
      const workerId = await registerWorker(ctx, "agentfs-pointers");
      cleanup.add("close worker", () => ctx.api("POST", "/close", { agentId: workerId, body: {} }));
      await configureAgentFs(workerId);
      const taskId = await createAssignedTask(ctx, workerId, `agent-fs pointers ${ctx.nonce}`);
      cleanup.add("cancel worker task", () =>
        ctx.api("POST", `/api/tasks/${taskId}/cancel`, { body: {} }),
      );
      await claimTask(ctx, workerId, taskId);
      const conn = await ctx.connectMcp(workerId);
      cleanup.add("close worker MCP", () => conn.close());

      const refused = await callTool(conn, "store-progress", {
        taskId,
        status: "completed",
        output: "Report written [citation:1].",
        citations: [citation(missingPath)],
      });
      const refusal = `${refused.message}\n${refused.text}`;
      expect(refused.isError, `a missing agent-fs citation was accepted: ${refusal}`);
      for (const fragment of [
        "citation 1 does not resolve",
        missingPath,
        UPLOAD_HINT,
        OTHER_DRIVE_HINT,
      ]) {
        expect(refusal.includes(fragment), `the refusal omitted "${fragment}": ${refusal}`);
      }
      expect(lookups.includes(missingPath), `the missing path was never looked up: ${lookups}`);
      const untouched = await readTask(ctx, taskId);
      expect(
        untouched.status === "in_progress" && (untouched.output ?? null) === null,
        `the refusal changed the task row: ${JSON.stringify({ status: untouched.status, output: untouched.output })}`,
      );
      expect(citationCount(ctx, taskId) === 0, "the refused call stored a citation");

      const accepted = await callTool(conn, "store-progress", {
        taskId,
        status: "completed",
        output: "Report written [citation:1].",
        citations: [citation(foundPath)],
        attachments: [sharedAttachment],
      });
      const acceptance = `${accepted.message}\n${accepted.text}`;
      expect(!accepted.isError, `a found agent-fs citation was refused: ${acceptance}`);
      expect(lookups.includes(foundPath), `the found path was never looked up: ${lookups}`);
      expect(
        acceptance.includes(SHARED_FS_WARNING) && acceptance.includes(UPLOAD_HINT),
        `the shared-fs attachment carried no warning: ${acceptance}`,
      );
      expect(
        !lookups.includes(sharedPath),
        "a shared-fs path was looked up in the drive as if it were agent-fs",
      );
      const done = await readTask(ctx, taskId);
      expect(done.status === "completed", `the accepted completion left ${String(done.status)}`);
      expect(citationCount(ctx, taskId) === 1, "the found citation was not stored");
      const files = await ctx.api("GET", `/api/fs/tasks/${taskId}/files`);
      expectStatus(files, [200], "list the worker task attachments");
      const stored = asRecords(files.json, "attachments").find((a) => a.path === sharedPath);
      expect(
        stored?.kind === "shared-fs" && stored.providerId === "shared-fs",
        `the shared-fs attachment was not stored as a worker-volume path: ${JSON.stringify(stored)}`,
      );

      // ── Slack outcome: the shared-fs path renders no link, the citation keeps its drive link ──
      await registerLead(ctx, `e2e-lead-agentfs-${ctx.nonce}`);
      const message = await ctx.slack.postMessage({
        channel: "general",
        user: "bob",
        text: `<@${ctx.slack.bot.userId}> write the report with a worker-volume attachment`,
      });
      ctx.markThread("shared-fs", "C0GENERAL0", message.ts);
      await waitForEyes(ctx, message.ts);
      const slackTask = await findSlackTask(ctx, message.ts);
      const slackTaskId = String(slackTask.id);
      const leadId = String(slackTask.agentId);
      await configureAgentFs(leadId);
      await claim(ctx, leadId, slackTaskId);
      const summary = `Shared-fs report ready ${ctx.nonce}`;
      await withMcp(ctx, leadId, async (lead) => {
        const result = await callTool(lead, "store-progress", {
          taskId: slackTaskId,
          status: "completed",
          output: `${summary} [citation:1].`,
          citations: [citation(foundPath)],
          attachments: [{ ...sharedAttachment, isPrimary: true }],
        });
        expect(!result.isError, `the Slack task completion was refused: ${result.text}`);
      });
      const outcome = await waitForOutcome(ctx, message.ts, summary);
      const stopped = await ctx.slack.waitForApiCall("chat.stopStream", {
        timeoutMs: 30_000,
        where: (call) => call.args.ts === outcome.ts && call.args.channel === "C0GENERAL0",
      });
      expect(stopped.ok === true, "the shared-fs outcome did not finish streaming");
      const rendered = JSON.stringify(
        ctx.slack.messages("general").find((entry) => entry.ts === outcome.ts),
      );
      const driveFile = (path: string) => `/file/~/${orgId}/${driveId}${path}`;
      expect(
        rendered.includes(driveFile(foundPath)),
        `the verified citation lost its drive link (control): ${rendered}`,
      );
      expect(
        !rendered.includes(driveFile(sharedPath)),
        `the shared-fs path rendered as a drive link: ${rendered}`,
      );
      expect(
        !rendered.includes(`/api/fs/tasks/${slackTaskId}/files/`),
        `the shared-fs path rendered as a raw-file link: ${rendered}`,
      );
    });
  },
};

function citationCount(ctx: ScenarioContext, taskId: string): number {
  return Number(
    ctx.db.get<{ count: number }>(
      sql`SELECT COUNT(*) AS count FROM task_citations WHERE task_id = ${taskId}`,
    )?.count,
  );
}
