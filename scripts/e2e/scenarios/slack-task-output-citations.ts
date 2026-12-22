import { sql } from "../db";
import { asRecord, expect, expectStatus } from "../http";
import type { Scenario, ScenarioContext } from "../run";
import {
  callTool,
  claimTask,
  createAssignedTask,
  expectToolOk,
  readTask,
  registerWorker,
} from "./core-helpers";
import {
  claim,
  enableSlackRenderV2Only,
  findSlackTask,
  registerLead,
  waitForEyes,
  waitForOutcome,
  waitForReaction,
} from "./slack-helpers";

export const slackTaskOutputCitations: Scenario = {
  name: "slack-task-output-citations",
  // V2-only: after legacy coverage, before delegation is enabled globally.
  order: 136,
  groups: ["visuals-v2"],
  async run(ctx) {
    await enableSlackRenderV2Only(ctx);
    // The SUT runs with verifications off: these cases turn them on.
    await ctx.restartSut({ env: { CITATION_VERIFIES_ENABLED: "true" } });
    try {
      await verificationsOn(ctx);
    } finally {
      await ctx.restartSut();
    }
    await verificationsOff(ctx);
  },
};

async function verificationsOn(ctx: ScenarioContext): Promise<void> {
  await registerLead(ctx, "e2e-lead-citations");
  const ref = "https://example.com/citation-evidence";
  const citation = { index: 1, kind: "url", ref, label: "Release evidence" };
  const pr = "https://github.com/desplega-ai/agent-swarm/pull/1595";
  const background = { index: 2, kind: "url", ref, label: "Background", general: true };
  const cases: {
    name: string;
    citations: Record<string, unknown>[];
    count: number;
    /** Rendered fragments the outcome must contain. */
    expected?: string[];
    /** The first completion is refused with this text. */
    refusedWith?: string;
    /** Output text before the marker; defaults to a non-claim. */
    summary?: string;
  }[] = [
    {
      name: "valid",
      citations: [citation],
      count: 1,
      expected: [`<${ref}|[1]>`, `<${ref}|[1]> Release evidence`],
    },
    { name: "invalid", citations: [{ ...citation, index: 0 }], count: 0 },
    {
      name: "oversized",
      citations: Array.from({ length: 51 }, (_, index) => ({ ...citation, index: index + 1 })),
      count: 0,
    },
    {
      name: "github-url",
      citations: [{ index: 1, kind: "github", ref: pr, label: "Catalog install" }],
      count: 1,
      // A negated done claim needs no verification.
      summary: "Release fixed, not yet verified (github-url).",
      expected: [`<${pr}|[1]>`, `<${pr}|[1]> Catalog install`],
    },
    {
      name: "general",
      citations: [citation, background],
      count: 2,
      expected: [`<${ref}|[1]> Release evidence`, `📚 <${ref}|Background>`],
    },
    {
      // A marker in code is text: it needs no entry and stays in the outcome.
      name: "code-span",
      citations: [citation],
      count: 1,
      summary: "Sources use `[citation:9]` (code-span).",
      expected: ["`[citation:9]`", `<${ref}|[1]> Release evidence`],
    },
    {
      name: "refused",
      citations: [citation, { ...background, general: undefined }],
      count: 2,
      refusedWith: "Citation 2 is not referenced in the output",
      expected: [`<${ref}|[1]> Release evidence`, `📚 <${ref}|Background>`],
    },
    {
      name: "unverified",
      citations: [citation],
      count: 1,
      summary: "Release fixed (bare claim).",
      refusedWith: "with no verification",
      expected: [`<${ref}|[1]> Release evidence`],
    },
    {
      // A citation with `verifies` needs no marker; the caption keeps its check, linked to the proof.
      name: "verified",
      citations: [citation, { index: 2, kind: "url", ref, verifies: "release page loads 200" }],
      count: 2,
      summary: "Release fixed (verified).",
      expected: [`<${ref}|✓> release page loads 200`],
    },
  ];

  for (const testCase of cases) {
    // Keep these three asks out of Alice's shared 10-per-minute allowance,
    // which the other visuals scenarios consume in the same API process.
    const message = await ctx.slack.postMessage({
      channel: "general",
      user: "bob",
      text: `<@${ctx.slack.bot.userId}> summarize the release with ${testCase.name} citations`,
    });
    ctx.markThread(testCase.name, "C0GENERAL0", message.ts);
    await waitForEyes(ctx, message.ts);
    const task = await findSlackTask(ctx, message.ts);
    const taskId = String(task.id);
    const leadId = String(task.agentId);
    await claim(ctx, leadId, taskId);
    const summary = testCase.summary ?? `Release checked (${testCase.name}).`;
    const output = `${summary} [citation:1]`;
    const mcp = await ctx.connectMcp(leadId);
    try {
      const completion = { taskId, status: "completed", output, citations: testCase.citations };
      if (testCase.refusedWith) {
        const refused = await mcp.callTool("store-progress", completion);
        expect(
          refused.isError === true && JSON.stringify(refused).includes(testCase.refusedWith),
          `store-progress ${testCase.name} was not refused: ${JSON.stringify(refused)}`,
        );
        const pending = await ctx.api("GET", `/api/tasks/${taskId}`);
        expect(
          asRecord(pending.json).status === "in_progress",
          `${testCase.name} task left in_progress after the refusal`,
        );
      }
      const result = await mcp.callTool("store-progress", completion);
      expect(!result.isError, `store-progress ${testCase.name}: ${JSON.stringify(result)}`);
    } finally {
      await mcp.close();
    }

    const response = await ctx.api("GET", `/api/tasks/${taskId}`);
    expectStatus(response, [200], `read ${testCase.name} citation task`);
    expect(
      asRecord(response.json).status === "completed",
      `${testCase.name} task did not complete`,
    );
    const stored = ctx.db.get<{ count: number }>(
      sql`SELECT COUNT(*) AS count FROM task_citations WHERE task_id = ${taskId}`,
    );
    expect(
      stored?.count === testCase.count,
      `${testCase.name} batch persisted unexpected citations`,
    );
    const verificationRefusals = ctx.db.get<{ count: number }>(
      sql`SELECT COUNT(*) AS count FROM agent_log
        WHERE "taskId" = ${taskId} AND "eventType" = 'task_verification_check_refused'`,
    );
    expect(
      Number(verificationRefusals?.count) === (testCase.name === "unverified" ? 1 : 0),
      `${testCase.name} logged ${verificationRefusals?.count} verification refusals`,
    );

    const outcome = await waitForOutcome(ctx, message.ts, summary);
    expect(outcome.bot_id === ctx.slack.bot.botId, "Citation outcome must come from the bot");
    const stopped = await ctx.slack.waitForApiCall("chat.stopStream", {
      timeoutMs: 30_000,
      where: (call) => call.args.ts === outcome.ts && call.args.channel === "C0GENERAL0",
    });
    expect(stopped.ok === true, `${testCase.name} outcome did not finish streaming`);
    const rendered = JSON.stringify(
      ctx.slack.messages("general").find((entry) => entry.ts === outcome.ts),
    );
    expect(!rendered.includes("[citation:1]"), "Outcome leaked a raw citation marker");
    if (testCase.expected) {
      for (const fragment of testCase.expected) {
        expect(
          rendered.includes(fragment),
          `${testCase.name} outcome omitted ${fragment}: ${rendered}`,
        );
      }
    } else {
      expect(!rendered.includes("[1]"), "Ignored citation must not leave a numeric marker");
      expect(!rendered.includes("Release evidence"), "Ignored batch rendered a source list");
      expect(!rendered.includes(ref), "Ignored batch rendered a citation URL");
    }
    await waitForReaction(ctx, message.ts, "white_check_mark");
  }

  // The verification check on plain API tasks: no Slack round trip, so these
  // cases use none of the per-user Slack allowance.
  const workerId = await registerWorker(ctx, "citations-verify");
  const conn = await ctx.connectMcp(workerId);
  const refusalCount = (taskId: string, eventType: string) =>
    Number(
      ctx.db.get<{ count: number }>(
        sql`SELECT COUNT(*) AS count FROM agent_log
          WHERE "taskId" = ${taskId} AND "eventType" = ${eventType}`,
      )?.count,
    );
  const checks: {
    name: string;
    output: string;
    citations?: Record<string, unknown>[];
    /** Every fragment the single refusal must carry; absent means accepted at once. */
    refusedWith?: string[];
    citationRefusals?: number;
    verifies?: string | null;
  }[] = [
    {
      name: "merged-and-working",
      output: "Merged and working.",
      refusedWith: ["with no verification"],
    },
    { name: "curly-negation", output: "The tests aren’t passing." },
    { name: "not-yet-verified", output: "Merged, not yet verified." },
    {
      name: "blank-verifies",
      output: "Fixed [citation:1].",
      citations: [{ index: 1, kind: "url", ref, verifies: " \n " }],
      refusedWith: ["with no verification"],
      verifies: null,
    },
    {
      // A blank ref backs no claim, even on a Slack citation that needs no link.
      name: "blank-ref",
      output: "Done.",
      citations: [{ index: 1, kind: "slack", ref: " \n\t ", verifies: "check passed" }],
      refusedWith: ["Citation 1 fails validation: ref is blank", "with no verification"],
      citationRefusals: 1,
    },
    {
      name: "markerless-verification",
      output: "Merged and working.",
      citations: [{ index: 1, kind: "url", ref, verifies: "release page loads 200" }],
      verifies: "release page loads 200",
    },
    {
      // Both checks fail: one refusal reports both, and the retry is accepted.
      name: "citations-and-claim",
      output: "Done [citation:1] [citation:9]",
      citations: [citation, { index: 3, kind: "page", ref: "missing-page" }],
      refusedWith: [
        "[citation:9] is in the output but has no citation entry.",
        "Citation 3 fails validation: page",
        "with no verification",
      ],
      citationRefusals: 1,
    },
    {
      // A web link under a typed kind tells the caller to use kind "url";
      // non-URL refs and kind "url" itself omit that hint.
      name: "web-link-under-typed-kind",
      output: "Checked [citation:1] [citation:2] [citation:3] [citation:4].",
      citations: [
        { index: 1, kind: "agent-fs", ref: "https://docs.example.com/file/org/drive/report.md" },
        { index: 2, kind: "github", ref: "https://example.com/report" },
        { index: 3, kind: "github", ref: "not-a-ref" },
        { index: 4, kind: "url", ref: "javascript:alert(1)" },
      ],
      refusedWith: [
        'Citation 1 fails validation: ref does not resolve to a link; expected an agent-fs file path; to cite a web link as written, use kind "url".',
        'Citation 2 fails validation: ref does not resolve to a link; expected owner/repo#N, owner/repo@<sha>, or a github.com pull, issues, or commit URL; to cite a web link as written, use kind "url".',
        "Citation 3 fails validation: ref does not resolve to a link; expected owner/repo#N, owner/repo@<sha>, or a github.com pull, issues, or commit URL.",
        "Citation 4 fails validation: ref does not resolve to a link; expected an http(s) URL.",
      ],
      citationRefusals: 1,
    },
  ];
  try {
    for (const check of checks) {
      const taskId = await createAssignedTask(
        ctx,
        workerId,
        `verification check ${check.name} ${ctx.nonce}`,
      );
      await claimTask(ctx, workerId, taskId);
      const completion = {
        taskId,
        status: "completed",
        output: check.output,
        ...(check.citations ? { citations: check.citations } : {}),
      };
      if (check.refusedWith) {
        const refused = await callTool(conn, "store-progress", completion);
        expect(refused.isError, `${check.name} was not refused: ${refused.text}`);
        for (const fragment of check.refusedWith) {
          expect(
            `${refused.message}\n${refused.text}`.includes(fragment),
            `${check.name} refusal omitted ${fragment}: ${refused.text}`,
          );
        }
        expect(
          (await readTask(ctx, taskId)).status === "in_progress",
          `${check.name} left in_progress after the refusal`,
        );
      }
      await expectToolOk(conn, "store-progress", completion);
      expect(
        (await readTask(ctx, taskId)).status === "completed",
        `${check.name} did not complete on the retry`,
      );
      expect(
        refusalCount(taskId, "task_verification_check_refused") ===
          (check.refusedWith?.includes("with no verification") ? 1 : 0),
        `${check.name} logged the wrong number of verification refusals`,
      );
      expect(
        refusalCount(taskId, "task_citation_check_refused") === (check.citationRefusals ?? 0),
        `${check.name} logged the wrong number of citation refusals`,
      );
      if (check.verifies !== undefined) {
        const row = ctx.db.get<{ verifies: string | null }>(
          sql`SELECT verifies FROM task_citations WHERE task_id = ${taskId} AND citation_index = 1`,
        );
        expect(
          row?.verifies === check.verifies,
          `${check.name} stored verifies ${JSON.stringify(row?.verifies)}`,
        );
      }
    }
  } finally {
    await conn.close();
  }
}

/** The default (switch unset): no done-claim refusal, and no read returns `verifies`. */
async function verificationsOff(ctx: ScenarioContext): Promise<void> {
  const workerId = await registerWorker(ctx, "citations-verify-off");
  const conn = await ctx.connectMcp(workerId);
  const complete = async (name: string, citations?: Record<string, unknown>[]) => {
    const taskId = await createAssignedTask(
      ctx,
      workerId,
      `verifications off ${name} ${ctx.nonce}`,
    );
    await claimTask(ctx, workerId, taskId);
    await expectToolOk(conn, "store-progress", {
      taskId,
      status: "completed",
      output: "Merged and working.",
      ...(citations ? { citations } : {}),
    });
    const task = await readTask(ctx, taskId);
    expect(task.status === "completed", `${name}: a done claim was refused with the switch off`);
    return task;
  };
  try {
    // A bare done claim: no verification refusal.
    await complete("bare");
    // A markerless verification: not refused as unreferenced, and its claim stays hidden.
    const task = await complete("markerless", [
      { index: 1, kind: "url", ref: "https://example.com/check", verifies: "page loads 200" },
    ]);
    const citations = task.citations as { verifies?: string | null }[] | undefined;
    expect(
      citations?.length === 1 && citations[0]?.verifies == null,
      `The task API returned verifies with the switch off: ${JSON.stringify(citations)}`,
    );
  } finally {
    await conn.close();
  }
}
