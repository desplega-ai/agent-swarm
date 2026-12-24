import { sql } from "../db";
import { asRecord, asString, expect, expectStatus } from "../http";
import type { Scenario } from "../run";
import {
  callTool,
  claimTask,
  createAssignedTask,
  createUser,
  expectToolOk,
  registerLead,
  registerWorker,
  retireAgent,
} from "./core-helpers";

const NUDGE = "pass it in `about`";

/** `store-progress` takes what the work is about, and says what the swarm linked. */
export const linksInProgress: Scenario = {
  name: "links-in-progress",
  order: 701,
  async run(ctx) {
    const worker = await registerWorker(ctx, "links-progress");
    const other = await registerWorker(ctx, "links-progress-other");
    const user = await createUser(ctx, "links-progress");
    const asked = (text: string) =>
      createAssignedTask(ctx, worker, text, { requestedByUserId: user });
    const taskId = await asked(`links in progress ${ctx.nonce}`);
    await claimTask(ctx, worker, taskId);
    const mcp = await ctx.connectMcp(worker, { headers: { "X-Source-Task-Id": taskId } });
    const lead = await registerLead(ctx, "links-progress");
    const leadMcp = await ctx.connectMcp(lead);
    const otherMcp = await ctx.connectMcp(other, { headers: { "X-Source-Task-Id": taskId } });
    const links = (id: string) =>
      ctx.db
        .query<{ relation: string; toKind: string; toRef: string; writer: string }>(
          sql`SELECT relation, "toKind", "toRef", writer FROM links WHERE "fromRef" = ${id}`,
        )
        .map((row) => `${row.relation} ${row.toKind} ${row.toRef} ${row.writer}`)
        .sort();
    const progress = (extra: Record<string, unknown>) =>
      expectToolOk(mcp, "store-progress", { taskId, ...extra });
    try {
      // ── One nudge, on the agent's first update of a task that a person asked for. ──
      // The worker stores a line about the first tool call before the agent says anything.
      expectStatus(
        await ctx.api("POST", `/api/tasks/${taskId}/progress`, {
          agentId: worker,
          body: { progress: "Reading the task" },
        }),
        [200],
        "the worker's own progress line",
      );
      const byLead = await expectToolOk(leadMcp, "store-progress", { taskId, progress: "Go" });
      expect(!byLead.text.includes(NUDGE), "a lead got the nudge of the worker");
      const first = await progress({ progress: "Looking" });
      expect(first.text.includes(NUDGE), `no nudge on the first update: ${first.text}`);
      const second = await progress({ progress: "Still looking" });
      expect(!second.text.includes(NUDGE), "the nudge came twice");

      // ── `about`: good entries are linked, bad ones never block the update. ──
      const pr = `https://github.com/acme/progress-${ctx.nonce}/pull/7`;
      const prRef = `github|acme/progress-${ctx.nonce}#7`;
      const about = await progress({
        progress: "Found it",
        about: [
          { url: pr },
          { kind: "task", ref: crypto.randomUUID() },
          { kind: "task", ref: taskId },
          { kind: "pull-request", ref: "gitlab|group/app#7" },
          { kind: "planet", ref: "mars" },
          { kind: "task", ref: 7 },
          null,
          { kind: "task", ref: "a\u0000" },
        ],
      });
      const rejected = about.data.aboutRejected as string[];
      expect(
        rejected.length === 7 &&
          rejected.slice(3, 6).every((line) => line.startsWith("Not a link: ")) &&
          rejected[0]?.startsWith("Not found: task") === true &&
          rejected[1]?.endsWith("is this task.") === true &&
          rejected[2] === "Name the pull-request by its url.",
        `rejected entries: ${JSON.stringify(rejected)}`,
      );
      expect(
        links(taskId).join() === `about pull-request ${prRef} agent:${worker}`,
        `links after about: ${JSON.stringify(links(taskId))}`,
      );
      // One value instead of a list, and a plain address, are understood.
      const plain = await progress({ progress: "Found it", about: `${pr.slice(0, -1)}8` });
      expect(plain.data.aboutRejected === undefined, `a plain address: ${plain.text}`);
      expect(links(taskId).length === 2, `links after a plain address: ${links(taskId)}`);
      const refused = await callTool(mcp, "store-progress", {
        taskId,
        claimEpoch: 99,
        progress: "late",
        about: [{ kind: "agent", ref: worker }],
      });
      expect(refused.isError && links(taskId).length === 2, "a refused call wrote a link");
      const stored = ctx.db.get<{ progress: string; created_by: string | null }>(
        sql`SELECT t.progress, l.created_by FROM agent_tasks t JOIN links l ON l."fromRef" = t.id WHERE t.id = ${taskId}`,
      );
      expect(
        stored?.progress === "Found it" && stored.created_by === user,
        `the update is stored, for the person who asked: ${JSON.stringify(stored)}`,
      );
      expect(about.data.linked === undefined, "only a completion lists the links");

      // ── The completion lists what is linked, with the things that the output names. ──
      const app = (ctx.sutEnv.APP_URL ?? "https://app.agent-swarm.dev").split(",")[0];
      const done = await progress({
        status: "completed",
        output: `Fixed in ${pr}. See ${app}/agents/${worker}, ${app}/tasks/${taskId}, ${app}/workflows/new, ${app}/file/~/o/d/q3(final).md and https://example.com/other.`,
        citations: [{ index: 1, kind: "url", ref: "https://example.com/source", general: true }],
      });
      const linked = asRecord(done.data.linked);
      expect(
        linked.total === 5 &&
          JSON.stringify([...(linked.links as string[])].sort()) ===
            JSON.stringify([
              `about pull-request ${pr}`,
              `about pull-request ${pr.slice(0, -1)}8`,
              "cites url https://example.com/source",
              `mentions agent ${worker}`,
              `mentions pull-request ${pr}`,
            ]),
        `links of the completion: ${JSON.stringify(linked)}`,
      );
      // After the end, `about` still works: an agent can add what it forgot.
      await progress({ about: [{ kind: "agent", ref: other }] });
      expect(
        links(taskId).some((line) => line.startsWith(`about agent ${other}`)),
        "late about",
      );

      // ── A very long answer: the first 50 things are read, and no more. ──
      const long = await asked(`many addresses ${ctx.nonce}`);
      const missing = Array.from({ length: 60 }, () => `${app}/tasks/${crypto.randomUUID()}`);
      await expectToolOk(mcp, "store-progress", {
        taskId: long,
        status: "completed",
        output: `${missing.join(" ")} ${app}/agents/${worker}`,
      });
      expect(links(long).length === 0, `links past the cap: ${links(long)}`);

      // ── A lead that completes the task of a worker does not get its links. ──
      const led = await asked(`finished by the lead ${ctx.nonce}`);
      const bare = await ctx.connectMcp(worker);
      await expectToolOk(bare, "store-progress", {
        taskId: led,
        progress: "x",
        about: [{ url: pr }],
      });
      await bare.close();
      expect(
        ctx.db.get<{ created_by: string | null }>(
          sql`SELECT created_by FROM links WHERE "fromRef" = ${led}`,
        )?.created_by === user,
        "a call without a task header records the person who asked",
      );
      const byTheLead = await expectToolOk(leadMcp, "store-progress", {
        taskId: led,
        status: "completed",
        output: "Done",
      });
      expect(byTheLead.data.linked === undefined, `the lead got the links: ${byTheLead.text}`);

      // ── The text of a new task: what it names is linked at once, and the nudge still comes. ──
      const page = await expectToolOk(leadMcp, "create_page", {
        title: "Refunds",
        slug: `links-request-${ctx.nonce}`,
        body: "<html><body>x</body></html>",
        contentType: "text/html",
      });
      const pageId = asString(page.data.id, "page id");
      const text = `Reply about ${pr}, the page ${pageId} and ${app}/agents/${other}. Not a page: ${"0".repeat(32)}. Not a record: ${app}/tasks/none. Elsewhere: https://example.com/x`;
      const named = [
        `mentions agent ${other} rule:request`,
        `mentions page ${pageId} rule:request`,
        `mentions pull-request ${prRef} rule:request`,
      ].join();
      const request = await asked(text);
      expect(links(request).join() === named, `links of a request: ${links(request)}`);
      await claimTask(ctx, worker, request);
      const reply = await expectToolOk(mcp, "store-progress", {
        taskId: request,
        progress: "Reading",
      });
      expect(reply.text.includes(NUDGE), `no nudge next to a request's links: ${reply.text}`);
      const byAgent = await expectToolOk(leadMcp, "send-task", {
        task: text,
        agentId: other,
        routingReason: "human_pinned",
        routingNote: "The links scenario needs this worker.",
      });
      const sentId = asString(asRecord(byAgent.data.task).id, "sent task id");
      expect(links(sentId).join() === named, `links of a delegated task: ${links(sentId)}`);
      const byAddress = await asked(`Read ${app}/pages/${pageId}`);
      expect(
        links(byAddress).join() === `mentions page ${pageId} rule:request`,
        `links of a page by its address: ${links(byAddress)}`,
      );
      const system = await createAssignedTask(ctx, worker, text, { source: "system" });
      expect(links(system).length === 0, `links of a system task: ${links(system)}`);

      // ── No nudge without a person, or when the first update has `about`. Another agent adds none. ──
      const own = await createAssignedTask(ctx, worker, `no person ${ctx.nonce}`);
      const quiet = await expectToolOk(mcp, "store-progress", { taskId: own, progress: "x" });
      expect(!quiet.text.includes(NUDGE), "a nudge on a task that no person asked for");
      const next = await asked(`about at once ${ctx.nonce}`);
      const early = await expectToolOk(mcp, "store-progress", {
        taskId: next,
        progress: "x",
        about: [{ url: pr }],
      });
      expect(!early.text.includes(NUDGE), "a nudge next to about");
      const before = links(next).length;
      await otherMcp
        .callTool("store-progress", {
          taskId: next,
          progress: "y",
          about: [{ kind: "agent", ref: other }],
        })
        .catch(() => undefined);
      expect(links(next).length === before, "another agent said what the task is about");
    } finally {
      await Promise.all([mcp, otherMcp, leadMcp].map((connection) => connection.close()));
      await retireAgent(ctx, lead);
    }
  },
};
