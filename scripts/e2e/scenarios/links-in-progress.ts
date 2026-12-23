import { sql } from "../db";
import { asRecord, expect } from "../http";
import type { Scenario } from "../run";
import {
  claimTask,
  createAssignedTask,
  createUser,
  expectToolOk,
  registerWorker,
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
      // ── One nudge, on the first update of a task that a person asked for. ──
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
        ],
      });
      const rejected = about.data.aboutRejected as string[];
      expect(
        rejected.length === 4 &&
          rejected[3]?.startsWith("Not a link: ") === true &&
          rejected[0]?.startsWith("Not found: task") === true &&
          rejected[1]?.endsWith("is this task.") === true &&
          rejected[2] === "Name the pull-request by its url.",
        `rejected entries: ${JSON.stringify(rejected)}`,
      );
      expect(
        links(taskId).join() === `about pull-request ${prRef} agent:${worker}`,
        `links after about: ${JSON.stringify(links(taskId))}`,
      );
      const stored = ctx.db.get<{ progress: string; created_by: string | null }>(
        sql`SELECT t.progress, l.created_by FROM agent_tasks t JOIN links l ON l."fromRef" = t.id WHERE t.id = ${taskId}`,
      );
      expect(
        stored?.progress === "Found it" && stored.created_by === user,
        `the update is stored, for the person who asked: ${JSON.stringify(stored)}`,
      );
      expect(about.data.linked === undefined, "only a completion lists the links");

      // ── The completion lists what is linked, with the things that the output names. ──
      const done = await progress({
        status: "completed",
        output: `Fixed in ${pr}. See ${(ctx.sutEnv.APP_URL ?? "https://app.agent-swarm.dev").split(",")[0]}/agents/${worker} and https://example.com/other.`,
        citations: [{ index: 1, kind: "url", ref: "https://example.com/source", general: true }],
      });
      const linked = asRecord(done.data.linked);
      expect(
        linked.total === 4 &&
          JSON.stringify([...(linked.links as string[])].sort()) ===
            JSON.stringify([
              `about pull-request ${pr}`,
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
      await Promise.all([mcp.close(), otherMcp.close()]);
    }
  },
};
